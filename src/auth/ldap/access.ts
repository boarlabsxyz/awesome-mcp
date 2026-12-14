// src/auth/ldap/access.ts
// Whether an account may still be used, for accounts that sign in through the
// company directory.
//
// The directory decides who may use the server, so leaving it (or the
// required group) has to end access, not only stop new sign-ins: a dashboard
// session lasts 7 days and the API key in a connector URL never expires. Every
// place a request is resolved to an account asks isAccountAllowed:
//   - the dashboard session (requireAuth, resolveSessionUser),
//   - the REST plane (resolveTokenToUser),
//   - the MCP edge (resourceServerMiddleware, mcpOnlyMiddleware), on every
//     request, since FastMCP checks a session only at initialize,
//   - FastMCP's own authenticate (mcpAuthenticate.ts).
//
// An account with no directory link is never affected. A linked one is looked
// up again at most every LDAP_RECHECK_HOURS (default 24) while in use. Gone
// from the directory, or out of the group → suspended until the person signs
// in through the directory again. The directory unreachable → still allowed
// (an outage must not lock everyone out) and retried after the cache window.
//
// When LDAP_URL is unset this answers true without touching storage, so a
// server without LDAP pays nothing for it.

import { ldapConfig, type LdapConfig } from './config.js';
import { recheckDirectoryUser, type DirectoryRecheck } from './directory.js';
import { getLinkByUserId, markChecked, suspendLink, type LdapLink } from './identityStore.js';

/** How long one answer is reused per account, so a busy client is not a database query per request. */
export const ACCESS_CACHE_MS = 60_000;

export const SUSPENDED_MESSAGE =
  'This account no longer has access: it is not in the company directory, or not in the group allowed to use this server. '
  + 'Signing in again with your company account restores access if that has changed.';

export interface AccessDeps {
  config: () => LdapConfig | null;
  getLink: (userId: number) => Promise<LdapLink | null>;
  recheck: (config: LdapConfig, stableId: string) => Promise<DirectoryRecheck>;
  markChecked: (userId: number, at: string) => Promise<void>;
  suspend: (userId: number, at: string, reason: string, expected: { stableId: string; checkedAt: string }) => Promise<boolean>;
  now: () => number;
}

const realDeps: AccessDeps = {
  config: ldapConfig,
  getLink: getLinkByUserId,
  recheck: recheckDirectoryUser,
  markChecked,
  suspend: suspendLink,
  now: () => Date.now(),
};

let deps: AccessDeps = realDeps;
const cache = new Map<number, { at: number; allowed: boolean }>();
const inflight = new Map<number, Promise<boolean>>();
// Bumped by forgetAccountAccess: an answer that started before it (a re-check
// still waiting on the directory when the person signed in again) must not be
// cached over the sign-in.
const generations = new Map<number, number>();

export function __setAccessDepsForTests(overrides: Partial<AccessDeps> | null): void {
  deps = overrides ? { ...realDeps, ...overrides } : realDeps;
  cache.clear();
  inflight.clear();
  generations.clear();
}

/** Drop the cached answer, e.g. right after a sign-in lifted a suspension. */
export function forgetAccountAccess(userId: number): void {
  cache.delete(userId);
  inflight.delete(userId);
  generations.set(userId, (generations.get(userId) ?? 0) + 1);
}

async function decide(config: LdapConfig, userId: number): Promise<boolean> {
  let link: LdapLink | null;
  try {
    link = await deps.getLink(userId);
  } catch (err: any) {
    // The store is the database authentication itself depends on; if it is
    // down, so is everything else. Don't add a second failure mode here.
    console.error(`[ldap] cannot read the directory link for user id=${userId}: ${err?.message ?? err}`);
    return true;
  }
  if (!link) return true;
  if (link.suspendedAt) return false;

  const now = deps.now();
  if (now - Date.parse(link.checkedAt) < config.recheckMs) return true;

  const verdict = await deps.recheck(config, link.stableId);
  if (verdict === 'active') {
    await deps.markChecked(userId, new Date(now).toISOString()).catch(() => {});
    return true;
  }
  if (verdict === 'gone') {
    const suspended = await deps.suspend(
      userId,
      new Date(now).toISOString(),
      'not found in the directory, or not in the required group',
      { stableId: link.stableId, checkedAt: link.checkedAt },
    );
    // Not suspended: the link changed while the directory answered (the
    // person signed in again), and that sign-in is the newer word.
    if (!suspended) return true;
    console.error(`[ldap] suspended user id=${userId}: no longer in the directory or the required group`);
    return false;
  }
  return true; // unavailable: retried when the cache entry expires
}

/** False when this account signs in through the directory and the directory no longer vouches for it. */
export async function isAccountAllowed(user: { id?: number | null } | null | undefined): Promise<boolean> {
  const config = deps.config();
  const userId = user?.id;
  if (!config || typeof userId !== 'number') return true;

  const hit = cache.get(userId);
  if (hit && deps.now() - hit.at < ACCESS_CACHE_MS) return hit.allowed;

  let pending = inflight.get(userId);
  if (!pending) {
    const generation = generations.get(userId) ?? 0;
    const p: Promise<boolean> = decide(config, userId)
      .then((allowed) => {
        if ((generations.get(userId) ?? 0) === generation) cache.set(userId, { at: deps.now(), allowed });
        return allowed;
      })
      .finally(() => { if (inflight.get(userId) === p) inflight.delete(userId); });
    pending = p;
    inflight.set(userId, p);
  }
  return pending;
}

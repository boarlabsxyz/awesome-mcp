// src/auth/ldap/signIn.ts
// Turn a directory sign-in into an account.
//
// The directory decides who may sign in: anyone the search filter finds (and,
// with LDAP_REQUIRED_GROUP, only that group's members). So the sign-up mode
// (open / domains) does not apply here, unlike every other way an account is
// created.
//
// Which account:
// 1. The one already linked to this directory entry (by its stable id), so a
//    renamed or moved entry keeps its account. If the directory's email no
//    longer matches that account's, the sign-in is refused rather than
//    rewriting the address: an email change on an account can make it an admin
//    (ADMIN_EMAILS) or hand it someone else's address.
// 2. Otherwise the account with the directory's email, in any letter case,
//    which gets linked. Several accounts that differ only in case are refused
//    rather than guessed between. The directory's email is trusted as proven:
//    the operator's directory is the source of truth here
//    (docs/SELF_HOSTING.md says to keep the attribute read-only for users).
// 3. Otherwise a new account.

import type { LdapConfig } from './config.js';
import { authenticateWithDirectory, type DirectoryAuthResult } from './directory.js';
import { getLinkByStableId, getLinkByUserId, saveLink, deleteLink, LdapLinkConflictError, type LdapLink } from './identityStore.js';
import { createUser, DuplicateEmailError, findUsersByEmailIgnoringCase, getUserById, loadUsers, type UserRecord } from '../../userStore.js';

export type LdapSignInResult =
  | { ok: true; user: UserRecord; created: boolean }
  | { ok: false; status: number; error: string; message: string };

export interface LdapSignInDeps {
  authenticate: (config: LdapConfig, username: string, password: string) => Promise<DirectoryAuthResult>;
  now: () => Date;
}

const defaultDeps: LdapSignInDeps = {
  authenticate: authenticateWithDirectory,
  now: () => new Date(),
};

const REFUSALS = {
  invalid: { status: 401, error: 'invalid_credentials', message: 'Incorrect username or password.' },
  not_in_group: {
    status: 403,
    error: 'ldap_not_allowed',
    message: "Your directory account isn't allowed to use this server. Ask your administrator for access.",
  },
  no_email: {
    status: 403,
    error: 'ldap_no_email',
    message: 'Your directory account has no email address, which this server needs. Ask your administrator to add one.',
  },
  no_stable_id: {
    status: 503,
    error: 'ldap_misconfigured',
    message: "This server can't read a permanent id for your directory account, so it can't sign you in. Ask your administrator.",
  },
  unavailable: {
    status: 503,
    error: 'ldap_unavailable',
    message: "The company directory can't be reached right now. Try again in a few minutes.",
  },
} as const;

const CONFLICT = {
  ok: false as const,
  status: 409,
  error: 'ldap_conflict',
  message: 'This email is already linked to a different directory account. Ask your administrator.',
};

const AMBIGUOUS = {
  ok: false as const,
  status: 409,
  error: 'ldap_ambiguous_email',
  message: 'Several accounts here use your email address in different letter cases. Ask your administrator to merge them.',
};

export async function signInWithLdap(
  config: LdapConfig,
  username: string,
  password: string,
  deps: LdapSignInDeps = defaultDeps,
): Promise<LdapSignInResult> {
  const result = await deps.authenticate(config, username, password);
  if (!result.ok) return { ok: false, ...REFUSALS[result.reason] };
  const { entry } = result;
  const at = deps.now().toISOString();
  const linkFor = (userId: number): LdapLink => ({
    userId,
    stableId: entry.stableId,
    dn: entry.dn,
    username,
    checkedAt: at,
    suspendedAt: null,
    suspendedReason: null,
  });

  await loadUsers();
  try {
    return await placeSignIn(entry, linkFor);
  } catch (err) {
    // Another sign-in linked this account or this entry in the meantime.
    if (err instanceof LdapLinkConflictError) return CONFLICT;
    throw err;
  }
}

async function placeSignIn(
  entry: { stableId: string; email: string; name: string | null },
  linkFor: (userId: number) => LdapLink,
): Promise<LdapSignInResult> {
  const existingLink = await getLinkByStableId(entry.stableId);
  if (existingLink) {
    const user = await getUserById(existingLink.userId);
    if (user) {
      if (user.email.toLowerCase() !== entry.email) {
        console.error(`[ldap] refused sign-in for user id=${user.id}: the directory email no longer matches the account`);
        return {
          ok: false,
          status: 409,
          error: 'ldap_email_changed',
          message: 'Your email address in the directory no longer matches your account here. Ask your administrator.',
        };
      }
      await saveLink(linkFor(user.id!));
      return { ok: true, user, created: false };
    }
    // The account was deleted; the link outlived it in file mode.
    await deleteLink(existingLink.userId);
  }

  const byEmail = await findUsersByEmailIgnoringCase(entry.email);
  if (byEmail.length > 1) {
    console.error(`[ldap] refused sign-in: ${byEmail.length} accounts differ only in the case of their email (ids ${byEmail.map((u) => u.id).join(', ')})`);
    return AMBIGUOUS;
  }
  const existing = byEmail[0];
  if (existing?.id) {
    const other = await getLinkByUserId(existing.id);
    if (other && other.stableId !== entry.stableId) {
      console.error(`[ldap] refused sign-in: user id=${existing.id} is linked to a different directory entry`);
      return CONFLICT;
    }
    await saveLink(linkFor(existing.id));
    return { ok: true, user: existing, created: false };
  }

  let user: UserRecord;
  let created = true;
  try {
    user = await createUser({ email: entry.email, name: entry.name ?? entry.email, authMethod: 'ldap' });
  } catch (err: any) {
    // Two first sign-ins at once: the other one created the account. Use it,
    // so a retry never leaves a second account behind.
    if (!(err instanceof DuplicateEmailError) && err?.code !== '23505') throw err;
    const raced = await findUsersByEmailIgnoringCase(entry.email);
    if (raced.length !== 1 || !raced[0].id) throw err;
    user = raced[0];
    created = false;
  }
  await saveLink(linkFor(user.id!));
  return { ok: true, user, created };
}

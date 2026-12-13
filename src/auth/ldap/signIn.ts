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
// 2. Otherwise the account with the directory's email, which gets linked. The
//    directory's email is trusted as proven: the operator's directory is the
//    source of truth here (docs/LDAP.md says to keep the attribute read-only
//    for users).
// 3. Otherwise a new account.

import type { LdapConfig } from './config.js';
import { authenticateWithDirectory, type DirectoryAuthResult } from './directory.js';
import { getLinkByStableId, getLinkByUserId, saveLink, deleteLink, type LdapLink } from './identityStore.js';
import { createUser, getUserByEmail, getUserById, loadUsers, type UserRecord } from '../../userStore.js';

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
  unavailable: {
    status: 503,
    error: 'ldap_unavailable',
    message: "The company directory can't be reached right now. Try again in a few minutes.",
  },
} as const;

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

  const existingLink = await getLinkByStableId(entry.stableId);
  if (existingLink) {
    const user = await getUserById(existingLink.userId);
    if (user) {
      if (user.email !== entry.email) {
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

  const byEmail = await getUserByEmail(entry.email);
  if (byEmail?.id) {
    const other = await getLinkByUserId(byEmail.id);
    if (other && other.stableId !== entry.stableId) {
      console.error(`[ldap] refused sign-in: user id=${byEmail.id} is linked to a different directory entry`);
      return {
        ok: false,
        status: 409,
        error: 'ldap_conflict',
        message: 'This email is already linked to a different directory account. Ask your administrator.',
      };
    }
    await saveLink(linkFor(byEmail.id));
    return { ok: true, user: byEmail, created: false };
  }

  let user: UserRecord;
  try {
    user = await createUser({ email: entry.email, name: entry.name ?? entry.email, authMethod: 'ldap' });
  } catch (err: any) {
    // Two first sign-ins at once: the other one created the account.
    if (err?.code !== '23505') throw err;
    const raced = await getUserByEmail(entry.email);
    if (!raced?.id) throw err;
    user = raced;
  }
  await saveLink(linkFor(user.id!));
  return { ok: true, user, created: true };
}

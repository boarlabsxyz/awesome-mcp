// Who may sign in with Google: the verified-email rule.
//
// An email domain list for new accounts (ALLOWED_SIGNUP_DOMAINS) lived beside
// this until it was taken out to come back with the multi-tenant work; see the
// commit that removed it.

import type { UserRecord } from '../userStore.js';

export type GoogleSignInDecision =
  | { allowed: true }
  | { allowed: false; reason: 'email_not_verified'; message: string };

/**
 * Whether a Google sign-in may go on to `createOrUpdateUser`, which links by
 * googleId, then by email, then creates, and writes the email it is given
 * into the account.
 *
 * - Already linked by googleId, same email: allowed. Nothing changes hands.
 * - Already linked by googleId, DIFFERENT email: allowed only when Google
 *   verified the new address, because the account's email is rewritten to it
 *   and an unproven address must never become an account's email (an admin's,
 *   say: ADMIN_EMAILS is matched by email).
 * - Matches an existing account only by email: allowed only when Google says
 *   the address is verified. Otherwise anyone who can attach an address to a
 *   Google account without proving it would sign in as its owner (an admin
 *   included, since ADMIN_EMAILS is matched by email). The same rule
 *   mapJwtToUser applies to Auth0.
 * - New account: the address must be verified, so an unproven address is never
 *   stored as an account's email.
 */
export function decideGoogleSignIn(input: {
  email: string;
  emailVerified: boolean | null | undefined;
  byGoogleId: UserRecord | undefined;
  byEmail: UserRecord | undefined;
}): GoogleSignInDecision {
  if (input.byGoogleId && (input.byGoogleId.email === input.email || input.emailVerified === true)) {
    return { allowed: true };
  }
  if (input.emailVerified !== true) {
    return {
      allowed: false,
      reason: 'email_not_verified',
      message: `Google has not verified the address ${input.email}, so it cannot be used to sign in or create an account here. Verify it with Google, or sign in another way.`,
    };
  }
  return { allowed: true };
}

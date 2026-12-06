// Who may sign in with Google: the verified-email rule, plus the sign-up
// setting for a brand-new account. Pure: the caller reads the setting first
// (isSignupAllowed, src/auth/signupPolicy.ts) and passes the answer in.

import type { UserRecord } from '../userStore.js';
import { SIGNUP_NOT_ALLOWED_MESSAGE } from './signupPolicy.js';

export type GoogleSignInDecision =
  | { allowed: true }
  | { allowed: false; reason: 'email_not_verified' | 'signup_domain_not_allowed'; message: string };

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
 *   stored as an account's email, and `signupAllowed` must be true. The caller
 *   computes it with `exemptAdmins`, which is safe only because an unverified
 *   address never reaches that step.
 */
export function decideGoogleSignIn(input: {
  email: string;
  emailVerified: boolean | null | undefined;
  byGoogleId: UserRecord | undefined;
  byEmail: UserRecord | undefined;
  signupAllowed: boolean;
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
  if (input.byEmail || input.byGoogleId) return { allowed: true }; // existing account: never re-checked
  if (!input.signupAllowed) {
    return { allowed: false, reason: 'signup_domain_not_allowed', message: SIGNUP_NOT_ALLOWED_MESSAGE };
  }
  return { allowed: true };
}

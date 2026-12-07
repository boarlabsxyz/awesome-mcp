// Who may create an account.
//
// The `signup` instance setting (src/instanceSettings.ts) is either "open" or
// "domains": restricted to listed email domains, so a company running this
// platform does not hand an account (and an API key) to anyone with a Google
// login. An admin changes it in the admin Settings tab. It never touches
// existing accounts: every sign-in path finds the existing user before it would
// create one, and nothing re-checks an account per request, so cutting off an
// existing one is an admin action, not this setting.

import { isAdminEmail } from './admin.js';
import { getSignupPolicy, type SignupPolicy } from '../instanceSettings.js';

/**
 * True when `policy` lets a new account be created for `email`. Always true in
 * "open" mode. In "domains" mode, anything that is not an address in a listed
 * domain is refused.
 *
 * `exemptAdmins` lets an ADMIN_EMAILS address through even outside the list,
 * so a list that forgets the admins' own domain cannot lock them out. Pass it
 * ONLY where the address is already proven (a verified Google or Auth0 email).
 * On an unproven path such as password register, a different answer for admin
 * addresses would tell anyone probing which outside addresses are admins.
 */
export function signupAllowedBy(policy: SignupPolicy, email: unknown, opts: { exemptAdmins?: boolean } = {}): boolean {
  if (policy.mode === 'open') return true;
  if (typeof email !== 'string') return false;
  const normalized = email.trim().toLowerCase();
  if (opts.exemptAdmins && isAdminEmail(normalized)) return true;
  const at = normalized.lastIndexOf('@');
  if (at <= 0 || at === normalized.length - 1) return false;
  return policy.domains.includes(normalized.slice(at + 1));
}

/** signupAllowedBy against the current setting. */
export async function isSignupAllowed(email: unknown, opts: { exemptAdmins?: boolean } = {}): Promise<boolean> {
  return signupAllowedBy(await getSignupPolicy(), email, opts);
}

/** Shown to a person whose sign-up the domain list refused. */
export const SIGNUP_NOT_ALLOWED_MESSAGE =
  'New accounts on this server are limited to approved email domains, and this address is not in one. Ask the administrator for access.';

/**
 * A new account was refused because its email domain is not in the sign-up
 * list. Mapped to 403 `signup_domain_not_allowed`; never retryable, so never
 * the generic 503.
 */
export class SignupNotAllowedError extends Error {
  constructor() {
    super(SIGNUP_NOT_ALLOWED_MESSAGE);
    this.name = 'SignupNotAllowedError';
  }
}

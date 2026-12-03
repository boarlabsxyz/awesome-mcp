import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { decideGoogleSignIn } from '../../auth/googleSignIn.js';
import type { UserRecord } from '../../userStore.js';

const someone: UserRecord = {
  id: 7, apiKey: 'k', email: 'a@outside.test', googleId: 'g7', name: 'A',
  authMethod: 'google', createdAt: '', updatedAt: '',
};

describe('decideGoogleSignIn', () => {
  it('allows an account already linked by googleId with the same email, verified or not', () => {
    const d = decideGoogleSignIn({ email: 'a@outside.test', emailVerified: false, byGoogleId: someone, byEmail: undefined });
    assert.deepEqual(d, { allowed: true });
  });

  it('refuses a linked googleId that brings a changed, unverified email', () => {
    // createOrUpdateUser would write it into the account: an admin's, say.
    const d = decideGoogleSignIn({ email: 'boss@corp.test', emailVerified: false, byGoogleId: someone, byEmail: undefined });
    assert.equal(!d.allowed && d.reason, 'email_not_verified');
  });

  it('allows a linked googleId whose changed email Google verified', () => {
    const d = decideGoogleSignIn({ email: 'new@elsewhere.test', emailVerified: true, byGoogleId: someone, byEmail: undefined });
    assert.deepEqual(d, { allowed: true });
  });

  it('refuses to link an existing account by an unverified email', () => {
    for (const emailVerified of [false, null, undefined]) {
      const d = decideGoogleSignIn({ email: 'a@outside.test', emailVerified, byGoogleId: undefined, byEmail: someone });
      assert.equal(d.allowed, false);
      assert.equal(!d.allowed && d.reason, 'email_not_verified');
    }
  });

  it('links an existing account by a verified email', () => {
    const d = decideGoogleSignIn({ email: 'a@outside.test', emailVerified: true, byGoogleId: undefined, byEmail: someone });
    assert.deepEqual(d, { allowed: true });
  });

  it('refuses a new account for an unverified email', () => {
    const d = decideGoogleSignIn({ email: 'new@corp.test', emailVerified: false, byGoogleId: undefined, byEmail: undefined });
    assert.equal(!d.allowed && d.reason, 'email_not_verified');
  });

  it('allows a new account for any verified email, whatever its domain', () => {
    for (const email of ['new@corp.test', 'new@gmail.com']) {
      assert.deepEqual(
        decideGoogleSignIn({ email, emailVerified: true, byGoogleId: undefined, byEmail: undefined }),
        { allowed: true },
        email,
      );
    }
  });
});

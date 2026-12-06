import assert from 'node:assert/strict';
import { describe, it, afterEach } from 'node:test';
import { signupAllowedBy, isSignupAllowed } from '../../auth/signupPolicy.js';
import { setSetting, __resetInstanceSettingsForTests, type SignupPolicy } from '../../instanceSettings.js';

const savedAdmins = process.env.ADMIN_EMAILS;
afterEach(() => {
  __resetInstanceSettingsForTests();
  if (savedAdmins === undefined) delete process.env.ADMIN_EMAILS;
  else process.env.ADMIN_EMAILS = savedAdmins;
});

const open: SignupPolicy = { mode: 'open', domains: [] };
const corp: SignupPolicy = { mode: 'domains', domains: ['corp.test'] };

describe('signupAllowedBy', () => {
  it('allows everyone in open mode', () => {
    assert.equal(signupAllowedBy(open, 'x@anything.test'), true);
  });

  it('matches the domain after the last @, case-insensitively', () => {
    assert.equal(signupAllowedBy(corp, 'Pat@CORP.test'), true);
    assert.equal(signupAllowedBy(corp, 'pat@sub.corp.test'), false, 'subdomains are not implied');
    assert.equal(signupAllowedBy(corp, 'pat@corp.test.evil.test'), false);
    assert.equal(signupAllowedBy(corp, '"corp.test@"@evil.test'), false);
  });

  it('refuses anything that is not an address once a list is set', () => {
    for (const value of [undefined, null, 42, '', 'corp.test', '@corp.test', 'pat@']) {
      assert.equal(signupAllowedBy(corp, value), false, JSON.stringify(value));
    }
  });

  it('exempts an ADMIN_EMAILS address only when the caller says the address is proven', () => {
    process.env.ADMIN_EMAILS = 'boss@outside.test';
    assert.equal(signupAllowedBy(corp, 'Boss@outside.test', { exemptAdmins: true }), true);
    assert.equal(signupAllowedBy(corp, 'Boss@outside.test'), false, 'unproven paths answer by domain alone');
    assert.equal(signupAllowedBy(corp, 'other@outside.test', { exemptAdmins: true }), false);
  });
});

describe('isSignupAllowed', () => {
  it('is open by default', async () => {
    assert.equal(await isSignupAllowed('x@anything.test'), true);
  });

  it('follows the saved setting', async () => {
    await setSetting('signup', { mode: 'domains', domains: ['corp.test'] }, 'admin@test');
    assert.equal(await isSignupAllowed('pat@corp.test'), true);
    assert.equal(await isSignupAllowed('pat@gmail.com'), false);
    await setSetting('signup', { mode: 'open', domains: [] }, 'admin@test');
    assert.equal(await isSignupAllowed('pat@gmail.com'), true);
  });
});

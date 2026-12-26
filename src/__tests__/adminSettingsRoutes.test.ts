// The admin Settings API: gated by requireAdmin, validated, attributed, and
// read by the sign-up checks.

import assert from 'node:assert/strict';
import { describe, it, before, after, afterEach } from 'node:test';
import request from 'supertest';
import crypto from 'crypto';

if (!process.env.GOOGLE_CREDENTIALS) {
  process.env.GOOGLE_CREDENTIALS = JSON.stringify({
    web: { client_id: 'x.apps.googleusercontent.com', client_secret: 's', redirect_uris: ['http://localhost:8080/auth/callback'] },
  });
}

const { createWebOnlyApp } = await import('../website/webServer.js');
const { createSession } = await import('../website/sessionStore.js');
const { createOrUpdateUser } = await import('../userStore.js');
const { __resetInstanceSettingsForTests, getSettingEntry } = await import('../instanceSettings.js');

const COOKIE_SECRET = process.env.COOKIE_SECRET || 'dev-secret-change-me';
function signCookie(val: string): string {
  const sig = crypto.createHmac('sha256', COOKIE_SECRET).update(val).digest('base64').replace(/=+$/, '');
  return `s:${val}.${sig}`;
}
const tokens = { access_token: 'a', refresh_token: 'r', scope: 'email', token_type: 'Bearer', expiry_date: Date.now() + 3_600_000 };

describe('admin settings API', () => {
  const app = createWebOnlyApp();
  const savedAdmins = process.env.ADMIN_EMAILS;
  let adminCookie: string;
  let userCookie: string;

  before(async () => {
    process.env.ADMIN_EMAILS = 'boss@settings.test';
    await createOrUpdateUser({ email: 'boss@settings.test', googleId: 'g-settings-admin', name: 'Boss' }, tokens);
    await createOrUpdateUser({ email: 'pat@settings.test', googleId: 'g-settings-user', name: 'Pat' }, tokens);
    adminCookie = `session=${signCookie(await createSession('g-settings-admin'))}`;
    userCookie = `session=${signCookie(await createSession('g-settings-user'))}`;
  });

  afterEach(() => __resetInstanceSettingsForTests());
  after(() => {
    if (savedAdmins === undefined) delete process.env.ADMIN_EMAILS; else process.env.ADMIN_EMAILS = savedAdmins;
  });

  it('answers 401 signed out and 403 to a non-admin, for reads and writes', async () => {
    assert.equal((await request(app).get('/api/admin/settings')).status, 401);
    assert.equal((await request(app).put('/api/admin/settings/signup').send({ mode: 'open' })).status, 401);
    assert.equal((await request(app).get('/api/admin/settings').set('Cookie', userCookie)).status, 403);
    const put = await request(app).put('/api/admin/settings/signup').set('Cookie', userCookie).send({ mode: 'open', domains: [] });
    assert.equal(put.status, 403);
    assert.equal((await getSettingEntry('signup')).source, 'default', 'nothing saved');
  });

  it('shows an admin the effective value and where it came from', async () => {
    const res = await request(app).get('/api/admin/settings').set('Cookie', adminCookie);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.signup, { value: { mode: 'open', domains: [] }, source: 'default' });
    assert.equal(res.body.propagationSeconds, 30);
  });

  it('saves a valid change, normalised and attributed to the admin', async () => {
    const res = await request(app).put('/api/admin/settings/signup').set('Cookie', adminCookie)
      .send({ mode: 'domains', domains: ['@Corp.Test'] });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.signup.value, { mode: 'domains', domains: ['corp.test'] });
    assert.equal(res.body.signup.source, 'admin');
    assert.equal(res.body.signup.updatedBy, 'boss@settings.test');
  });

  it('refuses an invalid body with 400 and keeps the old value', async () => {
    for (const body of [{ mode: 'domains', domains: [] }, { mode: 'everyone' }, { mode: 'domains', domains: ['a b'] }]) {
      const res = await request(app).put('/api/admin/settings/signup').set('Cookie', adminCookie).send(body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.ok(res.body.issues);
    }
    assert.equal((await getSettingEntry('signup')).source, 'default');
  });

  it('turns the sensitive-info scan on, defaults it off, and refuses a non-boolean', async () => {
    const before = await request(app).get('/api/admin/settings').set('Cookie', adminCookie);
    assert.deepEqual(before.body.sensitiveScan, { value: { enabled: false, exemptTools: [] }, source: 'default' });
    assert.equal(typeof before.body.sensitiveScanLlmConfigured, 'boolean');

    assert.equal((await request(app).put('/api/admin/settings/sensitiveScan').set('Cookie', userCookie).send({ enabled: true })).status, 403);
    assert.equal((await request(app).put('/api/admin/settings/sensitiveScan').set('Cookie', adminCookie).send({ enabled: 'yes' })).status, 400);

    const res = await request(app).put('/api/admin/settings/sensitiveScan').set('Cookie', adminCookie)
      .send({ enabled: true, exemptTools: ['listRestEndpoints', ' listRestEndpoints '] });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.sensitiveScan.value, { enabled: true, exemptTools: ['listRestEndpoints'] });
    assert.equal(res.body.sensitiveScan.updatedBy, 'boss@settings.test');
  });

  it('takes effect on the next sign-up', async () => {
    await request(app).put('/api/admin/settings/signup').set('Cookie', adminCookie).send({ mode: 'domains', domains: ['corp.test'] });
    const res = await request(app).post('/api/auth/register').send({ email: 'new@outside.test', password: 'a-long-enough-password-1' });
    assert.equal(res.status, 403);
    assert.equal(res.body.code, 'signup_domain_not_allowed');
  });

  it('tells the dashboard whether the user is an admin', async () => {
    assert.equal((await request(app).get('/api/me').set('Cookie', adminCookie)).body.isAdmin, true);
    assert.equal((await request(app).get('/api/me').set('Cookie', userCookie)).body.isAdmin, false);
  });
});

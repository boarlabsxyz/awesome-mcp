// An MCP the admin turned off (the `mcps` instance setting): hidden from the
// catalog, refused at connect, and 403 on every MCP and REST request, with
// connections kept so turning it back on restores them.

import assert from 'node:assert/strict';
import { describe, it, before, after, afterEach } from 'node:test';
import request from 'supertest';
import crypto from 'crypto';

if (!process.env.GOOGLE_CREDENTIALS) {
  process.env.GOOGLE_CREDENTIALS = JSON.stringify({
    web: { client_id: 'x.apps.googleusercontent.com', client_secret: 's', redirect_uris: ['http://localhost:8080/auth/callback'] },
  });
}

const { createWebOnlyApp, createMcpOnlyApp, createWebApp } = await import('../website/webServer.js');
const { createSession } = await import('../website/sessionStore.js');
const { createOrUpdateUser, getUserByGoogleId } = await import('../userStore.js');
const { createMcpInstance } = await import('../mcpConnectionStore.js');
const { seedDefaultCatalogs } = await import('../mcpCatalogStore.js');
const { setSetting, __resetInstanceSettingsForTests } = await import('../instanceSettings.js');

const COOKIE_SECRET = process.env.COOKIE_SECRET || 'dev-secret-change-me';
function signCookie(val: string): string {
  const sig = crypto.createHmac('sha256', COOKIE_SECRET).update(val).digest('base64').replace(/=+$/, '');
  return `s:${val}.${sig}`;
}
const tokens = { access_token: 'a', refresh_token: 'r', scope: 'email', token_type: 'Bearer', expiry_date: Date.now() + 3_600_000 };

const turnOff = (...slugs: string[]) => setSetting('mcps', { disabled: slugs }, 'boss@avail.test');

describe('turning an MCP off', () => {
  const app = createWebOnlyApp();
  const savedAdmins = process.env.ADMIN_EMAILS;
  let adminCookie: string;
  let userCookie: string;
  let apiKey: string;

  before(async () => {
    process.env.ADMIN_EMAILS = 'boss@avail.test';
    await seedDefaultCatalogs();
    await createOrUpdateUser({ email: 'boss@avail.test', googleId: 'g-avail-admin', name: 'Boss' }, tokens);
    await createOrUpdateUser({ email: 'pat@avail.test', googleId: 'g-avail-user', name: 'Pat' }, tokens);
    const pat = (await getUserByGoogleId('g-avail-user'))!;
    (pat as any).id = 4242;
    apiKey = pat.apiKey;
    await createMcpInstance(4242, 'google-docs', 'Docs', tokens as any, 'pat@avail.test');
    adminCookie = `session=${signCookie(await createSession('g-avail-admin'))}`;
    userCookie = `session=${signCookie(await createSession('g-avail-user'))}`;
  });

  afterEach(() => __resetInstanceSettingsForTests());
  after(() => {
    if (savedAdmins === undefined) delete process.env.ADMIN_EMAILS; else process.env.ADMIN_EMAILS = savedAdmins;
  });

  describe('admin API', () => {
    it('lists every connector with whether the server configures it', async () => {
      const res = await request(app).get('/api/admin/settings').set('Cookie', adminCookie);
      assert.equal(res.status, 200);
      assert.deepEqual(res.body.mcps, { value: { disabled: [] }, source: 'default' });
      const docs = res.body.connectors.find((c: any) => c.slug === 'google-docs');
      assert.deepEqual(docs, { slug: 'google-docs', name: docs.name, configured: true });
    });

    it('saves a list of known connectors, refuses an unknown one, and is admin-only', async () => {
      const ok = await request(app).put('/api/admin/settings/mcps').set('Cookie', adminCookie).send({ disabled: ['google-slides'] });
      assert.equal(ok.status, 200);
      assert.deepEqual(ok.body.mcps.value, { disabled: ['google-slides'] });
      const typo = await request(app).put('/api/admin/settings/mcps').set('Cookie', adminCookie).send({ disabled: ['google-slidez'] });
      assert.equal(typo.status, 400);
      assert.match(typo.body.issues.formErrors[0], /google-slidez/);
      const user = await request(app).put('/api/admin/settings/mcps').set('Cookie', userCookie).send({ disabled: [] });
      assert.equal(user.status, 403);
    });
  });

  describe('hidden', () => {
    it('drops it from the catalog list and the single-catalog read', async () => {
      await turnOff('google-slides');
      const list = await request(app).get('/api/v1/catalogs');
      const slugs = list.body.catalogs.map((c: any) => c.slug);
      assert.ok(!slugs.includes('google-slides'));
      assert.ok(slugs.includes('google-docs'));
      assert.equal((await request(app).get('/api/v1/catalogs/google-slides')).status, 404);
    });

    it('refuses to start a connection, finish one, or take a pasted token', async () => {
      await turnOff('google-slides', 'clickup');
      const start = await request(app).get('/connect/google-slides').set('Cookie', userCookie);
      assert.equal(start.status, 403);
      assert.match(start.text, /turned off/);
      const cb = await request(app).get('/connect/google-slides/callback?code=c&state=s').set('Cookie', userCookie);
      assert.equal(cb.status, 403);
      const paste = await request(app).post('/api/connect-token').set('Cookie', userCookie).send({ mcpSlug: 'clickup', token: 'pk_x' });
      assert.equal(paste.status, 403);
      assert.equal(paste.body.error, 'mcp_disabled');
    });

    it('marks an existing connection on the dashboard', async () => {
      await turnOff('google-docs');
      const me = await request(app).get('/api/me').set('Cookie', userCookie);
      assert.equal(me.body.connections.find((c: any) => c.mcpSlug === 'google-docs').disabledByAdmin, true);
    });
  });

  describe('blocked', () => {
    it('answers every REST call with 403 for a valid bearer, and lets it through when back on', async () => {
      await turnOff('google-docs');
      const off = await request(app).get('/api/v1/docs/recent').set('Authorization', `Bearer ${apiKey}`);
      assert.equal(off.status, 403);
      assert.equal(off.body.error, 'mcp_disabled');
      await turnOff();
      const on = await request(app).get('/api/v1/docs/recent').set('Authorization', `Bearer ${apiKey}`);
      assert.notEqual(on.status, 403, 'the same connection works again');
    });

    it('refuses a turned-off connector reached through another route\'s fallback', async () => {
      // Slack Bot routes fall back to any connection whose slug contains
      // "slack": here only a Slack (user) connection, turned off.
      await createMcpInstance(4242, 'slack', 'Slack', { access_token: 'xoxp-1' } as any, 'pat@avail.test');
      await turnOff('slack');
      const res = await request(app).get('/api/v1/slack/channels').set('Authorization', `Bearer ${apiKey}`);
      assert.equal(res.status, 403);
      assert.deepEqual(res.body, { error: 'mcp_disabled', message: res.body.message });
      assert.match(res.body.message, /"slack"/);
    });

    it('answers every request on that MCP\'s own host with 403, and lets it through when back on', async () => {
      const saved = process.env.MCP_SLUG;
      process.env.MCP_SLUG = 'google-slides';
      try {
        const host = createMcpOnlyApp(1);
        await turnOff('google-slides');
        const logged: string[] = [];
        const realError = console.error;
        console.error = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
        let off;
        try {
          off = await request(host).post('/mcp/inst-secret-id?apiKey=sk-secret').set('User-Agent', 'probe-client/1').send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
        } finally {
          console.error = realError;
        }
        assert.equal(off.status, 403);
        assert.equal(off.body.error, 'mcp_disabled');
        // A Connect that fails here leaves a diagnostic, without the id or key.
        const line = logged.find((l) => l.includes('[mcp-availability] rejected: mcp_disabled'));
        assert.ok(line, 'the refusal is logged');
        assert.match(line!, /slug=google-slides/);
        assert.match(line!, /ua="probe-client\/1"/);
        assert.ok(!line!.includes('inst-secret-id') && !line!.includes('sk-secret'), line);
        await turnOff();
        const on = await request(host).post('/mcp').send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
        assert.equal(on.status, 401, 'back to the normal auth challenge');
      } finally {
        if (saved === undefined) delete process.env.MCP_SLUG; else process.env.MCP_SLUG = saved;
      }
    });

    it('blocks the right prefix in all-in-one mode', async () => {
      const allInOne = createWebApp(1, 1, 1, 1, 1, 1, 1, 1, 1);
      await turnOff('google-slides');
      assert.equal((await request(allInOne).post('/slides').send({})).status, 403);
      assert.notEqual((await request(allInOne).post('/sheets').send({})).status, 403, 'other MCPs unaffected');
    });
  });
});

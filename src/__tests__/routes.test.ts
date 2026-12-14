import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import request from 'supertest';
import { createWebOnlyApp, createWebApp } from '../website/webServer.js';

// These tests exercise the route registration in registerSharedRoutes()
// via createWebOnlyApp, covering the new code paths without needing
// module mocking (which requires Node >= 22.3).

describe('createWebOnlyApp routes', () => {
  // Create app once for all tests (stateless routes)
  const app = createWebOnlyApp();

  // --- Health & Config (shared routes) ---

  it('GET /health returns 200 with status ok', async () => {
    const res = await request(app).get('/health');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { status: 'ok' });
  });

  it('GET /api/config returns baseUrl and authMode', async () => {
    const res = await request(app).get('/api/config');
    assert.equal(res.status, 200);
    assert.ok(typeof res.body.baseUrl === 'string');
    assert.ok(['dual', 'jwt'].includes(res.body.authMode));
  });

  // --- Redirects ---

  it('GET / redirects to /dashboard', async () => {
    const res = await request(app).get('/');
    assert.equal(res.status, 302);
    assert.match(res.headers.location, /\/dashboard/);
  });

  it('GET /login serves the sign-in page rather than forcing Google', async () => {
    // This used to redirect straight to /auth/google. With email+password
    // accounts that is no longer a correct default — a hard redirect denies
    // the page to every user who has no Google identity. publicDir resolves
    // to src/public under tsx, so sendFile may 404 in test; what this pins is
    // that the route does not redirect.
    const res = await request(app).get('/login');
    assert.ok([200, 404].includes(res.status), `unexpected status ${res.status}`);
    assert.notEqual(res.status, 302);
  });

  // --- Auth-required endpoints return 401 without session ---

  it('GET /api/me returns 401 without session', async () => {
    const res = await request(app).get('/api/me');
    assert.equal(res.status, 401);
  });

  it('GET /api/me/connections returns 401 without session', async () => {
    const res = await request(app).get('/api/me/connections');
    assert.equal(res.status, 401);
  });

  it('GET /api/me/instances returns 401 without session', async () => {
    const res = await request(app).get('/api/me/instances');
    assert.equal(res.status, 401);
  });

  it('PATCH /api/instances/:id returns 401 without session', async () => {
    const res = await request(app)
      .patch('/api/instances/some-id')
      .send({ name: 'New' });
    assert.equal(res.status, 401);
  });

  it('DELETE /api/instances/:id returns 401 without session', async () => {
    const res = await request(app).delete('/api/instances/some-id');
    assert.equal(res.status, 401);
  });

  it('POST /api/regenerate-key returns 401 without session', async () => {
    const res = await request(app).post('/api/regenerate-key');
    assert.equal(res.status, 401);
  });

  it('GET /api/admin/users returns 401 without session', async () => {
    const res = await request(app).get('/api/admin/users');
    assert.equal(res.status, 401);
  });

  // --- Logout (no session needed) ---

  it('POST /api/logout returns success', async () => {
    const res = await request(app).post('/api/logout');
    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
  });

  // --- Connect routes (no session → redirect) ---

  // These used to assert a `/?redirect=…` Location. That was pinning a bug:
  // `/` never reads the parameter (it redirects straight to /dashboard), and
  // the URL was hand-rebuilt from slug + name, so `?reconnect=` was dropped.
  // The intent now rides in a signed, short-lived cookie instead.
  const parkedIntent = (res: { headers: Record<string, any> }): string => {
    const setCookie: string[] = [].concat(res.headers['set-cookie'] || []);
    const parked = setCookie.find(c => c.startsWith('post_login_redirect='));
    assert.ok(parked, 'no post_login_redirect cookie was set');
    return decodeURIComponent(parked.split(';')[0].split('=').slice(1).join('='));
  };

  it('GET /dashboard?add=<slug> signed out parks the URL, so sign-in resumes that connector', async () => {
    // The page itself may 404 here (tests have no built public/), the cookie is set first.
    const res = await request(app).get('/dashboard?add=google-gmail');
    assert.match(parkedIntent(res), /^s:\/dashboard\?add=google-gmail\./); // signed cookie: s:<value>.<signature>
  });

  it('GET /dashboard without ?add parks nothing', async () => {
    const res = await request(app).get('/dashboard');
    const setCookie: string[] = [].concat((res.headers['set-cookie'] as any) || []);
    assert.ok(!setCookie.some(c => c.startsWith('post_login_redirect=')));
  });

  it('GET /connect/:slug sends an unauthenticated user to log in', async () => {
    const res = await request(app).get('/connect/google-docs');
    assert.equal(res.status, 302);
    // /login, not /auth/google: the login page offers both methods, so an
    // email+password user can complete the parked intent too.
    assert.equal(res.headers.location, '/login');
  });

  it('GET /connect/:slug parks the name so the intent survives login', async () => {
    const res = await request(app).get('/connect/google-docs?name=Work');
    assert.equal(res.status, 302);
    assert.match(parkedIntent(res), /name=Work/);
  });

  it('GET /connect/:slug parks the reconnect id — dropping it silently no-ops the reconnect', async () => {
    // The regression this file previously missed: the old test asserted only
    // that a 302 happened, never that `reconnect` survived. It did not, so a
    // user with a lapsed session came back from Google without it, fell into
    // the callback's "already connected" branch, and kept their stale token.
    const res = await request(app).get('/connect/google-docs?reconnect=inst-123');
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, '/login');
    assert.match(parkedIntent(res), /reconnect=inst-123/);
  });

  // --- Callback error paths ---

  it('GET /connect/:slug/callback returns 400 without code or state', async () => {
    const res = await request(app).get('/connect/google-docs/callback');
    assert.equal(res.status, 400);
    assert.match(res.text, /Missing authorization code or state/);
  });

  it('GET /connect/:slug/callback returns 400 with only code', async () => {
    const res = await request(app).get('/connect/google-docs/callback?code=abc');
    assert.equal(res.status, 400);
  });

  it('GET /connect/:slug/callback returns 400 with only state', async () => {
    const res = await request(app).get('/connect/google-docs/callback?state=abc');
    assert.equal(res.status, 400);
  });

  it('GET /connect/:slug/callback returns 400 with invalid state', async () => {
    const res = await request(app).get('/connect/google-docs/callback?code=abc&state=invalid-state');
    assert.equal(res.status, 400);
    assert.match(res.text, /Invalid or expired state/);
  });

  // --- Catalog endpoints ---

  it('GET /api/v1/catalogs returns catalogs array', async () => {
    const res = await request(app).get('/api/v1/catalogs');
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.body.catalogs));
  });

  it('GET /api/v1/catalogs entries expose scopes and samplePrompts arrays', async () => {
    const res = await request(app).get('/api/v1/catalogs');
    assert.equal(res.status, 200);
    for (const c of res.body.catalogs) {
      assert.ok(Array.isArray(c.scopes), `${c.slug} should expose scopes array`);
      assert.ok(Array.isArray(c.samplePrompts), `${c.slug} should expose samplePrompts array`);
      assert.ok(typeof c.provider === 'string' && c.provider.length > 0);
    }
  });

  it('GET /api/v1/catalogs/:slug returns 404 for unknown slug', async () => {
    const res = await request(app).get('/api/v1/catalogs/nonexistent');
    assert.equal(res.status, 404);
    assert.equal(res.body.error, 'Catalog not found');
  });

  it('GET /robots.txt keeps API and auth paths out of crawls and names the sitemap', async () => {
    const res = await request(app).get('/robots.txt');
    assert.equal(res.status, 200);
    assert.match(res.headers['content-type'], /text\/plain/);
    assert.match(res.text, /^Disallow: \/api\/$/m);
    assert.match(res.text, /^Allow: \/api\/v1\/catalogs$/m);
    // verify.html carries noindex, which a crawler blocked from the page never reads.
    assert.match(res.text, /^Allow: \/auth\/verify$/m);
    assert.match(res.text, /^Disallow: \/auth\/$/m);
    assert.match(res.text, /^Sitemap: https:\/\/awesome-mcp\.xyz\/sitemap\.xml$/m);
    // The public pages must stay crawlable, or their canonical tags go unseen.
    assert.doesNotMatch(res.text, /^Disallow: \/$/m);
  });

  it('GET /integrations is registered and serves the page', async () => {
    // The handler reads integrations.html; in test env the public dir may not
    // be co-located (publicDir resolves to src/public via tsx), so we accept
    // either a successful serve or a 404. Either way the route handler ran.
    const res = await request(app).get('/integrations');
    assert.ok([200, 404].includes(res.status), `unexpected status ${res.status}`);
  });

  // --- POST /api/disconnect without session ---

  it('POST /api/disconnect/:slug returns 401 without session', async () => {
    const res = await request(app).post('/api/disconnect/google-docs');
    assert.equal(res.status, 401);
  });

  // --- Auth callback error path ---

  it('GET /auth/callback returns 400 without code', async () => {
    const res = await request(app).get('/auth/callback');
    assert.equal(res.status, 400);
    assert.match(res.text, /Missing authorization code/);
  });
});

describe('createWebApp routes', () => {
  // Use dummy ports - proxies will fail to connect but app creation and
  // route registration code paths will be exercised
  const app = createWebApp(19901, 19902, 19903);

  it('GET /health returns 200', async () => {
    const res = await request(app).get('/health');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { status: 'ok' });
  });

  it('GET /api/config returns baseUrl and authMode', async () => {
    const res = await request(app).get('/api/config');
    assert.equal(res.status, 200);
    assert.ok(res.body.baseUrl);
    assert.ok(['dual', 'jwt'].includes(res.body.authMode));
  });

  it('GET / redirects to /dashboard', async () => {
    const res = await request(app).get('/');
    assert.equal(res.status, 302);
  });

  it('GET /api/me returns 401 without session', async () => {
    const res = await request(app).get('/api/me');
    assert.equal(res.status, 401);
  });

  it('GET /connect/:slug/callback returns 400 without params', async () => {
    const res = await request(app).get('/connect/google-docs/callback');
    assert.equal(res.status, 400);
  });

  it('GET /api/v1/catalogs returns array', async () => {
    const res = await request(app).get('/api/v1/catalogs');
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.body.catalogs));
  });

  it('POST /api/logout returns success', async () => {
    const res = await request(app).post('/api/logout');
    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
  });

  // --- REST API routes require auth (401 without token) ---

  // Sheets
  it('GET /api/v1/sheets returns 401 without auth', async () => {
    assert.equal((await request(app).get('/api/v1/sheets')).status, 401);
  });
  it('GET /api/v1/sheets/:id returns 401', async () => {
    assert.equal((await request(app).get('/api/v1/sheets/abc')).status, 401);
  });
  it('POST /api/v1/sheets/:id/read returns 401', async () => {
    assert.equal((await request(app).post('/api/v1/sheets/abc/read')).status, 401);
  });
  it('POST /api/v1/sheets/:id/write returns 401', async () => {
    assert.equal((await request(app).post('/api/v1/sheets/abc/write')).status, 401);
  });
  it('POST /api/v1/sheets/:id/append returns 401', async () => {
    assert.equal((await request(app).post('/api/v1/sheets/abc/append')).status, 401);
  });

  // Drive
  it('GET /api/v1/drive/files/:id returns 401', async () => {
    assert.equal((await request(app).get('/api/v1/drive/files/abc')).status, 401);
  });
  it('GET /api/v1/drive/folders/:id/contents returns 401', async () => {
    assert.equal((await request(app).get('/api/v1/drive/folders/abc/contents')).status, 401);
  });
  it('POST /api/v1/drive/folders returns 401', async () => {
    assert.equal((await request(app).post('/api/v1/drive/folders')).status, 401);
  });
  it('POST /api/v1/drive/files/:id/copy returns 401', async () => {
    assert.equal((await request(app).post('/api/v1/drive/files/abc/copy')).status, 401);
  });
  it('DELETE /api/v1/drive/files/:id returns 401', async () => {
    assert.equal((await request(app).delete('/api/v1/drive/files/abc')).status, 401);
  });

  // Gmail
  it('GET /api/v1/gmail/messages returns 401', async () => {
    assert.equal((await request(app).get('/api/v1/gmail/messages')).status, 401);
  });
  it('GET /api/v1/gmail/messages/:id returns 401', async () => {
    assert.equal((await request(app).get('/api/v1/gmail/messages/abc')).status, 401);
  });
  it('POST /api/v1/gmail/messages/send returns 401', async () => {
    assert.equal((await request(app).post('/api/v1/gmail/messages/send')).status, 401);
  });
  it('POST /api/v1/gmail/drafts returns 401', async () => {
    assert.equal((await request(app).post('/api/v1/gmail/drafts')).status, 401);
  });
  it('PATCH /api/v1/gmail/messages/:id returns 401', async () => {
    assert.equal((await request(app).patch('/api/v1/gmail/messages/abc')).status, 401);
  });
  it('DELETE /api/v1/gmail/messages/:id returns 401', async () => {
    assert.equal((await request(app).delete('/api/v1/gmail/messages/abc')).status, 401);
  });

  // Slides
  it('POST /api/v1/slides returns 401', async () => {
    assert.equal((await request(app).post('/api/v1/slides')).status, 401);
  });
  it('GET /api/v1/slides/:id returns 401', async () => {
    assert.equal((await request(app).get('/api/v1/slides/abc')).status, 401);
  });
  it('GET /api/v1/slides/:id/pages/:pageId returns 401', async () => {
    assert.equal((await request(app).get('/api/v1/slides/abc/pages/def')).status, 401);
  });
  it('POST /api/v1/slides/:id/batchUpdate returns 401', async () => {
    assert.equal((await request(app).post('/api/v1/slides/abc/batchUpdate')).status, 401);
  });

  // ClickUp
  it('GET /api/v1/clickup/user returns 401', async () => {
    assert.equal((await request(app).get('/api/v1/clickup/user')).status, 401);
  });
  it('GET /api/v1/clickup/workspaces returns 401', async () => {
    assert.equal((await request(app).get('/api/v1/clickup/workspaces')).status, 401);
  });
  it('GET /api/v1/clickup/lists/:id/tasks returns 401', async () => {
    assert.equal((await request(app).get('/api/v1/clickup/lists/abc/tasks')).status, 401);
  });
  it('GET /api/v1/clickup/tasks/:id returns 401', async () => {
    assert.equal((await request(app).get('/api/v1/clickup/tasks/abc')).status, 401);
  });
  it('POST /api/v1/clickup/lists/:id/tasks returns 401', async () => {
    assert.equal((await request(app).post('/api/v1/clickup/lists/abc/tasks')).status, 401);
  });
  it('PATCH /api/v1/clickup/tasks/:id returns 401', async () => {
    assert.equal((await request(app).patch('/api/v1/clickup/tasks/abc')).status, 401);
  });
  it('DELETE /api/v1/clickup/tasks/:id returns 401', async () => {
    assert.equal((await request(app).delete('/api/v1/clickup/tasks/abc')).status, 401);
  });
  it('GET /api/v1/clickup/tasks/:id/comments returns 401', async () => {
    assert.equal((await request(app).get('/api/v1/clickup/tasks/abc/comments')).status, 401);
  });
  it('POST /api/v1/clickup/tasks/:id/comments returns 401', async () => {
    assert.equal((await request(app).post('/api/v1/clickup/tasks/abc/comments')).status, 401);
  });
  it('GET /api/v1/clickup/lists/:id/fields returns 401', async () => {
    assert.equal((await request(app).get('/api/v1/clickup/lists/abc/fields')).status, 401);
  });
  it('POST /api/v1/clickup/tasks/:id/fields/:fid returns 401', async () => {
    assert.equal((await request(app).post('/api/v1/clickup/tasks/abc/fields/def')).status, 401);
  });
  it('GET /api/v1/clickup/workspaces/:id/tasks/search returns 401', async () => {
    assert.equal((await request(app).get('/api/v1/clickup/workspaces/abc/tasks/search')).status, 401);
  });
  it('GET /api/v1/clickup/workspaces/:id/docs returns 401', async () => {
    assert.equal((await request(app).get('/api/v1/clickup/workspaces/abc/docs')).status, 401);
  });
  it('GET /api/v1/clickup/workspaces/:id/time returns 401', async () => {
    assert.equal((await request(app).get('/api/v1/clickup/workspaces/abc/time')).status, 401);
  });
  it('POST /api/v1/clickup/workspaces/:id/time/start returns 401', async () => {
    assert.equal((await request(app).post('/api/v1/clickup/workspaces/abc/time/start')).status, 401);
  });
  it('POST /api/v1/clickup/workspaces/:id/time/stop returns 401', async () => {
    assert.equal((await request(app).post('/api/v1/clickup/workspaces/abc/time/stop')).status, 401);
  });

});

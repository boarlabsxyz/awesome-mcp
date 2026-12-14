// LDAP sign-in through the real web app: POST /api/auth/ldap, LDAP_ONLY, the
// sign-in page blocks, and a suspended directory account refused on the
// dashboard, the REST plane and the MCP edge.
import assert from 'node:assert/strict';
import { describe, it, before, after, beforeEach, mock } from 'node:test';
import { readFileSync } from 'node:fs';
import request from 'supertest';
import type { NextFunction } from 'express';

if (!process.env.GOOGLE_CREDENTIALS) {
  process.env.GOOGLE_CREDENTIALS = JSON.stringify({
    web: { client_id: 'test.apps.googleusercontent.com', client_secret: 's', redirect_uris: ['http://localhost:8080/auth/callback'] },
  });
}

const { createWebOnlyApp, signinPageHtml } = await import('../../../website/webServer.js');
const { __resetLdapConfigForTests } = await import('../../../auth/ldap/config.js');
const { __setLdapClientFactoryForTests } = await import('../../../auth/ldap/directory.js');
const { forgetAccountAccess } = await import('../../../auth/ldap/access.js');
const { getLinkByUserId, saveLink } = await import('../../../auth/ldap/identityStore.js');
const { getUserByEmail, loadUsers } = await import('../../../userStore.js');
const { __resetLoginRateLimitForTests, consumeLoginAttempt } = await import('../../../website/loginRateLimit.js');
const { createResourceServerMiddleware } = await import('../../../auth/resourceServerMiddleware.js');
const { fakeDirectory } = await import('./fakeDirectory.js');

const stamp = Date.now();
const CAROL = {
  dn: 'uid=carol,ou=people,dc=example,dc=com', uid: 'carol', password: 'carol-pass',
  mail: `carol-${stamp}@example.com`, cn: 'Carol', entryUUID: `CAROL-${stamp}`,
};
const SERVICE = { dn: 'cn=svc,dc=example,dc=com', password: 'svc-pass' };
const ENV = {
  LDAP_URL: 'ldaps://ldap.example.com',
  LDAP_BIND_DN: SERVICE.dn,
  LDAP_BIND_PASSWORD: SERVICE.password,
  LDAP_SEARCH_BASE: 'ou=people,dc=example,dc=com',
  LDAP_LABEL: 'Acme <account>',
};
const ALL = [...Object.keys(ENV), 'LDAP_ONLY', 'HIDE_GOOGLE_SIGNIN'];
const saved: Record<string, string | undefined> = {};

function ldapOn(extra: Record<string, string> = {}): void {
  for (const k of ALL) delete process.env[k];
  Object.assign(process.env, ENV, extra);
  __resetLdapConfigForTests();
}
function ldapOff(): void {
  for (const k of ALL) delete process.env[k];
  __resetLdapConfigForTests();
}

const app = createWebOnlyApp();

before(() => {
  for (const k of ALL) saved[k] = process.env[k];
  __setLdapClientFactoryForTests(fakeDirectory({ people: [CAROL], service: SERVICE }).factory);
});
after(() => {
  for (const k of ALL) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  __resetLdapConfigForTests();
  __setLdapClientFactoryForTests(null);
});
beforeEach(() => __resetLoginRateLimitForTests());

describe('POST /api/auth/ldap', () => {
  it('is not there without LDAP_URL', async () => {
    ldapOff();
    const res = await request(app).post('/api/auth/ldap').send({ username: 'carol', password: 'carol-pass' });
    assert.equal(res.status, 404);
  });

  it('signs in, creates the account and opens a dashboard session', async () => {
    ldapOn();
    const agent = request.agent(app);
    const res = await agent.post('/api/auth/ldap').send({ username: 'carol', password: 'carol-pass' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.email, CAROL.mail);
    assert.equal(res.body.redirectTo, '/dashboard');
    const me = await agent.get('/api/me');
    assert.equal(me.status, 200);
    assert.equal(me.body.email, CAROL.mail);
  });

  it('answers a wrong password with 401 and the same text as an unknown username', async () => {
    ldapOn();
    const wrong = await request(app).post('/api/auth/ldap').send({ username: 'carol', password: 'nope' });
    const unknown = await request(app).post('/api/auth/ldap').send({ username: 'nobody', password: 'nope' });
    assert.equal(wrong.status, 401);
    assert.equal(unknown.status, 401);
    assert.equal(wrong.body.error, unknown.body.error);
  });

  it('keeps every attempt on the shared counter: a success never clears it', async () => {
    // Otherwise one valid account could reset the global ceiling between
    // guesses at other accounts.
    ldapOn();
    for (let i = 0; i < 3; i++) {
      assert.equal((await request(app).post('/api/auth/ldap').send({ username: 'carol', password: 'carol-pass' })).status, 200);
    }
    const next = await consumeLoginAttempt('global:credentials', 3);
    assert.equal(next.allowed, false, 'three sign-ins were counted, none was cleared');
  });

  it('wants both fields, and rate-limits by username', async () => {
    ldapOn();
    assert.equal((await request(app).post('/api/auth/ldap').send({ username: 'carol' })).status, 400);
    let last;
    for (let i = 0; i < 9; i++) last = await request(app).post('/api/auth/ldap').send({ username: 'carol', password: `bad${i}` });
    assert.equal(last!.status, 429);
  });
});

describe('the sign-in page and /api/config', () => {
  const login = readFileSync(new URL('../../../../public/login.html', import.meta.url), 'utf8');
  const dashboard = readFileSync(new URL('../../../../public/dashboard.html', import.meta.url), 'utf8');

  it('drops the company-account form without LDAP, and fills in the escaped label with it', () => {
    ldapOff();
    for (const page of [login, dashboard]) {
      const html = signinPageHtml(page);
      assert.ok(!html.includes('ldap-signin') && !html.includes('__LDAP_LABEL__'));
      assert.ok(html.includes('password-signin'), 'the password form stays');
    }
    ldapOn();
    const html = signinPageHtml(login);
    assert.ok(html.includes('id="ldapForm"'));
    assert.ok(html.includes('Sign in with your Acme &lt;account&gt;'));
    assert.ok(html.includes('id="authForm"') && html.includes('href="/auth/google"'));
  });

  it('with LDAP_ONLY keeps only the company-account form', () => {
    ldapOn({ LDAP_ONLY: 'true' });
    for (const page of [login, dashboard]) {
      const html = signinPageHtml(page);
      assert.ok(html.includes('ldap'), 'the directory sign-in stays');
      assert.ok(!html.includes('href="/auth/google"'), 'no Google button (its CSS may stay)');
      assert.ok(!html.includes('mode=register'), 'no way to create a password account');
      assert.ok(!html.includes('id="authForm"'));
    }
  });

  it('reports the directory sign-in to the dashboard', async () => {
    ldapOn({ LDAP_ONLY: 'true' });
    const res = await request(app).get('/api/config');
    assert.deepEqual(res.body.ldap, { label: 'Acme <account>' });
    assert.equal(res.body.ldapOnly, true);
    assert.equal(res.body.googleSigninHidden, true);
    ldapOff();
    const off = await request(app).get('/api/config');
    assert.equal(off.body.ldap, null);
    assert.equal(off.body.ldapOnly, false);
  });
});

describe('LDAP_ONLY', () => {
  it('turns off password sign-in, sign-up, confirmation links and Google sign-in', async () => {
    ldapOn({ LDAP_ONLY: 'true' });
    for (const path of ['/api/auth/login', '/api/auth/register']) {
      const res = await request(app).post(path).send({ email: 'x@example.com', password: 'longenough123' });
      assert.equal(res.status, 403, path);
      assert.equal(res.body.code, 'ldap_only');
    }
    const verify = await request(app).post('/auth/verify').type('form').send({ token: 'anything' });
    assert.equal(verify.status, 302);
    assert.equal(verify.headers.location, '/login?verify=ldap_only');
    const google = await request(app).get('/auth/google');
    assert.equal(google.headers.location, '/login');
    assert.equal((await request(app).get('/auth/callback?code=x')).status, 403);
  });

  it('leaves them alone without it', async () => {
    ldapOn();
    const res = await request(app).post('/api/auth/login').send({ email: 'nobody@example.com', password: 'longenough123' });
    assert.equal(res.status, 401);
  });
});

describe('a suspended directory account', () => {
  async function suspendCarol(): Promise<{ id: number; apiKey: string }> {
    await loadUsers();
    const user = (await getUserByEmail(CAROL.mail))!;
    const link = (await getLinkByUserId(user.id!))!;
    await saveLink({ ...link, suspendedAt: new Date().toISOString(), suspendedReason: 'gone' });
    forgetAccountAccess(user.id!);
    return { id: user.id!, apiKey: user.apiKey };
  }

  it('is signed out of the dashboard, can use no API key, and gets back in by signing in again', async () => {
    ldapOn();
    const agent = request.agent(app);
    assert.equal((await agent.post('/api/auth/ldap').send({ username: 'carol', password: 'carol-pass' })).status, 200);
    const { apiKey } = await suspendCarol();

    const me = await agent.get('/api/me');
    assert.equal(me.status, 401);
    assert.equal(me.body.code, 'account_suspended');

    const rest = await request(app).get('/api/v1/github/search/repositories?q=x').set('Authorization', `Bearer ${apiKey}`);
    assert.equal(rest.status, 403);
    assert.equal(rest.body.code, 'account_suspended');

    const back = request.agent(app);
    assert.equal((await back.post('/api/auth/ldap').send({ username: 'carol', password: 'carol-pass' })).status, 200);
    assert.equal((await back.get('/api/me')).status, 200);
  });
});

describe('the MCP edge (resourceServerMiddleware)', () => {
  const user = { id: 7, email: 'u@example.com', apiKey: 'k', googleId: null, name: 'U', authMethod: 'ldap' as const, createdAt: '', updatedAt: '' };
  const deps = (allowed: boolean) => ({
    validateJwt: async () => { throw new Error('not a jwt'); },
    validateOpaqueToken: async () => { throw new Error('no'); },
    hasScope: () => true,
    getRequiredScope: () => null,
    mapJwtToUser: async () => user,
    resolveOAuthAccessToken: async () => user,
    isAccountAllowed: mock.fn(async () => allowed),
    resolveApiKeyUser: async () => user,
  });
  const res = () => {
    const r: any = { _status: 200, _json: null, status(c: number) { r._status = c; return r; }, setHeader() { return r; }, json(b: any) { r._json = b; return r; } };
    return r;
  };

  for (const [label, headers, query] of [
    ['an OAuth access token', { authorization: 'Bearer amcp_at_x' }, {}],
    ['an API key in the Authorization header (dual mode)', { authorization: 'Bearer plainkey.inst' }, {}],
    ['an API key in the URL (dual mode)', {}, { apiKey: 'plainkey.inst' }],
  ] as const) {
    it(`refuses ${label} with 403 on every request`, async () => {
      delete process.env.DUAL_AUTH_MODE;
      const mw = createResourceServerMiddleware(deps(false) as any);
      const r = res();
      let passed = false;
      await mw({ headers: { ...headers }, query: { ...query }, path: '/mcp', ip: '1.1.1.1' } as any, r, (() => { passed = true; }) as NextFunction);
      assert.equal(passed, false);
      assert.equal(r._status, 403);
      assert.equal(r._json.error, 'account_suspended');
    });
  }

  it('refuses an unknown API key when LDAP is on, so no token keeps an open session going', async () => {
    delete process.env.DUAL_AUTH_MODE;
    const mw = createResourceServerMiddleware({ ...deps(true), resolveApiKeyUser: async () => null } as any);
    for (const [headers, query] of [[{ authorization: 'Bearer junk' }, {}], [{}, { apiKey: 'junk' }]] as const) {
      const r = res();
      let passed = false;
      await mw({ headers: { ...headers, 'mcp-session-id': 'open-session' }, query: { ...query }, path: '/mcp', ip: '1.1.1.1' } as any, r, (() => { passed = true; }) as NextFunction);
      assert.equal(passed, false);
      assert.equal(r._status, 401);
    }
  });

  it('passes an allowed account on', async () => {
    const mw = createResourceServerMiddleware(deps(true) as any);
    let passed = false;
    await mw({ headers: { authorization: 'Bearer plainkey' }, query: {}, path: '/mcp', ip: '1.1.1.1' } as any, res(), (() => { passed = true; }) as NextFunction);
    assert.equal(passed, true);
  });
});

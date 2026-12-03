// A valid Auth0 token whose identity mapJwtToUser refuses (an unverified email
// that matches an existing account) must get a 403 on the REST plane, not
// "401 Invalid token": a REST 401 tells the client its bearer is bad and sends
// it round a re-authentication loop (root CLAUDE.md).

import assert from 'node:assert/strict';
import { describe, it, before, after, mock } from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import request from 'supertest';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rest-signup-refusal-'));
const saved = { domain: process.env.AUTH0_DOMAIN };
process.env.AUTH0_DOMAIN = 'https://refusal-test.auth0.example';
if (!process.env.GOOGLE_CREDENTIALS) {
  process.env.GOOGLE_CREDENTIALS = JSON.stringify({
    web: { client_id: 'x.apps.googleusercontent.com', client_secret: 's', redirect_uris: ['http://localhost:8080/auth/callback'] },
  });
}

const { createMcpOnlyApp } = await import('../website/webServer.js');
const { createUser } = await import('../userStore.js');

describe('REST plane: refused identities', () => {
  const realFetch = globalThis.fetch;
  let app: ReturnType<typeof createMcpOnlyApp>;

  before(() => {
    app = createMcpOnlyApp(3901);
    globalThis.fetch = mock.fn(async (input: any, init?: any) => {
      const url = String(input);
      if (url.endsWith('/userinfo')) {
        const auth = String(init?.headers?.Authorization ?? '');
        const verified = !auth.includes('unverified');
        return new Response(JSON.stringify({ sub: `auth0|${auth.slice(-12)}`, email: `new-${auth.slice(-12)}@outside.test`, email_verified: verified }), { status: 200 });
      }
      return realFetch(input, init);
    }) as any;
  });

  after(() => {
    globalThis.fetch = realFetch;
    fs.rmSync(process.env.DATA_DIR!, { recursive: true, force: true });
    if (saved.domain === undefined) delete process.env.AUTH0_DOMAIN; else process.env.AUTH0_DOMAIN = saved.domain;
  });

  it('answers an unverified email that matches an existing account with 403 email_not_verified', async () => {
    // The mocked /userinfo derives the identity from the token's last 12 chars.
    await createUser({ email: 'new-bbbbbbbbbbbb@outside.test', name: 'Existing' });
    const res = await request(app).get('/api/v1/calendars').set('Authorization', 'Bearer unverified-bbbbbbbbbbbb');
    assert.equal(res.status, 403);
    assert.equal(res.body.error, 'email_not_verified');
  });

  it('still answers a token nobody recognises with 401', async () => {
    globalThis.fetch = mock.fn(async () => new Response('{}', { status: 401 })) as any;
    const res = await request(app).get('/api/v1/calendars').set('Authorization', 'Bearer not-a-token-at-all');
    assert.equal(res.status, 401);
  });
});

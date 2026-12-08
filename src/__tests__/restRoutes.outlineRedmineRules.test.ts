// src/__tests__/restRoutes.outlineRedmineRules.test.ts
// The Outline and Redmine REST planes under the connection's access rules,
// through the real Express app, the real bearer auth and rules stored on the
// connection exactly where the dashboard saves them (providerTokens.accessRules).
// The MCP tool tests prove the wrapper; this proves the REST path loads the
// same rules for the same connection and answers a refusal 403 with the rule's
// own message.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import request from 'supertest';

import { createWebOnlyApp } from '../website/webServer.js';
import { createOrUpdateUser, getUserByGoogleId, type UserTokens } from '../userStore.js';
import { createMcpInstance, patchMcpInstanceProviderTokens, type GoogleTokens } from '../mcpConnectionStore.js';
import { clearOutlineCollectionCache, outlineRulesSource } from '../outline/accessRules.js';
import { clearRedmineProjectCache } from '../redmine/accessRules.js';

if (!process.env.GOOGLE_CREDENTIALS) {
  process.env.GOOGLE_CREDENTIALS = JSON.stringify({
    web: {
      client_id: 'test-client-id.apps.googleusercontent.com',
      client_secret: 'test-client-secret',
      redirect_uris: ['http://localhost:8080/auth/callback'],
    },
  });
}

const USER_ID = 8813;
const OUTLINE_HOST = 'wiki.rules.invalid';
const REDMINE_HOST = 'redmine.rules.invalid';

const userTokens: UserTokens = { access_token: 'a', refresh_token: 'r', scope: 'email', token_type: 'Bearer', expiry_date: Date.now() + 3600_000 };
const googleTokens: GoogleTokens = { access_token: 'a', refresh_token: 'r', scope: 'email', token_type: 'Bearer', expiry_date: Date.now() + 3600_000 };

const COLLECTIONS = [{ id: 'c-eng', name: 'Engineering' }, { id: 'c-hr', name: 'HR' }];
const DOCS: Record<string, any> = {
  'd-eng': { id: 'd-eng', title: 'Runbook', collectionId: 'c-eng', text: 'ok' },
  'd-hr': { id: 'd-hr', title: 'Salaries', collectionId: 'c-hr', text: 'secret' },
};
const PROJECTS = [{ id: 1, identifier: 'platform', name: 'Platform' }, { id: 3, identifier: 'hr', name: 'HR' }];
const ISSUES: Record<string, any> = {
  10: { id: 10, subject: 'Platform bug', project: { id: 1, name: 'Platform' } },
  30: { id: 30, subject: 'Salary review', project: { id: 3, name: 'HR' } },
};

const realFetch = globalThis.fetch;
let upstream: string[] = [];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function stubFetch(): void {
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = new URL(String(input?.url ?? input));
    const method = init.method ?? 'GET';
    upstream.push(`${url.host} ${method} ${url.pathname}`);
    if (url.host === OUTLINE_HOST) {
      const body = typeof init.body === 'string' ? JSON.parse(init.body) : {};
      if (url.pathname === '/api/collections.list') return json({ data: COLLECTIONS });
      if (url.pathname === '/api/documents.info') return DOCS[body.id] ? json({ data: DOCS[body.id] }) : json({}, 404);
      if (url.pathname === '/api/documents.search') return json({ data: Object.values(DOCS).map((d) => ({ document: d })), pagination: {} });
      if (url.pathname === '/api/documents.update') return json({ data: { ...DOCS[body.id], ...body } });
      return json({ data: {} });
    }
    if (url.host === REDMINE_HOST) {
      if (url.pathname === '/projects.json') return json({ projects: PROJECTS, total_count: 2, offset: 0, limit: 100 });
      const issue = /^\/issues\/(\d+)\.json$/.exec(url.pathname);
      if (issue && method === 'GET') return json({ issue: ISSUES[issue[1]] });
      if (url.pathname === '/issues.json' && method === 'GET') return json({ issues: Object.values(ISSUES), total_count: 2, offset: 0, limit: 25 });
      if (url.pathname === '/issues.json' && method === 'POST') return json({ issue: { id: 99 } }, 201);
      return new Response(null, { status: 204 });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
}

describe('REST data plane: Outline and Redmine access rules', () => {
  const app = createWebOnlyApp();
  let bearer: string;
  let outlineInstance: string;
  let redmineInstance: string;

  before(async () => {
    const created = await createOrUpdateUser(
      { email: 'rest-rules-ol-rm@example.com', googleId: 'google-rest-rules-ol-rm', name: 'Rules User' },
      userTokens,
    );
    bearer = created.apiKey;
    const user = await getUserByGoogleId('google-rest-rules-ol-rm');
    if (user) (user as any).id = USER_ID;
    outlineInstance = (await createMcpInstance(
      USER_ID, 'outline', 'Rules Outline', googleTokens, null,
      'outline', { access_token: 'ol-token', baseUrl: `https://${OUTLINE_HOST}` }, null,
    )).instanceId;
    redmineInstance = (await createMcpInstance(
      USER_ID, 'redmine', 'Rules Redmine', googleTokens, null,
      'redmine', { access_token: 'rm-key', baseUrl: `https://${REDMINE_HOST}` }, null,
    )).instanceId;
    stubFetch();
  });

  after(() => { globalThis.fetch = realFetch; });

  beforeEach(() => {
    upstream = [];
    clearOutlineCollectionCache();
    clearRedmineProjectCache();
  });

  const auth = () => ({ Authorization: `Bearer ${bearer}` });
  const setRules = (instanceId: string, accessRules: Record<string, unknown>) =>
    patchMcpInstanceProviderTokens(instanceId, { accessRules } as any);

  describe('Outline', () => {
    it('reads an allowed document and answers 403 with the rule for another collection', async () => {
      await setRules(outlineInstance, { allowedCollections: ['Engineering'], readOnly: false });
      const ok = await request(app).get('/api/v1/outline/documents/d-eng').set(auth());
      assert.equal(ok.status, 200);
      assert.equal(ok.body.id, 'd-eng');
      const no = await request(app).get('/api/v1/outline/documents/d-hr').set(auth());
      assert.equal(no.status, 403);
      assert.equal(no.body.reason, 'not-allowed');
      assert.match(no.body.error, /Allowed collections/);
    });

    it('filters a search and a collection list, with hiddenByRules', async () => {
      await setRules(outlineInstance, { allowedCollections: ['Engineering'], readOnly: false });
      const search = await request(app).get('/api/v1/outline/documents/search?q=x').set(auth());
      assert.equal(search.status, 200);
      assert.deepEqual(search.body.data.map((r: any) => r.document.id), ['d-eng']);
      assert.equal(search.body.hiddenByRules, 1);
      const cols = await request(app).get('/api/v1/outline/collections').set(auth());
      assert.deepEqual(cols.body.collections.map((c: any) => c.id), ['c-eng']);
      assert.equal(cols.body.hiddenByRules, 1);
    });

    it('read-only refuses a write with 403 before anything reaches Outline', async () => {
      await setRules(outlineInstance, { allowedCollections: [], readOnly: true });
      const res = await request(app).post('/api/v1/outline/documents/d-eng').set(auth()).send({ text: 'x' });
      assert.equal(res.status, 403);
      assert.equal(res.body.reason, 'read-only');
      assert.deepEqual(upstream, []);
      // An export is a read: still allowed on a read-only connection.
      const exp = await request(app).post('/api/v1/outline/collections/c-eng/export').set(auth()).send({});
      assert.notEqual(exp.status, 403);
    });

    it('answers 403 while the rules cannot be read', async () => {
      const real = outlineRulesSource.load;
      outlineRulesSource.load = async () => ({ status: 'unavailable', detail: 'db down' });
      try {
        const res = await request(app).get('/api/v1/outline/documents/d-eng').set(auth());
        assert.equal(res.status, 403);
        assert.equal(res.body.reason, 'rules-unavailable');
        assert.deepEqual(upstream, []);
      } finally {
        outlineRulesSource.load = real;
      }
    });

    it('runs unrestricted once the rules are cleared', async () => {
      await setRules(outlineInstance, { allowedCollections: [], readOnly: false });
      const res = await request(app).get('/api/v1/outline/documents/d-hr').set(auth());
      assert.equal(res.status, 200);
      assert.equal(res.body.hiddenByRules, undefined);
    });
  });

  describe('Redmine', () => {
    it('reads an allowed issue and answers 403 for another project', async () => {
      await setRules(redmineInstance, { allowedProjects: ['platform'], readOnly: false });
      const ok = await request(app).get('/api/v1/redmine/issues/10').set(auth());
      assert.equal(ok.status, 200);
      const no = await request(app).get('/api/v1/redmine/issues/30').set(auth());
      assert.equal(no.status, 403);
      assert.equal(no.body.reason, 'not-allowed');
      assert.match(no.body.error, /Allowed projects/);
    });

    it('filters an issue list with page.hiddenByRules', async () => {
      await setRules(redmineInstance, { allowedProjects: ['Platform'], readOnly: false });
      const res = await request(app).get('/api/v1/redmine/issues').set(auth());
      assert.equal(res.status, 200);
      assert.deepEqual(res.body.items.map((i: any) => i.id), [10]);
      assert.equal(res.body.page.hiddenByRules, 1);
    });

    it('refuses creating an issue in a project outside the allowlist', async () => {
      await setRules(redmineInstance, { allowedProjects: ['platform'], readOnly: false });
      const res = await request(app).post('/api/v1/redmine/issues').set(auth()).send({ projectId: 'hr', subject: 's' });
      assert.equal(res.status, 403);
      assert.ok(!upstream.some((u) => u.includes('POST /issues.json')));
    });

    it('read-only refuses table and hand-written writes before anything reaches Redmine', async () => {
      await setRules(redmineInstance, { allowedProjects: [], readOnly: true });
      const del = await request(app).post('/api/v1/redmine/issues/10/delete').set(auth()).send({});
      assert.equal(del.status, 403);
      assert.equal(del.body.reason, 'read-only');
      const upd = await request(app).post('/api/v1/redmine/issues/10').set(auth()).send({ subject: 'x' });
      assert.equal(upd.status, 403);
      assert.deepEqual(upstream, []);
    });
  });
});

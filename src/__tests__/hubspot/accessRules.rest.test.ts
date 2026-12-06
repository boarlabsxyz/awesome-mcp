// src/__tests__/hubspot/accessRules.rest.test.ts
// HubSpot access rules on the REST plane: the real web app, a real file-store
// user and HubSpot connection, and a fake HubSpot behind global fetch. The
// first suite reads the rules from the stored connection
// (providerTokens.accessRules); the rest swap them in through the
// hubspotRulesSource seam.
import assert from 'node:assert/strict';
import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import request from 'supertest';

if (!process.env.GOOGLE_CREDENTIALS) {
  process.env.GOOGLE_CREDENTIALS = JSON.stringify({
    web: {
      client_id: 'test-client-id.apps.googleusercontent.com',
      client_secret: 'test-client-secret',
      redirect_uris: ['http://localhost:8080/auth/callback'],
    },
  });
}

const { createWebOnlyApp } = await import('../../website/webServer.js');
const { createOrUpdateUser, getUserByGoogleId } = await import('../../userStore.js');
const { createMcpInstance } = await import('../../mcpConnectionStore.js');
const { hubspotRulesSource, clearHubSpotRuleCaches } = await import('../../hubspot/ruledClient.js');
type Rules = import('../../hubspot/accessRules.js').HubSpotAccessRules;

const USER_ID = 8861;
const tokens = { access_token: 'a', refresh_token: 'r', scope: 'email', token_type: 'Bearer', expiry_date: Date.now() + 3600_000 };

const OWNERS = [
  { id: '101', email: 'rep@co.com', teams: [] },
  { id: '102', email: 'other@co.com', teams: [] },
];
const RECORDS: Record<string, Record<string, unknown>> = {
  'companies/c-ok': { name: 'Visible Co', hubspot_owner_id: '101' },
  'companies/c-hidden': { name: 'Hidden Co', hubspot_owner_id: '102' },
};

type Call = { method: string; url: string; body: any };
let calls: Call[] = [];
let override: ((c: Call) => unknown | undefined) | undefined;
const realFetch = globalThis.fetch;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function installFetch(): void {
  globalThis.fetch = (async (url: any, init: any = {}) => {
    const c: Call = { method: init.method ?? 'GET', url: String(url), body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(c);
    const o = override?.(c);
    if (o !== undefined) return json(200, o);
    const path = new URL(c.url).pathname;
    if (path === '/crm/v3/owners') return json(200, { results: OWNERS });
    if (path === '/crm/v3/pipelines/deals') return json(200, { results: [{ id: 'default', label: 'Sales', stages: [] }, { id: '555', label: 'Enterprise', stages: [] }] });
    if (path === '/crm/v3/pipelines/tickets') return json(200, { results: [{ id: '0', label: 'Support', stages: [] }] });
    const rec = /^\/crm\/v3\/objects\/(\w+)\/([\w-]+)$/.exec(path);
    if (rec && c.method === 'GET') {
      const props = RECORDS[`${rec[1]}/${rec[2]}`];
      if (!props) return json(404, { message: 'nope' });
      const wanted = new URL(c.url).searchParams.get('properties')?.split(',');
      return json(200, { id: rec[2], properties: wanted ? Object.fromEntries(wanted.map(k => [k, props[k] ?? null])) : props });
    }
    if (/^\/crm\/v3\/objects\/\w+$/.test(path) && c.method === 'POST') return json(201, { id: 'new-1', properties: c.body?.properties ?? {} });
    return json(200, {});
  }) as typeof fetch;
}

const realLoad = hubspotRulesSource.load;
const useRules = (rules: Rules | undefined) => {
  hubspotRulesSource.load = async () => ({ status: 'loaded', rules });
};

describe('HubSpot REST plane under access rules', () => {
  const app = createWebOnlyApp();
  let bearer: string;
  const auth = () => ({ Authorization: `Bearer ${bearer}` });

  before(async () => {
    const created = await createOrUpdateUser(
      { email: 'hs-rules@example.com', googleId: 'google-hs-rules', name: 'HS Rules' },
      tokens,
    );
    bearer = created.apiKey;
    const user = await getUserByGoogleId('google-hs-rules');
    if (user) (user as any).id = USER_ID;
    await createMcpInstance(
      USER_ID, 'hubspot', 'Rules HubSpot', tokens, null, 'hubspot',
      { access_token: 'hs-token', accessRules: { allowedObjects: ['companies', 'contacts'], readOnly: true } } as any, null,
    );
  });
  beforeEach(() => {
    calls = [];
    override = undefined;
    clearHubSpotRuleCaches();
    installFetch();
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    hubspotRulesSource.load = realLoad;
  });
  after(() => { globalThis.fetch = realFetch; });

  describe('rules read from the stored connection', () => {
    it('read-only refuses a write with 403 and the rule\'s message, before HubSpot is called', async () => {
      const res = await request(app).post('/api/v1/hubspot/companies/c-ok').set(auth()).send({ properties: { name: 'x' } }).expect(403);
      assert.equal(res.body.reason, 'read-only');
      assert.match(res.body.error, /read-only/);
      const del = await request(app).post('/api/v1/hubspot/engagements/notes/n1/delete').set(auth()).send({}).expect(403);
      assert.equal(del.body.reason, 'read-only');
      assert.equal(calls.length, 0);
    });

    it('a disallowed object type is 403; an allowed one answers', async () => {
      const res = await request(app).get('/api/v1/hubspot/deals').set(auth()).expect(403);
      assert.equal(res.body.reason, 'not-allowed');
      assert.equal(calls.length, 0);
      await request(app).get('/api/v1/hubspot/companies/c-hidden').set(auth()).expect(200);
    });
  });

  describe('owner rules', () => {
    beforeEach(() => useRules({ allowedOwners: ['rep@co.com'] }));

    it('a record outside the rules is 403 by ID, not 404 and not 500', async () => {
      const res = await request(app).get('/api/v1/hubspot/companies/c-hidden').set(auth()).expect(403);
      assert.equal(res.body.reason, 'hidden');
      await request(app).get('/api/v1/hubspot/companies/c-ok').set(auth()).expect(200);
    });

    it('a search answers hiddenByRules and narrowedByRules in JSON, and the note in text', async () => {
      override = c => c.url.endsWith('/companies/search')
        ? { total: 2, results: [
          { id: 'c-ok', properties: { name: 'Visible Co', hubspot_owner_id: '101' } },
          { id: 'c-x', properties: { name: 'Leaked Co', hubspot_owner_id: '102' } },
        ] }
        : undefined;
      const res = await request(app).post('/api/v1/hubspot/companies/search').set(auth()).send({ query: 'co' }).expect(200);
      assert.deepEqual(res.body.results.map((r: any) => r.id), ['c-ok']);
      assert.equal(res.body.hiddenByRules, 1);
      assert.equal(res.body.narrowedByRules, true);
      const text = await request(app).post('/api/v1/hubspot/companies/search?format=text').set(auth()).send({ query: 'co' }).expect(200);
      assert.match(text.text, /1 company was hidden by this connection's access rules/);
      assert.doesNotMatch(text.text, /Leaked/);
    });

    it('the recent list is narrowed and filtered too', async () => {
      override = c => c.url.endsWith('/companies/search')
        ? { total: 1, results: [{ id: 'c-x', properties: { name: 'Leaked Co', hubspot_owner_id: '102' } }] }
        : undefined;
      const res = await request(app).get('/api/v1/hubspot/companies').set(auth()).expect(200);
      assert.deepEqual(res.body.results, []);
      assert.equal(res.body.hiddenByRules, 1);
      const sent = calls.find(c => c.url.endsWith('/companies/search'))!;
      assert.equal(sent.body.filterGroups[0].filters[0].propertyName, 'hubspot_owner_id');
    });

    it('creating an activity without an allowed owner is 403, and nothing is written', async () => {
      const res = await request(app).post('/api/v1/hubspot/notes').set(auth()).send({ body: 'x' }).expect(403);
      assert.equal(res.body.reason, 'not-allowed');
      assert.equal(calls.filter(c => c.method !== 'GET').length, 0);
      const ok = await request(app).post('/api/v1/hubspot/notes').set(auth())
        .send({ body: 'x', ownerId: '101', associateToObjectType: 'companies', associateToObjectId: 'c-ok' }).expect(201);
      assert.equal(ok.body.association.attached, true);
    });

    it('the conversations inbox is refused under record rules', async () => {
      const res = await request(app).get('/api/v1/hubspot/conversations').set(auth()).expect(403);
      assert.equal(res.body.reason, 'not-allowed');
    });
  });

  describe('pipeline rules and failures', () => {
    it('the pipelines listing carries hiddenByRules', async () => {
      useRules({ allowedPipelines: ['Enterprise'] });
      const res = await request(app).get('/api/v1/hubspot/pipelines').set(auth()).expect(200);
      assert.deepEqual(res.body.results.map((p: any) => p.id), ['555']);
      assert.equal(res.body.hiddenByRules, 1);
    });

    it('creating a deal in a disallowed pipeline is 403', async () => {
      useRules({ allowedPipelines: ['Enterprise'] });
      const res = await request(app).post('/api/v1/hubspot/deals').set(auth()).send({ dealname: 'x', properties: { pipeline: 'default' } }).expect(403);
      assert.equal(res.body.reason, 'not-allowed');
      assert.equal(calls.filter(c => c.method === 'POST').length, 0);
    });

    it('an unreadable rule store is 403 rules-unavailable, never an unfiltered answer', async () => {
      hubspotRulesSource.load = async () => ({ status: 'unavailable', detail: 'db down' });
      const res = await request(app).get('/api/v1/hubspot/companies/c-ok').set(auth()).expect(403);
      assert.equal(res.body.reason, 'rules-unavailable');
      assert.equal(calls.length, 0);
    });
  });
});

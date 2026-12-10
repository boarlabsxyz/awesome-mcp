// The PeopleForce REST plane under the connection's access rules. Rules are
// stored where the dashboard saves them (providerTokens.accessRules) and read
// through the REST session's instance id, so these tests also prove the REST
// path carries the instance id. Every catalog route is driven once with an
// unreadable rule store to prove none of them skips the rules.
import assert from 'node:assert/strict';
import { describe, it, before, beforeEach, afterEach, after } from 'node:test';
import request from 'supertest';

import { createWebOnlyApp } from '../website/webServer.js';
import { createOrUpdateUser, getUserByGoogleId, UserTokens } from '../userStore.js';
import { createMcpInstance, GoogleTokens } from '../mcpConnectionStore.js';
import { createMcpCatalog } from '../mcpCatalogStore.js';
import { REST_CATALOG } from '../restCatalog.js';
import { requireRules } from '../accessRules/core.js';
import { clearPeopleForceRulesCache, setPeopleForceRulesLoaderForTests } from '../peopleforce/accessRules.js';

if (!process.env.GOOGLE_CREDENTIALS) {
  process.env.GOOGLE_CREDENTIALS = JSON.stringify({
    web: {
      client_id: 'test-client-id.apps.googleusercontent.com',
      client_secret: 'test-client-secret',
      redirect_uris: ['http://localhost:8080/auth/callback'],
    },
  });
}

const dummyTokens: UserTokens = {
  access_token: 'acc', refresh_token: 'ref', scope: 'email',
  token_type: 'Bearer', expiry_date: Date.now() + 3600_000,
};
const emptyGoogleTokens: GoogleTokens = {
  access_token: '', refresh_token: '', scope: '', token_type: '', expiry_date: 0,
};

const EMP1 = {
  id: 1, full_name: 'Ann Eng', email: 'ann@corp.example', personal_email: 'ann@home.example',
  date_of_birth: '1990-01-01', department: { id: 10, name: 'Engineering' },
};
const EMP2 = { id: 2, full_name: 'Bob Sales', email: 'bob@corp.example', department: { id: 20, name: 'Sales' } };

describe('REST data plane: PeopleForce access rules', () => {
  const app = createWebOnlyApp();
  const realFetch = globalThis.fetch;
  let calls: Array<{ method: string; path: string }> = [];
  const keys: Record<string, string> = {};
  let savedComp: string | undefined;

  async function connect(label: string, accessRules?: Record<string, unknown>): Promise<string> {
    const email = `pf-rules-${label}@example.com`;
    await createOrUpdateUser({ email, googleId: `google-pf-rules-${label}`, name: label }, dummyTokens);
    const user = await getUserByGoogleId(`google-pf-rules-${label}`);
    await createMcpInstance(
      (user as any).id, 'peopleforce', `PF ${label}`, emptyGoogleTokens, null,
      'peopleforce', { access_token: 'pf-key', ...(accessRules ? { accessRules } : {}) } as any, null,
    );
    return (user as any).apiKey;
  }

  before(async () => {
    await createMcpCatalog({
      slug: 'peopleforce', name: 'PeopleForce MCP', description: 'test',
      iconUrl: '', mcpUrl: '/peopleforce', provider: 'peopleforce', scopes: [],
      googleClientId: null, googleClientSecret: null, oauthScopes: [],
      isLocal: true, isActive: true,
    });
    keys.none = await connect('none');
    keys.readOnly = await connect('ro', { readOnly: true });
    keys.eng = await connect('eng', { allowedDepartments: ['Engineering'] });
    keys.hide = await connect('hide', { hideSalaries: true, hidePersonalFields: true });
  });

  beforeEach(() => {
    calls = [];
    clearPeopleForceRulesCache();
    savedComp = process.env.PEOPLEFORCE_COMPENSATION_EMAILS;
    process.env.PEOPLEFORCE_COMPENSATION_EMAILS = 'pf-rules-none@example.com,pf-rules-hide@example.com';
    globalThis.fetch = (async (url: any, init: any = {}) => {
      const u = new URL(String(url));
      if (u.hostname.includes('peopleforce')) calls.push({ method: init.method ?? 'GET', path: u.pathname });
      const p = u.pathname.replace(/^\/api\/public\/v[23]/, '');
      const list = (data: unknown[]) => ({ data, metadata: { pagination: { page: 1, pages: 1 } } });
      let body: unknown = list([]);
      if (p === '/departments') body = list([{ id: 10, name: 'Engineering' }, { id: 20, name: 'Sales' }]);
      else if (p === '/employees') body = list([EMP1, EMP2]);
      else if (p === '/employees/1') body = { data: EMP1 };
      else if (p === '/employees/2') body = { data: EMP2 };
      else if (p === '/recruitment/candidates/5') body = { data: { id: 5, full_name: 'Cand', desired_salary: 5000 } };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    setPeopleForceRulesLoaderForTests(null);
    if (savedComp === undefined) delete process.env.PEOPLEFORCE_COMPENSATION_EMAILS;
    else process.env.PEOPLEFORCE_COMPENSATION_EMAILS = savedComp;
  });

  after(() => { globalThis.fetch = realFetch; });

  const get = (key: string, path: string) => request(app).get(path).set('Authorization', `Bearer ${key}`);
  const post = (key: string, path: string, body: unknown) =>
    request(app).post(path).set('Authorization', `Bearer ${key}`).send(body as object);

  it('no rules: the employee list is complete and carries no hiddenByRules field', async () => {
    const res = await get(keys.none, '/api/v1/peopleforce/employees');
    assert.equal(res.status, 200);
    assert.equal(res.body.data.length, 2);
    assert.equal('hiddenByRules' in res.body, false);
  });

  it('read-only refuses every POST with 403 and the rule message, before any upstream call', async () => {
    const writes = [
      ['/api/v1/peopleforce/leave-requests', { employeeId: 1, leaveTypeId: 4, startsOn: '2026-01-01', endsOn: '2026-01-02' }],
      ['/api/v1/peopleforce/recruitment/candidates/5/notes', { body: 'x' }],
      ['/api/v1/peopleforce/recruitment/vacancies/7/applications/8/move', { pipelineStageId: 9 }],
      ['/api/v1/peopleforce/recruitment/vacancies/7/applications/8/disqualify', { disqualifyReasonId: 3 }],
    ] as const;
    for (const [path, body] of writes) {
      calls = [];
      const res = await post(keys.readOnly, path, body);
      assert.equal(res.status, 403, path);
      assert.equal(res.body.reason, 'read-only', path);
      assert.match(res.body.error, /read-only/);
      assert.deepEqual(calls, [], `${path} reached PeopleForce`);
    }
  });

  it('allowed departments: the list is filtered with hiddenByRules, and a hidden employee is 403', async () => {
    const list = await get(keys.eng, '/api/v1/peopleforce/employees');
    assert.equal(list.status, 200);
    assert.deepEqual(list.body.data.map((e: any) => e.id), [1]);
    assert.equal(list.body.hiddenByRules, 1);

    const text = await get(keys.eng, '/api/v1/peopleforce/employees?format=text');
    assert.match(text.text, /1 result on this page was hidden/);

    const hidden = await get(keys.eng, '/api/v1/peopleforce/employees/2');
    assert.equal(hidden.status, 403);
    assert.equal(hidden.body.reason, 'hidden');

    const nested = await get(keys.eng, '/api/v1/peopleforce/employees/2/leave-balances');
    assert.equal(nested.status, 403);

    const ok = await get(keys.eng, '/api/v1/peopleforce/employees/1');
    assert.equal(ok.status, 200);
    assert.equal(ok.body.data.id, 1);
  });

  it('hide rules: personal and pay keys are stripped from REST JSON; salaries are refused', async () => {
    const emp = await get(keys.hide, '/api/v1/peopleforce/employees/1');
    assert.equal(emp.status, 200);
    assert.equal(emp.body.data.personal_email, undefined);
    assert.equal(emp.body.data.date_of_birth, undefined);
    assert.equal(emp.body.data.email, 'ann@corp.example');

    const cand = await get(keys.hide, '/api/v1/peopleforce/recruitment/candidates/5');
    assert.equal(cand.body.data.desired_salary, undefined);

    calls = [];
    const sal = await get(keys.hide, '/api/v1/peopleforce/employees/1/salaries');
    assert.equal(sal.status, 403);
    assert.equal(sal.body.code, undefined, 'a rule refusal is not the key\'s compensation restriction');
    assert.match(sal.body.error, /Hide salaries/);
    assert.deepEqual(calls, []);
  });

  it('every catalog route refuses with 403 rules-unavailable when the rule store cannot be read', async () => {
    setPeopleForceRulesLoaderForTests(async (_id, label) => requireRules({ status: 'unavailable', detail: 'db down' }, label) as any);
    const entries = REST_CATALOG.filter(e => e.service === 'peopleforce' && e.status === 'live');
    assert.ok(entries.length >= 50);
    for (const e of entries) {
      const path = e.path
        .replace(/\{date\}/g, '2026-01-01')
        .replace(/\{categoryId\}/g, '1')
        .replace(/\{[^}]+\}/g, '1');
      calls = [];
      const res = e.method === 'GET' ? await get(keys.none, path) : await post(keys.none, path, {});
      assert.equal(res.status, 403, `${e.method} ${e.path} -> ${res.status} ${JSON.stringify(res.body)}`);
      assert.equal(res.body.reason, 'rules-unavailable', `${e.method} ${e.path}`);
      assert.deepEqual(calls, [], `${e.method} ${e.path} reached PeopleForce`);
    }
  });
});

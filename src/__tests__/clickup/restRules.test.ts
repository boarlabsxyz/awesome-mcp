// src/__tests__/clickup/restRules.test.ts
// ClickUp access rules on the REST plane: every route is classified, and the
// gate + listing filters hold on real handlers (supertest, stubbed ClickUp).
import assert from 'node:assert/strict';
import { describe, it, before, after, beforeEach } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
const { createMcpInstance, patchMcpInstanceProviderTokens } = await import('../../mcpConnectionStore.js');
const { REST_CATALOG } = await import('../../restCatalog.js');
const { CLICKUP_REST_RULES } = await import('../../clickup/restRules.js');
const { __resetClickUpScopeCacheForTests, __setClickUpRulesLoaderForTests } = await import('../../clickup/accessRules.js');
const { requireRules } = await import('../../accessRules/core.js');

const here = path.dirname(fileURLToPath(import.meta.url));
const webServerSource = fs.readFileSync(path.join(here, '../../website/webServer.ts'), 'utf8');

/** Every ClickUp route webServer.ts registers, as `METHOD /path`. */
function registeredClickUpRoutes(): Set<string> {
  const out = new Set<string>();
  // app.get('/api/v1/...', requireClickUpApiKey, ...) — possibly across lines.
  const direct = /app\.(get|post|patch|delete|put)\(\s*'([^']+)',\s*requireClickUpApiKey\b/g;
  for (const m of webServerSource.matchAll(direct)) out.add(`${m[1].toUpperCase()} ${m[2]}`);
  // The table-driven writes: every `path:` inside CLICKUP_WRITE_ROUTES is a POST.
  const table = webServerSource.slice(
    webServerSource.indexOf('const CLICKUP_WRITE_ROUTES'),
    webServerSource.indexOf('for (const route of CLICKUP_WRITE_ROUTES)'),
  );
  for (const m of table.matchAll(/path: '([^']+)'/g)) out.add(`POST ${m[1]}`);
  return out;
}

describe('ClickUp REST access rules: classification', () => {
  it('classifies every route webServer.ts registers with requireClickUpApiKey, and nothing else', () => {
    const registered = registeredClickUpRoutes();
    assert.ok(registered.size >= 50, `found only ${registered.size} routes; did the source scan break?`);
    const table = new Set(Object.keys(CLICKUP_REST_RULES));
    const unclassified = [...registered].filter((k) => !table.has(k));
    const stale = [...table].filter((k) => !registered.has(k));
    assert.deepEqual(unclassified, [], 'routes with no access-rules classification');
    assert.deepEqual(stale, [], 'classified routes that no longer exist');
  });

  it('covers every ClickUp endpoint in src/restCatalog.ts', () => {
    const table = new Set(Object.keys(CLICKUP_REST_RULES));
    const missing = REST_CATALOG
      .filter((e: any) => e.service === 'clickup' && e.status === 'live')
      .map((e: any) => `${e.method} ${e.path.split('?')[0].replace(/\{(\w+)\}/g, ':$1')}`)
      .filter((k: string) => !table.has(k));
    assert.deepEqual(missing, []);
  });

  it('names a mirrored MCP tool for every write, so refusals say what was refused', () => {
    for (const [key, rule] of Object.entries(CLICKUP_REST_RULES)) {
      assert.ok(rule.tool, key);
      if (/^(PATCH|DELETE) /.test(key)) assert.equal(rule.access, 'write', key);
    }
  });
});

// ---------------------------------------------------------------------------

const USER_ID = 8811;
const realFetch = globalThis.fetch;
let calls: string[] = [];

const TASKS: Record<string, any> = {
  t1: { id: 't1', name: 'In backlog', list: { id: 'l1' }, folder: { id: 'f1' }, space: { id: 's1' } },
  t2: { id: 't2', name: 'Payroll run', list: { id: 'l2' }, folder: { id: 'f2' }, space: { id: 's2' } },
};

function stubFetch(): void {
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = String(typeof input === 'string' ? input : input?.url ?? input);
    const p = new URL(url).pathname.replace(/^\/api\/v[23]/, '');
    calls.push(`${init.method ?? 'GET'} ${p}`);
    let json: any = {};
    let status = 200;
    let m: RegExpMatchArray | null;
    if (p === '/team') json = { teams: [{ id: 'ws1', name: 'WS' }, { id: 'ws9', name: 'Other' }] };
    else if (p === '/team/ws1/space') json = { spaces: [{ id: 's1', name: 'Ops' }, { id: 's2', name: 'Secret' }] };
    else if (p === '/team/ws9/space') json = { spaces: [] };
    else if (p === '/space/s1/folder') json = { folders: [{ id: 'f1', name: 'Q4', space: { id: 's1' }, task_count: 9, lists: [{ id: 'l1', name: 'Backlog' }, { id: 'l5', name: 'Other' }] }] };
    else if (p === '/space/s2/folder') json = { folders: [{ id: 'f2', name: 'Hidden', space: { id: 's2' }, lists: [{ id: 'l2', name: 'Payroll' }] }] };
    else if (/^\/space\/s\d\/list$/.test(p)) json = { lists: [] };
    else if ((m = p.match(/^\/task\/(\w+)$/))) { if (TASKS[m[1]]) json = TASKS[m[1]]; else { status = 404; json = { err: 'not found' }; } }
    else if (p === '/team/ws1/task') json = { tasks: [TASKS.t1, TASKS.t2] };
    else if (p === '/workspaces/ws1/docs') json = { docs: [{ id: 'd1', parent: { id: 'l1', type: 6 } }, { id: 'd2', parent: { id: 'l2', type: 6 } }] };
    return new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

describe('ClickUp REST access rules: gate and filters', () => {
  const app = createWebOnlyApp();
  let bearer: string;
  let instanceId: string;
  const auth = () => ({ Authorization: `Bearer ${bearer}` });
  const setRules = (accessRules: unknown) => patchMcpInstanceProviderTokens(instanceId, { accessRules });

  before(async () => {
    const created = await createOrUpdateUser(
      { email: 'cu-rules@example.com', googleId: 'google-cu-rules', name: 'CU Rules' },
      { access_token: 'a', refresh_token: 'r', scope: 'email', token_type: 'Bearer', expiry_date: Date.now() + 3600_000 },
    );
    bearer = created.apiKey;
    const user = await getUserByGoogleId('google-cu-rules');
    if (user) (user as any).id = USER_ID;
    const conn = await createMcpInstance(
      USER_ID, 'clickup', 'Rules ClickUp',
      { access_token: 'x', refresh_token: 'y', scope: 'email', token_type: 'Bearer', expiry_date: Date.now() + 3600_000 },
      null, 'clickup', { access_token: 'cu-token', accessRules: { allowedLists: ['Backlog'] } } as any, null,
    );
    instanceId = conn.instanceId;
    stubFetch();
  });
  after(() => { globalThis.fetch = realFetch; __setClickUpRulesLoaderForTests(); });
  beforeEach(async () => {
    calls = [];
    __resetClickUpScopeCacheForTests();
    __setClickUpRulesLoaderForTests();
    await setRules({ allowedLists: ['Backlog'] });
  });

  it('serves an allowed task and answers 403 with the rule for one outside the allowlist', async () => {
    const ok = await request(app).get('/api/v1/clickup/tasks/t1').set(auth());
    assert.equal(ok.status, 200);
    assert.equal(ok.body.id, 't1');
    const denied = await request(app).get('/api/v1/clickup/tasks/t2').set(auth());
    assert.equal(denied.status, 403);
    assert.equal(denied.body.reason, 'not-allowed');
    assert.match(denied.body.error, /task t2 is outside/);
  });

  it('filters listings and reports hiddenByRules', async () => {
    const spaces = await request(app).get('/api/v1/clickup/workspaces/ws1/spaces').set(auth());
    assert.equal(spaces.status, 200);
    assert.deepEqual(spaces.body.spaces.map((s: any) => s.id), ['s1']);
    assert.equal(spaces.body.hiddenByRules, 1);

    const folders = await request(app).get('/api/v1/clickup/spaces/s1/folders').set(auth());
    assert.equal(folders.status, 200);
    assert.deepEqual(folders.body.folders[0].lists.map((l: any) => l.id), ['l1'], 'hidden nested list cut');
    assert.equal(folders.body.folders[0].task_count, undefined, 'task_count would count hidden lists');

    const tasks = await request(app).get('/api/v1/clickup/workspaces/ws1/tasks/filter').set(auth());
    assert.deepEqual(tasks.body.tasks.map((t: any) => t.id), ['t1']);
    assert.equal(tasks.body.hiddenByRules, 1);
    assert.equal(tasks.body.upstreamCount, 2);

    const docs = await request(app).get('/api/v1/clickup/workspaces/ws1/docs').set(auth());
    assert.deepEqual(docs.body.docs.map((d: any) => d.id), ['d1']);
    assert.equal(docs.body.hiddenByRules, 1);
  });

  it('checks the destination of a move and the target of an add-to-list', async () => {
    const move = await request(app).post('/api/v1/clickup/tasks/t1/move').set(auth()).send({ listId: 'l2' });
    assert.equal(move.status, 403);
    assert.match(move.body.error, /list l2/);
    const add = await request(app).post('/api/v1/clickup/tasks/t1/lists/l2').set(auth());
    assert.equal(add.status, 403);
    assert.equal(calls.some((c) => c.startsWith('PUT') || c.startsWith('POST')), false, 'nothing written');
  });

  it('refuses every write route on a read-only connection before any upstream call', async () => {
    await setRules({ readOnly: true });
    const writes = Object.entries(CLICKUP_REST_RULES).filter(([, r]) => r.access === 'write').map(([k]) => k);
    for (const key of writes) {
      const [method, route] = key.split(' ');
      const url = route.replace(/:(\w+)/g, (_m, name) => (name === 'taskId' ? 't1' : name === 'listId' ? 'l1' : `x-${name}`));
      calls = [];
      const res = await (request(app) as any)[method.toLowerCase()](url).set(auth()).send({ listId: 'l1', name: 'x' });
      assert.equal(res.status, 403, `${key} answered ${res.status}`);
      assert.equal(res.body.reason, 'read-only', key);
      assert.equal(calls.length, 0, `${key} called ClickUp before refusing`);
    }
    const read = await request(app).get('/api/v1/clickup/tasks/t2').set(auth());
    assert.equal(read.status, 200, 'reads are unaffected by read-only');
  });

  it('answers 403 when the rule store cannot be read', async () => {
    __setClickUpRulesLoaderForTests(async () => requireRules({ status: 'unavailable', detail: 'db down' }, 'ClickUp'));
    const res = await request(app).get('/api/v1/clickup/workspaces').set(auth());
    assert.equal(res.status, 403);
    assert.equal(res.body.reason, 'rules-unavailable');
    assert.equal(calls.length, 0);
  });

  it('answers 403 naming a rule entry that matches nothing', async () => {
    await setRules({ allowedSpaces: ['Nowhere'] });
    const res = await request(app).get('/api/v1/clickup/workspaces').set(auth());
    assert.equal(res.status, 403);
    assert.match(res.body.error, /allowed space "Nowhere"/);
  });

  it('keeps unrestricted responses unchanged', async () => {
    await setRules(undefined);
    const res = await request(app).get('/api/v1/clickup/workspaces/ws1/spaces').set(auth());
    assert.equal(res.status, 200);
    assert.equal(res.body.spaces.length, 2);
    assert.equal('hiddenByRules' in res.body, false);
  });
});

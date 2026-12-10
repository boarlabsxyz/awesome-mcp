// src/__tests__/redmine/accessRules.test.ts
// Redmine access rules: the classification every tool and REST route must
// carry, the client wrapper's checks against a fake client, the time-entry scan
// under a filter, and the real tool handlers driven over a stubbed fetch.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { AccessRuleDenied } from '../../accessRules/core.js';
import { RedmineClient, formatIssueList, renderPageLine } from '../../redmine/apiHelpers.js';
import {
  REDMINE_CLIENT_INTERNAL_METHODS,
  REDMINE_RULED_METHODS,
  REDMINE_TOOL_ACCESS,
  clearRedmineProjectCache,
  redmineRulesSource,
  ruleRedmineClient,
  type RedmineRules,
} from '../../redmine/accessRules.js';
import { scanTimeEntries } from '../../redmine/ops.js';
import { REDMINE_WRITE_ROUTES } from '../../redmine/restRoutes.js';
import { REST_CATALOG } from '../../restCatalog.js';

const toolMap = new Map<string, { execute: (...a: any[]) => any; parameters: any; annotations?: any }>();
const FastMCPModule = await import('fastmcp');
const origAddTool = FastMCPModule.FastMCP.prototype.addTool;
FastMCPModule.FastMCP.prototype.addTool = function (tool: any) {
  toolMap.set(tool.name, tool);
  return origAddTool.call(this, tool);
};
await import('../../redmine/server.js');
FastMCPModule.FastMCP.prototype.addTool = origAddTool;

const isDenied = (reason?: string) => (err: unknown) =>
  err instanceof AccessRuleDenied && (reason === undefined || err.reason === reason);

// ---------------------------------------------------------------------------
// Fixtures: an allowed project, its subproject (NOT allowed unless listed), HR.
// ---------------------------------------------------------------------------

const PROJECTS = [
  { id: 1, identifier: 'platform', name: 'Platform' },
  { id: 2, identifier: 'platform-sub', name: 'Platform Sub', parent: { id: 1, name: 'Platform' } },
  { id: 3, identifier: 'hr', name: 'HR' },
];
const proj = (id: number) => ({ id, name: PROJECTS.find((p) => p.id === id)!.name });
const ISSUES: Record<string, any> = {
  10: { id: 10, subject: 'Platform bug', project: proj(1) },
  20: { id: 20, subject: 'Sub task', project: proj(2) },
  30: { id: 30, subject: 'Salary review', project: proj(3) },
};
const page = (n: number) => ({ total_count: n, offset: 0, limit: 25 });

function fakeClient() {
  const calls: Array<[string, ...unknown[]]> = [];
  const rec = (name: string, ...args: unknown[]) => calls.push([name, ...args]);
  const client: any = {
    baseUrl: 'https://redmine.test.invalid',
    async listProjects(q: any) { rec('listProjects', q); return { items: PROJECTS, page: page(3) }; },
    async getProject(id: any) { rec('getProject', id); return { project: PROJECTS.find((p) => String(p.id) === String(id) || p.identifier === id) }; },
    async listIssues(q: any) { rec('listIssues', q); return { items: Object.values(ISSUES), page: page(3) }; },
    async getIssue(id: any) { rec('getIssue', id); return { issue: ISSUES[String(id)] }; },
    async updateIssue(id: any, body: any) { rec('updateIssue', id, body); },
    async createIssue(body: any) { rec('createIssue', body); return { issue: { id: 99 } }; },
    async deleteIssue(id: any) { rec('deleteIssue', id); },
    async createIssueRelation(id: any, body: any) { rec('createIssueRelation', id, body); return { relation: { id: 5 } }; },
    async listVersions(p: any) { rec('listVersions', p); return { items: [{ id: 7, project: proj(1) }, { id: 8, project: proj(3) }], page: page(2) }; },
    async getUser(id: any) {
      rec('getUser', id);
      return { user: { id, memberships: [{ project: proj(1), roles: [] }, { project: proj(3), roles: [] }] } };
    },
    async request(method: string, path: string) {
      rec('request', method, path);
      if (path.startsWith('/memberships/')) return { membership: { id: 1, project: proj(3) } };
      if (path.startsWith('/relations/')) return { relation: { issue_id: 10, issue_to_id: 30 } };
      return {};
    },
    async deleteMembership(id: any) { rec('deleteMembership', id); },
    async deleteIssueRelation(id: any) { rec('deleteIssueRelation', id); },
    async search(q: any) {
      rec('search', q);
      return { items: [{ id: Number(q.project_id ?? 0), title: `hit in ${q.project_id}`, datetime: `2026-01-0${q.project_id ?? 9}` }], page: { total_count: 1 } };
    },
    async listTrackers() { rec('listTrackers'); return { items: [], page: {} }; },
  };
  return { client: client as RedmineClient, calls };
}

const ruled = (rules: RedmineRules, key = `k-${Math.random()}`) => {
  const f = fakeClient();
  return { ...f, ruled: ruleRedmineClient(f.client, rules, key) };
};
const names = (calls: Array<[string, ...unknown[]]>) => calls.map((c) => c[0]);

beforeEach(() => clearRedmineProjectCache());

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

describe('Redmine access-rule classification', () => {
  it('classifies every registered tool, and nothing that is not registered', () => {
    const unclassified = [...toolMap.keys()].filter((n) => !(n in REDMINE_TOOL_ACCESS));
    assert.deepEqual(unclassified, [], `unclassified tools: ${unclassified.join(', ')}`);
    assert.deepEqual(Object.keys(REDMINE_TOOL_ACCESS).filter((n) => !toolMap.has(n)), []);
  });

  it('calls a tool a write exactly when it is annotated as changing something', () => {
    for (const [name, tool] of toolMap) {
      const access = REDMINE_TOOL_ACCESS[name];
      if (access === 'exempt') continue;
      assert.equal(access === 'write', tool.annotations?.readOnlyHint === false, `${name} is ${access}`);
    }
  });

  it('gives every Redmine REST endpoint a classified tool, and every REST write a write tool', () => {
    const entries = REST_CATALOG.filter((e) => e.service === 'redmine');
    assert.ok(entries.length > 40);
    for (const e of entries) {
      const access = REDMINE_TOOL_ACCESS[e.mcpToolName];
      assert.ok(access, `${e.method} ${e.path} → ${e.mcpToolName} unclassified`);
      if (e.method === 'POST') assert.equal(access, 'write', `${e.path} is a POST but ${e.mcpToolName} is ${access}`);
    }
    for (const route of REDMINE_WRITE_ROUTES) assert.equal(REDMINE_TOOL_ACCESS[route.tool], 'write', route.path);
  });

  it('never calls the unruled client helper from a tool body', () => {
    const src = readFileSync(new URL('../../redmine/server.ts', import.meta.url), 'utf8');
    assert.doesNotMatch(src, /\bwithRedmineClient\(/);
  });

  it('wraps every public RedmineClient method (an unknown one fails closed)', () => {
    const ruledClient = ruleRedmineClient(new RedmineClient('t', 'https://redmine.invalid'), { readOnly: true });
    const covered = new Set((ruledClient as any)[REDMINE_RULED_METHODS] as string[]);
    const methods = Object.getOwnPropertyNames(RedmineClient.prototype).filter((n) => n !== 'constructor');
    const missing = methods.filter((n) => !covered.has(n) && !REDMINE_CLIENT_INTERNAL_METHODS.includes(n));
    assert.deepEqual(missing, [], `RedmineClient methods with no access-rule decision: ${missing.join(', ')}`);
    assert.throws(() => (ruledClient as any).request('GET', '/issues.json'), isDenied());
  });
});

// ---------------------------------------------------------------------------
// The wrapper
// ---------------------------------------------------------------------------

describe('ruleRedmineClient', () => {
  it('returns the client untouched when no rule is set', () => {
    const { client } = fakeClient();
    assert.equal(ruleRedmineClient(client, undefined), client);
  });

  it('resolves identifiers, names and ids, and leaves subprojects out', async () => {
    for (const entry of ['platform', 'PLATFORM', '1']) {
      const { ruled: c } = ruled({ allowedProjects: [entry] });
      assert.equal((await c.getIssue(10)).issue?.id, 10);
      await assert.rejects(c.getIssue(20), isDenied('not-allowed'), 'subproject issue');
      await assert.rejects(c.getIssue(30), isDenied('not-allowed'));
    }
  });

  it('refuses, naming the entry, when an allowlist entry matches no project', async () => {
    const { ruled: c } = ruled({ allowedProjects: ['platform', 'ghost'] });
    await assert.rejects(c.getIssue(10), (err: unknown) => isDenied()(err) && /"ghost"/.test((err as Error).message));
  });

  it('filters issue lists by each issue\'s own project, counting the hidden rows', async () => {
    const { ruled: c, calls } = ruled({ allowedProjects: ['platform'] });
    const res = await c.listIssues({ offset: 0, limit: 25 });
    assert.deepEqual(res.items.map((i) => i.id), [10]);
    assert.equal(res.page.hiddenByRules, 2);
    // One allowed project: the query is narrowed to it.
    assert.equal((calls.find((x) => x[0] === 'listIssues')![1] as any).project_id, '1');
    await assert.rejects(c.listIssues({ project_id: 'hr' }), isDenied());
  });

  it('shows only allowed projects', async () => {
    const { ruled: c } = ruled({ allowedProjects: ['platform', 'hr'] });
    const res = await c.listProjects({ offset: 0, limit: 25 });
    assert.deepEqual(res.items.map((p) => p.id), [1, 3]);
    assert.equal(res.page.hiddenByRules, 1);
    await assert.rejects(c.getProject('platform-sub'), isDenied());
  });

  it('checks both projects when an issue moves, and both issues of a relation', async () => {
    const { ruled: c, calls } = ruled({ allowedProjects: ['platform'] });
    await assert.rejects(c.updateIssue(10, { project_id: 3 }), isDenied());
    await assert.rejects(c.createIssueRelation(10, { issue_to_id: 30, relation_type: 'blocks' }), isDenied());
    await assert.rejects(c.deleteIssueRelation(5), isDenied());
    await c.updateIssue(10, { subject: 'ok' });
    assert.deepEqual(names(calls).filter((n) => ['updateIssue', 'createIssueRelation', 'deleteIssueRelation'].includes(n)), ['updateIssue']);
  });

  it('refuses creating a project and deleting a membership in another project', async () => {
    const { ruled: c, calls } = ruled({ allowedProjects: ['platform'] });
    await assert.rejects(c.createProject({ name: 'n', identifier: 'n' }), isDenied());
    await assert.rejects(c.deleteMembership(1), isDenied());
    assert.ok(!names(calls).includes('deleteMembership'));
  });

  it('keeps only versions owned by an allowed project, and strips other projects from a user', async () => {
    const { ruled: c } = ruled({ allowedProjects: ['platform'] });
    const versions = await c.listVersions('platform');
    assert.deepEqual(versions.items.map((v) => v.id), [7]);
    assert.equal(versions.page.hiddenByRules, 1);
    const user = await c.getUser(4, ['memberships']);
    assert.deepEqual(user.user?.memberships?.map((m) => m.project?.id), [1]);
  });

  it('pins a search to allowed projects: one at a time, never "all"', async () => {
    const { ruled: c, calls } = ruled({ allowedProjects: ['platform', 'hr'] });
    const res = await c.search({ q: 'x', scope: 'all', offset: 0, limit: 25 });
    const searched = calls.filter((x) => x[0] === 'search').map((x) => x[1] as any);
    assert.deepEqual(searched.map((q) => q.project_id).sort(), ['1', '3']);
    assert.ok(searched.every((q) => q.scope === undefined));
    assert.equal(res.items.length, 2);
    assert.equal(res.page.total_count, 2);
    await assert.rejects(c.search({ q: 'x', project_id: 'platform-sub' }), isDenied());
  });

  it('read-only refuses every write method before it reaches Redmine', async () => {
    const { ruled: c, calls } = ruled({ readOnly: true });
    await assert.rejects(c.createIssue({ project_id: 1, subject: 's' }), isDenied('read-only'));
    await assert.rejects(c.updateIssue(10, { subject: 's' }), isDenied('read-only'));
    await assert.rejects(c.deleteIssue(10), isDenied('read-only'));
    await assert.rejects(c.deleteMembership(1), isDenied('read-only'));
    assert.deepEqual(calls, []);
    assert.equal((await c.getIssue(30)).issue?.id, 30);
  });
});

// ---------------------------------------------------------------------------
// Rendering and the time-entry scan under a filter
// ---------------------------------------------------------------------------

describe('Redmine listings under a filter', () => {
  it('counts hidden rows in the next offset and says they were hidden', () => {
    const line = renderPageLine({ total_count: 200, offset: 0, limit: 100, hiddenByRules: 40 }, 60)!;
    assert.match(line, /Rows 1-100 of 200/);
    assert.match(line, /offset=100/);
    assert.match(line, /40 row\(s\) on this page were hidden/);
  });

  it('never answers "No issues found" when the rules hid the whole page', () => {
    const out = formatIssueList([], { total_count: 3, offset: 0, limit: 25, hiddenByRules: 3 });
    assert.doesNotMatch(out, /No issues found/);
    assert.match(out, /No visible issues on this page\. 3 row\(s\)/);
  });

  it('keeps scanning past a page the filter thinned out, and reports what it left out', async () => {
    const entries = (offset: number, n: number) =>
      Array.from({ length: n }, (_, i) => ({ id: offset + i + 1, hours: 1, project: proj((offset + i) % 5 === 0 ? 3 : 1) }));
    const client: any = {
      async listProjects() { return { items: PROJECTS, page: page(3) }; },
      async listTimeEntries(q: any) {
        const offset = Number(q.offset);
        return { items: offset === 0 ? entries(0, 100) : entries(100, 50), page: { total_count: 150, offset, limit: 100 } };
      },
    };
    const c = ruleRedmineClient(client as RedmineClient, { allowedProjects: ['platform', 'platform-sub'] });
    const res = await scanTimeEntries(c, { allPages: true, offset: 0, limit: 25 } as any, { info: () => {}, error: () => {} });
    assert.equal(res.items.length, 120, 'both pages were read');
    assert.equal(res.scan.hiddenByRules, 30);
    assert.equal(res.scan.scanned.truncated, false);
  });
});

// ---------------------------------------------------------------------------
// The real tool handlers, over a stubbed Redmine
// ---------------------------------------------------------------------------

const realFetch = globalThis.fetch;
let upstream: string[] = [];

function stubRedmine(): void {
  upstream = [];
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = new URL(String(input?.url ?? input));
    upstream.push(`${init.method ?? 'GET'} ${url.pathname}`);
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.pathname === '/projects.json') return json({ projects: PROJECTS, total_count: 3, offset: 0, limit: 100 });
    const issue = /^\/issues\/(\d+)\.json$/.exec(url.pathname);
    if (issue) return json({ issue: ISSUES[issue[1]] });
    if (url.pathname === '/issues.json') return json({ issues: Object.values(ISSUES), total_count: 3, offset: 0, limit: 25 });
    return json({});
  }) as typeof fetch;
}

const session = { redmineAccessToken: 'key', redmineBaseUrl: 'https://redmine.test.invalid', instanceId: 'redmine-inst-1' } as any;
const log = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };
const realLoad = redmineRulesSource.load;
const withRules = (rules: RedmineRules | undefined) => {
  redmineRulesSource.load = async () => ({ status: 'loaded', rules });
};

async function run(name: string, args: Record<string, unknown>): Promise<string> {
  const tool = toolMap.get(name)!;
  return tool.execute(tool.parameters.parse(args), { log, session });
}

describe('Redmine tool handlers under access rules', () => {
  beforeEach(() => stubRedmine());
  afterEach(() => {
    globalThis.fetch = realFetch;
    redmineRulesSource.load = realLoad;
  });

  it('reads an allowed issue and refuses one in another project', async () => {
    withRules({ allowedProjects: ['platform'] });
    assert.match(await run('getIssue', { issueId: 10 }), /Platform bug/);
    await assert.rejects(run('getIssue', { issueId: 30 }), isDenied('not-allowed'));
  });

  it('filters an issue list and says how many rows it hid', async () => {
    withRules({ allowedProjects: ['platform', 'hr'] });
    const out = await run('listIssues', {});
    assert.match(out, /Platform bug/);
    assert.doesNotMatch(out, /Sub task/);
    assert.match(out, /1 row\(s\) on this page were hidden/);
  });

  it('read-only refuses every write tool before any request reaches Redmine', async () => {
    withRules({ readOnly: true });
    const minimal: Record<string, Record<string, unknown>> = {
      createIssue: { projectId: 'platform', subject: 's' },
      updateIssue: { issueId: 10, subject: 's' },
      deleteIssue: { issueId: 10 },
      addIssueWatcher: { issueId: 10, userId: 1 },
      removeIssueWatcher: { issueId: 10, userId: 1 },
      createIssueRelation: { issueId: 10, issueToId: 20, relationType: 'relates' },
      deleteIssueRelation: { relationId: 1 },
      createProject: { name: 'n', identifier: 'n' },
      updateProject: { projectId: 'platform', name: 'n' },
      archiveProject: { projectId: 'platform' },
      unarchiveProject: { projectId: 'platform' },
      deleteProject: { projectId: 'platform' },
      createTimeEntry: { projectId: 'platform', hours: 1 },
      updateTimeEntry: { timeEntryId: 1, hours: 1 },
      deleteTimeEntry: { timeEntryId: 1 },
      updateWikiPage: { projectId: 'platform', title: 'T', text: 'x' },
      deleteWikiPage: { projectId: 'platform', title: 'T' },
      createVersion: { projectId: 'platform', name: 'v' },
      updateVersion: { versionId: 1, name: 'v' },
      deleteVersion: { versionId: 1 },
      createIssueCategory: { projectId: 'platform', name: 'c' },
      deleteIssueCategory: { categoryId: 1 },
      createMembership: { projectId: 'platform', userId: 1, roleIds: [1] },
      deleteMembership: { membershipId: 1 },
    };
    const writes = Object.entries(REDMINE_TOOL_ACCESS).filter(([, a]) => a === 'write').map(([n]) => n);
    assert.deepEqual(writes.filter((w) => !minimal[w]), [], 'every write tool has a case here');
    for (const name of writes) await assert.rejects(run(name, minimal[name]), isDenied('read-only'), name);
    assert.deepEqual(upstream, []);
  });

  it('refuses every call while the rules cannot be read', async () => {
    redmineRulesSource.load = async () => ({ status: 'unavailable', detail: 'db down' });
    await assert.rejects(run('getIssue', { issueId: 10 }), isDenied('rules-unavailable'));
    await assert.rejects(run('listTrackers', {}), isDenied('rules-unavailable'));
    assert.deepEqual(upstream, []);
  });
});

// src/__tests__/clickup/accessRules.test.ts
// ClickUp access rules: the pure matching, the name → ID resolution, and the
// real tool handlers driven against a routed fake of ClickUp's API.
import assert from 'node:assert/strict';
import { describe, it, beforeEach, afterEach } from 'node:test';

const toolMap = new Map<string, { execute: (...args: any[]) => any }>();
const FastMCPModule = await import('fastmcp');
const origAddTool = FastMCPModule.FastMCP.prototype.addTool;
FastMCPModule.FastMCP.prototype.addTool = function (tool: any) {
  toolMap.set(tool.name, tool);
  return origAddTool.call(this, tool);
};
await import('../../clickup/server.js');
FastMCPModule.FastMCP.prototype.addTool = origAddTool;

const { AccessRuleDenied, requireRules } = await import('../../accessRules/core.js');
const {
  CLICKUP_TOOL_ACCESS,
  ClickUpRules,
  __resetClickUpScopeCacheForTests,
  __setClickUpRulesLoaderForTests,
  entryMatches,
  hasAllowlist,
  locationInScope,
  resolveClickUpScope,
} = await import('../../clickup/accessRules.js');
const { ClickUpClient } = await import('../../clickup/apiHelpers.js');

// ---------------------------------------------------------------------------
// A small ClickUp: workspace ws1 with space s1 "Ops" (folder f1 "Q4" holding
// list l1 "Backlog"; folderless list l3 "Loose") and space s2 "Secret" (folder
// f2 "Hidden" holding list l2 "Payroll").
// ---------------------------------------------------------------------------

const TASKS: Record<string, any> = {
  t1: { id: 't1', name: 'In backlog', list: { id: 'l1', name: 'Backlog' }, folder: { id: 'f1' }, space: { id: 's1' }, team_id: 'ws1', status: { status: 'open', id: 'st1' } },
  t2: { id: 't2', name: 'Payroll run', list: { id: 'l2', name: 'Payroll' }, folder: { id: 'f2' }, space: { id: 's2' }, team_id: 'ws1', status: { status: 'open', id: 'st2' } },
  // Homed in Payroll, shared into Backlog.
  t3: { id: 't3', name: 'Shared in', list: { id: 'l2' }, folder: { id: 'f2' }, space: { id: 's2' }, locations: [{ id: 'l1' }] },
  t4: { id: 't4', name: 'Loose task', list: { id: 'l3' }, folder: { id: 'hf3', hidden: true }, space: { id: 's1' } },
};
const LISTS: Record<string, any> = {
  l1: { id: 'l1', name: 'Backlog', folder: { id: 'f1' }, space: { id: 's1' }, statuses: [{ id: 'st1', status: 'open' }] },
  l2: { id: 'l2', name: 'Payroll', folder: { id: 'f2' }, space: { id: 's2' }, statuses: [{ id: 'st2', status: 'open' }] },
  l3: { id: 'l3', name: 'Loose', folder: { id: 'hf3', hidden: true }, space: { id: 's1' } },
};

interface Call { method: string; path: string; url: string }
let calls: Call[] = [];
let overrides: Array<[RegExp, (m: string) => { status?: number; json?: any }]> = [];
const realFetch = globalThis.fetch;

function route(method: string, path: string): { status?: number; json?: any } {
  for (const [re, fn] of overrides) if (re.test(path)) return fn(method);
  let m: RegExpMatchArray | null;
  if (path === '/team') return { json: { teams: [{ id: 'ws1', name: 'WS', members: [{ user: { id: 1 } }] }, { id: 'ws9', name: 'Other' }] } };
  if (path === '/team/ws1/space') return { json: { spaces: [{ id: 's1', name: 'Ops' }, { id: 's2', name: 'Secret' }] } };
  if (path === '/team/ws9/space') return { json: { spaces: [{ id: 's9', name: 'Elsewhere' }] } };
  if (path === '/space/s1/folder') return { json: { folders: [{ id: 'f1', name: 'Q4', space: { id: 's1' }, task_count: 9, lists: [{ id: 'l1', name: 'Backlog' }, { id: 'l5', name: 'Other list' }] }] } };
  if (path === '/space/s2/folder') return { json: { folders: [{ id: 'f2', name: 'Hidden', space: { id: 's2' }, lists: [{ id: 'l2', name: 'Payroll' }] }] } };
  if (path === '/space/s9/folder') return { json: { folders: [] } };
  if (path === '/space/s1/list') return { json: { lists: [{ id: 'l3', name: 'Loose', folder: { id: 'hf3', hidden: true }, space: { id: 's1' } }] } };
  if (/^\/space\/s[29]\/list$/.test(path)) return { json: { lists: [] } };
  if ((m = path.match(/^\/folder\/(\w+)\/list$/))) return { json: { lists: m[1] === 'f1' ? [{ id: 'l1', name: 'Backlog' }, { id: 'l5', name: 'Other list' }] : [] } };
  if ((m = path.match(/^\/folder\/(\w+)$/))) return m[1] === 'f1' ? { json: { id: 'f1', name: 'Q4', space: { id: 's1' } } } : { status: 401, json: { err: 'Team not authorized', ECODE: 'OAUTH_027' } };
  if ((m = path.match(/^\/list\/(\w+)\/task$/))) return method === 'POST' ? { json: { id: 'new', name: 'created', list: { id: m[1] } } } : { json: { tasks: [TASKS.t1] } };
  if ((m = path.match(/^\/list\/(\w+)$/))) return LISTS[m[1]] ? { json: LISTS[m[1]] } : { status: 401, json: { err: 'Team not authorized', ECODE: 'OAUTH_027' } };
  if ((m = path.match(/^\/task\/(\w+)$/))) {
    if (method === 'GET') return TASKS[m[1]] ? { json: TASKS[m[1]] } : { status: 404, json: { err: 'Task not found' } };
    return { json: { ...TASKS[m[1]] } };
  }
  if (/^\/task\/\w+\/comment$/.test(path)) return { json: { comments: [] } };
  if (path === '/team/ws1/task') return { json: { tasks: [TASKS.t1, TASKS.t2, TASKS.t3] } };
  if (path === '/team/ws1/time_entries') {
    return { json: { data: [
      { id: 'e1', task: { id: 't1', name: 'In backlog' }, task_location: { list_id: 'l1', folder_id: 'f1', space_id: 's1' }, duration: '60000' },
      { id: 'e2', task: { id: 't2', name: 'Payroll run' }, task_location: { list_id: 'l2', folder_id: 'f2', space_id: 's2' }, duration: '60000' },
      { id: 'e3', duration: '60000' },
      { id: 'e4', task: { id: 't3', name: 'Shared in' }, duration: '60000' },
    ] } };
  }
  if (path === '/team/ws1/time_entries/current') return { json: { data: { id: 'run', task: { id: 't2' } } } };
  if (path === '/workspaces/ws1/docs') {
    return { json: { docs: [
      { id: 'd1', name: 'Backlog notes', parent: { id: 'l1', type: 6 } },
      { id: 'd2', name: 'Payroll notes', parent: { id: 'l2', type: 6 } },
      { id: 'd3', name: 'Workspace doc', parent: { id: 'ws1', type: 12 } },
      { id: 'd4', name: 'No parent' },
    ] } };
  }
  if ((m = path.match(/^\/workspaces\/ws1\/docs\/(\w+)$/))) {
    const docs: Record<string, any> = { d1: { id: 'd1', parent: { id: 'l1', type: 6 } }, d2: { id: 'd2', parent: { id: 'l2', type: 6 } }, d4: { id: 'd4' } };
    return { json: docs[m[1]] ?? {} };
  }
  return { json: {} };
}

function stubFetch(): void {
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = String(typeof input === 'string' ? input : input?.url ?? input);
    const u = new URL(url);
    const path = u.pathname.replace(/^\/api\/v[23]/, '');
    const method = init.method ?? 'GET';
    calls.push({ method, path, url });
    const r = route(method, path);
    return new Response(JSON.stringify(r.json ?? {}), { status: r.status ?? 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

const session = { clickUpAccessToken: 'tok', instanceId: 'cu-inst-1', userId: 7 };
const log = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };

function useRules(rules: any): void {
  __setClickUpRulesLoaderForTests(async () => rules);
}

async function call(name: string, args: any): Promise<string> {
  const tool = toolMap.get(name);
  if (!tool) throw new Error(`no tool ${name}`);
  return tool.execute(args, { session, log });
}

function isDenied(reason: string, pattern?: RegExp) {
  return (err: any) => {
    assert.ok(err instanceof AccessRuleDenied, `expected AccessRuleDenied, got ${err?.name}: ${err?.message}`);
    assert.equal(err.reason, reason);
    if (pattern) assert.match(err.message, pattern);
    return true;
  };
}

beforeEach(() => {
  calls = [];
  overrides = [];
  __resetClickUpScopeCacheForTests();
  stubFetch();
});
afterEach(() => {
  globalThis.fetch = realFetch;
  __setClickUpRulesLoaderForTests();
});

// ---------------------------------------------------------------------------

describe('ClickUp access rules: pure helpers', () => {
  it('treats only a non-empty list as an allowlist', () => {
    assert.equal(hasAllowlist(undefined), false);
    assert.equal(hasAllowlist({ readOnly: true }), false);
    assert.equal(hasAllowlist({ allowedLists: [' ', ''] }), false);
    assert.equal(hasAllowlist({ allowedFolders: ['Q4'] }), true);
  });

  it('matches an entry by ID or by name, case-insensitively', () => {
    assert.equal(entryMatches('backlog', { id: 'l1', name: 'Backlog' }), true);
    assert.equal(entryMatches('L1', { id: 'l1', name: 'Backlog' }), true);
    assert.equal(entryMatches('Back', { id: 'l1', name: 'Backlog' }), false);
  });

  it('puts an item in scope when its list OR folder OR space is allowed', () => {
    const scope = { listIds: new Set(['l1']), folderIds: new Set(['f9']), spaceIds: new Set(['s9']) };
    assert.equal(locationInScope(scope, { listId: 'l1', folderId: 'x', spaceId: 'y' }), true);
    assert.equal(locationInScope(scope, { listId: 'x', folderId: 'f9', spaceId: 'y' }), true);
    assert.equal(locationInScope(scope, { listId: 'x', folderId: 'x', spaceId: 's9' }), true);
    assert.equal(locationInScope(scope, { listId: 'x', folderId: 'x', spaceId: 'x' }), false);
    assert.equal(locationInScope(scope, {}), false);
  });
});

describe('ClickUp access rules: resolution', () => {
  const api = () => new ClickUpClient('tok');

  it('resolves names to IDs and derives the navigable containers', async () => {
    const scope = await resolveClickUpScope({ allowedLists: ['backlog'] }, api());
    assert.deepEqual([...scope.listIds], ['l1']);
    assert.deepEqual([...scope.navSpaceIds], ['s1']);
    assert.deepEqual([...scope.navFolderIds], ['f1']);
    assert.deepEqual([...scope.navWorkspaceIds], ['ws1']);
    assert.equal(scope.spaceIds.size, 0);
  });

  it('looks numeric entries up by ID without walking every space', async () => {
    overrides.push([/^\/list\/123$/, () => ({ json: { id: '123', name: 'By id', folder: { id: 'f1' }, space: { id: 's1' } } })]);
    const scope = await resolveClickUpScope({ allowedLists: ['123'] }, api());
    assert.deepEqual([...scope.listIds], ['123']);
    assert.equal(calls.some((c) => c.path === '/space/s2/folder'), false, 'no walk for an ID entry');
  });

  it('walks an allowed space so its lists are placed without lookups', async () => {
    const scope = await resolveClickUpScope({ allowedSpaces: ['OPS'] }, api());
    assert.deepEqual([...scope.spaceIds], ['s1']);
    assert.deepEqual(scope.lists.get('l1'), { folderId: 'f1', spaceId: 's1' });
    assert.deepEqual(scope.lists.get('l3'), { folderId: 'hf3', spaceId: 's1' });
  });

  it('refuses, naming every entry, when an entry matches nothing (fail closed)', async () => {
    await assert.rejects(
      resolveClickUpScope({ allowedSpaces: ['Ops'], allowedFolders: ['Nope'], allowedLists: ['999'] }, api()),
      isDenied('not-allowed', /allowed folder "Nope".*allowed list "999"/),
    );
  });
});

describe('ClickUp access rules: the guard', () => {
  const guard = (rules: any) => new ClickUpRules(rules, () => new ClickUpClient('tok'), 'k');

  it('reads a task shared into an allowed list, but writes only when its home list is allowed', async () => {
    const g = guard({ allowedLists: ['l1'] });
    assert.equal(await g.taskVisible(TASKS.t3), true);
    assert.equal(await g.taskHomeInScope(TASKS.t3), false);
    await assert.rejects(g.assertTask(TASKS.t3, 'addTaskComment', { write: true }), isDenied('not-allowed', /home list is not allowed/));
  });

  it('places docs by parent type and refuses a doc with no parent', async () => {
    const g = guard({ allowedFolders: ['Q4'] });
    assert.equal(await g.docInScope({ parent: { id: 'l1', type: 6 } }), true);
    assert.equal(await g.docInScope({ parent: { id: 'f1', type: 5 } }), true);
    assert.equal(await g.docInScope({ parent: { id: 's1', type: 4 } }), false, 'a space is not inside an allowed folder');
    assert.equal(await g.docInScope({ parent: { id: 'ws1', type: 12 } }), false);
    await assert.rejects(g.assertDoc('ws1', 'd4', 'getDoc'), isDenied('not-allowed', /did not report where doc d4 lives/));
  });

  it('narrows a workspace search only when the allowlist is of one kind', async () => {
    assert.deepEqual(await guard({ allowedLists: ['l1'] }).taskSearchNarrowing(), { list_ids: ['l1'] });
    assert.deepEqual(await guard({ allowedSpaces: ['s1'] }).taskSearchNarrowing(), { space_ids: ['s1'] });
    assert.equal(await guard({ allowedSpaces: ['s1'], allowedLists: ['l2'] }).taskSearchNarrowing(), undefined);
    assert.equal(await guard(undefined).taskSearchNarrowing(), undefined);
  });

  it('makes no upstream request when unrestricted', async () => {
    const g = guard({ readOnly: false });
    await g.assertTaskId('t2', 'getTask');
    await g.assertList('l2', 'listTasks');
    const { items, hidden } = await g.filterTasks([TASKS.t1, TASKS.t2]);
    assert.equal(items.length, 2);
    assert.equal(hidden, 0);
    assert.equal(calls.length, 0);
  });

  it('caches the resolved scope per connection and rule set', async () => {
    const rules = { allowedLists: ['Backlog'] };
    await guard(rules).scope();
    await guard(rules).scope();
    assert.equal(calls.filter((c) => c.path === '/team').length, 1);
    await guard({ allowedLists: ['Payroll'] }).scope();
    assert.equal(calls.filter((c) => c.path === '/team').length, 2, 'a changed rule set resolves again');
  });
});

describe('ClickUp access rules: every tool is classified', () => {
  it('matches the registered tools exactly', () => {
    assert.deepEqual([...toolMap.keys()].sort(), Object.keys(CLICKUP_TOOL_ACCESS).sort());
  });
});

describe('ClickUp access rules: tool handlers', () => {
  it('serves an allowed task and refuses one outside the allowlist', async () => {
    useRules({ allowedLists: ['Backlog'] });
    assert.match(await call('getTask', { taskId: 't1' }), /In backlog/);
    await assert.rejects(call('getTask', { taskId: 't2' }), isDenied('not-allowed', /task t2 is outside/));
    await assert.rejects(call('getTaskComments', { taskId: 't2' }), isDenied('not-allowed'));
    await assert.rejects(call('getTaskMembers', { taskId: 't2' }), isDenied('not-allowed'));
  });

  it('filters listings and says how many were hidden', async () => {
    useRules({ allowedLists: ['Backlog'] });
    const spaces = await call('listSpaces', { workspaceId: 'ws1' });
    assert.match(spaces, /Space: Ops/);
    assert.doesNotMatch(spaces, /Secret/);
    assert.match(spaces, /1 space hidden by this connection's access rules/);

    const workspaces = await call('listWorkspaces', {});
    assert.match(workspaces, /Workspace: WS/);
    assert.match(workspaces, /1 workspace hidden/);

    // Ops is navigable only: its folder shows just the allowed list, no task count.
    const folders = await call('listFolders', { spaceId: 's1' });
    assert.match(folders, /Folder: Q4\n {2}ID: f1\n {2}Lists: 1/);
    assert.match(folders, /Task Count: \(not shown/);
    await assert.rejects(call('listFolders', { spaceId: 's2' }), isDenied('not-allowed'));

    const lists = await call('listLists', { folderId: 'f1' });
    assert.match(lists, /List: Backlog/);
    const loose = await call('listLists', { spaceId: 's1' });
    assert.match(loose, /No lists found\.\n\n1 list hidden/);
  });

  it('never answers "nothing found" when the rules hid everything', async () => {
    useRules({ allowedLists: ['Backlog'] });
    overrides.push([/^\/team\/ws1\/task$/, () => ({ json: { tasks: [TASKS.t2] } })]);
    const out = await call('filterTeamTasks', { workspaceId: 'ws1' });
    assert.match(out, /No visible tasks on this page\. 1 task hidden/);
    assert.doesNotMatch(out, /No tasks found matching filters/);
  });

  it('narrows filterTeamTasks to the allowed lists and post-filters the page', async () => {
    useRules({ allowedLists: ['Backlog'] });
    const out = await call('filterTeamTasks', { workspaceId: 'ws1' });
    const req = calls.find((c) => c.path === '/team/ws1/task')!;
    assert.match(req.url, /list_ids=l1/);
    assert.match(out, /Found 2 task\(s\)/);
    assert.match(out, /In backlog/);
    assert.match(out, /Shared in/, 'a task shared into an allowed list is visible');
    assert.doesNotMatch(out, /Payroll run/);
    assert.match(out, /1 task hidden/);
  });

  it('filters searchTasks, docs and time entries', async () => {
    useRules({ allowedLists: ['Backlog'] });
    const tasks = await call('searchTasks', { workspaceId: 'ws1', query: '' });
    assert.doesNotMatch(tasks, /Payroll run/);
    assert.match(tasks, /1 task hidden/);

    const docs = await call('listDocs', { workspaceId: 'ws1' });
    assert.match(docs, /Backlog notes/);
    assert.doesNotMatch(docs, /Payroll notes|Workspace doc|No parent/);
    assert.match(docs, /3 docs hidden/);

    const time = await call('getTimeEntries', { workspaceId: 'ws1' });
    assert.match(time, /ID: e1/);
    assert.match(time, /ID: e4/, 'an entry without task_location is placed by reading its task');
    assert.doesNotMatch(time, /ID: e2|ID: e3/);
    assert.match(time, /2 time entries hidden/);
    assert.match(calls.find((c) => c.path === '/team/ws1/time_entries')!.url, /include_location_names=true/);
  });

  it('checks both ends of a move, and the container of a create', async () => {
    useRules({ allowedLists: ['Backlog'] });
    await assert.rejects(call('moveTask', { taskId: 't1', listId: 'l2' }), isDenied('not-allowed', /list l2/));
    await assert.rejects(call('moveTask', { taskId: 't2', listId: 'l1' }), isDenied('not-allowed', /task t2/));
    await assert.rejects(call('createTask', { listId: 'l2', name: 'x' }), isDenied('not-allowed'));
    assert.match(await call('createTask', { listId: 'l1', name: 'x' }), /Task created/);
    await assert.rejects(call('createFolder', { spaceId: 's1', name: 'x' }), isDenied('not-allowed', /needs the space itself/));
    await assert.rejects(call('createList', { folderId: 'f1', name: 'x' }), isDenied('not-allowed'));
    await assert.rejects(call('createSpace', { workspaceId: 'ws1', name: 'x' }), isDenied('not-allowed'));
    await assert.rejects(call('createDoc', { workspaceId: 'ws1', name: 'x' }), isDenied('not-allowed', /workspace level/));
    await assert.rejects(call('createDoc', { workspaceId: 'ws1', name: 'x', parentId: 'l2', parentType: 6 }), isDenied('not-allowed'));
    await assert.rejects(call('editPage', { workspaceId: 'ws1', docId: 'd2', pageId: 'p', content: 'x' }), isDenied('not-allowed'));
    await assert.rejects(call('stopTimeEntry', { workspaceId: 'ws1' }), isDenied('not-allowed', /task t2/));
  });

  it('refuses what cannot be placed while an allowlist is set', async () => {
    useRules({ allowedSpaces: ['Ops'] });
    await assert.rejects(
      call('getAttachmentInfo', { workspaceId: 'ws1', url: 'https://tws1.p.clickup-attachments.com/tws1/x/f.mp4' }),
      isDenied('not-allowed', /attachment URL/),
    );
    await assert.rejects(call('listWorkspaceMembers', { workspaceId: 'ws9' }), isDenied('not-allowed', /workspace ws9/));
    assert.match(await call('getDoc', { workspaceId: 'ws1', docId: 'd1' }), /Doc:/);
  });

  it('refuses every write tool on a read-only connection before any upstream call', async () => {
    useRules({ readOnly: true });
    const writes = Object.entries(CLICKUP_TOOL_ACCESS).filter(([, a]) => a === 'write').map(([n]) => n);
    assert.ok(writes.length >= 25);
    for (const name of writes) {
      calls = [];
      await assert.rejects(call(name, { taskId: 't1', listId: 'l1', workspaceId: 'ws1', name: 'x' }), isDenied('read-only'), name);
      assert.equal(calls.length, 0, `${name} called ClickUp before refusing`);
    }
    // Reads still work.
    assert.match(await call('getTask', { taskId: 't2' }), /Payroll run/);
  });

  it('refuses every tool when the rule store cannot be read', async () => {
    __setClickUpRulesLoaderForTests(async () => requireRules({ status: 'unavailable', detail: 'db down' }, 'ClickUp'));
    for (const name of ['getTask', 'listSpaces', 'createTask', 'filterTeamTasks', 'listDocs']) {
      await assert.rejects(call(name, { taskId: 't1', workspaceId: 'ws1', listId: 'l1', spaceId: 's1', name: 'x' }), isDenied('rules-unavailable'), name);
    }
    assert.equal(calls.length, 0);
  });

  it('refuses every call, naming the entry, when a rule matches nothing', async () => {
    useRules({ allowedFolders: ['Q5'] });
    await assert.rejects(call('listWorkspaces', {}), isDenied('not-allowed', /allowed folder "Q5"/));
  });
});

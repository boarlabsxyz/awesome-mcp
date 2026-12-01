import assert from 'node:assert/strict';
import { describe, it, afterEach, before } from 'node:test';
import { UserError } from 'fastmcp';
import sharp from 'sharp';
import { __setImageBlobPoolForTests } from '../../images/imageBlobStore.js';

// ---------------------------------------------------------------------------
// Capture tools from the FastMCP instance.
//
// server.ts registers tools via clickUpServer.addTool(). The FastMCP class
// stores them in a private #tools field that is inaccessible at runtime. To
// test each tool's execute function we patch FastMCP.prototype.addTool before
// importing the module so that every addTool() call records the tool
// definition in a map we control.
// ---------------------------------------------------------------------------

const toolMap = new Map<string, { execute: (...args: any[]) => any; parameters: any }>();

// Patch addTool BEFORE importing server.ts
const FastMCPModule = await import('fastmcp');
const origAddTool = FastMCPModule.FastMCP.prototype.addTool;
FastMCPModule.FastMCP.prototype.addTool = function (tool: any) {
  toolMap.set(tool.name, tool);
  return origAddTool.call(this, tool);
};

// Now import – all addTool calls will be captured
await import('../../clickup/server.js');

// Restore
FastMCPModule.FastMCP.prototype.addTool = origAddTool;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const originalFetch = globalThis.fetch;

function mockFetch(responses: Array<{ status: number; body?: any; text?: string }>) {
  let callIndex = 0;
  const calls: Array<{ url: string; method: string; headers: any; body?: string }> = [];

  const fetchMock = async (url: string | URL | Request, init?: RequestInit) => {
    const response = responses[callIndex] || responses[responses.length - 1];
    callIndex++;

    calls.push({
      url: url.toString(),
      method: init?.method || 'GET',
      headers: init?.headers,
      body: init?.body as string,
    });

    return {
      ok: response.status >= 200 && response.status < 300,
      status: response.status,
      text: async () => response.text ?? JSON.stringify(response.body ?? {}),
      json: async () => response.body,
    } as any;
  };

  globalThis.fetch = fetchMock as any;
  return { calls };
}

function sessionWith(token?: string): any {
  return token ? { clickUpAccessToken: token } : {};
}

/** Call a tool's execute function by name with the given args and session. */
async function callTool(name: string, args: any, session?: any) {
  const tool = toolMap.get(name);
  if (!tool) throw new Error(`Tool "${name}" not found`);
  return tool.execute(args, { session: session ?? sessionWith('tok'), log: { info: () => {}, error: () => {}, warn: () => {} } });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('ClickUp server tools', () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('should have registered all 51 tools', () => {
    // 49 ClickUp-specific tools (incl. tag-management + filterTeamTasks +
    // subscribeToTaskEvents + getTaskEventHistory + listTaskEventSubscriptions
    // + debugTaskEventSubscription + unsubscribeFromTaskEvents + listTaskTypes
    // + doc-image tools insertImageIntoPage + uploadClickUpDocImage
    // + Tasks-in-Multiple-Lists addTaskToList + removeTaskFromList
    // + getAttachmentInfo) + 2 shared (mintRestBearerForCurl,
    // listRestEndpoints) registered on every FastMCP server.
    assert.equal(toolMap.size, 51);
  });

  // === getAttachmentInfo ===

  describe('getAttachmentInfo', () => {
    const WS = '90151491867';
    const URL_ = `https://t${WS}.p.clickup-attachments.com/t${WS}/abc/abc.mp4?view=open&filename=demo.mp4`;

    /** GET /team answers with `teams`; the attachments host with `attachment()`. */
    function stub(teams: unknown, attachment: () => Response): Array<{ url: string; headers: any }> {
      const sent: Array<{ url: string; headers: any }> = [];
      globalThis.fetch = (async (input: any, init: any = {}) => {
        const url = String(input);
        sent.push({ url, headers: init.headers });
        if (url.includes('clickup-attachments.com')) return attachment();
        return new Response(JSON.stringify(teams), { status: 200 });
      }) as any;
      return sent;
    }

    it('reports name, type, total size and Range support from a one-byte read', async () => {
      const sent = stub({ teams: [{ id: WS }] }, () => new Response('x', {
        status: 206, headers: { 'content-type': 'video/mp4', 'content-range': 'bytes 0-0/123456789' },
      }));
      const out = await callTool('getAttachmentInfo', { workspaceId: WS, url: URL_ });
      assert.match(out, /Attachment: demo\.mp4/);
      assert.match(out, /Type: video\/mp4/);
      assert.match(out, /Size: 123,456,789 bytes/);
      assert.match(out, /Range requests: supported/);
      assert.match(out, /\/api\/v1\/clickup\/workspaces\/90151491867\/attachments\?url=https%3A%2F%2F/);
      const probe = sent.find((s) => s.url.includes('clickup-attachments.com'))!;
      assert.equal(probe.headers.Range, 'bytes=0-0');
      assert.equal(probe.headers.Authorization, 'Bearer tok');
    });

    it('prints a curl whose arguments stay single shell words and write only into the current folder', async () => {
      stub({ teams: [{ id: WS }] }, () => new Response('x', { status: 206, headers: { 'content-range': 'bytes 0-0/1' } }));
      const evil = `https://t${WS}.p.clickup-attachments.com/t${WS}/abc/abc.mp4?filename=../../O'Brien.mp4`;
      const out = await callTool('getAttachmentInfo', { workspaceId: WS, url: evil });
      const curl = out.split('\n').find((l: string) => l.trim().startsWith('curl'))!;
      assert.match(curl, / -o 'O_Brien\.mp4' /);
      assert.match(curl, /\?url=https%3A%2F%2F.*O'\\''Brien\.mp4'$/);
    });

    it('says so when ClickUp sends the sign-in flow instead of the file', async () => {
      stub({ teams: [{ id: WS }] }, () => new Response(null, {
        status: 302, headers: { location: 'https://app.clickup.com/login' },
      }));
      await assert.rejects(
        callTool('getAttachmentInfo', { workspaceId: WS, url: URL_ }),
        /did not accept this connection's token/,
      );
    });

    it('refuses a URL on another host without fetching it', async () => {
      const sent = stub({ teams: [{ id: WS }] }, () => new Response('x'));
      await assert.rejects(
        callTool('getAttachmentInfo', { workspaceId: WS, url: 'https://example.com/t90151491867/a.mp4' }),
        /Only ClickUp attachment URLs/,
      );
      assert.equal(sent.length, 0);
    });

    it('refuses a workspace the connection cannot see', async () => {
      const sent = stub({ teams: [{ id: '1' }] }, () => new Response('x'));
      await assert.rejects(
        callTool('getAttachmentInfo', { workspaceId: WS, url: URL_ }),
        /not visible to this ClickUp connection/,
      );
      assert.equal(sent.some((s) => s.url.includes('clickup-attachments.com')), false);
    });
  });

  // === getClickUpClient / auth guard ===

  describe('getClickUpClient guard', () => {
    it('throws UserError when session has no clickUpAccessToken', async () => {
      await assert.rejects(
        () => callTool('getAuthorizedUser', {}, sessionWith()),
        (err: any) => {
          assert.ok(err instanceof UserError);
          assert.ok(err.message.includes('ClickUp not connected'));
          return true;
        },
      );
    });

    it('throws UserError when session is undefined', async () => {
      await assert.rejects(
        () => callTool('getAuthorizedUser', {}, undefined),
        (err: any) => {
          assert.ok(err instanceof UserError);
          return true;
        },
      );
    });
  });

  // === Tier 1: Core Navigation ===

  describe('getAuthorizedUser', () => {
    it('returns formatted user info', async () => {
      mockFetch([{ status: 200, body: { user: { id: 42, username: 'alice', email: 'alice@x.com', color: '#ff0' } } }]);
      const result = await callTool('getAuthorizedUser', {});
      assert.ok(result.includes('alice'));
      assert.ok(result.includes('alice@x.com'));
      assert.ok(result.includes('42'));
    });
  });

  describe('listWorkspaces', () => {
    it('returns workspace list', async () => {
      mockFetch([{ status: 200, body: { teams: [{ id: 'w1', name: 'Acme', members: [1, 2] }] } }]);
      const result = await callTool('listWorkspaces', {});
      assert.ok(result.includes('Acme'));
      assert.ok(result.includes('w1'));
    });

    it('returns message when no workspaces', async () => {
      mockFetch([{ status: 200, body: { teams: [] } }]);
      const result = await callTool('listWorkspaces', {});
      assert.equal(result, 'No workspaces found.');
    });
  });

  describe('listSpaces', () => {
    it('returns space list', async () => {
      mockFetch([{
        status: 200,
        body: {
          spaces: [{
            id: 's1', name: 'Engineering', private: false,
            statuses: [{ status: 'Open' }, { status: 'Closed' }],
          }],
        },
      }]);
      const result = await callTool('listSpaces', { workspaceId: 'w1' });
      assert.ok(result.includes('Engineering'));
      assert.ok(result.includes('Open, Closed'));
    });

    it('returns message when no spaces', async () => {
      mockFetch([{ status: 200, body: { spaces: [] } }]);
      const result = await callTool('listSpaces', { workspaceId: 'w1' });
      assert.equal(result, 'No spaces found.');
    });
  });

  describe('listFolders', () => {
    it('returns folder list', async () => {
      mockFetch([{
        status: 200,
        body: { folders: [{ id: 'f1', name: 'Sprint 1', lists: [1], task_count: 5 }] },
      }]);
      const result = await callTool('listFolders', { spaceId: 's1' });
      assert.ok(result.includes('Sprint 1'));
      assert.ok(result.includes('Task Count: 5'));
    });

    it('returns message when no folders', async () => {
      mockFetch([{ status: 200, body: { folders: [] } }]);
      const result = await callTool('listFolders', { spaceId: 's1' });
      assert.ok(result.includes('No folders'));
    });
  });

  describe('listLists', () => {
    it('returns lists in a folder', async () => {
      mockFetch([{
        status: 200,
        body: { lists: [{ id: 'l1', name: 'Backlog', task_count: 12, status: { status: 'active' } }] },
      }]);
      const result = await callTool('listLists', { folderId: 'f1' });
      assert.ok(result.includes('Backlog'));
      assert.ok(result.includes('Task Count: 12'));
    });

    it('returns folderless lists in a space', async () => {
      mockFetch([{
        status: 200,
        body: { lists: [{ id: 'l2', name: 'Misc', task_count: 3 }] },
      }]);
      const result = await callTool('listLists', { spaceId: 's1' });
      assert.ok(result.includes('Misc'));
    });

    it('throws when neither folderId nor spaceId provided', async () => {
      await assert.rejects(
        () => callTool('listLists', {}),
        (err: any) => {
          assert.ok(err instanceof UserError);
          assert.ok(err.message.includes('folderId or spaceId'));
          return true;
        },
      );
    });

    it('returns message when no lists', async () => {
      mockFetch([{ status: 200, body: { lists: [] } }]);
      const result = await callTool('listLists', { folderId: 'f1' });
      assert.equal(result, 'No lists found.');
    });
  });

  describe('getTask', () => {
    it('returns formatted task', async () => {
      mockFetch([{
        status: 200,
        body: {
          id: 't1', name: 'Fix bug', status: { status: 'open' },
          priority: { priority: 'high' },
          assignees: [{ username: 'bob' }],
          due_date: '1700000000000',
          description: 'A short description',
          url: 'https://app.clickup.com/t/t1',
          list: { name: 'Backlog', id: 'l1' },
          tags: [{ name: 'bug' }],
        },
      }]);
      const result = await callTool('getTask', { taskId: 't1' });
      assert.ok(result.includes('Fix bug'));
      assert.ok(result.includes('high'));
      assert.ok(result.includes('bob'));
      assert.ok(result.includes('bug'));
      assert.ok(result.includes('Backlog'));
    });

    it('includes subtasks when requested', async () => {
      mockFetch([{
        status: 200,
        body: {
          id: 't1', name: 'Parent', status: { status: 'open' },
          subtasks: [
            { id: 'st1', name: 'Sub 1', status: { status: 'done' } },
            { id: 'st2', name: 'Sub 2', status: { status: 'open' } },
          ],
        },
      }]);
      const result = await callTool('getTask', { taskId: 't1', includeSubtasks: true });
      assert.ok(result.includes('Sub 1'));
      assert.ok(result.includes('Sub 2'));
      assert.ok(result.includes('Subtasks'));
    });

    it('omits subtask section when no subtasks', async () => {
      mockFetch([{
        status: 200,
        body: { id: 't1', name: 'Lonely', status: { status: 'open' } },
      }]);
      const result = await callTool('getTask', { taskId: 't1', includeSubtasks: true });
      assert.ok(!result.includes('Subtasks'));
    });
  });

  describe('listTasks', () => {
    // === Tasks in Multiple Lists (include_timl) ===
    //
    // ClickUp EXCLUDES a task shared into the list unless include_timl is set,
    // so the default behaviour made a task that plainly sits in the list read
    // back as absent. These assert the default is on and that the rendering
    // explains the rows whose home list is elsewhere.
    it('sends include_timl by default so shared tasks are not omitted', async () => {
      const { calls } = mockFetch([{ status: 200, body: { tasks: [] } }]);
      await callTool('listTasks', { listId: 'l1' });
      assert.ok(calls[0].url.includes('include_timl=true'), calls[0].url);
    });

    it('omits include_timl when explicitly opted out', async () => {
      const { calls } = mockFetch([{ status: 200, body: { tasks: [] } }]);
      await callTool('listTasks', { listId: 'l1', includeMultiListTasks: false });
      assert.ok(!calls[0].url.includes('include_timl'), calls[0].url);
    });

    it('sends include_timl on the close-window path too', async () => {
      const { calls } = mockFetch([{ status: 200, body: { tasks: [] } }]);
      await callTool('listTasks', { listId: 'l1', closedAfter: '2026-01-01' });
      assert.ok(calls[0].url.includes('include_timl=true'), calls[0].url);
    });

    it('explains the rows whose List: line names a different list', async () => {
      // Without this note a shared task reads as a bug: the caller asked for l1
      // and got a row whose List: says Eng.
      mockFetch([{
        status: 200,
        body: {
          tasks: [
            { id: 't1', name: 'Lives here', status: { status: 'open' }, list: { id: 'l1', name: 'Sprint 4' } },
            { id: 't2', name: 'Shared in', status: { status: 'open' }, list: { id: 'l9', name: 'Eng' } },
          ],
        },
      }]);
      const result = await callTool('listTasks', { listId: 'l1' });
      assert.ok(result.includes('1 of these live in another list'), result);
      assert.ok(result.includes('t2 (home: Eng)'), result);
    });

    it('stays silent about shared tasks when there are none', async () => {
      mockFetch([{
        status: 200,
        body: { tasks: [{ id: 't1', name: 'Lives here', status: { status: 'open' }, list: { id: 'l1', name: 'Sprint 4' } }] },
      }]);
      const result = await callTool('listTasks', { listId: 'l1' });
      assert.ok(!result.includes('live in another list'));
    });

    it('returns formatted task list', async () => {
      mockFetch([{
        status: 200,
        body: {
          tasks: [
            { id: 't1', name: 'Task A', status: { status: 'open' } },
            { id: 't2', name: 'Task B', status: { status: 'closed' } },
          ],
        },
      }]);
      const result = await callTool('listTasks', { listId: 'l1' });
      assert.ok(result.includes('Task A'));
      assert.ok(result.includes('Task B'));
    });

    it('returns message when no tasks', async () => {
      mockFetch([{ status: 200, body: { tasks: [] } }]);
      const result = await callTool('listTasks', { listId: 'l1' });
      assert.equal(result, 'No tasks found.');
    });
  });

  // === Tier 2: Task CRUD ===

  describe('createTask', () => {
    it('creates a task and returns formatted result', async () => {
      mockFetch([{
        status: 200,
        body: { id: 'new1', name: 'New Task', status: { status: 'open' } },
      }]);
      const result = await callTool('createTask', {
        listId: 'l1',
        name: 'New Task',
        description: 'desc',
        assignees: [1],
        status: 'open',
        priority: 2,
        dueDate: '2025-06-01T00:00:00Z',
        startDate: '2025-05-01T00:00:00Z',
        tags: ['feature'],
        timeEstimate: 3600000,
        parentTaskId: 'parent1',
      });
      assert.ok(result.includes('Task created successfully'));
      assert.ok(result.includes('New Task'));
    });

    it('creates a task with minimal params', async () => {
      mockFetch([{
        status: 200,
        body: { id: 'new2', name: 'Simple', status: { status: 'todo' } },
      }]);
      const result = await callTool('createTask', { listId: 'l1', name: 'Simple' });
      assert.ok(result.includes('Simple'));
    });

    it('maps taskTypeId to custom_item_id', async () => {
      const { calls } = mockFetch([{ status: 200, body: { id: 'new3', name: 'Bug', status: { status: 'open' } } }]);
      await callTool('createTask', { listId: 'l1', name: 'Bug', taskTypeId: 1300 });
      assert.equal(JSON.parse(calls[0].body!).custom_item_id, 1300);
    });

    it('omits custom_item_id when no type is given', async () => {
      const { calls } = mockFetch([{ status: 200, body: { id: 'new4', name: 'Plain', status: { status: 'open' } } }]);
      await callTool('createTask', { listId: 'l1', name: 'Plain' });
      assert.equal(JSON.parse(calls[0].body!).custom_item_id, undefined);
    });

    it('sends both date_time flags, so a created task keeps its time of day', async () => {
      const { calls } = mockFetch([{ status: 200, body: { id: 't1', name: 'X', status: { status: 'open' } } }]);
      await callTool('createTask', {
        listId: 'l1', name: 'X',
        dueDate: '2026-10-20T09:00:00Z',
        startDate: '2026-10-19',
      });
      const body = JSON.parse(calls[0].body!);
      assert.equal(body.due_date, Date.parse('2026-10-20T09:00:00Z'));
      assert.equal(body.due_date_time, true);
      assert.equal(body.start_date_time, false);
    });
  });

  describe('updateTask', () => {
    it('updates all fields and returns formatted result', async () => {
      const { calls } = mockFetch([{
        status: 200,
        body: { id: 't1', name: 'Updated', status: { status: 'in progress' } },
      }]);
      const result = await callTool('updateTask', {
        taskId: 't1',
        name: 'Updated',
        description: 'new desc',
        status: 'in progress',
        priority: 1,
        dueDate: '2025-06-01T00:00:00Z',
        startDate: '2025-05-01T00:00:00Z',
        addAssignees: [1],
        removeAssignees: [2],
        timeEstimate: 7200000,
        archived: false,
      });
      assert.ok(result.includes('Task updated successfully'));
      assert.ok(result.includes('Updated'));

      const body = JSON.parse(calls[0].body!);
      assert.equal(body.name, 'Updated');
      assert.equal(body.priority, 1);
      assert.deepEqual(body.assignees, { add: [1], rem: [2] });
      assert.equal(body.time_estimate, 7200000);
      assert.equal(body.archived, false);
    });

    it('sends only provided fields', async () => {
      const { calls } = mockFetch([{
        status: 200,
        body: { id: 't1', name: 'Same', status: { status: 'open' } },
      }]);
      await callTool('updateTask', { taskId: 't1', name: 'Same' });
      const body = JSON.parse(calls[0].body!);
      assert.equal(body.name, 'Same');
      assert.equal(body.description, undefined);
      assert.equal(body.assignees, undefined);
    });

    it('handles addAssignees without removeAssignees', async () => {
      const { calls } = mockFetch([{
        status: 200,
        body: { id: 't1', name: 'X', status: { status: 'open' } },
      }]);
      await callTool('updateTask', { taskId: 't1', addAssignees: [5] });
      const body = JSON.parse(calls[0].body!);
      assert.deepEqual(body.assignees, { add: [5], rem: [] });
    });

    // === Clearing a due date ===
    //
    // `dueDate` is a string funnelled through toClickUpTimestamp, so no value it
    // accepts can mean "remove this date" — "" and a bad ISO string both parse
    // to NaN and are refused. ClickUp clears the field when it receives an
    // explicit null, which only a separate flag can express.
    // === due_date_time / start_date_time ===
    //
    // ClickUp pairs each date with a `*_date_time` boolean and OMITTING IT IS
    // NOT NEUTRAL: it defaults to false, which makes ClickUp discard the time of
    // day and pin the date to 04:00 in the workspace timezone. Verified live
    // (2026-10-13): 09:00Z and 18:30Z on the same date both stored as 01:00Z,
    // and 23:30Z stored as the NEXT DAY, because the date kept is the local one.
    it('sends due_date_time: true when the due date names a time', async () => {
      const { calls } = mockFetch([{ status: 200, body: { id: 't1', name: 'X', status: { status: 'open' } } }]);
      await callTool('updateTask', { taskId: 't1', dueDate: '2026-10-20T09:00:00Z' });
      const body = JSON.parse(calls[0].body!);
      assert.equal(body.due_date, Date.parse('2026-10-20T09:00:00Z'));
      assert.equal(body.due_date_time, true, 'without this ClickUp stores 04:00 local, not 09:00Z');
    });

    it('sends due_date_time: false for a date-only due date', async () => {
      const { calls } = mockFetch([{ status: 200, body: { id: 't1', name: 'X', status: { status: 'open' } } }]);
      await callTool('updateTask', { taskId: 't1', dueDate: '2026-10-20' });
      assert.equal(JSON.parse(calls[0].body!).due_date_time, false);
    });

    // A millisecond value designates an instant — the caller chose that
    // precision, so treating it as a whole day would be deciding for them.
    it('treats a Unix-ms due date as carrying a time', async () => {
      const { calls } = mockFetch([{ status: 200, body: { id: 't1', name: 'X', status: { status: 'open' } } }]);
      await callTool('updateTask', { taskId: 't1', dueDate: '1700000000000' });
      const body = JSON.parse(calls[0].body!);
      assert.equal(body.due_date, 1700000000000);
      assert.equal(body.due_date_time, true);
    });

    it('sends start_date_time alongside a start date', async () => {
      const { calls } = mockFetch([{ status: 200, body: { id: 't1', name: 'X', status: { status: 'open' } } }]);
      await callTool('updateTask', { taskId: 't1', startDate: '2026-10-20T14:45:00Z', dueDate: '2026-10-21' });
      const body = JSON.parse(calls[0].body!);
      assert.equal(body.start_date, Date.parse('2026-10-20T14:45:00Z'));
      assert.equal(body.start_date_time, true);
      // The two flags are independent: one date may carry a time and the other not.
      assert.equal(body.due_date_time, false);
    });

    // There is no date left for the boolean to qualify, and a flag beside a null
    // is a contradiction ClickUp need not resolve.
    it('sends no due_date_time when clearing the due date', async () => {
      const { calls } = mockFetch([{ status: 200, body: { id: 't1', name: 'X', status: { status: 'open' } } }]);
      await callTool('updateTask', { taskId: 't1', clearDueDate: true });
      const body = JSON.parse(calls[0].body!);
      assert.equal(body.due_date, null);
      assert.ok(!('due_date_time' in body), `due_date_time should be absent: ${calls[0].body}`);
    });


    it('sends due_date: null when clearDueDate is set', async () => {
      const { calls } = mockFetch([{ status: 200, body: { id: 't1', name: 'X', status: { status: 'open' } } }]);
      const result = await callTool('updateTask', { taskId: 't1', clearDueDate: true });

      const body = JSON.parse(calls[0].body!);
      // The KEY must be present and null. An omitted key leaves the date alone,
      // which is the silent no-op this whole path exists to avoid.
      assert.ok('due_date' in body, `due_date missing from body: ${calls[0].body}`);
      assert.equal(body.due_date, null);
      assert.ok(result.includes('Due date removed'), result);
    });

    it('costs exactly one API call when the echo already shows no due date', async () => {
      const { calls } = mockFetch([{ status: 200, body: { id: 't1', name: 'X', status: { status: 'open' } } }]);
      await callTool('updateTask', { taskId: 't1', clearDueDate: true });
      assert.equal(calls.length, 1, 'a confirming read was spent on an echo that already agreed');
    });

    // A PUT echo carrying a stale due date and a clear ClickUp silently ignored
    // are indistinguishable from the echo alone, so a disagreeing echo is
    // re-read rather than reported as a failure.
    it('confirms the clear from a follow-up read when the echo is stale', async () => {
      const { calls } = mockFetch([
        { status: 200, body: { id: 't1', name: 'X', status: { status: 'open' }, due_date: '1796090400000' } },
        { status: 200, body: { id: 't1', name: 'X', status: { status: 'open' }, due_date: null } },
      ]);
      const result = await callTool('updateTask', { taskId: 't1', clearDueDate: true });
      assert.equal(calls.length, 2);
      assert.ok(result.includes('Due date removed'), result);
      assert.ok(/stale/i.test(result), result);
    });

    // The reported bug: ClickUp answers an update it did not apply with 200, so
    // a clear that did nothing must not read as success.
    it('reports a clear that did NOT take effect', async () => {
      mockFetch([
        { status: 200, body: { id: 't1', name: 'X', status: { status: 'open' }, due_date: '1796090400000' } },
        { status: 200, body: { id: 't1', name: 'X', status: { status: 'open' }, due_date: '1796090400000' } },
      ]);
      const result = await callTool('updateTask', { taskId: 't1', clearDueDate: true });
      assert.ok(result.includes('was NOT removed'), result);
      assert.ok(!/removed — confirmed/.test(result), result);
    });

    it('reports the clear as unconfirmed when the follow-up read fails', async () => {
      mockFetch([
        { status: 200, body: { id: 't1', name: 'X', status: { status: 'open' }, due_date: '1796090400000' } },
        { status: 500, text: 'boom' },
      ]);
      const result = await callTool('updateTask', { taskId: 't1', clearDueDate: true });
      assert.ok(/unconfirmed/.test(result), result);
    });

    // Which one the caller meant is unknowable, so neither wins.
    it('refuses dueDate and clearDueDate together without writing', async () => {
      const { calls } = mockFetch([{ status: 200, body: { id: 't1' } }]);
      await assert.rejects(
        () => callTool('updateTask', { taskId: 't1', dueDate: '2026-01-01T00:00:00Z', clearDueDate: true }),
        (err: any) => err instanceof UserError && /either dueDate or clearDueDate/.test(err.message),
      );
      assert.equal(calls.length, 0, 'the task was written despite an ambiguous request');
    });

    it('treats clearDueDate: false as no due-date change', async () => {
      const { calls } = mockFetch([{ status: 200, body: { id: 't1', name: 'X', status: { status: 'open' } } }]);
      const result = await callTool('updateTask', { taskId: 't1', name: 'X', clearDueDate: false });
      const body = JSON.parse(calls[0].body!);
      assert.ok(!('due_date' in body), `due_date should be absent: ${calls[0].body}`);
      assert.ok(!/Due date removed/.test(result), result);
    });

    it('maps taskTypeId to custom_item_id', async () => {
      const { calls } = mockFetch([{ status: 200, body: { id: 't1', name: 'X', status: { status: 'open' } } }]);
      await callTool('updateTask', { taskId: 't1', taskTypeId: 1300 });
      assert.equal(JSON.parse(calls[0].body!).custom_item_id, 1300);
    });

    it('sends taskTypeId 0 to reset a task to a plain Task', async () => {
      const { calls } = mockFetch([{ status: 200, body: { id: 't1', name: 'X', status: { status: 'open' } } }]);
      await callTool('updateTask', { taskId: 't1', taskTypeId: 0 });
      assert.equal(JSON.parse(calls[0].body!).custom_item_id, 0);
    });

    // formatTask only renders `archived` when true, so without an explicit note
    // an unarchive is indistinguishable from a no-op and an archive said nothing.
    it('confirms an archive from the response', async () => {
      mockFetch([{ status: 200, body: { id: 't1', name: 'X', status: { status: 'open' }, archived: true } }]);
      const result = await callTool('updateTask', { taskId: 't1', archived: true });
      assert.ok(result.includes('Archived — confirmed by ClickUp'));
    });

    it('confirms an unarchive, which the rendering alone cannot show', async () => {
      mockFetch([{ status: 200, body: { id: 't1', name: 'X', status: { status: 'open' }, archived: false } }]);
      const result = await callTool('updateTask', { taskId: 't1', archived: false });
      assert.ok(result.includes('Unarchived — confirmed by ClickUp'));
    });

    it('flags an archive that did not take effect', async () => {
      mockFetch([{ status: 200, body: { id: 't1', name: 'X', status: { status: 'open' }, archived: false } }]);
      const result = await callTool('updateTask', { taskId: 't1', archived: true });
      assert.ok(result.includes('did not take effect'));
    });

    it('reports an archive as unconfirmed when ClickUp omits the flag', async () => {
      mockFetch([{ status: 200, body: { id: 't1', name: 'X', status: { status: 'open' } } }]);
      const result = await callTool('updateTask', { taskId: 't1', archived: true });
      assert.ok(result.includes('unconfirmed'));
    });

    it('says nothing about archiving when it was not requested', async () => {
      mockFetch([{ status: 200, body: { id: 't1', name: 'X', status: { status: 'open' } } }]);
      const result = await callTool('updateTask', { taskId: 't1', name: 'X' });
      assert.ok(!result.includes('archiv'), 'no archive note on an unrelated update');
    });

    // === re-parent (parentTaskId) ===
    //
    // callTool invokes execute() directly and BYPASSES Zod, so a guard test
    // proves nothing about whether the schema would even let null through.
    // That is what the first test here covers, and it is the one that fails if
    // anyone "tidies" the schema to z.string().optional() -- silently
    // re-breaking the explicit-null rejection no execute test can see.
    it('accepts parentTaskId: null at the schema level so the body can explain it', () => {
      const tool = toolMap.get('updateTask')!;
      assert.equal(tool.parameters.safeParse({ taskId: 't1', parentTaskId: null }).success, true);
      assert.equal(tool.parameters.safeParse({ taskId: 't1', parentTaskId: 'p1' }).success, true);
    });

    it('rejects parentTaskId: null with an explanation and sends nothing', async () => {
      const { calls } = mockFetch([{ status: 200, body: {} }]);
      await assert.rejects(
        () => callTool('updateTask', { taskId: 't1', parentTaskId: null }),
        /cannot be null/,
      );
      assert.equal(calls.length, 0);
    });

    it('rejects an empty parentTaskId without sending anything', async () => {
      const { calls } = mockFetch([{ status: 200, body: {} }]);
      await assert.rejects(
        () => callTool('updateTask', { taskId: 't1', parentTaskId: '   ' }),
        /non-empty/,
      );
      assert.equal(calls.length, 0);
    });

    it('rejects a task being made its own parent', async () => {
      const { calls } = mockFetch([{ status: 200, body: {} }]);
      await assert.rejects(
        () => callTool('updateTask', { taskId: 't1', parentTaskId: 't1' }),
        /cannot be its own parent/,
      );
      assert.equal(calls.length, 0);
    });

    it('re-parents: pre-flight, PUT, then a verification re-read', async () => {
      const child = { id: 't1', name: 'Child', status: { status: 'open' }, parent: 'p1', list: { id: 'l1', name: 'Eng' } };
      const { calls } = mockFetch([
        { status: 200, body: { id: 'p1', name: 'Design spec', parent: null, list: { id: 'l1', name: 'Eng' } } },
        { status: 200, body: child },
        { status: 200, body: child },
      ]);
      const result = await callTool('updateTask', { taskId: 't1', parentTaskId: 'p1' });

      assert.equal(calls.length, 3);
      assert.equal(calls[0].method, 'GET');
      assert.ok(calls[0].url.endsWith('/task/p1'));
      assert.equal(calls[1].method, 'PUT');
      assert.equal(JSON.parse(calls[1].body!).parent, 'p1');
      assert.equal(calls[2].method, 'GET');
      assert.ok(calls[2].url.endsWith('/task/t1'));

      // Requirement: confirm the new parent by id AND name, so no second read.
      assert.ok(result.includes('Re-parent confirmed'));
      assert.ok(result.includes('Design spec'));
      assert.ok(result.includes('(p1)'));
      assert.ok(result.includes('Parent: p1'));
    });

    it('sends the parent ID ClickUp echoed, not the raw argument', async () => {
      const child = { id: 't1', name: 'Child', status: { status: 'open' }, parent: 'CANON' };
      const { calls } = mockFetch([
        { status: 200, body: { id: 'CANON', name: 'Canonical', list: { id: 'l1', name: 'Eng' } } },
        { status: 200, body: child },
        { status: 200, body: child },
      ]);
      await callTool('updateTask', { taskId: 't1', parentTaskId: ' p1 ' });
      assert.equal(JSON.parse(calls[1].body!).parent, 'CANON');
    });

    it('makes exactly one call when parentTaskId is omitted', async () => {
      const { calls } = mockFetch([{ status: 200, body: { id: 't1', name: 'X', status: { status: 'open' } } }]);
      const result = await callTool('updateTask', { taskId: 't1', name: 'X' });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].method, 'PUT');
      assert.ok(result.startsWith('Task updated successfully:'));
    });

    it('turns an unreadable parent into a clear error before any write', async () => {
      const { calls } = mockFetch([{ status: 404, text: '{"err":"Task not found"}' }]);
      await assert.rejects(
        () => callTool('updateTask', { taskId: 't1', parentTaskId: 'nope' }),
        /nothing was changed/,
      );
      assert.equal(calls.length, 1, 'the PUT must not be issued');
    });

    // Both self-reference checks must agree on what "the same task" is. When
    // they disagreed (one trimmed, one raw), a padded taskId downgraded the
    // specific cycle message to ClickUp's generic rejection.
    it('normalises taskId consistently across both self-reference checks', async () => {
      const { calls } = mockFetch([{ status: 200, body: {} }]);
      await assert.rejects(
        () => callTool('updateTask', { taskId: ' t1 ', parentTaskId: 't1' }),
        /cannot be its own parent/,
      );
      assert.equal(calls.length, 0);

      const second = mockFetch([{ status: 200, body: { id: 'p1', name: 'Kid', top_level_parent: 't1' } }]);
      await assert.rejects(
        () => callTool('updateTask', { taskId: ' t1 ', parentTaskId: 'p1' }),
        /cycle/,
      );
      assert.equal(second.calls.length, 1, 'the PUT must not be issued');
    });

    // ClickUp answers an unknown task ID with 401 "Team not authorized"
    // (OAUTH_027), which reads as a credential failure. Passing that through
    // sends the caller to re-issue a token that was never the problem.
    it("does not let ClickUp's 401 for an unknown ID read as a token problem", async () => {
      mockFetch([{ status: 401, text: '{"err":"Team not authorized","ECODE":"OAUTH_027"}' }]);
      await assert.rejects(
        () => callTool('updateTask', { taskId: 't1', parentTaskId: 'bogus' }),
        (err: any) => {
          assert.ok(err.message.includes('was not found or is not visible'));
          assert.ok(err.message.includes('looks like an auth failure but is not'));
          // The raw body still travels, for the rare case it really is auth.
          assert.ok(err.message.includes('OAUTH_027'));
          return true;
        },
      );
    });

    it('refuses a parent that is already a descendant', async () => {
      const { calls } = mockFetch([
        { status: 200, body: { id: 'p1', name: 'Kid', top_level_parent: 't1' } },
      ]);
      await assert.rejects(
        () => callTool('updateTask', { taskId: 't1', parentTaskId: 'p1' }),
        /cycle/,
      );
      assert.equal(calls.length, 1);
    });

    it('reports a silent no-op instead of claiming success', async () => {
      const { calls } = mockFetch([
        { status: 200, body: { id: 'p1', name: 'Design spec', list: { id: 'l1', name: 'Eng' } } },
        { status: 200, body: { id: 't1', name: 'Child', status: { status: 'open' } } },
        { status: 200, body: { id: 't1', name: 'Child', status: { status: 'open' }, parent: 'old' } },
      ]);
      const result = await callTool('updateTask', { taskId: 't1', parentTaskId: 'p1' });
      assert.equal(calls.length, 3);
      assert.ok(result.includes('did NOT take effect'));
      assert.ok(!result.startsWith('Task updated successfully'));
    });

    it('does not fail a successful move when the verification read fails', async () => {
      const result = await (async () => {
        mockFetch([
          { status: 200, body: { id: 'p1', name: 'Design spec', list: { id: 'l1', name: 'Eng' } } },
          { status: 200, body: { id: 't1', name: 'Child', status: { status: 'open' }, parent: 'p1' } },
          { status: 500, text: 'boom' },
        ]);
        return callTool('updateTask', { taskId: 't1', parentTaskId: 'p1' });
      })();
      assert.ok(result.includes('not a confirmed one'));
      assert.ok(result.includes('Design spec'));
    });

    it('reports a cross-list parent rather than asserting a rule', async () => {
      const child = { id: 't1', name: 'Child', status: { status: 'open' }, parent: 'p1', list: { id: 'l1', name: 'Eng' } };
      mockFetch([
        { status: 200, body: { id: 'p1', name: 'Design spec', list: { id: 'l2', name: 'Product' } } },
        { status: 200, body: child },
        { status: 200, body: child },
      ]);
      const result = await callTool('updateTask', { taskId: 't1', parentTaskId: 'p1' });
      assert.ok(result.includes('Product'));
      assert.ok(result.includes('Eng'));
      assert.ok(result.includes('different list'));
    });

    it('wraps a rejected PUT with the parent context', async () => {
      mockFetch([
        { status: 200, body: { id: 'p1', name: 'Design spec', list: { id: 'l1', name: 'Eng' } } },
        { status: 400, text: '{"err":"Parent task not valid"}' },
      ]);
      await assert.rejects(
        () => callTool('updateTask', { taskId: 't1', parentTaskId: 'p1' }),
        (err: any) => {
          assert.ok(err.message.includes('Design spec'));
          assert.ok(err.message.includes('atomic'));
          assert.ok(err.message.includes('Parent task not valid'));
          return true;
        },
      );
    });
  });

  describe('listTaskTypes', () => {
    it('lists custom types and prepends the two built-ins', async () => {
      const { calls } = mockFetch([{
        status: 200,
        body: { custom_items: [{ id: 1300, name: 'Bug', description: 'Defect' }, { id: 1301, name: 'Spike' }] },
      }]);
      const result = await callTool('listTaskTypes', { workspaceId: 'w1' });
      assert.ok(calls[0].url.endsWith('/team/w1/custom_item'));
      assert.ok(result.includes('Bug (1300)'));
      assert.ok(result.includes('Spike (1301)'));
      // ClickUp returns ONLY custom types; without these the output would read
      // as "this workspace has no Task type".
      assert.ok(result.includes('Task (0)'));
      assert.ok(result.includes('Milestone (1)'));
      assert.ok(result.includes('2 built-in + 2 custom'));
    });

    it('still reports the built-ins when the workspace has no custom types', async () => {
      mockFetch([{ status: 200, body: { custom_items: [] } }]);
      const result = await callTool('listTaskTypes', { workspaceId: 'w1' });
      assert.ok(result.includes('Task (0)'));
      assert.ok(result.includes('2 built-in + 0 custom'));
    });
  });

  describe('deleteTask', () => {
    it('deletes task and returns confirmation', async () => {
      mockFetch([{ status: 200, text: '' }]);
      const result = await callTool('deleteTask', { taskId: 't1' });
      assert.ok(result.includes('t1'));
      assert.ok(result.includes('deleted'));
    });
  });

  describe('moveTask', () => {
    const task = {
      id: 't1', name: 'Ship it', team_id: '9015', status: { id: 'st-open', status: 'open' },
      list: { id: 'l1', name: 'Backlog' },
    };
    const destList = { id: 'l2', name: 'Sprint', statuses: [{ id: 'd-open', status: 'Open' }, { id: 'd-done', status: 'done' }] };
    const moved = { ...task, list: { id: 'l2', name: 'Sprint' } };

    it('moves through the v3 home_list PUT and confirms by re-reading', async () => {
      const { calls } = mockFetch([
        { status: 200, body: task },
        { status: 200, body: destList },
        { status: 200, body: { data: { task_id: 't1', new_list_id: 'l2' } } },
        { status: 200, body: moved },
      ]);
      const result = await callTool('moveTask', { taskId: 't1', listId: 'l2' });
      // v2 POST /task/{id} answers 405 for every task — the reported bug.
      assert.equal(calls[2].method, 'PUT');
      assert.equal(calls[2].url, 'https://api.clickup.com/api/v3/workspaces/9015/tasks/t1/home_list/l2');
      const sent = JSON.parse(calls[2].body!);
      assert.equal(sent.move_custom_fields, true, 'custom fields come along by default');
      assert.equal(sent.status_mappings, undefined, 'matching status name needs no mapping');
      // moveTask changes the LIST only. Re-parenting lives on updateTask.
      assert.equal(sent.parent, undefined);
      assert.match(result, /Task moved — confirmed/);
      assert.match(result, /From: "Backlog" \(l1\)/);
      assert.match(result, /To: "Sprint" \(l2\)/);
    });

    it('reports a 200 that left the task in place as NOT moved', async () => {
      mockFetch([
        { status: 200, body: task },
        { status: 200, body: destList },
        { status: 200, body: { data: { task_id: 't1', new_list_id: 'l2' } } },
        { status: 200, body: task },
      ]);
      const result = await callTool('moveTask', { taskId: 't1', listId: 'l2' });
      assert.match(result, /did NOT take effect/);
      assert.ok(!result.includes('confirmed by re-reading'));
    });

    it('reports a failed re-read as unconfirmed, not as success or failure', async () => {
      mockFetch([
        { status: 200, body: task },
        { status: 200, body: destList },
        { status: 200, body: { data: {} } },
        { status: 500, text: 'boom' },
      ]);
      const result = await callTool('moveTask', { taskId: 't1', listId: 'l2' });
      assert.match(result, /requested state, not a confirmed one/);
    });

    it('refuses before writing when the destination lacks the current status', async () => {
      const { calls } = mockFetch([
        { status: 200, body: { ...task, status: { id: 'st-rev', status: 'in review' } } },
        { status: 200, body: destList },
      ]);
      await assert.rejects(
        () => callTool('moveTask', { taskId: 't1', listId: 'l2' }),
        (err: any) => {
          assert.ok(err instanceof UserError);
          assert.match(err.message, /no "in review" status/);
          assert.match(err.message, /"Open", "done"/);
          return true;
        },
      );
      assert.equal(calls.length, 2, 'nothing may be written');
    });

    it('maps the current status to destinationStatus by name', async () => {
      const { calls } = mockFetch([
        { status: 200, body: { ...task, status: { id: 'st-rev', status: 'in review' } } },
        { status: 200, body: destList },
        { status: 200, body: { data: {} } },
        { status: 200, body: { ...moved, status: { id: 'd-done', status: 'done' } } },
      ]);
      const result = await callTool('moveTask', { taskId: 't1', listId: 'l2', destinationStatus: 'DONE' });
      assert.deepEqual(JSON.parse(calls[2].body!).status_mappings, [{ source_status_id: 'st-rev', destination_status_id: 'd-done' }]);
      assert.match(result, /Status: "in review" → "done"/);
    });

    it('refuses customFieldsToMove with moveCustomFields: false before any call', async () => {
      const { calls } = mockFetch([{ status: 200, body: task }]);
      await assert.rejects(
        () => callTool('moveTask', { taskId: 't1', listId: 'l2', moveCustomFields: false, customFieldsToMove: ['f1'] }),
        /cannot be combined/,
      );
      assert.equal(calls.length, 0);
    });

    it('does not write when the task is already homed in the destination', async () => {
      const { calls } = mockFetch([{ status: 200, body: task }, { status: 200, body: { id: 'l1', name: 'Backlog' } }]);
      const result = await callTool('moveTask', { taskId: 't1', listId: 'l1' });
      assert.match(result, /already in list "Backlog"/);
      assert.equal(calls.length, 2);
    });

    it('says a refused move did not happen, with a subtask hint on 400', async () => {
      mockFetch([
        { status: 200, body: { ...task, parent: 'p1' } },
        { status: 200, body: destList },
        { status: 400, text: '{"message":"nope"}' },
      ]);
      await assert.rejects(
        () => callTool('moveTask', { taskId: 't1', listId: 'l2' }),
        (err: any) => {
          assert.match(err.message, /refused .* \(HTTP 400\); the task was not moved/);
          assert.match(err.message, /subtask of p1/);
          return true;
        },
      );
    });

    it('calls a 5xx on the write UNKNOWN rather than not-moved', async () => {
      mockFetch([
        { status: 200, body: task },
        { status: 200, body: destList },
        { status: 502, text: 'bad gateway' },
      ]);
      await assert.rejects(() => callTool('moveTask', { taskId: 't1', listId: 'l2' }), /outcome is UNKNOWN/);
    });

    it('reports a subtask still has its parent after the move', async () => {
      mockFetch([
        { status: 200, body: { ...task, parent: 'p1' } },
        { status: 200, body: destList },
        { status: 200, body: { data: {} } },
        { status: 200, body: { ...moved, parent: 'p1' } },
      ]);
      const result = await callTool('moveTask', { taskId: 't1', listId: 'l2' });
      assert.match(result, /Still a subtask of p1/);
    });
  });

  // === Tasks in Multiple Lists ===
  //
  // The whole point of these two tools is that ClickUp's 401 is ambiguous
  // between a disabled ClickApp, a revoked token and an unresolvable ID, so most
  // of what is asserted here is which explanation the caller gets.
  describe('addTaskToList', () => {
    const homeTask = { id: 't1', name: 'Ship it', status: { status: 'open' }, list: { id: 'l1', name: 'Eng' } };

    it('pre-flights task + list, writes, then verifies membership', async () => {
      const { calls } = mockFetch([
        { status: 200, body: homeTask },
        { status: 200, body: { id: 'l2', name: 'Sprint 4' } },
        { status: 200, text: '' },
        { status: 200, body: { ...homeTask, locations: [{ id: 'l1', name: 'Eng' }, { id: 'l2', name: 'Sprint 4' }] } },
      ]);
      const result = await callTool('addTaskToList', { taskId: 't1', listId: 'l2' });
      assert.equal(calls.length, 4);
      assert.ok(calls[0].url.endsWith('/task/t1'));
      assert.ok(calls[1].url.endsWith('/list/l2'));
      assert.equal(calls[2].method, 'POST');
      assert.ok(calls[2].url.endsWith('/list/l2/task/t1'));
      assert.ok(result.includes('added to list "Sprint 4" (l2)'));
      // The rendered task proves the read half works too: without `Also in
      // lists` the write would be unobservable through this server.
      assert.ok(result.includes('Also in lists: Sprint 4 (l2)'));
      assert.ok(!result.includes('Also in lists: Eng'));
    });

    it('trims its arguments before using them as identifiers', async () => {
      const { calls } = mockFetch([
        { status: 200, body: homeTask },
        { status: 200, body: { id: 'l2', name: 'Sprint 4' } },
        { status: 200, text: '' },
        { status: 200, body: { ...homeTask, locations: [{ id: 'l2', name: 'Sprint 4' }] } },
      ]);
      await callTool('addTaskToList', { taskId: ' t1 ', listId: ' l2 ' });
      assert.ok(calls[2].url.endsWith('/list/l2/task/t1'));
    });

    it('blames the ClickApp for a 401 only after both reads succeeded', async () => {
      mockFetch([
        { status: 200, body: homeTask },
        { status: 200, body: { id: 'l2', name: 'Sprint 4' } },
        { status: 401, text: '{"err":"Team not authorized","ECODE":"OAUTH_027"}' },
      ]);
      await assert.rejects(
        () => callTool('addTaskToList', { taskId: 't1', listId: 'l2' }),
        (err: any) => {
          assert.ok(err instanceof UserError);
          assert.ok(err.message.includes('Tasks in Multiple Lists'));
          assert.ok(err.message.includes('neither the connection nor either ID'));
          // The raw body is kept for the rare case it is something else.
          assert.ok(err.message.includes('OAUTH_027'));
          return true;
        },
      );
    });

    it('does not blame the ClickApp for a non-401 refusal', async () => {
      mockFetch([
        { status: 200, body: homeTask },
        { status: 200, body: { id: 'l2', name: 'Sprint 4' } },
        { status: 403, text: 'nope' },
      ]);
      await assert.rejects(
        () => callTool('addTaskToList', { taskId: 't1', listId: 'l2' }),
        (err: any) => {
          assert.ok(!err.message.includes('Tasks in Multiple Lists'));
          // A 4xx IS a refusal, so claiming nothing changed is a fact here.
          assert.ok(err.message.includes('refused'));
          assert.ok(err.message.includes('the task was not changed'));
          assert.ok(err.message.includes('nope'));
          return true;
        },
      );
    });

    it('treats an answered 5xx as an unknown outcome, not as a refusal', async () => {
      // ClickUp answering 500/502/504 does not mean it declined: a 500 can be
      // raised after the write committed and a 502 is usually a proxy that never
      // learned either, so "the task was not changed" would be an overclaim.
      for (const status of [500, 502, 504]) {
        mockFetch([
          { status: 200, body: homeTask },
          { status: 200, body: { id: 'l2', name: 'Sprint 4' } },
          { status, text: 'boom' },
        ]);
        await assert.rejects(
          () => callTool('addTaskToList', { taskId: 't1', listId: 'l2' }),
          (err: any) => {
            assert.ok(err.message.includes('outcome is UNKNOWN'), `${status}: ${err.message}`);
            assert.ok(err.message.includes(`answered with ${status}`), `${status}: ${err.message}`);
            assert.ok(!err.message.includes('was not changed'), `${status}: ${err.message}`);
            assert.ok(!err.message.includes('Tasks in Multiple Lists'), `${status}: ${err.message}`);
            assert.ok(err.message.includes('boom'));
            return true;
          },
        );
      }
    });

    it('still reports a 401 as a refusal, with the ClickApp explanation', async () => {
      mockFetch([
        { status: 200, body: homeTask },
        { status: 200, body: { id: 'l2', name: 'Sprint 4' } },
        { status: 401, text: '{"ECODE":"OAUTH_027"}' },
      ]);
      await assert.rejects(
        () => callTool('removeTaskFromList', { taskId: 't1', listId: 'l2' }),
        (err: any) => {
          assert.ok(err.message.includes('refused'));
          assert.ok(err.message.includes('the task was not changed'));
          assert.ok(err.message.includes('Tasks in Multiple Lists'));
          return true;
        },
      );
    });

    it('names the task when the task read fails, and sends nothing', async () => {
      const { calls } = mockFetch([{ status: 401, text: '{"ECODE":"OAUTH_027"}' }]);
      await assert.rejects(
        () => callTool('addTaskToList', { taskId: 'nope', listId: 'l2' }),
        (err: any) => {
          assert.ok(err.message.includes('task nope was not found'));
          assert.ok(!err.message.includes('Tasks in Multiple Lists'));
          return true;
        },
      );
      assert.equal(calls.length, 1);
    });

    it('names the list when the list read fails, and sends nothing', async () => {
      const { calls } = mockFetch([
        { status: 200, body: homeTask },
        { status: 401, text: '{"ECODE":"OAUTH_027"}' },
      ]);
      await assert.rejects(
        () => callTool('addTaskToList', { taskId: 't1', listId: 'bogus' }),
        (err: any) => {
          assert.ok(err.message.includes('list bogus was not found'));
          assert.ok(!err.message.includes('Tasks in Multiple Lists'));
          return true;
        },
      );
      assert.equal(calls.length, 2);
    });

    it('refuses the home list as a no-op instead of reporting a share', async () => {
      const { calls } = mockFetch([
        { status: 200, body: homeTask },
        { status: 200, body: { id: 'l1', name: 'Eng' } },
      ]);
      const result = await callTool('addTaskToList', { taskId: 't1', listId: 'l1' });
      assert.equal(calls.length, 2);
      assert.ok(result.includes('already the home list'));
      assert.ok(result.includes('moveTask'));
    });

    it('skips the write when the task is already in the list', async () => {
      const { calls } = mockFetch([
        { status: 200, body: { ...homeTask, locations: [{ id: 'l2', name: 'Sprint 4' }] } },
        { status: 200, body: { id: 'l2', name: 'Sprint 4' } },
      ]);
      const result = await callTool('addTaskToList', { taskId: 't1', listId: 'l2' });
      assert.equal(calls.length, 2);
      assert.ok(result.includes('already in list'));
    });

    it('reports a silent no-op as not having taken effect', async () => {
      mockFetch([
        { status: 200, body: homeTask },
        { status: 200, body: { id: 'l2', name: 'Sprint 4' } },
        { status: 200, text: '' },
        { status: 200, body: { ...homeTask, locations: [{ id: 'l1', name: 'Eng' }] } },
      ]);
      const result = await callTool('addTaskToList', { taskId: 't1', listId: 'l2' });
      assert.ok(result.includes('did NOT take effect'));
    });

    it('separates "no membership data" from "did not take effect"', async () => {
      mockFetch([
        { status: 200, body: homeTask },
        { status: 200, body: { id: 'l2', name: 'Sprint 4' } },
        { status: 200, text: '' },
        { status: 200, body: homeTask },   // no `locations` key at all
      ]);
      const result = await callTool('addTaskToList', { taskId: 't1', listId: 'l2' });
      assert.ok(result.includes('requested state rather than a confirmed one'));
      assert.ok(!result.includes('did NOT take effect'));
    });

    // --- review follow-ups -------------------------------------------------

    it('encodes IDs into the path so a "#" cannot silently retarget the write', async () => {
      // Unencoded, `t1#x` truncates at the fragment and BOTH the pre-flight and
      // the write would operate on `t1` while the tool reported `t1#x`.
      const { calls } = mockFetch([
        { status: 200, body: { id: 't1#x', name: 'Ship it', status: { status: 'open' }, list: { id: 'l1', name: 'Eng' } } },
        { status: 200, body: { id: 'l2?a', name: 'Sprint 4' } },
        { status: 200, text: '' },
        { status: 200, body: { id: 't1#x', name: 'Ship it', status: { status: 'open' }, list: { id: 'l1', name: 'Eng' }, locations: [{ id: 'l2?a', name: 'Sprint 4' }] } },
      ]);
      await callTool('addTaskToList', { taskId: 't1#x', listId: 'l2?a' });
      assert.ok(calls[0].url.endsWith('/task/t1%23x'), calls[0].url);
      assert.ok(calls[1].url.endsWith('/list/l2%3Fa'), calls[1].url);
      assert.ok(calls[2].url.endsWith('/list/l2%3Fa/task/t1%23x'), calls[2].url);
    });

    it('reports an unanswered write as UNKNOWN, never as "not changed"', async () => {
      // A timeout or dropped connection can land AFTER ClickUp applied the
      // write, so claiming the task was unchanged would be the same class of
      // lie as reporting a silent no-op as success.
      let call = 0;
      globalThis.fetch = (async () => {
        call++;
        if (call === 1) {
          return { ok: true, status: 200, text: async () => JSON.stringify(homeTask) } as any;
        }
        if (call === 2) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'l2', name: 'Sprint 4' }) } as any;
        }
        const err: any = new Error('The operation was aborted');
        err.name = 'AbortError';
        throw err;
      }) as any;
      await assert.rejects(
        () => callTool('addTaskToList', { taskId: 't1', listId: 'l2' }),
        (err: any) => {
          assert.ok(err instanceof UserError);
          assert.ok(err.message.includes('outcome is UNKNOWN'));
          assert.ok(err.message.includes('Do not retry blindly'));
          assert.ok(!err.message.includes('was not changed'));
          // A transport failure must not be dressed up as the ClickApp being off.
          assert.ok(!err.message.includes('Tasks in Multiple Lists'));
          return true;
        },
      );
    });

    it('does not count a concurrent move into the home list as a successful share', async () => {
      mockFetch([
        { status: 200, body: homeTask },
        { status: 200, body: { id: 'l2', name: 'Sprint 4' } },
        { status: 200, text: '' },
        // Something else moved the task: l2 is now home, not an extra list.
        { status: 200, body: { id: 't1', name: 'Ship it', status: { status: 'open' }, list: { id: 'l2', name: 'Sprint 4' }, locations: [] } },
      ]);
      const result = await callTool('addTaskToList', { taskId: 't1', listId: 'l2' });
      assert.ok(result.includes('HOME list'));
      assert.ok(result.includes('changed the task concurrently'));
      assert.ok(!result.includes('It remains in its home list'));
    });
    it('does not turn a failed verification read into a failed write', async () => {
      mockFetch([
        { status: 200, body: homeTask },
        { status: 200, body: { id: 'l2', name: 'Sprint 4' } },
        { status: 200, text: '' },
        { status: 500, text: 'boom' },
      ]);
      const result = await callTool('addTaskToList', { taskId: 't1', listId: 'l2' });
      assert.ok(result.includes('verification read failed'));
      assert.ok(result.includes('not a confirmed one'));
    });
  });

  describe('removeTaskFromList', () => {
    const shared = {
      id: 't1',
      name: 'Ship it',
      status: { status: 'open' },
      list: { id: 'l1', name: 'Eng' },
      locations: [{ id: 'l1', name: 'Eng' }, { id: 'l2', name: 'Sprint 4' }],
    };

    it('removes from an additional list and verifies the absence', async () => {
      const { calls } = mockFetch([
        { status: 200, body: shared },
        { status: 200, body: { id: 'l2', name: 'Sprint 4' } },
        { status: 200, text: '' },
        { status: 200, body: { ...shared, locations: [{ id: 'l1', name: 'Eng' }] } },
      ]);
      const result = await callTool('removeTaskFromList', { taskId: 't1', listId: 'l2' });
      assert.equal(calls[2].method, 'DELETE');
      assert.ok(calls[2].url.endsWith('/list/l2/task/t1'));
      assert.ok(result.includes('removed from list "Sprint 4" (l2)'));
      assert.ok(result.includes('not deleted'));
    });

    it('reads back a grammatical pre-flight failure for both directions', async () => {
      mockFetch([{ status: 404, text: 'nope' }]);
      await assert.rejects(
        () => callTool('removeTaskFromList', { taskId: 't1', listId: 'l2' }),
        (err: any) => {
          assert.ok(err.message.startsWith('Cannot remove task t1 from list l2:'), err.message);
          return true;
        },
      );
      mockFetch([{ status: 404, text: 'nope' }]);
      await assert.rejects(
        () => callTool('addTaskToList', { taskId: 't1', listId: 'l2' }),
        (err: any) => {
          assert.ok(err.message.startsWith('Cannot add task t1 to list l2:'), err.message);
          return true;
        },
      );
    });

    it('refuses the home list without spending a call on it', async () => {
      const { calls } = mockFetch([
        { status: 200, body: shared },
        { status: 200, body: { id: 'l1', name: 'Eng' } },
      ]);
      const result = await callTool('removeTaskFromList', { taskId: 't1', listId: 'l1' });
      assert.equal(calls.length, 2);
      assert.ok(result.includes('home list'));
      assert.ok(result.includes('Nothing was changed'));
    });

    it('skips the write when the task is not in that list', async () => {
      const { calls } = mockFetch([
        { status: 200, body: shared },
        { status: 200, body: { id: 'l9', name: 'Other' } },
      ]);
      const result = await callTool('removeTaskFromList', { taskId: 't1', listId: 'l9' });
      assert.equal(calls.length, 2);
      assert.ok(result.includes('is not in list'));
    });

    it('still calls through when ClickUp reported no memberships at all', async () => {
      // An absent `locations` array is not evidence the task is in no extra
      // list -- it is what a disabled ClickApp looks like, and that diagnosis
      // belongs to the 401 path, not to a fabricated "nothing to do".
      const { calls } = mockFetch([
        { status: 200, body: { id: 't1', name: 'Ship it', status: { status: 'open' }, list: { id: 'l1', name: 'Eng' } } },
        { status: 200, body: { id: 'l2', name: 'Sprint 4' } },
        { status: 401, text: '{"err":"Team not authorized","ECODE":"OAUTH_027"}' },
      ]);
      await assert.rejects(
        () => callTool('removeTaskFromList', { taskId: 't1', listId: 'l2' }),
        (err: any) => {
          assert.ok(err.message.includes('Tasks in Multiple Lists'));
          return true;
        },
      );
      assert.equal(calls.length, 3);
    });

    it('reports a silent no-op as not having taken effect', async () => {
      mockFetch([
        { status: 200, body: shared },
        { status: 200, body: { id: 'l2', name: 'Sprint 4' } },
        { status: 200, text: '' },
        { status: 200, body: shared },
      ]);
      const result = await callTool('removeTaskFromList', { taskId: 't1', listId: 'l2' });
      assert.ok(result.includes('did NOT take effect'));
    });

    it('names the home list when a concurrent move left the task there', async () => {
      mockFetch([
        { status: 200, body: shared },
        { status: 200, body: { id: 'l2', name: 'Sprint 4' } },
        { status: 200, text: '' },
        { status: 200, body: { ...shared, list: { id: 'l2', name: 'Sprint 4' }, locations: [] } },
      ]);
      const result = await callTool('removeTaskFromList', { taskId: 't1', listId: 'l2' });
      assert.ok(result.includes('did NOT take effect'));
      assert.ok(result.includes('as its home list'));
    });
  });

  describe('getAccessibleCustomFields task-type scoping', () => {
    // Verified live on task 1245xawcvnn: of eight fields on the list, only
    // "Mode" listed task type 0 in applied_objects, and only Mode appeared in
    // the task payload -- the other five had values stored (the searchTasks
    // filter matched them) and were omitted entirely. These lock in the one
    // place that omission can be diagnosed from.
    const liveShapedFields = {
      fields: [
        { id: 'f1', name: 'Mode', type: 'drop_down', applied_objects: [{ object_type: 19, object_id: 1007 }, { object_type: 19, object_id: 0 }] },
        { id: 'f2', name: 'Function', type: 'drop_down', applied_objects: [{ object_type: 19, object_id: 1007 }] },
        { id: 'f3', name: 'Reactions', type: 'number', applied_objects: [{ object_type: 19, object_id: 1011 }] },
      ],
    };

    it('renders each field\'s applicable task types', async () => {
      mockFetch([{ status: 200, body: liveShapedFields }]);
      const result = await callTool('getAccessibleCustomFields', { listId: 'l1' });
      assert.ok(result.includes('Applies to task types: 1007, Task (0, the default)'), result);
      assert.ok(result.includes('Applies to task types: 1007\n'), result);
      assert.ok(result.includes('Applies to task types: 1011'), result);
    });

    it('explains that an inapplicable field is omitted from a task even when set', async () => {
      mockFetch([{ status: 200, body: liveShapedFields }]);
      const result = await callTool('getAccessibleCustomFields', { listId: 'l1' });
      assert.ok(result.includes('EVEN IF a value is stored'), result);
      assert.ok(result.includes('listTaskTypes'), result);
    });

    it('reports a field with no applied_objects as applying to all types', async () => {
      mockFetch([{ status: 200, body: { fields: [{ id: 'f1', name: 'Anywhere', type: 'text' }] } }]);
      const result = await callTool('getAccessibleCustomFields', { listId: 'l1' });
      assert.ok(result.includes('Applies to task types: all'), result);
      // Nothing is type-scoped, so the caveat would be noise.
      assert.ok(!result.includes('EVEN IF a value is stored'), result);
    });
  });

  describe('setCustomFieldValue', () => {
    // Ticket 86cba13av: every labels write failed with
    // {"err":"Value must be an array","ECODE":"FIELD_144"} because the array
    // reached the server as its JSON text.
    const labelsField = {
      id: 'lf1',
      name: 'Scope',
      type: 'labels',
      type_config: {
        options: [
          { id: 'c17be179-de32-44d8-8cc9-56000f36aac3', label: 'SERVICE', orderindex: 0 },
          { id: 'd28cf280-ef43-4ee5-9dd0-67111f47bbd4', label: 'PLATFORM', orderindex: 1 },
        ],
      },
    };
    // task lookup -> list fields -> the write itself.
    const lookupResponses = [
      { status: 200, body: { id: 't1', name: 'T', status: { status: 'to do' }, list: { id: 'l1', name: 'Tasks' } } },
      { status: 200, body: { fields: [labelsField] } },
      { status: 200, body: {} },
    ];

    it('sends a real array when the value arrives as a stringified one', async () => {
      const { calls } = mockFetch(lookupResponses);
      const result = await callTool('setCustomFieldValue', {
        taskId: 't1',
        fieldId: 'lf1',
        value: '["c17be179-de32-44d8-8cc9-56000f36aac3"]',
      });
      const write = calls[2];
      assert.equal(write.method, 'POST');
      assert.ok(write.url.includes('/task/t1/field/lf1'), write.url);
      assert.deepEqual(JSON.parse(write.body!), { value: ['c17be179-de32-44d8-8cc9-56000f36aac3'] });
      assert.ok(result.includes('"Scope" (labels, lf1)'), result);
      assert.ok(result.includes('FIELD_144'), result);
    });

    it('resolves a label name to its option UUID', async () => {
      const { calls } = mockFetch(lookupResponses);
      const result = await callTool('setCustomFieldValue', { taskId: 't1', fieldId: 'lf1', value: ['SERVICE'] });
      assert.deepEqual(JSON.parse(calls[2].body!), { value: ['c17be179-de32-44d8-8cc9-56000f36aac3'] });
      assert.ok(result.includes('Resolved label "SERVICE"'), result);
    });

    it('refuses an unknown label without writing, naming the real options', async () => {
      const { calls } = mockFetch(lookupResponses);
      await assert.rejects(
        () => callTool('setCustomFieldValue', { taskId: 't1', fieldId: 'lf1', value: ['NOPE'] }),
        (err: any) => {
          assert.ok(err instanceof UserError);
          assert.ok(err.message.includes('SERVICE'), err.message);
          return true;
        },
      );
      // Only the two lookups ran -- the POST never did.
      assert.equal(calls.length, 2);
    });

    it('costs exactly one request when the value is already in ClickUp shape', async () => {
      const { calls } = mockFetch([{ status: 200, body: {} }]);
      await callTool('setCustomFieldValue', {
        taskId: 't1',
        fieldId: 'lf1',
        value: ['c17be179-de32-44d8-8cc9-56000f36aac3'],
      });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].method, 'POST');
    });

    it('writes anyway when the field lookup fails, and says the resolution was skipped', async () => {
      const { calls } = mockFetch([
        { status: 500, text: 'boom' },
        { status: 200, body: {} },
      ]);
      const result = await callTool('setCustomFieldValue', { taskId: 't1', fieldId: 'lf1', value: '["u1"]' });
      assert.deepEqual(JSON.parse(calls[1].body!), { value: ['u1'] });
      assert.ok(result.includes('Could not read the field definition'), result);
    });

    it('leaves a bracketed string alone on a text field', async () => {
      const { calls } = mockFetch([
        { status: 200, body: { id: 't1', name: 'T', status: { status: 'to do' }, list: { id: 'l1' } } },
        { status: 200, body: { fields: [{ id: 'tf1', name: 'Notes', type: 'text' }] } },
        { status: 200, body: {} },
      ]);
      await callTool('setCustomFieldValue', { taskId: 't1', fieldId: 'tf1', value: '["a"]' });
      assert.deepEqual(JSON.parse(calls[2].body!), { value: '["a"]' });
    });

    it('forwards ClickUp\'s incremental add/rem object untouched on a users field', async () => {
      const { calls } = mockFetch([
        { status: 200, body: { id: 't1', name: 'T', status: { status: 'to do' }, list: { id: 'l1' } } },
        { status: 200, body: { fields: [{ id: 'uf1', name: 'Reviewers', type: 'users' }] } },
        { status: 200, body: {} },
      ]);
      await callTool('setCustomFieldValue', { taskId: 't1', fieldId: 'uf1', value: { add: [42], rem: [43] } });
      // Wrapping this in an array would be neither shape ClickUp accepts.
      assert.deepEqual(JSON.parse(calls[calls.length - 1].body!), { value: { add: [42], rem: [43] } });
    });

    it('declares a typed value parameter rather than an any-shaped one', () => {
      const schema = toolMap.get('setCustomFieldValue')!.parameters;
      const parsed = schema.safeParse({ taskId: 't', fieldId: 'f', value: ['a', 1] });
      assert.equal(parsed.success, true);
      // z.any() would have accepted this; the union must not.
      assert.equal(schema.safeParse({ taskId: 't', fieldId: 'f', value: null }).success, false);
    });
  });

  describe('addTaskComment', () => {
    it('adds comment and returns comment ID', async () => {
      mockFetch([{ status: 200, body: { id: 'c99' } }]);
      const result = await callTool('addTaskComment', {
        taskId: 't1',
        commentText: 'Hello',
        assignee: 1,
        notifyAll: false,
      });
      assert.ok(result.includes('c99'));
      assert.ok(result.includes('t1'));
    });
  });

  describe('getTaskComments', () => {
    it('returns formatted comments', async () => {
      mockFetch([{
        status: 200,
        body: {
          comments: [
            { user: { username: 'alice' }, date: '1700000000000', comment_text: 'Great work!' },
            { user: { username: 'bob' }, date: '1700001000000', comment_text: 'Thanks!' },
          ],
        },
      }]);
      const result = await callTool('getTaskComments', { taskId: 't1' });
      assert.ok(result.includes('alice'));
      assert.ok(result.includes('Great work!'));
      assert.ok(result.includes('bob'));
    });

    it('returns message when no comments', async () => {
      mockFetch([{ status: 200, body: { comments: [] } }]);
      const result = await callTool('getTaskComments', { taskId: 't1' });
      assert.equal(result, 'No comments on this task.');
    });

    it('returns the full comment text without truncation', async () => {
      const longComment = 'y'.repeat(500);
      mockFetch([{
        status: 200,
        body: {
          comments: [
            { user: { username: 'alice' }, date: '1700000000000', comment_text: longComment },
          ],
        },
      }]);
      const result = await callTool('getTaskComments', { taskId: 't1' });
      assert.ok(result.includes(longComment));
    });

    it('handles comment with no user or empty text', async () => {
      mockFetch([{
        status: 200,
        body: {
          comments: [
            { date: '1700000000000' },
          ],
        },
      }]);
      const result = await callTool('getTaskComments', { taskId: 't1' });
      assert.ok(result.includes('unknown'));
      assert.ok(result.includes('[empty]'));
    });

    // === Pagination (ticket 1245xaweyh4) ===
    //
    // ClickUp answers with the 25 newest comments and nothing that says so, so
    // every assertion here is about the difference between "25 comments" and
    // "25 comments and that is all of them".

    const page = (from: number, count: number) => ({
      comments: Array.from({ length: count }, (_, i) => ({
        id: `c${from + i}`,
        date: String(2_000_000_000_000 - (from + i)),
        user: { username: 'alice' },
        comment_text: `comment ${from + i}`,
      })),
    });

    it('pages past 25 and returns the oldest comment', async () => {
      mockFetch([
        { status: 200, body: page(0, 25) },
        { status: 200, body: page(25, 15) },
      ]);
      const result = await callTool('getTaskComments', { taskId: 't1' });
      assert.ok(result.includes('comment 39'), 'the oldest comment must be present');
      assert.ok(result.includes('comment 0'));
      assert.ok(result.includes('40 comment(s)'));
      assert.ok(result.includes('complete history'));
    });

    it('says so when the history is NOT complete, and gives the cursor', async () => {
      mockFetch([
        { status: 200, body: page(0, 25) },
        { status: 200, body: page(25, 25) },
      ]);
      const result = await callTool('getTaskComments', { taskId: 't1', limit: 30 });
      assert.ok(result.includes('INCOMPLETE'), result.slice(0, 200));
      assert.ok(result.includes('start=') && result.includes('startId='), 'must carry a resume cursor');
      assert.ok(!result.includes('complete history'));
    });

    it('renders oldest first on request without changing what was fetched', async () => {
      mockFetch([{ status: 200, body: page(0, 3) }]);
      const result = await callTool('getTaskComments', { taskId: 't1', oldestFirst: true });
      assert.ok(result.includes('oldest first'));
      assert.ok(result.indexOf('comment 2') < result.indexOf('comment 0'));
    });

    it('states the order on the default path too', async () => {
      mockFetch([{ status: 200, body: page(0, 3) }]);
      const result = await callTool('getTaskComments', { taskId: 't1' });
      assert.ok(result.includes('newest first'));
      assert.ok(result.indexOf('comment 0') < result.indexOf('comment 2'));
    });

    it('refuses start without startId rather than letting ClickUp ignore it', async () => {
      mockFetch([{ status: 200, body: { comments: [] } }]);
      await assert.rejects(
        () => callTool('getTaskComments', { taskId: 't1', start: '123' }),
        /start AND startId together/,
      );
    });

    it('refuses startId without start', async () => {
      mockFetch([{ status: 200, body: { comments: [] } }]);
      await assert.rejects(
        () => callTool('getTaskComments', { taskId: 't1', startId: 'c9' }),
        /start AND startId together/,
      );
    });

    it('reports a threaded-reply count rather than leaving replies invisible', async () => {
      mockFetch([{
        status: 200,
        body: { comments: [{ id: 'c1', date: '1700000000000', user: { username: 'alice' }, comment_text: 'parent', reply_count: 4 }] },
      }]);
      const result = await callTool('getTaskComments', { taskId: 't1' });
      assert.ok(result.includes('4 threaded replies'));
      assert.ok(result.includes('not included'));
    });

    it('does not report an empty result as "no comments" when the scan failed', async () => {
      // An empty page after a rate limit is absence of evidence, not evidence
      // that the task has no comments.
      mockFetch([
        { status: 200, body: page(0, 25) },
        { status: 429 },
      ]);
      const result = await callTool('getTaskComments', { taskId: 't1' });
      assert.ok(result.includes('INCOMPLETE'));
      assert.ok(result.includes('rate-limited'));
    });
  });

  // === Tier 3: Search ===

  describe('searchTasks', () => {
    it('returns search results', async () => {
      mockFetch([{
        status: 200,
        body: {
          tasks: [
            { id: 't1', name: 'Bug fix', status: { status: 'open' } },
          ],
        },
      }]);
      const result = await callTool('searchTasks', { workspaceId: 'w1', query: 'bug' });
      assert.ok(result.includes('Found 1 task'));
      assert.ok(result.includes('Bug fix'));
    });

    it('returns message when no results', async () => {
      mockFetch([{ status: 200, body: { tasks: [] } }]);
      const result = await callTool('searchTasks', { workspaceId: 'w1', query: 'nonexistent' });
      assert.ok(result.includes('No tasks found matching'));
      assert.ok(result.includes('nonexistent'));
    });
  });

  describe('listSpaceTags', () => {
    it('formats tags with foreground and background colors', async () => {
      mockFetch([{
        status: 200,
        body: { tags: [{ name: 'bug', tag_fg: '#fff', tag_bg: '#f00' }, { name: 'wip' }] },
      }]);
      const result = await callTool('listSpaceTags', { spaceId: 's1' });
      assert.ok(result.includes('Tag: bug'));
      assert.ok(result.includes('#fff'));
      assert.ok(result.includes('#f00'));
      assert.ok(result.includes('Tag: wip'));
    });

    it('returns message when no tags', async () => {
      mockFetch([{ status: 200, body: { tags: [] } }]);
      const result = await callTool('listSpaceTags', { spaceId: 's1' });
      assert.ok(result.includes('No tags'));
    });
  });

  describe('addTagToTask', () => {
    it('posts to the per-task tag endpoint and confirms', async () => {
      const { calls } = mockFetch([{ status: 200, text: '' }]);
      const result = await callTool('addTagToTask', { taskId: 't1', tagName: 'bug' });
      assert.equal(calls[0].method, 'POST');
      assert.equal(calls[0].url, 'https://api.clickup.com/api/v2/task/t1/tag/bug');
      assert.ok(result.includes('bug'));
      assert.ok(result.includes('t1'));
    });
  });

  describe('removeTagFromTask', () => {
    it('deletes via the per-task tag endpoint and confirms', async () => {
      const { calls } = mockFetch([{ status: 200, text: '' }]);
      const result = await callTool('removeTagFromTask', { taskId: 't1', tagName: 'bug' });
      assert.equal(calls[0].method, 'DELETE');
      assert.equal(calls[0].url, 'https://api.clickup.com/api/v2/task/t1/tag/bug');
      assert.ok(result.includes('bug'));
      assert.ok(result.includes('t1'));
    });
  });

  describe('getTaskMembers', () => {
    it('returns member list', async () => {
      mockFetch([{
        status: 200,
        body: { members: [{ id: 1, username: 'alice', email: 'a@x.com' }, { id: 2, email: 'b@x.com' }] },
      }]);
      const result = await callTool('getTaskMembers', { taskId: 't1' });
      assert.ok(result.includes('alice'));
      assert.ok(result.includes('b@x.com'));
    });

    it('returns message when no members', async () => {
      mockFetch([{ status: 200, body: { members: [] } }]);
      const result = await callTool('getTaskMembers', { taskId: 't1' });
      assert.ok(result.includes('No members'));
    });
  });

  // === Tier 4: Space/List Management ===

  describe('createList', () => {
    it('creates list in a folder', async () => {
      mockFetch([{ status: 200, body: { id: 'l1', name: 'New List' } }]);
      const result = await callTool('createList', { folderId: 'f1', name: 'New List', content: 'desc' });
      assert.ok(result.includes('New List'));
      assert.ok(result.includes('l1'));
    });

    it('creates folderless list in a space', async () => {
      mockFetch([{ status: 200, body: { id: 'l2', name: 'Folderless' } }]);
      const result = await callTool('createList', { spaceId: 's1', name: 'Folderless' });
      assert.ok(result.includes('Folderless'));
    });

    it('throws when neither folderId nor spaceId', async () => {
      await assert.rejects(
        () => callTool('createList', { name: 'Orphan' }),
        (err: any) => {
          assert.ok(err instanceof UserError);
          assert.ok(err.message.includes('folderId or spaceId'));
          return true;
        },
      );
    });
  });

  describe('createFolder', () => {
    it('creates folder and returns info', async () => {
      mockFetch([{ status: 200, body: { id: 'f2', name: 'New Folder' } }]);
      const result = await callTool('createFolder', { spaceId: 's1', name: 'New Folder' });
      assert.ok(result.includes('New Folder'));
      assert.ok(result.includes('f2'));
    });
  });

  describe('createSpace', () => {
    it('creates space and returns info', async () => {
      const { calls } = mockFetch([{ status: 200, body: { id: 's2', name: 'New Space' } }]);
      const result = await callTool('createSpace', { workspaceId: 'w1', name: 'New Space', multipleAssignees: true });
      assert.ok(result.includes('New Space'));
      assert.ok(result.includes('s2'));
      const body = JSON.parse(calls[0].body!);
      assert.equal(body.multiple_assignees, true);
    });
  });

  describe('updateList', () => {
    it('updates list with all fields', async () => {
      const { calls } = mockFetch([{ status: 200, body: { id: 'l1', name: 'Renamed' } }]);
      const result = await callTool('updateList', {
        listId: 'l1',
        name: 'Renamed',
        content: 'updated content',
        dueDate: '2025-12-01T00:00:00Z',
        priority: 2,
      });
      assert.ok(result.includes('Renamed'));
      const body = JSON.parse(calls[0].body!);
      assert.equal(body.name, 'Renamed');
      assert.equal(body.content, 'updated content');
      assert.equal(body.priority, 2);
      assert.ok(typeof body.due_date === 'number');
    });

    it('sends only provided fields', async () => {
      const { calls } = mockFetch([{ status: 200, body: { id: 'l1', name: 'Same' } }]);
      await callTool('updateList', { listId: 'l1', name: 'Same' });
      const body = JSON.parse(calls[0].body!);
      assert.equal(body.name, 'Same');
      assert.equal(body.content, undefined);
      assert.equal(body.due_date, undefined);
    });
  });

  describe('deleteList', () => {
    it('deletes list and returns confirmation', async () => {
      mockFetch([{ status: 200, text: '' }]);
      const result = await callTool('deleteList', { listId: 'l1' });
      assert.ok(result.includes('l1'));
      assert.ok(result.includes('deleted'));
    });
  });

  // === Tier 5: Documents & Time ===

  describe('listDocs', () => {
    it('returns doc list', async () => {
      mockFetch([{
        status: 200,
        body: { docs: [{ id: 'd1', name: 'Design Doc', date_created: '1700000000000' }] },
      }]);
      const result = await callTool('listDocs', { workspaceId: 'w1' });
      assert.ok(result.includes('Design Doc'));
      assert.ok(result.includes('d1'));
    });

    it('handles doc with title instead of name', async () => {
      mockFetch([{
        status: 200,
        body: { docs: [{ id: 'd2', title: 'Titled Doc' }] },
      }]);
      const result = await callTool('listDocs', { workspaceId: 'w1' });
      assert.ok(result.includes('Titled Doc'));
    });

    it('returns message when no docs', async () => {
      mockFetch([{ status: 200, body: { docs: [] } }]);
      const result = await callTool('listDocs', { workspaceId: 'w1' });
      assert.ok(result.includes('No docs found'));
    });

    it('handles doc with no name, title, or date_created', async () => {
      mockFetch([{
        status: 200,
        body: { docs: [{ id: 'd3' }] },
      }]);
      const result = await callTool('listDocs', { workspaceId: 'w1' });
      assert.ok(result.includes('Untitled'));
      assert.ok(result.includes('unknown'));
    });

    it('surfaces the pagination cursor when more pages exist', async () => {
      mockFetch([{
        status: 200,
        body: { docs: [{ id: 'd1', name: 'A' }], next_cursor: 'cur-2' },
      }]);
      const result = await callTool('listDocs', { workspaceId: 'w1' });
      assert.ok(result.includes('More docs available. Use cursor: "cur-2"'), result);
    });

    it('forwards limit and cursor upstream', async () => {
      const { calls } = mockFetch([{ status: 200, body: { docs: [{ id: 'd1', name: 'A' }] } }]);
      await callTool('listDocs', { workspaceId: 'w1', limit: 25, cursor: 'abc' });
      assert.ok(calls[0].url.includes('limit=25'), calls[0].url);
      assert.ok(calls[0].url.includes('cursor=abc'), calls[0].url);
    });

    it('emits no cursor line on the last page', async () => {
      mockFetch([{ status: 200, body: { docs: [{ id: 'd1', name: 'A' }] } }]);
      const result = await callTool('listDocs', { workspaceId: 'w1' });
      assert.ok(!result.includes('More docs available'));
    });
  });

  describe('searchDocs', () => {
    it('returns matching docs filtered by name', async () => {
      mockFetch([{
        status: 200,
        body: { data: [{ id: 'd1', name: 'API Spec' }, { id: 'd2', name: 'Other Doc' }] },
      }]);
      const result = await callTool('searchDocs', { workspaceId: 'w1', query: 'API' });
      assert.ok(result.includes('API Spec'));
      assert.ok(!result.includes('Other Doc'));
    });

    it('returns message when no match', async () => {
      mockFetch([{ status: 200, body: { data: [] } }]);
      const result = await callTool('searchDocs', { workspaceId: 'w1', query: 'xyz' });
      assert.ok(result.includes('No docs found matching'));
      assert.ok(result.includes('xyz'));
    });

    // === Regressions for ClickUp ticket 86cb5r680 ===

    it('matches a multi-word query across punctuation', async () => {
      // The reported failure: this returned "No docs found" for a doc named
      // "[AWESOME] Sync - 08/15/2026" because "] " breaks the substring.
      mockFetch([{
        status: 200,
        body: { docs: [{ id: '2kyq568v-29615', name: '[AWESOME] Sync - 08/15/2026' }] },
      }]);
      const result = await callTool('searchDocs', { workspaceId: 'w1', query: 'AWESOME Sync' });
      assert.ok(result.includes('2kyq568v-29615'), result);
    });

    it('finds a doc that only appears on a later page', async () => {
      mockFetch([
        { status: 200, body: { docs: [{ id: 'd1', name: 'Onboarding' }], next_cursor: 'c2' } },
        { status: 200, body: { docs: [{ id: 'd2', name: 'Sync notes' }] } },
      ]);
      const result = await callTool('searchDocs', { workspaceId: 'w1', query: 'Sync' });
      assert.ok(result.includes('d2'), result);
    });

    it('always reports the scan extent, so an empty result is not read as absent', async () => {
      mockFetch([{ status: 200, body: { docs: [{ id: 'd1', name: 'Unrelated' }] } }]);
      const result = await callTool('searchDocs', { workspaceId: 'w1', query: 'nope' });
      assert.ok(result.includes('No docs found matching'));
      assert.ok(/Scanned 1 doc\(s\) across 1 page\(s\)/.test(result), result);
    });

    it('flags an incomplete scan when the page cap is hit', async () => {
      mockFetch([{ status: 200, body: { docs: [{ id: 'x', name: 'x' }], next_cursor: 'more' } }]);
      const result = await callTool('searchDocs', { workspaceId: 'w1', query: 'nope' });
      assert.ok(result.includes('⚠'), result);
      assert.ok(/scan cap/i.test(result), result);
    });

    it('sorts results newest first', async () => {
      mockFetch([{
        status: 200,
        body: { docs: [
          { id: 'older', name: 'Sync A', date_created: '1000' },
          { id: 'newer', name: 'Sync B', date_created: '9000' },
        ] },
      }]);
      const result = await callTool('searchDocs', { workspaceId: 'w1', query: 'Sync' });
      assert.ok(result.indexOf('newer') < result.indexOf('older'), result);
    });

    it('omits parent_type from the request when EVERYTHING is passed', async () => {
      const { calls } = mockFetch([{ status: 200, body: { docs: [{ id: 'd1', name: 'Sync' }] } }]);
      const result = await callTool('searchDocs', { workspaceId: 'w1', query: 'Sync', parentType: 'EVERYTHING' });
      assert.ok(!calls[0].url.includes('parent_type'), calls[0].url);
      assert.ok(result.includes('d1'));
    });

    it('rejects SPACE/FOLDER/LIST without a parentId', async () => {
      const tool = toolMap.get('searchDocs')!;
      const parsed = tool.parameters.safeParse({ workspaceId: 'w1', parentType: 'SPACE' });
      assert.equal(parsed.success, false);
    });
  });

  describe('startTimeEntry', () => {
    it('starts time entry and returns entry ID', async () => {
      mockFetch([{ status: 200, body: { data: { id: 'te1' } } }]);
      const result = await callTool('startTimeEntry', {
        workspaceId: 'w1',
        taskId: 't1',
        description: 'Working on bug',
        billable: true,
      });
      assert.ok(result.includes('te1'));
      assert.ok(result.includes('t1'));
    });

    it('handles response without data.id', async () => {
      mockFetch([{ status: 200, body: { data: {} } }]);
      const result = await callTool('startTimeEntry', { workspaceId: 'w1', taskId: 't1' });
      assert.ok(result.includes('started'));
    });
  });

  describe('stopTimeEntry', () => {
    it('stops time entry and returns entry ID', async () => {
      mockFetch([{ status: 200, body: { data: { id: 'te2' } } }]);
      const result = await callTool('stopTimeEntry', { workspaceId: 'w1' });
      assert.ok(result.includes('te2'));
      assert.ok(result.includes('stopped'));
    });

    it('handles response without data.id', async () => {
      mockFetch([{ status: 200, body: { data: {} } }]);
      const result = await callTool('stopTimeEntry', { workspaceId: 'w1' });
      assert.ok(result.includes('stopped'));
    });
  });

  describe('getTimeEntries', () => {
    it('returns formatted time entries', async () => {
      mockFetch([{
        status: 200,
        body: {
          data: [
            {
              id: 'te1', description: 'Bug fix work', duration: '3600000',
              task: { name: 'Fix bug' }, user: { username: 'alice' },
            },
          ],
        },
      }]);
      const result = await callTool('getTimeEntries', {
        workspaceId: 'w1',
        startDate: '2025-01-01T00:00:00Z',
        endDate: '2025-12-31T00:00:00Z',
        assignee: 'user1',
      });
      assert.ok(result.includes('Bug fix work'));
      assert.ok(result.includes('60 min'));
      assert.ok(result.includes('Fix bug'));
      assert.ok(result.includes('alice'));
    });

    it('shows running for entry without duration', async () => {
      mockFetch([{
        status: 200,
        body: {
          data: [{ id: 'te2', task_id: 't1', user: {} }],
        },
      }]);
      const result = await callTool('getTimeEntries', { workspaceId: 'w1' });
      assert.ok(result.includes('running'));
      assert.ok(result.includes('No description'));
    });

    it('returns message when no entries', async () => {
      mockFetch([{ status: 200, body: { data: [] } }]);
      const result = await callTool('getTimeEntries', { workspaceId: 'w1' });
      assert.equal(result, 'No time entries found.');
    });
  });

  // === formatTask coverage ===

  describe('formatTask (via getTask)', () => {
    it('handles task with minimal fields', async () => {
      mockFetch([{
        status: 200,
        body: { id: 't1', name: 'Minimal', status: { status: 'open' } },
      }]);
      const result = await callTool('getTask', { taskId: 't1' });
      assert.ok(result.includes('Task: Minimal'));
      assert.ok(result.includes('ID: t1'));
      assert.ok(result.includes('Status: open'));
      // Should NOT include optional fields
      assert.ok(!result.includes('Priority'));
      assert.ok(!result.includes('Assignees'));
      assert.ok(!result.includes('Due'));
      assert.ok(!result.includes('Description'));
      assert.ok(!result.includes('URL'));
      assert.ok(!result.includes('List'));
      assert.ok(!result.includes('Tags'));
    });

    it('handles task with unknown status', async () => {
      mockFetch([{
        status: 200,
        body: { id: 't1', name: 'NoStatus' },
      }]);
      const result = await callTool('getTask', { taskId: 't1' });
      assert.ok(result.includes('Status: unknown'));
    });

    it('returns the full, untruncated description', async () => {
      const longDesc = 'x'.repeat(300);
      mockFetch([{
        status: 200,
        body: { id: 't1', name: 'Verbose', status: { status: 'open' }, description: longDesc },
      }]);
      const result = await callTool('getTask', { taskId: 't1' });
      // getTask is the single-record tool: it must return everything so
      // template/summarization workflows read the whole ticket, not a fragment.
      assert.ok(result.includes(`Description: ${longDesc}`));
      assert.ok(!result.includes('truncated'));
      assert.ok(!result.includes('…'));
    });

    it('does not add ellipsis for short descriptions', async () => {
      mockFetch([{
        status: 200,
        body: { id: 't1', name: 'Short', status: { status: 'open' }, description: 'Brief' },
      }]);
      const result = await callTool('getTask', { taskId: 't1' });
      assert.ok(result.includes('Description: Brief'));
      assert.ok(!result.includes('...'));
    });

    it('handles priority as string (non-object)', async () => {
      mockFetch([{
        status: 200,
        body: { id: 't1', name: 'PrioStr', status: { status: 'open' }, priority: 'high' },
      }]);
      const result = await callTool('getTask', { taskId: 't1' });
      assert.ok(result.includes('Priority: high'));
    });

    it('handles assignees with email fallback', async () => {
      mockFetch([{
        status: 200,
        body: {
          id: 't1', name: 'Assigned', status: { status: 'open' },
          assignees: [{ email: 'no-username@x.com' }],
        },
      }]);
      const result = await callTool('getTask', { taskId: 't1' });
      assert.ok(result.includes('no-username@x.com'));
    });
  });

  // === createDoc ===

  describe('createDoc', () => {
    it('should create a doc without content (no extra API calls)', async () => {
      mockFetch([{ status: 200, body: { id: 'doc123', name: 'My Doc' } }]);
      const result = await callTool('createDoc', { workspaceId: 'w1', name: 'My Doc' });
      assert.ok(result.includes('doc123'));
      assert.ok(result.includes('My Doc'));
    });

    it('should pass parent when provided', async () => {
      const { calls } = mockFetch([{ status: 200, body: { id: 'doc456', name: 'Nested' } }]);
      await callTool('createDoc', { workspaceId: 'w1', name: 'Nested', parentId: 's1', parentType: 4 });
      const body = JSON.parse(calls[0].body!);
      assert.deepEqual(body.parent, { id: 's1', type: 4 });
    });

    it('should write content to auto-created page via editPage', async () => {
      const { calls } = mockFetch([
        { status: 200, body: { id: 'doc-new', name: 'Content Doc' } },
        // getDocPages returns auto-created page
        { status: 200, body: { pages: [{ id: 'page-auto', name: 'Untitled Page' }] } },
        // editPage call
        { status: 200, body: {} },
      ]);
      const result = await callTool('createDoc', {
        workspaceId: 'w1', name: 'Content Doc', content: '# Hello World',
      });
      assert.ok(result.includes('doc-new'));
      // Verify editPage was called with the content
      assert.equal(calls.length, 3);
      const editBody = JSON.parse(calls[2].body!);
      assert.equal(editBody.content, '# Hello World');
      assert.equal(editBody.content_format, 'text/md');
      assert.equal(editBody.content_edit_mode, 'replace');
    });

    it('should create a page if no auto-created page exists', async () => {
      const { calls } = mockFetch([
        { status: 200, body: { id: 'doc-empty', name: 'Empty Doc' } },
        // getDocPages returns no pages
        { status: 200, body: { pages: [] } },
        // createPage call
        { status: 201, body: { id: 'page-new' } },
      ]);
      const result = await callTool('createDoc', {
        workspaceId: 'w1', name: 'Empty Doc', content: 'Some content',
      });
      assert.ok(result.includes('doc-empty'));
      assert.equal(calls.length, 3);
      const createBody = JSON.parse(calls[2].body!);
      assert.equal(createBody.content, 'Some content');
    });

    it('should report partial success if content write fails', async () => {
      mockFetch([
        { status: 200, body: { id: 'doc-partial', name: 'Partial Doc' } },
        // getDocPages fails
        { status: 500, body: { error: 'Internal error' } },
      ]);
      const result = await callTool('createDoc', {
        workspaceId: 'w1', name: 'Partial Doc', content: 'Will fail',
      });
      assert.ok(result.includes('doc-partial'));
      assert.ok(result.includes('Content could not be written'));
    });
  });

  // === getDoc ===

  describe('getDoc', () => {
    it('should return doc metadata and page content', async () => {
      mockFetch([
        { status: 200, body: { id: 'doc1', name: 'Test Doc', date_created: '1700000000000' } },
        { status: 200, body: { pages: [] } },
      ]);
      const result = await callTool('getDoc', { workspaceId: 'w1', docId: 'doc1' });
      assert.ok(result.includes('Test Doc'));
      assert.ok(result.includes('doc1'));
    });

    it('should fetch individual page content', async () => {
      mockFetch([
        { status: 200, body: { id: 'doc1', name: 'Doc' } },
        { status: 200, body: { pages: [{ id: 'p1', name: 'Page 1' }] } },
        // getPage call for p1
        { status: 200, body: { id: 'p1', name: 'Page 1', content: 'Page content here' } },
      ]);
      const result = await callTool('getDoc', { workspaceId: 'w1', docId: 'doc1' });
      assert.ok(result.includes('Page 1'));
      assert.ok(result.includes('Page content here'));
    });
  });

  // === getPage ===

  describe('getPage', () => {
    it('returns page with content', async () => {
      mockFetch([{
        status: 200,
        body: { id: 'p1', name: 'My Page', sub_title: 'Subtitle', content: '# Hello\nWorld' },
      }]);
      const result = await callTool('getPage', { workspaceId: 'w1', docId: 'd1', pageId: 'p1' });
      assert.ok(result.includes('My Page'));
      assert.ok(result.includes('Subtitle'));
      assert.ok(result.includes('# Hello'));
      assert.ok(result.includes('World'));
    });

    it('shows empty for page without content', async () => {
      mockFetch([{
        status: 200,
        body: { id: 'p2', name: 'Empty Page' },
      }]);
      const result = await callTool('getPage', { workspaceId: 'w1', docId: 'd1', pageId: 'p2' });
      assert.ok(result.includes('Empty Page'));
      assert.ok(result.includes('(empty)'));
    });
  });

  // === createPage ===

  describe('createPage', () => {
    it('creates a page with name and content', async () => {
      mockFetch([{
        status: 201,
        body: { id: 'p-new', name: 'New Page' },
      }]);
      const result = await callTool('createPage', {
        workspaceId: 'w1',
        docId: 'd1',
        name: 'New Page',
        content: '# Draft',
      });
      assert.ok(result.includes('Page created'));
      assert.ok(result.includes('New Page'));
      assert.ok(result.includes('p-new'));
    });

    it('creates a page without optional fields', async () => {
      mockFetch([{
        status: 201,
        body: { id: 'p-bare' },
      }]);
      const result = await callTool('createPage', { workspaceId: 'w1', docId: 'd1' });
      assert.ok(result.includes('Page created'));
      assert.ok(result.includes('p-bare'));
    });
  });

  // === editPage ===

  describe('editPage', () => {
    it('replaces page content by default', async () => {
      mockFetch([{
        status: 200,
        body: {},
      }]);
      const result = await callTool('editPage', {
        workspaceId: 'w1',
        docId: 'd1',
        pageId: 'p1',
        content: '# Updated',
      });
      assert.ok(result.includes('p1'));
      assert.ok(result.includes('replace'));
    });

    it('appends content when editMode is append', async () => {
      mockFetch([{
        status: 200,
        body: {},
      }]);
      const result = await callTool('editPage', {
        workspaceId: 'w1',
        docId: 'd1',
        pageId: 'p1',
        content: 'More text',
        editMode: 'append',
      });
      assert.ok(result.includes('append'));
    });

    it('renames page without changing content', async () => {
      mockFetch([{
        status: 200,
        body: {},
      }]);
      const result = await callTool('editPage', {
        workspaceId: 'w1',
        docId: 'd1',
        pageId: 'p1',
        name: 'New Name',
      });
      assert.ok(result.includes('updated'));
    });
  });

  // === listWorkspaceMembers ===

  describe('listWorkspaceMembers', () => {
    it('should list members of a workspace', async () => {
      mockFetch([{
        status: 200,
        body: {
          teams: [{
            id: '123',
            name: 'My Team',
            members: [
              { user: { id: 'u1', username: 'alice', email: 'alice@test.com' }, role: 'admin' },
              { user: { id: 'u2', username: 'bob', email: 'bob@test.com' }, role: 'member' },
            ],
          }],
        },
      }]);
      const result = await callTool('listWorkspaceMembers', { workspaceId: '123' });
      assert.ok(result.includes('alice'));
      assert.ok(result.includes('bob'));
      assert.ok(result.includes('u1'));
      assert.ok(result.includes('admin'));
    });

    // The shape ClickUp actually sends (probed live 2026-11-29): role and
    // dates sit on member.user, timestamps are Unix-ms strings, and a pending
    // invite has date_invited but null date_joined / last_active.
    it('reads role, join date and last-active date from member.user', async () => {
      const day = 86_400_000;
      const lastActive = Date.now() - 40 * day - 3_600_000;
      mockFetch([{
        status: 200,
        body: {
          teams: [{
            id: '123',
            members: [
              {
                user: {
                  id: 1, username: 'owner-o', email: 'o@test.com', role: 1, role_key: 'owner',
                  date_joined: '1790935694687', last_active: String(lastActive), date_invited: '1790935000000',
                },
                invited_by: { id: 9, status: 'active' },
              },
              {
                user: {
                  id: 2, username: 'pending-p', email: 'p@test.com', role: 3, role_key: 'member',
                  date_joined: null, last_active: null, date_invited: '1795000000000',
                },
                invited_by: { id: 1, status: 'invited' },
              },
              { user: { id: 3, username: 'guest-g', email: 'g@test.com', role: 4, last_active: String(Date.now()) } },
            ],
          }],
        },
      }]);
      const result = await callTool('listWorkspaceMembers', { workspaceId: '123' });
      const [owner, pending, guest] = result.split('\n\n');

      assert.match(owner, /Role: owner/);
      assert.match(owner, new RegExp(`Joined: ${new Date(1790935694687).toISOString()}`));
      assert.match(owner, new RegExp(`Last active: ${new Date(lastActive).toISOString().replace(/\./g, '\\.')} \\(40 days ago\\)`));

      // A pending invite must never print a blank or look recently active.
      assert.match(pending, new RegExp(`Joined: not yet \\(invitation pending since ${new Date(1795000000000).toISOString()}\\)`));
      assert.match(pending, /Last active: never \(has not joined\)/);

      // No role_key: fall back to the numeric code; no date_joined and no
      // invite: say it was not reported rather than guess.
      assert.match(guest, /Role: guest/);
      assert.match(guest, /Last active: .* \(today\)/);
      assert.match(guest, /Joined: unknown \(not reported by ClickUp\)/);
    });

    it('never defaults a missing role to "member"', async () => {
      mockFetch([{ status: 200, body: { teams: [{ id: '123', members: [{ user: { id: 7, username: 'x' } }] }] } }]);
      const result = await callTool('listWorkspaceMembers', { workspaceId: '123' });
      assert.match(result, /Role: unknown/);
      assert.match(result, /Last active: unknown \(not reported by ClickUp\)/);
    });

    it('should return not found for unknown workspace', async () => {
      mockFetch([{ status: 200, body: { teams: [{ id: '999', name: 'Other', members: [] }] } }]);
      const result = await callTool('listWorkspaceMembers', { workspaceId: '123' });
      assert.ok(result.includes('not found'));
    });
  });

  // === Doc image tools: insertImageIntoPage / uploadClickUpDocImage ===

  describe('doc image tools', () => {
    const prevImageBase = process.env.IMAGE_PUBLIC_BASE_URL;
    const HOSTED_URL = /https:\/\/host\.example\/images\/[0-9a-f]{64}\.webp/;
    let png: Buffer;

    before(async () => {
      png = await sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 1, g: 2, b: 3 } } })
        .png().toBuffer();
    });

    // Routes fetch() by host: the image URL streams a REAL png (so sharp can
    // recompress it); api.clickup.com (editPage) returns an OK JSON body. Records
    // fetched URLs so tests can assert when the image fetch is skipped.
    function mockFetch({ clickUpOk = true }: { clickUpOk?: boolean } = {}) {
      const urls: string[] = [];
      globalThis.fetch = (async (input: any) => {
        const u = String(input);
        urls.push(u);
        if (u.includes('api.clickup.com')) {
          return clickUpOk
            ? { ok: true, status: 200, text: async () => '{}', json: async () => ({}) } as any
            : { ok: false, status: 500, text: async () => 'boom' } as any;
        }
        let sent = false;
        return {
          ok: true,
          status: 200,
          headers: { get: (n: string) => (n.toLowerCase() === 'content-type' ? 'image/png' : null) },
          body: {
            getReader: () => ({
              read: async () => (sent ? { done: true } : ((sent = true), { done: false, value: new Uint8Array(png) })),
              cancel: async () => {},
              releaseLock: () => {},
            }),
            cancel: async () => {},
          },
        } as any;
      }) as any;
      return urls;
    }

    // Fake image_blobs pool: emulates INSERT ... ON CONFLICT (rowCount) + SELECT.
    function fakeImagePool() {
      const rows = new Map<string, number>();
      const calls: string[] = [];
      __setImageBlobPoolForTests({
        query: async (text: string, params: any[] = []) => {
          calls.push(text.trim().split('\n')[0]);
          if (/INSERT INTO image_blobs/.test(text)) {
            const key = params[0];
            if (rows.has(key)) return { rows: [], rowCount: 0 };
            rows.set(key, 1);
            return { rows: [], rowCount: 1 };
          }
          return { rows: [] };
        },
      });
      return calls;
    }

    afterEach(() => {
      __setImageBlobPoolForTests(null);
      if (prevImageBase === undefined) delete process.env.IMAGE_PUBLIC_BASE_URL;
      else process.env.IMAGE_PUBLIC_BASE_URL = prevImageBase;
    });

    it('insertImageIntoPage requires a connected ClickUp session', async () => {
      await assert.rejects(
        () => callTool('insertImageIntoPage', { workspaceId: 'w', docId: 'd', pageId: 'p', imageUrl: 'https://example.com/x.png' }, sessionWith()),
        (err: any) => { assert.ok(err instanceof UserError); assert.match(err.message, /ClickUp not connected/); return true; },
      );
    });

    it('insertImageIntoPage fails fast when IMAGE_PUBLIC_BASE_URL is unset', async () => {
      delete process.env.IMAGE_PUBLIC_BASE_URL;
      await assert.rejects(
        () => callTool('insertImageIntoPage', { workspaceId: 'w', docId: 'd', pageId: 'p', imageUrl: 'https://example.com/x.png' }),
        (err: any) => { assert.match(err.message, /IMAGE_PUBLIC_BASE_URL/); return true; },
      );
    });

    it('insertImageIntoPage surfaces the Postgres requirement when the store has no DB', async () => {
      process.env.IMAGE_PUBLIC_BASE_URL = 'https://host.example';
      __setImageBlobPoolForTests(null); // store() → no pool → throws
      mockFetch();
      await assert.rejects(
        () => callTool('insertImageIntoPage', { workspaceId: 'w', docId: 'd', pageId: 'p', imageUrl: 'https://cdn.example.com/pic.png' }),
        (err: any) => { assert.match(err.message, /requires Postgres/); return true; },
      );
    });

    it('insertImageIntoPage re-hosts (WebP) and embeds the image into the page', async () => {
      process.env.IMAGE_PUBLIC_BASE_URL = 'https://host.example/';
      const calls = fakeImagePool();
      mockFetch();
      const result = await callTool('insertImageIntoPage', {
        workspaceId: 'w', docId: 'd', pageId: 'p', imageUrl: 'https://cdn.example.com/pic.png', altText: 'hello',
      });
      assert.match(result, /Image added to page p \(append\)/);
      assert.match(result, HOSTED_URL);
      assert.equal(calls.filter((q) => /INSERT INTO image_blobs/.test(q)).length, 1);
    });

    it('insertImageIntoPage does NOT delete the blob when the page edit fails', async () => {
      // Content-addressed blobs are shared/deduped, so there is no orphan cleanup.
      process.env.IMAGE_PUBLIC_BASE_URL = 'https://host.example';
      const calls = fakeImagePool();
      mockFetch({ clickUpOk: false });
      await assert.rejects(() => callTool('insertImageIntoPage', {
        workspaceId: 'w', docId: 'd', pageId: 'p', imageUrl: 'https://cdn.example.com/pic.png',
      }));
      assert.equal(calls.filter((q) => /INSERT/.test(q)).length, 1);
      assert.equal(calls.filter((q) => /DELETE/.test(q)).length, 0);
    });

    it('insertImageIntoPage skips re-hosting when imageUrl is already on this server (auto-detect)', async () => {
      process.env.IMAGE_PUBLIC_BASE_URL = 'https://host.example';
      fakeImagePool();
      const urls = mockFetch();
      const hosted = 'https://host.example/images/abc.webp';
      const result = await callTool('insertImageIntoPage', {
        workspaceId: 'w', docId: 'd', pageId: 'p', imageUrl: hosted,
      });
      assert.match(result, new RegExp(`Hosted at: ${hosted.replace(/[.]/g, '\\.')}`));
      // only the ClickUp editPage call was made — no image fetch/re-host
      assert.equal(urls.filter((u) => u.includes('/images/')).length, 0);
      assert.ok(urls.every((u) => u.includes('api.clickup.com')));
    });

    it('insertImageIntoPage re-hosts a look-alike host (prefix, not our origin)', async () => {
      // https://host.example.evil.com starts with the base as a string but is a
      // DIFFERENT origin — it must be fetched and re-hosted, not embedded as-is.
      process.env.IMAGE_PUBLIC_BASE_URL = 'https://host.example';
      fakeImagePool();
      const urls = mockFetch();
      const evil = 'https://host.example.evil.com/x.png';
      const result = await callTool('insertImageIntoPage', {
        workspaceId: 'w', docId: 'd', pageId: 'p', imageUrl: evil,
      });
      // embedded URL is our re-hosted webp, NOT the attacker URL
      assert.match(result, HOSTED_URL);
      assert.doesNotMatch(result, /evil\.com/);
      // the attacker URL was actually fetched (re-hosted)
      assert.equal(urls.filter((u) => u === evil).length, 1);
    });

    it('insertImageIntoPage skips re-hosting when skipRehost=true', async () => {
      process.env.IMAGE_PUBLIC_BASE_URL = 'https://host.example';
      fakeImagePool();
      const urls = mockFetch();
      const external = 'https://cdn.example.com/already-fine.png';
      const result = await callTool('insertImageIntoPage', {
        workspaceId: 'w', docId: 'd', pageId: 'p', imageUrl: external, skipRehost: true,
      });
      assert.match(result, /already-fine\.png/);
      assert.equal(urls.filter((u) => u.includes('cdn.example.com')).length, 0);
    });

    it('uploadClickUpDocImage re-hosts and returns a public webp URL', async () => {
      process.env.IMAGE_PUBLIC_BASE_URL = 'https://host.example';
      fakeImagePool();
      mockFetch();
      const result = await callTool('uploadClickUpDocImage', { imageUrl: 'https://cdn.example.com/pic.png' });
      assert.match(result, /Public URL:/);
      assert.match(result, HOSTED_URL);
    });

    it('uploadClickUpDocImage fails fast when IMAGE_PUBLIC_BASE_URL is unset', async () => {
      delete process.env.IMAGE_PUBLIC_BASE_URL;
      await assert.rejects(
        () => callTool('uploadClickUpDocImage', { imageUrl: 'https://example.com/x.png' }),
        (err: any) => { assert.match(err.message, /IMAGE_PUBLIC_BASE_URL/); return true; },
      );
    });

    // === base64 ingest ===

    // Fake pool that records the inserted content-hash key (params[0]).
    function keyCapturingPool() {
      const keys: string[] = [];
      __setImageBlobPoolForTests({
        query: async (text: string, params: any[] = []) => {
          if (/INSERT INTO image_blobs/.test(text)) { keys.push(params[0]); return { rows: [], rowCount: 1 }; }
          return { rows: [] };
        },
      });
      return keys;
    }

    it('base64 round-trip produces the SAME key as the identical bytes via URL', async () => {
      process.env.IMAGE_PUBLIC_BASE_URL = 'https://host.example';
      const keys = keyCapturingPool();
      mockFetch(); // the URL path streams the same `png` bytes
      await callTool('uploadClickUpDocImage', { imageUrl: 'https://cdn.example.com/pic.png' });
      await callTool('uploadClickUpDocImage', { imageBase64: png.toString('base64') });
      assert.equal(keys.length, 2);
      assert.equal(keys[0], keys[1]);
    });

    it('accepts a data-URL prefixed base64 payload', async () => {
      process.env.IMAGE_PUBLIC_BASE_URL = 'https://host.example';
      fakeImagePool();
      const result = await callTool('uploadClickUpDocImage', {
        imageBase64: `data:image/png;base64,${png.toString('base64')}`,
      });
      assert.match(result, HOSTED_URL);
    });

    it('accepts whitespace/newline-padded base64', async () => {
      process.env.IMAGE_PUBLIC_BASE_URL = 'https://host.example';
      fakeImagePool();
      mockFetch(); // insertImageIntoPage still calls editPage (api.clickup.com)
      const padded = png.toString('base64').replace(/(.{8})/g, '$1\n  ');
      const result = await callTool('insertImageIntoPage', {
        workspaceId: 'w', docId: 'd', pageId: 'p', imageBase64: padded,
      });
      assert.match(result, /Image added to page p/);
      assert.match(result, HOSTED_URL);
    });

    it('rejects a non-base64 string without echoing it (small error)', async () => {
      process.env.IMAGE_PUBLIC_BASE_URL = 'https://host.example';
      fakeImagePool();
      const bad = '@@@not base64@@@ ###';
      await assert.rejects(
        () => callTool('uploadClickUpDocImage', { imageBase64: bad }),
        (err: any) => {
          assert.match(err.message, /not valid base64/);
          assert.ok(err.message.length < 1024);
          assert.ok(!err.message.includes(bad));
          return true;
        },
      );
    });

    it('rejects when BOTH imageUrl and imageBase64 are provided', async () => {
      process.env.IMAGE_PUBLIC_BASE_URL = 'https://host.example';
      await assert.rejects(
        () => callTool('uploadClickUpDocImage', { imageUrl: 'https://x/y.png', imageBase64: png.toString('base64') }),
        (err: any) => { assert.match(err.message, /only one of imageUrl or imageBase64/); return true; },
      );
    });

    it('rejects when NEITHER imageUrl nor imageBase64 is provided', async () => {
      process.env.IMAGE_PUBLIC_BASE_URL = 'https://host.example';
      await assert.rejects(
        () => callTool('insertImageIntoPage', { workspaceId: 'w', docId: 'd', pageId: 'p' }),
        (err: any) => { assert.match(err.message, /exactly one of imageUrl or imageBase64/); return true; },
      );
    });

    it('rejects an oversized base64 string BEFORE decoding, with a small error and no store', async () => {
      process.env.IMAGE_PUBLIC_BASE_URL = 'https://host.example';
      const calls = fakeImagePool();
      const huge = 'A'.repeat(2 * 1024 * 1024 + 4); // > 2MB, valid chars, len % 4 === 0
      await assert.rejects(
        () => callTool('uploadClickUpDocImage', { imageBase64: huge }),
        (err: any) => {
          assert.match(err.message, /too large/);
          assert.ok(err.message.length < 1024);
          assert.ok(!err.message.includes(huge));
          return true;
        },
      );
      assert.equal(calls.filter((q) => /INSERT/.test(q)).length, 0);
    });
  });
});

describe('subscribeToTaskEvents tool (shares performSubscribeToTaskEvents with REST)', () => {
  const tool = () => toolMap.get('subscribeToTaskEvents')!;

  it('refuses a session with no user', async () => {
    await assert.rejects(tool().execute({ workspaceId: 'W1' }, { session: { clickUpAccessToken: 't' } }), /logged-in user context/);
  });

  it('turns a missing BASE_URL into a UserError naming it', async () => {
    const saved = process.env.BASE_URL;
    delete process.env.BASE_URL;
    try {
      await assert.rejects(
        tool().execute({ workspaceId: 'W1' }, { session: { userId: 5, clickUpAccessToken: 't' } }),
        (err: any) => err.name === 'UserError' && /BASE_URL/.test(err.message),
      );
    } finally {
      if (saved !== undefined) process.env.BASE_URL = saved;
    }
  });
});

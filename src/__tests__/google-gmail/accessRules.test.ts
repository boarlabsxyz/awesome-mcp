// src/__tests__/google-gmail/accessRules.test.ts
// Gmail access rules: the pure matchers, then every MCP tool and the REST
// routes driven against a fake Gmail with rules stored on a real (file-store)
// connection, so the rules are read exactly as in production.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it, before, beforeEach, mock } from 'node:test';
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

const toolMap = new Map<string, { execute: (...a: any[]) => any; annotations?: any }>();
const FastMCPModule = await import('fastmcp');
const origAddTool = FastMCPModule.FastMCP.prototype.addTool;
FastMCPModule.FastMCP.prototype.addTool = function (tool: any) {
  toolMap.set(tool.name, tool);
  return origAddTool.call(this, tool);
};
await import('../../google-gmail/server.js');
FastMCPModule.FastMCP.prototype.addTool = origAddTool;

const { AccessRuleDenied } = await import('../../accessRules/core.js');
const {
  GMAIL_TOOL_CLASS, GMAIL_REST_CLASS, senderAddresses, isHiddenSender, matchLabelEntries, messageHiddenBy,
  clearGmailLabelCache,
} = await import('../../google-gmail/accessRules.js');
const { GMAIL_WRITE_ROUTES } = await import('../../google-gmail/restRoutes.js');
const { createWebOnlyApp } = await import('../../website/webServer.js');
const { createOrUpdateUser, getUserByGoogleId } = await import('../../userStore.js');
const { createMcpInstance, patchMcpInstanceProviderTokens, getMcpConnectionByInstanceId } = await import('../../mcpConnectionStore.js');
const { createUserSessionFromConnection } = await import('../../userSession.js');

const log = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };

// ---------------------------------------------------------------------------
// A fake mailbox
// ---------------------------------------------------------------------------

const LABELS = [
  { id: 'INBOX', name: 'INBOX', type: 'system' },
  { id: 'Label_acme', name: 'Clients/Acme', type: 'user' },
  { id: 'Label_other', name: 'Other', type: 'user' },
];

const MESSAGES: Record<string, { labelIds: string[]; from: string }> = {
  m1: { labelIds: ['INBOX', 'Label_acme'], from: 'Alice <alice@client.com>' },
  m2: { labelIds: ['INBOX'], from: 'bob@other.com' }, // no allowed label
  m3: { labelIds: ['Label_acme'], from: '"Payroll" <Payroll@Company.com>' }, // hidden sender
  m4: { labelIds: ['Label_acme'], from: 'x@mail.lawfirm.com' }, // hidden domain, via a subdomain
};

function notFound(): Error {
  return Object.assign(new Error('Not Found'), { code: 404 });
}

function fakeGmail() {
  const message = (id: string) => {
    const m = MESSAGES[id];
    if (!m) throw notFound();
    return {
      id, threadId: `t-${id}`, labelIds: m.labelIds, snippet: `snippet ${id}`,
      payload: { headers: [{ name: 'From', value: m.from }, { name: 'Subject', value: `Subject ${id}` }] },
    };
  };
  return {
    users: {
      messages: {
        list: mock.fn(async (_p: any) => ({ data: { messages: Object.keys(MESSAGES).map(id => ({ id, threadId: `t-${id}` })) } })),
        get: mock.fn(async (p: any) => ({ data: message(p.id) })),
        send: mock.fn(async () => ({ data: { id: 'sent1', threadId: 'ts' } })),
        modify: mock.fn(async (p: any) => ({ data: { id: p.id, labelIds: ['INBOX'] } })),
        trash: mock.fn(async () => ({})),
        batchModify: mock.fn(async () => ({})),
        attachments: { get: mock.fn(async () => ({ data: { size: 3, data: 'YWJj' } })) },
      },
      drafts: { create: mock.fn(async () => ({ data: { id: 'd1', message: { id: 'dm1', threadId: 't-m1' } } })) },
      labels: {
        list: mock.fn(async () => ({ data: { labels: LABELS } })),
        get: mock.fn(async (p: any) => ({ data: { ...LABELS.find(l => l.id === p.id), messagesTotal: 1, messagesUnread: 0 } })),
        create: mock.fn(async () => ({ data: { id: 'Label_new', name: 'New', type: 'user' } })),
        patch: mock.fn(async (p: any) => ({ data: { id: p.id, name: 'Renamed' } })),
        delete: mock.fn(async () => ({})),
      },
      settings: {
        filters: {
          list: mock.fn(async () => ({ data: { filter: [] } })),
          get: mock.fn(async () => ({ data: { id: 'f1' } })),
          create: mock.fn(async () => ({ data: { id: 'f2' } })),
          delete: mock.fn(async () => ({})),
        },
      },
    },
  };
}

type FakeGmail = ReturnType<typeof fakeGmail>;

/** Every Gmail method that changes something. */
function writeCalls(g: FakeGmail): number {
  const m = g.users;
  return [m.messages.send, m.messages.modify, m.messages.trash, m.messages.batchModify, m.drafts.create,
    m.labels.create, m.labels.patch, m.labels.delete, m.settings.filters.create, m.settings.filters.delete]
    .reduce((n, fn) => n + fn.mock.callCount(), 0);
}

const isDenied = (reason?: string) => (err: unknown) =>
  err instanceof AccessRuleDenied && (reason === undefined || (err as any).reason === reason);

// ---------------------------------------------------------------------------
// A stored connection whose rules each test sets
// ---------------------------------------------------------------------------

const USER_ID = 9311;
const googleTokens = { access_token: 'a', refresh_token: 'r', scope: 'email', token_type: 'Bearer', expiry_date: Date.now() + 3_600_000 };
let instanceId = '';

async function setRules(rules: Record<string, unknown> | undefined): Promise<void> {
  await patchMcpInstanceProviderTokens(instanceId, { accessRules: rules });
  clearGmailLabelCache();
}

let gmail: FakeGmail;
const session = () => ({ instanceId, email: 'me@example.com', googleGmail: gmail });
const run = (tool: string, args: Record<string, unknown> = {}) =>
  toolMap.get(tool)!.execute(args, { log, session: session() });

before(async () => {
  instanceId = (await createMcpInstance(USER_ID, 'google-gmail', 'Work mail', googleTokens as any, 'me@example.com')).instanceId;
});
beforeEach(() => { gmail = fakeGmail(); });

const RULES = { allowedLabels: ['clients/acme'], hiddenSenders: ['payroll@company.com', '@lawfirm.com'], readOnly: false };

// ---------------------------------------------------------------------------

describe('gmail rules: pure matching', () => {
  it('reads every address in a From header, display name included', () => {
    assert.deepEqual(senderAddresses('"payroll@company.com" <x@y.com>'), ['payroll@company.com', 'x@y.com']);
    assert.deepEqual(senderAddresses('Bob <Bob@Example.COM>'), ['bob@example.com']);
    assert.deepEqual(senderAddresses(undefined), []);
  });

  it('matches exact addresses and @domains, subdomains included', () => {
    const hidden = ['payroll@company.com', '@lawfirm.com'];
    assert.equal(isHiddenSender(hidden, 'Payroll <payroll@company.com>'), true);
    assert.equal(isHiddenSender(hidden, 'someone@lawfirm.com'), true);
    assert.equal(isHiddenSender(hidden, 'someone@mail.lawfirm.com'), true);
    assert.equal(isHiddenSender(hidden, 'someone@notlawfirm.com'), false);
    assert.equal(isHiddenSender(hidden, 'other@company.com'), false);
  });

  it('resolves label entries by name or id, case-insensitively, and reports misses', () => {
    const r = matchLabelEntries(['clients/ACME', 'inbox', 'Nope'], LABELS);
    assert.deepEqual([...r.ids].sort(), ['INBOX', 'Label_acme']);
    assert.deepEqual(r.unmatched, ['Nope']);
  });

  it('counts a message fetched without headers as hidden when senders are hidden', () => {
    const view = { allowedLabelIds: null, hiddenSenders: ['a@b.com'] };
    assert.equal(messageHiddenBy(view, { id: 'x', labelIds: ['INBOX'] }), 'sender');
    assert.equal(messageHiddenBy(view, { id: 'x', payload: { headers: [] } }), null);
  });
});

describe('gmail rules: every tool and REST endpoint is classified', () => {
  it('classifies every registered MCP tool, and nothing that is not registered', () => {
    const registered = [...toolMap.keys()].sort();
    assert.deepEqual(registered.filter(t => !(t in GMAIL_TOOL_CLASS)), [], 'unclassified tools');
    assert.deepEqual(Object.keys(GMAIL_TOOL_CLASS).filter(t => !toolMap.has(t)), [], 'classified but not registered');
  });

  it('agrees with each tool\'s readOnlyHint', () => {
    for (const [name, cls] of Object.entries(GMAIL_TOOL_CLASS)) {
      if (cls === 'exempt') continue;
      assert.equal(toolMap.get(name)!.annotations?.readOnlyHint, cls === 'read', name);
    }
  });

  it('classifies every Gmail route webServer.ts registers', () => {
    const src = readFileSync(new URL('../../website/webServer.ts', import.meta.url), 'utf8');
    const routes = [...src.matchAll(/app\.(get|post|patch|delete)\('([^']+)',\s*requireGmailApiKey/g)]
      .map(m => `${m[1].toUpperCase()} ${m[2]}`);
    for (const r of GMAIL_WRITE_ROUTES) routes.push(`POST ${r.path}`);
    assert.ok(src.includes('for (const route of GMAIL_WRITE_ROUTES)'), 'the write table is registered from a loop');
    assert.deepEqual(routes.filter(r => !(r in GMAIL_REST_CLASS)), [], 'unclassified REST routes');
    assert.deepEqual(Object.keys(GMAIL_REST_CLASS).filter(r => !routes.includes(r)).sort(), [], 'classified but not registered');
    for (const r of GMAIL_WRITE_ROUTES) assert.equal(GMAIL_TOOL_CLASS[r.tool], 'write', r.tool);
  });
});

describe('gmail rules: MCP tools under allowed labels + hidden senders', () => {
  before(() => setRules(RULES));

  it('search keeps only visible messages, says how many were hidden, and narrows to the one allowed label', async () => {
    const out: string = await run('searchEmails', { query: 'anything', maxResults: 10 });
    assert.match(out, /Found 1 email/);
    assert.match(out, /ID: m1/);
    assert.doesNotMatch(out, /m2|m3|m4/);
    assert.match(out, /3 results hidden by this connection's access rules/);
    assert.match(out, /Searched only inside the one label/);
    assert.deepEqual(gmail.users.messages.list.mock.calls[0].arguments[0].labelIds, ['Label_acme']);
  });

  it('reads a visible message', async () => {
    const out: string = await run('readEmail', { messageId: 'm1', format: 'full' });
    assert.match(out, /Message ID:\*\* m1/);
  });

  it('refuses a message outside the allowed labels, and one from a hidden sender or domain, before fetching its body', async () => {
    for (const id of ['m2', 'm3', 'm4']) {
      await assert.rejects(run('readEmail', { messageId: id, format: 'full' }), isDenied('hidden'), id);
    }
    const formats = gmail.users.messages.get.mock.calls.map(c => c.arguments[0].format);
    assert.ok(!formats.includes('full'), 'no hidden body was fetched');
  });

  it('refuses an attachment of a hidden message', async () => {
    await assert.rejects(run('getAttachment', { messageId: 'm3', attachmentId: 'a1' }), isDenied('hidden'));
    assert.equal(gmail.users.messages.attachments.get.mock.callCount(), 0);
    await run('getAttachment', { messageId: 'm1', attachmentId: 'a1' });
    assert.equal(gmail.users.messages.attachments.get.mock.callCount(), 1);
  });

  it('lists only the allowed labels, with the hidden count', async () => {
    const out: string = await run('listLabels');
    assert.match(out, /Clients\/Acme/);
    assert.doesNotMatch(out, /\*\*Other\*\*|\*\*INBOX\*\*/);
    assert.match(out, /2 results hidden/);
  });

  it('refuses writes on hidden messages and allows them on visible ones', async () => {
    await assert.rejects(run('modifyEmail', { messageId: 'm2', addLabelIds: ['STARRED'] }), isDenied('hidden'));
    await assert.rejects(run('deleteEmail', { messageId: 'm3' }), isDenied('hidden'));
    await assert.rejects(run('batchDeleteEmails', { messageIds: ['m1', 'm4'] }), isDenied('hidden'));
    await assert.rejects(run('batchModifyEmails', { messageIds: ['m1', 'm2'], addLabelIds: ['STARRED'] }), isDenied('hidden'));
    await assert.rejects(run('draftEmail', { body: 'hi', replyToMessageId: 'm3' }), isDenied('hidden'));
    assert.equal(writeCalls(gmail), 0, 'nothing was written');

    await run('modifyEmail', { messageId: 'm1', addLabelIds: ['STARRED'] });
    await run('deleteEmail', { messageId: 'm1' });
    assert.equal(gmail.users.messages.modify.mock.callCount(), 1);
    assert.equal(gmail.users.messages.trash.mock.callCount(), 1);
  });

  it('refuses changing a label outside the allowlist, and returning one by name', async () => {
    await assert.rejects(run('updateLabel', { labelId: 'Label_other', name: 'x' }), isDenied('not-allowed'));
    await assert.rejects(run('deleteLabel', { labelId: 'Label_other' }), isDenied('not-allowed'));
    await assert.rejects(run('getOrCreateLabel', { name: 'other' }), isDenied('hidden'));
    assert.equal(writeCalls(gmail), 0);
    await run('updateLabel', { labelId: 'Label_acme', name: 'Clients/Acme' });
    assert.equal(gmail.users.labels.patch.mock.callCount(), 1);
  });

  it('refuses filter writes, which act on mail the rules hide', async () => {
    await assert.rejects(run('createFilter', { from: 'a@b.com', star: true }), isDenied('not-allowed'));
    await assert.rejects(run('deleteFilter', { filterId: 'f1' }), isDenied('not-allowed'));
    assert.equal(writeCalls(gmail), 0);
  });

  it('still sends mail: sending reads nothing the rules hide', async () => {
    await run('sendEmail', { to: 'x@y.com', subject: 's', body: 'b' });
    assert.equal(gmail.users.messages.send.mock.callCount(), 1);
  });
});

describe('gmail rules: an allowed label that matches nothing', () => {
  before(() => setRules({ allowedLabels: ['Clients/Nope'] }));

  it('refuses rather than guess, naming the entry', async () => {
    await assert.rejects(run('searchEmails', { query: 'x' }), (err: any) =>
      isDenied('not-allowed')(err) && /"Clients\/Nope"/.test(err.message));
    assert.equal(gmail.users.messages.list.mock.callCount(), 0);
  });
});

describe('gmail rules: read-only', () => {
  before(() => setRules({ readOnly: true }));

  const SAMPLE_ARGS: Record<string, Record<string, unknown>> = {
    sendEmail: { to: 'x@y.com', subject: 's', body: 'b' },
    draftEmail: { to: 'x@y.com', subject: 's', body: 'b' },
    modifyEmail: { messageId: 'm1', addLabelIds: ['STARRED'] },
    deleteEmail: { messageId: 'm1' },
    batchModifyEmails: { messageIds: ['m1'], addLabelIds: ['STARRED'] },
    batchDeleteEmails: { messageIds: ['m1'] },
    createLabel: { name: 'n' },
    updateLabel: { labelId: 'Label_acme', name: 'n' },
    deleteLabel: { labelId: 'Label_acme' },
    getOrCreateLabel: { name: 'n' },
    createFilter: { from: 'a@b.com', star: true },
    deleteFilter: { filterId: 'f1' },
  };

  it('refuses every write tool before any Gmail call', async () => {
    const writes = Object.entries(GMAIL_TOOL_CLASS).filter(([, c]) => c === 'write').map(([t]) => t);
    assert.deepEqual(writes.sort(), Object.keys(SAMPLE_ARGS).sort(), 'every write tool has a sample');
    for (const tool of writes) {
      await assert.rejects(run(tool, SAMPLE_ARGS[tool]), isDenied('read-only'), tool);
    }
    assert.equal(writeCalls(gmail), 0);
    assert.equal(gmail.users.messages.get.mock.callCount(), 0);
    assert.equal(gmail.users.labels.list.mock.callCount(), 0);
  });

  it('still reads', async () => {
    const out: string = await run('readEmail', { messageId: 'm2', format: 'full' });
    assert.match(out, /m2/);
  });
});

// ---------------------------------------------------------------------------
// REST: the real routes, with the fake client on the cached session
// ---------------------------------------------------------------------------

/** Fresh mock counters on the same object the cached session holds. */
function resetFake(g: FakeGmail): FakeGmail {
  Object.assign(g.users, fakeGmail().users);
  return g;
}

describe('gmail rules: REST routes', () => {
  const app = createWebOnlyApp();
  let bearer = '';
  let restGmail: FakeGmail;
  const auth = () => ({ Authorization: `Bearer ${bearer}` });

  before(async () => {
    const created = await createOrUpdateUser({ email: 'gmail-rules@example.com', googleId: 'g-gmail-rules', name: 'R' }, googleTokens as any);
    bearer = created.apiKey;
    const user = (await getUserByGoogleId('g-gmail-rules'))!;
    (user as any).id = USER_ID + 1;
    const conn = await createMcpInstance(USER_ID + 1, 'google-gmail', 'REST mail', googleTokens as any, null);
    // createServiceAuth gets this same cached session, so the routes use the fake.
    const s = createUserSessionFromConnection(user, (await getMcpConnectionByInstanceId(conn.instanceId))!, 'id', 'secret');
    restGmail = fakeGmail();
    (s as any).googleGmail = restGmail;
    instanceId = conn.instanceId;
  });

  it('search drops hidden messages and reports hiddenByRules', async () => {
    await setRules(RULES);
    const res = await request(app).get('/api/v1/gmail/messages?q=x').set(auth());
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.messages.map((m: any) => m.id), ['m1']);
    assert.equal(res.body.hiddenByRules, 3);
    assert.deepEqual(res.body.searchedLabelIds, ['Label_acme']);
  });

  it('refuses a hidden message, its attachment and a write on it with 403 and the rule\'s message', async () => {
    await setRules(RULES);
    restGmail = resetFake(restGmail);
    for (const [method, path] of [
      ['get', '/api/v1/gmail/messages/m3'],
      ['get', '/api/v1/gmail/messages/m2/attachments/a1'],
      ['post', '/api/v1/gmail/messages/m2/modify'],
      ['patch', '/api/v1/gmail/messages/m3'],
      ['delete', '/api/v1/gmail/messages/m4'],
    ] as const) {
      const res = await (request(app) as any)[method](path).set(auth()).send({ addLabelIds: ['STARRED'] });
      assert.equal(res.status, 403, `${method} ${path}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.reason, 'hidden');
    }
    assert.equal(writeCalls(restGmail), 0);
    assert.equal(restGmail.users.messages.attachments.get.mock.callCount(), 0);
  });

  it('lists only allowed labels with hiddenByRules', async () => {
    await setRules(RULES);
    const res = await request(app).get('/api/v1/gmail/labels').set(auth());
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.labels.map((l: any) => l.id), ['Label_acme']);
    assert.equal(res.body.hiddenByRules, 2);
  });

  it('read-only refuses every REST write with 403 before Gmail is called', async () => {
    await setRules({ readOnly: true });
    restGmail = resetFake(restGmail);
    const bodies: Record<string, unknown> = {
      sendEmail: { to: 'x@y.com', subject: 's', body: 'b' },
      draftEmail: { to: 'x@y.com', subject: 's', body: 'b' },
      batchModifyEmails: { messageIds: ['m1'], addLabelIds: ['STARRED'] },
      batchDeleteEmails: { messageIds: ['m1'] },
      modifyEmail: { addLabelIds: ['STARRED'] },
      deleteEmail: {},
      createFilter: { from: 'a@b.com', star: true },
      getOrCreateLabel: { name: 'n' },
      createLabel: { name: 'n' },
      updateLabel: { name: 'n' },
      deleteLabel: {},
    };
    for (const route of GMAIL_WRITE_ROUTES) {
      const path = route.path.replace(':messageId', 'm1').replace(':labelId', 'Label_acme');
      const res = await request(app).post(path).set(auth()).send(bodies[route.tool] as object);
      assert.equal(res.status, 403, `${route.path}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.reason, 'read-only');
    }
    for (const method of ['patch', 'delete'] as const) {
      const res = await (request(app) as any)[method]('/api/v1/gmail/messages/m1').set(auth()).send({ addLabelIds: ['STARRED'] });
      assert.equal(res.status, 403);
    }
    assert.equal(writeCalls(restGmail), 0);
  });
});

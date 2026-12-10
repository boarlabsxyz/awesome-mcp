// src/__tests__/outline/accessRules.test.ts
// Outline access rules: the classification every tool and REST route must
// carry, the client wrapper's checks against a fake client, and the real tool
// handlers driven over a stubbed fetch.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { AccessRuleDenied } from '../../accessRules/core.js';
import { OutlineClient } from '../../outline/apiHelpers.js';
import {
  OUTLINE_CLIENT_INTERNAL_METHODS,
  OUTLINE_RULED_METHODS,
  OUTLINE_TOOL_ACCESS,
  clearOutlineCollectionCache,
  hiddenByRules,
  outlineRulesSource,
  ruleOutlineClient,
  type OutlineRules,
} from '../../outline/accessRules.js';
import { REST_CATALOG } from '../../restCatalog.js';

// ---------------------------------------------------------------------------
// Capture the tools off the FastMCP instance (same technique as the Pinecone
// server test: addTool is patched before the import).
// ---------------------------------------------------------------------------

const toolMap = new Map<string, { execute: (...a: any[]) => any; parameters: any; annotations?: any }>();
const FastMCPModule = await import('fastmcp');
const origAddTool = FastMCPModule.FastMCP.prototype.addTool;
FastMCPModule.FastMCP.prototype.addTool = function (tool: any) {
  toolMap.set(tool.name, tool);
  return origAddTool.call(this, tool);
};
await import('../../outline/server.js');
FastMCPModule.FastMCP.prototype.addTool = origAddTool;

const isDenied = (reason?: string) => (err: unknown) =>
  err instanceof AccessRuleDenied && (reason === undefined || err.reason === reason);

// ---------------------------------------------------------------------------
// Fixtures: two collections, documents in each, one draft outside any.
// ---------------------------------------------------------------------------

const COLLECTIONS = [
  { id: 'c-eng', urlId: 'eng123', name: 'Engineering' },
  { id: 'c-hr', urlId: 'hr456', name: 'HR' },
];
const DOCS: Record<string, any> = {
  'd-eng': { id: 'd-eng', title: 'Runbook', collectionId: 'c-eng', text: 'see ![x](/api/attachments.redirect?id=11111111-2222-3333-4444-555555555555)' },
  'd-hr': { id: 'd-hr', title: 'Salaries', collectionId: 'c-hr', text: 'secret' },
  'd-draft': { id: 'd-draft', title: 'Private draft', collectionId: null, text: 'draft' },
};
const ATTACHMENT = '11111111-2222-3333-4444-555555555555';

/** A fake OutlineClient: canned answers, every call recorded. */
function fakeClient() {
  const calls: string[] = [];
  const rec = (name: string) => calls.push(name);
  const client: any = {
    baseUrl: 'https://wiki.test.invalid',
    async listCollections() { rec('listCollections'); return COLLECTIONS.map((c) => ({ ...c })); },
    async post() { rec('post'); return { data: [] }; },
    async getDocument(id: string) { rec('getDocument'); return DOCS[id]; },
    async exportDocument(id: string) { rec('exportDocument'); return DOCS[id]?.text; },
    async searchDocuments(input: any) {
      rec(`searchDocuments:${input.collectionId ?? '*'}`);
      return { data: Object.values(DOCS).map((d) => ({ document: d })), pagination: { limit: 25, offset: 0 } };
    },
    async listDocuments() { rec('listDocuments'); return Object.values(DOCS); },
    async listArchivedDocuments() { rec('listArchivedDocuments'); return Object.values(DOCS); },
    async listTrash() { rec('listTrash'); return [DOCS['d-hr']]; },
    async createDocument(input: any) { rec('createDocument'); return { id: 'new', ...input }; },
    async updateDocument(input: any) { rec('updateDocument'); return { id: input.id }; },
    async moveDocument() { rec('moveDocument'); return { data: {} }; },
    async moveToTrash() { rec('moveToTrash'); return { success: true }; },
    async getComment(id: string) { rec('getComment'); return { id, documentId: id === 'cm-hr' ? 'd-hr' : 'd-eng' }; },
    async updateComment(id: string) { rec('updateComment'); return { id }; },
    async getTemplate(id: string) { rec('getTemplate'); return { id, collectionId: id === 't-ws' ? null : 'c-eng' }; },
    async listTemplates() {
      rec('listTemplates');
      return { data: [{ id: 't-eng', collectionId: 'c-eng' }, { id: 't-ws', collectionId: null }, { id: 't-hr', collectionId: 'c-hr' }] };
    },
    async getRevision(id: string) { rec('getRevision'); return { id, documentId: id === 'r-hr' ? 'd-hr' : 'd-eng' }; },
    async getAttachmentRedirectUrl() { rec('getAttachmentRedirectUrl'); return 'https://files.example/signed'; },
    async exportAllCollections() { rec('exportAllCollections'); return { id: 'op' }; },
    async createCollection() { rec('createCollection'); return { id: 'c-new' }; },
    async createAttachment() { rec('createAttachment'); return { attachment: { id: 'a' } }; },
  };
  return { client: client as OutlineClient, calls };
}

const ruled = (rules: OutlineRules, key = `k-${Math.random()}`) => {
  const f = fakeClient();
  return { ...f, ruled: ruleOutlineClient(f.client, rules, key) };
};

beforeEach(() => clearOutlineCollectionCache());

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

describe('Outline access-rule classification', () => {
  it('classifies every registered tool, and nothing that is not registered', () => {
    const registered = [...toolMap.keys()].sort();
    const unclassified = registered.filter((n) => !(n in OUTLINE_TOOL_ACCESS));
    assert.deepEqual(unclassified, [], `unclassified tools: ${unclassified.join(', ')}`);
    assert.deepEqual(Object.keys(OUTLINE_TOOL_ACCESS).filter((n) => !toolMap.has(n)), []);
  });

  it('calls a tool a write exactly when it is annotated as changing something', () => {
    for (const [name, tool] of toolMap) {
      const access = OUTLINE_TOOL_ACCESS[name];
      if (access === 'exempt') continue;
      assert.equal(access === 'write', tool.annotations?.readOnlyHint === false, `${name} is ${access} but readOnlyHint=${tool.annotations?.readOnlyHint}`);
    }
  });

  it('gives every Outline REST endpoint a classified tool', () => {
    const entries = REST_CATALOG.filter((e) => e.service === 'outline');
    assert.ok(entries.length > 30);
    for (const e of entries) assert.ok(OUTLINE_TOOL_ACCESS[e.mcpToolName], `${e.method} ${e.path} → ${e.mcpToolName} unclassified`);
  });

  it('never calls the unruled client helper from a tool body', () => {
    const src = readFileSync(new URL('../../outline/server.ts', import.meta.url), 'utf8');
    assert.doesNotMatch(src, /\bwithOutlineClient\(/);
  });

  it('wraps every public OutlineClient method (an unknown one fails closed)', () => {
    const ruledClient = ruleOutlineClient(new OutlineClient('t', 'https://outline.invalid'), { readOnly: true });
    const covered = new Set((ruledClient as any)[OUTLINE_RULED_METHODS] as string[]);
    const methods = Object.getOwnPropertyNames(OutlineClient.prototype).filter((n) => n !== 'constructor');
    const missing = methods.filter((n) => !covered.has(n) && !OUTLINE_CLIENT_INTERNAL_METHODS.includes(n));
    assert.deepEqual(missing, [], `OutlineClient methods with no access-rule decision: ${missing.join(', ')}`);
    assert.throws(() => (ruledClient as any).post('/api/anything'), isDenied());
  });
});

// ---------------------------------------------------------------------------
// The wrapper
// ---------------------------------------------------------------------------

describe('ruleOutlineClient', () => {
  it('returns the client untouched when no rule is set', () => {
    const { client } = fakeClient();
    assert.equal(ruleOutlineClient(client, undefined), client);
    assert.equal(ruleOutlineClient(client, { allowedCollections: [], readOnly: false }), client);
  });

  it('resolves names, URL ids and ids case-insensitively', async () => {
    for (const entry of ['engineering', 'ENG123', 'c-eng']) {
      const { ruled: c } = ruled({ allowedCollections: [entry] });
      assert.equal((await c.getDocument('d-eng'))?.id, 'd-eng');
      await assert.rejects(c.getDocument('d-hr'), isDenied('not-allowed'));
    }
  });

  it('refuses, naming the entry, when an allowlist entry matches no collection', async () => {
    const { ruled: c } = ruled({ allowedCollections: ['Engineering', 'Finance'] });
    await assert.rejects(c.getDocument('d-eng'), (err: unknown) => isDenied('not-allowed')(err) && /"Finance"/.test((err as Error).message));
  });

  it('caches the collection list per connection and re-reads once on a miss', async () => {
    const a = ruled({ allowedCollections: ['Engineering'] }, 'conn-1');
    await a.ruled.getDocument('d-eng');
    const b = ruled({ allowedCollections: ['Engineering'] }, 'conn-1');
    await b.ruled.getDocument('d-eng');
    assert.equal(b.calls.filter((c) => c === 'listCollections').length, 0, 'second call used the cache');
    const c = ruled({ allowedCollections: ['Nope'] }, 'conn-1');
    await assert.rejects(c.ruled.getDocument('d-eng'), isDenied());
    assert.equal(c.calls.filter((x) => x === 'listCollections').length, 1, 'a miss on a cached list fetches it again');
  });

  it('refuses a draft that sits in no collection', async () => {
    const { ruled: c } = ruled({ allowedCollections: ['Engineering'] });
    await assert.rejects(c.getDocument('d-draft'), isDenied());
  });

  it('filters search results and counts what it hid', async () => {
    const { ruled: c, calls } = ruled({ allowedCollections: ['Engineering', 'HR'] });
    const res = await c.searchDocuments({ query: 'x' });
    assert.deepEqual(res.data.map((r) => r.document?.id).sort(), ['d-eng', 'd-hr']);
    assert.equal(hiddenByRules(res), 1);
    assert.ok(calls.includes('searchDocuments:*'));
  });

  it('narrows a search to the single allowed collection', async () => {
    const { ruled: c, calls } = ruled({ allowedCollections: ['Engineering'] });
    await c.searchDocuments({ query: 'x' });
    assert.ok(calls.includes('searchDocuments:c-eng'));
    await assert.rejects(c.searchDocuments({ query: 'x', collectionId: 'c-hr' }), isDenied());
  });

  it('shows only allowed collections, archived and trashed documents', async () => {
    const { ruled: c } = ruled({ allowedCollections: ['Engineering'] });
    const cols = await c.listCollections();
    assert.deepEqual(cols.map((x) => x.id), ['c-eng']);
    assert.equal(hiddenByRules(cols), 1);
    const trash = await c.listTrash();
    assert.deepEqual(trash, []);
    assert.equal(hiddenByRules(trash), 1);
    const archived = await c.listArchivedDocuments();
    assert.deepEqual(archived.map((d) => d.id), ['d-eng']);
    assert.equal(hiddenByRules(archived), 2);
  });

  it('hides workspace-wide templates and other collections\' templates', async () => {
    const { ruled: c } = ruled({ allowedCollections: ['Engineering'] });
    const res = await c.listTemplates({});
    assert.deepEqual(res.data.map((t) => t.id), ['t-eng']);
    assert.equal(hiddenByRules(res), 2);
    await assert.rejects(c.getTemplate('t-ws'), isDenied());
  });

  it('checks creates and both ends of a move', async () => {
    const { ruled: c, calls } = ruled({ allowedCollections: ['Engineering'] });
    await c.createDocument({ title: 'a', collectionId: 'c-eng' });
    await assert.rejects(c.createDocument({ title: 'a', collectionId: 'c-hr' }), isDenied());
    await assert.rejects(c.createDocument({ title: 'a', collectionId: 'c-eng', templateId: 't-ws' }), isDenied());
    await assert.rejects(c.moveDocument({ id: 'd-eng', collectionId: 'c-hr' }), isDenied());
    await assert.rejects(c.moveDocument({ id: 'd-hr', collectionId: 'c-eng' }), isDenied());
    assert.equal(calls.filter((x) => x === 'moveDocument').length, 0);
    assert.equal(calls.filter((x) => x === 'createDocument').length, 1);
  });

  it('follows a comment and a revision to their document', async () => {
    const { ruled: c, calls } = ruled({ allowedCollections: ['Engineering'] });
    await assert.rejects(c.updateComment('cm-hr', 'x'), isDenied());
    assert.ok(!calls.includes('updateComment'));
    await c.updateComment('cm-eng', 'x');
    await assert.rejects(c.getRevision('r-hr'), isDenied());
    assert.equal((await c.getRevision('r-eng'))?.id, 'r-eng');
  });

  it('needs the linking document to resolve an attachment', async () => {
    const { ruled: c } = ruled({ allowedCollections: ['Engineering'] });
    await assert.rejects(c.getAttachmentRedirectUrl(ATTACHMENT), isDenied());
    await assert.rejects(c.getAttachmentRedirectUrl(ATTACHMENT, { documentId: 'd-hr' }), isDenied());
    await assert.rejects(c.getAttachmentRedirectUrl('99999999-0000-0000-0000-000000000000', { documentId: 'd-eng' }), isDenied());
    assert.equal(await c.getAttachmentRedirectUrl(ATTACHMENT, { documentId: 'd-eng' }), 'https://files.example/signed');
  });

  it('refuses what cannot be scoped: workspace export, new collections, loose attachments', async () => {
    const { ruled: c } = ruled({ allowedCollections: ['Engineering'] });
    await assert.rejects(c.exportAllCollections('json'), isDenied());
    await assert.rejects(c.createCollection({ name: 'x' }), isDenied());
    await assert.rejects(c.createAttachment({ name: 'f', contentType: 'text/plain', size: 1 }), isDenied());
  });

  it('read-only refuses every write method before it reaches Outline', async () => {
    const { ruled: c, calls } = ruled({ readOnly: true });
    await assert.rejects(c.createDocument({ title: 'a', collectionId: 'c-eng' }), isDenied('read-only'));
    await assert.rejects(c.updateDocument({ id: 'd-eng', text: 'x' }), isDenied('read-only'));
    await assert.rejects(c.moveToTrash('d-eng'), isDenied('read-only'));
    await assert.rejects(c.createCollection({ name: 'x' }), isDenied('read-only'));
    assert.deepEqual(calls, []);
    // Reads still work, unscoped.
    assert.equal((await c.getDocument('d-hr'))?.id, 'd-hr');
  });
});

// ---------------------------------------------------------------------------
// The real tool handlers, over a stubbed Outline
// ---------------------------------------------------------------------------

const realFetch = globalThis.fetch;
let upstream: string[] = [];

function stubOutline(): void {
  upstream = [];
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = String(input?.url ?? input);
    const path = new URL(url).pathname;
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : {};
    upstream.push(path);
    let json: unknown = { data: {} };
    if (path === '/api/collections.list') json = { data: COLLECTIONS };
    else if (path === '/api/documents.deleted') json = { data: [DOCS['d-hr']] };
    else if (path === '/api/documents.info') {
      const doc = DOCS[body.id];
      if (!doc) return new Response('{"error":"not_found"}', { status: 404, headers: { 'content-type': 'application/json' } });
      json = { data: doc };
    } else if (path === '/api/documents.search') {
      json = { data: Object.values(DOCS).map((d) => ({ document: d, context: d.title })), pagination: { limit: 25, offset: 0 } };
    }
    return new Response(JSON.stringify(json), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

const session = { outlineAccessToken: 'tok', outlineBaseUrl: 'https://wiki.test.invalid', instanceId: 'outline-inst-1' } as any;
const log = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };
const realLoad = outlineRulesSource.load;

function withRules(rules: OutlineRules | undefined): void {
  outlineRulesSource.load = async () => ({ status: 'loaded', rules });
}

async function run(name: string, args: Record<string, unknown>): Promise<string> {
  const tool = toolMap.get(name)!;
  return tool.execute(tool.parameters.parse(args), { log, session });
}

describe('Outline tool handlers under access rules', () => {
  beforeEach(() => stubOutline());
  afterEach(() => {
    globalThis.fetch = realFetch;
    outlineRulesSource.load = realLoad;
  });

  it('reads an allowed document and refuses one in another collection', async () => {
    withRules({ allowedCollections: ['Engineering'] });
    assert.match(await run('getDocument', { documentId: 'd-eng' }), /Runbook/);
    await assert.rejects(run('getDocument', { documentId: 'd-hr' }), isDenied('not-allowed'));
    await assert.rejects(run('exportDocument', { documentId: 'd-hr' }), isDenied('not-allowed'));
  });

  it('filters a search and says how many results it hid', async () => {
    withRules({ allowedCollections: ['Engineering', 'HR'] });
    const out = await run('searchDocuments', { query: 'x' });
    assert.match(out, /Runbook/);
    assert.doesNotMatch(out, /Private draft/);
    assert.match(out, /1 result\(s\) on this page were hidden/);
  });

  it('never says "nothing found" when the rules hid every result', async () => {
    withRules({ allowedCollections: ['Engineering'] });
    const out = await run('listTrash', {});
    assert.match(out, /No visible results\. 1 result\(s\)/);
  });

  it('read-only refuses every write tool before any request reaches Outline', async () => {
    withRules({ readOnly: true });
    const writes = Object.entries(OUTLINE_TOOL_ACCESS).filter(([, a]) => a === 'write').map(([n]) => n);
    const minimal: Record<string, Record<string, unknown>> = {
      createDocument: { title: 't', collectionId: 'c-eng' },
      updateDocument: { documentId: 'd-eng', text: 'x' },
      moveDocument: { documentId: 'd-eng', collectionId: 'c-eng' },
      importHtmlDocument: { html: '<p>x</p>', collectionId: 'c-eng' },
      createCollection: { name: 'n' },
      updateCollection: { collectionId: 'c-eng', name: 'n' },
      addComment: { documentId: 'd-eng', text: 'x' },
      updateComment: { commentId: 'cm', text: 'x' },
      uploadAttachment: { fileName: 'f.txt', contentType: 'text/plain', textContent: 'x' },
    };
    for (const name of writes) {
      const args = minimal[name] ?? (name.includes('Collection') ? { collectionId: 'c-eng' } : name.includes('Comment') ? { commentId: 'cm' } : { documentId: 'd-eng' });
      await assert.rejects(run(name, args), isDenied('read-only'), name);
    }
    assert.deepEqual(upstream, []);
  });

  it('refuses every call while the rules cannot be read', async () => {
    outlineRulesSource.load = async () => ({ status: 'unavailable', detail: 'db down' });
    await assert.rejects(run('getDocument', { documentId: 'd-eng' }), isDenied('rules-unavailable'));
    await assert.rejects(run('listCollections', {}), isDenied('rules-unavailable'));
    assert.deepEqual(upstream, []);
  });

  it('runs unrestricted when no rules are stored', async () => {
    withRules(undefined);
    assert.match(await run('getDocument', { documentId: 'd-hr' }), /Salaries/);
  });
});

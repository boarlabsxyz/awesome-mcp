// Google Docs access rules: the classification, the pure matching, and the real
// tool handlers (captured from src/google-docs/server.ts) against fake clients.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it, mock, beforeEach, afterEach } from 'node:test';

const toolMap = new Map<string, { execute: (...args: any[]) => any }>();
const FastMCPModule = await import('fastmcp');
const origAddTool = FastMCPModule.FastMCP.prototype.addTool;
FastMCPModule.FastMCP.prototype.addTool = function (tool: any) {
  toolMap.set(tool.name, tool);
  return origAddTool.call(this, tool);
};
await import('../../google-docs/server.js');
FastMCPModule.FastMCP.prototype.addTool = origAddTool;

const {
  DOCS_TOOL_ACCESS, docsToolAccess, titleIsHidden, withDocsAccessRules, filterDocsListing,
  __setDocsRulesLoaderForTests,
} = await import('../../google-docs/accessRules.js');
const { AccessRuleDenied } = await import('../../accessRules/core.js');
const { __clearDriveScopeCache } = await import('../../accessRules/driveScope.js');
const { REST_CATALOG } = await import('../../restCatalog.js');
const { createMcpInstance } = await import('../../mcpConnectionStore.js');

// ---------------------------------------------------------------------------
// Fake Drive tree
//   root
//    ├─ ALLOWED_FOLDER_1 ── doc-in ("Q3 plan"), doc-salary ("Salary review 2026")
//    └─ OTHER_FOLDER_00 ── doc-out ("Team notes"), image-out (png)
// ---------------------------------------------------------------------------
const ALLOWED = 'ALLOWED_FOLDER_1';
const TREE: Record<string, { name: string; parents: string[]; mimeType?: string }> = {
  root: { name: 'My Drive', parents: [] },
  [ALLOWED]: { name: 'Clients', parents: ['root'] },
  OTHER_FOLDER_00: { name: 'Personal', parents: ['root'] },
  'doc-in': { name: 'Q3 plan', parents: [ALLOWED] },
  'doc-salary': { name: 'Salary review 2026', parents: [ALLOWED] },
  'doc-out': { name: 'Team notes', parents: ['OTHER_FOLDER_00'] },
  'image-out': { name: 'logo.png', parents: ['OTHER_FOLDER_00'], mimeType: 'image/png' },
  'image-in': { name: 'logo.png', parents: [ALLOWED], mimeType: 'image/png' },
};

function notFound(): Error {
  const e: any = new Error('File not found');
  e.code = 404;
  return e;
}

function mkDrive() {
  return {
    files: {
      get: mock.fn(async ({ fileId }: { fileId: string }) => {
        const node = TREE[fileId];
        if (!node) throw notFound();
        return { data: { id: fileId, name: node.name, parents: node.parents, driveId: null, mimeType: node.mimeType ?? 'application/vnd.google-apps.document', webContentLink: 'https://drive/x' } };
      }),
      list: mock.fn(async () => ({
        data: {
          files: ['doc-in', 'doc-salary', 'doc-out'].map(id => ({
            id, name: TREE[id].name, modifiedTime: '2026-01-01T00:00:00Z', webViewLink: `https://docs/${id}`, owners: [{ displayName: 'Me' }],
          })),
        },
      })),
      create: mock.fn(async () => ({ data: { id: 'new-1', name: 'New', webViewLink: 'https://docs/new-1' } })),
      copy: mock.fn(async () => ({ data: { id: 'copy-1', name: 'Converted', webViewLink: 'https://docs/copy-1' } })),
      export: mock.fn(async () => ({ data: new ArrayBuffer(4) })),
    },
    permissions: { create: mock.fn(async () => ({ data: {} })) },
  };
}

function mkDocs() {
  return {
    documents: {
      get: mock.fn(async ({ documentId }: { documentId: string }) => ({
        data: {
          title: TREE[documentId]?.name,
          revisionId: 'rev-1',
          body: { content: [{ endIndex: 1, sectionBreak: {} }, { startIndex: 1, endIndex: 7, paragraph: { elements: [{ textRun: { content: 'Hello\n' } }] } }] },
        },
      })),
      batchUpdate: mock.fn(async () => ({ data: { replies: [{}], writeControl: { requiredRevisionId: 'rev-2' } } })),
    },
  };
}

const noopLog = { info() {}, error() {}, warn() {}, debug() {} };

let drive: ReturnType<typeof mkDrive>;
let docs: ReturnType<typeof mkDocs>;
let stored: unknown;

function session(instanceId: string | undefined = 'inst-docs-1') {
  return { instanceId, email: 'me@example.com', googleDrive: drive, googleDocs: docs, oauthClient: {} };
}
const call = (name: string, args: any, sess: any = session()) => {
  const tool = toolMap.get(name);
  assert.ok(tool, `${name} is not registered`);
  return tool.execute(args, { session: sess, log: noopLog });
};
const upstreamCalls = () =>
  drive.files.get.mock.callCount() + drive.files.list.mock.callCount() + drive.files.create.mock.callCount()
  + drive.files.copy.mock.callCount() + drive.permissions.create.mock.callCount()
  + docs.documents.get.mock.callCount() + docs.documents.batchUpdate.mock.callCount();

async function rejectsWith(p: Promise<unknown>, reason: string, pattern?: RegExp) {
  await assert.rejects(p, (err: any) => {
    assert.ok(err instanceof AccessRuleDenied, `expected AccessRuleDenied, got ${err?.name}: ${err?.message}`);
    assert.equal(err.reason, reason);
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
}

beforeEach(() => {
  drive = mkDrive();
  docs = mkDocs();
  stored = undefined;
  __clearDriveScopeCache();
  __setDocsRulesLoaderForTests(async () => ({ status: 'loaded', rules: stored as any }));
});
afterEach(() => __setDocsRulesLoaderForTests(null));

// ---------------------------------------------------------------------------

describe('Docs access rules: classification', () => {
  it('classifies every tool the Docs server registers, and nothing it does not', () => {
    const source = readFileSync(new URL('../../google-docs/server.ts', import.meta.url), 'utf8');
    const registered = new Set([...source.matchAll(/server\.addTool\(\{\s*name:\s*'([^']+)'/g)].map(m => m[1]));
    registered.add('mintRestBearerForCurl');
    registered.add('listRestEndpoints');
    assert.ok(registered.size > 40, `parsed only ${registered.size} tools`);
    for (const name of registered) assert.ok(DOCS_TOOL_ACCESS[name], `${name} has no access-rules classification`);
    for (const name of Object.keys(DOCS_TOOL_ACCESS)) assert.ok(registered.has(name), `${name} is classified but not registered`);
  });

  it('refuses to register an unclassified tool', () => {
    const fake = withDocsAccessRules({ addTool: (_t: unknown) => undefined });
    assert.throws(() => fake.addTool({ name: 'brandNewDocsTool', execute: async () => '' }), /no access-rules classification/);
    assert.throws(() => docsToolAccess('nope'), /no access-rules classification/);
  });

  it('classifies every Docs REST endpoint through the MCP tool it mirrors; every POST is a write', () => {
    const entries = REST_CATALOG.filter(e => e.service === 'docs');
    assert.ok(entries.length > 30);
    for (const e of entries) {
      const access = DOCS_TOOL_ACCESS[e.mcpToolName];
      assert.ok(access, `${e.method} ${e.path} mirrors ${e.mcpToolName}, which is unclassified`);
      if (e.method === 'POST') assert.equal(access.kind, 'write', `${e.path} is a POST but ${e.mcpToolName} is ${access.kind}`);
    }
  });

  it('treats annotation-level writes as writes (readOnlyHint false => write)', () => {
    // The MCP annotations and the rules must agree: a tool that tells clients it
    // changes something is refused under read-only.
    const source = readFileSync(new URL('../../google-docs/server.ts', import.meta.url), 'utf8');
    for (const m of source.matchAll(/name:\s*'([^']+)',\s*annotations:\s*\{\s*readOnlyHint:\s*(true|false)/g)) {
      const kind = DOCS_TOOL_ACCESS[m[1]].kind;
      if (m[2] === 'false') assert.equal(kind, 'write', `${m[1]} is readOnlyHint:false but classified ${kind}`);
      else assert.notEqual(kind, 'write', `${m[1]} is readOnlyHint:true but classified write`);
    }
  });
});

describe('Docs access rules: title matching', () => {
  it('matches hidden titles as case-insensitive substrings', () => {
    const rules = { hiddenTitles: [' SALARY ', 'nda'] };
    assert.equal(titleIsHidden(rules, 'Salary review 2026'), true);
    assert.equal(titleIsHidden(rules, 'Acme NDA draft'), true);
    assert.equal(titleIsHidden(rules, 'Q3 plan'), false);
    assert.equal(titleIsHidden(undefined, 'Salary'), false);
    assert.equal(titleIsHidden({ hiddenTitles: [] }, 'Salary'), false);
  });

  it('filters a listing by title and folder and counts what it hid', async () => {
    const files = ['doc-in', 'doc-salary', 'doc-out'].map(id => ({ id, name: TREE[id].name }));
    const s = session() as any;
    assert.deepEqual(
      (await filterDocsListing(s, { hiddenTitles: ['salary'] }, files)).kept.map(f => f.id), ['doc-in', 'doc-out'],
    );
    const both = await filterDocsListing(s, { hiddenTitles: ['salary'], allowedFolders: [ALLOWED] }, files);
    assert.deepEqual(both.kept.map(f => f.id), ['doc-in']);
    assert.equal(both.hidden, 2);
  });
});

describe('Docs access rules: tools', () => {
  it('leaves an unrestricted connection alone', async () => {
    const text = await call('readGoogleDoc', { documentId: 'doc-out', format: 'text' }, session(undefined));
    assert.match(text, /Hello/);
    assert.equal(drive.files.get.mock.callCount(), 0, 'no rule lookups without rules');
  });

  it('opens a document inside an allowed folder', async () => {
    stored = { allowedFolders: [ALLOWED], hiddenTitles: ['salary'] };
    assert.match(await call('readGoogleDoc', { documentId: 'doc-in', format: 'text' }), /Hello/);
  });

  it('refuses a document outside the allowed folders before reading it', async () => {
    stored = { allowedFolders: [ALLOWED] };
    await rejectsWith(call('readGoogleDoc', { documentId: 'doc-out', format: 'text' }), 'not-allowed', /outside the folders/);
    await rejectsWith(call('listComments', { documentId: 'doc-out' }), 'not-allowed');
    await rejectsWith(call('inspectDocStructure', { documentId: 'doc-out' }), 'not-allowed');
    assert.equal(docs.documents.get.mock.callCount(), 0, 'the document itself was never fetched');
  });

  it('refuses a document whose title is hidden', async () => {
    stored = { hiddenTitles: ['SALARY'] };
    await rejectsWith(call('readGoogleDoc', { documentId: 'doc-salary', format: 'text' }), 'hidden', /title/);
    await rejectsWith(call('insertText', { documentId: 'doc-salary', textToInsert: 'x', index: 1 }), 'hidden');
    assert.equal(docs.documents.get.mock.callCount(), 0);
    assert.equal(docs.documents.batchUpdate.mock.callCount(), 0);
  });

  it('refuses a write to an out-of-scope document', async () => {
    stored = { allowedFolders: [ALLOWED] };
    await rejectsWith(call('insertText', { documentId: 'doc-out', textToInsert: 'x', index: 1 }), 'not-allowed');
    assert.equal(docs.documents.batchUpdate.mock.callCount(), 0);
  });

  it('filters listings and says how many results were hidden', async () => {
    stored = { allowedFolders: [ALLOWED], hiddenTitles: ['salary'] };
    for (const [tool, args] of [
      ['listGoogleDocs', { maxResults: 20, orderBy: 'modifiedTime' }],
      ['searchGoogleDocs', { searchQuery: 'plan', searchIn: 'both', maxResults: 10 }],
      ['getRecentGoogleDocs', { maxResults: 10, daysBack: 30 }],
    ] as const) {
      const text: string = await call(tool, args);
      assert.match(text, /Q3 plan/, tool);
      assert.doesNotMatch(text, /Salary|Team notes/, tool);
      assert.match(text, /2 results hidden by this connection's access rules/, tool);
    }
  });

  it('never answers "nothing found" when the rules hid everything', async () => {
    stored = { hiddenTitles: ['a', 'e', 'o'] };
    const text: string = await call('listGoogleDocs', { maxResults: 20, orderBy: 'modifiedTime' });
    assert.match(text, /No Google Docs you can see through this connection matched\. 3 results hidden/);
  });

  it('read-only refuses every write tool before any upstream call', async () => {
    stored = { readOnly: true };
    const writes = Object.entries(DOCS_TOOL_ACCESS).filter(([, a]) => a.kind === 'write').map(([n]) => n);
    assert.ok(writes.length >= 30);
    for (const name of writes) {
      await rejectsWith(
        call(name, { documentId: 'doc-in', fileId: 'doc-in', title: 'T', content: 'c', text: 'x', index: 1 }),
        'read-only',
        new RegExp(`"${name}" was refused`),
      );
    }
    assert.equal(upstreamCalls(), 0);
    // Reads still work.
    assert.match(await call('readGoogleDoc', { documentId: 'doc-in', format: 'text' }), /Hello/);
  });

  it('creates new documents only inside an allowed folder', async () => {
    stored = { allowedFolders: [ALLOWED] };
    await rejectsWith(call('importToGoogleDoc', { title: 'New', content: 'c', mimeType: 'text/plain' }), 'not-allowed', /Pass a parent folder ID/);
    await rejectsWith(call('importToGoogleDoc', { title: 'New', content: 'c', parentFolderId: 'OTHER_FOLDER_00' }), 'not-allowed');
    assert.equal(drive.files.create.mock.callCount(), 0);
    assert.match(await call('importToGoogleDoc', { title: 'New', content: 'c', parentFolderId: ALLOWED }), /created successfully/);
    assert.equal(drive.files.create.mock.callCount(), 1);
  });

  it('refuses a new document whose title the rules would hide', async () => {
    stored = { hiddenTitles: ['salary'] };
    await rejectsWith(call('importToGoogleDoc', { title: 'Salary 2027', content: 'c' }), 'hidden');
    assert.equal(drive.files.create.mock.callCount(), 0);
  });

  it('checks the source and target of a .docx import, and the target of a PDF export', async () => {
    stored = { allowedFolders: [ALLOWED] };
    await rejectsWith(call('importDocx', { fileId: 'doc-out', targetFolderId: ALLOWED }), 'not-allowed', /the source file/);
    await rejectsWith(call('importDocx', { fileId: 'doc-in' }), 'not-allowed', /parent folder/);
    await rejectsWith(call('exportDocToPdf', { documentId: 'doc-in' }), 'not-allowed', /parent folder/);
    await rejectsWith(call('exportDocToPdf', { documentId: 'doc-out', folderId: ALLOWED }), 'not-allowed', /this document/);
    assert.equal(drive.files.copy.mock.callCount() + drive.files.create.mock.callCount(), 0);
  });

  it('refuses to publish a Drive image from outside the allowed folders', async () => {
    stored = { allowedFolders: [ALLOWED] };
    await rejectsWith(call('insertLocalImage', { documentId: 'doc-in', driveFileId: 'image-out', index: 1 }), 'not-allowed', /the image file/);
    await rejectsWith(
      call('insertLocalImage', { documentId: 'doc-in', imageUrl: 'https://example.com/a.png', index: 1, uploadToSameFolder: false }),
      'not-allowed', /uploadToSameFolder/,
    );
    assert.equal(drive.permissions.create.mock.callCount(), 0);
  });

  it('refuses every tool, listings included, when the rules cannot be read', async () => {
    __setDocsRulesLoaderForTests(async () => ({ status: 'unavailable', detail: 'db down' }));
    await rejectsWith(call('readGoogleDoc', { documentId: 'doc-in', format: 'text' }), 'rules-unavailable', /could not be read/);
    await rejectsWith(call('listGoogleDocs', { maxResults: 5, orderBy: 'modifiedTime' }), 'rules-unavailable');
    await rejectsWith(call('insertText', { documentId: 'doc-in', textToInsert: 'x', index: 1 }), 'rules-unavailable');
    assert.equal(upstreamCalls(), 0);
  });

  it('reads the rules stored on the connection (real store, no seam)', async () => {
    __setDocsRulesLoaderForTests(null);
    const conn = await createMcpInstance(
      7311, 'google-docs', 'Docs rules', { access_token: '', refresh_token: '', scope: '', token_type: '', expiry_date: 0 },
      'me@example.com', undefined, { accessRules: { readOnly: true, allowedFolders: [ALLOWED] } } as any,
    );
    const s = session(conn.instanceId);
    await rejectsWith(call('appendToGoogleDoc', { documentId: 'doc-in', textToAppend: 'x' }, s), 'read-only');
    await rejectsWith(call('readGoogleDoc', { documentId: 'doc-out', format: 'text' }, s), 'not-allowed');
    assert.match(await call('readGoogleDoc', { documentId: 'doc-in', format: 'text' }, s), /Hello/);
  });
});

// src/__tests__/google-drive/accessRules.test.ts
// Google Drive access rules, driven through the real registered tool handlers
// (and the REST enforcement entry point) with a fake Drive tree.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

const toolMap = new Map<string, { execute: (...args: any[]) => any }>();
const FastMCPModule = await import('fastmcp');
const origAddTool = FastMCPModule.FastMCP.prototype.addTool;
FastMCPModule.FastMCP.prototype.addTool = function (tool: any) {
  toolMap.set(tool.name, tool);
  return origAddTool.call(this, tool);
};
await import('../../google-drive/server.js');
FastMCPModule.FastMCP.prototype.addTool = origAddTool;

const { AccessRuleDenied, requireRules } = await import('../../accessRules/core.js');
const { __clearDriveScopeCache } = await import('../../accessRules/driveScope.js');
const { __setRulesLoaderForTests, enforceRulesOnServer } = await import('../../google-drive/fileRules.js');
const { DRIVE_TOOL_ACCESS, enforceDriveRest, filterDriveChanges, filterSharedDrives } = await import('../../google-drive/accessRules.js');
const { DRIVE_WRITE_ROUTES } = await import('../../google-drive/restRoutes.js');
const { REST_CATALOG } = await import('../../restCatalog.js');
const T = await import('./fakeDrive.js');

let rules: Record<string, unknown> | undefined;
let unavailable = false;

beforeEach(() => {
  __clearDriveScopeCache();
  rules = undefined;
  unavailable = false;
  __setRulesLoaderForTests(async (_instanceId, label) =>
    unavailable ? requireRules({ status: 'unavailable', detail: 'db down' }, label) : rules);
});
afterEach(() => __setRulesLoaderForTests());

function session(drive: any) {
  return { instanceId: 'inst-drive', email: 'me@example.com', googleDrive: drive, googleDocs: { documents: { batchUpdate: async () => ({ data: {} }) } } };
}

async function call(name: string, args: any, drive: any) {
  const tool = toolMap.get(name);
  assert.ok(tool, `tool ${name} not registered`);
  return tool.execute(args, { session: session(drive), log: T.noopLog });
}

async function refused(p: Promise<unknown>, reason?: string) {
  await assert.rejects(p, (err: any) => {
    assert.ok(err instanceof AccessRuleDenied, `expected AccessRuleDenied, got ${err?.name}: ${err?.message}`);
    if (reason) assert.equal(err.reason, reason);
    return true;
  });
}

const FOLDER_RULES = { allowedFolders: [T.ALLOWED_FOLDER], blockedFolders: [T.BLOCKED_FOLDER] };

describe('Drive rules: classification', () => {
  it('classifies exactly the tools the server registers', () => {
    assert.deepEqual([...toolMap.keys()].sort(), Object.keys(DRIVE_TOOL_ACCESS).sort());
  });

  it('refuses to register a tool missing from the table', () => {
    const fake = { addTool: (_t: unknown) => undefined };
    enforceRulesOnServer(fake, DRIVE_TOOL_ACCESS, 'Google Drive');
    assert.throws(() => fake.addTool({ name: 'brandNewTool', execute: async () => '' }), /no entry in the access-rules table/);
  });

  it('pairs every catalogued Drive endpoint with a classified, non-exempt tool', () => {
    const entries = REST_CATALOG.filter((e) => e.service === 'drive');
    assert.ok(entries.length > 0);
    for (const e of entries) {
      const access = DRIVE_TOOL_ACCESS[e.mcpToolName];
      assert.ok(access, `${e.path} names ${e.mcpToolName}, which is not classified`);
      assert.notEqual(access.kind, 'exempt', e.path);
    }
  });

  it('classifies every REST write route as a write', () => {
    for (const route of DRIVE_WRITE_ROUTES) assert.equal(DRIVE_TOOL_ACCESS[route.tool]?.kind, 'write', route.path);
  });
});

describe('Drive rules: files named by ID', () => {
  it('lets an unrestricted connection through', async () => {
    const { drive } = T.fakeDrive();
    const out = await call('getDocumentInfo', { documentId: T.OUTSIDE }, drive);
    assert.match(out, /Elsewhere/);
  });

  it('allows a file inside an allowed folder', async () => {
    rules = FOLDER_RULES;
    const { drive } = T.fakeDrive();
    assert.match(await call('getDocumentInfo', { documentId: T.IN_ALLOWED }, drive), /Budget/);
  });

  it('refuses a file outside the allowed folders and one inside a blocked folder', async () => {
    rules = FOLDER_RULES;
    const { drive } = T.fakeDrive();
    await refused(call('getDocumentInfo', { documentId: T.OUTSIDE }, drive), 'not-allowed');
    await refused(call('getFilePermissions', { fileId: T.IN_BLOCKED }, drive), 'hidden');
    await refused(call('checkPublicAccess', { fileId: T.OUTSIDE }, drive));
    await refused(call('getFolderInfo', { folderId: T.OUTSIDE_FOLDER }, drive));
    await refused(call('downloadDriveFile', { fileId: T.OUTSIDE }, drive));
  });

  it('allows a file in an allowed shared drive', async () => {
    rules = { allowedSharedDrives: [T.SHARED_DRIVE] };
    const { drive } = T.fakeDrive();
    assert.match(await call('getDocumentInfo', { documentId: T.IN_SHARED_DRIVE }, drive), /Team plan/);
    await refused(call('getDocumentInfo', { documentId: T.IN_ALLOWED }, drive));
  });

  it('refuses a write to an out-of-scope file before reaching Drive', async () => {
    rules = FOLDER_RULES;
    const { drive, writes } = T.fakeDrive();
    await refused(call('renameFile', { fileId: T.OUTSIDE, newName: 'x' }, drive));
    await refused(call('deleteFile', { fileId: T.IN_BLOCKED, skipTrash: true }, drive));
    await refused(call('shareDriveFile', { fileId: T.OUTSIDE, role: 'reader', type: 'anyone' }, drive));
    assert.deepEqual(writes, []);
  });

  it('checks both ends of a move', async () => {
    rules = FOLDER_RULES;
    const { drive, writes } = T.fakeDrive();
    await refused(call('moveFile', { fileId: T.IN_ALLOWED, newParentId: T.OUTSIDE_FOLDER, removeFromAllParents: true }, drive));
    await refused(call('moveFile', { fileId: T.OUTSIDE, newParentId: T.ALLOWED_FOLDER, removeFromAllParents: true }, drive));
    await refused(call('moveFile', { fileId: T.IN_ALLOWED, newParentId: 'root', removeFromAllParents: true }, drive));
    assert.deepEqual(writes, []);
    await call('moveFile', { fileId: T.TEXT_IN_ALLOWED, newParentId: T.ALLOWED_FOLDER, removeFromAllParents: true }, drive);
    assert.deepEqual(writes, ['files.update']);
  });

  it('needs an allowed target folder to create, copy or upload', async () => {
    rules = FOLDER_RULES;
    const { drive, writes } = T.fakeDrive();
    await refused(call('createFolder', { name: 'x' }, drive));
    await refused(call('createFolder', { name: 'x', parentFolderId: T.BLOCKED_FOLDER }, drive), 'hidden');
    await refused(call('createDocument', { title: 'x', parentFolderId: T.OUTSIDE_FOLDER }, drive));
    await refused(call('uploadDriveFile', { fileName: 'a.txt', sourceMimeType: 'text/plain', textContent: 'a' }, drive));
    await refused(call('createDriveUploadSession', { fileName: 'a.bin', sourceMimeType: 'application/pdf' }, drive));
    await refused(call('createFromTemplate', { templateId: T.IN_ALLOWED, newTitle: 'x' }, drive));
    await refused(call('copyFile', { fileId: T.IN_ALLOWED, parentFolderId: T.OUTSIDE_FOLDER }, drive));
    assert.deepEqual(writes, []);
    // Beside the original, which is in an allowed folder.
    await call('copyFile', { fileId: T.IN_ALLOWED }, drive);
    await call('createFolder', { name: 'x', parentFolderId: T.ALLOWED_FOLDER }, drive);
    assert.deepEqual(writes, ['files.copy', 'files.create']);
  });

  it('treats a Workspace export (saved to Drive) as a write and a text read as a read', async () => {
    rules = { readOnly: true };
    const { drive, writes } = T.fakeDrive();
    await refused(call('downloadDriveFile', { fileId: T.IN_ALLOWED }, drive), 'read-only');
    assert.match(await call('downloadDriveFile', { fileId: T.TEXT_IN_ALLOWED }, drive), /--- Content ---/);
    assert.deepEqual(writes, []);
  });
});

describe('Drive rules: read-only', () => {
  const ARGS: Record<string, any> = {
    createFolder: { name: 'x', parentFolderId: T.ALLOWED_FOLDER },
    createDocument: { title: 'x', parentFolderId: T.ALLOWED_FOLDER },
    uploadDriveFile: { fileName: 'a.txt', sourceMimeType: 'text/plain', textContent: 'a', parentFolderId: T.ALLOWED_FOLDER },
    createDriveUploadSession: { fileName: 'a.bin', sourceMimeType: 'application/pdf', parentFolderId: T.ALLOWED_FOLDER },
    createFromTemplate: { templateId: T.IN_ALLOWED, newTitle: 'x', parentFolderId: T.ALLOWED_FOLDER },
    copyFile: { fileId: T.IN_ALLOWED, parentFolderId: T.ALLOWED_FOLDER },
    moveFile: { fileId: T.IN_ALLOWED, newParentId: T.ALLOWED_FOLDER, removeFromAllParents: true },
    renameFile: { fileId: T.IN_ALLOWED, newName: 'x' },
    deleteFile: { fileId: T.IN_ALLOWED, skipTrash: false },
    shareDriveFile: { fileId: T.IN_ALLOWED, role: 'reader', type: 'anyone' },
  };

  it('refuses every write tool, and nothing reaches Drive', async () => {
    rules = { readOnly: true };
    const { drive, writes } = T.fakeDrive();
    const writeTools = Object.entries(DRIVE_TOOL_ACCESS).filter(([, a]) => a.kind === 'write').map(([n]) => n);
    assert.deepEqual(writeTools.sort(), Object.keys(ARGS).sort(), 'a new write tool needs a case here');
    for (const name of writeTools) await refused(call(name, ARGS[name], drive), 'read-only');
    assert.deepEqual(writes, []);
  });

  it('still allows reads', async () => {
    rules = { readOnly: true };
    const { drive } = T.fakeDrive();
    assert.match(await call('getDocumentInfo', { documentId: T.IN_ALLOWED }, drive), /Budget/);
  });
});

describe('Drive rules: listings say what they hid', () => {
  it('filters search results and counts the hidden ones', async () => {
    rules = FOLDER_RULES;
    const { drive } = T.fakeDrive({ listFiles: [T.IN_ALLOWED, T.OUTSIDE, T.IN_BLOCKED] });
    const out = await call('searchDriveFiles', { searchIn: 'both', includeTrashed: false, maxResults: 25 }, drive);
    assert.match(out, /Budget/);
    assert.doesNotMatch(out, /Elsewhere|Salaries/);
    assert.match(out, /2 results hidden by this connection's access rules/);
  });

  it('never answers "no files found" when the rules hid everything', async () => {
    rules = FOLDER_RULES;
    const { drive } = T.fakeDrive({ listFiles: [T.OUTSIDE] });
    const out = await call('searchDriveFiles', { searchIn: 'both', includeTrashed: false, maxResults: 25 }, drive);
    assert.doesNotMatch(out, /No files found/);
    assert.match(out, /1 result hidden/);
  });

  it('refuses listing an out-of-scope folder and filters an allowed one', async () => {
    rules = FOLDER_RULES;
    const { drive } = T.fakeDrive({ listFiles: [T.IN_ALLOWED, T.BLOCKED_FOLDER] });
    await refused(call('listFolderContents', { folderId: T.OUTSIDE_FOLDER, includeSubfolders: true, includeFiles: true, maxResults: 50 }, drive));
    const out = await call('listFolderContents', { folderId: T.ALLOWED_FOLDER, includeSubfolders: true, includeFiles: true, maxResults: 50 }, drive);
    assert.match(out, /Budget/);
    assert.doesNotMatch(out, /Blocked/);
    assert.match(out, /1 result hidden/);
  });

  it('lists only allowed shared drives while an allowlist is set', async () => {
    rules = { allowedSharedDrives: [T.SHARED_DRIVE] };
    const drives = [{ id: T.SHARED_DRIVE, name: 'Team' }, { id: 'OTHERdrive00001', name: 'Finance' }];
    const { drive } = T.fakeDrive({ drives });
    const out = await call('listSharedDrives', { maxResults: 20 }, drive);
    assert.match(out, /Team/);
    assert.doesNotMatch(out, /Finance/);
    assert.match(out, /1 result hidden/);
    // Blocked folders alone never hide a whole drive.
    const c = { rules: { blockedFolders: [T.BLOCKED_FOLDER] } } as any;
    assert.equal(filterSharedDrives(c, drives).kept.length, 2);
  });

  it('filters the change feed; an allowlist hides changes it cannot place', async () => {
    rules = FOLDER_RULES;
    const changes = [
      { fileId: T.IN_ALLOWED, file: { ...T.node(T.IN_ALLOWED) }, time: 't1' },
      { fileId: T.OUTSIDE, file: { ...T.node(T.OUTSIDE) }, time: 't2' },
      { fileId: 'goneFile0000001', removed: true, time: 't3' },
    ];
    const { drive } = T.fakeDrive({ changes });
    const out = await call('listDriveChanges', { pageToken: '1', maxResults: 100 }, drive);
    assert.match(out, /Budget/);
    assert.doesNotMatch(out, /Elsewhere|goneFile/);
    assert.match(out, /2 results hidden/);
    // A blocklist alone keeps a removal it cannot place.
    const c = { rules: { blockedFolders: [T.BLOCKED_FOLDER] }, drive, scope: { cacheKey: 'k', label: 'Google Drive' }, label: 'Google Drive' } as any;
    const { kept } = await filterDriveChanges(c, changes);
    assert.equal(kept.length, 3);
  });
});

describe('Drive rules: the rule store', () => {
  it('refuses every call, reads included, when the rules cannot be read', async () => {
    unavailable = true;
    const { drive } = T.fakeDrive({ listFiles: [T.IN_ALLOWED] });
    await refused(call('getDocumentInfo', { documentId: T.IN_ALLOWED }, drive), 'rules-unavailable');
    await refused(call('searchDriveFiles', { searchIn: 'both', includeTrashed: false, maxResults: 25 }, drive), 'rules-unavailable');
  });

  it('exempt tools ignore the rules entirely', async () => {
    unavailable = true;
    const { drive } = T.fakeDrive();
    const out = await call('listRestEndpoints', {}, drive);
    assert.ok(typeof out === 'string' || typeof out === 'object');
  });
});

describe('Drive rules: REST enforcement', () => {
  it('applies the same table to a REST call, by tool name', async () => {
    rules = { ...FOLDER_RULES, readOnly: true };
    const { drive, writes } = T.fakeDrive();
    const s = session(drive);
    await refused(enforceDriveRest(s, 'renameFile', { fileId: T.IN_ALLOWED, newName: 'x' }), 'read-only');
    await refused(enforceDriveRest(s, 'getDocumentInfo', { documentId: T.OUTSIDE }), 'not-allowed');
    const c = await enforceDriveRest(s, 'getDocumentInfo', { documentId: T.IN_ALLOWED });
    assert.deepEqual(c.rules, rules);
    await refused(enforceDriveRest(s, 'someUnclassifiedTool', {}));
    assert.deepEqual(writes, []);
  });

  it('refuses a REST call when the rules cannot be read', async () => {
    unavailable = true;
    const { drive } = T.fakeDrive();
    await refused(enforceDriveRest(session(drive), 'searchDriveFiles', {}), 'rules-unavailable');
  });
});

// src/__tests__/google-sheets/accessRules.test.ts
// Google Sheets access rules, driven through the real registered tool handlers
// (and the REST enforcement entry point) with a fake Drive tree and a fake
// Sheets client that records every write.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

const toolMap = new Map<string, { execute: (...args: any[]) => any }>();
const FastMCPModule = await import('fastmcp');
const origAddTool = FastMCPModule.FastMCP.prototype.addTool;
FastMCPModule.FastMCP.prototype.addTool = function (tool: any) {
  toolMap.set(tool.name, tool);
  return origAddTool.call(this, tool);
};
await import('../../google-sheets/server.js');
FastMCPModule.FastMCP.prototype.addTool = origAddTool;

const { AccessRuleDenied, requireRules } = await import('../../accessRules/core.js');
const { __clearDriveScopeCache } = await import('../../accessRules/driveScope.js');
const { __setRulesLoaderForTests } = await import('../../google-drive/fileRules.js');
const { SHEETS_TOOL_ACCESS, enforceSheetsRest } = await import('../../google-sheets/accessRules.js');
const { REST_CATALOG } = await import('../../restCatalog.js');
const T = await import('../google-drive/fakeDrive.js');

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

const META = { spreadsheetId: 'x', properties: { title: 'Budget' }, sheets: [{ properties: { sheetId: 0, title: 'Sheet1', index: 0, gridProperties: { rowCount: 10, columnCount: 5 } } }] };

function fakeSheets() {
  const writes: string[] = [];
  const w = (what: string, data: any) => async () => { writes.push(what); return { data }; };
  const sheets: any = {
    spreadsheets: {
      get: async () => ({ data: META }),
      batchUpdate: w('batchUpdate', { replies: [{ addSheet: { properties: { sheetId: 5, title: 'New' } } }] }),
      values: {
        get: async () => ({ data: { range: 'Sheet1!A1:B2', values: [['name', 'v'], ['a', '1']] } }),
        update: w('values.update', { updatedCells: 1, updatedRows: 1, updatedColumns: 1 }),
        append: w('values.append', { updates: { updatedCells: 1, updatedRows: 1 } }),
        clear: w('values.clear', { clearedRange: 'A1:B2' }),
      },
    },
  };
  return { sheets, writes };
}

function setup(listFiles: string[] = []) {
  const d = T.fakeDrive({ listFiles });
  const s = fakeSheets();
  const session = { instanceId: 'inst-sheets', email: 'me@example.com', googleDrive: d.drive, googleSheets: s.sheets };
  const call = (name: string, args: any) => {
    const tool = toolMap.get(name);
    assert.ok(tool, `tool ${name} not registered`);
    return tool.execute(args, { session, log: T.noopLog });
  };
  return { call, session, writes: () => [...d.writes, ...s.writes] };
}

async function refused(p: Promise<unknown>, reason?: string) {
  await assert.rejects(p, (err: any) => {
    assert.ok(err instanceof AccessRuleDenied, `expected AccessRuleDenied, got ${err?.name}: ${err?.message}`);
    if (reason) assert.equal(err.reason, reason);
    return true;
  });
}

describe('Sheets rules: classification', () => {
  it('classifies exactly the tools the server registers', () => {
    assert.deepEqual([...toolMap.keys()].sort(), Object.keys(SHEETS_TOOL_ACCESS).sort());
  });

  it('pairs every catalogued Sheets endpoint with a classified, non-exempt tool', () => {
    const entries = REST_CATALOG.filter((e) => e.service === 'sheets');
    assert.ok(entries.length > 0);
    for (const e of entries) {
      const access = SHEETS_TOOL_ACCESS[e.mcpToolName];
      assert.ok(access, `${e.path} names ${e.mcpToolName}, which is not classified`);
      assert.notEqual(access.kind, 'exempt', e.path);
      if (e.method === 'POST') assert.equal(access.kind, 'write', e.path);
    }
  });
});

describe('Sheets rules: spreadsheets named by ID', () => {
  it('allows a listed spreadsheet wherever it lives, and refuses others', async () => {
    rules = { allowedSpreadsheets: [T.OUTSIDE] };
    const t = setup();
    assert.match(await t.call('getSpreadsheetInfo', { spreadsheetId: T.OUTSIDE }), /Budget/);
    await refused(t.call('readSpreadsheet', { spreadsheetId: T.IN_ALLOWED, range: 'A1:B2', valueRenderOption: 'FORMATTED_VALUE' }), 'not-allowed');
  });

  it('allows a spreadsheet inside an allowed folder, at any depth', async () => {
    rules = { allowedFolders: [T.ALLOWED_FOLDER] };
    const t = setup();
    assert.match(await t.call('readSpreadsheet', { spreadsheetId: T.IN_ALLOWED, range: 'A1:B2', valueRenderOption: 'FORMATTED_VALUE' }), /Row 1/);
    assert.match(await t.call('getSpreadsheetInfo', { spreadsheetId: T.IN_BLOCKED }), /Budget/, 'nested two levels down');
    await refused(t.call('getSpreadsheetInfo', { spreadsheetId: T.OUTSIDE }));
    await refused(t.call('findRowByValue', { spreadsheetId: T.OUTSIDE, searchColumn: 'A', searchValue: 'a' }));
    await refused(t.call('readRowByField', { spreadsheetId: T.OUTSIDE, searchColumn: 'A', searchValue: 'a' }));
    await refused(t.call('inspectSpreadsheetCells', { spreadsheetId: T.OUTSIDE, range: 'A1', maxCells: 10 }));
  });

  it('refuses a spreadsheet Drive cannot see, even though Sheets could open it', async () => {
    rules = { allowedFolders: [T.ALLOWED_FOLDER] };
    const t = setup();
    await refused(t.call('getSpreadsheetInfo', { spreadsheetId: T.GHOST }), 'not-allowed');
  });

  it('refuses writes to an out-of-scope spreadsheet before reaching Google', async () => {
    rules = { allowedFolders: [T.ALLOWED_FOLDER] };
    const t = setup();
    await refused(t.call('writeSpreadsheet', { spreadsheetId: T.OUTSIDE, range: 'A1', values: [['x']], valueInputOption: 'RAW' }));
    await refused(t.call('batchUpdateSpreadsheet', { spreadsheetId: T.OUTSIDE, operations: [{ type: 'freeze', sheetName: 'Sheet1', rows: 1 }] }));
    assert.deepEqual(t.writes(), []);
    await t.call('writeSpreadsheet', { spreadsheetId: T.IN_ALLOWED, range: 'A1', values: [['x']], valueInputOption: 'RAW' });
    assert.deepEqual(t.writes(), ['values.update']);
  });
});

describe('Sheets rules: creating a spreadsheet', () => {
  it('needs a parent inside an allowed folder', async () => {
    rules = { allowedFolders: [T.ALLOWED_FOLDER] };
    const t = setup();
    await refused(t.call('createSpreadsheet', { title: 'x' }));
    await refused(t.call('createSpreadsheet', { title: 'x', parentFolderId: T.OUTSIDE_FOLDER }));
    assert.deepEqual(t.writes(), []);
    assert.match(await t.call('createSpreadsheet', { title: 'x', parentFolderId: T.ALLOWED_FOLDER }), /Successfully created/);
  });

  it('is refused, with the reason, when only spreadsheets are allowed', async () => {
    rules = { allowedSpreadsheets: [T.IN_ALLOWED] };
    const t = setup();
    await assert.rejects(t.call('createSpreadsheet', { title: 'x', parentFolderId: T.ALLOWED_FOLDER }), /allow only specific spreadsheets/);
    assert.deepEqual(t.writes(), []);
  });
});

describe('Sheets rules: spreadsheet name patterns', () => {
  const READ = (id: string) => ({ spreadsheetId: id });

  it('allows a spreadsheet whose title matches a pattern, wherever it lives', async () => {
    rules = { allowedSpreadsheetNames: ['else*'] };
    const t = setup();
    assert.match(await t.call('getSpreadsheetInfo', READ(T.OUTSIDE)), /Budget/, '"Elsewhere" matches, case ignored');
    await refused(t.call('getSpreadsheetInfo', READ(T.IN_ALLOWED)), 'not-allowed');
  });

  it('supports ? for exactly one character', async () => {
    rules = { allowedSpreadsheetNames: ['Budge?'] };
    const t = setup();
    await t.call('getSpreadsheetInfo', READ(T.IN_ALLOWED));
    rules = { allowedSpreadsheetNames: ['Budg?'] };
    await refused(t.call('getSpreadsheetInfo', READ(T.IN_ALLOWED)), 'not-allowed');
  });

  it('combines with folders: either one lets a spreadsheet through', async () => {
    rules = { allowedFolders: [T.ALLOWED_FOLDER], allowedSpreadsheetNames: ['Team *'] };
    const t = setup();
    await t.call('getSpreadsheetInfo', READ(T.IN_ALLOWED));
    await t.call('getSpreadsheetInfo', READ(T.IN_SHARED_DRIVE));
    await refused(t.call('getSpreadsheetInfo', READ(T.OUTSIDE)), 'not-allowed');
  });

  it('blocks by title even when a folder, an ID or a pattern allows it', async () => {
    rules = { allowedFolders: [T.ALLOWED_FOLDER], allowedSpreadsheets: [T.IN_BLOCKED], allowedSpreadsheetNames: ['Sal*'], blockedSpreadsheetNames: ['*salar*'] };
    const t = setup();
    await assert.rejects(t.call('getSpreadsheetInfo', READ(T.IN_BLOCKED)), /blocked name pattern "\*salar\*"/);
    await t.call('getSpreadsheetInfo', READ(T.IN_ALLOWED));
  });

  it('a block list alone leaves every other spreadsheet reachable', async () => {
    rules = { blockedSpreadsheetNames: ['Budget'] };
    const t = setup();
    await refused(t.call('readSpreadsheet', { spreadsheetId: T.IN_ALLOWED, range: 'A1:B2', valueRenderOption: 'FORMATTED_VALUE' }), 'hidden');
    await t.call('getSpreadsheetInfo', READ(T.OUTSIDE));
  });

  it('refuses a spreadsheet Drive cannot see, since its title cannot be checked', async () => {
    const t = setup();
    rules = { blockedSpreadsheetNames: ['Budget'] };
    await refused(t.call('getSpreadsheetInfo', READ(T.GHOST)), 'not-allowed');
    rules = { allowedSpreadsheetNames: ['*e*'] };
    await refused(t.call('getSpreadsheetInfo', READ(T.GHOST)), 'not-allowed');
  });

  it('refuses a blocked write before reaching Google', async () => {
    rules = { blockedSpreadsheetNames: ['Budget'] };
    const t = setup();
    await refused(t.call('writeSpreadsheet', { spreadsheetId: T.IN_ALLOWED, range: 'A1', values: [['x']], valueInputOption: 'RAW' }));
    assert.deepEqual(t.writes(), []);
  });

  it('creates a spreadsheet whose title matches, and refuses one that does not or is blocked', async () => {
    rules = { allowedSpreadsheetNames: ['Report *'], blockedSpreadsheetNames: ['*secret*'] };
    const t = setup();
    await assert.rejects(t.call('createSpreadsheet', { title: 'Notes' }), /does not match an allowed name pattern/);
    await assert.rejects(t.call('createSpreadsheet', { title: 'Report secret' }), /blocked name pattern/);
    assert.deepEqual(t.writes(), []);
    assert.match(await t.call('createSpreadsheet', { title: 'Report Q1' }), /Successfully created/);
  });

  it('checks the title exactly as it is sent to Drive, untrimmed', async () => {
    rules = { allowedSpreadsheetNames: ['Report *'] };
    const t = setup();
    await assert.rejects(t.call('createSpreadsheet', { title: ' Report Q1' }), /does not match an allowed name pattern/);
    rules = { blockedSpreadsheetNames: ['?Report*'] };
    await assert.rejects(t.call('createSpreadsheet', { title: ' Report Q1' }), /blocked name pattern/);
    assert.deepEqual(t.writes(), []);
  });

  it('keeps an allowed ID allowed when name patterns are also set (the allow lists are a union)', async () => {
    rules = { allowedSpreadsheets: [T.GHOST], allowedSpreadsheetNames: ['Budget*'] };
    const t = setup();
    assert.match(await t.call('getSpreadsheetInfo', READ(T.GHOST)), /Budget/, 'named by ID, so no title is needed');
    rules = { allowedSpreadsheets: [T.GHOST], blockedSpreadsheetNames: ['Budget*'] };
    await refused(t.call('getSpreadsheetInfo', READ(T.GHOST)), 'not-allowed');
  });

  it('filters listings by title and counts what it hid', async () => {
    rules = { allowedSpreadsheetNames: ['*e*'], blockedSpreadsheetNames: ['team*'] };
    const t = setup([T.IN_ALLOWED, T.OUTSIDE, T.IN_SHARED_DRIVE]);
    const out = await t.call('listGoogleSheets', { maxResults: 20, searchContent: false, orderBy: 'modifiedTime' });
    assert.match(out, /Budget/);
    assert.match(out, /Elsewhere/);
    assert.doesNotMatch(out, /Team plan/);
    assert.match(out, /1 result hidden/);
  });
});

describe('Sheets rules: read-only', () => {
  const ID = T.IN_ALLOWED;
  const ARGS: Record<string, any> = {
    writeSpreadsheet: { spreadsheetId: ID, range: 'A1', values: [['x']], valueInputOption: 'RAW' },
    appendSpreadsheetRows: { spreadsheetId: ID, range: 'A1', values: [['x']], valueInputOption: 'RAW' },
    clearSpreadsheetRange: { spreadsheetId: ID, range: 'A1' },
    addSpreadsheetSheet: { spreadsheetId: ID, sheetTitle: 'New' },
    updateCellByFieldName: { spreadsheetId: ID, searchColumn: 'A', searchValue: 'a', fieldName: 'v', newValue: '2' },
    batchUpdateSpreadsheet: { spreadsheetId: ID, operations: [{ type: 'freeze', sheetName: 'Sheet1', rows: 1 }] },
    deleteSpreadsheetRowsOrColumns: { spreadsheetId: ID, sheetName: 'Sheet1', dimension: 'ROWS', startIndex: 1, endIndex: 1 },
    createSpreadsheet: { title: 'x', parentFolderId: T.ALLOWED_FOLDER },
  };

  it('refuses every write tool, and nothing reaches Google', async () => {
    rules = { readOnly: true };
    const t = setup();
    const writeTools = Object.entries(SHEETS_TOOL_ACCESS).filter(([, a]) => a.kind === 'write').map(([n]) => n);
    assert.deepEqual(writeTools.sort(), Object.keys(ARGS).sort(), 'a new write tool needs a case here');
    for (const name of writeTools) await refused(t.call(name, ARGS[name]), 'read-only');
    assert.deepEqual(t.writes(), []);
    assert.match(await t.call('getSpreadsheetInfo', { spreadsheetId: ID }), /Budget/, 'reads still work');
  });
});

describe('Sheets rules: listings', () => {
  it('filters listGoogleSheets and says how many were hidden', async () => {
    rules = { allowedFolders: [T.ALLOWED_FOLDER], allowedSpreadsheets: [T.IN_SHARED_DRIVE] };
    const t = setup([T.IN_ALLOWED, T.OUTSIDE, T.IN_SHARED_DRIVE]);
    const out = await t.call('listGoogleSheets', { maxResults: 20, searchContent: false, orderBy: 'modifiedTime' });
    assert.match(out, /Budget/);
    assert.match(out, /Team plan/);
    assert.doesNotMatch(out, /Elsewhere/);
    assert.match(out, /1 result hidden by this connection's access rules/);
  });

  it('never answers "none found" when the rules hid everything', async () => {
    rules = { allowedSpreadsheets: [T.IN_ALLOWED] };
    const t = setup([T.OUTSIDE]);
    const out = await t.call('listGoogleSheets', { maxResults: 20, searchContent: false, orderBy: 'modifiedTime' });
    assert.doesNotMatch(out, /No Google Spreadsheets found/);
    assert.match(out, /1 result hidden/);
  });
});

describe('Sheets rules: rule store and REST', () => {
  it('refuses reads and writes when the rules cannot be read', async () => {
    unavailable = true;
    const t = setup([T.IN_ALLOWED]);
    await refused(t.call('getSpreadsheetInfo', { spreadsheetId: T.IN_ALLOWED }), 'rules-unavailable');
    await refused(t.call('listGoogleSheets', { maxResults: 20, searchContent: false, orderBy: 'modifiedTime' }), 'rules-unavailable');
    await refused(enforceSheetsRest(t.session, 'readSpreadsheet', { spreadsheetId: T.IN_ALLOWED }), 'rules-unavailable');
  });

  it('applies the same table to a REST call, by tool name', async () => {
    rules = { allowedFolders: [T.ALLOWED_FOLDER], readOnly: true };
    const t = setup();
    await refused(enforceSheetsRest(t.session, 'clearSpreadsheetRange', { spreadsheetId: T.IN_ALLOWED, range: 'A1' }), 'read-only');
    await refused(enforceSheetsRest(t.session, 'readSpreadsheet', { spreadsheetId: T.OUTSIDE }), 'not-allowed');
    await enforceSheetsRest(t.session, 'readSpreadsheet', { spreadsheetId: T.IN_ALLOWED });
  });
});

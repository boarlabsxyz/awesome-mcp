// src/__tests__/google-slides/accessRules.test.ts
// Google Slides access rules, driven through the real registered tool handlers
// (and the REST enforcement entry point) with a fake Drive tree and a fake
// Slides client that records every write.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

const toolMap = new Map<string, { execute: (...args: any[]) => any }>();
const FastMCPModule = await import('fastmcp');
const origAddTool = FastMCPModule.FastMCP.prototype.addTool;
FastMCPModule.FastMCP.prototype.addTool = function (tool: any) {
  toolMap.set(tool.name, tool);
  return origAddTool.call(this, tool);
};
await import('../../google-slides/server.js');
FastMCPModule.FastMCP.prototype.addTool = origAddTool;

const { AccessRuleDenied, requireRules } = await import('../../accessRules/core.js');
const { __clearDriveScopeCache } = await import('../../accessRules/driveScope.js');
const { __setRulesLoaderForTests } = await import('../../google-drive/fileRules.js');
const { SLIDES_TOOL_ACCESS, enforceSlidesRest } = await import('../../google-slides/accessRules.js');
const { SLIDES_WRITE_ROUTES } = await import('../../google-slides/restRoutes.js');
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

function fakeSlides() {
  const writes: string[] = [];
  const slides: any = {
    presentations: {
      get: async () => ({ data: { presentationId: 'p', title: 'Deck', slides: [], revisionId: 'r1' } }),
      create: async () => { writes.push('create'); return { data: { presentationId: 'new', title: 'New' } }; },
      batchUpdate: async () => { writes.push('batchUpdate'); return { data: { replies: [{}], writeControl: { requiredRevisionId: 'r2' } } }; },
      pages: {
        get: async () => ({ data: { objectId: 'pg', pageElements: [] } }),
        getThumbnail: async () => ({ data: { contentUrl: 'https://thumb', width: 1, height: 1 } }),
      },
    },
  };
  return { slides, writes };
}

function setup() {
  const d = T.fakeDrive();
  const s = fakeSlides();
  const session = { instanceId: 'inst-slides', email: 'me@example.com', googleDrive: d.drive, googleSlides: s.slides };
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

describe('Slides rules: classification', () => {
  it('classifies exactly the tools the server registers', () => {
    assert.deepEqual([...toolMap.keys()].sort(), Object.keys(SLIDES_TOOL_ACCESS).sort());
  });

  it('pairs every catalogued Slides endpoint with a classified, non-exempt tool', () => {
    const entries = REST_CATALOG.filter((e) => e.service === 'slides');
    assert.ok(entries.length > 0);
    for (const e of entries) {
      const access = SLIDES_TOOL_ACCESS[e.mcpToolName];
      assert.ok(access, `${e.path} names ${e.mcpToolName}, which is not classified`);
      assert.notEqual(access.kind, 'exempt', e.path);
    }
    for (const route of SLIDES_WRITE_ROUTES) assert.equal(SLIDES_TOOL_ACCESS[route.tool]?.kind, 'write', route.path);
  });
});

describe('Slides rules: presentations named by ID', () => {
  it('allows a presentation inside an allowed folder and refuses one outside', async () => {
    rules = { allowedFolders: [T.ALLOWED_FOLDER] };
    const t = setup();
    assert.match(await t.call('getPresentation', { presentationId: T.DECK_IN_ALLOWED }), /Deck/);
    await refused(t.call('getPresentation', { presentationId: T.OUTSIDE }), 'not-allowed');
    await refused(t.call('getPage', { presentationId: T.OUTSIDE, pageObjectId: 'pg' }));
    await refused(t.call('getPageThumbnail', { presentationId: T.OUTSIDE, pageObjectId: 'pg', thumbnailSize: 'MEDIUM' }));
    await refused(t.call('listPresentationComments', { presentationId: T.OUTSIDE }));
    await refused(t.call('getPresentation', { presentationId: T.GHOST }), 'not-allowed');
  });

  it('refuses a batch update to an out-of-scope presentation before reaching Google', async () => {
    rules = { allowedFolders: [T.ALLOWED_FOLDER] };
    const t = setup();
    await refused(t.call('batchUpdatePresentation', { presentationId: T.OUTSIDE, requests: [{ createSlide: {} }] }));
    assert.deepEqual(t.writes(), []);
    await t.call('batchUpdatePresentation', { presentationId: T.DECK_IN_ALLOWED, requests: [{ createSlide: {} }] });
    assert.deepEqual(t.writes(), ['batchUpdate']);
  });

  it('refuses createPresentation under a folder allowlist, saying why', async () => {
    rules = { allowedFolders: [T.ALLOWED_FOLDER] };
    const t = setup();
    await assert.rejects(t.call('createPresentation', { title: 'x' }), /always created in My Drive root/);
    assert.deepEqual(t.writes(), []);
  });

  it('lets an unrestricted connection create', async () => {
    const t = setup();
    await t.call('createPresentation', { title: 'x' });
    assert.deepEqual(t.writes(), ['create']);
  });
});

describe('Slides rules: read-only', () => {
  it('refuses every write tool, and nothing reaches Google', async () => {
    rules = { readOnly: true };
    const t = setup();
    const ARGS: Record<string, any> = {
      createPresentation: { title: 'x' },
      batchUpdatePresentation: { presentationId: T.DECK_IN_ALLOWED, requests: [{ createSlide: {} }] },
    };
    const writeTools = Object.entries(SLIDES_TOOL_ACCESS).filter(([, a]) => a.kind === 'write').map(([n]) => n);
    assert.deepEqual(writeTools.sort(), Object.keys(ARGS).sort(), 'a new write tool needs a case here');
    for (const name of writeTools) await refused(t.call(name, ARGS[name]), 'read-only');
    assert.deepEqual(t.writes(), []);
    assert.match(await t.call('getPresentation', { presentationId: T.DECK_IN_ALLOWED }), /Deck/, 'reads still work');
  });
});

describe('Slides rules: rule store and REST', () => {
  it('refuses when the rules cannot be read', async () => {
    unavailable = true;
    const t = setup();
    await refused(t.call('getPresentation', { presentationId: T.DECK_IN_ALLOWED }), 'rules-unavailable');
    await refused(enforceSlidesRest(t.session, 'getPresentation', { presentationId: T.DECK_IN_ALLOWED }), 'rules-unavailable');
  });

  it('applies the same table to a REST call, by tool name', async () => {
    rules = { allowedFolders: [T.ALLOWED_FOLDER], readOnly: true };
    const t = setup();
    await refused(enforceSlidesRest(t.session, 'batchUpdatePresentation', { presentationId: T.DECK_IN_ALLOWED, requests: [] }), 'read-only');
    await refused(enforceSlidesRest(t.session, 'getPage', { presentationId: T.OUTSIDE }), 'not-allowed');
    await enforceSlidesRest(t.session, 'getPage', { presentationId: T.DECK_IN_ALLOWED });
  });
});

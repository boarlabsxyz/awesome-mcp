// src/__tests__/hubspot/accessRules.tools.test.ts
// HubSpot access rules through the real tool handlers: every tool is
// classified, read-only refuses every write before HubSpot is called, an
// unreadable rule store refuses, and the object / owner / pipeline rules
// refuse addressed records and filter listings with a hidden count. HubSpot
// is a fake fetch; the rules come in through the hubspotRulesSource seam.
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import { AccessRuleDenied, type RulesState } from '../../accessRules/core.js';
import { HUBSPOT_TOOL_ACCESS, type HubSpotAccessRules } from '../../hubspot/accessRules.js';
import { HubSpotClient } from '../../hubspot/apiHelpers.js';
import {
  RULED_CLIENT_PASSTHROUGH,
  RuledHubSpotClient,
  clearHubSpotRuleCaches,
  hubspotRulesSource,
} from '../../hubspot/ruledClient.js';
import { REST_CATALOG } from '../../restCatalog.js';

const tools = new Map<string, any>();
const FastMCPModule = await import('fastmcp');
const origAddTool = FastMCPModule.FastMCP.prototype.addTool;
FastMCPModule.FastMCP.prototype.addTool = function (tool: any) {
  tools.set(tool.name, tool);
  return origAddTool.call(this, tool);
};
await import('../../hubspot/server.js');
FastMCPModule.FastMCP.prototype.addTool = origAddTool;

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const log = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const session = { hubspotAccessToken: 'hs-token', instanceId: 'inst-hs-1', email: 'u@example.com' };

// ---------------------------------------------------------------------------
// Fake HubSpot
// ---------------------------------------------------------------------------

const OWNERS = [
  { id: '101', email: 'rep@co.com', userId: 9001, teams: [{ id: '7', name: 'EMEA sales' }] },
  { id: '102', email: 'other@co.com', userId: 9002, teams: [{ id: '8', name: 'US' }] },
  { id: '103', email: 'emea2@co.com', userId: 9003, teams: [{ id: '7', name: 'EMEA sales' }] },
];
const DEAL_PIPES = [
  { id: 'default', label: 'Sales', stages: [{ id: 'appointmentscheduled', displayOrder: 0 }] },
  { id: '555', label: 'Enterprise', stages: [{ id: 'ent1', displayOrder: 0 }] },
];
const TICKET_PIPES = [
  { id: '0', label: 'Support', stages: [{ id: '1', metadata: { ticketState: 'OPEN' } }] },
];
/** Records by `${type}/${id}`. */
const RECORDS: Record<string, Record<string, unknown>> = {
  'companies/c-ok': { name: 'Visible Co', hubspot_owner_id: '101' },
  'companies/c-hidden': { name: 'Hidden Co', hubspot_owner_id: '102' },
  'companies/c-unowned': { name: 'Nobody Co' },
  'deals/d-ent': { dealname: 'Big', pipeline: '555', hubspot_owner_id: '101' },
  'deals/d-sales': { dealname: 'Small', pipeline: 'default', hubspot_owner_id: '101' },
  'notes/n-ok': { hs_note_body: 'hi', hubspot_owner_id: '101' },
  'notes/n-hidden': { hs_note_body: 'secret', hubspot_owner_id: '102' },
};

type Call = { method: string; url: string; body: any };
let calls: Call[] = [];
/** Per-test overrides, consulted first. */
let override: ((c: Call) => { status?: number; body?: unknown } | undefined) | undefined;
const realFetch = globalThis.fetch;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function fakeHubSpot(c: Call): Response {
  const o = override?.(c);
  if (o) return json(o.status ?? 200, o.body ?? {});
  const path = new URL(c.url).pathname;
  if (path === '/crm/v3/owners') return json(200, { results: OWNERS });
  if (path === '/crm/v3/pipelines/deals') return json(200, { results: DEAL_PIPES });
  if (path === '/crm/v3/pipelines/tickets') return json(200, { results: TICKET_PIPES });
  const rec = /^\/crm\/v3\/objects\/(\w+)\/([\w-]+)$/.exec(path);
  if (rec && c.method === 'GET') {
    const props = RECORDS[`${rec[1]}/${rec[2]}`];
    if (!props) return json(404, { message: 'not found' });
    const wanted = new URL(c.url).searchParams.get('properties')?.split(',');
    const out = wanted ? Object.fromEntries(wanted.map(k => [k, props[k] ?? null])) : props;
    return json(200, { id: rec[2], properties: out });
  }
  if (rec && c.method === 'PATCH') return json(200, { id: rec[2], properties: c.body?.properties ?? {} });
  if (/^\/crm\/v3\/objects\/\w+$/.test(path) && c.method === 'POST') return json(201, { id: 'new-1', properties: c.body?.properties ?? {} });
  if (path.includes('/associations/default/')) return json(200, {});
  return json(200, {});
}

function installFetch(): void {
  globalThis.fetch = (async (url: any, init: any = {}) => {
    const c: Call = { method: init.method ?? 'GET', url: String(url), body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(c);
    return fakeHubSpot(c);
  }) as typeof fetch;
}

const realLoad = hubspotRulesSource.load;
function useRules(rules: HubSpotAccessRules | undefined): void {
  hubspotRulesSource.load = async () => ({ status: 'loaded', rules } as RulesState<HubSpotAccessRules>);
}
function useUnreadableStore(): void {
  hubspotRulesSource.load = async () => ({ status: 'unavailable', detail: 'db down' });
}

beforeEach(() => {
  calls = [];
  override = undefined;
  clearHubSpotRuleCaches();
  installFetch();
});
afterEach(() => {
  globalThis.fetch = realFetch;
  hubspotRulesSource.load = realLoad;
});

const run = (name: string, args: Record<string, unknown>) => tools.get(name).execute(args, { log, session });

async function refused(p: Promise<unknown>, reason: string, pattern?: RegExp): Promise<AccessRuleDenied> {
  let caught: unknown;
  try { await p; } catch (err) { caught = err; }
  assert.ok(caught instanceof AccessRuleDenied, `expected AccessRuleDenied, got ${caught}`);
  assert.equal((caught as AccessRuleDenied).reason, reason, (caught as Error).message);
  if (pattern) assert.match((caught as Error).message, pattern);
  return caught as AccessRuleDenied;
}


// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

describe('HubSpot tool classification', () => {
  it('classifies every registered tool, and lists no tool that is not registered', () => {
    const registered = [...tools.keys()].sort();
    assert.deepEqual(registered, Object.keys(HUBSPOT_TOOL_ACCESS).sort());
  });

  it('agrees with each tool\'s readOnlyHint', () => {
    for (const [name, access] of Object.entries(HUBSPOT_TOOL_ACCESS)) {
      if (access === 'exempt') continue;
      assert.equal(tools.get(name).annotations?.readOnlyHint, access === 'read', `${name} is classified ${access}`);
    }
  });

  it('classifies the tool behind every HubSpot REST endpoint', () => {
    const entries = REST_CATALOG.filter(e => e.service === 'hubspot');
    assert.ok(entries.length > 30);
    for (const e of entries) {
      const access = (HUBSPOT_TOOL_ACCESS as Record<string, string>)[e.mcpToolName ?? ''];
      assert.ok(access === 'read' || access === 'write', `${e.method} ${e.path} → ${e.mcpToolName} is unclassified`);
      if (e.method === 'GET') assert.equal(access, 'read', `${e.path} is a GET but ${e.mcpToolName} is a write`);
    }
  });

  it('every HubSpotClient method is overridden by RuledHubSpotClient or listed as a passthrough with a reason', () => {
    // `request` is TypeScript-private: the transport every method goes through, unreachable from a caller.
    const base = Object.getOwnPropertyNames(HubSpotClient.prototype).filter(n => n !== 'constructor' && n !== 'request');
    const ruled = new Set(Object.getOwnPropertyNames(RuledHubSpotClient.prototype));
    const holes = base.filter(n => !ruled.has(n) && !(n in RULED_CLIENT_PASSTHROUGH));
    assert.deepEqual(holes, [], `HubSpotClient methods that skip the access rules: ${holes.join(', ')}`);
    for (const n of Object.keys(RULED_CLIENT_PASSTHROUGH)) {
      assert.ok(base.includes(n), `stale passthrough entry ${n}`);
      assert.ok(!ruled.has(n), `${n} is overridden; drop it from RULED_CLIENT_PASSTHROUGH`);
    }
  });

  it('no tool or HubSpot REST handler builds an unruled client', () => {
    const server = readFileSync(resolve(REPO_ROOT, 'src/hubspot/server.ts'), 'utf8');
    assert.doesNotMatch(server, /withHubSpotClient\(|getHubSpotClient\(|new HubSpotClient\(/);
    const web = readFileSync(resolve(REPO_ROOT, 'src/website/webServer.ts'), 'utf8');
    const block = web.slice(web.indexOf('// === HubSpot ==='), web.indexOf('// === Redmine ==='))
      .split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
    assert.ok(block.length > 1000);
    assert.doesNotMatch(block, /withHubSpotClient\(|getHubSpotClient\(|new HubSpotClient\(/);
    assert.match(block, /openRuledHubSpotClient\(/);
  });
});

// ---------------------------------------------------------------------------
// Read-only and an unreadable store
// ---------------------------------------------------------------------------

describe('read-only and fail-closed loading', () => {
  it('read-only refuses every write tool before any HubSpot request', async () => {
    useRules({ readOnly: true });
    const writes = Object.entries(HUBSPOT_TOOL_ACCESS).filter(([, a]) => a === 'write').map(([n]) => n);
    assert.equal(writes.length, 21);
    for (const name of writes) {
      await refused(run(name, {}), 'read-only', new RegExp(name));
    }
    assert.equal(calls.length, 0);
  });

  it('read-only leaves reads working', async () => {
    useRules({ readOnly: true });
    const out = await run('getCompany', { companyId: 'c-ok' });
    assert.match(out, /Visible Co/);
  });

  it('an unreadable rule store refuses reads and writes, without calling HubSpot', async () => {
    useUnreadableStore();
    await refused(run('getCompany', { companyId: 'c-ok' }), 'rules-unavailable', /temporary/);
    await refused(run('createNote', { body: 'x' }), 'rules-unavailable');
    assert.equal(calls.length, 0);
  });

  it('no stored rules leaves the connector unrestricted (no extra requests)', async () => {
    useRules(undefined);
    assert.match(await run('getCompany', { companyId: 'c-hidden' }), /Hidden Co/);
    assert.equal(calls.length, 1);
  });
});

// ---------------------------------------------------------------------------
// Allowed object types
// ---------------------------------------------------------------------------

describe('allowedObjects', () => {
  beforeEach(() => useRules({ allowedObjects: ['contacts', 'deals', 'notes'] }));

  it('refuses a tool on a type not on the list, before HubSpot', async () => {
    await refused(run('getCompany', { companyId: 'c-ok' }), 'not-allowed', /companies are not among/);
    await refused(run('searchCompanies', { query: 'a', limit: 10 }), 'not-allowed');
    await refused(run('createTicket', { subject: 's', pipeline: '0', pipelineStage: '1' }), 'not-allowed');
    assert.equal(calls.length, 0);
  });

  it('refuses property metadata and pipelines of a disallowed type', async () => {
    await refused(run('getProperty', { objectType: 'companies', propertyName: 'name' }), 'not-allowed');
    await refused(run('listPipelines', { objectType: 'tickets' }), 'not-allowed');
    assert.equal(calls.length, 0);
    assert.match(await run('getProperty', { objectType: 'deals', propertyName: 'amount' }), /Property/);
  });

  it('refuses an activity attached to a disallowed type, before creating it', async () => {
    await refused(run('createNote', { body: 'x', associateToObjectType: 'companies', associateToObjectId: 'c-ok' }), 'not-allowed');
    assert.equal(calls.length, 0);
  });

  it('refuses the conversations inbox (not a record type the rules describe)', async () => {
    await refused(run('getRecentConversations', { limit: 5 }), 'not-allowed', /getTicketConversationThreads/);
  });

  it('drops activity types that are not allowed from a company timeline, and counts them', async () => {
    useRules({ allowedObjects: ['companies', 'notes'] });
    override = c => {
      if (c.url.includes('/associations/engagements')) return { body: { results: [{ toObjectId: 1 }, { toObjectId: 2 }, { toObjectId: 3 }] } };
      const m = /\/engagements\/v1\/engagements\/(\d+)/.exec(c.url);
      if (m) {
        const type = { 1: 'NOTE', 2: 'EMAIL', 3: 'WHATS_APP' }[m[1] as '1' | '2' | '3'];
        return { body: { engagement: { id: Number(m[1]), type }, metadata: { body: `body ${m[1]}`, subject: 'mail' } } };
      }
      return undefined;
    };
    const out = await run('getCompanyActivity', { companyId: 'c-ok' });
    assert.match(out, /Found 1 activity/);
    assert.match(out, /body 1/);
    assert.doesNotMatch(out, /mail|body 2|body 3/);
    assert.match(out, /2 activities were hidden by this connection's access rules/);
  });

  it('allows a listed type through', async () => {
    assert.match(await run('getDeal', { dealId: 'd-ent' }), /Big/);
  });
});

// ---------------------------------------------------------------------------
// Allowed owners and teams
// ---------------------------------------------------------------------------

describe('allowedOwners / allowedTeams', () => {
  beforeEach(() => useRules({ allowedOwners: ['rep@co.com'], allowedTeams: ['EMEA sales'] }));

  it('reads an allowed owner\'s record and refuses another owner\'s or an unowned one by ID', async () => {
    assert.match(await run('getCompany', { companyId: 'c-ok' }), /Visible Co/);
    await refused(run('getCompany', { companyId: 'c-hidden' }), 'hidden', /company c-hidden is outside/);
    await refused(run('getCompany', { companyId: 'c-unowned' }), 'hidden', /no owner/);
    // The hidden record's data was read only as its owner property.
    const hiddenReads = calls.filter(c => c.url.includes('/companies/c-hidden'));
    assert.ok(hiddenReads.every(c => new URL(c.url).searchParams.get('properties') === 'hubspot_owner_id'));
  });

  it('narrows a search upstream to the allowed owners and still post-filters, reporting the hidden count', async () => {
    override = c => c.url.endsWith('/companies/search')
      ? { body: { total: 2, results: [
        { id: 'c-ok', properties: { name: 'Visible Co', hubspot_owner_id: '101' } },
        { id: 'c-x', properties: { name: 'Leaked Co', hubspot_owner_id: '102' } },
      ] } }
      : undefined;
    const out = await run('searchCompanies', { query: 'co', limit: 10 });
    const search = calls.find(c => c.url.endsWith('/companies/search'))!;
    assert.deepEqual(search.body.filterGroups, [{ filters: [{ propertyName: 'hubspot_owner_id', operator: 'IN', values: ['101', '103'] }] }]);
    assert.ok(search.body.properties.includes('hubspot_owner_id'));
    assert.match(out, /Visible Co/);
    assert.doesNotMatch(out, /Leaked Co/);
    assert.match(out, /1 company was hidden/);
    assert.match(out, /neither listed nor counted/);
  });

  it('refuses updating, deleting or attaching to a record outside the rules', async () => {
    await refused(run('updateCompany', { companyId: 'c-hidden', properties: { name: 'x' } }), 'hidden');
    await refused(run('deleteEngagement', { engagementType: 'notes', engagementId: 'n-hidden' }), 'hidden');
    await refused(run('createNote', { body: 'x', ownerId: '101', associateToObjectType: 'companies', associateToObjectId: 'c-hidden' }), 'hidden');
    assert.equal(calls.filter(c => c.method !== 'GET').length, 0, 'nothing was written');
  });

  it('refuses creating an unowned record or one owned outside the set, and reassigning to them', async () => {
    await refused(run('createDeal', { dealname: 'x' }), 'not-allowed', /hubspot_owner_id/);
    await refused(run('createDeal', { dealname: 'x', properties: { hubspot_owner_id: '102' } }), 'not-allowed', /owner 102/);
    await refused(run('updateCompany', { companyId: 'c-ok', properties: { hubspot_owner_id: '102' } }), 'not-allowed');
    await refused(run('createNote', { body: 'x' }), 'not-allowed', /hubspot_owner_id/);
    assert.equal(calls.filter(c => c.method !== 'GET').length, 0);
  });

  it('creates an activity owned by an allowed owner and attaches it to a visible record', async () => {
    const out = await run('createNote', { body: 'x', ownerId: '103', associateToObjectType: 'companies', associateToObjectId: 'c-ok' });
    assert.match(out, /Attached to companies c-ok/);
    const create = calls.find(c => c.method === 'POST' && c.url.endsWith('/crm/v3/objects/notes'))!;
    assert.equal(create.body.properties.hubspot_owner_id, '103');
  });

  it('a create whose dedupe matches only a hidden record creates nothing and shows nothing', async () => {
    override = c => c.url.endsWith('/companies/search')
      ? { body: { total: 1, results: [{ id: 'c-hidden', properties: { name: 'Hidden Co', hubspot_owner_id: '102' } }] } }
      : undefined;
    const err = await refused(run('createCompany', { name: 'Hidden Co', properties: { hubspot_owner_id: '101' } }), 'hidden', /already exists/);
    assert.doesNotMatch(err.message, /c-hidden/);
    const search = calls.find(c => c.url.endsWith('/companies/search'))!;
    assert.equal(search.body.filterGroups.length, 1, 'the dedupe search is not narrowed');
    assert.equal(search.body.filterGroups[0].filters.length, 1);
    assert.equal(calls.filter(c => c.method === 'POST' && c.url.endsWith('/crm/v3/objects/companies')).length, 0);
  });

  it('an owner entry that matches nobody refuses (fail closed)', async () => {
    useRules({ allowedOwners: ['ghost@co.com'] });
    await refused(run('getCompany', { companyId: 'c-ok' }), 'not-allowed', /ghost@co\.com/);
  });

  it('an owners list HubSpot will not return refuses as rules-unavailable, naming the scope', async () => {
    override = c => c.url.includes('/crm/v3/owners')
      ? { status: 403, body: { category: 'MISSING_SCOPES', message: 'requires any of [crm.objects.owners.read]' } }
      : undefined;
    await refused(run('getCompany', { companyId: 'c-ok' }), 'rules-unavailable', /crm\.objects\.owners\.read/);
  });

  it('caches the owners list per connection', async () => {
    await run('getCompany', { companyId: 'c-ok' });
    await run('getCompany', { companyId: 'c-ok' });
    assert.equal(calls.filter(c => c.url.includes('/crm/v3/owners')).length, 1);
  });
});

// ---------------------------------------------------------------------------
// Allowed pipelines
// ---------------------------------------------------------------------------

describe('allowedPipelines', () => {
  beforeEach(() => useRules({ allowedPipelines: ['Enterprise'] }));

  it('reads a deal in an allowed pipeline and refuses one outside it by ID', async () => {
    assert.match(await run('getDeal', { dealId: 'd-ent' }), /Big/);
    await refused(run('getDeal', { dealId: 'd-sales', properties: ['dealname'] }), 'hidden', /pipeline \(default\)/);
  });

  it('lists only allowed pipelines, saying how many it hid', async () => {
    const out = await run('listPipelines', { objectType: 'deals' });
    assert.match(out, /Enterprise/);
    assert.doesNotMatch(out, /Sales/);
    assert.match(out, /1 deal pipeline was hidden/);
  });

  it('refuses creating or moving a deal into a disallowed pipeline or stage', async () => {
    await refused(run('createDeal', { dealname: 'x' }), 'not-allowed', /pipeline default/);
    await refused(run('createDeal', { dealname: 'x', properties: { dealstage: 'appointmentscheduled' } }), 'not-allowed', /stage appointmentscheduled/);
    await refused(run('updateDeal', { dealId: 'd-ent', properties: { pipeline: 'default' } }), 'not-allowed');
    await refused(run('updateDeal', { dealId: 'd-ent', properties: { dealstage: 'appointmentscheduled' } }), 'not-allowed');
    assert.equal(calls.filter(c => c.method !== 'GET').length, 0);
    assert.match(await run('createDeal', { dealname: 'ok', properties: { pipeline: '555', dealstage: 'ent1' } }), /Created deal/);
  });

  it('filters a company\'s deals and reports the hidden count', async () => {
    override = c => {
      if (c.url.includes('/associations/deals')) return { body: { results: [{ toObjectId: 'd-ent' }, { toObjectId: 'd-sales' }] } };
      if (c.url.endsWith('/deals/batch/read')) {
        assert.ok(c.body.properties.includes('pipeline'));
        return { body: { results: [
          { id: 'd-ent', properties: { dealname: 'Big', pipeline: '555' } },
          { id: 'd-sales', properties: { dealname: 'Small', pipeline: 'default' } },
        ] } };
      }
      return undefined;
    };
    const out = await run('getCompanyDeals', { companyId: 'c-ok', limit: 25 });
    assert.match(out, /Big/);
    assert.doesNotMatch(out, /Small/);
    assert.match(out, /1 deal was hidden/);
  });

  it('hides tickets outside the allowed pipelines (the list names only a deal pipeline)', async () => {
    override = c => c.url.endsWith('/tickets/search')
      ? { body: { total: 0, results: [{ id: 't1', properties: { subject: 'Help', hs_pipeline: '0' } }] } }
      : undefined;
    const out = await run('getTickets', { criteria: 'default', limit: 5, maxRetries: 0, retryDelay: 0 });
    assert.doesNotMatch(out, /Help/);
    assert.match(out, /No tickets visible to this connection/);
  });

  it('refuses creating a pipeline, and renaming one allowed only by its label', async () => {
    await refused(run('createPipeline', { objectType: 'deals', label: 'New', stages: [{ label: 's', probability: 0.5 }] }), 'not-allowed');
    await refused(run('updatePipeline', { objectType: 'deals', pipelineId: '555', label: 'Renamed' }), 'not-allowed', /renaming/);
    await refused(run('createPipelineStage', { objectType: 'deals', pipelineId: 'default', label: 's', probability: 0.1 }), 'hidden');
    assert.equal(calls.filter(c => c.method !== 'GET').length, 0);
  });

  it('a pipeline entry that matches nothing refuses (fail closed)', async () => {
    useRules({ allowedPipelines: ['Nope'] });
    await refused(run('getDeal', { dealId: 'd-ent' }), 'not-allowed', /"nope" matched no/);
  });
});

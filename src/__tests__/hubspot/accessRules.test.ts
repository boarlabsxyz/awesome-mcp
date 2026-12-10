// src/__tests__/hubspot/accessRules.test.ts
// The pure half of the HubSpot access rules: name → ID resolution (and its
// fail-closed refusals), record decisions, search narrowing, and the note a
// filtered listing carries.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { AccessRuleDenied } from '../../accessRules/core.js';
import {
  filterRecords,
  gateProperties,
  hasRecordScope,
  isObjectAllowed,
  narrowSearchBody,
  pipelineOfStage,
  recordDenial,
  renameKeepsPipelineAllowed,
  resolveOwnerIds,
  resolvePipelines,
  scopeFilters,
  withRulesNote,
  engagementObjectFromLegacy,
} from '../../hubspot/accessRules.js';

const OWNERS = [
  { id: '101', email: 'Rep@Co.com', userId: 9001, teams: [{ id: '7', name: 'EMEA sales' }] },
  { id: '102', email: 'other@co.com', userId: 9002, teams: [{ id: '8', name: 'US' }] },
  { id: '103', email: 'emea2@co.com', userId: 9003, teams: [{ id: '7', name: 'EMEA sales' }] },
];
const DEAL_PIPES = [
  { id: 'default', label: 'Sales', stages: [{ id: 'appointmentscheduled' }] },
  { id: '555', label: 'Enterprise', stages: [{ id: 'ent1' }] },
];
const TICKET_PIPES = [{ id: '0', label: 'Support', stages: [{ id: '1' }] }];

describe('resolveOwnerIds', () => {
  it('matches owners by email, owner ID or user ID, case-insensitively', () => {
    assert.deepEqual([...resolveOwnerIds({ allowedOwners: ['rep@co.com'] }, OWNERS)], ['101']);
    assert.deepEqual([...resolveOwnerIds({ allowedOwners: ['102'] }, OWNERS)], ['102']);
    // A listUsers user ID maps to that user's owner ID.
    assert.deepEqual([...resolveOwnerIds({ allowedOwners: ['9003'] }, OWNERS)], ['103']);
  });

  it('adds every member of a team named by name or ID', () => {
    assert.deepEqual([...resolveOwnerIds({ allowedTeams: ['emea SALES'] }, OWNERS)].sort(), ['101', '103']);
    assert.deepEqual([...resolveOwnerIds({ allowedOwners: ['other@co.com'], allowedTeams: ['7'] }, OWNERS)].sort(), ['101', '102', '103']);
  });

  it('refuses (fail closed) when an entry matches nothing, naming the entry', () => {
    assert.throws(
      () => resolveOwnerIds({ allowedOwners: ['rep@co.com', 'ghost@co.com'] }, OWNERS),
      (err: unknown) => err instanceof AccessRuleDenied && err.reason === 'not-allowed' && /ghost@co\.com/.test(err.message),
    );
    assert.throws(() => resolveOwnerIds({ allowedTeams: ['APAC'] }, OWNERS), /Allowed teams "apac"/);
  });
});

describe('resolvePipelines', () => {
  it('matches by ID or label across deals and tickets', () => {
    const r = resolvePipelines({ allowedPipelines: ['enterprise', '0'] }, DEAL_PIPES, TICKET_PIPES);
    assert.deepEqual([...r.deals], ['555']);
    assert.deepEqual([...r.tickets], ['0']);
  });

  it('is an allowlist over both types: naming only deal pipelines hides every ticket', () => {
    const r = resolvePipelines({ allowedPipelines: ['Sales'] }, DEAL_PIPES, TICKET_PIPES);
    assert.deepEqual([...r.deals], ['default']);
    assert.equal(r.tickets.size, 0);
  });

  it('refuses an entry that matches no pipeline', () => {
    assert.throws(() => resolvePipelines({ allowedPipelines: ['Sales', 'Nope'] }, DEAL_PIPES, TICKET_PIPES), /"nope" matched no deal or ticket pipeline/);
  });

  it('finds the pipeline of a stage, and keeps a renamed pipeline only when its ID or new label is listed', () => {
    const r = resolvePipelines({ allowedPipelines: ['Sales'] }, DEAL_PIPES, TICKET_PIPES);
    assert.equal(pipelineOfStage(r, 'deals', 'ENT1'), '555');
    assert.equal(pipelineOfStage(r, 'deals', 'nope'), undefined);
    assert.equal(renameKeepsPipelineAllowed({ allowedPipelines: ['Sales'] }, 'default', 'Renamed'), false);
    assert.equal(renameKeepsPipelineAllowed({ allowedPipelines: ['default'] }, 'default', 'Renamed'), true);
    assert.equal(renameKeepsPipelineAllowed({ allowedPipelines: ['Sales', 'Renamed'] }, 'default', 'renamed'), true);
  });
});

describe('record decisions', () => {
  const scope = { ownerIds: new Set(['101']), pipelineIds: new Set(['555']) };

  it('needs the owner property, plus the pipeline property for deals and tickets', () => {
    assert.deepEqual(gateProperties('companies', scope), ['hubspot_owner_id']);
    assert.deepEqual(gateProperties('deals', scope), ['hubspot_owner_id', 'pipeline']);
    assert.deepEqual(gateProperties('tickets', scope), ['hubspot_owner_id', 'hs_pipeline']);
    assert.deepEqual(gateProperties('deals', {}), []);
  });

  it('refuses unowned records, other owners, other pipelines, and an unreadable pipeline', () => {
    assert.equal(recordDenial('deals', { hubspot_owner_id: '101', pipeline: '555' }, scope), null);
    assert.match(recordDenial('deals', { pipeline: '555' }, scope)!, /no owner/);
    assert.match(recordDenial('deals', { hubspot_owner_id: '102', pipeline: '555' }, scope)!, /owner/);
    assert.match(recordDenial('deals', { hubspot_owner_id: '101', pipeline: 'default' }, scope)!, /pipeline \(default\)/);
    assert.match(recordDenial('deals', { hubspot_owner_id: '101' }, scope)!, /could not be read/);
    // The pipeline rule does not apply to companies.
    assert.equal(recordDenial('companies', { hubspot_owner_id: '101' }, scope), null);
  });

  it('filters a list and counts what it removed', () => {
    const { visible, hidden } = filterRecords('companies', [
      { id: 'a', properties: { hubspot_owner_id: '101' } },
      { id: 'b', properties: { hubspot_owner_id: '102' } },
      { id: 'c', properties: {} },
    ], scope);
    assert.deepEqual(visible.map(r => r.id), ['a']);
    assert.equal(hidden, 2);
  });

  it('maps legacy engagement types to the rule vocabulary', () => {
    assert.equal(engagementObjectFromLegacy('NOTE'), 'notes');
    assert.equal(engagementObjectFromLegacy('INCOMING_EMAIL'), 'emails');
    assert.equal(engagementObjectFromLegacy('WHATS_APP'), undefined);
  });

  it('object types: an unset list allows everything, a set one only its entries', () => {
    assert.equal(isObjectAllowed(undefined, 'deals'), true);
    assert.equal(isObjectAllowed({ allowedObjects: ['Contacts'] }, 'contacts'), true);
    assert.equal(isObjectAllowed({ allowedObjects: ['contacts'] }, 'deals'), false);
    assert.equal(hasRecordScope({ readOnly: true }), false);
    assert.equal(hasRecordScope({ allowedTeams: ['x'] }), true);
  });
});

describe('narrowSearchBody', () => {
  const scope = { ownerIds: new Set(['101', '103']), pipelineIds: new Set(['555']) };

  it('adds the rule filters to every filter group (AND over the OR)', () => {
    const { body, narrowed } = narrowSearchBody(
      { filterGroups: [{ filters: [{ propertyName: 'a', operator: 'EQ', value: '1' }] }, { filters: [] }] },
      scopeFilters('deals', scope),
    );
    assert.equal(narrowed, true);
    const groups = body.filterGroups as Array<{ filters: Array<{ propertyName: string; values?: string[] }> }>;
    assert.equal(groups.length, 2);
    for (const g of groups) {
      assert.deepEqual(g.filters.slice(-2).map(f => f.propertyName), ['hubspot_owner_id', 'pipeline']);
    }
    assert.deepEqual(groups[0].filters[1].values, ['101', '103']);
  });

  it('creates a group when the body has none', () => {
    const { body } = narrowSearchBody({ query: 'x' }, scopeFilters('companies', scope));
    assert.deepEqual(body.filterGroups, [{ filters: [{ propertyName: 'hubspot_owner_id', operator: 'IN', values: ['101', '103'] }] }]);
  });

  it('leaves the body alone when HubSpot\'s filter limits would be exceeded (post-filtering still applies)', () => {
    const six = Array.from({ length: 6 }, (_, i) => ({ propertyName: `p${i}`, operator: 'EQ', value: 'x' }));
    const input = { filterGroups: [{ filters: six }] };
    const { body, narrowed } = narrowSearchBody(input, scopeFilters('companies', scope));
    assert.equal(narrowed, false);
    assert.equal(body, input);
  });

  it('does not narrow on an empty allowlist (the post-filter hides everything instead)', () => {
    assert.equal(scopeFilters('companies', { ownerIds: new Set() }), null);
  });
});

describe('withRulesNote', () => {
  it('leaves an unfiltered listing alone', () => {
    assert.equal(withRulesNote('Found 1 deals:', { hiddenByRules: 0 }, 'deals', 1), 'Found 1 deals:');
  });

  it('says how many were hidden, and never "No X found" when the rules emptied the list', () => {
    assert.match(withRulesNote('Found 1 deals:', { hiddenByRules: 2 }, 'deals', 1), /Found 1 deals:\n\n2 deals were hidden/);
    const empty = withRulesNote('No deals found.', { hiddenByRules: 3 }, 'deals', 0);
    assert.doesNotMatch(empty, /No deals found/);
    assert.match(empty, /^No deals visible to this connection\.\n\n3 deals were hidden/);
  });

  it('says a narrowed search counted only allowed records', () => {
    assert.match(withRulesNote('No deals found.', { narrowedByRules: true }, 'deals', 0), /neither listed nor counted/);
  });
});

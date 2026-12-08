// src/hubspot/accessRules.ts
// Per-connection access rules for the HubSpot connector: the pure half.
//
// The rules (src/hubspot/accessRulesSpec.ts) are stored under
// providerTokens.accessRules and re-read on every call. Enforcement happens at
// the CLIENT seam, in RuledHubSpotClient (ruledClient.ts): every MCP tool and
// every REST handler gets a ruled client instead of a plain one, so a path
// cannot reach HubSpot without passing the checks. This module holds what that
// client decides with: the tool classification, the matching, the resolution
// of names to IDs, and the notes a filtered listing carries. No I/O here.
//
// Failure posture is the shared one (src/accessRules/core.ts): CLOSED. An
// unreadable rule store, an owners list that cannot be fetched, or a rule
// entry that matches nothing refuses the call rather than running it with
// fewer rules than the user saved.

import { AccessRuleDenied, normalizeKeyList } from '../accessRules/core.js';
import { HUBSPOT_RULE_OBJECTS } from './accessRulesSpec.js';
import type { HubSpotObject, HubSpotOwner, HubSpotPipeline } from './apiHelpers.js';

export const HUBSPOT_RULES_LABEL = 'HubSpot';

export type HubSpotRuleObject = (typeof HUBSPOT_RULE_OBJECTS)[number];

/** The stored shape, as accessRulesSpec.ts saves it. */
export interface HubSpotAccessRules {
  allowedObjects?: string[];
  allowedPipelines?: string[];
  allowedOwners?: string[];
  allowedTeams?: string[];
  readOnly?: boolean;
}

/**
 * Every tool the HubSpot MCP server registers, classified. `write` tools are
 * refused first thing on a read-only connection; `read` tools are subject to
 * the record rules; `exempt` tools touch no HubSpot data.
 *
 * src/__tests__/hubspot/accessRules.tools.test.ts fails on a registered tool
 * missing here, and on a REST catalog entry whose tool is missing, so a tool
 * added later cannot skip the rules by being forgotten.
 */
export const HUBSPOT_TOOL_ACCESS = {
  // Companies
  getActiveCompanies: 'read',
  searchCompanies: 'read',
  getCompany: 'read',
  getCompanyActivity: 'read',
  getCompanyDeals: 'read',
  createCompany: 'write',
  updateCompany: 'write',
  // Contacts
  getActiveContacts: 'read',
  searchContacts: 'read',
  getContact: 'read',
  createContact: 'write',
  updateContact: 'write',
  // Deals
  getActiveDeals: 'read',
  searchDeals: 'read',
  getDeal: 'read',
  createDeal: 'write',
  updateDeal: 'write',
  // Pipelines
  listPipelines: 'read',
  createPipeline: 'write',
  updatePipeline: 'write',
  createPipelineStage: 'write',
  updatePipelineStage: 'write',
  // Account directory (not CRM records; see CLAUDE.md "Access rules")
  listUsers: 'read',
  listTeams: 'read',
  // Conversations and tickets
  getRecentConversations: 'read',
  getTickets: 'read',
  searchTickets: 'read',
  getTicketConversationThreads: 'read',
  createTicket: 'write',
  updateTicket: 'write',
  // Property definitions
  getProperty: 'read',
  updateProperty: 'write',
  createProperty: 'write',
  // Engagements
  createNote: 'write',
  createTask: 'write',
  logCall: 'write',
  logMeeting: 'write',
  logEmail: 'write',
  updateEngagement: 'write',
  deleteEngagement: 'write',
  // Shared REST helpers: mint a bearer, list the endpoints. No HubSpot data.
  mintRestBearerForCurl: 'exempt',
  listRestEndpoints: 'exempt',
} as const satisfies Record<string, 'read' | 'write' | 'exempt'>;

export type HubSpotToolName = keyof typeof HUBSPOT_TOOL_ACCESS;

export function toolAccess(toolName: string): 'read' | 'write' | 'exempt' | undefined {
  return (HUBSPOT_TOOL_ACCESS as Record<string, 'read' | 'write' | 'exempt'>)[toolName];
}

// ---------------------------------------------------------------------------
// Which rules are in force
// ---------------------------------------------------------------------------

export const OWNER_PROPERTY = 'hubspot_owner_id';
/** Deals keep their pipeline in `pipeline`, tickets in `hs_pipeline`. */
export const PIPELINE_PROPERTY = { deals: 'pipeline', tickets: 'hs_pipeline' } as const;
export const STAGE_PROPERTY = { deals: 'dealstage', tickets: 'hs_pipeline_stage' } as const;
/** HubSpot's own default pipeline IDs, used when a create names none. */
export const DEFAULT_PIPELINE_ID = { deals: 'default', tickets: '0' } as const;

export type PipelineObject = keyof typeof PIPELINE_PROPERTY;

export function isPipelineObject(type: string): type is PipelineObject {
  return type === 'deals' || type === 'tickets';
}

export function allowedObjectList(rules: HubSpotAccessRules | undefined): string[] {
  return normalizeKeyList(rules?.allowedObjects);
}

export function hasOwnerScope(rules: HubSpotAccessRules | undefined): boolean {
  return normalizeKeyList(rules?.allowedOwners).length > 0 || normalizeKeyList(rules?.allowedTeams).length > 0;
}

export function hasPipelineScope(rules: HubSpotAccessRules | undefined): boolean {
  return normalizeKeyList(rules?.allowedPipelines).length > 0;
}

/** Any rule that narrows WHICH records are reachable (everything but readOnly). */
export function hasRecordScope(rules: HubSpotAccessRules | undefined): boolean {
  return allowedObjectList(rules).length > 0 || hasPipelineScope(rules) || hasOwnerScope(rules);
}

/** True when `type` may be touched. Unlisted types (and types outside the rule vocabulary) are refused while the list is set. */
export function isObjectAllowed(rules: HubSpotAccessRules | undefined, type: string): boolean {
  const allow = allowedObjectList(rules);
  return !allow.length || allow.includes(String(type).toLowerCase());
}

export function assertObjectAllowed(rules: HubSpotAccessRules | undefined, type: string): void {
  if (isObjectAllowed(rules, type)) return;
  throw new AccessRuleDenied(
    `${HUBSPOT_RULES_LABEL}: ${type} are not among this connection's allowed object types (${allowedObjectList(rules).join(', ')}), ` +
      'so this call was refused. Edit the connection\'s Access Rules on the dashboard to change it.',
    'not-allowed',
  );
}

// ---------------------------------------------------------------------------
// Owners and teams → one set of owner IDs
// ---------------------------------------------------------------------------

/**
 * Resolve Allowed owners + Allowed teams to the owner IDs records may carry.
 *
 * An owner entry matches an owner by email, owner ID, or user ID (listUsers
 * shows user IDs, and pasting one of those is the easy mistake, so it maps to
 * that user's owner ID instead of matching nothing). A team entry matches a
 * team by name or ID, through the teams each owner carries. Every match is
 * case-insensitive.
 *
 * An entry that matches nothing REFUSES (fail closed, brief rule 5): a typo in
 * a rule must not quietly shrink it to the other entries, and must not be
 * mistaken for "unrestricted" either.
 */
export function resolveOwnerIds(rules: HubSpotAccessRules | undefined, owners: readonly HubSpotOwner[]): Set<string> {
  const ownerEntries = normalizeKeyList(rules?.allowedOwners);
  const teamEntries = normalizeKeyList(rules?.allowedTeams);
  const ids = new Set<string>();
  const unmatched: string[] = [];

  for (const entry of ownerEntries) {
    const hits = owners.filter(o =>
      normalizeKeyList([o.email, o.id, o.userId]).includes(entry) && o.id !== undefined && o.id !== null);
    if (!hits.length) unmatched.push(`Allowed owners "${entry}"`);
    for (const o of hits) ids.add(String(o.id));
  }
  for (const entry of teamEntries) {
    const hits = owners.filter(o =>
      o.id !== undefined && o.id !== null && (o.teams ?? []).some(t => normalizeKeyList([t.id, t.name]).includes(entry)));
    if (!hits.length) unmatched.push(`Allowed teams "${entry}"`);
    for (const o of hits) ids.add(String(o.id));
  }
  if (unmatched.length) {
    throw new AccessRuleDenied(
      `${HUBSPOT_RULES_LABEL}: ${unmatched.join(', ')} matched no HubSpot owner${unmatched.length > 1 ? 's' : ''}, so this call was refused ` +
        'rather than run with a rule that cannot match. Owners match by email, owner ID or user ID; teams by name or ID. ' +
        'Fix the entry in the connection\'s Access Rules on the dashboard.',
      'not-allowed',
    );
  }
  return ids;
}

// ---------------------------------------------------------------------------
// Pipelines
// ---------------------------------------------------------------------------

export interface ResolvedPipelines {
  /** Allowed pipeline IDs per object type. */
  deals: Set<string>;
  tickets: Set<string>;
  /** Every pipeline as HubSpot listed it, for the stage → pipeline lookup. */
  all: { deals: HubSpotPipeline[]; tickets: HubSpotPipeline[] };
}

/**
 * Resolve Allowed pipelines to IDs, per object type. One list covers deals
 * and tickets: an entry matches a pipeline of either type by ID or label,
 * case-insensitively. It is an allowlist over BOTH types, so a list naming
 * only deal pipelines hides every ticket (the dialog's help says "deals and
 * tickets outside these pipelines are hidden"). An entry that matches no
 * pipeline of either type refuses, as an unmatched owner does.
 */
export function resolvePipelines(
  rules: HubSpotAccessRules | undefined,
  deals: readonly HubSpotPipeline[],
  tickets: readonly HubSpotPipeline[],
): ResolvedPipelines {
  const entries = normalizeKeyList(rules?.allowedPipelines);
  const out: ResolvedPipelines = { deals: new Set(), tickets: new Set(), all: { deals: [...deals], tickets: [...tickets] } };
  const unmatched: string[] = [];
  for (const entry of entries) {
    let hit = false;
    for (const [type, list] of [['deals', deals], ['tickets', tickets]] as const) {
      for (const p of list) {
        if (p.id === undefined || p.id === null) continue;
        if (normalizeKeyList([p.id, p.label]).includes(entry)) {
          out[type].add(String(p.id));
          hit = true;
        }
      }
    }
    if (!hit) unmatched.push(`"${entry}"`);
  }
  if (unmatched.length) {
    throw new AccessRuleDenied(
      `${HUBSPOT_RULES_LABEL}: the Allowed pipelines entr${unmatched.length > 1 ? 'ies' : 'y'} ${unmatched.join(', ')} matched no deal or ticket pipeline, ` +
        'so this call was refused rather than run with a rule that cannot match. Use a pipeline ID or its label (listPipelines shows both), ' +
        'and fix the entry in the connection\'s Access Rules on the dashboard.',
      'not-allowed',
    );
  }
  return out;
}

/** The pipeline a stage ID belongs to, among this object type's pipelines. */
export function pipelineOfStage(resolved: ResolvedPipelines, type: PipelineObject, stageId: string): string | undefined {
  const want = String(stageId).toLowerCase();
  for (const p of resolved.all[type]) {
    if ((p.stages ?? []).some(s => String(s.id ?? '').toLowerCase() === want)) return p.id === undefined ? undefined : String(p.id);
  }
  return undefined;
}

/**
 * May this pipeline keep its place on the list after a rename? It may when
 * its ID is an entry, or the NEW label is one. A pipeline allowed only by its
 * old label would drop out of the rules on rename, and every deal in it with
 * it, which the caller did not ask for.
 */
export function renameKeepsPipelineAllowed(rules: HubSpotAccessRules | undefined, pipelineId: string, newLabel: string): boolean {
  const entries = normalizeKeyList(rules?.allowedPipelines);
  return entries.includes(String(pipelineId).toLowerCase()) || entries.includes(String(newLabel).trim().toLowerCase());
}

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

/** The resolved record rules for one object type. Absent = not restricting. */
export interface RecordScope {
  ownerIds?: Set<string>;
  pipelineIds?: Set<string>;
}

/** Properties a record must be read with for `scope` to be decided. */
export function gateProperties(type: string, scope: RecordScope): string[] {
  const out: string[] = [];
  if (scope.ownerIds) out.push(OWNER_PROPERTY);
  if (scope.pipelineIds && isPipelineObject(type)) out.push(PIPELINE_PROPERTY[type]);
  return out;
}

const blank = (v: unknown) => v === undefined || v === null || String(v).trim() === '';

/**
 * Why a record is outside the rules, or null when it is inside. A property
 * missing from the record counts as outside: an unowned record is not owned by
 * an allowed owner, and a record read without its pipeline cannot be shown to
 * be in an allowed one.
 */
export function recordDenial(type: string, props: Record<string, unknown> | undefined, scope: RecordScope): string | null {
  const p = props ?? {};
  if (scope.ownerIds) {
    const owner = p[OWNER_PROPERTY];
    if (blank(owner)) return 'it has no owner, and this connection is limited to records of allowed owners';
    if (!scope.ownerIds.has(String(owner))) return 'its owner is not among the allowed owners and teams';
  }
  if (scope.pipelineIds && isPipelineObject(type)) {
    const pipeline = p[PIPELINE_PROPERTY[type]];
    if (blank(pipeline)) return 'its pipeline could not be read, so it cannot be shown to be in an allowed pipeline';
    if (!scope.pipelineIds.has(String(pipeline))) return `its pipeline (${String(pipeline)}) is not among the allowed pipelines`;
  }
  return null;
}

export function hiddenRecordError(type: string, id: string, why: string): AccessRuleDenied {
  return new AccessRuleDenied(
    `${HUBSPOT_RULES_LABEL}: ${singular(type)} ${id} is outside this connection's access rules (${why}), so it was refused. ` +
      'Edit the connection\'s Access Rules on the dashboard to change it.',
    'hidden',
  );
}

export function filterRecords<T extends HubSpotObject>(type: string, records: readonly T[], scope: RecordScope): { visible: T[]; hidden: number } {
  const visible = records.filter(r => recordDenial(type, r.properties, scope) === null);
  return { visible, hidden: records.length - visible.length };
}

/** Legacy /engagements/v1 types → the rule vocabulary. Unknown types map to nothing (refused while a type list is set). */
export function engagementObjectFromLegacy(legacyType: string | undefined): HubSpotRuleObject | undefined {
  switch (String(legacyType ?? '').toUpperCase()) {
    case 'NOTE': return 'notes';
    case 'TASK': return 'tasks';
    case 'CALL': return 'calls';
    case 'MEETING': return 'meetings';
    case 'EMAIL':
    case 'INCOMING_EMAIL':
    case 'FORWARDED_EMAIL':
      return 'emails';
    default: return undefined;
  }
}

export function singular(type: string): string {
  const map: Record<string, string> = {
    companies: 'company', contacts: 'contact', deals: 'deal', tickets: 'ticket',
    notes: 'note', calls: 'call', emails: 'email', meetings: 'meeting', tasks: 'task',
  };
  return map[type] ?? type;
}

// ---------------------------------------------------------------------------
// Narrowing a search upstream
// ---------------------------------------------------------------------------

/** HubSpot's search limits: 5 filter groups, 6 filters per group, 18 in all. */
const MAX_FILTERS_PER_GROUP = 6;
const MAX_FILTERS_TOTAL = 18;
/** Kept under HubSpot's IN-values ceiling; a larger allowlist is enforced by post-filtering alone. */
const MAX_IN_VALUES = 100;

/** The filters that restrict a search of `type` to `scope`, or none when there is nothing to add. */
export function scopeFilters(type: string, scope: RecordScope): Array<Record<string, unknown>> | null {
  const out: Array<Record<string, unknown>> = [];
  if (scope.ownerIds) {
    if (!scope.ownerIds.size || scope.ownerIds.size > MAX_IN_VALUES) return null;
    out.push({ propertyName: OWNER_PROPERTY, operator: 'IN', values: [...scope.ownerIds] });
  }
  if (scope.pipelineIds && isPipelineObject(type)) {
    if (!scope.pipelineIds.size || scope.pipelineIds.size > MAX_IN_VALUES) return null;
    out.push({ propertyName: PIPELINE_PROPERTY[type], operator: 'IN', values: [...scope.pipelineIds] });
  }
  return out.length ? out : null;
}

/**
 * Add `extra` to every filter group of a search body (AND distributes over the
 * groups' OR, so the result is exactly "the original search, within the
 * rules"). Pagination then counts only records the rules allow. When the
 * result would break HubSpot's filter limits, the body is left as it was and
 * post-filtering alone enforces the rules — `narrowed: false` says so.
 */
export function narrowSearchBody(
  body: Record<string, unknown>,
  extra: Array<Record<string, unknown>> | null,
): { body: Record<string, unknown>; narrowed: boolean } {
  if (!extra?.length) return { body, narrowed: false };
  const groups = Array.isArray(body.filterGroups) ? (body.filterGroups as Array<{ filters?: unknown[] }>) : [];
  const next = groups.length
    ? groups.map(g => ({ ...g, filters: [...(Array.isArray(g.filters) ? g.filters : []), ...extra] }))
    : [{ filters: [...extra] }];
  const total = next.reduce((n, g) => n + g.filters.length, 0);
  if (next.some(g => g.filters.length > MAX_FILTERS_PER_GROUP) || total > MAX_FILTERS_TOTAL) {
    return { body, narrowed: false };
  }
  return { body: { ...body, filterGroups: next }, narrowed: true };
}

// ---------------------------------------------------------------------------
// What a filtered listing says
// ---------------------------------------------------------------------------

export interface RulesCarrier {
  hiddenByRules?: number;
  narrowedByRules?: boolean;
}

/**
 * Append what the rules removed to a rendered listing. A filtered list must
 * never read as complete, and a list the rules emptied must never read as
 * "nothing exists": when nothing is visible the "No X found." line is replaced.
 */
export function withRulesNote(text: string, carrier: RulesCarrier | undefined | null, label: string, visibleCount: number): string {
  const hidden = carrier?.hiddenByRules ?? 0;
  const narrowed = Boolean(carrier?.narrowedByRules);
  if (!hidden && !narrowed) return text;
  const lines: string[] = [];
  if (hidden) {
    const noun = hidden === 1 ? label.replace(/ies$/, 'y').replace(/s$/, '') : label;
    lines.push(`${hidden} ${noun} ${hidden === 1 ? 'was' : 'were'} hidden by this connection's access rules: ${hidden === 1 ? 'it exists' : 'they exist'}, but this connection cannot use ${hidden === 1 ? 'it' : 'them'}.`);
  }
  if (narrowed) {
    lines.push(`The search was limited to the ${label} this connection's access rules allow (owners and/or pipelines), so ${label} outside them are neither listed nor counted.`);
  }
  const note = lines.join(' ');
  if (visibleCount === 0) return `No ${label} visible to this connection.\n\n${note}`;
  return `${text}\n\n${note}`;
}

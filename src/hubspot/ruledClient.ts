// src/hubspot/ruledClient.ts
// The HubSpot client every tool and REST handler actually gets: a
// HubSpotClient whose every public method enforces this connection's access
// rules before (and, for reads, after) it reaches HubSpot.
//
// Why the client seam and not each tool: the tools and the REST handlers share
// ops, but not all of them (several REST handlers call client methods
// directly). Enforcing on the client means no path reaches HubSpot without the
// rules, and src/__tests__/hubspot/accessRules.client.test.ts fails on a
// HubSpotClient method this class neither overrides nor lists as a passthrough.
//
// What it does, per method family:
// - every method: the object type must be on Allowed object types (when set);
// - writes: refused on a read-only connection, before any request;
// - a record addressed by ID: read once with its owner/pipeline properties and
//   refused when outside the rules (a write to it is refused the same way);
// - searches and batch reads: narrowed upstream with filterGroups when that is
//   exactly equivalent, then post-filtered as the guarantee, with the hidden
//   count carried on the response (`hiddenByRules`, `narrowedByRules`);
// - creates and updates: the owner and pipeline (and stage) they set must be
//   allowed.
// Names in the rules (owner emails, team names, pipeline labels) are resolved
// to IDs from the owners and pipelines APIs, cached 5 minutes per connection.

import { UserError } from 'fastmcp';

import { AccessRuleDenied, assertWriteAllowed, loadAccessRules, requireRules, type RulesState } from '../accessRules/core.js';
import type { UserSession } from '../userSession.js';
import {
  COMPANY_SEARCH_PROPERTIES,
  CONTACT_SEARCH_PROPERTIES,
  DEAL_SEARCH_PROPERTIES,
  HubSpotClient,
  maybeRefreshHubSpotToken,
  parseHubSpotMissingScopes,
  runHubSpotCall,
  type HubSpotEngagementDetail,
  type HubSpotEngagementType,
  type HubSpotObject,
  type HubSpotObjectType,
  type HubSpotOwner,
  type HubSpotPipeline,
  type HubSpotPipelineObjectType,
  type HubSpotPipelinePage,
  type HubSpotPipelineStage,
  type HubSpotProperty,
  type HubSpotSearchResponse,
  type HubSpotThreadPage,
  type HubSpotToolLog,
} from './apiHelpers.js';
import {
  DEFAULT_PIPELINE_ID,
  HUBSPOT_RULES_LABEL,
  OWNER_PROPERTY,
  PIPELINE_PROPERTY,
  STAGE_PROPERTY,
  allowedObjectList,
  assertObjectAllowed,
  engagementObjectFromLegacy,
  filterRecords,
  gateProperties,
  hasOwnerScope,
  hasPipelineScope,
  hasRecordScope,
  hiddenRecordError,
  isPipelineObject,
  narrowSearchBody,
  pipelineOfStage,
  recordDenial,
  renameKeepsPipelineAllowed,
  resolveOwnerIds,
  resolvePipelines,
  scopeFilters,
  singular,
  toolAccess,
  type HubSpotAccessRules,
  type PipelineObject,
  type RecordScope,
  type ResolvedPipelines,
} from './accessRules.js';

/** Cache lifetime for the owners and pipelines lists the rules resolve against. */
export const RULES_CACHE_TTL_MS = 5 * 60_000;
/** Owner pages followed when resolving (500 each). Past it, owners are missing and their entries refuse. */
const OWNER_MAX_PAGES = 20;

const ownersCache = new Map<string, { at: number; owners: HubSpotOwner[] }>();
const pipelinesCache = new Map<string, { at: number; deals: HubSpotPipeline[]; tickets: HubSpotPipeline[] }>();

/** Tests only: forget the cached owners and pipelines. */
export function clearHubSpotRuleCaches(): void {
  ownersCache.clear();
  pipelinesCache.clear();
}

/**
 * Where the rules come from. A seam so tests can make the store unreadable;
 * production always uses loadAccessRules (providerTokens.accessRules).
 */
export const hubspotRulesSource: { load: (instanceId: string | undefined) => Promise<RulesState<HubSpotAccessRules>> } = {
  load: instanceId => loadAccessRules<HubSpotAccessRules>(instanceId),
};

/**
 * HubSpotClient methods this class deliberately does not override, with the
 * reason. The coverage test treats anything not overridden and not listed
 * here as a hole.
 */
export const RULED_CLIENT_PASSTHROUGH: Readonly<Record<string, string>> = {
  listUsers: 'account directory, not CRM records (CLAUDE.md "Access rules")',
  listTeams: 'account directory, not CRM records',
  listOwners: 'used only to resolve the owner and team rules; no tool lists owners',
  getThreadMessages: 'reached only through listConversationThreads (refused under record rules) or getTicketConversationIds (ticket checked first)',
};

/** Default properties per type, for a search body that names none (HubSpot would otherwise return its own defaults). */
const DEFAULT_SEARCH_PROPERTIES: Record<string, string[]> = {
  companies: COMPANY_SEARCH_PROPERTIES,
  contacts: CONTACT_SEARCH_PROPERTIES,
  deals: DEAL_SEARCH_PROPERTIES,
  tickets: ['subject', 'content', 'hs_pipeline', 'hs_pipeline_stage', 'hs_ticket_priority', 'createdate', 'hs_lastmodifieddate'],
};

const unique = (xs: string[]) => [...new Set(xs)];

function rulesUnavailable(what: string, err: unknown): AccessRuleDenied {
  const scopes = parseHubSpotMissingScopes(err);
  const scopeHint = scopes
    ? ` HubSpot says the connection lacks ${scopes.length ? scopes.join(', ') : 'a required scope'}; reconnecting with that scope fixes it.`
    : '';
  return new AccessRuleDenied(
    `${HUBSPOT_RULES_LABEL}: this connection's access rules need the ${what} to be checked, and HubSpot did not return it ` +
      `(${(err as Error)?.message ?? err}), so this call was refused rather than run without the rules.${scopeHint}`,
    'rules-unavailable',
  );
}

export interface RuledClientContext {
  rules: HubSpotAccessRules | undefined;
  /** Per-connection cache key for the resolved owners and pipelines. */
  cacheKey: string;
}

export class RuledHubSpotClient extends HubSpotClient {
  private readonly rules: HubSpotAccessRules | undefined;
  private readonly cacheKey: string;
  private ownerIdsP?: Promise<Set<string> | undefined>;
  private pipelinesP?: Promise<ResolvedPipelines | undefined>;
  /** Per-call memo of records already shown to be visible, `${type}:${id}`. */
  private readonly visibleMemo = new Set<string>();

  constructor(token: string, baseUrl: string | undefined, ctx: RuledClientContext) {
    super(token, baseUrl);
    this.rules = ctx.rules;
    this.cacheKey = ctx.cacheKey;
  }

  // =========================================================================
  // Resolution
  // =========================================================================

  private requireObject(type: string): void {
    assertObjectAllowed(this.rules, type);
  }

  private assertWrite(action: string): void {
    assertWriteAllowed(this.rules, HUBSPOT_RULES_LABEL, action);
  }

  private ownerIds(): Promise<Set<string> | undefined> {
    if (!hasOwnerScope(this.rules)) return Promise.resolve(undefined);
    this.ownerIdsP ??= (async () => resolveOwnerIds(this.rules, await this.allOwners()))();
    return this.ownerIdsP;
  }

  private async allOwners(): Promise<HubSpotOwner[]> {
    const hit = ownersCache.get(this.cacheKey);
    if (hit && Date.now() - hit.at < RULES_CACHE_TTL_MS) return hit.owners;
    const owners: HubSpotOwner[] = [];
    let after: string | undefined;
    try {
      for (let page = 0; page < OWNER_MAX_PAGES; page++) {
        const res = await super.listOwners({ limit: 500, after });
        owners.push(...(res.results ?? []));
        after = res.paging?.next?.after;
        if (!after) break;
      }
    } catch (err) {
      throw rulesUnavailable('owners list (crm.objects.owners.read)', err);
    }
    ownersCache.set(this.cacheKey, { at: Date.now(), owners });
    return owners;
  }

  private pipelines(): Promise<ResolvedPipelines | undefined> {
    if (!hasPipelineScope(this.rules)) return Promise.resolve(undefined);
    this.pipelinesP ??= (async () => {
      const lists = await this.allPipelines();
      return resolvePipelines(this.rules, lists.deals, lists.tickets);
    })();
    return this.pipelinesP;
  }

  private async allPipelines(): Promise<{ deals: HubSpotPipeline[]; tickets: HubSpotPipeline[] }> {
    const hit = pipelinesCache.get(this.cacheKey);
    if (hit && Date.now() - hit.at < RULES_CACHE_TTL_MS) return hit;
    let deals: HubSpotPipeline[];
    let tickets: HubSpotPipeline[];
    try {
      const [d, t] = await Promise.all([super.listPipelines('deals'), super.listPipelines('tickets')]);
      deals = d.results ?? [];
      tickets = t.results ?? [];
    } catch (err) {
      throw rulesUnavailable('deal and ticket pipelines', err);
    }
    const entry = { at: Date.now(), deals, tickets };
    pipelinesCache.set(this.cacheKey, entry);
    return entry;
  }

  private async scope(type: string): Promise<RecordScope> {
    const scope: RecordScope = {};
    const ownerIds = await this.ownerIds();
    if (ownerIds) scope.ownerIds = ownerIds;
    if (isPipelineObject(type)) {
      const resolved = await this.pipelines();
      if (resolved) scope.pipelineIds = resolved[type];
    }
    return scope;
  }

  /** Read a record's owner/pipeline and refuse it when outside the rules. */
  private async assertVisible(type: string, id: string): Promise<void> {
    this.requireObject(type);
    const scope = await this.scope(type);
    const gate = gateProperties(type, scope);
    if (!gate.length) return;
    const key = `${type}:${id}`;
    if (this.visibleMemo.has(key)) return;
    const record = await this.rawGet(type, id, gate);
    const why = recordDenial(type, record?.properties, scope);
    if (why) throw hiddenRecordError(type, id, why);
    this.visibleMemo.add(key);
  }

  private rawGet(type: string, id: string, properties: string[]): Promise<HubSpotObject> {
    switch (type) {
      case 'companies': return super.getCompany(id, properties);
      case 'contacts': return super.getContact(id, properties);
      case 'deals': return super.getDeal(id, properties);
      case 'tickets': return super.getTicket(id, properties);
      case 'notes': case 'tasks': case 'calls': case 'meetings': case 'emails':
        return super.getEngagement(type, id, properties);
      default:
        // Not a record type the rules know how to read: refuse rather than guess.
        throw new AccessRuleDenied(
          `${HUBSPOT_RULES_LABEL}: ${type} records cannot be checked against this connection's access rules, so this call was refused.`,
          'not-allowed',
        );
    }
  }

  /** A read by ID: refuse it when the record is outside the rules. */
  private async ruledGet(
    type: string,
    id: string,
    properties: string[] | undefined,
    run: (properties: string[] | undefined) => Promise<HubSpotObject>,
  ): Promise<HubSpotObject> {
    this.requireObject(type);
    const scope = await this.scope(type);
    const gate = gateProperties(type, scope);
    if (!gate.length) return run(properties);
    if (properties?.length) {
      // One request: the asked-for properties plus the ones the rules need.
      // The added ones stay in the output (they say only who owns a record the
      // caller may see, and which pipeline it is in).
      const record = await run(unique([...properties, ...gate]));
      const why = recordDenial(type, record?.properties, scope);
      if (why) throw hiddenRecordError(type, id, why);
      return record;
    }
    // No properties named: HubSpot's own default set is the answer, so check
    // with a separate read rather than replace that set.
    await this.assertVisible(type, id);
    return run(properties);
  }

  /** Search: narrow upstream when exactly equivalent, post-filter always. */
  private async ruledSearch(
    type: string,
    body: unknown,
    run: (body: Record<string, unknown>) => Promise<HubSpotSearchResponse>,
  ): Promise<HubSpotSearchResponse> {
    this.requireObject(type);
    const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const scope = await this.scope(type);
    const gate = gateProperties(type, scope);
    if (!gate.length) return run(input);
    const requested = Array.isArray(input.properties) ? (input.properties as string[]) : (DEFAULT_SEARCH_PROPERTIES[type] ?? []);
    const withGate = { ...input, properties: unique([...requested, ...gate]) };
    const { body: narrowedBody, narrowed } = narrowSearchBody(withGate, scopeFilters(type, scope));
    const res = await run(narrowedBody);
    const { visible, hidden } = filterRecords(type, res.results ?? [], scope);
    return { ...res, results: visible, hiddenByRules: hidden, ...(narrowed ? { narrowedByRules: true } : {}) };
  }

  /** The owner, pipeline and stage a create or update sets must be allowed. */
  private async assertWriteValues(type: string, props: Record<string, unknown> | undefined, creating: boolean): Promise<void> {
    const p = props ?? {};
    const scope = await this.scope(type);
    if (scope.ownerIds) {
      const has = Object.prototype.hasOwnProperty.call(p, OWNER_PROPERTY);
      const owner = p[OWNER_PROPERTY];
      if (creating || has) {
        if (owner === undefined || owner === null || String(owner).trim() === '') {
          throw new AccessRuleDenied(
            `${HUBSPOT_RULES_LABEL}: this connection is limited to records of allowed owners, so a ${singular(type)} must be ` +
              `${creating ? 'created with' : 'left with'} an owner: set ${OWNER_PROPERTY} to one of the allowed owner IDs (${[...scope.ownerIds].join(', ') || 'none resolved'}).`,
            'not-allowed',
          );
        }
        if (!scope.ownerIds.has(String(owner).trim())) {
          throw new AccessRuleDenied(
            `${HUBSPOT_RULES_LABEL}: owner ${String(owner)} is not among this connection's allowed owners and teams, so ` +
              `${creating ? 'creating' : 'reassigning'} a ${singular(type)} to them was refused.`,
            'not-allowed',
          );
        }
      }
    }
    if (scope.pipelineIds && isPipelineObject(type)) {
      const resolved = (await this.pipelines())!;
      const pipelineKey = PIPELINE_PROPERTY[type];
      const stageKey = STAGE_PROPERTY[type];
      const hasPipeline = Object.prototype.hasOwnProperty.call(p, pipelineKey) && p[pipelineKey] !== undefined;
      const hasStage = Object.prototype.hasOwnProperty.call(p, stageKey) && p[stageKey] !== undefined;
      const targets: string[] = [];
      if (hasPipeline) targets.push(String(p[pipelineKey]));
      else if (creating && !hasStage) targets.push(DEFAULT_PIPELINE_ID[type]);
      for (const t of targets) {
        if (!scope.pipelineIds.has(t)) {
          throw new AccessRuleDenied(
            `${HUBSPOT_RULES_LABEL}: pipeline ${t} is not among this connection's allowed pipelines, so ${creating ? 'creating' : 'moving'} ` +
              `a ${singular(type)} ${creating ? 'in' : 'into'} it was refused.`,
            'not-allowed',
          );
        }
      }
      if (hasStage) {
        const stage = String(p[stageKey]);
        const owner = pipelineOfStage(resolved, type, stage);
        if (!owner || !scope.pipelineIds.has(owner)) {
          throw new AccessRuleDenied(
            `${HUBSPOT_RULES_LABEL}: stage ${stage} is not a stage of any of this connection's allowed pipelines, so ` +
              `${creating ? 'creating' : 'moving'} a ${singular(type)} there was refused.`,
            'not-allowed',
          );
        }
      }
    }
  }

  private async assertPipelineAllowed(type: PipelineObject, pipelineId: string, newLabel?: string): Promise<void> {
    this.requireObject(type);
    const resolved = await this.pipelines();
    if (!resolved) return;
    if (!resolved[type].has(String(pipelineId))) {
      throw new AccessRuleDenied(
        `${HUBSPOT_RULES_LABEL}: ${singular(type)} pipeline ${pipelineId} is not among this connection's allowed pipelines, so it was refused.`,
        'hidden',
      );
    }
    if (newLabel !== undefined && !renameKeepsPipelineAllowed(this.rules, pipelineId, newLabel)) {
      throw new AccessRuleDenied(
        `${HUBSPOT_RULES_LABEL}: pipeline ${pipelineId} is allowed by its current label, and renaming it to "${newLabel}" would take it ` +
          '(and everything in it) outside this connection\'s allowed pipelines. Add the new label or the pipeline ID to Allowed pipelines first.',
        'not-allowed',
      );
    }
  }

  private async filterPipelinePage(type: PipelineObject, page: HubSpotPipelinePage): Promise<HubSpotPipelinePage> {
    const resolved = await this.pipelines();
    if (!resolved) return page;
    const all = page.results ?? [];
    const visible = all.filter(p => p.id !== undefined && resolved[type].has(String(p.id)));
    return { ...page, results: visible, hiddenByRules: all.length - visible.length };
  }

  // =========================================================================
  // Companies, contacts, deals
  // =========================================================================

  override searchCompanies(body: unknown): Promise<HubSpotSearchResponse> {
    return this.ruledSearch('companies', body, b => super.searchCompanies(b));
  }

  override async createCompany(properties: Record<string, unknown>): Promise<HubSpotObject> {
    this.assertWrite('createCompany');
    this.requireObject('companies');
    await this.assertWriteValues('companies', properties, true);
    return super.createCompany(properties);
  }

  override getCompany(companyId: string, properties?: string[]): Promise<HubSpotObject> {
    return this.ruledGet('companies', companyId, properties, p => super.getCompany(companyId, p));
  }

  override async updateCompany(companyId: string, properties: Record<string, unknown>): Promise<HubSpotObject> {
    this.assertWrite('updateCompany');
    await this.assertVisible('companies', companyId);
    await this.assertWriteValues('companies', properties, false);
    return super.updateCompany(companyId, properties);
  }

  override searchContacts(body: unknown): Promise<HubSpotSearchResponse> {
    return this.ruledSearch('contacts', body, b => super.searchContacts(b));
  }

  override async createContact(properties: Record<string, unknown>): Promise<HubSpotObject> {
    this.assertWrite('createContact');
    this.requireObject('contacts');
    await this.assertWriteValues('contacts', properties, true);
    return super.createContact(properties);
  }

  override getContact(contactId: string, properties?: string[]): Promise<HubSpotObject> {
    return this.ruledGet('contacts', contactId, properties, p => super.getContact(contactId, p));
  }

  override async updateContact(contactId: string, properties: Record<string, unknown>): Promise<HubSpotObject> {
    this.assertWrite('updateContact');
    await this.assertVisible('contacts', contactId);
    await this.assertWriteValues('contacts', properties, false);
    return super.updateContact(contactId, properties);
  }

  override searchDeals(body: unknown): Promise<HubSpotSearchResponse> {
    return this.ruledSearch('deals', body, b => super.searchDeals(b));
  }

  override async createDeal(properties: Record<string, unknown>): Promise<HubSpotObject> {
    this.assertWrite('createDeal');
    this.requireObject('deals');
    await this.assertWriteValues('deals', properties, true);
    return super.createDeal(properties);
  }

  override getDeal(dealId: string, properties?: string[]): Promise<HubSpotObject> {
    return this.ruledGet('deals', dealId, properties, p => super.getDeal(dealId, p));
  }

  override async updateDeal(dealId: string, properties: Record<string, unknown>): Promise<HubSpotObject> {
    this.assertWrite('updateDeal');
    await this.assertVisible('deals', dealId);
    await this.assertWriteValues('deals', properties, false);
    return super.updateDeal(dealId, properties);
  }

  /** Company → deal IDs: both types must be allowed and the company visible. The deals are filtered when read. */
  override async getCompanyDealIds(companyId: string): Promise<{ ids: string[]; truncated: boolean }> {
    this.requireObject('deals');
    await this.assertVisible('companies', companyId);
    return super.getCompanyDealIds(companyId);
  }

  override async batchReadDeals(dealIds: string[], properties: string[]): Promise<{ results?: HubSpotObject[]; hiddenByRules?: number }> {
    this.requireObject('deals');
    const scope = await this.scope('deals');
    const gate = gateProperties('deals', scope);
    if (!gate.length) return super.batchReadDeals(dealIds, properties);
    const res = await super.batchReadDeals(dealIds, unique([...properties, ...gate]));
    const { visible, hidden } = filterRecords('deals', res.results ?? [], scope);
    return { ...res, results: visible, hiddenByRules: hidden };
  }

  /** As the base, but the hidden count of every chunk survives on the returned array. */
  override async readDealsByIds(dealIds: string[], properties: string[]): Promise<HubSpotObject[] & { hiddenByRules?: number }> {
    const out: HubSpotObject[] & { hiddenByRules?: number } = [];
    let hidden = 0;
    for (let i = 0; i < dealIds.length; i += 100) {
      const page = await this.batchReadDeals(dealIds.slice(i, i + 100), properties);
      out.push(...(page.results ?? []));
      hidden += page.hiddenByRules ?? 0;
    }
    out.hiddenByRules = hidden;
    return out;
  }

  // =========================================================================
  // Pipelines
  // =========================================================================

  override async listDealPipelines(): Promise<HubSpotPipelinePage> {
    this.requireObject('deals');
    return this.filterPipelinePage('deals', await super.listDealPipelines());
  }

  override async listPipelines(objectType: HubSpotPipelineObjectType): Promise<HubSpotPipelinePage> {
    this.requireObject(objectType);
    return this.filterPipelinePage(objectType, await super.listPipelines(objectType));
  }

  override async getPipeline(objectType: HubSpotPipelineObjectType, pipelineId: string): Promise<HubSpotPipeline> {
    await this.assertPipelineAllowed(objectType, pipelineId);
    return super.getPipeline(objectType, pipelineId);
  }

  override async createPipeline(objectType: HubSpotPipelineObjectType, body: Record<string, unknown>): Promise<HubSpotPipeline> {
    this.assertWrite('createPipeline');
    this.requireObject(objectType);
    if (hasPipelineScope(this.rules)) {
      // A new pipeline is on no list yet, and an entry for a pipeline that does
      // not exist refuses every pipeline-governed call (unmatched entries fail
      // closed), so there is no order of steps that makes this safe here.
      throw new AccessRuleDenied(
        `${HUBSPOT_RULES_LABEL}: creating pipelines is refused while this connection's Allowed pipelines rule is set: ` +
          'a new pipeline would sit outside it. Create it in HubSpot, then add it to the rule.',
        'not-allowed',
      );
    }
    return super.createPipeline(objectType, body);
  }

  override async updatePipeline(objectType: HubSpotPipelineObjectType, pipelineId: string, body: Record<string, unknown>): Promise<HubSpotPipeline> {
    this.assertWrite('updatePipeline');
    const label = typeof body.label === 'string' ? body.label : undefined;
    await this.assertPipelineAllowed(objectType, pipelineId, label);
    return super.updatePipeline(objectType, pipelineId, body);
  }

  override async createPipelineStage(objectType: HubSpotPipelineObjectType, pipelineId: string, body: Record<string, unknown>): Promise<HubSpotPipelineStage> {
    this.assertWrite('createPipelineStage');
    await this.assertPipelineAllowed(objectType, pipelineId);
    return super.createPipelineStage(objectType, pipelineId, body);
  }

  override async updatePipelineStage(
    objectType: HubSpotPipelineObjectType, pipelineId: string, stageId: string, body: Record<string, unknown>,
  ): Promise<HubSpotPipelineStage> {
    this.assertWrite('updatePipelineStage');
    await this.assertPipelineAllowed(objectType, pipelineId);
    return super.updatePipelineStage(objectType, pipelineId, stageId, body);
  }

  // =========================================================================
  // Tickets
  // =========================================================================

  override async createTicket(properties: Record<string, unknown>): Promise<HubSpotObject> {
    this.assertWrite('createTicket');
    this.requireObject('tickets');
    await this.assertWriteValues('tickets', properties, true);
    return super.createTicket(properties);
  }

  override getTicket(ticketId: string, properties?: string[]): Promise<HubSpotObject> {
    return this.ruledGet('tickets', ticketId, properties, p => super.getTicket(ticketId, p));
  }

  override async updateTicket(ticketId: string, properties: Record<string, unknown>): Promise<HubSpotObject> {
    this.assertWrite('updateTicket');
    await this.assertVisible('tickets', ticketId);
    await this.assertWriteValues('tickets', properties, false);
    return super.updateTicket(ticketId, properties);
  }

  override searchTickets(body: unknown, opts: { maxRetries: number; retryDelay: number }): Promise<HubSpotSearchResponse> {
    return this.ruledSearch('tickets', body, b => super.searchTickets(b, opts));
  }

  override async getTicketConversationIds(ticketId: string): Promise<string[]> {
    await this.assertVisible('tickets', ticketId);
    return super.getTicketConversationIds(ticketId);
  }

  // =========================================================================
  // Engagements
  // =========================================================================

  override async createEngagement(objectType: HubSpotEngagementType, properties: Record<string, unknown>): Promise<HubSpotObject> {
    this.assertWrite('create ' + singular(objectType));
    this.requireObject(objectType);
    await this.assertWriteValues(objectType, properties, true);
    return super.createEngagement(objectType, properties);
  }

  override async updateEngagement(objectType: HubSpotEngagementType, engagementId: string, properties: Record<string, unknown>): Promise<HubSpotObject> {
    this.assertWrite('updateEngagement');
    await this.assertVisible(objectType, engagementId);
    await this.assertWriteValues(objectType, properties, false);
    return super.updateEngagement(objectType, engagementId, properties);
  }

  override getEngagement(objectType: HubSpotEngagementType, engagementId: string, properties: string[]): Promise<HubSpotObject> {
    return this.ruledGet(objectType, engagementId, properties, p => super.getEngagement(objectType, engagementId, p ?? properties));
  }

  override async deleteEngagement(objectType: HubSpotEngagementType, engagementId: string): Promise<void> {
    this.assertWrite('deleteEngagement');
    await this.assertVisible(objectType, engagementId);
    return super.deleteEngagement(objectType, engagementId);
  }

  override async assertCanAttachTo(objectType: string, objectId: string): Promise<void> {
    await this.assertVisible(objectType, objectId);
  }

  /** Attach: both types allowed, and the record attached TO visible. */
  override async associateDefault(fromType: string, fromId: string, toType: string, toId: string): Promise<unknown> {
    this.assertWrite('associate');
    this.requireObject(fromType);
    await this.assertVisible(toType, toId);
    return super.associateDefault(fromType, fromId, toType, toId);
  }

  // =========================================================================
  // Properties (schema metadata of a type follows that type's rule)
  // =========================================================================

  override async getProperty(objectType: HubSpotObjectType, propertyName: string): Promise<HubSpotProperty> {
    this.requireObject(objectType);
    return super.getProperty(objectType, propertyName);
  }

  override async updateProperty(objectType: HubSpotObjectType, propertyName: string, body: Record<string, unknown>): Promise<HubSpotProperty> {
    this.assertWrite('updateProperty');
    this.requireObject(objectType);
    return super.updateProperty(objectType, propertyName, body);
  }

  override async createProperty(objectType: HubSpotObjectType, body: Record<string, unknown>): Promise<HubSpotProperty> {
    this.assertWrite('createProperty');
    this.requireObject(objectType);
    return super.createProperty(objectType, body);
  }

  // =========================================================================
  // Company activity
  // =========================================================================

  override async getCompanyEngagementIds(companyId: string): Promise<string[]> {
    await this.assertVisible('companies', companyId);
    return super.getCompanyEngagementIds(companyId);
  }

  /**
   * A legacy engagement detail, refused with reason 'hidden' when its type is
   * not allowed or its owner is outside the rules. fetchCompanyActivity counts
   * those refusals instead of failing the timeline.
   */
  override async getEngagementDetail(engagementId: string): Promise<HubSpotEngagementDetail> {
    const ownerIds = await this.ownerIds();
    const detail = await super.getEngagementDetail(engagementId);
    const type = engagementObjectFromLegacy(detail?.engagement?.type);
    const allowList = allowedObjectList(this.rules);
    if (allowList.length && (!type || !allowList.includes(type))) {
      throw hiddenRecordError(type ?? 'engagements', engagementId, `its type (${detail?.engagement?.type ?? 'unknown'}) is not among the allowed object types`);
    }
    if (ownerIds) {
      const owner = (detail?.engagement as { ownerId?: unknown } | undefined)?.ownerId;
      const why = recordDenial('engagements', { [OWNER_PROPERTY]: owner }, { ownerIds });
      if (why) throw hiddenRecordError(type ?? 'engagements', engagementId, why);
    }
    return detail;
  }

  // =========================================================================
  // Conversations
  // =========================================================================

  /**
   * The inbox, refused under any record rule: a thread is not one of the
   * record types the rules describe and carries no owner or pipeline to check,
   * so there is no honest way to filter it. A ticket's threads stay reachable
   * through getTicketConversationIds, which checks the ticket.
   */
  override async listConversationThreads(input: { limit: number; after?: string }): Promise<HubSpotThreadPage> {
    if (hasRecordScope(this.rules)) {
      throw new AccessRuleDenied(
        `${HUBSPOT_RULES_LABEL}: recent conversation threads are refused while this connection's access rules limit object types, ` +
          'pipelines, owners or teams: an inbox thread is none of those records and cannot be checked against them. ' +
          'Read a ticket\'s threads with getTicketConversationThreads instead.',
        'not-allowed',
      );
    }
    return super.listConversationThreads(input);
  }

  // =========================================================================
  // Dedupe
  // =========================================================================

  /** Not narrowed (a narrowed dedupe would miss a hidden match and duplicate it); post-filtered, with the hidden count. */
  override async findExisting(objectType: 'companies' | 'contacts', filters: Array<{ propertyName: string; value: string }>): Promise<HubSpotSearchResponse> {
    this.requireObject(objectType);
    const scope = await this.scope(objectType);
    const gate = gateProperties(objectType, scope);
    if (!gate.length) return super.findExisting(objectType, filters);
    const body = {
      filterGroups: [{ filters: filters.map(f => ({ ...f, operator: 'EQ' })) }],
      properties: unique([...(DEFAULT_SEARCH_PROPERTIES[objectType] ?? []), ...gate]),
    };
    const res = objectType === 'companies' ? await super.searchCompanies(body) : await super.searchContacts(body);
    const { visible, hidden } = filterRecords(objectType, res.results ?? [], scope);
    return { ...res, results: visible, hiddenByRules: hidden };
  }
}

/**
 * The ruled client for one call: load the rules (fail closed), classify the
 * tool, refuse a write on a read-only connection, THEN refresh the token and
 * build the client. Nothing reaches HubSpot before the write gate.
 */
export async function openRuledHubSpotClient(
  session: UserSession | undefined,
  toolName: string,
  log: HubSpotToolLog,
): Promise<RuledHubSpotClient> {
  const access = toolAccess(toolName);
  if (!access) {
    // A programming error, refused rather than run unclassified.
    throw new AccessRuleDenied(`${HUBSPOT_RULES_LABEL}: "${toolName}" has no access-rules classification, so it was refused.`, 'not-allowed');
  }
  const rules = requireRules(await hubspotRulesSource.load(session?.instanceId), HUBSPOT_RULES_LABEL);
  if (access === 'write') assertWriteAllowed(rules, HUBSPOT_RULES_LABEL, toolName);
  await maybeRefreshHubSpotToken(session, log);
  if (!session?.hubspotAccessToken) {
    throw new UserError('HubSpot not connected. Visit the dashboard to connect your HubSpot account.');
  }
  return new RuledHubSpotClient(session.hubspotAccessToken, session.hubspotBaseUrl, {
    rules,
    cacheKey: session.instanceId ?? session.hubspotInstanceId ?? session.email ?? 'anonymous',
  });
}

/** withHubSpotClient for a named tool: the ruled client, the same error contract. */
export async function withRuledHubSpotClient<T>(
  toolName: string,
  prefix: string,
  session: UserSession | undefined,
  log: HubSpotToolLog,
  fn: (client: HubSpotClient) => Promise<T>,
): Promise<T> {
  const client = await openRuledHubSpotClient(session, toolName, log);
  return runHubSpotCall(prefix, session, log, () => fn(client));
}

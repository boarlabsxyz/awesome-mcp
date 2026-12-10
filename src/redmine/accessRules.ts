// src/redmine/accessRules.ts
// Per-connection access rules for the Redmine connector (fields in
// ./accessRulesSpec.ts, stored under providerTokens.accessRules):
//
//   allowedProjects — identifiers, names or numeric ids. While set, only those
//                     projects — NOT their subprojects unless listed — and the
//                     issues, time entries, wiki pages, versions, categories and
//                     memberships in them can be reached.
//   readOnly        — every write is refused.
//
// ENFORCED AT THE CLIENT, NOT PER TOOL, exactly as Outline's rules are
// (src/outline/accessRules.ts): `ruleRedmineClient` wraps RedmineClient in a
// Proxy whose every public method is either checked here or refused. The MCP
// tools (withRuledRedmineClient), the REST read routes and the REST write table
// (all through redmineRestClient in webServer.ts) receive the same wrapper, so
// the two surfaces cannot disagree about what a connection may reach.
//
// Lists are filtered by each item's own project, never by the filter that was
// sent: Redmine folds subprojects into a project query when
// display_subprojects_issues is on (the default, unreadable over the API), so a
// query for an allowed project can still return a subproject's rows. How many
// were hidden rides on `page.hiddenByRules`, which renderPageLine prints and the
// REST JSON carries.
//
// Failure posture is closed (see src/accessRules/core.ts).

import {
  AccessRuleDenied,
  assertWriteAllowed,
  loadAccessRules,
  normalizeKeyList,
  requireRules,
  type RulesState,
} from '../accessRules/core.js';
import type { UserSession } from '../userSession.js';
import {
  REDMINE_MAX_LIMIT,
  RedmineClient,
  withRedmineClient,
  type RedmineErrorHints,
  type RedmineList,
  type RedmineProject,
  type RedmineQueryParams,
  type RedmineSearchResult,
  type RedmineToolLog,
  type RedmineUser,
} from './apiHelpers.js';

export const REDMINE_RULES_LABEL = 'Redmine';

export interface RedmineRules {
  allowedProjects?: string[];
  readOnly?: boolean;
}

export type RedmineToolAccess = 'read' | 'write' | 'exempt';

/**
 * Every Redmine MCP tool, classified. `write` tools are refused first thing on
 * a read-only connection; `read` tools are scoped by the client wrapper;
 * `exempt` tools touch no Redmine data. A test fails on a registered tool that
 * is missing here, on a REST catalog entry whose tool is, and on a REST write
 * route whose tool is not `write`.
 */
export const REDMINE_TOOL_ACCESS: Readonly<Record<string, RedmineToolAccess>> = {
  mintRestBearerForCurl: 'exempt',
  listRestEndpoints: 'exempt',
  listIssues: 'read',
  getIssue: 'read',
  createIssue: 'write',
  updateIssue: 'write',
  deleteIssue: 'write',
  addIssueWatcher: 'write',
  removeIssueWatcher: 'write',
  listIssueRelations: 'read',
  createIssueRelation: 'write',
  deleteIssueRelation: 'write',
  listProjects: 'read',
  getProject: 'read',
  createProject: 'write',
  updateProject: 'write',
  archiveProject: 'write',
  unarchiveProject: 'write',
  deleteProject: 'write',
  // Users are not project content; getUser's project memberships are filtered.
  listUsers: 'read',
  getUser: 'read',
  getCurrentUser: 'read',
  listTimeEntries: 'read',
  getTimeEntry: 'read',
  createTimeEntry: 'write',
  updateTimeEntry: 'write',
  deleteTimeEntry: 'write',
  listWikiPages: 'read',
  getWikiPage: 'read',
  updateWikiPage: 'write',
  deleteWikiPage: 'write',
  listVersions: 'read',
  getVersion: 'read',
  createVersion: 'write',
  updateVersion: 'write',
  deleteVersion: 'write',
  listIssueCategories: 'read',
  createIssueCategory: 'write',
  deleteIssueCategory: 'write',
  listMemberships: 'read',
  createMembership: 'write',
  deleteMembership: 'write',
  // Instance-wide lookups (trackers, statuses, …): no project content.
  listTrackers: 'read',
  listIssueStatuses: 'read',
  listIssuePriorities: 'read',
  listTimeEntryActivities: 'read',
  listCustomFields: 'read',
  searchRedmine: 'read',
};

/** Where the rules come from; tests swap the loader. */
export const redmineRulesSource: { load: (instanceId: string | undefined) => Promise<RulesState<RedmineRules>> } = {
  load: (instanceId) => loadAccessRules<RedmineRules>(instanceId),
};

/** The connection's rules, `undefined` when none are stored; throws when they cannot be read. */
export async function redmineRulesFor(session: Pick<UserSession, 'instanceId'> | undefined): Promise<RedmineRules | undefined> {
  return requireRules(await redmineRulesSource.load(session?.instanceId), REDMINE_RULES_LABEL);
}

// ---------------------------------------------------------------------------
// Project resolution, cached per connection
// ---------------------------------------------------------------------------

const PROJECT_CACHE_TTL_MS = 5 * 60_000;
const PROJECT_CACHE_MAX = 500;
const PROJECT_MAX_PAGES = 50;
/** How many allowed projects a project-less search fans out over before asking for a projectId. */
export const SEARCH_FANOUT_MAX = 10;

interface ProjectRef {
  id: string;
  identifier?: string;
  name?: string;
}

const projectCache = new Map<string, { at: number; projects: ProjectRef[] }>();

/** Test hook: forget every cached project list. */
export function clearRedmineProjectCache(): void {
  projectCache.clear();
}

function toRef(p: RedmineProject): ProjectRef | undefined {
  return p?.id === undefined ? undefined : { id: String(p.id), identifier: p.identifier, name: p.name };
}

async function fetchProjects(inner: RedmineClient): Promise<ProjectRef[]> {
  const out: ProjectRef[] = [];
  for (let page = 0; page < PROJECT_MAX_PAGES; page += 1) {
    const res = await inner.listProjects({ offset: page * REDMINE_MAX_LIMIT, limit: REDMINE_MAX_LIMIT });
    for (const p of res.items) {
      const ref = toRef(p);
      if (ref) out.push(ref);
    }
    const total = res.page.total_count;
    if (res.items.length < REDMINE_MAX_LIMIT) break;
    if (typeof total === 'number' && (page + 1) * REDMINE_MAX_LIMIT >= total) break;
  }
  return out;
}

interface ResolvedProjects {
  /** Lowercased numeric ids and identifiers of allowed projects: what a projectId argument is matched against. */
  keys: Set<string>;
  /** Numeric ids (as strings) of allowed projects: what an item's `project.id` is matched against. */
  ids: Set<string>;
}

function matchEntries(projects: ProjectRef[], entries: string[]): ResolvedProjects & { unmatched: string[] } {
  const keys = new Set<string>();
  const ids = new Set<string>();
  const unmatched: string[] = [];
  for (const entry of entries) {
    const e = entry.trim().toLowerCase();
    const hits = projects.filter(
      (p) => p.id === e || p.identifier?.toLowerCase() === e || p.name?.trim().toLowerCase() === e,
    );
    if (hits.length === 0) unmatched.push(entry);
    for (const p of hits) {
      ids.add(p.id);
      keys.add(p.id);
      if (p.identifier) keys.add(p.identifier.toLowerCase());
    }
  }
  return { keys, ids, unmatched };
}

class ProjectScope {
  private resolved?: Promise<ResolvedProjects>;

  constructor(
    private readonly inner: RedmineClient,
    private readonly entries: string[],
    private readonly cacheKey: string | undefined,
  ) {}

  allowed(): Promise<ResolvedProjects> {
    this.resolved ??= this.resolve();
    return this.resolved;
  }

  private async load(fresh: boolean): Promise<{ projects: ProjectRef[]; cached: boolean }> {
    const hit = this.cacheKey ? projectCache.get(this.cacheKey) : undefined;
    if (!fresh && hit && Date.now() - hit.at < PROJECT_CACHE_TTL_MS) return { projects: hit.projects, cached: true };
    const projects = await fetchProjects(this.inner);
    if (this.cacheKey) {
      if (projectCache.size >= PROJECT_CACHE_MAX) {
        const oldest = projectCache.keys().next().value;
        if (oldest !== undefined) projectCache.delete(oldest);
      }
      projectCache.delete(this.cacheKey);
      projectCache.set(this.cacheKey, { at: Date.now(), projects });
    }
    return { projects, cached: false };
  }

  private async resolve(): Promise<ResolvedProjects> {
    const first = await this.load(false);
    let projects = first.projects;
    const cached = first.cached;
    let result = matchEntries(projects, this.entries);
    if (result.unmatched.length && cached) {
      projects = (await this.load(true)).projects;
      result = matchEntries(projects, this.entries);
    }
    if (result.unmatched.length) {
      throw new AccessRuleDenied(
        `${REDMINE_RULES_LABEL}: the Allowed projects ${result.unmatched.length > 1 ? 'entries' : 'entry'} ` +
          `${result.unmatched.map((u) => `"${u}"`).join(', ')} ${result.unmatched.length > 1 ? 'match' : 'matches'} no project this connection can see ` +
          '(archived projects are not listed), so the call was refused rather than guess what the rule meant. ' +
          'Fix or remove it in the connection\'s Access Rules on the dashboard.',
        'not-allowed',
      );
    }
    return { keys: result.keys, ids: result.ids };
  }
}

// ---------------------------------------------------------------------------
// The wrapper
// ---------------------------------------------------------------------------

type ClientMethods = { [K in keyof RedmineClient]?: RedmineClient[K] };

/** RedmineClient methods that are plumbing, refused through the wrapper; listed for the coverage test. */
export const REDMINE_CLIENT_INTERNAL_METHODS: readonly string[] = [
  'request', 'send', 'pathOf', 'authHeaders', 'retryPastLoginBounce', 'list',
];

/** Read off a ruled client, the method names it checks (for the coverage test). */
export const REDMINE_RULED_METHODS: unique symbol = Symbol('redmineRuledMethods');

const RULE_HINT = 'Allowed projects in this connection\'s Access Rules';

function denied(message: string): AccessRuleDenied {
  return new AccessRuleDenied(`${REDMINE_RULES_LABEL}: ${message}`, 'not-allowed');
}

/** A list with the count the allowlist removed, carried on its page envelope. */
function withHidden<T>(list: RedmineList<T>, kept: T[]): RedmineList<T> {
  return { items: kept, page: { ...list.page, hiddenByRules: list.items.length - kept.length } };
}

/**
 * Wrap a client with the connection's rules. Returns the client untouched when
 * no rule is set, so an unrestricted connection pays nothing.
 */
export function ruleRedmineClient(inner: RedmineClient, rules: RedmineRules | undefined, cacheKey?: string): RedmineClient {
  const entries = (rules?.allowedProjects ?? []).map(String).filter((e) => e.trim());
  const scoped = normalizeKeyList(entries).length > 0;
  if (!scoped && !rules?.readOnly) return inner;
  const scope = scoped ? new ProjectScope(inner, entries, cacheKey) : undefined;

  const write = (action: string) => assertWriteAllowed(rules, REDMINE_RULES_LABEL, action);

  const projectRefAllowed = async (ref: unknown): Promise<boolean> => {
    if (!scope) return true;
    if (ref === undefined || ref === null || ref === '') return false;
    return (await scope.allowed()).keys.has(String(ref).trim().toLowerCase());
  };

  const assertProject = async (ref: unknown, what = 'project'): Promise<void> => {
    if (!(await projectRefAllowed(ref))) {
      throw denied(`${what} "${String(ref ?? '')}" is not one of the projects this connection may use (${RULE_HINT}; subprojects are not included unless listed), so the call was refused.`);
    }
  };

  /** True when an item's own project (by numeric id) is allowed. */
  const itemAllowed = (ids: Set<string>, project: { id?: number } | undefined): boolean =>
    project?.id !== undefined && ids.has(String(project.id));

  const assertItemProject = async (project: { id?: number; name?: string } | undefined, label: string): Promise<void> => {
    if (!scope) return;
    const { ids } = await scope.allowed();
    if (!itemAllowed(ids, project)) {
      throw denied(`${label} is in ${project?.name ? `project "${project.name}"` : 'a project'} this connection may not use (${RULE_HINT}), so the call was refused.`);
    }
  };

  const assertIssue = async (id: unknown): Promise<void> => {
    if (!scope) return;
    const res = await inner.getIssue(id as string | number);
    if (!res?.issue) throw denied(`issue #${String(id)} could not be read to check it against the access rules, so the call was refused.`);
    await assertItemProject(res.issue.project, `issue #${String(id)}`);
  };

  const assertTimeEntry = async (id: number | string): Promise<void> => {
    if (!scope) return;
    const res = await inner.getTimeEntry(id);
    if (!res?.time_entry) throw denied(`time entry #${String(id)} could not be read to check it against the access rules, so the call was refused.`);
    await assertItemProject(res.time_entry.project, `time entry #${String(id)}`);
  };

  const assertVersion = async (id: number | string): Promise<void> => {
    if (!scope) return;
    const res = await inner.getVersion(id);
    if (!res?.version) throw denied(`version #${String(id)} could not be read to check it against the access rules, so the call was refused.`);
    await assertItemProject(res.version.project, `version #${String(id)}`);
  };

  /** A record reached only by id, whose project the client has no typed getter for. */
  const assertByPath = async (path: string, key: string, label: string): Promise<void> => {
    if (!scope) return;
    const res = await inner.request<Record<string, any>>('GET', path);
    const record = res?.[key];
    if (!record) throw denied(`${label} could not be read to check it against the access rules, so the call was refused.`);
    await assertItemProject(record.project, label);
  };

  const filterByProject = async <T extends { project?: { id?: number } }>(list: RedmineList<T>): Promise<RedmineList<T>> => {
    if (!scope) return list;
    const { ids } = await scope.allowed();
    return withHidden(list, list.items.filter((item) => itemAllowed(ids, item.project)));
  };

  /** One allowed project: narrow a project-less query to it, so a page is not mostly hidden rows. */
  const narrow = async (query: RedmineQueryParams): Promise<RedmineQueryParams> => {
    if (!scope) return query;
    if (query.project_id !== undefined && query.project_id !== null && query.project_id !== '') {
      await assertProject(query.project_id);
      return query;
    }
    const { ids } = await scope.allowed();
    return ids.size === 1 ? { ...query, project_id: [...ids][0] } : query;
  };

  /** Strip memberships in projects the connection may not use from a user record. */
  const stripMemberships = async (res: { user?: RedmineUser }): Promise<{ user?: RedmineUser }> => {
    if (!scope || !res?.user?.memberships) return res;
    const { ids } = await scope.allowed();
    return { ...res, user: { ...res.user, memberships: res.user.memberships.filter((m) => itemAllowed(ids, m.project)) } };
  };

  const overrides: ClientMethods = {
    // ---- Issues ----
    listIssues: async (query) => filterByProject(await inner.listIssues(await narrow(query))),
    getIssue: async (id, include) => {
      const res = await inner.getIssue(id, include);
      if (res?.issue) await assertItemProject(res.issue.project, `issue #${String(id)}`);
      return res;
    },
    createIssue: async (issue) => {
      write('createIssue');
      await assertProject(issue.project_id);
      if (issue.parent_issue_id !== undefined) await assertIssue(issue.parent_issue_id);
      return inner.createIssue(issue);
    },
    updateIssue: async (id, issue) => {
      write('updateIssue');
      await assertIssue(id);
      // Moving an issue: the target project must be allowed as well.
      if (issue.project_id !== undefined) await assertProject(issue.project_id, 'target project');
      if (issue.parent_issue_id !== undefined && issue.parent_issue_id !== null && issue.parent_issue_id !== '') await assertIssue(issue.parent_issue_id);
      return inner.updateIssue(id, issue);
    },
    deleteIssue: async (id) => { write('deleteIssue'); await assertIssue(id); return inner.deleteIssue(id); },
    addIssueWatcher: async (id, userId) => { write('addIssueWatcher'); await assertIssue(id); return inner.addIssueWatcher(id, userId); },
    removeIssueWatcher: async (id, userId) => { write('removeIssueWatcher'); await assertIssue(id); return inner.removeIssueWatcher(id, userId); },

    // ---- Relations ----
    listIssueRelations: async (issueId) => { await assertIssue(issueId); return inner.listIssueRelations(issueId); },
    createIssueRelation: async (issueId, relation) => {
      write('createIssueRelation');
      await assertIssue(issueId);
      if (relation.issue_to_id !== undefined) await assertIssue(relation.issue_to_id);
      return inner.createIssueRelation(issueId, relation);
    },
    deleteIssueRelation: async (relationId) => {
      write('deleteIssueRelation');
      if (scope) {
        const res = await inner.request<{ relation?: { issue_id?: number; issue_to_id?: number } }>(
          'GET', `/relations/${encodeURIComponent(String(relationId))}.json`,
        );
        if (!res?.relation?.issue_id) throw denied(`relation #${String(relationId)} could not be read to check it against the access rules, so the call was refused.`);
        await assertIssue(res.relation.issue_id);
        if (res.relation.issue_to_id) await assertIssue(res.relation.issue_to_id);
      }
      return inner.deleteIssueRelation(relationId);
    },

    // ---- Projects ----
    listProjects: async (query) => {
      const list = await inner.listProjects(query);
      if (!scope) return list;
      const { ids } = await scope.allowed();
      return withHidden(list, list.items.filter((p) => p.id !== undefined && ids.has(String(p.id))));
    },
    getProject: async (id, include) => {
      await assertProject(id);
      const res = await inner.getProject(id, include);
      if (res?.project) await assertItemProject(res.project, `project "${String(id)}"`);
      return res;
    },
    createProject: async (project) => {
      write('createProject');
      if (scope) {
        throw denied(`a new project would be outside the projects this connection may use (${RULE_HINT}), so creating one was refused. Create it in Redmine, then add it to the rule.`);
      }
      return inner.createProject(project);
    },
    updateProject: async (id, project) => {
      write('updateProject');
      await assertProject(id);
      if (project.parent_id !== undefined && project.parent_id !== null) await assertProject(project.parent_id, 'new parent project');
      return inner.updateProject(id, project);
    },
    archiveProject: async (id) => { write('archiveProject'); await assertProject(id); return inner.archiveProject(id); },
    unarchiveProject: async (id) => { write('unarchiveProject'); await assertProject(id); return inner.unarchiveProject(id); },
    deleteProject: async (id) => { write('deleteProject'); await assertProject(id); return inner.deleteProject(id); },

    // ---- Users ----
    listUsers: (query) => inner.listUsers(query),
    getUser: async (id, include) => stripMemberships(await inner.getUser(id, include)),
    getCurrentUser: async (include) => stripMemberships(await inner.getCurrentUser(include)),

    // ---- Time entries ----
    listTimeEntries: async (query) => filterByProject(await inner.listTimeEntries(await narrow(query))),
    listProjectTimeEntries: async (projectId, query) => {
      await assertProject(projectId);
      // Filtered too: the project route folds in subprojects' entries.
      return filterByProject(await inner.listProjectTimeEntries(projectId, query));
    },
    getTimeEntry: async (id) => {
      const res = await inner.getTimeEntry(id);
      if (res?.time_entry) await assertItemProject(res.time_entry.project, `time entry #${String(id)}`);
      return res;
    },
    createTimeEntry: async (entry) => {
      write('createTimeEntry');
      if (scope && entry.project_id === undefined && entry.issue_id === undefined) {
        throw denied(`a time entry needs a project or issue while this connection is limited to certain projects (${RULE_HINT}).`);
      }
      if (entry.project_id !== undefined) await assertProject(entry.project_id);
      if (entry.issue_id !== undefined) await assertIssue(entry.issue_id);
      return inner.createTimeEntry(entry);
    },
    updateTimeEntry: async (id, entry) => {
      write('updateTimeEntry');
      await assertTimeEntry(id);
      if (entry.project_id !== undefined) await assertProject(entry.project_id, 'target project');
      if (entry.issue_id !== undefined) await assertIssue(entry.issue_id);
      return inner.updateTimeEntry(id, entry);
    },
    deleteTimeEntry: async (id) => { write('deleteTimeEntry'); await assertTimeEntry(id); return inner.deleteTimeEntry(id); },

    // ---- Wiki ----
    listWikiPages: async (projectId) => { await assertProject(projectId); return inner.listWikiPages(projectId); },
    getWikiPage: async (projectId, title, version) => { await assertProject(projectId); return inner.getWikiPage(projectId, title, version); },
    updateWikiPage: async (projectId, title, page) => { write('updateWikiPage'); await assertProject(projectId); return inner.updateWikiPage(projectId, title, page); },
    deleteWikiPage: async (projectId, title) => { write('deleteWikiPage'); await assertProject(projectId); return inner.deleteWikiPage(projectId, title); },

    // ---- Versions ----
    listVersions: async (projectId) => {
      await assertProject(projectId);
      // Versions shared from other projects are listed here too; keep only the
      // ones owned by an allowed project.
      return filterByProject(await inner.listVersions(projectId));
    },
    getVersion: async (id) => {
      const res = await inner.getVersion(id);
      if (res?.version) await assertItemProject(res.version.project, `version #${String(id)}`);
      return res;
    },
    createVersion: async (projectId, version) => { write('createVersion'); await assertProject(projectId); return inner.createVersion(projectId, version); },
    updateVersion: async (id, version) => { write('updateVersion'); await assertVersion(id); return inner.updateVersion(id, version); },
    deleteVersion: async (id) => { write('deleteVersion'); await assertVersion(id); return inner.deleteVersion(id); },

    // ---- Issue categories ----
    listIssueCategories: async (projectId) => { await assertProject(projectId); return inner.listIssueCategories(projectId); },
    createIssueCategory: async (projectId, category) => { write('createIssueCategory'); await assertProject(projectId); return inner.createIssueCategory(projectId, category); },
    deleteIssueCategory: async (id, reassignToId) => {
      write('deleteIssueCategory');
      await assertByPath(`/issue_categories/${encodeURIComponent(String(id))}.json`, 'issue_category', `issue category #${String(id)}`);
      return inner.deleteIssueCategory(id, reassignToId);
    },

    // ---- Memberships ----
    listMemberships: async (projectId, query) => { await assertProject(projectId); return inner.listMemberships(projectId, query); },
    createMembership: async (projectId, membership) => { write('createMembership'); await assertProject(projectId); return inner.createMembership(projectId, membership); },
    deleteMembership: async (id) => {
      write('deleteMembership');
      await assertByPath(`/memberships/${encodeURIComponent(String(id))}.json`, 'membership', `membership #${String(id)}`);
      return inner.deleteMembership(id);
    },

    // ---- Instance-wide lookups: no project content ----
    listTrackers: () => inner.listTrackers(),
    listIssueStatuses: () => inner.listIssueStatuses(),
    listIssuePriorities: () => inner.listIssuePriorities(),
    listTimeEntryActivities: () => inner.listTimeEntryActivities(),
    listCustomFields: () => inner.listCustomFields(),

    // ---- Search ----
    search: async (query) => {
      if (!scope) return inner.search(query);
      // Search results carry no project, so they cannot be filtered after the
      // fact. Instead every search is pinned to allowed projects: with project_id
      // and no `scope`, Redmine searches exactly that project (not its
      // subprojects, not "all").
      const pinned: RedmineQueryParams = { ...query, scope: undefined };
      if (query.project_id !== undefined && query.project_id !== null && query.project_id !== '') {
        await assertProject(query.project_id);
        return inner.search(pinned);
      }
      const { ids } = await scope.allowed();
      const projectIds = [...ids];
      if (projectIds.length === 1) return inner.search({ ...pinned, project_id: projectIds[0] });
      if (projectIds.length > SEARCH_FANOUT_MAX) {
        throw denied(`a search across all ${projectIds.length} allowed projects is too wide here; pass projectId to search one of them (${RULE_HINT}).`);
      }
      const offset = Number(query.offset ?? 0) || 0;
      const limit = Number(query.limit ?? 25) || 25;
      if (offset + limit > REDMINE_MAX_LIMIT) {
        throw denied(`a search across several allowed projects can only page through the first ${REDMINE_MAX_LIMIT} results; pass projectId to page further (${RULE_HINT}).`);
      }
      const pages = await Promise.all(
        projectIds.map((id) => inner.search({ ...pinned, project_id: id, offset: 0, limit: offset + limit })),
      );
      const merged: RedmineSearchResult[] = pages
        .flatMap((p) => p.items)
        .sort((a, b) => String(b.datetime ?? '').localeCompare(String(a.datetime ?? '')));
      const total = pages.reduce((sum, p) => sum + (p.page.total_count ?? p.items.length), 0);
      return { items: merged.slice(offset, offset + limit), page: { total_count: total, offset, limit } };
    },
  };

  return new Proxy(inner, {
    get(target, prop, _receiver) {
      if (prop === REDMINE_RULED_METHODS) return Object.keys(overrides);
      if (typeof prop === 'string' && Object.prototype.hasOwnProperty.call(overrides, prop)) {
        return (overrides as Record<string, unknown>)[prop];
      }
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      return () => {
        throw denied(`"${String(prop)}" is not covered by this connection's access rules, so it was refused.`);
      };
    },
  });
}

/**
 * The MCP tools' entry point: classify, load the rules (refusing when they
 * cannot be read), refuse a write on a read-only connection before anything
 * reaches Redmine, then run the body against the ruled client.
 */
export async function withRuledRedmineClient<T>(
  tool: string,
  prefix: string,
  session: UserSession | undefined,
  log: RedmineToolLog,
  fn: (client: RedmineClient) => Promise<T>,
  hints: RedmineErrorHints = {},
): Promise<T> {
  const access = REDMINE_TOOL_ACCESS[tool];
  if (!access) throw denied(`"${tool}" has no access-rule classification, so it was refused.`);
  const rules = await redmineRulesFor(session);
  if (access === 'write') assertWriteAllowed(rules, REDMINE_RULES_LABEL, tool);
  return withRedmineClient(prefix, session, log, (client) => fn(ruleRedmineClient(client, rules, session?.instanceId)), hints);
}

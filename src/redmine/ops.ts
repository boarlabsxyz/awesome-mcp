// src/redmine/ops.ts
// One exported function per Redmine tool body.
//
// The tool bodies live here rather than inline in server.ts so they can be
// driven directly against a mocked client in tests — the same split HubSpot
// uses (src/hubspot/server.ts `op*` + src/__tests__/hubspot/serverOps.test.ts).
// server.ts keeps the descriptions, annotations and schemas; this file keeps
// the behaviour.

import { UserError } from 'fastmcp';

import { RedirectRefusedError } from '../util/jsonApiRequest.js';
import { AccessRuleDenied } from '../accessRules/core.js';
import { z } from 'zod';

import {
  RedmineClient,
  RedmineList,
  RedmineQueryParams,
  RedmineToolLog,
  formatCategoryList,
  formatCustomFieldDefList,
  formatIssue,
  formatIssueList,
  formatMembershipList,
  formatProject,
  formatProjectList,
  formatRefList,
  formatRelationList,
  formatSearchResults,
  formatTimeEntry,
  formatTimeEntryList,
  REDMINE_MAX_LIMIT,
  type RedmineTimeEntry,
  type TimeEntryScanContext,
  formatUser,
  formatUserList,
  formatVersion,
  formatVersionList,
  formatWikiPage,
  formatWikiPageList,
  mergeCustomFieldFilters,
  noteRedmineEvidence,
  type RedminePage,
} from './apiHelpers.js';
import {
  listIssuesSchema,
  getIssueSchema,
  deleteIssueSchema,
  addIssueWatcherSchema,
  removeIssueWatcherSchema,
  listIssueRelationsSchema,
  createIssueRelationSchema,
  deleteIssueRelationSchema,
  listProjectsSchema,
  getProjectSchema,
  createProjectSchema,
  updateProjectSchema,
  archiveProjectSchema,
  unarchiveProjectSchema,
  deleteProjectSchema,
  listUsersSchema,
  getUserSchema,
  getCurrentUserSchema,
  listTimeEntriesSchema,
  getTimeEntrySchema,
  updateTimeEntrySchema,
  deleteTimeEntrySchema,
  listWikiPagesSchema,
  getWikiPageSchema,
  updateWikiPageSchema,
  deleteWikiPageSchema,
  listVersionsSchema,
  getVersionSchema,
  createVersionSchema,
  updateVersionSchema,
  deleteVersionSchema,
  listIssueCategoriesSchema,
  createIssueCategorySchema,
  deleteIssueCategorySchema,
  listMembershipsSchema,
  createMembershipSchema,
  deleteMembershipSchema,
  searchRedmineSchema,
  createIssueSchema,
  updateIssueSchema,
  createTimeEntrySchema,
} from './schemas.js';

/** Strip undefined values so a PUT body never clears a field the caller left out. */
export function compact(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/**
 * Map the shared issue-write args onto Redmine's snake_case body keys.
 *
 * Exported for the same reason the query builders are: POST
 * /api/v1/redmine/issues needs exactly this mapping, and a second copy in
 * webServer.ts would silently stop carrying a field the moment either side
 * grows one.
 */
export function issueBody(args: Record<string, any>): Record<string, unknown> {
  return compact({
    subject: args.subject,
    description: args.description,
    notes: args.notes,
    private_notes: args.privateNotes,
    tracker_id: args.trackerId,
    status_id: args.statusId,
    priority_id: args.priorityId,
    category_id: args.categoryId,
    fixed_version_id: args.fixedVersionId,
    assigned_to_id: args.assignedToId,
    parent_issue_id: args.parentIssueId,
    watcher_user_ids: args.watcherUserIds,
    start_date: args.startDate,
    due_date: args.dueDate,
    estimated_hours: args.estimatedHours,
    done_ratio: args.doneRatio,
    is_private: args.isPrivate,
    custom_fields: args.customFields,
  });
}

// ---------------------------------------------------------------------------
// Query builders.
//
// Exported because the /api/v1/redmine/* GET siblings need the SAME camelCase →
// Redmine-filter mapping, and two of these carry a gotcha that must not be
// re-derived per caller: mergeCustomFieldFilters refuses any key that is not
// `cf_<digits>` (Redmine silently drops an unknown filter, which widens the
// result set and reads as "the filter matched everything"), and Redmine's search
// flags are PRESENCE flags, so a falsy one has to be omitted rather than sent.
// ---------------------------------------------------------------------------

/** Redmine issue filters for `listIssues`. */
export function issueListQuery(args: z.infer<typeof listIssuesSchema>): RedmineQueryParams {
  return mergeCustomFieldFilters(
    {
      project_id: args.projectId,
      subproject_id: args.subprojectId,
      tracker_id: args.trackerId,
      status_id: args.statusId,
      assigned_to_id: args.assignedToId,
      author_id: args.authorId,
      parent_id: args.parentId,
      issue_id: args.issueIds,
      subject: args.subject,
      created_on: args.createdOn,
      updated_on: args.updatedOn,
      sort: args.sort,
      include: args.include,
      offset: args.offset,
      limit: args.limit,
    },
    args.customFields,
  );
}

/** Body of the `listIssues` tool. */
export async function opListIssues(client: RedmineClient, args: z.infer<typeof listIssuesSchema>, log: RedmineToolLog): Promise<string> {
  log.info(`Listing Redmine issues (project=${args.projectId ?? 'all'}, status=${args.statusId ?? 'open'}, offset=${args.offset})`);
  const res = await client.listIssues(issueListQuery(args));
  return formatIssueList(res.items, res.page);
}

/** Body of the `getIssue` tool. */
export async function opGetIssue(client: RedmineClient, args: z.infer<typeof getIssueSchema>, log: RedmineToolLog): Promise<string> {
  log.info(`Fetching Redmine issue ${args.issueId}`);
  const res = await client.getIssue(args.issueId, args.include);
  if (!res?.issue) throw new UserError('Issue not found.');
  return formatIssue(res.issue);
}

/** Body of the `createIssue` tool. */
export async function opCreateIssue(client: RedmineClient, args: z.infer<typeof createIssueSchema>, log: RedmineToolLog): Promise<string> {
  log.info(`Creating Redmine issue in project ${args.projectId}`);
  const res = await client.createIssue({ project_id: args.projectId, ...issueBody(args) });
  if (!res?.issue?.id) throw new UserError('Redmine accepted the request but returned no issue.');
  return `Created issue #${res.issue.id}: ${res.issue.subject ?? args.subject}`;
}

/** Body of the `updateIssue` tool. */
export async function opUpdateIssue(client: RedmineClient, args: z.infer<typeof updateIssueSchema>, log: RedmineToolLog): Promise<string> {
  const body = issueBody(args);
  if (Object.keys(body).length === 0) {
    throw new UserError('Nothing to update — pass at least one field to change, or `notes` to add a comment.');
  }
  log.info(`Updating Redmine issue ${args.issueId} (${Object.keys(body).join(', ')})`);
  await client.updateIssue(args.issueId, body);
  // Redmine answers 204 with no body, so re-read to report the record as it now stands.
  const res = await client.getIssue(args.issueId);
  return res?.issue ? formatIssue(res.issue) : `Updated issue #${args.issueId}.`;
}

/** Body of the `deleteIssue` tool. */
export async function opDeleteIssue(client: RedmineClient, args: z.infer<typeof deleteIssueSchema>, log: RedmineToolLog): Promise<string> {
  log.info(`Deleting Redmine issue ${args.issueId}`);
  await client.deleteIssue(args.issueId);
  return `Deleted issue #${args.issueId} permanently.`;
}

/** Body of the `addIssueWatcher` tool. */
export async function opAddIssueWatcher(client: RedmineClient, args: z.infer<typeof addIssueWatcherSchema>, log: RedmineToolLog): Promise<string> {
  log.info(`Adding watcher ${args.userId} to Redmine issue ${args.issueId}`);
  await client.addIssueWatcher(args.issueId, args.userId);
  return `Added user #${args.userId} as a watcher on issue #${args.issueId}.`;
}

/** Body of the `removeIssueWatcher` tool. */
export async function opRemoveIssueWatcher(client: RedmineClient, args: z.infer<typeof removeIssueWatcherSchema>, log: RedmineToolLog): Promise<string> {
  log.info(`Removing watcher ${args.userId} from Redmine issue ${args.issueId}`);
  await client.removeIssueWatcher(args.issueId, args.userId);
  return `Removed user #${args.userId} from the watchers of issue #${args.issueId}.`;
}

/** Body of the `listIssueRelations` tool. */
export async function opListIssueRelations(client: RedmineClient, args: z.infer<typeof listIssueRelationsSchema>, log: RedmineToolLog): Promise<string> {
  log.info(`Listing relations for Redmine issue ${args.issueId}`);
  const res = await client.listIssueRelations(args.issueId);
  return formatRelationList(res.items, res.page);
}

/** Redmine body for `createIssueRelation`. */
export function relationBody(args: z.infer<typeof createIssueRelationSchema>): Record<string, unknown> {
  return compact({
    issue_to_id: args.issueToId,
    relation_type: args.relationType,
    delay: args.delay,
  });
}

/** Body of the `createIssueRelation` tool. */
export async function opCreateIssueRelation(client: RedmineClient, args: z.infer<typeof createIssueRelationSchema>, log: RedmineToolLog): Promise<string> {
  log.info(`Relating Redmine issue ${args.issueId} ${args.relationType} ${args.issueToId}`);
  const res = await client.createIssueRelation(args.issueId, relationBody(args));
  return `Created relation #${res?.relation?.id ?? '?'}: issue #${args.issueId} ${args.relationType} issue #${args.issueToId}.`;
}

/** Body of the `deleteIssueRelation` tool. */
export async function opDeleteIssueRelation(client: RedmineClient, args: z.infer<typeof deleteIssueRelationSchema>, log: RedmineToolLog): Promise<string> {
  log.info(`Deleting Redmine issue relation ${args.relationId}`);
  await client.deleteIssueRelation(args.relationId);
  return `Deleted relation #${args.relationId}.`;
}

/** Redmine query for `listProjects`. */
export function projectListQuery(args: z.infer<typeof listProjectsSchema>): RedmineQueryParams {
  return { include: args.include, offset: args.offset, limit: args.limit };
}

/** Body of the `listProjects` tool. */
export async function opListProjects(client: RedmineClient, args: z.infer<typeof listProjectsSchema>, log: RedmineToolLog): Promise<string> {
  log.info(`Listing Redmine projects (offset=${args.offset}, limit=${args.limit})`);
  const res = await client.listProjects(projectListQuery(args));
  return formatProjectList(res.items, res.page, args.include);
}

/** Body of the `getProject` tool. */
export async function opGetProject(client: RedmineClient, args: z.infer<typeof getProjectSchema>, log: RedmineToolLog): Promise<string> {
  log.info(`Fetching Redmine project ${args.projectId}`);
  const res = await client.getProject(args.projectId, args.include);
  if (!res?.project) throw new UserError('Project not found.');
  return formatProject(res.project, args.include);
}

/** Redmine body shared by `createProject` and `updateProject`; undefined keys are dropped. */
export function projectBody(args: Partial<z.infer<typeof createProjectSchema>>): Record<string, unknown> {
  return compact({
    name: args.name,
    identifier: args.identifier,
    description: args.description,
    homepage: args.homepage,
    is_public: args.isPublic,
    parent_id: args.parentId,
    inherit_members: args.inheritMembers,
    tracker_ids: args.trackerIds,
    enabled_module_names: args.enabledModuleNames,
  });
}

/** Body of the `createProject` tool. */
export async function opCreateProject(client: RedmineClient, args: z.infer<typeof createProjectSchema>, log: RedmineToolLog): Promise<string> {
  log.info(`Creating Redmine project ${args.identifier}`);
  const res = await client.createProject(projectBody(args));
  return res?.project ? formatProject(res.project) : `Created project ${args.identifier}.`;
}

/** Body of the `updateProject` tool. */
export async function opUpdateProject(client: RedmineClient, args: z.infer<typeof updateProjectSchema>, log: RedmineToolLog): Promise<string> {
  const body = projectBody(args);
  if (Object.keys(body).length === 0) throw new UserError('Nothing to update — pass at least one field to change.');
  log.info(`Updating Redmine project ${args.projectId} (${Object.keys(body).join(', ')})`);
  await client.updateProject(args.projectId, body);
  const res = await client.getProject(args.projectId);
  return res?.project ? formatProject(res.project) : `Updated project ${args.projectId}.`;
}

/** Body of the `archiveProject` tool. */
export async function opArchiveProject(client: RedmineClient, args: z.infer<typeof archiveProjectSchema>, log: RedmineToolLog): Promise<string> {
  log.info(`Archiving Redmine project ${args.projectId}`);
  await client.archiveProject(args.projectId);
  return `Archived project ${args.projectId}. Use unarchiveProject to restore it.`;
}

/** Body of the `unarchiveProject` tool. */
export async function opUnarchiveProject(client: RedmineClient, args: z.infer<typeof unarchiveProjectSchema>, log: RedmineToolLog): Promise<string> {
  log.info(`Unarchiving Redmine project ${args.projectId}`);
  await client.unarchiveProject(args.projectId);
  return `Unarchived project ${args.projectId}.`;
}

/** Body of the `deleteProject` tool. */
export async function opDeleteProject(client: RedmineClient, args: z.infer<typeof deleteProjectSchema>, log: RedmineToolLog): Promise<string> {
  log.info(`Deleting Redmine project ${args.projectId}`);
  await client.deleteProject(args.projectId);
  return `Deleted project ${args.projectId} and all of its contents permanently.`;
}

/** Redmine query for `listUsers`. */
export function userListQuery(args: z.infer<typeof listUsersSchema>): RedmineQueryParams {
  return {
    status: args.status,
    name: args.name,
    group_id: args.groupId,
    offset: args.offset,
    limit: args.limit,
  };
}

/** Body of the `listUsers` tool. */
export async function opListUsers(client: RedmineClient, args: z.infer<typeof listUsersSchema>, log: RedmineToolLog): Promise<string> {
  log.info(`Listing Redmine users (name=${args.name ?? 'any'}, offset=${args.offset})`);
  const res = await client.listUsers(userListQuery(args));
  return formatUserList(res.items, res.page);
}

/** Body of the `getUser` tool. */
export async function opGetUser(client: RedmineClient, args: z.infer<typeof getUserSchema>, log: RedmineToolLog): Promise<string> {
  log.info(`Fetching Redmine user ${args.userId}`);
  const res = await client.getUser(args.userId, args.include);
  if (!res?.user) throw new UserError('User not found.');
  return formatUser(res.user, args.include);
}

/** Body of the `getCurrentUser` tool. */
export async function opGetCurrentUser(client: RedmineClient, args: z.infer<typeof getCurrentUserSchema>, log: RedmineToolLog): Promise<string> {
  log.info('Fetching current Redmine user');
  const res = await client.getCurrentUser(args.include);
  if (!res?.user) throw new UserError('Could not resolve the current user.');
  return formatUser(res.user, args.include);
}

/** Redmine query for `listTimeEntries`. */
export function timeEntryListQuery(args: z.infer<typeof listTimeEntriesSchema>): RedmineQueryParams {
  return {
    project_id: args.projectId,
    issue_id: args.issueId,
    user_id: args.userId,
    activity_id: args.activityId,
    spent_on: args.spentOn,
    from: args.from,
    to: args.to,
    offset: args.offset,
    limit: args.limit,
  };
}

/**
 * Ceiling on an `allPages` scan.
 *
 * At the 100-per-page cap that is 50 requests, which is already a lot to spend
 * on one tool call. A set larger than this is a reporting job rather than a
 * question, and the answer says the scan was bounded rather than presenting a
 * floor as a total — the same rule searchDocs follows.
 */
const TIME_ENTRY_SCAN_MAX = 5_000;

/**
 * Page to the end of a time-entry query.
 *
 * Exists because the hours total is the thing callers actually want and a
 * single page cannot produce it: Redmine caps `limit` at 100, so "hours per
 * person for the last nine months" computed from one response is wrong by
 * however much did not fit, with nothing in the output to say so.
 *
 * Returns the entries plus whether the ceiling cut the scan short — the
 * formatter needs to know, because a bounded total that claims to be complete
 * is worse than an obviously partial one.
 */
async function scanAllTimeEntries(
  client: RedmineClient,
  args: z.infer<typeof listTimeEntriesSchema>,
  log: RedmineToolLog,
  /**
   * How one page is fetched. Defaults to the workspace-wide route; the
   * per-project fallback passes the project-scoped one, which is a genuinely
   * DIFFERENT path rather than the same path with a `project_id` parameter.
   */
  fetchPage: (query: RedmineQueryParams) => Promise<RedmineList<RedmineTimeEntry>> =
    (query) => client.listTimeEntries(query),
): Promise<{ items: RedmineTimeEntry[]; total?: number; truncated: boolean; hidden: number }> {
  const items: RedmineTimeEntry[] = [];
  let offset = 0;
  let total: number | undefined;
  // Rows the access rules removed. They still came back from Redmine, so they
  // count towards "was this page full" and "have we read everything" — judging
  // by the visible rows alone would stop a scan early and under-report hours.
  let hidden = 0;
  for (;;) {
    const page = await fetchPage(timeEntryListQuery({ ...args, offset, limit: REDMINE_MAX_LIMIT }));
    const pageHidden = page.page.hiddenByRules ?? 0;
    items.push(...page.items);
    hidden += pageHidden;
    const returned = page.items.length + pageHidden;
    total = page.page.total_count ?? total;
    offset += REDMINE_MAX_LIMIT;
    // Stop on a short page as well as on the reported total: a plugin that
    // omits total_count would otherwise loop to the 5000 ceiling, spending 50
    // requests to re-read nothing.
    if (returned === 0 || returned < REDMINE_MAX_LIMIT) break;
    if (typeof total === 'number' && items.length + hidden >= total) break;
    if (items.length + hidden >= TIME_ENTRY_SCAN_MAX) {
      log.info(`Time-entry scan stopped at the ${TIME_ENTRY_SCAN_MAX}-entry ceiling`);
      return { items, total, truncated: true, hidden };
    }
  }
  return { items, total, truncated: false, hidden };
}

/**
 * Sum the same query one project at a time.
 *
 * `/time_entries.json` is a single route and can be broken on its own — one
 * instance served every other endpoint fine while a proxy rule bounced that
 * one to the sign-in page. The per-project route `/projects/{id}/time_entries.json`
 * is a different route with the same data, so it is a real way out rather than
 * a retry of the same failure.
 *
 * Only attempted when no project was named (naming one already uses a
 * project-scoped query) and only after the global list has failed, because it
 * costs one request per project plus the project list itself.
 */
async function scanTimeEntriesPerProject(
  client: RedmineClient,
  args: z.infer<typeof listTimeEntriesSchema>,
  log: RedmineToolLog,
): Promise<{
  items: RedmineTimeEntry[];
  projectsScanned: number;
  projectsTotal?: number;
  failed: string[];
  truncated: boolean;
  /** Projects Redmine listed at all, whether or not one could be requested. */
  listed: number;
  /** Projects the project-scoped route was actually requested for. */
  attempted: number;
  /** Of those, how many Redmine REFUSED (401/403) rather than failed otherwise. */
  denied: number;
  /** Entries the access rules removed (subprojects outside the allowlist). */
  hidden: number;
}> {
  const projects = await client.listProjects({ offset: 0, limit: REDMINE_MAX_LIMIT });
  // Deduplicated by entry id, which is not a belt-and-braces measure: Redmine
  // scopes a project query to the project AND its subprojects when
  // `display_subprojects_issues` is on (the default), so a child project's
  // entries come back under the parent as well as under the child. Summing the
  // raw concatenation would report hours HIGHER than reality, which is worse
  // than the documented floor — a floor is conservative, an over-count is just
  // wrong. Skipping child projects instead would be wrong in the other
  // direction on an instance where that setting is off, and the setting is not
  // readable through the API; deduplication is correct either way.
  const byId = new Map<string, RedmineTimeEntry>();
  const unidentified: RedmineTimeEntry[] = [];
  const failed: string[] = [];
  let scanned = 0;
  let truncated = false;
  let deniedInARow = 0;
  let attempted = 0;
  let denied = 0;
  let hidden = 0;
  const collected = () => byId.size + unidentified.length;

  for (const project of projects.items) {
    const id = project.identifier ?? (project.id !== undefined ? String(project.id) : '');
    if (!id) continue;
    // The ceiling is on the TOTAL, not per project. Applying it per project
    // would let 100 projects accumulate 100x it — 50 requests each, which is a
    // tool call that never returns rather than one that returns a bounded
    // answer.
    if (collected() >= TIME_ENTRY_SCAN_MAX) {
      log.info(`Per-project time-entry scan stopped at the ${TIME_ENTRY_SCAN_MAX}-entry ceiling`);
      truncated = true;
      break;
    }
    attempted += 1;
    try {
      const scoped = await scanAllTimeEntries(
        client,
        args,
        log,
        // The project-scoped PATH, not `project_id` on the broken one. Passing
        // the project through the query would re-request the exact route that
        // just failed, once per project, each one also paying the login-bounce
        // retries — ~300 requests to produce an empty result.
        (query) => client.listProjectTimeEntries(id, { ...query, project_id: undefined }),
      );
      for (const entry of scoped.items) {
        if (entry.id === undefined) unidentified.push(entry);
        else byId.set(String(entry.id), entry);
      }
      if (scoped.truncated) truncated = true;
      hidden += scoped.hidden;
      scanned += 1;
    } catch (projectErr: any) {
      // The connection's own rules are an answer, not a broken route to sweep past.
      if (projectErr instanceof AccessRuleDenied) throw projectErr;
      // One project failing (archived, module disabled, no permission) must not
      // lose the projects that answered — but it does mean the total is a floor,
      // which is why the names are collected rather than swallowed.
      failed.push(project.name ?? id);
      // Nothing has answered yet and this one REFUSED. If the account really
      // lacks the permission, so will all 100, and the sweep is then just a
      // slow way to the message the first failure already carried. Only
      // consecutive refusals count, and only before anything has been
      // collected: once one project has answered, the route plainly works and
      // the rest of the list is worth finishing.
      if (isDenial(projectErr)) denied += 1;
      if (scanned === 0 && isDenial(projectErr)) {
        deniedInARow += 1;
        if (deniedInARow >= DENIAL_PROBE_LIMIT) {
          log.info(
            `Per-project time-entry scan abandoned: the first ${deniedInARow} project(s) all refused, ` +
            'so this is a refusal rather than a blocked route',
          );
          break;
        }
      } else {
        deniedInARow = 0;
      }
    }
  }
  return {
    items: [...byId.values(), ...unidentified],
    projectsScanned: scanned,
    // Projects the access rules removed were left out on purpose, not "not
    // scanned": they do not make the total a floor.
    projectsTotal: projects.page.total_count !== undefined
      ? projects.page.total_count - (projects.page.hiddenByRules ?? 0)
      : undefined,
    failed,
    truncated,
    listed: projects.items.length,
    attempted,
    denied,
    hidden,
  };
}

/**
 * What the sweep proved, in the words the observations support — which is the
 * whole thesis of this change applied to its own message.
 *
 * `projectsScanned === 0` has four causes and only ONE of them is evidence:
 * every attempt was refused. An empty project list and a list whose entries
 * carry no usable identifier mean the other route was never exercised, so
 * claiming it "refused too" asserts a conclusion from zero observations; and a
 * 404 or a 5xx is a failure but not a refusal, so it cannot carry "this is not
 * one blocked path" either. Returns null when there is nothing honest to add,
 * because no note is better than one that argues against the diagnosis.
 */
function perProjectSweepEvidence(sweep: {
  listed: number;
  attempted: number;
  denied: number;
}): string | null {
  const route = 'The project-scoped route /projects/{id}/time_entries.json';
  if (sweep.attempted === 0) {
    return sweep.listed === 0
      ? `${route} was never tried: Redmine listed no projects for this account, so the project list is the ` +
        'thing to look at first — it says nothing either way about the time-entry route.'
      : `${route} was never tried: none of the ${sweep.listed} project(s) Redmine listed carried an id or ` +
        'identifier to request one with.';
  }
  if (sweep.denied === sweep.attempted) {
    return `${route} was tried on ${sweep.attempted} project(s) and refused there too, so this is not one ` +
      'blocked path.';
  }
  return (
    `${route} was tried on ${sweep.attempted} project(s) and failed there too` +
    `${sweep.denied > 0 ? ` (${sweep.denied} refused, the rest failed for another reason)` : ''} — some of ` +
    'those were not refusals, so they do not say whether this route is blocked.'
  );
}

/**
 * The whole-set time-entry read, shared by the MCP tool and the REST route.
 *
 * Exported rather than kept inside the op because both surfaces need the
 * entries AND the scan context: the REST route returns the context as data so
 * a curl client can tell a total from a floor, and the tool renders it. A
 * second copy on either side would be the drift the ops split exists to stop.
 */
export async function scanTimeEntries(
  client: RedmineClient,
  args: z.infer<typeof listTimeEntriesSchema>,
  log: RedmineToolLog,
): Promise<{ items: RedmineTimeEntry[]; scan: TimeEntryScanContext }> {
  try {
    const scan = await scanAllTimeEntries(client, args, log);
    return {
      items: scan.items,
      scan: {
        scanned: { total: scan.total, truncated: scan.truncated, ceiling: TIME_ENTRY_SCAN_MAX },
        ...(scan.hidden ? { hiddenByRules: scan.hidden } : {}),
      },
    };
  } catch (err: any) {
    if (!isGlobalRouteWorthRetrying(err)) throw err;
    // A named project needs no sweep at all: it has exactly ONE other route,
    // and this is the case the old guard refused outright on the grounds that
    // "naming one already uses a project-scoped query". It does not — naming
    // one adds `project_id` to /time_entries.json, which is the same route
    // that just failed. So the single case with the cheapest way out was the
    // one case with no way out.
    if (args.projectId) {
      const projectId = args.projectId;
      log.info(`Workspace-wide time-entry scan failed; scanning project ${projectId} on its own route`);
      try {
        const scoped = await scanAllTimeEntries(
          client,
          args,
          log,
          (query) => client.listProjectTimeEntries(projectId, { ...query, project_id: undefined }),
        );
        return {
          items: scoped.items,
          scan: {
            scanned: { total: scoped.total, truncated: scoped.truncated, ceiling: TIME_ENTRY_SCAN_MAX },
            projectRoute: { projectId, reason: err?.message ?? 'the workspace-wide route failed' },
            ...(scoped.hidden ? { hiddenByRules: scoped.hidden } : {}),
          },
        };
      } catch (projectErr: any) {
        noteRedmineEvidence(err, projectRouteEvidence(projectId, err, projectErr));
        throw err;
      }
    }
    log.info('Global /time_entries.json failed; falling back to a per-project scan');
    let perProject: Awaited<ReturnType<typeof scanTimeEntriesPerProject>>;
    try {
      perProject = await scanTimeEntriesPerProject(client, args, log);
    } catch {
      throw err; // the fallback failed too — report the original, which names the real problem
    }
    // Nothing answered. Reporting that as an empty result with a note would
    // read as "this workspace logged no hours", and would bury the redirect
    // (or whatever it was) that is the actual thing to fix.
    if (perProject.projectsScanned === 0) {
      const evidence = perProjectSweepEvidence(perProject);
      if (evidence) noteRedmineEvidence(err, evidence);
      throw err;
    }
    return {
      items: perProject.items,
      scan: {
        scanned: { truncated: perProject.truncated, ceiling: TIME_ENTRY_SCAN_MAX },
        perProject: {
          scanned: perProject.projectsScanned,
          total: perProject.projectsTotal,
          failed: perProject.failed,
          reason: err?.message ?? 'the workspace-wide time-entry list failed',
        },
        ...(perProject.hidden ? { hiddenByRules: perProject.hidden } : {}),
      },
    };
  }
}

/**
 * The note a single-page read needs when it came from the fallback route.
 *
 * Exported so the REST twin renders the identical line — the two surfaces
 * share the fetch, so they must share what it says about itself, or a curl
 * client and an LLM get different accounts of the same call.
 */
export function projectRouteNotes(projectRoute?: { projectId: string; reason: string }): string[] | undefined {
  if (!projectRoute) return undefined;
  return [
    `⚠ The workspace-wide /time_entries.json route did not work on this instance, so this page came from ` +
    `/projects/${projectRoute.projectId}/time_entries.json instead — the same data from a different path. ` +
    `Reason the workspace-wide route failed: ${projectRoute.reason}`,
  ];
}

/** Body of the `listTimeEntries` tool. */
export async function opListTimeEntries(client: RedmineClient, args: z.infer<typeof listTimeEntriesSchema>, log: RedmineToolLog): Promise<string> {
  log.info(`Listing Redmine time entries (project=${args.projectId ?? 'all'}, user=${args.userId ?? 'all'}, activity=${args.activityId ?? 'all'}, offset=${args.offset}, allPages=${args.allPages})`);

  if (!args.allPages) {
    const res = await listTimeEntriesPage(client, args, log);
    return formatTimeEntryList(res.items, res.page, undefined, projectRouteNotes(res.projectRoute));
  }
  const scanned = await scanTimeEntries(client, args, log);
  return formatTimeEntryList(scanned.items, undefined, scanned.scan);
}

/**
 * Could the project-scoped route survive what the workspace-wide one just
 * answered?
 *
 * A refused redirect, a 404/405/501 and a 5xx all mean the global list never
 * ran, and `/projects/{id}/time_entries.json` is a genuinely different path.
 *
 * 403 is in this set too, which it was NOT before, and the reason is the whole
 * point: Redmine answers 403 both when the account may not read time entries
 * AND when something in front of this one route refuses API requests, with
 * nothing in the response to separate them (reported live — an account that
 * reads a project's spent time in the browser, where Redmine runs the
 * IDENTICAL authorization check, got 403 from every time-entry call). Treating
 * 403 as a final answer is what left that instance with no working path at
 * all, including the per-project fallback built for exactly its symptom.
 *
 * It buys a BOUNDED probe, not a sweep: one extra request when a project was
 * named, and at most DENIAL_PROBE_LIMIT when it was not, after which the
 * original error is reported. That keeps the old reasoning intact — being told
 * "no" a hundred times is a slower route to the same message — while letting
 * the one request that could prove it wrong actually happen.
 *
 * 401, 422 and 429 stay out. A rejected credential, a rejected query and a
 * rate limit are answers the other route would repeat verbatim.
 */
function isGlobalRouteWorthRetrying(err: any): boolean {
  // A refusal by the connection's own access rules carries status 403 too, but
  // it is a final answer: another route would be refused the same way.
  if (err instanceof AccessRuleDenied) return false;
  if (err instanceof RedirectRefusedError) return true;
  const status = typeof err?.status === 'number' ? err.status : undefined;
  if (status === undefined) return false;
  return status === 403 || status === 404 || status === 405 || status === 501 || status === 502 || status === 503;
}

/** 401/403 from the project route: Redmine evaluated the request and refused. */
function isDenial(err: any): boolean {
  const status = typeof err?.status === 'number' ? err.status : undefined;
  return status === 401 || status === 403;
}

/**
 * How many projects may refuse before the per-project sweep is abandoned, when
 * nothing has been collected yet.
 *
 * Not 1: the first project in the list can legitimately be one this account
 * cannot read, or one with time tracking switched off, and giving up there
 * would throw away a sweep that was about to work. Not unbounded either: if
 * the account really lacks the permission every project refuses, and 100
 * requests to hear that is the thing the old 403 rule was right about. Three
 * bounds the wasted cost at four requests.
 */
const DENIAL_PROBE_LIMIT = 3;

/**
 * One page of a time-entry query, with the project-scoped route as a fallback.
 *
 * Shared by the tool and the REST route for the single-page read, and the
 * reason a plain `client.listTimeEntries` call no longer appears in either:
 * when `/time_entries.json` is blocked on an instance, every default call to
 * this tool failed while the data sat behind a path this client already knew
 * how to request.
 *
 * Only a NAMED project can be retried, because the fallback route needs an id
 * in its path. Without one the caller is asking for the workspace, and the
 * sweep in scanTimeEntries is the only way to assemble that.
 */
export async function listTimeEntriesPage(
  client: RedmineClient,
  args: z.infer<typeof listTimeEntriesSchema>,
  log: RedmineToolLog,
): Promise<{
  items: RedmineTimeEntry[];
  page: RedminePage;
  projectRoute?: { projectId: string; reason: string };
}> {
  try {
    const res = await client.listTimeEntries(timeEntryListQuery(args));
    return { items: res.items, page: res.page };
  } catch (err: any) {
    const projectId = args.projectId;
    if (!projectId || !isGlobalRouteWorthRetrying(err)) throw err;
    log.info(
      `Workspace-wide /time_entries.json failed (${err?.status ?? 'no status'}); retrying project ` +
      `${projectId} on its own route`,
    );
    try {
      const res = await client.listProjectTimeEntries(projectId, {
        // The project rides in the PATH here. Leaving `project_id` in the query
        // as well is harmless but says the project twice, and the whole point
        // of this call is that it is not the query-parameter form.
        ...timeEntryListQuery(args),
        project_id: undefined,
      });
      return {
        items: res.items,
        page: res.page,
        projectRoute: { projectId, reason: err?.message ?? 'the workspace-wide route failed' },
      };
    } catch (projectErr: any) {
      // Report the original: it names the route the caller asked for. The note
      // carries what the other one said, which is the part that separates a
      // single blocked path from a genuine refusal.
      noteRedmineEvidence(err, projectRouteEvidence(projectId, err, projectErr));
      throw err;
    }
  }
}

/** What the project-scoped route answered, for the 403 message to quote. */
function projectRouteEvidence(projectId: string, globalErr: any, projectErr: any): string {
  const globalStatus = typeof globalErr?.status === 'number' ? globalErr.status : undefined;
  const projectStatus = typeof projectErr?.status === 'number' ? projectErr.status : undefined;
  const answered = projectStatus ?? (projectErr instanceof RedirectRefusedError ? 'a refused redirect' : 'an error');
  const agreement =
    projectStatus !== undefined && projectStatus === globalStatus
      ? ' — the same as the workspace-wide route, so this is not one blocked path.'
      : '.';
  return (
    `The project-scoped route /projects/${projectId}/time_entries.json answered ${answered}${agreement}`
  );
}

/** Body of the `getTimeEntry` tool. */
export async function opGetTimeEntry(client: RedmineClient, args: z.infer<typeof getTimeEntrySchema>, log: RedmineToolLog): Promise<string> {
  log.info(`Fetching Redmine time entry ${args.timeEntryId}`);
  const res = await client.getTimeEntry(args.timeEntryId);
  if (!res?.time_entry) throw new UserError('Time entry not found.');
  return formatTimeEntry(res.time_entry);
}

/** Redmine body for `createTimeEntry`. */
export function timeEntryBody(args: z.infer<typeof createTimeEntrySchema>): Record<string, unknown> {
  return compact({
    issue_id: args.issueId,
    project_id: args.projectId,
    hours: args.hours,
    spent_on: args.spentOn,
    activity_id: args.activityId,
    comments: args.comments,
    user_id: args.userId,
  });
}

/** Body of the `createTimeEntry` tool. */
export async function opCreateTimeEntry(client: RedmineClient, args: z.infer<typeof createTimeEntrySchema>, log: RedmineToolLog): Promise<string> {
  const target = args.issueId ? `issue ${args.issueId}` : `project ${args.projectId}`;
  log.info(`Logging ${args.hours}h against Redmine ${target}`);
  const res = await client.createTimeEntry(timeEntryBody(args));
  return res?.time_entry
    ? `Logged ${res.time_entry.hours ?? args.hours}h (time entry #${res.time_entry.id ?? '?'}).`
    : `Logged ${args.hours}h.`;
}

/** Redmine body for `updateTimeEntry`; undefined keys are dropped. */
export function timeEntryUpdateBody(args: z.infer<typeof updateTimeEntrySchema>): Record<string, unknown> {
  return compact({
    hours: args.hours,
    spent_on: args.spentOn,
    activity_id: args.activityId,
    comments: args.comments,
    issue_id: args.issueId,
    project_id: args.projectId,
  });
}

/** Body of the `updateTimeEntry` tool. */
export async function opUpdateTimeEntry(client: RedmineClient, args: z.infer<typeof updateTimeEntrySchema>, log: RedmineToolLog): Promise<string> {
  const body = timeEntryUpdateBody(args);
  if (Object.keys(body).length === 0) throw new UserError('Nothing to update — pass at least one field to change.');
  log.info(`Updating Redmine time entry ${args.timeEntryId} (${Object.keys(body).join(', ')})`);
  await client.updateTimeEntry(args.timeEntryId, body);
  const res = await client.getTimeEntry(args.timeEntryId);
  return res?.time_entry ? formatTimeEntry(res.time_entry) : `Updated time entry #${args.timeEntryId}.`;
}

/** Body of the `deleteTimeEntry` tool. */
export async function opDeleteTimeEntry(client: RedmineClient, args: z.infer<typeof deleteTimeEntrySchema>, log: RedmineToolLog): Promise<string> {
  log.info(`Deleting Redmine time entry ${args.timeEntryId}`);
  await client.deleteTimeEntry(args.timeEntryId);
  return `Deleted time entry #${args.timeEntryId} permanently.`;
}

/** Body of the `listWikiPages` tool. */
export async function opListWikiPages(client: RedmineClient, args: z.infer<typeof listWikiPagesSchema>, log: RedmineToolLog): Promise<string> {
  log.info(`Listing Redmine wiki pages for project ${args.projectId}`);
  const res = await client.listWikiPages(args.projectId);
  return formatWikiPageList(res.items, res.page);
}

/** Body of the `getWikiPage` tool. */
export async function opGetWikiPage(client: RedmineClient, args: z.infer<typeof getWikiPageSchema>, log: RedmineToolLog): Promise<string> {
  log.info(`Fetching Redmine wiki page "${args.title}" in project ${args.projectId}`);
  const res = await client.getWikiPage(args.projectId, args.title, args.version);
  if (!res?.wiki_page) throw new UserError('Wiki page not found.');
  return formatWikiPage(res.wiki_page);
}

/** Redmine body for `updateWikiPage`. */
export function wikiPageBody(args: z.infer<typeof updateWikiPageSchema>): Record<string, unknown> {
  return compact({
    text: args.text,
    comments: args.comments,
    parent_title: args.parentTitle,
    version: args.version,
  });
}

/** Body of the `updateWikiPage` tool. */
export async function opUpdateWikiPage(client: RedmineClient, args: z.infer<typeof updateWikiPageSchema>, log: RedmineToolLog): Promise<string> {
  log.info(`Updating Redmine wiki page "${args.title}" in project ${args.projectId}`);
  await client.updateWikiPage(args.projectId, args.title, wikiPageBody(args));
  return `Saved wiki page "${args.title}" in project ${args.projectId}.`;
}

/** Body of the `deleteWikiPage` tool. */
export async function opDeleteWikiPage(client: RedmineClient, args: z.infer<typeof deleteWikiPageSchema>, log: RedmineToolLog): Promise<string> {
  log.info(`Deleting Redmine wiki page "${args.title}" in project ${args.projectId}`);
  await client.deleteWikiPage(args.projectId, args.title);
  return `Deleted wiki page "${args.title}" and all its revisions.`;
}

/** Body of the `listVersions` tool. */
export async function opListVersions(client: RedmineClient, args: z.infer<typeof listVersionsSchema>, log: RedmineToolLog): Promise<string> {
  log.info(`Listing Redmine versions for project ${args.projectId}`);
  const res = await client.listVersions(args.projectId);
  return formatVersionList(res.items, res.page);
}

/** Body of the `getVersion` tool. */
export async function opGetVersion(client: RedmineClient, args: z.infer<typeof getVersionSchema>, log: RedmineToolLog): Promise<string> {
  log.info(`Fetching Redmine version ${args.versionId}`);
  const res = await client.getVersion(args.versionId);
  if (!res?.version) throw new UserError('Version not found.');
  return formatVersion(res.version);
}

/** Redmine body shared by `createVersion` and `updateVersion`; undefined keys are dropped. */
export function versionBody(args: Partial<z.infer<typeof createVersionSchema>>): Record<string, unknown> {
  return compact({
    name: args.name,
    description: args.description,
    status: args.status,
    due_date: args.dueDate,
    sharing: args.sharing,
    wiki_page_title: args.wikiPageTitle,
  });
}

/** Body of the `createVersion` tool. */
export async function opCreateVersion(client: RedmineClient, args: z.infer<typeof createVersionSchema>, log: RedmineToolLog): Promise<string> {
  log.info(`Creating Redmine version "${args.name}" in project ${args.projectId}`);
  const res = await client.createVersion(args.projectId, versionBody(args));
  return res?.version ? formatVersion(res.version) : `Created version "${args.name}".`;
}

/** Body of the `updateVersion` tool. */
export async function opUpdateVersion(client: RedmineClient, args: z.infer<typeof updateVersionSchema>, log: RedmineToolLog): Promise<string> {
  const body = versionBody(args);
  if (Object.keys(body).length === 0) throw new UserError('Nothing to update — pass at least one field to change.');
  log.info(`Updating Redmine version ${args.versionId} (${Object.keys(body).join(', ')})`);
  await client.updateVersion(args.versionId, body);
  const res = await client.getVersion(args.versionId);
  return res?.version ? formatVersion(res.version) : `Updated version #${args.versionId}.`;
}

/** Body of the `deleteVersion` tool. */
export async function opDeleteVersion(client: RedmineClient, args: z.infer<typeof deleteVersionSchema>, log: RedmineToolLog): Promise<string> {
  log.info(`Deleting Redmine version ${args.versionId}`);
  await client.deleteVersion(args.versionId);
  return `Deleted version #${args.versionId}.`;
}

/** Body of the `listIssueCategories` tool. */
export async function opListIssueCategories(client: RedmineClient, args: z.infer<typeof listIssueCategoriesSchema>, log: RedmineToolLog): Promise<string> {
  log.info(`Listing Redmine issue categories for project ${args.projectId}`);
  const res = await client.listIssueCategories(args.projectId);
  return formatCategoryList(res.items, res.page);
}

/** Redmine body for `createIssueCategory`. */
export function categoryBody(args: z.infer<typeof createIssueCategorySchema>): Record<string, unknown> {
  return compact({ name: args.name, assigned_to_id: args.assignedToId });
}

/** Body of the `createIssueCategory` tool. */
export async function opCreateIssueCategory(client: RedmineClient, args: z.infer<typeof createIssueCategorySchema>, log: RedmineToolLog): Promise<string> {
  log.info(`Creating Redmine issue category "${args.name}" in project ${args.projectId}`);
  const res = await client.createIssueCategory(args.projectId, categoryBody(args));
  return `Created issue category "${args.name}" (ID: ${res?.issue_category?.id ?? '?'}).`;
}

/** Body of the `deleteIssueCategory` tool. */
export async function opDeleteIssueCategory(client: RedmineClient, args: z.infer<typeof deleteIssueCategorySchema>, log: RedmineToolLog): Promise<string> {
  log.info(`Deleting Redmine issue category ${args.categoryId}`);
  await client.deleteIssueCategory(args.categoryId, args.reassignToId);
  const fate = args.reassignToId ? `reassigned to category #${args.reassignToId}` : 'left with no category';
  return `Deleted issue category #${args.categoryId}. Affected issues were ${fate}.`;
}

/** Body of the `listMemberships` tool. */
export async function opListMemberships(client: RedmineClient, args: z.infer<typeof listMembershipsSchema>, log: RedmineToolLog): Promise<string> {
  log.info(`Listing Redmine memberships for project ${args.projectId} (offset=${args.offset})`);
  const res = await client.listMemberships(args.projectId, { offset: args.offset, limit: args.limit });
  return formatMembershipList(res.items, res.page);
}

/** Redmine body for `createMembership`. */
export function membershipBody(args: z.infer<typeof createMembershipSchema>): Record<string, unknown> {
  return { user_id: args.userId, role_ids: args.roleIds };
}

/** Body of the `createMembership` tool. */
export async function opCreateMembership(client: RedmineClient, args: z.infer<typeof createMembershipSchema>, log: RedmineToolLog): Promise<string> {
  log.info(`Adding member ${args.userId} to Redmine project ${args.projectId}`);
  const res = await client.createMembership(args.projectId, membershipBody(args));
  return `Added user/group #${args.userId} to project ${args.projectId} (membership #${res?.membership?.id ?? '?'}).`;
}

/** Body of the `deleteMembership` tool. */
export async function opDeleteMembership(client: RedmineClient, args: z.infer<typeof deleteMembershipSchema>, log: RedmineToolLog): Promise<string> {
  log.info(`Deleting Redmine membership ${args.membershipId}`);
  await client.deleteMembership(args.membershipId);
  return `Removed membership #${args.membershipId}.`;
}

/** Body of the `listTrackers` tool. */
export async function opListTrackers(client: RedmineClient, log: RedmineToolLog): Promise<string> {
  log.info('Listing Redmine trackers');
  const res = await client.listTrackers();
  return formatRefList('Trackers', 'trackers', res.items, res.page);
}

/** Body of the `listIssueStatuses` tool. */
export async function opListIssueStatuses(client: RedmineClient, log: RedmineToolLog): Promise<string> {
  log.info('Listing Redmine issue statuses');
  const res = await client.listIssueStatuses();
  return formatRefList('Issue statuses', 'issue statuses', res.items, res.page);
}

/** Body of the `listIssuePriorities` tool. */
export async function opListIssuePriorities(client: RedmineClient, log: RedmineToolLog): Promise<string> {
  log.info('Listing Redmine issue priorities');
  const res = await client.listIssuePriorities();
  return formatRefList('Issue priorities', 'issue priorities', res.items, res.page);
}

/** Body of the `listTimeEntryActivities` tool. */
export async function opListTimeEntryActivities(client: RedmineClient, log: RedmineToolLog): Promise<string> {
  log.info('Listing Redmine time entry activities');
  const res = await client.listTimeEntryActivities();
  return formatRefList('Time entry activities', 'time entry activities', res.items, res.page);
}

/** Body of the `listCustomFields` tool. */
export async function opListCustomFields(client: RedmineClient, log: RedmineToolLog): Promise<string> {
  log.info('Listing Redmine custom fields');
  const res = await client.listCustomFields();
  return formatCustomFieldDefList(res.items, res.page);
}

/** Redmine query for `searchRedmine`. */
export function searchQuery(args: z.infer<typeof searchRedmineSchema>): RedmineQueryParams {
  return {
    q: args.query,
    project_id: args.projectId,
    scope: args.scope,
    // Redmine reads these as presence flags: sending 0 still enables them,
    // so anything falsy has to be omitted entirely.
    titles_only: args.titlesOnly ? 1 : undefined,
    issues: args.issues ? 1 : undefined,
    news: args.news ? 1 : undefined,
    documents: args.documents ? 1 : undefined,
    wiki_pages: args.wikiPages ? 1 : undefined,
    open_issues: args.openIssues ? 1 : undefined,
    offset: args.offset,
    limit: args.limit,
  };
}

/** Body of the `searchRedmine` tool. */
export async function opSearchRedmine(client: RedmineClient, args: z.infer<typeof searchRedmineSchema>, log: RedmineToolLog): Promise<string> {
  log.info(`Searching Redmine for "${args.query}" (project=${args.projectId ?? 'all'})`);
  const res = await client.search(searchQuery(args));
  return formatSearchResults(res.items, res.page);
}

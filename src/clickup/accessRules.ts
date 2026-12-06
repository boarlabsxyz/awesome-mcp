// src/clickup/accessRules.ts
// Per-connection access rules for the ClickUp connector: allowed spaces,
// folders and lists, and the read-only switch. Stored under
// providerTokens.accessRules (spec: ./accessRulesSpec.ts), re-read on every
// call, enforced by every MCP tool (server.ts) and every REST route
// (./restRules.ts).
//
// ---------------------------------------------------------------------------
// SEMANTICS
// The three lists are ONE allowlist: an item is in scope when its list is
// allowed, OR its folder is, OR its space is. All three empty = no restriction.
// Entries are IDs or names (case-insensitive), resolved against ClickUp's
// hierarchy and cached for SCOPE_TTL_MS per connection. An entry that matches
// nothing refuses every call (fail closed), naming the entry: a typo must not
// silently leave the allowlist narrower or wider than the user believes.
//
// A task is READABLE when its home list is in scope or it is shared into an
// in-scope list (Tasks in Multiple Lists: ClickUp shows it there). A task is
// WRITABLE only when its home list is in scope. Containers are "in scope"
// (full) or merely "navigable": a space or folder that holds an allowed list
// is listed so the user can reach the list, but its other contents are hidden
// and nothing can be created in it.
//
// FAILURE POSTURE: closed. An unreadable rule store refuses
// (rulesFor → 'rules-unavailable'); a hierarchy lookup that fails propagates
// its error, so the call does not run; an item whose location cannot be
// determined (a doc with no parent, an attachment URL, a time entry with no
// task) is refused or hidden while an allowlist is set.
// ---------------------------------------------------------------------------

import { AccessRuleDenied, assertWriteAllowed, rulesFor } from '../accessRules/core.js';
import { clickUpErrorStatus, clickUpErrorWasAnswered } from './apiHelpers.js';
import type { ClickUpClient } from './apiHelpers.js';

export const CLICKUP_RULES_LABEL = 'ClickUp';

export interface ClickUpAccessRules {
  allowedSpaces?: string[];
  allowedFolders?: string[];
  allowedLists?: string[];
  readOnly?: boolean;
}

/**
 * Every MCP tool the ClickUp server registers, classified. A test enumerates
 * the registered tools against this map, so a tool added later cannot skip the
 * rules silently. Write tools call `assertWrite` before any upstream request.
 * Exempt tools touch no ClickUp data.
 */
export type ClickUpToolAccess = 'read' | 'write' | 'exempt';
export const CLICKUP_TOOL_ACCESS: Readonly<Record<string, ClickUpToolAccess>> = {
  // exempt
  getAuthorizedUser: 'exempt',
  mintRestBearerForCurl: 'exempt',
  listRestEndpoints: 'exempt',
  // reads
  listWorkspaces: 'read',
  listSpaces: 'read',
  listFolders: 'read',
  listLists: 'read',
  getTask: 'read',
  listTasks: 'read',
  getTaskComments: 'read',
  filterTeamTasks: 'read',
  searchTasks: 'read',
  listTaskTypes: 'read',
  getAccessibleCustomFields: 'read',
  listSpaceTags: 'read',
  getTaskMembers: 'read',
  getTaskEventHistory: 'read',
  listTaskEventSubscriptions: 'read',
  debugTaskEventSubscription: 'read',
  listDocs: 'read',
  getDoc: 'read',
  searchDocs: 'read',
  getPage: 'read',
  getAttachmentInfo: 'read',
  listWorkspaceMembers: 'read',
  getTimeEntries: 'read',
  // writes
  createTask: 'write',
  updateTask: 'write',
  deleteTask: 'write',
  moveTask: 'write',
  addTaskToList: 'write',
  removeTaskFromList: 'write',
  addTaskComment: 'write',
  setCustomFieldValue: 'write',
  removeCustomFieldValue: 'write',
  addTagToTask: 'write',
  removeTagFromTask: 'write',
  subscribeToTaskEvents: 'write',
  unsubscribeFromTaskEvents: 'write',
  createList: 'write',
  createFolder: 'write',
  createSpace: 'write',
  updateList: 'write',
  deleteList: 'write',
  createDoc: 'write',
  createPage: 'write',
  editPage: 'write',
  insertImageIntoPage: 'write',
  uploadClickUpDocImage: 'write',
  startTimeEntry: 'write',
  stopTimeEntry: 'write',
};

/** The ClickUpClient calls the rules make. A Pick so tests can pass a fake. */
export type ClickUpRulesApi = Pick<
  ClickUpClient,
  | 'getWorkspaces'
  | 'getSpaces'
  | 'getFolders'
  | 'getFolder'
  | 'getFolderlessLists'
  | 'getListsInFolder'
  | 'getList'
  | 'getTask'
  | 'getDoc'
  | 'getRunningTimeEntry'
>;

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** Trimmed, non-empty, de-duplicated (case-insensitively) entries, original casing kept for messages. */
export function ruleEntries(values: readonly unknown[] | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values ?? []) {
    const s = String(v ?? '').trim();
    if (!s || seen.has(s.toLowerCase())) continue;
    seen.add(s.toLowerCase());
    out.push(s);
  }
  return out;
}

/** True when any of the three allowlists has an entry. */
export function hasAllowlist(rules: ClickUpAccessRules | undefined): boolean {
  return !!rules && (
    ruleEntries(rules.allowedSpaces).length > 0
    || ruleEntries(rules.allowedFolders).length > 0
    || ruleEntries(rules.allowedLists).length > 0
  );
}

/** A ClickUp id as a string, or null for absent/empty. */
export function idOf(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  return s ? s : null;
}

/** Does `entry` name this item, by ID or by name? Case-insensitive. */
export function entryMatches(entry: string, item: { id: string; name?: string | null }): boolean {
  const e = entry.trim().toLowerCase();
  return item.id.toLowerCase() === e || String(item.name ?? '').trim().toLowerCase() === e;
}

/** ClickUp answered "no such item / not yours" (it uses 401 OAUTH_027 for unknown IDs too). */
export function isClickUpNotFound(err: unknown): boolean {
  const status = clickUpErrorStatus(err);
  return clickUpErrorWasAnswered(err) && status !== undefined && [400, 401, 403, 404].includes(status);
}

export interface ListLoc { folderId: string | null; spaceId: string | null }

/**
 * The rules resolved to IDs. `spaceIds`/`folderIds`/`listIds` are the
 * allowlist; the `nav*` sets are the containers shown for navigation only.
 * The maps place lists and folders in their parents; they are complete for
 * everything inside an allowed space or folder (resolveClickUpScope walks
 * those), so a list missing from `lists` is not inside one, barring a list
 * created after the walk.
 */
export interface ClickUpScope {
  spaceIds: ReadonlySet<string>;
  folderIds: ReadonlySet<string>;
  listIds: ReadonlySet<string>;
  navSpaceIds: ReadonlySet<string>;
  navFolderIds: ReadonlySet<string>;
  navWorkspaceIds: ReadonlySet<string>;
  lists: Map<string, ListLoc>;
  folders: Map<string, { spaceId: string | null }>;
}

/** Is an item at this location in scope? Pure; any missing part simply does not match. */
export function locationInScope(
  scope: Pick<ClickUpScope, 'spaceIds' | 'folderIds' | 'listIds'>,
  loc: { listId?: unknown; folderId?: unknown; spaceId?: unknown },
): boolean {
  const l = idOf(loc.listId);
  const f = idOf(loc.folderId);
  const s = idOf(loc.spaceId);
  return (!!l && scope.listIds.has(l)) || (!!f && scope.folderIds.has(f)) || (!!s && scope.spaceIds.has(s));
}

/** The one line a filtered listing appends. Empty when nothing was hidden. */
export function hiddenByRulesLine(hidden: number, noun = 'item', plural = `${noun}s`): string {
  if (hidden <= 0) return '';
  return `${hidden} ${hidden === 1 ? noun : plural} hidden by this connection's access rules (allowed spaces, folders and lists).`;
}

function outOfScope(what: string, action: string, extra = ''): AccessRuleDenied {
  return new AccessRuleDenied(
    `${CLICKUP_RULES_LABEL}: ${what} is outside this connection's access rules (allowed spaces, folders and lists), `
    + `so "${action}" was refused.${extra} Widen the rules in the connection's Access Rules on the dashboard if it `
    + 'should be reachable.',
    'not-allowed',
  );
}

// ---------------------------------------------------------------------------
// Resolution (names → IDs, plus the walk that places lists in their parents)
// ---------------------------------------------------------------------------

const NUMERIC_ID = /^\d+$/;
/** Cap on remembered list/folder locations per connection, so a long session cannot grow without bound. */
const MAX_REMEMBERED = 5000;

function remember<V>(map: Map<string, V>, key: string, value: V): void {
  if (map.size >= MAX_REMEMBERED && !map.has(key)) return;
  map.set(key, value);
}

async function orNullIfNotFound<T>(fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (err) {
    if (isClickUpNotFound(err)) return null;
    throw err;
  }
}

/**
 * Resolve the stored rules against ClickUp. Upstream cost: 1 + (workspaces)
 * calls always; 1 per numeric folder/list entry; a walk of every space's
 * folders (and folderless lists) only when a NAME entry needs it; and 2 calls
 * per allowed space + 1 per allowed folder to place their lists. Throws
 * AccessRuleDenied naming every entry that matched nothing; any other upstream
 * failure propagates unchanged, so the call fails rather than running unchecked.
 */
export async function resolveClickUpScope(
  rules: ClickUpAccessRules,
  api: Pick<ClickUpRulesApi, 'getWorkspaces' | 'getSpaces' | 'getFolders' | 'getFolder' | 'getFolderlessLists' | 'getListsInFolder' | 'getList'>,
): Promise<ClickUpScope> {
  const spaceEntries = ruleEntries(rules.allowedSpaces);
  const folderEntries = ruleEntries(rules.allowedFolders);
  const listEntries = ruleEntries(rules.allowedLists);

  const spaces = new Map<string, { id: string; name: string; workspaceId: string }>();
  const teams: any[] = (await api.getWorkspaces())?.teams ?? [];
  for (const team of teams) {
    const teamId = idOf(team?.id);
    if (!teamId) continue;
    const result = await api.getSpaces(teamId);
    for (const s of result?.spaces ?? []) {
      const sid = idOf(s?.id);
      if (sid) spaces.set(sid, { id: sid, name: String(s.name ?? ''), workspaceId: teamId });
    }
  }

  const folders = new Map<string, { id: string; name: string; spaceId: string | null }>();
  const lists = new Map<string, { id: string; name: string; folderId: string | null; spaceId: string | null }>();
  const recordList = (l: any, folderHint: string | null, spaceHint: string | null) => {
    const lid = idOf(l?.id);
    if (!lid) return;
    lists.set(lid, {
      id: lid,
      name: String(l.name ?? ''),
      folderId: idOf(l.folder?.id) ?? folderHint,
      spaceId: idOf(l.space?.id) ?? spaceHint,
    });
  };
  const coveredFolders = new Set<string>();
  const recordFolder = (f: any, spaceHint: string | null, withLists: boolean) => {
    const fid = idOf(f?.id);
    if (!fid) return;
    const spaceId = idOf(f.space?.id) ?? spaceHint;
    folders.set(fid, { id: fid, name: String(f.name ?? ''), spaceId });
    if (withLists && Array.isArray(f.lists)) {
      for (const l of f.lists) recordList(l, fid, spaceId);
      coveredFolders.add(fid);
    }
  };
  const walkedFolders = new Set<string>();
  const walkSpaceFolders = async (spaceId: string) => {
    if (walkedFolders.has(spaceId)) return;
    walkedFolders.add(spaceId);
    const result = await api.getFolders(spaceId);
    for (const f of result?.folders ?? []) recordFolder(f, spaceId, true);
  };
  const walkedFolderless = new Set<string>();
  const walkSpaceFolderless = async (spaceId: string) => {
    if (walkedFolderless.has(spaceId)) return;
    walkedFolderless.add(spaceId);
    const result = await api.getFolderlessLists(spaceId);
    for (const l of result?.lists ?? []) recordList(l, null, spaceId);
  };

  const unmatched: string[] = [];

  const spaceIds = new Set<string>();
  for (const entry of spaceEntries) {
    const hits = [...spaces.values()].filter((s) => entryMatches(entry, s));
    if (!hits.length) unmatched.push(`allowed space "${entry}"`);
    for (const s of hits) spaceIds.add(s.id);
  }

  const folderIds = new Set<string>();
  for (const entry of folderEntries) {
    let hit = false;
    if (NUMERIC_ID.test(entry)) {
      const f = await orNullIfNotFound(() => api.getFolder(entry));
      if (idOf(f?.id)) {
        recordFolder(f, null, false);
        folderIds.add(idOf(f.id)!);
        hit = true;
      }
    }
    if (!hit) {
      for (const sid of spaces.keys()) await walkSpaceFolders(sid);
      for (const f of folders.values()) {
        if (entryMatches(entry, f)) { folderIds.add(f.id); hit = true; }
      }
    }
    if (!hit) unmatched.push(`allowed folder "${entry}"`);
  }

  const listIds = new Set<string>();
  for (const entry of listEntries) {
    let hit = false;
    if (NUMERIC_ID.test(entry)) {
      const l = await orNullIfNotFound(() => api.getList(entry));
      if (idOf(l?.id)) {
        recordList(l, null, null);
        listIds.add(idOf(l.id)!);
        hit = true;
      }
    }
    if (!hit) {
      for (const sid of spaces.keys()) {
        await walkSpaceFolders(sid);
        await walkSpaceFolderless(sid);
      }
      for (const l of lists.values()) {
        if (entryMatches(entry, l)) { listIds.add(l.id); hit = true; }
      }
    }
    if (!hit) unmatched.push(`allowed list "${entry}"`);
  }

  if (unmatched.length) {
    throw new AccessRuleDenied(
      `${CLICKUP_RULES_LABEL}: this connection's access rules name ${unmatched.join(', ')}, which matched nothing this `
      + 'ClickUp connection can see, so the call was refused rather than run with a rule that cannot be checked. '
      + 'Use the exact ID or name (archived items are matched by ID only), or remove the entry, in the connection\'s '
      + 'Access Rules on the dashboard.',
      'not-allowed',
    );
  }

  // Place every list inside an allowed space or folder, so listings can be
  // filtered from this map without one lookup per item.
  for (const sid of spaceIds) {
    await walkSpaceFolders(sid);
    await walkSpaceFolderless(sid);
  }
  for (const fid of folderIds) {
    if (coveredFolders.has(fid)) continue;
    const result = await api.getListsInFolder(fid);
    for (const l of result?.lists ?? []) recordList(l, fid, folders.get(fid)?.spaceId ?? null);
    coveredFolders.add(fid);
  }

  const navSpaceIds = new Set<string>(spaceIds);
  const navFolderIds = new Set<string>(folderIds);
  for (const fid of folderIds) {
    const sid = folders.get(fid)?.spaceId;
    if (sid) navSpaceIds.add(sid);
  }
  for (const lid of listIds) {
    const loc = lists.get(lid);
    if (loc?.spaceId) navSpaceIds.add(loc.spaceId);
    if (loc?.folderId) navFolderIds.add(loc.folderId);
  }
  const navWorkspaceIds = new Set<string>();
  for (const sid of navSpaceIds) {
    const ws = spaces.get(sid)?.workspaceId;
    if (ws) navWorkspaceIds.add(ws);
  }

  const listLocs = new Map<string, ListLoc>();
  for (const l of lists.values()) listLocs.set(l.id, { folderId: l.folderId, spaceId: l.spaceId });
  const folderLocs = new Map<string, { spaceId: string | null }>();
  for (const f of folders.values()) folderLocs.set(f.id, { spaceId: f.spaceId });

  return { spaceIds, folderIds, listIds, navSpaceIds, navFolderIds, navWorkspaceIds, lists: listLocs, folders: folderLocs };
}

// ---------------------------------------------------------------------------
// Cache: one resolved scope per (connection, rule set), SCOPE_TTL_MS
// ---------------------------------------------------------------------------

export const SCOPE_TTL_MS = 5 * 60 * 1000;
const MAX_CACHED_CONNECTIONS = 500;
const scopeCache = new Map<string, { expires: number; promise: Promise<ClickUpScope> }>();

export function __resetClickUpScopeCacheForTests(): void {
  scopeCache.clear();
}

function scopeCacheKey(connectionKey: string, rules: ClickUpAccessRules): string {
  return `${connectionKey}\u0000${JSON.stringify([
    ruleEntries(rules.allowedSpaces), ruleEntries(rules.allowedFolders), ruleEntries(rules.allowedLists),
  ])}`;
}

function cachedScope(connectionKey: string, rules: ClickUpAccessRules, api: ClickUpRulesApi): Promise<ClickUpScope> {
  const key = scopeCacheKey(connectionKey, rules);
  const now = Date.now();
  const hit = scopeCache.get(key);
  if (hit && hit.expires > now) return hit.promise;
  const promise = resolveClickUpScope(rules, api);
  if (scopeCache.size >= MAX_CACHED_CONNECTIONS) {
    const oldest = scopeCache.keys().next().value;
    if (oldest !== undefined) scopeCache.delete(oldest);
  }
  scopeCache.set(key, { expires: now + SCOPE_TTL_MS, promise });
  // A failed resolution is never cached: the next call retries.
  promise.catch(() => { if (scopeCache.get(key)?.promise === promise) scopeCache.delete(key); });
  return promise;
}

// ---------------------------------------------------------------------------
// The per-call guard
// ---------------------------------------------------------------------------

/** How many tasks a listing may look up to place items whose payload carries no location. */
export const TASK_LOOKUP_BUDGET = 50;

export interface Filtered<T> {
  items: T[];
  hidden: number;
  /** Of `hidden`: items not checked because the lookup budget ran out (fail closed). */
  unchecked: number;
}

/**
 * The rules for one call, with the checks the tools and routes share. Every
 * method is a no-op (or keeps everything) when no allowlist is set, and makes
 * no upstream request then, so an unrestricted connection costs nothing.
 */
export class ClickUpRules {
  private scopePromise?: Promise<ClickUpScope>;

  constructor(
    readonly rules: ClickUpAccessRules | undefined,
    private readonly apiOf: () => ClickUpRulesApi,
    private readonly connectionKey: string,
  ) {}

  /** An allowlist is set. */
  get restricted(): boolean { return hasAllowlist(this.rules); }

  get readOnly(): boolean { return this.rules?.readOnly === true; }

  /** First statement of every write. */
  assertWrite(action: string): void {
    assertWriteAllowed(this.rules, CLICKUP_RULES_LABEL, action);
  }

  /** The resolved scope, or null when unrestricted. */
  async scope(): Promise<ClickUpScope | null> {
    if (!this.restricted) return null;
    this.scopePromise ??= cachedScope(this.connectionKey, this.rules!, this.apiOf());
    return this.scopePromise;
  }

  /** Refuse an operation that cannot be placed in a space, folder or list while an allowlist is set. */
  assertUnrestricted(action: string, why: string): void {
    if (!this.restricted) return;
    throw new AccessRuleDenied(
      `${CLICKUP_RULES_LABEL}: "${action}" is refused while this connection has allowed spaces, folders or lists, `
      + `because ${why}. Clear the allowlists in the connection's Access Rules on the dashboard to allow it.`,
      'not-allowed',
    );
  }

  // --- locations -----------------------------------------------------------

  private async listLoc(scope: ClickUpScope, listId: string): Promise<ListLoc | null> {
    const known = scope.lists.get(listId);
    if (known) return known;
    const list = await orNullIfNotFound(() => this.apiOf().getList(listId));
    if (!list) return null;
    const loc = { folderId: idOf(list.folder?.id), spaceId: idOf(list.space?.id) };
    remember(scope.lists, listId, loc);
    return loc;
  }

  private async folderSpace(scope: ClickUpScope, folderId: string): Promise<string | null> {
    const known = scope.folders.get(folderId);
    if (known) return known.spaceId;
    const folder = await orNullIfNotFound(() => this.apiOf().getFolder(folderId));
    if (!folder) return null;
    const spaceId = idOf(folder.space?.id);
    remember(scope.folders, folderId, { spaceId });
    return spaceId;
  }

  /**
   * Is this list in scope? `hint` is the parent the payload already carried.
   * `lookup: false` (listings) never calls ClickUp: a list absent from the
   * walk is not inside an allowed space or folder, so it is out of scope.
   */
  async listInScope(
    listId: unknown,
    opts: { folderId?: unknown; spaceId?: unknown; lookup?: boolean } = {},
  ): Promise<boolean> {
    const scope = await this.scope();
    if (!scope) return true;
    const lid = idOf(listId);
    if (!lid) return false;
    if (locationInScope(scope, { listId: lid, folderId: opts.folderId, spaceId: opts.spaceId })) return true;
    const known = scope.lists.get(lid);
    if (known) return locationInScope(scope, { listId: lid, ...known });
    if (idOf(opts.folderId) && idOf(opts.spaceId)) return false;
    if (opts.lookup === false) return false;
    const loc = await this.listLoc(scope, lid);
    return !!loc && locationInScope(scope, { listId: lid, ...loc });
  }

  /** Is everything in this folder in scope (allowed folder, or inside an allowed space)? */
  async folderInScope(folderId: unknown, opts: { spaceId?: unknown; lookup?: boolean } = {}): Promise<boolean> {
    const scope = await this.scope();
    if (!scope) return true;
    const fid = idOf(folderId);
    if (!fid) return false;
    if (scope.folderIds.has(fid)) return true;
    const hinted = idOf(opts.spaceId);
    if (hinted) return scope.spaceIds.has(hinted);
    const known = scope.folders.get(fid);
    if (known) return !!known.spaceId && scope.spaceIds.has(known.spaceId);
    if (opts.lookup === false) return false;
    const spaceId = await this.folderSpace(scope, fid);
    return !!spaceId && scope.spaceIds.has(spaceId);
  }

  /** In scope, or holds an allowed list (shown for navigation). */
  async folderNavigable(folderId: unknown, opts: { spaceId?: unknown; lookup?: boolean } = {}): Promise<boolean> {
    const scope = await this.scope();
    if (!scope) return true;
    const fid = idOf(folderId);
    return !!fid && (scope.navFolderIds.has(fid) || await this.folderInScope(fid, opts));
  }

  async spaceInScope(spaceId: unknown): Promise<boolean> {
    const scope = await this.scope();
    if (!scope) return true;
    const sid = idOf(spaceId);
    return !!sid && scope.spaceIds.has(sid);
  }

  async spaceNavigable(spaceId: unknown): Promise<boolean> {
    const scope = await this.scope();
    if (!scope) return true;
    const sid = idOf(spaceId);
    return !!sid && scope.navSpaceIds.has(sid);
  }

  async workspaceNavigable(workspaceId: unknown): Promise<boolean> {
    const scope = await this.scope();
    if (!scope) return true;
    const wid = idOf(workspaceId);
    return !!wid && scope.navWorkspaceIds.has(wid);
  }

  /** The task's HOME list is in scope (what a write needs). */
  async taskHomeInScope(task: any, opts: { lookup?: boolean } = {}): Promise<boolean> {
    const scope = await this.scope();
    if (!scope) return true;
    const listId = idOf(task?.list?.id);
    const folderId = idOf(task?.folder?.id);
    const spaceId = idOf(task?.space?.id);
    if (locationInScope(scope, { listId, folderId, spaceId })) return true;
    if (!listId) return false;
    return this.listInScope(listId, { folderId, spaceId, lookup: opts.lookup });
  }

  /** Home list in scope, or shared into an in-scope list (what a read needs). */
  async taskVisible(task: any, opts: { lookup?: boolean } = {}): Promise<boolean> {
    if (await this.taskHomeInScope(task, opts)) return true;
    const home = idOf(task?.list?.id);
    for (const loc of Array.isArray(task?.locations) ? task.locations : []) {
      const lid = idOf(loc?.id);
      if (lid && lid !== home && await this.listInScope(lid, { lookup: opts.lookup })) return true;
    }
    return false;
  }

  /** Doc's parent (4 space, 5 folder, 6 list) is in scope. Any other parent, or none, is not. */
  async parentInScope(parentId: unknown, parentType: unknown, opts: { lookup?: boolean } = {}): Promise<boolean> {
    const scope = await this.scope();
    if (!scope) return true;
    const pid = idOf(parentId);
    if (!pid) return false;
    switch (Number(parentType)) {
      case 4: return scope.spaceIds.has(pid);
      case 5: return this.folderInScope(pid, { lookup: opts.lookup });
      case 6: return this.listInScope(pid, { lookup: opts.lookup });
      default: return false;
    }
  }

  async docInScope(doc: any, opts: { lookup?: boolean } = {}): Promise<boolean> {
    return this.parentInScope(doc?.parent?.id, doc?.parent?.type, opts);
  }

  // --- asserts (direct addressing) -----------------------------------------

  /** Read the task and check it; a write needs its home list in scope. No request when unrestricted. */
  async assertTaskId(taskId: string, action: string, opts: { write?: boolean } = {}): Promise<void> {
    if (!this.restricted) return;
    const task = await this.apiOf().getTask(taskId);
    await this.assertTask(task, action, { ...opts, label: taskId });
  }

  async assertTask(task: any, action: string, opts: { write?: boolean; label?: string } = {}): Promise<void> {
    if (!this.restricted) return;
    const label = `task ${opts.label ?? idOf(task?.id) ?? '(unknown)'}`;
    if (opts.write) {
      if (await this.taskHomeInScope(task)) return;
      const shared = await this.taskVisible(task);
      throw outOfScope(label, action, shared
        ? ' It is shared into an allowed list, but its home list is not allowed, and a change needs the home list in scope.'
        : '');
    }
    if (!(await this.taskVisible(task))) throw outOfScope(label, action);
  }

  async assertList(listId: string, action: string): Promise<void> {
    if (!this.restricted) return;
    if (!(await this.listInScope(listId))) throw outOfScope(`list ${listId}`, action);
  }

  async assertFolder(folderId: string, action: string, opts: { navigable?: boolean } = {}): Promise<void> {
    if (!this.restricted) return;
    const ok = opts.navigable ? await this.folderNavigable(folderId) : await this.folderInScope(folderId);
    if (!ok) throw outOfScope(`folder ${folderId}`, action, opts.navigable ? '' : ' Creating or changing something in a folder needs the folder itself (or its space) allowed.');
  }

  async assertSpace(spaceId: string, action: string, opts: { navigable?: boolean } = {}): Promise<void> {
    if (!this.restricted) return;
    const ok = opts.navigable ? await this.spaceNavigable(spaceId) : await this.spaceInScope(spaceId);
    if (!ok) throw outOfScope(`space ${spaceId}`, action, opts.navigable ? '' : ' Creating something in a space needs the space itself allowed.');
  }

  async assertWorkspace(workspaceId: string, action: string): Promise<void> {
    if (!this.restricted) return;
    if (!(await this.workspaceNavigable(workspaceId))) {
      throw outOfScope(`workspace ${workspaceId}`, action, ' It holds none of the allowed spaces, folders or lists.');
    }
  }

  /** Read the doc and check its parent. A doc whose location ClickUp does not report is refused. */
  async assertDoc(workspaceId: string, docId: string, action: string): Promise<void> {
    if (!this.restricted) return;
    const doc = await this.apiOf().getDoc(workspaceId, docId);
    await this.assertDocObject(doc, docId, action);
  }

  /** As assertDoc, for a doc already read. */
  async assertDocObject(doc: any, docId: string, action: string): Promise<void> {
    if (!this.restricted) return;
    if (!idOf(doc?.parent?.id)) {
      throw new AccessRuleDenied(
        `${CLICKUP_RULES_LABEL}: ClickUp did not report where doc ${docId} lives, so it cannot be checked against this `
        + `connection's allowed spaces, folders and lists, and "${action}" was refused.`,
        'not-allowed',
      );
    }
    if (!(await this.docInScope(doc))) throw outOfScope(`doc ${docId}`, action);
  }

  /** createDoc: the parent it would be created in must be in scope; no parent means the workspace level. */
  async assertDocParent(parentId: unknown, parentType: unknown, action: string): Promise<void> {
    if (!this.restricted) return;
    if (!idOf(parentId)) {
      throw new AccessRuleDenied(
        `${CLICKUP_RULES_LABEL}: "${action}" without a parent would create the doc at the workspace level, outside this `
        + 'connection\'s allowed spaces, folders and lists. Pass parentId and parentType (4 = Space, 5 = Folder, '
        + '6 = List) of an allowed item.',
        'not-allowed',
      );
    }
    if (!(await this.parentInScope(parentId, parentType))) {
      throw outOfScope(`parent ${String(parentId)} (type ${String(parentType)})`, action);
    }
  }

  /** stopTimeEntry names no task: read the running entry and check its task. */
  async assertStopTimeEntry(workspaceId: string, action: string): Promise<void> {
    if (!this.restricted) return;
    const current = await this.apiOf().getRunningTimeEntry(workspaceId);
    const entry = current?.data;
    if (!entry || (Array.isArray(entry) && entry.length === 0)) return; // nothing runs, nothing to stop
    const running = Array.isArray(entry) ? entry[0] : entry;
    const taskId = idOf(running?.task?.id);
    if (!taskId) {
      this.assertUnrestricted(action, 'the running time entry is not attached to a task, so it cannot be placed in an allowed list');
      return;
    }
    await this.assertTaskId(taskId, action, { write: true });
  }

  // --- filters (listings) --------------------------------------------------

  private async keep<T>(items: readonly T[], pred: (item: T) => Promise<boolean>): Promise<Filtered<T>> {
    if (!this.restricted) return { items: [...items], hidden: 0, unchecked: 0 };
    const kept: T[] = [];
    for (const item of items) if (await pred(item)) kept.push(item);
    return { items: kept, hidden: items.length - kept.length, unchecked: 0 };
  }

  filterWorkspaces<T extends { id?: unknown }>(teams: readonly T[]): Promise<Filtered<T>> {
    return this.keep(teams, (t) => this.workspaceNavigable(t?.id));
  }

  filterSpaces<T extends { id?: unknown }>(spaces: readonly T[]): Promise<Filtered<T>> {
    return this.keep(spaces, (s) => this.spaceNavigable(s?.id));
  }

  /**
   * Folders of one space. A folder shown only for navigation has its nested
   * `lists` cut to the allowed ones and its `task_count` dropped (it counts
   * hidden lists too). Returns shallow copies; the input is not modified.
   */
  async filterFolders(folders: readonly any[], spaceId?: string): Promise<Filtered<any>> {
    if (!this.restricted) return { items: [...folders], hidden: 0, unchecked: 0 };
    const kept: any[] = [];
    for (const f of folders) {
      const sid = idOf(f?.space?.id) ?? spaceId;
      if (await this.folderInScope(f?.id, { spaceId: sid, lookup: false })) { kept.push(f); continue; }
      if (!(await this.folderNavigable(f?.id, { spaceId: sid, lookup: false }))) continue;
      const copy = { ...f };
      delete copy.task_count;
      if (Array.isArray(f.lists)) {
        const lists: any[] = [];
        for (const l of f.lists) {
          if (await this.listInScope(l?.id, { folderId: idOf(f.id), spaceId: sid, lookup: false })) lists.push(l);
        }
        copy.lists = lists;
      }
      kept.push(copy);
    }
    return { items: kept, hidden: folders.length - kept.length, unchecked: 0 };
  }

  filterLists<T extends { id?: unknown; folder?: any; space?: any }>(
    lists: readonly T[],
    parent: { folderId?: string; spaceId?: string } = {},
  ): Promise<Filtered<T>> {
    return this.keep(lists, (l) => this.listInScope(l?.id, {
      folderId: idOf(l?.folder?.id) ?? parent.folderId,
      spaceId: idOf(l?.space?.id) ?? parent.spaceId,
      lookup: false,
    }));
  }

  filterTasks<T>(tasks: readonly T[]): Promise<Filtered<T>> {
    return this.keep(tasks, (t) => this.taskVisible(t, { lookup: false }));
  }

  filterDocs<T>(docs: readonly T[]): Promise<Filtered<T>> {
    return this.keep(docs, (d) => this.docInScope(d, { lookup: false }));
  }

  /**
   * Look up tasks by ID (up to TASK_LOOKUP_BUDGET distinct ones) and report
   * which are readable. A task ClickUp no longer knows is not readable; one
   * past the budget is 'unchecked' and hidden.
   */
  private async taskIdsVisible(taskIds: readonly string[]): Promise<Map<string, boolean | 'unchecked'>> {
    const out = new Map<string, boolean | 'unchecked'>();
    let looked = 0;
    for (const tid of taskIds) {
      if (out.has(tid)) continue;
      if (looked >= TASK_LOOKUP_BUDGET) { out.set(tid, 'unchecked'); continue; }
      looked++;
      const task = await orNullIfNotFound(() => this.apiOf().getTask(tid));
      out.set(tid, task ? await this.taskVisible(task, { lookup: false }) : false);
    }
    return out;
  }

  /** Time entries carry `task_location` (with include_location_names); others are placed by their task. */
  async filterTimeEntries<T extends Record<string, any>>(entries: readonly T[]): Promise<Filtered<T>> {
    if (!this.restricted) return { items: [...entries], hidden: 0, unchecked: 0 };
    const scope = (await this.scope())!;
    const needLookup: string[] = [];
    const verdict: Array<boolean | string> = [];
    for (const e of entries) {
      const loc = e?.task_location;
      if (loc && (loc.list_id || loc.folder_id || loc.space_id)) {
        verdict.push(
          locationInScope(scope, { listId: loc.list_id, folderId: loc.folder_id, spaceId: loc.space_id })
          || await this.listInScope(loc.list_id, { folderId: loc.folder_id, spaceId: loc.space_id, lookup: false }),
        );
        continue;
      }
      const tid = idOf(e?.task?.id ?? e?.task_id);
      if (!tid) { verdict.push(false); continue; }
      needLookup.push(tid);
      verdict.push(tid);
    }
    const looked = await this.taskIdsVisible(needLookup);
    const kept: T[] = [];
    let unchecked = 0;
    entries.forEach((e, i) => {
      const v = verdict[i];
      const ok = typeof v === 'string' ? looked.get(v) : v;
      if (ok === 'unchecked') unchecked++;
      if (ok === true) kept.push(e);
    });
    return { items: kept, hidden: entries.length - kept.length, unchecked };
  }

  /** Stored task events carry only a task ID: each distinct task is read to place it. */
  async filterTaskEvents<T extends { taskId: string }>(events: readonly T[]): Promise<Filtered<T>> {
    if (!this.restricted) return { items: [...events], hidden: 0, unchecked: 0 };
    const looked = await this.taskIdsVisible(events.map((e) => String(e.taskId)));
    const kept = events.filter((e) => looked.get(String(e.taskId)) === true);
    const unchecked = events.filter((e) => looked.get(String(e.taskId)) === 'unchecked').length;
    return { items: kept, hidden: events.length - kept.length, unchecked };
  }

  /**
   * Server-side narrowing for the workspace-wide task searches. ClickUp ANDs
   * space_ids, project_ids and list_ids, so only an allowlist of one kind can
   * be expressed; otherwise nothing is narrowed and the post-filter alone
   * applies. The post-filter always runs: this only makes pages fuller.
   */
  async taskSearchNarrowing(): Promise<{ space_ids?: string[]; project_ids?: string[]; list_ids?: string[] } | undefined> {
    const scope = await this.scope();
    if (!scope) return undefined;
    const kinds = [scope.spaceIds.size, scope.folderIds.size, scope.listIds.size].filter((n) => n > 0).length;
    if (kinds !== 1) return undefined;
    if (scope.spaceIds.size) return { space_ids: [...scope.spaceIds] };
    if (scope.folderIds.size) return { project_ids: [...scope.folderIds] };
    return { list_ids: [...scope.listIds] };
  }
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

type RulesLoader = (instanceId: string | undefined) => Promise<ClickUpAccessRules | undefined>;
const defaultLoader: RulesLoader = (instanceId) => rulesFor<ClickUpAccessRules>(instanceId, CLICKUP_RULES_LABEL);
let rulesLoader: RulesLoader = defaultLoader;

/** Tests replace how rules are read (e.g. to simulate an unreadable store). Pass nothing to restore. */
export function __setClickUpRulesLoaderForTests(loader?: RulesLoader): void {
  rulesLoader = loader ?? defaultLoader;
}

/**
 * The rules for this session's connection. Throws AccessRuleDenied
 * ('rules-unavailable') when the store cannot be read. `apiOf` is called only
 * when a check needs ClickUp, so an unrestricted call never constructs it.
 */
export async function loadClickUpRules(
  session: { instanceId?: string } | undefined,
  apiOf: () => ClickUpRulesApi,
): Promise<ClickUpRules> {
  const rules = await rulesLoader(session?.instanceId);
  return new ClickUpRules(rules, apiOf, session?.instanceId ?? '');
}

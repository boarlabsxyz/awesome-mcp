// src/clickup/apiHelpers.ts
import { UserError } from 'fastmcp';

const CLICKUP_API_BASE = 'https://api.clickup.com/api/v2';
const CLICKUP_API_V3_BASE = 'https://api.clickup.com/api/v3';

/**
 * Append an array filter to a URLSearchParams so ClickUp's v2 REST parser
 * reads it as an array. Two collisions to avoid on this API:
 *
 *   1. `?foo[]=X` — silently drops the filter (returns unfiltered results).
 *   2. `?foo=X`   — with exactly one value, 400s (PUBAPITASK_017 etc.)
 *                   because the parser treats a single occurrence as a scalar.
 *
 * The only form that behaves consistently is a repeated bare key with ≥2
 * occurrences. For a single-element input we duplicate the value so ClickUp
 * sees an array; `[X, X]` and `[X]` are equivalent as a set-filter.
 */
function appendArrayFilter(sp: URLSearchParams, key: string, values: readonly string[] | undefined): void {
  if (!values || values.length === 0) return;
  if (values.length === 1) {
    sp.append(key, values[0]);
    sp.append(key, values[0]);
    return;
  }
  values.forEach(v => sp.append(key, v));
}

export interface CommentBlock {
  text: string;
  attributes?: Record<string, any>;
}

/**
 * Convert markdown text to ClickUp comment blocks.
 * Handles bold, italic, inline code, and plain text.
 * Each line becomes a separate segment ending with \n.
 */
export function markdownToCommentBlocks(markdown: string): CommentBlock[] {
  const blocks: CommentBlock[] = [];
  const lines = markdown.split('\n');

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // Parse inline formatting within each line
    const inlineRegex = /(\*\*\*(.+?)\*\*\*|\*\*(.+?)\*\*|\*(.+?)\*|`(.+?)`)/g;
    let lastIndex = 0;
    let match;

    while ((match = inlineRegex.exec(line)) !== null) {
      // Add plain text before this match
      if (match.index > lastIndex) {
        blocks.push({ text: line.slice(lastIndex, match.index) });
      }

      if (match[2]) {
        // ***bold italic***
        blocks.push({ text: match[2], attributes: { bold: true, italic: true } });
      } else if (match[3]) {
        // **bold**
        blocks.push({ text: match[3], attributes: { bold: true } });
      } else if (match[4]) {
        // *italic*
        blocks.push({ text: match[4], attributes: { italic: true } });
      } else if (match[5]) {
        // `inline code`
        blocks.push({ text: match[5], attributes: { code: true } });
      }

      lastIndex = match.index + match[0].length;
    }

    // Add remaining plain text on this line
    if (lastIndex < line.length) {
      blocks.push({ text: line.slice(lastIndex) });
    }

    // Add newline after each line (except the last)
    if (i < lines.length - 1) {
      blocks.push({ text: '\n' });
    }
  }

  return blocks;
}

// Parse an ISO-string or Unix-ms-string timestamp into an epoch-ms number.
// Returns NaN when the input cannot be interpreted as either. The Date
// constructor's string mode does not accept digit-only strings — it returns
// Invalid Date — so callers passing Unix ms as a JSON string need explicit
// numeric-string handling first.
export function parseTimestampInput(input: string): number {
  const trimmed = input.trim();
  if (/^-?\d+$/.test(trimmed)) return Number(trimmed);
  return new Date(trimmed).getTime();
}

// Parse and validate a close-date window from the closedAfter/closedBefore
// parameter pair. Result-typed rather than throwing so both MCP and REST
// callers can surface the error message in their preferred shape (UserError
// vs. HTTP 400 body).
export function parseCloseWindow(
  closedAfter?: string,
  closedBefore?: string,
): { from?: number; to?: number; error?: string } {
  let from: number | undefined;
  let to: number | undefined;
  if (closedAfter) {
    from = parseTimestampInput(closedAfter);
    if (Number.isNaN(from)) return { error: `Invalid closedAfter: ${closedAfter}` };
  }
  if (closedBefore) {
    to = parseTimestampInput(closedBefore);
    if (Number.isNaN(to)) return { error: `Invalid closedBefore: ${closedBefore}` };
  }
  return { from, to };
}

// The exact user-facing message emitted when close-window pagination hits its
// safety cap. Kept as a helper so the string stays consistent across the four
// call sites (two MCP tools + two REST handlers) and stays covered by tests.
export function formatCloseWindowCapMessage(pagesScanned: number): string {
  return `Exceeded 2000-task pagination cap while scanning ${pagesScanned} pages. Narrow closedAfter/closedBefore and retry.`;
}

// === Docs search helpers ===
//
// ClickUp's docs endpoint (GET /api/v3/workspaces/{id}/docs) has no text-search
// parameter and no sort parameter, so both matching and ordering happen here.
// It paginates with an opaque `cursor` and returns `next_cursor`; `limit`
// defaults to 50 upstream and caps at 100. These helpers live in the client so
// the MCP tools and the REST handlers share one implementation instead of the
// two divergent copies that used to filter one un-paginated page each.

/** Docs pages to scan before giving up. 20 x limit(100) = 2000 docs, matching
 *  the close-window cap convention above. */
export const DOCS_MAX_PAGES = 20;

/**
 * True when every whitespace-separated token in `query` appears in `name`,
 * case-insensitively and in any order.
 *
 * Deliberately NOT a contiguous substring test: doc titles are full of
 * punctuation ("[AWESOME] Sync - 08/15/2026"), so `"AWESOME Sync"` has to match
 * even though the literal string doesn't occur. An empty/blank query matches
 * everything, which is what makes searchDocs-with-no-query a plain listing.
 */
export function matchesDocQuery(name: string, query?: string): boolean {
  const tokens = (query || '').toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;
  const haystack = (name || '').toLowerCase();
  return tokens.every((t) => haystack.includes(t));
}

/** Newest first by `date_created` (epoch-millis string). Undated docs sort last
 *  rather than to the top, so a missing field never masquerades as "newest". */
export function sortDocsNewestFirst<T extends { date_created?: string | number }>(docs: T[]): T[] {
  const ts = (d: T): number => {
    const raw = d.date_created;
    if (raw === undefined || raw === null || raw === '') return Number.NEGATIVE_INFINITY;
    const n = typeof raw === 'number' ? raw : parseInt(raw, 10);
    return Number.isNaN(n) ? Number.NEGATIVE_INFINITY : n;
  };
  return [...docs].sort((a, b) => ts(b) - ts(a));
}

/** Pull the doc array out of whichever envelope ClickUp returns. */
export function docsFromEnvelope(result: any): any[] {
  return result?.docs || result?.data || [];
}

/** Pull the forward cursor out, tolerating the deprecated field name. */
export function cursorFromEnvelope(result: any): string | undefined {
  return result?.next_cursor || result?.cursor || undefined;
}

export interface DocsScanResult {
  docs: any[];
  /** Docs examined before filtering — the number that makes "no match" honest. */
  totalScanned: number;
  pagesScanned: number;
  /** Stopped at DOCS_MAX_PAGES with more pages available. */
  hitCap: boolean;
  /** Stopped early because ClickUp rate-limited us mid-scan. */
  rateLimited: boolean;
}

// Task-comment pagination.
//
// ClickUp's Get Task Comments endpoint returns the 25 most recent comments and
// nothing else: it has no `limit`, no page number, and its response carries no
// total and no cursor. Older comments are reached by repeating the request with
// `start` (the `date` of the LAST comment of the previous page, i.e. its oldest)
// and `start_id` (that comment's `id`), until a page holds fewer than 25.
// https://developer.clickup.com/docs/task-comments-pagination
//
// A caller that sends the first request only therefore gets the newest 25 with
// nothing saying the list was cut -- the silent first page this scan replaces.
// The same shape as listDocs/searchDocs (ticket 86cb5r680).

/** Comments ClickUp returns per page. NOT configurable -- the endpoint has no
 *  `limit` parameter, and a page holding fewer than this is the only signal
 *  the API gives that the history is exhausted. */
export const COMMENTS_PAGE_SIZE = 25;

/** Comment pages to request before giving up: 40 x 25 = 1000 comments. */
export const COMMENTS_MAX_PAGES = 40;

export interface CommentsScanResult {
  /** Newest first, as ClickUp returns them, deduplicated by comment id. */
  comments: any[];
  pagesScanned: number;
  /** A page held fewer than COMMENTS_PAGE_SIZE: this is the whole history.
   *  Every other terminal flag below means comments remain unread. */
  complete: boolean;
  /** Stopped at maxPages with a full page in hand. */
  hitCap: boolean;
  /** Stopped at the caller's `limit`. */
  hitLimit: boolean;
  /** A full page added nothing not already seen, so ClickUp did not advance
   *  past the cursor and repeating would re-read the same 25 forever. */
  stalled: boolean;
  /** Stopped early because ClickUp rate-limited us mid-scan. */
  rateLimited: boolean;
  /** The comment the next cursor had to be built from carried no id or no
   *  date, so there is no way to ask for the page after it. */
  cursorUnavailable: boolean;
  /** Resume cursor -- set only when comments remain AND one could be built.
   *  Pass both back together as start/startId. */
  nextStart?: string;
  nextStartId?: string;
}

/**
 * Build the start/start_id cursor ClickUp needs in order to return the page
 * after `c`, or undefined when `c` carries no id/date to reference it by.
 *
 * Both halves are required: ClickUp ignores one without the other and answers
 * with the newest 25 again, which reads as "paging does nothing".
 */
function commentCursor(c: any): { start: string; startId: string } | undefined {
  const id = c?.id === undefined || c?.id === null ? '' : String(c.id);
  const date = c?.date === undefined || c?.date === null ? '' : String(c.date);
  if (!id || !date) return undefined;
  return { start: date, startId: id };
}

// Client-side pagination + filter for tasks closed within a window.
//
// ClickUp's Get Tasks / team-task-filter endpoints don't support
// date_closed_gt/lt or a "date done" sort. To answer "tasks closed within
// window X" we page through include_closed=true results and filter locally
// on `date_closed`. Bounded by `maxPages` so a wide window can't loop forever.
//
// `fetchPage(page)` should return the 100-task page for that index.
// `hitCap` is true when we exhausted maxPages without seeing a partial page,
// which means more matches likely exist and the caller should narrow the window.
export async function collectTasksInCloseWindow(
  fetchPage: (page: number) => Promise<any[]>,
  from: number | undefined,
  to: number | undefined,
  maxPages = 20,
): Promise<{ tasks: any[]; pagesScanned: number; hitCap: boolean }> {
  const collected: any[] = [];
  let pagesScanned = 0;
  let hitCap = true;
  for (let p = 0; p < maxPages; p++) {
    const tasks = await fetchPage(p);
    pagesScanned = p + 1;
    for (const t of tasks) {
      if (!t.date_closed) continue;
      const dc = parseInt(t.date_closed);
      if (Number.isNaN(dc)) continue;
      if (from !== undefined && dc < from) continue;
      if (to !== undefined && dc > to) continue;
      collected.push(t);
    }
    if (tasks.length < 100) { hitCap = false; break; }
  }
  return { tasks: collected, pagesScanned, hitCap };
}

/**
 * Whether ClickUp answered the request that failed, and with what status.
 *
 * This is the difference between "ClickUp rejected it, so nothing was
 * committed" and "we never learned the outcome": a timeout or a dropped
 * connection can land AFTER ClickUp has already applied a write. Anything that
 * reports "nothing was changed" may only do so for the first case, so
 * `request()` tags both rather than leaving callers to pattern-match a message
 * string -- which would silently start lying the day the wording changes.
 *
 * The status is carried alongside for the same reason: the multi-list tools key
 * their ClickApp diagnosis off a 401 specifically, and scraping it back out of
 * the message is exactly the coupling these tags remove.
 */
const CLICKUP_ANSWERED = Symbol('clickUpAnswered');
const CLICKUP_STATUS = Symbol('clickUpStatus');

function answered<E extends Error>(err: E, status: number): E {
  (err as any)[CLICKUP_ANSWERED] = true;
  (err as any)[CLICKUP_STATUS] = status;
  return err;
}

function undelivered<E extends Error>(err: E): E {
  (err as any)[CLICKUP_ANSWERED] = false;
  return err;
}

/**
 * True only when ClickUp is known to have answered with an HTTP status.
 *
 * Defaults to false for anything this module did not tag, so an unrecognised
 * error is treated as "outcome unknown" rather than as a clean rejection --
 * the safe direction when the alternative is claiming a write did not happen.
 */
export function clickUpErrorWasAnswered(err: unknown): boolean {
  return (err as any)?.[CLICKUP_ANSWERED] === true;
}

/** The HTTP status ClickUp answered with, or undefined if it never answered. */
export function clickUpErrorStatus(err: unknown): number | undefined {
  const status = (err as any)?.[CLICKUP_STATUS];
  return typeof status === 'number' ? status : undefined;
}

export class ClickUpClient {
  constructor(private accessToken: string) {}

  private async request<T = any>(method: string, path: string, body?: any, baseUrl: string = CLICKUP_API_BASE): Promise<T> {
    const url = `${baseUrl}${path}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30_000);

    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: {
          'Authorization': `Bearer ${this.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
    } catch (err: any) {
      clearTimeout(timeout);
      if (err.name === 'AbortError') {
        throw undelivered(new UserError(`ClickUp API request timed out: ${method} ${path}`));
      }
      throw undelivered(new UserError(`ClickUp API request failed (${method} ${path}): ${err.message || err}`));
    } finally {
      clearTimeout(timeout);
    }

    if (res.status === 429) {
      throw answered(new UserError('ClickUp rate limit exceeded. Please try again in a moment.'), 429);
    }
    if (!res.ok) {
      const errText = await res.text();
      throw answered(new UserError(`ClickUp API error (${res.status}): ${errText}`), res.status);
    }

    // Some endpoints return empty bodies (e.g., DELETE)
    const text = await res.text();
    if (!text) return {} as T;
    return JSON.parse(text) as T;
  }

  // === User ===

  async getAuthorizedUser(): Promise<any> {
    return this.request('GET', '/user');
  }

  // === Workspaces (Teams) ===

  async getWorkspaces(): Promise<any> {
    return this.request('GET', '/team');
  }

  // === Spaces ===

  async getSpaces(teamId: string, archived?: boolean): Promise<any> {
    const params = archived ? '?archived=true' : '';
    return this.request('GET', `/team/${teamId}/space${params}`);
  }

  async createSpace(teamId: string, data: { name: string; multiple_assignees?: boolean; features?: any }): Promise<any> {
    return this.request('POST', `/team/${teamId}/space`, data);
  }

  // === Folders ===

  async getFolders(spaceId: string, archived?: boolean): Promise<any> {
    const params = archived ? '?archived=true' : '';
    return this.request('GET', `/space/${spaceId}/folder${params}`);
  }

  // A single folder by ID. Used by the access rules to place a folder in its
  // space (src/clickup/accessRules.ts); the payload carries `space.id`.
  async getFolder(folderId: string): Promise<any> {
    return this.request('GET', `/folder/${encodeURIComponent(folderId)}`);
  }

  async createFolder(spaceId: string, data: { name: string }): Promise<any> {
    return this.request('POST', `/space/${spaceId}/folder`, data);
  }

  // === Lists ===

  // A single list by ID. ClickUp offers no other way to turn a bare list ID
  // into a name, which is what the Tasks-in-Multiple-Lists tools confirm with
  // (those endpoints answer with an empty body) and what lets them tell an
  // unreadable list apart from a disabled ClickApp.
  async getList(listId: string): Promise<any> {
    return this.request('GET', `/list/${encodeURIComponent(listId)}`);
  }

  async getListsInFolder(folderId: string, archived?: boolean): Promise<any> {
    const params = archived ? '?archived=true' : '';
    return this.request('GET', `/folder/${folderId}/list${params}`);
  }

  async getFolderlessLists(spaceId: string, archived?: boolean): Promise<any> {
    const params = archived ? '?archived=true' : '';
    return this.request('GET', `/space/${spaceId}/list${params}`);
  }

  async createList(folderId: string, data: { name: string; content?: string; markdown_content?: string; due_date?: number; due_date_time?: boolean; priority?: number; assignee?: number; status?: string }): Promise<any> {
    return this.request('POST', `/folder/${folderId}/list`, data);
  }

  async createFolderlessList(spaceId: string, data: { name: string; content?: string; markdown_content?: string }): Promise<any> {
    return this.request('POST', `/space/${spaceId}/list`, data);
  }

  async updateList(listId: string, data: { name?: string; content?: string; due_date?: number; due_date_time?: boolean; priority?: number; assignee_add?: number; assignee_rem?: number; unset_status?: boolean }): Promise<any> {
    return this.request('PUT', `/list/${listId}`, data);
  }

  async deleteList(listId: string): Promise<any> {
    return this.request('DELETE', `/list/${listId}`);
  }

  // === Tasks ===

  async getTasks(listId: string, params?: {
    archived?: boolean;
    page?: number;
    order_by?: string;
    reverse?: boolean;
    subtasks?: boolean;
    statuses?: string[];
    include_closed?: boolean;
    include_timl?: boolean;
    assignees?: string[];
    due_date_gt?: number;
    due_date_lt?: number;
  }): Promise<any> {
    const searchParams = new URLSearchParams();
    if (params?.archived) searchParams.set('archived', 'true');
    if (params?.page !== undefined) searchParams.set('page', String(params.page));
    if (params?.order_by) searchParams.set('order_by', params.order_by);
    if (params?.reverse) searchParams.set('reverse', 'true');
    if (params?.subtasks) searchParams.set('subtasks', 'true');
    if (params?.include_closed) searchParams.set('include_closed', 'true');
    // Tasks in Multiple Lists. ClickUp EXCLUDES a task shared into this list
    // from this endpoint unless include_timl is set, so a task that plainly
    // sits in the list reads back as absent -- see listTasks, which turns this
    // on by default. Note the sibling endpoint GET /team/{id}/task has no such
    // parameter at all, so its list_ids filter can never see shared tasks.
    if (params?.include_timl) searchParams.set('include_timl', 'true');
    appendArrayFilter(searchParams, 'statuses', params?.statuses);
    appendArrayFilter(searchParams, 'assignees', params?.assignees);
    if (params?.due_date_gt) searchParams.set('due_date_gt', String(params.due_date_gt));
    if (params?.due_date_lt) searchParams.set('due_date_lt', String(params.due_date_lt));
    const qs = searchParams.toString();
    return this.request('GET', `/list/${listId}/task${qs ? '?' + qs : ''}`);
  }

  // The ID is encoded, not interpolated raw. A `?` or `#` in it would
  // otherwise truncate the path and read a DIFFERENT task while the tool
  // reported the ID it was given -- and for the multi-list tools that also
  // means the pre-flight could validate one task while the write targets
  // another. Encoding is identity for every real ClickUp ID.
  async getTask(taskId: string, includeSubtasks?: boolean): Promise<any> {
    const params = includeSubtasks ? '?include_subtasks=true' : '';
    return this.request('GET', `/task/${encodeURIComponent(taskId)}${params}`);
  }

  async createTask(listId: string, data: {
    name: string;
    description?: string;
    markdown_content?: string;
    assignees?: number[];
    status?: string;
    priority?: number | null;
    due_date?: number;
    // ClickUp DISCARDS the time of day unless this is true, pinning the date to
    // 04:00 in the workspace timezone -- which can also move it to the adjacent
    // day. See toClickUpDateValue in ./restWrites.ts.
    due_date_time?: boolean;
    start_date?: number;
    start_date_time?: boolean;
    tags?: string[];
    time_estimate?: number;
    parent?: string;
    custom_item_id?: number;
  }): Promise<any> {
    return this.request('POST', `/list/${listId}/task`, data);
  }

  async updateTask(taskId: string, data: {
    name?: string;
    description?: string;
    markdown_content?: string;
    status?: string;
    priority?: number | null;
    due_date?: number | null;
    /** See the note on createTask: omitting this loses the time of day. */
    due_date_time?: boolean;
    start_date?: number;
    start_date_time?: boolean;
    assignees?: { add?: number[]; rem?: number[] };
    time_estimate?: number;
    archived?: boolean;
    parent?: string;
    custom_item_id?: number;
  }): Promise<any> {
    return this.request('PUT', `/task/${taskId}`, data);
  }

  async deleteTask(taskId: string): Promise<any> {
    return this.request('DELETE', `/task/${taskId}`);
  }

  // Change a task's HOME list. v2 has no route for this -- `POST /task/{id}`
  // answers 405, which is what this method used to send -- so it is v3 only,
  // addressed by workspace. Answers `{ data: { task_id, new_list_id } }`; see
  // performMoveTask for why that echo is not taken as proof of the move.
  async moveTask(workspaceId: string, taskId: string, listId: string, body: {
    move_custom_fields?: boolean;
    custom_fields_to_move?: string[];
    status_mappings?: Array<{ source_status_id: string; destination_status_id: string }>;
  }): Promise<any> {
    return this.request(
      'PUT',
      `/workspaces/${encodeURIComponent(workspaceId)}/tasks/${encodeURIComponent(taskId)}/home_list/${encodeURIComponent(listId)}`,
      body,
      CLICKUP_API_V3_BASE,
    );
  }

  // === Tasks in Multiple Lists ===
  //
  // Share a task into an extra list / withdraw it again. Both endpoints require
  // the "Tasks in Multiple Lists" ClickApp to be enabled on the workspace, and
  // BOTH answer a disabled ClickApp with 401 -- the same status ClickUp uses for
  // a revoked token and for an ID it cannot resolve, with nothing in the body to
  // tell them apart. Neither takes a request body, and both answer 200 with an
  // empty one, so the calling tool has nothing to render and no confirmation
  // beyond the status: see addTaskToList/removeTaskFromList in server.ts for the
  // pre-flight reads and the post-write re-read that make that honest.
  async addTaskToList(listId: string, taskId: string): Promise<any> {
    return this.request('POST', `/list/${encodeURIComponent(listId)}/task/${encodeURIComponent(taskId)}`);
  }

  // ClickUp refuses to remove a task from its HOME list; only additional lists
  // can be withdrawn.
  async removeTaskFromList(listId: string, taskId: string): Promise<any> {
    return this.request('DELETE', `/list/${encodeURIComponent(listId)}/task/${encodeURIComponent(taskId)}`);
  }

  // === Tags ===

  async getSpaceTags(spaceId: string): Promise<any> {
    return this.request('GET', `/space/${spaceId}/tag`);
  }

  async addTagToTask(taskId: string, tagName: string): Promise<any> {
    return this.request('POST', `/task/${taskId}/tag/${encodeURIComponent(tagName)}`);
  }

  async removeTagFromTask(taskId: string, tagName: string): Promise<any> {
    return this.request('DELETE', `/task/${taskId}/tag/${encodeURIComponent(tagName)}`);
  }

  // === Custom Fields ===

  // Workspace's custom task types. NOTE this returns only the CUSTOM types --
  // the built-in "Task" (custom_item_id 0) and "Milestone" (1) are not in the
  // payload, so anything presenting the list has to add them back.
  async getCustomItems(teamId: string): Promise<any> {
    return this.request('GET', `/team/${teamId}/custom_item`);
  }

  async getAccessibleCustomFields(listId: string): Promise<any> {
    return this.request('GET', `/list/${listId}/field`);
  }

  async setCustomFieldValue(taskId: string, fieldId: string, value: any): Promise<any> {
    return this.request('POST', `/task/${taskId}/field/${fieldId}`, { value });
  }

  async removeCustomFieldValue(taskId: string, fieldId: string): Promise<any> {
    return this.request('DELETE', `/task/${taskId}/field/${fieldId}`);
  }

  // === Search ===

  // Thin passthrough of ClickUp's "Get Filtered Team Tasks"
  // (GET /api/v2/team/{team_id}/task). Forwards every filter ClickUp actually
  // honors — no client-side filtering, no query munging. Callers that want
  // "closed since T" should pass date_updated_gt=T (closing bumps
  // date_updated) and partition on date_closed themselves; ClickUp does not
  // support date_closed_gt/lt or date_done_gt/lt on this endpoint.
  // NOTE there is deliberately no include_timl here: ClickUp's Get Filtered
  // Team Tasks does not accept it, so this endpoint's list_ids filter only ever
  // matches a task's HOME list. Declaring the field would advertise support
  // ClickUp does not have.
  async filterTeamTasks(teamId: string, params?: {
    page?: number;
    order_by?: string;
    reverse?: boolean;
    subtasks?: boolean;
    include_closed?: boolean;
    assignees?: string[];
    statuses?: string[];
    tags?: string[];
    space_ids?: string[];
    project_ids?: string[];
    list_ids?: string[];
    date_created_gt?: number;
    date_created_lt?: number;
    date_updated_gt?: number;
    date_updated_lt?: number;
    due_date_gt?: number;
    due_date_lt?: number;
    custom_fields?: Array<{ field_id: string; operator: string; value?: any }>;
  }): Promise<any> {
    const sp = new URLSearchParams();
    if (params?.page !== undefined) sp.set('page', String(params.page));
    if (params?.order_by) sp.set('order_by', params.order_by);
    if (params?.reverse) sp.set('reverse', 'true');
    if (params?.subtasks) sp.set('subtasks', 'true');
    if (params?.include_closed) sp.set('include_closed', 'true');
    // ClickUp v2 GET /team/{id}/task is picky about array-param shape:
    // `foo[]=X` silently drops the filter, and `foo=X` alone is parsed as
    // scalar and 400s. Only a repeated bare key with ≥2 occurrences works
    // — see appendArrayFilter for the single-element duplication workaround.
    appendArrayFilter(sp, 'assignees', params?.assignees);
    appendArrayFilter(sp, 'statuses', params?.statuses);
    appendArrayFilter(sp, 'tags', params?.tags);
    appendArrayFilter(sp, 'space_ids', params?.space_ids);
    appendArrayFilter(sp, 'project_ids', params?.project_ids);
    appendArrayFilter(sp, 'list_ids', params?.list_ids);
    if (params?.date_created_gt !== undefined) sp.set('date_created_gt', String(params.date_created_gt));
    if (params?.date_created_lt !== undefined) sp.set('date_created_lt', String(params.date_created_lt));
    if (params?.date_updated_gt !== undefined) sp.set('date_updated_gt', String(params.date_updated_gt));
    if (params?.date_updated_lt !== undefined) sp.set('date_updated_lt', String(params.date_updated_lt));
    if (params?.due_date_gt !== undefined) sp.set('due_date_gt', String(params.due_date_gt));
    if (params?.due_date_lt !== undefined) sp.set('due_date_lt', String(params.due_date_lt));
    if (params?.custom_fields?.length) sp.set('custom_fields', JSON.stringify(params.custom_fields));
    const qs = sp.toString();
    return this.request('GET', `/team/${teamId}/task${qs ? '?' + qs : ''}`);
  }

  async searchTasks(
    teamId: string,
    query: string,
    page?: number,
    customFields?: Array<{ field_id: string; operator: string; value?: any }>,
    includeClosed?: boolean,
    // Server-side narrowing the access rules add (taskSearchNarrowing); absent
    // otherwise, so an unrestricted call sends exactly what it always did.
    narrow?: { space_ids?: string[]; project_ids?: string[]; list_ids?: string[] },
  ): Promise<any> {
    const params = new URLSearchParams();
    if (page !== undefined) params.set('page', String(page));
    if (includeClosed) params.set('include_closed', 'true');
    if (customFields?.length) params.set('custom_fields', JSON.stringify(customFields));
    appendArrayFilter(params, 'space_ids', narrow?.space_ids);
    appendArrayFilter(params, 'project_ids', narrow?.project_ids);
    appendArrayFilter(params, 'list_ids', narrow?.list_ids);
    const result = await this.request<any>('GET', `/team/${teamId}/task?${params.toString()}`);
    // ClickUp's filtered team tasks endpoint doesn't support name filtering server-side.
    // Apply client-side case-insensitive substring match when query is provided.
    if (query && result.tasks) {
      const q = query.toLowerCase();
      result.tasks = result.tasks.filter((t: any) => t.name?.toLowerCase().includes(q));
    }
    return result;
  }

  // === Comments ===

  /**
   * One page of task comments: the 25 newest, or the 25 after the
   * start/start_id cursor. Prefer getAllTaskComments -- a single call here is
   * the silent first page described above.
   */
  async getTaskComments(taskId: string, start?: number | string, startId?: string): Promise<any> {
    const params = new URLSearchParams();
    if (start !== undefined && start !== null && String(start) !== '') params.set('start', String(start));
    if (startId) params.set('start_id', startId);
    const qs = params.toString();
    return this.request('GET', `/task/${encodeURIComponent(taskId)}/comment${qs ? '?' + qs : ''}`);
  }

  /**
   * Page through a task's comments to exhaustion and report whether it got
   * there.
   *
   * Comments are deduplicated by id and kept in ClickUp's newest-first order.
   * Every stopping condition is reported rather than inferred by the caller
   * from the length, because "25 comments" and "25 comments and that is all of
   * them" are the two cases this exists to separate.
   */
  async getAllTaskComments(
    taskId: string,
    opts?: { limit?: number; start?: number | string; startId?: string; maxPages?: number },
  ): Promise<CommentsScanResult> {
    const maxPages = opts?.maxPages ?? COMMENTS_MAX_PAGES;
    const limit = opts?.limit;
    const comments: any[] = [];
    const seen = new Set<string>();
    let start = opts?.start;
    let startId = opts?.startId;
    let pagesScanned = 0;
    let complete = false;
    let hitCap = false;
    let hitLimit = false;
    let stalled = false;
    let rateLimited = false;
    let cursorUnavailable = false;
    let nextStart: string | undefined;
    let nextStartId: string | undefined;

    for (let p = 0; p < maxPages; p++) {
      let page: any;
      try {
        page = await this.getTaskComments(taskId, start, startId);
      } catch (err: any) {
        // A 429 partway through is not a reason to throw away the pages
        // already in hand -- a labelled partial beats an exception. Any other
        // failure, and any failure on the first page, is a real error.
        if (p > 0 && /rate limit/i.test(String(err?.message || ''))) {
          rateLimited = true;
          break;
        }
        throw err;
      }

      const batch: any[] = Array.isArray(page?.comments) ? page.comments : [];
      pagesScanned = p + 1;

      let added = 0;
      let stoppedAt = -1;
      for (let i = 0; i < batch.length; i++) {
        const c = batch[i];
        const id = c?.id === undefined || c?.id === null ? '' : String(c.id);
        if (id && seen.has(id)) continue;
        if (id) seen.add(id);
        comments.push(c);
        added++;
        if (limit !== undefined && comments.length >= limit) {
          stoppedAt = i;
          break;
        }
      }

      if (limit !== undefined && comments.length >= limit) {
        // A limit that lands on the last comment of a short page has not cut
        // anything off -- the history really is exhausted, and reporting a
        // resume cursor there would send the caller after comments that do
        // not exist.
        const moreInThisPage = stoppedAt >= 0 && stoppedAt < batch.length - 1;
        if (!moreInThisPage && batch.length < COMMENTS_PAGE_SIZE) {
          complete = true;
        } else {
          hitLimit = true;
          // Resume from the last comment actually handed back, not the last of
          // the page: anything past the limit was never returned.
          const cursor = commentCursor(comments[comments.length - 1]);
          if (cursor) {
            nextStart = cursor.start;
            nextStartId = cursor.startId;
          } else {
            cursorUnavailable = true;
          }
        }
        break;
      }

      // The documented end-of-history signal, and the only one there is.
      if (batch.length < COMMENTS_PAGE_SIZE) {
        complete = true;
        break;
      }

      // A full page of nothing new means ClickUp ignored the cursor. Pressing
      // on would re-read the same 25 for every remaining page.
      if (added === 0) {
        stalled = true;
        break;
      }

      const cursor = commentCursor(batch[batch.length - 1]);
      if (!cursor) {
        cursorUnavailable = true;
        break;
      }
      start = cursor.start;
      startId = cursor.startId;

      if (p === maxPages - 1) {
        hitCap = true;
        nextStart = cursor.start;
        nextStartId = cursor.startId;
      }
    }

    return {
      comments,
      pagesScanned,
      complete,
      hitCap,
      hitLimit,
      stalled,
      rateLimited,
      cursorUnavailable,
      nextStart,
      nextStartId,
    };
  }

  async addTaskComment(taskId: string, data: (
    { comment_text: string; comment?: never } | { comment: CommentBlock[]; comment_text?: never }
  ) & { assignee?: number; notify_all?: boolean }): Promise<any> {
    return this.request('POST', `/task/${taskId}/comment`, data);
  }

  // === Members ===

  async getTaskMembers(taskId: string): Promise<any> {
    return this.request('GET', `/task/${taskId}/member`);
  }

  // === Time Tracking ===

  async startTimeEntry(teamId: string, data: { tid: string; description?: string; billable?: boolean }): Promise<any> {
    return this.request('POST', `/team/${teamId}/time_entries/start`, data);
  }

  async stopTimeEntry(teamId: string): Promise<any> {
    return this.request('POST', `/team/${teamId}/time_entries/stop`);
  }

  async getTimeEntries(teamId: string, params?: {
    start_date?: number;
    end_date?: number;
    assignee?: string;
    // Asks ClickUp for each entry's task_location (list/folder/space), which
    // the access rules filter on. Sent only when rules restrict the connection.
    include_location_names?: boolean;
  }): Promise<any> {
    const searchParams = new URLSearchParams();
    if (params?.start_date) searchParams.set('start_date', String(params.start_date));
    if (params?.end_date) searchParams.set('end_date', String(params.end_date));
    if (params?.assignee) searchParams.set('assignee', params.assignee);
    if (params?.include_location_names) searchParams.set('include_location_names', 'true');
    const qs = searchParams.toString();
    return this.request('GET', `/team/${teamId}/time_entries${qs ? '?' + qs : ''}`);
  }

  // The running time entry for the token's user, or `{ data: null }` when none
  // runs. stopTimeEntry reads it first under access rules, because the stop
  // call itself names no task.
  async getRunningTimeEntry(teamId: string): Promise<any> {
    return this.request('GET', `/team/${teamId}/time_entries/current`);
  }

  // === Webhooks ===

  // POST /team/{team_id}/webhook — create a workspace-level webhook.
  // ClickUp response includes `id` (webhook id) and `webhook.secret` (the
  // shared secret used to HMAC-sign inbound event POSTs). The caller MUST
  // store the secret; ClickUp doesn't re-issue it later.
  async createWebhook(teamId: string, data: {
    endpoint: string;
    events: string[];
    space_id?: string | null;
    folder_id?: string | null;
    list_id?: string | null;
    task_id?: string | null;
  }): Promise<any> {
    return this.request('POST', `/team/${teamId}/webhook`, data);
  }

  async listWebhooks(teamId: string): Promise<any> {
    return this.request('GET', `/team/${teamId}/webhook`);
  }

  async deleteWebhook(webhookId: string): Promise<any> {
    return this.request('DELETE', `/webhook/${webhookId}`);
  }

  // === Docs (v3 API) ===

  /**
   * One page of docs. `listDocs` and `searchDocs` hit the SAME endpoint —
   * listDocs is just this with no filters — so both go through here.
   *
   * `parentType: 'EVERYTHING'` is dropped rather than forwarded: ClickUp
   * accepts the value but matches nothing with it, whereas omitting the filter
   * is what actually returns the whole workspace. Sending it verbatim is why
   * `parentType: "EVERYTHING"` used to return zero docs.
   */
  async searchDocs(workspaceId: string, opts?: { creator?: number; parentId?: string; parentType?: string; deleted?: boolean; archived?: boolean; limit?: number; cursor?: string }): Promise<any> {
    const params = new URLSearchParams();
    if (opts?.creator) params.set('creator', String(opts.creator));
    if (opts?.parentId) params.set('parent_id', opts.parentId);
    if (opts?.parentType && opts.parentType !== 'EVERYTHING') params.set('parent_type', opts.parentType);
    if (opts?.deleted !== undefined) params.set('deleted', String(opts.deleted));
    if (opts?.archived !== undefined) params.set('archived', String(opts.archived));
    // Upstream default is 50, max 100. Clamp so a caller can't silently get a
    // 400 or a smaller page than they asked for.
    if (opts?.limit !== undefined) params.set('limit', String(Math.min(Math.max(opts.limit, 10), 100)));
    if (opts?.cursor) params.set('cursor', opts.cursor);
    const qs = params.toString();
    return this.request('GET', `/workspaces/${workspaceId}/docs${qs ? `?${qs}` : ''}`, undefined, CLICKUP_API_V3_BASE);
  }

  /** Alias kept for readability at call sites that only want a plain listing. */
  async listDocs(workspaceId: string, opts?: { limit?: number; cursor?: string }): Promise<any> {
    return this.searchDocs(workspaceId, opts);
  }

  /**
   * Page through every doc in the workspace, filter by title, and sort newest
   * first.
   *
   * A search that only looks at one page is worse than no search: it reports
   * "no docs found", which reads as "that doc doesn't exist". So this always
   * scans to exhaustion, and when it can't, it says so via hitCap/rateLimited
   * instead of returning a silently-partial answer.
   */
  async searchAllDocs(
    workspaceId: string,
    opts?: { query?: string; creator?: number; parentId?: string; parentType?: string; maxPages?: number },
  ): Promise<DocsScanResult> {
    const maxPages = opts?.maxPages ?? DOCS_MAX_PAGES;
    const matched: any[] = [];
    let cursor: string | undefined;
    let totalScanned = 0;
    let pagesScanned = 0;
    let hitCap = false;
    let rateLimited = false;

    for (let p = 0; p < maxPages; p++) {
      let page: any;
      try {
        page = await this.searchDocs(workspaceId, {
          creator: opts?.creator,
          parentId: opts?.parentId,
          parentType: opts?.parentType,
          limit: 100,
          cursor,
        });
      } catch (err: any) {
        // A 429 partway through is not a reason to throw away the pages we
        // already have — a labelled partial result beats an exception. Any
        // other failure is a real error and propagates.
        if (p > 0 && /rate limit/i.test(String(err?.message || ''))) {
          rateLimited = true;
          break;
        }
        throw err;
      }

      const docs = docsFromEnvelope(page);
      totalScanned += docs.length;
      pagesScanned = p + 1;
      for (const d of docs) {
        if (matchesDocQuery(d.name || d.title || '', opts?.query)) matched.push(d);
      }

      cursor = cursorFromEnvelope(page);
      if (!cursor || docs.length === 0) break;
      if (p === maxPages - 1) hitCap = true;
    }

    return { docs: sortDocsNewestFirst(matched), totalScanned, pagesScanned, hitCap, rateLimited };
  }

  async getDoc(workspaceId: string, docId: string): Promise<any> {
    return this.request('GET', `/workspaces/${workspaceId}/docs/${docId}`, undefined, CLICKUP_API_V3_BASE);
  }

  async getDocPages(workspaceId: string, docId: string): Promise<any> {
    return this.request('GET', `/workspaces/${workspaceId}/docs/${docId}/pages`, undefined, CLICKUP_API_V3_BASE);
  }

  async getPage(workspaceId: string, docId: string, pageId: string, contentFormat: string = 'text/md'): Promise<any> {
    return this.request('GET', `/workspaces/${workspaceId}/docs/${docId}/pages/${pageId}?content_format=${encodeURIComponent(contentFormat)}`, undefined, CLICKUP_API_V3_BASE);
  }

  async createPage(workspaceId: string, docId: string, data: { name?: string; sub_title?: string; content?: string; content_format?: string; parent_page_id?: string }): Promise<any> {
    return this.request('POST', `/workspaces/${workspaceId}/docs/${docId}/pages`, data, CLICKUP_API_V3_BASE);
  }

  async editPage(workspaceId: string, docId: string, pageId: string, data: { name?: string; sub_title?: string; content?: string; content_edit_mode?: string; content_format?: string }): Promise<any> {
    return this.request('PUT', `/workspaces/${workspaceId}/docs/${docId}/pages/${pageId}`, data, CLICKUP_API_V3_BASE);
  }

  async createDoc(workspaceId: string, data: { name: string; content?: string; parent?: { id: string; type: number } }): Promise<any> {
    return this.request('POST', `/workspaces/${workspaceId}/docs`, data, CLICKUP_API_V3_BASE);
  }
}

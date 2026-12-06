# ClickUp — notes for Claude

## Rules and limitations

### Access rules

`allowedSpaces`/`allowedFolders`/`allowedLists` + `readOnly` (spec `accessRulesSpec.ts`, stored in `providerTokens.accessRules`, re-read on every call). Logic in `accessRules.ts`; REST gate in `restRules.ts`. All UNVERIFIED against the live API (fakes only).

- **The three lists are one allowlist: in scope = list OR folder OR space allowed; all empty = unrestricted** — that is what the dialog promises.
- **Entries are IDs or exact names (case-insensitive), resolved once per (connection, rule set) for 5 min** (`resolveClickUpScope`, cached in `cachedScope`; a rule edit changes the key). Numeric entries are looked up by ID (`getList`/`getFolder`); a name walks every space's folders/folderless lists. Allowed spaces/folders are also walked so their lists are placed without per-item lookups. **An entry matching nothing refuses every call, naming it** (fail closed) — a typo must not silently change the scope. Archived items match by ID only. A list created inside the 5 min is placed by a direct `getList` when addressed but is missing from listings until the cache expires; a list moved inside it keeps its old placement until then.
- **Reads vs writes on tasks**: readable when the home list is in scope OR the task is shared into an in-scope list (`locations`, Tasks in Multiple Lists); writable only when the HOME list is in scope. Moves need the home list and the destination; add/remove-from-list need the home list and the target list; creates need the target container itself in scope (a merely navigable space/folder is not enough).
- **Navigable containers**: a space/folder/workspace holding an allowed item is listed so the user can reach it; its other contents are hidden, and a navigable-only folder loses its nested hidden lists and `task_count` (it counts them).
- **Listings say what they hid** (`hiddenByRulesLine` in MCP output; `hiddenByRules` in REST JSON, present only while an allowlist is set so unrestricted responses keep their shape). `filterTeamTasks` also reports ClickUp's page size (`upstreamCount`): page on that, not on the filtered count. Search/filter narrow server-side only when the allowlist is of ONE kind (ClickUp ANDs `space_ids`/`project_ids`/`list_ids`); the post-filter is always the guarantee.
- **Comments, members, custom fields, tags, time entries follow their task.** `stopTimeEntry` names no task, so the running entry is read first (`GET /team/{id}/time_entries/current`). `getTimeEntries` sends `include_location_names` under an allowlist and filters on `task_location`; an entry without it is placed by reading its task (≤ `TASK_LOOKUP_BUDGET` distinct tasks, the rest hidden and counted as unchecked); an entry with no task is hidden.
- **Docs follow `doc.parent` (4 space, 5 folder, 6 list).** Any other parent (workspace = 12) or none → refused/hidden under an allowlist, because the location cannot be checked. `createDoc` without a parent is refused. That doc objects carry `parent` on list/search payloads is UNVERIFIED — if they do not, every doc is hidden (closed, not open).
- **Cannot be placed → refused while an allowlist is set**: attachment URLs (`getAttachmentInfo`, REST download — the URL names no task or doc), `createSpace` (a new space is outside every allowlist).
- **Task events**: the webhook stays workspace-wide (one per user+workspace); subscribe/unsubscribe are writes and need the workspace to hold an allowed item. History is filtered on read by reading each event's task (budgeted); events of deleted tasks are hidden. The REST events route also no longer returns the subscription's `sharedSecret` (it did before).
- **`readOnly` refuses every write before any upstream call**, `uploadClickUpDocImage` and `POST /api/v1/images` included (an upload under this connection).
- **Every tool is classified in `CLICKUP_TOOL_ACCESS`; every REST route in `CLICKUP_REST_RULES`.** Tests fail on an unclassified tool, a route registered with `requireClickUpApiKey` that the table lacks (source scan of `webServer.ts`), or a catalog entry it lacks. At runtime an unclassified route is refused while any rule is set.
- **REST: `requireClickUpApiKey` = service auth, then `clickUpRestRulesGate`** — the gate runs the route's checks (from `req.route.path`) before the handler and leaves the guard in `res.locals` (`clickUpRulesOf`) for listing handlers. A new ClickUp route needs a `CLICKUP_REST_RULES` entry, and a listing route must filter with the guard.

### Docs and Doc images

- **Docs search is client-side** — `GET /api/v3/workspaces/{id}/docs` has no text-search or sort param (`limit` 10–100, default 50; opaque `cursor`/`next_cursor`). `listDocs` is the unfiltered call; matching/paging/ordering live once in `ClickUpClient` (`matchesDocQuery`, `sortDocsNewestFirst`, `searchAllDocs`) for MCP and REST — never add a per-caller filter.
- **`searchDocs` auto-pages and always reports scan extent** — cap `DOCS_MAX_PAGES = 20` (2000 docs), newest-first; a bare "No docs found" reads as "doesn't exist". `request()` has no 429 backoff, so a mid-scan limit returns partial results flagged `rateLimited`.
- **Title match is token-AND, not substring** — every word, any order (`"AWESOME Sync"` matches `[AWESOME] Sync - 08/15/2026`).
- **`parentType: 'EVERYTHING'` is dropped** — ClickUp accepts it but matches nothing. `SPACE`/`FOLDER`/`LIST` require `parentId` (Zod). `createDoc.parentType` (numeric 4/5/6) is a different param — don't unify.
- **Doc images are self-hosted** — no Doc image-upload API (SPA `/v1/attachment` needs a browser JWT). `insertImageIntoPage`/`uploadClickUpDocImage` fetch a public URL (SSRF-guarded per redirect hop in `fetchImageBytes`, 20 MB cap), store in Postgres (`clickup_doc_images`, `docImageStore.ts`), embed `![](BASE_URL/images/clickup-doc/<id>)` via `editPage`. Serve route `registerClickUpDocImageRoutes` is public (UUID ids). Needs `DATABASE_URL` + `BASE_URL`; URL input only.
- **Never store Doc images `ephemeral`** — ClickUp re-fetches on every view; an expiring blob 404s later.

### Attachments (download)

- **Attachment URLs are not public and ClickUp documents no download** — anonymously `t<ws>.p.clickup-attachments.com` 302s into `id.app.clickup.com/.../authz_token` → `app.clickup.com/login`, ending in a 200 HTML page; with an `Authorization` header it answers 401 instead (probed 2026-11-14), so the header is evaluated. That it ACCEPTS the connection's OAuth token is **UNVERIFIED live** — the first thing to check (ticket 1245xawggz2's "done when": the 43m 43s mp4 from doc `2kyq568v-60755`).
- **One path, `src/clickup/attachments.ts`, serves REST `GET /workspaces/{ws}/attachments?url=` and the `getAttachmentInfo` tool** — the token is sent only to `t<ws>.p.clickup-attachments.com/t<ws>/…` (any other host 400: SSRF, and token exfiltration); redirects are followed by hand only within `*.clickup-attachments.com`.
- **Every way of not getting the file is a 403 "token not accepted"** — upstream 401, a redirect to `*.clickup.com`, or a 200 `text/html` for a non-`.html` path. Never stream it: the reported bug was a login page saved as the recording. Never echo 401 (REST caller's bearer).
- **The workspace is checked against `GET /team` first** — an invisible workspace is 404 before the CDN is touched. Range is forwarded (`bytes=` only); 206/416 pass through with `Content-Range`; the body streams (no size cap, headers-only 30 s timeout; a client hang-up aborts upstream).
- **No signed link exists, so a shell-less client cannot download** — `getAttachmentInfo` reads one byte (type, size, Range support, access) and prints the curl.

### Comments

- **`GET /task/{task_id}/comment` returns the 25 newest, no total/cursor** — page with `start` (oldest comment's `date`) + `start_id` (its `id`) until < 25. `ClickUpClient.getAllTaskComments` serves MCP and REST; cursor verified live.
- **Only a short page sets `complete`** — other stops are named (`hitLimit`, `hitCap`, `stalled`, `rateLimited`, `cursorUnavailable`) with a resume cursor. Exactly 25 comments costs a 2nd request and is not `hitCap`; a `limit` ending a short page is `complete`. A failed scan's empty result never renders as "No comments on this task."
- **Dedupe by id; keep `stalled`** — a full page adding nothing is reported, not looped (an ignored cursor would return duplicates).
- **Cursor halves validated in `execute`, not Zod** — Zod gives generic `InvalidParams`; ClickUp ignores a lone half and returns the newest 25.
- **REST `GET /api/v1/clickup/tasks/{taskId}/comments` pages fully by default** — `?allPages=false`, `?limit=N`, `?start=&start_id=` (`startId` alias, refused if they disagree); keeps `comments` shape, adds `scan`; refuses `page`/`cursor` by name.
- **Newest-first, labelled; `oldestFirst` reverses** — flipping the default would silently change the contract.
- **Threaded replies are a ceiling** — `GET /comment/{id}/reply` has no paging, so not exposed; `formatComment` prints `[N threaded replies, not included]`.

### Workspace members

- **Role and dates sit on `member.user`, not the member (verified live 2026-11-29)** — `role_key` (`owner`/`admin`/`member`/`limited_member`; numeric `role` 4 carried `limited_member`, so the numeric fallback is used only without `role_key`), `last_active`, `date_joined`, `date_invited` as Unix-ms strings. Reading `member.role` printed every member as "member". `formatWorkspaceMember` (`formatHelpers.ts`) renders them; REST `GET /workspaces/{id}/members` already returns the raw `members[]`.
- **A pending invite has `date_invited` but null `date_joined`/`last_active`** — printed as "not yet" / "never (has not joined)", and any other missing date as "unknown", never blank: callers filter for inactivity and "no date" must not read as active. What ClickUp counts as activity for `last_active` is UNVERIFIED (assumed to match the People page column).

### Task types, parents, multiple lists

- **Task type is a bare number** — `taskTypeId` → `custom_item_id`; `0` Task (also resets), `1` Milestone. `GET /team/{id}/custom_item` omits both, so `listTaskTypes` prepends them. `formatTask` shows `Task type:` only when non-zero, as a number (no name in payload). Type determines which custom fields are returned.
- **Re-parent via `updateTask.parentTaskId`** — `.nullable()`, not `.min(1)`, so null/`''`/self-reference get a clear message, not `InvalidParams`. ClickUp can't clear a parent, so null is refused.
- **Keep a plain update to one call with unchanged output** — only a re-parent pays the pre-flight `getTask(parent)` (a hard gate: nothing is written yet, and it is the only source of the parent's name) and the post-write re-read (best-effort: a mismatch reports `⚠ Re-parent did NOT take effect`, since a stale PUT echo would read as success).
- **Re-parent standalone** — the PUT is atomic, so a rejected parent drops the other fields too. The local cycle check sees only the immediate parent and root; deeper cycles rely on ClickUp's rejection. Cross-list parents are UNVERIFIED, so report both lists rather than assert a rule.
- **No webhook event for parent changes** (`taskMoved` = list move) — don't synthesise history rows (would miss UI moves; `ClickUpTaskEvent` needs `subscriptionId`).
- **`formatTask` owns `Parent:`/`Top-level parent:`/`Also in lists:`** for all five task tools and REST `text/plain` — `Top-level parent` hidden when it repeats `parent`/own id; `Also in lists` subtracts `task.list` from `locations`.
- **Legacy `PATCH /api/v1/clickup/tasks/:taskId` forwards `parent` raw on purpose** — guards are LLM message quality, not integrity.
- **Tasks in Multiple Lists: a disabled ClickApp answers 401**, same as a revoked token or bad ID (`OAUTH_027`). `addTaskToList`/`removeTaskFromList` pre-flight `getTask` + `getList`; only a 401 after both is blamed on the ClickApp (also naming "Subtasks in Multiple Lists"). Those reads supply the names (writes return 200 empty).
- **Multi-list verdict is four-way** — re-read failed → requested state; no `locations` key → unconfirmed; disagreeing → `⚠ did NOT take effect`. Missing `locations` is not absence, so no-op shortcuts fall through to the API. Refused locally: removing from home list, adding to home list (200 no-op).
- **`encodeURIComponent` every ID in a path** — `?`/`#` would truncate it.
- **Only an answered 4xx means "not changed"** — `request()` tags answered + status (`clickUpErrorStatus`); 5xx/timeouts are "outcome UNKNOWN". Custom task IDs unsupported.
- **REST multi-list writes skip the pre-flight** (`POST /api/v1/clickup/tasks/{taskId}/lists/{listId}`, `.../remove`) — so a REST 401 is never blamed on the ClickApp; they keep the re-read (`confirmed` three-valued).
- **Shared tasks are hidden by list unless `include_timl=true` (verified live)** — `listTasks` sends it by default (`includeMultiListTasks=false` opts out, REST too), read as `!== false` so a bypassed schema still defaults ON. `sharedTaskNote` explains foreign home lists.
- **`moveTask` is v3 only: `PUT /api/v3/workspaces/{ws}/tasks/{id}/home_list/{list}`** — v2 has no move route (`POST /task/{id}` answered 405 on every call, the reported bug). One op, `performMoveTask` (`restWrites.ts`), serves MCP and REST, pre-flight included: `getTask` is the only source of the workspace (`team_id`), the source list and current status; `getList` supplies the destination statuses. A destination without a same-NAMED status is refused before writing unless `destinationStatus` is given (→ `status_mappings` with `source_status_id`/`destination_status_id` — the schema's keys; the guide page writes `source_status`). `move_custom_fields` defaults to true (it changes the destination list's field set). The re-read confirms the home list, three-valued. UNVERIFIED live: the v3 call itself, name-matching as ClickUp's "status available" rule, and whether a subtask can change list on its own (only hinted on a 400, never asserted).
- **`GET /team/{team_id}/task` has no `include_timl`** — `filterTeamTasks`/`searchTasks` `list_ids` = home list only. Don't add it: ClickUp ignores unknown keys.

### Dates

- **Clear a due date with `clearDueDate: true`** — `toClickUpTimestamp` must keep refusing unparseable input (NaN → JSON `null` → ClickUp clears and answers 200). Not `.nullable()`: an accidental null would wipe data. `clearDueDate: true` with `dueDate` → refused, nothing written; `clearDueDate: false` is a no-op, so `dueDate` still applies. Lives once in `resolveDueDateUpdate` (`restWrites.ts`; the MCP tool builds its body inline).
- **Clears are verified** — trust an agreeing PUT echo; a disagreeing one buys a `getTask`. REST `dueDateCleared` is true/false/null(unconfirmed). `due_date: null` UNVERIFIED end-to-end (`priority: null` verified). `start_date` has the same gap, left alone.
- **Every date sends its `*_date_time` boolean (verified live)** — omitted = false = ClickUp keeps the workspace-LOCAL date at 04:00, so a late-UTC instant shifts a day. `inputCarriesTimeOfDay`: ISO with `HH:MM` → true, `YYYY-MM-DD` → false, Unix ms → true; `toClickUpDateValue` returns `{ ts, hasTime }`; flags independent; a clear sends none. Used by `createTask`, `updateTask`, `buildTaskUpdateBody`, `updateList`, `performUpdateList`; not `getTimeEntries` filters or native passthrough routes.
- **Known gap:** date-only = UTC midnight, so negative-offset workspaces get the previous local day (no workspace TZ here).

### Custom fields

- **Field DEFINITIONS can't be created/edited (API ceiling)** — only reads (`GET /list|space|folder|team/{id}/field`) and per-task value set/remove. Never add a create-field tool; the ceiling is in the `getAccessibleCustomFields`/`removeCustomFieldValue` descriptions. Re-check: `curl -s https://developer.clickup.com/llms.txt | grep -i field` (raw). Values verified live: `drop_down`, `number`, `labels`, `url`.
- **`setCustomFieldValue.value` is a typed union, not `z.any()`** — `z.any()` emits `{}`, so clients stringified arrays (`FIELD_144`). `customFieldValue.ts` revives them for `labels`, `users`, `tasks`, `list_relationship` (`attachment` unverified, excluded).
- **Revival is type-dependent** — `["a"]` is a valid `text` literal, so the definition is looked up (`getTask` → list → `getAccessibleCustomFields`) only when `needsFieldLookup`. Best-effort: on failure only JSON array/object strings are revived (`"12"` stays a string), noted in the response.
- **Unknown label/drop-down options are refused before writing**, listing valid ones.
- **Drop-down forms** — UUID passes through; number/numeric string = orderindex (verified); only a name resolves to UUID. A numeric string is never a name (options `1..10` have orderindex `0..9`) — collisions reported with the UUID; nonexistent orderindex refused.
- **`users`/relationship `{add, rem}` objects pass through untouched** — never array-wrap; other objects refused.
- **No post-write re-read** — 200 empty body, and type-scoped fields are absent from task payloads.
- **Task payloads omit fields not applicable to the task TYPE (verified live)** — `applied_objects[].object_id` = task-type IDs. Omitted ≠ empty; `searchTasks` `custom_fields` filters still match. `getAccessibleCustomFields` renders `Applies to task types:` (`all` if absent) plus a note; `getTask`'s description warns too.

### REST plane

- **Two write-body contracts on purpose** — legacy routes take ClickUp-NATIVE snake_case (`due_date`, `custom_item_id`, `comment_text`, `tid`, `parent`) verbatim, as published in `public/openapi-clickup.json`; validating them with tool schemas would 400 every generated client. CamelCase lives on separate action paths (`POST /tasks/{id}/update`, `/lists/{id}/update`, `/tasks/{id}/delete`) validated by `restWrites.ts`. One path = one body shape.
- **Anti-drift = shared field objects** (`taskUpdateFields`, … in `restWrites.ts`) spread by both surfaces; REST adds `.refine()` (empty body = silent no-op). `src/__tests__/restWriteSchemaSharing.test.ts` guards re-inlined fields and lost `.describe()`. Routes register from a table + one generic handler.
- **The permanent dashboard API key can delete** — `DELETE /tasks/{id}`, `/lists/{id}`, `/tasks/{id}/fields/{fieldId}`. No filesystem-path params, ever.
- **`subscribeToTaskEvents` is `POST /workspaces/{id}/subscription`** (owner request for full coverage of non-destructive writes), so the API key can create ClickUp webhooks. `performSubscribeToTaskEvents` (`restWrites.ts`) serves both surfaces and strips `sharedSecret` from what it returns — the secret never leaves the process. 201 created / 200 existing; no `BASE_URL` → `ServiceNotConfiguredError` 503. `unsubscribeFromTaskEvents` stays MCP-only (destructive).
- **`POST /api/v1/clickup/spaces/{spaceId}` takes the WORKSPACE id** — published misnomer, kept.
- **Upstream status sits on a SYMBOL (`CLICKUP_STATUS`)** — `sendUpstreamError` can't see it, so 404 → 500 (or 400 via `UserError`). New routes copy it to `.code`; the ~24 older GETs still don't — known defect, fix all at once in a shared helper.
- **Unset `IMAGE_PUBLIC_BASE_URL` → `ServiceNotConfiguredError` → 503.**

## Source Files

| File | Contains |
|------|----------|
| `src/clickup/accessRules.ts` | Access rules: resolution and cache, the per-call guard (`ClickUpRules`), `CLICKUP_TOOL_ACCESS` |
| `src/clickup/restRules.ts` | REST gate `clickUpRestRulesGate` and the route classification `CLICKUP_REST_RULES` |
| `src/clickup/restWrites.ts` | Each write's camelCase fields (`taskUpdateFields`, …) + op, shared by `server.ts` and `webServer.ts`; documents the native-vs-camelCase split |
| `src/clickup/attachments.ts` | Attachment URL guard + token-carrying open (redirects, login-page refusal, status mapping), shared by the download route and `getAttachmentInfo` |
| `src/clickup/docImageIngest.ts` | The one Doc image-ingest path (base64, guarded fetch, store, already-hosted check), shared by MCP and REST |

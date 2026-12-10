# Outline — notes for Claude

## Rules and limitations

- **No `documents.unarchive` endpoint** — `unarchiveDocument` and `restoreDocument` both POST `/api/documents.restore` (verified live); a test pins both, so don't "fix" the asymmetry.
- **REST routes must not use `withOutlineClient`** — `mapOutlineError` strips the status, so a 404 becomes 500. Call `maybeRefreshOutlineToken` then `getOutlineClient` (refresh mutates the session) and let `sendUpstreamError` read `.status`.
- **Refresh is mandatory and single-flight** — Outline rotates the refresh token on every use.
- **`deleteDocument`/`deleteCollection`/`deleteComment` have no REST route on purpose** — collection delete destroys every document, no undo. `archiveCollection` does have one: it is undone by `restoreCollection` and deletes nothing.
- **Write tools call the `perform*` ops in `restOps.ts`; never map fields to Outline's body in `server.ts`** — a second copy is how a new field reaches one surface and not the other.
- **Passage edits (`findText`) are guarded** — Outline before `editMode` ignores it and replaces the WHOLE body with the passage. `performUpdateDocument` reads first (400 if the passage is absent, nothing written). Loss is detected by what should survive — the words just before and after the passage — never by comparing with the replacement, which Outline echoes re-serialised. On loss it writes the original markdown back and fails with 502 (`sendOutlineError` passes 502/413 through); no text to check → re-read, else `passageEditVerified: null`.
- **Newer endpoints may 404 on older self-hosted Outline** — templates, `editMode`, comment anchors, `collections.archive`. Descriptions say "needs a recent Outline"; fields that come back missing are named (`notReflected`, anchor not echoed) rather than reported done.
- **Attachment bytes: bearer only to Outline itself** — a relative `uploadUrl` is local storage (`/api/files.create`, takes our bearer); an absolute one is presigned storage and gets no bearer, must be https, and every address its hostname resolves to must be public — checked inside the connection's own DNS lookup (`pinnedHttpsRequest`, `src/util/pinnedHttps.ts`), so rebinding between check and connect is closed; redirects are not followed. Every upload failure is 502 (413 for size), never the REST plane's 500. Self-hosted Outline with private storage (MinIO) cannot take uploads through us.
- **Revision diffs are computed here** (`diffLines`, LCS over lines, summarised past 4M cells, 400 lines printed). Outline has no diff endpoint, and listed revisions carry no body.
- **Verification:** the new endpoints follow `outline/openapi` spec3.yml; none was exercised live. Check `editMode: 'patch'` and the attachment upload modes first.

## Access rules

Fields in `accessRulesSpec.ts` (`allowedCollections`, `readOnly`), stored under `providerTokens.accessRules`, enforced in `accessRules.ts`.

- **Enforced in the client, not per tool** — `ruleOutlineClient` wraps `OutlineClient` in a Proxy; tools get it from `withRuledOutlineClient(tool, …)`, REST routes from `outlineRestClient(req, res, tool?)`, so both surfaces bind the same way. A client method the wrapper does not list fails closed while rules are set, and `src/__tests__/outline/accessRules.test.ts` fails on an OutlineClient method, registered tool or REST catalog entry with no decision (`OUTLINE_TOOL_ACCESS`). A new tool must call `withRuledOutlineClient`, never `withOutlineClient` (a test greps for it).
- **Fails closed** — unreadable rules (403 `rules-unavailable`), an allowlist entry that matches no collection (refused, naming it), a record whose collection cannot be determined, or an unknown client method all refuse.
- **Matching** — an entry matches a collection's name, URL id or id, case-insensitively, resolved through `collections.list` (all pages, then archived ones on a miss), cached 5 min per connection and re-read once when a cached list misses. A document is in scope when its `collectionId` is; a comment, revision or template follows its document/collection; attachments follow the document that links them.
- **What is refused while an allowlist is set** — drafts with no collection, workspace-wide templates (also hidden from `listTemplates`), `createCollection`, `exportAllCollections`, an attachment upload without `documentId`, and `getAttachmentUrl` without `documentId` (Outline has no attachments.info, so an attachment id alone cannot be placed; the id must appear in that document's markdown). A move checks the document and its destination.
- **Listings are filtered after the fact** and say so: MCP output appends the hidden count (never "No documents found" when everything was hidden), REST JSON carries `hiddenByRules` (absent when no allowlist). Search narrows to the collection when exactly one is allowed. Pagination offsets stay Outline's.
- **`readOnly`** refuses every `write` tool and REST write before the token refresh; exports are reads (they change no content). `listUsers`/`getUser` are not collection-scoped.
- **Cannot cover**: content a visible document quotes or links from another collection; archived collections resolve only on an Outline whose `collections.list` takes `statusFilter`.
- **Verification**: UNVERIFIED against a live Outline (fake client, stubbed fetch and REST tests only). Check first that `comments.info` returns `documentId`, `revisions.info` returns `documentId`, and `documents.info` answers for a trashed document (restore checks it first).

## Source Files

| File | Contains |
|------|----------|
| `src/outline/server.ts` | Tool definitions (`OUTLINE_BASE_URL`, defaults to dev wiki) |
| `src/outline/apiHelpers.ts` | `OutlineClient` — Bearer-token API client |
| `src/outline/accessRules.ts` | `ruleOutlineClient`, `withRuledOutlineClient`, `OUTLINE_TOOL_ACCESS`, collection resolution cache, hidden-count helpers |
| `src/outline/restOps.ts` | Each write's camelCase fields (`createDocumentFields`, …) + op, shared by `server.ts` and `webServer.ts`; passage-edit guard, attachment upload, HTML import, revision compare |

# Google Drive — notes for Claude

## Rules and limitations

### Search, change feed, upload (`filesOps.ts`; NOT exercised live)
- **Never send `orderBy` with a `fullText` term** — Drive answers 403. `searchDriveFiles` sorts only name-only and query-less listings and reports `sortedBy`.
- **Report `nextPageToken` and `incompleteSearch`** — a full page with no token shown reads as the whole folder (`listFolderContents` used to drop it).
- **The change feed starts empty** — a first call (no token) only returns `startPageToken`; changes are recorded from then on. `nextPageToken` = more now, `newStartPageToken` = poll later.
- **Check `about.importFormats` before converting** — Drive silently stores an unconvertible upload as the original type; `converted` reports what Drive stored.
- **REST answers Drive's own 400 (bad pageToken, malformed modifiedAfter) and local refusals with 400** (`driveRestErrorResponse`); `includeTrashed` must be true/false/1/0, not silently false.
- **Invalid base64 is refused** — `Buffer.from` would skip bad characters and upload a different file.
- **Upload caps:** 20 MB decoded on MCP; REST is bounded by the 5 MB body limit (`/api/v1/drive/files` is in `REST_LARGE_BODY_PREFIXES`, a prefix mount that also covers `/files/:id/copy`).
- **Larger files go through `createDriveUploadSession`** — a resumable session opened with the client's own `OAuth2Client.request` (no token copied out); the caller PUTs the bytes straight to Google. The returned URL alone authorizes that one upload for about a week: return it, never log it. UNVERIFIED live: the Location header and the `X-Upload-Content-Length` check.

### REST plane writes (`restRoutes.ts`; NOT exercised live)
- **Sign-off on record for two writes:** `POST /files/:id/trash` and `POST /files/:id/permissions` (share, including `type: anyone`) are callable with the permanent dashboard API key — the user approved both.
- **The trash route never deletes permanently** — `skipTrash: true` is a 400 (`trashFileRestSchema`), not dropped. The legacy uncatalogued `DELETE /files/:id?permanent=true` still deletes outright; it predates the catalog and is kept for ChatGPT compat.
- **`moveFile` copies unless `removeFromAllParents` is true** — Drive allows one parent per item, so "keep the old parents" can only be a copy. REST answers 201 `action: copied` for that, 200 `moved` otherwise.
- **`/folders` and `/files/:id/copy` keep their legacy 200 and response keys** — they were ChatGPT Custom Actions routes before the catalog.
- **`createFromTemplate` takes Google Docs only, checked before copying** (anything else would be copied whole), and **puts the copy in My Drive root without `parentFolderId`** — unset, Drive puts it beside the template, with that folder's sharing.
- **`createDocument` is `POST /api/v1/drive/documents`** (owner request for full coverage of non-destructive writes); 201 even when the text insert fails, with `initialContentWritten` three-valued (`null` = no text sent). `/api/v1/drive/documents` is in `REST_LARGE_BODY_PREFIXES` for `initialContent`.
- **`createFromTemplate` answers 201 even when the replacements fail** — the copy exists either way; `replacements` reports `applied` and `occurrencesChanged` per placeholder (0 = not in the template).

### Access rules (`accessRules.ts`, wiring in `fileRules.ts`; UNVERIFIED against the live API)
- **Every tool is in `DRIVE_TOOL_ACCESS` (read / write / exempt + a guard); `enforceRulesOnServer` wraps `addTool`, so an unclassified tool throws at registration** — a tool added later cannot skip the rules. The guard runs before the tool's own code, so a refused call reaches nothing upstream. REST handlers call `enforceDriveRest(session, '<mcpToolName>', args)` with the same table; `src/__tests__/google-drive/restRulesCoverage.test.ts` fails a `/api/v1/drive|sheets|slides` handler without a check or without `sendAccessDenied`.
- **Folder semantics are `src/accessRules/driveScope.ts`**: allowed folders / shared drives at any depth, blocked folders win, a file whose parent chain is cut, or that Drive will not show at all, fails an allowlist closed. A rate limit (429, or 403 `userRateLimitExceeded` and similar) is not "cannot see": it fails the call and is never cached, since reading it as one let files through during bursts. Listings check a few files at a time and reuse the `parents` they already fetched. Rules are re-read on every call (fail closed when the store cannot be read).
- **A file named by ID is checked before the call; a write also needs its target in scope**: `moveFile` checks the file and `newParentId`; `copyFile` the source and the target (`parentFolderId`, else the original's first parent); create/upload/`createFromTemplate` need `parentFolderId` inside an allowed folder while an allowlist is set (no parent = My Drive root = refused).
- **`downloadDriveFile` is a write for Workspace files** — the MCP tool saves the export as a new Drive file, so read-only refuses it and `folderId` must be in scope. The REST download streams and saves nothing, so it checks only the file.
- **Listings are filtered and say so**: search, folder contents, change feed (MCP: one `hiddenByRulesNote` line; REST: `hiddenByRules: n`). `listFolderContents` refuses an out-of-scope folder outright. A change with no file (removal, shared-drive change) is hidden under an allowlist, kept under a blocklist alone. **Shared drives**: with any allowlist only `allowedSharedDrives` are listed (allowed folders alone list none); blocked folders never hide a drive.
- **Limits:** a filtered page holds fewer than `maxResults` (the next page token still works); each listed file costs a parents walk (cached 60 s per connection). Rules bind this connection only — the same Google account through the Docs, Sheets or Slides connector follows that connection's rules. The legacy `DELETE /api/v1/drive/files/:id` is gated like `deleteFile`.

## Source Files

| File | Contains |
|------|----------|
| `src/google-drive/server.ts` | Tool definitions |
| `src/google-drive/toolHandlers.ts` | Handlers for the original tools, shared-drive params, query escaping |
| `src/google-drive/filesOps.ts` | Schemas + ops shared by tools and REST: search, change feed, upload |
| `src/google-drive/schemas.ts` | Schemas of the other write tools, shared with REST |
| `src/google-drive/restRoutes.ts` | `DRIVE_WRITE_ROUTES`: the REST writes as descriptors over the `perform*` ops in `toolHandlers.ts` |
| `src/google-drive/accessRules.ts` | `DRIVE_TOOL_ACCESS`, listing filters, `enforceDriveRest` |
| `src/google-drive/fileRules.ts` | Rules wiring shared with Sheets and Slides: `enforceRulesOnServer`, `enforceRest`, `strictFolderVerdict` |

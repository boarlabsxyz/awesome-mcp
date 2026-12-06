# Google Slides — notes for Claude

## Rules and limitations

### Access rules (`accessRules.ts`; UNVERIFIED against the live API)
- **Every tool is in `SLIDES_TOOL_ACCESS`; the server wraps `addTool` (`enforceRulesOnServer`, `src/google-drive/fileRules.ts`), so an unclassified tool throws at registration.** REST handlers call `enforceSlidesRest(session, '<mcpToolName>', args)`; the write routes use `route.tool`.
- **In scope = inside an `allowedFolders` folder at any depth** (`src/accessRules/driveScope.ts`); none set = everything. Read-only refuses `createPresentation` and `batchUpdatePresentation` before any Google call.
- **A presentation Drive cannot see is refused under a folder allowlist** (`strictFolderVerdict`): the Slides API can open a file the Drive API refuses, so the folder walk alone would let it through.
- **`createPresentation` is refused while allowed folders are set** — it has no folder parameter and Google creates it in My Drive root, outside every allowed folder. The message says to create it in Drive inside an allowed folder instead.
- **Limits:** no listing tool exists, so nothing is filtered; every addressed presentation costs a Drive `files.get` plus a parents walk (cached 60 s).

## Source Files

| File | Contains |
|------|----------|
| `src/google-slides/server.ts` | Tool definitions |
| `src/google-slides/toolHandlers.ts` | Handlers and `perform*` ops |
| `src/google-slides/schemas.ts` | Write schemas shared with REST |
| `src/google-slides/restRoutes.ts` | `SLIDES_WRITE_ROUTES` |
| `src/google-slides/accessRules.ts` | `SLIDES_TOOL_ACCESS`, presentation scope, `enforceSlidesRest` |

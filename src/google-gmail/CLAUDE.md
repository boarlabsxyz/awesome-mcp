# Gmail — notes for Claude

## Rules and limitations

### Sending
- **`to`, `subject`, `cc` and `bcc` refuse line breaks in `schemas.ts`** — `createRawEmail` writes them into raw headers, so a CRLF in a piped-in subject could add a hidden `Bcc`.

### Labels
- **`updateLabel` uses `labels.patch`, not `labels.update`** — update is a full replacement and the tool's fields are all optional. Not exercised against live Gmail.

### Trash
- **`deleteEmail` and `batchDeleteEmails` move to Trash; nothing here deletes a message permanently.**
- **`performBatchTrashEmails` reports `trashed`, `failed` and `notAttempted`** — Gmail has no batch trash, so a failure part way leaves some gone. It stops after a batch that fails outright, because the rest would too.

### Reply drafts and filters (NOT exercised live)
- **`draftEmail` `replyToMessageId` reads the parent's `Message-ID`/`References`** and sets `threadId`, `In-Reply-To`, `References` (parent refs + its id) and a non-doubled `Re:` subject; `to` defaults to `Reply-To` then `From`. `threaded` is read from the stored draft. Copied headers have CR/LF stripped.
- **Filters need `gmail.settings.basic`** — added to the catalog seed; connections made before it get a 403 rewritten to "Reconnect Gmail" (`isMissingFilterScope`). The scope must also be on the Google Cloud OAuth consent screen, or consent fails for everyone.
- **No forwarding action** — it needs `gmail.settings.sharing`, which is not requested.
- **`deleteFilter` is MCP-only** (destructive, no REST sign-off) and is the only undo for `createFilter`, which can archive or mark read; the REST catalog note says so.
- **A reply to a message you sent (`SENT` label) goes to its `To`**, not to yourself. Every copied header value is flattened to one line in `replyContext`, and `createRawEmail` flattens `To`/`Subject` too.
- **`hasAttachment: false` is not a criterion** (Gmail has no "without"); a label both added and removed is refused.
- **A filter needs a criterion and an action, refused before any call** (`buildFilter`); Gmail would 400 without naming which.

### REST plane
- **Every write has a REST sibling, with explicit sign-off for the three destructive ones** — the permanent dashboard API key can send mail, trash messages and delete labels.
- **`/messages/send` and `/drafts` keep their old 200 and response keys** — ChatGPT Custom Actions compat routes, now validated with the tool's schema.
- **The PATCH and DELETE on `/messages/{messageId}` stay untouched and uncatalogued** — the catalog takes only GET and POST, so `/modify` and `/trash` are the POST siblings.
- **`batch-modify` reports `confirmed: null`** — Gmail answers 204 with no per-message result, and re-reading up to 1000 messages is not worth it.
- **Search (`GET /messages`) takes `?q`, with `?query` as an alias, and refuses any other parameter with a 400 naming the accepted ones** (`src/google-gmail/restSearch.ts`) — it used to read only `?query`, so the documented `?q` returned recent mail unfiltered with a 200, and an ignored filter on a mail search looks like a real answer.
- **400, 409 and 429 keep their status** (`gmailPassthroughStatus`) — `sendUpstreamError` would turn them into 500.

### Access rules (`accessRules.ts`; UNVERIFIED against live Gmail)
- **Every tool and REST route is classified in `GMAIL_TOOL_CLASS` / `GMAIL_REST_CLASS`**, and `src/__tests__/google-gmail/accessRules.test.ts` fails on a registered tool or a `requireGmailApiKey` route missing from them — so a new one cannot skip the rules unnoticed.
- **Writes go through `guardGmailWrite` (MCP `forWrite`, the REST write loop, legacy PATCH/DELETE)**: `readOnly` first, before any Gmail call, so a read-only connection cannot send, draft, relabel, trash or change labels or filters.
- **A message is visible only when it carries an allowed label AND its From header names no hidden sender.** Labels resolve by name or ID, case-insensitively, against `users.labels.list` (cached 5 min per connection, refetched once on a miss); an entry matching no label refuses the call naming it, because guessing would widen or silently narrow the rule. Every address-shaped token in From counts (display name too), and `@domain` covers subdomains — hiding more is the safe side.
- **A message addressed by ID (read, attachment, modify, trash, batch, reply draft) is checked from a `format: 'metadata'` fetch of its labels and From before anything else** — no hidden body is fetched, and a batch with any hidden message changes nothing.
- **Searches post-filter each fetched result and say how many were hidden** (`hiddenByRules` on REST); Gmail's query cannot express the rule. Only a single allowed label is pushed upstream (`labelIds` is an AND), and the response says so (`searchedLabelIds` on REST), since mail outside it is then neither searched nor counted as hidden. A page can come back short; the next-page token still applies.
- **`listLabels` / `GET /labels` show only allowed labels**; `updateLabel`/`deleteLabel` on another label and `getOrCreateLabel` finding a hidden one are refused. `createLabel` and `sendEmail` stay allowed: neither reads mail.
- **`createFilter`/`deleteFilter` are refused while any label or sender rule is set** — a filter acts on incoming mail the rules hide (archive it unseen, or route it into an allowed label).
- **Not covered:** label message/unread counts include hidden senders' mail; the hidden count tells the caller that hidden mail matched its query; filters are listed whole (criteria may name a hidden sender); no thread tools exist, so there is no thread-level filtering to do. The REST plane falls back to a session without an instance id only when the account has no Gmail connection, which has no rules to apply. The admin release-notification route in `webServer.ts` sends through an admin's Gmail connection directly; it is a platform action, not this connector, and does not consult the rules.

## Source Files

| File | Contains |
|------|----------|
| `src/google-gmail/server.ts` | Tool definitions |
| `src/google-gmail/schemas.ts` | Zod schemas for the write tools, shared with the REST routes |
| `src/google-gmail/toolHandlers.ts` | `perform*` ops that throw Gmail's own errors, and the `handle*` tool bodies around them |
| `src/google-gmail/restRoutes.ts` | `GMAIL_WRITE_ROUTES` — the REST write table, one descriptor per endpoint |
| `src/google-gmail/restSearch.ts` | `GET /api/v1/gmail/messages` — the search route's query-string checks and Gmail call |
| `src/google-gmail/accessRules.ts` | Access-rule enforcement: tool/route classification, label resolution, message visibility, `guardGmailWrite` |
| `src/google-gmail/accessRulesSpec.ts` | The rule fields the dashboard shows and saves |

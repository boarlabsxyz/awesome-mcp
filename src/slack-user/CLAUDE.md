# Slack user server (slack-user) — notes for Claude

Shared Slack code (files, posting/editing, channel events, `SlackClient`): see `src/slack/CLAUDE.md`.

## Rules and limitations

### Access rule engine (`accessControl.ts`)
- **One rule engine for list and read** — `filterChannelList` wraps `classifyChannelList`, which calls the same `assertAccess` a read calls. Never reintroduce a separate copy of the rules in `listChannels`.
- **Only deliberate seam: unknown org ≠ denied** — a shared channel whose list payload names no org is `needsOrgBackfill`; `listChannels` resolves it with `conversations.info` for up to `CHANNEL_INFO_BACKFILL_MAX` (25), half the tier-3 minute budget since DM/group-DM member lookups share it. Channels past the cap are reported, never silently unchecked.
- **`assertAccess` checks orgs before channel patterns** — anything treating an org denial specially must call `assertNonOrgAccess` first (`passesNonOrgRules` in `server.ts`), or a channel the user's own patterns exclude leaks out on an org technicality.
- **Denials are typed** (`SlackAccessDenied` with `reason`/`orgIds`/`patterns`); don't parse the message text.
- **Org enforcement requires ALL the channel's orgs be allowed, not `some`** — `some` passes any channel that includes your own workspace.
- **Never read `shared_team_ids` directly** — Slack Connect partners are in `connected_team_ids` / `pending_connected_team_ids`. Use `channelTeamIds()` (`src/slack/apiHelpers.ts`): `includePending: true` for discovery, `false` for enforcement (an unaccepted invite must not deny).
- **`diagnoseChannelAccess` is the generic "why can't I see #x"** — never hardcode a channel-name exemption (spoofable by any workspace).

### Deliberately not rule-gated
- **`createChannel`, `openDm` (including group DMs), `getUserProfile`, `listUsers`** read no channel content; posting into the result still runs `enforceAccess`, DM member check included. `createList` creates a file nobody can see yet.

### `listChannels` output
- **Three buckets, counted separately in the summary**, on both the payload-org and backfill (`verifyBackfilledChannel`) paths: org-denied rows that pass `passesNonOrgRules` are listed with `⚠ Not readable: shared with <Org> (ID)` and topic/purpose withheld; channels past the backfill cap are `caution` (`⚠ Organisation unverified`, free text kept — nothing denied them); rows denied by the user's own patterns are hidden but counted (listing them would expose names they excluded).

### Org names (`teamNames.ts`)
- **`resolveTeamNames` cache is keyed by token and bypassed without one** — `team.info` success depends on the calling token; a bare team-ID key would serve one tenant's names to another.
- **Expect names to be missing** — `team.info` on a foreign org usually fails even with `team:read`. Always keep the raw `T0…` ID (`nameResolved: false` is expected): it is what the dashboard checkbox is labelled with.

### Search
- **`searchMessages`/`searchFiles` are slack-user only** — bot tokens get `not_allowed_token_type`; no stub on slack-bot. Need **`search:read` + reconnect** (the dashboard Reconnect button is `renderInstanceRow`'s `showReauthorize`, since `needsReconnect()` is false for non-Google providers). `callSearch` rewrites `missing_scope` keeping Slack's `needed`/`provided` (`formatScopeDetail`); `provided` tells "never reconnected" from "reconnected, still not granted".
- **Access is post-filtered and fails CLOSED** — `enforceAccess` takes one channel and the query DSL has no deny-list, so `buildChannelFilter` runs `fetchChannelMeta` + `assertAccess` + `assertDmMemberAccess` per distinct channel (memoised per call over the 5-min meta cache). The DM check is required or DM/group-DM results bypass rules a direct read enforces. A file shows if any channel it's shared into is allowed.
- **Page numbers are Slack's, not the filtered list's** — a page can be empty while more exist; the response says so and how many results the rules hid. `search.*` pages by `page`/`count`, not `cursor`.
- **No REST sibling** — the REST plane is gated on `slackBotToken` because access rules can't be applied there.

### Read state (`readState.ts`: `listUnreadConversations`, `getFirstUnreadMessage`, `markConversationRead`, `markUnreadFrom`)
- **One cursor per conversation, nothing per message** — `last_read` from an *uncached* `conversations.info` (never `fetchChannelMeta`, whose 5-min cache would serve a stale cursor); unread = ts after it, excluding the caller's own messages. Thread read state is not in Slack's public API, so every response — marks and empty results included — says threads are not covered.
- **A never-read cursor (`NEVER_READ`, zero) is sent as no `oldest`** (`historyAfter`) — `conversations.history` answers `invalid_ts_oldest` to it, which made every never-opened app/bot DM "could not be checked" (reported live 2026-11-30, 9 DMs). UNVERIFIED that the rejected value is exactly zero, so any `invalid_ts_oldest` is rethrown naming the cursor it was given.
- **The caller's own messages never count as unread**, so a self-DM always shows none, even after `markUnreadFrom`; the descriptions say so. A declined mark leads with the cursor's actual position, not the requested ts (which read as the position).
- **Marks move the user's real Slack cursor** (the badge in their apps). `markRead` never moves it backwards and `markUnreadFrom` never forwards, or a mark would silently flip unrelated messages; both re-read the cursor and confirm three-valued — a failed re-read after an accepted mark is `null`, never a thrown error (the write happened).
- **Marks on one `(token, channel)` run one at a time** (`serializeMark`), so each decides from the cursor the last one left; without it a stale read drags the cursor back and still confirms. Per process only — another replica or the user's Slack app can still interleave, which the re-read reports.
- **`markUnreadFrom` marks to `ts − 1µs`** (`microsToTs`/`tsToMicros`, BigInt — floats lose the last digit). UNVERIFIED live that `conversations.mark` accepts a ts that is not a message; the re-read reports it if Slack snaps or ignores it.
- **Scan cost is one `conversations.info` + one 15-message history probe per conversation**, so `listUnreadConversations` checks `limit` (≤50) per call and returns our own cursor (base64 `{c: users.conversations cursor, o: offset}`); a 429 stops the scan with a cursor at the conversation it hit. A probe of only own messages with more history is `unknown`, never "read".
- **Rules are judged on the same info payload** (`channelMetaFromInfo` + `passesAllRules`, search's fail-closed verdict incl. DM member checks); a denied conversation's history is never fetched and it is only counted. `passesAllRules` rethrows a rate limit so the scan stops at that conversation instead of skipping it as hidden (search's own catch still denies). The tool takes no `channelId`, so `tools.test.ts` checks the `allow:` wiring by source.
- **First unread is the minimum over everything scanned** (≤5×200 messages), because which end `conversations.history` starts from when given only `oldest` is UNVERIFIED; a capped scan says the result may not be the first. A 429 after the first page keeps what was collected and reports the scan partial; there is no resume cursor, since the answer is a minimum over the whole scan. The list tool's first message is only the probe's earliest, labelled as such when the count is a floor.
- **Writes need `SLACK_WRITES_ENABLED` and `channels:write`/`groups:write`** (channels) or `im:write`/`mpim:write` (DMs) — all already seeded, but connections made before v0.14.1 lack the first two and get `missing_scope` on channels until they reconnect.
- **Slack's 2025 limits for non-Marketplace apps (history: 1 call/min, 15 messages) would make the scan crawl** — UNVERIFIED whether they apply to this app's installs; check first if scans keep stopping on rate limits.

### Org discovery (`orgDiscovery.ts`, `discoverConnectedOrgs`)
- **An undiscovered org has no checkbox and can never be allowed**, so under-reporting is a silent access failure — every cap is reported via `orgDiscovery.truncated` + notes and shown as a warning.
- **Five sources, none sufficient alone:** `conversations.list` (public+private, `limit: 1000`, capped by `LIST_MAX_PAGES`); `users.conversations` public+private (member-scoped, reaches the user's shared channels when the workspace sweep runs out); `users.conversations` `im,mpim` (`conversations.list` never returns DMs); `users.list` (each user's `team_id`); `conversations.info` for shared channels with no team in the payload.
- **The `conversations.info` queue (100-call budget) is ranked by `infoPriority`** — member+external, member, external, rest — not discovery order. External = `is_ext_shared`/`is_pending_ext_shared`; `is_shared` alone can be Enterprise Grid internal sharing. Failed lookups (often 429) are counted and reported, not swallowed.
- **Saved orgs are always returned**, even if not rediscovered — the dashboard rebuilds `allowedOrgs` from rendered checkboxes, so a missing row would revoke it on Save (the client also merges unrendered saved orgs).
- **Manual add (`addOrgById`, `T…`/`E…`) is shape-validated only** — `team.info` on foreign orgs fails by design; it is saved and returned as a `saved` row.
- **Cached 5 min per `(instance, saved allowlist)`**; the dashboard must pass `tokenKey` (the Slack token, same as `getTokenKey`) or the name cache is bypassed and the `team.info` budget re-spent on every open.
- **`GET /api/instances/:id/access-rules` streams NDJSON** — `progress` lines from `onProgress`, then one `result` or `error`, because the sweep can outlast a user's patience. Refusals before the sweep (401/404/400) stay plain JSON; after that the 200 is sent, so a failure is an `error` line and a stream with neither final line was cut off (`readAccessRulesStream` reports it, never renders it as loaded). Save Rules stays disabled until `result`: until then `rulesState` is another instance's or empty, and saving it would overwrite this one's rules. A save still running when the modal reopens leaves the modal and button to the newer open (`rulesLoadAbort` identifies each open), or it would re-enable Save mid-load and abort that load.

## Source Files

| File | Contains |
|------|----------|
| `src/slack-user/server.ts` | User-OAuth tool definitions (`slack` slug, `xoxp-`); `enforceAccess` on every channel-scoped tool; `buildChannelFilter`, `passesNonOrgRules` |
| `src/slack-user/accessControl.ts` | `assertAccess`, `assertNonOrgAccess`, `classifyChannelList` |
| `src/slack-user/orgDiscovery.ts` | `discoverConnectedOrgs` — Access Rules org checkboxes |
| `src/slack-user/teamNames.ts` | `resolveTeamNames` — token-keyed org-name cache |
| `src/slack-user/readState.ts` | Read cursor: `scanUnread`, `findFirstUnread`, `markRead`, `markUnreadFrom`, ts arithmetic |

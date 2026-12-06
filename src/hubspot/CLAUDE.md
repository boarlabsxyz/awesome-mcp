# HubSpot — notes for Claude

REST-plane handlers for this service: see src/website/CLAUDE.md.

## Rules and limitations

### Auth & scopes
- **OAuth 2.0 is the only dashboard path** — `HUBSPOT_CLIENT_ID`/`HUBSPOT_CLIENT_SECRET` must be set on both the web and hubspot MCP services. Tokens expire ~30 min; refreshed at call time by `maybeRefreshHubSpotToken`. Paste-token (`connectToken.ts`, `/api/connect-token`) survives server-side as an escape hatch, without refresh.
- **New scopes need a reconnect** — the catalog seed (`mcpCatalogStore.ts`) updates on boot, but a token keeps its minted scopes and the connection still looks healthy. Deal tools and deal support in `getProperty`/`createProperty`/`updateProperty` need `crm.objects.deals.*` + `crm.schemas.deals.*`; `getCompanyActivity` email bodies need `sales-email-read`.
- **Missing-scope 403s name needed AND granted** — `parseHubSpotMissingScopes` reads `MISSING_SCOPES` from `context.requiredScopes` or the prose `requires any of [...]` (HubSpot sends one or the other); `withHubSpotClient` then calls `fetchHubSpotGrantedScopes` (`GET /oauth/v1/access-tokens/{token}`). If granted already includes it, don't tell the user to reconnect. Best-effort: lookup failure falls back to needed-only.
- **Do NOT add `crm.objects.{notes,tasks,calls,meetings}.*`** — they don't exist; an unknown scope breaks consent for every HubSpot connection. Engagement writes need only `crm.objects.contacts.read/write`.
- **Deal reads share one scope** — `getActiveDeals` and `getDeal` both need `crm.objects.deals.read`; if one works, a failing one is not a scope problem.

### Deals
- **Company → deals goes through `getCompanyDeals`** (associations v4 then `readDealsByIds`); `searchDeals` is by name (shared `opSearchObjects`). `getCompanyActivity` returns engagements only; `getActiveDeals` has no company filter.
- **Never truncate silently** — associations page 500 at a time up to `ASSOCIATION_MAX_PAGES` = 10 (5,000 IDs); batch reads chunk at 100. Hitting the bound returns `truncated`, rendered "of N+" (a floor).
- **`listPipelines`** returns pipelines with ordered stages; use it to map `dealstage` IDs to names.

### Engagements (`createNote`/`createTask`/`logCall`/`logMeeting`)
- **Create, then attach via the v4 default association** (`PUT /crm/v4/objects/{type}/{id}/associations/default/{toType}/{toId}`) — avoids direction-sensitive type IDs. Claim timeline attachment only after a 2xx; otherwise report an orphaned engagement.
- **`hs_timestamp` defaults to now** (the most common create failure). `deleteEngagement` archives (recycling bin) and uses the same contacts scopes.

### Read/write contract
- **Explicit `properties` reads flag keys HubSpot dropped** — `getCompany`/`getContact` and `formatObjectList` render unset ones as `(empty)` and add a ⚠ note for keys never returned.
- **`updateCompany`/`updateContact` re-read after PATCH** — the PATCH echo omits populated fields. Empty `{}` updates are rejected by Zod.
- **Dates** — `getCompanyActivity` outputs ISO-8601 (upstream epoch ms); `getTickets` filters `closedate`/`hs_lastmodifieddate` with epoch millis (search API 400s on ISO).
- **`searchData` is deliberately omitted** — the reference used a local FAISS index this repo doesn't have; `searchCompanies`/`searchContacts` cover CRM search.

### Tickets, pipelines, users (NOT exercised live)
- **"Open"/"closed" tickets come from pipeline stages** — each ticket stage has `metadata.ticketState`; `searchTickets` reads the ticket pipelines and filters `hs_pipeline_stage IN` those IDs. No stage in the wanted state → refused, never "no tickets".
- **Stage metadata is per object** — deal stages need `probability`, ticket stages `ticketState`; checked before calling. A new stage without `displayOrder` goes after the last one (HubSpot requires a position; 0 would put it first). Pipeline updates PATCH (PUT would drop stages); archive/replace/delete are not exposed. UNVERIFIED live: that a stage PATCH accepts a label without its metadata.
- **`updateEngagement` re-reads each changed property** → `confirmed` true / false / null (HubSpot normalises dates, so null is common there).
- **`logEmail` records, never sends.** Tickets are an engagement target (`engagementTargetParam`), not a property-tool object type.
- **Logged emails are deletable over MCP only** — `deleteEngagementRestSchema` keeps the REST delete to the four types it was signed off for.
- **`settings.users.read` / `settings.users.teams.read`** (listUsers/listTeams) are "available to all accounts" per HubSpot's scope list; they must also be added to the HubSpot app's scopes, and existing connections reconnect. Products were left out: their only scope (`e-commerce`) is deprecated.

### Access rules (`accessRules.ts`, `ruledClient.ts`; spec `accessRulesSpec.ts`)
All UNVERIFIED against a live portal: tested with a fake HubSpot only.
- **Enforced at the client seam, not per tool** — every tool (`withRuledHubSpotClient`) and every REST handler (`hubspotRestClient` → `openRuledHubSpotClient`) gets a `RuledHubSpotClient`, which overrides every `HubSpotClient` method, because several REST handlers call client methods directly and a rule one path skips is worse than none. A new client method must be overridden or listed in `RULED_CLIENT_PASSTHROUGH`; a new tool must be in `HUBSPOT_TOOL_ACCESS` (both guarded by `accessRules.tools.test.ts`, which also checks every REST catalog entry's tool).
- **Order** — rules loaded (unreadable store → 403 `rules-unavailable`), a write refused on read-only, THEN the token refresh and the first request. `AccessRuleDenied` passes through `runHubSpotCall` untouched (mapHubSpotError would call its 403 "reconnect"); REST answers it in `sendHubSpotError` via `sendAccessDenied`.
- **allowedObjects** — any method on another type refuses before HubSpot, including its property definitions and pipelines. A company timeline drops activities of other types (and unknown legacy types) and counts them; `getCompanyDeals` needs both companies and deals.
- **Owners + teams = one set of owner IDs**, resolved from `/crm/v3/owners` (owners carry their teams; owner entries match email, owner ID or user ID, team entries name or ID), cached 5 min per connection. Unowned records are outside it. **Needs `crm.objects.owners.read`, which the catalog seed does not request yet**: until it is added (catalog + HubSpot app + reconnect) an owner/team rule refuses every record call as `rules-unavailable`, naming the scope. Applies to activities too (v1 timeline details by `engagement.ownerId`), so creating one under an owner rule needs the `ownerId` parameter.
- **Pipelines** — one list over deals (`pipeline`) and tickets (`hs_pipeline`), by ID or label, resolved from both pipeline APIs and cached 5 min; a list naming only deal pipelines hides every ticket. A create without a pipeline is checked against HubSpot's default (`default` / `0`); a stage (`dealstage` / `hs_pipeline_stage`) must belong to an allowed pipeline. Creating pipelines is refused while the rule is set; renaming one allowed only by its label to an unlisted label is refused.
- **An entry that matches nothing refuses** (owner, team or pipeline), naming the entry — a typo must not quietly shrink or drop the rule.
- **By ID → refused (403 `hidden`), lists → filtered with a count.** A record addressed by ID is read once with only its owner/pipeline properties (a separate read when no `properties` were named, so HubSpot's default set is unchanged); the added gate properties stay in the output when `properties` were named. Searches are narrowed upstream (`hubspot_owner_id IN`, `pipeline IN`, added to every filter group) when it fits HubSpot's limits (6 per group, 18 total, ≤100 values), and always post-filtered. Responses carry `hiddenByRules` and `narrowedByRules`; text says so via `withRulesNote`, never a bare "No X found". A narrowed search cannot count what it excluded — the note says so.
- **Create dedupe is NOT narrowed** (`findExisting`): a hidden match refuses the create (403 `hidden`) instead of creating a duplicate, and shows nothing of the match.
- **Writes** — the target record must be visible; the owner/pipeline/stage a create or update sets must be allowed; an activity's attach target is checked before the activity is created (no orphan behind a refusal).
- **Not covered** — `listUsers`/`listTeams` (the account directory, needed to configure rules) are unaffected; the conversations inbox (`getRecentConversations`) is refused under any record rule because a thread carries no type/owner/pipeline to check, while a visible ticket's threads stay readable; `getCompanyActivity` and `getCompanyDeals` filter after the `limit`/100-detail cap, so fewer than `limit` may show (the hidden count says how many). `public/openapi-hubspot.json` does not list the new optional `ownerId` on the engagement creates.

### REST plane
- **Every tool has a REST sibling, with explicit sign-off for `deleteEngagement`** — the permanent dashboard API key can rewrite CRM records, delete engagements, and change the portal's property schema for everyone in it.
- **`restRoutes.ts` takes `server.ts` as an argument, by type only** — `server.ts` constructs an MCP server on import, so `webServer.ts` imports it per request. The original creates stay hand-written there; `createTask` joined the engagement table.
- **`POST /properties/{objectType}/{propertyName}` needs the COMPLETE `options` list** — HubSpot treats it as the whole set, so sending only the new option drops the others. UNVERIFIED against a live portal.
- **400, 409 and 429 keep their status** (`hubspotPassthroughStatus`) — `sendUpstreamError` would turn them into 500.
- **Search is `POST /{companies,contacts,deals}/search`** — a read over POST because filters are objects. Registered before the `POST /{label}/:id` updates, or `search` would be read as a record id. Bodies use `searchObjectFields(label)`, also the tools' parameters; the query-or-filter guard is `assertSearchCriteria` in execute, no longer a Zod refine.

## Source Files

| File | Contains |
|------|----------|
| `src/hubspot/server.ts` | Tool definitions (`HUBSPOT_BASE_URL`, default api.hubapi.com) |
| `src/hubspot/apiHelpers.ts` | `HubSpotClient` (CRM v3), scope-error parsing, OAuth refresh |
| `src/hubspot/restRoutes.ts` | `HUBSPOT_WRITE_ROUTES` — the REST write table, one descriptor per endpoint |
| `src/hubspot/accessRules.ts` | `HUBSPOT_TOOL_ACCESS` (read/write/exempt per tool), owner/pipeline resolution, record decisions, search narrowing, `withRulesNote` |
| `src/hubspot/ruledClient.ts` | `RuledHubSpotClient`, `openRuledHubSpotClient`, `withRuledHubSpotClient` — the client every tool and REST handler uses |
| `src/hubspot/accessRulesSpec.ts` | The rule fields the dashboard shows and saves |
| `src/hubspot/connectToken.ts` | `validateHubSpotToken` for the paste-token path |
| `src/hubspot/oauthCallback.ts` | `exchangeHubSpotOauthCode`, `refreshHubSpotToken` |

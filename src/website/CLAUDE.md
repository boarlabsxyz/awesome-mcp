# Web server, dashboard auth and the REST plane — notes for Claude

## Rules and limitations

### Sign-up & login

- **Sign-up is verify-first; `GET /auth/verify` must stay inert** — `POST /api/auth/register` creates nothing in `users`: it parks the bcrypt hash in `pendingRegistrationStore.ts` (Redis `pending_registration:<sha256(token)>`, 24h; memory fallback 10k, oldest-first) and mails a link. The GET only serves `public/verify.html`; its `POST /auth/verify` calls `createPasswordUser` and opens the session — a consuming GET lets mail scanners burn the link.
- **Token: SHA-256 only, single-use, one failure answer** — a Redis dump yields nothing usable (32 CSPRNG bytes, no work factor needed); deleted before the record is returned; unknown/used/expired all go to `/login?verify=invalid`. `/auth/verify` sets `Referrer-Policy: no-referrer` (token is in the query string).
- **No existence oracles** — register answers 202 `REGISTRATION_ACCEPTED` whether or not the address is taken (taken → owner gets a no-link notice mail) and hashes on both paths so bcrypt timing leaks nothing; login runs `verifyPassword` unconditionally (null hash → dummy hash of equal cost). The register log line is branch-independent and carries no address.
- **The sign-up domain refusal is decided by domain alone, before any lookup.** Register answers 403 `signup_domain_not_allowed` for an address outside the `signup` setting's domain list whether or not it has an account, so the answer is no existence oracle. `POST /auth/verify` checks again, because the setting may change while a link waits, and redirects to `/login?verify=domain` with the record consumed. The Google callback refuses in plain text, because the message carries the address Google returned.
- **Duplicate pending sign-ups** — first link redeemed wins; the other gets `?verify=exists` (`DuplicateEmailError` caught) and is not signed in.
- **Pending records die on our failures, not the user's** — undelivered link → deleted; non-duplicate redemption failure → restored (a DB outage must not spend a link); `DuplicateEmailError` keeps it consumed.
- **Mail: Resend over `fetch`** (`mailer.ts`, `authEmails.ts`; `RESEND_API_KEY` + `MAIL_FROM`) — dev without a key logs the body incl. link; prod throws `MailNotConfiguredError` → 503, nothing created. `isMailConfigured()` requires `MAIL_FROM` too in production (fallback is Resend's sandbox sender).
- **Passwords > 72 bytes are rejected, not truncated** — bcrypt (cost 12, `src/auth/password.ts`) silently ignores the rest.
- **Rate limit counts every attempt** — `src/website/loginRateLimit.ts`, per IP and per email, 8 / 15 min, Redis with per-process memory fallback. Failure-only counting lets a valid login reset it; the email bucket is load-bearing (`trust proxy: true` makes `req.ip` spoofable) and stops register mail-bombing.
- **Sessions are keyed by `userId`** — resolve via `resolveSessionUser` (userId, then googleId for old sessions), never `getUserByGoogleId` inline (401s for password accounts). `/connect/:mcpSlug` OAuth state carries `userId`; park-and-login targets `/login`. Use `regenerateApiKeyByUserId` only (the googleId variant was deleted).
- **Linking Google to a same-email password account keeps the password and `auth_method='password'`** — DB `ON CONFLICT (email)` path and file store; the dashboard renders `authMethod` verbatim.
- **`password_hash` stays out of `DB_USER_COLUMNS` and `UserProfile`** — so it can't leak.
- **`HIDE_GOOGLE_SIGNIN=true` hides the button, never `GET /auth/google`** — `sendSigninPage` strips the `<!-- google-signin:start/end -->` block from `public/login.html`/`dashboard.html` server-side (read-and-sent, not `sendFile`d). The route stays: Google-created accounts have no password. Presentation only (default: shown), reported as `googleSigninHidden` at `/api/config`; overlay focus falls back to `'.btn-google-login, .login-alt a'`. `public/index.html` copy ignores it.
- **Signed-in visitors never see sign-in / sign-up links** — `GET /login` redirects a live session to the parked destination or `/dashboard` (the landing page is another origin and links there blind). Public pages served by this app (`sendPublicPage`) wrap such links in `<!-- auth-cta:start/end -->` with the signed-in alternative in a `<template data-signed-in>`; `renderAuthCtas` picks one on the server, so a new page with the shared header needs the markers and a `sendPublicPage` route.
- **Gap: no password reset** — mail exists; needs a token store + two routes.

### Public pages and search (awesome-mcp.xyz)

- **awesome-mcp.xyz is the one indexable host.** It is a manual Vercel deploy (`landing/deploy.sh --prod`, project `awesome-mcp-landing`) of `public/index.html` plus `landing/`; its `vercel.json` proxies `/integrations`, `/updates`, `/privacy`, `/terms` and their assets from this app and redirects `/login` and `/dashboard` here, because search engines treat `app.` as a separate site. A new public page needs a rewrite there, a `landing/sitemap.xml` entry, a canonical naming `https://awesome-mcp.xyz/<path>` and the `og:` tags with `og:url` equal to it (`src/__tests__/publicPagesSeo.test.ts`); a new file the homepage loads from its own host needs a `cp` in `deploy.sh`; app-only pages carry `<meta name="robots" content="noindex">`, not a `robots.txt` Disallow, which would hide the tag. Nothing deploys the homepage on release, so redeploy it after a release that changes `public/index.html`.

- **Connector pages `/integrations/<slug>` are cut from `public/integrations.html`** by `integrationPages.ts`, so the comparison table stays the one source. A new connector section needs an `INTEGRATION_PAGE_SLUGS` entry, a linked heading (`<h2 id="<slug>-h"><a href="/integrations/<slug>">`), a `landing/sitemap.xml` entry and a `landing/llms.txt` line; `integrationPages.test.ts` and `publicPagesSeo.test.ts` fail on a missing one. The renderer builds the meta description as "<Name> MCP for Claude and ChatGPT." plus the first sentence of the section's `cs-only` paragraph, never cut (search results cut anything over 155 characters mid-sentence), so keep that sentence a plain claim short enough to fit, or the page gets a generic second sentence instead. Each page also carries a `SoftwareApplication` node, and `/integrations` an `ItemList` of the pages (`withIntegrationsItemList`).

- **The REST plane and its OpenAPI specs live on `app.awesome-mcp.xyz`.** awesome-mcp.xyz proxies only `/api/v1/catalogs` and the spec files, so every committed spec's `servers` names the app host (`scripts/buildRootOpenapi.mjs`'s default `BASE_URL` too); a spec naming the landing host sends agents to 404s. The app serves the specs through `openapiSpecs.ts`, which replaces that URL with the deployment's own `BASE_URL`, so a self-hosted instance never points clients, and their credentials, at the hosted app. Prod's website `BASE_URL` is `https://app.awesome-mcp.xyz` (verified via `/api/config`); the per-service MCP hosts' `BASE_URL` is UNVERIFIED, so check `servers` in a spec fetched from one after a deploy.

- **`landing/deploy.sh` adds each sitemap `<lastmod>`** from the last commit to the page's source file; keep `landing/sitemap.xml` itself date-free.

### "Ask a question" form (`POST /api/contact`, `contactForm.ts`)

- **Keeps nothing** — the question is mailed to `CONTACT_EMAIL` (Reply-To = the asker) and dropped; the route logs only "question sent", never the text, because the site promises visitors we don't keep their data. Production without `CONTACT_EMAIL` answers 503; development prints the question instead.
- **Own rate-limit buckets** (`contact:ip:*` 5, `contact:global` 200 per 15 min through `consumeLoginAttempt`) so a busy form never eats into sign-in attempts.
- **Honeypot `website` gets the same 202** as a real question, so a bot can't tell it was trapped.

### Connector flow (OAuth proxy)

- **Every rejection in the connect flow logs one line via `logConnectRejection`** (`connectFlowLog.ts`): `/oauth/register`, `/oauth/authorize`, `/oauth/callback` and the `/mcp` 401 on per-service hosts, each with the user agent — without it a client that "fails on Connect" cannot be told apart from one that never reached us. Never log tokens, query strings or instance ids (`pathForLog`, `redirectUriForLog`). A new rejection path in that flow gets a line too.

### REST plane (HubSpot + Redmine)

- **Refresh at call time** — `hubspotRestClient`/`redmineRestClient` run `maybeRefreshHubSpotToken`/`maybeRefreshRedmineToken` (single-flight; refresh tokens rotate) before `getXClient` (refresh mutates the session). Never `new XClient(token)`.
- **Don't route errors through `sendUpstreamError` alone** — HubSpot keeps the missing-scope 403 path (`parseHubSpotMissingScopes` → `fetchHubSpotGrantedScopes` → `formatHubSpotScopeError`, needed + granted). Redmine uses `mapRedmineError` (403 may mean REST API off; 422 carries `errors`; unreachable host has no status). **Never echo Redmine's 401 — map it to 502**; a 401 here means the caller's bearer.
- **Validate Redmine GET query params with the tools' schemas** — Redmine drops unknown filters and caps `limit` at 100 (fails open). `redmineCustomFieldFilters` (`src/util/queryParams.ts`) accepts only `cf_<digits>`; a repeated `cf_N` is a 400, not dropped (a missing filter returns more rows).
- **`GET /hubspot/tickets` clamps `maxRetries`/`retryDelay` to 3/2** — retries sleep `retryDelay * (2^maxRetries - 1)` s and would strand the socket; MCP stays unbounded.
- **Don't re-derive mappings in `webServer.ts`** — use `issueListQuery`/`projectListQuery`/`userListQuery`/`timeEntryListQuery`/`searchQuery`/`issueBody`/`timeEntryBody`/`wikiPageBody` from `src/redmine/ops.ts` and `fetchCompanyActivity`/`fetchCompanyDeals`+`renderCompanyDeals`/`fetchTickets`/`fetchRecentConversations`/`fetchTicketConversationThreads`/`performCreate{Company,Contact,Engagement}` from `src/hubspot/server.ts`.
- **Shapes** — Redmine lists `{ items, page }`, HubSpot raw JSON; `?format=text` on reads. `performCreateCompany`/`Contact` return `created` (201 vs 200: no-op on an existing match). `performCreateEngagement` returns the association outcome; `attempted && !attached` is an orphan, still 201.
- **MCP-only writes, on purpose** — on this plane's Redmine and HubSpot routes, only Redmine `deleteProject` (it cascades into subprojects and curl can't confirm). Every other write is exposed, the destructive ones with sign-off in the catalog notes.
- **Security: `createServiceAuth` accepts the permanent dashboard API key** — it can mutate HubSpot CRM records and the portal's property schema and, in Redmine, issues, projects, memberships, versions, time and wiki, including permanent deletes.
- **`POST /api/v1/redmine/issues/{issueId}` is an update** — catalog methods are `GET | POST` only.

### REST plane: which connection serves a call

- **A minted bearer carries the instance that minted it** (`RestTokenRecord.instanceId`), and `createServiceAuth` serves that connection — a slug lookup alone always picks the first, so a user with two Google accounts on Sheets got the wrong one. Order: `X-Instance-Id` request header (must be the caller's own connection with the exact `primarySlug`, else 404) → minted instance (exact slug) → first connection for the slug.
- **Never fall back silently when the choice is ambiguous** — a bearer minted on another service, for a user with several connections to this one, is a 409 listing `instances`; with one connection it falls through. The dashboard key and JWTs keep "first connection" so existing scripts don't break. Every response sets `X-Instance-Id` to the serving connection. Pinned by `src/__tests__/restRoutes.multiInstance.test.ts`; UNVERIFIED on a live multi-account Sheets user.
- **Exact slug match, not the `fallbackSubstring`** — `'slack'` matches `slack-bot` and `'peopleforce'` matches `peopleforce-v4`, which would let the wrong provider's connection answer.

### Body parsing

- **Every factory calling `registerRestApiRoutes` must call `registerRestBodyParsers` + `registerRestBodyParseErrorHandler` first** — else `req.body` is undefined and POSTs 400 with misleading "Required" errors while GETs work.
- **Large-body parser before the global `express.json()`** — `REST_LARGE_BODY_PREFIXES` get `express.json({ limit: REST_LARGE_BODY_LIMIT })`; later parsers skip once `req._body` is set, so a per-route one never runs (the 100 kb global already 413'd).
- **The `/api/v1` JSON error handler goes after the parsers, before the routes** — `entity.too.large`/`entity.parse.failed` become JSON, not Express HTML.
- **`createMcpOnlyApp` (`MCP_MODE=mcp`, per-service subdomains) mounts parsers on `/api/v1` only** — a global `express.json()` would consume `/mcp` and `/sse` streams before `http-proxy-middleware` forwards them. Pinned by `src/__tests__/restRoutes.mcpOnlyApp.test.ts` (the parser assertion; a 401 proves nothing).

# Awesome MCP

Multi-service FastMCP hosting platform: one MCP server per provider under `src/<provider>/server.ts` — Google Docs, Sheets, Calendar, Drive, Gmail and Slides, ClickUp, Slack (bot + user), Outline, PeopleForce (v2/v3 and v4), HubSpot, Redmine, Browserbase, GitHub, Pinecone and Supabase, first-party Storage (schema-enforced collections in our own Postgres) and Sandbox (Python/JavaScript on our own Deno + Pyodide runner service) MCPs, plus an Admin MCP over the usage analytics — those three admins only (`ADMIN_ONLY_MCPS`, `src/auth/admin.ts`) — and a curl-able REST data plane under `/api/v1/*`.

## Tool Inventory

Do not keep tool counts here; they drift. The generated lists are the source of truth:

- `docs/MCP_TOOLS.md` — every MCP tool, grouped by service (`scripts/buildMcpToolsDoc.mjs`)
- `docs/REST_ENDPOINTS.md` — every REST endpoint, generated from `src/restCatalog.ts`

## Per-service notes

Service-specific rules and limitations live next to the code, in nested `CLAUDE.md` files that load only when you work in that directory:

- `src/admin-mcp/CLAUDE.md` — Admin MCP: the usage analytics as tools, and why the admin email check is the only gate
- `src/browserbase/CLAUDE.md` — Browserbase
- `src/clickup/CLAUDE.md` — ClickUp
- `src/github/CLAUDE.md` — GitHub
- `src/google-calendar/CLAUDE.md` — Google Calendar
- `src/google-docs/CLAUDE.md` — Google Docs, including its parameter patterns and the tools that throw (`NOT_IMPLEMENTED`)
- `src/google-drive/CLAUDE.md` — Google Drive: search, change feed, upload
- `src/google-gmail/CLAUDE.md` — Gmail
- `src/google-sheets/CLAUDE.md` — Google Sheets
- `src/google-slides/CLAUDE.md` — Google Slides
- `src/hubspot/CLAUDE.md` — HubSpot
- `src/outline/CLAUDE.md` — Outline
- `src/peopleforce/CLAUDE.md` — PeopleForce (v2/v3) and the snapshot collector
- `src/peopleforce-v4/CLAUDE.md` — PeopleForce v4
- `src/pinecone/CLAUDE.md` — Pinecone
- `src/redmine/CLAUDE.md` — Redmine
- `src/slack/CLAUDE.md` — Slack shared code and the `slack-bot` server
- `src/slack-user/CLAUDE.md` — Slack user server and its access rules
- `src/sandbox/CLAUDE.md` — Sandbox MCP and its runner service: Pyodide under Deno (why never Node), per-run REST bearer, egress allowlist, quotas that fail closed
- `src/storage/CLAUDE.md` — Storage MCP: per-user schema-enforced collections, migrations, quotas
- `src/supabase/CLAUDE.md` — Supabase (hosted-MCP proxy, modern protocol)
- `src/usage/CLAUDE.md` — usage analytics (`tool_call_events`): what is recorded, what never is
- `src/website/CLAUDE.md` — dashboard sign-up/login, REST-plane handlers, body parsing

**Where new notes go:** a rule about one provider goes in that provider's `CLAUDE.md`; this file holds only what applies across services. Write the rule plus the one-clause reason it exists. The investigation story belongs in the commit message or PR; detailed reasoning belongs in a code comment next to the guard it protects. Verification status ("verified live", "UNVERIFIED", what to check first on a live run) stays in the note — it tells the next reader which assumption to suspect first.

## Cross-cutting rules

- **Never report a silent no-op as success.** Several upstreams answer 200 to a write they ignored. Where the response cannot prove the write happened, re-read, or report confirmation as three-valued (`true` / `false` / `null` = unconfirmed) rather than echoing the request.
- **A capped or partial result must say so** — scan extent, floor vs total, the next cursor. A bare "No X found" after a truncated scan reads as "X does not exist".
- **Refuse bad argument combinations in `execute`, not in Zod.** A Zod rejection surfaces as FastMCP's generic `InvalidParams`, which explains nothing; a `.refine()` also yields a `ZodEffects` with no `.shape`, which breaks the tests that walk tool schemas.
- **REST writes validate with the MCP tool's own exported Zod schema** (`safeParse` → 400 with `flatten()`), never hand-rolled `if (!field)` checks. Path params override same-named body keys. Where two surfaces compose fields differently, share a field object instead (guarded by `src/__tests__/restWriteSchemaSharing.test.ts`).
- **Every new MCP tool on a REST-plane server needs a REST decision**: a `src/restCatalog.ts` entry (live or planned), or a line in `MCP_ONLY` in `src/__tests__/mcpToolsRestCoverage.test.ts` with its reason. Read tools should get the endpoint; a write gets one only when the catalog header's bar is met. The test fails on a tool with neither, because nothing else made the decision happen.
- **The permanent dashboard API key can call every REST write.** `createServiceAuth` accepts it alongside the 5-minute `mintRestBearerForCurl` bearer, and a curl has no confirmation step. Destructive endpoints ship only with explicit sign-off recorded in the catalog `notes` (`src/restCatalog.ts`). The catalog method union is `GET | POST`, so updates and deletes are POSTs to action paths.
- **`sendUpstreamError` (`src/website/restUpstreamError.ts`) maps only 404 and 403**, reading the status from `err.code`, `err.response.status` or `err.status`; everything else becomes a 500. A handler whose upstream signals a caller error (400, 422, 429) or keeps its status elsewhere must map it itself. Never echo an upstream 401 on the REST plane — there it would mean the caller's bearer is bad.
- **Every MCP server is constructed as `instrumentServer(new FastMCP(...), '<catalog slug>')`** so usage analytics see its calls; a bare `new FastMCP` works but never shows up, and `src/__tests__/usage/instrumentRegistration.test.ts` fails it. Analytics record tool names and allowlisted arguments, never prompts — details in `src/usage/CLAUDE.md`.
- **Every app factory that calls `registerRestApiRoutes` must call `registerRestBodyParsers` first**, or `req.body` is `undefined` and POSTs fail with misleading "Required" errors. Details in `src/website/CLAUDE.md`.
- **`src/google-docs/server.ts` is the application entry point.** It imports `createWebApp`, so `webServer.ts` must never import it; shared schemas and ops go in separate modules (the `writeSchemas.ts` / `writeOps.ts` pattern). It boots unless `NODE_TEST_CONTEXT` is set.
- **Only the proxy's own auth middleware may set `x-mcp-user-id` / `-email` / `-sub`.** FastMCP's `authenticateRequest` trusts them from loopback, and every proxied request reaches it from loopback, so a client-supplied one forwarded untouched signs the caller in as any user id on any MCP. `resourceServerMiddleware` strips them first thing (`stripTrustedIdentityHeaders`) because its dual-mode API-key paths call `next()` without identifying anyone; `mcpOnlyMiddleware` strips them too and answers any non-401 rejection (403, 503) instead of proxying an unidentified request. `src/__tests__/mcpIdentityHeaders.test.ts` puts an echo server behind the real proxy to check what arrives.
- **An Auth0 identity links to an existing account only by a VERIFIED email** (`mapJwtToUser`, `src/auth/userMapping.ts`). An unverified address is refused with 403 `email_not_verified` when an account already uses it, and is never stored as a new account's email — otherwise anyone able to register an address at the identity provider could sign in as its owner, admins included (`ADMIN_EMAILS` is matched by email). `email_verified` is read from the JWT claim and from `/userinfo`; if the tenant's Action adds `email` to access tokens it must add `email_verified` too, or an existing account's first JWT sign-in is refused (already-linked accounts are unaffected).
- **Google sign-in links or creates an account only by a VERIFIED email** (`decideGoogleSignIn`, `src/auth/googleSignIn.ts`), for the same reason as the Auth0 rule above: `createOrUpdateUser` links by email. A linked Google id that brings a changed email needs Google's verification too, because the account's email is rewritten to it.
- **Behaviour an admin changes at runtime is an instance setting** (`src/instanceSettings.ts`), never an env var. Precedence: a row an admin saved (`instance_settings`, or `instance-settings.json` in file mode), then the `INSTANCE_CONFIG` file (default `./instance.config.json`, validated at boot by `assertInstanceConfig`), then the built-in default. Nothing seeds the store, because a seed would overwrite the admin's choice on every restart (what happens to `mcp_catalog.is_active`). Reads are cached per process for 30 s with no cross-service invalidation, so a change reaches the other services within that window. Changes go through `setSetting`, which validates with the key's Zod schema and records `updated_by`.
- **The `signup` setting (`open` or `domains`) gates every NEW account** (`isSignupAllowed`, `src/auth/signupPolicy.ts`) on all four creation paths: the Google callback (`decideGoogleSignIn`'s `signupAllowed`), password register and verify, and `mapJwtToUser` step 3. Each refuses with 403 `signup_domain_not_allowed`; on the REST plane a refused identity is 403 (`isIdentityRefusal` in `createServiceAuth`), never "401 Invalid token". Existing accounts are never re-checked, so removing one is an admin action. `ADMIN_EMAILS` addresses are exempt only where the address is proven (a verified Google or Auth0 email, `exemptAdmins`), so a list cannot lock the admins out; password register answers by domain alone, because a different answer for admin addresses would reveal who the admins are. A new account-creation path must call `isSignupAllowed`. Our hosted version runs open; organizations will decide membership there.
- **An MCP instance is addressed in the path: `/mcp/<instanceId>`** — Claude Code's connector list has no query strings and it dedups by URL, so `?instanceId=` (kept for existing connectors) collapses two instances into one. A new proxy mount also needs `registerInstanceResourceMetadata`, or OAuth discovery fails on its path form. Verified against FastMCP and the MCP SDK client; UNVERIFIED in Claude Code itself.
- **Our OAuth token endpoint never hands out the permanent API key.** `POST /oauth/token` issues per-client `amcp_at_` access tokens (1 h) and rotating `amcp_rt_` refresh tokens (`src/website/oauthTokenStore.ts`), because the key never expires, can make every REST write, and cannot be revoked for one client alone. An `amcp_at_` token is checked against the store on every request at the edge (`resourceServerMiddleware`): FastMCP authenticates a session only at `initialize`, so any path that forwards it unchecked keeps a revoked token working. The token is account-wide, like the key it replaces: no per-service scope check. Apps connected before this shipped still hold the API key and keep working until their user regenerates it, which also breaks URLs and scripts carrying the old key. UNVERIFIED with a live Claude or ChatGPT client: refresh after expiry, and re-authorization after a revocation.
- **New OAuth scopes need already-connected users to reconnect** — a token keeps the scopes it was minted with. Never seed a scope string the provider does not define: an unknown scope fails the whole consent flow. The release notes say so automatically: `.github/scripts/detect-scope-changes.mjs` diffs each seed's `oauthScopes` against the previous tag and adds an "Action needed" reconnect section — so keep `oauthScopes` as string literals or an imported `const` array, which is all it can read.
- **Secrets at rest are sealed with `TOKEN_ENCRYPTION_KEYS` + `TOKEN_ENCRYPTION_SEAL=true`, enabled in stages** (`src/util/secretBox.ts`: AES-256-GCM, `"<kid>:<base64 32 bytes>,..."`). Every listed key opens values; only with `SEAL=true` do writes and the boot backfill seal, with the first key. The two are separate because old and new versions of each service run side by side during a deploy, and code that cannot open a sealed row damages it: code from before this feature merges jsonb in SQL, producing `{"__enc", ...}` beside plaintext keys. `openJson` recovers that by overlaying the keys, and the next boot re-seals it, but the rollout keeps it from happening. Do each step on every service before the next: (1) deploy the code with neither variable set, which behaves like before; (2) set `TOKEN_ENCRYPTION_KEYS`, which is decrypt-only; (3) set `TOKEN_ENCRYPTION_SEAL=true`. Rotate the same way: add the new key second, then move it first (the boot re-seals to it), then restart every service once more and drop the old key only after a boot logs `[secrets-backfill] total: 0 updated, 0 changed meanwhile, 0 failed`. Instances still running the old order keep sealing with the old key after the re-seal pass, and dropping it would make those values unreadable. **Losing the keys loses every stored credential (users must reconnect), so back them up outside the database.** Sealing covers `mcp_connections.google_tokens`/`provider_tokens` (JSONB `{"__enc": ...}`), `users.api_key`, `mcp_catalog.google_client_secret`, ClickUp `shared_secret`, Redis `tokens:*` and `mcp_tokens:instance:*`, and the file-mode JSON stores. Seal and open only at the store seams (`tokensParam`/`mapDbRowToConnection`, `apiKeyColumns`/`rowToUserRecord`, and so on); a raw `SELECT` of these columns gets ciphertext. A sealed `provider_tokens` cannot be merged in SQL, so its writers lock the row (`withLockedProviderTokens`). API-key lookups find candidates by `api_key_hash` or the plaintext column, then confirm the stored key, because a hash left behind by older code must not keep a revoked key alive. `initDatabase` validates the config before touching storage, and a config error or a failed backfill pass stops the boot instead of falling back to file storage. A single row that fails is logged (`N failed`), stays readable and is retried on the next boot, so one bad credential cannot take every service down. Verified by `src/__tests__/secretsAtRest.pg.test.ts`, which is opt-in (`SECRETS_IT_DATABASE_URL`/`SECRETS_IT_REDIS_URL`) and RESETS the database it is given. UNVERIFIED on Railway.
- **A publicly offered connector gets a `registry/<name>.json`** (official MCP Registry listing, published by the manual `mcp-registry.yml` workflow), because that registry feeds the MCP directories; a hidden one gets none. Rules in `registry/README.md`.
- **Hidden connectors seed `isActive` from `<NAME>_ENABLED`** — strict `=== 'true'`, so anything else (including unset) means `false`; flipping it is a restart, not a deploy. Seed rather than skip, so existing connections are not orphaned.
- **An admin can turn an offered MCP off** (the `mcps` setting, `src/mcpAvailability.ts`): it leaves the catalog lists, `/connect` and `/api/connect-token` answer 403, and every request answers 403 `mcp_disabled`, both on its MCP host (`requireMcpEnabled` before `mcpOnlyMiddleware`, and before `resourceServerMiddleware` in all-in-one mode) and on the REST plane (`createServiceAuth`, after authentication). Per request, not at `initialize`, because FastMCP authenticates a session once and an open session would keep working. Connections are kept, so turning it back on restores them. The setting cannot switch on what `<NAME>_ENABLED` has off, and an unreadable setting counts as "on", so a settings outage cannot take every MCP down. A new MCP entry point must check `isMcpDisabled`.
- **Reconnect merges keep any non-empty `providerTokens.accessRules`** (`PRESERVED_ON_RECONNECT`). To clear rules, delete the key — `{}` is non-empty and would survive every reconnect.
- **The main image runs as `node` and receives only `package.json`, `src`, `public` and production `node_modules`** (two-stage `Dockerfile`, backed by `.dockerignore`), because a plain `COPY . .` used to bake the local `data/` stores, with users' connection tokens, into the image. Anything the server writes at runtime must go under `DATA_DIR` (`/app/data`, owned by `node`), including the stdio flow's `token.json`. A Railway volume mounted there would be root-owned, so give it `node` ownership first. Verified with a local `docker build` and boot (`/health` 200, file stores written as `node`). UNVERIFIED on Railway's builder.
- **`sharedToolsRegistration.test.ts` strips whole-line `//` comments before block comments.** The order is load-bearing: a line comment ending in `/` + `*` would otherwise swallow the registration calls after it.
- **Each test worker gets a private `DATA_DIR`** (`tests/setup/isolateDataDir.mjs`, preloaded by the `test` scripts), unless the test file sets one. A shared `./data` let parallel workers tear each other's file-store JSON and fail unrelated suites. Never rely on `./data` in a test, and run single files with the same `--import` flags if they touch the file stores.

## Source Files (shared)

Per-provider files are listed in each provider's `CLAUDE.md`.

| File | Contains |
|------|----------|
| `src/types.ts` | Zod schemas, hex color validation, style parameter definitions |
| `src/auth/compensationAccess.ts` | `mayViewCompensation` + `requireCompensationAccessFor` — operator allowlist (`PEOPLEFORCE_COMPENSATION_EMAILS` ∪ `ADMIN_EMAILS`) for PeopleForce salary tools and the REST route |
| `src/restCatalog.ts` | Single source of truth for the REST plane (drives `docs/REST_ENDPOINTS.md` and the OpenAPI specs) |
| `src/mcpInstancePath.ts` | `/mcp/<instanceId>` — the path form of an instance URL: the proxy rewrite and the per-instance `resource_metadata` URL |
| `src/util/mcpProxyClient.ts` | Streamable-HTTP MCP transport shared by Browserbase, Pinecone and Supabase: per-call transport, SSE frames, the legacy `initialize` path and the stateless `protocol: 'modern'` path; a replica-affine session is never cached |
| `src/util/firstPartyConnect.ts` | `connectFirstPartyMcp` — one-click, one-per-user connect for the no-credential connectors (Storage, Sandbox) |
| `src/util/secretBox.ts` | `sealString`/`openString`/`sealJson`/`openJson`, `lookupHash`: encryption at rest for stored credentials (`TOKEN_ENCRYPTION_KEYS`) |
| `src/secretsBackfill.ts` | Boot-time seal/re-seal of stored credentials and `api_key_hash` fill, compare-and-set per row |
| `src/util/baseUrlGuard.ts` | `isPrivateHost` + `checkBaseUrl` — SSRF guard for the self-hosted connectors (Outline, Redmine) |
| `src/util/pinnedHttps.ts` | `pinnedHttpsRequest` — https request whose DNS lookup refuses private addresses, so the checked address is the connected one (Outline attachment uploads) |
| `src/website/oauthTokenStore.ts` | OAuth access/refresh tokens for our token endpoint: hashed, per client, rotating, revocable (Postgres, memory fallback) |
| `src/util/oauthTokenGrant.ts` | `postTokenGrant` — shared OAuth token-endpoint POST (HubSpot, Redmine) |
| `src/website/webServer.ts` | Express app, proxy routes, registration/OAuth pages, REST routes |
| `src/website/contactForm.ts` | The public "Ask a question" form: validation, honeypot, the mail to `CONTACT_EMAIL`; keeps nothing |
| `src/website/connectFlowLog.ts` | `logConnectRejection` — one log line per request the OAuth connect flow turns away; never tokens, queries or instance ids |
| `src/website/restUpstreamError.ts` | `sendUpstreamError` — the shared 404/403/500 mapper for REST handlers |
| `src/website/oauthServer.ts` | MCP OAuth 2.1 authorization server logic: auth codes, client registry, `handleTokenRequest` (routes in `registerOAuthProxy`) |
| `src/website/sessionStore.ts` | Session management (cookie/Redis) |
| `src/instanceSettings.ts` | Admin-changed instance settings: stored row, then config file, then default; 30 s per-process cache |
| `src/mcpAvailability.ts` | `isMcpDisabled` / `requireMcpEnabled`: the admin's MCP on/off switch, checked on every request |
| `src/website/adminSettingsRoutes.ts` | `/api/admin/settings*` behind `requireAdmin`, used by the admin page's Settings tab |

## See Also

- `README.md` — setup instructions and usage examples

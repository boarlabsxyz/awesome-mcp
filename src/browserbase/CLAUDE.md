# Browserbase — notes for Claude

## Rules and limitations

- **Proxy to the hosted MCP at `https://mcp.browserbase.com/mcp`** — the 6 browser tools are forwarded, so no model key is needed. Auth is `Authorization: Bearer` (`x-bb-api-key` also works; the `browserbaseApiKey` query param is deprecated — keep keys out of URLs).
- **Fresh transport per call; never cache `Mcp-Session-Id`** — the caller threads `sessionId` through every call (Browserbase's documented pattern; a stale id errors). A cached id breaks across replicas. `No active session` is rewritten to point at `start`.
- **Hosted options are URL parameters, set per connection** (`settings.ts`, dashboard → Settings): `modelName` + `modelApiKey` (Browserbase requires the key for a non-default model; default `google/gemini-2.5-flash-lite`), `keepAlive`, `proxies`, `verified` — documented for the hosted server (docs.browserbase.com/integrations/mcp/setup), booleans as exact `"true"`. CLI-only flags (`--contextId`, `--persist`, `--browserWidth/Height`, `--experimental`) still do not exist hosted. UNVERIFIED live.
- **The model API key is the user's third-party secret** — write-only (GET says only `modelApiKeySet`), never logged, kept only while a non-default model uses it, sent only in the server-side upstream URL (no header is documented for it), and redacted (`modelApiKey=`) if Browserbase echoes it. Stored in `providerTokens` like the Browserbase key itself. Preserved across reconnects (`PRESERVED_ON_RECONNECT`, `PRESERVED_ON_PASTE`). Reused only for the same provider: a saved Anthropic key is never sent with an OpenAI model, so switching provider needs a new key (400 otherwise).
- **A save that omits `modelName` keeps the stored model and key**, like omitted flags; only an explicit blank / null / default resets them — a REST client posting `{ verified: true }` must not silently drop a key it cannot read back.
- **The settings save is a compare-and-set** (`patchMcpInstanceProviderTokens` with `expect`): it patches only `browserbaseSettings`, so it never puts back a Browserbase key a concurrent re-paste replaced, and only while the settings still hold what its merge read — on a conflict it re-reads and merges again (3 tries, then 409), so a retry cannot restore a key another save cleared. A connection deleted mid-save is a 404, not a success. Domain rules patch only `accessRules`.
- **Settings fail OPEN to Browserbase's defaults** — they are choices, not restrictions (contrast Supabase's read-only).
- **The model key's exact value is scrubbed** from every result and error `proxyHostedTool` returns (a provider error can quote it bare), on top of the `modelApiKey=` pattern — and first inside the transport's `sanitizeText` hook, because the 1 KB cap and the transport's 400-character cut would otherwise leave a prefix of it.
- **`end` with a `sessionId` always follows with a REST release** — a keep-alive session may survive the hosted `end`.
- **"No longer billing" is claimed only after a re-read shows the session ended** (`confirmSessionEnded`: `COMPLETED`, `ERROR` or `TIMED_OUT`, up to 3 reads 0.5 s apart). An accepted release only answers `REQUEST_RELEASE`, so `end`, `forceEndBrowserSession` and REST `/release` report `billingStopped: null` (unconfirmed) while it still reads `RUNNING`. UNVERIFIED live: how long Browserbase takes to reach an ended status.
- **Sessions bill until released or timed out** — `listBrowserSessions`/`getBrowserSession`/`forceEndBrowserSession` (REST) find orphans; `end` falls back to REST `REQUEST_RELEASE` rather than report a close that did not happen. Backstop is the project's `defaultTimeout` (ops).
- **No `timeoutSeconds` parameter** — UNVERIFIED whether hosted `start({sessionId})` adopts a session created via `POST /v1/sessions`; a parameter that silently does nothing is worse than none.
- **Domain rules bind `navigate` only — a guardrail, not a security boundary** (`providerTokens.accessRules`, dashboard → Domain Rules). `act` can click anywhere and `start` can reattach off-list; the `act` description says so.
- **Absent rules = unrestricted, never written back as empty defaults** — `{}` would survive reconnect merges and reset rules (`PRESERVED_ON_RECONNECT`). `persistPasteConnectionFor` must preserve `accessRules` like the OAuth path.
- **Matching is label-boundary hostname suffix, never glob** — `example.com` covers `app.example.com`, not `notexample.com`.
- **Env:** owns only `BROWSERBASE_MCP_URL` and `BROWSERBASE_ENABLED`. `BROWSERBASE_API_KEY`/`BROWSERBASE_PROJECT_ID` belong to the unrelated e2e transport (`.github/workflows/e2e-smoke.yml`); the key here is per-connection.
- **Hidden behind `BROWSERBASE_ENABLED`** — seeded with `isActive` from the flag (default `false`), strict `=== 'true'` (verified), restart not deploy. While hidden, existing connections keep working (`mcp:browserbase` stays in `scopeMap.ts`) but the dashboard row degrades: raw slug, fallback icon, `getMcpUrl` returns `''`.

### REST plane
- **`act` is on REST at the owner's request for full coverage of non-destructive writes** — so the permanent dashboard API key can submit forms on third-party sites with no confirmation step; accepted knowingly. `act` applies no domain rules, exactly as the MCP tool (rules bind `navigate` only); a route test pins that a restricted connection still acts.
- **`end` has no REST route, by the owner's decision** — it always ends in a force release, like `/release`, so in-progress browser work is lost (`MCP_ONLY` lists it as destructive). Its op `performEnd` lives in `ops.ts` and `opEnd` renders it: hosted end, then always a release, with `closedVia` and three-valued `billingStopped`.
- **The route table answers a tagged 502 itself** (a `start` with no readable id), since `sendUpstreamError` would say 500.

### Response safety (`responseSafety.ts`) — verified live
- **Never forward upstream output verbatim.** `navigate` returns a ~15 KB CDP object with the connect websocket URL, `signingKey` JWTs and internal `*.svc.cluster.local` hosts, so it is **allowlisted** to `url` (echoed from the request), `status`, `title` — not redacted. Redaction is the backstop for `extract`/`observe`.
- **Error text capped at 1 KB; degenerate character runs collapsed before truncating** — `extract` can echo ~214 KB of newlines in `AI_NoObjectGeneratedError`. There is no hosted knob to cap upstream model output.
- **Sanitise at both the proxy and op layer** — one choke point is easy to bypass.
- **Unwrap `{"success":true,"data":…}`** for consistent rendering.

## Source Files

| File | Contains |
|------|----------|
| `src/browserbase/server.ts` | 9 tools: 6 hosted browser tools (via `responseSafety`) + 3 REST session-cost tools |
| `src/browserbase/mcpProxyClient.ts` | Per-call Streamable-HTTP client, SSE reader, `No active session` rewrite |
| `src/browserbase/apiHelpers.ts` | `BrowserbaseClient` (`x-bb-api-key`, REST sessions/projects/usage); sets `.status` for `sendUpstreamError` |
| `src/browserbase/responseSafety.ts` | `navigate` allowlist, redaction, run collapse, size caps; shared by both surfaces |
| `src/browserbase/accessRules.ts` | `assertDomainAllowed`, `BrowserbaseAccessDenied`, `validateDomainPattern` |
| `src/browserbase/ops.ts` / `restOps.ts` | `op*` per tool (strings) and `perform*` per route (data); shared field objects in `schemas.ts` |

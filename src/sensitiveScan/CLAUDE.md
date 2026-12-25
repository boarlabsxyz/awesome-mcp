# Sensitive-info scan — notes for Claude

## Rules and limitations

- **Every MCP tool result passes through `wrapWithSensitiveScan`** (`guard.ts`), applied by `instrumentServer` inside the analytics wrapper, so analytics record what Claude actually got. A tool wrapper added after `instrumentServer` (outside it) would see unscanned results; wrappers that refuse calls (Docs access rules) sit inside and are fine.
- **Off by default: the `sensitiveScan` instance setting** (`{ enabled, exemptTools }`, Admin → Settings), because it sends every result to the operator's LLM and adds its latency to every call. While off, the wrapper is a pure pass-through: the same result object, the same error object. An unreadable setting counts as off, so a settings outage cannot block every tool.
- **The user chooses, never the model.** On findings, the server asks through MCP elicitation, in the client's own UI: deny / masked / full. Decline, cancel and an unanswered dialog all count as deny. "Unanswered" is the shorter of `ELICIT_TIMEOUT_MS` (10 min, SDK error `-32001`) and the client's own tool-call timeout (60 s by default in MCP SDK clients), which aborts the call's `extra.signal`. A client without the `elicitation` capability, or a dialog that fails to show, gets the masked result plus a note. No tool or argument lets the model release a value, because a prompt injection in the scanned content could call it.
- **Nothing Claude or the dialog sees carries a value**: notes, the dialog message and the `[sensitive-scan]` log line give types and counts only.
- **Two passes** (`scanner.ts`): deterministic patterns over all the text (`SECRET_SHAPES` from `src/usage/argSummary.ts` plus `EXTRA_SHAPES`), then the LLM over the first `SENSITIVE_SCAN_MAX_CHARS` (default 128,000) in 6,000-char chunks overlapping by 200. The patterns stay because the scanned text is untrusted and can talk the model out of reporting. An LLM value is kept only if it occurs verbatim in the text, is 6–512 characters and has no whitespace: every occurrence of a kept value is masked, so a word or a paragraph would blank out content, and the untrusted text can steer the model into reporting one.
- **LLM down, slow or unset → patterns only**, and the note says so (`llm: failed | partial | not-configured`). A clean result is passed through without a note even then; the log records the coverage.
- **The elicitation must travel on the tools/call's own response stream.** FastMCP drops the SDK's `extra`, and its `context.requestId` is `_meta.requestId`, not the JSON-RPC id. A request without a related id goes to the standalone GET stream, which the Streamable HTTP transport silently discards when the client has none open. So `requestContext.ts` wraps each session's SDK `tools/call` handler on `connect` (via the SDK's unexported `_requestHandlers` map) to put `extra` in an AsyncLocalStorage, and `guard.ts` asks through `extra.sendRequest`. If the hook cannot attach, it logs and falls back to the session's `elicitInput` (correct on stdio).
- **Thrown errors are masked in place** (message and stack of the same object), keeping its class, `code` and status, so `sendUpstreamError` mapping and analytics are unchanged. They get no dialog.
- **Not covered:** the REST plane (`/api/v1/*`, including curl with a `mintRestBearerForCurl` bearer or the dashboard API key), `streamContent` notifications, `UserError` `extras` (structured content), and image or audio content. `mintRestBearerForCurl` is always exempt: its output is a token by design.
- **Config (infra, env):** `SENSITIVE_SCAN_LLM_URL` (an OpenAI-compatible `/v1/chat/completions`: Ollama, vLLM, llama.cpp), `SENSITIVE_SCAN_LLM_MODEL` (default `qwen2.5:7b`), `SENSITIVE_SCAN_LLM_API_KEY`, `SENSITIVE_SCAN_TIMEOUT_MS` (per chunk, default 15000), `SENSITIVE_SCAN_MAX_CHARS`. The request uses `response_format: json_object` and `temperature: 0`.
- **UNVERIFIED live:** that the elicitation reaches Claude Code and Claude.ai through our proxy and FastMCP's httpStream, and which clients advertise `elicitation`. Check first: a dialog that never appears (the call ends as "deny" after 10 minutes), and the `could not hook a session` log line.

## Source Files

| File | Contains |
|------|----------|
| `src/sensitiveScan/guard.ts` | `wrapWithSensitiveScan`: setting check, scan, the dialog, deny/masked/full results, error masking |
| `src/sensitiveScan/scanner.ts` | `scanText`: pattern pass, chunked LLM pass, verbatim check, coverage |
| `src/sensitiveScan/mask.ts` | `makeMasker`: numbered placeholders, type/count summary |
| `src/sensitiveScan/requestContext.ts` | The tools/call hook that keeps the SDK `extra` for the elicitation |
| `src/__tests__/sensitiveScan/` | Scanner against a stub LLM server; guard against a fake SDK session |

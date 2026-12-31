// The MCP request a tool is running for, so guard.ts can ask the user a
// question (elicitation) on that request's own response stream.
//
// Why a hook: FastMCP's tools/call handler drops the SDK's `extra` argument,
// and its `context.requestId` is `_meta.requestId`, not the JSON-RPC id. A
// server request sent WITHOUT a related request id goes to the standalone GET
// SSE stream, and the Streamable HTTP transport silently DISCARDS it when the
// client has none open, so the dialog would never appear and the call would
// wait until the elicitation timeout. So, on every new session, the SDK
// server's `tools/call` handler is wrapped to run inside an AsyncLocalStorage
// holding `extra`, whose `sendRequest` sets the related id.
//
// `_requestHandlers` is the SDK Protocol's own (unexported) map; if a future
// SDK renames it, the hook does nothing and guard.ts falls back to the
// session's `elicitInput` without a related id (fine on stdio).

import { AsyncLocalStorage } from 'node:async_hooks';

export interface CallContext {
  /** The SDK `Server` of the session the call arrived on. */
  sdkServer: any;
  /** The SDK's RequestHandlerExtra for this tools/call: `sendRequest`, `signal`, `requestId`. */
  extra: any;
}

const store = new AsyncLocalStorage<CallContext>();
const HOOKED = Symbol.for('awesome-mcp.sensitiveScan.hooked');

export function currentCall(): CallContext | undefined {
  return store.getStore();
}

/** Wrap one session's tools/call handler. Returns whether it is (now) hooked. */
export function hookSession(session: any): boolean {
  const sdkServer = session?.server;
  const handlers = sdkServer?._requestHandlers;
  if (!(handlers instanceof Map)) return false;
  const original = handlers.get('tools/call');
  if (typeof original !== 'function') return false;
  if ((original as any)[HOOKED]) return true;
  const wrapped = (request: unknown, extra: unknown) => store.run({ sdkServer, extra }, () => original(request, extra));
  (wrapped as any)[HOOKED] = true;
  handlers.set('tools/call', wrapped);
  return true;
}

/** Hook every session `server` connects from now on. Safe on stand-ins without `on`. */
export function captureCallContext(server: any): void {
  if (typeof server?.on !== 'function') return;
  server.on('connect', (event: any) => {
    try {
      if (!hookSession(event?.session)) {
        console.error('[sensitive-scan] could not hook a session: confirmation dialogs will use the standalone stream');
      }
    } catch (err: any) {
      console.error('[sensitive-scan] hooking a session failed:', err?.message ?? err);
    }
  });
}

// src/browserbase/restOps.ts
// The REST-plane half of the Browserbase connector: one perform* per route,
// each returning DATA so the route emits JSON and the MCP tool renders a string
// from the same source.
//
// Why this module exists at all rather than the routes calling the client
// directly: webServer.ts would otherwise hold a second copy of the proxy
// plumbing and the session-id handling, which is the drift that bit Calendar.
// The body schemas live in schemas.ts and are composed from field objects
// shared with the MCP tools, so the two surfaces cannot disagree about what is
// valid.
//
// `act` joined this plane on the owner request for full REST coverage of
// non-destructive writes: it submits forms and clicks buttons on third-party
// systems and the plane accepts the permanent dashboard API key, with no
// confirmation affordance behind a curl; that was accepted knowingly. `end` has
// no route: it always ends in a force release, like `release`, and the owner
// declined REST for it (its op, performEnd, lives in ops.ts).

import {
  BrowserbaseClient,
  BrowserbaseSession,
  confirmSessionEnded,
  sessionDashboardUrl,
} from './apiHelpers.js';
import { BrowserbaseAccessRules, assertDomainAllowed } from './accessRules.js';
import {
  extractNavigationFacts,
  renderPayload,
  sanitize,
  unwrapEnvelope,
} from './responseSafety.js';
import { parseSessionId } from './mcpProxyClient.js';
import type { HostedProxy } from './ops.js';

export interface SessionListResult {
  sessions: BrowserbaseSession[];
  /** How many are still billing. The reason this endpoint exists. */
  running: number;
}

export async function performListSessions(
  client: BrowserbaseClient,
  status?: string,
): Promise<SessionListResult> {
  const sessions = await client.listSessions(status);
  return { sessions, running: sessions.filter(s => s.status === 'RUNNING').length };
}

export function performGetSession(
  client: BrowserbaseClient,
  sessionId: string,
): Promise<BrowserbaseSession> {
  return client.getSession(sessionId);
}

export interface ReleaseResult {
  sessionId: string;
  /** Browserbase accepted the release request. */
  released: true;
  /** The last status Browserbase reported after the release. */
  status?: string;
  /** true once that status is an ended one; null while it is not confirmed. */
  billingStopped: true | null;
}

export async function performReleaseSession(
  client: BrowserbaseClient,
  sessionId: string,
): Promise<ReleaseResult> {
  const session = await client.releaseSession(sessionId);
  const { billingStopped, status } = await confirmSessionEnded(client, sessionId, session?.status);
  return { sessionId, released: true, status, billingStopped };
}

export interface StartResult {
  sessionId: string;
  dashboardUrl: string;
  session?: BrowserbaseSession;
  /** Restated per response because the id is not remembered between calls. */
  note: string;
}

/**
 * Start (or reattach to) a session and report its id.
 *
 * The id is the contract every later call depends on, so a start that cannot
 * produce one throws rather than answering 201 with nothing usable — otherwise
 * a browser is left running that the caller has no way to address or close.
 */
export async function performStartSession(
  proxy: HostedProxy,
  client: BrowserbaseClient,
  requestedSessionId?: string,
): Promise<StartResult> {
  const text = await proxy('start', requestedSessionId ? { sessionId: requestedSessionId } : {});
  const sessionId = parseSessionId(text) ?? requestedSessionId;
  if (!sessionId) {
    const err: any = new Error(
      `Browserbase started a session but returned no id this endpoint could read, so later calls have nothing to target. ` +
        `GET /api/v1/browserbase/sessions to find and release it. Raw response: ${text}`,
    );
    err.status = 502;
    throw err;
  }

  let session: BrowserbaseSession | undefined;
  try {
    session = await client.getSession(sessionId);
  } catch {
    // Best-effort: the session exists either way, and failing a create that
    // succeeded would invite a retry that starts a second browser.
  }

  return {
    sessionId,
    dashboardUrl: sessionDashboardUrl(sessionId),
    session,
    note: 'Pass this sessionId in the path of every later call, and release the session when done — it bills until then.',
  };
}

export interface PageActionResult {
  sessionId: string;
  result: string;
}

export interface NavigationResult {
  sessionId: string;
  /** The URL that was requested — authoritative, and not read from the payload. */
  url: string;
  status?: number;
  title?: string;
}

/**
 * Unwrap the `{success,data}` envelope, collapse degenerate runs, redact
 * credentials and cap the size.
 *
 * Shared with the MCP ops through responseSafety so the two surfaces cannot
 * disagree about what is safe to return — the REST plane leaked exactly the
 * same payload as the tool did.
 */
function safePayload(text: string): string {
  return sanitize(renderPayload(unwrapEnvelope(text))).text;
}

/**
 * Navigate. Domain rules are enforced here and only here, for the same reason
 * as on the MCP side: it is the one operation that names a destination.
 */
export async function performNavigate(
  proxy: HostedProxy,
  sessionId: string,
  args: { url: string },
  rules?: BrowserbaseAccessRules,
): Promise<NavigationResult> {
  const url = assertDomainAllowed(rules, args.url);
  const text = await proxy('navigate', { url: url.toString(), sessionId });

  // The upstream payload is NOT returned. `navigate` answers with a serialized
  // Page/CDP object carrying the internal connect websocket URL, its signingKey
  // JWT several times over, internal cluster hostnames and a flow-logger
  // session id — and this endpoint was handing all of it to any API-key holder.
  // Projected to an allowlist rather than redacted, for the same reason as the
  // MCP tool: the payload's shape is Browserbase's to change.
  const facts = extractNavigationFacts(unwrapEnvelope(text));
  return { sessionId, url: url.toString(), status: facts.status, title: facts.title };
}

export async function performObserve(
  proxy: HostedProxy,
  sessionId: string,
  args: { instruction: string },
): Promise<PageActionResult> {
  const text = await proxy('observe', { instruction: args.instruction, sessionId });
  return { sessionId, result: safePayload(text) };
}

export async function performExtract(
  proxy: HostedProxy,
  sessionId: string,
  args: { instruction?: string },
): Promise<PageActionResult> {
  const text = await proxy('extract', {
    ...(args.instruction ? { instruction: args.instruction } : {}),
    sessionId,
  });
  return { sessionId, result: safePayload(text) };
}

/**
 * One action on the current page. Domain rules are NOT applied, for the same
 * reason as on the MCP side: an action names no destination, so a rule could
 * only be checked against a page the browser is already on. The rules bind
 * navigate, and the act description says an action can lead off-list.
 */
export async function performAct(
  proxy: HostedProxy,
  sessionId: string,
  args: { action: string },
): Promise<PageActionResult> {
  const text = await proxy('act', { action: args.action, sessionId });
  return { sessionId, result: safePayload(text) };
}

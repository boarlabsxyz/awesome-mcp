// src/website/connectFlowLog.ts
// One log line for each request the connector flow turns away (/oauth/register,
// /oauth/authorize, /oauth/callback, the 401 at /mcp). Those answers used to
// leave no trace, so a client that "failed immediately on Connect" could not be
// told apart from one that never reached us. The user agent is what separates
// the real client from someone replaying the flow by hand.
//
// Never logged: tokens, Authorization headers, query strings (`?apiKey=`), and
// instance ids (an instance id is a credential, see mcpInstancePath.ts).

import type { Request } from 'express';

const MAX_FIELD = 200;

/** A value safe for one log line: control characters (log injection) removed, length capped. */
export function logSafe(value: unknown, max = MAX_FIELD): string {
  if (value === undefined || value === null || value === '') return '-';
  // eslint-disable-next-line no-control-regex -- matching control characters is the point
  const s = String(value).replace(/[\u0000-\u001f\u007f]+/g, ' ');
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** Scheme, host and path of a redirect URI; its query and fragment may carry state. */
export function redirectUriForLog(value: unknown): string {
  if (typeof value !== 'string' || !value) return '-';
  try {
    const u = new URL(value);
    return logSafe(`${u.protocol}//${u.host}${u.pathname}`);
  } catch {
    return 'unparseable';
  }
}

/** The request path with everything after its first segment hidden (`/mcp/<id>` → `/mcp/…`). */
export function pathForLog(req: Pick<Request, 'baseUrl' | 'path'>): string {
  const full = `${req.baseUrl ?? ''}${req.path ?? ''}`.replace(/\/+$/, '') || '/';
  const [, first, ...rest] = full.split('/');
  return logSafe(rest.some(Boolean) ? `/${first}/…` : `/${first}`);
}

/** `<prefix> rejected: <reason> k=v … ua="…" ip=…`, on stderr like the rest of the flow's lines. */
export function logConnectRejection(
  prefix: string,
  req: Pick<Request, 'get' | 'ip'>,
  reason: string,
  fields: Record<string, unknown> = {},
): void {
  const parts = Object.entries(fields).map(([k, v]) => `${k}=${logSafe(v)}`);
  console.error(
    `${prefix} rejected: ${logSafe(reason)}${parts.length ? ` ${parts.join(' ')}` : ''} ua="${logSafe(req.get('user-agent'))}" ip=${logSafe(req.ip)}`,
  );
}

/** ` ua="…"` for an accepted step's existing log line. */
export function uaForLog(req: Pick<Request, 'get'>): string {
  return ` ua="${logSafe(req.get('user-agent'))}"`;
}

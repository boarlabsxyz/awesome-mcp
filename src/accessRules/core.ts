// src/accessRules/core.ts
// Shared plumbing for per-connection access rules on the connectors that did
// not have their own before (Google Workspace, HubSpot, ClickUp, Outline,
// Redmine, PeopleForce). Slack, Browserbase, Pinecone, Supabase and GitHub keep
// their own modules; this one follows Pinecone's shape: rules live under
// providerTokens.accessRules, enforcement is pure functions over a loaded
// state, and the only I/O is loadAccessRules.
//
// ---------------------------------------------------------------------------
// FAILURE POSTURE: CLOSED, ALWAYS.
// Pinecone fails open on its allow/deny lists because its default is
// unrestricted and an index name is not secret. These connectors hold mail,
// HR records, salaries and CRM data, and the rules exist to keep some of it
// away from the assistant. A database blip that silently dropped "hide
// salaries" would show salaries. So an unreadable rule set refuses the call
// with a message that says it is temporary; it never falls back to "no rules".
// ---------------------------------------------------------------------------

import { UserError } from 'fastmcp';
import type { Response } from 'express';

/** What the rules decided, so a caller (or a test) can tell refusals apart. */
export type AccessRuleReason =
  | 'read-only'
  | 'rules-unavailable'
  | 'not-allowed'
  | 'hidden';

/**
 * A refusal decided by the user's own rules. A UserError so FastMCP shows the
 * message as is; `status` is 403 so a REST handler (or sendUpstreamError's
 * err.status branch) answers 403, never 500.
 */
export class AccessRuleDenied extends UserError {
  readonly reason: AccessRuleReason;
  readonly status = 403;

  constructor(message: string, reason: AccessRuleReason) {
    super(message);
    this.name = 'AccessRuleDenied';
    this.reason = reason;
  }
}

/** Loaded rules (possibly none stored) or a read that failed. */
export type RulesState<R> =
  | { status: 'loaded'; rules?: R }
  | { status: 'unavailable'; detail: string };

/**
 * Read a connection's stored rules. Never throws: a failed read is reported as
 * `unavailable` so `requireRules` can refuse it with the right message.
 *
 * No instance id means a session built without a stored connection (the
 * stdio flow, tests): there is nothing stored, so nothing restricts it.
 */
export async function loadAccessRules<R>(instanceId: string | undefined): Promise<RulesState<R>> {
  if (!instanceId) return { status: 'loaded', rules: undefined };
  try {
    const { getMcpConnectionByInstanceId } = await import('../mcpConnectionStore.js');
    const connection = await getMcpConnectionByInstanceId(instanceId);
    const rules = (connection?.providerTokens as Record<string, unknown> | undefined)?.accessRules as R | undefined;
    return { status: 'loaded', rules: rules ?? undefined };
  } catch (error) {
    return { status: 'unavailable', detail: (error as Error)?.message || 'the connection store could not be read' };
  }
}

/**
 * The rules to enforce, or a refusal when they could not be read. `undefined`
 * means "nothing stored": the connection is unrestricted.
 */
export function requireRules<R>(state: RulesState<R>, connectorLabel: string): R | undefined {
  if (state.status === 'unavailable') {
    throw new AccessRuleDenied(
      `${connectorLabel}: your access rules could not be read just now, so this call was refused rather than run without them. ` +
        'This is temporary; please try again.',
      'rules-unavailable',
    );
  }
  return state.rules;
}

/** Load and require in one step, for the common case. */
export async function rulesFor<R>(instanceId: string | undefined, connectorLabel: string): Promise<R | undefined> {
  return requireRules(await loadAccessRules<R>(instanceId), connectorLabel);
}

/**
 * Refuse a write on a read-only connection. Call it as the FIRST statement of
 * every tool or REST op that changes anything, before any upstream request.
 */
export function assertWriteAllowed(
  rules: { readOnly?: boolean } | undefined,
  connectorLabel: string,
  action: string,
): void {
  if (rules?.readOnly) {
    throw new AccessRuleDenied(
      `${connectorLabel} is read-only for this connection, so "${action}" was refused. ` +
        'Turn off Read-only in the connection\'s Access Rules on the dashboard to allow changes.',
      'read-only',
    );
  }
}

/**
 * REST helper: answer 403 with the rule's own message when `err` is a rule
 * refusal. Returns false for anything else, so the caller falls through to its
 * usual error mapping. sendUpstreamError alone would say only "Permission
 * denied", which hides which rule to edit.
 */
export function sendAccessDenied(res: Response, err: unknown): boolean {
  if (err instanceof AccessRuleDenied) {
    res.status(403).json({ error: err.message, reason: err.reason });
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Small matching helpers the connectors share
// ---------------------------------------------------------------------------

/** Lowercased, trimmed, non-empty strings, de-duplicated. */
export function normalizeKeyList(values: readonly unknown[] | undefined): string[] {
  const out = new Set<string>();
  for (const v of values ?? []) {
    const s = String(v ?? '').trim().toLowerCase();
    if (s) out.add(s);
  }
  return [...out];
}

/** True when an allowlist is set and `candidates` share no entry with it. Case-insensitive. */
export function missesAllowlist(allowlist: readonly string[] | undefined, candidates: readonly unknown[]): boolean {
  const allow = normalizeKeyList(allowlist);
  if (!allow.length) return false;
  const have = normalizeKeyList(candidates);
  return !have.some(c => allow.includes(c));
}

/** True when any candidate is on the list. Case-insensitive. */
export function hitsList(list: readonly string[] | undefined, candidates: readonly unknown[]): boolean {
  const block = normalizeKeyList(list);
  if (!block.length) return false;
  return normalizeKeyList(candidates).some(c => block.includes(c));
}

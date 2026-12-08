// src/google-gmail/accessRules.ts
// Enforcement of the Gmail connection's access rules (fields in
// accessRulesSpec.ts): allowed labels, hidden senders and read-only.
//
// Every MCP tool and REST endpoint goes through the functions below, so the
// two surfaces cannot disagree. The policy:
//   - readOnly: every write refused first, before any Gmail call.
//   - allowedLabels: a message is visible only when it carries at least one of
//     the allowed labels. Entries are label names (as Gmail shows them, nested
//     as Clients/Acme) or IDs, system labels included, matched
//     case-insensitively against users.labels.list (cached 5 min per
//     connection). An entry that matches no label refuses the call: guessing
//     would either widen or silently narrow what the user asked for.
//   - hiddenSenders: a message whose From header carries a hidden address, or
//     any address at a hidden @domain (or a subdomain of it), is never shown.
//     Every address-shaped token in From counts, display name included, so
//     `"payroll@company.com" <x@y.com>` is hidden too.
//
// Gmail's own query language cannot express "carries one of these labels and
// is not from these senders" for every tool, so listings fetch each result's
// labelIds and From header and filter afterwards; the post-filter is the
// guarantee. A message addressed by ID is checked the same way before
// anything else is read or changed.

import type { gmail_v1 } from 'googleapis';

import { AccessRuleDenied, assertWriteAllowed, normalizeKeyList, rulesFor } from '../accessRules/core.js';

export const GMAIL_RULES_LABEL = 'Gmail';

export interface GmailAccessRules {
  allowedLabels?: string[];
  hiddenSenders?: string[];
  readOnly?: boolean;
}

export type GmailOpClass = 'read' | 'write' | 'exempt';

/**
 * Every tool the Gmail MCP server registers, classified. A test enumerates the
 * server's registered tools and fails on one missing here, so a new tool
 * cannot skip the rules by being forgotten.
 */
export const GMAIL_TOOL_CLASS: Readonly<Record<string, GmailOpClass>> = {
  sendEmail: 'write',
  draftEmail: 'write',
  readEmail: 'read',
  searchEmails: 'read',
  modifyEmail: 'write',
  deleteEmail: 'write',
  batchModifyEmails: 'write',
  batchDeleteEmails: 'write',
  listLabels: 'read',
  createLabel: 'write',
  updateLabel: 'write',
  deleteLabel: 'write',
  getOrCreateLabel: 'write',
  getAttachment: 'read',
  createFilter: 'write',
  listFilters: 'read',
  deleteFilter: 'write',
  getFilter: 'read',
  // Shared helpers: they touch no mail.
  mintRestBearerForCurl: 'exempt',
  listRestEndpoints: 'exempt',
};

/**
 * Every Gmail REST endpoint, as `METHOD path` with Express params. A test
 * scans webServer.ts for routes behind requireGmailApiKey and fails on one
 * missing here.
 */
export const GMAIL_REST_CLASS: Readonly<Record<string, GmailOpClass>> = {
  'GET /api/v1/gmail/messages': 'read',
  'GET /api/v1/gmail/messages/:messageId': 'read',
  'GET /api/v1/gmail/messages/:messageId/attachments/:attachmentId': 'read',
  'GET /api/v1/gmail/labels': 'read',
  'GET /api/v1/gmail/filters': 'read',
  'GET /api/v1/gmail/filters/:filterId': 'read',
  'POST /api/v1/gmail/messages/send': 'write',
  'POST /api/v1/gmail/drafts': 'write',
  'POST /api/v1/gmail/messages/batch-modify': 'write',
  'POST /api/v1/gmail/messages/batch-trash': 'write',
  'POST /api/v1/gmail/messages/:messageId/modify': 'write',
  'POST /api/v1/gmail/messages/:messageId/trash': 'write',
  'POST /api/v1/gmail/filters': 'write',
  'POST /api/v1/gmail/labels/get-or-create': 'write',
  'POST /api/v1/gmail/labels': 'write',
  'POST /api/v1/gmail/labels/:labelId': 'write',
  'POST /api/v1/gmail/labels/:labelId/delete': 'write',
  // Legacy ChatGPT-compat verbs, uncatalogued.
  'PATCH /api/v1/gmail/messages/:messageId': 'write',
  'DELETE /api/v1/gmail/messages/:messageId': 'write',
};

/** What the session must carry for the rules to be looked up. */
export interface GmailRulesSession {
  instanceId?: string;
  email?: string;
}

/** The stored rules for this connection, or a refusal when they cannot be read (fail closed). */
export function gmailRulesFor(session: GmailRulesSession | undefined): Promise<GmailAccessRules | undefined> {
  return rulesFor<GmailAccessRules>(session?.instanceId, GMAIL_RULES_LABEL);
}

/** Per-connection key for the label cache. */
export function gmailCacheKey(session: GmailRulesSession | undefined): string | undefined {
  return session?.instanceId ?? session?.email;
}

/** True when any rule restricts which messages are visible. */
export function hasMessageRules(rules: GmailAccessRules | undefined): boolean {
  return normalizeKeyList(rules?.allowedLabels).length > 0 || normalizeKeyList(rules?.hiddenSenders).length > 0;
}

// ---------------------------------------------------------------------------
// Label resolution
// ---------------------------------------------------------------------------

const LABEL_CACHE_TTL_MS = 5 * 60 * 1000;
const labelCache = new Map<string, { at: number; labels: gmail_v1.Schema$Label[] }>();

/** For tests. */
export function clearGmailLabelCache(): void {
  labelCache.clear();
}

async function listLabels(
  gmail: gmail_v1.Gmail,
  cacheKey: string | undefined,
  fresh: boolean,
): Promise<{ labels: gmail_v1.Schema$Label[]; fromCache: boolean }> {
  if (!fresh && cacheKey) {
    const hit = labelCache.get(cacheKey);
    if (hit && Date.now() - hit.at < LABEL_CACHE_TTL_MS) return { labels: hit.labels, fromCache: true };
  }
  const response = await gmail.users.labels.list({ userId: 'me' });
  const labels = response.data.labels ?? [];
  if (cacheKey) labelCache.set(cacheKey, { at: Date.now(), labels });
  return { labels, fromCache: false };
}

/** Match allowlist entries to labels by ID or name, case-insensitively. Pure. */
export function matchLabelEntries(
  entries: readonly string[],
  labels: readonly gmail_v1.Schema$Label[],
): { ids: Set<string>; unmatched: string[] } {
  const ids = new Set<string>();
  const unmatched: string[] = [];
  for (const raw of entries) {
    const entry = String(raw ?? '').trim();
    if (!entry) continue;
    const want = entry.toLowerCase();
    const hits = labels.filter(l => l.id?.toLowerCase() === want || l.name?.toLowerCase() === want);
    if (hits.length === 0) unmatched.push(entry);
    for (const l of hits) if (l.id) ids.add(l.id);
  }
  return { ids, unmatched };
}

/** The rules resolved for message checks. `allowedLabelIds: null` means no label allowlist. */
export interface GmailRuleView {
  allowedLabelIds: Set<string> | null;
  hiddenSenders: string[];
}

/**
 * Resolve the rules into a view the message checks can use, or `null` when no
 * rule restricts which messages are visible. Throws AccessRuleDenied naming
 * any allowed-label entry that matches no label.
 */
export async function gmailRuleView(
  gmail: gmail_v1.Gmail,
  rules: GmailAccessRules | undefined,
  cacheKey: string | undefined,
): Promise<GmailRuleView | null> {
  if (!hasMessageRules(rules)) return null;
  const hiddenSenders = normalizeKeyList(rules?.hiddenSenders);
  const entries = (rules?.allowedLabels ?? []).map(e => String(e ?? '').trim()).filter(Boolean);
  if (entries.length === 0) return { allowedLabelIds: null, hiddenSenders };

  let listed = await listLabels(gmail, cacheKey, false);
  let match = matchLabelEntries(entries, listed.labels);
  if (match.unmatched.length && listed.fromCache) {
    // A label made a minute ago is not in the cached list yet.
    listed = await listLabels(gmail, cacheKey, true);
    match = matchLabelEntries(entries, listed.labels);
  }
  if (match.unmatched.length) {
    throw new AccessRuleDenied(
      `${GMAIL_RULES_LABEL}: the Allowed labels rule names ${match.unmatched.map(e => `"${e}"`).join(', ')}, ` +
        'which matches no label in this mailbox, so the call was refused rather than guess which mail it meant. ' +
        'Fix or remove the entry in the connection\'s Access Rules on the dashboard.',
      'not-allowed',
    );
  }
  return { allowedLabelIds: match.ids, hiddenSenders };
}

/** Rules + view in one step, for the read paths. */
export async function gmailViewFor(
  gmail: gmail_v1.Gmail,
  session: GmailRulesSession | undefined,
): Promise<GmailRuleView | null> {
  return gmailRuleView(gmail, await gmailRulesFor(session), gmailCacheKey(session));
}

// ---------------------------------------------------------------------------
// Message checks
// ---------------------------------------------------------------------------

/** Every address-shaped token in a From header, lowercased. */
export function senderAddresses(fromHeader: string | null | undefined): string[] {
  const tokens = String(fromHeader ?? '').match(/[^\s<>"'(),;:[\]]+@[^\s<>"'(),;:[\]]+/g) ?? [];
  return tokens.map(t => t.toLowerCase().replace(/\.+$/, ''));
}

/** True when the From header carries a hidden address or an address at a hidden @domain (or its subdomain). */
export function isHiddenSender(hiddenSenders: readonly string[], fromHeader: string | null | undefined): boolean {
  if (!hiddenSenders.length) return false;
  for (const address of senderAddresses(fromHeader)) {
    const domain = address.slice(address.lastIndexOf('@') + 1);
    for (const hidden of hiddenSenders) {
      if (hidden.startsWith('@')) {
        const d = hidden.slice(1);
        if (domain === d || domain.endsWith(`.${d}`)) return true;
      } else if (address === hidden) {
        return true;
      }
    }
  }
  return false;
}

function headerOf(msg: gmail_v1.Schema$Message, name: string): string | undefined {
  return msg.payload?.headers?.find(h => h.name?.toLowerCase() === name.toLowerCase())?.value ?? undefined;
}

export type HiddenReason = 'label' | 'sender';

/**
 * Why the rules hide this message, or null when it is visible. Needs the
 * message's labelIds and, when senders are hidden, its headers; a message
 * fetched without headers counts as hidden rather than assumed safe.
 */
export function messageHiddenBy(view: GmailRuleView | null, msg: gmail_v1.Schema$Message): HiddenReason | null {
  if (!view) return null;
  if (view.allowedLabelIds && !(msg.labelIds ?? []).some(id => view.allowedLabelIds!.has(id))) return 'label';
  if (view.hiddenSenders.length) {
    if (!msg.payload?.headers) return 'sender';
    if (isHiddenSender(view.hiddenSenders, headerOf(msg, 'From'))) return 'sender';
  }
  return null;
}

function hiddenMessageError(messageId: string, why: HiddenReason): AccessRuleDenied {
  const rule = why === 'label' ? 'it carries none of the allowed labels' : 'its sender is hidden';
  return new AccessRuleDenied(
    `${GMAIL_RULES_LABEL}: message ${messageId} is hidden by this connection's access rules (${rule}).`,
    'hidden',
  );
}

/** The headers the visibility check needs. */
export const VISIBILITY_HEADERS = ['From'];

/** Refuse a message the rules hide. Reads only its labels and From header. */
export async function assertMessageVisible(
  gmail: gmail_v1.Gmail,
  view: GmailRuleView | null,
  messageId: string,
): Promise<void> {
  if (!view) return;
  const res = await gmail.users.messages.get({
    userId: 'me', id: messageId, format: 'metadata', metadataHeaders: VISIBILITY_HEADERS,
  });
  const why = messageHiddenBy(view, res.data);
  if (why) throw hiddenMessageError(messageId, why);
}

const CHECK_BATCH = 10;

/** Refuse a batch write when any of its messages is hidden; nothing is changed. */
export async function assertMessagesVisible(
  gmail: gmail_v1.Gmail,
  view: GmailRuleView | null,
  messageIds: readonly string[],
): Promise<void> {
  if (!view) return;
  const hidden: string[] = [];
  for (let i = 0; i < messageIds.length; i += CHECK_BATCH) {
    const batch = messageIds.slice(i, i + CHECK_BATCH);
    const results = await Promise.all(batch.map(id => gmail.users.messages.get({
      userId: 'me', id, format: 'metadata', metadataHeaders: VISIBILITY_HEADERS,
    })));
    results.forEach((r, n) => { if (messageHiddenBy(view, r.data)) hidden.push(batch[n]); });
  }
  if (hidden.length) {
    const shown = hidden.slice(0, 10).join(', ') + (hidden.length > 10 ? `, and ${hidden.length - 10} more` : '');
    throw new AccessRuleDenied(
      `${GMAIL_RULES_LABEL}: ${hidden.length} of the ${messageIds.length} message(s) are hidden by this connection's ` +
        `access rules (${shown}), so nothing was changed.`,
      'hidden',
    );
  }
}

/** Split a fetched page into what the rules show and how many they hide. */
export function filterVisibleMessages<T extends gmail_v1.Schema$Message>(
  view: GmailRuleView | null,
  messages: readonly T[],
): { visible: T[]; hidden: number } {
  if (!view) return { visible: [...messages], hidden: 0 };
  const visible = messages.filter(m => !messageHiddenBy(view, m));
  return { visible, hidden: messages.length - visible.length };
}

/**
 * Narrow messages.list when it is exactly equivalent: labelIds is an AND, so
 * only a single allowed label can be pushed upstream. The post-filter still
 * runs.
 */
export function upstreamLabelIds(view: GmailRuleView | null): string[] | undefined {
  if (!view?.allowedLabelIds || view.allowedLabelIds.size !== 1) return undefined;
  return [...view.allowedLabelIds];
}

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------

/** Labels the rules let this connection see: all, or only the allowed ones. */
export function filterVisibleLabels<T extends gmail_v1.Schema$Label>(
  view: GmailRuleView | null,
  labels: readonly T[],
): { visible: T[]; hidden: number } {
  if (!view?.allowedLabelIds) return { visible: [...labels], hidden: 0 };
  const visible = labels.filter(l => !!l.id && view.allowedLabelIds!.has(l.id));
  return { visible, hidden: labels.length - visible.length };
}

function assertLabelAllowed(view: GmailRuleView | null, labelId: string): void {
  if (!view?.allowedLabelIds) return;
  if (!view.allowedLabelIds.has(labelId)) {
    throw new AccessRuleDenied(
      `${GMAIL_RULES_LABEL}: label ${labelId} is not one of this connection's allowed labels, so it cannot be changed here.`,
      'not-allowed',
    );
  }
}

/** getOrCreateLabel found an existing label: refuse it when the allowlist hides it. */
export function assertFoundLabelVisible(
  view: GmailRuleView | null,
  result: { label: gmail_v1.Schema$Label; created: boolean },
): void {
  if (result.created || !view?.allowedLabelIds) return;
  if (!result.label.id || !view.allowedLabelIds.has(result.label.id)) {
    throw new AccessRuleDenied(
      `${GMAIL_RULES_LABEL}: a label with that name exists but is not one of this connection's allowed labels.`,
      'hidden',
    );
  }
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/**
 * The one gate every write passes, on the MCP tools and the REST routes alike.
 * readOnly first (before any Gmail call), then the target checks: the message
 * or messages written must be visible, a label written must be allowed, and
 * filters are refused under any message rule because a filter acts on mail the
 * rules hide (it would archive, label or un-archive it unseen).
 *
 * Returns the resolved view so the caller can run post-checks
 * (getOrCreateLabel) without resolving twice.
 */
export async function guardGmailWrite(
  gmail: gmail_v1.Gmail,
  rules: GmailAccessRules | undefined,
  tool: string,
  args: Record<string, any>,
  cacheKey: string | undefined,
): Promise<GmailRuleView | null> {
  assertWriteAllowed(rules, GMAIL_RULES_LABEL, tool);
  if (GMAIL_TOOL_CLASS[tool] !== 'write') {
    // A programming error, not a user one: refuse rather than let an
    // unclassified op through unchecked.
    throw new AccessRuleDenied(`${GMAIL_RULES_LABEL}: "${tool}" is not a classified write.`, 'not-allowed');
  }
  if (!hasMessageRules(rules)) return null;

  if (tool === 'createFilter' || tool === 'deleteFilter') {
    throw new AccessRuleDenied(
      `${GMAIL_RULES_LABEL}: "${tool}" was refused because this connection has Allowed labels or Hidden senders rules, ` +
        'and a filter acts on incoming mail those rules hide. Change filters in Gmail itself, or clear those rules.',
      'not-allowed',
    );
  }
  if (tool === 'sendEmail' || tool === 'createLabel') return null;

  const view = await gmailRuleView(gmail, rules, cacheKey);
  switch (tool) {
    case 'draftEmail':
      if (args.replyToMessageId) await assertMessageVisible(gmail, view, String(args.replyToMessageId));
      break;
    case 'modifyEmail':
    case 'deleteEmail':
      await assertMessageVisible(gmail, view, String(args.messageId));
      break;
    case 'batchModifyEmails':
    case 'batchDeleteEmails':
      await assertMessagesVisible(gmail, view, (args.messageIds ?? []) as string[]);
      break;
    case 'updateLabel':
    case 'deleteLabel':
      assertLabelAllowed(view, String(args.labelId));
      break;
    case 'getOrCreateLabel':
      break; // checked on the result: assertFoundLabelVisible
    default:
      throw new AccessRuleDenied(`${GMAIL_RULES_LABEL}: "${tool}" has no target check.`, 'not-allowed');
  }
  return view;
}

/** Re-exported for the REST handlers in webServer.ts: 403 with the rule's own message. */
export { sendAccessDenied } from '../accessRules/core.js';

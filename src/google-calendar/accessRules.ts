// src/google-calendar/accessRules.ts
// Enforcement of the Google Calendar connection's access rules (fields in
// accessRulesSpec.ts): allowed calendars, free/busy only and read-only.
//
// Every MCP tool and REST endpoint goes through calendarReadGate or
// guardCalendarWrite, so the two surfaces cannot disagree. The policy:
//   - readOnly: every write refused first, before any Google call.
//   - freeBusyOnly: event reads return only start, end, the all-day flag,
//     status and transparency (busy/free); every write (create, update,
//     respond, delete) is refused; a free-text event search is refused too,
//     because which events match a word says what they are about.
//   - allowedCalendars: entries are calendar IDs, email addresses, `primary`,
//     or a calendar's name. They are resolved against calendarList.list
//     (cached 5 min per connection): `primary` matches the primary calendar
//     whether a call names it `primary` or by its real ID, a name matches a
//     calendar's summary case-insensitively, and an ID-shaped entry (it has an
//     @, as every calendar ID does) is kept literally even when it is not in
//     the calendar list, so a colleague's calendar can be allowed for
//     free/busy. A name-shaped entry that matches nothing refuses the call.
//     Calendar listings show only allowed calendars, and every event tool or
//     free/busy query naming another calendar is refused.

import type { calendar_v3 } from 'googleapis';
import { UserError } from 'fastmcp';

import { AccessRuleDenied, assertWriteAllowed, normalizeKeyList, rulesFor } from '../accessRules/core.js';

export const CALENDAR_RULES_LABEL = 'Google Calendar';

export interface CalendarAccessRules {
  allowedCalendars?: string[];
  freeBusyOnly?: boolean;
  readOnly?: boolean;
}

export type CalendarOpClass = 'read' | 'write' | 'exempt';

/**
 * Every tool the Calendar MCP server registers, classified. A test enumerates
 * the server's registered tools and fails on one missing here.
 */
export const CALENDAR_TOOL_CLASS: Readonly<Record<string, CalendarOpClass>> = {
  listCalendars: 'read',
  listEvents: 'read',
  queryFreeBusy: 'read',
  getEvent: 'read',
  createEvent: 'write',
  updateEvent: 'write',
  deleteEvent: 'write',
  // Shared helpers: they touch no calendar data.
  mintRestBearerForCurl: 'exempt',
  listRestEndpoints: 'exempt',
};

/**
 * Every Calendar REST endpoint, as `METHOD path` with Express params. A test
 * scans webServer.ts for routes behind requireCalendarApiKey and fails on one
 * missing here.
 */
export const CALENDAR_REST_CLASS: Readonly<Record<string, CalendarOpClass>> = {
  'GET /api/v1/calendars': 'read',
  'GET /api/v1/calendars/freebusy': 'read',
  'GET /api/v1/calendars/:calendarId/events': 'read',
  'GET /api/v1/calendars/:calendarId/events/:eventId': 'read',
  'POST /api/v1/calendars/:calendarId/events': 'write',
  'POST /api/v1/calendars/:calendarId/events/:eventId': 'write',
  'POST /api/v1/calendars/:calendarId/events/:eventId/cancel': 'write',
  // Legacy ChatGPT-compat verbs, uncatalogued.
  'PATCH /api/v1/calendars/:calendarId/events/:eventId': 'write',
  'DELETE /api/v1/calendars/:calendarId/events/:eventId': 'write',
};

export interface CalendarRulesSession {
  instanceId?: string;
  email?: string;
}

/** The stored rules for this connection, or a refusal when they cannot be read (fail closed). */
export function calendarRulesFor(session: CalendarRulesSession | undefined): Promise<CalendarAccessRules | undefined> {
  return rulesFor<CalendarAccessRules>(session?.instanceId, CALENDAR_RULES_LABEL);
}

export function calendarCacheKey(session: CalendarRulesSession | undefined): string | undefined {
  return session?.instanceId ?? session?.email;
}

// ---------------------------------------------------------------------------
// Calendar allowlist
// ---------------------------------------------------------------------------

const LIST_CACHE_TTL_MS = 5 * 60 * 1000;
const listCache = new Map<string, { at: number; items: calendar_v3.Schema$CalendarListEntry[] }>();

/** For tests. */
export function clearCalendarListCache(): void {
  listCache.clear();
}

async function listAllCalendars(
  calendar: calendar_v3.Calendar,
  cacheKey: string | undefined,
  fresh: boolean,
): Promise<{ items: calendar_v3.Schema$CalendarListEntry[]; fromCache: boolean }> {
  if (!fresh && cacheKey) {
    const hit = listCache.get(cacheKey);
    if (hit && Date.now() - hit.at < LIST_CACHE_TTL_MS) return { items: hit.items, fromCache: true };
  }
  const items: calendar_v3.Schema$CalendarListEntry[] = [];
  let pageToken: string | undefined;
  // Hidden calendars too, so an allowed calendar the user hid in the UI still matches.
  do {
    const res = await calendar.calendarList.list({ maxResults: 250, showHidden: true, pageToken });
    items.push(...(res.data.items ?? []));
    pageToken = res.data.nextPageToken ?? undefined;
  } while (pageToken);
  if (cacheKey) listCache.set(cacheKey, { at: Date.now(), items });
  return { items, fromCache: false };
}

/** The resolved allowlist: lowercased calendar IDs, plus the primary calendar's real ID. */
export interface CalendarScope {
  allowedIds: Set<string>;
  primaryId: string | null;
}

/** Resolve allowlist entries against the calendar list. Pure. */
export function resolveCalendarEntries(
  entries: readonly string[],
  items: readonly calendar_v3.Schema$CalendarListEntry[],
): CalendarScope & { unmatched: string[] } {
  const primaryId = items.find(i => i.primary)?.id ?? null;
  const allowedIds = new Set<string>();
  const unmatched: string[] = [];
  for (const raw of entries) {
    const entry = String(raw ?? '').trim();
    if (!entry) continue;
    const want = entry.toLowerCase();
    if (want === 'primary') {
      allowedIds.add('primary');
      if (primaryId) allowedIds.add(primaryId.toLowerCase());
      continue;
    }
    const hits = items.filter(i =>
      i.id?.toLowerCase() === want || i.summary?.toLowerCase() === want || i.summaryOverride?.toLowerCase() === want);
    for (const h of hits) if (h.id) allowedIds.add(h.id.toLowerCase());
    if (hits.length) continue;
    // An ID or email address names a calendar even when it is not in this
    // account's list (a colleague's, for free/busy); a bare name must match.
    if (want.includes('@')) allowedIds.add(want);
    else unmatched.push(entry);
  }
  return { allowedIds, primaryId, unmatched };
}

/**
 * The connection's calendar allowlist resolved to IDs, or `null` when none is
 * set. Throws AccessRuleDenied naming an entry that matches no calendar.
 */
export async function calendarScope(
  calendar: calendar_v3.Calendar,
  rules: CalendarAccessRules | undefined,
  cacheKey: string | undefined,
): Promise<CalendarScope | null> {
  const entries = (rules?.allowedCalendars ?? []).map(e => String(e ?? '').trim()).filter(Boolean);
  if (!entries.length) return null;
  let listed = await listAllCalendars(calendar, cacheKey, false);
  let resolved = resolveCalendarEntries(entries, listed.items);
  if (resolved.unmatched.length && listed.fromCache) {
    listed = await listAllCalendars(calendar, cacheKey, true);
    resolved = resolveCalendarEntries(entries, listed.items);
  }
  if (resolved.unmatched.length) {
    throw new AccessRuleDenied(
      `${CALENDAR_RULES_LABEL}: the Allowed calendars rule names ${resolved.unmatched.map(e => `"${e}"`).join(', ')}, ` +
        'which matches no calendar on this account, so the call was refused rather than guess. ' +
        'Use the calendar ID from Google Calendar settings, or fix the entry in the connection\'s Access Rules.',
      'not-allowed',
    );
  }
  return { allowedIds: resolved.allowedIds, primaryId: resolved.primaryId };
}

/** True when the scope allows this calendar, however it is addressed. */
export function isCalendarAllowed(scope: CalendarScope | null, calendarId: string | null | undefined): boolean {
  if (!scope) return true;
  const want = String(calendarId ?? '').trim().toLowerCase();
  if (!want) return false;
  if (scope.allowedIds.has(want)) return true;
  // `primary` and the primary calendar's real ID are the same calendar.
  if (want === 'primary') return !!scope.primaryId && scope.allowedIds.has(scope.primaryId.toLowerCase());
  if (scope.primaryId && want === scope.primaryId.toLowerCase()) return scope.allowedIds.has('primary');
  return false;
}

export function assertCalendarsAllowed(scope: CalendarScope | null, calendarIds: readonly string[]): void {
  const refused = calendarIds.filter(id => !isCalendarAllowed(scope, id));
  if (refused.length) {
    throw new AccessRuleDenied(
      `${CALENDAR_RULES_LABEL}: ${refused.map(id => `"${id}"`).join(', ')} ${refused.length === 1 ? 'is' : 'are'} not ` +
        'among this connection\'s allowed calendars, so the call was refused.',
      'not-allowed',
    );
  }
}

/** Calendar list entries the rules show, and how many they hide. */
export function filterVisibleCalendars<T extends calendar_v3.Schema$CalendarListEntry>(
  scope: CalendarScope | null,
  items: readonly T[],
): { visible: T[]; hidden: number } {
  if (!scope) return { visible: [...items], hidden: 0 };
  const visible = items.filter(i => isCalendarAllowed(scope, i.id));
  return { visible, hidden: items.length - visible.length };
}

// ---------------------------------------------------------------------------
// Gates
// ---------------------------------------------------------------------------

/** An upstream failure while applying the rules, said as such (not a raw stack). */
function rulesLookupFailed(error: any): never {
  if (error instanceof UserError) throw error;
  throw new UserError(
    `${CALENDAR_RULES_LABEL}: your calendar list could not be read to apply this connection's access rules ` +
      `(${error?.message || 'unknown error'}), so the call was refused.`,
  );
}

/**
 * Every read: load the rules (fail closed), resolve the allowlist and refuse
 * any calendar named that it does not allow. Returns the rules and scope so the
 * caller can filter listings and apply free/busy-only.
 */
export async function calendarReadGate(
  calendar: calendar_v3.Calendar,
  session: CalendarRulesSession | undefined,
  calendarIds: readonly string[],
): Promise<{ rules: CalendarAccessRules | undefined; scope: CalendarScope | null }> {
  const rules = await calendarRulesFor(session);
  let scope: CalendarScope | null;
  try {
    scope = await calendarScope(calendar, rules, calendarCacheKey(session));
  } catch (error) {
    rulesLookupFailed(error);
  }
  assertCalendarsAllowed(scope, calendarIds);
  return { rules, scope };
}

/** A free-text event search under free/busy only would reveal what events are about. */
export function assertSearchAllowed(rules: CalendarAccessRules | undefined, query: string | undefined): void {
  if (rules?.freeBusyOnly && query) {
    throw new AccessRuleDenied(
      `${CALENDAR_RULES_LABEL}: this connection is free/busy only, so searching events by text was refused ` +
        '(which events match a word tells what they are about). List the time range without a query.',
      'not-allowed',
    );
  }
}

/**
 * Every write: read-only first (before any Google call), then free/busy only
 * (which refuses creating, changing, answering and deleting events), then the
 * calendar allowlist.
 */
export async function guardCalendarWrite(
  calendar: calendar_v3.Calendar,
  session: CalendarRulesSession | undefined,
  tool: string,
  calendarId: string,
): Promise<void> {
  const rules = await calendarRulesFor(session);
  assertWriteAllowed(rules, CALENDAR_RULES_LABEL, tool);
  if (CALENDAR_TOOL_CLASS[tool] !== 'write') {
    throw new AccessRuleDenied(`${CALENDAR_RULES_LABEL}: "${tool}" is not a classified write.`, 'not-allowed');
  }
  if (rules?.freeBusyOnly) {
    throw new AccessRuleDenied(
      `${CALENDAR_RULES_LABEL}: this connection is free/busy only, so "${tool}" was refused. ` +
        'Creating, changing, answering and deleting events need Free/busy only turned off in the connection\'s Access Rules.',
      'not-allowed',
    );
  }
  if (!normalizeKeyList(rules?.allowedCalendars).length) return;
  let scope: CalendarScope | null;
  try {
    scope = await calendarScope(calendar, rules, calendarCacheKey(session));
  } catch (error) {
    rulesLookupFailed(error);
  }
  assertCalendarsAllowed(scope, [calendarId]);
}

// ---------------------------------------------------------------------------
// Free/busy only
// ---------------------------------------------------------------------------

/** All an event shows under free/busy only. */
export interface FreeBusyOnlyEvent {
  start: string | null;
  end: string | null;
  allDay: boolean;
  status: string | null;
  /** Google's transparency: `opaque` blocks time, `transparent` does not. */
  transparency: 'opaque' | 'transparent';
  showsAs: 'busy' | 'free';
}

/** Strip an event to its free/busy shape. No ID, title, people, place, links, recurrence or colours. */
export function freeBusyOnlyEvent(event: calendar_v3.Schema$Event): FreeBusyOnlyEvent {
  const transparency = event.transparency === 'transparent' ? 'transparent' : 'opaque';
  return {
    start: event.start?.dateTime || event.start?.date || null,
    end: event.end?.dateTime || event.end?.date || null,
    allDay: !event.start?.dateTime && !!event.start?.date,
    status: event.status || null,
    transparency,
    showsAs: transparency === 'transparent' ? 'free' : 'busy',
  };
}

export const FREE_BUSY_ONLY_NOTE =
  'Free/busy only: this connection\'s access rules hide event titles, descriptions, people, places and links.';

/** One line per event, for the MCP tools. */
export function formatFreeBusyOnlyEvent(e: FreeBusyOnlyEvent): string {
  return `${e.showsAs === 'busy' ? 'Busy' : 'Free'}: ${e.start ?? 'Unknown'} → ${e.end ?? 'Unknown'}` +
    `${e.allDay ? ' (all day)' : ''}${e.status ? ` [${e.status}]` : ''}`;
}

/** Re-exported for the REST handlers in webServer.ts: 403 with the rule's own message. */
export { sendAccessDenied } from '../accessRules/core.js';

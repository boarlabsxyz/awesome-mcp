# Google Calendar — notes for Claude

## Rules and limitations

### REST writes
- **Validate with `createEventSchema`, `updateEventSchema`, `deleteEventSchema`**; ops `performCreateEvent`/`performUpdateEvent`/`projectEvent` live here so webServer holds no second copy. Legacy `POST /api/v1/calendars/{id}/events` is unchanged (`openapiOperationId: createEvent`).
- **`performUpdateEvent` pre-reads with `events.get`** — `events.update` replaces the resource, so omitted fields would be cleared.
- **Update is a POST on the event path** (`updateCalendarEvent`; catalog is `GET | POST`), sharing a handler with the legacy PATCH.
- **`deleteEvent` is destructive, exposed with sign-off** as `POST .../events/{eventId}/cancel`.
- **`projectEvent` is a published contract** — keys may be added, never renamed or removed.

### RSVP (`myResponseStatus`)
- **No "set my response" endpoint; a partial `attendees` array replaces the list** — swap only the caller's row in the array `events.get` returned.
- **RSVP alone is an `events.patch` of `attendees` only** — a full update may 403 for a non-organiser. Reasoned, not verified live. Combined with other edits it uses the merge.
- **Find the caller by `self: true`, never by email** (aliases/groups). No `self` row → refuse, nothing written (adding it would self-invite).
- **Offer three values** — not `needsAction` (an un-answer).
- **Confirm from the event Google returned**, not the request.
- **`sendUpdates` defaults to `none`** — the organiser isn't told; description and response say so.
- `listEvents` renders `My response:` (incl. `needsAction (not answered yet)`); `getEvent` marks `— you`.
- **No ETag** — a concurrent write between read and write can be overwritten.

### Recurrence and guests (NOT exercised live)
- **`recurrence` requires `timeZone`** — refused locally; Google refuses a series without one.
- **`addAttendees`/`removeAttendees` merge into the list `events.get` returned** (`applyGuestChanges`, case-insensitive), keeping retained guests' rows as stored. Removing someone not on the event refuses the whole call. Guest edits apply before an RSVP in the same call.
- **The tool re-reads the stored guest list** and warns when it differs from what was asked (an address Google dropped).
- **REST create/update answer 400 for local refusals AND Google's own 400** (both were 500); 404/403 via `sendUpstreamError`.
- **Refused before writing:** an RSVP while removing yourself, and the same address in add and remove.

### Free/busy (NOT exercised live)
- **`queryFreeBusy` reports a calendar Google returned `errors` for — or omitted — as Unknown, never free** — an unreadable calendar is not an available one.
- **More than 50 ids is refused locally** — Google's per-query calendar limit. Empty ids and `timeMax <= timeMin` are refused too.
- **`groups` (group expansion) is not supported** — no `groupIds` parameter.
- **REST: `GET /api/v1/calendars/freebusy?calendarIds=a,b`** runs `performQueryFreeBusy`, the tool's op: request order, and an unread or omitted calendar is `busy: null` with its reasons in `errors`, never `[]`. Window and id-count refusals are 400 before Google is called.

### Access rules (`accessRules.ts`; UNVERIFIED against live Google Calendar)
- **Every tool and REST route is classified in `CALENDAR_TOOL_CLASS` / `CALENDAR_REST_CLASS`**, and `src/__tests__/google-calendar/accessRules.test.ts` fails on a registered tool or a `requireCalendarApiKey` route missing from them.
- **Reads go through `calendarReadGate`, writes through `guardCalendarWrite`**, on the MCP tools and the REST handlers alike. A write checks `readOnly` first (before any Google call), then free/busy only, then the calendar allowlist.
- **`allowedCalendars` resolves against `calendarList.list` (hidden calendars included, cached 5 min per connection)**: `primary` and the primary calendar's real ID are one calendar either way round; a name matches a summary case-insensitively; an ID-shaped entry (has an `@`) is kept literally even when not in the list, so a colleague can be allowed for free/busy. A name matching nothing refuses the call naming it.
- **Listings show only allowed calendars plus a hidden count; any event call or free/busy query naming another calendar is refused** (refused, not trimmed: the caller named it).
- **`freeBusyOnly` returns only start, end, all-day, status and transparency (`freeBusyOnlyEvent`)** — no ID, title, description, location, people, links, conference, recurrence or colour — on `listEvents`, `getEvent` and both REST reads (`freeBusyOnly: true` in the JSON). A text `query` is refused (which events match a word says what they are about), and every write, RSVP included, is refused.
- **Not covered:** calendar names and descriptions stay visible under free/busy only (they describe calendars, not events).

## Source Files

| File | Contains |
|------|----------|
| `src/google-calendar/server.ts` | Tool definitions; exported write schemas and ops |
| `src/google-calendar/accessRules.ts` | Access-rule enforcement: tool/route classification, calendar allowlist resolution, free/busy-only stripping, the read and write gates |
| `src/google-calendar/accessRulesSpec.ts` | The rule fields the dashboard shows and saves |

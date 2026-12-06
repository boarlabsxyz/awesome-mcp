// src/__tests__/google-calendar/accessRules.test.ts
// Google Calendar access rules: the pure resolution and stripping, then every
// MCP tool and the REST routes driven against a fake Calendar with rules
// stored on a real (file-store) connection.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it, before, beforeEach, mock } from 'node:test';
import request from 'supertest';

if (!process.env.GOOGLE_CREDENTIALS) {
  process.env.GOOGLE_CREDENTIALS = JSON.stringify({
    web: {
      client_id: 'test-client-id.apps.googleusercontent.com',
      client_secret: 'test-client-secret',
      redirect_uris: ['http://localhost:8080/auth/callback'],
    },
  });
}

const toolMap = new Map<string, { execute: (...a: any[]) => any; annotations?: any }>();
const FastMCPModule = await import('fastmcp');
const origAddTool = FastMCPModule.FastMCP.prototype.addTool;
FastMCPModule.FastMCP.prototype.addTool = function (tool: any) {
  toolMap.set(tool.name, tool);
  return origAddTool.call(this, tool);
};
await import('../../google-calendar/server.js');
FastMCPModule.FastMCP.prototype.addTool = origAddTool;

const { AccessRuleDenied } = await import('../../accessRules/core.js');
const {
  CALENDAR_TOOL_CLASS, CALENDAR_REST_CLASS, resolveCalendarEntries, isCalendarAllowed, freeBusyOnlyEvent,
  clearCalendarListCache,
} = await import('../../google-calendar/accessRules.js');
const { createWebOnlyApp } = await import('../../website/webServer.js');
const { createOrUpdateUser, getUserByGoogleId } = await import('../../userStore.js');
const { createMcpInstance, patchMcpInstanceProviderTokens, getMcpConnectionByInstanceId } = await import('../../mcpConnectionStore.js');
const { createUserSessionFromConnection } = await import('../../userSession.js');

const log = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };

const PRIMARY = 'me@example.com';
const TEAM = 'team@group.calendar.google.com';
const SECRET = 'secret@group.calendar.google.com';
const CALENDARS = [
  { id: PRIMARY, summary: 'Me', primary: true, accessRole: 'owner' },
  { id: TEAM, summary: 'Team', accessRole: 'writer' },
  { id: SECRET, summary: 'Secret', accessRole: 'owner' },
];

const EVENT = {
  id: 'evt1',
  summary: 'Layoff planning',
  description: 'Confidential',
  location: 'Board room',
  start: { dateTime: '2026-12-10T10:00:00Z' },
  end: { dateTime: '2026-12-10T11:00:00Z' },
  status: 'confirmed',
  transparency: 'opaque',
  htmlLink: 'https://calendar/evt1',
  hangoutLink: 'https://meet/abc',
  organizer: { email: 'ceo@example.com' },
  creator: { email: 'ceo@example.com' },
  attendees: [{ email: 'hr@example.com', responseStatus: 'accepted' }],
  recurrence: ['RRULE:FREQ=WEEKLY'],
  colorId: '5',
  conferenceData: { entryPoints: [{ uri: 'https://meet/abc', entryPointType: 'video' }] },
};

function fakeCalendar() {
  return {
    calendarList: { list: mock.fn(async () => ({ data: { items: CALENDARS } })) },
    events: {
      list: mock.fn(async () => ({ data: { items: [EVENT] } })),
      get: mock.fn(async () => ({ data: EVENT })),
      insert: mock.fn(async (p: any) => ({ data: { id: 'new', ...p.requestBody } })),
      update: mock.fn(async (p: any) => ({ data: { id: 'evt1', ...p.requestBody } })),
      patch: mock.fn(async (p: any) => ({ data: { id: 'evt1', ...p.requestBody } })),
      delete: mock.fn(async () => ({})),
    },
    freebusy: {
      query: mock.fn(async (p: any) => ({
        data: { calendars: Object.fromEntries(p.requestBody.items.map((i: any) => [i.id, { busy: [] }])) },
      })),
    },
  };
}
type FakeCalendar = ReturnType<typeof fakeCalendar>;

function writeCalls(c: FakeCalendar): number {
  return [c.events.insert, c.events.update, c.events.patch, c.events.delete].reduce((n, fn) => n + fn.mock.callCount(), 0);
}

const isDenied = (reason?: string) => (err: unknown) =>
  err instanceof AccessRuleDenied && (reason === undefined || (err as any).reason === reason);

const USER_ID = 9411;
const googleTokens = { access_token: 'a', refresh_token: 'r', scope: 'email', token_type: 'Bearer', expiry_date: Date.now() + 3_600_000 };
let instanceId = '';

async function setRules(rules: Record<string, unknown> | undefined): Promise<void> {
  await patchMcpInstanceProviderTokens(instanceId, { accessRules: rules });
  clearCalendarListCache();
}

let cal: FakeCalendar;
const run = (tool: string, args: Record<string, unknown> = {}) =>
  toolMap.get(tool)!.execute(args, { log, session: { instanceId, email: PRIMARY, googleCalendar: cal } });

before(async () => {
  instanceId = (await createMcpInstance(USER_ID, 'google-calendar', 'Work calendar', googleTokens as any, PRIMARY)).instanceId;
});
beforeEach(() => { cal = fakeCalendar(); });

// The schema defaults FastMCP would apply.
const LIST = { calendarId: 'primary', maxResults: 50, singleEvents: true };
const GET = { calendarId: 'primary', eventId: 'evt1' };

describe('calendar rules: pure resolution', () => {
  it('resolves primary, names (case-insensitive) and ID-shaped entries, and reports unmatched names', () => {
    const r = resolveCalendarEntries(['primary', 'team', 'colleague@x.com', 'Nope'], CALENDARS);
    assert.equal(r.primaryId, PRIMARY);
    assert.ok(r.allowedIds.has(PRIMARY) && r.allowedIds.has('primary') && r.allowedIds.has(TEAM));
    assert.ok(r.allowedIds.has('colleague@x.com'));
    assert.ok(!r.allowedIds.has(SECRET));
    assert.deepEqual(r.unmatched, ['Nope']);
  });

  it('treats primary and the primary calendar\'s real ID as one calendar', () => {
    const byId = resolveCalendarEntries([PRIMARY.toUpperCase()], CALENDARS);
    assert.equal(isCalendarAllowed(byId, 'primary'), true);
    const byAlias = resolveCalendarEntries(['primary'], CALENDARS);
    assert.equal(isCalendarAllowed(byAlias, PRIMARY), true);
    assert.equal(isCalendarAllowed(byAlias, SECRET), false);
    assert.equal(isCalendarAllowed(null, SECRET), true);
  });

  it('strips an event to its free/busy shape', () => {
    assert.deepEqual(freeBusyOnlyEvent(EVENT as any), {
      start: '2026-12-10T10:00:00Z', end: '2026-12-10T11:00:00Z', allDay: false,
      status: 'confirmed', transparency: 'opaque', showsAs: 'busy',
    });
    const allDay = freeBusyOnlyEvent({ start: { date: '2026-12-10' }, end: { date: '2026-12-11' }, transparency: 'transparent' });
    assert.equal(allDay.allDay, true);
    assert.equal(allDay.showsAs, 'free');
  });
});

describe('calendar rules: every tool and REST endpoint is classified', () => {
  it('classifies every registered MCP tool, and nothing that is not registered', () => {
    assert.deepEqual([...toolMap.keys()].filter(t => !(t in CALENDAR_TOOL_CLASS)), [], 'unclassified tools');
    assert.deepEqual(Object.keys(CALENDAR_TOOL_CLASS).filter(t => !toolMap.has(t)), [], 'classified but not registered');
    for (const [name, cls] of Object.entries(CALENDAR_TOOL_CLASS)) {
      if (cls !== 'exempt') assert.equal(toolMap.get(name)!.annotations?.readOnlyHint, cls === 'read', name);
    }
  });

  it('classifies every Calendar route webServer.ts registers', () => {
    const src = readFileSync(new URL('../../website/webServer.ts', import.meta.url), 'utf8');
    const routes = [...src.matchAll(/app\.(get|post|patch|delete)\('([^']+)',\s*requireCalendarApiKey/g)]
      .map(m => `${m[1].toUpperCase()} ${m[2]}`);
    assert.deepEqual(routes.filter(r => !(r in CALENDAR_REST_CLASS)), [], 'unclassified REST routes');
    assert.deepEqual(Object.keys(CALENDAR_REST_CLASS).filter(r => !routes.includes(r)), [], 'classified but not registered');
  });
});

describe('calendar rules: allowed calendars', () => {
  before(() => setRules({ allowedCalendars: ['primary', 'TEAM'] }));

  it('lists only allowed calendars, with the hidden count', async () => {
    const out: string = await run('listCalendars', { showHidden: false });
    assert.match(out, /Found 2 calendar/);
    assert.doesNotMatch(out, /Secret/);
    assert.match(out, /1 result hidden by this connection's access rules/);
  });

  it('allows the primary calendar by alias and by real ID, and the team calendar', async () => {
    await run('listEvents', LIST);
    await run('listEvents', { ...LIST, calendarId: PRIMARY });
    await run('getEvent', { ...GET, calendarId: TEAM });
    assert.equal(cal.events.list.mock.callCount(), 2);
    assert.equal(cal.events.get.mock.callCount(), 1);
  });

  it('refuses events, free/busy and writes on any other calendar', async () => {
    await assert.rejects(run('listEvents', { ...LIST, calendarId: SECRET }), isDenied('not-allowed'));
    await assert.rejects(run('getEvent', { ...GET, calendarId: SECRET }), isDenied('not-allowed'));
    await assert.rejects(run('queryFreeBusy', { calendarIds: ['primary', SECRET] }), isDenied('not-allowed'));
    await assert.rejects(run('createEvent', {
      calendarId: SECRET, summary: 's', startDateTime: '2026-12-10T10:00:00Z', endDateTime: '2026-12-10T11:00:00Z',
      addGoogleMeet: false, sendUpdates: 'none',
    }), isDenied('not-allowed'));
    await assert.rejects(run('deleteEvent', { calendarId: SECRET, eventId: 'evt1', sendUpdates: 'none' }), isDenied('not-allowed'));
    assert.equal(cal.events.list.mock.callCount() + cal.events.get.mock.callCount() + cal.freebusy.query.mock.callCount(), 0);
    assert.equal(writeCalls(cal), 0);
  });

  it('runs free/busy and writes on allowed calendars', async () => {
    await run('queryFreeBusy', { calendarIds: ['primary', TEAM] });
    await run('deleteEvent', { calendarId: TEAM, eventId: 'evt1', sendUpdates: 'none' });
    assert.equal(cal.freebusy.query.mock.callCount(), 1);
    assert.equal(cal.events.delete.mock.callCount(), 1);
  });
});

describe('calendar rules: an allowed calendar name that matches nothing', () => {
  before(() => setRules({ allowedCalendars: ['Holidays'] }));

  it('refuses rather than guess, naming the entry', async () => {
    await assert.rejects(run('listEvents', LIST), (err: any) => isDenied('not-allowed')(err) && /"Holidays"/.test(err.message));
    assert.equal(cal.events.list.mock.callCount(), 0);
  });
});

describe('calendar rules: free/busy only', () => {
  before(() => setRules({ freeBusyOnly: true }));

  const LEAKS = /Layoff|Confidential|Board room|hr@example|ceo@example|calendar\/evt1|meet\/abc|RRULE|evt1/;

  it('lists events as busy/free time only', async () => {
    const out: string = await run('listEvents', LIST);
    assert.match(out, /Busy: 2026-12-10T10:00:00Z → 2026-12-10T11:00:00Z/);
    assert.doesNotMatch(out, LEAKS);
  });

  it('gets an event as busy/free time only', async () => {
    const out: string = await run('getEvent', GET);
    assert.match(out, /Busy/);
    assert.doesNotMatch(out, LEAKS);
  });

  it('refuses a text search, which would reveal what events are about', async () => {
    await assert.rejects(run('listEvents', { ...LIST, query: 'layoff' }), isDenied('not-allowed'));
    assert.equal(cal.events.list.mock.callCount(), 0);
  });

  it('refuses creating, changing, answering and deleting events', async () => {
    await assert.rejects(run('createEvent', {
      calendarId: 'primary', summary: 's', startDateTime: '2026-12-10T10:00:00Z', endDateTime: '2026-12-10T11:00:00Z',
      addGoogleMeet: false, sendUpdates: 'none',
    }), isDenied('not-allowed'));
    await assert.rejects(run('updateEvent', { ...GET, myResponseStatus: 'accepted', addGoogleMeet: false, sendUpdates: 'none' }), isDenied('not-allowed'));
    await assert.rejects(run('deleteEvent', { ...GET, sendUpdates: 'none' }), isDenied('not-allowed'));
    assert.equal(writeCalls(cal) + cal.events.get.mock.callCount(), 0);
  });
});

describe('calendar rules: read-only', () => {
  before(() => setRules({ readOnly: true, allowedCalendars: ['primary'] }));

  const SAMPLE_ARGS: Record<string, Record<string, unknown>> = {
    createEvent: { calendarId: 'primary', summary: 's', startDateTime: '2026-12-10T10:00:00Z', endDateTime: '2026-12-10T11:00:00Z', addGoogleMeet: false, sendUpdates: 'none' },
    updateEvent: { ...GET, summary: 'x', addGoogleMeet: false, sendUpdates: 'none' },
    deleteEvent: { ...GET, sendUpdates: 'none' },
  };

  it('refuses every write tool before any Google call', async () => {
    const writes = Object.entries(CALENDAR_TOOL_CLASS).filter(([, c]) => c === 'write').map(([t]) => t);
    assert.deepEqual(writes.sort(), Object.keys(SAMPLE_ARGS).sort());
    for (const tool of writes) await assert.rejects(run(tool, SAMPLE_ARGS[tool]), isDenied('read-only'), tool);
    assert.equal(writeCalls(cal) + cal.events.get.mock.callCount() + cal.calendarList.list.mock.callCount(), 0);
  });

  it('still reads', async () => {
    const out: string = await run('getEvent', GET);
    assert.match(out, /Layoff planning/);
  });
});

describe('calendar rules: REST routes', () => {
  const app = createWebOnlyApp();
  let bearer = '';
  let restCal: FakeCalendar;
  const auth = () => ({ Authorization: `Bearer ${bearer}` });

  before(async () => {
    const created = await createOrUpdateUser({ email: 'cal-rules@example.com', googleId: 'g-cal-rules', name: 'R' }, googleTokens as any);
    bearer = created.apiKey;
    const user = (await getUserByGoogleId('g-cal-rules'))!;
    (user as any).id = USER_ID + 1;
    const conn = await createMcpInstance(USER_ID + 1, 'google-calendar', 'REST calendar', googleTokens as any, null);
    const s = createUserSessionFromConnection(user, (await getMcpConnectionByInstanceId(conn.instanceId))!, 'id', 'secret');
    restCal = fakeCalendar();
    (s as any).googleCalendar = restCal;
    instanceId = conn.instanceId;
  });

  it('lists only allowed calendars with hiddenByRules, and refuses other calendars with 403', async () => {
    await setRules({ allowedCalendars: ['primary'] });
    const list = await request(app).get('/api/v1/calendars').set(auth());
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.deepEqual(list.body.calendars.map((c: any) => c.id), [PRIMARY]);
    assert.equal(list.body.hiddenByRules, 2);

    for (const path of [
      `/api/v1/calendars/${encodeURIComponent(SECRET)}/events`,
      `/api/v1/calendars/${encodeURIComponent(SECRET)}/events/evt1`,
      `/api/v1/calendars/freebusy?calendarIds=primary,${encodeURIComponent(SECRET)}`,
    ]) {
      const res = await request(app).get(path).set(auth());
      assert.equal(res.status, 403, `${path}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.reason, 'not-allowed');
    }
    const ok = await request(app).get('/api/v1/calendars/primary/events').set(auth());
    assert.equal(ok.status, 200);
  });

  it('strips events under free/busy only and refuses a text search', async () => {
    await setRules({ freeBusyOnly: true });
    const list = await request(app).get('/api/v1/calendars/primary/events').set(auth());
    assert.equal(list.status, 200);
    assert.equal(list.body.freeBusyOnly, true);
    assert.deepEqual(list.body.events, [freeBusyOnlyEvent(EVENT as any)]);
    const one = await request(app).get('/api/v1/calendars/primary/events/evt1').set(auth());
    assert.equal(one.status, 200);
    assert.doesNotMatch(JSON.stringify(one.body), /Layoff|Confidential|hr@example|evt1/);
    const search = await request(app).get('/api/v1/calendars/primary/events?query=layoff').set(auth());
    assert.equal(search.status, 403);
  });

  it('read-only refuses every REST write with 403 before Google is called', async () => {
    await setRules({ readOnly: true });
    const before = writeCalls(restCal) + restCal.events.get.mock.callCount();
    const event = { summary: 's', startDateTime: '2026-12-10T10:00:00Z', endDateTime: '2026-12-10T11:00:00Z' };
    const calls = [
      request(app).post('/api/v1/calendars/primary/events').set(auth()).send(event),
      request(app).post('/api/v1/calendars/primary/events/evt1').set(auth()).send({ summary: 'x' }),
      request(app).patch('/api/v1/calendars/primary/events/evt1').set(auth()).send({ summary: 'x' }),
      request(app).post('/api/v1/calendars/primary/events/evt1/cancel').set(auth()).send({}),
      request(app).delete('/api/v1/calendars/primary/events/evt1').set(auth()),
    ];
    for (const call of calls) {
      const res = await call;
      assert.equal(res.status, 403, JSON.stringify(res.body));
      assert.equal(res.body.reason, 'read-only');
    }
    assert.equal(writeCalls(restCal) + restCal.events.get.mock.callCount(), before);
  });
});

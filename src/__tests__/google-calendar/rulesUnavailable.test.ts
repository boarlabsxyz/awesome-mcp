// src/__tests__/google-calendar/rulesUnavailable.test.ts
// An unreadable rule store refuses every Calendar tool, reads included: a
// free/busy-only rule must not silently vanish because the store blipped. The
// file store is made unreadable before its first load, so this file runs in
// its own process (node --test isolates files).
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

writeFileSync(join(process.env.DATA_DIR!, 'mcp-connections.json'), '{ not json');

const toolMap = new Map<string, { execute: (...a: any[]) => any }>();
const FastMCPModule = await import('fastmcp');
const origAddTool = FastMCPModule.FastMCP.prototype.addTool;
FastMCPModule.FastMCP.prototype.addTool = function (tool: any) {
  toolMap.set(tool.name, tool);
  return origAddTool.call(this, tool);
};
await import('../../google-calendar/server.js');
FastMCPModule.FastMCP.prototype.addTool = origAddTool;
const { AccessRuleDenied } = await import('../../accessRules/core.js');
const { CALENDAR_TOOL_CLASS } = await import('../../google-calendar/accessRules.js');

const log = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };

describe('calendar rules: unreadable rule store', () => {
  it('refuses every read and write tool before Google is called', async () => {
    let calls = 0;
    const calendar: any = new Proxy({}, {
      get: (_t, k) => (k === 'then' ? undefined : new Proxy({}, { get: () => async () => { calls++; return { data: {} }; } })),
    });
    const session = { instanceId: 'inst-unreadable', email: 'me@example.com', googleCalendar: calendar };
    const args = {
      calendarId: 'primary', calendarIds: ['primary'], eventId: 'e1', summary: 's', showHidden: false,
      startDateTime: '2026-12-10T10:00:00Z', endDateTime: '2026-12-10T11:00:00Z', addGoogleMeet: false, sendUpdates: 'none',
    };
    for (const [tool, cls] of Object.entries(CALENDAR_TOOL_CLASS)) {
      if (cls === 'exempt') continue;
      await assert.rejects(
        toolMap.get(tool)!.execute(args, { log, session }),
        (err: unknown) => err instanceof AccessRuleDenied && (err as any).reason === 'rules-unavailable',
        tool,
      );
    }
    assert.equal(calls, 0);
  });
});

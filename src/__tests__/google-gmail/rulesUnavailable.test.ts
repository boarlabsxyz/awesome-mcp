// src/__tests__/google-gmail/rulesUnavailable.test.ts
// An unreadable rule store refuses every Gmail tool, reads included: rules
// that hide senders must not silently vanish because the store blipped. The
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
await import('../../google-gmail/server.js');
FastMCPModule.FastMCP.prototype.addTool = origAddTool;
const { AccessRuleDenied } = await import('../../accessRules/core.js');
const { GMAIL_TOOL_CLASS } = await import('../../google-gmail/accessRules.js');

const log = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };

describe('gmail rules: unreadable rule store', () => {
  it('refuses every read and write tool before Gmail is called', async () => {
    // Any path into the client is a function that counts its calls.
    let calls = 0;
    const deep = (): any => new Proxy(function () {}, {
      get: (_t, k) => (k === 'then' ? undefined : deep()),
      apply: () => { calls++; return Promise.resolve({ data: {} }); },
    });
    const gmail = deep();
    const session = { instanceId: 'inst-unreadable', email: 'me@example.com', googleGmail: gmail };
    for (const [tool, cls] of Object.entries(GMAIL_TOOL_CLASS)) {
      if (cls === 'exempt') continue;
      await assert.rejects(
        toolMap.get(tool)!.execute({ messageId: 'm1', messageIds: ['m1'], labelId: 'L', filterId: 'f', name: 'n', query: 'q', to: 'a@b.com', subject: 's', body: 'b' }, { log, session }),
        (err: unknown) => err instanceof AccessRuleDenied && (err as any).reason === 'rules-unavailable',
        tool,
      );
    }
    assert.equal(calls, 0);
  });
});

import assert from 'node:assert/strict';
import { describe, it, beforeEach, afterEach } from 'node:test';
import { UserError } from 'fastmcp';
import { wrapWithSensitiveScan, ELICIT_TIMEOUT_MS } from '../../sensitiveScan/guard.js';
import { hookSession, captureCallContext } from '../../sensitiveScan/requestContext.js';
import { instrumentServer } from '../../usage/instrumentServer.js';
import { setSetting, __resetInstanceSettingsForTests } from '../../instanceSettings.js';
import { __setUsagePoolForTests, __resetUsageBufferForTests } from '../../usage/usageStore.js';

const GH = 'ghp_' + 'Q1w2E3r4T5y6U7i8O9p0';
const DOC = `Deploy notes. Use token ${GH} for the CI.`;
const context = { session: { userId: 1, instanceId: 'i-1' }, sessionId: 's-1' };

let savedUrl: string | undefined;
beforeEach(async () => {
  __resetInstanceSettingsForTests();
  // Pattern pass only: no model in unit tests.
  savedUrl = process.env.SENSITIVE_SCAN_LLM_URL;
  delete process.env.SENSITIVE_SCAN_LLM_URL;
  __resetUsageBufferForTests();
  __setUsagePoolForTests({ query: () => new Promise(() => {}) });
});
afterEach(() => {
  __resetInstanceSettingsForTests();
  if (savedUrl !== undefined) process.env.SENSITIVE_SCAN_LLM_URL = savedUrl;
  __setUsagePoolForTests(null);
  __resetUsageBufferForTests();
});

const enable = (exemptTools: string[] = []) => setSetting('sensitiveScan', { enabled: true, exemptTools }, 'admin@test');

/**
 * A stand-in SDK session. `answer` is what the client's dialog returns (or
 * throws). `hooked` runs calls through the real tools/call hook, so the
 * elicitation goes via `extra.sendRequest` like it does live.
 */
function harness(opts: { caps?: any; answer?: () => any; hooked?: boolean; signal?: AbortSignal } = {}) {
  const sent: Array<{ via: string; params: any; options: any }> = [];
  const answer = opts.answer ?? (() => ({ action: 'accept', content: { choice: 'redacted' } }));
  const sdk = {
    _requestHandlers: new Map<string, any>(),
    getClientCapabilities: () => opts.caps ?? { elicitation: { form: {} } },
    elicitInput: async (params: any, options: any) => {
      sent.push({ via: 'elicitInput', params, options });
      return answer();
    },
  };
  const server = { sessions: [{ sessionId: 's-1', server: sdk }] };
  const run = async (tool: any) => {
    const wrapped = wrapWithSensitiveScan(tool, 'google-docs', server);
    if (!opts.hooked) return wrapped.execute({}, context);
    sdk._requestHandlers.set('tools/call', () => wrapped.execute({}, context));
    assert.equal(hookSession({ server: sdk }), true);
    const extra = {
      requestId: 7,
      signal: opts.signal ?? new AbortController().signal,
      sendRequest: async (request: any, schema: any, options: any) => {
        sent.push({ via: 'sendRequest', params: request.params, options });
        return schema.parse(await answer());
      },
    };
    return sdk._requestHandlers.get('tools/call')({ method: 'tools/call' }, extra);
  };
  return { run, sent };
}

const textOf = (result: any): string =>
  typeof result === 'string' ? result : result.content.map((c: any) => c.text ?? '').join('\n');

describe('sensitive scan: off', () => {
  it('returns the very same result and rethrows the very same error', async () => {
    const result = { content: [{ type: 'text', text: DOC }] };
    const { run, sent } = harness();
    assert.equal(await run({ name: 'readGoogleDoc', execute: async () => result }), result);
    const thrown = new UserError(`bad ${GH}`);
    await assert.rejects(run({ name: 'readGoogleDoc', execute: async () => { throw thrown; } }), (e: any) => e === thrown && e.message.includes(GH));
    assert.equal(sent.length, 0);
  });
});

describe('sensitive scan: on', () => {
  beforeEach(() => enable());

  it('passes a clean result through untouched', async () => {
    const result = 'Nothing secret here.';
    const { run, sent } = harness();
    assert.equal(await run({ name: 'readGoogleDoc', execute: async () => result }), result);
    assert.equal(sent.length, 0);
  });

  it('asks on the call\'s own stream, with types and counts but never the value', async () => {
    const { run, sent } = harness({ hooked: true });
    await run({ name: 'readGoogleDoc', execute: async () => DOC });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].via, 'sendRequest');
    assert.equal(sent[0].options.timeout, ELICIT_TIMEOUT_MS);
    assert.match(sent[0].params.message, /readGoogleDoc.*1 secret: 1 github token/);
    assert.ok(!JSON.stringify(sent[0].params).includes(GH));
    assert.deepEqual(sent[0].params.requestedSchema.properties.choice.enum, ['deny', 'redacted', 'full']);
  });

  it('"full" returns the original result', async () => {
    const { run } = harness({ hooked: true, answer: () => ({ action: 'accept', content: { choice: 'full' } }) });
    assert.equal(await run({ name: 'readGoogleDoc', execute: async () => DOC }), DOC);
  });

  it('"redacted" masks the value and notes why, keeping the content', async () => {
    const { run } = harness({ hooked: true });
    const text = textOf(await run({ name: 'readGoogleDoc', execute: async () => DOC }));
    assert.ok(!text.includes(GH));
    assert.match(text, /Use token \[REDACTED GITHUB_TOKEN #1\] for the CI\./);
    assert.match(text, /at the user's choice/);
    assert.match(text, /Only pattern matching ran/);
  });

  for (const [label, answer] of [
    ['"deny"', () => ({ action: 'accept', content: { choice: 'deny' } })],
    ['a declined dialog', () => ({ action: 'decline' })],
    ['a cancelled dialog', () => ({ action: 'cancel' })],
    ['an unanswered dialog (timeout)', () => { throw Object.assign(new Error('Request timed out'), { code: -32001 }); }],
  ] as const) {
    it(`${label} withholds the content and says what kind of secret was found`, async () => {
      const { run } = harness({ hooked: true, answer });
      const text = textOf(await run({ name: 'readGoogleDoc', execute: async () => DOC }));
      assert.match(text, /The user declined to release this result: it contained 1 secret \(1 github token\)/);
      assert.ok(!text.includes(GH));
      assert.ok(!text.includes('Deploy notes'));
    });
  }

  it('a client that gives up on the call while the dialog is open counts as deny, not a failure', async () => {
    const abort = new AbortController();
    const { run } = harness({
      hooked: true,
      signal: abort.signal,
      answer: () => { abort.abort(new Error('client timeout')); throw new Error('client timeout'); },
    });
    const text = textOf(await run({ name: 'readGoogleDoc', execute: async () => DOC }));
    assert.match(text, /The user declined to release this result/);
    assert.ok(!text.includes(GH));
  });

  it('a client without elicitation gets the masked content, never the value', async () => {
    const { run, sent } = harness({ caps: {} });
    const text = textOf(await run({ name: 'readGoogleDoc', execute: async () => DOC }));
    assert.equal(sent.length, 0);
    assert.ok(!text.includes(GH));
    assert.match(text, /cannot show a confirmation dialog/);
  });

  it('a dialog that fails to show falls back to masked', async () => {
    const { run } = harness({ hooked: true, answer: () => { throw new Error('Method not found'); } });
    const text = textOf(await run({ name: 'readGoogleDoc', execute: async () => DOC }));
    assert.ok(!text.includes(GH));
    assert.match(text, /could not be shown/);
  });

  it('without the hook, asks through the session found by sessionId', async () => {
    const { run, sent } = harness({ hooked: false, answer: () => ({ action: 'accept', content: { choice: 'full' } }) });
    assert.equal(await run({ name: 'readGoogleDoc', execute: async () => DOC }), DOC);
    assert.equal(sent[0].via, 'elicitInput');
  });

  it('masks text items of a content result and leaves images alone', async () => {
    const image = { type: 'image', data: 'AAAA', mimeType: 'image/png' };
    const { run } = harness({ caps: {} });
    const result = await run({ name: 'getAttachment', execute: async () => ({ content: [{ type: 'text', text: DOC }, image] }) });
    assert.equal(result.content.length, 3);
    assert.match(result.content[0].text, /^\[sensitive-scan\]/);
    assert.ok(!result.content[1].text.includes(GH));
    assert.deepEqual(result.content[2], image);
  });

  it('masks a thrown error in place, keeping the same error object and its code', async () => {
    const thrown = Object.assign(new UserError(`Upstream said: invalid ${GH}`), { code: 404 });
    const { run } = harness();
    await assert.rejects(run({ name: 'readGoogleDoc', execute: async () => { throw thrown; } }), (e: any) => {
      assert.equal(e, thrown);
      assert.equal(e.code, 404);
      assert.ok(!e.message.includes(GH));
      assert.ok(!String(e.stack).includes(GH));
      return true;
    });
  });

  it('never scans mintRestBearerForCurl, whose output is a token by design', async () => {
    const { run, sent } = harness({ caps: {} });
    assert.equal(await run({ name: 'mintRestBearerForCurl', execute: async () => DOC }), DOC);
    assert.equal(sent.length, 0);
  });

  it('skips the tools the admin exempted', async () => {
    await enable(['readGoogleDoc']);
    const { run } = harness({ caps: {} });
    assert.equal(await run({ name: 'readGoogleDoc', execute: async () => DOC }), DOC);
  });
});

describe('sensitive scan wiring', () => {
  it('instrumentServer applies the scan to every registered tool', async () => {
    await enable();
    const tools: any[] = [];
    const server = instrumentServer({ addTool: (t: any) => tools.push(t), addTools: (l: any[]) => tools.push(...l) } as any, 'slack');
    server.addTool({ name: 'readChannelHistory', execute: async () => DOC } as any);
    server.addTools([{ name: 'searchMessages', execute: async () => DOC }] as any);
    for (const tool of tools) assert.ok(!textOf(await tool.execute({}, context)).includes(GH));
  });

  it('captureCallContext hooks each session on connect, and tolerates stand-ins without `on`', () => {
    captureCallContext({});
    let listener: any;
    captureCallContext({ on: (event: string, fn: any) => { if (event === 'connect') listener = fn; } });
    const sdk = { _requestHandlers: new Map([['tools/call', () => 'x']]) };
    const original = sdk._requestHandlers.get('tools/call');
    listener({ session: { server: sdk } });
    assert.notEqual(sdk._requestHandlers.get('tools/call'), original);
    // Idempotent: a second hook does not wrap twice.
    const once = sdk._requestHandlers.get('tools/call');
    assert.equal(hookSession({ server: sdk }), true);
    assert.equal(sdk._requestHandlers.get('tools/call'), once);
  });
});

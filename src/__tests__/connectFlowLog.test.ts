import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import { logSafe, redirectUriForLog, pathForLog, logConnectRejection } from '../website/connectFlowLog.js';

const fakeReq = (ua?: string, ip = '203.0.113.7') => ({
  get: (name: string) => (name.toLowerCase() === 'user-agent' ? ua : undefined),
  ip,
}) as any;

describe('connectFlowLog', () => {
  it('logSafe strips control characters so a value cannot forge a log line', () => {
    assert.equal(logSafe('Muse\n[oauth-proxy] Issuing auth code for admin'), 'Muse [oauth-proxy] Issuing auth code for admin');
    assert.equal(logSafe('a\r\n\tb'), 'a b');
  });

  it('logSafe caps length and marks empty values', () => {
    assert.equal(logSafe('x'.repeat(300)).length, 201);
    assert.equal(logSafe(undefined), '-');
    assert.equal(logSafe(''), '-');
  });

  it('redirectUriForLog keeps origin and path, drops query and fragment', () => {
    assert.equal(redirectUriForLog('https://agent.meta.ai/oauth/cb?session=secret#frag'), 'https://agent.meta.ai/oauth/cb');
    assert.equal(redirectUriForLog('muse://oauth/cb?x=1'), 'muse://oauth/cb');
    assert.equal(redirectUriForLog('not a url'), 'unparseable');
    assert.equal(redirectUriForLog(undefined), '-');
  });

  it('pathForLog hides the instance id, which is a credential', () => {
    assert.equal(pathForLog({ baseUrl: '/mcp', path: '/inst-secret-123' }), '/mcp/…');
    assert.equal(pathForLog({ baseUrl: '/mcp', path: '/' }), '/mcp');
    assert.equal(pathForLog({ baseUrl: '', path: '/sse' }), '/sse');
  });

  it('logConnectRejection writes one line with reason, fields, user agent and ip', () => {
    const spy = mock.method(console, 'error', () => {});
    try {
      logConnectRejection('[oauth-proxy] /authorize', fakeReq('Muse/2.1 (iPhone)'), 'unknown_client', { client_id: 'abc' });
      assert.equal(spy.mock.callCount(), 1);
      assert.equal(
        spy.mock.calls[0].arguments[0],
        '[oauth-proxy] /authorize rejected: unknown_client client_id=abc ua="Muse/2.1 (iPhone)" ip=203.0.113.7',
      );
    } finally {
      spy.mock.restore();
    }
  });

  it('logConnectRejection marks a missing user agent', () => {
    const spy = mock.method(console, 'error', () => {});
    try {
      logConnectRejection('[mcp-only-auth]', fakeReq(undefined), 'missing_authorization');
      assert.equal(spy.mock.calls[0].arguments[0], '[mcp-only-auth] rejected: missing_authorization ua="-" ip=203.0.113.7');
    } finally {
      spy.mock.restore();
    }
  });
});

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { runCredentialResetIfRequested, keptSettings, CREDENTIAL_RESET_ENV } from '../credentialReset.js';
import { openJson } from '../util/secretBox.js';

/**
 * A pool whose one client records every query and answers the few SELECTs the
 * reset makes from in-memory rows, so the test can check exactly what was
 * written without a database.
 */
function fakePool(opts: { applied?: string[]; users?: number[]; connections?: any[] } = {}) {
  const applied = new Set(opts.applied ?? []);
  const queries: { sql: string; params?: any[] }[] = [];
  const connectionWrites = new Map<number, { google: any; provider: any }>();
  let released = false;
  const client = {
    async query(sql: string, params?: any[]) {
      queries.push({ sql, params });
      if (/FROM credential_resets/.test(sql)) return { rowCount: applied.has(params![0]) ? 1 : 0, rows: [] };
      if (/^SELECT id FROM users/.test(sql)) return { rows: (opts.users ?? []).map(id => ({ id })), rowCount: 0 };
      if (/UPDATE oauth_tokens/.test(sql)) return { rowCount: 3, rows: [] };
      if (/SELECT id, provider, provider_tokens FROM mcp_connections/.test(sql)) return { rows: opts.connections ?? [], rowCount: 0 };
      if (/UPDATE mcp_connections/.test(sql)) {
        connectionWrites.set(params![2], { google: JSON.parse(params![0]), provider: params![1] === null ? null : JSON.parse(params![1]) });
      }
      if (/INSERT INTO credential_resets/.test(sql)) applied.add(params![0]);
      return { rowCount: 1, rows: [] };
    },
    release() { released = true; },
  };
  return { pool: { connect: async () => client } as any, queries, connectionWrites, applied, isReleased: () => released };
}

function fakeRedis(keys: string[]) {
  const store = new Set(keys);
  return {
    store,
    async scan(_cursor: string, _match: string, pattern: string) {
      const re = new RegExp('^' + pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
      return ['0', [...store].filter(k => re.test(k))];
    },
    async del(...ks: string[]) { let n = 0; for (const k of ks) if (store.delete(k)) n++; return n; },
  } as any;
}

describe('runCredentialResetIfRequested', () => {
  it('does nothing when CREDENTIAL_RESET_ID is not set', async () => {
    const { pool, queries } = fakePool();
    assert.equal(await runCredentialResetIfRequested(pool, fakeRedis([]), {}), null);
    assert.equal(queries.length, 0);
  });

  it('refuses a malformed id, and refuses to run without Redis', async () => {
    const { pool } = fakePool();
    await assert.rejects(runCredentialResetIfRequested(pool, fakeRedis([]), { [CREDENTIAL_RESET_ENV]: 'bad id;' }), /must be/);
    await assert.rejects(runCredentialResetIfRequested(pool, null, { [CREDENTIAL_RESET_ENV]: 'r1' }), /Redis/);
  });

  it('rotates every API key, revokes OAuth tokens, empties credentials and flags connections, once', async () => {
    const connections = [
      { id: 1, provider: 'google', provider_tokens: null },
      { id: 2, provider: 'slack', provider_tokens: { slackUserToken: 'xoxp-secret', accessRules: { allowedChannels: ['#general'] } } },
      { id: 3, provider: 'browserbase', provider_tokens: { apiKey: 'bb', browserbaseSettings: { model: 'm', modelApiKey: 'sk-secret' } } },
      { id: 4, provider: 'storage', provider_tokens: {} },
    ];
    const f = fakePool({ users: [10, 11], connections });
    const redis = fakeRedis(['session:a', 'tokens:g1', 'mcp_tokens:instance:x', 'oauth:rest_token:t', 'conn_health:x', 'oauth:client:c', 'sandbox:quota:1']);
    const report = await runCredentialResetIfRequested(f.pool, redis, { [CREDENTIAL_RESET_ENV]: 'incident-1' });

    assert.deepEqual(report, { id: 'incident-1', applied: true, usersRotated: 2, oauthTokensRevoked: 3, connectionsReset: 3, redisKeysDeleted: 5 });
    // Credentials and sign-ins gone; client registrations and quotas kept.
    assert.deepEqual([...redis.store].sort(), ['oauth:client:c', 'sandbox:quota:1']);

    const keyWrites = f.queries.filter(q => /UPDATE users SET api_key/.test(q.sql));
    assert.equal(keyWrites.length, 2);
    assert.notEqual(keyWrites[0].params![1], keyWrites[1].params![1], 'each user gets their own new key');

    // Storage has no credential: untouched. The rest: empty tokens, settings kept, secrets dropped.
    assert.ok(!f.connectionWrites.has(4));
    assert.deepEqual(openJson(f.connectionWrites.get(1)!.google), {});
    assert.equal(f.connectionWrites.get(1)!.provider, null);
    assert.deepEqual(openJson(f.connectionWrites.get(2)!.provider), { accessRules: { allowedChannels: ['#general'] } });
    assert.deepEqual(openJson(f.connectionWrites.get(3)!.provider), { browserbaseSettings: { model: 'm' } });
    assert.ok(f.queries.some(q => /reconnect_required = TRUE/.test(q.sql)));
    assert.ok(f.queries.some(q => q.sql === 'COMMIT'));
    assert.ok(f.isReleased());

    // The same id on a later boot changes nothing.
    const again = fakePool({ applied: ['incident-1'], users: [10], connections });
    const redis2 = fakeRedis(['session:new']);
    const second = await runCredentialResetIfRequested(again.pool, redis2, { [CREDENTIAL_RESET_ENV]: 'incident-1' });
    assert.equal(second?.applied, false);
    assert.ok(redis2.store.has('session:new'), 'a session made after the reset survives a reboot');
    assert.ok(!again.queries.some(q => /UPDATE/.test(q.sql)));
  });

  it('rolls back and records nothing when a write fails, so the next boot retries', async () => {
    const f = fakePool({ users: [1] });
    const client = await f.pool.connect();
    const original = client.query.bind(client);
    client.query = async (sql: string, params?: any[]) => {
      if (/UPDATE users SET api_key/.test(sql)) throw new Error('boom');
      return original(sql, params);
    };
    await assert.rejects(runCredentialResetIfRequested(f.pool, fakeRedis([]), { [CREDENTIAL_RESET_ENV]: 'r2' }), /boom/);
    assert.ok(f.queries.some(q => q.sql === 'ROLLBACK'));
    assert.ok(!f.applied.has('r2'));
  });
});

describe('keptSettings', () => {
  it('keeps access rules and settings, drops every credential', () => {
    assert.equal(keptSettings(null), null);
    assert.equal(keptSettings({ access_token: 'a', refresh_token: 'r' }), null);
    assert.deepEqual(
      keptSettings({ access_token: 'a', baseUrl: 'https://wiki.example', supabaseSettings: { readOnly: true } }),
      { baseUrl: 'https://wiki.example', supabaseSettings: { readOnly: true } },
    );
    assert.equal(keptSettings({ browserbaseSettings: { modelApiKey: 'sk' } }), null);
  });
});

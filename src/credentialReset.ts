/**
 * One-time credential reset: after a breach, sign everyone out and make every
 * connection reconnect before the AI can use it again.
 *
 * Runs at boot when `CREDENTIAL_RESET_ID` is set, once per id across the whole
 * deployment (recorded in `credential_resets`, under an advisory lock so the
 * services that boot together do not run it twice). Setting a new id runs it
 * again; leaving the old id set does nothing on later boots.
 *
 * What one reset does:
 *  - every user's API key is replaced (old connector URLs, scripts and
 *    pre-OAuth Claude/ChatGPT connections stop working), and every OAuth
 *    token we issued is revoked: each client must sign in again;
 *  - every dashboard session, REST bearer, pending OAuth code/state and
 *    connect state in Redis is deleted, with the Google sign-in tokens and the
 *    token caches;
 *  - every credential-bearing connection loses its stored provider tokens and
 *    is marked `reconnect_required`. Its access rules and non-secret settings
 *    are kept, so Reconnect restores it in place (same instance id, same URL).
 *    The flag is cleared only by a reconnect (src/mcpConnectionStore.ts), and
 *    until then the connection is refused on the MCP and REST paths
 *    (`reconnectRequiredMessage`).
 *
 * An environment variable rather than an instance setting: this is a one-shot
 * operation tied to a deploy, not behaviour an admin toggles.
 */
import type pg from 'pg';
import type { Redis } from 'ioredis';
import { sealJson, openJson, sealString, lookupHash } from './util/secretBox.js';
import { generateApiKey } from './userStore.js';

export const CREDENTIAL_RESET_ENV = 'CREDENTIAL_RESET_ID';

/** Advisory-lock key for the reset, distinct from the schema lock. */
const RESET_LOCK_KEY = 0x414d5253; // 'AMRS'

/** Connections with no stored credential: nothing to reconnect. */
const NO_CREDENTIAL_PROVIDERS = new Set(['admin', 'storage', 'sandbox']);

/**
 * provider_tokens keys that are settings, not credentials: kept so a
 * reconnect does not silently widen access or lose the user's choices.
 * (`refresh_token`, the one credential in PRESERVED_ON_RECONNECT, is not here.)
 */
const KEPT_SETTINGS = ['accessRules', 'baseUrl', 'supabaseSettings', 'browserbaseSettings'] as const;

/** Redis keys holding a credential or a step of a sign-in in progress. */
const REDIS_PATTERNS = [
  'session:*',             // dashboard sessions
  'oauth:rest_token:*',    // 5-minute REST bearers
  'oauth:code:*',          // authorization codes not yet exchanged
  'oauth:state:*',         // OAuth flows in progress
  'mcp_connect_state:*',   // connector connects in progress
  'tokens:*',              // Google sign-in tokens
  'mcp_tokens:*',          // connection token caches
  'conn_health:*',         // cached "healthy" verdicts that would hide Reconnect
];

export interface CredentialResetReport {
  id: string;
  applied: boolean;
  usersRotated: number;
  oauthTokensRevoked: number;
  connectionsReset: number;
  redisKeysDeleted: number;
}

const RESET_ID = /^[A-Za-z0-9._-]{1,64}$/;

/** The message a refused connection gives, on the MCP and REST paths alike. */
export function reconnectRequiredMessage(instanceName: string): string {
  return `"${instanceName}" was signed out for security and must be reconnected before it can be used. `
    + 'Open the Awesome MCP dashboard and press Reconnect (or Re-enter token) on it.';
}

/** provider_tokens after a reset: the kept settings only, the model key dropped. */
export function keptSettings(providerTokens: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!providerTokens) return null;
  const kept: Record<string, unknown> = {};
  for (const key of KEPT_SETTINGS) {
    const value = providerTokens[key];
    if (value === undefined || value === null) continue;
    if (key === 'browserbaseSettings' && typeof value === 'object') {
      // A model provider's API key the user typed: a credential, not a setting.
      const rest = { ...(value as Record<string, unknown>) };
      delete rest.modelApiKey;
      if (Object.keys(rest).length) kept[key] = rest;
      continue;
    }
    kept[key] = value;
  }
  return Object.keys(kept).length ? kept : null;
}

async function deleteRedisKeys(redis: Redis): Promise<number> {
  let deleted = 0;
  for (const pattern of REDIS_PATTERNS) {
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 500);
      cursor = next;
      if (keys.length) deleted += await redis.del(...keys);
    } while (cursor !== '0');
  }
  return deleted;
}

/**
 * Applies the reset named by CREDENTIAL_RESET_ID, if it is set and has not
 * been applied yet. Throws on any failure: the caller stops the boot, because
 * a requested reset that silently did not happen leaves stolen credentials
 * working. Nothing is recorded on failure, so the next boot retries it whole.
 */
export async function runCredentialResetIfRequested(
  pool: pg.Pool,
  redis: Redis | null,
  env: NodeJS.ProcessEnv = process.env,
): Promise<CredentialResetReport | null> {
  const id = env[CREDENTIAL_RESET_ENV]?.trim();
  if (!id) return null;
  if (!RESET_ID.test(id)) {
    throw new Error(`${CREDENTIAL_RESET_ENV} must be 1-64 letters, digits, '.', '_' or '-'`);
  }
  if (!redis) {
    // Sessions and Google sign-in tokens live there; a reset without it would
    // leave every dashboard session signed in.
    throw new Error(`${CREDENTIAL_RESET_ENV} is set but Redis is not connected; the reset needs both`);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [RESET_LOCK_KEY]);
    const done = await client.query('SELECT 1 FROM credential_resets WHERE id = $1', [id]);
    if (done.rowCount) {
      await client.query('ROLLBACK');
      return { id, applied: false, usersRotated: 0, oauthTokensRevoked: 0, connectionsReset: 0, redisKeysDeleted: 0 };
    }

    // Redis first, while the lock is held: only the one process that applies
    // the reset wipes it. If the transaction below fails, the next boot runs
    // the whole reset again, which deletes nothing that matters twice.
    const redisKeysDeleted = await deleteRedisKeys(redis);

    const { rows: users } = await client.query('SELECT id FROM users');
    for (const user of users) {
      const key = generateApiKey();
      await client.query(
        'UPDATE users SET api_key = $1, api_key_hash = $2, updated_at = NOW() WHERE id = $3',
        [sealString(key), lookupHash(key), user.id],
      );
    }

    const revoked = await client.query(
      'UPDATE oauth_tokens SET revoked_at = NOW() WHERE revoked_at IS NULL',
    );

    const { rows: connections } = await client.query(
      `SELECT id, provider, provider_tokens FROM mcp_connections`,
    );
    let connectionsReset = 0;
    for (const row of connections) {
      if (NO_CREDENTIAL_PROVIDERS.has(row.provider || 'google')) continue;
      const current = row.provider_tokens ? openJson<Record<string, unknown>>(row.provider_tokens) : null;
      const kept = keptSettings(current);
      await client.query(
        `UPDATE mcp_connections
            SET google_tokens = $1, provider_tokens = $2, reconnect_required = TRUE, updated_at = NOW()
          WHERE id = $3`,
        [JSON.stringify(sealJson({})), kept ? JSON.stringify(sealJson(kept)) : null, row.id],
      );
      connectionsReset++;
    }

    await client.query(
      `INSERT INTO credential_resets (id, users_rotated, connections_reset) VALUES ($1, $2, $3)`,
      [id, users.length, connectionsReset],
    );
    await client.query('COMMIT');
    return {
      id,
      applied: true,
      usersRotated: users.length,
      oauthTokensRevoked: revoked.rowCount ?? 0,
      connectionsReset,
      redisKeysDeleted,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

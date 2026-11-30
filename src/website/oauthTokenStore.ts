// Access and refresh tokens issued by our OAuth token endpoint
// (`registerOAuthProxy` → POST /oauth/token in webServer.ts).
//
// These replace the user's permanent dashboard API key as the OAuth
// access_token. Each authorization gets its own short-lived access token and a
// rotating refresh token, per client, so:
// - a leaked access token is good for at most ACCESS_TOKEN_TTL_SECONDS;
// - one client (ChatGPT, say) can be disconnected without touching another;
// - nothing that a client holds is the key that also signs every REST write.
//
// Only sha256(token) is stored. The tokens are 32 CSPRNG bytes, so no work
// factor is needed (same reasoning as pendingRegistrationStore.ts), and a dump
// of the table or the memory map yields nothing usable.
//
// Refresh tokens rotate on every use. A rotated one is kept, revoked, until it
// expires: presenting it again means two parties hold the same token, so the
// whole family (every token descended from that authorization) is revoked and
// the client has to authorize again. That is the OAuth 2.1 / RFC 9700 §4.14
// reuse rule.
//
// Postgres when the database is available; an in-memory map otherwise (tests,
// file-mode dev), with identical behaviour.

import * as crypto from 'node:crypto';
import type pg from 'pg';
import { getPool, isDatabaseAvailable } from '../db.js';

export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
export const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;

/**
 * Prefixes make our tokens recognisable on sight, so a bearer check can route
 * them without probing every store. Neither the prefix nor base64url contains
 * a `.`, which matters: the MCP auth path splits `apiKey.instanceId` on the
 * last dot.
 */
export const ACCESS_TOKEN_PREFIX = 'amcp_at_';
export const REFRESH_TOKEN_PREFIX = 'amcp_rt_';

type TokenKind = 'access' | 'refresh';

export interface IssuedTokens {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  scope: string;
}

/**
 * The scope is recorded but not checked per service: a token stands in for the
 * account-wide API key the token endpoint used to hand out, and the consent
 * screen grants the account, not one service. resourceServerMiddleware
 * therefore applies no `getRequiredScope` check to it, unlike Auth0 JWTs.
 */
export interface AccessTokenRecord {
  userId: number;
  clientId: string;
  scope: string;
}

export interface ConnectedClient {
  clientId: string;
  clientName: string | null;
  /** When this client was first authorized (oldest live token family). Refreshes keep it. */
  connectedAt: string;
  /** When it last obtained a token: authorization or refresh. */
  lastTokenAt: string;
}

export type RefreshResult =
  | { ok: true; tokens: IssuedTokens; userId: number; clientId: string }
  | { ok: false; reason: 'invalid' | 'reused' | 'client_mismatch' };

interface Row {
  kind: TokenKind;
  userId: number;
  clientId: string;
  clientName: string | null;
  scope: string;
  familyId: string;
  expiresAt: number;
  revokedAt: number | null;
  /** Set only when a refresh token is spent by a rotation, so a replay can be told from a revocation. */
  spentAt: number | null;
  /** When the family's authorization happened; carried forward by every rotation. */
  authorizedAt: number;
  createdAt: number;
}

type Grant = Pick<Row, 'userId' | 'clientId' | 'clientName' | 'scope' | 'familyId' | 'authorizedAt'>;

export function isOAuthAccessToken(token: unknown): boolean {
  return typeof token === 'string' && token.startsWith(ACCESS_TOKEN_PREFIX);
}

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function newToken(prefix: string): string {
  return prefix + crypto.randomBytes(32).toString('base64url');
}

/** A fresh access + refresh pair in `grant`'s family, and the two rows that store it. */
function mintPair(grant: Grant, now: number): { tokens: IssuedTokens; rows: Array<[string, Row]> } {
  const accessToken = newToken(ACCESS_TOKEN_PREFIX);
  const refreshToken = newToken(REFRESH_TOKEN_PREFIX);
  const base = { ...grant, revokedAt: null, spentAt: null, createdAt: now };
  return {
    tokens: { accessToken, refreshToken, expiresIn: ACCESS_TOKEN_TTL_SECONDS, scope: grant.scope },
    rows: [
      [hashToken(accessToken), { ...base, kind: 'access', expiresAt: now + ACCESS_TOKEN_TTL_SECONDS * 1000 }],
      [hashToken(refreshToken), { ...base, kind: 'refresh', expiresAt: now + REFRESH_TOKEN_TTL_SECONDS * 1000 }],
    ],
  };
}

type Verdict = 'live' | 'invalid' | 'reused' | 'client_mismatch';

/**
 * What a presented refresh token means. Shared by both backends so they agree.
 * Only a token a rotation SPENT is a replay: one that expired or was revoked
 * (a dashboard disconnect, a key rotation) is merely invalid, and must not log
 * theft or revoke anything.
 */
function classifyRefresh(row: Row | null, expired: boolean, clientId: string | undefined): Verdict {
  if (!row || row.kind !== 'refresh' || expired) return 'invalid';
  // Before the replay check: a wrong client_id must not burn, or revoke, the
  // rightful holder's family.
  if (clientId && row.clientId !== clientId) return 'client_mismatch';
  if (row.spentAt !== null) return 'reused';
  if (row.revokedAt !== null) return 'invalid';
  return 'live';
}

type RotateOutcome =
  | { verdict: 'live'; row: Row; tokens: IssuedTokens }
  | { verdict: Exclude<Verdict, 'live'>; row: Row | null };

// ---------- Backends ----------
//
// Every operation that changes rows is atomic and serialised per user:
// - Postgres: one transaction holding the user's advisory lock
//   (`withUserTokenLock`). A rotation and a revocation of the same user can
//   then never interleave. Without the lock, a revocation's UPDATE could take
//   its snapshot before a concurrent rotation inserted the new pair, skip the
//   old row the rotation had just spent, and finish with the new pair live.
// - Memory: each operation runs without an `await`, so nothing interleaves.

interface Backend {
  /** Store a freshly minted pair; both rows or neither. */
  insertPair(rows: Array<[string, Row]>): Promise<void>;
  findLiveAccess(hash: string, now: number): Promise<AccessTokenRecord | null>;
  /**
   * Classify the refresh token and act on it, atomically: a live token is
   * spent and replaced by `mint`'s pair; a replayed one revokes its family.
   */
  rotate(
    hash: string,
    now: number,
    clientId: string | undefined,
    mint: (grant: Grant) => { tokens: IssuedTokens; rows: Array<[string, Row]> },
  ): Promise<RotateOutcome>;
  revokeClient(userId: number, clientId: string, now: number): Promise<number>;
  revokeUser(userId: number, now: number): Promise<void>;
  listClients(userId: number, now: number): Promise<ConnectedClient[]>;
  sweep(now: number): Promise<void>;
}

const memory = new Map<string, Row>();

function memoryRevokeWhere(match: (row: Row) => boolean, now: number): number {
  let n = 0;
  for (const row of memory.values()) {
    if (row.revokedAt === null && match(row)) {
      row.revokedAt = now;
      n++;
    }
  }
  return n;
}

const memoryBackend: Backend = {
  async insertPair(rows) {
    for (const [hash, row] of rows) memory.set(hash, row);
  },
  async findLiveAccess(hash, now) {
    const row = memory.get(hash);
    if (!row || row.kind !== 'access' || row.revokedAt !== null || row.expiresAt <= now) return null;
    return { userId: row.userId, clientId: row.clientId, scope: row.scope };
  },
  async rotate(hash, now, clientId, mint) {
    const row = memory.get(hash) ?? null;
    const verdict = classifyRefresh(row, !!row && row.expiresAt <= now, clientId);
    if (verdict === 'live' && row) {
      const minted = mint(row);
      row.revokedAt = now;
      row.spentAt = now;
      for (const [h, r] of minted.rows) memory.set(h, r);
      return { verdict, row: { ...row }, tokens: minted.tokens };
    }
    if (verdict === 'reused' && row) memoryRevokeWhere(r => r.familyId === row.familyId, now);
    return { verdict: verdict as Exclude<Verdict, 'live'>, row: row ? { ...row } : null };
  },
  async revokeClient(userId, clientId, now) {
    return memoryRevokeWhere(r => r.userId === userId && r.clientId === clientId, now);
  },
  async revokeUser(userId, now) {
    memoryRevokeWhere(r => r.userId === userId, now);
  },
  async listClients(userId, now) {
    const byClient = new Map<string, ConnectedClient & { first: number; last: number }>();
    for (const row of memory.values()) {
      if (row.userId !== userId || row.revokedAt !== null || row.expiresAt <= now) continue;
      const seen = byClient.get(row.clientId);
      if (!seen) {
        byClient.set(row.clientId, {
          clientId: row.clientId, clientName: row.clientName,
          connectedAt: '', lastTokenAt: '', first: row.authorizedAt, last: row.createdAt,
        });
      } else {
        seen.first = Math.min(seen.first, row.authorizedAt);
        seen.last = Math.max(seen.last, row.createdAt);
        seen.clientName ??= row.clientName;
      }
    }
    return [...byClient.values()]
      .sort((a, b) => b.last - a.last)
      .map(({ first, last, ...c }) => ({
        ...c,
        connectedAt: new Date(first).toISOString(),
        lastTokenAt: new Date(last).toISOString(),
      }));
  },
  async sweep(now) {
    for (const [hash, row] of memory) {
      if (row.expiresAt <= now) memory.delete(hash);
    }
  },
};

function rowFromDb(r: any): Row {
  return {
    kind: r.kind,
    userId: Number(r.user_id),
    clientId: r.client_id,
    clientName: r.client_name ?? null,
    scope: r.scope,
    familyId: r.family_id,
    expiresAt: new Date(r.expires_at).getTime(),
    revokedAt: r.revoked_at ? new Date(r.revoked_at).getTime() : null,
    spentAt: r.spent_at ? new Date(r.spent_at).getTime() : null,
    authorizedAt: new Date(r.authorized_at).getTime(),
    createdAt: new Date(r.created_at).getTime(),
  };
}

const ROW_COLUMNS = 'kind, user_id, client_id, client_name, scope, family_id, expires_at, revoked_at, spent_at, authorized_at, created_at';

/** Advisory-lock namespace for OAuth token writes (two-key form, apart from Storage's 0x5354). */
const OAUTH_TOKEN_LOCK_NAMESPACE = 0x4f41; // 'OA'

/** Runs fn in one transaction holding this user's OAuth token lock. */
async function withUserTokenLock<T>(userId: number, fn: (q: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1::int, $2::int)', [OAUTH_TOKEN_LOCK_NAMESPACE, userId]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function pgInsertRows(q: pg.PoolClient, rows: Array<[string, Row]>): Promise<void> {
  // One statement for the pair: both rows commit together or not at all.
  const values: unknown[] = [];
  const tuples = rows.map(([hash, r], i) => {
    values.push(hash, r.kind, r.userId, r.clientId, r.clientName, r.scope, r.familyId, r.expiresAt, r.authorizedAt, r.createdAt);
    const p = (n: number) => `$${i * 10 + n}`;
    return `(${p(1)}, ${p(2)}, ${p(3)}, ${p(4)}, ${p(5)}, ${p(6)}, ${p(7)}, to_timestamp(${p(8)} / 1000.0), to_timestamp(${p(9)} / 1000.0), to_timestamp(${p(10)} / 1000.0))`;
  });
  await q.query(
    `INSERT INTO oauth_tokens (token_hash, kind, user_id, client_id, client_name, scope, family_id, expires_at, authorized_at, created_at)
     VALUES ${tuples.join(', ')}`,
    values,
  );
}

const postgresBackend: Backend = {
  async insertPair(rows) {
    await withUserTokenLock(rows[0][1].userId, (q) => pgInsertRows(q, rows));
  },
  async findLiveAccess(hash) {
    const { rows } = await getPool().query(
      `SELECT user_id, client_id, scope FROM oauth_tokens
        WHERE token_hash = $1 AND kind = 'access' AND revoked_at IS NULL AND expires_at > NOW()`,
      [hash],
    );
    if (!rows[0]) return null;
    return { userId: Number(rows[0].user_id), clientId: rows[0].client_id, scope: rows[0].scope };
  },
  async rotate(hash, _now, clientId, mint) {
    // The owner first (unlocked), to know whose lock to take; everything is
    // then re-read and decided under that lock.
    const owner = await getPool().query('SELECT user_id FROM oauth_tokens WHERE token_hash = $1', [hash]);
    if (!owner.rows[0]) return { verdict: 'invalid', row: null };
    return withUserTokenLock(Number(owner.rows[0].user_id), async (q) => {
      const { rows } = await q.query(
        `SELECT ${ROW_COLUMNS}, expires_at <= NOW() AS expired FROM oauth_tokens WHERE token_hash = $1`,
        [hash],
      );
      const row = rows[0] ? rowFromDb(rows[0]) : null;
      // Expiry by the database clock, once: the decision and the write agree.
      const verdict = classifyRefresh(row, !!rows[0]?.expired, clientId);
      if (verdict === 'live' && row) {
        const minted = mint(row);
        await pgInsertRows(q, minted.rows);
        await q.query('UPDATE oauth_tokens SET revoked_at = NOW(), spent_at = NOW() WHERE token_hash = $1', [hash]);
        return { verdict, row, tokens: minted.tokens };
      }
      if (verdict === 'reused' && row) {
        await q.query('UPDATE oauth_tokens SET revoked_at = NOW() WHERE family_id = $1 AND revoked_at IS NULL', [row.familyId]);
      }
      return { verdict: verdict as Exclude<Verdict, 'live'>, row };
    });
  },
  async revokeClient(userId, clientId) {
    return withUserTokenLock(userId, async (q) => {
      const result = await q.query(
        'UPDATE oauth_tokens SET revoked_at = NOW() WHERE user_id = $1 AND client_id = $2 AND revoked_at IS NULL',
        [userId, clientId],
      );
      return result.rowCount ?? 0;
    });
  },
  async revokeUser(userId) {
    await withUserTokenLock(userId, (q) =>
      q.query('UPDATE oauth_tokens SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL', [userId]));
  },
  async listClients(userId) {
    const { rows } = await getPool().query(
      `SELECT client_id, MAX(client_name) AS client_name, MIN(authorized_at) AS first, MAX(created_at) AS last
         FROM oauth_tokens
        WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > NOW()
        GROUP BY client_id
        ORDER BY last DESC`,
      [userId],
    );
    return rows.map((r: any) => ({
      clientId: r.client_id,
      clientName: r.client_name ?? null,
      connectedAt: new Date(r.first).toISOString(),
      lastTokenAt: new Date(r.last).toISOString(),
    }));
  },
  async sweep() {
    // Expired rows are useless for auth and for reuse detection alike.
    await getPool().query('DELETE FROM oauth_tokens WHERE expires_at < NOW()');
  },
};

function backend(): Backend {
  return isDatabaseAvailable() ? postgresBackend : memoryBackend;
}

// Expired rows are deleted every SWEEP_EVERY_ISSUES issues: deterministic, no
// timer lifecycle (the restTokenStore.ts pattern).
const SWEEP_EVERY_ISSUES = 64;
let issuesSinceSweep = 0;

async function maybeSweep(store: Backend, now: number): Promise<void> {
  if (++issuesSinceSweep < SWEEP_EVERY_ISSUES) return;
  issuesSinceSweep = 0;
  await store.sweep(now).catch((err) => console.error('[oauth-tokens] sweep failed:', err?.message || err));
}

// ---------- Public API ----------

/** A new token family for a fresh authorization (the authorization_code grant). */
export async function issueTokenPair(params: {
  userId: number;
  clientId: string;
  clientName?: string | null;
  scope: string;
}): Promise<IssuedTokens> {
  const store = backend();
  const now = Date.now();
  await maybeSweep(store, now);
  const { tokens, rows } = mintPair({
    userId: params.userId,
    clientId: params.clientId,
    clientName: params.clientName ?? null,
    scope: params.scope,
    familyId: crypto.randomUUID(),
    authorizedAt: now,
  }, now);
  await store.insertPair(rows);
  return tokens;
}

/** The live record behind an access token; null when unknown, expired or revoked. */
export async function lookupAccessToken(token: string): Promise<AccessTokenRecord | null> {
  if (!isOAuthAccessToken(token)) return null;
  return backend().findLiveAccess(hashToken(token), Date.now());
}

/**
 * The refresh_token grant. Spends the refresh token and issues a new pair in
 * the same family, in one atomic step. A token presented again after a
 * rotation spent it revokes the family (`reused`); an expired or revoked one
 * is just `invalid`. `clientId`, when the client sends one, must match.
 */
export async function rotateRefreshToken(refreshToken: string, clientId?: string): Promise<RefreshResult> {
  if (typeof refreshToken !== 'string' || !refreshToken.startsWith(REFRESH_TOKEN_PREFIX)) {
    return { ok: false, reason: 'invalid' };
  }
  const store = backend();
  const now = Date.now();
  await maybeSweep(store, now);

  const outcome = await store.rotate(hashToken(refreshToken), now, clientId, (grant) => mintPair({
    userId: grant.userId,
    clientId: grant.clientId,
    clientName: grant.clientName,
    scope: grant.scope,
    familyId: grant.familyId,
    authorizedAt: grant.authorizedAt,
  }, now));

  if (outcome.verdict === 'live') {
    // The access token issued alongside the spent refresh token stays valid
    // until it expires (at most an hour): revoking it here would break a
    // client that refreshes early while requests are still in flight.
    return { ok: true, tokens: outcome.tokens, userId: outcome.row.userId, clientId: outcome.row.clientId };
  }
  if (outcome.verdict === 'reused') {
    // Two parties hold this token. The family, including any pair the other
    // party obtained with it, was revoked in the same step.
    console.error(`[oauth-tokens] refresh token reused for client ${outcome.row?.clientId}; revoked its family`);
  }
  return { ok: false, reason: outcome.verdict };
}

/** Disconnect one client: every token it holds for this user stops working now. */
export async function revokeClient(userId: number, clientId: string): Promise<number> {
  return backend().revokeClient(userId, clientId, Date.now());
}

/** Disconnect every OAuth client of this user (on API key regeneration). */
export async function revokeAllForUser(userId: number): Promise<void> {
  return backend().revokeUser(userId, Date.now());
}

/** Clients holding at least one live token for this user, most recently active first. */
export async function listClients(userId: number): Promise<ConnectedClient[]> {
  return backend().listClients(userId, Date.now());
}

/** Test-only: forget every memory-backed token. */
export function __resetOAuthTokensForTests(): void {
  memory.clear();
  issuesSinceSweep = 0;
}

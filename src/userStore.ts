// src/userStore.ts
import * as fs from 'fs/promises';
import * as path from 'path';
import * as crypto from 'crypto';
import { isDatabaseAvailable, getPool, getRedis, initDatabase } from './db.js';
import { sealString, openString, sealJson, openJson, lookupHash, isEncryptionEnabled } from './util/secretBox.js';

const DATA_DIR = process.env.DATA_DIR || './data';
const USERS_FILE = path.join(DATA_DIR, 'users.json');

export interface UserProfile {
  id?: number;
  apiKey: string;
  email: string;
  googleId: string | null;
  auth0Sub?: string;
  name: string;
  authMethod: 'google' | 'password' | 'ldap';
  createdAt: string;
  updatedAt: string;
}

export interface UserTokens {
  access_token: string;
  refresh_token: string;
  scope: string;
  token_type: string;
  expiry_date: number;
}

/**
 * Thrown when a create would collide with an existing account's email.
 * Callers map this to a 409 — it is an expected outcome of a race, not a bug.
 */
export class DuplicateEmailError extends Error {
  constructor(email: string) {
    super(`An account already exists for ${email}`);
    this.name = 'DuplicateEmailError';
  }
}

export interface UserRecord extends UserProfile {
  tokens?: UserTokens;
  /** Only ever populated by getPasswordHashByEmail's file-store sibling. */
  passwordHash?: string;
}

// ---------- File-based storage (fallback) ----------

// In-memory store keyed by apiKey
let users: Record<string, UserRecord> = {};
let nextFileUserId = 1;
let loaded = false;

// Simple mutex to prevent concurrent writes
let writeLock: Promise<void> = Promise.resolve();

async function ensureDataDir(): Promise<void> {
  await fs.mkdir(DATA_DIR, { recursive: true });
}

async function fileLoadUsers(): Promise<void> {
  if (loaded) return;
  await ensureDataDir();
  try {
    const content = await fs.readFile(USERS_FILE, 'utf-8');
    // Re-key by the opened API key: on disk the key may be sealed and the
    // map keyed by its hash (saveUsers), or plaintext from before encryption.
    users = {};
    for (const stored of Object.values(JSON.parse(content) as Record<string, UserRecord>)) {
      const apiKey = openString(stored.apiKey);
      users[apiKey] = { ...stored, apiKey, tokens: stored.tokens ? openJson(stored.tokens) : stored.tokens };
    }
    // Restore auto-increment counter from existing user IDs
    const maxId = Math.max(0, ...Object.values(users).map(u => u.id ?? 0));
    nextFileUserId = maxId + 1;
    loaded = true;
    console.error(`Loaded ${Object.keys(users).length} user(s) from ${USERS_FILE}`);
  } catch (err: any) {
    if (err.code === 'ENOENT') {
      users = {};
      loaded = true;
      console.error('No existing users file, starting fresh.');
    } else {
      throw err;
    }
  }
}

async function saveUsers(): Promise<void> {
  writeLock = writeLock.then(async () => {
    await ensureDataDir();
    // Sealed on disk like in Postgres: no API key or token in the clear, and
    // the map is keyed by the key's hash instead of the key itself.
    const onDisk: Record<string, unknown> = {};
    for (const [apiKey, user] of Object.entries(users)) {
      onDisk[isEncryptionEnabled() ? lookupHash(apiKey) : apiKey] = {
        ...user,
        apiKey: sealString(apiKey),
        tokens: user.tokens ? sealJson(user.tokens) : user.tokens,
      };
    }
    await fs.writeFile(USERS_FILE, JSON.stringify(onDisk, null, 2));
  });
  await writeLock;
}

function fileGetUserByApiKey(apiKey: string): UserRecord | undefined {
  return users[apiKey];
}

function fileGetUserByGoogleId(googleId: string): UserRecord | undefined {
  return Object.values(users).find(u => u.googleId === googleId);
}

function fileGetUserByEmail(email: string): UserRecord | undefined {
  return Object.values(users).find(u => u.email === email);
}

async function fileCreateOrUpdateUser(
  profile: { email: string; googleId: string; name: string },
  tokens: UserTokens
): Promise<UserRecord> {
  await fileLoadUsers();
  // Match on googleId first, then on email — the email fallback is what links
  // Google to an account that was created with a password. Without it this
  // path inserts a SECOND record for an address that already has one, and
  // since email is the login key, password sign-in and Google sign-in would
  // then resolve to two different accounts with two different API keys. The
  // DB path gets this from its ON CONFLICT (email) clause.
  const existing = fileGetUserByGoogleId(profile.googleId) ?? fileGetUserByEmail(profile.email);
  if (existing) {
    existing.email = profile.email;
    existing.googleId = profile.googleId;
    existing.name = profile.name;
    // Do not relabel an account that still has a working password.
    if (!existing.passwordHash) {
      existing.authMethod = 'google';
    }
    existing.tokens = tokens;
    existing.updatedAt = new Date().toISOString();
    await saveUsers();
    return existing;
  }
  const apiKey = generateApiKey();
  const user: UserRecord = {
    id: nextFileUserId++,
    apiKey,
    email: profile.email,
    googleId: profile.googleId,
    name: profile.name,
    authMethod: 'google',
    tokens,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  users[apiKey] = user;
  await saveUsers();
  return user;
}

async function fileUpdateTokens(apiKey: string, tokens: Partial<UserTokens>): Promise<void> {
  const user = users[apiKey];
  if (!user) return;
  if (!user.tokens) {
    user.tokens = tokens as UserTokens;
  } else {
    user.tokens = { ...user.tokens, ...tokens };
  }
  user.updatedAt = new Date().toISOString();
  await saveUsers();
}

// ---------- Database-backed storage ----------

const DB_USER_COLUMNS = 'id, api_key, email, google_id, auth0_sub, name, auth_method, created_at, updated_at';

// The API key is stored sealed (src/util/secretBox.ts) when sealing is on, so
// it cannot be matched in SQL. Lookups find candidates by api_key_hash, its
// SHA-256 (32 random bytes: no work factor needed), or by the plaintext column
// (a key written by a replica on older code during a rolling deploy), and then
// CONFIRM the stored key itself. The hash alone is not trusted: older code
// regenerating a key rewrites api_key but leaves the hash, which would keep
// matching the revoked key until the next boot's backfill corrects it.
const API_KEY_CANDIDATES = '(api_key_hash = $1 OR api_key = $2)';

function apiKeyMatchParams(apiKey: string): [string, string] {
  return [lookupHash(apiKey), apiKey];
}

/** Constant-time: is `stored` (sealed or plaintext) the presented key? */
function storedApiKeyMatches(stored: string, presented: string): boolean {
  return crypto.timingSafeEqual(
    Buffer.from(lookupHash(openString(stored)), 'hex'),
    Buffer.from(lookupHash(presented), 'hex'),
  );
}

/** api_key and api_key_hash values for a key being written. */
function apiKeyColumns(apiKey: string): { sealed: string; hash: string } {
  return { sealed: sealString(apiKey), hash: lookupHash(apiKey) };
}

/** Load tokens from Redis for a given google_id (returns undefined if none). */
async function loadTokensFromRedis(googleId: string | null): Promise<UserTokens | undefined> {
  if (!googleId) return undefined;
  const redis = getRedis();
  const tokensJson = await redis.get(`tokens:${googleId}`);
  return tokensJson ? JSON.parse(openString(tokensJson)) : undefined;
}

/** Map a database row to a UserRecord. */
function rowToUserRecord(row: any, tokens?: UserTokens): UserRecord {
  return {
    id: row.id,
    apiKey: openString(row.api_key),
    email: row.email,
    googleId: row.google_id,
    auth0Sub: row.auth0_sub,
    name: row.name,
    authMethod: row.auth_method || 'google',
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    tokens,
  };
}

/** Query a single user by a WHERE clause and map to UserRecord. */
async function dbGetUserBy(whereClause: string, params: any[]): Promise<UserRecord | undefined> {
  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT ${DB_USER_COLUMNS} FROM users WHERE ${whereClause}`,
    params
  );
  if (rows.length === 0) return undefined;
  const row = rows[0];
  const tokens = await loadTokensFromRedis(row.google_id);
  return rowToUserRecord(row, tokens);
}

async function dbGetUserByApiKey(apiKey: string): Promise<UserRecord | undefined> {
  const { rows } = await getPool().query(
    `SELECT ${DB_USER_COLUMNS} FROM users WHERE ${API_KEY_CANDIDATES}`,
    apiKeyMatchParams(apiKey)
  );
  const row = rows.find((r: any) => storedApiKeyMatches(r.api_key, apiKey));
  if (!row) return undefined;
  const tokens = await loadTokensFromRedis(row.google_id);
  return rowToUserRecord(row, tokens);
}

async function dbGetUserByGoogleId(googleId: string): Promise<UserRecord | undefined> {
  return dbGetUserBy('google_id = $1', [googleId]);
}

async function dbGetUserByEmail(email: string): Promise<UserRecord | undefined> {
  return dbGetUserBy('email = $1', [email]);
}

async function dbGetUserById(id: number): Promise<UserRecord | undefined> {
  return dbGetUserBy('id = $1', [id]);
}

async function dbCreateOrUpdateUser(
  profile: { email: string; googleId: string; name: string },
  tokens: UserTokens
): Promise<UserRecord> {
  const pool = getPool();
  const redis = getRedis();

  const now = new Date();

  // Check if user exists by googleId first, then by email (for password->google migration)
  let existing = await dbGetUserByGoogleId(profile.googleId);
  if (!existing) {
    // Check if user exists with same email (password auth user linking Google)
    const emailUser = await dbGetUserByEmail(profile.email);
    if (emailUser) {
      existing = emailUser;
    }
  }
  const apiKey = existing?.apiKey ?? generateApiKey();

  // Use upsert on email to handle both cases:
  // 1. New user (insert)
  // 2. Existing user by googleId (update via google_id conflict)
  // 3. Existing user by email only (update via email conflict - links Google account)
  const { rows } = await pool.query(
    `INSERT INTO users (api_key, api_key_hash, email, google_id, name, auth_method, created_at, updated_at)
     VALUES ($1, $6, $2, $3, $4, 'google', $5, $5)
     ON CONFLICT (email) DO UPDATE SET
       google_id = EXCLUDED.google_id,
       name = EXCLUDED.name,
       -- Linking Google to an account that already has a password must not
       -- relabel it 'google': the password still works (this UPDATE never
       -- touches password_hash), and the dashboard renders auth_method
       -- verbatim, so relabelling would tell the user a credential they can
       -- still sign in with no longer exists.
       auth_method = CASE WHEN users.password_hash IS NOT NULL THEN users.auth_method ELSE 'google' END,
       updated_at = EXCLUDED.updated_at
     RETURNING id, api_key, email, google_id, name, auth_method, created_at, updated_at`,
    [apiKeyColumns(apiKey).sealed, profile.email, profile.googleId, profile.name, now, apiKeyColumns(apiKey).hash]
  );

  const row = rows[0];

  // Store tokens in Redis
  await redis.set(`tokens:${profile.googleId}`, sealString(JSON.stringify(tokens)));

  return rowToUserRecord(row, tokens);
}

async function dbUpdateTokens(apiKey: string, tokens: Partial<UserTokens>): Promise<void> {
  const pool = getPool();
  const redis = getRedis();

  const { rows } = await pool.query(
    `SELECT id, google_id, api_key FROM users WHERE ${API_KEY_CANDIDATES}`,
    apiKeyMatchParams(apiKey)
  );
  const row = rows.find((r: any) => storedApiKeyMatches(r.api_key, apiKey));
  if (!row) return;

  const googleId = row.google_id;

  // Merge with existing tokens
  const existingJson = await redis.get(`tokens:${googleId}`);
  const existing: UserTokens = existingJson ? JSON.parse(openString(existingJson)) : {} as UserTokens;
  const merged = { ...existing, ...tokens };

  await redis.set(`tokens:${googleId}`, sealString(JSON.stringify(merged)));
  await pool.query('UPDATE users SET updated_at = NOW() WHERE id = $1', [row.id]);
}

// ---------- Get All Users ----------

function fileGetAllUsers(): UserProfile[] {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  return Object.values(users).map(({ tokens, passwordHash, ...profile }) => profile);
}

async function dbGetAllUsers(): Promise<UserProfile[]> {
  const pool = getPool();
  const { rows } = await pool.query(
    'SELECT id, api_key, email, google_id, name, auth_method, created_at, updated_at FROM users ORDER BY created_at DESC'
  );
  return rows.map((row: any) => ({
    ...rowToUserRecord(row),
  }));
}

// ---------- Public API ----------

export function generateApiKey(): string {
  return crypto.randomBytes(32).toString('hex');
}

export async function loadUsers(): Promise<void> {
  if (isDatabaseAvailable()) {
    // DB mode: initDatabase() already ran, nothing to load into memory
    return;
  }
  await fileLoadUsers();
}

export async function getAllUsers(): Promise<UserProfile[]> {
  if (isDatabaseAvailable()) {
    return dbGetAllUsers();
  }
  await fileLoadUsers();
  return fileGetAllUsers();
}

export async function getUserByApiKey(apiKey: string): Promise<UserRecord | undefined> {
  if (isDatabaseAvailable()) {
    return dbGetUserByApiKey(apiKey);
  }
  return fileGetUserByApiKey(apiKey);
}

export async function getUserByGoogleId(googleId: string): Promise<UserRecord | undefined> {
  if (isDatabaseAvailable()) {
    return dbGetUserByGoogleId(googleId);
  }
  return fileGetUserByGoogleId(googleId);
}

export async function getUserByEmail(email: string): Promise<UserRecord | undefined> {
  if (isDatabaseAvailable()) {
    return dbGetUserByEmail(email);
  }
  return fileGetUserByEmail(email);
}

/**
 * Every account whose email matches regardless of letter case. Some paths
 * store the address as the identity provider spelled it (Auth0 keeps
 * `Alice@Example.com`), so an exact lookup of the normalised form misses
 * them. More than one result means case variants exist; the caller decides.
 */
export async function findUsersByEmailIgnoringCase(email: string): Promise<UserRecord[]> {
  if (isDatabaseAvailable()) {
    const { rows } = await getPool().query(
      `SELECT ${DB_USER_COLUMNS} FROM users WHERE lower(email) = lower($1) ORDER BY id LIMIT 5`,
      [email],
    );
    return Promise.all(rows.map(async (row: any) => rowToUserRecord(row, await loadTokensFromRedis(row.google_id))));
  }
  const wanted = email.toLowerCase();
  return Object.values(users).filter(u => u.email.toLowerCase() === wanted).sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
}

export async function getUserById(id: number): Promise<UserRecord | undefined> {
  if (isDatabaseAvailable()) {
    return dbGetUserById(id);
  }
  await fileLoadUsers();
  return Object.values(users).find(u => u.id === id);
}

export async function createOrUpdateUser(
  profile: { email: string; googleId: string; name: string },
  tokens: UserTokens
): Promise<UserRecord> {
  if (isDatabaseAvailable()) {
    return dbCreateOrUpdateUser(profile, tokens);
  }
  return fileCreateOrUpdateUser(profile, tokens);
}

export async function updateTokens(apiKey: string, tokens: Partial<UserTokens>): Promise<void> {
  if (isDatabaseAvailable()) {
    return dbUpdateTokens(apiKey, tokens);
  }
  return fileUpdateTokens(apiKey, tokens);
}

// ---------- Auth0 Subject Mapping ----------

async function dbGetUserByAuth0Sub(sub: string): Promise<UserRecord | undefined> {
  return dbGetUserBy('auth0_sub = $1', [sub]);
}

function fileGetUserByAuth0Sub(sub: string): UserRecord | undefined {
  return Object.values(users).find(u => u.auth0Sub === sub);
}

export async function getUserByAuth0Sub(sub: string): Promise<UserRecord | undefined> {
  if (isDatabaseAvailable()) {
    return dbGetUserByAuth0Sub(sub);
  }
  await fileLoadUsers();
  return fileGetUserByAuth0Sub(sub);
}

async function dbSetAuth0Sub(userId: number, sub: string): Promise<void> {
  const pool = getPool();
  await pool.query('UPDATE users SET auth0_sub = $1, updated_at = NOW() WHERE id = $2', [sub, userId]);
}

async function fileSetAuth0Sub(userId: number, sub: string): Promise<void> {
  const user = Object.values(users).find(u => u.id === userId);
  if (user) {
    user.auth0Sub = sub;
    user.updatedAt = new Date().toISOString();
    await saveUsers();
  }
}

export async function setAuth0Sub(userId: number, sub: string): Promise<void> {
  if (isDatabaseAvailable()) {
    return dbSetAuth0Sub(userId, sub);
  }
  return fileSetAuth0Sub(userId, sub);
}

// ---------- Create User (minimal, for JWT-based auth) ----------

type NewUserProfile = { email: string; name: string; auth0Sub?: string; authMethod?: 'google' | 'ldap' };

async function dbCreateUser(profile: NewUserProfile): Promise<UserRecord> {
  const pool = getPool();
  const apiKey = generateApiKey();
  const { rows } = await pool.query(
    `INSERT INTO users (api_key, api_key_hash, email, google_id, auth0_sub, name, auth_method, created_at, updated_at)
     VALUES ($1, $5, $2, NULL, $3, $4, $6, NOW(), NOW())
     RETURNING id, api_key, email, google_id, auth0_sub, name, auth_method, created_at, updated_at`,
    [apiKeyColumns(apiKey).sealed, profile.email, profile.auth0Sub || null, profile.name, apiKeyColumns(apiKey).hash, profile.authMethod ?? 'google']
  );
  return rowToUserRecord(rows[0]);
}

async function fileCreateUser(profile: NewUserProfile): Promise<UserRecord> {
  await fileLoadUsers();
  // Like the database's unique email: two first sign-ins at once must not
  // make two accounts. No await between this check and the insert below.
  if (fileGetUserByEmail(profile.email)) throw new DuplicateEmailError(profile.email);
  const apiKey = generateApiKey();
  const user: UserRecord = {
    id: nextFileUserId++,
    apiKey,
    email: profile.email,
    googleId: null,
    auth0Sub: profile.auth0Sub,
    name: profile.name,
    authMethod: profile.authMethod ?? 'google',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  users[apiKey] = user;
  await saveUsers();
  return user;
}

export async function createUser(profile: NewUserProfile): Promise<UserRecord> {
  if (isDatabaseAvailable()) {
    return dbCreateUser(profile);
  }
  return fileCreateUser(profile);
}

// ---------- Email + Password Auth ----------
//
// password_hash is deliberately absent from DB_USER_COLUMNS and from
// UserProfile: nothing that serializes a user (/api/me, /api/admin/users, the
// file-store JSON dump) can leak a hash it never selected. The hash is read
// only here, by the one function that needs to compare it.

async function dbGetPasswordHashByEmail(email: string): Promise<string | null> {
  const pool = getPool();
  const { rows } = await pool.query('SELECT password_hash FROM users WHERE email = $1', [email]);
  return rows.length > 0 ? (rows[0].password_hash ?? null) : null;
}

function fileGetPasswordHashByEmail(email: string): string | null {
  const user = Object.values(users).find(u => u.email === email);
  return user?.passwordHash ?? null;
}

/**
 * The stored bcrypt hash for an email, or null when there is no account or the
 * account has no password (a Google-only user). Callers must feed null
 * straight to verifyPassword rather than short-circuiting on it — see the
 * timing note in auth/password.ts.
 */
export async function getPasswordHashByEmail(email: string): Promise<string | null> {
  if (isDatabaseAvailable()) {
    return dbGetPasswordHashByEmail(email);
  }
  await fileLoadUsers();
  return fileGetPasswordHashByEmail(email);
}

async function dbCreatePasswordUser(profile: {
  email: string;
  name: string;
  passwordHash: string;
}): Promise<UserRecord> {
  const pool = getPool();
  const apiKey = generateApiKey();
  try {
    const { rows } = await pool.query(
      `INSERT INTO users (api_key, api_key_hash, email, google_id, name, password_hash, auth_method, created_at, updated_at)
       VALUES ($1, $5, $2, NULL, $3, $4, 'password', NOW(), NOW())
       RETURNING ${DB_USER_COLUMNS}`,
      [apiKeyColumns(apiKey).sealed, profile.email, profile.name, profile.passwordHash, apiKeyColumns(apiKey).hash]
    );
    return rowToUserRecord(rows[0]);
  } catch (err: any) {
    // 23505 = unique_violation. The route pre-checks the email, but two
    // concurrent registrations can both pass that check and race to INSERT;
    // the UNIQUE(email) constraint is what actually decides. Surfacing it as
    // the typed error turns a 500 into the 409 the loser deserves.
    if (err?.code === '23505') throw new DuplicateEmailError(profile.email);
    throw err;
  }
}

async function fileCreatePasswordUser(profile: {
  email: string;
  name: string;
  passwordHash: string;
}): Promise<UserRecord> {
  await fileLoadUsers();

  // Check and insert with no await between them. The file store has no UNIQUE
  // constraint to fall back on, and Node runs this stretch to completion
  // before another request can observe `users` — so this is the critical
  // section. An upstream pre-check is not enough on its own: two concurrent
  // registrations can both pass it and both insert, leaving one account
  // permanently unreachable, since lookup by email returns only the first.
  if (fileGetUserByEmail(profile.email)) {
    throw new DuplicateEmailError(profile.email);
  }

  const apiKey = generateApiKey();
  const user: UserRecord = {
    id: nextFileUserId++,
    apiKey,
    email: profile.email,
    googleId: null,
    name: profile.name,
    authMethod: 'password',
    passwordHash: profile.passwordHash,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  users[apiKey] = user;
  await saveUsers();
  return user;
}

/**
 * Create an account that has no Google identity. Rejects a duplicate email
 * rather than upserting: an existing row here means either a live password
 * account or a Google account, and silently rewriting either one turns
 * registration into account takeover.
 */
export async function createPasswordUser(profile: {
  email: string;
  name: string;
  passwordHash: string;
}): Promise<UserRecord> {
  if (isDatabaseAvailable()) {
    return dbCreatePasswordUser(profile);
  }
  return fileCreatePasswordUser(profile);
}

// ---------- Regenerate API Key ----------
//
// Keyed on user id only. The googleId-keyed version this replaced could not
// serve an email+password account — google_id is NULL for those rows, so its
// UPDATE matched nothing and the caller reported "user not found" on a valid
// account. Keeping it around as an unused sibling would just be a trap for
// the next caller.

async function fileRegenerateApiKeyByUserId(userId: number): Promise<UserRecord | null> {
  await fileLoadUsers();
  const existing = Object.values(users).find(u => u.id === userId);
  if (!existing) return null;

  delete users[existing.apiKey];
  existing.apiKey = generateApiKey();
  existing.updatedAt = new Date().toISOString();
  users[existing.apiKey] = existing;
  await saveUsers();
  return existing;
}

async function dbRegenerateApiKeyByUserId(userId: number): Promise<UserRecord | null> {
  const pool = getPool();
  const newKey = apiKeyColumns(generateApiKey());
  const { rows } = await pool.query(
    `UPDATE users SET api_key = $1, api_key_hash = $3, updated_at = NOW()
     WHERE id = $2
     RETURNING ${DB_USER_COLUMNS}`,
    [newKey.sealed, userId, newKey.hash]
  );
  if (rows.length === 0) return null;
  const tokens = await loadTokensFromRedis(rows[0].google_id);
  return rowToUserRecord(rows[0], tokens);
}

/**
 * Rotate an account's API key by user id.
 */
export async function regenerateApiKeyByUserId(userId: number): Promise<UserRecord | null> {
  if (isDatabaseAvailable()) {
    return dbRegenerateApiKeyByUserId(userId);
  }
  return fileRegenerateApiKeyByUserId(userId);
}

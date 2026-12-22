// src/db.ts
import { Redis } from 'ioredis';
import pg from 'pg';

const { Pool } = pg;

let redis: Redis | null = null;
let pool: pg.Pool | null = null;
let dbAvailable = false;

const CREATE_USERS_TABLE = `
CREATE TABLE IF NOT EXISTS users (
  id            SERIAL PRIMARY KEY,
  api_key       VARCHAR(128) NOT NULL UNIQUE,
  email         VARCHAR(255) NOT NULL UNIQUE,
  google_id     VARCHAR(64)  UNIQUE,
  name          VARCHAR(255) NOT NULL DEFAULT '',
  password_hash VARCHAR(255),
  auth_method   VARCHAR(20)  NOT NULL DEFAULT 'google',
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
`;

const CREATE_MCP_CONNECTIONS_TABLE = `
CREATE TABLE IF NOT EXISTS mcp_connections (
  id            SERIAL PRIMARY KEY,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mcp_slug      VARCHAR(100) NOT NULL,
  google_tokens JSONB NOT NULL,
  connected_at  TIMESTAMPTZ DEFAULT NOW(),
  updated_at    TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(user_id, mcp_slug)
);
`;

const CREATE_MCP_CATALOG_TABLE = `
CREATE TABLE IF NOT EXISTS mcp_catalog (
  id                   SERIAL PRIMARY KEY,
  slug                 VARCHAR(100) NOT NULL UNIQUE,
  name                 VARCHAR(255) NOT NULL,
  description          TEXT,
  icon_url             VARCHAR(2048),
  mcp_url              VARCHAR(2048) NOT NULL,
  scopes               TEXT DEFAULT '[]',
  google_client_id     VARCHAR(255),
  google_client_secret VARCHAR(255),
  oauth_scopes         TEXT DEFAULT '[]',
  is_local             BOOLEAN DEFAULT true,
  is_active            BOOLEAN DEFAULT true,
  created_at           TIMESTAMPTZ DEFAULT NOW(),
  updated_at           TIMESTAMPTZ DEFAULT NOW()
);
`;

const ALTER_MCP_CATALOG_ADD_SCOPES = `
ALTER TABLE mcp_catalog ADD COLUMN IF NOT EXISTS scopes TEXT DEFAULT '[]';
`;

const ALTER_USERS_ADD_PASSWORD_COLUMNS = `
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS password_hash VARCHAR(255),
  ADD COLUMN IF NOT EXISTS auth_method VARCHAR(20) DEFAULT 'google';
`;

const ALTER_USERS_MAKE_GOOGLE_ID_NULLABLE = `
ALTER TABLE users ALTER COLUMN google_id DROP NOT NULL;
`;

const ALTER_USERS_MAKE_EMAIL_UNIQUE = `
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'users_email_key'
  ) THEN
    ALTER TABLE users ADD CONSTRAINT users_email_key UNIQUE (email);
  END IF;
END $$;
`;

const ALTER_MCP_CATALOG_ADD_GOOGLE_CREDENTIALS = `
ALTER TABLE mcp_catalog
  ADD COLUMN IF NOT EXISTS google_client_id VARCHAR(255),
  ADD COLUMN IF NOT EXISTS google_client_secret VARCHAR(255),
  ADD COLUMN IF NOT EXISTS oauth_scopes TEXT DEFAULT '[]';
`;

// Multi-instance support: add instance_id, instance_name, google_email columns
const ALTER_MCP_CONNECTIONS_ADD_INSTANCE_COLUMNS = `
ALTER TABLE mcp_connections
  ADD COLUMN IF NOT EXISTS instance_id VARCHAR(100),
  ADD COLUMN IF NOT EXISTS instance_name VARCHAR(255),
  ADD COLUMN IF NOT EXISTS google_email VARCHAR(255);
`;

// Migrate existing data to have instance_id and instance_name
const MIGRATE_MCP_CONNECTIONS_INSTANCE_DATA = `
UPDATE mcp_connections
SET instance_id = mcp_slug || '-' || id::text,
    instance_name = mcp_slug
WHERE instance_id IS NULL;
`;

// Create index for instance_id lookups
const CREATE_MCP_CONNECTIONS_INSTANCE_INDEX = `
CREATE INDEX IF NOT EXISTS idx_mcp_connections_instance ON mcp_connections(instance_id);
`;

// Drop old unique constraint and add new one for multi-instance support
const DROP_OLD_MCP_CONNECTIONS_CONSTRAINT = `
DO $$
BEGIN
  -- Drop the old unique constraint if it exists
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'mcp_connections_user_id_mcp_slug_key'
  ) THEN
    ALTER TABLE mcp_connections DROP CONSTRAINT mcp_connections_user_id_mcp_slug_key;
  END IF;
END $$;
`;

// Provider support: add provider, provider_tokens, provider_email to mcp_connections
const ALTER_MCP_CONNECTIONS_ADD_PROVIDER_COLUMNS = `
ALTER TABLE mcp_connections
  ADD COLUMN IF NOT EXISTS provider VARCHAR(50) DEFAULT 'google',
  ADD COLUMN IF NOT EXISTS provider_tokens JSONB,
  ADD COLUMN IF NOT EXISTS provider_email VARCHAR(255);
`;

// Auth0 subject identifier for JWT-based authentication
const ALTER_USERS_ADD_AUTH0_SUB = `
ALTER TABLE users ADD COLUMN IF NOT EXISTS auth0_sub VARCHAR(255) UNIQUE;
`;

// Provider support: add provider, oauth URLs to mcp_catalog
const ALTER_MCP_CATALOG_ADD_PROVIDER_COLUMNS = `
ALTER TABLE mcp_catalog
  ADD COLUMN IF NOT EXISTS provider VARCHAR(50) DEFAULT 'google',
  ADD COLUMN IF NOT EXISTS oauth_authorization_url VARCHAR(2048),
  ADD COLUMN IF NOT EXISTS oauth_token_url VARCHAR(2048);
`;

// ClickUp task-event webhook subscriptions.
// One row per (user, workspace) — per-user scoping keeps a departing user's
// creator-binding failure to their own digest rather than everyone's. The
// shared_secret is issued per-webhook by ClickUp and only ever used HMAC-side
// for verifying inbound POSTs; we don't send it back out to the caller. It is
// sealed at rest when TOKEN_ENCRYPTION_KEYS is set and TOKEN_ENCRYPTION_SEAL=true
// (src/util/secretBox.ts); with the keys alone, writes stay plaintext.
const CREATE_CLICKUP_WEBHOOK_SUBSCRIPTIONS_TABLE = `
CREATE TABLE IF NOT EXISTS clickup_webhook_subscriptions (
  id                   SERIAL PRIMARY KEY,
  user_id              INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id         VARCHAR(100) NOT NULL,
  clickup_webhook_id   VARCHAR(100) NOT NULL,
  shared_secret        VARCHAR(255) NOT NULL,
  events               JSONB NOT NULL,
  status               VARCHAR(20) NOT NULL DEFAULT 'active',
  fail_count           INTEGER NOT NULL DEFAULT 0,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(user_id, workspace_id),
  UNIQUE(clickup_webhook_id)
);
`;

// Normalized task-event store. One row per history_item (a single ClickUp
// webhook POST can carry several: e.g. moving a task also fires a status
// change). from_val / to_val are stringified for querying; raw_payload keeps
// the full history_item for anything the routine needs later.
const CREATE_CLICKUP_TASK_EVENTS_TABLE = `
CREATE TABLE IF NOT EXISTS clickup_task_events (
  id                BIGSERIAL PRIMARY KEY,
  subscription_id   INTEGER NOT NULL REFERENCES clickup_webhook_subscriptions(id) ON DELETE CASCADE,
  workspace_id      VARCHAR(100) NOT NULL,
  task_id           VARCHAR(100) NOT NULL,
  event_type        VARCHAR(50) NOT NULL,
  field             VARCHAR(50),
  from_val          TEXT,
  to_val            TEXT,
  actor_id          VARCHAR(100),
  actor_username    VARCHAR(255),
  occurred_at       BIGINT NOT NULL,
  received_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  raw_payload       JSONB NOT NULL
);
`;

const CREATE_CLICKUP_EVENTS_WORKSPACE_TASK_INDEX = `
CREATE INDEX IF NOT EXISTS idx_clickup_events_ws_task_time
  ON clickup_task_events(workspace_id, task_id, occurred_at DESC);
`;

const CREATE_CLICKUP_EVENTS_SUBSCRIPTION_INDEX = `
CREATE INDEX IF NOT EXISTS idx_clickup_events_sub_time
  ON clickup_task_events(subscription_id, occurred_at DESC);
`;

// OAuth access and refresh tokens issued by our token endpoint
// (registerOAuthProxy, webServer.ts), one family per authorization. Only the
// SHA-256 of a token is stored: tokens are 32 random bytes, so a fast hash
// suffices and a database dump yields nothing usable. A rotated refresh token
// is kept (revoked) until it expires, so its reuse can be recognised and the
// whole family revoked; `spent_at` marks that case apart from a revocation.
// `authorized_at` is the family's authorization time, carried forward by every
// rotation. See src/website/oauthTokenStore.ts.
const CREATE_OAUTH_TOKENS_TABLE = `
CREATE TABLE IF NOT EXISTS oauth_tokens (
  id           BIGSERIAL PRIMARY KEY,
  token_hash   CHAR(64) NOT NULL UNIQUE,
  kind         VARCHAR(10) NOT NULL CHECK (kind IN ('access', 'refresh')),
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id    VARCHAR(255) NOT NULL,
  client_name  TEXT,
  scope        TEXT NOT NULL DEFAULT 'mcp',
  family_id    UUID NOT NULL,
  expires_at   TIMESTAMPTZ NOT NULL,
  revoked_at   TIMESTAMPTZ,
  spent_at     TIMESTAMPTZ,
  authorized_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- For a database that ran an earlier build of this table.
ALTER TABLE oauth_tokens ADD COLUMN IF NOT EXISTS spent_at TIMESTAMPTZ;
ALTER TABLE oauth_tokens ADD COLUMN IF NOT EXISTS authorized_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
CREATE INDEX IF NOT EXISTS idx_oauth_tokens_user_client ON oauth_tokens(user_id, client_id);
CREATE INDEX IF NOT EXISTS idx_oauth_tokens_family ON oauth_tokens(family_id);
CREATE INDEX IF NOT EXISTS idx_oauth_tokens_expires ON oauth_tokens(expires_at);
`;

// Settings an admin changes at runtime (sign-up mode, available MCPs). One
// row per key, written only by an admin: nothing seeds it, so a restart never
// overwrites a choice. See src/instanceSettings.ts.
const CREATE_INSTANCE_SETTINGS_TABLE = `
CREATE TABLE IF NOT EXISTS instance_settings (
  key        TEXT PRIMARY KEY,
  value      JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by TEXT NOT NULL
);
`;

// Accounts that sign in through the company directory (LDAP), keyed by the
// directory's stable id, with the last time the directory confirmed them and a
// suspension once it no longer does. See src/auth/ldap/.
const CREATE_LDAP_IDENTITIES_TABLE = `
CREATE TABLE IF NOT EXISTS ldap_identities (
  user_id          INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  stable_id        TEXT NOT NULL UNIQUE,
  dn               TEXT NOT NULL,
  username         TEXT NOT NULL,
  checked_at       TIMESTAMPTZ NOT NULL,
  suspended_at     TIMESTAMPTZ,
  suspended_reason TEXT
);
`;

// Slack channel-event subscriptions.
//
// Unlike ClickUp there is no remote object to mirror: Slack event subscriptions
// are declared once on the app, and every workspace event arrives at one
// Request URL. A row here is purely a local interest filter — "this user wants
// these event types from this channel" — which is why there is no
// slack_webhook_id and no per-row shared_secret (verification uses the
// app-level SLACK_SIGNING_SECRET). N users can watch the same channel, so
// ingestion looks rows up by (team, channel) and fans out.
const CREATE_SLACK_EVENT_SUBSCRIPTIONS_TABLE = `
CREATE TABLE IF NOT EXISTS slack_event_subscriptions (
  id             SERIAL PRIMARY KEY,
  user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  team_id        VARCHAR(100) NOT NULL,
  channel_id     VARCHAR(100) NOT NULL,
  events         JSONB NOT NULL,
  match_pattern  TEXT,
  status         VARCHAR(20) NOT NULL DEFAULT 'active',
  fail_count     INTEGER NOT NULL DEFAULT 0,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(user_id, team_id, channel_id)
);
`;

// Captured Slack events, one row per (subscription, event).
//
// UNIQUE(subscription_id, event_id) is load-bearing in a way the ClickUp
// equivalent isn't: Slack retries any delivery it doesn't get a prompt 2xx for
// (flagging the retry in X-Slack-Retry-Num), so without a dedup key a single
// slow response duplicates every event in the window. Slack's own `event_id`
// is the natural key — ClickUp never provided one.
const CREATE_SLACK_CHANNEL_EVENTS_TABLE = `
CREATE TABLE IF NOT EXISTS slack_channel_events (
  id               BIGSERIAL PRIMARY KEY,
  subscription_id  INTEGER NOT NULL REFERENCES slack_event_subscriptions(id) ON DELETE CASCADE,
  team_id          VARCHAR(100) NOT NULL,
  channel_id       VARCHAR(100) NOT NULL,
  event_id         VARCHAR(100) NOT NULL,
  event_type       VARCHAR(50) NOT NULL,
  message_ts       VARCHAR(50),
  thread_ts        VARCHAR(50),
  actor_id         VARCHAR(100),
  text             TEXT,
  occurred_at      BIGINT NOT NULL,
  received_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  raw_payload      JSONB NOT NULL,
  UNIQUE(subscription_id, event_id)
);
`;

const CREATE_SLACK_EVENTS_CHANNEL_INDEX = `
CREATE INDEX IF NOT EXISTS idx_slack_events_team_channel_time
  ON slack_channel_events(team_id, channel_id, occurred_at DESC);
`;

const CREATE_SLACK_EVENTS_SUBSCRIPTION_INDEX = `
CREATE INDEX IF NOT EXISTS idx_slack_events_sub_time
  ON slack_channel_events(subscription_id, occurred_at DESC);
`;

// Deployment-level ingest health, one row per outcome branch.
//
// Exists because the single hardest Slack-events question — "is Slack calling
// this deployment at all?" — was previously answerable only by grepping stderr,
// which an MCP tool cannot do. Without it, "zero events stored" is identical
// for a Request URL that was never configured, a signing-secret mismatch, an
// app that has message.im disabled, and a matchPattern that filters everything.
//
// Keyed by branch (not append-only) on purpose: the endpoint is public and
// unauthenticated, so an append-only log would be a free way for anyone to
// grow the database. One row per IngestBranch bounds the table at ~13 rows
// forever, with no pruner. No message text is stored — same rule as the
// [slack-ingest] log lines (see eventHelpers' module header).
const CREATE_SLACK_INGEST_HEALTH_TABLE = `
CREATE TABLE IF NOT EXISTS slack_ingest_health (
  branch           VARCHAR(32) PRIMARY KEY,
  delivery_count   BIGINT NOT NULL DEFAULT 0,
  last_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_team_id     VARCHAR(100),
  last_channel_id  VARCHAR(100),
  last_event_type  VARCHAR(50)
);
`;

// Lookup path for ingestion: one POST arrives per event and must find every
// subscription interested in that (team, channel).
const CREATE_SLACK_SUBSCRIPTIONS_CHANNEL_INDEX = `
CREATE INDEX IF NOT EXISTS idx_slack_subs_team_channel
  ON slack_event_subscriptions(team_id, channel_id);
`;

// Re-hosted images for ClickUp Docs. ClickUp Doc pages render markdown, so an
// image is embedded as ![alt](url) pointing at our own public serve route
// (/images/clickup-doc/:id). Bytes live here; see src/clickup/docImageStore.ts.
const CREATE_CLICKUP_DOC_IMAGES_TABLE = `
CREATE TABLE IF NOT EXISTS clickup_doc_images (
  id          TEXT PRIMARY KEY,
  bytes       BYTEA NOT NULL,
  mime        TEXT NOT NULL,
  byte_size   INTEGER NOT NULL,
  created_by  TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`;

// Content-addressed image blob store (WebP, sha256-keyed). The DDL lives here
// with the other migrations, but all DML is confined to src/images/imageBlobStore.ts
// (the swap-to-R2 seam). STORAGE EXTERNAL disables TOAST compression: WebP is
// already compressed, so column compression would just waste CPU on every write.
const CREATE_IMAGE_BLOBS_TABLE = `
CREATE TABLE IF NOT EXISTS image_blobs (
  key          TEXT PRIMARY KEY,
  data         BYTEA NOT NULL,
  content_type TEXT NOT NULL,
  bytes        INT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at   TIMESTAMPTZ
);
`;

const ALTER_IMAGE_BLOBS_STORAGE_EXTERNAL = `
ALTER TABLE image_blobs ALTER COLUMN data SET STORAGE EXTERNAL;
`;

// Retention. NULL means "keep forever" and is the default for every existing
// row and every caller that doesn't opt in, so adding this column changes no
// current behaviour.
//
// Expiry is a property of the USE CASE, not of the bytes. A ClickUp Doc image
// must live forever because ClickUp's renderer re-fetches it on every page
// view; a Slack image re-hosted for insertImageFromUrl is consumed once, since
// Google copies the image into the document at insert time. A single global
// TTL would silently 404 every ClickUp doc image, so callers opt in instead.
const ALTER_IMAGE_BLOBS_ADD_EXPIRES_AT = `
ALTER TABLE image_blobs ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
`;

// Partial index: only expiring rows are ever scanned by the pruner, so
// permanent blobs (the majority) cost nothing to index.
const CREATE_IMAGE_BLOBS_EXPIRES_INDEX = `
CREATE INDEX IF NOT EXISTS idx_image_blobs_expires_at
  ON image_blobs(expires_at) WHERE expires_at IS NOT NULL;
`;

// Tool-call usage analytics, read by the /admin Usage tab. All DML lives in
// src/usage/usageStore.ts. user_id deliberately has no FK: deleting a user
// must never fail because of analytics rows, and the rows age out on their own
// (USAGE_RETENTION_DAYS). Arguments are summarised before they get here — see
// src/usage/argSummary.ts — so no document, email or message body is stored.
const CREATE_TOOL_CALL_EVENTS_TABLE = `
CREATE TABLE IF NOT EXISTS tool_call_events (
  id             BIGSERIAL PRIMARY KEY,
  ts             TIMESTAMPTZ NOT NULL DEFAULT now(),
  user_id        INT,
  instance_id    TEXT,
  session_id     TEXT,
  mcp_slug       TEXT NOT NULL,
  tool           TEXT NOT NULL,
  surface        TEXT NOT NULL,
  client_name    TEXT,
  client_version TEXT,
  duration_ms    INT NOT NULL,
  ok             BOOLEAN NOT NULL,
  error_kind     TEXT,
  error_message  TEXT,
  arg_keys       TEXT[],
  arg_preview    JSONB,
  arg_bytes      INT
);
CREATE INDEX IF NOT EXISTS idx_tool_call_events_ts ON tool_call_events(ts);
CREATE INDEX IF NOT EXISTS idx_tool_call_events_user_ts ON tool_call_events(user_id, ts);
CREATE INDEX IF NOT EXISTS idx_tool_call_events_tool_ts ON tool_call_events(mcp_slug, tool, ts);
`;

// The Storage MCP's schema-enforced collections. All DML lives in
// src/storage/store.ts. Data is the user's own content, so — unlike the
// analytics table — it cascades away with the user. A record's `key` is copied
// from data[key_field] by the app so a natural key (a profile URL) can upsert.
const CREATE_STORAGE_TABLES = `
CREATE TABLE IF NOT EXISTS storage_collections (
  id          BIGSERIAL PRIMARY KEY,
  user_id     INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  description TEXT NOT NULL,
  fields      JSONB NOT NULL,
  key_field   TEXT,
  ttl_days    INT,
  version     INT NOT NULL DEFAULT 1,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, name)
);
-- Bumped by every record write and migration; NULL until the first one.
ALTER TABLE storage_collections ADD COLUMN IF NOT EXISTS last_write_at TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS storage_records (
  id            TEXT PRIMARY KEY,
  collection_id BIGINT NOT NULL REFERENCES storage_collections(id) ON DELETE CASCADE,
  key           TEXT,
  data          JSONB NOT NULL,
  bytes         INT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (collection_id, key)
);
CREATE INDEX IF NOT EXISTS idx_storage_records_collection_updated ON storage_records(collection_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_storage_records_data ON storage_records USING GIN (data jsonb_path_ops);
CREATE TABLE IF NOT EXISTS storage_migrations (
  id               BIGSERIAL PRIMARY KEY,
  collection_id    BIGINT NOT NULL REFERENCES storage_collections(id) ON DELETE CASCADE,
  version          INT NOT NULL,
  reason           TEXT NOT NULL,
  operations       JSONB NOT NULL,
  records_affected INT NOT NULL,
  applied_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (collection_id, version)
);
`;

// One Storage and one Sandbox connector per user: every connector reaches the
// same per-user data or sandbox, and the connect's check-then-insert alone
// races (two overlapping /connect/<slug> requests both pass the check).
const CREATE_STORAGE_CONNECTION_UNIQUE_INDEX = `
CREATE UNIQUE INDEX IF NOT EXISTS idx_mcp_connections_one_storage
  ON mcp_connections(user_id) WHERE mcp_slug = 'storage';
CREATE UNIQUE INDEX IF NOT EXISTS idx_mcp_connections_one_sandbox
  ON mcp_connections(user_id) WHERE mcp_slug = 'sandbox';
`;

// Add unique constraint on instance_id (each instance must be unique)
const ADD_INSTANCE_ID_UNIQUE_CONSTRAINT = `
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'mcp_connections_instance_id_key'
  ) THEN
    -- First ensure all instance_ids are unique
    UPDATE mcp_connections SET instance_id = instance_id || '-' || id::text
    WHERE instance_id IN (
      SELECT instance_id FROM mcp_connections GROUP BY instance_id HAVING COUNT(*) > 1
    );
    -- Then add the constraint
    ALTER TABLE mcp_connections ADD CONSTRAINT mcp_connections_instance_id_key UNIQUE (instance_id);
  END IF;
END $$;
`;

// Columns that hold credentials sealed at rest (src/util/secretBox.ts). A
// sealed value is longer than the plaintext, so the VARCHAR limits go
// (varchar -> text is binary-coercible: no table rewrite). api_key_hash is
// what API-key lookups match on once api_key is sealed.
const ALTER_FOR_SEALED_SECRETS = `
ALTER TABLE users ALTER COLUMN api_key TYPE TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS api_key_hash CHAR(64);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_api_key_hash ON users(api_key_hash);
ALTER TABLE mcp_catalog ALTER COLUMN google_client_secret TYPE TEXT;
ALTER TABLE clickup_webhook_subscriptions ALTER COLUMN shared_secret TYPE TEXT;
`;

// A one-time credential reset (src/credentialReset.ts) marks every connection
// it emptied; a reconnect clears the flag. credential_resets records each
// applied reset id, so a reset runs once however many services boot with it.
const ALTER_FOR_CREDENTIAL_RESET = `
ALTER TABLE mcp_connections ADD COLUMN IF NOT EXISTS reconnect_required BOOLEAN NOT NULL DEFAULT FALSE;
CREATE TABLE IF NOT EXISTS credential_resets (
  id                TEXT PRIMARY KEY,
  applied_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  users_rotated     INTEGER,
  connections_reset INTEGER
);
`;

/**
 * Wraps a failure after the database connected that must stop the process.
 * initDatabase's catch otherwise falls back to file storage, which for a
 * running deployment means every user's data silently disappears from view.
 */
class FatalDatabaseInitError extends Error {
  constructor(readonly original: unknown) {
    super(`Database initialisation failed after connecting: ${(original as any)?.message || original}`);
    this.name = 'FatalDatabaseInitError';
  }
}

export async function initDatabase(): Promise<void> {
  // Before anything touches storage, in file mode too: a malformed key must
  // stop the boot (src/util/secretBox.ts), not surface later as a storage error.
  const { assertEncryptionConfig } = await import('./util/secretBox.js');
  assertEncryptionConfig();

  const redisUrl = process.env.REDIS_URL;
  const databaseUrl = process.env.DATABASE_URL;

  if (!redisUrl || !databaseUrl) {
    console.error('DATABASE_URL or REDIS_URL not set — using file-based storage.');
    dbAvailable = false;
    return;
  }

  try {
    pool = new Pool({ connectionString: databaseUrl });
    await pool.query('SELECT 1');
    console.error('PostgreSQL connected.');

    redis = new Redis(redisUrl);
    await redis.ping();
    console.error('Redis connected.');

    await pool.query(CREATE_USERS_TABLE);
    console.error('Users table ensured.');

    // Run migrations for users table
    await pool.query(ALTER_USERS_ADD_PASSWORD_COLUMNS);
    console.error('Users password columns ensured.');

    // Make google_id nullable for password-based users
    try {
      await pool.query(ALTER_USERS_MAKE_GOOGLE_ID_NULLABLE);
      console.error('Users google_id made nullable.');
    } catch (err: any) {
      // Ignore if already nullable
      if (!err.message.includes('already')) {
        console.error('Note: google_id column update:', err.message);
      }
    }

    // Make email unique
    await pool.query(ALTER_USERS_MAKE_EMAIL_UNIQUE);
    console.error('Users email unique constraint ensured.');

    await pool.query(CREATE_MCP_CONNECTIONS_TABLE);
    console.error('MCP connections table ensured.');

    await pool.query(CREATE_MCP_CATALOG_TABLE);
    console.error('MCP catalog table ensured.');

    // Add scopes column for existing installations
    await pool.query(ALTER_MCP_CATALOG_ADD_SCOPES);
    console.error('MCP catalog scopes column ensured.');

    // Add Google credentials columns to MCP catalog
    await pool.query(ALTER_MCP_CATALOG_ADD_GOOGLE_CREDENTIALS);
    console.error('MCP catalog Google credentials columns ensured.');

    // Multi-instance support: add new columns
    await pool.query(ALTER_MCP_CONNECTIONS_ADD_INSTANCE_COLUMNS);
    console.error('MCP connections instance columns ensured.');

    // Migrate existing connections to have instance_id/instance_name
    await pool.query(MIGRATE_MCP_CONNECTIONS_INSTANCE_DATA);
    console.error('MCP connections instance data migrated.');

    // Create index for instance_id lookups
    await pool.query(CREATE_MCP_CONNECTIONS_INSTANCE_INDEX);
    console.error('MCP connections instance index ensured.');

    // Drop old unique constraint (user_id, mcp_slug) to allow multiple instances
    await pool.query(DROP_OLD_MCP_CONNECTIONS_CONSTRAINT);
    console.error('Old MCP connections constraint dropped (if existed).');

    // Add unique constraint on instance_id
    await pool.query(ADD_INSTANCE_ID_UNIQUE_CONSTRAINT);
    console.error('MCP connections instance_id unique constraint ensured.');

    // Auth0 subject identifier for JWT-based auth
    await pool.query(ALTER_USERS_ADD_AUTH0_SUB);
    console.error('Users auth0_sub column ensured.');

    // Provider support: add provider columns to mcp_connections
    await pool.query(ALTER_MCP_CONNECTIONS_ADD_PROVIDER_COLUMNS);
    console.error('MCP connections provider columns ensured.');

    // Provider support: add provider columns to mcp_catalog
    await pool.query(ALTER_MCP_CATALOG_ADD_PROVIDER_COLUMNS);
    console.error('MCP catalog provider columns ensured.');

    // ClickUp webhook subscriptions + task event store (PR1: schema + ingestion)
    await pool.query(CREATE_CLICKUP_WEBHOOK_SUBSCRIPTIONS_TABLE);
    console.error('ClickUp webhook subscriptions table ensured.');
    await pool.query(CREATE_CLICKUP_TASK_EVENTS_TABLE);
    console.error('ClickUp task events table ensured.');
    await pool.query(CREATE_CLICKUP_EVENTS_WORKSPACE_TASK_INDEX);
    await pool.query(CREATE_CLICKUP_EVENTS_SUBSCRIPTION_INDEX);
    console.error('ClickUp task events indexes ensured.');
    // Slack channel-event subscriptions + event store
    await pool.query(CREATE_SLACK_EVENT_SUBSCRIPTIONS_TABLE);
    console.error('Slack event subscriptions table ensured.');
    await pool.query(CREATE_SLACK_CHANNEL_EVENTS_TABLE);
    console.error('Slack channel events table ensured.');
    await pool.query(CREATE_SLACK_EVENTS_CHANNEL_INDEX);
    await pool.query(CREATE_SLACK_EVENTS_SUBSCRIPTION_INDEX);
    await pool.query(CREATE_SLACK_SUBSCRIPTIONS_CHANNEL_INDEX);
    console.error('Slack channel events indexes ensured.');
    await pool.query(CREATE_SLACK_INGEST_HEALTH_TABLE);
    console.error('Slack ingest health table ensured.');
    await pool.query(CREATE_CLICKUP_DOC_IMAGES_TABLE);
    console.error('ClickUp doc images table ensured.');
    await pool.query(CREATE_IMAGE_BLOBS_TABLE);
    await pool.query(ALTER_IMAGE_BLOBS_STORAGE_EXTERNAL);
    await pool.query(ALTER_IMAGE_BLOBS_ADD_EXPIRES_AT);
    await pool.query(CREATE_IMAGE_BLOBS_EXPIRES_INDEX);
    console.error('Image blobs table ensured.');
    await pool.query(CREATE_TOOL_CALL_EVENTS_TABLE);
    console.error('Tool call events table ensured.');
    await pool.query(CREATE_STORAGE_TABLES);
    await pool.query(CREATE_STORAGE_CONNECTION_UNIQUE_INDEX);
    console.error('Storage MCP tables ensured.');
    // Under a lock: on the deploy that first creates the table, every service
    // boots at once, and `IF NOT EXISTS` does not stop two concurrent CREATEs
    // from colliding. The loser would fall back to file storage.
    await withSchemaLock(pool, (c) => c.query(CREATE_OAUTH_TOKENS_TABLE));
    console.error('OAuth tokens table ensured.');
    await withSchemaLock(pool, (c) => c.query(CREATE_INSTANCE_SETTINGS_TABLE));
    console.error('Instance settings table ensured.');
    await withSchemaLock(pool, (c) => c.query(CREATE_LDAP_IDENTITIES_TABLE));
    console.error('LDAP identities table ensured.');

    // Seal stored credentials (or re-seal after a key rotation) before any
    // store reads them. Dynamic import: secretsBackfill imports nothing from
    // the stores, but keeping it out of db.ts's static graph keeps it that way.
    try {
      await pool.query(ALTER_FOR_SEALED_SECRETS);
      const { backfillStoredSecrets } = await import('./secretsBackfill.js');
      await backfillStoredSecrets(pool, redis);
    } catch (err) {
      throw new FatalDatabaseInitError(err);
    }

    // The flag column exists before any store reads it, and a requested
    // credential reset happens before this process serves a request. Fatal on
    // failure: a reset that silently did not happen leaves stolen credentials
    // working (credentialReset.ts).
    try {
      await withSchemaLock(pool, (c) => c.query(ALTER_FOR_CREDENTIAL_RESET));
      const { runCredentialResetIfRequested } = await import('./credentialReset.js');
      const report = await runCredentialResetIfRequested(pool, redis);
      if (report?.applied) {
        console.error(
          `[credential-reset] ${report.id} applied: ${report.usersRotated} API keys replaced, `
          + `${report.oauthTokensRevoked} OAuth tokens revoked, ${report.connectionsReset} connections must reconnect, `
          + `${report.redisKeysDeleted} Redis keys deleted`,
        );
      } else if (report) {
        console.error(`[credential-reset] ${report.id} already applied; nothing to do`);
      }
    } catch (err) {
      throw new FatalDatabaseInitError(err);
    }

    dbAvailable = true;

    // Kick off the retention scheduler now that dbAvailable=true. Dynamic
    // import to avoid a boot-time cycle with the clickup module.
    try {
      const { startTaskEventRetentionScheduler } = await import('./clickup/taskEventStore.js');
      startTaskEventRetentionScheduler();
    } catch (err: any) {
      console.error('[db] failed to start ClickUp event retention scheduler:', err?.message || err);
    }
    try {
      const { startSlackEventRetentionScheduler } = await import('./slack/eventStore.js');
      startSlackEventRetentionScheduler();
    } catch (err: any) {
      console.error('[db] failed to start Slack event retention scheduler:', err?.message || err);
    }
    try {
      const { startImageBlobRetentionScheduler } = await import('./images/imageBlobStore.js');
      startImageBlobRetentionScheduler();
    } catch (err: any) {
      console.error('[db] failed to start image blob retention scheduler:', err?.message || err);
    }
    try {
      const { startUsageRetentionScheduler, startUsageFlushTimer } = await import('./usage/usageStore.js');
      startUsageFlushTimer();
      startUsageRetentionScheduler();
    } catch (err: any) {
      console.error('[db] failed to start usage tracking:', err?.message || err);
    }
  } catch (err) {
    await cleanupPartial();
    dbAvailable = false;
    if (err instanceof FatalDatabaseInitError) {
      console.error(`FATAL: ${err.message}`);
      throw err.original;
    }
    console.error('Failed to connect to database(s), falling back to file storage:', err);
  }
}

/** Advisory-lock key serialising boot-time DDL across processes. */
const SCHEMA_LOCK_KEY = 0x414d4350; // 'AMCP'

/** Runs fn on one connection while holding the cluster-wide schema lock. */
async function withSchemaLock<T>(p: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await p.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [SCHEMA_LOCK_KEY]);
    try {
      return await fn(client);
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [SCHEMA_LOCK_KEY]).catch(() => {});
    }
  } finally {
    client.release();
  }
}

async function cleanupPartial(): Promise<void> {
  if (redis) {
    try { redis.disconnect(); } catch {}
    redis = null;
  }
  if (pool) {
    try { await pool.end(); } catch {}
    pool = null;
  }
}

/** Flushes buffered usage events, then closes Redis and Postgres. */
export async function closeDatabase(): Promise<void> {
  // Drain buffered usage events while the pool is still open. Best-effort and
  // dynamic for the same cycle reason as the schedulers above.
  if (pool) {
    try {
      const { flushUsageEvents, stopUsageTimers } = await import('./usage/usageStore.js');
      stopUsageTimers();
      await flushUsageEvents();
    } catch (err: any) {
      console.error('[usage] final flush failed:', err?.message || err);
    }
  }
  if (redis) {
    redis.disconnect();
    redis = null;
    console.error('Redis disconnected.');
  }
  if (pool) {
    await pool.end();
    pool = null;
    console.error('PostgreSQL disconnected.');
  }
  dbAvailable = false;
}

export function getRedis(): Redis {
  if (!redis) throw new Error('Redis not initialized');
  return redis;
}

export function getPool(): pg.Pool {
  if (!pool) throw new Error('PostgreSQL pool not initialized');
  return pool;
}

export function isDatabaseAvailable(): boolean {
  return dbAvailable;
}

// src/mcpCatalogStore.ts
import * as fs from 'fs/promises';
import { stripTrailingSlashes } from './util/url.js';
import * as path from 'path';
import { isDatabaseAvailable, getPool } from './db.js';
import { GITHUB_AUTHORIZE_URL, GITHUB_TOKEN_URL, GITHUB_OAUTH_SCOPES } from './github/oauthCallback.js';
import { SUPABASE_AUTHORIZE_URL, SUPABASE_TOKEN_URL } from './supabase/oauthCallback.js';
import { sealString, openOptionalString } from './util/secretBox.js';

const DATA_DIR = process.env.DATA_DIR || './data';
const CATALOG_FILE = path.join(DATA_DIR, 'mcp-catalog.json');

export interface McpCatalogEntry {
  id: number;
  slug: string;
  name: string;
  description: string;
  iconUrl: string | null;
  mcpUrl: string;
  scopes: string[];
  googleClientId: string | null;
  googleClientSecret: string | null;
  oauthScopes: string[];
  isLocal: boolean;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
  provider?: string;                 // 'google' | 'clickup'
  oauthAuthorizationUrl?: string;    // e.g. 'https://app.clickup.com/api'
  oauthTokenUrl?: string;            // e.g. 'https://api.clickup.com/api/v2/oauth/token'
}

// ---------- File-based storage (fallback) ----------

let catalog: McpCatalogEntry[] = [];
let loaded = false;
let writeLock: Promise<void> = Promise.resolve();
let nextId = 1;

async function ensureDataDir(): Promise<void> {
  await fs.mkdir(DATA_DIR, { recursive: true });
}

async function fileLoadCatalog(): Promise<void> {
  if (loaded) return;
  await ensureDataDir();
  try {
    const content = await fs.readFile(CATALOG_FILE, 'utf-8');
    catalog = (JSON.parse(content) as McpCatalogEntry[]).map(e => ({
      ...e,
      googleClientSecret: openOptionalString(e.googleClientSecret),
    }));
    nextId = catalog.length > 0 ? Math.max(...catalog.map(e => e.id)) + 1 : 1;
    loaded = true;
    console.error(`Loaded ${catalog.length} MCP catalog entries from ${CATALOG_FILE}`);
  } catch (err: any) {
    if (err.code === 'ENOENT') {
      catalog = [];
      loaded = true;
      console.error('No existing MCP catalog file, starting fresh.');
    } else {
      throw err;
    }
  }
}

async function saveCatalog(): Promise<void> {
  writeLock = writeLock.then(async () => {
    await ensureDataDir();
    const onDisk = catalog.map(e => ({
      ...e,
      googleClientSecret: e.googleClientSecret ? sealString(e.googleClientSecret) : e.googleClientSecret,
    }));
    await fs.writeFile(CATALOG_FILE, JSON.stringify(onDisk, null, 2));
  });
  await writeLock;
}

async function fileListMcpCatalogs(): Promise<McpCatalogEntry[]> {
  await fileLoadCatalog();
  return catalog.filter(e => e.isActive);
}

async function fileListAllMcpCatalogs(): Promise<McpCatalogEntry[]> {
  await fileLoadCatalog();
  return [...catalog].sort((a, b) => a.name.localeCompare(b.name));
}

async function fileGetMcpCatalog(slug: string): Promise<McpCatalogEntry | null> {
  await fileLoadCatalog();
  return catalog.find(e => e.slug === slug && e.isActive) || null;
}

async function fileCreateMcpCatalog(
  entry: Omit<McpCatalogEntry, 'id' | 'createdAt' | 'updatedAt'>
): Promise<McpCatalogEntry> {
  await fileLoadCatalog();

  // Check if slug already exists
  const existing = catalog.find(e => e.slug === entry.slug);
  if (existing) {
    // Update existing entry
    existing.name = entry.name;
    existing.description = entry.description;
    existing.iconUrl = entry.iconUrl;
    existing.mcpUrl = entry.mcpUrl;
    existing.scopes = entry.scopes;
    existing.googleClientId = entry.googleClientId || existing.googleClientId;
    existing.googleClientSecret = entry.googleClientSecret || existing.googleClientSecret;
    existing.oauthScopes = entry.oauthScopes || existing.oauthScopes;
    existing.isLocal = entry.isLocal;
    existing.isActive = entry.isActive;
    if (entry.provider !== undefined) existing.provider = entry.provider;
    if (entry.oauthAuthorizationUrl !== undefined) existing.oauthAuthorizationUrl = entry.oauthAuthorizationUrl;
    if (entry.oauthTokenUrl !== undefined) existing.oauthTokenUrl = entry.oauthTokenUrl;
    existing.updatedAt = new Date().toISOString();
    await saveCatalog();
    return existing;
  }

  const newEntry: McpCatalogEntry = {
    id: nextId++,
    slug: entry.slug,
    name: entry.name,
    description: entry.description,
    iconUrl: entry.iconUrl,
    mcpUrl: entry.mcpUrl,
    scopes: entry.scopes,
    googleClientId: entry.googleClientId || null,
    googleClientSecret: entry.googleClientSecret || null,
    oauthScopes: entry.oauthScopes || [],
    isLocal: entry.isLocal,
    isActive: entry.isActive,
    provider: entry.provider,
    oauthAuthorizationUrl: entry.oauthAuthorizationUrl,
    oauthTokenUrl: entry.oauthTokenUrl,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  catalog.push(newEntry);
  await saveCatalog();
  return newEntry;
}

// ---------- Database-backed storage ----------

async function dbListMcpCatalogs(): Promise<McpCatalogEntry[]> {
  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT id, slug, name, description, icon_url, mcp_url, scopes, google_client_id, google_client_secret, oauth_scopes, is_local, is_active, created_at, updated_at, provider, oauth_authorization_url, oauth_token_url
     FROM mcp_catalog
     WHERE is_active = true
     ORDER BY name`
  );
  return rows.map(mapRowToEntry);
}

async function dbListAllMcpCatalogs(): Promise<McpCatalogEntry[]> {
  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT id, slug, name, description, icon_url, mcp_url, scopes, google_client_id, google_client_secret, oauth_scopes, is_local, is_active, created_at, updated_at, provider, oauth_authorization_url, oauth_token_url
     FROM mcp_catalog
     ORDER BY name`
  );
  return rows.map(mapRowToEntry);
}

async function dbGetMcpCatalog(slug: string): Promise<McpCatalogEntry | null> {
  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT id, slug, name, description, icon_url, mcp_url, scopes, google_client_id, google_client_secret, oauth_scopes, is_local, is_active, created_at, updated_at, provider, oauth_authorization_url, oauth_token_url
     FROM mcp_catalog
     WHERE slug = $1 AND is_active = true`,
    [slug]
  );
  if (rows.length === 0) return null;
  return mapRowToEntry(rows[0]);
}

async function dbCreateMcpCatalog(
  entry: Omit<McpCatalogEntry, 'id' | 'createdAt' | 'updatedAt'>
): Promise<McpCatalogEntry> {
  const pool = getPool();
  const now = new Date();
  const scopesJson = JSON.stringify(entry.scopes);
  const oauthScopesJson = JSON.stringify(entry.oauthScopes || []);

  // The OAuth URLs go in as `?? null`, not `|| null`: an empty string is how an
  // env-gated seed (Outline, Redmine, GitHub) says "OAuth is OFF now", and
  // turning it into NULL let the COALESCE below keep the URL from the last boot
  // that had credentials, so the dashboard went on offering "Connect with X"
  // against an app the deployment no longer configures. Only `undefined`
  // means "leave it as stored", matching the file backend above.
  const { rows } = await pool.query(
    `INSERT INTO mcp_catalog (slug, name, description, icon_url, mcp_url, scopes, google_client_id, google_client_secret, oauth_scopes, is_local, is_active, created_at, updated_at, provider, oauth_authorization_url, oauth_token_url)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12, $13, $14, $15)
     ON CONFLICT (slug) DO UPDATE SET
       name = EXCLUDED.name,
       description = EXCLUDED.description,
       icon_url = EXCLUDED.icon_url,
       mcp_url = EXCLUDED.mcp_url,
       scopes = EXCLUDED.scopes,
       google_client_id = COALESCE(EXCLUDED.google_client_id, mcp_catalog.google_client_id),
       google_client_secret = COALESCE(EXCLUDED.google_client_secret, mcp_catalog.google_client_secret),
       oauth_scopes = COALESCE(EXCLUDED.oauth_scopes, mcp_catalog.oauth_scopes),
       is_local = EXCLUDED.is_local,
       is_active = EXCLUDED.is_active,
       updated_at = EXCLUDED.updated_at,
       provider = COALESCE(EXCLUDED.provider, mcp_catalog.provider),
       oauth_authorization_url = COALESCE(EXCLUDED.oauth_authorization_url, mcp_catalog.oauth_authorization_url),
       oauth_token_url = COALESCE(EXCLUDED.oauth_token_url, mcp_catalog.oauth_token_url)
     RETURNING id, slug, name, description, icon_url, mcp_url, scopes, google_client_id, google_client_secret, oauth_scopes, is_local, is_active, created_at, updated_at, provider, oauth_authorization_url, oauth_token_url`,
    [entry.slug, entry.name, entry.description, entry.iconUrl, entry.mcpUrl, scopesJson, entry.googleClientId || null, entry.googleClientSecret ? sealString(entry.googleClientSecret) : null, oauthScopesJson, entry.isLocal, entry.isActive, now, entry.provider || 'google', entry.oauthAuthorizationUrl ?? null, entry.oauthTokenUrl ?? null]
  );

  return mapRowToEntry(rows[0]);
}

function mapRowToEntry(row: any): McpCatalogEntry {
  let scopes: string[] = [];
  if (row.scopes) {
    try {
      scopes = typeof row.scopes === 'string' ? JSON.parse(row.scopes) : row.scopes;
    } catch {
      scopes = [];
    }
  }
  let oauthScopes: string[] = [];
  if (row.oauth_scopes) {
    try {
      oauthScopes = typeof row.oauth_scopes === 'string' ? JSON.parse(row.oauth_scopes) : row.oauth_scopes;
    } catch {
      oauthScopes = [];
    }
  }
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description || '',
    iconUrl: row.icon_url,
    mcpUrl: row.mcp_url,
    scopes,
    googleClientId: row.google_client_id || null,
    // Sealed at rest only with TOKEN_ENCRYPTION_KEYS set and TOKEN_ENCRYPTION_SEAL=true
    // (src/util/secretBox.ts).
    googleClientSecret: openOptionalString(row.google_client_secret) || null,
    oauthScopes,
    isLocal: row.is_local,
    isActive: row.is_active,
    provider: row.provider || 'google',
    oauthAuthorizationUrl: row.oauth_authorization_url || undefined,
    oauthTokenUrl: row.oauth_token_url || undefined,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
  };
}

// ---------- Public API ----------

export async function listMcpCatalogs(): Promise<McpCatalogEntry[]> {
  if (isDatabaseAvailable()) {
    return dbListMcpCatalogs();
  }
  return fileListMcpCatalogs();
}

/**
 * Every catalog row, including the ones the server configuration turned off
 * (is_active false). Only for the admin Settings tab; everything users see
 * goes through listMcpCatalogs.
 */
export async function listAllMcpCatalogs(): Promise<McpCatalogEntry[]> {
  if (isDatabaseAvailable()) {
    return dbListAllMcpCatalogs();
  }
  return fileListAllMcpCatalogs();
}

export async function getMcpCatalog(slug: string): Promise<McpCatalogEntry | null> {
  if (isDatabaseAvailable()) {
    return dbGetMcpCatalog(slug);
  }
  return fileGetMcpCatalog(slug);
}

export async function createMcpCatalog(
  entry: Omit<McpCatalogEntry, 'id' | 'createdAt' | 'updatedAt'>
): Promise<McpCatalogEntry> {
  if (isDatabaseAvailable()) {
    return dbCreateMcpCatalog(entry);
  }
  return fileCreateMcpCatalog(entry);
}

/** The local URL normalizer seedDefaultCatalogs hands to its per-provider helpers. */
type NormalizeUrl = (url: string | undefined, defaultPath: string) => string;

/**
 * Seed the Redmine catalog row.
 *
 * Extracted from seedDefaultCatalogs because its env gating is the most
 * branch-heavy of any provider here, and inlining it pushed that function past
 * the cognitive-complexity budget.
 */
async function seedRedmineCatalog(normalizeUrl: NormalizeUrl): Promise<void> {
  // Redmine MCP
  //
  // Env-gated dual mode, same shape as Outline above, and for a stronger
  // reason: Redmine is ALWAYS self-hosted, so the OAuth endpoints are derived
  // from REDMINE_BASE_URL rather than being constants, and the OAuth
  // application behind REDMINE_CLIENT_ID is registered by an administrator on
  // that one instance (<base>/oauth/applications). One client_id therefore
  // serves exactly one Redmine.
  //
  //   OAuth flow    — Redmine 6.1+ only (the Doorkeeper provider landed in
  //                   6.1.0). Admin registers the app with redirect URI
  //                   <BASE_URL>/connect/redmine/callback and sets
  //                   REDMINE_CLIENT_ID + REDMINE_CLIENT_SECRET +
  //                   REDMINE_BASE_URL. Dashboard shows "Connect".
  //   Paste-token   — every other case: Redmine older than 6.1, or any second
  //                   instance whose admin has not registered our app. Each
  //                   user pastes { baseUrl, API key } and the router
  //                   validates via GET <baseUrl>/users/current.json.
  //
  // The paste fallback is not optional garnish — without it the connector is
  // unusable against any Redmine but the one named in env, and 6.1 is recent
  // enough that most installs in the wild cannot do OAuth at all.
  const redmineClientId     = process.env.REDMINE_CLIENT_ID || null;
  const redmineClientSecret = process.env.REDMINE_CLIENT_SECRET || null;
  const redmineOauthEnabled = !!(redmineClientId && redmineClientSecret && process.env.REDMINE_BASE_URL);
  const redmineOauthBaseUrl = stripTrailingSlashes(process.env.REDMINE_BASE_URL || '');
  const redmineMcpUrl       = normalizeUrl(process.env.REDMINE_MCP_URL, '/redmine');

  await createMcpCatalog({
    slug: 'redmine',
    name: 'Redmine MCP',
    description: 'Read and manage Redmine issues, projects, time entries, wiki pages and versions',
    iconUrl: 'https://www.redmine.org/favicon.ico',
    mcpUrl: redmineMcpUrl,
    provider: 'redmine',
    scopes: [],
    googleClientId: redmineClientId,
    googleClientSecret: redmineClientSecret,
    oauthAuthorizationUrl: redmineOauthEnabled ? `${redmineOauthBaseUrl}/oauth/authorize` : '',
    oauthTokenUrl:         redmineOauthEnabled ? `${redmineOauthBaseUrl}/oauth/token`     : '',
    // Redmine uses its own PERMISSION names as OAuth scopes, not OAuth-style
    // strings — these must exist on the instance and be ticked on the
    // registered application, or the authorize request errors instead of
    // showing a consent screen.
    //
    // Note these are a usability boundary, not a security one: Redmine defect
    // #44271 reports that issue edit, notes and delete are authorised from the
    // user's roles alone, with Doorkeeper's scope filter not applying on those
    // paths. Do not rely on a narrow scope to prevent a write.
    oauthScopes: redmineOauthEnabled
      ? [
          'view_project',
          'view_issues', 'add_issues', 'edit_issues', 'delete_issues',
          'manage_issue_relations',
          'view_time_entries', 'log_time', 'edit_time_entries',
          'view_wiki_pages', 'edit_wiki_pages', 'delete_wiki_pages',
          'manage_versions', 'manage_categories', 'manage_members',
        ]
      : [],
    isLocal: !process.env.REDMINE_MCP_URL,
    isActive: true,
  });
}

/**
 * Seed the GitHub catalog row.
 *
 * Env-gated dual mode, like Outline and Redmine, but simpler: github.com is
 * one host, so one OAuth app (registered once, at github.com/settings/developers
 * or as a GitHub App) serves every user and no base URL is involved.
 *
 *   OAuth flow    — GITHUB_CLIENT_ID + GITHUB_CLIENT_SECRET set, with the app's
 *                   callback URL <BASE_URL>/connect/github/callback. Dashboard
 *                   shows "Connect with GitHub". Works for an OAuth App
 *                   (non-expiring token, `scope` honoured) and for a GitHub App
 *                   (expiring token + rotating refresh token, `scope` ignored in
 *                   favour of the app's configured permissions).
 *   Paste-token   — otherwise. Each user pastes a classic or fine-grained
 *                   personal access token, validated via GET /user.
 *
 * The client id/secret must be set on BOTH the web service (this seed and the
 * /connect exchange) and the github MCP service (call-time refresh), or a
 * GitHub App connection works for 8 hours and then 401s.
 */
async function seedGitHubCatalog(normalizeUrl: NormalizeUrl): Promise<void> {
  const githubClientId     = process.env.GITHUB_CLIENT_ID || null;
  const githubClientSecret = process.env.GITHUB_CLIENT_SECRET || null;
  const githubOauthEnabled = !!(githubClientId && githubClientSecret);

  await createMcpCatalog({
    slug: 'github',
    name: 'GitHub MCP Server',
    description: 'Browse repositories, read and commit files, and manage issues and pull requests on GitHub',
    iconUrl: 'https://github.com/favicon.ico',
    mcpUrl: normalizeUrl(process.env.GITHUB_MCP_URL, '/github'),
    provider: 'github',
    scopes: [],
    googleClientId: githubClientId,
    googleClientSecret: githubClientSecret,
    oauthAuthorizationUrl: githubOauthEnabled ? GITHUB_AUTHORIZE_URL : '',
    oauthTokenUrl:         githubOauthEnabled ? GITHUB_TOKEN_URL     : '',
    // See GITHUB_OAUTH_SCOPES for why this is `repo` + `read:org` (and why not `workflow`).
    oauthScopes: githubOauthEnabled ? GITHUB_OAUTH_SCOPES : [],
    isLocal: !process.env.GITHUB_MCP_URL,
    isActive: true,
  });
}

/**
 * Seed the Supabase catalog row.
 *
 * Env-gated dual mode, like GitHub: the Supabase platform is one host, so one
 * OAuth app serves every user and no base URL is involved.
 *
 *   OAuth flow    — SUPABASE_CLIENT_ID + SUPABASE_CLIENT_SECRET set, from an
 *                   OAuth app an organization owner registers in the Supabase
 *                   dashboard (Organization settings → OAuth Apps) with the
 *                   redirect URL <BASE_URL>/connect/supabase/callback. Dashboard
 *                   shows "Connect with Supabase". The app's scopes are chosen
 *                   when it is registered, not per request, so `oauthScopes`
 *                   stays empty and the generic /connect redirect sends no
 *                   `scope` (the ClickUp shape).
 *   Paste-token   — otherwise. Each user pastes a personal access token from
 *                   supabase.com/dashboard/account/tokens, validated via
 *                   GET /v1/organizations.
 *
 * The client id/secret must be set on BOTH the web service (this seed and the
 * /connect exchange) and the supabase MCP service (call-time refresh), or an
 * OAuth connection works until its first access token expires and then 401s.
 *
 * Hidden by default (`SUPABASE_ENABLED`), exactly as browserbase, pinecone and
 * peopleforce-v4: both catalog backends filter on is_active, so an inactive row
 * drops out of /api/v1/catalogs and therefore out of the dashboard's Add Tool
 * list and the public integrations page. The comparison is strict, so
 * SUPABASE_ENABLED=yes leaves it hidden; the seed upserts on every boot, so
 * flipping it is a restart, not a deploy. Seeded rather than skipped so the
 * flag can go back off without orphaning a connection.
 */
async function seedSupabaseCatalog(normalizeUrl: NormalizeUrl): Promise<void> {
  const supabaseClientId     = process.env.SUPABASE_CLIENT_ID || null;
  const supabaseClientSecret = process.env.SUPABASE_CLIENT_SECRET || null;
  const supabaseOauthEnabled = !!(supabaseClientId && supabaseClientSecret);

  await createMcpCatalog({
    slug: 'supabase',
    name: 'Supabase MCP',
    description: 'Query and manage your Supabase projects — run SQL, apply migrations, read logs and advisors, deploy edge functions and manage branches',
    iconUrl: 'https://supabase.com/favicon/favicon.ico',
    mcpUrl: normalizeUrl(process.env.SUPABASE_MCP_URL, '/supabase'),
    provider: 'supabase',
    scopes: [],
    googleClientId: supabaseClientId,
    googleClientSecret: supabaseClientSecret,
    oauthAuthorizationUrl: supabaseOauthEnabled ? SUPABASE_AUTHORIZE_URL : '',
    oauthTokenUrl:         supabaseOauthEnabled ? SUPABASE_TOKEN_URL     : '',
    oauthScopes: [],
    isLocal: !process.env.SUPABASE_MCP_URL,
    isActive: process.env.SUPABASE_ENABLED === 'true',
  });
}

export async function seedDefaultCatalogs(): Promise<void> {
  console.error('Seeding default MCP catalog entries...');

  // For multi-service deployments, MCP URLs can be set via environment variables
  // e.g., GOOGLE_DOCS_MCP_URL=https://google-docs-mcp-production.up.railway.app/mcp
  // If not set, falls back to relative paths (for single-service MCP_MODE=all deployments)
  const normalizeUrl = (url: string | undefined, defaultPath: string): string => {
    if (!url) return defaultPath;
    // Add https:// if missing protocol
    if (!url.startsWith('http://') && !url.startsWith('https://') && !url.startsWith('/')) {
      return 'https://' + url;
    }
    return url;
  };

  const googleDocsMcpUrl = normalizeUrl(process.env.GOOGLE_DOCS_MCP_URL, '/mcp');
  const googleCalendarMcpUrl = normalizeUrl(process.env.GOOGLE_CALENDAR_MCP_URL, '/calendar');
  const googleSheetsMcpUrl = normalizeUrl(process.env.GOOGLE_SHEETS_MCP_URL, '/sheets');

  // Per-MCP Google credentials allow each MCP to use its own Google Cloud project.
  // If set, these are stored in the catalog so all services (website, MCP, REST API)
  // use the same OAuth client for token operations.
  const googleDocsClientId = process.env.GOOGLE_DOCS_CLIENT_ID || null;
  const googleDocsClientSecret = process.env.GOOGLE_DOCS_CLIENT_SECRET || null;
  const googleCalendarClientId = process.env.GOOGLE_CALENDAR_CLIENT_ID || null;
  const googleCalendarClientSecret = process.env.GOOGLE_CALENDAR_CLIENT_SECRET || null;
  const googleSheetsClientId = process.env.GOOGLE_SHEETS_CLIENT_ID || null;
  const googleSheetsClientSecret = process.env.GOOGLE_SHEETS_CLIENT_SECRET || null;
  const googleGmailClientId = process.env.GOOGLE_GMAIL_CLIENT_ID || null;
  const googleGmailClientSecret = process.env.GOOGLE_GMAIL_CLIENT_SECRET || null;

  const googleGmailMcpUrl = normalizeUrl(process.env.GOOGLE_GMAIL_MCP_URL, '/gmail');
  const googleSlidesClientId = process.env.GOOGLE_SLIDES_CLIENT_ID || null;
  const googleSlidesClientSecret = process.env.GOOGLE_SLIDES_CLIENT_SECRET || null;
  const googleSlidesMcpUrl = normalizeUrl(process.env.GOOGLE_SLIDES_MCP_URL, '/slides');
  const googleDriveClientId = process.env.GOOGLE_DRIVE_CLIENT_ID || null;
  const googleDriveClientSecret = process.env.GOOGLE_DRIVE_CLIENT_SECRET || null;
  const googleDriveMcpUrl = normalizeUrl(process.env.GOOGLE_DRIVE_MCP_URL, '/drive');

  console.error(`MCP URLs: google-docs=${googleDocsMcpUrl}, google-calendar=${googleCalendarMcpUrl}, google-sheets=${googleSheetsMcpUrl}, google-gmail=${googleGmailMcpUrl}, google-slides=${googleSlidesMcpUrl}`);
  console.error(`MCP credentials: google-docs=${googleDocsClientId ? 'env' : 'global'}, google-calendar=${googleCalendarClientId ? 'env' : 'global'}, google-sheets=${googleSheetsClientId ? 'env' : 'global'}, google-gmail=${googleGmailClientId ? 'env' : 'global'}, google-slides=${googleSlidesClientId ? 'env' : 'global'}`);

  await createMcpCatalog({
    slug: 'google-docs',
    name: 'Google Docs MCP',
    description: 'Read, write, and manage Google Docs',
    iconUrl: 'https://upload.wikimedia.org/wikipedia/commons/thumb/6/66/Google_Docs_2020_Logo.svg/960px-Google_Docs_2020_Logo.svg.png',
    mcpUrl: googleDocsMcpUrl,
    scopes: [
      'https://www.googleapis.com/auth/documents',
      'https://www.googleapis.com/auth/drive',
    ],
    googleClientId: googleDocsClientId,
    googleClientSecret: googleDocsClientSecret,
    oauthScopes: [
      'https://www.googleapis.com/auth/userinfo.email',
      'https://www.googleapis.com/auth/userinfo.profile',
      'https://www.googleapis.com/auth/documents',
      'https://www.googleapis.com/auth/drive',
    ],
    isLocal: process.env.GOOGLE_DOCS_MCP_URL ? false : true,
    isActive: true,
  });

  await createMcpCatalog({
    slug: 'google-calendar',
    name: 'Google Calendar MCP',
    description: 'Manage Google Calendar events and schedules',
    iconUrl: 'https://fonts.gstatic.com/s/i/productlogos/calendar_2020q4/v13/192px.svg',
    mcpUrl: googleCalendarMcpUrl,
    scopes: [
      'https://www.googleapis.com/auth/calendar',
      'https://www.googleapis.com/auth/calendar.events',
    ],
    googleClientId: googleCalendarClientId,
    googleClientSecret: googleCalendarClientSecret,
    oauthScopes: [
      'https://www.googleapis.com/auth/userinfo.email',
      'https://www.googleapis.com/auth/userinfo.profile',
      'https://www.googleapis.com/auth/calendar',
      'https://www.googleapis.com/auth/calendar.events',
    ],
    isLocal: process.env.GOOGLE_CALENDAR_MCP_URL ? false : true,
    isActive: true,
  });

  await createMcpCatalog({
    slug: 'google-sheets',
    name: 'Google Sheets MCP',
    description: 'Read, write, and manage Google Spreadsheets',
    iconUrl: 'https://www.torontomu.ca/content/dam/google/teach-with-google-apps/sign-up-sheets/sign-up-sheets-1.png',
    mcpUrl: googleSheetsMcpUrl,
    scopes: [
      'https://www.googleapis.com/auth/spreadsheets',
      'https://www.googleapis.com/auth/drive',
    ],
    googleClientId: googleSheetsClientId,
    googleClientSecret: googleSheetsClientSecret,
    oauthScopes: [
      'https://www.googleapis.com/auth/userinfo.email',
      'https://www.googleapis.com/auth/userinfo.profile',
      'https://www.googleapis.com/auth/spreadsheets',
      'https://www.googleapis.com/auth/drive',
    ],
    isLocal: process.env.GOOGLE_SHEETS_MCP_URL ? false : true,
    isActive: true,
  });

  await createMcpCatalog({
    slug: 'google-gmail',
    name: 'Gmail MCP',
    description: 'Send, read, search, and manage Gmail messages and labels',
    iconUrl: 'https://images.icon-icons.com/2642/PNG/512/google_mail_gmail_logo_icon_159346.png',
    mcpUrl: googleGmailMcpUrl,
    scopes: [
      'https://www.googleapis.com/auth/gmail.modify',
      // Filters (createFilter/listFilters/getFilter). Connections made before
      // it was added must reconnect; the tools say so on the 403.
      'https://www.googleapis.com/auth/gmail.settings.basic',
    ],
    googleClientId: googleGmailClientId,
    googleClientSecret: googleGmailClientSecret,
    oauthScopes: [
      'https://www.googleapis.com/auth/userinfo.email',
      'https://www.googleapis.com/auth/userinfo.profile',
      'https://www.googleapis.com/auth/gmail.modify',
      'https://www.googleapis.com/auth/gmail.settings.basic',
    ],
    isLocal: process.env.GOOGLE_GMAIL_MCP_URL ? false : true,
    isActive: true,
  });

  await createMcpCatalog({
    slug: 'google-slides',
    name: 'Google Slides MCP',
    description: 'Create, read, and manage Google Slides presentations',
    iconUrl: 'https://play-lh.googleusercontent.com/DG-zbXPr8LItYD8F2nD4aR_SK_jpkipLBK77YWY-F0cdJt67VFgCHZtRtjsakzTw3EM=w240-h480-rw',
    mcpUrl: googleSlidesMcpUrl,
    scopes: [
      'https://www.googleapis.com/auth/presentations',
      'https://www.googleapis.com/auth/drive',
    ],
    googleClientId: googleSlidesClientId,
    googleClientSecret: googleSlidesClientSecret,
    oauthScopes: [
      'https://www.googleapis.com/auth/userinfo.email',
      'https://www.googleapis.com/auth/userinfo.profile',
      'https://www.googleapis.com/auth/presentations',
      'https://www.googleapis.com/auth/drive',
    ],
    isLocal: process.env.GOOGLE_SLIDES_MCP_URL ? false : true,
    isActive: true,
  });

  await createMcpCatalog({
    slug: 'google-drive',
    name: 'Google Drive MCP',
    description: 'Browse, search, share, and manage files in Google Drive',
    iconUrl: 'https://www.computerhope.com/issues/pictures/google-drive-logo.png',
    mcpUrl: googleDriveMcpUrl,
    scopes: [
      'https://www.googleapis.com/auth/drive',
    ],
    googleClientId: googleDriveClientId,
    googleClientSecret: googleDriveClientSecret,
    oauthScopes: [
      'https://www.googleapis.com/auth/userinfo.email',
      'https://www.googleapis.com/auth/userinfo.profile',
      'https://www.googleapis.com/auth/drive',
    ],
    isLocal: process.env.GOOGLE_DRIVE_MCP_URL ? false : true,
    isActive: true,
  });

  // ClickUp MCP (non-Google provider)
  const clickUpClientId = process.env.CLICKUP_CLIENT_ID || null;
  const clickUpClientSecret = process.env.CLICKUP_CLIENT_SECRET || null;
  const clickUpMcpUrl = normalizeUrl(process.env.CLICKUP_MCP_URL, '/clickup');

  await createMcpCatalog({
    slug: 'clickup',
    name: 'ClickUp MCP',
    description: 'Manage tasks, lists, docs, and time tracking in ClickUp',
    iconUrl: 'https://s3-eu-west-1.amazonaws.com/tpd/logos/596dc4c10000ff0005a6e68f/0x0.png',
    mcpUrl: clickUpMcpUrl,
    provider: 'clickup',
    scopes: [],
    googleClientId: clickUpClientId,
    googleClientSecret: clickUpClientSecret,
    oauthAuthorizationUrl: 'https://app.clickup.com/api',
    oauthTokenUrl: 'https://api.clickup.com/api/v2/oauth/token',
    oauthScopes: [],
    isLocal: !process.env.CLICKUP_MCP_URL,
    isActive: true,
  });

  // Outline MCP
  //
  // Two auth flows are supported and the seed picks between them based on
  // whether an OAuth App has been provisioned (i.e. OUTLINE_CLIENT_ID is set):
  //
  //   OAuth flow    — admin creates an OAuth App on the Outline instance
  //                   (Settings → API → Applications). Sets OUTLINE_CLIENT_ID
  //                   + OUTLINE_CLIENT_SECRET + OUTLINE_BASE_URL. Dashboard
  //                   shows the "Connect" button, /connect/outline runs the
  //                   authorization_code exchange (webServer.ts).
  //   Paste-token   — no admin. Each user creates a Personal API Key in
  //                   Outline (Settings → API Keys → New API Key) and pastes
  //                   { baseUrl, token } into the dashboard's connect form.
  //                   Router validates via POST <baseUrl>/api/auth.info.
  //                   This is the reference implementation's model.
  //
  // If OAuth env vars aren't set the OAuth URLs stay blank, which routes the
  // dashboard through the paste-token flow (empty oauthAuthorizationUrl → the
  // direct-token connect-token endpoint).
  const outlineClientId     = process.env.OUTLINE_CLIENT_ID || null;
  const outlineClientSecret = process.env.OUTLINE_CLIENT_SECRET || null;
  const outlineOauthEnabled = !!(outlineClientId && outlineClientSecret && process.env.OUTLINE_BASE_URL);
  const outlineOauthBaseUrl = process.env.OUTLINE_BASE_URL || '';
  const outlineMcpUrl       = normalizeUrl(process.env.OUTLINE_MCP_URL, '/outline');

  await createMcpCatalog({
    slug: 'outline',
    name: 'Outline Wiki MCP',
    description: 'Read, write, and manage Outline wiki documents and collections',
    iconUrl: 'https://www.getoutline.com/images/icon-desktop.png',
    mcpUrl: outlineMcpUrl,
    provider: 'outline',
    scopes: [],
    googleClientId: outlineClientId,
    googleClientSecret: outlineClientSecret,
    oauthAuthorizationUrl: outlineOauthEnabled ? `${outlineOauthBaseUrl}/oauth/authorize` : '',
    oauthTokenUrl:         outlineOauthEnabled ? `${outlineOauthBaseUrl}/oauth/token`     : '',
    // Outline's MCP surface includes write tools (create/update/delete docs,
    // collections, comments), so request read+write. Scopes are only sent when
    // OAuth is enabled; the paste-token flow ignores them.
    oauthScopes: outlineOauthEnabled ? ['read', 'write'] : [],
    isLocal: !process.env.OUTLINE_MCP_URL,
    isActive: true,
  });

  // Slack Bot MCP (bot-token provider — no OAuth, user pastes xoxb- token)
  const slackBotMcpUrl = normalizeUrl(process.env.SLACK_BOT_MCP_URL, '/slack-bot');

  await createMcpCatalog({
    slug: 'slack-bot',
    name: 'Slack Bot MCP',
    description: 'Read channels and post messages in Slack workspaces via bot token',
    iconUrl: 'https://a.slack-edge.com/80588/marketing/img/icons/icon_slack_hash_colored.png',
    mcpUrl: slackBotMcpUrl,
    provider: 'slack-bot',
    scopes: [],
    googleClientId: null,
    googleClientSecret: null,
    oauthScopes: [],
    isLocal: !process.env.SLACK_BOT_MCP_URL,
    isActive: true,
  });

  // Slack User MCP (OAuth-based with channel allowlist)
  const slackClientId = process.env.SLACK_CLIENT_ID || null;
  const slackClientSecret = process.env.SLACK_CLIENT_SECRET || null;
  const slackUserMcpUrl = normalizeUrl(process.env.SLACK_USER_MCP_URL, '/slack');

  await createMcpCatalog({
    slug: 'slack',
    name: 'Slack MCP',
    description: 'Read and write Slack channels with per-channel access control',
    iconUrl: 'https://a.slack-edge.com/80588/marketing/img/icons/icon_slack_hash_colored.png',
    mcpUrl: slackUserMcpUrl,
    provider: 'slack',
    scopes: [],
    googleClientId: slackClientId,
    googleClientSecret: slackClientSecret,
    oauthAuthorizationUrl: 'https://slack.com/oauth/v2/authorize',
    oauthTokenUrl: 'https://slack.com/api/oauth.v2.access',
    // files:read powers downloadFile AND the file metadata shown in message
    // reads — without it Slack returns file stubs with file_access:
    // 'check_file_info'. search:read powers searchMessages/searchFiles; it is
    // user-token-only, which is why those tools exist on this connector and not
    // on slack-bot. reactions:read lets the channel-event subscriptions capture
    // reaction_added (message events ride on channels:history/groups:history,
    // already above). Every addition here costs every already-connected user a
    // reconnect to re-consent, so batch them rather than shipping one at a time.
    // The second line is one such batch (src/slack/workspaceTools.ts):
    // createChannel, addReaction, uploadFile, getUserProfile (custom fields and
    // email), canvases and lists. Tools reached without them answer Slack's
    // missing_scope with needed/provided, which names the reconnect.
    oauthScopes: ['channels:history', 'channels:read', 'groups:history', 'groups:read', 'im:history', 'im:read', 'im:write', 'mpim:history', 'mpim:read', 'mpim:write', 'chat:write', 'users:read', 'team:read', 'files:read', 'search:read', 'reactions:read',
      'channels:write', 'groups:write', 'reactions:write', 'files:write', 'users.profile:read', 'users:read.email', 'canvases:read', 'canvases:write', 'lists:read', 'lists:write'],
    isLocal: !process.env.SLACK_USER_MCP_URL,
    isActive: true,
  });

  // PeopleForce MCP (paste-token provider — user pastes a personal API key)
  const peopleForceMcpUrl = normalizeUrl(process.env.PEOPLEFORCE_MCP_URL, '/peopleforce');

  await createMcpCatalog({
    slug: 'peopleforce',
    name: 'PeopleForce MCP',
    description: 'Read and manage HR data (employees, departments, leave requests) via PeopleForce API',
    iconUrl: 'https://intercom.help/peopleforce/assets/favicon',
    mcpUrl: peopleForceMcpUrl,
    provider: 'peopleforce',
    scopes: [],
    googleClientId: null,
    googleClientSecret: null,
    oauthAuthorizationUrl: '',
    oauthTokenUrl: '',
    oauthScopes: [],
    isLocal: !process.env.PEOPLEFORCE_MCP_URL,
    isActive: true,
  });

  // PeopleForce v4 MCP (paste-token provider — user pastes a SERVICE ACCOUNT key).
  // A separate catalog entry rather than a mode of the one above because the
  // credentials are mutually exclusive: a service-account key only works
  // against /api/v4 and a Company key only against v1-v3, so a user who wants
  // both surfaces connects both. The v4 surface is also a different set, not a
  // superset — no recruitment, leave, knowledge base, skills or KPIs.
  //
  // Hidden by default while the connector is still being shaken out. Both
  // catalog backends filter on is_active, so an inactive row disappears from
  // /api/v1/catalogs and therefore from the dashboard's Add Tool list and the
  // public integrations page. Set PEOPLEFORCE_V4_ENABLED=true to bring it
  // back — the seed upserts on every boot, so it is a restart, not a deploy.
  //
  // The row is still seeded rather than skipped: dropping it entirely would
  // orphan any existing connection, and keeping it lets the flag flip both
  // ways without a migration.
  const peopleForceV4McpUrl = normalizeUrl(process.env.PEOPLEFORCE_V4_MCP_URL, '/peopleforce-v4');
  const peopleForceV4Enabled = process.env.PEOPLEFORCE_V4_ENABLED === 'true';

  await createMcpCatalog({
    slug: 'peopleforce-v4',
    name: 'PeopleForce v4 MCP',
    description: 'PeopleForce Company API v4 (service account key): people, terminations, org structure, objectives, reviews, surveys and compliance cases',
    iconUrl: 'https://intercom.help/peopleforce/assets/favicon',
    mcpUrl: peopleForceV4McpUrl,
    provider: 'peopleforce-v4',
    scopes: [],
    googleClientId: null,
    googleClientSecret: null,
    oauthAuthorizationUrl: '',
    oauthTokenUrl: '',
    oauthScopes: [],
    isLocal: !process.env.PEOPLEFORCE_V4_MCP_URL,
    isActive: peopleForceV4Enabled,
  });

  // HubSpot MCP — OAuth 2.0 ("Connect with HubSpot") by default. The catalog
  // always advertises the OAuth endpoints so the dashboard shows the Connect
  // button (never the paste-token form). The client_id/secret come from a
  // registered HubSpot app via HUBSPOT_CLIENT_ID / HUBSPOT_CLIENT_SECRET —
  // these MUST be set (on both the web service and the hubspot MCP service) or
  // the connect flow has no client and fails. Redirect URL to register in the
  // HubSpot app: <BASE_URL>/connect/hubspot/callback.
  const hubspotClientId = process.env.HUBSPOT_CLIENT_ID || null;
  const hubspotClientSecret = process.env.HUBSPOT_CLIENT_SECRET || null;
  const hubspotMcpUrl = normalizeUrl(process.env.HUBSPOT_MCP_URL, '/hubspot');

  await createMcpCatalog({
    slug: 'hubspot',
    name: 'HubSpot MCP',
    description: 'Read, search, and manage HubSpot CRM data (contacts, companies, deals, properties, activities) via the CRM API',
    iconUrl: 'https://www.hubspot.com/hubfs/HubSpot_Logos/HubSpot-Inversed-Favicon.png',
    mcpUrl: hubspotMcpUrl,
    provider: 'hubspot',
    scopes: [],
    googleClientId: hubspotClientId,
    googleClientSecret: hubspotClientSecret,
    oauthAuthorizationUrl: 'https://app.hubspot.com/oauth/authorize',
    oauthTokenUrl: 'https://api.hubapi.com/oauth/v1/token',
    // Granular CRM scopes the tools use. Must be a subset of what the HubSpot
    // app is configured to request.
    oauthScopes: [
      'crm.objects.contacts.read', 'crm.objects.contacts.write',
      'crm.objects.companies.read', 'crm.objects.companies.write',
      'crm.objects.deals.read', 'crm.objects.deals.write',
      'crm.schemas.contacts.read', 'crm.schemas.contacts.write',
      'crm.schemas.companies.read', 'crm.schemas.companies.write',
      'crm.schemas.deals.read', 'crm.schemas.deals.write',
      'tickets', 'conversations.read',
      // Without sales-email-read, getCompanyActivity gets EMAIL engagement
      // bodies redacted (meetings/calls come through fine).
      'sales-email-read',
      // listUsers / listTeams. HubSpot's scope reference lists both as
      // "Available to all accounts", so they cannot fail consent on a Free or
      // Starter portal. The HubSpot app must list them too (app settings →
      // Auth → scopes), and existing connections reconnect to get them.
      'settings.users.read', 'settings.users.teams.read',
      // Engagement writes/deletes (createNote / createTask / logCall /
      // logMeeting / deleteEngagement) need NO extra scope: HubSpot's notes,
      // tasks, calls, and meetings APIs all document their requirement as
      // crm.objects.contacts.read + .write, already granted above.
      // Do NOT add crm.objects.{notes,tasks,calls,meetings}.* — no such scope
      // exists in HubSpot's public list, and an unknown scope makes the whole
      // consent flow fail, taking every HubSpot connection down with it.
      // If an engagement write 401/403s, check the scopes actually granted on
      // the token (GET /oauth/v1/access-tokens/{token}) rather than guessing
      // at a new scope string.
    ],
    isLocal: !process.env.HUBSPOT_MCP_URL,
    isActive: true,
  });

  // Browserbase MCP (API-key provider — no OAuth, user pastes a key).
  //
  // The empty/absent OAuth URLs are load-bearing, not an omission: the
  // dashboard decides whether to show the paste-token form by checking that
  // oauthAuthorizationUrl is unset, so filling them in would route Connect to
  // /connect/browserbase, which 400s for a paste-token provider.
  //
  // Note the key itself is NEVER read from env here. BROWSERBASE_API_KEY and
  // BROWSERBASE_PROJECT_ID are already taken by the e2e cloud-browser
  // transport in .github/workflows/e2e-smoke.yml, and a shared env key would
  // serve one tenant's browser to another anyway — the credential is
  // per-connection, in providerTokens.
  //
  // Hidden by default, the same way peopleforce-v4 is: both catalog backends
  // filter on is_active, so an inactive row drops out of /api/v1/catalogs and
  // therefore out of the dashboard's Add Tool list and the public integrations
  // page. Set BROWSERBASE_ENABLED=true to bring it back — the seed upserts on
  // every boot, so that is a restart, not a deploy, and the comparison is strict
  // so BROWSERBASE_ENABLED=yes leaves it hidden.
  //
  // Still SEEDED rather than skipped, for the reason the v4 row is: dropping it
  // would orphan any existing connection. Note what hiding costs such a
  // connection, because it is not nothing — getMcpCatalog filters on is_active
  // too, so the entry reads as MISSING to the dashboard: renderInstanceRow
  // degrades to the raw slug and a fallback icon, and getMcpUrl returns '', so
  // Copy URL silently yields an empty string. The connection itself keeps
  // working (mcp:browserbase stays in scopeMap either way) — it is the dashboard
  // affordances that degrade.
  const browserbaseMcpUrl = normalizeUrl(process.env.BROWSERBASE_MCP_URL, '/browserbase');
  const browserbaseEnabled = process.env.BROWSERBASE_ENABLED === 'true';

  await createMcpCatalog({
    slug: 'browserbase',
    name: 'Browserbase MCP',
    description: 'Drive a real cloud browser — open pages, click, fill forms and extract data from sites with no API',
    iconUrl: 'https://www.browserbase.com/favicon.ico',
    mcpUrl: browserbaseMcpUrl,
    provider: 'browserbase',
    scopes: [],
    googleClientId: null,
    googleClientSecret: null,
    oauthScopes: [],
    isLocal: !process.env.BROWSERBASE_MCP_URL,
    isActive: browserbaseEnabled,
  });

  // Pinecone MCP (API-key provider — no OAuth, user pastes a key).
  //
  // Same shape as the Browserbase row above, including why the OAuth URLs stay
  // empty: the dashboard decides whether to show the paste-token form by
  // checking that oauthAuthorizationUrl is unset.
  //
  // The key is never read from env. A Pinecone API key is scoped to ONE
  // PROJECT, so a shared operator key would serve one tenant's vectors to
  // another — the credential is per-connection, in providerTokens.
  //
  // Hidden by default like browserbase and peopleforce-v4: both catalog
  // backends filter on is_active, so an inactive row drops out of
  // /api/v1/catalogs and therefore out of the dashboard's Add Tool list and the
  // public integrations page. PINECONE_ENABLED=true brings it back — the seed
  // upserts on every boot, so that is a restart, not a deploy, and the
  // comparison is strict so PINECONE_ENABLED=yes leaves it hidden. Seeded
  // rather than skipped so flipping the flag back cannot orphan a connection.
  const pineconeMcpUrl = normalizeUrl(process.env.PINECONE_MCP_URL, '/pinecone');
  const pineconeEnabled = process.env.PINECONE_ENABLED === 'true';

  await createMcpCatalog({
    slug: 'pinecone',
    name: 'Pinecone MCP',
    description: 'Search, read and write records in your Pinecone vector indexes — semantic search over your own documents',
    iconUrl: 'https://www.pinecone.io/favicon.ico',
    mcpUrl: pineconeMcpUrl,
    provider: 'pinecone',
    scopes: [],
    googleClientId: null,
    googleClientSecret: null,
    oauthScopes: [],
    isLocal: !process.env.PINECONE_MCP_URL,
    isActive: pineconeEnabled,
  });

  // Admin MCP: the /admin usage analytics as MCP tools. Active, but shown only
  // to admins — /api/v1/catalogs filters ADMIN_ONLY_SLUGS per request, because
  // is_active is global and this row must stay findable for /connect/admin.
  // The local fallback is /admin-mcp, never /admin: that path is the admin page.
  await createMcpCatalog({
    slug: 'admin',
    name: 'Admin — Usage analytics',
    description: 'Ask Claude how the MCPs are used: calls, users, errors and retry loops per tool, and any user\'s activity. Read-only, administrators only.',
    iconUrl: null,
    mcpUrl: normalizeUrl(process.env.ADMIN_MCP_URL, '/admin-mcp'),
    provider: 'admin',
    scopes: [],
    googleClientId: null,
    googleClientSecret: null,
    oauthScopes: [],
    isLocal: !process.env.ADMIN_MCP_URL,
    isActive: true,
  });

  // The Storage MCP keeps its data in this server's own Postgres: no provider,
  // no OAuth, connecting is one click (src/storage/connect.ts).
  await createMcpCatalog({
    slug: 'storage',
    name: 'Storage MCP',
    description: 'Structured storage Claude keeps between conversations: collections with enforced schemas, migrations, and freshness tracking.',
    iconUrl: null,
    mcpUrl: normalizeUrl(process.env.STORAGE_MCP_URL, '/storage'),
    provider: 'storage',
    scopes: [],
    googleClientId: null,
    googleClientSecret: null,
    oauthScopes: [],
    isLocal: !process.env.STORAGE_MCP_URL,
    isActive: true,
  });

  // The Sandbox MCP runs code on this platform's own runner with per-user quotas:
  // no provider credential, connecting is one click (src/sandbox/connect.ts).
  await createMcpCatalog({
    slug: 'sandbox',
    name: 'Sandbox MCP',
    description: 'A cloud sandbox where Claude runs Python or JavaScript against your connected services, and shows you only the result.',
    iconUrl: null,
    mcpUrl: normalizeUrl(process.env.SANDBOX_MCP_URL, '/sandbox'),
    provider: 'sandbox',
    scopes: [],
    googleClientId: null,
    googleClientSecret: null,
    oauthScopes: [],
    isLocal: !process.env.SANDBOX_MCP_URL,
    isActive: true,
  });

  await seedRedmineCatalog(normalizeUrl);
  await seedGitHubCatalog(normalizeUrl);
  await seedSupabaseCatalog(normalizeUrl);

  console.error('Default MCP catalog entries seeded.');
}

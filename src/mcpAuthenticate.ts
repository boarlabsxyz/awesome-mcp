// src/mcpAuthenticate.ts
// Shared authenticate handler for all MCP servers.
import http from 'http';
import { UserSession, createUserSession, createUserSessionFromConnection, createClickUpSession, createSlackBotSession, createSlackUserSession, createOutlineSession, createPeopleForceSession, createPeopleForceV4Session, createHubSpotSession, createRedmineSession, createBrowserbaseSession, createGitHubSession, createPineconeSession, createSupabaseSession, createAdminSession, createStorageSession, createSandboxSession } from './userSession.js';
import { loadUsers, getUserByApiKey, getUserById } from './userStore.js';
import { isOAuthAccessToken, lookupAccessToken } from './website/oauthTokenStore.js';
import { loadClientCredentials } from './auth.js';
import { getMcpConnection, getMcpConnectionByInstanceId } from './mcpConnectionStore.js';
import { reconnectRequiredMessage } from './credentialReset.js';
import { getMcpCatalog } from './mcpCatalogStore.js';
import { ADMIN_ONLY_MCPS, isAdminEmail } from './auth/admin.js';
import { isAccountAllowed, SUSPENDED_MESSAGE } from './auth/ldap/access.js';

/** Dependencies injected for testability. */
export interface AuthDeps {
  loadUsers: () => Promise<void>;
  getUserByApiKey: (key: string) => Promise<any>;
  getUserById: (id: number) => Promise<any>;
  /** The live record behind an OAuth access token (`amcp_at_…`), or null. */
  lookupOAuthAccessToken: (token: string) => Promise<{ userId: number } | null>;
  loadClientCredentials: () => Promise<{ client_id: string; client_secret: string }>;
  getMcpConnection: (userId: any, slug: string) => Promise<any>;
  getMcpConnectionByInstanceId: (id: string) => Promise<any>;
  getMcpCatalog: (slug: string) => Promise<any>;
  createUserSession: (user: any, clientId: string, clientSecret: string) => Promise<UserSession>;
  createUserSessionFromConnection: (user: any, conn: any, clientId: string, clientSecret: string) => Promise<UserSession>;
  createClickUpSession: (user: any, conn: any) => UserSession;
  createSlackBotSession: (user: any, conn: any) => UserSession;
  createSlackUserSession: (user: any, conn: any) => UserSession;
  createOutlineSession: (user: any, conn: any) => UserSession;
  createPeopleForceSession: (user: any, conn: any) => UserSession;
  createPeopleForceV4Session: (user: any, conn: any) => UserSession;
  createHubSpotSession: (user: any, conn: any) => UserSession;
  createRedmineSession: (user: any, conn: any) => UserSession;
  createBrowserbaseSession: (user: any, conn: any) => UserSession;
  createGitHubSession: (user: any, conn: any) => UserSession;
  createPineconeSession: (user: any, conn: any) => UserSession;
  createSupabaseSession: (user: any, conn: any) => UserSession;
  createAdminSession: (user: any) => UserSession;
  createStorageSession: (user: any, instanceId?: string) => UserSession;
  createSandboxSession: (user: any, instanceId?: string) => UserSession;
  /** False for an account the company directory no longer vouches for. Optional so test doubles need not set it. */
  isAccountAllowed?: (user: any) => Promise<boolean>;
}

/** Default dependencies wired to real implementations. */
const defaultDeps: AuthDeps = {
  loadUsers,
  getUserByApiKey,
  getUserById,
  lookupOAuthAccessToken: lookupAccessToken,
  loadClientCredentials,
  getMcpConnection,
  getMcpConnectionByInstanceId,
  getMcpCatalog,
  createUserSession: createUserSession as any,
  createUserSessionFromConnection: createUserSessionFromConnection as any,
  createClickUpSession,
  createSlackBotSession,
  createSlackUserSession,
  createOutlineSession,
  createPeopleForceSession,
  createPeopleForceV4Session,
  createHubSpotSession,
  createRedmineSession,
  createBrowserbaseSession,
  createGitHubSession,
  createPineconeSession,
  createSupabaseSession,
  createAdminSession,
  createStorageSession,
  createSandboxSession,
  isAccountAllowed,
};

/**
 * First-party connectors with no credential: what they reach belongs to
 * whoever is calling, so resolveSession answers them from the caller alone.
 */
const PER_USER_MCPS = { storage: 'Storage', sandbox: 'Sandbox' } as const;
type PerUserSlug = keyof typeof PER_USER_MCPS;
const perUserSlug = (slug: unknown): PerUserSlug | null =>
  typeof slug === 'string' && Object.hasOwn(PER_USER_MCPS, slug) ? (slug as PerUserSlug) : null;

/** Create a session from a verified connection. */
async function sessionFromConnection(user: any, connection: any, deps: AuthDeps): Promise<UserSession> {
  // An Admin MCP instance id carries no credential and grants nothing: the
  // Admin MCP itself never reaches here (resolveSession answers it first), so
  // this is that id being replayed against some other server.
  if (connection.provider === 'admin' || connection.mcpSlug === 'admin') {
    throw new Response(null, { status: 400, statusText: 'This connection is for the Admin MCP only.' } as any);
  }
  // Same for a Storage or Sandbox MCP instance id: those MCPs are answered
  // first in resolveSession, so reaching here means the id was replayed elsewhere.
  const perUser = perUserSlug(connection.provider) ?? perUserSlug(connection.mcpSlug);
  if (perUser) {
    throw new Response(null, { status: 400, statusText: `This connection is for the ${PER_USER_MCPS[perUser]} MCP only.` } as any);
  }
  // A credential reset deleted this connection's credential: refused until
  // the user reconnects it, whoever is calling (credentialReset.ts).
  if (connection.reconnectRequired) {
    throw new Response(null, { status: 403, statusText: reconnectRequiredMessage(connection.instanceName || connection.mcpSlug) } as any);
  }
  if (connection.provider === 'clickup') {
    return deps.createClickUpSession(user, connection);
  }
  if (connection.provider === 'slack-bot') {
    return deps.createSlackBotSession(user, connection);
  }
  if (connection.provider === 'slack') {
    return deps.createSlackUserSession(user, connection);
  }
  if (connection.provider === 'outline') {
    return deps.createOutlineSession(user, connection);
  }
  if (connection.provider === 'peopleforce') {
    return deps.createPeopleForceSession(user, connection);
  }
  if (connection.provider === 'peopleforce-v4') {
    return deps.createPeopleForceV4Session(user, connection);
  }
  if (connection.provider === 'hubspot') {
    return deps.createHubSpotSession(user, connection);
  }
  if (connection.provider === 'redmine') {
    return deps.createRedmineSession(user, connection);
  }
  if (connection.provider === 'browserbase') {
    return deps.createBrowserbaseSession(user, connection);
  }
  if (connection.provider === 'github') {
    return deps.createGitHubSession(user, connection);
  }
  if (connection.provider === 'pinecone') {
    return deps.createPineconeSession(user, connection);
  }
  if (connection.provider === 'supabase') {
    return deps.createSupabaseSession(user, connection);
  }
  const mcp = await deps.getMcpCatalog(connection.mcpSlug);
  const { client_id, client_secret } = mcp?.googleClientId && mcp?.googleClientSecret
    ? { client_id: mcp.googleClientId, client_secret: mcp.googleClientSecret }
    : await deps.loadClientCredentials();
  return deps.createUserSessionFromConnection(user, connection, client_id, client_secret);
}

/** Resolve a user + optional instanceId/slug to a session. */
async function resolveSession(user: any, mcpSlug: string, instanceId: string | undefined, deps: AuthDeps): Promise<UserSession> {
  // Every path above ends here, so one check covers the API key, the OAuth
  // token and the proxy-identified user (src/auth/ldap/access.ts).
  if (deps.isAccountAllowed && !(await deps.isAccountAllowed(user))) {
    throw new Response(null, { status: 403, statusText: SUSPENDED_MESSAGE } as any);
  }
  // The admin-only MCPs (Admin, Storage, Sandbox) are decided by WHO is
  // calling, before any other path: the instanceId path skips ownership, and
  // the global-Google-token fallback below would hand any Google-connected
  // user a session for any slug. OAuth scopes cannot stand in for this check —
  // any user can obtain any mcp:* scope.
  if (ADMIN_ONLY_MCPS.has(mcpSlug) && !isAdminEmail(user?.email)) {
    throw new Response(null, { status: 403, statusText: 'This MCP is for administrators only.' } as any);
  }
  if (mcpSlug === 'admin') return deps.createAdminSession(user);

  // The Storage and Sandbox MCPs have no credential: their data and compute
  // belong to whoever is calling. Answered before the instanceId path, which
  // skips ownership and would otherwise resolve a session from someone else's
  // connection, and before the global-Google-token fallback, which would hand
  // out a Google session.
  const perUser = perUserSlug(mcpSlug);
  if (perUser) {
    // The id only labels the session for usage analytics (and, on the Sandbox,
    // the instance its REST bearers name); keep it only when it is the caller's
    // own connector for this MCP, so a caller cannot file their calls under
    // someone else's (or a nonexistent) instance.
    let ownInstanceId: string | undefined;
    if (instanceId) {
      const connection = await deps.getMcpConnectionByInstanceId(instanceId);
      if (connection?.mcpSlug === perUser && String(connection.userId) === String(user.id)) ownInstanceId = instanceId;
    }
    return perUser === 'storage' ? deps.createStorageSession(user, ownInstanceId) : deps.createSandboxSession(user, ownInstanceId);
  }

  if (instanceId) {
    const connection = await deps.getMcpConnectionByInstanceId(instanceId);
    // Only the account that owns a connection may use it, and someone else's
    // instance answers exactly like a missing one. (Auth0 identities link to
    // the dashboard account by verified email, src/auth/userMapping.ts, so
    // they arrive here as the owner.)
    if (!connection || String(connection.userId) !== String(user.id)) {
      throw new Response(null, { status: 404, statusText: `Instance not found: ${instanceId}` } as any);
    }
    return sessionFromConnection(user, connection, deps);
  }

  // Legacy flow: find connection by slug
  const connection = await deps.getMcpConnection(user.id, mcpSlug);
  if (connection) {
    return sessionFromConnection(user, connection, deps);
  }

  // Fall back to user's global tokens
  if (user.tokens && user.tokens.refresh_token) {
    const { client_id, client_secret } = await deps.loadClientCredentials();
    return deps.createUserSession(user, client_id, client_secret);
  }

  throw new Response(null, {
    status: 403,
    statusText: `MCP not connected. Visit the dashboard to connect ${mcpSlug}.`
  } as any);
}

/**
 * Core authenticate logic, extracted for testability.
 * All MCP servers (docs, calendar, sheets, gmail) use the same auth logic;
 * only the slug differs for the legacy (no instanceId) flow.
 */
export async function authenticateRequest(
  request: http.IncomingMessage | undefined,
  mcpSlug: string,
  deps: AuthDeps,
): Promise<UserSession> {
  // In stdio mode, request is undefined — no per-user auth needed
  if (!request) return undefined as unknown as UserSession;

  // JWT pre-authenticated path: the resource server middleware already validated the token
  // and forwarded the internal user ID via a trusted header. Only trust this header from
  // the local proxy (127.0.0.1 / ::1) to prevent spoofing from external clients.
  const remoteAddr = request.socket?.remoteAddress;
  const isLocalProxy = remoteAddr === '127.0.0.1' || remoteAddr === '::1' || remoteAddr === '::ffff:127.0.0.1';
  const trustedUserId = isLocalProxy ? request.headers['x-mcp-user-id'] : undefined;
  if (trustedUserId && typeof trustedUserId === 'string') {
    const user = await deps.getUserById(Number(trustedUserId));
    if (!user) {
      throw new Response(null, { status: 401, statusText: 'JWT-authenticated user not found.' } as any);
    }
    const url = new URL(request.url || '', 'http://localhost');
    const instanceId = url.searchParams.get('instanceId') || undefined;
    return resolveSession(user, mcpSlug, instanceId, deps);
  }

  // Extract API key from Authorization header or query param
  const authHeader = request.headers['authorization'];
  let rawToken: string | undefined;

  if (authHeader?.startsWith('Bearer ')) {
    rawToken = authHeader.slice(7);
  }

  const url = new URL(request.url || '', 'http://localhost');

  if (!rawToken) {
    rawToken = url.searchParams.get('apiKey') || undefined;
  }

  if (!rawToken) {
    throw new Response(null, { status: 401, statusText: 'Missing API key. Provide Authorization: Bearer <key> header.' } as any);
  }

  // An OAuth access token from our token endpoint. Short-lived and revocable,
  // so an unknown one is a 401 the client answers by refreshing; it never
  // falls through to the API-key lookup.
  if (isOAuthAccessToken(rawToken)) {
    const record = await deps.lookupOAuthAccessToken(rawToken);
    if (!record) {
      throw new Response(null, { status: 401, statusText: 'Access token expired or revoked. Refresh it or authorize again.' } as any);
    }
    await deps.loadUsers();
    const tokenUser = await deps.getUserById(record.userId);
    if (!tokenUser) {
      throw new Response(null, { status: 401, statusText: 'The account behind this access token no longer exists.' } as any);
    }
    return resolveSession(tokenUser, mcpSlug, url.searchParams.get('instanceId') || undefined, deps);
  }

  // Support compound token format: "apiKey.instanceId"
  let apiKey: string;
  let instanceId: string | undefined;

  await deps.loadUsers();

  const dotIndex = rawToken.lastIndexOf('.');
  if (dotIndex > 0) {
    const possibleApiKey = rawToken.substring(0, dotIndex);
    const possibleInstanceId = rawToken.substring(dotIndex + 1);
    const possibleUser = await deps.getUserByApiKey(possibleApiKey);
    if (possibleUser) {
      apiKey = possibleApiKey;
      instanceId = possibleInstanceId;
    } else {
      apiKey = rawToken;
    }
  } else {
    apiKey = rawToken;
  }

  if (!instanceId) {
    instanceId = url.searchParams.get('instanceId') || undefined;
  }

  const user = await deps.getUserByApiKey(apiKey);
  if (!user) {
    throw new Response(null, { status: 401, statusText: 'Invalid API key.' } as any);
  }

  if (!user.id) {
    throw new Response(null, { status: 403, statusText: 'User ID not found. Please re-register.' } as any);
  }

  return resolveSession(user, mcpSlug, instanceId, deps);
}

/**
 * Creates a FastMCP authenticate handler for the given MCP slug.
 * Uses real dependencies by default.
 */
export function createMcpAuthenticateHandler(mcpSlug: string) {
  return (request: http.IncomingMessage | undefined) => authenticateRequest(request, mcpSlug, defaultDeps);
}

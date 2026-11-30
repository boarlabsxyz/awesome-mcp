// src/website/oauthServer.ts — storage and token logic for the MCP OAuth 2.1
// authorization server. The routes live in registerOAuthProxy (webServer.ts),
// which authenticates the person through Auth0 and then issues OUR tokens:
// an authorization code here, then short-lived access and rotating refresh
// tokens from oauthTokenStore.ts.
import crypto from 'crypto';
import { isDatabaseAvailable, getRedis } from '../db.js';
import { getUserByApiKey, getUserById } from '../userStore.js';
import { issueTokenPair, rotateRefreshToken, type IssuedTokens } from './oauthTokenStore.js';

// --- Types ---

interface OAuthAuthCode {
  userId: number;
  /**
   * sha256 of the user's API key when the code was issued. Regenerating the
   * key is the "sign everything out" button, so a code issued before it must
   * not mint a token family after it: the exchange refuses a code whose
   * fingerprint no longer matches. Set by storeAuthCode.
   */
  keyFingerprint?: string;
  /**
   * Codes stored before short-lived tokens shipped carried the API key
   * instead. They live 10 minutes, so this only bridges one deploy.
   */
  apiKey?: string;
  clientId: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  redirectUri: string;
  expiresAt: number;
  scope?: string;
}

interface OAuthClient {
  clientId: string;
  clientSecret: string;
  redirectUris: string[];
  clientName: string;
}

interface OAuthState {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  state: string; // original state from Claude.ai
  mcpSlug?: string; // optional MCP slug for dynamic scopes
  requestedScope?: string; // scope requested by MCP client (echoed back in token response)
}

// --- In-memory fallback stores ---

const memoryAuthCodes = new Map<string, OAuthAuthCode>();
const memoryClients = new Map<string, OAuthClient>();
const memoryStates = new Map<string, OAuthState>();

// --- Storage helpers ---

function keyFingerprint(apiKey: string | undefined | null): string | undefined {
  return apiKey ? crypto.createHash('sha256').update(apiKey).digest('hex') : undefined;
}

async function storeAuthCode(code: string, data: OAuthAuthCode): Promise<void> {
  if (data.userId) {
    data = { ...data, keyFingerprint: keyFingerprint((await getUserById(data.userId))?.apiKey) };
  }
  if (isDatabaseAvailable()) {
    await getRedis().set(`oauth:code:${code}`, JSON.stringify(data), 'EX', 600);
  } else {
    memoryAuthCodes.set(code, data);
    // unref: a pending cleanup must not keep the process (or a test run) alive.
    setTimeout(() => memoryAuthCodes.delete(code), 600_000).unref();
  }
}

/**
 * Read AND delete a code in one step, before it is validated. Read-then-delete
 * let two concurrent exchanges of the same code both succeed, each minting its
 * own token family. A code that fails validation is spent too: it is
 * single-use either way (RFC 6749 §4.1.2).
 */
async function consumeAuthCode(code: string): Promise<OAuthAuthCode | null> {
  if (isDatabaseAvailable()) {
    const key = `oauth:code:${code}`;
    const result = await getRedis().multi().get(key).del(key).exec();
    const raw = result?.[0]?.[1] as string | null | undefined;
    return raw ? JSON.parse(raw) : null;
  }
  // No await between the read and the delete: atomic within this process.
  const data = memoryAuthCodes.get(code);
  memoryAuthCodes.delete(code);
  if (!data || data.expiresAt < Date.now()) return null;
  return data;
}

async function storeClient(client: OAuthClient): Promise<void> {
  if (isDatabaseAvailable()) {
    await getRedis().set(`oauth:client:${client.clientId}`, JSON.stringify(client));
  } else {
    memoryClients.set(client.clientId, client);
  }
}

async function getClient(clientId: string): Promise<OAuthClient | null> {
  if (isDatabaseAvailable()) {
    const raw = await getRedis().get(`oauth:client:${clientId}`);
    return raw ? JSON.parse(raw) : null;
  }
  return memoryClients.get(clientId) ?? null;
}

export async function getOAuthState(key: string): Promise<OAuthState | null> {
  if (isDatabaseAvailable()) {
    const raw = await getRedis().get(`oauth:state:${key}`);
    return raw ? JSON.parse(raw) : null;
  }
  return memoryStates.get(key) ?? null;
}

export async function deleteOAuthState(key: string): Promise<void> {
  if (isDatabaseAvailable()) {
    await getRedis().del(`oauth:state:${key}`);
  } else {
    memoryStates.delete(key);
  }
}

// --- PKCE ---

function verifyPKCE(codeVerifier: string, codeChallenge: string, method: string): boolean {
  if (method === 'S256') {
    const hash = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
    return hash === codeChallenge;
  }
  if (method === 'plain') {
    return codeVerifier === codeChallenge;
  }
  return false;
}

// --- Token endpoint logic ---

type GrantError = { ok: false; status: number; error: string; errorDescription?: string };

/**
 * Validate and spend an authorization code: grant_type, code, PKCE, client_id
 * and redirect_uri. Returns the user it was issued for.
 */
export async function exchangeAuthCode(params: {
  grant_type: string;
  code: string;
  code_verifier: string;
  client_id?: string;
  redirect_uri?: string;
}): Promise<{ ok: true; userId: number; scope: string; clientId: string } | GrantError> {
  const { grant_type, code, code_verifier, client_id, redirect_uri } = params;

  if (grant_type !== 'authorization_code') {
    return { ok: false, status: 400, error: 'unsupported_grant_type' };
  }
  if (!code || !code_verifier) {
    return { ok: false, status: 400, error: 'invalid_request', errorDescription: 'Missing code or code_verifier' };
  }
  // Checked before the code is spent: a malformed request (a JSON number or
  // array where a string belongs) is the client's bug to fix and retry, not a
  // reason to burn the user's authorization. A non-string would also make the
  // PKCE hash below throw.
  for (const [name, value] of Object.entries({ code, code_verifier, client_id, redirect_uri })) {
    if (value !== undefined && value !== null && typeof value !== 'string') {
      return { ok: false, status: 400, error: 'invalid_request', errorDescription: `${name} must be a string` };
    }
  }

  const authCode = await consumeAuthCode(code);
  if (!authCode) {
    return { ok: false, status: 400, error: 'invalid_grant', errorDescription: 'Authorization code expired or invalid' };
  }
  if (client_id && authCode.clientId !== client_id) {
    return { ok: false, status: 400, error: 'invalid_grant', errorDescription: 'client_id mismatch' };
  }
  if (redirect_uri && authCode.redirectUri !== redirect_uri) {
    return { ok: false, status: 400, error: 'invalid_grant', errorDescription: 'redirect_uri mismatch' };
  }
  if (!verifyPKCE(code_verifier, authCode.codeChallenge, authCode.codeChallengeMethod)) {
    return { ok: false, status: 400, error: 'invalid_grant', errorDescription: 'PKCE verification failed' };
  }


  let userId = authCode.userId;
  if (userId) {
    const user = await getUserById(userId);
    if (!user) {
      return { ok: false, status: 400, error: 'invalid_grant', errorDescription: 'The account behind this code no longer exists' };
    }
    if (!authCode.keyFingerprint || keyFingerprint(user.apiKey) !== authCode.keyFingerprint) {
      return { ok: false, status: 400, error: 'invalid_grant', errorDescription: 'The API key was regenerated after this code was issued. Authorize again.' };
    }
  } else if (authCode.apiKey) {
    // A legacy code: the lookup already fails once the key is regenerated.
    userId = (await getUserByApiKey(authCode.apiKey))?.id as number;
  }
  if (!userId) {
    return { ok: false, status: 400, error: 'invalid_grant', errorDescription: 'The account behind this code no longer exists' };
  }
  return { ok: true, userId, scope: authCode.scope || 'mcp', clientId: authCode.clientId };
}

/** The JSON body of a successful token response (RFC 6749 §5.1). */
function tokenResponse(tokens: IssuedTokens) {
  return {
    access_token: tokens.accessToken,
    token_type: 'Bearer',
    expires_in: tokens.expiresIn,
    refresh_token: tokens.refreshToken,
    scope: tokens.scope,
  };
}

function errorBody(err: GrantError): Record<string, string> {
  const body: Record<string, string> = { error: err.error };
  if (err.errorDescription) body.error_description = err.errorDescription;
  return body;
}

/**
 * POST /oauth/token, both grants. Issues short-lived access tokens and
 * rotating refresh tokens (oauthTokenStore.ts), never the user's permanent
 * API key, which would never expire, could make every REST write, and could
 * not be revoked for one client without breaking all the others.
 */
export async function handleTokenRequest(body: Record<string, unknown> | undefined): Promise<{
  status: number;
  body: Record<string, unknown>;
  clientId?: string;
}> {
  const params = (body ?? {}) as Record<string, string>;

  if (params.grant_type === 'refresh_token') {
    if (!params.refresh_token) {
      return { status: 400, body: { error: 'invalid_request', error_description: 'Missing refresh_token' } };
    }
    const result = await rotateRefreshToken(params.refresh_token, params.client_id || undefined);
    if (!result.ok) {
      const description = {
        invalid: 'Refresh token expired, revoked or unknown',
        reused: 'Refresh token was already used; this authorization has been revoked. Authorize again.',
        client_mismatch: 'Refresh token was issued to another client',
      }[result.reason];
      return { status: 400, body: { error: 'invalid_grant', error_description: description } };
    }
    return { status: 200, body: tokenResponse(result.tokens), clientId: result.clientId };
  }

  const exchanged = await exchangeAuthCode(params as any);
  if (!exchanged.ok) return { status: exchanged.status, body: errorBody(exchanged) };

  const client = await getClient(exchanged.clientId).catch(() => null);
  // The code is already spent. If this write fails the client gets a 500 and
  // its retry an invalid_grant, so the user authorizes again. Accepted:
  // restoring the code would need proof that nothing committed, and a code
  // must never be redeemable twice.
  const tokens = await issueTokenPair({
    userId: exchanged.userId,
    clientId: exchanged.clientId,
    clientName: client?.clientName ?? null,
    scope: exchanged.scope,
  });
  return { status: 200, body: tokenResponse(tokens), clientId: exchanged.clientId };
}

export { storeAuthCode, storeClient, getClient };

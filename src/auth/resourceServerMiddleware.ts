// src/auth/resourceServerMiddleware.ts
// Express middleware that enforces OAuth 2.1 JWT auth on MCP proxy routes.

import type { Request, Response, NextFunction } from 'express';
import { validateJwt, validateOpaqueToken, hasScope, type JwtPayload } from './jwtValidator.js';
import { getRequiredScope } from './scopeMap.js';
import { mapJwtToUser } from './userMapping.js';
import { resourceMetadataUrl } from '../mcpInstancePath.js';
import { getUserByApiKey, getUserById, loadUsers, type UserRecord } from '../userStore.js';
import { isOAuthAccessToken, lookupAccessToken } from '../website/oauthTokenStore.js';
import { isAccountAllowed, SUSPENDED_MESSAGE } from './ldap/access.js';
import { isLdapEnabled } from './ldap/config.js';

/** Dependencies for the middleware, injectable for testing. */
export interface MiddlewareDeps {
  validateJwt: (token: string) => Promise<JwtPayload>;
  validateOpaqueToken: (token: string) => Promise<JwtPayload>;
  hasScope: (payload: JwtPayload, scope: string) => boolean;
  getRequiredScope: (path: string) => string | null;
  mapJwtToUser: (payload: JwtPayload) => Promise<UserRecord>;
  /** The live user behind one of our OAuth access tokens (`amcp_at_…`), or null. */
  resolveOAuthAccessToken?: (token: string) => Promise<UserRecord | null>;
  /** False for an account the company directory no longer vouches for (src/auth/ldap/access.ts). */
  isAccountAllowed?: (user: UserRecord) => Promise<boolean>;
  /**
   * The account behind a dashboard API key (`key` or `key.instanceId`), looked
   * up only when LDAP is on, so the dual-mode API-key paths can refuse a
   * suspended account on every request too. Undefined: not looked up (LDAP
   * off). Null: no account has this key.
   */
  resolveApiKeyUser?: (token: string) => Promise<UserRecord | null | undefined>;
}

export async function resolveApiKeyUser(token: string): Promise<UserRecord | null | undefined> {
  if (!isLdapEnabled()) return undefined;
  await loadUsers();
  const whole = await getUserByApiKey(token);
  if (whole) return whole;
  const dot = token.lastIndexOf('.');
  return (dot > 0 ? await getUserByApiKey(token.slice(0, dot)) : undefined) ?? null;
}

// The token's recorded scope is not checked against the route, unlike a JWT's:
// these tokens stand in for the account-wide API key, and the consent screen
// grants the whole account (see AccessTokenRecord in oauthTokenStore.ts).
async function resolveOAuthAccessToken(token: string): Promise<UserRecord | null> {
  const record = await lookupAccessToken(token);
  return record ? (await getUserById(record.userId)) ?? null : null;
}

const defaultDeps: MiddlewareDeps = {
  validateJwt, validateOpaqueToken, hasScope, getRequiredScope, mapJwtToUser, resolveOAuthAccessToken,
  isAccountAllowed, resolveApiKeyUser,
};

/** Detect whether a bearer token is a JWT (vs an API key). */
export function looksLikeJwt(token: string): boolean {
  return token.startsWith('eyJ') && (token.match(/\./g) || []).length === 2;
}

/**
 * The headers this middleware uses to tell the MCP server behind the proxy who
 * the caller is. FastMCP trusts them from loopback, and every proxied request
 * arrives from loopback — so only this middleware may ever set them.
 */
export const TRUSTED_IDENTITY_HEADERS = ['x-mcp-user-id', 'x-mcp-user-email', 'x-mcp-user-sub'] as const;

/** Removes any client-supplied identity header. Must run before anything can call next(). */
export function stripTrustedIdentityHeaders(req: { headers: Record<string, unknown> }): void {
  for (const h of TRUSTED_IDENTITY_HEADERS) delete req.headers[h];
}

/** Create the resource server middleware with injectable dependencies. */
export function createResourceServerMiddleware(deps: MiddlewareDeps = defaultDeps) {
  return async function resourceServerMiddlewareHandler(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    // First, before any path below can call next(): several of them (the
    // dual-mode API-key paths) pass the request on WITHOUT identifying the
    // caller, and a client-supplied x-mcp-user-id would then reach the MCP
    // server as if this middleware had vouched for it.
    stripTrustedIdentityHeaders(req);

    const baseUrl = process.env.BASE_URL || 'http://localhost:8080';
    const dualAuthMode = process.env.DUAL_AUTH_MODE !== 'false';

    const authHeader = req.headers.authorization;
    const wwwAuth = `Bearer resource_metadata="${resourceMetadataUrl(baseUrl, req.baseUrl ?? '', req.path ?? '')}"`;

    // 403, not 401: re-authorizing cannot help until the directory says so.
    const accountAllowed = async (user: UserRecord | undefined | null): Promise<boolean> => {
      if (!user || !deps.isAccountAllowed || (await deps.isAccountAllowed(user))) return true;
      res.status(403).json({ error: 'account_suspended', message: SUSPENDED_MESSAGE });
      return false;
    };
    // The dual-mode API-key paths pass the request on unidentified (FastMCP
    // identifies it at initialize), so with LDAP on they look the key up here.
    // An unknown key is refused too: a request carrying an open session's
    // mcp-session-id is not authenticated again behind the proxy, so any
    // token at all would otherwise keep a suspended account's session going.
    const apiKeyAllowed = async (key: string): Promise<boolean> => {
      if (!deps.resolveApiKeyUser) return true;
      const user = await deps.resolveApiKeyUser(key);
      if (user === null) {
        res.status(401).setHeader('WWW-Authenticate', `${wwwAuth}, error="invalid_token"`).json({
          error: 'invalid_token',
          message: 'Invalid API key.',
        });
        return false;
      }
      return accountAllowed(user);
    };

    // One of our own OAuth access tokens: decided here, on EVERY request and
    // in both auth modes, whether it came in the Authorization header or the
    // `?apiKey=` query. The dual-mode paths would pass it on unchecked, and
    // FastMCP authenticates a session only at `initialize`, so a token revoked
    // or expired mid-session would keep working. A 401 with WWW-Authenticate
    // is what makes the client refresh.
    const admitOAuthAccessToken = async (oauthToken: string): Promise<void> => {
      let user: UserRecord | null;
      try {
        user = await (deps.resolveOAuthAccessToken ?? resolveOAuthAccessToken)(oauthToken);
      } catch (err: any) {
        console.error('[oauth] Access token lookup failed:', err?.message || err);
        res.status(503).json({ error: 'temporarily_unavailable', message: 'Could not check the access token. Please try again.' });
        return;
      }
      if (!user?.id) {
        res.status(401).setHeader('WWW-Authenticate', `${wwwAuth}, error="invalid_token"`).json({
          error: 'invalid_token',
          message: 'Access token expired or revoked. Refresh it or authorize again.',
        });
        return;
      }
      if (!(await accountAllowed(user))) return;
      req.headers['x-mcp-user-id'] = String(user.id);
      if (user.email) req.headers['x-mcp-user-email'] = user.email;
      next();
    };

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      const apiKey = req.query.apiKey as string | undefined;
      if (isOAuthAccessToken(apiKey)) {
        await admitOAuthAccessToken(apiKey as string);
        return;
      }
      if (apiKey && dualAuthMode) {
        console.warn(`[auth-migration] API key auth via query param (deprecated) from ${req.ip}`);
        res.setHeader('X-Auth-Migration', 'deprecated');
        if (!(await apiKeyAllowed(apiKey))) return;
        next();
        return;
      }

      res.status(401).setHeader('WWW-Authenticate', wwwAuth).json({
        error: 'unauthorized',
        message: 'Missing Authorization header. This server requires OAuth 2.1 Bearer tokens.',
      });
      return;
    }

    const token = authHeader.slice(7);

    if (isOAuthAccessToken(token)) {
      await admitOAuthAccessToken(token);
      return;
    }

    if (looksLikeJwt(token)) {
      // Step 1: Validate token and check scopes (401 on failure)
      let payload;
      try {
        payload = await deps.validateJwt(token);
      } catch (err: any) {
        console.error('[jwt-auth] Token validation failed:', err.message);
        res.status(401).setHeader('WWW-Authenticate', wwwAuth).json({
          error: 'invalid_token',
          message: 'The provided JWT is invalid or expired.',
        });
        return;
      }

      const requiredScope = deps.getRequiredScope(req.path);
      if (requiredScope && !deps.hasScope(payload, requiredScope)) {
        res.status(403).json({
          error: 'insufficient_scope',
          message: `This endpoint requires the "${requiredScope}" scope.`,
          required_scope: requiredScope,
        });
        return;
      }

      // Step 2: Map JWT subject to internal user (5xx on failure)
      try {
        const user = await deps.mapJwtToUser(payload);
        if (!(await accountAllowed(user))) return;

        req.headers['x-mcp-user-id'] = String(user.id);
        req.headers['x-mcp-user-sub'] = payload.sub;
        if (user.email) req.headers['x-mcp-user-email'] = user.email;

        next();
      } catch (err: any) {
        console.error('[jwt-auth] User mapping failed:', err.message);
        // Not a transient failure: retrying cannot help, so do not say "try again".
        if (err?.name === 'UnverifiedEmailError') {
          res.status(403).json({ error: 'email_not_verified', message: err.message });
          return;
        }
        if (err?.name === 'SignupNotAllowedError') {
          res.status(403).json({ error: 'signup_domain_not_allowed', message: err.message });
          return;
        }
        res.status(503).json({
          error: 'user_mapping_error',
          message: 'Failed to resolve user identity. Please try again.',
        });
      }
      return;
    }

    // --- Opaque token path (Auth0 JWE/opaque tokens) ---
    // Auth0 opaque tokens start with "eyJ" (JWE) and are 400+ chars.
    // Plain API keys are hex strings (64 chars) or compound (apiKey.instanceId).
    // Only probe /userinfo for tokens that look like Auth0 tokens.
    const looksLikeAuth0Token = token.startsWith('eyJ') && token.length > 200;

    if (looksLikeAuth0Token) {
      try {
        const payload = await deps.validateOpaqueToken(token);

        const requiredScope = deps.getRequiredScope(req.path);
        if (requiredScope && !deps.hasScope(payload, requiredScope)) {
          res.status(403).json({
            error: 'insufficient_scope',
            message: `This endpoint requires the "${requiredScope}" scope.`,
            required_scope: requiredScope,
          });
          return;
        }

        try {
          const user = await deps.mapJwtToUser(payload);
          if (!(await accountAllowed(user))) return;
          req.headers['x-mcp-user-id'] = String(user.id);
          req.headers['x-mcp-user-sub'] = payload.sub;
          if (user.email) req.headers['x-mcp-user-email'] = user.email;
          next();
        } catch (err: any) {
          console.error('[oauth] User mapping failed:', err.message);
          if (err?.name === 'UnverifiedEmailError') {
            res.status(403).json({ error: 'email_not_verified', message: err.message });
            return;
          }
          if (err?.name === 'SignupNotAllowedError') {
            res.status(403).json({ error: 'signup_domain_not_allowed', message: err.message });
            return;
          }
          res.status(503).json({
            error: 'user_mapping_error',
            message: 'Failed to resolve user identity. Please try again.',
          });
        }
        return;
      } catch (err: any) {
        console.warn('[oauth] Opaque token validation failed:', err.message);
        // Fall through to API-key / reject
      }
    }

    // API-key path (dual-mode migration)
    if (dualAuthMode) {
      console.warn(`[auth-migration] API key auth via Bearer header (deprecated) from ${req.ip}`);
      res.setHeader('X-Auth-Migration', 'deprecated');
      if (!(await apiKeyAllowed(token))) return;
      next();
      return;
    }

    // No valid token
    res.status(401).setHeader('WWW-Authenticate', wwwAuth).json({
      error: 'invalid_token',
      message: 'The provided token is invalid.',
    });
  };
}

/** Default middleware instance using real dependencies. */
export const resourceServerMiddleware = createResourceServerMiddleware();

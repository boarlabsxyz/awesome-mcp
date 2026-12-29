// src/webServer.ts
import express, { Request, Response, NextFunction } from 'express';
import { timingSafeEqual } from 'crypto';
import * as path from 'path';
import * as fs from 'fs/promises';
import { fileURLToPath } from 'url';
import { google } from 'googleapis';
import { OAuth2Client } from 'google-auth-library';
import { createProxyMiddleware } from 'http-proxy-middleware';
import { restUsageMiddleware } from '../usage/restUsageMiddleware.js';
import { registerAdminUsageRoutes } from '../usage/adminUsageRoutes.js';
import { registerAdminSettingsRoutes } from './adminSettingsRoutes.js';
import { ADMIN_ONLY_MCPS, isAdminEmail } from '../auth/admin.js';
import { COMPENSATION_RESTRICTED_MESSAGE, mayViewCompensation } from '../auth/compensationAccess.js';
import { listUsersWithConnections } from '../usage/adminUsers.js';
import { connectAdminMcp } from '../admin-mcp/connect.js';
import { connectStorageMcp } from '../storage/connect.js';
import { connectSandboxMcp } from '../sandbox/connect.js';
import { resourceServerMiddleware, createResourceServerMiddleware, stripTrustedIdentityHeaders } from '../auth/resourceServerMiddleware.js';
import { ALL_SCOPES, getScopesForSlug } from '../auth/scopeMap.js';
import { validateJwt, validateOpaqueToken, hasScope } from '../auth/jwtValidator.js';
import { mapJwtToUser } from '../auth/userMapping.js';
import { isSignupAllowed, SIGNUP_NOT_ALLOWED_MESSAGE } from '../auth/signupPolicy.js';
import { decideGoogleSignIn } from '../auth/googleSignIn.js';
import { looksLikeJwt } from '../auth/resourceServerMiddleware.js';
import { buildMeetConferenceData, hasExistingConference } from '../google-calendar/conferenceFormatter.js';
import {
  assertSearchAllowed as assertCalendarSearchAllowed, calendarReadGate, filterVisibleCalendars, freeBusyOnlyEvent,
  guardCalendarWrite, sendAccessDenied as sendCalendarRuleRefusal,
} from '../google-calendar/accessRules.js';

/** Normalize Auth0 domain to https:// URL. */
function auth0Issuer(): string {
  const domain = process.env.AUTH0_DOMAIN || '';
  if (!domain) return '';
  return domain.startsWith('https://') ? domain : `https://${domain}`;
}

/** Send an RFC 9728 document. `authServer` is always the bare base URL: AS discovery is resolved against it. */
function sendProtectedResourceMetadata(res: express.Response, resource: string, authServer: string, scopes: string[]): void {
  const issuer = auth0Issuer();
  if (!issuer) { res.status(503).json({ error: 'AUTH0_DOMAIN not configured' }); return; }
  res.json({
    resource,
    authorization_servers: [authServer], // Point to ourselves — we proxy OAuth endpoints
    scopes_supported: scopes,
    bearer_methods_supported: ['header'],
  });
}

/**
 * RFC 9728 metadata for the instance URLs under `mount` (/mcp/<id>). Mounted per
 * proxy route so it exists only where the path form is served. Echoes the id
 * without looking it up: a lookup would tell an unauthenticated caller which
 * instance ids are real, and an instance id is a credential.
 */
function registerInstanceResourceMetadata(app: express.Express, baseUrl: string, scopes: string[], mount: string): void {
  app.get(instanceResourceMetadataRoute(mount), (req, res) => {
    const instanceId = instanceIdFromPath(`${mount}/${req.params.instanceId}`, mount);
    if (!instanceId) { res.status(404).json({ error: 'not_found' }); return; }
    sendProtectedResourceMetadata(res, `${baseUrl}${mount}/${instanceId}`, baseUrl, scopes);
  });
}

/** mapJwtToUser refused the identity (sign-up domain, unverified email): final, never retryable. */
function isIdentityRefusal(err: unknown): err is Error {
  const name = (err as any)?.name;
  return name === 'SignupNotAllowedError' || name === 'UnverifiedEmailError';
}

/** Register OAuth discovery + proxy endpoints (RFC 9728 + RFC 8414 + /authorize, /token, /register). */
function registerOAuthProxy(app: express.Express, resource: string, scopes: string[]): void {
  const auth0Audience = process.env.AUTH0_AUDIENCE || '';

  // RFC 9728: OAuth Protected Resource Metadata
  app.get('/.well-known/oauth-protected-resource', (_req, res) => {
    sendProtectedResourceMetadata(res, resource, resource, scopes);
  });

  // RFC 8414: OAuth Authorization Server Metadata
  // Advertise our own URLs for authorize/token/register so Claude talks to us.
  app.get('/.well-known/oauth-authorization-server', async (_req, res) => {
    const issuer = auth0Issuer();
    if (!issuer) { res.status(503).json({ error: 'AUTH0_DOMAIN not configured' }); return; }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);
    try {
      const response = await fetch(`${issuer}/.well-known/oauth-authorization-server`, { signal: controller.signal });
      clearTimeout(timeout);
      if (!response.ok) { res.status(502).json({ error: 'Failed to fetch Auth0 metadata' }); return; }
      const metadata = await response.json() as Record<string, unknown>;
      // Rewrite endpoints to point to our proxy routes
      const asMeta: Record<string, unknown> = {
        ...metadata,
        issuer: resource,
        authorization_endpoint: `${resource}/oauth/authorize`,
        token_endpoint: `${resource}/oauth/token`,
        registration_endpoint: `${resource}/oauth/register`,
        // Ours, not Auth0's: our /oauth/token implements exactly these.
        grant_types_supported: ['authorization_code', 'refresh_token'],
        scopes_supported: [
          ...((metadata.scopes_supported as string[]) || []),
          ...scopes.filter(s => !((metadata.scopes_supported as string[]) || []).includes(s)),
        ],
      };
      // registration_endpoint always points to our proxy, which returns
      // the static client_id (if AUTH0_CLIENT_ID is set) or proxies to Auth0 DCR
      res.json(asMeta);
    } catch (err: any) {
      clearTimeout(timeout);
      const msg = err.name === 'AbortError' ? 'Auth0 metadata request timed out' : err.message;
      console.error(`[oauth-metadata] Failed to fetch Auth0 metadata: ${msg}`);
      res.status(502).json({ error: 'Failed to fetch Auth0 metadata' });
    }
  });

  // --- OAuth routes: intercept client OAuth flow, authenticate via Auth0, issue our own tokens ---

  /** Guard that checks AUTH0_DOMAIN is configured, returns issuer or sends 503. */
  function requireIssuer(res: express.Response): string | null {
    const issuer = auth0Issuer();
    if (!issuer) { res.status(503).json({ error: 'AUTH0_DOMAIN not configured' }); return null; }
    return issuer;
  }

  // In-memory state store for OAuth proxy flow (maps our state → client's original params)
  const proxyOAuthStates = new Map<string, {
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    codeChallengeMethod: string;
    state: string;
    scope: string;
  }>();

  // Dynamic Client Registration (RFC 7591)
  app.post('/oauth/register', express.json(), async (req, res) => {
    try {
      // Express 5 leaves req.body undefined when the body is not JSON
      // (wrong or missing Content-Type): that is the caller's error, a 400.
      const body = (req.body && typeof req.body === 'object') ? req.body : {};
      const { redirect_uris } = body;
      // Anyone can register a client, and its name is shown on the dashboard
      // and stored with every token: keep it a short string (100 characters).
      const client_name = typeof body.client_name === 'string'
        ? body.client_name.trim().slice(0, 100) || undefined
        : undefined;
      if (!redirect_uris || !Array.isArray(redirect_uris) || redirect_uris.length === 0) {
        logConnectRejection('[oauth-proxy] /register', req, 'missing_redirect_uris', {
          client_name, content_type: req.get('content-type'),
        });
        res.status(400).json({ error: 'invalid_client_metadata', error_description: 'redirect_uris is required' });
        return;
      }
      const clientId = crypto.randomUUID();
      const clientSecret = crypto.randomBytes(32).toString('hex');
      await storeClient({ clientId, clientSecret, redirectUris: redirect_uris, clientName: client_name || 'MCP Client' });
      console.error(`[oauth-proxy] Client registered: ${client_name || 'Unknown'} (${clientId}) redirect=${redirectUriForLog(redirect_uris[0])}${uaForLog(req)}`);
      res.status(201).json({
        client_id: clientId,
        client_secret: clientSecret,
        client_name: client_name || 'MCP Client',
        redirect_uris,
        token_endpoint_auth_method: 'none',
      });
    } catch (err: any) {
      console.error('[oauth-proxy] Registration failed:', err.message);
      res.status(500).json({ error: 'server_error' });
    }
  });

  // Authorization endpoint — intercept client's redirect_uri, authenticate via Auth0
  app.get('/oauth/authorize', async (req, res) => {
    const issuer = requireIssuer(res);
    if (!issuer) return;

    const clientId = req.query.client_id as string;
    const redirectUri = req.query.redirect_uri as string;
    const codeChallenge = req.query.code_challenge as string;
    const codeChallengeMethod = (req.query.code_challenge_method as string) || 'S256';
    const state = req.query.state as string;
    const scope = req.query.scope as string || 'mcp';

    if (!clientId || !redirectUri || !codeChallenge || !state) {
      const missing = Object.entries({ client_id: clientId, redirect_uri: redirectUri, code_challenge: codeChallenge, state })
        .filter(([, v]) => !v).map(([k]) => k).join(',');
      logConnectRejection('[oauth-proxy] /authorize', req, 'missing_parameters', {
        missing, client_id: clientId, redirect_uri: redirectUriForLog(redirectUri),
      });
      res.status(400).json({ error: 'invalid_request', error_description: 'Missing required parameters' });
      return;
    }

    // Validate client
    const client = await getClient(clientId);
    if (!client) {
      logConnectRejection('[oauth-proxy] /authorize', req, 'unknown_client', {
        client_id: clientId, redirect_uri: redirectUriForLog(redirectUri),
      });
      res.status(400).json({ error: 'invalid_client', error_description: 'Unknown client_id' });
      return;
    }
    if (!client.redirectUris.includes(redirectUri)) {
      logConnectRejection('[oauth-proxy] /authorize', req, 'redirect_uri_not_registered', {
        client_id: clientId, client_name: client.clientName,
        redirect_uri: redirectUriForLog(redirectUri), registered: client.redirectUris.map(redirectUriForLog).join(','),
      });
      res.status(400).json({ error: 'invalid_request', error_description: 'redirect_uri not registered' });
      return;
    }

    // Store client's original params; replace redirect_uri with our own callback
    const internalState = crypto.randomBytes(32).toString('hex');
    proxyOAuthStates.set(internalState, {
      clientId,
      redirectUri,
      codeChallenge,
      codeChallengeMethod,
      state,
      scope,
    });
    // Clean up after 10 minutes
    setTimeout(() => proxyOAuthStates.delete(internalState), 600_000).unref();

    // Build Auth0 authorize URL with OUR callback
    const auth0ClientId = process.env.AUTH0_CLIENT_ID || '';
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: auth0ClientId,
      redirect_uri: `${resource}/oauth/callback`,
      state: internalState,
      scope: 'openid email profile',
      prompt: 'login',
    });

    console.error(`[oauth-proxy] /authorize: redirecting to Auth0, internalState=${internalState.substring(0, 8)}... client=${clientId} (${client.clientName})${uaForLog(req)}`);
    res.redirect(`${issuer}/authorize?${params.toString()}`);
  });

  // OAuth callback — Auth0 redirects here after user authenticates
  app.get('/oauth/callback', async (req, res) => {
    const issuer = requireIssuer(res);
    if (!issuer) return;

    const code = req.query.code as string;
    const internalState = req.query.state as string;

    if (!code || !internalState) {
      // Auth0 reports a refusal (cancelled login, blocked user) as ?error=&error_description=
      logConnectRejection('[oauth-proxy] /callback', req, 'missing_code_or_state', {
        auth0_error: req.query.error, auth0_error_description: req.query.error_description,
      });
      res.status(400).send('Missing code or state from Auth0');
      return;
    }

    const savedState = proxyOAuthStates.get(internalState);
    if (!savedState) {
      // The state map is per process: a callback served by another replica, or
      // after a restart, lands here too.
      logConnectRejection('[oauth-proxy] /callback', req, 'unknown_or_expired_state', {
        state: `${internalState.substring(0, 8)}...`,
      });
      res.status(400).send('OAuth state expired or invalid. Please try again.');
      return;
    }
    proxyOAuthStates.delete(internalState);

    try {
      // Exchange Auth0 code for tokens
      const auth0ClientId = process.env.AUTH0_CLIENT_ID || '';
      const auth0ClientSecret = process.env.AUTH0_CLIENT_SECRET || '';
      const tokenRes = await fetch(`${issuer}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          client_id: auth0ClientId,
          client_secret: auth0ClientSecret,
          code,
          redirect_uri: `${resource}/oauth/callback`,
        }),
      });

      if (!tokenRes.ok) {
        const errData = await tokenRes.text();
        console.error('[oauth-proxy] Auth0 token exchange failed:', errData);
        res.status(502).send('Authentication failed. Please try again.');
        return;
      }

      const tokenData = await tokenRes.json() as { access_token: string };

      // Use Auth0 /userinfo to identify the user
      const userinfoRes = await fetch(`${issuer}/userinfo`, {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
      });

      if (!userinfoRes.ok) {
        console.error('[oauth-proxy] Auth0 /userinfo failed');
        res.status(502).send('Failed to identify user. Please try again.');
        return;
      }

      const userinfo = await userinfoRes.json() as { email?: string; sub?: string; name?: string };
      if (!userinfo.email) {
        res.status(400).send('Could not determine user email from Auth0.');
        return;
      }

      // Find user in our database by email
      await loadUsers();
      const allUsers = await getAllUsers();
      const user = allUsers.find(u => u.email === userinfo.email);

      if (!user) {
        // Common Line palette (public/v2/brand.md), inline because this page
        // is built here rather than served from public/. The email comes from
        // the identity provider, so it is escaped like any other input.
        res.status(403).send(`
          <!DOCTYPE html>
          <html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
          <meta name="theme-color" content="#F8F6F0"><title>Account Not Found - Awesome MCP</title>
          <style>
            body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 1.5rem; box-sizing: border-box; background: #F8F6F0; color: #302723; font: 400 1rem/1.65 'Public Sans', Arial, sans-serif; }
            main { max-width: 34rem; background: #FFFEFA; border: 1px solid #A99A8D; padding: 2.5rem; }
            h1 { font: 400 2.25rem/1.12 Georgia, serif; margin: 0 0 1rem; }
            p { margin: 0; color: #665C55; }
            strong { color: #302723; font-weight: 600; word-break: break-all; }
            a { color: #244C3E; }
            a:focus-visible { outline: 3px solid #244C3E; outline-offset: 5px; }
          </style>
          </head><body><main>
          <h1>Account Not Found</h1>
          <p>No account found for <strong>${escapeHtml(userinfo.email)}</strong>. Please register on the <a href="${escapeHtml(`${resource}/dashboard`)}">dashboard</a> first.</p>
          </main></body></html>
        `);
        return;
      }

      // Issue our own authorization code
      const authCode = crypto.randomBytes(32).toString('hex');
      await storeAuthCode(authCode, {
        userId: user.id!,
        clientId: savedState.clientId,
        codeChallenge: savedState.codeChallenge,
        codeChallengeMethod: savedState.codeChallengeMethod,
        redirectUri: savedState.redirectUri,
        expiresAt: Date.now() + 600_000,
        scope: savedState.scope,
      });

      // Redirect back to the client (ChatGPT) with our auth code
      const callbackUrl = new URL(savedState.redirectUri);
      callbackUrl.searchParams.set('code', authCode);
      callbackUrl.searchParams.set('state', savedState.state);

      console.error(`[oauth-proxy] Issuing auth code for ${user.email}, redirecting to ${callbackUrl.origin}`);
      res.redirect(callbackUrl.toString());
    } catch (err: any) {
      console.error('[oauth-proxy] Callback error:', err);
      res.status(500).send('Authentication failed. Please try again.');
    }
  });

  // Token endpoint: our auth code or refresh token for short-lived OAuth
  // tokens (oauthTokenStore.ts), never the user's permanent API key.
  app.post('/oauth/token', express.urlencoded({ extended: false }), express.json(), async (req, res) => {
    // RFC 6749 §5.1: token responses must not be cached.
    res.set('Cache-Control', 'no-store');
    res.set('Pragma', 'no-cache');
    try {
      const result = await handleTokenRequest(req.body);
      res.status(result.status).json(result.body);
      if (result.status === 200) {
        console.error(`[oauth-proxy] Tokens issued for client ${result.clientId} (${req.body?.grant_type})`);
      }
    } catch (err: any) {
      console.error('[oauth-proxy] Token exchange error:', err);
      res.status(500).json({ error: 'server_error' });
    }
  });
}
import crypto from 'crypto';
import cookieParser from 'cookie-parser';
import { loadUsers, createOrUpdateUser, getUserByGoogleId, getUserByApiKey, getUserById, getUserByEmail, createPasswordUser, getPasswordHashByEmail, regenerateApiKeyByUserId, getAllUsers, UserRecord, DuplicateEmailError } from '../userStore.js';
import { normalizeEmail, isValidEmail, validatePassword, hashPassword, verifyPassword } from '../auth/password.js';
import { loadClientCredentials } from '../auth.js';
import { getOAuthState, deleteOAuthState, storeAuthCode, storeClient, getClient, handleTokenRequest } from './oauthServer.js';
import { logConnectRejection, redirectUriForLog, pathForLog, uaForLog } from './connectFlowLog.js';
import { isOAuthAccessToken, lookupAccessToken, listClients as listOAuthClients, revokeClient as revokeOAuthClient, revokeAllForUser as revokeAllOAuthTokensForUser } from './oauthTokenStore.js';
import { instanceIdFromPath, instancePathToQuery, instanceResourceMetadataRoute, resourceMetadataUrl } from '../mcpInstancePath.js';
import { createSession, getSession, deleteSession, Session } from './sessionStore.js';
import { consumeLoginAttempt, resetLoginAttempts, RateLimitVerdict, LOGIN_RATE_LIMIT } from './loginRateLimit.js';
import { sendMail, isMailConfigured, MailNotConfiguredError } from './mailer.js';
import { verificationEmail, alreadyRegisteredEmail, escapeHtml } from './authEmails.js';
import { parseContactRequest, contactEmail, contactRecipient, contactFormOrigins, CONTACT_ACCEPTED, CONTACT_LIMITS } from './contactForm.js';
import { INTEGRATION_PAGE_SLUGS, renderIntegrationPage, withIntegrationsItemList } from './integrationPages.js';
import { canonicalOf, notFoundMarkdown, pageMarkdown, prefersMarkdown } from './markdown.js';
import { updatesAtom } from './updatesFeed.js';
import { OPENAPI_SPEC_ROUTE, openapiSpecHandler } from './openapiSpecs.js';
import { createPendingRegistration, consumePendingRegistration, deletePendingRegistration, restorePendingRegistration, PENDING_REGISTRATION } from './pendingRegistrationStore.js';
import { lookupRestToken, lookupRestTokenRecord } from './restTokenStore.js';
import { mapSlackErrorToHttpStatus, slackWriteErrorStatus } from './slackErrorMapper.js';
import { negotiateFormat, respondNegotiated } from './restContent.js';
import { sendUpstreamError } from './restUpstreamError.js';
import { qstr, qint, qarr, qoptint, qflag, redmineCustomFieldFilters } from '../util/queryParams.js';
import { stripTrailingSlashes } from '../util/url.js';
import { selectTabContent, extractDocBodyText, truncateJsonByLength } from './docContent.js';
import { clearSessionCache, createUserSession, createUserSessionFromConnection, UserSession } from '../userSession.js';
import { listMcpCatalogs, getMcpCatalog } from '../mcpCatalogStore.js';
import { isMcpDisabled, disabledMcpSlugs, mcpDisabledBody, requireMcpEnabled } from '../mcpAvailability.js';
import { reconnectRequiredMessage } from '../credentialReset.js';
import { exchangeOutlineOauthCode, buildOutlineInstanceName } from '../outline/oauthCallback.js';
import { exchangeHubSpotOauthCode, buildHubSpotOauthInstanceName, fetchHubSpotGrantedScopes, HUBSPOT_TOKEN_URL } from '../hubspot/oauthCallback.js';
import { exchangeRedmineOauthCode, redmineOauthUrls, redmineBaseFromTokenUrl } from '../redmine/oauthCallback.js';
import { validateOutlineToken, buildOutlineInstanceName as buildOutlineInstanceNameFromToken } from '../outline/connectToken.js';
import { validatePeopleForceToken } from '../peopleforce/connectToken.js';
import { validatePeopleForceV4Token } from '../peopleforce-v4/connectToken.js';
import { validateHubSpotToken } from '../hubspot/connectToken.js';
import { validateRedmineToken, buildRedmineInstanceName } from '../redmine/connectToken.js';
import { validateBrowserbaseToken, buildBrowserbaseInstanceName, fetchBrowserbaseProject } from '../browserbase/connectToken.js';
import { validateGitHubToken, buildGitHubInstanceName, fetchGitHubUser, uniqueGitHubInstanceName } from '../github/connectToken.js';
import { exchangeGitHubOauthCode, GITHUB_TOKEN_URL } from '../github/oauthCallback.js';
import { GITHUB_READ_ROUTES, GITHUB_WRITE_ROUTES, writeArgs as githubWriteArgs } from '../github/restRoutes.js';
import { PINECONE_READ_ROUTES, PINECONE_WRITE_ROUTES, writeArgs as pineconeWriteArgs } from '../pinecone/restRoutes.js';
import { SUPABASE_REST_ROUTES } from '../supabase/restRoutes.js';
import { HUBSPOT_WRITE_ROUTES, hubspotPassthroughStatus, writeArgs as hubspotWriteArgs } from '../hubspot/restRoutes.js';
import { GMAIL_WRITE_ROUTES, gmailPassthroughStatus, writeArgs as gmailWriteArgs } from '../google-gmail/restRoutes.js';
import { handleSearchEmailsRequest } from '../google-gmail/restSearch.js';
import {
  assertMessageVisible as assertGmailMessageVisible, filterVisibleLabels as filterGmailLabels, gmailCacheKey,
  gmailRulesFor, gmailViewFor, guardGmailWrite, sendAccessDenied as sendGmailRuleRefusal,
} from '../google-gmail/accessRules.js';
import { DRIVE_WRITE_ROUTES, writeArgs as driveWriteArgs } from '../google-drive/restRoutes.js';
import { SLIDES_WRITE_ROUTES, writeArgs as slidesWriteArgs } from '../google-slides/restRoutes.js';
import { REDMINE_WRITE_ROUTES, writeArgs as redmineWriteArgs } from '../redmine/restRoutes.js';
import { STORAGE_REST_ROUTES, storageErrorResponse, storageRequestProblem } from '../storage/restRoutes.js';
import type { GitHubClient } from '../github/apiHelpers.js';
import type { PineconeRulesState } from '../pinecone/accessRules.js';
import type { PineconeRestContext } from '../pinecone/restOps.js';
import { validatePineconeToken, buildPineconeInstanceName, fetchPineconeIndexSummary } from '../pinecone/connectToken.js';
import { validateSupabaseToken, buildSupabaseInstanceName, fetchSupabaseOrganizationSummary } from '../supabase/connectToken.js';
import { exchangeSupabaseOauthCode, SUPABASE_TOKEN_URL } from '../supabase/oauthCallback.js';
// Type-only: erased at compile time, so the REST handlers can still import the
// clients dynamically and keep them out of the web server's startup graph.
import type { ClickUpClient } from '../clickup/apiHelpers.js';
import {
  clickUpRestRulesGate,
  clickUpRulesOf,
  hiddenByRulesField as clickUpHiddenField,
  sendAccessDenied as sendClickUpAccessDenied,
} from '../clickup/restRules.js';
import type { OutlineClient } from '../outline/apiHelpers.js';
import type { HubSpotClient } from '../hubspot/apiHelpers.js';
import type { RedmineClient } from '../redmine/apiHelpers.js';
import type { BrowserbaseClient } from '../browserbase/apiHelpers.js';
import type { BrowserbaseSettings } from '../browserbase/settings.js';
import { checkConnectionHealth, type ConnectionHealth } from './connectionHealth.js';
import { discoverConnectedOrgs, type OrgDiscoveryResult } from '../slack-user/orgDiscovery.js';
import { buildSimpleInstanceName, type ValidateResult } from '../util/pasteTokenValidation.js';
import {
  listSpreadsheetFiles,
  LIST_SPREADSHEETS_SCOPE,
  type SpreadsheetOrderBy,
} from '../google-sheets/listHandlers.js';
import { describeDriveError } from '../google-drive/driveErrors.js';
import { sliceSafe, sanitizeDocText } from '../google-docs/textSafety.js';
import {
  connectMcp,
  getMcpConnection,
  getUserConnectedMcps,
  disconnectMcp,
  createMcpInstance,
  getMcpConnectionByInstanceId,
  updateMcpInstanceName,
  updateMcpInstanceTokens,
  updateMcpInstanceProviderTokens,
  updateMcpInstanceGoogleEmail,
  disconnectMcpInstance
} from '../mcpConnectionStore.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Body limit for the REST write endpoints whose payload is a document rather
 * than a record — a Redmine issue description or wiki page, a HubSpot note or
 * call transcript. Express defaults to 100 kb, which would 413 exactly the
 * large-body case those endpoints exist to serve. Applied per path prefix
 * (REST_LARGE_BODY_PREFIXES) rather than by raising the global limit, so an
 * oversize body cannot be posted at anything else on the app.
 */
const REST_LARGE_BODY_LIMIT = '5mb';

/** One-click connects for the first-party connectors that collect no credential. */
const PER_USER_CONNECTS = {
  storage: {
    connect: connectStorageMcp,
    label: 'Storage MCP',
    unavailable: 'Storage is unavailable: this server has no database connection.',
  },
  sandbox: {
    connect: connectSandboxMcp,
    label: 'Sandbox MCP',
    unavailable: 'The sandbox is unavailable: this server has neither SANDBOX_MCP_URL nor a sandbox runner (SANDBOX_RUNNER_URL with SANDBOX_RUNNER_SECRET, or SANDBOX_RUNNER=local) configured, or no database/Redis connection.',
  },
} as const;

/**
 * Log sink for the provider helpers the REST plane reuses from the MCP servers
 * (token refresh, error mapping). They expect a FastMCP-shaped `{info, error}`;
 * a REST handler has no per-call log channel, so both ends go to stderr beside
 * the console.error these routes already use for failures. Deliberately not
 * console.log: in the MCP_MODE=mcp pods this module shares a process with MCP
 * servers, and a stray line on stdout is not worth risking for a breadcrumb.
 */
const REST_PROVIDER_LOG = {
  info: (msg: string) => console.error(msg),
  error: (msg: string) => console.error(msg),
};

/** Drop undefined values so an optional field is omitted from an upstream body rather than sent as null. */
function compactRecord(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** Capitalize each word in a string. */
function titleCase(str: string): string {
  return str.replace(/\b\w/g, c => c.toUpperCase());
}
const publicDir = path.resolve(__dirname, '..', 'public');

// Base scopes for registration/login (only profile info, no MCP permissions)
const BASE_SCOPES = [
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
];

/**
 * Effective OAuth scopes shown on /integrations and used by the Google
 * connect flow when an MCP has no explicit oauthScopes. Mirrors the
 * fallback at /connect/:mcpSlug. Exported for testability.
 */
export function computeEffectiveScopes(
  provider: string,
  oauthScopes: string[] | undefined | null,
  mcpScopes: string[] | undefined | null
): string[] {
  const declared = oauthScopes || [];
  if (provider === 'google' && declared.length === 0) {
    return [...BASE_SCOPES, ...(mcpScopes || [])];
  }
  return declared;
}

const BASE_URL = stripTrailingSlashes(process.env.BASE_URL || 'http://localhost:8080');
const COOKIE_SECRET = process.env.COOKIE_SECRET || 'dev-secret-change-me';

/**
 * Temporarily take the Google sign-in button off the sign-in surfaces.
 *
 * Presentation only — `GET /auth/google` keeps working. That matters: a
 * Google-created account has `password_hash` NULL, so the email form cannot
 * sign it in, and there is no password reset yet. Removing the route as well
 * would strand every such account with no way back in, so the affordance is
 * hidden while the path stays open for anyone who knows it.
 */
function hideGoogleSignin(): boolean {
  return process.env.HIDE_GOOGLE_SIGNIN === 'true';
}

/** Markers around the Google block in the sign-in pages. */
const GOOGLE_SIGNIN_BLOCK = /[ \t]*<!-- google-signin:start -->[\s\S]*?<!-- google-signin:end -->\n?/g;

/**
 * Serve a sign-in page, dropping the Google block when it is hidden.
 *
 * Stripped server-side rather than hidden with CSS or by a script, so the
 * button never reaches the browser and cannot flash before being removed.
 * Falls back to a plain 404 when the file is missing, matching what sendFile
 * did before.
 */
async function sendSigninPage(res: Response, fileName: string): Promise<void> {
  let html: string;
  try {
    html = await fs.readFile(path.join(publicDir, fileName), 'utf8');
  } catch {
    res.sendStatus(404);
    return;
  }
  res.type('html').send(hideGoogleSignin() ? html.replace(GOOGLE_SIGNIN_BLOCK, '') : html);
}

/**
 * A public page's sign-in / sign-up links, between `<!-- auth-cta:start -->`
 * and `<!-- auth-cta:end -->`. The signed-in alternative sits inside the block
 * in a `<template data-signed-in>`, which a browser never renders.
 */
const AUTH_CTA_BLOCK = /<!-- auth-cta:start -->([\s\S]*?)<!-- auth-cta:end -->/g;
const SIGNED_IN_TEMPLATE = /<template data-signed-in>([\s\S]*?)<\/template>/;

/**
 * Pick each marked block's signed-in or signed-out links.
 *
 * Done on the server so a signed-in visitor never sees "Sign in" / "Create
 * account" — those pages showed them to everyone, and "Create account" opened
 * the sign-up form for someone already signed in.
 */
export function renderAuthCtas(html: string, signedIn: boolean): string {
  return html.replace(AUTH_CTA_BLOCK, (_block, inner: string) => {
    if (!signedIn) return inner.replace(SIGNED_IN_TEMPLATE, '');
    return inner.match(SIGNED_IN_TEMPLATE)?.[1] ?? '';
  });
}

// Sample prompts per integration, surfaced on the /integrations directory.
// Kept here (not in the DB) so they can be edited without a migration.
export const SAMPLE_PROMPTS: Record<string, string[]> = {
  'google-docs': [
    'Summarize the doc at https://docs.google.com/document/d/…',
    'Append a "Next steps" section to my planning doc',
    'Find every "TODO" in this doc and turn them into a checklist',
  ],
  'google-sheets': [
    'Read the "Q3 forecast" sheet and chart revenue by region',
    'Append a new row with today\'s standup notes',
    'Clear the scratchpad range A1:D50',
  ],
  'google-calendar': [
    'What\'s on my calendar tomorrow?',
    'Schedule a 30-min sync with the team for Thursday afternoon',
    'Move my 4pm meeting to Friday',
  ],
  'google-gmail': [
    'Summarize unread mail from this week',
    'Draft a reply to the latest message from finance@',
    'Search for invoices from Stripe and label them "Receipts"',
  ],
  'google-slides': [
    'Add a title slide to the kickoff deck',
    'Replace "OLD_LOGO" with our new logo in every slide',
    'Summarize the text on every slide of the kickoff deck',
  ],
  'google-drive': [
    'Find the latest version of the pricing memo',
    'Move all PDFs from /Inbox to /Archive',
    'Share this folder with alex@ as commenter',
  ],
  'clickup': [
    'Create a task in the "Backlog" list with today\'s sync notes',
    'What\'s assigned to me and due this week?',
    'Find the "Fix login timeout" task and comment with the latest status',
  ],
  'slack': [
    'Summarize what I missed in #eng-platform today',
    'Send a release note to #announcements',
    'Find the thread where we agreed on the API shape',
  ],
  'slack-bot': [
    'Post the daily standup template to #standup',
    'List the last 20 messages from #incidents',
    'Reply in the latest #oncall thread with a link to the runbook',
  ],
  'outline': [
    'Find the onboarding doc in the Engineering collection',
    'Create a doc summarizing today\'s incident in the Runbooks collection',
    'Search the wiki for our deployment checklist',
  ],
  'peopleforce': [
    'Who\'s out on leave next week?',
    'List everyone in the Engineering department',
    'Show me the skills on Jane Doe\'s profile',
  ],
  'peopleforce-v4': [
    'Who left the company this quarter, and what reason was recorded?',
    'List everyone whose probation ends in the next 30 days',
    'Show the open objectives for the Engineering department with their key results',
  ],
  'hubspot': [
    'Find the Acme Corp company and summarize its recent activity',
    'Update the lifecycle stage for contact jane@acme.com',
    'List open tickets modified this week',
  ],
  'redmine': [
    'What issues are assigned to me and still open?',
    'Log 3 hours against issue #1482 for today',
    'Show the wiki page "Release Process" in the platform project',
  ],
  'supabase': [
    'List my Supabase projects, then show the tables in the public schema of the production one',
    'Check the security advisors for my project and list any tables missing row level security',
    'Show the Postgres error logs from the last hour and tell me what is failing',
  ],
  'sandbox': [
    'Pull every row of my "Leads" spreadsheet in a script, find the duplicates by email, and show me only the counts per domain',
    'Load all records from my linkedin_people storage collection in Python and chart how many we have per company',
    'Write a script that reads my last 200 ClickUp tasks over the API and tells me which assignee has the most overdue ones',
  ],
  'storage': [
    'Save the people we just researched into a "linkedin_people" collection keyed by profile URL, and mark records stale after 30 days',
    'Before you look anyone up on LinkedIn, check my stored people and only re-fetch the ones that are stale',
    'Add a "company" field to my people collection, show me the dry run first, then apply it',
  ],
  'pinecone': [
    'List my Pinecone indexes and tell me which namespaces each one has and how many records',
    'Search the company-docs index for records about the vacation policy and show me the top 5',
    'Upsert these three documents into the company-docs index, namespace hr',
  ],
  'browserbase': [
    'Open the pricing page of https://example.com and give me the plans and prices as a table',
    'Go to our vendor portal, open the Invoices section and tell me which invoices are unpaid',
    'Close any browser sessions still running on my account',
  ],
  'github': [
    'Which open pull requests in octocat/hello-world are failing CI, and why?',
    'Review PR #42 in my-org/api: summarize the changed files and leave a comment review',
    'Open an issue in my-org/api for the login timeout bug and label it "bug"',
  ],
};

/**
 * robots.txt for the app host. Endpoints that are not pages stay out of
 * crawls; the catalog API stays open because /integrations renders from it.
 */
export const APP_ROBOTS_TXT = [
  'User-agent: *',
  'Allow: /api/v1/catalogs',
  'Disallow: /api/',
  // verify.html's noindex must be readable; the GET is inert (only the POST
  // spends the link), so a crawl cannot redeem one.
  'Allow: /auth/verify',
  'Disallow: /auth/',
  'Disallow: /oauth/',
  'Disallow: /connect/',
  '',
  'Sitemap: https://awesome-mcp.xyz/sitemap.xml',
  '',
].join('\n');

const MARKDOWN_TYPE = 'text/markdown; charset=utf-8';

/** Cache-Control for static files under /media and /v2 (see the express.static call). */
export function setStaticCacheHeaders(
  res: { setHeader(name: string, value: string): unknown },
  filePath: string,
  root: string = publicDir,
): void {
  const rel = path.relative(root, filePath).split(path.sep);
  if (rel[0] === 'media') res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
  else if (rel[0] === 'v2') res.setHeader('Cache-Control', 'public, max-age=600, stale-while-revalidate=86400');
}

/** A public page's HTML, transformed, or null when there is no such page. */
async function readPublicPage(fileName: string, transform?: (html: string) => string | null): Promise<string | null> {
  let html: string;
  try {
    html = await fs.readFile(path.join(publicDir, fileName), 'utf8');
  } catch {
    return null;
  }
  return transform ? transform(html) : html;
}

/**
 * Serve a public page with its header links chosen for this visitor, or as
 * markdown when the request asks for it (`Accept: text/markdown`, see
 * markdown.ts) or `markdown: 'only'` is given. A missing page is a plain 404,
 * like sendFile, or a markdown one for an agent.
 */
async function sendPublicPage(
  req: Request,
  res: Response,
  fileName: string,
  transform?: (html: string) => string | null,
  opts: { markdown?: 'only' } = {},
): Promise<void> {
  const markdown = opts.markdown === 'only' || prefersMarkdown(req.get('accept'));
  // One URL, two representations: a cache must key on Accept.
  res.vary('Accept');
  const html = await readPublicPage(fileName, transform);
  if (html === null) {
    if (markdown) res.status(404).type(MARKDOWN_TYPE).send(notFoundMarkdown(req.path));
    else res.sendStatus(404);
    return;
  }
  if (markdown) {
    // Rendered signed out, so nothing in it depends on the session.
    res.set('Cache-Control', 'public, max-age=300');
    // The HTML page stays the one a search engine should index.
    const canonical = canonicalOf(html);
    if (canonical) res.set('Link', `<${canonical}>; rel="canonical"`);
    res.type(MARKDOWN_TYPE).send(pageMarkdown(renderAuthCtas(html, false)));
    return;
  }
  const signedIn = Boolean(await signedInUser(req));
  // The header differs by session, so no shared cache may keep one copy.
  res.set('Cache-Control', 'private, no-cache');
  res.type('html').send(renderAuthCtas(html, signedIn));
}

type PageTransform = (html: string) => string | null;
type PageReader = (fileName: string, transform?: PageTransform) => Promise<string | null>;

/**
 * /llms-full.txt: the public pages an agent needs, as one markdown file, made
 * from the same HTML as the pages. Updates are left out (long, and dated);
 * /integrations is covered page by page. A page that cannot be read is an
 * error, not a gap: a 200 that silently lacks a page reads as complete.
 */
export async function buildLlmsFullText(read: PageReader = readPublicPage): Promise<string> {
  const pages: Array<[label: string, file: string, transform?: PageTransform]> = [
    ['index.html', 'index.html'],
    ['docs.html', 'docs.html'],
    ['about.html', 'about.html'],
    ...INTEGRATION_PAGE_SLUGS.map((slug): [string, string, PageTransform] =>
      [`integrations.html#${slug}`, 'integrations.html', (html) => renderIntegrationPage(html, slug, SAMPLE_PROMPTS)]),
    ['contact.html', 'contact.html'],
    ['privacy.html', 'privacy.html'],
    ['terms.html', 'terms.html'],
  ];
  const parts: string[] = [
    '# Awesome MCP: the full text of the site',
    '',
    '> Every public page of awesome-mcp.xyz as markdown, in one file. The short index is https://awesome-mcp.xyz/llms.txt.',
  ];
  for (const [label, file, transform] of pages) {
    const html = await read(file, transform);
    if (html === null) throw new Error(`llms-full: ${label} is missing or has no such page`);
    parts.push('', '---', '', pageMarkdown(renderAuthCtas(html, false)).trim());
  }
  return `${parts.join('\n')}\n`;
}

// The pages are files baked into the image, so one build serves the process;
// a failed build is dropped, so the next request tries again.
let llmsFullCache: Promise<string> | undefined;

export function llmsFullText(): Promise<string> {
  if (!llmsFullCache) {
    const build = buildLlmsFullText();
    llmsFullCache = build;
    build.catch(() => {
      if (llmsFullCache === build) llmsFullCache = undefined;
    });
  }
  return llmsFullCache;
}

/**
 * The last handler of every app: a JSON 404 under /api/ (an agent cannot read
 * Express's HTML page), a markdown one for a client that asks for markdown,
 * otherwise Express's own. Register it after every route.
 */
export function registerNotFound(app: express.Express): void {
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.path === '/api' || req.path.startsWith('/api/')) {
      res.status(404).json({
        error: 'not_found',
        message: `No endpoint answers ${req.method} ${req.path}.`,
        docs: 'https://awesome-mcp.xyz/docs',
        openapi: `${BASE_URL}/openapi.json`,
      });
      return;
    }
    if (prefersMarkdown(req.get('accept'))) {
      res.status(404).type(MARKDOWN_TYPE).send(notFoundMarkdown(req.path));
      return;
    }
    next();
  });
}
const SESSION_MAX_AGE = 7 * 24 * 60 * 60 * 1000; // 7 days

/** How long a pending "finish this after you log in" intent stays valid. */
const POST_LOGIN_REDIRECT_MAX_AGE = 10 * 60 * 1000; // 10 minutes
const POST_LOGIN_REDIRECT_COOKIE = 'post_login_redirect';

// Health probes hit a third party, so results are cached briefly — a dashboard
// render, a second tab and an F5 should not re-probe every provider. Short
// enough that a credential dying mid-session surfaces quickly; the cache is
// dropped outright on any credential replacement so a successful reconnect
// hides the button at once rather than after the TTL.
const CONNECTION_HEALTH_TTL_SECONDS = 300;

async function readConnectionHealthCache(instanceId: string): Promise<ConnectionHealth | null> {
  try {
    const { isDatabaseAvailable, getRedis } = await import('../db.js');
    if (!isDatabaseAvailable()) return null;
    const raw = await getRedis().get(`conn_health:${instanceId}`);
    return raw ? JSON.parse(raw) as ConnectionHealth : null;
  } catch {
    return null; // A cache miss is always safe; a cache error must not 500.
  }
}

async function writeConnectionHealthCache(instanceId: string, health: ConnectionHealth): Promise<void> {
  try {
    const { isDatabaseAvailable, getRedis } = await import('../db.js');
    if (!isDatabaseAvailable()) return;
    await getRedis().set(
      `conn_health:${instanceId}`, JSON.stringify(health), 'EX', CONNECTION_HEALTH_TTL_SECONDS,
    );
  } catch { /* best-effort */ }
}

/**
 * Forget what we knew about a connection's health.
 *
 * Called wherever a credential is replaced. Without it, reconnecting would
 * leave the Reconnect button up for the remainder of the TTL, which reads
 * exactly like the reconnect having failed.
 */
export async function clearConnectionHealthCache(instanceId: string): Promise<void> {
  try {
    const { isDatabaseAvailable, getRedis } = await import('../db.js');
    if (!isDatabaseAvailable()) return;
    await getRedis().del(`conn_health:${instanceId}`);
  } catch { /* best-effort */ }
}

/**
 * Validate a post-login return path.
 *
 * This value is reflected into res.redirect() after a session is established,
 * so it is an open-redirect sink and is treated as untrusted even though we
 * set it ourselves — a signed cookie proves integrity, not that the contents
 * are still a path we want to send a freshly-authenticated user to.
 *
 * Rejects anything that isn't a same-origin absolute path: "//evil.test" is a
 * protocol-relative URL that browsers follow off-site, and a backslash is
 * normalised to a forward slash by some clients, so "/\evil.test" is the same
 * trick. The prefix allowlist is the real guard — only the flows that actually
 * need resuming are resumable.
 */
export function sanitizePostLoginRedirect(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) return null;
  if (!value.startsWith('/')) return null;
  if (value.startsWith('//') || value.includes('\\')) return null;
  const path = value.split('?')[0];
  const allowed = path === '/dashboard' || path.startsWith('/connect/');
  return allowed ? value : null;
}

// Extend Express Request to include session
interface AuthenticatedRequest extends Request {
  session?: Session;
}

// Extend Express Request for API key auth
interface ApiAuthenticatedRequest extends Request {
  userSession?: UserSession;
  user?: UserRecord;
}

/**
 * Computes the token status for a connection, used in /api/me response.
 * Extracted for testability.
 */
export function computeTokenStatus(
  googleTokens: { refresh_token?: string; expiry_date?: number } | null | undefined,
  provider?: string
): {
  hasRefreshToken: boolean;
  expiryDate: number | null;
  isExpired: boolean;
} {
  // ClickUp and Slack tokens are long-lived (no refresh needed, no expiry).
  // Outline is intentionally NOT here: OAuth-connected Outline tokens expire
  // (~1h) and carry a refresh token, so they are computed from the passed
  // tokens below (paste-token Outline connections have neither field and so
  // still resolve to non-expiring).
  if (provider === 'clickup' || provider === 'slack-bot' || provider === 'slack') {
    return { hasRefreshToken: false, expiryDate: null, isExpired: false };
  }
  return {
    hasRefreshToken: !!googleTokens?.refresh_token,
    expiryDate: googleTokens?.expiry_date || null,
    isExpired: !googleTokens?.refresh_token && googleTokens?.expiry_date
      ? googleTokens.expiry_date < Date.now()
      : false,
  };
}

/**
 * Merges new OAuth tokens with existing ones, preserving refresh_token if not provided.
 * Used during reconnect flow.
 */
/**
 * Keys that must survive a re-consent when the new exchange omits them.
 *
 * Every one of these has burned someone:
 *  - refresh_token: Outline rotates its refresh token and HubSpot can omit it;
 *    overwriting with undefined leaves a connection that works for an hour and
 *    then dies. Same failure mergeReconnectTokens exists to prevent for Google.
 *  - accessRules: Slack's per-channel allowlist lives inside providerTokens.
 *    Dropping it on reconnect would silently WIDEN access, which is the one
 *    direction a reconnect must never move.
 *  - baseUrl: Outline's instance URL. It is derived from env at exchange time,
 *    so a deploy that lost the env var would otherwise blank it on the next
 *    reconnect and point the connector at the default tenant.
 *
 * The merge only fills in values the fresh exchange left EMPTY. That is why the
 * Slack branch keeps its own reconnect path instead of routing through here: it
 * builds providerTokens with a freshly-defaulted accessRules object, which is
 * non-empty, so the merge would happily keep those defaults and reset the
 * user's channel allowlist. Any future provider that pre-seeds a default for
 * one of these keys has the same trap — omit the key on the reconnect path and
 * let the stored value win.
 */
const PRESERVED_ON_RECONNECT = ['refresh_token', 'accessRules', 'baseUrl', 'supabaseSettings', 'browserbaseSettings'] as const;

/**
 * Non-Google sibling of mergeReconnectTokens: carry forward anything the fresh
 * exchange did not supply, so re-consenting can only ever add information.
 */
export function mergeProviderReconnectTokens<T extends Record<string, any>>(
  newTokens: T,
  existingTokens: Record<string, any> | null | undefined,
): T & Partial<Record<typeof PRESERVED_ON_RECONNECT[number], any>> {
  // The return type is T *plus* the preserved keys: the merge can reinstate a
  // key the fresh exchange never had (a Slack allowlist on a token payload
  // that is only { access_token }), so claiming plain T would be a lie.
  if (!existingTokens) return { ...newTokens };
  const merged: Record<string, any> = { ...newTokens };
  for (const key of PRESERVED_ON_RECONNECT) {
    const incoming = merged[key];
    const isEmpty = incoming === undefined || incoming === null || incoming === '';
    if (isEmpty && existingTokens[key] !== undefined && existingTokens[key] !== null) {
      merged[key] = existingTokens[key];
    }
  }
  return merged as T & Partial<Record<typeof PRESERVED_ON_RECONNECT[number], any>>;
}

export function mergeReconnectTokens(
  newTokens: { access_token: string; refresh_token: string; scope: string; token_type: string; expiry_date: number },
  existingRefreshToken: string | undefined
): { access_token: string; refresh_token: string; scope: string; token_type: string; expiry_date: number } {
  if (!newTokens.refresh_token && existingRefreshToken) {
    return { ...newTokens, refresh_token: existingRefreshToken };
  }
  return newTokens;
}

/**
 * Mount the ClickUp task-event webhook ingestion endpoint on any Express app.
 *
 * Called from every app factory (createWebApp, createWebOnlyApp,
 * createMcpOnlyApp) so subscribeToTaskEvents can safely construct
 * `${BASE_URL}/webhooks/clickup/inbound` regardless of which pod BASE_URL
 * points at. Before this helper existed, MCP-only pods (createMcpOnlyApp)
 * had no /webhooks route and returned Express's default 404 for every
 * delivery — the exact production symptom that motivated PR5.
 *
 * Design notes:
 * - Registered with express.raw() so we consume the exact bytes ClickUp
 *   signed. Must be registered BEFORE any global express.json() on the
 *   same app; each caller is responsible for that ordering.
 * - Auth is signature-only. The URL is public because ClickUp POSTs to it.
 *   Trust is anchored in the X-Signature header vs the shared_secret we
 *   stored at subscribe time.
 * - Emits one structured JSON log line per delivery, greppable via
 *   [clickup-ingest]. Never logs the shared_secret itself (see
 *   IngestionLogContext).
 * - Outer catch returns 500 on infra crashes (import failure, DB down)
 *   so ClickUp counts them — the previous 200-swallow hid a 30-delivery
 *   failure behind a green counter.
 */
export function registerClickUpWebhookIngest(app: express.Express): void {
  app.post(
    '/webhooks/clickup/inbound',
    express.raw({ type: '*/*', limit: '1mb' }),
    async (req, res) => {
      try {
        const store = await import('../clickup/taskEventStore.js');
        const { handleClickUpWebhookIngest } = await import('../clickup/webhookHelpers.js');
        const rawBody: Buffer = req.body instanceof Buffer ? req.body : Buffer.from(req.body as any);
        const result = await handleClickUpWebhookIngest(
          rawBody,
          req.headers['x-signature'] as string | undefined,
          store,
        );
        console.error(`[clickup-ingest] ${JSON.stringify({
          status: result.status,
          ...result.logContext,
        })}`);
        res.status(result.status).json(result.body);
      } catch (err: any) {
        console.error(`[clickup-ingest] handler crash: ${err?.message || err}`);
        res.status(500).json({ error: 'Internal error' });
      }
    },
  );
}

/**
 * Mount the Slack Events API ingestion endpoint on any Express app.
 *
 * Same transport shape as registerClickUpWebhookIngest, and mounted at the same
 * places for the same reason — an MCP-only pod without this route 404s every
 * delivery, and Slack disables a Request URL that keeps failing. Slack's blast
 * radius is worse than ClickUp's: one Request URL serves the whole workspace,
 * so a disabled URL takes out every subscriber in every channel, not one user's
 * digest.
 *
 * Design notes:
 * - express.raw() so we see the exact bytes Slack signed. MUST be registered
 *   before any global express.json() on the same app.
 * - Auth is signature-only; the URL is public because Slack POSTs to it. Trust
 *   comes from the v0 HMAC against SLACK_SIGNING_SECRET, plus the ±5-minute
 *   replay window enforced in verifySlackSignature.
 * - The url_verification handshake is answered by the same handler, after the
 *   signature check, so saving the Request URL in Slack works with no special
 *   casing here.
 * - One structured JSON log line per delivery, greppable via [slack-ingest].
 *   Never includes message text — see the eventHelpers module header.
 */
export function registerSlackEventsIngest(app: express.Express): void {
  app.post(
    '/webhooks/slack/inbound',
    express.raw({ type: '*/*', limit: '1mb' }),
    async (req, res) => {
      try {
        const store = await import('../slack/eventStore.js');
        const { handleSlackEventIngest } = await import('../slack/eventHelpers.js');
        const rawBody: Buffer = req.body instanceof Buffer ? req.body : Buffer.from(req.body as any);
        const result = await handleSlackEventIngest(
          rawBody,
          {
            signature: req.headers['x-slack-signature'] as string | undefined,
            timestamp: req.headers['x-slack-request-timestamp'] as string | undefined,
            retryNum: req.headers['x-slack-retry-num'] as string | undefined,
          },
          store,
          process.env.SLACK_SIGNING_SECRET,
        );
        console.error(`[slack-ingest] ${JSON.stringify({
          status: result.status,
          ...result.logContext,
        })}`);
        res.status(result.status).json(result.body);
      } catch (err: any) {
        console.error(`[slack-ingest] handler crash: ${err?.message || err}`);
        res.status(500).json({ error: 'Internal error' });
      }
    },
  );
}

/**
 * Serves re-hosted ClickUp Doc images. The insertImageIntoPage /
 * uploadClickUpDocImage tools store image bytes in Postgres and embed a
 * markdown link pointing here; ClickUp's renderer fetches this URL, so the
 * route is intentionally public (unauthenticated). Ids are unguessable UUIDs.
 * Registered on every pod that can receive public traffic, mirroring
 * registerClickUpWebhookIngest.
 */
export function registerClickUpDocImageRoutes(app: express.Express): void {
  app.get('/images/clickup-doc/:id', async (req, res) => {
    try {
      // Dynamic import to avoid a boot-time cycle with the db/clickup modules.
      const { getDocImage } = await import('../clickup/docImageStore.js');
      const img = await getDocImage(req.params.id);
      if (!img) {
        res.status(404).send('Not found');
        return;
      }
      res
        .type(img.mime)
        // nosniff: don't let a browser re-interpret stored bytes as HTML/SVG
        // (defense-in-depth against XSS; ingest already rejects SVG).
        .set('X-Content-Type-Options', 'nosniff')
        .set('Cache-Control', 'public, max-age=31536000, immutable')
        .send(img.bytes);
    } catch (err: any) {
      console.error(`[clickup-doc-image] serve error: ${err?.message || err}`);
      res.status(500).send('Internal error');
    }
  });
}

// Constant-time bearer comparison (avoids leaking the token via timing).
function bearerMatches(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

// Bearer auth for the upload endpoint. Runs BEFORE express.raw so an
// unauthenticated request is rejected without buffering its (up to 20MB) body.
// Fail closed: no configured token means no valid upload is possible.
function authorizeImageUpload(req: Request, res: Response, next: NextFunction): void {
  const expected = process.env.IMAGE_UPLOAD_TOKEN;
  const header = String(req.headers['authorization'] || '');
  const provided = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!expected || !provided || !bearerMatches(provided, expected)) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  next();
}

/**
 * Content-addressed image blob host (see src/images/imageBlobStore.ts).
 *   POST /images/upload  — bearer-auth'd raw-binary upload → 201 { url, key, ... }
 *   GET  /images/:key    — public, immutable, ETag/304 (keys are content hashes,
 *                          so bytes at a URL never change; read must be anonymous
 *                          because ClickUp's image proxy can't authenticate).
 * Mounted on a sub-router so the raw-body-size 413 is handled in scope.
 */
export function registerImageBlobRoutes(app: express.Express): void {
  const router = express.Router();

  router.post(
    '/upload',
    // Auth first, so unauthorized requests are rejected before the body is read.
    authorizeImageUpload,
    // Input-side DoS guard: reject oversized bodies BEFORE sharp decodes them.
    // This is the real memory protection (see imageBlobStore for why the 2 MB
    // output cap is storage hygiene, not security). Do not remove it.
    express.raw({ type: '*/*', limit: '20mb' }),
    async (req, res) => {
      const body = req.body;
      if (!Buffer.isBuffer(body) || body.length === 0) {
        res.status(415).json({ error: 'Empty or non-binary request body.' });
        return;
      }

      try {
        const { store, STORED_CONTENT_TYPE } = await import('../images/imageBlobStore.js');
        const result = await store(body, String(req.headers['content-type'] || ''));
        res.status(201).json({ ...result, contentType: STORED_CONTENT_TYPE });
      } catch (err: any) {
        if (err?.httpStatus === 415) { res.status(415).json({ error: err.message }); return; }
        if (err?.httpStatus === 413) { res.status(413).json({ error: err.message }); return; }
        console.error(`[image-upload] error: ${err?.message || err}`);
        res.status(500).json({ error: 'Internal error' });
      }
    },
  );

  router.get('/:key', async (req, res) => {
    try {
      const { fetch: fetchBlob } = await import('../images/imageBlobStore.js');
      const found = await fetchBlob(req.params.key);
      if (!found) { res.status(404).send('Not found'); return; }

      // Content-hash key ⇒ the bytes can never change, so it doubles as a strong
      // ETag and the response is immutable-cacheable forever.
      const etag = JSON.stringify(req.params.key); // quoted per RFC 7232
      const inm = req.headers['if-none-match'];
      if (inm && (inm === etag || inm === req.params.key)) {
        res.status(304).set('ETag', etag).end();
        return;
      }

      res
        .status(200)
        .type(found.contentType)
        .set('X-Content-Type-Options', 'nosniff')
        .set('Cache-Control', 'public, max-age=31536000, immutable')
        .set('ETag', etag)
        .send(found.buffer);
    } catch (err: any) {
      console.error(`[image-serve] error: ${err?.message || err}`);
      res.status(500).send('Internal error');
    }
  });

  // Map express.raw's oversize error to a clean 413 (the input DoS guard).
  router.use((err: any, _req: Request, res: Response, next: NextFunction) => {
    if (err && (err.type === 'entity.too.large' || err.status === 413)) {
      res.status(413).json({ error: 'Request body too large (max 20MB).' });
      return;
    }
    next(err);
  });

  app.use('/images', router);
}

/**
 * Resolve the account behind a dashboard session.
 *
 * Every session-backed route used to do this inline as
 * `getUserByGoogleId(req.session.googleId)`, which made the whole dashboard
 * Google-only by construction: an email+password account has google_id NULL,
 * so the lookup missed and the route answered 401 on a valid session.
 *
 * `userId` is the identity now. The googleId fallback is for sessions minted
 * before that change — they are still live in Redis for up to their 7-day
 * TTL and must keep working rather than logging everyone out on deploy.
 */
async function resolveSessionUser(session: Session | undefined): Promise<UserRecord | undefined> {
  if (!session) return undefined;
  if (typeof session.userId === 'number') {
    return getUserById(session.userId);
  }
  if (session.googleId) {
    return getUserByGoogleId(session.googleId);
  }
  return undefined;
}

/**
 * The account behind the request's session cookie, if it is still live.
 *
 * For deciding what a page shows, never for access: any failure reads as
 * signed out, which only means the visitor sees the sign-in links.
 */
async function signedInUser(req: Request): Promise<UserRecord | undefined> {
  const sessionId = req.signedCookies?.session;
  if (!sessionId) return undefined;
  try {
    const session = await getSession(sessionId);
    if (!session || session.expiresAt < Date.now()) return undefined;
    return await resolveSessionUser(session);
  } catch {
    return undefined;
  }
}

/**
 * Best available client address for rate-limiting purposes.
 *
 * Deliberately not `req.ip`. The app sets `trust proxy: true`, which makes
 * Express believe the whole X-Forwarded-For chain, and a client controls
 * everything it sends — so `req.ip` is whatever the caller claims. Each proxy
 * *appends* the peer it actually saw, so the RIGHTMOST entry is the one
 * written by the hop closest to us and is the only part a client cannot
 * forge; anything injected lands to its left.
 *
 * This is exactly as trustworthy as "there is one proxy in front of us",
 * which is true on Railway. It is a local hardening, not a fix for the
 * repo-wide `trust proxy: true` — that setting deserves its own change, since
 * narrowing it affects every consumer of req.ip.
 */
function rateLimitClientAddress(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  const chain = Array.isArray(forwarded) ? forwarded.join(',') : forwarded;
  if (chain) {
    const hops = chain.split(',');
    const nearest = hops[hops.length - 1]?.trim();
    if (nearest) return nearest;
  }
  return req.socket.remoteAddress || 'unknown';
}

/**
 * Buckets a credential attempt counts against, each with its own ceiling.
 *
 * Per-IP and per-email so neither dimension alone is a bypass: one address
 * spraying many emails and many addresses hammering one email both accumulate.
 *
 * The global bucket exists because the other two are caller-influenced — the
 * email is chosen outright and the address is only as trustworthy as the
 * proxy assumption above — so an attacker who can rotate both would otherwise
 * mint unlimited fresh buckets and spend ~190ms of bcrypt CPU per request
 * forever. It is the only ceiling here that an attacker cannot route around.
 */
function attemptKeys(req: Request, email: string): Array<{ key: string; limit: number }> {
  return [
    { key: `ip:${rateLimitClientAddress(req)}`, limit: LOGIN_RATE_LIMIT.MAX_ATTEMPTS },
    { key: `email:${email}`, limit: LOGIN_RATE_LIMIT.MAX_ATTEMPTS },
    { key: 'global:credentials', limit: LOGIN_RATE_LIMIT.GLOBAL_MAX_ATTEMPTS },
  ];
}

/** Consume one attempt on every bucket; returns a verdict for the caller. */
async function guardAttempt(req: Request, email: string): Promise<RateLimitVerdict> {
  const verdicts = await Promise.all(
    attemptKeys(req, email).map(({ key, limit }) => consumeLoginAttempt(key, limit)),
  );
  const blocked = verdicts.find(v => !v.allowed);
  return blocked ?? { allowed: true, retryAfter: 0 };
}

/**
 * Registers all shared routes used by both single-service and multi-service modes.
 * Includes: auth, dashboard, connect/reconnect OAuth, API endpoints, admin, catalogs.
 */
/** A builder's answer: the connection to persist, or the error to report. */
type PasteConnectionBuildResult =
  | { ok: true; connection: PasteConnectionOpts }
  | { ok: false; status: number; userMessage: string; logMessage: string };

/** Everything a paste-token builder may need. `baseUrl` is ignored by providers that are not self-hosted. */
interface PasteConnectionInput {
  token: string;
  baseUrl?: string;
  serviceName: string;
  instanceName?: string;
}

/** What a paste-token branch hands to persistPasteConnectionFor. */
interface PasteConnectionOpts {
  provider: string;
  serviceLogName: string;
  name: string;
  providerTokens: Record<string, any>;
  providerEmail: string | null;
}

/**
 * Create a paste-token connection, or repair an existing one in place when the
 * request named an instanceId.
 *
 * Hoisted out of the /api/connect-token handler: it is the whole re-auth
 * contract for the paste flow, it was the largest thing keeping that handler
 * over the cognitive-complexity budget, and it is worth reading on its own
 * rather than buried three levels into a route.
 */
/**
 * What a paste-token re-auth keeps from the stored record: the freshly built
 * record replaces the rest.
 *
 * This path is a near-straight replace, unlike the OAuth reconnect — the paste
 * flow produces every field it stores (access_token, plus baseUrl for the
 * self-hosted providers) and there are no refresh tokens here to preserve.
 *
 * `accessRules` is the exception, and it is not optional. Rules live inside
 * providerTokens, no builder reproduces them, and dropping them would silently
 * WIDEN access on reconnect — the one direction a reconnect must never move,
 * which is exactly why the OAuth path lists accessRules in
 * PRESERVED_ON_RECONNECT. That merge does not run here, so this path carries
 * the key itself. Same for Supabase's read-only / project limit, and for the
 * Browserbase settings, which hold a model key the user typed once. Filled in
 * only when the fresh record leaves the key empty, so a builder that
 * deliberately sets rules still wins; the store carries it inside the UPDATE,
 * so a rule saved while the re-auth ran is kept too.
 */
const PRESERVED_ON_PASTE = ['accessRules', 'supabaseSettings', 'browserbaseSettings'] as const;

async function persistPasteConnectionFor(
  ctx: { instanceId?: string; userId: number; mcpSlug: string; userApiKey: string; res: express.Response },
  opts: PasteConnectionOpts,
): Promise<void> {
  const { instanceId, userId, mcpSlug, res } = ctx;
  if (instanceId) {
    const existing = await getMcpConnectionByInstanceId(instanceId);
    if (!existing || existing.userId !== userId || existing.mcpSlug !== mcpSlug) {
      res.status(404).json({ error: 'Instance not found or access denied.' });
      return;
    }
    await updateMcpInstanceProviderTokens(existing.instanceId, opts.providerTokens as any, {
      keepIfAbsent: PRESERVED_ON_PASTE,
      reconnected: true,
    });

    // Drop the cached session, or the replaced credential changes nothing that
    // matters: the session cache memoises by `${apiKey}:${instanceId}` in a
    // plain Map with no TTL, so a session built from the token the user just
    // replaced would otherwise be served for the life of the process —
    // defeating the entire point of re-entering it. Same reason the
    // access-rules endpoint clears it after writing.
    const { clearMcpSessionCache } = await import('../userSession.js');
    clearMcpSessionCache(ctx.userApiKey, existing.instanceId);
    await clearConnectionHealthCache(existing.instanceId);

    console.error(`User ${userId} re-authenticated ${opts.serviceLogName} MCP: ${existing.instanceId}`);
    res.json({
      success: true,
      instanceId: existing.instanceId,
      instanceName: existing.instanceName,
      reauthenticated: true,
    });
    return;
  }

  const emptyGoogleTokens = { access_token: '', refresh_token: '', scope: '', token_type: '', expiry_date: 0 };
  const connection = await createMcpInstance(
    userId, mcpSlug, opts.name, emptyGoogleTokens, null,
    opts.provider, opts.providerTokens as any, opts.providerEmail,
  );
  console.error(`User ${userId} connected ${opts.serviceLogName} MCP: ${connection.instanceId}`);
  res.json({ success: true, instanceId: connection.instanceId, instanceName: connection.instanceName });
}

/**
 * Validate an xoxb- bot token against Slack auth.test and shape the connection.
 *
 * Extracted alongside the Outline and Redmine builders so all three
 * self-validating providers read the same way and the route handler stays
 * under the cognitive-complexity budget. Slack is the one that owns its own
 * fetch, because it names the workspace from the auth.test response.
 */
async function buildSlackBotPasteConnection(input: PasteConnectionInput): Promise<PasteConnectionBuildResult> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch('https://slack.com/api/auth.test', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${input.token}`, 'Content-Type': 'application/json' },
      signal: controller.signal,
    });
    const data = await response.json() as { ok: boolean; error?: string; team?: string };
    if (!data.ok) {
      return {
        ok: false,
        status: 400,
        userMessage: `Invalid Slack token: ${data.error}`,
        logMessage: `Slack auth.test rejected the token: ${data.error}`,
      };
    }
    return {
      ok: true,
      connection: {
        provider: 'slack-bot',
        serviceLogName: 'Slack Bot',
        name: input.instanceName || `${input.serviceName} (${data.team || 'workspace'})`,
        providerTokens: { access_token: input.token },
        providerEmail: null, // Slack bot tokens have no associated email
      },
    };
  } catch (err: any) {
    return {
      ok: false,
      status: 502,
      userMessage: 'Failed to validate Slack token. Check the token and try again.',
      logMessage: `Slack token validation failed: ${err?.message ?? err}`,
    };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Validate a pasted Outline URL + API key and shape the connection record.
 * Sibling of buildRedminePasteConnection — both self-hosted connectors need a
 * per-connection base URL, which the shared connectPasteToken helper cannot
 * carry, and keeping both out of the route handler keeps it under the
 * cognitive-complexity budget.
 */
async function buildOutlinePasteConnection(input: PasteConnectionInput): Promise<PasteConnectionBuildResult> {
  const validate = await validateOutlineToken({ baseUrl: input.baseUrl ?? '', token: input.token });
  if (!validate.ok) return validate;
  return {
    ok: true,
    connection: {
      provider: 'outline',
      serviceLogName: `Outline (${validate.baseUrl})`,
      name: buildOutlineInstanceNameFromToken({
        serviceName: input.serviceName,
        providedInstanceName: input.instanceName,
        teamName: validate.teamName,
        email: validate.email,
      }),
      // baseUrl rides along: a re-auth can legitimately move an instance to a
      // different Outline host, and it is re-validated above either way.
      providerTokens: { access_token: input.token, baseUrl: validate.baseUrl },
      providerEmail: validate.email,
    },
  };
}

/**
 * Validate a pasted Redmine URL + API key and shape the connection record.
 *
 * Lives outside the /api/connect-token handler so that handler stays under the
 * cognitive-complexity budget. Shaped like the Outline branch rather than the
 * two-line connectPasteToken helper, because that helper stores only
 * { access_token } and a Redmine connection without its instance URL is
 * unusable — there is no public Redmine to fall back to.
 */
async function buildRedminePasteConnection(input: PasteConnectionInput): Promise<PasteConnectionBuildResult> {
  const validate = await validateRedmineToken({ baseUrl: input.baseUrl ?? '', token: input.token });
  if (!validate.ok) return validate;
  return {
    ok: true,
    connection: {
      provider: 'redmine',
      serviceLogName: `Redmine (${validate.baseUrl})`,
      name: buildRedmineInstanceName({
        serviceName: input.serviceName,
        providedInstanceName: input.instanceName,
        baseUrl: validate.baseUrl,
      }),
      // baseUrl rides along for the same reason it does for Outline: a re-auth
      // can legitimately move the connection to a different host, and it was
      // re-validated just above either way. authMode is explicit so nothing
      // downstream has to infer it from the absent refresh token.
      providerTokens: { access_token: input.token, baseUrl: validate.baseUrl, authMode: 'apiKey' },
      providerEmail: null,
    },
  };
}

/**
 * Validate a pasted Browserbase API key and shape the connection record.
 *
 * A builder rather than the two-line connectPasteToken helper for one reason:
 * that helper stores only { access_token } and names the instance after the
 * catalog entry, while the /v1/projects probe this key is validated against
 * already returns the project — so naming the connection after the project the
 * user sees in their own Browserbase dashboard costs nothing, and the project
 * id is worth keeping for the usage read.
 *
 * The project lookup is deliberately best-effort and separate from validation:
 * the key has already passed its probe by then, so failing the connect over a
 * display name would reject a credential that works.
 */
async function buildBrowserbasePasteConnection(input: PasteConnectionInput): Promise<PasteConnectionBuildResult> {
  const validate = await validateBrowserbaseToken({ token: input.token });
  if (!validate.ok) return validate;
  const project = await fetchBrowserbaseProject(input.token);
  return {
    ok: true,
    connection: {
      provider: 'browserbase',
      serviceLogName: project.name ? `Browserbase (${project.name})` : 'Browserbase',
      name: buildBrowserbaseInstanceName({
        serviceName: input.serviceName,
        providedInstanceName: input.instanceName,
        projectName: project.name,
      }),
      // No baseUrl: Browserbase is SaaS with one API host. accessRules is
      // deliberately absent rather than seeded empty — absent means
      // unrestricted, and an empty-defaults object here would be a non-empty
      // value that survives every reconnect merge and resets the user's rules.
      providerTokens: { access_token: input.token, ...(project.id ? { projectId: project.id } : {}) },
      providerEmail: null,
    },
  };
}

/**
 * Validate a pasted GitHub personal access token and shape the connection.
 *
 * A builder rather than connectPasteToken for the Browserbase reason: the
 * account login is one cheap, best-effort read away, and "GitHub (octocat)" is
 * what separates a work account from a personal one on the dashboard — people
 * commonly connect both. No baseUrl: github.com only.
 */
async function buildGitHubPasteConnection(input: PasteConnectionInput): Promise<PasteConnectionBuildResult> {
  const validate = await validateGitHubToken({ token: input.token });
  if (!validate.ok) return validate;
  const user = await fetchGitHubUser(input.token);
  return {
    ok: true,
    connection: {
      provider: 'github',
      serviceLogName: user.login ? `GitHub (${user.login})` : 'GitHub',
      name: buildGitHubInstanceName({
        serviceName: input.serviceName,
        providedInstanceName: input.instanceName,
        login: user.login,
      }),
      providerTokens: { access_token: input.token },
      providerEmail: user.email,
    },
  };
}

/**
 * Validate a pasted Pinecone API key and shape the connection record.
 *
 * A builder rather than the two-line connectPasteToken helper for the same
 * reason Browserbase has one: the GET /indexes probe the key is validated
 * against already returns the indexes, so naming the connection after what it
 * can actually see costs nothing — and a Pinecone key names no project of its
 * own, so without that there is nothing to tell two connections apart on the
 * dashboard.
 *
 * The index lookup is best-effort and separate from validation: the key has
 * already passed its probe by then, so failing the connect over a display name
 * would reject a credential that works.
 */
async function buildPineconePasteConnection(input: PasteConnectionInput): Promise<PasteConnectionBuildResult> {
  const validate = await validatePineconeToken({ token: input.token });
  if (!validate.ok) return validate;
  const summary = await fetchPineconeIndexSummary(input.token);
  return {
    ok: true,
    connection: {
      provider: 'pinecone',
      serviceLogName: 'Pinecone',
      name: buildPineconeInstanceName({
        serviceName: input.serviceName,
        providedInstanceName: input.instanceName,
        indexCount: summary.count,
        firstIndexName: summary.firstName,
      }),
      // No baseUrl: Pinecone is SaaS with one control-plane host. accessRules
      // is deliberately absent rather than seeded empty — absent means
      // unrestricted, and an empty-defaults object here would be a non-empty
      // value that survives every reconnect merge and resets the user's rules.
      providerTokens: { access_token: input.token },
      providerEmail: null,
    },
  };
}

/**
 * Validate a pasted Supabase personal access token and shape the connection.
 *
 * A builder rather than connectPasteToken for the Pinecone reason: the probe
 * (GET /v1/organizations) already returns the organizations the token reaches,
 * so naming the connection after them costs one best-effort read — and people
 * commonly hold tokens for a personal and a work organization.
 */
async function buildSupabasePasteConnection(input: PasteConnectionInput): Promise<PasteConnectionBuildResult> {
  const validate = await validateSupabaseToken({ token: input.token });
  if (!validate.ok) return validate;
  const summary = await fetchSupabaseOrganizationSummary(input.token);
  return {
    ok: true,
    connection: {
      provider: 'supabase',
      serviceLogName: 'Supabase',
      name: buildSupabaseInstanceName({
        serviceName: input.serviceName,
        providedInstanceName: input.instanceName,
        organizationCount: summary.count,
        firstOrganizationName: summary.firstName,
      }),
      // No baseUrl: the Supabase platform is one API host.
      providerTokens: { access_token: input.token },
      providerEmail: null,
    },
  };
}

/**
 * Providers that validate their own credential and build their own connection
 * record. Everything else goes through the simpler connectPasteToken helper,
 * which stores only { access_token }.
 */
const PASTE_CONNECTION_BUILDERS: Record<string, (input: PasteConnectionInput) => Promise<PasteConnectionBuildResult>> = {
  'slack-bot': buildSlackBotPasteConnection,
  outline: buildOutlinePasteConnection,
  redmine: buildRedminePasteConnection,
  browserbase: buildBrowserbasePasteConnection,
  github: buildGitHubPasteConnection,
  pinecone: buildPineconePasteConnection,
  supabase: buildSupabasePasteConnection,
};

/**
 * Prefixes whose REST bodies are documents rather than records, and so get the
 * 5 MB parser instead of the 100 kb global one.
 *
 * Keep in step with the POST handlers in registerRestApiRoutes. These are
 * prefixes, so each covers the collection POST and every by-id POST under it.
 */
const REST_LARGE_BODY_PREFIXES: ReadonlyArray<string> = [
  '/api/v1/gmail/messages/send', // sendEmail — a whole message body, possibly HTML
  '/api/v1/gmail/drafts',     // draftEmail — same body as sendEmail
  '/api/v1/redmine/issues',   // createIssue / updateIssue — description and notes are full issue bodies
  '/api/v1/redmine/projects', // updateWikiPage — `text` replaces an entire wiki page
  '/api/v1/hubspot/notes',    // createNote — free text
  '/api/v1/hubspot/tasks',    // createTask — free text
  '/api/v1/hubspot/calls',    // logCall — can be a whole transcript
  '/api/v1/hubspot/meetings', // logMeeting — can be full minutes
  '/api/v1/hubspot/emails',   // logEmail — an email body, possibly HTML
  '/api/v1/hubspot/engagements', // updateEngagement — can replace any of the bodies above
  '/api/v1/pinecone/indexes', // upsert-records — a bulk record load, up to Pinecone's 2 MB body limit
  // Docs writes carry document-sized payloads: appended text, an import body,
  // a 50-operation batch, a base64 image.
  '/api/v1/docs',
  // Sheets writes are the clearest case for this plane: `values` is a 2D array
  // of rows, and bulk rows are the whole reason the endpoint exists, so the
  // global 100kb would 413 the use case. Covers /write, /append, /batchUpdate,
  // /ranges/clear and POST /api/v1/sheets (createSpreadsheet.initialData).
  '/api/v1/sheets',
  // uploadDriveFile: the file itself, base64. A prefix mount, so it also covers
  // the /files/:id/* writes; none of those needs it, but none is harmed by it.
  '/api/v1/drive/files',
  // createDocument: initialContent can be a whole document body.
  '/api/v1/drive/documents',
  // batchUpdatePresentation: a whole deck's worth of Slides requests is the
  // point of sending it in one batch. Also covers POST /api/v1/slides.
  '/api/v1/slides',
  // An Outline document body is markdown of arbitrary length, and createDocument
  // / updateDocument exist on this plane precisely so a whole page can be
  // pushed in one request. Covers the collection and comment writes too.
  '/api/v1/outline',
  // ClickUp Doc page content (createPage / editPage) and the base64 image
  // branch of the page-image route. The task and list writes under
  // /api/v1/clickup carry markdown_content bodies for the same reason.
  '/api/v1/clickup',
  // GitHub file writes: createOrUpdateFile carries a whole file and pushFiles
  // up to 100 of them — committing generated content without routing it
  // through a model is the reason those two endpoints exist.
  '/api/v1/github/repos',
  // Slack post / reply / edit: a Block Kit message built in a file. Slack caps
  // a message at 50 blocks, but a block's text runs to 3,000 characters, so a
  // full message passes 100kb well before Slack refuses it. GET siblings on the
  // same prefix are unaffected — a parser only reads a body that is present.
  '/api/v1/slack/channels',
  // uploadFile (base64) and canvas markdown (up to 1 MiB).
  '/api/v1/slack/files',
  '/api/v1/slack/canvases',
  // Storage insertRecords: up to 500 records of up to 64 KB each — a bulk load
  // from a script is why the endpoint exists. Covers find's where body too.
  '/api/v1/storage',
];

/**
 * Mount every JSON body parser the REST data plane needs.
 *
 * EVERY app factory that calls registerRestApiRoutes must call this, and must
 * call it FIRST. createMcpOnlyApp did not, and the consequence was not subtle:
 * with no parser mounted at all, `req.body` was `undefined` on every REST POST
 * served from a per-service subdomain, so each handler's
 * `safeParse({ ...req.body, id })` spread undefined into `{}` and answered 400
 * "range: Required / values: Required" for a request whose body was perfectly
 * valid. GET routes worked throughout, which is what made it read as a schema
 * or proxy problem rather than a missing middleware.
 *
 * Ordering, both halves of which are load-bearing:
 *  - The large-body prefixes come first. body-parser sets `req._body` on the
 *    first successful parse and every later json() skips the request — but the
 *    reverse does not hold, so a parser registered next to its handler would
 *    never see a request the 100 kb parser had already rejected with 413.
 *  - This must be mounted AFTER the raw-body routes (the ClickUp and Slack
 *    webhook ingests, the image blob upload), which need the unparsed stream to
 *    verify an HMAC.
 */
function registerRestBodyParsers(app: express.Express): void {
  for (const prefix of REST_LARGE_BODY_PREFIXES) {
    app.use(prefix, express.json({ limit: REST_LARGE_BODY_LIMIT }));
  }
}

/**
 * Body-parser failures on the REST plane answer JSON, not Express's default
 * HTML error page: a curl client told this API speaks JSON cannot tell an
 * oversize body from a proxy fault when it gets HTML back.
 *
 * Must be registered AFTER the parsers and BEFORE the routes — Express walks
 * forward from the throw site looking for an error handler, so one mounted
 * after the routes never sees a parser error and one mounted before the parsers
 * does not either.
 */
function registerRestBodyParseErrorHandler(app: express.Express): void {
  app.use('/api/v1', (err: any, _req: Request, res: Response, next: NextFunction) => {
    if (err && (err.type === 'entity.too.large' || err.status === 413)) {
      res.status(413).json({ error: `Request body too large (max ${REST_LARGE_BODY_LIMIT} on the endpoints that accept a document body, 100kb elsewhere).` });
      return;
    }
    if (err && (err.type === 'entity.parse.failed' || err.status === 400)) {
      res.status(400).json({ error: 'Request body is not valid JSON.' });
      return;
    }
    next(err);
  });
}

function registerSharedRoutes(app: express.Express): void {
  // Serve config to frontend (BASE_URL, auth mode)
  app.get('/api/config', (_req, res) => {
    res.json({
      baseUrl: BASE_URL,
      authMode: process.env.DUAL_AUTH_MODE !== 'false' ? 'dual' : 'jwt',
      googleSigninHidden: hideGoogleSignin(),
    });
  });

  // "Ask a question" form on the public pages (src/website/contactForm.ts).
  // The question is mailed to CONTACT_EMAIL and kept nowhere: no table, and
  // the only log line says that a question went out, never what it said.
  //
  // The landing is hosted on its own domain and posts here cross-origin, so an
  // allowed Origin gets CORS headers on every answer, errors included: without
  // them the browser hides a 202 and the visitor retries a question already sent.
  // No credentials: the form needs no cookies.
  const contactCors = (req: Request, res: Response, next: NextFunction): void => {
    res.vary('Origin');
    const origin = req.headers.origin;
    if (typeof origin === 'string' && contactFormOrigins().has(origin)) {
      res.set('Access-Control-Allow-Origin', origin);
    }
    next();
  };
  app.options('/api/contact', contactCors, (_req: Request, res: Response) => {
    if (res.get('Access-Control-Allow-Origin')) {
      res.set('Access-Control-Allow-Methods', 'POST');
      res.set('Access-Control-Allow-Headers', 'Content-Type');
      res.set('Access-Control-Max-Age', '600');
    }
    res.sendStatus(204);
  });
  app.post('/api/contact', contactCors, express.json({ limit: '16kb' }), async (req: Request, res: Response) => {
    const parsed = parseContactRequest(req.body);
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error });
      return;
    }

    // Its own buckets, so a busy form never eats into anyone's sign-in budget.
    // Per-IP first, and only an allowed request spends the global allowance:
    // otherwise one address could exhaust `contact:global` for everyone.
    const perIp = await consumeLoginAttempt(`contact:ip:${rateLimitClientAddress(req)}`, CONTACT_LIMITS.PER_IP);
    const blocked = perIp.allowed ? await consumeLoginAttempt('contact:global', CONTACT_LIMITS.GLOBAL) : perIp;
    if (!blocked.allowed) {
      res.set('Retry-After', String(blocked.retryAfter));
      res.status(429).json({ error: 'Too many questions from here. Please try again later.' });
      return;
    }

    // A filled-in honeypot gets the same answer as a real question.
    if (parsed.spam) {
      res.status(202).json(CONTACT_ACCEPTED);
      return;
    }

    const to = contactRecipient();
    if (!to) {
      if (process.env.NODE_ENV === 'production') {
        res.status(503).json({ error: "The question form isn't set up yet. Please open an issue on GitHub instead." });
        return;
      }
      console.error(`[contact] CONTACT_EMAIL unset — not sending (dev).\n${contactEmail('nobody', parsed.question).text}`);
      res.status(202).json(CONTACT_ACCEPTED);
      return;
    }

    try {
      await sendMail(contactEmail(to, parsed.question));
    } catch (err: any) {
      const notConfigured = err instanceof MailNotConfiguredError;
      console.error(`[contact] question not sent: ${notConfigured ? 'mail not configured' : 'delivery failed'}`);
      res.status(notConfigured ? 503 : 502).json({
        error: notConfigured
          ? "The question form isn't set up yet. Please open an issue on GitHub instead."
          : "We couldn't send your question. Please try again in a few minutes.",
      });
      return;
    }
    console.error('[contact] question sent');
    res.status(202).json(CONTACT_ACCEPTED);
  });

  // Redirect to landing page on Vercel
  app.get('/', (_req, res) => {
    res.redirect('/dashboard');
  });

  // Login page — offers Google OAuth and email+password side by side.
  // This used to redirect straight to /auth/google, which is no longer a
  // correct default now that an account can exist without a Google identity.
  //
  // A visitor who is already signed in goes on to the dashboard, or to the flow
  // they were parked from. The landing page is on another origin and cannot see
  // this session, so its "Sign in" / "Create account" links reach here
  // regardless, and used to open the sign-up form for someone signed in.
  app.get('/login', async (req, res) => {
    if (await signedInUser(req)) {
      const raw = req.signedCookies?.[POST_LOGIN_REDIRECT_COOKIE];
      if (raw) res.clearCookie(POST_LOGIN_REDIRECT_COOKIE);
      res.redirect(sanitizePostLoginRedirect(raw) || '/dashboard');
      return;
    }
    void sendSigninPage(res, 'login.html');
  });

  // Dashboard - always serve the page (JS handles auth via /api/me).
  // A signed-out visit with ?add=<slug> (a Connect link on /integrations)
  // parks the URL like /connect does, so the sign-in that follows, Google or
  // email, comes back to that connector's setup instead of the bare dashboard.
  app.get('/dashboard', async (req, res) => {
    if (typeof req.query.add === 'string' && req.query.add !== '') {
      const sessionId = req.signedCookies?.session;
      const session = sessionId ? await getSession(sessionId).catch(() => null) : null;
      const parkable = sanitizePostLoginRedirect(req.originalUrl);
      if ((!session || session.expiresAt < Date.now()) && parkable) {
        res.cookie(POST_LOGIN_REDIRECT_COOKIE, parkable, {
          signed: true,
          httpOnly: true,
          secure: process.env.NODE_ENV === 'production',
          sameSite: 'lax',
          maxAge: POST_LOGIN_REDIRECT_MAX_AGE,
        });
      }
    }
    void sendSigninPage(res, 'dashboard.html');
  });

  // Public changelog / release notes
  app.get('/updates', (req, res) => {
    void sendPublicPage(req, res, 'updates.html');
  });
  // The release notes as Atom, cut from the same page.
  app.get('/updates.xml', (_req, res) => {
    void readPublicPage('updates.html', updatesAtom).then((feed) => {
      if (feed === null) {
        res.sendStatus(404);
        return;
      }
      res.set('Cache-Control', 'public, max-age=300');
      res.type('application/atom+xml; charset=utf-8').send(feed);
    }, (err) => {
      console.error('[updates-feed] failed:', err);
      res.sendStatus(500);
    });
  });

  // Public integrations directory
  app.get('/integrations', (req, res) => {
    void sendPublicPage(req, res, 'integrations.html', withIntegrationsItemList);
  });

  // One page per connector, cut from integrations.html (integrationPages.ts).
  app.get('/integrations/:slug', (req, res) => {
    const { slug } = req.params;
    void sendPublicPage(req, res, 'integrations.html', (html) => renderIntegrationPage(html, slug, SAMPLE_PROMPTS));
  });

  // The public pages here are also served on awesome-mcp.xyz, which proxies
  // them (landing/vercel.json) and whose robots.txt carries the sitemap. Their
  // canonical tags name that host, so this copy may be crawled; the sign-in
  // pages carry noindex instead of a Disallow, which would hide that tag.
  app.get('/robots.txt', (_req, res) => {
    res.type('text/plain').send(APP_ROBOTS_TXT);
  });

  // Legal pages for the public beta
  app.get('/privacy', (req, res) => {
    void sendPublicPage(req, res, 'privacy.html');
  });
  app.get('/terms', (req, res) => {
    void sendPublicPage(req, res, 'terms.html');
  });
  app.get('/docs', (req, res) => {
    void sendPublicPage(req, res, 'docs.html');
  });
  app.get('/about', (req, res) => {
    void sendPublicPage(req, res, 'about.html');
  });
  app.get('/contact', (req, res) => {
    void sendPublicPage(req, res, 'contact.html');
  });

  // For agents. The homepage itself lives on awesome-mcp.xyz, whose
  // middleware.js fetches this for a markdown request to /.
  app.get('/index.md', (req, res) => {
    void sendPublicPage(req, res, 'index.html', undefined, { markdown: 'only' });
  });
  app.get('/llms-full.txt', (_req, res) => {
    void llmsFullText().then((text) => {
      res.set('Cache-Control', 'public, max-age=300');
      res.type('text/plain; charset=utf-8').send(text);
    }, (err) => {
      console.error('[llms-full] failed:', err);
      res.sendStatus(500);
    });
  });

  // OpenAPI specs, ahead of the static files: the served copy names this
  // deployment's BASE_URL as its server (openapiSpecs.ts).
  app.get(OPENAPI_SPEC_ROUTE, openapiSpecHandler(publicDir, BASE_URL));

  // Serve static files. The homepage's screenshots and video (/media) and the
  // shared stylesheet and script (/v2) were sent with max-age=0, so every visit
  // fetched them again; their names carry no hash, so the cache stays short
  // where an edit must show soon (/v2) and longer for media, which rarely change.
  app.use(express.static(publicDir, { setHeaders: (res, filePath) => setStaticCacheHeaders(res, filePath) }));

  // Start OAuth flow - only requests basic profile scopes
  // MCP-specific scopes are requested when user connects each MCP
  app.get('/auth/google', async (_req, res) => {
    try {
      const { client_id, client_secret } = await loadClientCredentials();
      const redirectUri = `${BASE_URL}/auth/callback`;
      const oauthClient = new OAuth2Client(client_id, client_secret, redirectUri);

      // Only request basic profile scopes for registration/login.
      // No consent screen needed here — scopes are granted once when
      // the user connects each MCP on the dashboard.
      const authorizeUrl = oauthClient.generateAuthUrl({
        access_type: 'online',
        scope: BASE_SCOPES,
        prompt: 'select_account',
      });

      res.redirect(authorizeUrl);
    } catch (err: any) {
      console.error('Error starting OAuth flow:', err);
      res.status(500).send('Failed to start authentication. Check server configuration.');
    }
  });

  // OAuth callback — handles both direct registration and MCP OAuth flows
  app.get('/auth/callback', async (req, res) => {
    const code = req.query.code as string | undefined;
    const stateParam = req.query.state as string | undefined;

    if (!code) {
      res.status(400).send('Missing authorization code.');
      return;
    }

    try {
      // Determine which Google credentials to use:
      // If this callback is from an MCP OAuth flow, use MCP-specific credentials if available
      let client_id: string;
      let client_secret: string;

      if (stateParam) {
        const oauthState = await getOAuthState(stateParam);
        if (oauthState?.mcpSlug) {
          const mcp = await getMcpCatalog(oauthState.mcpSlug);
          if (mcp?.googleClientId && mcp?.googleClientSecret) {
            client_id = mcp.googleClientId;
            client_secret = mcp.googleClientSecret;
            console.error(`[auth/callback] Using MCP-specific credentials for "${oauthState.mcpSlug}"`);
          } else {
            const globalCreds = await loadClientCredentials();
            client_id = globalCreds.client_id;
            client_secret = globalCreds.client_secret;
          }
          // Don't delete the state yet - we still need it below
        } else {
          const globalCreds = await loadClientCredentials();
          client_id = globalCreds.client_id;
          client_secret = globalCreds.client_secret;
        }
      } else {
        const globalCreds = await loadClientCredentials();
        client_id = globalCreds.client_id;
        client_secret = globalCreds.client_secret;
      }

      const redirectUri = `${BASE_URL}/auth/callback`;
      const oauthClient = new OAuth2Client(client_id, client_secret, redirectUri);

      // Exchange Google auth code for tokens
      const { tokens } = await oauthClient.getToken(code);
      oauthClient.setCredentials(tokens);

      // Fetch user profile
      const oauth2 = google.oauth2({ version: 'v2', auth: oauthClient });
      const { data: profile } = await oauth2.userinfo.get();

      if (!profile.email || !profile.id) {
        res.status(400).send('Could not retrieve Google profile information.');
        return;
      }

      // Create or update user
      await loadUsers();

      // Get existing user to preserve refresh_token if Google didn't send a new one
      const existingUser = await getUserByGoogleId(profile.id);

      // createOrUpdateUser links by email and creates when nothing matches, so
      // the verified-email and sign-up-domain rules must run before it.
      const byEmail = existingUser ? undefined : await getUserByEmail(profile.email);
      const decision = decideGoogleSignIn({
        email: profile.email,
        emailVerified: profile.verified_email,
        byGoogleId: existingUser,
        byEmail,
        // Read only for a brand-new account, so an existing account's sign-in
        // never depends on the settings store being readable. exemptAdmins is
        // safe: decideGoogleSignIn consults this only for a verified address.
        signupAllowed: existingUser || byEmail ? true : await isSignupAllowed(profile.email, { exemptAdmins: true }),
      });
      if (!decision.allowed) {
        console.error(`[auth/callback] Google sign-in refused: ${decision.reason}`);
        // Plain text: the message carries the address Google returned.
        res.status(403).type('text/plain').send(decision.message);
        return;
      }

      const user = await createOrUpdateUser(
        {
          email: profile.email,
          googleId: profile.id,
          name: profile.name || profile.email,
        },
        {
          access_token: tokens.access_token!,
          // Preserve existing refresh_token if Google didn't send a new one
          refresh_token: tokens.refresh_token || existingUser?.tokens?.refresh_token || '',
          scope: tokens.scope!,
          token_type: tokens.token_type!,
          expiry_date: tokens.expiry_date!,
        }
      );

      // Clear cached session so new tokens take effect immediately
      clearSessionCache(user.apiKey);

      console.error(`User registered/updated: ${user.email} (API key: ${user.apiKey.substring(0, 8)}...)`);

      // Check if this is an MCP OAuth flow
      if (stateParam) {
        const oauthState = await getOAuthState(stateParam);
        if (oauthState) {
          await deleteOAuthState(stateParam);

          // Generate single-use authorization code
          const authCode = crypto.randomBytes(32).toString('hex');
          await storeAuthCode(authCode, {
            userId: user.id!,
            clientId: oauthState.clientId,
            codeChallenge: oauthState.codeChallenge,
            codeChallengeMethod: oauthState.codeChallengeMethod,
            redirectUri: oauthState.redirectUri,
            expiresAt: Date.now() + 600_000,
            scope: oauthState.requestedScope || 'mcp',
          });

          // Redirect back to Claude.ai with the authorization code
          const callbackUrl = new URL(oauthState.redirectUri);
          callbackUrl.searchParams.set('code', authCode);
          callbackUrl.searchParams.set('state', oauthState.state);

          console.error(`MCP OAuth: redirecting to ${callbackUrl.origin} for client ${oauthState.clientId}`);
          res.redirect(callbackUrl.toString());
          return;
        }
      }

      // Direct registration flow — create session and redirect to dashboard.
      // googleId rides along so a session minted here still resolves if the
      // user row is ever looked up the old way.
      const sessionId = await createSession({ userId: user.id, googleId: profile.id });
      res.cookie('session', sessionId, {
        signed: true,
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'lax',
        maxAge: SESSION_MAX_AGE,
      });

      // Resume whatever the user was trying to do before we bounced them to
      // log in. Sanitized rather than trusted: this lands in res.redirect(),
      // and a signed cookie only proves we wrote it, not that it is still a
      // path worth sending a freshly-authenticated user to.
      const parked = sanitizePostLoginRedirect(req.signedCookies?.[POST_LOGIN_REDIRECT_COOKIE]);
      if (req.signedCookies?.[POST_LOGIN_REDIRECT_COOKIE]) {
        res.clearCookie(POST_LOGIN_REDIRECT_COOKIE);
      }
      res.redirect(parked || '/dashboard');
    } catch (err: any) {
      console.error('OAuth callback error:', err);
      res.status(500).send('Authentication failed. Please try again.');
    }
  });

  // === Email + password authentication ===

  const AUTH_COOKIE_OPTIONS = {
    signed: true as const,
    httpOnly: true as const,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax' as const,
    maxAge: SESSION_MAX_AGE,
  };

  /**
   * Finish a successful sign-in: mint the session cookie and hand back the
   * post-login destination the user was parked at, if any.
   */
  async function completeSignIn(req: Request, res: Response, user: UserRecord): Promise<string> {
    const sessionId = await createSession({ userId: user.id, googleId: user.googleId ?? undefined });
    res.cookie('session', sessionId, AUTH_COOKIE_OPTIONS);

    const parked = sanitizePostLoginRedirect(req.signedCookies?.[POST_LOGIN_REDIRECT_COOKIE]);
    if (req.signedCookies?.[POST_LOGIN_REDIRECT_COOKIE]) {
      res.clearCookie(POST_LOGIN_REDIRECT_COOKIE);
    }
    return parked || '/dashboard';
  }

  /**
   * Identical answer whether or not the address is already taken.
   *
   * Registration used to reply 409 on a duplicate, which made it an
   * account-existence oracle for anyone willing to ask. Now the address owner
   * still learns what happened — by mail — while the caller cannot tell the
   * two cases apart.
   */
  const REGISTRATION_ACCEPTED = {
    message: "If that address can be registered, we've sent a link to it. " +
      'Click the link in the email to finish creating your account.',
  };

  app.post('/api/auth/register', express.json(), async (req: Request, res: Response) => {
    try {
      const email = normalizeEmail(String(req.body?.email ?? ''));
      const password = String(req.body?.password ?? '');

      if (!isValidEmail(email)) {
        res.status(400).json({ error: 'Enter a valid email address.' });
        return;
      }
      const policyError = validatePassword(password);
      if (policyError) {
        res.status(400).json({ error: policyError });
        return;
      }
      // Counted first, so refused addresses spend the IP, email and global
      // budgets like any other attempt.
      const gate = await guardAttempt(req, email);
      if (!gate.allowed) {
        res.set('Retry-After', String(gate.retryAfter));
        res.status(429).json({ error: 'Too many attempts. Try again later.' });
        return;
      }

      // Decided by the domain alone, before any account lookup, so the answer
      // says nothing about whether the address already has an account.
      if (!(await isSignupAllowed(email))) {
        res.status(403).json({ error: SIGNUP_NOT_ALLOWED_MESSAGE, code: 'signup_domain_not_allowed' });
        return;
      }

      // Refuse before doing anything else if we could not deliver the link.
      // Reporting "check your email" for a mail that was never sent strands
      // the user waiting for something that is not coming.
      if (!isMailConfigured() && process.env.NODE_ENV === 'production') {
        throw new MailNotConfiguredError();
      }

      await loadUsers();
      const existing = await getUserByEmail(email);

      // Hash on both paths. It is the dominant cost of this request (~190ms),
      // so skipping it for a known address would let response time answer the
      // question the identical body refuses to.
      const passwordHash = await hashPassword(password);

      // Both branches log the same line, with no address in it. A log that
      // says which branch ran — or which address asked — re-opens by another
      // route exactly the question the identical response refuses to answer.
      if (existing) {
        await sendMail(alreadyRegisteredEmail(email, `${BASE_URL}/login`));
        console.error('[register] sign-up request processed');
        res.status(202).json(REGISTRATION_ACCEPTED);
        return;
      }

      // No account yet — only a pending sign-up. `users` stays untouched until
      // the link is clicked, so an unverified address can never hold an
      // account, and an unreachable one leaves nothing behind to clean up.
      const token = await createPendingRegistration(email, passwordHash);
      const verifyUrl = `${BASE_URL}/auth/verify?token=${encodeURIComponent(token)}`;
      try {
        await sendMail(
          verificationEmail(email, verifyUrl, PENDING_REGISTRATION.TTL_SECONDS / 3600),
        );
      } catch (sendErr) {
        // The token only ever existed inside this request, so an undelivered
        // record is unreachable by anyone and would just sit until its TTL.
        await deletePendingRegistration(token).catch(() => {});
        throw sendErr;
      }

      console.error('[register] sign-up request processed');
      res.status(202).json(REGISTRATION_ACCEPTED);
    } catch (err: any) {
      if (err instanceof MailNotConfiguredError) {
        console.error('Registration blocked: RESEND_API_KEY is not set');
        res.status(503).json({
          error: 'Email delivery is not configured, so sign-up is unavailable. Please try again later.',
        });
        return;
      }
      console.error('Registration error:', err);
      res.status(500).json({ error: 'Registration failed. Please try again.' });
    }
  });

  /**
   * Show the confirmation page for a verification link. Deliberately inert.
   *
   * This used to redeem the token and create the account in one GET, which
   * meant a mail scanner following the link did the sign-up on the
   * recipient's behalf and burned their link — they would then click it and
   * be told it was invalid. Nothing here touches the store; redemption
   * happens on the POST below, which a prefetch will not make.
   */
  app.get('/auth/verify', (req: Request, res: Response) => {
    // The token is in the query string, so it would otherwise ride along in
    // the Referer of anything this page loads.
    res.set('Referrer-Policy', 'no-referrer');

    const token = typeof req.query.token === 'string' ? req.query.token : '';
    if (!token) {
      res.redirect('/login?verify=invalid');
      return;
    }
    void sendPublicPage(req, res, 'verify.html');
  });

  /**
   * Redeem a verification link. This is where the account is created.
   *
   * A POST, so that only a deliberate submission — never a link prefetch —
   * can bring an account into existence.
   */
  app.post(
    '/auth/verify',
    express.urlencoded({ extended: false }),
    async (req: Request, res: Response) => {
      res.set('Referrer-Policy', 'no-referrer');

      const failure = (reason: string) =>
        res.redirect(`/login?verify=${encodeURIComponent(reason)}`);

      const token = typeof req.body?.token === 'string' ? req.body.token : '';
      const pending = await consumePendingRegistration(token);
      if (!pending) {
        // Unknown, already used, and expired are deliberately one answer:
        // distinguishing them tells a probe which tokens once existed.
        failure('invalid');
        return;
      }

      try {
        // Checked again here: the list may have changed while the link waited.
        // A refusal keeps the record consumed: the link can never succeed now.
        // Inside the try, so a failed settings read restores the record below.
        if (!(await isSignupAllowed(pending.email))) {
          failure('domain');
          return;
        }

        await loadUsers();
        const user = await createPasswordUser({
          email: pending.email,
          name: pending.email,
          passwordHash: pending.passwordHash,
        });

        console.error(`User registered via password: ${user.email}`);
        await Promise.all(
          attemptKeys(req, pending.email).map(({ key }) => resetLoginAttempts(key)),
        );

        const redirectTo = await completeSignIn(req, res, user);
        res.redirect(redirectTo);
      } catch (err: any) {
        // The address gained an account between sending the link and
        // redeeming it — a second verified sign-up, or a Google sign-in that
        // claimed it. The link cannot mint a duplicate, and we must not sign
        // anyone in on the strength of a password this request never proved.
        // The record stays consumed: there is an account now, so the link has
        // no further use.
        if (err instanceof DuplicateEmailError) {
          failure('exists');
          return;
        }

        // Anything else — the database being unreachable, say — is not the
        // link's fault, and no account was created. Put the record back so a
        // valid link is not spent on our outage.
        await restorePendingRegistration(token, pending).catch(() => {});
        console.error('Verification error:', err);
        failure('failed');
      }
    },
  );

  app.post('/api/auth/login', express.json(), async (req: Request, res: Response) => {
    try {
      const email = normalizeEmail(String(req.body?.email ?? ''));
      const password = String(req.body?.password ?? '');

      if (!email || !password) {
        res.status(400).json({ error: 'Email and password are required.' });
        return;
      }

      const gate = await guardAttempt(req, email);
      if (!gate.allowed) {
        res.set('Retry-After', String(gate.retryAfter));
        res.status(429).json({ error: 'Too many attempts. Try again later.' });
        return;
      }

      await loadUsers();
      const storedHash = await getPasswordHashByEmail(email);

      // Run the compare unconditionally — including when there is no account
      // and when the account is Google-only (hash null). verifyPassword burns
      // the same bcrypt cost either way, so response time does not reveal
      // which emails are registered. See auth/password.ts.
      const passwordOk = await verifyPassword(password, storedHash);
      const user = passwordOk ? await getUserByEmail(email) : undefined;

      if (!passwordOk || !user?.id) {
        res.status(401).json({ error: 'Incorrect email or password.' });
        return;
      }

      await Promise.all(attemptKeys(req, email).map(({ key }) => resetLoginAttempts(key)));
      clearSessionCache(user.apiKey);

      console.error(`User signed in via password: ${user.email}`);
      const redirectTo = await completeSignIn(req, res, user);
      res.json({ email: user.email, name: user.name, redirectTo });
    } catch (err: any) {
      console.error('Login error:', err);
      res.status(500).json({ error: 'Sign-in failed. Please try again.' });
    }
  });

  // Authentication middleware for protected routes
  async function requireAuth(
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    const sessionId = req.signedCookies?.session;
    console.error(`[requireAuth] path=${req.path}, sessionId=${sessionId ? sessionId.substring(0, 8) + '...' : 'none'}`);
    if (!sessionId) {
      console.error(`[requireAuth] No session cookie`);
      res.status(401).json({ error: 'Not authenticated' });
      return;
    }
    const session = await getSession(sessionId);
    console.error(`[requireAuth] session found=${!!session}, userId=${session?.userId ?? 'none'}, googleId=${session?.googleId || 'none'}`);
    if (!session || session.expiresAt < Date.now()) {
      console.error(`[requireAuth] Session expired or not found`);
      res.clearCookie('session');
      res.status(401).json({ error: 'Session expired' });
      return;
    }
    req.session = session;
    next();
  }

  // === ClickUp task-event webhook ingestion (public, HMAC-verified) ===
  // Mounted here (before the global express.json()) so we can consume the raw
  // body. See registerClickUpWebhookIngest for the full design note.
  registerClickUpWebhookIngest(app);

  // === Slack Events API ingestion (public, signature-verified) ===
  // Same raw-body ordering requirement as the ClickUp route above.
  registerSlackEventsIngest(app);

  // Public serve route for re-hosted ClickUp Doc images (unauthenticated).
  registerClickUpDocImageRoutes(app);

  // Content-addressed image blob host (upload + immutable serve). Registered
  // before the global express.json() so the raw-binary upload body is consumed
  // by its own express.raw() rather than a JSON parser.
  registerImageBlobRoutes(app);

  // Large-body REST write endpoints plus the global JSON parser. Extracted so
  // createMcpOnlyApp mounts the same thing — see registerRestBodyParsers.
  registerRestBodyParsers(app);

  // JSON body parser for everything else on this app (the dashboard and the
  // marketing pages). Scoped globally here, unlike in createMcpOnlyApp, because
  // this factory serves those routes too.
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));

  registerRestBodyParseErrorHandler(app);

  // === Per-MCP OAuth Connection ===

  // GET /connect/:mcpSlug - Start OAuth for specific MCP (legacy single-instance)
  // GET /connect/:mcpSlug/new?name=... - Start OAuth for new instance
  /**
   * Revoke a GitHub connector's authorization before its Reconnect, so GitHub
   * shows the consent screen (and its organization panel) again. Only for the
   * caller's own connector; best-effort, because the reconnect itself replaces
   * the token either way.
   */
  async function revokeGitHubBeforeReconnect(instanceId: string, userId: number): Promise<void> {
    try {
      const existing = await getMcpConnectionByInstanceId(instanceId);
      if (!existing || existing.userId !== userId || existing.provider !== 'github') return;
      const { revokeGitHubConnection } = await import('../github/revoke.js');
      const result = await revokeGitHubConnection(existing, await getUserConnectedMcps(userId));
      console.error(`[github-revoke] reconnect ${instanceId}: ${result.outcome}`);
    } catch (err: any) {
      console.error(`[github-revoke] reconnect ${instanceId} failed: ${err?.message ?? err}`);
    }
  }

  app.get('/connect/:mcpSlug', async (req: AuthenticatedRequest, res) => {
    const mcpSlug = req.params.mcpSlug as string;
    if (await isMcpDisabled(mcpSlug)) {
      res.status(403).type('text/plain').send(mcpDisabledBody(mcpSlug).message);
      return;
    }
    const instanceName = req.query.name as string | undefined;
    const sessionId = req.signedCookies?.session;

    // Park the whole intent — path AND query — then send the user to log in.
    //
    // This used to hand-rebuild the return URL from `mcpSlug` + `name`, which
    // silently dropped `?reconnect=<instanceId>`: the one parameter that tells
    // the callback to refresh an existing instance instead of treating the
    // consent as a brand-new connection. A user whose session had lapsed
    // therefore came back from Google without it, fell into the callback's
    // "already connected" branch, and watched their stale token survive
    // untouched — the intermittent half of "reconnect sometimes doesn't work",
    // and provider-agnostic, so Gmail was affected exactly like the rest.
    //
    // It also pointed at `/?redirect=…`, and `/` unconditionally redirects to
    // /dashboard without ever reading that parameter, so the return-to-intent
    // was dead on arrival regardless. A signed, short-lived cookie consumed by
    // /auth/callback replaces it; going straight to /auth/google also drops a
    // pointless hop.
    const parkIntentAndLogin = () => {
      res.cookie(POST_LOGIN_REDIRECT_COOKIE, req.originalUrl, {
        signed: true,
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'lax',
        maxAge: POST_LOGIN_REDIRECT_MAX_AGE,
      });
      // /login, not /auth/google: with two sign-in methods, hard-redirecting
      // to Google would deny the page to every email+password account.
      res.redirect('/login');
    };

    if (!sessionId) {
      parkIntentAndLogin();
      return;
    }
    const session = await getSession(sessionId);
    if (!session || session.expiresAt < Date.now()) {
      res.clearCookie('session');
      parkIntentAndLogin();
      return;
    }

    const connectingUser = await resolveSessionUser(session);
    if (!connectingUser?.id) {
      res.clearCookie('session');
      parkIntentAndLogin();
      return;
    }

    try {
      const mcp = await getMcpCatalog(mcpSlug);
      if (!mcp) {
        res.status(404).send('MCP not found');
        return;
      }

      // The Admin MCP has no credential and no provider consent: connecting
      // just creates the row that carries its URL (src/admin-mcp/connect.ts).
      if (mcpSlug === 'admin') {
        const result = await connectAdminMcp({ id: connectingUser.id, email: connectingUser.email });
        if (result.outcome === 'forbidden') {
          res.status(403).send('The Admin MCP is for administrators only.');
        } else if (result.outcome === 'exists') {
          res.redirect('/dashboard?already_exists=' + encodeURIComponent(result.instanceName));
        } else {
          console.error(`User ${connectingUser.id} connected Admin MCP: ${result.instanceId}`);
          // The dashboard banner prints this value, so it is the name, not the id.
          res.redirect('/dashboard?connected=' + encodeURIComponent(result.instanceName));
        }
        return;
      }

      // Same for the Storage MCP (its data lives in our own database) and the
      // Sandbox MCP (it runs on our own runner): there is nothing to consent to.
      const perUserConnect = mcpSlug === 'storage' || mcpSlug === 'sandbox' ? PER_USER_CONNECTS[mcpSlug] : null;
      if (perUserConnect) {
        if (!isAdminEmail(connectingUser.email)) {
          res.status(403).send(`The ${perUserConnect.label} is for administrators only.`);
          return;
        }
        const result = await perUserConnect.connect({ id: connectingUser.id });
        if (result.outcome === 'unavailable') {
          res.status(503).send(perUserConnect.unavailable);
        } else if (result.outcome === 'exists') {
          res.redirect('/dashboard?already_exists=' + encodeURIComponent(result.instanceName));
        } else {
          console.error(`User ${connectingUser.id} connected ${perUserConnect.label}: ${result.instanceId}`);
          res.redirect('/dashboard?connected=' + encodeURIComponent(result.instanceName));
        }
        return;
      }

      // Use MCP's Google credentials if available, otherwise use global credentials
      const { client_id, client_secret } = mcp.googleClientId && mcp.googleClientSecret
        ? { client_id: mcp.googleClientId, client_secret: mcp.googleClientSecret }
        : await loadClientCredentials();

      console.error(`[MCP Connect] Starting OAuth for MCP: ${mcpSlug}${instanceName ? ` (instance: ${instanceName})` : ''}`);
      console.error(`[MCP Connect] Provider: ${mcp.provider || 'google'}`);
      console.error(`[MCP Connect] Using MCP-specific credentials: ${!!(mcp.googleClientId)}`);
      console.error(`[MCP Connect] Client ID prefix: ${client_id?.substring(0, 20)}...`);

      const redirectUri = `${BASE_URL}/connect/${mcpSlug}/callback`;

      // Generate state to verify callback
      const state = crypto.randomBytes(32).toString('hex');

      // Store state with session info (now includes instanceName for new instances)
      // reconnectInstanceId: if provided, callback will update existing instance tokens
      const reconnectInstanceId = req.query.reconnect as string | undefined;
      const redis = await import('../db.js').then(m => m.isDatabaseAvailable() ? m.getRedis() : null);
      const stateData = JSON.stringify({
        sessionId,
        mcpSlug,
        // userId is what the callback resolves on. googleId used to be the
        // only identity here, which meant an email+password user could start
        // a connect flow and get "User not found" on the way back — after
        // consenting at the provider.
        userId: connectingUser.id,
        googleId: session.googleId,
        instanceName: instanceName || null, // null means legacy single-instance mode
        reconnectInstanceId: reconnectInstanceId || null,
        provider: mcp.provider || 'google',
      });

      if (redis) {
        await redis.set(`mcp_connect_state:${state}`, stateData, 'EX', 600);
      } else {
        // Fallback to memory (not recommended for production)
        (global as any).__mcpConnectStates = (global as any).__mcpConnectStates || new Map();
        (global as any).__mcpConnectStates.set(state, stateData);
        // unref: a timer that only tidies this map must not keep the process
        // alive (a test run that hit /connect otherwise hung for 10 minutes).
        setTimeout(() => (global as any).__mcpConnectStates?.delete(state), 600_000).unref();
      }

      // A GitHub Reconnect first forgets the app on GitHub's side, or GitHub
      // re-approves the app it remembers and skips the consent screen — the
      // one place a user can change which organizations it may access.
      if (mcp.provider === 'github' && reconnectInstanceId) {
        await revokeGitHubBeforeReconnect(reconnectInstanceId, connectingUser.id);
      }

      // Branch on provider for authorization URL
      if (mcp.provider && mcp.provider !== 'google') {
        // Non-Google OAuth (e.g. ClickUp, Slack): simple redirect with client_id
        if (!mcp.oauthAuthorizationUrl) {
          // Direct-token providers (e.g. Slack Bot) don't use OAuth — connect via dashboard token input
          res.status(400).send(`${mcpSlug} uses direct token authentication. Please connect via the dashboard.`);
          return;
        }
        if (mcp.provider === 'slack') {
          // Slack V2 OAuth: user tokens require user_scope instead of scope
          const userScopes = (mcp.oauthScopes || []).join(',');
          const authorizeUrl = `${mcp.oauthAuthorizationUrl}?client_id=${encodeURIComponent(client_id)}&user_scope=${encodeURIComponent(userScopes)}&redirect_uri=${encodeURIComponent(redirectUri)}&state=${encodeURIComponent(state)}`;
          res.redirect(authorizeUrl);
        } else {
          // Generic OAuth 2.0 authorization_code providers (e.g. Outline, ClickUp).
          // response_type=code is REQUIRED by spec-compliant servers — Outline's
          // OAuth server (@node-oauth/oauth2-server) rejects the request without
          // it; ClickUp defaults to code and tolerates the explicit value. scope
          // is only appended when the catalog declares scopes (ClickUp uses
          // app-level scopes → none, so it is omitted for ClickUp).
          let authorizeUrl = `${mcp.oauthAuthorizationUrl}?client_id=${encodeURIComponent(client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&state=${encodeURIComponent(state)}`;
          const scopeList = (mcp.oauthScopes || []).join(' ');
          if (scopeList) {
            authorizeUrl += `&scope=${encodeURIComponent(scopeList)}`;
          }
          res.redirect(authorizeUrl);
        }
      } else {
        // Google OAuth (default)
        const oauthClient = new OAuth2Client(client_id, client_secret, redirectUri);

        // Use MCP's OAuth scopes
        const scopes = mcp.oauthScopes.length > 0 ? mcp.oauthScopes : [
          'https://www.googleapis.com/auth/userinfo.email',
          'https://www.googleapis.com/auth/userinfo.profile',
          ...mcp.scopes,
        ];

        const authorizeUrl = oauthClient.generateAuthUrl({
          access_type: 'offline',
          scope: scopes,
          prompt: 'consent select_account',
          state,
        });

        res.redirect(authorizeUrl);
      }
    } catch (err: any) {
      console.error('MCP connect error:', err);
      res.status(500).send('Failed to start connection. Please try again.');
    }
  });

  // GET /connect/:mcpSlug/callback - OAuth callback for specific MCP
  app.get('/connect/:mcpSlug/callback', async (req: AuthenticatedRequest, res) => {
    const code = req.query.code as string | undefined;
    const state = req.query.state as string | undefined;
    const mcpSlug = req.params.mcpSlug as string;

    if (!code || !state) {
      res.status(400).send('Missing authorization code or state.');
      return;
    }
    // Turned off while the user was at the provider's consent screen.
    if (await isMcpDisabled(mcpSlug)) {
      res.status(403).type('text/plain').send(mcpDisabledBody(mcpSlug).message);
      return;
    }

    try {
      // Verify state
      let stateData: any;
      const redis = await import('../db.js').then(m => m.isDatabaseAvailable() ? m.getRedis() : null);

      if (redis) {
        const stateJson = await redis.get(`mcp_connect_state:${state}`);
        if (!stateJson) {
          res.status(400).send('Invalid or expired state. Please try again.');
          return;
        }
        stateData = JSON.parse(stateJson);
        await redis.del(`mcp_connect_state:${state}`);
      } else {
        const stateJson = (global as any).__mcpConnectStates?.get(state);
        if (!stateJson) {
          res.status(400).send('Invalid or expired state. Please try again.');
          return;
        }
        stateData = JSON.parse(stateJson);
        (global as any).__mcpConnectStates?.delete(state);
      }

      if (stateData.mcpSlug !== mcpSlug) {
        res.status(400).send('MCP slug mismatch.');
        return;
      }

      const mcp = await getMcpCatalog(mcpSlug);
      if (!mcp) {
        res.status(404).send('MCP not found');
        return;
      }

      // Use MCP's credentials if available
      const { client_id, client_secret } = mcp.googleClientId && mcp.googleClientSecret
        ? { client_id: mcp.googleClientId, client_secret: mcp.googleClientSecret }
        : await loadClientCredentials();

      const redirectUri = `${BASE_URL}/connect/${mcpSlug}/callback`;

      // Get user from the state we stored when the flow started. Prefer
      // userId; fall back to googleId for flows started before that field
      // existed and still inside their 10-minute state TTL.
      const user = await resolveSessionUser({
        userId: stateData.userId,
        googleId: stateData.googleId,
        createdAt: 0,
        expiresAt: Number.MAX_SAFE_INTEGER,
      });
      if (!user?.id) {
        res.status(401).send('User not found. Please log in again.');
        return;
      }

      let connection;
      const provider = stateData.provider || mcp.provider || 'google';

      /**
       * Apply a re-consent to the instance the user clicked Reconnect on.
       *
       * Every non-Google branch below used to skip straight to its
       * "already connected?" check, which matches on the regenerated instance
       * name — and that name is derived from the workspace/portal, so on a
       * reconnect it ALWAYS matches. The result was a guaranteed no-op:
       * the user re-consented, got redirected to `already_exists`, and the
       * stale token was never replaced. That is the "it says ClickUp (S&F) is
       * already connected when I try to reconnect" dead end. Only the Slack and
       * Google branches ever handled it.
       *
       * Returns null when it has already answered the request.
       */
      const applyProviderReconnect = async <T extends Parameters<typeof updateMcpInstanceProviderTokens>[1]>(
        freshTokens: T,
        label: string,
      ): Promise<any | null> => {
        const existing = await getMcpConnectionByInstanceId(stateData.reconnectInstanceId);
        if (!existing || existing.userId !== user.id || existing.mcpSlug !== mcpSlug) {
          res.status(404).send('Instance not found or access denied.');
          return null;
        }
        // The store applies the same carry inside the UPDATE, against the row
        // as it is then, so a setting saved while this reconnect ran survives.
        // `merged` is only this function's answer.
        const merged = mergeProviderReconnectTokens(freshTokens, existing.providerTokens as any);
        await updateMcpInstanceProviderTokens(existing.instanceId, freshTokens, {
          keepIfAbsent: PRESERVED_ON_RECONNECT,
          reconnected: true,
        });
        // Credentials changed, so any cached health verdict is stale — drop it
        // or the Reconnect button lingers for the rest of the TTL and reads as
        // "reconnecting did nothing".
        await clearConnectionHealthCache(existing.instanceId);
        console.error(`User ${user.id} reconnected ${label} MCP: ${existing.instanceId}`);
        return { ...existing, providerTokens: merged };
      };

      if (provider === 'slack') {
        // Slack V2 OAuth: exchange code for user access_token
        const tokenUrl = mcp.oauthTokenUrl || 'https://slack.com/api/oauth.v2.access';
        const tokenController = new AbortController();
        const tokenTimeout = setTimeout(() => tokenController.abort(), 15_000);
        let tokenResponse: globalThis.Response;
        try {
          tokenResponse = await fetch(tokenUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              client_id: client_id,
              client_secret: client_secret,
              code,
              redirect_uri: redirectUri,
            }),
            signal: tokenController.signal,
          });
        } catch (err) {
          clearTimeout(tokenTimeout);
          console.error('[MCP Connect] Slack token exchange failed:', err);
          res.status(500).send('Slack token exchange failed. Please try again.');
          return;
        } finally {
          clearTimeout(tokenTimeout);
        }

        const tokenData = await tokenResponse.json() as {
          ok: boolean; error?: string;
          authed_user?: { id: string; access_token: string; scope: string };
          team?: { id: string; name: string };
        };
        if (!tokenData.ok || !tokenData.authed_user?.access_token) {
          console.error('[MCP Connect] Slack token response error:', tokenData.error || 'no access_token');
          res.status(500).send(`Slack OAuth failed: ${tokenData.error || 'no access token'}. Please try again.`);
          return;
        }

        const slackUserToken = tokenData.authed_user.access_token;
        const providerTokens = {
          access_token: slackUserToken,
          // The scopes this grant was actually minted with. Kept so the
          // dashboard can flag a connection that predates a catalog scope
          // addition even when Slack is unreachable — the live x-oauth-scopes
          // header off the health probe is preferred, this is the fallback.
          // Overwritten on every reconnect, because that mints a new grant.
          scope: String(tokenData.authed_user.scope || ''),
          accessRules: {
            allowedOrgs: [tokenData.team?.id].filter(Boolean) as string[],
            blacklistUsers: [] as string[],
            whitelistChannels: [] as string[],
            blacklistChannels: [] as string[],
            allowPublicOnly: false,
          },
        };
        const providerEmail = null;
        const emptyGoogleTokens = { access_token: '', refresh_token: '', scope: '', token_type: '', expiry_date: 0 };
        // Auto-generate instance name: Service Name (team name)
        const serviceName = mcp.name.replace(' MCP', '').trim();
        const teamLabel = tokenData.team?.name || 'workspace';
        const instanceName = stateData.instanceName || `${serviceName} (${teamLabel})`;

        // Check if this is a reconnect (update existing instance tokens)
        if (stateData.reconnectInstanceId) {
          const existing = await getMcpConnectionByInstanceId(stateData.reconnectInstanceId);
          if (!existing || existing.userId !== user.id || existing.mcpSlug !== mcpSlug) {
            res.status(404).send('Instance not found or access denied.');
            return;
          }
          // Preserve existing accessRules on reconnect — only update the token
          const existingRules = (existing.providerTokens as any)?.accessRules;
          if (existingRules) {
            providerTokens.accessRules = existingRules;
          }
          await updateMcpInstanceProviderTokens(existing.instanceId, providerTokens, { reconnected: true });
          // Credentials changed, so any cached health verdict is stale — drop it
          // or the Reconnect button lingers for the rest of the TTL and reads as
          // "reconnecting did nothing".
          await clearConnectionHealthCache(existing.instanceId);
          connection = existing;
          console.error(`User ${user.id} reconnected Slack User MCP: ${connection.instanceId}`);
        } else {
          // Check if user already has this Slack MCP for the same team — reconnect instead
          const slackConnections = await getUserConnectedMcps(user.id);
          const existingSlack = slackConnections.find(c => c.mcpSlug === mcpSlug && c.instanceName === instanceName);

          if (existingSlack) {
            console.error(`User ${user.id} already has ${mcpSlug} for ${instanceName}: ${existingSlack.instanceId}`);
            res.redirect(`/dashboard?already_exists=` + encodeURIComponent(existingSlack.instanceName));
            return;
          } else {
            connection = await createMcpInstance(
              user.id, mcpSlug, instanceName, emptyGoogleTokens, null,
              'slack', providerTokens, providerEmail
            );
            console.error(`User ${user.id} connected Slack User MCP: ${connection.instanceId}`);
          }
        }

        // Redirect to dashboard — channelSetup only for new connections
        const slackSuccessParam = stateData.reconnectInstanceId ? 'reconnected' : 'channelSetup';
        res.redirect(`/dashboard?${slackSuccessParam}=${encodeURIComponent(connection.instanceId)}`);
        return;

      } else if (provider === 'clickup') {
        // ClickUp OAuth: exchange code for access_token
        const tokenUrl = mcp.oauthTokenUrl || 'https://api.clickup.com/api/v2/oauth/token';
        const tokenController = new AbortController();
        const tokenTimeout = setTimeout(() => tokenController.abort(), 15_000);
        let tokenResponse: globalThis.Response;
        try {
          tokenResponse = await fetch(tokenUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ client_id, client_secret, code }),
            signal: tokenController.signal,
          });
        } catch (fetchErr: any) {
          clearTimeout(tokenTimeout);
          const msg = fetchErr.name === 'AbortError' ? 'ClickUp token exchange timed out.' : `ClickUp token exchange failed: ${fetchErr.message}`;
          console.error(`[MCP Connect] ${msg}`);
          res.status(502).send(`${msg} Please try again.`);
          return;
        } finally {
          clearTimeout(tokenTimeout);
        }

        if (!tokenResponse.ok) {
          const errText = await tokenResponse.text();
          console.error(`[MCP Connect] ClickUp token exchange failed: ${errText}`);
          res.status(500).send('ClickUp token exchange failed. Please try again.');
          return;
        }

        const tokenData = await tokenResponse.json() as { access_token?: string };
        const clickUpAccessToken = tokenData.access_token;
        if (!clickUpAccessToken) {
          console.error('[MCP Connect] ClickUp token response missing access_token:', tokenData);
          res.status(500).send('ClickUp returned no access token. Please try again.');
          return;
        }

        // Fetch ClickUp user info for email
        let providerEmail: string | null = null;
        try {
          const userController = new AbortController();
          const userTimeout = setTimeout(() => userController.abort(), 10_000);
          const userResponse = await fetch('https://api.clickup.com/api/v2/user', {
            headers: { 'Authorization': `Bearer ${clickUpAccessToken}` },
            signal: userController.signal,
          });
          clearTimeout(userTimeout);
          if (userResponse.ok) {
            const userData = await userResponse.json() as { user?: { email?: string; username?: string } };
            providerEmail = userData.user?.email || null;
            console.error(`[MCP Connect] ClickUp user email: ${providerEmail}`);
          }
        } catch (emailErr) {
          console.error('[MCP Connect] Could not fetch ClickUp user info:', emailErr);
        }

        // Fetch ClickUp workspace names for instance naming
        let clickUpWorkspaceNames: string[] = [];
        try {
          const teamController = new AbortController();
          const teamTimeout = setTimeout(() => teamController.abort(), 10_000);
          const teamResponse = await fetch('https://api.clickup.com/api/v2/team', {
            headers: { 'Authorization': `Bearer ${clickUpAccessToken}` },
            signal: teamController.signal,
          });
          clearTimeout(teamTimeout);
          if (teamResponse.ok) {
            const teamData = await teamResponse.json() as { teams?: Array<{ name: string }> };
            clickUpWorkspaceNames = (teamData.teams || []).map(t => t.name);
            console.error(`[MCP Connect] ClickUp workspaces: ${clickUpWorkspaceNames.join(', ')}`);
          }
        } catch (teamErr) {
          console.error('[MCP Connect] Could not fetch ClickUp teams:', teamErr);
        }

        const providerTokens = { access_token: clickUpAccessToken };
        // Use empty GoogleTokens placeholder (ClickUp doesn't use them)
        const emptyGoogleTokens = { access_token: '', refresh_token: '', scope: '', token_type: '', expiry_date: 0 };

        // Auto-generate instance name: Service Name (workspace or email)
        const clickUpServiceName = mcp.name.replace(' MCP', '').trim();
        let clickUpInstanceName: string;
        if (stateData.instanceName) {
          clickUpInstanceName = stateData.instanceName;
        } else if (clickUpWorkspaceNames.length > 0) {
          clickUpInstanceName = `${clickUpServiceName} (${clickUpWorkspaceNames.join(', ')})`;
        } else {
          clickUpInstanceName = providerEmail ? `${clickUpServiceName} (${providerEmail})` : clickUpServiceName;
        }

        if (stateData.reconnectInstanceId) {
          const reconnected = await applyProviderReconnect(providerTokens, 'ClickUp');
          if (!reconnected) return;
          res.redirect(`/dashboard?reconnected=${encodeURIComponent(reconnected.instanceName || mcpSlug)}`);
          return;
        }

        // Check if user already has this mcpSlug + same ClickUp account — reconnect instead
        const clickUpConnections = await getUserConnectedMcps(user.id);
        // Match by instance name (contains workspace name) to allow same email across different workspaces
        const existingClickUp = clickUpConnections.find(c => c.mcpSlug === mcpSlug && c.instanceName === clickUpInstanceName);

        if (existingClickUp) {
          console.error(`User ${user.id} already has ${mcpSlug} for ${providerEmail}: ${existingClickUp.instanceId}`);
          res.redirect(`/dashboard?already_exists=` + encodeURIComponent(existingClickUp.instanceName));
          return;
        } else {
          connection = await createMcpInstance(
            user.id, mcpSlug, clickUpInstanceName, emptyGoogleTokens, null,
            'clickup', providerTokens, providerEmail
          );
          console.error(`User ${user.id} connected ClickUp MCP: ${connection.instanceId}`);
        }
      } else if (provider === 'outline') {
        // Outline OAuth 2.0 authorization_code exchange, plus a best-effort
        // /api/auth.info fetch for email + team name. See src/outline/oauthCallback.ts.
        const outlineBaseUrl = process.env.OUTLINE_BASE_URL || 'https://wiki-dev.gluzdov.com';
        const exchange = await exchangeOutlineOauthCode({
          tokenUrl: mcp.oauthTokenUrl || `${outlineBaseUrl}/oauth/token`,
          code,
          clientId: client_id,
          clientSecret: client_secret,
          redirectUri,
          baseUrl: outlineBaseUrl,
        });
        if (!exchange.ok) {
          console.error(`[MCP Connect] ${exchange.logMessage}`);
          res.status(exchange.status).send(exchange.userMessage);
          return;
        }
        console.error(`[MCP Connect] Outline user email: ${exchange.email}, team: ${exchange.teamName}`);

        // Persist baseUrl alongside the token so tool calls can locate the
        // right Outline instance regardless of which env var is set on the MCP
        // service later (matches the paste-token flow's shape). Outline OAuth
        // access tokens expire (~1h default) and rotate their refresh token on
        // each use, so we store refresh_token + expiry_date to drive the
        // tool-call-time refresh in createOutlineSession/withOutlineClient.
        const outlineProviderTokens = {
          access_token: exchange.accessToken,
          refresh_token: exchange.refreshToken ?? undefined,
          expiry_date: exchange.expiresIn ? Date.now() + exchange.expiresIn * 1000 : undefined,
          baseUrl: outlineBaseUrl,
        };
        const emptyGoogleTokensForOutline = { access_token: '', refresh_token: '', scope: '', token_type: '', expiry_date: 0 };
        const outlineInstanceName = buildOutlineInstanceName({
          serviceName: mcp.name.replace(' MCP', '').trim(),
          providedInstanceName: stateData.instanceName,
          teamName: exchange.teamName,
          email: exchange.email,
        });

        if (stateData.reconnectInstanceId) {
          const reconnected = await applyProviderReconnect(outlineProviderTokens, 'Outline');
          if (!reconnected) return;
          res.redirect(`/dashboard?reconnected=${encodeURIComponent(reconnected.instanceName || mcpSlug)}`);
          return;
        }

        const outlineConnections = await getUserConnectedMcps(user.id);
        const existingOutline = outlineConnections.find(c => c.mcpSlug === mcpSlug && c.instanceName === outlineInstanceName);

        if (existingOutline) {
          console.error(`User ${user.id} already has ${mcpSlug} for ${exchange.email}: ${existingOutline.instanceId}`);
          res.redirect(`/dashboard?already_exists=` + encodeURIComponent(existingOutline.instanceName));
          return;
        }
        connection = await createMcpInstance(
          user.id, mcpSlug, outlineInstanceName, emptyGoogleTokensForOutline, null,
          'outline', outlineProviderTokens, exchange.email
        );
        console.error(`User ${user.id} connected Outline MCP: ${connection.instanceId}`);
      } else if (provider === 'hubspot') {
        // HubSpot OAuth 2.0 authorization_code exchange (see src/hubspot/oauthCallback.ts).
        const exchange = await exchangeHubSpotOauthCode({
          tokenUrl: mcp.oauthTokenUrl || HUBSPOT_TOKEN_URL,
          code,
          clientId: client_id,
          clientSecret: client_secret,
          redirectUri,
        });
        if (!exchange.ok) {
          console.error(`[MCP Connect] ${exchange.logMessage}`);
          res.status(exchange.status).send(exchange.userMessage);
          return;
        }
        console.error(`[MCP Connect] HubSpot portal: ${exchange.hubDomain}, user: ${exchange.email}`);

        // HubSpot access tokens expire (~30 min); store refresh_token + expiry_date
        // to drive the tool-call-time refresh in createHubSpotSession/withHubSpotClient.
        const hubspotProviderTokens = {
          access_token: exchange.accessToken,
          refresh_token: exchange.refreshToken ?? undefined,
          expiry_date: exchange.expiresIn ? Date.now() + exchange.expiresIn * 1000 : undefined,
        };
        const emptyGoogleTokensForHubSpot = { access_token: '', refresh_token: '', scope: '', token_type: '', expiry_date: 0 };
        const hubspotInstanceName = buildHubSpotOauthInstanceName({
          serviceName: mcp.name.replace(' MCP', '').trim(),
          providedInstanceName: stateData.instanceName,
          hubDomain: exchange.hubDomain,
          email: exchange.email,
        });

        if (stateData.reconnectInstanceId) {
          const reconnected = await applyProviderReconnect(hubspotProviderTokens, 'HubSpot');
          if (!reconnected) return;
          res.redirect(`/dashboard?reconnected=${encodeURIComponent(reconnected.instanceName || mcpSlug)}`);
          return;
        }

        const hubspotConnections = await getUserConnectedMcps(user.id);
        const existingHubSpot = hubspotConnections.find(c => c.mcpSlug === mcpSlug && c.instanceName === hubspotInstanceName);
        if (existingHubSpot) {
          console.error(`User ${user.id} already has ${mcpSlug} for ${exchange.hubDomain}: ${existingHubSpot.instanceId}`);
          res.redirect(`/dashboard?already_exists=` + encodeURIComponent(existingHubSpot.instanceName));
          return;
        }
        connection = await createMcpInstance(
          user.id, mcpSlug, hubspotInstanceName, emptyGoogleTokensForHubSpot, null,
          'hubspot', hubspotProviderTokens, exchange.email
        );
        console.error(`User ${user.id} connected HubSpot MCP: ${connection.instanceId}`);
      } else if (provider === 'redmine') {
        // Redmine OAuth 2.0 authorization_code exchange (Doorkeeper, Redmine
        // 6.1+). Unlike HubSpot there is no constant token URL — the endpoint
        // belongs to the instance, so it comes from the catalog (seeded from
        // REDMINE_BASE_URL) and we fall back to deriving it from the same env
        // var if the catalog row predates that.
        //
        // The base URL is persisted with the tokens and is the ONLY way the
        // tools later locate the instance, so it must not end up empty. The
        // catalog row was seeded from REDMINE_BASE_URL, so when the env var is
        // missing on this process the token URL still carries the host — strip
        // the /oauth/token suffix back off rather than storing ''.
        const redmineEnvBaseUrl = stripTrailingSlashes(process.env.REDMINE_BASE_URL || '');
        const redmineBaseUrl = redmineEnvBaseUrl || redmineBaseFromTokenUrl(mcp.oauthTokenUrl);
        if (!redmineBaseUrl) {
          console.error('[MCP Connect] Redmine OAuth attempted with no REDMINE_BASE_URL and no usable catalog token URL');
          res.status(500).send('Redmine OAuth is not configured on this deployment. Ask an administrator to set REDMINE_BASE_URL, REDMINE_CLIENT_ID and REDMINE_CLIENT_SECRET, or connect with a Redmine API key instead.');
          return;
        }
        const exchange = await exchangeRedmineOauthCode({
          tokenUrl: mcp.oauthTokenUrl || redmineOauthUrls(redmineBaseUrl).tokenUrl,
          code,
          clientId: client_id,
          clientSecret: client_secret,
          redirectUri,
          baseUrl: redmineBaseUrl,
        });
        if (!exchange.ok) {
          console.error(`[MCP Connect] ${exchange.logMessage}`);
          res.status(exchange.status).send(exchange.userMessage);
          return;
        }
        console.error(`[MCP Connect] Redmine user: ${exchange.login ?? exchange.email ?? 'unknown'}`);

        // baseUrl is persisted alongside the tokens for the same reason as the
        // paste flow: the tools have no other way to find the instance. The
        // refresh token is stored because Doorkeeper expires access tokens
        // (~2h) AND rotates the refresh token on use.
        const redmineProviderTokens = {
          access_token: exchange.accessToken,
          refresh_token: exchange.refreshToken ?? undefined,
          expiry_date: exchange.expiresIn ? Date.now() + exchange.expiresIn * 1000 : undefined,
          baseUrl: redmineBaseUrl,
          // Explicit, because Redmine may return an access token with no
          // refresh token — inferring the mode from refresh_token would then
          // send this Bearer token as X-Redmine-API-Key and read as a bad key.
          authMode: 'oauth',
        };
        const emptyGoogleTokensForRedmine = { access_token: '', refresh_token: '', scope: '', token_type: '', expiry_date: 0 };
        const redmineInstanceName = buildRedmineInstanceName({
          serviceName: mcp.name.replace(' MCP', '').trim(),
          providedInstanceName: stateData.instanceName,
          baseUrl: redmineBaseUrl,
          login: exchange.login,
          email: exchange.email,
        });

        if (stateData.reconnectInstanceId) {
          const reconnected = await applyProviderReconnect(redmineProviderTokens, 'Redmine');
          if (!reconnected) return;
          res.redirect(`/dashboard?reconnected=${encodeURIComponent(reconnected.instanceName || mcpSlug)}`);
          return;
        }

        const redmineConnections = await getUserConnectedMcps(user.id);
        const existingRedmine = redmineConnections.find(c => c.mcpSlug === mcpSlug && c.instanceName === redmineInstanceName);
        if (existingRedmine) {
          console.error(`User ${user.id} already has ${mcpSlug} for ${redmineBaseUrl}: ${existingRedmine.instanceId}`);
          res.redirect(`/dashboard?already_exists=` + encodeURIComponent(existingRedmine.instanceName));
          return;
        }
        connection = await createMcpInstance(
          user.id, mcpSlug, redmineInstanceName, emptyGoogleTokensForRedmine, null,
          'redmine', redmineProviderTokens, exchange.email
        );
        console.error(`User ${user.id} connected Redmine MCP: ${connection.instanceId}`);
      } else if (provider === 'github') {
        // GitHub OAuth (see src/github/oauthCallback.ts). An OAuth App token
        // has no expiry and no refresh token; a GitHub App user token has both,
        // and its refresh token rotates — so store whatever came back.
        const exchange = await exchangeGitHubOauthCode({
          tokenUrl: mcp.oauthTokenUrl || GITHUB_TOKEN_URL,
          code,
          clientId: client_id,
          clientSecret: client_secret,
          redirectUri,
        });
        if (!exchange.ok) {
          console.error(`[MCP Connect] ${exchange.logMessage}`);
          res.status(exchange.status).send(exchange.userMessage);
          return;
        }
        console.error(`[MCP Connect] GitHub account: ${exchange.login ?? 'unknown'}`);

        const githubProviderTokens = {
          access_token: exchange.accessToken,
          refresh_token: exchange.refreshToken ?? undefined,
          expiry_date: exchange.expiresIn ? Date.now() + exchange.expiresIn * 1000 : undefined,
        };
        const githubInstanceName = buildGitHubInstanceName({
          serviceName: mcp.name,
          providedInstanceName: stateData.instanceName,
          login: exchange.login,
        });

        if (stateData.reconnectInstanceId) {
          const reconnected = await applyProviderReconnect(githubProviderTokens, 'GitHub');
          if (!reconnected) return;
          res.redirect(`/dashboard?reconnected=${encodeURIComponent(reconnected.instanceName || mcpSlug)}`);
          return;
        }

        // A second connect for the same GitHub account is a NEW connector, not
        // a duplicate: several connectors per account, each limited by its own
        // access rules to one workspace's organizations, is the supported setup.
        // Re-authorizing an existing connector goes through Reconnect above.
        const takenGitHubNames = (await getUserConnectedMcps(user.id))
          .filter(c => c.mcpSlug === mcpSlug)
          .map(c => c.instanceName);
        const githubConnectorName = uniqueGitHubInstanceName(githubInstanceName, takenGitHubNames);
        const emptyGoogleTokensForGitHub = { access_token: '', refresh_token: '', scope: '', token_type: '', expiry_date: 0 };
        connection = await createMcpInstance(
          user.id, mcpSlug, githubConnectorName, emptyGoogleTokensForGitHub, null,
          'github', githubProviderTokens, exchange.email
        );
        console.error(`User ${user.id} connected GitHub MCP: ${connection.instanceId}`);
      } else if (provider === 'supabase') {
        // Supabase OAuth (see src/supabase/oauthCallback.ts). The grant reaches
        // the ONE organization picked on the consent screen, and access tokens
        // expire, so the refresh token and expiry are stored for the call-time
        // refresh in src/supabase/apiHelpers.ts.
        const exchange = await exchangeSupabaseOauthCode({
          tokenUrl: mcp.oauthTokenUrl || SUPABASE_TOKEN_URL,
          code,
          clientId: client_id,
          clientSecret: client_secret,
          redirectUri,
        });
        if (!exchange.ok) {
          console.error(`[MCP Connect] ${exchange.logMessage}`);
          res.status(exchange.status).send(exchange.userMessage);
          return;
        }
        const supabaseProviderTokens = {
          access_token: exchange.accessToken,
          refresh_token: exchange.refreshToken ?? undefined,
          expiry_date: exchange.expiresIn ? Date.now() + exchange.expiresIn * 1000 : undefined,
        };
        if (stateData.reconnectInstanceId) {
          const reconnected = await applyProviderReconnect(supabaseProviderTokens, 'Supabase');
          if (!reconnected) return;
          res.redirect(`/dashboard?reconnected=${encodeURIComponent(reconnected.instanceName || mcpSlug)}`);
          return;
        }
        const supabaseInstanceName = buildSupabaseInstanceName({
          serviceName: mcp.name.replace(' MCP', '').trim(),
          providedInstanceName: stateData.instanceName,
          organizationCount: exchange.organizationCount,
          firstOrganizationName: exchange.organizationName,
        });
        // Same organization twice is the same connection: the name is derived
        // from the organization, so a match means "use Reconnect", as for Redmine.
        const existingSupabase = (await getUserConnectedMcps(user.id))
          .find(c => c.mcpSlug === mcpSlug && c.instanceName === supabaseInstanceName);
        if (existingSupabase) {
          res.redirect(`/dashboard?already_exists=` + encodeURIComponent(existingSupabase.instanceName));
          return;
        }
        const emptyGoogleTokensForSupabase = { access_token: '', refresh_token: '', scope: '', token_type: '', expiry_date: 0 };
        connection = await createMcpInstance(
          user.id, mcpSlug, supabaseInstanceName, emptyGoogleTokensForSupabase, null,
          'supabase', supabaseProviderTokens, null
        );
        console.error(`User ${user.id} connected Supabase MCP: ${connection.instanceId}`);
      } else {
        // Google OAuth (default)
        const oauthClient = new OAuth2Client(client_id, client_secret, redirectUri);

        // Exchange code for tokens
        const { tokens } = await oauthClient.getToken(code);
        oauthClient.setCredentials(tokens);

        // Fetch the connected Google account's email
        let googleEmail: string | null = null;
        try {
          const oauth2 = google.oauth2({ version: 'v2', auth: oauthClient });
          const { data: profile } = await oauth2.userinfo.get();
          googleEmail = profile.email || null;
          console.error(`[MCP Connect] Google account email: ${googleEmail}`);
        } catch (emailErr) {
          console.error('[MCP Connect] Could not fetch Google email:', emailErr);
        }

        const googleTokens = {
          access_token: tokens.access_token!,
          refresh_token: tokens.refresh_token || '',
          scope: tokens.scope!,
          token_type: tokens.token_type!,
          expiry_date: tokens.expiry_date!,
        };

        if (!tokens.refresh_token) {
          console.error(`[MCP Connect] WARNING: No refresh_token received for ${googleEmail} on ${mcpSlug}. Token will expire and cannot be refreshed.`);
        } else {
          console.error(`[MCP Connect] Got refresh_token for ${googleEmail} on ${mcpSlug}`);
        }

        // Check if this is a reconnect (update existing instance tokens)
        if (stateData.reconnectInstanceId) {
          const existing = await getMcpConnectionByInstanceId(stateData.reconnectInstanceId);
          if (!existing || existing.userId !== user.id || existing.mcpSlug !== mcpSlug) {
            res.status(404).send('Instance not found or access denied.');
            return;
          }
          // Preserve existing refresh_token if Google didn't send a new one
          const mergedTokens = mergeReconnectTokens(googleTokens, existing.googleTokens.refresh_token);
          Object.assign(googleTokens, mergedTokens);
          await updateMcpInstanceTokens(existing.instanceId, googleTokens, { reconnected: true });
          // Credentials changed, so any cached health verdict is stale — drop it
          // or the Reconnect button lingers for the rest of the TTL and reads as
          // "reconnecting did nothing".
          await clearConnectionHealthCache(existing.instanceId);
          // Persist google email if it changed
          if (googleEmail && googleEmail !== existing.googleEmail) {
            await updateMcpInstanceGoogleEmail(existing.instanceId, googleEmail);
          }
          connection = { ...existing, googleTokens, googleEmail: googleEmail || existing.googleEmail };
          console.error(`User ${user.id} reconnected MCP instance: ${existing.instanceId} (${existing.instanceName})`);
        } else if (stateData.instanceName || googleEmail) {
          // Check if user already has this mcpSlug + same account — reconnect instead of creating duplicate
          const userConnections = await getUserConnectedMcps(user.id);
          const existingForAccount = googleEmail
            ? userConnections.find(c => c.mcpSlug === mcpSlug && c.googleEmail === googleEmail)
            : null;

          if (existingForAccount) {
            // Already connected — redirect with warning
            console.error(`User ${user.id} already has ${mcpSlug} for ${googleEmail}: ${existingForAccount.instanceId}`);
            res.redirect(`/dashboard?already_exists=` + encodeURIComponent(existingForAccount.instanceName));
            return;
          } else {
            // Auto-generate instance name: Service Name (email)
            const googleServiceName = mcp.name.replace(' MCP', '').trim();
            const autoName = stateData.instanceName || (googleEmail ? `${googleServiceName} (${googleEmail})` : googleServiceName);
            connection = await createMcpInstance(
              user.id,
              mcpSlug,
              autoName,
              googleTokens,
              googleEmail
            );
            console.error(`User ${user.id} created MCP instance: ${connection.instanceId} (${autoName})`);
          }
        } else {
          // Legacy: single instance per MCP type
          connection = await connectMcp(user.id, mcpSlug, googleTokens, undefined, googleEmail);
          console.error(`User ${user.id} connected MCP: ${mcpSlug}`);
        }
      }

      // Redirect to dashboard with success message
      const successParam = stateData.reconnectInstanceId ? 'reconnected' : 'connected';
      res.redirect(`/dashboard?${successParam}=` + encodeURIComponent(connection.instanceName || mcpSlug));
    } catch (err: any) {
      console.error('MCP connect callback error:', err);
      res.status(500).send('Connection failed. Please try again.');
    }
  });

  // POST /api/connect-token - Connect an MCP via direct token (e.g., Slack bot token)
  app.post('/api/connect-token', requireAuth, express.json(), async (req: AuthenticatedRequest, res) => {
    try {
      const { mcpSlug, token, instanceName, instanceId } = req.body as {
        mcpSlug?: string; token?: string; instanceName?: string; instanceId?: string;
      };
      if (!mcpSlug || !token) {
        res.status(400).json({ error: 'mcpSlug and token are required' });
        return;
      }
      if (await isMcpDisabled(mcpSlug)) {
        res.status(403).json(mcpDisabledBody(mcpSlug));
        return;
      }

      const mcp = await getMcpCatalog(mcpSlug);
      if (!mcp) {
        res.status(404).json({ error: `MCP "${mcpSlug}" not found in catalog` });
        return;
      }

      const user = await resolveSessionUser((req as any).session);
      if (!user?.id) { res.status(401).json({ error: 'Not authenticated' }); return; }
      const userId = user.id;

      /**
       * Store a validated paste-token credential — updating the named instance
       * when the caller is re-authenticating, creating one otherwise.
       *
       * Paste-token providers (slack-bot, peopleforce, hubspot-by-token, and
       * Outline in paste mode) previously had no way to replace a rotated
       * credential: every path here called createMcpInstance unconditionally,
       * so re-pasting produced a DUPLICATE connection and left the dead one in
       * place. Delete-and-re-add was the only real option, and it is not
       * equivalent — the MCP URL embeds instanceId, so recreating hands the
       * user a different URL and they have to re-add the connector in Claude.
       * OAuth providers got this via /connect/:slug?reconnect=…; this is the
       * paste-token counterpart.
       *
       * The stored name and email are deliberately left alone on re-auth. This
       * rotates the credential of an account already connected; pasting a token
       * for a DIFFERENT account is a new connection, not a repair, and silently
       * relabelling the user's instance would hide that.
       */
      const persistPasteConnection = (opts: PasteConnectionOpts): Promise<void> =>
        persistPasteConnectionFor({ instanceId, userId, mcpSlug, userApiKey: user.apiKey, res }, opts);

      // Shared paste-token connect flow for simple bearer/API-key providers:
      // validate the pasted credential, then store just { access_token }. Each
      // provider differs only in its validate() call, provider slug, and log label.
      const connectPasteToken = async (
        provider: string,
        serviceLogName: string,
        validate: () => Promise<ValidateResult>,
      ): Promise<void> => {
        const result = await validate();
        if (!result.ok) {
          console.error(`[connect-token] ${result.logMessage}`);
          res.status(result.status).json({ error: result.userMessage });
          return;
        }
        await persistPasteConnection({
          provider,
          serviceLogName,
          name: buildSimpleInstanceName({
            serviceName: mcp.name.replace(' MCP', '').trim(),
            providedInstanceName: instanceName,
          }),
          providerTokens: { access_token: token },
          providerEmail: null,
        });
      };

      // The three self-validating providers are identical once their builder
      // has run, so they dispatch off a table rather than three copies of the
      // same five lines. They cannot use connectPasteToken below: Slack names
      // the instance from auth.test, and Outline and Redmine are self-hosted,
      // so all three produce fields that helper does not carry.
      const buildPasteConnection = PASTE_CONNECTION_BUILDERS[mcpSlug];
      if (buildPasteConnection) {
        const built = await buildPasteConnection({
          token,
          baseUrl: (req.body as { baseUrl?: string }).baseUrl,
          serviceName: mcp.name.replace(' MCP', '').trim(),
          instanceName,
        });
        if (!built.ok) {
          console.error(`[connect-token] ${built.logMessage}`);
          res.status(built.status).json({ error: built.userMessage });
          return;
        }
        await persistPasteConnection(built.connection);
        return;
      }

      if (mcpSlug === 'peopleforce') {
        // Validate against the public API's /employees endpoint, then store the
        // access_token. PeopleForce uses a fixed base URL for most tenants; the
        // per-service PEOPLEFORCE_BASE_URL env var covers the rest.
        await connectPasteToken('peopleforce', 'PeopleForce', () => validatePeopleForceToken({ token }));
        return;
      }

      if (mcpSlug === 'peopleforce-v4') {
        // Validated against /api/v4/people — v4 renamed the resource, so the
        // v2/v3 probe path would 404 here and be reported as an upstream
        // failure rather than a bad key.
        await connectPasteToken('peopleforce-v4', 'PeopleForce v4', () => validatePeopleForceV4Token({ token }));
        return;
      }

      if (mcpSlug === 'hubspot') {
        // Validate the private-app access token against the public CRM API
        // (/crm/v3/objects/companies?limit=1), then store the access_token.
        // HubSpot uses a fixed base URL for most tenants; HUBSPOT_BASE_URL covers the rest.
        await connectPasteToken('hubspot', 'HubSpot', () => validateHubSpotToken({ token }));
        return;
      }

      res.status(400).json({ error: `Direct token connection not supported for "${mcpSlug}"` });
    } catch (err) {
      console.error('[connect-token] error:', err);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // Org discovery sweeps several paged Slack endpoints, so a modal open/close
  // cycle should not re-run it. Keyed by instance *and* saved allowlist, since
  // a saved org that discovery misses is injected into the result — which also
  // means a rules change mints a new key, so entries must be evicted rather
  // than left to accumulate one per allowlist the user ever saved.
  const orgDiscoveryCache = new Map<string, { result: OrgDiscoveryResult; expiresAt: number }>();
  const ORG_DISCOVERY_TTL_MS = 5 * 60 * 1000;
  const ORG_DISCOVERY_CACHE_MAX = 500;

  /** Drop expired entries, then the oldest ones until the cache is under its cap. */
  function pruneOrgDiscoveryCache(): void {
    const now = Date.now();
    for (const [key, entry] of [...orgDiscoveryCache]) {
      if (entry.expiresAt <= now) orgDiscoveryCache.delete(key);
    }
    // Map iterates in insertion order, so the first keys are the oldest writes.
    while (orgDiscoveryCache.size > ORG_DISCOVERY_CACHE_MAX) {
      const oldest = orgDiscoveryCache.keys().next();
      if (oldest.done) break;
      orgDiscoveryCache.delete(oldest.value);
    }
  }

  /** Forget every cached sweep for one instance. Its rules just changed. */
  function invalidateOrgDiscoveryCache(instanceId: string): void {
    const prefix = `${instanceId}:`;
    for (const key of [...orgDiscoveryCache.keys()]) {
      if (key.startsWith(prefix)) orgDiscoveryCache.delete(key);
    }
  }

  // GET /api/instances/:instanceId/access-rules - Get current access rules + org info
  // Answers as NDJSON: `progress` lines while the org sweep runs (it can take a
  // minute), then one `result` or `error` line. Refusals that come before the
  // sweep keep their plain status code and JSON body.
  app.get('/api/instances/:instanceId/access-rules', requireAuth, async (req: AuthenticatedRequest, res) => {
    const sendEvent = (event: Record<string, unknown>) => {
      if (!res.destroyed) res.write(`${JSON.stringify(event)}\n`);
    };
    try {
      const instanceId = req.params.instanceId as string;
      const user = await resolveSessionUser((req as any).session);
      if (!user?.id) { res.status(401).json({ error: 'Not authenticated' }); return; }

      const connection = await getMcpConnectionByInstanceId(instanceId);
      if (!connection || connection.userId !== user.id || connection.provider !== 'slack') {
        res.status(404).json({ error: 'Slack connection not found' });
        return;
      }

      const accessToken = (connection.providerTokens as any)?.access_token;
      if (!accessToken) { res.status(400).json({ error: 'No Slack token found' }); return; }

      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();

      const { SlackClient } = await import('../slack/apiHelpers.js');
      const client = new SlackClient(accessToken);

      // Get current workspace info
      let currentOrg = { id: '', name: 'Unknown' };
      try {
        const { team } = await client.teamInfo();
        currentOrg = { id: team.id, name: team.name };
      } catch { /* skip */ }

      // Migrate old format
      const { migrateSlackTokens } = await import('../mcpConnectionStore.js');
      const tokens = migrateSlackTokens(connection.providerTokens);

      // Discover every org this connection can reach: shared channels, Slack
      // Connect DMs, external users, plus anything already saved. See
      // src/slack-user/orgDiscovery.ts for why each source is needed — an org
      // missing here has no checkbox, and without a checkbox it can never be
      // allowed, so its conversations stay invisible.
      const savedOrgIds = (tokens.accessRules?.allowedOrgs || []).filter(id => id && id !== currentOrg.id);
      // Sorted so the key is canonical regardless of the order the allowlist
      // was stored in. Explicit comparator — a bare sort() is implementation-defined.
      const sortedSavedOrgIds = [...savedOrgIds].sort((a, b) => a.localeCompare(b));
      const cacheKey = `${instanceId}:${sortedSavedOrgIds.join(',')}`;
      const cached = orgDiscoveryCache.get(cacheKey);
      let discovery: OrgDiscoveryResult;
      if (cached && cached.expiresAt > Date.now()) {
        discovery = cached.result;
      } else {
        if (cached) orgDiscoveryCache.delete(cacheKey);
        // `tokenKey` is the Slack token, the same key the MCP server's
        // getTokenKey returns — so a team name resolved here is reusable when an
        // access denial has to name an org, and vice versa. Without it the name
        // cache is bypassed entirely and every open of this dialog re-spends the
        // team.info budget.
        discovery = await discoverConnectedOrgs(client, {
          currentOrgId: currentOrg.id,
          savedOrgIds,
          tokenKey: accessToken,
          onProgress: progress => sendEvent({ type: 'progress', ...progress }),
        });
        orgDiscoveryCache.set(cacheKey, { result: discovery, expiresAt: Date.now() + ORG_DISCOVERY_TTL_MS });
        pruneOrgDiscoveryCache();
      }
      const connectedOrgs = discovery.orgs;
      if (discovery.truncated) {
        console.error(`[access-rules] org discovery incomplete for ${instanceId}: ${discovery.notes.join(' | ')}`);
      }

      // Get blacklisted user names for display (sequential to avoid rate limits)
      const blacklistUserDetails: Array<{ id: string; name: string }> = [];
      const blacklistUserIds = (tokens.accessRules?.blacklistUsers || []).slice(0, 50);
      for (const [index, uid] of blacklistUserIds.entries()) {
        sendEvent({ type: 'progress', stage: 'blacklistUsers', done: index, total: blacklistUserIds.length });
        try {
          const { user: u } = await client.usersInfo(uid);
          blacklistUserDetails.push({ id: uid, name: u.profile?.display_name || u.real_name || u.name });
        } catch {
          blacklistUserDetails.push({ id: uid, name: uid });
        }
      }

      sendEvent({
        type: 'result',
        currentRules: tokens.accessRules,
        currentOrg,
        connectedOrgs,
        // The UI warns when the org list may be short. A silently truncated
        // list reads as "that org isn't connected", which is the bug this
        // endpoint used to have.
        orgDiscovery: { truncated: discovery.truncated, notes: discovery.notes },
        blacklistUserDetails,
      });
      res.end();
    } catch (err) {
      console.error('[access-rules] error:', err);
      // Past flushHeaders the 200 is already sent, so only the stream can say so.
      if (res.headersSent) {
        sendEvent({ type: 'error', error: 'Failed to load access rules' });
        res.end();
        return;
      }
      res.status(500).json({ error: 'Failed to load access rules' });
    }
  });

  // POST /api/instances/:instanceId/access-rules - Save access rules
  app.post('/api/instances/:instanceId/access-rules', requireAuth, express.json(), async (req: AuthenticatedRequest, res) => {
    try {
      const instanceId = req.params.instanceId as string;
      const { accessRules } = req.body as { accessRules?: any };
      if (!accessRules) {
        res.status(400).json({ error: 'accessRules object is required' });
        return;
      }

      // Validate glob patterns
      const allPatterns = [...(accessRules.whitelistChannels || []), ...(accessRules.blacklistChannels || [])];
      for (const pattern of allPatterns) {
        if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > 100) {
          res.status(400).json({ error: `Invalid pattern: "${pattern}". Must be 1-100 characters.` });
          return;
        }
        if (/[^a-zA-Z0-9\-_*?]/.test(pattern)) {
          res.status(400).json({ error: `Invalid pattern: "${pattern}". Only alphanumeric, hyphens, underscores, *, ? allowed.` });
          return;
        }
      }

      const user = await resolveSessionUser((req as any).session);
      if (!user?.id) { res.status(401).json({ error: 'Not authenticated' }); return; }

      const connection = await getMcpConnectionByInstanceId(instanceId);
      if (!connection || connection.userId !== user.id || connection.provider !== 'slack') {
        res.status(404).json({ error: 'Slack connection not found' });
        return;
      }

      const { updateMcpInstanceProviderTokens } = await import('../mcpConnectionStore.js');
      const updatedTokens = {
        ...(connection.providerTokens as any),
        accessRules: {
          allowedOrgs: accessRules.allowedOrgs || [],
          blacklistUsers: accessRules.blacklistUsers || [],
          whitelistChannels: accessRules.whitelistChannels || [],
          blacklistChannels: accessRules.blacklistChannels || [],
          allowPublicOnly: !!accessRules.allowPublicOnly,
        },
      };
      await updateMcpInstanceProviderTokens(instanceId, updatedTokens);

      // Clear session cache so new rules take effect
      const { clearMcpSessionCache } = await import('../userSession.js');
      clearMcpSessionCache(user.apiKey, instanceId);
      // Saved orgs are baked into a cached sweep, so a stale entry would show
      // the previous allowlist's rows on the next modal open.
      invalidateOrgDiscoveryCache(instanceId);

      console.error(`User ${user.id} updated Slack access rules for ${instanceId}: ${updatedTokens.accessRules.whitelistChannels.length} whitelist, ${updatedTokens.accessRules.blacklistChannels.length} blacklist, ${updatedTokens.accessRules.blacklistUsers.length} blocked users, ${updatedTokens.accessRules.allowedOrgs.length} orgs`);
      res.json({ success: true });
    } catch (err) {
      console.error('[access-rules] error:', err);
      res.status(500).json({ error: 'Failed to save access rules' });
    }
  });

  // ---- Browserbase domain rules ----
  //
  // A separate route pair rather than a provider branch inside the Slack
  // access-rules handlers above. Those two share almost nothing with this:
  // the GET builds a Slack client, runs org discovery and resolves blacklisted
  // user names, and the POST validates Slack channel globs. Only the ownership
  // check and the write are common, so branching them would interleave two
  // unrelated rule models through one long handler for no reuse. One path, one
  // rule shape.

  /** Resolve an instance the caller owns, answering 404/401 itself if not. */
  async function ownedConnection(
    req: AuthenticatedRequest,
    res: express.Response,
    provider: string,
    label: string,
  ): Promise<{ user: any; connection: any } | null> {
    const user = await resolveSessionUser((req as any).session);
    if (!user?.id) { res.status(401).json({ error: 'Not authenticated' }); return null; }
    const connection = await getMcpConnectionByInstanceId(req.params.instanceId as string);
    if (!connection || connection.userId !== user.id || connection.provider !== provider) {
      // Deliberately the same 404 for "no such instance" and "not yours": a
      // distinct 403 would confirm that an instance id someone guessed exists.
      res.status(404).json({ error: `${label} connection not found` });
      return null;
    }
    return { user, connection };
  }

  // Browserbase settings: model (+ the user's own model API key), keep-alive,
  // proxies, verified. The key is WRITE-ONLY: GET reports only whether one is
  // set, and nothing here ever returns or logs it.
  app.get('/api/instances/:instanceId/browserbase-settings', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const owned = await ownedConnection(req, res, 'browserbase', 'Browserbase');
      if (!owned) return;
      const { publicBrowserbaseSettings } = await import('../browserbase/settings.js');
      res.json({ settings: publicBrowserbaseSettings((owned.connection.providerTokens as any)?.browserbaseSettings) });
    } catch (err) {
      console.error('[browserbase-settings] error:', (err as Error)?.message);
      res.status(500).json({ error: 'Failed to load Browserbase settings' });
    }
  });

  app.post('/api/instances/:instanceId/browserbase-settings', requireAuth, express.json(), async (req: AuthenticatedRequest, res) => {
    try {
      const owned = await ownedConnection(req, res, 'browserbase', 'Browserbase');
      if (!owned) return;
      const instanceId = req.params.instanceId as string;
      const { mergeBrowserbaseSettings, publicBrowserbaseSettings } = await import('../browserbase/settings.js');
      const { patchMcpInstanceProviderTokens } = await import('../mcpConnectionStore.js');
      // The merge reads the stored settings (it keeps the model key unless the
      // request replaces or clears it), so the write is a compare-and-set on
      // what it read: a save that landed in between is merged into, never
      // overwritten — a retry cannot bring back a key another save cleared.
      // Only the one key is patched, so the Browserbase key beside it is never
      // put back either. Nothing set = delete (undefined), never store {}.
      let merged: { settings: BrowserbaseSettings } | undefined;
      for (let attempt = 0; attempt < 3 && !merged; attempt++) {
        const latest = await getMcpConnectionByInstanceId(instanceId);
        if (!latest) { res.status(404).json({ error: 'Browserbase connection not found' }); return; }
        const stored = (latest.providerTokens as any)?.browserbaseSettings;
        const next = mergeBrowserbaseSettings(stored, (req.body as any)?.settings);
        if ('error' in next) { res.status(400).json({ error: next.error }); return; }
        const written = await patchMcpInstanceProviderTokens(
          instanceId,
          { browserbaseSettings: Object.keys(next.settings).length ? next.settings : undefined },
          { expect: { browserbaseSettings: stored } },
        );
        if (written) merged = next;
      }
      if (!merged) {
        const gone = !(await getMcpConnectionByInstanceId(instanceId));
        res.status(gone ? 404 : 409).json({
          error: gone ? 'Browserbase connection not found' : 'The settings kept changing while saving; reload them and try again',
        });
        return;
      }
      const { clearMcpSessionCache } = await import('../userSession.js');
      clearMcpSessionCache(owned.user.apiKey, instanceId);
      const visible = publicBrowserbaseSettings(merged.settings);
      console.error(`User ${owned.user.id} updated Browserbase settings for ${instanceId}: model=${visible.modelName || 'default'} keySet=${visible.modelApiKeySet} keepAlive=${visible.keepAlive} proxies=${visible.proxies} verified=${visible.verified}`);
      res.json({ success: true, settings: visible });
    } catch (err) {
      console.error('[browserbase-settings] error:', (err as Error)?.message);
      res.status(500).json({ error: 'Failed to save Browserbase settings' });
    }
  });

  // Supabase connection settings: project limit, read-only, feature groups.
  // Sent to Supabase as query parameters on its hosted URL, and enforced
  // locally too (src/supabase/settings.ts).
  app.get('/api/instances/:instanceId/supabase-settings', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const owned = await ownedConnection(req, res, 'supabase', 'Supabase');
      if (!owned) return;
      const { SUPABASE_FEATURE_GROUPS } = await import('../supabase/settings.js');
      const stored = (owned.connection.providerTokens as any)?.supabaseSettings ?? {};
      res.json({
        settings: {
          projectRef: stored.projectRef ?? '',
          readOnly: Boolean(stored.readOnly),
          features: stored.features ?? [...SUPABASE_FEATURE_GROUPS],
        },
        featureGroups: SUPABASE_FEATURE_GROUPS,
      });
    } catch (err) {
      console.error('[supabase-settings] error:', err);
      res.status(500).json({ error: 'Failed to load Supabase settings' });
    }
  });

  app.post('/api/instances/:instanceId/supabase-settings', requireAuth, express.json(), async (req: AuthenticatedRequest, res) => {
    try {
      const { normalizeSupabaseSettings } = await import('../supabase/settings.js');
      const normalized = normalizeSupabaseSettings((req.body as any)?.settings);
      if ('error' in normalized) { res.status(400).json({ error: normalized.error }); return; }

      const owned = await ownedConnection(req, res, 'supabase', 'Supabase');
      if (!owned) return;
      const instanceId = req.params.instanceId as string;
      const { patchMcpInstanceProviderTokens } = await import('../mcpConnectionStore.js');
      // Patch the one key: the token lives beside it in provider_tokens, and a
      // read-spread-replace would put back an older token than a concurrent
      // refresh just stored. Nothing set = the default; delete (undefined)
      // rather than store {}, a non-empty value that survives every reconnect.
      const written = await patchMcpInstanceProviderTokens(instanceId, {
        supabaseSettings: Object.keys(normalized.settings).length ? normalized.settings : undefined,
      });
      // Deleted (another tab) since the ownership check: nothing was saved.
      if (!written) { res.status(404).json({ error: 'Supabase connection not found' }); return; }
      const { clearMcpSessionCache } = await import('../userSession.js');
      clearMcpSessionCache(owned.user.apiKey, instanceId);
      console.error(`User ${owned.user.id} updated Supabase settings for ${instanceId}: ${JSON.stringify(normalized.settings)}`);
      res.json({ success: true, settings: normalized.settings });
    } catch (err) {
      console.error('[supabase-settings] error:', err);
      res.status(500).json({ error: 'Failed to save Supabase settings' });
    }
  });

  app.get('/api/instances/:instanceId/domain-rules', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const owned = await ownedConnection(req, res, 'browserbase', 'Browserbase');
      if (!owned) return;
      const rules = (owned.connection.providerTokens as any)?.accessRules;
      // Absent rules are reported as empty lists, and the UI says what empty
      // means. They are NOT written back as empty defaults: an empty object
      // stored here would be a non-empty value that survives every reconnect
      // merge, which is how Slack ended up needing a hand-rolled reconnect path.
      res.json({
        currentRules: {
          allowedDomains: rules?.allowedDomains || [],
          blockedDomains: rules?.blockedDomains || [],
        },
      });
    } catch (err) {
      console.error('[domain-rules] error:', err);
      res.status(500).json({ error: 'Failed to load domain rules' });
    }
  });

  app.post('/api/instances/:instanceId/domain-rules', requireAuth, express.json(), async (req: AuthenticatedRequest, res) => {
    try {
      const instanceId = req.params.instanceId as string;
      const { accessRules } = req.body as { accessRules?: any };
      if (!accessRules) {
        res.status(400).json({ error: 'accessRules object is required' });
        return;
      }

      const toList = (value: unknown): string[] =>
        Array.isArray(value) ? value.map(v => String(v ?? '').trim()).filter(Boolean) : [];
      const allowedDomains = toList(accessRules.allowedDomains);
      const blockedDomains = toList(accessRules.blockedDomains);

      // Validated with the connector's own validator, not a copy: a pattern the
      // dashboard accepts but assertDomainAllowed cannot match would read as a
      // saved rule that silently does nothing.
      const { validateDomainPattern } = await import('../browserbase/accessRules.js');
      for (const pattern of [...allowedDomains, ...blockedDomains]) {
        const problem = validateDomainPattern(pattern);
        if (problem) { res.status(400).json({ error: problem }); return; }
      }

      const owned = await ownedConnection(req, res, 'browserbase', 'Browserbase');
      if (!owned) return;

      const { patchMcpInstanceProviderTokens } = await import('../mcpConnectionStore.js');
      // Patch the one key: a spread of the record read for the ownership check
      // would put back a Browserbase key or settings changed since.
      const written = await patchMcpInstanceProviderTokens(instanceId, { accessRules: { allowedDomains, blockedDomains } });
      if (!written) { res.status(404).json({ error: 'Browserbase connection not found' }); return; }

      // Mandatory, not hygiene: getRules re-reads per call but the SESSION is
      // memoised by `${apiKey}:${instanceId}` with no TTL, so a stale session
      // would keep serving the old token-bearing object for the process's life.
      const { clearMcpSessionCache } = await import('../userSession.js');
      clearMcpSessionCache(owned.user.apiKey, instanceId);

      console.error(`User ${owned.user.id} updated Browserbase domain rules for ${instanceId}: ${allowedDomains.length} allowed, ${blockedDomains.length} blocked`);
      res.json({ success: true });
    } catch (err) {
      console.error('[domain-rules] error:', err);
      res.status(500).json({ error: 'Failed to save domain rules' });
    }
  });

  // ---- Pinecone access rules -------------------------------------------
  //
  // Modelled on the domain-rules pair above, with one difference that is easy
  // to get wrong: namespace lists must PRESERVE the empty string. The default
  // Pinecone namespace is literally "", so the `toList` used above — which
  // drops blanks, correctly, for a hostname — would delete that entry on every
  // save and the user would watch their own checkbox un-tick itself. Both
  // normalisers come from the connector so this route cannot write its own.

  // ---- Shared access rules (src/accessRules) ----
  // One dialog and one route pair for every connector listed in
  // src/accessRules/registry.ts. Each connector's spec says which fields exist
  // and validates them; enforcement lives next to that connector's tools.
  app.get('/api/connector-rules/specs', requireAuth, async (_req, res) => {
    const { allPublicRulesSpecs } = await import('../accessRules/registry.js');
    res.json({ specs: allPublicRulesSpecs() });
  });

  /** The caller's connection with a shared rules spec, or a 404 that does not say which part failed. */
  async function ownedRulesConnection(req: AuthenticatedRequest, res: express.Response) {
    const user = await resolveSessionUser((req as any).session);
    if (!user?.id) { res.status(401).json({ error: 'Not authenticated' }); return null; }
    const connection = await getMcpConnectionByInstanceId(req.params.instanceId as string);
    const { rulesSpecFor } = await import('../accessRules/registry.js');
    const spec = connection && connection.userId === user.id ? rulesSpecFor(connection.mcpSlug) : undefined;
    if (!connection || !spec) {
      res.status(404).json({ error: 'Connection not found' });
      return null;
    }
    return { user, connection, spec };
  }

  app.get('/api/instances/:instanceId/connector-rules', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const owned = await ownedRulesConnection(req, res);
      if (!owned) return;
      const { publicSpec, rulesForDisplay } = await import('../accessRules/spec.js');
      res.json({
        spec: publicSpec(owned.spec),
        currentRules: rulesForDisplay(owned.spec, (owned.connection.providerTokens as any)?.accessRules),
      });
    } catch (err) {
      console.error('[connector-rules] load error:', (err as Error)?.message);
      res.status(500).json({ error: 'Failed to load access rules' });
    }
  });

  app.post('/api/instances/:instanceId/connector-rules', requireAuth, express.json(), async (req: AuthenticatedRequest, res) => {
    try {
      // Ownership before validation, as for the other rules routes: a bad
      // value from someone probing another user's instance id gets the same
      // 404 as a missing one.
      const owned = await ownedRulesConnection(req, res);
      if (!owned) return;
      const { normalizeRules } = await import('../accessRules/spec.js');
      const result = normalizeRules(owned.spec, (req.body as { accessRules?: unknown })?.accessRules);
      if (!result.ok) { res.status(400).json({ error: result.error }); return; }

      const instanceId = req.params.instanceId as string;
      const { patchMcpInstanceProviderTokens } = await import('../mcpConnectionStore.js');
      // Nothing set deletes the key: a stored {} is non-empty and would
      // survive every reconnect merge (PRESERVED_ON_RECONNECT).
      const written = await patchMcpInstanceProviderTokens(instanceId, { accessRules: result.rules ?? undefined });
      if (!written) { res.status(404).json({ error: 'Connection not found' }); return; }

      // The tools re-read rules on every call, but the session is memoised
      // per instance with no TTL; drop it so nothing stale outlives a save.
      const { clearMcpSessionCache } = await import('../userSession.js');
      clearMcpSessionCache(owned.user.apiKey, instanceId);

      const summary = result.rules
        ? Object.entries(result.rules).map(([k, v]) => `${k}=${Array.isArray(v) ? v.length : v}`).join(' ')
        : 'cleared';
      console.error(`User ${owned.user.id} updated ${owned.spec.label} access rules for ${instanceId}: ${summary}`);
      res.json({ success: true });
    } catch (err) {
      console.error('[connector-rules] save error:', (err as Error)?.message);
      res.status(500).json({ error: 'Failed to save access rules' });
    }
  });

  app.get('/api/instances/:instanceId/pinecone-rules', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const owned = await ownedConnection(req, res, 'pinecone', 'Pinecone');
      if (!owned) return;
      const rules = (owned.connection.providerTokens as any)?.accessRules;
      // Absent rules are reported as empty lists and readOnly false, and the
      // UI says what empty means. They are NOT written back as defaults: a
      // stored empty object is a non-empty value that survives every reconnect
      // merge.
      res.json({
        currentRules: {
          allowedIndexes: rules?.allowedIndexes || [],
          blockedIndexes: rules?.blockedIndexes || [],
          allowedNamespaces: rules?.allowedNamespaces || [],
          blockedNamespaces: rules?.blockedNamespaces || [],
          readOnly: Boolean(rules?.readOnly),
        },
      });
    } catch (err) {
      console.error('[pinecone-rules] error:', err);
      res.status(500).json({ error: 'Failed to load Pinecone access rules' });
    }
  });

  app.post('/api/instances/:instanceId/pinecone-rules', requireAuth, express.json(), async (req: AuthenticatedRequest, res) => {
    try {
      const instanceId = req.params.instanceId as string;
      const { accessRules } = req.body as { accessRules?: any };
      if (!accessRules) {
        res.status(400).json({ error: 'accessRules object is required' });
        return;
      }

      // Ownership BEFORE validation. Nothing is written either way, but
      // validating first lets an authenticated caller probing someone else's
      // instanceId tell a real connection from an absent one by the shape of
      // the rejection (400 on a bad pattern vs 404) — the same reason
      // ownedConnection answers one 404 for both "no such instance" and
      // "not yours".
      const owned = await ownedConnection(req, res, 'pinecone', 'Pinecone');
      if (!owned) return;

      // Validated and normalised with the connector's own helpers, not copies:
      // a pattern the dashboard accepts but the matcher cannot match would
      // read as a saved rule that silently does nothing.
      const { toIndexList, toNamespaceList, validateIndexPattern, validateNamespacePattern } =
        await import('../pinecone/accessRules.js');

      const allowedIndexes = toIndexList(accessRules.allowedIndexes);
      const blockedIndexes = toIndexList(accessRules.blockedIndexes);
      const allowedNamespaces = toNamespaceList(accessRules.allowedNamespaces);
      const blockedNamespaces = toNamespaceList(accessRules.blockedNamespaces);
      const readOnly = Boolean(accessRules.readOnly);

      for (const pattern of [...allowedIndexes, ...blockedIndexes]) {
        const problem = validateIndexPattern(pattern);
        if (problem) { res.status(400).json({ error: problem }); return; }
      }
      for (const pattern of [...allowedNamespaces, ...blockedNamespaces]) {
        const problem = validateNamespacePattern(pattern);
        if (problem) { res.status(400).json({ error: problem }); return; }
      }

      const { updateMcpInstanceProviderTokens } = await import('../mcpConnectionStore.js');
      // Spread, because updateMcpInstanceProviderTokens replaces the whole
      // provider_tokens column — a bare { accessRules } would drop the API key.
      const updatedTokens = {
        ...(owned.connection.providerTokens as any),
        accessRules: { allowedIndexes, blockedIndexes, allowedNamespaces, blockedNamespaces, readOnly },
      };
      await updateMcpInstanceProviderTokens(instanceId, updatedTokens);

      // Mandatory, not hygiene: the tools re-read rules per call, but the
      // SESSION is memoised by `${apiKey}:${instanceId}` with no TTL.
      const { clearMcpSessionCache } = await import('../userSession.js');
      clearMcpSessionCache(owned.user.apiKey, instanceId);

      console.error(`User ${owned.user.id} updated Pinecone access rules for ${instanceId}: ${allowedIndexes.length} allowed indexes, ${blockedIndexes.length} blocked, ${allowedNamespaces.length} allowed namespaces, readOnly=${readOnly}`);
      res.json({ success: true });
    } catch (err) {
      console.error('[pinecone-rules] error:', err);
      res.status(500).json({ error: 'Failed to save Pinecone access rules' });
    }
  });

  // GitHub Access Rules: which owners (organizations or users) one GitHub
  // connector may reach. Its own route pair for the same reason as the domain
  // rules above — the rule model shares nothing with Slack's but the write.
  // Enforcement is in src/github/accessRules.ts; it re-reads the stored rules
  // on every call, so nothing here needs to invalidate a session.

  app.get('/api/instances/:instanceId/github-access-rules', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const owned = await ownedConnection(req, res, 'github', 'GitHub');
      if (!owned) return;
      const rules = (owned.connection.providerTokens as any)?.accessRules;
      const { createGitHubSession } = await import('../userSession.js');
      const { maybeRefreshGitHubToken, getGitHubClient, describeGitHubError } = await import('../github/apiHelpers.js');
      const { discoverGitHubOwners, oauthAppApprovalUrl } = await import('../github/ownerDiscovery.js');
      const session = createGitHubSession(owned.user, owned.connection);
      await maybeRefreshGitHubToken(session, REST_PROVIDER_LOG);
      let discovery;
      try {
        // Unrestricted on purpose: the list must show what the rules could
        // allow, not only what they already do.
        discovery = await discoverGitHubOwners(getGitHubClient(session), { savedOwners: rules?.allowedOwners });
      } catch (err) {
        res.status(502).json({ error: `Could not list this account's organizations: ${describeGitHubError(err)}` });
        return;
      }
      // currentRules null means "no owner restriction" and is reported as
      // such, not as an empty list — an empty list would read as "reaches
      // nothing". It stays owner-only (null when only the repository list or
      // read-only is set): a dashboard tab loaded before those rules existed
      // reads a non-null currentRules as "Only the ticked ones".
      const { githubPolicyFromRules } = await import('../github/accessRules.js');
      const policy = githubPolicyFromRules(rules);
      res.json({
        ...discovery,
        currentRules: policy.owners ? { allowedOwners: [...policy.owners] } : null,
        repoRules: { allowedRepos: policy.repos ? [...policy.repos] : [], readOnly: policy.readOnly },
        // Null without an OAuth App configured. A connection made by pasting a
        // token is not governed by the app, which the dialog wording allows for.
        approvalUrl: oauthAppApprovalUrl(),
      });
    } catch (err) {
      console.error('[github-access-rules] error:', err);
      res.status(500).json({ error: 'Failed to load GitHub access rules' });
    }
  });

  /**
   * The rules with the connected account added (see includeConnectedAccount).
   * Answers 502 itself and returns undefined when GitHub cannot say who the
   * account is: saving without it would store the incoherent policy this
   * exists to prevent.
   */
  async function githubRulesWithConnectedAccount(
    owned: { user: any; connection: any },
    rules: import('../github/accessRules.js').GitHubAccessRules,
    res: express.Response,
  ): Promise<import('../github/accessRules.js').GitHubAccessRules | undefined> {
    if (!rules.allowedOwners) return rules; // no owner rule: nothing to add, no GitHub call
    const { createGitHubSession } = await import('../userSession.js');
    const { maybeRefreshGitHubToken, getGitHubClient, describeGitHubError } = await import('../github/apiHelpers.js');
    const { includeConnectedAccount } = await import('../github/accessRules.js');
    try {
      const session = createGitHubSession(owned.user, owned.connection);
      await maybeRefreshGitHubToken(session, REST_PROVIDER_LOG);
      return await includeConnectedAccount(rules, getGitHubClient(session));
    } catch (err) {
      res.status(502).json({ error: `Rules not saved: could not confirm the connected GitHub account. ${describeGitHubError(err)}` });
      return undefined;
    }
  }

  app.post('/api/instances/:instanceId/github-access-rules', requireAuth, express.json(), async (req: AuthenticatedRequest, res) => {
    try {
      const { parseGitHubAccessRulesBody, reposOutsideOwners } = await import('../github/accessRules.js');
      const accessRules = (req.body as { accessRules?: unknown }).accessRules;
      // Shape errors before the ownership lookup, as before; the merge over the
      // stored rules (absent keys keep their value) needs the connection.
      const shape = parseGitHubAccessRulesBody(accessRules);
      if (!shape.ok) { res.status(400).json({ error: shape.error }); return; }

      const owned = await ownedConnection(req, res, 'github', 'GitHub');
      if (!owned) return;
      const parsed = parseGitHubAccessRulesBody(accessRules, (owned.connection.providerTokens as any)?.accessRules);
      if (!parsed.ok) { res.status(400).json({ error: parsed.error }); return; }
      const rules = parsed.rules && await githubRulesWithConnectedAccount(owned, parsed.rules, res);
      if (rules === undefined) return;
      const unreachable = rules ? reposOutsideOwners(rules) : [];
      if (unreachable.length) {
        res.status(400).json({
          error: `${unreachable.join(', ')} ${unreachable.length === 1 ? 'belongs' : 'belong'} to an owner the organization rules do not allow, so ${unreachable.length === 1 ? 'it' : 'they'} could never be reached. Allow the owner too, or remove the repository.`,
        });
        return;
      }
      const { updateMcpInstanceProviderTokens } = await import('../mcpConnectionStore.js');
      // Spread, because the store replaces provider_tokens whole. Removing the
      // restriction deletes the key rather than storing an empty object: the
      // reconnect merge keeps any non-empty accessRules, so `{}` would survive
      // and mean "allow nothing" on the next refresh.
      const instanceId = owned.connection.instanceId;
      const rest = { ...(owned.connection.providerTokens as any) };
      delete rest.accessRules;
      await updateMcpInstanceProviderTokens(instanceId, rules ? { ...rest, accessRules: rules } : rest);

      const change = rules
        ? 'limited GitHub ' + instanceId + ' to ' + (rules.allowedOwners ? rules.allowedOwners.length : 'all') + ' owner(s), '
          + (rules.allowedRepos ? rules.allowedRepos.length : 'all') + ' repo(s), readOnly=' + (rules.readOnly === true)
        : 'removed GitHub access rules for ' + instanceId;
      console.error(`User ${owned.user.id} ${change}`);
      res.json({ success: true, accessRules: rules });
    } catch (err) {
      console.error('[github-access-rules] error:', err);
      res.status(500).json({ error: 'Failed to save GitHub access rules' });
    }
  });

  // GET /api/instances/:instanceId/users/search - Search workspace users for blacklist
  const userListCache = new Map<string, { members: any[]; expiresAt: number }>();

  app.get('/api/instances/:instanceId/users/search', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const instanceId = req.params.instanceId as string;
      const query = ((req.query.q as string) || '').toLowerCase().trim();
      if (!query) { res.json({ users: [] }); return; }

      const user = await resolveSessionUser((req as any).session);
      if (!user?.id) { res.status(401).json({ error: 'Not authenticated' }); return; }

      const connection = await getMcpConnectionByInstanceId(instanceId);
      if (!connection || connection.userId !== user.id || connection.provider !== 'slack') {
        res.status(404).json({ error: 'Slack connection not found' });
        return;
      }

      const accessToken = (connection.providerTokens as any)?.access_token;
      if (!accessToken) { res.status(400).json({ error: 'No Slack token found' }); return; }

      // Cache full user list per instance (5 min TTL)
      let allMembers: any[];
      const cached = userListCache.get(instanceId);
      if (cached && cached.expiresAt > Date.now()) {
        allMembers = cached.members;
      } else {
        const { SlackClient } = await import('../slack/apiHelpers.js');
        const client = new SlackClient(accessToken);
        allMembers = [];
        const seenIds = new Set<string>();

        // 1. Workspace members from users.list
        try {
          let cursor: string | undefined;
          do {
            const result = await client.usersList(cursor);
            for (const m of result.members) {
              if (m.deleted || m.is_bot) continue;
              seenIds.add(m.id);
              allMembers.push({
                id: m.id,
                name: m.name,
                real_name: m.real_name,
                team_id: m.team_id,
                avatar: m.profile?.image_48 || null,
                display_name: m.profile?.display_name || '',
              });
            }
            cursor = result.response_metadata?.next_cursor || undefined;
          } while (cursor);
        } catch (listErr) {
          console.error('[users/search] users.list failed:', (listErr as any)?.message);
        }

        // 2. External users from DM conversations (non-fatal — may lack im:read scope)
        try {
          let dmCursor: string | undefined;
          const externalUserIds: string[] = [];
          do {
            const dmResult = await client.conversationsList(dmCursor, 'im');
            for (const ch of dmResult.channels) {
              if (ch.user && !seenIds.has(ch.user)) {
                externalUserIds.push(ch.user);
                seenIds.add(ch.user);
              }
            }
            dmCursor = dmResult.response_metadata?.next_cursor || undefined;
          } while (dmCursor);

          // Resolve external user details
          await Promise.all(externalUserIds.slice(0, 50).map(async (uid) => {
            try {
              const { user: u } = await client.usersInfo(uid);
              if (u.is_bot || (u as any).is_app_user) return;
              allMembers.push({
                id: u.id,
                name: u.name,
                real_name: u.real_name,
                team_id: u.team_id || '',
                avatar: u.profile?.image_48 || null,
                display_name: u.profile?.display_name || '',
              });
            } catch { /* skip */ }
          }));
        } catch (dmErr) {
          console.error('[users/search] DM user discovery failed (may need im:read scope):', (dmErr as any)?.message);
        }

        // 3. Members from group DMs (mpim) — surfaces users you interact with in group chats
        try {
          let mpimCursor: string | undefined;
          const mpimMemberIds: string[] = [];
          do {
            const mpimResult = await client.conversationsList(mpimCursor, 'mpim');
            for (const ch of mpimResult.channels) {
              try {
                const { members } = await client.conversationsMembers(ch.id);
                for (const uid of members) {
                  if (!seenIds.has(uid)) {
                    mpimMemberIds.push(uid);
                    seenIds.add(uid);
                  }
                }
              } catch { /* skip */ }
            }
            mpimCursor = mpimResult.response_metadata?.next_cursor || undefined;
          } while (mpimCursor);

          await Promise.all(mpimMemberIds.slice(0, 50).map(async (uid) => {
            try {
              const { user: u } = await client.usersInfo(uid);
              if (u.is_bot || (u as any).is_app_user) return;
              allMembers.push({
                id: u.id,
                name: u.name,
                real_name: u.real_name,
                team_id: u.team_id || '',
                avatar: u.profile?.image_48 || null,
                display_name: u.profile?.display_name || '',
              });
            } catch { /* skip */ }
          }));
        } catch (mpimErr) {
          console.error('[users/search] Group DM member discovery failed:', (mpimErr as any)?.message);
        }

        userListCache.set(instanceId, { members: allMembers, expiresAt: Date.now() + 5 * 60 * 1000 });
      }

      // Filter by query
      const matches = allMembers
        .filter(m =>
          (m.name || '').toLowerCase().includes(query) ||
          (m.real_name || '').toLowerCase().includes(query) ||
          (m.display_name || '').toLowerCase().includes(query)
        )
        .slice(0, 20);

      res.json({ users: matches });
    } catch (err) {
      console.error('[users/search] error:', err);
      res.status(500).json({ error: 'Failed to search users' });
    }
  });

  // POST /api/disconnect/:mcpSlug - Disconnect an MCP
  app.post('/api/disconnect/:mcpSlug', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const mcpSlug = req.params.mcpSlug as string;

      // Get user from session
      const user = await resolveSessionUser(req.session);
      if (!user?.id) {
        res.clearCookie('session');
        res.status(401).json({ error: 'Session invalid' });
        return;
      }

      const disconnected = await disconnectMcp(user.id, mcpSlug);
      if (!disconnected) {
        res.status(404).json({ error: 'Connection not found' });
        return;
      }

      console.error(`User ${user.id} disconnected MCP: ${mcpSlug}`);
      res.json({ success: true });
    } catch (err: any) {
      console.error('Disconnect error:', err);
      res.status(500).json({ error: 'Failed to disconnect' });
    }
  });

  // API endpoint to get current user info (protected)
  app.get('/api/me', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      await loadUsers();

      // Get user from session - handle old sessions that might not have googleId
      const user = await resolveSessionUser(req.session);
      if (!user) {
        console.error('/api/me: session resolved to no account, clearing session');
        res.clearCookie('session');
        res.status(401).json({ error: 'Session invalid, please sign in again' });
        return;
      }

      // Get user's MCP connections
      const connections = user.id ? await getUserConnectedMcps(user.id) : [];

      // Auto-migrate old instance names that still contain " MCP"
      for (const c of connections) {
        if (c.instanceName && c.instanceName.includes(' MCP')) {
          const serviceName = c.instanceName.replace(' MCP', '').trim();
          const identifier = c.googleEmail || c.providerEmail;
          const newName = identifier ? `${serviceName} (${identifier})` : serviceName;
          if (newName !== c.instanceName) {
            await updateMcpInstanceName(c.instanceId, newName);
            c.instanceName = newName;
          }
        }
      }

      const disabledMcps = await disabledMcpSlugs();
      res.json({
        email: user.email,
        name: user.name,
        apiKey: user.apiKey,
        authMethod: user.authMethod,
        isAdmin: isAdminEmail(user.email),
        connections: connections.map(c => ({
          mcpSlug: c.mcpSlug,
          // The connection is kept but refused while the admin has it off.
          disabledByAdmin: disabledMcps.has(c.mcpSlug),
          instanceId: c.instanceId,
          instanceName: c.instanceName,
          googleEmail: c.googleEmail || c.providerEmail,
          connectedAt: c.connectedAt,
          provider: c.provider || 'google',
          // A credential reset deleted its credential; refused until reconnected.
          reconnectRequired: c.reconnectRequired === true,
          // Outline stores its real (possibly expiring) OAuth token in
          // providerTokens, not googleTokens — feed the right object so the
          // dashboard reflects OAuth expiry/refresh state.
          tokenStatus: computeTokenStatus(
            c.provider === 'outline'
              ? (c.providerTokens as { refresh_token?: string; expiry_date?: number } | undefined)
              : c.googleTokens,
            c.provider,
          ),
        })),
      });
    } catch (err: any) {
      console.error('Error fetching user:', err);
      res.status(500).json({ error: 'Failed to fetch user data' });
    }
  });

  // API endpoint to get user's MCP connections
  app.get('/api/me/connections', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      // Get user from session
      const user = await resolveSessionUser(req.session);
      if (!user?.id) {
        res.clearCookie('session');
        res.status(401).json({ error: 'Session invalid' });
        return;
      }

      const connections = await getUserConnectedMcps(user.id);

      res.json({
        connections: connections.map(c => ({
          mcpSlug: c.mcpSlug,
          connectedAt: c.connectedAt,
        })),
      });
    } catch (err: any) {
      console.error('Error fetching connections:', err);
      res.status(500).json({ error: 'Failed to fetch connections' });
    }
  });

  /**
   * Does this connection's credential still work?
   *
   * The dashboard asks per row and offers Reconnect only on 'reauth'. It is a
   * separate call rather than a field on /api/me on purpose: this makes a live
   * request to the provider, and folding it into the page load would make the
   * whole dashboard wait on the slowest third party.
   *
   * Cached briefly so re-rendering, a second tab, or an F5 does not re-probe
   * every provider. The cache is dropped whenever credentials are replaced, so
   * a successful reconnect hides the button immediately instead of leaving it
   * up for the rest of the TTL — which is the whole complaint this answers.
   */
  app.get('/api/me/connections/:instanceId/health', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const user = await resolveSessionUser(req.session);
      if (!user?.id) {
        res.status(401).json({ error: 'Not authenticated' });
        return;
      }

      const instanceId = String(req.params.instanceId);
      const connection = await getMcpConnectionByInstanceId(instanceId);
      if (!connection || connection.userId !== user.id) {
        res.status(404).json({ error: 'Instance not found' });
        return;
      }
      // Its credential was deleted by a credential reset: nothing to probe.
      if (connection.reconnectRequired) {
        res.json({ state: 'reauth', reconnectRequired: true });
        return;
      }

      const cached = await readConnectionHealthCache(instanceId);
      if (cached) {
        res.json({ ...cached, cached: true });
        return;
      }

      const mcp = await getMcpCatalog(connection.mcpSlug);
      let clientId: string | null = mcp?.googleClientId || null;
      let clientSecret: string | null = mcp?.googleClientSecret || null;
      if ((connection.provider || 'google') === 'google' && (!clientId || !clientSecret)) {
        try {
          const global = await loadClientCredentials();
          clientId = clientId || global.client_id;
          clientSecret = clientSecret || global.client_secret;
        } catch {
          // Leave them null; the probe reports 'unknown' rather than guessing.
        }
      }

      // oauthScopes is what the catalog asks for TODAY; the stored grant may
      // predate an addition to it. Passing it is what lets the probe answer
      // "this credential works but is narrower than the tools now need",
      // which no stored field can reveal.
      const health = await checkConnectionHealth(connection, {
        clientId, clientSecret, expectedScopes: mcp?.oauthScopes || null,
      });
      await writeConnectionHealthCache(instanceId, health);
      res.json({ ...health, cached: false });
    } catch (err: any) {
      console.error('[connection-health] error:', err);
      // Never a 500 into the dashboard's per-row fetch: an error here must read
      // as "could not tell", not as a broken connection.
      res.json({ state: 'unknown', reason: 'Health check failed.' });
    }
  });

  // API endpoint to get user's MCP instances (new multi-instance API)
  app.get('/api/me/instances', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const user = await resolveSessionUser(req.session);
      if (!user?.id) {
        res.clearCookie('session');
        res.status(401).json({ error: 'Session invalid' });
        return;
      }

      const connections = await getUserConnectedMcps(user.id);

      res.json({
        instances: connections.map(c => ({
          instanceId: c.instanceId,
          instanceName: c.instanceName,
          mcpSlug: c.mcpSlug,
          googleEmail: c.googleEmail,
          connectedAt: c.connectedAt,
        })),
      });
    } catch (err: any) {
      console.error('Error fetching instances:', err);
      res.status(500).json({ error: 'Failed to fetch instances' });
    }
  });

  // PATCH /api/instances/:instanceId - Update instance name
  app.patch('/api/instances/:instanceId', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const instanceId = req.params.instanceId as string;
      const { name } = req.body;

      if (!name || typeof name !== 'string' || name.trim().length === 0) {
        res.status(400).json({ error: 'Name is required' });
        return;
      }

      const user = await resolveSessionUser(req.session);
      if (!user?.id) {
        res.clearCookie('session');
        res.status(401).json({ error: 'Session invalid' });
        return;
      }

      // Verify user owns this instance
      const connection = await getMcpConnectionByInstanceId(instanceId);
      if (!connection) {
        res.status(404).json({ error: 'Instance not found' });
        return;
      }
      if (connection.userId !== user.id) {
        res.status(403).json({ error: 'Access denied' });
        return;
      }

      const updated = await updateMcpInstanceName(instanceId, name.trim());
      if (!updated) {
        res.status(404).json({ error: 'Instance not found' });
        return;
      }

      console.error(`User ${user.id} renamed instance ${instanceId} to "${name.trim()}"`);
      res.json({ success: true, instanceId, name: name.trim() });
    } catch (err: any) {
      console.error('Error updating instance:', err);
      res.status(500).json({ error: 'Failed to update instance' });
    }
  });

  // DELETE /api/instances/:instanceId - Delete an instance
  app.delete('/api/instances/:instanceId', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const instanceId = req.params.instanceId as string;

      const user = await resolveSessionUser(req.session);
      if (!user?.id) {
        res.clearCookie('session');
        res.status(401).json({ error: 'Session invalid' });
        return;
      }

      // Verify user owns this instance
      const connection = await getMcpConnectionByInstanceId(instanceId);
      if (!connection) {
        res.status(404).json({ error: 'Instance not found' });
        return;
      }
      if (connection.userId !== user.id) {
        res.status(403).json({ error: 'Access denied' });
        return;
      }

      // Revoke on GitHub before the token is thrown away — afterwards there is
      // nothing left to revoke with. Best-effort: a failure is reported, and
      // never blocks the delete the user asked for.
      let githubRevoke: { outcome: string; message: string } | undefined;
      if (connection.provider === 'github') {
        const { revokeGitHubConnection } = await import('../github/revoke.js');
        githubRevoke = await revokeGitHubConnection(connection, await getUserConnectedMcps(user.id));
        console.error(`[github-revoke] delete ${instanceId}: ${githubRevoke.outcome}`);
      }

      const deleted = await disconnectMcpInstance(instanceId);
      if (!deleted) {
        res.status(404).json({ error: 'Instance not found' });
        return;
      }

      console.error(`User ${user.id} deleted instance ${instanceId}`);
      res.json({ success: true, ...(githubRevoke ? { githubRevoke } : {}) });
    } catch (err: any) {
      console.error('Error deleting instance:', err);
      res.status(500).json({ error: 'Failed to delete instance' });
    }
  });

  // Regenerate API key endpoint (protected)
  app.post('/api/regenerate-key', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const current = await resolveSessionUser(req.session);
      if (!current?.id) {
        res.clearCookie('session');
        res.status(401).json({ error: 'Session invalid' });
        return;
      }

      // A key rotation is the "sign everything out" button: OAuth clients
      // lose their tokens too, not only scripts holding the old key. Revoked
      // first, so a failure leaves the key unchanged and the 500 below true.
      // (Auth codes issued before the rotation are refused at the exchange:
      // they carry the old key's fingerprint, oauthServer.ts.)
      await revokeAllOAuthTokensForUser(current.id);
      // Rotate by user id, not google_id: that column is NULL for
      // email+password accounts, so the googleId-keyed rotation matched zero
      // rows and reported "user not found" on a perfectly valid account.
      const user = await regenerateApiKeyByUserId(current.id);
      if (!user) {
        res.status(404).json({ error: 'User not found' });
        return;
      }
      console.error(`API key regenerated for user: ${user.email} (new key: ${user.apiKey.substring(0, 8)}...)`);
      res.json({ apiKey: user.apiKey });
    } catch (err: any) {
      console.error('Error regenerating API key:', err);
      res.status(500).json({ error: 'Failed to regenerate API key' });
    }
  });

  // OAuth clients (Claude, ChatGPT, ...) holding live tokens for this user.
  app.get('/api/oauth/clients', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const current = await resolveSessionUser(req.session);
      if (!current?.id) {
        res.status(401).json({ error: 'Session invalid' });
        return;
      }
      res.json({ clients: await listOAuthClients(current.id) });
    } catch (err: any) {
      console.error('Error listing OAuth clients:', err);
      res.status(500).json({ error: 'Failed to list connected apps' });
    }
  });

  // Disconnect one OAuth client: its access and refresh tokens stop working
  // at once; every other client and the dashboard API key are untouched.
  app.post('/api/oauth/clients/:clientId/revoke', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const current = await resolveSessionUser(req.session);
      if (!current?.id) {
        res.status(401).json({ error: 'Session invalid' });
        return;
      }
      const clientId = String(req.params.clientId);
      const revoked = await revokeOAuthClient(current.id, clientId);
      if (revoked === 0) {
        res.status(404).json({ error: 'No connected app with that id' });
        return;
      }
      console.error(`[oauth] User ${current.id} revoked client ${clientId} (${revoked} tokens)`);
      res.json({ revoked: true, tokens: revoked });
    } catch (err: any) {
      console.error('Error revoking OAuth client:', err);
      res.status(500).json({ error: 'Failed to disconnect the app' });
    }
  });

  // Logout endpoint
  app.post('/api/logout', async (req: AuthenticatedRequest, res) => {
    const sessionId = req.signedCookies?.session;
    if (sessionId) {
      await deleteSession(sessionId);
    }
    res.clearCookie('session');
    res.json({ success: true });
  });

  // === Admin ===

  async function requireAdmin(
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    await new Promise<void>((resolve) => {
      requireAuth(req, res, () => resolve());
    });
    if (res.headersSent) return;

    const user = await resolveSessionUser(req.session);
    if (!user) {
      res.status(401).json({ error: 'Not authenticated' });
      return;
    }
    if (!isAdminEmail(user.email)) {
      res.status(403).json({ error: 'Access denied' });
      return;
    }
    // Who made a change, for the routes that record it (adminSettingsRoutes).
    res.locals.adminEmail = user.email;
    next();
  }

  app.get('/admin', (_req, res) => {
    res.sendFile(path.join(publicDir, 'admin.html'));
  });

  app.get('/api/admin/users', requireAdmin, async (_req: AuthenticatedRequest, res) => {
    try {
      const usersWithConnections = await listUsersWithConnections();
      res.json({ users: usersWithConnections });
    } catch (err: any) {
      console.error('Error fetching admin users:', err);
      res.status(500).json({ error: 'Failed to fetch users' });
    }
  });

  // Usage analytics for the Usage tab (src/usage/adminUsageRoutes.ts).
  registerAdminUsageRoutes(app, requireAdmin);
  registerAdminSettingsRoutes(app, requireAdmin);

  // === Internal API (GitHub Actions → app server) ===

  function requireInternalApiKey(req: Request, res: Response, next: NextFunction) {
    const internalKey = process.env.INTERNAL_API_KEY;
    if (!internalKey) { res.status(503).json({ error: 'Internal API not configured' }); return; }
    const auth = req.headers.authorization;
    if (!auth || auth !== `Bearer ${internalKey}`) {
      res.status(401).json({ error: 'Invalid internal API key' });
      return;
    }
    next();
  }

  // Send release notification emails to all users via an admin's Gmail connection
  // Pass { test: true } in the body to send only to test addresses instead of all users
  app.post('/api/internal/release-notify', requireInternalApiKey, async (req: Request, res: Response) => {
    const { subject, body, test } = req.body;
    if (!subject || !body) {
      res.status(400).json({ error: 'subject and body are required' });
      return;
    }
    try {
      // Find an admin user with a Gmail connection to send from
      const allUsers = await getAllUsers();
      const adminUser = allUsers.find(u => isAdminEmail(u.email));
      if (!adminUser || !adminUser.id) {
        res.status(503).json({ error: 'No admin user found for sending emails' });
        return;
      }

      const adminConnections = await getUserConnectedMcps(adminUser.id);
      const gmailConnection = adminConnections.find(c => c.mcpSlug === 'google-gmail');
      if (!gmailConnection) {
        res.status(503).json({ error: 'Admin user has no Gmail connection' });
        return;
      }

      const { client_id, client_secret } = await loadClientCredentials();
      const session = createUserSessionFromConnection(adminUser as UserRecord, gmailConnection, client_id, client_secret);

      const TEST_EMAILS = ['evgen@boarlabs.xyz', 'eugeneovchinnikov2006@gmail.com'];

      // When test mode is enabled, send only to test addresses
      const recipients = test
        ? TEST_EMAILS
        : allUsers.map(u => u.email).filter(Boolean);

      if (recipients.length === 0) {
        res.json({ sent: 0, failed: 0, message: 'No recipients found' });
        return;
      }

      // Send in BCC batches of 50
      const BATCH_SIZE = 50;
      let sent = 0;
      let failed = 0;

      for (let i = 0; i < recipients.length; i += BATCH_SIZE) {
        const batch = recipients.slice(i, i + BATCH_SIZE);
        try {
          const { createRawEmail } = await import('../google-gmail/apiHelpers.js');
          const raw = createRawEmail(adminUser.email, subject, body, {
            bcc: batch.join(', '),
            isHtml: true,
          });
          await session.googleGmail.users.messages.send({ userId: 'me', requestBody: { raw } });
          sent += batch.length;
        } catch (err: any) {
          console.error(`[release-notify] Failed to send batch ${i}:`, err.message);
          failed += batch.length;
        }
      }

      res.json({ sent, failed });
    } catch (err: any) {
      console.error('[release-notify] Error:', err);
      res.status(500).json({ error: 'Failed to send release notifications' });
    }
  });

  // === MCP Catalog API (public endpoints) ===

  // Catalogs only administrators may see (ADMIN_ONLY_MCPS). is_active is
  // global, so the filter is per request: the dashboard's same-origin fetch
  // carries the session cookie, while the public integrations page and
  // anonymous callers do not.
  /** True only for a request with a live dashboard session belonging to an admin. Never throws. */
  async function requestIsAdmin(req: Request): Promise<boolean> {
    try {
      const sessionId = (req as any).signedCookies?.session;
      if (!sessionId) return false;
      const session = await getSession(sessionId);
      if (!session || session.expiresAt < Date.now()) return false;
      const user = await resolveSessionUser(session);
      return isAdminEmail(user?.email);
    } catch {
      return false;
    }
  }

  // GET /api/v1/catalogs - List all active MCPs
  app.get('/api/v1/catalogs', async (req, res) => {
    try {
      console.error('[/api/v1/catalogs] Fetching catalogs...');
      const isAdmin = await requestIsAdmin(req);
      const disabled = await disabledMcpSlugs();
      const catalogs = (await listMcpCatalogs())
        .filter((c) => !disabled.has(c.slug))
        .filter((c) => isAdmin || !ADMIN_ONLY_MCPS.has(c.slug));
      console.error(`[/api/v1/catalogs] Found ${catalogs.length} catalogs`);
      res.json({
        catalogs: catalogs.map(c => {
          const provider = c.provider || 'google';
          return {
            slug: c.slug,
            name: c.name,
            description: c.description,
            iconUrl: c.iconUrl,
            mcpUrl: c.mcpUrl,
            provider,
            scopes: computeEffectiveScopes(provider, c.oauthScopes, c.scopes),
            // Non-empty only when this connector has an OAuth authorize endpoint
            // configured (e.g. Outline once OUTLINE_CLIENT_ID/SECRET/BASE_URL are
            // set). The dashboard uses it to offer the OAuth "Connect" flow
            // instead of the paste-token form for otherwise token-based providers.
            oauthAuthorizationUrl: c.oauthAuthorizationUrl || null,
            samplePrompts: SAMPLE_PROMPTS[c.slug] || [],
          };
        }),
      });
    } catch (err: any) {
      console.error('[/api/v1/catalogs] Error:', err);
      res.status(500).json({ error: 'Failed to list catalogs' });
    }
  });

  // GET /api/v1/catalogs/:slug - Get single MCP details
  app.get('/api/v1/catalogs/:slug', async (req, res) => {
    try {
      const catalog = await getMcpCatalog(req.params.slug);
      if (!catalog || (await isMcpDisabled(catalog.slug)) || (ADMIN_ONLY_MCPS.has(catalog.slug) && !(await requestIsAdmin(req)))) {
        res.status(404).json({ error: 'Catalog not found' });
        return;
      }
      res.json({
        slug: catalog.slug,
        name: catalog.name,
        description: catalog.description,
        iconUrl: catalog.iconUrl,
        mcpUrl: catalog.mcpUrl,
        provider: catalog.provider || 'google',
      });
    } catch (err: any) {
      console.error('Error getting catalog:', err);
      res.status(500).json({ error: 'Failed to get catalog' });
    }
  });
}

export function createWebApp(docsMcpPort: number, calendarMcpPort: number, sheetsMcpPort: number, gmailMcpPort?: number, slidesMcpPort?: number, driveMcpPort?: number, clickUpMcpPort?: number, slackBotMcpPort?: number, slackUserMcpPort?: number): express.Express {
  const app = express();
  app.set('trust proxy', true);

  // Cookie parser middleware
  app.use(cookieParser(COOKIE_SECRET));

  // Direct health check for Railway (must be before proxy)
  app.get('/health', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  // RFC 9728: OAuth Protected Resource Metadata
  registerOAuthProxy(app, BASE_URL, ALL_SCOPES);

  // Proxy MCP endpoints to internal FastMCP servers (JWT auth enforced before proxy)
  // The all-in-one mount prefix of each MCP, by catalog slug: '' is /mcp.
  const SLUG_BY_PREFIX: Record<string, string> = {
    '': 'google-docs', calendar: 'google-calendar', sheets: 'google-sheets', gmail: 'google-gmail',
    slides: 'google-slides', drive: 'google-drive', clickup: 'clickup', 'slack-bot': 'slack-bot', slack: 'slack',
  };

  function addMcpProxy(port: number, prefix?: string) {
    const opts: any = {
      target: `http://127.0.0.1:${port}`,
      changeOrigin: true,
      ws: true,
      // Disable proxy timeouts for long-lived SSE streams (default would kill after ~2min)
      proxyTimeout: 0,
      timeout: 0,
      // Prevent buffering of SSE events
      selfHandleResponse: false,
      on: {
        proxyRes: (proxyRes: any, req: any, res: any) => {
          // For SSE streams (GET /mcp or /sse), set headers to prevent intermediate
          // proxies (Cloudflare, Railway, nginx) from buffering or timing out
          if (req.method === 'GET' && (
            req.url?.includes('/mcp') || req.url?.includes('/sse')
          )) {
            res.setHeader('X-Accel-Buffering', 'no');
            res.setHeader('Cache-Control', 'no-cache, no-transform');
          }
        },
      },
    };
    const mount = prefix ? `/${prefix}` : '/mcp';
    if (prefix) {
      opts.pathFilter = [`/${prefix}`, `/${prefix}-sse`];
      const prefixSse = new RegExp(`^/${prefix}-sse`);
      const prefixMcp = new RegExp(`^/${prefix}`);
      opts.pathRewrite = (path: string) =>
        instancePathToQuery(path, mount).replace(prefixSse, '/sse').replace(prefixMcp, '/mcp');
    } else {
      opts.pathFilter = ['/mcp', '/sse'];
      opts.pathRewrite = (path: string) => instancePathToQuery(path, mount);
    }
    registerInstanceResourceMetadata(app, BASE_URL, ALL_SCOPES, mount);
    // Apply JWT auth middleware before proxying to internal MCP servers
    const paths = prefix ? [`/${prefix}`, `/${prefix}-sse`] : ['/mcp', '/sse'];
    app.use(paths, requireMcpEnabled(SLUG_BY_PREFIX[prefix ?? '']), resourceServerMiddleware);
    app.use(createProxyMiddleware(opts));
  }

  addMcpProxy(docsMcpPort);
  addMcpProxy(calendarMcpPort, 'calendar');
  addMcpProxy(sheetsMcpPort, 'sheets');
  if (gmailMcpPort) addMcpProxy(gmailMcpPort, 'gmail');
  if (slidesMcpPort) addMcpProxy(slidesMcpPort, 'slides');
  if (driveMcpPort) {
    addMcpProxy(driveMcpPort, 'drive');
    console.error(`   Drive MCP proxy:  /drive → 127.0.0.1:${driveMcpPort}`);
  }
  if (clickUpMcpPort) {
    addMcpProxy(clickUpMcpPort, 'clickup');
    console.error(`   ClickUp MCP proxy:  /clickup → 127.0.0.1:${clickUpMcpPort}`);
  }
  if (slackBotMcpPort) {
    addMcpProxy(slackBotMcpPort, 'slack-bot');
    console.error(`   Slack Bot MCP proxy: /slack-bot → 127.0.0.1:${slackBotMcpPort}`);
  }
  if (slackUserMcpPort) {
    addMcpProxy(slackUserMcpPort, 'slack');
    console.error(`   Slack MCP proxy:     /slack → 127.0.0.1:${slackUserMcpPort}`);
  }

  // Register all shared routes (auth, dashboard, connect, API, admin, catalogs)
  registerSharedRoutes(app);

  registerRestApiRoutes(app);

  registerNotFound(app);
  return app;
}

function registerRestApiRoutes(app: express.Express): void {
  // Usage analytics for the REST plane — before every route, so it sees each
  // response's final status. Records authenticated calls only.
  app.use('/api/v1', restUsageMiddleware);

  // === REST API for ChatGPT Integration ===

  /**
   * Resolve a Bearer token to a user record.
   * Tries JWT → API key (cheap local lookup) → opaque token (Auth0 /userinfo).
   */
  /**
   * `mintedInstanceId` is set only for a bearer from `mintRestBearerForCurl`:
   * the MCP instance whose session minted it.
   */
  async function resolveTokenToUser(token: string): Promise<{ user: UserRecord; mintedInstanceId?: string } | null> {
    // Try JWT
    if (looksLikeJwt(token)) {
      try {
        const payload = await validateJwt(token);
        const jwtUser = await mapJwtToUser(payload);
        return jwtUser ? { user: jwtUser } : null;
      } catch (err) {
        // A valid token whose identity we refuse is not a bad bearer:
        // createServiceAuth answers it with 403, never "Invalid token".
        if (isIdentityRefusal(err)) throw err;
        /* not a valid JWT — try next */
      }
    }

    // Try short-lived REST token (5-min, minted by mintRestBearerForCurl MCP tool)
    try {
      const rec = await lookupRestTokenRecord(token);
      if (rec !== null) {
        await loadUsers();
        const restUser = await getUserById(rec.userId);
        if (restUser) return { user: restUser, mintedInstanceId: rec.instanceId };
      }
    } catch { /* fall through */ }

    // OAuth access token from our /oauth/token: decided here, never probed
    // against the API-key store or Auth0.
    if (isOAuthAccessToken(token)) {
      const record = await lookupAccessToken(token);
      if (!record) return null;
      await loadUsers();
      const tokenUser = await getUserById(record.userId);
      return tokenUser ? { user: tokenUser } : null;
    }

    // Try API key (cheap local lookup before hitting Auth0)
    await loadUsers();
    const apiKeyUser = await getUserByApiKey(token);
    if (apiKeyUser) return { user: apiKeyUser };

    // Try opaque token (Auth0 /userinfo — last resort, network call)
    try {
      const payload = await validateOpaqueToken(token);
      const opaqueUser = await mapJwtToUser(payload);
      return opaqueUser ? { user: opaqueUser } : null;
    } catch (err) {
      if (isIdentityRefusal(err)) throw err;
      /* not a valid opaque token either */
    }

    return null;
  }

  /**
   * Mount AFTER a service auth: let through only a short-lived bearer minted by
   * the `mintRestBearerForCurl` MCP tool, refusing the permanent dashboard API
   * key and every other credential `resolveTokenToUser` accepts.
   *
   * For writes that act as someone else in front of other people (posting or
   * editing as the Slack bot) and that a curl cannot ask to confirm. Minting
   * takes an MCP tool call, which the person's client approves, so each
   * five-minute window of writes starts with a human-approved step — and a
   * leaked or forgotten dashboard key cannot write at all. Fails closed: a
   * token store that cannot be read is a 503, never a pass.
   */
  async function requireMintedRestBearer(req: ApiAuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    const token = (req.headers.authorization ?? '').substring('Bearer '.length);
    let mintedFor: number | null;
    try {
      mintedFor = await lookupRestToken(token);
    } catch {
      res.status(503).json({ error: 'Could not verify the bearer. Try again in a moment.' });
      return;
    }
    if (mintedFor === null || mintedFor !== req.userSession?.userId) {
      res.status(403).json({
        error: 'This endpoint accepts only a short-lived bearer from the mintRestBearerForCurl MCP tool, ' +
          'not the dashboard API key. Call mintRestBearerForCurl on the Slack Bot MCP and use the bearer it returns (valid 5 minutes).',
      });
      return;
    }
    next();
  }

  /**
   * Factory for service-specific REST auth middleware.
   * Resolves token → user → finds MCP connection for the service → creates session.
   */
  function createServiceAuth(primarySlug: string, fallbackSubstring: string) {
    return async (req: ApiAuthenticatedRequest, res: Response, next: NextFunction): Promise<void> => {
      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith('Bearer ')) {
        res.status(401).json({ error: 'Missing or invalid Authorization header. Use: Bearer <token>' });
        return;
      }
      const token = authHeader.substring(7);
      if (!token) { res.status(401).json({ error: 'Token is required' }); return; }

      try {
        const resolved = await resolveTokenToUser(token);
        if (!resolved) {
          // Our expired or revoked OAuth access token gets the RFC 6750
          // challenge, which is what tells an OAuth client to refresh. A store
          // error never lands here: it throws, and is a 500 below.
          if (isOAuthAccessToken(token)) res.setHeader('WWW-Authenticate', 'Bearer error="invalid_token"');
          res.status(401).json({ error: 'Invalid token' });
          return;
        }
        const { user, mintedInstanceId } = resolved;
        if (!user.id) { res.status(403).json({ error: 'User ID not found.' }); return; }
        // Checked on every request, so a script holding a valid bearer stops
        // within the settings cache window of the admin turning the MCP off.
        if (await isMcpDisabled(primarySlug)) { res.status(403).json(mcpDisabledBody(primarySlug)); return; }

        // Which connection serves the call, when the user has several for one
        // service (two Google accounts on Sheets):
        //   1. X-Instance-Id, named by the caller — must be the caller's own
        //      connection to THIS service; anything else is a 404, never a
        //      silent fall back to another account.
        //   2. The instance whose MCP session minted the bearer. A bearer
        //      minted on another service (Docs calling Sheets) names no Sheets
        //      account: with one Sheets connection that is unambiguous and
        //      falls through; with several it is a 409 listing them, never a
        //      silent pick of the first.
        //   3. The first connection for the slug — the permanent dashboard key
        //      and JWTs, kept as before so existing scripts do not break.
        // Exact slug match in 1 and 2: the substring fallback below would let
        // a `slack` (user) instance answer `slack-bot` routes. The serving
        // instance goes back in the X-Instance-Id response header either way.
        let connection: Awaited<ReturnType<typeof getMcpConnectionByInstanceId>> = null;
        const requestedInstance = req.headers['x-instance-id'];
        if (typeof requestedInstance === 'string' && requestedInstance) {
          const named = await getMcpConnectionByInstanceId(requestedInstance);
          if (!named || named.userId !== user.id || named.mcpSlug !== primarySlug) {
            res.status(404).json({ error: `No ${primarySlug} connection with instance id "${requestedInstance}" on this account.` });
            return;
          }
          connection = named;
        } else if (mintedInstanceId) {
          // The minting session was already authorized for this instance, so
          // no ownership check — the same rule as the MCP instanceId path.
          const bound = await getMcpConnectionByInstanceId(mintedInstanceId);
          if (bound && bound.mcpSlug === primarySlug) {
            connection = bound;
          } else {
            const candidates = (await getUserConnectedMcps(user.id)).filter(c => c.mcpSlug === primarySlug);
            if (candidates.length > 1) {
              res.status(409).json({
                error: `This bearer was minted on another service's MCP, and this account has ${candidates.length} ` +
                  `${primarySlug} connections. Pick one with the X-Instance-Id header, or mint the bearer from ` +
                  `the ${primarySlug} connector you mean.`,
                instances: candidates.map(c => ({
                  instanceId: c.instanceId,
                  name: c.instanceName,
                  account: c.googleEmail ?? c.providerEmail ?? null,
                })),
              });
              return;
            }
          }
        }

        // Find service-specific MCP connection for proper OAuth tokens
        if (!connection) connection = await getMcpConnection(user.id, primarySlug);
        if (!connection) {
          const allConnections = await getUserConnectedMcps(user.id);
          connection = allConnections.find(c => c.mcpSlug.includes(fallbackSubstring)) || null;
        }
        // The substring fallback can pick another connector's connection (a
        // `slack` user connection on the `slack-bot` routes, `peopleforce-v4`
        // on `peopleforce`). The gate above covered primarySlug only, so check
        // the connector actually serving the call too.
        if (connection && connection.mcpSlug !== primarySlug && (await isMcpDisabled(connection.mcpSlug))) {
          res.status(403).json(mcpDisabledBody(connection.mcpSlug));
          return;
        }
        // A credential reset emptied this connection: refused until reconnected.
        if (connection?.reconnectRequired) {
          res.status(403).json({
            error: 'reconnect_required',
            message: reconnectRequiredMessage(connection.instanceName || connection.mcpSlug),
          });
          return;
        }

        if (primarySlug === 'storage' && !isAdminEmail(user.email)) {
          // Admins only, like the Storage MCP itself (ADMIN_ONLY_MCPS).
          res.status(403).json({ error: 'The Storage REST API is for administrators only.' });
          return;
        }
        if (primarySlug === 'storage') {
          // Storage data is keyed by the caller's user id, not by a connection
          // or a provider token, so the session is built from the user alone.
          // Never the Google fallback below: a Storage call must not depend on
          // (or fail for lack of) a Google connection.
          const { createStorageSession } = await import('../userSession.js');
          req.userSession = createStorageSession(user, connection?.mcpSlug === 'storage' ? connection.instanceId : undefined);
        } else if (connection) {
          if (connection.provider === 'clickup') {
            // ClickUp uses its own session with clickUpAccessToken
            const { createClickUpSession } = await import('../userSession.js');
            req.userSession = createClickUpSession(user, connection);
          } else if (connection.provider === 'slack-bot') {
            // Slack Bot uses its own session with slackBotToken
            const { createSlackBotSession } = await import('../userSession.js');
            req.userSession = createSlackBotSession(user, connection);
          } else if (connection.provider === 'slack') {
            // Slack User uses its own session with slackUserToken + allowedChannels
            const { createSlackUserSession } = await import('../userSession.js');
            req.userSession = createSlackUserSession(user, connection);
          } else if (connection.provider === 'outline') {
            // Outline uses its own session with outlineAccessToken
            const { createOutlineSession } = await import('../userSession.js');
            req.userSession = createOutlineSession(user, connection);
          } else if (connection.provider === 'peopleforce') {
            // PeopleForce uses its own session with peopleForceAccessToken.
            // Without this branch the connection falls through to the Google
            // OAuth path below and yields a session with no provider token —
            // auth would pass and the handler would throw at call time.
            const { createPeopleForceSession } = await import('../userSession.js');
            req.userSession = createPeopleForceSession(user, connection);
          } else if (connection.provider === 'hubspot') {
            // HubSpot carries hubspotAccessToken plus the OAuth refresh
            // plumbing (refresh token, expiry, client id/secret) that
            // maybeRefreshHubSpotToken needs — access tokens expire in ~30 min,
            // so a session built without them serves a dead credential.
            const { createHubSpotSession } = await import('../userSession.js');
            req.userSession = createHubSpotSession(user, connection);
          } else if (connection.provider === 'redmine') {
            // Redmine is self-hosted, so the instance URL and the auth mode
            // (X-Redmine-API-Key vs Bearer) are per-connection data with no
            // equivalent on the Google session. Getting the mode wrong re-probes
            // a healthy OAuth connection as an API key and reads as a bad
            // credential, so this branch is not optional.
            const { createRedmineSession } = await import('../userSession.js');
            req.userSession = createRedmineSession(user, connection);
          } else if (connection.provider === 'browserbase') {
            // Not optional for the same reason the PeopleForce branch is not:
            // without it the connection falls through to the Google path below
            // and yields a session with no browserbaseAccessToken, so auth
            // PASSES and every handler throws at call time.
            const { createBrowserbaseSession } = await import('../userSession.js');
            req.userSession = createBrowserbaseSession(user, connection);
          } else if (connection.provider === 'github') {
            // Same reason again: without it a GitHub connection falls through
            // to the Google path, auth passes, and every handler then finds no
            // githubAccessToken. It also carries the GitHub App refresh
            // plumbing that githubRestClient spends before each call.
            const { createGitHubSession } = await import('../userSession.js');
            req.userSession = createGitHubSession(user, connection);
          } else if (connection.provider === 'pinecone') {
            const { createPineconeSession } = await import('../userSession.js');
            req.userSession = createPineconeSession(user, connection);
          } else if (connection.provider === 'supabase') {
            // Same reason as GitHub: without it the connection falls through
            // to the Google path, auth passes, and every handler finds no
            // supabaseAccessToken. It also carries the OAuth refresh plumbing
            // and the instance id the per-call settings re-read keys on.
            const { createSupabaseSession } = await import('../userSession.js');
            req.userSession = createSupabaseSession(user, connection);
          } else {
            const mcp = await getMcpCatalog(connection.mcpSlug);
            const { client_id, client_secret } = mcp?.googleClientId && mcp?.googleClientSecret
              ? { client_id: mcp.googleClientId, client_secret: mcp.googleClientSecret }
              : await loadClientCredentials();
            req.userSession = createUserSessionFromConnection(user, connection, client_id, client_secret);
          }
        } else {
          const { client_id, client_secret } = await loadClientCredentials();
          req.userSession = createUserSession(user, client_id, client_secret);
        }

        if (connection?.instanceId) res.setHeader('X-Instance-Id', connection.instanceId);
        req.user = user;
        next();
      } catch (err: any) {
        // The bearer is fine; the account it names is refused. A 401 here
        // would tell the client its token is bad and send it round a
        // re-authentication loop (root CLAUDE.md: a REST 401 means a bad bearer).
        if (isIdentityRefusal(err)) {
          const error = err.name === 'SignupNotAllowedError' ? 'signup_domain_not_allowed' : 'email_not_verified';
          res.status(403).json({ error, message: err.message });
          return;
        }
        console.error(`[${primarySlug}] REST API auth error:`, err.message);
        res.status(500).json({ error: 'Authentication failed' });
      }
    };
  }

  const requireApiKey = createServiceAuth('google-docs', 'docs');
  const requireCalendarApiKey = createServiceAuth('google-calendar', 'calendar');
  const requireSheetsApiKey = createServiceAuth('google-sheets', 'sheets');
  const requireDriveApiKey = createServiceAuth('google-drive', 'drive');
  const requireGmailApiKey = createServiceAuth('google-gmail', 'gmail');
  const requireSlidesApiKey = createServiceAuth('google-slides', 'slides');
  // Auth, then the connection's access rules (src/clickup/restRules.ts): every
  // ClickUp route is gated by its entry in CLICKUP_REST_RULES.
  const clickUpServiceAuth = createServiceAuth('clickup', 'clickup');
  const requireClickUpApiKey = (req: ApiAuthenticatedRequest, res: Response, next: NextFunction): Promise<void> =>
    clickUpServiceAuth(req, res, (err?: unknown) => {
      if (err) { next(err); return; }
      void clickUpRestRulesGate(req, res, next);
    });
  const requireSlackApiKey = createServiceAuth('slack-bot', 'slack');
  const requirePeopleForceApiKey = createServiceAuth('peopleforce', 'peopleforce');
  const requireHubSpotApiKey = createServiceAuth('hubspot', 'hubspot');
  const requireRedmineApiKey = createServiceAuth('redmine', 'redmine');
  const requireBrowserbaseApiKey = createServiceAuth('browserbase', 'browserbase');
  const requireGitHubApiKey = createServiceAuth('github', 'github');
  const requirePineconeApiKey = createServiceAuth('pinecone', 'pinecone');
  const requireSupabaseApiKey = createServiceAuth('supabase', 'supabase');
  const requireOutlineApiKey = createServiceAuth('outline', 'outline');
  const requireStorageApiKey = createServiceAuth('storage', 'storage');

  // JSON body parser already added above for auth routes

  // Serve OpenAPI specs, also on the per-service MCP hosts, which mount these
  // routes without registerSharedRoutes. `openapi.json` is the combined REST
  // data-plane spec (built by scripts/buildRootOpenapi.mjs); the per-service
  // siblings remain available for ChatGPT Custom Actions backward compat. The
  // served copy names this deployment's BASE_URL as its server (openapiSpecs.ts).
  app.get(OPENAPI_SPEC_ROUTE, openapiSpecHandler(publicDir, BASE_URL));

  // === Google Docs access rules ===
  // Every /api/v1/docs handler runs the same checks as the MCP tool it mirrors
  // (src/google-docs/accessRules.ts, keyed by that tool's name), before any
  // Google call of its own: read-only, allowed folders, hidden titles. A refusal
  // is a 403 carrying the rule's message (sendAccessDenied), never a 404 or 500.
  const docsAccessRules = () => import('../google-docs/accessRules.js');
  async function guardDocs(req: ApiAuthenticatedRequest, toolName: string, args: Record<string, unknown>) {
    const m = await docsAccessRules();
    const rules = await m.loadDocsRules(req.userSession);
    await m.checkDocsTool(req.userSession, rules, toolName, args);
    return rules;
  }
  async function sendDocsAccessDenied(res: Response, err: unknown): Promise<boolean> {
    if ((err as { name?: unknown })?.name !== 'AccessRuleDenied') return false;
    const { sendAccessDenied } = await import('../accessRules/core.js');
    return sendAccessDenied(res, err);
  }

  // POST /api/v1/docs/read - Read a Google Doc
  app.post('/api/v1/docs/read', requireApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { documentId, format = 'text', maxLength, tabId } = req.body;

      if (!documentId) {
        res.status(400).json({ error: 'documentId is required' });
        return;
      }
      await guardDocs(req, 'readGoogleDoc', { documentId });

      const docs = req.userSession!.googleDocs;
      const needsTabsContent = !!tabId;
      const fields = format === 'json' || format === 'markdown'
        ? '*'
        : 'body(content(paragraph(elements(textRun(content)))))';

      const docResponse = await docs.documents.get({
        documentId,
        includeTabsContent: needsTabsContent,
        fields: needsTabsContent ? '*' : fields,
      });

      // Handle tab selection
      let contentSource: any;
      if (tabId) {
        const targetTab = findTabById(docResponse.data, tabId);
        if (!targetTab) {
          res.status(404).json({ error: `Tab with ID "${tabId}" not found` });
          return;
        }
        if (!targetTab.documentTab) {
          res.status(400).json({ error: `Tab "${tabId}" does not have content` });
          return;
        }
        contentSource = { body: targetTab.documentTab.body };
      } else {
        contentSource = docResponse.data;
      }

      // Format response based on requested format
      if (format === 'json') {
        let jsonContent = JSON.stringify(contentSource, null, 2);
        if (maxLength && jsonContent.length > maxLength) {
          jsonContent = jsonContent.substring(0, maxLength);
        }
        res.json({ format: 'json', content: JSON.parse(jsonContent) });
        return;
      }

      // Extract text content
      let textContent = '';
      contentSource.body?.content?.forEach((element: any) => {
        if (element.paragraph?.elements) {
          element.paragraph.elements.forEach((pe: any) => {
            if (pe.textRun?.content) {
              textContent += pe.textRun.content;
            }
          });
        }
        if (element.table?.tableRows) {
          element.table.tableRows.forEach((row: any) => {
            row.tableCells?.forEach((cell: any) => {
              cell.content?.forEach((cellElement: any) => {
                cellElement.paragraph?.elements?.forEach((pe: any) => {
                  if (pe.textRun?.content) {
                    textContent += pe.textRun.content;
                  }
                });
              });
            });
          });
        }
      });

      if (maxLength && textContent.length > maxLength) {
        textContent = textContent.substring(0, maxLength);
      }

      res.json({
        format: 'text',
        content: textContent,
        length: textContent.length,
      });
    } catch (err: any) {
      if (await sendDocsAccessDenied(res, err)) return;
      console.error('Error reading doc:', err);
      if (err.code === 404) {
        res.status(404).json({ error: 'Document not found' });
      } else if (err.code === 403) {
        res.status(403).json({ error: 'Permission denied' });
      } else {
        res.status(500).json({ error: err.message || 'Failed to read document' });
      }
    }
  });

  // GET /api/v1/docs/recent - Recent Google Docs (most-recently-modified).
  // Registered BEFORE /api/v1/docs/:documentId so Express picks this static
  // path first instead of treating "recent" as a documentId.
  app.get('/api/v1/docs/recent', requireApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const rules = await guardDocs(req, 'getRecentGoogleDocs', {});
      const drive = req.userSession!.googleDrive;
      const maxResults = qint(req.query.maxResults, 20, { max: 200 });
      const response = await drive.files.list({
        q: "mimeType='application/vnd.google-apps.document' and trashed=false",
        pageSize: maxResults,
        orderBy: 'modifiedTime desc',
        fields: 'files(id,name,modifiedTime,createdTime,webViewLink,owners(displayName,emailAddress))',
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
      });
      // Filtered by the access rules; hiddenByRules says how many were dropped,
      // so a short list never reads as the whole of it.
      const { filterDocsListing } = await docsAccessRules();
      const { kept, hidden } = await filterDocsListing(req.userSession, rules, response.data.files || []);
      res.json({ files: kept, hiddenByRules: hidden });
    } catch (err) {
      if (await sendDocsAccessDenied(res, err)) return;
      sendUpstreamError(res, err, { fallback: 'Failed to list recent docs' });
    }
  });

  // GET /api/v1/docs/:documentId - Read a Google Doc with content negotiation.
  // Accept: application/json (default) or ?format=json → raw upstream Docs API JSON.
  // Accept: text/plain or ?format=text → extracted plain text body.
  // Optional query: ?tabId=, ?maxLength=.
  // Sibling of the legacy POST /api/v1/docs/read (which stays unchanged for
  // ChatGPT Custom Actions backward compat).
  // Doc-content fields used when only the body text is requested. Avoids
  // pulling all the formatting metadata when the caller asked for text.
  const DOC_TEXT_FIELDS =
    'body(content(paragraph(elements(textRun(content))),table(tableRows(tableCells(content(paragraph(elements(textRun(content))))))))),title';

  app.get('/api/v1/docs/:documentId', requireApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const documentId = req.params.documentId as string;
      const tabId = qstr(req.query.tabId) || undefined;
      const maxLength = Math.max(qint(req.query.maxLength, 0), 0);
      const wantText = negotiateFormat(req) === 'text';

      await guardDocs(req, 'readGoogleDoc', { documentId });
      const docs = req.userSession!.googleDocs;
      const docResponse = await docs.documents.get({
        documentId,
        includeTabsContent: !!tabId,
        fields: wantText && !tabId ? DOC_TEXT_FIELDS : '*',
      });

      const selection = tabId
        ? selectTabContent(docResponse.data as any, tabId)
        : { kind: 'ok' as const, content: docResponse.data };
      if (selection.kind === 'notFound') {
        res.status(404).json({ error: selection.message });
        return;
      }
      if (selection.kind === 'badRequest') {
        res.status(400).json({ error: selection.message });
        return;
      }

      if (wantText) {
        // Same treatment the MCP readGoogleDoc tool gives this text, so the two
        // surfaces cannot drift: strip the Docs control/private-use artifacts,
        // and cut on whole characters rather than UTF-16 code units.
        let text = sanitizeDocText(extractDocBodyText(selection.content as any));
        if (maxLength > 0 && text.length > maxLength) text = sliceSafe(text, maxLength);
        res.type('text/plain; charset=utf-8').send(text);
        return;
      }

      const result = truncateJsonByLength(selection.content, maxLength);
      if (result.truncated) {
        res.json({
          truncated: true,
          originalLength: result.originalLength,
          truncatedJson: result.truncatedJson,
        });
        return;
      }
      res.json(result.payload);
    } catch (err) {
      if (await sendDocsAccessDenied(res, err)) return;
      console.error('Error reading doc:', err);
      sendUpstreamError(res, err, { notFound: 'Document not found', fallback: 'Failed to read document' });
    }
  });

  // GET /api/v1/docs/:documentId/comments - List comment threads
  //
  // Reads through google-docs/commentReads.ts, the same module the MCP tools use.
  // This handler used to build its own Drive client and project the Drive comment
  // shape by hand — a second copy of the tool's logic, and one that could only
  // ever report unanchored comments.
  //
  // The response KEYS are unchanged (id, content, quotedText, author,
  // createdTime, resolved, replies[].id): clients parse them. What changed is
  // that `id` is now a Docs commentId — the same field in a different id space,
  // so an id cached from the Drive era will not resolve — and that anchorId,
  // ranges, status and assigneeEmail are now present alongside.
  app.get('/api/v1/docs/:documentId/comments', requireApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const documentId = req.params.documentId as string;
      await guardDocs(req, 'listComments', { documentId });
      const { fetchDocumentThreads, projectCommentThread } = await import('../google-docs/commentReads.js');
      const threads = await fetchDocumentThreads(req.userSession!.googleDocs, documentId);
      res.json({
        documentId,
        count: threads.comments.length,
        comments: threads.comments.map(projectCommentThread),
      });
    } catch (err) {
      if (await sendDocsAccessDenied(res, err)) return;
      console.error('Error listing comments:', err);
      sendUpstreamError(res, err, { notFound: 'Document not found', fallback: 'Failed to list comments' });
    }
  });

  // GET /api/v1/docs/:documentId/suggestions - Suggested edits (tracked changes)
  app.get('/api/v1/docs/:documentId/suggestions', requireApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const documentId = req.params.documentId as string;
      await guardDocs(req, 'listSuggestions', { documentId });
      const { fetchDocumentThreads } = await import('../google-docs/commentReads.js');
      const threads = await fetchDocumentThreads(req.userSession!.googleDocs, documentId);
      res.json({ documentId, count: threads.suggestions.length, suggestions: threads.suggestions });
    } catch (err) {
      if (await sendDocsAccessDenied(res, err)) return;
      console.error('Error listing suggestions:', err);
      sendUpstreamError(res, err, { notFound: 'Document not found', fallback: 'Failed to list suggestions' });
    }
  });

  // GET /api/v1/docs/:documentId/comments/:commentId - One thread + replies
  //
  // Same field selection and element shape as the list sibling above, so a caller
  // can jq a single thread without special-casing the payload. The 404 is OURS,
  // not Google's: the Docs API has no per-comment endpoint, so this is a find
  // over the document's threads and a miss has to be reported as one.
  app.get('/api/v1/docs/:documentId/comments/:commentId', requireApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const documentId = req.params.documentId as string;
      const commentId = req.params.commentId as string;
      await guardDocs(req, 'getComment', { documentId, commentId });
      const { fetchDocumentThreads, findCommentThread, projectCommentThread } = await import('../google-docs/commentReads.js');
      const threads = await fetchDocumentThreads(req.userSession!.googleDocs, documentId);
      const thread = findCommentThread(threads, commentId);
      if (!thread) {
        res.status(404).json({
          error: 'Comment thread not found',
          detail: `No thread with ID ${commentId} in this document (${threads.comments.length} thread(s) found). `
            + 'Drive API comment IDs are a different id space and do not resolve here.',
        });
        return;
      }
      res.json({ documentId, ...projectCommentThread(thread) });
    } catch (err) {
      if (await sendDocsAccessDenied(res, err)) return;
      console.error('Error getting comment:', err);
      sendUpstreamError(res, err, { notFound: 'Document not found', fallback: 'Failed to get comment' });
    }
  });

  // GET /api/v1/docs/:documentId/structure - Structure summary of a Google Doc.
  // Optional query: ?detailed=true (element-by-element listing), ?tabId=.
  // Reuses GDocsHelpers.parseDocStructure so this matches the inspectDocStructure
  // MCP tool exactly rather than reimplementing the traversal.
  app.get('/api/v1/docs/:documentId/structure', requireApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const documentId = req.params.documentId as string;
      const detailed = req.query.detailed === 'true';
      const tabId = qstr(req.query.tabId) || undefined;

      await guardDocs(req, 'inspectDocStructure', { documentId });
      const docs = req.userSession!.googleDocs;
      const docResponse = await docs.documents.get({ documentId, includeTabsContent: true });
      if (!docResponse.data) {
        res.status(404).json({ error: 'Document not found' });
        return;
      }

      const { parseDocStructure } = await import('../google-docs/apiHelpers.js');
      res.json(parseDocStructure(docResponse.data, detailed, tabId));
    } catch (err) {
      if (await sendDocsAccessDenied(res, err)) return;
      console.error('Error inspecting doc structure:', err);
      sendUpstreamError(res, err, { notFound: 'Document not found', fallback: 'Failed to inspect document structure' });
    }
  });

  // POST /api/v1/docs/:documentId/comments - Add a comment
  // === Google Docs writes ===
  //
  // One endpoint per write tool, registered from a table rather than
  // written out one by one. They differ only in schema, op, status code and
  // response shape, so the hand-written version was ~380 lines of which Sonar
  // measured 23% as duplicated — and every copy of a catch block is somewhere a
  // fix can fail to be applied.
  //
  // Every body is validated with the schema the MCP tool uses
  // (src/google-docs/writeSchemas.ts) and every op comes from
  // src/google-docs/writeOps.ts, so the two surfaces run the same code. Those
  // modules exist separately from google-docs/server.ts precisely so this file can
  // import them: server.ts is the application entry point and imports
  // createWebApp, so importing it back — even dynamically — would boot an MCP
  // server from inside a REST handler.
  //
  // These widen what the permanent dashboard API key can do: it reaches the same
  // createServiceAuth gate as the reads, so a key that could only read a document
  // can now rewrite, restyle, comment on and delete content in it.
  interface DocsWriteRoute {
    /** Express path. Registration order is the array order, so static paths first. */
    path: string;
    /** The MCP tool this endpoint mirrors: its access-rules classification is this route's (src/google-docs/accessRules.ts). */
    tool: string;
    /** Success status. 201 where a resource is created, 200 for an in-place change. */
    status?: 200 | 201;
    notFound: string;
    fallback: string;
    /** Lazily imported so the web-only app never loads the Docs modules it does not use. */
    load: () => Promise<{ schema: { safeParse: (v: unknown) => any }; run: (session: UserSession, args: any) => Promise<any> }>;
    /** Response body. Defaults to the op result tagged with the documentId. */
    project?: (result: any, args: any) => unknown;
  }

  const docsSchemas = () => import('../google-docs/writeSchemas.js');
  const docsOps = () => import('../google-docs/writeOps.js');

  /** The op result as it stands, for endpoints that answer with an upstream record. */
  const rawResult = (result: any) => result;

  const DOCS_WRITE_ROUTES: ReadonlyArray<DocsWriteRoute> = [
    // Static paths first, so `import` is never read as a documentId.
    {
      path: '/api/v1/docs/import',
      tool: 'importToGoogleDoc',
      status: 201,
      notFound: 'Parent folder not found',
      fallback: 'Failed to import content',
      project: rawResult,
      load: async () => ({
        schema: (await docsSchemas()).importToGoogleDocSchema,
        run: (session, args) => docsOps().then((m) => m.performImportToGoogleDoc(session.googleDrive, args)),
      }),
    },
    {
      path: '/api/v1/docs/import/docx',
      tool: 'importDocx',
      status: 201,
      notFound: 'Source file not found',
      fallback: 'Failed to import DOCX',
      project: rawResult,
      load: async () => ({
        schema: (await docsSchemas()).importDocxSchema,
        run: (session, args) => docsOps().then((m) => m.performImportDocx(session.googleDrive, args)),
      }),
    },
    {
      path: '/api/v1/docs/:documentId/append',
      tool: 'appendToGoogleDoc',
      notFound: 'Document not found',
      fallback: 'Failed to append to document',
      load: async () => ({
        schema: (await docsSchemas()).appendToGoogleDocSchema,
        run: (session, args) => docsOps().then((m) => m.performAppendToGoogleDoc(session.googleDocs, args)),
      }),
    },
    {
      path: '/api/v1/docs/:documentId/text',
      tool: 'insertText',
      notFound: 'Document not found',
      fallback: 'Failed to insert text',
      load: async () => ({
        schema: (await docsSchemas()).insertTextSchema,
        run: (session, args) => docsOps().then((m) => m.performInsertText(session.googleDocs, args)),
      }),
    },
    {
      path: '/api/v1/docs/:documentId/batchUpdate',
      tool: 'batchUpdateDoc',
      notFound: 'Document not found',
      fallback: 'Failed to apply batch update',
      load: async () => ({
        schema: (await docsSchemas()).batchUpdateDocSchema,
        run: (session, args) => docsOps().then((m) => m.performBatchUpdateDoc(session.googleDocs, args)),
      }),
    },
    {
      path: '/api/v1/docs/:documentId/find-replace',
      tool: 'findAndReplace',
      notFound: 'Document not found',
      fallback: 'Failed to replace text',
      load: async () => ({
        schema: (await docsSchemas()).findAndReplaceSchema,
        run: (session, args) => docsOps().then((m) => m.performFindAndReplace(session.googleDocs, args)),
      }),
    },
    {
      // DESTRUCTIVE and irreversible through this API, exposed with explicit
      // sign-off. A POST to an action path rather than a DELETE on the range, so
      // the call site reads as deliberate.
      path: '/api/v1/docs/:documentId/ranges/delete',
      tool: 'deleteRange',
      notFound: 'Document not found',
      fallback: 'Failed to delete range',
      project: (result, args) => ({ documentId: args.documentId, deleted: true, ...result }),
      load: async () => ({
        schema: (await docsSchemas()).deleteRangeSchema,
        run: (session, args) => docsOps().then((m) => m.performDeleteRange(session.googleDocs, args)),
      }),
    },
    {
      path: '/api/v1/docs/:documentId/text-style',
      tool: 'applyTextStyle',
      notFound: 'Document not found',
      fallback: 'Failed to apply text style',
      // fields: null means no style key was recognised, so nothing was written —
      // reported as applied: false rather than as a success or an error.
      project: (result, args) => ({ documentId: args.documentId, applied: result.fields !== null, ...result }),
      load: async () => ({
        schema: (await docsSchemas()).applyTextStyleSchema,
        run: (session, args) => docsOps().then((m) => m.performApplyTextStyle(session.googleDocs, args)),
      }),
    },
    {
      path: '/api/v1/docs/:documentId/paragraph-style',
      tool: 'applyParagraphStyle',
      notFound: 'Document not found',
      fallback: 'Failed to apply paragraph style',
      project: (result, args) => ({ documentId: args.documentId, applied: result.fields !== null, ...result }),
      load: async () => ({
        schema: (await docsSchemas()).applyParagraphStyleSchema,
        run: (session, args) => docsOps().then((m) => m.performApplyParagraphStyle(session.googleDocs, args)),
      }),
    },
    {
      path: '/api/v1/docs/:documentId/format-matching-text',
      tool: 'formatMatchingText',
      notFound: 'Document not found',
      fallback: 'Failed to format text',
      project: (result, args) => ({ documentId: args.documentId, applied: result.fields !== null, ...result }),
      load: async () => ({
        schema: (await docsSchemas()).formatMatchingTextSchema,
        run: (session, args) => docsOps().then((m) => m.performFormatMatchingText(session.googleDocs, args)),
      }),
    },
    {
      path: '/api/v1/docs/:documentId/tables',
      tool: 'insertTable',
      status: 201,
      notFound: 'Document not found',
      fallback: 'Failed to insert table',
      load: async () => ({
        schema: (await docsSchemas()).insertTableSchema,
        run: (session, args) => docsOps().then((m) => m.performInsertTable(session.googleDocs, args)),
      }),
    },
    {
      // Table structure and cell formatting. Row and column DELETE is MCP-only:
      // it removes content with no REST sign-off.
      path: '/api/v1/docs/:documentId/tables/structure',
      tool: 'modifyTableStructure',
      notFound: 'Document not found',
      fallback: 'Failed to modify table',
      load: async () => ({
        schema: (await docsSchemas()).modifyTableStructureSchema,
        run: (session, args) => docsOps().then((m) => m.performModifyTableStructure(session.googleDocs, args)),
      }),
    },
    {
      path: '/api/v1/docs/:documentId/tables/cell-style',
      tool: 'formatTableCells',
      notFound: 'Document not found',
      fallback: 'Failed to format table cells',
      load: async () => ({
        schema: (await docsSchemas()).formatTableCellsSchema,
        run: (session, args) => docsOps().then((m) => m.performFormatTableCells(session.googleDocs, args)),
      }),
    },
    {
      // Tab DELETE is MCP-only: it takes the tab's content and every nested tab.
      path: '/api/v1/docs/:documentId/tabs',
      tool: 'createDocumentTab',
      status: 201,
      notFound: 'Document not found',
      fallback: 'Failed to create tab',
      load: async () => ({
        schema: (await docsSchemas()).createDocumentTabSchema,
        run: (session, args) => docsOps().then((m) => m.performCreateDocumentTab(session.googleDocs, args)),
      }),
    },
    {
      path: '/api/v1/docs/:documentId/tabs/:tabId/update',
      tool: 'updateDocumentTab',
      notFound: 'Document not found',
      fallback: 'Failed to update tab',
      load: async () => ({
        schema: (await docsSchemas()).updateDocumentTabSchema,
        run: (session, args) => docsOps().then((m) => m.performUpdateDocumentTab(session.googleDocs, args)),
      }),
    },
    {
      path: '/api/v1/docs/:documentId/footnotes',
      tool: 'createFootnote',
      status: 201,
      notFound: 'Document not found',
      fallback: 'Failed to create footnote',
      load: async () => ({
        schema: (await docsSchemas()).createFootnoteSchema,
        run: (session, args) => docsOps().then((m) => m.performCreateFootnote(session.googleDocs, args)),
      }),
    },
    {
      path: '/api/v1/docs/:documentId/page-breaks',
      tool: 'insertPageBreak',
      status: 201,
      notFound: 'Document not found',
      fallback: 'Failed to insert page break',
      load: async () => ({
        schema: (await docsSchemas()).insertPageBreakSchema,
        run: (session, args) => docsOps().then((m) => m.performInsertPageBreak(session.googleDocs, args)),
      }),
    },
    {
      path: '/api/v1/docs/:documentId/images/from-url',
      tool: 'insertImageFromUrl',
      status: 201,
      notFound: 'Document not found',
      fallback: 'Failed to insert image',
      load: async () => ({
        schema: (await docsSchemas()).insertImageFromUrlSchema,
        run: (session, args) => docsOps().then((m) => m.performInsertImageFromUrl(session.googleDocs, args)),
      }),
    },
    {
      path: '/api/v1/docs/:documentId/images',
      tool: 'insertLocalImage',
      status: 201,
      notFound: 'Document not found',
      fallback: 'Failed to insert image',
      load: async () => ({
        // insertImageRestSchema, not insertLocalImageSchema: the REST variant
        // refuses localImagePath, which would read a file from the SERVER's
        // filesystem and publish it to Drive. See writeSchemas.ts.
        schema: (await docsSchemas()).insertImageRestSchema,
        run: (session, args) => docsOps().then((m) => m.performInsertLocalImage(session.googleDocs, session.googleDrive, args)),
      }),
    },
    {
      // An export that MUTATES: the PDF is written to Drive. The op lives with the
      // Drive handlers, which is where the tool already kept it.
      path: '/api/v1/docs/:documentId/export/pdf',
      tool: 'exportDocToPdf',
      status: 201,
      notFound: 'Document not found',
      fallback: 'Failed to export document',
      project: rawResult,
      load: async () => ({
        schema: (await docsSchemas()).exportDocToPdfSchema,
        run: (session, args) => import('../google-drive/toolHandlers.js').then((m) => m.performExportDocToPdf(session.googleDrive, args)),
      }),
    },
    {
      // Catalogued now, but the path and these response keys are unchanged from
      // the ChatGPT-compat route this replaces: clients parse them. What changed
      // is the validation (three hand-rolled presence checks before) and, in this
      // pass, the API underneath: the comment is ANCHORED to the range now, where
      // the Drive API filed it unanchored whatever anchor it was handed. `id` is
      // therefore a Docs commentId — the same key in a different id space.
      path: '/api/v1/docs/:documentId/comments',
      tool: 'addComment',
      status: 201,
      notFound: 'Document not found',
      fallback: 'Failed to add comment',
      project: (comment) => ({
        id: comment.id,
        content: comment.content,
        quotedText: comment.quotedText,
        author: comment.author,
        createdTime: comment.createdTime,
        resolved: comment.resolved,
        anchorId: comment.anchorId,
        status: comment.status,
        // What Google recorded, and separately what was asked for: an assignment
        // it did not echo back must be visible without being reported as applied.
        assigneeEmail: comment.assigneeEmail,
        requestedAssigneeEmail: comment.requestedAssigneeEmail,
        range: comment.requestedRange,
        confirmed: comment.confirmed,
        commentUpdateState: comment.commentUpdateState,
      }),
      load: async () => ({
        schema: (await docsSchemas()).addCommentSchema,
        run: (session, args) => docsOps().then((m) => m.performAddComment(session.googleDocs, args)),
      }),
    },
    {
      path: '/api/v1/docs/:documentId/comments/:commentId/replies',
      tool: 'replyToComment',
      status: 201,
      notFound: 'Comment thread not found',
      fallback: 'Failed to reply to comment',
      project: rawResult,
      load: async () => ({
        schema: (await docsSchemas()).replyToCommentSchema,
        run: (session, args) => docsOps().then((m) => m.performReplyToComment(session.googleDocs, args)),
      }),
    },
    {
      // Reply on a SUGGESTION thread. A separate path rather than a suggestionId
      // body key on the route above, because path params are merged OVER the body
      // and a request carrying both ids is refused — one path, one thread kind.
      path: '/api/v1/docs/:documentId/suggestions/:suggestionId/replies',
      tool: 'replyToComment',
      status: 201,
      notFound: 'Suggestion thread not found',
      fallback: 'Failed to reply to suggestion',
      project: rawResult,
      load: async () => ({
        schema: (await docsSchemas()).replyToCommentSchema,
        run: (session, args) => docsOps().then((m) => m.performReplyToComment(session.googleDocs, args)),
      }),
    },
    {
      // `resolved` is what Google REPORTED, not what was requested: a batch that
      // answers ALL_FAILED_UNKNOWN_REASON throws, and anything short of ALL_SAVED
      // comes back confirmed:false rather than as a success.
      path: '/api/v1/docs/:documentId/comments/:commentId/resolve',
      tool: 'resolveComment',
      notFound: 'Comment thread not found',
      fallback: 'Failed to resolve comment',
      load: async () => ({
        schema: (await docsSchemas()).resolveCommentSchema,
        run: (session, args) => docsOps().then((m) => m.performResolveComment(session.googleDocs, args)),
      }),
    },
    {
      path: '/api/v1/docs/:documentId/comments/:commentId/reopen',
      tool: 'reopenComment',
      notFound: 'Comment thread not found',
      fallback: 'Failed to reopen comment',
      load: async () => ({
        schema: (await docsSchemas()).reopenCommentSchema,
        run: (session, args) => docsOps().then((m) => m.performReopenComment(session.googleDocs, args)),
      }),
    },
    {
      // Reassignment only. Google refuses to put an assignee on a thread that was
      // created without one, so the 400 is rewritten in the op to say so.
      path: '/api/v1/docs/:documentId/comments/:commentId/assign',
      tool: 'assignComment',
      notFound: 'Comment thread not found',
      fallback: 'Failed to assign comment',
      load: async () => ({
        schema: (await docsSchemas()).assignCommentSchema,
        run: (session, args) => docsOps().then((m) => m.performAssignComment(session.googleDocs, args)),
      }),
    },
    {
      // DESTRUCTIVE in effect, exposed with explicit sign-off: it overwrites a
      // post's text and the previous version cannot be read back through the API.
      path: '/api/v1/docs/:documentId/comments/:commentId/posts/:postId/update',
      tool: 'updateCommentPost',
      notFound: 'Comment post not found',
      fallback: 'Failed to update comment post',
      load: async () => ({
        schema: (await docsSchemas()).updateCommentPostSchema,
        run: (session, args) => docsOps().then((m) => m.performUpdateCommentPost(session.googleDocs, args)),
      }),
    },
    {
      // DESTRUCTIVE, exposed with explicit sign-off. POST to an action path rather
      // than DELETE on the resource.
      path: '/api/v1/docs/:documentId/comments/:commentId/delete',
      tool: 'deleteComment',
      notFound: 'Comment thread not found',
      fallback: 'Failed to delete comment',
      load: async () => ({
        schema: (await docsSchemas()).deleteCommentSchema,
        run: (session, args) => docsOps().then((m) => m.performDeleteComment(session.googleDocs, args)),
      }),
    },
    {
      // DESTRUCTIVE, exposed with explicit sign-off. Narrower than the thread
      // delete above, which was already live: this removes one reply.
      path: '/api/v1/docs/:documentId/comments/:commentId/posts/:postId/delete',
      tool: 'deleteCommentReply',
      notFound: 'Comment post not found',
      fallback: 'Failed to delete comment reply',
      load: async () => ({
        schema: (await docsSchemas()).deleteCommentReplySchema,
        run: (session, args) => docsOps().then((m) => m.performDeleteCommentReply(session.googleDocs, args)),
      }),
    },
    {
      // Accepting applies the suggested edit. rejectSuggestion and
      // deleteSuggestion are deliberately NOT here: both discard someone else's
      // proposed text irrecoverably and neither has REST sign-off, so they stay
      // MCP-only where the destructiveHint annotation is visible to the client.
      path: '/api/v1/docs/:documentId/suggestions/:suggestionId/accept',
      tool: 'acceptSuggestion',
      notFound: 'Suggestion not found',
      fallback: 'Failed to accept suggestion',
      load: async () => ({
        schema: (await docsSchemas()).acceptSuggestionSchema,
        run: (session, args) => docsOps().then((m) => m.performAcceptSuggestion(session.googleDocs, args)),
      }),
    },
  ];

  for (const route of DOCS_WRITE_ROUTES) {
    app.post(route.path, requireApiKey, async (req: ApiAuthenticatedRequest, res) => {
      try {
        // Read-only refuses before anything else, the body included; the
        // document, folder and title checks need the validated arguments.
        const accessRules = await docsAccessRules();
        const rules = await accessRules.loadDocsRules(req.userSession);
        accessRules.assertDocsToolWritable(rules, route.tool);
        const { schema, run } = await route.load();
        // Path params are merged OVER the body, so a URL and a mismatched body key
        // cannot disagree about which document or comment is written.
        const parsed = schema.safeParse({ ...req.body, ...req.params });
        if (!parsed.success) {
          res.status(400).json({ error: 'Invalid request body', issues: parsed.error.flatten() });
          return;
        }
        await accessRules.checkDocsTool(req.userSession, rules, route.tool, parsed.data);
        const result = await run(req.userSession!, parsed.data);
        const body = route.project
          ? route.project(result, parsed.data)
          : { documentId: parsed.data.documentId, ...result };
        res.status(route.status ?? 200).json(body);
      } catch (err: any) {
        if (await sendDocsAccessDenied(res, err)) return;
        console.error(`Error in POST ${route.path}:`, err);
        // The ops raise UserError for input the caller can fix: an unknown tab, a
        // non-docx source, a batch mixing global and index-based operations, a
        // missing image source. The status check matters because helpers raise the
        // same type for Google's own 404s and 403s (carrying the upstream code),
        // and answering those as 400 would blame the caller for a missing document.
        if (err?.name === 'UserError' && typeof err?.code !== 'number') {
          res.status(400).json({ error: err.message });
          return;
        }
        sendUpstreamError(res, err, { notFound: route.notFound, fallback: route.fallback });
      }
    });
  }

  // === Calendar REST API ===

  // GET /api/v1/calendars - List calendars
  app.get('/api/v1/calendars', requireCalendarApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const showHidden = req.query.showHidden === 'true';
      const calendar = req.userSession!.googleCalendar;
      // Access rules: only allowed calendars, plus how many were hidden.
      const { scope } = await calendarReadGate(calendar, req.userSession, []);

      const response = await calendar.calendarList.list({
        showHidden,
      });

      const { visible: calendars, hidden } = filterVisibleCalendars(scope, response.data.items || []);
      res.json({
        calendars: calendars.map((cal: any) => ({
          id: cal.id,
          summary: cal.summary,
          description: cal.description || null,
          primary: cal.primary || false,
          accessRole: cal.accessRole,
        })),
        ...(scope ? { hiddenByRules: hidden } : {}),
      });
    } catch (err: any) {
      if (sendCalendarRuleRefusal(res, err)) return;
      console.error('Error listing calendars:', err);
      if (err.code === 403) {
        res.status(403).json({ error: 'Permission denied' });
      } else {
        res.status(500).json({ error: err.message || 'Failed to list calendars' });
      }
    }
  });

  // GET /api/v1/calendars/freebusy - Busy intervals per calendar (queryFreeBusy)
  // ?calendarIds=a,b (default primary, max 50) &timeMin= &timeMax= &timeZone=.
  // A calendar Google could not read, or did not return, is `busy: null` with
  // its reasons in `errors`: unknown, never free. Static path; no
  // /calendars/:calendarId GET exists for it to be shadowed by, but it sits
  // ahead of the param routes anyway.
  app.get('/api/v1/calendars/freebusy', requireCalendarApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      // Refused before defaulting: a repeated time parameter arrives as an
      // array, which qstr would drop to "now"/"+7 days", and calendarIds=,
      // would fall back to primary. Either way the caller would get
      // availability for a window or calendar they did not ask about.
      const repeated = ['timeMin', 'timeMax', 'timeZone']
        .filter((k) => req.query[k] !== undefined && typeof req.query[k] !== 'string');
      if (repeated.length) {
        res.status(400).json({ error: `Query parameter(s) ${repeated.join(', ')} must be given exactly once.` });
        return;
      }
      // Sent but empty (timeMin=) is refused too, not read as omitted: the
      // caller named a bound, and the default window is not what they asked.
      const blank = ['timeMin', 'timeMax', 'timeZone'].filter((k) => req.query[k] === '');
      if (blank.length) {
        res.status(400).json({ error: `Query parameter(s) ${blank.join(', ')} must not be empty. Omit a parameter to use its default.` });
        return;
      }
      // calendarIds may be comma-separated, repeated, or both
      // (calendarIds=a,b&calendarIds=c); qarr combines them, and the 50-id
      // limit applies to the combined list.
      if (req.query.calendarIds !== undefined && !qarr(req.query.calendarIds)) {
        res.status(400).json({ error: 'calendarIds is empty. Omit it for the primary calendar, or give comma-separated calendar ids.' });
        return;
      }
      const { queryFreeBusySchema, performQueryFreeBusy } = await import('../google-calendar/server.js');
      const parsed = queryFreeBusySchema.safeParse({
        calendarIds: qarr(req.query.calendarIds),
        timeMin: qstr(req.query.timeMin) || undefined,
        timeMax: qstr(req.query.timeMax) || undefined,
        timeZone: qstr(req.query.timeZone) || undefined,
      });
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid query parameters', issues: parsed.error.flatten() });
        return;
      }
      // Access rules: every calendar asked about must be allowed.
      await calendarReadGate(req.userSession!.googleCalendar, req.userSession, parsed.data.calendarIds);
      res.json(await performQueryFreeBusy(req.userSession!.googleCalendar, parsed.data));
    } catch (err: any) {
      if (sendCalendarRuleRefusal(res, err)) return;
      // A window or id-count refusal carries no upstream status; Google's own
      // 400 (a malformed time zone) does. Both are the caller's to fix.
      if ((err?.name === 'UserError' && typeof err?.code !== 'number') || err?.code === 400) {
        res.status(400).json({ error: err.message });
        return;
      }
      console.error('Error querying free/busy:', err);
      sendUpstreamError(res, err, { notFound: 'Calendar not found', fallback: 'Failed to query free/busy' });
    }
  });

  // GET /api/v1/calendars/:calendarId/events - List events
  app.get('/api/v1/calendars/:calendarId/events', requireCalendarApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const calendarId = req.params.calendarId as string;
      const calendar = req.userSession!.googleCalendar;

      const now = new Date();
      const thirtyDaysLater = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
      const timeMin = (req.query.timeMin as string) || now.toISOString();
      const timeMax = (req.query.timeMax as string) || thirtyDaysLater.toISOString();
      const maxResults = Math.min(parseInt(req.query.maxResults as string) || 50, 2500);
      const query = req.query.query as string | undefined;
      const singleEvents = req.query.singleEvents !== 'false';
      // Access rules: the calendar must be allowed; free/busy only refuses a
      // text search and strips every event to its time and busy/free.
      const { rules } = await calendarReadGate(calendar, req.userSession, [calendarId]);
      assertCalendarSearchAllowed(rules, query);

      const response = await calendar.events.list({
        calendarId,
        timeMin,
        timeMax,
        maxResults,
        singleEvents,
        orderBy: singleEvents ? 'startTime' : undefined,
        q: query,
      });

      const events = response.data.items || [];
      if (rules?.freeBusyOnly) {
        res.json({ calendarId, count: events.length, freeBusyOnly: true, events: events.map(freeBusyOnlyEvent) });
        return;
      }
      res.json({
        calendarId,
        count: events.length,
        events: events.map((event: any) => ({
          id: event.id,
          summary: event.summary || null,
          description: event.description || null,
          location: event.location || null,
          start: event.start?.dateTime || event.start?.date || null,
          end: event.end?.dateTime || event.end?.date || null,
          status: event.status,
          htmlLink: event.htmlLink || null,
          creator: event.creator?.email || null,
          organizer: event.organizer?.email || null,
          attendees: (event.attendees || []).map((a: any) => ({
            email: a.email,
            responseStatus: a.responseStatus || 'needsAction',
          })),
        })),
      });
    } catch (err: any) {
      if (sendCalendarRuleRefusal(res, err)) return;
      console.error('Error listing events:', err);
      if (err.code === 404) {
        res.status(404).json({ error: 'Calendar not found' });
      } else if (err.code === 403) {
        res.status(403).json({ error: 'Permission denied' });
      } else {
        res.status(500).json({ error: err.message || 'Failed to list events' });
      }
    }
  });

  // GET /api/v1/calendars/:calendarId/events/:eventId - Get event details
  app.get('/api/v1/calendars/:calendarId/events/:eventId', requireCalendarApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { calendarId, eventId } = req.params;
      const calendar = req.userSession!.googleCalendar;
      const { rules } = await calendarReadGate(calendar, req.userSession, [calendarId as string]);

      const response: any = await calendar.events.get({
        calendarId: calendarId as string,
        eventId: eventId as string,
      });

      const event = response.data;
      if (rules?.freeBusyOnly) {
        res.json({ ...freeBusyOnlyEvent(event), freeBusyOnly: true });
        return;
      }
      res.json({
        id: event.id,
        summary: event.summary || null,
        description: event.description || null,
        location: event.location || null,
        start: event.start?.dateTime || event.start?.date || null,
        end: event.end?.dateTime || event.end?.date || null,
        status: event.status,
        htmlLink: event.htmlLink || null,
        creator: event.creator?.email || null,
        organizer: event.organizer?.email || null,
        attendees: (event.attendees || []).map((a: any) => ({
          email: a.email,
          responseStatus: a.responseStatus || 'needsAction',
        })),
        recurrence: event.recurrence || null,
      });
    } catch (err: any) {
      if (sendCalendarRuleRefusal(res, err)) return;
      console.error('Error getting event:', err);
      if (err.code === 404) {
        res.status(404).json({ error: 'Event not found' });
      } else if (err.code === 403) {
        res.status(403).json({ error: 'Permission denied' });
      } else {
        res.status(500).json({ error: err.message || 'Failed to get event' });
      }
    }
  });

  // === Google Calendar event writes ===
  //
  // Four routes, three handlers, ONE validation contract. Every body is
  // safeParsed with the MCP tool's own exported schema
  // (createEventSchema / updateEventSchema / deleteEventSchema) instead of the
  // `if (!summary)` presence checks that used to live here: REST has no FastMCP
  // Zod pass in front of it, so those checks were the only validation, and they
  // never looked at a single type — `attendees: "a@b.com"` went to Google as a
  // string and failed there as an opaque 400.
  //
  // The path param is merged OVER the body so a URL and a mismatched body key
  // cannot disagree about which calendar or event is being written.
  //
  // These widen what the permanent dashboard API key can do: it reaches the same
  // createServiceAuth gate as the reads, so a key that could only read a
  // calendar yesterday can now create, change and delete events on it.

  // POST /api/v1/calendars/:calendarId/events - Create event
  app.post('/api/v1/calendars/:calendarId/events', requireCalendarApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { createEventSchema, performCreateEvent, projectEvent } = await import('../google-calendar/server.js');
      const parsed = createEventSchema.safeParse({ ...req.body, calendarId: req.params.calendarId });
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid request body', issues: parsed.error.flatten() });
        return;
      }
      await guardCalendarWrite(req.userSession!.googleCalendar, req.userSession, 'createEvent', parsed.data.calendarId);
      const event = await performCreateEvent(req.userSession!.googleCalendar, parsed.data);
      res.status(201).json(projectEvent(event));
    } catch (err: any) {
      if (sendCalendarRuleRefusal(res, err)) return;
      console.error('Error creating event:', err);
      // A refusal the caller can fix (a recurring event without timeZone)
      // carries no upstream status; Google's own 400 does.
      if ((err?.name === 'UserError' && typeof err?.code !== 'number') || err?.code === 400) {
        res.status(400).json({ error: err.message });
        return;
      }
      sendUpstreamError(res, err, { notFound: 'Calendar not found', fallback: 'Failed to create event' });
    }
  });

  // Shared by the catalogued POST and the uncatalogued legacy PATCH on the same
  // path. The PATCH is ChatGPT Custom Actions compat and its clients are already
  // written against it; pointing both at one function is what stops the two
  // verbs answering the same write differently, which they previously did (the
  // PATCH copy built its own event resource and had drifted from the tool).
  const handleCalendarEventUpdate = async (req: ApiAuthenticatedRequest, res: Response) => {
    try {
      const { updateEventSchema, performUpdateEvent, projectEvent } = await import('../google-calendar/server.js');
      const parsed = updateEventSchema.safeParse({
        ...req.body,
        calendarId: req.params.calendarId,
        eventId: req.params.eventId,
      });
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid request body', issues: parsed.error.flatten() });
        return;
      }
      await guardCalendarWrite(req.userSession!.googleCalendar, req.userSession, 'updateEvent', parsed.data.calendarId);
      const { event, guestChanges } = await performUpdateEvent(req.userSession!.googleCalendar, parsed.data);
      // guestChanges is an added key, present only when the guest list was edited.
      res.json({ ...projectEvent(event), ...(guestChanges ? { guestChanges } : {}) });
    } catch (err: any) {
      if (sendCalendarRuleRefusal(res, err)) return;
      console.error('Error updating event:', err);
      // Refusals the caller can fix (removing someone not invited, an RSVP with
      // no invitation) and Google's own 400 (a bad dateTime) used to answer 500.
      // Same mapping as the create route.
      if ((err?.name === 'UserError' && typeof err?.code !== 'number') || err?.code === 400) {
        res.status(400).json({ error: err.message });
        return;
      }
      sendUpstreamError(res, err, { notFound: 'Event not found', fallback: 'Failed to update event' });
    }
  };

  // POST /api/v1/calendars/:calendarId/events/:eventId - Update event
  // POST rather than PATCH because the REST catalog's method union is GET | POST.
  app.post('/api/v1/calendars/:calendarId/events/:eventId', requireCalendarApiKey, handleCalendarEventUpdate);
  // PATCH /api/v1/calendars/:calendarId/events/:eventId - legacy, uncatalogued
  app.patch('/api/v1/calendars/:calendarId/events/:eventId', requireCalendarApiKey, handleCalendarEventUpdate);

  // POST /api/v1/calendars/:calendarId/events/:eventId/cancel - Delete event
  //
  // DESTRUCTIVE, exposed with explicit sign-off. POST to an action path rather
  // than DELETE on the resource: DELETE is not in the catalog's method union,
  // and an explicit verb reads as deliberate at the call site. sendUpdates
  // defaults to 'none', so a deletion does NOT email attendees unless asked.
  app.post('/api/v1/calendars/:calendarId/events/:eventId/cancel', requireCalendarApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { deleteEventSchema } = await import('../google-calendar/server.js');
      const parsed = deleteEventSchema.safeParse({
        ...req.body,
        calendarId: req.params.calendarId,
        eventId: req.params.eventId,
      });
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid request body', issues: parsed.error.flatten() });
        return;
      }
      await guardCalendarWrite(req.userSession!.googleCalendar, req.userSession, 'deleteEvent', parsed.data.calendarId);
      await req.userSession!.googleCalendar.events.delete({
        calendarId: parsed.data.calendarId,
        eventId: parsed.data.eventId,
        sendUpdates: parsed.data.sendUpdates,
      });
      // Google answers 204 with no body, so there is nothing to echo and no
      // re-read possible — the event is gone. Report what was deleted rather
      // than a bare {success:true}, so a pipeline can log it.
      res.json({ deleted: true, calendarId: parsed.data.calendarId, eventId: parsed.data.eventId });
    } catch (err: any) {
      if (sendCalendarRuleRefusal(res, err)) return;
      console.error('Error deleting event:', err);
      sendUpstreamError(res, err, { notFound: 'Event not found', fallback: 'Failed to delete event' });
    }
  });

  // DELETE /api/v1/calendars/:calendarId/events/:eventId - legacy, uncatalogued
  app.delete('/api/v1/calendars/:calendarId/events/:eventId', requireCalendarApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { calendarId, eventId } = req.params;
      const sendUpdates = (qstr(req.query.sendUpdates, 'none') || 'none') as 'all' | 'externalOnly' | 'none';
      await guardCalendarWrite(req.userSession!.googleCalendar, req.userSession, 'deleteEvent', calendarId as string);
      await req.userSession!.googleCalendar.events.delete({
        calendarId: calendarId as string,
        eventId: eventId as string,
        sendUpdates,
      });
      res.json({ success: true });
    } catch (err: any) {
      if (sendCalendarRuleRefusal(res, err)) return;
      console.error('Error deleting event:', err);
      sendUpstreamError(res, err, { notFound: 'Event not found', fallback: 'Failed to delete event' });
    }
  });

  // === Google Sheets REST API ===

  // GET /api/v1/sheets - List spreadsheets
  app.get('/api/v1/sheets', requireSheetsApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { enforceSheetsRest, filterSpreadsheetListing } = await import('../google-sheets/accessRules.js');
      const rules = await enforceSheetsRest(req.userSession, 'listGoogleSheets', {});
      const drive = req.userSession!.googleDrive;
      // Shared with the listGoogleSheets MCP tool — see
      // src/google-sheets/listHandlers.ts. Do not inline a Drive query here.
      const files = await listSpreadsheetFiles(drive, {
        query: (req.query.query as string) || undefined,
        maxResults: parseInt(req.query.maxResults as string) || 20,
        orderBy: (req.query.orderBy as SpreadsheetOrderBy) || undefined,
        searchContent: req.query.searchContent === 'true',
        corpora: (req.query.corpora as any) || undefined,
        driveId: (req.query.driveId as string) || undefined,
      });
      const { kept, hidden } = await filterSpreadsheetListing(rules, files);
      res.json({ spreadsheets: kept, hiddenByRules: hidden });
    } catch (err: any) {
      if ((await import('../accessRules/core.js')).sendAccessDenied(res, err)) return;

      // 502, never Google's own status. On this endpoint 401/403 mean the
      // caller's REST bearer was rejected by requireSheetsApiKey; reusing them
      // for an upstream Google failure would tell a client to re-mint its
      // bearer when the real fix is re-authorizing the Google connection.
      // 502 says "your request was fine, the upstream wasn't" — and the
      // message carries Google's actual reason.
      res.status(502).json({
        error: describeDriveError(err, 'list spreadsheets', LIST_SPREADSHEETS_SCOPE),
      });
    }
  });

  // GET /api/v1/sheets/:spreadsheetId - Get spreadsheet info
  app.get('/api/v1/sheets/:spreadsheetId', requireSheetsApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      await (await import('../google-sheets/accessRules.js')).enforceSheetsRest(req.userSession, 'getSpreadsheetInfo', { spreadsheetId: req.params.spreadsheetId });
      const sheets = req.userSession!.googleSheets;
      const result = await sheets.spreadsheets.get({
        spreadsheetId: req.params.spreadsheetId as string, includeGridData: false,
      });
      res.json(result.data);
    } catch (err: any) {
      if ((await import('../accessRules/core.js')).sendAccessDenied(res, err)) return;
      res.status(err.code === 404 ? 404 : 500).json({ error: err.message || 'Failed to get spreadsheet' });
    }
  });

  // FORMULA returns the formula text instead of its result; UNFORMATTED_VALUE the
  // raw number behind a currency or date display.
  const SHEETS_VALUE_RENDER_OPTIONS = ['FORMATTED_VALUE', 'UNFORMATTED_VALUE', 'FORMULA'];

  // POST /api/v1/sheets/:spreadsheetId/read - Read a range
  app.post('/api/v1/sheets/:spreadsheetId/read', requireSheetsApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { range, valueRenderOption } = req.body;
      if (!range) { res.status(400).json({ error: 'range is required' }); return; }
      if (valueRenderOption !== undefined && !SHEETS_VALUE_RENDER_OPTIONS.includes(valueRenderOption)) {
        res.status(400).json({ error: `valueRenderOption must be one of ${SHEETS_VALUE_RENDER_OPTIONS.join(', ')}` });
        return;
      }
      // Uncatalogued ChatGPT-compat sibling of GET .../ranges: the same tool's rule.
      await (await import('../google-sheets/accessRules.js')).enforceSheetsRest(req.userSession, 'readSpreadsheet', { spreadsheetId: req.params.spreadsheetId });
      const sheets = req.userSession!.googleSheets;
      const result = await sheets.spreadsheets.values.get({
        spreadsheetId: req.params.spreadsheetId as string, range,
        ...(valueRenderOption ? { valueRenderOption } : {}),
      });
      res.json({ range: result.data.range, values: result.data.values || [] });
    } catch (err: any) {
      if ((await import('../accessRules/core.js')).sendAccessDenied(res, err)) return;

      res.status(err.code === 404 ? 404 : 500).json({ error: err.message || 'Failed to read range' });
    }
  });

  // === Google Sheets writes ===
  //
  // Every body is safeParsed with the MCP tool's own exported schema. The old
  // `if (!range || !values)` checks here validated presence and nothing else, so
  // `values: "a,b"` — a string, not the 2D array the API needs — passed and
  // failed upstream as an opaque Google 400.
  //
  // Bodies on these paths are parsed with the 5mb limit from
  // REST_LARGE_BODY_PREFIXES, not the global 100kb: bulk rows are the entire
  // reason a spreadsheet write belongs on this plane, and the default would 413
  // the use case with an HTML error page.
  //
  // As with the calendar writes, these widen what the permanent dashboard API
  // key can mutate — it reaches the same createServiceAuth gate as the reads.

  // POST /api/v1/sheets - Create a spreadsheet, optionally seeded with rows
  app.post('/api/v1/sheets', requireSheetsApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { createSpreadsheetSchema, performCreateSpreadsheet } = await import('../google-sheets/server.js');
      const parsed = createSpreadsheetSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid request body', issues: parsed.error.flatten() });
        return;
      }
      await (await import('../google-sheets/accessRules.js')).enforceSheetsRest(req.userSession, 'createSpreadsheet', parsed.data);
      const result = await performCreateSpreadsheet(
        req.userSession!.googleDrive,
        req.userSession!.googleSheets,
        parsed.data,
      );
      // 201 even when the seed failed: the spreadsheet exists by then, so an
      // error status would tell a caller nothing was created and invite a retry
      // that makes a second one. `initialDataWritten` is how they tell.
      res.status(201).json({
        spreadsheetId: result.file.id,
        name: result.file.name ?? null,
        webViewLink: result.file.webViewLink ?? null,
        driveId: result.file.driveId ?? null,
        initialDataWritten: result.initialDataWritten,
        ...(result.initialDataError ? { initialDataError: result.initialDataError } : {}),
      });
    } catch (err: any) {
      if ((await import('../accessRules/core.js')).sendAccessDenied(res, err)) return;
      console.error('Error creating spreadsheet:', err);
      sendUpstreamError(res, err, { notFound: 'Parent folder not found', fallback: 'Failed to create spreadsheet' });
    }
  });

  // POST /api/v1/sheets/:spreadsheetId/write - Overwrite a range
  app.post('/api/v1/sheets/:spreadsheetId/write', requireSheetsApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { writeSpreadsheetSchema } = await import('../google-sheets/server.js');
      const parsed = writeSpreadsheetSchema.safeParse({ ...req.body, spreadsheetId: req.params.spreadsheetId });
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid request body', issues: parsed.error.flatten() });
        return;
      }
      await (await import('../google-sheets/accessRules.js')).enforceSheetsRest(req.userSession, 'writeSpreadsheet', parsed.data);
      const SheetsHelpers = await import('../google-sheets/apiHelpers.js');
      const result = await SheetsHelpers.writeRange(
        req.userSession!.googleSheets,
        parsed.data.spreadsheetId,
        parsed.data.range,
        parsed.data.values,
        parsed.data.valueInputOption,
      );
      // Response keys unchanged from the pre-catalog route — ChatGPT Custom
      // Actions clients parse this shape.
      res.json({
        updatedCells: result.updatedCells,
        updatedRows: result.updatedRows,
        updatedRange: result.updatedRange,
      });
    } catch (err: any) {
      if ((await import('../accessRules/core.js')).sendAccessDenied(res, err)) return;
      console.error('Error writing range:', err);
      // A Google 400 on this path describes the request, not an upstream fault,
      // and the common one is "exceeds grid limits" — whose message (see
      // writeRange in google-sheets/apiHelpers.ts) names the three ways to make
      // room. sendUpstreamError only knows 404 and 403, so letting it through
      // would answer 500 and read as "server problem, retry", sending the
      // caller to look at Google instead of at their range.
      if (err?.code === 400) {
        res.status(400).json({ error: err.message || 'Failed to write to range' });
        return;
      }
      sendUpstreamError(res, err, { notFound: 'Spreadsheet not found', fallback: 'Failed to write to range' });
    }
  });

  // POST /api/v1/sheets/:spreadsheetId/append - Append rows
  app.post('/api/v1/sheets/:spreadsheetId/append', requireSheetsApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { appendSpreadsheetRowsSchema } = await import('../google-sheets/server.js');
      const parsed = appendSpreadsheetRowsSchema.safeParse({ ...req.body, spreadsheetId: req.params.spreadsheetId });
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid request body', issues: parsed.error.flatten() });
        return;
      }
      await (await import('../google-sheets/accessRules.js')).enforceSheetsRest(req.userSession, 'appendSpreadsheetRows', parsed.data);
      const SheetsHelpers = await import('../google-sheets/apiHelpers.js');
      const result = await SheetsHelpers.appendValues(
        req.userSession!.googleSheets,
        parsed.data.spreadsheetId,
        parsed.data.range,
        parsed.data.values,
        parsed.data.valueInputOption,
      );
      res.json({ updates: result.updates });
    } catch (err: any) {
      if ((await import('../accessRules/core.js')).sendAccessDenied(res, err)) return;
      console.error('Error appending rows:', err);
      sendUpstreamError(res, err, { notFound: 'Spreadsheet not found', fallback: 'Failed to append rows' });
    }
  });

  // POST /api/v1/sheets/:spreadsheetId/batchUpdate - Formatting + tab lifecycle
  //
  // The operation list reaches deleteSheet, which destroys a tab and every value
  // on it, with no confirmation step behind a curl. Reviewed and accepted when
  // this endpoint was added; the catalog notes carry the warning into the docs.
  // Operation types are NOT filtered here on purpose: narrowing them would make
  // this surface diverge from the schema the MCP tool validates against, which
  // is the drift the shared schema exists to prevent.
  app.post('/api/v1/sheets/:spreadsheetId/batchUpdate', requireSheetsApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { batchUpdateSpreadsheetSchema, performBatchUpdateSpreadsheet } = await import('../google-sheets/server.js');
      const parsed = batchUpdateSpreadsheetSchema.safeParse({ ...req.body, spreadsheetId: req.params.spreadsheetId });
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid request body', issues: parsed.error.flatten() });
        return;
      }
      await (await import('../google-sheets/accessRules.js')).enforceSheetsRest(req.userSession, 'batchUpdateSpreadsheet', parsed.data);
      const result = await performBatchUpdateSpreadsheet(req.userSession!.googleSheets, parsed.data);
      res.json({
        spreadsheetId: parsed.data.spreadsheetId,
        title: result.title,
        applied: result.applied,
        // One line per operation, in order, so a 40-op batch can be audited
        // against what was sent. The batch is atomic: if this answers, all of
        // them applied.
        operations: result.summaries.map((line) => line.trim()),
        chartIds: result.chartIds,
      });
    } catch (err: any) {
      if ((await import('../accessRules/core.js')).sendAccessDenied(res, err)) return;
      console.error('Error applying batch update:', err);
      // A per-operation rejection (an unknown sheet name, a malformed range)
      // arrives as a FastMCP UserError naming the operation's index and type. It
      // is a bad request, not an upstream fault, and 502-ing it would send the
      // caller looking at Google instead of at their own operation list.
      //
      // The status check comes FIRST and is load-bearing: the Sheets helpers raise
      // UserError too, for Google's own 404s and 403s — the metadata read this op
      // begins with is the usual source — and treating those as a bad request
      // reported a spreadsheet that does not exist as "400, fix your operations".
      // Those carry the upstream status (upstreamUserError in
      // google-sheets/apiHelpers.ts); an operation-validation error carries none.
      //
      // Matched by name, not `instanceof`: this module imports no part of
      // FastMCP — it is the web process — and pulling the MCP framework in to
      // narrow one error for one status code is not worth it. FastMCPError sets
      // `name = new.target.name` in its constructor, so the name is reliable.
      if (err?.name === 'UserError' && typeof err?.code !== 'number') {
        res.status(400).json({ error: err.message });
        return;
      }
      sendUpstreamError(res, err, { notFound: 'Spreadsheet not found', fallback: 'Failed to apply batch update' });
    }
  });

  // POST /api/v1/sheets/:spreadsheetId/sheets - Add a tab (addSpreadsheetSheet)
  // 201 with the properties Google reports, so the grid is the one it made.
  app.post('/api/v1/sheets/:spreadsheetId/sheets', requireSheetsApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { addSpreadsheetSheetSchema, performAddSpreadsheetSheet } = await import('../google-sheets/server.js');
      const parsed = addSpreadsheetSheetSchema.safeParse({ ...req.body, spreadsheetId: req.params.spreadsheetId });
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid request body', issues: parsed.error.flatten() });
        return;
      }
      await (await import('../google-sheets/accessRules.js')).enforceSheetsRest(req.userSession, 'addSpreadsheetSheet', parsed.data);
      const sheet = await performAddSpreadsheetSheet(req.userSession!.googleSheets, parsed.data);
      res.status(201).json({ spreadsheetId: parsed.data.spreadsheetId, ...sheet });
    } catch (err: any) {
      if ((await import('../accessRules/core.js')).sendAccessDenied(res, err)) return;
      console.error('Error adding sheet:', err);
      // Google's 400 here is the request (a tab of that name already exists);
      // 502 is a reply with no sheet in it.
      if (err?.code === 400 || err?.code === 502) {
        res.status(err.code).json({ error: err.message });
        return;
      }
      sendUpstreamError(res, err, { notFound: 'Spreadsheet not found', fallback: 'Failed to add sheet' });
    }
  });

  // POST /api/v1/sheets/:spreadsheetId/cells/update-by-field - updateCellByFieldName
  // Finds the row whose searchColumn equals searchValue and writes newValue
  // into the column whose row-1 header is fieldName. No matching row is a 404,
  // an unknown header a 400 listing the headers; neither writes anything.
  app.post('/api/v1/sheets/:spreadsheetId/cells/update-by-field', requireSheetsApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { updateCellByFieldNameSchema, performUpdateCellByFieldName } = await import('../google-sheets/server.js');
      const parsed = updateCellByFieldNameSchema.safeParse({ ...req.body, spreadsheetId: req.params.spreadsheetId });
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid request body', issues: parsed.error.flatten() });
        return;
      }
      await (await import('../google-sheets/accessRules.js')).enforceSheetsRest(req.userSession, 'updateCellByFieldName', parsed.data);
      const result = await performUpdateCellByFieldName(req.userSession!.googleSheets, parsed.data);
      if (!result.success) {
        const body: Record<string, unknown> = { ...result };
        delete body.reason;
        delete body.success;
        res.status(result.reason === 'valueNotFound' ? 404 : 400).json(body);
        return;
      }
      res.json(result);
    } catch (err: any) {
      if ((await import('../accessRules/core.js')).sendAccessDenied(res, err)) return;
      console.error('Error updating cell by field name:', err);
      // A refusal the op made (searchColumn not column letters) carries no
      // upstream status; Google's own 400 does. Both are the caller's to fix.
      if ((err?.name === 'UserError' && typeof err?.code !== 'number') || err?.code === 400) {
        res.status(400).json({ error: err.message });
        return;
      }
      sendUpstreamError(res, err, { notFound: 'Spreadsheet not found', fallback: 'Failed to update cell' });
    }
  });

  // POST /api/v1/sheets/:spreadsheetId/ranges/clear - Clear every value in a range
  //
  // DESTRUCTIVE and irreversible through this API, exposed with explicit
  // sign-off. POST to an action path rather than DELETE on the range.
  app.post('/api/v1/sheets/:spreadsheetId/ranges/clear', requireSheetsApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { clearSpreadsheetRangeSchema } = await import('../google-sheets/server.js');
      const parsed = clearSpreadsheetRangeSchema.safeParse({ ...req.body, spreadsheetId: req.params.spreadsheetId });
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid request body', issues: parsed.error.flatten() });
        return;
      }
      await (await import('../google-sheets/accessRules.js')).enforceSheetsRest(req.userSession, 'clearSpreadsheetRange', parsed.data);
      const SheetsHelpers = await import('../google-sheets/apiHelpers.js');
      const result = await SheetsHelpers.clearRange(
        req.userSession!.googleSheets,
        parsed.data.spreadsheetId,
        parsed.data.range,
      );
      // Google reports the range it actually cleared, which can be wider than
      // the one asked for (an unbounded "Sheet1!A:A" resolves to the used
      // extent) — report its answer, not the request.
      res.json({ clearedRange: result.clearedRange || parsed.data.range });
    } catch (err: any) {
      if ((await import('../accessRules/core.js')).sendAccessDenied(res, err)) return;
      console.error('Error clearing range:', err);
      sendUpstreamError(res, err, { notFound: 'Spreadsheet not found', fallback: 'Failed to clear range' });
    }
  });

  // === Google Drive REST API ===

  // GET /api/v1/drive/files - Search all of Drive, or list recent files (no q)
  app.get('/api/v1/drive/files', requireDriveApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { searchDriveFilesSchema, performSearchDriveFiles, parseQueryBoolean } = await import('../google-drive/filesOps.js');
      const maxResults = qstr(req.query.maxResults);
      const parsed = searchDriveFilesSchema.safeParse({
        query: qstr(req.query.q) || undefined,
        searchIn: qstr(req.query.searchIn) || undefined,
        mimeType: qstr(req.query.mimeType) || undefined,
        modifiedAfter: qstr(req.query.modifiedAfter) || undefined,
        includeTrashed: parseQueryBoolean('includeTrashed', qstr(req.query.includeTrashed) || undefined),
        maxResults: maxResults ? Number(maxResults) : undefined,
        pageToken: qstr(req.query.pageToken) || undefined,
        driveId: qstr(req.query.driveId) || undefined,
      });
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid query', issues: parsed.error.flatten() });
        return;
      }
      const { enforceDriveRest, filterDriveListing } = await import('../google-drive/accessRules.js');
      const rules = await enforceDriveRest(req.userSession, 'searchDriveFiles', parsed.data);
      const found = await performSearchDriveFiles(req.userSession!.googleDrive, parsed.data);
      // A filtered page says how many results the access rules took out.
      const { kept, hidden } = await filterDriveListing(rules, found.files);
      res.json({ ...found, files: kept, hiddenByRules: hidden });
    } catch (err) {
      if ((await import('../accessRules/core.js')).sendAccessDenied(res, err)) return;
      const mapped = (await import('../google-drive/filesOps.js')).driveRestErrorResponse(err);
      if (mapped) { res.status(mapped.status).json(mapped.body); return; }
      sendUpstreamError(res, err, { notFound: 'Not found', fallback: 'Failed to search Drive' });
    }
  });

  // GET /api/v1/drive/changes - The change feed (no pageToken: get a start token)
  app.get('/api/v1/drive/changes', requireDriveApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { listDriveChangesSchema, performListDriveChanges } = await import('../google-drive/filesOps.js');
      const maxResults = qstr(req.query.maxResults);
      const parsed = listDriveChangesSchema.safeParse({
        pageToken: qstr(req.query.pageToken) || undefined,
        driveId: qstr(req.query.driveId) || undefined,
        maxResults: maxResults ? Number(maxResults) : undefined,
      });
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid query', issues: parsed.error.flatten() });
        return;
      }
      const { enforceDriveRest, filterDriveChanges } = await import('../google-drive/accessRules.js');
      const rules = await enforceDriveRest(req.userSession, 'listDriveChanges', parsed.data);
      const feed = await performListDriveChanges(req.userSession!.googleDrive, parsed.data);
      const { kept, hidden } = await filterDriveChanges(rules, feed.changes);
      res.json({ ...feed, changes: kept, hiddenByRules: hidden });
    } catch (err) {
      if ((await import('../accessRules/core.js')).sendAccessDenied(res, err)) return;

      const mapped = (await import('../google-drive/filesOps.js')).driveRestErrorResponse(err);
      if (mapped) { res.status(mapped.status).json(mapped.body); return; }
      sendUpstreamError(res, err, { notFound: 'Not found', fallback: 'Failed to read the change feed' });
    }
  });

  // POST /api/v1/drive/files - Upload a file (optionally converting it)
  app.post('/api/v1/drive/files', requireDriveApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { uploadDriveFileSchema, performUploadDriveFile } = await import('../google-drive/filesOps.js');
      const parsed = uploadDriveFileSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid request body', issues: parsed.error.flatten() });
        return;
      }
      await (await import('../google-drive/accessRules.js')).enforceDriveRest(req.userSession, 'uploadDriveFile', parsed.data);
      const result = await performUploadDriveFile(req.userSession!.googleDrive, parsed.data);
      res.status(201).json(result);
    } catch (err: any) {
      if ((await import('../accessRules/core.js')).sendAccessDenied(res, err)) return;

      // Refusals the caller can fix (both or neither content field, too big, a
      // conversion Drive cannot do) carry no upstream status; Drive's own 400 is
      // the caller's too.
      const mapped = (await import('../google-drive/filesOps.js')).driveRestErrorResponse(err);
      if (mapped) { res.status(mapped.status).json(mapped.body); return; }
      sendUpstreamError(res, err, { notFound: 'Parent folder not found', fallback: 'Failed to upload file' });
    }
  });

  // POST /api/v1/drive/upload-sessions - Open a resumable upload for a large file
  app.post('/api/v1/drive/upload-sessions', requireDriveApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { createDriveUploadSessionSchema, performCreateDriveUploadSession } = await import('../google-drive/filesOps.js');
      const parsed = createDriveUploadSessionSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid request body', issues: parsed.error.flatten() });
        return;
      }
      await (await import('../google-drive/accessRules.js')).enforceDriveRest(req.userSession, 'createDriveUploadSession', parsed.data);
      res.status(201).json(await performCreateDriveUploadSession(req.userSession!.googleDrive, parsed.data));
    } catch (err: any) {
      if ((await import('../accessRules/core.js')).sendAccessDenied(res, err)) return;

      const mapped = (await import('../google-drive/filesOps.js')).driveRestErrorResponse(err);
      if (mapped) { res.status(mapped.status).json(mapped.body); return; }
      sendUpstreamError(res, err, { notFound: 'Parent folder not found', fallback: 'Failed to open upload session' });
    }
  });

  // GET /api/v1/drive/files/:fileId - Get file info
  app.get('/api/v1/drive/files/:fileId', requireDriveApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      await (await import('../google-drive/accessRules.js')).enforceDriveRest(req.userSession, 'getDocumentInfo', { documentId: req.params.fileId });
      const drive = req.userSession!.googleDrive;
      const result = await drive.files.get({
        fileId: req.params.fileId as string, supportsAllDrives: true,
        fields: 'id,name,mimeType,description,size,createdTime,modifiedTime,owners,shared,parents,webViewLink,driveId',
      });
      res.json(result.data);
    } catch (err: any) {
      if ((await import('../accessRules/core.js')).sendAccessDenied(res, err)) return;

      res.status(err.code === 404 ? 404 : 500).json({ error: err.message || 'Failed to get file info' });
    }
  });

  // GET /api/v1/drive/folders/:folderId/contents - List folder contents
  app.get('/api/v1/drive/folders/:folderId/contents', requireDriveApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { enforceDriveRest, filterDriveListing } = await import('../google-drive/accessRules.js');
      const rules = await enforceDriveRest(req.userSession, 'listFolderContents', { folderId: req.params.folderId });
      const drive = req.userSession!.googleDrive;
      // Same 1-100 bound as the MCP tool; the folder id is escaped like every
      // other value in a Drive query.
      const maxResults = Math.min(Math.max(parseInt(req.query.maxResults as string) || 50, 1), 100);
      const pageToken = qstr(req.query.pageToken) || undefined;
      const { escapeDriveQueryLiteral } = await import('../google-drive/toolHandlers.js');
      const q = `'${escapeDriveQueryLiteral(req.params.folderId as string)}' in parents and trashed = false`;
      const result = await drive.files.list({
        q, pageSize: maxResults, orderBy: 'folder,name',
        ...(pageToken ? { pageToken } : {}),
        fields: 'nextPageToken,files(id,name,mimeType,size,modifiedTime,owners)',
        supportsAllDrives: true, includeItemsFromAllDrives: true,
      });
      // nextPageToken is non-null when the folder has more items than this page.
      const { kept, hidden } = await filterDriveListing(rules, result.data.files || []);
      res.json({ items: kept, nextPageToken: result.data.nextPageToken ?? null, hiddenByRules: hidden });
    } catch (err: any) {
      if ((await import('../accessRules/core.js')).sendAccessDenied(res, err)) return;

      res.status(500).json({ error: err.message || 'Failed to list folder contents' });
    }
  });

  // The Drive writes, from the table in src/google-drive/restRoutes.ts.
  for (const route of DRIVE_WRITE_ROUTES) {
    app.post(route.path, requireDriveApiKey, async (req: ApiAuthenticatedRequest, res) => {
      try {
        const parsed = route.schema.safeParse(driveWriteArgs(route, req));
        if (!parsed.success) {
          res.status(400).json({ error: 'Invalid request body', issues: parsed.error.flatten() });
          return;
        }
        await (await import('../google-drive/accessRules.js')).enforceDriveRest(req.userSession, route.tool, parsed.data);
        const result = await route.run(req.userSession!, parsed.data);
        res.status(result.status).json(result.body);
      } catch (err: any) {
        if ((await import('../accessRules/core.js')).sendAccessDenied(res, err)) return;
        // A local refusal (a share missing its emailAddress) and Drive's own 400
        // are the caller's to fix.
        const mapped = (await import('../google-drive/filesOps.js')).driveRestErrorResponse(err);
        if (mapped) { res.status(mapped.status).json(mapped.body); return; }
        sendUpstreamError(res, err, { notFound: route.notFound, fallback: route.fallback });
      }
    });
  }

  // DELETE /api/v1/drive/files/:fileId - Delete file. ChatGPT Custom Actions
  // compat, left uncatalogued: the catalog has no DELETE, and ?permanent=true
  // skips the trash. The catalogued, signed-off way is POST .../:fileId/trash.
  app.delete('/api/v1/drive/files/:fileId', requireDriveApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const permanent = req.query.permanent === 'true';
      await (await import('../google-drive/accessRules.js')).enforceDriveRest(req.userSession, 'deleteFile', { fileId: req.params.fileId, skipTrash: permanent });
      const drive = req.userSession!.googleDrive;
      if (permanent) {
        await drive.files.delete({ fileId: req.params.fileId as string, supportsAllDrives: true });
      } else {
        await drive.files.update({ fileId: req.params.fileId as string, requestBody: { trashed: true }, supportsAllDrives: true });
      }
      res.json({ success: true });
    } catch (err: any) {
      if ((await import('../accessRules/core.js')).sendAccessDenied(res, err)) return;
      res.status(err.code === 404 ? 404 : 500).json({ error: err.message || 'Failed to delete file' });
    }
  });

  // === Google Gmail REST API ===

  // GET /api/v1/gmail/messages - Search emails
  app.get('/api/v1/gmail/messages', requireGmailApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      // ?q is documented, ?query is an alias, any other parameter is a 400
      // naming the accepted ones — see src/google-gmail/restSearch.ts.
      // Access rules: hidden messages are dropped and counted (hiddenByRules).
      const gmail = req.userSession!.googleGmail;
      const view = await gmailViewFor(gmail, req.userSession);
      const { status, body } = await handleSearchEmailsRequest(req.query as Record<string, unknown>, gmail, view);
      res.status(status).json(body);
    } catch (err: any) {
      if (sendGmailRuleRefusal(res, err)) return;
      // Gmail's 400 (a bad pageToken or q), 409 and 429 are the caller's to act
      // on; 403 and 404 map as on the other routes.
      const upstream = gmailPassthroughStatus(err);
      if (upstream) { res.status(upstream).json({ error: err.message || 'Failed to search emails' }); return; }
      sendUpstreamError(res, err, { fallback: 'Failed to search emails' });
    }
  });

  // GET /api/v1/gmail/messages/:messageId - Read email
  // JSON by default (raw Gmail API payload). Accept: text/plain returns the
  // same markdown rendering the readEmail MCP tool emits. The `?format=`
  // query selects the upstream Gmail detail level (full | metadata | minimal
  // | raw); any non-Gmail value (e.g. a REST-negotiation `json`/`text`)
  // falls back to `full`. For text rendering we always force `full` so the
  // body is available.
  app.get('/api/v1/gmail/messages/:messageId', requireGmailApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const gmail = req.userSession!.googleGmail;
      const wantText = negotiateFormat(req) === 'text';
      type GmailDetail = 'full' | 'metadata' | 'minimal' | 'raw';
      const isGmailDetail = (v: string): v is GmailDetail =>
        v === 'full' || v === 'metadata' || v === 'minimal' || v === 'raw';
      const rawFormat = (req.query.format ?? '').toString();
      const gmailFormat: GmailDetail = wantText || !isGmailDetail(rawFormat) ? 'full' : rawFormat;
      // Access rules: checked from labels and From before the message is read.
      await assertGmailMessageVisible(gmail, await gmailViewFor(gmail, req.userSession), req.params.messageId as string);
      const result = await gmail.users.messages.get({
        userId: 'me', id: req.params.messageId as string, format: gmailFormat,
      });
      if (wantText) {
        const { renderEmail } = await import('../google-gmail/apiHelpers.js');
        res.type('text/plain; charset=utf-8').send(renderEmail(result.data));
        return;
      }
      res.json(result.data);
    } catch (err: any) {
      if (sendGmailRuleRefusal(res, err)) return;
      res.status(err.code === 404 ? 404 : 500).json({ error: err.message || 'Failed to read email' });
    }
  });

  // The Gmail writes, from the table in src/google-gmail/restRoutes.ts. A table
  // entry's Gmail failure keeps its status: 400 and 409 are the caller's to fix
  // and 429 is theirs to wait out, none of which sendUpstreamError can say.
  for (const route of GMAIL_WRITE_ROUTES) {
    app.post(route.path, requireGmailApiKey, async (req: ApiAuthenticatedRequest, res) => {
      try {
        const parsed = route.schema.safeParse(gmailWriteArgs(route, req));
        if (!parsed.success) {
          res.status(400).json({ error: 'Invalid request body', issues: parsed.error.flatten() });
          return;
        }
        // Access rules: read-only first, then the target's visibility.
        const gmail = req.userSession!.googleGmail;
        const view = await guardGmailWrite(gmail, await gmailRulesFor(req.userSession), route.tool, parsed.data, gmailCacheKey(req.userSession));
        const result = await route.run(gmail, parsed.data, view);
        res.status(result.status).json(result.body);
      } catch (err: any) {
        if (sendGmailRuleRefusal(res, err)) return;
        console.error(`Error in Gmail ${route.tool}:`, err);
        // A refusal the caller can fix (a draft with neither to nor
        // replyToMessageId, a filter with no criterion) carries no status.
        if (err?.name === 'UserError' && typeof err?.code !== 'number') {
          res.status(400).json({ error: err.message });
          return;
        }
        const status = gmailPassthroughStatus(err);
        if (status) { res.status(status).json({ error: err.message || route.fallback }); return; }
        sendUpstreamError(res, err, { notFound: route.notFound, fallback: route.fallback });
      }
    });
  }

  // PATCH /api/v1/gmail/messages/:messageId - Modify labels
  app.patch('/api/v1/gmail/messages/:messageId', requireGmailApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { addLabelIds, removeLabelIds } = req.body;
      const gmail = req.userSession!.googleGmail;
      await guardGmailWrite(gmail, await gmailRulesFor(req.userSession), 'modifyEmail',
        { messageId: req.params.messageId as string }, gmailCacheKey(req.userSession));
      const result = await gmail.users.messages.modify({
        userId: 'me', id: req.params.messageId as string,
        requestBody: { addLabelIds, removeLabelIds },
      });
      res.json({ id: result.data.id, labelIds: result.data.labelIds });
    } catch (err: any) {
      if (sendGmailRuleRefusal(res, err)) return;
      res.status(err.code === 404 ? 404 : 500).json({ error: err.message || 'Failed to modify email' });
    }
  });

  // DELETE /api/v1/gmail/messages/:messageId - Trash email
  app.delete('/api/v1/gmail/messages/:messageId', requireGmailApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const gmail = req.userSession!.googleGmail;
      await guardGmailWrite(gmail, await gmailRulesFor(req.userSession), 'deleteEmail',
        { messageId: req.params.messageId as string }, gmailCacheKey(req.userSession));
      await gmail.users.messages.trash({ userId: 'me', id: req.params.messageId as string });
      res.json({ success: true });
    } catch (err: any) {
      if (sendGmailRuleRefusal(res, err)) return;
      res.status(err.code === 404 ? 404 : 500).json({ error: err.message || 'Failed to trash email' });
    }
  });

  // === Google Slides REST API ===

  // The Slides writes, from the table in src/google-slides/restRoutes.ts.
  for (const route of SLIDES_WRITE_ROUTES) {
    app.post(route.path, requireSlidesApiKey, async (req: ApiAuthenticatedRequest, res) => {
      let args: Record<string, unknown> = {};
      try {
        const parsed = route.schema.safeParse(slidesWriteArgs(route, req));
        if (!parsed.success) {
          res.status(400).json({ error: 'Invalid request body', issues: parsed.error.flatten() });
          return;
        }
        args = parsed.data;
        await (await import('../google-slides/accessRules.js')).enforceSlidesRest(req.userSession, route.tool, args);
        const result = await route.run(req.userSession!.googleSlides, args);
        res.status(result.status).json(result.body);
      } catch (err: any) {
        if ((await import('../accessRules/core.js')).sendAccessDenied(res, err)) return;
        const mapped = route.errorResponse?.(err, args);
        if (mapped) { res.status(mapped.status).json(mapped.body); return; }
        sendUpstreamError(res, err, { notFound: route.notFound, fallback: route.fallback });
      }
    });
  }

  // GET /api/v1/slides/:presentationId - Get presentation
  app.get('/api/v1/slides/:presentationId', requireSlidesApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      await (await import('../google-slides/accessRules.js')).enforceSlidesRest(req.userSession, 'getPresentation', { presentationId: req.params.presentationId });
      const slides = req.userSession!.googleSlides;
      const result = await slides.presentations.get({ presentationId: req.params.presentationId as string });
      res.json(result.data);
    } catch (err: any) {
      if ((await import('../accessRules/core.js')).sendAccessDenied(res, err)) return;
      res.status(err.code === 404 ? 404 : 500).json({ error: err.message || 'Failed to get presentation' });
    }
  });

  // GET /api/v1/slides/:presentationId/pages/:pageObjectId - Get page details
  app.get('/api/v1/slides/:presentationId/pages/:pageObjectId', requireSlidesApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      await (await import('../google-slides/accessRules.js')).enforceSlidesRest(req.userSession, 'getPage', { presentationId: req.params.presentationId });
      const slides = req.userSession!.googleSlides;
      const result = await slides.presentations.pages.get({
        presentationId: req.params.presentationId as string,
        pageObjectId: req.params.pageObjectId as string,
      });
      res.json(result.data);
    } catch (err: any) {
      if ((await import('../accessRules/core.js')).sendAccessDenied(res, err)) return;
      res.status(err.code === 404 ? 404 : 500).json({ error: err.message || 'Failed to get page' });
    }
  });

  // === ClickUp REST API ===

  // GET /api/v1/clickup/user - Get authorized user
  app.get('/api/v1/clickup/user', requireClickUpApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { ClickUpClient } = await import('../clickup/apiHelpers.js');
      const client = new ClickUpClient(req.userSession!.clickUpAccessToken!);
      const result = await client.getAuthorizedUser();
      res.json(result.user);
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to get user' });
    }
  });

  // GET /api/v1/clickup/workspaces - List workspaces
  app.get('/api/v1/clickup/workspaces', requireClickUpApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { ClickUpClient } = await import('../clickup/apiHelpers.js');
      const client = new ClickUpClient(req.userSession!.clickUpAccessToken!);
      const result = await client.getWorkspaces();
      const rules = clickUpRulesOf(res);
      const { items, hidden } = await rules.filterWorkspaces(result.teams || []);
      res.json({ teams: items, ...clickUpHiddenField(rules, hidden) });
    } catch (err: any) {
      if (sendClickUpAccessDenied(res, err)) return;
      res.status(500).json({ error: err.message || 'Failed to list workspaces' });
    }
  });

  // GET /api/v1/clickup/workspaces/:workspaceId/spaces - List spaces
  app.get('/api/v1/clickup/workspaces/:workspaceId/spaces', requireClickUpApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { ClickUpClient } = await import('../clickup/apiHelpers.js');
      const client = new ClickUpClient(req.userSession!.clickUpAccessToken!);
      const result = await client.getSpaces(req.params.workspaceId as string);
      const rules = clickUpRulesOf(res);
      const { items, hidden } = await rules.filterSpaces(result.spaces || []);
      res.json({ spaces: items, ...clickUpHiddenField(rules, hidden) });
    } catch (err: any) {
      if (sendClickUpAccessDenied(res, err)) return;
      res.status(500).json({ error: err.message || 'Failed to list spaces' });
    }
  });

  // POST /api/v1/clickup/spaces/:spaceId - Create space
  app.post('/api/v1/clickup/spaces/:spaceId', requireClickUpApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { ClickUpClient } = await import('../clickup/apiHelpers.js');
      const client = new ClickUpClient(req.userSession!.clickUpAccessToken!);
      const result = await client.createSpace(req.params.spaceId as string, req.body);
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to create space' });
    }
  });

  // GET /api/v1/clickup/spaces/:spaceId/folders - List folders
  app.get('/api/v1/clickup/spaces/:spaceId/folders', requireClickUpApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { ClickUpClient } = await import('../clickup/apiHelpers.js');
      const client = new ClickUpClient(req.userSession!.clickUpAccessToken!);
      const result = await client.getFolders(req.params.spaceId as string);
      const rules = clickUpRulesOf(res);
      // A folder shown only for navigation keeps just its allowed lists and loses task_count.
      const { items, hidden } = await rules.filterFolders(result.folders || [], req.params.spaceId as string);
      res.json({ folders: items, ...clickUpHiddenField(rules, hidden) });
    } catch (err: any) {
      if (sendClickUpAccessDenied(res, err)) return;
      res.status(500).json({ error: err.message || 'Failed to list folders' });
    }
  });

  // POST /api/v1/clickup/spaces/:spaceId/folders - Create folder
  app.post('/api/v1/clickup/spaces/:spaceId/folders', requireClickUpApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { ClickUpClient } = await import('../clickup/apiHelpers.js');
      const client = new ClickUpClient(req.userSession!.clickUpAccessToken!);
      const result = await client.createFolder(req.params.spaceId as string, req.body);
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to create folder' });
    }
  });

  // GET /api/v1/clickup/folders/:folderId/lists - List lists in folder
  app.get('/api/v1/clickup/folders/:folderId/lists', requireClickUpApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { ClickUpClient } = await import('../clickup/apiHelpers.js');
      const client = new ClickUpClient(req.userSession!.clickUpAccessToken!);
      const result = await client.getListsInFolder(req.params.folderId as string);
      const rules = clickUpRulesOf(res);
      const { items, hidden } = await rules.filterLists(result.lists || [], { folderId: req.params.folderId as string });
      res.json({ lists: items, ...clickUpHiddenField(rules, hidden) });
    } catch (err: any) {
      if (sendClickUpAccessDenied(res, err)) return;
      res.status(500).json({ error: err.message || 'Failed to list lists' });
    }
  });

  // GET /api/v1/clickup/spaces/:spaceId/lists - List lists in space (folderless)
  app.get('/api/v1/clickup/spaces/:spaceId/lists', requireClickUpApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { ClickUpClient } = await import('../clickup/apiHelpers.js');
      const client = new ClickUpClient(req.userSession!.clickUpAccessToken!);
      const result = await client.getFolderlessLists(req.params.spaceId as string);
      const rules = clickUpRulesOf(res);
      const { items, hidden } = await rules.filterLists(result.lists || [], { spaceId: req.params.spaceId as string });
      res.json({ lists: items, ...clickUpHiddenField(rules, hidden) });
    } catch (err: any) {
      if (sendClickUpAccessDenied(res, err)) return;
      res.status(500).json({ error: err.message || 'Failed to list lists' });
    }
  });

  // POST /api/v1/clickup/folders/:folderId/lists - Create list in folder
  app.post('/api/v1/clickup/folders/:folderId/lists', requireClickUpApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { ClickUpClient } = await import('../clickup/apiHelpers.js');
      const client = new ClickUpClient(req.userSession!.clickUpAccessToken!);
      const result = await client.createList(req.params.folderId as string, req.body);
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to create list' });
    }
  });

  // PATCH /api/v1/clickup/lists/:listId - Update list
  app.patch('/api/v1/clickup/lists/:listId', requireClickUpApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { ClickUpClient } = await import('../clickup/apiHelpers.js');
      const client = new ClickUpClient(req.userSession!.clickUpAccessToken!);
      const result = await client.updateList(req.params.listId as string, req.body);
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to update list' });
    }
  });

  // DELETE /api/v1/clickup/lists/:listId - Delete list
  app.delete('/api/v1/clickup/lists/:listId', requireClickUpApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { ClickUpClient } = await import('../clickup/apiHelpers.js');
      const client = new ClickUpClient(req.userSession!.clickUpAccessToken!);
      await client.deleteList(req.params.listId as string);
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to delete list' });
    }
  });

  // GET /api/v1/clickup/lists/:listId/tasks - List tasks
  // JSON by default; Accept: text/plain (or ?format=text) returns the same
  // markdown rendering the listTasks MCP tool emits.
  app.get('/api/v1/clickup/lists/:listId/tasks', requireClickUpApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const {
        ClickUpClient,
        collectTasksInCloseWindow,
        formatCloseWindowCapMessage,
        parseCloseWindow,
      } = await import('../clickup/apiHelpers.js');
      const { formatTaskList } = await import('../clickup/formatHelpers.js');
      const client = new ClickUpClient(req.userSession!.clickUpAccessToken!);
      const params: any = {};
      if (req.query.page) params.page = parseInt(req.query.page as string);
      if (req.query.orderBy) params.order_by = req.query.orderBy;
      if (req.query.statuses) params.statuses = Array.isArray(req.query.statuses) ? req.query.statuses : [req.query.statuses];
      // Tasks in Multiple Lists, defaulted ON to match the listTasks MCP tool.
      // ClickUp omits a task shared into this list unless include_timl is set,
      // so the default answers "what is in this list" instead of "what has its
      // home here" -- pass ?includeMultiListTasks=false to opt out.
      params.include_timl = req.query.includeMultiListTasks !== 'false';

      const win = parseCloseWindow(req.query.closedAfter as string | undefined, req.query.closedBefore as string | undefined);
      if (win.error) { res.status(400).json({ error: win.error }); return; }

      let tasks: any[];
      if (win.from !== undefined || win.to !== undefined) {
        const listId = req.params.listId as string;
        const winParams = { ...params, include_closed: true };
        delete winParams.page;
        const collected = await collectTasksInCloseWindow(
          async (page) => (await client.getTasks(listId, { ...winParams, page })).tasks || [],
          win.from,
          win.to,
        );
        if (collected.hitCap) { res.status(400).json({ error: formatCloseWindowCapMessage(collected.pagesScanned) }); return; }
        tasks = collected.tasks;
      } else {
        const result = await client.getTasks(req.params.listId as string, params);
        tasks = result.tasks || [];
      }

      if (negotiateFormat(req) === 'text') {
        res.type('text/plain; charset=utf-8').send(formatTaskList(tasks));
        return;
      }
      res.json({ tasks });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to list tasks' });
    }
  });

  // GET /api/v1/clickup/tasks/:taskId - Get task
  // JSON by default; Accept: text/plain returns the markdown rendering.
  app.get('/api/v1/clickup/tasks/:taskId', requireClickUpApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { ClickUpClient } = await import('../clickup/apiHelpers.js');
      const { formatTask } = await import('../clickup/formatHelpers.js');
      const client = new ClickUpClient(req.userSession!.clickUpAccessToken!);
      const result = await client.getTask(req.params.taskId as string);
      if (negotiateFormat(req) === 'text') {
        res.type('text/plain; charset=utf-8').send(formatTask(result));
        return;
      }
      res.json(result);
    } catch (err: any) {
      res.status(err.code === 404 ? 404 : 500).json({ error: err.message || 'Failed to get task' });
    }
  });

  // POST /api/v1/clickup/lists/:listId/tasks - Create task
  app.post('/api/v1/clickup/lists/:listId/tasks', requireClickUpApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { ClickUpClient } = await import('../clickup/apiHelpers.js');
      const client = new ClickUpClient(req.userSession!.clickUpAccessToken!);
      const result = await client.createTask(req.params.listId as string, req.body);
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to create task' });
    }
  });

  // PATCH /api/v1/clickup/tasks/:taskId - Update task
  //
  // Passthrough by design: req.body goes to ClickUp verbatim, `parent` included,
  // so a re-parent works over curl here. The guards in the updateTask MCP tool
  // (null rejection, parent pre-flight, cycle check, post-change verification)
  // are error-message quality for an LLM caller, NOT data-integrity checks --
  // ClickUp itself rejects a null parent and rejects cycles. This route's caller
  // is a dashboard API key holder, so they are deliberately not duplicated here;
  // duplicating them would also make `parent` the only field this uncatalogued
  // ChatGPT-Custom-Actions compat route validates. Revisit only if a parent
  // guard ever becomes an integrity guard (something ClickUp accepts but we must
  // prevent).
  app.patch('/api/v1/clickup/tasks/:taskId', requireClickUpApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { ClickUpClient } = await import('../clickup/apiHelpers.js');
      const client = new ClickUpClient(req.userSession!.clickUpAccessToken!);
      const result = await client.updateTask(req.params.taskId as string, req.body);
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to update task' });
    }
  });

  // DELETE /api/v1/clickup/tasks/:taskId - Delete task
  app.delete('/api/v1/clickup/tasks/:taskId', requireClickUpApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { ClickUpClient } = await import('../clickup/apiHelpers.js');
      const client = new ClickUpClient(req.userSession!.clickUpAccessToken!);
      await client.deleteTask(req.params.taskId as string);
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to delete task' });
    }
  });

  // POST /api/v1/clickup/tasks/:taskId/move lives in CLICKUP_WRITE_ROUTES below:
  // its body is the moveTask tool's own schema.

  // GET /api/v1/clickup/lists/:listId/fields - Get custom fields
  app.get('/api/v1/clickup/lists/:listId/fields', requireClickUpApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { ClickUpClient } = await import('../clickup/apiHelpers.js');
      const client = new ClickUpClient(req.userSession!.clickUpAccessToken!);
      const result = await client.getAccessibleCustomFields(req.params.listId as string);
      res.json({ fields: result.fields || [] });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to get custom fields' });
    }
  });

  // POST /api/v1/clickup/tasks/:taskId/fields/:fieldId - Set custom field value
  app.post('/api/v1/clickup/tasks/:taskId/fields/:fieldId', requireClickUpApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { ClickUpClient } = await import('../clickup/apiHelpers.js');
      const client = new ClickUpClient(req.userSession!.clickUpAccessToken!);
      await client.setCustomFieldValue(req.params.taskId as string, req.params.fieldId as string, req.body.value);
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to set custom field' });
    }
  });

  // DELETE /api/v1/clickup/tasks/:taskId/fields/:fieldId - Remove custom field value
  app.delete('/api/v1/clickup/tasks/:taskId/fields/:fieldId', requireClickUpApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { ClickUpClient } = await import('../clickup/apiHelpers.js');
      const client = new ClickUpClient(req.userSession!.clickUpAccessToken!);
      await client.removeCustomFieldValue(req.params.taskId as string, req.params.fieldId as string);
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to remove custom field' });
    }
  });

  // GET /api/v1/clickup/tasks/:taskId/members - Get task members
  app.get('/api/v1/clickup/tasks/:taskId/members', requireClickUpApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { ClickUpClient } = await import('../clickup/apiHelpers.js');
      const client = new ClickUpClient(req.userSession!.clickUpAccessToken!);
      const result = await client.getTaskMembers(req.params.taskId as string);
      res.json({ members: result.members || [] });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to get task members' });
    }
  });

  // GET /api/v1/clickup/workspaces/:workspaceId/tasks/search - Search tasks
  app.get('/api/v1/clickup/workspaces/:workspaceId/tasks/search', requireClickUpApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const query = req.query.query as string || '';
      const page = req.query.page ? parseInt(req.query.page as string) : undefined;
      const customFields = req.query.custom_fields ? JSON.parse(req.query.custom_fields as string) : undefined;
      const {
        ClickUpClient,
        collectTasksInCloseWindow,
        formatCloseWindowCapMessage,
        parseCloseWindow,
      } = await import('../clickup/apiHelpers.js');
      const client = new ClickUpClient(req.userSession!.clickUpAccessToken!);
      const rules = clickUpRulesOf(res);
      // Server-side narrowing where the allowlist allows it; the post-filter is the guarantee.
      const narrow = await rules.taskSearchNarrowing();

      const win = parseCloseWindow(req.query.closedAfter as string | undefined, req.query.closedBefore as string | undefined);
      if (win.error) { res.status(400).json({ error: win.error }); return; }

      if (win.from !== undefined || win.to !== undefined) {
        const workspaceId = req.params.workspaceId as string;
        // Bypass client.searchTasks's client-side name filter during pagination so
        // the loop's "page < 100 → stop" heuristic sees raw ClickUp page sizes.
        const collected = await collectTasksInCloseWindow(
          async (p) => (await client.searchTasks(workspaceId, '', p, customFields, true, narrow)).tasks || [],
          win.from,
          win.to,
        );
        if (collected.hitCap) { res.status(400).json({ error: formatCloseWindowCapMessage(collected.pagesScanned) }); return; }
        const q = query.toLowerCase();
        const filtered = query ? collected.tasks.filter((t: any) => t.name?.toLowerCase().includes(q)) : collected.tasks;
        const visible = await rules.filterTasks(filtered);
        res.json({ tasks: visible.items, ...clickUpHiddenField(rules, visible.hidden) });
        return;
      }

      const result = await client.searchTasks(req.params.workspaceId as string, query, page, customFields, undefined, narrow);
      const visible = await rules.filterTasks(result.tasks || []);
      res.json({ tasks: visible.items, ...clickUpHiddenField(rules, visible.hidden) });
    } catch (err: any) {
      if (sendClickUpAccessDenied(res, err)) return;
      res.status(500).json({ error: err.message || 'Failed to search tasks' });
    }
  });

  // GET /api/v1/clickup/workspaces/:workspaceId/tasks/filter - Filtered team tasks
  // Thin wrapper over ClickUp's server-side filter endpoint. Query params mirror
  // the filterTeamTasks MCP tool 1:1, with camelCase names matching the tool's
  // Zod schema. Date params accept ISO or Unix ms strings and are normalized via
  // parseTimestampInput. Repeat a query param (assignees=a&assignees=b) to pass
  // an array. custom_fields is a JSON-encoded string.
  app.get('/api/v1/clickup/workspaces/:workspaceId/tasks/filter', requireClickUpApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { ClickUpClient, parseTimestampInput } = await import('../clickup/apiHelpers.js');
      const { formatTaskList } = await import('../clickup/formatHelpers.js');
      const client = new ClickUpClient(req.userSession!.clickUpAccessToken!);

      const toArr = (v: any): string[] | undefined => {
        if (v === undefined) return undefined;
        return Array.isArray(v) ? (v as string[]) : [v as string];
      };
      const parseTs = (v: any, field: string): number | undefined => {
        if (v === undefined) return undefined;
        const ts = parseTimestampInput(v as string);
        if (Number.isNaN(ts)) throw new Error(`Invalid ${field}: ${v}`);
        return ts;
      };

      let params: any;
      try {
        params = {
          page: req.query.page !== undefined ? parseInt(req.query.page as string) : undefined,
          order_by: req.query.orderBy as string | undefined,
          reverse: req.query.reverse === 'true',
          subtasks: req.query.subtasks === 'true',
          include_closed: req.query.includeClosed === 'true',
          assignees: toArr(req.query.assignees),
          statuses: toArr(req.query.statuses),
          tags: toArr(req.query.tags),
          space_ids: toArr(req.query.spaceIds),
          project_ids: toArr(req.query.projectIds),
          list_ids: toArr(req.query.listIds),
          date_created_gt: parseTs(req.query.dateCreatedGt, 'dateCreatedGt'),
          date_created_lt: parseTs(req.query.dateCreatedLt, 'dateCreatedLt'),
          date_updated_gt: parseTs(req.query.dateUpdatedGt, 'dateUpdatedGt'),
          date_updated_lt: parseTs(req.query.dateUpdatedLt, 'dateUpdatedLt'),
          due_date_gt: parseTs(req.query.dueDateGt, 'dueDateGt'),
          due_date_lt: parseTs(req.query.dueDateLt, 'dueDateLt'),
          custom_fields: req.query.custom_fields ? JSON.parse(req.query.custom_fields as string) : undefined,
        };
      } catch (e: any) {
        res.status(400).json({ error: e.message });
        return;
      }

      const rules = clickUpRulesOf(res);
      if (!params.space_ids && !params.project_ids && !params.list_ids) {
        // Narrow server-side to the allowlist; the post-filter is the guarantee.
        Object.assign(params, await rules.taskSearchNarrowing());
      }
      const result = await client.filterTeamTasks(req.params.workspaceId as string, params);
      const raw = result.tasks || [];
      const { items: tasks, hidden } = await rules.filterTasks(raw);
      if (negotiateFormat(req) === 'text') {
        const note = hidden ? `\n\n${hidden} task(s) hidden by this connection's access rules; ClickUp returned ${raw.length} on this page.` : '';
        res.type('text/plain; charset=utf-8').send(formatTaskList(tasks) + note);
        return;
      }
      // upstreamCount: page on ClickUp's count (100 = maybe more), not on tasks.length.
      res.json({ tasks, ...clickUpHiddenField(rules, hidden), ...(rules.restricted ? { upstreamCount: raw.length } : {}) });
    } catch (err: any) {
      if (sendClickUpAccessDenied(res, err)) return;
      res.status(500).json({ error: err.message || 'Failed to filter tasks' });
    }
  });

  // GET /api/v1/clickup/workspaces/:workspaceId/events - Task-event history from the store
  // Mirrors the getTaskEventHistory MCP tool 1:1. Query params: since/until
  // (ISO or Unix ms), eventTypes (repeatable), toStatus, taskId, limit.
  // If no subscription exists for (user, workspace), returns 200 with
  // { kind: 'no-subscription', warning, events: [] } — not 404 — so the
  // caller can fall back to filterTeamTasks without inspecting a status code.
  app.get('/api/v1/clickup/workspaces/:workspaceId/events', requireClickUpApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const userId = req.userSession?.userId;
      if (!userId) { res.status(401).json({ error: 'Missing user context' }); return; }

      const { parseTimestampInput } = await import('../clickup/apiHelpers.js');
      const { queryTaskEventsFlow } = await import('../clickup/webhookHelpers.js');
      const store = await import('../clickup/taskEventStore.js');

      const toArr = (v: any): string[] | undefined => {
        if (v === undefined) return undefined;
        return Array.isArray(v) ? (v as string[]) : [v as string];
      };
      const parseTs = (v: any, field: string): number | undefined => {
        if (v === undefined) return undefined;
        const ts = parseTimestampInput(v as string);
        if (Number.isNaN(ts)) throw new Error(`Invalid ${field}: ${v}`);
        return ts;
      };

      let since: number | undefined, until: number | undefined;
      try {
        since = parseTs(req.query.since, 'since');
        until = parseTs(req.query.until, 'until');
      } catch (e: any) {
        res.status(400).json({ error: e.message });
        return;
      }

      const result = await queryTaskEventsFlow(
        { findSubscription: store.findSubscription, queryTaskEvents: store.queryTaskEvents },
        {
          userId,
          workspaceId: req.params.workspaceId as string,
          since, until,
          eventTypes: toArr(req.query.eventTypes),
          toStatus: req.query.toStatus as string | undefined,
          taskId: req.query.taskId as string | undefined,
          limit: req.query.limit !== undefined ? parseInt(req.query.limit as string) : undefined,
        },
      );
      // Each event's task is read to place it; a deleted task cannot be placed, so its events are hidden.
      const rules = clickUpRulesOf(res);
      const { items: events, hidden, unchecked } = await rules.filterTaskEvents(result.events);
      // The webhook's shared secret never leaves the process.
      const subscription = result.subscription ? (({ sharedSecret: _s, ...rest }) => rest)(result.subscription) : undefined;
      res.json({
        ...result,
        subscription,
        events,
        ...clickUpHiddenField(rules, hidden),
        ...(rules.restricted ? { uncheckedByRules: unchecked } : {}),
      });
    } catch (err: any) {
      if (sendClickUpAccessDenied(res, err)) return;
      res.status(500).json({ error: err.message || 'Failed to query task events' });
    }
  });

  // GET /api/v1/clickup/subscriptions - List task-event subscriptions owned by
  // the caller. Optional ?workspaceId to narrow.
  app.get('/api/v1/clickup/subscriptions', requireClickUpApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const userId = req.userSession?.userId;
      if (!userId) { res.status(401).json({ error: 'Missing user context' }); return; }
      const { listSubscriptionsForUser } = await import('../clickup/taskEventStore.js');
      const subs = await listSubscriptionsForUser(userId, req.query.workspaceId as string | undefined);
      // Redact shared_secret before returning — it's for HMAC verification
      // server-side only and must never leave the process.
      const rules = clickUpRulesOf(res);
      const visible: typeof subs = [];
      for (const s of subs) if (await rules.workspaceNavigable(s.workspaceId)) visible.push(s);
      const safe = visible.map(({ sharedSecret: _s, ...rest }) => rest);
      res.json({ subscriptions: safe, ...clickUpHiddenField(rules, subs.length - visible.length) });
    } catch (err: any) {
      if (sendClickUpAccessDenied(res, err)) return;
      res.status(500).json({ error: err.message || 'Failed to list subscriptions' });
    }
  });

  // GET /api/v1/clickup/workspaces/:workspaceId/subscription/debug -
  // Structured diagnostic report cross-referencing local subscription vs
  // ClickUp's own view vs the event store. Mirrors debugTaskEventSubscription
  // MCP tool 1:1. Returns 200 with the report even when things are broken —
  // this is a diagnostic tool, not a health check.
  app.get('/api/v1/clickup/workspaces/:workspaceId/subscription/debug', requireClickUpApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const userId = req.userSession?.userId;
      if (!userId) { res.status(401).json({ error: 'Missing user context' }); return; }
      const { ClickUpClient } = await import('../clickup/apiHelpers.js');
      const { debugTaskEventSubscriptionFlow } = await import('../clickup/webhookHelpers.js');
      const store = await import('../clickup/taskEventStore.js');
      const client = new ClickUpClient(req.userSession!.clickUpAccessToken!);

      const baseUrl = (process.env.BASE_URL || '').replace(/\/+$/, '');
      const expectedEndpoint = baseUrl ? `${baseUrl}/webhooks/clickup/inbound` : '';

      const report = await debugTaskEventSubscriptionFlow(
        {
          findSubscription: store.findSubscription,
          listWebhooks: (workspaceId) => client.listWebhooks(workspaceId),
          countTaskEventsForSubscription: store.countTaskEventsForSubscription,
          queryTaskEvents: store.queryTaskEvents,
        },
        { userId, workspaceId: req.params.workspaceId as string, expectedEndpoint },
      );
      res.json(report);
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to build debug report' });
    }
  });

  // GET /api/v1/clickup/tasks/:taskId/comments - Get comments.
  //
  // Pages to the end of the history by default. ClickUp hands back the 25
  // newest comments per request and nothing that says so, so the previous
  // single-call version answered `{comments: [...25]}` for a 40-comment task
  // with no total, no cursor and no way to ask for the rest — this plane was
  // the documented escape hatch for exactly the bulk read it could not do.
  // The `comments` key and its element shape are unchanged; `scan` is additive
  // and is what tells a client whether the array is the whole history.
  app.get('/api/v1/clickup/tasks/:taskId/comments', requireClickUpApiKey, async (req: ApiAuthenticatedRequest, res) => {
    // `page` and `cursor` are not parameters of this endpoint and never were:
    // ClickUp pages task comments by start + start_id only. Ignoring them is
    // how a caller concludes that paging "changes nothing", so they are
    // refused by name instead.
    const unsupported = ['page', 'cursor'].filter((k) => req.query[k] !== undefined);
    if (unsupported.length) {
      res.status(400).json({
        error: `Unsupported query parameter(s): ${unsupported.join(', ')}. ClickUp pages task comments by start (the \`date\` of the last comment of the previous response) and start_id (its \`id\`), passed together. This endpoint pages to the end of the history on its own — use ?allPages=false for only the newest 25, or ?limit=N for the newest N.`,
      });
      return;
    }

    // Express parses a repeated `?start=a&start=b` into an ARRAY and a nested
    // `?start[x]=y` into an object, both of which qstr drops to ''. A dropped
    // cursor is answered upstream with the newest 25 — the very thing this
    // route now exists to avoid — so a non-scalar is refused by name rather
    // than quietly ignored (same rule as redmineCustomFieldFilters).
    const nonScalar = ['start', 'start_id', 'startId']
      .filter((k) => req.query[k] !== undefined && typeof req.query[k] !== 'string');
    if (nonScalar.length) {
      res.status(400).json({
        error: `Query parameter(s) ${nonScalar.join(', ')} must be given exactly once, as a plain value.`,
      });
      return;
    }

    // Accepting two spellings of one parameter has to refuse a genuine
    // disagreement rather than pick a winner — which one was meant is
    // unknowable. Both are accepted because `start_id` is ClickUp's own name
    // and `startId` is what the MCP tool takes, and a caller reaching for this
    // escape hatch tries both.
    const startIdNative = qstr(req.query.start_id) || undefined;
    const startIdCamel = qstr(req.query.startId) || undefined;
    if (startIdNative && startIdCamel && startIdNative !== startIdCamel) {
      res.status(400).json({ error: 'start_id and startId were both given with different values; pass only one.' });
      return;
    }
    const startId = startIdNative || startIdCamel;
    const start = qstr(req.query.start) || undefined;

    // One half of the cursor is ignored upstream and returns the newest 25
    // again: a silent no-op that reads as a successful page.
    if (!!start !== !!startId) {
      res.status(400).json({
        error: `ClickUp pages task comments by start AND start_id together; ${start ? 'start was given without start_id' : 'start_id was given without start'}. Pass the \`date\` and the \`id\` of the last comment of the previous response, or omit both to read from the newest comment.`,
      });
      return;
    }

    const limit = qoptint(req.query.limit);
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
      res.status(400).json({ error: 'limit must be a positive integer.' });
      return;
    }

    // Opt out, not opt in: the single page is the bug, so completeness is the
    // default and `allPages=false` is for a caller that deliberately wants
    // only ClickUp's newest 25.
    const singlePage = qflag(req.query.allPages) === false;

    try {
      const { ClickUpClient, COMMENTS_PAGE_SIZE } = await import('../clickup/apiHelpers.js');
      const client = new ClickUpClient(req.userSession!.clickUpAccessToken!);
      const scan = await client.getAllTaskComments(req.params.taskId as string, {
        limit,
        start,
        startId,
        maxPages: singlePage ? 1 : undefined,
      });
      if (negotiateFormat(req) === 'text') {
        const { formatTaskComments } = await import('../clickup/formatHelpers.js');
        res.type('text/plain; charset=utf-8').send(formatTaskComments(scan, {
          oldestFirst: qflag(req.query.oldestFirst) === true,
        }));
        return;
      }
      // `complete` is the field to branch on: false means comments remain
      // unread, and nextStart/nextStartId are how to reach them.
      res.json({
        comments: scan.comments,
        scan: {
          returned: scan.comments.length,
          pagesScanned: scan.pagesScanned,
          pageSize: COMMENTS_PAGE_SIZE,
          complete: scan.complete,
          hitCap: scan.hitCap,
          hitLimit: scan.hitLimit,
          stalled: scan.stalled,
          rateLimited: scan.rateLimited,
          cursorUnavailable: scan.cursorUnavailable,
          nextStart: scan.nextStart ?? null,
          nextStartId: scan.nextStartId ?? null,
        },
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to get comments' });
    }
  });

  // POST /api/v1/clickup/tasks/:taskId/comments - Add comment
  app.post('/api/v1/clickup/tasks/:taskId/comments', requireClickUpApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { ClickUpClient } = await import('../clickup/apiHelpers.js');
      const client = new ClickUpClient(req.userSession!.clickUpAccessToken!);
      const result = await client.addTaskComment(req.params.taskId as string, req.body);
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to add comment' });
    }
  });

  // GET /api/v1/clickup/workspaces/:workspaceId/docs - List one page of docs
  app.get('/api/v1/clickup/workspaces/:workspaceId/docs', requireClickUpApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { ClickUpClient, docsFromEnvelope, cursorFromEnvelope } = await import('../clickup/apiHelpers.js');
      const client = new ClickUpClient(req.userSession!.clickUpAccessToken!);
      const result = await client.listDocs(req.params.workspaceId as string, {
        limit: qint(req.query.limit, 100, { min: 10, max: 100 }),
        cursor: qstr(req.query.cursor) || undefined,
      });
      const rules = clickUpRulesOf(res);
      const { items: docs, hidden } = await rules.filterDocs(docsFromEnvelope(result));
      res.json({ docs, nextCursor: cursorFromEnvelope(result) || null, ...clickUpHiddenField(rules, hidden) });
    } catch (err) {
      if (sendClickUpAccessDenied(res, err)) return;
      sendUpstreamError(res, err, { fallback: 'Failed to list docs' });
    }
  });

  // GET /api/v1/clickup/workspaces/:workspaceId/docs/search - Search docs by
  // name across the whole workspace. Matching, paging and sorting all live in
  // ClickUpClient.searchAllDocs so this stays identical to the MCP tool — the
  // two used to carry separate copies of a one-page substring filter.
  app.get('/api/v1/clickup/workspaces/:workspaceId/docs/search', requireClickUpApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { ClickUpClient } = await import('../clickup/apiHelpers.js');
      const client = new ClickUpClient(req.userSession!.clickUpAccessToken!);
      const creatorRaw = qstr(req.query.creator);
      const scan = await client.searchAllDocs(req.params.workspaceId as string, {
        query: qstr(req.query.query) || undefined,
        creator: creatorRaw ? Number(creatorRaw) : undefined,
        parentId: qstr(req.query.parentId) || undefined,
        parentType: qstr(req.query.parentType) || undefined,
      });
      // totalScanned/hitCap/rateLimited ride along so a caller can tell an
      // empty result apart from an incomplete scan.
      const rules = clickUpRulesOf(res);
      const { items: docs, hidden } = await rules.filterDocs(scan.docs);
      res.json({ ...scan, docs, ...clickUpHiddenField(rules, hidden) });
    } catch (err) {
      if (sendClickUpAccessDenied(res, err)) return;
      sendUpstreamError(res, err, { fallback: 'Failed to search docs' });
    }
  });

  // GET /api/v1/clickup/workspaces/:workspaceId/attachments?url= - Download a
  // file ClickUp hosts on its attachments CDN (a recording linked from a Doc).
  // Streams the bytes and honours Range. The URL is fetched BY THIS SERVER with
  // the connection's token, so only this workspace's attachments host is
  // accepted (src/clickup/attachments.ts).
  app.get('/api/v1/clickup/workspaces/:workspaceId/attachments', requireClickUpApiKey, async (req: ApiAuthenticatedRequest, res) => {
    const controller = new AbortController();
    // A client that hangs up mid-recording must stop the upstream download too.
    res.on('close', () => { if (!res.writableFinished) controller.abort(); });
    try {
      const workspaceId = req.params.workspaceId as string;
      const rawUrl = qstr(req.query.url);
      if (!rawUrl) {
        res.status(400).json({ error: 'Query param `url` is required: the attachment URL as it appears in a doc or task.' });
        return;
      }
      const range = typeof req.headers.range === 'string' ? req.headers.range : undefined;
      const {
        AttachmentUrlError, attachmentFileName, contentDisposition, isForwardableRange,
        openAttachment, parseAttachmentUrl, workspaceIsVisible,
      } = await import('../clickup/attachments.js');
      let url: URL;
      try {
        url = parseAttachmentUrl(rawUrl, workspaceId);
      } catch (err) {
        if (err instanceof AttachmentUrlError) { res.status(400).json({ error: err.message }); return; }
        throw err;
      }
      if (range !== undefined && !isForwardableRange(range)) {
        res.status(400).json({ error: `Unsupported Range header "${range}"; only bytes=start-end ranges are forwarded.` });
        return;
      }

      const { ClickUpClient } = await import('../clickup/apiHelpers.js');
      const token = req.userSession!.clickUpAccessToken!;
      if (!workspaceIsVisible(await new ClickUpClient(token).getWorkspaces(), workspaceId)) {
        res.status(404).json({ error: `Workspace ${workspaceId} is not visible to this ClickUp connection.` });
        return;
      }

      const opened = await openAttachment(token, url, { range, signal: controller.signal });
      if (!opened.ok) {
        if (opened.contentRange) res.setHeader('Content-Range', opened.contentRange);
        res.status(opened.status).json({ error: opened.error });
        return;
      }
      const upstream = opened.response;
      res.status(upstream.status);
      for (const header of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
        const value = upstream.headers.get(header);
        if (value) res.setHeader(header, value);
      }
      if (!upstream.headers.get('content-type')) res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', contentDisposition(attachmentFileName(url)));
      if (!upstream.body) { res.end(); return; }
      const { Readable } = await import('node:stream');
      const { pipeline } = await import('node:stream/promises');
      await pipeline(Readable.fromWeb(upstream.body as any), res);
    } catch (err: any) {
      if (res.headersSent) {
        // Mid-stream failure: the status is already committed, so cut the
        // connection — a short Content-Length then shows as a truncated file.
        res.destroy(err);
        return;
      }
      // Only the workspace lookup throws a ClickUp error; its status is
      // Symbol-tagged, so copy it onto .code or sendUpstreamError answers 500.
      const { clickUpErrorStatus } = await import('../clickup/apiHelpers.js');
      const upstream = clickUpErrorStatus(err);
      if (typeof upstream === 'number') (err as any).code = upstream;
      sendUpstreamError(res, err, { fallback: 'Failed to download attachment' });
    }
  });

  // GET /api/v1/clickup/workspaces/:workspaceId/time - Get time entries
  app.get('/api/v1/clickup/workspaces/:workspaceId/time', requireClickUpApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { ClickUpClient } = await import('../clickup/apiHelpers.js');
      const client = new ClickUpClient(req.userSession!.clickUpAccessToken!);
      const params: any = {};
      if (req.query.start_date) params.start_date = req.query.start_date;
      if (req.query.end_date) params.end_date = req.query.end_date;
      if (req.query.assignee) params.assignee = req.query.assignee;
      const rules = clickUpRulesOf(res);
      // task_location is what the rules filter on; entries without a task are hidden under an allowlist.
      if (rules.restricted) params.include_location_names = true;
      const result = await client.getTimeEntries(req.params.workspaceId as string, params);
      if (!rules.restricted) { res.json(result); return; }
      const { items, hidden, unchecked } = await rules.filterTimeEntries(result?.data || []);
      res.json({ ...result, data: items, ...clickUpHiddenField(rules, hidden), uncheckedByRules: unchecked });
    } catch (err: any) {
      if (sendClickUpAccessDenied(res, err)) return;
      res.status(500).json({ error: err.message || 'Failed to get time entries' });
    }
  });

  // POST /api/v1/clickup/workspaces/:workspaceId/time/start - Start time entry
  app.post('/api/v1/clickup/workspaces/:workspaceId/time/start', requireClickUpApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { ClickUpClient } = await import('../clickup/apiHelpers.js');
      const client = new ClickUpClient(req.userSession!.clickUpAccessToken!);
      const result = await client.startTimeEntry(req.params.workspaceId as string, req.body);
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to start time entry' });
    }
  });

  // POST /api/v1/clickup/workspaces/:workspaceId/time/stop - Stop time entry
  app.post('/api/v1/clickup/workspaces/:workspaceId/time/stop', requireClickUpApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { ClickUpClient } = await import('../clickup/apiHelpers.js');
      const client = new ClickUpClient(req.userSession!.clickUpAccessToken!);
      const result = await client.stopTimeEntry(req.params.workspaceId as string);
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to stop time entry' });
    }
  });

  // POST /api/v1/images - Re-host an image and get a public URL to embed in a
  // ClickUp Doc (the REST/API-key sibling of the uploadClickUpDocImage MCP tool).
  // Two body shapes, both converging on the shared image store():
  //   - raw binary bytes (Content-Type: image/png, image/jpeg, image/gif,
  //     image/bmp, image/webp) — the bytes are stored directly; OR
  //   - JSON { "imageUrl": "https://..." } — the URL is fetched and re-hosted.
  // express.raw parses everything EXCEPT application/json (which the global JSON
  // parser already handled), so a raw upload isn't blocked by the 100kb JSON cap.
  app.post(
    '/api/v1/images',
    requireClickUpApiKey,
    express.raw({ type: (req) => !(req.headers['content-type'] || '').includes('application/json'), limit: '20mb' }),
    async (req: ApiAuthenticatedRequest, res) => {
      try {
        const { store, STORED_CONTENT_TYPE, getImagePublicBaseUrl } = await import('../images/imageBlobStore.js');
        getImagePublicBaseUrl(); // fail fast if the image host isn't configured

        let result;
        const body = req.body;
        const imageUrl = (body && typeof body === 'object' && !Buffer.isBuffer(body)) ? body.imageUrl : undefined;
        if (Buffer.isBuffer(body) && body.length > 0) {
          result = await store(body, String(req.headers['content-type'] || ''));
        } else if (typeof imageUrl === 'string' && imageUrl.length > 0) {
          const { fetchImageBytes } = await import('../clickup/docImageStore.js');
          result = await store(await fetchImageBytes(imageUrl), '');
        } else {
          res.status(400).json({ error: 'Provide the image as a raw binary body (Content-Type: image/png, image/jpeg, image/gif, image/bmp, or image/webp) or JSON { "imageUrl": "https://..." }.' });
          return;
        }
        res.status(201).json({ ...result, contentType: STORED_CONTENT_TYPE });
      } catch (err: any) {
        if (err?.httpStatus === 415) { res.status(415).json({ error: err.message }); return; }
        if (err?.httpStatus === 413) { res.status(413).json({ error: err.message }); return; }
        // fetchImageBytes throws UserError for bad/blocked/oversized URLs → 400.
        if (err?.name === 'UserError') { res.status(400).json({ error: err.message }); return; }
        console.error(`[api-images] ${err?.message || err}`);
        res.status(500).json({ error: err?.message || 'Failed to store image' });
      }
    },
  );

  // === REST Data Plane: extended GET endpoints ===
  // These are passthrough siblings of read-only MCP tools that return bulk
  // data. Catalogued in src/restCatalog.ts and discoverable via the
  // listRestEndpoints MCP tool. Bearer is either the permanent apiKey or a
  // 5-minute token from the mintRestBearerForCurl MCP tool.

  // sendUpstreamError lives in ./restUpstreamError.js so it's unit-testable
  // in isolation and so each route's catch can stay a one-liner.

  // GET /api/v1/docs - List Google Docs (?q= triggers search)
  app.get('/api/v1/docs', requireApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const q = qstr(req.query.q);
      const rules = await guardDocs(req, q ? 'searchGoogleDocs' : 'listGoogleDocs', {});
      const drive = req.userSession!.googleDrive;
      const maxResults = qint(req.query.maxResults, 50, { max: 1000 });
      const orderBy = qstr(req.query.orderBy, 'modifiedTime');
      let queryString = "mimeType='application/vnd.google-apps.document' and trashed=false";
      if (q) {
        // Escape backslashes then single quotes so the value is safe to drop
        // into a Drive query string literal. Use string-arg replaceAll to
        // avoid the regex-escape gymnastics.
        const escaped = q.replaceAll('\\', '\\\\').replaceAll("'", "\\'");
        queryString += ` and (name contains '${escaped}' or fullText contains '${escaped}')`;
      }
      const response = await drive.files.list({
        q: queryString,
        pageSize: maxResults,
        orderBy: orderBy === 'name' ? 'name' : orderBy,
        fields: 'nextPageToken,files(id,name,modifiedTime,createdTime,size,webViewLink,owners(displayName,emailAddress),driveId)',
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
      });
      // Filtered by the access rules; hiddenByRules counts this page's drops.
      const { filterDocsListing } = await docsAccessRules();
      const { kept, hidden } = await filterDocsListing(req.userSession, rules, response.data.files || []);
      res.json({ files: kept, nextPageToken: response.data.nextPageToken, hiddenByRules: hidden });
    } catch (err) {
      if (await sendDocsAccessDenied(res, err)) return;
      sendUpstreamError(res, err, { fallback: 'Failed to list docs' });
    }
  });

  // GET /api/v1/docs/:documentId/tabs - List tabs in a Google Doc
  app.get('/api/v1/docs/:documentId/tabs', requireApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      await guardDocs(req, 'listDocumentTabs', { documentId: req.params.documentId as string });
      const docs = req.userSession!.googleDocs;
      const includeContent = req.query.includeContent === 'true';
      const docResponse = await docs.documents.get({
        documentId: req.params.documentId as string,
        includeTabsContent: true,
        fields: includeContent ? 'title,tabs' : 'title,tabs(tabProperties,childTabs)',
      });
      // Flatten the tab tree.
      const flatten = (tabs: any[] = [], level = 0, out: any[] = []): any[] => {
        for (const tab of tabs) {
          out.push({
            tabId: tab.tabProperties?.tabId,
            title: tab.tabProperties?.title || null,
            index: tab.tabProperties?.index ?? null,
            level,
          });
          if (tab.childTabs?.length) flatten(tab.childTabs, level + 1, out);
        }
        return out;
      };
      const allTabs = flatten(docResponse.data.tabs as any[] || []);
      res.json({
        documentId: req.params.documentId,
        title: docResponse.data.title || null,
        tabCount: allTabs.length,
        tabs: allTabs,
      });
    } catch (err) {
      if (await sendDocsAccessDenied(res, err)) return;
      sendUpstreamError(res, err, { notFound: 'Document not found', fallback: 'Failed to list tabs' });
    }
  });

  // GET /api/v1/drive/shared-drives - List shared drives
  app.get('/api/v1/drive/shared-drives', requireDriveApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { enforceDriveRest, filterSharedDrives } = await import('../google-drive/accessRules.js');
      const rules = await enforceDriveRest(req.userSession, 'listSharedDrives', {});
      const drive = req.userSession!.googleDrive;
      const maxResults = qint(req.query.maxResults, 50, { max: 100 });
      const q = qstr(req.query.q);
      const response = await drive.drives.list({
        pageSize: maxResults,
        q: q ? `name contains '${q.replace(/'/g, "\\'")}'` : undefined,
        fields: 'nextPageToken,drives(id,name,createdTime,capabilities)',
      });
      const { kept, hidden } = filterSharedDrives(rules, response.data.drives || []);
      res.json({ drives: kept, nextPageToken: response.data.nextPageToken, hiddenByRules: hidden });
    } catch (err) {
      if ((await import('../accessRules/core.js')).sendAccessDenied(res, err)) return;

      sendUpstreamError(res, err, { fallback: 'Failed to list shared drives' });
    }
  });

  // GET /api/v1/drive/folders/:folderId - Get folder metadata
  app.get('/api/v1/drive/folders/:folderId', requireDriveApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      await (await import('../google-drive/accessRules.js')).enforceDriveRest(req.userSession, 'getFolderInfo', { folderId: req.params.folderId });
      const drive = req.userSession!.googleDrive;
      const response = await drive.files.get({
        fileId: req.params.folderId as string,
        supportsAllDrives: true,
        fields: 'id,name,description,createdTime,modifiedTime,webViewLink,owners(displayName,emailAddress),lastModifyingUser(displayName),shared,parents,driveId,mimeType',
      });
      if (response.data.mimeType !== 'application/vnd.google-apps.folder') {
        res.status(400).json({ error: 'The specified ID does not belong to a folder.' });
        return;
      }
      res.json(response.data);
    } catch (err) {
      if ((await import('../accessRules/core.js')).sendAccessDenied(res, err)) return;
      sendUpstreamError(res, err, { notFound: 'Folder not found', fallback: 'Failed to get folder info' });
    }
  });

  // GET /api/v1/drive/files/:fileId/permissions - List permissions on a file
  app.get('/api/v1/drive/files/:fileId/permissions', requireDriveApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      await (await import('../google-drive/accessRules.js')).enforceDriveRest(req.userSession, 'getFilePermissions', { fileId: req.params.fileId });
      const drive = req.userSession!.googleDrive;
      const response = await drive.permissions.list({
        fileId: req.params.fileId as string,
        supportsAllDrives: true,
        fields: 'permissions(id,type,role,emailAddress,displayName,domain,allowFileDiscovery,deleted)',
      });
      res.json({ fileId: req.params.fileId, permissions: response.data.permissions || [] });
    } catch (err) {
      if ((await import('../accessRules/core.js')).sendAccessDenied(res, err)) return;
      sendUpstreamError(res, err, { notFound: 'File not found', fallback: 'Failed to list permissions' });
    }
  });

  // GET /api/v1/drive/files/:fileId/public - Check public accessibility
  app.get('/api/v1/drive/files/:fileId/public', requireDriveApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      await (await import('../google-drive/accessRules.js')).enforceDriveRest(req.userSession, 'checkPublicAccess', { fileId: req.params.fileId });
      const drive = req.userSession!.googleDrive;
      const [meta, perms] = await Promise.all([
        drive.files.get({
          fileId: req.params.fileId as string,
          supportsAllDrives: true,
          fields: 'id,name,shared,webViewLink',
        }),
        drive.permissions.list({
          fileId: req.params.fileId as string,
          supportsAllDrives: true,
          fields: 'permissions(type,role,domain,allowFileDiscovery)',
        }),
      ]);
      const list = perms.data.permissions || [];
      const anyone = list.find(p => p.type === 'anyone');
      const domain = list.find(p => p.type === 'domain');
      res.json({
        fileId: meta.data.id,
        name: meta.data.name,
        shared: !!meta.data.shared,
        webViewLink: meta.data.webViewLink,
        publiclyAccessible: !!anyone,
        anyoneAccess: anyone ? { role: anyone.role, discoverable: !!anyone.allowFileDiscovery } : null,
        domainAccess: domain ? { domain: domain.domain, role: domain.role } : null,
      });
    } catch (err) {
      if ((await import('../accessRules/core.js')).sendAccessDenied(res, err)) return;
      sendUpstreamError(res, err, { notFound: 'File not found', fallback: 'Failed to check public access' });
    }
  });

  // GET /api/v1/gmail/filters - List filters; GET /api/v1/gmail/filters/:filterId - One filter
  app.get('/api/v1/gmail/filters', requireGmailApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { performListFilters } = await import('../google-gmail/toolHandlers.js');
      await gmailRulesFor(req.userSession); // fail closed on an unreadable rule store
      res.json({ filters: await performListFilters(req.userSession!.googleGmail) });
    } catch (err) {
      if (sendGmailRuleRefusal(res, err)) return;
      const { isMissingFilterScope, RECONNECT_FOR_FILTERS } = await import('../google-gmail/toolHandlers.js');
      if (isMissingFilterScope(err)) { res.status(403).json({ error: RECONNECT_FOR_FILTERS }); return; }
      sendUpstreamError(res, err, { fallback: 'Failed to list filters' });
    }
  });

  app.get('/api/v1/gmail/filters/:filterId', requireGmailApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { performGetFilter } = await import('../google-gmail/toolHandlers.js');
      await gmailRulesFor(req.userSession); // fail closed on an unreadable rule store
      res.json(await performGetFilter(req.userSession!.googleGmail, req.params.filterId as string));
    } catch (err) {
      if (sendGmailRuleRefusal(res, err)) return;
      const { isMissingFilterScope, RECONNECT_FOR_FILTERS } = await import('../google-gmail/toolHandlers.js');
      if (isMissingFilterScope(err)) { res.status(403).json({ error: RECONNECT_FOR_FILTERS }); return; }
      sendUpstreamError(res, err, { notFound: 'Filter not found', fallback: 'Failed to get filter' });
    }
  });

  // GET /api/v1/gmail/labels - List Gmail labels
  app.get('/api/v1/gmail/labels', requireGmailApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const gmail = req.userSession!.googleGmail;
      const view = await gmailViewFor(gmail, req.userSession);
      const response = await gmail.users.labels.list({ userId: 'me' });
      // Access rules: with an allowed-labels list, only those labels, plus the count hidden.
      const { visible, hidden } = filterGmailLabels(view, response.data.labels || []);
      res.json(view ? { labels: visible, hiddenByRules: hidden } : { labels: visible });
    } catch (err) {
      if (sendGmailRuleRefusal(res, err)) return;
      sendUpstreamError(res, err, { fallback: 'Failed to list labels' });
    }
  });

  // GET /api/v1/slides/:presentationId/pages/:pageObjectId/thumbnail - Slide thumbnail URL
  app.get('/api/v1/slides/:presentationId/pages/:pageObjectId/thumbnail', requireSlidesApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      await (await import('../google-slides/accessRules.js')).enforceSlidesRest(req.userSession, 'getPageThumbnail', { presentationId: req.params.presentationId });
      const slides = req.userSession!.googleSlides;
      const thumbnailSize = qstr(req.query.size, 'MEDIUM').toUpperCase();
      const response = await slides.presentations.pages.getThumbnail({
        presentationId: req.params.presentationId as string,
        pageObjectId: req.params.pageObjectId as string,
        'thumbnailProperties.mimeType': 'PNG',
        'thumbnailProperties.thumbnailSize': thumbnailSize,
      });
      res.json({
        presentationId: req.params.presentationId,
        pageObjectId: req.params.pageObjectId,
        contentUrl: response.data.contentUrl,
        width: response.data.width,
        height: response.data.height,
      });
    } catch (err) {
      if ((await import('../accessRules/core.js')).sendAccessDenied(res, err)) return;
      sendUpstreamError(res, err, { notFound: 'Page or presentation not found', fallback: 'Failed to get thumbnail' });
    }
  });

  // GET /api/v1/slides/:presentationId/comments - List comments on a presentation
  app.get('/api/v1/slides/:presentationId/comments', requireSlidesApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      await (await import('../google-slides/accessRules.js')).enforceSlidesRest(req.userSession, 'listPresentationComments', { presentationId: req.params.presentationId });
      const drive = req.userSession!.googleDrive;
      const response = await drive.comments.list({
        fileId: req.params.presentationId as string,
        fields: 'comments(id,content,quotedFileContent,author,createdTime,resolved,replies(id,content,author,createdTime))',
        pageSize: 100,
      });
      res.json({
        presentationId: req.params.presentationId,
        comments: response.data.comments || [],
      });
    } catch (err) {
      if ((await import('../accessRules/core.js')).sendAccessDenied(res, err)) return;
      sendUpstreamError(res, err, { notFound: 'Presentation not found', fallback: 'Failed to list comments' });
    }
  });

  // GET /api/v1/sheets/:spreadsheetId/ranges - Read a range (GET sibling of POST .../read)
  app.get('/api/v1/sheets/:spreadsheetId/ranges', requireSheetsApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const range = qstr(req.query.range);
      if (!range) {
        res.status(400).json({ error: 'Query param `range` is required (e.g. range=Sheet1!A1:D10)' });
        return;
      }
      const valueRenderOption = qstr(req.query.valueRenderOption);
      if (valueRenderOption && !SHEETS_VALUE_RENDER_OPTIONS.includes(valueRenderOption)) {
        res.status(400).json({ error: `valueRenderOption must be one of ${SHEETS_VALUE_RENDER_OPTIONS.join(', ')}` });
        return;
      }
      await (await import('../google-sheets/accessRules.js')).enforceSheetsRest(req.userSession, 'readSpreadsheet', { spreadsheetId: req.params.spreadsheetId });
      const sheets = req.userSession!.googleSheets;
      const response = await sheets.spreadsheets.values.get({
        spreadsheetId: req.params.spreadsheetId as string,
        range,
        ...(valueRenderOption ? { valueRenderOption } : {}),
      });
      const values = response.data.values || [];
      if (negotiateFormat(req) === 'text') {
        if (values.length === 0) {
          res.type('text/plain; charset=utf-8').send(`Range ${range} is empty or does not exist.`);
          return;
        }
        let body = `**Spreadsheet Range:** ${range}\n\n`;
        values.forEach((row: any[], index: number) => {
          body += `Row ${index + 1}: ${JSON.stringify(row)}\n`;
        });
        res.type('text/plain; charset=utf-8').send(body);
        return;
      }
      res.json({
        spreadsheetId: req.params.spreadsheetId,
        range: response.data.range,
        majorDimension: response.data.majorDimension,
        values,
      });
    } catch (err) {
      if ((await import('../accessRules/core.js')).sendAccessDenied(res, err)) return;
      sendUpstreamError(res, err, { notFound: 'Spreadsheet not found', fallback: 'Failed to read range' });
    }
  });

  // GET /api/v1/sheets/:spreadsheetId/cells - Formulas, values, formatting, links per cell
  app.get('/api/v1/sheets/:spreadsheetId/cells', requireSheetsApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { inspectSpreadsheetCellsSchema, performInspectSpreadsheetCells } = await import('../google-sheets/server.js');
      const maxCells = qstr(req.query.maxCells);
      const parsed = inspectSpreadsheetCellsSchema.safeParse({
        spreadsheetId: req.params.spreadsheetId,
        range: qstr(req.query.range),
        ...(maxCells ? { maxCells: Number(maxCells) } : {}),
      });
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid query', issues: parsed.error.flatten() });
        return;
      }
      await (await import('../google-sheets/accessRules.js')).enforceSheetsRest(req.userSession, 'inspectSpreadsheetCells', parsed.data);
      const result = await performInspectSpreadsheetCells(req.userSession!.googleSheets, parsed.data);
      res.json({ spreadsheetId: parsed.data.spreadsheetId, ...result });
    } catch (err: any) {
      if ((await import('../accessRules/core.js')).sendAccessDenied(res, err)) return;
      // A range Google cannot parse ("Nope!A1") is the caller's error, not a 500.
      if (err?.code === 400) { res.status(400).json({ error: err.message || 'Invalid range' }); return; }
      sendUpstreamError(res, err, { notFound: 'Spreadsheet not found', fallback: 'Failed to inspect cells' });
    }
  });

  // GET /api/v1/sheets/:spreadsheetId/rows/:rowNumber - Read a single row
  app.get('/api/v1/sheets/:spreadsheetId/rows/:rowNumber', requireSheetsApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const rowNumber = Number.parseInt(req.params.rowNumber as string, 10);
      if (!Number.isInteger(rowNumber) || rowNumber < 1) {
        res.status(400).json({ error: 'rowNumber must be a positive 1-based integer' });
        return;
      }
      await (await import('../google-sheets/accessRules.js')).enforceSheetsRest(req.userSession, 'readRowByField', { spreadsheetId: req.params.spreadsheetId });
      const sheetName = qstr(req.query.sheet);
      const sheets = req.userSession!.googleSheets;
      const range = sheetName ? `${sheetName}!${rowNumber}:${rowNumber}` : `${rowNumber}:${rowNumber}`;
      const response = await sheets.spreadsheets.values.get({
        spreadsheetId: req.params.spreadsheetId as string,
        range,
      });
      const values = response.data.values?.[0] || [];
      // If ?withHeaders=true, also fetch row 1 and pair them.
      let asObject: Record<string, any> | undefined;
      if (req.query.withHeaders === 'true') {
        const headersRange = sheetName ? `${sheetName}!1:1` : '1:1';
        const headersResp = await sheets.spreadsheets.values.get({
          spreadsheetId: req.params.spreadsheetId as string,
          range: headersRange,
        });
        const headers = (headersResp.data.values?.[0] || []).map(String);
        asObject = {};
        headers.forEach((h, i) => { asObject![h] = values[i] ?? null; });
      }
      res.json({
        spreadsheetId: req.params.spreadsheetId,
        rowNumber,
        sheet: sheetName || null,
        values,
        ...(asObject ? { asObject } : {}),
      });
    } catch (err) {
      if ((await import('../accessRules/core.js')).sendAccessDenied(res, err)) return;
      sendUpstreamError(res, err, { notFound: 'Spreadsheet not found', fallback: 'Failed to read row' });
    }
  });

  // GET /api/v1/sheets/:spreadsheetId/search - Find a row by column value
  app.get('/api/v1/sheets/:spreadsheetId/search', requireSheetsApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const col = qstr(req.query.col);
      const val = qstr(req.query.val);
      const sheetName = qstr(req.query.sheet);
      if (!col || !val) {
        res.status(400).json({ error: 'Query params `col` and `val` are required (e.g. col=A&val=foo)' });
        return;
      }
      // Restrict `col` to A1-style column letters so it cannot expand the
      // range (e.g. "A:Z") or inject sheet references like "A!Sheet2".
      if (!/^[A-Z]+$/i.test(col)) {
        res.status(400).json({ error: 'Query param `col` must be A1 column letters (e.g. A, B, AA).' });
        return;
      }
      await (await import('../google-sheets/accessRules.js')).enforceSheetsRest(req.userSession, 'findRowByValue', { spreadsheetId: req.params.spreadsheetId });
      const sheets = req.userSession!.googleSheets;
      // Cap the search window so an unbounded column read can't be triggered
      // by a sparse value at row ~1M. Callers that need a different window
      // can supply ?startRow= / ?maxRows= explicitly.
      const MAX_ROWS = 10000;
      const startRow = qint(req.query.startRow, 1, { min: 1 });
      const maxRows = qint(req.query.maxRows, MAX_ROWS, { min: 1, max: MAX_ROWS });
      const endRow = startRow + maxRows - 1;
      // The tab name is quoted like every other range built from one: "Q3 Plan"
      // and "Bob's" are rejected by Google unquoted.
      const { columnSearchRange } = await import('../google-sheets/apiHelpers.js');
      const range = columnSearchRange(col, startRow, endRow, sheetName || undefined);
      const response = await sheets.spreadsheets.values.get({
        spreadsheetId: req.params.spreadsheetId as string,
        range,
      });
      const rows = response.data.values || [];
      let rowNumber: number | null = null;
      for (let i = 0; i < rows.length; i++) {
        if (rows[i][0] !== undefined && String(rows[i][0]) === val) {
          rowNumber = startRow + i;
          break;
        }
      }
      res.json({
        spreadsheetId: req.params.spreadsheetId,
        column: col,
        searchValue: val,
        sheet: sheetName || null,
        startRow,
        maxRows,
        rowNumber,
        found: rowNumber !== null,
      });
    } catch (err) {
      if ((await import('../accessRules/core.js')).sendAccessDenied(res, err)) return;
      sendUpstreamError(res, err, { notFound: 'Spreadsheet not found', fallback: 'Failed to search' });
    }
  });

  // GET /api/v1/clickup/docs/:docId - Get a ClickUp doc with its pages
  app.get('/api/v1/clickup/docs/:docId', requireClickUpApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const workspaceId = qstr(req.query.workspaceId);
      if (!workspaceId) {
        res.status(400).json({ error: 'Query param `workspaceId` is required' });
        return;
      }
      const { ClickUpClient } = await import('../clickup/apiHelpers.js');
      const client = new ClickUpClient(req.userSession!.clickUpAccessToken!);
      // Let getDocPages rejections propagate to the outer catch so a real
      // failure is reported as 4xx/5xx, not masked as "no pages".
      const [doc, pages] = await Promise.all([
        client.getDoc(workspaceId, req.params.docId as string),
        client.getDocPages(workspaceId, req.params.docId as string),
      ]);
      res.json({ doc, pages });
    } catch (err) {
      sendUpstreamError(res, err, { notFound: 'Doc not found', fallback: 'Failed to get doc' });
    }
  });

  // GET /api/v1/clickup/docs/:docId/pages/:pageId - Get a page within a ClickUp doc
  app.get('/api/v1/clickup/docs/:docId/pages/:pageId', requireClickUpApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const workspaceId = qstr(req.query.workspaceId);
      if (!workspaceId) {
        res.status(400).json({ error: 'Query param `workspaceId` is required' });
        return;
      }
      const contentFormat = qstr(req.query.contentFormat, 'text/md');
      const { ClickUpClient } = await import('../clickup/apiHelpers.js');
      const client = new ClickUpClient(req.userSession!.clickUpAccessToken!);
      const page = await client.getPage(workspaceId, req.params.docId as string, req.params.pageId as string, contentFormat);
      res.json(page);
    } catch (err) {
      sendUpstreamError(res, err, { notFound: 'Page not found', fallback: 'Failed to get page' });
    }
  });

  // Slack REST endpoints — require a slack-bot connection.
  // slack-user (xoxp) connections have access-rules enforcement that we can't
  // safely apply at the REST layer yet, so callers with only a slack-user
  // connection get a clear error from createServiceAuth's connection lookup.

  // GET /api/v1/slack/channels - List Slack channels and DMs
  app.get('/api/v1/slack/channels', requireSlackApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      if (!req.userSession?.slackBotToken) {
        res.status(403).json({ error: 'Slack-bot connection required for REST. Connect via the dashboard.' });
        return;
      }
      const { SlackClient } = await import('../slack/apiHelpers.js');
      const client = new SlackClient(req.userSession.slackBotToken);
      const cursor = qstr(req.query.cursor) || undefined;
      const types = qstr(req.query.types) || undefined;
      const result = await client.conversationsList(cursor, types);
      res.json({ channels: result.channels, nextCursor: result.response_metadata?.next_cursor || null });
    } catch (err: any) {
      res.status(mapSlackErrorToHttpStatus(err)).json({ error: err.message || 'Failed to list channels' });
    }
  });

  // GET /api/v1/slack/channels/:channelId/messages - Read recent messages
  app.get('/api/v1/slack/channels/:channelId/messages', requireSlackApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      if (!req.userSession?.slackBotToken) {
        res.status(403).json({ error: 'Slack-bot connection required for REST.' });
        return;
      }
      const { SlackClient } = await import('../slack/apiHelpers.js');
      const client = new SlackClient(req.userSession.slackBotToken);
      const limit = qint(req.query.limit, 50, { max: 200 });
      const range = {
        oldest: qstr(req.query.oldest) || undefined,
        latest: qstr(req.query.latest) || undefined,
        cursor: qstr(req.query.cursor) || undefined,
      };
      // ?format=text gives readChannelHistory's line format (which caps limit
      // at 100); the default stays Slack's raw message objects.
      if (negotiateFormat(req) === 'text') {
        const { handleReadChannelHistory } = await import('../slack/helpers.js');
        const text = await handleReadChannelHistory(client, req.userSession.slackBotToken, req.params.channelId as string, { limit, ...range });
        res.type('text/plain; charset=utf-8').send(text);
        return;
      }
      const result = await client.conversationsHistory(req.params.channelId as string, { limit, ...range });
      res.json({
        channelId: req.params.channelId,
        messages: result.messages,
        hasMore: !!result.has_more,
        nextCursor: result.response_metadata?.next_cursor || null,
      });
    } catch (err: any) {
      res.status(mapSlackErrorToHttpStatus(err)).json({ error: err.message || 'Failed to read history' });
    }
  });

  // GET /api/v1/slack/channels/:channelId/threads/:threadTs - Read thread replies
  app.get('/api/v1/slack/channels/:channelId/threads/:threadTs', requireSlackApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      if (!req.userSession?.slackBotToken) {
        res.status(403).json({ error: 'Slack-bot connection required for REST.' });
        return;
      }
      const { SlackClient } = await import('../slack/apiHelpers.js');
      const client = new SlackClient(req.userSession.slackBotToken);
      const limit = qint(req.query.limit, 50, { max: 200 });
      if (negotiateFormat(req) === 'text') {
        const { handleReadThreadReplies } = await import('../slack/helpers.js');
        const text = await handleReadThreadReplies(
          client, req.userSession.slackBotToken, req.params.channelId as string, req.params.threadTs as string,
          { limit, cursor: qstr(req.query.cursor) || undefined },
        );
        res.type('text/plain; charset=utf-8').send(text);
        return;
      }
      const result = await client.conversationsReplies(
        req.params.channelId as string,
        req.params.threadTs as string,
        { limit, cursor: qstr(req.query.cursor) || undefined },
      );
      res.json({
        channelId: req.params.channelId,
        threadTs: req.params.threadTs,
        messages: result.messages,
        hasMore: !!result.has_more,
        nextCursor: result.response_metadata?.next_cursor || null,
      });
    } catch (err: any) {
      res.status(mapSlackErrorToHttpStatus(err)).json({ error: err.message || 'Failed to read thread' });
    }
  });

  // Slack writes — postMessage, replyInThread, editMessage. A script posts a
  // Block Kit message built in a file without a model repeating it. Bodies are
  // the tools' own shared fields (`src/slack/helpers.ts`); the ids come from
  // the path, and a same-named body key is dropped. The ops carry the
  // SLACK_WRITES_ENABLED gate (503) and the content rules (400), and tag each
  // refusal with its status — see slackWriteErrorStatus. Not idempotent: a
  // repeated POST posts the message again. Short-lived bearer only
  // (requireMintedRestBearer): the permanent dashboard key cannot post or edit
  // as the bot — signed off on 2026-10-29 instead of exposing it to that key.
  type SlackOps = typeof import('../slack/helpers.js') & typeof import('../slack/workspaceTools.js');
  type SlackClientT = import('../slack/apiHelpers.js').SlackClient;
  interface SlackWriteRoute {
    path: string;
    status: 200 | 201;
    fallback: string;
    schema: (m: SlackOps) => { safeParse(v: unknown): { success: boolean; data?: any; error?: any } };
    run: (m: SlackOps, client: SlackClientT, args: any, p: Record<string, string>) => Promise<Record<string, unknown>>;
  }
  const SLACK_WRITE_ROUTES: SlackWriteRoute[] = [
    {
      path: '/api/v1/slack/channels/:channelId/messages',
      status: 201,
      fallback: 'Failed to post message',
      schema: (m) => m.postMessageRestSchema,
      run: async (m, c, a, p) => m.projectWriteOutcome(await m.performPostMessage(c, p.channelId, a.text, undefined, a), a),
    },
    {
      path: '/api/v1/slack/channels/:channelId/threads/:threadTs',
      status: 201,
      fallback: 'Failed to post reply',
      schema: (m) => m.replyInThreadRestSchema,
      run: async (m, c, a, p) => m.projectWriteOutcome(
        await m.performPostMessage(c, p.channelId, a.text, p.threadTs, a), { ...a, threadTs: p.threadTs },
      ),
    },
    {
      path: '/api/v1/slack/channels/:channelId/messages/:ts/edit',
      status: 200,
      fallback: 'Failed to edit message',
      schema: (m) => m.editMessageRestSchema,
      run: async (m, c, a, p) => m.projectWriteOutcome(await m.performEditMessage(c, p.channelId, p.ts, a.text, a)),
    },
    // Channels, reactions, scheduling, uploads, canvases and lists — the
    // non-destructive writes of src/slack/workspaceTools.ts, same gate and
    // bearer as posting. Canvas section delete and whole-canvas replace are
    // not offered on either surface.
    {
      // Opens the DM or returns the one already open, so 200, not 201. Posts
      // nothing; like the MCP tool it is not behind SLACK_WRITES_ENABLED.
      path: '/api/v1/slack/dms',
      status: 200,
      fallback: 'Failed to open DM',
      schema: (m) => m.openDmRestSchema,
      run: async (m, c, a) => m.performOpenDm(c, a),
    },
    {
      path: '/api/v1/slack/channels',
      status: 201,
      fallback: 'Failed to create channel',
      schema: (m) => m.createChannelRestSchema,
      run: async (m, c, a) => m.performCreateChannel(c, a),
    },
    {
      path: '/api/v1/slack/channels/:channelId/messages/:ts/reactions',
      status: 200,
      fallback: 'Failed to add reaction',
      schema: (m) => m.addReactionRestSchema,
      run: async (m, c, a, p) => m.performAddReaction(c, p.channelId, { emoji: a.emoji, timestamp: p.ts }),
    },
    {
      path: '/api/v1/slack/channels/:channelId/scheduled-messages',
      status: 201,
      fallback: 'Failed to schedule message',
      schema: (m) => m.scheduleMessageRestSchema,
      run: async (m, c, a, p) => m.performScheduleMessage(c, p.channelId, a),
    },
    {
      path: '/api/v1/slack/files',
      status: 201,
      fallback: 'Failed to upload file',
      schema: (m) => m.uploadFileRestSchema,
      run: async (m, c, a) => m.performUploadFile(c, a),
    },
    {
      path: '/api/v1/slack/canvases',
      status: 201,
      fallback: 'Failed to create canvas',
      schema: (m) => m.createCanvasRestSchema,
      run: async (m, c, a) => m.performCreateCanvas(c, a),
    },
    {
      path: '/api/v1/slack/canvases/:canvasId/edit',
      status: 200,
      fallback: 'Failed to edit canvas',
      schema: (m) => m.editCanvasRestSchema,
      run: async (m, c, a, p) => m.performEditCanvas(c, p.canvasId, a),
    },
    {
      path: '/api/v1/slack/lists',
      status: 201,
      fallback: 'Failed to create list',
      schema: (m) => m.createListRestSchema,
      run: async (m, c, a) => m.performCreateList(c, a),
    },
    {
      path: '/api/v1/slack/lists/:listId/update',
      status: 200,
      fallback: 'Failed to update list',
      schema: (m) => m.updateListRestSchema,
      run: async (m, c, a, p) => m.performUpdateList(c, p.listId, a),
    },
    {
      path: '/api/v1/slack/lists/:listId/items',
      status: 201,
      fallback: 'Failed to create list item',
      schema: (m) => m.createListItemRestSchema,
      run: async (m, c, a, p) => m.performCreateListItem(c, p.listId, a),
    },
    {
      path: '/api/v1/slack/lists/:listId/items/:itemId/update',
      status: 200,
      fallback: 'Failed to update list item',
      schema: (m) => m.updateListItemRestSchema,
      run: async (m, c, a, p) => m.performUpdateListItem(c, p.listId, p.itemId, a),
    },
  ];
  for (const route of SLACK_WRITE_ROUTES) {
    app.post(route.path, requireSlackApiKey, requireMintedRestBearer, async (req: ApiAuthenticatedRequest, res) => {
      try {
        if (!req.userSession?.slackBotToken) {
          res.status(403).json({ error: 'Slack-bot connection required for REST. Connect via the dashboard.' });
          return;
        }
        const ops: SlackOps = { ...(await import('../slack/helpers.js')), ...(await import('../slack/workspaceTools.js')) };
        const params = req.params as Record<string, string>;
        const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? Object.fromEntries(Object.entries(req.body).filter(([k]) => !(k in params)))
          : req.body;
        const parsed = route.schema(ops).safeParse(body);
        if (!parsed.success) {
          res.status(400).json({ error: 'Invalid request body', issues: parsed.error.flatten() });
          return;
        }
        const { SlackClient } = await import('../slack/apiHelpers.js');
        const client = new SlackClient(req.userSession.slackBotToken);
        res.status(route.status).json(await route.run(ops, client, parsed.data, params));
      } catch (err: any) {
        const status = slackWriteErrorStatus(err);
        if (status >= 500) console.error(`Slack REST write failed (${route.path}):`, err?.message || err);
        res.status(status).json({ error: err?.message || route.fallback });
      }
    });
  }

  // Slack reads added with workspaceTools: a profile, channel members, a
  // canvas, list records. Bot connection only, like the other GETs.
  const slackBotClient = async (req: ApiAuthenticatedRequest, res: Response) => {
    if (!req.userSession?.slackBotToken) {
      res.status(403).json({ error: 'Slack-bot connection required for REST.' });
      return null;
    }
    const { SlackClient } = await import('../slack/apiHelpers.js');
    return new SlackClient(req.userSession.slackBotToken);
  };
  const SLACK_READ_ROUTES: Array<{ path: string; fallback: string; run: (c: import('../slack/apiHelpers.js').SlackClient, req: ApiAuthenticatedRequest) => Promise<unknown> }> = [
    {
      path: '/api/v1/slack/users/:userId',
      fallback: 'Failed to get user profile',
      run: async (c, req) => (await import('../slack/workspaceTools.js')).performGetUserProfile(c, req.params.userId as string),
    },
    {
      path: '/api/v1/slack/channels/:channelId/members',
      fallback: 'Failed to list channel members',
      run: async (c, req) => {
        const page = await c.conversationsMembersPage(req.params.channelId as string, qstr(req.query.cursor) || undefined, qint(req.query.limit, 200, { max: 1000 }));
        return { members: page.members, nextCursor: page.response_metadata?.next_cursor || null };
      },
    },
    {
      path: '/api/v1/slack/canvases/:canvasId',
      fallback: 'Failed to read canvas',
      run: async (c, req) => {
        const contentType = qstr(req.query.contentType) === 'html' ? 'html' : 'markdown';
        return { canvasId: req.params.canvasId, contentType, content: (await c.canvasesGetContent(req.params.canvasId as string, contentType)).content };
      },
    },
    {
      path: '/api/v1/slack/lists/:listId/items',
      fallback: 'Failed to read list items',
      run: async (c, req) => {
        const r = await c.slackListsItemsList(req.params.listId as string, {
          cursor: qstr(req.query.cursor) || undefined,
          limit: qint(req.query.limit, 100, { max: 1000 }),
          includeList: qstr(req.query.includeList) !== 'false',
          archived: qstr(req.query.archived) === 'true',
        });
        return { list: r.list ?? null, items: r.items, nextCursor: r.response_metadata?.next_cursor || null };
      },
    },
    {
      path: '/api/v1/slack/lists/:listId/items/:itemId',
      fallback: 'Failed to read list item',
      run: async (c, req) => (await c.slackListsItemsInfo(req.params.listId as string, req.params.itemId as string)).record,
    },
  ];
  for (const route of SLACK_READ_ROUTES) {
    app.get(route.path, requireSlackApiKey, async (req: ApiAuthenticatedRequest, res) => {
      try {
        const client = await slackBotClient(req, res);
        if (!client) return;
        res.json(await route.run(client, req));
      } catch (err: any) {
        res.status(mapSlackErrorToHttpStatus(err)).json({ error: err.message || route.fallback });
      }
    });
  }

  // findCanvasSections and the file download. Kept out of the read loop above
  // because their refusals carry a numeric status (no criteria 400, a file not
  // shared in the channel 403, an external file 422) and an upstream 401 is a
  // 502 here, which is what slackWriteErrorStatus answers. The bot has no
  // access rules (src/slack/CLAUDE.md), so the share check is the only guard.

  // GET /api/v1/slack/canvases/:canvasId/sections - Section ids for editCanvas
  app.get('/api/v1/slack/canvases/:canvasId/sections', requireSlackApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const client = await slackBotClient(req, res);
      if (!client) return;
      const ws = await import('../slack/workspaceTools.js');
      const parsed = ws.findCanvasSectionsQuerySchema.safeParse({
        containsText: qstr(req.query.containsText) || undefined,
        sectionTypes: qarr(req.query.sectionTypes),
      });
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid query parameters', issues: parsed.error.flatten() });
        return;
      }
      res.json(await ws.performFindCanvasSections(client, req.params.canvasId as string, parsed.data));
    } catch (err: any) {
      res.status(slackWriteErrorStatus(err)).json({ error: err?.message || 'Failed to find canvas sections' });
    }
  });

  // GET /api/v1/slack/files/:fileId/download?channelId= - The file's bytes
  // Not the tool's url/inline formats: those put a file into a model's context
  // (one by re-hosting it publicly). A curl wants the bytes, so this streams
  // them for any type, after the same share check the tool runs.
  app.get('/api/v1/slack/files/:fileId/download', requireSlackApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const channelId = qstr(req.query.channelId);
      if (!channelId) {
        res.status(400).json({ error: 'channelId query parameter is required: the channel or DM the file was shared in.' });
        return;
      }
      const client = await slackBotClient(req, res);
      if (!client) return;
      const { performDownloadFileBytes } = await import('../slack/helpers.js');
      const { contentDisposition } = await import('../clickup/attachments.js');
      const { file, buffer, contentType } = await performDownloadFileBytes(client, {
        fileId: req.params.fileId as string,
        channelId,
      });
      res.setHeader('Content-Type', contentType);
      // ASCII fallback plus filename* (RFC 6266): setHeader throws on any
      // character above U+00FF, so a raw `звіт.pdf` or emoji name would 500
      // after the whole download.
      res.setHeader('Content-Disposition', contentDisposition(file.name || file.title || file.id || 'download'));
      res.setHeader('Content-Length', String(buffer.length));
      res.send(buffer);
    } catch (err: any) {
      res.status(slackWriteErrorStatus(err)).json({ error: err?.message || 'Failed to download file' });
    }
  });

  // GET /api/v1/slack/users - List workspace users
  app.get('/api/v1/slack/users', requireSlackApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      if (!req.userSession?.slackBotToken) {
        res.status(403).json({ error: 'Slack-bot connection required for REST.' });
        return;
      }
      const { SlackClient } = await import('../slack/apiHelpers.js');
      const client = new SlackClient(req.userSession.slackBotToken);
      const limit = qint(req.query.limit, 200, { max: 1000 });
      const result = await client.usersList(qstr(req.query.cursor) || undefined, limit);
      res.json({ members: result.members, nextCursor: result.response_metadata?.next_cursor || null });
    } catch (err: any) {
      res.status(mapSlackErrorToHttpStatus(err)).json({ error: err.message || 'Failed to list users' });
    }
  });


  // === PeopleForce ===
  // Every PeopleForce route resolves its token through this guard first.
  // createServiceAuth falls back to a plain Google session when the user has no
  // PeopleForce connection, so auth can pass with no provider token at all —
  // without the check we would build a client with an undefined bearer and
  // surface a confusing upstream 401 instead of "connect PeopleForce".
  // peopleForceBaseUrl is deliberately NOT required: it is optional, and
  // PeopleForceClient falls back to the default tenant base when it is absent.
  function peopleForceToken(req: ApiAuthenticatedRequest, res: Response): string | null {
    const token = req.userSession?.peopleForceAccessToken;
    if (!token) {
      res.status(403).json({ error: 'PeopleForce connection required for REST. Connect via the dashboard.' });
      return null;
    }
    return token;
  }

  // Access rules (src/peopleforce/accessRules.ts): every route below runs its
  // upstream call through pf.run(<the catalog's mcpToolName>, ...), the same
  // policy the MCP tool runs under, on a client whose responses are already
  // stripped of the keys the hide rules remove. A rule refusal answers 403
  // with the rule's own message (pfFail), never the generic upstream text.
  async function pfRest(req: ApiAuthenticatedRequest, res: Response) {
    if (!peopleForceToken(req, res)) return null;
    const { peopleForceRulesContext } = await import('../peopleforce/rulesOps.js');
    return peopleForceRulesContext(req.userSession!);
  }
  async function pfFail(res: Response, err: unknown, opts: { notFound: string; fallback: string }): Promise<void> {
    const { sendAccessDenied } = await import('../accessRules/core.js');
    if (sendAccessDenied(res, err)) return;
    sendUpstreamError(res, err, opts);
  }

  // Bulk HRIS reads: the employee directory is ~260 records at 50/page, so a
  // full headcount pull through the LLM context is exactly what this plane
  // avoids. All four support ?format=text to get the same markdown the MCP
  // tools render (see respondNegotiated) so the two surfaces can't drift.

  // GET /api/v1/peopleforce/employees - List employees
  // NOTE: omitting ?status returns ACTIVE employees only, not everyone —
  // PeopleForce has no "all". A full headcount is status=active + status=inactive.
  app.get('/api/v1/peopleforce/employees', requirePeopleForceApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { formatEmployeeList, EMPLOYEE_STATUS_VALUES } = await import('../peopleforce/apiHelpers.js');
      const status = qstr(req.query.status) || undefined;
      // Validate against the allowlist rather than passing through: PeopleForce
      // silently ignores an unknown status and returns the byte-identical
      // default directory, so a typo would fail open with plausible wrong data.
      if (status && !(EMPLOYEE_STATUS_VALUES as readonly string[]).includes(status)) {
        res.status(400).json({ error: `status must be one of: ${EMPLOYEE_STATUS_VALUES.join(', ')}` });
        return;
      }
      const pf = await pfRest(req, res);
      if (!pf) return;
      const client = pf.client;
      const { value: result, hidden } = await pf.run('listEmployees', {}, () => client.listEmployees({
        page: qint(req.query.page, 1, { min: 1 }),
        status: status as any,
      }));
      respondNegotiated(req, res, pf.json(result, hidden), () => pf.text(formatEmployeeList(result.data ?? [], result.metadata?.pagination), hidden));
    } catch (err: any) {
      console.error('Error listing PeopleForce employees:', err);
      await pfFail(res, err, { notFound: 'Employees not found', fallback: 'Failed to list employees' });
    }
  });

  // GET /api/v1/peopleforce/employees/:employeeId - Get a single employee
  app.get('/api/v1/peopleforce/employees/:employeeId', requirePeopleForceApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { formatEmployee } = await import('../peopleforce/apiHelpers.js');
      const pf = await pfRest(req, res);
      if (!pf) return;
      const client = pf.client;
      const { value: result, hidden } = await pf.run('getEmployee', { employeeId: req.params.employeeId }, () => client.getEmployee(req.params.employeeId as string));
      if (!result?.data) {
        res.status(404).json({ error: 'Employee not found' });
        return;
      }
      respondNegotiated(req, res, pf.json(result, hidden), () => pf.text(formatEmployee(result.data), hidden));
    } catch (err: any) {
      console.error('Error fetching PeopleForce employee:', err);
      await pfFail(res, err, { notFound: 'Employee not found', fallback: 'Failed to fetch employee' });
    }
  });

  // GET /api/v1/peopleforce/departments - List departments
  app.get('/api/v1/peopleforce/departments', requirePeopleForceApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { formatDepartmentList } = await import('../peopleforce/apiHelpers.js');
      const pf = await pfRest(req, res);
      if (!pf) return;
      const client = pf.client;
      const { value: result, hidden } = await pf.run('listDepartments', {}, () => client.listDepartments({ page: qint(req.query.page, 1, { min: 1 }) }));
      respondNegotiated(req, res, pf.json(result, hidden), () => pf.text(formatDepartmentList(result.data ?? [], result.metadata?.pagination), hidden));
    } catch (err: any) {
      console.error('Error listing PeopleForce departments:', err);
      await pfFail(res, err, { notFound: 'Departments not found', fallback: 'Failed to list departments' });
    }
  });

  // GET /api/v1/peopleforce/leave-requests - List leave requests
  // ?state filters by lifecycle state. PeopleForce has no server-side filter by
  // employee or date range — page through and filter with jq.
  app.get('/api/v1/peopleforce/leave-requests', requirePeopleForceApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { formatLeaveRequestList } = await import('../peopleforce/apiHelpers.js');
      const pf = await pfRest(req, res);
      if (!pf) return;
      const client = pf.client;
      const { value: result, hidden } = await pf.run('listLeaveRequests', {}, () => client.listLeaveRequests({
        page: qint(req.query.page, 1, { min: 1 }),
        state: qstr(req.query.state) || undefined,
      }));
      respondNegotiated(req, res, pf.json(result, hidden), () => pf.text(formatLeaveRequestList(result.data ?? [], result.metadata?.pagination), hidden));
    } catch (err: any) {
      console.error('Error listing PeopleForce leave requests:', err);
      await pfFail(res, err, { notFound: 'Leave requests not found', fallback: 'Failed to list leave requests' });
    }
  });

  // GET /api/v1/peopleforce/leave-requests/:leaveRequestId - Get one leave request
  app.get('/api/v1/peopleforce/leave-requests/:leaveRequestId', requirePeopleForceApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { formatLeaveRequestList } = await import('../peopleforce/apiHelpers.js');
      const pf = await pfRest(req, res);
      if (!pf) return;
      const client = pf.client;
      const { value: result, hidden } = await pf.run('getLeaveRequest', {}, () => client.getLeaveRequest(req.params.leaveRequestId as string));
      if (!result?.data) {
        res.status(404).json({ error: 'Leave request not found' });
        return;
      }
      respondNegotiated(req, res, pf.json(result, hidden), () => pf.text(formatLeaveRequestList([result.data]), hidden));
    } catch (err: any) {
      console.error('Error fetching PeopleForce leave request:', err);
      await pfFail(res, err, { notFound: 'Leave request not found', fallback: 'Failed to fetch leave request' });
    }
  });

  // --- Reference / lookup lists ---
  // Every one of these is the same shape: one `page` param, one client call,
  // one formatter. They're registered from a table rather than fifteen
  // copy-pasted handlers so a change to the error/negotiation contract lands
  // in one place — the same reason the MCP side has addPaginatedListTool.
  const PF_LOOKUP_ROUTES: ReadonlyArray<{
    path: string;
    /** The catalog's mcpToolName: the access-rule policy this route runs under. */
    tool: string;
    fetch: (client: any, page: number) => Promise<any>;
    format: (helpers: any, result: any) => string;
    notFound: string;
    fallback: string;
  }> = [
    {
      path: '/api/v1/peopleforce/holidays',
      tool: 'listHolidays',
      fetch: (c, page) => c.listHolidays({ page }),
      format: (h, r) => h.formatHolidayList(r.data ?? [], r.metadata?.pagination),
      notFound: 'Holidays not found',
      fallback: 'Failed to list holidays',
    },
    {
      path: '/api/v1/peopleforce/holiday-policies',
      tool: 'listHolidayPolicies',
      fetch: (c, page) => c.listHolidayPolicies({ page }),
      format: (h, r) => h.formatHolidayPolicyList(r.data ?? [], r.metadata?.pagination),
      notFound: 'Holiday policies not found',
      fallback: 'Failed to list holiday policies',
    },
    {
      path: '/api/v1/peopleforce/leave-types',
      tool: 'listLeaveTypes',
      fetch: (c, page) => c.listLeaveTypes({ page }),
      format: (h, r) => h.formatLeaveTypeList(r.data ?? [], r.metadata?.pagination),
      notFound: 'Leave types not found',
      fallback: 'Failed to list leave types',
    },
    {
      path: '/api/v1/peopleforce/positions',
      tool: 'listPositions',
      fetch: (c, page) => c.listPositions({ page }),
      format: (h, r) => h.formatNamedList('Positions', r.data ?? [], r.metadata?.pagination),
      notFound: 'Positions not found',
      fallback: 'Failed to list positions',
    },
    {
      path: '/api/v1/peopleforce/divisions',
      tool: 'listDivisions',
      fetch: (c, page) => c.listDivisions({ page }),
      format: (h, r) => h.formatNamedList('Divisions', r.data ?? [], r.metadata?.pagination),
      notFound: 'Divisions not found',
      fallback: 'Failed to list divisions',
    },
    {
      path: '/api/v1/peopleforce/locations',
      tool: 'listLocations',
      fetch: (c, page) => c.listLocations({ page }),
      format: (h, r) => h.formatLocationList(r.data ?? [], r.metadata?.pagination),
      notFound: 'Locations not found',
      fallback: 'Failed to list locations',
    },
    {
      path: '/api/v1/peopleforce/employment-types',
      tool: 'listEmploymentTypes',
      fetch: (c, page) => c.listEmploymentTypes({ page }),
      format: (h, r) => h.formatNamedList('Employment Types', r.data ?? [], r.metadata?.pagination),
      notFound: 'Employment types not found',
      fallback: 'Failed to list employment types',
    },
    {
      path: '/api/v1/peopleforce/job-levels',
      tool: 'listJobLevels',
      fetch: (c, page) => c.listJobLevels({ page }),
      format: (h, r) => h.formatNamedList('Job Levels', r.data ?? [], r.metadata?.pagination),
      notFound: 'Job levels not found',
      fallback: 'Failed to list job levels',
    },
    {
      path: '/api/v1/peopleforce/skills',
      tool: 'listSkills',
      fetch: (c, page) => c.listSkills({ page }),
      format: (h, r) => h.formatNamedList('Skills', r.data ?? [], r.metadata?.pagination),
      notFound: 'Skills not found',
      fallback: 'Failed to list skills',
    },
    {
      path: '/api/v1/peopleforce/competencies',
      tool: 'listCompetencies',
      fetch: (c, page) => c.listCompetencies({ page }),
      format: (h, r) => h.formatNamedList('Competencies', r.data ?? [], r.metadata?.pagination),
      notFound: 'Competencies not found',
      fallback: 'Failed to list competencies',
    },
    {
      path: '/api/v1/peopleforce/tasks',
      tool: 'listTasks',
      fetch: (c, page) => c.listTasks({ page }),
      format: (h, r) => h.formatTaskList(r.data ?? [], r.metadata?.pagination),
      notFound: 'Tasks not found',
      fallback: 'Failed to list tasks',
    },
    {
      path: '/api/v1/peopleforce/objectives',
      tool: 'listObjectives',
      fetch: (c, page) => c.listObjectives({ page }),
      format: (h, r) => h.formatObjectiveList(r.data ?? [], r.metadata?.pagination),
      notFound: 'Objectives not found',
      fallback: 'Failed to list objectives',
    },
    {
      path: '/api/v1/peopleforce/kpis',
      tool: 'listKeyPerformanceIndicators',
      fetch: (c, page) => c.listKeyPerformanceIndicators({ page }),
      format: (h, r) => h.formatKpiList(r.data ?? [], r.metadata?.pagination),
      notFound: 'KPIs not found',
      fallback: 'Failed to list KPIs',
    },
    {
      path: '/api/v1/peopleforce/employee-tables',
      tool: 'listEmployeeTables',
      fetch: (c, page) => c.listEmployeeTables({ page }),
      format: (h, r) => h.formatEmployeeTableList(r.data ?? [], r.metadata?.pagination),
      notFound: 'Employee tables not found',
      fallback: 'Failed to list employee tables',
    },
    {
      path: '/api/v1/peopleforce/knowledge-base/categories',
      tool: 'listKnowledgeBaseCategories',
      fetch: (c, page) => c.listKnowledgeBaseCategories({ page }),
      format: (h, r) => h.formatKnowledgeCategoryList(r.data ?? [], r.metadata?.pagination),
      notFound: 'Knowledge base categories not found',
      fallback: 'Failed to list knowledge base categories',
    },
    {
      path: '/api/v1/peopleforce/recruitment/pipelines',
      tool: 'listRecruitmentPipelines',
      fetch: (c, page) => c.listRecruitmentPipelines({ page }),
      format: (h, r) => h.formatPipelineList(r.data ?? [], r.metadata?.pagination),
      notFound: 'Recruitment pipelines not found',
      fallback: 'Failed to list recruitment pipelines',
    },
    {
      path: '/api/v1/peopleforce/recruitment/candidate-movements',
      tool: 'listCandidateMovements',
      fetch: (c, page) => c.listCandidateMovements({ page }),
      format: (h, r) => h.formatMovementList(r.data ?? [], r.metadata?.pagination),
      notFound: 'Candidate movements not found',
      fallback: 'Failed to list candidate movements',
    },
    {
      path: '/api/v1/peopleforce/recruitment/disqualify-reasons',
      tool: 'listDisqualifyReasons',
      fetch: (c, page) => c.listDisqualifyReasons({ page }),
      format: (h, r) => h.formatNamedList('Disqualify Reasons', r.data ?? [], r.metadata?.pagination),
      notFound: 'Disqualify reasons not found',
      fallback: 'Failed to list disqualify reasons',
    },
    {
      path: '/api/v1/peopleforce/recruitment/sources',
      tool: 'listRecruitmentSources',
      fetch: (c, page) => c.listRecruitmentSources({ page }),
      format: (h, r) => h.formatNamedList('Recruitment Sources', r.data ?? [], r.metadata?.pagination),
      notFound: 'Recruitment sources not found',
      fallback: 'Failed to list recruitment sources',
    },
  ];

  for (const route of PF_LOOKUP_ROUTES) {
    app.get(route.path, requirePeopleForceApiKey, async (req: ApiAuthenticatedRequest, res) => {
      try {
        const helpers = await import('../peopleforce/apiHelpers.js');
        const pf = await pfRest(req, res);
        if (!pf) return;
        const client = pf.client;
        const { value: result, hidden } = await pf.run(route.tool, {}, () => route.fetch(client, qint(req.query.page, 1, { min: 1 })));
        respondNegotiated(req, res, pf.json(result, hidden), () => pf.text(route.format(helpers, result), hidden));
      } catch (err: any) {
        console.error(`Error on PeopleForce ${route.path}:`, err);
        await pfFail(res, err, { notFound: route.notFound, fallback: route.fallback });
      }
    });
  }

  // --- Employee-nested reads ---
  // These endpoints don't paginate upstream — they always return the full list.
  const PF_EMPLOYEE_ROUTES: ReadonlyArray<{
    path: string;
    /** The catalog's mcpToolName: the access-rule policy this route runs under. */
    tool: string;
    fetch: (client: any, employeeId: string) => Promise<any>;
    format: (helpers: any, result: any) => string;
    notFound: string;
    fallback: string;
  }> = [
    {
      path: '/api/v1/peopleforce/employees/:employeeId/leave-balances',
      tool: 'listEmployeeLeaveBalances',
      fetch: (c, id) => c.listEmployeeLeaveBalances(id),
      format: (h, r) => h.formatLeaveBalances(r.data ?? []),
      notFound: 'Leave balances not found',
      fallback: 'Failed to list leave balances',
    },
    {
      path: '/api/v1/peopleforce/employees/:employeeId/skills',
      tool: 'listEmployeeSkills',
      fetch: (c, id) => c.listEmployeeSkills(id),
      format: (h, r) => h.formatEmployeeSkills(r.data ?? []),
      notFound: 'Employee skills not found',
      fallback: 'Failed to list employee skills',
    },
    {
      path: '/api/v1/peopleforce/employees/:employeeId/documents',
      tool: 'listEmployeeDocuments',
      fetch: (c, id) => c.listEmployeeDocuments(id),
      format: (h, r) => h.formatUnknownItemList('Employee Documents', r.data ?? []),
      notFound: 'Employee documents not found',
      fallback: 'Failed to list employee documents',
    },
    {
      path: '/api/v1/peopleforce/employees/:employeeId/notes',
      tool: 'listEmployeeNotes',
      fetch: (c, id) => c.listEmployeeNotes(id),
      format: (h, r) => h.formatUnknownItemList('Employee Notes', r.data ?? []),
      notFound: 'Employee notes not found',
      fallback: 'Failed to list employee notes',
    },
    {
      path: '/api/v1/peopleforce/employees/:employeeId/emergency-contacts',
      tool: 'listEmployeeEmergencyContacts',
      fetch: (c, id) => c.listEmployeeEmergencyContacts(id),
      format: (h, r) => h.formatUnknownItemList('Emergency Contacts', r.data ?? []),
      notFound: 'Emergency contacts not found',
      fallback: 'Failed to list emergency contacts',
    },
  ];

  for (const route of PF_EMPLOYEE_ROUTES) {
    app.get(route.path, requirePeopleForceApiKey, async (req: ApiAuthenticatedRequest, res) => {
      try {
        const helpers = await import('../peopleforce/apiHelpers.js');
        const pf = await pfRest(req, res);
        if (!pf) return;
        const client = pf.client;
        const { value: result, hidden } = await pf.run(route.tool, { employeeId: req.params.employeeId }, () => route.fetch(client, req.params.employeeId as string));
        respondNegotiated(req, res, pf.json(result, hidden), () => pf.text(route.format(helpers, result), hidden));
      } catch (err: any) {
        console.error(`Error on PeopleForce ${route.path}:`, err);
        await pfFail(res, err, { notFound: route.notFound, fallback: route.fallback });
      }
    });
  }

  // GET /api/v1/peopleforce/employees/:employeeId/salaries - compensation, operator-gated.
  // The caller must be in PEOPLEFORCE_COMPENSATION_EMAILS or ADMIN_EMAILS
  // (src/auth/compensationAccess.ts) BEFORE any upstream call is made.
  app.get('/api/v1/peopleforce/employees/:employeeId/salaries', requirePeopleForceApiKey, async (req: ApiAuthenticatedRequest, res) => {
    if (!mayViewCompensation(req.user?.email)) {
      res.status(403).json({ error: COMPENSATION_RESTRICTED_MESSAGE, code: 'compensation_restricted' });
      return;
    }
    try {
      const helpers = await import('../peopleforce/apiHelpers.js');
      const pf = await pfRest(req, res);
      if (!pf) return;
      const client = pf.client;
      const { value: result } = await pf.run('listEmployeeSalaries', { employeeId: req.params.employeeId }, () => client.listEmployeeSalaries(req.params.employeeId as string));
      respondNegotiated(req, res, { ...result, data: helpers.markCurrentSalaries(result.data ?? []) }, () => helpers.formatSalaries(result.data ?? []));
    } catch (err: any) {
      console.error('Error listing PeopleForce employee salaries:', err);
      // A rule refusal also carries status 403; it must not read as the key's restriction.
      const { sendAccessDenied } = await import('../accessRules/core.js');
      if (sendAccessDenied(res, err)) return;
      if (err?.status === 403) {
        res.status(403).json({
          error: 'This PeopleForce API key may not view compensation data (403). An admin can allow it in PeopleForce Settings → API keys → the key restrictions (People → Compensation).',
          code: 'compensation_forbidden_by_key',
        });
        return;
      }
      await pfFail(res, err, { notFound: 'Employee not found', fallback: 'Failed to list salaries' });
    }
  });

  // GET /api/v1/peopleforce/employees/:employeeId/holidays?page= - Holidays that apply to one employee
  app.get('/api/v1/peopleforce/employees/:employeeId/holidays', requirePeopleForceApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const helpers = await import('../peopleforce/apiHelpers.js');
      const pf = await pfRest(req, res);
      if (!pf) return;
      const client = pf.client;
      const { value: result, hidden } = await pf.run('listEmployeeHolidays', { employeeId: req.params.employeeId }, () => client.listEmployeeHolidays(req.params.employeeId as string, { page: qint(req.query.page, 1, { min: 1 }) }));
      respondNegotiated(req, res, pf.json(result, hidden), () => pf.text(helpers.formatHolidayList(result.data ?? [], result.metadata?.pagination), hidden));
    } catch (err: any) {
      console.error('Error listing PeopleForce employee holidays:', err);
      await pfFail(res, err, { notFound: 'Employee not found', fallback: 'Failed to list employee holidays' });
    }
  });

  // GET /api/v1/peopleforce/employees/:employeeId/absences?from=&to= - Leave plus public holidays in a date range
  app.get('/api/v1/peopleforce/employees/:employeeId/absences', requirePeopleForceApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const from = qstr(req.query.from);
      const to = qstr(req.query.to);
      const { isoDate } = await import('../util/isoDate.js');
      const isDate = (v: string) => isoDate.safeParse(v).success;
      if (!isDate(from) || !isDate(to) || from > to) {
        res.status(400).json({ error: 'from and to are required as YYYY-MM-DD, with from not after to' });
        return;
      }
      const helpers = await import('../peopleforce/apiHelpers.js');
      const pf = await pfRest(req, res);
      if (!pf) return;
      const client = pf.client;
      const { value: result, hidden } = await pf.run('getEmployeeAbsences', { employeeId: req.params.employeeId }, () => helpers.collectEmployeeAbsences(client, {
        employeeId: req.params.employeeId as string, from, to, includePending: qflag(req.query.includePending),
      }));
      respondNegotiated(req, res, pf.json(result, hidden), () => pf.text(helpers.formatEmployeeAbsences(result), hidden));
    } catch (err: any) {
      console.error('Error reading PeopleForce absences:', err);
      await pfFail(res, err, { notFound: 'Employee not found', fallback: 'Failed to read absences' });
    }
  });

  // GET /api/v1/peopleforce/employees/:employeeId/tables/:tableInternalName
  // tableInternalName is a system slug from /employee-tables, not the display
  // name. The row payload is wrapped in { data: {...} } and unwrapped by the
  // client — without that every table would read as empty.
  app.get('/api/v1/peopleforce/employees/:employeeId/tables/:tableInternalName', requirePeopleForceApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { formatEmployeeTable } = await import('../peopleforce/apiHelpers.js');
      const { redactEmployeeTable } = await import('../peopleforce/rulesOps.js');
      const pf = await pfRest(req, res);
      if (!pf) return;
      const client = pf.client;
      const tableName = req.params.tableInternalName as string;
      const { value: result } = await pf.run('getEmployeeTable', { employeeId: req.params.employeeId }, async () => {
        const table = await client.getEmployeeTable(req.params.employeeId as string, tableName);
        // Cell keys are slugs; the hide rules act on the column display names.
        return table && typeof table === 'object' ? redactEmployeeTable(client, pf.guard, tableName, table) : table;
      });
      if (!result || typeof result !== 'object') {
        res.status(404).json({ error: 'Employee table not found' });
        return;
      }
      respondNegotiated(req, res, result, () => formatEmployeeTable(result));
    } catch (err: any) {
      console.error('Error fetching PeopleForce employee table:', err);
      await pfFail(res, err, { notFound: 'Employee table not found', fallback: 'Failed to fetch employee table' });
    }
  });

  // --- Knowledge base ---
  // GET /api/v1/peopleforce/knowledge-base/articles?categoryId=... - List articles
  // Registered before the :articleId route below purely for readability; the two
  // differ in path depth so ordering is not load-bearing here.
  app.get('/api/v1/peopleforce/knowledge-base/articles', requirePeopleForceApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { formatKnowledgeArticleList } = await import('../peopleforce/apiHelpers.js');
      // Upstream only exposes articles nested under a category — there is no
      // workspace-wide article list to fall back to.
      const categoryId = qstr(req.query.categoryId);
      if (!categoryId) {
        res.status(400).json({ error: 'categoryId query parameter is required' });
        return;
      }
      const pf = await pfRest(req, res);
      if (!pf) return;
      const client = pf.client;
      const { value: result, hidden } = await pf.run('listKnowledgeBaseArticles', {}, () => client.listKnowledgeBaseArticles({ categoryId, page: qint(req.query.page, 1, { min: 1 }) }));
      respondNegotiated(req, res, pf.json(result, hidden), () => pf.text(formatKnowledgeArticleList(result.data ?? [], result.metadata?.pagination), hidden));
    } catch (err: any) {
      console.error('Error listing PeopleForce knowledge base articles:', err);
      await pfFail(res, err, { notFound: 'Knowledge base category not found', fallback: 'Failed to list knowledge base articles' });
    }
  });

  // GET /api/v1/peopleforce/knowledge-base/articles/:articleId - Get one article
  app.get('/api/v1/peopleforce/knowledge-base/articles/:articleId', requirePeopleForceApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { formatKnowledgeArticle } = await import('../peopleforce/apiHelpers.js');
      const pf = await pfRest(req, res);
      if (!pf) return;
      const client = pf.client;
      const { value: result, hidden } = await pf.run('getKnowledgeBaseArticle', {}, () => client.getKnowledgeBaseArticle(req.params.articleId as string));
      if (!result?.data) {
        res.status(404).json({ error: 'Knowledge base article not found' });
        return;
      }
      respondNegotiated(req, res, pf.json(result, hidden), () => pf.text(formatKnowledgeArticle(result.data), hidden));
    } catch (err: any) {
      console.error('Error fetching PeopleForce knowledge base article:', err);
      await pfFail(res, err, { notFound: 'Knowledge base article not found', fallback: 'Failed to fetch knowledge base article' });
    }
  });

  // --- Recruitment: vacancies ---
  // GET /api/v1/peopleforce/recruitment/vacancies - List vacancies
  // ?status and ?tagIds are repeatable (?status=a&status=b) or comma-separated.
  app.get('/api/v1/peopleforce/recruitment/vacancies', requirePeopleForceApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { formatVacancyList } = await import('../peopleforce/apiHelpers.js');
      const pf = await pfRest(req, res);
      if (!pf) return;
      const client = pf.client;
      const { value: result, hidden } = await pf.run('listVacancies', {}, () => client.listVacancies({
        page: qint(req.query.page, 1, { min: 1 }),
        status: qarr(req.query.status),
        tagIds: qarr(req.query.tagIds),
      }));
      respondNegotiated(req, res, pf.json(result, hidden), () => pf.text(formatVacancyList(result.data ?? [], result.metadata?.pagination), hidden));
    } catch (err: any) {
      console.error('Error listing PeopleForce vacancies:', err);
      await pfFail(res, err, { notFound: 'Vacancies not found', fallback: 'Failed to list vacancies' });
    }
  });

  // GET /api/v1/peopleforce/recruitment/vacancies/:vacancyId - Get one vacancy
  app.get('/api/v1/peopleforce/recruitment/vacancies/:vacancyId', requirePeopleForceApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { formatVacancy } = await import('../peopleforce/apiHelpers.js');
      const pf = await pfRest(req, res);
      if (!pf) return;
      const client = pf.client;
      const { value: result, hidden } = await pf.run('getVacancy', {}, () => client.getVacancy(req.params.vacancyId as string));
      if (!result?.data) {
        res.status(404).json({ error: 'Vacancy not found' });
        return;
      }
      respondNegotiated(req, res, pf.json(result, hidden), () => pf.text(formatVacancy(result.data), hidden));
    } catch (err: any) {
      console.error('Error fetching PeopleForce vacancy:', err);
      await pfFail(res, err, { notFound: 'Vacancy not found', fallback: 'Failed to fetch vacancy' });
    }
  });

  // GET /api/v1/peopleforce/recruitment/vacancies/:vacancyId/applications - Pipeline excerpt
  app.get('/api/v1/peopleforce/recruitment/vacancies/:vacancyId/applications', requirePeopleForceApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { formatApplicationList } = await import('../peopleforce/apiHelpers.js');
      const pf = await pfRest(req, res);
      if (!pf) return;
      const client = pf.client;
      const { value: result, hidden } = await pf.run('listVacancyApplications', {}, () => client.listVacancyApplications({
        vacancyId: req.params.vacancyId as string,
        page: qint(req.query.page, 1, { min: 1 }),
      }));
      respondNegotiated(req, res, pf.json(result, hidden), () => pf.text(formatApplicationList(result.data ?? [], result.metadata?.pagination), hidden));
    } catch (err: any) {
      console.error('Error listing PeopleForce vacancy applications:', err);
      await pfFail(res, err, { notFound: 'Vacancy not found', fallback: 'Failed to list vacancy applications' });
    }
  });

  // GET /api/v1/peopleforce/recruitment/vacancies/:vacancyId/applications/:applicationId
  app.get('/api/v1/peopleforce/recruitment/vacancies/:vacancyId/applications/:applicationId', requirePeopleForceApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { formatApplicationList } = await import('../peopleforce/apiHelpers.js');
      const pf = await pfRest(req, res);
      if (!pf) return;
      const client = pf.client;
      const { value: result, hidden } = await pf.run('getVacancyApplication', {}, () => client.getVacancyApplication({
        vacancyId: req.params.vacancyId as string,
        applicationId: req.params.applicationId as string,
      }));
      if (!result?.data) {
        res.status(404).json({ error: 'Vacancy application not found' });
        return;
      }
      respondNegotiated(req, res, pf.json(result, hidden), () => pf.text(formatApplicationList([result.data]), hidden));
    } catch (err: any) {
      console.error('Error fetching PeopleForce vacancy application:', err);
      await pfFail(res, err, { notFound: 'Vacancy application not found', fallback: 'Failed to fetch vacancy application' });
    }
  });

  // GET /api/v1/peopleforce/recruitment/published-vacancies/:vacancyId - Careers-site JD
  // Some tenants gate the Careers API behind a separate career-site token; on a
  // not-authorized error, fall back to getVacancy's internal description.
  app.get('/api/v1/peopleforce/recruitment/published-vacancies/:vacancyId', requirePeopleForceApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { formatPublishedVacancy } = await import('../peopleforce/apiHelpers.js');
      const pf = await pfRest(req, res);
      if (!pf) return;
      const client = pf.client;
      const { value: result, hidden } = await pf.run('getPublishedJobDescription', {}, () => client.getPublishedVacancy(req.params.vacancyId as string));
      respondNegotiated(req, res, pf.json(result, hidden), () => pf.text(formatPublishedVacancy(result), hidden));
    } catch (err: any) {
      console.error('Error fetching PeopleForce published job description:', err);
      await pfFail(res, err, { notFound: 'Published vacancy not found', fallback: 'Failed to fetch published job description' });
    }
  });

  // --- Recruitment: candidates ---
  // GET /api/v1/peopleforce/recruitment/candidates - List candidates
  // ?vacancyIds and ?skills are repeatable or comma-separated.
  app.get('/api/v1/peopleforce/recruitment/candidates', requirePeopleForceApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { formatCandidateList } = await import('../peopleforce/apiHelpers.js');
      const pf = await pfRest(req, res);
      if (!pf) return;
      const client = pf.client;
      const { value: result, hidden } = await pf.run('listCandidates', {}, () => client.listCandidates({
        page: qint(req.query.page, 1, { min: 1 }),
        vacancyIds: qarr(req.query.vacancyIds),
        pipelineStageId: qstr(req.query.pipelineStageId) || undefined,
        skills: qarr(req.query.skills),
        email: qstr(req.query.email) || undefined,
        createdAtGte: qstr(req.query.createdAtGte) || undefined,
        createdAtLte: qstr(req.query.createdAtLte) || undefined,
        updatedAtGte: qstr(req.query.updatedAtGte) || undefined,
        updatedAtLte: qstr(req.query.updatedAtLte) || undefined,
      }));
      respondNegotiated(req, res, pf.json(result, hidden), () => pf.text(formatCandidateList(result.data ?? [], result.metadata?.pagination), hidden));
    } catch (err: any) {
      console.error('Error listing PeopleForce candidates:', err);
      await pfFail(res, err, { notFound: 'Candidates not found', fallback: 'Failed to list candidates' });
    }
  });

  // GET /api/v1/peopleforce/recruitment/candidates/:candidateId - Get one candidate
  app.get('/api/v1/peopleforce/recruitment/candidates/:candidateId', requirePeopleForceApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { formatCandidate } = await import('../peopleforce/apiHelpers.js');
      const pf = await pfRest(req, res);
      if (!pf) return;
      const client = pf.client;
      const { value: result, hidden } = await pf.run('getCandidate', {}, () => client.getCandidate(req.params.candidateId as string));
      if (!result?.data) {
        res.status(404).json({ error: 'Candidate not found' });
        return;
      }
      respondNegotiated(req, res, pf.json(result, hidden), () => pf.text(formatCandidate(result.data), hidden));
    } catch (err: any) {
      console.error('Error fetching PeopleForce candidate:', err);
      await pfFail(res, err, { notFound: 'Candidate not found', fallback: 'Failed to fetch candidate' });
    }
  });

  // GET /api/v1/peopleforce/recruitment/candidates/:candidateId/dossier
  // Best-effort bundle (profile + notes + experience + education, plus the
  // application when ?vacancyId is given). Parts that fail are reported inside
  // the payload rather than failing the request.
  app.get('/api/v1/peopleforce/recruitment/candidates/:candidateId/dossier', requirePeopleForceApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { formatCandidateDossier } = await import('../peopleforce/apiHelpers.js');
      const pf = await pfRest(req, res);
      if (!pf) return;
      const client = pf.client;
      const { value: result, hidden } = await pf.run('getCandidateDossier', {}, () => client.getCandidateDossier({
        candidateId: req.params.candidateId as string,
        vacancyId: qstr(req.query.vacancyId) || undefined,
      }));
      respondNegotiated(req, res, pf.json(result, hidden), () => pf.text(formatCandidateDossier(result), hidden));
    } catch (err: any) {
      console.error('Error building PeopleForce candidate dossier:', err);
      await pfFail(res, err, { notFound: 'Candidate not found', fallback: 'Failed to build candidate dossier' });
    }
  });

  // --- Candidate-nested reads (no upstream pagination) ---
  const PF_CANDIDATE_ROUTES: ReadonlyArray<{
    path: string;
    /** The catalog's mcpToolName: the access-rule policy this route runs under. */
    tool: string;
    fetch: (client: any, candidateId: string) => Promise<any>;
    format: (helpers: any, result: any) => string;
    notFound: string;
    fallback: string;
  }> = [
    {
      path: '/api/v1/peopleforce/recruitment/candidates/:candidateId/notes',
      tool: 'listCandidateNotes',
      fetch: (c, id) => c.listCandidateNotes(id),
      format: (h, r) => h.formatCandidateNotes(r.data ?? []),
      notFound: 'Candidate notes not found',
      fallback: 'Failed to list candidate notes',
    },
    {
      path: '/api/v1/peopleforce/recruitment/candidates/:candidateId/experiences',
      tool: 'listCandidateExperiences',
      fetch: (c, id) => c.listCandidateExperiences(id),
      format: (h, r) => h.formatCandidateExperiences(r.data ?? []),
      notFound: 'Candidate experiences not found',
      fallback: 'Failed to list candidate experiences',
    },
    {
      path: '/api/v1/peopleforce/recruitment/candidates/:candidateId/educations',
      tool: 'listCandidateEducations',
      fetch: (c, id) => c.listCandidateEducations(id),
      format: (h, r) => h.formatCandidateEducations(r.data ?? []),
      notFound: 'Candidate educations not found',
      fallback: 'Failed to list candidate educations',
    },
  ];

  for (const route of PF_CANDIDATE_ROUTES) {
    app.get(route.path, requirePeopleForceApiKey, async (req: ApiAuthenticatedRequest, res) => {
      try {
        const helpers = await import('../peopleforce/apiHelpers.js');
        const pf = await pfRest(req, res);
        if (!pf) return;
        const client = pf.client;
        const { value: result, hidden } = await pf.run(route.tool, {}, () => route.fetch(client, req.params.candidateId as string));
        respondNegotiated(req, res, pf.json(result, hidden), () => pf.text(route.format(helpers, result), hidden));
      } catch (err: any) {
        console.error(`Error on PeopleForce ${route.path}:`, err);
        await pfFail(res, err, { notFound: route.notFound, fallback: route.fallback });
      }
    });
  }


  // --- PeopleForce writes ---
  // Bodies are validated with the MCP tools' own Zod schemas rather than
  // hand-rolled `if (!field)` checks: REST bypasses FastMCP's Zod layer, and
  // reusing the schema is the only thing keeping the two surfaces in step.
  // Path params are merged over the body so a URL and a mismatched body key
  // can't disagree about which record is being written.
  //
  // Note these widen what the permanent dashboard API key can do — it reaches
  // the same createServiceAuth gate as the reads.

  // POST /api/v1/peopleforce/leave-requests - Create a leave request
  app.post('/api/v1/peopleforce/leave-requests', requirePeopleForceApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const pf = await pfRest(req, res);
      if (!pf) return;
      const { createLeaveRequestSchema } = await import('../peopleforce/server.js');
      const parsed = createLeaveRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid request body', issues: parsed.error.flatten() });
        return;
      }
      const client = pf.client;
      const { value: result } = await pf.run('createLeaveRequest', parsed.data, () => client.createLeaveRequest(parsed.data));
      if (!result?.data) {
        res.status(502).json({ error: 'PeopleForce accepted the request but returned no leave request' });
        return;
      }
      res.status(201).json(result);
    } catch (err: any) {
      console.error('Error creating PeopleForce leave request:', err);
      await pfFail(res, err, { notFound: 'Employee or leave type not found', fallback: 'Failed to create leave request' });
    }
  });

  // POST /api/v1/peopleforce/recruitment/candidates/:candidateId/notes - Add a note
  app.post('/api/v1/peopleforce/recruitment/candidates/:candidateId/notes', requirePeopleForceApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const pf = await pfRest(req, res);
      if (!pf) return;
      const { addCandidateNoteSchema } = await import('../peopleforce/server.js');
      const parsed = addCandidateNoteSchema.safeParse({ ...req.body, candidateId: req.params.candidateId });
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid request body', issues: parsed.error.flatten() });
        return;
      }
      const { formatCandidateNotes } = await import('../peopleforce/apiHelpers.js');
      const client = pf.client;
      const { value: notes } = await pf.run('addCandidateNote', parsed.data, async () => {
        await client.addCandidateNote(parsed.data);
        // The add call returns no usable body, so re-read: a caller chaining curls
        // needs the created note's id, and a bare {ok:true} would force them to
        // issue the follow-up GET themselves.
        return client.listCandidateNotes(parsed.data.candidateId);
      });
      respondNegotiated(req, res.status(201), notes, () => formatCandidateNotes(notes.data ?? []));
    } catch (err: any) {
      console.error('Error adding PeopleForce candidate note:', err);
      await pfFail(res, err, { notFound: 'Candidate not found', fallback: 'Failed to add candidate note' });
    }
  });

  // POST /api/v1/peopleforce/recruitment/vacancies/:vacancyId/applications/:applicationId/move
  app.post('/api/v1/peopleforce/recruitment/vacancies/:vacancyId/applications/:applicationId/move', requirePeopleForceApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const pf = await pfRest(req, res);
      if (!pf) return;
      const { moveVacancyApplicationSchema } = await import('../peopleforce/server.js');
      const parsed = moveVacancyApplicationSchema.safeParse({
        ...req.body,
        vacancyId: req.params.vacancyId,
        applicationId: req.params.applicationId,
      });
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid request body', issues: parsed.error.flatten() });
        return;
      }
      const client = pf.client;
      const { value: result } = await pf.run('moveVacancyApplication', parsed.data, async () => {
        await client.moveVacancyApplication(parsed.data);
        // Re-read so the response is the application as it now stands, not the
        // move payload echoed back.
        return client.getVacancyApplication({
          vacancyId: parsed.data.vacancyId,
          applicationId: parsed.data.applicationId,
        });
      });
      res.json(result);
    } catch (err: any) {
      console.error('Error moving PeopleForce vacancy application:', err);
      await pfFail(res, err, { notFound: 'Vacancy, application or pipeline stage not found', fallback: 'Failed to move vacancy application' });
    }
  });

  // POST /api/v1/peopleforce/recruitment/vacancies/:vacancyId/applications/:applicationId/disqualify
  // Consequential and not idempotent — repeating it re-disqualifies. There is no
  // confirmation affordance behind a curl, hence the explicit catalog note.
  app.post('/api/v1/peopleforce/recruitment/vacancies/:vacancyId/applications/:applicationId/disqualify', requirePeopleForceApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const pf = await pfRest(req, res);
      if (!pf) return;
      const { disqualifyVacancyApplicationSchema } = await import('../peopleforce/server.js');
      const parsed = disqualifyVacancyApplicationSchema.safeParse({
        ...req.body,
        vacancyId: req.params.vacancyId,
        applicationId: req.params.applicationId,
      });
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid request body', issues: parsed.error.flatten() });
        return;
      }
      const client = pf.client;
      const { value: result } = await pf.run('disqualifyVacancyApplication', parsed.data, async () => {
        await client.disqualifyVacancyApplication(parsed.data);
        return client.getVacancyApplication({
          vacancyId: parsed.data.vacancyId,
          applicationId: parsed.data.applicationId,
        });
      });
      res.json(result);
    } catch (err: any) {
      console.error('Error disqualifying PeopleForce vacancy application:', err);
      await pfFail(res, err, { notFound: 'Vacancy, application or disqualify reason not found', fallback: 'Failed to disqualify vacancy application' });
    }
  });

  // GET /api/v1/drive/files/:fileId/download - Stream file content
  // Google native types are exported (?exportMime= to override the default).
  // Other types are downloaded as-is via alt=media. Content-Type and a
  // best-effort Content-Disposition header are set from upstream metadata.
  app.get('/api/v1/drive/files/:fileId/download', requireDriveApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const drive = req.userSession!.googleDrive;
      const fileId = req.params.fileId as string;
      // The file's scope only: unlike the MCP tool, this streams the export
      // back and saves nothing to Drive, so read-only does not refuse it.
      const { loadRuleContext } = await import('../google-drive/fileRules.js');
      const { assertDriveTarget, DRIVE_RULES_LABEL } = await import('../google-drive/accessRules.js');
      await assertDriveTarget(await loadRuleContext(req.userSession, DRIVE_RULES_LABEL), fileId);
      const meta = await drive.files.get({
        fileId,
        supportsAllDrives: true,
        fields: 'id,name,mimeType,size',
      });
      const sourceMime = meta.data.mimeType || 'application/octet-stream';
      const name = meta.data.name || 'download';
      // Default export targets for Google native types when caller doesn't override.
      const DEFAULT_EXPORTS: Record<string, string> = {
        'application/vnd.google-apps.document': 'application/pdf',
        'application/vnd.google-apps.spreadsheet': 'text/csv',
        'application/vnd.google-apps.presentation': 'application/pdf',
        'application/vnd.google-apps.drawing': 'image/png',
      };
      const isNative = sourceMime.startsWith('application/vnd.google-apps.');
      const exportMime = qstr(req.query.exportMime) || (isNative ? DEFAULT_EXPORTS[sourceMime] : undefined);

      // Stream the upstream response straight to the client so multi-MB/GB
      // files don't get buffered in memory. Pipeline awaits completion and
      // surfaces errors to the catch below.
      let upstream: NodeJS.ReadableStream;
      let outMime: string;
      let knownSize: number | undefined;
      if (isNative) {
        if (!exportMime) {
          res.status(400).json({ error: `No default export format for ${sourceMime}. Pass ?exportMime=...` });
          return;
        }
        const resp = await drive.files.export(
          { fileId, mimeType: exportMime },
          { responseType: 'stream' },
        );
        upstream = resp.data as NodeJS.ReadableStream;
        outMime = exportMime;
        // Google Docs exports are generated on demand; no reliable upfront size.
      } else {
        const resp = await drive.files.get(
          { fileId, alt: 'media', supportsAllDrives: true },
          { responseType: 'stream' },
        );
        upstream = resp.data as NodeJS.ReadableStream;
        outMime = sourceMime;
        const size = Number(meta.data.size);
        if (Number.isFinite(size) && size > 0) knownSize = size;
      }
      const safeName = name.replaceAll(/[^\w.-]+/g, '_');
      res.setHeader('Content-Type', outMime);
      res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
      if (knownSize !== undefined) res.setHeader('Content-Length', String(knownSize));
      const { pipeline } = await import('node:stream/promises');
      await pipeline(upstream, res);
    } catch (err: any) {
      if (res.headersSent) {
        // Mid-stream failure: response already committed; destroy the socket
        // so the client sees a truncated transfer instead of a hang.
        res.destroy(err);
        return;
      }
      if ((await import('../accessRules/core.js')).sendAccessDenied(res, err)) return;
      if (err.code === 404) res.status(404).json({ error: 'File not found' });
      else if (err.code === 403) res.status(403).json({ error: 'Permission denied' });
      else res.status(500).json({ error: err.message || 'Failed to download file' });
    }
  });

  // GET /api/v1/gmail/messages/:messageId/attachments/:attachmentId
  // Returns Gmail's base64url-encoded attachment payload plus size. Callers
  // decode the body locally (the message's part headers carry the mime type).
  app.get('/api/v1/gmail/messages/:messageId/attachments/:attachmentId', requireGmailApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const gmail = req.userSession!.googleGmail;
      // Access rules: an attachment of a hidden message is hidden too.
      await assertGmailMessageVisible(gmail, await gmailViewFor(gmail, req.userSession), req.params.messageId as string);
      const resp = await gmail.users.messages.attachments.get({
        userId: 'me',
        messageId: req.params.messageId as string,
        id: req.params.attachmentId as string,
      });
      res.json({
        messageId: req.params.messageId,
        attachmentId: req.params.attachmentId,
        size: resp.data.size ?? 0,
        // base64url, exactly as Gmail returns it
        data: resp.data.data ?? '',
      });
    } catch (err) {
      if (sendGmailRuleRefusal(res, err)) return;
      sendUpstreamError(res, err, { notFound: 'Attachment or message not found', fallback: 'Failed to fetch attachment' });
    }
  });

  // GET /api/v1/clickup/workspaces/:workspaceId/members
  // ClickUp's API exposes members inside the team payload from getWorkspaces,
  // so we fetch all teams and slice the matching one. Returns members[].
  app.get('/api/v1/clickup/workspaces/:workspaceId/members', requireClickUpApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { ClickUpClient } = await import('../clickup/apiHelpers.js');
      const client = new ClickUpClient(req.userSession!.clickUpAccessToken!);
      const result = await client.getWorkspaces();
      const team = (result.teams || []).find((t: any) => String(t.id) === req.params.workspaceId);
      if (!team) {
        res.status(404).json({ error: 'Workspace not found or not accessible to this user' });
        return;
      }
      res.json({ workspaceId: team.id, members: team.members || [] });
    } catch (err) {
      sendUpstreamError(res, err, { notFound: 'Workspace not found', fallback: 'Failed to list workspace members' });
    }
  });

  // GET /api/v1/clickup/workspaces/:workspaceId/task-types - List task types
  //
  // ClickUp's /custom_item endpoint returns ONLY the workspace's custom types --
  // the two built-ins are absent -- so answering with that payload as-is reads as
  // "this workspace has no Task type". They are reported in a separate key rather
  // than merged, so a caller can still tell which came from ClickUp.
  app.get('/api/v1/clickup/workspaces/:workspaceId/task-types', requireClickUpApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { ClickUpClient } = await import('../clickup/apiHelpers.js');
      const client = new ClickUpClient(req.userSession!.clickUpAccessToken!);
      const result = await client.getCustomItems(req.params.workspaceId as string);
      const custom = Array.isArray(result?.custom_items) ? result.custom_items : [];
      res.json({
        workspaceId: req.params.workspaceId,
        builtIn: [
          { id: 0, name: 'Task', description: 'The default type; pass 0 to reset a task to a plain Task.' },
          { id: 1, name: 'Milestone', description: 'Built in.' },
        ],
        custom,
      });
    } catch (err) {
      // See the ClickUp write table below: the upstream status is Symbol-tagged,
      // so it has to be copied onto .code or sendUpstreamError answers 500.
      const { clickUpErrorStatus } = await import('../clickup/apiHelpers.js');
      const upstream = clickUpErrorStatus(err);
      if (typeof upstream === 'number') (err as any).code = upstream;
      sendUpstreamError(res, err, { notFound: 'Workspace not found', fallback: 'Failed to list task types' });
    }
  });

  // GET /api/v1/clickup/spaces/:spaceId/tags - List tags defined in a space
  app.get('/api/v1/clickup/spaces/:spaceId/tags', requireClickUpApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const { ClickUpClient } = await import('../clickup/apiHelpers.js');
      const client = new ClickUpClient(req.userSession!.clickUpAccessToken!);
      const result = await client.getSpaceTags(req.params.spaceId as string);
      res.json({ spaceId: req.params.spaceId, tags: result?.tags || [] });
    } catch (err) {
      // See the ClickUp write table below: the upstream status is Symbol-tagged,
      // so it has to be copied onto .code or sendUpstreamError answers 500.
      const { clickUpErrorStatus } = await import('../clickup/apiHelpers.js');
      const upstream = clickUpErrorStatus(err);
      if (typeof upstream === 'number') (err as any).code = upstream;
      sendUpstreamError(res, err, { notFound: 'Space not found', fallback: 'Failed to list space tags' });
    }
  });

  // =========================================================================
  // === ClickUp writes (camelCase action paths) ===
  // =========================================================================
  //
  // Registered from a table rather than written out, for three reasons beyond
  // brevity: the cross-cutting rules (the safeParse 400, the UserError-versus-
  // upstream-status branch, the status code) live in ONE place where a later fix
  // cannot fail to reach a copy; one handler the tests reach beats thirteen they
  // do not.
  //
  // These are ACTION paths (/tasks/{id}/update, not a POST verb on /tasks/{id})
  // because the older ChatGPT-compat routes above already own the bare resource
  // paths with a ClickUp-native snake_case body. One path, one body shape.
  /** Narrow shape every table below validates a body against. */
  type BodySchema = { safeParse(v: unknown): { success: boolean; data?: any; error?: any } };
  /** Params as Express hands them over, after the path-over-body merge. */
  type RouteParams = Record<string, string>;

  // The ops modules are imported ONCE by the generic handler and injected into
  // each row, rather than every row carrying its own `await import`. Dynamic so
  // they (and the image store one reaches) stay out of the web server's startup
  // import graph; Node caches after the first request.
  type ClickUpOps = typeof import('../clickup/restWrites.js');

  interface ClickUpWriteRoute {
    /** Express path. Array order IS registration order. */
    path: string;
    /** 201 where a resource is created; 200 otherwise. A function when the result decides. */
    status?: 200 | 201 | ((result: any) => 200 | 201);
    notFound: string;
    fallback: string;
    /** Body schema, picked out of the ops module. Omit for a body-less route. */
    schema?: (m: ClickUpOps) => BodySchema;
    run: (m: ClickUpOps, client: ClickUpClient, args: any, p: RouteParams, req: ApiAuthenticatedRequest) => Promise<unknown>;
  }

  const CLICKUP_WRITE_ROUTES: ReadonlyArray<ClickUpWriteRoute> = [
    {
      path: '/api/v1/clickup/tasks/:taskId/update',
      notFound: 'Task not found',
      fallback: 'Failed to update task',
      schema: (m) => m.updateTaskRestSchema,
      run: (m, client, args, p) => m.performUpdateTask(client, p.taskId, args),
    },
    {
      path: '/api/v1/clickup/tasks/:taskId/move',
      notFound: 'Task or list not found',
      fallback: 'Failed to move task',
      schema: (m) => m.moveTaskRestSchema,
      run: (m, client, args, p) => m.performMoveTask(client, p.taskId, args),
    },
    {
      path: '/api/v1/clickup/tasks/:taskId/delete',
      notFound: 'Task not found',
      fallback: 'Failed to delete task',
      run: async (_m, client, _args, p) => {
        await client.deleteTask(p.taskId);
        return { taskId: p.taskId, deleted: true };
      },
    },
    {
      path: '/api/v1/clickup/lists/:listId/update',
      notFound: 'List not found',
      fallback: 'Failed to update list',
      schema: (m) => m.updateListRestSchema,
      run: (m, client, args, p) => m.performUpdateList(client, p.listId, args),
    },
    {
      path: '/api/v1/clickup/lists/:listId/delete',
      notFound: 'List not found',
      fallback: 'Failed to delete list',
      run: async (_m, client, _args, p) => {
        await client.deleteList(p.listId);
        return { listId: p.listId, deleted: true };
      },
    },
    {
      path: '/api/v1/clickup/tasks/:taskId/fields/:fieldId/remove',
      notFound: 'Task or custom field not found',
      fallback: 'Failed to clear custom field value',
      run: async (_m, client, _args, p) => {
        await client.removeCustomFieldValue(p.taskId, p.fieldId);
        return { taskId: p.taskId, fieldId: p.fieldId, cleared: true };
      },
    },
    {
      path: '/api/v1/clickup/tasks/:taskId/lists/:listId/remove',
      notFound: 'Task or list not found',
      fallback: 'Failed to remove task from list',
      run: (m, client, _args, p) => m.performTaskListMembership(client, 'remove', p.taskId, p.listId),
    },
    {
      path: '/api/v1/clickup/tasks/:taskId/lists/:listId',
      notFound: 'Task or list not found',
      fallback: 'Failed to add task to list',
      run: (m, client, _args, p) => m.performTaskListMembership(client, 'add', p.taskId, p.listId),
    },
    {
      path: '/api/v1/clickup/tasks/:taskId/tags/:tagName/remove',
      notFound: 'Task or tag not found',
      fallback: 'Failed to remove tag from task',
      run: async (_m, client, _args, p) => {
        await client.removeTagFromTask(p.taskId, p.tagName);
        return { taskId: p.taskId, tagName: p.tagName, removed: true };
      },
    },
    {
      path: '/api/v1/clickup/tasks/:taskId/tags/:tagName',
      notFound: 'Task not found',
      fallback: 'Failed to add tag to task',
      run: async (_m, client, _args, p) => {
        await client.addTagToTask(p.taskId, p.tagName);
        // ClickUp auto-creates an unknown tag in the task's space, so a typo
        // succeeds and makes a new tag. Said here as well as in the docs because a
        // bare {added:true} reads as "the tag you meant".
        return { taskId: p.taskId, tagName: p.tagName, added: true, autoCreatedIfMissing: true };
      },
    },
    {
      path: '/api/v1/clickup/workspaces/:workspaceId/docs',
      status: 201,
      notFound: 'Workspace not found',
      fallback: 'Failed to create doc',
      schema: (m) => m.createDocRestSchema,
      run: (m, client, args, p) => m.performCreateDoc(client, p.workspaceId, args),
    },
    {
      path: '/api/v1/clickup/workspaces/:workspaceId/docs/:docId/pages/:pageId/images',
      notFound: 'Doc or page not found',
      fallback: 'Failed to add image to page',
      schema: (m) => m.insertImageRestSchema,
      run: (m, client, args, p) =>
        m.performInsertImageIntoPage(client, p.workspaceId, p.docId, p.pageId, args),
    },
    {
      path: '/api/v1/clickup/workspaces/:workspaceId/docs/:docId/pages/:pageId',
      notFound: 'Doc or page not found',
      fallback: 'Failed to edit page',
      schema: (m) => m.editPageRestSchema,
      run: (m, client, args, p) => m.performEditPage(client, p.workspaceId, p.docId, p.pageId, args),
    },
    {
      path: '/api/v1/clickup/workspaces/:workspaceId/docs/:docId/pages',
      status: 201,
      notFound: 'Doc not found',
      fallback: 'Failed to create page',
      schema: (m) => m.createPageRestSchema,
      run: (m, client, args, p) => m.performCreatePage(client, p.workspaceId, p.docId, args),
    },
    {
      // subscribeToTaskEvents. Idempotent per (user, workspace): 201 when a
      // webhook was created, 200 when the caller already had one. The webhook's
      // shared secret is stored, never returned (performSubscribeToTaskEvents).
      path: '/api/v1/clickup/workspaces/:workspaceId/subscription',
      status: (r) => (r?.kind === 'created' ? 201 : 200),
      notFound: 'Workspace not found',
      fallback: 'Failed to subscribe to task events',
      schema: (m) => m.subscribeToTaskEventsRestSchema,
      run: (m, client, args, p, req) =>
        m.performSubscribeToTaskEvents(client, req.userSession!.userId as number, p.workspaceId, args),
    },
  ];

  for (const route of CLICKUP_WRITE_ROUTES) {
    app.post(route.path, requireClickUpApiKey, async (req: ApiAuthenticatedRequest, res) => {
      try {
        const { ClickUpClient } = await import('../clickup/apiHelpers.js');
        const client = new ClickUpClient(req.userSession!.clickUpAccessToken!);
        const ops = await import('../clickup/restWrites.js');

        let args: unknown = {};
        const schema = route.schema?.(ops);
        if (schema) {
          const parsed = schema.safeParse(req.body ?? {});
          if (!parsed.success) {
            res.status(400).json({ error: 'Invalid request body', issues: parsed.error.flatten() });
            return;
          }
          args = parsed.data;
        }

        const result = await route.run(ops, client, args, req.params as RouteParams, req);
        const status = typeof route.status === 'function' ? route.status(result) : (route.status ?? 200);
        res.status(status).json(result);
      } catch (err: any) {
        // ClickUpClient raises a UserError for BOTH kinds of failure, and tags the
        // upstream status under a Symbol that sendUpstreamError cannot read (it
        // looks at .code, .response.status, .status). Without this translation
        // every ClickUp 404 and 403 would be reported as 400 "fix your request"
        // or as a flat 500 — a status the client cannot route on.
        const { clickUpErrorStatus } = await import('../clickup/apiHelpers.js');
        const upstream = clickUpErrorStatus(err);
        if (typeof upstream === 'number') (err as any).code = upstream;

        // A feature this deployment has not configured (no IMAGE_PUBLIC_BASE_URL)
        // is not a fault: 500 would tell the caller to report a bug when the fix
        // is a config value. sendUpstreamError only knows 404 and 403, so this is
        // answered here.
        if (err?.name === 'ServiceNotConfiguredError') {
          res.status(503).json({ error: err.message });
          return;
        }

        // What is left with no numeric status is input the caller can fix: a null
        // parentTaskId, two image sources, a schema refinement.
        if (err?.name === 'UserError' && typeof err?.code !== 'number') {
          res.status(400).json({ error: err.message });
          return;
        }
        console.error(`ClickUp write failed (${route.path}):`, err);
        sendUpstreamError(res, err, { notFound: route.notFound, fallback: route.fallback });
      }
    });
  }

  // =========================================================================
  // === Outline ===
  // =========================================================================

  /**
   * Resolve a refreshed Outline client, or answer 403 and return null.
   *
   * Two silent failures make this mandatory rather than stylistic. createServiceAuth
   * falls back to a plain Google session when the account has no Outline
   * connection, so auth would pass and the bearer would go out undefined. And
   * Outline's OAuth access tokens expire while the dashboard still reports the
   * connection as healthy — Outline ROTATES the refresh token on every use, so
   * maybeRefreshOutlineToken is single-flight per connection precisely to stop two
   * concurrent REST calls racing to spend the same one, which kills the connection
   * on the call after next. It mutates the session in place, so getOutlineClient is
   * called after it, never before.
   *
   * The client comes back wrapped in the connection's access rules
   * (src/outline/accessRules.ts), the same wrapper the MCP tools get, so a route
   * reaches exactly what a tool would. `tool` names the MCP tool the route
   * mirrors: a write is refused on a read-only connection here, before the
   * token refresh or anything else reaches Outline. Rules that cannot be read
   * throw AccessRuleDenied, which sendOutlineError answers 403.
   */
  async function outlineRestClient(
    req: ApiAuthenticatedRequest,
    res: Response,
    tool?: string,
  ): Promise<OutlineClient | null> {
    if (!req.userSession?.outlineAccessToken) {
      res.status(403).json({ error: 'Outline connection required for REST. Connect via the dashboard.' });
      return null;
    }
    const rulesMod = await import('../outline/accessRules.js');
    const { assertWriteAllowed } = await import('../accessRules/core.js');
    const rules = await rulesMod.outlineRulesFor(req.userSession);
    if (tool && rulesMod.OUTLINE_TOOL_ACCESS[tool] === 'write') assertWriteAllowed(rules, rulesMod.OUTLINE_RULES_LABEL, tool);
    const { maybeRefreshOutlineToken, getOutlineClient } = await import('../outline/apiHelpers.js');
    await maybeRefreshOutlineToken(req.userSession, REST_PROVIDER_LOG);
    return rulesMod.ruleOutlineClient(getOutlineClient(req.userSession), rules, req.userSession.instanceId);
  }

  /**
   * Shared catch for every Outline route.
   *
   * Deliberately NOT the MCP tools' mapOutlineError: that helper flattens
   * Outline's 404 and 403 into a UserError carrying no status, which this plane
   * would then have to report as 500 (or, worse, as 400 "fix your request") for a
   * document that simply does not exist. The raw client error carries `.status`,
   * which sendUpstreamError reads, so the upstream status survives.
   */
  async function sendOutlineError(res: Response, err: unknown, notFound: string, fallback: string): Promise<void> {
    // The connection's own access rules: 403 with the rule's message, which
    // names the rule to edit (sendUpstreamError would say only "Permission denied").
    const { sendAccessDenied } = await import('../accessRules/core.js');
    if (sendAccessDenied(res, err)) return;
    if ((err as any)?.name === 'UpstreamEmptyError') {
      res.status(502).json({ error: (err as any).message });
      return;
    }
    if ((err as any)?.name === 'UserError' && typeof (err as any)?.code !== 'number') {
      res.status(400).json({ error: (err as any).message });
      return;
    }
    // Statuses our own ops set: 502 (Outline replaced the whole body on a
    // passage edit, a storage upload failed) and 413 (storage refused the size).
    // sendUpstreamError would flatten both to 500.
    const own = (err as any)?.status;
    if (own === 502 || own === 413) {
      res.status(own).json({ error: (err as any).message });
      return;
    }
    console.error(`Outline REST call failed (${fallback}):`, err);
    sendUpstreamError(res, err, { notFound, fallback });
  }

  /**
   * A caller-fixable failure: no numeric status, so sendOutlineError answers 400.
   * Named `UserError` because that is how this file classifies them everywhere
   * else — webServer imports no part of FastMCP, and FastMCPError sets
   * `name = new.target.name`, so matching on the name is reliable without it.
   */
  function usrError(message: string): Error {
    const err = new Error(message);
    err.name = 'UserError';
    return err;
  }

  /**
   * Outline answered, but the record is not there. Carries a numeric status so it
   * survives as a 404 instead of being reported as "fix your request".
   */
  function notFoundError(message: string): Error {
    const err = new Error(message);
    (err as any).status = 404;
    return err;
  }

  /** Statuses Outline's search accepts; anything else is dropped rather than forwarded. */
  const OUTLINE_STATUSES = ['draft', 'archived', 'published'] as const;
  type OutlineStatus = (typeof OUTLINE_STATUSES)[number];
  function outlineStatusFilter(req: ApiAuthenticatedRequest): OutlineStatus[] | undefined {
    const raw = qarr(req.query.statusFilter) ?? [];
    const kept = raw.filter((v): v is OutlineStatus => (OUTLINE_STATUSES as ReadonlyArray<string>).includes(v));
    return kept.length ? kept : undefined;
  }

  // --- Reads ---
  //
  // Table-driven for the same reasons as the ClickUp writes above: one handler
  // carries the auth, refresh, error-mapping and content-type rules, so they
  // cannot drift across sixteen copies. Array order IS registration order, and
  // every STATIC path must therefore come before /documents/:documentId — else
  // Express matches "search", "recent", "archived", "trash" and "by-title" as
  // document IDs and the four of them 404 against Outline.
  interface OutlineReadRoute {
    path: string;
    notFound: string;
    fallback: string;
    /** Answer markdown instead of JSON (the document export is a bare body). */
    asMarkdown?: boolean;
    run: (client: OutlineClient, req: ApiAuthenticatedRequest) => Promise<unknown>;
  }

  const OUTLINE_READ_ROUTES: ReadonlyArray<OutlineReadRoute> = [
    {
      path: '/api/v1/outline/documents/search',
      notFound: 'Document not found',
      fallback: 'Failed to search documents',
      run: async (client, req) => {
        const query = qstr(req.query.q);
        if (!query) throw usrError('q query parameter is required');
        const result = await client.searchDocuments({
          query,
          collectionId: qstr(req.query.collectionId) || undefined,
          limit: qint(req.query.limit, 25, { min: 1, max: 100 }),
          offset: qint(req.query.offset, 0, { min: 0 }),
          statusFilter: outlineStatusFilter(req),
        });
        const { hiddenField } = await import('../outline/accessRules.js');
        return { ...result, ...hiddenField(result) };
      },
    },
    {
      path: '/api/v1/outline/documents/recent',
      notFound: 'Document not found',
      fallback: 'Failed to list recently updated documents',
      run: async (client, req) => {
        const windows = ['day', 'week', 'month', 'year'] as const;
        const raw = qstr(req.query.dateFilter, 'week');
        const dateFilter = (windows as ReadonlyArray<string>).includes(raw)
          ? (raw as (typeof windows)[number])
          : 'week';
        const found = await client.searchDocuments({
          query: '',
          collectionId: qstr(req.query.collectionId) || undefined,
          limit: qint(req.query.limit, 25, { min: 1, max: 100 }),
          offset: qint(req.query.offset, 0, { min: 0 }),
          statusFilter: outlineStatusFilter(req),
          sort: 'updatedAt',
          direction: 'DESC',
          dateFilter,
        });
        // Unwrap the search envelope: these are documents, and a caller asking
        // for "recent documents" should not have to reach through .document.
        const { hiddenField } = await import('../outline/accessRules.js');
        return { dateFilter, documents: found.data.map((r) => r.document ?? null), pagination: found.pagination, ...hiddenField(found) };
      },
    },
    {
      path: '/api/v1/outline/documents/archived',
      notFound: 'Document not found',
      fallback: 'Failed to list archived documents',
      run: async (client) => {
        const documents = await client.listArchivedDocuments();
        const { hiddenField } = await import('../outline/accessRules.js');
        return { documents, ...hiddenField(documents) };
      },
    },
    {
      path: '/api/v1/outline/documents/trash',
      notFound: 'Document not found',
      fallback: 'Failed to list trash',
      run: async (client) => {
        const documents = await client.listTrash();
        const { hiddenField } = await import('../outline/accessRules.js');
        return { documents, ...hiddenField(documents) };
      },
    },
    {
      path: '/api/v1/outline/documents/by-title',
      notFound: 'Document not found',
      fallback: 'Failed to look up document by title',
      run: async (client, req) => {
        const query = qstr(req.query.q);
        if (!query) throw usrError('q query parameter is required');
        const found = await client.searchDocuments({
          query,
          collectionId: qstr(req.query.collectionId) || undefined,
        });
        const results = found.data;
        const { hiddenField } = await import('../outline/accessRules.js');
        const needle = query.toLowerCase();
        const exact = results.find((r) => (r.document?.title ?? '').toLowerCase() === needle);
        const pick = exact ?? results[0];
        // exactMatch is the load-bearing field: without it a best-partial-match
        // guess is indistinguishable from the document the caller asked for.
        return {
          query,
          found: Boolean(pick?.document),
          exactMatch: Boolean(exact),
          documentId: pick?.document?.id ?? null,
          title: pick?.document?.title ?? null,
          candidates: results.length,
          ...hiddenField(found),
        };
      },
    },
    {
      path: '/api/v1/outline/documents/:documentId/export',
      notFound: 'Document not found',
      fallback: 'Failed to export document',
      asMarkdown: true,
      run: (client, req) => client.exportDocument(req.params.documentId as string),
    },
    {
      path: '/api/v1/outline/documents/:documentId/backlinks',
      notFound: 'Document not found',
      fallback: 'Failed to fetch backlinks',
      run: async (client, req) => {
        const documents = await client.listDocuments({ backlinkDocumentId: req.params.documentId as string });
        const { hiddenField } = await import('../outline/accessRules.js');
        return { documents, ...hiddenField(documents) };
      },
    },
    {
      path: '/api/v1/outline/documents/:documentId/comments',
      notFound: 'Document not found',
      fallback: 'Failed to list comments',
      run: (client, req) => client.listDocumentComments({
        documentId: req.params.documentId as string,
        includeAnchorText: qflag(req.query.includeAnchorText),
        limit: qint(req.query.limit, 25, { min: 1, max: 100 }),
        offset: qint(req.query.offset, 0, { min: 0 }),
      }),
    },
    {
      path: '/api/v1/outline/documents/:documentId/attachments',
      notFound: 'Document not found',
      fallback: 'Failed to list attachments',
      run: async (client, req) => {
        const { parseAttachmentIds } = await import('../outline/apiHelpers.js');
        const doc = await client.getDocument(req.params.documentId as string);
        if (!doc) throw notFoundError('Document not found.');
        // Outline has no attachments-by-document endpoint, so this is a scan of
        // the document markdown. Reported as such: an attachment referenced any
        // other way is invisible here, and an empty list is not proof of none.
        return {
          documentId: doc.id,
          title: doc.title ?? null,
          source: 'parsed from document markdown (/api/attachments.redirect links)',
          attachments: parseAttachmentIds(doc.text ?? ''),
        };
      },
    },
    {
      path: '/api/v1/outline/documents/:documentId',
      notFound: 'Document not found',
      fallback: 'Failed to read document',
      run: async (client, req) => {
        const doc = await client.getDocument(req.params.documentId as string);
        if (!doc) throw notFoundError('Document not found.');
        return doc;
      },
    },
    {
      path: '/api/v1/outline/collections/:collectionId/structure',
      notFound: 'Collection not found',
      fallback: 'Failed to fetch collection structure',
      run: async (client, req) => ({
        collectionId: req.params.collectionId,
        documents: await client.getCollectionDocuments(req.params.collectionId as string),
      }),
    },
    {
      path: '/api/v1/outline/collections',
      notFound: 'Collection not found',
      fallback: 'Failed to list collections',
      run: async (client, req) => {
        const collections = await client.listCollections({
          limit: qint(req.query.limit, 100, { min: 1, max: 100 }),
          offset: qint(req.query.offset, 0, { min: 0 }),
        });
        const { hiddenField } = await import('../outline/accessRules.js');
        return { collections, ...hiddenField(collections) };
      },
    },
    {
      path: '/api/v1/outline/comments/:commentId',
      notFound: 'Comment not found',
      fallback: 'Failed to fetch comment',
      run: async (client, req) => {
        const c = await client.getComment(
          req.params.commentId as string,
          qflag(req.query.includeAnchorText),
        );
        if (!c) throw notFoundError('Comment not found.');
        return c;
      },
    },
    {
      path: '/api/v1/outline/documents/:documentId/revisions',
      notFound: 'Document not found',
      fallback: 'Failed to list revisions',
      run: (client, req) => client.listRevisions({
        documentId: req.params.documentId as string,
        limit: qint(req.query.limit, 25, { min: 1, max: 100 }),
        offset: qint(req.query.offset, 0, { min: 0 }),
      }),
    },
    {
      path: '/api/v1/outline/documents/:documentId/compare',
      notFound: 'Document or revision not found',
      fallback: 'Failed to compare revisions',
      run: async (client, req) => {
        const from = qstr(req.query.from);
        if (!from) throw usrError('from query parameter (a revision ID) is required');
        const { performCompareRevisions } = await import('../outline/restOps.js');
        const r = await performCompareRevisions(client, req.params.documentId as string, from, qstr(req.query.to) || undefined);
        return {
          from: { id: r.from.id, createdAt: r.from.createdAt ?? null, createdBy: r.from.createdBy?.name ?? null },
          to: r.to === 'current' ? 'current' : { id: r.to.id, createdAt: r.to.createdAt ?? null, createdBy: r.to.createdBy?.name ?? null },
          added: r.diff.added,
          removed: r.diff.removed,
          summarized: r.diff.summarized,
          diff: r.diff.text,
        };
      },
    },
    {
      path: '/api/v1/outline/revisions/:revisionId',
      notFound: 'Revision not found',
      fallback: 'Failed to read revision',
      run: async (client, req) => {
        const r = await client.getRevision(req.params.revisionId as string);
        if (!r) throw notFoundError('Revision not found.');
        return r;
      },
    },
    {
      path: '/api/v1/outline/users',
      notFound: 'User not found',
      fallback: 'Failed to list users',
      run: (client, req) => {
        const filters = ['all', 'active', 'invited', 'suspended'] as const;
        const raw = qstr(req.query.filter);
        if (raw && !(filters as ReadonlyArray<string>).includes(raw)) throw usrError(`filter must be one of ${filters.join(', ')}`);
        return client.listUsers({
          query: qstr(req.query.q) || undefined,
          filter: (raw || undefined) as (typeof filters)[number] | undefined,
          limit: qint(req.query.limit, 25, { min: 1, max: 100 }),
          offset: qint(req.query.offset, 0, { min: 0 }),
        });
      },
    },
    {
      path: '/api/v1/outline/users/:userId',
      notFound: 'User not found',
      fallback: 'Failed to read user',
      run: async (client, req) => {
        const u = await client.getUser(req.params.userId as string);
        if (!u) throw notFoundError('User not found.');
        return u;
      },
    },
    {
      path: '/api/v1/outline/templates',
      notFound: 'Template not found',
      fallback: 'Failed to list templates',
      run: async (client, req) => {
        const result = await client.listTemplates({
          query: qstr(req.query.q) || undefined,
          collectionId: qstr(req.query.collectionId) || undefined,
          limit: qint(req.query.limit, 25, { min: 1, max: 100 }),
          offset: qint(req.query.offset, 0, { min: 0 }),
        });
        const { hiddenField } = await import('../outline/accessRules.js');
        return { ...result, ...hiddenField(result) };
      },
    },
    {
      path: '/api/v1/outline/templates/:templateId',
      notFound: 'Template not found',
      fallback: 'Failed to read template',
      run: async (client, req) => {
        const t = await client.getTemplate(req.params.templateId as string);
        if (!t) throw notFoundError('Template not found.');
        return t;
      },
    },
    {
      path: '/api/v1/outline/attachments/:attachmentId/url',
      notFound: 'Attachment not found',
      fallback: 'Failed to resolve attachment URL',
      run: async (client, req) => {
        // ?documentId ties the attachment to a document the access rules can check;
        // required while the connection is limited to certain collections.
        const url = await client.getAttachmentRedirectUrl(req.params.attachmentId as string, {
          documentId: qstr(req.query.documentId) || undefined,
        });
        if (!url) throw notFoundError('Attachment not found, or Outline returned no download URL.');
        // Pre-signed and time-limited: whoever holds it can fetch the file, so it
        // is a credential, not an identifier.
        return { attachmentId: req.params.attachmentId, url, note: 'Pre-signed and time-limited. Treat it as a credential.' };
      },
    },
  ];

  for (const route of OUTLINE_READ_ROUTES) {
    app.get(route.path, requireOutlineApiKey, async (req: ApiAuthenticatedRequest, res) => {
      try {
        // Inside the try on purpose: resolving the client imports a module and may
        // refresh a rotating OAuth token, and anything thrown out there would reach
        // Express's default handler as an HTML error page — undiagnosable for a
        // client that was told this API speaks JSON.
        const client = await outlineRestClient(req, res);
        if (!client) return;
        const result = await route.run(client, req);
        if (route.asMarkdown) {
          res.type('text/markdown; charset=utf-8').send(String(result ?? ''));
          return;
        }
        res.json(result);
      } catch (err) {
        await sendOutlineError(res, err, route.notFound, route.fallback);
      }
    });
  }

  // --- Writes ---
  type OutlineOps = typeof import('../outline/restOps.js');

  interface OutlineWriteRoute {
    path: string;
    /** The MCP tool this route mirrors: its access-rule class decides whether read-only refuses it. */
    tool: string;
    status?: 200 | 201;
    notFound: string;
    fallback: string;
    /** Body schema, picked out of the ops module. Omit for a body-less route. */
    schema?: (m: OutlineOps) => BodySchema;
    run: (m: OutlineOps, client: OutlineClient, args: any, p: RouteParams) => Promise<unknown>;
  }

  const OUTLINE_WRITE_ROUTES: ReadonlyArray<OutlineWriteRoute> = [
    {
      path: '/api/v1/outline/documents',
      tool: 'createDocument',
      status: 201,
      notFound: 'Collection not found',
      fallback: 'Failed to create document',
      schema: (m) => m.createDocumentRestSchema,
      run: (m, c, a) => m.performCreateDocument(c, a),
    },
    {
      path: '/api/v1/outline/documents/:documentId/move',
      tool: 'moveDocument',
      notFound: 'Document not found',
      fallback: 'Failed to move document',
      schema: (m) => m.moveDocumentRestSchema,
      run: (m, c, a, p) => m.performMoveDocument(c, p.documentId, a),
    },
    {
      path: '/api/v1/outline/documents/:documentId/archive',
      tool: 'archiveDocument',
      notFound: 'Document not found',
      fallback: 'Failed to archive document',
      run: (m, c, _a, p) => m.performDocumentLifecycle(c, 'archive', p.documentId),
    },
    {
      path: '/api/v1/outline/documents/:documentId/unarchive',
      tool: 'unarchiveDocument',
      notFound: 'Document not found',
      fallback: 'Failed to unarchive document',
      run: (m, c, _a, p) => m.performDocumentLifecycle(c, 'unarchive', p.documentId),
    },
    {
      path: '/api/v1/outline/documents/:documentId/restore',
      tool: 'restoreDocument',
      notFound: 'Document not found',
      fallback: 'Failed to restore document',
      run: (m, c, _a, p) => m.performDocumentLifecycle(c, 'restore', p.documentId),
    },
    {
      path: '/api/v1/outline/documents/:documentId/unpublish',
      tool: 'unpublishDocument',
      notFound: 'Document not found',
      fallback: 'Failed to unpublish document',
      schema: (m) => m.unpublishDocumentRestSchema,
      run: (m, c, a, p) => m.performUnpublishDocument(c, p.documentId, a),
    },
    {
      // Static: must precede /documents/:documentId, which would take "import" as an id.
      path: '/api/v1/outline/documents/import',
      tool: 'importHtmlDocument',
      status: 201,
      notFound: 'Collection or parent document not found',
      fallback: 'Failed to import document',
      schema: (m) => m.importHtmlDocumentRestSchema,
      run: (m, c, a) => m.performImportHtmlDocument(c, a),
    },
    {
      path: '/api/v1/outline/attachments',
      tool: 'uploadAttachment',
      status: 201,
      notFound: 'Document not found',
      fallback: 'Failed to upload attachment',
      schema: (m) => m.uploadAttachmentRestSchema,
      run: (m, c, a) => m.performUploadAttachment(c, a),
    },
    {
      path: '/api/v1/outline/comments/:commentId/update',
      tool: 'updateComment',
      notFound: 'Comment not found',
      fallback: 'Failed to update comment',
      schema: (m) => m.updateCommentRestSchema,
      run: (m, c, a, p) => m.performUpdateComment(c, p.commentId, a),
    },
    {
      path: '/api/v1/outline/comments/:commentId/resolve',
      tool: 'resolveComment',
      notFound: 'Comment not found',
      fallback: 'Failed to resolve comment',
      run: (m, c, _a, p) => m.performCommentResolution(c, 'resolve', p.commentId),
    },
    {
      path: '/api/v1/outline/comments/:commentId/reopen',
      tool: 'reopenComment',
      notFound: 'Comment not found',
      fallback: 'Failed to reopen comment',
      run: (m, c, _a, p) => m.performCommentResolution(c, 'unresolve', p.commentId),
    },
    {
      path: '/api/v1/outline/documents/:documentId/comments',
      tool: 'addComment',
      status: 201,
      notFound: 'Document not found',
      fallback: 'Failed to add comment',
      schema: (m) => m.addCommentRestSchema,
      run: (m, c, a, p) => m.performAddComment(c, p.documentId, a),
    },
    {
      path: '/api/v1/outline/documents/:documentId',
      tool: 'updateDocument',
      notFound: 'Document not found',
      fallback: 'Failed to update document',
      schema: (m) => m.updateDocumentRestSchema,
      run: (m, c, a, p) => m.performUpdateDocument(c, p.documentId, a),
    },
    {
      // Static, so it precedes nothing ambiguous — but kept adjacent to the
      // per-collection export so the pair reads as one feature.
      path: '/api/v1/outline/exports',
      tool: 'exportAllCollections',
      notFound: 'Workspace not found',
      fallback: 'Failed to start workspace export',
      schema: (m) => m.exportRestSchema,
      run: (m, c, a) => m.performExport(c, undefined, a),
    },
    {
      path: '/api/v1/outline/collections/:collectionId/export',
      tool: 'exportCollection',
      notFound: 'Collection not found',
      fallback: 'Failed to start collection export',
      schema: (m) => m.exportRestSchema,
      run: (m, c, a, p) => m.performExport(c, p.collectionId, a),
    },
    {
      path: '/api/v1/outline/collections',
      tool: 'createCollection',
      status: 201,
      notFound: 'Collection not found',
      fallback: 'Failed to create collection',
      schema: (m) => m.createCollectionRestSchema,
      run: (m, c, a) => m.performCreateCollection(c, a),
    },
    {
      path: '/api/v1/outline/collections/:collectionId/archive',
      tool: 'archiveCollection',
      notFound: 'Collection not found',
      fallback: 'Failed to archive collection',
      schema: (m) => m.archiveCollectionRestSchema,
      run: (m, c, a, p) => m.performCollectionLifecycle(c, 'archive', p.collectionId, a),
    },
    {
      path: '/api/v1/outline/collections/:collectionId/restore',
      tool: 'restoreCollection',
      notFound: 'Collection not found',
      fallback: 'Failed to restore collection',
      run: (m, c, _a, p) => m.performCollectionLifecycle(c, 'restore', p.collectionId),
    },
    {
      path: '/api/v1/outline/collections/:collectionId',
      tool: 'updateCollection',
      notFound: 'Collection not found',
      fallback: 'Failed to update collection',
      schema: (m) => m.updateCollectionRestSchema,
      run: (m, c, a, p) => m.performUpdateCollection(c, p.collectionId, a),
    },
  ];

  for (const route of OUTLINE_WRITE_ROUTES) {
    app.post(route.path, requireOutlineApiKey, async (req: ApiAuthenticatedRequest, res) => {
      try {
        // See the read loop above: client resolution belongs inside the try so a
        // failed token refresh answers JSON rather than Express's HTML page.
        const client = await outlineRestClient(req, res, route.tool);
        if (!client) return;
        const ops = await import('../outline/restOps.js');
        let args: unknown = {};
        const schema = route.schema?.(ops);
        if (schema) {
          const parsed = schema.safeParse(req.body ?? {});
          if (!parsed.success) {
            res.status(400).json({ error: 'Invalid request body', issues: parsed.error.flatten() });
            return;
          }
          args = parsed.data;
        }
        const result = await route.run(ops, client, args, req.params as RouteParams);
        res.status(route.status ?? 200).json(result);
      } catch (err) {
        await sendOutlineError(res, err, route.notFound, route.fallback);
      }
    });
  }


  // =========================================================================
  // === Browserbase ===
  // =========================================================================
  //
  // Table-driven for the same reasons as the ClickUp and Outline blocks above:
  // the auth, the safeParse 400, the status branch and the error mapping live
  // once, so a later fix cannot fail to reach a copy.
  //
  // Two things are specific to this service. The REST routes drive the hosted
  // Browserbase MCP server, so they need the API KEY rather than a client for
  // the reads — both come off the same session field. And `sessionId` is always
  // a PATH parameter here, never a body field: the schemas deliberately omit it
  // so a URL and a body can never disagree about which browser to drive.

  type BrowserbaseOps = typeof import('../browserbase/restOps.js');

  /**
   * Resolve the Browserbase credential, or answer 403 and return null.
   *
   * createServiceAuth falls back to a plain Google session when the account has
   * no Browserbase connection, so auth passes and the key would go out
   * undefined. There is no refresh step to order around, unlike HubSpot and
   * Outline: a Browserbase API key does not expire.
   */
  function browserbaseRestKey(req: ApiAuthenticatedRequest, res: Response): string | null {
    const key = req.userSession?.browserbaseAccessToken;
    if (!key) {
      res.status(403).json({ error: 'No Browserbase connection found for this account. Connect Browserbase on the dashboard first.' });
      return null;
    }
    return key;
  }

  /** The connection's domain rules, or undefined (= unrestricted). */
  async function browserbaseRestRules(req: ApiAuthenticatedRequest): Promise<any | undefined> {
    const instanceId = req.userSession?.browserbaseInstanceId;
    if (!instanceId) return undefined;
    try {
      const connection = await getMcpConnectionByInstanceId(instanceId);
      return (connection?.providerTokens as any)?.accessRules ?? undefined;
    } catch {
      return undefined;
    }
  }

  interface BrowserbaseRoute {
    /** Express path. Array order IS registration order. */
    path: string;
    method: 'get' | 'post';
    /** 201 where a resource is created; 200 otherwise. */
    status?: 200 | 201;
    notFound: string;
    fallback: string;
    /** Body schema, picked out of the schema module. Omit for a body-less route. */
    schema?: (m: typeof import('../browserbase/schemas.js')) => { safeParse(v: unknown): any };
    run: (
      ctx: {
        ops: BrowserbaseOps;
        client: BrowserbaseClient;
        proxy: (name: any, args: Record<string, unknown>) => Promise<string>;
        req: ApiAuthenticatedRequest;
      },
      args: any,
      p: RouteParams,
    ) => Promise<unknown>;
    /** Text rendering for ?format=text. Reads omit it to stay JSON-only. */
    format?: (m: typeof import('../browserbase/ops.js'), result: any) => string;
  }

  const BROWSERBASE_ROUTES: ReadonlyArray<BrowserbaseRoute> = [
    // Static paths before the :sessionId ones, since array order is
    // registration order and Express would otherwise match "start" as an id.
    {
      path: '/api/v1/browserbase/sessions/start',
      method: 'post',
      status: 201,
      notFound: 'Session not found',
      fallback: 'Failed to start a browser session',
      schema: (m) => m.startRestSchema,
      run: ({ ops, client, proxy }, a) => ops.performStartSession(proxy, client, a.sessionId),
    },
    {
      path: '/api/v1/browserbase/sessions',
      method: 'get',
      notFound: 'Sessions not found',
      fallback: 'Failed to list browser sessions',
      run: ({ ops, client, req }) => ops.performListSessions(client, (req.query.status as string) || undefined),
      format: (m, r) => m.formatSessionList(r.sessions),
    },
    {
      path: '/api/v1/browserbase/sessions/:sessionId',
      method: 'get',
      notFound: 'Session not found',
      fallback: 'Failed to fetch browser session',
      run: ({ ops, client }, _a, p) => ops.performGetSession(client, p.sessionId),
      format: (m, r) => m.formatSession(r),
    },
    {
      path: '/api/v1/browserbase/sessions/:sessionId/navigate',
      method: 'post',
      notFound: 'Session not found',
      fallback: 'Failed to navigate',
      schema: (m) => m.navigateRestSchema,
      run: async ({ ops, proxy, req }, a, p) =>
        ops.performNavigate(proxy, p.sessionId, a, await browserbaseRestRules(req)),
    },
    {
      // No domain rules here, matching the MCP tool: an action names no
      // destination, so the rules bind navigate only (src/browserbase/CLAUDE.md).
      path: '/api/v1/browserbase/sessions/:sessionId/act',
      method: 'post',
      notFound: 'Session not found',
      fallback: 'Failed to perform the action',
      schema: (m) => m.actRestSchema,
      run: ({ ops, proxy }, a, p) => ops.performAct(proxy, p.sessionId, a),
    },
    {
      path: '/api/v1/browserbase/sessions/:sessionId/observe',
      method: 'post',
      notFound: 'Session not found',
      fallback: 'Failed to observe the page',
      schema: (m) => m.observeRestSchema,
      run: ({ ops, proxy }, a, p) => ops.performObserve(proxy, p.sessionId, a),
    },
    {
      path: '/api/v1/browserbase/sessions/:sessionId/extract',
      method: 'post',
      notFound: 'Session not found',
      fallback: 'Failed to extract from the page',
      schema: (m) => m.extractRestSchema,
      run: ({ ops, proxy }, a, p) => ops.performExtract(proxy, p.sessionId, a),
    },
    {
      path: '/api/v1/browserbase/sessions/:sessionId/release',
      method: 'post',
      notFound: 'Session not found',
      fallback: 'Failed to release browser session',
      run: ({ ops, client }, _a, p) => ops.performReleaseSession(client, p.sessionId),
    },
  ];

  for (const route of BROWSERBASE_ROUTES) {
    app[route.method](route.path, requireBrowserbaseApiKey, async (req: ApiAuthenticatedRequest, res) => {
      try {
        // Inside the try on purpose: resolving the client imports modules, and
        // anything thrown out there would reach Express's default handler as an
        // HTML error page — undiagnosable for a client told this API is JSON.
        const key = browserbaseRestKey(req, res);
        if (!key) return;
        const { BrowserbaseClient: Client } = await import('../browserbase/apiHelpers.js');
        const ops = await import('../browserbase/restOps.js');
        const { hostedProxyFor } = await import('../browserbase/ops.js');
        const client = new Client(key);

        let args: unknown = {};
        if (route.schema) {
          const schemas = await import('../browserbase/schemas.js');
          const parsed = route.schema(schemas).safeParse(req.body ?? {});
          if (!parsed.success) {
            res.status(400).json({ error: 'Invalid request body', issues: parsed.error.flatten() });
            return;
          }
          args = parsed.data;
        }

        const instanceId = req.userSession?.browserbaseInstanceId;
        const settings = async () => {
          if (!instanceId) return undefined;
          try { return ((await getMcpConnectionByInstanceId(instanceId))?.providerTokens as any)?.browserbaseSettings; } catch { return undefined; }
        };
        const result = await route.run(
          { ops, client, proxy: hostedProxyFor(key, settings), req },
          args,
          req.params as RouteParams,
        );

        if (route.format && negotiateFormat(req) === 'text') {
          const formatters = await import('../browserbase/ops.js');
          res.type('text/plain; charset=utf-8').send(route.format(formatters, result));
          return;
        }
        res.status(route.status ?? 200).json(result);
      } catch (err: any) {
        // A domain-rule denial is the caller's URL being out of bounds, not an
        // upstream fault — 403, so a client can tell it from a 502 and knows a
        // retry will not help.
        if (err?.name === 'BrowserbaseAccessDenied') {
          res.status(403).json({ error: err.message });
          return;
        }
        // UserError with no numeric status is input the caller can fix. This is
        // also where the proxy's "no active session" explanation lands, which is
        // the single most likely failure on this plane.
        if (err?.name === 'UserError' && typeof err?.status !== 'number') {
          res.status(400).json({ error: err.message });
          return;
        }
        // A start with no readable id: the request was fine and Browserbase
        // did not deliver, so 502 rather than the 500 sendUpstreamError would
        // collapse it to.
        if (err?.status === 502) {
          res.status(502).json({ error: err.message });
          return;
        }
        console.error(`Browserbase request failed (${route.path}):`, err);
        // No status translation needed: BrowserbaseClient sets `.status` on the
        // error, which sendUpstreamError reads directly. ClickUp's symbol-tagged
        // status is what forces a copy-onto-.code step over there.
        sendUpstreamError(res, err, { notFound: route.notFound, fallback: route.fallback });
      }
    });
  }

  // =========================================================================
  // === HubSpot ===
  // =========================================================================
  //
  /**
   * Resolve a refreshed HubSpot client, or answer 403 and return null.
   *
   * Every HubSpot route goes through this rather than `new HubSpotClient(token)`,
   * because there are two silent failures otherwise. createServiceAuth falls
   * back to a plain Google session when the account has no HubSpot connection,
   * so auth passes and the bearer would go out undefined. And OAuth access
   * tokens expire in ~30 minutes, so a connection the dashboard reports as
   * healthy 401s on every call unless maybeRefreshHubSpotToken has run — that
   * helper mutates the session in place, which is why getHubSpotClient is
   * called after it rather than before.
   */
  //
  // The client is the RULED one (src/hubspot/ruledClient.ts), opened for the
  // endpoint's MCP tool: the connection's access rules are loaded (an
  // unreadable store refuses), a write is refused on a read-only connection
  // before anything else, and every client method enforces the record rules.
  // A refusal is an AccessRuleDenied, which sendHubSpotError answers 403 with
  // the rule's own message.
  async function hubspotRestClient(
    req: ApiAuthenticatedRequest,
    res: Response,
    tool: string,
  ): Promise<HubSpotClient | null> {
    if (!req.userSession?.hubspotAccessToken) {
      res.status(403).json({ error: 'HubSpot connection required for REST. Connect via the dashboard.' });
      return null;
    }
    const { openRuledHubSpotClient } = await import('../hubspot/ruledClient.js');
    return openRuledHubSpotClient(req.userSession, tool, REST_PROVIDER_LOG);
  }

  /**
   * Error mapper for the HubSpot routes.
   *
   * Defers to sendUpstreamError for everything except the missing-scope 403,
   * which is the one failure where the token itself holds the answer the user
   * needs: every deal endpoint 403s on a connection the dashboard reports as
   * perfectly healthy until the user reconnects and re-consents, and a bare
   * "Permission denied" sends them to inspect HubSpot user permissions instead.
   * Mirrors withHubSpotClient's branch, including the best-effort granted-scope
   * lookup — `granted` is the only thing that separates "the reconnect never
   * happened" from "it happened and still did not grant the scope", and in the
   * latter case the message stops telling them to reconnect.
   */
  async function sendHubSpotError(
    req: ApiAuthenticatedRequest,
    res: Response,
    err: unknown,
    opts: { notFound: string; fallback: string },
  ): Promise<void> {
    const { sendAccessDenied } = await import('../accessRules/core.js');
    if (sendAccessDenied(res, err)) return;
    const { parseHubSpotMissingScopes, formatHubSpotScopeError } = await import('../hubspot/apiHelpers.js');
    const required = parseHubSpotMissingScopes(err);
    const token = req.userSession?.hubspotAccessToken;
    if (required && token) {
      // Never throws — returns null when the token lookup fails, which degrades
      // to the needed-only message rather than to a second error.
      const granted = await fetchHubSpotGrantedScopes(token);
      res.status(403).json({
        error: formatHubSpotScopeError(opts.fallback, required, granted),
        requiredScopes: required,
        ...(granted ? { grantedScopes: granted } : {}),
      });
      return;
    }
    sendUpstreamError(res, err, opts);
  }

  // --- HubSpot CRM search ---
  // POST /api/v1/hubspot/{companies,contacts,deals}/search - searchCompanies,
  // searchContacts, searchDeals. A read despite the POST: filters are an array
  // of {propertyName, operator, value} objects that do not fit a query string,
  // and HubSpot's own search endpoint is a POST. The body is the tool's own
  // arguments, validated with its field object. Registered BEFORE the
  // POST /<label>/:id update routes further down, or Express would read
  // "search" as a record id and run an update.
  const HUBSPOT_SEARCH_TOOLS = { companies: 'searchCompanies', contacts: 'searchContacts', deals: 'searchDeals' } as const;
  for (const label of ['companies', 'contacts', 'deals'] as const) {
    app.post(`/api/v1/hubspot/${label}/search`, requireHubSpotApiKey, async (req: ApiAuthenticatedRequest, res) => {
      try {
        const client = await hubspotRestClient(req, res, HUBSPOT_SEARCH_TOOLS[label]);
        if (!client) return;
        const hs = await import('../hubspot/server.js');
        const parsed = hs.searchObjectsRestSchema(label).safeParse(req.body ?? {});
        if (!parsed.success) {
          res.status(400).json({ error: 'Invalid request body', issues: parsed.error.flatten() });
          return;
        }
        const { result, properties } = await hs.performSearchObjects(client, label, parsed.data);
        const helpers = await import('../hubspot/apiHelpers.js');
        const { withRulesNote } = await import('../hubspot/accessRules.js');
        respondNegotiated(req, res, result, () =>
          withRulesNote(helpers.formatObjectList(result.results ?? [], label, properties), result, label, result.results?.length ?? 0));
      } catch (err: any) {
        // No query and no filter: the caller's to fix, and it carries no status.
        if (err?.name === 'UserError' && typeof err?.code !== 'number') { res.status(400).json({ error: err.message }); return; }
        console.error(`Error searching HubSpot ${label}:`, err);
        const status = hubspotPassthroughStatus(err);
        if (status) { res.status(status).json({ error: err.message || `Failed to search ${label}` }); return; }
        await sendHubSpotError(req, res, err, { notFound: `${label} not found`, fallback: `Failed to search ${label}` });
      }
    });
  }

  // --- HubSpot CRM object reads ---
  // Companies, contacts and deals are the same two reads three times over: a
  // recent-N list and a by-ID fetch, differing only in the client method, the
  // formatter and the copy. Registered from these two tables rather than six
  // near-identical handlers, the same reason the MCP side has addRecentListTool
  // and addSearchTool — and so a change to the negotiation or error contract
  // lands in one place instead of being applied five times and missed once.
  //
  // All four deal routes (these two plus companies/{id}/deals and pipelines)
  // gate on crm.objects.deals.read. A connection made before that scope entered
  // the catalog seed looks perfectly healthy and 403s here, which is exactly
  // what sendHubSpotError turns into "reconnect", naming needed vs granted
  // scopes instead of a bare permission denial.
  const HUBSPOT_RECENT_LIST_ROUTES: ReadonlyArray<{
    path: string;
    tool: string;
    label: 'companies' | 'contacts' | 'deals';
    /** Recent-N search: builds the request body and runs it against the right endpoint. */
    fetch: (helpers: any, client: HubSpotClient, limit: number) => Promise<any>;
    /** Properties to render per row. Only deals name them, so amount/stage/close date show up in a list. */
    listProperties?: (helpers: any) => string[];
    notFound: string;
    fallback: string;
  }> = [
    {
      path: '/api/v1/hubspot/companies',
      tool: 'getActiveCompanies',
      label: 'companies',
      fetch: (h, c, limit) => c.searchCompanies(h.recentCompaniesSearch(limit)),
      notFound: 'Companies not found',
      fallback: 'Failed to get active companies',
    },
    {
      path: '/api/v1/hubspot/contacts',
      tool: 'getActiveContacts',
      label: 'contacts',
      fetch: (h, c, limit) => c.searchContacts(h.recentContactsSearch(limit)),
      notFound: 'Contacts not found',
      fallback: 'Failed to get active contacts',
    },
    {
      path: '/api/v1/hubspot/deals',
      tool: 'getActiveDeals',
      label: 'deals',
      fetch: (h, c, limit) => c.searchDeals(h.recentDealsSearch(limit)),
      listProperties: h => h.DEAL_SEARCH_PROPERTIES,
      notFound: 'Deals not found',
      fallback: 'Failed to get active deals',
    },
  ];

  for (const route of HUBSPOT_RECENT_LIST_ROUTES) {
    app.get(route.path, requireHubSpotApiKey, async (req: ApiAuthenticatedRequest, res) => {
      try {
        const client = await hubspotRestClient(req, res, route.tool);
        if (!client) return;
        const helpers = await import('../hubspot/apiHelpers.js');
        const { withRulesNote } = await import('../hubspot/accessRules.js');
        // 100 is HubSpot's own search page cap; the default matches the MCP tool's.
        const result = await route.fetch(helpers, client, qint(req.query.limit, 10, { min: 1, max: 100 }));
        respondNegotiated(req, res, result, () =>
          withRulesNote(helpers.formatObjectList(result.results ?? [], route.label, route.listProperties?.(helpers)), result, route.label, result.results?.length ?? 0));
      } catch (err: any) {
        console.error(`Error on HubSpot ${route.path}:`, err);
        await sendHubSpotError(req, res, err, { notFound: route.notFound, fallback: route.fallback });
      }
    });
  }

  // ?properties=a,b narrows what HubSpot returns. HubSpot silently DROPS keys it
  // does not recognise, so the text rendering appends a note naming any that
  // never came back — otherwise "no value on this record" and "that property
  // does not exist" look identical.
  const HUBSPOT_OBJECT_ROUTES: ReadonlyArray<{
    path: string;
    tool: string;
    param: 'companyId' | 'contactId' | 'dealId';
    fetch: (client: HubSpotClient, id: string, properties?: string[]) => Promise<any>;
    format: (helpers: any, result: any) => string;
    notFound: string;
    fallback: string;
  }> = [
    {
      path: '/api/v1/hubspot/companies/:companyId',
      tool: 'getCompany',
      param: 'companyId',
      fetch: (c, id, properties) => c.getCompany(id, properties),
      format: (h, r) => h.formatCompany(r),
      notFound: 'Company not found',
      fallback: 'Failed to get company',
    },
    {
      path: '/api/v1/hubspot/contacts/:contactId',
      tool: 'getContact',
      param: 'contactId',
      fetch: (c, id, properties) => c.getContact(id, properties),
      format: (h, r) => h.formatContact(r),
      notFound: 'Contact not found',
      fallback: 'Failed to get contact',
    },
    {
      path: '/api/v1/hubspot/deals/:dealId',
      tool: 'getDeal',
      param: 'dealId',
      fetch: (c, id, properties) => c.getDeal(id, properties),
      format: (h, r) => h.formatDeal(r),
      notFound: 'Deal not found',
      fallback: 'Failed to get deal',
    },
  ];

  for (const route of HUBSPOT_OBJECT_ROUTES) {
    app.get(route.path, requireHubSpotApiKey, async (req: ApiAuthenticatedRequest, res) => {
      try {
        const client = await hubspotRestClient(req, res, route.tool);
        if (!client) return;
        const helpers = await import('../hubspot/apiHelpers.js');
        const properties = qarr(req.query.properties);
        const result = await route.fetch(client, req.params[route.param] as string, properties);
        respondNegotiated(req, res, result, () =>
          route.format(helpers, result) + helpers.missingPropertiesNote(properties, result));
      } catch (err: any) {
        console.error(`Error on HubSpot ${route.path}:`, err);
        await sendHubSpotError(req, res, err, { notFound: route.notFound, fallback: route.fallback });
      }
    });
  }

  // --- HubSpot reads ---
  // A recent-companies sweep or a company activity timeline is exactly the
  // payload this plane exists to keep out of the LLM context window. Every read
  // also answers ?format=text (or Accept: text/plain) using the MCP tool's own
  // formatter, so the two surfaces cannot word the same record differently.
  // Defaults match the MCP tools' Zod defaults on purpose — these are
  // documented as passthroughs, and a different default here would be a silent
  // divergence. `limit` is clamped at 100, HubSpot's own search page cap.

  // GET /api/v1/hubspot/companies/:companyId/activity - Notes, calls, meetings, tasks
  // Never deals — those live on the sibling route below. `omitted` is part of
  // the payload because the engagement fan-out is capped: a caller that only saw
  // the details would read a truncated timeline as the whole history.
  app.get('/api/v1/hubspot/companies/:companyId/activity', requireHubSpotApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const client = await hubspotRestClient(req, res, 'getCompanyActivity');
      if (!client) return;
      const { fetchCompanyActivity, renderCompanyActivity } = await import('../hubspot/server.js');
      const result = await fetchCompanyActivity(client, req.params.companyId as string);
      respondNegotiated(req, res, result, () => renderCompanyActivity(result));
    } catch (err: any) {
      console.error('Error fetching HubSpot company activity:', err);
      await sendHubSpotError(req, res, err, { notFound: 'Company not found', fallback: 'Failed to get company activity' });
    }
  });

  // GET /api/v1/hubspot/companies/:companyId/deals - Deals associated with a company
  // The only route from a company to its deal IDs: a company record carries
  // num_associated_deals as a plain company property, so without this the by-ID
  // deal endpoints are unreachable from a company and the dead end reads as a
  // permissions problem. `truncated` means the association scan hit its page
  // bound, so associatedCount is a floor rather than a count.
  app.get('/api/v1/hubspot/companies/:companyId/deals', requireHubSpotApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const client = await hubspotRestClient(req, res, 'getCompanyDeals');
      if (!client) return;
      const { fetchCompanyDeals, renderCompanyDeals } = await import('../hubspot/server.js');
      const result = await fetchCompanyDeals(client, {
        companyId: req.params.companyId as string,
        limit: qint(req.query.limit, 25, { min: 1, max: 500 }),
        properties: qarr(req.query.properties),
      });
      respondNegotiated(req, res, result, () => renderCompanyDeals(result));
    } catch (err: any) {
      console.error('Error fetching HubSpot company deals:', err);
      await sendHubSpotError(req, res, err, { notFound: 'Company not found', fallback: 'Failed to get company deals' });
    }
  });

  // GET /api/v1/hubspot/pipelines - Deal pipelines with their ordered stages
  // How a dealstage ID on a deal record becomes a stage name.
  app.get('/api/v1/hubspot/pipelines', requireHubSpotApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const client = await hubspotRestClient(req, res, 'listPipelines');
      if (!client) return;
      const objectType = qstr(req.query.objectType, 'deals');
      if (objectType !== 'deals' && objectType !== 'tickets') {
        res.status(400).json({ error: "objectType must be 'deals' or 'tickets'" });
        return;
      }
      const { formatPipelines } = await import('../hubspot/apiHelpers.js');
      const { withRulesNote } = await import('../hubspot/accessRules.js');
      const result = objectType === 'deals' ? await client.listDealPipelines() : await client.listPipelines(objectType);
      const kind = objectType === 'deals' ? 'deal' : 'ticket';
      respondNegotiated(req, res, result, () =>
        withRulesNote(formatPipelines(result.results ?? [], kind), result, `${kind} pipelines`, result.results?.length ?? 0));
    } catch (err: any) {
      console.error('Error listing HubSpot pipelines:', err);
      await sendHubSpotError(req, res, err, { notFound: 'Pipelines not found', fallback: 'Failed to list pipelines' });
    }
  });

  // GET /api/v1/hubspot/tickets/search - Tickets by open/closed state, pipeline, stage, text, last change
  app.get('/api/v1/hubspot/tickets/search', requireHubSpotApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const client = await hubspotRestClient(req, res, 'searchTickets');
      if (!client) return;
      // A repeated ?pipelineId=0&pipelineId=1 arrives as an array, which qstr
      // drops to '': the filter would vanish and tickets from every pipeline
      // come back. Refused by name instead.
      const nonScalar = ['state', 'pipelineId', 'stageId', 'q', 'modifiedAfter', 'limit', 'after']
        .filter((k) => req.query[k] !== undefined && typeof req.query[k] !== 'string');
      if (nonScalar.length) {
        res.status(400).json({ error: `Query parameter(s) ${nonScalar.join(', ')} must be given exactly once, as a plain value.` });
        return;
      }
      const { searchTicketsSchema, fetchTicketsSearch } = await import('../hubspot/server.js');
      const parsed = searchTicketsSchema.safeParse({
        state: qstr(req.query.state) || undefined,
        pipelineId: qstr(req.query.pipelineId) || undefined,
        stageId: qstr(req.query.stageId) || undefined,
        query: qstr(req.query.q) || undefined,
        modifiedAfter: qstr(req.query.modifiedAfter) || undefined,
        limit: req.query.limit !== undefined ? qint(req.query.limit, 25, { min: 1, max: 100 }) : undefined,
        after: qstr(req.query.after) || undefined,
      });
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid query', issues: parsed.error.flatten() });
        return;
      }
      const { renderTickets } = await import('../hubspot/server.js');
      const result = await fetchTicketsSearch(client, parsed.data);
      respondNegotiated(req, res, result, () => renderTickets(result));
    } catch (err: any) {
      console.error('Error searching HubSpot tickets:', err);
      if (err?.name === 'UserError' && typeof err?.code !== 'number') { res.status(400).json({ error: err.message }); return; }
      const status = hubspotPassthroughStatus(err);
      if (status) { res.status(status).json({ error: err.message || 'Failed to search tickets' }); return; }
      await sendHubSpotError(req, res, err, { notFound: 'Tickets not found', fallback: 'Failed to search tickets' });
    }
  });

  // GET /api/v1/hubspot/users and /teams - Account users and teams (settings.users.read / .teams.read)
  app.get('/api/v1/hubspot/users', requireHubSpotApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const client = await hubspotRestClient(req, res, 'listUsers');
      if (!client) return;
      const { formatUsers } = await import('../hubspot/apiHelpers.js');
      const result = await client.listUsers({ limit: qint(req.query.limit, 100, { min: 1, max: 100 }), after: qstr(req.query.after) || undefined });
      respondNegotiated(req, res, result, () => formatUsers(result.results ?? [], result.paging?.next?.after));
    } catch (err: any) {
      console.error('Error listing HubSpot users:', err);
      await sendHubSpotError(req, res, err, { notFound: 'Users not found', fallback: 'Failed to list users' });
    }
  });

  app.get('/api/v1/hubspot/teams', requireHubSpotApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const client = await hubspotRestClient(req, res, 'listTeams');
      if (!client) return;
      const { formatTeams } = await import('../hubspot/apiHelpers.js');
      const result = await client.listTeams();
      respondNegotiated(req, res, result, () => formatTeams(result.results ?? []));
    } catch (err: any) {
      console.error('Error listing HubSpot teams:', err);
      await sendHubSpotError(req, res, err, { notFound: 'Teams not found', fallback: 'Failed to list teams' });
    }
  });

  // GET /api/v1/hubspot/conversations - Recent threads with their messages
  // One upstream call per thread on top of the list, so ?limit is the cost knob.
  app.get('/api/v1/hubspot/conversations', requireHubSpotApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const client = await hubspotRestClient(req, res, 'getRecentConversations');
      if (!client) return;
      const { formatThreads } = await import('../hubspot/apiHelpers.js');
      const { fetchRecentConversations } = await import('../hubspot/server.js');
      const result = await fetchRecentConversations(client, {
        limit: qint(req.query.limit, 10, { min: 1, max: 100 }),
        after: qstr(req.query.after) || undefined,
      });
      respondNegotiated(req, res, result, () => formatThreads(result.threads, result.nextAfter));
    } catch (err: any) {
      console.error('Error listing HubSpot conversations:', err);
      await sendHubSpotError(req, res, err, { notFound: 'Conversations not found', fallback: 'Failed to get recent conversations' });
    }
  });

  // GET /api/v1/hubspot/tickets - Tickets by criteria
  // criteria=default is "closed or last-modified within the last day";
  // criteria=Closed filters on the pipeline stage. The date filters go upstream
  // as epoch MILLISECONDS — HubSpot's search API 400s on ISO-8601, which is why
  // this is never built from a date string here.
  app.get('/api/v1/hubspot/tickets', requireHubSpotApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const client = await hubspotRestClient(req, res, 'getTickets');
      if (!client) return;
      const criteria = qstr(req.query.criteria, 'default');
      if (criteria !== 'default' && criteria !== 'Closed') {
        res.status(400).json({ error: "criteria must be 'default' or 'Closed'" });
        return;
      }
      const { fetchTickets, renderTickets } = await import('../hubspot/server.js');
      const result = await fetchTickets(client, {
        criteria,
        limit: qint(req.query.limit, 50, { min: 1, max: 100 }),
        // Both caps are derived, not picked. searchTickets sleeps
        // retryDelay * 2^(n-1) seconds before retry n, so the total sleep is
        // retryDelay * (2^maxRetries - 1) — and each of the maxRetries + 1
        // attempts can itself burn HubSpot's 30s REQUEST_TIMEOUT_MS. At the
        // MCP tool's own bounds (which are unbounded) a caller could ask for
        // 30 * (2^10 - 1) seconds, i.e. ~8.5 HOURS, of an open socket and an
        // async context, still hammering the endpoint long after the client
        // and any proxy in front of us gave up — and doing it during exactly
        // the rate limiting that triggered the retries. 3 and 2 keep the
        // worst case at 2 * (2^3 - 1) = 14s of sleep plus 4 * 30s of request
        // timeout, which fits inside a normal HTTP deadline. The MCP tool is
        // left alone: FastMCP cancels its own calls, and an LLM session has
        // no socket to strand.
        maxRetries: qint(req.query.maxRetries, 3, { min: 0, max: 3 }),
        retryDelay: qint(req.query.retryDelay, 1, { min: 0, max: 2 }),
      });
      respondNegotiated(req, res, result, () => renderTickets(result));
    } catch (err: any) {
      console.error('Error listing HubSpot tickets:', err);
      await sendHubSpotError(req, res, err, { notFound: 'Tickets not found', fallback: 'Failed to get tickets' });
    }
  });

  // GET /api/v1/hubspot/tickets/:ticketId/conversation-threads
  app.get('/api/v1/hubspot/tickets/:ticketId/conversation-threads', requireHubSpotApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const client = await hubspotRestClient(req, res, 'getTicketConversationThreads');
      if (!client) return;
      const { formatThreads } = await import('../hubspot/apiHelpers.js');
      const { fetchTicketConversationThreads } = await import('../hubspot/server.js');
      const result = await fetchTicketConversationThreads(client, req.params.ticketId as string);
      respondNegotiated(req, res, result, () => formatThreads(result.threads));
    } catch (err: any) {
      console.error('Error fetching HubSpot ticket threads:', err);
      await sendHubSpotError(req, res, err, { notFound: 'Ticket not found', fallback: 'Failed to get ticket conversation threads' });
    }
  });

  // GET /api/v1/hubspot/properties/:objectType/:propertyName - One property definition
  app.get('/api/v1/hubspot/properties/:objectType/:propertyName', requireHubSpotApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const objectType = req.params.objectType as string;
      if (objectType !== 'companies' && objectType !== 'contacts' && objectType !== 'deals') {
        res.status(400).json({ error: 'objectType must be companies, contacts or deals' });
        return;
      }
      const client = await hubspotRestClient(req, res, 'getProperty');
      if (!client) return;
      const { formatProperty } = await import('../hubspot/apiHelpers.js');
      const result = await client.getProperty(objectType, req.params.propertyName as string);
      respondNegotiated(req, res, result, () => formatProperty(result));
    } catch (err: any) {
      console.error('Error fetching HubSpot property:', err);
      await sendHubSpotError(req, res, err, { notFound: 'Property not found', fallback: 'Failed to get property' });
    }
  });

  // --- HubSpot writes ---
  // Bodies are validated with the MCP tools' own exported Zod schemas, not
  // hand-rolled `if (!field)` checks: REST bypasses FastMCP's Zod layer, and
  // reusing the schema is the only thing keeping the two surfaces in step.
  //
  // These widen what the PERMANENT dashboard API key can do — it reaches the
  // same createServiceAuth gate as the reads, so a key that could only read
  // HubSpot yesterday can now write CRM records and timeline activities.
  //
  // Responses are JSON only. The `created` flag and the association outcome are
  // the parts a curl pipeline needs, and both are better as fields than as
  // prose, so there is deliberately no ?format=text on the writes.

  // POST /api/v1/hubspot/companies - Create a company (deduped by name)
  app.post('/api/v1/hubspot/companies', requireHubSpotApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const client = await hubspotRestClient(req, res, 'createCompany');
      if (!client) return;
      const { createCompanySchema, performCreateCompany } = await import('../hubspot/server.js');
      const parsed = createCompanySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid request body', issues: parsed.error.flatten() });
        return;
      }
      // created:false means a company of that name already existed and NOTHING
      // was written — the same no-op the MCP tool performs. 200 vs 201 says so
      // too, but the flag is what survives a `jq` that only reads the body.
      const { created, company } = await performCreateCompany(client, parsed.data);
      res.status(created ? 201 : 200).json({ created, company });
    } catch (err: any) {
      console.error('Error creating HubSpot company:', err);
      await sendHubSpotError(req, res, err, { notFound: 'Company not found', fallback: 'Failed to create company' });
    }
  });

  // POST /api/v1/hubspot/contacts - Create a contact (deduped by name + company)
  app.post('/api/v1/hubspot/contacts', requireHubSpotApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const client = await hubspotRestClient(req, res, 'createContact');
      if (!client) return;
      const { createContactSchema, performCreateContact } = await import('../hubspot/server.js');
      const parsed = createContactSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid request body', issues: parsed.error.flatten() });
        return;
      }
      const { created, contact } = await performCreateContact(client, parsed.data);
      res.status(created ? 201 : 200).json({ created, contact });
    } catch (err: any) {
      console.error('Error creating HubSpot contact:', err);
      await sendHubSpotError(req, res, err, { notFound: 'Contact not found', fallback: 'Failed to create contact' });
    }
  });

  // POST /api/v1/hubspot/deals - Create a deal
  // No dedupe step: deals are not uniquely named, so every call creates one.
  // Not idempotent — a retried curl makes a second deal.
  app.post('/api/v1/hubspot/deals', requireHubSpotApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const client = await hubspotRestClient(req, res, 'createDeal');
      if (!client) return;
      const { createDealSchema } = await import('../hubspot/server.js');
      const parsed = createDealSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid request body', issues: parsed.error.flatten() });
        return;
      }
      // Caller properties first so the canonical dealname always wins over a
      // stray properties.dealname — the same ordering opCreateDeal uses.
      const deal = await client.createDeal({ ...(parsed.data.properties ?? {}), dealname: parsed.data.dealname });
      res.status(201).json({ created: true, deal });
    } catch (err: any) {
      console.error('Error creating HubSpot deal:', err);
      await sendHubSpotError(req, res, err, { notFound: 'Pipeline or stage not found', fallback: 'Failed to create deal' });
    }
  });

  // Notes, tasks, calls and meetings share one handler: the only differences are the
  // engagement type, the schema, and which properties the body maps onto. Each
  // is registered from the table below so the two-step create-then-associate
  // contract — and the honesty about a failed association — lives in one place.
  const HUBSPOT_ENGAGEMENT_ROUTES: ReadonlyArray<{
    path: string;
    tool: string;
    type: 'notes' | 'tasks' | 'calls' | 'meetings' | 'emails';
    label: string;
    schemaName: 'createNoteSchema' | 'createTaskSchema' | 'logCallSchema' | 'logMeetingSchema' | 'logEmailSchema';
    properties: (args: any, hubspot: typeof import('../hubspot/server.js')) => Record<string, unknown>;
    fallback: string;
  }> = [
    {
      path: '/api/v1/hubspot/notes',
      tool: 'createNote',
      type: 'notes',
      label: 'note',
      schemaName: 'createNoteSchema',
      properties: a => ({ hs_note_body: a.body }),
      fallback: 'Failed to create note',
    },
    {
      path: '/api/v1/hubspot/tasks',
      tool: 'createTask',
      type: 'tasks',
      label: 'task',
      schemaName: 'createTaskSchema',
      properties: (a, hubspot) => hubspot.taskProperties(a),
      fallback: 'Failed to create task',
    },
    {
      path: '/api/v1/hubspot/calls',
      tool: 'logCall',
      type: 'calls',
      label: 'call',
      schemaName: 'logCallSchema',
      properties: a => compactRecord({
        hs_call_title: a.title,
        hs_call_body: a.body,
        hs_call_duration: a.durationMs,
        hs_call_direction: a.direction,
      }),
      fallback: 'Failed to log call',
    },
    {
      path: '/api/v1/hubspot/meetings',
      tool: 'logMeeting',
      type: 'meetings',
      label: 'meeting',
      schemaName: 'logMeetingSchema',
      properties: a => compactRecord({
        hs_meeting_title: a.title,
        hs_meeting_body: a.body,
        hs_meeting_start_time: a.startTime,
        hs_meeting_end_time: a.endTime,
      }),
      fallback: 'Failed to log meeting',
    },
    {
      // Records an email on the timeline; nothing is sent.
      path: '/api/v1/hubspot/emails',
      tool: 'logEmail',
      type: 'emails',
      label: 'email',
      schemaName: 'logEmailSchema',
      properties: (a, hubspot) => hubspot.emailProperties(a),
      fallback: 'Failed to log email',
    },
  ];

  for (const route of HUBSPOT_ENGAGEMENT_ROUTES) {
    app.post(route.path, requireHubSpotApiKey, async (req: ApiAuthenticatedRequest, res) => {
      try {
        const client = await hubspotRestClient(req, res, route.tool);
        if (!client) return;
        const hubspot = await import('../hubspot/server.js');
        const parsed = hubspot[route.schemaName].safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({ error: 'Invalid request body', issues: parsed.error.flatten() });
          return;
        }
        const args = parsed.data as any;
        const result = await hubspot.performCreateEngagement(
          client,
          route.type,
          route.label,
          route.properties(args, hubspot),
          args,
        );
        // 201 even when the association failed: the engagement WAS created, and
        // reporting otherwise would leave the caller believing they can retry
        // cleanly. `association.attached === false` is the orphan signal — the
        // record exists but sits on no timeline until it is associated.
        res.status(201).json(result);
      } catch (err: any) {
        console.error(`Error on HubSpot ${route.path}:`, err);
        await sendHubSpotError(req, res, err, { notFound: 'Record to associate not found', fallback: route.fallback });
      }
    });
  }

  // The HubSpot updates, property writes and engagement delete, from the table
  // in src/hubspot/restRoutes.ts. The module is imported here, once per request
  // and not at startup, because src/hubspot/server.ts constructs an MCP server.
  for (const route of HUBSPOT_WRITE_ROUTES) {
    app.post(route.path, requireHubSpotApiKey, async (req: ApiAuthenticatedRequest, res) => {
      try {
        const client = await hubspotRestClient(req, res, route.tool);
        if (!client) return;
        const hubspot = await import('../hubspot/server.js');
        const parsed = route.schema(hubspot).safeParse(hubspotWriteArgs(route, req));
        if (!parsed.success) {
          res.status(400).json({ error: 'Invalid request body', issues: parsed.error.flatten() });
          return;
        }
        const result = await route.run(hubspot, client, parsed.data);
        res.status(result.status).json(result.body);
      } catch (err: any) {
        console.error(`Error in HubSpot ${route.tool}:`, err);
        // Our own refusals (e.g. a deal stage without probability) are the caller's to fix.
        if (err?.name === 'UserError' && typeof err?.code !== 'number') { res.status(400).json({ error: err.message }); return; }
        const status = hubspotPassthroughStatus(err);
        if (status) { res.status(status).json({ error: err.message || route.fallback }); return; }
        await sendHubSpotError(req, res, err, { notFound: route.notFound, fallback: route.fallback });
      }
    });
  }


  // =========================================================================
  // === Redmine ===
  // =========================================================================
  //
  /**
   * Resolve a refreshed Redmine client, or answer 403 and return null.
   *
   * Redmine is self-hosted, so a connection carries three things a Google
   * session has no slot for — the instance URL, the credential, and which of the
   * two auth headers it goes in — and all three are settled before a client is
   * built. The base-URL check has no fallback on purpose: there is no
   * api.redmine.com, so guessing a host would send the credential somewhere the
   * user never named.
   *
   * The client comes back wrapped in the connection's access rules
   * (src/redmine/accessRules.ts), the same wrapper the MCP tools get. `tool`
   * names the MCP tool a route mirrors: a write is refused on a read-only
   * connection here, before the token refresh or anything else reaches Redmine.
   * Rules that cannot be read throw AccessRuleDenied, which sendRedmineError
   * answers 403.
   */
  async function redmineRestClient(
    req: ApiAuthenticatedRequest,
    res: Response,
    tool?: string,
  ): Promise<RedmineClient | null> {
    const session = req.userSession;
    if (!session?.redmineAccessToken) {
      res.status(403).json({ error: 'Redmine connection required for REST. Connect via the dashboard.' });
      return null;
    }
    if (!session.redmineBaseUrl) {
      res.status(403).json({ error: 'Redmine connection is missing its instance URL. Reconnect from the dashboard and enter your Redmine URL.' });
      return null;
    }
    const rulesMod = await import('../redmine/accessRules.js');
    const { assertWriteAllowed } = await import('../accessRules/core.js');
    const rules = await rulesMod.redmineRulesFor(session);
    if (tool && rulesMod.REDMINE_TOOL_ACCESS[tool] === 'write') assertWriteAllowed(rules, rulesMod.REDMINE_RULES_LABEL, tool);
    const { maybeRefreshRedmineToken, getRedmineClient } = await import('../redmine/apiHelpers.js');
    // Doorkeeper expires access tokens in ~2h AND rotates the refresh token on
    // use. The helper is single-flight per connection precisely so two
    // concurrent REST calls cannot race to spend the same rotating refresh
    // token, which would kill the connection on the call after next.
    await maybeRefreshRedmineToken(session, REST_PROVIDER_LOG);
    return rulesMod.ruleRedmineClient(getRedmineClient(session), rules, session.instanceId);
  }

  /**
   * Error mapper for the Redmine routes.
   *
   * Not sendUpstreamError, because for Redmine the bare status is misleading in
   * three ways the MCP surface already handles and a curl caller needs just as
   * much: 403 means an administrator switched the REST API off about as often as
   * it means a missing permission, 422 carries Redmine's own `{"errors":[...]}`
   * validation list that a generic 500 would bury, and an unreachable
   * self-hosted instance throws with no status at all — undici reports every one
   * of those as the bare string "fetch failed". The message text comes from
   * mapRedmineError so the two surfaces cannot word the same failure
   * differently; it signals by throwing a UserError rather than returning, which
   * is what the try/catch here is reading.
   */
  async function sendRedmineError(
    res: Response,
    err: unknown,
    opts: { fallback: string; adminOnly?: boolean; permission?: string; baseUrl?: string },
  ): Promise<void> {
    // The connection's own access rules: 403 with the rule's message, which
    // names the rule to edit, never Redmine's "permission or disabled API" text.
    const { sendAccessDenied } = await import('../accessRules/core.js');
    if (sendAccessDenied(res, err)) return;
    const { mapRedmineError } = await import('../redmine/apiHelpers.js');
    let message = opts.fallback;
    try {
      mapRedmineError(
        opts.fallback,
        err,
        REST_PROVIDER_LOG,
        { adminOnly: opts.adminOnly, permission: opts.permission },
        opts.baseUrl || 'the Redmine instance',
      );
    } catch (mapped: any) {
      if (typeof mapped?.message === 'string' && mapped.message) message = mapped.message;
    }
    const upstream = typeof (err as any)?.status === 'number' ? (err as any).status : undefined;
    // An upstream 401 is deliberately NOT echoed as a 401. On this plane a 401
    // means "your REST bearer is bad", so a client that saw one would go re-mint
    // a bearer when the real problem is the stored Redmine credential. 502 plus
    // the mapped message ("Redmine rejected the credential. Reconnect from the
    // dashboard.") says what actually happened. A missing status is the same
    // class of thing — the instance was never reached.
    res.status(upstream && upstream !== 401 ? upstream : 502).json({ error: message });
  }

  /** 400 for a query string the tool's own schema rejects. */
  function sendInvalidQuery(res: Response, issues: unknown): void {
    res.status(400).json({ error: 'Invalid query parameters', issues });
  }

  // --- Redmine reads ---
  // Query params are validated with the MCP tools' own Zod schemas rather than
  // passed through. That is not ceremony here: Redmine DROPS a filter it does
  // not recognise and caps `limit` at 100 server-side without saying so, so an
  // unvalidated query fails open — a bad tracker ID or an out-of-range limit
  // returns a plausible-looking wrong page instead of an error. The schemas also
  // give the query builders their exact types, so the camelCase-to-filter
  // mapping is never re-derived here.
  //
  // Lists answer { items, page } where page carries total_count / offset /
  // limit. Follow `page` before treating a list as complete.

  // GET /api/v1/redmine/issues - Search and filter issues
  app.get('/api/v1/redmine/issues', requireRedmineApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const client = await redmineRestClient(req, res);
      if (!client) return;
      const { listIssuesSchema } = await import('../redmine/schemas.js');
      const { issueListQuery } = await import('../redmine/ops.js');
      const { formatIssueList, REDMINE_MAX_LIMIT } = await import('../redmine/apiHelpers.js');
      // Fail closed on an unusable cf_ key rather than dropping it. Express
      // turns a repeated ?cf_3=a&cf_3=b into an array, and an absent filter
      // makes Redmine return MORE rows — so a silent drop here would hand back
      // a wider result set than the caller asked for and look like a match.
      const customFields = redmineCustomFieldFilters(req.query as Record<string, unknown>);
      if (customFields.invalidKeys.length > 0) {
        res.status(400).json({
          error:
            `Custom-field filter${customFields.invalidKeys.length > 1 ? 's' : ''} ` +
            `${customFields.invalidKeys.join(', ')} must be given once with a single value. ` +
            'Redmine takes multiple values as one comma-joined parameter, e.g. ?cf_3=a,b.',
          invalidKeys: customFields.invalidKeys,
        });
        return;
      }
      const parsed = listIssuesSchema.safeParse({
        projectId: qstr(req.query.projectId) || undefined,
        subprojectId: qstr(req.query.subprojectId) || undefined,
        trackerId: qoptint(req.query.trackerId),
        statusId: qstr(req.query.statusId) || undefined,
        assignedToId: qstr(req.query.assignedToId) || undefined,
        authorId: qstr(req.query.authorId) || undefined,
        parentId: qoptint(req.query.parentId),
        issueIds: qarr(req.query.issueIds)?.map(Number),
        subject: qstr(req.query.subject) || undefined,
        createdOn: qstr(req.query.createdOn) || undefined,
        updatedOn: qstr(req.query.updatedOn) || undefined,
        customFields: customFields.filters,
        sort: qstr(req.query.sort) || undefined,
        include: qarr(req.query.include),
        offset: qint(req.query.offset, 0, { min: 0 }),
        limit: qint(req.query.limit, 25, { min: 1, max: REDMINE_MAX_LIMIT }),
      });
      if (!parsed.success) { sendInvalidQuery(res, parsed.error.flatten()); return; }
      const result = await client.listIssues(issueListQuery(parsed.data));
      respondNegotiated(req, res, result, () => formatIssueList(result.items, result.page));
    } catch (err: any) {
      console.error('Error listing Redmine issues:', err);
      await sendRedmineError(res, err, { fallback: 'Failed to list issues', permission: 'view_issues', baseUrl: req.userSession?.redmineBaseUrl });
    }
  });

  // --- Redmine single-record reads ---
  // Seven routes with one shape: coerce the path params (plus ?include where the
  // resource supports it), validate with the MCP tool's own schema, fetch, 404 a
  // missing record, render. Registered from a table rather than seven copies of
  // that skeleton so the validation and error contract lands once — the same
  // reason the HubSpot object reads above and PF_LOOKUP_ROUTES below are tables.
  //
  // ORDER IS LOAD-BEARING FOR ONE PAIR. `/users/current` and `/users/:userId`
  // are both a single segment under /users, so Express matches whichever was
  // registered first — `current` must stay above the by-ID row or it is read as
  // a user ID. Everywhere else the segment counts differ and order is free.
  const REDMINE_RECORD_ROUTES: ReadonlyArray<{
    path: string;
    /** Build the tool's args from the request, so the schema validates exactly what the MCP tool would. */
    args: (req: ApiAuthenticatedRequest) => Record<string, unknown>;
    /**
     * Schema to validate against, named rather than imported so the table stays
     * a literal. A union, not `string`: it makes a typo a typecheck failure
     * instead of an `undefined.safeParse` TypeError that would surface as a 502
     * the first time someone hit the route.
     */
    schemaName:
      | 'getIssueSchema'
      | 'getCurrentUserSchema'
      | 'getUserSchema'
      | 'getProjectSchema'
      | 'getWikiPageSchema'
      | 'getVersionSchema'
      | 'getTimeEntrySchema';
    fetch: (client: RedmineClient, args: any) => Promise<any>;
    /** Key Redmine wraps the record in. Absent means "not found", which is a 404. */
    envelopeKey: string;
    format: (helpers: any, record: any, args: any) => string;
    notFound: string;
    fallback: string;
    permission?: string;
  }> = [
    {
      path: '/api/v1/redmine/issues/:issueId',
      // ?include=journals is the comment history; allowed_statuses is the set of
      // statuses this issue can legally move to.
      args: req => ({ issueId: req.params.issueId as string, include: qarr(req.query.include) }),
      schemaName: 'getIssueSchema',
      fetch: (c, a) => c.getIssue(a.issueId, a.include),
      envelopeKey: 'issue',
      format: (h, record) => h.formatIssue(record),
      notFound: 'Issue not found',
      fallback: 'Failed to fetch issue',
      permission: 'view_issues',
    },
    {
      // Must precede /users/:userId — see the note above.
      path: '/api/v1/redmine/users/current',
      args: req => ({ include: qarr(req.query.include) }),
      schemaName: 'getCurrentUserSchema',
      fetch: (c, a) => c.getCurrentUser(a.include),
      envelopeKey: 'user',
      format: (h, record, a) => h.formatUser(record, a.include),
      notFound: 'Current user not found',
      fallback: 'Failed to fetch the current user',
    },
    {
      path: '/api/v1/redmine/users/:userId',
      args: req => ({ userId: req.params.userId as string, include: qarr(req.query.include) }),
      schemaName: 'getUserSchema',
      fetch: (c, a) => c.getUser(a.userId, a.include),
      envelopeKey: 'user',
      format: (h, record, a) => h.formatUser(record, a.include),
      notFound: 'User not found',
      fallback: 'Failed to fetch user',
    },
    {
      // projectId takes the numeric ID or the URL identifier, as everywhere else.
      path: '/api/v1/redmine/projects/:projectId',
      args: req => ({ projectId: req.params.projectId as string, include: qarr(req.query.include) }),
      schemaName: 'getProjectSchema',
      fetch: (c, a) => c.getProject(a.projectId, a.include),
      envelopeKey: 'project',
      format: (h, record, a) => h.formatProject(record, a.include),
      notFound: 'Project not found',
      fallback: 'Failed to fetch project',
    },
    {
      // `title` is the page title exactly as listWikiPages reports it, not a
      // slug — Redmine matches on the title. ?version fetches a revision.
      path: '/api/v1/redmine/projects/:projectId/wiki/:title',
      args: req => ({
        projectId: req.params.projectId as string,
        title: req.params.title as string,
        version: qoptint(req.query.version),
      }),
      schemaName: 'getWikiPageSchema',
      fetch: (c, a) => c.getWikiPage(a.projectId, a.title, a.version),
      envelopeKey: 'wiki_page',
      format: (h, record) => h.formatWikiPage(record),
      notFound: 'Wiki page not found',
      fallback: 'Failed to fetch wiki page',
      permission: 'view_wiki_pages',
    },
    {
      path: '/api/v1/redmine/versions/:versionId',
      args: req => ({ versionId: req.params.versionId as string }),
      schemaName: 'getVersionSchema',
      fetch: (c, a) => c.getVersion(a.versionId),
      envelopeKey: 'version',
      format: (h, record) => h.formatVersion(record),
      notFound: 'Version not found',
      fallback: 'Failed to fetch version',
    },
    {
      path: '/api/v1/redmine/time-entries/:timeEntryId',
      args: req => ({ timeEntryId: req.params.timeEntryId as string }),
      schemaName: 'getTimeEntrySchema',
      fetch: (c, a) => c.getTimeEntry(a.timeEntryId),
      envelopeKey: 'time_entry',
      format: (h, record) => h.formatTimeEntry(record),
      notFound: 'Time entry not found',
      fallback: 'Failed to fetch time entry',
      permission: 'view_time_entries',
    },
  ];

  for (const route of REDMINE_RECORD_ROUTES) {
    app.get(route.path, requireRedmineApiKey, async (req: ApiAuthenticatedRequest, res) => {
      try {
        const client = await redmineRestClient(req, res);
        if (!client) return;
        const schemas = await import('../redmine/schemas.js');
        const helpers = await import('../redmine/apiHelpers.js');
        const schema = (schemas as Record<string, any>)[route.schemaName];
        const parsed = schema.safeParse(route.args(req));
        if (!parsed.success) { sendInvalidQuery(res, parsed.error.flatten()); return; }
        const result = await route.fetch(client, parsed.data);
        const record = result?.[route.envelopeKey];
        if (!record) { res.status(404).json({ error: route.notFound }); return; }
        respondNegotiated(req, res, result, () => route.format(helpers, record, parsed.data));
      } catch (err: any) {
        console.error(`Error on Redmine ${route.path}:`, err);
        await sendRedmineError(res, err, {
          fallback: route.fallback,
          permission: route.permission,
          baseUrl: req.userSession?.redmineBaseUrl,
        });
      }
    });
  }

  // GET /api/v1/redmine/issues/:issueId/relations - blocks, precedes, duplicates, ...
  app.get('/api/v1/redmine/issues/:issueId/relations', requireRedmineApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const client = await redmineRestClient(req, res);
      if (!client) return;
      const { formatRelationList } = await import('../redmine/apiHelpers.js');
      const result = await client.listIssueRelations(req.params.issueId as string);
      respondNegotiated(req, res, result, () => formatRelationList(result.items, result.page));
    } catch (err: any) {
      console.error('Error listing Redmine issue relations:', err);
      await sendRedmineError(res, err, { fallback: 'Failed to list issue relations', permission: 'view_issues', baseUrl: req.userSession?.redmineBaseUrl });
    }
  });

  // GET /api/v1/redmine/projects - Projects visible to the connected account
  app.get('/api/v1/redmine/projects', requireRedmineApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const client = await redmineRestClient(req, res);
      if (!client) return;
      const { listProjectsSchema } = await import('../redmine/schemas.js');
      const { projectListQuery } = await import('../redmine/ops.js');
      const { formatProjectList, REDMINE_MAX_LIMIT } = await import('../redmine/apiHelpers.js');
      const parsed = listProjectsSchema.safeParse({
        include: qarr(req.query.include),
        offset: qint(req.query.offset, 0, { min: 0 }),
        limit: qint(req.query.limit, 25, { min: 1, max: REDMINE_MAX_LIMIT }),
      });
      if (!parsed.success) { sendInvalidQuery(res, parsed.error.flatten()); return; }
      const result = await client.listProjects(projectListQuery(parsed.data));
      respondNegotiated(req, res, result, () => formatProjectList(result.items, result.page, parsed.data.include));
    } catch (err: any) {
      console.error('Error listing Redmine projects:', err);
      await sendRedmineError(res, err, { fallback: 'Failed to list projects', baseUrl: req.userSession?.redmineBaseUrl });
    }
  });

  // GET /api/v1/redmine/users - All users (administrator-only upstream)
  app.get('/api/v1/redmine/users', requireRedmineApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const client = await redmineRestClient(req, res);
      if (!client) return;
      const { listUsersSchema } = await import('../redmine/schemas.js');
      const { userListQuery } = await import('../redmine/ops.js');
      const { formatUserList, REDMINE_MAX_LIMIT } = await import('../redmine/apiHelpers.js');
      const parsed = listUsersSchema.safeParse({
        status: qstr(req.query.status) || undefined,
        name: qstr(req.query.name) || undefined,
        groupId: qoptint(req.query.groupId),
        offset: qint(req.query.offset, 0, { min: 0 }),
        limit: qint(req.query.limit, 25, { min: 1, max: REDMINE_MAX_LIMIT }),
      });
      if (!parsed.success) { sendInvalidQuery(res, parsed.error.flatten()); return; }
      const result = await client.listUsers(userListQuery(parsed.data));
      respondNegotiated(req, res, result, () => formatUserList(result.items, result.page));
    } catch (err: any) {
      console.error('Error listing Redmine users:', err);
      // adminOnly: Redmine answers 403 for both "not an administrator" and "no
      // permission on this project", and the generic wording sends people to
      // check project rights they cannot change.
      await sendRedmineError(res, err, { fallback: 'Failed to list users', adminOnly: true, baseUrl: req.userSession?.redmineBaseUrl });
    }
  });

  // GET /api/v1/redmine/time-entries - Logged time
  //
  // `?allPages=true` is the only way to get an hours total that is actually a
  // total: Redmine caps `limit` at 100, so a sum over one response is wrong by
  // whatever did not fit. It also reaches the per-project fallback, which
  // matters because `/time_entries.json` is a single route and has been seen
  // broken on its own (a proxy rule bouncing it to the sign-in page) on an
  // instance where every other endpoint answered fine.
  //
  // The JSON shape differs by design between the two modes. One page answers
  // `{ items, page }` as every other list route does; a full scan answers
  // `{ items, scan }` with NO `page`, because there is no window to report and
  // echoing one would invite a client to page a set already exhausted. `scan`
  // is what says whether the number is a total or a floor.
  app.get('/api/v1/redmine/time-entries', requireRedmineApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const client = await redmineRestClient(req, res);
      if (!client) return;
      const { listTimeEntriesSchema } = await import('../redmine/schemas.js');
      const { listTimeEntriesPage, projectRouteNotes, scanTimeEntries } = await import('../redmine/ops.js');
      const { formatTimeEntryList, REDMINE_MAX_LIMIT } = await import('../redmine/apiHelpers.js');
      const parsed = listTimeEntriesSchema.safeParse({
        projectId: qstr(req.query.projectId) || undefined,
        issueId: qstr(req.query.issueId) || undefined,
        userId: qstr(req.query.userId) || undefined,
        activityId: qstr(req.query.activityId) || undefined,
        spentOn: qstr(req.query.spentOn) || undefined,
        from: qstr(req.query.from) || undefined,
        to: qstr(req.query.to) || undefined,
        offset: qint(req.query.offset, 0, { min: 0 }),
        limit: qint(req.query.limit, 25, { min: 1, max: REDMINE_MAX_LIMIT }),
        allPages: qflag(req.query.allPages),
      });
      if (!parsed.success) { sendInvalidQuery(res, parsed.error.flatten()); return; }
      if (parsed.data.allPages) {
        const scanned = await scanTimeEntries(client, parsed.data, REST_PROVIDER_LOG);
        const payload = { items: scanned.items, scan: scanned.scan };
        respondNegotiated(req, res, payload, () => formatTimeEntryList(scanned.items, undefined, scanned.scan));
        return;
      }
      // Through listTimeEntriesPage, not client.listTimeEntries: the
      // workspace-wide route can be blocked on an instance while the
      // project-scoped one answers, and a curl client must not get a different
      // verdict from the MCP tool on the same read. `projectRoute` travels as
      // data so the JSON caller can tell which path produced the page.
      const result = await listTimeEntriesPage(client, parsed.data, REST_PROVIDER_LOG);
      const notes = projectRouteNotes(result.projectRoute);
      respondNegotiated(
        req,
        res,
        result,
        () => formatTimeEntryList(result.items, result.page, undefined, notes),
      );
    } catch (err: any) {
      console.error('Error listing Redmine time entries:', err);
      await sendRedmineError(res, err, { fallback: 'Failed to list time entries', permission: 'view_time_entries', baseUrl: req.userSession?.redmineBaseUrl });
    }
  });

  // --- Redmine project-nested lists ---
  // Four routes with one shape: a project reference in the path, no query
  // params, one client call, one formatter. Registered from a table so a change
  // to the error or negotiation contract lands once, the same reason
  // PF_LOOKUP_ROUTES exists. Kept after the wiki/:title route above.
  const REDMINE_PROJECT_ROUTES: ReadonlyArray<{
    path: string;
    fetch: (client: RedmineClient, projectId: string, offset: number, limit: number) => Promise<any>;
    format: (helpers: any, result: any) => string;
    fallback: string;
    permission?: string;
  }> = [
    {
      path: '/api/v1/redmine/projects/:projectId/wiki',
      fetch: (c, id) => c.listWikiPages(id),
      format: (h, r) => h.formatWikiPageList(r.items, r.page),
      fallback: 'Failed to list wiki pages',
      permission: 'view_wiki_pages',
    },
    {
      path: '/api/v1/redmine/projects/:projectId/versions',
      fetch: (c, id) => c.listVersions(id),
      format: (h, r) => h.formatVersionList(r.items, r.page),
      fallback: 'Failed to list versions',
    },
    {
      path: '/api/v1/redmine/projects/:projectId/issue-categories',
      fetch: (c, id) => c.listIssueCategories(id),
      format: (h, r) => h.formatCategoryList(r.items, r.page),
      fallback: 'Failed to list issue categories',
    },
    {
      path: '/api/v1/redmine/projects/:projectId/memberships',
      fetch: (c, id, offset, limit) => c.listMemberships(id, { offset, limit }),
      format: (h, r) => h.formatMembershipList(r.items, r.page),
      fallback: 'Failed to list memberships',
      permission: 'manage_members',
    },
  ];

  for (const route of REDMINE_PROJECT_ROUTES) {
    app.get(route.path, requireRedmineApiKey, async (req: ApiAuthenticatedRequest, res) => {
      try {
        const client = await redmineRestClient(req, res);
        if (!client) return;
        const helpers = await import('../redmine/apiHelpers.js');
        const result = await route.fetch(
          client,
          req.params.projectId as string,
          qint(req.query.offset, 0, { min: 0 }),
          qint(req.query.limit, 25, { min: 1, max: helpers.REDMINE_MAX_LIMIT }),
        );
        respondNegotiated(req, res, result, () => route.format(helpers, result));
      } catch (err: any) {
        console.error(`Error on Redmine ${route.path}:`, err);
        await sendRedmineError(res, err, { fallback: route.fallback, permission: route.permission, baseUrl: req.userSession?.redmineBaseUrl });
      }
    });
  }

  // GET /api/v1/redmine/search?q=... - Full-text search
  // The flags (?issues, ?wikiPages, ?news, ?documents, ?titlesOnly,
  // ?openIssues) are presence flags upstream, so passing one as false is the
  // same as leaving it out.
  app.get('/api/v1/redmine/search', requireRedmineApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const client = await redmineRestClient(req, res);
      if (!client) return;
      const { searchRedmineSchema } = await import('../redmine/schemas.js');
      const { searchQuery } = await import('../redmine/ops.js');
      const { formatSearchResults, REDMINE_MAX_LIMIT } = await import('../redmine/apiHelpers.js');
      const parsed = searchRedmineSchema.safeParse({
        // ?q is what the catalog documents; ?query is accepted as an alias
        // because that is the MCP parameter's name.
        query: qstr(req.query.q) || qstr(req.query.query),
        projectId: qstr(req.query.projectId) || undefined,
        scope: qstr(req.query.scope) || undefined,
        titlesOnly: qflag(req.query.titlesOnly),
        issues: qflag(req.query.issues),
        news: qflag(req.query.news),
        documents: qflag(req.query.documents),
        wikiPages: qflag(req.query.wikiPages),
        openIssues: qflag(req.query.openIssues),
        offset: qint(req.query.offset, 0, { min: 0 }),
        limit: qint(req.query.limit, 25, { min: 1, max: REDMINE_MAX_LIMIT }),
      });
      if (!parsed.success) { sendInvalidQuery(res, parsed.error.flatten()); return; }
      const result = await client.search(searchQuery(parsed.data));
      respondNegotiated(req, res, result, () => formatSearchResults(result.items, result.page));
    } catch (err: any) {
      console.error('Error searching Redmine:', err);
      await sendRedmineError(res, err, { fallback: 'Failed to search Redmine', baseUrl: req.userSession?.redmineBaseUrl });
    }
  });

  // --- Redmine lookup lists ---
  // Unpaginated upstream: Redmine returns the whole list. Same table treatment
  // as the project-nested routes above.
  const REDMINE_LOOKUP_ROUTES: ReadonlyArray<{
    path: string;
    fetch: (client: RedmineClient) => Promise<any>;
    format: (helpers: any, result: any) => string;
    fallback: string;
    adminOnly?: boolean;
  }> = [
    {
      path: '/api/v1/redmine/trackers',
      fetch: c => c.listTrackers(),
      format: (h, r) => h.formatRefList('Trackers', 'trackers', r.items, r.page),
      fallback: 'Failed to list trackers',
    },
    {
      path: '/api/v1/redmine/issue-statuses',
      fetch: c => c.listIssueStatuses(),
      format: (h, r) => h.formatRefList('Issue statuses', 'issue statuses', r.items, r.page),
      fallback: 'Failed to list issue statuses',
    },
    {
      path: '/api/v1/redmine/issue-priorities',
      fetch: c => c.listIssuePriorities(),
      format: (h, r) => h.formatRefList('Issue priorities', 'issue priorities', r.items, r.page),
      fallback: 'Failed to list issue priorities',
    },
    {
      path: '/api/v1/redmine/time-entry-activities',
      fetch: c => c.listTimeEntryActivities(),
      format: (h, r) => h.formatRefList('Time entry activities', 'time entry activities', r.items, r.page),
      fallback: 'Failed to list time entry activities',
    },
    {
      path: '/api/v1/redmine/custom-fields',
      fetch: c => c.listCustomFields(),
      format: (h, r) => h.formatCustomFieldDefList(r.items, r.page),
      fallback: 'Failed to list custom fields',
      adminOnly: true,
    },
  ];

  for (const route of REDMINE_LOOKUP_ROUTES) {
    app.get(route.path, requireRedmineApiKey, async (req: ApiAuthenticatedRequest, res) => {
      try {
        const client = await redmineRestClient(req, res);
        if (!client) return;
        const helpers = await import('../redmine/apiHelpers.js');
        const result = await route.fetch(client);
        respondNegotiated(req, res, result, () => route.format(helpers, result));
      } catch (err: any) {
        console.error(`Error on Redmine ${route.path}:`, err);
        await sendRedmineError(res, err, { fallback: route.fallback, adminOnly: route.adminOnly, baseUrl: req.userSession?.redmineBaseUrl });
      }
    });
  }

  // --- Redmine writes ---
  // Same schema-reuse rule as the HubSpot writes, and the same consequence: the
  // PERMANENT dashboard API key reaches them. The deletes were exposed with
  // explicit sign-off (see the catalog notes) even though Redmine has no recycle
  // bin and a curl has no confirmation affordance. deleteProject alone stays
  // MCP-only because it cascades into subprojects.
  //
  // Path params are merged OVER the body so a URL and a mismatched body key
  // cannot disagree about which record is being written.

  // POST /api/v1/redmine/issues - Create an issue
  app.post('/api/v1/redmine/issues', requireRedmineApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const client = await redmineRestClient(req, res, 'createIssue');
      if (!client) return;
      const { createIssueSchema } = await import('../redmine/server.js');
      const { issueBody } = await import('../redmine/ops.js');
      const parsed = createIssueSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid request body', issues: parsed.error.flatten() });
        return;
      }
      const result = await client.createIssue({ project_id: parsed.data.projectId, ...issueBody(parsed.data) });
      if (!result?.issue?.id) {
        res.status(502).json({ error: 'Redmine accepted the request but returned no issue' });
        return;
      }
      res.status(201).json(result);
    } catch (err: any) {
      console.error('Error creating Redmine issue:', err);
      await sendRedmineError(res, err, { fallback: 'Failed to create issue', permission: 'add_issues', baseUrl: req.userSession?.redmineBaseUrl });
    }
  });

  // POST /api/v1/redmine/issues/:issueId - Update an issue, or append a comment
  // POST rather than PUT because the REST catalog's method union is GET|POST;
  // Redmine itself takes a PUT here. `notes` appends a comment, `description`
  // REPLACES the body.
  app.post('/api/v1/redmine/issues/:issueId', requireRedmineApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const client = await redmineRestClient(req, res, 'updateIssue');
      if (!client) return;
      const { updateIssueSchema } = await import('../redmine/server.js');
      const { issueBody } = await import('../redmine/ops.js');
      const parsed = updateIssueSchema.safeParse({ ...req.body, issueId: req.params.issueId });
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid request body', issues: parsed.error.flatten() });
        return;
      }
      const body = issueBody(parsed.data);
      if (Object.keys(body).length === 0) {
        res.status(400).json({ error: 'Nothing to update — pass at least one field to change, or `notes` to add a comment.' });
        return;
      }
      await client.updateIssue(parsed.data.issueId, body);
      // Redmine answers the write with 204 and no body, so re-read: a caller
      // chaining curls would otherwise have to issue the follow-up GET itself.
      const result = await client.getIssue(parsed.data.issueId);
      res.json(result);
    } catch (err: any) {
      console.error('Error updating Redmine issue:', err);
      await sendRedmineError(res, err, { fallback: 'Failed to update issue', permission: 'edit_issues', baseUrl: req.userSession?.redmineBaseUrl });
    }
  });

  // POST /api/v1/redmine/time-entries - Log time
  // Not idempotent: a retried curl logs the hours twice.
  app.post('/api/v1/redmine/time-entries', requireRedmineApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const client = await redmineRestClient(req, res, 'createTimeEntry');
      if (!client) return;
      const { createTimeEntrySchema } = await import('../redmine/server.js');
      const { timeEntryBody } = await import('../redmine/ops.js');
      const parsed = createTimeEntrySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid request body', issues: parsed.error.flatten() });
        return;
      }
      const result = await client.createTimeEntry(timeEntryBody(parsed.data));
      res.status(201).json(result);
    } catch (err: any) {
      console.error('Error creating Redmine time entry:', err);
      await sendRedmineError(res, err, { fallback: 'Failed to log time', permission: 'log_time', baseUrl: req.userSession?.redmineBaseUrl });
    }
  });

  // POST /api/v1/redmine/projects/:projectId/wiki/:title - Create or replace a wiki page
  // The clearest large-body case on this plane: `text` replaces the entire page.
  // A title that does not exist yet is created. Pass `version` for optimistic
  // locking so a concurrent edit is rejected rather than clobbered.
  app.post('/api/v1/redmine/projects/:projectId/wiki/:title', requireRedmineApiKey, async (req: ApiAuthenticatedRequest, res) => {
    try {
      const client = await redmineRestClient(req, res, 'updateWikiPage');
      if (!client) return;
      const { updateWikiPageSchema } = await import('../redmine/server.js');
      const { wikiPageBody } = await import('../redmine/ops.js');
      const parsed = updateWikiPageSchema.safeParse({
        ...req.body,
        projectId: req.params.projectId,
        title: req.params.title,
      });
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid request body', issues: parsed.error.flatten() });
        return;
      }
      await client.updateWikiPage(parsed.data.projectId, parsed.data.title, wikiPageBody(parsed.data));
      // Re-read rather than echo the request: Redmine answers a page update with
      // 204, and the re-read is also what confirms the new version number the
      // next optimistic-locking write will need.
      const result = await client.getWikiPage(parsed.data.projectId, parsed.data.title);
      res.json(result);
    } catch (err: any) {
      console.error('Error saving Redmine wiki page:', err);
      await sendRedmineError(res, err, { fallback: 'Failed to save wiki page', permission: 'edit_wiki_pages', baseUrl: req.userSession?.redmineBaseUrl });
    }
  });

  // The rest of the Redmine writes, from the table in src/redmine/restRoutes.ts.
  for (const route of REDMINE_WRITE_ROUTES) {
    app.post(route.path, requireRedmineApiKey, async (req: ApiAuthenticatedRequest, res) => {
      try {
        const parsed = route.schema.safeParse(redmineWriteArgs(route, req));
        if (!parsed.success) {
          res.status(400).json({ error: 'Invalid request body', issues: parsed.error.flatten() });
          return;
        }
        const client = await redmineRestClient(req, res, route.tool);
        if (!client) return;
        const result = await route.run(client, parsed.data);
        res.status(result.status).json(result.body);
      } catch (err: any) {
        console.error(`Error in Redmine ${route.tool}:`, err);
        await sendRedmineError(res, err, {
          fallback: route.fallback,
          permission: route.permission,
          adminOnly: route.adminOnly,
          baseUrl: req.userSession?.redmineBaseUrl,
        });
      }
    });
  }

  // === GitHub ===
  // Both tables live in src/github/restRoutes.ts, where each descriptor maps a
  // request onto the MCP tool's own schema and the same READS builder or
  // perform* function the tool calls — so this file holds only the contract
  // shared by every route: auth, validation, refresh, status and error mapping.
  //
  // WRITES were exposed with explicit sign-off (see the catalog notes): the
  // permanent dashboard API key is accepted here, so it can now create
  // repositories, forks, branches, issues, comments and pull requests, submit
  // reviews, commit files and merge on every repository the connected GitHub
  // account can write to.

  /**
   * Refresh, then build a client — or answer 403 and return null. The refresh
   * is mandatory, not defensive: a GitHub App user token expires in 8h and its
   * refresh token rotates, so a client built from the stored token alone is a
   * healthy-looking connection that 401s.
   */
  async function githubRestClient(req: ApiAuthenticatedRequest, res: Response, write?: string): Promise<GitHubClient | null> {
    const session = req.userSession;
    if (!session?.githubAccessToken) {
      res.status(403).json({ error: 'GitHub connection required for REST. Connect via the dashboard.' });
      return null;
    }
    const { getRuledGitHubClient } = await import('../github/apiHelpers.js');
    // With the connector's access rules: the API key reaches exactly what the
    // MCP tools do, and a denied owner or repository answers 403. `write`
    // (the route's tool) is refused here on a read-only connection, before
    // the token refresh and before any request. The refresh happens inside.
    return getRuledGitHubClient(session, REST_PROVIDER_LOG, { write });
  }

  /** Map through githubRestError: 429 for a rate limit, 502 for a dead stored credential. */
  async function sendGitHubError(res: Response, err: unknown, fallback: string): Promise<void> {
    // An access-rule refusal: 403 with the rule's message and its reason.
    const { sendAccessDenied } = await import('../accessRules/core.js');
    if (sendAccessDenied(res, err)) return;
    const { githubRestError } = await import('../github/apiHelpers.js');
    const mapped = githubRestError(err);
    if (mapped.retryAfter) res.set('Retry-After', mapped.retryAfter);
    res.status(mapped.status).json({ error: mapped.message || fallback });
  }

  for (const route of GITHUB_READ_ROUTES) {
    app.get(route.path, requireGitHubApiKey, async (req: ApiAuthenticatedRequest, res) => {
      try {
        const parsed = route.schema.safeParse(route.args(req));
        if (!parsed.success) { sendInvalidQuery(res, parsed.error.flatten()); return; }
        const client = await githubRestClient(req, res);
        if (!client) return;
        // Text is the MCP tool's own rendering, fetched instead of (never in
        // addition to) the JSON, so ?format=text costs the same calls.
        if (negotiateFormat(req) === 'text') {
          res.type('text/plain; charset=utf-8').send(await route.text(client, parsed.data));
          return;
        }
        res.json(await route.json(client, parsed.data));
      } catch (err) {
        console.error(`Error in GitHub ${route.tool}:`, err);
        await sendGitHubError(res, err, route.fallback);
      }
    });
  }

  for (const route of GITHUB_WRITE_ROUTES) {
    app.post(route.path, requireGitHubApiKey, async (req: ApiAuthenticatedRequest, res) => {
      try {
        const parsed = route.schema.safeParse(githubWriteArgs(route, req));
        if (!parsed.success) {
          res.status(400).json({ error: 'Invalid request body', issues: parsed.error.flatten() });
          return;
        }
        const client = await githubRestClient(req, res, route.tool);
        if (!client) return;
        const result = await route.run(client, parsed.data);
        res.status(result.status).json(result.body);
      } catch (err) {
        console.error(`Error in GitHub ${route.tool}:`, err);
        await sendGitHubError(res, err, route.fallback);
      }
    });
  }

  // === Pinecone ===
  //
  // Reads plus two signed-off writes. The access rules configured on the
  // connection are enforced here exactly as they are on the MCP tools — a REST
  // plane that skipped them would make the rules a property of the transport
  // rather than of the connection. The read-only switch matters most, since
  // this plane accepts the PERMANENT dashboard API key.

  /**
   * Build the per-request context, or answer 403 and return null.
   *
   * No refresh step, unlike GitHub: a Pinecone API key does not expire and
   * there is no OAuth to renew it with. The apiKey rides along because it
   * scopes the index host/kind cache in indexCatalog.ts.
   */
  async function pineconeRestContext(req: ApiAuthenticatedRequest, res: Response): Promise<PineconeRestContext | null> {
    const session = req.userSession;
    if (!session?.pineconeAccessToken) {
      res.status(403).json({ error: 'Pinecone connection required for REST. Connect via the dashboard.' });
      return null;
    }
    const { PineconeClient } = await import('../pinecone/apiHelpers.js');
    return {
      client: new PineconeClient(session.pineconeAccessToken),
      apiKey: session.pineconeAccessToken,
      rules: await pineconeRestRules(req),
    };
  }

  /**
   * Read this connection's access rules, with the SAME split failure posture
   * the MCP server uses: index and namespace rules fail open (the stored
   * default is unrestricted), the write gate fails closed. Returning
   * `unavailable` rather than swallowing the error is what preserves that —
   * see src/pinecone/accessRules.ts.
   */
  async function pineconeRestRules(req: ApiAuthenticatedRequest): Promise<PineconeRulesState> {
    const instanceId = req.userSession?.pineconeInstanceId;
    if (!instanceId) return { status: 'loaded', rules: undefined };
    try {
      const connection = await getMcpConnectionByInstanceId(instanceId);
      return { status: 'loaded', rules: (connection?.providerTokens as any)?.accessRules ?? undefined };
    } catch (err: any) {
      return { status: 'unavailable', detail: err?.message ?? 'the connection store could not be read' };
    }
  }

  /**
   * An access denial is 403, not 500 — it is the caller's request being
   * refused by their own configuration, and the message names the rule.
   * Everything else carries the upstream status through sendUpstreamError,
   * which reads `.status` natively because PineconeClient goes through
   * jsonApiRequest.
   */
  function sendPineconeError(res: Response, err: any, fallback: string): void {
    if (err?.name === 'PineconeAccessDenied') {
      res.status(403).json({ error: err.message });
      return;
    }
    // A UserError with no numeric status is a refusal this connector decided
    // (wrong index kind, a record missing its text field, a batch over the
    // cap) — the caller's request is wrong, so 400 rather than a 500 that
    // reads as "retry, it is us".
    if (err?.name === 'UserError' && typeof err?.status !== 'number') {
      res.status(400).json({ error: err.message || fallback });
      return;
    }
    sendUpstreamError(res, err, { notFound: 'Pinecone index not found', fallback });
  }

  for (const route of STORAGE_REST_ROUTES) {
    app[route.method](route.path, requireStorageApiKey, async (req: ApiAuthenticatedRequest, res) => {
      try {
        const problem = storageRequestProblem(route, req);
        if (problem) { res.status(400).json({ error: problem }); return; }
        const parsed = route.schema.safeParse(route.args(req));
        if (!parsed.success) {
          if (route.method === 'get') { sendInvalidQuery(res, parsed.error.flatten()); return; }
          res.status(400).json({ error: 'Invalid request body', issues: parsed.error.flatten() });
          return;
        }
        const result = await route.run(req.userSession!.userId as number, parsed.data);
        res.status(result.status).json(result.body);
      } catch (err) {
        const { status, body } = storageErrorResponse(err, route.fallback);
        if (status === 500) console.error(`Error in Storage ${route.tool}:`, err);
        res.status(status).json(body);
      }
    });
  }

  for (const route of PINECONE_READ_ROUTES) {
    app[route.method](route.path, requirePineconeApiKey, async (req: ApiAuthenticatedRequest, res) => {
      try {
        const parsed = route.schema.safeParse(route.args(req));
        if (!parsed.success) {
          if (route.method === 'get') { sendInvalidQuery(res, parsed.error.flatten()); return; }
          res.status(400).json({ error: 'Invalid request body', issues: parsed.error.flatten() });
          return;
        }
        const ctx = await pineconeRestContext(req, res);
        if (!ctx) return;
        // Text is the MCP tool's own rendering, fetched instead of (never in
        // addition to) the JSON, so ?format=text costs the same calls.
        if (negotiateFormat(req) === 'text') {
          res.type('text/plain; charset=utf-8').send(await route.text(ctx, parsed.data));
          return;
        }
        res.json(await route.json(ctx, parsed.data));
      } catch (err) {
        console.error(`Error in Pinecone ${route.tool}:`, err);
        sendPineconeError(res, err, route.fallback);
      }
    });
  }

  // === Supabase ===
  //
  // Reads plus the non-destructive writes, from one table
  // (src/supabase/restRoutes.ts) and one handler (src/supabase/restOps.ts).
  // The handler runs the MCP tool's own body minus the cap, so the
  // connection's settings — project limit, read-only, feature groups — are
  // enforced by the same argsForSettings call, re-read per request and failing
  // closed. That matters most here because this plane accepts the PERMANENT
  // dashboard API key, and two of these writes (create_project, create_branch)
  // cost money and one (pause_project) takes a database offline.
  for (const route of SUPABASE_REST_ROUTES) {
    app[route.method](route.path, requireSupabaseApiKey, async (req: ApiAuthenticatedRequest, res) => {
      try {
        const { handleSupabaseRest } = await import('../supabase/restOps.js');
        const out = await handleSupabaseRest(route, req, req.userSession, negotiateFormat(req));
        if (out.text !== undefined) res.status(out.status).type('text/plain; charset=utf-8').send(out.text);
        else res.status(out.status).json(out.body);
      } catch (err) {
        // handleSupabaseRest never throws; this is a failed module load.
        console.error(`Error in Supabase ${route.tool}:`, err);
        res.status(500).json({ error: route.fallback });
      }
    });
  }

  for (const route of PINECONE_WRITE_ROUTES) {
    app.post(route.path, requirePineconeApiKey, async (req: ApiAuthenticatedRequest, res) => {
      try {
        const parsed = route.schema.safeParse(pineconeWriteArgs(route, req));
        if (!parsed.success) {
          res.status(400).json({ error: 'Invalid request body', issues: parsed.error.flatten() });
          return;
        }
        const ctx = await pineconeRestContext(req, res);
        if (!ctx) return;
        const result = await route.run(ctx, parsed.data);
        res.status(result.status).json(result.body);
      } catch (err) {
        console.error(`Error in Pinecone ${route.tool}:`, err);
        sendPineconeError(res, err, route.fallback);
      }
    });
  }
}


// Helper function to find a tab by ID in a document
function findTabById(doc: any, tabId: string): any {
  if (!doc.tabs || doc.tabs.length === 0) {
    return null;
  }

  const searchTabs = (tabs: any[]): any => {
    for (const tab of tabs) {
      if (tab.tabProperties?.tabId === tabId) {
        return tab;
      }
      if (tab.childTabs && tab.childTabs.length > 0) {
        const found = searchTabs(tab.childTabs);
        if (found) return found;
      }
    }
    return null;
  };

  return searchTabs(doc.tabs);
}

/**
 * Creates Express app for website-only mode (no MCP proxies).
 * Used in multi-service deployments where MCPs run as separate Railway services.
 * This handles: registration, login, dashboard, OAuth flows, and API endpoints.
 */
export function createWebOnlyApp(): express.Express {
  const app = express();
  app.set('trust proxy', true);

  // Cookie parser middleware
  app.use(cookieParser(COOKIE_SECRET));

  // Direct health check for Railway
  app.get('/health', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });


  // The OAuth authorization server is registerOAuthProxy, mounted by each
  // MCP app (createMcpOnlyApp) and by createWebApp, not here.

  // Register all shared routes (auth, dashboard, connect, API, admin, catalogs)
  registerSharedRoutes(app);
  // REST data plane (/api/v1/*). Same routes the all-in-one createWebApp
  // mounts — kept reachable in MCP_MODE=web (multi-service Railway split)
  // where the website pod runs this factory instead of createWebApp.
  registerRestApiRoutes(app);

  registerNotFound(app);
  return app;
}


/**
 * Creates Express app for MCP-only mode (no OAuth).
 * Used in multi-service deployments where each MCP runs as a separate service.
 * Authentication is handled via apiKey in the MCP URL (issued by the dashboard).
 * OAuth is NOT exposed here so Claude.ai uses the apiKey directly instead of
 * attempting a separate OAuth flow.
 */
export function createMcpOnlyApp(internalMcpPort: number): express.Express {
  const app = express();

  // Health check
  app.get('/health', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  // ClickUp task-event webhook ingestion. Mounted here so an MCP-only pod
  // whose BASE_URL was used at subscribeToTaskEvents time (very common in
  // multi-service Railway deploys where each MCP has its own domain) can
  // still receive deliveries — previously this returned Express's default
  // 404 and ClickUp fail_count climbed to 30 while nothing landed. Must be
  // registered BEFORE any express.json() on this app.
  registerClickUpWebhookIngest(app);

  // Slack Events API ingestion. Mounted here for the same reason as the ClickUp
  // route above: the Slack app's Request URL may point at this pod's domain.
  registerSlackEventsIngest(app);

  // Public serve route for re-hosted ClickUp Doc images (unauthenticated).
  registerClickUpDocImageRoutes(app);

  // Content-addressed image blob host (upload + immutable serve).
  registerImageBlobRoutes(app);

  // RFC 9728: OAuth Protected Resource Metadata (scoped to this MCP service)
  const mcpSlug = process.env.MCP_SLUG || 'google-docs';
  const mcpBaseUrl = process.env.MCP_BASE_URL || BASE_URL;
  registerOAuthProxy(app, mcpBaseUrl, getScopesForSlug(mcpSlug));
  registerInstanceResourceMetadata(app, mcpBaseUrl, getScopesForSlug(mcpSlug), '/mcp');

  // Proxy MCP requests to internal FastMCP server
  // Auth middleware: try JWT/Auth0 first, fall back to apiKey lookup (issued by our OAuth proxy)
  const mcpScopeForSlug = getScopesForSlug(mcpSlug)[0] || null;
  const jwtMiddleware = createResourceServerMiddleware({
    validateJwt,
    validateOpaqueToken,
    hasScope,
    getRequiredScope: () => mcpScopeForSlug,
    mapJwtToUser,
  });

  // RFC 9728 §5.1 / MCP authorization: a 401 from the MCP endpoint MUST carry
  // this header. It is how a client discovers *which* authorization server to
  // use, and it is what turns an expired token into a re-authorization prompt.
  // Without it a client has nothing to act on and surfaces the 401 as an opaque
  // transport failure instead — which reads to the user as "reconnecting did
  // not help". Built from mcpBaseUrl, not BASE_URL: each MCP runs on its own
  // subdomain (gmail.awesome-mcp.xyz), and pointing at the main site's metadata
  // would send the client to the wrong resource.
  const mcpWwwAuthFor = (req: express.Request) =>
    `Bearer resource_metadata="${resourceMetadataUrl(mcpBaseUrl, req.baseUrl, req.path)}"`;

  const mcpOnlyMiddleware = async (req: express.Request, res: express.Response, next: express.NextFunction) => {
    // Only this middleware may set the identity headers FastMCP trusts from
    // loopback (see stripTrustedIdentityHeaders). jwtMiddleware strips them
    // too; doing it here as well keeps this wrapper safe on its own.
    stripTrustedIdentityHeaders(req);

    const mcpWwwAuth = mcpWwwAuthFor(req);

    // Try JWT/Auth0 auth first
    let jwtFailed = false;
    let jwtRejection: { status: number; body: unknown } | null = null;
    const fakeRes = Object.create(res);
    fakeRes.status = (code: number) => {
      if (code === 401) jwtFailed = true;
      else if (code >= 400) jwtRejection = { status: code, body: undefined };
      return fakeRes;
    };
    fakeRes.setHeader = () => fakeRes;
    fakeRes.json = (body: unknown) => {
      if (jwtRejection) jwtRejection.body = body;
      return fakeRes;
    };
    fakeRes.end = () => {};

    await jwtMiddleware(req, fakeRes as any, () => { jwtFailed = false; jwtRejection = null; });

    // A non-401 rejection (insufficient scope, unverified email, a mapping
    // outage) is final: answer it. Proxying it on would hand the MCP server
    // a request nobody identified.
    if (jwtRejection) {
      const { status, body } = jwtRejection as { status: number; body: unknown };
      logConnectRejection('[mcp-only-auth]', req, `http_${status}`, {
        error: (body as { error?: unknown } | undefined)?.error, method: req.method, path: pathForLog(req),
      });
      res.status(status).json(body ?? { error: 'unauthorized' });
      return;
    }
    if (!jwtFailed) {
      next();
      return;
    }

    // JWT/Auth0 failed: try our OAuth access token, then the dashboard API key (pasted URLs, older connectors)
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      // Expected once per connect: this 401 is how a client discovers our
      // OAuth server. Its absence before a failed connect means the client
      // never reached us.
      logConnectRejection('[mcp-only-auth]', req, 'missing_authorization', { method: req.method, path: pathForLog(req) });
      res.status(401).setHeader('WWW-Authenticate', mcpWwwAuth).json({
        error: 'unauthorized',
        message: 'Missing Authorization header.',
      });
      return;
    }

    const token = authHeader.slice(7);
    try {
      await loadUsers();
      // An OAuth access token from our /oauth/token. Expired or revoked is a
      // 401 with WWW-Authenticate, which is what makes the client refresh.
      if (isOAuthAccessToken(token)) {
        const record = await lookupAccessToken(token);
        const tokenUser = record ? await getUserById(record.userId) : undefined;
        if (!tokenUser?.id) {
          logConnectRejection('[mcp-only-auth]', req, 'access_token_expired_or_revoked', { method: req.method, path: pathForLog(req) });
          res.status(401).setHeader('WWW-Authenticate', `${mcpWwwAuth}, error="invalid_token"`).json({
            error: 'invalid_token',
            message: 'Access token expired or revoked. Refresh it or authorize again.',
          });
          return;
        }
        req.headers['x-mcp-user-id'] = String(tokenUser.id);
        if (tokenUser.email) req.headers['x-mcp-user-email'] = tokenUser.email;
        next();
        return;
      }
      // Support compound token format: "apiKey.instanceId"
      let apiKey = token;
      const dotIndex = token.lastIndexOf('.');
      if (dotIndex > 0) {
        const possibleUser = await getUserByApiKey(token.substring(0, dotIndex));
        if (possibleUser) apiKey = token.substring(0, dotIndex);
      }
      const user = await getUserByApiKey(apiKey);
      if (!user || !user.id) {
        logConnectRejection('[mcp-only-auth]', req, 'invalid_token', { method: req.method, path: pathForLog(req) });
        res.status(401).setHeader('WWW-Authenticate', mcpWwwAuth).json({
          error: 'invalid_token',
          message: 'Invalid API key.',
        });
        return;
      }
      // Set trusted headers so FastMCP can identify the user
      req.headers['x-mcp-user-id'] = String(user.id);
      if (user.email) req.headers['x-mcp-user-email'] = user.email;
      console.error(`[mcp-only-auth] API key auth for user ${user.email}`);
      next();
    } catch (err: any) {
      console.error('[mcp-only-auth] API key lookup failed:', err.message);
      res.status(401).setHeader('WWW-Authenticate', mcpWwwAuth).json({
        error: 'invalid_token',
        message: 'Authentication failed.',
      });
    }
  };

  // Body parsers for the REST plane. These were missing here, and that is the
  // whole of the "REST POST bodies are dropped" bug: this factory registered
  // the routes but no json() middleware, so every POST on a per-service
  // subdomain (google-sheets.awesome-mcp.xyz) arrived with `req.body`
  // undefined and was rejected by its own schema as if the caller had sent an
  // empty object — "range: Required" for a request that carried a range.
  //
  // Scoped to /api/v1 rather than mounted globally, which is the one real
  // difference from registerSharedRoutes: this app also proxies /mcp and /sse,
  // and a global express.json() would consume those request streams before
  // http-proxy-middleware could forward them, breaking every MCP call on the
  // subdomain to fix the REST ones.
  registerRestBodyParsers(app);
  app.use('/api/v1', express.json());
  registerRestBodyParseErrorHandler(app);

  // REST data plane (/api/v1/*). Same routes createWebApp / createWebOnlyApp
  // mount — kept reachable in MCP_MODE=mcp (per-service Railway subdomains
  // like google-calendar.awesome-mcp.xyz) so bearers minted by the shared
  // mintRestBearerForCurl tool actually work on the subdomain they were
  // minted from. Registered BEFORE the /mcp proxy so the /api/v1/* prefix
  // is matched against the concrete routes rather than falling through.
  registerRestApiRoutes(app);

  // Every request, not only `initialize`: FastMCP authenticates a session once,
  // so a check there would leave open sessions running after the admin turned
  // this MCP off.
  app.use(['/mcp', '/sse'], requireMcpEnabled(mcpSlug), mcpOnlyMiddleware);
  const mcpProxy = createProxyMiddleware({
    target: `http://127.0.0.1:${internalMcpPort}`,
    changeOrigin: true,
    ws: true,
    pathFilter: ['/mcp', '/sse'],
    pathRewrite: (path: string) => instancePathToQuery(path),
    proxyTimeout: 0,
    timeout: 0,
    on: {
      proxyRes: (proxyRes: any, req: any, res: any) => {
        if (req.method === 'GET' && (
          req.url?.includes('/mcp') || req.url?.includes('/sse')
        )) {
          res.setHeader('X-Accel-Buffering', 'no');
          res.setHeader('Cache-Control', 'no-cache, no-transform');
        }
      },
    },
  });
  app.use(mcpProxy);

  registerNotFound(app);
  return app;
}

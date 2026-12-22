import assert from 'node:assert/strict';
import { describe, it, mock, beforeEach, afterEach } from 'node:test';
import http from 'http';
import { authenticateRequest, AuthDeps } from '../mcpAuthenticate.js';

const fakeUser = { id: 'u1', email: 'test@test.com', tokens: { refresh_token: 'rt' } };
const fakeConnection = { instanceId: 'inst1', userId: 'u1', mcpSlug: 'google-docs', googleEmail: 'g@g.com', googleTokens: { refresh_token: 'rt2' } };
const fakeSession = { googleDocs: {} } as any;
const fakeCatalog = { googleClientId: 'cid', googleClientSecret: 'csec' };

function makeDeps(overrides: Partial<AuthDeps> = {}): AuthDeps {
  return {
    loadUsers: mock.fn(async () => {}),
    getUserByApiKey: mock.fn(async (key: string) => key === 'validkey' ? fakeUser : null),
    getUserById: mock.fn(async (id: number) => String(id) === String(fakeUser.id) ? fakeUser : null),
    lookupOAuthAccessToken: mock.fn(async (token: string) => token === 'amcp_at_live' ? { userId: fakeUser.id as any } : null),
    loadClientCredentials: mock.fn(async () => ({ client_id: 'gcid', client_secret: 'gsec' })),
    getMcpConnection: mock.fn(async () => null),
    getMcpConnectionByInstanceId: mock.fn(async () => null),
    getMcpCatalog: mock.fn(async () => null),
    createUserSession: mock.fn(async () => fakeSession),
    createUserSessionFromConnection: mock.fn(async () => fakeSession),
    createClickUpSession: mock.fn(() => fakeSession),
    createSlackBotSession: mock.fn(() => fakeSession),
    createSlackUserSession: mock.fn(() => fakeSession),
    createOutlineSession: mock.fn(() => fakeSession),
    createPeopleForceSession: mock.fn(() => fakeSession),
    createPeopleForceV4Session: mock.fn(() => fakeSession),
    createHubSpotSession: mock.fn(() => fakeSession),
    createRedmineSession: mock.fn(() => fakeSession),
    createBrowserbaseSession: mock.fn(() => fakeSession),
    createGitHubSession: mock.fn(() => fakeSession),
    createPineconeSession: mock.fn(() => fakeSession),
    createSupabaseSession: mock.fn(() => fakeSession),
    createAdminSession: mock.fn(() => fakeSession),
    createStorageSession: mock.fn(() => fakeSession),
    createSandboxSession: mock.fn(() => fakeSession),
    ...overrides,
  };
}

function makeRequest(opts: { url?: string; authorization?: string } = {}): http.IncomingMessage {
  return {
    headers: { authorization: opts.authorization },
    url: opts.url || '/',
  } as any;
}

describe('authenticateRequest', () => {
  it('returns undefined for stdio mode (no request)', async () => {
    const deps = makeDeps();
    const result = await authenticateRequest(undefined, 'google-docs', deps);
    assert.equal(result, undefined);
  });

  it('throws 401 when no API key provided', async () => {
    const deps = makeDeps();
    try {
      await authenticateRequest(makeRequest(), 'google-docs', deps);
      assert.fail('expected throw');
    } catch (e: any) {
      assert.equal(e.status, 401);
      assert.ok(e.statusText.includes('Missing API key'));
    }
  });

  it('extracts API key from Bearer header', async () => {
    const deps = makeDeps({ getMcpConnection: mock.fn(async () => fakeConnection) });
    await authenticateRequest(makeRequest({ authorization: 'Bearer validkey' }), 'google-docs', deps);
    assert.equal((deps.createUserSessionFromConnection as any).mock.calls.length, 1);
  });

  it('extracts API key from query param', async () => {
    const deps = makeDeps({ getMcpConnection: mock.fn(async () => fakeConnection) });
    await authenticateRequest(makeRequest({ url: '/?apiKey=validkey' }), 'google-docs', deps);
    assert.equal((deps.createUserSessionFromConnection as any).mock.calls.length, 1);
  });

  it('throws 403 for an account the company directory no longer vouches for', async () => {
    // src/auth/ldap/access.ts: one check in resolveSession covers the API
    // key, the OAuth token and the proxy-identified paths.
    const deps = makeDeps({
      getMcpConnection: mock.fn(async () => fakeConnection),
      isAccountAllowed: mock.fn(async () => false),
    });
    for (const headers of [{ authorization: 'Bearer validkey' }, { url: '/?apiKey=validkey' }]) {
      try {
        await authenticateRequest(makeRequest(headers), 'google-docs', deps);
        assert.fail('expected throw');
      } catch (e: any) {
        assert.equal(e.status, 403);
        assert.match(e.statusText, /company directory/);
      }
    }
    assert.equal((deps.createUserSessionFromConnection as any).mock.calls.length, 0);
  });

  it('throws 401 for invalid API key', async () => {
    const deps = makeDeps();
    try {
      await authenticateRequest(makeRequest({ authorization: 'Bearer badkey' }), 'google-docs', deps);
      assert.fail('expected throw');
    } catch (e: any) {
      assert.equal(e.status, 401);
      assert.ok(e.statusText.includes('Invalid API key'));
    }
  });

  it('throws 403 when user has no id', async () => {
    const deps = makeDeps({
      getUserByApiKey: mock.fn(async () => ({ ...fakeUser, id: undefined })),
    });
    try {
      await authenticateRequest(makeRequest({ authorization: 'Bearer validkey' }), 'google-docs', deps);
      assert.fail('expected throw');
    } catch (e: any) {
      assert.equal(e.status, 403);
      assert.ok(e.statusText.includes('User ID not found'));
    }
  });

  it('accepts a live OAuth access token and resolves its user by id', async () => {
    const deps = makeDeps({ getMcpConnection: mock.fn(async () => fakeConnection) });
    await authenticateRequest(makeRequest({ authorization: 'Bearer amcp_at_live' }), 'google-docs', deps);
    assert.equal((deps.lookupOAuthAccessToken as any).mock.calls.length, 1);
    assert.equal((deps.getUserById as any).mock.calls[0].arguments[0], fakeUser.id);
    assert.equal((deps.getUserByApiKey as any).mock.calls.length, 0, 'never probed as an API key');
  });

  it('answers 401 for an expired or revoked OAuth access token, without trying it as an API key', async () => {
    const deps = makeDeps({ getUserByApiKey: mock.fn(async () => fakeUser) });
    try {
      await authenticateRequest(makeRequest({ authorization: 'Bearer amcp_at_revoked' }), 'google-docs', deps);
      assert.fail('expected throw');
    } catch (e: any) {
      assert.equal(e.status, 401);
      assert.match(e.statusText, /expired or revoked/);
    }
    assert.equal((deps.getUserByApiKey as any).mock.calls.length, 0);
  });

  it('handles compound token format (apiKey.instanceId)', async () => {
    const deps = makeDeps({
      getUserByApiKey: mock.fn(async (key: string) => key === 'validkey' ? fakeUser : null),
      getMcpConnectionByInstanceId: mock.fn(async () => fakeConnection),
      getMcpCatalog: mock.fn(async () => fakeCatalog),
    });
    await authenticateRequest(makeRequest({ authorization: 'Bearer validkey.inst1' }), 'google-docs', deps);
    assert.equal((deps.getMcpConnectionByInstanceId as any).mock.calls.length, 1);
    assert.equal((deps.createUserSessionFromConnection as any).mock.calls.length, 1);
  });

  it('treats entire token as apiKey when compound parse fails', async () => {
    const deps = makeDeps({
      getUserByApiKey: mock.fn(async (key: string) => key === 'unknown.key' ? fakeUser : null),
      getMcpConnection: mock.fn(async () => fakeConnection),
    });
    await authenticateRequest(makeRequest({ authorization: 'Bearer unknown.key' }), 'google-docs', deps);
    assert.equal((deps.createUserSessionFromConnection as any).mock.calls.length, 1);
  });

  it('throws 404 when instance not found', async () => {
    const deps = makeDeps({
      getUserByApiKey: mock.fn(async (key: string) => key === 'validkey' ? fakeUser : null),
      getMcpConnectionByInstanceId: mock.fn(async () => null),
    });
    try {
      await authenticateRequest(makeRequest({ authorization: 'Bearer validkey.badinst' }), 'google-docs', deps);
      assert.fail('expected throw');
    } catch (e: any) {
      assert.equal(e.status, 404);
      assert.ok(e.statusText.includes('Instance not found'));
    }
  });

  it('refuses a connection a credential reset emptied, on the instance path, until it is reconnected', async () => {
    const deps = makeDeps({
      getMcpConnectionByInstanceId: mock.fn(async () => ({ ...fakeConnection, instanceName: 'Docs (S&F)', reconnectRequired: true })),
    });
    await assert.rejects(
      authenticateRequest(makeRequest({ authorization: 'Bearer validkey.inst1' }), 'google-docs', deps),
      (e: any) => e.status === 403 && /Docs \(S&F\)".*reconnected/.test(e.statusText),
    );
    assert.equal((deps.createUserSessionFromConnection as any).mock.calls.length, 0);
  });

  it('refuses a connection a credential reset emptied, on the legacy slug path too', async () => {
    const deps = makeDeps({
      getMcpConnection: mock.fn(async () => ({ ...fakeConnection, provider: 'hubspot', reconnectRequired: true })),
    });
    await assert.rejects(
      authenticateRequest(makeRequest({ authorization: 'Bearer validkey' }), 'hubspot', deps),
      (e: any) => e.status === 403 && /reconnected/.test(e.statusText),
    );
    assert.equal((deps.createHubSpotSession as any).mock.calls.length, 0);
  });

  it("refuses another account's instance exactly like a missing one", async () => {
    const deps = makeDeps({
      getUserByApiKey: mock.fn(async (key: string) => key === 'validkey' ? fakeUser : null),
      getMcpConnectionByInstanceId: mock.fn(async () => ({ ...fakeConnection, userId: 'other-user' })),
    });
    await assert.rejects(
      authenticateRequest(makeRequest({ authorization: 'Bearer validkey.inst1' }), 'google-docs', deps),
      (e: any) => e.status === 404 && /Instance not found/.test(e.statusText),
    );
    assert.equal((deps.createUserSessionFromConnection as any).mock.calls.length, 0);
  });

  it('uses catalog credentials when available for instance flow', async () => {
    const deps = makeDeps({
      getUserByApiKey: mock.fn(async (key: string) => key === 'validkey' ? fakeUser : null),
      getMcpConnectionByInstanceId: mock.fn(async () => fakeConnection),
      getMcpCatalog: mock.fn(async () => fakeCatalog),
    });
    await authenticateRequest(makeRequest({ authorization: 'Bearer validkey.inst1' }), 'google-docs', deps);
    assert.equal((deps.loadClientCredentials as any).mock.calls.length, 0);
  });

  it('falls back to global credentials when catalog has none', async () => {
    const deps = makeDeps({
      getUserByApiKey: mock.fn(async (key: string) => key === 'validkey' ? fakeUser : null),
      getMcpConnectionByInstanceId: mock.fn(async () => fakeConnection),
      getMcpCatalog: mock.fn(async () => null),
    });
    await authenticateRequest(makeRequest({ authorization: 'Bearer validkey.inst1' }), 'google-docs', deps);
    assert.equal((deps.loadClientCredentials as any).mock.calls.length, 1);
  });

  it('uses legacy flow when no instanceId', async () => {
    const deps = makeDeps({
      getMcpConnection: mock.fn(async () => fakeConnection),
      getMcpCatalog: mock.fn(async () => fakeCatalog),
    });
    await authenticateRequest(makeRequest({ authorization: 'Bearer validkey' }), 'google-docs', deps);
    assert.equal((deps.getMcpConnection as any).mock.calls.length, 1);
    assert.equal((deps.createUserSessionFromConnection as any).mock.calls.length, 1);
  });

  it('falls back to global tokens when no connection exists', async () => {
    const deps = makeDeps();
    await authenticateRequest(makeRequest({ authorization: 'Bearer validkey' }), 'google-docs', deps);
    assert.equal((deps.createUserSession as any).mock.calls.length, 1);
  });

  it('throws 403 when no connection and no global tokens', async () => {
    const deps = makeDeps({
      getUserByApiKey: mock.fn(async () => ({ ...fakeUser, tokens: null })),
    });
    try {
      await authenticateRequest(makeRequest({ authorization: 'Bearer validkey' }), 'google-docs', deps);
      assert.fail('expected throw');
    } catch (e: any) {
      assert.equal(e.status, 403);
      assert.ok(e.statusText.includes('MCP not connected'));
    }
  });

  it('reads instanceId from query param when not in compound token', async () => {
    const deps = makeDeps({
      getMcpConnectionByInstanceId: mock.fn(async () => fakeConnection),
    });
    await authenticateRequest(makeRequest({ url: '/?apiKey=validkey&instanceId=inst1' }), 'google-docs', deps);
    assert.equal((deps.getMcpConnectionByInstanceId as any).mock.calls.length, 1);
  });

  it('uses legacy catalog credentials in legacy flow', async () => {
    const deps = makeDeps({
      getMcpConnection: mock.fn(async () => fakeConnection),
      getMcpCatalog: mock.fn(async () => fakeCatalog),
    });
    await authenticateRequest(makeRequest({ authorization: 'Bearer validkey' }), 'my-slug', deps);
    assert.equal((deps.loadClientCredentials as any).mock.calls.length, 0);
  });

  it('falls back to loadClientCredentials in legacy flow when catalog has no creds', async () => {
    const deps = makeDeps({
      getMcpConnection: mock.fn(async () => fakeConnection),
      getMcpCatalog: mock.fn(async () => ({})),
    });
    await authenticateRequest(makeRequest({ authorization: 'Bearer validkey' }), 'my-slug', deps);
    assert.equal((deps.loadClientCredentials as any).mock.calls.length, 1);
  });

  // --- Trusted header (JWT pre-auth) path ---

  it('uses x-mcp-user-id header from local proxy', async () => {
    const deps = makeDeps({
      getUserById: mock.fn(async () => fakeUser),
      getMcpConnection: mock.fn(async () => fakeConnection),
    });
    const req = makeRequest({}) as any;
    req.headers['x-mcp-user-id'] = 'u1';
    req.socket = { remoteAddress: '127.0.0.1' };
    await authenticateRequest(req, 'google-docs', deps);
    assert.equal((deps.getUserById as any).mock.calls.length, 1);
  });

  it('ignores x-mcp-user-id header from non-local address', async () => {
    const deps = makeDeps();
    const req = makeRequest({ authorization: 'Bearer validkey' }) as any;
    req.headers['x-mcp-user-id'] = '999';
    req.socket = { remoteAddress: '10.0.0.1' };
    // Should fall through to API key path (validkey), not use getUserById
    await authenticateRequest(req, 'google-docs', deps);
    assert.equal((deps.getUserById as any).mock.calls.length, 0);
  });

  it('throws 401 when trusted user ID not found', async () => {
    const deps = makeDeps({
      getUserById: mock.fn(async () => null),
    });
    const req = makeRequest({}) as any;
    req.headers['x-mcp-user-id'] = '999';
    req.socket = { remoteAddress: '::1' };
    try {
      await authenticateRequest(req, 'google-docs', deps);
      assert.fail('expected throw');
    } catch (e: any) {
      assert.equal(e.status, 401);
    }
  });

  it('accepts x-mcp-user-id from ::ffff:127.0.0.1 (IPv4-mapped IPv6)', async () => {
    const deps = makeDeps({
      getUserById: mock.fn(async () => fakeUser),
      getMcpConnection: mock.fn(async () => fakeConnection),
    });
    const req = makeRequest({}) as any;
    req.headers['x-mcp-user-id'] = 'u1';
    req.socket = { remoteAddress: '::ffff:127.0.0.1' };
    await authenticateRequest(req, 'google-docs', deps);
    assert.equal((deps.getUserById as any).mock.calls.length, 1);
  });

  it('routes outline connections through createOutlineSession', async () => {
    const outlineConnection = { ...fakeConnection, mcpSlug: 'outline', provider: 'outline' };
    const deps = makeDeps({
      getMcpConnectionByInstanceId: mock.fn(async () => outlineConnection),
    });
    await authenticateRequest(makeRequest({ authorization: 'Bearer validkey.inst1' }), 'outline', deps);
    assert.equal((deps.createOutlineSession as any).mock.calls.length, 1);
    assert.equal((deps.createUserSessionFromConnection as any).mock.calls.length, 0);
    assert.equal((deps.createClickUpSession as any).mock.calls.length, 0);
  });

  it('routes clickup connections through createClickUpSession (regression guard)', async () => {
    const clickUpConnection = { ...fakeConnection, mcpSlug: 'clickup', provider: 'clickup' };
    const deps = makeDeps({
      getMcpConnectionByInstanceId: mock.fn(async () => clickUpConnection),
    });
    await authenticateRequest(makeRequest({ authorization: 'Bearer validkey.inst1' }), 'clickup', deps);
    assert.equal((deps.createClickUpSession as any).mock.calls.length, 1);
    assert.equal((deps.createOutlineSession as any).mock.calls.length, 0);
  });

  it('routes github connections through createGitHubSession', async () => {
    // Without this branch a GitHub connection falls through to the Google
    // path: auth passes and every tool then reports "GitHub not connected".
    const githubConnection = { ...fakeConnection, mcpSlug: 'github', provider: 'github' };
    const deps = makeDeps({
      getMcpConnectionByInstanceId: mock.fn(async () => githubConnection),
    });
    await authenticateRequest(makeRequest({ authorization: 'Bearer validkey.inst1' }), 'github', deps);
    assert.equal((deps.createGitHubSession as any).mock.calls.length, 1);
    assert.equal((deps.createUserSessionFromConnection as any).mock.calls.length, 0);
  });
});

// The Admin MCP is gated on WHO is calling, and on nothing else: scopes can be
// requested by anyone, an instance id skips ownership, and the global Google
// token fallback would otherwise hand any user a session for any slug.
describe('Admin MCP (slug "admin")', () => {
  const savedAdmins = process.env.ADMIN_EMAILS;
  beforeEach(() => { process.env.ADMIN_EMAILS = 'boss@example.com, Ops@Example.com'; });
  const restore = () => {
    if (savedAdmins === undefined) delete process.env.ADMIN_EMAILS;
    else process.env.ADMIN_EMAILS = savedAdmins;
  };

  const admin = { id: 7, email: 'ops@example.com', tokens: { refresh_token: 'rt' } };
  const adminConnection = { instanceId: 'adm1', userId: 7, mcpSlug: 'admin', provider: 'admin', providerTokens: {} };

  it('refuses a non-admin with 403 even though their Google token would open any other slug', async () => {
    const deps = makeDeps();
    try {
      await authenticateRequest(makeRequest({ authorization: 'Bearer validkey' }), 'admin', deps);
      assert.fail('should have thrown');
    } catch (e: any) {
      assert.equal(e.status, 403);
      assert.match(e.statusText, /administrators only/);
    } finally { restore(); }
    assert.equal((deps.createUserSession as any).mock.calls.length, 0);
    assert.equal((deps.createAdminSession as any).mock.calls.length, 0);
  });

  it('refuses a non-admin holding a real admin instance id', async () => {
    const deps = makeDeps({ getMcpConnectionByInstanceId: mock.fn(async () => adminConnection) });
    try {
      await authenticateRequest(makeRequest({ authorization: 'Bearer validkey.adm1' }), 'admin', deps);
      assert.fail('should have thrown');
    } catch (e: any) {
      assert.equal(e.status, 403);
    } finally { restore(); }
  });

  it('gives an admin an admin session without looking up any connection', async () => {
    const deps = makeDeps({ getUserByApiKey: mock.fn(async () => admin) });
    try {
      await authenticateRequest(makeRequest({ authorization: 'Bearer adminkey.adm1' }), 'admin', deps);
    } finally { restore(); }
    assert.equal((deps.createAdminSession as any).mock.calls.length, 1);
    assert.equal((deps.getMcpConnectionByInstanceId as any).mock.calls.length, 0);
    assert.equal((deps.getMcpConnection as any).mock.calls.length, 0);
  });

  it('refuses an admin instance id replayed against another server', async () => {
    // The caller's own instance: someone else's is already a 404 (ownership).
    const own = { ...adminConnection, userId: fakeUser.id };
    const deps = makeDeps({ getMcpConnectionByInstanceId: mock.fn(async () => own) });
    try {
      await authenticateRequest(makeRequest({ authorization: 'Bearer validkey.adm1' }), 'google-docs', deps);
      assert.fail('should have thrown');
    } catch (e: any) {
      assert.equal(e.status, 400);
    } finally { restore(); }
    assert.equal((deps.createUserSessionFromConnection as any).mock.calls.length, 0);
  });
});

// The Storage MCP keys its data by the CALLER, so the session comes from the
// authenticated user — never from a connection, whose owner may be someone else.
/** Makes the shared fake user an admin for one describe block: Storage and Sandbox are admin-only. */
function asAdmin() {
  const saved = process.env.ADMIN_EMAILS;
  beforeEach(() => { process.env.ADMIN_EMAILS = fakeUser.email; });
  afterEach(() => {
    if (saved === undefined) delete process.env.ADMIN_EMAILS;
    else process.env.ADMIN_EMAILS = saved;
  });
}

/** authenticateRequest for a caller who is not an admin must answer 403 and build no session. */
async function assertNonAdminRefused(slug: string, deps: AuthDeps) {
  process.env.ADMIN_EMAILS = 'boss@example.com';
  await assert.rejects(authenticateRequest(makeRequest({ authorization: 'Bearer validkey' }), slug, deps), (e: any) => e.status === 403);
}

describe('Storage MCP (slug "storage")', () => {
  asAdmin();
  const storageConnection = { instanceId: 'sto1', userId: 99, mcpSlug: 'storage', provider: 'storage', providerTokens: {} };

  it('refuses a non-admin with 403: Storage is admin-only', async () => {
    const deps = makeDeps();
    await assertNonAdminRefused('storage', deps);
    assert.equal((deps.createStorageSession as any).mock.calls.length, 0);
  });

  it('builds a storage session for the caller, keeping the instance id when it is their own connector', async () => {
    const own = { ...storageConnection, userId: fakeUser.id };
    const deps = makeDeps({ getMcpConnectionByInstanceId: mock.fn(async () => own) });
    await authenticateRequest(makeRequest({ authorization: 'Bearer validkey.sto1' }), 'storage', deps);
    const calls = (deps.createStorageSession as any).mock.calls;
    assert.equal(calls.length, 1);
    assert.equal(calls[0].arguments[0], fakeUser);
    assert.equal(calls[0].arguments[1], 'sto1');
    assert.equal((deps.createUserSessionFromConnection as any).mock.calls.length, 0);
    assert.equal((deps.createUserSession as any).mock.calls.length, 0);
  });

  it('drops an instance id that belongs to someone else, or to another service, from the session', async () => {
    for (const connection of [storageConnection, { ...storageConnection, userId: fakeUser.id, mcpSlug: 'google-docs' }, null]) {
      const deps = makeDeps({ getMcpConnectionByInstanceId: mock.fn(async () => connection) });
      await authenticateRequest(makeRequest({ authorization: 'Bearer validkey.sto1' }), 'storage', deps);
      const calls = (deps.createStorageSession as any).mock.calls;
      assert.equal(calls[0].arguments[0], fakeUser, 'still the caller');
      assert.equal(calls[0].arguments[1], undefined);
    }
  });

  it('never falls back to a Google session when the caller has no storage connection', async () => {
    const deps = makeDeps();
    await authenticateRequest(makeRequest({ authorization: 'Bearer validkey' }), 'storage', deps);
    assert.equal((deps.createStorageSession as any).mock.calls.length, 1);
    assert.equal((deps.createUserSession as any).mock.calls.length, 0);
  });

  it('refuses a storage instance id replayed against another server', async () => {
    const own = { ...storageConnection, userId: fakeUser.id };
    const deps = makeDeps({ getMcpConnectionByInstanceId: mock.fn(async () => own) });
    try {
      await authenticateRequest(makeRequest({ authorization: 'Bearer validkey.sto1' }), 'google-docs', deps);
      assert.fail('should have thrown');
    } catch (e: any) {
      assert.equal(e.status, 400);
    }
    assert.equal((deps.createUserSessionFromConnection as any).mock.calls.length, 0);
  });
});

// The Sandbox MCP runs on the platform's key with a per-user sandbox and
// quota, so like Storage it is answered from the caller alone.
describe('Sandbox MCP (slug "sandbox")', () => {
  asAdmin();
  const sandboxConnection = { instanceId: 'sbx1', userId: 99, mcpSlug: 'sandbox', provider: 'sandbox', providerTokens: {} };

  it('refuses a non-admin with 403: Sandbox is admin-only', async () => {
    const deps = makeDeps();
    await assertNonAdminRefused('sandbox', deps);
    assert.equal((deps.createSandboxSession as any).mock.calls.length, 0);
  });

  it('builds a sandbox session for the caller, keeping only their own instance id', async () => {
    const own = makeDeps({ getMcpConnectionByInstanceId: mock.fn(async () => ({ ...sandboxConnection, userId: fakeUser.id })) });
    await authenticateRequest(makeRequest({ authorization: 'Bearer validkey.sbx1' }), 'sandbox', own);
    const calls = (own.createSandboxSession as any).mock.calls;
    assert.deepEqual([calls[0].arguments[0], calls[0].arguments[1]], [fakeUser, 'sbx1']);
    assert.equal((own.createStorageSession as any).mock.calls.length, 0);

    // A storage connector of the caller's own is not a sandbox connector.
    const other = makeDeps({ getMcpConnectionByInstanceId: mock.fn(async () => ({ ...sandboxConnection, userId: fakeUser.id, mcpSlug: 'storage' })) });
    await authenticateRequest(makeRequest({ authorization: 'Bearer validkey.sbx1' }), 'sandbox', other);
    assert.equal((other.createSandboxSession as any).mock.calls[0].arguments[1], undefined);
    assert.equal((other.createUserSession as any).mock.calls.length, 0);
  });

  it('refuses a sandbox instance id replayed against another server', async () => {
    const own = { ...sandboxConnection, userId: fakeUser.id };
    const deps = makeDeps({ getMcpConnectionByInstanceId: mock.fn(async () => own) });
    await assert.rejects(
      authenticateRequest(makeRequest({ authorization: 'Bearer validkey.sbx1' }), 'google-docs', deps),
      (e: any) => e.status === 400 && /Sandbox MCP only/.test(e.statusText),
    );
  });
});

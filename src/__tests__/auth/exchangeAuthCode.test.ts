import assert from 'node:assert/strict';
import { describe, it, before } from 'node:test';
import crypto from 'crypto';

// We need to mock the storage layer before importing exchangeAuthCode.
// Since exchangeAuthCode uses module-level imports (consumeAuthCode, verifyPKCE),
// we test it indirectly through the exported function with pre-seeded auth codes.
import { exchangeAuthCode, storeAuthCode } from '../../website/oauthServer.js';
import { createOrUpdateUser, regenerateApiKeyByUserId } from '../../userStore.js';

// Codes are issued for real accounts: the exchange re-reads the user, to
// refuse a code issued before an API key regeneration.
let userId: number;
let otherUserId: number;
const dummyTokens = { access_token: 'a', refresh_token: 'r', scope: '', token_type: 'Bearer', expiry_date: Date.now() + 3_600_000 };

// Helper: create a valid PKCE challenge/verifier pair
function makePKCE(): { verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

// Helper: seed an auth code into the store
async function seedAuthCode(code: string, overrides: Record<string, any> = {}): Promise<{ verifier: string }> {
  const { verifier, challenge } = makePKCE();
  await storeAuthCode(code, {
    userId,
    clientId: 'client-1',
    codeChallenge: challenge,
    codeChallengeMethod: 'S256',
    redirectUri: 'https://example.com/callback',
    expiresAt: Date.now() + 600_000,
    scope: 'mcp',
    ...overrides,
  });
  return { verifier };
}

describe('exchangeAuthCode', () => {
  before(async () => {
    userId = (await createOrUpdateUser({ email: 'code-a@example.com', googleId: 'g-code-a', name: 'A' }, dummyTokens as any)).id!;
    otherUserId = (await createOrUpdateUser({ email: 'code-b@example.com', googleId: 'g-code-b', name: 'B' }, dummyTokens as any)).id!;
  });

  it('rejects unsupported grant_type', async () => {
    const result = await exchangeAuthCode({
      grant_type: 'client_credentials',
      code: 'any',
      code_verifier: 'any',
    });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error, 'unsupported_grant_type');
      assert.equal(result.status, 400);
    }
  });

  it('rejects missing code', async () => {
    const result = await exchangeAuthCode({
      grant_type: 'authorization_code',
      code: '',
      code_verifier: 'any',
    });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error, 'invalid_request');
      assert.ok(result.errorDescription?.includes('Missing'));
    }
  });

  it('rejects missing code_verifier', async () => {
    const result = await exchangeAuthCode({
      grant_type: 'authorization_code',
      code: 'any',
      code_verifier: '',
    });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error, 'invalid_request');
    }
  });

  it('rejects expired or invalid auth code', async () => {
    const result = await exchangeAuthCode({
      grant_type: 'authorization_code',
      code: 'nonexistent-code',
      code_verifier: 'any',
    });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error, 'invalid_grant');
      assert.ok(result.errorDescription?.includes('expired'));
    }
  });

  it('rejects client_id mismatch', async () => {
    const code = crypto.randomBytes(16).toString('hex');
    const { verifier } = await seedAuthCode(code, { clientId: 'client-1' });

    const result = await exchangeAuthCode({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      client_id: 'wrong-client',
    });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error, 'invalid_grant');
      assert.ok(result.errorDescription?.includes('client_id'));
    }
  });

  it('rejects redirect_uri mismatch', async () => {
    const code = crypto.randomBytes(16).toString('hex');
    const { verifier } = await seedAuthCode(code, { redirectUri: 'https://example.com/callback' });

    const result = await exchangeAuthCode({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      redirect_uri: 'https://evil.com/callback',
    });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error, 'invalid_grant');
      assert.ok(result.errorDescription?.includes('redirect_uri'));
    }
  });

  it('rejects invalid PKCE verifier', async () => {
    const code = crypto.randomBytes(16).toString('hex');
    await seedAuthCode(code);

    const result = await exchangeAuthCode({
      grant_type: 'authorization_code',
      code,
      code_verifier: 'wrong-verifier',
    });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error, 'invalid_grant');
      assert.ok(result.errorDescription?.includes('PKCE'));
    }
  });

  it('succeeds with valid params and returns the user id, never an API key', async () => {
    const code = crypto.randomBytes(16).toString('hex');
    const { verifier } = await seedAuthCode(code, {
      userId: otherUserId,
      clientId: 'client-1',
      scope: 'mcp:slack',
    });

    const result = await exchangeAuthCode({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      client_id: 'client-1',
    });
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.userId, otherUserId);
      assert.equal('apiKey' in result, false);
      assert.equal(result.scope, 'mcp:slack');
      assert.equal(result.clientId, 'client-1');
    }
  });

  it('lets only one of two concurrent exchanges of the same code succeed', async () => {
    const code = crypto.randomBytes(16).toString('hex');
    const { verifier } = await seedAuthCode(code);
    const params = { grant_type: 'authorization_code', code, code_verifier: verifier };
    const results = await Promise.all([exchangeAuthCode(params), exchangeAuthCode(params)]);
    assert.equal(results.filter(r => r.ok).length, 1);
  });

  it('spends a code even when the exchange fails validation', async () => {
    const code = crypto.randomBytes(16).toString('hex');
    const { verifier } = await seedAuthCode(code);
    const wrong = await exchangeAuthCode({ grant_type: 'authorization_code', code, code_verifier: 'wrong' });
    assert.equal(wrong.ok, false);
    const retry = await exchangeAuthCode({ grant_type: 'authorization_code', code, code_verifier: verifier });
    assert.equal(retry.ok, false, 'single-use: a failed attempt burns it (RFC 6749 §4.1.2)');
  });

  it('uses default scope "mcp" when auth code has no scope', async () => {
    const code = crypto.randomBytes(16).toString('hex');
    const { verifier } = await seedAuthCode(code, { scope: undefined });

    const result = await exchangeAuthCode({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
    });
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.scope, 'mcp');
    }
  });

  it('auth code is single-use (second exchange fails)', async () => {
    const code = crypto.randomBytes(16).toString('hex');
    const { verifier } = await seedAuthCode(code);

    const first = await exchangeAuthCode({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
    });
    assert.equal(first.ok, true);

    const second = await exchangeAuthCode({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
    });
    assert.equal(second.ok, false);
    if (!second.ok) {
      assert.equal(second.error, 'invalid_grant');
    }
  });

  it('allows omitting client_id and redirect_uri (skips validation)', async () => {
    const code = crypto.randomBytes(16).toString('hex');
    const { verifier } = await seedAuthCode(code);

    const result = await exchangeAuthCode({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      // no client_id or redirect_uri
    });
    assert.equal(result.ok, true);
  });

  it('refuses a malformed field without spending the code', async () => {
    const code = crypto.randomBytes(16).toString('hex');
    const { verifier } = await seedAuthCode(code);
    const bad = await exchangeAuthCode({ grant_type: 'authorization_code', code, code_verifier: 12345 as any });
    assert.equal(bad.ok, false);
    if (!bad.ok) {
      assert.equal(bad.status, 400);
      assert.equal(bad.error, 'invalid_request');
    }
    const retry = await exchangeAuthCode({ grant_type: 'authorization_code', code, code_verifier: verifier });
    assert.equal(retry.ok, true, 'the corrected request still redeems the code');
  });

  it('refuses a code issued before the API key was regenerated', async () => {
    const stale = crypto.randomBytes(16).toString('hex');
    const { verifier: staleVerifier } = await seedAuthCode(stale, { userId: otherUserId });
    await regenerateApiKeyByUserId(otherUserId);
    const fresh = crypto.randomBytes(16).toString('hex');
    const { verifier: freshVerifier } = await seedAuthCode(fresh, { userId: otherUserId });

    const refused = await exchangeAuthCode({ grant_type: 'authorization_code', code: stale, code_verifier: staleVerifier });
    assert.equal(refused.ok, false);
    if (!refused.ok) {
      assert.equal(refused.error, 'invalid_grant');
      assert.match(refused.errorDescription ?? '', /regenerated/);
    }
    const accepted = await exchangeAuthCode({ grant_type: 'authorization_code', code: fresh, code_verifier: freshVerifier });
    assert.equal(accepted.ok, true, 'a code authorized after the rotation still works');
  });

  it('refuses a code whose account no longer exists', async () => {
    const code = crypto.randomBytes(16).toString('hex');
    const { verifier } = await seedAuthCode(code, { userId: 987654 });
    const result = await exchangeAuthCode({ grant_type: 'authorization_code', code, code_verifier: verifier });
    assert.equal(result.ok, false);
  });
});

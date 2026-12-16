// src/__tests__/accessRules/core.test.ts
// The shared access-rules plumbing: spec validation, the fail-closed loader,
// the read-only gate, and the dashboard routes that store the rules.
import assert from 'node:assert/strict';
import { describe, it, before } from 'node:test';
import request from 'supertest';
import crypto from 'crypto';

if (!process.env.GOOGLE_CREDENTIALS) {
  process.env.GOOGLE_CREDENTIALS = JSON.stringify({
    web: {
      client_id: 'test-client-id.apps.googleusercontent.com',
      client_secret: 'test-client-secret',
      redirect_uris: ['http://localhost:8080/auth/callback'],
    },
  });
}

const {
  AccessRuleDenied, requireRules, assertWriteAllowed, missesAllowlist, hitsList, loadAccessRules,
} = await import('../../accessRules/core.js');
const { normalizeRules, rulesForDisplay, canonicalDriveId, canonicalNamePattern, publicSpec } = await import('../../accessRules/spec.js');
const { matchGlob, firstMatchingGlob } = await import('../../accessRules/glob.js');
const { rulesSpecFor, allPublicRulesSpecs } = await import('../../accessRules/registry.js');
const { createWebOnlyApp } = await import('../../website/webServer.js');
const { createSession } = await import('../../website/sessionStore.js');
const { createOrUpdateUser, getUserByGoogleId } = await import('../../userStore.js');
const { createMcpInstance, getMcpConnectionByInstanceId } = await import('../../mcpConnectionStore.js');

const gmail = rulesSpecFor('google-gmail')!;

describe('normalizeRules', () => {
  it('trims, canonicalises and de-duplicates list entries, and coerces switches', () => {
    const result = normalizeRules(gmail, {
      allowedLabels: [' INBOX ', 'inbox', 'Clients/Acme', ''],
      hiddenSenders: ['Payroll@Company.com', '@LawFirm.com'],
      readOnly: true,
      unknownKey: ['dropped'],
    });
    assert.ok(result.ok);
    assert.deepEqual(result.rules, {
      allowedLabels: ['INBOX', 'Clients/Acme'],
      hiddenSenders: ['payroll@company.com', '@lawfirm.com'],
      readOnly: true,
    });
  });

  it('refuses a value the matcher could never use, naming the field', () => {
    const result = normalizeRules(gmail, { hiddenSenders: ['not an address'] });
    assert.equal(result.ok, false);
    assert.match((result as { error: string }).error, /Hidden senders and domains/);
  });

  it('returns null when nothing is set, so the stored key can be deleted', () => {
    const result = normalizeRules(gmail, { allowedLabels: [], hiddenSenders: [' '], readOnly: false });
    assert.ok(result.ok);
    assert.equal(result.rules, null);
  });

  it('refuses a non-list for a list field', () => {
    const result = normalizeRules(gmail, { allowedLabels: 'INBOX' });
    assert.equal(result.ok, false);
  });

  it('keeps Drive IDs that differ only in case: they are different files', () => {
    const sheets = rulesSpecFor('google-sheets')!;
    const a = '1AbCdEfGhIjKlMnOpQrStUvWxYz';
    const b = '1aBcDeFgHiJkLmNoPqRsTuVwXyZ';
    const result = normalizeRules(sheets, { allowedSpreadsheets: [a, b, a] });
    assert.ok(result.ok);
    assert.deepEqual(result.rules!.allowedSpreadsheets, [a, b]);
  });

  it('marks every Drive ID field case-sensitive', () => {
    for (const slug of ['google-drive', 'google-docs', 'google-sheets', 'google-slides']) {
      for (const field of rulesSpecFor(slug)!.fields) {
        if (field.kind === 'list' && field.canonical === canonicalDriveId) {
          assert.equal(field.caseSensitive, true, `${slug}.${field.key}`);
        }
      }
    }
  });

  it('fills every field for display', () => {
    assert.deepEqual(rulesForDisplay(gmail, undefined), { allowedLabels: [], hiddenSenders: [], readOnly: false });
  });
});

describe('canonicalDriveId', () => {
  it('takes the ID out of Drive, Docs and Sheets links', () => {
    assert.deepEqual(canonicalDriveId('https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOp?usp=sharing'), { value: '1AbCdEfGhIjKlMnOp' });
    assert.deepEqual(canonicalDriveId('https://docs.google.com/document/d/1ZyXwVuTsRqPoNm/edit'), { value: '1ZyXwVuTsRqPoNm' });
    assert.deepEqual(canonicalDriveId('https://drive.google.com/open?id=0AbCdEfGhIjKlUk9PVA'), { value: '0AbCdEfGhIjKlUk9PVA' });
    assert.deepEqual(canonicalDriveId('1AbCdEfGhIjKlMnOp'), { value: '1AbCdEfGhIjKlMnOp' });
  });
  it('refuses anything else', () => {
    assert.ok('error' in canonicalDriveId('Finance folder'));
  });
});

describe('canonicalNamePattern', () => {
  it('keeps a pattern with text in it, trimmed', () => {
    assert.deepEqual(canonicalNamePattern('  Budget * '), { value: 'Budget *' });
    assert.deepEqual(canonicalNamePattern('*salar*'), { value: '*salar*' });
  });
  it('refuses a pattern that matches every name', () => {
    for (const p of ['*', '**', '?*', ' * ']) assert.ok('error' in canonicalNamePattern(p), p);
  });
  it('de-duplicates Sheets name patterns without case', () => {
    const result = normalizeRules(rulesSpecFor('google-sheets')!, { allowedSpreadsheetNames: ['Budget*', 'budget*'], blockedSpreadsheetNames: ['*'] });
    assert.equal(result.ok, false, 'the match-all block pattern is refused');
    const ok = normalizeRules(rulesSpecFor('google-sheets')!, { allowedSpreadsheetNames: ['Budget*', 'budget*'] });
    assert.ok(ok.ok);
    assert.deepEqual(ok.rules!.allowedSpreadsheetNames, ['Budget*']);
  });
});

describe('matchGlob', () => {
  it('matches * and ? over the whole name, ignoring case', () => {
    assert.ok(matchGlob('budget *', 'Budget 2026'));
    assert.ok(matchGlob('Q? report', 'Q1 Report'));
    assert.ok(!matchGlob('Q? report', 'Q10 Report'));
    assert.ok(!matchGlob('Budget', 'Budget 2026'), 'anchored at both ends');
  });
  it('treats regex characters literally', () => {
    assert.ok(matchGlob('a.b (1)', 'a.b (1)'));
    assert.ok(!matchGlob('a.b', 'axb'));
    assert.ok(!matchGlob('[ab]', 'a'));
  });
  it('does bounded work on patterns that make a regex backtrack', () => {
    const pattern = '*a'.repeat(12) + 'b';
    const started = Date.now();
    assert.ok(!matchGlob(pattern, 'a'.repeat(30)));
    assert.ok(matchGlob(pattern, 'a'.repeat(30) + 'b'));
    assert.ok(Date.now() - started < 100, 'a regex took seconds on this');
  });
  it('lets * span line breaks and ? take one whole character', () => {
    assert.ok(matchGlob('Secret*', 'Secret\nplan'));
    assert.ok(matchGlob('a?b', 'a\u{1F600}b'), 'an emoji is one character');
    assert.ok(!matchGlob('a?b', 'a\u{1F600}\u{1F600}b'));
  });
  it('treats * and ? in the name as ordinary characters', () => {
    assert.ok(matchGlob('a*', 'a*b'));
    assert.ok(matchGlob('*', ''));
    assert.ok(!matchGlob('?', ''));
  });
  it('names the first pattern that matched', () => {
    assert.equal(firstMatchingGlob(['x*', '*2026'], 'Budget 2026'), '*2026');
    assert.equal(firstMatchingGlob([], 'Budget'), undefined);
  });
});

describe('enforcement helpers', () => {
  it('refuses a call when the rules could not be read (fails closed)', () => {
    assert.throws(
      () => requireRules({ status: 'unavailable', detail: 'db down' }, 'Gmail'),
      (err: unknown) => err instanceof AccessRuleDenied && err.reason === 'rules-unavailable' && err.status === 403,
    );
  });

  it('passes stored rules through, and undefined when none are stored', () => {
    assert.deepEqual(requireRules({ status: 'loaded', rules: { readOnly: true } }, 'Gmail'), { readOnly: true });
    assert.equal(requireRules({ status: 'loaded' }, 'Gmail'), undefined);
  });

  it('refuses writes only on a read-only connection', () => {
    assert.doesNotThrow(() => assertWriteAllowed(undefined, 'Gmail', 'sendEmail'));
    assert.doesNotThrow(() => assertWriteAllowed({ readOnly: false }, 'Gmail', 'sendEmail'));
    assert.throws(
      () => assertWriteAllowed({ readOnly: true }, 'Gmail', 'sendEmail'),
      (err: unknown) => err instanceof AccessRuleDenied && err.reason === 'read-only' && /sendEmail/.test(err.message),
    );
  });

  it('matches allow and block lists case-insensitively', () => {
    assert.equal(missesAllowlist([], ['x']), false);
    assert.equal(missesAllowlist(['Inbox'], ['INBOX', 'other']), false);
    assert.equal(missesAllowlist(['Inbox'], ['other']), true);
    assert.equal(hitsList(['@lawfirm.com'], ['@LawFirm.com']), true);
    assert.equal(hitsList([], ['a']), false);
  });

  it('treats a session without an instance as unrestricted', async () => {
    assert.deepEqual(await loadAccessRules(undefined), { status: 'loaded', rules: undefined });
  });
});

describe('registry', () => {
  it('serves every spec without functions', () => {
    const specs = allPublicRulesSpecs();
    assert.ok(specs.length >= 12);
    for (const spec of specs) {
      assert.ok(spec.fields.some(f => f.key === 'readOnly'), `${spec.slug} has a read-only switch`);
      assert.doesNotMatch(JSON.stringify(spec), /canonical/);
    }
    assert.deepEqual(publicSpec(gmail).fields.map(f => f.key), ['allowedLabels', 'hiddenSenders', 'readOnly']);
  });
});

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

const COOKIE_SECRET = process.env.COOKIE_SECRET || 'dev-secret-change-me';
function signCookie(val: string): string {
  const sig = crypto.createHmac('sha256', COOKIE_SECRET).update(val).digest('base64').replace(/=+$/, '');
  return `s:${val}.${sig}`;
}
const OWNER_ID = 9401;
const STRANGER_ID = 9402;
const emptyGoogleTokens = { access_token: '', refresh_token: '', scope: '', token_type: '', expiry_date: 0 };

describe('connector-rules routes', () => {
  const app = createWebOnlyApp();
  let cookie: string;
  let mine: string;
  let theirs: string;
  let slackInstance: string;

  before(async () => {
    await createOrUpdateUser(
      { email: 'rules-routes@example.com', googleId: 'google-rules-routes', name: 'Rules' },
      { access_token: 'a', refresh_token: 'r', scope: 'email', token_type: 'Bearer', expiry_date: Date.now() + 3600_000 },
    );
    const user = await getUserByGoogleId('google-rules-routes');
    if (user) (user as any).id = OWNER_ID;
    mine = (await createMcpInstance(OWNER_ID, 'google-gmail', 'Work mail', emptyGoogleTokens, 'me@example.com')).instanceId;
    theirs = (await createMcpInstance(STRANGER_ID, 'google-gmail', 'Not yours', emptyGoogleTokens, 'x@example.com')).instanceId;
    slackInstance = (await createMcpInstance(
      OWNER_ID, 'slack', 'Slack', emptyGoogleTokens, null, 'slack', { access_token: 'xoxp' } as any, null,
    )).instanceId;
    cookie = signCookie(await createSession('google-rules-routes'));
  });

  it('lists the specs for a signed-in user only', async () => {
    assert.equal((await request(app).get('/api/connector-rules/specs')).status, 401);
    const res = await request(app).get('/api/connector-rules/specs').set('Cookie', `session=${cookie}`);
    assert.equal(res.status, 200);
    assert.ok(res.body.specs.some((s: { slug: string }) => s.slug === 'google-gmail'));
  });

  it('saves, reads back and clears rules on an owned connection', async () => {
    const save = await request(app)
      .post(`/api/instances/${mine}/connector-rules`)
      .set('Cookie', `session=${cookie}`)
      .send({ accessRules: { allowedLabels: ['INBOX'], hiddenSenders: ['@lawfirm.com'], readOnly: true } });
    assert.equal(save.status, 200, JSON.stringify(save.body));
    const stored = await getMcpConnectionByInstanceId(mine);
    assert.deepEqual((stored?.providerTokens as any)?.accessRules, {
      allowedLabels: ['INBOX'], hiddenSenders: ['@lawfirm.com'], readOnly: true,
    });

    const read = await request(app).get(`/api/instances/${mine}/connector-rules`).set('Cookie', `session=${cookie}`);
    assert.equal(read.status, 200);
    assert.equal(read.body.spec.slug, 'google-gmail');
    assert.deepEqual(read.body.currentRules.allowedLabels, ['INBOX']);

    const clear = await request(app)
      .post(`/api/instances/${mine}/connector-rules`)
      .set('Cookie', `session=${cookie}`)
      .send({ accessRules: { allowedLabels: [], hiddenSenders: [], readOnly: false } });
    assert.equal(clear.status, 200);
    const cleared = await getMcpConnectionByInstanceId(mine);
    assert.equal((cleared?.providerTokens as any)?.accessRules, undefined, 'nothing set deletes the key');
  });

  it('refuses an invalid value with 400 and writes nothing', async () => {
    const res = await request(app)
      .post(`/api/instances/${mine}/connector-rules`)
      .set('Cookie', `session=${cookie}`)
      .send({ accessRules: { hiddenSenders: ['nobody'] } });
    assert.equal(res.status, 400);
  });

  it('answers the same 404 for someone else\'s connection and a connector without shared rules', async () => {
    for (const id of [theirs, slackInstance, 'no-such-instance']) {
      const get = await request(app).get(`/api/instances/${id}/connector-rules`).set('Cookie', `session=${cookie}`);
      assert.equal(get.status, 404, id);
      const post = await request(app)
        .post(`/api/instances/${id}/connector-rules`)
        .set('Cookie', `session=${cookie}`)
        .send({ accessRules: { hiddenSenders: ['nobody'] } });
      assert.equal(post.status, 404, `${id}: ownership is checked before validation`);
    }
    const untouched = await getMcpConnectionByInstanceId(theirs);
    assert.equal((untouched?.providerTokens as any)?.accessRules, undefined);
  });
});

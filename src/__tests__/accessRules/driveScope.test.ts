// src/__tests__/accessRules/driveScope.test.ts
import assert from 'node:assert/strict';
import { describe, it, beforeEach } from 'node:test';

const {
  checkDriveFile, assertDriveFileInScope, assertDriveCreateTarget, filterDriveFilesInScope,
  hiddenByRulesNote, __clearDriveScopeCache, driveNodeFromFile,
} = await import('../../accessRules/driveScope.js');
const { AccessRuleDenied } = await import('../../accessRules/core.js');

/**
 * root
 *  ├─ clients (allowed in most tests)
 *  │   ├─ acme
 *  │   │   └─ contract.doc
 *  │   └─ hr (blocked in some tests)
 *  │       └─ salaries.sheet
 *  └─ personal
 *      └─ diary.doc
 * shared drive SD1 → sd-doc
 * shared-with-me orphan: parent "hidden-folder" returns 404
 */
const TREE: Record<string, { parents: string[]; driveId?: string } | 'forbidden'> = {
  root: { parents: [] },
  clients: { parents: ['root'] },
  acme: { parents: ['clients'] },
  'contract.doc': { parents: ['acme'] },
  hr: { parents: ['clients'] },
  'salaries.sheet': { parents: ['hr'] },
  personal: { parents: ['root'] },
  'diary.doc': { parents: ['personal'] },
  SD1: { parents: [], driveId: 'SD1' },
  'sd-doc': { parents: ['SD1'], driveId: 'SD1' },
  'orphan.doc': { parents: ['hidden-folder'] },
  'hidden-folder': 'forbidden',
};

let calls = 0;
const drive = {
  files: {
    async get({ fileId }: { fileId: string }) {
      calls++;
      const node = TREE[fileId];
      if (!node || node === 'forbidden') throw Object.assign(new Error('nope'), { code: node ? 403 : 404 });
      return { data: { id: fileId, name: fileId, parents: node.parents, driveId: node.driveId ?? null } };
    },
  },
};
const ctx = { cacheKey: 'test', label: 'Google Docs' };

describe('driveScope', () => {
  beforeEach(() => { __clearDriveScopeCache(); calls = 0; });

  it('allows everything without rules', async () => {
    assert.deepEqual(await checkDriveFile(drive, 'diary.doc', undefined, ctx), { allowed: true });
    assert.equal(calls, 0, 'no lookups when nothing is restricted');
  });

  it('allows files at any depth under an allowed folder, and refuses the rest', async () => {
    const rules = { allowedFolders: ['clients'] };
    assert.deepEqual(await checkDriveFile(drive, 'contract.doc', rules, ctx), { allowed: true });
    assert.deepEqual(await checkDriveFile(drive, 'clients', rules, ctx), { allowed: true });
    assert.deepEqual(await checkDriveFile(drive, 'diary.doc', rules, ctx), { allowed: false, reason: 'not-allowed' });
  });

  it('lets a blocked folder win inside an allowed one', async () => {
    const rules = { allowedFolders: ['clients'], blockedFolders: ['hr'] };
    assert.deepEqual(await checkDriveFile(drive, 'salaries.sheet', rules, ctx), { allowed: false, reason: 'hidden' });
    assert.deepEqual(await checkDriveFile(drive, 'hr', rules, ctx), { allowed: false, reason: 'hidden' });
    assert.deepEqual(await checkDriveFile(drive, 'contract.doc', rules, ctx), { allowed: true });
  });

  it('allows files in an allowed shared drive', async () => {
    const rules = { allowedSharedDrives: ['SD1'] };
    assert.deepEqual(await checkDriveFile(drive, 'sd-doc', rules, ctx), { allowed: true });
    assert.deepEqual(await checkDriveFile(drive, 'contract.doc', rules, ctx), { allowed: false, reason: 'not-allowed' });
  });

  it('fails closed on a cut chain under an allowlist, open under a blocklist alone', async () => {
    assert.deepEqual(
      await checkDriveFile(drive, 'orphan.doc', { allowedFolders: ['clients'] }, ctx),
      { allowed: false, reason: 'unknown-location' },
    );
    assert.deepEqual(await checkDriveFile(drive, 'orphan.doc', { blockedFolders: ['hr'] }, ctx), { allowed: true });
  });

  it('caches ancestor lookups per connection', async () => {
    const rules = { allowedFolders: ['clients'] };
    await checkDriveFile(drive, 'contract.doc', rules, ctx);
    const first = calls;
    await checkDriveFile(drive, 'contract.doc', rules, ctx);
    assert.equal(calls, first, 'second check is served from cache');
    await checkDriveFile(drive, 'contract.doc', rules, { ...ctx, cacheKey: 'other' });
    assert.ok(calls > first, 'another connection does not share the cache');
  });

  it('asserts with an AccessRuleDenied that names the rule', async () => {
    await assert.rejects(
      assertDriveFileInScope(drive, 'diary.doc', { allowedFolders: ['clients'] }, ctx, 'this document'),
      (err: unknown) => err instanceof AccessRuleDenied && /this document is outside/.test((err as Error).message),
    );
  });

  it('requires a target folder for new files under an allowlist', async () => {
    await assert.rejects(assertDriveCreateTarget(drive, undefined, { allowedFolders: ['clients'] }, ctx), AccessRuleDenied);
    await assert.doesNotReject(assertDriveCreateTarget(drive, 'acme', { allowedFolders: ['clients'] }, ctx));
    await assert.doesNotReject(assertDriveCreateTarget(drive, undefined, { blockedFolders: ['hr'] }, ctx));
  });

  it('filters a listing and counts what it hid', async () => {
    const files = [{ id: 'contract.doc' }, { id: 'diary.doc' }, { id: 'salaries.sheet' }];
    const { kept, hidden } = await filterDriveFilesInScope(drive, files, { allowedFolders: ['clients'], blockedFolders: ['hr'] }, ctx);
    assert.deepEqual(kept.map(f => f.id), ['contract.doc']);
    assert.equal(hidden, 2);
    assert.equal(hiddenByRulesNote(2), "2 results hidden by this connection's access rules.");
    assert.equal(hiddenByRulesNote(0), '');
  });

  it('propagates errors that are not an answer', async () => {
    const flaky = { files: { async get() { throw Object.assign(new Error('boom'), { code: 500 }); } } };
    await assert.rejects(checkDriveFile(flaky, 'x', { allowedFolders: ['clients'] }, ctx), /boom/);
  });

  it('refuses a file Drive will not show under an allowlist, and leaves it to the tool under a blocklist', async () => {
    // The Docs/Sheets/Slides APIs can open a file the Drive API refuses, so
    // "cannot see it" must not read as "allowed" when only some folders are.
    assert.deepEqual(
      await checkDriveFile(drive, 'ghost.doc', { allowedFolders: ['clients'] }, ctx),
      { allowed: false, reason: 'unknown-location' },
    );
    assert.deepEqual(await checkDriveFile(drive, 'ghost.doc', { blockedFolders: ['hr'] }, ctx), { allowed: true });
    assert.deepEqual(await checkDriveFile(drive, 'hidden-folder', { blockedFolders: ['hidden-folder'] }, ctx), { allowed: false, reason: 'hidden' });
    await assert.rejects(
      assertDriveFileInScope(drive, 'ghost.doc', { allowedFolders: ['clients'] }, ctx, 'this document'),
      (err: unknown) => err instanceof AccessRuleDenied && /could not be shown to be inside an allowed folder/.test((err as Error).message),
    );
  });

  const rateLimited = () => Object.assign(new Error('User Rate Limit Exceeded'), {
    code: 403, response: { status: 403, data: { error: { errors: [{ reason: 'userRateLimitExceeded' }] } } },
  });

  it('treats a rate-limited 403 as no answer: it propagates and is not cached', async () => {
    // Read as "cannot see it", the limit used to let a file outside the
    // allowed folders through, and kept doing so for the cache's 60 s.
    let limited = true;
    const busy = {
      files: {
        async get(p: { fileId: string; fields: string; supportsAllDrives: boolean }) {
          if (limited) throw rateLimited();
          return drive.files.get(p);
        },
      },
    };
    const rules = { allowedFolders: ['clients'] };
    await assert.rejects(checkDriveFile(busy, 'diary.doc', rules, ctx), /Rate Limit/);
    await assert.rejects(checkDriveFile(busy, 'diary.doc', { blockedFolders: ['hr'] }, ctx), /Rate Limit/);
    limited = false;
    assert.deepEqual(await checkDriveFile(busy, 'diary.doc', rules, ctx), { allowed: false, reason: 'not-allowed' });
  });

  it('does not treat a rate-limited ancestor as a cut chain', async () => {
    // Under a blocklist, a "cut" chain is allowed, so a rate limit on the
    // blocked folder's parent must not stand in for one.
    const busyAncestor = {
      files: {
        async get(p: { fileId: string; fields: string; supportsAllDrives: boolean }) {
          if (p.fileId === 'clients') throw rateLimited();
          return drive.files.get(p);
        },
      },
    };
    await assert.rejects(checkDriveFile(busyAncestor, 'contract.doc', { blockedFolders: ['root-blocked'] }, ctx), /Rate Limit/);
  });

  it('lets a fresh read of the file replace a cached "not visible"', async () => {
    let visible = false;
    const late = {
      files: {
        async get(p: { fileId: string; fields: string; supportsAllDrives: boolean }) {
          if (p.fileId === 'contract.doc' && !visible) throw Object.assign(new Error('not shared yet'), { code: 404 });
          return drive.files.get(p);
        },
      },
    };
    const rules = { allowedFolders: ['personal'] };
    assert.equal((await checkDriveFile(late, 'contract.doc', rules, ctx)).allowed, false);
    visible = true;
    const { data } = await late.files.get({ fileId: 'contract.doc', fields: 'id,name,parents,driveId', supportsAllDrives: true });
    // contract.doc is in clients, not personal: the fresh read must decide, not the cached null.
    assert.deepEqual(
      await checkDriveFile(late, 'contract.doc', rules, ctx, { self: driveNodeFromFile(data) }),
      { allowed: false, reason: 'not-allowed' },
    );
    assert.deepEqual(
      await checkDriveFile(late, 'contract.doc', { allowedFolders: ['clients'] }, ctx, { self: driveNodeFromFile(data) }),
      { allowed: true },
    );
  });

  it('uses the parents a listing already returned, and keeps the listing order', async () => {
    const files = ['contract.doc', 'diary.doc', 'salaries.sheet', 'sd-doc', 'contract.doc'].map(id => {
      const node = TREE[id] as { parents: string[]; driveId?: string };
      return { id, parents: node.parents, driveId: node.driveId ?? null };
    });
    const seen: string[] = [];
    const counting = { files: { async get(p: { fileId: string; fields: string; supportsAllDrives: boolean }) { seen.push(p.fileId); return drive.files.get(p); } } };
    const { kept, hidden } = await filterDriveFilesInScope(counting, files, { allowedFolders: ['clients'], blockedFolders: ['hr'] }, ctx);
    assert.deepEqual(kept.map(f => f.id), ['contract.doc', 'contract.doc']);
    assert.equal(hidden, 3);
    for (const f of files) assert.ok(!seen.includes(f.id), `${f.id} was looked up although the listing gave its parents`);
  });
});

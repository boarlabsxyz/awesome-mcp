// src/__tests__/accessRules/driveScope.test.ts
import assert from 'node:assert/strict';
import { describe, it, beforeEach } from 'node:test';

const {
  checkDriveFile, assertDriveFileInScope, assertDriveCreateTarget, filterDriveFilesInScope,
  hiddenByRulesNote, __clearDriveScopeCache,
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
});

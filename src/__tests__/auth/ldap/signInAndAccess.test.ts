// src/auth/ldap/signIn.ts (which account a directory sign-in lands in) and
// access.ts (the daily re-check), on the file stores of a private DATA_DIR.
import assert from 'node:assert/strict';
import { describe, it, beforeEach, afterEach } from 'node:test';

const { signInWithLdap } = await import('../../../auth/ldap/signIn.js');
const { isAccountAllowed, forgetAccountAccess, __setAccessDepsForTests, ACCESS_CACHE_MS } = await import('../../../auth/ldap/access.js');
const { getLinkByUserId, saveLink, LdapLinkConflictError } = await import('../../../auth/ldap/identityStore.js');
const { createPasswordUser, createUser, findUsersByEmailIgnoringCase, getUserByEmail, loadUsers } = await import('../../../userStore.js');

const config = {
  url: 'ldaps://ldap.example.com', startTls: false, bindDn: null, bindPassword: null,
  searchBase: 'dc=example,dc=com', searchFilter: '(uid={{username}})', emailAttribute: 'mail', nameAttribute: 'cn',
  requiredGroup: null, only: false, label: 'company account', timeoutMs: 1000, recheckMs: 24 * 3600 * 1000,
};

let seq = 0;
function person(overrides: Partial<{ dn: string; stableId: string; email: string; name: string }> = {}) {
  seq++;
  return {
    dn: `uid=p${seq},dc=example,dc=com`,
    stableId: `entryUUID:id-${seq}-${Date.now()}`,
    email: `p${seq}-${Date.now()}@example.com`,
    name: `Person ${seq}`,
    uid: null as string | null,
    ...overrides,
  };
}
const directoryAnswers = (entry: ReturnType<typeof person>) => ({
  authenticate: async () => ({ ok: true as const, entry }),
  now: () => new Date('2026-12-13T10:00:00Z'),
});

describe('signInWithLdap', () => {
  it('creates an account on the first sign-in, and finds it again by the stable id', async () => {
    const p = person();
    const first = await signInWithLdap(config, 'p', 'pw', directoryAnswers(p));
    assert.equal(first.ok, true);
    if (!first.ok) return;
    assert.equal(first.created, true);
    assert.equal(first.user.email, p.email);
    assert.equal(first.user.authMethod, 'ldap');
    const link = await getLinkByUserId(first.user.id!);
    assert.equal(link?.stableId, p.stableId);

    // Renamed and moved in the directory: same stable id, same account.
    const moved = { ...p, dn: 'uid=renamed,ou=elsewhere,dc=example,dc=com' };
    const again = await signInWithLdap(config, 'renamed', 'pw', directoryAnswers(moved));
    assert.equal(again.ok && again.user.id, first.user.id);
    assert.equal(again.ok && again.created, false);
    assert.equal((await getLinkByUserId(first.user.id!))?.username, 'renamed');
  });

  it('links an existing account with the same email instead of creating a second one', async () => {
    const p = person();
    const existing = await createPasswordUser({ email: p.email, name: 'Had a password', passwordHash: 'x' } as any);
    const r = await signInWithLdap(config, 'p', 'pw', directoryAnswers(p));
    assert.equal(r.ok && r.user.id, existing.id);
    assert.equal(r.ok && r.created, false);
  });

  it('refuses when the directory email no longer matches the linked account, rather than rewriting it', async () => {
    const p = person();
    const first = await signInWithLdap(config, 'p', 'pw', directoryAnswers(p));
    assert.ok(first.ok);
    const changed = await signInWithLdap(config, 'p', 'pw', directoryAnswers({ ...p, email: 'admin@example.com' }));
    assert.equal(changed.ok, false);
    assert.equal(!changed.ok && changed.error, 'ldap_email_changed');
  });

  it('refuses an email already linked to a different directory entry', async () => {
    const p = person();
    const first = await signInWithLdap(config, 'p', 'pw', directoryAnswers(p));
    assert.ok(first.ok);
    const impostor = await signInWithLdap(config, 'q', 'pw', directoryAnswers({ ...person(), email: p.email }));
    assert.equal(!impostor.ok && impostor.error, 'ldap_conflict');
  });

  it('turns directory refusals into answers the sign-in form can show', async () => {
    for (const [reason, status, error] of [
      ['invalid', 401, 'invalid_credentials'],
      ['not_in_group', 403, 'ldap_not_allowed'],
      ['no_email', 403, 'ldap_no_email'],
      ['unavailable', 503, 'ldap_unavailable'],
    ] as const) {
      const r = await signInWithLdap(config, 'x', 'y', { authenticate: async () => ({ ok: false, reason }), now: () => new Date() });
      assert.deepEqual([r.ok, !r.ok && r.status, !r.ok && r.error], [false, status, error]);
    }
  });

  it('links an account whose email differs only in letter case, and refuses to guess between case variants', async () => {
    const p = person();
    const mixed = await createUser({ email: p.email.replace(/^p/, 'P'), name: 'Mixed case' });
    const r = await signInWithLdap(config, 'p', 'pw', directoryAnswers(p));
    assert.equal(r.ok && r.user.id, mixed.id, 'the same account, not a second one');
    assert.equal(r.ok && r.created, false);

    const q = person();
    await createUser({ email: q.email, name: 'lower' });
    await createUser({ email: q.email.toUpperCase(), name: 'UPPER' });
    const ambiguous = await signInWithLdap(config, 'q', 'pw', directoryAnswers(q));
    assert.equal(!ambiguous.ok && ambiguous.error, 'ldap_ambiguous_email');
  });

  it('never moves a linked account to another directory entry, or an entry to another account', async () => {
    const p = person();
    const first = await signInWithLdap(config, 'p', 'pw', directoryAnswers(p));
    assert.ok(first.ok);
    const link = (await getLinkByUserId(first.user.id!))!;
    await assert.rejects(saveLink({ ...link, stableId: 'entryUUID:another-person' }), LdapLinkConflictError);
    const other = await createUser({ email: `other-${Date.now()}@example.com`, name: 'Other' });
    await assert.rejects(saveLink({ ...link, userId: other.id! }), LdapLinkConflictError);
    assert.equal((await getLinkByUserId(first.user.id!))?.stableId, p.stableId);
  });

  it('two first sign-ins at once end in one account, both signed in', async () => {
    const p = person();
    const [a, b] = await Promise.all([
      signInWithLdap(config, 'p', 'pw', directoryAnswers(p)),
      signInWithLdap(config, 'p', 'pw', directoryAnswers(p)),
    ]);
    assert.ok(a.ok && b.ok, JSON.stringify([a, b]));
    assert.equal(a.ok && b.ok && a.user.id === b.user.id, true);
    assert.equal((await findUsersByEmailIgnoringCase(p.email)).length, 1);
  });

  it('lifts a suspension when the person signs in again', async () => {
    const p = person();
    const first = await signInWithLdap(config, 'p', 'pw', directoryAnswers(p));
    assert.ok(first.ok);
    const link = (await getLinkByUserId(first.user.id!))!;
    await saveLink({ ...link, suspendedAt: '2026-12-01T00:00:00Z', suspendedReason: 'gone' });
    await signInWithLdap(config, 'p', 'pw', directoryAnswers(p));
    assert.equal((await getLinkByUserId(first.user.id!))?.suspendedAt, null);
  });
});

describe('isAccountAllowed', () => {
  let clock = Date.parse('2026-12-13T10:00:00Z');
  const recheckCalls: string[] = [];
  let verdict: 'active' | 'gone' | 'unavailable' = 'active';

  beforeEach(() => {
    clock = Date.parse('2026-12-13T10:00:00Z');
    recheckCalls.length = 0;
    verdict = 'active';
    __setAccessDepsForTests({
      config: () => config,
      now: () => clock,
      recheck: async (_c, stableId) => { recheckCalls.push(stableId); return verdict; },
    });
  });
  afterEach(() => __setAccessDepsForTests(null));

  async function linkedUser(checkedAt: string) {
    const p = person();
    const r = await signInWithLdap(config, `u${seq}`, 'pw', { ...directoryAnswers(p), now: () => new Date(checkedAt) });
    assert.ok(r.ok);
    return r.user;
  }

  it('never touches accounts without a directory link, nor anything when LDAP is off', async () => {
    await loadUsers();
    const plain = await createPasswordUser({ email: `plain-${Date.now()}@example.com`, name: 'P', passwordHash: 'x' } as any);
    assert.equal(await isAccountAllowed(plain), true);
    assert.equal(recheckCalls.length, 0);
    __setAccessDepsForTests({ config: () => null, getLink: async () => { throw new Error('must not be read'); } });
    assert.equal(await isAccountAllowed({ id: 1 }), true);
  });

  it('does not ask the directory again within the re-check window', async () => {
    const user = await linkedUser('2026-12-13T09:00:00Z');
    assert.equal(await isAccountAllowed(user), true);
    assert.equal(recheckCalls.length, 0);
  });

  it('re-checks a stale account: still there stays allowed and is marked checked', async () => {
    const user = await linkedUser('2026-12-11T09:00:00Z');
    assert.equal(await isAccountAllowed(user), true);
    assert.equal(recheckCalls.length, 1);
    assert.equal((await getLinkByUserId(user.id!))?.checkedAt, new Date(clock).toISOString());
  });

  it('suspends an account the directory no longer has, and keeps refusing without asking again', async () => {
    const user = await linkedUser('2026-12-11T09:00:00Z');
    verdict = 'gone';
    assert.equal(await isAccountAllowed(user), false);
    assert.ok((await getLinkByUserId(user.id!))?.suspendedAt);
    clock += ACCESS_CACHE_MS + 1;
    forgetAccountAccess(user.id!);
    verdict = 'active';
    assert.equal(await isAccountAllowed(user), false, 'a suspension lasts until the person signs in again');
    assert.equal(recheckCalls.length, 1);
  });

  it('keeps access while the directory is unreachable, and tries again after the cache window', async () => {
    const user = await linkedUser('2026-12-11T09:00:00Z');
    verdict = 'unavailable';
    assert.equal(await isAccountAllowed(user), true);
    assert.equal(await isAccountAllowed(user), true);
    assert.equal(recheckCalls.length, 1, 'cached for the window');
    clock += ACCESS_CACHE_MS + 1;
    assert.equal(await isAccountAllowed(user), true);
    assert.equal(recheckCalls.length, 2);
  });

  it('does not suspend someone who signed in again while a re-check was still waiting on the directory', async () => {
    const user = await linkedUser('2026-12-11T09:00:00Z');
    let answer!: (v: 'gone') => void;
    __setAccessDepsForTests({
      config: () => config,
      now: () => clock,
      recheck: () => new Promise((resolve) => { answer = resolve; }),
    });
    const stale = isAccountAllowed(user);
    await new Promise((r) => setImmediate(r));

    // The person signs in again meanwhile: the directory vouches for them now.
    const link = (await getLinkByUserId(user.id!))!;
    const again = await signInWithLdap(config, link.username, 'pw', {
      authenticate: async () => ({ ok: true as const, entry: { dn: link.dn, stableId: link.stableId, email: user.email, name: user.name, uid: null } }),
      now: () => new Date(clock),
    });
    assert.ok(again.ok);
    forgetAccountAccess(user.id!);

    answer('gone');
    assert.equal(await stale, true, 'the older answer does not override the sign-in');
    assert.equal((await getLinkByUserId(user.id!))?.suspendedAt, null);
    assert.equal(await isAccountAllowed(user), true);
  });

  it('asks the directory once for many requests at the same moment', async () => {
    const user = await linkedUser('2026-12-11T09:00:00Z');
    const answers = await Promise.all(Array.from({ length: 10 }, () => isAccountAllowed(user)));
    assert.ok(answers.every(Boolean));
    assert.equal(recheckCalls.length, 1);
  });

  it('finds the account by email afterwards: suspension does not delete anything', async () => {
    const user = await linkedUser('2026-12-11T09:00:00Z');
    verdict = 'gone';
    await isAccountAllowed(user);
    await loadUsers();
    assert.equal((await getUserByEmail(user.email))?.id, user.id);
  });
});

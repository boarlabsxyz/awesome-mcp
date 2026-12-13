// src/auth/ldap/config.ts and directory.ts against an in-memory directory.
import assert from 'node:assert/strict';
import { describe, it, beforeEach, afterEach } from 'node:test';

const { ldapConfig, assertLdapConfig, isLdapEnabled, isLdapOnly, __resetLdapConfigForTests, LdapConfigError } =
  await import('../../../auth/ldap/config.js');
const { authenticateWithDirectory, recheckDirectoryUser, escapeFilterValue, buildSearchFilter, clientOptionsFor, __setLdapClientFactoryForTests } =
  await import('../../../auth/ldap/directory.js');
const { fakeDirectory } = await import('./fakeDirectory.js');

const LDAP_VARS = [
  'LDAP_URL', 'LDAP_START_TLS', 'LDAP_ALLOW_INSECURE', 'LDAP_TLS_CA_FILE', 'LDAP_BIND_DN', 'LDAP_BIND_PASSWORD',
  'LDAP_SEARCH_BASE', 'LDAP_SEARCH_FILTER', 'LDAP_EMAIL_ATTRIBUTE', 'LDAP_NAME_ATTRIBUTE', 'LDAP_REQUIRED_GROUP',
  'LDAP_ONLY', 'LDAP_LABEL', 'LDAP_TIMEOUT_SECONDS', 'LDAP_RECHECK_HOURS',
];
const saved: Record<string, string | undefined> = {};

function setEnv(vars: Record<string, string>): void {
  for (const k of LDAP_VARS) delete process.env[k];
  Object.assign(process.env, vars);
  __resetLdapConfigForTests();
}

const BASE_ENV = {
  LDAP_URL: 'ldaps://ldap.example.com',
  LDAP_BIND_DN: 'cn=svc,dc=example,dc=com',
  LDAP_BIND_PASSWORD: 'svc-pass',
  LDAP_SEARCH_BASE: 'ou=people,dc=example,dc=com',
};

const ALICE = { dn: 'uid=alice,ou=people,dc=example,dc=com', uid: 'alice', password: 'alice-pass', mail: 'Alice@Example.com', cn: 'Alice A', entryUUID: 'AAAA-1' };
const BOB = { dn: 'uid=bob,ou=people,dc=example,dc=com', uid: 'bob', password: 'bob-pass', cn: 'Bob' };

beforeEach(() => { for (const k of LDAP_VARS) saved[k] = process.env[k]; });
afterEach(() => {
  for (const k of LDAP_VARS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  __resetLdapConfigForTests();
  __setLdapClientFactoryForTests(null);
});

describe('LDAP configuration', () => {
  it('is off without LDAP_URL, and LDAP_ONLY alone stops the boot', () => {
    setEnv({});
    assert.equal(ldapConfig(), null);
    assert.equal(isLdapEnabled(), false);
    setEnv({ LDAP_ONLY: 'true' });
    assert.throws(() => assertLdapConfig(), LdapConfigError);
  });

  it('refuses plain ldap:// unless StartTLS or an explicit test opt-in', () => {
    setEnv({ ...BASE_ENV, LDAP_URL: 'ldap://ldap.example.com' });
    assert.throws(() => assertLdapConfig(), /clear text/);
    setEnv({ ...BASE_ENV, LDAP_URL: 'ldap://ldap.example.com', LDAP_START_TLS: 'true' });
    assert.equal(ldapConfig()!.startTls, true);
    setEnv({ ...BASE_ENV, LDAP_URL: 'ldap://localhost', LDAP_ALLOW_INSECURE: 'true' });
    assert.equal(ldapConfig()!.startTls, false);
    setEnv({ ...BASE_ENV, LDAP_START_TLS: 'true' });
    assert.throws(() => assertLdapConfig(), /already encrypted/);
  });

  it('names each missing or malformed setting', () => {
    for (const [vars, pattern] of [
      [{ ...BASE_ENV, LDAP_URL: 'https://ldap.example.com' }, /ldaps:\/\//],
      [{ ...BASE_ENV, LDAP_SEARCH_BASE: '' }, /LDAP_SEARCH_BASE/],
      [{ ...BASE_ENV, LDAP_SEARCH_FILTER: '(uid=alice)' }, /\{\{username\}\}/],
      [{ ...BASE_ENV, LDAP_SEARCH_FILTER: 'uid={{username}}' }, /parentheses/],
      [{ ...BASE_ENV, LDAP_BIND_PASSWORD: '' }, /LDAP_BIND_DN and LDAP_BIND_PASSWORD/],
      [{ ...BASE_ENV, LDAP_EMAIL_ATTRIBUTE: 'mail;binary' }, /LDAP_EMAIL_ATTRIBUTE/],
      [{ ...BASE_ENV, LDAP_RECHECK_HOURS: '0' }, /LDAP_RECHECK_HOURS/],
      [{ ...BASE_ENV, LDAP_TLS_CA_FILE: '/nonexistent/ca.pem' }, /LDAP_TLS_CA_FILE/],
    ] as const) {
      setEnv(vars as Record<string, string>);
      assert.throws(() => assertLdapConfig(), pattern as RegExp, JSON.stringify(vars));
    }
  });

  it('fills in defaults, and LDAP_ONLY needs exactly "true"', () => {
    setEnv({ ...BASE_ENV, LDAP_ONLY: 'yes' });
    const c = ldapConfig()!;
    assert.equal(c.searchFilter, '(|(uid={{username}})(mail={{username}}))');
    assert.equal(c.emailAttribute, 'mail');
    assert.equal(c.label, 'company account');
    assert.equal(c.recheckMs, 24 * 3600 * 1000);
    assert.equal(isLdapOnly(), false);
    setEnv({ ...BASE_ENV, LDAP_ONLY: 'true' });
    assert.equal(isLdapOnly(), true);
  });
});

describe('LDAP filter escaping', () => {
  it('escapes every RFC 4515 special character', () => {
    assert.equal(escapeFilterValue('a*b(c)d\\e\0f'), 'a\\2ab\\28c\\29d\\5ce\\00f');
    assert.equal(buildSearchFilter('(|(uid={{username}})(mail={{username}}))', '*)(uid=*'),
      '(|(uid=\\2a\\29\\28uid=\\2a)(mail=\\2a\\29\\28uid=\\2a))');
  });
});

describe('authenticateWithDirectory', () => {
  function setup(extra: Record<string, string> = {}, dir: Parameters<typeof fakeDirectory>[0] = { people: [ALICE, BOB], service: { dn: BASE_ENV.LDAP_BIND_DN, password: 'svc-pass' } }) {
    setEnv({ ...BASE_ENV, ...extra });
    const fake = fakeDirectory(dir);
    __setLdapClientFactoryForTests(fake.factory);
    return { config: ldapConfig()!, log: fake.log };
  }

  it('signs in with the right password and returns the normalised email and stable id', async () => {
    const { config, log } = setup();
    const r = await authenticateWithDirectory(config, 'alice', 'alice-pass');
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.entry.email, 'alice@example.com');
    assert.equal(r.entry.stableId, 'entryUUID:aaaa-1');
    assert.equal(r.entry.name, 'Alice A');
    assert.deepEqual(log.binds.map((b) => b.dn), [BASE_ENV.LDAP_BIND_DN, ALICE.dn, BASE_ENV.LDAP_BIND_DN]);
    assert.equal(log.unbinds, 1, 'the connection is closed after the sign-in');
  });

  it('answers a wrong password and an unknown username the same way', async () => {
    const { config } = setup();
    assert.deepEqual(await authenticateWithDirectory(config, 'alice', 'nope'), { ok: false, reason: 'invalid' });
    assert.deepEqual(await authenticateWithDirectory(config, 'mallory', 'x'), { ok: false, reason: 'invalid' });
  });

  it('refuses an empty password before any bind (an anonymous bind would succeed)', async () => {
    const { config, log } = setup();
    assert.deepEqual(await authenticateWithDirectory(config, 'alice', ''), { ok: false, reason: 'invalid' });
    assert.equal(log.binds.length, 0);
  });

  it('cannot widen the search with filter characters in the username', async () => {
    const { config, log } = setup();
    assert.deepEqual(await authenticateWithDirectory(config, '*', 'alice-pass'), { ok: false, reason: 'invalid' });
    assert.deepEqual(await authenticateWithDirectory(config, 'alice)(uid=*', 'alice-pass'), { ok: false, reason: 'invalid' });
    assert.ok(log.searches.every((s) => !/[^\\]\*/.test(s.filter.replace('(|', ''))), 'no unescaped * reached the directory');
  });

  it('refuses when the filter matches several people', async () => {
    const twin = { ...ALICE, dn: 'uid=alice2,ou=people,dc=example,dc=com', uid: 'alice2', entryUUID: 'AAAA-2' };
    const { config } = setup({}, { people: [ALICE, twin], service: { dn: BASE_ENV.LDAP_BIND_DN, password: 'svc-pass' } });
    // Both have mail Alice@Example.com, and the default filter also matches mail.
    assert.deepEqual(await authenticateWithDirectory(config, 'alice@example.com', 'alice-pass'), { ok: false, reason: 'invalid' });
  });

  it('needs an email, and with LDAP_REQUIRED_GROUP a direct membership', async () => {
    const group = 'cn=mcp-users,ou=groups,dc=example,dc=com';
    const { config, log } = setup({ LDAP_REQUIRED_GROUP: group }, {
      people: [ALICE, BOB], service: { dn: BASE_ENV.LDAP_BIND_DN, password: 'svc-pass' }, group: { dn: group, members: [BOB.dn] },
    });
    assert.deepEqual(await authenticateWithDirectory(config, 'alice', 'alice-pass'), { ok: false, reason: 'not_in_group' });
    assert.deepEqual(await authenticateWithDirectory(config, 'bob', 'bob-pass'), { ok: false, reason: 'no_email' });
    const groupSearch = log.searches.find((s) => s.base === group)!;
    assert.equal(groupSearch.boundAs, BASE_ENV.LDAP_BIND_DN, 'the group is searched as the service account, not the person');
  });

  it('goes back to anonymous for the group search when there is no service account', async () => {
    const group = 'cn=mcp-users,ou=groups,dc=example,dc=com';
    const { config, log } = setup(
      { LDAP_BIND_DN: '', LDAP_BIND_PASSWORD: '', LDAP_REQUIRED_GROUP: group },
      { people: [ALICE], group: { dn: group, members: [ALICE.dn] } },
    );
    const r = await authenticateWithDirectory(config, 'alice', 'alice-pass');
    assert.equal(r.ok, true);
    assert.equal(log.searches.find((s) => s.base === group)!.boundAs, null);
  });

  it('gives ldapts TLS options at connect only for ldaps://', () => {
    // With tlsOptions, ldapts starts TLS on connect even for ldap://, and a
    // StartTLS server hangs up: every StartTLS sign-in failed (live OpenLDAP).
    setEnv({ ...BASE_ENV, LDAP_URL: 'ldap://ldap.example.com', LDAP_START_TLS: 'true' });
    assert.equal('tlsOptions' in clientOptionsFor(ldapConfig()!), false);
    setEnv(BASE_ENV);
    assert.equal(clientOptionsFor(ldapConfig()!).tlsOptions?.minVersion, 'TLSv1.2');
  });

  it('upgrades ldap:// with StartTLS before binding', async () => {
    const { config, log } = setup({ LDAP_URL: 'ldap://ldap.example.com', LDAP_START_TLS: 'true' });
    await authenticateWithDirectory(config, 'alice', 'alice-pass');
    assert.equal(log.startTls, 1);
  });

  it('reports an unreachable directory as unavailable, not as a wrong password', async () => {
    const { config } = setup({}, { people: [ALICE], down: true });
    assert.deepEqual(await authenticateWithDirectory(config, 'alice', 'alice-pass'), { ok: false, reason: 'unavailable' });
  });
});

describe('recheckDirectoryUser', () => {
  it('is active for the same entry, gone when removed, renamed to someone else, or out of the group', async () => {
    const group = 'cn=mcp-users,ou=groups,dc=example,dc=com';
    setEnv({ ...BASE_ENV, LDAP_REQUIRED_GROUP: group });
    const members = [ALICE.dn];
    const people = [ALICE];
    __setLdapClientFactoryForTests(fakeDirectory({ people, service: { dn: BASE_ENV.LDAP_BIND_DN, password: 'svc-pass' }, group: { dn: group, members } }).factory);
    const config = ldapConfig()!;
    assert.equal(await recheckDirectoryUser(config, 'alice', 'entryUUID:aaaa-1'), 'active');
    assert.equal(await recheckDirectoryUser(config, 'alice', 'entryUUID:someone-else'), 'gone');
    members.length = 0;
    assert.equal(await recheckDirectoryUser(config, 'alice', 'entryUUID:aaaa-1'), 'gone');
    people.length = 0;
    assert.equal(await recheckDirectoryUser(config, 'alice', 'entryUUID:aaaa-1'), 'gone');
  });

  it('is unavailable when the directory cannot be reached', async () => {
    setEnv(BASE_ENV);
    __setLdapClientFactoryForTests(fakeDirectory({ people: [ALICE], down: true }).factory);
    assert.equal(await recheckDirectoryUser(ldapConfig()!, 'alice', 'entryUUID:aaaa-1'), 'unavailable');
  });
});

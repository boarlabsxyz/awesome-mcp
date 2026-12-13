// src/auth/ldap/directory.ts
// Talking to the directory: find the person, check their password by binding
// as them, check group membership, and look them up again later.
//
// Every connection is opened for one operation and closed after it, so a
// directory restart never leaves a broken pooled connection behind.
//
// SECURITY
// - An empty password is refused before any bind: many directories treat a
//   bind with a DN and no password as an anonymous bind and answer success.
// - The username goes into the search filter escaped per RFC 4515, so
//   `*` or `)(uid=*` cannot widen the search to someone else.
// - A search that matches more than one entry signs nobody in.
// - A wrong password and an unknown username get the same answer.

import { Client, InvalidCredentialsError, NoSuchObjectError, ResultCodeError, SizeLimitExceededError } from 'ldapts';
import type { LdapConfig } from './config.js';
import { isValidEmail, normalizeEmail } from '../password.js';

export interface DirectoryEntry {
  dn: string;
  /**
   * What identifies the person even if their DN or username changes: the
   * directory's entryUUID / objectGUID / nsUniqueId / ipaUniqueID, or the DN
   * (lower-cased) when the directory has none of those.
   */
  stableId: string;
  email: string | null;
  name: string | null;
}

/** The part of ldapts' Client this module uses, so tests can pass a fake directory. */
export interface LdapClient {
  startTLS(options?: object): Promise<void>;
  bind(dn: string, password?: string): Promise<void>;
  search(base: string, options: {
    scope: 'base' | 'sub';
    filter: string;
    attributes: string[];
    sizeLimit?: number;
    explicitBufferAttributes?: string[];
  }): Promise<{ searchEntries: Array<Record<string, unknown> & { dn: string }> }>;
  unbind(): Promise<void>;
}

type ClientFactory = (config: LdapConfig) => LdapClient;

const ID_ATTRIBUTES = ['entryUUID', 'objectGUID', 'nsUniqueId', 'ipaUniqueID'];

const tlsOptionsFor = (config: LdapConfig) => ({ minVersion: 'TLSv1.2' as const, ...(config.tlsCa ? { ca: [config.tlsCa] } : {}) });

/** ldapts Client options for this config. Exported for the test that pins the StartTLS fix. */
export function clientOptionsFor(config: LdapConfig) {
  return {
    url: config.url,
    timeout: config.timeoutMs,
    connectTimeout: config.timeoutMs,
    // Only for ldaps://. Given tlsOptions, ldapts opens TLS at connect even on
    // an ldap:// URL, and a StartTLS server hangs up on that handshake (found
    // against a live OpenLDAP); StartTLS gets the options in withClient instead.
    ...(/^ldaps:\/\//i.test(config.url) ? { tlsOptions: tlsOptionsFor(config) } : {}),
  };
}

const realClient: ClientFactory = (config) => new Client(clientOptionsFor(config)) as unknown as LdapClient;

let clientFactory: ClientFactory = realClient;

/** Test seam: replace the directory connection. Pass null to restore the real one. */
export function __setLdapClientFactoryForTests(factory: ClientFactory | null): void {
  clientFactory = factory ?? realClient;
}

/** RFC 4515: escape a value for use inside an LDAP filter. */
export function escapeFilterValue(value: string): string {
  return value.replace(/[\\*()\0]/g, (c) => '\\' + c.charCodeAt(0).toString(16).padStart(2, '0'));
}

export function buildSearchFilter(template: string, username: string): string {
  return template.split('{{username}}').join(escapeFilterValue(username));
}

function firstString(value: unknown): string | null {
  const v = Array.isArray(value) ? value[0] : value;
  if (v === undefined || v === null) return null;
  if (Buffer.isBuffer(v)) return v.length ? v.toString('hex') : null;
  const s = String(v).trim();
  return s === '' ? null : s;
}

function toEntry(raw: Record<string, unknown> & { dn: string }, config: LdapConfig): DirectoryEntry {
  let stableId: string | null = null;
  for (const attr of ID_ATTRIBUTES) {
    const v = firstString(raw[attr]);
    if (v) { stableId = `${attr}:${v.toLowerCase()}`; break; }
  }
  const emailRaw = firstString(raw[config.emailAttribute]);
  const email = emailRaw ? normalizeEmail(emailRaw) : null;
  return {
    dn: raw.dn,
    stableId: stableId ?? `dn:${raw.dn.toLowerCase()}`,
    email: email && isValidEmail(email) ? email : null,
    name: firstString(raw[config.nameAttribute]),
  };
}

async function withClient<T>(config: LdapConfig, fn: (client: LdapClient) => Promise<T>): Promise<T> {
  const client = clientFactory(config);
  try {
    if (config.startTls) await client.startTLS(tlsOptionsFor(config));
    return await fn(client);
  } finally {
    await client.unbind().catch(() => {});
  }
}

async function bindService(client: LdapClient, config: LdapConfig, afterUserBind = false): Promise<void> {
  if (config.bindDn && config.bindPassword) {
    await client.bind(config.bindDn, config.bindPassword);
  } else if (afterUserBind) {
    // No service account: go back to anonymous, so the group search is not
    // answered with the person's own rights.
    await client.bind('', '');
  }
  // Otherwise the fresh connection is already anonymous.
}

/** The one entry the filter finds for `username`, or null for none or several. */
async function findEntry(client: LdapClient, config: LdapConfig, username: string): Promise<DirectoryEntry | null> {
  let entries: Array<Record<string, unknown> & { dn: string }>;
  try {
    ({ searchEntries: entries } = await client.search(config.searchBase, {
      scope: 'sub',
      filter: buildSearchFilter(config.searchFilter, username),
      attributes: [config.emailAttribute, config.nameAttribute, ...ID_ATTRIBUTES],
      sizeLimit: 2,
      explicitBufferAttributes: ['objectGUID'],
    }));
  } catch (err) {
    if (err instanceof SizeLimitExceededError) entries = [{ dn: '' }, { dn: '' }];
    else throw err;
  }
  if (entries.length !== 1) {
    if (entries.length > 1) {
      console.error(`[ldap] the search filter matched ${entries.length}+ entries for one username; refusing. Narrow LDAP_SEARCH_FILTER.`);
    }
    return null;
  }
  return toEntry(entries[0], config);
}

/** Direct membership of LDAP_REQUIRED_GROUP, as member, uniqueMember or memberUid. */
async function inRequiredGroup(client: LdapClient, config: LdapConfig, entry: DirectoryEntry, username: string): Promise<boolean> {
  if (!config.requiredGroup) return true;
  const dn = escapeFilterValue(entry.dn);
  try {
    const { searchEntries } = await client.search(config.requiredGroup, {
      scope: 'base',
      filter: `(|(member=${dn})(uniqueMember=${dn})(memberUid=${escapeFilterValue(username)}))`,
      attributes: ['dn'],
    });
    return searchEntries.length > 0;
  } catch (err) {
    if (err instanceof NoSuchObjectError) {
      console.error('[ldap] LDAP_REQUIRED_GROUP does not exist in the directory; refusing everyone until it is fixed.');
      return false;
    }
    throw err;
  }
}

export type DirectoryAuthResult =
  | { ok: true; entry: DirectoryEntry & { email: string } }
  | { ok: false; reason: 'invalid' | 'not_in_group' | 'no_email' | 'unavailable' };

/** Check a username and password against the directory. Never throws. */
export async function authenticateWithDirectory(
  config: LdapConfig,
  username: string,
  password: string,
): Promise<DirectoryAuthResult> {
  if (!username || !password) return { ok: false, reason: 'invalid' };
  try {
    return await withClient(config, async (client) => {
      await bindService(client, config);
      const entry = await findEntry(client, config, username);
      if (!entry) return { ok: false, reason: 'invalid' } as const;
      try {
        await client.bind(entry.dn, password);
      } catch (err) {
        // A wrong password, or an account the directory refuses (locked,
        // expired): the same answer as an unknown username. Busy (51) and
        // unavailable (52) are the directory's problem, not the person's.
        const code = (err as { code?: number })?.code;
        if (err instanceof InvalidCredentialsError || (err instanceof ResultCodeError && code !== 51 && code !== 52)) {
          return { ok: false, reason: 'invalid' } as const;
        }
        throw err;
      }
      // The group check runs as the service account again: the person may
      // not be allowed to read group entries.
      await bindService(client, config, true);
      if (!(await inRequiredGroup(client, config, entry, username))) return { ok: false, reason: 'not_in_group' } as const;
      if (!entry.email) return { ok: false, reason: 'no_email' } as const;
      return { ok: true, entry: { ...entry, email: entry.email } } as const;
    });
  } catch (err: any) {
    console.error(`[ldap] directory unavailable during sign-in: ${err?.name ?? 'Error'}: ${err?.message ?? err}`);
    return { ok: false, reason: 'unavailable' };
  }
}

export type DirectoryRecheck = 'active' | 'gone' | 'unavailable';

/**
 * Is the person still in the directory, as the same entry, and still in the
 * required group? Run with the service account; needs no password.
 */
export async function recheckDirectoryUser(config: LdapConfig, username: string, stableId: string): Promise<DirectoryRecheck> {
  try {
    return await withClient(config, async (client) => {
      await bindService(client, config);
      const entry = await findEntry(client, config, username);
      if (!entry || entry.stableId !== stableId) return 'gone' as const;
      if (!(await inRequiredGroup(client, config, entry, username))) return 'gone' as const;
      return 'active' as const;
    });
  } catch (err: any) {
    console.error(`[ldap] directory unavailable during the access re-check: ${err?.name ?? 'Error'}: ${err?.message ?? err}`);
    return 'unavailable';
  }
}

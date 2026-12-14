// src/auth/ldap/config.ts
// LDAP sign-in for self-hosted installs: the settings, read from the
// environment and checked once at boot.
//
// LDAP is on when LDAP_URL is set. Everything else has a default or is
// refused at boot with a message naming the variable, because a directory
// that half-works locks people out (or worse, in) in ways that are hard to see
// from the sign-in page.

import * as fs from 'fs';

export interface LdapConfig {
  /** ldaps://host:636 or ldap://host:389. */
  url: string;
  /** Upgrade an ldap:// connection with StartTLS before anything is sent. */
  startTls: boolean;
  /** Extra CA certificates (PEM) for a directory signed by a private CA. */
  tlsCa?: Buffer;
  /** Service account that searches for the person signing in. Null: anonymous search. */
  bindDn: string | null;
  bindPassword: string | null;
  searchBase: string;
  /** An LDAP filter with {{username}} where the escaped username goes. */
  searchFilter: string;
  emailAttribute: string;
  nameAttribute: string;
  /** DN of a group the person must be a direct member of, or null for anyone the filter finds. */
  requiredGroup: string | null;
  /** LDAP_ONLY=true: password and Google sign-in are turned off. */
  only: boolean;
  /** Shown on the sign-in page: "Sign in with your <label>". */
  label: string;
  timeoutMs: number;
  /** How often an LDAP account is looked up again while in use. */
  recheckMs: number;
}

export class LdapConfigError extends Error {
  constructor(message: string) {
    super(`LDAP configuration: ${message}`);
    this.name = 'LdapConfigError';
  }
}

const DEFAULT_FILTER = '(|(uid={{username}})(mail={{username}}))';
const ATTRIBUTE = /^[A-Za-z][A-Za-z0-9-]*$/;

function env(name: string): string | undefined {
  const v = process.env[name];
  return v === undefined || v.trim() === '' ? undefined : v.trim();
}

function parse(): LdapConfig | null {
  const url = env('LDAP_URL');
  if (!url) {
    if (process.env.LDAP_ONLY === 'true') {
      throw new LdapConfigError('LDAP_ONLY=true needs LDAP_URL, or nobody could sign in.');
    }
    return null;
  }
  if (!/^ldaps?:\/\/[^\s/]+/i.test(url)) {
    throw new LdapConfigError(`LDAP_URL must start with ldaps:// or ldap://, got "${url}".`);
  }
  const secure = /^ldaps:\/\//i.test(url);
  const startTls = process.env.LDAP_START_TLS === 'true';
  if (!secure && !startTls && process.env.LDAP_ALLOW_INSECURE !== 'true') {
    throw new LdapConfigError(
      'an ldap:// URL without LDAP_START_TLS=true would send every password in clear text. '
      + 'Use ldaps://, set LDAP_START_TLS=true, or (for a local test directory only) LDAP_ALLOW_INSECURE=true.',
    );
  }
  if (secure && startTls) {
    throw new LdapConfigError('LDAP_START_TLS=true is for ldap:// URLs; an ldaps:// connection is already encrypted.');
  }

  let tlsCa: Buffer | undefined;
  const caFile = env('LDAP_TLS_CA_FILE');
  if (caFile) {
    try {
      tlsCa = fs.readFileSync(caFile);
    } catch (err: any) {
      throw new LdapConfigError(`cannot read LDAP_TLS_CA_FILE "${caFile}": ${err?.message ?? err}`);
    }
  }

  const bindDn = env('LDAP_BIND_DN') ?? null;
  const bindPassword = process.env.LDAP_BIND_PASSWORD ? process.env.LDAP_BIND_PASSWORD : null;
  if ((bindDn === null) !== (bindPassword === null)) {
    throw new LdapConfigError('set both LDAP_BIND_DN and LDAP_BIND_PASSWORD, or neither for an anonymous search.');
  }

  const searchBase = env('LDAP_SEARCH_BASE');
  if (!searchBase) throw new LdapConfigError('LDAP_SEARCH_BASE is required, e.g. ou=people,dc=yourcompany,dc=com.');

  const searchFilter = env('LDAP_SEARCH_FILTER') ?? DEFAULT_FILTER;
  if (!searchFilter.includes('{{username}}')) {
    throw new LdapConfigError('LDAP_SEARCH_FILTER must contain {{username}}, where the name typed at sign-in goes.');
  }
  if (!searchFilter.startsWith('(') || !searchFilter.endsWith(')')) {
    throw new LdapConfigError('LDAP_SEARCH_FILTER must be one LDAP filter in parentheses, e.g. (uid={{username}}).');
  }

  const emailAttribute = env('LDAP_EMAIL_ATTRIBUTE') ?? 'mail';
  const nameAttribute = env('LDAP_NAME_ATTRIBUTE') ?? 'cn';
  for (const [name, value] of [['LDAP_EMAIL_ATTRIBUTE', emailAttribute], ['LDAP_NAME_ATTRIBUTE', nameAttribute]]) {
    if (!ATTRIBUTE.test(value)) throw new LdapConfigError(`${name} must be an attribute name, got "${value}".`);
  }

  const timeoutSeconds = Number(env('LDAP_TIMEOUT_SECONDS') ?? '10');
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 120) {
    throw new LdapConfigError('LDAP_TIMEOUT_SECONDS must be between 1 and 120.');
  }
  const recheckHours = Number(env('LDAP_RECHECK_HOURS') ?? '24');
  if (!Number.isFinite(recheckHours) || recheckHours < 1 || recheckHours > 24 * 30) {
    throw new LdapConfigError('LDAP_RECHECK_HOURS must be between 1 and 720.');
  }

  return {
    url,
    startTls,
    tlsCa,
    bindDn,
    bindPassword,
    searchBase,
    searchFilter,
    emailAttribute,
    nameAttribute,
    requiredGroup: env('LDAP_REQUIRED_GROUP') ?? null,
    only: process.env.LDAP_ONLY === 'true',
    label: env('LDAP_LABEL') ?? 'company account',
    timeoutMs: timeoutSeconds * 1000,
    recheckMs: recheckHours * 3600 * 1000,
  };
}

let cached: { config: LdapConfig | null } | null = null;

/** The LDAP settings, or null when LDAP_URL is unset. Throws LdapConfigError on a bad setting. */
export function ldapConfig(): LdapConfig | null {
  if (!cached) cached = { config: parse() };
  return cached.config;
}

/** Stops the boot on a bad setting, so a typo never shows up first as "nobody can sign in". */
export function assertLdapConfig(): void {
  cached = null;
  ldapConfig();
}

export function isLdapEnabled(): boolean {
  return ldapConfig() !== null;
}

/** True when the directory is the only way in (LDAP_ONLY=true). */
export function isLdapOnly(): boolean {
  return ldapConfig()?.only === true;
}

export function __resetLdapConfigForTests(): void {
  cached = null;
}

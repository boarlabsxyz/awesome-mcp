// src/auth/ldap/identityStore.ts
// Which account belongs to which directory entry, when the directory last
// confirmed it, and whether access is suspended because it no longer does.
//
// Postgres table `ldap_identities` (src/db.ts), or
// `${DATA_DIR}/ldap-identities.json` in file mode. One row per account; the
// directory's stable id is unique, so one person cannot end up linked to two
// accounts.

import * as fs from 'fs';
import * as path from 'path';
import { getPool, isDatabaseAvailable } from '../../db.js';

export interface LdapLink {
  userId: number;
  stableId: string;
  dn: string;
  /** The name typed at the last sign-in; the re-check searches with it. */
  username: string;
  checkedAt: string;
  suspendedAt: string | null;
  suspendedReason: string | null;
}

function linksFile(): string {
  return path.join(process.env.DATA_DIR || './data', 'ldap-identities.json');
}

function readFileLinks(): Record<string, LdapLink> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(linksFile(), 'utf8'));
  } catch (err: any) {
    if (err?.code === 'ENOENT') return {};
    throw err;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${linksFile()} must hold a JSON object; fix or delete it`);
  }
  return parsed as Record<string, LdapLink>;
}

function writeFileLinks(links: Record<string, LdapLink>): void {
  const file = linksFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(links, null, 2));
  fs.renameSync(tmp, file);
}

function rowToLink(row: any): LdapLink {
  return {
    userId: Number(row.user_id),
    stableId: row.stable_id,
    dn: row.dn,
    username: row.username,
    checkedAt: new Date(row.checked_at).toISOString(),
    suspendedAt: row.suspended_at ? new Date(row.suspended_at).toISOString() : null,
    suspendedReason: row.suspended_reason ?? null,
  };
}

const COLUMNS = 'user_id, stable_id, dn, username, checked_at, suspended_at, suspended_reason';

export async function getLinkByUserId(userId: number): Promise<LdapLink | null> {
  if (isDatabaseAvailable()) {
    const { rows } = await getPool().query(`SELECT ${COLUMNS} FROM ldap_identities WHERE user_id = $1`, [userId]);
    return rows[0] ? rowToLink(rows[0]) : null;
  }
  return readFileLinks()[String(userId)] ?? null;
}

export async function getLinkByStableId(stableId: string): Promise<LdapLink | null> {
  if (isDatabaseAvailable()) {
    const { rows } = await getPool().query(`SELECT ${COLUMNS} FROM ldap_identities WHERE stable_id = $1`, [stableId]);
    return rows[0] ? rowToLink(rows[0]) : null;
  }
  return Object.values(readFileLinks()).find((l) => l.stableId === stableId) ?? null;
}

/** Thrown when an account is already bound to a different directory entry, or the entry to a different account. */
export class LdapLinkConflictError extends Error {
  constructor() {
    super('This account and this directory entry are each linked to something else.');
    this.name = 'LdapLinkConflictError';
  }
}

/**
 * Create the link for `link.userId`, or update it for the same directory
 * entry. A successful sign-in also lifts a suspension. Never moves an account
 * to another entry or an entry to another account: two sign-ins racing to
 * link one account would otherwise let the last one decide whose directory
 * membership controls it. Throws LdapLinkConflictError instead.
 */
export async function saveLink(link: LdapLink): Promise<void> {
  if (isDatabaseAvailable()) {
    let rowCount: number | null;
    try {
      ({ rowCount } = await getPool().query(
        `INSERT INTO ldap_identities (user_id, stable_id, dn, username, checked_at, suspended_at, suspended_reason)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (user_id) DO UPDATE SET dn = EXCLUDED.dn,
           username = EXCLUDED.username, checked_at = EXCLUDED.checked_at,
           suspended_at = EXCLUDED.suspended_at, suspended_reason = EXCLUDED.suspended_reason
         WHERE ldap_identities.stable_id = EXCLUDED.stable_id`,
        [link.userId, link.stableId, link.dn, link.username, link.checkedAt, link.suspendedAt, link.suspendedReason],
      ));
    } catch (err: any) {
      if (err?.code === '23505') throw new LdapLinkConflictError(); // stable_id already on another account
      throw err;
    }
    if (rowCount === 0) throw new LdapLinkConflictError(); // this account is on another entry
    return;
  }
  const links = readFileLinks();
  const current = links[String(link.userId)];
  if (current && current.stableId !== link.stableId) throw new LdapLinkConflictError();
  if (Object.values(links).some((l) => l.stableId === link.stableId && l.userId !== link.userId)) {
    throw new LdapLinkConflictError();
  }
  links[String(link.userId)] = link;
  writeFileLinks(links);
}

export async function markChecked(userId: number, at: string): Promise<void> {
  if (isDatabaseAvailable()) {
    await getPool().query('UPDATE ldap_identities SET checked_at = $2 WHERE user_id = $1', [userId, at]);
    return;
  }
  const links = readFileLinks();
  const l = links[String(userId)];
  if (!l) return;
  links[String(userId)] = { ...l, checkedAt: at };
  writeFileLinks(links);
}

/**
 * Suspend the link, but only if it is still the one the re-check read
 * (`expected`): a sign-in in the meantime rewrites checked_at, and the
 * directory vouched for that person more recently than this re-check did.
 * Returns whether it suspended.
 */
export async function suspendLink(
  userId: number,
  at: string,
  reason: string,
  expected: { stableId: string; checkedAt: string },
): Promise<boolean> {
  if (isDatabaseAvailable()) {
    const { rowCount } = await getPool().query(
      `UPDATE ldap_identities SET suspended_at = $2, suspended_reason = $3
       WHERE user_id = $1 AND suspended_at IS NULL AND stable_id = $4 AND checked_at = $5::timestamptz`,
      [userId, at, reason, expected.stableId, expected.checkedAt],
    );
    return (rowCount ?? 0) > 0;
  }
  const links = readFileLinks();
  const l = links[String(userId)];
  if (!l || l.suspendedAt || l.stableId !== expected.stableId || Date.parse(l.checkedAt) !== Date.parse(expected.checkedAt)) return false;
  links[String(userId)] = { ...l, suspendedAt: at, suspendedReason: reason };
  writeFileLinks(links);
  return true;
}

export async function deleteLink(userId: number): Promise<void> {
  if (isDatabaseAvailable()) {
    await getPool().query('DELETE FROM ldap_identities WHERE user_id = $1', [userId]);
    return;
  }
  const links = readFileLinks();
  if (!links[String(userId)]) return;
  delete links[String(userId)];
  writeFileLinks(links);
}

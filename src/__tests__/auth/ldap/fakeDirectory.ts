// A small in-memory directory that behaves like ldapts' Client for the calls
// src/auth/ldap/directory.ts makes: binds that check passwords, a sub search
// that understands the filters we build, and a base search on the group.
import { InvalidCredentialsError, NoSuchObjectError } from 'ldapts';
import type { LdapClient } from '../../../auth/ldap/directory.js';

export interface FakePerson {
  dn: string;
  uid: string;
  password: string;
  mail?: string;
  cn?: string;
  entryUUID?: string;
  /** How the server spells the mail attribute in its answer (default `mail`). */
  mailKey?: string;
}

export interface FakeDirectoryOptions {
  people: FakePerson[];
  service?: { dn: string; password: string };
  group?: { dn: string; members: string[] };
  /** Every connection fails, as an unreachable or misconfigured server does. */
  down?: boolean;
  /** StartTLS never finishes (a server that stalls in the handshake) until the client is aborted. */
  stallStartTls?: boolean;
}

export interface FakeDirectoryLog {
  binds: Array<{ dn: string; password?: string }>;
  searches: Array<{ base: string; filter: string; boundAs: string | null }>;
  startTls: number;
  unbinds: number;
  aborts: number;
}

/** Undo RFC 4515 escapes, so the fake can match what the real server would. */
function unescape(v: string): string {
  return v.replace(/\\([0-9a-f]{2})/gi, (_m, h) => String.fromCharCode(parseInt(h, 16)));
}

export function fakeDirectory(opts: FakeDirectoryOptions): { factory: () => LdapClient; log: FakeDirectoryLog } {
  const log: FakeDirectoryLog = { binds: [], searches: [], startTls: 0, unbinds: 0, aborts: 0 };
  const factory = (): LdapClient => {
    let boundAs: string | null = null;
    let abortStall: ((err: Error) => void) | null = null;
    const connect = () => {
      if (opts.down) throw Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:636'), { code: 'ECONNREFUSED' });
    };
    return {
      async startTLS() {
        connect();
        log.startTls++;
        if (opts.stallStartTls) await new Promise<void>((_, reject) => { abortStall = reject; });
      },
      abort() {
        log.aborts++;
        abortStall?.(new Error('socket destroyed'));
      },
      async bind(dn: string, password?: string) {
        connect();
        log.binds.push({ dn, password });
        if (dn === '' && !password) { boundAs = null; return; }
        if (opts.service && dn === opts.service.dn && password === opts.service.password) { boundAs = dn; return; }
        const person = opts.people.find((p) => p.dn.toLowerCase() === dn.toLowerCase());
        if (person && password && person.password === password) { boundAs = person.dn; return; }
        throw new InvalidCredentialsError('Invalid Credentials');
      },
      async search(base, options) {
        connect();
        log.searches.push({ base, filter: options.filter, boundAs });
        if (options.scope === 'base') {
          if (!opts.group || base !== opts.group.dn) throw new NoSuchObjectError('No Such Object');
          const values = [...options.filter.matchAll(/\((?:member|uniqueMember|memberUid)=([^)]*)\)/g)].map((m) => unescape(m[1]));
          const hit = values.some((v) => opts.group!.members.some((m) => m.toLowerCase() === v.toLowerCase()));
          return { searchEntries: hit ? [{ dn: opts.group.dn }] : [] };
        }
        // Sub search: (|(uid=X)(mail=X)) or (uid=X), optionally ANDed with
        // (entryUUID=Y) for the re-check. An unescaped * means "present"; an
        // escaped one (\2a) is a literal character, never a wildcard.
        const byId = options.filter.match(/\(entryUUID=([^)]*)\)/);
        const wanted = [...options.filter.matchAll(/\((uid|mail)=([^)]*)\)/g)].map((m) => ({ attr: m[1], raw: m[2], value: unescape(m[2]) }));
        const matches = opts.people.filter((p) => {
          if (byId && p.entryUUID !== unescape(byId[1])) return false;
          return wanted.some(({ attr, raw, value }) => {
            const have = attr === 'uid' ? p.uid : p.mail;
            if (!have) return false;
            if (raw === '*') return true;
            return have.toLowerCase() === value.toLowerCase();
          });
        });
        return {
          searchEntries: matches.map((p) => ({
            dn: p.dn,
            uid: p.uid,
            ...(p.mail ? { [p.mailKey ?? 'mail']: p.mail } : {}),
            ...(p.cn ? { cn: p.cn } : {}),
            ...(p.entryUUID ? { entryUUID: p.entryUUID } : {}),
          })),
        };
      },
      async unbind() { log.unbinds++; },
    };
  };
  return { factory, log };
}

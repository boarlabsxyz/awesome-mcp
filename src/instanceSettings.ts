// Instance settings an admin can change at runtime: who may sign up, and (PR B)
// which MCP servers are available.
//
// Where a value comes from, highest precedence first:
//   1. a row an admin saved (Postgres `instance_settings`, or
//      `${DATA_DIR}/instance-settings.json` in file mode);
//   2. the optional JSON config file (`INSTANCE_CONFIG`, default
//      `./instance.config.json`), for a self-hosted install's starting values;
//   3. the built-in default.
// Nothing is seeded into the store. A boot that wrote defaults would overwrite
// the admin's choice on every restart, which is what happens to
// mcp_catalog.is_active today.
//
// Every Railway service reads the same rows. Reads are cached per process for
// CACHE_TTL_MS: a change made on the website reaches the other services within
// that window. There is no cross-service invalidation.

import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { getPool, isDatabaseAvailable } from './db.js';

/** Lower-case, strip a leading `@`, trim; drop blanks and duplicates. */
export function normalizeDomains(domains: string[]): string[] {
  const out = domains.map((d) => d.trim().toLowerCase().replace(/^@/, '')).filter(Boolean);
  return [...new Set(out)];
}

// A bare domain: labels of letters, digits and hyphens, at least one dot.
const DOMAIN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

const signupSchema = z
  .object({
    mode: z.enum(['open', 'domains']),
    domains: z.array(z.string()).max(200).default([]).transform(normalizeDomains),
  })
  .superRefine((v, ctx) => {
    v.domains.forEach((d, i) => {
      if (!DOMAIN.test(d)) ctx.addIssue({ code: 'custom', path: ['domains', i], message: `"${d}" is not a domain` });
    });
    // Restricted to nothing would refuse every new account except admins:
    // almost certainly a mistake, and "open" says what was meant.
    if (v.mode === 'domains' && v.domains.length === 0) {
      ctx.addIssue({ code: 'custom', path: ['domains'], message: 'List at least one domain, or choose open sign-up.' });
    }
  });

const mcpsSchema = z.object({
  disabled: z.array(z.string().min(1).max(64)).max(200).default([]).transform((s) => [...new Set(s)]),
});

// The sensitive-info scan of tool results (src/sensitiveScan/). Off by
// default: it sends every tool result to the operator's own LLM, which must
// be deployed first (SENSITIVE_SCAN_LLM_URL), and adds its latency to every call.
const sensitiveScanSchema = z.object({
  enabled: z.boolean().default(false),
  // Tools whose results are never scanned, by name, on every MCP server.
  exemptTools: z.array(z.string().trim().min(1).max(128)).max(200).default([]).transform((s) => [...new Set(s)]),
});

export const SETTING_SCHEMAS = { signup: signupSchema, mcps: mcpsSchema, sensitiveScan: sensitiveScanSchema } as const;
export type SettingKey = keyof typeof SETTING_SCHEMAS;
export type SettingValue<K extends SettingKey> = z.output<(typeof SETTING_SCHEMAS)[K]>;
export type SignupPolicy = SettingValue<'signup'>;

const DEFAULTS: { [K in SettingKey]: SettingValue<K> } = {
  signup: { mode: 'open', domains: [] },
  mcps: { disabled: [] },
  sensitiveScan: { enabled: false, exemptTools: [] },
};

export type SettingSource = 'admin' | 'config file' | 'default';

export interface SettingEntry<K extends SettingKey> {
  value: SettingValue<K>;
  source: SettingSource;
  updatedAt?: string;
  updatedBy?: string;
}

interface StoredRow {
  value: unknown;
  updatedAt: string;
  updatedBy: string;
}

// ---------- Config file ----------

/** Thrown at boot for a config file that does not parse or validate. */
export class InstanceConfigError extends Error {
  constructor(message: string) {
    super(`Instance config: ${message}`);
    this.name = 'InstanceConfigError';
  }
}

function configPath(): string {
  return process.env.INSTANCE_CONFIG || path.resolve('instance.config.json');
}

let configCache: Partial<{ [K in SettingKey]: SettingValue<K> }> | null = null;

function loadConfigFile(): Partial<{ [K in SettingKey]: SettingValue<K> }> {
  if (configCache) return configCache;
  const file = configPath();
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err: any) {
    // Missing is fine, unless the operator named a file that is not there.
    if (err?.code === 'ENOENT' && !process.env.INSTANCE_CONFIG) return (configCache = {});
    throw new InstanceConfigError(`cannot read ${file}: ${err?.message ?? err}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err: any) {
    throw new InstanceConfigError(`${file} is not valid JSON: ${err?.message ?? err}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new InstanceConfigError(`${file} must hold a JSON object`);
  }
  const out: Partial<{ [K in SettingKey]: SettingValue<K> }> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!(key in SETTING_SCHEMAS)) throw new InstanceConfigError(`unknown setting "${key}" in ${file}`);
    const result = SETTING_SCHEMAS[key as SettingKey].safeParse(value);
    if (!result.success) {
      throw new InstanceConfigError(`"${key}" in ${file}: ${result.error.issues.map((i) => i.message).join('; ')}`);
    }
    (out as any)[key] = result.data;
  }
  return (configCache = out);
}

/**
 * Validate the config file at boot, so a typo stops the deploy instead of
 * surfacing later as a refused sign-up. Throws InstanceConfigError.
 */
export function assertInstanceConfig(): void {
  configCache = null;
  loadConfigFile();
}

// ---------- Stored rows ----------

function settingsFile(): string {
  return path.join(process.env.DATA_DIR || './data', 'instance-settings.json');
}

function readFileRows(): Record<string, StoredRow> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
  } catch (err: any) {
    if (err?.code === 'ENOENT') return {};
    throw err;
  }
  // Fail closed on any other root: a save into `[]` would set a property that
  // JSON.stringify drops, and report success for a change it never stored.
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${settingsFile()} must hold a JSON object; fix or delete it`);
  }
  return parsed as Record<string, StoredRow>;
}

async function readRow(key: SettingKey): Promise<StoredRow | null> {
  if (isDatabaseAvailable()) {
    const { rows } = await getPool().query(
      'SELECT value, updated_at, updated_by FROM instance_settings WHERE key = $1',
      [key],
    );
    if (!rows[0]) return null;
    return { value: rows[0].value, updatedAt: new Date(rows[0].updated_at).toISOString(), updatedBy: rows[0].updated_by };
  }
  return readFileRows()[key] ?? null;
}

async function writeRow(key: SettingKey, row: StoredRow): Promise<void> {
  if (isDatabaseAvailable()) {
    await getPool().query(
      `INSERT INTO instance_settings (key, value, updated_at, updated_by) VALUES ($1, $2, $3, $4)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by`,
      [key, JSON.stringify(row.value), row.updatedAt, row.updatedBy],
    );
    return;
  }
  const file = settingsFile();
  const rows = readFileRows();
  rows[key] = row;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Write then rename, so a crash mid-write never leaves half a file.
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(rows, null, 2));
  fs.renameSync(tmp, file);
}

// ---------- Reads, with a short per-process cache ----------

export const CACHE_TTL_MS = 30_000;
let now: () => number = () => Date.now();
const cache = new Map<SettingKey, { at: number; entry: SettingEntry<any> }>();
// Bumped by every save. A read that started before a save must not cache what
// it read after the save cleared the key, or the old value would be served
// for another CACHE_TTL_MS.
const generations = new Map<SettingKey, number>();

export async function getSettingEntry<K extends SettingKey>(key: K): Promise<SettingEntry<K>> {
  const hit = cache.get(key);
  if (hit && now() - hit.at < CACHE_TTL_MS) return hit.entry;
  const generation = generations.get(key) ?? 0;

  let entry: SettingEntry<K> | null = null;
  const row = await readRow(key);
  const hook = afterReadHook;
  afterReadHook = null;
  if (hook) await hook();
  if (row) {
    const parsed = SETTING_SCHEMAS[key].safeParse(row.value);
    if (parsed.success) {
      entry = { value: parsed.data as SettingValue<K>, source: 'admin', updatedAt: row.updatedAt, updatedBy: row.updatedBy };
    } else {
      // Only setSetting writes rows, and it validates; a bad row means a
      // schema change or a hand edit. Fall back rather than refuse everyone.
      console.error(`[instance-settings] stored "${key}" is invalid, using the config file or default: ${parsed.error.message}`);
    }
  }
  if (!entry) {
    const fromConfig = loadConfigFile()[key];
    entry = fromConfig
      ? { value: fromConfig as SettingValue<K>, source: 'config file' }
      : { value: DEFAULTS[key], source: 'default' };
  }
  if ((generations.get(key) ?? 0) === generation) cache.set(key, { at: now(), entry });
  return entry;
}

export async function getSetting<K extends SettingKey>(key: K): Promise<SettingValue<K>> {
  return (await getSettingEntry(key)).value;
}

export function getSignupPolicy(): Promise<SignupPolicy> {
  return getSetting('signup');
}

export type SetSettingResult<K extends SettingKey> =
  | { ok: true; entry: SettingEntry<K> }
  | { ok: false; error: z.typeToFlattenedError<unknown> };

/** Validate and save an admin's change. The writing process sees it at once. */
export async function setSetting<K extends SettingKey>(key: K, raw: unknown, adminEmail: string): Promise<SetSettingResult<K>> {
  const parsed = SETTING_SCHEMAS[key].safeParse(raw);
  if (!parsed.success) return { ok: false, error: parsed.error.flatten() };
  const row: StoredRow = { value: parsed.data, updatedAt: new Date(now()).toISOString(), updatedBy: adminEmail };
  await writeRow(key, row);
  generations.set(key, (generations.get(key) ?? 0) + 1);
  cache.delete(key);
  console.error(`[instance-settings] ${adminEmail} changed "${key}"`);
  return { ok: true, entry: await getSettingEntry(key) };
}

// ---------- Test hooks ----------

export function __resetInstanceSettingsForTests(): void {
  cache.clear();
  generations.clear();
  afterReadHook = null;
  configCache = null;
  now = () => Date.now();
  try { fs.rmSync(settingsFile(), { force: true }); } catch { /* nothing to remove */ }
}

export function __setClockForTests(clock: () => number): void {
  now = clock;
}

let afterReadHook: (() => Promise<void>) | null = null;
/** Pause the next read after it has read its row: a slow database read. One-shot. */
export function __pauseNextReadForTests(hook: () => Promise<void>): void {
  afterReadHook = hook;
}

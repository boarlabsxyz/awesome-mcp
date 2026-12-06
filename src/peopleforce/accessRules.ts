// src/peopleforce/accessRules.ts
// Per-connection access rules for BOTH PeopleForce connectors (v2/v3 here and
// v4 in src/peopleforce-v4/). The rule set is the same on both (see each
// accessRulesSpec.ts), so the policy lives once, here:
//
//   hideSalaries        pay keys are deep-stripped from every API response;
//                       tools whose whole purpose is pay are refused.
//   hidePersonalFields  personal keys are deep-stripped the same way; tools
//                       whose whole purpose is personal data are refused.
//   allowedDepartments  employee-scoped data is reachable only for employees
//                       in these departments (name or ID, resolved against the
//                       departments endpoint, cached for 5 minutes).
//   readOnly            every write is refused before any upstream call.
//
// WHERE THE STRIPPING HAPPENS: in the HTTP client, on the parsed JSON of every
// response (`transformResponse`), before any formatter or REST handler sees
// it. That is what makes it hold on every MCP tool AND every REST route: no
// formatter can print a key that is no longer there, and no REST handler can
// return it. Department scoping cannot work that way (it needs to know which
// tool asked), so every tool and REST route names its policy in a table
// (PEOPLEFORCE_TOOL_POLICIES / PEOPLEFORCE_V4_TOOL_POLICIES) and runs through
// `runGuarded`, which refuses a call whose tool has no policy.
//
// FAILURE POSTURE: closed. An unreadable rule store refuses the call
// (`rulesFor`); an allowlist entry that matches no department refuses the call
// and names the entry; an employee whose department cannot be determined is
// hidden.

import { AccessRuleDenied, assertWriteAllowed, normalizeKeyList, rulesFor } from '../accessRules/core.js';

export interface PeopleForceAccessRules {
  hideSalaries?: boolean;
  hidePersonalFields?: boolean;
  /** Department names or IDs. Empty/absent = every department. */
  allowedDepartments?: string[];
  readOnly?: boolean;
}

// ---------------------------------------------------------------------------
// Key lists. Matched against the LOWERCASED JSON key, at any depth.
// ---------------------------------------------------------------------------

/** Bank and payment details: hidden by EITHER rule (the spec lists them under both). */
export const BANK_KEYS = [
  'bank', 'bank_account', 'bank_accounts', 'bank_details', 'bank_name', 'bank_account_number',
  'iban', 'swift', 'swift_code', 'bic', 'account_number', 'routing_number', 'sort_code',
  'payment_details', 'payment_info', 'payment_method', 'payment_methods',
] as const;

/** Removed from every answer while hideSalaries is on. */
// Deliberately absent: `amount` (leave requests use it for days), `allowance`
// (leave policies use it for days), `children` (department trees), `rate`.
export const SALARY_KEYS = [
  'salary', 'salaries', 'base_salary', 'annual_salary', 'monthly_salary', 'gross_salary', 'net_salary',
  'desired_salary', 'salary_expectation', 'expected_salary', 'salary_currency', 'salary_amount',
  'compensation', 'compensations', 'compensation_component', 'compensation_components',
  'pay', 'pay_rate', 'pay_rates', 'pay_schedule', 'pay_period', 'pay_grade', 'pay_band', 'pay_frequency',
  'payroll', 'payroll_id', 'payroll_number',
  'bonus', 'bonuses', 'commission', 'commissions', 'hourly_rate', 'daily_rate', 'wage', 'wages',
  'stock_options', 'equity',
  ...BANK_KEYS,
] as const;

/** Removed from every answer while hidePersonalFields is on. Work email, job title, department, manager and work phone are NOT here. */
export const PERSONAL_KEYS = [
  // birth / age
  'date_of_birth', 'birth_date', 'birthdate', 'birthday', 'dob', 'age', 'place_of_birth', 'birth_place', 'country_of_birth',
  // home address
  'address', 'home_address', 'personal_address', 'residential_address', 'postal_address', 'registration_address',
  'actual_address', 'street', 'street_address', 'address_line_1', 'address_line_2', 'zip', 'zip_code', 'postal_code', 'postcode',
  // personal contact
  'personal_email', 'private_email', 'personal_phone', 'personal_phone_number', 'private_phone', 'home_phone',
  'mobile', 'mobile_number', 'mobile_phone', 'phone', 'phone_number', 'phone_numbers',
  // national identifiers and ID documents
  'national_id', 'national_id_number', 'personal_id', 'personal_code', 'personal_number', 'ssn', 'social_security_number',
  'tax_id', 'tax_number', 'tax_identification_number', 'tin', 'inn', 'pesel', 'passport', 'passport_number',
  'passport_details', 'id_card', 'id_number', 'identity_document', 'identity_documents', 'id_documents',
  'driver_license', 'drivers_license', 'driving_licence', 'driving_license',
  // emergency contacts
  'emergency_contact', 'emergency_contacts', 'next_of_kin',
  // demographics and family
  'gender', 'sex', 'marital_status', 'nationality', 'nationalities', 'citizenship', 'religion', 'ethnicity', 'race',
  'disability', 'number_of_children', 'dependents', 'spouse',
  ...BANK_KEYS,
] as const;

/** Compound keys the lists above do not spell out (`salary_effective_on`, `passport_expires_on`, ...). */
export const SALARY_KEY_PATTERN = /(^|_)(salar(y|ies)|compensations?|payroll|bonus(es)?|wages?|iban)(_|$)/;
export const PERSONAL_KEY_PATTERN = /(^|_)(birth(day|date)?|passports?|ssn|nationality|marital|iban)(_|$)/;

/**
 * Tenant-defined custom fields carry their meaning in a display NAME, not a
 * key, so they are matched by name. Heuristic and documented as such.
 */
export const SALARY_FIELD_NAME_PATTERN =
  /salar|compensat|payroll|\bpay\b|pay ?rate|payment|\bwages?\b|bonus|\bbank|iban|swift|invoice|hourly ?rate|daily ?rate|stipend|equity|stock option|commission|allowance/i;
export const PERSONAL_FIELD_NAME_PATTERN =
  /birth|\bage\b|home|personal|private|passport|national|\bssn\b|social security|\btax\b|identity|id card|\bid number|driver|licen[cs]e|emergency|next of kin|gender|\bsex\b|marital|nationality|citizenship|religio|ethnic|\brace\b|disabilit|health|medical|address|phone|mobile|\bbank|iban/i;

/** Keys whose value is a set of tenant custom fields (array of {name,value} or a map). */
export const CUSTOM_FIELD_CONTAINER_KEYS: ReadonlySet<string> = new Set(['custom_fields', 'custom_field_values', 'fields']);

const SALARY_KEY_SET: ReadonlySet<string> = new Set(SALARY_KEYS);
const PERSONAL_KEY_SET: ReadonlySet<string> = new Set(PERSONAL_KEYS);

export interface RedactOptions {
  hideSalaries?: boolean;
  hidePersonalFields?: boolean;
  /** Lowercased keys never stripped in this payload (an office's `address` on a locations list). */
  keepKeys?: ReadonlySet<string>;
}

/**
 * Keys a rule removed from an object, attached as a non-enumerable symbol so
 * JSON never carries it but a formatter can tell "hidden by your rule" from
 * "not granted by the API role" (v4's formatPerson does exactly that).
 */
export const RULES_STRIPPED: unique symbol = Symbol('peopleforce.rulesStripped');

export function strippedByRules(obj: unknown): string[] {
  if (!obj || typeof obj !== 'object') return [];
  return ((obj as Record<symbol, unknown>)[RULES_STRIPPED] as string[] | undefined) ?? [];
}

/** Would a rule strip this key? `parentKey` lets an office location keep its address. */
export function isRuleHiddenKey(key: string, opts: RedactOptions, parentKey?: string): boolean {
  const k = key.toLowerCase();
  if (opts.keepKeys?.has(k)) return false;
  // An office location's address is not a person's home address.
  if (k === 'address' && parentKey && /location|office/i.test(parentKey)) return false;
  if (opts.hideSalaries && (SALARY_KEY_SET.has(k) || SALARY_KEY_PATTERN.test(k))) return true;
  if (opts.hidePersonalFields && (PERSONAL_KEY_SET.has(k) || PERSONAL_KEY_PATTERN.test(k))) return true;
  return false;
}

/** Would a rule hide a tenant custom field with this display name? */
export function isRuleHiddenFieldName(name: string, opts: RedactOptions): boolean {
  if (opts.hideSalaries && SALARY_FIELD_NAME_PATTERN.test(name)) return true;
  if (opts.hidePersonalFields && PERSONAL_FIELD_NAME_PATTERN.test(name)) return true;
  return false;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Object.prototype.toString.call(v) === '[object Object]';
}

function fieldName(entry: unknown): string | undefined {
  if (!isPlainObject(entry)) return undefined;
  const n = entry.name ?? entry.label;
  return typeof n === 'string' ? n : undefined;
}

/** Drop the custom fields a rule hides, matching the display name (and, for maps, the key). */
function filterCustomFields(value: unknown, opts: RedactOptions): { kept: unknown; dropped: number } {
  if (Array.isArray(value)) {
    const kept = value.filter(e => {
      const name = fieldName(e);
      return !(name && isRuleHiddenFieldName(name, opts));
    });
    return { kept, dropped: value.length - kept.length };
  }
  if (isPlainObject(value)) {
    const kept: Record<string, unknown> = {};
    let dropped = 0;
    for (const [k, v] of Object.entries(value)) {
      const name = fieldName(v);
      if (isRuleHiddenFieldName(k, opts) || (name && isRuleHiddenFieldName(name, opts))) {
        dropped++;
        continue;
      }
      kept[k] = v;
    }
    return { kept, dropped };
  }
  return { kept: value, dropped: 0 };
}

function walk(value: unknown, opts: RedactOptions, parentKey?: string): unknown {
  if (Array.isArray(value)) return value.map(v => walk(v, opts, parentKey));
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  const stripped: string[] = [];
  for (const [k, v] of Object.entries(value)) {
    if (isRuleHiddenKey(k, opts, parentKey)) {
      stripped.push(k);
      continue;
    }
    if (CUSTOM_FIELD_CONTAINER_KEYS.has(k.toLowerCase())) {
      const { kept, dropped } = filterCustomFields(v, opts);
      if (dropped) stripped.push(`${k} (${dropped})`);
      out[k] = walk(kept, opts, k);
      continue;
    }
    out[k] = walk(v, opts, k);
  }
  if (stripped.length) Object.defineProperty(out, RULES_STRIPPED, { value: stripped, enumerable: false });
  return out;
}

/**
 * A deep copy of `value` without the keys the rules hide, at any depth,
 * including inside arrays and tenant custom fields. Returns `value` itself
 * when neither hide rule is on.
 */
export function redactPayload<T>(value: T, opts: RedactOptions): T {
  if (!opts.hideSalaries && !opts.hidePersonalFields) return value;
  return walk(value, opts) as T;
}

/** The response transform both clients install: office locations keep their address. */
export function responseRedactor(rules: PeopleForceAccessRules | undefined) {
  const base: RedactOptions = { hideSalaries: rules?.hideSalaries === true, hidePersonalFields: rules?.hidePersonalFields === true };
  if (!base.hideSalaries && !base.hidePersonalFields) return undefined;
  const officeOpts: RedactOptions = { ...base, keepKeys: new Set(['address']) };
  return (payload: unknown, path: string): unknown =>
    redactPayload(payload, /\/locations(\/|$|\?)/.test(path) ? officeOpts : base);
}

// ---------------------------------------------------------------------------
// Departments
// ---------------------------------------------------------------------------

export interface DepartmentRecord {
  id?: string | number | null;
  name?: string | null;
}

export interface ResolvedDepartments {
  ids: Set<string>;
  /** Lowercased names of the matched departments, for a reference that carries only a name. */
  names: Set<string>;
}

/** Match each allowlist entry by ID (exact) or name (case-insensitive). Entries that match nothing are returned. */
export function resolveAllowedDepartments(
  entries: readonly string[],
  departments: readonly DepartmentRecord[],
): { resolved: ResolvedDepartments; unmatched: string[] } {
  const resolved: ResolvedDepartments = { ids: new Set(), names: new Set() };
  const unmatched: string[] = [];
  for (const raw of entries) {
    const entry = String(raw ?? '').trim();
    if (!entry) continue;
    const lower = entry.toLowerCase();
    const hits = departments.filter(d =>
      (d.id !== undefined && d.id !== null && String(d.id) === entry) ||
      (typeof d.name === 'string' && d.name.trim().toLowerCase() === lower));
    if (!hits.length) {
      unmatched.push(entry);
      continue;
    }
    for (const d of hits) {
      if (d.id !== undefined && d.id !== null) resolved.ids.add(String(d.id));
      if (typeof d.name === 'string') resolved.names.add(d.name.trim().toLowerCase());
    }
  }
  return { resolved, unmatched };
}

/**
 * Is a department reference (`{id,name}`, a bare name, or nothing) inside the
 * resolved allowlist? An ID decides when present (two departments can share a
 * name); a name is used only when the reference carries no ID. No department
 * at all is outside (fail closed).
 */
export function departmentRefVisible(ref: unknown, resolved: ResolvedDepartments): boolean {
  if (ref === null || ref === undefined || ref === '') return false;
  if (typeof ref === 'string') return resolved.names.has(ref.trim().toLowerCase()) || resolved.ids.has(ref.trim());
  if (typeof ref === 'number') return resolved.ids.has(String(ref));
  if (isPlainObject(ref)) {
    if (ref.id !== undefined && ref.id !== null) return resolved.ids.has(String(ref.id));
    if (typeof ref.name === 'string') return resolved.names.has(ref.name.trim().toLowerCase());
  }
  return false;
}

// ---------------------------------------------------------------------------
// Per-connection cache (<= 5 minutes)
// ---------------------------------------------------------------------------

export const RULES_CACHE_TTL_MS = 5 * 60_000;
const cache = new Map<string, { at: number; value: unknown }>();
const MISS = Symbol('miss');

function cacheGet(key: string): unknown {
  const hit = cache.get(key);
  if (!hit) return MISS;
  if (Date.now() - hit.at > RULES_CACHE_TTL_MS) {
    cache.delete(key);
    return MISS;
  }
  return hit.value;
}

function cacheSet(key: string, value: unknown): void {
  cache.set(key, { at: Date.now(), value });
}

/** Load-through cache. Only successful loads are cached, so a failed lookup is retried next call. */
async function cached<T>(key: string, load: () => Promise<T>): Promise<T> {
  const hit = cacheGet(key);
  if (hit !== MISS) return hit as T;
  const value = await load();
  cacheSet(key, value);
  return value;
}

/** Tests only. */
export function clearPeopleForceRulesCache(): void {
  cache.clear();
}

// ---------------------------------------------------------------------------
// The guard: one per call, built from the loaded rules and a directory view
// of the connector's own API.
// ---------------------------------------------------------------------------

/** What the guard needs from a connector's API to place an employee in a department. */
export interface PeopleForceDirectory {
  /** Every department (all pages). */
  listAllDepartments(): Promise<DepartmentRecord[]>;
  /** One employee's department reference, or null when the record carries none. Throws on upstream errors. */
  employeeDepartment(id: string): Promise<unknown>;
  /** Every employee the key can see with their department, for filtering long lists without one call per row. */
  listDirectory(): Promise<Array<{ id: unknown; department: unknown }>>;
}

export type RuleFlag = 'hideSalaries' | 'hidePersonalFields';

const FLAG_LABEL: Record<RuleFlag, string> = {
  hideSalaries: 'Hide salaries',
  hidePersonalFields: 'Hide personal fields',
};

export class PeopleForceGuard {
  constructor(
    readonly rules: PeopleForceAccessRules | undefined,
    readonly label: string,
    private readonly directory: PeopleForceDirectory,
    private readonly cacheKey: string,
  ) {}

  /** A department allowlist is in force. */
  get restricted(): boolean {
    return normalizeKeyList(this.rules?.allowedDepartments).length > 0;
  }

  get redactOptions(): RedactOptions {
    return { hideSalaries: this.rules?.hideSalaries === true, hidePersonalFields: this.rules?.hidePersonalFields === true };
  }

  private async resolved(): Promise<ResolvedDepartments> {
    const entries = (this.rules?.allowedDepartments ?? []).map(e => String(e ?? '').trim()).filter(Boolean);
    const departments = await cached(`${this.cacheKey}|departments`, () => this.directory.listAllDepartments());
    const { resolved, unmatched } = resolveAllowedDepartments(entries, departments);
    if (unmatched.length) {
      throw new AccessRuleDenied(
        `${this.label}: the Allowed departments ${unmatched.length === 1 ? 'entry' : 'entries'} ` +
          `${unmatched.map(e => `"${e}"`).join(', ')} ${unmatched.length === 1 ? 'matches' : 'match'} no department ` +
          'by name or ID, so this call was refused rather than guess what it meant. ' +
          'Fix or remove the entry in the connection\'s Access Rules on the dashboard.',
        'not-allowed',
      );
    }
    return resolved;
  }

  /** Is this department reference inside the allowlist? Always true without one. */
  async departmentVisible(ref: unknown): Promise<boolean> {
    if (!this.restricted) return true;
    return departmentRefVisible(ref, await this.resolved());
  }

  private async loadDirectory(): Promise<void> {
    await cached(`${this.cacheKey}|directory`, async () => {
      const rows = await this.directory.listDirectory();
      for (const r of rows) {
        if (r.id !== undefined && r.id !== null) cacheSet(`${this.cacheKey}|emp|${String(r.id)}`, r.department ?? null);
      }
      return true;
    });
  }

  private async employeeDepartment(id: string, bulk: boolean): Promise<unknown> {
    const key = `${this.cacheKey}|emp|${id}`;
    const hit = cacheGet(key);
    if (hit !== MISS) return hit;
    if (bulk) {
      await this.loadDirectory();
      const again = cacheGet(key);
      if (again !== MISS) return again;
    }
    const dept = await this.directory.employeeDepartment(id);
    cacheSet(key, dept ?? null);
    return dept ?? null;
  }

  /**
   * For filtering a list row: is this employee inside the allowlist? Any
   * failure to place them (no id, lookup error, no department) hides the row.
   */
  async employeeVisibleInList(employeeId: unknown): Promise<boolean> {
    if (!this.restricted) return true;
    if (employeeId === undefined || employeeId === null || employeeId === '') return false;
    const resolved = await this.resolved();
    try {
      return departmentRefVisible(await this.employeeDepartment(String(employeeId), true), resolved);
    } catch {
      return false;
    }
  }

  /** Refuse a call addressed to an employee outside the allowlist. Upstream errors (404) propagate as themselves. */
  async assertEmployeeVisible(employeeId: unknown, what = 'employee'): Promise<void> {
    if (!this.restricted) return;
    if (employeeId === undefined || employeeId === null || employeeId === '') {
      throw this.hidden(`a call that names no ${what}`);
    }
    const resolved = await this.resolved();
    const dept = await this.employeeDepartment(String(employeeId), false);
    if (!departmentRefVisible(dept, resolved)) throw this.hidden(`${what} ${String(employeeId)}`);
  }

  hidden(what: string): AccessRuleDenied {
    return new AccessRuleDenied(
      `${this.label}: ${what} is outside this connection's allowed departments, so it was refused. ` +
        'Change "Allowed departments" in the connection\'s Access Rules on the dashboard to reach it.',
      'hidden',
    );
  }

  refusedByFlag(flag: RuleFlag, tool: string, why: string): AccessRuleDenied {
    return new AccessRuleDenied(
      `${this.label}: "${tool}" was refused because "${FLAG_LABEL[flag]}" is on for this connection (${why}). ` +
        'Turn it off in the connection\'s Access Rules on the dashboard to allow it.',
      'not-allowed',
    );
  }

  orgWideRefused(tool: string): AccessRuleDenied {
    return new AccessRuleDenied(
      `${this.label}: "${tool}" changes organisation-wide data that is not limited to one department, so it is refused ` +
        'while "Allowed departments" is set for this connection. Clear that rule to allow it.',
      'not-allowed',
    );
  }
}

// ---------------------------------------------------------------------------
// Tool policies: the classification IS the enforcement.
// ---------------------------------------------------------------------------

export interface ToolPolicy {
  /** exempt = touches no PeopleForce data (the shared REST helper tools). */
  access: 'read' | 'write' | 'exempt';
  /** Refused outright while this rule is on: the tool's whole purpose is that data. */
  refuseWhen?: ReadonlyArray<{ flag: RuleFlag; why: string }>;
  /** Argument naming the employee/person the call is about; checked before the data call. */
  employeeArg?: string;
  /** A write to org-wide data (org structure, a new person with no department): refused under an allowlist. */
  orgWideWrite?: boolean;
  /** Visibility of each row of a list response's `data` array under an allowlist. */
  rows?: (guard: PeopleForceGuard, row: any) => Promise<boolean>;
  /** Visibility of a single fetched item (the raw response) under an allowlist. */
  item?: (guard: PeopleForceGuard, value: any) => Promise<boolean>;
  /** Not department-scoped, and why: `reference` holds no employee records; `recruitment` is candidates, not employees. */
  unscoped?: 'reference' | 'recruitment';
}

export type ToolPolicies = Readonly<Record<string, ToolPolicy>>;

export interface GuardedResult<T> {
  value: T;
  /** Rows the allowlist hid from a list; undefined when the call is not a filtered list or no allowlist is set. */
  hidden?: number;
}

/**
 * Run one tool or REST call under the rules: refusals first (before any
 * upstream request), then the call, then the allowlist on what came back.
 * A tool with no policy is refused — a tool added later cannot skip the rules.
 */
export async function runGuarded<T>(
  guard: PeopleForceGuard,
  policies: ToolPolicies,
  tool: string,
  args: Record<string, unknown>,
  call: () => Promise<T>,
): Promise<GuardedResult<T>> {
  const policy = policies[tool];
  if (!policy) {
    throw new AccessRuleDenied(`${guard.label}: "${tool}" has no access-rule classification, so it was refused.`, 'not-allowed');
  }
  if (policy.access === 'write') assertWriteAllowed(guard.rules, guard.label, tool);
  for (const { flag, why } of policy.refuseWhen ?? []) {
    if (guard.rules?.[flag]) throw guard.refusedByFlag(flag, tool, why);
  }
  if (policy.orgWideWrite && guard.restricted) throw guard.orgWideRefused(tool);
  if (policy.employeeArg) await guard.assertEmployeeVisible(args[policy.employeeArg]);

  let value = (await call()) as T;
  if (!guard.restricted) return { value };

  if (policy.item && !(await policy.item(guard, value))) {
    throw guard.hidden(`the record "${tool}" returned`);
  }
  if (policy.rows) {
    const rows = (value as { data?: unknown[] } | undefined)?.data;
    if (Array.isArray(rows)) {
      const kept: unknown[] = [];
      for (const row of rows) if (await policy.rows(guard, row)) kept.push(row);
      value = { ...(value as object), data: kept } as T;
      return { value, hidden: rows.length - kept.length };
    }
    return { value, hidden: 0 };
  }
  return { value };
}

/** One line under a filtered list, so it is never read as complete. */
export function hiddenRowsNote(hidden: number | undefined): string {
  if (!hidden) return '';
  return `${hidden} result${hidden === 1 ? '' : 's'} on this page ${hidden === 1 ? 'was' : 'were'} hidden by this connection's ` +
    'access rules (Allowed departments), so this list is not complete.';
}

export function appendHiddenNote(text: string, hidden: number | undefined): string {
  const note = hiddenRowsNote(hidden);
  return note ? `${text}\n\n${note}` : text;
}

/** JSON body for a REST list: `hiddenByRules` whenever an allowlist filtered it. */
export function withHiddenCount<T>(value: T, hidden: number | undefined): T | (T & { hiddenByRules: number }) {
  if (hidden === undefined || !value || typeof value !== 'object' || Array.isArray(value)) return value;
  return { ...(value as object), hiddenByRules: hidden } as T & { hiddenByRules: number };
}

// ---------------------------------------------------------------------------
// Loading the rules (test seam)
// ---------------------------------------------------------------------------

type RulesLoader = (instanceId: string | undefined, label: string) => Promise<PeopleForceAccessRules | undefined>;
let loader: RulesLoader = (instanceId, label) => rulesFor<PeopleForceAccessRules>(instanceId, label);

/** Load the connection's rules; throws AccessRuleDenied('rules-unavailable') when the store cannot be read. */
export function loadPeopleForceRules(instanceId: string | undefined, label: string): Promise<PeopleForceAccessRules | undefined> {
  return loader(instanceId, label);
}

/** Tests only: replace the store read. Pass null to restore it. */
export function setPeopleForceRulesLoaderForTests(fn: RulesLoader | null): void {
  loader = fn ?? ((instanceId, label) => rulesFor<PeopleForceAccessRules>(instanceId, label));
}

/** Cache key per connection, never shared between the two connectors. */
export function rulesCacheKey(slug: string, session: { instanceId?: string; email?: string } | undefined): string {
  return `${slug}:${session?.instanceId ?? session?.email ?? 'anonymous'}`;
}

// ---------------------------------------------------------------------------
// Shared row-visibility helpers
// ---------------------------------------------------------------------------

/** Walk every page of a list endpoint, stopping at the reported last page, an empty page, or `cap` pages. */
export async function allPages<T>(
  fetchPage: (page: number) => Promise<{ data?: T[] } | undefined>,
  lastPage: (res: any) => number | undefined,
  cap = 40,
): Promise<T[]> {
  const all: T[] = [];
  for (let page = 1; page <= cap; page++) {
    const res = await fetchPage(page);
    const data = res?.data ?? [];
    all.push(...data);
    const last = lastPage(res);
    if (last !== undefined ? page >= last : data.length === 0) break;
  }
  return all;
}

/** A department row of a departments list (the row IS the department). */
export const departmentRowVisible = (g: PeopleForceGuard, d: any): Promise<boolean> =>
  g.departmentVisible(d && typeof d === 'object' ? { id: d.id, name: d.name } : d);

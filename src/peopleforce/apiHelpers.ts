// src/peopleforce/apiHelpers.ts
// Bearer-token / API-Key HTTP client for the PeopleForce public REST API.
// Docs: https://apidoc.peopleforce.io/
//
// The API surface here mirrors what the public v2 API actually accepts,
// verified against a live workspace on 2026-07-16:
//   - Pagination is server-fixed (50/page for /employees + /departments,
//     100/page for /leave_requests). No `per_page`/`limit`/etc. override
//     works; only `page` navigates.
//   - Filter params that work: `status` (employees), `state` (leave requests).
//   - Filter params that DO NOT work despite looking obvious: `department_id`
//     on /employees, `employee_id` on /leave_requests, and any date-range
//     filter on /leave_requests (v2). v3 documents `employee_id` and
//     `states[]` on its /leave_requests (UNVERIFIED live), so code using them
//     still drops rows for anyone else rather than trusting the filter.
//     Nested endpoints like /employees/{id}/leave_requests are 404. The response body wraps the
//     collection in { data, metadata: { pagination: { page, pages, count,
//     items } } }.

import { UserError } from 'fastmcp';
import { UserSession } from '../userSession.js';
import { AccessRuleDenied } from '../accessRules/core.js';

const DEFAULT_BASE_URL = process.env.PEOPLEFORCE_BASE_URL || 'https://app.peopleforce.io/api/public/v2';

// Recruitment lives on the v3 API, not v2 (verified against the developer portal
// on 2026-07-22: every /recruitment/* path is under /api/public/v3). The public
// Careers API (published job descriptions) is a separate namespace on the same
// host. Both use the same X-API-KEY / Bearer auth as v2.
const DEFAULT_RECRUITMENT_BASE_URL = 'https://app.peopleforce.io/api/public/v3';
const DEFAULT_CAREERS_BASE_URL = 'https://app.peopleforce.io/api/careers/v1';

/**
 * Derive the v3 recruitment base from the resolved v2 base by swapping the
 * version segment. Honors an explicit `PEOPLEFORCE_RECRUITMENT_BASE_URL`
 * override. The stored base is effectively always `.../api/public/v2` (the
 * per-connection base is not persisted), so the swap is safe; if a custom base
 * without the `/v2` marker is in play we fall back to the public v3 base rather
 * than guessing. Exported for unit tests.
 */
export function deriveRecruitmentBaseUrl(v2Base: string): string {
  const override = process.env.PEOPLEFORCE_RECRUITMENT_BASE_URL;
  if (override) return override.replace(/\/+$/, '');
  if (v2Base.includes('/api/public/v2')) {
    return v2Base.replace('/api/public/v2', '/api/public/v3');
  }
  return DEFAULT_RECRUITMENT_BASE_URL;
}

/**
 * Derive the Careers API base (`/api/careers/v1`) from the resolved base's
 * origin. Honors `PEOPLEFORCE_CAREERS_BASE_URL`. Exported for unit tests.
 */
export function deriveCareersBaseUrl(v2Base: string): string {
  const override = process.env.PEOPLEFORCE_CAREERS_BASE_URL;
  if (override) return override.replace(/\/+$/, '');
  try {
    return `${new URL(v2Base).origin}/api/careers/v1`;
  } catch {
    return DEFAULT_CAREERS_BASE_URL;
  }
}

/**
 * Query values accepted by the client. Arrays are serialized as repeated
 * bracketed keys (`skills[]=a&skills[]=b`), which is what the PeopleForce v3
 * filters expect. Literal bracket keys (`created_at[gte]`) pass through as-is.
 */
export type PeopleForceQueryValue = string | number | undefined | null | Array<string | number>;
export type PeopleForceQueryParams = Record<string, PeopleForceQueryValue>;

/** Append query params onto a URL, expanding arrays into repeated `key[]` entries. */
export function appendQueryParams(url: URL, query?: PeopleForceQueryParams): void {
  if (!query) return;
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) {
      if (v.length === 0) continue;
      const key = k.endsWith('[]') ? k : `${k}[]`;
      for (const item of v) {
        if (item === undefined || item === null) continue;
        url.searchParams.append(key, String(item));
      }
    } else {
      url.searchParams.set(k, String(v));
    }
  }
}

// Rich objects the API embeds inside employee records.
export type PeopleForceRef = {
  id?: number | string;
  name?: string;
} | null;

export type PeopleForceNamed = {
  id?: number | string;
  name?: string;
};

export type PeopleForceLeaveType = {
  id?: number | string;
  name?: string;
  /** "hours" or "days". */
  unit?: string;
  hex_color?: string;
};

export type PeopleForceLocation = {
  id?: number | string;
  name?: string;
  country_code?: string;
  address?: string;
  time_zone?: string;
  holiday_policy_id?: number | string | null;
};

export type PeopleForceLeaveBalance = {
  id?: number | string;
  effective_on?: string;
  /** Numeric balance in the leave_type.unit (hours or days). */
  balance?: number;
  leave_type?: PeopleForceLeaveType | null;
  leave_type_policy?: { id?: number | string; name?: string } | null;
};

export type PeopleForceEmployeeSkill = {
  id?: number | string;
  /** "beginner" | "intermediate" | "proficient" | "expert" | etc. */
  level?: string;
  skill?: PeopleForceNamed | null;
};

export type PeopleForceTask = {
  id?: number | string;
  title?: string;
  type?: string;
  starts_on?: string | null;
  ends_on?: string | null;
  completed_at?: string | null;
  completed?: boolean;
  description_plain?: string | null;
  associated_to?: { id?: number | string; type?: string; full_name?: string; email?: string } | null;
  assigned_to?: { id?: number | string; full_name?: string; email?: string } | null;
  created_by?: { id?: number | string; full_name?: string; email?: string } | null;
};

/**
 * A PeopleForce custom ("additional") profile field. The People-directory
 * sections a tenant adds (e.g. "Dev Sprint", "Development") come through here.
 * Wire shape varies by tenant/endpoint, so every plausible key is optional and
 * {@link formatCustomFields} renders whichever are present.
 */
export type PeopleForceCustomField = {
  id?: number | string;
  name?: string;
  label?: string;
  value?: unknown;
  /** Multi-select custom fields return an array of values instead of a scalar. */
  values?: unknown[];
  field_type?: string;
};

/**
 * Values the /employees `status` filter actually honours, verified live
 * 2026-08-18 against a 262-employee workspace:
 *
 *   (omitted)     110 rows, all active  — the default is ACTIVE-ONLY, not "all"
 *   active        110 rows              — same as the default
 *   probation         4 rows, all active — a real server-side segment. The 4 fit
 *                     one page only because that tenant had 4 people on
 *                     probation; the segment paginates like any other list.
 *   inactive      152 rows, all inactive — the departed cohort
 *
 * Two values are deliberately excluded because they misbehave:
 *   on_probation  silently IGNORED — returns the byte-identical default list,
 *                 so a typo fails OPEN with a plausible full directory rather
 *                 than a 400. This is why the tool validates against the
 *                 allowlist instead of forwarding an arbitrary string.
 *   terminated    156 rows spanning BOTH active and inactive (152 + the 4 on
 *                 probation), i.e. some union segment, not a termination
 *                 cohort. Use 'inactive' for departed employees.
 *
 * There is no value that returns all 262 — no "all" exists in the enum.
 */
export const EMPLOYEE_STATUS_VALUES = ['active', 'probation', 'inactive'] as const;
export type EmployeeStatus = (typeof EMPLOYEE_STATUS_VALUES)[number];

/**
 * Probation lifecycle as this connector can honestly report it.
 *
 * PeopleForce exposes probation membership two ways — the first-class
 * `probation_ends_on` date on the employee record, and the server-side
 * `status=probation` filter — but there is NO probation_status field on the
 * record itself. `active`/`inactive` is the only status the payload carries.
 *
 * 'probation_failed' is reserved and never emitted: the API surfaces no
 * termination/dismissal date (verified 2026-08-18 on a record that ended
 * probation and then went inactive — the probation date survives offboarding,
 * but nothing records WHEN the person left). Without that date, "terminated
 * during probation" cannot be distinguished from "terminated three years
 * later". If a termination date ever appears, this becomes computable
 * retroactively over existing rows, because probation_ends_on is retained.
 */
export const PROBATION_STATUS_VALUES = [
  'on_probation',
  'probation_passed',
  'inactive',
  'unknown',
  /** Reserved — not emitted. Needs a termination date the API does not expose. */
  'probation_failed',
] as const;
export type ProbationStatus = (typeof PROBATION_STATUS_VALUES)[number];

export type PeopleForceEmployee = {
  id?: number | string;
  active?: boolean;
  employee_number?: string;
  full_name?: string;
  first_name?: string;
  middle_name?: string;
  last_name?: string;
  email?: string;
  personal_email?: string;
  mobile_number?: string | null;
  work_phone_number?: string | null;
  date_of_birth?: string | null;
  probation_ends_on?: string | null;
  hired_on?: string | null;
  position?: PeopleForceRef | string;
  job_level?: PeopleForceRef;
  location?: (PeopleForceRef & { address?: string; time_zone?: string }) | null;
  employment_type?: PeopleForceRef;
  division?: PeopleForceRef;
  department?: PeopleForceRef;
  reporting_to?: PeopleForceRef;
  job_profile?: PeopleForceRef;
  avatar_url?: string | null;
  /**
   * Tenant-defined custom fields from the People-directory profile (e.g.
   * "Dev Sprint", "Development"). PeopleForce returns these either as an array
   * of {name,value} records or as a {name: value} map depending on the tenant;
   * `custom_field_values` is a seen alias. {@link formatCustomFields} handles
   * every shape, so a renamed/added field surfaces with no code change.
   */
  custom_fields?: PeopleForceCustomField[] | Record<string, unknown>;
  custom_field_values?: PeopleForceCustomField[] | Record<string, unknown>;
};

export type PeopleForceDepartment = {
  id?: number | string;
  name?: string;
  description?: string;
  parent_id?: number | string | null;
  employees_count?: number;
};

export type PeopleForceLeaveRequest = {
  id?: number | string;
  employee_id?: number | string;
  leave_type_id?: number | string;
  /** PeopleForce returns leave_type as a plain string on list responses (e.g. "Vacation"). */
  leave_type?: string;
  state?: string;
  amount?: string;
  hours?: string;
  tracking_time_in?: string;
  on_demand?: boolean;
  starts_on?: string;
  ends_on?: string;
  comment?: string | null;
  attachment_url?: string | null;
  employee?: {
    id?: number | string;
    first_name?: string;
    last_name?: string;
    email?: string;
  } | null;
};

// === Recruitment (v3) ===
// Response bodies for the v3 recruitment endpoints are not published (the portal
// renders them client-side), so these types are best-effort: they list the
// fields the docs/webhooks strongly imply, with alternates where the wire name
// is uncertain. The formatters render whatever is present and JSON-dump records
// they don't recognize, so nothing is silently dropped if a shape differs.

export type PeopleForceStage = {
  id?: number | string;
  name?: string;
  /** Alternate labels seen on the wire for the same concept. */
  title?: string;
  label?: string;
  /** e.g. "hired", "disqualified", "interview" — the terminal/kind marker. */
  kind?: string;
  position?: number;
};

export type PeopleForcePipeline = {
  id?: number | string;
  name?: string;
  stages?: PeopleForceStage[];
};

export type PeopleForceVacancy = {
  id?: number | string;
  title?: string;
  name?: string;
  status?: string;
  state?: string;
  description?: string;
  description_plain?: string;
  department?: PeopleForceRef | string;
  division?: PeopleForceRef | string;
  location?: PeopleForceRef | string;
  pipeline?: PeopleForcePipeline | null;
  stages?: PeopleForceStage[];
  /** Real v3 field; `candidates_count` kept as a legacy alias. */
  applications_count?: number;
  candidates_count?: number;
  created_at?: string;
};

export type PeopleForceCandidateRef = {
  id?: number | string;
  full_name?: string;
  first_name?: string;
  last_name?: string;
  email?: string;
};

export type PeopleForceCandidate = {
  id?: number | string;
  full_name?: string;
  first_name?: string;
  last_name?: string;
  email?: string;
  /** v3 returns an array of phone strings; the scalar aliases are legacy fallbacks. */
  phone_numbers?: string[];
  phone?: string;
  phone_number?: string;
  location?: PeopleForceRef | string;
  source?: PeopleForceRef | string;
  /** v3 salary is `desired_salary` (+ `currency_code`); the *_expectation names are legacy. */
  desired_salary?: string | number;
  currency_code?: string;
  salary_expectation?: string | number;
  expected_salary?: string | number;
  skills?: Array<PeopleForceNamed | string> | string;
  stage?: PeopleForceStage | string;
  pipeline_stage?: PeopleForceStage | string;
  vacancy?: PeopleForceRef | string;
  disqualified?: boolean;
  created_at?: string;
  updated_at?: string;
};

export type PeopleForceApplication = {
  id?: number | string;
  candidate?: PeopleForceCandidateRef | null;
  candidate_id?: number | string;
  /** Some responses key the candidate as "applicant" instead of "candidate". */
  applicant?: PeopleForceCandidateRef | null;
  applicant_id?: number | string;
  vacancy?: PeopleForceRef | null;
  vacancy_id?: number | string;
  /** v3 current-stage field is `pipeline_state` {id,name}; the others are fallbacks. */
  pipeline_state?: PeopleForceStage | string;
  stage?: PeopleForceStage | string;
  pipeline_stage?: PeopleForceStage | string;
  applicant_state?: PeopleForceStage | string;
  state?: string;
  disqualified?: boolean;
  /** v3 marks disqualification with a timestamp rather than a boolean. */
  disqualified_at?: string | null;
  disqualify_reason?: PeopleForceRef | string;
  created_at?: string;
};

/** The candidate reference an application carries, under whichever key. */
function applicationCandidate(a: PeopleForceApplication): PeopleForceCandidateRef | null | undefined {
  return a.candidate ?? a.applicant;
}

/** The candidate id an application carries, under whichever key. */
function applicationCandidateId(a: PeopleForceApplication): number | string | undefined {
  return applicationCandidate(a)?.id ?? a.candidate_id ?? a.applicant_id;
}

export type PeopleForceCandidateNote = {
  id?: number | string;
  /** v3 note text field; body/text/content kept as legacy fallbacks. */
  comment?: string;
  body?: string;
  text?: string;
  content?: string;
  author?: PeopleForceRef | { full_name?: string } | string;
  created_by?: { full_name?: string } | null;
  created_at?: string;
};

export type PeopleForceCandidateExperience = {
  id?: number | string;
  company?: string;
  company_name?: string;
  position?: string;
  title?: string;
  starts_on?: string;
  ends_on?: string;
  description?: string;
};

export type PeopleForceCandidateEducation = {
  id?: number | string;
  /** v3 uses school/name/subject/from_year/to_year; the others are legacy fallbacks. */
  school?: string;
  name?: string;
  subject?: string;
  from_year?: number | string;
  to_year?: number | string;
  description?: string;
  institution?: string;
  degree?: string;
  field_of_study?: string;
  starts_on?: string;
  ends_on?: string;
};

/**
 * A pipeline movement as v3 returns it: the destination `stage`, the
 * `vacancy_application` it belongs to (carrying `applicant_id`/`vacancy_id`),
 * who moved it (`created_by`) and when (`entered_at`). The from/to/candidate
 * fields are legacy fallbacks kept for older/webhook shapes.
 */
export type PeopleForceMovement = {
  id?: number | string;
  vacancy_application?: { id?: number | string; applicant_id?: number | string; vacancy_id?: number | string } | null;
  stage?: PeopleForceStage | string;
  created_by?: { full_name?: string } | null;
  entered_at?: string;
  candidate?: PeopleForceCandidateRef | null;
  vacancy?: PeopleForceRef | null;
  from_stage?: PeopleForceStage | string;
  to_stage?: PeopleForceStage | string;
  moved_by?: { full_name?: string } | null;
  created_at?: string;
};

/** Composite payload assembled by {@link PeopleForceClient.getCandidateDossier}. */
export type PeopleForceCandidateDossier = {
  candidate?: PeopleForceCandidate;
  notes: PeopleForceCandidateNote[];
  experiences: PeopleForceCandidateExperience[];
  educations: PeopleForceCandidateEducation[];
  /** Present only when a vacancyId was supplied and a matching application was found. */
  application?: PeopleForceApplication;
  /** Human-readable notes about any sub-fetch that failed (dossier is best-effort). */
  errors: string[];
};

// === Performance & Learning (v3) ===
// Objectives (OKRs), KPIs, and the Knowledge Base ("Learning") surface all live
// on the same v3 base as recruitment. Shapes below are transcribed from the
// public developer portal (developer.peopleforce.io); formatters fall back to a
// JSON dump if a record doesn't match, so nothing is silently dropped.

/** The compact employee reference (`owner`, `created_by`) these v3 payloads embed. */
export type PeopleForceEmployeeShort = {
  id?: number | string;
  first_name?: string;
  last_name?: string;
  email?: string;
};

export type PeopleForceKeyResult = {
  id?: number | string;
  title?: string;
  progress?: number;
  start?: number;
  target?: number;
  metric?: string;
  weight?: number;
  status?: string;
  currency_code?: string;
};

export type PeopleForceObjective = {
  id?: number | string;
  title?: string;
  progress?: number;
  status?: string;
  starts_on?: string;
  ends_on?: string;
  owner?: PeopleForceEmployeeShort | null;
  created_at?: string;
  updated_at?: string;
  key_results?: PeopleForceKeyResult[];
};

export type PeopleForceKpi = {
  id?: number | string;
  title?: string;
  description?: string;
  weight?: number;
  currency_code?: string;
  metric?: string;
  status?: string;
  /** "individual" | "department" | "location" | "division" | "company". */
  kpi_type?: string;
  progress_percentage?: number;
  location?: PeopleForceNamed | null;
  division?: PeopleForceNamed | null;
  department?: PeopleForceNamed | null;
  owner?: PeopleForceEmployeeShort | null;
  created_at?: string;
  updated_at?: string;
};

export type PeopleForceKnowledgeCategory = {
  id?: number | string;
  name?: string;
  description?: string;
  emoji?: string;
  hex_color?: string;
  position?: number;
  created_by?: PeopleForceEmployeeShort | null;
  created_at?: string;
  updated_at?: string;
};

export type PeopleForceKnowledgeArticle = {
  id?: number | string;
  title?: string;
  /**
   * Docs say string, but live tenants return the rich-text body as a structured
   * object — hence `unknown`. {@link formatKnowledgeArticle} serializes it rather
   * than coercing to "[object Object]".
   */
  body?: unknown;
  body_html?: unknown;
  position?: number;
  created_by?: PeopleForceEmployeeShort | null;
  category?: PeopleForceNamed | null;
  created_at?: string;
  updated_at?: string;
};

// === Employee custom tables (v3) ===
// PeopleForce "tables" are repeating-row custom sections on a profile (e.g. a
// "Dev Sprint participation" table). Definitions come from /employee_tables;
// a specific employee's rows come from /employees/{id}/tables/{internal_name}.

export type PeopleForceTableColumnOption = { id?: number | string; value?: string };

export type PeopleForceTableColumnDef = {
  id?: number | string;
  name?: string;
  internal_name?: string;
  type?: string;
  options?: PeopleForceTableColumnOption[];
};

export type PeopleForceEmployeeTableDef = {
  id?: number | string;
  name?: string;
  internal_name?: string;
  description?: string;
  group?: PeopleForceNamed | null;
  columns?: PeopleForceTableColumnDef[];
  created_at?: string;
  updated_at?: string;
};

/** List items are wrapped in an `EmployeeTable` key; also accept the bare shape. */
export type PeopleForceEmployeeTableListItem = { EmployeeTable?: PeopleForceEmployeeTableDef } & PeopleForceEmployeeTableDef;

/**
 * A single cell value. Type depends on the column: scalar, a `{id,value}` option
 * (single-select), an array of them (multi-select), or an employee ref.
 */
export type PeopleForceTableCellValue =
  | string
  | number
  | boolean
  | null
  | { id?: number | string; value?: string }
  | Array<{ id?: number | string; value?: string }>
  | { id?: number | string; full_name?: string; email?: string };

export type PeopleForceEmployeeTableRow = {
  id?: number | string;
  /** Keyed by column internal_name → typed cell value. */
  columns?: Record<string, PeopleForceTableCellValue>;
  created_at?: string;
  updated_at?: string;
};

export type PeopleForceEmployeeTableData = {
  id?: number | string;
  internal_name?: string;
  name?: string;
  description?: string;
  rows?: PeopleForceEmployeeTableRow[];
};

/** Pagination shape the API actually returns. Server-forced page size. */
/** One salary record (v3). `amount` is a decimal string; `per` is the pay period. */
export type PeopleForceSalary = {
  id?: number;
  effective_on?: string;
  amount?: string;
  currency_code?: string;
  per?: string;
  comment?: string | null;
  overtime?: boolean;
  pay_schedule?: { id?: number; name?: string } | null;
  compensation_component?: { id?: number; name?: string; code?: string; payout_type?: string; frequency?: string } | null;
};

/**
 * A public holiday (v3). A one-day holiday has `occurs_on`; a span has
 * `starts_on`/`ends_on`. `working: true` marks a working-day exception (a
 * weekend made a working day), not a day off. `observed_on` is the day off
 * when the holiday falls on a weekend; `compensated_on` the day given instead.
 */
export type PeopleForceHoliday = {
  id?: number;
  name?: string;
  occurs_on?: string;
  starts_on?: string;
  ends_on?: string;
  working?: boolean;
  compensated_on?: string | null;
  observed_on?: string | null;
  holiday_policy_id?: number;
};

export type PeopleForceHolidayPolicy = { id?: number; name?: string; country_code?: string };

export type PeopleForcePagination = {
  page?: number;
  pages?: number;
  count?: number;
  items?: number;
};

/** Envelope shape for list endpoints. */
export type PeopleForceListResponse<T> = {
  data: T[];
  metadata?: { pagination?: PeopleForcePagination };
};

export type PeopleForceClientOptions = {
  /** Rewrites each parsed JSON response (the access rules' key-stripping). */
  transformResponse?: (payload: unknown, path: string) => unknown;
};

export class PeopleForceClient {
  public readonly baseUrl: string;
  /** v3 base for the Recruitment API (candidates, vacancies, applications). */
  public readonly recruitmentBaseUrl: string;
  /** Public Careers API base (published job descriptions). */
  public readonly careersBaseUrl: string;

  /**
   * Applied to every parsed JSON response before any caller sees it. The
   * access rules install their key-stripping here (src/peopleforce/accessRules.ts),
   * so a hidden key cannot reach a formatter or a REST body by any path.
   */
  private readonly transformResponse?: (payload: unknown, path: string) => unknown;

  constructor(private token: string, baseUrl?: string, options: PeopleForceClientOptions = {}) {
    this.transformResponse = options.transformResponse;
    this.baseUrl = (baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.recruitmentBaseUrl = deriveRecruitmentBaseUrl(this.baseUrl);
    this.careersBaseUrl = deriveCareersBaseUrl(this.baseUrl);
  }

  /**
   * The v3 API base. Recruitment, Performance (objectives/KPIs) and the
   * Knowledge Base all share it — this alias reads clearly at the non-recruitment
   * call sites without introducing a second derivation.
   */
  private get apiV3BaseUrl(): string {
    return this.recruitmentBaseUrl;
  }

  private request<T>(
    method: string,
    path: string,
    body?: unknown,
    query?: PeopleForceQueryParams,
  ): Promise<T> {
    return this.requestAt<T>(this.baseUrl, method, path, body, query);
  }

  private async requestAt<T>(
    base: string,
    method: string,
    path: string,
    body?: unknown,
    query?: PeopleForceQueryParams,
  ): Promise<T> {
    const url = new URL(`${base}${path}`);
    appendQueryParams(url, query);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30_000);
    let res: Response;
    try {
      res = await fetch(url.toString(), {
        method,
        headers: {
          // PeopleForce accepts either `X-API-KEY: <key>` (personal API keys)
          // or `Authorization: Bearer <token>` (OAuth). Sending both is
          // harmless — the API picks whichever it recognizes.
          'X-API-KEY': this.token,
          Authorization: `Bearer ${this.token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        throw new Error(`PeopleForce API ${method} ${path} timed out after 30000ms`);
      }
      throw err;
    } finally {
      clearTimeout(timeout);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const err: any = new Error(`PeopleForce API ${method} ${path} failed: ${res.status} ${text}`);
      err.status = res.status;
      err.body = text;
      throw err;
    }
    if (res.status === 204) return undefined as unknown as T;
    if (res.headers.get('content-type')?.includes('application/json')) {
      const json = await res.json();
      return (this.transformResponse ? this.transformResponse(json, path) : json) as T;
    }
    return undefined as unknown as T;
  }

  // === Employees ===

  listEmployees(input: {
    page?: number;
    /** Verified allowlist — see EMPLOYEE_STATUS_VALUES. Omitting it returns
     *  ACTIVE employees only, not everyone. */
    status?: EmployeeStatus;
  } = {}): Promise<PeopleForceListResponse<PeopleForceEmployee>> {
    return this.request('GET', '/employees', undefined, {
      page: input.page,
      status: input.status,
    });
  }

  getEmployee(id: string | number): Promise<{ data: PeopleForceEmployee }> {
    return this.request('GET', `/employees/${encodeURIComponent(String(id))}`);
  }

  // === Departments ===

  listDepartments(input: { page?: number } = {}): Promise<PeopleForceListResponse<PeopleForceDepartment>> {
    return this.request('GET', '/departments', undefined, {
      page: input.page,
    });
  }

  // === Leave requests ===

  listLeaveRequests(input: {
    page?: number;
    state?: string;
  } = {}): Promise<PeopleForceListResponse<PeopleForceLeaveRequest>> {
    return this.request('GET', '/leave_requests', undefined, {
      page: input.page,
      state: input.state,
    });
  }

  createLeaveRequest(input: {
    employeeId: string | number;
    leaveTypeId: string | number;
    startsOn: string;
    endsOn: string;
    comment?: string;
  }): Promise<{ data: PeopleForceLeaveRequest }> {
    return this.request('POST', '/leave_requests', {
      employee_id: input.employeeId,
      leave_type_id: input.leaveTypeId,
      starts_on: input.startsOn,
      ends_on: input.endsOn,
      comment: input.comment,
    });
  }

  getLeaveRequest(id: string | number): Promise<{ data: PeopleForceLeaveRequest }> {
    return this.request('GET', `/leave_requests/${encodeURIComponent(String(id))}`);
  }

  // === Reference / lookup data ===

  listLeaveTypes(input: { page?: number } = {}): Promise<PeopleForceListResponse<PeopleForceLeaveType>> {
    return this.request('GET', '/leave_types', undefined, { page: input.page });
  }

  listPositions(input: { page?: number } = {}): Promise<PeopleForceListResponse<PeopleForceNamed>> {
    return this.request('GET', '/positions', undefined, { page: input.page });
  }

  listDivisions(input: { page?: number } = {}): Promise<PeopleForceListResponse<PeopleForceNamed>> {
    return this.request('GET', '/divisions', undefined, { page: input.page });
  }

  listLocations(input: { page?: number } = {}): Promise<PeopleForceListResponse<PeopleForceLocation>> {
    return this.request('GET', '/locations', undefined, { page: input.page });
  }

  listEmploymentTypes(input: { page?: number } = {}): Promise<PeopleForceListResponse<PeopleForceNamed>> {
    return this.request('GET', '/employment_types', undefined, { page: input.page });
  }

  listJobLevels(input: { page?: number } = {}): Promise<PeopleForceListResponse<PeopleForceNamed>> {
    return this.request('GET', '/job_levels', undefined, { page: input.page });
  }

  listSkills(input: { page?: number } = {}): Promise<PeopleForceListResponse<PeopleForceNamed>> {
    return this.request('GET', '/skills', undefined, { page: input.page });
  }

  listCompetencies(input: { page?: number } = {}): Promise<PeopleForceListResponse<PeopleForceNamed>> {
    return this.request('GET', '/competencies', undefined, { page: input.page });
  }

  listTasks(input: { page?: number } = {}): Promise<PeopleForceListResponse<PeopleForceTask>> {
    return this.request('GET', '/tasks', undefined, { page: input.page });
  }

  // === Employee-nested ===

  // === Compensation and holidays (v3) ===

  /** Needs a key whose restriction allows viewing compensation; otherwise 403. Not paginated upstream. */
  listEmployeeSalaries(employeeId: string | number): Promise<PeopleForceListResponse<PeopleForceSalary>> {
    return this.requestAt(this.apiV3BaseUrl, 'GET', `/employees/${encodeURIComponent(String(employeeId))}/salaries`);
  }

  listHolidays(input: { page?: number } = {}): Promise<PeopleForceListResponse<PeopleForceHoliday>> {
    return this.requestAt(this.apiV3BaseUrl, 'GET', '/holidays', undefined, { page: input.page });
  }

  listHolidayPolicies(input: { page?: number } = {}): Promise<PeopleForceListResponse<PeopleForceHolidayPolicy>> {
    return this.requestAt(this.apiV3BaseUrl, 'GET', '/holiday_policies', undefined, { page: input.page });
  }

  /** The holidays that apply to this employee (their location's holiday policy). */
  listEmployeeHolidays(employeeId: string | number, input: { page?: number } = {}): Promise<PeopleForceListResponse<PeopleForceHoliday>> {
    return this.requestAt(this.apiV3BaseUrl, 'GET', `/employees/${encodeURIComponent(String(employeeId))}/holidays`, undefined, { page: input.page });
  }

  /** v3 leave requests for one employee; v3 filters by employee and state, which v2 cannot. */
  listEmployeeLeaveRequestsV3(employeeId: string | number, input: { page?: number; states?: string[] } = {}): Promise<PeopleForceListResponse<PeopleForceLeaveRequest>> {
    return this.requestAt(this.apiV3BaseUrl, 'GET', '/leave_requests', undefined, {
      page: input.page,
      employee_id: String(employeeId),
      ...(input.states?.length ? { 'states[]': input.states } : {}),
    });
  }

  listEmployeeLeaveBalances(employeeId: string | number): Promise<PeopleForceListResponse<PeopleForceLeaveBalance>> {
    return this.request('GET', `/employees/${encodeURIComponent(String(employeeId))}/leave_balances`);
  }

  listEmployeeSkills(employeeId: string | number): Promise<PeopleForceListResponse<PeopleForceEmployeeSkill>> {
    return this.request('GET', `/employees/${encodeURIComponent(String(employeeId))}/skills`);
  }

  /**
   * Employee-scoped list endpoints whose payload shape isn't documented and
   * that returned zero rows on the reference workspace we probed. We forward
   * the response as `unknown[]` so the tool layer can dump the JSON verbatim
   * without inventing a schema — safer than guessing keys the API might not
   * emit.
   */
  listEmployeeDocuments(employeeId: string | number): Promise<PeopleForceListResponse<Record<string, unknown>>> {
    return this.request('GET', `/employees/${encodeURIComponent(String(employeeId))}/documents`);
  }

  listEmployeeNotes(employeeId: string | number): Promise<PeopleForceListResponse<Record<string, unknown>>> {
    return this.request('GET', `/employees/${encodeURIComponent(String(employeeId))}/notes`);
  }

  listEmployeeEmergencyContacts(employeeId: string | number): Promise<PeopleForceListResponse<Record<string, unknown>>> {
    return this.request('GET', `/employees/${encodeURIComponent(String(employeeId))}/emergency_contacts`);
  }

  // === Recruitment (v3) — vacancies ===

  listVacancies(input: {
    page?: number;
    status?: string[];
    tagIds?: Array<string | number>;
  } = {}): Promise<PeopleForceListResponse<PeopleForceVacancy>> {
    return this.requestAt(this.recruitmentBaseUrl, 'GET', '/recruitment/vacancies', undefined, {
      page: input.page,
      'status[]': input.status,
      'tag_ids[]': input.tagIds,
    });
  }

  getVacancy(id: string | number): Promise<{ data: PeopleForceVacancy }> {
    return this.requestAt(this.recruitmentBaseUrl, 'GET', `/recruitment/vacancies/${encodeURIComponent(String(id))}`);
  }

  listRecruitmentPipelines(input: { page?: number } = {}): Promise<PeopleForceListResponse<PeopleForcePipeline>> {
    return this.requestAt(this.recruitmentBaseUrl, 'GET', '/recruitment/pipelines', undefined, { page: input.page });
  }

  // === Recruitment (v3) — candidates ===

  listCandidates(input: {
    page?: number;
    pipelineStageId?: string | number;
    skills?: string[];
    vacancyIds?: Array<string | number>;
    email?: string;
    createdAtGte?: string;
    createdAtLte?: string;
    updatedAtGte?: string;
    updatedAtLte?: string;
  } = {}): Promise<PeopleForceListResponse<PeopleForceCandidate>> {
    return this.requestAt(this.recruitmentBaseUrl, 'GET', '/recruitment/candidates', undefined, {
      page: input.page,
      pipeline_stage_id: input.pipelineStageId,
      'skills[]': input.skills,
      'vacancy_ids[]': input.vacancyIds,
      email: input.email,
      'created_at[gte]': input.createdAtGte,
      'created_at[lte]': input.createdAtLte,
      'updated_at[gte]': input.updatedAtGte,
      'updated_at[lte]': input.updatedAtLte,
    });
  }

  getCandidate(id: string | number): Promise<{ data: PeopleForceCandidate }> {
    return this.requestAt(this.recruitmentBaseUrl, 'GET', `/recruitment/candidates/${encodeURIComponent(String(id))}`);
  }

  listCandidateNotes(candidateId: string | number): Promise<PeopleForceListResponse<PeopleForceCandidateNote>> {
    return this.requestAt(this.recruitmentBaseUrl, 'GET', `/recruitment/candidates/${encodeURIComponent(String(candidateId))}/notes`);
  }

  listCandidateExperiences(candidateId: string | number): Promise<PeopleForceListResponse<PeopleForceCandidateExperience>> {
    return this.requestAt(this.recruitmentBaseUrl, 'GET', `/recruitment/candidates/${encodeURIComponent(String(candidateId))}/experiences`);
  }

  listCandidateEducations(candidateId: string | number): Promise<PeopleForceListResponse<PeopleForceCandidateEducation>> {
    return this.requestAt(this.recruitmentBaseUrl, 'GET', `/recruitment/candidates/${encodeURIComponent(String(candidateId))}/educations`);
  }

  listCandidateMovements(input: { page?: number } = {}): Promise<PeopleForceListResponse<PeopleForceMovement>> {
    return this.requestAt(this.recruitmentBaseUrl, 'GET', '/recruitment/movements', undefined, { page: input.page });
  }

  // === Recruitment (v3) — applications ===

  listVacancyApplications(input: {
    vacancyId: string | number;
    page?: number;
  }): Promise<PeopleForceListResponse<PeopleForceApplication>> {
    return this.requestAt(
      this.recruitmentBaseUrl,
      'GET',
      `/recruitment/vacancies/${encodeURIComponent(String(input.vacancyId))}/applications`,
      undefined,
      { page: input.page },
    );
  }

  getVacancyApplication(input: {
    vacancyId: string | number;
    applicationId: string | number;
  }): Promise<{ data: PeopleForceApplication }> {
    return this.requestAt(
      this.recruitmentBaseUrl,
      'GET',
      `/recruitment/vacancies/${encodeURIComponent(String(input.vacancyId))}/applications/${encodeURIComponent(String(input.applicationId))}`,
    );
  }

  moveVacancyApplication(input: {
    vacancyId: string | number;
    applicationId: string | number;
    pipelineStageId: string | number;
    performAutomations?: boolean;
  }): Promise<{ data?: PeopleForceApplication }> {
    return this.requestAt(
      this.recruitmentBaseUrl,
      'PUT',
      `/recruitment/vacancies/${encodeURIComponent(String(input.vacancyId))}/applications/${encodeURIComponent(String(input.applicationId))}/move`,
      {
        pipeline_stage_id: input.pipelineStageId,
        perform_automations: input.performAutomations,
      },
    );
  }

  disqualifyVacancyApplication(input: {
    vacancyId: string | number;
    applicationId: string | number;
    disqualifyReasonId: string | number;
    comment?: string;
  }): Promise<{ data?: PeopleForceApplication }> {
    return this.requestAt(
      this.recruitmentBaseUrl,
      'POST',
      `/recruitment/vacancies/${encodeURIComponent(String(input.vacancyId))}/applications/${encodeURIComponent(String(input.applicationId))}/disqualify`,
      {
        disqualify_reason_id: input.disqualifyReasonId,
        comment: input.comment,
      },
    );
  }

  // === Recruitment (v3) — support / lookups ===

  listDisqualifyReasons(input: { page?: number } = {}): Promise<PeopleForceListResponse<PeopleForceNamed>> {
    return this.requestAt(this.recruitmentBaseUrl, 'GET', '/recruitment/disqualify_reasons', undefined, { page: input.page });
  }

  listRecruitmentSources(input: { page?: number } = {}): Promise<PeopleForceListResponse<PeopleForceNamed>> {
    return this.requestAt(this.recruitmentBaseUrl, 'GET', '/recruitment/sources', undefined, { page: input.page });
  }

  addCandidateNote(input: {
    candidateId: string | number;
    body: string;
  }): Promise<{ data?: PeopleForceCandidateNote }> {
    return this.requestAt(
      this.recruitmentBaseUrl,
      'POST',
      `/recruitment/candidates/${encodeURIComponent(String(input.candidateId))}/notes`,
      { comment: input.body },
    );
  }

  // === Performance & Learning (v3) ===

  listObjectives(input: { page?: number } = {}): Promise<PeopleForceListResponse<PeopleForceObjective>> {
    return this.requestAt(this.apiV3BaseUrl, 'GET', '/performance/objectives', undefined, { page: input.page });
  }

  listKeyPerformanceIndicators(input: { page?: number } = {}): Promise<PeopleForceListResponse<PeopleForceKpi>> {
    return this.requestAt(this.apiV3BaseUrl, 'GET', '/performance/key_performance_indicators', undefined, { page: input.page });
  }

  listKnowledgeBaseCategories(input: { page?: number } = {}): Promise<PeopleForceListResponse<PeopleForceKnowledgeCategory>> {
    return this.requestAt(this.apiV3BaseUrl, 'GET', '/knowledge_base/categories', undefined, { page: input.page });
  }

  listKnowledgeBaseArticles(input: {
    categoryId: string | number;
    page?: number;
  }): Promise<PeopleForceListResponse<PeopleForceKnowledgeArticle>> {
    return this.requestAt(
      this.apiV3BaseUrl,
      'GET',
      `/knowledge_base/categories/${encodeURIComponent(String(input.categoryId))}/articles`,
      undefined,
      { page: input.page },
    );
  }

  getKnowledgeBaseArticle(id: string | number): Promise<{ data: PeopleForceKnowledgeArticle }> {
    return this.requestAt(this.apiV3BaseUrl, 'GET', `/knowledge_base/articles/${encodeURIComponent(String(id))}`);
  }

  // === Employee custom tables (v3) ===

  listEmployeeTables(input: { page?: number } = {}): Promise<PeopleForceListResponse<PeopleForceEmployeeTableListItem>> {
    return this.requestAt(this.apiV3BaseUrl, 'GET', '/employee_tables', undefined, { page: input.page });
  }

  /** Row-level data of one custom table for a specific employee. Not paginated (returns the table with all rows). */
  async getEmployeeTable(employeeId: string | number, internalName: string): Promise<PeopleForceEmployeeTableData> {
    const body = await this.requestAt<{ data?: PeopleForceEmployeeTableData } & PeopleForceEmployeeTableData>(
      this.apiV3BaseUrl,
      'GET',
      `/employees/${encodeURIComponent(String(employeeId))}/tables/${encodeURIComponent(internalName)}`,
    );
    // PeopleForce wraps single-resource GETs in `{ data: {...} }` (as getEmployee/
    // getCandidate do); the table docs omit it but live responses include it.
    // Reading `.rows` off the wrapper yielded an empty set for everyone — unwrap.
    return body && typeof body === 'object' && 'data' in body && body.data ? body.data : body;
  }

  // === Careers API — published job descriptions ===

  getPublishedVacancy(id: string | number): Promise<{ data?: PeopleForceVacancy } | PeopleForceVacancy> {
    return this.requestAt(this.careersBaseUrl, 'GET', `/vacancies/${encodeURIComponent(String(id))}`);
  }

  /**
   * Assemble a candidate dossier for AI assessment: profile + notes +
   * experiences + educations, plus the matching application/stage when a
   * vacancyId is supplied. Best-effort — a failing sub-fetch is recorded in
   * `errors` rather than sinking the whole call, so a partial dossier still
   * reaches the assessor.
   */
  async getCandidateDossier(input: {
    candidateId: string | number;
    vacancyId?: string | number;
  }): Promise<PeopleForceCandidateDossier> {
    const errors: string[] = [];
    const [candidateRes, notesRes, experiencesRes, educationsRes] = await Promise.allSettled([
      this.getCandidate(input.candidateId),
      this.listCandidateNotes(input.candidateId),
      this.listCandidateExperiences(input.candidateId),
      this.listCandidateEducations(input.candidateId),
    ]);

    const candidate =
      candidateRes.status === 'fulfilled' ? candidateRes.value?.data : (errors.push('profile'), undefined);
    const notes = notesRes.status === 'fulfilled' ? notesRes.value?.data ?? [] : (errors.push('notes'), []);
    const experiences =
      experiencesRes.status === 'fulfilled' ? experiencesRes.value?.data ?? [] : (errors.push('experiences'), []);
    const educations =
      educationsRes.status === 'fulfilled' ? educationsRes.value?.data ?? [] : (errors.push('educations'), []);

    let application: PeopleForceApplication | undefined;
    if (input.vacancyId !== undefined) {
      try {
        const apps = await this.listVacancyApplications({ vacancyId: input.vacancyId });
        const wanted = String(input.candidateId);
        application = (apps.data ?? []).find((a) => String(applicationCandidateId(a) ?? '') === wanted);
        if (!application) errors.push('application (no match on vacancy page 1)');
      } catch {
        errors.push('application');
      }
    }

    return { candidate, notes, experiences, educations, application, errors };
  }
}

// ==== Formatting helpers ====

export function fullName(
  person: { full_name?: string; first_name?: string; last_name?: string } | undefined | null,
): string {
  if (!person) return 'Unknown';
  if (person.full_name) return person.full_name;
  const parts = [person.first_name, person.last_name].filter(Boolean);
  return parts.length > 0 ? parts.join(' ') : 'Unknown';
}

export function refName(ref: PeopleForceRef | string | undefined): string | undefined {
  if (!ref) return undefined;
  if (typeof ref === 'string') return ref;
  return ref.name;
}

function renderPaginationLine(pagination?: PeopleForcePagination): string | null {
  if (!pagination) return null;
  const page = pagination.page ?? 1;
  const pages = pagination.pages ?? 1;
  const count = pagination.count;
  const items = pagination.items;
  const suffix = count !== undefined ? ` (${count} total, ${items ?? '?'} per page)` : '';
  return `Page ${page} of ${pages}${suffix}`;
}

/**
 * Compose an empty-list message that still surfaces pagination context when
 * present. Useful signal to the LLM that it paged past the last page rather
 * than the workspace actually being empty.
 */
function renderEmptyList(title: string, noun: string, pagination?: PeopleForcePagination): string {
  const pag = renderPaginationLine(pagination);
  if (!pag) return `No ${noun} found.`;
  return [`# ${title}`, '', pag, '', `No ${noun} on this page.`].join('\n');
}

/**
 * Derives the probation lifecycle state for one employee.
 *
 * Reported, not invented, wherever possible: `probation_ends_on` is a
 * first-class PeopleForce field that HR sets per person and can extend (live
 * data shows spans from 3 to 17 months), so it is never inferred from
 * hired_on + 90 days.
 *
 * The two judgement calls, both deliberately conservative:
 *   - An inactive employee reports 'inactive', never passed/failed. The API
 *     exposes no termination date, so whether they left during probation or
 *     years later is unknowable here (see PROBATION_STATUS_VALUES).
 *   - A missing date reports 'unknown', never 'probation_passed'. A null is
 *     ambiguous — no probation configured, cleared after passing, or simply
 *     never filled in — and guessing would misreport contractors as having
 *     cleared a probation they never had.
 *
 * @param today ISO date (YYYY-MM-DD). Injected so callers/tests are not at the
 *   mercy of the host clock; string comparison is exact for this format and
 *   sidesteps timezone drift entirely.
 */
export function probationStatus(
  employee: PeopleForceEmployee,
  today: string = new Date().toISOString().slice(0, 10),
): ProbationStatus {
  if (employee.active === false) return 'inactive';
  const ends = employee.probation_ends_on;
  if (!ends) return 'unknown';
  return ends >= today ? 'on_probation' : 'probation_passed';
}

const PROBATION_LABELS: Record<ProbationStatus, string> = {
  on_probation: 'on probation',
  probation_passed: 'probation passed',
  inactive: 'inactive (probation outcome not recorded by PeopleForce)',
  unknown: 'not set',
  probation_failed: 'probation failed',
};

/** Renders the probation lines shared by the single and list employee views. */
function probationLines(employee: PeopleForceEmployee, today?: string): string[] {
  const lines: string[] = [];
  if (employee.probation_ends_on) lines.push(`Probation ends: ${employee.probation_ends_on}`);
  const status = probationStatus(employee, today);
  // 'unknown' with no date carries no information — stay quiet rather than
  // printing "Probation: not set" against every contractor in the directory.
  if (status !== 'unknown') lines.push(`Probation: ${PROBATION_LABELS[status]} (derived)`);
  return lines;
}

export function formatEmployeeList(
  employees: PeopleForceEmployee[],
  pagination?: PeopleForcePagination,
): string {
  if (employees.length === 0) return renderEmptyList('Employees', 'employees', pagination);
  const parts = ['# Employees', ''];
  const pag = renderPaginationLine(pagination);
  if (pag) { parts.push(pag); parts.push(''); }
  employees.forEach((e, i) => {
    parts.push(`## ${i + 1}. ${fullName(e)}`);
    parts.push(`ID: ${e.id ?? ''}`);
    if (e.email) parts.push(`Email: ${e.email}`);
    const position = refName(e.position);
    if (position) parts.push(`Position: ${position}`);
    const dept = refName(e.department);
    if (dept) parts.push(`Department: ${dept}`);
    if (typeof e.active === 'boolean') parts.push(`Status: ${e.active ? 'active' : 'inactive'}`);
    // Probation is scannable across the cohort here, not just on getEmployee —
    // status=probation returns that cohort directly, and this is what makes
    // the result readable without a per-employee round-trip.
    for (const line of probationLines(e)) parts.push(line);
    // Surface tenant custom fields (Dev Sprint, Development, …) when the list
    // payload carries them, so they're scannable across the cohort without a
    // per-employee getEmployee round-trip.
    for (const line of formatCustomFields(e.custom_fields ?? e.custom_field_values)) parts.push(line);
    parts.push('');
  });
  return parts.join('\n').trimEnd();
}

/**
 * Strip HTML tags and decode the entities PeopleForce rich-text fields emit, so
 * a custom-field value is plain text ready for ingestion. Raw values seen live
 * include `<strong>…</strong>`, `&nbsp;`, and pasted-markup attributes like
 * `id="isPasted"`. No-op when the string carries no markup.
 */
function stripHtml(s: string): string {
  if (!s.includes('<') && !s.includes('&')) return s;
  return s
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Normalize a custom-field string value: strip HTML/entities, trim, and return
 * undefined when nothing meaningful remains. Shared by the scalar and the
 * reference-object (name/label) paths so whitespace-only and HTML-containing
 * values are handled identically. (stripHtml only trims in its markup branch;
 * the extra .trim() here also collapses plain whitespace-only strings to blank.)
 */
function cleanFieldString(s: string): string | undefined {
  return stripHtml(s).trim() || undefined;
}

/**
 * Render a single custom-field value. Handles scalars, booleans, `{id,name}`
 * reference objects (dropdown/reference fields), and arrays of any of those
 * (multi-select), stripping any embedded HTML. Empty/blank values (including
 * markup that strips to nothing) return undefined so the caller can drop the
 * line entirely rather than print "Field: ".
 */
function customFieldValueText(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (Array.isArray(value)) {
    const parts = value.map((v) => customFieldValueText(v)).filter((s): s is string => Boolean(s));
    return parts.length ? parts.join(', ') : undefined;
  }
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (typeof value === 'object') {
    const rec = value as { name?: string; label?: string; value?: unknown };
    if (rec.name) {
      const name = cleanFieldString(String(rec.name));
      if (name) return name;
    }
    if (rec.label) {
      const label = cleanFieldString(String(rec.label));
      if (label) return label;
    }
    if (rec.value !== undefined) return customFieldValueText(rec.value);
    return JSON.stringify(value);
  }
  return cleanFieldString(String(value));
}

/**
 * Normalize PeopleForce custom fields into `{ name, value }` entries. The API can
 * return them as an array of `{name/label, value/values}` records OR as a plain
 * `{ "Field Name": value }` map depending on tenant/endpoint — both are handled.
 * Values are HTML-stripped/trimmed and entries with an empty value are dropped.
 * Shared by {@link formatCustomFields} (display) and the snapshot collector
 * (structured rows), so both apply identical normalization. Exported for tests.
 */
export function customFieldEntries(
  raw: PeopleForceCustomField[] | Record<string, unknown> | undefined | null,
): Array<{ name: string; value: string }> {
  if (!raw) return [];
  const entries: Array<{ label: string; value: unknown }> = [];
  if (Array.isArray(raw)) {
    for (const f of raw) {
      const label = f?.name ?? f?.label;
      if (!label) continue;
      entries.push({ label, value: f?.value ?? f?.values });
    }
  } else if (typeof raw === 'object') {
    for (const [label, value] of Object.entries(raw)) entries.push({ label, value });
  }
  const out: Array<{ name: string; value: string }> = [];
  for (const { label, value } of entries) {
    const text = customFieldValueText(value);
    if (text !== undefined) out.push({ name: label, value: text });
  }
  return out;
}

/**
 * Render custom fields as `Label: value` display lines. Fields with an empty
 * value are dropped. Exported for unit tests.
 */
export function formatCustomFields(
  raw: PeopleForceCustomField[] | Record<string, unknown> | undefined | null,
): string[] {
  return customFieldEntries(raw).map((e) => `${e.name}: ${e.value}`);
}

export function formatEmployee(employee: PeopleForceEmployee): string {
  const parts = [`# ${fullName(employee)}`];
  if (employee.id !== undefined) parts.push(`ID: ${employee.id}`);
  if (employee.employee_number) parts.push(`Employee #: ${employee.employee_number}`);
  if (typeof employee.active === 'boolean') parts.push(`Status: ${employee.active ? 'active' : 'inactive'}`);
  if (employee.email) parts.push(`Email: ${employee.email}`);
  if (employee.personal_email) parts.push(`Personal email: ${employee.personal_email}`);
  if (employee.mobile_number) parts.push(`Mobile: ${employee.mobile_number}`);
  if (employee.work_phone_number) parts.push(`Work phone: ${employee.work_phone_number}`);
  const position = refName(employee.position);
  if (position) parts.push(`Position: ${position}`);
  const jobLevel = refName(employee.job_level);
  if (jobLevel) parts.push(`Job level: ${jobLevel}`);
  const dept = refName(employee.department);
  if (dept) parts.push(`Department: ${dept}`);
  const division = refName(employee.division);
  if (division) parts.push(`Division: ${division}`);
  const employment = refName(employee.employment_type);
  if (employment) parts.push(`Employment type: ${employment}`);
  const location = refName(employee.location);
  if (location) parts.push(`Location: ${location}`);
  const reportingTo = refName(employee.reporting_to);
  if (reportingTo) parts.push(`Reports to: ${reportingTo}`);
  if (employee.hired_on) parts.push(`Hired: ${employee.hired_on}`);
  for (const line of probationLines(employee)) parts.push(line);
  if (employee.date_of_birth) parts.push(`Date of birth: ${employee.date_of_birth}`);
  // Tenant-defined People-directory custom fields (Dev Sprint, Development, …).
  const customFields = formatCustomFields(employee.custom_fields ?? employee.custom_field_values);
  if (customFields.length) {
    parts.push('');
    parts.push('## Custom Fields');
    parts.push(...customFields);
  }
  return parts.join('\n');
}

export function formatDepartmentList(
  departments: PeopleForceDepartment[],
  pagination?: PeopleForcePagination,
): string {
  if (departments.length === 0) return renderEmptyList('Departments', 'departments', pagination);
  const parts = ['# Departments', ''];
  const pag = renderPaginationLine(pagination);
  if (pag) { parts.push(pag); parts.push(''); }
  departments.forEach((d, i) => {
    parts.push(`## ${i + 1}. ${d.name ?? 'Untitled'}`);
    parts.push(`ID: ${d.id ?? ''}`);
    if (d.description) parts.push(`Description: ${d.description}`);
    if (typeof d.employees_count === 'number') parts.push(`Employees: ${d.employees_count}`);
    parts.push('');
  });
  return parts.join('\n').trimEnd();
}

export function formatLeaveRequestList(
  requests: PeopleForceLeaveRequest[],
  pagination?: PeopleForcePagination,
): string {
  if (requests.length === 0) return renderEmptyList('Leave Requests', 'leave requests', pagination);
  const parts = ['# Leave Requests', ''];
  const pag = renderPaginationLine(pagination);
  if (pag) { parts.push(pag); parts.push(''); }
  requests.forEach((r, i) => {
    const leaveType = r.leave_type ?? 'Leave';
    parts.push(`## ${i + 1}. ${fullName(r.employee ?? undefined)} — ${leaveType}`);
    parts.push(`ID: ${r.id ?? ''}`);
    if (r.employee_id) parts.push(`Employee ID: ${r.employee_id}`);
    if (r.starts_on) parts.push(`Starts: ${r.starts_on}`);
    if (r.ends_on) parts.push(`Ends: ${r.ends_on}`);
    if (r.state) parts.push(`State: ${r.state}`);
    if (r.amount) parts.push(`Amount: ${r.amount}${r.tracking_time_in ? ` (${r.tracking_time_in})` : ''}`);
    if (r.comment && r.comment !== '-') parts.push(`Comment: ${r.comment}`);
    parts.push('');
  });
  return parts.join('\n').trimEnd();
}

/**
 * Generic formatter for `{ id, name }` reference lookups (leave_types,
 * positions, divisions, employment_types, job_levels, skills, competencies).
 * Optional `extras` picks additional per-item lines out of arbitrary keys
 * without forcing each caller to write a dedicated formatter.
 */
export function formatNamedList(
  title: string,
  items: PeopleForceNamed[],
  pagination?: PeopleForcePagination,
  extras?: (item: PeopleForceNamed) => string[],
): string {
  const noun = title.toLowerCase();
  if (items.length === 0) return renderEmptyList(title, noun, pagination);
  const parts = [`# ${title}`, ''];
  const pag = renderPaginationLine(pagination);
  if (pag) { parts.push(pag); parts.push(''); }
  items.forEach((item, i) => {
    parts.push(`## ${i + 1}. ${item.name ?? 'Untitled'}`);
    parts.push(`ID: ${item.id ?? ''}`);
    if (extras) for (const line of extras(item)) parts.push(line);
    parts.push('');
  });
  return parts.join('\n').trimEnd();
}

export function formatLeaveTypeList(
  types: PeopleForceLeaveType[],
  pagination?: PeopleForcePagination,
): string {
  return formatNamedList('Leave Types', types, pagination, (t) => {
    const lt = t as PeopleForceLeaveType;
    return lt.unit ? [`Unit: ${lt.unit}`] : [];
  });
}

export function formatLocationList(
  locations: PeopleForceLocation[],
  pagination?: PeopleForcePagination,
): string {
  return formatNamedList('Locations', locations, pagination, (item) => {
    const loc = item as PeopleForceLocation;
    const lines: string[] = [];
    if (loc.country_code) lines.push(`Country: ${loc.country_code}`);
    if (loc.time_zone) lines.push(`Time zone: ${loc.time_zone}`);
    if (loc.address) lines.push(`Address: ${loc.address}`);
    return lines;
  });
}

function salaryGroupKey(s: PeopleForceSalary): string {
  const c = s.compensation_component;
  if (!c) return 'none';
  if (c.id !== undefined && c.id !== null) return `id:${c.id}`;
  return c.name ? `name:${c.name}` : 'none';
}

/**
 * Sorts salary records newest first (effective_on desc, a missing date last,
 * ties broken by id desc) and flags the one in force today for each
 * compensation component. A component is its own group, so a bonus never
 * displaces a base salary; a record with no component is a group of its own
 * (it is not merged with an explicit component). Future-dated records are
 * never current. Returns new objects; the input is not mutated.
 *
 * @param today ISO date (YYYY-MM-DD). Injected so callers/tests are not at the
 *   mercy of the host clock. The default is the UTC date, so a raise effective
 *   today in a UTC+N tenant reads as scheduled for up to N hours.
 */
export function markCurrentSalaries(
  salaries: PeopleForceSalary[],
  today: string = new Date().toISOString().slice(0, 10),
): Array<PeopleForceSalary & { current: boolean }> {
  const sorted = [...salaries].sort((x, y) => {
    const dx = x.effective_on ?? '';
    const dy = y.effective_on ?? '';
    if (dx !== dy) {
      if (!dx) return 1;
      if (!dy) return -1;
      return dx < dy ? 1 : -1;
    }
    return (y.id ?? 0) - (x.id ?? 0);
  });
  const seen = new Set<string>();
  return sorted.map((s) => {
    const key = salaryGroupKey(s);
    const current = !seen.has(key) && !!s.effective_on && s.effective_on <= today;
    if (current) seen.add(key);
    return { ...s, current };
  });
}

function salaryGroupLabel(s: PeopleForceSalary): string {
  const c = s.compensation_component;
  if (!c) return 'no component';
  if (c.name) return c.name;
  return c.id !== undefined && c.id !== null ? `component ${c.id}` : 'no component';
}

function salaryAmount(s: PeopleForceSalary): string {
  return `${s.amount ?? '?'} ${s.currency_code ?? ''}${s.per ? ` per ${s.per}` : ''}`.replace(/ +/g, ' ').trim();
}

export function formatSalaries(
  salaries: PeopleForceSalary[],
  today: string = new Date().toISOString().slice(0, 10),
): string {
  if (salaries.length === 0) return 'No salary records found for this employee.';
  const marked = markCurrentSalaries(salaries, today);
  const groups = new Map<string, Array<PeopleForceSalary & { current: boolean }>>();
  for (const s of marked) {
    const key = salaryGroupKey(s);
    const group = groups.get(key);
    if (group) group.push(s);
    else groups.set(key, [s]);
  }
  // Only dated records say anything about when a rate applied, so neither the
  // previous rate nor the next scheduled one is ever an undated record. The
  // previous rate is the newest one dated strictly before the current one: a
  // record sharing the current date lost the id tie-break, it never applied.
  const lines: Array<{ group: Array<PeopleForceSalary & { current: boolean }>; render: (label: string) => string }> = [];
  for (const group of groups.values()) {
    const idx = group.findIndex((s) => s.current);
    if (idx >= 0) {
      const cur = group[idx];
      const prev = group.slice(idx + 1).find((s) => s.effective_on && s.effective_on < cur.effective_on!);
      const before = prev ? ` (previously ${salaryAmount(prev)}, from ${prev.effective_on})` : '';
      lines.push({ group, render: (label) => `Current${label}: ${salaryAmount(cur)}, effective ${cur.effective_on}${before}` });
    } else {
      // Every dated record here is future-dated. The next rate is the earliest
      // date's highest id: the one markCurrentSalaries will mark current then.
      const dated = group.filter((s) => s.effective_on);
      const firstDate = dated[dated.length - 1]?.effective_on;
      const next = dated.find((s) => s.effective_on === firstDate);
      if (next) lines.push({ group, render: (label) => `No current rate${label}: next ${salaryAmount(next)} from ${next.effective_on}` });
    }
  }
  // Label lines only when there is more than one of them, and add the
  // component id when two components share a name, so every line is distinct.
  const names = lines.map((l) => salaryGroupLabel(l.group[0]));
  const summary = lines.map((l, i) => {
    if (lines.length < 2) return l.render('');
    const id = l.group[0].compensation_component?.id;
    const clash = names.filter((n) => n === names[i]).length > 1 && id !== undefined && id !== null;
    return l.render(` (${names[i]}${clash ? `, id ${id}` : ''})`);
  });
  const parts = ['# Salary History (newest first)', ''];
  if (summary.length) parts.push(...summary, '');
  marked.forEach((s, i) => {
    const status = s.current ? ' (current)' : s.effective_on && s.effective_on > today ? ' (scheduled)' : '';
    const per = s.per ? ` per ${s.per}` : '';
    parts.push(`## ${i + 1}. ${s.amount ?? '?'} ${s.currency_code ?? ''}${per}`.trimEnd() + status);
    if (s.effective_on) parts.push(`Effective on: ${s.effective_on}`);
    if (s.compensation_component?.name) parts.push(`Component: ${s.compensation_component.name}${s.compensation_component.frequency ? ` (${s.compensation_component.frequency})` : ''}`);
    if (s.pay_schedule?.name) parts.push(`Pay schedule: ${s.pay_schedule.name}`);
    if (s.overtime) parts.push('Overtime: yes');
    if (s.comment) parts.push(`Comment: ${s.comment}`);
    parts.push('');
  });
  return parts.join('\n').trimEnd();
}

/** First and last day a holiday covers. */
export function holidaySpan(h: PeopleForceHoliday): { start?: string; end?: string } {
  const start = h.starts_on ?? h.occurs_on;
  return { start, end: h.ends_on ?? start };
}

function holidayLine(h: PeopleForceHoliday): string {
  const { start, end } = holidaySpan(h);
  const when = start && end && start !== end ? `${start} → ${end}` : (start ?? '?');
  const notes: string[] = [];
  if (h.working) notes.push('working day — not a day off');
  if (h.observed_on && h.observed_on !== start) notes.push(`observed ${h.observed_on}`);
  if (h.compensated_on) notes.push(`day off moved to ${h.compensated_on}`);
  return `${when} — ${h.name ?? 'Holiday'}${notes.length ? ` (${notes.join('; ')})` : ''}`;
}

export function formatHolidayList(holidays: PeopleForceHoliday[], pagination?: PeopleForcePagination): string {
  if (holidays.length === 0) return renderEmptyList('Holidays', 'holidays', pagination);
  const parts = ['# Holidays', ''];
  const pag = renderPaginationLine(pagination);
  if (pag) parts.push(pag, '');
  for (const h of holidays) parts.push(`- ${holidayLine(h)}${h.holiday_policy_id !== undefined ? ` [policy ${h.holiday_policy_id}]` : ''}`);
  return parts.join('\n');
}

export function formatHolidayPolicyList(policies: PeopleForceHolidayPolicy[], pagination?: PeopleForcePagination): string {
  return formatNamedList('Holiday Policies', policies, pagination, (p) => {
    const cc = (p as PeopleForceHolidayPolicy).country_code;
    return cc ? [`Country: ${cc}`] : [];
  });
}

/** Pages read per source by collectEmployeeAbsences before it stops and says so. */
export const ABSENCE_PAGE_LIMIT = 10;

export type EmployeeAbsences = {
  employeeId: string;
  from: string;
  to: string;
  leave: PeopleForceLeaveRequest[];
  holidays: PeopleForceHoliday[];
  /** Sources whose pages ran past ABSENCE_PAGE_LIMIT: the answer may be missing entries. */
  truncated: string[];
};

const overlaps = (start: string | undefined, end: string | undefined, from: string, to: string) =>
  Boolean(start) && (start as string) <= to && (end ?? start as string) >= from;

/**
 * Everything that keeps an employee off work between two dates: their leave
 * requests (approved, plus pending if asked) and the public holidays of their
 * holiday policy. Both are paged in full (up to ABSENCE_PAGE_LIMIT pages each)
 * and filtered for overlap here, because v3 documents no date semantics for
 * its leave filters. Working-day holiday exceptions are kept and labelled.
 */
export async function collectEmployeeAbsences(
  client: PeopleForceClient,
  input: { employeeId: string | number; from: string; to: string; includePending?: boolean },
): Promise<EmployeeAbsences> {
  const truncated: string[] = [];
  const states = input.includePending ? ['approved', 'pending'] : ['approved'];
  const leave: PeopleForceLeaveRequest[] = [];
  // v2 ignored employee_id on this endpoint; if v3 did too, every colleague's
  // leave would come back. Rows for anyone else are dropped, not trusted.
  const mine = (l: PeopleForceLeaveRequest) => {
    const id = l.employee_id ?? (l.employee as { id?: unknown } | null | undefined)?.id;
    return id === undefined || String(id) === String(input.employeeId);
  };
  for (let page = 1; ; page++) {
    const r = await client.listEmployeeLeaveRequestsV3(input.employeeId, { page, states });
    leave.push(...(r.data ?? []).filter((l) => mine(l) && overlaps(l.starts_on, l.ends_on, input.from, input.to)));
    const pages = r.metadata?.pagination?.pages ?? 1;
    if (!(r.data?.length) || page >= pages) break;
    if (page >= ABSENCE_PAGE_LIMIT) { truncated.push(`leave requests (stopped after ${page} of ${pages} pages)`); break; }
  }
  const holidays: PeopleForceHoliday[] = [];
  for (let page = 1; ; page++) {
    const r = await client.listEmployeeHolidays(input.employeeId, { page });
    holidays.push(...(r.data ?? []).filter((h) => {
      const { start, end } = holidaySpan(h);
      // The day off may be the observed or compensating day, not the holiday itself.
      return overlaps(start, end, input.from, input.to)
        || [h.observed_on, h.compensated_on].some((d) => d ? overlaps(d, d, input.from, input.to) : false);
    }));
    const pages = r.metadata?.pagination?.pages ?? 1;
    if (!(r.data?.length) || page >= pages) break;
    if (page >= ABSENCE_PAGE_LIMIT) { truncated.push(`holidays (stopped after ${page} of ${pages} pages)`); break; }
  }
  return { employeeId: String(input.employeeId), from: input.from, to: input.to, leave, holidays, truncated };
}

export function formatEmployeeAbsences(a: EmployeeAbsences): string {
  const rows: Array<{ start: string; line: string }> = [];
  for (const l of a.leave) {
    const span = l.starts_on === l.ends_on || !l.ends_on ? l.starts_on : `${l.starts_on} → ${l.ends_on}`;
    const amount = l.amount ? `, ${l.amount}${l.tracking_time_in ? ` ${l.tracking_time_in}` : ''}` : '';
    rows.push({ start: l.starts_on ?? '', line: `${span} — ${l.leave_type ?? 'Leave'} (${l.state ?? 'unknown state'}${amount}) [leave request ${l.id ?? '?'}]` });
  }
  const workingDays: string[] = [];
  for (const h of a.holidays) {
    if (h.working) workingDays.push(holidayLine(h));
    else rows.push({ start: holidaySpan(h).start ?? '', line: `${holidayLine(h)} [public holiday]` });
  }
  rows.sort((x, y) => x.start.localeCompare(y.start));
  const parts = [`# Absences for employee ${a.employeeId}, ${a.from} → ${a.to}`, ''];
  if (rows.length === 0) parts.push('No leave or public holidays in this period.');
  else for (const r of rows) parts.push(`- ${r.line}`);
  if (workingDays.length) parts.push('', 'Working-day exceptions (days that are worked, not off):', ...workingDays.map((l) => `- ${l}`));
  if (a.truncated.length) parts.push('', `⚠ Partial: ${a.truncated.join('; ')}. Entries beyond that are not shown.`);
  return parts.join('\n');
}

export function formatLeaveBalances(balances: PeopleForceLeaveBalance[]): string {
  if (balances.length === 0) return 'No leave balances found.';
  const parts = ['# Leave Balances', ''];
  balances.forEach((b, i) => {
    const name = b.leave_type?.name ?? b.leave_type_policy?.name ?? 'Balance';
    const unit = b.leave_type?.unit ? ` ${b.leave_type.unit}` : '';
    parts.push(`## ${i + 1}. ${name}`);
    // Don't collapse an omitted balance to 0 — "unknown" and "zero days left"
    // are very different signals for an HR consumer.
    parts.push(`Balance: ${b.balance !== undefined ? `${b.balance}${unit}` : 'unknown'}`);
    if (b.effective_on) parts.push(`Effective on: ${b.effective_on}`);
    if (b.leave_type?.id !== undefined) parts.push(`Leave type ID: ${b.leave_type.id}`);
    parts.push('');
  });
  return parts.join('\n').trimEnd();
}

export function formatEmployeeSkills(skills: PeopleForceEmployeeSkill[]): string {
  if (skills.length === 0) return 'No skills recorded for this employee.';
  const parts = ['# Employee Skills', ''];
  skills.forEach((s, i) => {
    const name = s.skill?.name ?? 'Unknown skill';
    parts.push(`## ${i + 1}. ${name}`);
    if (s.level) parts.push(`Level: ${s.level}`);
    if (s.skill?.id !== undefined) parts.push(`Skill ID: ${s.skill.id}`);
    parts.push('');
  });
  return parts.join('\n').trimEnd();
}

export function formatTaskList(
  tasks: PeopleForceTask[],
  pagination?: PeopleForcePagination,
): string {
  if (tasks.length === 0) return renderEmptyList('Tasks', 'tasks', pagination);
  const parts = ['# Tasks', ''];
  const pag = renderPaginationLine(pagination);
  if (pag) { parts.push(pag); parts.push(''); }
  tasks.forEach((t, i) => {
    const assignee = t.assigned_to?.full_name ?? 'Unassigned';
    parts.push(`## ${i + 1}. ${t.title ?? 'Untitled'} — ${assignee}`);
    parts.push(`ID: ${t.id ?? ''}`);
    if (t.type) parts.push(`Type: ${t.type}`);
    if (t.starts_on) parts.push(`Starts: ${t.starts_on}`);
    if (t.ends_on) parts.push(`Ends: ${t.ends_on}`);
    // Only report yes/no when we actually have a boolean; otherwise say so
    // explicitly rather than false-reporting missing state as "no".
    const completedText = typeof t.completed === 'boolean' ? (t.completed ? 'yes' : 'no') : 'unknown';
    parts.push(`Completed: ${completedText}${t.completed_at ? ` (${t.completed_at})` : ''}`);
    if (t.associated_to?.full_name) parts.push(`Associated with: ${t.associated_to.full_name} (${t.associated_to.type ?? 'entity'})`);
    if (t.description_plain) parts.push(`Description: ${t.description_plain}`);
    parts.push('');
  });
  return parts.join('\n').trimEnd();
}

/**
 * Fallback formatter for endpoints whose payload shape is undocumented and
 * that we couldn't verify against the reference workspace (returned 0 items).
 * Dumps each record as fenced JSON so no field is silently dropped.
 */
export function formatUnknownItemList(title: string, items: Record<string, unknown>[]): string {
  if (items.length === 0) return `No ${title.toLowerCase()} recorded.`;
  const parts = [`# ${title}`, ''];
  items.forEach((it, i) => {
    parts.push(`## ${i + 1}. ${it.id !== undefined ? `ID: ${it.id}` : 'Item'}`);
    parts.push('```json');
    parts.push(JSON.stringify(it, null, 2));
    parts.push('```');
    parts.push('');
  });
  return parts.join('\n').trimEnd();
}

// ==== Recruitment formatters ====

function stageName(stage: PeopleForceStage | string | undefined | null): string | undefined {
  if (!stage) return undefined;
  if (typeof stage === 'string') return stage;
  return stage.name ?? stage.title ?? stage.label;
}

function formatSkillsInline(skills: PeopleForceCandidate['skills']): string | undefined {
  if (!skills) return undefined;
  if (typeof skills === 'string') return skills || undefined;
  if (Array.isArray(skills)) {
    const names = skills
      .map((s) => (typeof s === 'string' ? s : s?.name))
      .filter((s): s is string => Boolean(s));
    return names.length ? names.join(', ') : undefined;
  }
  return undefined;
}

function datePeriod(startsOn?: string, endsOn?: string): string | undefined {
  if (!startsOn && !endsOn) return undefined;
  return `${startsOn ?? '?'} – ${endsOn ?? 'present'}`;
}

/** Fenced JSON dump — last-resort so an unrecognized record's fields aren't lost. */
function jsonBlock(value: unknown): string[] {
  return ['```json', JSON.stringify(value, null, 2), '```'];
}

export function formatVacancyList(vacancies: PeopleForceVacancy[], pagination?: PeopleForcePagination): string {
  if (vacancies.length === 0) return renderEmptyList('Vacancies', 'vacancies', pagination);
  const parts = ['# Vacancies', ''];
  const pag = renderPaginationLine(pagination);
  if (pag) { parts.push(pag); parts.push(''); }
  vacancies.forEach((v, i) => {
    parts.push(`## ${i + 1}. ${v.title ?? v.name ?? 'Untitled vacancy'}`);
    parts.push(`ID: ${v.id ?? ''}`);
    const status = v.status ?? v.state;
    if (status) parts.push(`Status: ${status}`);
    const dept = refName(v.department);
    if (dept) parts.push(`Department: ${dept}`);
    const loc = refName(v.location);
    if (loc) parts.push(`Location: ${loc}`);
    const applicantCount = v.applications_count ?? v.candidates_count;
    if (typeof applicantCount === 'number') parts.push(`Candidates: ${applicantCount}`);
    parts.push('');
  });
  return parts.join('\n').trimEnd();
}

export function formatVacancy(v: PeopleForceVacancy): string {
  const parts = [`# ${v.title ?? v.name ?? 'Untitled vacancy'}`];
  if (v.id !== undefined) parts.push(`ID: ${v.id}`);
  const status = v.status ?? v.state;
  if (status) parts.push(`Status: ${status}`);
  const dept = refName(v.department);
  if (dept) parts.push(`Department: ${dept}`);
  const division = refName(v.division);
  if (division) parts.push(`Division: ${division}`);
  const loc = refName(v.location);
  if (loc) parts.push(`Location: ${loc}`);
  const stages = v.pipeline?.stages ?? v.stages;
  if (stages && stages.length) {
    const names = stages.map((s) => stageName(s)).filter(Boolean);
    if (names.length) parts.push(`Pipeline stages: ${names.join(' → ')}`);
  }
  const applicantCount = v.applications_count ?? v.candidates_count;
  if (typeof applicantCount === 'number') parts.push(`Candidates: ${applicantCount}`);
  if (v.created_at) parts.push(`Created: ${v.created_at}`);
  const description = v.description_plain ?? v.description;
  if (description) {
    parts.push('');
    parts.push('## Description');
    parts.push(description);
  }
  return parts.join('\n');
}

export function formatPipelineList(pipelines: PeopleForcePipeline[], pagination?: PeopleForcePagination): string {
  if (pipelines.length === 0) return renderEmptyList('Recruitment Pipelines', 'pipelines', pagination);
  const parts = ['# Recruitment Pipelines', ''];
  const pag = renderPaginationLine(pagination);
  if (pag) { parts.push(pag); parts.push(''); }
  pipelines.forEach((p, i) => {
    parts.push(`## ${i + 1}. ${p.name ?? 'Untitled pipeline'}`);
    parts.push(`ID: ${p.id ?? ''}`);
    if (p.stages && p.stages.length) {
      const stageLines = p.stages.map((s) => {
        const n = stageName(s) ?? 'Stage';
        return s.id !== undefined ? `${n} (ID: ${s.id})` : n;
      });
      parts.push(`Stages: ${stageLines.join(' → ')}`);
    }
    parts.push('');
  });
  return parts.join('\n').trimEnd();
}

export function formatCandidateList(candidates: PeopleForceCandidate[], pagination?: PeopleForcePagination): string {
  if (candidates.length === 0) return renderEmptyList('Candidates', 'candidates', pagination);
  const parts = ['# Candidates', ''];
  const pag = renderPaginationLine(pagination);
  if (pag) { parts.push(pag); parts.push(''); }
  candidates.forEach((c, i) => {
    parts.push(`## ${i + 1}. ${fullName(c)}`);
    parts.push(`ID: ${c.id ?? ''}`);
    if (c.email) parts.push(`Email: ${c.email}`);
    const stage = stageName(c.pipeline_stage ?? c.stage);
    if (stage) parts.push(`Stage: ${stage}`);
    const vacancy = refName(c.vacancy);
    if (vacancy) parts.push(`Vacancy: ${vacancy}`);
    parts.push('');
  });
  return parts.join('\n').trimEnd();
}

export function formatCandidate(c: PeopleForceCandidate): string {
  const parts = [`# ${fullName(c)}`];
  if (c.id !== undefined) parts.push(`ID: ${c.id}`);
  if (c.email) parts.push(`Email: ${c.email}`);
  const phone =
    (Array.isArray(c.phone_numbers) && c.phone_numbers.filter(Boolean).join(', ')) || c.phone || c.phone_number;
  if (phone) parts.push(`Phone: ${phone}`);
  const location = refName(c.location);
  if (location) parts.push(`Location: ${location}`);
  const source = refName(c.source);
  if (source) parts.push(`Source: ${source}`);
  const salary = c.desired_salary ?? c.salary_expectation ?? c.expected_salary;
  if (salary !== undefined && salary !== null && salary !== '') {
    parts.push(`Salary expectation: ${salary}${c.currency_code ? ` ${c.currency_code}` : ''}`);
  }
  const stage = stageName(c.pipeline_stage ?? c.stage);
  if (stage) parts.push(`Pipeline stage: ${stage}`);
  const vacancy = refName(c.vacancy);
  if (vacancy) parts.push(`Vacancy: ${vacancy}`);
  const skills = formatSkillsInline(c.skills);
  if (skills) parts.push(`Skills: ${skills}`);
  if (typeof c.disqualified === 'boolean') parts.push(`Disqualified: ${c.disqualified ? 'yes' : 'no'}`);
  if (c.created_at) parts.push(`Created: ${c.created_at}`);
  if (c.updated_at) parts.push(`Updated: ${c.updated_at}`);
  return parts.join('\n');
}

export function formatApplicationList(applications: PeopleForceApplication[], pagination?: PeopleForcePagination): string {
  if (applications.length === 0) return renderEmptyList('Vacancy Applications', 'applications', pagination);
  const parts = ['# Vacancy Applications', ''];
  const pag = renderPaginationLine(pagination);
  if (pag) { parts.push(pag); parts.push(''); }
  applications.forEach((a, i) => {
    const candidate = applicationCandidate(a);
    const name = fullName(candidate);
    parts.push(`## ${i + 1}. ${name}`);
    parts.push(`Application ID: ${a.id ?? ''}`);
    const candidateId = applicationCandidateId(a);
    if (candidateId !== undefined) parts.push(`Candidate ID: ${candidateId}`);
    const stage = stageName(a.pipeline_state ?? a.pipeline_stage ?? a.stage ?? a.applicant_state);
    if (stage) parts.push(`Stage: ${stage}`);
    else if (a.state) parts.push(`State: ${a.state}`);
    // v3 flags disqualification with a timestamp, not a boolean.
    const disqualified =
      typeof a.disqualified === 'boolean' ? a.disqualified : a.disqualified_at ? true : undefined;
    if (disqualified !== undefined) parts.push(`Disqualified: ${disqualified ? 'yes' : 'no'}`);
    const reason = refName(a.disqualify_reason);
    if (reason) parts.push(`Disqualify reason: ${reason}`);
    // If the record didn't yield a candidate name or a stage, the wire shape
    // differs from what we know — dump it verbatim so no field is lost (the
    // PeopleForce v3 application schema is not published).
    if (name === 'Unknown' && candidateId === undefined && !stage) {
      parts.push(...jsonBlock(a));
    }
    parts.push('');
  });
  return parts.join('\n').trimEnd();
}

function noteAuthor(n: PeopleForceCandidateNote): string | undefined {
  if (n.created_by?.full_name) return n.created_by.full_name;
  const a = n.author;
  if (!a) return undefined;
  if (typeof a === 'string') return a || undefined;
  const rec = a as { full_name?: string; name?: string };
  return rec.full_name ?? rec.name ?? undefined;
}

export function formatCandidateNotes(notes: PeopleForceCandidateNote[]): string {
  if (notes.length === 0) return 'No notes recorded for this candidate.';
  const parts = ['# Candidate Notes', ''];
  notes.forEach((n, i) => {
    const author = noteAuthor(n);
    parts.push(`## ${i + 1}. ${author ?? `Note ${i + 1}`}${n.created_at ? ` — ${n.created_at}` : ''}`);
    const text = n.comment ?? n.body ?? n.text ?? n.content;
    if (text) parts.push(text);
    else parts.push(...jsonBlock(n));
    parts.push('');
  });
  return parts.join('\n').trimEnd();
}

export function formatCandidateExperiences(experiences: PeopleForceCandidateExperience[]): string {
  if (experiences.length === 0) return 'No work experience recorded for this candidate.';
  const parts = ['# Candidate Experience', ''];
  experiences.forEach((e, i) => {
    const role = e.position ?? e.title;
    const company = e.company ?? e.company_name;
    const heading = [role, company].filter(Boolean).join(' @ ') || `Experience ${i + 1}`;
    parts.push(`## ${i + 1}. ${heading}`);
    const period = datePeriod(e.starts_on, e.ends_on);
    if (period) parts.push(period);
    if (e.description) parts.push(e.description);
    if (!role && !company && !period && !e.description) parts.push(...jsonBlock(e));
    parts.push('');
  });
  return parts.join('\n').trimEnd();
}

export function formatCandidateEducations(educations: PeopleForceCandidateEducation[]): string {
  if (educations.length === 0) return 'No education recorded for this candidate.';
  const parts = ['# Candidate Education', ''];
  educations.forEach((e, i) => {
    const inst = e.school ?? e.institution;
    // v3: `name` is the degree/qualification, `subject` the field of study.
    const degree = [e.degree ?? e.name, e.field_of_study ?? e.subject].filter(Boolean).join(', ');
    const heading = [degree, inst].filter(Boolean).join(' @ ') || `Education ${i + 1}`;
    parts.push(`## ${i + 1}. ${heading}`);
    // v3 gives from_year/to_year; fall back to full dates when present.
    const period =
      datePeriod(e.starts_on, e.ends_on) ??
      (e.from_year || e.to_year ? `${e.from_year ?? '?'} – ${e.to_year ?? 'present'}` : undefined);
    if (period) parts.push(period);
    if (e.description) parts.push(e.description);
    if (!inst && !degree && !period && !e.description) parts.push(...jsonBlock(e));
    parts.push('');
  });
  return parts.join('\n').trimEnd();
}

export function formatMovementList(movements: PeopleForceMovement[], pagination?: PeopleForcePagination): string {
  if (movements.length === 0) return renderEmptyList('Candidate Movements', 'movements', pagination);
  const parts = ['# Candidate Movements', ''];
  const pag = renderPaginationLine(pagination);
  if (pag) { parts.push(pag); parts.push(''); }
  movements.forEach((m, i) => {
    // v3 gives the destination `stage` plus a `vacancy_application` ref (no
    // candidate name); fall back to the legacy candidate/from→to shape.
    const applicantId = m.vacancy_application?.applicant_id;
    const who = m.candidate ? fullName(m.candidate) : applicantId !== undefined ? `Applicant ${applicantId}` : 'Applicant';
    const to = stageName(m.stage ?? m.to_stage);
    const from = stageName(m.from_stage);
    const transition = from ? `${from} → ${to ?? '?'}` : (to ?? '?');
    parts.push(`## ${i + 1}. ${who}: ${transition}`);
    if (m.id !== undefined) parts.push(`ID: ${m.id}`);
    const vacancyId = m.vacancy_application?.vacancy_id;
    if (vacancyId !== undefined) parts.push(`Vacancy ID: ${vacancyId}`);
    else {
      const vacancy = refName(m.vacancy);
      if (vacancy) parts.push(`Vacancy: ${vacancy}`);
    }
    const applicationId = m.vacancy_application?.id;
    if (applicationId !== undefined) parts.push(`Application ID: ${applicationId}`);
    const movedBy = m.created_by?.full_name ?? m.moved_by?.full_name;
    if (movedBy) parts.push(`Moved by: ${movedBy}`);
    const when = m.entered_at ?? m.created_at;
    if (when) parts.push(`When: ${when}`);
    parts.push('');
  });
  return parts.join('\n').trimEnd();
}

export function formatPublishedVacancy(payload: { data?: PeopleForceVacancy } | PeopleForceVacancy): string {
  const v = (payload && typeof payload === 'object' && 'data' in payload && payload.data
    ? payload.data
    : payload) as PeopleForceVacancy;
  if (!v || typeof v !== 'object' || Object.keys(v).length === 0) return 'No published job description found.';
  const parts = [`# ${v.title ?? v.name ?? 'Job description'}`];
  if (v.id !== undefined) parts.push(`ID: ${v.id}`);
  const loc = refName(v.location);
  if (loc) parts.push(`Location: ${loc}`);
  const dept = refName(v.department);
  if (dept) parts.push(`Department: ${dept}`);
  const description = v.description_plain ?? v.description;
  if (description) {
    parts.push('');
    parts.push('## Description');
    parts.push(description);
  } else {
    parts.push('');
    parts.push(...jsonBlock(v));
  }
  return parts.join('\n');
}

// ==== Performance & Learning formatters ====

/**
 * Render an owner/created_by reference with a joinable key. Owners come back with
 * only a name in some tenants; surfacing the id and/or email (when present) gives
 * downstream analytics a stable key to join on instead of matching by name.
 */
function ownerLine(owner: PeopleForceEmployeeShort | null | undefined): string | undefined {
  if (!owner) return undefined;
  const name = fullName(owner);
  const bits: string[] = [];
  if (owner.id !== undefined) bits.push(`ID: ${owner.id}`);
  if (owner.email) bits.push(owner.email);
  const suffix = bits.length ? ` (${bits.join(', ')})` : '';
  if (name === 'Unknown' && !suffix) return undefined;
  return `Owner: ${name}${suffix}`;
}

export function formatObjectiveList(objectives: PeopleForceObjective[], pagination?: PeopleForcePagination): string {
  if (objectives.length === 0) return renderEmptyList('Objectives', 'objectives', pagination);
  const parts = ['# Objectives', ''];
  const pag = renderPaginationLine(pagination);
  if (pag) { parts.push(pag); parts.push(''); }
  objectives.forEach((o, i) => {
    parts.push(`## ${i + 1}. ${o.title ?? 'Untitled objective'}`);
    if (o.id !== undefined) parts.push(`ID: ${o.id}`);
    const owner = ownerLine(o.owner);
    if (owner) parts.push(owner);
    if (typeof o.progress === 'number') parts.push(`Progress: ${o.progress}%`);
    if (o.status) parts.push(`Status: ${o.status}`);
    const period = datePeriod(o.starts_on, o.ends_on);
    if (period) parts.push(`Period: ${period}`);
    if (o.key_results && o.key_results.length) {
      parts.push(`Key results:`);
      o.key_results.forEach((kr) => {
        const bits = [kr.title ?? 'Key result'];
        if (typeof kr.progress === 'number') bits.push(`${kr.progress}%`);
        if (kr.status) bits.push(kr.status);
        parts.push(`  - ${bits.join(' — ')}`);
      });
    }
    parts.push('');
  });
  return parts.join('\n').trimEnd();
}

export function formatKpiList(kpis: PeopleForceKpi[], pagination?: PeopleForcePagination): string {
  if (kpis.length === 0) return renderEmptyList('Key Performance Indicators', 'KPIs', pagination);
  const parts = ['# Key Performance Indicators', ''];
  const pag = renderPaginationLine(pagination);
  if (pag) { parts.push(pag); parts.push(''); }
  kpis.forEach((k, i) => {
    parts.push(`## ${i + 1}. ${k.title ?? 'Untitled KPI'}`);
    if (k.id !== undefined) parts.push(`ID: ${k.id}`);
    if (k.kpi_type) parts.push(`Type: ${k.kpi_type}`);
    const owner = ownerLine(k.owner);
    if (owner) parts.push(owner);
    const scope = refName(k.department) ?? refName(k.division) ?? refName(k.location);
    if (scope) parts.push(`Scope: ${scope}`);
    if (typeof k.progress_percentage === 'number') parts.push(`Progress: ${k.progress_percentage}%`);
    if (k.status) parts.push(`Status: ${k.status}`);
    if (k.description) parts.push(`Description: ${k.description}`);
    parts.push('');
  });
  return parts.join('\n').trimEnd();
}

export function formatKnowledgeCategoryList(
  categories: PeopleForceKnowledgeCategory[],
  pagination?: PeopleForcePagination,
): string {
  return formatNamedList('Knowledge Base Categories', categories, pagination, (item) => {
    const c = item as PeopleForceKnowledgeCategory;
    const lines: string[] = [];
    if (c.emoji) lines.push(`Emoji: ${c.emoji}`);
    if (c.description) lines.push(`Description: ${c.description}`);
    return lines;
  });
}

export function formatKnowledgeArticleList(
  articles: PeopleForceKnowledgeArticle[],
  pagination?: PeopleForcePagination,
): string {
  if (articles.length === 0) return renderEmptyList('Knowledge Base Articles', 'articles', pagination);
  const parts = ['# Knowledge Base Articles', ''];
  const pag = renderPaginationLine(pagination);
  if (pag) { parts.push(pag); parts.push(''); }
  articles.forEach((a, i) => {
    parts.push(`## ${i + 1}. ${a.title ?? 'Untitled article'}`);
    if (a.id !== undefined) parts.push(`ID: ${a.id}`);
    const category = refName(a.category);
    if (category) parts.push(`Category: ${category}`);
    const author = a.created_by ? fullName(a.created_by) : undefined;
    if (author && author !== 'Unknown') parts.push(`Author: ${author}`);
    if (a.updated_at) parts.push(`Updated: ${a.updated_at}`);
    parts.push('');
  });
  return parts.join('\n').trimEnd();
}

/**
 * Resolve an article body to text. Prefers a non-empty string field; if the body
 * came back as a structured object (as live tenants return), serialize it as
 * JSON rather than letting it string-coerce to "[object Object]".
 */
function articleBodyText(article: PeopleForceKnowledgeArticle): string | undefined {
  for (const cand of [article.body, article.body_html]) {
    if (typeof cand === 'string' && cand.trim()) return cand;
  }
  for (const cand of [article.body, article.body_html]) {
    if (cand && typeof cand === 'object') return JSON.stringify(cand, null, 2);
  }
  return undefined;
}

export function formatKnowledgeArticle(article: PeopleForceKnowledgeArticle): string {
  const parts = [`# ${article.title ?? 'Untitled article'}`];
  if (article.id !== undefined) parts.push(`ID: ${article.id}`);
  const category = refName(article.category);
  if (category) parts.push(`Category: ${category}`);
  const author = article.created_by ? fullName(article.created_by) : undefined;
  if (author && author !== 'Unknown') parts.push(`Author: ${author}`);
  if (article.created_at) parts.push(`Created: ${article.created_at}`);
  if (article.updated_at) parts.push(`Updated: ${article.updated_at}`);
  const body = articleBodyText(article);
  if (body) {
    parts.push('');
    parts.push('## Content');
    parts.push(body);
  }
  return parts.join('\n');
}

// ==== Employee custom-table formatters ====

/** Unwrap the `EmployeeTable` list wrapper, tolerating the bare shape. */
function tableDef(item: PeopleForceEmployeeTableListItem): PeopleForceEmployeeTableDef {
  return item.EmployeeTable ?? item;
}

export function formatEmployeeTableList(
  items: PeopleForceEmployeeTableListItem[],
  pagination?: PeopleForcePagination,
): string {
  if (items.length === 0) return renderEmptyList('Employee Tables', 'employee tables', pagination);
  const parts = ['# Employee Tables', ''];
  const pag = renderPaginationLine(pagination);
  if (pag) { parts.push(pag); parts.push(''); }
  items.forEach((it, i) => {
    const t = tableDef(it);
    parts.push(`## ${i + 1}. ${t.name ?? 'Untitled table'}`);
    if (t.internal_name) parts.push(`Internal name: ${t.internal_name}  ← pass to getEmployeeTable`);
    if (t.id !== undefined) parts.push(`ID: ${t.id}`);
    const group = refName(t.group);
    if (group) parts.push(`Group: ${group}`);
    if (t.description) parts.push(`Description: ${t.description}`);
    if (t.columns && t.columns.length) {
      const cols = t.columns.map((c) => c.name ?? c.internal_name).filter(Boolean);
      if (cols.length) parts.push(`Columns: ${cols.join(', ')}`);
    }
    parts.push('');
  });
  return parts.join('\n').trimEnd();
}

/** Render a single custom-table cell value across the union of column types. */
function tableCellText(value: PeopleForceTableCellValue): string {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) {
    return value.map((v) => v?.value ?? '').filter(Boolean).join(', ');
  }
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (typeof value === 'object') {
    const rec = value as { value?: string; full_name?: string; email?: string };
    return rec.value ?? rec.full_name ?? rec.email ?? JSON.stringify(value);
  }
  return String(value);
}

export function formatEmployeeTable(
  payload: PeopleForceEmployeeTableData | { data?: PeopleForceEmployeeTableData },
): string {
  // Defensively unwrap a `{ data: {...} }` envelope in case a raw payload reaches here.
  const data = (payload && typeof payload === 'object' && 'data' in payload && (payload as { data?: PeopleForceEmployeeTableData }).data
    ? (payload as { data?: PeopleForceEmployeeTableData }).data
    : payload) as PeopleForceEmployeeTableData;
  const parts = [`# ${data?.name ?? 'Employee Table'}`];
  if (data?.internal_name) parts.push(`Internal name: ${data.internal_name}`);
  if (data?.description) parts.push(`Description: ${data.description}`);
  // Distinguish "genuinely no rows" from "couldn't find a rows array". A false
  // "no rows" silently reads as 0 participants downstream — dump the raw payload
  // instead so the real shape is visible (same fail-loud stance as the KB body fix).
  if (!data || !Array.isArray(data.rows)) {
    parts.push('', '## Unrecognized payload (no `rows` array) — raw response');
    parts.push('```json', JSON.stringify(payload, null, 2), '```');
    return parts.join('\n');
  }
  if (data.rows.length === 0) {
    parts.push('', 'No rows recorded for this employee.');
    return parts.join('\n');
  }
  parts.push('');
  data.rows.forEach((row, i) => {
    parts.push(`## Row ${i + 1}${row.id !== undefined ? ` (ID: ${row.id})` : ''}`);
    const cells = row.columns ?? {};
    for (const [key, value] of Object.entries(cells)) {
      const text = tableCellText(value);
      if (text !== '') parts.push(`${key}: ${text}`);
    }
    parts.push('');
  });
  return parts.join('\n').trimEnd();
}

export function formatCandidateDossier(dossier: PeopleForceCandidateDossier): string {
  const parts: string[] = [];
  parts.push(dossier.candidate ? formatCandidate(dossier.candidate) : '# Candidate\n(profile unavailable)');
  if (dossier.application) {
    parts.push('');
    parts.push('## Current Application');
    if (dossier.application.id !== undefined) parts.push(`Application ID: ${dossier.application.id}`);
    const stage = stageName(
      dossier.application.pipeline_stage ?? dossier.application.stage ?? dossier.application.applicant_state,
    );
    if (stage) parts.push(`Stage: ${stage}`);
    if (typeof dossier.application.disqualified === 'boolean') {
      parts.push(`Disqualified: ${dossier.application.disqualified ? 'yes' : 'no'}`);
    }
  }
  parts.push('', '---', formatCandidateNotes(dossier.notes));
  parts.push('', '---', formatCandidateExperiences(dossier.experiences));
  parts.push('', '---', formatCandidateEducations(dossier.educations));
  if (dossier.errors.length) {
    parts.push('', `_Note: could not load ${dossier.errors.join(', ')}._`);
  }
  return parts.join('\n');
}

// ==== Session + error helpers used by every PeopleForce tool executor ====

export type PeopleForceToolLog = {
  info: (msg: string) => void;
  error: (msg: string) => void;
};

export function getPeopleForceClient(session?: UserSession): PeopleForceClient {
  if (!session?.peopleForceAccessToken) {
    throw new UserError('PeopleForce not connected. Visit the dashboard to connect your PeopleForce account.');
  }
  return new PeopleForceClient(session.peopleForceAccessToken, session.peopleForceBaseUrl);
}

export function mapPeopleForceError(prefix: string, error: any, log: PeopleForceToolLog): never {
  // A refusal by the connection's own access rules already names the rule to
  // edit; prefixing it or mapping its 403 to "check your key" would hide that.
  if (error instanceof AccessRuleDenied) throw error;
  log.error(`${prefix}: ${error?.message ?? error}`);
  if (error?.status === 401 || error?.status === 403) {
    throw new UserError(`${prefix}: not authorized. Check that your PeopleForce API key is valid.`);
  }
  if (error?.status === 404) {
    throw new UserError(`${prefix}: not found.`);
  }
  if (error?.status === 429) {
    throw new UserError(`${prefix}: rate limited by PeopleForce. Retry later.`);
  }
  throw new UserError(`${prefix}: ${error?.message ?? 'Unknown error'}`);
}

export async function withPeopleForceClient<T>(
  prefix: string,
  session: UserSession | undefined,
  log: PeopleForceToolLog,
  fn: (client: PeopleForceClient) => Promise<T>,
): Promise<T> {
  const client = getPeopleForceClient(session);
  try {
    return await fn(client);
  } catch (error: any) {
    mapPeopleForceError(prefix, error, log);
  }
}

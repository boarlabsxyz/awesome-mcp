// src/peopleforce/rulesOps.ts
// The PeopleForce (v2/v3) side of the access rules: which policy each tool and
// REST route runs under, how this API places an employee in a department, and
// the one entry point both surfaces use (`peopleForceRulesContext`).
//
// The policy table below is the classification the brief asks for AND the
// enforcement: `runGuarded` refuses a tool that is not in it, and
// src/__tests__/peopleforce/accessRules.test.ts fails when a registered tool or
// a REST catalog entry has no entry here.

import { AccessRuleDenied } from '../accessRules/core.js';
import {
  PeopleForceClient,
  getPeopleForceClient,
  mapPeopleForceError,
  type PeopleForceEmployeeTableData,
  type PeopleForceEmployeeTableListItem,
  type PeopleForceToolLog,
} from './apiHelpers.js';
import {
  PeopleForceGuard,
  allPages,
  appendHiddenNote,
  departmentRowVisible,
  isRuleHiddenFieldName,
  loadPeopleForceRules,
  responseRedactor,
  rulesCacheKey,
  runGuarded,
  withHiddenCount,
  type GuardedResult,
  type PeopleForceDirectory,
  type ToolPolicies,
  type ToolPolicy,
} from './accessRules.js';
import type { UserSession } from '../userSession.js';

export const PEOPLEFORCE_RULES_LABEL = 'PeopleForce';

const v3LastPage = (res: any): number | undefined => res?.metadata?.pagination?.pages;

/** How the v2/v3 API places employees in departments. */
export function peopleForceDirectory(client: PeopleForceClient): PeopleForceDirectory {
  return {
    listAllDepartments: () => allPages(p => client.listDepartments({ page: p }), v3LastPage),
    employeeDepartment: async id => (await client.getEmployee(id))?.data?.department ?? null,
    // No "all" status exists on v2/v3: the directory is active + inactive
    // (probation is a subset of active).
    listDirectory: async () => {
      const active = await allPages(p => client.listEmployees({ page: p, status: 'active' }), v3LastPage);
      const inactive = await allPages(p => client.listEmployees({ page: p, status: 'inactive' }), v3LastPage);
      return [...active, ...inactive].map(e => ({ id: e.id, department: e.department }));
    },
  };
}

// ---------------------------------------------------------------------------
// Row visibility
// ---------------------------------------------------------------------------

const leaveEmployeeId = (r: any) => r?.employee_id ?? r?.employee?.id;

/** A task about an employee follows that employee; a task about an applicant (or nothing) is not employee data. */
async function taskVisible(g: PeopleForceGuard, t: any): Promise<boolean> {
  const about = t?.associated_to;
  if (!about) return true;
  const type = String(about.type ?? '');
  if (/applicant|candidate/i.test(type)) return true;
  // Employee, or an unknown type: placed by id, hidden when that fails.
  return g.employeeVisibleInList(about.id);
}

/** Objectives (OKRs) belong to their owner. No owner = cannot be placed = hidden. */
const objectiveVisible = (g: PeopleForceGuard, o: any) => g.employeeVisibleInList(o?.owner?.id);

/** Individual KPIs follow the owner, department KPIs the department; company/division/location KPIs span departments and are hidden. */
async function kpiVisible(g: PeopleForceGuard, k: any): Promise<boolean> {
  const type = String(k?.kpi_type ?? '').toLowerCase();
  if (type === 'individual') return g.employeeVisibleInList(k?.owner?.id);
  if (type === 'department') return g.departmentVisible(k?.department);
  if (!type && k?.owner?.id !== undefined) return g.employeeVisibleInList(k.owner.id);
  return false;
}

const REFERENCE: ToolPolicy = { access: 'read', unscoped: 'reference' };
const RECRUITMENT_READ: ToolPolicy = { access: 'read', unscoped: 'recruitment' };
const RECRUITMENT_WRITE: ToolPolicy = { access: 'write', unscoped: 'recruitment' };
const EMPLOYEE_READ: ToolPolicy = { access: 'read', employeeArg: 'employeeId' };

const SALARY_PURPOSE = { flag: 'hideSalaries' as const, why: 'this tool returns only compensation data' };

/**
 * Every tool of the peopleforce server, and the policy its MCP tool and REST
 * route both run under. REST routes use the tool name from their
 * src/restCatalog.ts entry (`mcpToolName`).
 */
export const PEOPLEFORCE_TOOL_POLICIES: ToolPolicies = {
  // Shared REST helpers: no PeopleForce data.
  mintRestBearerForCurl: { access: 'exempt' },
  listRestEndpoints: { access: 'exempt' },

  // Employees and departments
  listEmployees: { access: 'read', rows: (g, e) => g.departmentVisible(e?.department) },
  // An empty answer is left to the tool's own "not found".
  getEmployee: { access: 'read', item: async (g, r) => !r?.data || g.departmentVisible(r.data.department) },
  listDepartments: { access: 'read', rows: departmentRowVisible },

  // Leave
  listLeaveRequests: { access: 'read', rows: (g, r) => g.employeeVisibleInList(leaveEmployeeId(r)) },
  getLeaveRequest: { access: 'read', item: async (g, r) => !r?.data || g.employeeVisibleInList(leaveEmployeeId(r.data)) },
  createLeaveRequest: { access: 'write', employeeArg: 'employeeId' },
  listLeaveTypes: REFERENCE,
  listHolidays: REFERENCE,
  listHolidayPolicies: REFERENCE,
  listEmployeeHolidays: EMPLOYEE_READ,
  getEmployeeAbsences: EMPLOYEE_READ,
  listEmployeeLeaveBalances: EMPLOYEE_READ,

  // Org reference data
  listPositions: REFERENCE,
  listDivisions: REFERENCE,
  listLocations: REFERENCE,
  listEmploymentTypes: REFERENCE,
  listJobLevels: REFERENCE,
  listSkills: REFERENCE,
  listCompetencies: REFERENCE,
  listTasks: { access: 'read', rows: taskVisible },

  // Employee-nested
  listEmployeeSalaries: { access: 'read', employeeArg: 'employeeId', refuseWhen: [SALARY_PURPOSE] },
  listEmployeeSkills: EMPLOYEE_READ,
  listEmployeeDocuments: {
    access: 'read',
    employeeArg: 'employeeId',
    refuseWhen: [{ flag: 'hidePersonalFields', why: 'employee documents include ID documents, which cannot be told apart from the rest' }],
  },
  listEmployeeNotes: EMPLOYEE_READ,
  listEmployeeEmergencyContacts: {
    access: 'read',
    employeeArg: 'employeeId',
    refuseWhen: [{ flag: 'hidePersonalFields', why: 'this tool returns only emergency contacts' }],
  },

  // Performance & learning
  listObjectives: { access: 'read', rows: objectiveVisible },
  listKeyPerformanceIndicators: { access: 'read', rows: kpiVisible },
  listKnowledgeBaseCategories: REFERENCE,
  listKnowledgeBaseArticles: REFERENCE,
  getKnowledgeBaseArticle: REFERENCE,
  listEmployeeTables: REFERENCE,
  getEmployeeTable: EMPLOYEE_READ,

  // Recruitment: candidates are not employees, so Allowed departments does not
  // scope them; the hide rules and read-only still apply.
  listVacancies: RECRUITMENT_READ,
  getVacancy: RECRUITMENT_READ,
  listRecruitmentPipelines: RECRUITMENT_READ,
  listCandidates: RECRUITMENT_READ,
  getCandidate: RECRUITMENT_READ,
  listCandidateNotes: RECRUITMENT_READ,
  listCandidateExperiences: RECRUITMENT_READ,
  listCandidateEducations: RECRUITMENT_READ,
  listCandidateMovements: RECRUITMENT_READ,
  listVacancyApplications: RECRUITMENT_READ,
  getVacancyApplication: RECRUITMENT_READ,
  listDisqualifyReasons: RECRUITMENT_READ,
  listRecruitmentSources: RECRUITMENT_READ,
  getCandidateDossier: RECRUITMENT_READ,
  getPublishedJobDescription: RECRUITMENT_READ,
  moveVacancyApplication: RECRUITMENT_WRITE,
  disqualifyVacancyApplication: RECRUITMENT_WRITE,
  addCandidateNote: RECRUITMENT_WRITE,
};

/** The write tools, for tests and descriptions. */
export const PEOPLEFORCE_WRITE_TOOLS: readonly string[] = Object.entries(PEOPLEFORCE_TOOL_POLICIES)
  .filter(([, p]) => p.access === 'write')
  .map(([name]) => name);

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

export interface PeopleForceRulesContext {
  client: PeopleForceClient;
  guard: PeopleForceGuard;
  run<T>(tool: string, args: Record<string, unknown>, call: () => Promise<T>): Promise<GuardedResult<T>>;
  /** REST JSON body: `hiddenByRules` added when an allowlist filtered the list. */
  json<T>(value: T, hidden: number | undefined): unknown;
  /** REST text body: the hidden-rows note appended. */
  text(rendered: string, hidden: number | undefined): string;
}

/**
 * Load the connection's rules (refusing if they cannot be read) and build a
 * client whose every response is already stripped of hidden keys.
 */
export async function peopleForceRulesContext(
  session: Pick<UserSession, 'instanceId' | 'email'> & { peopleForceAccessToken?: string; peopleForceBaseUrl?: string },
): Promise<PeopleForceRulesContext> {
  const rules = await loadPeopleForceRules(session.instanceId, PEOPLEFORCE_RULES_LABEL);
  const client = new PeopleForceClient(session.peopleForceAccessToken as string, session.peopleForceBaseUrl, {
    transformResponse: responseRedactor(rules),
  });
  const guard = new PeopleForceGuard(rules, PEOPLEFORCE_RULES_LABEL, peopleForceDirectory(client), rulesCacheKey('peopleforce', session));
  return {
    client,
    guard,
    run: (tool, args, call) => runGuarded(guard, PEOPLEFORCE_TOOL_POLICIES, tool, args, call),
    json: (value, hidden) => withHiddenCount(value, hidden),
    text: (rendered, hidden) => appendHiddenNote(rendered, hidden),
  };
}

/**
 * The MCP tool wrapper: not-connected check, rules, policy, call, format, and
 * the hidden-rows note. Errors map exactly as withPeopleForceClient maps them;
 * a rule refusal passes through unchanged.
 */
export async function runPeopleForceGuarded<T>(opts: {
  tool: string;
  errorPrefix: string;
  session: UserSession | undefined;
  log: PeopleForceToolLog;
  args: Record<string, unknown>;
  call: (client: PeopleForceClient, guard: PeopleForceGuard) => Promise<T>;
  format: (value: T) => string;
}): Promise<string> {
  getPeopleForceClient(opts.session); // "not connected" before anything else
  try {
    const ctx = await peopleForceRulesContext(opts.session!);
    const { value, hidden } = await ctx.run(opts.tool, opts.args, () => opts.call(ctx.client, ctx.guard));
    return appendHiddenNote(opts.format(value), hidden);
  } catch (error) {
    mapPeopleForceError(opts.errorPrefix, error, opts.log);
  }
}

// ---------------------------------------------------------------------------
// Custom tables: cell keys are system slugs, so the column display names
// (from the table definitions) decide what the hide rules remove.
// ---------------------------------------------------------------------------

function tableDefOf(item: PeopleForceEmployeeTableListItem) {
  return item?.EmployeeTable ?? item;
}

/**
 * Apply the hide rules to one employee table. The whole table is refused when
 * its name is pay or personal data; otherwise each column whose display name
 * is, is removed from every row. A table whose definition cannot be found is
 * refused: without column names there is no way to tell what it holds.
 */
export async function redactEmployeeTable(
  client: PeopleForceClient,
  guard: PeopleForceGuard,
  internalName: string,
  data: PeopleForceEmployeeTableData,
): Promise<PeopleForceEmployeeTableData> {
  const opts = guard.redactOptions;
  if (!opts.hideSalaries && !opts.hidePersonalFields) return data;
  const defs = await allPages(p => client.listEmployeeTables({ page: p }), v3LastPage, 20);
  const def = defs.map(tableDefOf).find(d => d?.internal_name === internalName);
  if (!def) {
    throw new AccessRuleDenied(
      `${guard.label}: the definition of table "${internalName}" was not found, so its columns cannot be checked against ` +
        'the Hide salaries / Hide personal fields rules; the table was refused rather than shown unchecked.',
      'not-allowed',
    );
  }
  const tableName = def.name ?? data?.name ?? '';
  if (tableName && isRuleHiddenFieldName(tableName, opts)) {
    throw new AccessRuleDenied(
      `${guard.label}: table "${tableName}" holds data this connection's Hide salaries / Hide personal fields rules hide, so it was refused.`,
      'not-allowed',
    );
  }
  const hiddenColumns = new Set(
    (def.columns ?? [])
      .filter(c => c?.internal_name && c?.name && isRuleHiddenFieldName(c.name, opts))
      .map(c => String(c.internal_name)),
  );
  if (!hiddenColumns.size || !Array.isArray(data?.rows)) return data;
  return {
    ...data,
    rows: data.rows.map(r => ({
      ...r,
      columns: r?.columns
        ? Object.fromEntries(Object.entries(r.columns).filter(([k]) => !hiddenColumns.has(k)))
        : r?.columns,
    })),
  };
}

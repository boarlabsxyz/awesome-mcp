// src/peopleforce-v4/rulesOps.ts
// The PeopleForce v4 side of the access rules. The rule logic is shared with
// the v2/v3 connector (src/peopleforce/accessRules.ts); this file holds what
// differs: how v4 places a person in a department, and the policy of every v4
// tool. v4 has no REST plane, so the MCP tools are the whole surface.

import {
  PeopleForceV4Client,
  getPeopleForceV4Client,
  mapPeopleForceV4Error,
  type PeopleForceV4ToolLog,
} from './apiHelpers.js';
import {
  PeopleForceGuard,
  allPages,
  appendHiddenNote,
  departmentRowVisible,
  loadPeopleForceRules,
  responseRedactor,
  rulesCacheKey,
  runGuarded,
  type PeopleForceDirectory,
  type ToolPolicies,
  type ToolPolicy,
} from '../peopleforce/accessRules.js';
import type { UserSession } from '../userSession.js';

export const PEOPLEFORCE_V4_RULES_LABEL = 'PeopleForce v4';

const v4LastPage = (res: any): number | undefined => res?.metadata?.total_pages;

/**
 * How v4 places people in departments. A person whose record lacks the
 * `department` key (the role does not grant it) has no department here, so
 * under an allowlist they are hidden: the role must grant Department.
 */
export function peopleForceV4Directory(client: PeopleForceV4Client): PeopleForceDirectory {
  return {
    listAllDepartments: () => allPages(p => client.listDepartments({ page: p, perPage: 500 }), v4LastPage),
    employeeDepartment: async id => (await client.getPerson(id))?.department ?? null,
    listDirectory: async () => {
      const people = await allPages(p => client.listPeople({ page: p, perPage: 500, status: 'all' }), v4LastPage);
      return people.map(p => ({ id: p.id, department: p.department }));
    },
  };
}

const personRow = (g: PeopleForceGuard, p: any) => g.departmentVisible(p?.department);
const byEmployeeId = (g: PeopleForceGuard, r: any) => g.employeeVisibleInList(r?.employee_id ?? r?.employee?.id);

/** Individual objectives follow the owner, department objectives the department; team/division/location/company ones span departments and are hidden. */
async function objectiveVisible(g: PeopleForceGuard, o: any): Promise<boolean> {
  const type = String(o?.type ?? '').toLowerCase();
  if (type === 'individual') return g.employeeVisibleInList(o?.owner?.id);
  if (type === 'department') return g.departmentVisible(o?.department);
  if (!type && o?.owner?.id !== undefined) return g.employeeVisibleInList(o.owner.id);
  return false;
}

/** Engagement responses carry the respondent's department as a demographic, even when anonymous. */
async function engagementResponseVisible(g: PeopleForceGuard, r: any): Promise<boolean> {
  if (r?.department) return g.departmentVisible(r.department);
  return r?.user_id !== undefined && r?.user_id !== null ? g.employeeVisibleInList(r.user_id) : false;
}

const REFERENCE: ToolPolicy = { access: 'read', unscoped: 'reference' };
const ORG_WRITE: ToolPolicy = { access: 'write', orgWideWrite: true };
const PERSON_READ: ToolPolicy = { access: 'read', employeeArg: 'personId' };
const SALARY_PURPOSE = { flag: 'hideSalaries' as const, why: 'this tool returns only compensation data' };
const COMPLIANCE_PERSONAL = {
  flag: 'hidePersonalFields' as const,
  why: 'compliance cases are personnel files whose documents (ID documents among them) cannot be told apart',
};

/** Every tool of the peopleforce-v4 server and the policy it runs under. */
export const PEOPLEFORCE_V4_TOOL_POLICIES: ToolPolicies = {
  // People
  listPeople: { access: 'read', rows: personRow },
  getPerson: { access: 'read', item: async (g, p) => !p || g.departmentVisible(p.department) },
  listTerminatedPeople: { access: 'read', rows: personRow },
  listBirthdays: {
    access: 'read',
    rows: personRow,
    refuseWhen: [{ flag: 'hidePersonalFields', why: 'this tool exists to list dates of birth' }],
  },
  listWorkAnniversaries: { access: 'read', rows: personRow },
  listPersonAssets: PERSON_READ,
  listLeaveRequests: { access: 'read', rows: byEmployeeId },
  listLeaveBalances: { access: 'read', rows: byEmployeeId },
  listPersonSalaries: { ...PERSON_READ, refuseWhen: [SALARY_PURPOSE] },
  getPersonSalary: { ...PERSON_READ, refuseWhen: [SALARY_PURPOSE] },
  listPersonLifecycles: PERSON_READ,

  // Org structure
  listDepartments: { access: 'read', rows: departmentRowVisible },
  getDepartment: { access: 'read', item: async (g, d) => !d || departmentRowVisible(g, d) },
  listDivisions: REFERENCE,
  getDivision: REFERENCE,
  listWorkTypes: REFERENCE,
  getWorkType: REFERENCE,
  listJobLevels: REFERENCE,
  listLocations: REFERENCE,
  listJobTitles: REFERENCE,

  // Perform
  listObjectives: { access: 'read', rows: objectiveVisible },
  getObjective: { access: 'read', item: async (g, o) => !o || objectiveVisible(g, o) },
  listReviewCycles: REFERENCE,
  listReviewResponses: { access: 'read', rows: (g, r) => g.employeeVisibleInList(r?.reviewee_id) },

  // Pulse: survey definitions are org-wide; responses follow the respondent.
  listLifecycleSurveys: REFERENCE,
  listLifecycleSurveyResponses: { access: 'read', rows: (g, r) => g.employeeVisibleInList(r?.user_id) },
  listEngagementSurveys: REFERENCE,
  listEngagementSurveyResponses: { access: 'read', rows: engagementResponseVisible },

  // Compliance (Kadry)
  listComplianceCases: { access: 'read', rows: byEmployeeId, refuseWhen: [COMPLIANCE_PERSONAL] },
  getComplianceCase: { access: 'read', item: async (g, c) => !c || byEmployeeId(g, c), refuseWhen: [COMPLIANCE_PERSONAL] },
  listComplianceCaseDocuments: { access: 'read', rows: byEmployeeId, refuseWhen: [COMPLIANCE_PERSONAL] },
  getComplianceCaseDocument: { access: 'read', item: async (g, d) => !d || byEmployeeId(g, d), refuseWhen: [COMPLIANCE_PERSONAL] },

  // Writes. A new person cannot be given a department through v4, so under an
  // allowlist it would land outside it: org-wide.
  createPerson: ORG_WRITE,
  updatePerson: { access: 'write', employeeArg: 'id' },
  createDepartment: ORG_WRITE,
  updateDepartment: ORG_WRITE,
  createLocation: ORG_WRITE,
  updateLocation: ORG_WRITE,
  createDivision: ORG_WRITE,
  updateDivision: ORG_WRITE,
  createJobTitle: ORG_WRITE,
  updateJobTitle: ORG_WRITE,
  createJobLevel: ORG_WRITE,
  updateJobLevel: ORG_WRITE,
  createWorkType: ORG_WRITE,
  updateWorkType: ORG_WRITE,
};

export const PEOPLEFORCE_V4_WRITE_TOOLS: readonly string[] = Object.entries(PEOPLEFORCE_V4_TOOL_POLICIES)
  .filter(([, p]) => p.access === 'write')
  .map(([name]) => name);

/**
 * The v4 MCP tool wrapper: not-connected check, rules (refused if
 * unreadable), policy, call, format, hidden-rows note. A rule refusal passes
 * through mapPeopleForceV4Error unchanged.
 */
export async function runPeopleForceV4Guarded<T>(opts: {
  tool: string;
  errorPrefix: string;
  session: UserSession | undefined;
  log: PeopleForceV4ToolLog;
  args: Record<string, unknown>;
  call: (client: PeopleForceV4Client, guard: PeopleForceGuard) => Promise<T>;
  format: (value: T) => string;
}): Promise<string> {
  const plain = getPeopleForceV4Client(opts.session); // "not connected" before anything else
  try {
    const rules = await loadPeopleForceRules(opts.session?.instanceId, PEOPLEFORCE_V4_RULES_LABEL);
    const client = new PeopleForceV4Client(opts.session!.peopleForceV4AccessToken as string, plain.baseUrl, {
      transformResponse: responseRedactor(rules),
    });
    const guard = new PeopleForceGuard(
      rules, PEOPLEFORCE_V4_RULES_LABEL, peopleForceV4Directory(client), rulesCacheKey('peopleforce-v4', opts.session),
    );
    const { value, hidden } = await runGuarded(guard, PEOPLEFORCE_V4_TOOL_POLICIES, opts.tool, opts.args, () => opts.call(client, guard));
    return appendHiddenNote(opts.format(value), hidden);
  } catch (error) {
    mapPeopleForceV4Error(opts.errorPrefix, error, opts.log);
  }
}

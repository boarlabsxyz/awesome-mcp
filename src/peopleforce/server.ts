// src/peopleforce/server.ts
// PeopleForce HRIS MCP server. Tools cover the core employee/department/
// leave-request surface of the public REST API
// (https://apidoc.peopleforce.io/).
//
// Only the filter/pagination knobs the API actually honors are exposed.
// Notably: no perPage (server fixes it at 50/100), no department/employee/
// date-range filters (not supported by the public v2 API).

import { FastMCP, UserError } from 'fastmcp';
import { instrumentServer } from '../usage/instrumentServer.js';
import { z } from 'zod';

import { UserSession } from '../userSession.js';
import { createMcpAuthenticateHandler } from '../mcpAuthenticate.js';
import { isoDate } from '../util/isoDate.js';
import { requireCompensationAccessFor } from '../auth/compensationAccess.js';
import { registerMintRestBearerForCurl } from '../sharedTools/mintRestBearerForCurl.js';
import { registerListRestEndpoints } from '../sharedTools/listRestEndpoints.js';
import {
  PeopleForceClient,
  PeopleForceListResponse,
  PeopleForcePagination,
  formatDepartmentList,
  formatEmployee,
  formatEmployeeList,
  formatEmployeeSkills,
  formatLeaveBalances,
  formatLeaveRequestList,
  formatSalaries,
  formatHolidayList,
  formatHolidayPolicyList,
  formatEmployeeAbsences,
  collectEmployeeAbsences,
  formatLeaveTypeList,
  formatLocationList,
  formatNamedList,
  formatTaskList,
  formatUnknownItemList,
  // Recruitment (v3)
  formatVacancyList,
  formatVacancy,
  formatPipelineList,
  formatCandidateList,
  formatCandidate,
  formatApplicationList,
  formatCandidateNotes,
  formatCandidateExperiences,
  formatCandidateEducations,
  formatMovementList,
  formatPublishedVacancy,
  formatCandidateDossier,
  // Performance & Learning (v3)
  formatObjectiveList,
  formatKpiList,
  formatKnowledgeCategoryList,
  formatKnowledgeArticleList,
  formatKnowledgeArticle,
  formatEmployeeTableList,
  formatEmployeeTable,
  EMPLOYEE_STATUS_VALUES,
} from './apiHelpers.js';
import { redactEmployeeTable, runPeopleForceGuarded } from './rulesOps.js';

/** Tools that return employee compensation; see src/auth/compensationAccess.ts. */
export const PEOPLEFORCE_COMPENSATION_TOOLS: ReadonlySet<string> = new Set(['listEmployeeSalaries']);

export const peopleForceServer = requireCompensationAccessFor(instrumentServer(new FastMCP<UserSession>({
  name: 'PeopleForce MCP',
  version: '1.0.0',
  authenticate: createMcpAuthenticateHandler(process.env.MCP_SLUG || 'peopleforce'),
}), 'peopleforce'), PEOPLEFORCE_COMPENSATION_TOOLS);

// PeopleForce publishes 45 live REST endpoints (src/restCatalog.ts), and
// public/openapi-peopleforce.json documents their auth as "a 5-minute bearer
// from the mintRestBearerForCurl MCP tool". Without these two registrations a
// client could not mint that bearer and had to fall back to the PERMANENT
// dashboard API key — a strictly worse credential for the same access.
// Enforced by src/__tests__/sharedToolsRegistration.test.ts.
registerMintRestBearerForCurl(peopleForceServer);
registerListRestEndpoints(peopleForceServer);

// ---------------------------------------------------------------------------
// Shared building blocks — every list tool has essentially the same body:
// `runPeopleForceGuarded` wrapper (access rules, see rulesOps.ts), a `log.info` breadcrumb, one client call,
// and a formatter over `{data, metadata.pagination}`. The two helpers below
// collapse ~250 lines of near-identical addTool blocks into ~60 while keeping
// per-tool descriptions, error prefixes, and formatters inline at the call
// site (so grep-for-tool-name still works).
// ---------------------------------------------------------------------------

/**
 * Register a read-only list tool that takes a single `page` argument.
 * Covers every /-level PeopleForce resource we expose (employees excepted —
 * it also takes `status`, so its Zod schema is bespoke).
 */
function addPaginatedListTool<T>(config: {
  name: string;
  description: string;
  errorPrefix: string;
  fetch: (client: PeopleForceClient, page: number) => Promise<PeopleForceListResponse<T>>;
  format: (data: T[], pagination?: PeopleForcePagination) => string;
}) {
  peopleForceServer.addTool({
    name: config.name,
    annotations: { readOnlyHint: true },
    description: config.description,
    parameters: z.object({
      page: z.number().int().min(1).optional().default(1).describe('Page number (1-based). Server-fixed page size.'),
    }),
    execute: (args, { log, session }) =>
      runPeopleForceGuarded({
        tool: config.name, errorPrefix: config.errorPrefix, session, log, args,
        call: (client) => {
          log.info(`${config.name} (page=${args.page})`);
          return config.fetch(client, args.page);
        },
        format: (res) => config.format(res.data ?? [], res.metadata?.pagination),
      }),
  });
}

/**
 * Register a read-only tool nested under an employee (leave balances, skills,
 * documents, notes, emergency contacts). Employee-nested endpoints on the
 * public API don't paginate — always return the full list.
 */
function addEmployeeScopedListTool<T>(config: {
  name: string;
  description: string;
  errorPrefix: string;
  fetch: (client: PeopleForceClient, employeeId: string | number) => Promise<PeopleForceListResponse<T>>;
  format: (data: T[]) => string;
}) {
  peopleForceServer.addTool({
    name: config.name,
    annotations: { readOnlyHint: true },
    description: config.description,
    parameters: z.object({
      employeeId: z.union([z.string(), z.number()]).describe('The employee ID.'),
    }),
    execute: (args, { log, session }) =>
      runPeopleForceGuarded({
        tool: config.name, errorPrefix: config.errorPrefix, session, log, args,
        call: (client) => {
          log.info(`${config.name} for employee ${args.employeeId}`);
          return config.fetch(client, args.employeeId);
        },
        format: (res) => config.format(res.data ?? []),
      }),
  });
}

/**
 * Like {@link addEmployeeScopedListTool} but scoped to a recruitment candidate
 * (notes, experiences, educations). Same "employee-nested endpoints don't
 * paginate" assumption applies to these candidate-nested v3 endpoints.
 */
function addCandidateScopedListTool<T>(config: {
  name: string;
  description: string;
  errorPrefix: string;
  fetch: (client: PeopleForceClient, candidateId: string | number) => Promise<PeopleForceListResponse<T>>;
  format: (data: T[]) => string;
}) {
  peopleForceServer.addTool({
    name: config.name,
    annotations: { readOnlyHint: true },
    description: config.description,
    parameters: z.object({
      candidateId: z.union([z.string(), z.number()]).describe('The recruitment candidate ID.'),
    }),
    execute: (args, { log, session }) =>
      runPeopleForceGuarded({
        tool: config.name, errorPrefix: config.errorPrefix, session, log, args,
        call: (client) => {
          log.info(`${config.name} for candidate ${args.candidateId}`);
          return config.fetch(client, args.candidateId);
        },
        format: (res) => config.format(res.data ?? []),
      }),
  });
}

/**
 * ISO-date string (YYYY-MM-DD) whose value is also a real calendar date.
 * Moved to ../util/isoDate.js so the v4 connector validates dates the same
 * way; re-exported here because the tools below and the unit tests both
 * import it from this module.
 */
export { isoDate };

/**
 * Full Zod schema for `createLeaveRequest`. Exported so the calendar-validity
 * + cross-field ordering guards can be tested without reaching into FastMCP
 * internals.
 */
export const createLeaveRequestSchema = z
  .object({
    employeeId: z.union([z.string(), z.number()]).describe('The employee ID the leave request is for.'),
    leaveTypeId: z.union([z.string(), z.number()]).describe('The leave-type ID (from listLeaveTypes — NOT the name).'),
    startsOn: isoDate.describe('First day of leave (YYYY-MM-DD).'),
    endsOn: isoDate.describe('Last day of leave (YYYY-MM-DD).'),
    comment: z.string().optional().describe('Optional comment on the request.'),
  })
  // Compare as ISO strings — YYYY-MM-DD sorts lexicographically the same as chronologically.
  .refine((v) => v.startsOn <= v.endsOn, {
    message: 'endsOn must be on or after startsOn.',
    path: ['endsOn'],
  });

/**
 * Zod schema for `moveVacancyApplication`. Exported so the REST route can
 * validate its body with exactly what the MCP tool validates.
 */
export const moveVacancyApplicationSchema = z.object({
  vacancyId: z.union([z.string(), z.number()]).describe('The vacancy ID.'),
  applicationId: z.union([z.string(), z.number()]).describe('The application ID (from listVacancyApplications).'),
  pipelineStageId: z.union([z.string(), z.number()]).describe('The target pipeline stage ID.'),
  performAutomations: z.boolean().optional().describe('Whether to run the stage\'s automations (PeopleForce defaults to true).'),
});

/** Zod schema for `disqualifyVacancyApplication`. See {@link moveVacancyApplicationSchema}. */
export const disqualifyVacancyApplicationSchema = z.object({
  vacancyId: z.union([z.string(), z.number()]).describe('The vacancy ID.'),
  applicationId: z.union([z.string(), z.number()]).describe('The application ID (from listVacancyApplications).'),
  disqualifyReasonId: z.union([z.string(), z.number()]).describe('The disqualify reason ID (from listDisqualifyReasons).'),
  comment: z.string().optional().describe('Optional comment explaining the disqualification.'),
});

/** Zod schema for `addCandidateNote`. See {@link moveVacancyApplicationSchema}. */
export const addCandidateNoteSchema = z.object({
  candidateId: z.union([z.string(), z.number()]).describe('The candidate ID.'),
  body: z.string().min(1).describe('The note text.'),
});

// === Employees ===

peopleForceServer.addTool({
  name: 'listEmployees',
  annotations: { readOnlyHint: true },
  description:
    'Lists PeopleForce employees, 50 per page (server-fixed). Use `page` to paginate. IMPORTANT: omitting `status` returns ACTIVE employees only, not everyone — there is no "all" option, so a full headcount means one pass with status=active plus one with status=inactive. Use status=probation to get just the employees currently on probation — a real server-side segment, so you get that cohort directly instead of filtering the whole directory. It is paginated like every other list: follow `metadata.pagination` and request further pages whenever more are reported. Each employee shows their probation end date and a derived probation state. Any tenant-defined custom fields are included per employee when the list payload carries them (field names and availability vary by tenant).',
  parameters: z.object({
    page: z.number().int().min(1).optional().default(1).describe('Page number (1-based). 50 employees per page (server-fixed).'),
    status: z
      .enum(EMPLOYEE_STATUS_VALUES)
      .optional()
      .describe(
        'Cohort filter. "active" (the default when omitted), "probation" (currently serving probation — a server-side segment, still paginated), or "inactive" (departed). Note "terminated" is NOT accepted: PeopleForce resolves it to a mixed active+inactive union, so use "inactive" instead.',
      ),
  }),
  execute: (args, { log, session }) =>
    runPeopleForceGuarded({
      tool: 'listEmployees', errorPrefix: 'Failed to list employees', session, log, args,
      call: (client) => {
        log.info(`Listing PeopleForce employees (page=${args.page}${args.status ? `, status=${args.status}` : ''})`);
        return client.listEmployees({
          page: args.page,
          status: args.status,
        });
      },
      format: (res) => {
        return formatEmployeeList(res.data ?? [], res.metadata?.pagination);
      },
    }),
});

peopleForceServer.addTool({
  name: 'getEmployee',
  annotations: { readOnlyHint: true },
  description:
    'Retrieves a single PeopleForce employee by ID. Returns full profile: contact, position, department, division, employment type, location, reporting line, and hiring dates. Any tenant-defined custom fields the profile carries are shown under a Custom Fields section (field names and availability vary by tenant; the section is omitted when the record has none).',
  parameters: z.object({
    employeeId: z.union([z.string(), z.number()]).describe('The PeopleForce employee ID.'),
  }),
  execute: (args, { log, session }) =>
    runPeopleForceGuarded({
      tool: 'getEmployee', errorPrefix: 'Failed to fetch employee', session, log, args,
      call: (client) => {
        log.info(`Fetching PeopleForce employee ${args.employeeId}`);
        return client.getEmployee(args.employeeId);
      },
      format: (res) => {
        if (!res?.data) throw new UserError('Employee not found.');
        return formatEmployee(res.data);
      },
    }),
});

// === Departments ===

addPaginatedListTool({
  name: 'listDepartments',
  description: 'Lists all PeopleForce departments, 50 per page (server-fixed). Use `page` to paginate.',
  errorPrefix: 'Failed to list departments',
  fetch: (client, page) => client.listDepartments({ page }),
  format: formatDepartmentList,
});

// === Leave requests ===

peopleForceServer.addTool({
  name: 'listLeaveRequests',
  annotations: { readOnlyHint: true },
  description:
    'Lists PeopleForce leave requests, 100 per page (server-fixed). Use `page` to paginate; `state` filters by lifecycle state (e.g. "pending", "approved", "declined"). This list cannot filter by employee or dates; for one person\'s time off in a date range (with public holidays), use getEmployeeAbsences.',
  parameters: z.object({
    page: z.number().int().min(1).optional().default(1).describe('Page number (1-based). 100 leave requests per page (server-fixed).'),
    state: z.string().optional().describe('Filter by leave-request state (e.g. "pending", "approved", "declined").'),
  }),
  execute: (args, { log, session }) =>
    runPeopleForceGuarded({
      tool: 'listLeaveRequests', errorPrefix: 'Failed to list leave requests', session, log, args,
      call: (client) => {
        log.info(`Listing PeopleForce leave requests (page=${args.page}${args.state ? `, state=${args.state}` : ''})`);
        return client.listLeaveRequests({
          page: args.page,
          state: args.state,
        });
      },
      format: (res) => {
        return formatLeaveRequestList(res.data ?? [], res.metadata?.pagination);
      },
    }),
});

peopleForceServer.addTool({
  name: 'createLeaveRequest',
  annotations: { readOnlyHint: false },
  description: 'Creates a new PeopleForce leave request (time off) for an employee against a specific leave-type ID. Call `listLeaveTypes` first if you need the ID.',
  parameters: createLeaveRequestSchema,
  execute: (args, { log, session }) =>
    runPeopleForceGuarded({
      tool: 'createLeaveRequest', errorPrefix: 'Failed to create leave request', session, log, args,
      call: (client) => {
        log.info(`Creating PeopleForce leave request for employee ${args.employeeId} (leave_type_id=${args.leaveTypeId})`);
        return client.createLeaveRequest({
          employeeId: args.employeeId,
          leaveTypeId: args.leaveTypeId,
          startsOn: args.startsOn,
          endsOn: args.endsOn,
          comment: args.comment,
        });
      },
      format: (res) => {
        if (!res?.data) throw new UserError('Failed to create leave request.');
        return `Leave request created successfully (ID: ${res.data.id ?? 'unknown'})`;
      },
    }),
});

peopleForceServer.addTool({
  name: 'getLeaveRequest',
  annotations: { readOnlyHint: true },
  description: 'Retrieves a single PeopleForce leave request by ID (state, dates, amount, employee, comment).',
  parameters: z.object({
    leaveRequestId: z.union([z.string(), z.number()]).describe('The leave-request ID.'),
  }),
  execute: (args, { log, session }) =>
    runPeopleForceGuarded({
      tool: 'getLeaveRequest', errorPrefix: 'Failed to fetch leave request', session, log, args,
      call: (client) => {
        log.info(`Fetching PeopleForce leave request ${args.leaveRequestId}`);
        return client.getLeaveRequest(args.leaveRequestId);
      },
      format: (res) => {
        if (!res?.data) throw new UserError('Leave request not found.');
        return formatLeaveRequestList([res.data]);
      },
    }),
});

// === Reference / lookup data ===

addPaginatedListTool({
  name: 'listLeaveTypes',
  description:
    'Lists PeopleForce leave types (Vacation, Sick, Sabbatical, etc.) with their IDs and time-tracking unit (days/hours). Call this to find the `leaveTypeId` needed for `createLeaveRequest`.',
  errorPrefix: 'Failed to list leave types',
  fetch: (client, page) => client.listLeaveTypes({ page }),
  format: formatLeaveTypeList,
});

addPaginatedListTool({
  name: 'listPositions',
  description: 'Lists all PeopleForce job positions with their IDs. Server-fixed 50 per page.',
  errorPrefix: 'Failed to list positions',
  fetch: (client, page) => client.listPositions({ page }),
  format: (data, p) => formatNamedList('Positions', data, p),
});

addPaginatedListTool({
  name: 'listDivisions',
  description: 'Lists PeopleForce divisions (org-chart layer above departments) with their IDs.',
  errorPrefix: 'Failed to list divisions',
  fetch: (client, page) => client.listDivisions({ page }),
  format: (data, p) => formatNamedList('Divisions', data, p),
});

addPaginatedListTool({
  name: 'listLocations',
  description: 'Lists PeopleForce office/remote locations with country code and time zone. Server-fixed 50 per page.',
  errorPrefix: 'Failed to list locations',
  fetch: (client, page) => client.listLocations({ page }),
  format: formatLocationList,
});

addPaginatedListTool({
  name: 'listEmploymentTypes',
  description: 'Lists PeopleForce employment types (Employee, Contractor, Intern, etc.) with their IDs.',
  errorPrefix: 'Failed to list employment types',
  fetch: (client, page) => client.listEmploymentTypes({ page }),
  format: (data, p) => formatNamedList('Employment Types', data, p),
});

addPaginatedListTool({
  name: 'listJobLevels',
  description: 'Lists PeopleForce job levels (Junior, Mid, Senior, Head of, etc.) with their IDs.',
  errorPrefix: 'Failed to list job levels',
  fetch: (client, page) => client.listJobLevels({ page }),
  format: (data, p) => formatNamedList('Job Levels', data, p),
});

addPaginatedListTool({
  name: 'listSkills',
  description: 'Lists the PeopleForce skills catalog (workspace-wide) with IDs. Server-fixed 50 per page.',
  errorPrefix: 'Failed to list skills',
  fetch: (client, page) => client.listSkills({ page }),
  format: (data, p) => formatNamedList('Skills', data, p),
});

addPaginatedListTool({
  name: 'listCompetencies',
  description: 'Lists PeopleForce competencies (behavioral/performance dimensions used in reviews) with their IDs.',
  errorPrefix: 'Failed to list competencies',
  fetch: (client, page) => client.listCompetencies({ page }),
  format: (data, p) => formatNamedList('Competencies', data, p),
});

addPaginatedListTool({
  name: 'listTasks',
  description: 'Lists PeopleForce tasks (onboarding, applicant follow-ups, etc.) with assignee, dates, and completion state. Server-fixed 50 per page.',
  errorPrefix: 'Failed to list tasks',
  fetch: (client, page) => client.listTasks({ page }),
  format: formatTaskList,
});

// === Employee-nested ===

addPaginatedListTool({
  name: 'listHolidays',
  description: 'Lists the company\'s public holidays across all holiday policies, with the policy each belongs to. Working-day exceptions are marked. For one employee use listEmployeeHolidays.',
  errorPrefix: 'Failed to list holidays',
  fetch: (client, page) => client.listHolidays({ page }),
  format: formatHolidayList,
});

addPaginatedListTool({
  name: 'listHolidayPolicies',
  description: 'Lists the holiday policies (usually one per country); each location uses one.',
  errorPrefix: 'Failed to list holiday policies',
  fetch: (client, page) => client.listHolidayPolicies({ page }),
  format: formatHolidayPolicyList,
});

peopleForceServer.addTool({
  name: 'listEmployeeHolidays',
  annotations: { readOnlyHint: true },
  description: 'Lists the public holidays that apply to one employee (from their location\'s holiday policy). Paginated.',
  parameters: z.object({
    employeeId: z.union([z.string(), z.number()]).describe('The employee ID.'),
    page: z.number().int().min(1).optional().default(1).describe('Page number (1-based).'),
  }),
  execute: (args, { log, session }) =>
    runPeopleForceGuarded({
      tool: 'listEmployeeHolidays', errorPrefix: 'Failed to list employee holidays', session, log, args,
      call: (client) => {
        log.info(`listEmployeeHolidays for employee ${args.employeeId} (page=${args.page})`);
        return client.listEmployeeHolidays(args.employeeId, { page: args.page });
      },
      format: (res) => {
        return formatHolidayList(res.data ?? [], res.metadata?.pagination);
      },
    }),
});

peopleForceServer.addTool({
  name: 'getEmployeeAbsences',
  annotations: { readOnlyHint: true },
  description: 'Answers "is this person off on these dates?": their approved leave (and pending, if asked) plus the public holidays of their holiday policy '
    + 'between two dates, in date order. Working-day exceptions and moved holidays are labelled. Says so if it stopped before reading everything.',
  parameters: z.object({
    employeeId: z.union([z.string(), z.number()]).describe('The employee ID.'),
    from: isoDate.describe('First day, YYYY-MM-DD.'),
    to: isoDate.describe('Last day, YYYY-MM-DD.'),
    includePending: z.boolean().optional().default(false).describe('Also list leave requests still awaiting approval.'),
  }),
  execute: (args, { log, session }) => {
    if (args.from > args.to) throw new UserError('from must not be after to.');
    return runPeopleForceGuarded({
      tool: 'getEmployeeAbsences', errorPrefix: 'Failed to read absences', session, log, args,
      call: (client) => {
        log.info(`getEmployeeAbsences for employee ${args.employeeId} ${args.from}..${args.to}`);
        return collectEmployeeAbsences(client, args);
      },
      format: formatEmployeeAbsences,
    });
  },
});

addEmployeeScopedListTool({
  name: 'listEmployeeLeaveBalances',
  description: 'Lists a specific employee\'s current leave balances per leave type (e.g. "how many vacation days does this person have?").',
  errorPrefix: 'Failed to list leave balances',
  fetch: (client, id) => client.listEmployeeLeaveBalances(id),
  format: formatLeaveBalances,
});

peopleForceServer.addTool({
  name: 'listEmployeeSalaries',
  annotations: { readOnlyHint: true },
  description: 'Lists an employee\'s salary history (amount, currency, pay period, effective date, compensation component). '
    + 'Restricted: the server operator allowlist (PEOPLEFORCE_COMPENSATION_EMAILS or ADMIN_EMAILS) applies first, then the connected Company API key must itself be allowed to view compensation. '
    + 'Records come newest first; the one in force today is marked Current (a future-dated one is "scheduled") with the previous rate beside it.',
  parameters: z.object({ employeeId: z.union([z.string(), z.number()]).describe('The employee ID.') }),
  execute: (args, { log, session }) =>
    runPeopleForceGuarded({
      tool: 'listEmployeeSalaries', errorPrefix: 'Failed to list salaries', session, log, args,
      call: async (client) => {
        log.info(`listEmployeeSalaries for employee ${args.employeeId}`);
        try {
          return await client.listEmployeeSalaries(args.employeeId);
        } catch (err: any) {
          // The generic mapper says "check your key" for 403; here the key is fine
          // and the restriction is what blocks it, so name the fix.
          if (err?.status === 403) {
            throw new UserError('This PeopleForce API key may not view compensation (403). An admin can allow it in Settings → API keys → the key\'s restrictions (People → Compensation).');
          }
          throw err;
        }
      },
      format: (res) => formatSalaries(res.data ?? []),
    }),
});

addEmployeeScopedListTool({
  name: 'listEmployeeSkills',
  description: 'Lists the skills recorded on a specific employee\'s profile with proficiency level.',
  errorPrefix: 'Failed to list employee skills',
  fetch: (client, id) => client.listEmployeeSkills(id),
  format: formatEmployeeSkills,
});

addEmployeeScopedListTool({
  name: 'listEmployeeDocuments',
  description: 'Lists documents attached to a specific employee\'s profile. Payload shape is dumped as JSON since the public API doesn\'t document a fixed schema for this endpoint.',
  errorPrefix: 'Failed to list employee documents',
  fetch: (client, id) => client.listEmployeeDocuments(id),
  format: (data) => formatUnknownItemList('Employee Documents', data),
});

addEmployeeScopedListTool({
  name: 'listEmployeeNotes',
  description: 'Lists HR notes on a specific employee\'s profile. Payload dumped as JSON (undocumented shape).',
  errorPrefix: 'Failed to list employee notes',
  fetch: (client, id) => client.listEmployeeNotes(id),
  format: (data) => formatUnknownItemList('Employee Notes', data),
});

addEmployeeScopedListTool({
  name: 'listEmployeeEmergencyContacts',
  description: 'Lists emergency contacts on a specific employee\'s profile. Payload dumped as JSON (undocumented shape).',
  errorPrefix: 'Failed to list emergency contacts',
  fetch: (client, id) => client.listEmployeeEmergencyContacts(id),
  format: (data) => formatUnknownItemList('Emergency Contacts', data),
});

// ===========================================================================
// Performance & Learning (v3 API)
// ---------------------------------------------------------------------------
// Read-only coverage of the L&D-relevant surface the public API exposes as
// first-class objects: OKR objectives, KPIs, and the Knowledge Base ("Learning")
// articles. Note: the public API has NO courses/enrollments/participation or
// L&D-spend endpoints — that kind of data is only reachable when a tenant records
// it as employee custom fields (see getEmployee's Custom Fields section).
// ===========================================================================

addPaginatedListTool({
  name: 'listObjectives',
  description:
    'Lists performance objectives (OKRs) with owner, progress %, status, period, and key results. Use for development-goal analytics. Paginated (server-fixed page size).',
  errorPrefix: 'Failed to list objectives',
  fetch: (client, page) => client.listObjectives({ page }),
  format: formatObjectiveList,
});

addPaginatedListTool({
  name: 'listKeyPerformanceIndicators',
  description:
    'Lists key performance indicators (KPIs) with owner/scope (individual, department, division, location, company), progress %, and status. Paginated (server-fixed page size).',
  errorPrefix: 'Failed to list KPIs',
  fetch: (client, page) => client.listKeyPerformanceIndicators({ page }),
  format: formatKpiList,
});

addPaginatedListTool({
  name: 'listKnowledgeBaseCategories',
  description:
    'Lists Knowledge Base ("Learning") categories with IDs. Call this to get the `categoryId` needed for listKnowledgeBaseArticles. Paginated (server-fixed page size).',
  errorPrefix: 'Failed to list knowledge base categories',
  fetch: (client, page) => client.listKnowledgeBaseCategories({ page }),
  format: formatKnowledgeCategoryList,
});

peopleForceServer.addTool({
  name: 'listKnowledgeBaseArticles',
  annotations: { readOnlyHint: true },
  description:
    'Lists Knowledge Base ("Learning") articles within a category (title, category, author, timestamps). Needs a `categoryId` from listKnowledgeBaseCategories. Paginated.',
  parameters: z.object({
    categoryId: z.union([z.string(), z.number()]).describe('The knowledge base category ID (from listKnowledgeBaseCategories).'),
    page: z.number().int().min(1).optional().default(1).describe('Page number (1-based). Server-fixed page size.'),
  }),
  execute: (args, { log, session }) =>
    runPeopleForceGuarded({
      tool: 'listKnowledgeBaseArticles', errorPrefix: 'Failed to list knowledge base articles', session, log, args,
      call: (client) => {
        log.info(`Listing PeopleForce knowledge base articles for category ${args.categoryId} (page=${args.page})`);
        return client.listKnowledgeBaseArticles({ categoryId: args.categoryId, page: args.page });
      },
      format: (res) => {
        return formatKnowledgeArticleList(res.data ?? [], res.metadata?.pagination);
      },
    }),
});

// === Employee custom tables ===

addPaginatedListTool({
  name: 'listEmployeeTables',
  description:
    'Lists PeopleForce employee custom tables (repeating-row profile sections, e.g. "Dev Sprint participation") with their columns and — critically — each table\'s `internal_name`, which getEmployeeTable needs. Server-fixed page size.',
  errorPrefix: 'Failed to list employee tables',
  fetch: (client, page) => client.listEmployeeTables({ page }),
  format: formatEmployeeTableList,
});

peopleForceServer.addTool({
  name: 'getEmployeeTable',
  annotations: { readOnlyHint: true },
  description:
    'Retrieves the row-level data of one custom table for a specific employee — e.g. an employee\'s "Dev Sprint participation" rows (each row\'s columns and values). Needs the employee ID and the table\'s `internalName` (from listEmployeeTables).',
  parameters: z.object({
    employeeId: z.union([z.string(), z.number()]).describe('The PeopleForce employee ID.'),
    tableInternalName: z.string().describe('The table\'s internal_name — get the exact value from listEmployeeTables (it is a system-generated slug, often unrelated to the display name; do not guess it).'),
  }),
  execute: (args, { log, session }) =>
    runPeopleForceGuarded({
      tool: 'getEmployeeTable', errorPrefix: 'Failed to fetch employee table', session, log, args,
      call: async (client, guard) => {
        log.info(`Fetching PeopleForce table ${args.tableInternalName} for employee ${args.employeeId}`);
        const table = await client.getEmployeeTable(args.employeeId, args.tableInternalName);
        // Cell keys are slugs; the hide rules act on the column display names.
        return table && typeof table === 'object' ? redactEmployeeTable(client, guard, args.tableInternalName, table) : table;
      },
      format: (data) => {
        if (!data || typeof data !== 'object') throw new UserError('Employee table not found.');
        return formatEmployeeTable(data);
      },
    }),
});

peopleForceServer.addTool({
  name: 'getKnowledgeBaseArticle',
  annotations: { readOnlyHint: true },
  description: 'Retrieves a single Knowledge Base ("Learning") article by ID, including its full body text.',
  parameters: z.object({
    articleId: z.union([z.string(), z.number()]).describe('The knowledge base article ID.'),
  }),
  execute: (args, { log, session }) =>
    runPeopleForceGuarded({
      tool: 'getKnowledgeBaseArticle', errorPrefix: 'Failed to fetch knowledge base article', session, log, args,
      call: (client) => {
        log.info(`Fetching PeopleForce knowledge base article ${args.articleId}`);
        return client.getKnowledgeBaseArticle(args.articleId);
      },
      format: (res) => {
        if (!res?.data) throw new UserError('Knowledge base article not found.');
        return formatKnowledgeArticle(res.data);
      },
    }),
});

// ===========================================================================
// Recruitment (v3 API)
// ---------------------------------------------------------------------------
// These endpoints live on the v3 base (…/api/public/v3/recruitment), derived
// from the v2 base by PeopleForceClient. PeopleForce does not publish response
// schemas, so formatters render known fields and fall back to a JSON dump;
// field-name drift is corrected on first live use.
//
// Feedback note: the public API exposes candidate NOTES but NO scorecard /
// test-result / interview endpoint — technical-assessment feedback surfaces
// through notes (and whatever is inlined on candidate/application payloads).
// ===========================================================================

// === Vacancies ===

peopleForceServer.addTool({
  name: 'listVacancies',
  annotations: { readOnlyHint: true },
  description:
    'Lists recruitment vacancies (job openings). Filter by `status` (drafting, opened, closed, held, cancelled, archived) and/or `tagIds`. Paginated (server-fixed page size). Use this to find the vacancy a candidate pipeline belongs to.',
  parameters: z.object({
    page: z.number().int().min(1).optional().default(1).describe('Page number (1-based).'),
    status: z.array(z.string()).optional().describe('Filter by one or more statuses: drafting, opened, closed, held, cancelled, archived.'),
    tagIds: z.array(z.union([z.string(), z.number()])).optional().describe('Filter by one or more vacancy tag IDs.'),
  }),
  execute: (args, { log, session }) =>
    runPeopleForceGuarded({
      tool: 'listVacancies', errorPrefix: 'Failed to list vacancies', session, log, args,
      call: (client) => {
        log.info(`Listing PeopleForce vacancies (page=${args.page})`);
        return client.listVacancies({ page: args.page, status: args.status, tagIds: args.tagIds });
      },
      format: (res) => {
        return formatVacancyList(res.data ?? [], res.metadata?.pagination);
      },
    }),
});

peopleForceServer.addTool({
  name: 'getVacancy',
  annotations: { readOnlyHint: true },
  description:
    'Retrieves a single recruitment vacancy by ID, including its internal job description and pipeline stages. Use the description to match a candidate against the role.',
  parameters: z.object({
    vacancyId: z.union([z.string(), z.number()]).describe('The vacancy ID (from listVacancies).'),
  }),
  execute: (args, { log, session }) =>
    runPeopleForceGuarded({
      tool: 'getVacancy', errorPrefix: 'Failed to fetch vacancy', session, log, args,
      call: (client) => {
        log.info(`Fetching PeopleForce vacancy ${args.vacancyId}`);
        return client.getVacancy(args.vacancyId);
      },
      format: (res) => {
        if (!res?.data) throw new UserError('Vacancy not found.');
        return formatVacancy(res.data);
      },
    }),
});

addPaginatedListTool({
  name: 'listRecruitmentPipelines',
  description:
    'Lists recruitment pipelines and their stage definitions (with stage IDs). Call this to find the `pipelineStageId` needed for listCandidates or moveVacancyApplication.',
  errorPrefix: 'Failed to list recruitment pipelines',
  fetch: (client, page) => client.listRecruitmentPipelines({ page }),
  format: formatPipelineList,
});

// === Candidates ===

peopleForceServer.addTool({
  name: 'listCandidates',
  annotations: { readOnlyHint: true },
  description:
    'Lists recruitment candidates. Filter by `vacancyIds` (candidates applied to those vacancies), `pipelineStageId` (candidates at a stage), `skills` (stack), `email`, and created/updated date ranges (YYYY-MM-DD or ISO). This is the entry point for pulling a role\'s pipeline excerpt.',
  parameters: z.object({
    page: z.number().int().min(1).optional().default(1).describe('Page number (1-based).'),
    vacancyIds: z.array(z.union([z.string(), z.number()])).optional().describe('Filter to candidates on these vacancy IDs.'),
    pipelineStageId: z.union([z.string(), z.number()]).optional().describe('Filter to candidates at this pipeline stage ID (from listRecruitmentPipelines).'),
    skills: z.array(z.string()).optional().describe('Filter by skill names (stack), e.g. ["React","Node.js"].'),
    email: z.string().optional().describe('Match a candidate by email address.'),
    createdAtGte: z.string().optional().describe('Only candidates created on/after this date (YYYY-MM-DD or ISO).'),
    createdAtLte: z.string().optional().describe('Only candidates created on/before this date.'),
    updatedAtGte: z.string().optional().describe('Only candidates updated on/after this date.'),
    updatedAtLte: z.string().optional().describe('Only candidates updated on/before this date.'),
  }),
  execute: (args, { log, session }) =>
    runPeopleForceGuarded({
      tool: 'listCandidates', errorPrefix: 'Failed to list candidates', session, log, args,
      call: (client) => {
        log.info(`Listing PeopleForce candidates (page=${args.page})`);
        return client.listCandidates({
          page: args.page,
          vacancyIds: args.vacancyIds,
          pipelineStageId: args.pipelineStageId,
          skills: args.skills,
          email: args.email,
          createdAtGte: args.createdAtGte,
          createdAtLte: args.createdAtLte,
          updatedAtGte: args.updatedAtGte,
          updatedAtLte: args.updatedAtLte,
        });
      },
      format: (res) => {
        return formatCandidateList(res.data ?? [], res.metadata?.pagination);
      },
    }),
});

peopleForceServer.addTool({
  name: 'getCandidate',
  annotations: { readOnlyHint: true },
  description:
    'Retrieves a single recruitment candidate by ID: full profile (contact, location, source, skills, salary expectation, current stage/vacancy).',
  parameters: z.object({
    candidateId: z.union([z.string(), z.number()]).describe('The candidate ID.'),
  }),
  execute: (args, { log, session }) =>
    runPeopleForceGuarded({
      tool: 'getCandidate', errorPrefix: 'Failed to fetch candidate', session, log, args,
      call: (client) => {
        log.info(`Fetching PeopleForce candidate ${args.candidateId}`);
        return client.getCandidate(args.candidateId);
      },
      format: (res) => {
        if (!res?.data) throw new UserError('Candidate not found.');
        return formatCandidate(res.data);
      },
    }),
});

addCandidateScopedListTool({
  name: 'listCandidateNotes',
  description:
    'Lists recruiter notes on a candidate — the main place free-text feedback (including technical-assessment comments) is recorded. The public API has no separate scorecard/test-result endpoint.',
  errorPrefix: 'Failed to list candidate notes',
  fetch: (client, id) => client.listCandidateNotes(id),
  format: formatCandidateNotes,
});

addCandidateScopedListTool({
  name: 'listCandidateExperiences',
  description: 'Lists a candidate\'s work experience entries (company, role, dates) — used to assess years/stack.',
  errorPrefix: 'Failed to list candidate experiences',
  fetch: (client, id) => client.listCandidateExperiences(id),
  format: formatCandidateExperiences,
});

addCandidateScopedListTool({
  name: 'listCandidateEducations',
  description: 'Lists a candidate\'s education entries (institution, degree, field, dates).',
  errorPrefix: 'Failed to list candidate educations',
  fetch: (client, id) => client.listCandidateEducations(id),
  format: formatCandidateEducations,
});

peopleForceServer.addTool({
  name: 'listCandidateMovements',
  annotations: { readOnlyHint: true },
  description:
    'Lists candidate pipeline movements (stage transitions) across recruitment — the history of who moved where and when. Paginated.',
  parameters: z.object({
    page: z.number().int().min(1).optional().default(1).describe('Page number (1-based).'),
  }),
  execute: (args, { log, session }) =>
    runPeopleForceGuarded({
      tool: 'listCandidateMovements', errorPrefix: 'Failed to list candidate movements', session, log, args,
      call: (client) => {
        log.info(`Listing PeopleForce candidate movements (page=${args.page})`);
        return client.listCandidateMovements({ page: args.page });
      },
      format: (res) => {
        return formatMovementList(res.data ?? [], res.metadata?.pagination);
      },
    }),
});

// === Applications ===

peopleForceServer.addTool({
  name: 'listVacancyApplications',
  annotations: { readOnlyHint: true },
  description:
    'Lists the applications (candidates) on a specific vacancy with their current pipeline stage — i.e. the vacancy\'s pipeline excerpt. Paginated.',
  parameters: z.object({
    vacancyId: z.union([z.string(), z.number()]).describe('The vacancy ID (from listVacancies).'),
    page: z.number().int().min(1).optional().default(1).describe('Page number (1-based).'),
  }),
  execute: (args, { log, session }) =>
    runPeopleForceGuarded({
      tool: 'listVacancyApplications', errorPrefix: 'Failed to list vacancy applications', session, log, args,
      call: (client) => {
        log.info(`Listing applications for vacancy ${args.vacancyId} (page=${args.page})`);
        return client.listVacancyApplications({ vacancyId: args.vacancyId, page: args.page });
      },
      format: (res) => {
        return formatApplicationList(res.data ?? [], res.metadata?.pagination);
      },
    }),
});

peopleForceServer.addTool({
  name: 'getVacancyApplication',
  annotations: { readOnlyHint: true },
  description: 'Retrieves a single vacancy application by vacancy ID + application ID (candidate, current stage, disqualification).',
  parameters: z.object({
    vacancyId: z.union([z.string(), z.number()]).describe('The vacancy ID.'),
    applicationId: z.union([z.string(), z.number()]).describe('The application ID (from listVacancyApplications).'),
  }),
  execute: (args, { log, session }) =>
    runPeopleForceGuarded({
      tool: 'getVacancyApplication', errorPrefix: 'Failed to fetch vacancy application', session, log, args,
      call: (client) => {
        log.info(`Fetching application ${args.applicationId} on vacancy ${args.vacancyId}`);
        return client.getVacancyApplication({ vacancyId: args.vacancyId, applicationId: args.applicationId });
      },
      format: (res) => {
        if (!res?.data) throw new UserError('Vacancy application not found.');
        return formatApplicationList([res.data]);
      },
    }),
});

// === Support / lookups ===

addPaginatedListTool({
  name: 'listDisqualifyReasons',
  description:
    'Lists recruitment disqualify reasons with their IDs. Call this to find the `disqualifyReasonId` needed for disqualifyVacancyApplication.',
  errorPrefix: 'Failed to list disqualify reasons',
  fetch: (client, page) => client.listDisqualifyReasons({ page }),
  format: (data, p) => formatNamedList('Disqualify Reasons', data, p),
});

addPaginatedListTool({
  name: 'listRecruitmentSources',
  description: 'Lists recruitment sources (where candidates came from) with their IDs.',
  errorPrefix: 'Failed to list recruitment sources',
  fetch: (client, page) => client.listRecruitmentSources({ page }),
  format: (data, p) => formatNamedList('Recruitment Sources', data, p),
});

// === Dossier (bundled read for AI assessment) ===

peopleForceServer.addTool({
  name: 'getCandidateDossier',
  annotations: { readOnlyHint: true },
  description:
    'Assembles a single candidate dossier for assessment: profile + recruiter notes + work experience + education, plus the current application/stage when `vacancyId` is given. One call to gather everything the AI needs to evaluate a candidate against a role. Best-effort: parts that fail to load are noted, not fatal.',
  parameters: z.object({
    candidateId: z.union([z.string(), z.number()]).describe('The candidate ID.'),
    vacancyId: z.union([z.string(), z.number()]).optional().describe('Optional vacancy ID to also resolve the candidate\'s application + current stage on that vacancy.'),
  }),
  execute: (args, { log, session }) =>
    runPeopleForceGuarded({
      tool: 'getCandidateDossier', errorPrefix: 'Failed to build candidate dossier', session, log, args,
      call: (client) => {
        log.info(`Building dossier for candidate ${args.candidateId}${args.vacancyId ? ` on vacancy ${args.vacancyId}` : ''}`);
        return client.getCandidateDossier({ candidateId: args.candidateId, vacancyId: args.vacancyId });
      },
      format: (dossier) => {
        return formatCandidateDossier(dossier);
      },
    }),
});

// === Careers API (published job descriptions) ===

peopleForceServer.addTool({
  name: 'getPublishedJobDescription',
  annotations: { readOnlyHint: true },
  description:
    'Fetches the canonical public job description for a vacancy from the PeopleForce Careers API. Use this to get the exact JD text posted on your careers site for matching. Note: some tenants gate the Careers API behind a separate career-site token — if this returns not-authorized, use getVacancy\'s description instead.',
  parameters: z.object({
    vacancyId: z.union([z.string(), z.number()]).describe('The public careers vacancy ID.'),
  }),
  execute: (args, { log, session }) =>
    runPeopleForceGuarded({
      tool: 'getPublishedJobDescription', errorPrefix: 'Failed to fetch published job description', session, log, args,
      call: (client) => {
        log.info(`Fetching published JD for vacancy ${args.vacancyId}`);
        return client.getPublishedVacancy(args.vacancyId);
      },
      format: (res) => {
        return formatPublishedVacancy(res);
      },
    }),
});

// === Write actions ===

peopleForceServer.addTool({
  name: 'moveVacancyApplication',
  annotations: { readOnlyHint: false },
  description:
    'Moves a candidate\'s vacancy application to a different pipeline stage. Needs the vacancy ID, application ID, and target `pipelineStageId` (from listRecruitmentPipelines or getVacancy).',
  parameters: moveVacancyApplicationSchema,
  execute: (args, { log, session }) =>
    runPeopleForceGuarded({
      tool: 'moveVacancyApplication', errorPrefix: 'Failed to move vacancy application', session, log, args,
      call: (client) => {
        log.info(`Moving application ${args.applicationId} on vacancy ${args.vacancyId} to stage ${args.pipelineStageId}`);
        return client.moveVacancyApplication({
          vacancyId: args.vacancyId,
          applicationId: args.applicationId,
          pipelineStageId: args.pipelineStageId,
          performAutomations: args.performAutomations,
        });
      },
      format: (_res) => {
        return `Moved application ${args.applicationId} to pipeline stage ${args.pipelineStageId}.`;
      },
    }),
});

peopleForceServer.addTool({
  name: 'disqualifyVacancyApplication',
  annotations: { readOnlyHint: false },
  description:
    'Disqualifies a vacancy application with a reason. Needs the vacancy ID, application ID (from listVacancyApplications), and a `disqualifyReasonId` (from listDisqualifyReasons); an optional comment is recorded.',
  parameters: disqualifyVacancyApplicationSchema,
  execute: (args, { log, session }) =>
    runPeopleForceGuarded({
      tool: 'disqualifyVacancyApplication', errorPrefix: 'Failed to disqualify vacancy application', session, log, args,
      call: (client) => {
        log.info(`Disqualifying application ${args.applicationId} on vacancy ${args.vacancyId} (reason ${args.disqualifyReasonId})`);
        return client.disqualifyVacancyApplication({
          vacancyId: args.vacancyId,
          applicationId: args.applicationId,
          disqualifyReasonId: args.disqualifyReasonId,
          comment: args.comment,
        });
      },
      format: (_res) => {
        return `Disqualified application ${args.applicationId}.`;
      },
    }),
});

peopleForceServer.addTool({
  name: 'addCandidateNote',
  annotations: { readOnlyHint: false },
  description:
    'Adds a note to a candidate — e.g. to record the AI\'s assessment or interview feedback back into PeopleForce. The note appears on the candidate card.',
  parameters: addCandidateNoteSchema,
  execute: (args, { log, session }) =>
    runPeopleForceGuarded({
      tool: 'addCandidateNote', errorPrefix: 'Failed to add candidate note', session, log, args,
      call: (client) => {
        log.info(`Adding note to candidate ${args.candidateId}`);
        return client.addCandidateNote({ candidateId: args.candidateId, body: args.body });
      },
      format: (_res) => {
        return `Note added to candidate ${args.candidateId}.`;
      },
    }),
});

// Drives the real PeopleForce v3 and v4 tool handlers with a fake upstream and
// injected access rules: every registered tool is classified, an unreadable
// rule store refuses every tool, read-only refuses every write, the allowlist
// filters lists (saying how many were hidden) and refuses hidden records, and
// the hide rules strip keys from what the tools print.
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

type Tool = { name: string; execute: (...a: any[]) => any; parameters?: any; annotations?: any };
const v3Tools = new Map<string, Tool>();
const v4Tools = new Map<string, Tool>();
const FastMCPModule = await import('fastmcp');
const origAddTool = FastMCPModule.FastMCP.prototype.addTool;
let sink = v3Tools;
FastMCPModule.FastMCP.prototype.addTool = function (tool: any) {
  sink.set(tool.name, tool);
  return origAddTool.call(this, tool);
};
await import('../../peopleforce/server.js');
sink = v4Tools;
await import('../../peopleforce-v4/server.js');
FastMCPModule.FastMCP.prototype.addTool = origAddTool;

const { AccessRuleDenied, requireRules } = await import('../../accessRules/core.js');
const { clearPeopleForceRulesCache, setPeopleForceRulesLoaderForTests } = await import('../../peopleforce/accessRules.js');
const { PEOPLEFORCE_TOOL_POLICIES, PEOPLEFORCE_WRITE_TOOLS } = await import('../../peopleforce/rulesOps.js');
const { PEOPLEFORCE_V4_TOOL_POLICIES, PEOPLEFORCE_V4_WRITE_TOOLS } = await import('../../peopleforce-v4/rulesOps.js');
const { REST_CATALOG } = await import('../../restCatalog.js');

// ---------------------------------------------------------------------------
// Fake upstream
// ---------------------------------------------------------------------------

const EMP1 = {
  id: 1, full_name: 'Ann Eng', email: 'ann@corp.example', personal_email: 'ann@home.example', mobile_number: '+380 1',
  work_phone_number: '+380 2', date_of_birth: '1990-01-01', department: { id: 10, name: 'Engineering' },
  custom_fields: [{ name: 'Salary band', value: 'B3' }, { name: 'Dev Sprint', value: 'yes' }],
};
const EMP2 = { id: 2, full_name: 'Bob Sales', email: 'bob@corp.example', department: { id: 20, name: 'Sales' } };
const PERSON1 = { ...EMP1, gender: { id: 1, name: 'F' } };

type Call = { method: string; path: string };
let calls: Call[] = [];

function respond(path: string): unknown {
  // v3 (…/api/public/v2|v3/…) and v4 (…/api/v4/…) share the fake.
  const p = path.replace(/^\/api\/(public\/v[23]|v4)/, '');
  const list = (data: unknown[]) => ({ data, metadata: { pagination: { page: 1, pages: 1 }, page: 1, total_pages: 1 } });
  if (p === '/departments') return list([{ id: 10, name: 'Engineering' }, { id: 20, name: 'Sales' }]);
  if (p === '/employees' || p === '/people') return list([EMP1, EMP2]);
  if (p === '/employees/1') return { data: EMP1 };
  if (p === '/employees/2') return { data: EMP2 };
  if (p === '/people/1') return PERSON1;
  if (p === '/people/2') return EMP2;
  if (p === '/leave_requests') return list([{ id: 100, employee_id: 1 }, { id: 101, employee_id: 2 }, { id: 102, employee_id: 2 }]);
  if (p === '/leave_requests/101') return { data: { id: 101, employee_id: 2 } };
  if (p === '/locations') return list([{ id: 1, name: 'HQ', address: '1 Office Park' }]);
  if (p === '/recruitment/candidates/5') return { data: { id: 5, full_name: 'Cand', email: 'cand@x.example', desired_salary: 5000, phone_numbers: ['+1'] } };
  if (p === '/employee_tables') {
    return list([{ EmployeeTable: { name: 'Sprints', internal_name: 't_sprint', columns: [
      { name: 'Sprint', internal_name: 'c1' }, { name: 'Bonus paid', internal_name: 'c2' }] } }]);
  }
  if (p === '/employees/1/tables/t_sprint') return { data: { name: 'Sprints', rows: [{ id: 1, columns: { c1: 'S1', c2: '500 EUR' } }] } };
  if (p === '/birthdays') return list([EMP1]);
  if (/^\/employees\/\d+\/(emergency_contacts|documents|leave_balances|salaries)$/.test(p)) return list([]);
  return list([]);
}

const realFetch = globalThis.fetch;
let savedComp: string | undefined;
beforeEach(() => {
  calls = [];
  clearPeopleForceRulesCache();
  savedComp = process.env.PEOPLEFORCE_COMPENSATION_EMAILS;
  process.env.PEOPLEFORCE_COMPENSATION_EMAILS = 'hr@example.com';
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = new URL(String(input));
    calls.push({ method: init.method ?? 'GET', path: url.pathname });
    return new Response(JSON.stringify(respond(url.pathname)), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof globalThis.fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  setPeopleForceRulesLoaderForTests(null);
  if (savedComp === undefined) delete process.env.PEOPLEFORCE_COMPENSATION_EMAILS;
  else process.env.PEOPLEFORCE_COMPENSATION_EMAILS = savedComp;
});

const log = { info() {}, error() {}, warn() {}, debug() {} };
const sess3: any = { instanceId: 'pf-1', email: 'hr@example.com', peopleForceAccessToken: 'k', peopleForceBaseUrl: 'https://x.example.com/api/public/v2' };
const sess4: any = { instanceId: 'pf4-1', email: 'hr@example.com', peopleForceV4AccessToken: 'k', peopleForceV4BaseUrl: 'https://x.example.com/api/v4' };

function useRules(rules: Record<string, unknown> | undefined) {
  setPeopleForceRulesLoaderForTests(async () => rules as any);
}
function useUnreadableStore() {
  setPeopleForceRulesLoaderForTests(async (_id, label) => requireRules({ status: 'unavailable', detail: 'db down' }, label) as any);
}

/** Arguments that satisfy any tool's schema, built from its required keys. */
const SAMPLE: Record<string, unknown> = {
  employeeId: 1, personId: 1, id: 1, candidateId: 5, vacancyId: 7, applicationId: 8, pipelineStageId: 9,
  disqualifyReasonId: 3, body: 'note', leaveTypeId: 4, startsOn: '2026-01-01', endsOn: '2026-01-02',
  from: '2026-01-01', to: '2026-01-31', articleId: 1, categoryId: 1, tableInternalName: 't_sprint',
  leaveRequestId: 101, salaryId: 1, name: 'X', firstName: 'A', lastName: 'B',
};
function argsFor(tool: Tool): Record<string, unknown> {
  const schema = tool.parameters;
  const shape = schema?.shape ?? schema?._def?.schema?.shape ?? {};
  const args: Record<string, unknown> = {};
  for (const [k, s] of Object.entries<any>(shape)) {
    if (!s.isOptional() && SAMPLE[k] !== undefined) args[k] = SAMPLE[k];
  }
  if (tool.name === 'updatePerson') args.firstName = 'A';
  return args;
}
function call(tools: Map<string, Tool>, name: string, args: Record<string, unknown>, session: any): Promise<string> {
  const t = tools.get(name);
  assert.ok(t, `${name} not registered`);
  return t!.execute(t!.parameters ? t!.parameters.parse(args) : args, { log, session });
}
const isDenied = (reason: string) => (e: any) => e instanceof AccessRuleDenied && e.reason === reason;

const SERVERS = [
  { label: 'v3', tools: v3Tools, policies: PEOPLEFORCE_TOOL_POLICIES, writes: PEOPLEFORCE_WRITE_TOOLS, session: sess3 },
  { label: 'v4', tools: v4Tools, policies: PEOPLEFORCE_V4_TOOL_POLICIES, writes: PEOPLEFORCE_V4_WRITE_TOOLS, session: sess4 },
];

// ---------------------------------------------------------------------------

describe('classification', () => {
  for (const s of SERVERS) {
    test(`${s.label}: every registered tool has a policy, and every policy names a registered tool`, () => {
      const registered = [...s.tools.keys()].sort();
      assert.deepEqual(Object.keys(s.policies).sort(), registered);
    });

    test(`${s.label}: every read decides its department scope; every write is a write`, () => {
      for (const [name, p] of Object.entries(s.policies)) {
        if (p.access === 'exempt') continue;
        const decisions = [p.employeeArg, p.rows, p.item, p.unscoped, p.orgWideWrite].filter(Boolean).length;
        assert.ok(decisions >= 1, `${name} has no department-scope decision`);
        const hint = s.tools.get(name)?.annotations?.readOnlyHint;
        if (p.access === 'write') assert.notEqual(hint, true, `${name} is a write but marked readOnlyHint`);
        else assert.equal(hint, true, `${name} is a read but not marked readOnlyHint`);
      }
    });
  }

  test('every PeopleForce REST catalog entry runs under a v3 policy', () => {
    const entries = REST_CATALOG.filter((e: any) => e.service === 'peopleforce');
    assert.ok(entries.length >= 50);
    for (const e of entries as any[]) {
      assert.ok(PEOPLEFORCE_TOOL_POLICIES[e.mcpToolName], `${e.method} ${e.path} (${e.mcpToolName}) has no policy`);
    }
  });
});

describe('an unreadable rule store refuses every tool before any upstream call', () => {
  for (const s of SERVERS) {
    test(s.label, async () => {
      useUnreadableStore();
      for (const [name, tool] of s.tools) {
        if (s.policies[name]?.access === 'exempt') continue;
        calls = [];
        await assert.rejects(call(s.tools, name, argsFor(tool), s.session), isDenied('rules-unavailable'), name);
        assert.deepEqual(calls, [], `${name} reached PeopleForce`);
      }
    });
  }
});

describe('read-only refuses every write before any upstream call', () => {
  for (const s of SERVERS) {
    test(s.label, async () => {
      useRules({ readOnly: true });
      assert.ok(s.writes.length > 0);
      for (const name of s.writes) {
        calls = [];
        await assert.rejects(call(s.tools, name, argsFor(s.tools.get(name)!), s.session), isDenied('read-only'), name);
        assert.deepEqual(calls, [], `${name} reached PeopleForce`);
      }
    });
  }

  test('reads still work under read-only', async () => {
    useRules({ readOnly: true });
    assert.match(await call(v3Tools, 'getEmployee', { employeeId: 1 }, sess3), /Ann Eng/);
  });
});

describe('allowed departments (v3)', () => {
  test('listEmployees keeps allowed employees and says how many were hidden', async () => {
    useRules({ allowedDepartments: ['engineering'] });
    const out = await call(v3Tools, 'listEmployees', {}, sess3);
    assert.match(out, /Ann Eng/);
    assert.doesNotMatch(out, /Bob Sales/);
    assert.match(out, /1 result on this page was hidden by this connection's access rules/);
  });

  test('a fully hidden page is not reported as "nothing found" alone', async () => {
    useRules({ allowedDepartments: ['20'] });
    const out = await call(v3Tools, 'listLeaveRequests', {}, sess3);
    assert.match(out, /1 result on this page was hidden/);
    useRules({ allowedDepartments: ['Engineering'] });
    clearPeopleForceRulesCache();
    const out2 = await call(v3Tools, 'listLeaveRequests', {}, sess3);
    assert.match(out2, /2 results on this page were hidden/);
  });

  test('an employee outside is refused; inside works', async () => {
    useRules({ allowedDepartments: ['Engineering'] });
    await assert.rejects(call(v3Tools, 'getEmployee', { employeeId: 2 }, sess3), isDenied('hidden'));
    await assert.rejects(call(v3Tools, 'listEmployeeLeaveBalances', { employeeId: 2 }, sess3), isDenied('hidden'));
    await assert.rejects(call(v3Tools, 'getLeaveRequest', { leaveRequestId: 101 }, sess3), isDenied('hidden'));
    assert.match(await call(v3Tools, 'getEmployee', { employeeId: 1 }, sess3), /Ann Eng/);
  });

  test('departments list shows only allowed departments', async () => {
    useRules({ allowedDepartments: ['Sales'] });
    const out = await call(v3Tools, 'listDepartments', {}, sess3);
    assert.match(out, /Sales/);
    assert.doesNotMatch(out, /Engineering/);
    assert.match(out, /1 result on this page was hidden/);
  });

  test('a leave request for a hidden employee is refused before the POST', async () => {
    useRules({ allowedDepartments: ['Engineering'] });
    // Inside the allowlist the POST goes out.
    await call(v3Tools, 'createLeaveRequest', argsFor(v3Tools.get('createLeaveRequest')!), sess3);
    assert.ok(calls.some(c => c.method === 'POST'));
    calls = [];
    await assert.rejects(call(v3Tools, 'createLeaveRequest', { ...argsFor(v3Tools.get('createLeaveRequest')!), employeeId: 2 }, sess3), isDenied('hidden'));
    assert.ok(!calls.some(c => c.method === 'POST'), 'no POST for a hidden employee');
  });

  test('an entry that matches no department refuses and names it', async () => {
    useRules({ allowedDepartments: ['Engineering', 'Ghost Dept'] });
    await assert.rejects(call(v3Tools, 'listEmployees', {}, sess3), (e: any) => e instanceof AccessRuleDenied && /"Ghost Dept"/.test(e.message));
  });

  test('recruitment is not department-scoped', async () => {
    useRules({ allowedDepartments: ['Engineering'] });
    assert.match(await call(v3Tools, 'getCandidate', { candidateId: 5 }, sess3), /Cand/);
  });
});

describe('hide rules (v3)', () => {
  test('hidePersonalFields strips personal data from getEmployee and keeps work data', async () => {
    useRules({ hidePersonalFields: true });
    const out = await call(v3Tools, 'getEmployee', { employeeId: 1 }, sess3);
    assert.doesNotMatch(out, /ann@home\.example|1990-01-01|\+380 1/);
    assert.match(out, /ann@corp\.example/);
    assert.match(out, /\+380 2/);
    assert.match(out, /Engineering/);
  });

  test('hidePersonalFields refuses emergency contacts and documents; locations keep office addresses', async () => {
    useRules({ hidePersonalFields: true });
    await assert.rejects(call(v3Tools, 'listEmployeeEmergencyContacts', { employeeId: 1 }, sess3), AccessRuleDenied);
    await assert.rejects(call(v3Tools, 'listEmployeeDocuments', { employeeId: 1 }, sess3), AccessRuleDenied);
    assert.match(await call(v3Tools, 'listLocations', {}, sess3), /1 Office Park/);
  });

  test('hideSalaries refuses the salaries tool and strips pay from other answers', async () => {
    useRules({ hideSalaries: true });
    calls = [];
    await assert.rejects(call(v3Tools, 'listEmployeeSalaries', { employeeId: 1 }, sess3), (e: any) => /Hide salaries/.test(e.message));
    assert.deepEqual(calls, []);
    const emp = await call(v3Tools, 'getEmployee', { employeeId: 1 }, sess3);
    assert.doesNotMatch(emp, /Salary band|B3/);
    assert.match(emp, /Dev Sprint/);
    const cand = await call(v3Tools, 'getCandidate', { candidateId: 5 }, sess3);
    assert.doesNotMatch(cand, /5000/);
  });

  test('hideSalaries removes pay-named custom table columns', async () => {
    useRules({ hideSalaries: true });
    const out = await call(v3Tools, 'getEmployeeTable', { employeeId: 1, tableInternalName: 't_sprint' }, sess3);
    assert.match(out, /S1/);
    assert.doesNotMatch(out, /500 EUR/);
  });
});

describe('v4', () => {
  test('getPerson: personal fields hidden by rules are named as such, not as withheld by the role', async () => {
    useRules({ hidePersonalFields: true });
    const out = await call(v4Tools, 'getPerson', { id: 1 }, sess4);
    assert.doesNotMatch(out, /ann@home\.example|1990-01-01/);
    assert.match(out, /Hidden by this connection's access rules: .*date_of_birth/);
    assert.doesNotMatch(out, /Not returned by v4 for this person: .*date_of_birth/);
  });

  test('listBirthdays is refused under hidePersonalFields', async () => {
    useRules({ hidePersonalFields: true });
    await assert.rejects(call(v4Tools, 'listBirthdays', {}, sess4), AccessRuleDenied);
  });

  test('listPeople is filtered by department; a hidden person is refused', async () => {
    useRules({ allowedDepartments: ['Engineering'] });
    const out = await call(v4Tools, 'listPeople', {}, sess4);
    assert.match(out, /Ann Eng/);
    assert.doesNotMatch(out, /Bob Sales/);
    assert.match(out, /hidden by this connection's access rules/);
    await assert.rejects(call(v4Tools, 'getPerson', { id: 2 }, sess4), isDenied('hidden'));
    await assert.rejects(call(v4Tools, 'updatePerson', { id: 2, firstName: 'Z' }, sess4), isDenied('hidden'));
  });

  test('org-wide writes are refused under an allowlist, before any write', async () => {
    useRules({ allowedDepartments: ['Engineering'] });
    calls = [];
    await assert.rejects(call(v4Tools, 'createDepartment', { name: 'New' }, sess4), isDenied('not-allowed'));
    await assert.rejects(call(v4Tools, 'createPerson', { firstName: 'A', lastName: 'B' }, sess4), isDenied('not-allowed'));
    assert.ok(!calls.some(c => c.method !== 'GET'));
  });

  test('salary tools are refused under hideSalaries', async () => {
    useRules({ hideSalaries: true });
    await assert.rejects(call(v4Tools, 'listPersonSalaries', { personId: 1 }, sess4), AccessRuleDenied);
    await assert.rejects(call(v4Tools, 'getPersonSalary', { personId: 1, salaryId: 1 }, sess4), AccessRuleDenied);
  });

  test('no rules stored: unrestricted', async () => {
    useRules(undefined);
    const out = await call(v4Tools, 'listPeople', {}, sess4);
    assert.match(out, /Bob Sales/);
    assert.doesNotMatch(out, /hidden by/);
  });
});

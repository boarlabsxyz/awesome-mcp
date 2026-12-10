// Pure rule logic shared by both PeopleForce connectors: which keys the hide
// rules strip (an explicit, tested list), how deep, what they leave alone,
// how department entries resolve, and what runGuarded refuses.
import { describe, test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { AccessRuleDenied } from '../../accessRules/core.js';
import {
  BANK_KEYS,
  PERSONAL_KEYS,
  SALARY_KEYS,
  PeopleForceGuard,
  appendHiddenNote,
  clearPeopleForceRulesCache,
  departmentRefVisible,
  isRuleHiddenKey,
  redactPayload,
  resolveAllowedDepartments,
  responseRedactor,
  runGuarded,
  strippedByRules,
  withHiddenCount,
  type PeopleForceAccessRules,
  type PeopleForceDirectory,
  type ToolPolicies,
} from '../../peopleforce/accessRules.js';

beforeEach(() => clearPeopleForceRulesCache());

describe('key lists', () => {
  test('the salary list names pay, compensation, bonus, payroll and bank keys', () => {
    for (const k of ['salary', 'base_salary', 'desired_salary', 'compensation', 'compensation_component', 'pay_rate',
      'pay_schedule', 'payroll', 'bonus', 'bank_account', 'iban', 'payment_details']) {
      assert.ok((SALARY_KEYS as readonly string[]).includes(k), `${k} should be a salary key`);
    }
  });

  test('the personal list names birth, address, personal contact, IDs, emergency contacts and demographics', () => {
    for (const k of ['date_of_birth', 'birthday', 'age', 'home_address', 'personal_email', 'mobile_number', 'phone_numbers',
      'national_id', 'ssn', 'tax_id', 'passport', 'id_documents', 'emergency_contacts', 'gender', 'marital_status',
      'nationality', 'iban']) {
      assert.ok((PERSONAL_KEYS as readonly string[]).includes(k), `${k} should be a personal key`);
    }
  });

  test('bank details are in both lists', () => {
    for (const k of BANK_KEYS) {
      assert.ok((SALARY_KEYS as readonly string[]).includes(k));
      assert.ok((PERSONAL_KEYS as readonly string[]).includes(k));
    }
  });

  test('work data is never on the personal list', () => {
    for (const k of ['email', 'work_phone_number', 'position', 'department', 'reporting_to', 'job_level', 'location', 'full_name', 'hired_on']) {
      assert.equal(isRuleHiddenKey(k, { hidePersonalFields: true }), false, `${k} must stay`);
    }
  });

  test('leave amounts, leave allowances and department trees are not pay', () => {
    for (const k of ['amount', 'allowance', 'children', 'balance', 'currency_code']) {
      assert.equal(isRuleHiddenKey(k, { hideSalaries: true }), false, `${k} must stay`);
    }
  });

  test('compound keys are caught by pattern', () => {
    assert.equal(isRuleHiddenKey('salary_effective_on', { hideSalaries: true }), true);
    assert.equal(isRuleHiddenKey('passport_expires_on', { hidePersonalFields: true }), true);
    assert.equal(isRuleHiddenKey('Date_Of_Birth', { hidePersonalFields: true }), true, 'case-insensitive');
  });
});

describe('redactPayload', () => {
  const employee = {
    id: 1,
    email: 'ann@corp.example',
    personal_email: 'ann@home.example',
    mobile_number: '+1',
    work_phone_number: '+2',
    date_of_birth: '1990-01-01',
    department: { id: 10, name: 'Engineering' },
    location: { id: 3, name: 'HQ', address: '1 Office Park' },
    salary: { amount: '1000' },
    custom_fields: [
      { name: 'Salary band', value: 'B3' },
      { name: 'Home address', value: '5 Elm' },
      { name: 'Dev Sprint', value: 'yes' },
    ],
    nested: { deeper: [{ passport_number: 'X1', note: 'keep' }] },
  };

  test('is the identity with neither rule on', () => {
    assert.equal(redactPayload(employee, {}), employee);
  });

  test('hidePersonalFields strips personal keys at any depth, keeps work data and the office address', () => {
    const out: any = redactPayload({ data: [employee] }, { hidePersonalFields: true });
    const e = out.data[0];
    assert.equal(e.personal_email, undefined);
    assert.equal(e.mobile_number, undefined);
    assert.equal(e.date_of_birth, undefined);
    assert.equal(e.nested.deeper[0].passport_number, undefined);
    assert.equal(e.nested.deeper[0].note, 'keep');
    assert.equal(e.email, 'ann@corp.example');
    assert.equal(e.work_phone_number, '+2');
    assert.deepEqual(e.department, { id: 10, name: 'Engineering' });
    assert.equal(e.location.address, '1 Office Park', 'an office address is not a home address');
    assert.equal(e.salary.amount, '1000', 'pay is the other rule');
    assert.deepEqual(e.custom_fields.map((f: any) => f.name), ['Salary band', 'Dev Sprint']);
    assert.ok(strippedByRules(e).includes('date_of_birth'));
    assert.equal(JSON.stringify(e).includes('rulesStripped'), false, 'the marker never reaches JSON');
  });

  test('hideSalaries strips pay keys and pay-named custom fields (array and map shapes)', () => {
    const out: any = redactPayload(employee, { hideSalaries: true });
    assert.equal(out.salary, undefined);
    assert.deepEqual(out.custom_fields.map((f: any) => f.name), ['Home address', 'Dev Sprint']);
    const v4: any = redactPayload({ fields: { sal_x: { name: 'Base salary', value: 1 }, sprint: { name: 'Sprint', value: 2 } } }, { hideSalaries: true });
    assert.deepEqual(Object.keys(v4.fields), ['sprint']);
    const map: any = redactPayload({ custom_fields: { 'Bonus target': 5, Team: 'A' } }, { hideSalaries: true });
    assert.deepEqual(map.custom_fields, { Team: 'A' });
  });

  test('a locations list keeps addresses through responseRedactor', () => {
    const redact = responseRedactor({ hidePersonalFields: true })!;
    const out: any = redact({ data: [{ id: 1, address: '1 Office Park' }] }, '/locations');
    assert.equal(out.data[0].address, '1 Office Park');
    const person: any = redact({ data: { address: '5 Elm' } }, '/employees/1');
    assert.equal(person.data.address, undefined);
    assert.equal(responseRedactor({ readOnly: true }), undefined, 'no transform without a hide rule');
  });
});

describe('departments', () => {
  const departments = [{ id: 10, name: 'Engineering' }, { id: 20, name: 'Sales' }, { id: 30, name: 'Sales' }];

  test('entries match by ID or case-insensitive name; unmatched entries are reported', () => {
    const { resolved, unmatched } = resolveAllowedDepartments([' engineering ', '20', 'Nope'], departments);
    assert.deepEqual([...resolved.ids].sort(), ['10', '20']);
    assert.deepEqual(unmatched, ['Nope']);
  });

  test('a name matching two departments allows both', () => {
    const { resolved } = resolveAllowedDepartments(['sales'], departments);
    assert.deepEqual([...resolved.ids].sort(), ['20', '30']);
  });

  test('an ID decides over a name; no department is outside', () => {
    const { resolved } = resolveAllowedDepartments(['10'], departments);
    assert.equal(departmentRefVisible({ id: 10, name: 'x' }, resolved), true);
    assert.equal(departmentRefVisible({ id: 20, name: 'Engineering' }, resolved), false);
    assert.equal(departmentRefVisible({ name: 'engineering' }, resolved), true);
    assert.equal(departmentRefVisible('Engineering', resolved), true);
    assert.equal(departmentRefVisible(null, resolved), false);
    assert.equal(departmentRefVisible(undefined, resolved), false);
  });
});

function fakeDirectory(calls: string[]): PeopleForceDirectory {
  const people: Record<string, unknown> = { 1: { id: 10, name: 'Engineering' }, 2: { id: 20, name: 'Sales' }, 3: null };
  return {
    listAllDepartments: async () => { calls.push('departments'); return [{ id: 10, name: 'Engineering' }, { id: 20, name: 'Sales' }]; },
    employeeDepartment: async id => { calls.push(`employee ${id}`); return people[id] ?? null; },
    listDirectory: async () => { calls.push('directory'); return Object.entries(people).map(([id, department]) => ({ id, department })); },
  };
}

const guard = (rules: PeopleForceAccessRules | undefined, calls: string[] = [], key = 'k') =>
  new PeopleForceGuard(rules, 'PeopleForce', fakeDirectory(calls), key);

describe('PeopleForceGuard', () => {
  test('an allowlist entry that matches nothing refuses and names the entry', async () => {
    await assert.rejects(guard({ allowedDepartments: ['Engineering', 'Marketing'] }).departmentVisible({ id: 10 }),
      (e: any) => e instanceof AccessRuleDenied && /"Marketing"/.test(e.message));
  });

  test('employees are placed by lookup, cached per connection', async () => {
    const calls: string[] = [];
    const g = guard({ allowedDepartments: ['Engineering'] }, calls);
    await g.assertEmployeeVisible(1);
    await g.assertEmployeeVisible(1);
    await assert.rejects(g.assertEmployeeVisible(2), (e: any) => e instanceof AccessRuleDenied && e.reason === 'hidden');
    await assert.rejects(g.assertEmployeeVisible(3), AccessRuleDenied, 'no department = outside');
    assert.deepEqual(calls, ['departments', 'employee 1', 'employee 2', 'employee 3']);
  });

  test('list filtering loads the directory once instead of one lookup per row', async () => {
    const calls: string[] = [];
    const g = guard({ allowedDepartments: ['10'] }, calls);
    assert.equal(await g.employeeVisibleInList(1), true);
    assert.equal(await g.employeeVisibleInList(2), false);
    assert.equal(await g.employeeVisibleInList(undefined), false);
    assert.deepEqual(calls, ['departments', 'directory']);
  });

  test('without an allowlist nothing is looked up', async () => {
    const calls: string[] = [];
    const g = guard({ hideSalaries: true }, calls);
    assert.equal(g.restricted, false);
    await g.assertEmployeeVisible(2);
    assert.equal(await g.employeeVisibleInList(2), true);
    assert.deepEqual(calls, []);
  });
});

describe('runGuarded', () => {
  const policies: ToolPolicies = {
    list: { access: 'read', rows: (g, r) => g.employeeVisibleInList(r.employee_id) },
    get: { access: 'read', item: (g, r) => g.departmentVisible(r.data.department) },
    pay: { access: 'read', employeeArg: 'employeeId', refuseWhen: [{ flag: 'hideSalaries', why: 'pay only' }] },
    write: { access: 'write', employeeArg: 'employeeId' },
    org: { access: 'write', orgWideWrite: true },
  };

  test('a tool with no policy is refused', async () => {
    let called = false;
    await assert.rejects(runGuarded(guard(undefined), policies, 'unknown', {}, async () => { called = true; }), AccessRuleDenied);
    assert.equal(called, false);
  });

  test('read-only refuses a write before the call', async () => {
    let called = false;
    await assert.rejects(runGuarded(guard({ readOnly: true }), policies, 'write', { employeeId: 1 }, async () => { called = true; }),
      (e: any) => e.reason === 'read-only');
    assert.equal(called, false);
  });

  test('a write for an employee outside the allowlist is refused before the call', async () => {
    let called = false;
    await assert.rejects(runGuarded(guard({ allowedDepartments: ['Engineering'] }), policies, 'write', { employeeId: 2 }, async () => { called = true; }),
      (e: any) => e.reason === 'hidden');
    assert.equal(called, false);
  });

  test('an org-wide write is refused under an allowlist and allowed without one', async () => {
    await assert.rejects(runGuarded(guard({ allowedDepartments: ['Engineering'] }), policies, 'org', {}, async () => 1), AccessRuleDenied);
    assert.deepEqual(await runGuarded(guard({}), policies, 'org', {}, async () => 1), { value: 1 });
  });

  test('refuseWhen refuses the pay tool under hideSalaries', async () => {
    await assert.rejects(runGuarded(guard({ hideSalaries: true }), policies, 'pay', { employeeId: 1 }, async () => 1),
      (e: any) => /Hide salaries/.test(e.message));
  });

  test('a list is filtered and the hidden count returned; an item outside is refused', async () => {
    const g = guard({ allowedDepartments: ['Engineering'] });
    const out = await runGuarded(g, policies, 'list', {}, async () => ({ data: [{ employee_id: 1 }, { employee_id: 2 }, { employee_id: 3 }], metadata: { x: 1 } }));
    assert.deepEqual(out.value, { data: [{ employee_id: 1 }], metadata: { x: 1 } });
    assert.equal(out.hidden, 2);
    await assert.rejects(runGuarded(g, policies, 'get', {}, async () => ({ data: { department: { id: 20 } } })), AccessRuleDenied);
  });

  test('hidden notes and counts', () => {
    assert.equal(appendHiddenNote('x', 0), 'x');
    assert.match(appendHiddenNote('No employees found.', 3), /3 results on this page were hidden .* not complete/);
    assert.deepEqual(withHiddenCount({ data: [] }, 2), { data: [], hiddenByRules: 2 });
    assert.deepEqual(withHiddenCount({ data: [] }, undefined), { data: [] });
  });
});

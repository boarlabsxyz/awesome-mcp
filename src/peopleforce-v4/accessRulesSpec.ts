// src/peopleforce-v4/accessRulesSpec.ts
// Access-rule fields for the PeopleForce v4 connector: what the dashboard dialog
// shows and what the save route validates. Enforcement lives next to the tools.
import { READ_ONLY_FIELD, type ConnectorRulesSpec } from '../accessRules/spec.js';

export const peopleforceV4RulesSpec: ConnectorRulesSpec = {
  slug: 'peopleforce-v4',
  label: 'PeopleForce v4',
  intro: 'Rules bind every PeopleForce v4 tool of this connection (v4 has no REST endpoints). Under Allowed departments, organisation-wide writes are refused.',
  fields: [
    {
      kind: 'bool',
      key: 'hideSalaries',
      label: 'Hide salaries',
      help: 'Salary, compensation, bonus, payroll and bank fields are removed from every answer (custom fields by name), and the tools that only return pay are refused.',
    },
    {
      kind: 'bool',
      key: 'hidePersonalFields',
      label: 'Hide personal fields',
      help: 'Personal details (date of birth, home address, personal email and phone, national IDs, bank details, emergency contacts, gender, nationality) are removed from every answer; work email, job title, department, manager and work phone stay. Birthdays and compliance cases are refused.',
    },
    {
      kind: 'list',
      key: 'allowedDepartments',
      label: 'Allowed departments',
      help: 'While set, only employees in exactly these departments (not their sub-departments) can be reached; lists say how many rows were hidden, and data spanning several departments is hidden. Use the department name or ID; an entry matching no department refuses every call until fixed.',
      placeholder: 'Engineering',
      tone: 'allow',
    },
    READ_ONLY_FIELD('HR records'),
  ],
};

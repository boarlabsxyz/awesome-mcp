// src/peopleforce/accessRulesSpec.ts
// Access-rule fields for the PeopleForce connector: what the dashboard dialog
// shows and what the save route validates. Enforcement lives next to the tools.
import { READ_ONLY_FIELD, type ConnectorRulesSpec } from '../accessRules/spec.js';

export const peopleforceRulesSpec: ConnectorRulesSpec = {
  slug: 'peopleforce',
  label: 'PeopleForce',
  intro: 'Rules bind every PeopleForce tool and REST endpoint of this connection. Recruitment candidates are not employees, so Allowed departments does not limit them.',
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
      help: 'Personal details (date of birth, home address, personal email and phone, national IDs, bank details, emergency contacts, gender, nationality) are removed from every answer; work email, job title, department, manager and work phone stay. Emergency contacts and employee documents are refused.',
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

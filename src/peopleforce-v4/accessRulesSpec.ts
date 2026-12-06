// src/peopleforce-v4/accessRulesSpec.ts
// Access-rule fields for the PeopleForce v4 connector: what the dashboard dialog
// shows and what the save route validates. Enforcement lives next to the tools.
import { READ_ONLY_FIELD, type ConnectorRulesSpec } from '../accessRules/spec.js';

export const peopleforceV4RulesSpec: ConnectorRulesSpec = {
  slug: 'peopleforce-v4',
  label: 'PeopleForce v4',
  intro: 'Rules bind every PeopleForce v4 tool and REST endpoint of this connection.',
  fields: [
    {
      kind: 'bool',
      key: 'hideSalaries',
      label: 'Hide salaries',
      help: 'Salary, compensation and pay data is never returned, and the tools that only return it are refused.',
    },
    {
      kind: 'bool',
      key: 'hidePersonalFields',
      label: 'Hide personal fields',
      help: 'Personal details (date of birth, home address, personal email and phone, national IDs, bank details, emergency contacts) are removed from every answer.',
    },
    {
      kind: 'list',
      key: 'allowedDepartments',
      label: 'Allowed departments',
      help: 'While set, only employees in these departments can be reached. Use the department name or ID.',
      placeholder: 'Engineering',
      tone: 'allow',
    },
    READ_ONLY_FIELD('HR records'),
  ],
};

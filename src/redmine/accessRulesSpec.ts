// src/redmine/accessRulesSpec.ts
// Access-rule fields for the Redmine connector: what the dashboard dialog
// shows and what the save route validates. Enforcement lives next to the tools.
import { READ_ONLY_FIELD, type ConnectorRulesSpec } from '../accessRules/spec.js';

export const redmineRulesSpec: ConnectorRulesSpec = {
  slug: 'redmine',
  label: 'Redmine',
  intro: 'Rules bind every Redmine tool and REST endpoint of this connection.',
  fields: [
    {
      kind: 'list',
      key: 'allowedProjects',
      label: 'Allowed projects',
      help: 'While set, only these projects (and their issues, time entries, wiki pages, versions, categories and memberships) can be reached. Use the project identifier, name or ID; an entry that matches no project refuses every call until it is fixed. Subprojects are not included unless listed, and creating a new project is refused while set.',
      placeholder: 'platform',
      tone: 'allow',
    },
    READ_ONLY_FIELD('issues, time entries, wiki pages or versions'),
  ],
};

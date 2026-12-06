// src/clickup/accessRulesSpec.ts
// Access-rule fields for the ClickUp connector: what the dashboard dialog
// shows and what the save route validates. Enforcement lives next to the tools.
import { READ_ONLY_FIELD, type ConnectorRulesSpec } from '../accessRules/spec.js';

export const clickupRulesSpec: ConnectorRulesSpec = {
  slug: 'clickup',
  label: 'ClickUp',
  intro: 'Rules bind every ClickUp tool and REST endpoint of this connection. A space or folder rule covers everything inside it.',
  fields: [
    {
      kind: 'list',
      key: 'allowedSpaces',
      label: 'Allowed spaces',
      help: 'While any allowed list below is set, only items in these spaces, folders or lists can be reached. Use the space ID or name.',
      placeholder: 'Operations',
      tone: 'allow',
    },
    {
      kind: 'list',
      key: 'allowedFolders',
      label: 'Allowed folders',
      help: 'Folder ID or name.',
      placeholder: 'Q4 projects',
      tone: 'allow',
    },
    {
      kind: 'list',
      key: 'allowedLists',
      label: 'Allowed lists',
      help: 'List ID or name.',
      placeholder: 'Backlog',
      tone: 'allow',
    },
    READ_ONLY_FIELD('tasks, docs, lists or time entries'),
  ],
};

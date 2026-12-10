// src/clickup/accessRulesSpec.ts
// Access-rule fields for the ClickUp connector: what the dashboard dialog
// shows and what the save route validates. Enforcement lives next to the tools.
import { READ_ONLY_FIELD, type ConnectorRulesSpec } from '../accessRules/spec.js';

export const clickupRulesSpec: ConnectorRulesSpec = {
  slug: 'clickup',
  label: 'ClickUp',
  intro: 'Rules bind every ClickUp tool and REST endpoint of this connection. The three lists form one allowlist: '
    + 'an item is reachable when its list, its folder or its space is allowed, and a space or folder rule covers '
    + 'everything inside it. While any of them is set, attachment links and docs outside an allowed space, folder '
    + 'or list are refused, and new spaces cannot be created.',
  fields: [
    {
      kind: 'list',
      key: 'allowedSpaces',
      label: 'Allowed spaces',
      help: 'Space ID or exact name. An entry that matches no space this connection can see makes every call refuse until it is fixed.',
      placeholder: 'Operations',
      tone: 'allow',
    },
    {
      kind: 'list',
      key: 'allowedFolders',
      label: 'Allowed folders',
      help: 'Folder ID or exact name. Its space is listed so it can be reached, but nothing else in that space.',
      placeholder: 'Q4 projects',
      tone: 'allow',
    },
    {
      kind: 'list',
      key: 'allowedLists',
      label: 'Allowed lists',
      help: 'List ID or exact name. IDs are cheaper to check than names; archived lists match by ID only.',
      placeholder: 'Backlog',
      tone: 'allow',
    },
    READ_ONLY_FIELD('tasks, docs, lists or time entries'),
  ],
};

// src/outline/accessRulesSpec.ts
// Access-rule fields for the Outline connector: what the dashboard dialog
// shows and what the save route validates. Enforcement lives next to the tools.
import { READ_ONLY_FIELD, type ConnectorRulesSpec } from '../accessRules/spec.js';

export const outlineRulesSpec: ConnectorRulesSpec = {
  slug: 'outline',
  label: 'Outline',
  intro: 'Rules bind every Outline tool and REST endpoint of this connection.',
  fields: [
    {
      kind: 'list',
      key: 'allowedCollections',
      label: 'Allowed collections',
      help: 'While set, only documents in these collections can be searched, read or changed. Use the collection name or ID.',
      placeholder: 'Engineering',
      tone: 'allow',
    },
    READ_ONLY_FIELD('documents or collections'),
  ],
};

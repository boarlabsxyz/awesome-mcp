// src/google-docs/accessRulesSpec.ts
// Access-rule fields for the Google Docs connector: what the dashboard dialog
// shows and what the save route validates. Enforcement lives next to the tools.
import { READ_ONLY_FIELD, canonicalDriveId, type ConnectorRulesSpec } from '../accessRules/spec.js';

export const docsRulesSpec: ConnectorRulesSpec = {
  slug: 'google-docs',
  label: 'Google Docs',
  intro: 'Rules bind every Docs tool and REST endpoint of this connection, including documents opened by ID or link.',
  fields: [
    {
      kind: 'list',
      key: 'allowedFolders',
      label: 'Allowed folders',
      help: 'While set, only documents inside these Drive folders, at any depth, can be opened, listed or edited, and new documents (imports, PDF exports) must be created inside one of them. Paste a folder link or ID.',
      placeholder: 'https://drive.google.com/drive/folders/…',
      tone: 'allow',
      canonical: canonicalDriveId,
      caseSensitive: true,
    },
    {
      kind: 'list',
      key: 'hiddenTitles',
      label: 'Hidden titles',
      help: 'Documents whose title contains any of these words are never opened, edited or listed (case-insensitive).',
      placeholder: 'salary',
      tone: 'block',
    },
    READ_ONLY_FIELD('documents, comments or suggestions'),
  ],
};

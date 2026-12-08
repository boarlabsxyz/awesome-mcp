// src/google-slides/accessRulesSpec.ts
// Access-rule fields for the Google Slides connector: what the dashboard dialog
// shows and what the save route validates. Enforcement lives next to the tools.
import { READ_ONLY_FIELD, canonicalDriveId, type ConnectorRulesSpec } from '../accessRules/spec.js';

export const slidesRulesSpec: ConnectorRulesSpec = {
  slug: 'google-slides',
  label: 'Google Slides',
  intro: 'Rules bind every Slides tool and REST endpoint of this connection, including presentations opened by ID or link.',
  fields: [
    {
      kind: 'list',
      key: 'allowedFolders',
      label: 'Allowed folders',
      help: 'While set, only presentations inside these Drive folders, at any depth, can be reached, and creating a presentation is refused (Google always creates it in My Drive root). Paste a folder link or ID.',
      placeholder: 'https://drive.google.com/drive/folders/…',
      tone: 'allow',
      canonical: canonicalDriveId,
      caseSensitive: true,
    },
    READ_ONLY_FIELD('presentations'),
  ],
};

// src/google-drive/accessRulesSpec.ts
// Access-rule fields for the Google Drive connector: what the dashboard dialog
// shows and what the save route validates. Enforcement lives next to the tools.
import { READ_ONLY_FIELD, canonicalDriveId, type ConnectorRulesSpec } from '../accessRules/spec.js';

export const driveRulesSpec: ConnectorRulesSpec = {
  slug: 'google-drive',
  label: 'Google Drive',
  intro: 'Rules bind every Drive tool and REST endpoint of this connection, including files reached by ID. A folder rule covers everything inside it, at any depth.',
  fields: [
    {
      kind: 'list',
      key: 'allowedFolders',
      label: 'Allowed folders',
      help: 'While set (with or without allowed shared drives), only files inside these folders, at any depth, can be reached, and new files can only be created inside them. Paste a folder link or ID.',
      placeholder: 'https://drive.google.com/drive/folders/…',
      tone: 'allow',
      canonical: canonicalDriveId,
      caseSensitive: true,
    },
    {
      kind: 'list',
      key: 'allowedSharedDrives',
      label: 'Allowed shared drives',
      help: 'Files in these shared drives can be reached too. While any allowed folder or shared drive is set, only these shared drives are listed. Paste a shared drive link or ID.',
      placeholder: 'https://drive.google.com/drive/folders/0A…',
      tone: 'allow',
      canonical: canonicalDriveId,
      caseSensitive: true,
    },
    {
      kind: 'list',
      key: 'blockedFolders',
      label: 'Blocked folders',
      help: 'Files inside these folders are never reached, even inside an allowed folder.',
      placeholder: 'https://drive.google.com/drive/folders/…',
      tone: 'block',
      canonical: canonicalDriveId,
      caseSensitive: true,
    },
    READ_ONLY_FIELD('files, folders or sharing'),
  ],
};

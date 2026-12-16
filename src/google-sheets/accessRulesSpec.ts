// src/google-sheets/accessRulesSpec.ts
// Access-rule fields for the Google Sheets connector: what the dashboard dialog
// shows and what the save route validates. Enforcement lives next to the tools.
import { READ_ONLY_FIELD, canonicalDriveId, canonicalNamePattern, type ConnectorRulesSpec } from '../accessRules/spec.js';

export const sheetsRulesSpec: ConnectorRulesSpec = {
  slug: 'google-sheets',
  label: 'Google Sheets',
  intro: 'Rules bind every Sheets tool and REST endpoint of this connection, including spreadsheets opened by ID or link.',
  fields: [
    {
      kind: 'list',
      key: 'allowedFolders',
      label: 'Allowed folders',
      help: 'While set (alone or with the other allow lists), spreadsheets inside these Drive folders, at any depth, can be reached. Paste a folder link or ID.',
      placeholder: 'https://drive.google.com/drive/folders/…',
      tone: 'allow',
      canonical: canonicalDriveId,
      caseSensitive: true,
    },
    {
      kind: 'list',
      key: 'allowedSpreadsheets',
      label: 'Allowed spreadsheets',
      help: 'These spreadsheets can be reached wherever they live. New spreadsheets can only be created inside an allowed folder, so with this list alone none can be created. Paste a spreadsheet link or ID.',
      placeholder: 'https://docs.google.com/spreadsheets/d/…',
      tone: 'allow',
      canonical: canonicalDriveId,
      caseSensitive: true,
    },
    {
      kind: 'list',
      key: 'allowedSpreadsheetNames',
      label: 'Allowed spreadsheet names',
      help: 'Spreadsheets whose title matches one of these patterns can be reached wherever they live. * matches any characters, ? exactly one; case is ignored. Examples: Budget 2026*, *report*. A new spreadsheet can be created when its title matches. Renaming a spreadsheet changes whether it matches, so use folders for anything sensitive.',
      placeholder: 'Budget *',
      tone: 'allow',
      canonical: canonicalNamePattern,
    },
    {
      kind: 'list',
      key: 'blockedSpreadsheetNames',
      label: 'Blocked spreadsheet names',
      help: 'Spreadsheets whose title matches one of these patterns are refused even when an allowed folder, spreadsheet or name pattern covers them. Same * and ? patterns.',
      placeholder: '*salar*',
      tone: 'block',
      canonical: canonicalNamePattern,
    },
    READ_ONLY_FIELD('spreadsheets'),
  ],
};

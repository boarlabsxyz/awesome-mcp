// src/google-sheets/accessRules.ts
// Per-connection access rules for the Google Sheets connector (fields in
// accessRulesSpec.ts): allowed folders, allowed spreadsheets, read-only.
//
// A spreadsheet is in scope when its ID is an allowed spreadsheet, or it sits
// inside an allowed folder at any depth (src/accessRules/driveScope.ts). With
// neither list set every spreadsheet is in scope. Every tool is classified in
// SHEETS_TOOL_ACCESS; the wiring is src/google-drive/fileRules.ts.

import { AccessRuleDenied } from '../accessRules/core.js';
import { assertDriveCreateTarget, checkDriveFile } from '../accessRules/driveScope.js';
import {
  enforceRest,
  requireDrive,
  strictFolderVerdict,
  type RuleContext,
  type RulesSession,
  type ToolAccessTable,
} from '../google-drive/fileRules.js';

export const SHEETS_RULES_LABEL = 'Google Sheets';

export interface SheetsAccessRules {
  allowedFolders?: string[];
  allowedSpreadsheets?: string[];
  readOnly?: boolean;
}

type C = RuleContext<SheetsAccessRules>;

function lists(rules: SheetsAccessRules | undefined) {
  const folders = (rules?.allowedFolders ?? []).map(String).filter(Boolean);
  // Drive IDs are case-sensitive, so they are compared exactly.
  const spreadsheets = new Set((rules?.allowedSpreadsheets ?? []).map(String).filter(Boolean));
  return { folders, spreadsheets, active: folders.length > 0 || spreadsheets.size > 0 };
}

/** Refuse unless the spreadsheet is an allowed one or inside an allowed folder. */
export async function assertSpreadsheetInScope(c: C, spreadsheetId: string | undefined): Promise<void> {
  const { folders, spreadsheets, active } = lists(c.rules);
  if (!active || !spreadsheetId) return;
  if (spreadsheets.has(spreadsheetId)) return;
  const where = folders.length
    ? (spreadsheets.size ? 'the folders and spreadsheets' : 'the folders')
    : 'the spreadsheets';
  if (!folders.length) {
    throw new AccessRuleDenied(`${c.label}: this spreadsheet is not one of ${where} your access rules allow.`, 'not-allowed');
  }
  const verdict = await strictFolderVerdict(c, spreadsheetId, { allowedFolders: folders });
  if (verdict === 'allowed') return;
  if (verdict === 'unlocatable') {
    throw new AccessRuleDenied(
      `${c.label}: this spreadsheet could not be located in Google Drive (it is not visible to this account there), ` +
        `so your access rules could not confirm it is inside ${where} they allow, and refused it.`,
      'not-allowed',
    );
  }
  throw new AccessRuleDenied(`${c.label}: this spreadsheet is outside ${where} your access rules allow.`, 'not-allowed');
}

/**
 * A new spreadsheet must land inside an allowed folder while any allowlist is
 * set: anywhere else it would be outside what the rules let the assistant
 * reach again. With only allowed spreadsheets, no new file can qualify.
 */
export async function assertSpreadsheetCreateTarget(c: C, parentFolderId: string | undefined): Promise<void> {
  const { folders, active } = lists(c.rules);
  if (!active) return;
  if (!folders.length) {
    throw new AccessRuleDenied(
      `${c.label}: your access rules allow only specific spreadsheets, so a new one (which would not be on that list) cannot be created. ` +
        'Add an allowed folder to the rules to create spreadsheets inside it.',
      'not-allowed',
    );
  }
  await assertDriveCreateTarget(requireDrive(c), parentFolderId || undefined, { allowedFolders: folders }, c.scope);
}

const sheet = async (c: C, args: any) => assertSpreadsheetInScope(c, args.spreadsheetId);

/**
 * Every Sheets tool, classified. A tool registered on the Sheets server
 * without an entry here throws at registration; the REST handlers look their
 * guard up here by the catalog's mcpToolName.
 */
export const SHEETS_TOOL_ACCESS: ToolAccessTable<SheetsAccessRules> = {
  mintRestBearerForCurl: { kind: 'exempt' },
  listRestEndpoints: { kind: 'exempt' },

  readSpreadsheet: { kind: 'read', guard: sheet },
  getSpreadsheetInfo: { kind: 'read', guard: sheet },
  findRowByValue: { kind: 'read', guard: sheet },
  readRowByField: { kind: 'read', guard: sheet },
  inspectSpreadsheetCells: { kind: 'read', guard: sheet },
  // Filtered after the call (filterSpreadsheetListing).
  listGoogleSheets: { kind: 'read' },

  writeSpreadsheet: { kind: 'write', guard: sheet },
  appendSpreadsheetRows: { kind: 'write', guard: sheet },
  clearSpreadsheetRange: { kind: 'write', guard: sheet },
  addSpreadsheetSheet: { kind: 'write', guard: sheet },
  updateCellByFieldName: { kind: 'write', guard: sheet },
  batchUpdateSpreadsheet: { kind: 'write', guard: sheet },
  deleteSpreadsheetRowsOrColumns: { kind: 'write', guard: sheet },
  createSpreadsheet: { kind: 'write', guard: async (c, args) => assertSpreadsheetCreateTarget(c, args.parentFolderId) },
};

/** Keep in-scope spreadsheets of a listing; `hidden` is how many the rules removed. */
export async function filterSpreadsheetListing<T extends { id?: string | null }>(c: C, files: readonly T[]) {
  const { folders, spreadsheets, active } = lists(c.rules);
  if (!active) return { kept: [...files], hidden: 0 };
  const kept: T[] = [];
  let hidden = 0;
  for (const file of files) {
    let keep = Boolean(file.id && spreadsheets.has(file.id));
    if (!keep && file.id && folders.length) {
      // Listed by Drive, so visible there: the plain folder walk is enough.
      keep = (await checkDriveFile(requireDrive(c), file.id, { allowedFolders: folders }, c.scope)).allowed;
    }
    if (keep) kept.push(file);
    else hidden++;
  }
  return { kept, hidden };
}

/** REST: enforce `tool`'s entry for this request; returns the context for filtering. */
export function enforceSheetsRest(session: RulesSession | undefined, tool: string, args: Record<string, unknown>) {
  return enforceRest(SHEETS_TOOL_ACCESS, SHEETS_RULES_LABEL, session, tool, args);
}

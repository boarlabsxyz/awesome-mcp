// src/google-sheets/accessRules.ts
// Per-connection access rules for the Google Sheets connector (fields in
// accessRulesSpec.ts): allowed folders, allowed spreadsheets, allowed and
// blocked spreadsheet-name patterns, read-only.
//
// A spreadsheet is in scope when its ID is an allowed spreadsheet, its title
// matches an allowed name pattern, or it sits inside an allowed folder at any
// depth (src/accessRules/driveScope.ts). With none of the three set every
// spreadsheet is in scope. A blocked name pattern refuses a spreadsheet
// whatever allowed it. Every tool is classified in SHEETS_TOOL_ACCESS; the
// wiring is src/google-drive/fileRules.ts.
//
// Titles come from a fresh Drive read, never the 60 s parents cache, so a
// rename takes effect on the next call. A spreadsheet Drive will not show has
// no title we can trust: a blocked name pattern refuses it (fail closed), and
// an allowed name pattern cannot admit it. An ID on the allowed list is still
// allowed, as it is with no name rules: the allow lists are a union, and the
// user named that exact spreadsheet.

import { AccessRuleDenied } from '../accessRules/core.js';
import { assertDriveCreateTarget, checkDriveFile, type NodeInfo } from '../accessRules/driveScope.js';
import { firstMatchingGlob } from '../accessRules/glob.js';
import {
  enforceRest,
  readDriveNodeFresh,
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
  allowedSpreadsheetNames?: string[];
  blockedSpreadsheetNames?: string[];
  readOnly?: boolean;
}

type C = RuleContext<SheetsAccessRules>;

function strings(list: unknown): string[] {
  return Array.isArray(list) ? list.map(String).filter(Boolean) : [];
}

function lists(rules: SheetsAccessRules | undefined) {
  const folders = strings(rules?.allowedFolders);
  // Drive IDs are case-sensitive, so they are compared exactly.
  const spreadsheets = new Set(strings(rules?.allowedSpreadsheets));
  const allowNames = strings(rules?.allowedSpreadsheetNames);
  const blockNames = strings(rules?.blockedSpreadsheetNames);
  const active = folders.length > 0 || spreadsheets.size > 0 || allowNames.length > 0;
  return { folders, spreadsheets, allowNames, blockNames, active };
}

/** What the allowlists cover, for messages: "the folders and spreadsheet names". */
function allowedWhat(l: ReturnType<typeof lists>): string {
  const parts = [
    l.folders.length ? 'folders' : '',
    l.spreadsheets.size ? 'spreadsheets' : '',
    l.allowNames.length ? 'spreadsheet names' : '',
  ].filter(Boolean);
  return 'the ' + (parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0]);
}

function blockedByName(c: C, title: string, pattern: string, what = 'this spreadsheet'): AccessRuleDenied {
  return new AccessRuleDenied(
    `${c.label}: ${what} ("${title}") matches the blocked name pattern "${pattern}" in your access rules, so it was refused.`,
    'hidden',
  );
}

/** Refuse unless the spreadsheet is allowed (by ID, title or folder) and its title is not blocked. */
export async function assertSpreadsheetInScope(c: C, spreadsheetId: string | undefined): Promise<void> {
  const l = lists(c.rules);
  if (!spreadsheetId || (!l.active && !l.blockNames.length)) return;

  // Read once, fresh, when a name rule needs the title; the folder check reuses it.
  let self: NodeInfo | null | undefined;
  const readSelf = async () => (self === undefined ? (self = await readDriveNodeFresh(c, spreadsheetId)) : self);

  if (l.blockNames.length) {
    const node = await readSelf();
    if (!node || node.name === null) {
      throw new AccessRuleDenied(
        `${c.label}: this spreadsheet could not be located in Google Drive (it is not visible to this account there), ` +
          'so its title could not be checked against the blocked name patterns in your access rules, and it was refused.',
        'not-allowed',
      );
    }
    const pattern = firstMatchingGlob(l.blockNames, node.name);
    if (pattern) throw blockedByName(c, node.name, pattern);
  }

  if (!l.active) return;
  if (l.spreadsheets.has(spreadsheetId)) return;
  const where = allowedWhat(l);

  if (l.allowNames.length) {
    const node = await readSelf();
    if (node?.name && firstMatchingGlob(l.allowNames, node.name)) return;
    if (!node && !l.folders.length) {
      throw new AccessRuleDenied(
        `${c.label}: this spreadsheet could not be located in Google Drive (it is not visible to this account there), ` +
          `so your access rules could not confirm it is one of ${where} they allow, and refused it.`,
        'not-allowed',
      );
    }
  }

  if (!l.folders.length) {
    throw new AccessRuleDenied(`${c.label}: this spreadsheet is not one of ${where} your access rules allow.`, 'not-allowed');
  }
  const verdict = await strictFolderVerdict(c, spreadsheetId, { allowedFolders: l.folders }, self === undefined ? {} : { self });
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
 * A new spreadsheet must stay reachable under the rules: its title matches an
 * allowed name pattern, or it lands inside an allowed folder. With only
 * allowed spreadsheets, no new file can qualify. A title matching a blocked
 * pattern is refused, since the assistant could never open the result.
 */
export async function assertSpreadsheetCreateTarget(
  c: C,
  parentFolderId: string | undefined,
  title?: string,
): Promise<void> {
  const l = lists(c.rules);
  // The title exactly as it is sent to Drive: trimming here would authorise a
  // different name from the one created. (Saved patterns are trimmed; titles
  // are compared as Drive stores them, as on reads and listings.)
  const name = title ?? '';
  const blocked = name ? firstMatchingGlob(l.blockNames, name) : undefined;
  if (blocked) throw blockedByName(c, name, blocked, 'the new spreadsheet');
  if (!l.active) return;
  if (name && firstMatchingGlob(l.allowNames, name)) return;
  if (!l.folders.length) {
    throw new AccessRuleDenied(
      l.allowNames.length
        ? `${c.label}: the new spreadsheet's title does not match an allowed name pattern in your access rules, so it could not be reached once created. ` +
            'Give it a title that matches one, or add an allowed folder to create spreadsheets inside it.'
        : `${c.label}: your access rules allow only specific spreadsheets, so a new one (which would not be on that list) cannot be created. ` +
            'Add an allowed folder or an allowed name pattern to the rules to create spreadsheets.',
      'not-allowed',
    );
  }
  await assertDriveCreateTarget(requireDrive(c), parentFolderId || undefined, { allowedFolders: l.folders }, c.scope);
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
  createSpreadsheet: { kind: 'write', guard: async (c, args) => assertSpreadsheetCreateTarget(c, args.parentFolderId, args.title) },
};

/** Keep in-scope spreadsheets of a listing; `hidden` is how many the rules removed. */
export async function filterSpreadsheetListing<T extends { id?: string | null; name?: string | null }>(c: C, files: readonly T[]) {
  const l = lists(c.rules);
  if (!l.active && !l.blockNames.length) return { kept: [...files], hidden: 0 };
  const kept: T[] = [];
  let hidden = 0;
  for (const file of files) {
    // Drive just listed it, so the listed title is current.
    const name = file.name ?? null;
    let keep: boolean;
    if (l.blockNames.length && (name === null || firstMatchingGlob(l.blockNames, name))) keep = false;
    else if (!l.active) keep = true;
    else {
      keep = Boolean(file.id && l.spreadsheets.has(file.id)) ||
        Boolean(name !== null && firstMatchingGlob(l.allowNames, name));
      if (!keep && file.id && l.folders.length) {
        // Listed by Drive, so visible there: the plain folder walk is enough.
        keep = (await checkDriveFile(requireDrive(c), file.id, { allowedFolders: l.folders }, c.scope)).allowed;
      }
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

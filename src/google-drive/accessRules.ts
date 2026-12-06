// src/google-drive/accessRules.ts
// Per-connection access rules for the Google Drive connector (fields in
// accessRulesSpec.ts): allowed folders, allowed shared drives, blocked folders,
// read-only. The folder walk is src/accessRules/driveScope.ts; the wiring that
// makes every tool and REST endpoint use this table is ./fileRules.ts.
//
// Every tool is in DRIVE_TOOL_ACCESS. A file or folder named by ID is checked
// before the call; a listing is filtered after it, with the hidden count.

import type { drive_v3 } from 'googleapis';

import { assertWriteAllowed } from '../accessRules/core.js';
import {
  assertDriveCreateTarget,
  assertDriveFileInScope,
  driveScopeActive,
  filterDriveFilesInScope,
} from '../accessRules/driveScope.js';
import { resolveExportFormat } from './driveHelpers.js';
import {
  requireDrive,
  type RuleContext,
  type RulesSession,
  type ToolAccessTable,
  enforceRest,
} from './fileRules.js';

export const DRIVE_RULES_LABEL = 'Google Drive';

export interface DriveAccessRules {
  allowedFolders?: string[];
  allowedSharedDrives?: string[];
  blockedFolders?: string[];
  readOnly?: boolean;
}

type C = RuleContext<DriveAccessRules>;

function hasAllowlist(rules: DriveAccessRules | undefined): boolean {
  return Boolean(rules?.allowedFolders?.length || rules?.allowedSharedDrives?.length);
}

/** Refuse unless `fileId` is in scope. */
export async function assertDriveTarget(c: C, fileId: string | undefined, what = 'this file'): Promise<void> {
  if (!fileId || !driveScopeActive(c.rules)) return;
  await assertDriveFileInScope(requireDrive(c), fileId, c.rules, c.scope, what);
}

/** Where a new file lands: inside an allowed folder when an allowlist is set, never in a blocked one. */
export async function assertDriveCreateFolder(c: C, parentFolderId: string | undefined | null): Promise<void> {
  if (!driveScopeActive(c.rules)) return;
  await assertDriveCreateTarget(requireDrive(c), parentFolderId || undefined, c.rules, c.scope);
}

const file = (key: string, what = 'this file') => async (c: C, args: any) => assertDriveTarget(c, args[key], what);
const createIn = (key: string) => async (c: C, args: any) => assertDriveCreateFolder(c, args[key]);

/**
 * Every Drive tool, classified. A tool registered on the Drive server without
 * an entry here throws at registration (enforceRulesOnServer); the REST
 * handlers look their guard up here by the catalog's mcpToolName.
 */
export const DRIVE_TOOL_ACCESS: ToolAccessTable<DriveAccessRules> = {
  // No user data: help text, and a bearer whose REST calls meet these same rules.
  mintRestBearerForCurl: { kind: 'exempt' },
  listRestEndpoints: { kind: 'exempt' },

  getDocumentInfo: { kind: 'read', guard: file('documentId') },
  getFolderInfo: { kind: 'read', guard: file('folderId', 'this folder') },
  // The folder itself must be in scope; its contents are filtered too.
  listFolderContents: { kind: 'read', guard: file('folderId', 'this folder') },
  getFilePermissions: { kind: 'read', guard: file('fileId') },
  checkPublicAccess: { kind: 'read', guard: file('fileId') },
  downloadDriveFile: { kind: 'read', guard: guardDownload },
  // Filtered after the call (see filterDriveListing and friends).
  listSharedDrives: { kind: 'read' },
  searchDriveFiles: { kind: 'read' },
  listDriveChanges: { kind: 'read' },

  createFolder: { kind: 'write', guard: createIn('parentFolderId') },
  createDocument: { kind: 'write', guard: createIn('parentFolderId') },
  uploadDriveFile: { kind: 'write', guard: createIn('parentFolderId') },
  createDriveUploadSession: { kind: 'write', guard: createIn('parentFolderId') },
  createFromTemplate: {
    kind: 'write',
    guard: async (c, args) => {
      await assertDriveTarget(c, args.templateId, 'the template');
      // No parentFolderId puts the copy in My Drive root.
      await assertDriveCreateFolder(c, args.parentFolderId);
    },
  },
  copyFile: { kind: 'write', guard: guardCopy },
  moveFile: {
    kind: 'write',
    guard: async (c, args) => {
      await assertDriveTarget(c, args.fileId);
      // Both ways (a move, or the copy removeFromAllParents=false makes) put
      // the item in newParentId, so the destination must be in scope too.
      await assertDriveCreateFolder(c, args.newParentId);
    },
  },
  renameFile: { kind: 'write', guard: file('fileId') },
  deleteFile: { kind: 'write', guard: file('fileId') },
  shareDriveFile: { kind: 'write', guard: file('fileId') },
};

/** copyFile without parentFolderId copies beside the original, so that folder is the target. */
async function guardCopy(c: C, args: any): Promise<void> {
  await assertDriveTarget(c, args.fileId);
  if (!driveScopeActive(c.rules)) return;
  let target: string | undefined = args.parentFolderId;
  if (!target) {
    const { data } = await requireDrive(c).files.get({ fileId: args.fileId, fields: 'parents', supportsAllDrives: true });
    target = data.parents?.[0] ?? undefined;
  }
  await assertDriveCreateFolder(c, target);
}

/**
 * downloadDriveFile reads, except for Google Workspace files: those are
 * exported and the export is SAVED to Drive (folderId, or My Drive root), which
 * is a write and a new file.
 */
async function guardDownload(c: C, args: any): Promise<void> {
  await assertDriveTarget(c, args.fileId);
  if (!c.rules?.readOnly && !driveScopeActive(c.rules)) return;
  const { data } = await requireDrive(c).files.get({ fileId: args.fileId, fields: 'mimeType', supportsAllDrives: true });
  let exports: boolean;
  try {
    exports = resolveExportFormat(data.mimeType || '', args.exportFormat) !== null;
  } catch {
    // An unsupported format fails in the tool anyway; treat it as the export it asked for.
    exports = true;
  }
  if (!exports) return;
  assertWriteAllowed(c.rules, c.label, 'downloadDriveFile (it saves the export as a new Drive file)');
  await assertDriveCreateFolder(c, args.folderId);
}

// ---------------------------------------------------------------------------
// Listings
// ---------------------------------------------------------------------------

/** Keep in-scope files of a listing; `hidden` is how many the rules removed. */
export async function filterDriveListing<T extends { id?: string | null }>(c: C, files: readonly T[]) {
  if (!driveScopeActive(c.rules)) return { kept: [...files], hidden: 0 };
  return filterDriveFilesInScope(requireDrive(c), files, c.rules, c.scope);
}

/**
 * Change-feed entries. An entry with a file is checked like any file. One
 * without (a removal, a shared-drive change) cannot be located: an allowlist
 * hides it, since nothing shows it was inside an allowed folder; a blocklist
 * alone keeps it, as driveScope does for any file it cannot place.
 */
export async function filterDriveChanges(c: C, changes: readonly drive_v3.Schema$Change[]) {
  if (!driveScopeActive(c.rules)) return { kept: [...changes], hidden: 0 };
  const withFile = changes.filter((ch) => ch.file?.id && !ch.removed);
  const { kept: keptFiles } = await filterDriveListing(c, withFile.map((ch) => ch.file!));
  const keptIds = new Set(keptFiles.map((f) => f.id));
  const kept: drive_v3.Schema$Change[] = [];
  let hidden = 0;
  for (const ch of changes) {
    const located = ch.file?.id && !ch.removed;
    const keep = located ? keptIds.has(ch.file!.id!) : !hasAllowlist(c.rules);
    if (keep) kept.push(ch);
    else hidden++;
  }
  return { kept, hidden };
}

/**
 * Shared drives. With an allowlist only the allowed shared drives are listed
 * (a drive is not a file inside an allowed folder, so allowed folders alone
 * list none); blocked folders never hide a whole drive.
 */
export function filterSharedDrives<T extends { id?: string | null }>(c: C, drives: readonly T[]) {
  if (!hasAllowlist(c.rules)) return { kept: [...drives], hidden: 0 };
  const allowed = new Set((c.rules?.allowedSharedDrives ?? []).map(String));
  const kept = drives.filter((d) => d.id && allowed.has(d.id));
  return { kept, hidden: drives.length - kept.length };
}

/** REST: enforce `tool`'s entry for this request; returns the context for filtering. */
export function enforceDriveRest(session: RulesSession | undefined, tool: string, args: Record<string, unknown>) {
  return enforceRest(DRIVE_TOOL_ACCESS, DRIVE_RULES_LABEL, session, tool, args);
}

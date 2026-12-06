// src/google-docs/accessRules.ts
// Per-connection access rules for the Google Docs connector (allowedFolders,
// hiddenTitles, readOnly — fields in accessRulesSpec.ts), enforced on every MCP
// tool and every REST endpoint.
//
// One classification, DOCS_TOOL_ACCESS, says for each tool what it touches:
// the document it names, a Drive file it reads or publishes, a folder it
// creates into, or a listing it must filter. Both surfaces enforce from it:
//   - MCP: server.ts wraps `addTool` with `withDocsAccessRules`, so every tool's
//     checks run before its own body, and an unclassified tool fails at
//     registration (the server does not boot) instead of running unchecked.
//   - REST: each /api/v1/docs handler calls `loadDocsRules` + `checkDocsTool`
//     with the MCP tool name it mirrors.
// Listing tools are classified `list`: they cannot be decided up front, so they
// filter their own results with `filterDocsListing` and say how many were hidden.
//
// This module must not import server.ts (the application entry point) — the
// REST plane imports it.

import type { docs_v1, drive_v3 } from 'googleapis';
import {
  AccessRuleDenied,
  assertWriteAllowed,
  loadAccessRules,
  normalizeKeyList,
  requireRules,
  type RulesState,
} from '../accessRules/core.js';
import {
  assertDriveCreateTarget,
  assertDriveFileInScope,
  filterDriveFilesInScope,
  hiddenByRulesNote,
  type DriveFilesGetter,
  type DriveScopeContext,
} from '../accessRules/driveScope.js';

export const DOCS_RULES_LABEL = 'Google Docs';

export interface DocsAccessRules {
  /** Drive folder IDs; only documents inside them (any depth) are reachable. */
  allowedFolders?: string[];
  /** Case-insensitive substrings; a document whose title contains one is hidden. */
  hiddenTitles?: string[];
  readOnly?: boolean;
}

/** What a session must carry for the rules to be checked. */
export interface DocsRulesSession {
  instanceId?: string;
  email?: string;
  googleDrive?: drive_v3.Drive;
  googleDocs?: docs_v1.Docs;
}

/**
 * What one tool touches. Arg names are keys of the tool's parsed arguments.
 *  - exempt: touches no user data (REST bearer minting, endpoint listing).
 *  - list:   returns other documents; filters its own results.
 *  - read/write: names one document by `doc` (default `documentId`).
 *    write additionally refuses under readOnly.
 *  - createIn: the arg naming the folder a NEW file goes to (absent = My Drive root).
 *  - newTitle: the arg holding the new document's title.
 *  - source: another Drive file it reads (a .docx to convert).
 *  - driveFile: a Drive file it publishes (an image made public to insert it).
 */
export type DocsToolAccess =
  | { kind: 'exempt' }
  | { kind: 'list' }
  | { kind: 'read'; doc?: string }
  | {
      kind: 'write';
      doc?: string | null;
      createIn?: string;
      newTitle?: string;
      source?: string;
      driveFile?: string;
    };

const READ: DocsToolAccess = { kind: 'read' };
const WRITE: DocsToolAccess = { kind: 'write' };

/**
 * Every tool the Docs server registers. readOnly classification:
 * a tool is `write` when it changes a document, its tabs, comments or
 * suggestions, creates a file, or publishes one. Pure reads stay allowed.
 * exportDocToPdf is a write: it saves a new PDF into Drive.
 */
export const DOCS_TOOL_ACCESS: Readonly<Record<string, DocsToolAccess>> = {
  // Shared tools: no user data.
  mintRestBearerForCurl: { kind: 'exempt' },
  listRestEndpoints: { kind: 'exempt' },

  // Listings (filtered, with the hidden count).
  listGoogleDocs: { kind: 'list' },
  searchGoogleDocs: { kind: 'list' },
  getRecentGoogleDocs: { kind: 'list' },

  // Reads of one document.
  readGoogleDoc: READ,
  listDocumentTabs: READ,
  listComments: READ,
  getComment: READ,
  listSuggestions: READ,
  inspectDocStructure: READ,
  findElement: READ, // NOT_IMPLEMENTED; still checked so it can never become a hole.

  // Writes to one document.
  createDocumentTab: WRITE,
  updateDocumentTab: WRITE,
  deleteDocumentTab: WRITE,
  appendToGoogleDoc: WRITE,
  insertText: WRITE,
  deleteRange: WRITE,
  applyTextStyle: WRITE,
  applyParagraphStyle: WRITE,
  insertTable: WRITE,
  modifyTableStructure: WRITE,
  deleteTableRowOrColumn: WRITE,
  formatTableCells: WRITE,
  createFootnote: WRITE,
  editTableCell: WRITE, // NOT_IMPLEMENTED
  insertPageBreak: WRITE,
  insertImageFromUrl: WRITE,
  insertLocalImage: { kind: 'write', driveFile: 'driveFileId' },
  fixListFormatting: WRITE, // NOT_IMPLEMENTED
  formatMatchingText: WRITE,
  findAndReplace: WRITE,
  batchUpdateDoc: WRITE,
  addComment: WRITE,
  replyToComment: WRITE,
  resolveComment: WRITE,
  reopenComment: WRITE,
  assignComment: WRITE,
  updateCommentPost: WRITE,
  deleteComment: WRITE,
  deleteCommentReply: WRITE,
  acceptSuggestion: WRITE,
  rejectSuggestion: WRITE,
  deleteSuggestion: WRITE,

  // Writes that create a new file in Drive.
  exportDocToPdf: { kind: 'write', createIn: 'folderId' },
  importDocx: { kind: 'write', doc: null, source: 'fileId', createIn: 'targetFolderId' },
  importToGoogleDoc: { kind: 'write', doc: null, createIn: 'parentFolderId', newTitle: 'title' },
};

export function docsToolAccess(toolName: string): DocsToolAccess {
  const access = DOCS_TOOL_ACCESS[toolName];
  if (!access) {
    // A developer error, refused rather than run unchecked.
    throw new Error(`Google Docs tool "${toolName}" has no access-rules classification (src/google-docs/accessRules.ts).`);
  }
  return access;
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

let stateLoader: (instanceId: string | undefined) => Promise<RulesState<DocsAccessRules>> = loadAccessRules;

/** Test seam: replace how the stored rules are read (e.g. to simulate an unreadable store). */
export function __setDocsRulesLoaderForTests(
  loader: ((instanceId: string | undefined) => Promise<RulesState<DocsAccessRules>>) | null,
): void {
  stateLoader = loader ?? loadAccessRules;
}

/** The connection's rules, `undefined` when none are stored. Throws AccessRuleDenied when they cannot be read. */
export async function loadDocsRules(session: DocsRulesSession | undefined): Promise<DocsAccessRules | undefined> {
  return requireRules(await stateLoader(session?.instanceId), DOCS_RULES_LABEL);
}

function hasFolderRule(rules: DocsAccessRules | undefined): boolean {
  return Boolean(rules?.allowedFolders?.length);
}

function hasTitleRule(rules: DocsAccessRules | undefined): boolean {
  return normalizeKeyList(rules?.hiddenTitles).length > 0;
}

function rulesActive(rules: DocsAccessRules | undefined): boolean {
  return Boolean(rules && (rules.readOnly || hasFolderRule(rules) || hasTitleRule(rules)));
}

// ---------------------------------------------------------------------------
// Title matching
// ---------------------------------------------------------------------------

/** True when `title` contains any hidden-title entry (case-insensitive substring). */
export function titleIsHidden(rules: DocsAccessRules | undefined, title: string | null | undefined): boolean {
  const needles = normalizeKeyList(rules?.hiddenTitles);
  if (!needles.length || !title) return false;
  const hay = title.toLowerCase();
  return needles.some(n => hay.includes(n));
}

function upstreamStatus(err: unknown): unknown {
  const e = err as { code?: unknown; status?: unknown; response?: { status?: unknown } };
  return e?.code ?? e?.status ?? e?.response?.status;
}

/**
 * The title of a Drive file, from Drive metadata, falling back to the Docs API
 * for a document Drive will not describe. `null` when neither can read it: the
 * tool's own call then reports the 404/403, which says more than a rule would.
 */
async function lookupTitle(
  drive: drive_v3.Drive,
  docs: docs_v1.Docs | undefined,
  fileId: string,
  isDocument: boolean,
): Promise<string | null> {
  try {
    const { data } = await drive.files.get({ fileId, fields: 'id,name', supportsAllDrives: true });
    return data.name ?? '';
  } catch (err) {
    const status = upstreamStatus(err);
    if (status !== 403 && status !== 404) throw err;
  }
  if (!isDocument || !docs) return null;
  try {
    const { data } = await docs.documents.get({ documentId: fileId, fields: 'title' });
    return data.title ?? '';
  } catch (err) {
    const status = upstreamStatus(err);
    if (status !== 403 && status !== 404) throw err;
    return null;
  }
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

function scopeContext(session: DocsRulesSession): DriveScopeContext {
  return { cacheKey: session.instanceId ?? session.email ?? 'anonymous', label: DOCS_RULES_LABEL };
}

function requireDrive(session: DocsRulesSession | undefined): drive_v3.Drive {
  if (!session?.googleDrive) {
    // Rules are stored but there is no Drive client to check them with: refuse
    // rather than run unchecked.
    throw new AccessRuleDenied(
      `${DOCS_RULES_LABEL}: your access rules need Google Drive access to be checked, and this session has none, so the call was refused.`,
      'rules-unavailable',
    );
  }
  return session.googleDrive;
}

/**
 * Refuse a Drive file (a document, a .docx, an image) outside the allowed
 * folders or carrying a hidden title. `what` names it in the message.
 */
export async function assertDocsFileVisible(
  session: DocsRulesSession | undefined,
  rules: DocsAccessRules | undefined,
  fileId: string,
  what = 'this document',
  opts: { isDocument?: boolean } = {},
): Promise<void> {
  if (!hasFolderRule(rules) && !hasTitleRule(rules)) return;
  const drive = requireDrive(session);
  if (hasFolderRule(rules)) {
    await assertDriveFileInScope(
      drive as unknown as DriveFilesGetter,
      fileId,
      { allowedFolders: rules!.allowedFolders },
      scopeContext(session!),
      what,
    );
  }
  if (hasTitleRule(rules)) {
    const title = await lookupTitle(drive, session!.googleDocs, fileId, opts.isDocument ?? true);
    if (title !== null && titleIsHidden(rules, title)) {
      throw new AccessRuleDenied(
        `${DOCS_RULES_LABEL}: ${what} has a title your access rules hide, so it was not opened.`,
        'hidden',
      );
    }
  }
}

/** Refuse a write tool on a read-only connection. Safe to call before argument validation. */
export function assertDocsToolWritable(rules: DocsAccessRules | undefined, toolName: string): void {
  if (docsToolAccess(toolName).kind === 'write') assertWriteAllowed(rules, DOCS_RULES_LABEL, toolName);
}

function argString(args: Record<string, unknown>, key: string | undefined | null): string | undefined {
  if (!key) return undefined;
  const v = args[key];
  // Exactly as given: the check must be about the ID the tool will use.
  return typeof v === 'string' && v ? v : undefined;
}

/**
 * Everything the rules decide about one call to `toolName` with `args`, before
 * any upstream call the tool itself makes. `list` tools pass here and filter
 * their own results.
 */
export async function checkDocsTool(
  session: DocsRulesSession | undefined,
  rules: DocsAccessRules | undefined,
  toolName: string,
  args: Record<string, unknown>,
): Promise<void> {
  const access = docsToolAccess(toolName);
  if (access.kind === 'exempt' || access.kind === 'list') return;
  if (!rulesActive(rules)) return;

  if (access.kind === 'write') assertWriteAllowed(rules, DOCS_RULES_LABEL, toolName);

  const docKey = access.doc === undefined ? 'documentId' : access.doc;
  if (docKey) {
    const documentId = argString(args, docKey);
    // Every tool that names a document requires its ID; a missing one is the
    // tool's own validation error, so nothing to check here.
    if (documentId) await assertDocsFileVisible(session, rules, documentId, 'this document');
  }

  if (access.kind !== 'write') return;

  const source = argString(args, access.source);
  if (source) await assertDocsFileVisible(session, rules, source, 'the source file', { isDocument: false });

  const driveFile = argString(args, access.driveFile);
  if (driveFile) await assertDocsFileVisible(session, rules, driveFile, 'the image file', { isDocument: false });

  if (toolName === 'insertLocalImage' && hasFolderRule(rules) && !driveFile && args.uploadToSameFolder === false) {
    // An uploaded image would land in My Drive's root, outside every allowed folder.
    throw new AccessRuleDenied(
      `${DOCS_RULES_LABEL}: your access rules allow only some folders, so an uploaded image must go into the document's own folder. ` +
        'Leave uploadToSameFolder on (the default).',
      'not-allowed',
    );
  }

  if (access.createIn && hasFolderRule(rules)) {
    // Under an allowlist a new file must go into an allowed folder: one created
    // in My Drive's root would sit outside what the rules let this connection see.
    await assertDriveCreateTarget(
      requireDrive(session) as unknown as DriveFilesGetter,
      argString(args, access.createIn),
      { allowedFolders: rules!.allowedFolders },
      scopeContext(session!),
    );
  }

  const newTitle = argString(args, access.newTitle);
  if (newTitle && titleIsHidden(rules, newTitle)) {
    throw new AccessRuleDenied(
      `${DOCS_RULES_LABEL}: the new document's title contains a word your access rules hide, so it was not created.`,
      'hidden',
    );
  }
}

// ---------------------------------------------------------------------------
// Listings
// ---------------------------------------------------------------------------

/**
 * Keep the documents the rules let this connection see: no hidden title, and
 * inside an allowed folder. `hidden` is how many were dropped.
 */
export async function filterDocsListing<T extends { id?: string | null; name?: string | null }>(
  session: DocsRulesSession | undefined,
  rules: DocsAccessRules | undefined,
  files: readonly T[],
): Promise<{ kept: T[]; hidden: number }> {
  if (!hasFolderRule(rules) && !hasTitleRule(rules)) return { kept: [...files], hidden: 0 };
  const titled = files.filter(f => !titleIsHidden(rules, f.name));
  let hidden = files.length - titled.length;
  if (!hasFolderRule(rules)) return { kept: titled, hidden };
  const scoped = await filterDriveFilesInScope(
    requireDrive(session) as unknown as DriveFilesGetter,
    titled,
    { allowedFolders: rules!.allowedFolders },
    scopeContext(session!),
  );
  hidden += scoped.hidden;
  return { kept: scoped.kept, hidden };
}

/**
 * A Drive client whose `files.list` answers only with what the rules let this
 * connection see, for handlers (src/google-drive/toolHandlers.ts) that list and
 * render in one step. `counter.hidden` accumulates what it dropped. Every other
 * call goes to the real client unchanged.
 */
export function filteringDriveForListing(
  session: DocsRulesSession | undefined,
  rules: DocsAccessRules | undefined,
  drive: drive_v3.Drive,
  counter: { hidden: number; kept: number },
): drive_v3.Drive {
  const files = new Proxy(drive.files, {
    get(target, prop) {
      if (prop === 'list') {
        return async (...callArgs: unknown[]) => {
          const res = await (target.list as (...a: unknown[]) => Promise<{ data: drive_v3.Schema$FileList }>)
            .apply(target, callArgs);
          const { kept, hidden } = await filterDocsListing(session, rules, res.data.files ?? []);
          counter.hidden += hidden;
          counter.kept += kept.length;
          return { ...res, data: { ...res.data, files: kept } };
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return new Proxy(drive, {
    get(target, prop) {
      if (prop === 'files') return files;
      return Reflect.get(target, prop, target);
    },
  });
}

/**
 * Run a listing handler with the rules applied, and never present a filtered
 * listing as complete: append the hidden count, or, when the rules hid every
 * result, say so instead of the handler's "nothing found".
 */
export async function runDocsListing(
  session: DocsRulesSession | undefined,
  rules: DocsAccessRules | undefined,
  drive: drive_v3.Drive,
  run: (drive: drive_v3.Drive) => Promise<string>,
): Promise<string> {
  if (!hasFolderRule(rules) && !hasTitleRule(rules)) return run(drive);
  const counter = { hidden: 0, kept: 0 };
  const text = await run(filteringDriveForListing(session, rules, drive, counter));
  if (!counter.hidden) return text;
  const note = hiddenByRulesNote(counter.hidden);
  if (counter.kept === 0) {
    return `No Google Docs you can see through this connection matched. ${note}`;
  }
  return `${text.trimEnd()}\n\n${note}`;
}

// ---------------------------------------------------------------------------
// MCP registration wrapper
// ---------------------------------------------------------------------------

type AnyTool = { name: string; execute: (args: any, context: any) => Promise<any> };

/**
 * Make every tool later added to `server` check the rules before its own body.
 * Apply it right after `instrumentServer(...)`, so a refusal is still recorded
 * in usage analytics. Throws at registration for an unclassified tool.
 */
export function withDocsAccessRules<S extends { addTool: (tool: any) => unknown }>(server: S): S {
  // `register`, not `addTool`: the REST-coverage guard reads every `addTool(` call
  // in this directory as a tool registration.
  const register = server.addTool.bind(server);
  (server as { addTool: (tool: AnyTool) => unknown }).addTool = (tool: AnyTool) => {
    const access = docsToolAccess(tool.name);
    // Listing tools load the rules themselves, because only they can filter
    // what comes back (runDocsListing).
    if (access.kind === 'exempt' || access.kind === 'list') return register(tool);
    const execute = tool.execute;
    return register({
      ...tool,
      execute: async (args: any, context: any) => {
        const session = context?.session as DocsRulesSession | undefined;
        const rules = await loadDocsRules(session);
        await checkDocsTool(session, rules, tool.name, (args ?? {}) as Record<string, unknown>);
        return execute.call(tool, args, context);
      },
    });
  };
  return server;
}

// src/google-drive/server.ts
import { FastMCP } from 'fastmcp';
import { instrumentServer } from '../usage/instrumentServer.js';
import { z } from 'zod';

import { UserSession } from '../userSession.js';
import { createMcpAuthenticateHandler } from '../mcpAuthenticate.js';
import { DocumentIdParameter, SharedDriveParameters } from '../types.js';
import {
  getDriveClient,
  getDocsClient,
  handleGetDocumentInfo,
  handleCreateFolder,
  handleListFolderContents,
  handleGetFolderInfo,
  handleMoveFile,
  handleCopyFile,
  handleRenameFile,
  handleDeleteFile,
  handleCreateDocument,
  handleCreateFromTemplate,
  handleListSharedDrives,
  handleDownloadDriveFile,
  handleGetFilePermissions,
  handleShareDriveFile,
  handleCheckPublicAccess,
} from './toolHandlers.js';
import {
  listDriveChangesSchema,
  performListDriveChanges,
  performSearchDriveFiles,
  performUploadDriveFile,
  searchDriveFilesSchema,
  uploadDriveFileSchema,
  createDriveUploadSessionSchema,
  performCreateDriveUploadSession,
} from './filesOps.js';
import {
  createFolderSchema,
  moveFileSchema,
  copyFileSchema,
  renameFileSchema,
  deleteFileSchema,
  createDocumentSchema,
  createFromTemplateSchema,
  shareDriveFileSchema,
} from './schemas.js';
import { describeDriveError } from './driveErrors.js';
import { UserError } from 'fastmcp';
import type { drive_v3 } from 'googleapis';
import { registerMintRestBearerForCurl } from '../sharedTools/mintRestBearerForCurl.js';
import { registerListRestEndpoints } from '../sharedTools/listRestEndpoints.js';
import { enforceRulesOnServer, ruleContextOf } from './fileRules.js';
import {
  DRIVE_RULES_LABEL,
  DRIVE_TOOL_ACCESS,
  filterDriveChanges,
  filterDriveListing,
  filterSharedDrives,
  type DriveAccessRules,
} from './accessRules.js';
import { hiddenByRulesNote } from '../accessRules/driveScope.js';

const driveServer = instrumentServer(new FastMCP<UserSession>({
  name: 'Google Drive MCP Server',
  version: '1.0.0',
  authenticate: createMcpAuthenticateHandler(process.env.MCP_SLUG || 'google-drive'),
}), 'google-drive');

// Access rules bind every tool registered below: the table in accessRules.ts
// classifies each one, and a tool missing from it throws here at registration.
enforceRulesOnServer(driveServer, DRIVE_TOOL_ACCESS, DRIVE_RULES_LABEL);

registerMintRestBearerForCurl(driveServer);
registerListRestEndpoints(driveServer);

driveServer.addTool({
  name: 'getDocumentInfo',
  annotations: { readOnlyHint: true },
  description: 'Gets detailed information about a specific Google Document (works with shared drives).',
  parameters: DocumentIdParameter,
  execute: async (args, { log, session }) => handleGetDocumentInfo(getDriveClient(session), args, log),
});

driveServer.addTool({
  name: 'createFolder',
  annotations: { readOnlyHint: false },
  description: 'Creates a new folder in Google Drive or a shared drive.',
  parameters: createFolderSchema,
  execute: async (args, { log, session }) => handleCreateFolder(getDriveClient(session), args, log),
});

driveServer.addTool({
  name: 'listFolderContents',
  annotations: { readOnlyHint: true },
  description: 'Lists the contents of a specific folder in Google Drive or a shared drive.',
  parameters: z.object({
    folderId: z.string().describe('ID of the folder to list contents of. Use "root" for the root Drive folder. For shared drives, use the shared drive ID.'),
    includeSubfolders: z.boolean().optional().default(true).describe('Whether to include subfolders in results.'),
    includeFiles: z.boolean().optional().default(true).describe('Whether to include files in results.'),
    maxResults: z.number().int().min(1).max(100).optional().default(50).describe('Maximum number of items to return.'),
    pageToken: z.string().optional().describe('Token from a previous call, to list the next page.'),
  }).merge(SharedDriveParameters),
  execute: async (args, context) => {
    const rules = ruleContextOf<DriveAccessRules>(context);
    return handleListFolderContents(getDriveClient(context.session), args, context.log, (items) => filterDriveListing(rules, items));
  },
});

driveServer.addTool({
  name: 'getFolderInfo',
  annotations: { readOnlyHint: true },
  description: 'Gets detailed information about a specific folder in Google Drive or a shared drive.',
  parameters: z.object({
    folderId: z.string().describe('ID of the folder to get information about.'),
  }),
  execute: async (args, { log, session }) => handleGetFolderInfo(getDriveClient(session), args, log),
});

driveServer.addTool({
  name: 'moveFile',
  annotations: { readOnlyHint: false },
  description: 'Moves a file or folder to a different location in Google Drive (works with shared drives). Set removeFromAllParents to true to move it: by default the original stays where it is and a copy is put in the destination.',
  parameters: moveFileSchema,
  execute: async (args, { log, session }) => handleMoveFile(getDriveClient(session), args, log),
});

driveServer.addTool({
  name: 'copyFile',
  annotations: { readOnlyHint: false },
  description: 'Creates a copy of an existing Google Drive file or document (works with shared drives). For a brand-new blank document, use createDocument instead.',
  parameters: copyFileSchema,
  execute: async (args, { log, session }) => handleCopyFile(getDriveClient(session), args, log),
});

driveServer.addTool({
  name: 'renameFile',
  annotations: { readOnlyHint: false },
  description: 'Renames a file or folder in Google Drive (works with shared drives).',
  parameters: renameFileSchema,
  execute: async (args, { log, session }) => handleRenameFile(getDriveClient(session), args, log),
});

driveServer.addTool({
  name: 'deleteFile',
  annotations: { readOnlyHint: false, destructiveHint: true },
  description: 'Deletes a file or folder from Google Drive (works with shared drives): moves it to the trash, where it can be restored, or with skipTrash deletes it permanently.',
  parameters: deleteFileSchema,
  execute: async (args, { log, session }) => handleDeleteFile(getDriveClient(session), args, log),
});

driveServer.addTool({
  name: 'createDocument',
  annotations: { readOnlyHint: false },
  description: 'Creates a new Google Document (works with shared drives).',
  parameters: createDocumentSchema,
  execute: async (args, { log, session }) =>
    handleCreateDocument(getDriveClient(session), () => getDocsClient(session), args, log),
});

driveServer.addTool({
  name: 'createFromTemplate',
  annotations: { readOnlyHint: false },
  description: 'Creates a new Google Document from an existing document template (works with shared drives).',
  parameters: createFromTemplateSchema,
  execute: async (args, { log, session }) =>
    handleCreateFromTemplate(getDriveClient(session), () => getDocsClient(session), args, log),
});

driveServer.addTool({
  name: 'listSharedDrives',
  annotations: { readOnlyHint: true },
  description: 'Lists shared drives (Team Drives) the user has access to.',
  parameters: z.object({
    maxResults: z.number().int().min(1).max(100).optional().default(20).describe('Maximum number of shared drives to return (1-100).'),
    query: z.string().optional().describe('Filter shared drives by name (case insensitive partial match).'),
  }),
  execute: async (args, context) => {
    const rules = ruleContextOf<DriveAccessRules>(context);
    return handleListSharedDrives(getDriveClient(context.session), args, context.log, (drives) => filterSharedDrives(rules, drives));
  },
});

driveServer.addTool({
  name: 'downloadDriveFile',
  annotations: { readOnlyHint: true },
  description: 'Download/export a Google Drive file. For Google Workspace files (Docs, Sheets, Slides), exports to a chosen format (PDF, DOCX, XLSX, PPTX, CSV) and saves the exported file to Drive. For binary files, returns the direct download link.',
  parameters: z.object({
    fileId: z.string().describe('The Drive file ID to download/export.'),
    exportFormat: z.enum(['pdf', 'docx', 'xlsx', 'pptx', 'csv']).optional().describe('Export format for Google Workspace files. Auto-detected from mime type if omitted.'),
    folderId: z.string().optional().describe('Optional Drive folder ID to save the exported file in.'),
  }),
  execute: async (args, { log, session }) => (await handleDownloadDriveFile(getDriveClient(session), args, log)) as string,
});

driveServer.addTool({
  name: 'getFilePermissions',
  annotations: { readOnlyHint: true },
  description: 'Retrieve all permissions on a Google Drive file or folder. Shows who has access, their roles, and sharing status.',
  parameters: z.object({
    fileId: z.string().describe('The Drive file or folder ID.'),
  }),
  execute: async (args, { log, session }) => (await handleGetFilePermissions(getDriveClient(session), args, log)) as string,
});

driveServer.addTool({
  name: 'shareDriveFile',
  annotations: { readOnlyHint: false },
  description: 'Share a Google Drive file or folder by creating a permission. Required fields by type: type=user|group → emailAddress; type=domain → domain; type=anyone → no extra field.',
  parameters: shareDriveFileSchema,
  execute: async (args, { log, session }) => (await handleShareDriveFile(getDriveClient(session), args, log)) as string,
});

driveServer.addTool({
  name: 'checkPublicAccess',
  annotations: { readOnlyHint: true },
  description: 'List the file\'s direct permissions and report whether an "anyone with link" grant exists on the file itself. Does NOT follow folder-inherited, domain-wide, or shared-drive policies, so a file inside a public folder may report private here.',
  parameters: z.object({
    fileId: z.string().describe('The Drive file ID to check.'),
  }),
  execute: async (args, { log, session }) => (await handleCheckPublicAccess(getDriveClient(session), args, log)) as string,
});

/** One line per file, shared by search and the change feed. */
function fileLine(file: drive_v3.Schema$File): string {
  const modified = file.modifiedTime ? new Date(file.modifiedTime).toISOString().slice(0, 16).replace('T', ' ') : 'unknown';
  const by = file.lastModifyingUser?.displayName ? ` by ${file.lastModifyingUser.displayName}` : '';
  return `**${file.name}** (${file.mimeType})\n   ID: ${file.id} · modified ${modified}${by}${file.driveId ? ' · shared drive' : ''}\n   ${file.webViewLink ?? ''}`;
}

/** Drive errors in Google's own words (403 reason, 404), not a guessed cause. */
function driveFailure(error: any, what: string): never {
  if (error instanceof UserError) throw error;
  throw new UserError(describeDriveError(error, what, 'https://www.googleapis.com/auth/drive'));
}

driveServer.addTool({
  name: 'searchDriveFiles',
  annotations: { readOnlyHint: true },
  description: 'Searches all of Drive (any file type, any folder) by name or content, or lists recently modified files when no query is given. Paginated.',
  parameters: searchDriveFilesSchema,
  execute: async (args, context) => {
    const { log, session } = context;
    log.info(`searchDriveFiles: ${args.query ?? '(recent)'} type=${args.mimeType ?? 'any'}`);
    let r: Awaited<ReturnType<typeof performSearchDriveFiles>>;
    try { r = await performSearchDriveFiles(getDriveClient(session), args); } catch (e) { driveFailure(e, 'search Drive'); }
    const { kept: files, hidden } = await filterDriveListing(ruleContextOf<DriveAccessRules>(context), r.files);
    const more = r.nextPageToken ? `\nMORE results: call again with pageToken "${r.nextPageToken}".` : '';
    const partial = r.incompleteSearch ? '\nDrive could not search every location (incompleteSearch), so files may be missing even without more pages.' : '';
    const hiddenNote = hidden ? `\n${hiddenByRulesNote(hidden)}` : '';
    if (files.length === 0) return `No files ${hidden ? 'shown' : 'found'}.${hiddenNote}${more}${partial}`;
    return `${files.length} file(s), sorted by ${r.sortedBy}:\n\n${files.map((f, i) => `${i + 1}. ${fileLine(f)}`).join('\n\n')}${hiddenNote}${more}${partial}`;
  },
});

driveServer.addTool({
  name: 'listDriveChanges',
  annotations: { readOnlyHint: true },
  description: 'Follows the Drive change feed: what was created, edited, trashed or removed since a token. First call (no pageToken) returns the token to poll with.',
  parameters: listDriveChangesSchema,
  execute: async (args, context) => {
    const { log, session } = context;
    log.info(`listDriveChanges: ${args.pageToken ? 'from token' : 'start'}`);
    let r: Awaited<ReturnType<typeof performListDriveChanges>>;
    try { r = await performListDriveChanges(getDriveClient(session), args); } catch (e) { driveFailure(e, 'read the change feed'); }
    if (r.startPageToken) {
      return `Change feed started. Nothing is listed yet: Drive records changes from now on. Call again later with pageToken "${r.startPageToken}".`;
    }
    const { kept: changes, hidden } = await filterDriveChanges(ruleContextOf<DriveAccessRules>(context), r.changes);
    const hiddenNote = hidden ? `\n${hiddenByRulesNote(hidden)}` : '';
    const lines = changes.map((c, i) => {
      const when = c.time ?? 'unknown time';
      if (c.removed || !c.file) return `${i + 1}. ${when} — file ${c.fileId} removed or no longer visible to you`;
      return `${i + 1}. ${when} — ${c.file.trashed ? 'TRASHED ' : ''}${fileLine(c.file)}`;
    });
    const next = r.nextPageToken
      ? `\nMORE changes are waiting: call again now with pageToken "${r.nextPageToken}".`
      : `\nEnd of feed. Poll later with pageToken "${r.newStartPageToken}".`;
    return `${changes.length} change(s):\n\n${lines.join('\n') || '(none)'}${hiddenNote}${next}`;
  },
});

driveServer.addTool({
  name: 'uploadDriveFile',
  annotations: { readOnlyHint: false },
  description: 'Uploads a file (base64 bytes or text) to Drive, optionally converting it into a Google Doc, Sheet or Slides. Up to 20 MB.',
  parameters: uploadDriveFileSchema,
  execute: async (args, { log, session }) => {
    log.info(`uploadDriveFile: ${args.fileName} (${args.sourceMimeType})${args.convertTo ? ` → ${args.convertTo}` : ''}`);
    let r: Awaited<ReturnType<typeof performUploadDriveFile>>;
    try { r = await performUploadDriveFile(getDriveClient(session), args); } catch (e) { driveFailure(e, 'upload the file'); }
    const conversion = args.convertTo
      ? (r.converted ? ` Converted to a Google ${args.convertTo}.` : ` Conversion to a Google ${args.convertTo} was asked for, but Drive stored it as ${r.file.mimeType}.`)
      : '';
    return `Uploaded "${r.file.name}" (${r.bytes} bytes) — ID ${r.file.id}.${conversion}\n${r.file.webViewLink ?? ''}`;
  },
});

driveServer.addTool({
  name: 'createDriveUploadSession',
  annotations: { readOnlyHint: false },
  description: 'For files too big for uploadDriveFile (over 20 MB): opens a Drive resumable upload and returns its upload URL. '
    + 'A client with a shell then PUTs the file to that URL (curl command included), straight to Google; the response to the PUT is the new file. '
    + 'Treat the URL as a secret: anyone holding it can upload that one file into this Drive for about a week. Nothing is created until the bytes arrive. '
    + 'convertTo is checked against what Drive can import.',
  parameters: createDriveUploadSessionSchema,
  execute: async (args, { log, session }) => {
    log.info(`createDriveUploadSession: ${args.fileName} (${args.sourceMimeType})${args.convertTo ? ` → ${args.convertTo}` : ''}`);
    let r: Awaited<ReturnType<typeof performCreateDriveUploadSession>>;
    try { r = await performCreateDriveUploadSession(getDriveClient(session), args); } catch (e) { driveFailure(e, 'open the upload session'); }
    return `Upload session opened for "${args.fileName}". PUT the file to this URL (keep it private):\n${r.uploadUrl}\n\n`
      + `curl -X PUT -H 'Content-Type: ${r.contentType}' --upload-file <path-to-file> '${r.uploadUrl}'`;
  },
});

export { driveServer };

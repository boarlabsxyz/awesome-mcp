// src/google-drive/toolHandlers.ts
// Pure tool handler functions for Google Drive — testable with mocked clients.
import { UserError } from 'fastmcp';
import { docs_v1, drive_v3 } from 'googleapis';
import {
  resolveExportFormat,
  formatExportResult,
  formatBinaryFileInfo,
  getFileAndPermissions,
  handleDriveError,
  formatPermissionsList,
  validateShareArgs,
  formatShareTarget,
  formatPublicAccessResult,
} from './driveHelpers.js';

type Log = { info: (msg: string) => void; error: (msg: string) => void; warn: (msg: string) => void };

// --- Session client getters ---
export function getDriveClient(session?: { googleDrive?: drive_v3.Drive }): drive_v3.Drive {
  if (session?.googleDrive) return session.googleDrive;
  throw new UserError("Google Drive client is not available. Make sure you have granted drive access.");
}

export function getDocsClient(session?: { googleDocs?: docs_v1.Docs }): docs_v1.Docs {
  if (session?.googleDocs) return session.googleDocs;
  throw new UserError("Google Docs client is not available. Make sure you have granted documents access.");
}

// --- Shared drive query builder ---
export interface SharedDriveArgs {
  includeSharedDrives?: boolean;
  driveId?: string;
  corpora?: 'user' | 'drive' | 'allDrives' | 'domain';
}

// Escape a string literal for safe use inside a Drive API `q` query.
// See https://developers.google.com/drive/api/guides/ref-search-terms#string
export function escapeDriveQueryLiteral(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

export function buildSharedDriveParams(args: SharedDriveArgs): Record<string, any> {
  if (args.corpora === 'drive' && !args.driveId) {
    throw new UserError("driveId is required when corpora is 'drive'.");
  }
  // A driveId only makes sense for shared-drive queries, so force shared-drive
  // support on regardless of includeSharedDrives.
  const supportsAllDrives = args.driveId ? true : args.includeSharedDrives !== false;
  const params: any = { supportsAllDrives };
  if (supportsAllDrives) params.includeItemsFromAllDrives = true;
  if (args.driveId) {
    params.driveId = args.driveId;
    params.corpora = 'drive';
  } else if (args.corpora) {
    params.corpora = args.corpora;
  } else if (supportsAllDrives) {
    params.corpora = 'allDrives';
  }
  return params;
}

// --- Listing/search formatters ---
function formatFileListEntry(file: drive_v3.Schema$File, index: number, opts: { showModifiedFull?: boolean; lastModifier?: string } = {}): string {
  const modifiedDate = file.modifiedTime
    ? (opts.showModifiedFull ? new Date(file.modifiedTime).toLocaleString() : new Date(file.modifiedTime).toLocaleDateString())
    : 'Unknown';
  const owner = file.owners?.[0]?.displayName || 'Unknown';
  const driveInfo = file.driveId ? ` (Shared Drive)` : '';
  let result = `${index + 1}. **${file.name}**${driveInfo}\n`;
  result += `   ID: ${file.id}\n`;
  if (opts.lastModifier) {
    result += `   Last Modified: ${modifiedDate} by ${opts.lastModifier}\n`;
  } else {
    result += `   Modified: ${modifiedDate}\n`;
  }
  result += `   Owner: ${owner}\n`;
  if (file.driveId) result += `   Drive ID: ${file.driveId}\n`;
  result += `   Link: ${file.webViewLink}\n\n`;
  return result;
}

// --- Handlers ---

/**
 * Say what Google said.
 *
 * A Drive 403 carries a machine-readable `reason` (insufficientFilePermissions,
 * domainPolicy, appNotAuthorizedToFile, rateLimitExceeded, ...) and a prose
 * message naming the actual cause. Collapsing all of that into "Make sure you
 * have granted Google Drive access" asserts one cause for every 403, and when
 * that guess is wrong it sends people to reconnect a connection that is working
 * -- which is exactly what happened with listGoogleDocs, where an unqueried call
 * succeeded on the same token that a queried one rejected.
 *
 * The googleapis client puts the detail in different places depending on how the
 * error was raised, hence the fallbacks.
 */
export function describeDriveForbidden(error: any): string {
  const fromErrors = error?.errors?.[0] ?? error?.response?.data?.error?.errors?.[0];
  const reason: string | undefined = fromErrors?.reason;
  const detail: string | undefined =
    error?.response?.data?.error?.message ?? fromErrors?.message ?? error?.message;

  const parts = [`Google Drive refused this request (403${reason ? `: ${reason}` : ''})`];
  if (detail && detail !== reason) parts.push(detail);
  parts.push(
    'If other Drive calls succeed on this account, the connection is fine and the reason above is the cause -- reconnecting will not change it.',
  );
  return parts.join('. ');
}

export async function handleListGoogleDocs(
  drive: drive_v3.Drive,
  args: { maxResults: number; query?: string; orderBy: 'name' | 'modifiedTime' | 'createdTime' } & SharedDriveArgs,
  log: Log
): Promise<string> {
  log.info(`Listing Google Docs. Query: ${args.query || 'none'}, Max: ${args.maxResults}, Order: ${args.orderBy}`);
  try {
    let queryString = "mimeType='application/vnd.google-apps.document' and trashed=false";
    if (args.query) {
      const q = escapeDriveQueryLiteral(args.query);
      queryString += ` and (name contains '${q}' or fullText contains '${q}')`;
    }
    const response = await drive.files.list({
      q: queryString,
      pageSize: args.maxResults,
      // No sort when a query is present. Drive answers 403 to any orderBy on a
      // query containing a fullText term, and says so:
      //
      //   "Sorting is not supported for queries with fullText terms. Results
      //    are always in descending relevance order."
      //
      // So orderBy was never honoured for a search anyway -- passing one only
      // turned a working call into a 403. handleSearchGoogleDocs survived this
      // for an unrelated reason: it happens to pass 'modifiedTime desc', which
      // Drive tolerates where it rejects a bare 'modifiedTime'. That is a quirk,
      // not a contract, so neither handler builds on it.
      ...(args.query ? {} : { orderBy: args.orderBy === 'name' ? 'name' : args.orderBy }),
      // Same projection as handleSearchGoogleDocs, deliberately.
      //
      // Aligned for consistency and a smaller payload, NOT as a fix: this was
      // once believed to be the cause of the 403 above, on the reasoning that it
      // was the only remaining difference between this call and the one in
      // handleSearchGoogleDocs. It was not -- the cause was the orderBy, which
      // Drive had reported all along in an error message this handler discarded.
      //
      // Nothing is lost: formatFileListEntry renders name, id, modifiedTime,
      // owners[0].displayName, driveId and webViewLink, and never reads `size`
      // or an owner's emailAddress.
      fields: 'files(id,name,modifiedTime,createdTime,webViewLink,owners(displayName),parents,driveId)',
      ...buildSharedDriveParams(args),
    });
    const files = response.data.files || [];
    if (files.length === 0) return "No Google Docs found matching your criteria.";
    let result = `Found ${files.length} Google Document(s):\n\n`;
    files.forEach((file, index) => { result += formatFileListEntry(file, index); });
    return result;
  } catch (error: any) {
    log.error(`Error listing Google Docs: ${error.message || error}`);
    if (error.code === 403) throw new UserError(describeDriveForbidden(error));
    throw new UserError(`Failed to list documents: ${error.message || 'Unknown error'}`);
  }
}

export async function handleSearchGoogleDocs(
  drive: drive_v3.Drive,
  args: { searchQuery: string; searchIn: 'name' | 'content' | 'both'; maxResults: number; modifiedAfter?: string } & SharedDriveArgs,
  log: Log
): Promise<string> {
  log.info(`Searching Google Docs for: "${args.searchQuery}" in ${args.searchIn}`);
  try {
    let queryString = "mimeType='application/vnd.google-apps.document' and trashed=false";
    const sq = escapeDriveQueryLiteral(args.searchQuery);
    if (args.searchIn === 'name') {
      queryString += ` and name contains '${sq}'`;
    } else if (args.searchIn === 'content') {
      queryString += ` and fullText contains '${sq}'`;
    } else {
      queryString += ` and (name contains '${sq}' or fullText contains '${sq}')`;
    }
    if (args.modifiedAfter) queryString += ` and modifiedTime > '${escapeDriveQueryLiteral(args.modifiedAfter)}'`;
    const response = await drive.files.list({
      q: queryString,
      pageSize: args.maxResults,
      // Only a name-only search may be sorted. Drive rejects sorting on any
      // query carrying a fullText term; this call has survived only because
      // 'modifiedTime desc' is tolerated where a bare field name is not, which
      // is not something to depend on. The sort is ignored for those searches
      // regardless -- fullText results come back in relevance order.
      ...(args.searchIn === 'name' ? { orderBy: 'modifiedTime desc' } : {}),
      fields: 'files(id,name,modifiedTime,createdTime,webViewLink,owners(displayName),parents,driveId)',
      ...buildSharedDriveParams(args),
    });
    const files = response.data.files || [];
    if (files.length === 0) return `No Google Docs found containing "${args.searchQuery}".`;
    let result = `Found ${files.length} document(s) matching "${args.searchQuery}":\n\n`;
    files.forEach((file, index) => { result += formatFileListEntry(file, index); });
    return result;
  } catch (error: any) {
    log.error(`Error searching Google Docs: ${error.message || error}`);
    if (error.code === 403) throw new UserError("Permission denied. Make sure you have granted Google Drive access to the application.");
    throw new UserError(`Failed to search documents: ${error.message || 'Unknown error'}`);
  }
}

export async function handleGetRecentGoogleDocs(
  drive: drive_v3.Drive,
  args: { maxResults: number; daysBack: number } & SharedDriveArgs,
  log: Log
): Promise<string> {
  log.info(`Getting recent Google Docs: ${args.maxResults} results, ${args.daysBack} days back`);
  try {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - args.daysBack);
    const queryString = `mimeType='application/vnd.google-apps.document' and trashed=false and modifiedTime > '${cutoffDate.toISOString()}'`;
    const response = await drive.files.list({
      q: queryString,
      pageSize: args.maxResults,
      // Sortable: this query has no fullText term, only mimeType / trashed /
      // modifiedTime, so Drive's no-sorting-with-fullText rule does not apply.
      orderBy: 'modifiedTime desc',
      fields: 'files(id,name,modifiedTime,createdTime,webViewLink,owners(displayName),lastModifyingUser(displayName),driveId)',
      ...buildSharedDriveParams(args),
    });
    const files = response.data.files || [];
    if (files.length === 0) return `No Google Docs found that were modified in the last ${args.daysBack} days.`;
    let result = `${files.length} recently modified Google Document(s) (last ${args.daysBack} days):\n\n`;
    files.forEach((file, index) => {
      const lastModifier = file.lastModifyingUser?.displayName || 'Unknown';
      result += formatFileListEntry(file, index, { showModifiedFull: true, lastModifier });
    });
    return result;
  } catch (error: any) {
    log.error(`Error getting recent Google Docs: ${error.message || error}`);
    if (error.code === 403) throw new UserError("Permission denied. Make sure you have granted Google Drive access to the application.");
    throw new UserError(`Failed to get recent documents: ${error.message || 'Unknown error'}`);
  }
}

export async function handleGetDocumentInfo(
  drive: drive_v3.Drive,
  args: { documentId: string },
  log: Log
): Promise<string> {
  log.info(`Getting info for document: ${args.documentId}`);
  try {
    const response = await drive.files.get({
      fileId: args.documentId,
      supportsAllDrives: true,
      fields: 'id,name,description,mimeType,size,createdTime,modifiedTime,webViewLink,owners(displayName,emailAddress),lastModifyingUser(displayName,emailAddress),shared,parents,version,driveId',
    });
    const file = response.data;
    if (!file) throw new UserError(`Document with ID ${args.documentId} not found.`);
    const createdDate = file.createdTime ? new Date(file.createdTime).toLocaleString() : 'Unknown';
    const modifiedDate = file.modifiedTime ? new Date(file.modifiedTime).toLocaleString() : 'Unknown';
    const owner = file.owners?.[0];
    const lastModifier = file.lastModifyingUser;
    let result = `**Document Information:**\n\n`;
    result += `**Name:** ${file.name}\n**ID:** ${file.id}\n**Type:** Google Document\n`;
    if (file.driveId) result += `**Location:** Shared Drive (ID: ${file.driveId})\n`;
    result += `**Created:** ${createdDate}\n**Last Modified:** ${modifiedDate}\n`;
    if (owner) result += `**Owner:** ${owner.displayName} (${owner.emailAddress})\n`;
    if (lastModifier) result += `**Last Modified By:** ${lastModifier.displayName} (${lastModifier.emailAddress})\n`;
    result += `**Shared:** ${file.shared ? 'Yes' : 'No'}\n**View Link:** ${file.webViewLink}\n`;
    if (file.description) result += `**Description:** ${file.description}\n`;
    return result;
  } catch (error: any) {
    if (error instanceof UserError) throw error;
    log.error(`Error getting document info: ${error.message || error}`);
    if (error.code === 404) throw new UserError(`Document not found (ID: ${args.documentId}).`);
    if (error.code === 403) throw new UserError("Permission denied. Make sure you have access to this document.");
    throw new UserError(`Failed to get document info: ${error.message || 'Unknown error'}`);
  }
}

// --- Write ops ---
// Each returns what Drive answered and lets Drive's error through with its
// status, for the REST routes (src/google-drive/restRoutes.ts) to map. The
// handle* functions below format the same result for the MCP tools.

export async function performCreateFolder(
  drive: drive_v3.Drive,
  args: { name: string; parentFolderId?: string },
): Promise<drive_v3.Schema$File> {
  const folderMetadata: drive_v3.Schema$File = {
    name: args.name,
    mimeType: 'application/vnd.google-apps.folder',
  };
  if (args.parentFolderId) folderMetadata.parents = [args.parentFolderId];
  const response = await drive.files.create({
    requestBody: folderMetadata,
    supportsAllDrives: true,
    fields: 'id,name,parents,webViewLink,driveId',
  });
  return response.data;
}

/** Moves the item, or (removeFromAllParents false) copies it into newParentId. */
export async function performMoveFile(
  drive: drive_v3.Drive,
  args: { fileId: string; newParentId: string; removeFromAllParents: boolean },
): Promise<{ name: string | null | undefined; file: drive_v3.Schema$File; action: 'moved' | 'copied' }> {
  const fileInfo = await drive.files.get({
    fileId: args.fileId,
    supportsAllDrives: true,
    fields: 'name,parents',
  });
  const currentParents = fileInfo.data.parents || [];
  if (args.removeFromAllParents) {
    const updateParams: any = {
      fileId: args.fileId,
      addParents: args.newParentId,
      supportsAllDrives: true,
      fields: 'id,name,parents,driveId',
    };
    if (currentParents.length > 0) {
      updateParams.removeParents = currentParents.join(',');
    }
    const response = await drive.files.update(updateParams);
    return { name: fileInfo.data.name, file: response.data, action: 'moved' };
  }
  const response = await drive.files.copy({
    fileId: args.fileId,
    supportsAllDrives: true,
    requestBody: { parents: [args.newParentId] },
    fields: 'id,name,parents,driveId',
  });
  return { name: fileInfo.data.name, file: response.data, action: 'copied' };
}

export async function performCopyFile(
  drive: drive_v3.Drive,
  args: { fileId: string; newName?: string; parentFolderId?: string },
): Promise<drive_v3.Schema$File> {
  const originalFile = await drive.files.get({
    fileId: args.fileId,
    supportsAllDrives: true,
    fields: 'name,parents',
  });
  const copyMetadata: drive_v3.Schema$File = {
    name: args.newName || `Copy of ${originalFile.data.name}`,
  };
  if (args.parentFolderId) copyMetadata.parents = [args.parentFolderId];
  else if (originalFile.data.parents) copyMetadata.parents = originalFile.data.parents;
  const response = await drive.files.copy({
    fileId: args.fileId,
    supportsAllDrives: true,
    requestBody: copyMetadata,
    fields: 'id,name,webViewLink,driveId',
  });
  return response.data;
}

export async function performRenameFile(
  drive: drive_v3.Drive,
  args: { fileId: string; newName: string },
): Promise<drive_v3.Schema$File> {
  const response = await drive.files.update({
    fileId: args.fileId,
    supportsAllDrives: true,
    requestBody: { name: args.newName },
    fields: 'id,name,webViewLink',
  });
  return response.data;
}

/** Moves the item to the trash, and asks Drive for `trashed` so the caller can confirm it. */
export async function performTrashFile(drive: drive_v3.Drive, fileId: string): Promise<drive_v3.Schema$File> {
  const response = await drive.files.update({
    fileId,
    supportsAllDrives: true,
    requestBody: { trashed: true },
    fields: 'id,name,trashed',
  });
  return response.data;
}

export type TemplateReplacements =
  | { applied: true; occurrencesChanged: Record<string, number> }
  | { applied: false; error: string };

const GOOGLE_DOC_MIME = 'application/vnd.google-apps.document';

/**
 * Copies the template, then applies the replacements. The copy is kept when
 * the replacements fail, so that outcome is reported, not thrown.
 */
export async function performCreateFromTemplate(
  drive: drive_v3.Drive,
  docsGetter: () => docs_v1.Docs,
  args: { templateId: string; newTitle: string; parentFolderId?: string; replacements?: Record<string, string> },
): Promise<{ document: drive_v3.Schema$File; replacements: TemplateReplacements | null }> {
  // Checked before copying: anything else would be copied whole and answered
  // as a new document, with the Docs replacements failing after the fact.
  const template = await drive.files.get({ fileId: args.templateId, supportsAllDrives: true, fields: 'mimeType' });
  if (template.data.mimeType !== GOOGLE_DOC_MIME) {
    throw new UserError(`The template must be a Google Doc; this one is ${template.data.mimeType || 'of unknown type'}.`);
  }
  // Root unless told otherwise, as the parameter promises. Left unset, Drive
  // would put the copy beside the template and give it that folder's sharing,
  // with the replacement text in it.
  const copyMetadata: drive_v3.Schema$File = { name: args.newTitle, parents: [args.parentFolderId || 'root'] };
  const response = await drive.files.copy({
    fileId: args.templateId,
    supportsAllDrives: true,
    requestBody: copyMetadata,
    fields: 'id,name,webViewLink,driveId',
  });
  const document = response.data;
  const entries = Object.entries(args.replacements ?? {});
  if (entries.length === 0) return { document, replacements: null };
  try {
    const result = await docsGetter().documents.batchUpdate({
      documentId: document.id!,
      requestBody: {
        requests: entries.map(([searchText, replaceText]) => ({
          replaceAllText: { containsText: { text: searchText, matchCase: false }, replaceText },
        })),
      },
    });
    // One reply per request, in order; 0 means the text was not in the template.
    const replies = result?.data?.replies ?? [];
    const occurrencesChanged = Object.fromEntries(
      entries.map(([searchText], i) => [searchText, replies[i]?.replaceAllText?.occurrencesChanged ?? 0]),
    );
    return { document, replacements: { applied: true, occurrencesChanged } };
  } catch (error: any) {
    return { document, replacements: { applied: false, error: error?.message || String(error) } };
  }
}

/** Creates the permission, then reads the file back for its name and link. */
export async function performShareDriveFile(
  drive: drive_v3.Drive,
  args: {
    fileId: string;
    role: 'reader' | 'writer' | 'commenter';
    type: 'user' | 'group' | 'domain' | 'anyone';
    emailAddress?: string;
    domain?: string;
    sendNotification?: boolean;
    expirationTime?: string;
  },
): Promise<{ permission: drive_v3.Schema$Permission; file: drive_v3.Schema$File }> {
  validateShareArgs(args);
  // Read first: a lookup that failed after the grant would report a share
  // that had in fact happened as a failure.
  const fileInfo = await drive.files.get({
    fileId: args.fileId,
    supportsAllDrives: true,
    fields: 'name,webViewLink',
  });
  const isUserOrGroup = args.type === 'user' || args.type === 'group';
  const permissionBody: drive_v3.Schema$Permission = { role: args.role, type: args.type };
  if (args.emailAddress) permissionBody.emailAddress = args.emailAddress;
  if (args.domain) permissionBody.domain = args.domain;
  if (isUserOrGroup && args.expirationTime) permissionBody.expirationTime = args.expirationTime;
  const createParams: drive_v3.Params$Resource$Permissions$Create = {
    fileId: args.fileId,
    supportsAllDrives: true,
    requestBody: permissionBody,
  };
  if (isUserOrGroup) createParams.sendNotificationEmail = args.sendNotification ?? true;
  const permission = await drive.permissions.create(createParams);
  return { permission: permission.data, file: fileInfo.data };
}

export async function handleCreateFolder(
  drive: drive_v3.Drive,
  args: { name: string; parentFolderId?: string },
  log: Log
): Promise<string> {
  log.info(`Creating folder "${args.name}" ${args.parentFolderId ? `in parent ${args.parentFolderId}` : 'in root'}`);
  try {
    const folder = await performCreateFolder(drive, args);
    const locationInfo = folder.driveId ? ` in shared drive (ID: ${folder.driveId})` : '';
    return `Successfully created folder "${folder.name}" (ID: ${folder.id})${locationInfo}\nLink: ${folder.webViewLink}`;
  } catch (error: any) {
    log.error(`Error creating folder: ${error.message || error}`);
    if (error.code === 404) throw new UserError("Parent folder not found. Check the parent folder ID.");
    if (error.code === 403) throw new UserError("Permission denied. Make sure you have write access to the parent folder.");
    throw new UserError(`Failed to create folder: ${error.message || 'Unknown error'}`);
  }
}

/**
 * Removes what the connection's access rules hide from a listing and says how
 * many it removed (src/google-drive/accessRules.ts). Absent: nothing is hidden.
 */
export type ListingFilter = <T extends { id?: string | null }>(items: readonly T[]) => Promise<{ kept: T[]; hidden: number }>;

/** The line a listing ends with when rules hid part of it. */
function hiddenLine(hidden: number): string {
  return hidden > 0 ? `\n${hidden} result${hidden === 1 ? '' : 's'} hidden by this connection's access rules.` : '';
}

export async function handleListFolderContents(
  drive: drive_v3.Drive,
  args: { folderId: string; includeSubfolders: boolean; includeFiles: boolean; maxResults: number; pageToken?: string } & SharedDriveArgs,
  log: Log,
  filter?: ListingFilter,
): Promise<string> {
  log.info(`Listing contents of folder: ${args.folderId}`);
  if (!args.includeSubfolders && !args.includeFiles) {
    throw new UserError("At least one of includeSubfolders or includeFiles must be true.");
  }
  try {
    let queryString = `'${args.folderId}' in parents and trashed=false`;
    if (!args.includeSubfolders) queryString += ` and mimeType!='application/vnd.google-apps.folder'`;
    else if (!args.includeFiles) queryString += ` and mimeType='application/vnd.google-apps.folder'`;
    const response = await drive.files.list({
      q: queryString,
      pageSize: args.maxResults,
      orderBy: 'folder,name',
      ...(args.pageToken ? { pageToken: args.pageToken } : {}),
      fields: 'nextPageToken,files(id,name,mimeType,size,modifiedTime,webViewLink,owners(displayName),driveId)',
      ...buildSharedDriveParams(args),
    });
    const listed = response.data.files || [];
    const { kept: items, hidden } = filter ? await filter(listed) : { kept: listed, hidden: 0 };
    const more = response.data.nextPageToken
      ? ` MORE remain — call again with pageToken "${response.data.nextPageToken}".`
      : '';
    // Never "empty" when the rules hid what was there.
    if (items.length === 0 && hidden > 0) return `No items shown.${hiddenLine(hidden)}${more}`;
    if (items.length === 0 && !more) return "The folder is empty or you don't have permission to view its contents.";
    let result = `Contents of folder (${items.length} item${items.length !== 1 ? 's' : ''}):\n\n`;
    // A full page used to end here with no hint that more existed, which read
    // as the whole folder.
    if (response.data.nextPageToken) {
      result = `Contents of folder (first ${items.length} items; MORE remain — call again with pageToken "${response.data.nextPageToken}"):\n\n`;
    }
    if (hidden > 0) result += `${hiddenLine(hidden).trimStart()}\n\n`;
    const folders = items.filter(i => i.mimeType === 'application/vnd.google-apps.folder');
    const files = items.filter(i => i.mimeType !== 'application/vnd.google-apps.folder');
    if (folders.length > 0 && args.includeSubfolders) {
      result += `**Folders (${folders.length}):**\n`;
      folders.forEach(folder => {
        const driveInfo = folder.driveId ? ' (Shared Drive)' : '';
        result += `📁 ${folder.name}${driveInfo} (ID: ${folder.id})\n`;
      });
      result += '\n';
    }
    if (files.length > 0 && args.includeFiles) {
      result += `**Files (${files.length}):\n`;
      files.forEach(file => {
        const fileType = file.mimeType === 'application/vnd.google-apps.document' ? '📄'
          : file.mimeType === 'application/vnd.google-apps.spreadsheet' ? '📊'
          : file.mimeType === 'application/vnd.google-apps.presentation' ? '📈' : '📎';
        const modifiedDate = file.modifiedTime ? new Date(file.modifiedTime).toLocaleDateString() : 'Unknown';
        const owner = file.owners?.[0]?.displayName || 'Unknown';
        const driveInfo = file.driveId ? ' (Shared Drive)' : '';
        result += `${fileType} ${file.name}${driveInfo}\n   ID: ${file.id}\n   Modified: ${modifiedDate} by ${owner}\n`;
        if (file.driveId) result += `   Drive ID: ${file.driveId}\n`;
        result += `   Link: ${file.webViewLink}\n\n`;
      });
    }
    return result;
  } catch (error: any) {
    if (error instanceof UserError) throw error;
    log.error(`Error listing folder contents: ${error.message || error}`);
    if (error.code === 404) throw new UserError("Folder not found. Check the folder ID.");
    if (error.code === 403) throw new UserError("Permission denied. Make sure you have access to this folder.");
    throw new UserError(`Failed to list folder contents: ${error.message || 'Unknown error'}`);
  }
}

export async function handleGetFolderInfo(
  drive: drive_v3.Drive,
  args: { folderId: string },
  log: Log
): Promise<string> {
  log.info(`Getting folder info: ${args.folderId}`);
  try {
    const response = await drive.files.get({
      fileId: args.folderId,
      supportsAllDrives: true,
      fields: 'id,name,description,createdTime,modifiedTime,webViewLink,owners(displayName,emailAddress),lastModifyingUser(displayName),shared,parents,driveId,mimeType',
    });
    const folder = response.data;
    if (folder.mimeType !== 'application/vnd.google-apps.folder') {
      throw new UserError("The specified ID does not belong to a folder.");
    }
    const createdDate = folder.createdTime ? new Date(folder.createdTime).toLocaleString() : 'Unknown';
    const modifiedDate = folder.modifiedTime ? new Date(folder.modifiedTime).toLocaleString() : 'Unknown';
    const owner = folder.owners?.[0];
    const lastModifier = folder.lastModifyingUser;
    let result = `**Folder Information:**\n\n**Name:** ${folder.name}\n**ID:** ${folder.id}\n`;
    if (folder.driveId) result += `**Location:** Shared Drive (ID: ${folder.driveId})\n`;
    result += `**Created:** ${createdDate}\n**Last Modified:** ${modifiedDate}\n`;
    if (owner) result += `**Owner:** ${owner.displayName} (${owner.emailAddress})\n`;
    if (lastModifier) result += `**Last Modified By:** ${lastModifier.displayName}\n`;
    result += `**Shared:** ${folder.shared ? 'Yes' : 'No'}\n**View Link:** ${folder.webViewLink}\n`;
    if (folder.description) result += `**Description:** ${folder.description}\n`;
    if (folder.parents && folder.parents.length > 0) result += `**Parent Folder ID:** ${folder.parents[0]}\n`;
    return result;
  } catch (error: any) {
    if (error instanceof UserError) throw error;
    log.error(`Error getting folder info: ${error.message || error}`);
    if (error.code === 404) throw new UserError(`Folder not found (ID: ${args.folderId}).`);
    if (error.code === 403) throw new UserError("Permission denied. Make sure you have access to this folder.");
    throw new UserError(`Failed to get folder info: ${error.message || 'Unknown error'}`);
  }
}

export async function handleMoveFile(
  drive: drive_v3.Drive,
  args: { fileId: string; newParentId: string; removeFromAllParents: boolean },
  log: Log
): Promise<string> {
  log.info(`Moving file ${args.fileId} to folder ${args.newParentId}`);
  try {
    const { name, file, action } = await performMoveFile(drive, args);
    const locationInfo = file.driveId ? ` (in shared drive ID: ${file.driveId})` : '';
    return `Successfully ${action} "${name}" to new location${locationInfo}.\nFile ID: ${file.id}`;
  } catch (error: any) {
    log.error(`Error moving file: ${error.message || error}`);
    if (error.code === 404) throw new UserError("File or destination folder not found. Check the IDs.");
    if (error.code === 403) throw new UserError("Permission denied. Make sure you have write access to both source and destination.");
    throw new UserError(`Failed to move file: ${error.message || 'Unknown error'}`);
  }
}

export async function handleCopyFile(
  drive: drive_v3.Drive,
  args: { fileId: string; newName?: string; parentFolderId?: string },
  log: Log
): Promise<string> {
  log.info(`Copying file ${args.fileId} ${args.newName ? `as "${args.newName}"` : ''}`);
  try {
    const copiedFile = await performCopyFile(drive, args);
    const locationInfo = copiedFile.driveId ? ` (in shared drive ID: ${copiedFile.driveId})` : '';
    return `Successfully created copy "${copiedFile.name}" (ID: ${copiedFile.id})${locationInfo}\nLink: ${copiedFile.webViewLink}`;
  } catch (error: any) {
    log.error(`Error copying file: ${error.message || error}`);
    if (error.code === 404) throw new UserError("Original file or destination folder not found. Check the IDs.");
    if (error.code === 403) throw new UserError("Permission denied. Make sure you have read access to the original file and write access to the destination.");
    throw new UserError(`Failed to copy file: ${error.message || 'Unknown error'}`);
  }
}

export async function handleRenameFile(
  drive: drive_v3.Drive,
  args: { fileId: string; newName: string },
  log: Log
): Promise<string> {
  log.info(`Renaming file ${args.fileId} to "${args.newName}"`);
  try {
    const file = await performRenameFile(drive, args);
    return `Successfully renamed to "${file.name}" (ID: ${file.id})\nLink: ${file.webViewLink}`;
  } catch (error: any) {
    log.error(`Error renaming file: ${error.message || error}`);
    if (error.code === 404) throw new UserError("File not found. Check the file ID.");
    if (error.code === 403) throw new UserError("Permission denied. Make sure you have write access to this file.");
    throw new UserError(`Failed to rename file: ${error.message || 'Unknown error'}`);
  }
}

export async function handleDeleteFile(
  drive: drive_v3.Drive,
  args: { fileId: string; skipTrash: boolean },
  log: Log
): Promise<string> {
  log.info(`Deleting file ${args.fileId} ${args.skipTrash ? '(permanent)' : '(to trash)'}`);
  try {
    const fileInfo = await drive.files.get({
      fileId: args.fileId,
      supportsAllDrives: true,
      fields: 'name,mimeType,driveId',
    });
    const fileName = fileInfo.data.name;
    const isFolder = fileInfo.data.mimeType === 'application/vnd.google-apps.folder';
    const isSharedDrive = !!fileInfo.data.driveId;
    if (args.skipTrash) {
      await drive.files.delete({ fileId: args.fileId, supportsAllDrives: true });
      return `Permanently deleted ${isFolder ? 'folder' : 'file'} "${fileName}"${isSharedDrive ? ' from shared drive' : ''}.`;
    }
    await performTrashFile(drive, args.fileId);
    return `Moved ${isFolder ? 'folder' : 'file'} "${fileName}" to trash. It can be restored from the trash.`;
  } catch (error: any) {
    log.error(`Error deleting file: ${error.message || error}`);
    if (error.code === 404) throw new UserError("File not found. Check the file ID.");
    if (error.code === 403) throw new UserError("Permission denied. Make sure you have delete access to this file.");
    throw new UserError(`Failed to delete file: ${error.message || 'Unknown error'}`);
  }
}

/**
 * Create a blank Google Doc, then insert `initialContent` if given. Shared by the
 * createDocument tool and POST /api/v1/drive/documents.
 *
 * The content step failing does not fail the call: the document exists by then,
 * and an error would invite a retry that makes a second one. `initialContent`
 * reports it instead — null when none was asked for.
 */
export async function performCreateDocument(
  drive: drive_v3.Drive,
  docsGetter: () => docs_v1.Docs,
  args: { title: string; parentFolderId?: string; initialContent?: string },
): Promise<{ document: drive_v3.Schema$File; initialContent: { written: true } | { written: false; error: string } | null }> {
  const documentMetadata: drive_v3.Schema$File = {
    name: args.title,
    mimeType: 'application/vnd.google-apps.document',
  };
  if (args.parentFolderId) documentMetadata.parents = [args.parentFolderId];
  const response = await drive.files.create({
    requestBody: documentMetadata,
    supportsAllDrives: true,
    fields: 'id,name,webViewLink,driveId',
  });
  const document = response.data;
  if (!args.initialContent) return { document, initialContent: null };
  try {
    await docsGetter().documents.batchUpdate({
      documentId: document.id!,
      requestBody: {
        requests: [{ insertText: { location: { index: 1 }, text: args.initialContent } }],
      },
    });
    return { document, initialContent: { written: true } };
  } catch (contentError: any) {
    return { document, initialContent: { written: false, error: contentError?.message || String(contentError) } };
  }
}

export async function handleCreateDocument(
  drive: drive_v3.Drive,
  docsGetter: () => docs_v1.Docs,
  args: { title: string; parentFolderId?: string; initialContent?: string },
  log: Log
): Promise<string> {
  log.info(`Creating new document "${args.title}"`);
  try {
    const { document, initialContent } = await performCreateDocument(drive, docsGetter, args);
    const locationInfo = document.driveId ? ` (in shared drive ID: ${document.driveId})` : '';
    let result = `Successfully created document "${document.name}" (ID: ${document.id})${locationInfo}\nView Link: ${document.webViewLink}`;
    if (initialContent?.written) {
      result += `\n\nInitial content added to document.`;
    } else if (initialContent) {
      log.warn(`Document created but failed to add initial content: ${initialContent.error}`);
      result += `\n\nDocument created but failed to add initial content. You can add content manually.`;
    }
    return result;
  } catch (error: any) {
    log.error(`Error creating document: ${error.message || error}`);
    if (error.code === 404) throw new UserError("Parent folder not found. Check the folder ID.");
    if (error.code === 403) throw new UserError("Permission denied. Make sure you have write access to the destination folder.");
    throw new UserError(`Failed to create document: ${error.message || 'Unknown error'}`);
  }
}

export async function handleCreateFromTemplate(
  drive: drive_v3.Drive,
  docsGetter: () => docs_v1.Docs,
  args: { templateId: string; newTitle: string; parentFolderId?: string; replacements?: Record<string, string> },
  log: Log
): Promise<string> {
  log.info(`Creating document from template ${args.templateId} with title "${args.newTitle}"`);
  try {
    const { document, replacements } = await performCreateFromTemplate(drive, docsGetter, args);
    const locationInfo = document.driveId ? ` (in shared drive ID: ${document.driveId})` : '';
    let result = `Successfully created document "${document.name}" from template (ID: ${document.id})${locationInfo}\nView Link: ${document.webViewLink}`;
    if (replacements?.applied) {
      const count = Object.keys(replacements.occurrencesChanged).length;
      result += `\n\nApplied ${count} text replacement${count !== 1 ? 's' : ''} to the document.`;
    } else if (replacements) {
      log.warn(`Document created but failed to apply replacements: ${replacements.error}`);
      result += `\n\nDocument created but failed to apply text replacements. You can make changes manually.`;
    }
    return result;
  } catch (error: any) {
    if (error instanceof UserError) throw error;
    log.error(`Error creating document from template: ${error.message || error}`);
    if (error.code === 404) throw new UserError("Template document or parent folder not found. Check the IDs.");
    if (error.code === 403) throw new UserError("Permission denied. Make sure you have read access to the template and write access to the destination folder.");
    throw new UserError(`Failed to create document from template: ${error.message || 'Unknown error'}`);
  }
}

export async function handleListSharedDrives(
  drive: drive_v3.Drive,
  args: { maxResults: number; query?: string },
  log: Log,
  filter?: (drives: drive_v3.Schema$Drive[]) => { kept: drive_v3.Schema$Drive[]; hidden: number },
): Promise<string> {
  log.info(`Listing shared drives. Query: ${args.query || 'none'}, Max: ${args.maxResults}`);
  try {
    const response = await drive.drives.list({
      pageSize: args.maxResults,
      q: args.query ? `name contains '${escapeDriveQueryLiteral(args.query)}'` : undefined,
      fields: 'drives(id,name,createdTime,capabilities)',
    });
    const listed = response.data.drives || [];
    const { kept: drives, hidden } = filter ? filter(listed) : { kept: listed, hidden: 0 };
    if (drives.length === 0 && hidden > 0) return `No shared drives shown.${hiddenLine(hidden)}`;
    if (drives.length === 0) {
      return args.query
        ? `No shared drives found matching "${args.query}".`
        : "No shared drives found. You may not have access to any shared drives.";
    }
    let result = `Found ${drives.length} Shared Drive(s):\n\n`;
    drives.forEach((sharedDrive, index) => {
      const createdDate = sharedDrive.createdTime ? new Date(sharedDrive.createdTime).toLocaleDateString() : 'Unknown';
      const capabilities = sharedDrive.capabilities || {};
      result += `${index + 1}. **${sharedDrive.name}**\n   ID: ${sharedDrive.id}\n   Created: ${createdDate}\n`;
      result += `   Can Edit: ${capabilities.canEdit ? 'Yes' : 'No'}\n   Can Manage Members: ${capabilities.canManageMembers ? 'Yes' : 'No'}\n\n`;
    });
    result += `\nUse a Drive ID with other tools (e.g., listFolderContents, listGoogleDocs) to browse shared drive contents.`;
    return result + hiddenLine(hidden);
  } catch (error: any) {
    log.error(`Error listing shared drives: ${error.message || error}`);
    if (error.code === 403) throw new UserError("Permission denied. Make sure you have granted Google Drive access to the application.");
    throw new UserError(`Failed to list shared drives: ${error.message || 'Unknown error'}`);
  }
}

/**
 * Export a Google Doc to PDF and save the PDF into Drive. Returns the new file.
 *
 * Split out of handleExportDocToPdf so the REST route
 * (POST /api/v1/docs/{documentId}/export/pdf) can answer with the file as JSON
 * while the MCP tool keeps rendering its string — one implementation, two
 * presentations. Note this MUTATES: a PDF now exists in the user Drive, which is
 * why the tool is not readOnlyHint despite reading like an export.
 */
export async function performExportDocToPdf(
  drive: drive_v3.Drive,
  args: { documentId: string; pdfFilename?: string; folderId?: string },
): Promise<drive_v3.Schema$File> {
  const fileInfo = await drive.files.get({
    fileId: args.documentId,
    supportsAllDrives: true,
    fields: 'mimeType,name',
  });
  // Checked first: Drive would export a Sheet or a Slide deck happily, and the
  // caller would get a PDF of something they did not name.
  if (fileInfo.data.mimeType !== 'application/vnd.google-apps.document') {
    throw new UserError(`File is not a Google Doc (mimeType: ${fileInfo.data.mimeType}). Only Google Docs can be exported to PDF with this tool.`);
  }
  const docTitle = fileInfo.data.name || 'Untitled';
  const pdfName = (args.pdfFilename || docTitle) + '.pdf';
  const exportResponse = await drive.files.export({
    fileId: args.documentId,
    mimeType: 'application/pdf',
  }, { responseType: 'arraybuffer' });
  const pdfBuffer = Buffer.from(exportResponse.data as ArrayBuffer);
  const { Readable } = await import('stream');
  const fileMetadata: any = { name: pdfName, mimeType: 'application/pdf' };
  if (args.folderId) fileMetadata.parents = [args.folderId];
  const uploadResponse = await drive.files.create({
    requestBody: fileMetadata,
    media: { mimeType: 'application/pdf', body: Readable.from(pdfBuffer) },
    supportsAllDrives: true,
    fields: 'id,name,webViewLink,size',
  });
  return uploadResponse.data;
}

export async function handleExportDocToPdf(
  drive: drive_v3.Drive,
  args: { documentId: string; pdfFilename?: string; folderId?: string },
  log: Log
): Promise<string> {
  log.info(`Exporting doc ${args.documentId} to PDF`);
  try {
    const pdf = await performExportDocToPdf(drive, args);
    return `PDF exported successfully:\n  File ID: ${pdf.id}\n  Name: ${pdf.name}\n  Size: ${pdf.size} bytes\n  Link: ${pdf.webViewLink}`;
  } catch (error: any) {
    if (error instanceof UserError) throw error;
    log.error(`Error exporting doc to PDF: ${error.message || error}`);
    handleDriveError(error, 'export to PDF', args.documentId);
    throw error;
  }
}

export async function handleDownloadDriveFile(
  drive: drive_v3.Drive,
  args: { fileId: string; exportFormat?: 'pdf' | 'docx' | 'xlsx' | 'pptx' | 'csv'; folderId?: string },
  log: Log
): Promise<string> {
  log.info(`Downloading/exporting file ${args.fileId} (format: ${args.exportFormat || 'auto'})`);
  try {
    const fileInfo = await drive.files.get({
      fileId: args.fileId,
      supportsAllDrives: true,
      fields: 'id,name,mimeType,webContentLink,webViewLink,size',
    });
    const file = fileInfo.data;
    const mime = file.mimeType || '';
    const fileName = file.name || 'Untitled';
    const resolved = resolveExportFormat(mime, args.exportFormat);
    if (resolved) {
      const exportResponse = await drive.files.export({
        fileId: args.fileId,
        mimeType: resolved.exportMime,
      }, { responseType: 'arraybuffer' });
      const buffer = Buffer.from(exportResponse.data as ArrayBuffer);
      const { Readable } = await import('stream');
      const fileMetadata: any = { name: `${fileName}.${resolved.format}`, mimeType: resolved.exportMime };
      if (args.folderId) fileMetadata.parents = [args.folderId];
      const uploadResponse = await drive.files.create({
        requestBody: fileMetadata,
        media: { mimeType: resolved.exportMime, body: Readable.from(buffer) },
        supportsAllDrives: true,
        fields: 'id,name,webViewLink,size',
      });
      return formatExportResult(fileName, uploadResponse.data);
    }
    // For text-based files, download and return the actual content
    const textMimeTypes = [
      'text/plain', 'text/csv', 'text/html', 'text/xml', 'text/markdown',
      'application/json', 'application/xml', 'application/javascript',
      'application/x-yaml', 'text/yaml', 'text/tab-separated-values',
    ];
    if (textMimeTypes.some(t => mime.startsWith(t) || mime === t)) {
      log.info(`Reading text content of ${fileName} (${mime})`);
      const contentResponse = await drive.files.get({
        fileId: args.fileId,
        alt: 'media',
        supportsAllDrives: true,
      }, { responseType: 'arraybuffer' });
      const content = Buffer.from(contentResponse.data as ArrayBuffer).toString('utf-8');
      return `File: ${fileName}\nFile ID: ${file.id}\nType: ${mime}\nSize: ${file.size || 'Unknown'} bytes\n\n--- Content ---\n${content}`;
    }

    return formatBinaryFileInfo(file);
  } catch (error: any) {
    if (error instanceof UserError) throw error;
    log.error(`Error downloading/exporting file: ${error.message || error}`);
    handleDriveError(error, 'download/export', args.fileId);
    throw error;
  }
}

export async function handleGetFilePermissions(
  drive: drive_v3.Drive,
  args: { fileId: string },
  log: Log
): Promise<string> {
  log.info(`Getting permissions for file ${args.fileId}`);
  try {
    const { file, permissions } = await getFileAndPermissions(
      drive, args.fileId,
      'id,name,mimeType,shared,webViewLink',
      'permissions(id,type,role,emailAddress,displayName,expirationTime,deleted)',
    );
    return formatPermissionsList(file, permissions);
  } catch (error: any) {
    log.error(`Error getting permissions: ${error.message || error}`);
    handleDriveError(error, 'view permissions for', args.fileId);
  }
}

export async function handleShareDriveFile(
  drive: drive_v3.Drive,
  args: {
    fileId: string;
    role: 'reader' | 'writer' | 'commenter';
    type: 'user' | 'group' | 'domain' | 'anyone';
    emailAddress?: string;
    domain?: string;
    sendNotification?: boolean;
    expirationTime?: string;
  },
  log: Log
): Promise<string> {
  log.info(`Sharing file ${args.fileId} as ${args.role} to ${args.type}${args.emailAddress ? ` (${args.emailAddress})` : ''}`);
  validateShareArgs(args);
  try {
    const { file: fileInfo } = await performShareDriveFile(drive, args);
    const target = formatShareTarget(args.type, args.emailAddress, args.domain);
    return `Shared successfully:\n  File: ${fileInfo.name}\n  Access: ${args.role} granted to ${target}\n  Link: ${fileInfo.webViewLink || 'N/A'}`;
  } catch (error: any) {
    if (error instanceof UserError) throw error;
    log.error(`Error sharing file: ${error.message || error}`);
    handleDriveError(error, 'share', args.fileId);
  }
}

export async function handleCheckPublicAccess(
  drive: drive_v3.Drive,
  args: { fileId: string },
  log: Log
): Promise<string> {
  log.info(`Checking public access for file ${args.fileId}`);
  try {
    const { file, permissions } = await getFileAndPermissions(
      drive, args.fileId,
      'id,name,mimeType,shared,webViewLink,webContentLink',
      'permissions(id,type,role)',
    );
    return formatPublicAccessResult(file, permissions);
  } catch (error: any) {
    log.error(`Error checking public access: ${error.message || error}`);
    handleDriveError(error, 'check public access for', args.fileId);
  }
}

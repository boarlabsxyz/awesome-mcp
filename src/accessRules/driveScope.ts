// src/accessRules/driveScope.ts
// Folder rules for the Drive-backed connectors (Drive, Docs, Sheets, Slides):
// is this file inside an allowed folder or shared drive, at any depth, and
// outside every blocked folder?
//
// Drive search cannot answer "descendant of X" (`'X' in parents` is direct
// children only), so the answer comes from walking each file's parents up to
// the root. Parent lookups are cached briefly per connection: listing 50 files
// in one folder walks the shared ancestors once, not 50 times.
//
// POSTURE
// - An allowlist that cannot be proven fails CLOSED: a file whose chain is cut
//   (a file shared with you whose folder you cannot see) is outside every
//   allowed folder as far as anyone can tell, so it is refused.
// - A blocklist alone cannot prove a cut chain is inside a blocked folder, and
//   refusing every "shared with me" file for one blocked folder would make the
//   rule unusable, so such a file is allowed. The dialog help says blocked
//   folders cover what is inside them in your Drive.

import { AccessRuleDenied } from './core.js';

export interface DriveScopeRules {
  allowedFolders?: string[];
  allowedSharedDrives?: string[];
  blockedFolders?: string[];
}

/** The slice of drive_v3.Drive this module needs, so tests can pass a fake. */
export interface DriveFilesGetter {
  files: {
    get(params: { fileId: string; fields: string; supportsAllDrives: boolean }): Promise<{
      data: { id?: string | null; name?: string | null; parents?: string[] | null; driveId?: string | null; mimeType?: string | null };
    }>;
  };
}

export type DriveScopeVerdict =
  | { allowed: true }
  | { allowed: false; reason: 'not-allowed' | 'hidden' | 'unknown-location' };

export interface DriveScopeContext {
  /** Separates cache entries per connection (what one account can see, another may not). */
  cacheKey: string;
  /** Connector name for messages, e.g. "Google Docs". */
  label: string;
}

const MAX_DEPTH = 40;
const CACHE_TTL_MS = 60_000;
const CACHE_MAX = 5000;

interface NodeInfo { parents: string[]; driveId: string | null; name: string | null }
const cache = new Map<string, { info: NodeInfo | null; expires: number }>();

/** Test seam. */
export function __clearDriveScopeCache(): void {
  cache.clear();
}

export function driveScopeActive(rules: DriveScopeRules | undefined): boolean {
  return Boolean(rules && (rules.allowedFolders?.length || rules.allowedSharedDrives?.length || rules.blockedFolders?.length));
}

function hasAllowlist(rules: DriveScopeRules): boolean {
  return Boolean(rules.allowedFolders?.length || rules.allowedSharedDrives?.length);
}

/** Parents and shared drive of one file or folder, or null when it cannot be read. */
async function nodeInfo(drive: DriveFilesGetter, id: string, ctx: DriveScopeContext): Promise<NodeInfo | null> {
  const key = `${ctx.cacheKey}:${id}`;
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) return hit.info;
  let info: NodeInfo | null;
  try {
    const { data } = await drive.files.get({ fileId: id, fields: 'id,name,parents,driveId', supportsAllDrives: true });
    info = { parents: data.parents ?? [], driveId: data.driveId ?? null, name: data.name ?? null };
  } catch (err) {
    const status = (err as { code?: unknown; status?: unknown })?.code ?? (err as { status?: unknown })?.status;
    // 403/404 on an ancestor means "you cannot see it": the chain is cut.
    // Anything else (network, 5xx) is not an answer and must not be cached
    // as one, so it propagates.
    if (status !== 403 && status !== 404) throw err;
    info = null;
  }
  if (cache.size >= CACHE_MAX) cache.clear();
  cache.set(key, { info, expires: Date.now() + CACHE_TTL_MS });
  return info;
}

/**
 * Decide whether a file (or folder) is in scope. Throws only for errors that
 * are not an answer (network, 5xx); a file that cannot be seen is a verdict.
 */
export async function checkDriveFile(
  drive: DriveFilesGetter,
  fileId: string,
  rules: DriveScopeRules | undefined,
  ctx: DriveScopeContext,
): Promise<DriveScopeVerdict> {
  if (!rules || !driveScopeActive(rules)) return { allowed: true };
  const allowedFolders = new Set((rules.allowedFolders ?? []).map(String));
  const allowedDrives = new Set((rules.allowedSharedDrives ?? []).map(String));
  const blocked = new Set((rules.blockedFolders ?? []).map(String));

  const self = await nodeInfo(drive, fileId, ctx);
  if (!self) {
    // The file itself cannot be read: let the tool's own call report that
    // (a 404 means more to the user than a rule message would).
    return { allowed: true };
  }

  const ancestors = new Set<string>([fileId]);
  let inAllowed = allowedFolders.has(fileId) || (self.driveId !== null && allowedDrives.has(self.driveId));
  let cut = false;
  let frontier = [...self.parents];
  for (let depth = 0; frontier.length && depth < MAX_DEPTH; depth++) {
    const next: string[] = [];
    for (const id of frontier) {
      if (ancestors.has(id)) continue;
      ancestors.add(id);
      if (blocked.has(id)) return { allowed: false, reason: 'hidden' };
      if (allowedFolders.has(id) || allowedDrives.has(id)) inAllowed = true;
      const info = await nodeInfo(drive, id, ctx);
      if (!info) { cut = true; continue; }
      if (info.driveId && allowedDrives.has(info.driveId)) inAllowed = true;
      next.push(...info.parents);
    }
    frontier = next;
  }
  if (blocked.has(fileId)) return { allowed: false, reason: 'hidden' };
  if (!hasAllowlist(rules)) return { allowed: true };
  if (inAllowed) return { allowed: true };
  return { allowed: false, reason: cut ? 'unknown-location' : 'not-allowed' };
}

function denialMessage(verdict: Exclude<DriveScopeVerdict, { allowed: true }>, ctx: DriveScopeContext, what: string): string {
  switch (verdict.reason) {
    case 'hidden':
      return `${ctx.label}: ${what} is inside a folder your access rules block, so it was not opened.`;
    case 'unknown-location':
      return `${ctx.label}: ${what} could not be shown to be inside an allowed folder (its folder is not visible to this account), so your access rules refused it.`;
    default:
      return `${ctx.label}: ${what} is outside the folders and shared drives your access rules allow.`;
  }
}

/** Throw AccessRuleDenied unless the file is in scope. `what` names it in the message, e.g. "this document". */
export async function assertDriveFileInScope(
  drive: DriveFilesGetter,
  fileId: string,
  rules: DriveScopeRules | undefined,
  ctx: DriveScopeContext,
  what = 'this file',
): Promise<void> {
  const verdict = await checkDriveFile(drive, fileId, rules, ctx);
  if (!verdict.allowed) {
    throw new AccessRuleDenied(denialMessage(verdict, ctx, what), verdict.reason === 'hidden' ? 'hidden' : 'not-allowed');
  }
}

/**
 * Where a NEW file may be created. With an allowlist, a file must go into an
 * allowed folder (or below one): creating at the root would put it outside
 * what the rules let the assistant see again.
 */
export async function assertDriveCreateTarget(
  drive: DriveFilesGetter,
  parentFolderId: string | undefined | null,
  rules: DriveScopeRules | undefined,
  ctx: DriveScopeContext,
): Promise<void> {
  if (!rules || !driveScopeActive(rules)) return;
  if (!parentFolderId) {
    if (hasAllowlist(rules)) {
      throw new AccessRuleDenied(
        `${ctx.label}: your access rules allow only some folders, so a new file must be created inside one of them. Pass a parent folder ID.`,
        'not-allowed',
      );
    }
    return;
  }
  await assertDriveFileInScope(drive, parentFolderId, rules, ctx, 'the target folder');
}

/**
 * Keep only in-scope files from a listing. Returns how many were hidden, so
 * the tool can say "N results hidden by your access rules" instead of
 * presenting a partial list as complete.
 */
export async function filterDriveFilesInScope<T extends { id?: string | null }>(
  drive: DriveFilesGetter,
  files: readonly T[],
  rules: DriveScopeRules | undefined,
  ctx: DriveScopeContext,
): Promise<{ kept: T[]; hidden: number }> {
  if (!rules || !driveScopeActive(rules)) return { kept: [...files], hidden: 0 };
  const kept: T[] = [];
  let hidden = 0;
  for (const file of files) {
    if (!file.id) { hidden++; continue; }
    const verdict = await checkDriveFile(drive, file.id, rules, ctx);
    if (verdict.allowed) kept.push(file);
    else hidden++;
  }
  return { kept, hidden };
}

/** The line a listing tool appends when rules hid results. Empty when none were. */
export function hiddenByRulesNote(hidden: number): string {
  return hidden > 0
    ? `${hidden} result${hidden === 1 ? '' : 's'} hidden by this connection's access rules.`
    : '';
}

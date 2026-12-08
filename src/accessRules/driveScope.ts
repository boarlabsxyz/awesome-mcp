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
// - The same goes for the file itself: under an allowlist, a file Drive will
//   not show is refused, because the Docs, Sheets and Slides APIs can open a
//   file the Drive API refuses (a connection without the Drive scope).
// - A rate limit (429, or 403 userRateLimitExceeded and friends) is not an
//   answer: it propagates and is never cached, so a burst of checks can never
//   turn into "not visible" and let a file through.
// - A blocklist alone cannot prove a cut chain is inside a blocked folder, and
//   refusing every "shared with me" file for one blocked folder would make the
//   rule unusable, so such a file is allowed. The dialog help says blocked
//   folders cover what is inside them in your Drive.

import { AccessRuleDenied } from './core.js';
import { isDriveNotVisible } from '../google-drive/driveErrors.js';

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
/** How many files of a listing are checked at once. */
const FILTER_CONCURRENCY = 8;

export interface NodeInfo { parents: string[]; driveId: string | null; name: string | null }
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
    // 404, or a 403 that is not a rate limit, means "you cannot see it".
    // Anything else (rate limit, network, 5xx) is not an answer and must not
    // be cached as one, so it propagates.
    if (!isDriveNotVisible(err)) throw err;
    info = null;
  }
  remember(ctx, id, info);
  return info;
}

function remember(ctx: DriveScopeContext, id: string, info: NodeInfo | null): void {
  if (cache.size >= CACHE_MAX) cache.clear();
  cache.set(`${ctx.cacheKey}:${id}`, { info, expires: Date.now() + CACHE_TTL_MS });
}

/** What Drive just said about a file, fresh: replaces any cached answer for it. */
export function driveNodeFromFile(data: { parents?: string[] | null; driveId?: string | null; name?: string | null }): NodeInfo {
  return { parents: data.parents ?? [], driveId: data.driveId ?? null, name: data.name ?? null };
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
  opts: { self?: NodeInfo } = {},
): Promise<DriveScopeVerdict> {
  if (!rules || !driveScopeActive(rules)) return { allowed: true };
  const allowedFolders = new Set((rules.allowedFolders ?? []).map(String));
  const allowedDrives = new Set((rules.allowedSharedDrives ?? []).map(String));
  const blocked = new Set((rules.blockedFolders ?? []).map(String));

  // A caller that has just read the file passes what it got, so an older
  // cached "not visible" for it cannot decide the verdict.
  if (opts.self) remember(ctx, fileId, opts.self);
  const self = opts.self ?? await nodeInfo(drive, fileId, ctx);
  if (!self) {
    // Drive will not show the file. Under an allowlist nothing proves it is
    // inside an allowed folder, and another Google API may still open it, so
    // it is refused. A blocklist alone cannot place it in a blocked folder:
    // the tool's own call reports the 404.
    return hasAllowlist(rules) || blocked.has(fileId)
      ? { allowed: false, reason: blocked.has(fileId) ? 'hidden' : 'unknown-location' }
      : { allowed: true };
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
      return `${ctx.label}: ${what} could not be shown to be inside an allowed folder (Google Drive does not show it, or its folder, to this account), so your access rules refused it.`;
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
export async function filterDriveFilesInScope<T extends { id?: string | null; parents?: string[] | null; driveId?: string | null; name?: string | null }>(
  drive: DriveFilesGetter,
  files: readonly T[],
  rules: DriveScopeRules | undefined,
  ctx: DriveScopeContext,
): Promise<{ kept: T[]; hidden: number }> {
  if (!rules || !driveScopeActive(rules)) return { kept: [...files], hidden: 0 };
  // A listing that asked for parents already says where each file is, so
  // only the ancestors need a lookup. A few files at a time: one by one made
  // a 50-file page slow, and all at once is a burst Drive rate-limits.
  const verdicts: boolean[] = new Array(files.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < files.length) {
      const i = next++;
      const file = files[i];
      if (!file.id) { verdicts[i] = false; continue; }
      const self = Array.isArray(file.parents) ? driveNodeFromFile(file) : undefined;
      verdicts[i] = (await checkDriveFile(drive, file.id, rules, ctx, { self })).allowed;
    }
  };
  await Promise.all(Array.from({ length: Math.min(FILTER_CONCURRENCY, files.length) }, worker));
  const kept = files.filter((_, i) => verdicts[i]);
  return { kept, hidden: files.length - kept.length };
}

/** The line a listing tool appends when rules hid results. Empty when none were. */
export function hiddenByRulesNote(hidden: number): string {
  return hidden > 0
    ? `${hidden} result${hidden === 1 ? '' : 's'} hidden by this connection's access rules.`
    : '';
}

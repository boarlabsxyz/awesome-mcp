// src/google-drive/fileRules.ts
// Enforcement plumbing shared by the Drive-backed connectors this module's
// siblings own: Google Drive, Google Sheets and Google Slides. (Docs has its
// own.) The folder logic itself is src/accessRules/driveScope.ts; this file is
// only the wiring that makes every tool and REST endpoint go through it.
//
// THE TABLE IS THE BOUNDARY. Each connector keeps a `ToolAccessTable`: every
// registered tool name -> read | write | exempt, plus the guard that checks
// the item(s) the call names. `enforceRulesOnServer` wraps the server's
// addTool, so:
//   - a tool missing from the table throws at registration (the server module
//     does not load, and its tests fail), never runs unchecked;
//   - a write runs assertWriteAllowed before anything else;
//   - the guard runs before the tool's own execute, so no upstream write
//     happens on a refused call.
// The REST handlers call `enforceRest` with the same table and the MCP tool
// name the catalog pairs them with, so both surfaces apply the same rule.
//
// Listings (search, folder contents, change feed, shared drives, spreadsheet
// lists) cannot be decided before the call: they filter the result with the
// rule context (`ruleContextOf`) and say how many items were hidden.

import { UserError } from 'fastmcp';
import type { drive_v3 } from 'googleapis';

import { AccessRuleDenied, assertWriteAllowed, rulesFor } from '../accessRules/core.js';
import { checkDriveFile, driveNodeFromFile, type DriveScopeContext, type DriveScopeRules, type NodeInfo } from '../accessRules/driveScope.js';
import { isDriveNotVisible } from './driveErrors.js';

export type ToolGuard<R> = (c: RuleContext<R>, args: any) => Promise<void>;

export type ToolAccess<R> =
  /** Touches no user data (help, bearer minting). */
  | { kind: 'exempt' }
  | { kind: 'read'; guard?: ToolGuard<R> }
  | { kind: 'write'; guard?: ToolGuard<R> };

export type ToolAccessTable<R> = Readonly<Record<string, ToolAccess<R>>>;

/** The session fields the rules read. UserSession satisfies it. */
export interface RulesSession {
  instanceId?: string;
  email?: string;
  googleDrive?: drive_v3.Drive;
}

export interface RuleContext<R> {
  /** The stored rules, or undefined when the connection has none (unrestricted). */
  rules: R | undefined;
  /** The connection's Drive client; the folder walk reads parents through it. */
  drive: drive_v3.Drive | undefined;
  scope: DriveScopeContext;
  label: string;
}

type RulesLoader = (instanceId: string | undefined, label: string) => Promise<unknown>;
let loader: RulesLoader = rulesFor;

/**
 * Test seam: replace how rules are read (pass nothing to restore). The real
 * loader is `rulesFor`, which reads the connection store and throws
 * AccessRuleDenied('rules-unavailable') when it cannot.
 */
export function __setRulesLoaderForTests(fn?: RulesLoader): void {
  loader = fn ?? rulesFor;
}

/** Read the connection's rules (fail closed) and bundle what the guards need. */
export async function loadRuleContext<R>(session: RulesSession | undefined, label: string): Promise<RuleContext<R>> {
  const rules = (await loader(session?.instanceId, label)) as R | undefined;
  return {
    rules: rules ?? undefined,
    drive: session?.googleDrive,
    // Per connection: what one Google account can see, another may not.
    scope: { cacheKey: session?.instanceId ?? session?.email ?? 'no-session', label },
    label,
  };
}

export function requireDrive<R>(c: RuleContext<R>): drive_v3.Drive {
  if (c.drive) return c.drive;
  // Without Drive the folder rules cannot be checked, and an unchecked call
  // must not run.
  throw new UserError(`${c.label}: the Google Drive client is not available, so your access rules could not be checked. Reconnect this connection.`);
}

/**
 * Apply `table[tool]` to one call: the read-only gate for a write, then the
 * guard. A tool not in the table is refused, so a forgotten entry fails closed.
 */
export async function enforceToolRules<R extends { readOnly?: boolean }>(
  table: ToolAccessTable<R>,
  tool: string,
  c: RuleContext<R>,
  args: any,
): Promise<void> {
  const access = table[tool];
  if (!access) {
    throw new AccessRuleDenied(`${c.label}: "${tool}" has no access-rule classification, so it was refused.`, 'not-allowed');
  }
  if (access.kind === 'exempt') return;
  if (access.kind === 'write') assertWriteAllowed(c.rules, c.label, tool);
  if (c.rules && access.guard) await access.guard(c, args ?? {});
}

/** REST: load the rules for the request's session and enforce `tool`'s entry. Returns the context for filtering. */
export async function enforceRest<R extends { readOnly?: boolean }>(
  table: ToolAccessTable<R>,
  label: string,
  session: RulesSession | undefined,
  tool: string,
  args: any,
): Promise<RuleContext<R>> {
  const c = await loadRuleContext<R>(session, label);
  await enforceToolRules(table, tool, c, args);
  return c;
}

const RULE_CONTEXT = '__accessRuleContext';

/** The rule context the server wrapper loaded for this call, for tools that filter their results. */
export function ruleContextOf<R>(context: unknown): RuleContext<R> {
  const c = (context as Record<string, unknown> | undefined)?.[RULE_CONTEXT] as RuleContext<R> | undefined;
  if (!c) {
    // Only reachable for a tool registered without the wrapper; refusing is
    // the safe answer to "the rules were not loaded".
    throw new AccessRuleDenied('Access rules were not loaded for this call, so it was refused.', 'rules-unavailable');
  }
  return c;
}

type AnyTool = { name: string; execute: (args: any, context: any) => Promise<any> };

/**
 * Wrap `server.addTool` so every tool registered afterwards goes through the
 * table. Call it right after construction, before any registration (the
 * shared mintRestBearerForCurl / listRestEndpoints included).
 */
export function enforceRulesOnServer<S extends { addTool: (tool: any) => unknown }, R extends { readOnly?: boolean }>(
  server: S,
  table: ToolAccessTable<R>,
  label: string,
): S {
  const addTool = server.addTool.bind(server);
  (server as any).addTool = (tool: AnyTool) => {
    const access = table[tool.name];
    if (!access) {
      throw new Error(`${label}: tool "${tool.name}" has no entry in the access-rules table. Classify it as read, write or exempt.`);
    }
    if (access.kind === 'exempt') return addTool(tool);
    const execute = tool.execute;
    // Built apart from the addTool call: the tool-inventory scanners read
    // every `…Tool({` literal as a registration.
    const guarded: AnyTool = {
      ...tool,
      execute: async (args: any, context: any) => {
        const c = await loadRuleContext<R>(context?.session, label);
        await enforceToolRules(table, tool.name, c, args);
        return execute.call(tool, args, { ...context, [RULE_CONTEXT]: c });
      },
    };
    return addTool(guarded);
  };
  return server;
}

// ---------------------------------------------------------------------------
// Folder checks with the Sheets/Slides posture
// ---------------------------------------------------------------------------

/**
 * Is `fileId` inside `scopeRules`' folders, as seen through Drive?
 *
 * A file Drive cannot see is NOT in scope: the Sheets and Slides APIs can
 * open a file the Drive API refuses (a connection authorised before it had
 * the Drive scope), so letting it through would let them read a file nobody
 * showed to be in an allowed folder. The file is read fresh here and that
 * read decides, so a cached "not visible" from an earlier call cannot.
 */
export async function strictFolderVerdict<R>(
  c: RuleContext<R>,
  fileId: string,
  scopeRules: DriveScopeRules,
  opts: { self?: NodeInfo | null } = {},
): Promise<'allowed' | 'hidden' | 'outside' | 'unlocatable'> {
  const drive = requireDrive(c);
  // A caller that already read the file fresh (for its name) passes that read.
  const self = opts.self !== undefined ? opts.self : await readDriveNodeFresh(c, fileId);
  if (!self) return 'unlocatable';
  // The fresh read decides, not a cached "not visible" from an earlier call.
  const verdict = await checkDriveFile(drive, fileId, scopeRules, c.scope, { self });
  if (verdict.allowed) return 'allowed';
  if (verdict.reason === 'hidden') return 'hidden';
  return verdict.reason === 'unknown-location' ? 'unlocatable' : 'outside';
}

/**
 * Read one file's name, parents and shared drive from Drive, uncached, or
 * null when Drive will not show it. A rate limit or network error is not an
 * answer and propagates, so it can never be read as "not visible".
 */
export async function readDriveNodeFresh<R>(c: RuleContext<R>, fileId: string): Promise<NodeInfo | null> {
  try {
    const { data } = await requireDrive(c).files.get({ fileId, fields: 'id,name,parents,driveId', supportsAllDrives: true });
    return driveNodeFromFile(data);
  } catch (err) {
    if (isDriveNotVisible(err)) return null;
    throw err;
  }
}

/** True when the error is Drive's "you cannot see that" (404, or a 403 that is not a rate limit). */
export function isNotVisible(err: unknown): boolean {
  return isDriveNotVisible(err);
}

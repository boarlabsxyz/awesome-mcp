// src/clickup/restRules.ts
// Access rules on the ClickUp REST plane. Every ClickUp route is mounted with
// `requireClickUpApiKey`, which is [createServiceAuth, clickUpRestRulesGate]
// (src/website/webServer.ts), so this gate runs before every handler with the
// matched route's pattern in `req.route.path`.
//
// The gate does everything a route needs BEFORE the handler: the read-only
// refusal for writes and the scope check for every item the path or body
// names. Listing handlers then filter what ClickUp returned with the guard the
// gate leaves in `res.locals` (clickUpRulesOf) and report `hiddenByRules`.
//
// CLICKUP_REST_RULES classifies every route. A route missing from it is refused
// while the connection has any rule (fail closed), and a test checks the table
// against src/restCatalog.ts and the routes webServer.ts registers.

import type { NextFunction, Request, Response } from 'express';
import { AccessRuleDenied, sendAccessDenied } from '../accessRules/core.js';
import { sendUpstreamError } from '../website/restUpstreamError.js';
import { ClickUpClient, clickUpErrorStatus } from './apiHelpers.js';
import { CLICKUP_RULES_LABEL, loadClickUpRules, type ClickUpRules } from './accessRules.js';

type GateRequest = Request & { userSession?: { clickUpAccessToken?: string; instanceId?: string } };

export interface ClickUpRestRule {
  access: 'read' | 'write' | 'exempt';
  /** The MCP tool this route mirrors; names the action in refusals. */
  tool: string;
  /** Scope checks for what the path or body names. Runs only while an allowlist is set. */
  check?: (rules: ClickUpRules, req: GateRequest) => Promise<void>;
  /** The handler filters its listing with clickUpRulesOf(res) and reports hiddenByRules. */
  filtersListing?: true;
}

const param = (req: GateRequest, name: string): string => String((req.params as Record<string, string>)[name] ?? '');
const bodyString = (req: GateRequest, key: string): string | undefined => {
  const v = (req.body as Record<string, unknown> | undefined)?.[key];
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
};
const queryString = (req: GateRequest, key: string): string | undefined => {
  const v = req.query?.[key];
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
};

const P = '/api/v1/clickup';

/** Every ClickUp REST route, keyed `METHOD /express/path`. */
export const CLICKUP_REST_RULES: Readonly<Record<string, ClickUpRestRule>> = {
  // --- navigation ---
  [`GET ${P}/user`]: { access: 'exempt', tool: 'getAuthorizedUser' },
  [`GET ${P}/workspaces`]: { access: 'read', tool: 'listWorkspaces', filtersListing: true },
  [`GET ${P}/workspaces/:workspaceId/spaces`]: { access: 'read', tool: 'listSpaces', filtersListing: true },
  [`GET ${P}/spaces/:spaceId/folders`]: {
    access: 'read', tool: 'listFolders', filtersListing: true,
    check: (r, req) => r.assertSpace(param(req, 'spaceId'), 'listFolders', { navigable: true }),
  },
  [`GET ${P}/folders/:folderId/lists`]: {
    access: 'read', tool: 'listLists', filtersListing: true,
    check: (r, req) => r.assertFolder(param(req, 'folderId'), 'listLists', { navigable: true }),
  },
  [`GET ${P}/spaces/:spaceId/lists`]: {
    access: 'read', tool: 'listLists', filtersListing: true,
    check: (r, req) => r.assertSpace(param(req, 'spaceId'), 'listLists', { navigable: true }),
  },
  [`GET ${P}/workspaces/:workspaceId/members`]: {
    access: 'read', tool: 'listWorkspaceMembers',
    check: (r, req) => r.assertWorkspace(param(req, 'workspaceId'), 'listWorkspaceMembers'),
  },
  [`GET ${P}/workspaces/:workspaceId/task-types`]: {
    access: 'read', tool: 'listTaskTypes',
    check: (r, req) => r.assertWorkspace(param(req, 'workspaceId'), 'listTaskTypes'),
  },
  [`GET ${P}/spaces/:spaceId/tags`]: {
    access: 'read', tool: 'listSpaceTags',
    check: (r, req) => r.assertSpace(param(req, 'spaceId'), 'listSpaceTags', { navigable: true }),
  },

  // --- structure writes ---
  // The path param is the WORKSPACE id (a published misnomer). A new space is
  // outside every allowlist, so it is refused while one is set.
  [`POST ${P}/spaces/:spaceId`]: {
    access: 'write', tool: 'createSpace',
    check: async (r) => r.assertUnrestricted('createSpace', 'a new space would sit outside the allowed spaces, folders and lists'),
  },
  [`POST ${P}/spaces/:spaceId/folders`]: {
    access: 'write', tool: 'createFolder',
    check: (r, req) => r.assertSpace(param(req, 'spaceId'), 'createFolder'),
  },
  [`POST ${P}/folders/:folderId/lists`]: {
    access: 'write', tool: 'createList',
    check: (r, req) => r.assertFolder(param(req, 'folderId'), 'createList'),
  },
  [`PATCH ${P}/lists/:listId`]: {
    access: 'write', tool: 'updateList',
    check: (r, req) => r.assertList(param(req, 'listId'), 'updateList'),
  },
  [`DELETE ${P}/lists/:listId`]: {
    access: 'write', tool: 'deleteList',
    check: (r, req) => r.assertList(param(req, 'listId'), 'deleteList'),
  },
  [`POST ${P}/lists/:listId/update`]: {
    access: 'write', tool: 'updateList',
    check: (r, req) => r.assertList(param(req, 'listId'), 'updateList'),
  },
  [`POST ${P}/lists/:listId/delete`]: {
    access: 'write', tool: 'deleteList',
    check: (r, req) => r.assertList(param(req, 'listId'), 'deleteList'),
  },

  // --- tasks ---
  // Every task GET /list/{id}/task returns is homed in or shared into the
  // list, so the list check is the whole check.
  [`GET ${P}/lists/:listId/tasks`]: {
    access: 'read', tool: 'listTasks',
    check: (r, req) => r.assertList(param(req, 'listId'), 'listTasks'),
  },
  [`GET ${P}/tasks/:taskId`]: {
    access: 'read', tool: 'getTask',
    check: (r, req) => r.assertTaskId(param(req, 'taskId'), 'getTask'),
  },
  [`POST ${P}/lists/:listId/tasks`]: {
    access: 'write', tool: 'createTask',
    check: async (r, req) => {
      await r.assertList(param(req, 'listId'), 'createTask');
      const parent = bodyString(req, 'parent');
      if (parent) await r.assertTaskId(parent, 'createTask');
    },
  },
  [`PATCH ${P}/tasks/:taskId`]: {
    access: 'write', tool: 'updateTask',
    check: async (r, req) => {
      await r.assertTaskId(param(req, 'taskId'), 'updateTask', { write: true });
      const parent = bodyString(req, 'parent');
      if (parent) await r.assertTaskId(parent, 'updateTask');
    },
  },
  [`POST ${P}/tasks/:taskId/update`]: {
    access: 'write', tool: 'updateTask',
    check: async (r, req) => {
      await r.assertTaskId(param(req, 'taskId'), 'updateTask', { write: true });
      const parent = bodyString(req, 'parentTaskId');
      if (parent) await r.assertTaskId(parent, 'updateTask');
    },
  },
  [`DELETE ${P}/tasks/:taskId`]: {
    access: 'write', tool: 'deleteTask',
    check: (r, req) => r.assertTaskId(param(req, 'taskId'), 'deleteTask', { write: true }),
  },
  [`POST ${P}/tasks/:taskId/delete`]: {
    access: 'write', tool: 'deleteTask',
    check: (r, req) => r.assertTaskId(param(req, 'taskId'), 'deleteTask', { write: true }),
  },
  [`POST ${P}/tasks/:taskId/move`]: {
    access: 'write', tool: 'moveTask',
    check: async (r, req) => {
      await r.assertTaskId(param(req, 'taskId'), 'moveTask', { write: true });
      // A missing/non-string listId is refused by the route's schema (400) before any write.
      const dest = bodyString(req, 'listId');
      if (dest) await r.assertList(dest, 'moveTask');
    },
  },
  [`POST ${P}/tasks/:taskId/lists/:listId`]: {
    access: 'write', tool: 'addTaskToList',
    check: async (r, req) => {
      await r.assertTaskId(param(req, 'taskId'), 'addTaskToList', { write: true });
      await r.assertList(param(req, 'listId'), 'addTaskToList');
    },
  },
  [`POST ${P}/tasks/:taskId/lists/:listId/remove`]: {
    access: 'write', tool: 'removeTaskFromList',
    check: async (r, req) => {
      await r.assertTaskId(param(req, 'taskId'), 'removeTaskFromList', { write: true });
      await r.assertList(param(req, 'listId'), 'removeTaskFromList');
    },
  },
  [`GET ${P}/workspaces/:workspaceId/tasks/search`]: { access: 'read', tool: 'searchTasks', filtersListing: true },
  [`GET ${P}/workspaces/:workspaceId/tasks/filter`]: { access: 'read', tool: 'filterTeamTasks', filtersListing: true },

  // --- things that follow their task ---
  [`GET ${P}/tasks/:taskId/members`]: {
    access: 'read', tool: 'getTaskMembers',
    check: (r, req) => r.assertTaskId(param(req, 'taskId'), 'getTaskMembers'),
  },
  [`GET ${P}/tasks/:taskId/comments`]: {
    access: 'read', tool: 'getTaskComments',
    check: (r, req) => r.assertTaskId(param(req, 'taskId'), 'getTaskComments'),
  },
  [`POST ${P}/tasks/:taskId/comments`]: {
    access: 'write', tool: 'addTaskComment',
    check: (r, req) => r.assertTaskId(param(req, 'taskId'), 'addTaskComment', { write: true }),
  },
  [`GET ${P}/lists/:listId/fields`]: {
    access: 'read', tool: 'getAccessibleCustomFields',
    check: (r, req) => r.assertList(param(req, 'listId'), 'getAccessibleCustomFields'),
  },
  [`POST ${P}/tasks/:taskId/fields/:fieldId`]: {
    access: 'write', tool: 'setCustomFieldValue',
    check: (r, req) => r.assertTaskId(param(req, 'taskId'), 'setCustomFieldValue', { write: true }),
  },
  [`DELETE ${P}/tasks/:taskId/fields/:fieldId`]: {
    access: 'write', tool: 'removeCustomFieldValue',
    check: (r, req) => r.assertTaskId(param(req, 'taskId'), 'removeCustomFieldValue', { write: true }),
  },
  [`POST ${P}/tasks/:taskId/fields/:fieldId/remove`]: {
    access: 'write', tool: 'removeCustomFieldValue',
    check: (r, req) => r.assertTaskId(param(req, 'taskId'), 'removeCustomFieldValue', { write: true }),
  },
  [`POST ${P}/tasks/:taskId/tags/:tagName`]: {
    access: 'write', tool: 'addTagToTask',
    check: (r, req) => r.assertTaskId(param(req, 'taskId'), 'addTagToTask', { write: true }),
  },
  [`POST ${P}/tasks/:taskId/tags/:tagName/remove`]: {
    access: 'write', tool: 'removeTagFromTask',
    check: (r, req) => r.assertTaskId(param(req, 'taskId'), 'removeTagFromTask', { write: true }),
  },

  // --- time tracking ---
  [`GET ${P}/workspaces/:workspaceId/time`]: { access: 'read', tool: 'getTimeEntries', filtersListing: true },
  [`POST ${P}/workspaces/:workspaceId/time/start`]: {
    access: 'write', tool: 'startTimeEntry',
    check: async (r, req) => {
      const tid = bodyString(req, 'tid');
      if (!tid) {
        r.assertUnrestricted('startTimeEntry', 'the body names no task (tid), so the entry cannot be placed in an allowed list');
        return;
      }
      await r.assertTaskId(tid, 'startTimeEntry', { write: true });
    },
  },
  [`POST ${P}/workspaces/:workspaceId/time/stop`]: {
    access: 'write', tool: 'stopTimeEntry',
    check: (r, req) => r.assertStopTimeEntry(param(req, 'workspaceId'), 'stopTimeEntry'),
  },

  // --- task events ---
  [`GET ${P}/workspaces/:workspaceId/events`]: {
    access: 'read', tool: 'getTaskEventHistory', filtersListing: true,
    check: async (r, req) => {
      await r.assertWorkspace(param(req, 'workspaceId'), 'getTaskEventHistory');
      const taskId = queryString(req, 'taskId');
      if (taskId) await r.assertTaskId(taskId, 'getTaskEventHistory');
    },
  },
  [`GET ${P}/subscriptions`]: { access: 'read', tool: 'listTaskEventSubscriptions', filtersListing: true },
  [`GET ${P}/workspaces/:workspaceId/subscription/debug`]: {
    access: 'read', tool: 'debugTaskEventSubscription',
    check: (r, req) => r.assertWorkspace(param(req, 'workspaceId'), 'debugTaskEventSubscription'),
  },
  [`POST ${P}/workspaces/:workspaceId/subscription`]: {
    access: 'write', tool: 'subscribeToTaskEvents',
    check: (r, req) => r.assertWorkspace(param(req, 'workspaceId'), 'subscribeToTaskEvents'),
  },

  // --- docs ---
  [`GET ${P}/workspaces/:workspaceId/docs`]: { access: 'read', tool: 'listDocs', filtersListing: true },
  [`GET ${P}/workspaces/:workspaceId/docs/search`]: { access: 'read', tool: 'searchDocs', filtersListing: true },
  // workspaceId is a query param here; without it the handler answers 400 before any upstream call.
  [`GET ${P}/docs/:docId`]: {
    access: 'read', tool: 'getDoc',
    check: async (r, req) => {
      const ws = queryString(req, 'workspaceId');
      if (ws) await r.assertDoc(ws, param(req, 'docId'), 'getDoc');
    },
  },
  [`GET ${P}/docs/:docId/pages/:pageId`]: {
    access: 'read', tool: 'getPage',
    check: async (r, req) => {
      const ws = queryString(req, 'workspaceId');
      if (ws) await r.assertDoc(ws, param(req, 'docId'), 'getPage');
    },
  },
  [`POST ${P}/workspaces/:workspaceId/docs`]: {
    access: 'write', tool: 'createDoc',
    check: (r, req) => r.assertDocParent(
      (req.body as Record<string, unknown> | undefined)?.parentId,
      (req.body as Record<string, unknown> | undefined)?.parentType,
      'createDoc',
    ),
  },
  [`POST ${P}/workspaces/:workspaceId/docs/:docId/pages`]: {
    access: 'write', tool: 'createPage',
    check: (r, req) => r.assertDoc(param(req, 'workspaceId'), param(req, 'docId'), 'createPage'),
  },
  [`POST ${P}/workspaces/:workspaceId/docs/:docId/pages/:pageId`]: {
    access: 'write', tool: 'editPage',
    check: (r, req) => r.assertDoc(param(req, 'workspaceId'), param(req, 'docId'), 'editPage'),
  },
  [`POST ${P}/workspaces/:workspaceId/docs/:docId/pages/:pageId/images`]: {
    access: 'write', tool: 'insertImageIntoPage',
    check: (r, req) => r.assertDoc(param(req, 'workspaceId'), param(req, 'docId'), 'insertImageIntoPage'),
  },
  [`GET ${P}/workspaces/:workspaceId/attachments`]: {
    access: 'read', tool: 'getAttachmentInfo',
    check: async (r) => r.assertUnrestricted('getAttachmentInfo', 'an attachment URL does not say which task or doc it belongs to, so it cannot be checked against the allowed spaces, folders and lists'),
  },
  // Re-hosts an image; writes nothing to ClickUp but is an upload, so read-only refuses it.
  ['POST /api/v1/images']: { access: 'write', tool: 'uploadClickUpDocImage' },
};

/** The guard the gate left for this request. Fails closed if the gate did not run. */
export function clickUpRulesOf(res: Response): ClickUpRules {
  const rules = res.locals?.clickUpRules as ClickUpRules | undefined;
  if (!rules) {
    throw new AccessRuleDenied(
      `${CLICKUP_RULES_LABEL}: this route ran without its access-rules check, so it was refused.`,
      'rules-unavailable',
    );
  }
  return rules;
}

/** `{ hiddenByRules: n }` while an allowlist is set; nothing otherwise, so unrestricted responses keep their shape. */
export function hiddenByRulesField(rules: ClickUpRules, hidden: number): { hiddenByRules?: number } {
  return rules.restricted ? { hiddenByRules: hidden } : {};
}

/** REST catch helper: 403 with the rule's message. Re-exported so webServer.ts needs one import. */
export { sendAccessDenied };

/**
 * Route-level middleware after createServiceAuth. Loads the connection's
 * rules, refuses writes on a read-only connection, runs the route's scope
 * checks, and leaves the guard in res.locals for listing handlers.
 */
export async function clickUpRestRulesGate(req: GateRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const method = req.method === 'HEAD' ? 'GET' : req.method;
    const key = `${method} ${req.route?.path ?? req.path}`;
    const session = req.userSession;
    const rules = await loadClickUpRules(session, () => new ClickUpClient(session?.clickUpAccessToken ?? ''));
    res.locals.clickUpRules = rules;
    // Resolve the allowlist here, so a rule entry that matches nothing is a
    // 403 for every route, listing handlers included.
    if (rules.restricted) await rules.scope();
    if (rules.restricted || rules.readOnly) {
      const rule = CLICKUP_REST_RULES[key];
      if (!rule) {
        throw new AccessRuleDenied(
          `${CLICKUP_RULES_LABEL}: ${key} is not classified for access rules, so it is refused while this connection has rules.`,
          'not-allowed',
        );
      }
      if (rule.access === 'write') rules.assertWrite(rule.tool);
      if (rule.check && rules.restricted) await rule.check(rules, req);
    }
  } catch (err) {
    if (sendAccessDenied(res, err)) return;
    // A lookup the check needed failed (e.g. the task does not exist). Its
    // status is Symbol-tagged; copy it so a 404 stays a 404. Never a 401.
    const upstream = clickUpErrorStatus(err);
    if (typeof upstream === 'number') (err as any).code = upstream;
    sendUpstreamError(res, err, { fallback: 'Failed to check this connection\'s ClickUp access rules' });
    return;
  }
  next();
}

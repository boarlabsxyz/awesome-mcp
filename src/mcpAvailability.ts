// Which MCP servers an admin has turned off (the `mcps` instance setting,
// src/instanceSettings.ts). A turned-off server is hidden from the dashboard
// and the integrations page, refuses new connections, and answers 403 on
// every MCP and REST request, so connected clients stop within the settings
// cache window. Connections are kept: turning it back on restores them.
//
// The env-seeded catalog flag (mcp_catalog.is_active, `<NAME>_ENABLED`) still
// decides which connectors the server offers at all; this setting can only
// turn off what is offered.

import type { NextFunction, Request, Response } from 'express';
import { getSetting } from './instanceSettings.js';
import { logConnectRejection, pathForLog } from './website/connectFlowLog.js';

/**
 * True when the admin turned `slug` off. If the setting cannot be read, the
 * answer is "not disabled" and the failure is logged: a settings outage must
 * not take every MCP down with it, and the store it reads is the same one
 * authentication already depends on.
 */
export async function isMcpDisabled(slug: string): Promise<boolean> {
  try {
    return (await getSetting('mcps')).disabled.includes(slug);
  } catch (err: any) {
    console.error(`[mcp-availability] cannot read the mcps setting; treating "${slug}" as on:`, err?.message ?? err);
    return false;
  }
}

/** The slugs an admin turned off, or none when the setting cannot be read. */
export async function disabledMcpSlugs(): Promise<Set<string>> {
  try {
    return new Set((await getSetting('mcps')).disabled);
  } catch (err: any) {
    console.error('[mcp-availability] cannot read the mcps setting; treating every MCP as on:', err?.message ?? err);
    return new Set();
  }
}

export function mcpDisabledBody(slug: string): { error: 'mcp_disabled'; message: string } {
  return {
    error: 'mcp_disabled',
    message: `The administrator has turned off "${slug}" on this server. Ask them to turn it back on.`,
  };
}

/** Express gate: 403 `mcp_disabled` for every request while `slug` is turned off. */
export function requireMcpEnabled(slug: string) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (await isMcpDisabled(slug)) {
      // It answers before mcpOnlyMiddleware, which logs the other rejections
      // in the connect flow; without this a client failing on Connect leaves
      // no trace. pathForLog hides the instance id; no query, no token.
      logConnectRejection('[mcp-availability]', req, 'mcp_disabled', { slug, method: req.method, path: pathForLog(req) });
      res.status(403).json(mcpDisabledBody(slug));
      return;
    }
    next();
  };
}

// Admin Settings tab API: read and change the instance settings
// (src/instanceSettings.ts). Every route sits behind the admin gate passed in
// by webServer.ts (`requireAdmin`), the registerAdminUsageRoutes pattern;
// the gate leaves the admin's email in res.locals.adminEmail for the audit
// fields.

import express, { type Express, type NextFunction, type Response } from 'express';
import { getSettingEntry, setSetting, CACHE_TTL_MS, type SettingKey } from '../instanceSettings.js';
import { listAllMcpCatalogs } from '../mcpCatalogStore.js';

type Gate = (req: any, res: Response, next: NextFunction) => unknown;

/**
 * Extra checks a key's schema cannot make; a message refuses the save with 400.
 * `mcps` may name only connectors this server's catalog has: a typo would
 * otherwise sit in the list turning nothing off.
 */
const preSave: Partial<Record<SettingKey, (body: any) => Promise<string | null>>> = {
  async mcps(body) {
    const disabled = Array.isArray(body?.disabled) ? body.disabled : [];
    const known = new Set((await listAllMcpCatalogs()).map((c) => c.slug));
    const unknown = disabled.filter((s: unknown) => typeof s !== 'string' || !known.has(s));
    return unknown.length ? `Unknown MCP server: ${unknown.map(String).join(', ')}` : null;
  },
};

function save(key: SettingKey) {
  return async (req: any, res: Response) => {
    const adminEmail = res.locals.adminEmail;
    if (typeof adminEmail !== 'string' || !adminEmail) {
      // The gate always sets it; refusing is safer than an unattributed change.
      res.status(500).json({ error: 'Admin identity missing' });
      return;
    }
    try {
      const problem = await preSave[key]?.(req.body);
      if (problem) {
        res.status(400).json({ error: 'Invalid setting', issues: { formErrors: [problem], fieldErrors: {} } });
        return;
      }
      const result = await setSetting(key, req.body, adminEmail);
      if (!result.ok) {
        res.status(400).json({ error: 'Invalid setting', issues: result.error });
        return;
      }
      res.json({ [key]: result.entry, propagationSeconds: CACHE_TTL_MS / 1000 });
    } catch (err: any) {
      console.error(`[admin-settings] saving "${key}" failed:`, err?.message ?? err);
      res.status(500).json({ error: 'Saving the setting failed' });
    }
  };
}

export function registerAdminSettingsRoutes(app: Express, requireAdmin: Gate): void {
  app.get('/api/admin/settings', requireAdmin, async (_req, res: Response) => {
    try {
      res.json({
        signup: await getSettingEntry('signup'),
        mcps: await getSettingEntry('mcps'),
        sensitiveScan: await getSettingEntry('sensitiveScan'),
        // Whether the scanning model is deployed (SENSITIVE_SCAN_LLM_URL); without
        // it an enabled scan runs pattern matching only. Never the URL itself.
        sensitiveScanLlmConfigured: Boolean(process.env.SENSITIVE_SCAN_LLM_URL?.trim()),
        // Every connector, for the on/off switches. `configured` false means
        // the server's own configuration (`<NAME>_ENABLED`, credentials) has
        // it off, which this tab cannot override.
        connectors: (await listAllMcpCatalogs()).map((c) => ({ slug: c.slug, name: c.name, configured: c.isActive })),
        propagationSeconds: CACHE_TTL_MS / 1000,
      });
    } catch (err: any) {
      console.error('[admin-settings] reading failed:', err?.message ?? err);
      res.status(500).json({ error: 'Reading the settings failed' });
    }
  });

  app.put('/api/admin/settings/signup', requireAdmin, express.json(), save('signup'));
  app.put('/api/admin/settings/mcps', requireAdmin, express.json(), save('mcps'));
  app.put('/api/admin/settings/sensitiveScan', requireAdmin, express.json(), save('sensitiveScan'));
}

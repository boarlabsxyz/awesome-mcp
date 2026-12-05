// Admin Settings tab API: read and change the instance settings
// (src/instanceSettings.ts). Every route sits behind the admin gate passed in
// by webServer.ts (`requireAdmin`), the registerAdminUsageRoutes pattern;
// the gate leaves the admin's email in res.locals.adminEmail for the audit
// fields.

import express, { type Express, type NextFunction, type Response } from 'express';
import { getSettingEntry, setSetting, CACHE_TTL_MS, type SettingKey } from '../instanceSettings.js';

type Gate = (req: any, res: Response, next: NextFunction) => unknown;

function save(key: SettingKey) {
  return async (req: any, res: Response) => {
    const adminEmail = res.locals.adminEmail;
    if (typeof adminEmail !== 'string' || !adminEmail) {
      // The gate always sets it; refusing is safer than an unattributed change.
      res.status(500).json({ error: 'Admin identity missing' });
      return;
    }
    try {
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
        propagationSeconds: CACHE_TTL_MS / 1000,
      });
    } catch (err: any) {
      console.error('[admin-settings] reading failed:', err?.message ?? err);
      res.status(500).json({ error: 'Reading the settings failed' });
    }
  });

  app.put('/api/admin/settings/signup', requireAdmin, express.json(), save('signup'));
}

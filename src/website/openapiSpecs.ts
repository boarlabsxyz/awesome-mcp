import fs from 'node:fs/promises';
import path from 'node:path';
import type { Request, Response, NextFunction } from 'express';

/**
 * The OpenAPI spec files under `public/`: `openapi.json` (the combined spec)
 * and `openapi-<service>.json`.
 */
export const OPENAPI_SPEC_ROUTE = /^\/(openapi(?:-[a-z0-9]+)*)\.json$/;

/**
 * Point a spec's `servers` at `baseUrl`, the deployment serving it.
 *
 * The committed files name the hosted REST host (app.awesome-mcp.xyz), which
 * is what awesome-mcp.xyz needs: it proxies the spec files but not the REST
 * paths, so a relative server URL there would send agents to 404s. A
 * self-hosted instance serving those files unchanged would send every
 * spec-driven request, and its credentials, to the hosted app instead of
 * itself, so the served copy names this deployment's own `BASE_URL`.
 */
export function withServerUrl(specJson: string, baseUrl: string): string {
  const spec = JSON.parse(specJson) as { servers?: Array<Record<string, unknown>> };
  const first = Array.isArray(spec.servers) ? spec.servers[0] : undefined;
  spec.servers = [{ ...first, url: baseUrl }];
  return JSON.stringify(spec, null, 2);
}

/**
 * Express handler for `OPENAPI_SPEC_ROUTE`. The files do not change while the
 * process runs and `baseUrl` is fixed per process, so each rewritten spec is
 * cached. A name with no file falls through to the next handler (404).
 */
export function openapiSpecHandler(publicDir: string, baseUrl: string) {
  const cache = new Map<string, Promise<string | null>>();
  const load = (name: string) => {
    let entry = cache.get(name);
    if (!entry) {
      entry = fs.readFile(path.join(publicDir, `${name}.json`), 'utf8')
        .then((json) => withServerUrl(json, baseUrl), () => null);
      cache.set(name, entry);
    }
    return entry;
  };
  return (req: Request, res: Response, next: NextFunction): void => {
    const name = OPENAPI_SPEC_ROUTE.exec(req.path)?.[1];
    if (!name) return next();
    load(name).then((body) => {
      if (body === null) return next();
      res.type('json').send(body);
    }, next);
  };
}

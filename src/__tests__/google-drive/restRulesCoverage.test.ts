// src/__tests__/google-drive/restRulesCoverage.test.ts
// Drift guard for the REST side of the Drive, Sheets and Slides access rules:
// every Express handler on /api/v1/drive, /api/v1/sheets and /api/v1/slides in
// webServer.ts must enforce the connection's rules before doing anything, and
// answer a rule refusal with sendAccessDenied (403 with the rule's message).
//
// The handlers are inline in a 12k-line file, so this reads the source: each
// handler block runs from its app.<method>( to the next one. A loop over a
// routes table (DRIVE_WRITE_ROUTES, SLIDES_WRITE_ROUTES) is one block.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const source = readFileSync(new URL('../../website/webServer.ts', import.meta.url), 'utf8');

const SERVICES = [
  { prefix: '/api/v1/drive', auth: 'requireDriveApiKey', enforce: /enforceDriveRest\(|assertDriveTarget\(/ },
  { prefix: '/api/v1/sheets', auth: 'requireSheetsApiKey', enforce: /enforceSheetsRest\(/ },
  { prefix: '/api/v1/slides', auth: 'requireSlidesApiKey', enforce: /enforceSlidesRest\(/ },
];

/** Each `app.<method>(` registration with its body (up to the next registration). */
function handlerBlocks(): Array<{ head: string; body: string }> {
  const re = /app\.(get|post|put|patch|delete)\(/g;
  const starts: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(source))) starts.push(m.index);
  return starts.map((start, i) => {
    const body = source.slice(start, starts[i + 1] ?? source.length);
    return { head: body.slice(0, body.indexOf('\n')), body };
  });
}

describe('Drive/Sheets/Slides REST handlers enforce access rules', () => {
  const blocks = handlerBlocks();

  for (const svc of SERVICES) {
    it(`every ${svc.prefix} handler checks the rules and maps a refusal to 403`, () => {
      const mine = blocks.filter((b) => b.head.includes(svc.auth));
      assert.ok(mine.length > 0, `no handlers found for ${svc.prefix}`);
      for (const b of mine) {
        const pathMatch = /app\.\w+\(('([^']+)'|route\.path)/.exec(b.head);
        const path = pathMatch?.[2] ?? 'route.path';
        if (pathMatch?.[2]) assert.ok(path.startsWith(svc.prefix), `${path} uses ${svc.auth}`);
        assert.match(b.body, svc.enforce, `${path}: no access-rules check`);
        assert.match(b.body, /sendAccessDenied\(res, err\)/, `${path}: a rule refusal is not answered with sendAccessDenied`);
      }
    });
  }

  it('finds no handler on these prefixes outside the three service auths', () => {
    for (const b of blocks) {
      const path = /app\.\w+\('([^']+)'/.exec(b.head)?.[1];
      if (!path) continue;
      const svc = SERVICES.find((s) => path === s.prefix || path.startsWith(`${s.prefix}/`));
      if (svc) assert.ok(b.head.includes(svc.auth), `${path} is served without ${svc.auth}`);
    }
  });
});

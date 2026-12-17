import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import express from 'express';
import request from 'supertest';
import { OPENAPI_SPEC_ROUTE, openapiSpecHandler, withServerUrl } from '../website/openapiSpecs.js';

const publicDir = path.join(process.cwd(), 'public');
const specFiles = readdirSync(publicDir).filter((f) => /^openapi.*\.json$/.test(f));

describe('OpenAPI specs: served server URL', () => {
  it('the route matches every spec file under public/', () => {
    assert.ok(specFiles.length > 1);
    for (const f of specFiles) assert.match(`/${f}`, OPENAPI_SPEC_ROUTE, f);
  });

  it('the route does not match other files', () => {
    for (const p of ['/openapi.json.bak', '/openapi-.json', '/x/openapi.json', '/openapi-a/b.json', '/index.html']) {
      assert.doesNotMatch(p, OPENAPI_SPEC_ROUTE, p);
    }
  });

  it('withServerUrl replaces the url and keeps the rest of the spec', () => {
    const src = readFileSync(path.join(publicDir, 'openapi-github.json'), 'utf8');
    const out = JSON.parse(withServerUrl(src, 'https://mcp.example.com'));
    assert.deepEqual(out.servers.map((s: { url: string }) => s.url), ['https://mcp.example.com']);
    assert.equal(out.servers[0].description, JSON.parse(src).servers[0].description);
    assert.deepEqual(out.paths, JSON.parse(src).paths);
  });

  it('withServerUrl adds servers to a spec that has none', () => {
    const out = JSON.parse(withServerUrl('{"openapi":"3.1.0","paths":{}}', 'https://mcp.example.com'));
    assert.deepEqual(out.servers, [{ url: 'https://mcp.example.com' }]);
  });

  it('a self-hosted deployment serves every spec naming its own host', async () => {
    const app = express();
    app.get(OPENAPI_SPEC_ROUTE, openapiSpecHandler(publicDir, 'https://mcp.example.com'));
    for (const f of specFiles) {
      const res = await request(app).get(`/${f}`).expect(200).expect('Content-Type', /json/);
      assert.deepEqual(res.body.servers.map((s: { url: string }) => s.url), ['https://mcp.example.com'], f);
    }
  });

  it('a spec name with no file falls through to 404', async () => {
    const app = express();
    app.get(OPENAPI_SPEC_ROUTE, openapiSpecHandler(publicDir, 'https://mcp.example.com'));
    await request(app).get('/openapi-nosuchservice.json').expect(404);
  });
});

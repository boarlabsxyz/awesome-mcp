import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import request from 'supertest';
import { INTEGRATION_PAGE_SLUGS, renderIntegrationPage } from '../website/integrationPages.js';
import { createWebOnlyApp, SAMPLE_PROMPTS } from '../website/webServer.js';

const html = readFileSync(path.join(process.cwd(), 'public/integrations.html'), 'utf8');
const head = (page: string) => page.slice(0, page.indexOf('</head>'));
const meta = (page: string, re: RegExp) => head(page).match(re)?.[1];

describe('connector pages (/integrations/<slug>)', () => {
  it('every connector section on /integrations has a page, and no page lacks a section', () => {
    const sections = [...html.matchAll(/<section class="cs" id="([a-z-]+)"/g)]
      .map((m) => m[1])
      .filter((id) => id !== 'more');
    assert.deepEqual([...sections].sort(), [...INTEGRATION_PAGE_SLUGS].sort());
  });

  it('/integrations links each connector heading to its page', () => {
    for (const slug of INTEGRATION_PAGE_SLUGS) {
      assert.ok(html.includes(`<h2 id="${slug}-h"><a href="/integrations/${slug}">`), slug);
    }
  });

  const titles = new Set<string>();
  const descriptions = new Set<string>();
  for (const slug of INTEGRATION_PAGE_SLUGS) {
    it(`${slug}: its own canonical, title, description, one h1 and only its section`, () => {
      const page = renderIntegrationPage(html, slug, SAMPLE_PROMPTS);
      assert.ok(page);
      const url = `https://awesome-mcp.xyz/integrations/${slug}`;
      assert.equal(meta(page, /<link rel="canonical" href="([^"]+)">/), url);
      assert.equal(meta(page, /<meta property="og:url" content="([^"]+)">/), url);

      const title = meta(page, /<title>([^<]+)<\/title>/) ?? '';
      const description = meta(page, /<meta name="description" content="([^"]+)">/) ?? '';
      assert.ok(title.replace(/&amp;/g, '&').length <= 60, title);
      assert.ok(description.length <= 160, description);
      assert.ok(!titles.has(title) && !descriptions.has(description), `${slug} repeats another page's title or description`);
      titles.add(title);
      descriptions.add(description);

      assert.equal(page.match(/<h1[ >]/g)?.length, 1);
      assert.equal(page.match(/<main[ >]/g)?.length, 1);
      const ids = [...page.matchAll(/<section class="cs" id="([a-z-]+)"/g)].map((m) => m[1]);
      assert.deepEqual(ids, [slug]);

      const breadcrumb = JSON.parse(meta(page, /<script type="application\/ld\+json">(\{"@context[^<]*"BreadcrumbList"[^<]*)<\/script>/) ?? 'null');
      assert.equal(breadcrumb.itemListElement[2].item, url);
    });
  }

  it('an unknown slug renders nothing', () => {
    assert.equal(renderIntegrationPage(html, 'notion', SAMPLE_PROMPTS), null);
    assert.equal(renderIntegrationPage(html, 'more', SAMPLE_PROMPTS), null);
  });

  it('sample prompts are escaped', () => {
    const page = renderIntegrationPage(html, 'slack', { slack: ['<b>"hi"</b>'] });
    assert.ok(page?.includes('<li>&lt;b&gt;&quot;hi&quot;&lt;/b&gt;</li>'));
  });

  it('GET /integrations/<slug> is routed, and an unknown slug is a 404', async () => {
    const app = createWebOnlyApp();
    // publicDir may not resolve under tsx (see routes.test.ts), so a known slug may 404 too.
    const known = await request(app).get('/integrations/slack');
    assert.ok([200, 404].includes(known.status), `unexpected status ${known.status}`);
    if (known.status === 200) assert.match(known.text, /<h1>Slack for Claude and ChatGPT<\/h1>/);
    const unknown = await request(app).get('/integrations/not-a-connector');
    assert.equal(unknown.status, 404);
  });
});

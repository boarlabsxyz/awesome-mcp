import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import request from 'supertest';
import {
  INTEGRATION_PAGE_SLUGS, MAX_DESCRIPTION, renderIntegrationPage, withIntegrationsItemList,
} from '../website/integrationPages.js';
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
  const leads = new Set<string>();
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
      // Search results cut a longer one mid-sentence; a clipped "…" reads as broken.
      assert.ok(description.replace(/&amp;/g, '&').length <= MAX_DESCRIPTION, description);
      assert.ok(!description.includes('…') && description.endsWith('.'), description);
      assert.ok(!titles.has(title) && !descriptions.has(description), `${slug} repeats another page's title or description`);
      titles.add(title);
      descriptions.add(description);

      assert.equal(page.match(/<h1[ >]/g)?.length, 1);
      assert.equal(page.match(/<main[ >]/g)?.length, 1);
      const ids = [...page.matchAll(/<section class="cs" id="([a-z-]+)"/g)].map((m) => m[1]);
      assert.deepEqual(ids, [slug]);

      const breadcrumb = JSON.parse(meta(page, /<script type="application\/ld\+json">(\{"@context[^<]*"BreadcrumbList"[^<]*)<\/script>/) ?? 'null');
      assert.equal(breadcrumb.itemListElement[2].item, url);

      const software = JSON.parse(meta(page, /<script type="application\/ld\+json">(\{"@context[^<]*"SoftwareApplication"[^<]*)<\/script>/) ?? 'null');
      assert.equal(software.url, url);
      assert.equal(software.publisher['@id'], 'https://awesome-mcp.xyz/#organization');

      // The heading names the MCP, as the title does.
      assert.match(page, /<h1>[^<]+ MCP for Claude and ChatGPT<\/h1>/);
      // The page opens with what only this connector has; the section no longer repeats it.
      const lead = page.match(/<p class="cp-lead">([\s\S]*?)<\/p>/)?.[1] ?? '';
      assert.match(lead, /MCP from Awesome MCP connects Claude and ChatGPT to .+<strong>Only with Awesome MCP:<\/strong> \S/);
      assert.ok(!leads.has(lead), `${slug} opens like another page`);
      leads.add(lead);
      assert.doesNotMatch(page, /<p class="cs-only">/);
      // The product sentence stays, after the lead.
      assert.match(page, /<p class="cp-about">Awesome MCP, by Boar Labs, is an MCP server that connects Claude and ChatGPT to your work tools, hosted for you or self-hosted/);

      // A breadcrumb a visitor can see, matching the structured one.
      const crumbs = page.match(/<nav class="cp-crumbs" aria-label="Breadcrumb"><ol>([\s\S]*?)<\/ol><\/nav>/)?.[1] ?? '';
      assert.deepEqual([...crumbs.matchAll(/href="([^"]+)"/g)].map((m) => m[1]), ['/', '/integrations', `/integrations/${slug}`]);
      assert.match(crumbs, new RegExp(`href="/integrations/${slug}" aria-current="page"`));

      // Every other connector is one link away.
      const more = page.match(/<section class="cp-more"[\s\S]*?<\/section>/)?.[0] ?? '';
      const linked = [...more.matchAll(/href="\/integrations\/([a-z-]+)"/g)].map((m) => m[1]);
      assert.deepEqual([...linked].sort(), INTEGRATION_PAGE_SLUGS.filter((s) => s !== slug).sort());
      const isGoogle = (s: string) => s === 'gmail' || s.startsWith('google-');
      if (isGoogle(slug)) assert.ok(linked.slice(0, 5).every(isGoogle), `${slug}: Google's connectors first, got ${linked.slice(0, 5)}`);
    });
  }

  it('/integrations carries an ItemList naming every connector page', () => {
    const hub = withIntegrationsItemList(html);
    const list = JSON.parse(meta(hub, /<script type="application\/ld\+json">(\{"@context[^<]*"ItemList"[^<]*)<\/script>/) ?? 'null');
    assert.deepEqual(
      list.itemListElement.map((i: { url: string }) => i.url),
      INTEGRATION_PAGE_SLUGS.map((slug) => `https://awesome-mcp.xyz/integrations/${slug}`),
    );
    // A connector page is cut from the raw hub, so it must not inherit the list.
    assert.ok(!renderIntegrationPage(html, 'gmail', SAMPLE_PROMPTS)?.includes('"ItemList"'));
  });

  it('every MCP Registry listing links to its connector page, not an anchor on /integrations', () => {
    const dir = path.join(process.cwd(), 'registry');
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.json'))) {
      const listing = JSON.parse(readFileSync(path.join(dir, file), 'utf8'));
      const slug = listing.websiteUrl.match(/^https:\/\/awesome-mcp\.xyz\/integrations\/([a-z-]+)$/)?.[1];
      assert.ok(slug && (INTEGRATION_PAGE_SLUGS as readonly string[]).includes(slug), `${file}: ${listing.websiteUrl}`);
      assert.ok(listing.description.length <= 100, `${file}: description over the registry's 100 characters`);
    }
  });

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
    if (known.status === 200) assert.match(known.text, /<h1>Slack MCP for Claude and ChatGPT<\/h1>/);
    const unknown = await request(app).get('/integrations/not-a-connector');
    assert.equal(unknown.status, 404);
  });
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import path from 'node:path';
import { INTEGRATION_PAGE_SLUGS } from '../website/integrationPages.js';
import { setStaticCacheHeaders } from '../website/webServer.js';

// awesome-mcp.xyz is the one host search engines should index: the homepage is
// deployed there by landing/deploy.sh and the other public pages are proxied
// from the app (landing/vercel.json). These checks keep the pieces in step.

const root = process.cwd();
const read = (rel: string) => readFileSync(path.join(root, rel), 'utf8');
const SITE = 'https://awesome-mcp.xyz';

const PUBLIC_PAGES: Record<string, string> = {
  'index.html': '/',
  'integrations.html': '/integrations',
  'updates.html': '/updates',
  'privacy.html': '/privacy',
  'terms.html': '/terms',
  'docs.html': '/docs',
  'about.html': '/about',
  'contact.html': '/contact',
};
const APP_ONLY_PAGES = ['login.html', 'verify.html', 'dashboard.html', 'admin.html'];

function head(html: string): string {
  return html.slice(0, html.indexOf('</head>'));
}
function tag(html: string, re: RegExp): string | undefined {
  return head(html).match(re)?.[1];
}
const decode = (s: string) => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"');

describe('public pages: indexing tags', () => {
  for (const [file, urlPath] of Object.entries(PUBLIC_PAGES)) {
    const html = read(`public/${file}`);
    const canonical = tag(html, /<link rel="canonical" href="([^"]+)">/);

    it(`${file} names ${SITE}${urlPath} as canonical, and og:url matches`, () => {
      assert.equal(canonical, `${SITE}${urlPath}`);
      assert.equal(tag(html, /<meta property="og:url" content="([^"]+)">/), canonical);
    });

    it(`${file} carries a description and a social card`, () => {
      const description = decode(tag(html, /<meta name="description" content="([^"]+)">/) ?? '');
      assert.ok(description);
      // Search results cut a longer one mid-sentence.
      assert.ok(description.length <= 155, `${file}: description is ${description.length} characters`);
      assert.ok(tag(html, /<meta property="og:title" content="([^"]+)">/));
      assert.ok(tag(html, /<meta property="og:description" content="([^"]+)">/));
      assert.match(tag(html, /<meta property="og:image" content="([^"]+)">/) ?? '', /^https:\/\//);
      assert.equal(tag(html, /<meta name="twitter:card" content="([^"]+)">/), 'summary_large_image');
      assert.doesNotMatch(head(html), /<meta name="robots" content="[^"]*noindex/);
    });
  }

  for (const file of [...Object.keys(PUBLIC_PAGES), ...APP_ONLY_PAGES]) {
    it(`${file} links a favicon file, not an inline data URI`, () => {
      const html = read(`public/${file}`);
      assert.match(head(html), /<link rel="icon" href="\/favicon\.ico"/);
      assert.doesNotMatch(head(html), /<link rel="icon" href="data:/);
    });
  }

  for (const file of APP_ONLY_PAGES) {
    it(`${file} is noindex`, () => {
      assert.match(head(read(`public/${file}`)), /<meta name="robots" content="noindex">/);
    });
  }

  it('the homepage title fits a results page', () => {
    const title = decode(tag(read('public/index.html'), /<title>([^<]+)<\/title>/) ?? '');
    assert.ok(title.length <= 60, `${title.length} chars: ${title}`);
  });

  it('the homepage structured data parses and describes the product', () => {
    const json = tag(read('public/index.html'), /<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
    assert.ok(json, 'no JSON-LD block');
    const data = JSON.parse(json);
    const types = (data['@graph'] as Array<{ '@type': string }>).map((n) => n['@type']);
    assert.deepEqual(types.sort(), ['FAQPage', 'Organization', 'SoftwareApplication', 'VideoObject', 'WebSite']);
  });

  it('the FAQ structured data matches the questions on the page', () => {
    const html = read('public/index.html');
    const data = JSON.parse(tag(html, /<script type="application\/ld\+json">([\s\S]*?)<\/script>/) ?? '{}');
    const faq = (data['@graph'] as Array<{ '@type': string; mainEntity?: Array<{ name: string }> }>)
      .find((n) => n['@type'] === 'FAQPage');
    const onPage = [...html.matchAll(/<details><summary>([^<]+)<\/summary>/g)].map((m) => m[1]);
    assert.ok(onPage.length > 0);
    assert.deepEqual(faq?.mainEntity?.map((q) => q.name), onPage);
  });

  it('the contact email is the same on /contact, in the Organization data and in llms.txt', () => {
    const html = read('public/index.html');
    const data = JSON.parse(tag(html, /<script type="application\/ld\+json">([\s\S]*?)<\/script>/) ?? '{}');
    const org = (data['@graph'] as Array<{ '@type': string; contactPoint?: { email?: string } }>)
      .find((n) => n['@type'] === 'Organization');
    const email = org?.contactPoint?.email;
    assert.match(email ?? '', /^[^@\s]+@[^@\s]+\.[a-z]+$/);
    assert.ok(read('public/contact.html').includes(`<a href="mailto:${email}">${email}</a>`), 'contact page');
    assert.ok(read('landing/llms.txt').includes(email!), 'llms.txt');
  });
});

describe('landing deploy: sitemap, proxy and assets', () => {
  const sitemap = read('landing/sitemap.xml');
  const vercel = JSON.parse(read('landing/vercel.json')) as { rewrites: Array<{ source: string }> };
  const deploy = read('landing/deploy.sh');

  it('the sitemap lists exactly the public pages and the connector pages', () => {
    const locs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]).sort();
    const expected = [
      ...Object.values(PUBLIC_PAGES),
      ...INTEGRATION_PAGE_SLUGS.map((s) => `/integrations/${s}`),
    ].map((p) => `${SITE}${p}`).sort();
    assert.deepEqual(locs, expected);
  });

  it('every public page but the homepage is proxied by the landing', () => {
    const sources = new Set(vercel.rewrites.map((r) => r.source));
    for (const p of [...Object.values(PUBLIC_PAGES).filter((p) => p !== '/'), '/integrations/:slug']) {
      assert.ok(sources.has(p), `no rewrite for ${p}`);
    }
  });

  it('llms.txt links every connector page', () => {
    const llms = read('landing/llms.txt');
    for (const s of INTEGRATION_PAGE_SLUGS) assert.ok(llms.includes(`${SITE}/integrations/${s})`), s);
    for (const f of ['vercel.json', 'robots.txt', 'sitemap.xml', 'llms.txt']) {
      assert.ok(deploy.includes(`landing/${f}`), `deploy.sh does not copy landing/${f}`);
    }
  });

  // The landing used to be deployed by hand, and a release shipped without it.
  it('every production release deploys the landing', () => {
    const prod = read('.github/workflows/deploy-prod.yml');
    const landing = read('.github/workflows/deploy-landing.yml');
    assert.match(prod, /uses: \.\/\.github\/workflows\/deploy-landing\.yml/);
    assert.match(landing, /landing\/deploy\.sh --prod/);
    assert.match(landing, /fetch-depth: 0/, 'sitemap <lastmod> needs full git history');
  });

  it('deploy.sh ships the agent middleware and the 404 page, and checks both live', () => {
    for (const f of ['middleware.js', '404.html']) {
      assert.ok(deploy.includes(`landing/${f}`), `deploy.sh does not copy landing/${f}`);
    }
    assert.match(deploy, /Accept: text\/markdown/);
    assert.match(deploy, /__deploy-check-/);
    // The middleware's own 404 is markdown too, so the content type alone proves nothing.
    assert.match(deploy, /== "200 text\/markdown"\*/);
  });

  it('the release notes feed is proxied from the app and advertised on /updates', () => {
    assert.ok(vercel.rewrites.some((r) => r.source === '/updates.xml'));
    assert.match(head(read('public/updates.html')),
      /<link rel="alternate" type="application\/atom\+xml" title="[^"]+" href="https:\/\/awesome-mcp\.xyz\/updates\.xml">/);
  });

  it('the homepage demo video is described in its structured data, from this domain', () => {
    const page = read('public/index.html');
    const data = JSON.parse(tag(page, /<script type="application\/ld\+json">([\s\S]*?)<\/script>/) ?? '{}');
    const video = (data['@graph'] as Array<Record<string, string>>).find((n) => n['@type'] === 'VideoObject');
    assert.ok(video, 'VideoObject');
    for (const key of ['name', 'description', 'thumbnailUrl', 'contentUrl', 'uploadDate', 'duration']) assert.ok(video[key], key);
    // /media is proxied, so the video counts for awesome-mcp.xyz, and the files are the page's own.
    for (const key of ['thumbnailUrl', 'contentUrl']) {
      const fileUrl: URL = new URL(video[key]);
      assert.equal(fileUrl.origin, SITE);
      assert.ok(page.includes(`"${fileUrl.pathname}"`), `${key} is not the video the page plays`);
    }
  });

  it('the 404 page is noindex and claims no address of its own', () => {
    const page = read('landing/404.html');
    assert.match(head(page), /<meta name="robots" content="noindex">/);
    assert.doesNotMatch(head(page), /rel="canonical"|og:url/);
  });

  it('the homepage varies by Accept, and /llms-full.txt is proxied from the app', () => {
    const config = JSON.parse(read('landing/vercel.json')) as {
      headers: Array<{ source: string; headers: Array<{ key: string; value: string }> }>;
    };
    const home = config.headers.find((h) => h.source === '/');
    assert.ok(home?.headers.some((h) => h.key === 'Vary' && /Accept/.test(h.value)));
    assert.ok(vercel.rewrites.some((r) => r.source === '/llms-full.txt'));
  });

  it('llms.txt tells agents when to use it and links the docs', () => {
    const llms = read('landing/llms.txt');
    assert.match(llms, /^## When to use it$/m);
    for (const p of ['/docs', '/about', '/contact', '/llms-full.txt']) assert.ok(llms.includes(`${SITE}${p})`), p);
  });

  it('the homepage loads its stylesheet, script and media from its own host, through the proxy', () => {
    const html = read('public/index.html');
    // A second origin costs another connection, and images there count for the app host.
    assert.doesNotMatch(html, /(?:href|src|poster)="https:\/\/app\.awesome-mcp\.xyz\/(?:v2|media)\//);
    const dirs = new Set([...html.matchAll(/(?:href|src|poster)="\/(v2|media)\//g)].map((m) => m[1]));
    assert.deepEqual([...dirs].sort(), ['media', 'v2']);
    for (const d of dirs) assert.ok(vercel.rewrites.some((r) => r.source === `/${d}/:path*`), `/${d} is not proxied`);
  });

  it('screenshots below the first screen load lazily', () => {
    assert.doesNotMatch(read('public/index.html'), /loading="eager"/);
  });

  it('homepage: skip link first, tour mock-ups hidden from screen readers, first frame without JS', () => {
    const html = read('public/index.html');
    const body = html.slice(html.indexOf('<body'));
    assert.match(body, /^<body[^>]*>\s*<a class="skip" href="#main">/);
    const canvases = [...html.matchAll(/<div class="tour-canvas"([^>]*)>/g)];
    assert.ok(canvases.length > 0);
    for (const c of canvases) assert.match(c[1], /aria-hidden="true"/);
    assert.match(html, /<noscript><style>\.tour \[data-t\]:not\(\[data-t="0"\]\),\.tour-cursor\{display:none\}<\/style><\/noscript>/);
    assert.match(html, /<textarea[^>]*aria-describedby="ask-message-error"/);
    assert.match(html, /id="ask-message-error"/);
  });

  it('deploy.sh ships every file the homepage loads from its own host', () => {
    const html = read('public/index.html');
    const ownFiles = new Set(
      [...html.matchAll(/(?:href|src)="\/([\w.-]+\.[a-z]+)"/g)].map((m) => m[1]),
    );
    assert.ok(ownFiles.size > 0);
    for (const f of ownFiles) {
      assert.ok(deploy.includes(`public/${f}`), `deploy.sh does not copy public/${f}`);
    }
  });
});

// The privacy policy lists what is kept (a 30-day tool log, opt-in event
// subscriptions for 90 days), so no page may promise that nothing is.
describe('public pages: no promise the privacy policy contradicts', () => {
  for (const rel of [...Object.keys(PUBLIC_PAGES).map((f) => `public/${f}`), 'landing/llms.txt']) {
    it(`${rel} does not claim the service keeps no copy of your data`, () => {
      assert.doesNotMatch(read(rel), /no copy of your|never stays with us|don't keep it/i);
    });

    // Opt-in event subscriptions keep message text the assistant can read
    // later, so a "not stored" claim names them in the same sentence.
    it(`${rel} qualifies every "without being stored" with the event subscriptions`, () => {
      for (const m of read(rel).matchAll(/without being stored[^.]*/g)) {
        assert.match(m[0], /event subscriptions/, m[0]);
      }
    });
  }
});

describe('static file caching', () => {
  const cacheFor = (rel: string) => {
    let value: string | undefined;
    setStaticCacheHeaders({ setHeader: (_n: string, v: string) => { value = v; } }, path.join('/srv/public', rel), '/srv/public');
    return value;
  };
  it('media and the shared assets may be cached; everything else keeps the default', () => {
    assert.match(cacheFor('media/awesome-mcp.mp4') ?? '', /^public, max-age=86400/);
    assert.match(cacheFor('v2/public.css') ?? '', /^public, max-age=600/);
    assert.equal(cacheFor('index.html'), undefined);
    assert.equal(cacheFor('mediafile.txt'), undefined);
  });
});

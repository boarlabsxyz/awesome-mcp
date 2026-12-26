import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import request from 'supertest';
import { htmlToMarkdown, notFoundMarkdown, pageMarkdown, prefersMarkdown } from '../website/markdown.js';
import { INTEGRATION_PAGE_SLUGS, renderIntegrationPage } from '../website/integrationPages.js';
import { buildLlmsFullText, createWebOnlyApp, SAMPLE_PROMPTS } from '../website/webServer.js';
// @ts-expect-error -- plain JS shipped to Vercel as is, no type declarations.
import landingMiddleware, { prefersMarkdown as landingPrefersMarkdown } from '../../landing/middleware.js';

const read = (rel: string) => readFileSync(path.join(process.cwd(), rel), 'utf8');

describe('prefersMarkdown', () => {
  const cases: Array<[string | undefined, boolean]> = [
    [undefined, false],
    ['', false],
    ['*/*', false],
    ['text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', false],
    ['text/markdown', true],
    ['text/markdown, */*', true],
    ['text/markdown;q=0.9, text/html', false],
    ['text/html;q=0.5, text/markdown', true],
    ['text/markdown, text/html', true],
    ['TEXT/MARKDOWN', true],
    ['text/x-markdown', true],
    ['text/markdown;q=0', false],
    ['text/markdown;q=abc', false],
  ];
  for (const [accept, want] of cases) {
    it(`${JSON.stringify(accept)} → ${want}, in the app and in landing/middleware.js`, () => {
      assert.equal(prefersMarkdown(accept), want);
      assert.equal(landingPrefersMarkdown(accept), want);
    });
  }
});

describe('htmlToMarkdown', () => {
  it('renders headings, lists, links, emphasis, code and tables from <main> only', () => {
    const md = htmlToMarkdown(`<html><head><title>T</title></head><body>
      <header><a href="/x">Nav</a></header>
      <main><h1>Title &amp; more</h1><p>Read <a href="/docs">the docs</a> and <strong>this</strong>.</p>
      <ul><li>one</li><li>two <code>x</code></li></ul>
      <ol><li>first</li><li>second</li></ol>
      <table><caption>Cap</caption><tr><th>A</th><th>B</th></tr><tr><td>1 | 2</td><td>3</td></tr></table>
      <pre><code>curl  -H x</code></pre></main>
      <footer>Foot</footer></body></html>`, 'https://awesome-mcp.xyz/p');
    assert.equal(md, [
      '# Title & more',
      '',
      'Read [the docs](https://awesome-mcp.xyz/docs) and **this**.',
      '',
      '- one',
      '- two `x`',
      '',
      '1. first',
      '2. second',
      '',
      'Cap',
      '',
      '| A | B |',
      '| --- | --- |',
      '| 1 \\| 2 | 3 |',
      '',
      '```',
      'curl  -H x',
      '```',
    ].join('\n'));
  });

  it('drops what is not reading matter', () => {
    const md = htmlToMarkdown(`<main><p>kept</p>
      <figure data-md="skip"><p>tour</p></figure><div hidden>hidden</div><div aria-hidden="true">aria</div>
      <form><label>Email</label><input></form><script>var x = "<p>no</p>";</script><style>p{}</style>
      <button>Click</button><dialog><p>dlg</p></dialog><svg><text>svg</text></svg><template><p>tpl</p></template></main>`);
    assert.equal(md, 'kept');
  });

  it('renders FAQ details as a bold question and its answer', () => {
    const md = htmlToMarkdown('<main><details><summary>Is it free?</summary><p>Yes, in beta.</p></details></main>');
    assert.equal(md, '**Is it free?**\n\nYes, in beta.');
  });
});

describe('markdown of the real pages', () => {
  const pages: Array<[string, string]> = [
    ...['index', 'docs', 'about', 'contact', 'privacy', 'terms', 'updates', 'integrations']
      .map((f): [string, string] => [f, read(`public/${f}.html`)]),
    ...INTEGRATION_PAGE_SLUGS.map((slug): [string, string] =>
      [`integrations/${slug}`, renderIntegrationPage(read('public/integrations.html'), slug, SAMPLE_PROMPTS)!]),
  ];
  for (const [name, html] of pages) {
    it(`${name}: one title, no markup left, source named`, () => {
      const md = pageMarkdown(html);
      assert.equal(md.match(/^# /gm)?.length, 1, 'exactly one # heading');
      const prose = md.replace(/```[\s\S]*?```/g, '').replace(/`[^`]*`/g, '');
      assert.doesNotMatch(prose, /(?<!\\)<\/?[a-z][\w-]*[\s>]/i, 'an HTML tag survived');
      assert.doesNotMatch(prose, /&(amp|lt|gt|quot|#\d+);/, 'an entity survived');
      assert.doesNotMatch(md, /undefined|\[object/);
      assert.match(md, /Source: https:\/\/awesome-mcp\.xyz\//);
    });
  }

  it('the homepage keeps its hero and FAQ, and leaves out the animated tours', () => {
    const md = pageMarkdown(read('public/index.html'));
    assert.match(md, /^# Connect AI to your work tools\. Keep the private stuff private\.$/m);
    assert.match(md, /^## Before you connect anything\.$/m);
    assert.match(md, /\*\*[^*]+\?\*\*/, 'FAQ questions');
    assert.doesNotMatch(md, /Copy URLAccess Rules|alex@company\.com/, 'tour UI leaked');
  });

  it('a connector page keeps its comparison table', () => {
    const md = pageMarkdown(renderIntegrationPage(read('public/integrations.html'), 'slack', SAMPLE_PROMPTS)!);
    assert.match(md, /^\| Feature \| Claude web \| ChatGPT web \| Awesome MCP \|$/m);
  });

  it('inline code keeps its angle brackets as written', () => {
    assert.match(pageMarkdown(read('public/docs.html')), /`…\/mcp\/<connection id>`/);
  });
});

describe('/llms-full.txt', () => {
  // The real files, read from the repo: publicDir may not resolve under tsx.
  const fromRepo = async (file: string, transform?: (html: string) => string | null) => {
    const html = read(`public/${file}`);
    return transform ? transform(html) : html;
  };

  it('holds every page it lists, each connector included', async () => {
    const text = await buildLlmsFullText(fromRepo);
    for (const title of ['Connect AI to your work tools', 'Privacy', 'Terms']) assert.ok(text.includes(title), title);
    // One source line per page: home, docs, about, the connectors, contact, privacy, terms.
    assert.equal(text.match(/^.*Source: https:\/\/awesome-mcp\.xyz\//gm)?.length, INTEGRATION_PAGE_SLUGS.length + 6);
    for (const slug of INTEGRATION_PAGE_SLUGS) assert.ok(text.includes(`Source: https://awesome-mcp.xyz/integrations/${slug} `), slug);
  });

  it('fails on a page it cannot read instead of answering without it', async () => {
    await assert.rejects(
      buildLlmsFullText(async (file, transform) => (file === 'about.html' ? null : fromRepo(file, transform))),
      /about\.html is missing/,
    );
    await assert.rejects(
      buildLlmsFullText(async (file, transform) =>
        fromRepo(file, file === 'integrations.html' ? (html) => (transform!(html)?.includes('id="slack-h"') ? null : transform!(html)) : transform)),
      /integrations\.html#slack/,
    );
  });
});

describe('app: markdown negotiation and 404s', () => {
  const app = createWebOnlyApp();

  it('a public page says it varies by Accept, as HTML and as markdown', async () => {
    const html = await request(app).get('/privacy');
    assert.match(String(html.headers.vary), /Accept/i);
    const md = await request(app).get('/privacy').set('Accept', 'text/markdown');
    assert.match(String(md.headers.vary), /Accept/i);
    // publicDir may not resolve under tsx (routes.test.ts), so this is the page or the markdown 404.
    assert.ok([200, 404].includes(md.status));
    assert.match(String(md.headers['content-type']), /^text\/markdown/);
  });

  it('a browser still gets HTML', async () => {
    const res = await request(app).get('/terms').set('Accept', 'text/html,*/*;q=0.8');
    assert.doesNotMatch(String(res.headers['content-type'] ?? ''), /markdown/);
  });

  it('an unknown connector page asked for as markdown is a markdown 404', async () => {
    const res = await request(app).get('/integrations/not-a-connector').set('Accept', 'text/markdown');
    assert.equal(res.status, 404);
    assert.match(String(res.headers['content-type']), /^text\/markdown/);
    assert.match(res.text, /^# Page not found/);
  });

  it('an unknown /api/ path is a JSON 404 that points at the docs', async () => {
    const res = await request(app).get('/api/v1/no-such-endpoint');
    assert.equal(res.status, 404);
    assert.match(String(res.headers['content-type']), /^application\/json/);
    assert.equal(res.body.error, 'not_found');
    assert.equal(res.body.docs, 'https://awesome-mcp.xyz/docs');
  });

  it('an unknown page is a markdown 404 for an agent and Express\'s own for a browser', async () => {
    const md = await request(app).get('/no-such-page').set('Accept', 'text/markdown');
    assert.equal(md.status, 404);
    assert.equal(md.text, notFoundMarkdown('/no-such-page'));
    const html = await request(app).get('/no-such-page');
    assert.equal(html.status, 404);
    assert.doesNotMatch(String(html.headers['content-type']), /markdown|json/);
  });

  it('existing API routes still answer, not the 404 handler', async () => {
    const res = await request(app).get('/api/v1/catalogs');
    assert.notEqual(res.body?.error, 'not_found');
  });
});

describe('landing/middleware.js', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });
  const call = (pathname: string, accept?: string) =>
    landingMiddleware(new Request(`https://awesome-mcp.xyz${pathname}`, { headers: accept ? { accept } : {} }));
  const stubFetch = (res: () => Response | Promise<Response>) => {
    const seen: string[] = [];
    globalThis.fetch = (async (url: string | URL) => { seen.push(String(url)); return res(); }) as typeof fetch;
    return seen;
  };

  it('only runs for paths without a dot', () => {
    const re = new RegExp(`^${'/((?!.*\\.).*)'}$`);
    assert.ok(re.test('/') && re.test('/integrations/slack') && re.test('/docs'));
    assert.ok(!re.test('/llms.txt') && !re.test('/sitemap.xml') && !re.test('/media/a.jpg'));
  });

  // Vercel answers a middleware that returns nothing with an empty 200 (seen
  // under `vercel dev`), so passing through must be the explicit next().
  const passesThrough = (res: Response) => res instanceof Response && res.headers.get('x-middleware-next') === '1';

  it('lets a browser through untouched', async () => {
    const seen = stubFetch(() => new Response('x'));
    assert.ok(passesThrough(await call('/', 'text/html,*/*;q=0.8')));
    assert.ok(passesThrough(await call('/integrations/slack')));
    assert.deepEqual(seen, []);
  });

  it('serves the homepage as the app\'s /index.md, and other pages from the same path', async () => {
    const seen = stubFetch(() => new Response('# Home\n', {
      headers: { 'content-type': 'text/markdown; charset=utf-8', link: '<https://awesome-mcp.xyz/>; rel="canonical"' },
    }));
    const home: Response = await call('/', 'text/markdown');
    assert.equal(home.status, 200);
    assert.equal(home.headers.get('content-type'), 'text/markdown; charset=utf-8');
    assert.equal(home.headers.get('vary'), 'Accept');
    assert.equal(home.headers.get('link'), '<https://awesome-mcp.xyz/>; rel="canonical"');
    assert.equal(await home.text(), '# Home\n');
    await call('/integrations/slack', 'text/markdown');
    assert.deepEqual(seen, ['https://app.awesome-mcp.xyz/index.md', 'https://app.awesome-mcp.xyz/integrations/slack']);
  });

  it('turns an unknown page into a markdown 404, and an app outage into a 502', async () => {
    stubFetch(() => new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain' } }));
    const missing: Response = await call('/nope', 'text/markdown');
    assert.equal(missing.status, 404);
    assert.equal(await missing.text(), notFoundMarkdown('/nope'));
    stubFetch(() => new Response('', { status: 503 }));
    assert.equal((await call('/docs', 'text/markdown') as Response).status, 502);
    stubFetch(() => { throw new Error('network'); });
    assert.equal((await call('/docs', 'text/markdown') as Response).status, 502);
  });

  it('answers an unknown /api/ path with JSON, but leaves the proxied catalog alone', async () => {
    const res: Response = await call('/api/v1/docs');
    assert.equal(res.status, 404);
    assert.equal((await res.json()).error, 'not_found');
    assert.ok(passesThrough(await call('/api/v1/catalogs')));
  });

  it('leaves the sign-in redirects to vercel.json', async () => {
    const seen = stubFetch(() => new Response('x'));
    assert.ok(passesThrough(await call('/login', 'text/markdown')));
    assert.deepEqual(seen, []);
  });
});

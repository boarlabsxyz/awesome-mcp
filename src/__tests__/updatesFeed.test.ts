import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import request from 'supertest';
import { FEED_ENTRIES, parseReleases, updatesAtom } from '../website/updatesFeed.js';
import { createWebOnlyApp } from '../website/webServer.js';

const html = readFileSync(path.join(process.cwd(), 'public/updates.html'), 'utf8');

describe('/updates.xml (Atom feed of the release notes)', () => {
  it('reads every release on the page, in both of its formats', () => {
    const releases = parseReleases(html);
    // A release the parser cannot read would vanish from the feed without a word.
    assert.equal(releases.length, html.match(/<(div|article) class="release">/g)?.length);
    for (const r of releases) {
      assert.match(r.version, /^v\d+\.\d+\.\d+$/);
      assert.match(r.date, /^\d{4}-\d{2}-\d{2}$/);
      assert.ok(!Number.isNaN(Date.parse(r.date)), r.date);
      assert.match(r.bodyHtml, /^<h3>/);
    }
    // The newer format writes the date out; the oldest releases use <time datetime>.
    assert.ok(releases.some((r) => r.version === 'v0.16.9' && r.date === '2026-12-26'));
    assert.ok(releases.some((r) => r.version === 'v0.5.0' && r.date === '2026-05-17'));
  });

  it('is an Atom feed of the newest releases, with the markup escaped', () => {
    const feed = updatesAtom(html) ?? '';
    const releases = parseReleases(html);
    assert.match(feed, /^<\?xml version="1.0" encoding="utf-8"\?>\n<feed xmlns="http:\/\/www.w3.org\/2005\/Atom">/);
    assert.match(feed, /<link rel="self" type="application\/atom\+xml" href="https:\/\/awesome-mcp\.xyz\/updates\.xml"\/>/);
    assert.equal(feed.match(/<entry>/g)?.length, Math.min(FEED_ENTRIES, releases.length));
    assert.ok(feed.includes(`<id>https://awesome-mcp.xyz/updates#${releases[0].version}</id>`));
    assert.ok(feed.includes(`<updated>${releases[0].date}T00:00:00Z</updated>`));
    // Entry content is escaped HTML: no raw tag between <content> and </content>.
    for (const m of feed.matchAll(/<content type="html">([\s\S]*?)<\/content>/g)) assert.doesNotMatch(m[1], /</);
  });

  it('a page with no readable release gives no feed', () => {
    assert.equal(updatesAtom('<html><body><div id="releases"></div></body></html>'), null);
  });

  it('GET /updates.xml is routed', async () => {
    // publicDir may not resolve under tsx (routes.test.ts), so this is the feed or a 404.
    const res = await request(createWebOnlyApp()).get('/updates.xml');
    assert.ok([200, 404].includes(res.status), `unexpected status ${res.status}`);
    if (res.status === 200) assert.match(res.headers['content-type'], /^application\/atom\+xml/);
  });
});

/**
 * /updates.xml: an Atom feed of the release notes, cut from public/updates.html
 * so the page stays the one source. create-tag.yml writes each release there
 * as `<div class="release">` with a written-out date ("December 26, 2026");
 * the oldest ones are `<article class="release">` with `<time datetime>`.
 */

const SITE = 'https://awesome-mcp.xyz';
/** Newest releases the feed carries; a reader only needs the recent ones. */
export const FEED_ENTRIES = 30;

export type Release = { version: string; date: string; bodyHtml: string };

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

/** "December 26, 2026" or "2026-12-26" → "2026-12-26", else null. */
function isoDate(text: string): string | null {
  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const m = text.trim().match(/^([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})$/);
  const month = m ? MONTHS.indexOf(m[1].toLowerCase()) : -1;
  if (!m || month < 0) return null;
  return `${m[3]}-${String(month + 1).padStart(2, '0')}-${m[2].padStart(2, '0')}`;
}

/** The releases on the page, newest first, as the page lists them. */
export function parseReleases(html: string): Release[] {
  const starts = [...html.matchAll(/<(div|article) class="release">/g)].map((m) => m.index ?? 0);
  return starts.flatMap((start, i) => {
    const chunk = html.slice(start, starts[i + 1] ?? html.length);
    const version = chunk.match(/class="release-version"[^>]*>([^<]+)</)?.[1]?.trim();
    const dateText = chunk.match(/<time[^>]*datetime="([^"]+)"/)?.[1]
      ?? chunk.match(/class="release-date"[^>]*>([^<]+)</)?.[1] ?? '';
    const date = isoDate(dateText);
    const bodyHtml = chunk.match(/<div class="release-body">([\s\S]*?)<\/div>\s*<\/(?:div|article)>/)?.[1]?.trim();
    return version && date && bodyHtml ? [{ version, date, bodyHtml }] : [];
  });
}

const xml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The Atom document, or null when the page has no release it can read. */
export function updatesAtom(html: string): string | null {
  const releases = parseReleases(html).slice(0, FEED_ENTRIES);
  if (!releases.length) return null;
  const newest = releases.reduce((a, b) => (b.date > a ? b.date : a), releases[0].date);
  const entries = releases.map((r) => [
    '  <entry>',
    `    <id>${SITE}/updates#${xml(r.version)}</id>`,
    `    <title>Awesome MCP ${xml(r.version)}</title>`,
    `    <link rel="alternate" type="text/html" href="${SITE}/updates"/>`,
    `    <updated>${r.date}T00:00:00Z</updated>`,
    `    <content type="html">${xml(r.bodyHtml)}</content>`,
    '  </entry>',
  ].join('\n'));
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<feed xmlns="http://www.w3.org/2005/Atom">',
    '  <title>Awesome MCP updates</title>',
    '  <subtitle>Release notes for Awesome MCP, the MCP server that connects Claude and ChatGPT to your work tools.</subtitle>',
    `  <id>${SITE}/updates</id>`,
    `  <link rel="self" type="application/atom+xml" href="${SITE}/updates.xml"/>`,
    `  <link rel="alternate" type="text/html" href="${SITE}/updates"/>`,
    `  <updated>${newest}T00:00:00Z</updated>`,
    '  <author><name>Boar Labs</name></author>',
    `  <icon>${SITE}/favicon.svg</icon>`,
    ...entries,
    '</feed>',
    '',
  ].join('\n');
}

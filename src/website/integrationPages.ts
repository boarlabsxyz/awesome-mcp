/**
 * One page per connector at /integrations/<slug>, cut from public/integrations.html.
 *
 * The comparison table on /integrations is the single source: each page shows
 * that connector's section with its own title, description, canonical and
 * breadcrumb, plus how to connect it and sample prompts. A search or an AI
 * assistant answering "Slack MCP for ChatGPT" can then land on a page about
 * Slack rather than on an anchor in a sixteen-connector page.
 */

const SITE = 'https://awesome-mcp.xyz';

/** Section ids on /integrations that get a page, in the page's order. */
export const INTEGRATION_PAGE_SLUGS = [
  'gmail', 'google-drive', 'google-docs', 'google-sheets', 'google-calendar', 'google-slides',
  'slack', 'github', 'hubspot', 'clickup', 'outline', 'peopleforce', 'redmine', 'supabase',
  'pinecone', 'browserbase',
] as const;

/** Catalog slugs whose sample prompts belong on a section's page. */
const CATALOG_SLUGS: Record<string, string[]> = {
  gmail: ['google-gmail'],
  slack: ['slack', 'slack-bot'],
};

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const stripTags = (s: string) =>
  s.replace(/<[^>]+>/g, '').replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

/** Longest meta description we write: search results cut longer ones mid-sentence. */
export const MAX_DESCRIPTION = 155;

/**
 * The page's meta description: "<Name> MCP for Claude and ChatGPT." plus the
 * section's first "Only with Awesome MCP" point when the whole fits, else a
 * generic second sentence. Never cut, so it never ends in "…".
 */
function describe(name: string, firstPoint: string): string {
  const lead = `${name} MCP for Claude and ChatGPT.`;
  const withPoint = `${lead} ${firstPoint}`;
  if (firstPoint && withPoint.length <= MAX_DESCRIPTION) return withPoint;
  return `${lead} Compared feature by feature with what they offer built in.`;
}

/** Each connector's display name, from its linked heading on /integrations. */
function connectorNames(html: string): Array<{ slug: string; name: string }> {
  return INTEGRATION_PAGE_SLUGS.flatMap((slug) => {
    const name = html.match(new RegExp(`<h2 id="${slug}-h">(?:<a [^>]*>)?([^<]+)(?:</a>)?</h2>`))?.[1]?.trim();
    return name ? [{ slug, name }] : [];
  });
}

const jsonLd = (data: unknown) =>
  `<script type="application/ld+json">${JSON.stringify(data).replace(/</g, '\\u003c')}</script>`;

/** /integrations with an ItemList of the connector pages, so crawlers see the hub's children. */
export function withIntegrationsItemList(html: string): string {
  const itemList = {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    name: 'Awesome MCP connectors',
    itemListElement: connectorNames(html).map(({ slug, name }, i) => ({
      '@type': 'ListItem',
      position: i + 1,
      name,
      url: `${SITE}/integrations/${slug}`,
    })),
  };
  return html.replace('</head>', () => `  ${jsonLd(itemList)}\n</head>`);
}

/**
 * The page for one connector, or null if `html` has no section for it.
 * `html` is public/integrations.html; `samplePrompts` is keyed by catalog slug.
 */
export function renderIntegrationPage(
  html: string,
  slug: string,
  samplePrompts: Record<string, string[]>,
): string | null {
  if (!(INTEGRATION_PAGE_SLUGS as readonly string[]).includes(slug)) return null;
  const sectionMatch = html.match(new RegExp(`<section class="cs" id="${slug}"[^>]*>[\\s\\S]*?</section>`));
  if (!sectionMatch) return null;
  let section = sectionMatch[0];

  const headingRe = new RegExp(`<h2 id="${slug}-h">(?:<a [^>]*>)?([^<]+)(?:</a>)?</h2>`);
  const name = section.match(headingRe)?.[1]?.trim();
  if (!name) return null;
  section = section.replace(headingRe, `<h2 id="${slug}-h">${name}, feature by feature</h2>`);

  // What only this connector has opens the page, so no two pages start alike;
  // it moves out of the section rather than appearing twice.
  const onlyWithHtml = section.match(/<p class="cs-only">([\s\S]*?)<\/p>/)?.[1] ?? '';
  section = section.replace(/<p class="cs-only">[\s\S]*?<\/p>/, '');
  const onlyWith = stripTags(onlyWithHtml).replace(/^Only with Awesome MCP:\s*/, '');
  const firstPoint = onlyWith.split(/(?<=\.)\s/)[0] ?? '';
  const checked = stripTags(html.match(/Checked against[^<]*?\./)?.[0] ?? '');

  const url = `${SITE}/integrations/${slug}`;
  const title = `${name} MCP for Claude &amp; ChatGPT · Awesome MCP`;
  const plainDescription = describe(name, firstPoint);
  const description = escapeHtml(plainDescription);

  const prompts = (CATALOG_SLUGS[slug] ?? [slug]).flatMap((s) => samplePrompts[s] ?? []);
  const promptsHtml = prompts.length
    ? `<h2 id="ask-h">Things to ask</h2><ul class="ip-prompts">${prompts.map((p) => `<li>${escapeHtml(p)}</li>`).join('')}</ul>`
    : '';

  const breadcrumb = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Awesome MCP', item: `${SITE}/` },
      { '@type': 'ListItem', position: 2, name: 'Integrations', item: `${SITE}/integrations` },
      { '@type': 'ListItem', position: 3, name, item: url },
    ],
  };
  const software = {
    '@context': 'https://schema.org',
    '@type': 'SoftwareApplication',
    name: `Awesome MCP for ${name}`,
    url,
    description: plainDescription,
    applicationCategory: 'BusinessApplication',
    operatingSystem: 'Web',
    isAccessibleForFree: true,
    offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD', description: 'Free during the public beta' },
    publisher: { '@type': 'Organization', '@id': `${SITE}/#organization`, name: 'Boar Labs', url: `${SITE}/` },
  };

  const lead = onlyWithHtml
    ? `${name} MCP from Awesome MCP connects Claude and ChatGPT to ${name}. ${onlyWithHtml}`
    : `${name} MCP from Awesome MCP connects Claude and ChatGPT to ${name}.`;

  // The other connectors, Google's next to each other on a Google page: links
  // between siblings, not only up to the hub.
  const family = (s: string) => (s === 'gmail' || s.startsWith('google-') ? 'google' : s);
  const others = connectorNames(html)
    .filter((c) => c.slug !== slug)
    .sort((a, b) => Number(family(b.slug) === family(slug)) - Number(family(a.slug) === family(slug)));
  const moreHtml = others.length
    ? `<section class="cp-more" aria-labelledby="more-h"><h2 id="more-h">Other connectors</h2><ul>` +
      others.map((c) => `<li><a href="/integrations/${c.slug}">${c.name} MCP</a></li>`).join('') +
      `</ul></section>\n`
    : '';

  const main =
    `<main id="main" class="cl-wrap compare-page">\n` +
    `<header class="cp-head"><nav class="cp-crumbs" aria-label="Breadcrumb"><ol><li><a href="/">Home</a></li><li><a href="/integrations">Integrations</a></li><li><a href="/integrations/${slug}" aria-current="page">${name} MCP</a></li></ol></nav>\n` +
    `<h1>${name} MCP for Claude and ChatGPT</h1>\n` +
    `<p class="cp-lead">${lead}</p>\n` +
    `<p class="cp-about">Awesome MCP, by Boar Labs, is an MCP server that connects Claude and ChatGPT to your work tools, hosted for you or self-hosted on your own servers. It runs in the cloud, so there is nothing to install. Below, its ${name} connector is compared feature by feature with what Claude and ChatGPT offer built in, in the browser (claude.ai and chatgpt.com). ${escapeHtml(checked)}</p>\n` +
    `<ul class="cp-legend" aria-label="Legend"><li><span class="lv-yes">✓</span> Yes</li><li><span class="lv-part">◐</span> Partly</li><li><span class="lv-no">—</span> No</li><li><span class="lv-unk">?</span> Not documented</li></ul></header>\n` +
    `${section}\n` +
    `<section class="cs ip-setup" aria-labelledby="setup-h"><h2 id="setup-h">How to connect ${name}</h2><ol>` +
    `<li>Sign up at <a href="https://awesome-mcp.xyz/">awesome-mcp.xyz</a> with Google or an email and password.</li>` +
    `<li>In the dashboard, add ${name} and connect the account you want to use: approve access, or paste an API token where ${name} uses one.</li>` +
    `<li>Copy the connection's URL into Claude (Settings → Connectors → Add custom connector) or ChatGPT on the web, and ask away.</li>` +
    `</ol>${promptsHtml}</section>\n` +
    moreHtml +
    `<p class="cp-foot"><a href="/integrations">← Every connector, compared</a> · Something wrong or out of date? <a href="https://awesome-mcp.xyz/#ask">Tell us</a> and we'll fix it.</p>\n` +
    `</main>`;

  let page = html.replace(/<main id="main"[\s\S]*?<\/main>/, () => main);
  page = page
    .replace(/<title>[^<]*<\/title>/, `<title>${title}</title>`)
    .replace(/<meta name="description" content="[^"]*">/, `<meta name="description" content="${description}">`)
    .replace(/<link rel="canonical" href="[^"]*">/, `<link rel="canonical" href="${url}">`)
    .replace(/<meta property="og:url" content="[^"]*">/, `<meta property="og:url" content="${url}">`)
    .replace(/<meta property="og:title" content="[^"]*">/, `<meta property="og:title" content="${title}">`)
    .replace(/<meta property="og:description" content="[^"]*">/, `<meta property="og:description" content="${description}">`)
    .replace('</head>', () => `  ${jsonLd(breadcrumb)}\n  ${jsonLd(software)}\n</head>`);
  return page;
}

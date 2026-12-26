/* global fetch, Response, URL */
// Vercel Routing Middleware for awesome-mcp.xyz, for agents.
//
// - A request that asks for markdown (Accept: text/markdown) gets the page as
//   markdown, from the app (src/website/markdown.ts), which makes it from the
//   same HTML the browser gets. The homepage's is the app's /index.md.
// - An unknown page asked for as markdown is a markdown 404; an unknown /api/
//   path is a JSON 404, because the REST API lives on app.awesome-mcp.xyz.
// - Everything else passes through untouched: browsers never send
//   text/markdown, so they get the same pages as before.
//
// No imports and no build step: deploy.sh ships this file as it is. Keep
// prefersMarkdown in step with src/website/markdown.ts (markdown.test.ts runs
// both against the same cases).

const SITE = 'https://awesome-mcp.xyz';
const APP = 'https://app.awesome-mcp.xyz';
const MARKDOWN = 'text/markdown; charset=utf-8';

// Paths without a dot are pages; files (llms.txt, sitemap.xml, images) are
// served as they are.
// Node.js runtime: Vercel deprecates Edge for Routing Middleware.
export const config = { runtime: 'nodejs', matcher: ['/((?!.*\\.).*)'] };

export function prefersMarkdown(accept) {
  if (!accept) return false;
  let md = 0;
  let html = 0;
  for (const part of accept.toLowerCase().split(',')) {
    const [type, ...params] = part.trim().split(';').map((s) => s.trim());
    const qParam = params.find((p) => p.startsWith('q='));
    const q = qParam ? Number(qParam.slice(2)) : 1;
    if (!Number.isFinite(q)) continue;
    if (type === 'text/markdown' || type === 'text/x-markdown') md = Math.max(md, q);
    else if (type === 'text/html' || type === 'application/xhtml+xml') html = Math.max(html, q);
  }
  return md > 0 && md >= html;
}

// "Carry on to the page", as next() from @vercel/functions says it. Returning
// nothing is not the same: Vercel answers that with an empty 200.
function next() {
  return new Response(null, { headers: { 'x-middleware-next': '1' } });
}

function markdown(body, status, link) {
  const headers = { 'content-type': MARKDOWN, vary: 'Accept', 'cache-control': 'public, max-age=300' };
  // The app names the HTML page as canonical, so search engines index that.
  if (link) headers.link = link;
  return new Response(body, { status, headers });
}

function notFound(path) {
  return markdown([
    '# Page not found',
    '',
    `There is no page at \`${path}\` on Awesome MCP.`,
    '',
    `- Every page, with a summary: ${SITE}/llms.txt`,
    `- Developer docs (connecting, MCP endpoints, the REST API): ${SITE}/docs`,
    `- Every connector: ${SITE}/integrations`,
    `- Sitemap: ${SITE}/sitemap.xml`,
    '',
  ].join('\n'), 404);
}

export default async function middleware(request) {
  const path = new URL(request.url).pathname;

  if (path.startsWith('/api/') && path !== '/api/v1/catalogs') {
    return Response.json({
      error: 'not_found',
      message: `No endpoint answers ${request.method} ${path} on awesome-mcp.xyz. The REST API is at ${APP}/api/v1.`,
      docs: `${SITE}/docs`,
      openapi: `${APP}/openapi.json`,
    }, { status: 404 });
  }

  if (!prefersMarkdown(request.headers.get('accept'))) return next();
  // vercel.json redirects these to the app's sign-in pages.
  if (path === '/login' || path === '/dashboard') return next();

  let res;
  try {
    res = await fetch(`${APP}${path === '/' ? '/index.md' : path}`, {
      headers: { accept: 'text/markdown' },
      redirect: 'manual',
    });
  } catch {
    return markdown(`# Temporarily unavailable\n\nThe markdown version of \`${path}\` could not be fetched. Try again shortly, or read ${SITE}/llms.txt.\n`, 502);
  }
  if (res.ok && (res.headers.get('content-type') || '').startsWith('text/markdown')) {
    return markdown(await res.text(), 200, res.headers.get('link'));
  }
  if (res.status >= 500) {
    return markdown(`# Temporarily unavailable\n\nThe markdown version of \`${path}\` could not be fetched. Try again shortly, or read ${SITE}/llms.txt.\n`, 502);
  }
  return notFound(path);
}

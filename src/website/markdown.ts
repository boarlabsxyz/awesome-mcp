/**
 * Markdown versions of the public pages, for agents that ask for them with
 * `Accept: text/markdown` (and /llms-full.txt). They are made from the same
 * HTML the browser gets, so there is no second copy to drift from it.
 *
 * The converter is written for our own pages, not for arbitrary HTML: it
 * renders only `<main>`, drops what is not reading matter (scripts, forms,
 * dialogs, video, anything `hidden`, `aria-hidden="true"` or marked
 * `data-md="skip"`, such as the animated tours) and keeps headings, lists,
 * tables, links and emphasis. landing/middleware.js has its own copy of
 * `prefersMarkdown`; markdown.test.ts runs both against the same cases.
 */

const SITE = 'https://awesome-mcp.xyz';

type El = { tag: string; attrs: Record<string, string>; children: Node[] };
type Node = El | string;

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const RAW_TEXT = new Set(['script', 'style', 'textarea', 'title']);
const SKIP = new Set([
  'script', 'style', 'svg', 'template', 'noscript', 'button', 'form', 'input', 'select', 'textarea',
  'dialog', 'video', 'audio', 'iframe', 'canvas', 'nav', 'head',
]);
const BLOCK = new Set([
  'p', 'div', 'section', 'article', 'header', 'footer', 'main', 'aside', 'figure', 'figcaption',
  'address', 'fieldset', 'caption',
]);

const NAMED: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rarr: '→', larr: '←', mdash: '—',
  ndash: '–', hellip: '…', middot: '·', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', times: '×',
  copy: '©', check: '✓',
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

function parseAttrs(src: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) attrs[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  return attrs;
}

/** A forgiving tree builder: unknown end tags are ignored, unclosed ones end with their parent. */
export function parseHtml(html: string): El {
  const root: El = { tag: '#root', attrs: {}, children: [] };
  const stack: El[] = [root];
  const re = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<![^>]*>|<\/([a-zA-Z][\w-]*)\s*>|<([a-zA-Z][\w-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>|[^<]+|</g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const top = stack[stack.length - 1];
    if (m[1]) {
      const tag = m[1].toLowerCase();
      const at = stack.map((e) => e.tag).lastIndexOf(tag);
      if (at > 0) stack.length = at;
    } else if (m[2]) {
      const tag = m[2].toLowerCase();
      const el: El = { tag, attrs: parseAttrs(m[3]), children: [] };
      top.children.push(el);
      if (RAW_TEXT.has(tag)) {
        const end = html.toLowerCase().indexOf(`</${tag}`, re.lastIndex);
        const stop = end === -1 ? html.length : end;
        el.children.push(html.slice(re.lastIndex, stop));
        re.lastIndex = end === -1 ? html.length : html.indexOf('>', end) + 1;
      } else if (!VOID.has(tag) && !m[4]) {
        stack.push(el);
      }
    } else if (m[0][0] !== '<' || m[0] === '<') {
      top.children.push(decodeEntities(m[0]));
    }
  }
  return root;
}

function find(el: El, tag: string): El | undefined {
  for (const c of el.children) {
    if (typeof c === 'string') continue;
    if (c.tag === tag) return c;
    const hit = find(c, tag);
    if (hit) return hit;
  }
  return undefined;
}

function skipped(el: El): boolean {
  return SKIP.has(el.tag) || 'hidden' in el.attrs || el.attrs['aria-hidden'] === 'true' || el.attrs['data-md'] === 'skip';
}

function absolute(href: string, base: string): string {
  try {
    return new URL(href, base).toString();
  } catch {
    return href;
  }
}

/** Text of an element as one line, for headings and table cells. */
function inline(nodes: Node[], base: string): string {
  return render(nodes, base).replace(/\s*\n\s*/g, ' ').replace(/ {2,}/g, ' ').trim();
}

function block(s: string): string {
  const t = s.trim();
  return t ? `\n\n${t}\n\n` : '';
}

function indent(s: string, by: string): string {
  return s.split('\n').map((l, i) => (i === 0 || !l ? l : by + l)).join('\n');
}

function list(el: El, base: string): string {
  const ordered = el.tag === 'ol';
  let n = Number(el.attrs.start) || 1;
  const items: string[] = [];
  for (const c of el.children) {
    if (typeof c === 'string' || c.tag !== 'li' || skipped(c)) continue;
    const marker = ordered ? `${n++}.` : '-';
    const body = render(c.children, base).trim().replace(/\n{3,}/g, '\n\n');
    if (body) items.push(`${marker} ${indent(body, ' '.repeat(marker.length + 1))}`);
  }
  return items.length ? `\n\n${items.join('\n')}\n\n` : '';
}

function table(el: El, base: string): string {
  const rows: string[][] = [];
  let caption = '';
  const walk = (e: El) => {
    for (const c of e.children) {
      if (typeof c === 'string' || skipped(c)) continue;
      if (c.tag === 'caption') caption = inline(c.children, base);
      else if (c.tag === 'tr') {
        rows.push(
          c.children
            .filter((d): d is El => typeof d !== 'string' && (d.tag === 'td' || d.tag === 'th') && !skipped(d))
            .map((d) => inline(d.children, base).replace(/\|/g, '\\|') || ' '),
        );
      } else walk(c);
    }
  };
  walk(el);
  if (!rows.length) return '';
  const width = Math.max(...rows.map((r) => r.length));
  const line = (r: string[]) => `| ${[...r, ...Array(width - r.length).fill(' ')].join(' | ')} |`;
  const out = [line(rows[0]), `|${' --- |'.repeat(width)}`, ...rows.slice(1).map(line)];
  return block(`${caption ? `${caption}\n\n` : ''}${out.join('\n')}`);
}

function render(nodes: Node[], base: string): string {
  let out = '';
  for (const node of nodes) {
    if (typeof node === 'string') {
      // A literal "<name>" in the text would read as an HTML tag in markdown.
      out += node.replace(/\s+/g, ' ').replace(/</g, '\\<');
      continue;
    }
    const el = node;
    if (skipped(el)) continue;
    const kids = () => render(el.children, base);
    switch (el.tag) {
      case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': {
        const text = inline(el.children, base);
        if (text) out += `\n\n${'#'.repeat(Number(el.tag[1]))} ${text}\n\n`;
        break;
      }
      case 'br': out += '\n'; break;
      case 'hr': out += '\n\n---\n\n'; break;
      case 'strong': case 'b': { const t = kids().trim(); if (t) out += ` **${t}** `; break; }
      case 'em': case 'i': { const t = kids().trim(); if (t) out += ` *${t}* `; break; }
      case 'code': { const t = textOf(el).replace(/\s+/g, ' ').trim(); if (t) out += `\`${t}\``; break; }
      case 'pre': out += block(`\`\`\`\n${textOf(el).replace(/\n+$/, '')}\n\`\`\``); break;
      case 'a': {
        const text = inline(el.children, base);
        const href = el.attrs.href ?? '';
        if (!text) break;
        // Links that sit side by side in the markup (a button row) need a gap.
        if (/[)\w]$/.test(out)) out += ' ';
        if (!href || href.startsWith('#') || href.startsWith('javascript:')) out += text;
        else out += `[${text}](${absolute(href, base)})`;
        break;
      }
      case 'img': if (el.attrs.alt) out += `![${el.attrs.alt}](${absolute(el.attrs.src ?? '', base)})`; break;
      case 'ul': case 'ol': out += list(el, base); break;
      case 'table': out += table(el, base); break;
      case 'blockquote': out += block(kids().trim().split('\n').map((l) => `> ${l}`).join('\n')); break;
      case 'details': {
        const summary = el.children.find((c): c is El => typeof c !== 'string' && c.tag === 'summary');
        const rest = el.children.filter((c) => c !== summary);
        out += block(`${summary ? `**${inline(summary.children, base)}**\n\n` : ''}${render(rest, base).trim()}`);
        break;
      }
      case 'dt': out += block(`**${inline(el.children, base)}**`); break;
      case 'dd': case 'li': out += block(kids()); break;
      default:
        out += BLOCK.has(el.tag) || el.tag === 'dl' ? block(kids()) : kids();
    }
  }
  return out;
}

function textOf(el: El): string {
  return el.children.map((c) => (typeof c === 'string' ? c : textOf(c))).join('');
}

function tidy(md: string): string {
  // Code blocks keep their spacing; everything else is cleaned up.
  return md
    .split(/(```[\s\S]*?```)/)
    .map((part) => (part.startsWith('```') ? part : tidyProse(part)))
    .join('')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function tidyProse(md: string): string {
  return md
    .split('\n')
    .map((l) => l.replace(/[ \t]+$/g, '').replace(/([\w*)\]’”"]) +([.,;:!?)])/g, '$1$2'))
    .join('\n')
    .replace(/([^\s|]) {2,}/g, '$1 ')
    .replace(/\n{3,}/g, '\n\n')
    // A lone leading space is collapsed inline whitespace; list continuations indent by 2+.
    .replace(/\n\n (?=\S)/g, '\n\n');
}

/** Markdown of a page's `<main>`; links are made absolute against `base`. */
export function htmlToMarkdown(html: string, base = `${SITE}/`): string {
  const root = parseHtml(html);
  const main = find(root, 'main') ?? find(root, 'body') ?? root;
  return tidy(render(main.children, base));
}

export function canonicalOf(html: string): string | undefined {
  return html.match(/<link rel="canonical" href="([^"]+)"/)?.[1];
}

/** A whole public page as markdown, with where it came from. */
export function pageMarkdown(html: string): string {
  const url = canonicalOf(html) ?? `${SITE}/`;
  const title = decodeEntities(html.match(/<title>([\s\S]*?)<\/title>/)?.[1]?.trim() ?? '');
  let body = htmlToMarkdown(html, url);
  // Some pages keep their <h1> in the header, outside <main>.
  if (!/^# /m.test(body) && title) body = `# ${title.replace(/ [·—] Awesome MCP$/, '')}\n\n${body}`;
  return `${body}\n\n---\n\n${title ? `${title}. ` : ''}Source: ${url} · Index for agents: ${SITE}/llms.txt\n`;
}

export function notFoundMarkdown(path: string): string {
  return [
    '# Page not found',
    '',
    `There is no page at \`${path}\` on Awesome MCP.`,
    '',
    `- Every page, with a summary: ${SITE}/llms.txt`,
    `- Developer docs (connecting, MCP endpoints, the REST API): ${SITE}/docs`,
    `- Every connector: ${SITE}/integrations`,
    `- Sitemap: ${SITE}/sitemap.xml`,
    '',
  ].join('\n');
}

/**
 * Whether a request asks for markdown over HTML. Only an explicit
 * `text/markdown` counts: browsers send `text/html,…,*\/*`, which must keep
 * getting the page. A tie between the two goes to markdown, since the client
 * named it on purpose.
 */
export function prefersMarkdown(accept: string | undefined): boolean {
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

# Awesome MCP — Common Line

## Concept and rationale

Common Line treats a software connection as a piece of shared workshop equipment: understandable, adaptable and fitted with an independent off switch. Warm paper, ink, editorial serif headings and thin rules preserve that character. The product name remains **Awesome MCP**.

The accent is now **Forest `#244C3E`**. Its low saturation and depth make the page quiet while the brown ink and warm paper retain warmth. Green also connects naturally to the switchboard's enabled state. The hero is paper with ink type, rather than a solid accent field. Sage is a supporting surface, not a second competing accent. There is no saffron or yellow in the identity.

Every public page uses this design at its production path: `public/index.html` (landing, hosted on awesome-mcp.xyz), `integrations.html`, `login.html`, `verify.html`, `updates.html`, `privacy.html` and `terms.html`, plus the signed-in dashboard (`dashboard.html`) and the inline Account Not Found page in `webServer.ts`. Shared assets stay in `public/v2/` (`public.css`, `public.js`, `logo.svg`, `video-poster.svg`). The admin pages (`admin.html`) still use the older dark design.

The app's `/` redirects to `/dashboard`, so pages served by the app link to the landing as `https://awesome-mcp.xyz/...`. The landing links to its own pages relatively (awesome-mcp.xyz proxies `/integrations`, `/updates`, `/privacy` and `/terms` from the app, `landing/vercel.json`) and to sign-in, its assets and `/api/contact` as `https://app.awesome-mcp.xyz/...`. The favicon files (`favicon.ico`, `favicon.svg`, `apple-touch-icon.png`) and the 1200×630 share card (`og-image.png`) sit in `public/` and are copied to the landing by `landing/deploy.sh`; the card keeps the identity's paper, Forest and serif headline.

## Palette and roles

| Colour | Hex | Role |
| --- | --- | --- |
| Paper | `#F8F6F0` | Main canvas, header and hero; reversed type on Forest |
| Chalk | `#FFFEFA` | Illustrative transcripts, plan strip, practice and video sections; primary button text |
| Brown ink | `#302723` | Display headings and primary reading text on light surfaces; button hover background |
| Pencil | `#665C55` | Supporting copy, captions, metadata and disabled demo state |
| Forest | `#244C3E` | Logo, links, buttons, selected controls, focus rings and routes; setup section background |
| Sage paper | `#E4EBDD` | Selected tabs, enabled switch backgrounds, comparison column, open-source and closing bands, demo header and video frame |
| Rule | `#A99A8D` | Decorative dividers only; never text or the sole boundary identifying an interactive control |

### Text contrast

WCAG relative-luminance ratios, rounded to two decimal places. Every pair used for text exceeds WCAG 2.2 AA's 4.5:1 normal-text threshold, including captions and small labels.

| Foreground / background | Ratio | Use |
| --- | --- | --- |
| Brown ink / Paper | 13.49:1 | Main text and hero display |
| Brown ink / Chalk | 14.45:1 | Transcript and FAQ/practice text |
| Brown ink / Sage paper | 11.96:1 | Comparison, open-source and closing text |
| Pencil / Paper | 6.02:1 | Supporting copy and footer |
| Pencil / Chalk | 6.45:1 | Transcript labels, plan caveats and video caption |
| Pencil / Sage paper | 5.34:1 | Supporting text where used on Sage |
| Forest / Paper | 8.92:1 | Brand, links, eyebrow labels and focus rings |
| Forest / Chalk | 9.55:1 | Illustration labels, off-switch text and links |
| Forest / Sage paper | 7.91:1 | Selected controls, comparison labels and links |
| Chalk / Forest | 9.55:1 | Primary button text and poster play symbol |
| Paper / Forest | 8.92:1 | Setup section and text selection |
| Chalk / Brown ink | 14.45:1 | Primary button hover text |

Forest identifies interactive boundaries on light surfaces; Pencil identifies off-state switch boundaries. Both exceed 3:1 non-text contrast against their surfaces. Focus uses a 3 px Forest outline with a 5 px offset, reversed to Paper on Forest. Pale rules are decorative separators. Switch state is conveyed by text, contact position and `aria-pressed`, as well as colour.

## Logo

`logo.svg` preserves the arched mark, three independent terminals and outlined Georgia Bold wordmark. Both mark and lettering are Forest on a transparent background. Use on Paper, Chalk or Sage. Reverse the entire lockup to Paper on Forest.

- Use the full **Awesome MCP** product name.
- Clear space: at least one terminal diameter around the mark, and half the mark's width around the full lockup.
- Minimum size: 24 px high for a mark, 180 px wide for the full lockup.
- The page uses the same inline mark with live Georgia Bold lettering.
- Keep the arch, crossbar, three stems and three terminals together. Do not stretch, rotate, add shadows or place it in an app tile.
- The favicon uses Forest on Paper.

## Connector icons

Connector icons are self-hosted in `public/v2/connectors/` and referenced from each catalog seed's `iconUrl` (`src/mcpCatalogStore.ts`) as a relative `/v2/connectors/<slug>.<ext>` path. Never hot-link a third-party URL: those drift and break (Redmine's favicon URL had already gone 404).

- Third-party logos keep their official colours, since brand guidelines (Google's and Slack's among them) forbid recolouring. Use SVG when the brand publishes one, otherwise a 96 × 96 PNG trimmed to the mark on a transparent background.
- Our own MCPs (Storage, Sandbox, Admin) use Forest line icons on a 48 × 48 grid: 4-unit strokes, square ends and solid terminal dots, echoing the logo mark.
- The dashboard shows every icon at 24 px on a 40 px Chalk tile with a 1 px Rule border and square corners (`.instance-icon`, `.mcp-type-icon`), so full-bleed brand tiles (HubSpot, Browserbase) and bare marks read as one set.

## Typography and layout

Georgia Regular is the display face; Georgia Bold is reserved for the wordmark. Public Sans is the reading and control face, loaded with `display=swap` and Arial/system fallbacks. There is no display-font download.

| Level | Desktop | Mobile | Leading |
| --- | --- | --- | --- |
| Hero | Fluid, up to 80 px | Fluid, 44–60 px | 1.04–1.06 |
| Section heading | Fluid, 40–60 px | 40 px | 1.12 |
| Feature title | 18 px | 18 px | 1.4 |
| Body | 16–17 px | 16 px | 1.65 |
| Supporting text | 14–15 px | 14–15 px | 1.65 |
| Secondary metadata | 12–13 px | 12–13 px | 1.45–1.7 |

Use generous spacing, short readable measures and ruled surfaces. Uppercase is limited to short labels. All text sizes use rem units. The quiet hero pairs its copy with a control surface: four Slack channel switches, two independent HubSpot portals, and separate Disconnect buttons for Claude and ChatGPT. Labels wrap in ordinary HTML. The signed-in dashboard uses the same palette and type with denser rows, plain ruled panels and compact actions.

The landing follows the control-and-security deck's order: hero, trust strip, Your data (`#security`), control with roadmap and honest caveats, plan strip, comparison, integrations, setup, video, open source, FAQ, Ask a question (`#ask`) and closing CTA. The desktop comparison is a semantic table. At small widths, each row becomes a vertical comparison with repeated column labels, retaining every cell rather than requiring horizontal scrolling. Navigation becomes a disclosure below 1250 px; the hero stacks below 900 px. Below 620 px, multi-column content becomes a single column.

The switchboard stays a labelled, interactive illustration with separate **Tool accounts** and **Connected assistants** lists. Its header is Sage. The closing band and video frame are Sage too. No large yellow surface remains anywhere.

## Poster and video

`video-poster.svg` uses Paper, Sage, Forest, Chalk and Brown ink. The supplied section-10 heading sits in the upper portion of its 960 × 540 canvas; all visible lettering ends at y=282. The lower 160 px contain no lettering or essential detail, reserving ample room for native controls. Routing terminals remain purely illustrative.

The page retains `video#product-video`, native `controls`, `muted`, `playsinline`, `preload="metadata"`, `poster="/v2/video-poster.svg"` and the source `/media/awesome-mcp.mp4`. The visible section heading and caption are from the deck. A separate availability message appears if the reserved video source cannot load. No replacement video or new video claims were created.

## Copy and interaction

The landing validates value with visitors, led by “Keep the private stuff private.” Never promise that nothing is kept: say that the content the assistant reads passes through without being stored, because the Privacy Policy lists a tool log and opt-in event subscriptions. `public/index.html` is the content reference, with the owner's current direction taking precedence. The hero explains MCP and the free public beta. The data section describes pass-through content, permission controls and what never happens; retention details and optional-event exceptions live in the Privacy Policy at `/privacy`. Privacy and Terms copy is reproduced verbatim from the original articles.

The roadmap describes a team admin view coming soon to the self-hosted version, with SSO and a SOC 2 report still unavailable. Keep the plan caveats and avoid hosted administration or encryption claims. The validation form uses native tool checkboxes styled as toggle chips, an optional message, email, optional name and a honeypot. It composes “Would connect first: …” plus the visitor's message and posts JSON to `/api/contact` using the original validation and response wording. No control-preference question is included in this version.

Every public page shares a calm Sage public-beta bar, the Boar Labs / Elastic License 2.0 footer with legal links, and a cookie notice hidden until JavaScript runs. Dismissal uses local storage key `cookie-notice-ok`, with graceful behavior when storage is unavailable. Shared assets are `/v2/public.css` and `/v2/public.js`.

The shared public navigation closes with Escape and returns focus. Native FAQ disclosures work without JavaScript, and navigation remains readable. Demo controls update local illustration state only, announce changes through polite live regions and have independent reset buttons per illustration. Transitions last 150 ms and are disabled for reduced motion. The authentication, catalog, updates and dashboard pages retain their original application scripts, with only generated label associations and the dashboard help-panel ARIA selector adjusted. Both Google sign-in marker blocks are preserved verbatim.

## Links

| Label | Destination |
| --- | --- |
| Create account | `/login?mode=register` |
| Sign in | `/login` |
| Integrations / Browse integrations | `/integrations` |
| Updates / Changelog | `/updates` |
| GitHub | `https://github.com/boarlabsxyz/awesome-mcp` |
| README | `https://github.com/boarlabsxyz/awesome-mcp#readme` |
| Why Awesome MCP | `/#why` |
| How it works | `/#how-it-works` |
| Security | `/#security` |
| Ask a question | `/#ask` |

## Verification

The value-validation update passed 93 structural and behavior checks: form payload composition, email and empty-message validation, success and failure responses, form reset, pending state, cookie persistence and blocked-storage fallback, shared footer links, unique IDs and initial hidden notices. Both legal article strings match their originals byte for byte. Inline JavaScript parses on every public page. Semantic accessibility scans found no WCAG A/AA violations on landing, integrations, login, updates, verify, privacy and terms; color contrast was excluded from the DOM scanner and uses the palette ratios above.

Rendered browser verification could not run because Chromium could not start in this sandbox. Responsive CSS targets 360 px and disables transitions and smooth scrolling for reduced motion, but rendered layout and contrast still need browser verification. Live OAuth providers and contact delivery were not exercised; form checks use mocked responses.

The pages now live at their production paths, so `/privacy` and `/terms` serve the Common Line legal pages directly.

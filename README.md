# Awesome MCP

**Your company's tools, inside Claude and ChatGPT.**

Awesome MCP connects the apps your team already works in (Gmail, Google Docs,
Slack, HubSpot, ClickUp and more) to AI assistants through the
[Model Context Protocol](https://modelcontextprotocol.io). You connect an account
once, paste one URL into your assistant, and from then on you can simply ask:

> *"What's on my calendar tomorrow? Move the supplier review to Thursday."*
> *"Find the Acme deal in HubSpot and draft a follow-up for me to review."*
> *"Read the Q3 forecast sheet and post a summary to #finance."*

The assistant works with the live account, not with an export, and only with
the accounts you chose to connect.

You can use the hosted version at **[awesome-mcp.xyz](https://awesome-mcp.xyz)**,
or run the whole thing yourself. The code is source-available under the Elastic License 2.0.

---

## What you can connect

| Service | A taste of what the assistant can do |
|---|---|
| **Gmail** | Search, read, draft and send mail; labels, filters, attachments |
| **Google Calendar** | Find free time across calendars; create, move and cancel events |
| **Google Drive** | Search, upload, copy, move, share, check who can see a file |
| **Google Docs** | Read and write documents, including formatting, tables, tabs, footnotes, comments and suggestions |
| **Google Sheets** | Read and write ranges, append rows, find a row and update a cell by column name |
| **Google Slides** | Create decks, read slides, batch edits |
| **Slack** (as you) | Search messages and files, catch up on unread, post and reply, canvases and lists, limited to the channels you approve |
| **Slack bot** | Read and post as a bot in the channels it's invited to; canvases, lists, scheduled messages |
| **ClickUp** | Tasks, lists, comments, tags, custom fields, time tracking, docs |
| **Redmine** | Issues, projects, time entries, versions, wiki |
| **HubSpot** | Companies, contacts, deals, pipelines, tickets, notes and logged activity |
| **PeopleForce** | People, leave requests and balances, org structure, recruiting |
| **Outline** | Search, read and write your wiki; collections, comments, revisions |
| **GitHub** | Repositories, files, issues, pull requests and reviews |
| **Supabase** | Projects, tables, SQL, migrations, logs, edge functions |
| **Pinecone** | Indexes, search, rerank, upsert |
| **Browserbase** | A cloud browser for sites and vendor portals that have no API |

That's around 530 tools in total. The full, generated list lives in
[`docs/MCP_TOOLS.md`](docs/MCP_TOOLS.md).

**A few things we care about:**

- **One connection, every assistant.** The same URL works in Claude.ai, Claude
  Desktop, Claude Code, ChatGPT and any other MCP client, plus a
  [REST API](docs/REST_ENDPOINTS.md) for scripts and automations.
- **More than one account.** Connect your own Gmail and the team inbox side by side,
  or two HubSpot portals. Each connection has its own URL and its own off switch.
- **You stay in control.** Limit Slack to the channels you approve. Sign one assistant
  out without touching the others. Assistants get access tokens that expire after an
  hour, never your permanent key.
- **Honest answers.** Some APIs say "OK" to a change they quietly ignored. Where that
  can happen, our tools check again and tell the assistant whether the change was
  confirmed. When a result is cut short, they say so instead of answering "nothing found".

---

## Using the hosted version

1. Sign up at [awesome-mcp.xyz](https://awesome-mcp.xyz) with Google or an email and password.
2. In the dashboard, pick a service and approve access to the account you want to use.
   (A few tools, like the Slack bot, Outline, Redmine and PeopleForce, ask for an API
   token from that tool's settings instead.)
3. Copy the connection's URL into Claude, ChatGPT or another MCP client, and ask away.

The connectors are also listed in the
[official MCP Registry](https://registry.modelcontextprotocol.io/v0/servers?search=xyz.awesome-mcp)
(`xyz.awesome-mcp/*`) and on Glama, where you can browse the tools and check the
quality score:

[![Awesome MCP on Glama](https://glama.ai/mcp/servers/boarlabsxyz/awesome-mcp/badges/score.svg)](https://glama.ai/mcp/servers/boarlabsxyz/awesome-mcp)

---

## Running it yourself

### What you'll need

- **Node.js 20.** That's what the Docker image uses. Node 26 doesn't work yet: an old
  dependency still uses an API that Node 26 removed, and the server stops at startup.
- **Optional:** PostgreSQL and Redis. Without both, everything is stored in JSON files
  under `./data`, which is perfect for trying things out.
- **Optional:** a Google OAuth client, if you want Google sign-in or the Google
  connectors (see below).

### Quick start on your laptop

```bash
npm ci
NODE_OPTIONS=--max-old-space-size=4096 npm run build   # tsc needs a bigger heap
cp -R public dist/public                               # the web pages, next to the build

TRANSPORT=httpStream \
BASE_URL=http://localhost:8080 \
IMAGE_PUBLIC_BASE_URL=http://localhost:8080 \
node dist/google-docs/server.js
```

Open <http://localhost:8080> and create an account. With no mail service configured,
the confirmation link is printed in the server log, so you can click it from there.

A couple of handy variations:

- **Just the website and dashboard** (say, for design work): add `MCP_MODE=web`. No
  connectors run, and `IMAGE_PUBLIC_BASE_URL` isn't needed.
- **Port 3001 already taken?** The Google Docs server listens there internally; move
  it with `INTERNAL_MCP_PORT=3101`.
- **Live-editing pages:** link instead of copying (`ln -s ../public dist/public`) and
  your HTML and CSS changes show up on refresh.

### With Docker

```bash
docker build -t awesome-mcp .
docker run --rm -p 8080:8080 -e IMAGE_PUBLIC_BASE_URL=http://localhost:8080 awesome-mcp
```

The container runs as the unprivileged `node` user and keeps its data in `/app/data`.
If you mount a volume there, make sure `node` owns it.

### How the pieces fit

A single Express app is the front door: it serves the website and dashboard, the
OAuth endpoints, the REST API, and proxies each connection's `/mcp/<id>` URL to the
right MCP server, one [FastMCP](https://github.com/punkpeye/fastmcp) server per
service, under `src/<service>/server.ts`.

- **All-in-one** (the default): the website plus the Google, ClickUp and Slack servers
  in one process. Great for a laptop.
- **Split services** (how production runs): one website service (`MCP_MODE=web`) and
  one service per connector (`MCP_MODE=mcp MCP_SLUG=hubspot`, and so on), all from
  the same image. [`DEPLOY_RAILWAY.md`](DEPLOY_RAILWAY.md) walks through it.

### Settings you'll most likely touch

| Variable | What it's for |
|---|---|
| `TRANSPORT` | `httpStream` for the web platform. Unset, it runs a single-user stdio server for Claude Desktop. |
| `BASE_URL` | The public address people reach, used in links and OAuth redirects. |
| `IMAGE_PUBLIC_BASE_URL` | Where uploaded images are served from. Required when connectors run. |
| `DATABASE_URL` + `REDIS_URL` | Postgres and Redis. Set both, or neither for file storage. |
| `GOOGLE_CLIENT_ID` + `GOOGLE_CLIENT_SECRET` | The OAuth client for Google sign-in and the Google connectors. Or `GOOGLE_CREDENTIALS` as `{"web": {"client_id": "…", "client_secret": "…"}}`; a flat object without `web` is refused. Add `<BASE_URL>/auth/callback` and `<BASE_URL>/connect/<service>/callback` as redirect URIs. |
| `COOKIE_SECRET` | Signs session cookies. Set a long random value anywhere real. |
| `RESEND_API_KEY` + `MAIL_FROM` | Sends sign-up confirmation mail. Required in production. |
| `CONTACT_EMAIL` | Where the site's "Ask a question" form sends questions (the asker is the Reply-To). Questions aren't stored. Without it, production answers 503 and development prints the question to the log. |
| `CONTACT_FORM_ORIGINS` | Sites allowed to post that form from another domain (CORS), comma-separated. Unset, it allows `https://awesome-mcp.xyz`, this project's own landing; empty allows none. |
| `ADMIN_EMAILS` | Comma-separated emails that see the admin pages and usage analytics. |
| `SENSITIVE_SCAN_LLM_URL` + `SENSITIVE_SCAN_LLM_MODEL` | Optional. Your own LLM (any OpenAI-compatible chat endpoint, such as Ollama) that checks tool results for API keys and tokens before the assistant sees them. Turn the scan on in Admin → Settings; see [`docs/SELF_HOSTING.md`](docs/SELF_HOSTING.md). |
| `TOKEN_ENCRYPTION_KEYS` + `TOKEN_ENCRYPTION_SEAL` | Encrypts stored credentials at rest (AES-256-GCM). Turn them on in stages, as [`docs/SELF_HOSTING.md`](docs/SELF_HOSTING.md) explains, and keep a backup of the keys. |

Each connector has its own client id/secret or token settings; the deploy guide lists them. The common variables are in [`.env.example`](.env.example), each with a line on what it does; connector-specific ones are in each connector's `CLAUDE.md` under `src/`.

Running it for your company: [`docs/SELF_HOSTING.md`](docs/SELF_HOSTING.md) walks through admins, encryption, who may sign up, which connectors to offer, and usage analytics, in order.

---

## Working on the code

```bash
npm test            # unit and integration tests
npm run lint
npm run typecheck
```

Good places to start reading:

- [`CONTRIBUTING.md`](CONTRIBUTING.md): branches, commits, releases
- [`docs/MCP_TOOLS.md`](docs/MCP_TOOLS.md): every MCP tool, generated
- [`docs/REST_ENDPOINTS.md`](docs/REST_ENDPOINTS.md): every REST endpoint, generated
- [`CLAUDE.md`](CLAUDE.md) and the `CLAUDE.md` next to each service: the rules each
  part of the code lives by, and why

Bug reports and pull requests are very welcome.

---

## Thanks

Awesome MCP grew out of [Alain Bonus](https://github.com/a-bonus)'s Google Docs MCP
server, and many people have improved it since. Thank you all.

## License

[Elastic License 2.0](LICENSE). Use it, change it, run it for your company on your own
servers. The one thing you can't do is offer it to others as a hosted or managed service.
The code that came from Alain Bonus's original project keeps its MIT notice, see [NOTICE](NOTICE).

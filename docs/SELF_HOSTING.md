# Running your own copy

This guide is for a company that runs Awesome MCP on its own servers for its own
people: one organisation, its admins, and the connectors it chooses to offer. For
how to build and start the server, see the README. For a Railway setup, see
[`DEPLOY_RAILWAY.md`](../DEPLOY_RAILWAY.md). Every variable mentioned here is
also listed, with a one-line explanation, in [`.env.example`](../.env.example).

The steps below go in order. Do the first two before anyone signs in.

## 1. Choose your admins

Set `ADMIN_EMAILS` to a comma-separated list of email addresses (case does not
matter):

```bash
ADMIN_EMAILS=it@yourcompany.com,ops@yourcompany.com
```

An admin is anyone signed in with one of these addresses. There is no other
admin role, and nothing in the database grants it. Admins get:

- the **Admin** link in the dashboard header, which opens `/admin` with the
  Users, Usage and Settings tabs;
- three connectors nobody else sees: Admin (usage analytics as tools), Storage
  and Sandbox.

Changing the list takes a restart. Because the address alone makes someone an
admin, an address is matched only after it has been verified: by the
confirmation link for email sign-up, or by Google or Auth0 for single sign-on.

## 2. Turn on encryption for stored credentials

Connected accounts' tokens, client secrets and API keys are kept in your database
(or in the JSON files under `DATA_DIR`). Set two variables to encrypt them with
AES-256-GCM:

```bash
# A key is "<id>:<32 random bytes, base64>". The id is 1 to 32 letters, digits, - or _.
node -e "console.log('k1:' + require('crypto').randomBytes(32).toString('base64'))"
```

```bash
TOKEN_ENCRYPTION_KEYS=k1:<the base64 from above>
TOKEN_ENCRYPTION_SEAL=true
```

**Back the key up somewhere other than the database.** Without it nothing stored
can be read, and every user has to connect every account again.

**On a fresh install,** set both variables at once before the first boot.

**On an install that already holds data, or one that runs as several services,**
turn it on in three stages. Finish each stage on every service before the next:

1. Deploy this version with neither variable set.
2. Set `TOKEN_ENCRYPTION_KEYS` only. The services can now read encrypted values,
   but write nothing encrypted yet.
3. Set `TOKEN_ENCRYPTION_SEAL=true`. With Postgres and Redis, each boot then
   encrypts what is still plain and logs
   `[secrets-backfill] total: N updated, 0 changed meanwhile, 0 failed`.

**Without Postgres and Redis (file storage),** no boot pass runs and nothing is
logged. The files under `DATA_DIR` stay JSON, and only their credential fields
are encrypted: `apiKey` and `tokens` in `users.json`, `googleTokens` and
`providerTokens` in `mcp-connections.json`, and each connector's client secret in
`mcp-catalog.json`. Those fields are encrypted the next time their file is
written, such as on a sign-in, a new connection or a token refresh, and stay
plain text until then. Other fields, such as email addresses and names, are
never encrypted in these files.

The stages matter because old and new versions run side by side during a deploy,
and an old one that met an encrypted value would damage it.

**Rotating the key** follows the same pattern:

1. Add the new key second (`k1:...,k2:...`) and restart.
2. Move it first (`k2:...,k1:...`) and restart. Each boot re-encrypts to `k2`.
3. Restart every service once more.
4. Drop `k1` only after a boot logs
   `[secrets-backfill] total: 0 updated, 0 changed meanwhile, 0 failed`.

With file storage there is no such log line. A file is re-encrypted to `k2` the
next time it is written. Drop `k1` only once no `users.json`,
`mcp-connections.json` or `mcp-catalog.json`, in any service's data directory,
contains `enc1:k1:`. A connector-only service (`MCP_MODE=mcp`) never rewrites its
`mcp-catalog.json`, so check that file there too.

The full rules, and what exactly is encrypted, are in [`CLAUDE.md`](../CLAUDE.md)
under "Secrets at rest".

## 3. Decide who may sign up

There are two sign-up modes:

| Mode | Who can create an account |
|---|---|
| `open` (default) | Anyone with a verified email address |
| `domains` | Only addresses at the domains you list, such as `yourcompany.com` |

An admin sets the mode in **Admin → Settings → Sign-up**. With Postgres, changes
reach every service within 30 seconds. Without it, see "several services" in
step 5.

What the `domains` mode does and does not do:

- **Accounts that already exist keep signing in,** whatever their domain.
  Switching to `domains` stops new accounts; it does not lock anyone out.
- **The domain is checked again when the confirmation link is clicked.** A link
  sent before the switch stops working for an address outside the list.
- **Admins from `ADMIN_EMAILS` are let through only where their address is
  proven,** which means Google or Auth0 sign-in. The email-and-password form
  checks the domain before anything else, admins included.
- **So set up Google or Auth0 sign-in before restricting sign-up,** if any admin
  address is outside the listed domains. Without either, such an admin can't
  create an account. An admin who already has one keeps signing in, so you can
  also create the admin accounts first and switch to `domains` afterwards.

## 4. Choose which connectors to offer

What the server offers comes from its environment:

- **Most connectors are always listed.** The OAuth ones need their client id and
  secret before anyone can connect them; a few, like the Slack bot, Outline,
  Redmine and PeopleForce, take an API token each user pastes instead. Set up the
  ones you use, and turn the rest off as below.
- **Supabase, Browserbase, Pinecone and PeopleForce v4 are not listed at all**
  unless `SUPABASE_ENABLED`, `BROWSERBASE_ENABLED`, `PINECONE_ENABLED` or
  `PEOPLEFORCE_V4_ENABLED` is exactly `true`. The Settings tab shows them greyed
  out, and an admin cannot turn them on from there.

On top of that, an admin can turn any listed connector off in
**Admin → Settings → MCP servers**. A connector that is off:

- disappears from the integrations page and from the list of services to
  connect; existing connections stay in the dashboard, marked "Turned off by admin";
- cannot be connected;
- refuses every request with 403 `mcp_disabled`, on the MCP URL and on the REST
  API, from the next request on (within 30 seconds on other services).

  The off switch is not a security boundary. If a service cannot read its
  settings (its cached copy has expired and the database read fails), it treats
  every connector as on rather than take them all down, and logs
  `[mcp-availability] cannot read the mcps setting`. Requests are still
  authenticated as usual. To be sure a connector is gone, also leave its
  credentials unset, or set its `<NAME>_ENABLED` off where it has one.

People's connections are kept. Turning the connector back on makes them work
again without reconnecting.

## 5. Optional: starting values from a file

Instead of clicking through the Settings tab, you can give a new install its
starting values in a JSON file. Copy
[`instance.config.example.json`](../instance.config.example.json) to
`instance.config.json` in the working directory, or point `INSTANCE_CONFIG` at
another path:

```json
{
  "signup": { "mode": "domains", "domains": ["yourcompany.com"] },
  "mcps": { "disabled": ["browserbase"] }
}
```

`mcps.disabled` takes catalog slugs, the names in each connector's URL (for
example `google-slides` or `hubspot`). Both keys are optional.

How the file and the Settings tab interact:

- **A value an admin saves in the Settings tab always wins.** For each setting the
  order is: the admin's saved value, then this file, then the default (`open`
  sign-up, every connector on). The file only gives starting values. Once an admin
  saves a setting, the file no longer affects it, and editing the file changes
  nothing for that setting.
- **Restarts never overwrite an admin's change,** because nothing from the file is
  copied into the database.
- **A mistake in the file stops the boot,** with a message naming the problem: bad
  JSON, an unknown key, an invalid domain, or the `domains` mode with an empty
  list. So does an `INSTANCE_CONFIG` that points at a missing file. A typo cannot
  quietly leave sign-up open.
- **In Docker,** the image does not contain the file. Mount it and set the path:
  `-v $PWD/instance.config.json:/app/config/instance.config.json:ro -e INSTANCE_CONFIG=/app/config/instance.config.json`.
- **When you run several services, they need a shared Postgres database and
  Redis** for the Settings tab to reach all of them. A service with only one of
  `DATABASE_URL` and `REDIS_URL` set uses file storage. Without both, each
  service keeps its own
  settings file under its `DATA_DIR`: a change saved on one service never reaches
  the others, and from then on the services disagree. The same starting file on
  every service does not fix this, because the first saved change overrides it
  on that service only.

## 6. Usage analytics

The platform records which tools were called, by whom, how long each took and
whether it failed, for **Admin → Usage** and the Admin connector. MCP has no
field for the user's prompt, so none is recorded as such. For each call it keeps
every argument's name and the call's size, and the value only of allowlisted
arguments such as `query` or `title`, cut to 200 characters. The assistant writes
those values, and it can copy a short request into `query` in full, so treat them
as possibly containing what users typed. Only recognised credential formats are
redacted from them (bearer tokens, JWTs, and GitHub, Slack, Supabase, Pinecone and
`sk-`/`pk_` keys); any other secret, such as a password in `query`, is stored as
written. Details are in
[`src/usage/CLAUDE.md`](../src/usage/CLAUDE.md). Analytics need Postgres; without
it the Usage tab answers 503. Events are kept for 30 days (`USAGE_RETENTION_DAYS`,
`0` keeps them forever). Set `USAGE_TRACKING=off` to record nothing.

## 7. Optional: scan tool results for secrets

Documents, emails and messages sometimes contain API keys, tokens or passwords.
With the scan on, every tool result is checked before the assistant sees it:

- **Nothing found:** the result goes through unchanged.
- **Something found:** the user's client shows a dialog naming the tool and what
  kind of secrets it found (for example "2 api keys, 1 password"), never the
  values. The user picks one of three: send **nothing**, send the content **with
  the secrets masked** (`[REDACTED API_KEY #1]`), or send the **full** content.
  The assistant cannot answer the dialog for them. Closing the dialog, or not
  answering in time, counts as "nothing". "In time" means within 10 minutes, or
  within the client's own limit for a tool call if that is shorter (often a
  minute).
- **Clients that cannot show such a dialog** (MCP elicitation) always get the
  masked version, with a note saying why.

Checking has two parts. Pattern matching for well-known key formats always runs.
Your own LLM then reads the result for anything else that looks like a credential.
Run a model you host, for example with [Ollama](https://ollama.com):

```bash
ollama pull qwen2.5:7b
# then, for every connector service:
SENSITIVE_SCAN_LLM_URL=http://ollama:11434/v1/chat/completions
SENSITIVE_SCAN_LLM_MODEL=qwen2.5:7b
```

Then tick **Scan tool results** in **Admin → Settings**. The same card lists
tools that are never scanned. It is off by default, because the model's time is
added to every tool call: a long document is read in chunks of 6,000 characters,
three at a time. If the model is down, slow or not configured, pattern matching
alone decides, and the assistant is told that only pattern matching ran.

Results that the REST API (`/api/v1/*`, used with `curl`) returns are **not**
scanned, and neither are images.

## Checklist

- [ ] `ADMIN_EMAILS` set before the first sign-in
- [ ] `TOKEN_ENCRYPTION_KEYS` and `TOKEN_ENCRYPTION_SEAL=true` set, and the key backed up outside the database
- [ ] `COOKIE_SECRET` set to a long random value
- [ ] `RESEND_API_KEY` and `MAIL_FROM` set, so sign-up confirmation mail is sent
- [ ] Sign-up mode chosen in Admin → Settings, or in `instance.config.json`
- [ ] Connectors you don't offer turned off in Admin → Settings
- [ ] A boot log shows `[secrets-backfill] total: ... 0 failed`
- [ ] Optional: the sensitive-info scan turned on in Admin → Settings, with `SENSITIVE_SCAN_LLM_URL` set on every connector service

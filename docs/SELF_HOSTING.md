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

With directory sign-in (step 7), the directory decides instead, and these modes
apply only to the other ways in.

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

## 7. Optional: sign in with your company directory (LDAP)

People can sign in with the username and password they already use at work,
checked against your LDAP directory: OpenLDAP, Active Directory, FreeIPA and the
like. Set it on **every** service, like the encryption keys, because each one
re-checks directory accounts (see "When someone leaves" below).

```bash
LDAP_URL=ldaps://ldap.yourcompany.com
# A read-only service account that can search for people.
LDAP_BIND_DN=cn=awesome-mcp,ou=services,dc=yourcompany,dc=com
LDAP_BIND_PASSWORD=...
LDAP_SEARCH_BASE=ou=people,dc=yourcompany,dc=com
# Optional: only members of this group may sign in.
LDAP_REQUIRED_GROUP=cn=awesome-mcp-users,ou=groups,dc=yourcompany,dc=com
```

The sign-in page then shows "Sign in with your company account" next to the
other methods. What happens when someone uses it:

1. The service account searches `LDAP_SEARCH_BASE` with `LDAP_SEARCH_FILTER`
   (default `(|(uid={{username}})(mail={{username}}))`, so people can type their
   username or their email). It must find exactly one entry.
2. The server checks the password by binding as that entry, so the password
   never has to be stored or compared here.
3. With `LDAP_REQUIRED_GROUP`, the entry must be a direct member of that group:
   `member` or `uniqueMember` by DN, or `memberUid` by the entry's own `uid`,
   even when the person typed their email.
4. The entry's `mail` attribute (`LDAP_EMAIL_ATTRIBUTE`) picks the account. The
   first sign-in links an existing account with that email (in any letter
   case), or creates one. After that, the account follows the entry's permanent
   id (`entryUUID`, `objectGUID`, `nsUniqueId` or `ipaUniqueID`), so renaming or
   moving someone in the directory keeps their account. **The service account
   must be able to read one of these ids.** Without one, sign-in is refused,
   because a DN can be given to someone else later and they would inherit the
   account.

**The directory decides who may sign in.** The sign-up mode from step 3 doesn't
apply to directory sign-ins. Admins are still the addresses in `ADMIN_EMAILS`,
matched against the directory's email.

**Use an email attribute people can't change themselves.** An address that
matches `ADMIN_EMAILS` makes its owner an admin, and an address that matches an
existing account signs into it. In Active Directory, `mail` is admin-only by
default. In OpenLDAP, check your ACLs: a common default lets people edit their
own entry. If yours does, restrict it.

**When someone leaves.** While a directory account is in use, the server looks
it up again every `LDAP_RECHECK_HOURS` (default 24). It finds the entry by its
permanent id, so a renamed person stays active, and it still applies the rest of
`LDAP_SEARCH_FILTER`, such as leaving out disabled accounts. If the entry is
gone, no longer matches the filter, or has left the required group, the account
is suspended:

- the dashboard signs them out;
- their API key and connector URLs answer 403 `account_suspended`;
- so do their OAuth tokens and REST bearers.

Their data and connections are kept. Signing in again through the directory
lifts the suspension, if the directory allows it by then. If the directory
can't be reached, people keep access and the check is retried a minute later,
so an outage never locks everyone out. A person who isn't using the server
isn't re-checked until they next do.

**Only the directory (`LDAP_ONLY=true`).** This removes email-and-password and
Google sign-in: their buttons disappear, and the routes answer 403. Accounts
that had a password sign in through the directory instead, and are linked by
email. Keep at least one admin address in the directory: with `LDAP_ONLY` there
is no other way in if the directory is down.

**Active Directory.** Search by `sAMAccountName`, and leave out disabled
accounts so the re-check catches them too. For group membership that includes
nested groups, use the filter instead of `LDAP_REQUIRED_GROUP`:

```bash
LDAP_SEARCH_FILTER=(&(sAMAccountName={{username}})(!(userAccountControl:1.2.840.113556.1.4.803:=2))(memberOf:1.2.840.113556.1.4.1941:=cn=MCP Users,ou=Groups,dc=yourcompany,dc=com))
```

**Connection security.** Use `ldaps://`, or `ldap://` with
`LDAP_START_TLS=true`. Plain `ldap://` stops the boot, because every password
would cross the network unencrypted. The exception is
`LDAP_ALLOW_INSECURE=true`, meant only for a test directory on localhost. A
directory signed by your own CA needs `LDAP_TLS_CA_FILE` pointing at the CA's
PEM file.

What it does not cover:

- **MCP clients' OAuth sign-in.** `/oauth/authorize`, which Claude's OAuth
  connector flow uses, still goes to Auth0 where Auth0 is configured. Without
  Auth0, people add their connector URL, which carries their key.
- **Nested groups through `LDAP_REQUIRED_GROUP`:** use the filter, as above.
- **Usernames:** a wrong password and an unknown username get the same answer,
  but the response time can differ.

## Checklist

- [ ] `ADMIN_EMAILS` set before the first sign-in
- [ ] `TOKEN_ENCRYPTION_KEYS` and `TOKEN_ENCRYPTION_SEAL=true` set, and the key backed up outside the database
- [ ] `COOKIE_SECRET` set to a long random value
- [ ] `RESEND_API_KEY` and `MAIL_FROM` set, so sign-up confirmation mail is sent
- [ ] Sign-up mode chosen in Admin → Settings, or in `instance.config.json`
- [ ] Connectors you don't offer turned off in Admin → Settings
- [ ] A boot log shows `[secrets-backfill] total: ... 0 failed`
- [ ] With LDAP: the variables set on every service, a test sign-in through the directory, and the email attribute read-only for users

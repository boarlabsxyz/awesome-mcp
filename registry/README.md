# MCP Registry listings

One `server.json` per hosted connector, published to the official MCP Registry
(registry.modelcontextprotocol.io) as `xyz.awesome-mcp/<file name>` by the
manual workflow `.github/workflows/mcp-registry.yml`. Directories such as
PulseMCP and Glama read the registry, so these listings feed them too.

- **The URL is a template.** Each remote is
  `https://<connector host>/mcp/{connection_id}`: a connection is per user, so
  the user supplies the ID from their dashboard URL. The host must match the
  connector's `mcpUrl` in the live catalog (`/api/v1/catalogs`).
- **A new connector needs a file here** when it is offered publicly; a hidden
  one (`<NAME>_ENABLED` off) must not be listed.
- **`websiteUrl` is the connector's own page**, `https://awesome-mcp.xyz/integrations/<slug>`, never an anchor on `/integrations`: directories and agents follow it to learn what the connector does (`integrationPages.test.ts`).
- **Descriptions are at most 100 characters** and claim only what the
  connector does. Check with `mcp-publisher validate registry/<name>.json`.
- **Every publish needs a new version** per name; the workflow takes it as
  input and writes it into each file before publishing.

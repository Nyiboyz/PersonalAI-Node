# Plugins — add many tools & connectors

PersonalAI Node is built to grow: builtin tools, **Custom Tools** (web UI),
**MCP Connectors** (web UI), and now **drop-in plugins** (files). All of
them land in one registry with one approval system (**auto / ask / never**,
per-tool enable/disable in the Tools page). Add as many as you like.

## Three ways to add a tool/connector

| Way | Where | Best for |
|---|---|---|
| Custom Tools | Web UI → Custom Tools | One-off webhook or sandboxed-JS tool, no files |
| MCP Connectors | Web UI → Connectors → add + Discover | Any MCP server (GitHub, filesystem, Gmail, databases…) — its tools import automatically |
| **Plugins** | `plugins/<folder>/plugin.json` + restart | Bundling many tools/connectors, sharing, versioning in git |

## Plugin format

```
plugins/
  plugin.schema.json        manifest schema
  my-plugin/
    plugin.json             manifest (below)
```

```json
{
  "id": "my-plugin",
  "name": "My Plugin",
  "version": "1.0.0",
  "description": "What it does",
  "tools": [
    {
      "id": "lookup", "name": "Lookup order",
      "description": "Look up an order by ID in our system",
      "kind": "webhook", "policy": "ask",
      "params": { "orderId": "string" },
      "url": "https://api.example.com/orders/lookup",
      "method": "POST",
      "headers": { "Authorization": "Bearer {{secret:orders_api_key}}" }
    },
    {
      "id": "summarise", "name": "Summarise text",
      "description": "Word/character stats",
      "kind": "js", "policy": "auto",
      "params": { "text": "string" }, "allowlist": [],
      "code": "return { words: String(args.text||'').split(/\\s+/).length };"
    },
    {
      "id": "search-docs", "name": "Search docs (MCP)",
      "description": "Search via an MCP server",
      "kind": "mcp", "policy": "ask", "mcpTool": "search",
      "params": { "query": "string" },
      "connector": { "transport": "http", "url": "https://mcp.example.com/mcp",
                     "headers": { "Authorization": "Bearer {{secret:mcp_token}}" } }
    }
  ],
  "connectors": [
    { "name": "GitHub (MCP)", "transport": "http",
      "url": "https://api.githubcopilot.com/mcp/",
      "note": "Add Authorization header with {{secret:github_token}}." }
  ]
}
```

Tool kinds:

- **webhook** — POST/GET your API, n8n, Zapier, Home Assistant… Public
  http(s) or localhost only. Response (JSON/text, 12 KB cap) returns to chat.
- **js** — sandboxed JavaScript: `args`, allowlisted `fetch` (hostnames in
  `allowlist` only), no filesystem/process/network beyond the allowlist,
  10 s timeout. `return` any JSON value.
- **mcp** — call one tool on an MCP server (http or stdio command).
- **agent-task** — run a native Node agent task (`"agentTask":
  "infra_check"`). Policy must be `ask` or `never` (never `auto`):
  native tasks can touch the LAN/run code, so the owner approves
  each chat use. Example: `plugins/infra-check` (sanitized LAN
  screenshot checks; config only from Node `.env`, see
  [INFRA-CHECK.md](INFRA-CHECK.md)).
- **connectors[]** — MCP starters shown in the Connectors page; the owner
  adds one there and clicks **Discover** to import all its tools at once.
  This is the fastest way to add a whole service (dozens of tools).

## Install / update / remove

1. Copy the plugin folder into `plugins/` (next to `docker-compose.yml`;
   it is mounted read-only into the app).
2. `docker compose restart app`
3. Check Tools page (tools listed as *Plugin name: Tool name*) or
   `GET /api/plugins` (loaded plugins + any manifest errors).

Remove = delete the folder + restart. Broken manifests are skipped with a
log warning; they never block startup.

## Safety rules (important)

- **Approval policy**: default `ask` — the user approves each chat use.
  Use `auto` only for read-only, harmless tools. Owner can override any
  plugin tool to `ask`/`never`/disabled in the Tools page; that wins.
- **Secrets**: never put real keys in `plugin.json` (it may be committed).
  Save the key in Settings → Secrets and reference `{{secret:name}}` in
  URLs/headers. Secrets are encrypted in the data volume, never returned.
- **Only install plugins you trust**: webhook/js/mcp tools can send data to
  the endpoints they declare. Review `url`, `allowlist`, and `command`
  before enabling. stdio MCP commands run inside the app container.
- Bridge/Fleet jobs: plugin tools follow the same rule as custom/MCP —
  `never` tools are refused; `ask` tools auto-approve only for your own
  queued bridge jobs (pairing secret is password-grade — protect it).

## Examples in this repo

- `plugins/example-echo` — enabled JS tools (echo, word-count). Copy me.
- `plugins/example-webhook` — disabled webhook template.
- `plugins/example-mcp` — MCP connector-starter template.
- `plugins/infra-check` — Infra Check (agent-task, enabled, ask):
  NAS/printer/UniFi/firewall/Proxmox/speedtest screenshot checks.
  No IPs/credentials in the plugin; set `INFRA_*` in Node `.env`.

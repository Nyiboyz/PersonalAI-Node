# Plugins — drop-in tools & connectors

Each subfolder with a `plugin.json` is a plugin. Its tools appear in the
**Tools** page (and to the AI in chat) as `plugin:<plugin-id>:<tool-id>`,
with the same **auto / ask / never** approval policies as every other tool.
Its MCP `connectors` appear as starters in the **Connectors** page.

Full guide: [`../docs/PLUGINS.md`](../docs/PLUGINS.md) ·
Manifest schema: [`plugin.schema.json`](plugin.schema.json)

Examples here: `example-echo` (sandboxed JS, enabled),
`example-webhook` (template, disabled), `example-mcp` (connector template),
and `infra-check` (enabled, ask-policy agent-task: sanitized
NAS/printer/UniFi/firewall/Proxmox/speedtest screenshot checks —
config only from Node `.env`, see `../docs/INFRA-CHECK.md`).

Add your own: copy a folder, edit `plugin.json`, restart the app
(`docker compose restart app`). Broken manifests are skipped with a log
warning — they never block startup. Check loaded plugins: `GET /api/plugins`.

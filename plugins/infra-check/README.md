# Infra Check plugin (sanitized)

Screenshot checks of NAS / printer / UniFi / firewall / Proxmox /
speedtest pages with headless Playwright, as the approval-gated agent
task `infra_check` and the ask-policy plugin tool
`plugin:infra-check:run`.

**No IPs, no credentials in this folder — ever.** Targets come only
from the Node `.env` (`INFRA_*_URL/USERNAME/PASSWORD`, optionally
`{{secret:name}}` refs to encrypted Settings secrets). See
[`env.example`](env.example) for the names (empty placeholders) and
[`../../docs/INFRA-CHECK.md`](../../docs/INFRA-CHECK.md) for the full
setup guide, approval/schedule options and LAN limits.

Quick start: enable the browser profile, fill `INFRA_*` in the Node
`.env`, restart the app, then run **Agent Tasks → Infra check** (or
ask in chat / Telegram and approve). Daily: Worker schedule with
`approved:true`, or `INFRA_CHECK_DAILY_TIME=08:00` in `.env` — one,
not both.

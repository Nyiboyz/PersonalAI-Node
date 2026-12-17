# Infra Check — NAS / printer / UniFi / firewall / Proxmox / speedtest

Sanitized screenshot checks of your LAN admin pages, run by the Node
with headless Playwright. Agent task `infra_check` + plugin tool
`plugin:infra-check:run` (folder `plugins/infra-check/`).

> **Security first.** This replaces the old `infra_checker.py` idea.
> That script contained plaintext passwords and was deleted — none of
> its IPs or credentials are recreated here. If that file was ever
> shared, uploaded or committed anywhere, **rotate those device
> passwords**. In this design, target URLs/usernames/passwords exist
> only in the Node `.env` (mode 600, never committed) or as encrypted
> Settings secrets referenced from `.env`. Plugin files, docs,
> templates, Worker declarations, results, history and audit logs
> contain only env var **names**, target names and configured
> yes/no booleans — never IPs, hosts, usernames or passwords.
> Job/chat args can only choose target names; any URL/credential in
> args is rejected.

## What it does

For each selected target, sequentially, in a fresh headless browser
context (self-signed LAN certificates accepted for these
env-configured pages only):

1. Open the configured URL.
2. If a login form is present and credentials are configured, log in
   (generic username/password/submit detection, including two-step
   logins like Synology DSM; selector overrides below if a page
   differs). Speedtest instead clicks its Start/GO button if present
   and waits for the result.
3. Screenshot the page (also on login failure — that is the evidence),
   save it to Node **Images**, and return a per-target status
   (`ok`, `login_failed`, `login_required`, `not_configured`,
   `unavailable`, `error`), a short visible-text snippet, and the
   screenshots (inlined base64 `screenshots[]`, first one also as
   `screenshotBase64`, for Worker/Telegram delivery).

It is **read-only**: it never clicks anything except login submit /
speedtest start, and never changes device settings. One target
failing never stops the others. Screenshots can show sensitive infra
details (hostnames, IPs, client lists) — they go only to you
(Node Images / your Worker / your Telegram), but treat them as
private.

## Prerequisites

1. **A browser on the Node.** Either the optional browser service
   (recommended, slim app stays small):
   `docker compose --profile browser up -d` and
   `BROWSER_WS_ENDPOINT=ws://browser:3000/` in `.env`, or the
   bundled-Chromium build. Without it, infra_check honestly reports
   `unavailable` (see [DISK-FULL-FIX.md](DISK-FULL-FIX.md) before
   adding the browser image to a small Docker partition).
2. **LAN reachability — the big limit.** The browser runs where the
   Node runs. The Node (app container, or the browser-profile
   container) must be able to route to each device:
   - Node on the same LAN/VLAN as the devices: normally works
     (Docker bridge NATs outbound to the LAN).
   - Node in the cloud / InstaBox / another site: it **cannot** see
     your office/home LAN. A Twingate connector exposes the Node UI
     inbound; it does not give the app container an outbound route
     into the LAN. Use a Node on that LAN, or a real site-to-site /
     routed VPN, and allow the traffic in firewall/VLAN rules.
   - `*.local` mDNS names often do not resolve inside containers —
     use a LAN IP or a DNS name your LAN DNS resolves.
   - Devices that only allow admin access from specific source IPs
     must allow the Node host's LAN IP.

## Setup (fill `.env` only)

Edit the Node `.env` next to `docker-compose.yml` (installer already
wrote empty placeholders; template: `plugins/infra-check/env.example`).
Fill only the targets you use. Format examples — replace the
`<...>` placeholders with your own values **in `.env` only**:

```ini
INFRA_NAS_URL=https://<NAS_IP_OR_HOST>:5001/
INFRA_NAS_USERNAME=<nas-user>
INFRA_NAS_PASSWORD=<nas-password>
INFRA_PRINTER_URL=http://<PRINTER_IP_OR_HOST>/
INFRA_PRINTER_USERNAME=
INFRA_PRINTER_PASSWORD=
INFRA_UNIFI_URL=https://<UNIFI_IP_OR_HOST>:8443/
INFRA_UNIFI_USERNAME=<unifi-user>
INFRA_UNIFI_PASSWORD=<unifi-password>
INFRA_FIREWALL_URL=https://<FIREWALL_IP_OR_HOST>/
INFRA_FIREWALL_USERNAME=<firewall-user>
INFRA_FIREWALL_PASSWORD=<firewall-password>
INFRA_PROXMOX_URL=https://<PROXMOX_IP_OR_HOST>:8006/
INFRA_PROXMOX_USERNAME=<proxmox-user>
INFRA_PROXMOX_PASSWORD=<proxmox-password>
INFRA_SPEEDTEST_URL=https://<SPEEDTEST_SITE>/
```

Typical ports: Synology DSM 5001 (https) / 5000, QNAP 8080/443,
UniFi controller 8443 (UDM/Cloud Gateway: 443), Proxmox VE 8006,
pfSense/OPNsense/FortiGate 443, printers 80/443. Use the exact URL
you open in your own browser, including any path.

Tips:

- **Least privilege:** where the device supports it, create a
  dedicated view-only/monitoring account for Infra Check instead of
  your main admin account.
- **Keep passwords out of `.env` entirely (optional):** save each
  password in Node **Settings → Secrets** (encrypted in the data
  volume), then reference it from `.env`, e.g.
  `INFRA_NAS_PASSWORD={{secret:infra_nas_password}}`.
  URLs/usernames can use the same `{{secret:name}}` refs, or
  `{{env:OTHER_NAME}}`.
- Never put real values in `plugin.json`, `env.example`, git,
  screenshots or chat. `.env` stays mode 600 and uncommitted.

Then restart the app so it re-reads `.env`:

```bash
docker compose up -d app
# plus, if you use the browser profile:
docker compose --profile browser up -d
```

## Verify + run

1. Node UI → **Agent Tasks**: the Infra Check panel shows each target
   as configured / not configured (no addresses shown) and whether
   the browser is ready.
2. Run **Infra check** with `{"targets":"nas"}` first (one target),
   approve, and check the screenshot. Then `{"targets":"all"}`.
   Targets: `nas, printer, unifi, firewall, proxmox, speedtest`
   (aliases like `synology`, `pve`, `pfsense` also work). No targets
   = all configured targets.
3. From chat/Telegram via the Worker, dispatch agent task
   `infra_check` with `args: {targets: "all"}` (or a list). The
   heartbeat declaration advertises it in `agentTasks` (approval
   required, daily schedule supported) plus `infraCheck.targets`
   (configured booleans only), so the Worker can route it to a Node
   that is actually on that LAN.

## Approval policy

| Path | Approval |
|---|---|
| Chat plugin tool `plugin:infra-check:run` | Policy `ask` — you approve each use. Do not set it to `auto` (the manifest validator forbids `auto` for agent-task tools; owner can still set `never`/disabled in Tools). |
| Worker/Telegram `agent_task` job | Approval-gated: payload `approved:true` after owner approval, or the Worker approval round-trip. Otherwise `APPROVAL_REQUIRED`, nothing runs, no device is contacted. |
| Node UI run | Approval confirmation in the UI. |
| Daily schedule | Creating the schedule / setting the env time is the standing approval (below). |

## Daily schedule (pick ONE)

**A. Worker schedule (recommended with Fleet/Telegram):** create a
daily scheduled Agent Task in the Worker for this Node:
`taskType: "infra_check"`, `args: {targets: "all"}`,
`approved: true` (set by the Worker when you create the schedule),
at your chosen time. Results/screenshots return to the Worker for
Telegram delivery.

**B. Node-local:** set in `.env` and restart:

```ini
INFRA_CHECK_DAILY_TIME=08:00
INFRA_CHECK_DAILY_TARGETS=all
```

Time is Asia/Yangon; it runs once per day at/after that time (if the
Node was off, later the same day), records history, and sends the
summary text to Telegram if Telegram delivery is configured
(screenshots stay in Node Images — use option A for screenshot
delivery). Enabling both A and B runs the check twice.

## Tuning + troubleshooting

- `login_failed`: wrong credentials, **2FA/captcha/SSO** (headless
  login cannot complete those — use a dedicated account without 2FA
  where policy allows, or accept login-page screenshots), or the
  form needs selectors. Overrides per target in `.env`, e.g.
  `INFRA_NAS_USERNAME_SELECTOR=`, `INFRA_NAS_PASSWORD_SELECTOR=`,
  `INFRA_NAS_SUBMIT_SELECTOR=`, and `INFRA_NAS_SUCCESS_SELECTOR=`
  (element that only exists after login; strongest ok/fail signal).
  Same pattern for PRINTER/UNIFI/FIREWALL/PROXMOX;
  `INFRA_SPEEDTEST_START_SELECTOR=` for the start button.
- `login_required`: page reachable, no credentials configured.
- `error` / timeout: Node cannot route to the device (LAN/VLAN/
  firewall/source-IP allowlist), wrong port/scheme, or device down.
  Test from the Node host itself first. `INFRA_CHECK_TIMEOUT_MS`
  (default 30000) raises the per-page timeout.
- `unavailable`: no browser (enable the profile above) or no target
  configured yet.
- Speedtest screenshot is indicative (browser test from the Node,
  waits `INFRA_SPEEDTEST_WAIT_MS`, default 15000), not an
  ISP-certified measurement; `net_speed` remains the numeric test.
- Disable: clear the `INFRA_*` values in `.env` (or set the plugin
  tool to `never`/disabled in Tools) and restart.

## Limits

- No 2FA/captcha/SSO completion, no config changes, no clicking
  beyond login/speedtest-start; some vendor UIs change selectors
  between firmware versions (use selector overrides).
- Fresh browser context per target: no saved sessions/cookies.
  Credentials are never typed into a page that redirected to a
  different host than the one configured in `.env`.
- Anyone with Docker/host access can read container env (`.env`
  values) — protect the Node host like the devices themselves. With
  the browser-profile service, login typing travels app→browser over
  the internal Docker network only (no published browser port).
- Cloud/InstaBox Nodes cannot check a private LAN (see above).
- Real-device proof depends on your LAN: generic selectors cover
  common DSM/QNAP/UniFi/pfSense/OPNsense/Proxmox/printer login forms,
  but verify one target at a time on your network first.

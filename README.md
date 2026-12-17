# PersonalAI Node

PersonalAI Node is the full VM/VPS edition of PersonalAI: a private,
multi-user AI workspace that runs on your own machine with local Ollama
models and/or cloud AI provider keys.

This repository is **public on purpose** so any machine can install with one
command. It contains only the Node application and installer. Your private
Cloudflare Worker, database, provider keys, pairing secret, chats and files
are **not** in this repo and must never be committed here.

## One-command install

On Ubuntu/Debian or RHEL-family Linux (Proxmox VM, InstaBox, Oracle Cloud,
VPS, home server):

```bash
curl -fsSL https://raw.githubusercontent.com/Nyiboyz/PersonalAI-Node/main/install.sh | bash
```
Update

```bash
curl -fsSL https://raw.githubusercontent.com/Nyiboyz/PersonalAI-Node/main/install.sh | bash -s -- --update
```

The wizard asks for:

- node kind: `proxmox`, `instabox`, `oracle`, `vps`, `laptop`, or `other`
- node name and unique node ID, for example `proxmox-1`
- private Worker URL and pairing secret (hidden input; blank Worker URL =
  standalone mode without Fleet)
- web UI access: localhost, trusted LAN, Twingate, or Tailscale
- optional Telegram delivery
- **Download model now? [y/N] — default No (fast path):** press Enter to
  skip model download; web opens first, then import/pull later in
  **Models** page (📦 Import tar/zip/GGUF/URL or Pull). Choose `y` only if
  you want models from the efficiency table / custom Ollama / GGUF URL
  downloaded during install — even then they pull in the **background**
  (`tail -f model-pull.log`) and never block web/health.

**Slim by default — for every install, even 60GB+ machines (v3.4):**
total disk size is not what matters; Docker writes to its data-root
(`/var/lib/docker` / containerd), often a small root partition while the
big space is on `/data` or `/home`. Bundling Chromium into the app image
filled that partition (`no space left on device`) even on 60GB+ storage.
So the main app is always slim (`node:22-bookworm-slim` + small
`playwright-core` client), and browser/screenshot tools run in a
**separate optional service** that can never block the app:

```bash
docker compose --profile browser up -d
# .env: BROWSER_WS_ENDPOINT=ws://browser:3000/
```

The wizard offers that service only when the **Docker partition**
specifically has room; preflight prints `df -h`/`df -i`, the Docker root
dir and its free space, and guides moving Docker's data-root to
`/data/docker` when it is under 15GB free. Full explanation + recovery:
[docs/DISK-FULL-FIX.md](docs/DISK-FULL-FIX.md). Bundled-Chromium build is
opt-in only (`PAI_BUNDLED_BROWSER=1`).

Then the installer checks CPU/RAM/disk (and stops with a clear message
plus recovery commands if free disk cannot hold Docker + Ollama + your
chosen models), offers swap on small machines,
installs Docker Engine + Compose and basic tools if missing, clones this
repo to `~/personalai-node`, writes `.env` with mode `600`, starts the stack, waits for health (web opens first; selected models
pull in background only if you chose Download now), and checks Fleet heartbeat
logs when Fleet is configured.

Preview without changing the machine:

```bash
./install.sh --dry-run
```

## Features

- Streaming chat (local Ollama + cloud) with dashboard/model status,
  stop button, elapsed + tok/s, stuck-model protection; personas,
  memory, knowledge/library, images, scheduled tasks,
  reminders, prompts, tools, custom tools, connectors, sandbox, model
  manager, users/admin, usage, audit and settings
- Local Ollama models and/or cloud providers; first setup works with no
  model installed
- Unified tools with `auto` / `ask` / `never` approval policies
- Custom webhook and sandboxed JavaScript tools
- MCP connectors + drop-in **plugins** (`plugins/*/plugin.json`, see [docs/PLUGINS.md](docs/PLUGINS.md)) — add many tools/connectors
- Playwright browser/screenshot tools and coding sandbox
- Knowledge search with Myanmar keyword search and optional embeddings
- Multi-user owner/admin/member roles and per-user data isolation
- Backup/restore and audit log
- Optional Worker wake bridge and Node Fleet identity/declaration

## Model guide

One model normally loads at a time. Start small; add models later in the
web UI.

| Model | Download | RAM guide | Best use |
| --- | ---: | ---: | --- |
| `qwen3:1.7b` | 1.4 GB | 4 GB | tiny chat, very low RAM |
| `qwen3:4b` | 2.5 GB | 6 GB | recommended main chat for 8 GB |
| `qwen3:8b` | 5.2 GB | 10 GB | better chat/reasoning, 16 GB |
| `qwen3:14b` | 9.3 GB | 16 GB | strong chat, 24 GB+ |
| `qwen2.5-coder:3b` | 1.9 GB | 5 GB | coding, low RAM |
| `qwen2.5-coder:7b` | 4.7 GB | 9 GB | recommended coding, 8–16 GB |
| `qwen2.5-coder:14b` | 9.0 GB | 16 GB | strong coding, 24 GB+ |
| `deepseek-r1:7b` | 4.7 GB | 9 GB | reasoning distill |
| `deepseek-r1:14b` | 9.0 GB | 16 GB | strong reasoning, 24 GB+ |
| `llama3.1:8b` | 4.9 GB | 10 GB | general English chat |
| `gemma3:4b` | 3.3 GB | 7 GB | light chat + vision |
| `gemma3:12b` | 8.1 GB | 14 GB | stronger chat + vision |
| `mistral:7b` | 4.1 GB | 9 GB | fast general chat |
| `phi4-mini` | 2.5 GB | 6 GB | small smart chat/tools |
| `qwen2.5vl:3b` | 3.2 GB | 7 GB | recommended light OCR/vision |
| `qwen2.5vl:7b` | 6.0 GB | 11 GB | better OCR/vision |
| `minicpm-v` | 5.5 GB | 10 GB | vision/OCR alternative |
| `llava:7b` | 4.7 GB | 9 GB | classic vision |
| `nomic-embed-text` | 0.3 GB | 2 GB | embeddings for knowledge search |

Suggested sets:

- **4 cores / 8 GB:** `qwen3:4b`, `qwen2.5-coder:3b`,
  `qwen2.5vl:3b`, `nomic-embed-text`
- **16 GB:** `qwen3:8b`, `qwen2.5-coder:7b`, `qwen2.5vl:7b`,
  `nomic-embed-text`
- **24 GB Oracle ARM:** `qwen3:14b` plus coder/vision/embeddings as disk
  allows; CPU inference will still be slower than GPU.

## Connect to the private Worker Fleet

The Cloudflare Worker edition stays in its **private** repo. This Node
connects outbound to it; no inbound port, public IP, Twingate or Tailscale is
required for Fleet jobs.

In the wizard, enter:

```ini
WORKER_URL=https://your-private-worker.example.workers.dev
NODE_PAIRING_SECRET=<same secret configured in the private Worker>
NODE_ID=proxmox-1
NODE_NAME=Proxmox VM
NODE_KIND=proxmox
```

The Node polls the Worker, declares installed models/capabilities, claims
jobs routed to it or matching unrouted jobs, executes them, and posts results
back. Register the exact `NODE_ID` in the Worker Fleet UI.

Since v3.6 the heartbeat declaration also lists this node's **tools**
(builtin/custom/MCP/plugin, as `{id, name, description, kind, policy,
enabled, danger}`) and **connectors** (`{id, name, kind, status,
toolCount}`) — public shape only, never URLs, commands, headers or
secrets — so the Worker can offer per-chat tool selection. A chat job
may then carry `allowedTools` + `toolPolicies` (`auto`/`ask`/`never`
per tool): only allowed, enabled, non-`never` tools run, and an `ask`
tool waits for your approval in the Worker UI (polled every 3s, up to
10 minutes; denied/expired skips just that tool). Jobs without
`allowedTools` keep the legacy behavior. The Worker can also send a
`tool_test` job to run one declared tool directly. See FLEET-SETUP.md.

Multiple nodes are supported: give every machine a unique `NODE_ID`, for
example `proxmox-1`, `instabox-1`, `oracle-1`, `vps-1`. The Worker can route
by model/capability, wake supported sleeping nodes, and fall back to another
node. See [docs/FLEET-SETUP.md](docs/FLEET-SETUP.md).

> `NODE_PAIRING_SECRET` is password/RCE-grade because Fleet jobs can run
> tools. Never commit, screenshot, paste or share it. If it leaks, rotate it
> in the Worker and on every node.

## Agent Tasks (v3.8.0, infra_check v3.10.0)

The Worker/Telegram can dispatch diagnostics and approved code to this
machine as bridge jobs of type `agent_task`
(`payload: {taskType, args, approved?, scheduleId?}`), and the same
tasks run from the Node UI **Agent Tasks** page (capabilities panel,
run buttons, history, local schedule list). Scheduled Agent Tasks are
created in the Worker and dispatched here; the Node displays its local
scheduled chat tasks alongside. The heartbeat declares capability
`agent_task` plus per-task availability/approval in `agentTasks`.

| taskType | What it does | Approval |
|---|---|---|
| `net_speed` | Ping latency + single-stream small-file download Mbps (indicative, method stated; upload not measured) | no |
| `system_info` | CPU/RAM/disk/uptime/OS (container-visible values, noted) | no |
| `printers` | CUPS `lpstat -p/-a/-d`; honest `unavailable` without CUPS, Windows is a placeholder only | no |
| `devices` | `lsusb`/`lspci`/`ip neigh`, best-effort per source | no |
| `screenshot` | URL via Playwright, or desktop via scrot/import/grim + display; honest `unavailable` headless; PNG returned base64 for Telegram | no |
| `python` | Python code in the sandbox dir, timeout/output caps, python3 detection | **yes** |
| `shell` | Shell command in the existing coding sandbox | **yes** |
| `installed_tools` | python/node/git/docker/ffmpeg/… versions inventory | no |
| `infra_check` | NAS/printer/UniFi/firewall/Proxmox/speedtest screenshot checks (headless Playwright, login if configured) | **yes** |

Python/shell never run unapproved: the payload must carry
`approved: true` (set by the Worker after owner approval / schedule
creation) or the Worker approval round-trip must approve; otherwise
the job fails `APPROVAL_REQUIRED` and nothing executes. Results are
structured `{agentTask, taskType, status: done|unavailable, ok,
summary, replyChunks, data, elapsedMs, screenshotBase64?}` so Telegram
gets a readable summary (chunked) plus the screenshot image. History
(without base64) is kept on the Node and shown in the UI.

### Infra Check plugin (v3.10.0, sanitized)

`plugins/infra-check/` adds the approval-gated `infra_check` task +
ask-policy tool `plugin:infra-check:run`: headless-Playwright
screenshot checks of NAS, printer, UniFi, firewall, Proxmox and
speedtest pages, logging in where credentials are configured.
**Target URLs/usernames/passwords come only from the Node `.env`**
(`INFRA_*_URL/USERNAME/PASSWORD`, optionally `{{secret:name}}` refs
to encrypted Settings secrets) — plugin files/docs/templates contain
only empty placeholders and env var names, job args may only pick
target names (URLs/credentials in args are rejected), and
declarations/results/history never include IPs or credentials.
Results return per-target status + `screenshots[]` (first also as
`screenshotBase64`) for Worker/Telegram. Daily schedule: Worker
schedule with `approved:true`, or Node-local
`INFRA_CHECK_DAILY_TIME=HH:MM` (Yangon) — use one. The Node/browser
must be on (or routed to) that LAN; a cloud/InstaBox Node cannot see
a private LAN. Full setup + limits: [docs/INFRA-CHECK.md](docs/INFRA-CHECK.md).

## Access the Node web UI

Default binding is `127.0.0.1:8787` on the Node machine only.

- **Localhost:** safest; open `http://127.0.0.1:8787` on the machine.
- **LAN:** installer creates a Compose override for trusted LAN access.
  Never port-forward `8787` to the internet.
- **Twingate:** recommended where Tailscale is unavailable. See
  [docs/TWINGATE-SETUP.md](docs/TWINGATE-SETUP.md).
- **Tailscale:** optional Compose profile with `TS_AUTHKEY`.

App login remains required even behind Twingate/Tailscale.

## Manual install

```bash
git clone https://github.com/Nyiboyz/PersonalAI-Node.git
cd PersonalAI-Node
cp .env.example .env
# edit .env locally; never commit it
docker compose up -d --build
```

Open `http://127.0.0.1:8787`, create the owner account, then add a cloud key
or pull a local model in Models.

## Update, backup, uninstall

From the install folder:

```bash
curl -fsSL https://raw.githubusercontent.com/Nyiboyz/PersonalAI-Node/main/install.sh | bash -s -- --update
./install.sh --update
./install.sh --uninstall          # keeps data dir (bind mounts)
./install.sh --uninstall --purge  # deletes data dir after confirmation
```

**v3.11.2 auto-recovery:** `--update` FIRST git-pulls its own repo and
re-execs the new installer if the version changed — before disk checks
or build (dirty tree / `PAI_NO_PULL=1` / non-git folder: warns in one
line and continues with the current installer, edits protected). If
the Docker partition is nearly full (<5GB free, or <15% free and
<10GB) and `/data` has >=10GB free on a different filesystem, the
installer itself moves Docker's data-root to `/data/docker` in the
same run: build-cache prune only + recheck first (never volume
prune), stop Docker, `rsync -a` merge (no `--delete`, old copy kept),
timestamped `daemon.json` backup + merged `data-root` (existing keys
preserved, JSON validated), start, verify `docker info`, rollback on
failure — then the update continues. One command total. Consent:
InstaBox kind default yes, interactive prompt default Yes (15s),
non-interactive needs `PAI_AUTO_DOCKER_MOVE=1` (`=0` never).
Preview the plan with `PAI_DOCKER_MOVE_DRYRUN=1`. Models/data bind
mounts are never touched. If your local installer is too old to
self-pull, fetch the new one directly (still one command):
`curl -fsSL https://raw.githubusercontent.com/Nyiboyz/PersonalAI-Node/main/install.sh | bash -s -- --update`

Update preserves `.env` and data. Since v3.5, app data and Ollama models
are **bind mounts** under `PAI_DATA_DIR` (installer picks the largest
writable partition, e.g. `/data/...`) — not named Docker volumes on the
small Docker partition, which filled during model pull. Back up that
folder (`app-data/`; models in `ollama-data/`) before major changes, and
use the in-app backup/export where available. Migrating old named
volumes: [docs/DISK-FULL-FIX.md](docs/DISK-FULL-FIX.md).

## Configuration

Copy `.env.example` to `.env` for manual installs. Important names:

- `APP_PORT`, `NODE_ID`, `NODE_NAME`, `NODE_KIND`
- `WORKER_URL`, `NODE_PAIRING_SECRET`, `NODE_IDLE_STOP_MINUTES`
- `TWINGATE_NETWORK`, `TWINGATE_ACCESS_TOKEN`, `TWINGATE_REFRESH_TOKEN`
- `TS_AUTHKEY`
- `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`
- `INSTABOX_API_KEY`, `INSTABOX_MACHINE_ID` (optional suspend call)
- `COMFYUI_URL`, `BROWSER_WS_ENDPOINT`
- `PAI_DATA_DIR` (app+model bind-mount dir on the big partition;
  installer auto-detects, default `./data`)
- Local chat speed (v3.8.0): `OLLAMA_THINK` (default `false`; qwen3 is
  always `think:false`), `OLLAMA_NUM_CTX` (4096), `OLLAMA_NUM_PREDICT`
  (1024), `OLLAMA_KEEP_ALIVE` (`30m`), `OLLAMA_WARMUP` (`1`),
  `OLLAMA_WARMUP_MODEL`, `OLLAMA_TIMEOUT_MS` (900000 — 15 min; the old
  300000 default killed long replies at exactly 300s even while tokens
  were flowing, and a legacy `.env` value of exactly `300000` is
  auto-upgraded at runtime and rewritten by `install.sh --update`),
  `OLLAMA_STALL_TIMEOUT_MS` (120000 — the only mid-stream error: abort
  with a clear error + Retry, partial answer kept, if the model
  produces no token for this long; every token extends the overall
  deadline, so a progressing long reply is never cut off for length),
  `CHAT_HISTORY_MAX_MESSAGES` (24). Replies stream token-by-token in
  the Node UI and bridge jobs (progress heartbeat every 10s with
  partial-reply chunks; long replies are chunked for Telegram);
  elapsed time + tok/s are shown per answer. Dashboard/Settings explain
  the live values. Bigger context/reply/model = slower on CPU.
- `PAI_BASE_IMAGE`, `PAI_INSTALL_BROWSER` (build mode; slim =
  `node:22-bookworm-slim` + `0`, required on InstaBox/small disks)

Values belong only in local `.env` or the provider dashboard. `.env` is
git-ignored.

## Recovery: "no space left on device" (build or model pull)

Seen on 20 GiB InstaBox **and on 60GB+ machines** whose Docker partition
is small — during build (Chromium) and during model pull (named volumes
on that partition, app healthy). v3.4 slim-default + v3.5 bind-mount
data dir on the big partition prevent it; to recover:

```bash
df -h; df -i                 # which partition/inodes are actually full?
docker info | grep -i "docker root"
docker builder prune -af && docker image prune -af   # cache/images (volumes kept)
cd ~/personalai-node
./install.sh                 # re-run: slim default, data preserved
```

Still full? Since v3.11.2 the installer moves Docker's data-root to
`/data/docker` itself during `--update`/install (see above) — just
re-run the one update command. Manual step-by-step + rollback:
[docs/DISK-FULL-FIX.md](docs/DISK-FULL-FIX.md).
Never run `docker volume prune` — that can delete your chats/models
(old named volumes until migrated and verified).

## Documentation

- [Fleet setup](docs/FLEET-SETUP.md)
- [InstaBox setup](docs/INSTABOX-SETUP.md)
- [Twingate setup](docs/TWINGATE-SETUP.md)
- [Plugins: add tools/connectors](docs/PLUGINS.md)
- [Disk-full fix (60GB+ too)](docs/DISK-FULL-FIX.md)
- [Modal endpoint template](docs/modal_app.py) — example, untested

## Tests

```bash
npm test
bash -n install.sh
./install.sh --dry-run --non-interactive
```

Tests use mocks and do not need Docker, a live Worker, or real secrets.

## Security

Read [SECURITY.md](SECURITY.md). In short: keep the Worker repo private,
never commit `.env` or secrets, do not expose port `8787` publicly, keep the
Node VM isolated, and treat sandbox/custom-tool execution as powerful.

## License

Copyright (c) 2026 Kyaw Nyi Nyi Maung. All rights reserved — see [LICENSE](LICENSE). This repo is public for installer access; no open-source licence is granted.

## Model Import / Export (v3.10.0, Worker-mediated v3.11.1)
Slow download? Move models between machines without re-downloading:
- **Export from the Worker web UI (v3.11.1, no Twingate needed):** press Export in the Worker → it queues a `model_export` bridge job → this Node builds `<model>.personalai-model.tar` and uploads it **to the Worker** outbound-only in 8 MB chunks (pairing-authenticated, per-chunk SHA-256, each chunk retried 3×, progress in the heartbeat/log). The Worker UI then shows the finished transfer for download. You no longer need direct/Twingate access to the Node UI just to export a model.
- **Import from the Worker (v3.11.1):** a `model_import` bridge job makes this Node download the model parts from the Worker, verify the whole-file SHA-256, then import (.tar/.zip, or .gguf + model name). Nothing is imported if verification fails.
- **Export in the Node UI:** Models page → ⬆ Export next to a model → downloads `<model>.personalai-model.tar` (manifest + blobs + per-file SHA-256 checksums).
- **Import in the Node UI:** Models page → 📦 Import → choose the .tar (or .zip same layout, or a single .gguf + model name), or paste a URL. Upload is chunked (8 MB) with progress and resume-on-retry; checksums and free disk are verified before anything is committed.
- Owner/admin only in the Node UI; Worker transfers are super-admin only on the Worker and arrive over the pairing-authenticated bridge — every import/export is audit-logged on the Node. Size limit `MODEL_IMPORT_MAX_GB` (default 100). Temp transfer files live in the data dir (`model-transfers/`) and are always deleted afterwards; export needs roughly the model's size free there.
- Docker: app shares the `ollama-data` bind mount at `/ollama-data` (`OLLAMA_MODELS_DIR=/ollama-data/models`) — keep that volume line in docker-compose.yml.

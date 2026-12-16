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

The wizard asks for:

- node kind: `proxmox`, `instabox`, `oracle`, `vps`, `laptop`, or `other`
- node name and unique node ID, for example `proxmox-1`
- private Worker URL and pairing secret (hidden input; blank Worker URL =
  standalone mode without Fleet)
- web UI access: localhost, trusted LAN, Twingate, or Tailscale
- optional Telegram delivery
- local models from an efficiency table, custom Ollama model, custom
  Hugging Face GGUF URL, or cloud-only

Then the installer checks CPU/RAM/disk, offers swap on small machines,
installs Docker Engine + Compose and basic tools if missing, clones this
repo to `~/personalai-node`, writes `.env` with mode `600`, starts the stack,
pulls selected Ollama models, waits for health, and checks Fleet heartbeat
logs when Fleet is configured.

Preview without changing the machine:

```bash
./install.sh --dry-run
```

## Features

- Chat, personas, memory, knowledge/library, images, scheduled tasks,
  reminders, prompts, tools, custom tools, connectors, sandbox, model
  manager, users/admin, usage, audit and settings
- Local Ollama models and/or cloud providers; first setup works with no
  model installed
- Unified tools with `auto` / `ask` / `never` approval policies
- Custom webhook and sandboxed JavaScript tools
- MCP connectors/plugins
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

Multiple nodes are supported: give every machine a unique `NODE_ID`, for
example `proxmox-1`, `instabox-1`, `oracle-1`, `vps-1`. The Worker can route
by model/capability, wake supported sleeping nodes, and fall back to another
node. See [docs/FLEET-SETUP.md](docs/FLEET-SETUP.md).

> `NODE_PAIRING_SECRET` is password/RCE-grade because Fleet jobs can run
> tools. Never commit, screenshot, paste or share it. If it leaks, rotate it
> in the Worker and on every node.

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
./install.sh --update
./install.sh --uninstall          # keeps data volumes
./install.sh --uninstall --purge  # deletes data volumes after confirmation
```

Update preserves `.env` and Docker volumes. Back up app data before major
changes; the installer summary prints a backup command for the installed
volume name. Also use the in-app backup/export where available.

## Configuration

Copy `.env.example` to `.env` for manual installs. Important names:

- `APP_PORT`, `NODE_ID`, `NODE_NAME`, `NODE_KIND`
- `WORKER_URL`, `NODE_PAIRING_SECRET`, `NODE_IDLE_STOP_MINUTES`
- `TWINGATE_NETWORK`, `TWINGATE_ACCESS_TOKEN`, `TWINGATE_REFRESH_TOKEN`
- `TS_AUTHKEY`
- `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`
- `INSTABOX_API_KEY`, `INSTABOX_MACHINE_ID` (optional suspend call)
- `COMFYUI_URL`, `BROWSER_WS_ENDPOINT`

Values belong only in local `.env` or the provider dashboard. `.env` is
git-ignored.

## Documentation

- [Fleet setup](docs/FLEET-SETUP.md)
- [InstaBox setup](docs/INSTABOX-SETUP.md)
- [Twingate setup](docs/TWINGATE-SETUP.md)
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

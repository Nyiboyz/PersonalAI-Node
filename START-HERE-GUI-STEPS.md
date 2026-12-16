# PersonalAI Node v3.3 — Full VM Edition · Start Here

More than a chatbot: chat + personas/memory/knowledge/images/tasks/reminders/
prompts, a tools framework with approvals, **custom tools** (webhook + sandboxed
JS), **MCP connectors/plugins**, Playwright browser + screenshots, coding
sandbox, local Ollama **or** cloud AI, multi-user, usage + audit.
6 themes, glass UI, responsive, iOS no-zoom.

## Security defaults (do not weaken)
- App binds **127.0.0.1 only** on the host; Ollama has **no published port**.
- Remote access only via **Tailscale/Twingate** — never port-forward 8787.
- Cloud keys + named secrets are AES-256-GCM encrypted, never shown again.
- Dangerous tools (browser, sandbox run, file write, image gen, custom, MCP)
  default to **ask** — approval button in chat before they run.

## 1. Start it (one command, everything after is browser GUI)
Docker Desktop / Portainer: import this folder as a Compose stack and Start.
Or on the VM, in this folder:

    docker compose up -d --build

First build downloads the Playwright/Chromium image (large, one time).
Slim build without browser: `docker compose build --build-arg INSTALL_BROWSER=0 --build-arg BASE_IMAGE=node:22-bookworm-slim`
(browser tools then need `BROWSER_WS_ENDPOINT`).

Optional profiles:
- Tailscale: put `TS_AUTHKEY` in `.env`, then `docker compose --profile tailscale up -d`
  → open `http://personalai-node:8787` from phone/laptop on your tailnet.
- ComfyUI images: `docker compose --profile comfyui up -d`, set
  `COMFYUI_URL=http://comfyui:8188` in `.env` (GPU recommended).

## 2. First setup — NO model needed
Open `http://127.0.0.1:8787` → create owner account, workspace, AI nickname.
Starter personas + prompts are created for you. Chat will say "No model yet"
until step 3 — that's expected.

## 3. Install AI later (your choice, mix both)
- **Local**: Models → Pull `qwen3:8b` (16 GB RAM) / `qwen3:4b` (8 GB) /
  `qwen3:32b` (32 GB/GPU). Tool calling needs a tool-capable model (Qwen3,
  Llama 3.1+). Progress shows on the page.
- **Cloud**: Models → Add provider (OpenAI-compatible base URL + key + model).
- Routing: manual per chat, or Auto = local-first / cloud-first.

## 4. Verification checklist
1. Overview badge: **● Model ready**; send a chat (local and cloud).
2. Ask "what is 6*7?" → calculator tool runs automatically.
3. Ask "screenshot https://example.com" → approval card → Approve →
   screenshot in Images + chat.
4. Sandbox: create `hello.txt`, run `cat hello.txt`, download ZIP.
5. Knowledge: upload a Myanmar/English doc → Test search finds it.
6. Custom Tools: create JS tool `return {doubled: args.n*2}` → Test → 42.
   Create a webhook tool → Test.
7. Connectors: add an MCP server → Discover tools → they appear in Tools.
8. Tasks: create daily brief → Run now → result chat (+Telegram if set).
9. Images: generate (ComfyUI local or cloud provider).
10. Users: add a member → they see only their own data; Usage/Audit update.
11. Settings: change AI nickname + theme; download backup.
12. Phone via Tailscale: UI responsive, typing does not zoom.

## 5. Custom tools & connectors guide
- **Webhook tool**: name/description/params are what the AI reads. Headers can
  use `{{secret:name}}` — save secrets in Settings first, never in code/chat.
- **JS tool**: `args` in, `return` value out. No filesystem/process access;
  `fetch` only to hosts in your allowlist; 10s timeout.
- **MCP**: HTTP or stdio servers. Discover caches their tools into the
  registry with **ask** approval. Starter examples are in the Connectors page
  (filesystem/GitHub/Gmail-Calendar) — they do nothing until *you* add
  credentials; nothing is fake-connected.
- Export/import custom tools as JSON to share between your installs.

## 6. Backup / rollback / upgrade
- **Backup**: Settings → Download full backup (JSON, no secrets/keys) +
  back up Docker volumes `app-data` (db, library, images, sandbox, `.secret`)
  and `ollama-data` (models). Losing `.secret` = saved keys undecryptable.
- **Restore**: Settings → Restore (merge, duplicates skipped), then re-add
  provider keys/secrets and reconnect Telegram.
- **Upgrade from v3.0**: replace app files, `docker compose up -d --build`;
  the `app-data` volume (users/chats/providers) is kept and migrated in place.
- **Rollback**: stop stack, restore previous folder + volume backup, start.

## Honest limits
- Docker/Playwright/ComfyUI were **mock-tested** in the build environment
  (mock tests: auth/roles, tool loop, approvals, custom webhook+JS sandbox,
  MCP mock, browser mock + screenshot, sandbox traversal/run/git, Myanmar
  knowledge search, image gallery, tasks/reminders, backup/restore,
  wake bridge + fleet identity/declaration/routing — run `npm test`).
  Your first `docker compose up` + checklist above is the real proof.
- Chat is non-streaming in VM edition (Thinking indicator, then full answer).
- PDF/Office text extraction is best-effort; embeddings need an Ollama embed
  model set in Settings, otherwise keyword (incl. Myanmar) search.
- TTS/STT are endpoint hooks (Piper/Kokoro/Whisper server URL in Settings),
  not bundled engines.
- Sandbox shell runs as the app container user in its workspace with timeout
  + output caps — approval-gated, but treat it like giving the AI a terminal
  on this VM. Keep the VM isolated; don't mount host folders into it.
- Single workspace per install (roles + per-user isolation inside it);
  multi-company tenancy is a later phase.

## 7. Wake bridge (optional, v3.2+)
Run this Node on an auto-pausing machine (e.g. InstaBox free) and let the
always-on Cloudflare Worker queue jobs for it: set `WORKER_URL` +
`NODE_PAIRING_SECRET` in `.env` (same secret as the Worker), restart the
stack, and check Settings → Wake bridge (configured / polling / last job /
idle stop; secret values are never shown). After 10 idle minutes
(`NODE_IDLE_STOP_MINUTES`) polling stops so the machine can auto-pause —
there is no keepalive. Full slim-install guide: INSTABOX-SETUP.md.

## 8. Fleet identity (v3.3)
This install is one fleet node. In `.env` set `NODE_ID` (stable slug,
e.g. `proxmox-home`), `NODE_NAME`, `NODE_KIND`
(proxmox/instabox/oracle/modal/vps/other) — or leave `NODE_ID` empty
and one is generated + persisted in the app-data volume. Check
Settings → **Node identity (fleet)** for id/name/kind and the
models/capabilities declared to the Worker, then register that exact
id in the Worker Fleet UI. Always-on machines (Proxmox/Oracle/VPS)
also set `NODE_IDLE_STOP_MINUTES=0` so polling never idle-stops;
InstaBox keeps 10. Full multi-node guide (incl. Oracle ARM + Modal):
FLEET-SETUP.md.

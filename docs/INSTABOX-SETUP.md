# PersonalAI Node v3.3 on InstaBox (free machine) + Wake Bridge

Goal: the always-on Cloudflare Worker receives your message (e.g. from
Telegram), queues a job and wakes this machine; the Node claims the job,
runs it with the local model/tools, reports the result, then **stops
polling after 10 idle minutes so the machine can auto-pause**. There is
deliberately **no keepalive** — do not add ping crons or similar to defeat
auto-pause; that risks the free tier and is not needed, because the
Worker holds the queue while the machine sleeps.

```
Telegram -> Worker (always on, queues job, wakes machine)
         -> Node boots -> heartbeat -> GET /api/node/claim
         -> executes chat/browser/screenshot/code/custom job
         -> POST /api/node/result -> Worker delivers reply
         -> 10 min no jobs -> polling stops (+ optional InstaBox suspend)
         -> machine auto-pauses
```

## 1. Create the free machine

- Create an InstaBox machine on the free spec: **4 vCPU / 8 GiB RAM /
  20 GiB disk** (check the current free-tier terms/limits in your
  InstaBox account before relying on them — specs and auto-pause rules
  can change).
- Pick a Linux image with Docker available (or install Docker first).
- You do **not** need any inbound port for the bridge: the Node only
  makes outbound HTTPS calls to the Worker. Keep the app on
  `127.0.0.1:8787` as shipped; never port-forward 8787.

## 2. Slim install (20 GiB disk is the constraint) — REQUIRED

> ⚠️ Do **not** build the default Playwright/Chromium image here. Its
> build fills the 20 GiB disk and dies with
> `failed to solve: ... no space left on device` (hit live 2026-12-16).
> The installer now auto-selects slim for `instabox` (also for free
> disk <40 GB or RAM ≤8 GB); the manual equivalent is below.

**One-command (recommended)** — answer node kind `instabox`, access
`1` (localhost), model `qwen3:4b` (+ optional `nomic-embed-text`):

```bash
curl -fsSL https://raw.githubusercontent.com/Nyiboyz/PersonalAI-Node/main/install.sh | bash
# wizard prints: 🧱 Build: slim (no bundled Chromium) — auto-selected
```

**Manual equivalent:**

```bash
cd ~/personalai-node
cp .env.example .env   # then edit .env, see step 3 — keep these two lines:
#   PAI_BASE_IMAGE=node:22-bookworm-slim
#   PAI_INSTALL_BROWSER=0
docker compose up -d --build
```

(`docker-compose.yml` passes `PAI_BASE_IMAGE` / `PAI_INSTALL_BROWSER`
from `.env` as build args — no `--build-arg` flags needed.)

**Recovery if a full build already filled the disk:**

```bash
df -h                        # confirm what is full
docker system prune -af      # unused images + build cache; volumes/models KEPT
cd ~/personalai-node
PAI_BROWSER=0 ./install.sh   # slim rebuild; .env/data preserved
```

Never run `docker volume prune` — that deletes chats and models.

Trade-off, honestly: with the slim image, `browser`/`screenshot` bridge
jobs fail with "Playwright is not installed" unless you set
`BROWSER_WS_ENDPOINT` to a remote Playwright server. Route browser jobs
to a bigger node (Proxmox/Oracle) in the Worker Fleet instead — that is
what the fleet is for. Do not enable the ComfyUI profile on this
machine. On 8 GiB RAM you may also lower the app memory cap in
`docker-compose.yml` (`mem_limit: 4g` → `2g`) so Ollama + `qwen3:4b`
have room.

## 3. Environment (.env next to docker-compose.yml)

```ini
# Long random secret, 24+ chars (or leave empty = generated in volume)
NODE_SECRET=
APP_PORT=8787

# Wake bridge — set BOTH. WORKER_URL is your Worker's https URL.
# NODE_PAIRING_SECRET must match the secret configured on the Worker.
# Fleet identity (v3.3): register this exact id in the Worker Fleet UI.
NODE_ID=instabox-1
NODE_NAME=InstaBox
NODE_KIND=instabox
WORKER_URL=https://<your-worker-host>
NODE_PAIRING_SECRET=<same-secret-as-worker>
# Stop polling after this many idle minutes (default 10)
NODE_IDLE_STOP_MINUTES=10

# Slim build (required on 20 GiB — see step 2)
PAI_BASE_IMAGE=node:22-bookworm-slim
PAI_INSTALL_BROWSER=0

# Optional: after idle stop, ask InstaBox to suspend this machine
# (POST https://api.instabox.sh/v1/machines/<id>/suspend).
# Without these, the machine's own auto-pause still applies.
INSTABOX_API_KEY=
INSTABOX_MACHINE_ID=
```

Security notes:

- The pairing secret is effectively **remote-code-execution grade**:
  whoever can queue jobs for this Node can run `code`/`browser`/`custom`
  jobs as the owner. Bridge jobs run "ask"-policy tools without an
  interactive approval (you already authorized them by sending them);
  tools set to **never**/disabled in Settings → Tools are still refused.
- Use `https://` for `WORKER_URL` only. Never commit `.env`, never
  screenshot it, rotate the secret on both sides if it leaks.
- Secret values are never shown in the UI or logs — Settings → Wake
  bridge shows only env names and set/not-set.

After editing `.env`: `docker compose up -d` again to recreate the app
container with the new environment.

## 4. First setup + ONE small model only

1. Open the app (see Twingate below, or an SSH tunnel to
   `127.0.0.1:8787`) and create the owner account. Bridge jobs execute
   as the owner; before setup they return an error result.
2. Models → Pull **`qwen3:4b` only** (~2.5 GiB). It fits 8 GiB RAM and
   can call tools. Do **not** also pull 8b/14b models, vision models or
   ComfyUI checkpoints on the 20 GiB disk. (`nomic-embed-text`,
   ~0.3 GiB, is the only optional extra if you want library embeddings.)
3. Send a normal chat in the UI to prove the model answers.

## 5. Verify the bridge end to end

1. Settings → **Wake bridge**: "configured" + "polling", last poll
   recent, idle stop 10 min, env names show ✅ set.
2. Queue a job from the Worker side (e.g. send your Telegram bot a
   message that routes to the Node). Watch Settings → Wake bridge:
   last job `chat · done`, and the reply arrives via the Worker.
3. Try one of each job type you plan to use (`code` echo command,
   `custom` tool, `screenshot` if you built the browser image).
4. Leave it alone: after ~10 minutes with no jobs the log shows
   `bridge idle for 10 min ... stopping polling so the machine can
   auto-pause`, Settings shows "idle-stopped", and the machine should
   auto-pause (or suspend immediately if the InstaBox vars are set).
5. Wake it again from the Worker side and confirm a queued job is
   claimed after boot — that full sleep → wake → job → sleep cycle is
   the real test, not just step 2.

If the machine never auto-pauses, check for local activity that the
provider might count: the Compose healthcheck hits the app every 30s
(lengthen its `interval` or remove it), and scheduled Tasks/reminders
in the app run on a 60s timer. The bridge itself sends nothing after
idle stop.

## 6. Snapshot (do this once it works)

After steps 4–5 pass, take a machine **snapshot** in InstaBox. That is
your restore point before upgrades or experiments. Remember the
snapshot contains `.env` and the app-data volume (secrets, chats,
keys) — treat it as secret-bearing: don't share it, and rotate secrets
if you ever restore it somewhere less trusted. Re-snapshot after a
verified upgrade; keep the old snapshot until the new one passes
step 5 again.

## 7. Disk budget (20 GiB, estimates — check with `df -h` / `docker system df`)

| Item | Slim build | Default (browser) build |
|---|---|---|
| OS + Docker engine | 3–5 GiB | 3–5 GiB |
| Ollama image | ~2–4 GiB | ~2–4 GiB |
| `qwen3:4b` model | ~2.5 GiB | ~2.5 GiB |
| App image | ~0.2–0.4 GiB | ~1.5–2.5 GiB (Playwright/Chromium) |
| App data (db, library, screenshots, sandbox) | budget 2 GiB | budget 2 GiB |
| Free headroom to keep | ≥3 GiB | ≥3 GiB |

That fits with one small model. It stops fitting if you add a second
model, ComfyUI, or let screenshots/sandbox files grow unchecked.
Housekeeping: delete old screenshots in Images, prune unused Docker
images (`docker image prune` — never `docker volume prune`, that would
delete your data/models), and check disk in Settings/host regularly.

## 8. Twingate (optional, for the UI only)

The bridge needs no inbound access. For opening the Node UI from your
phone/laptop, use the existing Twingate profile — see
`TWINGATE-SETUP.md` (`docker compose --profile twingate up -d`, resource
`personalai-app:8787`). Note: while the machine is auto-paused the UI
is unreachable until it wakes; that's expected. Tailscale is blocked
in Myanmar, which is why Twingate is the documented path.

## Troubleshooting

- **Settings shows "not configured"** — `WORKER_URL` or
  `NODE_PAIRING_SECRET` missing in `.env`, or the container wasn't
  recreated after editing (`docker compose up -d`).
- **Last poll HTTP 401/403** — pairing secret doesn't match the Worker.
  Fix `.env`, recreate, then Settings → Wake bridge → Restart polling.
- **Job result "No AI model installed yet"** — pull `qwen3:4b`
  (step 4) or add a cloud provider in Models.
- **Screenshot/browser job error "Playwright is not installed"** —
  slim build; rebuild with the default image or set
  `BROWSER_WS_ENDPOINT`.
- **"idle-stopped" and jobs not claimed** — by design after idle.
  Wake the machine (Worker side) or press Restart polling in Settings
  while you're using the UI; a plain app restart also resumes polling.
- **Disk full / build dies `no space left on device`** — you built the
  full Playwright image. Recover: `df -h`, then
  `docker system prune -af` (keeps volumes/models), then
  `PAI_BROWSER=0 ./install.sh` for the slim build. See step 2 + budget
  above; check `docker system df` for what is using space.

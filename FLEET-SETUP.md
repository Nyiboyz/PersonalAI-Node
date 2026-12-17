# PersonalAI Fleet Setup (Node v3.6)

One always-on Cloudflare Worker, many machines ("nodes") that do the
heavy work. Each Node declares **who it is** and **what it can do**;
the Worker routes each job to a node that declared the needed
model/capability, or to the specific node you chose.

```
Telegram / Worker UI
        |
   Cloudflare Worker (always on, Fleet UI, job queue)
        |-- proxmox-home   (Proxmox VM, always on, big models, browser)
        |-- instabox-1     (InstaBox free, wakes on demand, qwen3:4b)
        |-- oracle-arm-1   (Oracle Always Free ARM, always on)
        `-- modal-gpu-1    (Modal GPU endpoint, chat only, scales to zero)
```

## 1. Node identity (.env on every VM/VPS node)

```ini
NODE_ID=proxmox-home        # stable slug: a-z 0-9 and dashes
NODE_NAME=Proxmox Home      # human label (default: the id)
NODE_KIND=proxmox           # proxmox | instabox | oracle | modal | vps | other
```

Rules that matter:

- **Set `NODE_ID` explicitly on every node** and register that exact
  id in the Worker Fleet UI (step 3). Matching is exact.
- If `NODE_ID` is empty, the Node generates one (`<kind>-<12 hex>`)
  once and persists it in the app-data dir
  (`node-identity.json`), so restarts/upgrades keep it. Read it in
  **Settings → Node identity (fleet)** and register that.
- An env `NODE_ID` always wins and is also written to the persisted
  file, so removing it from `.env` later does not silently change
  identity. To deliberately reset identity: stop the stack, delete
  `node-identity.json` from the app-data dir, start, re-register.
- **Never clone** a node's `.env` + app-data dir to a second
  machine without changing `NODE_ID`. Two nodes with one id will both
  claim each other's routed jobs.
- Identity is **not a secret** (shown in Settings, sent as the
  `x-node-id` header). `NODE_PAIRING_SECRET` is the credential —
  treat it as remote-code-execution grade, never commit/screenshot it.
  Today all nodes share one pairing secret; if it leaks, rotate it on
  the Worker and every node.

After editing `.env`: `docker compose up -d` to recreate the app
container, then check Settings → Node identity shows the new values.

## 2. What each Node declares (automatic)

Every heartbeat (and the `x-node-id` header on claim/result/release)
carries the declaration:

```json
{
  "nodeId": "proxmox-home", "name": "Proxmox Home", "kind": "proxmox",
  "models": ["qwen3:14b", "qwen2.5-coder:7b", "cloud-model-x"],
  "capabilities": ["chat", "browser", "screenshot", "code", "custom", "image", "agent_task", "model_export", "model_import"],
  "agentCapabilities": ["net_speed", "system_info", "printers", "devices",
    "screenshot", "python", "shell", "installed_tools"],
  "agentTasks": [{"type": "net_speed", "name": "Network speed",
    "approvalRequired": false, "available": true, "reason": "…"}],
  "tools": [
    {"id": "calculator", "name": "Calculator", "description": "…",
     "kind": "builtin", "policy": "auto", "enabled": true, "danger": "safe"},
    {"id": "plugin:example-echo:echo", "name": "Example Echo: Echo text",
     "description": "…", "kind": "plugin-js", "policy": "auto",
     "enabled": true, "danger": "safe"}
  ],
  "connectors": [
    {"id": "…", "name": "Files MCP", "kind": "mcp-stdio",
     "status": "ready", "toolCount": 3}
  ]
}
```

- `models` = installed Ollama models (live list, cached, refreshed
  every 60s and after pull/delete) + configured cloud provider
  models. Names only, never keys. Pull a model in Model Manager and
  it appears in the declaration within a minute.
- `capabilities` are derived from enabled tools + real availability:

  | Capability | Declared when |
  |---|---|
  | `chat` | a non-embedding local model or a cloud provider exists |
  | `browser` / `screenshot` | tool enabled **and** Playwright/Chromium actually available (slim image without it does **not** declare these) |
  | `code` | sandbox run enabled |
  | `custom` | at least one enabled custom tool is defined |
  | `image` | image tool enabled **and** ComfyUI URL or cloud provider configured |
  | `agent_task` | always (v3.8.0 Agent Tasks); per-task `available`/`approvalRequired`/`reason` in `agentTasks` |
  | `model_export` / `model_import` | always (v3.11.1 Worker-mediated model transfer; a missing model/disk problem fails that one job honestly) |

  Tools set to **never**/disabled in Settings → Tools remove the
  capability. "ask" still counts.
- `tools` (v3.6) = every tool in the unified registry (builtin,
  custom, MCP-discovered, plugin) as
  `{id, name, description, kind, policy, enabled, danger}` — exactly
  those fields. No params, webhook URLs/headers, or secret refs are
  ever declared. The Worker uses this list so you can pick tools and
  per-chat policies for a node; ids are the stable tool ids
  (e.g. `sandbox_run`, `custom:<id>`, `mcp:<connectorId>:<tool>`,
  `plugin:<pluginId>:<toolId>`).
- `connectors` (v3.6) = configured MCP connectors plus
  plugin-manifest connector starters as
  `{id, name, kind, status, toolCount}` (`kind` is `mcp-http` /
  `mcp-stdio`; `status` is `configured` before Discover, `ready`
  once tools are cached, `available` for a plugin starter you have
  not imported yet). Connector URLs/commands/headers are never
  declared.
- While a job runs, the busy heartbeat (every 10s keepalive) also
  carries `progress: {jobId, type, phase, tokens, elapsedMs, model, at,
  partial, partialChunk, partialLength, chunkIndex, chunkCount}` —
  phase is `starting` / `waiting-first-token` / `generating` /
  `tool` / `waiting-approval` / `agent_task`, tokens is the live
  generated-token count, and the partial reply is chunked so a long
  answer can be shown/sent in pieces. The result report includes
  `stats: {model, elapsedMs, firstTokenMs, tokensPerSec, evalTokens, …}`
  and `replyChunks` for chat jobs; error reports carry `code`,
  `retryable`, and `partial` + `replyChunks` when a partial exists.
  Timeout (v3.8.0): default `OLLAMA_TIMEOUT_MS=900000`; the old
  300000 killed long replies at 300s and a legacy `.env` value of
  exactly `300000` is auto-upgraded (runtime + `install.sh --update`
  rewrite). Every token extends the deadline — the only mid-stream
  error is no token for `OLLAMA_STALL_TIMEOUT_MS` (default 120s),
  aborted with a clear `MODEL_STALLED` message instead of hanging.
- Tools/connectors are computed live on every heartbeat, so adding a
  custom tool, changing a policy, or running Discover shows up in
  the Worker within one heartbeat — no restart needed.

## 3. Register each node in the Worker Fleet UI

For every node, in the Worker Fleet UI **Add node** with:

1. **Node ID** — exactly the node's `NODE_ID` (Settings → Node
   identity). A typo here means routed jobs are released back as
   `not-for-this-node` and never run.
2. **Name / kind** — same label/kind as `.env` (display + routing
   hints; the declaration heartbeat is the live truth for
   models/capabilities).
3. **Pairing secret** — the Worker's `NODE_PAIRING_SECRET`, same value
   as in the node's `.env` (plus `WORKER_URL` pointing at the Worker).
4. Save, start/restart the node stack, and verify in the Fleet UI:
   node shows online with the declared models/capabilities from
   step 2. If it shows no models, Ollama is offline or no model is
   pulled yet on that node.

Then test routing deliberately, one job each:

- **Routed**: queue a chat job for this node id → result reports
  `nodeId` + `modelUsed`.
- **Unrouted by model**: queue a chat job asking for a model only
  this node declared → this node claims it.
- **Wrong node**: queue a job for a different node id while this node
  is polling → this node must **not** execute it (see step 4).

## 4. Routing + the Node double-check

The Worker enforces routing; the Node **also** double-checks every
claimed job before executing (defense in depth):

- Job routed to another `nodeId` → not executed here.
- Job needing a capability this node did not declare → not executed.
- **Unrouted** job requesting a model this node did not declare →
  not executed (the node that declared it should take it).
- Job **routed to this node** requesting a missing model → runs here
  with the best available fallback model (explicit routing wins).
- Direct-tool jobs (screenshot URL, code command, named custom tool,
  image prompt) need no chat model, so a stray model field on them
  never causes a mismatch.

A mismatched job is politely handed back via
`POST /api/node/release {id, nodeId, reason:"not-for-this-node"}`.
The Worker should re-queue it **excluding this node** (otherwise the
same node can be offered it again; the Node backs off and does not
reset its idle clock for skipped jobs, so this cannot keep an
auto-pausing machine awake). If the Worker has no release endpoint,
the Node reports the job failed with `reason:"not-for-this-node"`
instead. Either way it is never executed on the wrong machine.
Settings → Wake bridge shows the skipped count.

Results always report `{id, status, result|error, nodeId, modelUsed}`
(`modelUsed` is `null` for direct-tool/image jobs, which use no chat
model; chat-like results also carry `modelUsed`/`nodeId` inside
`result`). Chat and direct-tool results also carry `toolsUsed`
(the tool ids actually executed; a denied/skipped tool is not in it).

### Per-job tools + Worker approvals (v3.6)

A chat job payload may restrict tools for that one job:

```json
{"message": "…", "allowedTools": ["calculator", "sandbox_run"],
 "toolPolicies": {"calculator": "auto", "sandbox_run": "ask"}}
```

- `allowedTools` present (even `[]`) = restricted job: only
  `allowedTools` ∩ enabled tools are offered to the model or
  executed — including refusing a tool call the model invents that
  was never offered. Tools set to **never** locally, or `never` in
  `toolPolicies`, are always excluded. A missing/invalid
  `toolPolicies` entry falls back to the tool's local policy;
  otherwise the payload policy decides `auto` vs `ask` for that job.
- An `ask` tool in a restricted job needs your approval in the
  Worker UI first. The Node sends
  `POST /api/node/approval {nodeId, jobId, toolId, args, toolName}`
  (same `x-node-secret` pairing header as claim/result) and polls
  `GET /api/node/approval/:id` every 3 seconds for up to 10 minutes.
  Approved → the tool runs. Denied, expired, or approval unavailable
  → that tool is skipped, the model is told not to retry it, and the
  reply still completes without it.
- No `allowedTools` in the payload = legacy job, unchanged: the full
  enabled tool set is offered and `ask` tools run without interactive
  approval (the job itself is owner-authorized).
- `tool_test` jobs (`payload: {toolId, args}`) run one declared tool
  directly — pressing Test in the Worker UI is the approval, so
  `ask` tools run — and report `{toolId, result, toolsUsed}`.
  Disabled/`never`/unknown tools fail the job with that honest error;
  no chat model is needed.

### Agent Tasks (v3.8.0, infra_check v3.10.0)

Job type `agent_task`, payload `{taskType, args, approved?,
scheduleId?, scheduled?}`. Task types: `net_speed` (ping + small-file
download, honest method), `system_info`, `printers` (CUPS lpstat;
Windows placeholder), `devices` (lsusb/lspci/ip neigh best-effort),
`screenshot` (URL via Playwright or desktop scrot/import/grim;
base64 PNG in the result for Telegram), `python` + `shell`
(**approval-gated**: payload `approved:true` after owner approval, or
the Worker approval round-trip; otherwise `APPROVAL_REQUIRED` and
nothing runs), `installed_tools`, `infra_check` (**approval-gated**,
v3.10.0: NAS/printer/UniFi/firewall/Proxmox/speedtest headless-browser
screenshot checks; URLs/credentials only from Node `.env`/secret refs,
args pick target names only; declaration `infraCheck.targets` carries
configured booleans, never IPs/credentials; result adds
`screenshots[]`). Scheduled Agent Tasks are created
in the Worker and dispatched as these jobs (`scheduleId` is echoed in
the result/history). Results are structured `{agentTask, taskType,
status: done|unavailable, ok, summary, replyChunks, data, elapsedMs,
screenshotBase64?}` — `unavailable` is an honest completed result
(e.g. no CUPS/desktop in the container), not a crash. No chat model
is needed (`modelUsed: null`). The same tasks run from the Node UI
Agent Tasks page, which also shows history and local schedules.

### Worker-mediated model export/import (v3.11.1, no Twingate)

So the Worker web UI **Export** button works without direct/Twingate
access to the Node, the Node declares `model_export` + `model_import`
capabilities and runs two bridge job types (super-admin only on the
Worker; jobs arrive over the pairing-authenticated claim channel,
which is the approval — every transfer is audit-logged on the Node):

- `model_export`, payload `{transferId, model}` — the Node builds
  `<model>.personalai-model.tar` to a temp file in its data dir,
  hashes it, and uploads it **to the Worker** in 8 MB chunks:
  `POST /api/node/model-transfer/:transferId/chunk?index=N` with
  headers `x-node-secret` + `x-node-id` + `x-chunk-sha256`, raw body,
  indexes in order, each chunk retried up to 3 times. Then
  `POST /api/node/model-transfer/:transferId/complete`
  `{chunks, totalBytes, sha256, filename}`. Job result
  `{transferId, filename, totalBytes, sha256}` — the Worker UI shows
  the download, no URL comes back. Progress rides the busy heartbeat
  (`phase: exporting/uploading/completing`, bytes/total/percent/chunk)
  and the Node log (~every 10%).
- `model_import`, payload `{transferId, modelName?}` — the Node
  fetches `GET /api/node/model-transfer/:transferId/meta`
  (`{filename, totalBytes, sha256, chunks, chunkBytes?, model?}`),
  downloads `GET .../part?index=N` parts in order (same retries),
  assembles a temp file, verifies the whole-file SHA-256 **before**
  importing anything, then imports the .tar/.zip archive (or .gguf
  under `modelName`).

Temp files (`<data dir>/model-transfers/`) are always deleted —
success, failure, or checksum mismatch. Export needs roughly the
model's size free in the data dir; import honours
`MODEL_IMPORT_MAX_GB` (default 100). No chat model is needed for
either job (`modelUsed: null`); `payload.model` on export is the
transfer target, not a chat-model request.

### Model choice when the job does not pin one (heuristics)

Simple name/size heuristics, no benchmark claims: requested model if
installed; otherwise best local model — coder models first (larger
preferred) for `code` jobs, vision models (`vl`/`vision`/`llava`/…)
first for `screenshot` jobs that need a model, larger qwen general
models for chat; embedding models are never picked; first cloud
provider only when no usable local model exists.

## 5. Per-kind notes

### Proxmox (`NODE_KIND=proxmox`, always on)

- Example: `NODE_ID=proxmox-home`, `NODE_NAME=Proxmox Home`.
- Always-on node: set **`NODE_IDLE_STOP_MINUTES=0`** (never idle-stop)
  or polling stops after the idle window and routed jobs wait.
- This is the natural home for larger models, the default
  (Playwright/Chromium) image, ComfyUI and custom tools — declare
  everything here, keep small nodes narrow.
- UI access via Twingate (TWINGATE-SETUP.md); never port-forward 8787.

### InstaBox (`NODE_KIND=instabox`, wakes on demand)

- Example: `NODE_ID=instabox-1`. Full guide: INSTABOX-SETUP.md.
- Keep **`NODE_IDLE_STOP_MINUTES=10`** and **no keepalive** — the
  Worker queue + wake flow exists so the machine can auto-pause.
- Slim image + `qwen3:4b` only: it will declare `chat`/`code` (and
  `custom` if tools exist) but not `browser`/`screenshot`. Route
  browser jobs to Proxmox instead; do not "fix" this by declaring
  capabilities the machine cannot run.

### Oracle Always Free ARM (`NODE_KIND=oracle`, always on)

Example: `NODE_ID=oracle-arm-1`, `NODE_IDLE_STOP_MINUTES=0`.

Honest notes before you start:

- **Capacity**: Always Free Ampere A1 (ARM64) instances are often
  "out of host capacity" in popular regions. Expect retries —
  try another availability domain/region or a smaller shape
  (e.g. 2 OCPU / 12 GB instead of 4 / 24), and re-try at off-peak
  hours. A retry loop must respect Oracle's terms/rate limits; do
  not hammer the API. Check the current Always Free terms in your
  tenancy — shapes/allowances change.
- **ARM image compatibility**: use ARM64 images only. The slim app
  build (`node:22-bookworm-slim`) and `ollama/ollama` publish ARM64
  images; the default Playwright/Chromium base image's ARM64 support
  varies by version — verify the manifest for your architecture
  before relying on browser tools, or use the slim build +
  `BROWSER_WS_ENDPOINT`, and accept no `browser`/`screenshot`
  declaration on this node. ComfyUI images are generally x86/GPU —
  do not plan image generation here.
- **Ollama on ARM CPU**: works, but generation is CPU-bound. On
  12–24 GB RAM, `qwen3:4b`–`qwen3:8b` (Q4) is the realistic range;
  expect slow tokens/second versus Proxmox/GPU. It is a good
  always-on small-model/code node, not a big-model node.
- **Networking/security**: in the OCI **security list** (and any
  NSG) allow inbound SSH only from your IP (or none, if you use
  Twingate for everything). **Never open 8787 publicly** — the
  Compose file binds the app to `127.0.0.1` and Ollama publishes no
  port; keep it that way. The bridge needs outbound HTTPS to the
  Worker only. For the UI, run the Twingate connector profile
  (outbound-only) exactly as in TWINGATE-SETUP.md. Remember Ubuntu
  images also have host iptables rules — both layers must agree.
- Keep the boot volume + data dir backed up/snapshotted; the
  app-data dir holds identity, users, keys (encrypted) and chats.

### Modal (`NODE_KIND=modal`, GPU endpoint, scales to zero)

Modal is **not** a VM and does not run this Node package: no claim
polling, no browser/sandbox/custom tools. A Modal fleet node is a
model **endpoint** the Worker calls directly for jobs routed to it.

- Template: [`docs/modal_app.py`](docs/modal_app.py) — a small,
  documented, **untested** example (written without a Modal account;
  not fake-working). It serves one model on a GPU behind a
  token-authenticated HTTPS endpoint (`GET /health`, `POST /chat`),
  returning `{reply, modelUsed, nodeId}`.
- Requirements: a Modal account (Modal has offered monthly free
  credits, commonly $30/month on the starter plan — check current
  pricing/terms; GPU time beyond credit is billed), `pip install
  modal fastapi`, a Modal Secret with the endpoint token, and a model
  you are licensed to use. Set `max_containers`/spend limits.
- Register in the Fleet UI as kind `modal` (e.g. `modal-gpu-1`) with
  the endpoint URL, token (as a Worker secret), the served model,
  and capability `chat` only. Route big-model chat jobs there;
  expect cold starts after idle (scale-to-zero), and never deploy
  the endpoint unauthenticated.

### Generic VPS / other (`NODE_KIND=vps` or `other`)

Same as Proxmox: explicit `NODE_ID`, `NODE_IDLE_STOP_MINUTES=0` if
always on, app on `127.0.0.1` + Twingate/SSH tunnel for the UI,
never public 8787.

## 6. Troubleshooting

| Symptom | Likely cause |
|---|---|
| Fleet UI node never online | `WORKER_URL`/`NODE_PAIRING_SECRET` mismatch, stack not recreated after `.env` edit, or idle-stopped (InstaBox by design; always-on nodes need `NODE_IDLE_STOP_MINUTES=0`) |
| Jobs released `not-for-this-node` | Fleet UI id ≠ node `NODE_ID`, job model not declared here, or capability missing (e.g. screenshot routed to slim InstaBox) — check Settings → Node identity + declared models/capabilities |
| Declared models empty | Ollama container offline or no model pulled; pull in Model Manager, wait ≤60s for re-declaration |
| Two nodes fighting over jobs | Duplicated `NODE_ID` (cloned `.env`/volume) — give each machine its own id |
| Identity changed after upgrade | app-data dir was recreated/deleted; set explicit `NODE_ID` in `.env` to pin it |
| Modal job slow first time | GPU cold start after scale-to-zero; expected — see template notes |
| Reply dies at exactly 300s | Pre-v3.8.0 `OLLAMA_TIMEOUT_MS=300000` — update the Node (`./install.sh --update` rewrites it to 900000; v3.8.0 also auto-upgrades it at runtime) |
| Agent task `unavailable` | Honest per-task reason in the result/UI (no CUPS, no desktop, no Python in container) — install the missing piece or route to another node |
| Agent python/shell `APPROVAL_REQUIRED` | Dispatch with `approved:true` only after owner approval, or approve via the Worker approval prompt |

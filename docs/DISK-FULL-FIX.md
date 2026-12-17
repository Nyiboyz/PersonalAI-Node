# "No space left on device" — even with 60GB+ storage

## Root cause (why 60GB+ still fails)

Total disk size is **not** what matters. Docker writes images, build cache
and volumes to its **data-root** (default `/var/lib/docker`, or
`/var/lib/containerd` with the containerd snapshotter). That path often
sits on a **small root partition** while the big space is elsewhere
(e.g. `/data`, `/home`, a second disk). The old installer only checked
free space on `$HOME`, and the old default build bundled Chromium
(Playwright base image, ~2GB+ extracted plus build cache) — so the build
filled the small Docker partition and died at `WORKDIR /app` with
`no space left on device`, even on a 60GB+ machine. Other contributors:
stale build cache/images from failed builds, inode exhaustion, and a
small `/tmp`.

## What v3.4 changes

1. **Slim is the default for every install** — the main app image is
   `node:22-bookworm-slim` + small `playwright-core` client. Chromium is
   never bundled unless you explicitly opt in.
2. **Browser tools are a separate optional service**:
   `docker compose --profile browser up -d` +
   `BROWSER_WS_ENDPOINT=ws://browser:3000/`. If that image cannot fit, the
   main app still runs.
3. **Installer preflight** prints `df -h` + `df -i`, the Docker root dir
   (`docker info`), and free space **on the Docker partition specifically**.
   Under 15GB free there it warns and guides moving Docker's data-root.
4. **Build cache prune** offered before building; build runs with plain
   progress; on a no-space failure it **auto-retries slim** once.
5. Disk is logged before/after the build.

## v3.11.2: installer auto-recovery (no manual surgery)

Live case 2026-12-17: InstaBox root 16G, 91% full, 1.4G free, Docker
root `/var/lib/docker` on root, `/data` 20G with 14G free, app/model
bind mounts already on `/data`. The old installer stopped on the disk
check and the owner was handed multi-step terminal commands. Fixed:

1. `bash install.sh --update` (or the curl one-liner with
   `| bash -s -- --update` if the local installer is too old to
   self-pull) FIRST git-pulls the repo and re-execs the new installer
   before any disk check/build. Dirty tree, `PAI_NO_PULL=1`, or a
   non-git folder: one clear warning, local edits protected, current
   installer continues.
2. Before building, if the Docker partition has <5GB free (or <15%
   free and <10GB) and `/data` has >=10GB free on a different
   filesystem, the installer moves Docker itself, same run:
   build-cache prune only + recheck (never volume prune) → stop
   Docker → `rsync -a /var/lib/docker/ /data/docker/` (merge, never
   `--delete`, old copy kept) → timestamped `daemon.json` backup +
   merged `"data-root": "/data/docker"` (existing keys preserved,
   JSON validated with python3/jq) → start Docker → verify
   `docker info` root → on failure restore the backup, restart,
   clear error. Then install/update continues — one command total.
3. Consent: InstaBox kind defaults yes; interactive prompt defaults
   Yes with a 15s timeout; non-interactive needs
   `PAI_AUTO_DOCKER_MOVE=1`; `PAI_AUTO_DOCKER_MOVE=0` never moves.
   `PAI_DOCKER_MOVE_DRYRUN=1` prints the plan and changes nothing.
   A sudo password prompt may appear — that is the only input.
4. Models/chats (bind mounts under `PAI_DATA_DIR`) are not touched.
   The old `/var/lib/docker` copy is kept, not deleted: after the app
   and models verify on `/data/docker`, remove the old copy manually
   to reclaim the small partition (stop Docker first, confirm
   `docker info` shows `/data/docker`, then delete the old root).

Rollback: restore the timestamped `/etc/docker/daemon.json.bak.*`
over `/etc/docker/daemon.json`, restart Docker, verify
`docker info | grep -i "docker root"` shows the old root. Nothing was
deleted, so the old root is intact.

## Recovery on a machine that already failed

```bash
df -h; df -i                      # which partition is actually full?
docker info | grep -i "docker root"
docker system df                  # images / cache / volumes usage
docker builder prune -af          # build cache (safe)
docker image prune -af            # unused images (safe; keeps volumes)
# NEVER: docker volume prune / system prune --volumes (deletes models/data)
```

Then re-run the installer (slim default) or:

```bash
cd ~/personalai-node   # or /data/home/personalai-node
docker compose up -d --build
```

## If the Docker partition is genuinely small (<15GB free)

Move Docker's data-root onto the big partition (preserves existing data):

```bash
sudo systemctl stop docker
sudo mkdir -p /data/docker
sudo rsync -aP /var/lib/docker/ /data/docker/   # skip if fresh install
sudo tee /etc/docker/daemon.json >/dev/null <<'EOF'
{
  "data-root": "/data/docker",
  "log-driver": "json-file",
  "log-opts": { "max-size": "10m", "max-file": "3" }
}
EOF
sudo systemctl start docker
docker info | grep -i "docker root"   # verify: /data/docker
df -h /data/docker
```

Notes: merge with any existing `daemon.json` keys instead of overwriting
blindly; containerd-snapshotter installs also keep state under
`/var/lib/containerd` — if that is the full path, move/symlink it the same
way or set `"features": {"containerd-snapshotter": false}` and restart.
Also check inodes (`df -i`): 100% inodes = delete many-small-files junk
(old build caches) even if GB look free.

## v3.5: model pull filled the Docker partition (app healthy)

Second live failure (2026-12-16): stack built and `/health` was OK, then
`ollama pull qwen3:4b` died at 97% — `no space left` writing
`/root/.ollama/models/blobs/sha256-…-partial`. Cause: `ollama-data` (and
`app-data`) were **named Docker volumes**, which live under the Docker
data-root on the small partition, even though the install/big partition
had room.

Fix: app-data and ollama-data are now **bind mounts** under
`${PAI_DATA_DIR:-./data}`:

```yaml
app:    volumes: ["${PAI_DATA_DIR:-./data}/app-data:/data"]
ollama: volumes: ["${PAI_DATA_DIR:-./data}/ollama-data:/root/.ollama"]
```

The installer detects the **largest writable partition** (`/data`,
install dir, `$HOME`), writes `PAI_DATA_DIR` to `.env`, creates
`app-data/` + `ollama-data/`, and checks two budgets separately:
images/build-cache against the **Docker partition**, models+data
(incl. 2GB pull headroom) against the **data partition**.

### Immediate recovery (model pull died, app healthy)

```bash
cd ~/personalai-node            # or /data/home/personalai-node
docker builder prune -af        # cache only
docker image prune -af          # unused images only — NEVER volume prune
df -h . /data /var/lib/docker   # confirm which partition is big
# point data at the big partition (example: install dir is on /data):
echo "PAI_DATA_DIR=$PWD/data" >> .env    # or /data/personalai-node-data
mkdir -p data/app-data data/ollama-data  # match PAI_DATA_DIR if different
docker compose up -d            # recreates containers on bind mounts
curl -s http://127.0.0.1:8787/health
docker exec personalai-ollama ollama pull qwen3:4b
```

(Or upload the v3.5 files and run `./install.sh --update`, which detects
and writes `PAI_DATA_DIR` for you, then pull the model.)

### Migrate named volumes to bind mounts (existing chats/models)

Copy via a temp container. **Never delete the old volumes until the new
bind-mount stack is verified** (health OK, chats/models present).

```bash
cd ~/personalai-node
docker compose down             # stop writers; volumes are kept
mkdir -p data/app-data data/ollama-data
docker run --rm -v personalai-node_app-data:/from -v "$PWD/data/app-data:/to" \
  alpine sh -c 'cp -a /from/. /to/'
docker run --rm -v personalai-node_ollama-data:/from -v "$PWD/data/ollama-data:/to" \
  alpine sh -c 'cp -a /from/. /to/'
grep -q '^PAI_DATA_DIR=' .env || echo "PAI_DATA_DIR=$PWD/data" >> .env
docker compose up -d
curl -s http://127.0.0.1:8787/health
docker exec personalai-ollama ollama list   # models present?
# Only after verifying everything: reclaim the small partition
docker volume rm personalai-node_app-data personalai-node_ollama-data
```

Volume names may differ if the Compose project name differs — check
`docker volume ls`. If `PAI_DATA_DIR` is not `$PWD/data`, use that path
in the `-v …:/to` mounts instead. A partial failed model blob in the old
volume is harmless; re-pull after migrating (Ollama resumes/replaces it).

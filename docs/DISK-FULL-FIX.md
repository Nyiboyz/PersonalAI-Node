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

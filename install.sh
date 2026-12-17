#!/usr/bin/env bash
# PersonalAI Node — one-command installer (v3.3+)
#   curl -fsSL https://raw.githubusercontent.com/Nyiboyz/PersonalAI-Node/main/install.sh | bash
# Options: --dry-run --update --uninstall [--purge] --non-interactive
#   --no-pull (never git pull; same as PAI_NO_PULL=1) --self-test --help
# Non-interactive env: PAI_NODE_ID PAI_NODE_NAME PAI_NODE_KIND PAI_WORKER_URL
#   PAI_PAIRING_SECRET PAI_ACCESS(localhost|lan|twingate|tailscale)
#   PAI_MODELS="qwen3:4b,nomic-embed-text" PAI_REPO PAI_BRANCH PAI_DIR
#   PAI_RELEASE_ZIP_URL TWINGATE_NETWORK TWINGATE_ACCESS_TOKEN
#   TWINGATE_REFRESH_TOKEN TS_AUTHKEY TELEGRAM_BOT_TOKEN TELEGRAM_CHAT_ID
#   PAI_BROWSER=auto|1|0 (auto=SLIM ALWAYS; 1=opt-in browser service,
#     bundled Chromium only with PAI_BUNDLED_BROWSER=1)
#   PAI_DOCKER_FREE_GB / PAI_DOCKER_ROOT (test overrides for disk checks)
#   PAI_PRUNE_CACHE=1 prune build cache before build without asking
#   PAI_DOWNLOAD_MODELS=1 download PAI_MODELS in background after web opens
#     (default: SKIP model download — web opens first, import/pull later
#      in Models page; press Enter at the prompt to skip)
#   PAI_DATA_DIR=/path  app+model data dir (bind mounts; default: largest
#     writable partition, e.g. /data — NEVER a named volume on the small
#     Docker partition, which filled during model pull, live 2026-12-16)
#   PAI_NO_PULL=1 never git pull (protects local edits, e.g. a sed fix,
#     from being overwritten by an older GitHub copy)
#   v3.11.2 auto-recovery: --update FIRST git-pulls its own repo and
#     re-execs the new installer before disk checks/build. If the Docker
#     partition is nearly full (<5GB free, or <15% free and <10GB) and
#     /data has >=10GB free on a different filesystem, the installer
#     itself moves Docker's data-root to /data/docker in the same run
#     (build-cache prune first, rsync merge, daemon.json merge+backup,
#     verify, rollback on failure; models/data bind mounts untouched,
#     old /var/lib/docker copy kept). One command total.
#   PAI_AUTO_DOCKER_MOVE=1 move without asking (InstaBox kind: default
#     yes; interactive: prompt default Yes, 15s timeout; =0 never move)
#   PAI_DOCKER_MOVE_DRYRUN=1 print the relocation plan, change nothing
#   PAI_DOCKER_TARGET_ROOT=/data/docker (override target)
set -uo pipefail
VERSION="3.11.2"
REPO="${PAI_REPO:-https://github.com/Nyiboyz/PersonalAI-Node.git}"
BRANCH="${PAI_BRANCH:-main}"
INSTALL_DIR="${PAI_DIR:-$HOME/personalai-node}"
DRY_RUN=0; ACTION="install"; PURGE=0; SELF_TEST=0
NO_PULL="${PAI_NO_PULL:-0}"
NONINTERACTIVE="${PAI_NONINTERACTIVE:-0}"
ORIGINAL_ARGS=("$@")
SELF_PULL_DONE=0
for a in "$@"; do case "$a" in
  --dry-run) DRY_RUN=1;; --update) ACTION="update";;
  --uninstall) ACTION="uninstall";; --purge) PURGE=1;;
  --no-pull) NO_PULL=1;; --self-test) SELF_TEST=1;;
  --non-interactive|-y) NONINTERACTIVE=1;;
  --help|-h) echo "PersonalAI Node installer $VERSION"; sed -n '2,30p' "$0" 2>/dev/null; exit 0;;
  *) echo "Unknown option: $a (try --help)"; exit 2;;
esac; done
[ ! -t 0 ] && [ "$NONINTERACTIVE" != "1" ] && [ -z "${PAI_MODELS:-}" ] && true # curl|bash: stdin is script; prompts use /dev/tty
say(){ printf '%s\n' "$*"; }
warn(){ printf '⚠️  %s\n' "$*"; }
die(){ printf '❌ %s\n' "$*" >&2; exit 1; }
run(){ if [ "$DRY_RUN" = 1 ]; then say "[dry-run] $*"; else "$@"; fi; }
have(){ command -v "$1" >/dev/null 2>&1; }
SUDO=""; [ "$(id -u)" -ne 0 ] && have sudo && SUDO="sudo"

# ---------- platform compatibility (every Docker/Compose version) ----------
# NEVER pass a flag without probing for it first: e.g. `compose up
# pull-policy flag is invalid on older Compose (hit live twice, 2026-12-16)
# and `pull --ignore-buildable` / `--profile` don't exist everywhere.
# Probe `--help` output; only use flags the installed version advertises.
COMPOSE_VERSION="unknown"
compose_version(){
  have docker || { echo "not installed"; return; }
  local v; v="$(docker compose version --short 2>/dev/null || true)"
  [ -z "$v" ] && v="$(docker compose version 2>/dev/null | sed -n 's/.*[vV]\([0-9][0-9.]*\).*/\1/p' | head -1)"
  echo "${v:-unknown}"; }
compose_supports(){ # $1 subcommand $2 flag -> 0 if advertised in --help
  have docker || return 1
  docker compose "$1" --help 2>&1 | grep -q -- "$2"; }
docker_supports(){ # $1... args whose --help to probe, last arg = flag
  have docker || return 1
  local flag="${!#}"; docker "${@:1:$#-1}" --help 2>&1 | grep -q -- "$flag"; }
self_test(){
  local fail=0
  say "=== PersonalAI Node installer $VERSION — self-test ==="
  say "bash: $BASH_VERSION"
  [ "${BASH_VERSINFO[0]:-0}" -ge 4 ] || { warn "bash >= 4 required"; fail=1; }
  for c in curl git df awk sed grep; do
    if have "$c"; then say "✅ $c"; else warn "missing: $c (installer will try to install git/curl)"; fi; done
  if have docker; then
    say "✅ docker: $(docker --version 2>/dev/null)"
    COMPOSE_VERSION="$(compose_version)"; say "✅ docker compose: $COMPOSE_VERSION"
    docker info >/dev/null 2>&1 && say "✅ docker daemon reachable" \
      || warn "docker daemon not reachable (start Docker / check permissions)"
    local f
    for f in "--profile" "--build" "-d"; do
      compose_supports up "$f" && say "   compose up supports $f" || warn "   compose up lacks $f — installer will not use it"; done
    compose_supports pull "--ignore-buildable" \
      && say "   compose pull supports --ignore-buildable" \
      || say "   compose pull lacks --ignore-buildable — installer will use plain pull"
    docker_supports builder prune "-af" \
      && say "   docker builder prune supported" \
      || say "   docker builder prune unsupported — cache prune will be skipped"
  else warn "docker not installed yet (installer installs it)"; fi
  say "OS: $(uname -s) $(uname -m) | NO_PULL=$NO_PULL | INSTALL_DIR=$INSTALL_DIR"
  [ "$fail" = 0 ] && say "✅ Self-test passed (installer $VERSION)." || say "❌ Self-test found blocking problems above."
  return "$fail"; }

# ---------- model catalogue: name|sizeGB|ramGB|speed|best use ----------
MODELS=(
"qwen3:1.7b|1.4|4|fast|tiny chat, very low RAM"
"qwen3:4b|2.5|6|fast|⭐ main chat for 8GB (recommended)"
"qwen3:8b|5.2|10|medium|better chat/reasoning 16GB"
"qwen3:14b|9.3|16|slow-cpu|strong chat 24GB+ (Oracle ARM)"
"qwen2.5-coder:3b|1.9|5|fast|coding, low RAM"
"qwen2.5-coder:7b|4.7|9|medium|⭐ coding 8-16GB"
"qwen2.5-coder:14b|9.0|16|slow-cpu|strong coding 24GB+"
"deepseek-r1:7b|4.7|9|medium|reasoning (distill)"
"deepseek-r1:14b|9.0|16|slow-cpu|strong reasoning 24GB+"
"llama3.1:8b|4.9|10|medium|general chat, English"
"gemma3:4b|3.3|7|fast|chat + vision, light"
"gemma3:12b|8.1|14|slow-cpu|chat + vision, strong"
"mistral:7b|4.1|9|medium|fast general chat"
"phi4-mini|2.5|6|fast|small smart chat/tools"
"qwen2.5vl:3b|3.2|7|medium|⭐ OCR + vision, light"
"qwen2.5vl:7b|6.0|11|medium|OCR + vision, better"
"minicpm-v|5.5|10|medium|vision/OCR alternative"
"llava:7b|4.7|9|medium|vision classic"
"nomic-embed-text|0.3|2|fast|⭐ embeddings for Knowledge search"
)
model_field(){ local n="$1" i="$2" m; for m in "${MODELS[@]}"; do
  [ "${m%%|*}" = "$n" ] && { echo "$m" | cut -d'|' -f"$i"; return; }; done; echo "?"; }
recommend_for_ram(){ # $1=RAM GB -> recommended main model
  local r="$1"
  if   [ "$r" -ge 22 ]; then echo "qwen3:14b"
  elif [ "$r" -ge 14 ]; then echo "qwen3:8b"
  elif [ "$r" -ge 6 ];  then echo "qwen3:4b"
  elif [ "$r" -ge 4 ];  then echo "qwen3:1.7b"
  else echo "none-cloud-only"; fi; }
print_model_table(){ local i=1 m
  printf '%-4s %-22s %-7s %-7s %-9s %s\n' "#" "MODEL" "SIZE" "RAM" "SPEED" "BEST USE"
  for m in "${MODELS[@]}"; do IFS='|' read -r n s r sp u <<<"$m"
    printf '%-4s %-22s %-7s %-7s %-9s %s\n' "$i" "$n" "${s}GB" "${r}GB" "$sp" "$u"; i=$((i+1)); done
  say "  c  custom Ollama model name (any from ollama.com/library)"
  say "  h  custom HuggingFace GGUF file URL (imported via ollama create)"
  say "  0  no local model (cloud keys only, add model later in web UI)"; }

# ---------- prompts (read from tty so curl|bash works) ----------
TTY=/dev/tty; [ -r "$TTY" ] || TTY=/dev/stdin
ask(){ # $1 var $2 prompt $3 default
  local v="${!1:-}"
  if [ -n "$v" ] || [ "$NONINTERACTIVE" = 1 ]; then eval "$1=\"\${v:-$3}\""; return; fi
  printf '%s [%s]: ' "$2" "$3" >"$TTY"; IFS= read -r v <"$TTY" || v=""
  eval "$1=\"\${v:-$3}\""; }
ask_secret(){ # $1 var $2 prompt — hidden, never echoed/logged
  local v="${!1:-}"
  if [ -n "$v" ] || [ "$NONINTERACTIVE" = 1 ]; then eval "$1=\"\$v\""; return; fi
  printf '%s (hidden, Enter=skip): ' "$2" >"$TTY"
  IFS= read -rs v <"$TTY" || v=""; printf '\n' >"$TTY"; eval "$1=\"\$v\""; }
ask_yes(){ # $1 prompt $2 default y/n -> returns 0 yes
  [ "$NONINTERACTIVE" = 1 ] && { [ "$2" = y ]; return; }
  local v; printf '%s [%s]: ' "$1" "$2" >"$TTY"; IFS= read -r v <"$TTY" || v=""
  v="${v:-$2}"; case "$v" in y|Y|yes|YES) return 0;; *) return 1;; esac; }
ask_yes_timeout(){ # $1 prompt $2 default $3 seconds — no answer = default
  [ "$NONINTERACTIVE" = 1 ] && { [ "$2" = y ]; return; }
  local v=""; printf '%s [%s] (auto-%s in %ss): ' "$1" "$2" "$2" "$3" >"$TTY"
  IFS= read -r -t "$3" v <"$TTY" || v=""
  v="${v:-$2}"; case "$v" in y|Y|yes|YES) return 0;; *) return 1;; esac; }
slugify(){ echo "$1" | tr '[:upper:]' '[:lower:]' | sed 's/[^a-z0-9-]/-/g;s/--*/-/g;s/^-//;s/-$//'; }


# ---------- disk diagnostics (Docker partition, not just $HOME) ----------
# Root cause of "no space left" on 60GB+ machines: Docker's data-root
# (/var/lib/docker or /var/lib/containerd) sits on a small root partition
# while the big space is on /data or /home. Always check THAT partition.
DOCKER_ROOT=""; DOCKER_FREE_GB=-1; DOCKER_INODE_PCT=-1; DOCKER_FREE_PCT=-1
free_gb_of(){ df -Pk "$1" 2>/dev/null | awk 'NR==2{printf "%d",$4/1048576}'; }
disk_report(){
  say "💾 Disk layout (df -h):"; df -h 2>/dev/null | sed 's/^/   /'
  say "💾 Inodes (df -i):"; df -i 2>/dev/null | sed 's/^/   /'
}
docker_disk_check(){
  DOCKER_ROOT="${PAI_DOCKER_ROOT:-}"
  if [ -z "$DOCKER_ROOT" ] && have docker; then
    DOCKER_ROOT="$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || true)"; fi
  [ -z "$DOCKER_ROOT" ] && DOCKER_ROOT="/var/lib/docker"
  if [ -n "${PAI_DOCKER_FREE_GB:-}" ]; then DOCKER_FREE_GB="$PAI_DOCKER_FREE_GB"
  elif [ -d "$DOCKER_ROOT" ]; then DOCKER_FREE_GB="$(free_gb_of "$DOCKER_ROOT")"
  else DOCKER_FREE_GB="$(free_gb_of /)"; fi
  DOCKER_INODE_PCT=$(df -Pi "$DOCKER_ROOT" 2>/dev/null | awk 'NR==2{gsub(/%/,"",$5); print $5}')
  [ -z "$DOCKER_INODE_PCT" ] && DOCKER_INODE_PCT=$(df -Pi / 2>/dev/null | awk 'NR==2{gsub(/%/,"",$5); print $5}')
  [ -z "$DOCKER_INODE_PCT" ] && DOCKER_INODE_PCT=-1
  if [ -n "${PAI_DOCKER_FREE_PCT:-}" ]; then DOCKER_FREE_PCT="$PAI_DOCKER_FREE_PCT"
  else local _used; _used=$(df -Pk "$DOCKER_ROOT" 2>/dev/null | awk 'NR==2{gsub(/%/,"",$5); print $5}')
    [ -z "$_used" ] && _used=$(df -Pk / 2>/dev/null | awk 'NR==2{gsub(/%/,"",$5); print $5}')
    if [ -n "$_used" ]; then DOCKER_FREE_PCT=$((100-_used)); else DOCKER_FREE_PCT=-1; fi; fi
  say "🐳 Docker root: $DOCKER_ROOT — free on that partition: ${DOCKER_FREE_GB}GB (${DOCKER_FREE_PCT}% free), inodes used: ${DOCKER_INODE_PCT}%"
  if [ "$DOCKER_INODE_PCT" -ge 90 ] 2>/dev/null; then
    warn "Inodes ${DOCKER_INODE_PCT}% used on Docker partition — builds can fail 'no space' with GB free. Prune build cache: docker builder prune -af"
  fi
  if [ "$DOCKER_FREE_GB" -ge 0 ] && [ "$DOCKER_FREE_GB" -lt 15 ]; then
    warn "Docker partition ${DOCKER_FREE_GB}GB free (<15GB) — slim build used; v3.11.2 auto-move check runs before build (docs/DISK-FULL-FIX.md). Continuing…"
  fi
}


# ---------- v3.11.2 auto-recovery: Docker data-root relocation ----------
# Live case 2026-12-17: InstaBox root 16G, 91% full, 1.4G free, Docker
# root /var/lib/docker on root, /data 20G with 14G free, app/model bind
# mounts already on /data. The old installer just stopped and the owner
# was handed multi-step terminal surgery. Now the installer itself, in
# the SAME run: prunes build cache only and rechecks, then (with consent
# rules below) stops Docker, rsync-merges the old root to /data/docker
# (never --delete, old copy kept), merges "data-root" into daemon.json
# (backup + JSON validation, existing keys preserved), starts Docker,
# verifies `docker info`, and rolls daemon.json back if verify fails.
# NEVER volume prune, never deletes models/data.
DOCKER_TARGET_ROOT=""; DOCKER_TARGET_FREE_GB=-1
DOCKER_TARGET_MOUNT=""; DOCKER_MOUNT=""; DOCKER_MOVE_TRIED=0
daemon_json_path(){ echo "${PAI_DAEMON_JSON:-/etc/docker/daemon.json}"; }
merge_daemon_json(){ # $1 src (may not exist) $2 dst $3 data-root
  local src="$1" dst="$2" root="$3" tmp; tmp="$(mktemp)" || return 1
  if have python3; then
    PAI_MERGE_SRC="$src" PAI_MERGE_DST="$tmp" PAI_MERGE_ROOT="$root" python3 - <<'PYEOF'
import json, os, sys
src, dst, root = os.environ["PAI_MERGE_SRC"], os.environ["PAI_MERGE_DST"], os.environ["PAI_MERGE_ROOT"]
cfg = {}
if os.path.exists(src) and os.path.getsize(src) > 0:
    with open(src) as f: cfg = json.load(f)   # invalid JSON -> fail, dst untouched
    if not isinstance(cfg, dict): sys.exit("daemon.json is not a JSON object")
cfg["data-root"] = root
cfg.setdefault("log-driver", "json-file")
cfg.setdefault("log-opts", {"max-size": "10m", "max-file": "3"})
with open(dst, "w") as f: json.dump(cfg, f, indent=2); f.write("\n")
with open(dst) as f: json.load(f)             # validate what we wrote
PYEOF
    [ $? -eq 0 ] || { rm -f "$tmp"; return 1; }
  elif have jq; then
    if [ -f "$src" ] && [ -s "$src" ]; then
      jq --arg root "$root" 'if type!="object" then error("not an object") else ."data-root"=$root
        | ."log-driver"=(."log-driver"//"json-file")
        | ."log-opts"=(."log-opts"//{"max-size":"10m","max-file":"3"}) end' "$src" > "$tmp" \
        || { rm -f "$tmp"; return 1; }
    else
      jq -n --arg root "$root" '{"data-root":$root,"log-driver":"json-file",
        "log-opts":{"max-size":"10m","max-file":"3"}}' > "$tmp" || { rm -f "$tmp"; return 1; }
    fi
    jq -e . "$tmp" >/dev/null || { rm -f "$tmp"; return 1; }
  else
    warn "Need python3 or jq to merge daemon.json safely — cannot auto-move Docker."
    rm -f "$tmp"; return 1
  fi
  mv "$tmp" "$dst"
}
compute_docker_move_target(){
  DOCKER_TARGET_ROOT="${PAI_DOCKER_TARGET_ROOT:-/data/docker}"
  local anc; anc="$(writable_ancestor "$(dirname "$DOCKER_TARGET_ROOT")")"
  [ -z "$anc" ] && anc="$(dirname "$DOCKER_TARGET_ROOT")"
  if [ -n "${PAI_DOCKER_TARGET_FREE_GB:-}" ]; then DOCKER_TARGET_FREE_GB="$PAI_DOCKER_TARGET_FREE_GB"
  elif [ -d "$anc" ]; then DOCKER_TARGET_FREE_GB="$(free_gb_of "$anc")"; else DOCKER_TARGET_FREE_GB=-1; fi
  [ -z "$DOCKER_TARGET_FREE_GB" ] && DOCKER_TARGET_FREE_GB=-1
  DOCKER_TARGET_MOUNT="${PAI_DOCKER_TARGET_MOUNT:-}"
  [ -z "$DOCKER_TARGET_MOUNT" ] && [ -d "$anc" ] && DOCKER_TARGET_MOUNT="$(mount_of "$anc")"
  DOCKER_MOUNT="${PAI_DOCKER_MOUNT:-}"
  if [ -z "$DOCKER_MOUNT" ]; then
    if [ -d "$DOCKER_ROOT" ]; then DOCKER_MOUNT="$(mount_of "$DOCKER_ROOT")"
    else DOCKER_MOUNT="$(mount_of /)"; fi
  fi
}
docker_move_decision(){ # echoes reason; rc 0 = move, 1 = do not move
  compute_docker_move_target
  local cur="${DOCKER_ROOT%/}" tgt="${DOCKER_TARGET_ROOT%/}"
  if [ "$cur" = "$tgt" ]; then echo "already on $tgt"; return 1; fi
  if [ "$DOCKER_FREE_GB" -lt 0 ] 2>/dev/null; then echo "docker free space unknown"; return 1; fi
  local trigger=0
  [ "$DOCKER_FREE_GB" -lt 5 ] && trigger=1
  if [ "$DOCKER_FREE_GB" -lt 10 ] && [ "$DOCKER_FREE_PCT" -ge 0 ] 2>/dev/null \
     && [ "$DOCKER_FREE_PCT" -lt 15 ]; then trigger=1; fi
  if [ "$trigger" != 1 ]; then
    echo "docker partition has ${DOCKER_FREE_GB}GB free — no move needed"; return 1; fi
  if [ "$DOCKER_TARGET_FREE_GB" -lt 10 ] 2>/dev/null; then
    echo "docker partition nearly full (${DOCKER_FREE_GB}GB free) but $DOCKER_TARGET_ROOT has only ${DOCKER_TARGET_FREE_GB}GB free (<10GB) — cannot auto-move"; return 1; fi
  if [ -n "$DOCKER_MOUNT" ] && [ "$DOCKER_MOUNT" = "$DOCKER_TARGET_MOUNT" ]; then
    echo "docker root and $DOCKER_TARGET_ROOT are on the same filesystem ($DOCKER_MOUNT) — moving would not help"; return 1; fi
  echo "docker partition nearly full (${DOCKER_FREE_GB}GB free, ${DOCKER_FREE_PCT}% free); $DOCKER_TARGET_ROOT has ${DOCKER_TARGET_FREE_GB}GB free on ${DOCKER_TARGET_MOUNT:-another filesystem}"
  return 0
}
node_kind_known(){ # env, wizard var, or existing .env — for consent default
  local k="${PAI_NODE_KIND:-${NODE_KIND:-}}"
  if [ -z "$k" ]; then local d
    for d in "$INSTALL_DIR" "$(cd "$(dirname "$0")" 2>/dev/null && pwd)"; do
      if [ -n "$d" ] && [ -f "$d/.env" ]; then
        k="$(grep -E '^NODE_KIND=' "$d/.env" 2>/dev/null | head -1 | cut -d= -f2-)"; [ -n "$k" ] && break; fi
    done; fi
  echo "$k"
}
docker_move_plan(){
  say "🐳 Docker auto-move plan (v3.11.2):"
  say "   1. docker builder prune -af        # build cache ONLY, then recheck (never volume prune)"
  say "   2. stop docker (systemctl)"
  say "   3. rsync -a $DOCKER_ROOT/ $DOCKER_TARGET_ROOT/   # merge, no --delete, old copy kept"
  say "   4. backup $(daemon_json_path) (timestamped), merge \"data-root\": \"$DOCKER_TARGET_ROOT\" (existing keys preserved, JSON validated)"
  say "   5. start docker, verify docker info root = $DOCKER_TARGET_ROOT"
  say "   6. verify failed -> restore daemon.json backup, restart docker, clear error"
  say "   Models/data bind mounts are not touched."
}
maybe_relocate_docker(){
  [ "$DOCKER_MOVE_TRIED" = 1 ] && return 0
  DOCKER_MOVE_TRIED=1
  [ -z "$DOCKER_ROOT" ] && docker_disk_check
  compute_docker_move_target   # in parent shell: decision runs in a subshell
  local reason; reason="$(docker_move_decision)"; local rc=$?
  if [ "$rc" != 0 ]; then
    case "$reason" in *"cannot auto-move"*|*"same filesystem"*) warn "$reason.";;
      *) say "🐳 Docker data-root: $reason.";; esac
    return 0
  fi
  say "🐳 $reason — installer can move Docker itself, same run, data preserved."
  if [ "${PAI_DOCKER_MOVE_DRYRUN:-0}" = 1 ] || [ "$DRY_RUN" = 1 ]; then
    docker_move_plan; say "[dry-run] relocation not performed."; return 0; fi
  # consent: explicit env wins; InstaBox default yes; interactive prompt
  # default Yes with timeout; non-interactive otherwise needs the env.
  local kind; kind="$(node_kind_known)"
  if [ "${PAI_AUTO_DOCKER_MOVE:-}" = 0 ]; then
    warn "PAI_AUTO_DOCKER_MOVE=0 — not moving Docker. Free space or move data-root manually (docs/DISK-FULL-FIX.md)."; return 0
  elif [ "${PAI_AUTO_DOCKER_MOVE:-}" = 1 ] || [ "$kind" = instabox ]; then
    say "   Auto-move approved (${PAI_AUTO_DOCKER_MOVE:+PAI_AUTO_DOCKER_MOVE=1}${kind:+ kind=$kind})."
  elif [ "$NONINTERACTIVE" = 1 ]; then
    warn "Non-interactive: set PAI_AUTO_DOCKER_MOVE=1 to let the installer move Docker to $DOCKER_TARGET_ROOT, then re-run the same command."; return 0
  elif ! ask_yes_timeout "Move Docker data-root $DOCKER_ROOT -> $DOCKER_TARGET_ROOT now (data preserved, old copy kept)?" y 15; then
    warn "Docker move declined — build may fail 'no space left'. Re-run and accept, or see docs/DISK-FULL-FIX.md."; return 0
  fi
  if [ "$(id -u)" -ne 0 ] && ! have sudo; then
    warn "Cannot move Docker: need root or sudo (systemctl/rsync/daemon.json). Re-run as root or with sudo available."; return 1; fi
  have docker || { warn "Docker not installed yet — relocation skipped."; return 0; }
  # 1) build cache only, then recheck — maybe that alone is enough
  say "🧹 Pruning Docker build cache only (volumes/models untouched)…"
  docker builder prune -af >/dev/null 2>&1 || true
  if [ -z "${PAI_DOCKER_FREE_GB:-}" ]; then docker_disk_check; fi
  compute_docker_move_target
  reason="$(docker_move_decision)"; rc=$?
  if [ "$rc" != 0 ]; then say "✅ Cache prune recovered enough space — $reason. No move needed."; return 0; fi
  case "$DOCKER_TARGET_ROOT" in ""|/|/var/lib/docker)
    warn "Unsafe Docker target '$DOCKER_TARGET_ROOT' — aborting relocation, nothing changed."; return 1;; esac
  docker_move_plan
  local daemon backup="" merged; daemon="$(daemon_json_path)"; merged="$(mktemp)"
  # pre-merge + validate BEFORE stopping Docker
  if ! merge_daemon_json "$daemon" "$merged" "$DOCKER_TARGET_ROOT"; then
    rm -f "$merged"; warn "daemon.json merge failed (invalid JSON?) — Docker untouched. Fix $daemon, re-run same command."; return 1; fi
  say "⏹️  Stopping Docker…"
  if have systemctl; then $SUDO systemctl stop docker.socket docker 2>/dev/null || $SUDO systemctl stop docker || {
      rm -f "$merged"; warn "Could not stop Docker — nothing changed."; return 1; }
  elif have service; then $SUDO service docker stop || { rm -f "$merged"; warn "Could not stop Docker — nothing changed."; return 1; }
  else rm -f "$merged"; warn "No systemctl/service — cannot safely move Docker automatically."; return 1; fi
  say "📦 Copying $DOCKER_ROOT/ -> $DOCKER_TARGET_ROOT/ (merge, old copy kept)…"
  $SUDO mkdir -p "$DOCKER_TARGET_ROOT" || { rm -f "$merged"; $SUDO systemctl start docker 2>/dev/null || true; warn "Cannot create $DOCKER_TARGET_ROOT — Docker restarted, nothing changed."; return 1; }
  if [ -d "$DOCKER_ROOT" ]; then
    if have rsync; then $SUDO rsync -a "$DOCKER_ROOT/" "$DOCKER_TARGET_ROOT/"
    else warn "rsync missing — using cp -a merge instead."; $SUDO cp -a "$DOCKER_ROOT/." "$DOCKER_TARGET_ROOT/"; fi
    if [ $? -ne 0 ]; then
      rm -f "$merged"; $SUDO systemctl start docker 2>/dev/null || $SUDO service docker start 2>/dev/null || true
      warn "Copy to $DOCKER_TARGET_ROOT failed — daemon.json untouched, Docker restarted on old root. Check space/permissions, re-run same command."; return 1; fi
  fi
  if [ -f "$daemon" ]; then backup="$daemon.bak.$(date +%Y%m%d%H%M%S)"
    $SUDO cp -a "$daemon" "$backup" && say "   daemon.json backup: $backup"; fi
  $SUDO mkdir -p "$(dirname "$daemon")"
  if ! $SUDO cp "$merged" "$daemon"; then
    rm -f "$merged"; $SUDO systemctl start docker 2>/dev/null || true
    warn "Could not write $daemon — Docker restarted on old root."; return 1; fi
  rm -f "$merged"
  say "▶️  Starting Docker on $DOCKER_TARGET_ROOT…"
  $SUDO systemctl start docker 2>/dev/null || $SUDO service docker start 2>/dev/null || true
  local i new_root=""
  for i in $(seq 1 30); do
    new_root="$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || true)"
    [ -n "$new_root" ] && break; sleep 2; done
  if [ "${new_root%/}" != "${DOCKER_TARGET_ROOT%/}" ]; then
    warn "Verify failed: docker root is '${new_root:-unreachable}', expected $DOCKER_TARGET_ROOT — rolling back daemon.json."
    if [ -n "$backup" ] && [ -f "$backup" ]; then $SUDO cp -a "$backup" "$daemon"
    else $SUDO rm -f "$daemon"; fi
    $SUDO systemctl restart docker 2>/dev/null || $SUDO service docker restart 2>/dev/null || true
    warn "Rolled back to old Docker root $DOCKER_ROOT (copy at $DOCKER_TARGET_ROOT kept, nothing deleted). See: systemctl status docker; journalctl -u docker -n 50"
    return 1
  fi
  DOCKER_ROOT="$DOCKER_TARGET_ROOT"; unset PAI_DOCKER_FREE_GB PAI_DOCKER_FREE_PCT
  docker_disk_check
  say "✅ Docker moved: root is now $DOCKER_ROOT (${DOCKER_FREE_GB}GB free). Continuing install/update in the same run."
  say "   Old copy kept at the previous root (not deleted). After verifying the app/models, it can be removed manually to reclaim the small partition — docs/DISK-FULL-FIX.md."
  [ -d /var/lib/containerd ] && say "   Note: /var/lib/containerd also exists (containerd snapshotter) — if the small partition stays full, see docs/DISK-FULL-FIX.md."
  return 0
}

# ---------- v3.11.2: --update self-pulls FIRST, then re-execs ----------
# Old behaviour: fetch_code() returned early for a local folder, so
# `bash install.sh --update` in ~/personalai-node ran the OLD installer
# forever (live: 3.5.0-bind-data stopping on disk checks, never seeing
# newer fixes). Now --update pulls its repo before preflight/disk/build
# and re-execs the new installer if the version changed.
installer_version_of(){ grep -m1 '^VERSION=' "$1" 2>/dev/null | cut -d'"' -f2; }
self_update_first(){
  [ "$ACTION" = update ] || return 0
  [ "${PAI_SELF_UPDATED:-0}" = 1 ] && return 0
  if [ "$NO_PULL" = 1 ]; then
    warn "PAI_NO_PULL=1 / --no-pull: skipping self-pull, continuing with installer $VERSION."; return 0; fi
  local script_dir cand=""
  script_dir="$(cd "$(dirname "$0")" 2>/dev/null && pwd)"
  if [ -n "$script_dir" ] && [ -f "$script_dir/docker-compose.yml" ] && [ -d "$script_dir/.git" ]; then cand="$script_dir"
  elif [ -d "$INSTALL_DIR/.git" ]; then cand="$INSTALL_DIR"
  elif [ -n "$script_dir" ] && [ -f "$script_dir/docker-compose.yml" ]; then cand="$script_dir"
  else cand="$INSTALL_DIR"; fi
  if [ ! -d "$cand/.git" ]; then
    say "ℹ️  Not a git checkout ($cand) — skipping self-pull, continuing with installer $VERSION."; return 0; fi
  if ! have git; then warn "git not installed — skipping self-pull, continuing with installer $VERSION."; return 0; fi
  if [ "$DRY_RUN" = 1 ]; then
    say "[dry-run] self-update: git -C $cand pull --ff-only, re-exec new installer if version changed (before disk checks)"; return 0; fi
  if [ -n "$(git -C "$cand" status --porcelain --untracked-files=no 2>/dev/null)" ]; then
    warn "Local changes in $cand — NOT pulling, your edits are protected. Continuing with installer $VERSION (old code)."
    git -C "$cand" status --short --untracked-files=no 2>/dev/null | sed 's/^/   /'
    say "   To get the new installer: commit/stash those changes, then re-run the same --update command."
    return 0; fi
  local old_ver; old_ver="$(installer_version_of "$cand/install.sh")"
  say "⬇️  Self-update first: git pull in $cand (installer ${old_ver:-$VERSION})…"
  if ! git -C "$cand" pull --ff-only; then
    warn "git pull failed — continuing with installer $VERSION. Check network/repo access, then re-run the same command."; return 0; fi
  SELF_PULL_DONE=1; INSTALL_DIR="$cand"
  local new_ver; new_ver="$(installer_version_of "$cand/install.sh")"
  # Re-exec when the pulled installer is a different version, or when we
  # were piped via curl (no installer file of our own on disk).
  if [ -n "$new_ver" ] && { [ "$new_ver" != "$VERSION" ] || [ ! -f "$0" ]; }; then
    say "🔄 New installer $new_ver pulled — re-running it now (same command, nothing else to do)…"
    PAI_SELF_UPDATED=1 exec bash "$cand/install.sh" "${ORIGINAL_ARGS[@]}"
  fi
  say "✅ Installer already current ($VERSION)."
}


# ---------- data dir: bind mounts on the BIG partition ----------
# Named Docker volumes live under the Docker data-root — often the small
# root partition. qwen3:4b pull died at 97% writing the Ollama blob there
# (live 2026-12-16, app healthy) while /data had room. So app-data and
# ollama-data are BIND MOUNTS under $PAI_DATA_DIR, chosen on the largest
# writable partition (/data, install dir, $HOME). Images/build cache still
# use the Docker partition; models/chats use the data partition.
DATA_DIR=""; DATA_FREE_GB=-1; DATA_MOUNT=""
mount_of(){ df -Pk "$1" 2>/dev/null | awk 'NR==2{print $6}'; }
writable_ancestor(){ local p="$1"; while [ ! -d "$p" ]; do p="$(dirname "$p")"; done
  [ -w "$p" ] && echo "$p"; }
choose_data_dir(){
  if [ -n "${PAI_DATA_DIR:-}" ]; then DATA_DIR="$PAI_DATA_DIR"
  elif [ -f "$INSTALL_DIR/.env" ] && grep -q '^PAI_DATA_DIR=.\+' "$INSTALL_DIR/.env"; then
    DATA_DIR="$(grep -E '^PAI_DATA_DIR=' "$INSTALL_DIR/.env" | cut -d= -f2-)"
  else
    local cand anc free best_free=-1
    for cand in "$INSTALL_DIR/data" "/data/personalai-node-data" \
                "$HOME/personalai-node-data" "/data/home/personalai-node-data"; do
      anc="$(writable_ancestor "$cand")"; [ -z "$anc" ] && continue
      free="$(free_gb_of "$anc")"; [ -z "$free" ] && continue
      # strictly greater wins, so ties keep the install-dir candidate
      if [ "$free" -gt "$best_free" ]; then best_free="$free"; DATA_DIR="$cand"; fi
    done
    [ -z "$DATA_DIR" ] && DATA_DIR="$INSTALL_DIR/data"
  fi
  case "$DATA_DIR" in /*) :;; *) DATA_DIR="$INSTALL_DIR/${DATA_DIR#./}";; esac
  local anc; anc="$(writable_ancestor "$DATA_DIR")"
  if [ -n "${PAI_DATA_FREE_GB:-}" ]; then DATA_FREE_GB="$PAI_DATA_FREE_GB"
  elif [ -n "$anc" ]; then DATA_FREE_GB="$(free_gb_of "$anc")"; fi
  [ -n "$anc" ] && DATA_MOUNT="$(mount_of "$anc")"
  say "🗄️  Data dir (bind mounts, app+models): $DATA_DIR — free ${DATA_FREE_GB}GB on ${DATA_MOUNT:-?}"
  if [ "$DRY_RUN" = 1 ]; then
    say "[dry-run] mkdir -p $DATA_DIR/app-data $DATA_DIR/ollama-data"
  else
    mkdir -p "$DATA_DIR/app-data" "$DATA_DIR/ollama-data" \
      || die "Cannot create $DATA_DIR — set PAI_DATA_DIR to a writable path on a big partition and re-run."
  fi
  # Existing named volumes from pre-v3.5 installs hold chats/models/identity.
  if have docker && docker volume ls -q 2>/dev/null | grep -qE 'personalai-node_(app|ollama)-data'; then
    warn "Old named Docker volumes found (personalai-node_app-data / _ollama-data)."
    say "   New bind-mount data dir starts EMPTY unless you migrate first:"
    say "   docs/DISK-FULL-FIX.md → 'Migrate named volumes to bind mounts'"
    say "   (copy via temp container; never delete volumes until verified)."
  fi
}

# ---------- preflight ----------
OS_ID="unknown"; OS_FAMILY="unknown"; ARCH="$(uname -m)"; RAM_GB=0; DISK_GB=0; CPUS=1
preflight(){
  [ -r /etc/os-release ] && . /etc/os-release && OS_ID="${ID:-unknown}"
  case "$OS_ID" in ubuntu|debian|linuxmint|pop) OS_FAMILY=debian;;
    rhel|centos|fedora|rocky|almalinux|ol) OS_FAMILY=rhel;; *) OS_FAMILY=unknown;; esac
  RAM_GB=$(awk '/MemTotal/{printf "%d",$2/1048576}' /proc/meminfo 2>/dev/null || echo 0)
  DISK_GB=$(df -Pk "$HOME" 2>/dev/null | awk 'NR==2{printf "%d",$4/1048576}')
  CPUS=$(nproc 2>/dev/null || echo 1)
  say "🖥️  OS=$OS_ID ($OS_FAMILY) arch=$ARCH CPU=${CPUS} RAM=${RAM_GB}GB free-disk(home)=${DISK_GB}GB"
  disk_report; docker_disk_check
  [ "$OS_FAMILY" = unknown ] && warn "Untested distro — Docker install may need manual steps (docs.docker.com)."
  [ "$RAM_GB" -lt 4 ] && warn "RAM <4GB: use cloud models only, or qwen3:1.7b."
  [ "$DISK_GB" -lt 15 ] && warn "Free disk <15GB: models + Docker images may not fit."
  if [ "$DISK_GB" -lt 6 ] && [ "$DRY_RUN" != 1 ] && [ "${PAI_FORCE:-0}" != 1 ]; then
    compute_docker_move_target
    local _reason; _reason="$(docker_move_decision)"
    if [ $? -eq 0 ]; then
      warn "Only ${DISK_GB}GB free on home partition, but Docker can auto-move: $_reason. Continuing — relocation runs before build."
    else
      die "Only ${DISK_GB}GB free disk — not enough for Docker + Ollama + a model. Free space first: df -h ; docker builder prune -af ; then re-run (or PAI_FORCE=1 to override)."
    fi
  fi
  [ "$(id -u)" -ne 0 ] && ! have sudo && die "Need root or sudo to install Docker."
  case "$ARCH" in aarch64|arm64) say "   ARM detected (Oracle Ampere OK — Ollama + app support ARM).";; esac
}

# ---------- install Docker + tools ----------
install_deps(){
  local need=""
  have git || need="$need git"; have curl || need="$need curl"; have jq || need="$need jq"
  if [ -n "$need" ]; then say "📦 Installing:$need"
    if [ "$OS_FAMILY" = debian ]; then run $SUDO apt-get update -qq; run $SUDO apt-get install -y -qq $need ca-certificates
    elif [ "$OS_FAMILY" = rhel ]; then run $SUDO dnf install -y -q $need ca-certificates
    else warn "Install manually:$need"; fi; fi
  if have docker && docker compose version >/dev/null 2>&1; then say "🐳 Docker + Compose already installed."
  else say "🐳 Installing Docker Engine + Compose plugin (official repo)…"
    if [ "$DRY_RUN" = 1 ]; then say "[dry-run] install docker via get.docker.com / distro repo"
    elif [ "$OS_FAMILY" = debian ] || [ "$OS_FAMILY" = rhel ]; then
      curl -fsSL https://get.docker.com | $SUDO sh || die "Docker install failed — see docs.docker.com/engine/install"
    else die "Unsupported distro for auto Docker install — install Docker manually, re-run."; fi
    [ "$(id -u)" -ne 0 ] && run $SUDO usermod -aG docker "$USER" || true
  fi
  # v3.11.1: Docker must start on boot/reboot even if it was already
  # installed (previously only enabled on fresh Docker install, so a
  # rebooted VM stayed offline until someone started Docker by hand).
  if [ "$DRY_RUN" = 0 ]; then run $SUDO systemctl enable --now docker 2>/dev/null || true; fi
  # log rotation + timezone (gaps Kyaw didn't ask, good defaults)
  if [ "$DRY_RUN" = 0 ] && [ ! -f /etc/docker/daemon.json ]; then
    printf '{"log-driver":"json-file","log-opts":{"max-size":"10m","max-file":"3"}}\n' | $SUDO tee /etc/docker/daemon.json >/dev/null 2>&1 || true
    $SUDO systemctl restart docker 2>/dev/null || true; fi
  run $SUDO timedatectl set-timezone "${PAI_TIMEZONE:-Asia/Yangon}" 2>/dev/null || true
}
offer_swap(){
  [ "$NONINTERACTIVE" = 1 ] && [ "${PAI_SWAP:-0}" != 1 ] && return
  [ "$RAM_GB" -gt 8 ] && return
  [ "$(awk '/SwapTotal/{print $2}' /proc/meminfo)" -gt 0 ] && return
  if ask_yes "RAM ${RAM_GB}GB and no swap — create 4GB swap file (helps model loading)?" y; then
    run $SUDO fallocate -l 4G /swapfile; run $SUDO chmod 600 /swapfile
    run $SUDO mkswap /swapfile; run $SUDO swapon /swapfile
    [ "$DRY_RUN" = 0 ] && grep -q swapfile /etc/fstab || echo '/swapfile none swap sw 0 0' | $SUDO tee -a /etc/fstab >/dev/null
  fi; }

# ---------- get code from GitHub ----------
fetch_code(){
  if [ -f "$(dirname "$0")/docker-compose.yml" ] && [ -f "$(dirname "$0")/src/server.js" ]; then
    INSTALL_DIR="$(cd "$(dirname "$0")" && pwd)"; say "📁 Using local node folder: $INSTALL_DIR"; return; fi
  if [ -f "$INSTALL_DIR/docker-compose.yml" ] && [ ! -d "$INSTALL_DIR/.git" ]; then
    say "📁 Using existing node folder (not a git checkout): $INSTALL_DIR"; return; fi
  if [ "$SELF_PULL_DONE" = 1 ] && [ -f "$INSTALL_DIR/docker-compose.yml" ]; then
    say "📁 Node folder (already self-pulled): $INSTALL_DIR"; return; fi
  if [ -d "$INSTALL_DIR/.git" ]; then
    if [ "$NO_PULL" = 1 ]; then
      warn "PAI_NO_PULL=1 / --no-pull: skipping git pull in $INSTALL_DIR (local code kept as-is)."
    elif [ -n "$(git -C "$INSTALL_DIR" status --porcelain 2>/dev/null)" ]; then
      # A local fix (e.g. sed removing a bad flag) must never be silently
      # overwritten by pulling an older GitHub copy over it.
      warn "Local changes in $INSTALL_DIR — skipping git pull to protect them."
      git -C "$INSTALL_DIR" status --short 2>/dev/null | sed 's/^/   /'
      say "   To update from GitHub anyway: commit/stash those changes, or delete the folder and re-run."
      say "   To silence this: PAI_NO_PULL=1 ./install.sh"
    else say "⬇️  Updating code in $INSTALL_DIR"
      run git -C "$INSTALL_DIR" pull --ff-only || warn "git pull failed — keeping existing code."; fi
  elif have git; then say "⬇️  Cloning $REPO (branch $BRANCH) → $INSTALL_DIR"
    if [ "$DRY_RUN" = 1 ]; then say "[dry-run] git clone --depth 1 -b $BRANCH $REPO $INSTALL_DIR"
    else git clone --depth 1 -b "$BRANCH" "$REPO" "$INSTALL_DIR" 2>/dev/null \
      || { warn "Clone failed (repo not uploaded yet / network?)."
           if [ -n "${PAI_RELEASE_ZIP_URL:-}" ]; then mkdir -p "$INSTALL_DIR"
             curl -fsSL "$PAI_RELEASE_ZIP_URL" -o /tmp/personalai-node.zip && (cd "$INSTALL_DIR" && unzip -oq /tmp/personalai-node.zip)
           else die "Create/upload the public PersonalAI-Node repo first (see START-HERE in the pack), or set PAI_RELEASE_ZIP_URL, or copy repo contents here and re-run ./install.sh"; fi; }; fi
  fi
  # repo layout: files at root (legacy node/ subfolder also supported)
  [ -f "$INSTALL_DIR/node/docker-compose.yml" ] && INSTALL_DIR="$INSTALL_DIR/node"
  [ "$DRY_RUN" = 0 ] && [ ! -f "$INSTALL_DIR/docker-compose.yml" ] && die "docker-compose.yml not found in $INSTALL_DIR — check PersonalAI-Node repo layout (files at root)."
  say "📁 Node folder: $INSTALL_DIR"
}

# ---------- build mode: slim vs full (Playwright) ----------
# Full image = Playwright/Chromium base (~2GB+ extracted, big build cache).
# On a 20GiB InstaBox that build dies with "no space left on device"
# (hit live 2026-12-16), so auto-select slim there / on small disks/RAM.
PAI_BASE_IMAGE=""; PAI_INSTALL_BROWSER=""; BUILD_MODE=""; MODEL_TOTAL_GB=0
set_slim(){ BUILD_MODE="slim (no bundled Chromium)"
  PAI_BASE_IMAGE="node:22-bookworm-slim"; PAI_INSTALL_BROWSER=0; }
set_full(){ BUILD_MODE="full (Playwright/Chromium browser tools)"
  PAI_BASE_IMAGE="mcr.microsoft.com/playwright:v1.49.0-noble"; PAI_INSTALL_BROWSER=1; }
BROWSER_PROFILE=0
choose_build_mode(){
  # SLIM IS THE DEFAULT FOR EVERY INSTALL (even 60GB+): the Docker
  # partition can still be small, and Chromium must never block the app.
  # Browser tools = separate optional "browser" compose profile service.
  # Bundled Chromium in the app image only if PAI_BUNDLED_BROWSER=1.
  if [ "${PAI_BUNDLED_BROWSER:-0}" = 1 ]; then
    set_full; BROWSER_PROFILE=0
    [ "$DOCKER_FREE_GB" -ge 0 ] && [ "$DOCKER_FREE_GB" -lt 25 ] && \
      warn "Bundled Chromium forced with only ${DOCKER_FREE_GB}GB free on Docker partition — build may fail 'no space left'. Slim + browser profile is recommended."
    say "🧱 Build: $BUILD_MODE (PAI_BUNDLED_BROWSER=1, opt-in)"; return
  fi
  set_slim
  case "${PAI_BROWSER:-auto}" in
    1) BROWSER_PROFILE=1;;
    0) BROWSER_PROFILE=0;;
    *) # auto: ask only when Docker partition clearly has room
       if [ "$NONINTERACTIVE" != 1 ] && [ "$DOCKER_FREE_GB" -ge 25 ] && [ "$NODE_KIND" != instabox ]; then
         ask_yes "Add browser/screenshot tools as separate service (extra ~2GB image, main app unaffected)?" n \
           && BROWSER_PROFILE=1 || BROWSER_PROFILE=0
       else BROWSER_PROFILE=0; fi;;
  esac
  if [ "$BROWSER_PROFILE" = 1 ]; then
    [ "$DOCKER_FREE_GB" -ge 0 ] && [ "$DOCKER_FREE_GB" -lt 15 ] && \
      warn "Browser service image may not fit Docker partition (${DOCKER_FREE_GB}GB free) — main app will still install; start browser later after freeing/moving Docker data-root."
    say "🧱 Build: $BUILD_MODE + separate browser profile service (BROWSER_WS_ENDPOINT=ws://browser:3000/)"
  else
    say "🧱 Build: $BUILD_MODE — default for all installs (kind=$NODE_KIND, docker-free=${DOCKER_FREE_GB}GB, RAM=${RAM_GB}GB)."
    say "   Browser jobs later: docker compose --profile browser up -d + BROWSER_WS_ENDPOINT=ws://browser:3000/ (docs/DISK-FULL-FIX.md)."
  fi
}
check_disk_for_build(){
  # v3.11.2: if the Docker partition is nearly full and a big partition
  # exists, move Docker there first (same run), then judge the budgets.
  maybe_relocate_docker || true
  # Two partitions, two budgets (v3.5 bind mounts):
  #  - Docker partition: images + build cache (Ollama image ~3GB, app
  #    slim ~1 / full ~5 incl. cache, +1GB headroom). NO models here.
  #  - Data partition ($PAI_DATA_DIR): chosen models + app data + 2GB
  #    headroom (Ollama needs temp space while pulling a blob).
  local app_gb=1; [ "$PAI_INSTALL_BROWSER" = 1 ] && app_gb=5
  local docker_need=$((3+app_gb+1))
  local data_need; data_need=$(awk "BEGIN{printf \"%d\", $MODEL_TOTAL_GB+2+0.99}")
  [ -z "$DATA_DIR" ] && choose_data_dir
  say "💾 Disk check: images need ~${docker_need}GB on docker-partition (free ${DOCKER_FREE_GB}GB); models+data need ~${data_need}GB on data-partition ${DATA_MOUNT:-?} (free ${DATA_FREE_GB}GB, dir $DATA_DIR)."
  local fail=0
  if [ "$DOCKER_FREE_GB" -ge 0 ] && [ "$DOCKER_FREE_GB" -lt "$docker_need" ]; then
    warn "Docker partition too small for images (${DOCKER_FREE_GB}GB free < ${docker_need}GB)."
    say "   Recover: docker builder prune -af  # build cache only, keeps data/models"
    say "   Auto-move to /data/docker needs /data >=10GB free + consent (PAI_AUTO_DOCKER_MOVE=1) — docs/DISK-FULL-FIX.md."
    fail=1
  fi
  if [ "$DATA_FREE_GB" -ge 0 ] && [ "$DATA_FREE_GB" -lt "$data_need" ]; then
    warn "Data partition too small for chosen models (${DATA_FREE_GB}GB free < ${data_need}GB at $DATA_DIR)."
    say "   Pick fewer/smaller models, free space, or point PAI_DATA_DIR at a bigger partition."
    fail=1
  fi
  if [ "$fail" = 1 ] && [ "$DRY_RUN" != 1 ] && [ "${PAI_FORCE:-0}" != 1 ]; then
    die "Stopping before the disk fills. Fix above, then re-run (PAI_FORCE=1 overrides)."
  fi
}

# ---------- wizard ----------
NODE_ID=""; NODE_NAME=""; NODE_KIND=""; WORKER_URL=""; PAIRING=""; ACCESS=""; IDLE=""
CHOSEN_MODELS=""; HF_GGUF_URL=""; HF_MODEL_NAME=""
wizard(){
  say ""; say "🧙 PersonalAI Node setup — Enter accepts [default]."
  NODE_KIND="${PAI_NODE_KIND:-}"; ask NODE_KIND "Node kind (proxmox/instabox/oracle/vps/laptop/other)" "proxmox"
  NODE_NAME="${PAI_NODE_NAME:-}"; ask NODE_NAME "Node name" "PersonalAI $NODE_KIND"
  NODE_ID="${PAI_NODE_ID:-}"; ask NODE_ID "Node ID (unique slug, e.g. proxmox-1)" "$(slugify "$NODE_KIND-1")"
  NODE_ID="$(slugify "$NODE_ID")"
  case "$NODE_KIND" in instabox) IDLE=10;; *) IDLE=0;; esac
  IDLE="${PAI_IDLE_STOP_MINUTES:-$IDLE}"
  WORKER_URL="${PAI_WORKER_URL:-}"; ask WORKER_URL "Private Worker URL, e.g. https://your-worker.example.workers.dev (blank = standalone, no Fleet)" ""
  if [ -n "$WORKER_URL" ]; then PAIRING="${PAI_PAIRING_SECRET:-}"
    ask_secret PAIRING "NODE_PAIRING_SECRET (same as Cloudflare secret)"
    [ -z "$PAIRING" ] && warn "No pairing secret — Fleet bridge disabled until set in .env."; fi
  ACCESS="${PAI_ACCESS:-}"
  say "Access to Node web UI: 1) localhost only (safest)  2) LAN  3) Twingate  4) Tailscale"
  [ "$NODE_KIND" = instabox ] && say "   InstaBox: choose 1 — Fleet bridge needs NO inbound access."
  local a=""; [ -z "$ACCESS" ] && { ask a "Choose access" "1"
    case "$a" in 2) ACCESS=lan;; 3) ACCESS=twingate;; 4) ACCESS=tailscale;; *) ACCESS=localhost;; esac; }
  if [ "$ACCESS" = twingate ]; then
    say "   Twingate Admin → Remote Network → Connector (Docker): copy values."
    ask TWINGATE_NETWORK "TWINGATE_NETWORK" ""; ask_secret TWINGATE_ACCESS_TOKEN "TWINGATE_ACCESS_TOKEN"
    ask_secret TWINGATE_REFRESH_TOKEN "TWINGATE_REFRESH_TOKEN"
    say "   Then add Twingate Resource: personalai-app, port 8787, TCP."; fi
  if [ "$ACCESS" = tailscale ]; then
    warn "Tailscale is blocked in Myanmar — Twingate recommended there."
    ask_secret TS_AUTHKEY "Tailscale auth key (tskey-…)"; fi
  TELEGRAM_BOT_TOKEN="${TELEGRAM_BOT_TOKEN:-}"; TELEGRAM_CHAT_ID="${TELEGRAM_CHAT_ID:-}"
  if [ "$NONINTERACTIVE" != 1 ] && ask_yes "Configure Telegram delivery now (optional)?" n; then
    ask_secret TELEGRAM_BOT_TOKEN "Telegram bot token"; ask TELEGRAM_CHAT_ID "Telegram chat ID" ""; fi
  choose_build_mode
  choose_models
  check_disk_for_build
}
DOWNLOAD_MODELS=0
choose_models(){
  local rec; rec="$(recommend_for_ram "$RAM_GB")"
  say ""; say "🤖 Models — your RAM ${RAM_GB}GB → recommended main: $rec"
  say "   ⏩ FAST PATH: press Enter to SKIP model download. Web opens first;"
  say "      import/pull later in web UI → Models (⬆ Export / 📦 Import tar/zip/GGUF, or Pull)."
  # Default SKIP: only download when explicitly asked / PAI_MODELS set.
  if [ -n "${PAI_MODELS:-}" ] && [ "${PAI_DOWNLOAD_MODELS:-1}" = 1 ]; then DOWNLOAD_MODELS=1
  elif [ "$NONINTERACTIVE" = 1 ]; then DOWNLOAD_MODELS=0
  elif ask_yes "Download model now? (No = skip, import later after web opens)" n; then DOWNLOAD_MODELS=1
  else DOWNLOAD_MODELS=0; fi
  if [ "$DOWNLOAD_MODELS" != 1 ]; then
    CHOSEN_MODELS=""; HF_GGUF_URL=""; MODEL_TOTAL_GB=0
    say "   ⏭️  Model download skipped — cloud-only for now. After web opens:"
    say "      Models → 📦 Import (tar/zip/GGUF/URL) or Pull $rec when ready."
    return; fi
  say "   Tip: main chat + coder + vision/OCR + embed. One model loads at a time."
  print_model_table
  if [ -n "${PAI_MODELS:-}" ]; then CHOSEN_MODELS="$PAI_MODELS"
  elif [ "$NONINTERACTIVE" = 1 ]; then
    [ "$rec" = none-cloud-only ] && CHOSEN_MODELS="" || CHOSEN_MODELS="$rec,nomic-embed-text"
  else local sel=""; ask sel "Choose numbers/names comma-separated (e.g. 2,6,15,19)" ""
    if [ -z "$sel" ]; then [ "$rec" = none-cloud-only ] && CHOSEN_MODELS="" || CHOSEN_MODELS="$rec,nomic-embed-text"
    elif [ "$sel" = 0 ]; then CHOSEN_MODELS=""
    else local item; IFS=',' read -ra items <<<"$sel"
      for item in "${items[@]}"; do item="$(echo "$item" | tr -d ' ')"
        case "$item" in
          c) local cm=""; ask cm "Custom Ollama model name" ""; [ -n "$cm" ] && CHOSEN_MODELS="$CHOSEN_MODELS,$cm";;
          h) ask HF_GGUF_URL "HuggingFace GGUF direct URL" ""; ask HF_MODEL_NAME "Name for it" "hf-custom";;
          ''|*[!0-9]*) CHOSEN_MODELS="$CHOSEN_MODELS,$item";;
          *) [ "$item" -ge 1 ] && [ "$item" -le "${#MODELS[@]}" ] && CHOSEN_MODELS="$CHOSEN_MODELS,${MODELS[$((item-1))]%%|*}" || warn "Ignore invalid choice $item";;
        esac; done
      CHOSEN_MODELS="${CHOSEN_MODELS#,}"; fi; fi
  # efficiency / fit warnings
  local total=0 m ram; MODEL_TOTAL_GB=0
  IFS=',' read -ra ms <<<"$CHOSEN_MODELS"
  for m in "${ms[@]}"; do [ -z "$m" ] && continue
    ram="$(model_field "$m" 3)"; [ "$ram" != "?" ] && [ "$ram" -gt "$RAM_GB" ] && \
      warn "$m wants ~${ram}GB RAM, you have ${RAM_GB}GB — will be slow/swap or fail."
    local sz; sz="$(model_field "$m" 2)"; [ "$sz" != "?" ] && total=$(awk "BEGIN{print $total+$sz}"); done
  MODEL_TOTAL_GB="$total"
  say "   Chosen: ${CHOSEN_MODELS:-none (cloud only)}  (~${total}GB download into $DATA_DIR, free there ${DATA_FREE_GB}GB)"
  [ "$DATA_FREE_GB" -ge 0 ] && [ "$(awk "BEGIN{print ($total>$DATA_FREE_GB-2)}")" = 1 ] && warn "Models may exceed free space on data partition — reduce selection."
}

# ---------- .env + compose override ----------
write_env(){
  local env="$INSTALL_DIR/.env"
  if [ "$DRY_RUN" = 1 ]; then say "[dry-run] write $env (chmod 600, secrets hidden, PAI_DATA_DIR=$DATA_DIR PAI_BASE_IMAGE=$PAI_BASE_IMAGE PAI_INSTALL_BROWSER=$PAI_INSTALL_BROWSER) + docker-compose.override.yml access=$ACCESS"; return; fi
  [ -f "$env" ] && cp "$env" "$env.bak.$(date +%Y%m%d%H%M%S)"
  umask 077
  cat > "$env" <<EOF
APP_PORT=8787
NODE_ID=$NODE_ID
NODE_NAME=$NODE_NAME
NODE_KIND=$NODE_KIND
WORKER_URL=$WORKER_URL
NODE_PAIRING_SECRET=$PAIRING
NODE_IDLE_STOP_MINUTES=$IDLE
TWINGATE_NETWORK=${TWINGATE_NETWORK:-}
TWINGATE_ACCESS_TOKEN=${TWINGATE_ACCESS_TOKEN:-}
TWINGATE_REFRESH_TOKEN=${TWINGATE_REFRESH_TOKEN:-}
TS_AUTHKEY=${TS_AUTHKEY:-}
TELEGRAM_BOT_TOKEN=${TELEGRAM_BOT_TOKEN:-}
TELEGRAM_CHAT_ID=${TELEGRAM_CHAT_ID:-}
PAI_DATA_DIR=$DATA_DIR
PAI_BASE_IMAGE=$PAI_BASE_IMAGE
PAI_INSTALL_BROWSER=$PAI_INSTALL_BROWSER
BROWSER_WS_ENDPOINT=$([ "$BROWSER_PROFILE" = 1 ] && echo "ws://browser:3000/" || echo "")
# Local chat speed (v3.8.0): streaming + think off for qwen3 + warm-up.
# Timeout 900000 (15 min): the old 300000 killed long replies at 300s
# even while tokens were flowing. Token progress extends the deadline;
# only 120s with NO token (STALL) errors.
OLLAMA_THINK=false
OLLAMA_TIMEOUT_MS=900000
OLLAMA_STALL_TIMEOUT_MS=120000
OLLAMA_NUM_PREDICT=1024
OLLAMA_NUM_CTX=4096
OLLAMA_KEEP_ALIVE=30m
OLLAMA_WARMUP=1
OLLAMA_WARMUP_MODEL=
CHAT_HISTORY_MAX_MESSAGES=24
# Infra Check (v3.10.0, optional): NAS/printer/UniFi/firewall/Proxmox/
# speedtest screenshot checks. Fill values HERE only (this .env is
# chmod 600, never commit/share it). Empty = target off.
# Guide: docs/INFRA-CHECK.md
INFRA_NAS_URL=
INFRA_NAS_USERNAME=
INFRA_NAS_PASSWORD=
INFRA_PRINTER_URL=
INFRA_PRINTER_USERNAME=
INFRA_PRINTER_PASSWORD=
INFRA_UNIFI_URL=
INFRA_UNIFI_USERNAME=
INFRA_UNIFI_PASSWORD=
INFRA_FIREWALL_URL=
INFRA_FIREWALL_USERNAME=
INFRA_FIREWALL_PASSWORD=
INFRA_PROXMOX_URL=
INFRA_PROXMOX_USERNAME=
INFRA_PROXMOX_PASSWORD=
INFRA_SPEEDTEST_URL=
INFRA_CHECK_DAILY_TIME=
INFRA_CHECK_DAILY_TARGETS=
EOF
  chmod 600 "$env"
  local ov="$INSTALL_DIR/docker-compose.override.yml"
  case "$ACCESS" in
    lan) cat > "$ov" <<'EOF'
# LAN access (trusted network only — never port-forward 8787 to internet)
services:
  app:
    ports: !override
      - "${APP_PORT:-8787}:8787"
EOF
      ;;
    *) rm -f "$ov";; # localhost/twingate/tailscale keep 127.0.0.1 binding
  esac
  say "🔐 .env written (chmod 600). Secrets never printed."
}
compose(){ (cd "$INSTALL_DIR" && docker compose "$@"); }
start_stack(){
  COMPOSE_VERSION="$(compose_version)"
  say "🐳 Docker Compose $COMPOSE_VERSION (flags probed for compatibility)"
  local profiles=""
  if compose_supports up "--profile"; then
    [ "$ACCESS" = twingate ] && profiles="$profiles --profile twingate"
    [ "$ACCESS" = tailscale ] && profiles="$profiles --profile tailscale"
    [ "${BROWSER_PROFILE:-0}" = 1 ] && profiles="$profiles --profile browser"
  elif [ "$ACCESS" = twingate ] || [ "$ACCESS" = tailscale ] || [ "${BROWSER_PROFILE:-0}" = 1 ]; then
    warn "This Compose ($COMPOSE_VERSION) has no --profile support — optional services skipped; main app still installs. Upgrade Compose for Twingate/Tailscale/browser services."
  fi
  local pull_args=""
  compose_supports pull "--ignore-buildable" && pull_args="--ignore-buildable"
  say "🚀 Building + starting stack — $BUILD_MODE…"
  say "💾 Before build: docker-partition free=${DOCKER_FREE_GB}GB ($DOCKER_ROOT)"
  if [ "$DRY_RUN" = 1 ]; then
    say "[dry-run] docker builder prune -af (default NO, 10s timeout; PAI_PRUNE_CACHE=1 auto)"
    say "[dry-run] docker compose $profiles pull $pull_args || true"
    say "[dry-run] BUILDKIT_PROGRESS=plain docker compose $profiles up -d --build  # BASE_IMAGE=$PAI_BASE_IMAGE INSTALL_BROWSER=$PAI_INSTALL_BROWSER"
    say "[dry-run] on 'no space left': auto-retry slim (node:22-bookworm-slim, INSTALL_BROWSER=0, no browser profile)"
    return; fi
  if [ "${PAI_PRUNE_CACHE:-0}" = 1 ] || { [ "$NONINTERACTIVE" != 1 ] && ask_yes_timeout "Prune Docker build cache before building (frees space, keeps volumes/models)?" n 10; }; then
    docker builder prune -af >/dev/null 2>&1 || true; say "🧹 Build cache pruned."
    docker_disk_check
  fi
  compose $profiles pull $pull_args >/dev/null 2>&1 || true
  local log; log="$(mktemp)"
  if BUILDKIT_PROGRESS=plain compose $profiles up -d --build 2>&1 | tee "$log"; then
    rm -f "$log"
  elif grep -qiE 'no space left|not enough space|disk quota' "$log"; then
    warn "Build hit 'no space left' — auto-retrying SLIM (no Chromium, no browser profile)…"
    docker builder prune -af >/dev/null 2>&1 || true
    set_slim; BROWSER_PROFILE=0
    if [ -f "$INSTALL_DIR/.env" ]; then
      sed -i 's|^PAI_BASE_IMAGE=.*|PAI_BASE_IMAGE=node:22-bookworm-slim|; s|^PAI_INSTALL_BROWSER=.*|PAI_INSTALL_BROWSER=0|; s|^BROWSER_WS_ENDPOINT=.*|BROWSER_WS_ENDPOINT=|' "$INSTALL_DIR/.env" || true
    fi
    profiles=""
    if compose_supports up "--profile"; then
      [ "$ACCESS" = twingate ] && profiles="--profile twingate"
      [ "$ACCESS" = tailscale ] && profiles="--profile tailscale"; fi
    BUILDKIT_PROGRESS=plain compose $profiles up -d --build \
      || { rm -f "$log"; disk_report; docker_disk_check; die "Slim retry also failed — see docs/DISK-FULL-FIX.md (move Docker data-root to /data/docker), then re-run ./install.sh"; }
    rm -f "$log"; say "✅ Slim retry succeeded. Add browser later: docker compose --profile browser up -d"
  else
    rm -f "$log"; die "Stack failed — check: cd $INSTALL_DIR && docker compose logs ; disk: df -h; df -i; docker system df (docs/DISK-FULL-FIX.md)"
  fi
  docker_disk_check; say "💾 After build: docker-partition free=${DOCKER_FREE_GB}GB"
  say "⏳ Waiting health…"; local i
  for i in $(seq 1 60); do curl -fsS http://127.0.0.1:8787/health >/dev/null 2>&1 && { say "✅ App healthy."; return; }; sleep 5; done
  warn "Health not confirmed in 5 min — check docker compose logs app"
}
pull_models(){
  [ -z "$CHOSEN_MODELS" ] && [ -z "$HF_GGUF_URL" ] && { say "🤖 No local model downloaded — web is open; import/pull later in Models page (📦 Import tar/zip/GGUF or Pull)."; return; }
  # Background pull: web/health already up, download must not block it.
  local log="$INSTALL_DIR/model-pull.log"
  if [ "$DRY_RUN" = 1 ]; then
    say "[dry-run] background model pull -> $log (web opens immediately, not blocking health)"
    local m; IFS=',' read -ra ms <<<"$CHOSEN_MODELS"
    for m in "${ms[@]}"; do [ -n "$m" ] && say "[dry-run] nohup docker exec personalai-ollama ollama pull $m >> $log 2>&1 &"; done
    [ -n "$HF_GGUF_URL" ] && say "[dry-run] background GGUF import $HF_MODEL_NAME >> $log"
    return; fi
  say "⬇️  Downloading models in BACKGROUND: $CHOSEN_MODELS"
  say "   Web UI is already open — do not wait here. Progress: tail -f $log"
  (
    IFS=',' read -ra ms <<<"$CHOSEN_MODELS"
    for m in "${ms[@]}"; do [ -z "$m" ] && continue
      echo "[$(date '+%F %T')] Pulling $m …"
      docker exec personalai-ollama ollama pull "$m" \
        && echo "[$(date '+%F %T')] ✅ $m ready" \
        || echo "[$(date '+%F %T')] ⚠️ Pull $m failed — retry in Models page / check df -h $DATA_DIR"
    done
    if [ -n "$HF_GGUF_URL" ]; then
      echo "[$(date '+%F %T')] Importing HuggingFace GGUF as $HF_MODEL_NAME …"
      mkdir -p "$INSTALL_DIR/models"
      curl -fL "$HF_GGUF_URL" -o "$INSTALL_DIR/models/custom.gguf" \
        && docker cp "$INSTALL_DIR/models/custom.gguf" personalai-ollama:/tmp/custom.gguf \
        && printf 'FROM /tmp/custom.gguf\n' | docker exec -i personalai-ollama sh -c 'cat > /tmp/Modelfile && ollama create '"$HF_MODEL_NAME"' -f /tmp/Modelfile' \
        && echo "[$(date '+%F %T')] ✅ $HF_MODEL_NAME ready" \
        || echo "[$(date '+%F %T')] ⚠️ GGUF import failed — check direct .gguf URL"
    fi
    echo "[$(date '+%F %T')] Model download finished."
  ) >>"$log" 2>&1 &
  say "   Background PID $! — Models page shows model when ready."
}
verify_fleet(){
  [ -z "$WORKER_URL" ] || [ -z "$PAIRING" ] && return
  say "📡 Fleet: node polls Worker outbound (no inbound ports/Twingate needed)."
  [ "$DRY_RUN" = 1 ] && { say "[dry-run] check app logs for bridge heartbeat"; return; }
  sleep 8; if compose logs --tail=50 app 2>/dev/null | grep -qiE 'bridge|heartbeat|fleet|node.*online'; then
    say "✅ Bridge activity in logs — check Worker Overview → Fleet for '$NODE_ID'."
  else warn "No bridge log yet — check Worker Overview Fleet + docker compose logs app (secret must match Cloudflare)."; fi
}
summary(){
  local ip; ip="$(hostname -I 2>/dev/null | awk '{print $1}')"
  say ""; say "🎉 PersonalAI Node ready — $NODE_NAME ($NODE_ID, $NODE_KIND)"
  case "$ACCESS" in
    lan) say "   Web UI: http://${ip:-VM-IP}:8787 (trusted LAN only)";;
    twingate) say "   Web UI: http://personalai-app:8787 (Twingate app ON)";;
    tailscale) say "   Web UI: http://personalai-node:8787 (tailnet)";;
    *) say "   Web UI: http://127.0.0.1:8787 (on this machine)";;
  esac
  say "   Models: ${CHOSEN_MODELS:-none yet — import/pull in Models page} | Build: $BUILD_MODE | Idle stop: ${IDLE} min | Folder: $INSTALL_DIR"
  [ -n "$CHOSEN_MODELS" ] && say "   Model download running in background: tail -f $INSTALL_DIR/model-pull.log"
  say "   Next: open UI → create owner → add cloud key (optional) → Worker Fleet check."
  [ "$NODE_KIND" = instabox ] && say "   InstaBox: take a SNAPSHOT now so model+setup survive; machine auto-pauses idle (legit)."
  say "   Update:  cd $INSTALL_DIR && ./install.sh --update"
  say "   Data:    $DATA_DIR (bind mounts — back up this folder; models in ollama-data/)"
  say "   Backup:  tar czf app-data-backup.tgz -C \"$DATA_DIR\" app-data"
  say "   Remove:  ./install.sh --uninstall   (data kept in $DATA_DIR; --purge deletes it after confirm)"
  say "   Firewall: no inbound port needed for Fleet. Never port-forward 8787."
}
do_uninstall(){
  fetch_code 2>/dev/null || true
  choose_data_dir
  if [ "$PURGE" = 1 ]; then ask_yes "DELETE all Node data in $DATA_DIR (chats/models)?" n || die "Cancelled."
    run compose down -v
    case "$DATA_DIR" in /|/data|"$HOME"|"$INSTALL_DIR") die "Refusing to delete unsafe PAI_DATA_DIR=$DATA_DIR — remove manually.";;
      *) run rm -rf "$DATA_DIR";; esac
  else run compose down; say "Data kept in $DATA_DIR (bind mounts)."; fi
  say "Uninstalled. Folder kept at $INSTALL_DIR"; }
main(){
  say "=== PersonalAI Node installer $VERSION ==="
  [ "$SELF_TEST" = 1 ] && { self_test; return $?; }
  self_update_first   # --update: pull + re-exec BEFORE disk checks/build
  preflight
  [ "$ACTION" = uninstall ] && { do_uninstall; return; }
  install_deps; offer_swap; fetch_code
  if [ "$ACTION" = update ] && [ -f "$INSTALL_DIR/.env" ]; then
    say "🔄 Update mode: keeping .env/data, rebuilding…"
    ACCESS="${PAI_ACCESS:-localhost}"; CHOSEN_MODELS="${PAI_MODELS:-}"
    NODE_KIND="$(grep -E '^NODE_KIND=' "$INSTALL_DIR/.env" | cut -d= -f2-)"
    PAI_BASE_IMAGE="$(grep -E '^PAI_BASE_IMAGE=' "$INSTALL_DIR/.env" | cut -d= -f2-)"
    PAI_INSTALL_BROWSER="$(grep -E '^PAI_INSTALL_BROWSER=' "$INSTALL_DIR/.env" | cut -d= -f2-)"
    if [ -z "$PAI_BASE_IMAGE" ] || [ -z "$PAI_INSTALL_BROWSER" ]; then
      choose_build_mode
      printf 'PAI_BASE_IMAGE=%s\nPAI_INSTALL_BROWSER=%s\n' "$PAI_BASE_IMAGE" "$PAI_INSTALL_BROWSER" >> "$INSTALL_DIR/.env"
      say "   Added build settings to .env (was missing — old installs defaulted to the big Playwright image)."
    else
      [ "$PAI_INSTALL_BROWSER" = 1 ] && BUILD_MODE="full (Playwright/Chromium browser tools)" || BUILD_MODE="slim (no bundled Chromium)"
      say "🧱 Build: $BUILD_MODE (from .env)"
    fi
    choose_data_dir
    grep -q '^PAI_DATA_DIR=' "$INSTALL_DIR/.env" || { printf 'PAI_DATA_DIR=%s\n' "$DATA_DIR" >> "$INSTALL_DIR/.env"
      say "   Added PAI_DATA_DIR=$DATA_DIR to .env (v3.5 bind mounts; migrate old named volumes per docs/DISK-FULL-FIX.md if you had chats/models)."; }
    # v3.8.0: backfill the 300s-timeout root cause in old .env files.
    # Exactly 300000 was the old installer default -> upgrade to
    # 900000; missing -> add 900000. Any other explicit value is kept.
    if grep -q '^OLLAMA_TIMEOUT_MS=300000[[:space:]]*$' "$INSTALL_DIR/.env"; then
      sed -i 's|^OLLAMA_TIMEOUT_MS=300000[[:space:]]*$|OLLAMA_TIMEOUT_MS=900000|' "$INSTALL_DIR/.env"
      say "   Upgraded OLLAMA_TIMEOUT_MS 300000 -> 900000 in .env (v3.8.0: long replies no longer die at 300s; token progress extends the deadline)."
    elif ! grep -q '^OLLAMA_TIMEOUT_MS=' "$INSTALL_DIR/.env"; then
      printf 'OLLAMA_TIMEOUT_MS=900000\n' >> "$INSTALL_DIR/.env"
      say "   Added OLLAMA_TIMEOUT_MS=900000 to .env (v3.8.0 long-reply timeout fix)."
    fi
    # v3.10.0: backfill empty Infra Check placeholders (values stay
    # owner-filled in .env only; existing INFRA_* lines are kept).
    if ! grep -q '^INFRA_NAS_URL=' "$INSTALL_DIR/.env"; then
      cat >> "$INSTALL_DIR/.env" <<'INFRAEOF'
# Infra Check (v3.10.0, optional): fill in .env only, never commit.
# Guide: docs/INFRA-CHECK.md
INFRA_NAS_URL=
INFRA_NAS_USERNAME=
INFRA_NAS_PASSWORD=
INFRA_PRINTER_URL=
INFRA_PRINTER_USERNAME=
INFRA_PRINTER_PASSWORD=
INFRA_UNIFI_URL=
INFRA_UNIFI_USERNAME=
INFRA_UNIFI_PASSWORD=
INFRA_FIREWALL_URL=
INFRA_FIREWALL_USERNAME=
INFRA_FIREWALL_PASSWORD=
INFRA_PROXMOX_URL=
INFRA_PROXMOX_USERNAME=
INFRA_PROXMOX_PASSWORD=
INFRA_SPEEDTEST_URL=
INFRA_CHECK_DAILY_TIME=
INFRA_CHECK_DAILY_TARGETS=
INFRAEOF
      say "   Added empty INFRA_* placeholders to .env (v3.10.0 Infra Check; fill only the targets you use)."
    fi
    check_disk_for_build
    grep -q '^BROWSER_WS_ENDPOINT=ws://browser' "$INSTALL_DIR/.env" && BROWSER_PROFILE=1
    grep -q '^TWINGATE_NETWORK=.\+' "$INSTALL_DIR/.env" && ACCESS=twingate
    start_stack; run docker image prune -f >/dev/null 2>&1 || true
    say "✅ Updated. Data preserved in $DATA_DIR."; return; fi
  choose_data_dir; wizard; write_env; start_stack; pull_models; verify_fleet; summary
}
# run only when executed, not sourced (tests source functions)
if [ "${BASH_SOURCE[0]:-$0}" = "$0" ] || [ -z "${BASH_SOURCE[0]:-}" ]; then main "$@"; fi

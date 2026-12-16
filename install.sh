#!/usr/bin/env bash
# PersonalAI Node — one-command installer (v3.3+)
#   curl -fsSL https://raw.githubusercontent.com/Nyiboyz/PersonalAI-Node/main/install.sh | bash
# Options: --dry-run --update --uninstall [--purge] --non-interactive --help
# Non-interactive env: PAI_NODE_ID PAI_NODE_NAME PAI_NODE_KIND PAI_WORKER_URL
#   PAI_PAIRING_SECRET PAI_ACCESS(localhost|lan|twingate|tailscale)
#   PAI_MODELS="qwen3:4b,nomic-embed-text" PAI_REPO PAI_BRANCH PAI_DIR
#   PAI_RELEASE_ZIP_URL TWINGATE_NETWORK TWINGATE_ACCESS_TOKEN
#   TWINGATE_REFRESH_TOKEN TS_AUTHKEY TELEGRAM_BOT_TOKEN TELEGRAM_CHAT_ID
#   PAI_BROWSER=auto|1|0 (auto=SLIM ALWAYS; 1=opt-in browser service,
#     bundled Chromium only with PAI_BUNDLED_BROWSER=1)
#   PAI_DOCKER_FREE_GB / PAI_DOCKER_ROOT (test overrides for disk checks)
#   PAI_PRUNE_CACHE=1 prune build cache before build without asking
set -uo pipefail
VERSION="3.4.0-slim-default-plugins"
REPO="${PAI_REPO:-https://github.com/Nyiboyz/PersonalAI-Node.git}"
BRANCH="${PAI_BRANCH:-main}"
INSTALL_DIR="${PAI_DIR:-$HOME/personalai-node}"
DRY_RUN=0; ACTION="install"; PURGE=0
NONINTERACTIVE="${PAI_NONINTERACTIVE:-0}"
for a in "$@"; do case "$a" in
  --dry-run) DRY_RUN=1;; --update) ACTION="update";;
  --uninstall) ACTION="uninstall";; --purge) PURGE=1;;
  --non-interactive|-y) NONINTERACTIVE=1;;
  --help|-h) sed -n '2,10p' "$0" 2>/dev/null; exit 0;;
  *) echo "Unknown option: $a (try --help)"; exit 2;;
esac; done
[ ! -t 0 ] && [ "$NONINTERACTIVE" != "1" ] && [ -z "${PAI_MODELS:-}" ] && true # curl|bash: stdin is script; prompts use /dev/tty
say(){ printf '%s\n' "$*"; }
warn(){ printf '⚠️  %s\n' "$*"; }
die(){ printf '❌ %s\n' "$*" >&2; exit 1; }
run(){ if [ "$DRY_RUN" = 1 ]; then say "[dry-run] $*"; else "$@"; fi; }
have(){ command -v "$1" >/dev/null 2>&1; }
SUDO=""; [ "$(id -u)" -ne 0 ] && have sudo && SUDO="sudo"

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
slugify(){ echo "$1" | tr '[:upper:]' '[:lower:]' | sed 's/[^a-z0-9-]/-/g;s/--*/-/g;s/^-//;s/-$//'; }


# ---------- disk diagnostics (Docker partition, not just $HOME) ----------
# Root cause of "no space left" on 60GB+ machines: Docker's data-root
# (/var/lib/docker or /var/lib/containerd) sits on a small root partition
# while the big space is on /data or /home. Always check THAT partition.
DOCKER_ROOT=""; DOCKER_FREE_GB=-1; DOCKER_INODE_PCT=-1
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
  say "🐳 Docker root: $DOCKER_ROOT — free on that partition: ${DOCKER_FREE_GB}GB, inodes used: ${DOCKER_INODE_PCT}%"
  if [ "$DOCKER_INODE_PCT" -ge 90 ] 2>/dev/null; then
    warn "Inodes ${DOCKER_INODE_PCT}% used on Docker partition — builds can fail 'no space' with GB free. Prune build cache: docker builder prune -af"
  fi
  if [ "$DOCKER_FREE_GB" -ge 0 ] && [ "$DOCKER_FREE_GB" -lt 15 ]; then
    warn "Docker partition has only ${DOCKER_FREE_GB}GB free (<15GB) — this is the usual 'no space left' cause even on 60GB+ disks."
    say "   Fix options:"
    say "   1) Free cache/images:  docker builder prune -af && docker image prune -af   (keeps volumes/models)"
    say "   2) Move Docker data-root to the big partition (docs/DISK-FULL-FIX.md):"
    say "        sudo systemctl stop docker; sudo mkdir -p /data/docker"
    say "        sudo rsync -aP /var/lib/docker/ /data/docker/"
    say "        # set \"data-root\": \"/data/docker\" in /etc/docker/daemon.json (merge existing keys)"
    say "        sudo systemctl start docker; docker info | grep -i 'docker root'"
    say "   Slim build (default) needs far less and will be used either way."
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
    die "Only ${DISK_GB}GB free disk — not enough for Docker + Ollama + a model. Free space first: df -h ; docker system prune -af ; then re-run (or PAI_FORCE=1 to override)."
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
    run $SUDO systemctl enable --now docker 2>/dev/null || true
    [ "$(id -u)" -ne 0 ] && run $SUDO usermod -aG docker "$USER" || true
  fi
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
  if [ -d "$INSTALL_DIR/.git" ]; then say "⬇️  Updating code in $INSTALL_DIR"
    run git -C "$INSTALL_DIR" pull --ff-only || warn "git pull failed — keeping existing code."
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
  # Rough need: Ollama image ~3GB + app image (slim ~0.3 / full ~2.5 incl.
  # build cache) + chosen models + 2GB headroom.
  local app_gb=1; [ "$PAI_INSTALL_BROWSER" = 1 ] && app_gb=5
  local need; need=$(awk "BEGIN{printf \"%d\", 3+$app_gb+$MODEL_TOTAL_GB+2+0.99}")
  local avail="$DISK_GB"
  [ "$DOCKER_FREE_GB" -ge 0 ] && [ "$DOCKER_FREE_GB" -lt "$avail" ] && avail="$DOCKER_FREE_GB"
  say "💾 Disk check: need ~${need}GB (Docker/Ollama/app/models/headroom), free home=${DISK_GB}GB docker-partition=${DOCKER_FREE_GB}GB."
  if [ "$avail" -lt "$need" ]; then
    warn "Not enough free disk for this selection."
    say "   Recover space:  df -h; df -i; docker system df"
    say "                   docker builder prune -af && docker image prune -af  # keeps volumes/models"
    say "   Or move Docker data-root to /data/docker (docs/DISK-FULL-FIX.md), fewer/smaller models, slim is already default."
    [ "$DRY_RUN" != 1 ] && [ "${PAI_FORCE:-0}" != 1 ] && \
      die "Stopping before the build fills the disk. Free space, then re-run (PAI_FORCE=1 overrides)."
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
choose_models(){
  local rec; rec="$(recommend_for_ram "$RAM_GB")"
  say ""; say "🤖 Models — your RAM ${RAM_GB}GB → recommended main: $rec"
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
  say "   Chosen: ${CHOSEN_MODELS:-none (cloud only)}  (~${total}GB download, free disk ${DISK_GB}GB)"
  [ "$(awk "BEGIN{print ($total>$DISK_GB-8)}")" = 1 ] && warn "Models may exceed free disk — reduce selection."
}

# ---------- .env + compose override ----------
write_env(){
  local env="$INSTALL_DIR/.env"
  if [ "$DRY_RUN" = 1 ]; then say "[dry-run] write $env (chmod 600, secrets hidden, PAI_BASE_IMAGE=$PAI_BASE_IMAGE PAI_INSTALL_BROWSER=$PAI_INSTALL_BROWSER) + docker-compose.override.yml access=$ACCESS"; return; fi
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
PAI_BASE_IMAGE=$PAI_BASE_IMAGE
PAI_INSTALL_BROWSER=$PAI_INSTALL_BROWSER
BROWSER_WS_ENDPOINT=$([ "$BROWSER_PROFILE" = 1 ] && echo "ws://browser:3000/" || echo "")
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
  local profiles=""
  [ "$ACCESS" = twingate ] && profiles="$profiles --profile twingate"
  [ "$ACCESS" = tailscale ] && profiles="$profiles --profile tailscale"
  [ "${BROWSER_PROFILE:-0}" = 1 ] && profiles="$profiles --profile browser"
  say "🚀 Building + starting stack — $BUILD_MODE…"
  say "💾 Before build: docker-partition free=${DOCKER_FREE_GB}GB ($DOCKER_ROOT)"
  if [ "$DRY_RUN" = 1 ]; then
    say "[dry-run] docker builder prune -af (offered; PAI_PRUNE_CACHE=1 auto)"
    say "[dry-run] docker compose $profiles pull --ignore-buildable || true"
    say "[dry-run] BUILDKIT_PROGRESS=plain docker compose $profiles up -d --build --pull=false  # BASE_IMAGE=$PAI_BASE_IMAGE INSTALL_BROWSER=$PAI_INSTALL_BROWSER"
    say "[dry-run] on 'no space left': auto-retry slim (node:22-bookworm-slim, INSTALL_BROWSER=0, no browser profile)"
    return; fi
  if [ "${PAI_PRUNE_CACHE:-0}" = 1 ] || { [ "$NONINTERACTIVE" != 1 ] && ask_yes "Prune Docker build cache before building (frees space, keeps volumes/models)?" y; }; then
    docker builder prune -af >/dev/null 2>&1 || true; say "🧹 Build cache pruned."
    docker_disk_check
  fi
  compose $profiles pull --ignore-buildable >/dev/null 2>&1 || true
  local log; log="$(mktemp)"
  if BUILDKIT_PROGRESS=plain compose $profiles up -d --build --pull=false 2>&1 | tee "$log"; then
    rm -f "$log"
  elif grep -qiE 'no space left|not enough space|disk quota' "$log"; then
    warn "Build hit 'no space left' — auto-retrying SLIM (no Chromium, no browser profile)…"
    docker builder prune -af >/dev/null 2>&1 || true
    set_slim; BROWSER_PROFILE=0
    if [ -f "$INSTALL_DIR/.env" ]; then
      sed -i 's|^PAI_BASE_IMAGE=.*|PAI_BASE_IMAGE=node:22-bookworm-slim|; s|^PAI_INSTALL_BROWSER=.*|PAI_INSTALL_BROWSER=0|; s|^BROWSER_WS_ENDPOINT=.*|BROWSER_WS_ENDPOINT=|' "$INSTALL_DIR/.env" || true
    fi
    profiles=""; [ "$ACCESS" = twingate ] && profiles="--profile twingate"
    [ "$ACCESS" = tailscale ] && profiles="--profile tailscale"
    BUILDKIT_PROGRESS=plain compose $profiles up -d --build --pull=false \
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
  [ -z "$CHOSEN_MODELS" ] && [ -z "$HF_GGUF_URL" ] && { say "🤖 No local model — add cloud key / model later in web UI."; return; }
  local m; IFS=',' read -ra ms <<<"$CHOSEN_MODELS"
  for m in "${ms[@]}"; do [ -z "$m" ] && continue; say "⬇️  Pulling $m …"
    if [ "$DRY_RUN" = 1 ]; then say "[dry-run] docker exec personalai-ollama ollama pull $m"
    else docker exec personalai-ollama ollama pull "$m" || warn "Pull $m failed — retry later in Models page."; fi; done
  if [ -n "$HF_GGUF_URL" ]; then say "⬇️  Importing HuggingFace GGUF as $HF_MODEL_NAME …"
    if [ "$DRY_RUN" = 1 ]; then say "[dry-run] download GGUF, docker cp, ollama create $HF_MODEL_NAME"
    else mkdir -p "$INSTALL_DIR/models"
      curl -fL "$HF_GGUF_URL" -o "$INSTALL_DIR/models/custom.gguf" \
      && docker cp "$INSTALL_DIR/models/custom.gguf" personalai-ollama:/tmp/custom.gguf \
      && printf 'FROM /tmp/custom.gguf\n' | docker exec -i personalai-ollama sh -c 'cat > /tmp/Modelfile && ollama create '"$HF_MODEL_NAME"' -f /tmp/Modelfile' \
      || warn "GGUF import failed — check URL is a direct .gguf link."; fi; fi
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
  say "   Models: ${CHOSEN_MODELS:-cloud only} | Build: $BUILD_MODE | Idle stop: ${IDLE} min | Folder: $INSTALL_DIR"
  say "   Next: open UI → create owner → add cloud key (optional) → Worker Fleet check."
  [ "$NODE_KIND" = instabox ] && say "   InstaBox: take a SNAPSHOT now so model+setup survive; machine auto-pauses idle (legit)."
  say "   Update:  cd $INSTALL_DIR && ./install.sh --update"
  say "   Backup:  docker run --rm -v personalai-node_app-data:/d -v \$PWD:/b alpine tar czf /b/app-data-backup.tgz -C /d ."
  say "   Remove:  ./install.sh --uninstall   (data kept; --purge deletes volumes)"
  say "   Firewall: no inbound port needed for Fleet. Never port-forward 8787."
}
do_uninstall(){
  fetch_code 2>/dev/null || true
  if [ "$PURGE" = 1 ]; then ask_yes "DELETE all Node data volumes (chats/models)?" n || die "Cancelled."
    run compose down -v; else run compose down; say "Data volumes kept."; fi
  say "Uninstalled. Folder kept at $INSTALL_DIR"; }
main(){
  say "=== PersonalAI Node installer $VERSION ==="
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
    check_disk_for_build
    grep -q '^BROWSER_WS_ENDPOINT=ws://browser' "$INSTALL_DIR/.env" && BROWSER_PROFILE=1
    grep -q '^TWINGATE_NETWORK=.\+' "$INSTALL_DIR/.env" && ACCESS=twingate
    start_stack; run docker image prune -f >/dev/null 2>&1 || true
    say "✅ Updated. Data volumes preserved."; return; fi
  wizard; write_env; start_stack; pull_models; verify_fleet; summary
}
# run only when executed, not sourced (tests source functions)
if [ "${BASH_SOURCE[0]:-$0}" = "$0" ] || [ -z "${BASH_SOURCE[0]:-}" ]; then main "$@"; fi

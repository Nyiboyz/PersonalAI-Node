/** v3.11.2 installer auto-recovery: --update self-pull + re-exec,
 * Docker data-root auto-move decision/daemon.json merge/dry-run plan.
 * All mocked via env overrides; no Docker/system state is touched. */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawnSync } = require("node:child_process");

const root = path.join(__dirname, "..");
const installer = fs.readFileSync(path.join(root, "install.sh"), "utf8");

function bash(script, env = {}) {
  return spawnSync("bash", ["-c", script], {
    cwd: root, encoding: "utf8",
    env: { ...process.env, PAI_NO_PULL: "0", ...env },
  });
}
const source = 'source ./install.sh; ';

test("v3.11.2 version consistent (installer/package/server/UI)", () => {
  assert.match(installer, /^VERSION="3\.11\.2"$/m);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version, "3.11.2");
  assert.match(fs.readFileSync(path.join(root, "src/server.js"), "utf8"), /const VERSION = "3\.11\.2";/);
  assert.match(fs.readFileSync(path.join(root, "public/index.html"), "utf8"), /VM Edition v3\.11\.2/);
});

test("self-update runs before preflight/disk checks, with guards", () => {
  const main = installer.slice(installer.indexOf("main(){"));
  assert.ok(main.indexOf("self_update_first") < main.indexOf("preflight"),
    "self-pull must precede preflight");
  assert.match(installer, /status --porcelain --untracked-files=no/); // dirty guard
  assert.match(installer, /PAI_NO_PULL=1 \/ --no-pull: skipping self-pull/);
  assert.match(installer, /Not a git checkout .* skipping self-pull/);
  assert.match(installer, /PAI_SELF_UPDATED=1 exec bash/); // re-exec, loop-guarded
  assert.match(installer, /pull --ff-only/);
});

test("daemon.json merge preserves keys, sets data-root, validates", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pai3112-"));
  const src = path.join(dir, "daemon.json"), dst = path.join(dir, "out.json");
  fs.writeFileSync(src, JSON.stringify({
    "log-driver": "journald", "registry-mirrors": ["https://mirror.example"],
    features: { buildkit: true }, "data-root": "/var/lib/docker",
  }));
  let r = bash(source + `merge_daemon_json "${src}" "${dst}" "/data/docker"`);
  assert.equal(r.status, 0, r.stderr);
  const cfg = JSON.parse(fs.readFileSync(dst, "utf8"));
  assert.equal(cfg["data-root"], "/data/docker");
  assert.equal(cfg["log-driver"], "journald");            // preserved, not overwritten
  assert.deepEqual(cfg["registry-mirrors"], ["https://mirror.example"]);
  assert.deepEqual(cfg.features, { buildkit: true });
  // missing src -> fresh config with log defaults
  r = bash(source + `merge_daemon_json "${dir}/nope.json" "${dst}" "/data/docker"`);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(fs.readFileSync(dst, "utf8"))["log-driver"], "json-file");
  // invalid JSON -> fails, existing dst untouched
  fs.writeFileSync(src, "{not json"); fs.writeFileSync(dst, "SENTINEL");
  r = bash(source + `merge_daemon_json "${src}" "${dst}" "/data/docker"`);
  assert.notEqual(r.status, 0);
  assert.equal(fs.readFileSync(dst, "utf8"), "SENTINEL");
});

function decision(env) {
  const r = bash(source +
    'DOCKER_ROOT="$PAI_DOCKER_ROOT"; DOCKER_FREE_GB="$PAI_DOCKER_FREE_GB"; ' +
    'DOCKER_FREE_PCT="$PAI_DOCKER_FREE_PCT"; docker_move_decision', env);
  return { rc: r.status, out: (r.stdout || "").trim() };
}
const kyaw = { // live InstaBox: root 1.4G free, /data 14G free
  PAI_DOCKER_ROOT: "/var/lib/docker", PAI_DOCKER_FREE_GB: "1", PAI_DOCKER_FREE_PCT: "9",
  PAI_DOCKER_MOUNT: "/", PAI_DOCKER_TARGET_FREE_GB: "14", PAI_DOCKER_TARGET_MOUNT: "/data",
};
test("relocation decision: Kyaw case moves, safe cases do not", () => {
  assert.equal(decision(kyaw).rc, 0);
  assert.match(decision(kyaw).out, /nearly full/);
  assert.equal(decision({ ...kyaw, PAI_DOCKER_ROOT: "/data/docker" }).rc, 1); // idempotent
  assert.equal(decision({ ...kyaw, PAI_DOCKER_TARGET_FREE_GB: "5" }).rc, 1);  // target too small
  assert.equal(decision({ ...kyaw, PAI_DOCKER_TARGET_MOUNT: "/" }).rc, 1);    // same filesystem
  assert.equal(decision({ ...kyaw, PAI_DOCKER_FREE_GB: "20", PAI_DOCKER_FREE_PCT: "60" }).rc, 1);
  assert.equal(decision({ ...kyaw, PAI_DOCKER_FREE_GB: "8", PAI_DOCKER_FREE_PCT: "10" }).rc, 0); // <15% + <10GB
  assert.equal(decision({ ...kyaw, PAI_DOCKER_FREE_GB: "8", PAI_DOCKER_FREE_PCT: "50" }).rc, 1);
});

test("dry-run prints full plan, touches nothing, never volume-prunes", () => {
  const r = bash(source +
    'DOCKER_ROOT="$PAI_DOCKER_ROOT"; DOCKER_FREE_GB="$PAI_DOCKER_FREE_GB"; ' +
    'DOCKER_FREE_PCT="$PAI_DOCKER_FREE_PCT"; maybe_relocate_docker',
    { ...kyaw, PAI_DOCKER_MOVE_DRYRUN: "1" });
  assert.equal(r.status, 0, r.stderr);
  for (const needle of ["builder prune", "rsync -a /var/lib/docker/ /data/docker/",
    "daemon.json", "verify docker info", "restore daemon.json backup", "not performed"])
    assert.ok(r.stdout.includes(needle), needle);
  assert.ok(!/volume prune|system prune|rsync[^\\n]*--delete/.test(
    installer.replace(/#[^\n]*/g, "")), "installer must never volume-prune or rsync --delete");
});

test("self-pull re-execs new installer; dirty tree is protected", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pai3112-git-"));
  const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8" });
  const seed = path.join(dir, "seed"), clone = path.join(dir, "clone");
  fs.mkdirSync(seed);
  git(seed, "init", "-q", "-b", "main");
  git(seed, "config", "user.email", "t@example.com"); git(seed, "config", "user.name", "t");
  const stub = (v) => `#!/usr/bin/env bash\nVERSION="${v}"\necho "REEXECED-$VERSION $*"\n`;
  fs.writeFileSync(path.join(seed, "install.sh"), stub("3.11.2"));
  fs.writeFileSync(path.join(seed, "docker-compose.yml"), "services: {}\n");
  git(seed, "add", "-A"); git(seed, "commit", "-qm", "v1");
  git(dir, "clone", "-q", seed, clone);
  // upstream moves to a newer installer
  fs.writeFileSync(path.join(seed, "install.sh"), stub("9.9.9"));
  git(seed, "commit", "-qam", "v2");
  let r = bash(source + `ACTION=update; INSTALL_DIR="${clone}"; self_update_first; echo "NO-REEXEC"`);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /REEXECED-9\.9\.9/);
  assert.ok(!r.stdout.includes("NO-REEXEC"));
  // dirty tracked file: warn, do not pull/overwrite, continue old
  fs.appendFileSync(path.join(clone, "install.sh"), "# local edit\n");
  fs.writeFileSync(path.join(seed, "install.sh"), stub("9.9.10"));
  git(seed, "commit", "-qam", "v3");
  r = bash(source + `ACTION=update; INSTALL_DIR="${clone}"; self_update_first; echo "CONTINUED"`);
  assert.match(r.stdout, /Local changes .* NOT pulling/);
  assert.match(r.stdout, /CONTINUED/);
  assert.match(fs.readFileSync(path.join(clone, "install.sh"), "utf8"), /local edit/);
  assert.match(fs.readFileSync(path.join(clone, "install.sh"), "utf8"), /9\.9\.9/);
});

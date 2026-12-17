"use strict";
/** v3.8.0: 300s-timeout root fix (900s default, legacy 300000 upgrade,
 * progress extends deadline — simulated >timeout stream stays alive),
 * chunked replies, Agent Tasks (all types, approval gates, honest
 * unavailable), heartbeat declaration, history + API, installer. */
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Mock Ollama: "slow long" streams a token every 100ms x12 (~1.2s),
// i.e. 3x the shortened 400ms soft timeout used in the test below —
// the scaled-down equivalent of a >300s reply on a slow CPU model.
const mock = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const json = (obj, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    if (req.url === "/api/tags") return json({ models: [{ name: "qwen3:4b", size: 2 }] });
    if (req.url !== "/api/chat") return json({ error: "nf" }, 404);
    const parsed = body ? JSON.parse(body) : {};
    if (!parsed.messages?.length) return json({ message: { content: "" }, done: true });
    const text = parsed.messages.map((m) => m.content || "").join("\n");
    res.writeHead(200, { "Content-Type": "application/x-ndjson" });
    if (text.includes("slow long")) {
      let i = 0;
      const timer = setInterval(() => {
        if (res.writableEnded) return clearInterval(timer);
        if (i < 12) res.write(JSON.stringify({ message: { role: "assistant", content: `tok${i++} ` }, done: false }) + "\n");
        else { clearInterval(timer); res.write(JSON.stringify({ message: { role: "assistant", content: "" }, done: true, eval_count: 12 }) + "\n"); res.end(); }
      }, 100);
      res.on("close", () => clearInterval(timer));
      return;
    }
    res.write(JSON.stringify({ message: { role: "assistant", content: "hi" }, done: false }) + "\n");
    res.write(JSON.stringify({ message: { role: "assistant", content: "" }, done: true, eval_count: 1 }) + "\n");
    res.end();
  });
});

let app, server, base, ownerCookie, owner;
before(async () => {
  await new Promise((r) => mock.listen(0, "127.0.0.1", r));
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "pai380-"));
  process.env.OLLAMA_URL = `http://127.0.0.1:${mock.address().port}`;
  process.env.DISABLE_CRON = "1";
  delete process.env.OLLAMA_TIMEOUT_MS;
  app = require("../src/server.js");
  server = app.createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
  const setup = await fetch(base + "/api/setup", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Kyaw", email: "k@example.com", password: "long-password-1" })
  });
  assert.equal(setup.status, 201);
  ownerCookie = setup.headers.get("set-cookie").split(";")[0];
  owner = app._bridgeOwner();
});
after(() => { server.closeAllConnections?.(); mock.closeAllConnections?.(); server.close(); mock.close(); });

test("v3.8.0 timeout defaults: 900s, legacy 300000 auto-upgraded, explicit kept", () => {
  assert.equal(app.VERSION, "3.11.0");
  assert.equal(app._chatConfig().timeoutMs, 900000);
  assert.equal(app._chatConfig().stallMs, 120000);
  assert.equal(app._resolveOllamaTimeoutMs(undefined), 900000);
  assert.equal(app._resolveOllamaTimeoutMs("300000"), 900000); // old .env root cause
  assert.equal(app._resolveOllamaTimeoutMs("600000"), 600000); // explicit choice honoured
  assert.equal(app._resolveOllamaTimeoutMs("99999999"), 3600000);
});

test("progress keeps a >timeout stream alive (simulated >300s reply)", async () => {
  const started = Date.now();
  const progress = [];
  const result = await app._callModel("local:qwen3:4b",
    [{ role: "user", content: "slow long please" }], [],
    // Soft timeout 400ms << ~1.2s stream; stall 2s. Old code died at
    // 400ms (the 300s bug, scaled). Progress must extend the deadline.
    { stallMs: 2000, timeoutMs: 400, retryDelayMs: 5, onProgress: (i) => progress.push(i) });
  assert.ok(Date.now() - started > 1000, "stream really ran past the soft timeout");
  assert.match(result.content, /tok0 tok1/);
  assert.match(result.content, /tok11/);
  assert.ok(progress.length >= 10);
});

test("no-progress still errors clearly (stall) and timeout is retryable", async () => {
  // Tokens every 100ms with a 250ms stall limit: never stalls.
  const ok = await app._callModel("local:qwen3:4b",
    [{ role: "user", content: "slow long" }], [],
    { stallMs: 250, timeoutMs: 10000, retryDelayMs: 5 });
  assert.match(ok.content, /tok11/);
  // Direct watchdog check: no activity -> MODEL_TIMEOUT at soft limit.
  const wd = app._modelCallWatchdog({ stallMs: 10000, timeoutMs: 200, label: "Test model" });
  await new Promise((r) => setTimeout(r, 350));
  assert.equal(wd.failure().code, "MODEL_TIMEOUT");
  assert.equal(wd.failure().retryable, true);
  assert.match(wd.failure().message, /Retry/);
  wd.done();
});

test("chunkReply splits long replies on boundaries", () => {
  const text = ("word ".repeat(900)).trim(); // ~4500 chars
  const chunks = app._chunkReply(text, 3500);
  assert.ok(chunks.length >= 2);
  assert.ok(chunks.every((c) => c.length <= 3500));
  assert.equal(chunks.join(" ").replace(/\s+/g, " "), text.replace(/\s+/g, " "));
  assert.deepEqual(app._chunkReply(""), []);
  assert.deepEqual(app._chunkReply("short"), ["short"]);
});

test("bridge chat job: progress carries partial chunks, result replyChunks", async () => {
  const progress = [];
  const result = await app._executeBridgeJob(
    { id: "job-380-chat", type: "chat", payload: { message: "slow long please" } },
    { onProgress: (i) => progress.push(i) });
  assert.match(result.reply, /tok11/);
  assert.ok(Array.isArray(result.replyChunks) && result.replyChunks.length >= 1);
  const gen = progress.filter((p) => p.phase === "generating");
  assert.ok(gen.length >= 5, JSON.stringify(progress));
  assert.ok(gen.every((p) => "partialChunk" in p && "chunkCount" in p && p.partialLength >= 0));
  assert.ok(gen[gen.length - 1].partial.includes("tok"));
});

test("declaration: agent_task capability + per-task availability/approval", () => {
  const decl = app._buildDeclaration();
  assert.ok(decl.capabilities.includes("agent_task"));
  assert.deepEqual(decl.agentCapabilities,
    ["net_speed", "system_info", "printers", "devices", "screenshot", "python", "shell", "installed_tools", "infra_check"]);
  const pub = app._publicDeclaration(decl);
  assert.equal(pub.agentTasks.length, 9);
  assert.equal(pub.agentTasks.find((t) => t.type === "python").approvalRequired, true);
  assert.equal(pub.agentTasks.find((t) => t.type === "shell").approvalRequired, true);
  assert.equal(pub.agentTasks.find((t) => t.type === "net_speed").approvalRequired, false);
  assert.ok(pub.agentTasks.every((t) => "available" in t && "reason" in t));
  // Routing: agent_task needs no model and is for this node.
  const verdict = app._evaluateJobForNode(
    { id: "j1", type: "agent_task", payload: { taskType: "system_info" } }, decl);
  assert.equal(verdict.ok, true);
});

const mockExec = (map) => async (file, args) => {
  const hit = map[file];
  if (!hit) return { ok: false, exitCode: -1, stdout: "", stderr: "", error: `${file} is not installed on this Node.` };
  return typeof hit === "function" ? hit(args) : { ok: true, exitCode: 0, stdout: hit, stderr: "" };
};

test("agent system_info structured", async () => {
  const r = await app._executeAgentTask(owner, "system_info", {}, { source: "test" });
  assert.equal(r.status, "done"); assert.equal(r.ok, true);
  assert.ok(r.data.cpu.cores >= 1 && r.data.memory.totalBytes > 0 && r.data.os);
  assert.match(r.summary, /RAM/);
  assert.ok(r.replyChunks.length >= 1 && r.elapsedMs >= 0);
});

test("agent net_speed: ping parse + download Mbps, honest method", async () => {
  const r = await app._executeAgentTask(owner, "net_speed", { bytes: 100000 }, {
    source: "test",
    execImpl: mockExec({ ping: "3 packets transmitted, 3 received, 0% packet loss\nrtt min/avg/max/mdev = 10.1/12.5/15.0/1.0 ms" }),
    fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => Buffer.alloc(100000) })
  });
  assert.equal(r.data.pingMs, 12.5);
  assert.equal(r.data.downloadBytes, 100000);
  assert.ok(r.data.downloadMbps > 0);
  assert.match(r.data.method, /indicative/);
  assert.match(r.summary, /Mbps/);
});

test("agent printers: CUPS parse + Windows honest placeholder", async () => {
  const execImpl = mockExec({
    lpstat: (args) => ({ ok: true, exitCode: 0, stderr: "", stdout:
      args[0] === "-p" ? "printer Office_HP is idle.  enabled since today\nprinter Label_Zebra disabled since yesterday\n"
      : args[0] === "-a" ? "Office_HP accepting requests since today\n"
      : "system default destination: Office_HP\n" })
  });
  const r = await app._executeAgentTask(owner, "printers", {}, { source: "test", execImpl });
  assert.equal(r.data.printers.length, 2);
  assert.equal(r.data.defaultPrinter, "Office_HP");
  const win = await app._executeAgentTask(owner, "printers", {}, { source: "test", platform: "win32" });
  assert.equal(win.status, "unavailable");
  assert.match(win.summary, /Windows/);
});

test("agent devices best-effort with missing tools honest", async () => {
  const r = await app._executeAgentTask(owner, "devices", {}, {
    source: "test",
    execImpl: mockExec({ lsusb: "Bus 001 Device 002: ID 1234:5678 Mouse\n", ip: "192.168.1.1 dev eth0 lladdr aa:bb REACHABLE\n" })
  });
  assert.equal(r.data.usb.items.length, 1);
  assert.equal(r.data.pci.available, false);
  assert.match(r.data.pci.reason, /not installed/);
  assert.equal(r.data.neighbours.items.length, 1);
});

test("agent screenshot URL via browser driver -> base64 for Telegram", async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  app._setBrowserDriver(async () => ({
    page: {
      goto: async () => {}, waitForTimeout: async () => {},
      title: async () => "Example", url: () => "https://example.com/",
      evaluate: async () => "text", screenshot: async () => png
    },
    close: async () => {}
  }));
  try {
    const r = await app._executeAgentTask(owner, "screenshot",
      { url: "https://example.com/" }, { source: "test" });
    assert.equal(r.status, "done");
    assert.equal(Buffer.from(r.screenshotBase64, "base64").equals(png), true);
    assert.equal(r.screenshotMime, "image/png");
  } finally { app._setBrowserDriver(null); }
  const desktop = await app._executeAgentTask(owner, "screenshot", {}, { source: "test" });
  // Headless test env: honest unavailable (or done if a display+tool exists).
  assert.ok(["unavailable", "done"].includes(desktop.status));
  if (desktop.status === "unavailable") assert.match(desktop.summary, /unavailable/);
});

test("agent python/shell approval-gated; approved runs in sandbox", async () => {
  await assert.rejects(
    () => app._executeAgentTask(owner, "python", { code: "print(1)" }, { source: "test" }),
    (e) => e.code === "APPROVAL_REQUIRED" && /NOT run/.test(e.message));
  await assert.rejects(
    () => app._executeAgentTask(owner, "shell", { command: "echo hi" },
      { source: "test", requestApproval: async () => ({ approved: false, status: "denied" }) }),
    (e) => e.code === "APPROVAL_REQUIRED");
  const py = await app._executeAgentTask(owner, "python", { code: "print(6*7)" }, {
    source: "test", approved: true,
    execImpl: async (file, args, opts) => {
      assert.match(file, /python/);
      assert.ok(fs.existsSync(args[0]), "script written in sandbox");
      assert.ok(opts.cwd.includes("sandbox"));
      return { ok: true, exitCode: 0, stdout: "42\n", stderr: "" };
    }
  });
  assert.equal(py.data.stdout, "42\n");
  assert.match(py.summary, /42/);
  // Worker approval round-trip approving also runs it.
  const sh = await app._executeAgentTask(owner, "shell", { command: "echo agent-shell-ok" },
    { source: "test", requestApproval: async () => ({ approved: true, status: "approved" }) });
  assert.match(sh.data.stdout, /agent-shell-ok/);
  assert.equal(sh.data.exitCode, 0);
});

test("agent installed_tools inventory", async () => {
  const r = await app._executeAgentTask(owner, "installed_tools", {}, {
    source: "test",
    execImpl: mockExec({ node: "v22.0.0\n", git: "git version 2.40.0\n", python3: "Python 3.12.0\n" })
  });
  const byName = Object.fromEntries(r.data.tools.map((t) => [t.name, t]));
  assert.equal(byName.node.installed, true);
  assert.equal(byName.git.version, "git version 2.40.0");
  assert.equal(byName.ffmpeg.installed, false);
});

test("bridge agent_task job end-to-end + scheduled echo + unknown type", async () => {
  const r = await app._executeBridgeJob(
    { id: "job-380-agent", type: "agent_task",
      payload: { taskType: "system_info", args: {}, scheduleId: "sched-1", scheduled: true } }, {});
  assert.equal(r.agentTask, true);
  assert.equal(r.taskType, "system_info");
  assert.equal(r.scheduleId, "sched-1");
  assert.equal(r.modelUsed, null);
  assert.ok(r.nodeId);
  await assert.rejects(
    () => app._executeBridgeJob({ id: "j2", type: "agent_task", payload: { taskType: "nope" } }, {}),
    /Unknown agent task type/);
  await assert.rejects(
    () => app._executeBridgeJob(
      { id: "j3", type: "agent_task", payload: { taskType: "shell", args: { command: "echo x" } } }, {}),
    (e) => e.code === "APPROVAL_REQUIRED");
});

test("API: GET /api/agent-tasks history+schedules, POST run approval gate", async () => {
  const list = await (await fetch(base + "/api/agent-tasks", { headers: { Cookie: ownerCookie } })).json();
  assert.equal(list.capabilities.length, 9);
  assert.ok(list.history.length >= 5, "history recorded");
  assert.ok(list.history.every((h) => !h.screenshotBase64), "no base64 in history");
  assert.ok(Array.isArray(list.schedules) && /Worker/.test(list.scheduleNote));
  const denied = await fetch(base + "/api/agent-tasks/run", {
    method: "POST", headers: { "Content-Type": "application/json", Cookie: ownerCookie },
    body: JSON.stringify({ taskType: "shell", args: { command: "echo nope" } })
  });
  assert.equal(denied.status, 403);
  const ok = await fetch(base + "/api/agent-tasks/run", {
    method: "POST", headers: { "Content-Type": "application/json", Cookie: ownerCookie },
    body: JSON.stringify({ taskType: "system_info", args: {} })
  });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).result.taskType, "system_info");
});

test("installer/compose/UI static audit v3.8.0", () => {
  const root = path.join(__dirname, "..");
  const install = fs.readFileSync(path.join(root, "install.sh"), "utf8");
  assert.match(install, /OLLAMA_TIMEOUT_MS=900000/);
  assert.match(install, /grep -q '\^OLLAMA_TIMEOUT_MS=300000/); // --update backfill
  assert.match(install, /s\|\^OLLAMA_TIMEOUT_MS=300000.*900000/);
  const compose = fs.readFileSync(path.join(root, "docker-compose.yml"), "utf8");
  assert.match(compose, /OLLAMA_TIMEOUT_MS: "\$\{OLLAMA_TIMEOUT_MS:-900000\}"/);
  const html = fs.readFileSync(path.join(root, "public", "index.html"), "utf8");
  for (const needle of ["VM Edition v3.11.0", "renderAgent", "runAgentTask", "/api/agent-tasks",
    "approvalModal", "Agent task history", "Declared capabilities", "300s cut-off", "toast("])
    assert.ok(html.includes(needle), `UI missing: ${needle}`);
});

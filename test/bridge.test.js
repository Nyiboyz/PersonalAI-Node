"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const PAIRING_SECRET = "test-pairing-secret-value";

// ---- mock Worker (claim / heartbeat / result) ----
const worker = { queue: [], claims: [], heartbeats: [], results: [], resultAttempts: 0, failNextResult: false };
const workerServer = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const json = (obj, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    const parsed = body ? JSON.parse(body) : {};
    if (req.headers["x-node-secret"] !== PAIRING_SECRET) return json({ error: "unauthorized" }, 401);
    if (req.url === "/api/node/claim" && req.method === "GET") {
      worker.claims.push({ at: Date.now(), secret: req.headers["x-node-secret"] });
      const job = worker.queue.shift();
      if (!job) { res.writeHead(204); return res.end(); }
      // Exercise both response shapes: wrapped {job} and bare job.
      return json(job._bare ? job : { job });
    }
    if (req.url === "/api/node/heartbeat" && req.method === "POST") {
      worker.heartbeats.push({ ...parsed, secret: req.headers["x-node-secret"] });
      return json({ ok: true });
    }
    if (req.url === "/api/node/result" && req.method === "POST") {
      worker.resultAttempts += 1;
      if (worker.failNextResult) { worker.failNextResult = false; return json({ error: "boom" }, 500); }
      worker.results.push({ ...parsed, secret: req.headers["x-node-secret"] });
      return json({ ok: true });
    }
    return json({ error: "not found" }, 404);
  });
});

// ---- mock Ollama ----
const ollamaServer = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const json = (obj) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    if (req.url === "/api/tags") return json({ models: [{ name: "qwen3:4b", size: 1000 }] });
    if (req.url === "/api/chat") return json({ message: { role: "assistant", content: "bridge local reply" }, prompt_eval_count: 3, eval_count: 4 });
    res.writeHead(404); res.end("{}");
  });
});

// ---- mock InstaBox ----
const instabox = { suspends: [] };
const instaboxServer = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    instabox.suspends.push({ url: req.url, method: req.method, apiKey: req.headers["x-api-key"], idempotencyKey: req.headers["idempotency-key"] });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
});

let server, base, workerBase, instaboxBase, owner, mod;
const logs = [];
const bridgeOpts = (extra = {}) => ({
  workerUrl: workerBase, secret: PAIRING_SECRET,
  pollInitialMs: 20, pollMaxMs: 50, heartbeatMs: 60_000, idleStopMs: 60_000,
  log: (m) => logs.push(String(m)), warn: (m) => logs.push(String(m)),
  ...extra
});
async function waitFor(fn, label, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${label}. Logs: ${logs.slice(-5).join(" | ")}`);
}
const call = async (method, pathname, body, cookie) => {
  const response = await fetch(base + pathname, {
    method,
    headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: response.status, data: await response.json().catch(() => ({})), setCookie: response.headers.get("set-cookie") };
};

before(async () => {
  await Promise.all([
    new Promise((r) => workerServer.listen(0, "127.0.0.1", r)),
    new Promise((r) => ollamaServer.listen(0, "127.0.0.1", r)),
    new Promise((r) => instaboxServer.listen(0, "127.0.0.1", r))
  ]);
  workerBase = `http://127.0.0.1:${workerServer.address().port}`;
  instaboxBase = `http://127.0.0.1:${instaboxServer.address().port}`;
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "pai-node-v320-bridge-"));
  process.env.OLLAMA_URL = `http://127.0.0.1:${ollamaServer.address().port}`;
  process.env.NODE_SECRET = "test-secret-at-least-24-chars-long!!";
  process.env.DISABLE_CRON = "1";
  delete process.env.WORKER_URL;
  delete process.env.NODE_PAIRING_SECRET;
  mod = require("../src/server.js");
  server = mod.createServer(); // bridge must NOT auto-start: env not set
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
  const setup = await call("POST", "/api/setup", { name: "Kyaw", email: "kyaw@example.com", password: "long-password-1", aiName: "Nova" });
  assert.equal(setup.status, 201);
  owner = setup.setCookie.split(";")[0];
  const tool = await call("POST", "/api/custom-tools", {
    name: "double", kind: "js", description: "Double", code: "return { doubled: args.n * 2 };",
    allowlist: [], params: { n: "number" }, enabled: true
  }, owner);
  assert.equal(tool.status, 201);
  mod._setBrowserDriver(async () => ({
    page: {
      goto: async () => {}, click: async () => {}, fill: async () => {},
      keyboard: { press: async () => {} }, waitForTimeout: async () => {},
      title: async () => "Example Title", url: () => "https://example.com/",
      evaluate: async () => "Example page text",
      screenshot: async () => Buffer.from("png-bytes")
    },
    close: async () => {}
  }));
});
after(async () => {
  await mod._stopBridge();
  server.close(); workerServer.close(); ollamaServer.close(); instaboxServer.close();
});

test("bridge not configured: no polling, status shows env names only", async () => {
  const status = mod._bridgeStatus();
  assert.equal(status.configured, false);
  assert.equal(status.running, false);
  assert.equal(status.env.WORKER_URL, false);
  assert.equal(status.idleStopMinutes, 10);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(worker.claims.length, 0);
});

test("claim -> execute chat via existing engine -> report, auth header + heartbeat", async () => {
  worker.queue.push({ id: "job-1", type: "chat", payload: { message: "hello bridge", target: "local:qwen3:4b" } });
  worker.failNextResult = true; // first result POST 500s: bridge must retry
  mod._startBridge(bridgeOpts());
  const result = await waitFor(() => worker.results.find((r) => r.id === "job-1"), "job-1 result");
  assert.equal(result.status, "done");
  assert.equal(result.result.reply, "bridge local reply");
  assert.equal(result.secret, PAIRING_SECRET);
  assert.ok(worker.resultAttempts >= 2, "result report retried after 500");
  assert.ok(worker.claims.length >= 1);
  assert.ok(worker.claims.every((c) => c.secret === PAIRING_SECRET), "x-node-secret on every claim");
  assert.ok(worker.heartbeats.some((h) => h.status === "online" && h.secret === PAIRING_SECRET));
  assert.ok(worker.heartbeats.some((h) => h.status === "busy"));
  // status API: configured/running/last job, but never the secret value
  const api = await call("GET", "/api/bridge/status", null, owner);
  assert.equal(api.status, 200);
  assert.equal(api.data.bridge.configured, true);
  assert.equal(api.data.bridge.running, true);
  assert.equal(api.data.bridge.lastJob.id, "job-1");
  assert.equal(api.data.bridge.lastJob.status, "done");
  assert.ok(api.data.bridge.lastPollAt);
  assert.ok(!JSON.stringify(api.data).includes(PAIRING_SECRET), "secret value must never be returned");
  assert.equal((await call("GET", "/api/bridge/status")).status, 401);
  await mod._stopBridge();
});

test("job types: code, custom, screenshot, browser, unknown -> error result", async () => {
  worker.queue.push(
    { id: "job-code", type: "code", payload: { command: "echo hello-bridge-sandbox" }, _bare: true },
    { id: "job-custom", type: "custom", payload: { tool: "double", args: { n: 21 } } },
    { id: "job-shot", type: "screenshot", payload: { url: "https://example.com/" } },
    { id: "job-browser", type: "browser", payload: { url: "https://example.com/" } },
    { id: "job-bogus", type: "bogus", payload: { message: "hi" } }
  );
  mod._startBridge(bridgeOpts());
  const byId = {};
  await waitFor(() => {
    for (const r of worker.results) byId[r.id] = r;
    return ["job-code", "job-custom", "job-shot", "job-browser", "job-bogus"].every((id) => byId[id]);
  }, "all typed job results");
  assert.equal(byId["job-code"].status, "done");
  assert.match(byId["job-code"].result.stdout, /hello-bridge-sandbox/);
  assert.equal(byId["job-custom"].result.doubled, 42);
  assert.equal(Buffer.from(byId["job-shot"].result.screenshotBase64, "base64").toString(), "png-bytes");
  assert.match(byId["job-browser"].result.text, /Example page/);
  assert.equal(byId["job-bogus"].status, "error");
  assert.match(byId["job-bogus"].error, /Unknown bridge job type/);
  await mod._stopBridge();
});

test("idle stop (short injection): polling stops, suspend called, no keepalive", async () => {
  const claimsBefore = worker.claims.length;
  mod._startBridge(bridgeOpts({
    idleStopMs: 350, pollInitialMs: 20, pollMaxMs: 40,
    instaboxApiKey: "instabox-test-key", instaboxMachineId: "machine-123", instaboxBaseUrl: instaboxBase
  }));
  await waitFor(() => mod._bridgeStatus().stoppedReason === "idle" && mod._bridgeStatus().suspend?.attempted, "idle stop + suspend");
  const status = mod._bridgeStatus();
  assert.ok(status.idleStoppedAt);
  assert.equal(status.suspend.attempted, true);
  assert.equal(status.suspend.ok, true);
  assert.equal(instabox.suspends.length, 1);
  assert.equal(instabox.suspends[0].url, "/v1/machines/machine-123/suspend");
  assert.equal(instabox.suspends[0].method, "POST");
  assert.equal(instabox.suspends[0].apiKey, "instabox-test-key");
  assert.ok(instabox.suspends[0].idempotencyKey, "Idempotency-Key header sent");
  assert.ok(worker.heartbeats.some((h) => h.status === "idle-stopping"));
  assert.ok(logs.some((l) => /idle/.test(l) && /auto-pause/.test(l)), "idle stop is logged");
  assert.ok(worker.claims.length > claimsBefore, "it did poll before going idle");
  const claimsAtStop = worker.claims.length;
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(worker.claims.length, claimsAtStop, "no polling/keepalive after idle stop");
  assert.ok(!JSON.stringify(status).includes("instabox-test-key"), "InstaBox key never in status");
  await mod._stopBridge(); // ensure loop fully exited before next start
});

test("wrong pairing secret: claim 401 logged, retries with backoff, then idle-stops", async () => {
  const claimsBefore = worker.claims.length;
  mod._startBridge(bridgeOpts({ secret: "wrong-secret", idleStopMs: 400, pollInitialMs: 20, pollMaxMs: 40 }));
  await waitFor(() => mod._bridgeStatus().stoppedReason === "idle" && /NODE_PAIRING_SECRET/.test(mod._bridgeStatus().lastError || ""), "idle stop after auth failures");
  assert.match(mod._bridgeStatus().lastError || "", /NODE_PAIRING_SECRET/);
  assert.equal(worker.claims.length, claimsBefore, "unauthorized claims never reach the queue");
  await mod._stopBridge();
});

test("env-configured start (WORKER_URL + NODE_PAIRING_SECRET) + Settings UI card", async () => {
  process.env.WORKER_URL = workerBase;
  process.env.NODE_PAIRING_SECRET = PAIRING_SECRET;
  try {
    worker.queue.push({ id: "job-env", type: "chat", payload: "plain string payload" });
    const started = mod._startBridge({ pollInitialMs: 20, pollMaxMs: 40, idleStopMs: 5000, log: () => {}, warn: () => {} });
    assert.equal(started.configured, true);
    assert.equal(started.running, true);
    const result = await waitFor(() => worker.results.find((r) => r.id === "job-env"), "env job result");
    assert.equal(result.status, "done");
    assert.equal(result.result.reply, "bridge local reply");
    await mod._stopBridge();
    const html = await (await fetch(base + "/")).text();
    assert.match(html, /Wake bridge/);
    assert.match(html, /\/api\/bridge\/status/);
    assert.match(html, /Restart polling/);
    assert.ok(!html.includes(PAIRING_SECRET));
  } finally {
    await mod._stopBridge();
    delete process.env.WORKER_URL;
    delete process.env.NODE_PAIRING_SECRET;
  }
});

test("v3.11.1 pause/resume: idle-stopped bridge restarts polling on clock jump", async () => {
  mod._startBridge(bridgeOpts({ idleStopMs: 300, pollInitialMs: 20, pollMaxMs: 40, resumeCheckMs: 60000, resumeJumpMs: 90000 }));
  await waitFor(() => mod._bridgeStatus().stoppedReason === "idle", "idle stop before pause");
  const claimsAtStop = worker.claims.length;
  // Simulate InstaBox pause/resume: watchdog timer scheduled before
  // pause fires after resume with a large wall-clock jump.
  const cfg = mod._bridgeConfig(bridgeOpts({ idleStopMs: 60000, resumeCheckMs: 30000, resumeJumpMs: 90000 }));
  const restarted = mod._checkBridgeResume(cfg, Date.now() - 10 * 60 * 1000, Date.now());
  assert.equal(restarted, true);
  await waitFor(() => worker.claims.length > claimsAtStop, "polling resumed after machine resume");
  assert.ok(mod._bridgeStatus().resumedAt, "resumedAt recorded");
  assert.equal(mod._bridgeStatus().running, true);
  await mod._stopBridge();
});

test("v3.11.1 network outage does not idle-stop bridge permanently", async () => {
  let calls = 0;
  mod._startBridge(bridgeOpts({
    idleStopMs: 300, pollInitialMs: 20, pollMaxMs: 40,
    fetchImpl: async () => { calls += 1; throw new Error("network down"); }
  }));
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(mod._bridgeStatus().running, true, "still retrying after outage longer than idle window");
  assert.ok(calls > 3, "kept retrying with backoff");
  await mod._stopBridge();
});

test("v3.11.1 reboot survival: compose restart always + installer enables docker on boot", () => {
  const compose = fs.readFileSync(path.join(__dirname, "..", "docker-compose.yml"), "utf8");
  assert.ok(!compose.includes("restart: unless-stopped"), "no unless-stopped left");
  assert.ok((compose.match(/restart: always/g) || []).length >= 2, "app+ollama restart always");
  const installer = fs.readFileSync(path.join(__dirname, "..", "install.sh"), "utf8");
  assert.match(installer, /systemctl enable --now docker/, "docker enabled on boot");
});

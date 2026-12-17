"use strict";
/**
 * PersonalAI Node v3.3 fleet identity/declaration tests.
 * Mock Worker (claim/heartbeat/result/release), mock Ollama (mutable
 * model list), mock cloud provider. No live services.
 */
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const PAIRING_SECRET = "test-pairing-secret-value";
const NODE_ID = "proxmox-home";

// ---- mock Worker ----
const worker = {
  queue: [], claims: [], heartbeats: [], results: [], releases: [],
  releaseSupported: true
};
const workerServer = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const json = (obj, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    const parsed = body ? JSON.parse(body) : {};
    if (req.headers["x-node-secret"] !== PAIRING_SECRET) return json({ error: "unauthorized" }, 401);
    const seen = { nodeIdHeader: req.headers["x-node-id"] || null, secret: req.headers["x-node-secret"] };
    if (req.url === "/api/node/claim" && req.method === "GET") {
      worker.claims.push(seen);
      const job = worker.queue.shift();
      if (!job) { res.writeHead(204); return res.end(); }
      return json({ job });
    }
    if (req.url === "/api/node/heartbeat" && req.method === "POST") {
      worker.heartbeats.push({ ...parsed, ...seen });
      return json({ ok: true });
    }
    if (req.url === "/api/node/result" && req.method === "POST") {
      worker.results.push({ ...parsed, ...seen });
      return json({ ok: true });
    }
    if (req.url === "/api/node/release" && req.method === "POST") {
      if (!worker.releaseSupported) return json({ error: "not found" }, 404);
      worker.releases.push({ ...parsed, ...seen });
      return json({ ok: true, requeued: true });
    }
    return json({ error: "not found" }, 404);
  });
});

// ---- mock Ollama (mutable installed-model list) ----
const ollama = {
  models: ["qwen3:4b", "qwen2.5-coder:7b", "qwen3:14b", "qwen2.5vl:7b", "nomic-embed-text"],
  tagsCalls: 0, chatModels: []
};
const ollamaServer = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const json = (obj) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    if (req.url === "/api/tags") {
      ollama.tagsCalls += 1;
      return json({ models: ollama.models.map((name) => ({ name, size: 1000 })) });
    }
    if (req.url === "/api/chat") {
      const parsed = JSON.parse(body || "{}");
      ollama.chatModels.push(parsed.model);
      return json({ message: { role: "assistant", content: `reply-from-${parsed.model}` }, prompt_eval_count: 3, eval_count: 4 });
    }
    res.writeHead(404); res.end("{}");
  });
});

// ---- mock cloud provider (chat + images) ----
const cloud = { chatModels: [] };
const cloudServer = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const json = (obj) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    const parsed = body ? JSON.parse(body) : {};
    if (req.url === "/v1/chat/completions") {
      cloud.chatModels.push(parsed.model);
      return json({ choices: [{ message: { role: "assistant", content: "cloud reply" } }], usage: { total_tokens: 5 } });
    }
    if (req.url === "/v1/images/generations")
      return json({ data: [{ b64_json: Buffer.from("img-bytes").toString("base64") }] });
    res.writeHead(404); res.end("{}");
  });
});

let server, base, workerBase, owner, mod;
const logs = [];
const bridgeOpts = (extra = {}) => ({
  workerUrl: workerBase, secret: PAIRING_SECRET,
  pollInitialMs: 20, pollMaxMs: 50, heartbeatMs: 60_000, idleStopMs: 60_000,
  declarationRefreshMs: 10,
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
    new Promise((r) => cloudServer.listen(0, "127.0.0.1", r))
  ]);
  workerBase = `http://127.0.0.1:${workerServer.address().port}`;
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "pai-node-v330-fleet-"));
  process.env.OLLAMA_URL = `http://127.0.0.1:${ollamaServer.address().port}`;
  process.env.NODE_SECRET = "test-secret-at-least-24-chars-long!!";
  process.env.DISABLE_CRON = "1";
  process.env.NODE_ID = NODE_ID;
  process.env.NODE_NAME = "Proxmox Home";
  process.env.NODE_KIND = "proxmox";
  delete process.env.WORKER_URL;
  delete process.env.NODE_PAIRING_SECRET;
  mod = require("../src/server.js");
  server = mod.createServer();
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
  const provider = await call("POST", "/api/providers", {
    name: "MockCloud", baseUrl: `http://127.0.0.1:${cloudServer.address().port}/v1`,
    apiKey: "test-cloud-key", model: "cloud-model-x"
  }, owner);
  assert.equal(provider.status, 201);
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
  server.close(); workerServer.close(); ollamaServer.close(); cloudServer.close();
});

test("identity: env id/name/kind, slugify, kind normalization", () => {
  assert.deepEqual(mod._nodeIdentity(), { id: NODE_ID, name: "Proxmox Home", kind: "proxmox", idSource: "env" });
  assert.equal(mod._slugifyNodeId("Proxmox Home!"), "proxmox-home");
  assert.equal(mod._slugifyNodeId("  Oracle_ARM 1 "), "oracle-arm-1");
  assert.equal(mod._slugifyNodeId("!!!"), null);
  assert.equal(mod._slugifyNodeId(""), null);
  assert.equal(mod._normalizeNodeKind("InstaBox"), "instabox");
  assert.equal(mod._normalizeNodeKind("modal"), "modal");
  assert.equal(mod._normalizeNodeKind("banana"), "other");
  assert.equal(mod._normalizeNodeKind(undefined), "other");
});

test("identity: auto-generate + persist in data volume, stable across restarts", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pai-node-identity-"));
  const first = mod._loadNodeIdentity({ NODE_KIND: "oracle" }, dir);
  assert.match(first.id, /^oracle-[0-9a-f]{12}$/);
  assert.equal(first.kind, "oracle");
  assert.equal(first.name, first.id, "name defaults to id");
  assert.equal(first.idSource, "generated-persisted");
  assert.ok(fs.existsSync(path.join(dir, "node-identity.json")));
  const second = mod._loadNodeIdentity({ NODE_KIND: "oracle" }, dir);
  assert.equal(second.id, first.id, "same id after restart");
  assert.equal(second.idSource, "persisted");
  // Env id wins, is slugified, and persists so removing it later is stable.
  const envDir = fs.mkdtempSync(path.join(os.tmpdir(), "pai-node-identity-env-"));
  const fromEnv = mod._loadNodeIdentity({ NODE_ID: "My VPS 1", NODE_NAME: "  Main VPS ", NODE_KIND: "vps" }, envDir);
  assert.deepEqual(fromEnv, { id: "my-vps-1", name: "Main VPS", kind: "vps", idSource: "env" });
  const afterEnvRemoved = mod._loadNodeIdentity({}, envDir);
  assert.equal(afterEnvRemoved.id, "my-vps-1");
  assert.equal(afterEnvRemoved.idSource, "persisted");
  assert.equal(afterEnvRemoved.kind, "other", "kind comes from env each boot");
});

test("declaration heartbeat + claim headers + result modelUsed/nodeId", async () => {
  worker.queue.push({ id: "fleet-chat", type: "chat", nodeId: NODE_ID, payload: { message: "hello fleet" } });
  mod._startBridge(bridgeOpts());
  const result = await waitFor(() => worker.results.find((r) => r.id === "fleet-chat"), "fleet-chat result");
  assert.equal(result.status, "done");
  assert.equal(result.nodeId, NODE_ID);
  assert.equal(result.nodeIdHeader, NODE_ID, "x-node-id header on result");
  assert.equal(result.modelUsed, "qwen3:14b", "best local chat model picked");
  assert.equal(result.result.modelUsed, "qwen3:14b");
  assert.equal(result.result.nodeId, NODE_ID);
  assert.equal(result.result.reply, "reply-from-qwen3:14b");
  assert.ok(worker.claims.length >= 1);
  assert.ok(worker.claims.every((c) => c.nodeIdHeader === NODE_ID), "x-node-id on every claim");
  assert.ok(worker.claims.every((c) => c.secret === PAIRING_SECRET), "x-node-secret still on every claim");
  const heartbeat = worker.heartbeats.find((h) => h.nodeId === NODE_ID);
  assert.ok(heartbeat, "heartbeat carries declaration");
  assert.equal(heartbeat.nodeIdHeader, NODE_ID);
  assert.equal(heartbeat.name, "Proxmox Home");
  assert.equal(heartbeat.kind, "proxmox");
  for (const model of [...ollama.models, "cloud-model-x"])
    assert.ok(heartbeat.models.includes(model), `declared model ${model}`);
  assert.deepEqual(heartbeat.capabilities, ["chat", "browser", "screenshot", "code", "custom", "image", "agent_task", "model_export", "model_import"]);
  assert.ok(!JSON.stringify(heartbeat).includes("test-cloud-key"), "no keys in declaration");
  // Status API + /api/me + Settings UI show identity, never secrets.
  const status = await call("GET", "/api/bridge/status", null, owner);
  assert.equal(status.data.bridge.identity.id, NODE_ID);
  assert.ok(status.data.bridge.declaredModels.includes("cloud-model-x"));
  assert.deepEqual(status.data.bridge.capabilities, heartbeat.capabilities);
  assert.equal(status.data.bridge.env.NODE_ID, true);
  const me = await call("GET", "/api/me", null, owner);
  assert.deepEqual(me.data.node, { id: NODE_ID, name: "Proxmox Home", kind: "proxmox", idSource: "env" });
  const html = await (await fetch(base + "/")).text();
  assert.match(html, /Node identity \(fleet\)/);
  assert.match(html, /NODE_KIND/);
  assert.match(html, /VM Edition v3.11.0/);
  assert.ok(!html.includes(PAIRING_SECRET));
  await mod._stopBridge();
});

test("model selection heuristics + routing evaluation (pure)", () => {
  const declaration = {
    nodeId: "n1", name: "n1", kind: "other",
    localModels: [...ollama.models],
    cloudModels: [{ providerId: "p1", providerName: "MockCloud", model: "cloud-model-x" }],
    models: [...ollama.models, "cloud-model-x"],
    capabilities: ["chat", "browser", "screenshot", "code", "custom", "image", "agent_task"]
  };
  const select = (job, decl = declaration) => mod._selectModelForJob(job, decl);
  assert.equal(mod._modelSizeB("qwen3:14b"), 14);
  assert.equal(mod._modelSizeB("llama3.1:8b"), 8);
  assert.equal(mod._modelSizeB("nomic-embed-text"), 0);
  // Requested + present wins (local name, cloud model name, explicit target).
  assert.deepEqual(select({ type: "chat", payload: { model: "qwen3:4b" } }),
    { target: "local:qwen3:4b", modelUsed: "qwen3:4b", source: "requested" });
  assert.deepEqual(select({ type: "chat", payload: { model: "cloud-model-x" } }),
    { target: "cloud:p1", modelUsed: "cloud-model-x", source: "requested" });
  assert.equal(select({ type: "chat", payload: { target: "cloud:p1" } }).source, "requested");
  // Requested but missing -> best-available fallback.
  assert.deepEqual(select({ type: "chat", payload: { model: "llama3.1:70b" } }),
    { target: "local:qwen3:14b", modelUsed: "qwen3:14b", source: "fallback" });
  // Job-kind heuristics.
  assert.equal(select({ type: "code", payload: { message: "fix it" } }).modelUsed, "qwen2.5-coder:7b",
    "coder model beats larger general model for code");
  assert.equal(select({ type: "code", payload: { message: "fix it" } },
    { ...declaration, localModels: [...ollama.models, "qwen3-coder:30b"] }).modelUsed, "qwen3-coder:30b",
    "larger coder preferred");
  assert.equal(select({ type: "screenshot", payload: { message: "look" } }).modelUsed, "qwen2.5vl:7b",
    "vision model for screenshot jobs needing a model");
  assert.equal(select({ type: "chat", payload: { message: "hi" } }).modelUsed, "qwen3:14b");
  // Embedding models never picked; cloud when no usable local; none at all.
  assert.equal(select({ type: "chat", payload: {} },
    { ...declaration, localModels: ["nomic-embed-text"] }).modelUsed, "cloud-model-x");
  assert.deepEqual(select({ type: "chat", payload: {} },
    { ...declaration, localModels: ["nomic-embed-text"], cloudModels: [] }),
    { target: "auto", modelUsed: null, source: "none" });

  const evaluate = (job, decl = declaration) => mod._evaluateJobForNode(job, decl);
  assert.equal(evaluate({ type: "chat", nodeId: "other-node", payload: { message: "hi" } }).ok, false);
  assert.equal(evaluate({ type: "chat", payload: { message: "hi", nodeId: "other-node" } }).reason, "not-for-this-node");
  assert.equal(evaluate({ type: "chat", payload: { message: "hi", model: "llama3.1:70b" } }).ok, false,
    "unrouted + undeclared requested model");
  const routedMissing = evaluate({ type: "chat", nodeId: "n1", payload: { message: "hi", model: "llama3.1:70b" } });
  assert.equal(routedMissing.ok, true, "routed here + missing model runs with fallback");
  assert.equal(routedMissing.selection.modelUsed, "qwen3:14b");
  assert.equal(evaluate({ type: "chat", capability: "vision", payload: { message: "hi" } }).ok, false,
    "explicit undeclared capability");
  assert.equal(evaluate({ type: "screenshot", payload: { url: "https://example.com/", model: "llama3.1:70b" } }).ok, true,
    "direct-tool job: stray model field never mismatches");
  assert.equal(evaluate({ type: "bogus", payload: { message: "hi" } }).ok, true,
    "unknown type passes through to honest execution error");
  assert.equal(evaluate({ type: "screenshot", payload: { url: "https://example.com/" } },
    { ...declaration, capabilities: ["chat"] }).ok, false, "type capability not declared");
  assert.equal(select({ type: "chat", payload: { target: "auto", model: "qwen3:4b" } }).modelUsed, "qwen3:4b",
    "target auto does not hide an explicit model");
  assert.equal(select({ type: "chat", payload: { model: "nomic-embed-text" } }).source, "fallback",
    "embedding model never satisfies a chat request");
  assert.equal(evaluate({ type: "chat", payload: { message: "hi", model: "nomic-embed-text" } }).ok, false,
    "unrouted embedding-model request is not for this node");
});

test("mismatched jobs released without executing (release supported)", async () => {
  let executed = 0;
  const skippedBefore = mod._bridgeStatus().jobsSkipped;
  worker.releaseSupported = true;
  worker.queue.push(
    { id: "fleet-wrong-node", type: "chat", nodeId: "instabox-1", payload: { message: "hi" } },
    { id: "fleet-wrong-model", type: "chat", payload: { message: "hi", model: "llama3.1:70b" } },
    { id: "fleet-wrong-cap", type: "chat", capability: "vision", payload: { message: "hi" } },
    { id: "fleet-good", type: "chat", nodeId: NODE_ID, payload: { message: "hi", model: "qwen3:4b" } }
  );
  mod._startBridge(bridgeOpts({
    executeJob: async () => { executed += 1; return { reply: "mock executed" }; }
  }));
  const good = await waitFor(() => worker.results.find((r) => r.id === "fleet-good"), "fleet-good result");
  assert.equal(executed, 1, "only the matching job executed");
  assert.equal(good.modelUsed, "qwen3:4b");
  assert.equal(good.nodeId, NODE_ID);
  const releasedIds = worker.releases.map((r) => r.id);
  for (const id of ["fleet-wrong-node", "fleet-wrong-model", "fleet-wrong-cap"]) {
    assert.ok(releasedIds.includes(id), `${id} released`);
    assert.ok(!worker.results.some((r) => r.id === id), `${id} not reported as result`);
  }
  assert.ok(worker.releases.every((r) => r.reason === "not-for-this-node" && r.nodeId === NODE_ID && r.nodeIdHeader === NODE_ID));
  assert.equal(mod._bridgeStatus().jobsSkipped, skippedBefore + 3);
  await mod._stopBridge();
});

test("mismatched job, no release API: failed not-for-this-node, never executed", async () => {
  let executed = 0;
  worker.releaseSupported = false;
  worker.queue.push({ id: "fleet-no-release", type: "code", nodeId: "oracle-arm-1", payload: { command: "echo should-not-run" } });
  mod._startBridge(bridgeOpts({
    executeJob: async () => { executed += 1; return { reply: "should not happen" }; }
  }));
  const result = await waitFor(() => worker.results.find((r) => r.id === "fleet-no-release"), "fleet-no-release result");
  assert.equal(executed, 0, "mismatched job not executed");
  assert.equal(result.status, "error");
  assert.equal(result.reason, "not-for-this-node");
  assert.match(result.error, /not-for-this-node/);
  assert.equal(result.nodeId, NODE_ID);
  assert.equal(result.modelUsed, null);
  await mod._stopBridge();
  worker.releaseSupported = true;
  // Direct execution entry point also refuses mismatched jobs.
  const chatCallsBefore = ollama.chatModels.length;
  await assert.rejects(
    mod._executeBridgeJob({ id: "direct-wrong", type: "chat", payload: { message: "hi", nodeId: "other-node" } }),
    (e) => e.code === "NOT_FOR_THIS_NODE" && e.reason === "not-for-this-node"
  );
  assert.equal(ollama.chatModels.length, chatCallsBefore, "no model call for mismatched direct job");
});

test("requested cloud model + image job execute with modelUsed reporting", async () => {
  worker.queue.push(
    { id: "fleet-cloud", type: "chat", payload: { message: "hi cloud", model: "cloud-model-x" } },
    { id: "fleet-image", type: "image", nodeId: NODE_ID, payload: { prompt: "a cat" } },
    { id: "fleet-code-model", type: "code", payload: { message: "write a function" } }
  );
  mod._startBridge(bridgeOpts());
  const byId = {};
  await waitFor(() => {
    for (const r of worker.results) byId[r.id] = r;
    return ["fleet-cloud", "fleet-image", "fleet-code-model"].every((id) => byId[id]);
  }, "cloud/image/code results");
  assert.equal(byId["fleet-cloud"].status, "done");
  assert.equal(byId["fleet-cloud"].result.reply, "cloud reply");
  assert.equal(byId["fleet-cloud"].modelUsed, "cloud-model-x");
  assert.ok(cloud.chatModels.includes("cloud-model-x"));
  assert.equal(byId["fleet-image"].status, "done");
  assert.equal(Buffer.from(byId["fleet-image"].result.imageBase64, "base64").toString(), "img-bytes");
  assert.equal(byId["fleet-image"].modelUsed, null, "direct image job uses no chat model");
  assert.equal(byId["fleet-image"].nodeId, NODE_ID);
  assert.equal(byId["fleet-code-model"].modelUsed, "qwen2.5-coder:7b", "code job picks coder model end to end");
  await mod._stopBridge();
});

test("declaration model list refreshes (cache + periodic refresh)", async () => {
  mod._invalidateDeclarationCache();
  const tagsBefore = ollama.tagsCalls;
  const first = await mod._refreshDeclaration(mod._nodeIdentity(), { maxAgeMs: 60_000 });
  assert.ok(first.models.includes("qwen3:14b"));
  await mod._refreshDeclaration(mod._nodeIdentity(), { maxAgeMs: 60_000 });
  assert.equal(ollama.tagsCalls, tagsBefore + 1, "cached within refresh window");
  ollama.models = [...ollama.models, "llama3.1:8b"];
  try {
    const stale = await mod._refreshDeclaration(mod._nodeIdentity(), { maxAgeMs: 60_000 });
    assert.ok(!stale.models.includes("llama3.1:8b"), "still cached before refresh window");
    const fresh = await mod._refreshDeclaration(mod._nodeIdentity(), { force: true });
    assert.ok(fresh.models.includes("llama3.1:8b"), "newly installed model declared after refresh");
    assert.equal(ollama.tagsCalls, tagsBefore + 2);
  } finally {
    ollama.models = ollama.models.filter((m) => m !== "llama3.1:8b");
    mod._invalidateDeclarationCache();
  }
});

test("always-on node: NODE_IDLE_STOP_MINUTES=0 means never idle-stop", async () => {
  const saved = process.env.NODE_IDLE_STOP_MINUTES;
  try {
    delete process.env.NODE_IDLE_STOP_MINUTES;
    assert.equal(mod._bridgeIdleMinutes(), 10, "default stays 10 for auto-pausing machines");
    for (const value of ["0", "never", "off"]) {
      process.env.NODE_IDLE_STOP_MINUTES = value;
      assert.equal(mod._bridgeIdleMinutes(), 0);
    }
    process.env.NODE_IDLE_STOP_MINUTES = "99999";
    assert.equal(mod._bridgeIdleMinutes(), 24 * 60, "capped at 24h");
  } finally {
    if (saved === undefined) delete process.env.NODE_IDLE_STOP_MINUTES;
    else process.env.NODE_IDLE_STOP_MINUTES = saved;
  }
  const claimsBefore = worker.claims.length;
  mod._startBridge(bridgeOpts({ idleStopMinutes: 0, idleStopMs: undefined }));
  await new Promise((r) => setTimeout(r, 400));
  const status = mod._bridgeStatus();
  assert.equal(status.running, true, "still polling");
  assert.equal(status.idleStopMinutes, 0);
  assert.equal(status.idleDeadlineAt, null);
  assert.ok(worker.claims.length > claimsBefore, "keeps claiming");
  await mod._stopBridge();
});

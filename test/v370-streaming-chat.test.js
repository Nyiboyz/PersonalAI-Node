"use strict";
/** v3.7.0 streaming chat: params, think:false, trim, stall, cancel,
 * retry, empty guard, warm-up, SSE endpoint, bridge progress, UI audit. */
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const chatRequests = [];
const counts = {};
const mock = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const json = (obj, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    const parsed = body ? JSON.parse(body) : {};
    if (req.url === "/api/tags")
      return json({ models: [{ name: "nomic-embed-text", size: 1 }, { name: "qwen3:4b", size: 2 }] });
    if (req.url === "/api/ps")
      return json({ models: [{ name: "qwen3:4b", size: 2, expires_at: "2999-01-01T00:00:00Z" }] });
    if (req.url !== "/api/chat") return json({ error: "not found" }, 404);
    chatRequests.push(parsed);
    if (!parsed.messages?.length) return json({ message: { role: "assistant", content: "" }, done: true }); // warm-up
    const text = (parsed.messages || []).map((m) => m.content || "").join("\n");
    const ndjson = (chunks, delayMs = 25) => {
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      let i = 0;
      const timer = setInterval(() => {
        if (res.writableEnded) return clearInterval(timer);
        if (i < chunks.length) res.write(JSON.stringify(chunks[i++]) + "\n");
        else { clearInterval(timer); res.end(); }
      }, delayMs);
      res.on("close", () => clearInterval(timer));
    };
    const chunk = (content, extra = {}) => ({ message: { role: "assistant", content }, done: false, ...extra });
    if (text.includes("stall after token")) {
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      res.write(JSON.stringify(chunk("partial answer ")) + "\n");
      return; // then hang: stall watchdog must abort
    }
    if (text.includes("stall please") || text.includes("timeout please")) return; // hang, no token
    if (text.includes("empty please"))
      return ndjson([{ message: { role: "assistant", content: "<think>only thinking</think>" }, done: true, eval_count: 2 }], 1);
    if (text.includes("flaky please")) {
      counts.flaky = (counts.flaky || 0) + 1;
      if (counts.flaky === 1) return json({ error: "busy" }, 503);
      return ndjson([chunk("recovered"), { message: { role: "assistant", content: "" }, done: true, eval_count: 1, prompt_eval_count: 2 }], 1);
    }
    // default: streamed reply with a think block that must be stripped
    return ndjson([
      chunk("<think>hidden reasoning</think>Hel"),
      chunk("lo "),
      chunk("world"),
      { message: { role: "assistant", content: "" }, done: true, eval_count: 3, prompt_eval_count: 5 }
    ]);
  });
});

let app, server, base, ownerCookie;
before(async () => {
  await new Promise((r) => mock.listen(0, "127.0.0.1", r));
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "pai370-"));
  process.env.OLLAMA_URL = `http://127.0.0.1:${mock.address().port}`;
  process.env.DISABLE_CRON = "1";
  delete process.env.OLLAMA_THINK;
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
});
after(() => { server.closeAllConnections?.(); mock.closeAllConnections?.(); server.close(); mock.close(); });

test("v3.7.0 version + sane chat config + think:false for qwen3", () => {
  assert.equal(app.VERSION, "3.11.1");
  const cfg = app._chatConfig();
  assert.equal(cfg.qwen3Think, false);
  assert.ok(cfg.numCtx >= 1024 && cfg.numCtx <= 32768);
  assert.ok(cfg.numPredict >= 64 && cfg.numPredict <= 4096);
  assert.equal(cfg.stallMs, 120000);
  assert.equal(cfg.keepAlive, "30m");
  assert.equal(app._thinkForModel("qwen3:4b"), false);
  assert.equal(app._thinkForModel("qwen3:32b"), false);
  assert.equal(app._thinkForModel("llama3.1:8b"), false); // default off everywhere
});

test("stripThink + garbage guard", () => {
  assert.equal(app._stripThinkContent("<think>x</think>Hello").trim(), "Hello");
  assert.equal(app._stripThinkContent("<think>unclosed").trim(), "");
  assert.equal(app._isGarbageReply("<think>only</think>  "), true);
  assert.equal(app._isGarbageReply("real answer"), false);
});

test("history trimming keeps system + newest, drops orphan tool results", () => {
  const messages = [{ role: "system", content: "sys" }];
  for (let i = 0; i < 60; i++) messages.push({ role: i % 2 ? "assistant" : "user", content: `msg-${i} ` + "x".repeat(600) });
  messages.push({ role: "user", content: "final question" });
  const out = app._trimMessages(messages, { numCtx: 4096, numPredict: 1024, tools: [] });
  assert.equal(out.messages[0].role, "system");
  assert.equal(out.messages[out.messages.length - 1].content, "final question");
  assert.ok(out.messages.length <= 24, `kept ${out.messages.length}`);
  assert.ok(out.trimmedCount > 30);
  const orphan = app._trimMessages([
    { role: "system", content: "s" },
    { role: "tool", content: "old tool result" },
    { role: "user", content: "hi" }
  ], {});
  assert.ok(!orphan.messages.some((m) => m.role === "tool") || orphan.messages[1].role !== "tool");
});

test("auto target skips embedding model; explicit embedding target errors clearly", async () => {
  assert.equal(await app._resolveTarget("auto"), "local:qwen3:4b");
  await assert.rejects(() => app._resolveTarget("local:nomic-embed-text"), /embedding model/);
});

test("streaming call: tokens, params, think stripped, stats", async () => {
  const beforeCount = chatRequests.length;
  const deltas = [];
  const result = await app._callModel("local:qwen3:4b",
    [{ role: "system", content: "s" }, { role: "user", content: "stream please" }], [],
    { onToken: (d) => deltas.push(d), retryDelayMs: 5 });
  assert.equal(deltas.join(""), "Hello world");
  assert.equal(result.content, "Hello world");
  assert.equal(result.evalTokens, 3);
  assert.ok(result.elapsedMs >= 0 && result.firstTokenMs !== null);
  assert.ok(result.tokensPerSec > 0);
  const req = chatRequests[beforeCount];
  assert.equal(req.stream, true);
  assert.equal(req.think, false);
  assert.equal(req.keep_alive, "30m");
  assert.equal(req.options.num_ctx, 4096);
  assert.equal(req.options.num_predict, 1024);
});

test("stall watchdog: no token -> clear abort, no retry hang", async () => {
  const started = Date.now();
  await assert.rejects(
    () => app._callModel("local:qwen3:4b", [{ role: "user", content: "stall please" }], [],
      { stallMs: 300, timeoutMs: 10000, retryDelayMs: 5 }),
    (e) => e.code === "MODEL_STALLED" && /no token for/.test(e.message));
  assert.ok(Date.now() - started < 3000, "must abort at stall limit, not hang");
});

test("stall after partial token keeps partial on the error", async () => {
  await assert.rejects(
    () => app._callModel("local:qwen3:4b", [{ role: "user", content: "stall after token" }], [],
      { stallMs: 300, timeoutMs: 10000, retryDelayMs: 5 }),
    (e) => e.code === "MODEL_STALLED" && e.partial.includes("partial answer"));
});

test("overall timeout aborts with MODEL_TIMEOUT", async () => {
  await assert.rejects(
    () => app._callModel("local:qwen3:4b", [{ role: "user", content: "timeout please" }], [],
      { stallMs: 10000, timeoutMs: 400, retryDelayMs: 5 }),
    (e) => e.code === "MODEL_TIMEOUT");
});

test("cancel via AbortSignal -> CHAT_CANCELLED", async () => {
  const controller = new AbortController();
  await assert.rejects(
    () => app._callModel("local:qwen3:4b", [{ role: "user", content: "stream please" }], [],
      { signal: controller.signal, onToken: () => controller.abort(), retryDelayMs: 5 }),
    (e) => e.code === "CHAT_CANCELLED");
});

test("empty/garbage reply retried once then clear EMPTY_REPLY", async () => {
  const beforeCount = chatRequests.length;
  await assert.rejects(
    () => app._callModel("local:qwen3:4b", [{ role: "user", content: "empty please" }], [], { retryDelayMs: 5 }),
    (e) => e.code === "EMPTY_REPLY" && /empty reply twice/.test(e.message));
  assert.equal(chatRequests.length - beforeCount, 2);
});

test("503 before any token is retried once and recovers", async () => {
  const result = await app._callModel("local:qwen3:4b",
    [{ role: "user", content: "flaky please" }], [], { retryDelayMs: 5 });
  assert.equal(result.content, "recovered");
});

test("warm-up loads best chat model with same ctx/keep_alive/think:false", async () => {
  const beforeCount = chatRequests.length;
  const state = await app._warmUpModel({ attempts: 1, delayMs: 1 });
  assert.equal(state.status, "ready");
  assert.equal(state.model, "qwen3:4b"); // not the embedding model
  const req = chatRequests[beforeCount];
  assert.deepEqual(req.messages, []);
  assert.equal(req.think, false);
  assert.equal(req.keep_alive, "30m");
  assert.equal(req.options.num_ctx, 4096);
});

test("SSE /api/chat/stream delivers token + done with stats", async () => {
  const res = await fetch(base + "/api/chat/stream", {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: ownerCookie },
    body: JSON.stringify({ message: "stream please", target: "local:qwen3:4b", useTools: false })
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/event-stream/);
  const text = await res.text();
  assert.match(text, /event: token/);
  assert.match(text, /event: done/);
  const done = JSON.parse(/event: done\ndata: (.*)/.exec(text)[1]);
  assert.equal(done.reply, "Hello world");
  assert.ok(done.stats.elapsedMs >= 0);
  assert.ok(done.stats.tokensPerSec > 0);
  assert.equal(done.stats.model, "qwen3:4b");
  // stats persisted on the assistant message for the UI meta line
  const conv = await (await fetch(`${base}/api/conversations/${done.conversationId}`,
    { headers: { Cookie: ownerCookie } })).json();
  const assistant = conv.conversation.messages.filter((m) => m.role === "assistant").pop();
  assert.equal(assistant.meta.model, "qwen3:4b");
});

test("bridge chat job reports progress tokens + stats", async () => {
  const progress = [];
  const result = await app._executeBridgeJob(
    { id: "job-370", type: "chat", payload: { message: "stream please" } },
    { onProgress: (info) => progress.push(info) });
  assert.equal(result.reply, "Hello world");
  assert.ok(result.stats && result.stats.evalTokens > 0);
  assert.ok(progress.some((p) => p.phase === "generating" && p.tokens > 0),
    `progress events: ${JSON.stringify(progress)}`);
  assert.ok(progress.every((p) => p.jobId === "job-370"));
});

test("models/status expose warmup, loaded, chatConfig", async () => {
  const models = await (await fetch(base + "/api/models", { headers: { Cookie: ownerCookie } })).json();
  assert.equal(models.loaded[0].name, "qwen3:4b");
  assert.equal(models.chatConfig.qwen3Think, false);
  assert.ok(models.warmup);
  const status = await (await fetch(base + "/api/status")).json();
  assert.equal(status.hasModel, true);
  assert.ok(status.chatConfig.stallMs === 120000);
});

test("UI static audit: responsive, streaming, dashboard, no overflow traps", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
  for (const needle of [
    "/api/chat/stream", "stopChat", "renderDashboard", "history-toggle",
    "modal-sheet", "100dvh", "font-size:16px", "scrollbar-width:none",
    "minmax(min(260px,100%),1fr)", "minmax(min(200px,100%),1fr)",
    "overflow-x:clip", "min-height:44px", "tok/s", "closeDrawer",
    "embeddings only — cannot chat", "VM Edition v3.11.1"
  ]) assert.ok(html.includes(needle), `UI missing: ${needle}`);
  assert.ok(!html.includes("minmax(260px,1fr)"), "unclamped grid minmax overflows phones");
  assert.ok(!/<table[\s>]/.test(html), "tables replaced with cards for mobile");
  assert.ok(!/\bconfirm\(/.test(html) && !/\bprompt\(/.test(html), "native dialogs replaced with sheets");
  const compose = fs.readFileSync(path.join(__dirname, "..", "docker-compose.yml"), "utf8");
  for (const key of ["OLLAMA_KEEP_ALIVE", "OLLAMA_STALL_TIMEOUT_MS", "OLLAMA_WARMUP", "OLLAMA_NUM_CTX"])
    assert.ok(compose.includes(key), `compose must pass ${key} to the app container`);
});

test("bridge loop busy heartbeat carries progress; result carries stats", async () => {
  const heartbeats = [], results = [];
  let claimed = false;
  const fetchImpl = async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : null;
    const reply = (obj, status = 200) => ({
      ok: status < 300, status,
      json: async () => obj, text: async () => JSON.stringify(obj)
    });
    if (url.endsWith("/api/node/heartbeat")) { heartbeats.push(body); return reply({ ok: true }); }
    if (url.endsWith("/api/node/claim")) {
      if (claimed) return reply(null, 204);
      claimed = true;
      return reply({ job: { id: "prog-1", type: "chat", payload: { message: "hi" } } });
    }
    if (url.endsWith("/api/node/result")) { results.push(body); return reply({ ok: true }); }
    return reply({ ok: true });
  };
  app._startBridge({
    workerUrl: "https://worker.example", secret: "test-secret",
    fetchImpl, pollInitialMs: 10, pollMaxMs: 20, heartbeatMs: 60000,
    idleStopMinutes: 0, log: () => {}, warn: () => {},
    executeJob: async (job, context) => {
      context.onProgress({ phase: "generating", tokens: 42, model: "qwen3:4b" });
      return { reply: "ok", modelUsed: "qwen3:4b", stats: { tokensPerSec: 9.5, evalTokens: 42, elapsedMs: 4400 } };
    }
  });
  const deadline = Date.now() + 5000;
  while (!results.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  await app._stopBridge();
  assert.equal(results.length, 1);
  assert.equal(results[0].stats.tokensPerSec, 9.5);
  const busy = heartbeats.find((h) => h.status === "busy" && h.progress);
  assert.ok(busy, `busy heartbeat with progress: ${JSON.stringify(heartbeats.map((h) => h.status))}`);
  assert.equal(busy.progress.jobId, "prog-1");
  assert.ok("tokens" in busy.progress && "elapsedMs" in busy.progress && "phase" in busy.progress);
});

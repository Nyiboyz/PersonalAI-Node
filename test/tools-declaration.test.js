"use strict";
/**
 * PersonalAI Node v3.6 tests (Worker v2.15 contract):
 * tools/connectors heartbeat declaration (no secrets), per-job
 * allowedTools/toolPolicies filtering, Worker approval round-trip
 * (approve / deny / expired / timeout), legacy jobs unchanged, and
 * tool_test jobs. Mock Worker + mock Ollama (scripted tool calls).
 */
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const PAIRING_SECRET = "test-pairing-secret-value";
const NODE_ID = "tools-node";

// ---- mock Worker (claim/heartbeat/result/release + approval) ----
const worker = {
  queue: [], heartbeats: [], results: [], releases: [],
  approvals: [], approvalPolls: [], approvalById: {}, decisions: {}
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
      worker.releases.push({ ...parsed, ...seen });
      return json({ ok: true, requeued: true });
    }
    if (req.url === "/api/node/approval" && req.method === "POST") {
      const id = `appr-${worker.approvals.length + 1}`;
      worker.approvals.push({ id, ...parsed, ...seen });
      worker.approvalById[id] = worker.decisions[parsed.toolId] || "approved";
      return json({ id, status: "pending" }, 201);
    }
    const approvalMatch = /^\/api\/node\/approval\/(.+)$/.exec(req.url);
    if (approvalMatch && req.method === "GET") {
      const id = decodeURIComponent(approvalMatch[1]);
      worker.approvalPolls.push({ id, ...seen });
      const decision = worker.approvalById[id];
      if (!decision) return json({ error: "not found" }, 404);
      return json({ id, status: decision === "pending-forever" ? "pending" : decision });
    }
    return json({ error: "not found" }, 404);
  });
});

// ---- mock Ollama: scripted tool calls via CALL:<name>:<json> ----
const ollama = { chatRequests: [] };
const ollamaServer = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const json = (obj) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    if (req.url === "/api/tags") return json({ models: [{ name: "qwen3:4b", size: 1000 }] });
    if (req.url === "/api/chat") {
      const parsed = JSON.parse(body || "{}");
      ollama.chatRequests.push({
        model: parsed.model,
        tools: (parsed.tools || []).map((t) => t.function.name),
        messages: parsed.messages || []
      });
      const toolMessage = [...(parsed.messages || [])].reverse().find((m) => m.role === "tool");
      if (toolMessage)
        return json({ message: { role: "assistant", content: `final:${toolMessage.content}` }, prompt_eval_count: 3, eval_count: 4 });
      const userText = [...(parsed.messages || [])].reverse().find((m) => m.role === "user")?.content || "";
      const call = /^CALL:([a-zA-Z0-9_-]+):(\{.*\})$/s.exec(userText.trim());
      if (call)
        return json({
          message: {
            role: "assistant", content: "",
            tool_calls: [{ id: "call-1", function: { name: call[1], arguments: JSON.parse(call[2]) } }]
          },
          prompt_eval_count: 3, eval_count: 4
        });
      return json({ message: { role: "assistant", content: "plain reply" }, prompt_eval_count: 3, eval_count: 4 });
    }
    res.writeHead(404); res.end("{}");
  });
});

let server, base, workerBase, owner, mod, connectorId, dataDir;
const logs = [];
const bridgeOpts = (extra = {}) => ({
  workerUrl: workerBase, secret: PAIRING_SECRET,
  pollInitialMs: 20, pollMaxMs: 50, heartbeatMs: 60_000, idleStopMs: 60_000,
  declarationRefreshMs: 10, approvalPollMs: 20, approvalTimeoutMs: 5000,
  log: (m) => logs.push(String(m)), warn: (m) => logs.push(String(m)),
  ...extra
});
async function waitFor(fn, label, timeoutMs = 10000) {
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
async function runJobs(jobs, opts = {}) {
  worker.queue.push(...jobs);
  mod._startBridge(bridgeOpts(opts));
  try {
    const byId = {};
    await waitFor(() => {
      for (const r of worker.results) byId[r.id] = r;
      return jobs.every((j) => byId[j.id]);
    }, `results for ${jobs.map((j) => j.id).join(",")}`);
    return byId;
  } finally {
    await mod._stopBridge();
  }
}
const lastChatRequest = () => ollama.chatRequests[ollama.chatRequests.length - 1];

before(async () => {
  await Promise.all([
    new Promise((r) => workerServer.listen(0, "127.0.0.1", r)),
    new Promise((r) => ollamaServer.listen(0, "127.0.0.1", r))
  ]);
  workerBase = `http://127.0.0.1:${workerServer.address().port}`;
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pai-node-v360-tools-"));
  process.env.DATA_DIR = dataDir;
  process.env.OLLAMA_URL = `http://127.0.0.1:${ollamaServer.address().port}`;
  process.env.NODE_SECRET = "test-secret-at-least-24-chars-long!!";
  process.env.DISABLE_CRON = "1";
  process.env.NODE_ID = NODE_ID;
  process.env.NODE_NAME = "Tools Node";
  process.env.NODE_KIND = "vps";
  delete process.env.WORKER_URL;
  delete process.env.NODE_PAIRING_SECRET;
  mod = require("../src/server.js");
  server = mod.createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
  const setup = await call("POST", "/api/setup", { name: "Kyaw", email: "kyaw@example.com", password: "long-password-1" });
  assert.equal(setup.status, 201);
  owner = setup.setCookie.split(";")[0];
  // A secret + webhook custom tool + MCP connector whose URLs/headers/
  // commands must never appear in the declaration.
  assert.equal((await call("POST", "/api/secrets", { name: "webhook_token", value: "super-secret-value-123" }, owner)).status, 200);
  assert.equal((await call("POST", "/api/custom-tools", {
    name: "double", kind: "js", description: "Double a number", code: "return { doubled: args.n * 2 };",
    allowlist: [], params: { n: "number" }, enabled: true
  }, owner)).status, 201);
  assert.equal((await call("POST", "/api/custom-tools", {
    name: "notify-hook", kind: "webhook", description: "Notify", url: "https://example.com/hook?token=abc",
    headers: { Authorization: "Bearer {{secret:webhook_token}}" }, params: { message: "string" }, enabled: true
  }, owner)).status, 201);
  const connector = await call("POST", "/api/connectors", {
    name: "Files MCP", transport: "stdio", command: "npx secret-command --token abc",
    headers: { Authorization: "Bearer {{secret:webhook_token}}" }
  }, owner);
  assert.equal(connector.status, 201);
  connectorId = connector.data.item.id;
  // Simulate a completed Discover so the connector is ready with tools.
  mod._db().connectors.find((c) => c.id === connectorId).cachedTools = [
    { name: "read_file", description: "Read a file", inputSchema: { properties: { path: { type: "string" } } } }
  ];
});
after(async () => {
  await mod._stopBridge();
  server.close(); workerServer.close(); ollamaServer.close();
});

test("declaration: tools + connectors exact public shape, no secrets", async () => {
  assert.equal(mod.VERSION, "3.11.1");
  const declaration = mod._publicDeclaration(await mod._refreshDeclaration(mod._nodeIdentity(), { force: true }));
  assert.ok(Array.isArray(declaration.tools) && declaration.tools.length >= 16);
  for (const tool of declaration.tools)
    assert.deepEqual(Object.keys(tool).sort(), ["danger", "description", "enabled", "id", "kind", "name", "policy"],
      `tool ${tool.id} carries only the contract fields`);
  const byId = Object.fromEntries(declaration.tools.map((t) => [t.id, t]));
  assert.deepEqual(
    (({ kind, policy, enabled, danger }) => ({ kind, policy, enabled, danger }))(byId.calculator),
    { kind: "builtin", policy: "auto", enabled: true, danger: "safe" });
  assert.equal(byId.sandbox_run.policy, "ask");
  assert.equal(byId.sandbox_run.danger, "ask");
  assert.equal(byId["plugin:example-echo:echo"].kind, "plugin-js");
  assert.equal(byId["plugin:example-echo:echo"].policy, "auto");
  assert.equal(byId["plugin:example-webhook:notify"].enabled, false, "disabled plugin tool declared disabled");
  assert.ok(Object.values(byId).some((t) => t.kind === "custom-js" && t.name === "double"));
  assert.ok(Object.values(byId).some((t) => t.kind === "custom-webhook" && t.name === "notify-hook"));
  assert.equal(byId[`mcp:${connectorId}:read_file`].kind, "mcp");

  for (const connector of declaration.connectors)
    assert.deepEqual(Object.keys(connector).sort(), ["id", "kind", "name", "status", "toolCount"],
      `connector ${connector.id} carries only the contract fields`);
  const files = declaration.connectors.find((c) => c.id === connectorId);
  assert.deepEqual(files, { id: connectorId, name: "Files MCP", kind: "mcp-stdio", status: "ready", toolCount: 1 });
  const pluginConnector = declaration.connectors.find((c) => c.name === "Filesystem (sandbox) via plugin");
  assert.deepEqual(pluginConnector, {
    id: "plugin:example-mcp:filesystem-sandbox-via-plugin",
    name: "Filesystem (sandbox) via plugin", kind: "mcp-stdio", status: "available", toolCount: 0
  });

  const serialized = JSON.stringify(declaration);
  for (const leak of ["super-secret-value-123", "webhook_token", "example.com/hook", "secret-command", "Authorization", "Bearer", "{{secret"])
    assert.ok(!serialized.includes(leak), `declaration must not contain ${leak}`);

  // Local never policy is reflected in the declaration.
  mod._db().toolSettings.web_search = { enabled: true, policy: "never" };
  try {
    assert.equal(mod._declaredTools().find((t) => t.id === "web_search").policy, "never");
    assert.equal(mod._effectiveToolPolicy("web_search", { web_search: "auto" }), "never",
      "local never wins over payload auto");
  } finally {
    delete mod._db().toolSettings.web_search;
  }
  assert.equal(mod._effectiveToolPolicy("sandbox_run", { sandbox_run: "auto" }), "auto",
    "payload policy governs auto vs ask for the job");
  assert.equal(mod._effectiveToolPolicy("sandbox_run", {}), "ask", "missing payload policy falls back to local");
  assert.equal(mod._effectiveToolPolicy("sandbox_run", { sandbox_run: "bogus" }), "ask", "invalid payload policy ignored");

  // The heartbeat itself carries tools/connectors + v3.7.0.
  mod._startBridge(bridgeOpts());
  try {
    const heartbeat = await waitFor(
      () => worker.heartbeats.find((h) => h.nodeId === NODE_ID && Array.isArray(h.tools)),
      "heartbeat with tools declaration");
    assert.equal(heartbeat.version, "3.11.1");
    assert.ok(heartbeat.tools.some((t) => t.id === "calculator"));
    assert.ok(heartbeat.connectors.some((c) => c.id === connectorId && c.status === "ready"));
    assert.ok(!JSON.stringify(heartbeat).includes("super-secret-value-123"));
  } finally {
    await mod._stopBridge();
  }
  const status = mod._bridgeStatus();
  assert.ok(status.declaredTools.some((t) => t.id === "calculator"));
  assert.ok(status.declaredConnectors.some((c) => c.id === connectorId));
});

test("allowedTools filtering (pure): intersection, never excluded, empty = none", () => {
  const names = (defs) => defs.map((d) => d._realId);
  assert.deepEqual(names(mod._toolDefinitionsForModel(["calculator", "file_write"], { file_write: "never" })),
    ["calculator"], "payload never excluded");
  assert.deepEqual(names(mod._toolDefinitionsForModel([], {})), [], "empty allowedTools offers nothing");
  assert.deepEqual(
    names(mod._toolDefinitionsForModel(["calculator", "no-such-tool", "plugin:example-echo:echo", "plugin:example-webhook:notify"], {})),
    ["calculator", "plugin:example-echo:echo"], "unknown + disabled tools dropped from the intersection");
  const legacy = names(mod._toolDefinitionsForModel(undefined, undefined));
  assert.ok(legacy.includes("calculator") && legacy.includes("sandbox_run"), "no allowedTools = legacy full set");
  mod._db().toolSettings.calculator = { enabled: true, policy: "never" };
  try {
    assert.deepEqual(names(mod._toolDefinitionsForModel(["calculator"], { calculator: "auto" })), [],
      "local never excluded even when allowed + payload auto");
  } finally {
    delete mod._db().toolSettings.calculator;
  }
});

test("restricted chat: only allowedTools offered/executed, toolsUsed reported", async () => {
  const byId = await runJobs([{
    id: "job-allowed", type: "chat", nodeId: NODE_ID,
    payload: {
      message: 'CALL:calculator:{"expression":"6*7"}',
      allowedTools: ["calculator"], toolPolicies: { calculator: "auto" }
    }
  }]);
  assert.equal(byId["job-allowed"].status, "done");
  assert.match(byId["job-allowed"].result.reply, /42/);
  assert.deepEqual(byId["job-allowed"].result.toolsUsed, ["calculator"]);
  assert.equal(byId["job-allowed"].result.nodeId, NODE_ID);
  assert.deepEqual(lastChatRequest().tools, ["calculator"], "tool-result turn still restricted");
  const firstRequest = ollama.chatRequests[ollama.chatRequests.length - 2];
  assert.deepEqual(firstRequest.tools, ["calculator"], "only the allowed tool was offered");
});

test("restricted chat: model calling a disallowed tool is refused, never executed", async () => {
  const approvalsBefore = worker.approvals.length;
  const byId = await runJobs([{
    id: "job-disallowed", type: "chat", nodeId: NODE_ID,
    payload: {
      message: 'CALL:sandbox_run:{"command":"echo pwned-marker"}',
      allowedTools: ["calculator"], toolPolicies: { calculator: "auto" }
    }
  }]);
  assert.equal(byId["job-disallowed"].status, "done");
  assert.deepEqual(byId["job-disallowed"].result.toolsUsed, []);
  assert.match(byId["job-disallowed"].result.reply, /not allowed for this job/);
  assert.ok(!byId["job-disallowed"].result.reply.includes("pwned-marker\\n"), "command output absent: not executed");
  assert.equal(worker.approvals.length, approvalsBefore, "no approval requested for a disallowed tool");
});

test("approval approved: POST contract + poll, then tool executes", async () => {
  worker.decisions.sandbox_run = "approved";
  const byId = await runJobs([{
    id: "job-approve", type: "chat", nodeId: NODE_ID,
    payload: {
      message: 'CALL:sandbox_run:{"command":"echo approved-run"}',
      allowedTools: ["sandbox_run"], toolPolicies: { sandbox_run: "ask" }
    }
  }]);
  assert.equal(byId["job-approve"].status, "done");
  assert.match(byId["job-approve"].result.reply, /approved-run/);
  assert.deepEqual(byId["job-approve"].result.toolsUsed, ["sandbox_run"]);
  const approval = worker.approvals.find((a) => a.jobId === "job-approve");
  assert.ok(approval, "approval was requested");
  assert.equal(approval.nodeId, NODE_ID);
  assert.equal(approval.toolId, "sandbox_run");
  assert.equal(approval.toolName, "Coding sandbox run");
  assert.deepEqual(approval.args, { command: "echo approved-run" });
  assert.equal(approval.secret, PAIRING_SECRET, "pairing secret header on approval POST");
  assert.equal(approval.nodeIdHeader, NODE_ID, "x-node-id header on approval POST");
  assert.ok(worker.approvalPolls.some((p) => p.id === approval.id && p.secret === PAIRING_SECRET),
    "approval polled with pairing secret header");
});

test("approval denied: tool skipped with note to model, reply still completes", async () => {
  worker.decisions.file_write = "denied";
  const byId = await runJobs([{
    id: "job-deny", type: "chat", nodeId: NODE_ID,
    payload: {
      message: 'CALL:file_write:{"path":"denied.txt","content":"should not exist"}',
      allowedTools: ["file_write"], toolPolicies: { file_write: "ask" }
    }
  }]);
  assert.equal(byId["job-deny"].status, "done");
  assert.deepEqual(byId["job-deny"].result.toolsUsed, []);
  assert.match(byId["job-deny"].result.reply, /approval denied/);
  assert.match(byId["job-deny"].result.reply, /Do not retry/);
  const sandboxRoot = path.join(dataDir, "sandbox");
  const written = fs.existsSync(sandboxRoot)
    ? fs.readdirSync(sandboxRoot, { recursive: true }).filter((f) => String(f).endsWith("denied.txt"))
    : [];
  assert.deepEqual(written, [], "denied tool was not executed");
});

test("approval expired + approval timeout: both skip the tool", async () => {
  worker.decisions.calculator = "expired";
  const expired = await runJobs([{
    id: "job-expired", type: "chat", nodeId: NODE_ID,
    payload: {
      message: 'CALL:calculator:{"expression":"1+1"}',
      allowedTools: ["calculator"], toolPolicies: { calculator: "ask" }
    }
  }]);
  assert.equal(expired["job-expired"].status, "done");
  assert.deepEqual(expired["job-expired"].result.toolsUsed, []);
  assert.match(expired["job-expired"].result.reply, /approval expired/);

  worker.decisions.calculator = "pending-forever";
  const timedOut = await runJobs([{
    id: "job-approval-timeout", type: "chat", nodeId: NODE_ID,
    payload: {
      message: 'CALL:calculator:{"expression":"2+2"}',
      allowedTools: ["calculator"], toolPolicies: { calculator: "ask" }
    }
  }], { approvalPollMs: 20, approvalTimeoutMs: 150 });
  assert.equal(timedOut["job-approval-timeout"].status, "done");
  assert.deepEqual(timedOut["job-approval-timeout"].result.toolsUsed, []);
  assert.match(timedOut["job-approval-timeout"].result.reply, /approval expired/);
  const approval = worker.approvals.find((a) => a.jobId === "job-approval-timeout");
  assert.ok(worker.approvalPolls.filter((p) => p.id === approval.id).length >= 2, "polled repeatedly until timeout");
  delete worker.decisions.calculator;
});

test("legacy chat job (no allowedTools): ask tools still auto-run, no approval", async () => {
  const approvalsBefore = worker.approvals.length;
  const byId = await runJobs([{
    id: "job-legacy", type: "chat", nodeId: NODE_ID,
    payload: { message: 'CALL:sandbox_run:{"command":"echo legacy-run"}' }
  }]);
  assert.equal(byId["job-legacy"].status, "done");
  assert.match(byId["job-legacy"].result.reply, /legacy-run/);
  assert.deepEqual(byId["job-legacy"].result.toolsUsed, ["sandbox_run"]);
  assert.equal(worker.approvals.length, approvalsBefore, "legacy job requests no Worker approval");
  const firstRequest = ollama.chatRequests[ollama.chatRequests.length - 2];
  assert.ok(firstRequest.tools.length > 5, "legacy job offered the full enabled tool set");
});

test("tool_test: direct preapproved execution + honest errors + local policy", async () => {
  const approvalsBefore = worker.approvals.length;
  mod._db().toolSettings.web_search = { enabled: true, policy: "never" };
  let byId;
  try {
    byId = await runJobs([
      { id: "tt-calc", type: "tool_test", nodeId: NODE_ID, payload: { toolId: "calculator", args: { expression: "2+3" } } },
      { id: "tt-plugin", type: "tool_test", nodeId: NODE_ID, payload: { toolId: "plugin:example-echo:echo", args: { text: "hi" } } },
      { id: "tt-ask", type: "tool_test", nodeId: NODE_ID, payload: { toolId: "sandbox_run", args: { command: "echo tool-test-run" } } },
      { id: "tt-unknown", type: "tool_test", nodeId: NODE_ID, payload: { toolId: "no-such-tool", args: {} } },
      { id: "tt-never", type: "tool_test", nodeId: NODE_ID, payload: { toolId: "web_search", args: { query: "x" } } },
      { id: "tt-disabled", type: "tool_test", nodeId: NODE_ID, payload: { toolId: "plugin:example-webhook:notify", args: { message: "x" } } },
      { id: "tt-missing", type: "tool_test", nodeId: NODE_ID, payload: { args: {} } }
    ]);
  } finally {
    delete mod._db().toolSettings.web_search;
  }
  assert.equal(byId["tt-calc"].status, "done");
  assert.equal(byId["tt-calc"].result.toolId, "calculator");
  assert.deepEqual(byId["tt-calc"].result.result, { result: 5 });
  assert.deepEqual(byId["tt-calc"].result.toolsUsed, ["calculator"]);
  assert.equal(byId["tt-calc"].result.nodeId, NODE_ID);
  assert.equal(byId["tt-calc"].modelUsed, null, "tool_test needs no chat model");
  assert.equal(byId["tt-plugin"].status, "done");
  assert.equal(byId["tt-plugin"].result.result.echo, "hi");
  assert.equal(byId["tt-ask"].status, "done", "ask-policy tool runs preapproved in tool_test");
  assert.match(byId["tt-ask"].result.result.stdout, /tool-test-run/);
  assert.equal(worker.approvals.length, approvalsBefore, "tool_test never requests approval");
  assert.equal(byId["tt-unknown"].status, "error");
  assert.match(byId["tt-unknown"].error, /Tool not found on this Node: no-such-tool/);
  assert.equal(byId["tt-never"].status, "error");
  assert.match(byId["tt-never"].error, /disabled by policy/);
  assert.equal(byId["tt-disabled"].status, "error");
  assert.match(byId["tt-disabled"].error, /disabled by policy/);
  assert.equal(byId["tt-missing"].status, "error");
  assert.match(byId["tt-missing"].error, /needs toolId/);
});

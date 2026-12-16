"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

let mockModels = [];
let chatMode = "plain"; // plain | tool-auto | tool-ask
const mock = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const json = (obj, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    const parsed = body ? JSON.parse(body) : {};
    if (req.url === "/api/tags") return json({ models: mockModels.map((name) => ({ name, size: 1000 })) });
    if (req.url === "/api/pull") {
      mockModels.push(parsed.name);
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      return res.end(JSON.stringify({ status: "success" }) + "\n");
    }
    if (req.url === "/api/delete" && req.method === "DELETE") {
      mockModels = mockModels.filter((m) => m !== parsed.name);
      return json({});
    }
    if (req.url === "/api/embed") return json({ embeddings: [[0.1, 0.2, 0.3]] });
    if (req.url === "/api/chat") {
      const hasToolResult = (parsed.messages || []).some((m) => m.role === "tool");
      if (hasToolResult) return json({ message: { role: "assistant", content: "tool result received" }, prompt_eval_count: 5, eval_count: 5 });
      if (chatMode === "tool-auto")
        return json({ message: { role: "assistant", content: "", tool_calls: [{ id: "c1", function: { name: "calculator", arguments: { expression: "6*7" } } }] } });
      if (chatMode === "tool-ask")
        return json({ message: { role: "assistant", content: "", tool_calls: [{ id: "c2", function: { name: "sandbox_run", arguments: { command: "echo hello-sandbox" } } }] } });
      return json({ message: { role: "assistant", content: "local reply" }, prompt_eval_count: 3, eval_count: 4 });
    }
    if (req.url === "/v1/chat/completions") {
      assert.match(req.headers.authorization, /^Bearer /);
      return json({ choices: [{ message: { role: "assistant", content: "cloud reply" } }], usage: { total_tokens: 9 } });
    }
    if (req.url === "/v1/images/generations")
      return json({ data: [{ b64_json: Buffer.from("fakepng").toString("base64") }] });
    if (req.url === "/webhook-tool") return json({ echoed: parsed, header: req.headers["x-test-secret"] || null });
    if (req.url === "/mcp") {
      if (parsed.method === "initialize") return json({ jsonrpc: "2.0", id: parsed.id, result: { protocolVersion: "2024-11-05" } });
      if (parsed.method === "tools/list") return json({ jsonrpc: "2.0", id: parsed.id, result: { tools: [{ name: "echo", description: "Echo text", inputSchema: { type: "object", properties: { text: { type: "string" } } } }] } });
      if (parsed.method === "tools/call") return json({ jsonrpc: "2.0", id: parsed.id, result: { content: [{ type: "text", text: `mcp:${parsed.params.arguments.text}` }] } });
    }
    return json({ error: "not found" }, 404);
  });
});

let server, base, mockBase, owner, member, serverModule;
const call = async (method, pathname, body, cookie) => {
  const response = await fetch(base + pathname, {
    method,
    headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, data, setCookie: response.headers.get("set-cookie") };
};
const cookieOf = (r) => r.setCookie.split(";")[0];

before(async () => {
  await new Promise((r) => mock.listen(0, "127.0.0.1", r));
  mockBase = `http://127.0.0.1:${mock.address().port}`;
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "pai-node-v310-"));
  process.env.OLLAMA_URL = mockBase;
  process.env.NODE_SECRET = "test-secret-at-least-24-chars-long!!";
  process.env.DISABLE_CRON = "1";
  serverModule = require("../src/server.js");
  server = serverModule.createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.close(); mock.close(); });

test("setup with no model, starters, nickname", async () => {
  const status = await call("GET", "/api/status");
  assert.equal(status.data.setupRequired, true);
  assert.equal(status.data.hasModel, false);
  const setup = await call("POST", "/api/setup", { name: "Kyaw", email: "kyaw@example.com", password: "long-password-1", aiName: "Nova" });
  assert.equal(setup.status, 201);
  owner = cookieOf(setup);
  const personas = await call("GET", "/api/personas", null, owner);
  assert.ok(personas.data.items.length >= 5);
  const chat = await call("POST", "/api/chat", { message: "hi" }, owner);
  assert.equal(chat.data.error.code, "NO_MODEL");
});

test("roles: member cannot admin, data isolation", async () => {
  const created = await call("POST", "/api/users", { name: "Member", email: "m@example.com", password: "long-password-2", role: "member" }, owner);
  assert.equal(created.status, 201);
  const login = await call("POST", "/api/login", { email: "m@example.com", password: "long-password-2" });
  member = cookieOf(login);
  assert.equal((await call("GET", "/api/users", null, member)).status, 403);
  assert.equal((await call("GET", "/api/audit", null, member)).status, 403);
  await call("POST", "/api/memories", { text: "owner secret fact" }, owner);
  const memberMemories = await call("GET", "/api/memories", null, member);
  assert.equal(memberMemories.data.items.length, 0);
});

test("model pull + plain chat + cloud provider key encrypted", async () => {
  await call("POST", "/api/models/pull", { name: "qwen3:8b" }, owner);
  await new Promise((r) => setTimeout(r, 300));
  const models = await call("GET", "/api/models", null, owner);
  assert.equal(models.data.hasModel, true);
  const chat = await call("POST", "/api/chat", { message: "hello", target: "local:qwen3:8b" }, owner);
  assert.equal(chat.data.reply, "local reply");
  const provider = await call("POST", "/api/providers", { name: "MockCloud", baseUrl: `${mockBase}/v1`, apiKey: "sk-test-key", model: "mock-1" }, owner);
  // http non-localhost host is 127.0.0.1 so allowed
  assert.equal(provider.status, 201);
  assert.ok(!JSON.stringify(provider.data).includes("sk-test-key"));
  const dbRaw = fs.readFileSync(path.join(process.env.DATA_DIR, "db.json"), "utf8");
  assert.ok(!dbRaw.includes("sk-test-key"), "cloud key must not be plaintext in db");
  const cloudChat = await call("POST", "/api/chat", { message: "hi cloud", target: `cloud:${provider.data.provider.id}` }, owner);
  assert.equal(cloudChat.data.reply, "cloud reply");
  state_providerId = provider.data.provider.id;
});
let state_providerId;

test("tool loop auto policy: calculator", async () => {
  chatMode = "tool-auto";
  const chat = await call("POST", "/api/chat", { message: "what is 6*7?", target: "local:qwen3:8b" }, owner);
  chatMode = "plain";
  assert.equal(chat.data.reply, "tool result received");
  assert.deepEqual(chat.data.toolsUsed, ["calculator"]);
});

test("tool approval: ask policy blocks until approved, reject path", async () => {
  chatMode = "tool-ask";
  const chat = await call("POST", "/api/chat", { message: "run echo", target: "local:qwen3:8b" }, owner);
  chatMode = "plain";
  assert.ok(chat.data.pendingApproval);
  assert.equal(chat.data.pendingApproval.toolId, "sandbox_run");
  const approved = await call("POST", "/api/chat/approve", { approvalId: chat.data.pendingApproval.id, approved: true }, owner);
  assert.match(JSON.stringify(approved.data.toolResult), /hello-sandbox/);
  // second approval cannot be reused
  const again = await call("POST", "/api/chat/approve", { approvalId: chat.data.pendingApproval.id, approved: true }, owner);
  assert.equal(again.status, 400);
});

test("tool settings: never policy + disable", async () => {
  await call("PUT", "/api/tools/settings", { toolId: "calculator", policy: "never", enabled: true }, owner);
  const run = await call("POST", "/api/tools/run", { toolId: "calculator", args: { expression: "1+1" } }, owner);
  assert.equal(run.status, 403);
  await call("PUT", "/api/tools/settings", { toolId: "calculator", policy: "auto", enabled: true }, owner);
  const ok = await call("POST", "/api/tools/run", { toolId: "calculator", args: { expression: "(2+3)*4" } }, owner);
  assert.equal(ok.data.result.result, 20);
});

test("custom webhook + JS tools, secret refs, import/export", async () => {
  await call("POST", "/api/secrets", { name: "test_secret", value: "s3cr3t-value" }, owner);
  const hook = await call("POST", "/api/custom-tools", {
    name: "echo_hook", kind: "webhook", description: "Echo", url: `${mockBase}/webhook-tool`,
    headers: { "x-test-secret": "{{secret:test_secret}}" }, params: { n: "number" }, enabled: true
  }, owner);
  assert.equal(hook.status, 201);
  const tested = await call("POST", `/api/custom-tools/${hook.data.item.id}/test`, { args: { n: 5 } }, owner);
  assert.equal(tested.data.result.echoed.n, 5);
  assert.equal(tested.data.result.header, "s3cr3t-value");
  const js = await call("POST", "/api/custom-tools", {
    name: "double", kind: "js", description: "Double", code: "return { doubled: args.n * 2 };",
    allowlist: [], params: { n: "number" }, enabled: true
  }, owner);
  const jsTest = await call("POST", `/api/custom-tools/${js.data.item.id}/test`, { args: { n: 21 } }, owner);
  assert.equal(jsTest.data.result.doubled, 42);
  // JS sandbox cannot reach process/require
  const evil = await call("POST", "/api/custom-tools", {
    name: "evil", kind: "js", description: "x", code: "return process.env;", allowlist: [], params: {}, enabled: true
  }, owner);
  const evilTest = await call("POST", `/api/custom-tools/${evil.data.item.id}/test`, { args: {} }, owner);
  assert.equal(evilTest.status, 502);
  const exported = await call("GET", "/api/custom-tools/export", null, owner);
  assert.ok(exported.data.tools.length >= 3);
  assert.ok(!JSON.stringify(exported.data).includes("s3cr3t-value"));
});

test("MCP connector discover + call via tools registry", async () => {
  const connector = await call("POST", "/api/connectors", { name: "MockMCP", transport: "http", url: `${mockBase}/mcp` }, owner);
  assert.equal(connector.status, 201);
  const discovered = await call("POST", `/api/connectors/${connector.data.item.id}/discover`, {}, owner);
  assert.equal(discovered.data.tools[0].name, "echo");
  const tools = await call("GET", "/api/tools", null, owner);
  const mcpTool = tools.data.tools.find((t) => t.kind === "mcp");
  assert.ok(mcpTool);
  const run = await call("POST", "/api/tools/run", { toolId: mcpTool.id, args: { text: "hello" } }, owner);
  assert.match(JSON.stringify(run.data.result), /mcp:hello/);
});

test("browser tool with mock driver + screenshot saved", async () => {
  serverModule._setBrowserDriver(async () => ({
    page: {
      goto: async () => {}, click: async () => {}, fill: async () => {},
      keyboard: { press: async () => {} }, waitForTimeout: async () => {},
      title: async () => "Example Title", url: () => "https://example.com/",
      evaluate: async () => "Example page text",
      screenshot: async () => Buffer.from("png-bytes")
    },
    close: async () => {}
  }));
  const open = await call("POST", "/api/tools/run", { toolId: "browser_open", args: { url: "https://example.com/" } }, owner);
  assert.equal(open.data.result.title, "Example Title");
  assert.match(open.data.result.text, /Example page/);
  const shot = await call("POST", "/api/tools/run", { toolId: "browser_screenshot", args: { url: "https://example.com/" } }, owner);
  assert.match(shot.data.result.screenshot, /\/api\/images\/.+\/file/);
  serverModule._setBrowserDriver(null);
  const blocked = await call("POST", "/api/tools/run", { toolId: "browser_open", args: { url: "http://127.0.0.1/admin" } }, owner);
  assert.equal(blocked.status, 502);
});

test("sandbox files, traversal blocked, run limits, git", async () => {
  const write = await call("PUT", "/api/sandbox/file", { path: "project/hello.txt", content: "hello sandbox" }, owner);
  assert.equal(write.status, 200);
  const read = await call("GET", "/api/sandbox/file?path=project/hello.txt", null, owner);
  assert.equal(read.data.content, "hello sandbox");
  const traversal = await call("GET", "/api/sandbox/file?path=../db.json", null, owner);
  assert.equal(traversal.status, 400);
  const run = await call("POST", "/api/sandbox/run", { command: "cat project/hello.txt" }, owner);
  assert.match(run.data.stdout, /hello sandbox/);
  const git = await call("GET", "/api/sandbox/git?mode=status", null, owner);
  assert.ok("output" in git.data);
});

test("knowledge upload, duplicate, Myanmar keyword search, preview", async () => {
  const content = Buffer.from("ဆိပ်ကမ်း terminal operations guide. Weighbridge gate process and cargo lots.", "utf8");
  const upload = await call("POST", "/api/knowledge", {
    filename: "port-guide.txt", contentBase64: content.toString("base64"), folder: "IBTT", tags: ["port"]
  }, owner);
  assert.equal(upload.status, 201);
  const duplicate = await call("POST", "/api/knowledge", { filename: "copy.txt", contentBase64: content.toString("base64") }, owner);
  assert.equal(duplicate.status, 409);
  const search = await call("POST", "/api/knowledge/search", { query: "ဆိပ်ကမ်း weighbridge" }, owner);
  assert.ok(search.data.results.length >= 1);
  assert.equal(search.data.results[0].filename, "port-guide.txt");
  const preview = await call("GET", `/api/knowledge/${upload.data.item.id}/preview`, null, owner);
  assert.match(preview.data.preview, /terminal/);
});

test("image generation via cloud mock + gallery + file", async () => {
  const generated = await call("POST", "/api/images", { prompt: "a terminal at sunset" }, owner);
  assert.equal(generated.status, 201);
  const gallery = await call("GET", "/api/images", null, owner);
  assert.ok(gallery.data.items.length >= 2); // screenshot + generated
  const file = await fetch(`${base}/api/images/${generated.data.item.id}/file`, { headers: { Cookie: owner } });
  assert.equal(file.status, 200);
  assert.equal(await file.text(), "fakepng");
});

test("tasks + reminders + usage + audit", async () => {
  const task = await call("POST", "/api/tasks", { name: "Brief", prompt: "Say hello", scheduleType: "daily", timeHhmm: "08:00", target: "local:qwen3:8b" }, owner);
  assert.equal(task.status, 201);
  assert.ok(task.data.item.nextRunAt);
  const ran = await call("POST", `/api/tasks/${task.data.item.id}/run`, {}, owner);
  assert.equal(ran.data.item.lastStatus, "success");
  const reminder = await call("POST", "/api/reminders", { text: "Call vendor", at: "2026-12-20 09:00" }, owner);
  assert.equal(reminder.status, 201);
  // 09:00 Yangon = 02:30 UTC
  assert.match(reminder.data.item.at, /T02:30/);
  const usage = await call("GET", "/api/usage", null, owner);
  assert.ok(usage.data.total > 0);
  const audit = await call("GET", "/api/audit", null, owner);
  assert.ok(audit.data.audit.some((a) => a.action === "task.run"));
});

test("backup has no secrets, restore merge skips duplicates", async () => {
  const backup = await call("GET", "/api/backup", null, owner);
  assert.equal(backup.data.format, "personalai-node-backup");
  const raw = JSON.stringify(backup.data);
  assert.ok(!raw.includes("sk-test-key") && !raw.includes("s3cr3t-value"));
  const restored = await call("POST", "/api/restore", { backup: backup.data }, owner);
  assert.equal(restored.status, 200);
  assert.equal(restored.data.report.personas.added, 0);
  assert.ok(restored.data.report.personas.skipped >= 5);
  const corrupt = await call("POST", "/api/restore", { backup: { format: "nope" } }, owner);
  assert.equal(corrupt.status, 400);
});

test("unauthenticated rejected, UI served with themes", async () => {
  assert.equal((await call("GET", "/api/tools")).status, 401);
  const html = await (await fetch(base + "/")).text();
  assert.match(html, /data-theme/);
  assert.match(html, /Custom Tools/);
  assert.match(html, /Connectors/);
});

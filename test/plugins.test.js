"use strict";
const { test, before } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

let mod;
before(() => {
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "pai-node-v340-plugins-"));
  delete process.env.PLUGINS_DIR; // default: repo plugins/
  mod = require("../src/server.js");
});

test("example plugins load and appear in unified registry", () => {
  const ids = mod._plugins().map((p) => p.id);
  assert.ok(ids.includes("example-echo"));
  assert.ok(ids.includes("example-webhook"));
  assert.ok(ids.includes("example-mcp"));
  const tools = mod._allTools();
  const echo = tools.find((t) => t.id === "plugin:example-echo:echo");
  assert.ok(echo, "plugin echo tool in registry");
  assert.equal(echo.kind, "plugin-js");
  assert.equal(echo.policy, "auto");
  assert.equal(echo.enabled, true);
  const notify = tools.find((t) => t.id === "plugin:example-webhook:notify");
  assert.equal(notify.enabled, false, "disabled template stays disabled");
  assert.equal(notify.policy, "ask");
});

test("plugin JS tool executes through executeTool", async () => {
  const user = { id: "u1", email: "owner@example.com" };
  const result = await mod._executeTool(user, "plugin:example-echo:word-count", { text: "hello brave world" });
  assert.equal(result.words, 3);
  await assert.rejects(
    () => mod._executeTool(user, "plugin:example-webhook:notify", { message: "x" }),
    /disabled|not found/i
  );
});

test("manifest validation rejects bad plugins", () => {
  assert.ok(mod._validatePluginManifest({ id: "Bad Id!", name: "x" }).length > 0);
  assert.ok(mod._validatePluginManifest({ id: "ok", name: "x", tools: [{ id: "t", kind: "webhook" }] })
    .some((e) => /url/.test(e)));
  assert.deepEqual(mod._validatePluginManifest({ id: "ok", name: "x", tools: [] }), []);
});

test("broken plugin folder is skipped, good one still loads", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pai-plugins-"));
  fs.mkdirSync(path.join(dir, "broken"));
  fs.writeFileSync(path.join(dir, "broken", "plugin.json"), "{not json");
  fs.mkdirSync(path.join(dir, "good-one"));
  fs.writeFileSync(path.join(dir, "good-one", "plugin.json"),
    JSON.stringify({ id: "good-one", name: "Good", tools: [] }));
  const { plugins, errors } = mod._loadPlugins(dir);
  assert.deepEqual(plugins.map((p) => p.id), ["good-one"]);
  assert.equal(errors.length, 1);
});

const test = require("node:test"); const assert = require("node:assert");
process.env.DATA_DIR = require("node:fs").mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "pai361-"));
const app = require("../src/server.js");
test("v3.7.0 chat+custom capabilities declared when ollama online/model present", () => {
  const caps = app._nodeCapabilities({ localModels: ["qwen3:4b"], cloudProviders: [], browser: false });
  assert.ok(caps.includes("chat")); assert.ok(caps.includes("custom"));
});
test("v3.7.0 bridge job before owner setup auto-creates locked system owner", () => {
  const u = app._bridgeOwner(); assert.equal(u.role, "owner"); assert.equal(u.system, true);
  assert.equal(app._bridgeOwner().id, u.id);
});
test("v3.7.0 version", () => assert.equal(app.VERSION, "3.11.2"));

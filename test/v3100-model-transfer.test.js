"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { Writable } = require("node:stream");
const mt = require("../src/model-transfer");

function fakeOllamaDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pai-models-"));
  const blob = Buffer.from("GGUF-fake-model-weights-".repeat(1000));
  const digest = crypto.createHash("sha256").update(blob).digest("hex");
  const config = Buffer.from(JSON.stringify({ model_format: "gguf" }));
  const configDigest = crypto.createHash("sha256").update(config).digest("hex");
  fs.mkdirSync(path.join(dir, "blobs"), { recursive: true });
  fs.writeFileSync(path.join(dir, "blobs", `sha256-${digest}`), blob);
  fs.writeFileSync(path.join(dir, "blobs", `sha256-${configDigest}`), config);
  const manifestDir = path.join(dir, "manifests", "registry.ollama.ai", "library", "qwen3");
  fs.mkdirSync(manifestDir, { recursive: true });
  fs.writeFileSync(path.join(manifestDir, "4b"), JSON.stringify({
    schemaVersion: 2,
    config: { digest: `sha256:${configDigest}`, size: config.length },
    layers: [{ mediaType: "application/vnd.ollama.image.model", digest: `sha256:${digest}`, size: blob.length }]
  }));
  return { dir, digest };
}
const collect = () => { const chunks = []; return { stream: new Writable({ write(c, e, cb) { chunks.push(c); cb(); } }), buffer: () => Buffer.concat(chunks) }; };

test("export/import roundtrip restores model with checksums", async () => {
  const { dir, digest } = fakeOllamaDir();
  const out = collect();
  const meta = await mt.exportModelTar(dir, "qwen3:4b", out.stream);
  assert.equal(meta.model, "qwen3:4b");
  assert.equal(meta.files.length, 3);
  const archive = path.join(dir, "export.tar");
  fs.writeFileSync(archive, out.buffer());
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "pai-dest-"));
  const result = await mt.importModelArchive(dest, archive);
  assert.equal(result.model, "qwen3:4b");
  assert.ok(fs.existsSync(path.join(dest, "blobs", `sha256-${digest}`)));
  assert.ok(fs.existsSync(path.join(dest, "manifests", "registry.ollama.ai", "library", "qwen3", "4b")));
  const again = await mt.collectModelFiles(dest, "qwen3:4b");
  assert.equal(again.files.length, 3);
});

test("traversal and unexpected entries rejected", async () => {
  assert.throws(() => mt.safeEntryPath("../evil"), /Unsafe/);
  assert.throws(() => mt.safeEntryPath("/etc/passwd"), /Unsafe/);
  assert.throws(() => mt.safeEntryPath("blobs/../../evil"), /Unsafe/);
  assert.throws(() => mt.safeEntryPath("random.txt"), /Unexpected/);
  assert.equal(mt.safeEntryPath("blobs/sha256-" + "a".repeat(64)), "blobs/sha256-" + "a".repeat(64));
});

test("corrupt blob checksum rejected, nothing committed", async () => {
  const { dir, digest } = fakeOllamaDir();
  const out = collect();
  await mt.exportModelTar(dir, "qwen3:4b", out.stream);
  const buf = Buffer.from(out.buffer());
  const idx = buf.indexOf("GGUF-fake-model-weights-");
  buf[idx + 30] ^= 0xff;
  const archive = path.join(dir, "corrupt.tar");
  fs.writeFileSync(archive, buf);
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "pai-dest-"));
  await assert.rejects(() => mt.importModelArchive(dest, archive), /Checksum mismatch/);
  assert.ok(!fs.existsSync(path.join(dest, "blobs", `sha256-${digest}`)));
});

test("gguf import registers manifest+blob, bad magic rejected", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pai-gguf-"));
  const gguf = path.join(dir, "model.gguf");
  fs.writeFileSync(gguf, Buffer.concat([Buffer.from("GGUF"), Buffer.alloc(10000, 7)]));
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "pai-dest-"));
  const result = await mt.importGguf(dest, gguf, "my-model:7b");
  assert.equal(result.model, "my-model:7b");
  const collected = await mt.collectModelFiles(dest, "my-model:7b");
  assert.equal(collected.files.length, 3);
  const bad = path.join(dir, "bad.gguf");
  fs.writeFileSync(bad, "not a model");
  await assert.rejects(() => mt.importGguf(dest, bad, "bad:1b"), /Not a GGUF/);
});

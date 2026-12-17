"use strict";
/** v3.11.1 Worker-mediated model export/import: mock Worker chunk
 *  upload (hash/order/retry), complete payload, import assembly +
 *  sha256 verification, temp cleanup, bridge job integration. */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { Writable } = require("node:stream");
const mt = require("../src/model-transfer");
const wmt = require("../src/worker-model-transfer");

const SECRET = "test-pairing-secret";
const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const tmpDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const tempLeftovers = (dataDir) => {
  const dir = path.join(dataDir, "model-transfers");
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
};

function fakeOllamaDir(model = "qwen3", tag = "4b", blobBytes = 30000) {
  const dir = tmpDir("pai-models-");
  const blob = Buffer.alloc(blobBytes);
  for (let i = 0; i < blobBytes; i++) blob[i] = i % 251;
  const digest = sha256(blob);
  const config = Buffer.from(JSON.stringify({ model_format: "gguf" }));
  const configDigest = sha256(config);
  fs.mkdirSync(path.join(dir, "blobs"), { recursive: true });
  fs.writeFileSync(path.join(dir, "blobs", `sha256-${digest}`), blob);
  fs.writeFileSync(path.join(dir, "blobs", `sha256-${configDigest}`), config);
  const manifestDir = path.join(dir, "manifests", "registry.ollama.ai", "library", model);
  fs.mkdirSync(manifestDir, { recursive: true });
  fs.writeFileSync(path.join(manifestDir, tag), JSON.stringify({
    schemaVersion: 2,
    config: { digest: `sha256:${configDigest}`, size: config.length },
    layers: [{ mediaType: "application/vnd.ollama.image.model", digest: `sha256:${digest}`, size: blob.length }]
  }));
  return { dir, digest };
}
async function tarBuffer(modelsDir, name) {
  const chunks = [];
  const out = new Writable({ write(c, e, cb) { chunks.push(c); cb(); } });
  await mt.exportModelTar(modelsDir, name, out);
  return Buffer.concat(chunks);
}
const res = (status, { json = null, body = null, headers = {} } = {}) => ({
  ok: status >= 200 && status < 300, status,
  text: async () => (body ? body.toString() : JSON.stringify(json ?? {})),
  json: async () => json,
  arrayBuffer: async () => (body ?? Buffer.alloc(0)).buffer.slice(
    (body ?? Buffer.alloc(0)).byteOffset, (body ?? Buffer.alloc(0)).byteOffset + (body ?? Buffer.alloc(0)).length),
  headers: { get: (name) => headers[name.toLowerCase()] ?? null }
});
const baseOpts = (extra) => ({
  workerUrl: "https://worker.example", secret: SECRET, nodeId: "proxmox-1",
  chunkBytes: 4096, retryDelayMs: 1, log: () => {}, ...extra
});

test("contract defaults: 8MB chunks, 3 retries, transferId validation", () => {
  assert.equal(wmt.CHUNK_BYTES, 8 * 1024 * 1024);
  assert.equal(wmt.MAX_RETRIES, 3);
  assert.equal(wmt.validateTransferId("abc-123_X.y"), "abc-123_X.y");
  assert.throws(() => wmt.validateTransferId("../evil"), /transferId/);
  assert.throws(() => wmt.validateTransferId(""), /transferId/);
  assert.equal(wmt.exportFilename("qwen3:4b"), "qwen3-4b.personalai-model.tar");
});

test("export: chunks in order with per-chunk sha256 + pairing headers, retry, complete payload, temp cleanup", async () => {
  const { dir: modelsDir } = fakeOllamaDir();
  const dataDir = tmpDir("pai-data-");
  const calls = [];
  const received = new Map();
  let chunk1Attempts = 0;
  const progress = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, method: opts.method, headers: opts.headers, body: opts.body });
    assert.equal(opts.headers["x-node-secret"], SECRET, "pairing secret on every call");
    assert.equal(opts.headers["x-node-id"], "proxmox-1");
    const chunkMatch = /\/api\/node\/model-transfer\/tx-1\/chunk\?index=(\d+)$/.exec(url);
    if (chunkMatch) {
      const index = Number(chunkMatch[1]);
      assert.equal(opts.method, "POST");
      assert.equal(opts.headers["x-chunk-sha256"], sha256(opts.body), "chunk hash header matches raw body");
      assert.equal(Number(opts.headers["Content-Length"]), opts.body.length);
      if (index === 1 && ++chunk1Attempts === 1) return res(500, { body: Buffer.from("boom") });
      received.set(index, Buffer.from(opts.body));
      return res(200, { json: { ok: true } });
    }
    if (url.endsWith("/api/node/model-transfer/tx-1/complete")) {
      assert.equal(opts.method, "POST");
      return res(200, { json: { ok: true } });
    }
    throw new Error(`unexpected URL ${url}`);
  };
  const result = await wmt.exportModelToWorker(baseOpts({
    fetchImpl, transferId: "tx-1", model: "qwen3:4b", modelsDir, dataDir,
    onProgress: (p) => progress.push(p)
  }));
  assert.equal(result.transferId, "tx-1");
  assert.equal(result.filename, "qwen3-4b.personalai-model.tar");
  assert.ok(result.totalBytes > 4096, "multi-chunk export");
  // Chunk indexes uploaded strictly in order (retry of 1 aside).
  const chunkIndexes = calls.filter((c) => c.url.includes("/chunk?"))
    .map((c) => Number(/index=(\d+)$/.exec(c.url)[1]));
  const chunks = Math.ceil(result.totalBytes / 4096);
  assert.deepEqual(chunkIndexes, [0, 1, 1, ...Array.from({ length: chunks - 2 }, (_, i) => i + 2)]);
  assert.equal(chunk1Attempts, 2, "failed chunk retried");
  // Reassembled upload is exactly the tar the result hash describes.
  const assembled = Buffer.concat(Array.from({ length: chunks }, (_, i) => received.get(i)));
  assert.equal(assembled.length, result.totalBytes);
  assert.equal(sha256(assembled), result.sha256);
  // Complete payload is exactly the contract shape, sent last.
  const complete = calls.at(-1);
  assert.ok(complete.url.endsWith("/complete"));
  assert.deepEqual(JSON.parse(complete.body), {
    chunks, totalBytes: result.totalBytes, sha256: result.sha256, filename: result.filename
  });
  assert.ok(progress.some((p) => p.phase === "uploading" && p.percent > 0 && p.detail.includes("chunk")));
  assert.equal(progress.at(-1).phase, "done");
  assert.deepEqual(tempLeftovers(dataDir), [], "temp tar deleted after export");
});

test("export: chunk failing all retries fails job, no complete, temp cleanup; 401 fails fast", async () => {
  const { dir: modelsDir } = fakeOllamaDir();
  const dataDir = tmpDir("pai-data-");
  let attempts = 0, completes = 0;
  const fetch500 = async (url) => {
    if (url.includes("/chunk?")) { attempts += 1; return res(500, { body: Buffer.from("down") }); }
    completes += 1; return res(200, { json: {} });
  };
  await assert.rejects(
    () => wmt.exportModelToWorker(baseOpts({ fetchImpl: fetch500, transferId: "tx-2", model: "qwen3:4b", modelsDir, dataDir })),
    /chunk 1\/\d+ upload failed after 4 attempts/);
  assert.equal(attempts, 4, "first attempt + 3 retries");
  assert.equal(completes, 0, "complete never sent");
  assert.deepEqual(tempLeftovers(dataDir), [], "temp tar deleted after failure");

  let attempts401 = 0;
  const fetch401 = async () => { attempts401 += 1; return res(401, { body: Buffer.from("no") }); };
  await assert.rejects(
    () => wmt.exportModelToWorker(baseOpts({ fetchImpl: fetch401, transferId: "tx-3", model: "qwen3:4b", modelsDir, dataDir })),
    /401.*NODE_PAIRING_SECRET/);
  assert.equal(attempts401, 1, "auth failure not retried");
  assert.deepEqual(tempLeftovers(dataDir), []);
});

test("import: meta + parts assembled in order (part retry), sha256 verified, model imported, temp cleanup", async () => {
  const { dir: sourceDir, digest } = fakeOllamaDir();
  const tar = await tarBuffer(sourceDir, "qwen3:4b");
  const chunkBytes = 4096;
  const chunks = Math.ceil(tar.length / chunkBytes);
  const destDir = tmpDir("pai-dest-");
  const dataDir = tmpDir("pai-data-");
  const calls = [];
  let part0Attempts = 0;
  const fetchImpl = async (url, opts) => {
    calls.push(url);
    assert.equal(opts.headers["x-node-secret"], SECRET);
    assert.equal(opts.headers["x-node-id"], "proxmox-1");
    if (url.endsWith("/api/node/model-transfer/tx-4/meta"))
      return res(200, { json: { transfer: {
        filename: "qwen3-4b.personalai-model.tar", totalBytes: tar.length,
        sha256: sha256(tar), chunks, chunkBytes, model: "qwen3:4b" } } });
    const partMatch = /\/part\?index=(\d+)$/.exec(url);
    if (partMatch) {
      const index = Number(partMatch[1]);
      if (index === 0 && ++part0Attempts === 1) return res(503, { body: Buffer.from("busy") });
      const part = tar.subarray(index * chunkBytes, (index + 1) * chunkBytes);
      return res(200, { body: Buffer.from(part), headers: { "x-chunk-sha256": sha256(part) } });
    }
    throw new Error(`unexpected URL ${url}`);
  };
  const progress = [];
  const result = await wmt.importModelFromWorker(baseOpts({
    fetchImpl, transferId: "tx-4", modelsDir: destDir, dataDir,
    onProgress: (p) => progress.push(p)
  }));
  assert.equal(result.model, "qwen3:4b");
  assert.equal(result.transferId, "tx-4");
  assert.equal(result.totalBytes, tar.length);
  assert.equal(result.sha256, sha256(tar));
  assert.ok(fs.existsSync(path.join(destDir, "blobs", `sha256-${digest}`)), "blob imported");
  assert.ok(fs.existsSync(path.join(destDir, "manifests", "registry.ollama.ai", "library", "qwen3", "4b")));
  assert.equal(part0Attempts, 2, "failed part retried");
  assert.ok(calls[0].endsWith("/meta"), "meta fetched first");
  assert.ok(progress.some((p) => p.phase === "downloading" && p.detail.includes("part")));
  assert.deepEqual(tempLeftovers(dataDir), [], "temp archive deleted after import");
});

test("import: whole-file sha256 mismatch imports nothing and cleans up; meta without sha256 refused", async () => {
  const { dir: sourceDir } = fakeOllamaDir();
  const tar = await tarBuffer(sourceDir, "qwen3:4b");
  const destDir = tmpDir("pai-dest-");
  const dataDir = tmpDir("pai-data-");
  const fetchImpl = async (url) => {
    if (url.endsWith("/meta"))
      return res(200, { json: { filename: "qwen3-4b.personalai-model.tar",
        totalBytes: tar.length, sha256: "0".repeat(64), chunks: 1, chunkBytes: tar.length } });
    if (url.includes("/part?")) return res(200, { body: Buffer.from(tar) });
    throw new Error(`unexpected URL ${url}`);
  };
  await assert.rejects(
    () => wmt.importModelFromWorker(baseOpts({ fetchImpl, transferId: "tx-5", modelsDir: destDir, dataDir })),
    /checksum mismatch.*nothing imported/);
  assert.ok(!fs.existsSync(path.join(destDir, "manifests")), "nothing imported on mismatch");
  assert.deepEqual(tempLeftovers(dataDir), [], "temp deleted after mismatch");

  assert.throws(() => wmt.normalizeTransferMeta({ filename: "x.tar", totalBytes: 10, chunks: 1 }, "tx"),
    /no valid sha256/);
  // chunks derived from totalBytes + default 8MB chunking when absent.
  const meta = wmt.normalizeTransferMeta(
    { filename: "x.tar", totalBytes: 20 * 1024 * 1024, sha256: "a".repeat(64) }, "tx");
  assert.equal(meta.chunks, 3);
  assert.equal(meta.chunkBytes, 8 * 1024 * 1024);
});

test("import: .gguf part download registers model under payload modelName", async () => {
  const gguf = Buffer.concat([Buffer.from("GGUF"), Buffer.alloc(20000, 7)]);
  const destDir = tmpDir("pai-dest-");
  const dataDir = tmpDir("pai-data-");
  const chunkBytes = 8192;
  const chunks = Math.ceil(gguf.length / chunkBytes);
  const fetchImpl = async (url) => {
    if (url.endsWith("/meta"))
      return res(200, { json: { filename: "my-model.gguf", totalBytes: gguf.length,
        sha256: sha256(gguf), chunks, chunkBytes } });
    const partMatch = /\/part\?index=(\d+)$/.exec(url);
    if (partMatch) {
      const index = Number(partMatch[1]);
      return res(200, { body: Buffer.from(gguf.subarray(index * chunkBytes, (index + 1) * chunkBytes)) });
    }
    throw new Error(`unexpected URL ${url}`);
  };
  const result = await wmt.importModelFromWorker(baseOpts({
    fetchImpl, transferId: "tx-6", modelName: "my-model:7b", modelsDir: destDir, dataDir
  }));
  assert.equal(result.model, "my-model:7b");
  const collected = await mt.collectModelFiles(destDir, "my-model:7b");
  assert.equal(collected.files.length, 3);
  assert.deepEqual(tempLeftovers(dataDir), []);
});

// ---- bridge job integration (server.js) ----
test("bridge jobs model_export/model_import: capabilities, execution, audit, health version", async () => {
  const { dir: modelsDir } = fakeOllamaDir();
  const dataDir = tmpDir("pai-node-v3110-");
  process.env.DATA_DIR = dataDir;
  process.env.OLLAMA_URL = "http://127.0.0.1:1"; // offline: declaration still works
  process.env.DISABLE_CRON = "1";
  process.env.NODE_ID = "proxmox-1";
  delete process.env.WORKER_URL;
  delete process.env.NODE_PAIRING_SECRET;
  const app = require("../src/server.js");
  assert.equal(app.VERSION, "3.11.1");
  const caps = app._nodeCapabilities({ localModels: [], cloudProviders: [], browser: false });
  assert.ok(caps.includes("model_export") && caps.includes("model_import"), "capabilities declared");
  // Routing double-check: export job is for this node even though the
  // payload model is not a declared chat model.
  const declaration = { nodeId: "proxmox-1", models: [], localModels: [], cloudModels: [],
    capabilities: caps };
  const verdict = app._evaluateJobForNode(
    { id: "j1", type: "model_export", payload: { transferId: "tx-7", model: "qwen3:4b" } }, declaration);
  assert.equal(verdict.ok, true);
  assert.equal(verdict.capability, "model_export");

  const server = app.createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const health = await (await fetch(`http://127.0.0.1:${server.address().port}/health`)).json();
    assert.deepEqual(health, { ok: true, service: "personalai-node", version: "3.11.1" });

    const uploaded = new Map();
    let completeBody = null;
    const fetchImpl = async (url, opts) => {
      assert.equal(opts.headers["x-node-secret"], SECRET);
      const chunkMatch = /\/chunk\?index=(\d+)$/.exec(url);
      if (chunkMatch) { uploaded.set(Number(chunkMatch[1]), Buffer.from(opts.body)); return res(200, { json: { ok: true } }); }
      if (url.endsWith("/complete")) { completeBody = JSON.parse(opts.body); return res(200, { json: { ok: true } }); }
      throw new Error(`unexpected URL ${url}`);
    };
    const cfg = {
      workerUrl: "https://worker.example", secret: SECRET,
      identity: { id: "proxmox-1", name: "proxmox-1", kind: "proxmox" },
      fetchImpl, log: () => {}, warn: () => {},
      modelTransferChunkBytes: 4096, modelTransferRetryDelayMs: 1,
      modelTransferModelsDir: modelsDir, modelTransferDataDir: dataDir
    };
    const progress = [];
    const result = await app._executeBridgeJob(
      { id: "job-export-1", type: "model_export", payload: { transferId: "tx-7", model: "qwen3:4b" } },
      { cfg, declaration, verdict, onProgress: (p) => progress.push(p) });
    assert.equal(result.transferId, "tx-7");
    assert.equal(result.filename, "qwen3-4b.personalai-model.tar");
    assert.equal(result.nodeId, "proxmox-1");
    assert.equal(completeBody.sha256, result.sha256);
    assert.equal(completeBody.totalBytes, result.totalBytes);
    const assembled = Buffer.concat(
      Array.from({ length: completeBody.chunks }, (_, i) => uploaded.get(i)));
    assert.equal(sha256(assembled), result.sha256);
    assert.ok(progress.some((p) => p.phase === "uploading" && p.transferId === "tx-7"),
      "progress heartbeat carries transfer progress");
    const auditActions = app._db().audit.map((a) => a.action);
    assert.ok(auditActions.includes("model.export_worker_started"), "audit start logged");
    assert.ok(auditActions.includes("model.exported_worker"), "audit success logged");
    assert.deepEqual(tempLeftovers(dataDir), [], "temp deleted after bridge export");

    // No bridge config -> honest error, nothing executed.
    await assert.rejects(
      () => app._executeBridgeJob(
        { id: "job-export-2", type: "model_export", payload: { transferId: "tx-8", model: "qwen3:4b" } },
        { declaration, verdict: app._evaluateJobForNode(
          { id: "job-export-2", type: "model_export", payload: { transferId: "tx-8", model: "qwen3:4b" } }, declaration) }),
      /needs the Worker bridge configured/);
  } finally {
    await app._stopBridge();
    server.close();
  }
});

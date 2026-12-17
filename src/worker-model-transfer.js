"use strict";
/**
 * Worker-mediated model transfer (v3.11.1).
 *
 * Why: the Node UI Export/Import needs direct access to the Node
 * (Twingate/LAN). With this, the Worker web UI Export button queues a
 * bridge job and the Node uploads the model TO the Worker outbound-only
 * (same pairing-authenticated bridge channel as every other job), so
 * no inbound access to the Node is needed. Import is the mirror: the
 * Worker holds an uploaded model, the Node downloads it in parts.
 *
 * Contract (Worker side implements the endpoints; follow exactly):
 *   Export job  type "model_export", payload {transferId, model}
 *     POST {WORKER_URL}/api/node/model-transfer/:transferId/chunk?index=N
 *       headers x-node-secret (pairing), x-node-id, x-chunk-sha256
 *       raw body = one 8 MB chunk, indexes 0..chunks-1, in order,
 *       each chunk retried up to 3 times on network/5xx/408/429.
 *     POST {WORKER_URL}/api/node/model-transfer/:transferId/complete
 *       JSON {chunks, totalBytes, sha256, filename}
 *     Job result {transferId, filename, totalBytes, sha256}
 *       (no download URL — the Worker UI shows the finished transfer).
 *   Import job  type "model_import", payload {transferId, modelName?}
 *     GET  {WORKER_URL}/api/node/model-transfer/:transferId/meta
 *       -> {filename, totalBytes, sha256, chunks, chunkBytes?, model?}
 *          (wrapped {transfer:{...}} / {meta:{...}} also accepted)
 *     GET  {WORKER_URL}/api/node/model-transfer/:transferId/part?index=N
 *       -> raw part bytes (same 8 MB chunking), retried like export.
 *     Parts are assembled to a temp file, whole-file sha256 verified
 *     BEFORE anything is imported, then importModelArchive (.tar/.zip)
 *     or importGguf (.gguf, needs modelName) from model-transfer.js.
 *
 * Trust: these jobs only ever arrive over the pairing-authenticated
 * bridge claim channel, and the Worker only queues them for its
 * super-admin. The Node cannot see the Worker user, so pairing auth +
 * Worker-side super-admin gating IS the approval; every transfer is
 * audit-logged locally by the caller (server.js).
 *
 * Temp files live in <dataDir>/model-transfers/ and are always deleted
 * (success, failure, checksum mismatch). Zero deps.
 */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const modelTransfer = require("./model-transfer");

const CHUNK_BYTES = 8 * 1024 * 1024; // 8 MB, same as Node UI import chunks
const MAX_RETRIES = 3; // retries AFTER the first attempt, per chunk/part
const DEFAULT_CHUNK_TIMEOUT_MS = 300_000; // 8 MB on a slow uplink
const DEFAULT_META_TIMEOUT_MS = 60_000;

const sha256Buffer = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const sha256File = (file) => new Promise((resolve, reject) => {
  const h = crypto.createHash("sha256");
  fs.createReadStream(file).on("data", (c) => h.update(c)).on("end", () => resolve(h.digest("hex"))).on("error", reject);
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

function validateTransferId(transferId) {
  const id = String(transferId ?? "").trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) || id.includes(".."))
    throw new Error("model transfer job payload needs a valid transferId (letters/digits/._-, max 128).");
  return id;
}
function exportFilename(model) {
  const parsed = modelTransfer.parseModelName(model); // validates + normalises tag
  return `${parsed.display.replace(/[^a-zA-Z0-9._-]+/g, "-")}.personalai-model.tar`;
}
function transferTempFile(dataDir, transferId, ext) {
  const dir = path.join(dataDir, "model-transfers");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${transferId}-${crypto.randomBytes(6).toString("hex")}${ext}`);
}
function requireWorker(opts) {
  const workerUrl = String(opts.workerUrl || "").trim().replace(/\/$/, "");
  if (!workerUrl || !opts.secret)
    throw new Error("Model transfer via Worker needs WORKER_URL + NODE_PAIRING_SECRET configured on this Node (Fleet bridge).");
  return {
    workerUrl,
    secret: String(opts.secret),
    nodeId: String(opts.nodeId || ""),
    fetchImpl: opts.fetchImpl || fetch,
    chunkBytes: Math.max(1024, Math.floor(opts.chunkBytes) || CHUNK_BYTES),
    retryDelayMs: opts.retryDelayMs ?? 1000,
    chunkTimeoutMs: opts.chunkTimeoutMs ?? DEFAULT_CHUNK_TIMEOUT_MS,
    metaTimeoutMs: opts.metaTimeoutMs ?? DEFAULT_META_TIMEOUT_MS,
    onProgress: typeof opts.onProgress === "function" ? opts.onProgress : () => {},
    log: typeof opts.log === "function" ? opts.log : () => {}
  };
}
const authHeaders = (cfg, extra = {}) => ({
  "x-node-secret": cfg.secret,
  "x-node-id": cfg.nodeId,
  ...extra
});
const transferUrl = (cfg, transferId, suffix) =>
  `${cfg.workerUrl}/api/node/model-transfer/${encodeURIComponent(transferId)}${suffix}`;

/** One HTTP call with retries. Retries network errors, 408/429/5xx.
 *  Other 4xx fail fast (auth/validation will not fix themselves).
 *  `validate(res)` may throw a retryable error (e.g. part size/hash). */
async function withRetry(cfg, label, attemptFn) {
  let lastError = null;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const res = await attemptFn(attempt);
      if (res.ok) return res;
      const detail = await res.text().catch(() => "");
      const error = new Error(`${label} failed (${res.status})${detail ? `: ${detail.slice(0, 200)}` : ""}` +
        (res.status === 401 || res.status === 403 ? " — check NODE_PAIRING_SECRET matches the Worker." : ""));
      error.status = res.status;
      if (!(res.status === 408 || res.status === 429 || res.status >= 500)) throw error;
      lastError = error;
    } catch (e) {
      if (e.status && !(e.status === 408 || e.status === 429 || e.status >= 500)) throw e;
      lastError = e;
    }
    if (attempt < MAX_RETRIES) {
      cfg.log(`[personalai] model transfer: ${label} attempt ${attempt + 1} failed (${lastError.message}); retrying…`);
      await sleep(cfg.retryDelayMs * (attempt + 1));
    }
  }
  throw new Error(`${label} failed after ${MAX_RETRIES + 1} attempts: ${lastError?.message || "unknown error"}`);
}

/**
 * Export: build the tar to a temp file in the data dir, hash it,
 * upload 8 MB chunks in order, then complete. Temp always deleted.
 * Returns exactly {transferId, filename, totalBytes, sha256}.
 */
async function exportModelToWorker(opts) {
  const cfg = requireWorker(opts);
  const transferId = validateTransferId(opts.transferId);
  const model = String(opts.model || "").trim().replace(/^local:/, ""); // tolerate Worker target form
  if (!model) throw new Error("model_export job payload needs model, e.g. qwen3:4b.");
  const filename = exportFilename(model);
  const modelsDir = opts.modelsDir || modelTransfer.ollamaModelsDir(opts.dataDir);
  const tempFile = transferTempFile(opts.dataDir, transferId, ".tar");
  try {
    cfg.onProgress({ phase: "exporting", transferId, model, bytes: 0, total: null, percent: null,
      detail: `Exporting ${model} on this Node…` });
    cfg.log(`[personalai] model export ${transferId}: building ${filename} from ${model}…`);
    // Disk guard: temp tar is roughly the model size; refuse up front
    // with a clear message instead of dying mid-write.
    const { files } = await modelTransfer.collectModelFiles(modelsDir, model);
    const approxBytes = files.reduce((a, f) => a + f.size, 0);
    const free = modelTransfer.diskFreeBytes(path.dirname(tempFile));
    if (free !== null && free < approxBytes + 64 * 1024 ** 2)
      throw new Error(`Not enough disk for export temp file: need ~${mb(approxBytes)} free in the data dir, have ${mb(free)}.`);
    const ws = fs.createWriteStream(tempFile);
    try {
      await modelTransfer.exportModelTar(modelsDir, model, ws);
      await new Promise((resolve, reject) => ws.end((e) => (e ? reject(e) : resolve())));
    } catch (e) { ws.destroy(); throw e; }
    const totalBytes = fs.statSync(tempFile).size;
    const sha256 = await sha256File(tempFile);
    const chunks = Math.max(1, Math.ceil(totalBytes / cfg.chunkBytes));
    cfg.log(`[personalai] model export ${transferId}: ${filename} ${mb(totalBytes)}, sha256 ${sha256.slice(0, 12)}…, uploading ${chunks} chunk(s) to Worker…`);

    const fd = fs.openSync(tempFile, "r");
    try {
      for (let index = 0; index < chunks; index++) {
        const length = Math.min(cfg.chunkBytes, totalBytes - index * cfg.chunkBytes);
        const chunk = Buffer.alloc(length);
        fs.readSync(fd, chunk, 0, length, index * cfg.chunkBytes);
        const chunkSha256 = sha256Buffer(chunk);
        const res = await withRetry(cfg, `chunk ${index + 1}/${chunks} upload`, () =>
          cfg.fetchImpl(transferUrl(cfg, transferId, `/chunk?index=${index}`), {
            method: "POST",
            headers: authHeaders(cfg, {
              "Content-Type": "application/octet-stream",
              "Content-Length": String(length),
              "x-chunk-sha256": chunkSha256
            }),
            body: chunk,
            signal: AbortSignal.timeout(cfg.chunkTimeoutMs)
          }));
        await res.text().catch(() => {}); // drain so the socket is reusable
        const bytes = Math.min(totalBytes, (index + 1) * cfg.chunkBytes);
        const percent = Math.round((bytes / totalBytes) * 100);
        cfg.onProgress({ phase: "uploading", transferId, model, bytes, total: totalBytes, percent,
          chunk: index + 1, chunks,
          detail: `Uploading ${model} to Worker: chunk ${index + 1}/${chunks} · ${mb(bytes)} / ${mb(totalBytes)} (${percent}%)` });
      }
    } finally { fs.closeSync(fd); }

    cfg.onProgress({ phase: "completing", transferId, model, bytes: totalBytes, total: totalBytes, percent: 100,
      chunk: chunks, chunks, detail: `Upload complete, confirming ${filename} with the Worker…` });
    const completeBody = { chunks, totalBytes, sha256, filename };
    let completeAttempts = 0;
    try {
      const res = await withRetry(cfg, "transfer complete", () => {
        completeAttempts += 1;
        return cfg.fetchImpl(transferUrl(cfg, transferId, "/complete"), {
          method: "POST",
          headers: authHeaders(cfg, { "Content-Type": "application/json" }),
          body: JSON.stringify(completeBody),
          signal: AbortSignal.timeout(cfg.metaTimeoutMs)
        });
      });
      await res.text().catch(() => {});
    } catch (e) {
      // A 409 on a RETRY (an earlier attempt failed on network/5xx)
      // usually means that earlier complete DID land and the Worker
      // already closed the transfer. A 409 on the first attempt is a
      // real rejection (e.g. chunks missing) and must fail the job.
      if (!(e.status === 409 && completeAttempts > 1)) throw e;
      cfg.log(`[personalai] model export ${transferId}: complete retry returned 409 (already completed on Worker) — treating as done.`);
    }
    cfg.log(`[personalai] model export ${transferId}: done — ${filename} (${mb(totalBytes)}) is on the Worker.`);
    cfg.onProgress({ phase: "done", transferId, model, bytes: totalBytes, total: totalBytes, percent: 100,
      chunk: chunks, chunks, detail: `Exported ${model} to the Worker (${mb(totalBytes)}).` });
    return { transferId, filename, totalBytes, sha256 };
  } finally {
    fs.rmSync(tempFile, { force: true });
  }
}

/** Normalise Worker meta (tolerant of wrapping/aliases, strict on the
 *  fields verification depends on: sha256, and chunks or totalBytes). */
function normalizeTransferMeta(data, transferId) {
  const raw = (data && typeof data === "object" && (data.transfer || data.meta || data.data || data)) || {};
  const filename = path.basename(String(raw.filename || raw.fileName || raw.name || "model.personalai-model.tar"));
  const totalBytes = Number(raw.totalBytes ?? raw.size ?? raw.bytes ?? raw.fileSize) || null;
  const sha256 = String(raw.sha256 || raw.checksum || raw.hash || "").trim().toLowerCase();
  const chunkBytes = Number(raw.chunkBytes ?? raw.chunkSize ?? raw.partBytes) || CHUNK_BYTES;
  let chunks = Number(raw.chunks ?? raw.chunkCount ?? raw.parts ?? raw.partCount) || null;
  if (!chunks && totalBytes) chunks = Math.ceil(totalBytes / chunkBytes);
  if (!/^[a-f0-9]{64}$/.test(sha256))
    throw new Error(`Worker transfer ${transferId} meta has no valid sha256 — refusing to import unverified model data.`);
  if (!chunks || chunks < 1)
    throw new Error(`Worker transfer ${transferId} meta has no chunk count or total size — cannot download parts.`);
  if (totalBytes !== null && totalBytes > modelTransfer.MAX_IMPORT_BYTES())
    throw new Error(`Transfer too large (${mb(totalBytes)} > limit ${Math.round(modelTransfer.MAX_IMPORT_BYTES() / 1e9)} GB, MODEL_IMPORT_MAX_GB).`);
  return {
    filename: /\.(tar|zip|gguf)$/i.test(filename) ? filename : `${filename}.tar`,
    totalBytes, sha256, chunks, chunkBytes,
    model: raw.model || raw.modelName || null
  };
}

/**
 * Import: meta -> download parts in order -> assemble temp file ->
 * verify whole-file sha256 -> import archive/GGUF. Temp always
 * deleted; nothing is imported when verification fails.
 * Returns {transferId, model, filename, totalBytes, sha256, files}.
 */
async function importModelFromWorker(opts) {
  const cfg = requireWorker(opts);
  const transferId = validateTransferId(opts.transferId);
  const modelsDir = opts.modelsDir || modelTransfer.ollamaModelsDir(opts.dataDir);

  cfg.onProgress({ phase: "downloading", transferId, bytes: 0, total: null, percent: null,
    detail: "Asking the Worker for the model transfer…" });
  const metaRes = await withRetry(cfg, "transfer meta", () =>
    cfg.fetchImpl(transferUrl(cfg, transferId, "/meta"), {
      method: "GET", headers: authHeaders(cfg),
      signal: AbortSignal.timeout(cfg.metaTimeoutMs)
    }));
  const meta = normalizeTransferMeta(await metaRes.json().catch(() => null), transferId);
  const isGguf = /\.gguf$/i.test(meta.filename);
  const modelName = String(opts.modelName || meta.model || "").trim().replace(/^local:/, "") || null;
  if (isGguf) {
    if (!modelName) throw new Error("model_import of a .gguf needs modelName in the job payload (or model in the Worker meta).");
    modelTransfer.parseModelName(modelName); // fail before downloading GBs
  }
  if (meta.totalBytes) {
    const free = modelTransfer.diskFreeBytes(modelsDir);
    if (free !== null && free < meta.totalBytes + 64 * 1024 ** 2)
      throw new Error(`Not enough disk: need ~${mb(meta.totalBytes)} free, have ${mb(free)}.`);
  }
  cfg.log(`[personalai] model import ${transferId}: downloading ${meta.filename}` +
    `${meta.totalBytes ? ` (${mb(meta.totalBytes)})` : ""} in ${meta.chunks} part(s) from Worker…`);

  const ext = path.extname(meta.filename).toLowerCase() || ".tar";
  const tempFile = transferTempFile(opts.dataDir, transferId, ext);
  try {
    const ws = fs.createWriteStream(tempFile);
    let received = 0;
    try {
      for (let index = 0; index < meta.chunks; index++) {
        const expected = meta.totalBytes
          ? Math.min(meta.chunkBytes, meta.totalBytes - index * meta.chunkBytes) : null;
        let part = null;
        await withRetry(cfg, `part ${index + 1}/${meta.chunks} download`, async () => {
          const res = await cfg.fetchImpl(transferUrl(cfg, transferId, `/part?index=${index}`), {
            method: "GET", headers: authHeaders(cfg),
            signal: AbortSignal.timeout(cfg.chunkTimeoutMs)
          });
          if (!res.ok) return res; // withRetry handles status/retry
          part = Buffer.from(await res.arrayBuffer());
          const declaredHash = typeof res.headers?.get === "function"
            ? res.headers.get("x-chunk-sha256") : null;
          if (declaredHash && sha256Buffer(part) !== String(declaredHash).toLowerCase()) {
            const e = new Error(`part ${index + 1} checksum mismatch in transit`);
            e.status = 502; // retryable
            throw e;
          }
          if (expected !== null && part.length !== expected) {
            const e = new Error(`part ${index + 1} size ${part.length} != expected ${expected}`);
            e.status = 502;
            throw e;
          }
          return res;
        });
        if (!ws.write(part)) await new Promise((r) => ws.once("drain", r));
        received += part.length;
        if (received > modelTransfer.MAX_IMPORT_BYTES())
          throw new Error("Transfer exceeded MODEL_IMPORT_MAX_GB while downloading — aborted, nothing imported.");
        const percent = meta.totalBytes ? Math.round((received / meta.totalBytes) * 100) : null;
        cfg.onProgress({ phase: "downloading", transferId, model: modelName, bytes: received,
          total: meta.totalBytes, percent, chunk: index + 1, chunks: meta.chunks,
          detail: `Downloading ${meta.filename} from Worker: part ${index + 1}/${meta.chunks}` +
            ` · ${mb(received)}${meta.totalBytes ? ` / ${mb(meta.totalBytes)} (${percent}%)` : ""}` });
      }
      await new Promise((resolve, reject) => ws.end((e) => (e ? reject(e) : resolve())));
    } catch (e) { ws.destroy(); throw e; }

    const totalBytes = fs.statSync(tempFile).size;
    if (meta.totalBytes !== null && totalBytes !== meta.totalBytes)
      throw new Error(`Downloaded size ${totalBytes} != Worker meta totalBytes ${meta.totalBytes} — nothing imported, retry the import.`);
    const sha256 = await sha256File(tempFile);
    if (sha256 !== meta.sha256)
      throw new Error(`Downloaded model checksum mismatch (sha256 ${sha256.slice(0, 12)}… != ${meta.sha256.slice(0, 12)}…) — nothing imported, retry the import.`);

    cfg.onProgress({ phase: "extracting", transferId, model: modelName, bytes: 0, total: totalBytes,
      percent: 0, detail: `Verified ${meta.filename}; importing into Ollama models…` });
    const onProgress = (p) => cfg.onProgress({ phase: p.phase || "extracting", transferId,
      model: modelName, bytes: p.bytes ?? 0, total: p.total ?? totalBytes,
      percent: p.total ? Math.min(100, Math.round((p.bytes / p.total) * 100)) : null,
      detail: `Importing ${meta.filename}${p.file ? ` (${p.file})` : ""}…` });
    const result = isGguf
      ? await modelTransfer.importGguf(modelsDir, tempFile, modelName, { onProgress })
      : await modelTransfer.importModelArchive(modelsDir, tempFile, { onProgress });
    cfg.log(`[personalai] model import ${transferId}: done — ${result.model} imported from ${meta.filename}.`);
    cfg.onProgress({ phase: "done", transferId, model: result.model, bytes: totalBytes,
      total: totalBytes, percent: 100, detail: `Imported ${result.model} from the Worker.` });
    return { transferId, model: result.model, filename: meta.filename, totalBytes, sha256, files: result.files };
  } finally {
    fs.rmSync(tempFile, { force: true });
  }
}

module.exports = {
  CHUNK_BYTES, MAX_RETRIES,
  exportModelToWorker, importModelFromWorker,
  validateTransferId, exportFilename, normalizeTransferMeta, sha256Buffer, sha256File
};

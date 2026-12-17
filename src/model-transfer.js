"use strict";
/** Model import/export (v3.10.0): move Ollama models between machines
 * without re-downloading. Export = .tar with personalai-model.json
 * (per-file sha256) + manifests/** + blobs/sha256-*. Import accepts
 * that .tar, a .zip with same layout (or raw manifests/blobs), or a
 * single .gguf. Path-traversal guarded, checksum verified, disk
 * checked before writing. Zero deps (tar/zip written+parsed here). */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const { pipeline } = require("node:stream/promises");

const MAX_IMPORT_BYTES = () => {
  const n = Number(process.env.MODEL_IMPORT_MAX_GB);
  return (Number.isFinite(n) && n > 0 ? n : 100) * 1024 ** 3;
};

function ollamaModelsDir(dataDir) {
  const candidates = [
    process.env.OLLAMA_MODELS_DIR,
    "/ollama-data/models",
    path.join(process.env.HOME || "", ".ollama", "models"),
    dataDir ? path.join(dataDir, "ollama-models") : null
  ].filter(Boolean);
  for (const c of candidates) { try { if (fs.statSync(c).isDirectory()) return c; } catch {} }
  return candidates[0];
}
const sha256File = (file) => new Promise((resolve, reject) => {
  const h = crypto.createHash("sha256");
  fs.createReadStream(file).on("data", (c) => h.update(c)).on("end", () => resolve(h.digest("hex"))).on("error", reject);
});
function diskFreeBytes(dir) {
  try { const st = fs.statfsSync(dir); return st.bavail * st.bsize; } catch { return null; }
}
function parseModelName(name) {
  const clean = String(name || "").trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._/-]*(:[a-zA-Z0-9._-]+)?$/.test(clean) || clean.includes("..")) throw new Error("Valid model name required, e.g. qwen3:4b.");
  const [base, tag = "latest"] = clean.split(":");
  const parts = base.split("/");
  if (parts.length === 1) return { registry: "registry.ollama.ai", namespace: "library", model: parts[0], tag, display: `${parts[0]}:${tag}` };
  if (parts.length === 2) return { registry: "registry.ollama.ai", namespace: parts[0], model: parts[1], tag, display: `${base}:${tag}` };
  return { registry: parts[0], namespace: parts.slice(1, -1).join("/"), model: parts.at(-1), tag, display: `${base}:${tag}` };
}
function manifestRelPath(p) { return path.posix.join("manifests", p.registry, p.namespace, p.model, p.tag); }

/** Locate manifest + blobs for an installed model. */
async function collectModelFiles(modelsDir, name) {
  const parsed = parseModelName(name);
  const rel = manifestRelPath(parsed);
  const manifestFile = path.join(modelsDir, rel);
  if (!fs.existsSync(manifestFile)) throw new Error(`Model ${parsed.display} not found on disk (${rel}). Is it pulled, and is the ollama-data volume mounted into the app (docker-compose v3.10)?`);
  const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
  const digests = new Set();
  if (manifest.config?.digest) digests.add(manifest.config.digest);
  for (const layer of manifest.layers || []) if (layer.digest) digests.add(layer.digest);
  if (!digests.size) throw new Error("Manifest has no layers — model may be incomplete, pull it again.");
  const files = [{ rel, file: manifestFile }];
  for (const digest of digests) {
    const blobName = digest.replace(":", "-");
    if (!/^sha256-[a-f0-9]{64}$/.test(blobName)) throw new Error(`Unsupported blob digest ${digest}`);
    const file = path.join(modelsDir, "blobs", blobName);
    if (!fs.existsSync(file)) throw new Error(`Missing blob ${blobName} — model incomplete, pull it again.`);
    files.push({ rel: `blobs/${blobName}`, file });
  }
  for (const f of files) { f.size = fs.statSync(f.file).size; f.sha256 = await sha256File(f.file); }
  return { parsed, files, totalBytes: files.reduce((a, f) => a + f.size, 0) };
}

// ---------- tar (ustar) ----------
function tarHeader(name, size) {
  const buf = Buffer.alloc(512);
  buf.write(name.slice(0, 100), 0, "utf8");
  buf.write("0000644\0", 100); buf.write("0000000\0", 108); buf.write("0000000\0", 116);
  buf.write(size.toString(8).padStart(11, "0") + "\0", 124);
  buf.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, "0") + "\0", 136);
  buf.write("        ", 148); buf.write("0", 156); buf.write("ustar\0", 257); buf.write("00", 263);
  let sum = 0; for (const b of buf) sum += b;
  buf.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  return buf;
}
const pad512 = (size) => Buffer.alloc((512 - (size % 512)) % 512);

/** Stream export tar to a writable (HTTP response). Returns metadata. */
async function exportModelTar(modelsDir, name, out) {
  const { parsed, files, totalBytes } = await collectModelFiles(modelsDir, name);
  const meta = {
    format: "personalai-model", version: 1, model: parsed.display,
    exportedAt: new Date().toISOString(), totalBytes,
    files: files.map(({ rel, size, sha256 }) => ({ path: rel, size, sha256 }))
  };
  const metaBuf = Buffer.from(JSON.stringify(meta, null, 2));
  out.write(tarHeader("personalai-model.json", metaBuf.length)); out.write(metaBuf); out.write(pad512(metaBuf.length));
  for (const f of files) {
    out.write(tarHeader(f.rel, f.size));
    await pipeline(fs.createReadStream(f.file), out, { end: false });
    out.write(pad512(f.size));
  }
  out.write(Buffer.alloc(1024));
  return meta;
}
function exportTarSize(meta) {
  const entry = (size) => 512 + size + ((512 - (size % 512)) % 512);
  return entry(Buffer.byteLength(JSON.stringify(meta, null, 2))) + meta.files.reduce((a, f) => a + entry(f.size), 0) + 1024;
}

// ---------- import ----------
function safeEntryPath(entry) {
  const clean = String(entry || "").replace(/\\/g, "/").replace(/^\.\//, "");
  if (!clean || clean.startsWith("/") || clean.split("/").includes("..")) throw new Error(`Unsafe path in archive: ${entry}`);
  if (clean === "personalai-model.json") return clean;
  if (/^manifests\/[a-zA-Z0-9._/-]+$/.test(clean) && !clean.endsWith("/")) return clean;
  if (/^blobs\/sha256-[a-f0-9]{64}$/.test(clean)) return clean;
  throw new Error(`Unexpected file in model archive: ${entry} (expected personalai-model.json, manifests/**, blobs/sha256-*)`);
}
async function writeEntry(modelsDir, rel, source) {
  const dest = path.join(modelsDir, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.importing-${crypto.randomBytes(4).toString("hex")}`;
  const hash = crypto.createHash("sha256"); let size = 0;
  const ws = fs.createWriteStream(tmp);
  for await (const chunk of source) { hash.update(chunk); size += chunk.length; if (!ws.write(chunk)) await new Promise((r) => ws.once("drain", r)); }
  await new Promise((r, j) => ws.end((e) => (e ? j(e) : r())));
  return { rel, tmp, dest, size, sha256: hash.digest("hex") };
}
async function* tarEntries(file) {
  const fd = fs.openSync(file, "r"); const header = Buffer.alloc(512); let offset = 0;
  try {
    while (true) {
      const read = fs.readSync(fd, header, 0, 512, offset);
      if (read < 512 || header.every((b) => b === 0)) break;
      const name = header.toString("utf8", 0, 100).replace(/\0.*$/, "");
      const prefix = header.toString("utf8", 345, 500).replace(/\0.*$/, "");
      const size = parseInt(header.toString("utf8", 124, 136).replace(/\0.*$/, "").trim(), 8) || 0;
      const type = String.fromCharCode(header[156] || 48);
      offset += 512;
      if (type === "0" || type === "\0" || type === "") {
        const start = offset;
        yield { name: prefix ? `${prefix}/${name}` : name, size, stream: () => fs.createReadStream(file, { start, end: start + size - 1 }) };
      }
      offset += Math.ceil(size / 512) * 512;
    }
  } finally { fs.closeSync(fd); }
}
async function* zipEntries(file) {
  const fd = fs.openSync(file, "r"); const stat = fs.fstatSync(fd);
  const tailSize = Math.min(stat.size, 65557); const tail = Buffer.alloc(tailSize);
  fs.readSync(fd, tail, 0, tailSize, stat.size - tailSize);
  let eocd = -1;
  for (let i = tailSize - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) { fs.closeSync(fd); throw new Error("Not a valid .zip file."); }
  const count = tail.readUInt16LE(eocd + 10); let offset = tail.readUInt32LE(eocd + 16);
  try {
    for (let i = 0; i < count; i++) {
      const head = Buffer.alloc(46); fs.readSync(fd, head, 0, 46, offset);
      if (head.readUInt32LE(0) !== 0x02014b50) throw new Error("Corrupt zip central directory.");
      const method = head.readUInt16LE(10), compSize = head.readUInt32LE(20), size = head.readUInt32LE(24);
      const nameLen = head.readUInt16LE(28), extraLen = head.readUInt16LE(30), commentLen = head.readUInt16LE(32);
      const localOffset = head.readUInt32LE(42);
      const nameBuf = Buffer.alloc(nameLen); fs.readSync(fd, nameBuf, 0, nameLen, offset + 46);
      const name = nameBuf.toString("utf8");
      offset += 46 + nameLen + extraLen + commentLen;
      if (name.endsWith("/")) continue;
      const local = Buffer.alloc(30); fs.readSync(fd, local, 0, 30, localOffset);
      const dataStart = localOffset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
      yield { name, size, stream: () => {
        const raw = fs.createReadStream(file, { start: dataStart, end: dataStart + compSize - 1 });
        if (method === 0) return raw;
        if (method === 8) return raw.pipe(zlib.createInflateRaw());
        throw new Error(`Unsupported zip compression method ${method}.`);
      } };
    }
  } finally { fs.closeSync(fd); }
}

/** Import archive (.tar/.zip) into modelsDir. onProgress({phase,bytes,total}). */
async function importModelArchive(modelsDir, archiveFile, { onProgress = () => {} } = {}) {
  const archiveSize = fs.statSync(archiveFile).size;
  if (archiveSize > MAX_IMPORT_BYTES()) throw new Error(`Archive too large (${Math.round(archiveSize / 1e9)} GB > limit ${Math.round(MAX_IMPORT_BYTES() / 1e9)} GB, MODEL_IMPORT_MAX_GB).`);
  const free = diskFreeBytes(modelsDir);
  if (free !== null && free < archiveSize + 64 * 1024 ** 2) throw new Error(`Not enough disk: need ~${Math.ceil((archiveSize + 64 * 1024 ** 2) / 1e9)} GB free, have ${Math.floor(free / 1e9)} GB.`);
  const isZip = /\.zip$/i.test(archiveFile);
  const entries = isZip ? zipEntries(archiveFile) : tarEntries(archiveFile);
  const written = []; let meta = null; let doneBytes = 0;
  try {
    for await (const entry of entries) {
      const rel = safeEntryPath(entry.name);
      onProgress({ phase: "extracting", file: rel, bytes: doneBytes, total: archiveSize });
      const result = await writeEntry(modelsDir, rel, entry.stream());
      written.push(result); doneBytes += entry.size;
      if (rel === "personalai-model.json") meta = JSON.parse(fs.readFileSync(result.tmp, "utf8"));
      if (rel.startsWith("blobs/") && result.sha256 !== rel.slice("blobs/sha256-".length))
        throw new Error(`Checksum mismatch for ${rel} — archive corrupt, re-export it.`);
    }
    if (!written.some((w) => w.rel.startsWith("manifests/"))) throw new Error("Archive has no model manifest — export it from PersonalAI Node Models → Export, or import a .gguf.");
    if (meta?.files) for (const expected of meta.files) {
      const got = written.find((w) => w.rel === expected.path);
      if (!got) throw new Error(`Archive missing ${expected.path} listed in personalai-model.json.`);
      if (got.sha256 !== expected.sha256) throw new Error(`Checksum mismatch for ${expected.path} — archive corrupt, re-export it.`);
    }
    // Verify manifest blobs all present before committing.
    for (const w of written.filter((x) => x.rel.startsWith("manifests/"))) {
      const manifest = JSON.parse(fs.readFileSync(w.tmp, "utf8"));
      const digests = [manifest.config?.digest, ...(manifest.layers || []).map((l) => l.digest)].filter(Boolean);
      for (const d of digests) {
        const blobRel = `blobs/${d.replace(":", "-")}`;
        if (!written.some((x) => x.rel === blobRel) && !fs.existsSync(path.join(modelsDir, blobRel)))
          throw new Error(`Manifest needs ${blobRel} which is not in the archive.`);
      }
    }
    for (const w of written) {
      if (w.rel === "personalai-model.json") { fs.rmSync(w.tmp, { force: true }); continue; }
      if (fs.existsSync(w.dest) && w.rel.startsWith("blobs/")) fs.rmSync(w.tmp, { force: true });
      else fs.renameSync(w.tmp, w.dest);
    }
  } catch (e) {
    for (const w of written) fs.rmSync(w.tmp, { force: true });
    throw e;
  }
  const manifestEntry = written.find((w) => w.rel.startsWith("manifests/"));
  const parts = manifestEntry.rel.split("/"); // manifests/registry/ns/model/tag
  const model = meta?.model || `${parts.at(-2)}:${parts.at(-1)}`;
  onProgress({ phase: "done", bytes: archiveSize, total: archiveSize });
  return { model, files: written.length, bytes: doneBytes };
}

/** Import a single .gguf: store as blob + write manifest (Ollama layout). */
async function importGguf(modelsDir, ggufFile, modelName, { onProgress = () => {} } = {}) {
  const parsed = parseModelName(modelName);
  const size = fs.statSync(ggufFile).size;
  if (size > MAX_IMPORT_BYTES()) throw new Error("GGUF too large (MODEL_IMPORT_MAX_GB).");
  const free = diskFreeBytes(modelsDir);
  if (free !== null && free < size + 64 * 1024 ** 2) throw new Error(`Not enough disk: need ~${Math.ceil(size / 1e9)} GB free, have ${Math.floor(free / 1e9)} GB.`);
  const head = Buffer.alloc(4); const fd = fs.openSync(ggufFile, "r"); fs.readSync(fd, head, 0, 4, 0); fs.closeSync(fd);
  if (head.toString("ascii") !== "GGUF") throw new Error("Not a GGUF file (bad magic). Download a .gguf model file from Hugging Face.");
  onProgress({ phase: "extracting", file: parsed.display, bytes: 0, total: size });
  const blob = await writeEntry(modelsDir, "blobs/sha256-pending", fs.createReadStream(ggufFile));
  const blobRel = `blobs/sha256-${blob.sha256}`;
  const blobDest = path.join(modelsDir, blobRel);
  if (fs.existsSync(blobDest)) fs.rmSync(blob.tmp, { force: true }); else fs.renameSync(blob.tmp, blobDest);
  const config = Buffer.from(JSON.stringify({ model_format: "gguf", model_family: "gguf", model_families: ["gguf"], model_type: "imported", file_type: "Q4_K_M", architecture: "gguf" }));
  const configDigest = crypto.createHash("sha256").update(config).digest("hex");
  const configDest = path.join(modelsDir, "blobs", `sha256-${configDigest}`);
  if (!fs.existsSync(configDest)) fs.writeFileSync(configDest, config);
  const manifest = {
    schemaVersion: 2, mediaType: "application/vnd.docker.distribution.manifest.v2+json",
    config: { mediaType: "application/vnd.docker.container.image.v1+json", digest: `sha256:${configDigest}`, size: config.length },
    layers: [{ mediaType: "application/vnd.ollama.image.model", digest: `sha256:${blob.sha256}`, size }]
  };
  const manifestDest = path.join(modelsDir, manifestRelPath(parsed));
  fs.mkdirSync(path.dirname(manifestDest), { recursive: true });
  fs.writeFileSync(manifestDest, JSON.stringify(manifest));
  onProgress({ phase: "done", bytes: size, total: size });
  return { model: parsed.display, files: 3, bytes: size };
}

module.exports = { ollamaModelsDir, parseModelName, collectModelFiles, exportModelTar, exportTarSize, importModelArchive, importGguf, safeEntryPath, diskFreeBytes, MAX_IMPORT_BYTES };

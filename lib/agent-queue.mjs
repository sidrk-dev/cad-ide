// Server-side persistent agent request queue, sketch reader, and viewport
// capture store under <rootDir>/.cad-ide/ with strict path traversal protection.
// Zero external dependencies; pure Node.js ESM (>=18).
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { replaceFile } from './replace-file.mjs';

export const REQUEST_STATUSES = Object.freeze(['queued', 'in_progress', 'resolved', 'dismissed']);
export const REQUEST_KINDS = Object.freeze(['note', 'sketch', 'verify', 'measurement', 'gate']);

const VALID_STATUS_SET = new Set(REQUEST_STATUSES);
const VALID_KIND_SET = new Set(REQUEST_KINDS);
const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_CAPTURE_BYTES = 50_000_000;

function pathError(message) {
  const err = new Error(message);
  err.code = 'EPATH_TRAVERSAL';
  return err;
}

function notFoundError(message) {
  const err = new Error(message);
  err.code = 'NOT_FOUND';
  return err;
}

function assertSafeId(id, label = 'id') {
  if (typeof id !== 'string' || !id || id.includes('\0') || id.includes('/') || id.includes('\\') || id.includes('..') || !SAFE_ID_RE.test(id)) {
    throw pathError(`Invalid ${label}: contains unsafe characters or path traversal`);
  }
  return id;
}

function isContained(baseDir, candidate) {
  const rel = path.relative(baseDir, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function assertSafeSubpath(baseDir, untrustedRel) {
  if (typeof untrustedRel !== 'string' || !untrustedRel.trim() || untrustedRel.includes('\0')) {
    throw pathError('Invalid relative path');
  }
  if (path.isAbsolute(untrustedRel) || /^[a-zA-Z]:/.test(untrustedRel)) {
    throw pathError('Absolute paths are not allowed');
  }
  const normalized = path.resolve(baseDir, untrustedRel);
  if (!isContained(path.resolve(baseDir), normalized)) {
    throw pathError('Path escapes workspace boundary');
  }
  return normalized;
}

async function getCadIdeDirs(rootDir) {
  if (!rootDir || typeof rootDir !== 'string' || rootDir.includes('\0')) {
    throw new Error('rootDir is required');
  }
  const rootReal = await realpath(path.resolve(rootDir));
  const stateDir = path.join(rootReal, '.cad-ide');
  return {
    rootReal,
    stateDir,
    requestsPath: path.join(stateDir, 'requests.json'),
    sketchesDir: path.join(stateDir, 'sketches'),
    capturesDir: path.join(stateDir, 'captures'),
  };
}

async function atomicWriteJson(filePath, data) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  await replaceFile(tmp, filePath);
}

async function atomicWriteBytes(filePath, buf) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(tmp, buf);
  await replaceFile(tmp, filePath);
}

async function readRequestsFile(requestsPath) {
  try {
    const raw = await readFile(requestsPath, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.requests) ? parsed.requests : []);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

function normalizeAttachments(attachments, rootReal) {
  if (attachments === undefined || attachments === null) return [];
  if (!Array.isArray(attachments)) throw new Error('attachments must be an array');
  return attachments.map((att) => {
    if (typeof att === 'string') {
      assertSafeSubpath(rootReal, att);
      return att;
    }
    if (att && typeof att === 'object') {
      if (typeof att.path === 'string') {
        assertSafeSubpath(rootReal, att.path);
      }
      return { ...att };
    }
    throw new Error('Invalid attachment entry');
  });
}

// ---------- requests.json CRUD ----------

export async function listRequests(rootDir, filter = {}) {
  const { requestsPath } = await getCadIdeDirs(rootDir);
  let items = await readRequestsFile(requestsPath);
  if (filter?.status) items = items.filter((r) => r.status === filter.status);
  if (filter?.kind) items = items.filter((r) => r.kind === filter.kind);
  return items;
}

export async function createRequest(rootDir, payload = {}) {
  const { rootReal, requestsPath } = await getCadIdeDirs(rootDir);
  const kind = String(payload.kind || 'note');
  if (!VALID_KIND_SET.has(kind)) {
    throw new Error(`Invalid request kind "${kind}"; expected one of ${REQUEST_KINDS.join(', ')}`);
  }
  const prompt = typeof payload.prompt === 'string' ? payload.prompt.trim() : '';
  if (!prompt) throw new Error('Request prompt must be a non-empty string');

  const parts = Array.isArray(payload.parts) ? payload.parts.map(String) : [];
  const attachments = normalizeAttachments(payload.attachments, rootReal);
  const now = new Date().toISOString();
  const id = payload.id ? assertSafeId(String(payload.id), 'request id') : `req-${Date.now()}-${randomUUID().slice(0, 8)}`;

  const items = await readRequestsFile(requestsPath);
  const record = {
    id,
    status: 'queued',
    kind,
    parts,
    prompt,
    attachments,
    createdAt: now,
    updatedAt: now,
  };
  items.push(record);
  await atomicWriteJson(requestsPath, { version: 1, requests: items });
  return record;
}

export async function updateRequestStatus(rootDir, id, status, extra = {}) {
  assertSafeId(id, 'request id');
  if (!VALID_STATUS_SET.has(status)) {
    throw new Error(`Invalid request status "${status}"; expected one of ${REQUEST_STATUSES.join(', ')}`);
  }
  const { requestsPath } = await getCadIdeDirs(rootDir);
  const items = await readRequestsFile(requestsPath);
  const idx = items.findIndex((r) => r.id === id);
  if (idx < 0) throw notFoundError(`Request "${id}" not found`);

  const updated = {
    ...items[idx],
    status,
    updatedAt: new Date().toISOString(),
  };
  if (typeof extra.note === 'string') updated.note = extra.note;
  if (typeof extra.resolution === 'string') updated.resolution = extra.resolution;
  if (typeof extra.agent === 'string') updated.agent = extra.agent;

  items[idx] = updated;
  await atomicWriteJson(requestsPath, { version: 1, requests: items });
  return updated;
}

export async function deleteRequest(rootDir, id) {
  assertSafeId(id, 'request id');
  const { requestsPath } = await getCadIdeDirs(rootDir);
  const items = await readRequestsFile(requestsPath);
  const idx = items.findIndex((r) => r.id === id);
  if (idx < 0) throw notFoundError(`Request "${id}" not found`);
  const [removed] = items.splice(idx, 1);
  await atomicWriteJson(requestsPath, { version: 1, requests: items });
  return { deleted: true, id, request: removed };
}

// ---------- Sketches ----------

async function findOptionalSibling(dir, rootReal, fileName) {
  const full = path.join(dir, fileName);
  try {
    const st = await lstat(full);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    const real = await realpath(full);
    if (!isContained(rootReal, real)) return null;
    return real;
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

export async function listSketches(rootDir) {
  const { rootReal, sketchesDir } = await getCadIdeDirs(rootDir);
  let entries;
  try {
    const realSketches = await realpath(sketchesDir);
    if (!isContained(rootReal, realSketches)) throw pathError('Sketches directory escapes workspace root');
    entries = await readdir(realSketches);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }

  const sketches = [];
  for (const name of entries) {
    if (!name.toLowerCase().endsWith('.json')) continue;
    const id = name.slice(0, -5);
    const full = path.join(sketchesDir, name);
    try {
      const st = await lstat(full);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      const real = await realpath(full);
      if (!isContained(rootReal, real)) continue;
      const svgPath = await findOptionalSibling(sketchesDir, rootReal, `${id}.svg`);
      const pngPath = await findOptionalSibling(sketchesDir, rootReal, `${id}.png`);
      let meta = {};
      try {
        meta = JSON.parse(await readFile(real, 'utf8'));
      } catch {
        meta = {};
      }
      sketches.push({
        id,
        fileName: name,
        path: real,
        relativePath: path.relative(rootReal, real).replace(/\\/g, '/'),
        svgPath,
        pngPath,
        mtimeMs: st.mtimeMs,
        sizeBytes: st.size,
        title: typeof meta?.title === 'string' ? meta.title : id,
        updatedAt: typeof meta?.updatedAt === 'string' ? meta.updatedAt : new Date(st.mtimeMs).toISOString(),
      });
    } catch {
      continue;
    }
  }

  sketches.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return sketches;
}

export async function readSketch(rootDir, id) {
  assertSafeId(id, 'sketch id');
  const { rootReal, sketchesDir } = await getCadIdeDirs(rootDir);
  const target = assertSafeSubpath(sketchesDir, `${id}.json`);

  let st;
  try {
    st = await lstat(target);
  } catch (err) {
    if (err.code === 'ENOENT') throw notFoundError(`Sketch "${id}" not found`);
    throw err;
  }
  if (!st.isFile() || st.isSymbolicLink()) throw pathError('Sketch path must be a regular file');
  const real = await realpath(target);
  if (!isContained(rootReal, real)) throw pathError('Sketch escapes workspace boundary');

  const data = JSON.parse(await readFile(real, 'utf8'));
  const svgPath = await findOptionalSibling(sketchesDir, rootReal, `${id}.svg`);
  const pngPath = await findOptionalSibling(sketchesDir, rootReal, `${id}.png`);

  return {
    id,
    path: real,
    relativePath: path.relative(rootReal, real).replace(/\\/g, '/'),
    svgPath,
    pngPath,
    mtimeMs: st.mtimeMs,
    data,
  };
}

// ---------- Captures ----------

export async function saveCapture(rootDir, payload = {}) {
  const { rootReal, capturesDir } = await getCadIdeDirs(rootDir);
  const rawName = String(payload.name || `capture-${Date.now()}`);
  const baseName = rawName.toLowerCase().endsWith('.png') ? rawName.slice(0, -4) : rawName;
  assertSafeId(baseName, 'capture name');

  const rawB64 = typeof payload.pngBase64 === 'string' ? payload.pngBase64.trim() : '';
  if (!rawB64) throw new Error('pngBase64 is required');
  const cleanB64 = rawB64.replace(/^data:image\/png;base64,/i, '');
  const pngBuf = Buffer.from(cleanB64, 'base64');
  if (pngBuf.length < 8 || pngBuf.length > MAX_CAPTURE_BYTES || !pngBuf.subarray(0, 8).equals(PNG_MAGIC)) {
    throw new Error('Invalid PNG payload');
  }

  await mkdir(capturesDir, { recursive: true });
  const realCaptures = await realpath(capturesDir);
  if (!isContained(rootReal, realCaptures)) throw pathError('Captures directory escapes workspace root');

  const fileName = `${baseName}.png`;
  const pngPath = assertSafeSubpath(realCaptures, fileName);
  const metaPath = assertSafeSubpath(realCaptures, `${baseName}.json`);

  await atomicWriteBytes(pngPath, pngBuf);
  const st = await lstat(pngPath);
  const capturedAt = new Date(st.mtimeMs).toISOString();
  const metadata = {
    name: baseName,
    fileName,
    relativePath: path.relative(rootReal, pngPath).replace(/\\/g, '/'),
    capturedAt,
    mtimeMs: st.mtimeMs,
    sizeBytes: pngBuf.length,
    camera: payload.camera ?? null,
    pose: payload.pose ?? null,
    section: payload.section ?? null,
    model: payload.model ?? null,
  };
  await atomicWriteJson(metaPath, metadata);

  return {
    ...metadata,
    path: pngPath,
    metadataPath: metaPath,
  };
}

export async function listCaptures(rootDir) {
  const { rootReal, capturesDir } = await getCadIdeDirs(rootDir);
  let entries;
  try {
    const realCaptures = await realpath(capturesDir);
    if (!isContained(rootReal, realCaptures)) throw pathError('Captures directory escapes workspace root');
    entries = await readdir(realCaptures);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }

  const captures = [];
  for (const fileName of entries) {
    if (!fileName.toLowerCase().endsWith('.png')) continue;
    const baseName = fileName.slice(0, -4);
    const full = path.join(capturesDir, fileName);
    try {
      const st = await lstat(full);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      const real = await realpath(full);
      if (!isContained(rootReal, real)) continue;
      const metaPath = await findOptionalSibling(capturesDir, rootReal, `${baseName}.json`);
      let meta = {};
      if (metaPath) {
        try { meta = JSON.parse(await readFile(metaPath, 'utf8')); } catch { meta = {}; }
      }
      captures.push({
        name: baseName,
        fileName,
        path: real,
        relativePath: path.relative(rootReal, real).replace(/\\/g, '/'),
        metadataPath: metaPath,
        mtimeMs: st.mtimeMs,
        sizeBytes: st.size,
        capturedAt: typeof meta?.capturedAt === 'string' ? meta.capturedAt : new Date(st.mtimeMs).toISOString(),
        camera: meta?.camera ?? null,
        pose: meta?.pose ?? null,
        section: meta?.section ?? null,
        model: meta?.model ?? null,
      });
    } catch {
      continue;
    }
  }

  captures.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return captures;
}

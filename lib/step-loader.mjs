// STEP backend detection, OCP conversion wrapper, and metadata caching.
// Zero external npm dependencies (Node.js ESM >= 18).
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { replaceFile } from './replace-file.mjs';
import { NEUTRAL_DIR, findProgram } from './find-program.mjs';

export const STEP_OK_MARKER = 'CAD_IDE_STEP_OK';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const STEP_OCP_SCRIPT = path.join(__dirname, 'step-ocp.py');

const probeCache = new Map();

// The user may name a Python in CAD_IDE_PYTHON or PYTHON: an absolute path or a program on PATH.
// The project cannot: it is code from somebody else, and this runs as soon as a STEP file is opened.
function hasOcpPython(projectDir = null) {
  const names = [process.env.CAD_IDE_PYTHON, process.env.PYTHON, 'python', 'python3'].filter(Boolean);
  const bins = names.map((name) => findProgram(name, { projectDir })).filter(Boolean);
  for (const bin of new Set(bins)) {
    try {
      const res = spawnSync(
        bin,
        ['-c', 'import importlib.util, sys; sys.exit(0 if importlib.util.find_spec("OCP") else 1)'],
        { stdio: 'ignore', timeout: 5000, windowsHide: true, cwd: NEUTRAL_DIR },
      );
      if (res.status === 0) return bin;
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

export function detectStepBackend(config = null, { refresh = false, projectDir = null } = {}) {
  const requested = typeof config?.discovery?.stepBackend === 'string'
    ? config.discovery.stepBackend.trim().toLowerCase()
    : 'auto';

  if (requested === 'none') return 'none';

  const cacheKey = `${requested}:${projectDir || ''}:${process.env.PATH || ''}`;
  if (!refresh && probeCache.has(cacheKey)) {
    return probeCache.get(cacheKey);
  }

  let detected = 'none';
  if (requested !== 'drawexe' && hasOcpPython(projectDir)) detected = 'ocp';
  else if (requested !== 'ocp' && findProgram('DRAWEXE', { projectDir })) detected = 'drawexe';

  probeCache.set(cacheKey, detected);
  return detected;
}

export function readStepMeta(cacheDir) {
  if (!cacheDir || typeof cacheDir !== 'string') return null;
  const metaPath = path.join(cacheDir, 'step_meta.json');
  try {
    const text = fs.readFileSync(metaPath, 'utf8');
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.parts)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

async function computeFileSha1Prefix(filePath, length = 12) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha1');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex').slice(0, length)));
  });
}

export async function computeStepCacheKey(stepPath) {
  const absPath = path.resolve(stepPath);
  const st = await fsp.stat(absPath);
  const sha1 = await computeFileSha1Prefix(absPath, 12);
  return {
    path: absPath,
    size: st.size,
    mtimeMs: Math.round(st.mtimeMs * 1000) / 1000,
    sha1,
  };
}

function isCacheHit(existingMeta, expected) {
  if (!existingMeta || existingMeta.backend !== 'ocp') return false;
  const src = existingMeta.source;
  const tess = existingMeta.tessellation;
  if (!src || !tess) return false;
  if (src.size !== expected.size) return false;
  if (Math.abs(Number(src.mtimeMs) - expected.mtimeMs) > 1) return false;
  if (src.sha1 && expected.sha1 && src.sha1 !== expected.sha1) return false;
  if (Number(tess.linearDeflection) !== Number(expected.linearDeflection)) return false;
  if (Number(tess.angularDeflection) !== Number(expected.angularDeflection)) return false;
  if (Boolean(tess.manifestOnly) !== Boolean(expected.manifestOnly)) return false;
  return true;
}

function parseOkMarker(stdout) {
  const lines = stdout.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line.startsWith(STEP_OK_MARKER)) continue;
    const jsonText = line.slice(STEP_OK_MARKER.length).trim();
    try {
      return { found: true, summary: jsonText ? JSON.parse(jsonText) : { ok: true } };
    } catch {
      return { found: true, summary: { ok: true } };
    }
  }
  return { found: false, summary: null };
}

function parseErrorPayload(stderr) {
  const lines = stderr.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].startsWith('{')) continue;
    try {
      const obj = JSON.parse(lines[i]);
      if (obj && obj.ok === false) return obj;
    } catch {
      // Ignore non-JSON stderr lines.
    }
  }
  return null;
}

export async function convertStepWithOcp({
  stepPath,
  outDir,
  pythonBin = null,
  projectDir = null,
  linearDeflection = 0.15,
  angularDeflection = 0.5,
  timeoutMs = 180000,
  manifestOnly = false,
} = {}) {
  if (!stepPath || typeof stepPath !== 'string') {
    throw new Error('convertStepWithOcp requires stepPath');
  }
  if (!outDir || typeof outDir !== 'string') {
    throw new Error('convertStepWithOcp requires outDir');
  }

  const absStep = path.resolve(stepPath);
  const absOut = path.resolve(outDir);
  const cacheKey = await computeStepCacheKey(absStep);

  // Check cache keyed by (size, mtimeMs, sha1[:12]) and tessellation settings.
  const existing = readStepMeta(absOut);
  if (isCacheHit(existing, {
    ...cacheKey,
    linearDeflection,
    angularDeflection,
    manifestOnly,
  })) {
    return {
      ok: true,
      cached: true,
      outDir: absOut,
      meta: existing,
      summary: {
        ok: true,
        cached: true,
        partCount: existing.stats?.partCount ?? existing.parts.length,
        uniqueMeshCount: existing.stats?.uniqueMeshCount ?? existing.parts.length,
        instancedCount: existing.stats?.instancedCount ?? 0,
      },
      cacheKey,
    };
  }

  const bin = pythonBin ? findProgram(pythonBin, { projectDir }) : hasOcpPython(projectDir);
  if (!bin) {
    throw new Error('OCP Python backend is not available');
  }

  await fsp.mkdir(absOut, { recursive: true });

  const args = [
    STEP_OCP_SCRIPT,
    '--input', absStep,
    '--outdir', absOut,
    '--linear-deflection', String(linearDeflection),
    '--angular-deflection', String(angularDeflection),
  ];
  if (manifestOnly) args.push('--manifest-only');

  const result = await new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const child = spawn(bin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      cwd: NEUTRAL_DIR,
    });

    const timer = timeoutMs > 0
      ? setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, timeoutMs)
      : null;

    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });

    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code, signal) => {
      if (timer) clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, timedOut });
    });
  });

  if (result.timedOut) {
    throw new Error(`step-ocp.py timed out after ${timeoutMs}ms`);
  }

  const marker = parseOkMarker(result.stdout);
  const meta = readStepMeta(absOut);

  // Even if OCCT exits abnormally (e.g. Windows destructor segfault), accept success
  // when CAD_IDE_STEP_OK marker was emitted AND step_meta.json is valid.
  if (marker.found && meta) {
    // Stamp sha1 cache key into step_meta.json atomically for subsequent cache checks.
    const stamped = {
      ...meta,
      source: {
        ...(meta.source || {}),
        path: cacheKey.path,
        size: cacheKey.size,
        mtimeMs: cacheKey.mtimeMs,
        sha1: cacheKey.sha1,
      },
    };
    const finalPath = path.join(absOut, 'step_meta.json');
    const tmpPath = path.join(absOut, `step_meta.json.tmp.${process.pid}`);
    await fsp.writeFile(tmpPath, JSON.stringify(stamped, null, 2), 'utf8');
    await replaceFile(tmpPath, finalPath);

    return {
      ok: true,
      cached: false,
      outDir: absOut,
      meta: stamped,
      summary: marker.summary,
      cacheKey,
      exitCode: result.code,
      signal: result.signal,
    };
  }

  const errPayload = parseErrorPayload(result.stderr);
  if (errPayload) {
    const err = new Error(errPayload.message || errPayload.error || 'STEP conversion failed');
    err.code = errPayload.error || 'STEP_CONVERSION_FAILED';
    err.detail = errPayload.detail || null;
    throw err;
  }

  throw new Error(
    `step-ocp.py failed (exit=${result.code}, signal=${result.signal || 'none'}): ${result.stderr.trim() || result.stdout.trim() || 'no output'}`,
  );
}

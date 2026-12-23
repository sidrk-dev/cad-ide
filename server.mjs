#!/usr/bin/env node
import http from 'node:http';
import { diffSnapshots } from './public/live-parts.js';
import { readHardwareBom } from './lib/bom.mjs';
import { createBuildRunner } from './lib/build-runner.mjs';
import { readInsertionData } from './lib/insertion.mjs';
import { readKinematics } from './lib/kinematics.mjs';
import { readPrintabilityData } from './lib/printability.mjs';
import { readVerificationReport } from './lib/verify.mjs';
import { loadProjectConfig, resolvePartMaterial } from './lib/project-config.mjs';
import { detectStepBackend, convertStepWithOcp, readStepMeta } from './lib/step-loader.mjs';
import { NEUTRAL_DIR, findProgram } from './lib/find-program.mjs';
import { runGit } from './lib/safe-git.mjs';
import { sameForm } from './lib/plain-text.mjs';
import { stepScript } from './lib/step-tcl.mjs';
import { createB123dService } from './lib/b123d-build.mjs';
import { createSheetService } from './lib/sheet-service.mjs';
import { createDesignService } from './lib/design/service.mjs';
import { createDesignRoutes } from './lib/design/routes.mjs';
import {
  readRobotKinematics,
  computeForwardKinematics,
  computeMeshTransforms,
  solveIK,
  computeCenterOfMassAndStability,
  computeGravityTorques,
  exportUrdf,
  exportMjcf,
  exportStudioRobot,
  importStudioRobot,
  validateStudioRobot,
} from './lib/robot-kinematics.mjs';
import {
  parseStlTriangles as parseGeomStlTriangles,
  analyzeMeshClosure,
  buildTriangleBvh,
  makeKeepoutCheck,
  poseParts,
  verifyStaticCollisions,
  verifyKinematicSweep,
  runRoboticsDfm,
  checkIsoBores,
} from './lib/geometry-verify.mjs';
import { readHarnessSpec, evaluateHarnesses, generateWireSchedule } from './lib/harness.mjs';
import { kicadSpecToBoard, readEcadSpec, verifyEcadMcad } from './lib/ecad-mcad.mjs';
import {
  computeSourceFingerprint,
  evaluateGates,
  renderGatesReportMarkdown,
  saveGateState,
  loadGateState,
} from './lib/gates.mjs';
import {
  listRequests,
  createRequest,
  updateRequestStatus,
  deleteRequest,
  listSketches,
  readSketch,
  saveCapture,
  listCaptures,
} from './lib/agent-queue.mjs';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, 'public');
const THREE_DIR = path.join(__dirname, 'node_modules', 'three');

// Keep the viewer alive across transient file-race / client-disconnect errors during CAD rebuilds
process.on('uncaughtException', (err) => {
  console.error('[viewer] uncaughtException:', err?.message || err);
});
process.on('unhandledRejection', (err) => {
  console.error('[viewer] unhandledRejection:', err?.message || err);
});

const MESH_EXTS = new Set(['.stl', '.obj', '.glb', '.gltf', '.ply', '.3mf']);
const STEP_EXTS = new Set(['.step', '.stp']);
const SKIP_DIRS = new Set([
  'node_modules', '.git', '__pycache__', '.viewer_cache', '.cad-ide', 'viewer',
  'checks', 'mesh3', 'deps', 'libs', '.venv', 'venv', '.agents', '.aws', '.codex',
  'images', 'plates', 'renders', 'tests', 'coupons', 'EncoderBus'
]);

// Parse CLI arguments
function resolveDefaultRoot() {
  const cwd = process.cwd();
  if (path.resolve(cwd) === path.resolve(__dirname)) {
    return path.resolve(__dirname, '..');
  }
  return cwd;
}

function parseArgs(argv) {
  const opts = {
    port: Number(process.env.PORT || 4173),
    host: process.env.HOST || '127.0.0.1',
    root: resolveDefaultRoot(),
    initialModel: null,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if ((a === '--port' || a === '-p') && argv[i + 1]) opts.port = Number(argv[++i]);
    else if ((a === '--host' || a === '-H') && argv[i + 1]) opts.host = argv[++i];
    else if ((a === '--root' || a === '-r') && argv[i + 1]) opts.root = path.resolve(argv[++i]);
    else if ((a === '--model' || a === '-m') && argv[i + 1]) opts.initialModel = path.resolve(argv[++i]);
    else if (!a.startsWith('-') && !opts.initialModel) {
      const candidate = path.resolve(a);
      if (fs.existsSync(candidate)) {
        opts.initialModel = candidate;
      }
    }
  }
  return opts;
}

const OPTS = parseArgs(process.argv);
const CACHE_DIR = path.join(OPTS.root, '.viewer_cache');
const INVALID_MESH_GRACE_MS = 600;
const SAFETY_POLL_MS = 15000;
const FALLBACK_POLL_MS = 1500;

function getInitialModelDir() {
  if (!OPTS.initialModel) return null;
  try {
    const st = fs.statSync(OPTS.initialModel);
    return st.isDirectory() ? OPTS.initialModel : path.dirname(OPTS.initialModel);
  } catch {
    return null;
  }
}

const rootProjectConfig = loadProjectConfig(OPTS.root, getInitialModelDir());

function getSkipDirs(projectConfig) {
  const configured = projectConfig?.discovery?.skipDirs;
  if (Array.isArray(configured)) return new Set(configured);
  return SKIP_DIRS;
}

// In-memory registries and caches
const customModels = new Map(); // id -> model descriptor
const statHashCache = new Map(); // absPath -> { size, mtimeMs, hash, triCount }
const invalidMeshGrace = new Map(); // absPath -> { sinceMs, part }
const MAX_STAT_HASH_CACHE = 4000;
const WATCHER_IDLE_MS = Math.max(50, Number(process.env.CAD_IDE_WATCHER_IDLE_MS || 5000));
const sourceHintCache = new Map(); // cacheKey -> { mtimeKey, map }
const modelSnapshots = new Map(); // modelId -> { revision, partsById: Map, groups: [], scannedAt }
const sseClients = new Map(); // clientId -> { res, modelId }
const modelWatchers = new Map(); // modelId -> { watchers: [], timer, dispose, ... }
const pendingCaptureWaiters = new Set(); // { requestId, resolve, reject, timer }

let nextClientId = 1;

/** Tells what the browser keeps for this project from what it keeps for others, without its path. */
const PROJECT_ID = crypto.createHash('sha256').update(`cad-ide project ${process.platform === 'win32' ? OPTS.root.toLowerCase() : OPTS.root}`).digest('hex').slice(0, 20);

function makeModelId(absPath) {
  const rel = path.relative(OPTS.root, absPath);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return rel.split(path.sep).join('/');
  }
  return 'ext:' + crypto.createHash('sha1').update(absPath).digest('hex').slice(0, 12);
}

function naturalCompareDesc(a, b) {
  return b.localeCompare(a, undefined, { numeric: true, sensitivity: 'base' });
}

async function discoverModels(rootDir) {
  const models = [];
  const seenPaths = new Set();
  const skipDirs = getSkipDirs(loadProjectConfig(OPTS.root)); // the main project's settings, for a trial too

  async function walk(dir, depth) {
    if (depth > 3) return;
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    const meshFiles = [];
    let latestMtime = 0;
    const subdirs = [];

    for (const ent of entries) {
      if (ent.name.startsWith('.') && ent.name !== '.viewer_cache') continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!skipDirs.has(ent.name)) subdirs.push(full);
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (MESH_EXTS.has(ext)) {
          meshFiles.push(ent.name);
          try {
            const st = await fsp.stat(full);
            if (st.mtimeMs > latestMtime) latestMtime = st.mtimeMs;
          } catch {}
        } else if (STEP_EXTS.has(ext) && depth <= 1) {
          try {
            const st = await fsp.stat(full);
            const id = makeModelId(full);
            if (!seenPaths.has(full)) {
              seenPaths.add(full);
              models.push({
                id,
                label: path.relative(rootDir, full).split(path.sep).join('/'),
                path: full,
                kind: 'step',
                partCount: 1,
                sizeBytes: st.size,
                latestMtime: st.mtimeMs,
                hasAssemblyMeta: false,
                priority: 10,
              });
            }
          } catch {}
        }
      }
    }

    if (meshFiles.length > 0 && !seenPaths.has(dir)) {
      seenPaths.add(dir);
      const rel = path.relative(rootDir, dir).split(path.sep).join('/') || path.basename(OPTS.root) || 'project'; // a trial is measured in a folder of another name
      const parent = path.dirname(dir);
      const hasPartsTxt = fs.existsSync(path.join(dir, 'parts.txt')) || fs.existsSync(path.join(parent, 'parts.txt'));
      const hasManifest = fs.existsSync(path.join(dir, 'manifest.json')) || fs.existsSync(path.join(parent, 'manifest.json'));
      const baseLower = path.basename(dir).toLowerCase();
      const isPrintFolder = baseLower === 'stl' || baseLower === 'printable_stl' || baseLower === 'printable_3mf';
      const isAssemblyFolder = baseLower === 'mesh' || baseLower === 'meshes' || baseLower === 'assembly';
      let priority = 50;
      if (isAssemblyFolder && (hasPartsTxt || hasManifest)) priority = 120;
      else if (isAssemblyFolder) priority = 100;
      else if (!isPrintFolder && (hasPartsTxt || hasManifest)) priority = 90;
      else if (isPrintFolder) priority = 65;

      models.push({
        id: makeModelId(dir),
        label: rel,
        path: dir,
        kind: 'dir',
        partCount: meshFiles.length,
        latestMtime,
        hasAssemblyMeta: hasPartsTxt || hasManifest,
        priority,
      });
    }

    for (const sub of subdirs) {
      await walk(sub, depth + 1);
    }
  }

  await walk(rootDir, 0);

  if (rootDir !== OPTS.root) return models; // a trial folder has no models from the command line

  // Include initialModel if outside or specific
  if (OPTS.initialModel && fs.existsSync(OPTS.initialModel) && !seenPaths.has(OPTS.initialModel)) {
    const st = fs.statSync(OPTS.initialModel);
    const ext = path.extname(OPTS.initialModel).toLowerCase();
    const id = makeModelId(OPTS.initialModel);
    models.push({
      id,
      label: path.basename(OPTS.initialModel),
      path: OPTS.initialModel,
      kind: st.isDirectory() ? 'dir' : STEP_EXTS.has(ext) ? 'step' : 'file',
      partCount: 1,
      latestMtime: st.mtimeMs,
      hasAssemblyMeta: false,
      priority: 200,
    });
  }

  // Include runtime custom models
  for (const cm of customModels.values()) {
    if (!seenPaths.has(cm.path)) {
      seenPaths.add(cm.path);
      models.push(cm);
    }
  }

  models.sort((a, b) => {
    if (OPTS.initialModel) {
      if (a.path === OPTS.initialModel) return -1;
      if (b.path === OPTS.initialModel) return 1;
    }
    if (b.priority !== a.priority) return b.priority - a.priority;
    const nat = naturalCompareDesc(a.label, b.label);
    if (nat !== 0) return nat;
    return b.latestMtime - a.latestMtime;
  });

  return models;
}

async function resolveModelById(modelId) {
  if (customModels.has(modelId)) return customModels.get(modelId);
  const all = await discoverModels(OPTS.root);
  if (!modelId) return all[0] || null;
  return all.find(m => m.id === modelId) || null;
}

// Validate binary STL completeness and compute fast content hash
async function inspectMeshFile(absPath) {
  const st = await fsp.stat(absPath);
  const cached = statHashCache.get(absPath);
  if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
    return { ...cached, size: st.size, mtimeMs: st.mtimeMs };
  }

  const buf = await fsp.readFile(absPath);
  const ext = path.extname(absPath).toLowerCase();
  let triCount = null;
  let valid = true;

  if (ext === '.stl') {
    if (buf.length < 84) {
      // Could be tiny ASCII STL
      const head = buf.toString('utf8', 0, Math.min(buf.length, 64)).trimStart();
      valid = head.startsWith('solid') && buf.toString('utf8').includes('endsolid');
    } else {
      const tris = buf.readUInt32LE(80);
      const expected = 84 + tris * 50;
      if (buf.length === expected) {
        triCount = tris;
        valid = true;
      } else {
        const head = buf.toString('utf8', 0, Math.min(buf.length, 80)).trimStart();
        if (head.startsWith('solid')) {
          valid = buf.toString('utf8', Math.max(0, buf.length - 128)).includes('endsolid');
        } else {
          valid = false; // half-written binary STL
        }
      }
    }
  }

  const fullHash = crypto.createHash('sha256').update(buf).digest('hex');
  const hash = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 12);
  const info = { size: st.size, mtimeMs: st.mtimeMs, hash, fullHash, triCount, valid };
  if (valid) {
    if (statHashCache.has(absPath)) statHashCache.delete(absPath);
    statHashCache.set(absPath, info);
    if (statHashCache.size > MAX_STAT_HASH_CACHE) {
      const oldestKey = statHashCache.keys().next().value;
      if (oldestKey !== undefined) statHashCache.delete(oldestKey);
    }
  }
  return info;
}

// Optional metadata parser: generic manifest.json
async function loadManifestMeta(modelDir) {
  const candidates = [
    path.join(modelDir, 'manifest.json'),
    path.join(path.dirname(modelDir), 'manifest.json'),
  ];
  for (const c of candidates) {
    try {
      const raw = await fsp.readFile(c, 'utf8');
      return JSON.parse(raw);
    } catch {}
  }
  return null;
}

// Optional metadata parser: parts.txt + assemble.tcl (generic pattern used in OpenCASCADE/CadQuery projects)
async function loadAssemblyMeta(modelDir) {
  const parent = path.dirname(modelDir);
  const partsTxtCandidates = [path.join(modelDir, 'parts.txt'), path.join(parent, 'parts.txt')];
  let partsTxtPath = null;
  for (const c of partsTxtCandidates) {
    if (fs.existsSync(c)) { partsTxtPath = c; break; }
  }
  if (!partsTxtPath) return null;

  const groupNames = [];
  const tclCandidates = [path.join(modelDir, 'assemble.tcl'), path.join(parent, 'assemble.tcl')];
  for (const tc of tclCandidates) {
    if (fs.existsSync(tc)) {
      try {
        const tcl = await fsp.readFile(tc, 'utf8');
        const m = tcl.match(/assemblyFile\s+\S+\s+\{([^}]+)\}/);
        if (m) {
          groupNames.push(...m[1].trim().split(/\s+/));
        }
      } catch {}
      break;
    }
  }

  const matMap = {
    M: { color: '#9ba7b5', material: 'metal' },
    B: { color: '#333c46', material: 'dark' },
    W: { color: '#e6ebf0', material: 'light' },
    P: { color: '#d8e0e8', material: 'printed' },
    C: { color: '#272e36', material: 'carbon' },
    R: { color: '#307672', material: 'rubber' },
  };

  const partMeta = new Map();
  const raw = await fsp.readFile(partsTxtPath, 'utf8');
  let order = 0;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const cols = trimmed.split(/\s+/);
    if (cols.length < 2) continue;
    const gIdx = Number(cols[0]);
    const name = cols[1];
    const code = cols[2] || 'P';
    const gName = Number.isInteger(gIdx) && groupNames[gIdx] ? groupNames[gIdx] : `Group ${cols[0]}`;
    const mat = matMap[code] || { color: '#8fa3b8', material: 'default' };
    let color = mat.color;
    let material = mat.material;
    if (/Can$|housing$/i.test(name)) { color = '#2a323d'; material = 'dark_metal'; }
    else if (/Board$|pcb$/i.test(name)) { color = '#2d7d4f'; material = 'pcb'; }
    else if (/Chip$/i.test(name)) { color = '#1e2228'; material = 'ic'; }
    else if (/magnet|Magn|Mag$/i.test(name)) { color = '#b8c4d0'; material = 'chrome'; }
    else if (/Cap|Sheave|Relay|Drum|Winch|Driven|TopRing/i.test(name)) { color = '#4c6173'; material = 'printed'; }

    partMeta.set(name, {
      groupIndex: Number.isInteger(gIdx) ? gIdx : 999,
      group: gName,
      color,
      material,
      materialCode: code,
      order: order++,
    });
  }

  return { groupNames, partMeta };
}

// Optional: find printable STL matches in sibling STL/ directory
async function findPrintableStls(modelDir) {
  const stlDir = path.join(path.dirname(modelDir), 'STL');
  const set = new Set();
  if (path.resolve(stlDir) === path.resolve(modelDir)) return set;
  try {
    const entries = await fsp.readdir(stlDir);
    for (const e of entries) {
      if (e.toLowerCase().endsWith('.stl')) {
        set.add(e.slice(0, -4));
      }
    }
  } catch {}
  return set;
}

// Convert a simple glob (supports **, *, ?, {a,b}) to a RegExp matching POSIX relative paths.
function globToRegExp(glob) {
  const normalized = String(glob || '').replace(/\\/g, '/').replace(/^\.\//, '');
  let re = '^';
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else if (ch === '{') {
      const close = normalized.indexOf('}', i + 1);
      if (close > i) {
        const alts = normalized.slice(i + 1, close).split(',').map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        re += `(?:${alts.join('|')})`;
        i = close;
      } else {
        re += '\\{';
      }
    } else if (/[.+^$()|[\]\\]/.test(ch)) {
      re += '\\' + ch;
    } else {
      re += ch;
    }
  }
  re += '$';
  return new RegExp(re, 'i');
}

// Optional: lightweight source-code line lookup for part names in sibling files
// and recursive globs (depth <= 4) from cad-ide.json discovery.recursiveSourceGlobs.
async function findSourceHints(modelDir, projectConfig = null) {
  const parent = path.dirname(modelDir);
  const recursiveGlobs = Array.isArray(projectConfig?.discovery?.recursiveSourceGlobs)
    ? projectConfig.discovery.recursiveSourceGlobs.filter((g) => typeof g === 'string' && g.trim())
    : [];
  const skipDirs = getSkipDirs(projectConfig);

  const fileSet = new Set();
  const files = [];
  const pushFile = (abs) => {
    const resolved = path.resolve(abs);
    if (!fileSet.has(resolved)) {
      fileSet.add(resolved);
      files.push(resolved);
    }
  };

  try {
    const entries = await fsp.readdir(parent, { withFileTypes: true });
    for (const e of entries) {
      if (e.isFile() && /\.(py|scad|ts|js)$/i.test(e.name) && e.name !== 'view.py' && e.name !== 'plates.py') {
        pushFile(path.join(parent, e.name));
      }
    }
  } catch {}

  if (recursiveGlobs.length > 0) {
    const matchers = recursiveGlobs.map(globToRegExp);
    const searchBases = [OPTS.root];
    if (path.resolve(parent) !== path.resolve(OPTS.root)) {
      const relParent = path.relative(OPTS.root, parent);
      if (relParent && !relParent.startsWith('..') && !path.isAbsolute(relParent)) {
        searchBases.push(parent);
      }
    }
    const maxDepth = 4;
    const walkGlobs = async (baseDir, curDir, depth) => {
      if (depth > maxDepth) return;
      let entries;
      try {
        entries = await fsp.readdir(curDir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.name.startsWith('.')) continue;
        const abs = path.join(curDir, e.name);
        if (e.isDirectory()) {
          if (!skipDirs.has(e.name)) await walkGlobs(baseDir, abs, depth + 1);
        } else if (e.isFile()) {
          const relPosix = path.relative(baseDir, abs).split(path.sep).join('/');
          if (matchers.some((rx) => rx.test(relPosix))) {
            pushFile(abs);
          }
        }
      }
    };
    for (const base of searchBases) {
      await walkGlobs(base, base, 0);
    }
  }

  if (files.length === 0) return new Map();

  let mtimeKey = recursiveGlobs.join('|') + '::';
  for (const f of files) {
    try {
      const st = await fsp.stat(f);
      mtimeKey += `${f}:${st.mtimeMs};`;
    } catch {}
  }

  const cacheKey = `${parent}::${recursiveGlobs.join(',')}`;
  const cached = sourceHintCache.get(cacheKey);
  if (cached && cached.mtimeKey === mtimeKey) return cached.map;

  const map = new Map();
  for (const f of files) {
    try {
      const text = await fsp.readFile(f, 'utf8');
      const relFile = path.relative(OPTS.root, f).split(path.sep).join('/');
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        // Match string literals like 'ToolDeck' or "ToolDeck" in CAD scripts
        const re = /['"]([A-Za-z][A-Za-z0-9_]{1,40})['"]/g;
        let m;
        while ((m = re.exec(line)) !== null) {
          const token = m[1];
          if (!map.has(token)) {
            map.set(token, `${relFile}:${i + 1}`);
          }
        }
      }
    } catch {}
  }

  sourceHintCache.set(cacheKey, { mtimeKey, map });
  return map;
}

/** Git on a folder of the project, without any program that its settings name. Throws when Git fails. */
async function readGit(dir, args, options = {}) {
  const result = await runGit(path.resolve(dir), args, { ...options, projectDir: OPTS.root });
  if (!result.ok) throw new Error(result.message);
  return result;
}

// Git status map for files inside modelDir (non-fatal if not a git repo)
async function getGitStatusMap(targetDir) {
  const result = { isGitRepo: false, repoRoot: null, files: new Map() };
  try {
    const { stdout: topOut } = await readGit(targetDir, ['rev-parse', '--show-toplevel']);
    const repoRoot = topOut.trim();
    if (!repoRoot) return result;
    result.isGitRepo = true;
    result.repoRoot = repoRoot;

    const relDir = path.relative(repoRoot, targetDir) || '.';
    const { stdout } = await readGit(repoRoot, ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=dirty', '--', relDir]);
    for (const line of stdout.split(/\r?\n/)) {
      if (!line || line.length < 4) continue;
      const xy = line.slice(0, 2);
      let filePath = line.slice(3).trim();
      if (filePath.includes(' -> ')) filePath = filePath.split(' -> ').pop();
      if (filePath.startsWith('"') && filePath.endsWith('"')) filePath = filePath.slice(1, -1);
      const abs = path.resolve(repoRoot, filePath);
      let status = 'modified';
      if (xy === '??') status = 'untracked';
      else if (xy.includes('A')) status = 'added';
      else if (xy.includes('D')) status = 'deleted';
      result.files.set(abs, { status, repoRelPath: filePath });
    }
  } catch {}
  return result;
}

// Deterministic pleasant CAD color palette for unannotated models
const FALLBACK_PALETTE = [
  '#7c98b3', '#a3b5c4', '#6b8ea3', '#8ca69b', '#b59d7c',
  '#7a88a8', '#9c8ea8', '#7d9e8c', '#b08b82', '#6f96a6',
];
function fallbackColorFor(groupOrName) {
  let h = 0;
  for (let i = 0; i < groupOrName.length; i++) h = (h * 31 + groupOrName.charCodeAt(i)) >>> 0;
  return FALLBACK_PALETTE[h % FALLBACK_PALETTE.length];
}

let ownStepDir = null; // conversions for trials, outside the project
// Convert a STEP file to named STLs using OCP (preferred on all platforms) or OpenCASCADE DRAWEXE fallback.
// `own` keeps the result in a folder of this server, by content, where the project cannot change it.
async function ensureStepConverted(stepAbsPath, projectConfig = null, { own = false } = {}) {
  const st = await fsp.stat(stepAbsPath);
  const slug = path.basename(stepAbsPath, path.extname(stepAbsPath)).replace(/[^A-Za-z0-9_-]/g, '_');
  // v2: one world-placed STL per occurrence; older cache folders are not reused
  if (own) ownStepDir ??= fs.mkdtempSync(path.join(os.tmpdir(), 'cad-ide-steps-'));
  const outDir = own
    ? path.join(ownStepDir, crypto.createHash('sha256').update(await fsp.readFile(stepAbsPath)).digest('hex'))
    : path.join(CACHE_DIR, `step_${slug}_${crypto.createHash('sha1').update(`v2:${stepAbsPath}:${st.size}:${st.mtimeMs}`).digest('hex').slice(0, 10)}`);
  const markerPath = path.join(outDir, 'manifest.json');

  if (fs.existsSync(markerPath)) return outDir;

  await fsp.mkdir(outDir, { recursive: true });
  const backend = detectStepBackend(projectConfig || rootProjectConfig, { projectDir: OPTS.root });

  if (backend === 'ocp') {
    try {
      const ocpRes = await convertStepWithOcp({
        stepPath: stepAbsPath,
        outDir,
        projectDir: OPTS.root,
      });
      const stepMeta = ocpRes?.meta || readStepMeta(outDir);
      const parts = Array.isArray(stepMeta?.parts)
        ? stepMeta.parts
          .filter((p) => p && p.file && fs.existsSync(path.join(outDir, p.file)))
          .map((p) => ({
            name: p.name,
            displayName: p.displayName || p.name,
            group: p.group || 'Assembly',
            file: p.file,
            ...(p.colorHex ? { color: p.colorHex } : {}),
            ...(p.isInstance !== undefined ? { isInstance: p.isInstance } : {}),
            ...(p.transform ? { transform: p.transform } : {}),
            ...(p.volumeMm3 !== undefined ? { volumeMm3: p.volumeMm3 } : {}),
            ...(p.comMm ? { comMm: p.comMm } : {}),
            ...(p.watertight !== undefined ? { watertight: p.watertight } : {}),
          }))
        : [];
      const manifest = {
        title: path.basename(stepAbsPath),
        sourceStep: stepAbsPath,
        backend: 'ocp',
        upAxis: 'Z',
        parts,
      };
      await fsp.writeFile(markerPath, JSON.stringify(manifest, null, 2), 'utf8');
      return outDir;
    } catch (err) {
      console.warn('[viewer] OCP STEP conversion failed, falling back to DRAWEXE:', err?.message || err);
    }
  }

  if (backend === 'none') {
    throw new Error('No STEP conversion backend available (install Python OCP or OpenCASCADE DRAWEXE)');
  }




  const env = {
    ...process.env,
    CASROOT: process.env.CASROOT || '/usr/share/opencascade',
  };
  env.DRAWHOME = `${env.CASROOT}/resources/DrawResources`;
  env.DRAWDEFAULT = `${env.DRAWHOME}/DrawDefault`;
  env.CSF_DrawPluginDefaults = env.DRAWHOME;
  env.CSF_STEPDefaults = `${env.CASROOT}/resources/XSTEPResource`;
  env.CSF_XSMessage = `${env.CASROOT}/resources/XSMessage`;
  env.CSF_SHMessage = `${env.CASROOT}/resources/SHMessage`;
  env.CSF_StandardDefaults = `${env.CASROOT}/resources/StdResource`;
  env.CSF_XCAFDefaults = `${env.CASROOT}/resources/StdResource`;

  const drawexe = findProgram('DRAWEXE', { projectDir: OPTS.root });
  if (!drawexe) throw new Error('DRAWEXE not found');
  // DRAWEXE puts the name after -f into a Tcl command as it is, so the script gets a plain name in a
  // folder of its own, and never lies in the project.
  const scriptDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cad-ide-tcl-'));
  try {
    await fsp.writeFile(path.join(scriptDir, 'convert.tcl'), stepScript(stepAbsPath, outDir), 'utf8');
    await execFileAsync(drawexe, ['-b', '-f', 'convert.tcl'], { cwd: scriptDir, env, timeout: 180000, maxBuffer: 16 * 1024 * 1024 });
  } finally {
    await fsp.rm(scriptDir, { recursive: true, force: true }).catch(() => {});
  }

  const parts = [];
  try {
    const tsv = await fsp.readFile(path.join(outDir, '_parts.tsv'), 'utf8');
    for (const line of tsv.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [name, group, file] = line.split('\t');
      if (file && fs.existsSync(path.join(outDir, file))) {
        parts.push({ name, group: group || 'Assembly', file });
      }
    }
  } catch {}

  const manifest = {
    title: path.basename(stepAbsPath),
    sourceStep: stepAbsPath,
    upAxis: 'Z',
    parts,
  };
  await fsp.writeFile(markerPath, JSON.stringify(manifest, null, 2), 'utf8');
  return outDir;
}

// Collect all mesh files for a model (directory or single file). `root` is another folder for a trial:
// its files are read there, settings still come from the main project, and nothing is remembered.
async function scanModel(modelEntry, { root = OPTS.root } = {}) {
  const isMain = root === OPTS.root;
  let baseDir = modelEntry.path;
  let singleFile = null;
  const cfgDir = modelEntry.kind === 'dir' ? modelEntry.path : path.dirname(modelEntry.path);
  const projectConfig = loadProjectConfig(OPTS.root, isMain ? cfgDir : path.join(OPTS.root, path.relative(root, cfgDir)));
  const skipDirs = getSkipDirs(projectConfig);

  if (modelEntry.kind === 'step') {
    baseDir = await ensureStepConverted(modelEntry.path, projectConfig, { own: !isMain });
  } else if (modelEntry.kind === 'file') {
    baseDir = path.dirname(modelEntry.path);
    singleFile = path.basename(modelEntry.path);
  }

  const prevSnap = isMain ? modelSnapshots.get(modelEntry.id) || null : null;
  const [manifest, assemblyMeta, printableSet, sourceHints, gitInfo, bom, printability] = await Promise.all([
    loadManifestMeta(baseDir),
    loadAssemblyMeta(baseDir),
    findPrintableStls(baseDir),
    findSourceHints(baseDir, projectConfig),
    getGitStatusMap(baseDir),
    readHardwareBom(modelEntry, root),
    readPrintabilityData(modelEntry, root),
  ]);

  const stepMetaDoc = readStepMeta(baseDir);
  const stepPartsByFile = new Map();
  const stepPartsByName = new Map();
  if (stepMetaDoc && Array.isArray(stepMetaDoc.parts)) {
    for (const sp of stepMetaDoc.parts) {
      if (sp?.file && !stepPartsByFile.has(sp.file)) stepPartsByFile.set(sp.file, sp);
      if (sp?.name && !stepPartsByName.has(sp.name)) stepPartsByName.set(sp.name, sp);
    }
  }

  const manifestPartsByFile = new Map();
  const manifestPartsByName = new Map();
  if (manifest && manifest.parts) {
    if (Array.isArray(manifest.parts)) {
      manifest.parts.forEach((p, idx) => {
        const item = { ...p, order: idx };
        if (p.file) manifestPartsByFile.set(p.file, item);
        if (p.name) manifestPartsByName.set(p.name, item);
      });
    } else if (typeof manifest.parts === 'object') {
      Object.entries(manifest.parts).forEach(([k, v], idx) => {
        const item = { name: k, ...v, order: idx };
        manifestPartsByName.set(k, item);
        if (v.file) manifestPartsByFile.set(v.file, item);
      });
    }
  }

  const discoveredFiles = [];
  if (singleFile) {
    discoveredFiles.push({ relPath: singleFile, absPath: path.join(baseDir, singleFile) });
  } else {
    async function collect(dir, relPrefix) {
      let entries;
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.name.startsWith('.')) continue;
        const abs = path.join(dir, e.name);
        const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (!skipDirs.has(e.name)) await collect(abs, rel);
        } else if (e.isFile()) {
          const ext = path.extname(e.name).toLowerCase();
          if (MESH_EXTS.has(ext)) {
            discoveredFiles.push({ relPath: rel, absPath: abs });
          }
        }
      }
    }
    await collect(baseDir, '');
  }

  const nowMs = Date.now();
  const overrideRegexes = Array.isArray(projectConfig?.materials?.overrides)
    ? projectConfig.materials.overrides.map((r) => {
        try { return r?.pattern ? new RegExp(r.pattern, r.flags || 'i') : null; } catch { return null; }
      }).filter(Boolean)
    : [];

  const parts = [];
  const unreadable = []; // left out of parts, so a comparison of all parts would be incomplete
  for (const f of discoveredFiles) {
    let info;
    let inspectFailed = false;
    try {
      info = await inspectMeshFile(f.absPath);
      if (!info.valid) inspectFailed = true;
    } catch {
      inspectFailed = true;
    }
    if (inspectFailed) {
      const prevPart = prevSnap?.partsById?.get(f.relPath);
      if (prevPart) {
        let grace = invalidMeshGrace.get(f.absPath);
        if (!grace) {
          grace = { sinceMs: nowMs, part: prevPart };
          invalidMeshGrace.set(f.absPath, grace);
        }
        if (nowMs - grace.sinceMs < INVALID_MESH_GRACE_MS) {
          parts.push({ ...grace.part });
          continue;
        }
        invalidMeshGrace.delete(f.absPath);
      }
      unreadable.push(f.relPath);
      continue;
    }
    invalidMeshGrace.delete(f.absPath);

    const ext = path.extname(f.relPath).toLowerCase().slice(1);
    const stem = path.basename(f.relPath, path.extname(f.relPath));
    const subFolder = path.dirname(f.relPath);
    const mMeta = manifestPartsByFile.get(f.relPath) || manifestPartsByName.get(stem);
    const aMeta = assemblyMeta?.partMeta.get(stem);
    const sMeta = stepPartsByFile.get(f.relPath) || stepPartsByName.get(stem) || null;

    // When an assembly folder has an authoritative parts.txt, skip stale orphan STLs left over from deleted parts
    if (!singleFile && assemblyMeta && assemblyMeta.partMeta.size > 0 && !aMeta && !mMeta) {
      continue;
    }

    const name = sameForm(mMeta?.name || sMeta?.name || stem);
    const group = mMeta?.group || aMeta?.group || sMeta?.group || (subFolder !== '.' ? subFolder : 'Parts');
    const color = mMeta?.color || aMeta?.color || sMeta?.colorHex || fallbackColorFor(group);
    const printMeta = printability?.byPart?.[name] || printability?.byPart?.[stem] || null;
    const matResolved = resolvePartMaterial(name, mMeta, printMeta, projectConfig);
    const hasExplicitMat = Boolean(
      mMeta?.material ||
      printMeta?.material ||
      overrideRegexes.some((rx) => rx.test(name)),
    );
    const material = hasExplicitMat
      ? matResolved.material
      : (aMeta?.material || matResolved.material || 'default');
    // Only what the project says, never a default or a guess from the part's name: checks depend on it.
    const rule = (projectConfig?.materials?.overrides || []).find((r) => {
      try { return new RegExp(r.pattern, r.flags || 'i').test(name); } catch { return false; }
    });
    const materialGiven = rule?.material || mMeta?.material || printMeta?.material ? matResolved.material : null;
    const densityGCm3 = matResolved.densityGCm3 ?? null;
    const process = matResolved.process ?? projectConfig?.dfm?.defaultProcess ?? 'fdm';
    const order = mMeta?.order ?? aMeta?.order ?? 100000;
    const printable = mMeta?.printable ?? (printableSet.has(stem) || aMeta?.materialCode === 'P');
    const source = mMeta?.source || sourceHints.get(name) || sourceHints.get(stem) || null;
    const gitEntry = gitInfo.files.get(f.absPath);
    const gitStatus = gitEntry ? gitEntry.status : 'clean';
    const repoRelPath = gitEntry ? gitEntry.repoRelPath : (
      gitInfo.repoRoot ? path.relative(gitInfo.repoRoot, f.absPath).split(path.sep).join('/') : null
    );
    const stepMeta = sMeta ? {
      volumeMm3: sMeta.volumeMm3 ?? null,
      comMm: sMeta.comMm ?? null,
      inertiaUnitDensity: sMeta.inertiaUnitDensity ?? null,
      cylinders: Array.isArray(sMeta.cylinders) ? sMeta.cylinders : [],
      watertight: sMeta.watertight ?? null,
    } : null;

    parts.push({
      id: f.relPath,
      name,
      file: f.relPath,
      absPath: f.absPath,
      format: ext,
      group,
      groupIndex: aMeta?.groupIndex ?? 999,
      color,
      material,
      materialGiven,
      densityGCm3,
      process,
      materialCode: aMeta?.materialCode || null,
      printable,
      source,
      size: info.size,
      mtimeMs: info.mtimeMs,
      hash: info.hash,
      fullHash: info.fullHash,
      triCount: info.triCount,
      gitStatus,
      canGitDiff: gitInfo.isGitRepo && gitStatus === 'modified',
      repoRelPath,
      order,
      ...(stepMeta ? { stepMeta } : {}),
    });
  }

  parts.sort((a, b) => {
    if (a.groupIndex !== b.groupIndex) return a.groupIndex - b.groupIndex;
    if (a.order !== b.order) return a.order - b.order;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });

  // Group summary
  const groupMap = new Map();
  for (const p of parts) {
    if (!groupMap.has(p.group)) {
      groupMap.set(p.group, { name: p.group, count: 0, changedCount: 0, printableCount: 0 });
    }
    const g = groupMap.get(p.group);
    g.count++;
    if (p.gitStatus !== 'clean') g.changedCount++;
    if (p.printable) g.printableCount++;
  }


  const partsById = new Map(parts.map(p => [p.id, p]));
  const groups = Array.from(groupMap.values());
  const kinematics = await readKinematics(modelEntry, root, {
    groupNames: groups.map(g => g.name),
  });
  const revision = (modelSnapshots.get(modelEntry.id)?.revision || 0) + 1;
  const snapshot = {
    modelId: modelEntry.id,
    label: manifest?.title || modelEntry.label,
    path: modelEntry.path,
    baseDir,
    kind: modelEntry.kind,
    upAxis: manifest?.upAxis || 'Z',
    isGitRepo: gitInfo.isGitRepo,
    repoRoot: gitInfo.repoRoot,
    revision,
    scannedAt: Date.now(),
    parts,
    partsById,
    unreadable,
    bom,
    kinematics,
    groups,
  };
  if (isMain) modelSnapshots.set(modelEntry.id, snapshot);
  return snapshot;
}

function broadcastAll(eventName, payload) {
  const data = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of sseClients.values()) {
    try {
      client.res.write(data);
    } catch {}
  }
}

const buildRunner = createBuildRunner({
  root: OPTS.root,
  host: OPTS.host,
  projectConfig: rootProjectConfig,
  onChange: (status) => broadcastAll('build_status', status),
});

// ---------- design review: joint cards, checks, trials, flat patterns, build123d parts ----------

const b123d = createB123dService({
  root: OPTS.root,
  config: () => loadProjectConfig(OPTS.root),
});
const sheets = createSheetService({ shopRoot: OPTS.root, getPython: () => b123d.env(), warningsBlock: () => loadProjectConfig(OPTS.root).sheet.warningsBlock });

const designService = createDesignService({
  root: OPTS.root,
  sheets,
  config: () => loadProjectConfig(OPTS.root),
  ignoredDirs: () => getSkipDirs(loadProjectConfig(OPTS.root)),
  densityOf: (part, material) => resolvePartMaterial(part.name, { material }, null, loadProjectConfig(OPTS.root)).densityGCm3,
  // `steps` picks the STEP models, which may need a slow conversion, or all others.
  async scan(dir, { steps }) {
    const entries = (await discoverModels(dir)).filter((e) => (e.kind === 'step') === steps);
    const out = [];
    for (const entry of entries) {
      try {
        out.push({ id: entry.id, label: entry.label, kind: entry.kind, path: entry.path, snap: await scanModel(entry, { root: dir }) });
      } catch (err) {
        console.error(`[viewer] ${entry.label} could not be scanned:`, err.message);
      }
    }
    return out;
  },
  modelLabels: async (dir) => (await discoverModels(dir)).map((e) => e.label),
  async robotOf(dir, model) {
    const modelDir = model.kind === 'dir' ? model.path : path.dirname(model.path);
    const ctx = { snap: model.snap, modelDir, projectConfig: loadProjectConfig(OPTS.root, path.join(OPTS.root, path.relative(dir, modelDir))) };
    const robot = await loadRobotForContext(ctx, dir);
    return { robot, error: ctx.robotError };
  },
  buildScript: (dir, script) => b123d.runScript(dir, script),
  /** The project's own build command, run in a trial's folder with the main project's settings. */
  async runBuild(dir) {
    const runner = createBuildRunner({ root: dir, host: OPTS.host, projectConfig: loadProjectConfig(OPTS.root) });
    try {
      await runner.ready;
      const started = runner.startBuild({ mode: 'fast' });
      if (!started.ok) return { ok: false, output: started.error };
      let status = runner.getStatus();
      while (status.running) {
        await new Promise((resolve) => setTimeout(resolve, 150));
        status = runner.getStatus();
      }
      return { ok: status.last.ok === true, output: status.tail.join('\n') };
    } finally {
      runner.dispose();
    }
  },
});

/** The part of an open model as the sheet service wants it, or null. */
async function sheetPartOf(modelId, partId) {
  const ctx = await getModelContext(modelId);
  const part = ctx?.snap.parts.find((p) => p.id === partId) ?? ctx?.snap.parts.find((p) => p.name === partId);
  return part ? toSheetPart(ctx, part) : null;
}

const toSheetPart = (ctx, part) => ({
  name: part.name,
  material: part.materialGiven,
  meshFile: ctx.entry.kind === 'step' ? null : part.absPath,
  stepFile: ctx.entry.kind === 'step' ? ctx.entry.path : null,
});

/** What the shop rules say about each made part, for gate G6: [{ part, payload }]. */
async function sheetVerdicts(ctx) {
  const out = [];
  for (const part of ctx.snap.parts) {
    if (!normalizeDfmProcess(part.process)) continue; // bought parts, boards and cables
    try {
      out.push({ part, payload: (await sheets.find(OPTS.root, toSheetPart(ctx, part))).payload });
    } catch (err) {
      out.push({ part, payload: { sheet: null, status: 'skipped', findings: [], reason: err.message } });
    }
  }
  return out;
}

const handleDesignRequest = createDesignRoutes({
  root: OPTS.root,
  service: designService,
  sheets,
  b123d,
  partOf: sheetPartOf,
  sendJson,
  readBodyJson,
  onChange: () => broadcastAll('design_changed', {}),
});

async function syncVerifyToClients(modelEntry) {
  let hasClients = false;
  for (const client of sseClients.values()) {
    if (client.modelId === modelEntry.id) { hasClients = true; break; }
  }
  if (!hasClients) return;
  const report = await readVerificationReport(modelEntry, OPTS.root);
  for (const client of sseClients.values()) {
    if (client.modelId !== modelEntry.id || client.verifyRevision === report.revision) continue;
    const data = JSON.stringify({ modelId: modelEntry.id, report });
    try {
      client.res.write(`event: verify_changed\ndata: ${data}\n\n`);
      client.verifyRevision = report.revision;
    } catch {}
  }
}

async function syncKinematicsToClients(modelEntry) {
  let hasClients = false;
  for (const client of sseClients.values()) {
    if (client.modelId === modelEntry.id) { hasClients = true; break; }
  }
  if (!hasClients) return;
  const snap = modelSnapshots.get(modelEntry.id);
  const kinematics = await readKinematics(modelEntry, OPTS.root, {
    groupNames: snap ? snap.groups.map(g => g.name) : undefined,
  });
  if (snap) snap.kinematics = kinematics;
  const nextRev = kinematics?.revision ?? null;
  for (const client of sseClients.values()) {
    if (client.modelId !== modelEntry.id || client.kinematicsRevision === nextRev) continue;
    const data = JSON.stringify({ modelId: modelEntry.id, kinematics });
    try {
      client.res.write(`event: kinematics_changed\ndata: ${data}\n\n`);
      client.kinematicsRevision = nextRev;
    } catch {}
  }
}

async function syncInsertionToClients(modelEntry) {
  let hasClients = false;
  for (const client of sseClients.values()) {
    if (client.modelId === modelEntry.id) { hasClients = true; break; }
  }
  if (!hasClients) return;
  const insertion = await readInsertionData(modelEntry, OPTS.root);
  const nextRev = insertion?.revision ?? 'empty';
  for (const client of sseClients.values()) {
    if (client.modelId !== modelEntry.id || client.insertionRevision === nextRev) continue;
    const data = JSON.stringify({ modelId: modelEntry.id, insertion });
    try {
      client.res.write(`event: insertion_changed\ndata: ${data}\n\n`);
      client.insertionRevision = nextRev;
    } catch {}
  }
}

async function syncPrintabilityToClients(modelEntry) {
  let hasClients = false;
  for (const client of sseClients.values()) {
    if (client.modelId === modelEntry.id) { hasClients = true; break; }
  }
  if (!hasClients) return;
  const printability = await readPrintabilityData(modelEntry, OPTS.root);
  const nextRev = printability?.revision ?? 'empty';
  for (const client of sseClients.values()) {
    if (client.modelId !== modelEntry.id || client.printabilityRevision === nextRev) continue;
    const data = JSON.stringify({ modelId: modelEntry.id, printability });
    try {
      client.res.write(`event: printability_changed\ndata: ${data}\n\n`);
      client.printabilityRevision = nextRev;
    } catch {}
  }
}

async function triggerModelRescan(modelEntry, reason = 'watch') {
  const newSnap = await scanModel(modelEntry);

  // Track delivery per connected tab. Another tab can refresh its
  // snapshot between a file change and this watcher firing.
  for (const client of sseClients.values()) {
    if (client.modelId !== modelEntry.id || client.bomRevision === newSnap.bom?.revision) continue;
    const data = JSON.stringify({ modelId: modelEntry.id, bom: newSnap.bom });
    try {
      client.res.write(`event: bom_changed\ndata: ${data}\n\n`);
      client.bomRevision = newSnap.bom?.revision;
    } catch {}
  }

  const nextKinRev = newSnap.kinematics?.revision ?? null;
  for (const client of sseClients.values()) {
    if (client.modelId !== modelEntry.id || client.kinematicsRevision === nextKinRev) continue;
    const data = JSON.stringify({ modelId: modelEntry.id, kinematics: newSnap.kinematics });
    try {
      client.res.write(`event: kinematics_changed\ndata: ${data}\n\n`);
      client.kinematicsRevision = nextKinRev;
    } catch {}
  }

  await syncVerifyToClients(modelEntry);
  await syncInsertionToClients(modelEntry);
  await syncPrintabilityToClients(modelEntry);

  // A second tab fetching /api/model must not consume the first tab's
  // changes. Compare against the last parts delivered on each stream.
  for (const client of sseClients.values()) {
    if (client.modelId !== modelEntry.id || client.snapshot.revision >= newSnap.revision) continue;
    const diff = diffSnapshots(client.snapshot, newSnap);
    if (Object.values(diff).some(list => list.length)) {
      const payload = {
        modelId: modelEntry.id,
        revision: newSnap.revision,
        timestamp: Date.now(),
        reason,
        added: diff.added.map(stripAbs),
        modified: diff.modified.map(stripAbs),
        metaChanged: diff.metaChanged.map(stripAbs),
        removed: diff.removed,
        groups: newSnap.groups,
        kinematics: newSnap.kinematics || null,
        totalParts: newSnap.parts.length,
      };
      client.res.write(`event: parts_changed\ndata: ${JSON.stringify(payload)}\n\n`);
    }
    client.snapshot = newSnap;
  }
}

function stripAbs(part) {
  const { absPath, ...rest } = part;
  return rest;
}

function hasSseClientsForModel(modelId) {
  for (const c of sseClients.values()) {
    if (c.modelId === modelId) return true;
  }
  return false;
}

function scheduleWatcherCleanup(modelId, delayMs = WATCHER_IDLE_MS) {
  const entry = modelWatchers.get(modelId);
  if (!entry) return;
  if (hasSseClientsForModel(modelId)) {
    entry.cancelIdleCleanup();
    return;
  }
  entry.scheduleIdleCleanup(delayMs);
}

function cancelWatcherCleanup(modelId) {
  const entry = modelWatchers.get(modelId);
  if (entry) entry.cancelIdleCleanup();
}

function ensureModelWatcher(modelEntry, baseDir) {
  const existing = modelWatchers.get(modelEntry.id);
  if (existing) {
    if (!hasSseClientsForModel(modelEntry.id)) {
      existing.scheduleIdleCleanup(Math.max(WATCHER_IDLE_MS, 15000));
    }
    return existing;
  }

  const watchers = new Set();
  let debounceTimer = null;
  let verifyTimer = null;
  let kinTimer = null;
  let insertionTimer = null;
  let printabilityTimer = null;
  let roboticsTimer = null;
  let idleTimer = null;
  let pendingRetry = 0;
  let disposed = false;
  const watchedTestsDirs = new Set();
  const watchedRefDirs = new Set();

  const registerWatcher = (w, onErr) => {
    watchers.add(w);
    w.on('error', () => {
      watchers.delete(w);
      try { w.close(); } catch {}
      if (onErr) onErr();
    });
  };

  const scheduleVerify = (delay = 220) => {
    if (disposed || !hasSseClientsForModel(modelEntry.id)) return;
    clearTimeout(verifyTimer);
    verifyTimer = setTimeout(async () => {
      verifyTimer = null;
      if (disposed || !hasSseClientsForModel(modelEntry.id)) return;
      try {
        await syncVerifyToClients(modelEntry);
      } catch (err) {
        console.error('[viewer] verify sync error:', err.message);
      }
    }, delay);
  };

  const scheduleKinematics = (delay = 220) => {
    if (disposed || !hasSseClientsForModel(modelEntry.id)) return;
    clearTimeout(kinTimer);
    kinTimer = setTimeout(async () => {
      kinTimer = null;
      if (disposed || !hasSseClientsForModel(modelEntry.id)) return;
      try {
        await syncKinematicsToClients(modelEntry);
      } catch (err) {
        console.error('[viewer] kinematics sync error:', err.message);
      }
    }, delay);
  };

  const scheduleInsertion = (delay = 220) => {
    if (disposed || !hasSseClientsForModel(modelEntry.id)) return;
    clearTimeout(insertionTimer);
    insertionTimer = setTimeout(async () => {
      insertionTimer = null;
      if (disposed || !hasSseClientsForModel(modelEntry.id)) return;
      try {
        await syncInsertionToClients(modelEntry);
      } catch (err) {
        console.error('[viewer] insertion sync error:', err.message);
      }
    }, delay);
  };

  const schedulePrintability = (delay = 220) => {
    if (disposed || !hasSseClientsForModel(modelEntry.id)) return;
    clearTimeout(printabilityTimer);
    printabilityTimer = setTimeout(async () => {
      printabilityTimer = null;
      if (disposed || !hasSseClientsForModel(modelEntry.id)) return;
      try {
        await syncPrintabilityToClients(modelEntry);
      } catch (err) {
        console.error('[viewer] printability sync error:', err.message);
      }
    }, delay);
  };

  // The Robot panel reads these files on their own: tell it to read them again.
  const scheduleRobotics = (filename) => {
    if (!/(^|[\\/])(robot\.kinematics|cad-ide|harnesses|ecad)\.json$|\.(urdf|kicad_pcb)$/i.test(filename)) return;
    clearTimeout(roboticsTimer);
    roboticsTimer = setTimeout(() => {
      if (!disposed) broadcastAll('robotics_changed', { modelId: modelEntry.id });
    }, 300);
  };

  const attachTestsWatcher = (dir) => {
    if (disposed || !dir || watchedTestsDirs.has(dir) || !fs.existsSync(dir)) return;
    try {
      const wt = fs.watch(dir, (eventType, filename) => {
        if (disposed) return;
        if (!filename) {
          scheduleVerify(220);
          scheduleKinematics(220);
          scheduleInsertion(220);
          schedulePrintability(220);
          return;
        }
        if (/^(common\.txt|touch\.txt|strand_contacts\.txt|clearance\.csv|joints\.(csv|json)|wrist_fit\.csv|apm_motion\.json)$/i.test(filename)) {
          scheduleVerify(220);
        }
        if (/^(motor_axes\.h|envelope\.csv|grid\.csv|apm_motion\.json)$/i.test(filename)) {
          scheduleKinematics(220);
        }
        if (/^insertion\.csv$/i.test(filename)) {
          scheduleInsertion(220);
        }
        if (/^(print\.csv|SV06\.csv|slices\.txt|neptune_slices\.txt)$/i.test(filename)) {
          schedulePrintability(220);
        }
      });
      watchedTestsDirs.add(dir);
      registerWatcher(wt, () => { watchedTestsDirs.delete(dir); });
    } catch {}
  };

  const attachRefWatcher = (dir) => {
    if (disposed || !dir || watchedRefDirs.has(dir) || !fs.existsSync(dir)) return;
    try {
      const wr = fs.watch(dir, (eventType, filename) => {
        if (disposed) return;
        if (!filename || /^(capstan|wrist_ropes|apm)\.json$/i.test(filename)) {
          scheduleKinematics(200);
        }
      });
      watchedRefDirs.add(dir);
      registerWatcher(wr, () => { watchedRefDirs.delete(dir); });
    } catch {}
  };

  const scheduleScan = (reason, delay = 180) => {
    if (disposed || !hasSseClientsForModel(modelEntry.id)) return;
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(async () => {
      debounceTimer = null;
      if (disposed || !hasSseClientsForModel(modelEntry.id)) return;
      try {
        await triggerModelRescan(modelEntry, reason);
        // If any files were still mid-write during a build, do one follow-up sweep
        if (!disposed && pendingRetry < 1 && reason === 'fs') {
          pendingRetry++;
          scheduleScan('fs-settle', 450);
        } else {
          pendingRetry = 0;
        }
      } catch (err) {
        console.error('[viewer] rescan error:', err.message);
      }
    }, delay);
  };

  // Watch target mesh directory
  let fsWatchHealthy = false;
  let timer = null;
  let currentPollMs = 0;

  const setPollInterval = (healthy) => {
    const desiredMs = healthy ? SAFETY_POLL_MS : FALLBACK_POLL_MS;
    if (timer && currentPollMs === desiredMs) return;
    if (timer) clearInterval(timer);
    currentPollMs = desiredMs;
    timer = setInterval(async () => {
      if (disposed || !hasSseClientsForModel(modelEntry.id)) return;
      try {
        await triggerModelRescan(modelEntry, 'poll');
      } catch {}
    }, desiredMs);
    timer.unref?.();
    record.timer = timer;
  };

  try {
    const w1 = fs.watch(baseDir, { recursive: true }, (eventType, filename) => {
      if (disposed || !filename) return;
      if (filename.startsWith('.')) return;
      scheduleRobotics(filename);
      scheduleScan('fs', 180);
    });
    fsWatchHealthy = true;
    registerWatcher(w1, () => {
      fsWatchHealthy = false;
      setPollInterval(false);
    });
  } catch (err) {
    // Fallback if recursive watch unsupported
    try {
      const w1 = fs.watch(baseDir, () => { if (!disposed) scheduleScan('fs', 180); });
      fsWatchHealthy = true;
      registerWatcher(w1, () => {
        fsWatchHealthy = false;
        setPollInterval(false);
      });
    } catch {
      fsWatchHealthy = false;
    }
  }

  // Watch parent directory for metadata updates (parts.txt, assemble.tcl, manifest.json, .py source hints)
  const parentDir = path.dirname(baseDir);
  if (parentDir && parentDir !== baseDir && fs.existsSync(parentDir)) {
    try {
      const w2 = fs.watch(parentDir, (eventType, filename) => {
        if (disposed || !filename) return;
        if (filename === 'tests') {
          attachTestsWatcher(path.join(parentDir, 'tests'));
          scheduleVerify(220);
          scheduleKinematics(220);
          scheduleInsertion(220);
          schedulePrintability(220);
          return;
        }
        if (filename === 'ref') {
          attachRefWatcher(path.join(parentDir, 'ref'));
          scheduleKinematics(220);
          return;
        }
        scheduleRobotics(filename);
        if (/^(parts\.txt|assemble\.tcl|manifest\.json|BOM_hardware\.(csv|json)|BOM\.json|robot\.kinematics\.json|cad-ide\.json|harnesses\.json|ecad\.json)$/i.test(filename) || /\.(py|scad)$/i.test(filename)) {
          scheduleScan('meta', 250);
        }
      });
      registerWatcher(w2);
    } catch {}
  }

  // Watch tests/ directory for verification & kinematic output updates
  attachTestsWatcher(path.join(baseDir, 'tests'));
  if (parentDir && parentDir !== baseDir) {
    attachTestsWatcher(path.join(parentDir, 'tests'));
  }

  // Watch ref/ directory for fallback kinematic JSON updates (capstan.json, wrist_ropes.json)
  attachRefWatcher(path.join(baseDir, 'ref'));
  if (parentDir && parentDir !== baseDir) {
    attachRefWatcher(path.join(parentDir, 'ref'));
  }

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    if (timer) clearInterval(timer);
    clearTimeout(debounceTimer);
    clearTimeout(verifyTimer);
    clearTimeout(kinTimer);
    clearTimeout(insertionTimer);
    clearTimeout(printabilityTimer);
    clearTimeout(roboticsTimer);
    clearTimeout(idleTimer);
    for (const w of watchers) {
      try { w.close(); } catch {}
    }
    watchers.clear();
    watchedTestsDirs.clear();
    watchedRefDirs.clear();
    if (modelWatchers.get(modelEntry.id) === record) {
      modelWatchers.delete(modelEntry.id);
    }
  };

  const cancelIdleCleanup = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const scheduleIdleCleanup = (delayMs = WATCHER_IDLE_MS) => {
    if (disposed) return;
    cancelIdleCleanup();
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (!hasSseClientsForModel(modelEntry.id)) {
        dispose();
      }
    }, delayMs);
    idleTimer.unref?.();
  };

  const record = { watchers, timer: null, dispose, scheduleIdleCleanup, cancelIdleCleanup };
  setPollInterval(fsWatchHealthy);
  modelWatchers.set(modelEntry.id, record);
  if (!hasSseClientsForModel(modelEntry.id)) {
    scheduleIdleCleanup(Math.max(WATCHER_IDLE_MS, 15000));
  }
  return record;
}

// HTTP helpers
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.stl': 'application/octet-stream',
  '.obj': 'text/plain; charset=utf-8',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.ply': 'application/octet-stream',
  '.3mf': 'application/vnd.ms-package.3dmanufacturing-3dmodel+xml',
  '.step': 'application/step',
  '.stp': 'application/step',
  '.xml': 'application/xml; charset=utf-8',
};

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readBodyJson(req, limit = 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limit) throw new Error('Body too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

async function serveStaticFile(res, absPath, cacheControl = 'no-cache') {
  try {
    const st = await fsp.stat(absPath);
    if (!st.isFile()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(absPath).toLowerCase();
    const contentType = MIME[ext] || 'application/octet-stream';
    // Buffer modest files (all STLs/assets) so Content-Length always matches even if a build rewrites the file
    if (st.size <= 32 * 1024 * 1024) {
      const data = await fsp.readFile(absPath);
      if (res.writableEnded) return;
      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': data.length,
        'Cache-Control': cacheControl,
      });
      res.end(data);
      return;
    }
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': st.size,
      'Cache-Control': cacheControl,
    });
    const stream = fs.createReadStream(absPath);
    stream.on('error', (err) => {
      console.error('[viewer] stream error:', absPath, err.message);
      if (!res.headersSent) {
        res.writeHead(500);
        res.end('Read error');
      } else {
        res.destroy();
      }
    });
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  } catch {
    if (!res.headersSent) {
      res.writeHead(404);
      res.end('Not found');
    }
  }
}

// ============================================================================
// STL / 3MF Print Export Helpers (Zero-dependency spec-compliant 3MF & STL)
// ============================================================================
const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32Buf(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function buildZipBuffer(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32Buf(raw);
    const comp = zlib.deflateRawSync(raw, { level: 6 });

    const lh = Buffer.alloc(30 + nameBuf.length);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0, 6);
    lh.writeUInt16LE(8, 8); // deflate
    lh.writeUInt16LE(0, 10);
    lh.writeUInt16LE(0, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    nameBuf.copy(lh, 30);
    locals.push(lh, comp);

    const ch = Buffer.alloc(46 + nameBuf.length);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0, 8);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt16LE(0, 12);
    ch.writeUInt16LE(0, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34);
    ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(0, 38);
    ch.writeUInt32LE(offset, 42);
    nameBuf.copy(ch, 46);
    centrals.push(ch);
    offset += lh.length + comp.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

function parseStlTriangles(buf) {
  // Returns Float32Array of length triCount * 9 (x0,y0,z0, x1,y1,z1, x2,y2,z2)
  if (buf.length >= 84) {
    const n = buf.readUInt32LE(80);
    if (84 + n * 50 === buf.length) {
      const out = new Float32Array(n * 9);
      let off = 84;
      for (let i = 0; i < n; i++) {
        // skip normal (12 bytes)
        const base = i * 9;
        for (let j = 0; j < 9; j++) out[base + j] = buf.readFloatLE(off + 12 + j * 4);
        off += 50;
      }
      return out;
    }
  }
  // ASCII STL fallback
  const text = buf.toString('utf8');
  const nums = [];
  const re = /vertex\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    nums.push(parseFloat(m[1]), parseFloat(m[2]), parseFloat(m[3]));
  }
  return new Float32Array(nums);
}

function writeBinaryStl(triArrays) {
  let totalTris = 0;
  for (const a of triArrays) totalTris += Math.floor(a.length / 9);
  const out = Buffer.alloc(84 + totalTris * 50);
  out.write('Exported from CAD IDE', 0, 'ascii');
  out.writeUInt32LE(totalTris, 80);
  let off = 84;
  for (const arr of triArrays) {
    const n = Math.floor(arr.length / 9);
    for (let i = 0; i < n; i++) {
      const b = i * 9;
      const ax = arr[b], ay = arr[b + 1], az = arr[b + 2];
      const bx = arr[b + 3], by = arr[b + 4], bz = arr[b + 5];
      const cx = arr[b + 6], cy = arr[b + 7], cz = arr[b + 8];
      const ux = bx - ax, uy = by - ay, uz = bz - az;
      const vx = cx - ax, vy = cy - ay, vz = cz - az;
      let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const len = Math.hypot(nx, ny, nz) || 1;
      nx /= len; ny /= len; nz /= len;
      out.writeFloatLE(nx, off); out.writeFloatLE(ny, off + 4); out.writeFloatLE(nz, off + 8);
      for (let j = 0; j < 9; j++) out.writeFloatLE(arr[b + j], off + 12 + j * 4);
      out.writeUInt16LE(0, off + 48);
      off += 50;
    }
  }
  return out;
}

function xmlEsc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function build3mfBuffer(meshItems) {
  // meshItems: [{ name, tris: Float32Array, alreadyBedOriented: bool }]
  const objXml = [];
  const itemXml = [];
  let cursorX = 0;

  meshItems.forEach((item, idx) => {
    const objId = idx + 1;
    const tris = item.tris;
    const n = Math.floor(tris.length / 9);
    // Deduplicate vertices with 1e-4 mm precision and compute bbox
    const vMap = new Map();
    const verts = [];
    const faces = [];
    let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let i = 0; i < n * 3; i++) {
      const x = tris[i * 3], y = tris[i * 3 + 1], z = tris[i * 3 + 2];
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      if (z < minZ) minZ = z;
    }
    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;
    const widthX = Math.max(1, maxX - minX);
    const shiftX = meshItems.length > 1 ? (cursorX + widthX * 0.5 - cx) : -cx;
    const shiftY = -cy;
    const shiftZ = -minZ; // Always land flat on Z = 0 build plate!
    cursorX += widthX + 8;

    const getVid = (x, y, z) => {
      const px = +(x + shiftX).toFixed(4);
      const py = +(y + shiftY).toFixed(4);
      const pz = +(z + shiftZ).toFixed(4);
      const key = `${px},${py},${pz}`;
      let id = vMap.get(key);
      if (id === undefined) {
        id = verts.length;
        vMap.set(key, id);
        verts.push(`<vertex x="${px}" y="${py}" z="${pz}"/>`);
      }
      return id;
    };
    for (let i = 0; i < n; i++) {
      const b = i * 9;
      const v1 = getVid(tris[b], tris[b + 1], tris[b + 2]);
      const v2 = getVid(tris[b + 3], tris[b + 4], tris[b + 5]);
      const v3 = getVid(tris[b + 6], tris[b + 7], tris[b + 8]);
      if (v1 !== v2 && v2 !== v3 && v3 !== v1) {
        faces.push(`<triangle v1="${v1}" v2="${v2}" v3="${v3}"/>`);
      }
    }
    objXml.push(
      `    <object id="${objId}" name="${xmlEsc(item.name)}" type="model">\n` +
      `      <mesh>\n` +
      `        <vertices>\n          ${verts.join('\n          ')}\n        </vertices>\n` +
      `        <triangles>\n          ${faces.join('\n          ')}\n        </triangles>\n` +
      `      </mesh>\n` +
      `    </object>`
    );
    itemXml.push(`    <item objectid="${objId}"/>`);
  });

  const modelXml =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">\n` +
    `  <resources>\n${objXml.join('\n')}\n  </resources>\n` +
    `  <build>\n${itemXml.join('\n')}\n  </build>\n` +
    `</model>\n`;

  const contentTypes =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">\n` +
    `  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>\n` +
    `  <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>\n` +
    `</Types>\n`;

  const rels =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n` +
    `  <Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>\n` +
    `</Relationships>\n`;

  return buildZipBuffer([
    { name: '[Content_Types].xml', data: contentTypes },
    { name: '_rels/.rels', data: rels },
    { name: '3D/3dmodel.model', data: modelXml },
  ]);
}

// Mutating API calls (POST) can start builds or open local paths, so block cross-site requests:
// a page on another origin can send "simple" text/plain POSTs without a CORS preflight, and DNS
// rebinding can point a foreign hostname at 127.0.0.1. Require a JSON content type (forces a
// preflight we never grant), a same-host Origin when one is sent, and a Host we actually serve.
const TRUSTED_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
function sketchSlug(text, fallback) {
  const slug = String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  return slug || fallback;
}

async function saveSketchFiles(body) {
  const dir = path.join(OPTS.root, '.cad-ide', 'sketches');
  await fsp.mkdir(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
  const base = `${sketchSlug(body.part, 'part')}--${sketchSlug(body.name, 'sketch')}--${stamp}`;
  const rel = (f) => path.relative(OPTS.root, path.join(dir, f)).split(path.sep).join('/');
  const out = { dir: rel(''), json: rel(`${base}.json`), svg: null, png: null, guide: null };
  // Keep a copy of the agent guide next to the sketches so the prompt can point at it.
  try {
    const guide = await fsp.readFile(path.join(__dirname, 'docs', 'sketches-for-agents.md'), 'utf8');
    const dest = path.join(dir, 'README.md');
    const cur = await fsp.readFile(dest, 'utf8').catch(() => null);
    if (cur !== guide) await fsp.writeFile(dest, guide);
    out.guide = rel('README.md');
  } catch { /* guide is optional */ }
  await fsp.writeFile(path.join(dir, `${base}.json`), `${JSON.stringify(body.json, null, 2)}\n`);
  if (typeof body.svg === 'string' && body.svg.startsWith('<svg')) {
    await fsp.writeFile(path.join(dir, `${base}.svg`), body.svg);
    out.svg = rel(`${base}.svg`);
  }
  const m = typeof body.png === 'string' ? body.png.match(/^data:image\/png;base64,([A-Za-z0-9+/=]+)$/) : null;
  if (m) {
    await fsp.writeFile(path.join(dir, `${base}.png`), Buffer.from(m[1], 'base64'));
    out.png = rel(`${base}.png`);
  }
  return out;
}

function requestHostname(req) {
  try { return new URL(`http://${req.headers.host || ''}`).hostname; } catch { return ''; }
}

// DNS rebinding makes a foreign page same-origin with this server, so even reads must be refused
// when they arrive under a name that is not ours. The attack needs a DNS name: a literal IP address
// (used to reach a server started with --host 0.0.0.0) cannot be rebound.
function rejectForeignHost(req, res) {
  const hostname = requestHostname(req);
  const ours = TRUSTED_HOSTNAMES.has(hostname)
    || hostname === String(OPTS.host || '').toLowerCase()
    || hostname === os.hostname().toLowerCase()
    || net.isIP(hostname.replace(/^\[|\]$/g, '')) !== 0;
  if (ours) return false;
  sendJson(res, 403, { error: 'Rejected: unknown Host. Open the viewer by IP address, localhost, this computer\'s name, or the name given to --host' });
  return true;
}

function rejectUntrustedMutation(req, res) {
  const hostHeader = String(req.headers.host || '');
  const hostname = requestHostname(req);
  const hostOk = TRUSTED_HOSTNAMES.has(hostname) || (OPTS.host && hostname === OPTS.host);
  const origin = req.headers.origin;
  let originOk = true;
  if (origin) {
    try { originOk = new URL(origin).host === hostHeader; } catch { originOk = false; }
  }
  const ctype = String(req.headers['content-type'] || '').toLowerCase();
  const jsonOk = ctype.startsWith('application/json');
  if (hostOk && originOk && jsonOk) return false;
  sendJson(res, 403, { error: 'Rejected: mutating requests must be same-origin JSON (Content-Type: application/json) to a loopback host' });
  return true;
}

// A page that is still open while this address starts to serve another project must not write there, so
// each request of the page that is no read says which project it is for. These may leave it out, because
// the MCP server or a documented script calls them, and those are started for one address, not for a page.
const WRITES_WITHOUT_PROJECT = [
  '/api/build', '/api/build/cancel', '/api/sketches', '/api/capture', '/api/verify/run', '/api/gates/run', '/api/import/studio-robot',
  '/api/robot-kinematics/evaluate', '/api/robot-kinematics/ik', '/api/sheet/unfold', '/api/build123d/parts',
  '/api/design/cards', '/api/design/trials', '/api/design/trials/score', '/api/design/reviews/packet', '/api/design/findings', '/api/design/findings/propose-check',
];

function rejectOtherProject(req, res, pathname) {
  const asked = req.headers['x-cad-ide-project'];
  if (asked === PROJECT_ID) return false;
  if (asked === undefined && (WRITES_WITHOUT_PROJECT.includes(pathname) || (req.method === 'PATCH' && /^\/api\/requests\/[^/]+$/.test(pathname)))) return false;
  sendJson(res, 409, {
    error: asked === undefined ? 'The request does not say which project it is for (X-Cad-Ide-Project). Reload the page' : 'This address serves another project now. Nothing was saved. Reload the page',
    code: 'OTHER_PROJECT',
    project: PROJECT_ID,
  });
  return true;
}

function normalizeDfmProcess(proc) {
  const p = String(proc || 'fdm').trim().toLowerCase();
  if (p === 'fdm' || p === 'cnc' || p === 'sheet') return p;
  if (p === 'sheet_metal' || p === 'waterjet' || p === 'laser') return 'sheet';
  if (p === 'turned') return 'cnc';
  if (p === 'cots' || p === 'pcb' || p === 'harness' || p === 'purchased') return null;
  return 'fdm';
}

function serializeMat4Map(mapObj) {
  const out = {};
  for (const [k, v] of Object.entries(mapObj || {})) {
    out[k] = v && typeof v === 'object'
      ? (ArrayBuffer.isView(v) ? Array.from(v) : { ...v, ...(v.matrix ? { matrix: Array.from(v.matrix) } : {}) })
      : v;
  }
  return out;
}

function serializeFk(fk) {
  if (!fk) return null;
  return {
    roots: fk.roots,
    jointValues: fk.jointValues,
    partToLink: fk.partToLink,
    links: serializeMat4Map(fk.links),
    joints: serializeMat4Map(fk.joints),
    endEffectors: serializeMat4Map(fk.endEffectors),
  };
}

async function getModelContext(modelId, { rescan = false } = {}) {
  const entry = await resolveModelById(modelId);
  if (!entry) return null;
  let snap = rescan ? null : modelSnapshots.get(entry.id);
  if (!snap) snap = await scanModel(entry);
  const modelDir = entry.kind === 'dir' ? entry.path : (snap.baseDir || path.dirname(entry.path));
  const projectConfig = loadProjectConfig(OPTS.root, modelDir);
  return { entry, snap, modelDir, projectConfig };
}

async function loadRobotForContext(ctx, root = OPTS.root) {
  const filenames = ctx.projectConfig?.kinematics?.file
    ? [ctx.projectConfig.kinematics.file, 'robot.kinematics.json', 'kinematics.json']
    : undefined;
  // A robot file that cannot be read must not look like a model without a robot.
  ctx.robotError = null;
  const options = {
    filenames,
    actuatorCatalog: ctx.projectConfig?.kinematics?.actuatorCatalog,
    onError: (message) => { ctx.robotError ??= `Unreadable robot file ${message}`; },
  };
  let robot = await readRobotKinematics(ctx.modelDir, root, options);
  if (!robot && ctx.snap?.baseDir && path.resolve(ctx.snap.baseDir) !== path.resolve(ctx.modelDir)) {
    robot = await readRobotKinematics(ctx.snap.baseDir, root, options);
  }
  if (robot) ctx.robotError = null;
  return robot;
}

// robot-tree `parts` may hold part names; exported meshes must name real files.
function meshFileLookup(snap) {
  const fileByName = new Map((snap?.parts || []).map((p) => [p.name, p.file]));
  return (part) => fileByName.get(part);
}

// Everything the gate verdicts depend on, so that a change to any of it makes them stale.
async function gateSources(ctx, robot) {
  let gitHead = 'unknown';
  if (ctx.snap.isGitRepo && ctx.snap.repoRoot) {
    try {
      const { stdout } = await readGit(ctx.snap.repoRoot, ['rev-parse', '--short', 'HEAD']);
      if (stdout.trim()) gitHead = stdout.trim();
    } catch {}
  }
  const sources = ctx.snap.parts.map((p) => ({ path: p.file, hash: p.hash, mtimeMs: p.mtimeMs }));
  const harness = await readHarnessSpec(ctx.modelDir, OPTS.root, { harnessFile: ctx.projectConfig?.harnesses?.file });
  const ecad = await readEcadSpec(ctx.modelDir, OPTS.root, { ecadFile: ctx.projectConfig?.ecad?.file })
    .catch((err) => ({ error: err?.message || 'unreadable ECAD file' }));
  const { configPath, ...config } = ctx.projectConfig || {};
  for (const [name, content] of Object.entries({
    robot: robot?.revision ?? ctx.robotError,
    harness: harness.revision,
    ecad,
    bom: ctx.snap.bom?.revision,
    stepMeta: ctx.snap.parts.map((p) => p.stepMeta || null),
    sheets: (await sheetVerdicts(ctx)).map(({ part, payload }) => [part.file, payload.status, payload.reason, payload.findings]),
    config,
  })) {
    sources.push({ path: `#${name}`, hash: crypto.createHash('sha1').update(JSON.stringify(content ?? null)).digest('hex') });
  }
  return { gitHead, sources, harness, ecad };
}

async function loadStlVerifyParts(snap, robot = null) {
  const partToLink = robot ? computeForwardKinematics(robot, {}).partToLink : {};
  const verifyParts = [];
  for (const part of snap?.parts || []) {
    if (part.format !== 'stl') continue;
    try {
      const buf = await fsp.readFile(part.absPath);
      const parsed = parseGeomStlTriangles(buf);
      if (!parsed.triangles || parsed.count === 0) continue;
      const bvh = buildTriangleBvh(parsed.triangles);
      const link = partToLink[part.name] || partToLink[part.id] || partToLink[part.file] || null;
      verifyParts.push({
        name: part.name,
        id: part.id,
        link,
        group: part.group,
        process: part.process,
        triangles: parsed.triangles,
        bvh,
        stepMeta: part.stepMeta || null,
      });
    } catch {}
  }
  return verifyParts;
}

const nameList = (names, max = 8) => names.slice(0, max).join(', ') + (names.length > max ? ` and ${names.length - max} more` : '');

// What the robot file or the requested poses get wrong. A pose for a joint that does not exist moves nothing.
function robotInputErrors(robot, poses = []) {
  if (!robot) return [];
  const known = new Set(robot.joints.flatMap((j) => [j.id, j.name]));
  const unknown = [...new Set(poses.flatMap((p) => Object.keys(p || {})))].filter((name) => !known.has(name));
  return [
    ...(robot.inputErrors || []),
    ...(unknown.length > 0 ? [`The poses name joint(s) that the robot does not have: ${nameList(unknown)}`] : []),
  ];
}

// Parts that the robot file lists and the model does not have: they would be left out of a sweep.
function missingLinkParts(robot, snap) {
  const known = new Set(snap.parts.flatMap((p) => [p.name, p.id, p.file]));
  return (robot?.links || []).flatMap((l) => (l.parts || []).filter((p) => !known.has(p)).map((p) => `${p} (link ${l.id})`));
}

function extractMechanicalBoresFromSnapshot(snap) {
  const boresByPart = {};
  for (const part of snap?.parts || []) {
    if (String(part?.process || '').toLowerCase() === 'pcb') continue; // the board's own holes always match
    const cyls = part?.stepMeta?.cylinders;
    if (!Array.isArray(cyls) || cyls.length === 0) continue;
    const internal = cyls
      .filter((c) => c && c.isInternal !== false && Array.isArray(c.center) && c.center.length >= 2)
      .map((c, idx) => ({
        id: `${part.name}_bore_${idx}`,
        xyzMm: [c.center[0], c.center[1], c.center[2] ?? 0],
        xMm: c.center[0],
        yMm: c.center[1],
        zMm: c.center[2] ?? 0,
        diameterMm: c.diameterMm ?? null,
        depthMm: c.depthMm ?? null,
        axis: c.axis ?? null,
      }));
    if (internal.length > 0) boresByPart[part.name] = internal;
  }
  return boresByPart;
}

function verifyEcadForContext(ctx, ecad, verifyParts) {
  const spec = ecad.format === 'kicad_pcb'
    ? kicadSpecToBoard(ecad.spec, ecad.fileName, ctx.projectConfig?.ecad)
    : ecad.spec;
  // Bores come from STEP geometry; a plain STL model has none that could be compared.
  const boresKnown = ctx.snap.parts.some((p) => p.process !== 'pcb' && Array.isArray(p.stepMeta?.cylinders));
  const keepoutCheck = verifyParts.length > 0 ? makeKeepoutCheck(verifyParts) : null;
  return verifyEcadMcad(spec, extractMechanicalBoresFromSnapshot(ctx.snap), keepoutCheck, { boresKnown });
}

// A cable ends in connectors and squeezes against the parts it is tied to: leave its last 10 mm out
// and fail only when it runs more than 0.5 mm into a part.
const CABLE_OPTIONS = { endFreeMm: 10, penetrationTolMm: 0.5 };
function evaluateHarnessClearance(harness, robot, pose, verifyParts) {
  const fkFn = robot ? (r, p) => computeForwardKinematics(r, p).links : null;
  const obstacles = poseParts(verifyParts, robot ? computeMeshTransforms(robot, pose) : null);
  return evaluateHarnesses(harness, robot, fkFn, pose, obstacles, CABLE_OPTIONS);
}

async function findStepSourceForModel(entry, snap, requestedIds = []) {
  if (entry.kind === 'step' && fs.existsSync(entry.path)) {
    return entry.path;
  }
  const manifest = snap?.baseDir ? await loadManifestMeta(snap.baseDir) : null;
  if (typeof manifest?.sourceStep === 'string' && STEP_EXTS.has(path.extname(manifest.sourceStep).toLowerCase())) {
    // manifest.json comes from the project: only serve a STEP file that is inside the workspace or model folder.
    try {
      const real = await fsp.realpath(path.resolve(snap.baseDir, manifest.sourceStep));
      for (const dir of [OPTS.root, snap.baseDir]) {
        const rel = path.relative(await fsp.realpath(dir), real);
        if (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) return real;
      }
    } catch {}
  }
  const searchDirs = [];
  if (snap?.baseDir) {
    searchDirs.push(snap.baseDir);
    const parent = path.dirname(snap.baseDir);
    if (parent && parent !== snap.baseDir) searchDirs.push(parent);
  }
  const nameHints = new Set();
  for (const id of requestedIds) {
    const p = snap?.partsById?.get(id);
    if (p?.name) nameHints.add(p.name.toLowerCase());
  }
  for (const dir of searchDirs) {
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { continue; }
    const stepFiles = entries
      .filter((e) => e.isFile() && STEP_EXTS.has(path.extname(e.name).toLowerCase()))
      .map((e) => e.name)
      .sort();
    if (stepFiles.length === 0) continue;
    if (nameHints.size > 0) {
      const hit = stepFiles.find((f) => nameHints.has(path.basename(f, path.extname(f)).toLowerCase()));
      if (hit) return path.join(dir, hit);
    }
    return path.join(dir, stepFiles[0]);
  }
  return null;
}

function decodeRouteId(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function handleQueueError(res, err) {
  if (err?.code === 'NOT_FOUND') {
    sendJson(res, 404, { error: err.message });
    return;
  }
  sendJson(res, 400, { error: err?.message || 'Bad request' });
}

const server = http.createServer(async (req, res) => {
  try {
    if (rejectForeignHost(req, res)) return;
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    if (req.method !== 'GET' && req.method !== 'HEAD' && pathname.startsWith('/api/') && (rejectUntrustedMutation(req, res) || rejectOtherProject(req, res, pathname))) return;

    // 1. Health endpoint for detached daemon manager & monitoring
    if (pathname === '/api/health' && req.method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        name: 'cad-ide',
        version: '1.0.0',
        pid: process.pid,
        host: OPTS.host,
        port: server.address()?.port ?? OPTS.port,
        root: OPTS.root,
        uptimeSec: Math.round(process.uptime()),
        clients: sseClients.size,
        watchers: modelWatchers.size,
      });
      return;
    }

    // 1a. Serve pure-JS kinematics math module safely (read-only static JS)
    if (pathname === '/lib/robot-kinematics.mjs' && (req.method === 'GET' || req.method === 'HEAD')) {
      const libFile = path.resolve(__dirname, 'lib', 'robot-kinematics.mjs');
      await serveStaticFile(res, libFile, 'no-cache');
      return;
    }

    // 1b. Vendor Three.js files (served locally for offline speed)
    if (pathname.startsWith('/vendor/three/')) {
      const rel = pathname.slice('/vendor/three/'.length);
      const abs = path.resolve(THREE_DIR, rel);
      if (abs !== THREE_DIR && !abs.startsWith(THREE_DIR + path.sep)) {
        res.writeHead(403); res.end('Forbidden'); return;
      }
      await serveStaticFile(res, abs, 'public, max-age=86400');
      return;
    }

    // 1c. API: joint cards, checks, trials, reviews, flat patterns and build123d parts
    if (await handleDesignRequest(req, res, url)) return;

    // 2. API: list discovered models
    if (pathname === '/api/models' && req.method === 'GET') {
      const models = await discoverModels(OPTS.root);
      sendJson(res, 200, {
        root: OPTS.root,
        project: PROJECT_ID,
        defaultModelId: models[0]?.id || null,
        models,
      });
      return;
    }

    // 3. API: open custom local directory or CAD file path (model-agnostic)
    if (pathname === '/api/models/open' && req.method === 'POST') {
      const body = await readBodyJson(req);
      const rawPath = (body.path || '').trim();
      if (!rawPath) { sendJson(res, 400, { error: 'Path is required' }); return; }
      const absPath = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(OPTS.root, rawPath);
      if (!fs.existsSync(absPath)) {
        sendJson(res, 404, { error: `Path not found: ${absPath}` });
        return;
      }
      const st = await fsp.stat(absPath);
      const ext = path.extname(absPath).toLowerCase();
      let kind = 'dir';
      if (st.isFile()) {
        if (STEP_EXTS.has(ext)) kind = 'step';
        else if (MESH_EXTS.has(ext)) kind = 'file';
        else {
          sendJson(res, 400, { error: `Unsupported file type: ${ext}. Supported: STL, OBJ, GLB, GLTF, PLY, 3MF, STEP.` });
          return;
        }
      }
      const id = makeModelId(absPath);
      const rel = path.relative(OPTS.root, absPath);
      const label = (rel && !rel.startsWith('..') && !path.isAbsolute(rel))
        ? rel.split(path.sep).join('/')
        : absPath;
      const entry = {
        id,
        label,
        path: absPath,
        kind,
        partCount: 1,
        latestMtime: st.mtimeMs,
        hasAssemblyMeta: false,
        priority: 150,
      };
      customModels.set(id, entry);
      const snap = await scanModel(entry);
      ensureModelWatcher(entry, snap.baseDir);
      sendJson(res, 200, { model: entry, partCount: snap.parts.length });
      return;
    }

    // Sketch hand-off: save a Part Studio sketch (JSON + SVG + PNG) under
    // <root>/.cad-ide/sketches/ so a coding agent can read it.
    if (pathname === '/api/sketches' && req.method === 'POST') {
      let body;
      try { body = await readBodyJson(req, 24 * 1024 * 1024); }
      catch (err) { sendJson(res, 413, { error: err.message }); return; }
      if (!body || typeof body.json !== 'object' || body.json === null) { sendJson(res, 400, { error: 'json sketch payload required' }); return; }
      const result = await saveSketchFiles(body);
      broadcastAll('sketches_changed', { sketch: result, timestamp: Date.now() });
      sendJson(res, 200, result);
      return;
    }

    if (pathname === '/api/sketches' && req.method === 'GET') {
      const sketches = await listSketches(OPTS.root);
      sendJson(res, 200, { sketches });
      return;
    }

    const sketchIdMatch = pathname.match(/^\/api\/sketches\/([^/]+)$/);
    if (sketchIdMatch && req.method === 'GET') {
      const id = decodeRouteId(sketchIdMatch[1]);
      if (!id) { sendJson(res, 400, { error: 'Invalid sketch id' }); return; }
      try {
        const sketch = await readSketch(OPTS.root, id);
        sendJson(res, 200, sketch);
      } catch (err) {
        handleQueueError(res, err);
      }
      return;
    }

    // 3b. API: project config
    if (pathname === '/api/config' && req.method === 'GET') {
      const modelId = url.searchParams.get('model') || url.searchParams.get('id') || '';
      let modelDir = null;
      if (modelId) {
        const entry = await resolveModelById(modelId);
        if (!entry) { sendJson(res, 404, { error: 'Model not found' }); return; }
        modelDir = entry.kind === 'dir' ? entry.path : path.dirname(entry.path);
      } else {
        const entry = await resolveModelById('');
        if (entry) modelDir = entry.kind === 'dir' ? entry.path : path.dirname(entry.path);
      }
      const config = loadProjectConfig(OPTS.root, modelDir);
      // Build variables can hold tokens, and nothing outside the build runner needs their values.
      const env = Object.fromEntries(Object.keys(config.build?.env || {}).map((k) => [k, '(hidden)']));
      sendJson(res, 200, { ...config, build: { ...config.build, env } });
      return;
    }

    // 3c. API: agent request queue CRUD
    if (pathname === '/api/requests' && req.method === 'GET') {
      const filter = {};
      const status = url.searchParams.get('status');
      const kind = url.searchParams.get('kind');
      if (status) filter.status = status;
      if (kind) filter.kind = kind;
      const requests = await listRequests(OPTS.root, filter);
      sendJson(res, 200, { requests });
      return;
    }

    if (pathname === '/api/requests' && req.method === 'POST') {
      let body;
      try { body = await readBodyJson(req); }
      catch { sendJson(res, 400, { error: 'Invalid JSON body' }); return; }
      try {
        const request = await createRequest(OPTS.root, body);
        broadcastAll('requests_changed', { action: 'created', request, timestamp: Date.now() });
        sendJson(res, 201, { request });
      } catch (err) {
        handleQueueError(res, err);
      }
      return;
    }

    const requestIdMatch = pathname.match(/^\/api\/requests\/([^/]+)$/);
    if (requestIdMatch && req.method === 'PATCH') {
      const id = decodeRouteId(requestIdMatch[1]);
      if (!id) { sendJson(res, 400, { error: 'Invalid request id' }); return; }
      let body;
      try { body = await readBodyJson(req); }
      catch { sendJson(res, 400, { error: 'Invalid JSON body' }); return; }
      try {
        const request = await updateRequestStatus(OPTS.root, id, body?.status, body || {});
        broadcastAll('requests_changed', { action: 'updated', request, timestamp: Date.now() });
        sendJson(res, 200, { request });
      } catch (err) {
        handleQueueError(res, err);
      }
      return;
    }

    if (requestIdMatch && req.method === 'DELETE') {
      const id = decodeRouteId(requestIdMatch[1]);
      if (!id) { sendJson(res, 400, { error: 'Invalid request id' }); return; }
      try {
        const result = await deleteRequest(OPTS.root, id);
        broadcastAll('requests_changed', { action: 'deleted', id, timestamp: Date.now() });
        sendJson(res, 200, result);
      } catch (err) {
        handleQueueError(res, err);
      }
      return;
    }

    // 3d. API: viewport captures
    if (pathname === '/api/captures' && req.method === 'GET') {
      const captures = await listCaptures(OPTS.root);
      sendJson(res, 200, { captures });
      return;
    }

    if (pathname === '/api/capture' && req.method === 'POST') {
      let body;
      try { body = await readBodyJson(req, 64 * 1024 * 1024); }
      catch (err) { sendJson(res, 413, { error: err.message }); return; }

      if (body?.requestBrowser === true) {
        if (sseClients.size === 0) {
          sendJson(res, 409, { error: 'No connected browser tabs available for capture' });
          return;
        }
        const requestId = crypto.randomUUID();
        broadcastAll('capture_requested', {
          requestId,
          model: body.model || null,
          view: body.view || null,
          name: body.name || null,
          timestamp: Date.now(),
        });
        try {
          const captured = await new Promise((resolve, reject) => {
            const waiter = {
              requestId,
              resolve,
              reject,
              timer: setTimeout(() => {
                pendingCaptureWaiters.delete(waiter);
                reject(Object.assign(new Error('Timed out waiting for browser viewport capture'), { status: 504 }));
              }, 5000),
            };
            waiter.timer.unref?.();
            pendingCaptureWaiters.add(waiter);
          });
          sendJson(res, 201, { capture: captured, requestId });
        } catch (err) {
          sendJson(res, err.status || 504, { error: err.message });
        }
        return;
      }

      try {
        const pngBase64 = typeof body?.pngBase64 === 'string'
          ? body.pngBase64
          : (typeof body?.png === 'string' ? body.png : '');
        const capture = await saveCapture(OPTS.root, { ...body, pngBase64 });
        broadcastAll('captures_changed', { capture, timestamp: Date.now() });
        for (const waiter of Array.from(pendingCaptureWaiters)) {
          if (!body?.requestId || waiter.requestId === body.requestId) {
            clearTimeout(waiter.timer);
            pendingCaptureWaiters.delete(waiter);
            waiter.resolve(capture);
          }
        }
        sendJson(res, 201, { capture });
      } catch (err) {
        handleQueueError(res, err);
      }
      return;
    }

    // 4. API: get full model snapshot (parts, groups, git status, metadata)
    if (pathname === '/api/model' && req.method === 'GET') {
      const modelId = url.searchParams.get('id') || '';
      const entry = await resolveModelById(modelId);
      if (!entry) { sendJson(res, 404, { error: 'No CAD models found in workspace', project: PROJECT_ID }); return; }
      const snap = await scanModel(entry);
      ensureModelWatcher(entry, snap.baseDir);
      sendJson(res, 200, {
        project: PROJECT_ID,
        modelId: snap.modelId,
        label: snap.label,
        path: snap.path,
        kind: snap.kind,
        upAxis: snap.upAxis,
        isGitRepo: snap.isGitRepo,
        revision: snap.revision,
        scannedAt: snap.scannedAt,
        groups: snap.groups,
        parts: snap.parts.map(stripAbs),
        bom: snap.bom,
        kinematics: snap.kinematics,
      });
      return;
    }

    // 4b. API: verification report (interferences, contacts, clearances, joints, wrist fit)
    if (pathname === '/api/verify' && req.method === 'GET') {
      const modelId = url.searchParams.get('model') || url.searchParams.get('id') || '';
      const entry = await resolveModelById(modelId);
      if (!entry) { sendJson(res, 404, { error: 'Model not found' }); return; }
      const report = await readVerificationReport(entry, OPTS.root);
      sendJson(res, 200, report);
      return;
    }

    // 4c. API: kinematics constants & envelope lookup (null for non-R8 models)
    if (pathname === '/api/kinematics' && req.method === 'GET') {
      const modelId = url.searchParams.get('model') || url.searchParams.get('id') || '';
      const entry = await resolveModelById(modelId);
      if (!entry) { sendJson(res, 404, { error: 'Model not found' }); return; }
      let snap = modelSnapshots.get(entry.id);
      if (!snap) snap = await scanModel(entry);
      const kinematics = await readKinematics(entry, OPTS.root, {
        groupNames: snap.groups.map(g => g.name),
      });
      snap.kinematics = kinematics;
      sendJson(res, 200, kinematics);
      return;
    }

    // 4c2. API: robot-tree kinematics (falls back to legacy readKinematics)
    if (pathname === '/api/robot-kinematics' && req.method === 'GET') {
      const modelId = url.searchParams.get('model') || url.searchParams.get('id') || '';
      const ctx = await getModelContext(modelId);
      if (!ctx) { sendJson(res, 404, { error: 'Model not found' }); return; }
      const robot = await loadRobotForContext(ctx);
      if (robot) {
        sendJson(res, 200, robot);
        return;
      }
      const legacy = await readKinematics(ctx.entry, OPTS.root, {
        groupNames: ctx.snap.groups.map(g => g.name),
      });
      ctx.snap.kinematics = legacy;
      sendJson(res, 200, legacy);
      return;
    }

    if (pathname === '/api/robot-kinematics/evaluate' && req.method === 'POST') {
      let body;
      try { body = await readBodyJson(req); }
      catch { sendJson(res, 400, { error: 'Invalid JSON body' }); return; }
      const modelId = body?.model || body?.modelId || '';
      const ctx = await getModelContext(modelId);
      if (!ctx) { sendJson(res, 404, { error: 'Model not found' }); return; }
      const robot = await loadRobotForContext(ctx);
      if (!robot) { sendJson(res, 404, { error: 'No robot kinematics found for model' }); return; }
      try {
        const pose = body?.pose && typeof body.pose === 'object' ? body.pose : {};
        const payloads = body?.payloads && typeof body.payloads === 'object' ? body.payloads : undefined;
        const fk = serializeFk(computeForwardKinematics(robot, pose));
        const stability = computeCenterOfMassAndStability(robot, pose, payloads);
        const torques = computeGravityTorques(robot, pose, { payloads });
        sendJson(res, 200, { fk, stability, torques });
      } catch (err) {
        sendJson(res, 400, { error: err?.message || 'Failed to evaluate robot kinematics' });
      }
      return;
    }

    if (pathname === '/api/robot-kinematics/ik' && req.method === 'POST') {
      let body;
      try { body = await readBodyJson(req); }
      catch { sendJson(res, 400, { error: 'Invalid JSON body' }); return; }
      const modelId = body?.model || body?.modelId || '';
      const ctx = await getModelContext(modelId);
      if (!ctx) { sendJson(res, 404, { error: 'Model not found' }); return; }
      const robot = await loadRobotForContext(ctx);
      if (!robot) { sendJson(res, 404, { error: 'No robot kinematics found for model' }); return; }
      if (!body?.targetLink || !Array.isArray(body?.targetPosMm) || body.targetPosMm.length < 3) {
        sendJson(res, 400, { error: 'targetLink and targetPosMm [x,y,z] are required' });
        return;
      }
      try {
        const pose = body?.pose && typeof body.pose === 'object' ? body.pose : {};
        const result = solveIK(robot, pose, {
          targetLink: body.targetLink,
          targetPosMm: body.targetPosMm,
          targetRpyRad: Array.isArray(body.targetRpyRad) ? body.targetRpyRad : null,
        });
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, 400, { error: err?.message || 'IK solve failed' });
      }
      return;
    }

    // 4c3. API: simulator & studio robot.json exports / imports
    if (pathname === '/api/export/urdf' && req.method === 'GET') {
      const modelId = url.searchParams.get('model') || url.searchParams.get('id') || '';
      const ctx = await getModelContext(modelId);
      if (!ctx) { sendJson(res, 404, { error: 'Model not found' }); return; }
      const robot = await loadRobotForContext(ctx);
      if (!robot) { sendJson(res, 404, { error: 'No robot kinematics found for model' }); return; }
      const xml = exportUrdf(robot, { meshFile: meshFileLookup(ctx.snap) });
      const safeName = String(robot.name || 'robot').replace(/[^a-zA-Z0-9._-]/g, '_');
      res.writeHead(200, {
        'Content-Type': 'application/xml; charset=utf-8',
        'Content-Disposition': `attachment; filename="${safeName}.urdf"`,
        'Cache-Control': 'no-store',
      });
      res.end(xml);
      return;
    }

    if (pathname === '/api/export/mjcf' && req.method === 'GET') {
      const modelId = url.searchParams.get('model') || url.searchParams.get('id') || '';
      const ctx = await getModelContext(modelId);
      if (!ctx) { sendJson(res, 404, { error: 'Model not found' }); return; }
      const robot = await loadRobotForContext(ctx);
      if (!robot) { sendJson(res, 404, { error: 'No robot kinematics found for model' }); return; }
      const xml = exportMjcf(robot, { meshFile: meshFileLookup(ctx.snap) });
      const safeName = String(robot.name || 'robot').replace(/[^a-zA-Z0-9._-]/g, '_');
      res.writeHead(200, {
        'Content-Type': 'application/xml; charset=utf-8',
        'Content-Disposition': `attachment; filename="${safeName}.xml"`,
        'Cache-Control': 'no-store',
      });
      res.end(xml);
      return;
    }

    if (pathname === '/api/export/studio-robot' && req.method === 'GET') {
      const modelId = url.searchParams.get('model') || url.searchParams.get('id') || '';
      const ctx = await getModelContext(modelId);
      if (!ctx) { sendJson(res, 404, { error: 'Model not found' }); return; }
      const robot = await loadRobotForContext(ctx);
      if (!robot) { sendJson(res, 404, { error: 'No robot kinematics found for model' }); return; }
      try {
        const exported = exportStudioRobot(robot);
        sendJson(res, 200, exported);
      } catch (err) {
        sendJson(res, 400, { error: err?.message || 'studio robot.json export failed', errors: err?.errors || [] });
      }
      return;
    }

    if (pathname === '/api/import/studio-robot' && req.method === 'POST') {
      let body;
      try { body = await readBodyJson(req); }
      catch { sendJson(res, 400, { error: 'Invalid JSON body' }); return; }
      if (!body || typeof body.data !== 'object' || body.data === null) {
        sendJson(res, 400, { error: 'data object is required' });
        return;
      }
      const modelId = body?.model || body?.modelId || '';
      let baseRobot = null;
      if (modelId) {
        const ctx = await getModelContext(modelId);
        if (ctx) baseRobot = await loadRobotForContext(ctx);
      } else {
        const ctx = await getModelContext('');
        if (ctx) baseRobot = await loadRobotForContext(ctx);
      }
      const validation = validateStudioRobot(body.data, baseRobot?.actuatorCatalog);
      if (!validation.valid) {
        sendJson(res, 400, { ok: false, error: validation.errors.join('; '), validation });
        return;
      }
      try {
        const robot = importStudioRobot(body.data, baseRobot);
        sendJson(res, 200, { ok: true, robot, validation });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err?.message || 'studio robot.json import failed', validation });
      }
      return;
    }

    // 4c4. API: live geometry verification (static BVH + optional kinematic sweep)
    if (pathname === '/api/verify/run' && req.method === 'POST') {
      let body;
      try { body = await readBodyJson(req); }
      catch { sendJson(res, 400, { error: 'Invalid JSON body' }); return; }
      const modelId = body?.model || body?.modelId || '';
      const ctx = await getModelContext(modelId);
      if (!ctx) { sendJson(res, 404, { error: 'Model not found' }); return; }
      const robot = await loadRobotForContext(ctx);
      const verifyParts = await loadStlVerifyParts(ctx.snap, robot);
      const opts = {
        ...(Number.isFinite(body?.clearanceWarnMm) ? { clearanceWarnMm: body.clearanceWarnMm } : {}),
        ...(Array.isArray(body?.ignorePairs) ? { ignorePairs: body.ignorePairs } : {}),
      };
      const staticRes = verifyStaticCollisions(verifyParts, opts);
      let findings = [...staticRes.findings];
      let checkedPairs = staticRes.checkedPairs;
      let minClearanceMm = staticRes.minClearanceMm;
      let poseCount = 0;
      let totalPairs = (ctx.snap.parts.length * (ctx.snap.parts.length - 1)) / 2;
      const loadedIds = new Set(verifyParts.map((p) => p.id));
      const unloaded = ctx.snap.parts.filter((p) => !loadedIds.has(p.id)).map((p) => p.file);
      const notChecked = unloaded.length > 0 ? [`no readable STL mesh of ${nameList(unloaded)}`] : [];
      const wantsPoses = Array.isArray(body?.poses) && body.poses.length > 0;
      if (wantsPoses) {
        totalPairs *= 1 + body.poses.length;
        if (!robot) notChecked.push(`the poses: ${ctx.robotError || 'the model has no robot kinematics'}`);
        const missing = missingLinkParts(robot, ctx.snap);
        if (missing.length > 0) notChecked.push(`parts of the robot file that are not in the model: ${nameList(missing)}`);
      }
      const inputErrors = robotInputErrors(robot, wantsPoses ? body.poses : []);

      if (wantsPoses && robot) {
        const sweepRes = verifyKinematicSweep(verifyParts, robot, computeMeshTransforms, body.poses, opts);
        findings = findings.concat(sweepRes.findings);
        checkedPairs += sweepRes.checkedPairs;
        poseCount = sweepRes.poseCount;
        if (sweepRes.minClearanceMm < minClearanceMm) minClearanceMm = sweepRes.minClearanceMm;
      }

      const summary = {
        fail: findings.filter((f) => f.severity === 'fail').length,
        warn: findings.filter((f) => f.severity === 'warn').length,
        checkedPairs,
        totalPairs,
        ignoredPairs: staticRes.ignoredPairs * (1 + poseCount),
        poseCount,
        partCount: verifyParts.length,
        totalParts: ctx.snap.parts.length,
        complete: notChecked.length === 0 && inputErrors.length === 0,
        minClearanceMm: Number.isFinite(minClearanceMm) ? minClearanceMm : null,
      };
      sendJson(res, 200, {
        modelId: ctx.snap.modelId,
        mode: body?.mode || (poseCount > 0 ? 'sweep' : 'static'),
        findings,
        summary,
        notChecked,
        inputErrors,
      });
      return;
    }

    // 4c5. API: multi-process robotics DFM + ISO bore checks
    if (pathname === '/api/dfm' && req.method === 'GET') {
      const modelId = url.searchParams.get('model') || url.searchParams.get('id') || '';
      const processParam = url.searchParams.get('process') || '';
      const ctx = await getModelContext(modelId);
      if (!ctx) { sendJson(res, 404, { error: 'Model not found' }); return; }
      const defaultProc = ctx.projectConfig?.dfm?.defaultProcess || 'fdm';
      const reports = [];
      let totalFail = 0;
      let totalWarn = 0;
      let passedCount = 0;
      const boreMatches = [];

      for (const part of ctx.snap.parts) {
        let tris = null;
        let bvh = null;
        if (part.format === 'stl') {
          try {
            const buf = await fsp.readFile(part.absPath);
            const parsed = parseGeomStlTriangles(buf);
            if (parsed.count > 0) {
              tris = parsed.triangles;
              bvh = buildTriangleBvh(tris);
            }
          } catch {}
        }
        const proc = normalizeDfmProcess(processParam || part.process || defaultProc);
        if (!proc) {
          passedCount++;
          reports.push({
            part: part.name,
            process: part.process || 'cots',
            passed: true,
            findings: [],
            summary: { ok: 1, warn: 0, fail: 0 },
          });
          continue;
        }
        const cylinders = Array.isArray(part.stepMeta?.cylinders) ? part.stepMeta.cylinders : [];
        const report = runRoboticsDfm(
          { name: part.name, process: proc, cylinders },
          bvh,
          tris,
          {
            process: proc,
            cylinders,
            printerBedMm: ctx.projectConfig?.dfm?.printerBedMm,
            cncToolRadiusMm: ctx.projectConfig?.dfm?.cncToolRadiusMm,
          },
        );
        if (!tris) {
          report.passed = false;
          report.summary.warn++;
          report.findings.push({
            id: `dfm:mesh:unchecked:${part.name}`,
            severity: 'warn',
            kind: 'dfm_unchecked',
            parts: [part.name],
            message: `${part.file}: no readable STL mesh, so walls, overhangs and size were not checked`,
          });
        }
        if (report.passed) passedCount++;
        totalFail += report.summary.fail;
        totalWarn += report.summary.warn;
        if (cylinders.length > 0) {
          const iso = checkIsoBores(cylinders);
          for (const m of iso.matches) boreMatches.push({ part: part.name, ...m });
        }
        reports.push(report);
      }

      sendJson(res, 200, {
        modelId: ctx.snap.modelId,
        process: processParam ? normalizeDfmProcess(processParam) : null,
        parts: reports,
        boreMatches,
        summary: {
          partCount: reports.length,
          passedCount,
          failCount: totalFail,
          warnCount: totalWarn,
          boreMatchCount: boreMatches.length,
        },
      });
      return;
    }

    // 4c6. API: 3D wire harnesses & wire schedule
    if (pathname === '/api/harness' && req.method === 'GET') {
      const modelId = url.searchParams.get('model') || url.searchParams.get('id') || '';
      const ctx = await getModelContext(modelId);
      if (!ctx) { sendJson(res, 404, { error: 'Model not found' }); return; }
      const spec = await readHarnessSpec(ctx.modelDir, OPTS.root, {
        harnessFile: ctx.projectConfig?.harnesses?.file,
      });
      if (!spec.available) {
        sendJson(res, 200, { ...spec, evaluation: null, schedule: null });
        return;
      }
      const robot = await loadRobotForContext(ctx);
      const fkFn = robot ? (r, p) => computeForwardKinematics(r, p).links : null;
      const evaluation = evaluateHarnessClearance(spec, robot, {}, await loadStlVerifyParts(ctx.snap, robot));
      const schedule = generateWireSchedule(spec, robot, fkFn, [{}]);
      sendJson(res, 200, { ...spec, evaluation, schedule });
      return;
    }

    if (pathname === '/api/harness/evaluate' && req.method === 'POST') {
      let body;
      try { body = await readBodyJson(req); }
      catch { sendJson(res, 400, { error: 'Invalid JSON body' }); return; }
      const modelId = body?.model || body?.modelId || '';
      const ctx = await getModelContext(modelId);
      if (!ctx) { sendJson(res, 404, { error: 'Model not found' }); return; }
      const spec = await readHarnessSpec(ctx.modelDir, OPTS.root, {
        harnessFile: ctx.projectConfig?.harnesses?.file,
      });
      if (!spec.available) {
        sendJson(res, 200, { ...spec, evaluation: null, schedule: null });
        return;
      }
      const robot = await loadRobotForContext(ctx);
      const fkFn = robot ? (r, p) => computeForwardKinematics(r, p).links : null;
      const pose = body?.pose && typeof body.pose === 'object' ? body.pose : {};
      const poses = Array.isArray(body?.poses) && body.poses.length > 0 ? body.poses : [pose];
      const evaluation = evaluateHarnessClearance(spec, robot, pose, await loadStlVerifyParts(ctx.snap, robot));
      const schedule = generateWireSchedule(spec, robot, fkFn, poses);
      sendJson(res, 200, { ...spec, evaluation, schedule });
      return;
    }

    // 4c7. API: ECAD-MCAD verification
    if (pathname === '/api/ecad' && req.method === 'GET') {
      const modelId = url.searchParams.get('model') || url.searchParams.get('id') || '';
      const ctx = await getModelContext(modelId);
      if (!ctx) { sendJson(res, 404, { error: 'Model not found' }); return; }
      const ecad = await readEcadSpec(ctx.modelDir, OPTS.root, {
        ecadFile: ctx.projectConfig?.ecad?.file,
      });
      if (!ecad) {
        sendJson(res, 200, { available: false, path: null, format: null, spec: null, verification: null });
        return;
      }
      const verification = verifyEcadForContext(ctx, ecad, await loadStlVerifyParts(ctx.snap));
      sendJson(res, 200, {
        available: true,
        path: ecad.path,
        fileName: ecad.fileName,
        format: ecad.format,
        spec: ecad.spec,
        verification,
      });
      return;
    }

    // 4c8. API: verification gates (G1-G7)
    if (pathname === '/api/gates' && req.method === 'GET') {
      const modelId = url.searchParams.get('model') || url.searchParams.get('id') || '';
      // Rescan: without an open viewer nothing keeps the cached snapshot up to date.
      const ctx = await getModelContext(modelId, { rescan: true });
      const state = ctx ? await loadGateState(OPTS.root, ctx.snap.modelId) : null;
      const newestSourceMtimeMs = ctx?.snap?.parts?.reduce((m, p) => Math.max(m, p.mtimeMs || 0), 0) || 0;
      const fingerprint = state ? computeSourceFingerprint(await gateSources(ctx, await loadRobotForContext(ctx))) : null;
      const fresh = Boolean(
        state &&
        Array.isArray(state.gates) &&
        state.gates.every((g) => g && (!g.lastRunAt || g.fingerprint === fingerprint)),
      );
      sendJson(res, 200, {
        available: Boolean(state),
        modelId: ctx?.snap?.modelId || null,
        fresh,
        newestSourceMtimeMs: newestSourceMtimeMs || null,
        state,
      });
      return;
    }

    if (pathname === '/api/gates/report' && req.method === 'GET') {
      const modelId = url.searchParams.get('model') || url.searchParams.get('id') || '';
      const ctx = await getModelContext(modelId);
      const state = ctx ? await loadGateState(OPTS.root, ctx.snap.modelId) : null;
      if (!state) { sendJson(res, 404, { error: 'No gate report available yet — run gates first' }); return; }
      const md = renderGatesReportMarkdown(state, { model: ctx?.snap?.modelId || modelId || 'unknown' });
      res.writeHead(200, {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Disposition': 'attachment; filename="REPORT.md"',
      });
      res.end(md);
      return;
    }

    if (pathname === '/api/gates/run' && req.method === 'POST') {
      let body;
      try { body = await readBodyJson(req); }
      catch { sendJson(res, 400, { error: 'Invalid JSON body' }); return; }
      const modelId = body?.model || body?.modelId || url.searchParams.get('model') || url.searchParams.get('id') || '';
      const ctx = await getModelContext(modelId, { rescan: true });
      if (!ctx) { sendJson(res, 404, { error: 'Model not found' }); return; }
      const prior = await loadGateState(OPTS.root, ctx.snap.modelId);
      const robot = await loadRobotForContext(ctx);
      const { gitHead, sources, harness, ecad } = await gateSources(ctx, robot);
      const newestSourceMtimeMs = sources.reduce((m, s) => Math.max(m, s.mtimeMs || 0), 0);

      const requestedGates = Array.isArray(body?.gates) && body.gates.length > 0
        ? new Set(body.gates.map((g) => String(g).toUpperCase()))
        : null;
      const shouldRun = (gid) => !requestedGates || requestedGates.has(gid);

      const poses = Array.isArray(body?.poses) ? body.poses.filter((p) => p && typeof p === 'object') : [];
      const verifyParts = ['G1', 'G2', 'G3', 'G4', 'G6'].some(shouldRun)
        ? await loadStlVerifyParts(ctx.snap, robot)
        : [];
      const loadedIds = new Set(verifyParts.map((p) => p.id));
      const unloaded = ctx.snap.parts.filter((p) => !loadedIds.has(p.id));
      const unloadedReason = unloaded.length > 0 ? [`no readable STL mesh of ${nameList(unloaded.map((p) => p.file))}`] : [];
      const partCount = ctx.snap.parts.length;
      const gateInputs = {
        modelId: ctx.snap.modelId,
        gitHead,
        sources,
        newestSourceMtimeMs,
        rootDir: OPTS.root,
      };

      // G1: Geometry & manifold / watertightness
      if (shouldRun('G1')) {
        const parts = verifyParts.map((p) => {
          const { openEdges, degenerateTriangles, volumeMm3 } = analyzeMeshClosure(p.triangles);
          return {
            name: p.name,
            openEdges,
            degenerateTriangles,
            ...(p.stepMeta?.watertight === false ? { watertight: false } : {}),
            ...(openEdges === 0 ? { volumeMm3 } : {}), // an open surface has no volume
          };
        });
        for (const p of unloaded) {
          if (p.format === 'stl') parts.push({ name: p.name, validMesh: false });
          else if (p.stepMeta?.watertight === false) parts.push({ name: p.name, watertight: false });
        }
        gateInputs.g1 = {
          parts,
          coverage: `${verifyParts.length} of ${partCount} parts checked`,
          incomplete: unloadedReason,
          ...(verifyParts.length === 0 ? { notRun: 'the model has no STL mesh to check', inputRemoved: true } : {}),
        };
      }

      // G2: Static interference & clearances
      if (shouldRun('G2')) {
        const sRes = verifyStaticCollisions(verifyParts);
        gateInputs.g2 = {
          overlaps: sRes.findings.filter((f) => f.severity === 'fail'),
          warnings: sRes.findings.filter((f) => f.severity === 'warn').map((f) => f.message),
          coverage: `${sRes.checkedPairs} of ${(partCount * (partCount - 1)) / 2} part pairs compared`,
          incomplete: unloadedReason,
          ...(Number.isFinite(sRes.minClearanceMm) ? { minClearanceMm: sRes.minClearanceMm } : {}),
          ...(sRes.checkedPairs === 0 ? { notRun: 'there are not two STL meshes to compare', inputRemoved: unloaded.length === 0 } : {}),
        };
      }

      // G3: Kinematic sweep & harness/cable checks
      if (shouldRun('G3')) {
        const sweepCollisions = [];
        const cableClashes = [];
        const bendRadiusViolations = [];
        const fillViolations = [];
        const stretchViolations = [];
        const harnessErrors = [...(harness.errors || []), ...(ctx.robotError ? [ctx.robotError] : [])];
        const warnings = [...(robot?.inputWarnings || [])];
        const incomplete = [...unloadedReason];
        const coverage = [];
        let notRun = null;
        if (robot) {
          if (!verifyParts.some((p) => p.link)) notRun = 'no STL part belongs to a robot link';
          else if (poses.length === 0) notRun = 'the request has no poses to sweep';
          else {
            const sw = verifyKinematicSweep(verifyParts, robot, computeMeshTransforms, poses);
            for (const f of sw.findings) {
              if (f.severity === 'fail') sweepCollisions.push(f.message);
            }
            coverage.push(`${sw.checkedPairs} of ${(poses.length * partCount * (partCount - 1)) / 2} part pairs in ${poses.length} pose(s)`);
            const missing = missingLinkParts(robot, ctx.snap);
            if (missing.length > 0) incomplete.push(`parts of the robot file that are not in the model: ${nameList(missing)}`);
            const still = verifyParts.filter((p) => !p.link).map((p) => p.name);
            if (still.length > 0) warnings.push(`${still.length} part(s) belong to no robot link and stood still in the sweep: ${nameList(still)}`);
          }
        } else if (!harness.available) {
          notRun = 'the model has no robot kinematics and no harness file';
        }
        if (harness.available) {
          const allPoses = [{}, ...poses];
          const unmeasured = new Set();
          let cables = 0;
          for (const pose of allPoses) {
            const { findings, runs } = evaluateHarnessClearance(harness, robot, pose, verifyParts);
            cables = runs.length;
            for (const r of runs) if (!r.clearanceChecked) unmeasured.add(r.name);
            for (const f of findings) {
              const list = f.kind === 'harness_bend' ? bendRadiusViolations
                : f.kind === 'harness_fill' ? fillViolations
                  : f.kind === 'harness_stretch' ? stretchViolations
                    : f.severity !== 'fail' ? warnings
                      : f.kind === 'harness_clearance' ? cableClashes : harnessErrors;
              if (!list.includes(f.message)) list.push(f.message);
            }
          }
          coverage.push(`clearance of ${cables - unmeasured.size} of ${cables} cables in ${allPoses.length} pose(s)`);
          if (unmeasured.size > 0) {
            incomplete.push(`clearance of cable(s) ${nameList([...unmeasured])}: ${verifyParts.length === 0 ? 'no STL mesh' : 'too short to measure between its connectors'}`);
          }
        }
        gateInputs.g3 = {
          inputErrors: robotInputErrors(robot, poses),
          coverage: coverage.join(', '),
          incomplete,
          sweepCollisions, cableClashes, bendRadiusViolations, fillViolations, stretchViolations, harnessErrors, warnings,
          ...(notRun ? { notRun, inputRemoved: !robot && !harness.available } : {}),
        };
      }

      // G4: ECAD-MCAD & ISO fastener/bearing fit
      if (shouldRun('G4')) {
        const ecadRes = ecad && !ecad.error ? verifyEcadForContext(ctx, ecad, verifyParts) : null;
        const holeCount = ecadRes?.holeChecks?.length || 0;
        const fitFailures = ecad?.error ? [`ECAD file: ${ecad.error}`] : [];
        let boreCount = 0;
        let allBores = 0;
        let partsWithBoreData = 0;
        for (const p of ctx.snap.parts) {
          const cyls = p.stepMeta?.cylinders;
          if (Array.isArray(cyls)) partsWithBoreData++;
          if (!Array.isArray(cyls) || cyls.length === 0) continue;
          const iso = checkIsoBores(cyls);
          boreCount += iso.matches.length;
          allBores += cyls.filter((c) => c?.isInternal !== false).length;
          for (const f of iso.findings) {
            if (f.severity === 'fail') fitFailures.push(f.message);
          }
        }
        gateInputs.g4 = {
          ...(ecadRes ? { ecad: ecadRes } : {}),
          fitFailures,
          coverage: [
            ...(ecadRes ? [
              `${ecadRes.coverage.holesChecked} of ${ecadRes.coverage.holesTotal} board holes`,
              `${ecadRes.coverage.volumesChecked} of ${ecadRes.coverage.volumesTotal} board volumes`,
            ] : []),
            `${boreCount} of ${allBores} bores have a standard size, bore data for ${partsWithBoreData} of ${partCount} parts`,
          ].join(', '),
          incomplete: [
            ...(ecadRes?.notChecked || []),
            ...(ecadRes?.coverage.volumesChecked > 0 ? unloadedReason : []),
          ],
          truthSource: body?.truthSource || ctx.projectConfig?.verify?.truthTable || (ecadRes ? ecad.fileName : 'iso-table'),
          warnings: [
            ...(holeCount === 0 ? ['No board mounting holes were checked'] : []),
            ...(boreCount === 0 ? ['No standard bores were recognised or checked'] : []),
            ...(partsWithBoreData > 0 && partsWithBoreData < partCount ? [`The bores of ${partCount - partsWithBoreData} of ${partCount} parts were not checked: no STEP data`] : []),
          ],
          ...(holeCount + boreCount === 0 ? {
            notRun: 'no board mounting holes and no standard bores to check',
            inputRemoved: !ecadRes?.notChecked.length,
          } : {}),
        };
      }

      // G5: Mass, CoM stability & actuator torque
      if (shouldRun('G5')) {
        if (robot) {
          // Worst case over home and every requested pose
          const allPoses = [{}, ...poses];
          const margins = allPoses.map((p) => computeCenterOfMassAndStability(robot, p)).map((s) => s.tipMarginMm).filter(Number.isFinite);
          const { totalMassKg, linksWithoutMass } = computeCenterOfMassAndStability(robot, {});
          const worst = new Map();
          for (const p of allPoses) {
            for (const j of Object.values(computeGravityTorques(robot, p).joints || {})) {
              if (j.status === 'skipped') continue; // fixed, or driven by another joint
              if (!(worst.get(j.id)?.requiredTorqueNm >= j.absRequired)) {
                worst.set(j.id, {
                  id: j.id,
                  name: j.name,
                  requiredTorqueNm: j.absRequired,
                  continuousLimitNm: j.continuousLimit,
                  peakLimitNm: j.peakLimit,
                });
              }
            }
          }
          gateInputs.g5 = {
            ...(margins.length > 0 ? { tipMarginMm: Math.min(...margins) } : {}),
            joints: [...worst.values()],
            fixedBase: robot.fixedBase === true,
            inputErrors: robotInputErrors(robot, poses),
            coverage: `${[...worst.values()].filter((j) => j.continuousLimitNm || j.peakLimitNm).length} of ${worst.size} joints checked in ${allPoses.length} pose(s)`,
            incomplete: [
              ...(margins.length === 0 && !robot.fixedBase ? ['tip stability: the robot has no support polygon (set "fixedBase": true if it is bolted down)'] : []),
              ...(linksWithoutMass.length > 0 ? [`link(s) ${nameList(linksWithoutMass)} have parts but no mass, so the loads are too low`] : []),
            ],
            warnings: [
              ...(robot.inputWarnings || []),
              ...(poses.length === 0 ? ['Checked at the home pose only: the request has no poses'] : []),
              ...(robot.actuatorCatalogError ? [robot.actuatorCatalogError] : []),
            ],
            ...(totalMassKg > 0 ? {} : { notRun: 'the robot has no mass' }),
          };
        } else {
          gateInputs.g5 = ctx.robotError
            ? { pass: false, message: ctx.robotError }
            : { notRun: 'the model has no robot kinematics', inputRemoved: true };
        }
      }

      // G6: BOM↔CAD parity & multi-process DFM
      if (shouldRun('G6')) {
        const missingCadParts = [];
        const dimensionDrifts = [];
        const criticalDfmFailures = [];
        const warnings = [];
        const incomplete = [];
        const coverage = [];
        // Read again with the parts, so that BOM dimensions are also compared with facts.json
        const bom = await readHardwareBom(ctx.entry, OPTS.root, { cadParts: ctx.snap.parts });
        if (bom?.revision === 'error') missingCadParts.push(bom.warning);
        if (bom?.lines?.length) {
          for (const m of bom.parity.missingFromCad) missingCadParts.push(`${m.part} (from ${m.item})`);
          for (const d of bom.parity.drift) dimensionDrifts.push(d.message);
          const linked = bom.lines.filter((l) => l.parts?.length > 0).length;
          coverage.push(`${linked} of ${bom.lines.length} BOM lines name a CAD part`);
          if (linked === 0) incomplete.push('no BOM line names a CAD part');
          const extra = bom.parity.missingFromBom;
          if (extra.length > 0) warnings.push(`${extra.length} of ${partCount} CAD part(s) are in no BOM line: ${nameList(extra)}`);
        } else {
          warnings.push('BOM parity was not checked: no BOM lines');
        }
        let dfmCount = 0;
        const processOf = (p) => normalizeDfmProcess(p.process || ctx.projectConfig?.dfm?.defaultProcess || 'fdm');
        const made = ctx.snap.parts.filter(processOf); // not bought parts, boards and cables
        const noMesh = made.filter((p) => !loadedIds.has(p.id)).map((p) => p.file);
        if (noMesh.length > 0) incomplete.push(`no readable STL mesh of ${nameList(noMesh)}`);
        for (const vp of verifyParts) {
          const proc = processOf(vp);
          if (!proc) continue;
          dfmCount++;
          const dfm = runRoboticsDfm(
            { name: vp.name, process: proc, cylinders: vp.stepMeta?.cylinders || [] },
            vp.bvh,
            vp.triangles,
            {
              process: proc,
              printerBedMm: ctx.projectConfig?.dfm?.printerBedMm,
              cncToolRadiusMm: ctx.projectConfig?.dfm?.cncToolRadiusMm,
            },
          );
          for (const f of dfm.findings) {
            if (f.severity === 'fail') criticalDfmFailures.push(f.message);
          }
        }
        coverage.push(`${dfmCount} of ${made.length} made parts checked for DFM`);
        let sheetCount = 0;
        for (const { part, payload } of await sheetVerdicts(ctx)) {
          if (!payload.sheet && processOf(part) !== 'sheet') continue;
          for (const f of payload.findings) {
            if (f.severity === 'fail') criticalDfmFailures.push(`${part.name}: ${f.message}`);
            else if (f.severity === 'warn') warnings.push(`${part.name}: ${f.message}`);
          }
          if (payload.status === 'skipped') incomplete.push(`sheet rules of ${part.name}: ${payload.reason}`);
          else sheetCount++;
        }
        if (sheetCount > 0) coverage.push(`${sheetCount} flat pattern${sheetCount === 1 ? '' : 's'} checked against the shop rules`);
        gateInputs.g6 = {
          missingCadParts, dimensionDrifts, criticalDfmFailures, warnings, coverage: coverage.join(', '), incomplete,
          ...(!bom?.lines?.length && dfmCount === 0 ? { notRun: 'no BOM lines and no STL part to check', inputRemoved: true } : {}),
        };
      }

      // G7: Visual evidence captures
      if (shouldRun('G7')) {
        gateInputs.g7 = { rootDir: OPTS.root, newestSourceMtimeMs };
      }

      const result = evaluateGates(gateInputs, prior);
      await saveGateState(OPTS.root, result);
      const reportMarkdown = renderGatesReportMarkdown(result, {
        title: `${ctx.snap.label} — Gates Report`,
      });
      sendJson(res, 200, { result, exitCode: result.exitCode, reportMarkdown });
      return;
    }

    // 4d. API: fastener insertion axes, assembly stages & blockers (empty result for non-R8 models)
    if (pathname === '/api/insertion' && req.method === 'GET') {
      const modelId = url.searchParams.get('model') || url.searchParams.get('id') || '';
      const entry = await resolveModelById(modelId);
      if (!entry) { sendJson(res, 404, { error: 'Model not found' }); return; }
      const insertion = await readInsertionData(entry, OPTS.root);
      sendJson(res, 200, insertion);
      return;
    }

    // 4d2. API: printability metadata (print.csv, SV06.csv, slices.txt, neptune_slices.txt)
    if (pathname === '/api/printability' && req.method === 'GET') {
      const modelId = url.searchParams.get('model') || url.searchParams.get('id') || '';
      const entry = await resolveModelById(modelId);
      if (!entry) { sendJson(res, 404, { error: 'Model not found' }); return; }
      const printability = await readPrintabilityData(entry, OPTS.root);
      sendJson(res, 200, printability);
      return;
    }

    // 4e. API: live build status & whitelisted quick-rebuild runner (loopback-only)
    if (pathname === '/api/build/status' && req.method === 'GET') {
      await buildRunner.ready;
      buildRunner.refreshExternalState();
      sendJson(res, 200, buildRunner.getStatus());
      return;
    }

    if (pathname === '/api/build' && req.method === 'POST') {
      let body;
      try {
        body = await readBodyJson(req);
      } catch {
        sendJson(res, 400, { error: 'Invalid JSON body' });
        return;
      }
      await buildRunner.ready;
      let validPartNames = null;
      if (body && body.mode === 'parts') {
        const modelId = (typeof body.modelId === 'string' && body.modelId)
          || (typeof body.model === 'string' && body.model)
          || '';
        const entry = await resolveModelById(modelId);
        if (!entry) {
          sendJson(res, 400, { error: 'No loaded model available to validate part names' });
          return;
        }
        let snap = modelSnapshots.get(entry.id);
        if (!snap) snap = await scanModel(entry);
        validPartNames = new Set(snap.parts.map((p) => p.name));
        if (validPartNames.size === 0) {
          sendJson(res, 400, { error: 'Current model has no parts to rebuild' });
          return;
        }
      }
      const result = buildRunner.startBuild(
        { mode: body?.mode, parts: body?.parts },
        { validPartNames },
      );
      if (!result.ok) {
        sendJson(res, result.status || 400, { error: result.error });
        return;
      }
      sendJson(res, result.status || 202, result.build);
      return;
    }

    if (pathname === '/api/build/cancel' && req.method === 'POST') {
      const result = buildRunner.cancelBuild();
      if (!result.ok) {
        sendJson(res, result.status || 409, { error: result.error });
        return;
      }
      sendJson(res, 200, { ok: true, cancelling: true });
      return;
    }

    // 5. API: serve a part's mesh file
    if (pathname === '/api/mesh' && req.method === 'GET') {
      const modelId = url.searchParams.get('model') || '';
      const fileRel = url.searchParams.get('file') || '';
      let snap = modelSnapshots.get(modelId);
      if (!snap) {
        const entry = await resolveModelById(modelId);
        if (!entry) { res.writeHead(404); res.end('Model not found'); return; }
        snap = await scanModel(entry);
      }
      const abs = path.resolve(snap.baseDir, fileRel);
      if (!abs.startsWith(snap.baseDir + path.sep) && abs !== snap.baseDir) {
        res.writeHead(403); res.end('Forbidden'); return;
      }
      await serveStaticFile(res, abs, 'no-store');
      return;
    }

    // 5b. API: export model or selected parts as STEP, STL, or 3MF
    if (pathname === '/api/export' && req.method === 'GET') {
      const modelId = url.searchParams.get('model') || '';
      const format = (url.searchParams.get('format') || 'stl').toLowerCase();
      const oriented = url.searchParams.get('oriented') !== '0';
      const rawParts = (url.searchParams.get('parts') || '').split(',').map(s => s.trim()).filter(Boolean);

      if (format === 'step' || format === 'stp') {
        const entry = await resolveModelById(modelId);
        if (!entry) { sendJson(res, 404, { error: 'Model not found' }); return; }
        let snap = modelSnapshots.get(entry.id);
        if (!snap) snap = await scanModel(entry);
        const stepFile = await findStepSourceForModel(entry, snap, rawParts);
        if (!stepFile || !fs.existsSync(stepFile)) {
          sendJson(res, 404, { error: 'No STEP source file found for this model' });
          return;
        }
        const buf = await fsp.readFile(stepFile);
        const fileName = path.basename(stepFile).replace(/[^a-zA-Z0-9._-]/g, '_');
        res.writeHead(200, {
          'Content-Type': 'application/step',
          'Content-Disposition': `attachment; filename="${fileName}"`,
          'Content-Length': buf.length,
          'Cache-Control': 'no-store',
        });
        res.end(buf);
        return;
      }

      if (rawParts.length === 0) { sendJson(res, 400, { error: 'No parts selected' }); return; }
      let snap = modelSnapshots.get(modelId);
      if (!snap) {
        const entry = await resolveModelById(modelId);
        if (!entry) { sendJson(res, 404, { error: 'Model not found' }); return; }
        snap = await scanModel(entry);
      }
      const stlDir = path.join(path.dirname(snap.baseDir), 'STL');
      const resolved = [];
      for (const id of rawParts) {
        const p = snap.partsById.get(id);
        if (!p) continue;
        // Prefer print-bed-oriented STL in ../STL/<name>.stl when available!
        const printCand = path.join(stlDir, `${p.name}.stl`);
        const usePrint = oriented && fs.existsSync(printCand);
        resolved.push({
          name: p.name,
          absPath: usePrint ? printCand : p.absPath,
          alreadyBedOriented: usePrint,
        });
      }
      if (resolved.length === 0) { sendJson(res, 404, { error: 'Selected parts not found' }); return; }
      const anyNonStl = resolved.some(r => path.extname(r.absPath).toLowerCase() !== '.stl');
      if (anyNonStl) {
        sendJson(res, 415, { error: 'Non-STL source mesh; use client-side STL export' });
        return;
      }
      const allBedOriented = resolved.every(r => r.alreadyBedOriented);
      const anyBedOriented = resolved.some(r => r.alreadyBedOriented);
      const orientTag = allBedOriented ? 'print' : (anyBedOriented ? 'mixed' : 'assembly');
      const baseName = resolved.length === 1
        ? resolved[0].name.replace(/[^a-zA-Z0-9._-]/g, '_')
        : `${resolved[0].name.replace(/[^a-zA-Z0-9._-]/g, '_')}_plus_${resolved.length - 1}`;

      if (format === '3mf') {
        const meshItems = [];
        for (const r of resolved) {
          const buf = await fsp.readFile(r.absPath);
          meshItems.push({ name: r.name, tris: parseStlTriangles(buf), alreadyBedOriented: r.alreadyBedOriented });
        }
        const outBuf = build3mfBuffer(meshItems);
        res.writeHead(200, {
          'Content-Type': 'application/vnd.ms-package.3dmanufacturing-3dmodel+xml',
          'Content-Disposition': `attachment; filename="${baseName}.3mf"`,
          'Content-Length': outBuf.length,
          'X-Export-Oriented': orientTag,
          'Cache-Control': 'no-store',
        });
        res.end(outBuf);
        return;
      }

      // STL export: single part streams exact file; multi-part merges into one binary STL
      let outBuf;
      if (resolved.length === 1) {
        outBuf = await fsp.readFile(resolved[0].absPath);
      } else {
        const triArrays = [];
        for (const r of resolved) {
          triArrays.push(parseStlTriangles(await fsp.readFile(r.absPath)));
        }
        outBuf = writeBinaryStl(triArrays);
      }
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="${baseName}.stl"`,
        'Content-Length': outBuf.length,
        'X-Export-Oriented': orientTag,
        'Cache-Control': 'no-store',
      });
      res.end(outBuf);
      return;
    }

    // 6. API: serve Git HEAD version of a modified part for 3D Before/After ghost diff!
    if (pathname === '/api/git-head-mesh' && req.method === 'GET') {
      const modelId = url.searchParams.get('model') || '';
      const fileRel = url.searchParams.get('file') || '';
      const snap = modelSnapshots.get(modelId);
      if (!snap || !snap.isGitRepo || !snap.repoRoot) {
        res.writeHead(404); res.end('Not a git repository'); return;
      }
      const part = snap.partsById.get(fileRel);
      if (!part || !part.repoRelPath) {
        res.writeHead(404); res.end('Part not found'); return;
      }
      try {
        const { stdout } = await readGit(snap.repoRoot, ['cat-file', 'blob', `HEAD:${part.repoRelPath}`], { encoding: 'buffer' });
        const ext = path.extname(part.file).toLowerCase();
        res.writeHead(200, {
          'Content-Type': MIME[ext] || 'application/octet-stream',
          'Content-Length': stdout.length,
          'Cache-Control': 'no-store',
        });
        res.end(stdout);
      } catch {
        res.writeHead(404); res.end('Not in Git HEAD');
      }
      return;
    }

    // 7. API: Server-Sent Events stream for live realtime updates
    if (pathname === '/api/events' && req.method === 'GET') {
      const modelId = url.searchParams.get('model') || '';
      const entry = await resolveModelById(modelId);
      if (!entry) { res.writeHead(404); res.end('Model not found'); return; }
      let snap = await scanModel(entry);
      ensureModelWatcher(entry, snap.baseDir);
      cancelWatcherCleanup(entry.id);

      const verifyReport = await readVerificationReport(entry, OPTS.root);
      const insertionData = await readInsertionData(entry, OPTS.root);
      const printabilityData = await readPrintabilityData(entry, OPTS.root);
      await buildRunner.ready;
      if (req.destroyed || res.writableEnded) {
        scheduleWatcherCleanup(entry.id);
        return;
      }
      // Pick up a watcher rescan that finished while reading reports.
      snap = modelSnapshots.get(entry.id) || snap;
      const clientId = nextClientId++;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(`event: connected\ndata: ${JSON.stringify({ project: PROJECT_ID, modelId: entry.id, revision: snap.revision, time: Date.now(), bom: snap.bom, kinematics: snap.kinematics, parts: snap.parts.map(stripAbs), groups: snap.groups })}\n\n`);
      res.write(`event: build_status\ndata: ${JSON.stringify(buildRunner.getStatus())}\n\n`);

      sseClients.set(clientId, {
        res,
        modelId: entry.id,
        snapshot: snap,
        bomRevision: snap.bom?.revision,
        verifyRevision: verifyReport.revision,
        kinematicsRevision: snap.kinematics?.revision ?? null,
        insertionRevision: insertionData?.revision ?? 'empty',
        printabilityRevision: printabilityData?.revision ?? 'empty',
      });
      cancelWatcherCleanup(entry.id);
      const hb = setInterval(() => {
        try { res.write(': heartbeat\n\n'); } catch {}
      }, 20000);

      req.on('close', () => {
        clearInterval(hb);
        sseClients.delete(clientId);
        scheduleWatcherCleanup(entry.id);
      });
      return;
    }

    // 8. Static frontend files
    const reqFile = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const staticAbs = path.resolve(PUBLIC_DIR, reqFile);
    if (staticAbs !== PUBLIC_DIR && !staticAbs.startsWith(PUBLIC_DIR + path.sep)) {
      res.writeHead(403); res.end('Forbidden'); return;
    }
    await serveStaticFile(res, staticAbs, 'no-cache');
  } catch (err) {
    console.error('[viewer] request error:', err);
    if (!res.headersSent) {
      sendJson(res, 500, { error: err.message || 'Internal server error' });
    }
  }
});

server.listen(OPTS.port, OPTS.host, async () => {
  const actualPort = server.address()?.port ?? OPTS.port;
  const models = await discoverModels(OPTS.root);
  console.log(`\n  CAD IDE running at http://${OPTS.host}:${actualPort}`);
  console.log(`  PID            : ${process.pid}`);
  console.log(`  Workspace root : ${OPTS.root}`);
  console.log(`  Models found   : ${models.length} (default: ${models[0]?.label || 'none'})\n`);
});

function shutdown(sig) {
  console.log(`[cad-ide] received ${sig}, shutting down cleanly...`);
  buildRunner.dispose();
  b123d.dispose();
  sheets.dispose();
  designService.dispose();
  if (ownStepDir) fs.rmSync(ownStepDir, { recursive: true, force: true });
  for (const watcherEntry of Array.from(modelWatchers.values())) {
    watcherEntry.dispose();
  }
  modelWatchers.clear();
  for (const client of sseClients.values()) {
    try { client.res.end(); } catch {}
  }
  sseClients.clear();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGHUP', () => {}); // Survive parent terminal / agent hangup!

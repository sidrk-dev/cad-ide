#!/usr/bin/env node
import http from 'node:http';
import { diffSnapshots } from './public/live-parts.js';
import { readHardwareBom } from './lib/bom.mjs';
import { createBuildRunner } from './lib/build-runner.mjs';
import { readInsertionData } from './lib/insertion.mjs';
import { readKinematics } from './lib/kinematics.mjs';
import { readPrintabilityData } from './lib/printability.mjs';
import { readVerificationReport } from './lib/verify.mjs';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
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

// In-memory registries and caches
const customModels = new Map(); // id -> model descriptor
const statHashCache = new Map(); // absPath -> { size, mtimeMs, hash, triCount }
const MAX_STAT_HASH_CACHE = 4000;
const WATCHER_IDLE_MS = Math.max(50, Number(process.env.CAD_IDE_WATCHER_IDLE_MS || 5000));
const sourceHintCache = new Map(); // parentDir -> { mtimeKey, map }
const modelSnapshots = new Map(); // modelId -> { revision, partsById: Map, groups: [], scannedAt }
const sseClients = new Map(); // clientId -> { res, modelId }
const modelWatchers = new Map(); // modelId -> { watchers: [], timer, debounceTimers: Map }

let nextClientId = 1;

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
        if (!SKIP_DIRS.has(ent.name)) subdirs.push(full);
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
      const rel = path.relative(rootDir, dir).split(path.sep).join('/') || path.basename(dir);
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

  const hash = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 12);
  const info = { size: st.size, mtimeMs: st.mtimeMs, hash, triCount, valid };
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

// Optional: lightweight source-code line lookup for part names in sibling .py / .scad files
async function findSourceHints(modelDir) {
  const parent = path.dirname(modelDir);
  let files = [];
  try {
    const entries = await fsp.readdir(parent, { withFileTypes: true });
    for (const e of entries) {
      if (e.isFile() && /\.(py|scad|ts|js)$/i.test(e.name) && e.name !== 'view.py' && e.name !== 'plates.py') {
        files.push(path.join(parent, e.name));
      }
    }
  } catch {
    return new Map();
  }

  let mtimeKey = '';
  for (const f of files) {
    try {
      const st = await fsp.stat(f);
      mtimeKey += `${f}:${st.mtimeMs};`;
    } catch {}
  }

  const cached = sourceHintCache.get(parent);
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

  sourceHintCache.set(parent, { mtimeKey, map });
  return map;
}

// Git status map for files inside modelDir (non-fatal if not a git repo)
async function getGitStatusMap(targetDir) {
  const result = { isGitRepo: false, repoRoot: null, files: new Map() };
  try {
    const { stdout: topOut } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], { cwd: targetDir });
    const repoRoot = topOut.trim();
    if (!repoRoot) return result;
    result.isGitRepo = true;
    result.repoRoot = repoRoot;

    const relDir = path.relative(repoRoot, targetDir) || '.';
    const { stdout } = await execFileAsync('git', ['status', '--porcelain', '--untracked-files=all', '--', relDir], {
      cwd: repoRoot,
      maxBuffer: 4 * 1024 * 1024,
    });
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

// Convert a STEP file to named STLs using OpenCASCADE DRAWEXE
async function ensureStepConverted(stepAbsPath) {
  const st = await fsp.stat(stepAbsPath);
  const slug = path.basename(stepAbsPath, path.extname(stepAbsPath)).replace(/[^A-Za-z0-9_-]/g, '_');
  const hash = crypto.createHash('sha1').update(`${stepAbsPath}:${st.size}:${st.mtimeMs}`).digest('hex').slice(0, 10);
  const outDir = path.join(CACHE_DIR, `step_${slug}_${hash}`);
  const markerPath = path.join(outDir, 'manifest.json');

  if (fs.existsSync(markerPath)) return outDir;

  await fsp.mkdir(outDir, { recursive: true });
  const tclPath = path.join(outDir, '_convert.tcl');
  const tclEsc = s => s.replace(/\\/g, '/');

  // Tcl script for OpenCASCADE DRAWEXE to extract named solids from STEP
  const tclScript = `
pload ALL
catch {XClose D}
ReadStep D "${tclEsc(stepAbsPath)}"
set outdir "${tclEsc(outDir)}"
set meta {}
set idx 0

proc safeName {s idx} {
  set clean [regsub -all {[^A-Za-z0-9_.-]} $s "_"]
  set clean [string trim $clean "_"]
  if {$clean eq ""} { set clean "Part_$idx" }
  return $clean
}

set labels [XGetFreeShapes D]
set seen {}

proc dumpLabel {doc lbl group outdir} {
  upvar 1 idx idx
  upvar 1 meta meta
  upvar 1 seen seen
  set name ""
  catch { set name [string trim [GetName $doc $lbl]] }
  set isAssy 0
  catch { set isAssy [XIsAssembly $doc $lbl] }
  set isRef 0
  catch { set isRef [XIsReference $doc $lbl] }
  if {$isAssy} {
    set grpName [expr {$name ne "" ? $name : $group}]
    set children ""
    catch { set children [XGetReferredShape $doc $lbl] }
    set comps ""
    catch { set comps [XGetComponents $doc $lbl] }
    foreach c $comps {
      dumpLabel $doc $c $grpName $outdir
    }
    return
  }
  set shName "sh_$idx"
  if {[catch { XGetShape $shName $doc $lbl }]} { return }
  set sname [safeName $name $idx]
  if {[dict exists $seen $sname]} {
    set n [expr {[dict get $seen $sname] + 1}]
    dict set seen $sname $n
    set sname "\${sname}_$n"
  } else {
    dict set seen $sname 1
  }
  set stlFile "$outdir/$sname.stl"
  if {![catch { incmesh $shName 0.15; writestl $shName $stlFile 1 }]} {
    lappend meta [list $sname $group "$sname.stl"]
    incr idx
  }
}

foreach l $labels {
  dumpLabel D $l "Assembly" $outdir
}

if {$idx == 0} {
  # Fallback: flat stepread & explode solids
  stepread "${tclEsc(stepAbsPath)}" sh *
  set solids [explode sh_1 so]
  foreach s $solids {
    set sname "Solid_$idx"
    set stlFile "$outdir/$sname.stl"
    if {![catch { incmesh $s 0.15; writestl $s $stlFile 1 }]} {
      lappend meta [list $sname "STEP Solids" "$sname.stl"]
      incr idx
    }
  }
}

set fp [open "$outdir/_parts.tsv" w]
foreach row $meta {
  puts $fp "[lindex $row 0]\t[lindex $row 1]\t[lindex $row 2]"
}
close $fp
exit
`;

  await fsp.writeFile(tclPath, tclScript, 'utf8');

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
  if (fs.existsSync(path.join(OPTS.root, 'libs'))) {
    env.LD_LIBRARY_PATH = path.join(OPTS.root, 'libs');
  }

  await execFileAsync('DRAWEXE', ['-b', '-f', tclPath], {
    cwd: OPTS.root,
    env,
    timeout: 180000,
    maxBuffer: 16 * 1024 * 1024,
  });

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

// Collect all mesh files for a model (directory or single file)
async function scanModel(modelEntry) {
  let baseDir = modelEntry.path;
  let singleFile = null;

  if (modelEntry.kind === 'step') {
    baseDir = await ensureStepConverted(modelEntry.path);
  } else if (modelEntry.kind === 'file') {
    baseDir = path.dirname(modelEntry.path);
    singleFile = path.basename(modelEntry.path);
  }

  const [manifest, assemblyMeta, printableSet, sourceHints, gitInfo, bom] = await Promise.all([
    loadManifestMeta(baseDir),
    loadAssemblyMeta(baseDir),
    findPrintableStls(baseDir),
    findSourceHints(baseDir),
    getGitStatusMap(baseDir),
    readHardwareBom(modelEntry, OPTS.root),
  ]);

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
          if (!SKIP_DIRS.has(e.name)) await collect(abs, rel);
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

  const parts = [];
  for (const f of discoveredFiles) {
    let info;
    try {
      info = await inspectMeshFile(f.absPath);
    } catch {
      continue;
    }
    if (!info.valid) continue;

    const ext = path.extname(f.relPath).toLowerCase().slice(1);
    const stem = path.basename(f.relPath, path.extname(f.relPath));
    const subFolder = path.dirname(f.relPath);
    const mMeta = manifestPartsByFile.get(f.relPath) || manifestPartsByName.get(stem);
    const aMeta = assemblyMeta?.partMeta.get(stem);

    // When an assembly folder has an authoritative parts.txt, skip stale orphan STLs left over from deleted parts
    if (!singleFile && assemblyMeta && assemblyMeta.partMeta.size > 0 && !aMeta && !mMeta) {
      continue;
    }

    const name = mMeta?.name || stem;
    const group = mMeta?.group || aMeta?.group || (subFolder !== '.' ? subFolder : 'Parts');
    const color = mMeta?.color || aMeta?.color || fallbackColorFor(group);
    const material = mMeta?.material || aMeta?.material || 'default';
    const order = mMeta?.order ?? aMeta?.order ?? 100000;
    const printable = mMeta?.printable ?? (printableSet.has(stem) || aMeta?.materialCode === 'P');
    const source = mMeta?.source || sourceHints.get(name) || sourceHints.get(stem) || null;
    const gitEntry = gitInfo.files.get(f.absPath);
    const gitStatus = gitEntry ? gitEntry.status : 'clean';
    const repoRelPath = gitEntry ? gitEntry.repoRelPath : (
      gitInfo.repoRoot ? path.relative(gitInfo.repoRoot, f.absPath).split(path.sep).join('/') : null
    );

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
      materialCode: aMeta?.materialCode || null,
      printable,
      source,
      size: info.size,
      mtimeMs: info.mtimeMs,
      hash: info.hash,
      triCount: info.triCount,
      gitStatus,
      canGitDiff: gitInfo.isGitRepo && gitStatus === 'modified',
      repoRelPath,
      order,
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
  const kinematics = await readKinematics(modelEntry, OPTS.root, {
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
    bom,
    kinematics,
    groups,
  };
  modelSnapshots.set(modelEntry.id, snapshot);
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
  onChange: (status) => broadcastAll('build_status', status),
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
  try {
    const w1 = fs.watch(baseDir, { recursive: true }, (eventType, filename) => {
      if (disposed || !filename) return;
      if (filename.startsWith('.')) return;
      scheduleScan('fs', 180);
    });
    registerWatcher(w1);
  } catch (err) {
    // Fallback if recursive watch unsupported
    try {
      const w1 = fs.watch(baseDir, () => { if (!disposed) scheduleScan('fs', 180); });
      registerWatcher(w1);
    } catch {}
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
        if (/^(parts\.txt|assemble\.tcl|manifest\.json|BOM_hardware\.(csv|json))$/i.test(filename) || /\.(py|scad)$/i.test(filename)) {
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

  // Watch .git/HEAD & index or poll lightly every 3s for git status / atomic rename catches
  const timer = setInterval(async () => {
    if (disposed || !hasSseClientsForModel(modelEntry.id)) return;
    try {
      await triggerModelRescan(modelEntry, 'poll');
    } catch {}
  }, 3000);

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearInterval(timer);
    clearTimeout(debounceTimer);
    clearTimeout(verifyTimer);
    clearTimeout(kinTimer);
    clearTimeout(insertionTimer);
    clearTimeout(printabilityTimer);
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

  const record = { watchers, timer, dispose, scheduleIdleCleanup, cancelIdleCleanup };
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

function rejectUntrustedMutation(req, res) {
  const hostHeader = String(req.headers.host || '');
  let hostname = '';
  try { hostname = new URL(`http://${hostHeader}`).hostname; } catch {}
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

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    if (req.method !== 'GET' && req.method !== 'HEAD' && pathname.startsWith('/api/') && rejectUntrustedMutation(req, res)) return;

    // 1. Health endpoint for detached daemon manager & monitoring
    if (pathname === '/api/health' && req.method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        name: 'cad-ide',
        version: '1.0.0',
        pid: process.pid,
        host: OPTS.host,
        port: OPTS.port,
        root: OPTS.root,
        uptimeSec: Math.round(process.uptime()),
        clients: sseClients.size,
        watchers: modelWatchers.size,
      });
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

    // 2. API: list discovered models
    if (pathname === '/api/models' && req.method === 'GET') {
      const models = await discoverModels(OPTS.root);
      sendJson(res, 200, {
        root: OPTS.root,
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
      sendJson(res, 200, result);
      return;
    }

    // 4. API: get full model snapshot (parts, groups, git status, metadata)
    if (pathname === '/api/model' && req.method === 'GET') {
      const modelId = url.searchParams.get('id') || '';
      const entry = await resolveModelById(modelId);
      if (!entry) { sendJson(res, 404, { error: 'No CAD models found in workspace' }); return; }
      const snap = await scanModel(entry);
      ensureModelWatcher(entry, snap.baseDir);
      sendJson(res, 200, {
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

    // 5b. API: export one or more selected parts as STL or 3MF ready for 3D printing!
    if (pathname === '/api/export' && req.method === 'GET') {
      const modelId = url.searchParams.get('model') || '';
      const format = (url.searchParams.get('format') || 'stl').toLowerCase();
      const oriented = url.searchParams.get('oriented') !== '0';
      const rawParts = (url.searchParams.get('parts') || '').split(',').map(s => s.trim()).filter(Boolean);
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
        const { stdout } = await execFileAsync('git', ['show', `HEAD:${part.repoRelPath}`], {
          cwd: snap.repoRoot,
          encoding: 'buffer',
          maxBuffer: 64 * 1024 * 1024,
        });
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
      res.write(`event: connected\ndata: ${JSON.stringify({ modelId: entry.id, revision: snap.revision, time: Date.now(), bom: snap.bom, kinematics: snap.kinematics, parts: snap.parts.map(stripAbs), groups: snap.groups })}\n\n`);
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
  const models = await discoverModels(OPTS.root);
  console.log(`\n  CAD IDE running at http://${OPTS.host}:${OPTS.port}`);
  console.log(`  PID            : ${process.pid}`);
  console.log(`  Workspace root : ${OPTS.root}`);
  console.log(`  Models found   : ${models.length} (default: ${models[0]?.label || 'none'})\n`);
});

function shutdown(sig) {
  console.log(`[cad-ide] received ${sig}, shutting down cleanly...`);
  buildRunner.dispose();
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

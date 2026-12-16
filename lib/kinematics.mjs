// Parses Daedalus R8 kinematic constants (tests/motor_axes.h with fallback to
// ref/capstan.json + ref/wrist_ropes.json) and optional 5-degree envelope /
// collision-grid tables (tests/envelope.csv, tests/grid.csv).
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const isAssembly = (dir) => /^(mesh|meshes|assembly)$/i.test(path.basename(dir));

const MAX_FILE_BYTES = 16_000_000;
const NUM_RE = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/;
const REQUIRED_CONSTANTS = ['yawMotorZ', 'pitchMotorZ', 'elbowTilt', 'elbowC'];

// Sweep ranges from R8/tests/check.cpp lines 59-68
export const R8_RANGES = Object.freeze({
  q: [-90, 90],
  f: [0, 160],
  u: [-90, 90],
  side: [-60, 60],
});

export const R8_FOLD_LIMIT = 160;

function isContainedIn(root, target) {
  const rel = path.relative(root, target);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

async function readSafeFile(target) {
  try {
    const st = await lstat(target);
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return null;
    return await readFile(target, 'utf8');
  } catch {
    return null;
  }
}

async function resolveSafeSubdir(root, dir, name) {
  const sub = path.join(dir, name);
  try {
    const st = await lstat(sub);
    if (!st.isDirectory()) return null;
    const realSub = await realpath(sub);
    if (!isContainedIn(root, realSub)) return null;
    return realSub;
  } catch {
    return null;
  }
}

function parseCsvRows(input) {
  if (typeof input !== 'string') return { header: [], rows: [], unclosed: true };
  const text = input.replace(/^\uFEFF/, '');
  const records = [];
  let fields = [];
  let value = '';
  let quoted = false;

  for (let i = 0; i <= text.length; i++) {
    const ch = i < text.length ? text[i] : '\n';
    if (quoted) {
      if (ch !== '"') value += ch;
      else if (text[i + 1] === '"') { value += '"'; i++; }
      else quoted = false;
    } else if (!value && ch === '"') {
      quoted = true;
    } else if (ch === ',' || ch === '\n' || ch === '\r') {
      fields.push(value.trim());
      value = '';
      if (ch === ',') continue;
      if (fields.some((f) => f !== '')) records.push(fields);
      fields = [];
    } else {
      value += ch;
    }
  }

  if (quoted && records.length > 0) records.pop();
  const header = records.shift() || [];
  return { header, rows: records, unclosed: quoted };
}

// Parse C++ constexpr/const numeric declarations from R8/tests/motor_axes.h:
//   constexpr double yawMotorZ=111, pitchMotorZ=201, elbowTilt=0.0, elbowC=79.81;
export function parseMotorAxesH(input) {
  if (typeof input !== 'string') return {};
  const stripped = input
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\r\n]*/g, ' ');

  const found = {};
  const re = /\b(yawMotorZ|pitchMotorZ|elbowTilt|elbowC)\s*=\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)/g;
  let m;
  while ((m = re.exec(stripped)) !== null) {
    const val = Number(m[2]);
    if (Number.isFinite(val)) {
      found[m[1]] = val;
    }
  }
  return found;
}

// Parse R8/tests/envelope.csv:
//   q,f,solid,wrist_loop,table,separate_span,excluded,wrist_table_risk,fold_risk,fold_tested
export function parseEnvelopeCsv(input) {
  const { header, rows, unclosed } = parseCsvRows(input);
  const idxQ = header.indexOf('q');
  const idxF = header.indexOf('f');
  const idxExcluded = header.indexOf('excluded');
  if (idxQ < 0 || idxF < 0 || idxExcluded < 0) {
    return { ok: false, cells: {}, totalCells: 0, excludedCount: 0 };
  }

  const idxSolid = header.indexOf('solid');
  const idxWristLoop = header.indexOf('wrist_loop');
  const idxTable = header.indexOf('table');
  const idxSpan = header.indexOf('separate_span');
  const idxWristTableRisk = header.indexOf('wrist_table_risk');
  const idxFoldRisk = header.indexOf('fold_risk');

  const cells = {};
  const qVals = new Set();
  const fVals = new Set();
  let totalCells = 0;
  let excludedCount = 0;

  for (const row of rows) {
    if (row.length < header.length) continue;
    const qStr = row[idxQ];
    const fStr = row[idxF];
    if (!NUM_RE.test(qStr) || !NUM_RE.test(fStr)) continue;
    const q = Number(qStr);
    const f = Number(fStr);
    if (!Number.isFinite(q) || !Number.isFinite(f)) continue;

    totalCells++;
    qVals.add(q);
    fVals.add(f);

    const excluded = Number(row[idxExcluded]) === 1;
    const solid = idxSolid >= 0 && Number(row[idxSolid]) === 1;
    const wristLoop = idxWristLoop >= 0 && Number(row[idxWristLoop]) === 1;
    const table = idxTable >= 0 && Number(row[idxTable]) === 1;
    const separateSpan = idxSpan >= 0 && Number(row[idxSpan]) === 1;
    const wristTableRisk = idxWristTableRisk >= 0 && Number(row[idxWristTableRisk]) === 1;
    const foldRisk = idxFoldRisk >= 0 && Number(row[idxFoldRisk]) === 1;

    if (excluded) excludedCount++;

    if (excluded || wristTableRisk || foldRisk) {
      const reasons = [];
      if (solid) reasons.push('solid');
      if (wristLoop) reasons.push('wrist_loop');
      if (table) reasons.push('table');
      if (separateSpan) reasons.push('separate_span');
      cells[`${q},${f}`] = {
        excluded,
        reasons,
        wristTableRisk,
        foldRisk,
        collisionPairs: [],
      };
    }
  }

  if (totalCells === 0 && (rows.length > 0 || unclosed)) {
    return { ok: false, cells: {}, totalCells: 0, excludedCount: 0 };
  }

  const sortedQ = Array.from(qVals).sort((a, b) => a - b);
  const sortedF = Array.from(fVals).sort((a, b) => a - b);

  let step = null;
  for (const arr of [sortedQ, sortedF]) {
    for (let i = 1; i < arr.length; i++) {
      const d = arr[i] - arr[i - 1];
      if (d > 0 && (step === null || d < step)) step = d;
    }
  }
  if (step === null) step = 5;

  return {
    ok: totalCells > 0,
    step,
    qMin: sortedQ.length ? sortedQ[0] : R8_RANGES.q[0],
    qMax: sortedQ.length ? sortedQ[sortedQ.length - 1] : R8_RANGES.q[1],
    fMin: sortedF.length ? sortedF[0] : R8_RANGES.f[0],
    fMax: sortedF.length ? sortedF[sortedF.length - 1] : R8_RANGES.f[1],
    totalCells,
    excludedCount,
    cells,
  };
}

// Parse R8/tests/grid.csv:
//   q,f,partA,partB
export function parseGridCsv(input) {
  const { header, rows, unclosed } = parseCsvRows(input);
  const idxQ = header.indexOf('q');
  const idxF = header.indexOf('f');
  const idxA = header.indexOf('partA');
  const idxB = header.indexOf('partB');

  if (idxQ < 0 || idxF < 0 || idxA < 0 || idxB < 0) {
    return { ok: false, pairsByCell: {} };
  }

  const pairsByCell = {};
  let rowCount = 0;

  for (const row of rows) {
    if (row.length < header.length) continue;
    const qStr = row[idxQ];
    const fStr = row[idxF];
    const partA = row[idxA];
    const partB = row[idxB];
    if (!partA || !partB || !NUM_RE.test(qStr) || !NUM_RE.test(fStr)) continue;
    const q = Number(qStr);
    const f = Number(fStr);
    if (!Number.isFinite(q) || !Number.isFinite(f)) continue;
    rowCount++;
    const key = `${q},${f}`;
    if (!pairsByCell[key]) pairsByCell[key] = [];
    pairsByCell[key].push([partA, partB]);
  }

  const ok = (!unclosed || rowCount > 0) && (rows.length === 0 || rowCount > 0);
  return { ok, pairsByCell };
}

export function mergeEnvelopeAndGrid(envParsed, gridParsed) {
  const hasEnv = Boolean(envParsed && envParsed.ok);
  const hasGrid = Boolean(gridParsed && gridParsed.ok);
  if (!hasEnv && !hasGrid) return null;

  const cells = {};
  if (hasEnv) {
    for (const [key, entry] of Object.entries(envParsed.cells)) {
      cells[key] = {
        excluded: Boolean(entry.excluded),
        reasons: [...(entry.reasons || [])],
        wristTableRisk: Boolean(entry.wristTableRisk),
        foldRisk: Boolean(entry.foldRisk),
        collisionPairs: [],
      };
    }
  }

  let extraExcluded = 0;
  if (hasGrid) {
    for (const [key, pairs] of Object.entries(gridParsed.pairsByCell)) {
      if (!cells[key]) {
        cells[key] = {
          excluded: true,
          reasons: ['solid'],
          wristTableRisk: false,
          foldRisk: false,
          collisionPairs: pairs.map(([a, b]) => [a, b]),
        };
        extraExcluded++;
      } else {
        cells[key].collisionPairs = pairs.map(([a, b]) => [a, b]);
        if (!cells[key].excluded) {
          cells[key].excluded = true;
          extraExcluded++;
        }
        if (!cells[key].reasons.includes('solid')) {
          cells[key].reasons.unshift('solid');
        }
      }
    }
  }

  return {
    step: hasEnv ? envParsed.step : 5,
    qMin: hasEnv ? envParsed.qMin : R8_RANGES.q[0],
    qMax: hasEnv ? envParsed.qMax : R8_RANGES.q[1],
    fMin: hasEnv ? envParsed.fMin : R8_RANGES.f[0],
    fMax: hasEnv ? envParsed.fMax : R8_RANGES.f[1],
    totalCells: hasEnv ? envParsed.totalCells : 0,
    excludedCount: (hasEnv ? envParsed.excludedCount : 0) + extraExcluded,
    hasEnvelopeCsv: hasEnv,
    hasGridCsv: hasGrid,
    cells,
  };
}

function isDaedalusR8Groups(groupNames) {
  if (!groupNames) return true;
  const set = groupNames instanceof Set ? groupNames : new Set(groupNames);
  return set.has('Deck') && set.has('Upper') && set.has('Forearm') && set.has('YawDrum');
}

function hasAllConstants(consts) {
  return REQUIRED_CONSTANTS.every((k) => typeof consts[k] === 'number' && Number.isFinite(consts[k]));
}

// The crossed-link model has no single elbow pivot. Never apply the
// old pushrod constants or its collision map to a new assembly.
export function apmSamples(raw, model) {
  if (!raw) return null;
  try {
    const grid = JSON.parse(raw);
    if (grid.model !== model || !['fast', 'full'].includes(grid.tier) ||
        !Array.isArray(grid.rows) || grid.rows.length > 10000) return null;
    const cells = Object.create(null);
    for (const row of grid.rows) {
      if (!Array.isArray(row) || row.length !== 6 || !row.slice(0, 5).every(Number.isFinite))
        return null;
      const [q, f, pitch, yaw, floor, pairs] = row;
      if (!Array.isArray(pairs) || !pairs.every(pair => Array.isArray(pair) &&
          pair.length === 2 && pair.every(name => typeof name === 'string' && name.length < 128))) return null;
      cells[[q, f, pitch, yaw].join(',')] = [floor, pairs];
    }
    return { kind: 'apm', tier: grid.tier, cells };
  } catch {
    return null;
  }
}

// The old rig has no cord geometry. Invalid optional routes must never
// prevent loading its rigid motion or feed malformed vectors into WebGL.
export function validCordLayout(layout) {
  const finite = n => Number.isFinite(n) && Math.abs(n) < 1e4;
  const vector = v => Array.isArray(v) && v.length === 3 && v.every(finite);
  if (!layout || !['shoulderAdvance','elbowAdvance','wristAdvance','toolRadius','toolRise']
    .every(k => finite(layout[k])) || layout.toolRadius <= 0 || layout.toolRise <= 0 ||
    !Array.isArray(layout.shoulder) || layout.shoulder.length !== 2 ||
    !layout.shoulder.every(p => Array.isArray(p) && p.length === 2 && p.every(vector)) ||
    !layout.routes || Object.keys(layout.routes).length !== 6) return false;
  return ['Elbow+','Elbow-','Pitch+','Pitch-','Yaw+','Yaw-'].every(name => {
    const path = layout.routes[name];
    return path && vector(path.start) && finite(path.entry) && finite(path.exit) &&
      (name.startsWith('Elbow') ? vector(path.end) : path.end == null) &&
      Array.isArray(path.wheels) && path.wheels.length >= 2 && path.wheels.length <= 16 &&
      path.wheels.every(w => Array.isArray(w) && w.length === 5 && w.every(finite) &&
        (w[0] === 2 || w[0] === 5) && Math.abs(w[4]) > 0);
  });
}

// Optional electrical sleeves. Cap the total segment count before sending
// anything to the GL instance buffer. A bad overlay leaves the rig usable.
export function validWiring(layout) {
  if (!layout || !Number.isFinite(layout.worktop) || Math.abs(layout.worktop)>2000 ||
      !Array.isArray(layout.spans) || !layout.spans.length || layout.spans.length>64 ||
      !Number.isFinite(layout.step) || layout.step<1 || layout.step>10) return false;
  const ranges = new Map([['', [0,0]], ['q',[-90,90]], ['f',[0,180]], ['u',[-90,90]], ['side',[-60,60]]]);
  let count=0;
  const seen=new Set();
  for (const s of layout.spans) {
    if (!s || !['Power','Signal'].includes(s.lane) || !ranges.has(s.axis) ||
        ![0,2,5,10,11].includes(s.group) || typeof s.name!=='string' || !/^[a-zA-Z]{1,32}$/.test(s.name) ||
        !Number.isFinite(s.radius) || s.radius<=0 || s.radius>8 || ![.5,1.5].includes(s.reserve) ||
        !Array.isArray(s.paths) || !Array.isArray(s.paths[0])) return false;
    const id=s.lane+'/'+s.name;
    if (seen.has(id)) return false;
    seen.add(id);
    const [lo,hi]=ranges.get(s.axis);
    const size=s.paths[0].length;
    if (s.start!==lo || s.paths.length!==1+(hi-lo)/layout.step || size<6 || size%3 ||
        (count+=size/3-1)>4096 || !s.paths.every(path=>Array.isArray(path) && path.length===size &&
          path.every(v=>Number.isFinite(v) && Math.abs(v)<1e4))) return false;
  }
  return true;
}

function apmRig(raw, samples) {
  try {
    const rig = JSON.parse(raw);
    const fields = ['upper', 'distal', 'wristX', 'wristY', 'wristZ', 'elbowMotorZ',
      'pitchMotorZ', 'yawMotorZ', 'drop', 'shoulderRatio', 'wristRatio',
      'bias', 'length', 'spacing', 'setback'];
    if (rig.version !== 1 || typeof rig.model !== 'string' || !/^[a-f0-9]{64}$/.test(rig.model) ||
        !fields.every(k => Number.isFinite(rig[k]) && Math.abs(rig[k]) < 1e4) ||
        !(rig.length > rig.spacing && rig.spacing > 0 && rig.wristZ > rig.distal &&
          rig.distal > rig.upper && rig.shoulderRatio > 0 && rig.wristRatio > 0) ||
        !Array.isArray(rig.reel) || rig.reel.length !== 721 ||
        rig.reel[0] !== 0 || !rig.reel.every(Number.isFinite)) return null;
    const constants = Object.fromEntries(fields.map(k => [k, rig[k]]));
    const payload = {
      type: 'daedalus-r8', source: 'ref/apm.json',
      constants: { ...constants, crossed: true, reel: rig.reel,
        ...(validCordLayout(rig.cords) ? { cords: rig.cords } : {}),
        ...(validWiring(rig.wiring) ? { wiring: rig.wiring } : {}) },
      ranges: { ...R8_RANGES, f: [0, 180] }, foldLimit: 180,
      envelope: apmSamples(samples, rig.model),
    };
    return { ...payload, revision: digest(JSON.stringify(payload)) };
  } catch {
    return null;
  }
}

// Read Daedalus R8 kinematic constants + optional envelope/grid lookup for a model entry.
// Returns null for non-R8 models, single files, STEP files, or folders outside workspace.
export async function readKinematics(entry, workspace, options = {}) {
  if (!entry || entry.kind !== 'dir' || !entry.path) return null;
  if (options.groupNames && !isDaedalusR8Groups(options.groupNames)) return null;

  let root;
  let folder;
  try {
    root = await realpath(workspace);
    folder = await realpath(entry.path);
  } catch {
    return null;
  }

  if (!isContainedIn(root, folder)) return null;

  const candidates = isAssembly(folder) ? [folder, path.dirname(folder)] : [folder];
  for (const dir of candidates) {
    if (!isContainedIn(root, dir)) continue;

    const [testsDir, refDir] = await Promise.all([
      resolveSafeSubdir(root, dir, 'tests'),
      resolveSafeSubdir(root, dir, 'ref'),
    ]);

    const apm = refDir ? await readSafeFile(path.join(refDir, 'apm.json')) : null;
    if (apm !== null) {
      const table = testsDir ? await readSafeFile(path.join(testsDir, 'apm_motion.json')) : null;
      return apmRig(apm, table);
    }
    if (new Set(options.groupNames ?? []).has('CrossA') && refDir) return null;

    const motorAxesRaw = testsDir ? await readSafeFile(path.join(testsDir, 'motor_axes.h')) : null;
    const consts = motorAxesRaw ? parseMotorAxesH(motorAxesRaw) : {};
    let usedFallback = false;

    if (!hasAllConstants(consts) && refDir) {
      const [capRaw, wristRaw] = await Promise.all([
        readSafeFile(path.join(refDir, 'capstan.json')),
        readSafeFile(path.join(refDir, 'wrist_ropes.json')),
      ]);
      if (capRaw) {
        try {
          const cap = JSON.parse(capRaw);
          if (consts.elbowC === undefined && Number.isFinite(Number(cap.C))) {
            consts.elbowC = Number(cap.C);
            usedFallback = true;
          }
          if (consts.elbowTilt === undefined && Number.isFinite(Number(cap.EL_TILT))) {
            consts.elbowTilt = Number(cap.EL_TILT);
            usedFallback = true;
          }
        } catch {}
      }
      if (wristRaw) {
        try {
          const wrist = JSON.parse(wristRaw);
          if (consts.yawMotorZ === undefined && Number.isFinite(Number(wrist.yawMotorZ))) {
            consts.yawMotorZ = Number(wrist.yawMotorZ);
            usedFallback = true;
          }
          if (consts.pitchMotorZ === undefined && Number.isFinite(Number(wrist.pitchMotorZ))) {
            consts.pitchMotorZ = Number(wrist.pitchMotorZ);
            usedFallback = true;
          }
        } catch {}
      }
    }

    if (!hasAllConstants(consts)) continue;

    const [envRaw, gridRaw] = testsDir
      ? await Promise.all([
          readSafeFile(path.join(testsDir, 'envelope.csv')),
          readSafeFile(path.join(testsDir, 'grid.csv')),
        ])
      : [null, null];

    const envParsed = envRaw !== null ? parseEnvelopeCsv(envRaw) : null;
    const gridParsed = gridRaw !== null ? parseGridCsv(gridRaw) : null;
    const envelope = mergeEnvelopeAndGrid(envParsed, gridParsed);

    const payload = {
      type: 'daedalus-r8',
      source: motorAxesRaw ? (usedFallback ? 'motor_axes.h+fallback' : 'motor_axes.h') : 'fallback',
      constants: {
        yawMotorZ: consts.yawMotorZ,
        pitchMotorZ: consts.pitchMotorZ,
        elbowTilt: consts.elbowTilt,
        elbowC: consts.elbowC,
      },
      ranges: {
        q: [...R8_RANGES.q],
        f: [...R8_RANGES.f],
        u: [...R8_RANGES.u],
        side: [...R8_RANGES.side],
      },
      foldLimit: envelope?.fMax ?? R8_FOLD_LIMIT,
      envelope,
    };

    return {
      ...payload,
      revision: digest(JSON.stringify(payload)),
    };
  }

  return null;
}

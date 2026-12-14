// Parses Daedalus R8 tests/insertion.csv for fastener pull-out axes,
// assembly stages, and blocker lists, with workspace containment.
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const isAssembly = (dir) => /^(mesh|meshes|assembly)$/i.test(path.basename(dir));

const MAX_FILE_BYTES = 4_000_000;
const NUM_RE = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/;

const CARDINAL_AXES = Object.freeze({
  '+X': [1, 0, 0],
  '-X': [-1, 0, 0],
  '+Y': [0, 1, 0],
  '-Y': [0, -1, 0],
  '+Z': [0, 0, 1],
  '-Z': [0, 0, -1],
});

// When a part appears in multiple rows (e.g. both as a `screw` and as part of a
// `tower` or `link` bench subassembly), prefer the part-level fastener entry.
const KIND_PRIORITY = Object.freeze({
  screw: 0,
  nut: 0,
  'rod or hex bolt': 0,
  washer: 0,
  dowel: 0,
  spacer: 1,
  pivot: 1,
  forearm: 2,
  link: 3,
  tower: 3,
  guide: 4,
});

function kindRank(kind) {
  const k = String(kind || '').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(KIND_PRIORITY, k) ? KIND_PRIORITY[k] : 2;
}

export function emptyInsertion() {
  return { available: false, rows: [], byPart: {}, revision: 'empty' };
}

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

// Lenient RFC-4180 CSV parser (matches lib/verify.mjs & lib/kinematics.mjs).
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

function cleanZero(n) {
  return Object.is(n, -0) || Math.abs(n) < 1e-12 ? 0 : n;
}

// Parse Load_from strings such as "+X", "-Z", or "0.0000 0.2079 -0.9781" into a
// normalized [x, y, z] unit vector pointing in the pull-out (load-from) direction.
export function parseLoadFromAxis(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const upper = s.toUpperCase();
  if (CARDINAL_AXES[upper]) {
    return [...CARDINAL_AXES[upper]];
  }
  const tokens = s.split(/\s+/);
  if (tokens.length === 3 && tokens.every((t) => NUM_RE.test(t))) {
    const x = Number(tokens[0]);
    const y = Number(tokens[1]);
    const z = Number(tokens[2]);
    const len = Math.hypot(x, y, z);
    if (Number.isFinite(len) && len > 1e-9) {
      return [cleanZero(x / len), cleanZero(y / len), cleanZero(z / len)];
    }
  }
  return null;
}

function splitPartList(raw) {
  const s = String(raw || '').trim();
  if (!s) return [];
  const seen = new Set();
  const out = [];
  for (const tok of s.split(/\s+/)) {
    if (tok && !seen.has(tok)) {
      seen.add(tok);
      out.push(tok);
    }
  }
  return out;
}

export function parseInsertionCsv(input) {
  const { header, rows: rawRows } = parseCsvRows(input);
  const idxKind = header.indexOf('Kind');
  const idxPart = header.indexOf('Part');
  const idxLoad = header.indexOf('Load_from');
  const idxElbow = header.indexOf('Elbow_deg');
  const idxBlocked = header.indexOf('Blocked_by_if_closed');
  const idxStraight = header.indexOf('Straight_key_blockers');
  const idxStage = header.indexOf('Stage');

  if (idxKind < 0 || idxPart < 0 || idxLoad < 0) {
    return emptyInsertion();
  }

  const rows = [];
  const grouped = new Map();

  for (const row of rawRows) {
    if (row.length < 3) continue;
    const kind = String(row[idxKind] || '').trim();
    const part = String(row[idxPart] || '').trim();
    const loadFrom = String(row[idxLoad] || '').trim();
    if (!part || !loadFrom) continue;

    const axis = parseLoadFromAxis(loadFrom);
    const elbowRaw = idxElbow >= 0 && idxElbow < row.length ? row[idxElbow] : '';
    const elbowDeg = NUM_RE.test(elbowRaw) ? cleanZero(Number(elbowRaw)) : 0;
    const blockedByIfClosed = idxBlocked >= 0 && idxBlocked < row.length ? splitPartList(row[idxBlocked]) : [];
    const straightKeyBlockers = idxStraight >= 0 && idxStraight < row.length ? splitPartList(row[idxStraight]) : [];
    const stage = idxStage >= 0 && idxStage < row.length ? String(row[idxStage] || '').trim() : '';

    const entry = {
      kind,
      part,
      loadFrom,
      axis,
      elbowDeg,
      blockedByIfClosed,
      straightKeyBlockers,
      stage,
    };
    rows.push(entry);
    if (!grouped.has(part)) grouped.set(part, []);
    grouped.get(part).push(entry);
  }

  if (rows.length === 0) {
    return emptyInsertion();
  }

  const byPart = {};
  for (const [part, list] of grouped) {
    const sorted = [...list].sort((a, b) => kindRank(a.kind) - kindRank(b.kind));
    const primary = { ...sorted[0] };
    if (sorted.length > 1) {
      primary.extraRows = sorted.slice(1).map((r) => ({
        kind: r.kind,
        loadFrom: r.loadFrom,
        axis: r.axis,
        elbowDeg: r.elbowDeg,
        blockedByIfClosed: r.blockedByIfClosed,
        straightKeyBlockers: r.straightKeyBlockers,
        stage: r.stage,
      }));
    }
    byPart[part] = primary;
  }

  return {
    available: true,
    rows,
    byPart,
    revision: digest(input),
  };
}

// Read tests/insertion.csv for a model directory, enforcing workspace containment.
// Returns an empty result for non-R8 models, single files, STEP files, symlinks, or outside paths.
export async function readInsertionData(entry, workspace) {
  if (!entry || entry.kind !== 'dir' || !entry.path) return emptyInsertion();

  let root;
  let folder;
  try {
    root = await realpath(workspace);
    folder = await realpath(entry.path);
  } catch {
    return emptyInsertion();
  }

  const candidates = isAssembly(folder) ? [folder, path.dirname(folder)] : [folder];
  for (const dir of candidates) {
    if (!isContainedIn(root, dir)) continue;
    const testsDir = path.join(dir, 'tests');
    let testsStat;
    try {
      testsStat = await lstat(testsDir);
      if (!testsStat.isDirectory()) continue;
      const realTests = await realpath(testsDir);
      if (!isContainedIn(root, realTests)) continue;
    } catch {
      continue;
    }

    const csvPath = path.join(testsDir, 'insertion.csv');
    const raw = await readSafeFile(csvPath);
    if (raw === null) continue;
    return parseInsertionCsv(raw);
  }

  return emptyInsertion();
}

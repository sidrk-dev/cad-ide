// Parses R8 verification outputs (interferences, sweep/strand contacts,
// fastener clearances, joint engagement/projection, and wrist clearances)
// into a structured report with staleness detection and workspace containment.
import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { apmSamples } from './kinematics.mjs';

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const isAssembly = (dir) => /^(mesh|meshes|assembly)$/i.test(path.basename(dir));

const MAX_FILE_BYTES = 16_000_000;
const NUM_RE = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/;
const NYLOCK_PITCH_MM = 25.4 / 32; // #8-32 pitch (0.79375 mm) from R8/nylock.py
const DECK_TIE_MIN_PROJ_MM = 2 * 1.27; // 2 pitches of 1/4-20 (2.54 mm) from R8/tests/joints.py
const ENGAGEMENT_TOL_MM = 0.51; // R8/tests/joints.py line 186

const SOURCE_FILES = [
  'common.txt',
  'touch.txt',
  'strand_contacts.txt',
  'clearance.csv',
  'joints.csv',
  'wrist_fit.csv',
];

const SEVERITY_RANK = { fail: 0, warn: 1, info: 2 };
const KIND_RANK = {
  interference: 0,
  sweep_contact: 1,
  strand_contact: 2,
  joint: 3,
  wrist_fit: 4,
  clearance: 5,
};

function fmtSigned(n, decimals = 3) {
  const abs = Math.abs(n).toFixed(decimals);
  if (n < 0) return `−${abs}`;
  if (n > 0) return `+${abs}`;
  return abs;
}

function roundTo(n, decimals = 4) {
  const f = 10 ** decimals;
  const r = Math.round(n * f) / f;
  return Object.is(r, -0) ? 0 : r;
}

// Lenient RFC-4180 CSV parser that tolerates CRLF, UTF-8 BOM, and truncated
// trailing lines (e.g. files half-written mid-build) without throwing.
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

  // If the file ended inside an open quote, drop the incomplete final line
  if (quoted && records.length > 0) {
    records.pop();
  }
  const header = records.shift() || [];
  return { header, rows: records, unclosed: quoted };
}

export function parseCommonTxt(input) {
  if (typeof input !== 'string') return { ok: false, findings: [], rowCount: 0 };
  const text = input.replace(/^\uFEFF/, '');
  const lines = text.split(/\r?\n/);
  const findings = [];
  let rowCount = 0;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const cols = line.split(/\s+/);
    if (cols.length !== 3) continue;
    const [partA, partB, volStr] = cols;
    if (!NUM_RE.test(volStr)) continue;
    const vol = Number(volStr);
    if (!Number.isFinite(vol)) continue;
    rowCount++;

    const absVol = Math.abs(vol);
    if (absVol > 1e-5) {
      const value = roundTo(absVol, 4);
      findings.push({
        id: `common:${partA}:${partB}:${findings.length}`,
        kind: 'interference',
        severity: 'fail',
        parts: [partA, partB],
        value,
        unit: 'mm³',
        source: 'common.txt',
        message: `Home interference between ${partA} and ${partB}: ${absVol.toFixed(2)} mm³ overlap`,
      });
    }
  }

  return { ok: rowCount > 0, findings, rowCount };
}

export function parseContactsTxt(input, options = {}) {
  const source = options.source || 'touch.txt';
  const isStrand = source === 'strand_contacts.txt' || options.kind === 'strand_contact';
  const kind = options.kind || (isStrand ? 'strand_contact' : 'sweep_contact');
  const ignoreCordPairs = options.ignoreCordPairs ?? isStrand;

  if (typeof input !== 'string') return { ok: false, findings: [], rowCount: 0 };
  const text = input.replace(/^\uFEFF/, '');
  const lines = text.split(/\r?\n/);
  const findings = [];
  let nonEmptyLines = 0;
  let rowCount = 0;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    nonEmptyLines++;
    const cols = line.split(/\s+/);
    if (cols.length !== 6) continue;
    const [partA, partB, qStr, fStr, wStr, sideStr] = cols;
    if (!NUM_RE.test(qStr) || !NUM_RE.test(fStr) || !NUM_RE.test(wStr) || !NUM_RE.test(sideStr)) {
      continue;
    }
    const q = Number(qStr);
    const f = Number(fStr);
    const w = Number(wStr);
    const side = Number(sideStr);
    if (!Number.isFinite(q) || !Number.isFinite(f) || !Number.isFinite(w) || !Number.isFinite(side)) {
      continue;
    }
    rowCount++;

    if (ignoreCordPairs && partA.startsWith('Cord') && partB.startsWith('Cord')) continue;
    if (q === 0 && f === 0 && w === 0 && side === 0) continue;

    const label = isStrand ? 'Strand contact' : 'Sweep contact';
    findings.push({
      id: `${kind}:${partA}:${partB}:${q},${f},${w},${side}:${findings.length}`,
      kind,
      severity: 'fail',
      parts: [partA, partB],
      value: null,
      unit: '',
      pose: { q, f, w, side },
      source,
      message: `${label} between ${partA} and ${partB} at q=${q}°, f=${f}°, w=${w}°, side=${side}°`,
    });
  }

  // Empty strand_contacts.txt / touch.txt means zero contacts; non-empty garbage is unparsed.
  const ok = nonEmptyLines === 0 || rowCount > 0;
  return { ok, findings, rowCount };
}

export function parseClearanceCsv(input) {
  const { header, rows, unclosed } = parseCsvRows(input);
  const idxFastener = header.indexOf('Fastener');
  const idxThread = header.indexOf('Thread');
  const idxPrint = header.indexOf('Print');
  const idxInscribed = header.indexOf('Inscribed_dia_mm');
  const idxTarget = header.indexOf('Target_mm');

  if (idxFastener < 0 || idxThread < 0 || idxPrint < 0 || idxInscribed < 0 || idxTarget < 0) {
    return { ok: false, findings: [], rowCount: 0 };
  }

  const findings = [];
  let rowCount = 0;

  for (const row of rows) {
    if (row.length < header.length) continue;
    const fastener = row[idxFastener];
    const thread = row[idxThread];
    const printPart = row[idxPrint];
    const insStr = row[idxInscribed];
    const tgtStr = row[idxTarget];
    if (!fastener || !printPart || !NUM_RE.test(insStr) || !NUM_RE.test(tgtStr)) continue;
    const inscribed = Number(insStr);
    const target = Number(tgtStr);
    if (!Number.isFinite(inscribed) || !Number.isFinite(target)) continue;
    rowCount++;

    const margin = roundTo(inscribed - target, 4);
    let severity = null;
    // clearance.py already allows -0.06 mm for the viewer tessellation chord error, and every
    // passing hole sits within it (margins -0.01..-0.06), so anything else is noise: fail-only.
    if (margin < -0.06) severity = 'fail';
    if (!severity) continue;

    const label = 'Undersize clearance';
    findings.push({
      id: `clearance:${fastener}:${printPart}:${findings.length}`,
      kind: 'clearance',
      severity,
      parts: [fastener, printPart],
      value: margin,
      unit: 'mm',
      source: 'clearance.csv',
      message: `${label} for ${fastener} (${thread}) in ${printPart}: inscribed Ø${inscribed.toFixed(3)} mm vs target Ø${target.toFixed(3)} mm (margin ${fmtSigned(margin, 3)} mm)`,
    });
  }

  const ok = (!unclosed || rowCount > 0) && (rows.length === 0 || rowCount > 0);
  return { ok, findings, rowCount };
}

export function parseJointsCsv(csvInput, jointsJsonInput = null) {
  const { header, rows, unclosed } = parseCsvRows(csvInput);
  const idxFastener = header.indexOf('Fastener');
  const idxThread = header.indexOf('Thread');
  const idxReceiver = header.indexOf('Receiver');
  const idxMeasurement = header.indexOf('Measurement');
  const idxMm = header.indexOf('mm');

  if (idxFastener < 0 || idxThread < 0 || idxReceiver < 0 || idxMeasurement < 0 || idxMm < 0) {
    return { ok: false, findings: [], rowCount: 0 };
  }

  let specMap = null;
  if (jointsJsonInput && typeof jointsJsonInput === 'object') {
    specMap = jointsJsonInput;
  } else if (typeof jointsJsonInput === 'string' && jointsJsonInput.trim()) {
    try {
      const parsed = JSON.parse(jointsJsonInput);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) specMap = parsed;
    } catch {
      specMap = null;
    }
  }

  const findings = [];
  let rowCount = 0;

  for (const row of rows) {
    if (row.length < header.length) continue;
    const fastener = row[idxFastener];
    const thread = row[idxThread];
    const receiver = row[idxReceiver];
    const measurement = row[idxMeasurement];
    const mmStr = row[idxMm];
    if (!fastener || !receiver || !measurement || !NUM_RE.test(mmStr)) continue;
    const mm = Number(mmStr);
    if (!Number.isFinite(mm)) continue;
    rowCount++;

    const spec = specMap?.[fastener];
    const reqEng = Array.isArray(spec) ? Number(spec[2]) : NaN;
    const hasReqEng = Number.isFinite(reqEng) && reqEng > 0;

    if (receiver.toLowerCase() === 'none') {
      const value = hasReqEng ? roundTo(mm - reqEng, 3) : roundTo(mm, 3);
      const detail = hasReqEng
        ? `${mm.toFixed(2)} / ${reqEng.toFixed(2)} mm engaged`
        : `${mm.toFixed(2)} mm engaged`;
      findings.push({
        id: `joint:missing:${fastener}:${findings.length}`,
        kind: 'joint',
        severity: 'fail',
        parts: [fastener],
        value,
        unit: 'mm',
        source: 'joints.csv',
        message: `Missing threaded receiver ('none') for ${fastener} (${thread}): ${detail}`,
      });
      continue;
    }

    if (measurement === 'engagement') {
      if (hasReqEng && mm < reqEng - ENGAGEMENT_TOL_MM) {
        const margin = roundTo(mm - reqEng, 3);
        findings.push({
          id: `joint:eng:${fastener}:${receiver}:${findings.length}`,
          kind: 'joint',
          severity: 'fail',
          parts: [fastener, receiver],
          value: margin,
          unit: 'mm',
          source: 'joints.csv',
          message: `Under-engaged thread for ${fastener} (${thread}) in ${receiver}: ${mm.toFixed(2)} / ${reqEng.toFixed(2)} mm (margin ${fmtSigned(margin, 2)} mm)`,
        });
      } else if (!hasReqEng && mm <= 0) {
        findings.push({
          id: `joint:eng:${fastener}:${receiver}:${findings.length}`,
          kind: 'joint',
          severity: 'fail',
          parts: [fastener, receiver],
          value: roundTo(mm, 3),
          unit: 'mm',
          source: 'joints.csv',
          message: `Zero thread engagement for ${fastener} (${thread}) in ${receiver}`,
        });
      }
    } else if (measurement === 'projection') {
      const targetProj = thread === '1/4-20' ? DECK_TIE_MIN_PROJ_MM : NYLOCK_PITCH_MM;
      if (mm < targetProj - 0.001) {
        const margin = roundTo(mm - targetProj, 3);
        findings.push({
          id: `joint:proj:${fastener}:${receiver}:${findings.length}`,
          kind: 'joint',
          severity: 'fail',
          parts: [fastener, receiver],
          value: margin,
          unit: 'mm',
          source: 'joints.csv',
          message: `Insufficient thread projection for ${fastener} (${thread}) past ${receiver}: ${mm.toFixed(3)} mm (min ${targetProj.toFixed(3)} mm)`,
        });
      }
    }
  }

  const ok = (!unclosed || rowCount > 0) && (rows.length === 0 || rowCount > 0);
  return { ok, findings, rowCount };
}

export function parseWristFitCsv(input) {
  const { header, rows, unclosed } = parseCsvRows(input);
  const idxMoving = header.indexOf('Moving');
  const idxClosest = header.indexOf('Closest_part');
  const idxAngle = header.indexOf('Angle_deg');
  const idxMin = header.indexOf('Minimum_mm');
  const idxReq = header.indexOf('Required_mm');

  if (idxMoving < 0 || idxClosest < 0 || idxAngle < 0 || idxMin < 0 || idxReq < 0) {
    return { ok: false, findings: [], rowCount: 0 };
  }

  const findings = [];
  let rowCount = 0;

  for (const row of rows) {
    if (row.length < header.length) continue;
    const moving = row[idxMoving];
    const closest = row[idxClosest];
    const angleStr = row[idxAngle];
    const minStr = row[idxMin];
    const reqStr = row[idxReq];
    if (!moving || !closest || !NUM_RE.test(angleStr) || !NUM_RE.test(minStr) || !NUM_RE.test(reqStr)) {
      continue;
    }
    const angle = Number(angleStr);
    const minimum = Number(minStr);
    const required = Number(reqStr);
    if (!Number.isFinite(angle) || !Number.isFinite(minimum) || !Number.isFinite(required)) {
      continue;
    }
    rowCount++;

    const margin = roundTo(minimum - required, 4);
    let severity = null;
    if (margin < 0) severity = 'fail';
    else if (margin < 0.3) severity = 'warn';
    if (!severity) continue;

    const cleanAngle = Object.is(angle, -0) ? 0 : angle;
    const label = severity === 'fail' ? 'Wrist clearance violation' : 'Tight wrist clearance';
    findings.push({
      id: `wrist_fit:${moving}:${closest}:${cleanAngle}:${findings.length}`,
      kind: 'wrist_fit',
      severity,
      parts: [moving, closest],
      value: margin,
      unit: 'mm',
      pose: { angle: cleanAngle },
      source: 'wrist_fit.csv',
      message: `${label} between ${moving} and ${closest} at ${cleanAngle}°: min ${minimum.toFixed(3)} mm vs required ${required.toFixed(3)} mm (margin ${fmtSigned(margin, 3)} mm)`,
    });
  }

  const ok = (!unclosed || rowCount > 0) && (rows.length === 0 || rowCount > 0);
  return { ok, findings, rowCount };
}

function isContainedIn(root, target) {
  const rel = path.relative(root, target);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

async function readSafeFile(dir, name) {
  const target = path.join(dir, name);
  try {
    const stat = await lstat(target);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) {
      return { status: 'unparsed', mtime: null, content: null };
    }
    const content = await readFile(target, 'utf8');
    return { status: 'ok', mtime: stat.mtimeMs, content };
  } catch (error) {
    if (error.code === 'ENOENT') return { status: 'missing', mtime: null, content: null };
    return { status: 'unparsed', mtime: null, content: null };
  }
}

async function getNewestStlMtime(meshDir) {
  let newest = null;
  try {
    const entries = await readdir(meshDir, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.name.toLowerCase().endsWith('.stl')) continue;
      try {
        const st = await lstat(path.join(meshDir, ent.name));
        if (st.isFile() && (newest === null || st.mtimeMs > newest)) {
          newest = st.mtimeMs;
        }
      } catch {}
    }
  } catch {}
  return newest;
}

function compareFindings(a, b) {
  const sr = (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9);
  if (sr !== 0) return sr;
  const kr = (KIND_RANK[a.kind] ?? 9) - (KIND_RANK[b.kind] ?? 9);
  if (kr !== 0) return kr;
  // Worst magnitude first: largest overlap volume for interferences, most negative margin for mm checks
  if (a.kind === 'interference' && typeof a.value === 'number' && typeof b.value === 'number') {
    if (b.value !== a.value) return b.value - a.value;
  } else if (typeof a.value === 'number' && typeof b.value === 'number') {
    if (a.value !== b.value) return a.value - b.value;
  }
  return a.id.localeCompare(b.id);
}

function emptyReport() {
  const sources = SOURCE_FILES.map((file) => ({ file, status: 'missing', mtime: null, count: 0 }));
  const findings = [];
  const summary = { fail: 0, warn: 0 };
  return {
    sources,
    findings,
    summary,
    newestMeshMtime: null,
    revision: digest(JSON.stringify([sources, findings])),
  };
}

export async function findVerificationDir(modelEntry, workspaceRoot) {
  if (!modelEntry || modelEntry.kind !== 'dir') return null;
  try {
    const root = await realpath(workspaceRoot);
    const folder = await realpath(modelEntry.path);
    if (!isContainedIn(root, folder)) return null;
    const candidates = isAssembly(folder) ? [folder, path.dirname(folder)] : [folder];
    for (const dir of candidates) {
      if (!isContainedIn(root, dir)) continue;
      const testsDir = path.join(dir, 'tests');
      try {
        const st = await lstat(testsDir);
        if (!st.isDirectory()) continue;
        const realTests = await realpath(testsDir);
        if (!isContainedIn(root, realTests)) continue;
        return { testsDir: realTests, meshDir: folder };
      } catch {}
    }
    return null;
  } catch {
    return null;
  }
}

// Keep one replayable example per cause. The Pose tab shows the full
// list of pairs for every sampled wrist, elbow and shoulder combination.
function parseApmReport(content) {
  const raw = JSON.parse(content);
  const grid = apmSamples(content, raw.model);
  if (!grid || !raw.rows.length) return {ok: false};
  const byCause = new Map();
  for (const [q, f, pitch, side, , pairs] of raw.rows) {
    const seen = new Set();
    for (const [a, b] of pairs) {
      const cable = /[+-]$/.test(a);
      const key = cable ? 'Cable' : b === 'Worktop' ? 'Worktop' :
          a.startsWith('Check') || b.startsWith('Check') ? 'Tool' : 'Arm';
      if (seen.has(key)) continue;
      seen.add(key);
      if (!byCause.has(key)) byCause.set(key, {
        id: 'apm:' + key, kind: cable ? 'strand_contact' : 'sweep_contact',
        severity: 'warn', parts: [a, b], source: 'apm_motion.json',
        pose: {q, f, w: q+f+pitch, side}, value: null, unit: '', times: 0,
      });
      byCause.get(key).times++;
    }
  }
  const findings = Array.from(byCause, ([key, item]) => ({
    ...item, message: key + ' contact in ' + item.times +
      (item.times === 1 ? ' sampled pose' : ' sampled poses') + ' · example ' + item.parts.join(' × '),
  }));
  return {ok: true, findings};
}

export async function readVerificationReport(modelEntry, workspaceRoot) {
  const located = await findVerificationDir(modelEntry, workspaceRoot);
  if (!located) return emptyReport();

  const { testsDir, meshDir } = located;
  const [
    newestMeshMtime,
    commonFile,
    touchFile,
    strandFile,
    clearanceFile,
    jointsCsvFile,
    jointsJsonFile,
    wristFitFile,
    apmFile,
  ] = await Promise.all([
    getNewestStlMtime(meshDir),
    readSafeFile(testsDir, 'common.txt'),
    readSafeFile(testsDir, 'touch.txt'),
    readSafeFile(testsDir, 'strand_contacts.txt'),
    readSafeFile(testsDir, 'clearance.csv'),
    readSafeFile(testsDir, 'joints.csv'),
    readSafeFile(testsDir, 'joints.json'),
    readSafeFile(testsDir, 'wrist_fit.csv'),
    readSafeFile(testsDir, 'apm_motion.json'),
  ]);

  const sources = [];
  const findings = [];

  function record(file, raw, parseFn) {
    if (raw.status !== 'ok') {
      sources.push({ file, status: raw.status, mtime: raw.mtime, count: 0 });
      return;
    }
    let parsed;
    try {
      parsed = parseFn(raw.content);
    } catch {
      sources.push({ file, status: 'unparsed', mtime: raw.mtime, count: 0 });
      return;
    }
    if (!parsed || !parsed.ok) {
      sources.push({ file, status: 'unparsed', mtime: raw.mtime, count: 0 });
      return;
    }
    const stale = newestMeshMtime !== null && raw.mtime !== null && raw.mtime < newestMeshMtime;
    sources.push({
      file,
      status: stale ? 'stale' : 'ok',
      mtime: raw.mtime,
      count: parsed.findings.length,
    });
    findings.push(...parsed.findings);
  }

  record('common.txt', commonFile, (txt) => parseCommonTxt(txt));
  record('touch.txt', touchFile, (txt) => parseContactsTxt(txt, { source: 'touch.txt', ignoreCordPairs: false }));
  if (apmFile.status === 'ok') {
    record('apm_motion.json', apmFile, parseApmReport);
  } else {
    record('strand_contacts.txt', strandFile, (txt) => parseContactsTxt(txt, { source: 'strand_contacts.txt', ignoreCordPairs: true }));
    record('wrist_fit.csv', wristFitFile, (txt) => parseWristFitCsv(txt));
  }
  record('clearance.csv', clearanceFile, (txt) => parseClearanceCsv(txt));
  record('joints.csv', jointsCsvFile, (txt) => parseJointsCsv(txt, jointsJsonFile.status === 'ok' ? jointsJsonFile.content : null));

  findings.sort(compareFindings);

  let fail = 0;
  let warn = 0;
  for (const f of findings) {
    if (f.severity === 'fail') fail++;
    else if (f.severity === 'warn') warn++;
  }

  const summary = { fail, warn };
  const revision = digest(JSON.stringify([sources, findings]));
  return { sources, findings, summary, newestMeshMtime, revision };
}

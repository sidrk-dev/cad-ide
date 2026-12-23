// Shop rules for a flat pattern: holes near bends, short flanges, channels the
// press cannot reach into, and flats developed with the wrong bend data.
// Values come from lib/data/shop-<id>.json, or from design/shops/<id>.json in
// the project. Missing data gives `skipped`; it never gives `pass`.
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MM_PER_IN = 25.4;
const DATA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'data');
const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const DEFAULT_SHOP = 'sendcutsend';

// Our own matching tolerances, not shop limits: half of the last published digit.
const LENGTH_TOL_MM = 0.0005 * MM_PER_IN;
const K_TOL = 0.005;
// Arcs in the flat are sampled to 0.05 mm, so a relief can miss a bend end by that much.
const TOUCH_MM = 0.06;
const EPS = 1e-6;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isPoint = (p) => Array.isArray(p) && p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]);
const round = (v) => Math.round(v * 1000) / 1000;
const normalise = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
const positive = (v) => Number.isFinite(v) && v > 0;

function isContained(baseDir, candidate) {
  const rel = path.relative(baseDir, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function readProjectShop(rootDir, id) {
  if (!rootDir) return null;
  const rootReal = realpathSync(path.resolve(rootDir));
  let real;
  try {
    real = realpathSync(path.join(rootReal, 'design', 'shops', `${id}.json`));
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
    throw err;
  }
  if (!isContained(rootReal, real)) throw new Error(`design/shops/${id}.json is outside the project`);
  return readFileSync(real, 'utf8');
}

function readBuiltIn(id) {
  try {
    return readFileSync(path.join(DATA_DIR, `shop-${id}.json`), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

function parseShop(text, id, label) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new Error(`${label} is not valid JSON: ${err.message}`);
  }
  if (!isObject(data) || !Array.isArray(data.rows)) throw new Error(`${label} needs a "rows" list`);
  if (data.id !== undefined && data.id !== id) throw new Error(`${label} has id "${data.id}", expected "${id}"`);
  for (const key of ['source', 'readOn']) {
    if (typeof data[key] !== 'string' || !data[key].trim()) throw new Error(`${label} needs "${key}"`);
  }
  if (data.rules !== undefined && !isObject(data.rules)) throw new Error(`${label}: "rules" must be an object`);
  const seen = new Set();
  data.rows.forEach((row, i) => {
    if (!isObject(row) || typeof row.material !== 'string' || !normalise(row.material) || !positive(row.thicknessIn)) {
      throw new Error(`${label}: row ${i + 1} needs "material" and a positive "thicknessIn"`);
    }
    const key = `${normalise(row.material)}@${row.thicknessIn}`;
    if (seen.has(key)) throw new Error(`${label} lists ${row.material} ${row.thicknessIn} in twice`);
    seen.add(key);
  });
  return { ...data, id };
}

/** A project file overrides the built-in table. A broken file throws; it is never ignored. */
export function loadShop(rootDir, id = DEFAULT_SHOP) {
  if (typeof id !== 'string' || !SAFE_ID_RE.test(id)) throw new Error('Invalid shop id');
  const project = readProjectShop(rootDir, id);
  if (project !== null) return parseShop(project, id, `design/shops/${id}.json`);
  const builtIn = readBuiltIn(id);
  if (builtIn === null) throw new Error(`Unknown shop "${id}": add design/shops/${id}.json`);
  return parseShop(builtIn, id, `built-in shop "${id}"`);
}

/** Returns { row, reason }: the row for a material and thickness, or why there is none. */
export function findShopRow(shop, material, thicknessMm) {
  if (typeof material !== 'string' || !normalise(material)) return { row: null, reason: 'the sheet has no material' };
  if (!positive(thicknessMm)) return { row: null, reason: 'the sheet has no thickness' };
  const wanted = normalise(material);
  const named = (r) => [r.material, r.catalogName].some((n) => typeof n === 'string' && normalise(n) === wanted);
  const near = (r) => Math.abs(r.thicknessIn * MM_PER_IN - thicknessMm) <= LENGTH_TOL_MM;
  const rows = (Array.isArray(shop?.rows) ? shop.rows : []).filter(named);
  const row = rows.find(near);
  if (row) return { row, reason: null };
  const shopName = shop?.name || shop?.id || 'the shop';
  const excluded = (Array.isArray(shop?.excluded) ? shop.excluded : []).find((r) => named(r) && near(r));
  if (excluded) return { row: null, reason: `${shopName}: ${excluded.reason}` };
  if (rows.length) {
    const sizes = rows.map((r) => round(r.thicknessIn * MM_PER_IN)).join(', ');
    return { row: null, reason: `${shopName} has no bend data for ${material} at ${thicknessMm} mm; it has ${sizes} mm` };
  }
  const names = [...new Set((shop?.rows || []).map((r) => r.material))].join(', ');
  return { row: null, reason: `${shopName} has no bend data for "${material}"; it has ${names || 'no materials'}` };
}

/** The shop row and its bend data in mm, or null values with a reason. */
export function bendDataFor(shop, material, thicknessMm) {
  const { row, reason } = findShopRow(shop, material, thicknessMm);
  if (!row) return { row: null, bendRadiusMm: null, kFactor: null, thicknessMm, reason };
  if (!positive(row.bendRadiusIn) || !positive(row.kFactor)) {
    return { row: null, bendRadiusMm: null, kFactor: null, thicknessMm, reason: 'the shop row has no bend radius or K factor' };
  }
  const mm = (inches) => Number((inches * MM_PER_IN).toFixed(6));
  return { row, bendRadiusMm: mm(row.bendRadiusIn), kFactor: row.kFactor, thicknessMm: mm(row.thicknessIn), reason: null };
}

function flatProblem(sheet) {
  const flat = sheet.flat;
  if (!isObject(flat)) return 'the sheet has no flat pattern';
  for (const key of ['outline', 'cutouts', 'holes', 'bends', 'flanges']) {
    if (!Array.isArray(flat[key])) return `the flat pattern has no ${key} list`;
  }
  if (flat.outline.length < 3 || !flat.outline.every(isPoint)) return 'the outline is not a list of points';
  if (!flat.cutouts.every((c) => Array.isArray(c) && c.length >= 3 && c.every(isPoint))) return 'a cutout is not a list of points';
  if (!flat.holes.every((h) => isObject(h) && isPoint([h.x, h.y]) && positive(h.diaMm))) return 'a hole has no usable centre or diameter';
  const ids = new Set();
  for (const b of flat.bends) {
    if (!isObject(b) || !Array.isArray(b.line) || b.line.length !== 2 || !b.line.every(isPoint)
      || distance(b.line[0], b.line[1]) < EPS) return 'a bend has no usable line';
    if (!Number.isFinite(b.angleDeg) || !positive(b.insideRadiusMm) || typeof b.up !== 'boolean') return `bend ${b.id} has no usable angle, radius or direction`;
    if (b.id === undefined || ids.has(b.id)) return 'bend ids are missing or repeated';
    ids.add(b.id);
  }
  for (const f of flat.flanges) {
    if (!isObject(f) || !Number.isFinite(f.lengthMm) || f.lengthMm < 0 || !ids.has(f.bendId)) return 'a flange has no usable length or bend';
    // Optional: the shortest place along the bend, and the length at equal steps along it.
    if (f.minLengthMm !== undefined && !(Number.isFinite(f.minLengthMm) && f.minLengthMm >= 0)) return `flange ${f.id} has no usable shortest length`;
    if (f.lengthsMm !== undefined && !(Array.isArray(f.lengthsMm) && f.lengthsMm.length
      && f.lengthsMm.every((v) => Number.isFinite(v) && v >= 0))) return `flange ${f.id} has no usable list of lengths`;
  }
  if (flat.bends.length && !flat.flanges.length) return 'the part has bends but no flange lengths';
  if (flat.bends.length && !positive(sheet.kFactor)) return 'the part has bends but no K factor';
  return null;
}

function distance(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}

function pointToSegment(p, [a, b]) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  const t = len2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2)) : 0;
  return distance(p, [a[0] + t * dx, a[1] + t * dy]);
}

const edges = (loop) => loop.map((p, i) => [p, loop[(i + 1) % loop.length]]);
const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);

function segmentGap(s, t) {
  const crossing = cross(t[0], t[1], s[0]) * cross(t[0], t[1], s[1]) < 0
    && cross(s[0], s[1], t[0]) * cross(s[0], s[1], t[1]) < 0;
  if (crossing) return { gap: 0, at: s[0] };
  return [[s[0], t], [s[1], t], [t[0], s], [t[1], s]]
    .map(([p, seg]) => ({ gap: pointToSegment(p, seg), at: p }))
    .reduce((best, c) => (c.gap < best.gap ? c : best));
}

// Both kinds of cut feature: gap to a bend line, and whether a bend ends on it.
function cutFeatures(flat) {
  const holes = flat.holes.map((h, i) => ({
    label: `hole ${h.id ?? i + 1}`,
    gapTo: (line) => ({ gap: pointToSegment([h.x, h.y], line) - h.diaMm / 2, at: [h.x, h.y] }),
    touches: (p) => distance(p, [h.x, h.y]) <= h.diaMm / 2 + TOUCH_MM,
  }));
  const isListedHole = (loop) => {
    const xs = loop.map((p) => p[0]);
    const ys = loop.map((p) => p[1]);
    const box = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    return flat.holes.some((h) => distance([(box[0] + box[2]) / 2, (box[1] + box[3]) / 2], [h.x, h.y]) < 0.1
      && Math.abs(box[2] - box[0] - h.diaMm) < 0.15 && Math.abs(box[3] - box[1] - h.diaMm) < 0.15);
  };
  const cutouts = flat.cutouts.map((loop, i) => ({ loop, label: `cutout ${i + 1}` }))
    .filter(({ loop }) => !isListedHole(loop))
    .map(({ loop, label }) => ({
      label,
      gapTo: (line) => edges(loop).map((e) => segmentGap(e, line)).reduce((a, b) => (b.gap < a.gap ? b : a)),
      touches: (p) => edges(loop).some((e) => pointToSegment(p, e) <= TOUCH_MM),
    }));
  return [...holes, ...cutouts];
}

function frame(line) {
  const len = distance(line[0], line[1]);
  const u = [(line[1][0] - line[0][0]) / len, (line[1][1] - line[0][1]) / len];
  return { len, local: (p) => {
    const d = [p[0] - line[0][0], p[1] - line[0][1]];
    return [d[0] * u[0] + d[1] * u[1], -d[0] * u[1] + d[1] * u[0]];
  } };
}

const midpoint = ([a, b]) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];

// Parallel bends that share some length along the bend: the gap between them, else null.
function parallelGap(a, b) {
  const f = frame(a.line);
  const [p, q] = b.line.map(f.local);
  if (Math.abs(p[1] - q[1]) > 1e-3 * Math.abs(p[0] - q[0])) return null;
  if (Math.max(p[0], q[0]) <= EPS || Math.min(p[0], q[0]) >= f.len - EPS) return null;
  return (p[1] + q[1]) / 2;
}

// Does the outline run over the die, away from the ends of the bend?
function outlineOverDie(outline, line, half) {
  const f = frame(line);
  for (const [a, b] of edges(outline)) {
    const p = f.local(a);
    const q = f.local(b);
    let lo = 0;
    let hi = 1;
    for (const [from, to, min, max] of [[p[0], q[0], TOUCH_MM, f.len - TOUCH_MM], [p[1], q[1], -half + EPS, half - EPS]]) {
      const d = to - from;
      if (Math.abs(d) < EPS) {
        if (from <= min || from >= max) hi = -1;
        continue;
      }
      lo = Math.max(lo, Math.min((min - from) / d, (max - from) / d));
      hi = Math.min(hi, Math.max((min - from) / d, (max - from) / d));
    }
    if ((hi - lo) * distance(p, q) > TOUCH_MM) {
      const t = (lo + hi) / 2;
      return [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
    }
  }
  return null;
}

/**
 * Where the part goes on past the end of a bend, at a level that the die presses, or null. A wall that is
 * wider than its bend needs a relief there. `clear` is how far from the bend line a relief must reach;
 * a deeper cut counts as one only when the outline comes back beside it.
 */
function widerThanBend(outline, line, half, clear) {
  const f = frame(line);
  const points = outline.map(f.local);
  for (const [i, p] of points.entries()) {
    const past = p[0] < f.len / 2 ? (q) => -q[0] : (q) => q[0] - f.len;
    if (Math.abs(past(p)) > TOUCH_MM || Math.abs(p[1]) >= half - EPS) continue; // not the corner at a bend's end
    for (const step of [1, -1]) {
      const at = (n) => (i + n * step + 2 * points.length) % points.length;
      const q = points[at(1)];
      if (past(q) <= TOUCH_MM || Math.abs(q[1] - p[1]) >= past(q)) continue; // not away along the bend
      const back = points[at(2)];
      const isRelief = Math.abs(p[1]) >= clear - EPS && Math.abs(back[1]) < Math.abs(q[1]) - EPS;
      if (!isRelief) return outline[i];
    }
  }
  return null;
}

/**
 * evaluateSheetRules(sheet, shop) -> { status: 'pass'|'check'|'fail'|'skipped', findings, reason }.
 * A failure outranks missing data. "check" means that only warnings are left: ask the shop before cutting.
 * With `warningsBlock`, a setting of the project, each warning is a failure.
 */
export function evaluateSheetRules(sheet, shop, { warningsBlock = false } = {}) {
  const findings = [];
  const missing = [];
  const name = isObject(sheet) && typeof sheet.name === 'string' ? sheet.name : 'sheet';
  const rules = isObject(shop?.rules) ? shop.rules : loadShop(null, DEFAULT_SHOP).rules;

  const add = (severity, rule, message, extra = {}) => {
    const { measured = null, limit = null, unit = null, at = null, source = null } = extra;
    findings.push({
      id: `${name}:${rule}:${findings.length + 1}`, severity, rule, partIds: [name], message,
      measured: Number.isFinite(measured) ? round(measured) : null,
      limit: Number.isFinite(limit) ? round(limit) : null,
      unit, at, source,
    });
  };
  const finish = () => {
    if (warningsBlock) for (const f of findings) if (f.severity === 'warn') f.severity = 'fail';
    const failed = findings.some((f) => f.severity === 'fail');
    const warned = findings.some((f) => f.severity === 'warn');
    const reason = missing.length ? [...new Set(missing)].join('; ') : null;
    return { status: failed ? 'fail' : missing.length ? 'skipped' : warned ? 'check' : 'pass', findings, reason };
  };
  const skip = (reason) => { missing.push(reason); return finish(); };

  if (!isObject(sheet)) return skip('there is no sheet data');
  if (sheet.unfoldable === false) {
    add('fail', 'unfoldable', `Cannot be unfolded: ${sheet.reason || 'no reason given'}`, { source: rules.uniformSheet?.source });
    return finish();
  }
  const problem = flatProblem(sheet);
  if (problem) return skip(problem);
  const found = findShopRow(shop, sheet.material, sheet.thicknessMm);
  if (!found.row) return skip(found.reason);

  const { row } = found;
  const { flat } = sheet;
  // A value the rule needs, or null after recording that the rule could not run.
  const need = (value, label, rule) => {
    if (positive(value)) return value;
    missing.push(`${rule} not checked: no usable ${label} for ${row.material} at ${row.thicknessIn} in`);
    return null;
  };
  const inches = (key, rule) => {
    const value = need(row[key], key, rule);
    return value === null ? null : value * MM_PER_IN;
  };

  if (flat.holes.length) {
    const minHole = inches('minHoleIn', 'min-hole');
    const factor = rules.holeToThickness?.thicknessFactor;
    for (const h of flat.holes) {
      const at = [h.x, h.y];
      if (minHole !== null && h.diaMm < minHole - EPS) {
        add('fail', 'min-hole', `Hole ${h.id} is ${round(h.diaMm)} mm; the smallest cut is ${round(minHole)} mm`,
          { measured: h.diaMm, limit: minHole, unit: 'mm', at, source: rules.minHole?.source });
      } else if (positive(factor) && h.diaMm < factor * sheet.thicknessMm - EPS) {
        add('warn', 'hole-to-thickness', `Hole ${h.id} is under ${factor} of the sheet thickness`,
          { measured: h.diaMm, limit: factor * sheet.thicknessMm, unit: 'mm', at, source: rules.holeToThickness.source });
      }
    }
  }
  if (!flat.bends.length) return finish();

  const kShop = need(row.kFactor, 'kFactor', 'k-factor');
  if (kShop !== null && Math.abs(sheet.kFactor - kShop) > K_TOL) {
    add('fail', 'k-factor', `The flat was developed with K ${sheet.kFactor}; the shop uses ${kShop}, so the blank is the wrong size`,
      { measured: sheet.kFactor, limit: kShop, source: rules.bendSpec?.source });
  }
  const radiusShop = inches('bendRadiusIn', 'bend-radius');
  const dieFactor = need(rules.holeToBend?.dieFactor, 'dieFactor', 'hole-to-bend');
  const die = inches('dieIn', 'hole-to-bend');
  const half = die === null || dieFactor === null ? null : die * dieFactor;
  const features = cutFeatures(flat);

  for (const b of flat.bends) {
    const at = midpoint(b.line);
    if (radiusShop !== null && Math.abs(b.insideRadiusMm - radiusShop) > LENGTH_TOL_MM) {
      add('fail', 'bend-radius', `Bend ${b.id} has inside radius ${round(b.insideRadiusMm)} mm; the shop forms ${round(radiusShop)} mm`,
        { measured: b.insideRadiusMm, limit: radiusShop, unit: 'mm', at, source: rules.bendSpec?.source });
    }
    const angle = Math.abs(b.angleDeg);
    const { minBendAngleDeg: least, maxBendAngleDeg: most } = row;
    if (positive(least) && angle < least - EPS) {
      add('fail', 'bend-angle', `Bend ${b.id} is ${round(angle)} degrees; the shop's smallest is ${least}`,
        { measured: angle, limit: least, unit: 'deg', at, source: rules.bendAngle?.source });
    } else if (positive(most) && angle > most + EPS) {
      add('fail', 'bend-angle', `Bend ${b.id} is ${round(angle)} degrees; the shop's largest is ${most}`,
        { measured: angle, limit: most, unit: 'deg', at, source: rules.bendAngle?.source });
    }
    if (half === null) continue;

    for (const feature of features) {
      const { gap, at: where } = feature.gapTo(b.line);
      if (gap >= half - EPS) continue;
      const extra = { measured: gap, limit: half, unit: 'mm', at: where, source: rules.holeToBend.source };
      const ends = b.line.filter(feature.touches);
      // A cutout between two pieces of one bend is a hole in the bend, not a relief.
      const splits = flat.bends.some((other) => other !== b && other.line.some(feature.touches)
        && Math.abs(parallelOffset(b, other)) < TOUCH_MM);
      if (ends.length && !splits) {
        add('warn', 'relief-at-bend', `${cap(feature.label)} meets the end of bend ${b.id}. Fine for a bend relief or a window; anything else there will distort`, extra);
      } else {
        add('fail', 'hole-to-bend', `${cap(feature.label)} is ${round(gap)} mm from bend ${b.id}; the die reaches ${round(half)} mm`, extra);
      }
    }
    const edge = outlineOverDie(flat.outline, b.line, half);
    if (edge) {
      add('warn', 'edge-near-bend', `The outline runs within ${round(half)} mm of bend ${b.id} and will distort there`,
        { limit: half, unit: 'mm', at: edge, source: rules.holeToBend.source });
    }
    const developed = ((angle * Math.PI) / 180) * (b.insideRadiusMm + sheet.kFactor * sheet.thicknessMm);
    const wider = widerThanBend(flat.outline, b.line, half, developed / 2 + sheet.thicknessMm);
    if (wider) {
      add('warn', 'wider-than-bend', `The part is wider than bend ${b.id} where the die presses, and has no relief there, so it will tear or distort. Cut a relief at the end of the bend that reaches ${round(developed / 2 + sheet.thicknessMm)} mm past the bend line`,
        { limit: half, unit: 'mm', at: wider, source: rules.holeToBend.source });
    }
  }

  // Sheet flanges start at the tangent line. The shop measures from the bend
  // line, which is half the developed bend further back.
  const bendById = new Map(flat.bends.map((b) => [b.id, b]));
  const halfBend = (f) => {
    const b = bendById.get(f.bendId);
    const developed = (Math.abs(b.angleDeg) * Math.PI / 180) * (b.insideRadiusMm + sheet.kFactor * sheet.thicknessMm);
    return developed / 2;
  };
  const minFlange = inches('minFlangeIn', 'min-flange');

  // Long enough somewhere, short elsewhere: the shop asks for about half the
  // bend to be held, and says the short part will distort.
  const checkSupport = (f, inBend, limit) => {
    const minShare = need(rules.flangeSupport?.minShare, 'minShare', 'flange-support');
    if (minShare === null) return;
    if (!f.lengthsMm) {
      missing.push(`flange-support not checked: flange ${f.id} is short in places, and the sheet does not say over how much of the bend`);
      return;
    }
    const held = f.lengthsMm.filter((v) => v + inBend >= limit - EPS).length / f.lengthsMm.length;
    const shortest = f.lengthsMm.indexOf(Math.min(...f.lengthsMm));
    const [a, b] = bendById.get(f.bendId).line;
    const t = (shortest + 0.5) / f.lengthsMm.length;
    const measured = f.minLengthMm + inBend;
    const extra = { measured, limit, unit: 'mm', at: [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])], source: rules.flangeSupport.source };
    const where = `Flange ${f.id} is down to ${round(measured)} mm from bend line to edge and meets the shop's ${round(limit)} mm over ${Math.round(held * 100)} % of the bend`;
    if (held < minShare - EPS) {
      add('fail', 'min-flange', `${where}; the shop needs at least about ${Math.round(minShare * 100)} %`, extra);
      return;
    }
    const thick = positive(rules.flangeSupport.thickIn) && row.thicknessIn >= rules.flangeSupport.thickIn - EPS;
    add('warn', 'flange-support', `${where}. The short part will distort: lengthen it, or cut a relief along the bend there`
      + (thick ? '. In sheet this thick the shop may need the full length held' : ''), extra);
  };
  const longest = new Map();
  for (const f of flat.flanges) {
    const inBend = halfBend(f);
    const length = f.lengthMm + inBend;
    longest.set(f.bendId, Math.max(longest.get(f.bendId) ?? 0, length));
    if (minFlange !== null && length < minFlange - EPS) {
      add('fail', 'min-flange', `Flange ${f.id} is ${round(length)} mm from bend line to edge in the flat; the shop needs ${round(minFlange)} mm`,
        { measured: length, limit: minFlange, unit: 'mm', at: midpoint(bendById.get(f.bendId).line), source: rules.minFlange?.source });
    } else if (minFlange !== null && f.minLengthMm !== undefined && f.minLengthMm + inBend < minFlange - EPS) {
      checkSupport(f, inBend, minFlange);
    }
  }

  const ratio = need(rules.channelBase?.baseToFlange, 'baseToFlange', 'channel-base');
  if (ratio === null) return finish();
  for (const [i, a] of flat.bends.entries()) {
    for (const b of flat.bends.slice(i + 1)) {
      const offset = a.up === b.up ? parallelGap(a, b) : null;
      if (offset === null || Math.abs(offset) < TOUCH_MM) continue;
      const between = flat.bends.some((c) => {
        if (c === a || c === b) return false;
        const o = parallelGap(a, c);
        return o !== null && o * offset > 0 && Math.abs(o) < Math.abs(offset) - TOUCH_MM && Math.abs(o) > TOUCH_MM;
      });
      if (between) continue;
      const base = Math.abs(offset);
      const extra = { measured: base, unit: 'mm', at: midpoint([midpoint(a.line), midpoint(b.line)]), source: rules.channelBase.source };
      if (!longest.has(a.id) || !longest.has(b.id)) {
        add('warn', 'channel-base', `Bends ${a.id} and ${b.id} form a channel whose sides are bent again; the shop's base rule was not applied`, extra);
        continue;
      }
      const flange = Math.max(longest.get(a.id), longest.get(b.id));
      if (base >= ratio * flange - EPS) continue;
      // The shop states the rule for channels, which are square, to its 1 degree tolerance.
      const square = Math.min(Math.abs(a.angleDeg), Math.abs(b.angleDeg)) >= 89;
      add(square ? 'fail' : 'warn', 'channel-base',
        `The base between bends ${a.id} and ${b.id} is ${round(base)} mm; it should be at least ${ratio} times the ${round(flange)} mm flange`,
        { ...extra, limit: ratio * flange });
    }
  }
  return finish();
}

const cap = (s) => s[0].toUpperCase() + s.slice(1);

// Largest distance of `other` from the infinite line through `bend`.
function parallelOffset(bend, other) {
  const f = frame(bend.line);
  return Math.max(...other.line.map((p) => Math.abs(f.local(p)[1])));
}

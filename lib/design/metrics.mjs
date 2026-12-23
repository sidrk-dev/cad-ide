// The numbers that checks and trials are judged by, measured from the files of a project or a trial
// folder. Names are listed in docs/design-review-for-agents.md. Every metric is { value, unit, source },
// and one that cannot be measured has the value null and a reason. Nothing here is ever a default or
// a guess: a wrong number would let a bad change through.
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { analyzeMeshClosure, buildTriangleBvh, checkMeshPairCollision, parseStlTriangles, verifyStaticCollisions } from '../geometry-verify.mjs';
import { solidVolume } from '../mesh-shells.mjs';
import { sameForm } from '../plain-text.mjs';
import { createHash } from 'node:crypto';
import { computeGravityTorques, computeCenterOfMassAndStability } from '../robot-kinematics.mjs';
import { overlapDepth, overlapWithin } from '../mesh-overlap.mjs';
import { cardPairs, cardState, fitRange } from './cards.mjs';
import { matingMetrics, matingRisks } from './mating.mjs';

const round = (v, digits = 4) => Number(v.toFixed(digits));
const metric = (value, unit, source) => ({ value, unit, source });
const unknown = (unit, reason, source) => ({ value: null, unit, reason, source });

/**
 * Which metrics a set of names asks for; null asks for all that need no slow program or comparison.
 * With `everything` only the boards depend on the names.
 */
export function wantedBy(names, { everything = false } = {}) {
  const list = names === null ? null : [...names];
  const asks = (prefix) => (list ?? []).some((n) => n.startsWith(prefix));
  return {
    names: list,
    part: (name) => everything || list === null || asks(`${name}.`),
    geometry: everything || asks('geometry.'),
    gapOf: (id) => everything || list === null || asks(`card.${id}.`),
    robot: everything || list === null || asks('joint.'),
    anyBoard: asks('board.'),
    board: (stem) => asks(`board.${stem}.`),
  };
}

// ---------- parts ----------

const meshCache = new Map(); // file -> { size, mtimeMs, facts }
const MAX_CACHED = 4000;

const readMesh = async (file) => {
  const data = await readFile(file);
  const { triangles, count } = parseStlTriangles(data);
  if (!triangles || !count) throw new Error('no triangles');
  return { data, triangles };
};

/** Area, and nine numbers that tell a surface from another one of the same size: its middle and spread. */
function formOf(tris, min) {
  let area = 0;
  const first = [0, 0, 0];
  const second = [0, 0, 0, 0, 0, 0];
  const axes = [[0, 0], [1, 1], [2, 2], [0, 1], [0, 2], [1, 2]];
  const p = new Float64Array(9);
  for (let t = 0; t + 8 < tris.length; t += 9) {
    for (let i = 0; i < 9; i += 1) p[i] = tris[t + i] - min[i % 3];
    const u = [p[3] - p[0], p[4] - p[1], p[5] - p[2]];
    const v = [p[6] - p[0], p[7] - p[1], p[8] - p[2]];
    const a = Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]) / 2;
    area += a;
    const sum = [p[0] + p[3] + p[6], p[1] + p[4] + p[7], p[2] + p[5] + p[8]];
    sum.forEach((s, i) => { first[i] += (a * s) / 3; });
    axes.forEach(([i, j], k) => { second[k] += (a / 12) * (p[i] * p[j] + p[3 + i] * p[3 + j] + p[6 + i] * p[6 + j] + sum[i] * sum[j]); });
  }
  const middle = first.map((m) => m / area);
  return { areaMm2: area, form: [...middle, ...axes.map(([i, j], k) => second[k] / area - middle[i] * middle[j])] };
}

/**
 * What an STL file holds: size, place, area, open edges and volume, which is null with a volumeProblem
 * when the mesh does not say what is solid. `fresh` reads it again, whatever its time says.
 */
export async function meshFacts(file, { fresh = false } = {}) {
  const st = await stat(file);
  const cached = meshCache.get(file);
  if (!fresh && cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) return cached.facts;
  const { data, triangles } = await readMesh(file);
  const { openEdges, volumeMm3: signedVolumeMm3 } = analyzeMeshClosure(triangles);
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < triangles.length; i += 1) {
    const axis = i % 3;
    if (triangles[i] < min[axis]) min[axis] = triangles[i];
    if (triangles[i] > max[axis]) max[axis] = triangles[i];
  }
  const solid = openEdges ? { volumeMm3: null, cavities: 0, hidden: false, problem: `The mesh has ${openEdges} open edges, so it has no volume` } : solidVolume(triangles);
  const facts = {
    sha256: createHash('sha256').update(data).digest('hex'),
    openEdges, volumeMm3: solid.volumeMm3, volumeProblem: solid.problem, cavities: solid.cavities, hidden: solid.hidden, signedVolumeMm3,
    minMm: min, sizeMm: max.map((v, i) => v - min[i]), ...formOf(triangles, min),
  };
  if (meshCache.size >= MAX_CACHED) meshCache.delete(meshCache.keys().next().value);
  meshCache.set(file, { size: st.size, mtimeMs: st.mtimeMs, facts });
  return facts;
}

/**
 * Parts by name over all models of the project: name -> { part, problem }. Two different files with one
 * name are a problem, because a check on that name could be met by the wrong one.
 */
export function partsByName(models) {
  const byName = new Map();
  for (const { label, kind, snap } of models) {
    for (const part of snap.parts) {
      const entry = { ...part, modelLabel: label, modelKind: kind, where: `${label}/${part.file}` };
      const known = byName.get(part.name);
      if (!known) byName.set(part.name, { part: entry, problem: null });
      else if ((known.part.fullHash ?? known.part.hash) !== (part.fullHash ?? part.hash)) known.problem = `Two different files are called ${part.name}: ${known.part.where} and ${entry.where}`;
    }
  }
  return byName;
}

const sideKey = (a, b) => JSON.stringify([a, b].sort());

/**
 * Where two parts are held against each other, as { model, files, held, why }: the model that holds both, and
 * `held` names all that do. Folders with copies of the names give no answer unless the files are the same,
 * because nobody can tell which of them is the assembly. `homes` says which models held a pair when a trial
 * started: each of them must still hold it, and others do not count.
 */
export function homeOf(models, a, b, homes = null) {
  const none = (why) => ({ model: null, files: null, held: [], why });
  const own = (m, name) => m.snap.parts.filter((p) => p.name === name);
  const holds = (m) => own(m, a).length > 0 && own(m, b).length > 0;
  const missing = [a, b].find((n) => !models.some((m) => own(m, n).length));
  if (missing) return none(`The model has no part called ${missing}`);
  const fixed = homes?.get(sideKey(a, b));
  const holders = models.filter((m) => (fixed ? fixed.includes(m.label) : true) && holds(m));
  const left = fixed?.find((label) => !holders.some((m) => m.label === label));
  if (left !== undefined) return none(`${a} and ${b} are not both in ${left} any more`);
  if (!holders.length) return none(`${a} and ${b} are not in one model`);
  const [model] = holders;
  for (const m of holders) {
    const twice = [a, b].find((n) => own(m, n).length > 1);
    if (twice) return none(`${m.label} has more than one part called ${twice}`);
  }
  const hash = (m) => [a, b].map((n) => own(m, n)[0]).map((p) => p.fullHash ?? p.hash).join();
  const other = holders.find((m) => hash(m) !== hash(model));
  if (other) return none(`${model.label} and ${other.label} both hold parts called ${a} and ${b}, and their files differ`);
  return { model, files: [own(model, a)[0], own(model, b)[0]], held: holders.map((m) => m.label), why: null };
}

/** `homes` of a trial from its record. */
export const homesFrom = (list) => new Map(list.map(({ a, b, models }) => [sideKey(a, b), models]));

const PART_UNITS = { massG: 'g', volumeMm3: 'mm3', cavities: 'count', sizeXMm: 'mm', sizeYMm: 'mm', sizeZMm: 'mm', openEdges: 'count', sheetFailures: 'count', sheetWarnings: 'count' };

async function partMetrics(name, { part, problem }, { materialOf, densityOf, sheetOf, staleReason, fresh }) {
  const source = part.where;
  const out = {};
  const all = (reason, keys = Object.keys(PART_UNITS)) => { for (const key of keys) out[`${name}.${key}`] = unknown(PART_UNITS[key], reason, source); };
  const why = problem ?? staleReason(part);
  if (why) {
    all(why);
    return out;
  }
  const sheet = await sheetOf(part);
  const material = materialOf(part) ?? sheet.sheet?.material ?? null;

  const fromMesh = ['massG', 'volumeMm3', 'cavities', 'sizeXMm', 'sizeYMm', 'sizeZMm', 'openEdges'];
  if (part.format !== 'stl') {
    all(`${source} is not an STL mesh, which is what the IDE can measure`, fromMesh);
  } else {
    try {
      const { openEdges, volumeMm3, volumeProblem, cavities, hidden, sizeMm } = await meshFacts(part.absPath, { fresh });
      ['X', 'Y', 'Z'].forEach((axis, i) => { out[`${name}.size${axis}Mm`] = metric(round(sizeMm[i], 3), 'mm', source); });
      out[`${name}.openEdges`] = metric(openEdges, 'count', source);
      const density = material === null ? null : densityOf(part, material);
      const closed = cavities - (hidden ? 1 : 0);
      const inside = (closed ? `, less ${closed} closed ${closed === 1 ? 'cavity' : 'cavities'}` : '') + (hidden ? ', with an almost closed hollow' : '');
      out[`${name}.volumeMm3`] = volumeProblem ? unknown('mm3', volumeProblem, source) : metric(round(volumeMm3, 2), 'mm3', source + inside);
      out[`${name}.cavities`] = volumeProblem ? unknown('count', volumeProblem, source) : metric(cavities, 'count', source + inside);
      const noMass = volumeProblem ? volumeProblem
        : material === null ? 'The project does not name a material for this part'
          : density === null ? `No density is known for "${material}". Add it to materials.densities in cad-ide.json` : null;
      out[`${name}.massG`] = noMass ? unknown('g', noMass, source) : metric(round((volumeMm3 / 1000) * density, 3), 'g', `${source}, ${material}${inside}`);
    } catch (err) {
      all(`${source} could not be read: ${err.message}`, fromMesh);
    }
  }

  // "skipped" can come with failures that are certain, so those are counted; it never gives 0.
  const count = (severity) => sheet.findings.filter((f) => f.severity === severity).length;
  const failures = count('fail') || (sheet.status === 'fail' ? 1 : 0);
  const undecided = sheet.status === 'skipped' ? sheet.reason ?? 'The sheet rules were not checked' : null;
  out[`${name}.sheetFailures`] = undecided && !failures ? unknown('count', undecided, source) : metric(failures, 'count', source);
  out[`${name}.sheetWarnings`] = undecided ? unknown('count', undecided, source) : metric(count('warn'), 'count', source);
  return out;
}

// ---------- assembly, robot, cards ----------

const MAX_NAMED_PAIRS = 2000;
const pairKey = (a, b) => JSON.stringify([a, b].sort());
const overlapCache = new Map(); // hashes of two meshes and a limit -> { depthMm, allowed, unclear }

/** Pairs that approved cards let overlap: key -> { maxDepthMm, why, cardId }. A card nobody approved allows nothing. */
function allowancesOf({ cards, approvals }) {
  const out = new Map();
  for (const card of cards) {
    if (!card.overlap || cardState(card, approvals) !== 'approved') continue;
    for (const { a, b } of cardPairs(card)) out.set(pairKey(a, b), { ...card.overlap, cardId: card.id });
  }
  return out;
}

/** How deep two overlapping parts are in each other, and whether a card allows that. */
async function overlapOf(x, y, allowance, openMesh) {
  const limit = allowance?.maxDepthMm ?? null;
  const key = `${[await meshFacts(x.absPath), await meshFacts(y.absPath)].map((f) => f.sha256).join(':')}:${limit}`;
  if (!overlapCache.has(key)) {
    const [a, b] = [await openMesh(x.absPath), await openMesh(y.absPath)];
    const about = overlapDepth(a, b).depthMm;
    const checked = limit === null ? null : overlapWithin(a, b, limit);
    if (overlapCache.size >= MAX_CACHED) overlapCache.delete(overlapCache.keys().next().value);
    overlapCache.set(key, { depthMm: round(Math.max(about, checked?.depthMm ?? 0), 2), allowed: checked?.ok ?? false, unclear: checked ? !checked.complete : false });
    await new Promise(setImmediate);
  }
  return { ...overlapCache.get(key), ...(allowance ? { limitMm: limit, why: allowance.why, cardId: allowance.cardId } : {}) };
}

/**
 * Overlaps and the smallest gap between the parts of each model. Models do not share a position, so parts
 * of two models are not compared. `missed` names models that were not read.
 */
async function geometryMetrics({ models, primary, problem, missed, allowances }, openMesh) {
  const model = primary;
  const units = { interferences: 'count', minClearanceMm: 'mm' };
  const none = (reason) => Object.fromEntries(Object.entries(units).map(([key, unit]) => [`geometry.${key}`, unknown(unit, reason, model?.label ?? null)]));
  if (problem) return none(problem);
  if (!model) return none('The project has no model');
  const pairs = [];
  const covered = [];
  let least = Infinity;
  for (const one of [model, ...models.filter((m) => m !== model && m.kind !== 'step')]) {
    if (one.snap.unreadable?.length) return none(`${one.label} has files that cannot be read: ${one.snap.unreadable.slice(0, 3).join(', ')}`);
    const parts = [];
    for (const part of one.snap.parts) {
      try {
        if (part.format !== 'stl') throw new Error('not an STL mesh');
        parts.push({ name: part.name, bvh: await openMesh(part.absPath), part });
      } catch (err) {
        return none(`${one.label}/${part.file} cannot be compared: ${err.message}`);
      }
    }
    if (parts.length < 2) {
      if (one === model) return none(`${one.label} has fewer than two parts to compare`);
      continue;
    }
    covered.push(one.label);
    const result = verifyStaticCollisions(parts);
    const free = [];
    for (const { kind, parts: [a, b] } of result.findings) {
      if (kind !== 'interference') continue;
      const [x, y] = [a, b].map((n) => parts.find((p) => p.name === n).part);
      const found = await overlapOf(x, y, allowances.get(pairKey(a, b)), openMesh);
      if (found.allowed) free.push([a, b]);
      pairs.push({ a, b, ...(one === model ? {} : { model: one.label }), ...found });
    }
    // An overlap that a card allows is no gap of zero.
    const gap = free.length ? verifyStaticCollisions(parts, { ignorePairs: free }).minClearanceMm : result.minClearanceMm;
    least = Math.min(least, gap);
  }
  const left = pairs.filter((p) => !p.allowed);
  const source = `${covered.join(', ')}${missed.length ? `. Not covered: ${missed.join(', ')}` : ''}`;
  return {
    'geometry.interferences': { ...metric(left.length, 'count', source), ...(pairs.length ? { pairs: [...left, ...pairs.filter((p) => p.allowed)].slice(0, MAX_NAMED_PAIRS) } : {}) },
    'geometry.minClearanceMm': Number.isFinite(least) ? metric(least, 'mm', source) : unknown('mm', 'No gap was measured', source),
  };
}

const gapCache = new Map(); // hashes of two meshes -> { overlaps, gapMm }

/**
 * The real gap between the parts of each mechanical card, as they stand in the model. Fits on a card say
 * what was agreed; this says where the parts are.
 */
async function gapMetrics({ cards }, models, homes, wanted, problemOf, allowances, openMesh) {
  const out = {};
  for (const card of cards) {
    if (card.kind !== 'mechanical' || !wanted.gapOf(card.id)) continue;
    const pairs = cardPairs(card);
    const gaps = [];
    let why = null;
    for (const { a, b } of pairs) {
      const home = homeOf(models, sameForm(a), sameForm(b), homes);
      why = problemOf(home) ?? (a === b ? `Both sides are ${a}` : null);
      if (why) break;
      const [x, y] = home.files;
      try {
        if (x.format !== 'stl' || y.format !== 'stl') throw new Error('not an STL mesh');
        const key = [await meshFacts(x.absPath), await meshFacts(y.absPath)].map((f) => f.sha256).join(':');
        if (!gapCache.has(key)) {
          const { colliding, clearanceMm } = checkMeshPairCollision(await openMesh(x.absPath), await openMesh(y.absPath));
          if (gapCache.size >= MAX_CACHED) gapCache.delete(gapCache.keys().next().value);
          gapCache.set(key, { overlaps: colliding, gapMm: clearanceMm });
          await new Promise(setImmediate); // other requests get their turn between large meshes
        }
        const gap = gapCache.get(key);
        const allowance = gap.overlaps ? allowances.get(pairKey(a, b)) : null;
        gaps.push({ ...gap, overlaps: gap.overlaps && !(allowance && (await overlapOf(x, y, allowance, openMesh)).allowed) });
      } catch (err) {
        why = `${a} and ${b} cannot be compared: ${err.message}`;
        break;
      }
    }
    const at = `card.${card.id}`;
    const source = `${pairs[0].a} and ${pairs[0].b}${pairs.length > 1 ? ` and ${pairs.length - 1} more pairs` : ''}, as placed in the model`;
    const put = (key, unit, value) => { out[`${at}.${key}`] = why ? unknown(unit, why, source) : metric(value(), unit, source); };
    put('gapMm', 'mm', () => round(Math.min(...gaps.map((g) => g.gapMm))));
    if (pairs.length > 1) put('largestGapMm', 'mm', () => round(Math.max(...gaps.map((g) => g.gapMm))));
    put('overlaps', 'count', () => gaps.filter((g) => g.overlaps).length);
  }
  return out;
}

/** Load of gravity on each joint at the home pose, and what is left up to its limit. */
function jointMetrics({ robot, error, refused }) {
  const out = {};
  if (!robot) return out;
  const joints = Object.values(computeGravityTorques(robot, {}).joints ?? {});
  const kinds = new Map(robot.joints.map((j) => [j.id, j.type]));
  const { totalMassKg, linksWithoutMass } = computeCenterOfMassAndStability(robot, {});
  const bad = refused ?? error ?? (robot.inputErrors?.length ? robot.inputErrors.join('; ') : null)
    ?? (!(totalMassKg > 0) ? 'The robot file gives no mass' : null)
    ?? (linksWithoutMass.length ? `Links without a mass: ${linksWithoutMass.join(', ')}` : null);
  const source = `${robot.source}, home pose`;
  for (const joint of joints) {
    if (kinds.get(joint.id) === 'fixed') continue;
    const [key, unit] = kinds.get(joint.id) === 'prismatic' ? ['force', 'N'] : ['torque', 'Nm'];
    const load = `joint.${joint.id}.${key}${unit}`;
    const margin = `joint.${joint.id}.${key}Margin${unit}`;
    const limit = joint.continuousLimit ?? joint.peakLimit;
    out[load] = bad ? unknown(unit, bad, source) : metric(round(joint.absRequired), unit, source);
    out[margin] = bad ? unknown(unit, bad, source)
      : limit === null ? unknown(unit, joint.reason ?? 'The joint has no limit', source)
        : metric(round(limit - joint.absRequired), unit, `${source}, ${joint.continuousLimit === null ? 'peak' : 'continuous'} limit`);
  }
  return out;
}

/** From the main project's cards. The clearances are at the temperature the tolerances are given for. */
function cardMetrics({ cards, errors }) {
  const out = { ...matingMetrics(matingRisks(cards, errors)) };
  for (const card of cards) {
    if (!Array.isArray(card.fits) || !card.fits.length) continue;
    const ranges = card.fits.map(fitRange);
    const source = `design/cards/${card.id}.json`;
    out[`card.${card.id}.minClearanceMm`] = metric(Math.min(...ranges.map((r) => r.minClearanceMm)), 'mm', source);
    out[`card.${card.id}.maxClearanceMm`] = metric(Math.max(...ranges.map((r) => r.maxClearanceMm)), 'mm', source);
  }
  return out;
}

/**
 * The parts of all models as plain data, for comparing a trial with its start. `dir` is the folder that
 * the files are named from.
 */
export async function partFacts(models, dir, materialOf) {
  const out = [];
  for (const [name, { part }] of partsByName(models)) {
    const base = { part: name, model: part.modelLabel, file: path.relative(dir, part.absPath).replace(/\\/g, '/'), material: materialOf(part) ?? null };
    let facts = null;
    if (part.format === 'stl') facts = await meshFacts(part.absPath).catch(() => null);
    if (facts) {
      const { sha256, minMm, sizeMm, areaMm2, signedVolumeMm3, form, cavities, hidden } = facts;
      out.push({ ...base, sha256, minMm, sizeMm, areaMm2, signedVolumeMm3, form, cavities, hidden });
    } else out.push({ ...base, sha256: createHash('sha256').update(await readFile(part.absPath)).digest('hex'), sizeMm: null, cavities: 0 });
  }
  return out;
}

/**
 * Measure a folder. `primary` is the model that interference and gaps are measured in, `homes` where each
 * pair of a card was measured when a trial started, and `modelProblem` a reason why they cannot be.
 * `models` are its scanned models, `wanted` comes from wantedBy, `cards` is listCards() of the main project, `robot` is { robot, error, refused }, `boards` is a function that
 * measures the wanted boards, `missed` names models that are not in `models`, and `parts` holds the project's own answers about a part.
 */
export async function measure({ models, primary = models[0], homes = null, modelProblem = null, missed = [], wanted, parts, cards, robot, boards, fresh = false }) {
  const metrics = cardMetrics(cards);
  const trees = new Map();
  const openMesh = async (file) => {
    if (!trees.has(file)) trees.set(file, buildTriangleBvh((await readMesh(file)).triangles));
    return trees.get(file);
  };
  for (const [name, entry] of partsByName(models)) {
    if (wanted.part(name)) Object.assign(metrics, await partMetrics(name, entry, { ...parts, fresh }));
  }
  const problemOf = ({ why, files }) => modelProblem ?? why ?? parts.staleReason(files[0]) ?? parts.staleReason(files[1]);
  Object.assign(metrics, await gapMetrics(cards, models, homes, wanted, problemOf, allowancesOf(cards), openMesh));
  if (wanted.geometry) Object.assign(metrics, await geometryMetrics({ models, primary, problem: modelProblem, missed, allowances: allowancesOf(cards) }, openMesh));
  else for (const [key, unit] of [['interferences', 'count'], ['minClearanceMm', 'mm']]) metrics[`geometry.${key}`] = unknown(unit, 'Measured only when a check or goal uses it', null);
  if (wanted.robot) Object.assign(metrics, jointMetrics(await robot()));
  Object.assign(metrics, await boards(wanted));
  return metrics;
}

/** Folder and file name of a part's own build script, for example mesh parts/out/tray.stl. */
export const scriptOf = (part, dir) => (path.basename(path.dirname(part.absPath)) === 'out' && path.dirname(path.dirname(part.absPath)) === path.join(dir, 'parts')
  ? `parts/${path.basename(part.absPath, path.extname(part.absPath))}_part.py` : null);

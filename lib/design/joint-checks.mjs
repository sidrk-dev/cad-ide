// A mechanical card against the solids: do the holes line up, does the screw pass, has its head room, and
// do the dimensions on the card have the values that the parts have. Pure: it gets meshes, not files.
//
// Every row has the card's value and the model's, and a status:
//   pass  they agree
//   fail  they do not, in something that the card says how to measure
//   warn  they do not, in a fit whose surfaces were found by their size and may be the wrong ones
//   open  it was not measured, and the row says why
// On a card with "planned" a fail is called planned: the card is ahead of the parts, and says so.
import { raycastBvh } from '../geometry-verify.mjs';
import { axisDistance, cylindersOf } from '../mesh-features.mjs';
import { fitRange } from './cards.mjs';

export const SAME_SIZE_MM = 0.05; // for holes and shared dimensions, unless the card gives a tolerance
const FIT_MM = 0.02; // beyond the tolerances of a fit; a model drawn at the nominal size agrees as well
const HIT_MM = 1e-4;

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const along = (p, d, t) => [p[0] + d[0] * t, p[1] + d[1] * t, p[2] + d[2] * t];
const unit = (v) => { const l = Math.hypot(...v); return v.map((x) => x / l); };
const mm = (v) => `${Number(v.toFixed(3)) + 0} mm`;
const at = (p) => `(${p.map((v) => Number(v.toFixed(2)) + 0).join(', ')})`;
const parallel = (x, y) => Math.abs(dot(x.axis, y.axis)) > 0.9999;

/** Whole holes of one diameter, one for each axis. */
function holesOf(cylinders, diameterMm, tolMm) {
  const out = [];
  for (const c of cylinders) {
    if (!c.isHole || !c.isFull || Math.abs(2 * c.radiusMm - diameterMm) > tolMm) continue;
    if (!out.some((o) => parallel(o, c) && axisDistance(o, c) < 0.01)) out.push(c);
  }
  return out;
}

/**
 * How near a mesh comes to an axis between two heights along it. Exact for the flat triangles, so a
 * thin rib is not missed.
 */
function nearestToAxis(tris, origin, axis, low, high) {
  const u = unit(Math.abs(axis[0]) < 0.9 ? [0, -axis[2], axis[1]] : [axis[2], 0, -axis[0]]);
  const v = [axis[1] * u[2] - axis[2] * u[1], axis[2] * u[0] - axis[0] * u[2], axis[0] * u[1] - axis[1] * u[0]];
  let best = Infinity;
  for (let t = 0; t + 8 < tris.length; t += 9) {
    let poly = [0, 3, 6].map((k) => { const d = sub([tris[t + k], tris[t + k + 1], tris[t + k + 2]], origin); return [dot(d, u), dot(d, v), dot(d, axis)]; });
    for (const [side, limit] of [[1, low], [-1, -high]]) {
      const next = [];
      poly.forEach((p, i) => {
        const q = poly[(i + 1) % poly.length];
        const [a, b] = [side * p[2] - limit, side * q[2] - limit];
        if (a >= 0) next.push(p);
        if ((a > 0 && b < 0) || (a < 0 && b > 0)) next.push([0, 1, 2].map((k) => p[k] + (a / (a - b)) * (q[k] - p[k])));
      });
      poly = next;
    }
    if (!poly.length) continue;
    let inside = poly.length > 2;
    let sign = 0;
    poly.forEach((p, i) => {
      const q = poly[(i + 1) % poly.length];
      const [dx, dy] = [q[0] - p[0], q[1] - p[1]];
      const l = dx * dx + dy * dy;
      const f = l ? Math.max(0, Math.min(1, -(p[0] * dx + p[1] * dy) / l)) : 0;
      best = Math.min(best, Math.hypot(p[0] + f * dx, p[1] + f * dy));
      const turn = p[0] * dy - p[1] * dx;
      if (Math.abs(turn) < 1e-12 || (sign && Math.sign(turn) !== sign)) inside = false;
      sign = Math.sign(turn);
    });
    if (inside) return 0;
  }
  return best;
}

function holeRow(spec, sides, names) {
  const tol = spec.diameterTolMm ?? SAME_SIZE_MM;
  const sizes = { a: spec.aDiameterMm, b: spec.bDiameterMm };
  const found = { a: holesOf(sides.a.cylinders, sizes.a, tol), b: holesOf(sides.b.cylinders, sizes.b, tol) };
  const words = [];
  const pairs = [];
  const taken = new Set();
  const apart = [];
  for (const x of found.a) {
    const near = found.b.filter((y) => parallel(x, y) && !taken.has(y)).map((y) => ({ y, off: axisDistance(x, y) })).sort((p, q) => p.off - q.off)[0];
    if (near && near.off <= spec.positionTolMm + 1e-3) { taken.add(near.y); pairs.push({ x, ...near }); } else apart.push({ x, off: near?.off ?? null });
  }
  for (const side of ['a', 'b']) if (found[side].length < spec.count) words.push(`${names[side]} has ${found[side].length} ${found[side].length === 1 ? 'hole' : 'holes'} of ${mm(sizes[side])}, and the card says ${spec.count}`);
  if (pairs.length < spec.count) {
    const missing = apart.sort((p, q) => (p.off ?? Infinity) - (q.off ?? Infinity));
    for (const { x, off } of missing.slice(0, 3)) {
      words.push(off === null ? `the hole of ${names.a} at ${at(x.centreMm)} has no hole of ${names.b} to meet` : `the hole of ${names.a} at ${at(x.centreMm)} is ${mm(off)} from the nearest one of ${names.b}`);
    }
    if (missing.length > 3) words.push(`${missing.length - 3} more holes of ${names.a} meet none`);
  } else if (pairs.length > spec.count) words.push(`${pairs.length} pairs of holes line up, and the card says ${spec.count}`);

  const tight = [];
  const crowded = new Map(); // head -> places
  for (const { x, y, off } of pairs) {
    // Where the screw stands: in the thread, or where both holes leave it the most room.
    const [ra, rb] = [x.radiusMm, y.radiusMm];
    const share = spec.screwInto === 'b' ? 1 : spec.screwInto === 'a' ? 0 : off < 1e-9 ? 0 : Math.max(0, Math.min(1, (ra - rb + off) / (2 * off)));
    const h = dot(sub(y.centreMm, x.centreMm), x.axis);
    const axis = h < 0 ? x.axis.map((v) => -v) : x.axis; // from a to b
    const onB = along(y.centreMm, axis, -Math.abs(h));
    const origin = [0, 1, 2].map((k) => x.centreMm[k] + share * (onB[k] - x.centreMm[k]));
    const half = (c) => (c.toMm - c.fromMm) / 2;
    const ends = { a: -half(x), b: Math.abs(h) + half(y) };
    if (spec.screwMm !== undefined) {
      const [from, to] = [spec.screwInto === 'a' ? half(x) : ends.a, spec.screwInto === 'b' ? Math.abs(h) - half(y) : ends.b];
      let free = Math.min(...['a', 'b'].filter((s) => s !== spec.screwInto).map((s) => (s === 'a' ? ra : rb) - (s === 'a' ? share : 1 - share) * off));
      if (to - from > 0.02) for (const s of ['a', 'b']) free = Math.min(free, nearestToAxis(sides[s].tris, origin, axis, from + 0.01, to - 0.01) + (s === 'a' ? x : y).facetMm + 0.005);
      if (2 * free < spec.screwMm - 0.01) tight.push({ place: at(x.centreMm), free: Math.max(0, 2 * free) });
    }
    for (const head of spec.heads ?? []) {
      const [start, dir] = head.side === 'a' ? [ends.a, -1] : [ends.b, 1];
      const [low, high] = [start + dir * 0.02, start + dir * head.heightMm].sort((p, q) => p - q);
      const free = Math.min(...['a', 'b'].map((s) => nearestToAxis(sides[s].tris, origin, axis, low, high)));
      if (2 * free < head.diameterMm - 0.02) crowded.set(head, [...crowded.get(head) ?? [], { place: at(x.centreMm), free: 2 * free }]);
    }
  }
  const where = (list) => list.slice(0, 3).map((c) => c.place).join(', ') + (list.length > 3 ? ` and ${list.length - 3} more` : '');
  const least = (list) => mm(Math.min(...list.map((c) => c.free)));
  if (tight.length) words.push(`a ${mm(spec.screwMm)} screw does not pass at ${where(tight)}: ${least(tight)} is free`);
  for (const [head, list] of crowded) words.push(`a head or nut of ${mm(head.diameterMm)} has no room at ${where(list)} on the side of ${names[head.side]}: ${least(list)} is free`);
  return {
    what: 'holes', name: spec.name,
    card: `${spec.count} × ${mm(sizes.a)} to ${mm(sizes.b)}, within ${mm(spec.positionTolMm)}${spec.screwMm === undefined ? '' : `, screw ${mm(spec.screwMm)}`}`,
    model: `${pairs.length} in line${pairs.length ? `, up to ${mm(Math.max(...pairs.map((p) => p.off)))} off` : ''}`,
    status: words.length ? 'fail' : 'pass', words,
  };
}

// ---------- dimensions ----------

const mirroredAt = (v, mirror) => v.map((x, i) => ('xyz'[i] === mirror ? -x : x));

function hitsOf(side, from, dir, limit = 6) {
  const out = [];
  // A hair beside the line, because a line along the edge of two triangles can slip between them.
  const start = from.map((v, i) => v + [1.3e-5, 0.7e-5, 1.1e-5][i]);
  let min = 1e-5;
  while (out.length < limit) {
    const hit = raycastBvh(side.bvh, start, dir, { minDist: min });
    if (!hit) break;
    out.push(hit.t);
    min = hit.t + HIT_MM;
  }
  return out;
}

const distanceToSegment = (c, p) => {
  const h = Math.max(c.fromMm, Math.min(c.toMm, dot(p, c.axis)));
  return Math.hypot(...sub(p, along(c.centreMm, c.axis, h - dot(c.centreMm, c.axis))));
};

/** The value that a `measure` finds, as { valueMm } or { why }. */
function valueOf(measure, sides, names, mirror) {
  if (measure.kind === 'diameter') {
    const p = mirroredAt(measure.at, mirror);
    const near = sides[measure.side].cylinders.map((c) => ({ c, d: distanceToSegment(c, p) })).filter(({ c, d }) => d <= c.radiusMm * 1.2 + 0.5)
      .sort((x, y) => Math.min(x.d, Math.abs(x.d - x.c.radiusMm)) - Math.min(y.d, Math.abs(y.d - y.c.radiusMm)) || x.c.radiusMm - y.c.radiusMm)[0];
    return near ? { valueMm: 2 * near.c.radiusMm } : { why: `${names[measure.side]} has no round surface at ${at(p)}` };
  }
  const [from, dir] = [mirroredAt(measure.from, mirror), unit(mirroredAt(measure.toward, mirror))];
  const line = `the line from ${at(from)}`;
  if (measure.kind === 'gap') {
    const all = ['a', 'b'].flatMap((s) => hitsOf(sides[s], from, dir).map((t) => ({ s, t }))).sort((x, y) => x.t - y.t);
    const i = all.findIndex((h, k) => k && h.s !== all[k - 1].s);
    return i > 0 ? { valueMm: all[i].t - all[i - 1].t } : { why: `${line} does not go from one part to the other` };
  }
  const hits = hitsOf(sides[measure.side], from, dir, 2);
  const needed = measure.kind === 'thickness' ? 2 : 1;
  if (hits.length < needed) return { why: `${line} does not meet ${needed > 1 ? 'two surfaces' : 'a surface'} of ${names[measure.side]}` };
  return { valueMm: needed > 1 ? hits[1] - hits[0] : hits[0] };
}

function sharedRow(item, sides, names, mirror) {
  const base = { what: 'shared', name: item.name, card: `${item.value} ${item.unit}` };
  const open = (why) => ({ ...base, model: null, status: 'open', words: [why] });
  if (item.unit !== 'mm') return open(`${item.unit} is not a length in mm, so it was not measured`);
  if (!item.measure) return open('The card does not say where to measure it');
  const { valueMm, why } = valueOf(item.measure, sides, names, mirror);
  if (why) return { ...base, model: null, status: 'fail', words: [why] };
  const tol = item.tolMm ?? SAME_SIZE_MM;
  const off = Math.abs(valueMm - item.value);
  return { ...base, model: mm(valueMm), status: off <= tol + 1e-6 ? 'pass' : 'fail', words: off <= tol + 1e-6 ? [] : [`the card says ${mm(item.value)} and the model has ${mm(valueMm)}`] };
}

function fitRow(fit, sides, names, mirror) {
  const range = fitRange(fit);
  const hole = fit.hole ?? 'b';
  const shaft = hole === 'a' ? 'b' : 'a';
  const base = { what: 'fit', name: fit.feature, card: `${mm(fit.nominalMm)}, clearance ${mm(range.minClearanceMm)} to ${mm(range.maxClearanceMm)}` };
  if (fit.measure?.kind === 'gap') {
    const { valueMm, why } = valueOf(fit.measure, sides, names, mirror);
    if (why) return { ...base, model: null, status: 'fail', words: [why] };
    const ok = valueMm >= range.minClearanceMm - FIT_MM && valueMm <= range.maxClearanceMm + FIT_MM;
    return { ...base, model: `clearance ${mm(valueMm)}`, status: ok ? 'pass' : 'fail', words: ok ? [] : [`the model has a clearance of ${mm(valueMm)}, and the card allows ${mm(range.minClearanceMm)} to ${mm(range.maxClearanceMm)}`] };
  }
  // The two surfaces: at the place that the card gives, or the pair on one axis nearest to the nominal size.
  const around = Math.max(0.5, fit.nominalMm * 0.05);
  const [bores, pins] = [[hole, true], [shaft, false]].map(([side, isHole]) => sides[side].cylinders.filter((c) => c.isHole === isHole && Math.abs(2 * c.radiusMm - fit.nominalMm) <= around));
  const p = fit.measure ? mirroredAt(fit.measure.at, mirror) : null;
  const [best] = bores.flatMap((x) => pins.filter((y) => parallel(x, y) && axisDistance(x, y) <= 1).map((y) => {
    const middle = dot(y.centreMm, x.axis);
    const half = (y.toMm - y.fromMm) / 2;
    return { x, y, meet: middle + half >= x.fromMm - 0.5 && middle - half <= x.toMm + 0.5, off: Math.abs(2 * x.radiusMm - fit.nominalMm) + Math.abs(2 * y.radiusMm - fit.nominalMm) };
  })).filter((c) => c.meet && (!p || distanceToSegment(c.x, p) <= c.x.radiusMm + 1)).sort((x, y) => x.off - y.off);
  if (!best) {
    return p ? { ...base, model: null, status: 'fail', words: [`the model has no bore and shaft near ${mm(fit.nominalMm)} at ${at(p)}`] }
      : { ...base, model: null, status: 'open', words: ['No bore and shaft of about this size were found on one axis. Say where to measure it'] };
  }
  const size = { [hole]: 2 * best.x.radiusMm, [shaft]: 2 * best.y.radiusMm };
  const words = [];
  for (const side of ['a', 'b']) {
    const [low, high] = fit[`${side}TolMm`];
    const off = size[side] - fit.nominalMm;
    if (Math.abs(off) > FIT_MM && (off < low - FIT_MM || off > high + FIT_MM)) words.push(`${names[side]} has ${mm(size[side])}, and the card allows ${mm(fit.nominalMm + low)} to ${mm(fit.nominalMm + high)}`);
  }
  return {
    ...base, model: `bore ${mm(size[hole])}, shaft ${mm(size[shaft])}, clearance ${mm(size[hole] - size[shaft])}`,
    status: !words.length ? 'pass' : fit.measure ? 'fail' : 'warn', words,
  };
}

/** A side of a joint from its triangles and their tree. */
export const jointSide = (bvh) => ({ bvh, tris: bvh.triangles, cylinders: cylindersOf(bvh.triangles) });

/**
 * Rows for one pair of a valid mechanical card; `a` and `b` come from jointSide. Dimensions are measured
 * at places in the model, so a further pair that is not mirrored gets only its holes.
 */
export function checkJoint(card, pair, a, b) {
  const sides = { a, b };
  const names = { a: pair.a, b: pair.b };
  const rows = (card.holes ?? []).map((spec) => holeRow(spec, sides, names));
  if (pair.mirror || pair.main) {
    const mirror = pair.mirror ?? null;
    rows.push(...card.fits.map((fit) => fitRow(fit, sides, names, mirror)), ...(card.shared ?? []).map((item) => sharedRow(item, sides, names, mirror)));
  }
  return rows.map((row) => ({ ...row, a: pair.a, b: pair.b, status: row.status === 'fail' && card.planned !== undefined ? 'planned' : row.status }));
}

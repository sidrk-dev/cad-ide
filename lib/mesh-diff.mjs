// What changed between two meshes of one part, proven and in the words of a workshop.
//
// "Same" and "coarser" are said only when compareSurfaces has shown it for the whole surface. Everything
// else is a change, with the largest distance, its place, and the holes that differ.
import { SAME_SURFACE_MM, comesWithin, compareSurfaces } from './mesh-compare.mjs';
import { cylindersOf, matchCylinders, onSharedCurve } from './mesh-features.mjs';

export const MAX_FACET_MM = 0.25; // facets that cut deeper than this into a curve count as a change of shape
const MAX_PLACES = 4;
const MAX_WORDS = 6;
const MAX_SEGMENTS = 4000;
const MAX_POLYGONS = 1500;

const round = (v, digits = 2) => Number(v.toFixed(digits)) + 0;
const fine = (v) => round(v, 3);
const at = (p) => `(${p.map((v) => round(v)).join(', ')})`;
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const depth = (c) => c.toMm - c.fromMm;
const places = (list) => list.slice(0, MAX_PLACES).map((c) => at(c.centreMm)).join(', ') + (list.length > MAX_PLACES ? ` and ${list.length - MAX_PLACES} more` : '');

const groupsOf = (list, key) => {
  const groups = new Map();
  for (const x of list) { const k = key(x); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(x); }
  return [...groups.values()];
};

const nounOf = (isHole) => (isHole ? ['hole', 'holes'] : ['round outside', 'round outsides']);
const dia = (c) => fine(2 * c.radiusMm);
const ownOf = (list, isHole) => list.filter(({ before, after }) => (before ?? after).isHole === isHole && (before ?? after).isFull);

/** Sentences about the number, diameter and place of the round features of one sort, holes or round outsides. */
function featureWords(match, isHole) {
  const [one, many] = nounOf(isHole);
  const own = (name) => ownOf(match[name], isHole);
  const words = [];
  for (const g of groupsOf(own('resized'), (x) => `${dia(x.before)}>${dia(x.after)}`)) {
    const [was, is] = [dia(g[0].before), dia(g[0].after)];
    words.push(g.length === 1 ? `the ${was} mm ${one} at ${at(g[0].before.centreMm)} is now ${is} mm` : `${g.length} ${many} of ${was} mm are now ${is} mm, at ${places(g.map((x) => x.before))}`);
  }
  // Holes that moved together are one sentence.
  const step = ({ before, after }) => sub(after.centreMm, before.centreMm).map((v) => round(v));
  const together = groupsOf(own('moved'), (x) => `${dia(x.before)}:${step(x)}`).sort((p, q) => q.length - p.length);
  for (const g of together.filter((x) => x.length > 1)) {
    words.push(`${g.length} ${many} of ${dia(g[0].before)} mm moved by ${round(Math.hypot(...step(g[0])))} mm (${step(g[0]).join(', ')}), from ${places(g.map((x) => x.before))}`);
  }
  const single = together.filter((x) => x.length === 1).flat();
  for (const { before, after } of single.slice(0, MAX_PLACES)) {
    words.push(`the ${dia(before)} mm ${one} at ${at(before.centreMm)} is now at ${at(after.centreMm)}, ${round(Math.hypot(...sub(after.centreMm, before.centreMm)))} mm away`);
  }
  const rest = single.slice(MAX_PLACES);
  if (rest.length) {
    const far = Math.max(...rest.map(({ before, after }) => Math.hypot(...sub(after.centreMm, before.centreMm))));
    words.push(`${rest.length} more ${many} of ${[...new Set(rest.map((x) => dia(x.before)))].join(', ')} mm moved, by up to ${round(far)} mm`);
  }
  for (const [name, text] of [['gone', (n) => (n === 1 ? 'is gone' : 'are gone')], ['added', (n) => (n === 1 ? 'is new' : 'are new')]]) {
    for (const g of groupsOf(own(name).map((x) => x.before ?? x.after), dia)) {
      words.push(g.length === 1 ? `the ${dia(g[0])} mm ${one} at ${at(g[0].centreMm)} ${text(1)}` : `${g.length} ${many} of ${dia(g[0])} mm ${text(g.length)}, at ${places(g)}`);
    }
  }
  return words;
}

/** Sentences about features that are only longer or shorter. */
function lengthWords(match, isHole) {
  const [one, many] = nounOf(isHole);
  const lengths = ownOf(match.deeper, isHole).filter(({ before, after }) => Math.abs(depth(before) - depth(after)) > SAME_SURFACE_MM);
  return groupsOf(lengths, (x) => `${fine(depth(x.before))}>${fine(depth(x.after))}`).map((g) => {
    const [was, is] = [fine(depth(g[0].before)), fine(depth(g[0].after))];
    return g.length === 1 ? `the ${dia(g[0].before)} mm ${one} at ${at(g[0].before.centreMm)} is ${is} mm long, it was ${was} mm` : `${g.length} ${many} are ${is} mm long, they were ${was} mm`;
  });
}

const CHANGES = ['resized', 'moved', 'gone', 'added', 'deeper'];

/**
 * Compare two triangle lists, nine numbers each. `shiftMm` is how far the whole part seems to have moved,
 * or null; it is tried first and believed only when the surfaces then agree. Returns { kind, complete,
 * maxMm, atMm, facetMm, holes: { before, after }, holesChanged, depthChanged, features, words, key, gone, added,
 * shiftMm }. `holesChanged` is about number, diameter and place; `depthChanged` only about how long holes
 * are. `key` are the words that must never be left out of a shorter list.
 * `kind` is "same", "coarser", "moved" or "changed".
 */
export function compareMeshes(before, after, { shiftMm = null } = {}) {
  const [was, is] = [cylindersOf(before), cylindersOf(after)];
  const holes = { before: was.filter((c) => c.isHole && c.isFull).length, after: is.filter((c) => c.isHole && c.isFull).length };
  const run = (shift) => {
    const old = shift ? was.map((c) => { const d = dot(shift, c.axis); return { ...c, centreMm: c.centreMm.map((v, i) => v + shift[i]), fromMm: c.fromMm + d, toMm: c.toMm + d }; }) : was;
    const match = matchCylinders(old, is);
    const shared = match.same.filter((x) => Math.max(x.before.facetMm, x.after.facetMm) <= MAX_FACET_MM);
    const surface = compareSurfaces(before, after, { shiftMm: shift, isFacet: (poly) => onSharedCurve(poly, shared) });
    // Corners show a bore that is 0.01 mm wider, although its surface is within the tolerance.
    const odd = [...match.resized, ...match.moved].some((x) => x.before.isFull);
    return { match, surface, agree: surface.same && !odd };
  };
  const base = { holes, holesChanged: false, depthChanged: false, features: [], words: [], key: [], gone: [], added: [], allPieces: true, shiftMm: null };
  if (shiftMm?.some((v) => v !== 0)) {
    const { surface, agree } = run(shiftMm);
    if (agree) return { ...base, kind: 'moved', complete: true, maxMm: Math.hypot(...shiftMm), atMm: null, facetMm: surface.facetMm, shiftMm };
  }
  const { match, surface, agree } = run(null);
  const { complete, allPieces, maxMm, atMm, facetMm, gone, added } = surface;
  if (agree) return { ...base, kind: facetMm > SAME_SURFACE_MM ? 'coarser' : 'same', complete, maxMm: facetMm, atMm: null, facetMm };

  const features = CHANGES.flatMap((name) => match[name].filter((x) => (x.before ?? x.after).isFull).map((x) => ({ change: name, ...x })));
  const holeWords = featureWords(match, true);
  const key = [...holeWords, ...featureWords(match, false)];
  const [deep, long] = [true, false].map((isHole) => lengthWords(match, isHole));
  const lengths = [...deep, ...long];
  const words = [...key, ...(lengths.length > MAX_WORDS ? [...lengths.slice(0, MAX_WORDS), `${lengths.length - MAX_WORDS} more lengths differ`] : lengths)];
  if (holes.before !== holes.after) key.unshift(`${holes.after} round ${holes.after === 1 ? 'hole' : 'holes'}, it had ${holes.before}`);
  if (holes.before !== holes.after) words.unshift(key[0]);
  if (atMm) words.push(`the surface differs by ${complete ? 'up to' : 'at least'} ${round(maxMm)} mm, most at ${at(atMm)}`);
  if (!complete) words.push('it has too many triangles to compare all of it');
  return { ...base, kind: 'changed', complete, maxMm, atMm, facetMm, holesChanged: holeWords.length > 0 || holes.before !== holes.after, depthChanged: deep.length > 0, features, words, key, gone, added, allPieces };
}

/** Whether a line meets a box, given as { min, max }. */
function lineMeets({ min, max }, point, axis) {
  let [from, to] = [-Infinity, Infinity];
  for (let i = 0; i < 3; i += 1) {
    if (Math.abs(axis[i]) < 1e-9) { if (point[i] < min[i] || point[i] > max[i]) return false; continue; }
    const [a, b] = [(min[i] - point[i]) / axis[i], (max[i] - point[i]) / axis[i]];
    from = Math.max(from, Math.min(a, b));
    to = Math.min(to, Math.max(a, b));
  }
  return from <= to;
}

/**
 * Whether a change of a part can matter where it meets another one, whose triangle tree is `other`: some
 * changed place lies within `nearMm` of it, or a changed hole or pin points at it. When not everything
 * could be compared the answer is yes.
 */
export function reachesPart(diff, other, nearMm) {
  if (diff.kind === 'same' || diff.kind === 'coarser') return false;
  if (diff.kind === 'moved' || !diff.allPieces) return true;
  if (diff.features.some(({ before, after }) => [before, after].some((c) => c && lineMeets(other.bounds, c.centreMm, c.axis)))) return true;
  return [...diff.gone, ...diff.added].some((piece) => comesWithin(other, piece.poly, nearMm));
}

// ---------- picture ----------

/** Edges where the surface turns, as pairs of points. */
function creases(tris, minTurnDeg) {
  const sharp = Math.cos((minTurnDeg * Math.PI) / 180);
  const edges = new Map();
  for (let t = 0; t + 8 < tris.length; t += 9) {
    const p = [0, 3, 6].map((k) => [tris[t + k], tris[t + k + 1], tris[t + k + 2]]);
    const n = cross(sub(p[1], p[0]), sub(p[2], p[0]));
    const long = Math.hypot(...n);
    if (!(long > 0)) continue;
    const keys = p.map((v) => v.map((x) => Math.round(x * 1e3)).join());
    for (let e = 0; e < 3; e += 1) {
      const f = (e + 1) % 3;
      const key = keys[e] < keys[f] ? `${keys[e]} ${keys[f]}` : `${keys[f]} ${keys[e]}`;
      const known = edges.get(key);
      const unit = n.map((v) => v / long);
      if (!known) edges.set(key, { ends: [p[e], p[f]], unit, sharp: true });
      else known.sharp = dot(known.unit, unit) < sharp;
    }
  }
  return [...edges.values()].filter((e) => e.sharp).map((e) => e.ends);
}

/**
 * Line drawings of a changed part before and after, seen along the axis that shows the change, with the
 * changed surface and the changed holes marked: { axes, box, before: { lines, areas, marks }, after }.
 * Coordinates are those of the model.
 */
export function pictureOf(before, after, diff) {
  const box = (tris) => {
    const [min, max] = [[Infinity, Infinity, Infinity], [-Infinity, -Infinity, -Infinity]];
    for (let i = 0; i < tris.length; i += 1) { min[i % 3] = Math.min(min[i % 3], tris[i]); max[i % 3] = Math.max(max[i % 3], tris[i]); }
    return { min, max };
  };
  const [a, b] = [box(before), box(after)];
  const axis = diff.features.find((f) => (f.before ?? f.after).isHole)?.before?.axis ?? diff.features[0]?.before?.axis ?? diff.features[0]?.after.axis;
  const size = a.max.map((v, i) => Math.max(v, b.max[i]) - Math.min(a.min[i], b.min[i]));
  const along = axis ? axis.map(Math.abs).indexOf(Math.max(...axis.map(Math.abs))) : size.indexOf(Math.min(...size));
  const [u, v] = [[1, 2], [0, 2], [0, 1]][along];
  const flat = (p) => [round(p[u]), round(p[v])];
  const lines = (tris) => {
    for (const turn of [25, 45, 80]) {
      const seen = new Map();
      for (const ends of creases(tris, turn)) {
        const [p, q] = ends.map(flat);
        if (p[0] === q[0] && p[1] === q[1]) continue;
        const key = [p.join(), q.join()].sort().join(' ');
        if (!seen.has(key)) seen.set(key, [...p, ...q]);
      }
      if (seen.size <= MAX_SEGMENTS) return [...seen.values()];
    }
    return [];
  };
  const areas = (pieces) => [...pieces].sort((x, y) => y.reachMm - x.reachMm).slice(0, MAX_POLYGONS).map((x) => x.poly.flatMap(flat));
  const marks = (side) => diff.features.filter((f) => f[side]).map((f) => ({ at: flat(f[side].centreMm), rMm: round(f[side].radiusMm) }));
  return {
    axes: ['x', 'y', 'z'].filter((_, i) => i !== along),
    box: [u, v].flatMap((i) => [round(Math.min(a.min[i], b.min[i])), round(Math.max(a.max[i], b.max[i]))]),
    at: diff.atMm ? flat(diff.atMm) : null,
    before: { lines: lines(before), areas: areas(diff.gone), marks: marks('before') },
    after: { lines: lines(after), areas: areas(diff.added), marks: marks('after') },
  };
}

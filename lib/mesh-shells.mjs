// The volume of a mesh, but only when the mesh says what is solid.
//
// The signed volume of a mesh is right only when every shell is closed and faces the right way. An
// inside-out shell takes its volume away. That is correct for a cavity, which lies inside another
// shell, and wrong everywhere else, where it would make a part look lighter than it is. A shell that
// crosses itself can turn over on the way, so it has no volume either.
import { buildTriangleBvh, checkMeshPairCollision, pointInsideBvh, raycastBvh } from './geometry-verify.mjs';
import { cylindersOf } from './mesh-features.mjs';

export const MAX_TRIANGLES = 1_000_000; // larger meshes are not searched for crossings, so they have no volume
const CROSS_MM = 0.01; // facets of neighbouring curves may cut into each other by less
const SAMPLES = 400;
const MAX_PAIRS = 2000; // shell pairs compared before the answer is "not known"
const GRID = 1e4; // corners closer than 0.1 um are one corner, as in analyzeMeshClosure
const KEY = 2 ** 26;

const isInside = (a, b) => a.min.every((v, i) => v >= b.min[i] && a.max[i] <= b.max[i]);
const boxesMeet = (a, b) => a.min.every((v, i) => v <= b.max[i] && a.max[i] >= b.min[i]);

/**
 * Which triangles belong together where more than two meet at one edge, as solids do that touch. Around
 * the edge, the solid lies between a triangle that runs along it backwards and the next that runs forwards.
 */
function pairsAround(tris, uses) {
  const point = (t, k) => tris.subarray(t * 9 + k * 3, t * 9 + k * 3 + 3);
  const { t, e, sign } = uses[0];
  const [from, to] = [point(t, e), point(t, (e + 1) % 3)];
  const along = [0, 1, 2].map((i) => sign * (to[i] - from[i]));
  const long = Math.hypot(...along);
  const u = along.map((v) => v / long);
  const least = u.map(Math.abs).indexOf(Math.min(...u.map(Math.abs)));
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const x = cross(u, [0, 1, 2].map((i) => (i === least ? 1 : 0)));
  const y = cross(u, x);
  const angled = uses.map((use) => {
    const third = point(use.t, (use.e + 2) % 3);
    const d = [0, 1, 2].map((i) => third[i] - from[i]);
    const dot = (a) => d[0] * a[0] + d[1] * a[1] + d[2] * a[2];
    return { ...use, turn: Math.round(Math.atan2(dot(y), dot(x)) * 1e4) };
  }).sort((a, b) => a.turn - b.turn || b.sign - a.sign);
  const pairs = [];
  const open = [];
  for (const use of [...angled, ...angled]) { // twice, because a solid may lie across the start
    if (use.sign < 0) { if (!open.includes(use.t) && !pairs.some((p) => p[0] === use.t)) open.push(use.t); }
    else if (open.length && !pairs.some((p) => p[1] === use.t)) pairs.push([open.pop(), use.t]);
  }
  return pairs;
}

/** Triangles that hang together over their edges, as lists of triangle numbers. */
function splitShells(tris, count) {
  const ids = new Map();
  const corner = new Int32Array(count * 3);
  for (let v = 0; v < count * 3; v += 1) {
    const key = `${Math.round(tris[v * 3] * GRID)},${Math.round(tris[v * 3 + 1] * GRID)},${Math.round(tris[v * 3 + 2] * GRID)}`;
    let id = ids.get(key);
    if (id === undefined) ids.set(key, id = ids.size);
    corner[v] = id;
  }
  const used = new Map(); // edge -> [{ t, e, sign }]
  const edgeOf = (t, e) => {
    const p = corner[t * 3 + e];
    const q = corner[t * 3 + ((e + 1) % 3)];
    return { key: Math.min(p, q) * KEY + Math.max(p, q), sign: p < q ? 1 : -1 };
  };
  const flat = (t) => corner[t * 3] === corner[t * 3 + 1] || corner[t * 3 + 1] === corner[t * 3 + 2] || corner[t * 3 + 2] === corner[t * 3];
  for (let t = 0; t < count; t += 1) {
    if (flat(t)) continue;
    for (let e = 0; e < 3; e += 1) {
      const { key, sign } = edgeOf(t, e);
      if (used.has(key)) used.get(key).push({ t, e, sign });
      else used.set(key, [{ t, e, sign }]);
    }
  }
  const parent = Int32Array.from({ length: count }, (_, i) => i);
  const top = (t) => { while (parent[t] !== t) { parent[t] = parent[parent[t]]; t = parent[t]; } return t; };
  for (const uses of used.values()) {
    const pairs = uses.length === 2 ? [[uses[0].t, uses[1].t]] : uses.length > 2 ? pairsAround(tris, uses) : [];
    for (const [a, b] of pairs) parent[top(a)] = top(b);
  }
  const groups = new Map();
  for (let t = 0; t < count; t += 1) {
    if (flat(t)) continue;
    const id = top(t);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(t);
  }
  return [...groups.values()].map((members) => {
    const balance = new Map();
    for (const t of members) for (let e = 0; e < 3; e += 1) {
      const { key, sign } = edgeOf(t, e);
      balance.set(key, (balance.get(key) ?? 0) + sign);
    }
    return { members, closed: [...balance.values()].every((v) => v === 0) };
  });
}

function describe(tris, { members, closed }) {
  const own = new Float32Array(members.length * 9);
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  let six = 0;
  members.forEach((t, n) => {
    const p = tris.subarray(t * 9, t * 9 + 9);
    own.set(p, n * 9);
    for (let i = 0; i < 9; i += 1) {
      if (p[i] < min[i % 3]) min[i % 3] = p[i];
      if (p[i] > max[i % 3]) max[i % 3] = p[i];
    }
    six += p[0] * (p[4] * p[8] - p[5] * p[7]) + p[1] * (p[5] * p[6] - p[3] * p[8]) + p[2] * (p[3] * p[7] - p[4] * p[6]);
  });
  let bvh = null;
  return { closed, tris: own, volumeMm3: six / 6, min, max, get bvh() { bvh ??= buildTriangleBvh(own); return bvh; } };
}

const plane = new Float64Array(4);
const sides = [new Float64Array(3), new Float64Array(3)];
/** Distances of the corners of triangle a from the plane of b, into `out`; false unless a reaches past both sides of it. */
function straddles(tris, a, b, out) {
  // Called for millions of pairs, so no arrays are made here.
  const i = a * 9;
  const j = b * 9;
  const bx = tris[j], by = tris[j + 1], bz = tris[j + 2];
  const ux = tris[j + 3] - bx, uy = tris[j + 4] - by, uz = tris[j + 5] - bz;
  const vx = tris[j + 6] - bx, vy = tris[j + 7] - by, vz = tris[j + 8] - bz;
  let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
  const long = Math.sqrt(nx * nx + ny * ny + nz * nz);
  if (!(long > 1e-9)) return false;
  nx /= long; ny /= long; nz /= long;
  let [low, high] = [false, false];
  for (let k = 0; k < 3; k += 1) {
    const d = (tris[i + k * 3] - bx) * nx + (tris[i + k * 3 + 1] - by) * ny + (tris[i + k * 3 + 2] - bz) * nz;
    out[k] = d;
    if (d > CROSS_MM) high = true; else if (d < -CROSS_MM) low = true;
  }
  plane[0] = nx; plane[1] = ny; plane[2] = nz;
  return low && high;
}

/** Whether two triangles go through each other along more than CROSS_MM, and by more than that on both sides. */
function crosses(tris, a, b) {
  if (!straddles(tris, a, b, sides[0])) return false;
  const [px, py, pz] = plane;
  if (!straddles(tris, b, a, sides[1])) return false;
  const along = [py * plane[2] - pz * plane[1], pz * plane[0] - px * plane[2], px * plane[1] - py * plane[0]];
  const long = Math.hypot(...along);
  if (!(long > 1e-6)) return false;
  // Where each triangle meets the line that both planes share.
  const span = (t, off) => {
    let [from, to] = [Infinity, -Infinity];
    for (let k = 0; k < 3; k += 1) {
      const l = (k + 1) % 3;
      if ((off[k] > 0) === (off[l] > 0)) continue;
      const f = off[k] / (off[k] - off[l]);
      let at = 0;
      for (let i = 0; i < 3; i += 1) at += ((tris[t * 9 + k * 3 + i] * (1 - f) + tris[t * 9 + l * 3 + i] * f) * along[i]) / long;
      from = Math.min(from, at);
      to = Math.max(to, at);
    }
    return [from, to];
  };
  const [p, q] = [span(a, sides[0]), span(b, sides[1])];
  return Math.min(p[1], q[1]) - Math.max(p[0], q[0]) > CROSS_MM;
}

/** A place where the surface goes through itself, or null. */
function crossing(bvh) {
  if (!bvh.root) return null;
  const { triangles: tris, triIndices: order } = bvh;
  const meet = (a, b) => a.minX <= b.maxX && b.minX <= a.maxX && a.minY <= b.maxY && b.minY <= a.maxY && a.minZ <= b.maxZ && b.minZ <= a.maxZ;
  const box = (t, i) => { const v = [tris[t * 9 + i], tris[t * 9 + 3 + i], tris[t * 9 + 6 + i]]; return [Math.min(...v), Math.max(...v)]; };
  const boxes = new Float32Array(bvh.triCount * 6);
  for (let t = 0; t < bvh.triCount; t += 1) for (let i = 0; i < 3; i += 1) [boxes[t * 6 + i], boxes[t * 6 + 3 + i]] = box(t, i);
  const apart = (a, b) => { for (let i = 0; i < 3; i += 1) if (boxes[a * 6 + i] > boxes[b * 6 + 3 + i] || boxes[b * 6 + i] > boxes[a * 6 + 3 + i]) return true; return false; };
  const stack = [[bvh.root, bvh.root]];
  while (stack.length) {
    const [a, b] = stack.pop();
    if (a !== b && !meet(a, b)) continue;
    if (a.left && a === b) stack.push([a.left, a.left], [a.right, a.right], [a.left, a.right]);
    else if (a.left && (!b.left || a.maxX - a.minX + a.maxY - a.minY + a.maxZ - a.minZ >= b.maxX - b.minX + b.maxY - b.minY + b.maxZ - b.minZ)) stack.push([a.left, b], [a.right, b]);
    else if (b.left) stack.push([a, b.left], [a, b.right]);
    else for (let i = a.start; i < a.start + a.count; i += 1) for (let j = a === b ? i + 1 : b.start; j < b.start + b.count; j += 1) {
      const [s, t] = [order[i], order[j]];
      if (!apart(s, t) && crosses(tris, s, t)) return [0, 1, 2].map((k) => Number(((tris[s * 9 + k] + tris[s * 9 + 3 + k] + tris[s * 9 + 6 + k]) / 3).toFixed(2)));
    }
  }
  return null;
}

/** Middles of triangles picked evenly by area, as [{ at, normal }], and the whole area. */
function samplesOf(tris) {
  const areas = new Float64Array(tris.length / 9);
  const normals = [];
  let total = 0;
  for (let t = 0; t < areas.length; t += 1) {
    const [u, v] = [3, 6].map((k) => [0, 1, 2].map((i) => tris[t * 9 + k + i] - tris[t * 9 + i]));
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    areas[t] = Math.hypot(...n) / 2;
    normals.push(n);
    total += areas[t];
  }
  const out = [];
  let sum = 0;
  for (let t = 0; t < areas.length; t += 1) {
    const before = Math.floor((sum / total) * SAMPLES);
    sum += areas[t];
    if (Math.floor((sum / total) * SAMPLES) === before && areas.length > SAMPLES) continue;
    if (!(areas[t] > 0)) continue;
    const at = [0, 1, 2].map((i) => (tris[t * 9 + i] + tris[t * 9 + 3 + i] + tris[t * 9 + 6 + i]) / 3);
    out.push({ at, normal: normals[t].map((v) => v / (2 * areas[t])), area: areas[t] });
  }
  return out;
}

const AROUND = Array.from({ length: 48 }, (_, i) => {
  const z = 1 - (2 * i + 1) / 48;
  const a = i * Math.PI * (3 - Math.sqrt(5));
  return [Math.sqrt(1 - z * z) * Math.cos(a), Math.sqrt(1 - z * z) * Math.sin(a), z];
});
const AXES = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];

/**
 * Whether the part has an almost closed hollow: a good part of its surface sees no way out in
 * any direction. A closed cavity with a hair-thin vent is one, and so is a bent channel.
 */
function hasHiddenHollow(tris) {
  const bvh = buildTriangleBvh(tris);
  const samples = samplesOf(tris);
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const out = ({ at, normal }, dirs) => dirs.some((d) => dot(d, normal) > -1e-6 && raycastBvh(bvh, at.map((v, i) => v + 1e-3 * normal[i]), d) === null);
  let left = samples.filter((s) => !out(s, [s.normal, ...AXES, ...AROUND]));
  if (left.length < 3) return false;
  const holes = cylindersOf(tris).flatMap(({ axis }) => [axis, axis.map((v) => -v)]);
  const dirs = [...new Map(holes.map((d) => [d.map((v) => v.toFixed(3)).join(), d])).values()].slice(0, 60);
  left = left.filter((s) => !out(s, dirs));
  return left.length >= 3 && left.length >= samples.length / 50;
}

/** Whether shell a lies in shell b: most of a few points of its surface do. */
function liesIn(a, b) {
  if (!isInside(a, b)) return false;
  const count = a.tris.length / 9;
  let votes = 0;
  const picks = [0, Math.floor(count / 2), count - 1];
  for (const t of picks) {
    const at = [0, 1, 2].map((i) => (a.tris[t * 9 + i] + a.tris[t * 9 + 3 + i] + a.tris[t * 9 + 6 + i]) / 3);
    if (pointInsideBvh(b.bvh, at)) votes += 1;
  }
  return votes >= 2;
}

/**
 * { volumeMm3, cavities, hidden, shells, problem }. `cavities` counts closed ones, and one more when
 * `hidden` says that there is an almost closed hollow. `volumeMm3` is null when the mesh does not say what is
 * solid, and `problem` then tells why. Triangles are a Float32Array with nine numbers each.
 */
export function solidVolume(tris) {
  const shells = splitShells(tris, Math.floor(tris.length / 9)).map((s) => describe(tris, s));
  const no = (problem) => ({ volumeMm3: null, cavities: 0, hidden: false, shells: shells.length, problem });
  if (!shells.length) return no('The mesh has no surface');
  if (shells.some((s) => !s.closed)) return no('The mesh is not closed, or some triangles face the wrong way, so it has no volume');
  if (shells.length === 1 && shells[0].volumeMm3 <= 0) return no('The mesh is inside out, so it does not say what is solid');

  if (tris.length / 9 > MAX_TRIANGLES) return no(`The mesh has more than ${MAX_TRIANGLES.toLocaleString('en-US')} triangles, too many to check that it does not cross itself`);
  for (const shell of shells) {
    const at = crossing(shell.bvh);
    if (at) return no(`The surface of the mesh goes through itself near (${at.join(', ')}), so it does not say what is solid`);
  }

  let compared = 0;
  let cavities = 0;
  const outer = [];
  const problems = new Set();
  for (const [i, shell] of shells.entries()) {
    let depth = 0;
    for (const [j, other] of shells.entries()) {
      if (i === j || !boxesMeet(shell, other)) continue;
      compared += 1;
      if (compared > MAX_PAIRS) return no(`The mesh has ${shells.length} separate shells, too many to tell which are cavities`);
      if (liesIn(shell, other)) depth += 1;
      // Solids that overlap would be counted twice; ones that only touch are fine.
      else if (j > i && !liesIn(other, shell) && checkMeshPairCollision(shell.bvh, other.bvh).colliding) problems.add('Separate shells of the mesh overlap, so their volume would be counted twice');
    }
    const isCavity = depth % 2 === 1;
    if (!depth) outer.push(shell.tris);
    if (isCavity && shell.volumeMm3 > 0) problems.add('A solid shell lies inside another solid shell, so its volume would be counted twice');
    else if (!isCavity && shell.volumeMm3 <= 0) problems.add('A separate shell of the mesh is inside out, which would take its volume away from the rest');
    else if (isCavity) cavities += 1;
  }
  if (problems.size) return no([...problems].join('. '));
  // Just under every face there must be material. This finds a turned over part that no crossing gave away.
  const all = shells.length === 1 ? shells[0].bvh : buildTriangleBvh(tris);
  const samples = samplesOf(tris);
  const wrong = samples.filter(({ at, normal }) => !pointInsideBvh(all, at.map((v, i) => v - 1e-3 * normal[i])));
  if (wrong.length > Math.max(2, samples.length / 50)) return no('Part of the mesh is inside out or counted twice, so it does not say what is solid');
  const skin = new Float32Array(outer.reduce((n, x) => n + x.length, 0));
  outer.reduce((n, x) => { skin.set(x, n); return n + x.length; }, 0);
  const hidden = hasHiddenHollow(skin);
  return { volumeMm3: shells.reduce((sum, s) => sum + s.volumeMm3, 0), cavities: cavities + (hidden ? 1 : 0), hidden, shells: shells.length, problem: null };
}

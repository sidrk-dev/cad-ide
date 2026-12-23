// Folds a flat pattern back into the solid it should be, and lays that over the mesh of the part.
//
// The pattern is cut along the edges of its bends. Each flat piece is then placed by the bends between it
// and the first one, and each bend becomes an arc, so holes, cutouts and edges end up where the finished
// part has them. How the part lies in the model is found from its straight edges, or from its holes.
import { ShapeUtils } from 'three/src/extras/ShapeUtils.js';
import { buildTriangleBvh } from './geometry-verify.mjs';
import { nearestTriangle } from './mesh-compare.mjs';
import { cylindersOf } from './mesh-features.mjs';

const ARC_STEP = (6 * Math.PI) / 180;
const CIRCLE_MM = 0.02; // how far a side of a drawn hole may lie inside its circle
const SAME_LENGTH_MM = 0.1;
const MAX_CANDIDATES = 1000;
const RIM_SAMPLES = 250;

const sub = (a, b) => a.map((v, i) => v - b[i]);
const dot = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0);
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (v) => { const l = Math.hypot(...v); return v.map((x) => x / l); };
const signedArea = (loop) => loop.reduce((s, p, i) => { const q = loop[(i + 1) % loop.length]; return s + (p[0] * q[1] - q[0] * p[1]) / 2; }, 0);
const middle = (poly) => [0, 1].map((k) => poly.reduce((s, p) => s + p[k], 0) / poly.length);

/** The two sides of a convex polygon at the line n . p = d. */
function split(poly, n, d) {
  const side = poly.map((p) => { const s = dot(n, p) - d; return Math.abs(s) < 1e-7 ? 0 : s; });
  if (side.every((s) => s >= 0)) return [poly];
  if (side.every((s) => s <= 0)) return [poly];
  const [a, b] = [[], []];
  poly.forEach((p, i) => {
    const j = (i + 1) % poly.length;
    if (side[i] >= 0) a.push(p);
    if (side[i] <= 0) b.push(p);
    if (side[i] * side[j] < 0) {
      const f = side[i] / (side[i] - side[j]);
      const at = p.map((v, k) => v + f * (poly[j][k] - v));
      a.push(at);
      b.push(at);
    }
  });
  return [a, b].filter((x) => x.length > 2 && Math.abs(signedArea(x)) > 1e-9);
}
const cutAll = (pieces, n, d) => pieces.flatMap((p) => split(p, n, d));

const circle = ({ x, y, diaMm }) => {
  const steps = Math.max(24, Math.ceil(Math.PI / Math.acos(1 - Math.min(0.5, (2 * CIRCLE_MM) / diaMm))));
  return Array.from({ length: steps }, (_, i) => {
    const a = (i * 2 * Math.PI) / steps;
    return [x + (diaMm / 2) * Math.cos(a), y + (diaMm / 2) * Math.sin(a)];
  });
};
const pointKey = (p) => `${Math.round(p[0] * 1e4)},${Math.round(p[1] * 1e4)}`;
const edgesOf = (poly) => poly.map((p, i) => [p, poly[(i + 1) % poly.length]]);

/**
 * The solid of a flat pattern: `tris`, a list of nine numbers each, with the first flat piece in the plane
 * z = 0, and `rims`, the lines halfway up its cut edges as { from, to, long }. Throws an error with a plain message when the bends do not hang together.
 */
export function foldSheet({ flat, thicknessMm: t, kFactor }) {
  const turned = (loop, sign) => (Math.sign(signedArea(loop)) === sign ? loop : [...loop].reverse());
  const outline = turned(flat.outline, 1);
  const inner = [...(flat.cutouts ?? []), ...(flat.holes ?? []).map(circle)].map((loop) => turned(loop, -1));
  const vectors = (loop) => loop.map(([x, y]) => ({ x, y, equals: (q) => q.x === x && q.y === y }));
  const points = [outline, ...inner].flat();
  let pieces = ShapeUtils.triangulateShape(vectors(outline), inner.map(vectors)).map((f) => f.map((i) => points[i]))
    .filter((p) => Math.abs(signedArea(p)) > 1e-9).map((p) => (signedArea(p) > 0 ? p : [...p].reverse()));

  const bends = (flat.bends ?? []).map(({ line: [a, b], angleDeg, insideRadiusMm, up }) => {
    const along = unit(sub(b, a));
    const angle = (Math.abs(angleDeg) * Math.PI) / 180;
    const across = [-along[1], along[0]];
    return { a, along, across, at: dot(across, a), from: dot(along, a), to: dot(along, b), half: (angle * (insideRadiusMm + (kFactor ?? 0.5) * t)) / 2, angle, inside: insideRadiusMm, up: up !== false };
  });
  for (const b of bends) for (const side of [-1, 1]) pieces = cutAll(pieces, b.across, b.at + side * b.half);
  const bendAt = (p) => bends.findIndex((b) => Math.abs(dot(b.across, p) - b.at) < b.half && dot(b.along, p) > b.from - 1e-3 && dot(b.along, p) < b.to + 1e-3);

  // Flats are pieces that hang together without crossing a bend.
  const owner = pieces.map((p) => bendAt(middle(p)));
  const beside = new Map();
  pieces.forEach((p, i) => edgesOf(p).forEach(([a, b]) => {
    const key = [pointKey(a), pointKey(b)].sort().join(' ');
    if (!beside.has(key)) beside.set(key, []);
    beside.get(key).push(i);
  }));
  const parent = pieces.map((_, i) => i);
  const top = (i) => { while (parent[i] !== i) i = parent[i]; return i; };
  const links = []; // [flat piece, bend, side]
  for (const [i, j] of beside.values()) {
    if (j === undefined) continue;
    if (owner[i] === owner[j]) parent[top(i)] = top(j);
    else for (const [flatOne, bendOne] of [[i, j], [j, i]]) {
      if (owner[flatOne] === -1 && owner[bendOne] !== -1) links.push([flatOne, owner[bendOne], Math.sign(dot(bends[owner[bendOne]].across, middle(pieces[flatOne])) - bends[owner[bendOne]].at)]);
    }
  }

  // A place is a map from (x, y, height in the sheet) to the finished part.
  const same = (p) => p;
  const places = new Map(); // flat -> map
  const arcs = new Map(); // bend -> map
  const areas = new Map();
  pieces.forEach((p, i) => { if (owner[i] === -1) areas.set(top(i), (areas.get(top(i)) ?? 0) + signedArea(p)); });
  if (!areas.size) throw new Error('it has no flat piece');
  const first = [...areas].sort((x, y) => y[1] - x[1])[0][0];
  places.set(first, same);
  const queue = [first];
  while (queue.length) {
    const here = queue.shift();
    const place = places.get(here);
    for (const [piece, index, side] of links) {
      if (top(piece) !== here || arcs.has(index)) continue;
      const b = bends[index];
      /** Bends what lies \`far\` beyond the near edge of the strip; behind its far edge the sheet is flat again. */
      const bendIt = (p) => {
        const far = (p[0] * b.across[0] + p[1] * b.across[1] - b.at) * -side + b.half;
        const share = Math.min(1, Math.max(0, far / (2 * b.half)));
        const turn = share * b.angle;
        const beyond = Math.max(0, far - 2 * b.half);
        const height = b.up ? p[2] : t - p[2]; // measured from the outside of the bend
        const radius = b.inside + t - height;
        const forward = radius * Math.sin(turn) + beyond * Math.cos(turn);
        const rise = b.inside + t - radius * Math.cos(turn) + beyond * Math.sin(turn);
        const start = b.at + side * b.half; // the near edge
        const go = far <= 0 ? far : forward;
        const x = dot(b.along, p.slice(0, 2));
        const y = start - side * go;
        return [b.along[0] * x + b.across[0] * y, b.along[1] * x + b.across[1] * y, far <= 0 ? p[2] : b.up ? rise : t - rise];
      };
      const next = (p) => place(bendIt(p));
      arcs.set(index, next);
      for (const [other, i] of links) {
        if (i !== index || places.has(top(other))) continue;
        places.set(top(other), next);
        queue.push(top(other));
      }
    }
  }
  if ([...areas.keys()].some((k) => !places.has(k)) || bends.some((_, i) => !arcs.has(i))) throw new Error('its bends do not join all of its flat pieces');

  const out = [];
  const rims = [];
  const add = (a, b, c) => out.push(...a, ...b, ...c);
  const solid = (poly, place, open) => {
    const [low, high] = [0, t].map((h) => poly.map((p) => place([...p, h])));
    for (let i = 1; i + 1 < poly.length; i += 1) { add(high[0], high[i], high[i + 1]); add(low[0], low[i + 1], low[i]); }
    poly.forEach((_, i) => {
      if (!open(i)) return;
      const j = (i + 1) % poly.length;
      add(low[i], low[j], high[j]);
      add(low[i], high[j], high[i]);
      const [from, to] = [i, j].map((n) => low[n].map((v, k) => (v + high[n][k]) / 2));
      rims.push({ from, to, long: Math.hypot(...sub(to, from)) });
    });
  };
  pieces.forEach((piece, i) => {
    const rim = new Set(edgesOf(piece).filter(([a, b]) => beside.get([pointKey(a), pointKey(b)].sort().join(' ')).length === 1).map(([a, b]) => [a, b]));
    const onRim = ([a, b]) => [...rim].some(([p, q]) => {
      const u = unit(sub(q, p));
      return [a, b].every((x) => Math.abs(u[0] * (x[1] - p[1]) - u[1] * (x[0] - p[0])) < 1e-6);
    });
    if (owner[i] === -1) { solid(piece, places.get(top(i)), (e) => onRim(edgesOf(piece)[e])); return; }
    const b = bends[owner[i]];
    let strips = [piece];
    const steps = Math.max(1, Math.ceil(b.angle / ARC_STEP));
    for (let s = 1; s < steps; s += 1) strips = cutAll(strips, b.across, b.at - b.half + (s * 2 * b.half) / steps);
    for (const strip of strips) solid(strip, arcs.get(owner[i]), (e) => onRim(edgesOf(strip)[e]));
  });
  return { tris: Float32Array.from(out), rims };
}

// ---------- how the part lies in the model ----------

/** Straight edges between two faces, whole ones, longest first, as { a, b, normals }. */
function longEdges(tris) {
  const edges = new Map();
  for (let i = 0; i + 8 < tris.length; i += 9) {
    const p = [0, 3, 6].map((k) => [tris[i + k], tris[i + k + 1], tris[i + k + 2]]);
    const n = cross(sub(p[1], p[0]), sub(p[2], p[0]));
    if (!(Math.hypot(...n) > 1e-9)) continue;
    const keys = p.map((v) => v.map((x) => Math.round(x * 1e3)).join());
    for (let e = 0; e < 3; e += 1) {
      const f = (e + 1) % 3;
      const key = [keys[e], keys[f]].sort().join(' ');
      if (edges.has(key)) edges.get(key).normals.push(unit(n)); else edges.set(key, { a: p[e], b: p[f], normals: [unit(n)] });
    }
  }
  const lines = new Map();
  for (const { a, b, normals } of edges.values()) {
    if (normals.length !== 2 || dot(...normals) > 0.9) continue;
    let u = unit(sub(b, a));
    const lead = u.findIndex((v) => Math.abs(v) > 1e-4);
    if (u[lead] < 0) u = u.map((v) => -v);
    const foot = sub(a, u.map((v) => v * dot(a, u)));
    const key = [...u.map((v) => Math.round(v * 500)), ...foot.map((v) => Math.round(v * 20)), ...normals.map((n) => n.map((v) => Math.round(v * 20)).join()).sort()].join();
    if (!lines.has(key)) lines.set(key, { u, foot, normals, spans: [] });
    lines.get(key).spans.push([dot(a, u), dot(b, u)].sort((x, y) => x - y));
  }
  const out = [];
  for (const { u, foot, normals, spans } of lines.values()) {
    const at = (s) => foot.map((v, i) => v + s * u[i]);
    let open = null;
    for (const [from, to] of spans.sort((x, y) => x[0] - y[0])) {
      if (open && from <= open[1] + 0.01) { open[1] = Math.max(open[1], to); continue; }
      if (open) out.push({ a: at(open[0]), b: at(open[1]), normals });
      open = [from, to];
    }
    out.push({ a: at(open[0]), b: at(open[1]), normals });
  }
  return out.map((e) => ({ ...e, long: Math.hypot(...sub(e.b, e.a)) })).sort((x, y) => y.long - x.long);
}

/** The motion that takes one right-handed frame to another: { rows, shift }. */
function motion(from, to) {
  const frame = ({ u, n }) => { const x = unit(u); const y = unit(sub(n, x.map((v) => v * dot(n, x)))); return [x, y, cross(x, y)]; };
  const [f, g] = [frame(from), frame(to)];
  const rows = [0, 1, 2].map((i) => [0, 1, 2].map((j) => f.reduce((s, _, k) => s + g[k][i] * f[k][j], 0)));
  const turned = rows.map((r) => dot(r, from.at));
  return { rows, shift: sub(to.at, turned) };
}
export const applyMotion = ({ rows, shift }, tris) => {
  const out = new Float32Array(tris.length);
  for (let i = 0; i + 2 < tris.length; i += 3) for (let r = 0; r < 3; r += 1) out[i + r] = rows[r][0] * tris[i] + rows[r][1] * tris[i + 1] + rows[r][2] * tris[i + 2] + shift[r];
  return out;
};

function* candidates(fold, mesh) {
  const [mine, theirs] = [longEdges(fold), longEdges(mesh)];
  for (const e of mine.slice(0, 12)) {
    for (const f of theirs) {
      if (Math.abs(e.long - f.long) > SAME_LENGTH_MM) continue;
      for (const [start, end] of [[f.a, f.b], [f.b, f.a]]) for (const [n, m] of [f.normals, [...f.normals].reverse()]) {
        const move = motion({ at: e.a, u: sub(e.b, e.a), n: e.normals[0] }, { at: start, u: sub(end, start), n });
        if (dot(move.rows.map((r) => dot(r, e.normals[1])), m) > 0.99 && dot(move.rows.map((r) => dot(r, e.normals[0])), n) > 0.99) yield move;
      }
    }
  }
  // A round part has no straight edge: use pairs of parallel holes or round outsides.
  const round = (tris) => cylindersOf(tris).filter((c) => c.isFull);
  const [p, q] = [round(fold), round(mesh)];
  for (const a of p) for (const b of p) {
    const d = sub(b.centreMm, a.centreMm);
    if (a === b || Math.hypot(...d) < 1) continue;
    for (const c of q) for (const e of q) {
      const f = sub(e.centreMm, c.centreMm);
      if (c === e || Math.abs(Math.hypot(...d) - Math.hypot(...f)) > SAME_LENGTH_MM || Math.abs(a.radiusMm - c.radiusMm) > 0.05) continue;
      for (const s of [1, -1]) yield motion({ at: a.centreMm, u: d, n: a.axis }, { at: c.centreMm, u: f, n: c.axis.map((v) => v * s) });
    }
  }
  for (const a of p) for (const c of q) {
    const n = (axis) => (Math.abs(axis[0]) < 0.7 ? [1, 0, 0] : [0, 1, 0]);
    if (Math.abs(a.radiusMm - c.radiusMm) < 0.05) yield motion({ at: a.centreMm, u: a.axis, n: n(a.axis) }, { at: c.centreMm, u: c.axis, n: n(c.axis) });
  }
}

/**
 * The folded pattern laid over the mesh as well as it goes: { tris, apart }, apart being the share of its
 * cut edges that are off. The middle of a cut edge lies on the mesh only when the mesh is cut there too.
 */
export function layOver({ tris: fold, rims }, mesh, tolMm) {
  const bvh = buildTriangleBvh(mesh);
  const total = rims.reduce((s, r) => s + r.long, 0);
  const step = total / RIM_SAMPLES;
  const picked = [];
  let next = step / 2;
  for (const { from, to, long } of rims) {
    for (; next < long; next += step) picked.push(...from.map((v, i) => v + (next / long) * (to[i] - v)));
    next -= long;
  }
  const sample = Float32Array.from(picked);
  let best = null;
  let tried = 0;
  for (const move of candidates(fold, mesh)) {
    tried += 1;
    if (tried > MAX_CANDIDATES) break;
    const at = applyMotion(move, sample);
    let off = 0;
    for (let i = 0; i + 2 < at.length && off < (best?.off ?? Infinity); i += 3) if (nearestTriangle(bvh, [at[i], at[i + 1], at[i + 2]]).distMm > tolMm) off += 1;
    if (!best || off < best.off) best = { off, move };
    if (!off) break;
  }
  return best && { tris: applyMotion(best.move, fold), apart: best.off / (sample.length / 3) };
}

// Whether two meshes have one surface, however it is cut into triangles.
//
// Points sampled on a surface can miss a small hole, so this does not sample. Each triangle of one mesh
// is cut up by the triangles of the other: what lies within the tolerance of one of them is proven and
// taken away, and only what is left is looked at. A distance to a convex shape is largest at a corner,
// and no distance changes faster than the point moves, so every step is a proof and not an estimate.
import { buildTriangleBvh, closestPointOnTriangle } from './geometry-verify.mjs';

export const SAME_SURFACE_MM = 0.02;
const MAX_STEPS = 400_000; // pieces looked at for one direction before the answer is "not known"
const MAX_PIECES = 4000; // changed pieces that are kept

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const gap = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const cornersOf = (tris, t) => [0, 3, 6].map((k) => [tris[t * 9 + k], tris[t * 9 + k + 1], tris[t * 9 + k + 2]]);

const boxDistanceSq = (n, p) => {
  const x = p[0] < n.minX ? n.minX - p[0] : p[0] > n.maxX ? p[0] - n.maxX : 0;
  const y = p[1] < n.minY ? n.minY - p[1] : p[1] > n.maxY ? p[1] - n.maxY : 0;
  const z = p[2] < n.minZ ? n.minZ - p[2] : p[2] > n.maxZ ? p[2] - n.maxZ : 0;
  return x * x + y * y + z * z;
};

/** The nearest triangle of a tree: { distMm, tri }. */
export function nearestTriangle(bvh, p) {
  let best = Infinity;
  let tri = -1;
  const visit = (node) => {
    if (!node.left) {
      for (let i = node.start; i < node.start + node.count; i += 1) {
        const [a, b, c] = cornersOf(bvh.triangles, bvh.triIndices[i]);
        const q = closestPointOnTriangle(p, a, b, c);
        const d = (p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2 + (p[2] - q[2]) ** 2;
        if (d < best) { best = d; tri = bvh.triIndices[i]; }
      }
      return;
    }
    const [l, r] = [boxDistanceSq(node.left, p), boxDistanceSq(node.right, p)];
    const [first, second, far] = l <= r ? [node.left, node.right, r] : [node.right, node.left, l];
    if (Math.min(l, r) < best) visit(first);
    if (far < best) visit(second);
  };
  if (bvh.root) visit(bvh.root);
  return { distMm: Math.sqrt(best), tri };
}

/** The two sides of a convex polygon at the plane n . p = d: [n . p >= d, the rest]. */
function split(poly, n, d) {
  const side = poly.map((p) => dot(n, p) - d);
  if (side.every((s) => s >= -1e-9)) return [poly, null];
  if (side.every((s) => s <= 1e-9)) return [null, poly];
  const [keep, rest] = [[], []];
  poly.forEach((p, i) => {
    const j = (i + 1) % poly.length;
    if (side[i] >= 0) keep.push(p);
    if (side[i] <= 0) rest.push(p);
    if ((side[i] > 0 && side[j] < 0) || (side[i] < 0 && side[j] > 0)) {
      const f = side[i] / (side[i] - side[j]);
      const at = [0, 1, 2].map((k) => p[k] + f * (poly[j][k] - p[k]));
      keep.push(at);
      rest.push(at);
    }
  });
  return [keep.length > 2 ? keep : null, rest.length > 2 ? rest : null];
}

/** Cut a polygon in two across its longest side. */
export function halve(poly) {
  let long = 0;
  let at = 0;
  poly.forEach((p, i) => { const l = gap(p, poly[(i + 1) % poly.length]); if (l > long) { long = l; at = i; } });
  const [a, b] = [poly[at], poly[(at + 1) % poly.length]];
  const n = sub(b, a);
  return split(poly, n, dot(n, a.map((v, k) => (v + b[k]) / 2))).filter(Boolean);
}

export const middleOf = (poly) => [0, 1, 2].map((k) => poly.reduce((s, p) => s + p[k], 0) / poly.length);
export const reachOf = (poly, c) => Math.max(...poly.map((p) => gap(p, c)));

/** Whether any point of a convex polygon is within `mm` of a triangle tree; when in doubt, yes. */
export function comesWithin(bvh, polygon, mm) {
  const stack = [polygon];
  while (stack.length) {
    const poly = stack.pop();
    const at = middleOf(poly);
    const reach = reachOf(poly, at);
    const { distMm } = nearestTriangle(bvh, at);
    if (distMm <= mm || (reach < 0.2 && distMm - reach <= mm)) return true;
    if (distMm - reach > mm) continue;
    stack.push(...halve(poly));
  }
  return false;
}

const triangleKey = (tris, t) => {
  const p = [0, 3, 6].map((k) => `${Math.round(tris[t * 9 + k] * 1e4)},${Math.round(tris[t * 9 + k + 1] * 1e4)},${Math.round(tris[t * 9 + k + 2] * 1e4)}`);
  return p.sort().join(' ');
};

/**
 * What of surface `a` is farther than tolMm from surface `b`:
 * { complete, maxMm, atMm, pieces: [{ at, distMm, reachMm, poly }] }. No pieces means that there is none.
 */
function notCovered(a, bvh, tolMm, shared, isFacet) {
  const near = 0.8 * tolMm; // what is left of the tolerance pays for the size of the smallest pieces
  const small = 0.2 * tolMm;
  const out = { complete: true, maxMm: 0, atMm: null, facetMm: 0, count: 0, pieces: [] };
  const planes = new Map();
  const planesOf = (t) => {
    if (planes.has(t)) return planes.get(t);
    const p = cornersOf(bvh.triangles, t);
    const n = cross(sub(p[1], p[0]), sub(p[2], p[0]));
    const long = Math.hypot(...n);
    let found = null;
    if (long > 1e-9) {
      const unit = n.map((v) => v / long);
      found = [[unit, dot(unit, p[0]) - near], [unit.map((v) => -v), -dot(unit, p[0]) - near]];
      for (let i = 0; i < 3; i += 1) {
        const edge = sub(p[(i + 1) % 3], p[i]);
        const inward = cross(unit, edge);
        const l = Math.hypot(...inward);
        if (l > 1e-9) found.push([inward.map((v) => v / l), dot(inward, p[i]) / l]);
      }
    }
    if (planes.size > 20_000) planes.clear();
    planes.set(t, found);
    return found;
  };
  const changed = (poly, at, distMm, reachMm) => {
    if (isFacet?.(poly)) { out.facetMm = Math.max(out.facetMm, distMm); return; }
    out.count += 1;
    if (distMm > out.maxMm) { out.maxMm = distMm; out.atMm = at; }
    if (out.pieces.length < MAX_PIECES) out.pieces.push({ at, distMm, reachMm, poly });
  };

  let steps = 0;
  for (let t = 0; t + 8 < a.length; t += 9) {
    if (shared.has(triangleKey(a, t / 9))) continue;
    const stack = [cornersOf(a, t / 9)];
    while (stack.length) {
      steps += 1;
      if (steps > MAX_STEPS) { out.complete = false; return out; }
      const poly = stack.pop();
      const at = middleOf(poly);
      const reach = reachOf(poly, at);
      const { distMm, tri } = nearestTriangle(bvh, at);
      if (distMm > near) {
        // Off, at least here. No point of it is farther off than its farthest corner is from one triangle,
        // so it is cut further only while it could hold the largest distance.
        const most = Math.max(...poly.map((p) => gap(p, closestPointOnTriangle(p, ...cornersOf(bvh.triangles, tri)))));
        const known = Math.max(out.maxMm, out.facetMm, distMm);
        const edgeOfFacet = isFacet?.([at]) && !isFacet(poly);
        if (reach > small && (edgeOfFacet || (reach > known / 8 && most > known * 1.1 + 0.01))) stack.push(...halve(poly));
        else changed(poly, at, distMm, reach);
        continue;
      }
      const corners = cornersOf(bvh.triangles, tri);
      if (poly.every((p) => gap(p, closestPointOnTriangle(p, ...corners)) <= tolMm)) continue; // convex, so all of it
      if (reach <= small) continue;
      const cuts = planesOf(tri);
      let inside = cuts ? poly : null;
      const rest = [];
      for (const [n, d] of cuts ?? []) {
        const [keep, other] = split(inside, n, d);
        if (other) rest.push(other);
        inside = keep;
        if (!inside) break;
      }
      if (inside) stack.push(...rest);
      else stack.push(...halve(poly));
    }
  }
  return out;
}

const moved = (tris, by) => (by ? Float32Array.from(tris, (v, i) => v + by[i % 3]) : tris);

/**
 * Compare two triangle lists, nine numbers each. `shiftMm` moves the first one before.
 * { same, complete, allPieces, toleranceMm, maxMm, atMm, facetMm, gone, added }: `gone` are pieces of the first
 * surface that the second does not have, `added` the other way round. `same` is true only when it is proven.
 * Pieces that `isFacet` accepts lie between a curve and its flat facets; they are not listed, and facetMm
 * says how far they are off. `allPieces` is false when there were too many pieces to list.
 */
export function compareSurfaces(before, after, { tolMm = SAME_SURFACE_MM, shiftMm = null, isFacet = null } = {}) {
  const a = moved(before, shiftMm);
  const keys = (tris) => { const set = new Set(); for (let t = 0; t < tris.length / 9; t += 1) set.add(triangleKey(tris, t)); return set; };
  const [ka, kb] = [keys(a), keys(after)];
  const gone = notCovered(a, buildTriangleBvh(after), tolMm, kb, isFacet);
  const added = notCovered(after, buildTriangleBvh(a), tolMm, ka, isFacet);
  const worst = gone.maxMm >= added.maxMm ? gone : added;
  const complete = gone.complete && added.complete;
  return {
    same: complete && !gone.count && !added.count,
    allPieces: complete && gone.count === gone.pieces.length && added.count === added.pieces.length,
    complete, toleranceMm: tolMm, maxMm: worst.maxMm, atMm: worst.atMm, facetMm: Math.max(gone.facetMm, added.facetMm), gone: gone.pieces, added: added.pieces,
  };
}

// How deep two solids run into each other. Depth at a point is its distance to the surface of the solid
// that it is inside of: a 4 mm screw in a 3.3 mm hole is 0.35 mm deep, whatever its length.
//
// Both surfaces are cut into pieces. A piece is dropped only when no point of it can be deeper than what
// is asked, so nothing small is missed. Two copies in one place have their surfaces together, so points
// in the middle of the material are tried as well: there the depth is the distance to the nearer surface.
import { closestPointOnTriangle, pointInsideBvh, raycastBvh } from './geometry-verify.mjs';
import { halve, middleOf, nearestTriangle, reachOf } from './mesh-compare.mjs';

const MAX_STEPS = 150_000;
const SMALL_MM = 0.004; // a piece this small is judged by its middle

const MAX_MIDDLES = 400; // in each part

/** The deepest of some points half way through each part, as { depthMm, atMm }. */
function middles(x, y) {
  let best = { depthMm: 0, atMm: null };
  for (const [a, b] of [[x, y], [y, x]]) {
    const tris = a.triangles;
    const count = tris.length / 9;
    const every = Math.max(1, Math.ceil(count / MAX_MIDDLES));
    for (let i = 0; i < count; i += every) {
      const [p, q, r] = [0, 3, 6].map((k) => [tris[i * 9 + k], tris[i * 9 + k + 1], tris[i * 9 + k + 2]]);
      const [u, v] = [q, r].map((c) => c.map((w, k) => w - p[k]));
      const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
      const l = Math.hypot(...n);
      if (!(l > 0)) continue;
      const from = p.map((w, k) => (w + q[k] + r[k]) / 3);
      const dir = n.map((w) => -w / l);
      const hit = raycastBvh(a, from, dir, { minDist: 1e-4 });
      if (!hit) continue;
      const at = from.map((w, k) => w + (dir[k] * hit.t) / 2);
      if (!pointInsideBvh(a, at) || !pointInsideBvh(b, at)) continue;
      const depthMm = Math.min(nearestTriangle(a, at).distMm, nearestTriangle(b, at).distMm);
      if (depthMm > best.depthMm) best = { depthMm, atMm: at };
    }
  }
  return best;
}

const reaches = (tris, t, root) => ['X', 'Y', 'Z'].every((axis, k) => (
  Math.max(tris[t + k], tris[t + 3 + k], tris[t + 6 + k]) >= root[`min${axis}`] && Math.min(tris[t + k], tris[t + 3 + k], tris[t + 6 + k]) <= root[`max${axis}`]));

/** Look for the deepest place, and pass over all that is no deeper than enough(deepest so far). */
function search(x, y, enough) {
  const out = { complete: true, ...middles(x, y) };
  let steps = 0;
  for (const [a, b] of [[x, y], [y, x]]) {
    const tris = a.triangles;
    for (let t = 0; t + 8 < tris.length; t += 9) {
      if (!reaches(tris, t, b.root)) continue;
      const stack = [[0, 3, 6].map((k) => [tris[t + k], tris[t + k + 1], tris[t + k + 2]])];
      while (stack.length) {
        steps += 1;
        if (steps > MAX_STEPS) return { ...out, complete: false };
        const poly = stack.pop();
        const at = middleOf(poly);
        const reach = reachOf(poly, at);
        const { distMm, tri } = nearestTriangle(b, at);
        if (reach + distMm <= enough(out.depthMm)) continue;
        const inside = pointInsideBvh(b, at);
        if (inside && distMm > out.depthMm) Object.assign(out, { depthMm: distMm, atMm: at });
        // The distance to one triangle is largest at a corner, and the surface is at least that near.
        const corners = [0, 3, 6].map((k) => [b.triangles[tri * 9 + k], b.triangles[tri * 9 + k + 1], b.triangles[tri * 9 + k + 2]]);
        const farthest = Math.max(...poly.map((p) => { const q = closestPointOnTriangle(p, ...corners); return Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]); }));
        const most = Math.min(farthest, inside ? distMm + reach : reach - distMm);
        if (most > enough(out.depthMm) && reach > SMALL_MM) stack.push(...halve(poly));
      }
    }
  }
  return out;
}

/** How deep two trees overlap, to about 5 % or 0.02 mm: { complete, depthMm, atMm }. For words. */
export const overlapDepth = (x, y) => search(x, y, (deepest) => deepest * 1.05 + 0.02);

/** Whether two trees overlap nowhere by more than limitMm: { ok, complete, depthMm, atMm }. ok means proven. */
export function overlapWithin(x, y, limitMm) {
  // Once it is too deep somewhere, the rest is only for the number that is named.
  const found = search(x, y, (deepest) => (deepest > limitMm + SMALL_MM ? deepest * 1.05 + 0.02 : limitMm));
  const deeper = found.depthMm > limitMm + SMALL_MM;
  return { ...found, complete: found.complete || deeper, ok: found.complete && !deeper };
}

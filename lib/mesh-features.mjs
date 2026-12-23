// Holes and round outsides of a mesh, in the words of a workshop: diameter, place, direction and depth.
//
// Exporters put the corners of a curved face on the true surface, so a circle through the corners has the
// diameter of the design, however coarse the triangles are. How far a flat facet lies inside that circle
// is known too, which tells a coarser export from a part that changed.

const FACET_LIMIT = Math.cos((50 * Math.PI) / 180); // facets that turn by more are corners, not curves
const FLAT = Math.cos((0.05 * Math.PI) / 180);
const FULL_DEG = 330;
const SLIVER_MM = 1e-3;
const MIN_FACETS = 6;
const SMOOTH = Math.cos((6 * Math.PI) / 180);

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (v) => { const l = Math.hypot(...v); return l > 0 ? v.map((x) => x / l) : null; };

/** Corners joined, a normal for each triangle, and its neighbours over each edge. */
function topology(tris) {
  const count = Math.floor(tris.length / 9);
  const ids = new Map();
  const points = [];
  const corner = new Int32Array(count * 3);
  for (let i = 0; i < count * 3; i += 1) {
    const p = [tris[i * 3], tris[i * 3 + 1], tris[i * 3 + 2]];
    const key = p.map((v) => Math.round(v * 1e4)).join();
    if (!ids.has(key)) { ids.set(key, points.length); points.push(p); }
    corner[i] = ids.get(key);
  }
  const normals = [];
  const edges = new Map();
  for (let t = 0; t < count; t += 1) {
    const [a, b, c] = [0, 1, 2].map((k) => points[corner[t * 3 + k]]);
    const n = cross(sub(b, a), sub(c, a));
    // The direction of a sliver is only rounding noise.
    normals.push(Math.hypot(...n) > SLIVER_MM * Math.max(Math.hypot(...sub(b, a)), Math.hypot(...sub(c, b)), Math.hypot(...sub(a, c))) ? unit(n) : null);
    if (!normals[t]) continue;
    for (let e = 0; e < 3; e += 1) {
      const [p, q] = [corner[t * 3 + e], corner[t * 3 + ((e + 1) % 3)]];
      const key = Math.min(p, q) * 2 ** 26 + Math.max(p, q);
      if (edges.has(key)) edges.get(key).push(t); else edges.set(key, [t]);
    }
  }
  const beside = Array.from({ length: count }, () => []);
  for (const [key, list] of edges) {
    if (list.length === 2) { beside[list[0]].push([list[1], key]); beside[list[1]].push([list[0], key]); }
  }
  return { count, points, corner, normals, beside };
}

/** Least squares circle through points of a plane. */
function circleThrough(pts) {
  const n = pts.length;
  const [mx, my] = [0, 1].map((k) => pts.reduce((s, p) => s + p[k], 0) / n);
  let [uu, vv, uv, uuu, vvv, uvv, vuu] = [0, 0, 0, 0, 0, 0, 0];
  for (const [x, y] of pts) {
    const [u, v] = [x - mx, y - my];
    uu += u * u; vv += v * v; uv += u * v; uuu += u ** 3; vvv += v ** 3; uvv += u * v * v; vuu += v * u * u;
  }
  const det = 2 * (uu * vv - uv * uv);
  if (Math.abs(det) < 1e-18) return null;
  const [c, d] = [uuu + uvv, vvv + vuu];
  const [u, v] = [(c * vv - d * uv) / det, (d * uu - c * uv) / det];
  return { x: u + mx, y: v + my, r: Math.sqrt(u * u + v * v + (uu + vv) / n) };
}

const signed = (axis) => { const k = [2, 1, 0].find((i) => Math.abs(axis[i]) > 1e-6); return axis[k] < 0 ? axis.map((v) => -v) : axis; };

/** One cylinder grown from two facets, or null; its cylinder is null when the facets are a slice of a ball or the like. */
function grow(mesh, used, first, second) {
  const { points, corner, normals, beside } = mesh;
  let axis = unit(cross(normals[first], normals[second]));
  if (!axis) return null;
  axis = signed(axis);
  const across = unit(cross(axis, Math.abs(axis[0]) < 0.7 ? [1, 0, 0] : [0, 1, 0]));
  const up = cross(axis, across);
  const flat = (id) => [dot(points[id], across), dot(points[id], up)];
  const cornersOf = (t) => [corner[t * 3], corner[t * 3 + 1], corner[t * 3 + 2]];
  const isWall = (t) => normals[t] && Math.abs(dot(normals[t], axis)) < 0.004;
  if (!isWall(first) || !isWall(second)) return null;

  let circle = circleThrough([...new Set([...cornersOf(first), ...cornersOf(second)])].map(flat));
  if (!circle || !(circle.r < 1e4)) return null;
  let members = [];
  // Other triangles of the same facet would only fail in the same way, so they need not be tried.
  const fail = () => ({ members: members.filter((t) => dot(normals[t], normals[first]) > FLAT), cylinder: null });
  for (const loose of [0.05 + 0.02 * circle.r, 0.006 + 0.0005 * circle.r]) {
    const { x, y, r } = circle;
    const on = (t) => cornersOf(t).every((id) => { const [u, v] = flat(id); return Math.abs(Math.hypot(u - x, v - y) - r) <= loose; });
    if (!on(first) || !on(second)) return members.length ? fail() : null;
    const seen = new Set([first, second]);
    const queue = [first, second];
    while (queue.length) {
      const t = queue.pop();
      for (const [next] of beside[t]) {
        if (seen.has(next) || used[next] || !isWall(next) || dot(normals[t], normals[next]) < FACET_LIMIT || !on(next)) continue;
        seen.add(next);
        queue.push(next);
      }
    }
    members = [...seen];
    const ids = new Set(members.flatMap(cornersOf));
    circle = circleThrough([...ids].map(flat));
    if (!circle) return fail();
  }
  const { x, y, r } = circle;
  // How far the corners are from the circle: next to nothing, unless somebody cut the facets again.
  const looseMm = Math.max(...members.flatMap(cornersOf).map((id) => { const [u, v] = flat(id); return Math.abs(Math.hypot(u - x, v - y) - r); }));
  const spans = []; // the angle that each facet covers
  let [from, to] = [Infinity, -Infinity];
  let inward = 0;
  for (const t of members) {
    const at = cornersOf(t).map((id) => { const [u, v] = flat(id); return Math.atan2(v - y, u - x); });
    const mid = cornersOf(t).map(flat);
    const middle = Math.atan2(mid.reduce((s, p) => s + p[1], 0) / 3 - y, mid.reduce((s, p) => s + p[0], 0) / 3 - x);
    const away = at.map((a) => { const d = a - middle; return Math.atan2(Math.sin(d), Math.cos(d)); });
    const [lo, hi] = [Math.min(...away) + middle, Math.max(...away) + middle];
    spans.push([lo, hi], ...(lo < -Math.PI ? [[lo + 2 * Math.PI, hi + 2 * Math.PI]] : []), ...(hi > Math.PI ? [[lo - 2 * Math.PI, hi - 2 * Math.PI]] : []));
    if (dot(normals[t], across) * Math.cos(middle) + dot(normals[t], up) * Math.sin(middle) < 0) inward += 1;
    for (const id of cornersOf(t)) { const h = dot(points[id], axis); if (h < from) from = h; if (h > to) to = h; }
  }
  const widest = Math.max(...spans.map(([lo, hi]) => hi - lo));
  let covered = 0;
  let facets = 0;
  let end = -Math.PI;
  for (const [lo, hi] of spans.sort((a, b) => a[0] - b[0])) {
    const gain = Math.min(hi, Math.PI) - Math.max(lo, end);
    if (gain > 1e-6) { covered += gain; end = Math.min(hi, Math.PI); if (gain > 0.02) facets += 1; }
  }
  const total = (covered * 180) / Math.PI;
  if (facets < 2 || !(to - from > 1e-3)) return fail();
  // One ring of a ball or a bent tube looks like a short cylinder, but the surface goes on beyond its ends.
  if (to - from < r) {
    const own = new Set(members);
    const beyond = members.flatMap((t) => beside[t].filter(([next]) => !own.has(next) && normals[next]).map(([next]) => dot(normals[t], normals[next]) > SMOOTH));
    if (beyond.filter(Boolean).length > beyond.length / 2) return { members, cylinder: null };
  }
  const at = (h) => [0, 1, 2].map((k) => across[k] * x + up[k] * y + axis[k] * h);
  return {
    members,
    cylinder: {
      axis, radiusMm: r, fromMm: from, toMm: to, centreMm: at((from + to) / 2), isHole: inward > members.length / 2,
      isFull: total >= FULL_DEG && facets >= MIN_FACETS, arcDeg: Math.min(360, total), looseMm, facetMm: r * (1 - Math.cos(widest / 2)),
    },
  };
}

/** Distance between two parallel axes. */
export function axisDistance(a, b) {
  const d = sub(b.centreMm, a.centreMm);
  const along = dot(d, a.axis);
  return Math.sqrt(Math.max(0, dot(d, d) - along * along));
}
const parallel = (a, b) => Math.abs(dot(a.axis, b.axis)) > 0.99999;

/** Every cylinder of a mesh, full or in part: walls of holes, pins, rounded corners. */
export function cylindersOf(tris) {
  const mesh = topology(tris);
  const used = new Uint8Array(mesh.count);
  const found = [];
  // Whole cylinders first, so that a piece of a rounding beside one cannot take some of its facets.
  for (const whole of [true, false]) {
    const tried = new Uint8Array(mesh.count);
    for (let t = 0; t < mesh.count; t += 1) {
      if (used[t] || tried[t] || !mesh.normals[t]) continue;
      for (const [next] of mesh.beside[t]) {
        if (used[next] || !mesh.normals[next]) continue;
        const turn = dot(mesh.normals[t], mesh.normals[next]);
        if (turn > FLAT || turn < FACET_LIMIT) continue;
        const one = grow(mesh, used, t, next);
        if (!one) continue;
        const keep = whole ? one.cylinder?.isFull : true;
        for (const m of one.members) { tried[m] = 1; if (keep) used[m] = 1; }
        if (keep && one.cylinder) found.push(one.cylinder);
        break;
      }
    }
  }
  // A wall in several pieces on one axis, such as two halves or both sides of a slot through it, is one.
  const out = [];
  for (const c of found.sort((a, b) => b.arcDeg - a.arcDeg)) {
    const same = out.find((o) => o.isHole === c.isHole && parallel(o, c) && Math.abs(o.radiusMm - c.radiusMm) < 0.01 && axisDistance(o, c) < 0.01
      && c.fromMm <= o.toMm + 0.01 && c.toMm >= o.fromMm - 0.01 && (!o.isFull || !c.isFull));
    if (!same) { out.push({ ...c }); continue; }
    same.arcDeg = Math.min(360, same.arcDeg + (same.isFull ? 0 : c.arcDeg));
    same.isFull ||= same.arcDeg >= FULL_DEG;
    same.fromMm = Math.min(same.fromMm, c.fromMm);
    same.toMm = Math.max(same.toMm, c.toMm);
    same.facetMm = Math.max(same.facetMm, c.facetMm);
    const h = dot(same.centreMm, same.axis);
    same.centreMm = same.centreMm.map((v, k) => v + same.axis[k] * ((same.fromMm + same.toMm) / 2 - h));
  }
  return out;
}

const SAME_MM = 0.02;
// Corners of a curve lie on the true surface, so these can be much finer than a facet.
const SAME_DIAMETER_MM = 0.005;
const SAME_PLACE_MM = 0.01;

/**
 * Pairs the cylinders of two meshes: { same, resized, moved, deeper, gone, added }, each entry with
 * `before` and `after`. Equal ones first, then those in one place, then the nearest of one size. The last
 * argument says how far equal ones may differ.
 */
export function matchCylinders(before, after, { diameterMm = SAME_DIAMETER_MM, placeMm = SAME_PLACE_MM, endsMm = SAME_MM } = {}) {
  const left = new Set(before);
  const right = new Set(after);
  const out = { same: [], resized: [], moved: [], deeper: [], gone: [], added: [] };
  const take = (name, fits, cost) => {
    const pairs = [];
    for (const a of left) for (const b of right) {
      if (a.isHole === b.isHole && a.isFull === b.isFull && parallel(a, b) && fits(a, b)) pairs.push([cost(a, b), a, b]);
    }
    for (const [, a, b] of pairs.sort((x, y) => x[0] - y[0])) {
      if (!left.has(a) || !right.has(b)) continue;
      left.delete(a);
      right.delete(b);
      out[name].push({ before: a, after: b });
    }
  };
  const size = (a, b) => 2 * Math.abs(a.radiusMm - b.radiusMm);
  const ends = (a, b) => {
    const flip = dot(a.axis, b.axis) < 0 ? -1 : 1;
    const own = [a.fromMm, a.toMm];
    const other = flip > 0 ? [b.fromMm, b.toMm] : [-b.toMm, -b.fromMm];
    return Math.max(Math.abs(own[0] - other[0]), Math.abs(own[1] - other[1]));
  };
  const turn = (a, b) => a.isFull || Math.abs(a.arcDeg - b.arcDeg) < 8;
  const overlap = (a, b) => dot(sub(b.centreMm, a.centreMm), a.axis) ** 2 < ((a.toMm - a.fromMm + b.toMm - b.fromMm) / 2) ** 2;
  const sameSize = (a, b) => size(a, b) <= diameterMm + 2 * (a.looseMm + b.looseMm);
  take('same', (a, b) => sameSize(a, b) && axisDistance(a, b) <= placeMm + a.looseMm + b.looseMm && ends(a, b) <= endsMm && turn(a, b), ends);
  take('deeper', (a, b) => sameSize(a, b) && axisDistance(a, b) <= placeMm && turn(a, b) && overlap(a, b), ends);
  take('resized', (a, b) => a.isFull && axisDistance(a, b) <= placeMm && overlap(a, b), size);
  take('moved', (a, b) => a.isFull && sameSize(a, b), (a, b) => Math.hypot(...sub(b.centreMm, a.centreMm)));
  out.gone = [...left].map((a) => ({ before: a, after: null }));
  out.added = [...right].map((b) => ({ before: null, after: b }));
  return out;
}

/** Whether all of a polygon lies where only the facets of a cylinder that both meshes have differ. */
export function onSharedCurve(poly, shared, tolMm = SAME_MM) {
  return shared.some(({ before: c, after }) => {
    const sag = Math.max(c.facetMm, after.facetMm);
    return poly.every((p) => {
      const d = sub(p, c.centreMm);
      const along = dot(d, c.axis);
      const r = Math.sqrt(Math.max(0, dot(d, d) - along * along));
      return r <= c.radiusMm + tolMm && r >= c.radiusMm - sag - tolMm && Math.abs(along) <= (c.toMm - c.fromMm) / 2 + tolMm;
    });
  });
}

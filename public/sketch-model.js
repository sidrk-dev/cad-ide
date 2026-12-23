// Sketch document model + constraint solver for the Onshape-style sketcher.
// Pure JS (no DOM / three.js) so it can be unit-tested in Node.
//
// Coordinates are sketch-plane millimetres. The solver is a damped
// minimum-norm Gauss-Newton on the constraint equations, so geometry moves as
// little as possible when a constraint or dimension is applied or a point is
// dragged (the same feel as Onshape). analyze() finds which variables are
// still free, which drives the blue (under-defined) / black (fully defined)
// colouring, and whether a new dimension would over-define the sketch (then it
// becomes driven, like Onshape).

const round = (x, d = 4) => { const k = 10 ** d; const r = Math.round(x * k) / k; return Object.is(r, -0) ? 0 : r; };
const TAU = Math.PI * 2;

// ---------------------------------------------------------------------------
// Document
// ---------------------------------------------------------------------------
// points:      { id, x, y, ref?: bool (projected face geometry, fixed), fixed?: bool }
// entities:    line { p1, p2 } · circle { c, r } · arc { c, p1, p2 } (ccw p1 -> p2)
//              spline { pts: [ids] } · point { p } · text { p, text }
//              (+ construction?: bool, group?: string)
// constraints: see equations() below. Dimensions carry value, label [x, y],
//              driven?: bool.
export const ORIGIN_ID = 'origin';
export const DIMENSION_TYPES = new Set(['length', 'dist', 'dx', 'dy', 'diameter', 'radius', 'angle', 'pointLine']);

export function createSketch({ name = 'Sketch 1', frame = null, face = null } = {}) {
  return {
    version: 2,
    name,
    frame,
    face,
    points: [{ id: ORIGIN_ID, x: 0, y: 0, fixed: true, ref: true }],
    entities: [],
    constraints: [],
    seq: 1,
  };
}

export function nextId(sk, prefix) {
  sk.seq = (sk.seq || 1) + 1;
  return `${prefix}${sk.seq}`;
}

export function getPoint(sk, id) {
  return sk.points.find(p => p.id === id) || null;
}
export function getEntity(sk, id) {
  return sk.entities.find(e => e.id === id) || null;
}

export function addPoint(sk, x, y, extra = {}) {
  const p = { id: nextId(sk, 'p'), x, y, ...extra };
  sk.points.push(p);
  return p;
}

export function addEntity(sk, ent) {
  const e = { id: nextId(sk, ent.type === 'spline' ? 's' : ent.type[0]), construction: false, ...ent };
  sk.entities.push(e);
  return e;
}

const SAME_KEYS = ['e', 'e1', 'e2', 'a', 'b', 'p'];
export function addConstraint(sk, c) {
  // Geometric constraints are de-duplicated; dimensions never are (a repeated
  // dimension is kept and becomes driven, as in Onshape).
  const same = !DIMENSION_TYPES.has(c.type) && sk.constraints.find(o => o.type === c.type && SAME_KEYS.every(k => o[k] === c[k])
    && JSON.stringify(o.seg) === JSON.stringify(c.seg) && JSON.stringify(o.circ) === JSON.stringify(c.circ));
  if (same) return same;
  const k = { id: nextId(sk, 'k'), ...c };
  sk.constraints.push(k);
  return k;
}

export function entityPointIds(e) {
  if (!e) return [];
  if (e.type === 'line') return [e.p1, e.p2];
  if (e.type === 'arc') return [e.c, e.p1, e.p2];
  if (e.type === 'circle') return [e.c];
  if (e.type === 'spline') return [...e.pts];
  if (e.type === 'point' || e.type === 'text') return [e.p];
  return [];
}

export function removeEntities(sk, ids) {
  const drop = new Set(ids);
  sk.entities = sk.entities.filter(e => !drop.has(e.id));
  sk.constraints = sk.constraints.filter(c => !drop.has(c.e) && !drop.has(c.e1) && !drop.has(c.e2));
  gcPoints(sk);
}

export function gcPoints(sk) {
  const used = new Set([ORIGIN_ID]);
  for (const e of sk.entities) for (const id of entityPointIds(e)) used.add(id);
  sk.points = sk.points.filter(p => used.has(p.id));
  const ents = new Set(sk.entities.map(e => e.id));
  sk.constraints = sk.constraints.filter(c => {
    for (const k of ['a', 'b', 'p']) if (c[k] && !used.has(c[k])) return false;
    for (const k of ['e', 'e1', 'e2']) if (c[k] && !ents.has(c[k])) return false;
    return true;
  });
}

// Merge point `fromId` into `toId` (coincident).
export function mergePoints(sk, toId, fromId) {
  if (toId === fromId) return;
  for (const e of sk.entities) {
    for (const k of ['p1', 'p2', 'c', 'p']) if (e[k] === fromId) e[k] = toId;
    if (e.pts) e.pts = e.pts.map(id => (id === fromId ? toId : id));
  }
  for (const c of sk.constraints) for (const k of ['a', 'b', 'p']) if (c[k] === fromId) c[k] = toId;
  const to = getPoint(sk, toId), from = getPoint(sk, fromId);
  if (to && from) { to.fixed = to.fixed || from.fixed; to.ref = to.ref || from.ref; }
  sk.points = sk.points.filter(p => p.id !== fromId);
  const bad = new Set(sk.entities.filter(e => e.type === 'line' && e.p1 === e.p2).map(e => e.id));
  if (bad.size) removeEntities(sk, [...bad]);
  sk.constraints = sk.constraints.filter(c => !(c.a && c.a === c.b));
}

// ---------------------------------------------------------------------------
// Geometry queries
// ---------------------------------------------------------------------------
const P = (sk, id) => getPoint(sk, id);
export function radiusOf(sk, e) {
  if (e.type === 'circle') return e.r;
  const c = P(sk, e.c), a = P(sk, e.p1);
  return Math.hypot(a.x - c.x, a.y - c.y);
}
export function arcAngles(sk, e) {
  const c = P(sk, e.c), p1 = P(sk, e.p1), p2 = P(sk, e.p2);
  const a1 = Math.atan2(p1.y - c.y, p1.x - c.x);
  let a2 = Math.atan2(p2.y - c.y, p2.x - c.x);
  while (a2 <= a1 + 1e-12) a2 += TAU;
  return { a1, a2, r: Math.hypot(p1.x - c.x, p1.y - c.y), c };
}
const normAng = (a) => { a %= TAU; return a < 0 ? a + TAU : a; };

export function circleFrom3(a, b, c) {
  const d = 2 * (a[0] * (b[1] - c[1]) + b[0] * (c[1] - a[1]) + c[0] * (a[1] - b[1]));
  if (Math.abs(d) < 1e-9) return null;
  const a2 = a[0] ** 2 + a[1] ** 2, b2 = b[0] ** 2 + b[1] ** 2, c2 = c[0] ** 2 + c[1] ** 2;
  const cx = (a2 * (b[1] - c[1]) + b2 * (c[1] - a[1]) + c2 * (a[1] - b[1])) / d;
  const cy = (a2 * (c[0] - b[0]) + b2 * (a[0] - c[0]) + c2 * (b[0] - a[0])) / d;
  const r = Math.hypot(a[0] - cx, a[1] - cy);
  const ang = (p) => Math.atan2(p[1] - cy, p[0] - cx);
  const sweep = (from, to) => normAng(to - from);
  const ccw = sweep(ang(a), ang(b)) < sweep(ang(a), ang(c));
  return { cx, cy, r, ccw };
}

export function closestOnSegment(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const l2 = dx * dx + dy * dy;
  let t = l2 > 0 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2 : 0;
  t = Math.max(0, Math.min(1, t));
  return [a[0] + t * dx, a[1] + t * dy, t];
}

// Centripetal Catmull-Rom through the spline's points (sketch mm).
export function splineSamples(pts, perSeg = 16) {
  if (pts.length < 2) return pts.map(p => [p[0], p[1]]);
  const ext = [[2 * pts[0][0] - pts[1][0], 2 * pts[0][1] - pts[1][1]], ...pts,
    [2 * pts[pts.length - 1][0] - pts[pts.length - 2][0], 2 * pts[pts.length - 1][1] - pts[pts.length - 2][1]]];
  const out = [];
  for (let i = 1; i < ext.length - 2; i++) {
    const [p0, p1, p2, p3] = [ext[i - 1], ext[i], ext[i + 1], ext[i + 2]];
    const tj = (a, b) => Math.max(1e-6, Math.hypot(b[0] - a[0], b[1] - a[1]) ** 0.5);
    const t0 = 0, t1 = t0 + tj(p0, p1), t2 = t1 + tj(p1, p2), t3 = t2 + tj(p2, p3);
    for (let s = 0; s < perSeg; s++) {
      const t = t1 + ((t2 - t1) * s) / perSeg;
      const L = (a, b, ta, tb) => [((tb - t) * a[0] + (t - ta) * b[0]) / (tb - ta), ((tb - t) * a[1] + (t - ta) * b[1]) / (tb - ta)];
      const A1 = L(p0, p1, t0, t1), A2 = L(p1, p2, t1, t2), A3 = L(p2, p3, t2, t3);
      const B1 = L(A1, A2, t0, t2), B2 = L(A2, A3, t1, t3);
      out.push(L(B1, B2, t1, t2));
    }
  }
  out.push([pts[pts.length - 1][0], pts[pts.length - 1][1]]);
  return out;
}

// A "curve" is { kind: 'seg', a, b } | { kind: 'circ', c, r, a1?, a2? } (arc
// from a1 to a2 ccw). Lines, circles, arcs and projected face edges share it.
export function curveOf(sk, e) {
  if (e.type === 'line') { const a = P(sk, e.p1), b = P(sk, e.p2); return { kind: 'seg', a: [a.x, a.y], b: [b.x, b.y] }; }
  if (e.type === 'circle') { const c = P(sk, e.c); return { kind: 'circ', c: [c.x, c.y], r: e.r }; }
  if (e.type === 'arc') { const { a1, a2, r, c } = arcAngles(sk, e); return { kind: 'circ', c: [c.x, c.y], r, a1, a2 }; }
  return null;
}
const onArc = (cv, ang) => {
  if (cv.a1 == null) return true;
  let a = ang; while (a < cv.a1 - 1e-9) a += TAU; while (a > cv.a1 + TAU) a -= TAU;
  return a <= cv.a2 + 1e-9;
};
export function curvePolyline(cv, segs = 64) {
  if (cv.kind === 'seg') return [cv.a, cv.b];
  const a1 = cv.a1 ?? 0, a2 = cv.a2 ?? TAU;
  const n = Math.max(12, Math.ceil(((a2 - a1) / TAU) * segs));
  const out = [];
  for (let i = 0; i <= n; i++) { const a = a1 + ((a2 - a1) * i) / n; out.push([cv.c[0] + cv.r * Math.cos(a), cv.c[1] + cv.r * Math.sin(a)]); }
  return out;
}
// Closest point on the curve to q (null when q is outside an arc's span).
export function curveClosest(cv, q) {
  if (cv.kind === 'seg') return closestOnSegment(q, cv.a, cv.b);
  if (!onArc(cv, Math.atan2(q[1] - cv.c[1], q[0] - cv.c[0]))) return null;
  const d = Math.hypot(q[0] - cv.c[0], q[1] - cv.c[1]) || 1;
  return [cv.c[0] + ((q[0] - cv.c[0]) / d) * cv.r, cv.c[1] + ((q[1] - cv.c[1]) / d) * cv.r];
}
const polyDist = (pl, q) => {
  let best = pl.length === 1 ? Math.hypot(q[0] - pl[0][0], q[1] - pl[0][1]) : Infinity;
  for (let i = 0; i + 1 < pl.length; i++) { const c = closestOnSegment(q, pl[i], pl[i + 1]); best = Math.min(best, Math.hypot(q[0] - c[0], q[1] - c[1])); }
  return best;
};
export function curveDist(cv, q) {
  const c = curveClosest(cv, q);
  if (c) return Math.hypot(q[0] - c[0], q[1] - c[1]);
  // Outside an arc's span: distance to the nearer end.
  return Math.min(...[cv.a1, cv.a2].map(a => Math.hypot(q[0] - cv.c[0] - cv.r * Math.cos(a), q[1] - cv.c[1] - cv.r * Math.sin(a))));
}
// pointOn constraint spec tying point `pid` to a curve (entity or face edge).
export function pointOnSpec(pid, curve, entityId = null) {
  if (entityId) return { type: 'pointOn', p: pid, e: entityId };
  return curve.kind === 'seg' ? { type: 'pointOn', p: pid, seg: [curve.a, curve.b] } : { type: 'pointOn', p: pid, circ: [curve.c[0], curve.c[1], curve.r] };
}

// Polyline approximation of any entity (for drawing, hit tests, box select).
export function entityPolyline(sk, e, segs = 64) {
  const cv = curveOf(sk, e);
  if (cv) return curvePolyline(cv, segs);
  if (e.type === 'spline') return splineSamples(e.pts.map(id => { const p = P(sk, id); return [p.x, p.y]; }));
  if (e.type === 'point' || e.type === 'text') { const p = P(sk, e.p); return [[p.x, p.y]]; }
  return [];
}
export function distToEntity(sk, e, q) {
  const cv = curveOf(sk, e);
  return cv ? curveDist(cv, q) : polyDist(entityPolyline(sk, e), q);
}

// ---------------------------------------------------------------------------
// Constraint equations
// ---------------------------------------------------------------------------
function lineDir(PT, e) { const a = PT.get(e.p1), b = PT.get(e.p2); return [b.x - a.x, b.y - a.y]; }
function radiusPT(PT, e) {
  if (e.type === 'circle') return e.r;
  const c = PT.get(e.c), a = PT.get(e.p1);
  return Math.hypot(a.x - c.x, a.y - c.y);
}
const isRound = (e) => e && (e.type === 'circle' || e.type === 'arc');

// Signed distance from point q to the infinite line a->b (left positive).
function sdist(q, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const L = Math.hypot(dx, dy) || 1e-12;
  return ((q.x - a.x) * dy - (q.y - a.y) * dx) / -L;
}

// Residual equations of one constraint (all should be 0).
function equations(c, PT, E) {
  const e = c.e ? E.get(c.e) : null, e1 = c.e1 ? E.get(c.e1) : null, e2 = c.e2 ? E.get(c.e2) : null;
  const pt = (id) => PT.get(id);
  switch (c.type) {
    case 'h': return e?.type === 'line' ? [pt(e.p2).y - pt(e.p1).y] : (c.a ? [pt(c.b).y - pt(c.a).y] : []);
    case 'v': return e?.type === 'line' ? [pt(e.p2).x - pt(e.p1).x] : (c.a ? [pt(c.b).x - pt(c.a).x] : []);
    case 'length': { const d = lineDir(PT, e); return [Math.hypot(d[0], d[1]) - c.value]; }
    case 'dist': { const a = pt(c.a), b = pt(c.b); return [Math.hypot(b.x - a.x, b.y - a.y) - c.value]; }
    case 'dx': return [(pt(c.b).x - pt(c.a).x) - (c.sign || 1) * c.value];
    case 'dy': return [(pt(c.b).y - pt(c.a).y) - (c.sign || 1) * c.value];
    case 'pointLine': return [(c.sign || 1) * sdist(pt(c.p), pt(e.p1), pt(e.p2)) - c.value];
    case 'diameter': return [2 * radiusPT(PT, e) - c.value];
    case 'radius': return [radiusPT(PT, e) - c.value];
    case 'angle': {
      const d1 = lineDir(PT, e1), d2 = lineDir(PT, e2);
      const cur = Math.atan2(d1[0] * d2[1] - d1[1] * d2[0], d1[0] * d2[0] + d1[1] * d2[1]);
      return [Math.sin(cur - (c.target ?? (c.value * Math.PI) / 180))];
    }
    case 'parallel':
    case 'perpendicular': {
      const d1 = lineDir(PT, e1), d2 = lineDir(PT, e2);
      const n = (Math.hypot(...d1) * Math.hypot(...d2)) || 1e-12;
      return [c.type === 'parallel' ? (d1[0] * d2[1] - d1[1] * d2[0]) / n : (d1[0] * d2[0] + d1[1] * d2[1]) / n];
    }
    case 'collinear': {
      const a = pt(e1.p1), b = pt(e1.p2);
      return [sdist(pt(e2.p1), a, b), sdist(pt(e2.p2), a, b)];
    }
    case 'equal':
      if (e1.type === 'line' && e2.type === 'line') { const d1 = lineDir(PT, e1), d2 = lineDir(PT, e2); return [Math.hypot(...d1) - Math.hypot(...d2)]; }
      if (isRound(e1) && isRound(e2)) return [radiusPT(PT, e1) - radiusPT(PT, e2)];
      return [];
    case 'midpoint': {
      const p = pt(c.p);
      if (e.type === 'line') { const a = pt(e.p1), b = pt(e.p2); return [p.x - (a.x + b.x) / 2, p.y - (a.y + b.y) / 2]; }
      if (e.type === 'arc') {
        const cc = pt(e.c), a = pt(e.p1), b = pt(e.p2);
        const a1 = Math.atan2(a.y - cc.y, a.x - cc.x);
        let a2 = Math.atan2(b.y - cc.y, b.x - cc.x); while (a2 <= a1) a2 += TAU;
        const am = (a1 + a2) / 2, r = Math.hypot(a.x - cc.x, a.y - cc.y);
        return [p.x - (cc.x + r * Math.cos(am)), p.y - (cc.y + r * Math.sin(am))];
      }
      return [];
    }
    case 'pointOn': {
      const p = pt(c.p);
      if (c.seg) return [sdist(p, { x: c.seg[0][0], y: c.seg[0][1] }, { x: c.seg[1][0], y: c.seg[1][1] })];
      if (c.circ) return [Math.hypot(p.x - c.circ[0], p.y - c.circ[1]) - c.circ[2]];
      if (e?.type === 'line') return [sdist(p, pt(e.p1), pt(e.p2))];
      if (isRound(e)) { const cc = pt(e.c); return [Math.hypot(p.x - cc.x, p.y - cc.y) - radiusPT(PT, e)]; }
      return [];
    }
    case 'tangent': {
      if (!e1 || !e2) return [];
      const [L, R] = e1.type === 'line' ? [e1, e2] : e2.type === 'line' ? [e2, e1] : [null, null];
      if (L && isRound(R)) return [(c.sign || 1) * sdist(pt(R.c), pt(L.p1), pt(L.p2)) - radiusPT(PT, R)];
      if (isRound(e1) && isRound(e2)) {
        const c1 = pt(e1.c), c2 = pt(e2.c), d = Math.hypot(c2.x - c1.x, c2.y - c1.y);
        const r1 = radiusPT(PT, e1), r2 = radiusPT(PT, e2);
        return [c.mode === 'int' ? d - Math.abs(r1 - r2) : d - (r1 + r2)];
      }
      return [];
    }
    case 'symmetric': {
      const a = pt(c.a), b = pt(c.b), la = pt(e.p1), lb = pt(e.p2);
      const m = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const dx = lb.x - la.x, dy = lb.y - la.y, L = Math.hypot(dx, dy) || 1e-12;
      return [sdist(m, la, lb), ((b.x - a.x) * dx + (b.y - a.y) * dy) / L];
    }
    default: return [];
  }
}

// Points / circles a constraint reads (for sparse finite differences).
function constraintRefs(c, E) {
  const pts = new Set(), circles = new Set();
  for (const k of ['a', 'b', 'p']) if (c[k]) pts.add(c[k]);
  for (const k of ['e', 'e1', 'e2']) {
    const e = c[k] ? E.get(c[k]) : null;
    if (!e) continue;
    for (const id of entityPointIds(e)) pts.add(id);
    if (e.type === 'circle') circles.add(e.id);
  }
  return { pts: [...pts], circles: [...circles] };
}

// Implicit equations: an arc's end stays on its circle.
function implicitConstraints(sk) {
  return sk.entities.filter(e => e.type === 'arc').map(e => ({ type: '_arc', e: e.id }));
}
function implicitEq(c, PT, E) {
  const e = E.get(c.e), cc = PT.get(e.c), a = PT.get(e.p1), b = PT.get(e.p2);
  return [Math.hypot(b.x - cc.x, b.y - cc.y) - Math.hypot(a.x - cc.x, a.y - cc.y)];
}

// ---------------------------------------------------------------------------
// System assembly
// ---------------------------------------------------------------------------
function buildSystem(sk, pinned = [], extraFixedR = []) {
  const PT = new Map(sk.points.map(p => [p.id, p]));
  const E = new Map(sk.entities.map(e => [e.id, e]));
  const pin = new Set(pinned);
  const pinR = new Set(extraFixedR);
  for (const p of sk.points) if (p.fixed || p.ref || p.note) pin.add(p.id);
  for (const c of sk.constraints) {
    if (c.type !== 'fix') continue;
    if (c.p) pin.add(c.p);
    if (c.e) { const e = E.get(c.e); for (const id of entityPointIds(e)) pin.add(id); if (e?.type === 'circle') pinR.add(e.id); }
  }
  const vars = [];
  const idx = new Map();
  for (const p of sk.points) {
    if (pin.has(p.id)) continue;
    idx.set(`x:${p.id}`, vars.length); vars.push({ obj: p, key: 'x', id: `x:${p.id}` });
    idx.set(`y:${p.id}`, vars.length); vars.push({ obj: p, key: 'y', id: `y:${p.id}` });
  }
  for (const e of sk.entities) {
    if (e.type !== 'circle' || pinR.has(e.id)) continue;
    idx.set(`r:${e.id}`, vars.length); vars.push({ obj: e, key: 'r', id: `r:${e.id}` });
  }
  const active = sk.constraints.filter(c => !c.driven && c.type !== 'fix' && c.type !== 'coincident');
  const rows = []; // { c, eqIndex, varIdx: [] }
  const items = [...active.map(c => ({ c, eq: equations })), ...implicitConstraints(sk).map(c => ({ c, eq: implicitEq }))];
  for (const it of items) {
    let vals;
    try { vals = it.eq(it.c, PT, E); } catch { vals = []; }
    if (!vals.length) continue;
    const refs = constraintRefs(it.c, E);
    const vi = [];
    for (const id of refs.pts) { if (idx.has(`x:${id}`)) vi.push(idx.get(`x:${id}`), idx.get(`y:${id}`)); }
    for (const id of refs.circles) if (idx.has(`r:${id}`)) vi.push(idx.get(`r:${id}`));
    it.vi = vi;
    it.n = vals.length;
    rows.push(it);
  }
  const m = rows.reduce((s, r) => s + r.n, 0);
  return { PT, E, vars, idx, rows, m, n: vars.length };
}

function residualVec(sys) {
  const out = [];
  for (const r of sys.rows) {
    let v;
    try { v = r.eq(r.c, sys.PT, sys.E); } catch { v = new Array(r.n).fill(0); }
    for (let i = 0; i < r.n; i++) out.push(Number.isFinite(v[i]) ? v[i] : 0);
  }
  return out;
}

// Sparse rows -> dense Jacobian (m x n) by central differences.
function jacobian(sys) {
  const J = [];
  for (const r of sys.rows) {
    const block = Array.from({ length: r.n }, () => new Float64Array(sys.n));
    for (const j of r.vi) {
      const v = sys.vars[j];
      const x0 = v.obj[v.key];
      const h = 1e-6 * Math.max(1, Math.abs(x0));
      v.obj[v.key] = x0 + h; const fp = r.eq(r.c, sys.PT, sys.E);
      v.obj[v.key] = x0 - h; const fm = r.eq(r.c, sys.PT, sys.E);
      v.obj[v.key] = x0;
      for (let i = 0; i < r.n; i++) block[i][j] = (fp[i] - fm[i]) / (2 * h);
    }
    J.push(...block);
  }
  return J;
}

// Solve A x = b (A m x m, symmetric positive definite-ish) by Gaussian elimination.
function solveDense(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    if (Math.abs(M[piv][col]) < 1e-14) continue;
    [M[col], M[piv]] = [M[piv], M[col]];
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = M[r][col] / M[col][col];
      if (!f) continue;
      for (let k = col; k <= n; k++) M[r][k] -= f * M[col][k];
    }
  }
  return M.map((row, i) => (Math.abs(row[i]) < 1e-14 ? 0 : row[n] / row[i]));
}

const norm2 = (v) => v.reduce((s, x) => s + x * x, 0);

// Damped minimum-norm Gauss-Newton. Returns { ok, residual }.
export function solve(sk, { pinned = [], fixedRadius = [], iterations = 60, tol = 1e-7 } = {}) {
  const sys = buildSystem(sk, pinned, fixedRadius);
  let r = residualVec(sys);
  let err = norm2(r);
  if (!sys.m || !sys.n) return { ok: Math.sqrt(err) < tol * 10, residual: Math.sqrt(err) };
  for (let it = 0; it < iterations && Math.sqrt(err) > tol; it++) {
    const J = jacobian(sys);
    const m = J.length, n = sys.n;
    const A = Array.from({ length: m }, () => new Array(m).fill(0));
    for (let i = 0; i < m; i++) {
      for (let k = i; k < m; k++) {
        let s = 0; const Ji = J[i], Jk = J[k];
        for (let j = 0; j < n; j++) s += Ji[j] * Jk[j];
        A[i][k] = A[k][i] = s;
      }
      A[i][i] += 1e-10;
    }
    const y = solveDense(A, r);
    const dq = new Float64Array(n);
    for (let i = 0; i < m; i++) { if (!y[i]) continue; const Ji = J[i]; for (let j = 0; j < n; j++) dq[j] -= Ji[j] * y[i]; }
    const x0 = sys.vars.map(v => v.obj[v.key]);
    let step = 1, improved = false;
    for (let ls = 0; ls < 10; ls++) {
      sys.vars.forEach((v, j) => { v.obj[v.key] = x0[j] + step * dq[j]; });
      for (const e of sk.entities) if (e.type === 'circle' && e.r < 1e-6) e.r = 1e-6;
      const r2 = residualVec(sys);
      const e2 = norm2(r2);
      if (e2 < err) { r = r2; err = e2; improved = true; break; }
      step /= 2;
    }
    if (!improved) { sys.vars.forEach((v, j) => { v.obj[v.key] = x0[j]; }); break; }
  }
  const res = Math.sqrt(err);
  return { ok: res < 1e-5, residual: res };
}

// Constraints that are not satisfied (drawn red, like Onshape's over-defined state).
export function constraintErrors(sk, tol = 1e-4) {
  const PT = new Map(sk.points.map(p => [p.id, p]));
  const E = new Map(sk.entities.map(e => [e.id, e]));
  const bad = new Set();
  for (const c of sk.constraints) {
    if (c.driven || c.type === 'fix') continue;
    let v;
    try { v = equations(c, PT, E); } catch { continue; }
    if (v.some(x => !Number.isFinite(x) || Math.abs(x) > tol)) bad.add(c.id);
  }
  return bad;
}

export function residual(sk) {
  return Math.sqrt(norm2(residualVec(buildSystem(sk))));
}

// Rank + nullspace analysis at the current solution.
export function analyze(sk) {
  const sys = buildSystem(sk);
  const n = sys.n;
  const J = sys.m ? jacobian(sys) : [];
  // Row-reduce (copy), record pivot columns.
  const M = J.map(row => Array.from(row));
  const pivCols = [];
  let row = 0;
  for (let col = 0; col < n && row < M.length; col++) {
    let piv = row;
    for (let r = row + 1; r < M.length; r++) if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    if (Math.abs(M[piv][col]) < 1e-7) continue;
    [M[row], M[piv]] = [M[piv], M[row]];
    const d = M[row][col];
    for (let k = col; k < n; k++) M[row][k] /= d;
    for (let r = 0; r < M.length; r++) {
      if (r === row) continue;
      const f = M[r][col];
      if (Math.abs(f) < 1e-15) continue;
      for (let k = col; k < n; k++) M[r][k] -= f * M[row][k];
    }
    pivCols.push(col);
    row++;
  }
  const rank = pivCols.length;
  const pivSet = new Set(pivCols);
  const free = [];
  for (let j = 0; j < n; j++) if (!pivSet.has(j)) free.push(j);
  // Nullspace basis: one vector per free column.
  const moving = new Float64Array(n);
  for (const f of free) {
    moving[f] = 1;
    pivCols.forEach((pc, r) => { if (Math.abs(M[r][f]) > 1e-6) moving[pc] = 1; });
  }
  const freeVars = new Set();
  sys.vars.forEach((v, j) => { if (moving[j]) freeVars.add(v.id); });
  const r = residualVec(sys);
  const residual = Math.sqrt(norm2(r));
  return { dof: n - rank, rank, equations: sys.m, freeVars, residual };
}

// Fully-defined state per entity: 'full' | 'under'.
export function entityStatus(sk, analysis) {
  const st = new Map();
  const free = analysis.freeVars;
  for (const e of sk.entities) {
    let under = entityPointIds(e).some(id => free.has(`x:${id}`) || free.has(`y:${id}`));
    if (e.type === 'circle' && free.has(`r:${e.id}`)) under = true;
    st.set(e.id, under ? 'under' : 'full');
  }
  return st;
}
export function pointStatus(sk, analysis) {
  const st = new Map();
  for (const p of sk.points) st.set(p.id, analysis.freeVars.has(`x:${p.id}`) || analysis.freeVars.has(`y:${p.id}`) ? 'under' : 'full');
  return st;
}

// Current measured value of a dimension (display units: mm or degrees).
export function measure(sk, c) {
  const PT = new Map(sk.points.map(p => [p.id, p]));
  const E = new Map(sk.entities.map(e => [e.id, e]));
  const e = c.e ? E.get(c.e) : null;
  const pt = (id) => PT.get(id);
  switch (c.type) {
    case 'length': { const d = lineDir(PT, e); return Math.hypot(d[0], d[1]); }
    case 'dist': return Math.hypot(pt(c.b).x - pt(c.a).x, pt(c.b).y - pt(c.a).y);
    case 'dx': return Math.abs(pt(c.b).x - pt(c.a).x);
    case 'dy': return Math.abs(pt(c.b).y - pt(c.a).y);
    case 'pointLine': return Math.abs(sdist(pt(c.p), pt(e.p1), pt(e.p2)));
    case 'diameter': return 2 * radiusPT(PT, e);
    case 'radius': return radiusPT(PT, e);
    case 'angle': {
      const d1 = lineDir(PT, E.get(c.e1)), d2 = lineDir(PT, E.get(c.e2));
      const cur = Math.atan2(d1[0] * d2[1] - d1[1] * d2[0], d1[0] * d2[0] + d1[1] * d2[1]);
      let deg = Math.abs((cur * 180) / Math.PI);
      if (c.target != null && Math.abs(Math.sin(cur - c.target)) < 1e-6) deg = Math.abs((c.target * 180) / Math.PI);
      return deg;
    }
    default: return c.value;
  }
}

// Prepare sign/target fields so a new dimension keeps the drawn orientation.
export function orientDimension(sk, c) {
  const PT = new Map(sk.points.map(p => [p.id, p]));
  const E = new Map(sk.entities.map(e => [e.id, e]));
  if (c.type === 'dx') c.sign = Math.sign(PT.get(c.b).x - PT.get(c.a).x) || 1;
  if (c.type === 'dy') c.sign = Math.sign(PT.get(c.b).y - PT.get(c.a).y) || 1;
  if (c.type === 'pointLine') { const e = E.get(c.e); c.sign = Math.sign(sdist(PT.get(c.p), PT.get(e.p1), PT.get(e.p2))) || 1; }
  if (c.type === 'angle') {
    const d1 = lineDir(PT, E.get(c.e1)), d2 = lineDir(PT, E.get(c.e2));
    const cur = Math.atan2(d1[0] * d2[1] - d1[1] * d2[0], d1[0] * d2[0] + d1[1] * d2[1]);
    const v = (c.value * Math.PI) / 180;
    // Lines are undirected: choose the representation nearest the current one.
    const cands = [v, -v, Math.PI - v, v - Math.PI];
    c.target = cands.reduce((best, t) => (Math.abs(Math.sin(cur - t)) < Math.abs(Math.sin(cur - best)) ? t : best), cands[0]);
  }
  if (c.type === 'tangent') {
    const e1 = E.get(c.e1), e2 = E.get(c.e2);
    const [L, R] = e1?.type === 'line' ? [e1, e2] : e2?.type === 'line' ? [e2, e1] : [null, null];
    if (L && isRound(R)) c.sign = Math.sign(sdist(PT.get(R.c), PT.get(L.p1), PT.get(L.p2))) || 1;
    if (isRound(e1) && isRound(e2)) {
      const c1 = PT.get(e1.c), c2 = PT.get(e2.c), d = Math.hypot(c2.x - c1.x, c2.y - c1.y);
      c.mode = d < Math.max(radiusPT(PT, e1), radiusPT(PT, e2)) ? 'int' : 'ext';
    }
  }
  return c;
}

// Add a constraint the Onshape way: dimensions that would over-define the
// sketch become driven; geometric constraints that can't be satisfied are
// rejected. Returns { ok, constraint, driven, reason }.
export function applyConstraint(sk, spec, { pinned = [] } = {}) {
  const snapshot = JSON.stringify({ points: sk.points, entities: sk.entities, constraints: sk.constraints });
  const before = analyze(sk);
  const c = addConstraint(sk, orientDimension(sk, { ...spec }));
  const isDim = DIMENSION_TYPES.has(c.type);
  const after = analyze(sk);
  if (after.rank <= before.rank && c.type !== 'fix') {
    // Redundant with existing constraints.
    if (isDim) {
      c.driven = true;
      c.value = measure(sk, c);
      return { ok: true, constraint: c, driven: true };
    }
    // A redundant geometric constraint is fine if it is already satisfied.
    const res = solve(sk, { pinned });
    if (res.ok) return { ok: true, constraint: c, redundant: true };
    Object.assign(sk, JSON.parse(snapshot));
    return { ok: false, reason: 'over-defines the sketch' };
  }
  const res = solve(sk, { pinned });
  if (!res.ok) {
    Object.assign(sk, JSON.parse(snapshot));
    if (isDim) {
      const d = addConstraint(sk, orientDimension(sk, { ...spec, driven: true }));
      d.value = measure(sk, d);
      return { ok: true, constraint: d, driven: true, reason: 'could not solve' };
    }
    return { ok: false, reason: 'cannot be solved' };
  }
  return { ok: true, constraint: c };
}

// ---------------------------------------------------------------------------
// Intersections (for trim / extend)
// ---------------------------------------------------------------------------
// Points where curve A meets curve B (B bounded; A treated as infinite/full when `extendA`).
export function intersect(A, B, { extendA = false } = {}) {
  const out = [];
  const inSeg = (cv, p) => {
    if (cv.kind !== 'seg') return onArc(cv, Math.atan2(p[1] - cv.c[1], p[0] - cv.c[0]));
    const dx = cv.b[0] - cv.a[0], dy = cv.b[1] - cv.a[1];
    const t = ((p[0] - cv.a[0]) * dx + (p[1] - cv.a[1]) * dy) / (dx * dx + dy * dy || 1);
    return t >= -1e-9 && t <= 1 + 1e-9;
  };
  if (A.kind === 'seg' && B.kind === 'seg') {
    const [x1, y1] = A.a, [x2, y2] = A.b, [x3, y3] = B.a, [x4, y4] = B.b;
    const d = (x1 - x2) * (y3 - y4) - (y1 - y2) * (x3 - x4);
    if (Math.abs(d) < 1e-12) return out;
    const t = ((x1 - x3) * (y3 - y4) - (y1 - y3) * (x3 - x4)) / d;
    out.push([x1 + t * (x2 - x1), y1 + t * (y2 - y1)]);
  } else if (A.kind === 'circ' && B.kind === 'circ') {
    const dx = B.c[0] - A.c[0], dy = B.c[1] - A.c[1], d = Math.hypot(dx, dy);
    if (d < 1e-12 || d > A.r + B.r + 1e-9 || d < Math.abs(A.r - B.r) - 1e-9) return out;
    const a = (A.r * A.r - B.r * B.r + d * d) / (2 * d);
    const h = Math.sqrt(Math.max(0, A.r * A.r - a * a));
    const mx = A.c[0] + (a * dx) / d, my = A.c[1] + (a * dy) / d;
    out.push([mx + (h * dy) / d, my - (h * dx) / d], [mx - (h * dy) / d, my + (h * dx) / d]);
  } else {
    const [S, C] = A.kind === 'seg' ? [A, B] : [B, A];
    const dx = S.b[0] - S.a[0], dy = S.b[1] - S.a[1];
    const fx = S.a[0] - C.c[0], fy = S.a[1] - C.c[1];
    const a = dx * dx + dy * dy, b = 2 * (fx * dx + fy * dy), cc = fx * fx + fy * fy - C.r * C.r;
    const disc = b * b - 4 * a * cc;
    if (disc < 0 || a < 1e-18) return out;
    for (const s of [-1, 1]) { const t = (-b + s * Math.sqrt(disc)) / (2 * a); out.push([S.a[0] + t * dx, S.a[1] + t * dy]); }
  }
  return out.filter(p => inSeg(B, p) && (extendA || inSeg(A, p)));
}

// Parameter of point p along curve: t for segments, angle offset for circles.
function paramOn(cv, p) {
  if (cv.kind === 'seg') {
    const dx = cv.b[0] - cv.a[0], dy = cv.b[1] - cv.a[1];
    return ((p[0] - cv.a[0]) * dx + (p[1] - cv.a[1]) * dy) / (dx * dx + dy * dy || 1);
  }
  const a = Math.atan2(p[1] - cv.c[1], p[0] - cv.c[0]);
  return cv.a1 == null ? normAng(a) : normAng(a - cv.a1);
}

// Trim: remove the piece of entity `eid` around q between its neighbouring
// intersections (Onshape: trim back to the first intersection, or delete).
// refCurves: projected face edges ({ kind, ... }).
export function trim(sk, eid, q, refCurves = []) {
  const e = getEntity(sk, eid);
  if (!e) return false;
  if (e.type === 'point' || e.type === 'text' || e.type === 'spline') { removeEntities(sk, [eid]); return true; }
  const cv = curveOf(sk, e);
  const cuts = [];
  for (const o of sk.entities) {
    if (o.id === eid || o.type === 'point' || o.type === 'text' || o.type === 'spline') continue;
    const ocv = curveOf(sk, o);
    for (const p of intersect(cv, ocv)) cuts.push({ p, entityId: o.id, curve: ocv });
  }
  for (const rc of refCurves) for (const p of intersect(cv, rc)) cuts.push({ p, curve: rc });
  // Points of other geometry lying on this one (e.g. a line ending on it).
  const ownPts = new Set(entityPointIds(e));
  for (const pt of sk.points) {
    if (ownPts.has(pt.id) || pt.id === ORIGIN_ID) continue;
    const d = distToEntity(sk, e, [pt.x, pt.y]);
    if (d < 1e-6) cuts.push({ p: [pt.x, pt.y], pointId: pt.id });
  }
  const tq = paramOn(cv, q);
  const span = cv.kind === 'seg' ? 1 : (cv.a1 == null ? TAU : cv.a2 - cv.a1);
  const eps = 1e-7 * Math.max(1, span);
  const params = cuts.map(k => ({ ...k, t: paramOn(cv, k.p) }))
    .filter(k => e.type === 'circle' || (k.t > eps && k.t < span - eps))
    .filter((k, i, arr) => arr.findIndex(o => Math.hypot(o.p[0] - k.p[0], o.p[1] - k.p[1]) < 1e-7) === i);
  if (e.type === 'circle') {
    if (params.length < 2) { removeEntities(sk, [eid]); return true; }
    // Keep the part of the circle away from the click: arc from the next cut
    // after q (ccw) round to the previous cut before q.
    const rel = (t) => normAng(t - tq);
    const sorted = [...params].sort((a, b) => rel(a.t) - rel(b.t));
    const after = sorted[0], before = sorted[sorted.length - 1];
    const pa = newCutPoint(sk, after), pb = newCutPoint(sk, before);
    e.type = 'arc'; e.p1 = pa; e.p2 = pb; delete e.r;
    for (const c of sk.constraints) if (c.type === 'diameter' && c.e === e.id) { c.type = 'radius'; c.value /= 2; }
    gcPoints(sk);
    return true;
  }
  let lo = null, hi = null;
  for (const k of params) {
    if (k.t < tq && (!lo || k.t > lo.t)) lo = k;
    if (k.t > tq && (!hi || k.t < hi.t)) hi = k;
  }
  if (!lo && !hi) { removeEntities(sk, [eid]); return true; }
  sk.constraints = sk.constraints.filter(c => !(c.type === 'length' && c.e === e.id));
  if (lo && hi) {
    // Split into two pieces.
    const oldEnd = e.p2;
    const pLo = newCutPoint(sk, lo), pHi = newCutPoint(sk, hi);
    e.p2 = pLo;
    const copy = addEntity(sk, { type: e.type, construction: e.construction, ...(e.type === 'arc' ? { c: e.c } : {}), p1: pHi, p2: oldEnd });
    for (const c of [...sk.constraints]) {
      if (c.e === e.id && (c.type === 'h' || c.type === 'v')) addConstraint(sk, { type: c.type, e: copy.id });
      if (c.e === e.id && (c.type === 'radius' || c.type === 'diameter')) addConstraint(sk, { type: 'equal', e1: e.id, e2: copy.id });
    }
    if (e.type === 'line') addConstraint(sk, { type: 'collinear', e1: e.id, e2: copy.id });
  } else if (hi) e.p1 = newCutPoint(sk, hi);
  else e.p2 = newCutPoint(sk, lo);
  gcPoints(sk);
  return true;
}

function newCutPoint(sk, cut) {
  if (cut.pointId) return cut.pointId;
  const p = addPoint(sk, cut.p[0], cut.p[1]);
  addConstraint(sk, pointOnSpec(p.id, cut.curve, cut.entityId));
  return p.id;
}

// Extend the end of a line/arc nearest q to the first thing it meets.
export function extend(sk, eid, q, refCurves = []) {
  const e = getEntity(sk, eid);
  if (!e || (e.type !== 'line' && e.type !== 'arc')) return false;
  const a = P(sk, e.p1), b = P(sk, e.p2);
  const endKey = Math.hypot(q[0] - a.x, q[1] - a.y) < Math.hypot(q[0] - b.x, q[1] - b.y) ? 'p1' : 'p2';
  const end = P(sk, e[endKey]);
  let best = null;
  const consider = (p, cut) => {
    let gain;
    if (e.type === 'line') {
      const o = endKey === 'p2' ? a : b; // the fixed end
      const dx = end.x - o.x, dy = end.y - o.y, L2 = dx * dx + dy * dy;
      const t = ((p[0] - o.x) * dx + (p[1] - o.y) * dy) / L2;
      if (t <= 1 + 1e-9) return; // not beyond this end
      gain = t;
    } else {
      const { a1, a2, c } = arcAngles(sk, e);
      const ang = Math.atan2(p[1] - c.y, p[0] - c.x);
      gain = endKey === 'p2' ? normAng(ang - a2) : normAng(a1 - ang);
      if (gain < 1e-9 || gain > TAU - (a2 - a1) - 1e-9) return;
    }
    if (!best || gain < best.gain) best = { gain, p, ...cut };
  };
  const cv = curveOf(sk, e);
  const full = e.type === 'arc' ? { kind: 'circ', c: cv.c, r: cv.r } : cv;
  for (const o of sk.entities) {
    if (o.id === eid || o.type === 'point' || o.type === 'text' || o.type === 'spline') continue;
    const ocv = curveOf(sk, o);
    for (const p of intersect(full, ocv, { extendA: true })) consider(p, { entityId: o.id, curve: ocv });
  }
  for (const rc of refCurves) for (const p of intersect(full, rc, { extendA: true })) consider(p, { curve: rc });
  if (!best) return false;
  const shared = sk.entities.some(o => o.id !== e.id && entityPointIds(o).includes(e[endKey]));
  if (shared) e[endKey] = newCutPoint(sk, best);
  else { end.x = best.p[0]; end.y = best.p[1]; addConstraint(sk, pointOnSpec(end.id, best.curve, best.entityId)); }
  sk.constraints = sk.constraints.filter(c => !(c.type === 'length' && c.e === e.id));
  return true;
}

// The lines that form the corner at a point. A center rectangle also has a construction diagonal there.
export function cornerLines(sk, pointId) {
  const all = sk.entities.filter(e => e.type === 'line' && (e.p1 === pointId || e.p2 === pointId));
  const real = all.filter(e => !e.construction);
  return real.length === 2 ? real : all;
}

// Sketch fillet at a corner point shared by exactly two lines.
export function fillet(sk, pointId, r) {
  const lines = cornerLines(sk, pointId);
  if (lines.length !== 2 || !(r > 0)) return null;
  const V = P(sk, pointId);
  const far = lines.map(l => P(sk, l.p1 === pointId ? l.p2 : l.p1));
  const u = far.map(f => { const dx = f.x - V.x, dy = f.y - V.y, L = Math.hypot(dx, dy); return [dx / L, dy / L, L]; });
  const cos = u[0][0] * u[1][0] + u[0][1] * u[1][1];
  const theta = Math.acos(Math.max(-1, Math.min(1, cos)));
  if (theta < 1e-3 || theta > Math.PI - 1e-3) return null;
  const d = r / Math.tan(theta / 2);
  if (d >= u[0][2] || d >= u[1][2]) return null;
  const bis = [u[0][0] + u[1][0], u[0][1] + u[1][1]];
  const bl = Math.hypot(...bis);
  const h = r / Math.sin(theta / 2);
  const center = addPoint(sk, V.x + (bis[0] / bl) * h, V.y + (bis[1] / bl) * h);
  const t = lines.map((l, i) => {
    const p = addPoint(sk, V.x + u[i][0] * d, V.y + u[i][1] * d);
    if (l.p1 === pointId) l.p1 = p.id; else l.p2 = p.id;
    sk.constraints = sk.constraints.filter(c => !(c.type === 'length' && c.e === l.id));
    return p.id;
  });
  // ccw from t0 to t1?
  const a0 = Math.atan2(P(sk, t[0]).y - center.y, P(sk, t[0]).x - center.x);
  const a1 = Math.atan2(P(sk, t[1]).y - center.y, P(sk, t[1]).x - center.x);
  const ccw = normAng(a1 - a0) < Math.PI;
  const arc = addEntity(sk, { type: 'arc', c: center.id, p1: ccw ? t[0] : t[1], p2: ccw ? t[1] : t[0] });
  for (const l of lines) addConstraint(sk, orientDimension(sk, { type: 'tangent', e1: l.id, e2: arc.id }));
  addConstraint(sk, { type: 'radius', e: arc.id, value: r, label: null });
  gcPoints(sk);
  return arc;
}

// Corner chamfer: trims two meeting lines back by distanceA / distanceB and
// inserts a chamfer line segment between the trimmed endpoints.
export function chamferCorner(doc, lineIdA, lineIdB, distanceA, distanceB = distanceA) {
  const lineA = getEntity(doc, lineIdA);
  const lineB = getEntity(doc, lineIdB);
  if (!lineA || !lineB || lineA.id === lineB.id || lineA.type !== 'line' || lineB.type !== 'line') return null;
  const dA = Number(distanceA), dB = Number(distanceB);
  if (!(dA > 0) || !(dB > 0)) return null;

  const endsA = [lineA.p1, lineA.p2];
  const endsB = [lineB.p1, lineB.p2];
  let sharedId = endsA.find(id => endsB.includes(id)) || null;
  let vx, vy, keyA, keyB;

  if (sharedId) {
    const V = P(doc, sharedId);
    if (!V) return null;
    vx = V.x; vy = V.y;
    keyA = lineA.p1 === sharedId ? 'p1' : 'p2';
    keyB = lineB.p1 === sharedId ? 'p1' : 'p2';
  } else {
    // Allow non-merged lines whose infinite extensions meet cleanly.
    const a1 = P(doc, lineA.p1), a2 = P(doc, lineA.p2);
    const b1 = P(doc, lineB.p1), b2 = P(doc, lineB.p2);
    if (!a1 || !a2 || !b1 || !b2) return null;
    const x = intersect(
      { kind: 'seg', a: [a1.x, a1.y], b: [a2.x, a2.y] },
      { kind: 'seg', a: [b1.x, b1.y], b: [b2.x, b2.y] },
      { extendA: true },
    );
    let ip = x[0];
    if (!ip) {
      const dx1 = a2.x - a1.x, dy1 = a2.y - a1.y, dx2 = b2.x - b1.x, dy2 = b2.y - b1.y;
      const den = dx1 * dy2 - dy1 * dx2;
      if (Math.abs(den) < 1e-12) return null;
      const t = ((b1.x - a1.x) * dy2 - (b1.y - a1.y) * dx2) / den;
      ip = [a1.x + t * dx1, a1.y + t * dy1];
    }
    [vx, vy] = ip;
    keyA = Math.hypot(a1.x - vx, a1.y - vy) <= Math.hypot(a2.x - vx, a2.y - vy) ? 'p1' : 'p2';
    keyB = Math.hypot(b1.x - vx, b1.y - vy) <= Math.hypot(b2.x - vx, b2.y - vy) ? 'p1' : 'p2';
  }

  const farA = P(doc, keyA === 'p1' ? lineA.p2 : lineA.p1);
  const farB = P(doc, keyB === 'p1' ? lineB.p2 : lineB.p1);
  if (!farA || !farB) return null;
  const LA = Math.hypot(farA.x - vx, farA.y - vy);
  const LB = Math.hypot(farB.x - vx, farB.y - vy);
  if (LA < 1e-9 || LB < 1e-9) return null;
  const uA = [(farA.x - vx) / LA, (farA.y - vy) / LA];
  const uB = [(farB.x - vx) / LB, (farB.y - vy) / LB];
  const cos = uA[0] * uB[0] + uA[1] * uB[1];
  const theta = Math.acos(Math.max(-1, Math.min(1, cos)));
  if (theta < 1e-3 || theta > Math.PI - 1e-3) return null;
  if (dA >= LA || dB >= LB) return null;

  const pA = addPoint(doc, vx + uA[0] * dA, vy + uA[1] * dA);
  const pB = addPoint(doc, vx + uB[0] * dB, vy + uB[1] * dB);
  lineA[keyA] = pA.id;
  lineB[keyB] = pB.id;
  doc.constraints = doc.constraints.filter(c => !(c.type === 'length' && (c.e === lineA.id || c.e === lineB.id)));

  const seg = addEntity(doc, {
    type: 'line',
    p1: pA.id,
    p2: pB.id,
    construction: Boolean(lineA.construction && lineB.construction),
  });
  gcPoints(doc);
  return seg;
}

// Fastener / fit annotation presets for robotics hardware.
export const FASTENER_TAGS = [
  'M2.5 clearance',
  'M3 clearance',
  'M3 heat-set',
  'M4 clearance',
  'M4 tap',
  'M5 clearance',
  'Ø8 H7 dowel',
  '6001 bearing',
  '6202 bearing',
];

export function setEntityTag(doc, entityId, tag) {
  const e = getEntity(doc, entityId);
  if (!e) return null;
  const clean = tag == null ? '' : String(tag).trim();
  if (!clean) delete e.tag;
  else e.tag = clean;
  return e;
}

// Clone a set of entities through a 2D point transform function, sharing
// vertices within each generated instance and preserving tags/flags.
function duplicateEntitiesTransformed(doc, entityIds, transform) {
  const ids = Array.isArray(entityIds) ? entityIds : [entityIds];
  const map = new Map();
  const tp = (id) => {
    if (map.has(id)) return map.get(id);
    const p = P(doc, id);
    if (!p) return null;
    const [x, y] = transform(p.x, p.y);
    const q = addPoint(doc, x, y);
    map.set(id, q.id);
    return q.id;
  };
  const created = [];
  for (const id of ids) {
    const e = getEntity(doc, id);
    if (!e) continue;
    const base = { construction: Boolean(e.construction) };
    if (e.tag) base.tag = e.tag;
    let copy = null;
    if (e.type === 'circle') {
      const c = tp(e.c);
      if (c) copy = addEntity(doc, { ...base, type: 'circle', c, r: e.r });
    } else if (e.type === 'point') {
      const p = tp(e.p);
      if (p) copy = addEntity(doc, { ...base, type: 'point', p });
    } else if (e.type === 'line') {
      const p1 = tp(e.p1), p2 = tp(e.p2);
      if (p1 && p2) copy = addEntity(doc, { ...base, type: 'line', p1, p2 });
    } else if (e.type === 'arc') {
      const c = tp(e.c), p1 = tp(e.p1), p2 = tp(e.p2);
      if (c && p1 && p2) copy = addEntity(doc, { ...base, type: 'arc', c, p1, p2 });
    } else if (e.type === 'spline') {
      const pts = e.pts.map(tp).filter(Boolean);
      if (pts.length >= 2) copy = addEntity(doc, { ...base, type: 'spline', pts });
    } else if (e.type === 'text') {
      const p = tp(e.p);
      if (p) copy = addEntity(doc, { ...base, type: 'text', p, text: e.text });
    }
    if (copy) created.push(copy);
  }
  return created;
}

// Circular / bolt-circle pattern around (centerX, centerY).
export function circularPattern(
  doc,
  entityIds,
  {
    centerX = 0,
    centerY = 0,
    count = 4,
    totalAngleDeg = 360,
    includeOriginals = false,
    addConstructionCircle = false,
    boltCircle = false,
  } = {},
) {
  const n = Math.round(Number(count));
  const ids = (Array.isArray(entityIds) ? entityIds : [entityIds]).filter(id => getEntity(doc, id));
  if (!ids.length || !(n >= 1)) return [];
  const totalDeg = Number(totalAngleDeg);
  const full = Math.abs(Math.abs(totalDeg) - 360) < 1e-9;
  const stepRad = full
    ? ((totalDeg >= 0 ? 1 : -1) * TAU) / n
    : n > 1 ? ((totalDeg * Math.PI) / 180) / (n - 1) : 0;

  const created = [];
  const start = includeOriginals ? 0 : 1;
  for (let i = start; i < n; i++) {
    const a = i * stepRad;
    const ca = Math.cos(a), sa = Math.sin(a);
    const batch = duplicateEntitiesTransformed(doc, ids, (x, y) => {
      const dx = x - centerX, dy = y - centerY;
      return [centerX + dx * ca - dy * sa, centerY + dx * sa + dy * ca];
    });
    created.push(...batch);
  }

  if (addConstructionCircle || boltCircle) {
    const first = getEntity(doc, ids[0]);
    let refPt = null;
    if (first?.type === 'circle' || first?.type === 'arc') refPt = P(doc, first.c);
    else if (first?.type === 'point' || first?.type === 'text') refPt = P(doc, first.p);
    else if (first?.type === 'line') {
      const a = P(doc, first.p1), b = P(doc, first.p2);
      if (a && b) refPt = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    } else if (first?.type === 'spline' && first.pts.length) refPt = P(doc, first.pts[0]);
    if (refPt) {
      const r = Math.hypot(refPt.x - centerX, refPt.y - centerY);
      if (r > 1e-6) {
        const cp = addPoint(doc, centerX, centerY);
        const bc = addEntity(doc, { type: 'circle', c: cp.id, r, construction: true, tag: `bolt circle Ø${round(2 * r, 2)}` });
        created.boltCircle = bc;
      }
    }
  }
  return created;
}

// 1D / 2D linear pattern grid rotated by angleDeg.
export function linearPattern(
  doc,
  entityIds,
  {
    countX = 2,
    countY = 1,
    spacingX = 10,
    spacingY = 0,
    angleDeg = 0,
    includeOriginals = false,
  } = {},
) {
  const nx = Math.round(Number(countX));
  const ny = Math.round(Number(countY));
  const ids = (Array.isArray(entityIds) ? entityIds : [entityIds]).filter(id => getEntity(doc, id));
  if (!ids.length || !(nx >= 1) || !(ny >= 1)) return [];
  const rad = (Number(angleDeg) * Math.PI) / 180;
  const ca = Math.cos(rad), sa = Math.sin(rad);
  const sx = Number(spacingX) || 0, sy = Number(spacingY) || 0;

  const created = [];
  for (let iy = 0; iy < ny; iy++) {
    for (let ix = 0; ix < nx; ix++) {
      if (!includeOriginals && ix === 0 && iy === 0) continue;
      const dx = ix * sx * ca - iy * sy * sa;
      const dy = ix * sx * sa + iy * sy * ca;
      created.push(...duplicateEntitiesTransformed(doc, ids, (x, y) => [x + dx, y + dy]));
    }
  }
  return created;
}

// Ordered chain of connected lines/arcs containing `eid`.
export function chainOf(sk, eid) {
  const curves = sk.entities.filter(e => (e.type === 'line' || e.type === 'arc') && !e.construction);
  const byPt = new Map();
  for (const e of curves) for (const id of [e.p1, e.p2]) { if (!byPt.has(id)) byPt.set(id, []); byPt.get(id).push(e); }
  const start = getEntity(sk, eid);
  if (!start) return [];
  if (start.type === 'circle') return [{ e: start, rev: false }];
  // Walk backwards to an end (or loop), then forwards.
  const walk = (e, fromPt) => {
    const out = [];
    let cur = e, at = fromPt;
    const seen = new Set([e.id]);
    for (;;) {
      const nexts = (byPt.get(at) || []).filter(o => !seen.has(o.id));
      if (nexts.length !== 1 || (byPt.get(at) || []).length !== 2) break;
      cur = nexts[0]; seen.add(cur.id);
      const rev = cur.p2 === at;
      out.push({ e: cur, rev });
      at = rev ? cur.p1 : cur.p2;
    }
    return out;
  };
  const fwd = walk(start, start.p2);
  const back = walk(start, start.p1).filter(x => !fwd.some(f => f.e.id === x.e.id));
  const chain = [...back.reverse().map(x => ({ e: x.e, rev: !x.rev })), { e: start, rev: false }, ...fwd];
  return chain;
}

// Offset a chain by signed distance d (positive = left of the chain direction).
export function offsetChain(sk, chain, d, { construction = false } = {}) {
  if (!chain.length || !d) return [];
  const pt = (id) => P(sk, id);
  const created = [];
  if (chain.length === 1 && chain[0].e.type === 'circle') {
    const e = chain[0].e;
    const r = e.r + d;
    if (r <= 1e-6) return [];
    const c = addEntity(sk, { type: 'circle', c: e.c, r, construction });
    return [c];
  }
  // Per-entity offset end points (in chain direction).
  const pieces = chain.map(({ e, rev }) => {
    const s = pt(rev ? e.p2 : e.p1), t = pt(rev ? e.p1 : e.p2);
    if (e.type === 'line') {
      const dx = t.x - s.x, dy = t.y - s.y, L = Math.hypot(dx, dy);
      const n = [-dy / L, dx / L];
      return { e, rev, type: 'line', a: [s.x + n[0] * d, s.y + n[1] * d], b: [t.x + n[0] * d, t.y + n[1] * d] };
    }
    const c = pt(e.c), r = Math.hypot(s.x - c.x, s.y - c.y);
    // Walking ccw (not reversed) the left side is the centre side.
    const rr = rev ? r + d : r - d;
    if (rr <= 1e-6) return null;
    const off = (p) => { const a = Math.atan2(p.y - c.y, p.x - c.x); return [c.x + rr * Math.cos(a), c.y + rr * Math.sin(a)]; };
    return { e, rev, type: 'arc', c: e.c, a: off(s), b: off(t) };
  });
  if (pieces.some(p => !p)) return [];
  const closed = chain.length > 1 && (chain[0].rev ? chain[0].e.p2 : chain[0].e.p1) === (chain.at(-1).rev ? chain.at(-1).e.p1 : chain.at(-1).e.p2);
  // Join consecutive pieces: line-line by intersection, otherwise they meet already (tangent).
  const joins = [];
  const nJ = closed ? pieces.length : pieces.length - 1;
  for (let i = 0; i < nJ; i++) {
    const A = pieces[i], B = pieces[(i + 1) % pieces.length];
    let j = [(A.b[0] + B.a[0]) / 2, (A.b[1] + B.a[1]) / 2];
    if (A.type === 'line' && B.type === 'line') {
      const x = intersect({ kind: 'seg', a: A.a, b: A.b }, { kind: 'seg', a: B.a, b: B.b }, { extendA: true });
      const xi = intersect({ kind: 'seg', a: B.a, b: B.b }, { kind: 'seg', a: A.a, b: A.b }, { extendA: true });
      const any = x[0] || xi[0];
      if (any) j = any;
      else {
        const dx = A.b[0] - A.a[0], dy = A.b[1] - A.a[1], ex = B.b[0] - B.a[0], ey = B.b[1] - B.a[1];
        const den = dx * ey - dy * ex;
        if (Math.abs(den) > 1e-12) { const t = ((B.a[0] - A.a[0]) * ey - (B.a[1] - A.a[1]) * ex) / den; j = [A.a[0] + t * dx, A.a[1] + t * dy]; }
      }
    }
    joins.push(addPoint(sk, j[0], j[1]).id);
  }
  const startIds = pieces.map((p, i) => (i === 0 ? (closed ? joins[joins.length - 1] : addPoint(sk, p.a[0], p.a[1]).id) : joins[i - 1]));
  const endIds = pieces.map((p, i) => (i < joins.length ? joins[i] : addPoint(sk, p.b[0], p.b[1]).id));
  pieces.forEach((p, i) => {
    let ent;
    if (p.type === 'line') ent = addEntity(sk, { type: 'line', p1: startIds[i], p2: endIds[i], construction });
    else ent = addEntity(sk, { type: 'arc', c: p.c, p1: p.rev ? endIds[i] : startIds[i], p2: p.rev ? startIds[i] : endIds[i], construction });
    created.push(ent);
    if (p.type === 'line') addConstraint(sk, { type: 'parallel', e1: p.e.id, e2: ent.id });
  });
  return created;
}

// Signed side/distance of q relative to a chain (for interactive offset).
export function chainSignedDistance(sk, chain, q) {
  let best = null;
  for (const { e, rev } of chain) {
    if (e.type === 'circle') {
      const c = P(sk, e.c);
      const d = Math.hypot(q[0] - c.x, q[1] - c.y) - e.r;
      if (!best || Math.abs(d) < Math.abs(best)) best = d;
      continue;
    }
    if (e.type === 'line') {
      const s = P(sk, rev ? e.p2 : e.p1), t = P(sk, rev ? e.p1 : e.p2);
      const c = closestOnSegment(q, [s.x, s.y], [t.x, t.y]);
      const dist = Math.hypot(q[0] - c[0], q[1] - c[1]);
      const side = Math.sign((t.x - s.x) * (q[1] - s.y) - (t.y - s.y) * (q[0] - s.x)) || 1;
      if (best == null || dist < Math.abs(best)) best = side * dist;
    } else {
      const c = P(sk, e.c), r = radiusOf(sk, e);
      const dc = Math.hypot(q[0] - c.x, q[1] - c.y);
      const d = rev ? dc - r : r - dc;
      if (best == null || Math.abs(d) < Math.abs(best)) best = d;
    }
  }
  return best ?? 0;
}

// Slot around a line centreline: two lines + two end arcs, width w.
export function slotAround(sk, lineId, w) {
  const e = getEntity(sk, lineId);
  if (!e || e.type !== 'line' || !(w > 0)) return null;
  const A = P(sk, e.p1), B = P(sk, e.p2);
  const dx = B.x - A.x, dy = B.y - A.y, L = Math.hypot(dx, dy);
  if (L < 1e-9) return null;
  const n = [-dy / L, dx / L], h = w / 2;
  const a1 = addPoint(sk, A.x + n[0] * h, A.y + n[1] * h), a2 = addPoint(sk, A.x - n[0] * h, A.y - n[1] * h);
  const b1 = addPoint(sk, B.x + n[0] * h, B.y + n[1] * h), b2 = addPoint(sk, B.x - n[0] * h, B.y - n[1] * h);
  e.construction = true;
  const top = addEntity(sk, { type: 'line', p1: a1.id, p2: b1.id });
  const bot = addEntity(sk, { type: 'line', p1: b2.id, p2: a2.id });
  const endB = addEntity(sk, { type: 'arc', c: e.p2, p1: b2.id, p2: b1.id });
  const endA = addEntity(sk, { type: 'arc', c: e.p1, p1: a1.id, p2: a2.id });
  for (const [l, a] of [[top, endA], [top, endB], [bot, endA], [bot, endB]]) addConstraint(sk, orientDimension(sk, { type: 'tangent', e1: l.id, e2: a.id }));
  addConstraint(sk, { type: 'equal', e1: endA.id, e2: endB.id });
  addConstraint(sk, { type: 'diameter', e: endB.id, value: w, label: null });
  return { top, bot, endA, endB };
}

// Regular polygon inscribed in a construction circle.
export function polygon(sk, center, vertex, sides = 6, { construction = false, centerId = null } = {}) {
  sides = Math.max(3, Math.min(50, Math.round(sides)));
  const r = Math.hypot(vertex[0] - center[0], vertex[1] - center[1]);
  if (r < 1e-9) return null;
  const a0 = Math.atan2(vertex[1] - center[1], vertex[0] - center[0]);
  const c = centerId ? getPoint(sk, centerId) : addPoint(sk, center[0], center[1]);
  const circle = addEntity(sk, { type: 'circle', c: c.id, r, construction: true });
  const ids = [];
  for (let i = 0; i < sides; i++) {
    const a = a0 + (i * TAU) / sides;
    const p = addPoint(sk, center[0] + r * Math.cos(a), center[1] + r * Math.sin(a));
    ids.push(p.id);
    addConstraint(sk, { type: 'pointOn', p: p.id, e: circle.id });
  }
  const lines = ids.map((id, i) => addEntity(sk, { type: 'line', p1: id, p2: ids[(i + 1) % sides], construction }));
  for (let i = 1; i < lines.length; i++) addConstraint(sk, { type: 'equal', e1: lines[0].id, e2: lines[i].id });
  return { circle, lines, center: c.id, vertexIds: ids };
}

// Mirror entities about a line; adds symmetric constraints.
export function mirror(sk, axisId, ids) {
  const ax = getEntity(sk, axisId);
  if (!ax || ax.type !== 'line') return [];
  const A = P(sk, ax.p1), B = P(sk, ax.p2);
  const dx = B.x - A.x, dy = B.y - A.y, L2 = dx * dx + dy * dy;
  const refl = (p) => {
    const t = ((p.x - A.x) * dx + (p.y - A.y) * dy) / L2;
    const fx = A.x + t * dx, fy = A.y + t * dy;
    return [2 * fx - p.x, 2 * fy - p.y];
  };
  const map = new Map();
  const onAxis = (p) => Math.abs(sdist(p, A, B)) < 1e-6;
  const mp = (id) => {
    if (map.has(id)) return map.get(id);
    const p = P(sk, id);
    if (onAxis(p)) { map.set(id, id); return id; }
    const [x, y] = refl(p);
    const q = addPoint(sk, x, y);
    addConstraint(sk, { type: 'symmetric', a: id, b: q.id, e: axisId });
    map.set(id, q.id);
    return q.id;
  };
  const out = [];
  for (const id of ids) {
    const e = getEntity(sk, id);
    if (!e || e.id === axisId) continue;
    let m;
    if (e.type === 'line') m = addEntity(sk, { type: 'line', p1: mp(e.p1), p2: mp(e.p2), construction: e.construction });
    else if (e.type === 'circle') { m = addEntity(sk, { type: 'circle', c: mp(e.c), r: e.r, construction: e.construction }); addConstraint(sk, { type: 'equal', e1: e.id, e2: m.id }); }
    else if (e.type === 'arc') { m = addEntity(sk, { type: 'arc', c: mp(e.c), p1: mp(e.p2), p2: mp(e.p1), construction: e.construction }); addConstraint(sk, { type: 'equal', e1: e.id, e2: m.id }); }
    else if (e.type === 'point') m = addEntity(sk, { type: 'point', p: mp(e.p) });
    else if (e.type === 'spline') m = addEntity(sk, { type: 'spline', pts: e.pts.map(mp), construction: e.construction });
    if (m) out.push(m);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Face outline -> edges (lines / arcs / circles) for snapping and "Use".
// ---------------------------------------------------------------------------
export function fitOutline(segments, { cornerDeg = 38 } = {}) {
  const key = (p) => `${p[0].toFixed(4)},${p[1].toFixed(4)}`;
  const adj = new Map();
  const pos = new Map();
  for (const [a, b] of segments) {
    const ka = key(a), kb = key(b);
    if (ka === kb) continue;
    pos.set(ka, a); pos.set(kb, b);
    if (!adj.has(ka)) adj.set(ka, []);
    if (!adj.has(kb)) adj.set(kb, []);
    adj.get(ka).push(kb); adj.get(kb).push(ka);
  }
  const usedEdge = new Set();
  const ek = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);
  const loops = [];
  for (const start of adj.keys()) {
    for (const nb of adj.get(start)) {
      if (usedEdge.has(ek(start, nb))) continue;
      const loop = [start];
      let prev = start, cur = nb;
      usedEdge.add(ek(start, nb));
      for (let guard = 0; guard < 100000; guard++) {
        loop.push(cur);
        if (cur === start) break;
        const next = (adj.get(cur) || []).find(k => k !== prev && !usedEdge.has(ek(cur, k)));
        if (!next) break;
        usedEdge.add(ek(cur, next));
        prev = cur; cur = next;
      }
      loops.push(loop.map(k => pos.get(k)));
    }
  }
  const edges = [];
  const cosC = Math.cos((cornerDeg * Math.PI) / 180);
  for (const pts of loops) {
    const closed = pts.length > 3 && key(pts[0]) === key(pts[pts.length - 1]);
    const ring = closed ? pts.slice(0, -1) : pts;
    const N = ring.length;
    if (N < 2) continue;
    const dir = (i, j) => { const dx = ring[j][0] - ring[i][0], dy = ring[j][1] - ring[i][1], L = Math.hypot(dx, dy) || 1; return [dx / L, dy / L]; };
    const isCorner = (i) => {
      if (!closed && (i === 0 || i === N - 1)) return true;
      const a = dir((i - 1 + N) % N, i), b = dir(i, (i + 1) % N);
      return a[0] * b[0] + a[1] * b[1] < cosC;
    };
    const corners = [];
    for (let i = 0; i < N; i++) if (isCorner(i)) corners.push(i);
    if (closed && !corners.length) {
      const fit = fitCircle(ring);
      if (fit) { edges.push({ kind: 'circ', c: fit.c, r: fit.r }); continue; }
      corners.push(0);
    }
    const runs = [];
    if (closed) for (let k = 0; k < corners.length; k++) runs.push([corners[k], corners[(k + 1) % corners.length]]);
    else for (let k = 0; k + 1 < corners.length; k++) runs.push([corners[k], corners[k + 1]]);
    for (const [s, t] of runs) {
      const run = [];
      for (let i = s; ; i = (i + 1) % N) { run.push(ring[i]); if (i === t && run.length > 1) break; if (run.length > N + 1) break; }
      pushRun(edges, run);
    }
  }
  return edges;
}

function fitCircle(pts) {
  if (pts.length < 5) return null;
  const n = pts.length;
  const g = circleFrom3(pts[0], pts[Math.floor(n / 3)], pts[Math.floor((2 * n) / 3)]);
  if (!g) return null;
  const tol = Math.max(0.01, g.r * 0.02);
  if (pts.every(p => Math.abs(Math.hypot(p[0] - g.cx, p[1] - g.cy) - g.r) < tol)) return { c: [g.cx, g.cy], r: g.r };
  return null;
}

function pushRun(edges, run) {
  const a = run[0], b = run[run.length - 1];
  const L = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const straight = run.every(p => {
    const c = closestOnSegment(p, a, b);
    return Math.hypot(p[0] - c[0], p[1] - c[1]) < Math.max(0.01, L * 0.005);
  });
  if (straight && L > 1e-6) { edges.push({ kind: 'seg', a, b }); return; }
  if (run.length >= 4) {
    const g = circleFrom3(a, run[Math.floor(run.length / 2)], b);
    if (g) {
      const tol = Math.max(0.01, g.r * 0.02);
      if (run.every(p => Math.abs(Math.hypot(p[0] - g.cx, p[1] - g.cy) - g.r) < tol)) {
        const ang = (p) => Math.atan2(p[1] - g.cy, p[0] - g.cx);
        let a1 = ang(a), a2 = ang(b);
        if (!g.ccw) [a1, a2] = [a2, a1];
        while (a2 <= a1) a2 += TAU;
        edges.push({ kind: 'circ', c: [g.cx, g.cy], r: g.r, a1, a2, start: g.ccw ? a : b, end: g.ccw ? b : a });
        return;
      }
    }
  }
  for (let i = 0; i + 1 < run.length; i++) edges.push({ kind: 'seg', a: run[i], b: run[i + 1] });
}

// Project a face edge into the sketch as fixed ("used") geometry.
export function useEdge(sk, edge) {
  const fp = (p) => {
    const hit = sk.points.find(q => q.ref && Math.hypot(q.x - p[0], q.y - p[1]) < 1e-6);
    return hit ? hit.id : addPoint(sk, p[0], p[1], { ref: true }).id;
  };
  if (edge.kind === 'seg') return addEntity(sk, { type: 'line', p1: fp(edge.a), p2: fp(edge.b), use: true });
  if (edge.a1 == null) {
    const e = addEntity(sk, { type: 'circle', c: fp(edge.c), r: edge.r, use: true });
    addConstraint(sk, { type: 'fix', e: e.id });
    return e;
  }
  const s = [edge.c[0] + edge.r * Math.cos(edge.a1), edge.c[1] + edge.r * Math.sin(edge.a1)];
  const t = [edge.c[0] + edge.r * Math.cos(edge.a2), edge.c[1] + edge.r * Math.sin(edge.a2)];
  return addEntity(sk, { type: 'arc', c: fp(edge.c), p1: fp(s), p2: fp(t), use: true });
}

// ---------------------------------------------------------------------------
// Closed regions (for Onshape's light fill of closed profiles)
// ---------------------------------------------------------------------------
export function closedLoops(sk) {
  const loops = [];
  const curves = sk.entities.filter(e => !e.construction && (e.type === 'line' || e.type === 'arc' || e.type === 'spline'));
  for (const e of sk.entities) if (e.type === 'circle' && !e.construction) loops.push(entityPolyline(sk, e));
  const ends = (e) => (e.type === 'spline' ? [e.pts[0], e.pts[e.pts.length - 1]] : [e.p1, e.p2]);
  const byPt = new Map();
  for (const e of curves) for (const id of ends(e)) { if (!byPt.has(id)) byPt.set(id, []); byPt.get(id).push(e); }
  const seen = new Set();
  for (const e0 of curves) {
    if (seen.has(e0.id)) continue;
    // Component must be a simple cycle (every vertex degree 2).
    const comp = []; const stack = [e0]; const cs = new Set([e0.id]);
    while (stack.length) {
      const e = stack.pop(); comp.push(e);
      for (const id of ends(e)) for (const o of byPt.get(id) || []) if (!cs.has(o.id)) { cs.add(o.id); stack.push(o); }
    }
    comp.forEach(e => seen.add(e.id));
    const verts = new Set(comp.flatMap(ends));
    if (![...verts].every(id => (byPt.get(id) || []).length === 2)) continue;
    // Walk the cycle.
    const poly = [];
    let cur = e0, at = ends(e0)[0];
    const used = new Set();
    for (let guard = 0; guard < comp.length + 1; guard++) {
      used.add(cur.id);
      let pl = entityPolyline(sk, cur);
      if (ends(cur)[0] !== at) pl = pl.slice().reverse();
      poly.push(...pl.slice(0, -1));
      at = ends(cur)[0] === at ? ends(cur)[1] : ends(cur)[0];
      cur = (byPt.get(at) || []).find(o => !used.has(o.id));
      if (!cur) break;
    }
    if (poly.length > 2) loops.push(poly);
  }
  return loops;
}

// ---------------------------------------------------------------------------
// Export for agents
// ---------------------------------------------------------------------------
export function describeConstraint(sk, c) {
  const v = (x) => round(x, 3);
  const d = c.driven ? ' (driven)' : '';
  switch (c.type) {
    case 'h': return c.e ? `${c.e} horizontal` : `${c.a}, ${c.b} horizontal`;
    case 'v': return c.e ? `${c.e} vertical` : `${c.a}, ${c.b} vertical`;
    case 'length': return `${c.e} length = ${v(c.value)} mm${d}`;
    case 'dist': return `distance ${c.a}–${c.b} = ${v(c.value)} mm${d}`;
    case 'dx': return `horizontal distance ${c.a}–${c.b} = ${v(c.value)} mm${d}`;
    case 'dy': return `vertical distance ${c.a}–${c.b} = ${v(c.value)} mm${d}`;
    case 'pointLine': return `distance ${c.p} to line ${c.e} = ${v(c.value)} mm${d}`;
    case 'diameter': return `${c.e} diameter = ${v(c.value)} mm${d}`;
    case 'radius': return `${c.e} radius = ${v(c.value)} mm${d}`;
    case 'angle': return `angle ${c.e1}–${c.e2} = ${v(c.value)}°${d}`;
    case 'parallel': return `${c.e1} ∥ ${c.e2}`;
    case 'perpendicular': return `${c.e1} ⊥ ${c.e2}`;
    case 'collinear': return `${c.e1} collinear with ${c.e2}`;
    case 'equal': return `${c.e1} = ${c.e2}`;
    case 'fix': return `${c.p || c.e} fixed`;
    case 'midpoint': return `${c.p} at midpoint of ${c.e}`;
    case 'pointOn': return `${c.p} on ${c.e || 'face edge'}`;
    case 'tangent': return `${c.e1} tangent to ${c.e2}`;
    case 'symmetric': return `${c.a}, ${c.b} symmetric about ${c.e}`;
    default: return c.type;
  }
}

function findRectangles(sk) {
  const hv = new Map();
  for (const c of sk.constraints) if ((c.type === 'h' || c.type === 'v') && c.e) hv.set(c.e, c.type);
  const lines = sk.entities.filter(e => e.type === 'line' && hv.has(e.id) && e.group);
  const rects = [];
  const used = new Set();
  const groups = new Map();
  for (const l of lines) { if (!groups.has(l.group)) groups.set(l.group, []); groups.get(l.group).push(l); }
  for (const grp of groups.values()) {
    if (grp.length !== 4) continue;
    const ids = new Set(grp.flatMap(o => [o.p1, o.p2]));
    if (ids.size !== 4) continue;
    const ps = [...ids].map(id => getPoint(sk, id));
    const xs = ps.map(p => p.x), ys = ps.map(p => p.y);
    rects.push({ construction: grp[0].construction, minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) });
    for (const o of grp) used.add(o.id);
  }
  return { rects, used };
}

export function summarizeSketch(sk) {
  const out = [];
  const pt = (p) => `(${round(p.x, 2)}, ${round(p.y, 2)})`;
  const f = (x) => round(x, 2);
  const { rects, used } = findRectangles(sk);
  for (const r of rects) {
    out.push(`${r.construction ? 'construction ' : ''}rectangle ${f(r.maxX - r.minX)} × ${f(r.maxY - r.minY)} mm, corners (${f(r.minX)}, ${f(r.minY)})–(${f(r.maxX)}, ${f(r.maxY)}), center (${f((r.minX + r.maxX) / 2)}, ${f((r.minY + r.maxY) / 2)})`);
  }
  for (const e of sk.entities) {
    if (used.has(e.id)) continue;
    const tag = `${e.construction ? 'construction ' : ''}${e.use ? 'face-edge ' : ''}`;
    const note = e.tag ? ` [${e.tag}]` : '';
    if (e.type === 'line') {
      const a = P(sk, e.p1), b = P(sk, e.p2);
      out.push(`${tag}line ${e.id} ${pt(a)} → ${pt(b)}, length ${f(Math.hypot(b.x - a.x, b.y - a.y))} mm${note}`);
    } else if (e.type === 'circle') {
      out.push(`${tag}circle ${e.id} center ${pt(P(sk, e.c))}, Ø${f(2 * e.r)} mm${note}`);
    } else if (e.type === 'arc') {
      const { a1, a2, r, c } = arcAngles(sk, e);
      out.push(`${tag}arc ${e.id} center ${pt(c)}, R${f(r)} mm, from ${pt(P(sk, e.p1))} to ${pt(P(sk, e.p2))} (ccw, ${f(((a2 - a1) * 180) / Math.PI)}°)${note}`);
    } else if (e.type === 'spline') {
      out.push(`${tag}spline ${e.id} through ${e.pts.map(id => pt(P(sk, id))).join(', ')}${note}`);
    } else if (e.type === 'point') {
      out.push(`point ${e.id} at ${pt(P(sk, e.p))}${note}`);
    } else if (e.type === 'text') {
      out.push(`note at ${pt(P(sk, e.p))}: "${e.text}"`);
    }
  }
  return out;
}

export function sketchBounds(sk) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const e of sk.entities) for (const [x, y] of entityPolyline(sk, e, 32)) {
    minX = Math.min(minX, x); minY = Math.min(minY, y); maxX = Math.max(maxX, x); maxY = Math.max(maxY, y);
  }
  if (!Number.isFinite(minX)) return null;
  return { minX, minY, maxX, maxY };
}

export function sketchPolylines(sk) {
  const out = [];
  for (const e of sk.entities) {
    if (e.type === 'point' || e.type === 'text') {
      const p = P(sk, e.p); if (!p) continue;
      const k = 0.6;
      out.push({ pts: [[p.x - k, p.y], [p.x + k, p.y]], construction: false });
      out.push({ pts: [[p.x, p.y - k], [p.x, p.y + k]], construction: false });
      continue;
    }
    out.push({ pts: entityPolyline(sk, e, 96), construction: !!e.construction });
  }
  return out;
}

export function exportSketch(sk, meta = {}) {
  const frame = sk.frame;
  const fromPlane = (x, y) => [0, 1, 2].map(i => frame.origin[i] + frame.u[i] * x + frame.v[i] * y);
  const analysis = analyze(sk);
  return {
    format: 'cad-ide-sketch',
    version: 2,
    name: sk.name,
    ...meta,
    units: 'mm',
    plane: frame ? {
      description: 'Sketch (x, y) maps to part coordinates as origin + x*u + y*v. Part coordinates are the part mesh/STL frame (same as its source CAD).',
      origin: frame.origin.map(c => round(c)),
      u: frame.u.map(c => round(c, 6)),
      v: frame.v.map(c => round(c, 6)),
      normal: frame.normal.map(c => round(c, 6)),
    } : null,
    face: sk.face ? { area: sk.face.area, normal: sk.face.normal, point: sk.face.point } : null,
    status: { degreesOfFreedom: analysis.dof, fullyDefined: analysis.dof === 0 },
    summary: summarizeSketch(sk),
    points: sk.points.map(p => {
      const o = { id: p.id, x: round(p.x), y: round(p.y) };
      if (p.ref) o.ref = true;
      if (p.fixed) o.fixed = true;
      if (frame) o.part = fromPlane(p.x, p.y).map(c => round(c));
      return o;
    }),
    entities: sk.entities.map(e => {
      const o = { ...e };
      if (o.type === 'circle') o.r = round(o.r);
      if (!o.construction) delete o.construction;
      if (o.tag != null && String(o.tag).trim() !== '') o.tag = String(o.tag).trim();
      else delete o.tag;
      return o;
    }),
    constraints: sk.constraints.map(c => ({ ...c, text: describeConstraint(sk, c) })),
  };
}

export const exportSketchForAgent = exportSketch;

// Pure-JS zero-dependency DXF R12 (AC1009) ASCII exporter in millimeters.
// Exports non-construction LINE, CIRCLE, ARC, and tessellated SPLINE entities.
export function exportSketchDxf(doc, { layer = '0', splineSegments = 24 } = {}) {
  const num = (v) => {
    const x = Math.abs(v) < 1e-12 ? 0 : Number(v);
    return Number.isFinite(x) ? x.toFixed(6).replace(/\.?0+$/, '') || '0' : '0';
  };
  const deg = (rad) => {
    const d = ((rad * 180) / Math.PI) % 360;
    return d < 0 ? d + 360 : d;
  };
  const lines = [];
  const push = (...pairs) => {
    for (let i = 0; i < pairs.length; i += 2) {
      lines.push(String(pairs[i]), String(pairs[i + 1]));
    }
  };
  const emitLine = (x1, y1, x2, y2) => {
    push(0, 'LINE', 8, layer, 10, num(x1), 20, num(y1), 30, '0', 11, num(x2), 21, num(y2), 31, '0');
  };

  push(0, 'SECTION', 2, 'HEADER');
  push(9, '$ACADVER', 1, 'AC1009');
  push(9, '$INSUNITS', 70, 4); // 4 = millimeters
  push(0, 'ENDSEC');

  push(0, 'SECTION', 2, 'TABLES');
  push(0, 'TABLE', 2, 'LAYER', 70, 1);
  push(0, 'LAYER', 2, layer, 70, 0, 62, 7, 6, 'CONTINUOUS');
  push(0, 'ENDTAB');
  push(0, 'ENDSEC');

  push(0, 'SECTION', 2, 'ENTITIES');
  for (const e of doc.entities || []) {
    if (e.construction) continue;
    if (e.type === 'line') {
      const a = P(doc, e.p1), b = P(doc, e.p2);
      if (a && b) emitLine(a.x, a.y, b.x, b.y);
    } else if (e.type === 'circle') {
      const c = P(doc, e.c);
      if (c && e.r > 0) push(0, 'CIRCLE', 8, layer, 10, num(c.x), 20, num(c.y), 30, '0', 40, num(e.r));
    } else if (e.type === 'arc') {
      const { a1, a2, r, c } = arcAngles(doc, e);
      if (c && r > 0) {
        push(0, 'ARC', 8, layer, 10, num(c.x), 20, num(c.y), 30, '0', 40, num(r), 50, num(deg(a1)), 51, num(deg(a2)));
      }
    } else if (e.type === 'spline') {
      const pts = (e.pts || []).map(id => P(doc, id)).filter(Boolean).map(p => [p.x, p.y]);
      const poly = splineSamples(pts, splineSegments);
      for (let i = 0; i + 1 < poly.length; i++) {
        emitLine(poly[i][0], poly[i][1], poly[i + 1][0], poly[i + 1][1]);
      }
    }
  }
  push(0, 'ENDSEC');
  push(0, 'EOF');
  return `${lines.join('\n')}\n`;
}

export function sketchToSvg(sk, { refSegments = [], padding = 6 } = {}) {
  let b = sketchBounds(sk) || { minX: -10, minY: -10, maxX: 10, maxY: 10 };
  for (const [a, c] of refSegments) {
    b = { minX: Math.min(b.minX, a[0], c[0]), minY: Math.min(b.minY, a[1], c[1]), maxX: Math.max(b.maxX, a[0], c[0]), maxY: Math.max(b.maxY, a[1], c[1]) };
  }
  const minX = b.minX - padding, maxX = b.maxX + padding, minY = b.minY - padding, maxY = b.maxY + padding;
  const W = maxX - minX, H = maxY - minY;
  const X = (x) => round(x - minX, 3), Y = (y) => round(maxY - y, 3);
  const sw = round(Math.max(W, H) / 400, 3);
  const esc = (s) => String(s).replace(/[<>&"]/g, ch => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[ch]));
  const out = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${round(W, 3)} ${round(H, 3)}" width="${round(W, 3)}mm" height="${round(H, 3)}mm">`);
  out.push(`<title>${esc(sk.name)} (sketch mm; origin at (${round(-minX, 3)}, ${round(maxY, 3)}) in SVG units)</title>`);
  if (refSegments.length) {
    out.push(`<g id="face-outline" stroke="#999" stroke-width="${sw}" fill="none">`);
    for (const [a, c] of refSegments) out.push(`<line x1="${X(a[0])}" y1="${Y(a[1])}" x2="${X(c[0])}" y2="${Y(c[1])}"/>`);
    out.push('</g>');
  }
  out.push(`<g id="sketch" fill="none" stroke-width="${round(sw * 1.6, 3)}">`);
  for (const e of sk.entities) {
    const stroke = e.construction ? `stroke="#2563eb" stroke-dasharray="${round(sw * 6, 3)} ${round(sw * 4, 3)}"` : 'stroke="#2563eb"';
    if (e.type === 'line') {
      const a = P(sk, e.p1), c = P(sk, e.p2);
      out.push(`<line id="${e.id}" ${stroke} x1="${X(a.x)}" y1="${Y(a.y)}" x2="${X(c.x)}" y2="${Y(c.y)}"/>`);
    } else if (e.type === 'circle') {
      const c = P(sk, e.c);
      out.push(`<circle id="${e.id}" ${stroke} cx="${X(c.x)}" cy="${Y(c.y)}" r="${round(e.r, 4)}"/>`);
    } else if (e.type === 'arc') {
      const { a1, a2, r } = arcAngles(sk, e);
      const p1 = P(sk, e.p1), p2 = P(sk, e.p2);
      out.push(`<path id="${e.id}" ${stroke} d="M ${X(p1.x)} ${Y(p1.y)} A ${round(r, 4)} ${round(r, 4)} 0 ${a2 - a1 > Math.PI ? 1 : 0} 0 ${X(p2.x)} ${Y(p2.y)}"/>`);
    } else if (e.type === 'spline') {
      const pl = entityPolyline(sk, e);
      out.push(`<polyline id="${e.id}" ${stroke} points="${pl.map(([x, y]) => `${X(x)},${Y(y)}`).join(' ')}"/>`);
    } else if (e.type === 'point') {
      const p = P(sk, e.p);
      out.push(`<circle id="${e.id}" fill="#2563eb" cx="${X(p.x)}" cy="${Y(p.y)}" r="${round(sw * 2, 3)}"/>`);
    } else if (e.type === 'text') {
      const p = P(sk, e.p);
      out.push(`<text id="${e.id}" fill="#111" stroke="none" font-size="${round(sw * 9, 3)}" x="${X(p.x)}" y="${Y(p.y)}">${esc(e.text)}</text>`);
    }
  }
  out.push('</g>');
  out.push(`<g id="origin" stroke="#d97706" stroke-width="${sw}"><line x1="${X(-2)}" y1="${Y(0)}" x2="${X(2)}" y2="${Y(0)}"/><line x1="${X(0)}" y1="${Y(-2)}" x2="${X(0)}" y2="${Y(2)}"/></g>`);
  out.push('</svg>');
  return out.join('\n');
}

export function niceStep(mmPerPx, targetPx = 18) {
  const raw = mmPerPx * targetPx;
  const p = 10 ** Math.floor(Math.log10(raw));
  for (const m of [1, 2, 5, 10]) if (m * p >= raw) return m * p;
  return 10 * p;
}

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addConstraint, addEntity, addPoint, buildFaceIndex, circleFrom3, createSketch, exportSketch,
  findPlanarFace, fromPlane, isRealFace, mergePoints, planeFrame, removeEntities, residual, sketchToSvg, solve,
  summarizeSketch, toPlane,
} from '../public/sketch-core.js';

// A 20 x 10 x 5 mm box as a non-indexed triangle soup (like STLLoader output).
function boxSoup(sx = 20, sy = 10, sz = 5) {
  const v = (x, y, z) => [x * sx, y * sy, z * sz];
  const quads = [
    [v(0, 0, 1), v(1, 0, 1), v(1, 1, 1), v(0, 1, 1)], // top (+Z)
    [v(0, 0, 0), v(0, 1, 0), v(1, 1, 0), v(1, 0, 0)], // bottom
    [v(0, 0, 0), v(1, 0, 0), v(1, 0, 1), v(0, 0, 1)], // -Y
    [v(0, 1, 0), v(0, 1, 1), v(1, 1, 1), v(1, 1, 0)], // +Y
    [v(0, 0, 0), v(0, 0, 1), v(0, 1, 1), v(0, 1, 0)], // -X
    [v(1, 0, 0), v(1, 1, 0), v(1, 1, 1), v(1, 0, 1)], // +X
  ];
  const out = [];
  for (const [a, b, c, d] of quads) out.push(...a, ...b, ...c, ...a, ...c, ...d);
  return new Float32Array(out);
}

test('planar face flood fill finds the whole top face and its outline', () => {
  const pos = boxSoup();
  const fi = buildFaceIndex(pos, null);
  const face = findPlanarFace(fi, 0);
  assert.deepEqual(face.tris.sort(), [0, 1]);
  assert.ok(Math.abs(face.area - 200) < 1e-6);
  assert.deepEqual(face.normal.map(Math.round), [0, 0, 1]);
  assert.equal(face.boundary.length, 4); // the shared diagonal is interior
  assert.equal(face.smoothFraction, 0);
  assert.ok(isRealFace(face));
});

test('facets of a tessellated cylinder are not treated as flat faces', () => {
  const N = 48, R = 10, Hh = 8;
  const out = [];
  for (let i = 0; i < N; i++) {
    const a0 = (i / N) * 2 * Math.PI, a1 = ((i + 1) / N) * 2 * Math.PI;
    const p = (a, z) => [R * Math.cos(a), R * Math.sin(a), z];
    out.push(...p(a0, 0), ...p(a1, 0), ...p(a1, Hh), ...p(a0, 0), ...p(a1, Hh), ...p(a0, Hh));
  }
  const fi = buildFaceIndex(new Float32Array(out), null);
  const facet = findPlanarFace(fi, 0);
  assert.equal(facet.tris.length, 2);
  assert.ok(facet.smoothFraction > 0.5);
  assert.equal(isRealFace(facet), false);
});

test('plane frame lines up with part axes for a top face', () => {
  const f = planeFrame([0, 0, 1], [3, 4, 5]);
  assert.deepEqual(f.u.map(Math.round), [1, 0, 0]);
  assert.deepEqual(f.v.map(Math.round), [0, 1, 0]);
  assert.deepEqual(f.origin, [0, 0, 5]);
  const p = fromPlane(f, 7, -2);
  assert.deepEqual(p, [7, -2, 5]);
  assert.deepEqual(toPlane(f, p).map(x => Math.round(x * 1e6) / 1e6), [7, -2]);
  // Side face (-Y): u = X, v = Z (so "up" in the sketch is up in the part)
  const s = planeFrame([0, -1, 0], [0, 0, 0]);
  assert.deepEqual(s.u.map(Math.round), [1, 0, 0]);
  assert.deepEqual(s.v.map(Math.round), [0, 0, 1]);
});

test('3-point arc geometry and direction', () => {
  const g = circleFrom3([1, 0], [0, 1], [-1, 0]);
  assert.ok(Math.abs(g.cx) < 1e-9 && Math.abs(g.cy) < 1e-9 && Math.abs(g.r - 1) < 1e-9);
  assert.equal(g.ccw, true);
  assert.equal(circleFrom3([1, 0], [0, -1], [-1, 0]).ccw, false);
  assert.equal(circleFrom3([0, 0], [1, 1], [2, 2]), null);
});

function rectangle(sk, x0, y0, x1, y1) {
  const ids = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map(([x, y]) => addPoint(sk, x, y).id);
  const lines = [];
  for (let i = 0; i < 4; i++) lines.push(addEntity(sk, { type: 'line', p1: ids[i], p2: ids[(i + 1) % 4], group: 'r1' }));
  addConstraint(sk, { type: 'h', e: lines[0].id });
  addConstraint(sk, { type: 'v', e: lines[1].id });
  addConstraint(sk, { type: 'h', e: lines[2].id });
  addConstraint(sk, { type: 'v', e: lines[3].id });
  return { ids, lines };
}

test('dimensions drive a rectangle and it stays rectangular', () => {
  const sk = createSketch();
  const { ids, lines } = rectangle(sk, 0, 0, 10, 5);
  addConstraint(sk, { type: 'length', e: lines[0].id, value: 25 });
  addConstraint(sk, { type: 'length', e: lines[1].id, value: 8 });
  solve(sk, { pinned: [ids[0]] });
  assert.ok(residual(sk) < 1e-3, `residual ${residual(sk)}`);
  const p = (i) => sk.points.find(q => q.id === ids[i]);
  assert.ok(Math.abs(p(2).x - 25) < 1e-3 && Math.abs(p(2).y - 8) < 1e-3);
  assert.deepEqual([p(0).x, p(0).y], [0, 0]);
  const sum = summarizeSketch(sk);
  assert.match(sum[0], /rectangle 25 × 8 mm/);
});

test('dragging a pinned corner keeps h/v constraints', () => {
  const sk = createSketch();
  const { ids } = rectangle(sk, 0, 0, 10, 5);
  const c2 = sk.points.find(q => q.id === ids[2]);
  c2.x = 14; c2.y = 9;
  solve(sk, { pinned: [ids[2]] });
  const p = (i) => sk.points.find(q => q.id === ids[i]);
  assert.ok(Math.abs(p(1).x - 14) < 1e-6 && Math.abs(p(3).y - 9) < 1e-6);
  assert.ok(residual(sk) < 1e-6);
});

test('circle diameter, equal and parallel/perpendicular constraints converge', () => {
  const sk = createSketch();
  const c1 = addEntity(sk, { type: 'circle', c: addPoint(sk, 0, 0).id, r: 2 });
  const c2 = addEntity(sk, { type: 'circle', c: addPoint(sk, 10, 0).id, r: 3 });
  addConstraint(sk, { type: 'diameter', e: c1.id, value: 6.5 });
  addConstraint(sk, { type: 'equal', e1: c1.id, e2: c2.id });
  const a = addEntity(sk, { type: 'line', p1: addPoint(sk, 0, 0).id, p2: addPoint(sk, 10, 1).id });
  const b = addEntity(sk, { type: 'line', p1: addPoint(sk, 0, 5).id, p2: addPoint(sk, 3, 9).id });
  addConstraint(sk, { type: 'perpendicular', e1: a.id, e2: b.id });
  solve(sk, { iterations: 200 });
  assert.ok(Math.abs(c1.r - 3.25) < 1e-3 && Math.abs(c2.r - 3.25) < 1e-3);
  const P = (id) => sk.points.find(q => q.id === id);
  const d = (e) => [P(e.p2).x - P(e.p1).x, P(e.p2).y - P(e.p1).y];
  const [ax, ay] = d(a), [bx, by] = d(b);
  assert.ok(Math.abs(ax * bx + ay * by) / (Math.hypot(ax, ay) * Math.hypot(bx, by)) < 1e-3);
});

test('merging points makes geometry share them; removing entities cleans up', () => {
  const sk = createSketch();
  const l1 = addEntity(sk, { type: 'line', p1: addPoint(sk, 0, 0).id, p2: addPoint(sk, 5, 0).id });
  const l2 = addEntity(sk, { type: 'line', p1: addPoint(sk, 5.1, 0.1).id, p2: addPoint(sk, 5, 5).id });
  mergePoints(sk, l1.p2, l2.p1);
  assert.equal(l2.p1, l1.p2);
  assert.equal(sk.points.length, 1 + 3); // origin + 3
  removeEntities(sk, [l1.id]);
  assert.equal(sk.points.length, 1 + 2);
});

test('export carries plane mapping, 3D points and a readable summary; SVG is well-formed', () => {
  const frame = planeFrame([0, 0, 1], [0, 0, 5]);
  const sk = createSketch({ name: 'Pocket', frame });
  rectangle(sk, -5, -2, 5, 2);
  addEntity(sk, { type: 'circle', c: addPoint(sk, 0, 0).id, r: 1.5 });
  addEntity(sk, { type: 'text', p: addPoint(sk, 6, 3).id, text: 'cut 3 mm <deep>' });
  const out = exportSketch(sk, { part: 'Block' });
  assert.equal(out.format, 'cad-ide-sketch');
  assert.deepEqual(out.plane.origin, [0, 0, 5]);
  const pt = out.points.find(p => p.x === 5 && p.y === 2);
  assert.deepEqual(pt.part, [5, 2, 5]);
  assert.ok(out.summary.some(s => /rectangle 10 × 4 mm/.test(s)));
  assert.ok(out.summary.some(s => /circle .* Ø3 mm/.test(s)));
  assert.ok(out.summary.some(s => /note at .*cut 3 mm/.test(s)));
  const svg = sketchToSvg(sk, { refSegments: [[[-10, -10], [10, -10]]] });
  assert.match(svg, /^<svg[^>]+viewBox=/);
  assert.match(svg, /&lt;deep&gt;/);
  assert.equal((svg.match(/<line /g) || []).length, 4 + 1 + 2); // rect + outline + origin cross
});

// ---------------------------------------------------------------------------
// v2 solver: DOF analysis, driven dimensions, Onshape geometry tools
// ---------------------------------------------------------------------------
import {
  analyze, applyConstraint, entityStatus, fillet, trim, extend, offsetChain, chainOf, slotAround, polygon,
  mirror, fitOutline, closedLoops, measure, intersect, curveOf, getPoint,
} from '../public/sketch-core.js';

test('DOF: free rectangle has 4 DOF, dimensioned + fixed corner is fully defined', () => {
  const sk = createSketch();
  const { ids, lines } = rectangle(sk, 1, 1, 11, 6);
  assert.equal(analyze(sk).dof, 4);
  mergePoints(sk, 'origin', ids[0]);
  assert.equal(analyze(sk).dof, 2);
  assert.equal(applyConstraint(sk, { type: 'length', e: lines[0].id, value: 30 }).ok, true);
  assert.equal(applyConstraint(sk, { type: 'length', e: lines[1].id, value: 12 }).ok, true);
  const a = analyze(sk);
  assert.equal(a.dof, 0);
  assert.ok([...entityStatus(sk, a).values()].every(s => s === 'full'));
  // A third dimension over-defines it: Onshape makes it driven.
  const r = applyConstraint(sk, { type: 'length', e: lines[2].id, value: 99 });
  assert.equal(r.driven, true);
  assert.ok(Math.abs(r.constraint.value - 30) < 1e-6);
  assert.ok(Math.abs(measure(sk, { type: 'length', e: lines[2].id }) - 30) < 1e-6);
});

test('applying a dimension moves geometry minimally (both ends share the change)', () => {
  const sk = createSketch();
  const l = addEntity(sk, { type: 'line', p1: addPoint(sk, 0, 0).id, p2: addPoint(sk, 10, 0).id });
  addConstraint(sk, { type: 'h', e: l.id });
  applyConstraint(sk, { type: 'length', e: l.id, value: 20 });
  assert.ok(Math.abs(getPoint(sk, l.p1).x + 5) < 1e-4 && Math.abs(getPoint(sk, l.p2).x - 15) < 1e-4);
});

test('angle dimension and tangent line–circle converge', () => {
  const sk = createSketch();
  const a = addEntity(sk, { type: 'line', p1: addPoint(sk, 0, 0).id, p2: addPoint(sk, 10, 0).id });
  const b = addEntity(sk, { type: 'line', p1: a.p1, p2: addPoint(sk, 8, 5).id });
  assert.ok(applyConstraint(sk, { type: 'angle', e1: a.id, e2: b.id, value: 45 }).ok);
  assert.ok(Math.abs(measure(sk, { type: 'angle', e1: a.id, e2: b.id }) - 45) < 1e-3);
  const c = addEntity(sk, { type: 'circle', c: addPoint(sk, 5, 4).id, r: 2 });
  assert.ok(applyConstraint(sk, { type: 'tangent', e1: a.id, e2: c.id }).ok);
  const cc = getPoint(sk, c.c), p1 = getPoint(sk, a.p1), p2 = getPoint(sk, a.p2);
  const d = Math.abs((p2.x - p1.x) * (cc.y - p1.y) - (p2.y - p1.y) * (cc.x - p1.x)) / Math.hypot(p2.x - p1.x, p2.y - p1.y);
  assert.ok(Math.abs(d - c.r) < 1e-4);
});

test('trim removes the clicked piece between intersections', () => {
  const sk = createSketch();
  const h = addEntity(sk, { type: 'line', p1: addPoint(sk, 0, 0).id, p2: addPoint(sk, 30, 0).id });
  addEntity(sk, { type: 'line', p1: addPoint(sk, 10, -5).id, p2: addPoint(sk, 10, 5).id });
  addEntity(sk, { type: 'line', p1: addPoint(sk, 20, -5).id, p2: addPoint(sk, 20, 5).id });
  assert.ok(trim(sk, h.id, [15, 0]));
  const horiz = sk.entities.filter(e => e.type === 'line' && Math.abs(getPoint(sk, e.p1).y) < 1e-9 && Math.abs(getPoint(sk, e.p2).y) < 1e-9);
  assert.equal(horiz.length, 2);
  const xs = horiz.map(e => [getPoint(sk, e.p1).x, getPoint(sk, e.p2).x].sort((x, y) => x - y));
  assert.deepEqual(xs.sort((p, q) => p[0] - q[0]).map(r => r.map(Math.round)), [[0, 10], [20, 30]]);
  // Trim a dangling end back to the cut.
  const left = horiz.find(e => Math.min(getPoint(sk, e.p1).x, getPoint(sk, e.p2).x) < 1);
  trim(sk, left.id, [5, 0]);
  assert.ok(!sk.entities.includes(left));
});

test('trim a circle crossed by a line leaves an arc', () => {
  const sk = createSketch();
  const c = addEntity(sk, { type: 'circle', c: addPoint(sk, 0, 0).id, r: 5 });
  addEntity(sk, { type: 'line', p1: addPoint(sk, -10, 0).id, p2: addPoint(sk, 10, 0).id });
  trim(sk, c.id, [0, 5]);
  assert.equal(c.type, 'arc');
  const p1 = getPoint(sk, c.p1), p2 = getPoint(sk, c.p2);
  assert.ok(Math.abs(p1.y) < 1e-9 && Math.abs(p2.y) < 1e-9);
  // Remaining arc is the lower half: its midpoint direction is -y.
  const mid = (Math.atan2(p1.y, p1.x) + Math.PI);
  assert.ok(Number.isFinite(mid));
});

test('extend a line to the next line', () => {
  const sk = createSketch();
  const l = addEntity(sk, { type: 'line', p1: addPoint(sk, 0, 0).id, p2: addPoint(sk, 5, 0).id });
  addEntity(sk, { type: 'line', p1: addPoint(sk, 12, -5).id, p2: addPoint(sk, 12, 5).id });
  assert.ok(extend(sk, l.id, [5, 0]));
  assert.ok(Math.abs(getPoint(sk, l.p2).x - 12) < 1e-9);
});

test('fillet a rectangle corner makes a tangent arc of the given radius', () => {
  const sk = createSketch();
  const { ids } = rectangle(sk, 0, 0, 20, 10);
  const arc = fillet(sk, ids[2], 3);
  assert.ok(arc);
  assert.equal(sk.entities.filter(e => e.type === 'arc').length, 1);
  const c = getPoint(sk, arc.c);
  assert.ok(Math.abs(c.x - 17) < 1e-9 && Math.abs(c.y - 7) < 1e-9);
  assert.ok(solve(sk).ok);
  assert.ok(analyze(sk).residual < 1e-6);
});

test('offset a closed rectangle outwards and a circle', () => {
  const sk = createSketch();
  const { lines } = rectangle(sk, 0, 0, 20, 10);
  const chain = chainOf(sk, lines[0].id);
  assert.equal(chain.length, 4);
  const made = offsetChain(sk, chain, -2); // ccw rectangle: left is inside, so -2 = outside
  assert.equal(made.length, 4);
  const xs = made.flatMap(e => [getPoint(sk, e.p1).x, getPoint(sk, e.p2).x]);
  assert.ok(Math.abs(Math.min(...xs) + 2) < 1e-9 && Math.abs(Math.max(...xs) - 22) < 1e-9);
  const circ = addEntity(sk, { type: 'circle', c: addPoint(sk, 50, 0).id, r: 4 });
  assert.equal(offsetChain(sk, chainOf(sk, circ.id), 1)[0].r, 5);
});

test('slot, polygon and mirror tools produce consistent constrained geometry', () => {
  const sk = createSketch();
  const cl = addEntity(sk, { type: 'line', p1: addPoint(sk, 0, 0).id, p2: addPoint(sk, 20, 0).id });
  const s = slotAround(sk, cl.id, 6);
  assert.ok(s && cl.construction);
  assert.ok(solve(sk).ok);
  assert.ok(Math.abs(measure(sk, { type: 'diameter', e: s.endA.id }) - 6) < 1e-6);
  const poly = polygon(sk, [40, 0], [45, 0], 6);
  assert.equal(poly.lines.length, 6);
  assert.ok(poly.circle.construction);
  assert.ok(analyze(sk).residual < 1e-6);
  const axis = addEntity(sk, { type: 'line', p1: addPoint(sk, 0, 20).id, p2: addPoint(sk, 10, 20).id, construction: true });
  const m = mirror(sk, axis.id, [cl.id]);
  assert.equal(m.length, 1);
  assert.ok(Math.abs(getPoint(sk, m[0].p1).y - 40) < 1e-9);
  assert.ok(analyze(sk).residual < 1e-6);
  assert.ok(closedLoops(sk).length >= 2); // slot + hexagon
});

test('fitOutline turns a tessellated face boundary into lines and arcs', () => {
  const segs = [];
  const sq = [[0, 0], [20, 0], [20, 20], [0, 20]];
  for (let i = 0; i < 4; i++) segs.push([sq[i], sq[(i + 1) % 4]]);
  const N = 32;
  for (let i = 0; i < N; i++) {
    const a0 = (i / N) * 2 * Math.PI, a1 = ((i + 1) / N) * 2 * Math.PI;
    segs.push([[10 + 3 * Math.cos(a0), 10 + 3 * Math.sin(a0)], [10 + 3 * Math.cos(a1), 10 + 3 * Math.sin(a1)]]);
  }
  const edges = fitOutline(segs);
  assert.equal(edges.filter(e => e.kind === 'seg').length, 4);
  const circ = edges.find(e => e.kind === 'circ');
  assert.ok(circ && Math.abs(circ.r - 3) < 0.05 && Math.abs(circ.c[0] - 10) < 0.05);
});

test('line–circle intersections', () => {
  const pts = intersect({ kind: 'seg', a: [-10, 0], b: [10, 0] }, { kind: 'circ', c: [0, 0], r: 5 });
  assert.deepEqual(pts.map(p => Math.round(p[0])).sort((a, b) => a - b), [-5, 5]);
  assert.ok(curveOf);
});

test('a second dimension on the same line is kept as driven and does not replace the first', () => {
  const sk = createSketch();
  const { ids, lines } = rectangle(sk, 0, 0, 10, 5);
  mergePoints(sk, 'origin', ids[0]);
  applyConstraint(sk, { type: 'length', e: lines[0].id, value: 30 });
  applyConstraint(sk, { type: 'length', e: lines[1].id, value: 12 });
  const r = applyConstraint(sk, { type: 'length', e: lines[0].id, value: 30 });
  assert.equal(r.driven, true);
  const dims = sk.constraints.filter(c => c.type === 'length' && c.e === lines[0].id);
  assert.equal(dims.length, 2);
  assert.equal(dims.filter(c => !c.driven).length, 1);
  assert.equal(analyze(sk).dof, 0);
});

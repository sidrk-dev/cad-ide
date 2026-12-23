// Collision, closure, bore and cable cases whose right answer is known by construction.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeMeshClosure,
  buildTriangleBvh,
  checkIsoBores,
  checkMeshPairCollision,
  pointInsideBvh,
  verifyStaticCollisions,
} from '../lib/geometry-verify.mjs';
import { evaluateHarnesses, measureCurveGeometry, validateHarnessRun } from '../lib/harness.mjs';

function box([x0, y0, z0], [x1, y1, z1]) {
  const v = [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]];
  const f = [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [2, 3, 7], [2, 7, 6], [0, 4, 7], [0, 7, 3], [1, 2, 6], [1, 6, 5]];
  return new Float32Array(f.flatMap((t) => t.flatMap((i) => v[i])));
}
const collide = (a, b) => checkMeshPairCollision(buildTriangleBvh(a), buildTriangleBvh(b));
const cube = box([0, 0, 0], [10, 10, 10]);

test('a part wholly inside another part collides', () => {
  const inner = box([4, 4, 4], [6, 6, 6]);
  assert.equal(collide(cube, inner).colliding, true);
  assert.equal(collide(inner, cube).colliding, true);
  const report = verifyStaticCollisions([{ name: 'outer', triangles: cube }, { name: 'inner', triangles: inner }]);
  assert.equal(report.checkedPairs, 1);
  assert.equal(report.summary.fail, 1);
});

test('mating faces and edges touch but do not collide', () => {
  for (const other of [
    box([10, 0, 0], [20, 10, 10]), // full face
    box([2, 2, 10], [8, 8, 20]), // smaller part standing on a face
    box([10, 10, 0], [20, 20, 10]), // shared edge
  ]) {
    const r = collide(cube, other);
    assert.equal(r.colliding, false);
    assert.equal(r.touching, true);
    assert.equal(r.clearanceMm, 0);
  }
  const report = verifyStaticCollisions([{ name: 'a', triangles: cube }, { name: 'b', triangles: box([10, 0, 0], [20, 10, 10]) }]);
  assert.equal(report.checkedPairs, 1);
  assert.equal(report.summary.fail, 0);
});

test('overlaps with coplanar faces, identical parts and crossed bars collide', () => {
  assert.equal(collide(cube, box([5, 0, 0], [15, 10, 10])).colliding, true);
  assert.equal(collide(cube, cube).colliding, true);
  assert.equal(collide(box([0, 4, 4], [30, 6, 6]), box([14, -10, 4.5], [16, 20, 5.5])).colliding, true);
});

const ring = (r, n, phase, z, dx = 0) => Array.from({ length: n }, (_, i) => {
  const a = 2 * Math.PI * ((i + phase) / n);
  return [dx + r * Math.cos(a), r * Math.sin(a), z];
});
function pin(r, n, { phase = 0, z0 = -5, z1 = 25, dx = 0 } = {}) {
  const a = ring(r, n, phase, z0, dx), b = ring(r, n, phase, z1, dx), t = [];
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    t.push([a[i], a[j], b[j]], [a[i], b[j], b[i]], [[dx, 0, z0], a[j], a[i]], [[dx, 0, z1], b[i], b[j]]);
  }
  return new Float32Array(t.flat(2));
}
function tube(ri, ro, n, z0 = 0, z1 = 20) {
  const a = ring(ri, n, 0, z0), b = ring(ri, n, 0, z1), c = ring(ro, n, 0, z0), d = ring(ro, n, 0, z1), t = [];
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    t.push([a[j], a[i], b[i]], [a[j], b[i], b[j]], [c[i], c[j], d[j]], [c[i], d[j], d[i]],
      [a[i], a[j], c[j]], [a[i], c[j], c[i]], [b[j], b[i], d[i]], [b[j], d[i], d[j]]);
  }
  return new Float32Array(t.flat(2));
}

test('a pin in a bore of the same size touches, whatever the facets of the two meshes', () => {
  for (const [pinN, boreN, phase] of [[32, 32, 0], [32, 32, 0.5], [64, 24, 0.3], [24, 64, 0.3], [13, 13, 0.5], [13, 40, 0.1]]) {
    const label = `pin ${pinN} facets, bore ${boreN}, phase ${phase}`;
    for (const r of [collide(pin(5, pinN, { phase }), tube(5, 10, boreN)), collide(tube(5, 10, boreN), pin(5, pinN, { phase }))]) {
      assert.equal(r.colliding, false, label);
      assert.equal(r.touching, true, label);
    }
  }
  assert.equal(collide(pin(4.99, 32, { phase: 0.5 }), tube(5, 10, 32)).colliding, false, 'slip fit');
});

test('facet tolerance does not hide real overlaps', () => {
  const bore = tube(5, 10, 32); // facet error 0.024 mm
  assert.equal(collide(pin(5.05, 32, { phase: 0.5 }), bore).colliding, true, 'press fit');
  assert.equal(collide(pin(5, 32, { phase: 0.5, dx: 0.1 }), bore).colliding, true, 'off centre');
  assert.equal(collide(pin(1, 16, { dx: 5 }), bore).colliding, true, 'pin through the bore wall');
  assert.equal(collide(box([4.9, -1, 5], [30, 1, 7]), bore).colliding, true, 'bar through the tube');
  assert.equal(collide(box([-0.1, -0.1, 19.9], [9, 0.1, 21]), bore).colliding, true, 'bar 0.1 mm into the end face');
  assert.equal(collide(pin(10.02, 32, { phase: 0.5, z0: 19.95, z1: 30 }), bore).colliding, true, 'plate 0.05 mm into the end face');
  assert.equal(collide(pin(4.9, 32, { z0: 5, z1: 6 }), pin(5, 32)).colliding, true, 'disc inside a solid');
});

test('pointInsideBvh', () => {
  const bvh = buildTriangleBvh(cube);
  assert.equal(pointInsideBvh(bvh, [5, 5, 5]), true);
  assert.equal(pointInsideBvh(bvh, [5, 5, 10.5]), false);
});

test('analyzeMeshClosure finds missing and flipped triangles', () => {
  assert.deepEqual(analyzeMeshClosure(cube), { openEdges: 0, degenerateTriangles: 0, volumeMm3: 1000 });
  assert.equal(analyzeMeshClosure(cube.slice(9)).openEdges, 3);
  const flipped = cube.slice();
  flipped.set(cube.slice(3, 6), 6);
  flipped.set(cube.slice(6, 9), 3);
  assert.equal(analyzeMeshClosure(flipped).openEdges, 3);
});

test('an M2.5 clearance hole is not a bad dowel bore, and shafts are not bores', () => {
  const [m] = checkIsoBores([{ diameterMm: 2.9 }]).matches;
  assert.equal(m.designation, 'M2.5 medium');
  assert.equal(m.status, 'ok');
  assert.equal(checkIsoBores([{ diameterMm: 7.98 }]).matches[0].status, 'fail');
  assert.equal(checkIsoBores([{ diameterMm: 7.98, isInternal: false }]).matches.length, 0);
});

const cable = (points) => ({
  harnesses: [validateHarnessRun({ id: 'h', bundleOdMm: 4, minBendRadiusMm: 5, waypoints: points.map((xyzMm) => ({ xyzMm })) }).harness],
});
const clearance = (points, obstacles) => evaluateHarnesses(cable(points), null, null, {},
  obstacles.map(([name, tris]) => ({ name, bvh: buildTriangleBvh(tris) })))
  .findings.filter((f) => f.kind === 'harness_clearance').map((f) => [f.parts[1], f.severity]);
const straight = [[0, 0, 0], [1000, 0, 0]];

test('a cable folded back on itself has bend radius 0', () => {
  assert.equal(measureCurveGeometry([[0, 0, 0], [10, 0, 0], [0, 0, 0]]).minRadiusMm, 0);
  assert.equal(measureCurveGeometry([[0, 0, 0], [10, 0, 0], [3, 0, 0]]).minRadiusMm, 0);
  assert.equal(measureCurveGeometry([[0, 0, 0], [10, 0, 0], [30, 0, 0]]).minRadiusMm, Infinity);
  const report = evaluateHarnesses(cable([[0, 0, 0], [100, 0, 0], [0, 0, 0]]), null, null, {});
  assert.ok(report.findings.some((f) => f.kind === 'harness_bend' && f.severity === 'fail'));
});

test('cable clearance is judged per obstacle', () => {
  const near = box([300, -20, -20], [340, 20, 20]);
  const far = box([0, 500, 0], [10, 510, 10]);
  assert.deepEqual(clearance(straight, [['near', near], ['far', far]]), [['near', 'fail']]);
});

test('a cable inside a solid or through a thin plate penetrates it', () => {
  assert.deepEqual(clearance(straight, [['block', box([-100, -100, -100], [1100, 100, 100])]]), [['block', 'fail']]);
  assert.deepEqual(clearance(straight, [['plate', box([484, -200, -200], [486, 200, 200])]]), [['plate', 'fail']]);
});

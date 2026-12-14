import test from 'node:test';
import assert from 'node:assert/strict';
import { BoxGeometry, BufferGeometry, Float32BufferAttribute, PlaneGeometry } from 'three';
import {
  PLA_DENSITY_G_CM3,
  computeMeshMetrics,
  createPartHistory,
  diffMetrics,
  estimateMassGrams,
  formatDeltaBadge,
  hasMetricsChange,
} from '../public/part-history.js';

function approx(actual, expected, tol = 1e-4, msg) {
  assert.ok(
    Math.abs(actual - expected) <= tol,
    msg || `expected ${actual} to be within ${tol} of ${expected}`
  );
}

test('computeMeshMetrics handles indexed and non-indexed BoxGeometry identically', () => {
  const indexed = new BoxGeometry(10, 20, 30);
  const nonIndexed = indexed.toNonIndexed();

  for (const [label, geo] of [['indexed', indexed], ['non-indexed', nonIndexed]]) {
    const m = computeMeshMetrics(geo);
    approx(m.volumeMm3, 6000, 1e-3, `${label} volume`);
    approx(m.areaMm2, 2200, 1e-3, `${label} area`);
    assert.equal(m.tris, 12, `${label} tris`);
    approx(m.min.x, -5); approx(m.min.y, -10); approx(m.min.z, -15);
    approx(m.max.x, 5); approx(m.max.y, 10); approx(m.max.z, 15);
    approx(m.size.x, 10); approx(m.size.y, 20); approx(m.size.z, 30);
    assert.equal(m.closed, true, `${label} closed`);
  }
});

test('computeMeshMetrics preserves precision far from origin and detects open meshes', () => {
  const shifted = new BoxGeometry(10, 20, 30);
  shifted.translate(500, -300, 1200);
  const m = computeMeshMetrics(shifted);
  approx(m.volumeMm3, 6000, 1e-2);
  approx(m.min.x, 495); approx(m.max.x, 505);
  approx(m.min.z, 1185); approx(m.max.z, 1215);
  assert.equal(m.closed, true);

  const plane = new PlaneGeometry(10, 25);
  const pm = computeMeshMetrics(plane);
  approx(pm.areaMm2, 250, 1e-4);
  assert.equal(pm.tris, 2);
  assert.equal(pm.closed, false);

  const empty = computeMeshMetrics(new BufferGeometry());
  assert.equal(empty.tris, 0);
  assert.equal(empty.volumeMm3, 0);
  assert.equal(empty.closed, false);
});

test('diffMetrics computes volume, size, bounds, triangle deltas and badges', () => {
  const g1 = new BoxGeometry(10, 20, 30);
  const g2 = new BoxGeometry(12, 20, 30);
  g2.translate(1, 0, 0); // min.x stays -5, max.x moves 5 -> 7

  const m1 = computeMeshMetrics(g1);
  const m2 = computeMeshMetrics(g2);
  const d = diffMetrics(m1, m2);

  approx(d.dVol, 1200, 1e-3);
  approx(d.dVolPct, 20, 1e-3);
  approx(d.dSize.x, 2); approx(d.dSize.y, 0); approx(d.dSize.z, 0);
  approx(d.dMin.x, 0); approx(d.dMax.x, 2);
  assert.equal(d.dTris, 0);
  assert.equal(hasMetricsChange(d), true);

  const badge = formatDeltaBadge(d);
  assert.match(badge, /ΔVol \+20\.0%/);
  assert.match(badge, /ΔX \+2\.0/);

  // Mass estimate at 1.24 g/cm^3 (1000 mm^3 = 1 cm^3)
  approx(estimateMassGrams(1000), PLA_DENSITY_G_CM3, 1e-6);
  approx(estimateMassGrams(6000), 6 * 1.24, 1e-6);

  // Identical meshes report no change
  const noDiff = diffMetrics(m1, m1);
  assert.equal(hasMetricsChange(noDiff), false);
  assert.equal(formatDeltaBadge(noDiff), '');
});

test('createPartHistory tracks revisions up to maxRevisions and supports baseline reset', () => {
  const hist = createPartHistory({ maxRevisions: 3 });

  const b1 = new BoxGeometry(10, 10, 10);
  hist.record('p1', b1, { isLive: false });
  assert.equal(hist.getRevisionCount('p1'), 1);
  assert.equal(hist.getDiff('p1'), null);
  assert.equal(hist.hasChange('p1'), false);

  const b2 = new BoxGeometry(11, 10, 10);
  hist.record('p1', b2, { isLive: true });
  assert.equal(hist.getRevisionCount('p1'), 2);
  assert.equal(hist.hasChange('p1'), true);
  approx(hist.getDiff('p1').dVol, 100, 1e-3);
  approx(hist.getDiff('p1').dSize.x, 1, 1e-4);

  // Push several more live revisions beyond maxRevisions
  hist.record('p1', new BoxGeometry(12, 10, 10), { isLive: true });
  hist.record('p1', new BoxGeometry(14, 10, 10), { isLive: true });
  assert.equal(hist.getRevisionCount('p1'), 4);
  approx(hist.getDiff('p1').dVol, 200, 1e-3);
  approx(hist.getDiff('p1').dSize.x, 2, 1e-4);

  // Resetting baseline keeps latest metrics and clears delta
  hist.resetBaseline();
  assert.equal(hist.getRevisionCount('p1'), 1);
  assert.equal(hist.hasChange('p1'), false);
  approx(hist.getLatest('p1').volumeMm3, 1400, 1e-3);

  // Non-indexed custom tetrahedron works too
  const tetra = new BufferGeometry();
  tetra.setAttribute('position', new Float32BufferAttribute([
    0, 0, 0,  0, 10, 0,  10, 0, 0,
    0, 0, 0,  10, 0, 0,  0, 0, 10,
    0, 0, 0,  0, 0, 10,  0, 10, 0,
    10, 0, 0, 0, 10, 0,  0, 0, 10,
  ], 3));
  const tm = computeMeshMetrics(tetra);
  approx(tm.volumeMm3, (10 * 10 * 10) / 6, 1e-3);
  assert.equal(tm.closed, true);

  hist.remove('p1');
  assert.equal(hist.getLatest('p1'), null);
});

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  fitCircleFromBoundaryPoints,
  findSnapTarget,
  computeAngleDeg,
  computePlaneGapMm,
  formatMeasurementSummary,
} from '../public/measure.js';

import {
  formatTorqueBar,
  formatGateBadge,
  buildHarnessTubeSegments,
  gatePoses,
  normalizeEcadData,
  normalizeGatesData,
  normalizeHarnessData,
} from '../public/robot-panel.js';

function approx(actual, expected, tol = 1e-2, msg = '') {
  assert.ok(
    Math.abs(actual - expected) <= tol,
    `${msg ? msg + ': ' : ''}expected ${actual} to be within ${tol} of ${expected}`
  );
}

function makeCirclePoints(center, normal, radius, count = 24, arcRad = Math.PI * 2) {
  const len = Math.hypot(normal[0], normal[1], normal[2]);
  const n = [normal[0] / len, normal[1] / len, normal[2] / len];
  const ref = Math.abs(n[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  const ux = ref[1] * n[2] - ref[2] * n[1];
  const uy = ref[2] * n[0] - ref[0] * n[2];
  const uz = ref[0] * n[1] - ref[1] * n[0];
  const ul = Math.hypot(ux, uy, uz);
  const u = [ux / ul, uy / ul, uz / ul];
  const v = [
    n[1] * u[2] - n[2] * u[1],
    n[2] * u[0] - n[0] * u[2],
    n[0] * u[1] - n[1] * u[0],
  ];
  const pts = [];
  for (let i = 0; i < count; i++) {
    const t = arcRad >= Math.PI * 2 - 1e-6 ? (i / count) * arcRad : (i / (count - 1)) * arcRad;
    const c = Math.cos(t) * radius;
    const s = Math.sin(t) * radius;
    pts.push([
      center[0] + u[0] * c + v[0] * s,
      center[1] + u[1] * c + v[1] * s,
      center[2] + u[2] * c + v[2] * s,
    ]);
  }
  return pts;
}

// Build a flat rectangular plate with a circular through-hole ring on Z = 0
function makePlateWithHoleGeometry(centerX, centerY, radius, halfSize = 20, segs = 24) {
  const positions = [];
  const outerPts = [
    [centerX - halfSize, centerY - halfSize, 0],
    [centerX + halfSize, centerY - halfSize, 0],
    [centerX + halfSize, centerY + halfSize, 0],
    [centerX - halfSize, centerY + halfSize, 0],
  ];
  const ringPts = Array.from({ length: segs }, (_, i) => {
    const t = (i / segs) * Math.PI * 2;
    return [centerX + Math.cos(t) * radius, centerY + Math.sin(t) * radius, 0];
  });

  const pushTri = (a, b, c) => {
    positions.push(...a, ...b, ...c);
  };

  // Connect each ring segment to the nearest outer corner to tile the face around the hole
  for (let i = 0; i < segs; i++) {
    const a = ringPts[i];
    const b = ringPts[(i + 1) % segs];
    const angle = ((i + 0.5) / segs) * Math.PI * 2;
    let cIdx;
    if (angle < Math.PI * 0.5) cIdx = 2; // +x, +y
    else if (angle < Math.PI) cIdx = 3; // -x, +y
    else if (angle < Math.PI * 1.5) cIdx = 0; // -x, -y
    else cIdx = 1; // +x, -y
    // Outward winding (+Z normal)
    pushTri(outerPts[cIdx], b, a);
    // Bridge corner transitions so the coplanar face forms a single connected patch
    const nextAngle = ((i + 1.5) / segs) * Math.PI * 2;
    let nextC;
    if (nextAngle >= Math.PI * 2) nextC = 2;
    else if (nextAngle < Math.PI * 0.5) nextC = 2;
    else if (nextAngle < Math.PI) nextC = 3;
    else if (nextAngle < Math.PI * 1.5) nextC = 0;
    else nextC = 1;
    if (nextC !== cIdx) {
      pushTri(outerPts[cIdx], outerPts[nextC], b);
    }
  }

  return {
    attributes: {
      position: {
        array: new Float32Array(positions),
        count: positions.length / 3,
        itemSize: 3,
      },
    },
  };
}

// ---------------------------------------------------------------------------
// 1. fitCircleFromBoundaryPoints
// ---------------------------------------------------------------------------
test('fitCircleFromBoundaryPoints fits XY circle to < 0.01 mm', () => {
  const pts = makeCirclePoints([12.5, -7.25, 4.0], [0, 0, 1], 3.2, 24);
  const fit = fitCircleFromBoundaryPoints(pts, [0, 0, 1]);
  assert.ok(fit);
  approx(fit.center[0], 12.5, 0.005, 'cx');
  approx(fit.center[1], -7.25, 0.005, 'cy');
  approx(fit.center[2], 4.0, 0.005, 'cz');
  approx(fit.radius, 3.2, 0.005, 'radius');
  approx(fit.diameter, 6.4, 0.01, 'diameter');
  approx(fit.rmsError, 0, 1e-4, 'rmsError');
});

test('fitCircleFromBoundaryPoints fits tilted 3D plane circle & partial arc accurately', () => {
  const normal = [1, 2, 2]; // norm = 3
  const center = [10, 20, 30];
  const radius = 5.5;
  const pts = makeCirclePoints(center, normal, radius, 16, Math.PI * 1.2);
  const fit = fitCircleFromBoundaryPoints(pts, normal);
  assert.ok(fit);
  approx(fit.center[0], center[0], 0.01, 'cx');
  approx(fit.center[1], center[1], 0.01, 'cy');
  approx(fit.center[2], center[2], 0.01, 'cz');
  approx(fit.diameter, radius * 2, 0.01, 'diameter');
  assert.ok(fit.rmsError < 0.01);
});

test('fitCircleFromBoundaryPoints rejects fewer than 3 or collinear points', () => {
  assert.equal(fitCircleFromBoundaryPoints([[0, 0, 0], [1, 0, 0]], [0, 0, 1]), null);
  assert.equal(fitCircleFromBoundaryPoints([[0, 0, 0], [1, 0, 0], [2, 0, 0], [3, 0, 0]], [0, 0, 1]), null);
});

// ---------------------------------------------------------------------------
// 2. findSnapTarget (vertex, midpoint, hole-center, surface)
// ---------------------------------------------------------------------------
test('findSnapTarget snaps to vertex and edge midpoint with matrixWorld transform', () => {
  // Single large right triangle in local space, shifted +100 X via column-major matrixWorld
  const geom = {
    attributes: {
      position: {
        array: new Float32Array([
          0, 0, 0,
          40, 0, 0,
          0, 40, 0,
        ]),
        count: 3,
        itemSize: 3,
      },
    },
  };
  const translateX100 = [
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    100, 0, 0, 1,
  ];

  // Near vertex (100, 0, 0)
  const vSnap = findSnapTarget([101.2, 0.8, 0], [0, 0, 1], geom, translateX100, { snapRadiusMm: 3.0 });
  assert.equal(vSnap.kind, 'vertex');
  approx(vSnap.point[0], 100, 1e-4);
  approx(vSnap.point[1], 0, 1e-4);

  // Near edge midpoint (120, 0, 0)
  const mSnap = findSnapTarget([120.5, 1.0, 0], [0, 0, 1], geom, translateX100, { snapRadiusMm: 3.0 });
  assert.equal(mSnap.kind, 'midpoint');
  approx(mSnap.point[0], 120, 1e-4);
  approx(mSnap.point[1], 0, 1e-4);

  // Far inside triangle -> surface fallback
  const sSnap = findSnapTarget([112, 12, 0], [0, 0, 1], geom, translateX100, { snapRadiusMm: 3.0 });
  assert.equal(sSnap.kind, 'surface');
  approx(sSnap.point[0], 112, 1e-4);
  approx(sSnap.point[1], 12, 1e-4);
});

test('findSnapTarget prioritizes hole-center when hovering near hole rim', () => {
  const plate = makePlateWithHoleGeometry(15, -5, 4.0, 25, 24);
  const rimHover = [15 + 4.1, -5 + 0.2, 0];
  const snap = findSnapTarget(rimHover, [0, 0, 1], plate, null, { snapRadiusMm: 3.0 });
  assert.equal(snap.kind, 'hole-center');
  approx(snap.point[0], 15, 0.01, 'hole cx');
  approx(snap.point[1], -5, 0.01, 'hole cy');
  approx(snap.diameterMm, 8.0, 0.01, 'hole diameter');
  approx(snap.radiusMm, 4.0, 0.01, 'hole radius');
});

// ---------------------------------------------------------------------------
// 3. computeAngleDeg & computePlaneGapMm & formatMeasurementSummary
// ---------------------------------------------------------------------------
test('computeAngleDeg computes exact angles and guards degenerate rays', () => {
  approx(computeAngleDeg([1, 0, 0], [0, 0, 0], [0, 1, 0]), 90, 1e-6);
  approx(computeAngleDeg([1, 0, 0], [0, 0, 0], [-1, 0, 0]), 180, 1e-6);
  approx(computeAngleDeg([1, 0, 0], [0, 0, 0], [1, 1, 0]), 45, 1e-6);
  assert.equal(computeAngleDeg([0, 0, 0], [0, 0, 0], [1, 0, 0]), null);
});

test('computePlaneGapMm computes parallel face gap regardless of normal sign', () => {
  approx(computePlaneGapMm([0, 0, 10], [0, 0, 1], [5, -3, 12.5], [0, 0, -1]), 2.5, 1e-6);
  const n = [1, 1, 0];
  approx(computePlaneGapMm([0, 0, 0], n, [Math.SQRT2, Math.SQRT2, 5], n), 2.0, 1e-6);
  assert.equal(computePlaneGapMm([0, 0, 0], [0, 0, 0], [0, 0, 1], [0, 0, 1]), null);
});

test('formatMeasurementSummary produces concise readable text for all modes', () => {
  assert.match(
    formatMeasurementSummary({ mode: 'distance', distanceMm: 42.5, delta: [30, 20, 22.36], partNames: ['a', 'b'] }),
    /42\.50 mm.*ΔX 30\.00.*\[a ↔ b\]/
  );
  assert.match(
    formatMeasurementSummary({ mode: 'diameter', diameterMm: 6.4, radiusMm: 3.2, center: [10, 20, 5], partNames: ['plate'] }),
    /Ø 6\.40 mm.*R 3\.20 mm.*\[plate\]/
  );
  assert.match(
    formatMeasurementSummary({ mode: 'angle', angleDeg: 90, vertex: [0, 0, 0], partNames: ['p1'] }),
    /90\.00°/
  );
  assert.match(
    formatMeasurementSummary({ mode: 'gap', gapMm: 2.5, parallel: true, partNames: ['top', 'bot'] }),
    /Gap: 2\.50 mm/
  );
});

// ---------------------------------------------------------------------------
// 4. formatTorqueBar, formatGateBadge, buildHarnessTubeSegments
// ---------------------------------------------------------------------------
test('formatTorqueBar classifies ok / warn / fail and computes percentages', () => {
  const okBar = formatTorqueBar({
    id: 'wrist', name: 'Wrist', type: 'revolute', unit: 'Nm',
    required: 6, absRequired: 6, continuousLimit: 16, peakLimit: 51, status: 'ok',
  });
  assert.equal(okBar.tone, 'ok');
  assert.equal(okBar.overLimit, false);
  approx(okBar.pctOfPeak, (6 / 51) * 100, 0.2);

  const warnBar = formatTorqueBar({
    id: 'elbow', name: 'Elbow', type: 'revolute', unit: 'Nm',
    required: -38, absRequired: 38, continuousLimit: 45, peakLimit: 113, status: 'warn',
  });
  assert.equal(warnBar.tone, 'warn');
  assert.match(warnBar.text, /38\.00 \/ 45 cont \/ 113 peak N·m/);

  const failBar = formatTorqueBar({
    id: 'shoulder', name: 'Shoulder', type: 'revolute', unit: 'Nm',
    required: 240, absRequired: 240, continuousLimit: 79, peakLimit: 230, status: 'fail',
  });
  assert.equal(failBar.tone, 'fail');
  assert.equal(failBar.overLimit, true);
  assert.equal(failBar.pctOfPeak, 100);
});

test('formatGateBadge handles PASS, WARN promotion, FAIL, STALE, and CARRIED_FAIL', () => {
  const pass = formatGateBadge({ id: 'G1', name: 'Geometry', status: 'PASS', failures: [], warnings: [] });
  assert.equal(pass.status, 'PASS');
  assert.equal(pass.cssClass, 'gate-pass');

  const warn = formatGateBadge({ id: 'G2', name: 'Clearances', status: 'PASS', failures: [], warnings: ['tight gap'] });
  assert.equal(warn.status, 'WARN');
  assert.equal(warn.warningCount, 1);

  const fail = formatGateBadge({ id: 'G3', name: 'Kinematics', status: 'FAIL', failures: ['clash'], warnings: [] });
  assert.equal(fail.status, 'FAIL');
  assert.equal(fail.failureCount, 1);

  const carried = formatGateBadge({ id: 'G4', name: 'ECAD', status: 'CARRIED_FAIL', failures: ['old fail'], warnings: [] });
  assert.equal(carried.status, 'CARRIED_FAIL');
  assert.equal(carried.label, 'CARRIED FAIL');

  const stale = formatGateBadge({ id: 'G7', name: 'Visual', status: 'STALE', failures: [], warnings: [] });
  assert.equal(stale.status, 'STALE');
});

test('buildHarnessTubeSegments colors bend-radius and clearance violations bright red', () => {
  // Healthy straight power cable
  const straight = buildHarnessTubeSegments({
    id: 'h_ok',
    name: 'Power Trunk',
    lane: 'power',
    bundleOdMm: 6,
    minBendRadiusMm: 20,
    curve: [[0, 0, 0], [50, 0, 0], [100, 0, 0], [150, 0, 0]],
  });
  assert.equal(straight.hasViolation, false);
  assert.equal(straight.segments.length, 1);
  assert.equal(straight.segments[0].violation, false);
  assert.equal(straight.segments[0].color, '#f97316');

  // Tight hairpin bend (radius << 20 mm) + obstacle clash
  const bad = buildHarnessTubeSegments({
    id: 'h_bad',
    name: 'CAN Bus',
    lane: 'can',
    bundleOdMm: 4,
    minBendRadiusMm: 25,
    actualMinBendRadiusMm: 3.2,
    minBendPointMm: [50, 4, 0],
    bendViolation: true,
    minClearanceMm: -1.4,
    closestObstacle: 'Bracket_A',
    clearancePointMm: [100, 0, 0],
    curve: [
      [0, 0, 0],
      [40, 0, 0],
      [50, 4, 0],
      [60, 0, 0],
      [100, 0, 0],
      [140, 0, 0],
    ],
  });
  assert.equal(bad.hasViolation, true);
  assert.ok(bad.segments.some((s) => s.violation && s.color === '#ef4444'));
  assert.ok(bad.markers.some((m) => m.kind === 'bend'));
  assert.ok(bad.markers.some((m) => m.kind === 'clearance'));
});

test('Run Gates sweeps the pose on screen and every joint to both ends of its range', () => {
  const robot = { joints: [
    { id: 'a', type: 'revolute', limits: { lower: -1, upper: 2 } },
    { id: 'b', type: 'prismatic', limits: { lower: 0, upper: 100 } },
    { id: 'c', type: 'continuous' },
    { id: 'd', type: 'fixed' },
    { id: 'e', type: 'revolute', mimic: { joint: 'a' } },
    { id: 'f', type: 'prismatic' },
  ] };
  const now = { a: 0.5, b: 10, c: 0 };
  assert.deepEqual(gatePoses(robot, now), [
    now, { ...now, a: -1 }, { ...now, a: 2 }, { ...now, b: 0 }, { ...now, b: 100 },
    { ...now, c: -Math.PI / 2 }, { ...now, c: Math.PI / 2 },
  ]);
});

test('the panel reads GET and POST answers of the server alike', () => {
  const gates = [{ id: 'G1', status: 'PASS' }];
  assert.deepEqual(normalizeGatesData({ exitCode: 0, result: { gates } }).gates, gates); // POST /api/gates/run
  assert.deepEqual(normalizeGatesData({ modelId: 'm', state: { gates } }).gates, gates); // GET /api/gates
  assert.deepEqual(normalizeGatesData({ state: null }).gates, []);
  assert.deepEqual(normalizeHarnessData({ harnesses: [{}], evaluation: { runs: [{ id: 'h' }] } }).runs, [{ id: 'h' }]);
  assert.deepEqual(normalizeHarnessData({ available: false, evaluation: null }).runs, []);
  const ecad = normalizeEcadData({ available: true, verification: { holeChecks: [1], keepoutBoxes: [2], findings: [3], worstErrorMm: 0.1 } });
  assert.deepEqual([ecad.holeChecks, ecad.keepoutBoxes, ecad.findings, ecad.worstErrorMm], [[1], [2], [3], 0.1]);
  assert.deepEqual(normalizeEcadData({ available: false, verification: null }).holeChecks, []);
});

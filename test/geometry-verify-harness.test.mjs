import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildTriangleBvh,
  checkIsoBores,
  checkMeshPairCollision,
  checkToolAccessSweep,
  computeWallThicknessField,
  parseStlTriangles,
  runRoboticsDfm,
  transformTriangles,
  verifyKinematicSweep,
  verifyStaticCollisions,
} from '../lib/geometry-verify.mjs';
import {
  evaluateHarnesses,
  generateWireSchedule,
  readHarnessSpec,
  sampleCatmullRom3D,
} from '../lib/harness.mjs';

// ============================================================================
// Procedural Binary & ASCII STL Helpers
// ============================================================================

function makeBoxTriangles(minX, minY, minZ, maxX, maxY, maxZ) {
  const p = [
    [minX, minY, minZ],
    [maxX, minY, minZ],
    [maxX, maxY, minZ],
    [minX, maxY, minZ],
    [minX, minY, maxZ],
    [maxX, minY, maxZ],
    [maxX, maxY, maxZ],
    [minX, maxY, maxZ],
  ];
  // 12 outward-wound triangles (right-hand rule)
  return [
    [p[0], p[2], p[1]], [p[0], p[3], p[2]], // -Z bottom
    [p[4], p[5], p[6]], [p[4], p[6], p[7]], // +Z top
    [p[0], p[1], p[5]], [p[0], p[5], p[4]], // -Y front
    [p[2], p[3], p[7]], [p[2], p[7], p[6]], // +Y back
    [p[0], p[4], p[7]], [p[0], p[7], p[3]], // -X left
    [p[1], p[2], p[6]], [p[1], p[6], p[5]], // +X right
  ];
}

function writeBinaryStl(tris, headerText = 'solid proc') {
  const buf = Buffer.alloc(84 + tris.length * 50);
  buf.write(headerText.slice(0, 80), 0, 'ascii');
  buf.writeUInt32LE(tris.length, 80);
  let off = 84;
  for (const [a, b, c] of tris) {
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    buf.writeFloatLE(nx / len, off); off += 4;
    buf.writeFloatLE(ny / len, off); off += 4;
    buf.writeFloatLE(nz / len, off); off += 4;
    for (const v of [a, b, c]) {
      buf.writeFloatLE(v[0], off); off += 4;
      buf.writeFloatLE(v[1], off); off += 4;
      buf.writeFloatLE(v[2], off); off += 4;
    }
    buf.writeUInt16LE(0, off); off += 2;
  }
  return buf;
}

function makeAsciiStl(tris) {
  const lines = ['solid ascii_box'];
  for (const [a, b, c] of tris) {
    lines.push('  facet normal 0 0 1', '    outer loop');
    for (const v of [a, b, c]) {
      lines.push(`      vertex ${v[0]} ${v[1]} ${v[2]}`);
    }
    lines.push('    endloop', '  endfacet');
  }
  lines.push('endsolid ascii_box');
  return lines.join('\n');
}

function makeTranslationMat4(tx, ty, tz) {
  return [
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    tx, ty, tz, 1,
  ];
}

function makeRotZMat4(rad) {
  const c = Math.cos(rad), s = Math.sin(rad);
  return [
    c, s, 0, 0,
    -s, c, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1,
  ];
}

function mulMat4(a, b) {
  const out = new Array(16).fill(0);
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) sum += a[k * 4 + row] * b[col * 4 + k];
      out[col * 4 + row] = sum;
    }
  }
  return out;
}

function makeCylinderTriangles(radius, height, segments = 24) {
  const tris = [];
  const top = [0, 0, height];
  const bot = [0, 0, 0];
  for (let i = 0; i < segments; i++) {
    const t0 = (i / segments) * Math.PI * 2;
    const t1 = ((i + 1) / segments) * Math.PI * 2;
    const b0 = [radius * Math.cos(t0), radius * Math.sin(t0), 0];
    const b1 = [radius * Math.cos(t1), radius * Math.sin(t1), 0];
    const u0 = [radius * Math.cos(t0), radius * Math.sin(t0), height];
    const u1 = [radius * Math.cos(t1), radius * Math.sin(t1), height];
    tris.push([bot, b1, b0], [top, u0, u1], [b0, b1, u1], [b0, u1, u0]);
  }
  return tris;
}

// ============================================================================
// 1. STL Parser & BVH Collision / Minimum Distance
// ============================================================================

test('parseStlTriangles parses binary STL starting with "solid" and ASCII STL', () => {
  const box = makeBoxTriangles(0, 0, 0, 10, 10, 10);
  const binBuf = writeBinaryStl(box, 'solid misleading binary header');
  const parsedBin = parseStlTriangles(binBuf);
  assert.equal(parsedBin.count, 12);
  assert.equal(parsedBin.triangles.length, 12 * 9);
  assert.deepEqual(parsedBin.bounds.min, [0, 0, 0]);
  assert.deepEqual(parsedBin.bounds.max, [10, 10, 10]);

  const parsedAscii = parseStlTriangles(makeAsciiStl(box));
  assert.equal(parsedAscii.count, 12);
  assert.equal(parsedAscii.triangles.length, 12 * 9);
  assert.deepEqual(parsedAscii.bounds.max, [10, 10, 10]);

  const shifted = transformTriangles(parsedBin.triangles, makeTranslationMat4(5, -2, 3));
  const shiftedBvh = buildTriangleBvh(shifted, 4);
  assert.deepEqual(shiftedBvh.bounds.min, [5, -2, 3]);
  assert.deepEqual(shiftedBvh.bounds.max, [15, 8, 13]);
});

test('checkMeshPairCollision detects overlapping cubes and exact 2.5 mm clearance', () => {
  const cubeA = parseStlTriangles(writeBinaryStl(makeBoxTriangles(0, 0, 0, 10, 10, 10)));
  const bvhA = buildTriangleBvh(cubeA.triangles, 4);

  // Overlapping cube shifted +5 along X (5..15)
  const cubeOverlap = transformTriangles(cubeA.triangles, makeTranslationMat4(5, 0, 0));
  const resOverlap = checkMeshPairCollision(bvhA, buildTriangleBvh(cubeOverlap, 4));
  assert.equal(resOverlap.colliding, true);
  assert.ok(resOverlap.overlapPairs > 0);
  assert.ok(Array.isArray(resOverlap.contactPointMm) && resOverlap.contactPointMm.length === 3);
  assert.ok(resOverlap.contactPointMm[0] >= 4.9 && resOverlap.contactPointMm[0] <= 10.1);

  // Non-overlapping cube separated by exactly 2.5 mm (12.5..22.5)
  const cubeGap = transformTriangles(cubeA.triangles, makeTranslationMat4(12.5, 0, 0));
  const resGap = checkMeshPairCollision(bvhA, buildTriangleBvh(cubeGap, 4), { clearanceWarnMm: 3.0 });
  assert.equal(resGap.colliding, false);
  assert.equal(resGap.overlapPairs, 0);
  assert.equal(resGap.contactPointMm, null);
  assert.ok(Math.abs(resGap.clearanceMm - 2.5) < 1e-4, `expected ~2.5 mm, got ${resGap.clearanceMm}`);
  assert.equal(resGap.warn, true);
  assert.equal(resGap.closestPair.length, 2);
  const [pA, pB] = resGap.closestPair;
  assert.ok(Math.abs(Math.hypot(pB[0] - pA[0], pB[1] - pA[1], pB[2] - pA[2]) - 2.5) < 1e-4);

  // Static verification with ignorePairs (Base-Overlapper and Overlapper-Neighbor both ignored)
  const staticRes = verifyStaticCollisions([
    { name: 'Base', bvh: bvhA },
    { name: 'Overlapper', bvh: buildTriangleBvh(cubeOverlap, 4) },
    { name: 'Neighbor', bvh: buildTriangleBvh(cubeGap, 4) },
  ], {
    ignorePairs: [['Base', 'Overlapper'], ['Overlapper', 'Neighbor']],
    clearanceWarnMm: 2.0,
  });
  assert.equal(staticRes.summary.fail, 0);
  assert.equal(staticRes.summary.warn, 0);
  assert.ok(Math.abs(staticRes.minClearanceMm - 2.5) < 1e-4);
});

// ============================================================================
// 2. Kinematic Sweep Verification
// ============================================================================

test('verifyKinematicSweep detects collision at pose 2 while clear at pose 0', () => {
  const fixedTris = parseStlTriangles(writeBinaryStl(makeBoxTriangles(20, -5, 0, 30, 5, 10))).triangles;
  const armTris = parseStlTriangles(writeBinaryStl(makeBoxTriangles(0, -3, 2, 10, 3, 8))).triangles;
  const parts = [
    { name: 'Stanchion', link: 'base', triangles: fixedTris, bvh: buildTriangleBvh(fixedTris) },
    { name: 'ArmLink', link: 'arm', triangles: armTris, bvh: buildTriangleBvh(armTris) },
  ];

  const poses = [
    { id: 0, xShift: 0 },   // 0..10 vs 20..30 -> 10 mm clear
    { id: 1, xShift: 8 },   // 8..18 vs 20..30 -> 2 mm clear
    { id: 2, xShift: 15 },  // 15..25 vs 20..30 -> colliding!
  ];
  const fkFn = (_robot, pose) => ({
    base: makeTranslationMat4(0, 0, 0),
    arm: makeTranslationMat4(pose.xShift, 0, 0),
  });

  const report = verifyKinematicSweep(parts, {}, fkFn, poses, { clearanceWarnMm: 1.0 });
  assert.equal(report.poseCount, 3);
  assert.equal(report.summary.fail, 1);
  const hit = report.findings[0];
  assert.equal(hit.severity, 'fail');
  assert.equal(hit.kind, 'sweep_contact');
  assert.deepEqual(hit.parts, ['Stanchion', 'ArmLink']);
  assert.equal(hit.pose.id, 2);
  assert.equal(hit.clearanceMm, 0);
  assert.ok(Array.isArray(hit.contactPointMm));
  assert.match(hit.message, /ArmLink/);
});

// ============================================================================
// 3. Tool-Access & Fastener Insertion Sweep
// ============================================================================

test('checkToolAccessSweep detects blocking cover plate along +Z and passes when moved aside', () => {
  const coverTris = parseStlTriangles(writeBinaryStl(makeBoxTriangles(-15, -15, 18, 15, 15, 22))).triangles;
  const sideBlockTris = parseStlTriangles(writeBinaryStl(makeBoxTriangles(30, 30, 18, 45, 45, 22))).triangles;

  const fastener = {
    name: 'M4_DeckBolt',
    headPointMm: [0, 0, 0],
    approachAxis: '+Z',
  };

  const blocked = checkToolAccessSweep(
    fastener,
    [
      { name: 'TopCover', bvh: buildTriangleBvh(coverTris) },
      { name: 'SideBracket', bvh: buildTriangleBvh(sideBlockTris) },
    ],
    { toolDiameterMm: 8.0, toolLengthMm: 40.0, approachAxis: [0, 0, 1] },
  );
  assert.equal(blocked.clear, false);
  assert.deepEqual(blocked.blockingParts, ['TopCover']);
  assert.equal(blocked.firstBlocker, 'TopCover');
  assert.ok(Math.abs(blocked.firstObstructionMm - 18.0) < 1e-3);

  // Move cover aside past tool radius (4 mm)
  const movedCover = transformTriangles(coverTris, makeTranslationMat4(25, 0, 0));
  const cleared = checkToolAccessSweep(
    fastener,
    [{ name: 'TopCover', bvh: buildTriangleBvh(movedCover) }],
    { toolDiameterMm: 8.0, toolLengthMm: 40.0, approachAxis: [0, 0, 1] },
  );
  assert.equal(cleared.clear, true);
  assert.deepEqual(cleared.blockingParts, []);
  assert.equal(cleared.firstObstructionMm, null);
});

// ============================================================================
// 4. BVH Wall Thickness Probe
// ============================================================================

test('computeWallThicknessField returns exact 2.0 mm on a 20x20x2 mm plate', () => {
  const plateTris = parseStlTriangles(writeBinaryStl(makeBoxTriangles(0, 0, 0, 20, 20, 2))).triangles;
  const plateBvh = buildTriangleBvh(plateTris, 4);
  const field = computeWallThicknessField(plateBvh, plateTris, { minWallMm: 2.5, maxSamples: 200 });
  assert.ok(field.sampleCount > 0);
  assert.ok(Math.abs(field.minThicknessMm - 2.0) < 1e-3, `expected 2.0, got ${field.minThicknessMm}`);
  assert.ok(Math.abs(field.medianThicknessMm - 2.0) < 1e-3, `expected median 2.0, got ${field.medianThicknessMm}`);
  assert.ok(field.thinCount > 0);

  const okField = computeWallThicknessField(plateBvh, plateTris, { minWallMm: 1.5, maxSamples: 200 });
  assert.equal(okField.thinCount, 0);
});

// ============================================================================
// 5. Multi-Process Robotics DFM & ISO Bores
// ============================================================================

test('checkIsoBores matches Ø8.00 H7 dowel, 6001 Ø28 bearing, M3 clearance, and M3 heat-set insert', () => {
  const res = checkIsoBores([
    { name: 'dowel_a', diameterMm: 8.005 },
    { name: 'dowel_tight', diameterMm: 7.98 },
    { name: 'brg_6001_press', diameterMm: 27.985 },
    { name: 'brg_6001_slip', diameterMm: 28.03 },
    { name: 'bolt_m3', diameterMm: 3.4 },
    { name: 'insert_m3', diameterMm: 4.2 },
    { name: 'brg_6202', diameterMm: 35.01 },
  ]);

  const byName = Object.fromEntries(res.matches.map((m) => [m.cylinder, m]));
  assert.equal(byName.dowel_a.designation, 'Ø8 H7');
  assert.equal(byName.dowel_a.status, 'ok');
  assert.equal(byName.dowel_tight.status, 'fail');
  assert.equal(byName.brg_6001_press.designation, '6001');
  assert.equal(byName.brg_6001_press.fitBand, 'press_fit');
  assert.equal(byName.brg_6001_slip.fitBand, 'slip_fit');
  assert.equal(byName.bolt_m3.designation, 'M3 medium');
  assert.equal(byName.insert_m3.designation, 'M3 insert');
  assert.equal(byName.brg_6202.designation, '6202');
});

test('runRoboticsDfm checks FDM bed-fit/overhangs, CNC 3-axis rules, and Sheet Metal rules', () => {
  // FDM oversized part
  const bigBox = parseStlTriangles(writeBinaryStl(makeBoxTriangles(0, 0, 0, 260, 100, 15))).triangles;
  const fdmFail = runRoboticsDfm(
    { name: 'Chassis', process: 'fdm', printerBedMm: [220, 220, 250] },
    buildTriangleBvh(bigBox),
    bigBox,
    { minWallMm: 1.2 },
  );
  assert.equal(fdmFail.passed, false);
  assert.equal(fdmFail.metrics.bedFit, false);
  assert.ok(fdmFail.findings.some((f) => f.id.includes('bed_fit')));

  // FDM small cylinder fits fine
  const cylTris = parseStlTriangles(writeBinaryStl(makeCylinderTriangles(15, 20, 16))).triangles;
  const fdmOk = runRoboticsDfm(
    { name: 'Spacer', process: 'fdm', printerBedMm: [220, 220, 250] },
    buildTriangleBvh(cylTris),
    cylTris,
    { minWallMm: 1.2 },
  );
  assert.equal(fdmOk.metrics.bedFit, true);
  assert.equal(fdmOk.summary.fail, 0);

  // CNC 3-axis: small corner radius, deep pocket ratio > 4, undercut, thin web
  // L-shaped overhang block for undercut detection along +Z
  const basePlate = makeBoxTriangles(0, 0, 0, 30, 30, 10);
  const overhang = makeBoxTriangles(0, 0, 20, 30, 30, 21.0); // thin 1.0 mm web + undercut below z=20
  const undercutTris = parseStlTriangles(writeBinaryStl([...basePlate, ...overhang])).triangles;
  const cncRes = runRoboticsDfm(
    {
      name: 'ShoulderYoke',
      process: 'cnc',
      cncToolRadiusMm: 3.175,
      setupAxis: '+Z',
      pockets: [{ name: 'motor_pocket', cornerRadiusMm: 1.5, depthMm: 22, widthMm: 5 }],
      cylinders: [{ name: 'deep_pin', diameterMm: 4, depthMm: 20, cornerRadiusMm: 2.0 }],
    },
    buildTriangleBvh(undercutTris),
    undercutTris,
  );
  assert.equal(cncRes.passed, false);
  assert.ok(cncRes.findings.some((f) => f.id.includes('corner_radius') || f.id.includes('pocket_corner')));
  assert.ok(cncRes.findings.some((f) => f.id.includes('depth_ratio') || f.id.includes('pocket_depth')));
  assert.ok(cncRes.findings.some((f) => f.id.includes('undercut') && cncRes.metrics.undercutTriangles > 0));
  assert.ok(cncRes.findings.some((f) => f.id.includes('thin_web')));

  // Sheet metal: thickness 2.0 mm, hole too close to edge & bend, sharp bend radius
  const sheetTris = parseStlTriangles(writeBinaryStl(makeBoxTriangles(0, 0, 0, 60, 40, 2))).triangles;
  const sheetRes = runRoboticsDfm(
    {
      name: 'Bracket',
      process: 'sheet',
      thicknessMm: 2.0,
      bends: [{ name: 'b1', innerRadiusMm: 1.0 }],
      holes: [{ name: 'mount_m3', diameterMm: 3.4, centerMm: [3.0, 20, 1], bendDistanceMm: 2.5 }],
    },
    buildTriangleBvh(sheetTris),
    sheetTris,
  );
  assert.ok(sheetRes.findings.some((f) => f.id.includes('bend_radius')));
  assert.ok(sheetRes.findings.some((f) => f.id.includes('hole_edge')));
  assert.ok(sheetRes.findings.some((f) => f.id.includes('hole_bend')));
});

// ============================================================================
// 6. 3D Wire-Harness Engineering & Cut-Length Schedule
// ============================================================================

test('evaluateHarnesses catches bend-radius violation, stretch/slack, igus fill > 60%, clearance, and spec drift', () => {
  const spec = {
    harnesses: [
      {
        id: 'can_arm',
        name: 'Arm CAN Bus',
        lane: 'can',
        bundleOdMm: 10, // area = 78.54 mm²
        minBendRadiusMm: 35,
        channelInnerAreaMm2: 100, // 78.5% fill > 60% igus guideline!
        channelFillLimitPct: 60,
        maxStretchMm: 25,
        specLengthMm: 120,
        terminationAllowMm: 40,
        waypoints: [
          { link: 'base', xyzMm: [0, 0, 0], fixed: true },
          { link: 'shoulder', xyzMm: [60, 0, 0] },
          { link: 'forearm', xyzMm: [120, 10, 0] },
        ],
      },
    ],
  };

  // FK rotates forearm up sharply & shifts outward on lift pose
  const fkFn = (_robot, pose) => {
    const deg = pose.shoulderDeg ?? 0;
    const lift = pose.liftMm ?? 0;
    const rot = makeRotZMat4((deg * Math.PI) / 180);
    return {
      base: makeTranslationMat4(0, 0, 0),
      shoulder: makeTranslationMat4(0, 0, lift * 0.2),
      forearm: mulMat4(makeTranslationMat4(0, 0, lift), rot),
    };
  };

  // Obstacle right across midpoint when lifted
  const strutBvh = buildTriangleBvh(
    parseStlTriangles(writeBinaryStl(makeBoxTriangles(55, -20, -2, 65, 20, 2))).triangles,
  );

  // Home pose: gently curved, checks igus fill violation
  const homeEval = evaluateHarnesses(spec, {}, fkFn, { shoulderDeg: 0, liftMm: 0 }, [{ name: 'Strut', bvh: strutBvh }]);
  assert.equal(homeEval.runs[0].fillViolation, true);
  assert.ok(homeEval.runs[0].channelFillPct > 60);
  assert.ok(homeEval.findings.some((f) => f.kind === 'harness_fill'));
  assert.ok(homeEval.findings.some((f) => f.kind === 'harness_clearance'));

  // Lifted + folded pose: triggers bend radius violation, stretch > 25 mm, and specLengthMm drift
  const extremePose = { shoulderDeg: 145, liftMm: 60 };
  const extremeEval = evaluateHarnesses(spec, {}, fkFn, extremePose);
  const run = extremeEval.runs[0];
  assert.ok(run.curve.length >= 65); // 2 segments * 32 samples + 1
  assert.equal(run.bendViolation, true, `expected bend violation, minR=${run.actualMinBendRadiusMm}`);
  assert.ok(Array.isArray(run.minBendPointMm));
  assert.equal(run.stretchViolation, true, `expected stretch violation, delta=${run.deltaVsHomeMm}`);
  assert.equal(run.specDriftViolation, true, `expected spec drift, drift=${run.driftVsSpecMm}`);
  assert.ok(extremeEval.findings.some((f) => f.kind === 'harness_bend'));
  assert.ok(extremeEval.findings.some((f) => f.kind === 'harness_stretch'));
  assert.ok(extremeEval.findings.some((f) => f.kind === 'harness_drift'));

  // Wire schedule across sweep poses computes worst-case max + termination allowance
  const sched = generateWireSchedule(spec, {}, fkFn, [
    { shoulderDeg: 0, liftMm: 0 },
    { shoulderDeg: 60, liftMm: 20 },
    extremePose,
  ]);
  assert.equal(sched.poseCount, 3);
  assert.equal(sched.entries.length, 1);
  const entry = sched.entries[0];
  assert.ok(Math.abs(entry.cutLengthMm - (entry.maxLengthMm + 40)) < 0.05);
  assert.equal(entry.hasSpecDrift, true);
  assert.equal(sched.driftWarnings.length, 1);
});

test('sampleCatmullRom3D interpolates endpoints smoothly with >= 32 samples/segment', () => {
  const pts = [[0, 0, 0], [50, 0, 0], [50, 50, 0]];
  const curve = sampleCatmullRom3D(pts, 32);
  assert.equal(curve.length, 65);
  assert.deepEqual(curve[0], [0, 0, 0]);
  assert.deepEqual(curve[32], [50, 0, 0]);
  assert.deepEqual(curve[64], [50, 50, 0]);
});

test('readHarnessSpec loads electrical/harness/harnesses.json and enforces workspace containment', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cad-ide-harness-'));
  const outside = await mkdtemp(join(tmpdir(), 'cad-ide-outside-'));
  try {
    const modelDir = join(root, 'robot');
    const harnessDir = join(modelDir, 'electrical', 'harness');
    await mkdir(harnessDir, { recursive: true });
    await writeFile(
      join(harnessDir, 'harnesses.json'),
      JSON.stringify({
        harnesses: [
          {
            id: 'pwr_main',
            name: 'Main 24V Bus',
            lane: 'power',
            bundleOdMm: 8,
            minBendRadiusMm: 32,
            specLengthMm: 450,
            waypoints: [
              { link: 'base', xyzMm: [0, 0, 0], fixed: true },
              { link: 'torso', xyzMm: [0, 0, 400] },
            ],
          },
        ],
      }),
      'utf8',
    );

    const loaded = await readHarnessSpec(modelDir, root);
    assert.equal(loaded.available, true);
    assert.equal(loaded.harnesses.length, 1);
    assert.equal(loaded.harnesses[0].lane, 'power');
    assert.equal(loaded.harnesses[0].channelFillLimitPct, 60);

    // Reject path escaping workspace
    await writeFile(join(outside, 'secret.json'), JSON.stringify({ harnesses: [] }), 'utf8');
    const escaped = await readHarnessSpec(outside, root);
    assert.equal(escaped.available, false);

    // Symlink containment check (skip gracefully if OS denies symlink creation)
    try {
      const linkPath = join(modelDir, 'harnesses.json');
      await symlink(join(outside, 'secret.json'), linkPath);
      const viaLink = await readHarnessSpec(modelDir, root);
      assert.equal(viaLink.harnesses[0].id, 'pwr_main'); // symlink skipped, fell back to contained file
    } catch {}
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

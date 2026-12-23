import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  parseKicadPcbOutlineAndHoles,
  parseMechanicalEnvelopeJson,
  readEcadSpec,
  verifyEcadMcad,
} from '../lib/ecad-mcad.mjs';
import {
  computeGatesExitCode,
  evaluateGates,
  loadGateState,
  renderGatesReportMarkdown,
  saveGateState,
} from '../lib/gates.mjs';
import {
  createRequest,
  deleteRequest,
  listCaptures,
  listRequests,
  listSketches,
  readSketch,
  saveCapture,
  updateRequestStatus,
} from '../lib/agent-queue.mjs';

// Minimal valid 1x1 PNG buffer (header + IHDR + IDAT + IEND)
const MIN_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function makeCircleLoop(cx, cy, radius, n = 16) {
  const pts = [];
  for (let i = 0; i < n; i++) {
    const a = (2 * Math.PI * i) / n;
    pts.push([cx + radius * Math.cos(a), cy + radius * Math.sin(a)]);
  }
  return pts;
}

// ---------- ECAD-MCAD tests ----------

test('parseMechanicalEnvelopeJson ingests md80_v3_mech.json style and checks 0.000mm pass vs 0.5mm fail', () => {
  const md80Style = {
    name: 'md80_v3',
    pcb: { width_mm: 56, height_mm: 56, thickness_mm: 1.6 },
    wires: [
      // Outer rectangular outline (should NOT be mistaken for a mounting hole)
      { role: 'outline', points: [[-28, -28], [28, -28], [28, 28], [-28, 28], [-28, -28]] },
      // 4 circular mounting hole loops (M3, Ø3.2 mm -> r=1.6)
      { id: 'H1', points: makeCircleLoop(-24, -24, 1.6) },
      { id: 'H2', points: makeCircleLoop(24, -24, 1.6) },
      { id: 'H3', cx: 24, cy: 24, diameter: 3.2 },
      { id: 'H4', center: [-24, 24], radius: 1.6 },
    ],
    top_max_height: 9.8,
    bottom_max_depth: 2.4,
    top_parts: [{ ref: 'U1', height_mm: 9.8 }],
    bottom_parts: [{ ref: 'Q1', depth_mm: 2.4 }],
  };

  const env = parseMechanicalEnvelopeJson(md80Style);
  assert.equal(env.sourceFormat, 'mechanical-envelope');
  assert.equal(env.boards.length, 1);
  const b = env.boards[0];
  assert.deepEqual(b.sizeMm, [56, 56, 1.6]);
  assert.equal(b.topHeightMm, 9.8);
  assert.equal(b.bottomHeightMm, 2.4);
  assert.equal(b.mountingHoles.length, 4);
  assert.ok(b.mountingHoles.every((h) => Math.abs(h.diameterMm - 3.2) < 0.05));

  // Exact match: 0.000 mm error -> PASS
  const exactBores = {
    housing: [
      { id: 'B1', xMm: -24, yMm: -24, diameterMm: 2.5 },
      { id: 'B2', xMm: 24, yMm: -24, diameterMm: 2.5 },
      { id: 'B3', xMm: 24, yMm: 24, diameterMm: 2.5 },
      { id: 'B4', xMm: -24, yMm: 24, diameterMm: 2.5 },
    ],
  };
  const passRes = verifyEcadMcad(env, exactBores);
  assert.equal(passRes.ok, true);
  assert.equal(passRes.worstErrorMm, 0);
  assert.equal(passRes.summary.holesPassed, 4);
  assert.equal(passRes.summary.holesFailed, 0);
  assert.equal(passRes.holeChecks[0].diameterClearanceMm, 0.7);

  // 0.5 mm misalignment on H3 -> FAIL
  const badBores = {
    housing: [
      { id: 'B1', xMm: -24, yMm: -24, diameterMm: 2.5 },
      { id: 'B2', xMm: 24, yMm: -24, diameterMm: 2.5 },
      { id: 'B3', xMm: 24.5, yMm: 24, diameterMm: 2.5 },
      { id: 'B4', xMm: -24, yMm: 24, diameterMm: 2.5 },
    ],
  };
  const failRes = verifyEcadMcad(env, badBores);
  assert.equal(failRes.ok, false);
  assert.equal(failRes.worstErrorMm, 0.5);
  assert.equal(failRes.summary.holesFailed, 1);
  assert.equal(failRes.holeChecks.find((h) => h.holeId === 'H3').pass, false);
  assert.ok(failRes.findings.some((f) => f.kind === 'hole_alignment' && f.severity === 'fail'));
});

test('parseMechanicalEnvelopeJson ingests generic ecad.json and checks connector keep-outs', () => {
  const ecadJson = {
    boards: [
      {
        id: 'main-ctrl',
        name: 'Main Controller',
        sizeMm: [100, 60, 1.6],
        originMm: [10, 20, 5],
        rpyRad: [0, 0, 0],
        topHeightMm: 12,
        bottomHeightMm: 4,
        mountingHoles: [
          { id: 'H1', xMm: -45, yMm: -25, diameterMm: 3.2 },
          { id: 'H2', xMm: 45, yMm: -25, diameterMm: 3.2 },
          { id: 'H3', xMm: 45, yMm: 25, diameterMm: 3.2 },
          { id: 'H4', xMm: -45, yMm: 25, diameterMm: 3.2 },
        ],
        connectors: [
          {
            id: 'J1',
            name: 'CAN XT30',
            xyzMm: [50, 0, 4],
            unplugAxis: [1, 0, 0],
            unplugClearanceMm: 20,
            sizeMm: [4, 10, 8],
          },
        ],
      },
    ],
  };

  const bores = {
    chassis: [
      { id: 'C1', xMm: -35, yMm: -5, diameterMm: 2.5 },
      { id: 'C2', xMm: 55, yMm: -5, diameterMm: 2.5 },
      { id: 'C3', xMm: 55, yMm: 45, diameterMm: 2.5 },
      { id: 'C4', xMm: -35, yMm: 45, diameterMm: 2.5 },
    ],
  };

  const seenBoxes = [];
  const res = verifyEcadMcad(ecadJson, bores, (box, meta) => {
    seenBoxes.push({ box, meta });
    if (meta.kind === 'connector_keepout') {
      return { hit: true, part: 'SideWall', clearanceMm: -3.5 };
    }
    return null;
  });

  assert.equal(res.ok, false);
  assert.equal(res.worstErrorMm, 0);
  const connBox = seenBoxes.find((b) => b.meta.kind === 'connector_keepout');
  assert.ok(connBox);
  assert.equal(connBox.box.min[0], 58); // origin(10) + start(50) - halfSize(2)
  assert.equal(connBox.box.max[0], 82); // origin(10) + end(70) + halfSize(2)
  assert.ok(res.findings.some((f) => f.kind === 'keepout_interference' && f.severity === 'fail'));
});

test('parseKicadPcbOutlineAndHoles extracts Edge.Cuts bbox and rotated NPTH/MountingHole pads', () => {
  const kicadText = `
  (kicad_pcb (version 20221018) (generator pcbnew)
    (general (thickness 2.0))
    (gr_rect (start 100 50) (end 180 110) (layer "Edge.Cuts") (width 0.1))
    (gr_line (start 100 50) (end 180 50) (layer "F.SilkS") (width 0.15))
    (footprint "MountingHole:MountingHole_3.2mm_M3" (layer "F.Cu")
      (at 105 55)
      (property "Reference" "H1")
      (pad "1" np_thru_hole circle (at 0 0) (size 3.2 3.2) (drill 3.2) (layers "*.Cu" "*.Mask"))
    )
    (footprint "MountingHole:MountingHole_3.2mm_M3" (layer "F.Cu")
      (at 175 105 90)
      (property "Reference" "H2")
      (pad "1" thru_hole circle (at 2 0) (size 6 6) (drill 3.2) (layers "*.Cu" "*.Mask"))
    )
    (footprint "Custom:SensorNPTH" (layer "F.Cu")
      (at 140 80)
      (property "Reference" "U1")
      (pad "" np_thru_hole oval (at -5 0) (size 2.0 3.0) (drill oval 2.0 3.0) (layers "*.Cu" "*.Mask"))
      (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu"))
    )
  )`;

  const parsed = parseKicadPcbOutlineAndHoles(kicadText);
  assert.equal(parsed.thicknessMm, 2.0);
  assert.equal(parsed.thicknessExplicit, true);
  assert.deepEqual(parsed.sizeMm, [80, 60, 2.0]);
  assert.deepEqual(parsed.outline.centerMm, [140, 80]);
  assert.equal(parsed.mountingHoles.length, 3);

  const h1 = parsed.mountingHoles.find((h) => h.reference === 'H1');
  assert.equal(h1.xMm, 105);
  assert.equal(h1.yMm, 55);
  assert.equal(h1.diameterMm, 3.2);

  // H2 is at (175, 105) rotated +90 deg CCW in KiCad Y-down coords: local (2,0) -> (0,-2) -> (175, 103)
  const h2 = parsed.mountingHoles.find((h) => h.reference === 'H2');
  assert.equal(h2.xMm, 175);
  assert.equal(h2.yMm, 103);

  const npth = parsed.mountingHoles.find((h) => h.reference === 'U1');
  assert.equal(npth.xMm, 135);
  assert.equal(npth.yMm, 80);
  assert.equal(npth.diameterMm, 2.0);
  assert.deepEqual(npth.drillSizeMm, [2.0, 3.0]);
});

test('verifyEcadMcad emits a bow warning for corner-only 4-hole PCB with central thermal pad and >85mm span', () => {
  // Case A: 4 corner holes, central thermal pad (span < 85mm still warns!)
  const cornerHeld = {
    boards: [
      {
        id: 'demo-driver',
        name: 'Demo Driver',
        sizeMm: [110, 70, 1.6],
        originMm: [0, 0, 0],
        mountingHoles: [
          { id: 'H1', xMm: -50, yMm: -30, diameterMm: 3.2 },
          { id: 'H2', xMm: 50, yMm: -30, diameterMm: 3.2 },
          { id: 'H3', xMm: 50, yMm: 30, diameterMm: 3.2 },
          { id: 'H4', xMm: -50, yMm: 30, diameterMm: 3.2 },
        ],
        thermalPads: [
          { id: 'TP-MOSFET', name: 'Central MOSFET pad', xyzMm: [0, 0, -0.8], sizeMm: [24, 18, 1.0], targetPart: 'Heatsink', maxGapMm: 0.5 },
        ],
      },
    ],
  };
  const bores = {
    heatsink: [
      { id: 'B1', xMm: -50, yMm: -30, diameterMm: 2.5 },
      { id: 'B2', xMm: 50, yMm: -30, diameterMm: 2.5 },
      { id: 'B3', xMm: 50, yMm: 30, diameterMm: 2.5 },
      { id: 'B4', xMm: -50, yMm: 30, diameterMm: 2.5 },
    ],
  };
  const resA = verifyEcadMcad(cornerHeld, bores);
  assert.equal(resA.ok, true);
  assert.ok(resA.bowWarnings.length >= 1);
  assert.ok(resA.bowWarnings.some((w) => w.reason === 'corner_only_central_thermal_pad' && w.targetId === 'TP-MOSFET'));

  // Case B: oversized unsupported span > 85 mm
  const wide = {
    boards: [
      {
        id: 'wide-pcb',
        sizeMm: [220, 120, 1.6],
        originMm: [0, 0, 0],
        mountingHoles: [
          { id: 'H1', xMm: -100, yMm: -50, diameterMm: 3.2 },
          { id: 'H2', xMm: 100, yMm: -50, diameterMm: 3.2 },
          { id: 'H3', xMm: 100, yMm: 50, diameterMm: 3.2 },
          { id: 'H4', xMm: -100, yMm: 50, diameterMm: 3.2 },
        ],
      },
    ],
  };
  const resB = verifyEcadMcad(wide, {});
  assert.ok(resB.bowWarnings.some((w) => w.reason === 'unsupported_span' && w.spanMm > 85));
});

test('readEcadSpec loads ecad.json / _mech.json and rejects workspace escape', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'cad-ide-ecad-'));
  const outside = await mkdtemp(path.join(tmpdir(), 'cad-ide-outside-'));
  try {
    const modelDir = path.join(root, 'robot', 'mesh');
    const mechDir = path.join(root, 'robot', 'mech');
    await mkdir(modelDir, { recursive: true });
    await mkdir(mechDir, { recursive: true });
    await writeFile(
      path.join(mechDir, 'md80_v3_mech.json'),
      JSON.stringify({ pcb: { width_mm: 50, height_mm: 50, thickness_mm: 1.6 }, wires: [], top_max_height: 5, bottom_max_depth: 1 }),
    );
    const loaded = await readEcadSpec(modelDir, root);
    assert.ok(loaded);
    assert.equal(loaded.fileName, 'md80_v3_mech.json');
    assert.equal(loaded.spec.boards[0].sizeMm[0], 50);

    const secretFile = path.join(outside, 'secret.json');
    await writeFile(secretFile, '{}');
    await assert.rejects(() => readEcadSpec(modelDir, root, { ecadFile: secretFile }), /escapes workspace/);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

// ---------- Gates tests ----------

test('evaluateGates covers G1-G7, warning honesty, exit codes 0/1/2, STALE, CARRIED_FAIL, persistence, and REPORT.md', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'cad-ide-gates-'));
  try {
    const sourceMs = 1_700_000_000_000;
    const captureMs = sourceMs + 10_000;
    const runTimeMs = sourceMs + 20_000;

    // Seed a real PNG capture in .cad-ide/captures/
    const savedCap = await saveCapture(root, {
      name: 'iso-view',
      pngBase64: MIN_PNG_B64,
      camera: { pos: [100, 100, 100] },
    });
    const capDate = new Date(captureMs);
    await utimes(savedCap.path, capDate, capDate);

    // 1. All 7 gates pass (with 1 warning from G5 peak > continuous)
    const fullInputs = {
      rootDir: root,
      gitHead: 'abc1234',
      nowMs: runTimeMs,
      timestamp: new Date(runTimeMs).toISOString(),
      newestSourceMtimeMs: sourceMs,
      g1: { parts: [{ name: 'Arm', watertight: true, validMesh: true, nonManifoldEdges: 0, openEdges: 0, volumeMm3: 1200 }] },
      g2: { overlaps: [], minClearanceMm: 0.8, minClearanceThresholdMm: 0.3 },
      g3: { sweepCollisions: 0, cableClashes: 0, bendRadiusViolations: 0, fillViolations: 0, stretchViolations: 0 },
      g4: { truthSource: 'ISO-2768-m', ecad: { ok: true, findings: [] } },
      g5: { tipMarginMm: 42, joints: [{ name: 'Hip', requiredTorqueNm: 14, continuousLimitNm: 12, peakLimitNm: 25 }] },
      g6: { missingCadParts: [], dimensionDrifts: [], criticalDfmFailures: [] },
      g7: { rootDir: root, newestSourceMtimeMs: sourceMs },
    };

    const passResult = evaluateGates(fullInputs);
    assert.equal(passResult.exitCode, 0);
    assert.equal(passResult.partial, false);
    assert.equal(passResult.counts.pass, 7);
    assert.equal(passResult.counts.warnings, 1);
    assert.equal(passResult.summaryText, 'passes with 1 warning');

    // Persist and reload gate state
    await saveGateState(root, passResult);
    const reloaded = await loadGateState(root);
    assert.equal(reloaded.gitHead, 'abc1234');
    assert.equal(reloaded.exitCode, 0);

    // 2. Partial run when source fingerprint changes -> omitted gates become STALE -> exit code 2
    const staleResult = evaluateGates(
      {
        gitHead: 'def5678',
        nowMs: runTimeMs + 50_000,
        newestSourceMtimeMs: runTimeMs + 40_000,
        g1: fullInputs.g1,
      },
      passResult,
    );
    assert.equal(staleResult.exitCode, 2);
    assert.equal(staleResult.partial, true);
    assert.equal(staleResult.gates.find((g) => g.id === 'G1').status, 'PASS');
    assert.equal(staleResult.gates.find((g) => g.id === 'G2').status, 'STALE');

    // 3. Failure in G4 (self-derived truth rejected!) -> exit code 1
    const failRun = evaluateGates({
      ...fullInputs,
      g4: { selfDerived: true, truthSource: 'self' },
    });
    assert.equal(failRun.exitCode, 1);
    assert.equal(failRun.gates.find((g) => g.id === 'G4').status, 'FAIL');
    assert.match(failRun.gates.find((g) => g.id === 'G4').failures[0], /self-derived/i);

    // 4. Partial run after G4 FAIL must preserve CARRIED_FAIL (never mask with PASS/SKIPPED!)
    const partialAfterFail = evaluateGates(
      {
        gitHead: 'abc1234',
        nowMs: runTimeMs + 5000,
        newestSourceMtimeMs: sourceMs,
        g1: fullInputs.g1,
      },
      failRun,
    );
    assert.equal(partialAfterFail.exitCode, 1);
    assert.equal(partialAfterFail.gates.find((g) => g.id === 'G4').status, 'CARRIED_FAIL');
    assert.equal(computeGatesExitCode(partialAfterFail.gates), 1);

    // 5. G7 fails when source is newer than capture PNG
    const staleG7 = evaluateGates({
      ...fullInputs,
      newestSourceMtimeMs: captureMs + 60_000,
      g7: { rootDir: root, newestSourceMtimeMs: captureMs + 60_000 },
    });
    assert.equal(staleG7.exitCode, 1);
    assert.equal(staleG7.gates.find((g) => g.id === 'G7').status, 'FAIL');

    // 6. Markdown report contains revision metadata, table, failing items, and G7 link
    const md = renderGatesReportMarkdown(partialAfterFail, { title: 'Test Robot Gates' });
    assert.match(md, /# Test Robot Gates/);
    assert.match(md, /`abc1234`/);
    assert.match(md, /CARRIED_FAIL/);
    assert.match(md, /\| G1 \|/);
    assert.match(md, /\| G7 \|/);
    assert.match(md, /iso-view\.png/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------- Agent queue tests ----------

test('agent-queue CRUD lifecycle, sketches, captures, and path traversal rejection', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'cad-ide-queue-'));
  const outside = await mkdtemp(path.join(tmpdir(), 'cad-ide-queue-out-'));
  try {
    // 1. CRUD lifecycle: queued -> in_progress -> resolved -> delete
    const created = await createRequest(root, {
      kind: 'sketch',
      parts: ['BracketL', 'ServoMount'],
      prompt: 'Add 2mm fillet to inner bracket corner',
      attachments: ['.cad-ide/sketches/sk1.json'],
    });
    assert.equal(created.status, 'queued');
    assert.equal(created.kind, 'sketch');
    assert.deepEqual(created.parts, ['BracketL', 'ServoMount']);

    let all = await listRequests(root);
    assert.equal(all.length, 1);

    const started = await updateRequestStatus(root, created.id, 'in_progress', { agent: 'worker-1' });
    assert.equal(started.status, 'in_progress');
    assert.equal(started.agent, 'worker-1');

    const resolved = await updateRequestStatus(root, created.id, 'resolved', { resolution: 'Added R2 fillet' });
    assert.equal(resolved.status, 'resolved');
    assert.equal(resolved.resolution, 'Added R2 fillet');

    assert.equal((await listRequests(root, { status: 'resolved' })).length, 1);
    assert.equal((await listRequests(root, { status: 'queued' })).length, 0);

    const del = await deleteRequest(root, created.id);
    assert.equal(del.deleted, true);
    assert.equal((await listRequests(root)).length, 0);

    // 2. Sketches listing + reading with paired SVG/PNG
    const sketchesDir = path.join(root, '.cad-ide', 'sketches');
    await mkdir(sketchesDir, { recursive: true });
    await writeFile(path.join(sketchesDir, 'sk1.json'), JSON.stringify({ title: 'Side Bracket', strokes: [] }));
    await writeFile(path.join(sketchesDir, 'sk1.svg'), '<svg></svg>');
    await writeFile(path.join(sketchesDir, 'sk1.png'), Buffer.from(MIN_PNG_B64, 'base64'));

    const sketches = await listSketches(root);
    assert.equal(sketches.length, 1);
    assert.equal(sketches[0].id, 'sk1');
    assert.equal(sketches[0].title, 'Side Bracket');
    assert.ok(sketches[0].svgPath?.endsWith('sk1.svg'));
    assert.ok(sketches[0].pngPath?.endsWith('sk1.png'));

    const sketch = await readSketch(root, 'sk1');
    assert.equal(sketch.data.title, 'Side Bracket');

    // 3. Capture saving + listing
    const cap = await saveCapture(root, {
      name: 'front-cutaway',
      pngBase64: `data:image/png;base64,${MIN_PNG_B64}`,
      camera: { fov: 45 },
      pose: { hip: 0.2 },
      section: { axis: 'z', value: 10 },
      model: 'robot',
    });
    assert.equal(cap.fileName, 'front-cutaway.png');
    const caps = await listCaptures(root);
    assert.equal(caps.length, 1);
    assert.deepEqual(caps[0].section, { axis: 'z', value: 10 });

    // Invalid PNG rejected
    await assert.rejects(() => saveCapture(root, { name: 'bad', pngBase64: 'bm90LWEtcG5n' }), /Invalid PNG/);

    // 4. Path traversal rejection everywhere
    await assert.rejects(() => readSketch(root, '../requests'), /unsafe|traversal/i);
    await assert.rejects(() => readSketch(root, 'sub/sk1'), /unsafe|traversal/i);
    await assert.rejects(() => saveCapture(root, { name: '../evil', pngBase64: MIN_PNG_B64 }), /unsafe|traversal/i);
    await assert.rejects(() => createRequest(root, { prompt: 'bad', attachments: ['../../secret.txt'] }), /escapes workspace/i);
    await assert.rejects(() => createRequest(root, { prompt: 'bad', attachments: [path.join(outside, 'secret.txt')] }), /Absolute/i);

    // Symlink escape rejected
    const outsideJson = path.join(outside, 'leak.json');
    await writeFile(outsideJson, JSON.stringify({ secret: true }));
    try {
      await symlink(outsideJson, path.join(sketchesDir, 'leak.json'));
      await assert.rejects(() => readSketch(root, 'leak'), /regular file|escapes/i);
      const listed = await listSketches(root);
      assert.ok(!listed.some((s) => s.id === 'leak'));
    } catch (err) {
      // Skip symlink sub-assertion only if Windows lacks symlink privilege
      if (err.code !== 'EPERM' && err.code !== 'EACCES') throw err;
    }
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

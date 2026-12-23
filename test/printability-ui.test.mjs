import assert from 'node:assert/strict';
import test from 'node:test';
import { buildTriangleBvh, runRoboticsDfm } from '../lib/geometry-verify.mjs';
import { BoxGeometry, BufferAttribute, BufferGeometry } from 'three';
import {
  DEFAULT_PRINTER_BED_ID,
  PRINTER_BEDS,
  WALL_PRESETS_MM,
  bedFaceToUpVector,
  buildTriangleGrid,
  checkBedFit,
  classifyOverhangs,
  computeOrientedDims,
  computeWallHeatmapColors,
  findBestBedFace,
  getDfmEntryForPart,
  probeWallThickness,
  raycastTriangleGrid,
} from '../public/printability.js';

test('buildTriangleGrid builds CSR grid, caches via WeakMap, invalidates on version bump, and handles degenerate/empty geometry', () => {
  const box = new BoxGeometry(10, 20, 4, 4, 4, 2);
  const g1 = buildTriangleGrid(box);
  const g2 = buildTriangleGrid(box);
  assert.equal(g1, g2, 'expected WeakMap cache hit for same BufferGeometry');
  assert.equal(g1.triCount, 128);
  assert.ok(g1.nx >= 1 && g1.ny >= 1 && g1.nz >= 1);
  assert.equal(g1.cellOffsets.length, g1.nx * g1.ny * g1.nz + 1);
  assert.ok(g1.triIndices.length >= g1.triCount);

  // Version bump invalidates cache
  box.getAttribute('position').version += 1;
  const g3 = buildTriangleGrid(box);
  assert.notEqual(g3, g1, 'expected cache rebuild after position attribute version change');

  // Grid raycast matches exact box thickness along Z, X, Y
  const hitZ = probeWallThickness(
    box.getAttribute('position').array,
    box.index.array,
    [0, 0, 2],
    [0, 0, 1],
    { grid: g3 },
  );
  assert.equal(hitZ.hit, true);
  assert.ok(Math.abs(hitZ.thicknessMm - 4.0) < 1e-4, `expected 4.0 mm, got ${hitZ.thicknessMm}`);

  const hitX = probeWallThickness(
    box.getAttribute('position').array,
    box.index.array,
    [5, -2.5, 0.5],
    [1, 0, 0],
    { grid: g3 },
  );
  assert.equal(hitX.hit, true);
  assert.ok(Math.abs(hitX.thicknessMm - 10.0) < 1e-4, `expected 10.0 mm, got ${hitX.thicknessMm}`);

  // Miss ray outside grid bbox
  const miss = raycastTriangleGrid(g3, 100, 100, 100, 1, 0, 0);
  assert.equal(miss, Infinity);

  // Empty geometry
  const empty = new BufferGeometry();
  const eg = buildTriangleGrid(empty);
  assert.equal(eg.triCount, 0);
  assert.equal(raycastTriangleGrid(eg, 0, 0, 0, 0, 0, 1), Infinity);

  // Flat 2D triangle (zero Z extent)
  const flat = new BufferGeometry();
  flat.setAttribute('position', new BufferAttribute(new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0]), 3));
  const fg = buildTriangleGrid(flat);
  assert.equal(fg.triCount, 1);
  assert.equal(fg.nz, 1);
  assert.ok(fg.cellSizeZ > 0);
  const fHit = raycastTriangleGrid(fg, 1, 1, 5, 0, 0, -1);
  assert.ok(Math.abs(fHit - 5.0) < 1e-4);

  box.dispose();
  empty.dispose();
  flat.dispose();
});

test('computeWallHeatmapColors flags procedural thin plate red and responds to minWallMm and maxSamples', () => {
  // Large thin plate: 40 x 40 x 0.8 mm -> 4 main face triangles measure 0.8 mm, 8 thin edge tris measure 40 mm
  const thinPlate = new BoxGeometry(40, 40, 0.8).toNonIndexed();
  const res12 = computeWallHeatmapColors(thinPlate, { minWallMm: 1.2 });

  assert.equal(res12.triCount, 12);
  assert.equal(res12.sampledCount, 12);
  assert.equal(res12.colors.length, thinPlate.getAttribute('position').count * 3);
  assert.equal(res12.thinTriCount, 4, 'expected 4 broad plate triangles below 1.2 mm');
  assert.ok(Math.abs(res12.minThicknessMm - 0.8) < 1e-3);

  // Verify the thin faces have strongly red colors (r > g && r > b)
  let foundRedThin = false;
  for (let t = 0; t < res12.triCount; t++) {
    if (res12.thicknesses[t] < 1.0) {
      const r = res12.triColors[t * 3];
      const g = res12.triColors[t * 3 + 1];
      const b = res12.triColors[t * 3 + 2];
      assert.ok(r > 0.85 && r > g && r > b, `expected red color for thin face, got [${r},${g},${b}]`);
      foundRedThin = true;
    }
  }
  assert.equal(foundRedThin, true);

  // Lowering minWallMm to 0.6 mm clears thin flags (0.8 mm falls in warn band 0.6..0.9 mm)
  const res06 = computeWallHeatmapColors(thinPlate, { minWallMm: 0.6 });
  assert.equal(res06.thinTriCount, 0);
  assert.equal(res06.warnTriCount, 4);

  // Presets include expected nozzle/CNC values
  assert.deepEqual(Array.from(WALL_PRESETS_MM), [0.8, 1.2, 1.6, 2.0]);

  // Thick plate (4.0 mm vs 1.2 mm min wall) -> green/teal dominant on all faces
  const thickPlate = new BoxGeometry(40, 40, 4.0);
  const resThick = computeWallHeatmapColors(thickPlate, { minWallMm: 1.2 });
  assert.equal(resThick.thinTriCount, 0);
  assert.ok(resThick.okTriCount > 0);
  for (let t = 0; t < resThick.triCount; t++) {
    const r = resThick.triColors[t * 3];
    const g = resThick.triColors[t * 3 + 1];
    assert.ok(g > r, `expected green/teal color for thick face, got r=${r}, g=${g}`);
  }

  // Subdivided indexed mesh with maxSamples < triCount
  const dense = new BoxGeometry(20, 20, 1.0, 8, 8, 2);
  const resSampled = computeWallHeatmapColors(dense, { minWallMm: 1.2, maxSamples: 40 });
  assert.ok(resSampled.triCount > 40);
  assert.ok(resSampled.sampledCount <= 40);
  assert.ok(resSampled.colors.length === dense.getAttribute('position').count * 3);

  thinPlate.dispose();
  thickPlate.dispose();
  dense.dispose();
});

test('checkBedFit and computeOrientedDims detect bed overflow, rotated XY fit, SV06 bounds, and minGap severity', () => {
  assert.equal(DEFAULT_PRINTER_BED_ID, '220x220x250');
  assert.deepEqual(Object.keys(PRINTER_BEDS), ['220x220x250', '256x256x256', '300x300x300', '350x350x350']);

  // Fits on 220x220x250
  const ok = checkBedFit({ width: 180, depth: 160, height: 100 }, '220x220x250');
  assert.equal(ok.fits, true);
  assert.equal(ok.overflowX, 0);
  assert.equal(ok.overflowY, 0);
  assert.equal(ok.overflowZ, 0);

  // Overflows 220x220x250 in X, fits on 256x256x256
  const ov = checkBedFit({ width: 245, depth: 142, height: 19.2 }, '220x220x250');
  assert.equal(ov.fits, false);
  assert.ok(Math.abs(ov.overflowX - 25) < 1e-6);
  assert.equal(checkBedFit({ width: 245, depth: 142, height: 19.2 }, '256x256x256').fits, true);

  // Overflows X on 256x256x256? Test rotated XY fit on rectangular bed
  const rot = checkBedFit({ width: 240, depth: 200, height: 50 }, { width: 210, depth: 250, height: 250 });
  assert.equal(rot.fits, false);
  assert.equal(rot.fitsRotatedXY, true);

  // SV06.csv layout bounds & minGap warnings
  const gapOk = checkBedFit({ count: 2, minX: 10, minY: 10, maxX: 180, maxY: 190, height: 20, minGap: 3.5 }, '220x220x250');
  assert.equal(gapOk.fits, true);
  assert.equal(gapOk.gapSeverity, 'ok');

  const gapWarn = checkBedFit({ count: 3, minX: 10, minY: 10, maxX: 180, maxY: 190, height: 20, minGap: 1.4 }, '220x220x250');
  assert.equal(gapWarn.gapSeverity, 'warn');
  assert.ok(gapWarn.issues.some((s) => s.includes('Tight part spacing')));

  const gapFail = checkBedFit({ count: 3, minX: 10, minY: 10, maxX: 180, maxY: 190, height: 20, minGap: 0.3 }, '220x220x250');
  assert.equal(gapFail.gapSeverity, 'fail');
  assert.ok(gapFail.issues.some((s) => s.includes('Critical part spacing')));

  const oob = checkBedFit({ count: 1, minX: -5, minY: 10, maxX: 100, maxY: 100, height: 10, minGap: null }, '220x220x250');
  assert.equal(oob.fits, false);
  assert.equal(oob.outOfBounds, true);
  assert.equal(oob.gapSeverity, null);

  // computeOrientedDims rotates extents with BedFace
  const tallBox = new BoxGeometry(20, 40, 260).toNonIndexed();
  const pos = tallBox.getAttribute('position').array;
  const dimsZ = computeOrientedDims(pos, bedFaceToUpVector('-Z'));
  assert.ok(Math.abs(dimsZ.height - 260) < 1e-3);
  assert.equal(checkBedFit(dimsZ, '220x220x250').fits, false);

  const dimsX = computeOrientedDims(pos, bedFaceToUpVector('+X'));
  assert.ok(Math.abs(dimsX.height - 20) < 1e-3);
  assert.equal(checkBedFit(dimsX, '220x220x250').fits, false); // 260 along Y
  assert.equal(checkBedFit(dimsX, '300x300x300').fits, true);
  tallBox.dispose();
});

test('classifyOverhangs orientation switching, findBestBedFace, and custom localBedUpVectors work correctly', () => {
  // L-shaped overhang step:
  // - Base plate bottom at z=0 (normal 0,0,-1)
  // - Elevated ceiling at z=10 (normal 0,0,-1)
  // - Top at z=20 (normal 0,0,+1)
  const tris = new Float32Array([
    0, 0, 0,   0, 10, 0,   10, 0, 0,   // bottom (z=0, normal -Z)
    0, 0, 10,  0, 10, 10,  10, 0, 10,  // elevated ceiling (z=10, normal -Z)
    0, 0, 20,  10, 0, 20,  0, 10, 20,  // top (z=20, normal +Z)
  ]);

  // -Z on bed (up = +Z): bottom is bed (excluded), elevated ceiling is severe red overhang (1), top safe
  const rNegZ = classifyOverhangs(tris, null, bedFaceToUpVector('-Z'));
  assert.deepEqual(Array.from(rNegZ.classes), [0, 2, 0]);
  assert.equal(rNegZ.severeCount, 1);

  // +Z on bed (up = -Z): top is bed (excluded), bottom & ceiling point upward (+up) -> ZERO overhangs!
  const rPosZ = classifyOverhangs(tris, null, bedFaceToUpVector('+Z'));
  assert.deepEqual(Array.from(rPosZ.classes), [0, 0, 0]);
  assert.equal(rPosZ.severeCount, 0);

  // +X on bed (up = -X): all Z-normal faces are strictly vertical (safe)
  const rPosX = classifyOverhangs(tris, null, bedFaceToUpVector('+X'));
  assert.equal(rPosX.severeCount, 0);
  assert.equal(rPosX.warnCount, 0);

  // findBestBedFace picks an orientation with 0 overhang area
  const best = findBestBedFace(tris, null);
  assert.equal(best.score, 0);
  assert.notEqual(best.bedFace, '-Z');

  // Custom localBedUpVectors override
  const custom = bedFaceToUpVector('local', 'customBracket', {
    localBedUpVectors: { customBracket: [1, 1, 0] },
  });
  assert.ok(Math.abs(custom[0] - Math.SQRT1_2) < 1e-6);
  assert.ok(Math.abs(custom[1] - Math.SQRT1_2) < 1e-6);
  assert.equal(custom[2], 0);

  // Fallback R8 shoe/twinshoe preserved
  const shoeUp = bedFaceToUpVector('local', 'shoe');
  assert.ok(shoeUp[1] < -0.97 && shoeUp[2] < -0.2);
});

test('the DFM card shows what the server report says, not a PASS', () => {
  const cylinders = [{ center: [0, 0, 5], axis: [0, 0, 1], diameterMm: 22, depthMm: 7, isInternal: true }];
  // 300 mm long: too big for the 220 mm bed
  const v = [0, 300].flatMap((x) => [0, 10].flatMap((y) => [0, 10].map((z) => [x, y, z])));
  const f = [[0, 1, 3], [0, 3, 2], [4, 6, 7], [4, 7, 5], [0, 4, 5], [0, 5, 1], [2, 3, 7], [2, 7, 6], [0, 2, 6], [0, 6, 4], [1, 5, 7], [1, 7, 3]];
  const tris = new Float32Array(f.flatMap((t) => t.flatMap((i) => v[i])));
  const report = runRoboticsDfm({ name: 'Beam', process: 'fdm', cylinders }, buildTriangleBvh(tris), tris, { cylinders, printerBedMm: [220, 220, 250] });
  assert.equal(report.passed, false);
  const entry = getDfmEntryForPart({ parts: [report] }, 'Beam');
  assert.equal(entry.status, 'fail');
  assert.ok(entry.generalChecks.some((c) => c.severity === 'fail' && c.label === report.findings[0].message));
  assert.ok(entry.bores.some((b) => /608/.test(b.label)));
  assert.match(entry.summary, /^\d+ failure\(s\), \d+ warning\(s\)$/);
});

test('getDfmEntryForPart normalizes multi-process CNC, Sheet Metal, and ISO bore callouts', () => {
  const sampleReport = {
    byPart: {
      BearingCap: {
        process: 'cnc',
        cnc: {
          concaveCornerRadii: [{ label: 'Pocket fillet R0.8', value: 'tool < Ø1.6', severity: 'warn' }],
          pocketDepthRatio: 6.5,
          undercuts: 1,
        },
        sheetChecks: [{ label: 'Bend radius', value: '1.5t', severity: 'pass' }],
        bores: [
          { label: 'Ø120 mm', bearing: '6001', severity: 'pass' },
          { label: 'Dowel pin', diameterMm: 8, fit: 'H7', severity: 'pass' },
          { label: 'M3 clearance', count: 4, severity: 'pass' },
        ],
      },
      Panel: {
        process: 'sheet_metal',
        sheet: [{ label: 'Min flange', value: '4.2 mm', severity: 'warn' }],
      },
    },
  };

  const cap = getDfmEntryForPart(sampleReport, 'BearingCap');
  assert.equal(cap.process, 'CNC');
  assert.equal(cap.status, 'fail', 'expected fail rollup from pocketDepthRatio 6.5 > 6');
  assert.equal(cap.cncWarnings.length, 3);
  assert.equal(cap.bores.length, 3);
  assert.ok(cap.bores[1].value.includes('Ø8.00 mm'));
  assert.ok(cap.bores[1].value.includes('H7'));
  assert.ok(cap.bores[2].value.includes('×4'));

  const panel = getDfmEntryForPart(sampleReport, 'Panel');
  assert.equal(panel.process, 'Sheet');
  assert.equal(panel.status, 'warn');
  assert.equal(panel.sheetChecks.length, 1);

  assert.equal(getDfmEntryForPart(sampleReport, 'MissingPart'), null);
  assert.equal(getDfmEntryForPart(null, 'BearingCap'), null);
});

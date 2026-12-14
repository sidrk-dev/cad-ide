import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { BoxGeometry } from 'three';
import {
  combinePrintability,
  emptyPrintability,
  parsePrintCsv,
  parseSlicesTxt,
  parseSv06Csv,
  readPrintabilityData,
} from '../lib/printability.mjs';
import {
  MATERIAL_DENSITY_G_CM3,
  MIN_WALL_MM,
  bedFaceToUpVector,
  classifyOverhangs,
  estimatePartMassGrams,
  getMaterialDensity,
  probeWallThickness,
} from '../public/printability.js';

const SAMPLE_PRINT_CSV = [
  'Plate,Part,Width,Depth,Height,Volume_mm3,BedFace,Bed_mm,Material,Supports',
  'PETCF_Base_F01,BearingCap,124.0,124.0,4.0,23038.99,+Z,225,PETCF,0',
  'PETCF_Base_F01,Driving,54.6,54.6,7.0,13678.68,-Z,225,PETCF,0',
  'PETCF_Base_S01,s17,164.0,152.4,47.5,606379.53,+Z,225,PETCF,1',
  'PLAplus_Base_S01,Plinth,166.0,166.0,15.6,310874.82,-Z,225,PLAplus,1',
  'PETCF_Rail_S01_420,MotorLeft,245.0,142.0,19.2,353438.66,-X,420,PETCF,1',
  'PETCF_Winches_F01,shoe,25.3,14.0,13.8,3649.9,local,225,PETCF,0',
].join('\n');

const SAMPLE_SV06_CSV = [
  'Plate,Count,MinX,MinY,MaxX,MaxY,Height,MinGap',
  'PETCF_Base_F01,2,20.0,20.0,195.0,180.0,7.0,14.5',
  'PETCF_Base_S01,1,30.0,30.0,194.0,182.4,47.5,-',
].join('\n');

const SAMPLE_SLICES_TXT = [
  'PETCF_Base_F01 35 120000 0',
  'PETCF_Base_S01 238 1000000 45000',
  'PETCF_Rail_S01_420 96 500000 12500',
].join('\n');

const SAMPLE_NEPTUNE_SLICES_TXT = [
  'PETCF_Base_F01 35 90000 0',
  'PLAplus_Base_S01 78 400000 20000',
].join('\n');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function makeBinaryStlCube(size = 10) {
  const s = size / 2;
  const tris = [
    [[0, 0, -1], [-s, -s, -s], [-s, s, -s], [s, s, -s]],
    [[0, 0, -1], [-s, -s, -s], [s, s, -s], [s, -s, -s]],
    [[0, 0, 1], [-s, -s, s], [s, -s, s], [s, s, s]],
    [[0, 0, 1], [-s, -s, s], [s, s, s], [-s, s, s]],
  ];
  const buf = Buffer.alloc(84 + tris.length * 50);
  buf.writeUInt32LE(tris.length, 80);
  tris.forEach(([n, a, b, c], i) => {
    let o = 84 + i * 50;
    for (const v of [n, a, b, c]) {
      buf.writeFloatLE(v[0], o); o += 4;
      buf.writeFloatLE(v[1], o); o += 4;
      buf.writeFloatLE(v[2], o); o += 4;
    }
  });
  return buf;
}

// Build a synthetic triangle in the XY plane tilted so its outward normal is
// `normal = [0, sin(slope), -cos(slope)]` (pointing downward when slope < 90°),
// raised to `zBase` above z = 0.
function makeDownwardTriangleAtSlope(slopeFromPlateDeg, zBase = 10) {
  const rad = (slopeFromPlateDeg * Math.PI) / 180;
  // Normal pointing downward at angle `slopeFromPlateDeg` from -Z:
  // n = [0, sin(rad), -cos(rad)]  =>  n · +Z = -cos(rad)  =>  acos(-dot) = slopeFromPlateDeg
  // Tangent vector along +Y/+Z perpendicular to n: t = [0, cos(rad), sin(rad)]
  // Cross product (B - A) × (C - A) with B-A = [1, 0, 0], C-A = [0, -cos(rad), -sin(rad)]:
  // [1,0,0] × [0,-cos,-sin] = [0, sin, -cos] = n!
  const ax = 0, ay = 0, az = zBase;
  const bx = 10, by = 0, bz = zBase;
  const cx = 0, cy = -10 * Math.cos(rad), cz = zBase - 10 * Math.sin(rad);
  return [ax, ay, az, bx, by, bz, cx, cy, cz];
}

test('parsePrintCsv, parseSv06Csv, parseSlicesTxt, and combinePrintability merge per-part and per-plate data', () => {
  const rows = parsePrintCsv('\uFEFF' + SAMPLE_PRINT_CSV);
  assert.equal(rows.length, 6);
  assert.equal(rows[0].part, 'BearingCap');
  assert.equal(rows[0].bedFace, '+Z');
  assert.equal(rows[0].supports, false);
  assert.equal(rows[2].supports, true);
  assert.equal(rows[5].bedFace, 'local');

  const sv06 = parseSv06Csv(SAMPLE_SV06_CSV);
  assert.equal(sv06.get('PETCF_Base_F01').minGap, 14.5);
  assert.equal(sv06.get('PETCF_Base_S01').minGap, null);

  const slices = parseSlicesTxt(SAMPLE_SLICES_TXT);
  assert.equal(slices.get('PETCF_Base_F01').supportPct, 0);
  assert.equal(slices.get('PETCF_Base_S01').supportPct, 4.5);
  assert.equal(slices.get('PETCF_Base_S01').layers, 238);

  const combined = combinePrintability({
    printCsv: SAMPLE_PRINT_CSV,
    sv06Csv: SAMPLE_SV06_CSV,
    slicesTxt: SAMPLE_SLICES_TXT,
    neptuneSlicesTxt: SAMPLE_NEPTUNE_SLICES_TXT,
  });

  assert.equal(combined.available, true);
  assert.deepEqual(combined.sliceProfilesAvailable, ['full', 'neptune']);

  // Part on plate present in slices.txt (full profile preferred)
  const cap = combined.byPart.BearingCap;
  assert.equal(cap.plate, 'PETCF_Base_F01');
  assert.equal(cap.material, 'PETCF');
  assert.equal(cap.bedFace, '+Z');
  assert.equal(cap.bedMm, 225);
  assert.equal(cap.supports, false);
  assert.deepEqual(cap.dims, { width: 124, depth: 124, height: 4 });
  assert.equal(cap.volume, 23038.99);
  assert.equal(cap.plateSupportPct, 0);
  assert.equal(cap.plateLayers, 35);
  assert.equal(cap.sliceProfile, 'full');

  const s17 = combined.byPart.s17;
  assert.equal(s17.plateSupportPct, 4.5);
  assert.equal(s17.plateLayers, 238);
  assert.equal(s17.sliceProfile, 'full');

  // Part on plate present only in neptune_slices.txt falls back to neptune
  const plinth = combined.byPart.Plinth;
  assert.equal(plinth.plateSupportPct, 5);
  assert.equal(plinth.plateLayers, 78);
  assert.equal(plinth.sliceProfile, 'neptune');

  // Part on unsliced plate returns null slice metrics
  const shoe = combined.byPart.shoe;
  assert.equal(shoe.bedFace, 'local');
  assert.equal(shoe.plateSupportPct, null);
  assert.equal(shoe.plateLayers, null);
  assert.equal(shoe.sliceProfile, null);

  // Per-plate summaries
  const f01 = combined.plates.PETCF_Base_F01;
  assert.equal(f01.partCount, 2);
  assert.deepEqual(f01.parts, ['BearingCap', 'Driving']);
  assert.equal(f01.maxHeightMm, 7);
  assert.equal(f01.layout.minGap, 14.5);
  assert.equal(f01.slices.full.layers, 35);
  assert.equal(f01.slices.neptune.layers, 35);

  // Invalid / missing print.csv returns empty
  assert.deepEqual(combinePrintability({ printCsv: 'A,B\n1,2' }), emptyPrintability());
  assert.deepEqual(combinePrintability({ printCsv: '' }), emptyPrintability());
});

test('readPrintabilityData enforces workspace containment and returns empty for non-R8 / symlinks / single files', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cad-ide-print-'));
  const outside = await mkdtemp(join(tmpdir(), 'cad-ide-print-out-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(() => rm(outside, { recursive: true, force: true }));

  const r8Dir = join(root, 'R8');
  const meshDir = join(r8Dir, 'mesh');
  const testsDir = join(r8Dir, 'tests');
  const platesDir = join(r8Dir, 'plates');
  const otherDir = join(root, 'OtherModel', 'mesh');
  await mkdir(meshDir, { recursive: true });
  await mkdir(testsDir, { recursive: true });
  await mkdir(platesDir, { recursive: true });
  await mkdir(otherDir, { recursive: true });

  await writeFile(join(testsDir, 'print.csv'), SAMPLE_PRINT_CSV, 'utf8');
  await writeFile(join(testsDir, 'SV06.csv'), SAMPLE_SV06_CSV, 'utf8');
  await writeFile(join(testsDir, 'slices.txt'), SAMPLE_SLICES_TXT, 'utf8');

  // Valid R8 assembly folder
  const ok = await readPrintabilityData({ kind: 'dir', path: meshDir }, root);
  assert.equal(ok.available, true);
  assert.equal(ok.byPart.s17.plate, 'PETCF_Base_S01');
  assert.equal(ok.byPart.s17.plateSupportPct, 4.5);

  // Plates folder is NOT an assembly folder -> must not borrow R8/tests/print.csv
  assert.equal((await readPrintabilityData({ kind: 'dir', path: platesDir }, root)).available, false);

  // Non-R8 folder -> empty
  assert.equal((await readPrintabilityData({ kind: 'dir', path: otherDir }, root)).available, false);

  // Single file entry -> empty
  assert.equal((await readPrintabilityData({ kind: 'file', path: join(meshDir, 's17.stl') }, root)).available, false);

  // Symlinked print.csv pointing outside workspace -> rejected by lstat().isFile()
  const symDir = join(root, 'SymModel', 'mesh');
  const symTests = join(root, 'SymModel', 'tests');
  await mkdir(symDir, { recursive: true });
  await mkdir(symTests, { recursive: true });
  const extCsv = join(outside, 'print.csv');
  await writeFile(extCsv, SAMPLE_PRINT_CSV, 'utf8');
  await symlink(extCsv, join(symTests, 'print.csv'));
  assert.equal((await readPrintabilityData({ kind: 'dir', path: symDir }, root)).available, false);

  // Directory outside workspace -> rejected
  const outMesh = join(outside, 'mesh');
  const outTests = join(outside, 'tests');
  await mkdir(outMesh, { recursive: true });
  await mkdir(outTests, { recursive: true });
  await writeFile(join(outTests, 'print.csv'), SAMPLE_PRINT_CSV, 'utf8');
  assert.equal((await readPrintabilityData({ kind: 'dir', path: outMesh }, root)).available, false);
});

test('real R8/tests/print.csv parses cleanly when present', async () => {
  const viewerDir = dirname(dirname(fileURLToPath(import.meta.url)));
  const repoRoot = dirname(viewerDir);
  const r8Mesh = join(repoRoot, 'R8', 'mesh');
  const r8PrintCsv = join(repoRoot, 'R8', 'tests', 'print.csv');
  if (!existsSync(r8PrintCsv)) return;

  const data = await readPrintabilityData({ kind: 'dir', path: r8Mesh }, repoRoot);
  assert.equal(data.available, true);
  assert.ok(Object.keys(data.byPart).length >= 100, 'expected printed parts in R8/tests/print.csv');
  assert.ok(data.plateOrder.length >= 10, 'expected plates in R8/tests/print.csv');
  assert.ok(data.byPart.s17, 'expected s17 in R8 printability');
  assert.ok(data.byPart.shoe, 'expected shoe (local BedFace) in R8 printability');
  assert.equal(data.byPart.shoe.bedFace, 'local');
});

test('material density table, mass estimate, and bedFaceToUpVector mapping', () => {
  assert.equal(MATERIAL_DENSITY_G_CM3.PLA, 1.24);
  assert.equal(MATERIAL_DENSITY_G_CM3.PETG, 1.27);
  assert.equal(MATERIAL_DENSITY_G_CM3.PETCF, 1.30);

  assert.equal(getMaterialDensity('PLAplus'), 1.24);
  assert.equal(getMaterialDensity('PETG'), 1.27);
  assert.equal(getMaterialDensity('PET-CF'), 1.30);
  assert.ok(Math.abs(estimatePartMassGrams(10_000, 'PETCF') - 13.0) < 1e-9);
  assert.ok(Math.abs(estimatePartMassGrams(10_000, 'PLAplus') - 12.4) < 1e-9);

  assert.deepEqual(bedFaceToUpVector('+Z'), [0, 0, -1]);
  assert.deepEqual(bedFaceToUpVector('-Z'), [0, 0, 1]);
  assert.deepEqual(bedFaceToUpVector('+X'), [-1, 0, 0]);
  assert.deepEqual(bedFaceToUpVector('-X'), [1, 0, 0]);
  assert.deepEqual(bedFaceToUpVector('+Y'), [0, -1, 0]);
  assert.deepEqual(bedFaceToUpVector('-Y'), [0, 1, 0]);

  const shoeUp = bedFaceToUpVector('local', 'shoe');
  assert.ok(Math.abs(Math.hypot(...shoeUp) - 1) < 1e-9);
  assert.ok(shoeUp[1] < -0.97 && shoeUp[2] < -0.2);

  const twinUp = bedFaceToUpVector('local', 'twinshoe');
  assert.ok(twinUp[1] > 0.97 && twinUp[2] < -0.2);
});

test('classifyOverhangs classifies synthetic triangles using PrusaSlicer build-plate convention and excludes bed plane', () => {
  // Build 7 synthetic triangles with print-up = +Z:
  // 0: Bed-plane downward face at z=0 (excluded -> 0)
  // 1: Upward horizontal top face at z=20 (safe -> 0)
  // 2: Vertical side wall at z=0..20 (safe -> 0)
  // 3: 45° chamfer from build plate at z=10 (45° >= 42° -> safe 0, matching slice.sh --support-material-threshold 42)
  // 4: 35° slope from build plate at z=10 (30° <= 35° < 42° -> amber 1)
  // 5: 20° slope from build plate at z=10 (20° < 30°, i.e. 70° from vertical -> red 2)
  // 6: 0° horizontal ceiling/bridge at z=15 (0° < 30° -> red 2)
  const tris = [
    // 0: Bed face at z=0, normal = (0,0,-1)
    [0, 0, 0,  0, 10, 0,  10, 0, 0],
    // 1: Top face at z=20, normal = (0,0,+1)
    [0, 0, 20,  10, 0, 20,  0, 10, 20],
    // 2: Vertical wall, normal = (+1,0,0)
    [10, 0, 0,  10, 10, 0,  10, 0, 20],
    // 3: 45° slope from build plate (safe)
    makeDownwardTriangleAtSlope(45, 10),
    // 4: 35° slope from build plate (amber)
    makeDownwardTriangleAtSlope(35, 10),
    // 5: 20° slope from build plate (red)
    makeDownwardTriangleAtSlope(20, 10),
    // 6: Horizontal ceiling at z=15, normal = (0,0,-1) (red)
    [0, 0, 15,  0, 10, 15,  10, 0, 15],
  ];
  const positions = new Float32Array(tris.flat());

  // Without explicit normals (geometric normal computation)
  const res = classifyOverhangs(positions, null, [0, 0, 1]);
  assert.equal(res.triCount, 7);
  assert.deepEqual(Array.from(res.classes), [0, 0, 0, 0, 1, 2, 2]);
  assert.equal(res.bedCount, 1);
  assert.equal(res.warnCount, 1);
  assert.equal(res.severeCount, 2);
  assert.equal(res.safeCount, 3);
  assert.ok(res.warnAreaMm2 > 0 && res.severeAreaMm2 > 0);

  // With explicit per-face normals overriding triangle winding
  const explicitNormals = new Float32Array([
    0, 0, -1, // bed
    0, 0, 1,  // top
    1, 0, 0,  // vertical
    0, Math.sin(45 * Math.PI / 180), -Math.cos(45 * Math.PI / 180),
    0, Math.sin(35 * Math.PI / 180), -Math.cos(35 * Math.PI / 180),
    0, Math.sin(20 * Math.PI / 180), -Math.cos(20 * Math.PI / 180),
    0, 0, -1, // ceiling
  ]);
  const resWithNorms = classifyOverhangs(positions, explicitNormals, [0, 0, 1]);
  assert.deepEqual(Array.from(resWithNorms.classes), [0, 0, 0, 0, 1, 2, 2]);

  // Print orientation with BedFace = '+X' => upVector = [-1, 0, 0]:
  // Bed face sits at x = +10 (min(v · [-1,0,0]) = -10).
  // An interior face at x = 0 with normal (+1, 0, 0) points along -up => 0° ceiling => red (2)!
  const xTris = new Float32Array([
    // Bed face at x = 10, outward normal (+1, 0, 0)
    10, 0, 0,  10, 10, 0,  10, 0, 10,
    // Elevated ceiling at x = 2, outward normal (+1, 0, 0)
    2, 0, 0,  2, 10, 0,  2, 0, 10,
    // Top face at x = 0, outward normal (-1, 0, 0)
    0, 0, 0,  0, 0, 10,  0, 10, 0,
  ]);
  const resX = classifyOverhangs(xTris, null, bedFaceToUpVector('+X'));
  assert.deepEqual(Array.from(resX.classes), [0, 2, 0]);
  assert.equal(resX.bedCount, 1);
  assert.equal(resX.severeCount, 1);
});

test('probeWallThickness measures exact thickness on synthetic indexed and non-indexed boxes and flags < 1.2 mm', () => {
  // 1. Indexed BoxGeometry(10, 20, 4) centered at origin
  const box = new BoxGeometry(10, 20, 4);
  const pos = box.getAttribute('position').array;
  const idx = box.index.array;

  // Probe dead center of +Z face (right on diagonal seam between the 2 face triangles)
  const hitZ = probeWallThickness(pos, idx, [0, 0, 2], [0, 0, 1]);
  assert.equal(hitZ.hit, true);
  assert.ok(Math.abs(hitZ.thicknessMm - 4.0) < 1e-4, `expected 4.0 mm, got ${hitZ.thicknessMm}`);
  assert.equal(hitZ.thin, false);
  assert.ok(Math.abs(hitZ.exitPoint[2] - (-2.0)) < 1e-4);

  // Probe +X face -> width 10.0 mm
  const hitX = probeWallThickness(pos, idx, [5, 3, -0.5], [1, 0, 0]);
  assert.equal(hitX.hit, true);
  assert.ok(Math.abs(hitX.thicknessMm - 10.0) < 1e-4, `expected 10.0 mm, got ${hitX.thicknessMm}`);
  assert.equal(hitX.thin, false);

  // Probe -Y face -> height 20.0 mm
  const hitY = probeWallThickness(pos, idx, [-1, -10, 0.5], [0, -1, 0]);
  assert.equal(hitY.hit, true);
  assert.ok(Math.abs(hitY.thicknessMm - 20.0) < 1e-4, `expected 20.0 mm, got ${hitY.thicknessMm}`);
  assert.equal(hitY.thin, false);

  // 2. Thin non-indexed wall (0.85 mm < 1.2 mm -> flagged thin)
  const thinBox = new BoxGeometry(10, 10, 0.85).toNonIndexed();
  const hitThin = probeWallThickness(
    thinBox.getAttribute('position').array,
    null,
    [1, -1, 0.425],
    [0, 0, 1],
  );
  assert.equal(hitThin.hit, true);
  assert.ok(Math.abs(hitThin.thicknessMm - 0.85) < 1e-4);
  assert.equal(hitThin.thin, true);
  assert.equal(MIN_WALL_MM, 1.2);

  // 3. Exact boundary 1.20 mm -> NOT thin
  const edgeBox = new BoxGeometry(10, 10, 1.2);
  const hitEdge = probeWallThickness(
    edgeBox.getAttribute('position').array,
    edgeBox.index.array,
    [0, 0, 0.6],
    [0, 0, 1],
  );
  assert.equal(hitEdge.hit, true);
  assert.ok(Math.abs(hitEdge.thicknessMm - 1.2) < 1e-4);
  assert.equal(hitEdge.thin, false);

  // 4. Open single triangle (no opposite wall) -> miss
  const openTri = new Float32Array([0, 0, 0,  10, 0, 0,  0, 10, 0]);
  const miss = probeWallThickness(openTri, null, [2, 2, 0], [0, 0, 1]);
  assert.equal(miss.hit, false);
  assert.equal(miss.thicknessMm, null);
  assert.equal(miss.thin, false);

  box.dispose();
  thinBox.dispose();
  edgeBox.dispose();
});

test('GET /api/printability and SSE printability_changed serve R8 data, return empty for non-R8, and stream live edits', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cad-ide-print-srv-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const r8Mesh = join(root, 'R8', 'mesh');
  const r8Tests = join(root, 'R8', 'tests');
  const otherMesh = join(root, 'Other', 'mesh');
  await mkdir(r8Mesh, { recursive: true });
  await mkdir(r8Tests, { recursive: true });
  await mkdir(otherMesh, { recursive: true });

  await writeFile(join(r8Mesh, 's17.stl'), makeBinaryStlCube(10));
  await writeFile(join(r8Mesh, 'BearingCap.stl'), makeBinaryStlCube(8));
  await writeFile(join(otherMesh, 'Box.stl'), makeBinaryStlCube(6));
  await writeFile(join(r8Tests, 'print.csv'), SAMPLE_PRINT_CSV, 'utf8');
  await writeFile(join(r8Tests, 'SV06.csv'), SAMPLE_SV06_CSV, 'utf8');
  await writeFile(join(r8Tests, 'slices.txt'), SAMPLE_SLICES_TXT, 'utf8');

  const port = await getFreePort();
  const viewerDir = dirname(dirname(fileURLToPath(import.meta.url)));
  const child = spawn(process.execPath, [join(viewerDir, 'server.mjs'), '--root', root, '--port', String(port)], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => {
    try { child.kill('SIGTERM'); } catch {}
  });

  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }

  // Non-R8 returns empty
  const otherResp = await fetch(`${base}/api/printability?model=${encodeURIComponent('Other/mesh')}`);
  assert.equal(otherResp.status, 200);
  const otherJson = await otherResp.json();
  assert.equal(otherJson.available, false);
  assert.deepEqual(otherJson.byPart, {});

  // R8 returns parsed printability
  const r8Resp = await fetch(`${base}/api/printability?model=${encodeURIComponent('R8/mesh')}`);
  assert.equal(r8Resp.status, 200);
  const r8Json = await r8Resp.json();
  assert.equal(r8Json.available, true);
  assert.equal(r8Json.byPart.s17.plate, 'PETCF_Base_S01');
  assert.equal(r8Json.byPart.s17.plateSupportPct, 4.5);
  assert.equal(r8Json.plates.PETCF_Base_F01.partCount, 2);

  // Connect SSE and verify live printability_changed event when slices.txt updates
  const abort = new AbortController();
  t.after(() => abort.abort());
  const sseResp = await fetch(`${base}/api/events?model=${encodeURIComponent('R8/mesh')}`, {
    signal: abort.signal,
  });
  assert.equal(sseResp.status, 200);
  const reader = sseResp.body.getReader();
  const decoder = new TextDecoder();

  let buffer = '';
  let gotConnected = false;
  let printEvent = null;

  const pump = async () => {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let sep;
      while ((sep = buffer.indexOf('\n\n')) !== -1) {
        const block = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        const evMatch = block.match(/^event:\s*(.+)$/m);
        const dataMatch = block.match(/^data:\s*(.+)$/m);
        if (!evMatch || !dataMatch) continue;
        const evName = evMatch[1].trim();
        if (evName === 'connected') {
          gotConnected = true;
          // Modify slices.txt on disk after SSE connects
          await writeFile(
            join(r8Tests, 'slices.txt'),
            'PETCF_Base_F01 35 120000 0\nPETCF_Base_S01 240 1000000 92500\n',
            'utf8',
          );
        } else if (evName === 'printability_changed') {
          printEvent = JSON.parse(dataMatch[1]);
          abort.abort();
          return;
        }
      }
    }
  };

  await Promise.race([
    pump().catch((err) => {
      if (err?.name !== 'AbortError') throw err;
    }),
    new Promise((_, rej) => setTimeout(() => rej(new Error('Timed out waiting for printability_changed SSE')), 5000)),
  ]);

  assert.equal(gotConnected, true);
  assert.ok(printEvent, 'expected printability_changed event');
  assert.equal(printEvent.modelId, 'R8/mesh');
  assert.equal(printEvent.printability.byPart.s17.plateSupportPct, 9.25);
  assert.equal(printEvent.printability.byPart.s17.plateLayers, 240);

  child.kill('SIGTERM');
  await once(child, 'exit');
});

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Box3, Matrix4, Vector3 } from 'three';
import {
  emptyInsertion,
  parseInsertionCsv,
  parseLoadFromAxis,
  readInsertionData,
} from '../lib/insertion.mjs';
import {
  EXPLODE_MODES,
  computeExplodeOffset,
  computeGroupCentroids,
  resolveFastenerAxis,
} from '../public/explode.js';
import { computeR8GroupMatrices } from '../public/kinematics.js';

const SAMPLE_CSV = [
  'Kind,Part,Load_from,Elbow_deg,Blocked_by_if_closed,Straight_key_blockers,Stage',
  'screw,RingR01,+X,0,Eye0 LinkCap0,Cheek0 Eye0,Finish s9 before the elbow tower and link',
  'screw,lead,0.0000 0.2079 -0.9781,0,,,Clear',
  'screw,Ebolt1,-X,0,s24 PinJournal0,bolt1 Return0,"Before crank, shoulder module and complete tube link"',
  'screw,CheekFoot0Bolt,+X,0,,,Clear',
  'tower,CheekFoot0Bolt,+Z,0,,,Lower as one bench assembly',
  'nut,WheelBolt0Nut,+X,0,,,Clear',
  'tower,WheelBolt0Washer,+Z,0,,,Lower as one bench assembly',
  'washer,WheelBolt0Washer,-X,0,,,"After crank, before wheel tie screw"',
  'rod or hex bolt,CheekTie0,+X,0,Es10,,Before rear motor cover',
  'guide,CheekTie0,-X,0,,,Temporary 1-1/2 in screw before lowering tower',
].join('\n');

function assertVecClose(actual, expected, eps = 1e-4, label = '') {
  assert.ok(
    Math.abs(actual[0] - expected[0]) <= eps &&
    Math.abs(actual[1] - expected[1]) <= eps &&
    Math.abs(actual[2] - expected[2]) <= eps,
    `${label} expected (${expected.join(', ')}), got (${actual.join(', ')})`
  );
}

test('parseLoadFromAxis handles cardinal axes, arbitrary 3D vectors, and invalid input', () => {
  assert.deepEqual(parseLoadFromAxis('+X'), [1, 0, 0]);
  assert.deepEqual(parseLoadFromAxis('-x'), [-1, 0, 0]);
  assert.deepEqual(parseLoadFromAxis('+Y'), [0, 1, 0]);
  assert.deepEqual(parseLoadFromAxis('-Y'), [0, -1, 0]);
  assert.deepEqual(parseLoadFromAxis('+Z'), [0, 0, 1]);
  assert.deepEqual(parseLoadFromAxis('-Z'), [0, 0, -1]);

  const v = parseLoadFromAxis('0.0000 0.2079 -0.9781');
  assertVecClose(v, [0, 0.2079, -0.9781], 1e-3, 'tilted vector');
  assert.ok(Math.abs(Math.hypot(...v) - 1) < 1e-9, 'normalized unit length');

  assert.equal(parseLoadFromAxis(''), null);
  assert.equal(parseLoadFromAxis('0 0 0'), null);
  assert.equal(parseLoadFromAxis('invalid'), null);
});

test('parseInsertionCsv parses quoted stages, blockers, and prioritizes fastener rows over tower/guide', () => {
  const parsed = parseInsertionCsv('\uFEFF' + SAMPLE_CSV);
  assert.equal(parsed.available, true);
  assert.equal(parsed.rows.length, 10);

  const ring = parsed.byPart.RingR01;
  assert.equal(ring.kind, 'screw');
  assert.equal(ring.loadFrom, '+X');
  assert.deepEqual(ring.axis, [1, 0, 0]);
  assert.deepEqual(ring.blockedByIfClosed, ['Eye0', 'LinkCap0']);
  assert.deepEqual(ring.straightKeyBlockers, ['Cheek0', 'Eye0']);
  assert.equal(ring.stage, 'Finish s9 before the elbow tower and link');

  const ebolt = parsed.byPart.Ebolt1;
  assert.equal(ebolt.stage, 'Before crank, shoulder module and complete tube link');

  // Duplicate part rows: screw/washer/rod-or-hex-bolt must beat tower/guide
  assert.equal(parsed.byPart.CheekFoot0Bolt.kind, 'screw');
  assert.deepEqual(parsed.byPart.CheekFoot0Bolt.axis, [1, 0, 0]);
  assert.equal(parsed.byPart.CheekFoot0Bolt.extraRows.length, 1);
  assert.equal(parsed.byPart.CheekFoot0Bolt.extraRows[0].kind, 'tower');

  assert.equal(parsed.byPart.WheelBolt0Washer.kind, 'washer');
  assert.deepEqual(parsed.byPart.WheelBolt0Washer.axis, [-1, 0, 0]);

  assert.equal(parsed.byPart.CheekTie0.kind, 'rod or hex bolt');
  assert.deepEqual(parsed.byPart.CheekTie0.axis, [1, 0, 0]);
  assert.deepEqual(parsed.byPart.CheekTie0.blockedByIfClosed, ['Es10']);

  // Invalid / missing headers return empty result
  assert.deepEqual(parseInsertionCsv('ColA,ColB\n1,2'), emptyInsertion());
  assert.deepEqual(parseInsertionCsv(''), emptyInsertion());
});

test('readInsertionData enforces workspace containment and returns empty for non-R8 / symlinks / single files', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cad-ide-ins-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const r8Dir = join(root, 'R8');
  const meshDir = join(r8Dir, 'mesh');
  const testsDir = join(r8Dir, 'tests');
  const plateDir = join(r8Dir, 'plates');
  const otherDir = join(root, 'OtherModel', 'mesh');
  await mkdir(meshDir, { recursive: true });
  await mkdir(testsDir, { recursive: true });
  await mkdir(plateDir, { recursive: true });
  await mkdir(otherDir, { recursive: true });

  const csvFile = join(testsDir, 'insertion.csv');
  await writeFile(csvFile, SAMPLE_CSV, 'utf8');

  // Valid R8 assembly folder
  const ok = await readInsertionData({ kind: 'dir', path: meshDir }, root);
  assert.equal(ok.available, true);
  assert.equal(ok.byPart.RingR01.loadFrom, '+X');

  // Non-R8 folder without insertion.csv -> empty result
  const nonR8 = await readInsertionData({ kind: 'dir', path: otherDir }, root);
  assert.equal(nonR8.available, false);
  assert.deepEqual(nonR8.rows, []);
  assert.deepEqual(nonR8.byPart, {});

  // Print plate folder does not borrow parent's tests/insertion.csv
  const plate = await readInsertionData({ kind: 'dir', path: plateDir }, root);
  assert.equal(plate.available, false);

  // Single file & STEP entries return empty result
  assert.equal((await readInsertionData({ kind: 'file', path: meshDir }, root)).available, false);
  assert.equal((await readInsertionData({ kind: 'step', path: meshDir }, root)).available, false);

  // Workspace containment: workspace=meshDir cannot read parent ../tests/insertion.csv
  assert.equal((await readInsertionData({ kind: 'dir', path: meshDir }, meshDir)).available, false);

  // Symlinked insertion.csv inside mesh/tests is rejected by lstat
  const meshTests = join(meshDir, 'tests');
  await mkdir(meshTests, { recursive: true });
  await symlink(csvFile, join(meshTests, 'insertion.csv'));
  const viaSym = await readInsertionData({ kind: 'dir', path: meshDir }, meshDir);
  assert.equal(viaSym.available, false);
});

test('real R8/tests/insertion.csv parses cleanly when present', async () => {
  const viewerDir = dirname(fileURLToPath(import.meta.url));
  const r8Csv = join(viewerDir, '..', '..', 'R8', 'tests', 'insertion.csv');
  if (!existsSync(r8Csv)) return;

  const raw = await readFile(r8Csv, 'utf8');
  const parsed = parseInsertionCsv(raw);
  assert.equal(parsed.available, true);
  // Check the real purchase schedule. A stud has two independent
  // nut entries, and older versions had different hardware counts.
  const assembly = dirname(dirname(r8Csv));
  async function ids(file) {
    const rows = await readFile(join(assembly, file), 'utf8');
    return rows.trim().split(/\r?\n/).slice(1).map(r => r.split(',')[0]);
  }
  const screws = await ids('Screw_schedule.csv');
  const studs = await ids('Stud_schedule.csv');
  const expected = [...screws, ...studs.flatMap(n => [n+'Nut0', n+'Nut1'])];
  assert.deepEqual(parsed.rows.map(r => r.part).sort(), expected.sort());
  assert.deepEqual(parsed.rows.filter(r => !r.axis), []);
  assert.deepEqual(parsed.byPart.RingR01.axis, [1, 0, 0]);
  assert.deepEqual(parsed.byPart.CapBolt0.axis, [0, 0, 1]);
  assertVecClose(parsed.byPart.lead.axis, [0, 0.2079, -0.9781], 1e-3, 'lead screw');
  assert.equal(parsed.byPart.XBraceBolt0.kind, 'screw');
  assert.deepEqual(parsed.byPart.XBraceBolt0.axis, [-1, 0, 0]);
});

test('resolveFastenerAxis and computeExplodeOffset handle by-group, fastener pull-out, fallbacks, and pose composition', () => {
  const parsed = parseInsertionCsv(SAMPLE_CSV);

  // Direct row
  const rDirect = resolveFastenerAxis('RingR01', [10, 0, 0], [0, 0, 0], parsed.byPart);
  assert.equal(rDirect.source, 'direct');
  assert.deepEqual(rDirect.axis, [1, 0, 0]);

  // Nut without its own row falls back to matching bolt prefix (RingR01 -> RingR01Nut)
  const rNut = resolveFastenerAxis('RingR01Nut', [10, 20, 30], [0, 0, 0], parsed.byPart);
  assert.equal(rNut.source, 'bolt');
  assert.equal(rNut.matchedBolt, 'RingR01');
  assert.deepEqual(rNut.axis, [1, 0, 0]);

  // Unknown fastener falls back to radial direction
  const rRad = resolveFastenerAxis('MysteryScrew', [0, 50, 0], [0, 0, 0], parsed.byPart);
  assert.equal(rRad.source, 'radial');
  assertVecClose(rRad.axis, [0, 1, 0], 1e-6, 'radial fallback');

  // Synthetic assembly: group 0 at z=0, group 5 (Forearm) at z=600 with structural part + screw
  const makeRec = (name, groupIndex, center) => {
    const c = new Vector3(...center);
    return {
      id: `${name}.stl`,
      meta: { name, group: `G${groupIndex}`, groupIndex },
      center: c,
      bbox: new Box3().setFromCenterAndSize(c, new Vector3(20, 20, 20)),
    };
  };
  const basePart = makeRec('housing', 0, [0, 0, 0]);
  const armPart = makeRec('Lower0', 5, [0, 0, 600]);
  const armScrew = makeRec('RingR01', 5, [40, 0, 620]);
  const parts = [basePart, armPart, armScrew];
  const isFastener = (r) => r.meta.name === 'RingR01';

  // 1. By-group mode: both group-5 parts move by the EXACT same shared offset
  const centroids = computeGroupCentroids(parts, null);
  const groupCtx = {
    mode: EXPLODE_MODES.GROUP,
    factor: 0.5,
    assemblyCenter: centroids.assemblyCenter,
    assemblyRadius: centroids.assemblyRadius,
    groupCentroids: centroids.byGroup,
    insertionByPart: parsed.byPart,
    poseMatrices: null,
    isFastener,
  };
  const offArm = computeExplodeOffset(armPart, groupCtx);
  const offScrew = computeExplodeOffset(armScrew, groupCtx);
  assertVecClose(offArm, offScrew, 1e-9, 'group members share exact offset');
  assert.ok(offArm[2] > 0, 'group 5 moves upward away from assembly center');

  // 2. Fastener pull-out mode: structural parts stay put, screw pulls out along +X
  const fastCtx = { ...groupCtx, mode: EXPLODE_MODES.FASTENER, factor: 1.0 };
  assertVecClose(computeExplodeOffset(basePart, fastCtx), [0, 0, 0], 1e-9, 'base structural stays put');
  assertVecClose(computeExplodeOffset(armPart, fastCtx), [0, 0, 0], 1e-9, 'arm structural stays put');
  const screwPull = computeExplodeOffset(armScrew, fastCtx);
  assert.ok(screwPull[0] > 20 && Math.abs(screwPull[1]) < 1e-9 && Math.abs(screwPull[2]) < 1e-9, 'screw pulls +X');

  // 3. Pose composition: elbow folded f=90 deg about X at z=425
  const poseMats = computeR8GroupMatrices(
    { q: 0, f: 90, w: 90, side: 0 },
    { yawMotorZ: 111, pitchMotorZ: 201, elbowTilt: 0, elbowC: 79.81 }
  );
  const posedCentroids = computeGroupCentroids(parts, poseMats);
  const posedGroupCtx = {
    mode: EXPLODE_MODES.GROUP,
    factor: 0.5,
    assemblyCenter: posedCentroids.assemblyCenter,
    assemblyRadius: posedCentroids.assemblyRadius,
    groupCentroids: posedCentroids.byGroup,
    insertionByPart: parsed.byPart,
    poseMatrices: poseMats,
    isFastener,
  };
  const localArmOff = computeExplodeOffset(armPart, posedGroupCtx);
  const localScrewOff = computeExplodeOffset(armScrew, posedGroupCtx);
  // Both parts in group 5 share the exact same group-local offset
  assertVecClose(localArmOff, localScrewOff, 1e-9, 'posed group members share exact local offset');
  // Applying T_5 * (v + localOff) moves the group radially outward in posed world space
  const posedBasePos = armPart.center.clone().applyMatrix4(poseMats[5]);
  const posedExplodedPos = armPart.center.clone().add(new Vector3(...localArmOff)).applyMatrix4(poseMats[5]);
  const worldDelta = posedExplodedPos.clone().sub(posedBasePos);
  const expectedWorldDelta = new Vector3(...posedCentroids.byGroup.get(5))
    .sub(new Vector3(...posedCentroids.assemblyCenter))
    .multiplyScalar(0.5 * 0.9);
  assertVecClose(
    [worldDelta.x, worldDelta.y, worldDelta.z],
    [expectedWorldDelta.x, expectedWorldDelta.y, expectedWorldDelta.z],
    1e-6,
    'posed group world displacement matches outward vector'
  );
});

test('GET /api/insertion serves parsed R8 data and returns empty result for non-R8 models', { timeout: 20000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cad-ide-ins-http-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const stl = Buffer.alloc(134);
  stl.writeUInt32LE(1, 80);

  // Model A: has tests/insertion.csv
  const r8Mesh = join(root, 'R8', 'mesh');
  const r8Tests = join(root, 'R8', 'tests');
  await mkdir(r8Mesh, { recursive: true });
  await mkdir(r8Tests, { recursive: true });
  await writeFile(join(r8Mesh, 'RingR01.stl'), stl);
  await writeFile(join(r8Tests, 'insertion.csv'), SAMPLE_CSV, 'utf8');

  // Model B: non-R8 without tests/insertion.csv
  const otherMesh = join(root, 'Widget', 'mesh');
  await mkdir(otherMesh, { recursive: true });
  await writeFile(join(otherMesh, 'Box.stl'), stl);

  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  const cli = fileURLToPath(new URL('../server.mjs', import.meta.url));
  const child = spawn(process.execPath, [cli, '--port', String(port), '--root', root], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const control = new AbortController();
  const timeout = setTimeout(() => control.abort(), 15000);
  try {
    await once(child.stdout, 'data', { signal: control.signal });
    const base = `http://127.0.0.1:${port}`;

    const resR8 = await fetch(`${base}/api/insertion?model=${encodeURIComponent('R8/mesh')}`);
    assert.equal(resR8.status, 200);
    const dataR8 = await resR8.json();
    assert.equal(dataR8.available, true);
    assert.deepEqual(dataR8.byPart.RingR01.axis, [1, 0, 0]);
    assert.deepEqual(dataR8.byPart.RingR01.blockedByIfClosed, ['Eye0', 'LinkCap0']);

    const resOther = await fetch(`${base}/api/insertion?model=${encodeURIComponent('Widget/mesh')}`);
    assert.equal(resOther.status, 200);
    const dataOther = await resOther.json();
    assert.equal(dataOther.available, false);
    assert.deepEqual(dataOther.rows, []);
    assert.deepEqual(dataOther.byPart, {});
  } finally {
    clearTimeout(timeout);
    child.kill('SIGTERM');
    await once(child, 'exit');
  }
});

test('exploding by group moves the parts apart when the model has a single group', () => {
  const part = (name, x) => ({ meta: { name, group: 'Parts' }, center: [x, 0, 0] });
  const parts = [part('left', -10), part('right', 10)];
  const { assemblyCenter, byGroup } = computeGroupCentroids(parts);
  const ctx = { mode: 'group', factor: 1, assemblyCenter, groupCentroids: byGroup };
  assert.deepEqual(parts.map((p) => computeExplodeOffset(p, ctx)[0]), [-9, 9]);
});

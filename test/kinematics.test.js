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
  mergeEnvelopeAndGrid,
  parseEnvelopeCsv,
  parseGridCsv,
  parseMotorAxesH,
  readKinematics,
} from '../lib/kinematics.mjs';
import {
  computeR8GroupMatrices,
  computeYawMotor,
  deriveU,
  isHomePose,
  lookupEnvelopeCell,
  wFromU,
} from '../public/kinematics.js';
import { hasReplayablePose } from '../public/verify.js';

const R8_CONSTS = {
  yawMotorZ: 111,
  pitchMotorZ: 201,
  elbowTilt: 0.0,
  elbowC: 79.81,
};

function assertVecClose(actual, expected, eps = 1e-6, label = '') {
  assert.ok(
    Math.abs(actual.x - expected[0]) <= eps &&
    Math.abs(actual.y - expected[1]) <= eps &&
    Math.abs(actual.z - expected[2]) <= eps,
    `${label} expected (${expected.join(', ')}), got (${actual.x}, ${actual.y}, ${actual.z})`
  );
}

function assertMatClose(actual, expected, eps = 1e-9, label = '') {
  for (let i = 0; i < 16; i++) {
    assert.ok(
      Math.abs(actual.elements[i] - expected.elements[i]) <= eps,
      `${label} element[${i}] expected ${expected.elements[i]}, got ${actual.elements[i]}`
    );
  }
}

test('computeR8GroupMatrices returns exact identity for all 17 groups at home (0,0,0,0)', () => {
  const mats = computeR8GroupMatrices({ q: 0, f: 0, w: 0, side: 0 }, R8_CONSTS);
  assert.equal(mats.length, 17);
  const eye = new Matrix4();
  for (let g = 0; g < 17; g++) {
    assert.ok(mats[g] instanceof Matrix4);
    assertMatClose(mats[g], eye, 1e-12, `group ${g}`);
  }
  assert.equal(isHomePose({ q: 0, f: 0, w: 0, side: 0 }), true);
  assert.equal(deriveU({ q: 10, f: 60, w: 55, side: 0 }), -15);
  assert.equal(wFromU(10, 60, -15), 55);
  assert.equal(computeYawMotor({ q: 10, f: 60, w: 55, side: -20 }), -25);
});

test('computeR8GroupMatrices transforms group 5 (Forearm) at f=90 deg about z=425', () => {
  const mats = computeR8GroupMatrices({ q: 0, f: 90, w: 90, side: 0 }, R8_CONSTS);

  // Wrist axle (0, 0, 835) is 410 mm above elbow pivot z=425.
  // rotX(-90 deg) about z=425 sends (0, 0, 425+410) -> (0, +410, 425).
  const wrist = new Vector3(0, 0, 835).applyMatrix4(mats[5]);
  assertVecClose(wrist, [0, 410, 425], 1e-6, 'wrist axle');

  // Elbow pivot itself (0, 0, 425) stays fixed.
  const elbow = new Vector3(0, 0, 425).applyMatrix4(mats[5]);
  assertVecClose(elbow, [0, 0, 425], 1e-6, 'elbow pivot');

  // General point (10, 20, 525): dz=100, rotX(-90) -> y'=+100, z'=425-20=405
  const pt = new Vector3(10, 20, 525).applyMatrix4(mats[5]);
  assertVecClose(pt, [10, 100, 405], 1e-6, 'general forearm point');

  // When u = w - q - f = 0, Tool (group 10) matches Forearm (group 5) exactly.
  assertMatClose(mats[10], mats[5], 1e-12, 'group 10 == group 5 when u=0');
});

test('computeR8GroupMatrices matches group 6 (CrossB) translation formula', () => {
  const f = 60;
  const rad = Math.PI / 180;
  const dy = 72 * (Math.sin((190 + f) * rad) - Math.sin(190 * rad));
  const dz = 72 * (Math.cos((190 + f) * rad) - Math.cos(190 * rad));

  const matsZeroQ = computeR8GroupMatrices({ q: 0, f, w: f, side: 0 }, R8_CONSTS);
  const expectedZeroQ = new Matrix4().makeTranslation(0, dy, dz);
  assertMatClose(matsZeroQ[6], expectedZeroQ, 1e-12, 'group 6 at q=0');

  // With non-zero q, check.cpp applies rot(0, -q) THEN post-multiplies translate(0, dy, dz)
  const q = 30;
  const matsWithQ = computeR8GroupMatrices({ q, f, w: q + f, side: 0 }, R8_CONSTS);
  const expectedWithQ = new Matrix4()
    .makeRotationX(-q * rad)
    .multiply(new Matrix4().makeTranslation(0, dy, dz));
  assertMatClose(matsWithQ[6], expectedWithQ, 1e-12, 'group 6 at q=30');
});

test('computeR8GroupMatrices composes group 14 (WristYaw) from group 10 and Y-rotation about z=910', () => {
  // Pure yaw at home arm pose: rotY(+90 deg) about (0, 0, 910) sends (0, 0, 960) -> (+50, 0, 910)
  const matsPure = computeR8GroupMatrices({ q: 0, f: 0, w: 0, side: 90 }, R8_CONSTS);
  const tip = new Vector3(0, 0, 960).applyMatrix4(matsPure[14]);
  assertVecClose(tip, [50, 0, 910], 1e-6, 'group 14 pure yaw tip');
  const pivot = new Vector3(0, 0, 910).applyMatrix4(matsPure[14]);
  assertVecClose(pivot, [0, 0, 910], 1e-6, 'group 14 yaw pivot');

  // Coupled pose: M[14] == M[10] * T(0,0,910) * Ry(side) * T(0,0,-910)
  const pose = { q: 25, f: 70, w: 80, side: -35 };
  const mats = computeR8GroupMatrices(pose, R8_CONSTS);
  const rotY910 = new Matrix4()
    .makeTranslation(0, 0, 910)
    .multiply(new Matrix4().makeRotationY(pose.side * Math.PI / 180))
    .multiply(new Matrix4().makeTranslation(0, 0, -910));
  const expected14 = mats[10].clone().multiply(rotY910);
  assertMatClose(mats[14], expected14, 1e-12, 'group 14 coupled');

  // Verify fixed groups stay identity and yaw_motor / elbowTilt chains work
  const eye = new Matrix4();
  for (const fixedGroup of [0, 11, 12]) {
    assertMatClose(mats[fixedGroup], eye, 1e-12, `fixed group ${fixedGroup}`);
  }

  // Group 3 with non-zero elbowTilt
  const tiltedConsts = { ...R8_CONSTS, elbowTilt: 15 };
  const matsTilted = computeR8GroupMatrices({ q: 10, f: 20, w: 30, side: 0 }, tiltedConsts);
  const rad = Math.PI / 180;
  const expected3 = new Matrix4()
    .makeRotationX(15 * rad)
    .multiply(new Matrix4().makeTranslation(0, 0, -79.81))
    .multiply(new Matrix4().makeRotationX(-90 * rad))
    .multiply(new Matrix4().makeTranslation(0, 0, 79.81))
    .multiply(new Matrix4().makeRotationX(-15 * rad));
  assertMatClose(matsTilted[3], expected3, 1e-12, 'group 3 tilted');
});

test('numerical sanity check: group-5 forearm bbox centre at (q=0, f=60, w=60, side=0)', async () => {
  const viewerDir = dirname(fileURLToPath(import.meta.url));
  const r8Dir = join(viewerDir, '..', '..', 'R8');
  const motorAxesPath = join(r8Dir, 'tests', 'motor_axes.h');
  const forearmStlPath = join(r8Dir, 'mesh', 'Lower0.stl');

  let consts = R8_CONSTS;
  if (existsSync(motorAxesPath)) {
    consts = { ...R8_CONSTS, ...parseMotorAxesH(await readFile(motorAxesPath, 'utf8')) };
  }

  // Compute unposed bbox centre of Lower0.stl (group 5) if available, else synthetic group-5 box
  const box = new Box3();
  if (existsSync(forearmStlPath)) {
    const buf = await readFile(forearmStlPath);
    const tris = buf.readUInt32LE(80);
    assert.ok(tris > 0 && buf.length === 84 + tris * 50, 'valid binary STL');
    let off = 84;
    const v = new Vector3();
    for (let i = 0; i < tris; i++) {
      for (let k = 0; k < 3; k++) {
        v.set(
          buf.readFloatLE(off + 12 + k * 12),
          buf.readFloatLE(off + 16 + k * 12),
          buf.readFloatLE(off + 20 + k * 12)
        );
        box.expandByPoint(v);
      }
      off += 50;
    }
  } else {
    box.set(new Vector3(-30, -25, 450), new Vector3(30, 25, 810));
  }

  const center = box.getCenter(new Vector3());
  const mats = computeR8GroupMatrices({ q: 0, f: 60, w: 60, side: 0 }, consts);
  const transformed = center.clone().applyMatrix4(mats[5]);

  // Analytical rotation by -60 deg about X through (0, 0, 425)
  const rad = -60 * Math.PI / 180;
  const cosA = Math.cos(rad);
  const sinA = Math.sin(rad);
  const dy = center.y;
  const dz = center.z - 425;
  const expX = center.x;
  const expY = dy * cosA - dz * sinA;
  const expZ = 425 + dy * sinA + dz * cosA;

  assertVecClose(transformed, [expX, expY, expZ], 1e-6, 'forearm bbox centre at (0,60,60,0)');
  // Sanity: rigid-body rotation about elbow z=425 preserves radial distance and swings toward +Y
  assert.ok(center.z > 425, 'unposed forearm centre is above elbow z=425');
  assert.ok(transformed.y > center.y + 50, 'forearm swings toward +Y at f=60');
  const rBefore = Math.hypot(center.y, center.z - 425);
  const rAfter = Math.hypot(transformed.y, transformed.z - 425);
  assert.ok(Math.abs(rAfter - rBefore) < 1e-6, 'elbow rotation preserves radius from z=425');
  const matsFold = computeR8GroupMatrices({ q: 0, f: 120, w: 120, side: 0 }, consts);
  const folded = center.clone().applyMatrix4(matsFold[5]);
  assert.ok(folded.z < center.z - 20, 'forearm Z lowers at deeper fold f=120');
});

test('parseMotorAxesH, parseEnvelopeCsv, parseGridCsv, and lookupEnvelopeCell work cleanly', () => {
  const headerText = `
    // Generated from R8/ref/wrist_ropes.json
    constexpr double yawMotorZ=111, pitchMotorZ=201, /* inline */ elbowTilt=-2.5, elbowC=79.81;
  `;
  assert.deepEqual(parseMotorAxesH(headerText), {
    yawMotorZ: 111,
    pitchMotorZ: 201,
    elbowTilt: -2.5,
    elbowC: 79.81,
  });

  const envCsv = [
    'q,f,solid,wrist_loop,table,separate_span,excluded,wrist_table_risk,fold_risk,fold_tested',
    '0,0,0,0,0,0,0,0,0,0',
    '0,5,0,0,0,0,0,0,1,117',
    '35,160,1,0,0,0,1,0,1,117',
    '55,110,0,0,1,0,1,1,0,0',
  ].join('\n');
  const gridCsv = [
    'q,f,partA,partB',
    '35,160,s20,YawSeat',
    '35,160,s17,ForkBase',
  ].join('\n');

  const envParsed = parseEnvelopeCsv(envCsv);
  const gridParsed = parseGridCsv(gridCsv);
  const merged = mergeEnvelopeAndGrid(envParsed, gridParsed);

  assert.equal(merged.step, 5);
  assert.equal(merged.totalCells, 4);
  assert.equal(merged.excludedCount, 2);

  // Exact clear cell
  const clear = lookupEnvelopeCell(merged, 1, 1);
  assert.equal(clear.qSnap, 0);
  assert.equal(clear.fSnap, 0);
  assert.equal(clear.excluded, false);
  assert.deepEqual(clear.collisionPairs, []);

  // Nearest 5-degree cell snaps 34.2, 158.9 -> (35, 160)
  const hit = lookupEnvelopeCell(merged, 34.2, 158.9);
  assert.equal(hit.qSnap, 35);
  assert.equal(hit.fSnap, 160);
  assert.equal(hit.excluded, true);
  assert.deepEqual(hit.reasons, ['solid']);
  assert.deepEqual(hit.collisionPairs, [['s20', 'YawSeat'], ['s17', 'ForkBase']]);

  // Verify hasReplayablePose distinguishes full R8 pose vs wrist_fit angle-only pose
  assert.equal(hasReplayablePose({ q: 10, f: 60, w: 70, side: 0 }), true);
  assert.equal(hasReplayablePose({ angle: -45 }), false);
  assert.equal(hasReplayablePose(null), false);
});

async function makeR8Fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'cad-ide-kin-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const r8 = join(root, 'R8');
  const mesh = join(r8, 'mesh');
  const testsDir = join(r8, 'tests');
  const refDir = join(r8, 'ref');
  await mkdir(mesh, { recursive: true });
  await mkdir(testsDir, { recursive: true });
  await mkdir(refDir, { recursive: true });

  const stl = Buffer.alloc(134);
  stl.writeUInt32LE(1, 80);
  await writeFile(join(mesh, 'BasePart.stl'), stl);
  await writeFile(join(mesh, 'UpperPart.stl'), stl);
  await writeFile(join(mesh, 'ForearmPart.stl'), stl);
  await writeFile(join(mesh, 'YawDrumPart.stl'), stl);

  await writeFile(
    join(r8, 'parts.txt'),
    '0 BasePart P\n2 UpperPart P\n5 ForearmPart P\n16 YawDrumPart P\n'
  );
  await writeFile(
    join(r8, 'assemble.tcl'),
    'assemblyFile R8doc {Deck ShoulderInput Upper ElbowInput CrossA Forearm CrossB WristMotor Brace Guides Tool Ground YawInput SideInput WristYaw FollowerGuides YawDrum} {}\n'
  );
  await writeFile(
    join(testsDir, 'motor_axes.h'),
    'constexpr double yawMotorZ=111, pitchMotorZ=201, elbowTilt=0.0, elbowC=79.81;\n'
  );
  await writeFile(
    join(testsDir, 'envelope.csv'),
    'q,f,solid,wrist_loop,table,separate_span,excluded,wrist_table_risk,fold_risk,fold_tested\n0,0,0,0,0,0,0,0,0,0\n35,160,1,0,0,0,1,0,1,117\n'
  );
  await writeFile(
    join(testsDir, 'grid.csv'),
    'q,f,partA,partB\n35,160,BasePart,ForearmPart\n'
  );

  // Non-R8 sibling model
  const other = join(root, 'Widget');
  await mkdir(other, { recursive: true });
  await writeFile(join(other, 'Box.stl'), stl);

  return { root, r8, mesh, testsDir, refDir, other };
}

test('readKinematics loads motor_axes.h, falls back to ref JSON, and returns null for non-R8 models', async (t) => {
  const { root, r8, mesh, testsDir, refDir, other } = await makeR8Fixture(t);
  const r8Groups = ['Deck', 'Upper', 'Forearm', 'YawDrum'];

  const kin = await readKinematics({ kind: 'dir', path: mesh }, root, { groupNames: r8Groups });
  assert.equal(kin.type, 'daedalus-r8');
  assert.equal(kin.source, 'motor_axes.h');
  assert.deepEqual(kin.constants, R8_CONSTS);
  assert.deepEqual(kin.envelope.cells['35,160'].collisionPairs, [['BasePart', 'ForearmPart']]);

  // Non-R8 models return null
  assert.equal(await readKinematics({ kind: 'dir', path: other }, root, { groupNames: ['Parts'] }), null);
  assert.equal(await readKinematics({ kind: 'step', path: mesh }, root, { groupNames: r8Groups }), null);
  assert.equal(await readKinematics({ kind: 'dir', path: mesh }, mesh, { groupNames: r8Groups }), null);

  // Print STL folder (not mesh/meshes/assembly) does not borrow parent R8/tests/
  const stlDir = join(r8, 'STL');
  await mkdir(stlDir, { recursive: true });
  assert.equal(await readKinematics({ kind: 'dir', path: stlDir }, root, { groupNames: r8Groups }), null);

  // Fallback to ref/capstan.json + ref/wrist_ropes.json when motor_axes.h is removed
  await rm(join(testsDir, 'motor_axes.h'));
  await writeFile(join(refDir, 'capstan.json'), JSON.stringify({ C: 80.5, EL_TILT: 3.0 }));
  await writeFile(join(refDir, 'wrist_ropes.json'), JSON.stringify({ yawMotorZ: 115, pitchMotorZ: 205 }));
  const fb = await readKinematics({ kind: 'dir', path: mesh }, root, { groupNames: r8Groups });
  assert.equal(fb.source, 'fallback');
  assert.deepEqual(fb.constants, { yawMotorZ: 115, pitchMotorZ: 205, elbowTilt: 3.0, elbowC: 80.5 });

  // Symlinked motor_axes.h is ignored (not a plain file via lstat)
  await symlink(join(refDir, 'capstan.json'), join(testsDir, 'motor_axes.h'));
  const sym = await readKinematics({ kind: 'dir', path: mesh }, root, { groupNames: r8Groups });
  assert.equal(sym.source, 'fallback');

  // Symlinked tests/ or ref/ directory pointing outside workspace must be rejected
  const outside = await mkdtemp(join(tmpdir(), 'cad-ide-kin-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await mkdir(join(outside, 'tests'), { recursive: true });
  await mkdir(join(outside, 'ref'), { recursive: true });
  await writeFile(
    join(outside, 'tests', 'motor_axes.h'),
    'constexpr double yawMotorZ=111, pitchMotorZ=201, elbowTilt=0.0, elbowC=79.81;\n',
  );
  await writeFile(join(outside, 'ref', 'capstan.json'), JSON.stringify({ C: 80.5, EL_TILT: 3.0 }));
  await writeFile(join(outside, 'ref', 'wrist_ropes.json'), JSON.stringify({ yawMotorZ: 115, pitchMotorZ: 205 }));

  const escapeModel = join(root, 'EscapeR8');
  const escapeMesh = join(escapeModel, 'mesh');
  await mkdir(escapeMesh, { recursive: true });
  await symlink(join(outside, 'tests'), join(escapeModel, 'tests'));
  await symlink(join(outside, 'ref'), join(escapeModel, 'ref'));
  assert.equal(await readKinematics({ kind: 'dir', path: escapeMesh }, root, { groupNames: r8Groups }), null);
});

async function freePort() {
  const srv = createServer();
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const { port } = srv.address();
  srv.close();
  await once(srv, 'close');
  return port;
}

test('GET /api/kinematics, /api/model, and SSE kinematics_changed refresh live when files change', async (t) => {
  const { root, testsDir } = await makeR8Fixture(t);
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const serverPath = fileURLToPath(new URL('../server.mjs', import.meta.url));
  const proc = spawn(process.execPath, [serverPath, '--root', root, '--port', String(port)], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => {
    proc.kill('SIGTERM');
  });

  // Wait for /api/health
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${baseUrl}/api/health`);
      if (r.ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }

  // R8 model returns kinematics on both /api/model and /api/kinematics
  const modelResp = await fetch(`${baseUrl}/api/model?id=${encodeURIComponent('R8/mesh')}`);
  assert.equal(modelResp.status, 200);
  const modelData = await modelResp.json();
  assert.equal(modelData.kinematics?.type, 'daedalus-r8');
  assert.deepEqual(modelData.kinematics?.constants, R8_CONSTS);

  const kinResp = await fetch(`${baseUrl}/api/kinematics?model=${encodeURIComponent('R8/mesh')}`);
  assert.equal(kinResp.status, 200);
  const kinData = await kinResp.json();
  assert.equal(kinData.type, 'daedalus-r8');
  assert.deepEqual(kinData.envelope.cells['35,160'].collisionPairs, [['BasePart', 'ForearmPart']]);

  // Non-R8 model returns null
  const nonR8Resp = await fetch(`${baseUrl}/api/kinematics?model=${encodeURIComponent('Widget')}`);
  assert.equal(nonR8Resp.status, 200);
  assert.equal(await nonR8Resp.json(), null);

  // Connect SSE and verify kinematics_changed fires when motor_axes.h changes
  const controller = new AbortController();
  t.after(() => controller.abort());
  const sseResp = await fetch(`${baseUrl}/api/events?model=${encodeURIComponent('R8/mesh')}`, {
    signal: controller.signal,
  });
  assert.equal(sseResp.status, 200);
  const reader = sseResp.body.getReader();
  const decoder = new TextDecoder();

  let buf = '';
  const waitForEvent = async (eventName, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const idx = buf.indexOf('\n\n');
      if (idx >= 0) {
        const block = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const evLine = block.split('\n').find((l) => l.startsWith('event: '));
        const dataLine = block.split('\n').find((l) => l.startsWith('data: '));
        if (evLine && evLine.slice(7).trim() === eventName && dataLine) {
          return JSON.parse(dataLine.slice(6));
        }
        continue;
      }
      const { value, done } = await Promise.race([
        reader.read(),
        new Promise((_, rej) => setTimeout(() => rej(new Error(`Timeout waiting for ${eventName}`)), Math.max(50, deadline - Date.now()))),
      ]);
      if (done) throw new Error('SSE closed early');
      buf += decoder.decode(value, { stream: true });
    }
    throw new Error(`Timeout waiting for ${eventName}`);
  };

  await waitForEvent('connected');

  // Update motor_axes.h and wait for kinematics_changed
  await writeFile(
    join(testsDir, 'motor_axes.h'),
    'constexpr double yawMotorZ=120, pitchMotorZ=210, elbowTilt=1.5, elbowC=80.0;\n'
  );
  const pushed = await waitForEvent('kinematics_changed');
  assert.equal(pushed.modelId, 'R8/mesh');
  assert.deepEqual(pushed.kinematics.constants, {
    yawMotorZ: 120,
    pitchMotorZ: 210,
    elbowTilt: 1.5,
    elbowC: 80.0,
  });
});

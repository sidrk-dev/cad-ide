import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_PATH = path.resolve(__dirname, '..', 'server.mjs');

// Minimal valid 1x1 PNG
const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function makeBoxBinaryStl(minX, minY, minZ, maxX, maxY, maxZ) {
  const v = [
    [minX, minY, minZ], [maxX, minY, minZ], [maxX, maxY, minZ], [minX, maxY, minZ],
    [minX, minY, maxZ], [maxX, minY, maxZ], [maxX, maxY, maxZ], [minX, maxY, maxZ],
  ];
  // 12 outward-facing CCW triangles
  const faces = [
    [0, 2, 1], [0, 3, 2], // bottom -Z
    [4, 5, 6], [4, 6, 7], // top +Z
    [0, 1, 5], [0, 5, 4], // front -Y
    [2, 3, 7], [2, 7, 6], // back +Y
    [0, 4, 7], [0, 7, 3], // left -X
    [1, 2, 6], [1, 6, 5], // right +X
  ];
  const buf = Buffer.alloc(84 + faces.length * 50);
  buf.write('Procedural Box STL', 0, 'ascii');
  buf.writeUInt32LE(faces.length, 80);
  let off = 84;
  for (const [a, b, c] of faces) {
    const p0 = v[a], p1 = v[b], p2 = v[c];
    const ux = p1[0] - p0[0], uy = p1[1] - p0[1], uz = p1[2] - p0[2];
    const vx = p2[0] - p0[0], vy = p2[1] - p0[1], vz = p2[2] - p0[2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len; ny /= len; nz /= len;
    buf.writeFloatLE(nx, off); buf.writeFloatLE(ny, off + 4); buf.writeFloatLE(nz, off + 8);
    for (let i = 0; i < 3; i++) {
      const p = v[[a, b, c][i]];
      buf.writeFloatLE(p[0], off + 12 + i * 12);
      buf.writeFloatLE(p[1], off + 16 + i * 12);
      buf.writeFloatLE(p[2], off + 20 + i * 12);
    }
    buf.writeUInt16LE(0, off + 48);
    off += 50;
  }
  return buf;
}

async function createTempWorkspace() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cad-ide-robotics-'));
  const meshDir = path.join(root, 'robot', 'mesh');
  const mechSrcDir = path.join(root, 'mechanical', 'arm');
  await fs.mkdir(meshDir, { recursive: true });
  await fs.mkdir(mechSrcDir, { recursive: true });

  await fs.writeFile(path.join(root, 'cad-ide.json'), JSON.stringify({
    name: 'TestBot',
    upAxis: 'z',
    discovery: {
      skipDirs: ['node_modules', '.git', '.viewer_cache', '.cad-ide'],
      recursiveSourceGlobs: ['mechanical/**/*.py'],
    },
    materials: {
      defaultMaterial: '6061-T6',
      overrides: [
        { pattern: '^BasePlate$', material: '6061-T6', process: 'cnc' },
        { pattern: '^ArmLink$', material: 'PLA', process: 'fdm' },
      ],
    },
    dfm: {
      defaultProcess: 'fdm',
      printerBedMm: [250, 250, 250],
      cncToolRadiusMm: 2.0,
    },
    kinematics: { actuatorCatalog: 'actuators.json' },
  }, null, 2));
  await fs.writeFile(path.join(root, 'actuators.json'), JSON.stringify({ 'Demo S': { continuousTorqueNm: 18, peakTorqueNm: 48 } }));

  // Recursive source hint file (depth 2 under root)
  await fs.writeFile(
    path.join(mechSrcDir, 'arm_link.py'),
    'BASE_NAME = "BasePlate"\nLINK_NAME = "ArmLink"\n',
  );

  // Two non-overlapping valid boxes (separated by 10 mm in Z)
  await fs.writeFile(path.join(meshDir, 'BasePlate.stl'), makeBoxBinaryStl(-40, -40, 0, 40, 40, 10));
  await fs.writeFile(path.join(meshDir, 'ArmLink.stl'), makeBoxBinaryStl(-10, -10, 20, 110, 10, 35));

  // B-rep step_meta.json sidecar with watertight status + mounting bore + 608 bearing seat
  await fs.writeFile(path.join(meshDir, 'step_meta.json'), JSON.stringify({
    schemaVersion: 1,
    backend: 'ocp',
    parts: [
      {
        name: 'BasePlate',
        file: 'BasePlate.stl',
        group: 'Chassis',
        volumeMm3: 64000,
        comMm: [0, 0, 5],
        inertiaUnitDensity: { ixx: 100, iyy: 100, izz: 180, ixy: 0, ixz: 0, iyz: 0 },
        watertight: true,
        cylinders: [
          { center: [0, 0, 5], axis: [0, 0, 1], radiusMm: 1.6, diameterMm: 3.2, depthMm: 10, isInternal: true },
          { center: [20, 0, 5], axis: [0, 0, 1], radiusMm: 11.0, diameterMm: 22.0, depthMm: 7, isInternal: true },
        ],
      },
      {
        name: 'ArmLink',
        file: 'ArmLink.stl',
        group: 'Arm',
        volumeMm3: 36000,
        comMm: [50, 0, 27.5],
        inertiaUnitDensity: { ixx: 12, iyy: 90, izz: 95, ixy: 0, ixz: 0, iyz: 0 },
        watertight: true,
        cylinders: [],
      },
    ],
  }, null, 2));

  // Source STEP file for export?format=step
  await fs.writeFile(
    path.join(root, 'robot', 'TestBot.step'),
    'ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n',
  );

  // robot.kinematics.json (2-link planar arm)
  await fs.writeFile(path.join(root, 'robot', 'robot.kinematics.json'), JSON.stringify({
    type: 'robot-tree',
    version: 1,
    name: 'TestBot',
    supportPolygonMm: [[-100, -100], [100, -100], [100, 100], [-100, 100]],
    links: [
      {
        id: 'base',
        name: 'Base',
        parts: ['BasePlate'],
        massKg: 2.0,
        comMm: [0, 0, 5],
        inertiaKgM2: { ixx: 0.01, iyy: 0.01, izz: 0.02, ixy: 0, ixz: 0, iyz: 0 },
      },
      {
        id: 'link1',
        name: 'Arm Link 1',
        parts: ['ArmLink'],
        massKg: 0.5,
        comMm: [50, 0, 0],
        inertiaKgM2: { ixx: 0.001, iyy: 0.004, izz: 0.004, ixy: 0, ixz: 0, iyz: 0 },
      },
    ],
    joints: [
      {
        id: 'shoulder_yaw',
        name: 'shoulder_yaw',
        type: 'revolute',
        parent: 'base',
        child: 'link1',
        actuator: 'Demo S',
        origin: { xyzMm: [0, 0, 20], rpyRad: [0, 0, 0] },
        axis: [0, 0, 1],
        limits: { lower: -2.0, upper: 2.0, velocity: 10.0, effort: 48, continuousTorqueNm: 18, peakTorqueNm: 48 },
        home: 0,
      },
    ],
    endEffectors: [
      { name: 'ee', link: 'link1', offsetMm: [100, 0, 0] },
    ],
  }, null, 2));

  // BOM v2 JSON
  await fs.writeFile(path.join(root, 'robot', 'BOM.json'), JSON.stringify({
    version: 2,
    title: 'TestBot BOM',
    lines: [
      { item: 'Base Plate', qty: 1, subassembly: 'Chassis', category: 'structure', process: 'cnc', unitPrice: 25, massG: 170, parts: ['BasePlate'] },
      { item: 'Arm Link', qty: 1, subassembly: 'Arm', category: 'structure', process: 'fdm', unitPrice: 5, massG: 45, parts: ['ArmLink'] },
    ],
  }, null, 2));

  // harnesses.json
  await fs.writeFile(path.join(root, 'robot', 'harnesses.json'), JSON.stringify({
    harnesses: [
      {
        id: 'arm_can',
        name: 'Arm CAN Bus',
        lane: 'can',
        bundleOdMm: 4,
        minBendRadiusMm: 10,
        channelInnerAreaMm2: 100,
        terminationAllowMm: 40,
        waypoints: [
          { link: 'base', xyzMm: [0, 0, 10], fixed: true },
          { link: 'base', xyzMm: [25, 0, 15], fixed: false },
          { link: 'link1', xyzMm: [60, 0, 0], fixed: true },
        ],
      },
    ],
  }, null, 2));

  // ecad.json matching BasePlate bore at (0,0) Ø3.2
  await fs.writeFile(path.join(root, 'robot', 'ecad.json'), JSON.stringify({
    boards: [
      {
        id: 'ctrl_pcb',
        name: 'Controller PCB',
        sizeMm: [40, 40, 1.6],
        originMm: [0, 0, 13], // 2 mm parts below the board clear the plate (top at z = 10) by 0.2 mm
        topHeightMm: 6,
        bottomHeightMm: 2,
        mountingHoles: [
          { id: 'H1', xMm: 0, yMm: 0, diameterMm: 3.2 },
        ],
      },
    ],
  }, null, 2));

  return { root, meshDir };
}

async function startServer(rootDir) {
  const child = spawn(process.execPath, [SERVER_PATH, '--root', rootDir, '--host', '127.0.0.1', '--port', '0'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, CAD_IDE_WATCHER_IDLE_MS: '500' },
  });

  const baseUrl = await new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      reject(new Error(`Server failed to start within 10s.\nstdout: ${stdout}\nstderr: ${stderr}`));
    }, 10000);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      const m = stdout.match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (m) {
        clearTimeout(timer);
        resolve(`http://127.0.0.1:${m[1]}`);
      }
    });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Server exited early with code ${code}.\nstderr: ${stderr}`));
    });
  });

  const stop = async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise((resolve) => {
        child.once('exit', resolve);
        setTimeout(() => {
          try { child.kill('SIGKILL'); } catch {}
          resolve();
        }, 2000).unref();
      });
    }
  };

  return { baseUrl, stop };
}

async function postJson(baseUrl, pathname, body) {
  const { project } = await (await fetch(`${baseUrl}/api/models`)).json();
  return fetch(`${baseUrl}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Cad-Ide-Project': project },
    body: JSON.stringify(body),
  });
}

test('server.mjs exposes full robotics, verification, gates, queue, sketch, capture, and export APIs', async () => {
  const { root, meshDir } = await createTempWorkspace();
  const { baseUrl, stop } = await startServer(root);
  const modelId = 'robot/mesh';
  const encModel = encodeURIComponent(modelId);

  try {
    // Health + static robot-kinematics.mjs
    const health = await (await fetch(`${baseUrl}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.ok(health.port > 0);

    const rkLibRes = await fetch(`${baseUrl}/lib/robot-kinematics.mjs`);
    assert.equal(rkLibRes.status, 200);
    assert.match(rkLibRes.headers.get('content-type') || '', /javascript/);
    assert.match(await rkLibRes.text(), /export function computeForwardKinematics/);

    // 1. /api/config
    const cfg = await (await fetch(`${baseUrl}/api/config?model=${encModel}`)).json();
    assert.equal(cfg.name, 'TestBot');
    assert.deepEqual(cfg.discovery.recursiveSourceGlobs, ['mechanical/**/*.py']);

    // 2. /api/model: material/densityGCm3/process, recursive source hints, B-rep stepMeta
    const model = await (await fetch(`${baseUrl}/api/model?id=${encModel}`)).json();
    assert.equal(model.parts.length, 2);
    const basePart = model.parts.find((p) => p.name === 'BasePlate');
    const armPart = model.parts.find((p) => p.name === 'ArmLink');
    assert.ok(basePart && armPart);
    assert.equal(basePart.material, '6061-T6');
    assert.equal(basePart.densityGCm3, 2.7);
    assert.equal(basePart.process, 'cnc');
    assert.equal(basePart.source, 'mechanical/arm/arm_link.py:1');
    assert.equal(basePart.stepMeta?.volumeMm3, 64000);
    assert.equal(basePart.stepMeta?.watertight, true);
    assert.equal(basePart.stepMeta?.cylinders.length, 2);
    assert.equal(armPart.material, 'PLA');
    assert.equal(armPart.process, 'fdm');
    assert.equal(armPart.source, 'mechanical/arm/arm_link.py:2');

    // 3. /api/export?format=step
    const stepRes = await fetch(`${baseUrl}/api/export?model=${encModel}&format=step`);
    assert.equal(stepRes.status, 200);
    assert.match(stepRes.headers.get('content-type') || '', /application\/step/);
    assert.match(await stepRes.text(), /ISO-10303-21/);

    // 4. /api/robot-kinematics, evaluate, ik
    const rk = await (await fetch(`${baseUrl}/api/robot-kinematics?model=${encModel}`)).json();
    assert.equal(rk.type, 'robot-tree');
    assert.equal(rk.name, 'TestBot');

    const evalRes = await postJson(baseUrl, '/api/robot-kinematics/evaluate', {
      model: modelId,
      pose: { shoulder_yaw: 0 },
    });
    assert.equal(evalRes.status, 200);
    const evalData = await evalRes.json();
    assert.ok(evalData.fk.links.link1);
    assert.equal(evalData.stability.totalMassKg, 2.5);
    assert.equal(evalData.stability.stable, true);
    assert.ok(evalData.torques.joints.shoulder_yaw);

    const ikRes = await postJson(baseUrl, '/api/robot-kinematics/ik', {
      model: modelId,
      pose: { shoulder_yaw: 0 },
      targetLink: 'ee',
      targetPosMm: [0, 100, 20],
    });
    assert.equal(ikRes.status, 200);
    const ikData = await ikRes.json();
    assert.equal(ikData.converged, true);
    assert.ok(Math.abs(ikData.pose.shoulder_yaw - Math.PI / 2) < 0.05);

    // 5. URDF / MJCF / studio robot.json export & import
    const urdfRes = await fetch(`${baseUrl}/api/export/urdf?model=${encModel}`);
    assert.equal(urdfRes.status, 200);
    assert.match(urdfRes.headers.get('content-type') || '', /xml/);
    const urdfText = await urdfRes.text();
    assert.match(urdfText, /<robot name="TestBot">/);
    assert.match(urdfText, /<mesh filename="ArmLink\.stl" scale="0\.001 0\.001 0\.001"\/>/); // the file, not the part name

    const mjcfRes = await fetch(`${baseUrl}/api/export/mjcf?model=${encModel}`);
    assert.equal(mjcfRes.status, 200);
    assert.match(mjcfRes.headers.get('content-type') || '', /xml/);
    assert.match(await mjcfRes.text(), /<mujoco model="TestBot">/);

    const studioRes = await fetch(`${baseUrl}/api/export/studio-robot?model=${encModel}`);
    assert.equal(studioRes.status, 200);
    const studioData = await studioRes.json();
    assert.equal(studioData.schema, 1);

    const importOk = await postJson(baseUrl, '/api/import/studio-robot', {
      model: modelId,
      data: studioData,
    });
    assert.equal(importOk.status, 200);
    const importOkJson = await importOk.json();
    assert.equal(importOkJson.ok, true);
    assert.equal(importOkJson.validation.valid, true);
    assert.equal(importOkJson.robot.joints.length, 1);

    const importBad = await postJson(baseUrl, '/api/import/studio-robot', {
      model: modelId,
      data: { schema: 99, joints: [] },
    });
    assert.equal(importBad.status, 400);

    // The catalog named in cad-ide.json rates the joints
    const overRated = structuredClone(studioData);
    overRated.joints[0].peak_torque_nm = 60;
    const importOver = await postJson(baseUrl, '/api/import/studio-robot', { model: modelId, data: overRated });
    assert.equal(importOver.status, 400);
    assert.match((await importOver.json()).error, /exceeds Demo S rating \(48 Nm\)/);

    // 6. /api/verify/run (static + sweep)
    const verifyRes = await postJson(baseUrl, '/api/verify/run', {
      model: modelId,
      mode: 'sweep',
      poses: [{ shoulder_yaw: 0 }, { shoulder_yaw: Math.PI / 2 }],
      clearanceWarnMm: 1.0,
    });
    assert.equal(verifyRes.status, 200);
    const verifyData = await verifyRes.json();
    assert.equal(verifyData.summary.fail, 0);
    assert.equal(verifyData.summary.partCount, 2);
    assert.equal(verifyData.summary.poseCount, 2);

    // 7. /api/dfm
    const dfmRes = await (await fetch(`${baseUrl}/api/dfm?model=${encModel}`)).json();
    assert.equal(dfmRes.summary.partCount, 2);
    assert.ok(dfmRes.boreMatches.some((m) => m.designation === '608'));

    const dfmCnc = await (await fetch(`${baseUrl}/api/dfm?model=${encModel}&process=cnc`)).json();
    assert.equal(dfmCnc.process, 'cnc');
    assert.ok(dfmCnc.parts.every((p) => p.process === 'cnc'));

    // 8. /api/harness & /api/harness/evaluate
    const harnessGet = await (await fetch(`${baseUrl}/api/harness?model=${encModel}`)).json();
    assert.equal(harnessGet.available, true);
    assert.equal(harnessGet.evaluation.runs.length, 1);
    assert.equal(harnessGet.schedule.entries.length, 1);

    const harnessEval = await postJson(baseUrl, '/api/harness/evaluate', {
      model: modelId,
      pose: { shoulder_yaw: 0.5 },
      poses: [{ shoulder_yaw: 0 }, { shoulder_yaw: 1.0 }],
    });
    assert.equal(harnessEval.status, 200);
    const hData = await harnessEval.json();
    assert.equal(hData.schedule.poseCount, 2);

    // 9. /api/ecad
    const ecad = await (await fetch(`${baseUrl}/api/ecad?model=${encModel}`)).json();
    assert.equal(ecad.available, true);
    assert.equal(ecad.verification.ok, true);
    assert.equal(ecad.verification.holeChecks.length, 1);
    assert.equal(ecad.verification.holeChecks[0].pass, true);

    // 10. CSRF check on mutating endpoint
    const csrfRes = await fetch(`${baseUrl}/api/requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ prompt: 'blocked' }),
    });
    assert.equal(csrfRes.status, 403);

    // 11. /api/requests CRUD
    const createReqRes = await postJson(baseUrl, '/api/requests', {
      kind: 'note',
      parts: ['BasePlate'],
      prompt: 'Add M3 chamfers on mounting holes',
    });
    assert.equal(createReqRes.status, 201);
    const createdReq = (await createReqRes.json()).request;
    assert.equal(createdReq.status, 'queued');

    const listReqData = await (await fetch(`${baseUrl}/api/requests`)).json();
    assert.equal(listReqData.requests.length, 1);
    assert.equal(listReqData.requests[0].id, createdReq.id);

    const patchReqRes = await fetch(`${baseUrl}/api/requests/${encodeURIComponent(createdReq.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'resolved', note: 'Done' }),
    });
    assert.equal(patchReqRes.status, 200);
    assert.equal((await patchReqRes.json()).request.status, 'resolved');

    const { project } = await (await fetch(`${baseUrl}/api/models`)).json();
    const delReqRes = await fetch(`${baseUrl}/api/requests/${encodeURIComponent(createdReq.id)}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', 'X-Cad-Ide-Project': project },
    });
    assert.equal(delReqRes.status, 200);
    assert.equal((await (await fetch(`${baseUrl}/api/requests`)).json()).requests.length, 0);

    // 12. /api/sketches POST -> GET list -> GET :id
    const saveSketchRes = await postJson(baseUrl, '/api/sketches', {
      part: 'BasePlate',
      name: 'BracketCutout',
      json: { title: 'BracketCutout', entities: [] },
      svg: '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
      png: `data:image/png;base64,${TINY_PNG_B64}`,
    });
    assert.equal(saveSketchRes.status, 200);
    const listSketchesData = await (await fetch(`${baseUrl}/api/sketches`)).json();
    assert.equal(listSketchesData.sketches.length, 1);
    const sketchId = listSketchesData.sketches[0].id;
    const sketchDetail = await (await fetch(`${baseUrl}/api/sketches/${encodeURIComponent(sketchId)}`)).json();
    assert.equal(sketchDetail.id, sketchId);
    assert.equal(sketchDetail.data.title, 'BracketCutout');

    // 13. /api/capture + /api/captures
    const capRes = await postJson(baseUrl, '/api/capture', {
      name: 'iso-view',
      model: modelId,
      pngBase64: TINY_PNG_B64,
      camera: { pos: [100, 100, 100] },
    });
    assert.equal(capRes.status, 201);
    const capList = await (await fetch(`${baseUrl}/api/captures`)).json();
    assert.equal(capList.captures.length, 1);
    assert.equal(capList.captures[0].name, 'iso-view');

    // 14. /api/gates/run & /api/gates (after capture so G7 is fresh!)
    const gatesRunRes = await postJson(baseUrl, '/api/gates/run', { model: modelId });
    assert.equal(gatesRunRes.status, 200);
    const gatesData = await gatesRunRes.json();
    assert.equal(gatesData.result.gates.length, 7);
    assert.equal(typeof gatesData.exitCode, 'number');
    assert.match(gatesData.reportMarkdown, /# .*Gates Report/);
    const g7 = gatesData.result.gates.find((g) => g.id === 'G7');
    assert.equal(g7.status, 'PASS');

    const gatesGet = await (await fetch(`${baseUrl}/api/gates?model=${encModel}`)).json();
    assert.equal(gatesGet.available, true);
    assert.equal(gatesGet.fresh, true);

    // 15. Atomic reload grace window: transiently truncated STL is held for 600ms
    const baseStlPath = path.join(meshDir, 'BasePlate.stl');
    const origBytes = await fs.readFile(baseStlPath);
    await fs.writeFile(baseStlPath, origBytes.subarray(0, 40)); // invalid mid-write STL
    const midWriteModel = await (await fetch(`${baseUrl}/api/model?id=${encModel}`)).json();
    assert.ok(midWriteModel.parts.some((p) => p.name === 'BasePlate'), 'transiently invalid STL should be held during grace window');
    await fs.writeFile(baseStlPath, origBytes);
  } finally {
    await stop();
    await fs.rm(root, { recursive: true, force: true });
  }
});

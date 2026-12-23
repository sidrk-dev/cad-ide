// End-to-end checks of what the server claims: gates may only pass on evidence, results go stale
// when any input changes, and exports stay inside the workspace.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCadIdeClient, handleMcpMessage } from '../bin/cad-ide-mcp.mjs';
import { evaluateGates } from '../lib/gates.mjs';
import { loadProjectConfig } from '../lib/project-config.mjs';

const SERVER = process.env.CAD_IDE_TEST_SERVER || fileURLToPath(new URL('../server.mjs', import.meta.url));

function boxStl([x0, y0, z0], [x1, y1, z1], dropTriangles = 0) {
  const v = [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]];
  const f = [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [2, 3, 7], [2, 7, 6], [0, 4, 7], [0, 7, 3], [1, 2, 6], [1, 6, 5]]
    .slice(dropTriangles);
  const buf = Buffer.alloc(84 + f.length * 50);
  buf.writeUInt32LE(f.length, 80);
  f.forEach((tri, t) => tri.forEach((i, k) => v[i].forEach((c, a) => buf.writeFloatLE(c, 84 + t * 50 + 12 + k * 12 + a * 4))));
  return buf;
}

async function workspace(t, files) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cad-ide-verdict-'));
  let child = null;
  t.after(async () => { // the server first: Windows does not delete a folder that is watched
    if (child && child.exitCode === null) await new Promise((resolve) => { child.once('exit', resolve); child.kill(); });
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  for (const [name, data] of Object.entries(files)) {
    const target = path.join(root, name);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, Buffer.isBuffer(data) || typeof data === 'string' ? data : JSON.stringify(data));
  }
  child = spawn(process.execPath, [SERVER, '--root', root, '--host', '127.0.0.1', '--port', '0'], { stdio: ['ignore', 'pipe', 'inherit'] });
  const base = await new Promise((resolve, reject) => {
    let out = '';
    child.once('exit', (code) => reject(new Error(`server exited with ${code}`)));
    child.stdout.on('data', (d) => {
      out += d;
      const m = out.match(/http:\/\/127\.0\.0\.1:\d+/);
      if (m) resolve(m[0]);
    });
  });
  const get = async (p) => (await fetch(base + p)).json();
  const post = async (p, body) => (await fetch(base + p, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })).json();
  const gates = async (model, extra = {}) => {
    const { result } = await post('/api/gates/run', { model, ...extra });
    return { result, status: Object.fromEntries(result.gates.map((g) => [g.id, g.status])), gate: (id) => result.gates.find((g) => g.id === id) };
  };
  return { root, base, get, post, gates };
}

const cube = boxStl([0, 0, 0], [10, 10, 10]);
// A 200 mm arm along +X on a yaw joint at (0, 0, 100), and a post that it hits when turned by 90 degrees.
const ARM = {
  'arm/mesh/Base.stl': boxStl([-10, -10, 0], [10, 10, 90]),
  'arm/mesh/Arm.stl': boxStl([0, -5, 100], [200, 5, 110]),
  'arm/mesh/Post.stl': boxStl([-5, 100, 0], [5, 110, 150]),
  'arm/robot.kinematics.json': {
    type: 'robot-tree', version: 1, name: 'arm',
    links: [
      { id: 'base', parts: ['Base'], massKg: 5, comMm: [0, 0, 45] },
      { id: 'link', parts: ['Arm'], massKg: 1, comMm: [100, 0, 5] },
    ],
    joints: [{ id: 'yaw', type: 'revolute', parent: 'base', child: 'link', origin: { xyzMm: [0, 0, 100] }, axis: [0, 0, 1], limits: { lower: -3, upper: 3, peakTorqueNm: 5 } }],
    supportPolygonMm: [[-50, -50], [50, -50], [50, 50], [-50, 50]],
  },
};

const withRobot = (change) => {
  const robot = structuredClone(ARM['arm/robot.kinematics.json']);
  change(robot);
  return { ...ARM, 'arm/robot.kinematics.json': robot };
};

test('evaluateGates: empty input is not a PASS, and an old FAIL is not masked', () => {
  const ids = ['G1', 'G2', 'G3', 'G4', 'G5', 'G6'];
  const empty = evaluateGates({ gates: Object.fromEntries(ids.map((id) => [id, {}])) });
  assert.deepEqual(empty.gates.filter((g) => ids.includes(g.id)).map((g) => g.status), ids.map(() => 'SKIPPED'));
  assert.equal(empty.exitCode, 2);
  assert.equal(evaluateGates({ g1: { parts: [] } }).gates[0].status, 'SKIPPED');
  assert.equal(evaluateGates({ g5: { joints: [{ id: 'j', requiredTorqueNm: 900 }] } }).gates[4].status, 'SKIPPED');

  const failed = evaluateGates({ g2: { overlapCount: 1 }, nowMs: 20 });
  assert.equal(evaluateGates({ g2: {} }, failed).gates[1].status, 'CARRIED_FAIL');
  assert.equal(evaluateGates({ g2: { overlaps: [], lastRunMtimeMs: 5 }, newestSourceMtimeMs: 10 }, failed).gates[1].status, 'CARRIED_FAIL');
});

test('a model without robot, harness, boards or bores does not pass G3, G4 and G5', async (t) => {
  const { gates } = await workspace(t, { 'm/mesh/A.stl': cube, 'm/mesh/B.stl': boxStl([20, 0, 0], [30, 10, 10]) });
  const { status, result } = await gates('m/mesh');
  assert.deepEqual([status.G1, status.G2, status.G3, status.G4, status.G5], ['PASS', 'PASS', 'SKIPPED', 'SKIPPED', 'SKIPPED']);
  assert.notEqual(result.exitCode, 0);
});

test('G1 fails an open mesh and G2 fails a part inside another', async (t) => {
  const { gates } = await workspace(t, {
    'm/mesh/Open.stl': boxStl([50, 0, 0], [60, 10, 10], 1),
    'm/mesh/Outer.stl': cube,
    'm/mesh/Inner.stl': boxStl([4, 4, 4], [6, 6, 6]),
  });
  const { gate } = await gates('m/mesh');
  assert.equal(gate('G1').status, 'FAIL');
  assert.deepEqual(gate('G1').failures, ['Open: 3 open edge(s)']);
  assert.equal(gate('G2').status, 'FAIL');
});

test('the sweep moves CAD meshes from their home place, and G3 needs poses', async (t) => {
  const { gates, post } = await workspace(t, ARM);
  const sweep = async (yaw) => (await post('/api/verify/run', { model: 'arm/mesh', poses: [{ yaw }] })).findings
    .filter((f) => f.kind === 'sweep_contact').map((f) => f.parts.slice().sort().join('+'));
  assert.deepEqual(await sweep(0), [], 'home pose must agree with the static check');
  assert.deepEqual(await sweep(Math.PI / 2), ['Arm+Post']);

  assert.equal((await gates('arm/mesh')).status.G3, 'SKIPPED');
  assert.equal((await gates('arm/mesh', { poses: [{ yaw: 0.2 }] })).status.G3, 'PASS');
  assert.equal((await gates('arm/mesh', { poses: [{ yaw: Math.PI / 2 }] })).status.G3, 'FAIL');
});

test('G3 reports a broken harness file and waypoints on unknown links', async (t) => {
  const { gates, root } = await workspace(t, { ...ARM, 'arm/harnesses.json': '{ not json' });
  const poses = [{ yaw: 0.2 }];
  assert.equal((await gates('arm/mesh', { poses })).status.G3, 'FAIL');
  await writeFile(path.join(root, 'arm/harnesses.json'), JSON.stringify({
    harnesses: [{ id: 'h', bundleOdMm: 4, minBendRadiusMm: 5, waypoints: [{ link: 'base', xyzMm: [0, 0, 0] }, { link: 'lnik', xyzMm: [50, 0, 0] }] }],
  }));
  const { gate } = await gates('arm/mesh', { poses });
  assert.equal(gate('G3').status, 'FAIL');
  assert.match(gate('G3').failures.join(), /unknown robot link\(s\): lnik/);
});

test('G3 fails a cable that runs through a part, at the pose where it does', async (t) => {
  // The cable hangs under the arm, 15 mm below it, and goes into the post when the arm turns to it.
  const run = (z) => ({ harnesses: [{ id: 'h', bundleOdMm: 4, minBendRadiusMm: 5, waypoints: [20, 100, 180].map((x) => ({ link: 'link', xyzMm: [x, 0, z] })) }] });
  // The link has no part, which leaves only the cable to hit the post.
  const { 'arm/mesh/Arm.stl': _, ...files } = withRobot((robot) => { robot.links[1].parts = []; });
  const { gates, get, root } = await workspace(t, { ...files, 'arm/harnesses.json': run(-15) });
  assert.equal((await gates('arm/mesh', { poses: [{ yaw: 0.5 }] })).status.G3, 'PASS');
  const hit = await gates('arm/mesh', { poses: [{ yaw: Math.PI / 2 }] });
  assert.equal(hit.status.G3, 'FAIL');
  assert.match(hit.gate('G3').failures.join(), /cable\/harness clash.*penetrates Post/);
  await writeFile(path.join(root, 'arm/harnesses.json'), JSON.stringify(run(60)));
  assert.equal((await gates('arm/mesh', { poses: [{ yaw: Math.PI / 2 }] })).status.G3, 'PASS', 'above the post');
  assert.equal(typeof (await get('/api/harness?model=arm/mesh')).evaluation.runs[0].minClearanceMm, 'number');
});

test('G4 fails a part that stands in the component envelope of a board', async (t) => {
  const boards = (z) => ({ boards: [{ id: 'p', sizeMm: [30, 30, 1.6], originMm: [5, 5, z], topHeightMm: 8, mountingHoles: [] }] });
  const { gates, root } = await workspace(t, { 'm/mesh/Lid.stl': boxStl([-20, -20, 20], [30, 30, 23]), 'm/ecad.json': boards(15) });
  const res = await gates('m/mesh');
  assert.equal(res.status.G4, 'FAIL');
  assert.match(res.gate('G4').failures.join(), /interferes with Lid/);
  await writeFile(path.join(root, 'm/ecad.json'), JSON.stringify(boards(11)));
  assert.notEqual((await gates('m/mesh')).status.G4, 'FAIL');
});

test('a FAIL clears when its subject is removed, but not when it is only not checked or unreadable', async (t) => {
  const { gates, root } = await workspace(t, ARM);
  const robotFile = path.join(root, 'arm/robot.kinematics.json');
  const poses = [{ yaw: Math.PI / 2 }];
  assert.equal((await gates('arm/mesh', { poses })).status.G3, 'FAIL');
  assert.equal((await gates('arm/mesh')).status.G3, 'CARRIED_FAIL', 'no poses');
  await writeFile(robotFile, '{ broken');
  const broken = await gates('arm/mesh', { poses });
  assert.deepEqual([broken.status.G3, broken.status.G5], ['FAIL', 'FAIL']);
  assert.match(broken.gate('G5').failures.join(), /Unreadable robot file robot\.kinematics\.json/);
  await rm(robotFile);
  assert.equal((await gates('arm/mesh', { gates: ['G1'] })).status.G3, 'CARRIED_FAIL', 'G3 was not asked for');
  const { status, gate, result } = await gates('arm/mesh', { poses });
  assert.deepEqual([status.G3, status.G5], ['SKIPPED', 'SKIPPED']);
  assert.match(gate('G3').detail, /failed before/);
  assert.notEqual(result.exitCode, 0);
});

test('gate results belong to one model and go stale when any input changes', async (t) => {
  const { gates, get, root } = await workspace(t, { ...ARM, 'other/mesh/A.stl': cube });
  await gates('arm/mesh', { poses: [{ yaw: Math.PI / 2 }] });
  assert.equal((await get('/api/gates?model=arm/mesh')).fresh, true);
  assert.equal((await get('/api/gates?model=other/mesh')).available, false);
  assert.equal((await gates('other/mesh', { gates: ['G1'] })).status.G3, 'SKIPPED', 'must not inherit the FAIL of the arm');
  assert.equal((await get('/api/gates?model=arm/mesh')).state.gates[2].status, 'FAIL');

  const robot = structuredClone(ARM['arm/robot.kinematics.json']);
  robot.links[1].massKg = 50;
  await writeFile(path.join(root, 'arm/robot.kinematics.json'), JSON.stringify(robot));
  assert.equal((await get('/api/gates?model=arm/mesh')).fresh, false, 'robot file changed');

  await gates('other/mesh');
  assert.equal((await get('/api/gates?model=other/mesh')).fresh, true);
  await writeFile(path.join(root, 'other/mesh/A.stl'), boxStl([0, 0, 0], [10, 10, 11]));
  assert.equal((await get('/api/gates?model=other/mesh')).fresh, false, 'mesh changed with no viewer open');
});

test('/api/dfm does not pass a part whose mesh it cannot read', async (t) => {
  const { get } = await workspace(t, { 'm/mesh/A.stl': cube, 'm/mesh/B.obj': 'v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n' });
  const { parts } = await get('/api/dfm?model=m/mesh');
  assert.equal(parts.find((p) => p.part === 'B').passed, false);
  assert.equal(parts.find((p) => p.part === 'B').findings[0].kind, 'dfm_unchecked');
});

test('STEP export serves neither other file types nor files outside the workspace', async (t) => {
  const outside = await mkdtemp(path.join(os.tmpdir(), 'cad-ide-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(path.join(outside, 'secret.txt'), 'SECRET');
  await writeFile(path.join(outside, 'secret.step'), 'SECRET');
  const { base, root } = await workspace(t, { 'm/mesh/A.stl': cube, 'm/src/a.step': 'ISO-10303-21;' });
  const exported = async (sourceStep) => {
    await writeFile(path.join(root, 'm/mesh/manifest.json'), JSON.stringify({ sourceStep }));
    return (await fetch(`${base}/api/export?model=m/mesh&format=step`)).text();
  };
  assert.doesNotMatch(await exported(path.join(outside, 'secret.txt')), /SECRET/);
  assert.doesNotMatch(await exported(path.join(outside, 'secret.step')), /SECRET/);
  assert.match(await exported('../src/a.step'), /^ISO-10303-21/);
});

test('/api/config does not send the values of build variables', async (t) => {
  const { get } = await workspace(t, { 'm/mesh/A.stl': cube, 'cad-ide.json': { build: { command: 'make', env: { TOKEN: 'abc123' } } } });
  const config = await get('/api/config?model=m/mesh');
  assert.equal(config.build.command, 'make');
  assert.deepEqual(config.build.env, { TOKEN: '(hidden)' });
});

// fetch() does not let the caller choose Host, so ask over node:http. Resolves on the headers.
const request = (base, method, p, headers = {}, body = '') => new Promise((resolve, reject) => {
  const req = http.request(base + p, { method, headers }, (res) => { resolve(res.statusCode); res.destroy(); });
  req.on('error', reject);
  req.end(body);
});

test('no request is answered under a foreign Host name (DNS rebinding)', async (t) => {
  const { base } = await workspace(t, { 'm/mesh/A.stl': cube });
  const { port } = new URL(base);
  const paths = ['/', '/app.js', '/api/health', '/api/models', '/api/config?model=m/mesh', '/api/mesh?model=m/mesh&file=A.stl', '/api/events?model=m/mesh'];
  for (const p of paths) {
    assert.equal(await request(base, 'GET', p, { Host: `evil.test:${port}` }), 403, p);
    for (const host of [`localhost:${port}`, `[::1]:${port}`, `192.168.1.20:${port}`, os.hostname()]) {
      assert.equal(await request(base, 'GET', p, { Host: host }), 200, `${p} as ${host}`);
    }
  }
});

test('build.command only runs on an explicit local request', async (t) => {
  const script = 'require("fs").writeFileSync("ran.txt", "x")';
  const { root, base, get, post } = await workspace(t, {
    'm/mesh/A.stl': cube,
    'cad-ide.json': { build: { command: [process.execPath, '-e', script] } },
  });
  const ran = () => stat(path.join(root, 'ran.txt')).then(() => true, () => false);
  for (const p of ['/api/models', '/api/model?id=m/mesh', '/api/config?model=m/mesh', '/api/build/status', '/api/build']) await get(p).catch(() => {});
  const json = { 'Content-Type': 'application/json' };
  const body = '{"mode":"fast"}';
  assert.equal(await request(base, 'POST', '/api/build', { ...json, Origin: 'http://evil.test' }, body), 403);
  assert.equal(await request(base, 'POST', '/api/build', { 'Content-Type': 'text/plain' }, body), 403);
  assert.equal(await ran(), false);
  await post('/api/build', { mode: 'fast' });
  for (let i = 0; i < 50 && !(await ran()); i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(await ran(), true);
});

test('MCP solve_ik works with the arguments its schema asks for', async (t) => {
  const { base } = await workspace(t, ARM);
  const client = createCadIdeClient(base);
  const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'solve_ik', arguments: { model: 'arm/mesh', frame: 'link', target: { x: 0, y: 0, z: 100 } } } };
  const { result } = await handleMcpMessage(call, client);
  assert.notEqual(result.isError, true, result.content?.[0]?.text);
  assert.match(result.content[0].text, /"converged":\s*true/);
});

test('project config keeps the build options that the build runner reads', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cad-ide-buildcfg-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const build = { command: { fast: 'python fast.py' }, args: ['{mode}'], passModeArgs: true, shell: true, allowSegfaultAfterMarker: 'BUILD DONE' };
  await writeFile(path.join(root, 'cad-ide.json'), JSON.stringify({ build }));
  const loaded = loadProjectConfig(root).build;
  for (const key of Object.keys(build)) assert.deepEqual(loaded[key], build[key], key);
});

const TURN = { poses: [{ yaw: 0.2 }] };

test('gates say how much they checked, and G5 does not pass without torque limit, mass or support polygon', async (t) => {
  const full = await (await workspace(t, ARM)).gates('arm/mesh', TURN);
  assert.deepEqual([full.status.G1, full.status.G2, full.status.G3, full.status.G5], ['PASS', 'PASS', 'PASS', 'PASS']);
  assert.match(full.gate('G1').detail, /3 of 3 parts/);
  assert.match(full.gate('G2').detail, /3 of 3 part pairs/);
  assert.match(full.gate('G3').detail, /3 of 3 part pairs in 1 pose/);
  assert.match(full.gate('G5').detail, /1 of 1 joints/);

  const cases = [
    [(r) => { delete r.joints[0].limits.peakTorqueNm; }, /yaw.*0 of 1 joints/],
    [(r) => { delete r.links[1].massKg; }, /link\(s\) link have parts but no mass/],
    [(r) => { delete r.supportPolygonMm; }, /support polygon/],
  ];
  for (const [change, reason] of cases) {
    const { gate } = await (await workspace(t, withRobot(change))).gates('arm/mesh', TURN);
    assert.equal(gate('G5').status, 'SKIPPED', String(reason));
    assert.match(gate('G5').detail, reason);
  }
  const bolted = await (await workspace(t, withRobot((r) => { delete r.supportPolygonMm; r.fixedBase = true; }))).gates('arm/mesh', TURN);
  assert.equal(bolted.status.G5, 'PASS');
});

test('mistakes in the robot file and unknown joints in a pose fail G3 and G5 by name', async (t) => {
  const { gates, post } = await workspace(t, withRobot((r) => {
    r.joints[0].originMm = r.joints[0].origin.xyzMm;
    delete r.joints[0].origin;
    r.payloads = { box: { link: 'gripper', massKg: 2 } };
  }));
  const { gate } = await gates('arm/mesh', TURN);
  for (const id of ['G3', 'G5']) {
    assert.equal(gate(id).status, 'FAIL');
    assert.match(gate(id).failures.join(), /yaw.*originMm/);
    assert.match(gate(id).failures.join(), /box.*gripper/);
    assert.match(gate(id).warnings.join(), /world origin/);
  }
  const res = await post('/api/robot-kinematics/evaluate', { model: 'arm/mesh' });
  assert.equal(res.torques.inputErrors.length, 2);

  const good = await workspace(t, ARM);
  const typo = await good.gates('arm/mesh', { poses: [{ yaww: 1.5 }] });
  assert.equal(typo.status.G3, 'FAIL');
  assert.match(typo.gate('G3').failures.join(), /yaww/);
  assert.match((await good.post('/api/verify/run', { model: 'arm/mesh', poses: [{ yaww: 1.5 }] })).inputErrors.join(), /yaww/);
});

test('a part that cannot be read keeps the clash gates from passing', async (t) => {
  const obj = 'v 0 0 200\nv 1 0 200\nv 0 1 200\nf 1 2 3\n';
  const { gates, post } = await workspace(t, { ...ARM, 'arm/mesh/Cover.obj': obj });
  const { gate } = await gates('arm/mesh', TURN);
  for (const id of ['G1', 'G2', 'G3']) {
    assert.equal(gate(id).status, 'SKIPPED', id);
    assert.match(gate(id).detail, /Cover\.obj/);
  }
  assert.match(gate('G2').detail, /3 of 6 part pairs/);
  const run = await post('/api/verify/run', { model: 'arm/mesh' });
  assert.deepEqual([run.summary.checkedPairs, run.summary.totalPairs, run.summary.complete], [3, 6, false]);
  assert.match(run.notChecked.join(), /Cover\.obj/);

  const other = await workspace(t, withRobot((r) => { r.links[1].parts.push('Gripper'); }));
  const g3 = (await other.gates('arm/mesh', TURN)).gate('G3');
  assert.equal(g3.status, 'SKIPPED');
  assert.match(g3.detail, /Gripper \(link link\)/);
});

test('cables without parts to test against, and a BOM that names no CAD part, are not a pass', async (t) => {
  const cable = { harnesses: [{ id: 'h', name: 'Cable', bundleOdMm: 4, minBendRadiusMm: 5, waypoints: [[0, 0, 50], [60, 0, 50]].map((xyzMm) => ({ link: 'world', xyzMm })) }] };
  const { gates } = await workspace(t, {
    'm/mesh/A.obj': 'v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n', 'm/harnesses.json': cable,
  });
  const g3 = (await gates('m/mesh')).gate('G3');
  assert.equal(g3.status, 'SKIPPED');
  assert.match(g3.detail, /cable\(s\) Cable.*0 of 1 cables/);

  const bom = await workspace(t, { 'm/mesh/A.stl': cube, 'm/BOM.json': { version: 2, lines: [{ item: 'Screw', qty: 4 }] } });
  const g6 = (await bom.gates('m/mesh')).gate('G6');
  assert.equal(g6.status, 'SKIPPED');
  assert.match(g6.detail, /0 of 1 BOM lines/);
});

// Routes for joint cards, locked checks, reviews, flat patterns and build123d parts, on a real server.
// Trials are in design-trials-api.test.mjs, the MCP tools in design-mcp.test.mjs.
import assert from 'node:assert/strict';
import { access, readFile, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CHECKS, PROJECT, boxStl, card, startProject, stlOf } from './fixtures/design-server.mjs';
import { plateTris } from './fixtures/plates.mjs';

// Setup must not find a Python here: it would really install build123d.
const NO_PROGRAMS = { PATH: path.join(os.tmpdir(), 'cad-ide-no-programs'), Path: path.join(os.tmpdir(), 'cad-ide-no-programs') };
const exists = (file) => access(file).then(() => true, () => false);
const LIB_B123D = path.resolve(fileURLToPath(new URL('../lib/b123d', import.meta.url)));

test('cards: list, save, approve, withdraw, and what each refuses', async (t) => {
  const p = await startProject(t);
  const cards = async () => (await p.get('/api/design/cards')).body;
  let list = await cards();
  assert.deepEqual(list.cards.map((c) => [c.card.id, c.state, c.missing]), [['base-lid', 'draft', []]]);
  assert.deepEqual(list.cards[0].pairs.map(({ a, b }) => [a, b]), [['base', 'lid']]);
  assert.deepEqual([list.errors, list.approvals, list.approvalProblem, list.disputed], [[], {}, null, []]);
  assert.equal(list.mating.status, 'skipped');
  assert.ok(list.mating.reason, 'without electrical cards there is nothing to compare, and it says so');
  const { hash } = list.cards[0];

  for (const [body, status, code] of [
    [{ id: 'base-lid' }, 400, undefined], // which version was on screen?
    [{ id: 'base-lid', expectedHash: 'f'.repeat(64) }, 409, 'CARD_CHANGED'],
    [{ id: 'nope', expectedHash: hash }, 404, 'NOT_FOUND'],
    [{ id: '../base-lid', expectedHash: hash }, 400, undefined],
    ['{', 400, undefined],
    ['null', 400, undefined],
  ]) {
    const r = await p.post('/api/design/cards/approve', body);
    assert.deepEqual([r.status, code && r.body.code], [status, code], JSON.stringify(body));
    assert.ok(r.body.error);
  }
  assert.equal((await cards()).cards[0].state, 'draft');

  const approved = await p.post('/api/design/cards/approve', { id: 'base-lid', expectedHash: hash, by: 'somebody else' });
  assert.equal(approved.status, 200);
  assert.notEqual(approved.body.by, 'somebody else', 'the server says who, not the request');
  list = await cards();
  assert.equal(list.cards[0].state, 'approved');
  assert.deepEqual(list.approvals['base-lid'].parts, ['base', 'lid']);

  const bad = await p.post('/api/design/cards', { card: { ...card(), kind: 'magic' } });
  assert.deepEqual([bad.status, bad.body.code], [400, 'INVALID_CARD']);
  assert.ok(bad.body.errors.some((e) => /kind/.test(e)));
  assert.equal((await p.post('/api/design/cards', {})).status, 400);
  const saved = await p.post('/api/design/cards', { card: card({ title: 'Lid on the base' }) });
  assert.deepEqual(saved.body, { id: 'base-lid', file: 'design/cards/base-lid.json', state: 'changed' });

  assert.equal((await p.post('/api/design/cards/withdraw', { id: 'base-lid' })).status, 200);
  assert.equal((await cards()).cards[0].state, 'draft');
  assert.equal((await p.post('/api/design/cards/withdraw', { id: 'base-lid' })).status, 404);
});

test('state can only be changed by a same-origin JSON request to this computer', async (t) => {
  const p = await startProject(t);
  const { hash } = (await p.get('/api/design/cards')).body.cards[0];
  const body = { id: 'base-lid', expectedHash: hash };
  assert.equal((await p.post('/api/design/cards/approve', body, { Origin: 'https://example.com' })).status, 403);
  assert.equal((await p.post('/api/design/cards/approve', body, { 'Content-Type': 'text/plain' })).status, 403);
  for (const url of ['cards/approve', 'cards/withdraw', 'checks/lock', 'trials/accept', 'trials/reject', 'trials/build', 'log/repair']) {
    assert.equal((await p.get(`/api/design/${url}`)).status, 405, `${url} by GET`);
  }
  for (const url of ['setup', 'consent', 'build']) assert.equal((await p.get(`/api/build123d/${url}`)).status, 405, `${url} by GET`);
  assert.equal((await p.get('/api/design/nothing')).status, 404);
  assert.equal((await p.get('/api/design/cards')).body.cards[0].state, 'draft');
});

test('an approval written by hand is shown as disputed, and can be decided again', async (t) => {
  const p = await startProject(t);
  await p.agree();
  const file = path.join(p.root, '.cad-ide', 'design', 'approvals.json');
  const data = JSON.parse(await readFile(file, 'utf8'));
  data.approvals['base-lid'].by = 'nobody';
  await writeFile(file, JSON.stringify(data));
  const list = (await p.get('/api/design/cards')).body;
  assert.equal(list.cards[0].state, 'unverified');
  assert.match(list.approvalProblem, /base-lid/);
  assert.deepEqual(list.disputed, [{ id: 'base-lid', parts: ['base', 'lid'] }]);
  assert.equal((await p.post('/api/design/cards/approve', { id: 'base-lid', expectedHash: list.cards[0].hash })).status, 200);
  assert.deepEqual((await p.get('/api/design/cards')).body.disputed, []);
});

test('an interrupted log line is shown whole, and repaired only by the person who saw it', async (t) => {
  const p = await startProject(t);
  await p.agree();
  const head = path.join(p.root, '.cad-ide', 'design', 'log.head.json');
  const before = await readFile(head, 'utf8');
  await p.post('/api/design/cards/withdraw', { id: 'base-lid' });
  await writeFile(head, before); // as if the IDE stopped between the two writes
  const { log } = (await p.get('/api/design/checks')).body;
  assert.equal(log.ok, false);
  assert.equal(log.interrupted.event.type, 'card.withdrawn');
  assert.equal(log.interrupted.event.cardId, 'base-lid');
  assert.equal((await p.post('/api/design/log/repair', {})).status, 400);
  assert.notEqual((await p.post('/api/design/log/repair', { sha256: 'a'.repeat(64) })).status, 200);
  assert.equal((await p.post('/api/design/log/repair', { sha256: log.interrupted.sha256 })).status, 200);
  assert.equal((await p.get('/api/design/checks')).body.log.ok, true);
});

test('sections: both real parts, one section for each pair of a card', async (t) => {
  const p = await startProject(t, {
    ...PROJECT,
    'mesh/base-left.stl': boxStl([0, -40, 0], [40, 0, 10]),
    'design/cards/base-lid.json': card({ appliesTo: [{ a: 'base-left', b: 'lid-left', mirror: 'y' }] }),
    'design/cards/plug.json': {
      schema: 1, id: 'plug', kind: 'electrical', title: 'Fan plug', a: { part: 'base', ref: 'J1' }, b: { part: 'lid', ref: 'J2' },
      pins: [{ aPin: '1', bPin: '1', net: 'FAN', currentA: 0.1, ratedA: 1 }], voltageV: 12, orientation: 'Keyed',
    },
  });
  const first = (await p.get('/api/design/section?card=base-lid')).body;
  assert.deepEqual([first.a.loops.length, first.a.open, first.b.loops.length], [1, 0, 1]);
  const xs = first.a.loops[0].map((q) => q[0]);
  assert.equal(Math.max(...xs) - Math.min(...xs), 40);
  const second = (await p.get('/api/design/section?card=base-lid&pair=1')).body;
  assert.equal(second.a.loops.length, 1, 'the plane was mirrored');
  assert.match(second.b.reason, /lid-left/, 'a part that is not there says so');
  const listed = (await p.get('/api/design/cards')).body.cards.find((c) => c.card.id === 'base-lid');
  assert.deepEqual(listed.missing.map((m) => m.part), ['lid-left']);
  assert.equal((await p.get('/api/design/section?card=nope')).status, 404);
  assert.equal((await p.get('/api/design/section?card=base-lid&pair=7')).status, 400);
  assert.equal((await p.get('/api/design/section?card=plug')).status, 400);
});

test('checks: nothing passes before the lock, the lock names what was shown, later edits change nothing', async (t) => {
  const p = await startProject(t);
  const checks = async () => (await p.get('/api/design/checks')).body;
  let now = await checks();
  assert.equal(now.lockState.state, 'none');
  assert.deepEqual(now.results.map((r) => r.status), ['skipped']);
  assert.deepEqual(now.projectChecks, CHECKS);
  const seen = now.lockState.projectSha256;
  assert.equal((await p.post('/api/design/checks/lock', {})).status, 400);
  await p.put({ 'design/checks.json': { schema: 1, checks: [{ ...CHECKS[0], limit: 500 }, CHECKS[1]] } });
  assert.equal((await p.post('/api/design/checks/lock', { expectSha256: seen })).status, 409);
  await p.put({ 'design/checks.json': PROJECT['design/checks.json'] });
  const locked = await p.post('/api/design/checks/lock', { expectSha256: seen, by: 'somebody else' });
  assert.equal(locked.status, 200);
  assert.notEqual(locked.body.by, 'somebody else');
  now = await checks();
  assert.deepEqual(now.results.map((r) => [r.id, r.status, r.value]), [['lid-mass', 'pass', 21.6], ['gap', 'pass', 1]]);
  await p.put({ 'design/checks.json': { schema: 1, checks: [{ ...CHECKS[0], limit: 1 }] } });
  now = await checks();
  assert.equal(now.lockState.state, 'pending');
  assert.deepEqual(now.results.map((r) => r.status), ['pass', 'pass'], 'still judged by the lock');
});

test('metrics: measured by the IDE, and null with a reason when they cannot be', async (t) => {
  const p = await startProject(t, {
    ...PROJECT,
    'mesh/cover.stl': boxStl([100, 0, 0], [110, 10, 10]),
    'mesh/leaky.stl': boxStl([200, 0, 0], [210, 10, 10], 1),
    'mesh/robot.kinematics.json': {
      type: 'robot-tree', version: 1, name: 'arm',
      links: [{ id: 'base', parts: ['base'], massKg: 5, comMm: [0, 0, 0] }, { id: 'arm', parts: ['lid'], massKg: 1, comMm: [100, 0, 0] }, { id: 'tip', parts: ['cover'], massKg: 0.1, comMm: [10, 0, 0] }],
      joints: [
        { id: 'lift', type: 'revolute', parent: 'base', child: 'arm', origin: { xyzMm: [0, 0, 0] }, axis: [0, 1, 0], limits: { lower: -1, upper: 1, continuousTorqueNm: 2 } },
        { id: 'wrist', type: 'revolute', parent: 'arm', child: 'tip', origin: { xyzMm: [200, 0, 0] }, axis: [0, 1, 0], limits: { lower: -1, upper: 1 } },
      ],
    },
  });
  const { metrics } = (await p.get('/api/design/metrics')).body;
  assert.deepEqual([metrics['base.massG'].value, metrics['base.massG'].unit], [43.2, 'g']);
  assert.deepEqual(['X', 'Y', 'Z'].map((a) => metrics[`lid.size${a}Mm`].value), [40, 40, 5]);
  assert.equal(metrics['cover.massG'].value, null);
  assert.match(metrics['cover.massG'].reason, /material/, 'the default material is a guess');
  assert.equal(metrics['leaky.massG'].value, null);
  assert.ok(metrics['leaky.openEdges'].value > 0);
  assert.ok(metrics['joint.lift.torqueNm'].value > 1);
  assert.ok(metrics['joint.lift.torqueMarginNm'].value > 0 && metrics['joint.lift.torqueMarginNm'].value < 1);
  assert.equal(metrics['joint.wrist.torqueMarginNm'].value, null, 'a joint without a limit is unknown');
  assert.match(metrics['joint.wrist.torqueMarginNm'].reason, /limit/);
  assert.equal(metrics['cards.matingFailures'].value, null, 'no electrical cards were compared');
  assert.equal(metrics['card.base-lid.minClearanceMm'].value, 0.01);
  for (const m of Object.values(metrics)) assert.ok(m.value !== null || m.reason, 'no silent gaps');
});

test('reviews: packet, findings, decisions and the check that follows', async (t) => {
  const p = await startProject(t);
  await p.agree();
  assert.equal((await p.post('/api/design/reviews/packet', { role: 'poet' })).status, 400);
  const { body: packet } = await p.post('/api/design/reviews/packet', { role: 'physics' });
  assert.match(packet.brief, /A box with a lid/);
  assert.ok(packet.files.some((f) => f.path === 'mesh/lid.stl'));
  assert.deepEqual(packet.results.map((r) => r.status), ['pass', 'pass'], 'the reviewer sees measured results');

  const finding = { id: 'F1', severity: 'fail', rule: 'fit', partIds: ['lid'], message: 'The lid rattles', measured: 0.4, limit: 0.1, unit: 'mm' };
  assert.equal((await p.post('/api/design/findings', { role: 'physics', findings: [{ message: 'looks thin' }] })).status, 400);
  assert.equal((await p.post('/api/design/findings', { role: 'physics', findings: [finding] })).status, 200);
  assert.equal((await p.post('/api/design/findings/resolve', { id: 'F1', status: 'dismissed' })).status, 400);
  assert.equal((await p.post('/api/design/findings/resolve', { id: 'F9', status: 'reproduced' })).status, 404);
  const check = { id: 'rattle', metric: 'card.base-lid.maxClearanceMm', op: '<=', limit: 0.1, unit: 'mm', why: 'F1' };
  assert.equal((await p.post('/api/design/findings/propose-check', { id: 'F1', check })).status, 400, 'not confirmed yet');
  assert.equal((await p.post('/api/design/findings/resolve', { id: 'F1', status: 'reproduced' })).status, 200);
  assert.equal((await p.post('/api/design/findings/propose-check', { id: 'F1', check })).status, 200);
  const { findings } = (await p.get('/api/design/findings')).body;
  assert.deepEqual([findings[0].status, findings[0].proposedCheck], ['reproduced', check]);
  assert.equal((await p.get('/api/design/checks')).body.lockState.state, 'pending');
});

// A plate with a hole that is too small to cut.
const SHEET = {
  schema: 1, name: 'tray', material: '5052-H32', thicknessMm: 2.286, bendRadiusMm: null, kFactor: null,
  flat: {
    widthMm: 100, heightMm: 50, outline: [[0, 0], [100, 0], [100, 50], [0, 50]], cutouts: [], holes: [{ id: 'h1', x: 50, y: 25, diaMm: 0.4 }],
    bends: [], flanges: [],
  },
  dxfFile: 'tray.dxf', stepFile: 'tray.step', source: 'parts/tray_part.py',
};

test('flat patterns: a fresh sheet file is judged, served and counted in gate G6; an old one is not used', async (t) => {
  const p = await startProject(t, {
    ...PROJECT,
    'mesh/tray.stl': stlOf(plateTris([[300, 0], [400, 0], [400, 50], [300, 50]], [{ x: 350, y: 25, d: 0.4 }], 0, 2.286)), 'mesh/tray.sheet.json': SHEET, 'mesh/tray.dxf': '0\nEOF\n',
    'mesh/manifest.json': { parts: [{ name: 'tray', file: 'tray.stl', material: '5052-H32', process: 'sheet' }] },
  });
  const url = (part) => `/api/sheet?model=mesh&part=${encodeURIComponent(part)}`;
  const { body } = await p.get(url('tray.stl'));
  assert.equal(body.sheet.name, 'tray');
  assert.equal(body.status, 'fail');
  assert.ok(body.findings.some((f) => f.rule === 'min-hole'));
  assert.ok(body.shop.source && body.shop.readOn);
  assert.equal((await p.get(url('tray'))).body.status, 'fail', 'by name as well');
  const dxf = await p.get('/api/sheet/dxf?model=mesh&part=tray.stl');
  assert.deepEqual([dxf.status, dxf.body], [200, '0\nEOF\n']);
  assert.equal((await p.get('/api/sheet/dxf?model=mesh&part=base.stl')).status, 404);
  assert.equal((await p.get(url('ghost'))).status, 404);
  const none = (await p.get(url('base.stl'))).body;
  assert.equal(none.sheet, null);
  assert.equal(none.canUnfold, false);
  assert.match(none.reason, /STEP/);

  const g6 = async () => (await p.post('/api/gates/run', { model: 'mesh', gates: ['G6'] })).body.result.gates.find((g) => g.id === 'G6');
  const failed = await g6();
  assert.equal(failed.status, 'FAIL');
  assert.match(JSON.stringify(failed), /[Hh]ole/);

  const old = new Date(Date.now() - 60_000);
  await utimes(path.join(p.root, 'mesh/tray.sheet.json'), old, old);
  const stale = (await p.get(url('tray.stl'))).body;
  assert.equal(stale.sheet, null);
  assert.match(stale.reason, /older/);
  const { metrics } = (await p.get('/api/design/metrics')).body;
  assert.equal(metrics['tray.sheetFailures'].value, null);
  assert.equal((await p.get('/api/gates?model=mesh')).body.fresh, false, 'the old verdict no longer counts');
  const unknown = await g6();
  assert.notEqual(unknown.status, 'PASS', 'a sheet part without a flat pattern is not checked');
});

test('build123d: starting a part, and nothing from the project runs without consent', async (t) => {
  const p = await startProject(t);
  const marker = path.join(p.sandbox, 'it-ran');
  await p.put({
    'tools/python.cjs': `require('fs').writeFileSync(${JSON.stringify(marker)}, '')`,
    'cad-ide.json': { build123d: { python: [process.execPath, path.join(p.root, 'tools/python.cjs')] } },
  });
  const info = (await p.get('/api/build123d')).body;
  assert.equal(info.env.ok, false);
  assert.equal(info.env.needsApproval, true);
  assert.equal(info.env.projectPython[0], process.execPath, 'the command is shown');
  assert.equal(await exists(marker), false, 'it was not run');
  assert.deepEqual(info.kinds, ['plate', 'bracket', 'channel']);
  assert.ok(info.materials.find((m) => m.material === '5052-H32').thicknessesMm.length > 3);

  const spec = { name: 'tray', kind: 'channel', material: '5052-H32', thicknessMm: 2.286 };
  assert.deepEqual((await p.post('/api/build123d/parts', spec)).body, { file: 'parts/tray_part.py' });
  for (const bad of [spec, { ...spec, name: '../x' }, { ...spec, name: 'b', kind: 'gear' }, { ...spec, name: 'b', material: 'cheese' }, {}]) {
    assert.equal((await p.post('/api/build123d/parts', bad)).status, 400, JSON.stringify(bad));
  }
  assert.deepEqual((await p.get('/api/build123d')).body.parts.map((x) => [x.name, x.file, x.state]), [['tray', 'parts/tray_part.py', 'not built']]);
  assert.equal((await p.post('/api/build123d/build', { part: 'nope' })).status, 404);
  assert.equal((await p.post('/api/build123d/build', { part: '../../x' })).status, 404);
  const build = await p.post('/api/build123d/build', { part: 'tray' });
  assert.deepEqual([build.status, build.body.code], [409, 'NO_BUILD123D']);

  assert.equal((await p.post('/api/build123d/consent', { command: ['other'] })).status, 409, 'consent is for the command that was shown');
  assert.equal(await exists(marker), false);
  assert.equal((await p.post('/api/build123d/consent', { command: info.env.projectPython })).status, 200);
  assert.equal(await exists(marker), true, 'now it was');
});

test('build123d setup starts only on request and reports why it stopped', async (t) => {
  const p = await startProject(t, PROJECT, { env: NO_PROGRAMS, git: false });
  assert.equal((await p.get('/api/build123d')).body.setup, null);
  assert.equal(await exists(path.join(p.home, '.cad-ide')), false);
  assert.equal((await p.post('/api/build123d/setup')).status, 202);
  let setup;
  do { await new Promise((r) => setTimeout(r, 100)); ({ setup } = (await p.get('/api/build123d')).body); } while (setup.running);
  assert.equal(setup.result.ok, false);
  assert.match(setup.result.reason, /Python/);
});

test('project builds find the IDE\'s build123d helper', async (t) => {
  const p = await startProject(t, {
    ...PROJECT, 'cad-ide.json': { build: { command: [process.execPath, '-e', 'console.log("PP=" + process.env.PYTHONPATH)'], env: { PYTHONPATH: 'mine' } } },
  });
  assert.equal((await p.post('/api/build', { mode: 'fast' })).status, 202);
  let status;
  do { await new Promise((r) => setTimeout(r, 100)); status = (await p.get('/api/build/status')).body; } while (status.running || !status.last?.finishedAt);
  const line = JSON.stringify(status).match(/PP=([^"]*)"/)[1].replaceAll('\\\\', '\\');
  assert.deepEqual(line.split(path.delimiter), [LIB_B123D, 'mine']);
});

const PYTHON = process.env.CAD_IDE_B123D_PYTHON;
test('build123d for real: create, build, flat pattern, DXF; then unfold a plain STEP file', {
  skip: PYTHON ? false : 'CAD_IDE_B123D_PYTHON is not set to a Python that has build123d', timeout: 300_000,
}, async (t) => {
  const p = await startProject(t, { ...PROJECT, 'mesh/clip.stl': boxStl([500, 0, 0], [510, 10, 10]) }, { env: { CAD_IDE_B123D_PYTHON: PYTHON } });
  assert.equal((await p.get('/api/build123d')).body.env.ok, true);
  await p.post('/api/build123d/parts', { name: 'tray', kind: 'channel', material: '5052-H32', thicknessMm: 2.286 });
  const built = await p.post('/api/build123d/build', { part: 'tray' });
  assert.equal(built.body.ok, true, built.body.output);
  assert.equal((await p.get('/api/build123d')).body.parts[0].state, 'built');
  const { body } = await p.get('/api/sheet?model=parts/out&part=tray.stl');
  assert.equal(body.status, 'pass', JSON.stringify(body.findings));
  assert.equal(body.sheet.flat.bends.length, 2);
  assert.match((await p.get('/api/sheet/dxf?model=parts/out&part=tray.stl')).body, /bend_up/);
  const { metrics } = (await p.get('/api/design/metrics')).body;
  assert.equal(metrics['tray.sheetFailures'].value, 0);
  assert.ok(metrics['tray.massG'].value > 10, 'the script names the material');

  // A STEP file from elsewhere, with no sheet file beside it. The material must be given by the project.
  await writeFile(path.join(p.root, 'mesh/clip.step'), await readFile(path.join(p.root, 'parts/out/tray.step')));
  const ask = '/api/sheet?model=mesh&part=clip.stl';
  assert.equal((await p.get(ask)).body.canUnfold, false);
  assert.match((await p.get(ask)).body.reason, /material/i);
  assert.equal((await p.post('/api/sheet/unfold', { model: 'mesh', part: 'clip.stl' })).status, 409);
  await p.put({ 'mesh/manifest.json': { parts: [{ name: 'clip', file: 'clip.stl', material: '5052-H32' }] } });
  await p.get('/api/model?id=mesh');
  assert.equal((await p.get(ask)).body.canUnfold, true);
  // The mesh is still a plain block, so what the STEP file says is not about it.
  const other = (await p.post('/api/sheet/unfold', { model: 'mesh', part: 'clip.stl' })).body;
  assert.deepEqual([other.status, other.findings], ['skipped', []]);
  assert.match(other.reason, /does not belong to this mesh/);
  await writeFile(path.join(p.root, 'mesh/clip.stl'), await readFile(path.join(p.root, 'parts/out/tray.stl')));
  await p.get('/api/model?id=mesh');
  const unfolded = await p.post('/api/sheet/unfold', { model: 'mesh', part: 'clip.stl' });
  assert.equal(unfolded.status, 200, JSON.stringify(unfolded.body));
  assert.deepEqual([unfolded.body.sheet.name, unfolded.body.sheet.flat.bends.length, unfolded.body.status], ['clip', 2, 'pass']);
  assert.equal(unfolded.body.sheet.kFactor, body.sheet.kFactor, 'the K-factor is the shop\'s');
  assert.equal((await p.get(ask)).body.status, 'pass', 'kept for this file');
  assert.equal(await exists(path.join(p.root, 'mesh/clip.sheet.json')), false, 'nothing is written into the project');

  await p.put({ 'parts/tray_part.py': 'raise SystemExit("no luck today")\n' });
  const broken = await p.post('/api/build123d/build', { part: 'tray' });
  assert.equal(broken.body.ok, false);
  assert.match(broken.body.output, /no luck today/);
});

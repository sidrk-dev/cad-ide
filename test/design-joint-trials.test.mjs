// Trials held against the cards on the solids: shared holes, dimensions, allowed overlaps, boards that are
// not in the model, new parts, and overlaps in every model.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { boxStl, card, put, score as scoreOf, start, startProject, stlOf } from './fixtures/design-server.mjs';
import { CORNERS, LIGHTER_KNOB, cornerPlate, holesAt, knobTrial, mass, plateProject, plateTris, rect, smallKnob } from './fixtures/plates.mjs';

const base = (places = CORNERS, d = 3.3) => plateTris(rect(120, 80), holesAt(places, d), 0, 9);
const M4 = { name: 'M4 screws', count: 4, aDiameterMm: 3.3, bDiameterMm: 4.5, positionTolMm: 0.2, screwMm: 4, screwInto: 'a' };
const deck = (over = {}) => card({ id: 'base-plate', title: 'Plate on base', a: { part: 'base' }, b: { part: 'plate' }, holes: [M4], ...over });
const project = (more = {}) => plateProject(cornerPlate(), { 'mesh/base.stl': stlOf(base()), 'design/cards/base-plate.json': deck(), ...more });
const shifted = CORNERS.map(([x, y]) => [x + 3, y]);
const again = async ({ p, trial }, files) => {
  await put(trial.projectDir, files);
  p.commit(trial.worktreePath, 'more');
  return scoreOf(p, trial.id);
};

test('the holes of one part move without the other: refused until both move', async (t) => {
  const run = await knobTrial(t, project(), { 'mesh/plate.stl': stlOf(cornerPlate({ corners: shifted })) });
  assert.equal(run.score.accept, false);
  assert.match(run.score.reasons.join('\n'), /Joint card base-plate blocks base and plate: M4 screws: the hole of base at \(-50, -30, 4\.5\) is 3 mm from the nearest one of plate/);
  const both = await again(run, { 'mesh/base.stl': stlOf(base(shifted)) });
  assert.equal(both.accept, true, both.reasons.join());
  assert.match(both.summary.acknowledge.find((a) => a.id === 'joint:base-plate').words, /^Joint base-plate: base: 4 holes of 3\.3 mm moved by 3 mm \(3, 0, 0\), from \(-50, -30, 4\.5\)/);
});

test('the card on screen has the values of the model beside its own', async (t) => {
  const face = { name: 'Top of the base', value: 11.45, unit: 'mm', owner: 'a', measure: { kind: 'distance', side: 'a', from: [0, 0, 20], toward: [0, 0, -1] } };
  const { p, score } = await knobTrial(t, project({ 'design/cards/base-plate.json': deck({ shared: [face] }) }), {});
  assert.equal(score.accept, true, 'a trial of another part is not held up by it');
  const { body } = await p.get('/api/design/joint?card=base-plate');
  assert.deepEqual([body.holesStated, body.planned], [true, null]);
  assert.deepEqual(body.rows.map((r) => [r.what, r.status]), [['holes', 'pass'], ['fit', 'open'], ['shared', 'fail']]);
  assert.deepEqual([body.rows[2].card, body.rows[2].model], ['11.45 mm', '11 mm']);
  assert.equal((await p.get('/api/design/joint?card=base-knob')).body.holesStated, false, 'a card without a hole pattern says so');

  const run = { p, trial: await start(p, { ...LIGHTER_KNOB, title: 'Thicker plate' }) };
  const thick = { 'mesh/knob.stl': smallKnob(), 'mesh/plate.stl': stlOf(cornerPlate({ z1: 17 })) };
  assert.match((await again(run, thick)).reasons.join('\n'), /Top of the base: the card says 11\.45 mm and the model has 11 mm/);
  await p.post('/api/design/trials/reject', { id: run.trial.id, reason: 'the card is ahead' });
  await p.put({ 'design/cards/base-plate.json': deck({ shared: [face], planned: 'The base gets thinner next' }) });
  p.commit(p.repo, 'planned');
  await p.agree();
  const next = { p, trial: await start(p, { ...LIGHTER_KNOB, title: 'Thicker plate' }) };
  const planned = await again(next, thick);
  assert.equal(planned.accept, true, planned.reasons.join());
  assert.match(planned.summary.acknowledge[0].words, /not as on the card: Top of the base, the card says 11\.45 mm and the model has 11 mm \(planned\)/);
});

test('an approved card of a board that no model has blocks only trials of its own parts', async (t) => {
  const tiny = await readFile(new URL('./fixtures/design/tiny.kicad_pcb', import.meta.url), 'utf8');
  const plug = {
    schema: 1, id: 'plug', kind: 'electrical', title: 'Tiny to sensor', a: { part: 'tiny', ref: 'J1' }, b: { part: 'sensor', ref: 'P1' },
    pins: [{ aPin: '1', bPin: '1', net: 'ONE', currentA: 1, ratedA: 2 }], voltageV: 12, orientation: 'Pin 1 at the notch.',
  };
  const run = await knobTrial(t, project({ 'design/cards/plug.json': plug, 'pcb/tiny.kicad_pcb': tiny }), { 'notes.txt': 'an unrelated file\n' });
  assert.equal(run.score.accept, true, run.score.reasons.join());
  const board = { 'pcb/tiny.kicad_pcb': tiny.replace('(start 8 10)', '(start 8 10.5)') };
  assert.match((await again(run, board)).reasons.join('\n'), /names the part "sensor", which is not in the model/);
  const config = JSON.parse(await readFile(new URL('cad-ide.json', `file:///${run.p.root}/`), 'utf8'));
  await run.p.put({ 'cad-ide.json': { ...config, design: { notInModel: ['sensor'] } } });
  const listed = await scoreOf(run.p, run.trial.id);
  assert.doesNotMatch(listed.reasons.join('\n'), /sensor/);
});

test('overlaps are named, and only an approved card with a limit allows one', async (t) => {
  const rod = (d) => stlOf(plateTris(Array.from({ length: 48 }, (_, i) => [-50 + (d / 2) * Math.cos((i * Math.PI) / 24), -30 + (d / 2) * Math.sin((i * Math.PI) / 24)]), [], 1, 20));
  const thread = card({ id: 'screw', title: 'Screw in base', a: { part: 'base' }, b: { part: 'screw' }, fits: [{ feature: 'thread', nominalMm: 60, aTolMm: [0, 1], bTolMm: [0, 1] }], overlap: { maxDepthMm: 0.4, why: 'The screw is drawn without its thread' } });
  const p = await startProject(t, project({ 'mesh/screw.stl': rod(4), 'design/cards/screw.json': thread, 'jig/one.stl': boxStl([0, 0, 0], [10, 10, 10]), 'jig/two.stl': boxStl([20, 0, 0], [30, 10, 10]) }));
  const hits = async () => (await p.get('/api/design/metrics')).body.metrics['geometry.interferences'];
  const before = await hits();
  assert.deepEqual([before.value, before.pairs.map((x) => [x.a, x.b, x.allowed])], [1, [['base', 'screw', false]]], 'a card that nobody approved allows nothing');
  assert.ok(Math.abs(before.pairs[0].depthMm - 0.35) < 0.03);
  await p.agree();
  const allowed = await hits();
  assert.deepEqual([allowed.value, allowed.pairs[0].allowed, allowed.pairs[0].why], [0, true, 'The screw is drawn without its thread']);
  assert.match(allowed.source, /mesh.*jig|jig.*mesh/, 'every model is covered');

  const run = { p, trial: await start(p, LIGHTER_KNOB) };
  const thick = await again(run, { 'mesh/knob.stl': smallKnob(), 'mesh/screw.stl': rod(5) });
  assert.match(thick.reasons.join('\n'), /Check hits passed before and is now fail \(base and screw in mesh, about 0\.8\d? mm deep \(card screw allows 0\.4 mm\); plate and screw in mesh, about 0\.2\d mm deep/);
  assert.equal(thick.summary.overlaps.before[0].allowed, true);
  const jig = await again(run, { 'mesh/screw.stl': rod(4), 'jig/two.stl': boxStl([8, 0, 0], [18, 10, 10]) });
  assert.match(jig.reasons.join('\n'), /one and two, about \d/);
});

test('a new part can be the goal of a trial', async (t) => {
  const files = project();
  files['design/checks.json'].checks.push(mass('bracket', 50));
  const p = await startProject(t, files);
  await p.agree();
  const goal = { title: 'A bracket', goal: { metric: 'bracket.massG', direction: 'exists' }, mayWorsen: [] };
  assert.equal((await p.post('/api/design/trials', { ...goal, goal: { metric: 'knob.massG', direction: 'exists' } })).status, 400, 'it is there already');
  const run = { p, trial: await start(p, goal) };
  assert.match((await again(run, { 'notes.md': 'nothing yet\n' })).reasons.join('\n'), /Goal missed: bracket is not there/);
  assert.match((await again(run, { 'mesh/bracket.stl': boxStl([300, 0, 0], [340, 40, 40]) })).reasons.join('\n'), /bracket-mass fails|bracket-mass is fail/);
  const good = await again(run, { 'mesh/bracket.stl': boxStl([300, 0, 0], [320, 20, 20]) });
  assert.equal(good.accept, true, good.reasons.join());
  assert.deepEqual(good.summary.acknowledge.map((a) => a.id), ['new:bracket']);
  assert.equal((await p.accept(run.trial.id, good)).status, 200);
});

test('decisions are recorded under a name that the person chose', async (t) => {
  const p = await startProject(t);
  assert.deepEqual((await p.get('/api/design/person')).body, { name: 'Test', from: 'git' });
  assert.equal((await p.post('/api/design/person', { name: 'x'.repeat(200) })).status, 400);
  assert.deepEqual((await p.post('/api/design/person', { name: 'Reviewer One' })).body, { name: 'Reviewer One', from: 'app' });
  await p.agree();
  assert.match(await readFile(new URL('.cad-ide/design/log.jsonl', `file:///${p.root}/`), 'utf8'), /"by":"Reviewer One"/);
});

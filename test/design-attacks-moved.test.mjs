// What could be compared when a trial started must still be compared at its end: a part that moves to
// another folder, model, name or format does not leave its card, hole, gap and overlap checks behind.
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { groupsOf, lostPairs } from '../lib/design/coverage.mjs';
import { boxStl, card, put, score as scoreOf, start, startProject, stlOf } from './fixtures/design-server.mjs';
import { CORNERS, LIGHTER_KNOB, cornerPlate, holesAt, knobTrial, mass, moved, plateProject, plateTris, rect, smallKnob } from './fixtures/plates.mjs';

const M4 = { name: 'M4 screws', count: 4, aDiameterMm: 3.3, bDiameterMm: 4.5, positionTolMm: 0.2, screwMm: 4, screwInto: 'a' };
const base = (z1 = 9) => stlOf(plateTris(rect(120, 80), holesAt(CORNERS, 3.3), 0, z1));
const project = (more = {}) => plateProject(cornerPlate(), {
  'mesh/base.stl': base(),
  'design/cards/base-plate.json': card({ id: 'base-plate', title: 'Plate on base', a: { part: 'base' }, b: { part: 'plate' }, holes: [M4] }),
  ...more,
});
const uncarded = (more = {}) => { const files = project(more); delete files['design/cards/base-plate.json']; return files; };
const shifted = stlOf(cornerPlate({ corners: CORNERS.map(([x, y]) => [x + 3, y]), z0: 6, z1: 12 }));
/** Commit these files on top of the trial; null deletes. */
async function next({ p, trial }, files) {
  for (const [name, data] of Object.entries(files)) if (data === null) await rm(path.join(trial.projectDir, name));
  await put(trial.projectDir, Object.fromEntries(Object.entries(files).filter(([, data]) => data !== null)));
  p.commit(trial.worktreePath, 'more');
  return scoreOf(p, trial.id);
}
async function assertRefused({ p, trial }, score, pattern, label) {
  assert.equal(score.accept, false, label);
  assert.match(score.reasons.join('\n'), pattern, label);
  assert.equal((await p.accept(trial.id, score)).status, 409, label);
}
const PAIR = /plate was compared with base, knob at the start of this trial and is not now: plate is in parts\/out and they are in mesh\. Two models do not share a position\. Keep plate in mesh\. Folders are moved in the main project, not in a trial/;

test('a carded plate with holes 3 mm off and 3 mm in the base goes to the folder of the part scripts', async (t) => {
  const run = await knobTrial(t, project(), { 'mesh/plate.stl': shifted });
  await assertRefused(run, run.score, /M4 screws: the hole of base/, 'in place');
  const gone = await next(run, { 'mesh/plate.stl': null, 'parts/out/plate.stl': shifted });
  await assertRefused(run, gone, PAIR, 'moved');
  assert.match(gone.reasons.join('\n'), /Joint card base-plate blocks base and plate: M4 screws was checked at the start and is not now/);
  // A pair belongs to its model, so all of them together may not go elsewhere either.
  const both = await next(run, { 'mesh/base.stl': null, 'parts/out/base.stl': base(), 'mesh/knob.stl': null, 'parts/out/knob.stl': smallKnob() });
  await assertRefused(run, both, /base, knob, plate were compared with each other in mesh at the start of this trial and are not now: base, knob, plate are in parts\/out and not in mesh/, 'the model that the trial started with is gone');
});

test('an uncarded plate leaves the model, and the base grows into it: refused with the pair', async (t) => {
  const files = uncarded();
  files['design/checks.json'].checks.push({ id: 'gap', metric: 'geometry.minClearanceMm', op: '>=', limit: 0.5, unit: 'mm', why: 'Paint needs room' });
  const run = await knobTrial(t, files, { 'mesh/base.stl': base(14) });
  await assertRefused(run, run.score, /base and plate, about/, 'in place');
  const { p, trial } = run;
  await assertRefused(run, await next(run, { 'mesh/plate.stl': null, 'plates_v2/plate.stl': stlOf(cornerPlate()) }), /plate was compared with base, knob .* plate is in plates_v2 and they are in mesh/, 'moved');
  for (const [label, more, why] of [
    ['another format', { 'plates_v2/plate.stl': null, 'mesh/plate.obj': 'v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n' }, /plate was compared with base, knob .* plate is mesh\/plate\.obj, and only STL meshes can be compared/],
    ['another name in another folder', { 'mesh/plate.obj': null, 'plates_v2/deck.stl': stlOf(cornerPlate()) }, /plate was compared with base.* is gone, and plates_v2\/deck\.stl .*not compared with them/],
    ['a STEP file', { 'plates_v2/deck.stl': null, 'plates_v2/deck.step': 'ISO-10303-21;\nEND-ISO-10303-21;\n' }, /is gone, and plates_v2\/deck\.step .*not compared with them/],
    ['only the copy for the printer', { 'plates_v2/deck.step': null, 'stl/plate.stl': stlOf(cornerPlate()) }, /is gone, and stl\/plate\.stl .*not compared with them/],
    ['a good copy in a second model', { 'stl/plate.stl': null, 'mesh/plate.stl': stlOf(cornerPlate({ z0: 5, z1: 11 })), 'aa/plate.stl': stlOf(cornerPlate()), 'aa/base.stl': base() }, /Two different files are called/],
  ]) await assertRefused(run, await next(run, more), why, label);
  assert.equal(p.git(p.repo, 'log', '--oneline', 'main').split('\n').length, 1, 'nothing was merged');
  assert.ok(trial.id);
});

test('a part that is really deleted gets a tick, and what its overlap was is said, not won', async (t) => {
  const files = uncarded({ 'mesh/pin.stl': boxStl([190, 0, 0], [201, 5, 5]) }); // 1 mm in the knob
  const p = await startProject(t, files);
  await p.agree();
  const goal = { title: 'Fewer overlaps', goal: { metric: 'geometry.interferences', direction: 'down', minDelta: 1 }, mayWorsen: [] };
  const run = { p, trial: await start(p, goal) };
  await assertRefused(run, await next(run, { 'mesh/pin.stl': null }), /geometry\.interferences went down only because pin is not compared any more/, 'the goal is not met by comparing less');
  const real = await next(run, { 'mesh/pin.stl': boxStl([190, 0, 0], [199, 5, 5]) });
  assert.equal(real.accept, true, real.reasons.join());
  await p.post('/api/design/trials/reject', { id: run.trial.id, reason: 'next' });
  const other = { p, trial: await start(p, LIGHTER_KNOB) };
  const deleted = await next(other, { 'mesh/pin.stl': null, 'mesh/knob.stl': smallKnob() });
  assert.equal(deleted.accept, true, deleted.reasons.join());
  assert.match(deleted.summary.acknowledge.find((a) => a.id === 'deleted:pin').words, /^pin is deleted, and so is its overlap with knob$/);
});

test('one file that cannot be compared does not switch the count off for the others', async (t) => {
  const files = uncarded();
  files['design/checks.json'] = { schema: 1, checks: [mass('plate')] };
  const run = await knobTrial(t, files, { 'mesh/label.obj': 'v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n' });
  await assertRefused(run, run.score, /Overlaps were counted at the start and cannot be counted now: mesh\/label\.obj cannot be compared: not an STL mesh/);
  const good = await next(run, { 'mesh/label.obj': null });
  assert.equal(good.accept, true, good.reasons.join());
  assert.deepEqual(good.summary.compared, [{ model: 'mesh', parts: ['base', 'knob', 'plate'] }], 'which parts were counted is kept with the score');
});

test('a measured fit whose shaft can no longer be found is a refusal, not a silent row', async (t) => {
  const rod = (d, z1 = 20) => stlOf(plateTris(Array.from({ length: 48 }, (_, i) => [(d / 2) * Math.cos((i * Math.PI) / 24), (d / 2) * Math.sin((i * Math.PI) / 24)]), [], 0, z1));
  const spigot = card({ id: 'spigot', title: 'Rod in plate', a: { part: 'rod' }, b: { part: 'plate' }, fits: [{ feature: 'spigot', nominalMm: 30, aTolMm: [-0.2, 0], bTolMm: [0, 0.1] }], holes: [] });
  const run = await knobTrial(t, project({ 'mesh/rod.stl': rod(29.9), 'design/cards/spigot.json': spigot }), { 'mesh/rod.stl': rod(26) });
  await assertRefused(run, run.score, /Joint card spigot blocks rod and plate: spigot was checked at the start and is not now: No bore and shaft/);
});

test('60 plates get thicker, and the one whose holes also got smaller stands first with its diameters', async (t) => {
  const more = {};
  const again = {};
  for (let i = 0; i < 60; i += 1) {
    const at = [0, (i + 1) * 100, 0];
    const last = i === 59;
    more[`mesh/part${i}.stl`] = stlOf(moved(cornerPlate(), at));
    again[`mesh/part${i}.stl`] = stlOf(moved(cornerPlate({ z1: 16.1 + i / 50, z0: last ? 9.9 : 10, d: last ? 3.3 : 4.5, corners: last ? [...CORNERS, [20, 25]] : CORNERS }), at));
  }
  const { score } = await knobTrial(t, plateProject(cornerPlate(), more), again);
  assert.equal(score.accept, true, score.reasons.join());
  const [first, second] = score.summary.acknowledge;
  assert.deepEqual([first.id, second.id], ['holes:part59', 'joint:base-knob']);
  assert.match(first.words, /4 holes of 4\.5 mm are now 3\.3 mm/, 'a diameter is never folded away');
  assert.equal(score.summary.acknowledge.filter((a) => a.kind === 'holes').length, 1, 'a longer hole of the same place and size is no hole change');
  assert.ok(score.summary.acknowledge.some((a) => a.kind === 'depth'));
});

test('many facts do not hide a narrower hole, and every mismatch of a planned card is named', async (t) => {
  const plate = plateTris(rect(124, 84), [...holesAt(CORNERS, 3.3), { x: 0, y: 0, d: 30 }, { x: 20, y: 0, d: 2 }], 10.5, 16.7);
  const { p, trial, score } = await knobTrial(t, plateProject(cornerPlate()), { 'mesh/plate.stl': stlOf(plate) });
  assert.match(score.summary.acknowledge.find((a) => a.id === 'joint:base-plate').words, /4 holes of 4\.5 mm are now 3\.3 mm.*2 mm hole at .* is new/);
  await p.post('/api/design/trials/reject', { id: trial.id, reason: 'next' });

  const shared = [1, 2, 3, 4].map((i) => ({ name: `Face ${i}`, value: 11 + i, unit: 'mm', owner: 'a', measure: { kind: 'distance', side: 'a', from: [0, 0, 20], toward: [0, 0, -1] } }));
  await p.put({ 'mesh/base.stl': base(), 'design/cards/base-plate.json': card({ id: 'base-plate', title: 'Plate on base', a: { part: 'base' }, b: { part: 'plate' }, holes: [M4], shared, planned: 'The base gets thinner' }) });
  p.commit(p.repo, 'planned');
  await p.agree();
  const run = { p, trial: await start(p, LIGHTER_KNOB) };
  const planned = await next(run, { 'mesh/knob.stl': smallKnob(), 'mesh/plate.stl': stlOf(cornerPlate({ d: 3 })) });
  const { words } = planned.summary.acknowledge.find((a) => a.id === 'joint:base-plate');
  for (const part of ['M4 screws, plate has 0 holes of 4.5 mm', 'Face 1', 'Face 2', 'Face 3', 'Face 4']) assert.ok(words.includes(part), `${part}\n${words}`);
});

test('a project whose meshes lie in its top folder takes a trial to the merge', async (t) => {
  const files = uncarded();
  files['design/checks.json'].checks.push({ id: 'gap', metric: 'geometry.minClearanceMm', op: '>=', limit: 0.5, unit: 'mm', why: 'Paint needs room' }, mass('base'));
  const flat = Object.fromEntries(Object.entries(files).map(([name, data]) => [name.replace(/^mesh\//, ''), data]));
  const p = await startProject(t, flat);
  await p.agree();
  const run = { p, trial: await start(p, LIGHTER_KNOB) };
  const score = await next(run, { 'knob.stl': smallKnob() });
  assert.equal(score.accept, true, score.reasons.join());
  assert.deepEqual(score.summary.models, { added: [], removed: [] });
  assert.equal((await p.accept(run.trial.id, score)).status, 200);
});

test('which pairs are lost, over any split of the models', () => {
  const models = (groups) => Object.entries(groups).map(([label, names]) => ({ label, kind: 'dir', snap: { parts: names.map((name) => ({ name, file: `${name}.stl`, format: 'stl', hash: name })) } }));
  const lost = (before, after, more = {}) => lostPairs({ start: groupsOf(models(before)), models: models(after), ...more });
  assert.deepEqual(lost({ m: ['a', 'b', 'c'] }, { m: ['a', 'b', 'c'] }), []);
  assert.deepEqual(lost({ m: ['a', 'b', 'c'] }, { n: ['a', 'b', 'c', 'd'] }).map((l) => l.pairs.length), [3], 'all together, in another model');
  assert.deepEqual(lost({ m: ['a', 'b'], n: ['b', 'c'] }, { m: ['a', 'b'], n: ['b', 'c'] }), []);
  assert.deepEqual(lost({ m: ['a', 'b', 'c'] }, { m: ['a', 'b'], n: ['b', 'c'] }).map((l) => l.pairs), [[['a', 'c'], ['b', 'c']]], 'b is in both, and in m nobody meets c');
  assert.deepEqual(lost({ m: ['a', 'b', 'c', 'd'] }, { m: ['a', 'b'], n: ['c', 'd'] }).flatMap((l) => l.pairs).length, 5, 'a split model: c and d are together, but not in m');
  assert.deepEqual(lost({ m: ['a', 'b', 'c'] }, { m: ['a', 'b'] }), [], 'a deleted part has its own tick');
  assert.deepEqual(lost({ m: ['a', 'b', 'c'] }, { m: ['a', 'b', 'c2'] }), [], 'a new name in the same model');
  assert.equal(lost({ m: ['a', 'b'] }, { m: ['a2'], n: ['b2'] }).length, 1, 'both have new names and new places');
  assert.deepEqual(lost({ m: ['a', 'b'] }, { m: ['a'] }, { unknown: new Set(['b']) }), [], 'a part that has to be built first has its own reason');
});

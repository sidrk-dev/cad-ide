// Other folders hold copies under the same names, for example turned for printing. What is compared there
// says nothing about the assembly: a pair is a model and two parts, never two names alone.
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { apartFrom, goneFrom, groupsOf, lostPairs } from '../lib/design/coverage.mjs';
import { homeOf, homesFrom } from '../lib/design/metrics.mjs';
import { boxStl, card, put, score as scoreOf, start, startProject, stlOf } from './fixtures/design-server.mjs';
import { LIGHTER_KNOB, cornerPlate, moved, plateProject, plateTris, rect, smallKnob } from './fixtures/plates.mjs';

const base = (z1 = 9) => stlOf(plateTris(rect(120, 80), [], 0, z1));
const plate = () => stlOf(cornerPlate());
const turned = () => stlOf(moved(cornerPlate({ z0: 0, z1: 6 }), [0, 200, 0]));
const knobCopy = (high = 20) => boxStl([200, 200, 0], [220, 220, high]);
const copies = (dir) => ({ [`${dir}/base.stl`]: base(), [`${dir}/plate.stl`]: turned(), [`${dir}/knob.stl`]: knobCopy() });
const MORE_ROOM = { title: 'More room', goal: { metric: 'geometry.minClearanceMm', direction: 'up', minDelta: 0.1 }, mayWorsen: [] };

/** Base, plate and knob in mesh, copies in `dirs`, and only the count of overlaps and the smallest gap locked. */
function project(dirs, { cards = false, more = {} } = {}) {
  const files = plateProject(cornerPlate(), { ...Object.assign({}, ...dirs.map(copies)), ...more });
  delete files['design/cards/base-knob.json'];
  if (!cards) delete files['design/cards/base-plate.json'];
  files['design/checks.json'] = { schema: 1, checks: [
    { id: 'hits', metric: 'geometry.interferences', op: '<=', limit: 0, unit: 'count', why: 'must go together' },
    { id: 'gap', metric: 'geometry.minClearanceMm', op: '>=', limit: 0.5, unit: 'mm', why: 'Paint needs room' },
  ] };
  return files;
}
async function begin(t, files, goal) {
  const p = await startProject(t, files);
  await p.agree();
  return { p, trial: await start(p, goal) };
}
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
const tickOf = (score, id) => score.summary.acknowledge.find((a) => a.id === id);
const LOST = /plate was compared with base, knob at the start of this trial and is not now: plate is/;

for (const [name, dirs, goal] of [
  ['prints, for more room', ['prints'], MORE_ROOM],
  ['the skipped print folder, for more room', ['STL'], MORE_ROOM],
  ['the skipped print folder, for a lighter knob', ['STL'], LIGHTER_KNOB],
  ['two folders, for more room', ['prints', 'spare'], MORE_ROOM],
]) {
  test(`the base grows into the plate, and the plate leaves the model; copies in ${name}`, async (t) => {
    const run = await begin(t, project(dirs), goal);
    const fat = Object.assign({ 'mesh/base.stl': base(14), 'mesh/knob.stl': smallKnob() }, ...dirs.map((d) => ({ [`${d}/base.stl`]: base(14), [`${d}/knob.stl`]: knobCopy(15) })));
    await assertRefused(run, await next(run, fat), /base and plate, about/, 'in place');
    await assertRefused(run, await next(run, { 'mesh/plate.stl': null, 'lids/plate.stl': plate() }), LOST, 'moved to a new folder');
    const gone = await next(run, { 'lids/plate.stl': null });
    await assertRefused(run, gone, dirs[0] === 'STL' ? /plate was compared with base, knob in mesh and is gone, and STL\/plate\.stl is not compared with them\. Do one of these/ : /plate is gone from mesh, and what prints( and spare)? holds under the same name does not stand in for it\. Do one of these/, 'deleted in mesh only');
    const list = dirs.map((d) => `${d}/plate.stl`).join(', ');
    assert.ok(gone.reasons.join('\n').includes(`To keep plate, put it back into mesh. To delete it, delete ${list} in this trial too. To rename it, give ${list} ${dirs.length > 1 ? 'the same new name' : 'its new name'} from mesh in this trial too. To change mesh only, reject this trial, make and commit the change in the main project, and start a new trial.`), gone.reasons.join('\n'));
    if (goal === LIGHTER_KNOB) {
      // Each of the ways out, as the refusal says it, on a base of its old size.
      const thin = { 'mesh/base.stl': base(), 'STL/base.stl': base() };
      for (const [label, files] of [['deleted in both', { 'STL/plate.stl': null }], ['renamed in both', { 'mesh/deck.stl': plate(), 'STL/deck.stl': turned() }], ['put back', { 'mesh/deck.stl': null, 'STL/deck.stl': null, 'mesh/plate.stl': plate(), 'STL/plate.stl': turned() }]]) {
        const good = await next(run, { ...thin, ...files });
        assert.equal(good.accept, true, `${label}: ${good.reasons.join()}`);
      }
    }
    if (dirs[0] === 'STL') return;
    await assertRefused(run, await next(run, { 'mesh/deck.stl': plate() }), /plate is gone from mesh/, 'renamed in mesh only');
    await assertRefused(run, await next(run, { 'mesh/deck.stl': null, 'prints/plate.stl': null, 'mesh/plate.stl': turned() }), /geometry\.minClearanceMm|went up only because/, 'the copy takes the place of the original');
  });
}

test('a part that leaves only its copies wins nothing, and a rename in both folders is no loss', async (t) => {
  const run = await begin(t, project(['prints'], { more: { 'prints/pin.stl': boxStl([215, 215, 0], [240, 220, 5]) } }), { title: 'Fewer overlaps', goal: { metric: 'geometry.interferences', direction: 'down', minDelta: 1 }, mayWorsen: [] });
  await assertRefused(run, await next(run, { 'prints/pin.stl': null }), /geometry\.interferences went down only because pin of prints is not compared any more/, 'the pin hit only a copy');
  await assertRefused(run, await next(run, { 'prints/knob.stl': null }), /knob is gone from prints, and what mesh holds .* delete mesh\/knob\.stl in this trial too/, 'and the copy that it hit');
  const good = await next(run, { 'prints/knob.stl': knobCopy(), 'prints/pin.stl': boxStl([225, 215, 0], [240, 220, 5]) });
  assert.equal(good.accept, true, good.reasons.join());
  const renamed = await next(run, { 'mesh/plate.stl': null, 'mesh/deck.stl': plate(), 'prints/plate.stl': null, 'prints/deck.stl': turned() });
  assert.equal(renamed.accept, true, renamed.reasons.join());
  assert.ok(tickOf(renamed, 'deleted:plate'));
  await assertRefused(run, await next(run, { 'prints/deck.stl': null }), /plate was compared with base, knob, pin in prints and is gone, and mesh\/deck\.stl/, 'which of the two is the assembly, only the person knows');
});

test('a card is about the parts in the models where it was checked, and stays there', async (t) => {
  // The same files twice: which of the two is meant does not matter until they differ.
  const twin = { 'zz/base.stl': base(), 'zz/plate.stl': plate(), 'zz/knob.stl': boxStl([200, 0, 0], [220, 20, 20]) };
  const run = await begin(t, project([], { cards: true, more: twin }), { title: 'More room', goal: { metric: 'card.base-plate.gapMm', direction: 'up', minDelta: 0.1 }, mayWorsen: [] });
  assert.equal(run.trial.baseline.metrics['card.base-plate.gapMm'].value, 1);
  const up = stlOf(moved(cornerPlate(), [0, 0, 1]));
  await assertRefused(run, await next(run, { 'mesh/plate.stl': up }), /mesh and zz both hold parts called base and plate, and their files differ/, 'one of the two changed');
  await assertRefused(run, await next(run, { 'mesh/plate.stl': null, 'zz/plate.stl': up }), /base and plate are not both in mesh any more/, 'a better gap in the other folder');
  const lifted = await next(run, { 'mesh/plate.stl': up });
  assert.equal(lifted.accept, true, lifted.reasons.join());
  assert.ok(tickOf(lifted, 'joint:base-plate'), 'the change of the part in the assembly is said with its joint');
});

test('a new part in a folder of its own is said not to be compared, and with whom', async (t) => {
  const run = await begin(t, project([]), LIGHTER_KNOB);
  const score = await next(run, { 'mesh/knob.stl': smallKnob(), 'extras/pin.stl': boxStl([0, 0, 2], [5, 5, 7]), 'mesh/clip.stl': boxStl([300, 0, 0], [310, 10, 10]) });
  assert.equal(score.accept, true, score.reasons.join());
  assert.match(tickOf(score, 'apart:extras').words, /^pin is new in extras and not compared with base, clip, knob(, | and )plate: overlaps are looked for inside one model only$/);
  assert.equal(tickOf(score, 'new:clip').words, 'clip is new', 'and not once more in the list of new parts');
  assert.equal((await run.p.accept(run.trial.id, { ...score, summary: { ...score.summary, acknowledge: score.summary.acknowledge.filter((a) => a.kind !== 'apart') } })).status, 409, 'it has to be ticked');
});

const models = (groups) => Object.entries(groups).map(([label, names]) => ({ label, kind: 'dir', snap: { parts: names.map((n) => { const [name, hash = name] = n.split('='); return { name, file: `${name}.stl`, format: 'stl', hash, absPath: `${label}/${name}.stl` }; }) } }));

test('which pairs are lost when two and three models hold the same names', () => {
  const lost = (before, after) => lostPairs({ start: groupsOf(models(before)), models: models(after) }).map((l) => [l.model, l.pairs]);
  const two = { m: ['a', 'b'], p: ['a', 'b'] };
  assert.deepEqual(lost(two, two), []);
  assert.deepEqual(lost(two, { m: ['a'], p: ['a', 'b'] }), [['m', [['a', 'b']]]], 'deleted in the assembly');
  assert.deepEqual(lost(two, { m: ['a'], n: ['b'], p: ['a', 'b'] }), [['m', [['a', 'b']]]], 'moved');
  assert.deepEqual(lost(two, { m: ['a', 'b'], p: ['a'] }), [['p', [['a', 'b']]]], 'the order of the folders does not say which is the assembly');
  assert.deepEqual(lost(two, { m: ['a'], p: ['a'] }), [], 'deleted everywhere: a tick');
  assert.deepEqual(lost(two, { m: ['a', 'c'], p: ['a', 'b'] }), [['m', [['a', 'b']]]], 'renamed in one folder only');
  assert.deepEqual(lost(two, { m: ['a', 'c'], p: ['a', 'c'] }), [], 'renamed in both');
  const outside = (more) => lostPairs({ start: groupsOf(models({ m: ['a', 'b'] })), models: models({ m: ['a', 'c'] }), ...more }).length;
  assert.equal(outside({ newFiles: ['STL/c.stl'], dropped: ['STL/b.stl'] }), 0, 'renamed in the print folder too');
  assert.equal(outside({ newFiles: ['STL/c.stl'], dropped: ['old/b.stl'] }), 1, 'a new file that was no copy');
  assert.deepEqual(lost(two, { m: ['a'], p: ['a'], n: ['b'] }).map(([m]) => m), ['m', 'p'], 'both leave');
  const three = { m: ['a', 'b', 'c'], p: ['a', 'b', 'c'], q: ['a', 'b'] };
  assert.deepEqual(lost(three, { ...three, m: ['a', 'c'] }), [['m', [['a', 'b'], ['b', 'c']]]]);
  assert.deepEqual(lost(three, { ...three, q: ['a'] }), [['q', [['a', 'b']]]]);
  assert.deepEqual(lost(three, { m: ['a', 'c'], p: ['a', 'c'], q: ['a'] }), []);
  assert.deepEqual(goneFrom(groupsOf(models(three)), models({ ...three, m: ['a', 'c'], q: ['b'] })), [{ model: 'm', part: 'b' }, { model: 'q', part: 'a' }]);
});

test('where a pair is measured, and new parts that nobody compares', () => {
  const at = (groups, homes) => { const h = homeOf(models(groups), 'a', 'b', homes && homesFrom(homes)); return h.model?.label ?? h.why; };
  assert.match(at({ m: ['a=1', 'b'], p: ['a=2', 'b'] }), /m and p both hold parts called a and b, and their files differ/);
  assert.equal(at({ m: ['a=1', 'b'], p: ['a=2'] }), 'm', 'only one holds the pair');
  assert.equal(at({ m: ['a=1', 'b'], p: ['a=2', 'b'] }, [{ a: 'a', b: 'b', models: ['m'] }]), 'm', 'a folder that came later');
  assert.equal(at({ m: ['c'], p: ['a', 'b'] }), 'p');
  assert.match(at({ m: ['a'], p: ['a', 'b'] }, [{ a: 'b', b: 'a', models: ['m'] }]), /a and b are not both in m any more/);
  assert.match(at({ m: ['a'], p: ['b'] }), /not in one model/);
  assert.match(at({ m: ['a'] }), /no part called b/);
  const apart = (before, after) => apartFrom({ start: groupsOf(models(before)), had: Object.values(before).flat(), models: models(after), main: 'm' }).map((g) => [g.model, g.parts.map((p) => p.name)]);
  assert.deepEqual(apart({ m: ['a', 'b'] }, { m: ['a', 'b', 'c'] }), []);
  assert.deepEqual(apart({ m: ['a', 'b'] }, { m: ['a', 'b'], n: ['c'] }), [['n', ['c']]]);
  assert.deepEqual(apart({ m: ['a', 'b'], n: ['c'] }, { m: ['a', 'b'], n: ['c', 'a'] }), [['n', ['a']]], 'also under a name that another model has');
});

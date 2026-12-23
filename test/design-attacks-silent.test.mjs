// Changes that the numbers do not show: every one must be on the list, and what matters needs a tick.
import assert from 'node:assert/strict';
import test from 'node:test';
import { CHECKS, PROJECT, boxStl, put, score as scoreOf, start, startProject, stlOf } from './fixtures/design-server.mjs';
import { CORNERS, cornerPlate, holesAt, knobTrial, moved, plateProject, plateTris, rect, ventedLid } from './fixtures/plates.mjs';

const P3 = [...CORNERS, [20, 12]];
const thin = (places) => plateTris(rect(120, 80), holesAt(places, 6), 10, 13);
const words = (score, kind) => score.summary.acknowledge.filter((a) => !kind || a.kind === kind).map((a) => a.words);
const changed = (score) => score.summary.parts.changed.map((c) => c.part);
/** The tick of the joint, and proof that the trial is not accepted without it. */
async function jointTick(p, trial, score) {
  assert.equal(score.accept, true, score.reasons.join());
  const [first] = score.summary.acknowledge;
  assert.equal(first.id, 'joint:base-plate');
  assert.equal((await p.accept(trial.id, score, (a) => a.id !== first.id)).body.code, 'NOT_ACKNOWLEDGED');
  return first.words;
}

test('a hole of a carded plate moves, with area, volume and spread the same', async (t) => {
  const { p, trial, score } = await knobTrial(t, plateProject(thin(P3)), { 'mesh/plate.stl': stlOf(thin([[-30, -30], ...P3.slice(1)])) });
  assert.match(await jointTick(p, trial, score), /plate: the 6 mm hole at \(-50, -30, 11\.5\) is now at \(-30, -30, 11\.5\), 20 mm away; the surface differs by up to/);
  assert.deepEqual(changed(score), ['knob', 'plate']);

  const { status, body } = await p.get(`/api/design/trials/picture?id=${trial.id}&part=plate`);
  assert.equal(status, 200);
  assert.deepEqual([body.picture.axes, body.picture.before.marks.length, body.picture.after.marks[0].at], [['x', 'y'], 1, [-30, -30]]);
  assert.equal((await p.get(`/api/design/trials/picture?id=${trial.id}&part=nothing`)).status, 404);
  assert.equal((await p.accept(trial.id, score)).status, 200);
});

test('a mirrored plate, narrower holes, missing holes: each is said in shop terms', async (t) => {
  const { p, trial } = await knobTrial(t, plateProject(cornerPlate()), {});
  const turn = async (tris) => {
    await put(trial.projectDir, { 'mesh/plate.stl': stlOf(tris) });
    p.commit(trial.worktreePath, 'plate');
    return (await scoreOf(p, trial.id)).summary.acknowledge.filter((a) => a.id !== 'joint:base-knob');
  };
  assert.match((await turn(cornerPlate({ d: 3.3 })))[0].words, /^Joint base-plate: plate: 4 holes of 4\.5 mm are now 3\.3 mm, at \(-50, -30, 13\)/);
  assert.match((await turn(cornerPlate({ corners: [], z1: 15 })))[0].words, /it is 120 × 80 × 5 mm, it was 120 × 80 × 6 mm; 1 round hole, it had 5; 4 holes of 4\.5 mm are gone/);
  assert.match((await turn(cornerPlate({ corners: [...CORNERS.slice(1), [-42, -30]] })))[0].words, /the 4\.5 mm hole at \(-50, -30, 13\) is now at \(-42, -30, 13\), 8 mm away/);
  const coarse = await turn(cornerPlate({ segments: 36, start: 0.05 }));
  assert.deepEqual(coarse.map((a) => a.id), ['coarser:plate'], 'the same shape leaves the joint as it was');
  assert.match(coarse[0].words, /^plate: the same shape with other triangles, up to 0\.0[56] mm off on the curves$/);
});

test('60 parts are exported again and one of them lost its holes: that one stands alone, on top', async (t) => {
  const more = {};
  const again = {};
  for (let i = 0; i < 60; i += 1) {
    const at = [0, (i + 1) * 100, 0];
    more[`mesh/part${i}.stl`] = stlOf(moved(cornerPlate(), at));
    again[`mesh/part${i}.stl`] = stlOf(moved(i === 37 ? cornerPlate({ corners: [], z1: 15 }) : i < 30 ? cornerPlate({ segments: 40, start: 0.03 }) : cornerPlate().reverse(), at));
  }
  const { score } = await knobTrial(t, plateProject(cornerPlate(), more), again);
  assert.equal(score.accept, true, score.reasons.join());
  const ticks = score.summary.acknowledge;
  assert.deepEqual(ticks.map((a) => a.id), ['holes:part37', 'joint:base-knob', 'coarser:part0']);
  assert.match(ticks[0].words, /^part37: it is 120 × 80 × 5 mm, it was 120 × 80 × 6 mm; 1 round hole, it had 5; 4 holes of 4\.5 mm are gone/);
  assert.match(ticks.at(-1).words, /^30 parts: the same shape with other triangles, up to 0\.05 mm off on the curves$/);
  assert.equal(ticks.at(-1).items.length, 30);
  assert.equal(score.summary.parts.same.length, 29, 'proven the same: listed, and no tick');
});

test('an OBJ part is replaced and the print folder holds another part', async (t) => {
  const obj = (h) => `v 0 0 11\nv 40 0 11\nv 40 40 11\nv 0 40 ${h}\nf 1 2 3\nf 1 3 4\nf 1 2 4\nf 2 3 4\n`;
  const files = { ...PROJECT, 'mesh/lid.obj': obj(16), 'mesh/pin.obj': obj(20), 'stl/base.stl': boxStl([0, 0, 0], [40, 40, 10]), 'design/checks.json': { schema: 1, checks: [{ id: 'm', metric: 'base.massG', op: '<=', limit: 50, unit: 'g', why: 'x' }] } };
  delete files['mesh/lid.stl'];
  const p = await startProject(t, files);
  await p.agree();
  const trial = await start(p, { title: 'Lighter base', goal: { metric: 'base.massG', direction: 'down', minDelta: 1 } });
  await put(trial.projectDir, { 'mesh/lid.obj': obj(90), 'mesh/pin.obj': obj(91), 'mesh/base.stl': boxStl([0, 0, 0], [40, 40, 9]), 'stl/base.stl': boxStl([0, 0, 0], [40, 40, 2]) });
  p.commit(trial.worktreePath, 'lighter base');
  const score = await scoreOf(p, trial.id);
  assert.deepEqual(score.summary.acknowledge.map((a) => a.id), ['joint:base-lid', 'unread:pin', 'shape:stl/base.stl']);
  assert.match(words(score, 'joint')[0], /base: it is 40 × 40 × 9 mm.*\. lid: other content; only STL meshes can be compared/);
  assert.match(words(score, 'shape')[0], /^stl\/base\.stl: the surface differs by up to 8 mm/);
});

test('a hollow with a hair-thin vent breaks a limit on cavities', async (t) => {
  const limit = { id: 'solid', metric: 'lid.cavities', op: '<=', limit: 0, unit: 'count', why: 'It is machined from plate' };
  const p = await startProject(t, { ...PROJECT, 'design/checks.json': { schema: 1, checks: [CHECKS[0], limit] } });
  await p.agree();
  const trial = await start(p);
  await put(trial.projectDir, { 'mesh/lid.stl': stlOf(ventedLid()) });
  p.commit(trial.worktreePath, 'lighter lid');
  const score = await scoreOf(p, trial.id);
  assert.equal(score.accept, false);
  assert.match(score.reasons.join('\n'), /solid/);
  assert.match(score.summary.notes.join('\n'), /lid has an almost closed hollow/);
});

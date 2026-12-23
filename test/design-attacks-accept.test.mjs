// Changes that used to be merged without a word, or that met a limit without making anything better.
import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { CHECKS, LIGHTER, PROJECT, boxStl, boxTris, card, lidStl, put, startProject, stlOf } from './fixtures/design-server.mjs';

async function scored(t, files, change, over = {}) {
  const p = await startProject(t, files);
  await p.agree();
  const start = await p.post('/api/design/trials', { ...LIGHTER, ...over });
  assert.equal(start.status, 200, JSON.stringify(start.body));
  const trial = start.body;
  await change(trial.projectDir);
  p.commit(trial.worktreePath, 'change');
  const { body } = await p.post('/api/design/trials/score', { id: trial.id });
  const { latest } = (await p.get('/api/design/trials')).body.trials.find((x) => x.id === trial.id);
  return { p, trial, score: body, metrics: latest?.metrics };
}
const ticksOf = (score) => score.summary.acknowledge.map((a) => a.id);

test('an inside-out shell beside the part makes its mass unknown', async (t) => {
  const { score, metrics } = await scored(t, PROJECT, (dir) => put(dir, {
    'mesh/lid.stl': stlOf([...boxTris([0, 0, 11], [40, 40, 16]), ...boxTris([1, 1, 20], [39, 39, 21], true)]),
  }));
  assert.equal(score.accept, false);
  assert.match(score.reasons.join('\n'), /lid\.massG could not be measured: .*inside out/);
  assert.equal(metrics['lid.massG'].value, null);
});

test('a cavity lowers the mass for real, and the summary says that it is there', async (t) => {
  const { score, metrics } = await scored(t, PROJECT, (dir) => put(dir, {
    'mesh/lid.stl': stlOf([...boxTris([0, 0, 11], [40, 40, 16]), ...boxTris([5, 5, 12], [35, 35, 15], true)]),
  }));
  assert.equal(metrics['lid.massG'].value, 14.31);
  assert.match(metrics['lid.massG'].source, /less 1 closed cavity/);
  assert.deepEqual([score.accept, metrics['lid.cavities'].value], [true, 1]);
  assert.match(score.summary.notes.join('\n'), /lid has a closed cavity inside/);
  assert.deepEqual(score.summary.metrics.find((m) => m.name === 'lid.cavities'), { name: 'lid.cavities', unit: 'count', before: 0, after: 1, reason: null });
});

test('parts changed, removed, added and moved are named, and each needs its own tick', async (t) => {
  const files = { ...PROJECT, 'mesh/pin.stl': boxStl([60, 0, 0], [64, 4, 30]), 'mesh/guard.stl': boxStl([80, 0, 0], [84, 4, 30]), 'notes/plan.txt': 'x\n' };
  const { p, trial, score } = await scored(t, files, async (dir) => {
    await rm(path.join(dir, 'mesh/guard.stl'));
    await put(dir, {
      'mesh/lid.stl': boxStl([500, 500, 911], [540, 540, 915]), 'mesh/pin.stl': boxStl([60, 0, 0], [61, 1, 5]),
      'mesh/extra.stl': boxStl([100, 0, 0], [104, 4, 30]), 'notes/plan.txt': 'y\n',
    });
  });
  assert.deepEqual([score.accept, score.reasons], [true, []], 'the limits say nothing about any of it');
  const { summary } = score;
  assert.deepEqual(summary.parts.added, [{ part: 'extra', model: 'mesh', file: 'mesh/extra.stl' }]);
  assert.deepEqual(summary.parts.deleted, [{ part: 'guard', model: 'mesh', file: 'mesh/guard.stl' }]);
  assert.deepEqual(summary.parts.changed.map((x) => [x.part, x.words[0]]), [['lid', 'it is 40 × 40 × 4 mm, it was 40 × 40 × 5 mm'], ['pin', 'it is 1 × 1 × 5 mm, it was 4 × 4 × 30 mm']]);
  assert.equal(summary.parts.changed[0].words[1], 'it moved by 1143.77 mm (500, 500, 899)');
  assert.deepEqual(summary.files, ['notes/plan.txt']);
  const gap = summary.metrics.find((m) => m.name === 'card.base-lid.gapMm');
  assert.deepEqual([gap.before, gap.after > 1000], [1, true], 'the real gap of the joint');
  assert.deepEqual(ticksOf(score), ['deleted:guard', 'joint:base-lid', 'shape:pin', 'new:extra']);
  assert.match(summary.acknowledge[1].words, /^Joint base-lid: lid: it is 40 × 40 × 4 mm, it was 40 × 40 × 5 mm; it moved by 1143\.77 mm .* the gap between the parts is [\d.]+ mm, it was 1 mm/);

  for (const id of ticksOf(score)) {
    const { status, body } = await p.accept(trial.id, score, (a) => a.id !== id);
    assert.deepEqual([status, body.code, body.missing.map((m) => m.id)], [409, 'NOT_ACKNOWLEDGED', [id]]);
  }
  assert.equal((await p.post('/api/design/trials/accept', { id: trial.id, commit: score.commit, summarySha256: 'f'.repeat(64), acknowledged: ticksOf(score) })).body.reason, 'summary-changed');
  assert.equal((await p.post('/api/design/trials/accept', { id: trial.id, commit: score.commit })).status, 400);
  assert.deepEqual(await readFile(path.join(p.root, 'mesh/lid.stl')), lidStl());
  const done = await p.accept(trial.id, score);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  const log = (await readFile(path.join(p.root, '.cad-ide/design/log.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(log.at(-1).acknowledged, ticksOf(score), 'who ticked what is on record');
});

test('a part turned in its joint is noticed although its size and mass are the same', async (t) => {
  const post = (x) => stlOf([...boxTris([0, 0, 11], [40, 40, 14]), ...boxTris([x, 5, 14], [x + 5, 10, 20])]);
  const { score } = await scored(t, { ...PROJECT, 'mesh/lid.stl': post(5) }, (dir) => put(dir, { 'mesh/lid.stl': post(30), 'mesh/base.stl': boxStl([0, 0, 0], [40, 40, 9]) }), { goal: { metric: 'base.massG', direction: 'down', minDelta: 1 } });
  assert.match(score.summary.acknowledge.map((a) => a.words).join('\n'), /Joint base-lid: base: .*\. lid: the surface differs by up to 6 mm/);
});

test('a part that grows into its joint is noticed although it did not move', async (t) => {
  const { p, trial, score } = await scored(t, PROJECT, (dir) => put(dir, { 'mesh/lid.stl': boxStl([0, 0, 10.4], [40, 40, 13]) }));
  assert.equal(score.accept, false, 'the locked gap is 0.5 mm');
  await put(trial.projectDir, { 'mesh/lid.stl': boxStl([0, 0, 10.6], [40, 30, 16]) });
  p.commit(trial.worktreePath, 'above the limit');
  const closer = (await p.post('/api/design/trials/score', { id: trial.id })).body;
  assert.equal(closer.accept, true, closer.reasons.join());
  assert.deepEqual(ticksOf(closer), ['joint:base-lid']);
  assert.match(closer.summary.acknowledge[0].words, /^Joint base-lid: lid: it is 40 × 30 × 5\.4 mm.*the gap between the parts is 0\.6 mm, it was 1 mm/);
});

test('a part that was written in inches is lighter, and its new size is on the list', async (t) => {
  const inch = (mm) => mm / 25.4;
  const { score } = await scored(t, PROJECT, (dir) => put(dir, { 'mesh/lid.stl': boxStl([0, 0, 11], [inch(40), inch(40), 11 + inch(5)]) }));
  assert.equal(score.summary.parts.changed[0].words[0], 'it is 1.57 × 1.57 × 0.2 mm, it was 40 × 40 × 5 mm');
});

test('another material is shown and needs a tick', async (t) => {
  const parts = (lid) => ({ parts: [{ file: 'base.stl', name: 'base', material: '6061-T6' }, { file: 'lid.stl', name: 'lid', material: lid }] });
  const { p, trial, score } = await scored(t, { ...PROJECT, 'cad-ide.json': {}, 'mesh/manifest.json': parts('6061-T6') }, (dir) => put(dir, { 'mesh/manifest.json': parts('PLA') }));
  assert.deepEqual(score.summary.parts.material, [{ part: 'lid', before: '6061-T6', after: 'PLA' }]);
  assert.deepEqual(ticksOf(score), ['material:lid']);
  assert.equal((await p.accept(trial.id, score, () => false)).body.code, 'NOT_ACKNOWLEDGED');
});

test('a limit that was missed before may not be missed by more', async (t) => {
  const files = { ...PROJECT, 'design/checks.json': { schema: 1, checks: [...CHECKS, { id: 'base-mass', metric: 'base.massG', op: '<=', limit: 40, unit: 'g', why: 'budget' }] } };
  const worse = await scored(t, files, (dir) => put(dir, { 'mesh/lid.stl': lidStl(4), 'mesh/base.stl': boxStl([0, 0, -500], [40, 40, 10]) }));
  assert.match(worse.score.reasons.join('\n'), /base-mass failed before and is worse now: 43\.2 went to 2203\.2/);
  const { p, trial } = worse;
  await put(trial.projectDir, { 'mesh/base.stl': boxStl([0, 0, 0.2], [40, 40, 10]) });
  p.commit(trial.worktreePath, 'better, but not good');
  assert.equal((await p.post('/api/design/trials/score', { id: trial.id })).body.accept, true);
});

const plate = { schema: 1, name: 'lid', material: '5052-H32', thicknessMm: 3.175, kFactor: 0.4, dxfFile: null, flat: { widthMm: 40, heightMm: 40, outline: [[0, 0], [40, 0], [40, 40], [0, 40]], cutouts: [], holes: [], bends: [], flanges: [] } };
test('a flat pattern that is not of the mesh judges nothing', async (t) => {
  const { score, metrics } = await scored(t, { ...PROJECT, 'mesh/lid.stl': lidStl(3.175), 'mesh/lid.sheet.json': plate }, (dir) => put(dir, { 'mesh/lid.stl': lidStl(2) }));
  assert.deepEqual(score.summary.metrics.filter((m) => m.name.startsWith('lid.sheet')).map((m) => [m.name, m.before, m.after]), [['lid.sheetFailures', 0, null], ['lid.sheetWarnings', 0, null]]);
  assert.equal(metrics['lid.sheetWarnings'].value, null);
  assert.match(metrics['lid.sheetWarnings'].reason, /does not belong to this mesh: its volume is 5080 mm³ and the mesh has 3200 mm³/);
});

test('a STEP file beside a mesh is named as not compared', async (t) => {
  const { score } = await scored(t, { ...PROJECT, 'mesh/lid.step': 'ISO-10303-21; one\n' }, (dir) => put(dir, { 'mesh/lid.stl': lidStl(4), 'mesh/lid.step': 'ISO-10303-21; another\n' }));
  assert.deepEqual(score.summary.files, ['mesh/lid.step (not compared with the mesh)']);
});

test('a card in another Unicode form or case still guards its part', async (t) => {
  const p = await startProject(t, {
    ...PROJECT, 'mesh/pi\u00e8ce.stl': boxStl([60, 0, 0], [64, 4, 30]),
    'design/cards/piece.json': card({ id: 'piece', title: 'Piece on base', b: { part: 'pie\u0300ce' } }),
    'design/cards/knob.json': card({ id: 'knob', title: 'Knob', b: { part: 'Lid' }, a: { part: 'pi\u00e8ce' } }),
  });
  await p.agree();
  await p.post('/api/design/cards/withdraw', { id: 'piece' });
  await p.post('/api/design/cards/withdraw', { id: 'knob' });
  const { cards } = (await p.get('/api/design/cards')).body;
  assert.deepEqual(cards.find((c) => c.card.id === 'piece').missing, [], 'one name, however it was typed');
  assert.match(cards.find((c) => c.card.id === 'knob').missing[0].reason, /The model has "lid", which differs only in capital letters/);
  const trial = (await p.post('/api/design/trials', { ...LIGHTER, title: 'Lid \u202Edetpecca\u202C\u200B - agreed' })).body;
  assert.equal(trial.title, 'Lid detpecca - agreed');
  await put(trial.projectDir, { 'mesh/lid.stl': lidStl(4), 'mesh/pi\u00e8ce.stl': boxStl([60, 0, 0], [61, 1, 3]) });
  p.commit(trial.worktreePath, 'both');
  const { reasons } = (await p.post('/api/design/trials/score', { id: trial.id })).body;
  assert.match(reasons.join('\n'), /Joint card piece blocks pi\u00e8ce/);
  assert.match(reasons.join('\n'), /Joint card knob blocks lid/);
});

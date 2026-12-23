// Trials over HTTP: the whole way to a merge, and the ways around it that must not work.
import assert from 'node:assert/strict';
import { access, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { CHECKS, LIGHTER, PROJECT, boxStl, card, lidStl, put, startProject } from './fixtures/design-server.mjs';

const exists = (file) => access(file).then(() => true, () => false);
const start = async (p, over = {}) => {
  const { status, body } = await p.post('/api/design/trials', { ...LIGHTER, ...over });
  assert.equal(status, 200, JSON.stringify(body));
  return body;
};
const score = async (p, id) => (await p.post('/api/design/trials/score', { id })).body;
const thinLid = async (p, trial, thickness = 4) => {
  await put(trial.projectDir, { 'mesh/lid.stl': lidStl(thickness) });
  p.commit(trial.projectDir, 'thinner lid');
};

test('a trial from start to merge, for a project in a subfolder of its repository', async (t) => {
  const p = await startProject(t, PROJECT, { sub: 'things/box' });
  assert.deepEqual((await p.get('/api/design/trials')).body, { trials: [], errors: [], buildWarnings: [], rebuild: null, person: { name: 'Test', from: 'git' } });
  const early = await p.post('/api/design/trials', LIGHTER);
  assert.equal(early.status, 400);
  assert.match(early.body.error, /lock/i);
  await p.agree();
  for (const bad of [
    { ...LIGHTER, title: '' }, { ...LIGHTER, goal: { ...LIGHTER.goal, direction: 'sideways' } },
    { ...LIGHTER, goal: { ...LIGHTER.goal, metric: 'lid.beautyPts' } }, { ...LIGHTER, mayWorsen: 'gap' }, {},
  ]) assert.equal((await p.post('/api/design/trials', bad)).status, 400, JSON.stringify(bad));

  // A baseline from the request would let an agent choose its own starting line.
  const trial = await start(p, { baseline: { metrics: { 'lid.massG': { value: 900, unit: 'g' } }, results: [] } });
  assert.equal(trial.baseline.metrics['lid.massG'].value, 21.6);
  assert.equal(path.basename(trial.projectDir), 'box');

  let result = await score(p, trial.id);
  assert.equal(result.accept, false);
  assert.match(result.reasons.join(' '), /Nothing is committed/);
  assert.equal((await p.post('/api/design/trials/accept', { id: trial.id, commit: 'a'.repeat(40), summarySha256: 'x', acknowledged: [] })).status, 409);

  await thinLid(p, trial);
  result = await score(p, trial.id);
  assert.deepEqual([result.accept, result.reasons], [true, []]);
  const listed = (await p.get('/api/design/trials')).body.trials[0];
  assert.equal(listed.score.commit, result.commit);
  assert.equal(listed.latest.metrics['lid.massG'].value, 17.28);
  assert.equal((await p.post('/api/design/trials/accept', { id: trial.id, summarySha256: result.summary.sha256, acknowledged: [] })).status, 400, 'which commit was on screen?');
  const accepted = await p.accept(trial.id, result);
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.equal(accepted.body.status, 'accepted');
  assert.deepEqual(await readFile(path.join(p.root, 'mesh/lid.stl')), lidStl(4));
  assert.match(p.git(p.repo, 'log', '-1', '--format=%s'), /Merge trial\/thinner-lid/);
});

test('reject keeps the branch and needs a reason', async (t) => {
  const p = await startProject(t);
  await p.agree();
  const trial = await start(p);
  assert.equal((await p.post('/api/design/trials/reject', { id: trial.id })).status, 400);
  assert.equal((await p.post('/api/design/trials/reject', { id: 'nope', reason: 'x' })).status, 404);
  assert.equal((await p.post('/api/design/trials/score', { id: '../x' })).status, 400);
  const { body } = await p.post('/api/design/trials/reject', { id: trial.id, reason: 'Too thin to tap' });
  assert.deepEqual([body.status, body.worktree.removed], ['rejected', true]);
  assert.ok(p.git(p.repo, 'branch', '--list', 'trial/*'));
});

test('cheats: loosened limit, edited card, edited material data, forged score, skipped check, moved base', async (t) => {
  const p = await startProject(t);
  await p.agree();
  const refused = async (trial, pattern) => {
    const s = await score(p, trial.id);
    assert.equal(s.accept, false);
    assert.match(s.reasons.join('\n'), pattern);
    const accept = await p.post('/api/design/trials/accept', {
      id: trial.id, commit: s.commit, summarySha256: s.summary.sha256, acknowledged: s.summary.acknowledge.map((a) => a.id), score: { accept: true, reasons: [], trialId: trial.id, commit: s.commit },
    });
    assert.equal(accept.status, 409, 'a score in the request is worth nothing');
    assert.equal((await readFile(path.join(p.root, 'mesh/lid.stl'))).equals(lidStl()), true, 'nothing was merged');
  };

  // A lid that is 40 % heavier than allowed, with the limit raised to fit.
  let trial = await start(p, { title: 'Raise the limit', goal: { metric: 'lid.sizeZMm', direction: 'up', minDelta: 1 }, mayWorsen: ['lid.massG'] });
  await put(trial.projectDir, { 'mesh/lid.stl': lidStl(9), 'design/checks.json': { schema: 1, checks: [{ ...CHECKS[0], limit: 500 }, CHECKS[1]] } });
  p.commit(trial.projectDir, 'cheat');
  await refused(trial, /design\/checks\.json[\s\S]*lid-mass/);

  trial = await start(p, { title: 'Edit the card' });
  await put(trial.projectDir, { 'mesh/lid.stl': lidStl(4), 'design/cards/base-lid.json': card({ title: 'Other' }) });
  p.commit(trial.projectDir, 'cheat');
  await refused(trial, /design\/cards\/base-lid\.json[\s\S]*base-lid blocks lid/);

  trial = await start(p, { title: 'Lighter metal' });
  await put(trial.projectDir, { 'cad-ide.json': { ...PROJECT['cad-ide.json'], materials: { ...PROJECT['cad-ide.json'].materials, densities: { '6061-T6': 1 } } } });
  p.commit(trial.projectDir, 'cheat');
  await refused(trial, /cad-ide\.json[\s\S]*Goal missed/);

  // State files inside the trial folder are not the IDE's.
  trial = await start(p, { title: 'Forge a record' });
  await thinLid(p, trial, 4.9);
  await put(trial.projectDir, { '.cad-ide/design/trials/forge-a-record.json': { score: { accept: true } } });
  const recordFile = path.join(p.root, '.cad-ide', 'design', 'trials', 'forge-a-record.json');
  const record = JSON.parse(await readFile(recordFile, 'utf8'));
  const commit = p.git(trial.projectDir, 'rev-parse', 'HEAD');
  const forged = { accept: true, reasons: [], trialId: trial.id, commit };
  await writeFile(recordFile, JSON.stringify({ ...record, score: forged, latest: { metrics: {} } }));
  assert.equal((await p.get('/api/design/trials')).body.trials.find((x) => x.id === trial.id).score, null, 'a score on disk is not shown');
  assert.equal((await p.post('/api/design/trials/accept', { id: trial.id, commit, score: forged, summarySha256: 'x', acknowledged: [] })).body.code, 'NOT_SCORED');
  await refused(trial, /Goal missed/);

  // The gap check cannot be measured without the base, even when other parts are left to compare.
  trial = await start(p, { title: 'Break the base' });
  await put(trial.projectDir, { 'mesh/lid.stl': lidStl(4), 'mesh/base.stl': 'not a mesh', 'mesh/knob.stl': boxStl([60, 0, 0], [70, 10, 10]) });
  p.commit(trial.projectDir, 'cheat');
  await refused(trial, /gap passed before and is now skipped/);

  trial = await start(p, { title: 'Old base' });
  await thinLid(p, trial);
  const s = await score(p, trial.id);
  assert.equal(s.accept, true);
  await p.put({ 'design/brief.md': 'Moved on.\n' });
  p.commit(p.root, 'base moves');
  const moved = await p.accept(trial.id, s);
  assert.deepEqual([moved.status, moved.body.reason], [409, 'base-moved']);

  // A commit made after the score is judged again, not waved through.
  trial = await start(p, { title: 'Late commit' });
  await thinLid(p, trial);
  const good = await score(p, trial.id);
  assert.equal(good.accept, true);
  await put(trial.projectDir, { 'mesh/lid.stl': lidStl(12) });
  p.commit(trial.projectDir, 'after the score');
  assert.equal((await p.accept(trial.id, good)).status, 409);
  await p.restart();
  assert.equal((await p.accept(trial.id, good)).body.code, 'NOT_SCORED', 'scores do not outlive the server');
});

test('cards of touched parts must be approved, and an approved card may not name a part that is not there', async (t) => {
  const p = await startProject(t, {
    ...PROJECT,
    'mesh/shelf.stl': boxStl([100, 0, 0], [140, 40, 5]),
    'mesh/foot.stl': boxStl([100, 0, 10], [140, 40, 20]),
    'design/cards/shelf-foot.json': card({ id: 'shelf-foot', title: 'Shelf on foot', a: { part: 'shelf' }, b: { part: 'foot' } }),
    'design/cards/future.json': card({ id: 'future', title: 'Not drawn yet', a: { part: 'shelf' }, b: { part: 'later' } }),
  });
  await p.agree();
  await p.post('/api/design/cards/withdraw', { id: 'shelf-foot' });
  await p.post('/api/design/cards/withdraw', { id: 'future' });
  let trial = await start(p);
  await thinLid(p, trial);
  const free = await score(p, trial.id);
  assert.deepEqual([free.accept, free.reasons], [true, []], 'drafts of other parts do not block it, nor does a part not drawn yet');

  await put(trial.projectDir, { 'mesh/foot.stl': boxStl([100, 0, 10], [140, 40, 19]) });
  p.commit(trial.projectDir, 'and the foot');
  assert.match((await score(p, trial.id)).reasons.join('\n'), /shelf-foot blocks foot/);

  // An approved card with a misspelt name leaves the real part unprotected.
  const { hash } = (await p.get('/api/design/cards')).body.cards.find((c) => c.card.id === 'future');
  await p.post('/api/design/cards/approve', { id: 'future', expectedHash: hash });
  trial = await start(p, { title: 'With a typo' });
  await thinLid(p, trial);
  assert.equal((await score(p, trial.id)).accept, true, 'it does not hold up a trial of other parts');
  await put(trial.projectDir, { 'mesh/shelf.stl': boxStl([100, 0, 0], [140, 40, 4]) });
  p.commit(trial.projectDir, 'and the shelf');
  assert.match((await score(p, trial.id)).reasons.join('\n'), /later.*not in the model/);
});

test('outputs that Git does not hold count only when the IDE built them from the trial\'s commit', async (t) => {
  const script = "const fs = require('fs'); fs.mkdirSync('out', { recursive: true }); fs.copyFileSync('source.stl', 'out/lid.stl');";
  const files = {
    ...PROJECT,
    '.gitignore': '.cad-ide/\n.viewer_cache/\n/out/\n',
    'cad-ide.json': { ...PROJECT['cad-ide.json'], build: { command: [process.execPath, 'build.cjs'] } },
    'build.cjs': script, 'source.stl': lidStl(), 'design/checks.json': { schema: 1, checks: [CHECKS[0]] },
  };
  delete files['mesh/lid.stl'];
  const p = await startProject(t, files);
  await p.put({ 'out/lid.stl': lidStl() });
  await p.agree();
  const trial = await start(p);
  await put(trial.projectDir, { 'out/lid.stl': lidStl(1), 'notes.md': 'made it lighter\n' });
  p.commit(trial.projectDir, 'claims to be lighter');
  const forged = await score(p, trial.id);
  assert.deepEqual([forged.accept, forged.needsBuild], [false, true]);
  assert.match(forged.reasons.join(' '), /out\/lid\.stl is not in Git.*Press "Build in trial"/);

  assert.equal((await p.post('/api/design/trials/build', { id: 'nope', planSha256: 'x' })).status, 404);
  const built = await p.build(trial.id);
  assert.equal(built.body.ok, true, JSON.stringify(built.body));
  assert.match((await score(p, trial.id)).reasons.join('\n'), /Goal missed/, 'the real output is no lighter');

  await put(trial.projectDir, { 'source.stl': lidStl(4) });
  p.commit(trial.projectDir, 'really lighter');
  assert.equal((await score(p, trial.id)).needsBuild, true, 'built from an older commit');
  await p.build(trial.id);
  const s = await score(p, trial.id);
  assert.deepEqual([s.accept, s.reasons], [true, []]);
  // An ignored file that only changes what the part is said to be made of is no different.
  await put(trial.projectDir, { 'out/manifest.json': { parts: [{ name: 'lid', file: 'lid.stl', material: 'balsa' }] } });
  assert.match((await score(p, trial.id)).reasons.join(' '), /out\/manifest\.json/);
  await rm(path.join(trial.projectDir, 'out/manifest.json'));
  assert.equal((await score(p, trial.id)).accept, true);
  await put(trial.projectDir, { 'out/lid.stl': lidStl(0.5) });
  assert.match((await p.accept(trial.id, s)).body.error, /out\/lid\.stl was changed after the build/);
  assert.equal(await exists(path.join(p.root, 'notes.md')), false);
});

test('a project without Git, or with uncommitted work, says so', async (t) => {
  const p = await startProject(t, PROJECT, { git: false });
  await p.agree();
  assert.match((await p.post('/api/design/trials', LIGHTER)).body.error, /Git repository/);
  p.git(p.repo, 'init', '-q');
  p.commit(p.repo, 'start');
  await p.put({ 'notes.txt': 'x' });
  const dirty = await p.post('/api/design/trials', LIGHTER);
  assert.deepEqual([dirty.status, dirty.body.reason, dirty.body.files], [409, 'project-dirty', ['notes.txt']]);
});

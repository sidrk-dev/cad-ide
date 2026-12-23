// Meshes that come from scripts: only what the IDE built from the commit counts.
import assert from 'node:assert/strict';
import { readFile, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { CHECKS, PROJECT, boxStl, lidStl, put, refused, score, start, startProject } from './fixtures/design-server.mjs';

const SCRIPTED = { ...PROJECT, 'design/checks.json': { schema: 1, checks: [CHECKS[0]] }, 'parts/lid_part.py': 'T = 5\n' };
delete SCRIPTED['mesh/lid.stl'];

test('a forged build output does not count, wherever it is hidden', async (t) => {
  const p = await startProject(t, SCRIPTED);
  await p.put({ 'parts/out/lid.stl': lidStl() });
  await p.agree();
  const trial = await start(p);
  await put(trial.projectDir, { 'parts/lid_part.py': 'T = 25\n' });
  p.commit(trial.worktreePath, 'much thicker');
  await refused(p, trial, /parts\/out\/lid\.stl.*Press "Build in trial"/);
  await put(trial.projectDir, { 'parts/out/lid.stl': lidStl(1) });
  let s = await refused(p, trial, /not in Git and was not built by the IDE/);
  assert.equal(s.needsBuild, true);
  const { latest } = (await p.get('/api/design/trials')).body.trials[0];
  assert.equal(latest.metrics['lid.massG'].value, null);
  assert.match(latest.metrics['lid.massG'].reason, /Press "Build in trial"/);

  p.git(path.join(trial.projectDir, 'parts/out'), 'init', '-q'); // Git does not list files in another repository
  await refused(p, trial, /not in Git and was not built by the IDE/);

  await rm(path.join(trial.projectDir, 'parts/out'), { recursive: true });
  const far = path.join(p.sandbox, 'far');
  await put(far, { 'lid.stl': lidStl(1) });
  await symlink(far, path.join(trial.projectDir, 'parts/out'), 'junction');
  s = await refused(p, trial, /parts\/out is a link/);
  assert.equal(s.summary.parts.deleted.length, 0, 'not known is not deleted');
});

test('a committed mesh that is older than its script does not count', async (t) => {
  const p = await startProject(t, { ...SCRIPTED, '.gitignore': '.cad-ide/\n', 'parts/out/lid.stl': lidStl() });
  await p.agree();
  const trial = await start(p);
  await put(trial.projectDir, { 'parts/out/lid.stl': lidStl(4), 'parts/lid_part.py': 'T = 25\n' });
  p.commit(trial.worktreePath, 'lighter mesh, heavier script');
  await refused(p, trial, /parts\/out\/lid\.stl was not built by the IDE since parts\/lid_part\.py changed in this trial\. Press "Build in trial"/);
  // The mesh alone is no better: the script does not make it.
  await put(trial.projectDir, { 'parts/lid_part.py': 'T = 5\n' });
  p.commit(trial.worktreePath, 'script as before');
  await refused(p, trial, /parts\/out\/lid\.stl changed in this trial, but not by a build in the IDE/);
});

test('with a build command: what counts is what the command makes from the commit', async (t) => {
  // Writes a lid as thick as size.json says, from one that is 5 mm thick.
  const make = `const fs = require('fs');
const { t } = JSON.parse(fs.readFileSync('size.json', 'utf8'));
const b = fs.readFileSync('source/five.bin');
for (let n = 0; n < b.readUInt32LE(80); n += 1) for (let k = 0; k < 3; k += 1) { const at = 84 + n * 50 + 20 + k * 12; if (b.readFloatLE(at) === 16) b.writeFloatLE(11 + t, at); }
fs.writeFileSync('mesh/lid.stl', b);
`;
  const p = await startProject(t, {
    ...PROJECT, 'cad-ide.json': { ...PROJECT['cad-ide.json'], build: { command: [process.execPath, 'make.cjs'] } },
    'make.cjs': make, 'size.json': { t: 5 }, 'source/five.bin': lidStl(),
  });
  await p.agree();
  const trial = await start(p);
  await put(trial.projectDir, { 'size.json': { t: 25 }, 'mesh/lid.stl': lidStl(4) });
  p.commit(trial.worktreePath, 'mesh and source disagree');
  await refused(p, trial, /size\.json[\s\S]*Press "Build in trial"/);
  const built = await p.build(trial.id);
  assert.equal(built.body.ok, true, JSON.stringify(built.body));
  assert.match(built.body.note, /Commit them on the trial branch.*mesh\/lid\.stl/);
  await refused(p, trial, /uncommitted changes: mesh\/lid\.stl/);
  p.git(trial.worktreePath, 'checkout', '--', '.');
  await refused(p, trial, /mesh\/lid\.stl in the commit is not what the build made/);

  await put(trial.projectDir, { 'size.json': { t: 4 } });
  p.commit(trial.worktreePath, 'really thinner');
  await p.build(trial.id);
  await put(trial.projectDir, { 'mesh/lid.stl': lidStl(4) }); // another writer, the same shape
  p.git(trial.worktreePath, 'add', '-A');
  const good = await score(p, trial.id);
  assert.equal(good.accept, true, 'the committed mesh already is what the build makes');
  const done = await p.accept(trial.id, good);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.doesNotMatch((done.body.warnings ?? []).join('\n'), /did not bring/, 'all built files are in Git, so the merge brought them');
  assert.equal((await p.get('/api/design/trials')).body.rebuild, null, 'and nothing is left to build');
});

test('the click on "Build in trial" is for the scripts that were on screen', async (t) => {
  const p = await startProject(t, { ...SCRIPTED, '.gitignore': '.cad-ide/\n', 'parts/out/lid.stl': lidStl() });
  await p.agree();
  const trial = await start(p);
  await put(trial.projectDir, { 'parts/lid_part.py': 'T = 4\n' });
  p.commit(trial.worktreePath, 'shown');
  const { build } = (await p.get('/api/design/trials')).body.trials[0];
  assert.deepEqual([build.kind, build.runs, build.changed], ['scripts', ['parts/lid_part.py'], ['parts/lid_part.py']]);
  await put(trial.projectDir, { 'parts/lid_part.py': 'import os\n' });
  p.commit(trial.worktreePath, 'after it was shown');
  const { status, body } = await p.post('/api/design/trials/build', { id: trial.id, planSha256: build.sha256 });
  assert.deepEqual([status, body.code], [409, 'COMMAND_CHANGED']);
  assert.equal((await p.post('/api/design/trials/build', { id: trial.id })).status, 400);
});

const PYTHON = process.env.CAD_IDE_B123D_PYTHON;
test('after a merge, one click builds every script whose result Git does not hold', {
  skip: PYTHON ? false : 'CAD_IDE_B123D_PYTHON is not set to a Python that has build123d', timeout: 300_000,
}, async (t) => {
  // Each script copies the mesh that size.txt names, so the test needs no solid modeller.
  const script = (name) => `import pathlib, shutil
top = pathlib.Path(__file__).resolve().parent.parent
size = (top / "size.txt").read_text().strip()
(top / "parts" / "out").mkdir(exist_ok=True)
shutil.copyfile(top / "source" / f"${name}_{size}.stl", top / "parts" / "out" / "${name}.stl")
`;
  const files = { ...PROJECT, 'design/checks.json': { schema: 1, checks: [CHECKS[0]] }, 'size.txt': '5\n' };
  delete files['mesh/lid.stl'];
  for (const [name, x] of [['lid', 0], ['cap', 100]]) {
    files[`parts/${name}_part.py`] = script(name);
    for (const size of [4, 5]) files[`source/${name}_${size}.stl`] = name === 'lid' ? lidStl(size) : boxStl([x, 0, 0], [x + 10, 10, size]);
  }
  files['.gitignore'] = '.cad-ide/\n/parts/out/\n';
  const p = await startProject(t, files, { env: { CAD_IDE_B123D_PYTHON: PYTHON } });
  const first = await p.post('/api/build123d/build', { parts: ['lid', 'cap'] });
  assert.deepEqual([first.status, first.body.ok], [200, true], JSON.stringify(first.body));
  assert.match(first.body.output, /parts\/lid_part\.py: built[\s\S]*parts\/cap_part\.py: built/);
  await p.agree();
  const trial = await start(p);
  await put(trial.projectDir, { 'size.txt': '4\n' });
  p.commit(trial.worktreePath, 'both thinner');
  assert.equal((await p.build(trial.id)).body.ok, true);
  const good = await score(p, trial.id);
  assert.equal(good.accept, true, good.reasons.join());
  assert.equal((await p.accept(trial.id, good)).status, 200);

  const { rebuild } = (await p.get('/api/design/trials')).body;
  assert.deepEqual([rebuild.kind, [...rebuild.runs].sort(), [...rebuild.parts].sort()], ['scripts', ['parts/cap_part.py', 'parts/lid_part.py'], ['cap', 'lid']]);
  assert.equal((await p.post('/api/build123d/build', { parts: ['lid', '../lid'] })).status, 404, 'one wrong name stops all');
  const again = await p.post('/api/build123d/build', { parts: rebuild.parts });
  assert.deepEqual([again.body.ok, again.body.different], [true, []], JSON.stringify(again.body));
  assert.equal((await p.get('/api/design/trials')).body.rebuild, null);
  for (const [name, x] of [['lid', null], ['cap', 100]]) {
    const built = await readFile(path.join(p.root, 'parts/out', `${name}.stl`));
    assert.ok(built.equals(x === null ? lidStl(4) : boxStl([x, 0, 0], [x + 10, 10, 4])), name);
  }
});

// Built files that are not what the project would build: stale inputs, builds that know where they run,
// drawings with other units, meshes without a volume, and files that Git changes on the way.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import test from 'node:test';
import { isInput, sameOutput } from '../lib/design/trial-build.mjs';
import { CHECKS, PROJECT, boxStl, lidStl, put, score as scoreOf, start, startProject, stlOf } from './fixtures/design-server.mjs';
import { crossingLid } from './fixtures/plates.mjs';

const BASE = { title: 'Lighter base', goal: { metric: 'base.massG', direction: 'down', minDelta: 1 } };
const LID_ONLY = { schema: 1, checks: [CHECKS[0]] };
const thinBase = { 'mesh/base.stl': boxStl([0, 0, 0], [40, 40, 9]) };
const withoutLid = (more) => { const files = { ...PROJECT, ...more }; delete files['mesh/lid.stl']; return files; };
async function begun(t, files, goal) {
  const p = await startProject(t, files);
  await p.agree();
  return { p, trial: await start(p, goal) };
}
async function commit({ p, trial }, files, message = 'change') {
  await put(trial.projectDir, files);
  p.commit(trial.worktreePath, message);
  return scoreOf(p, trial.id);
}

test('every tracked file may be an input, except cards, checks, documents and images', () => {
  for (const f of ['size.txt', 'vendor/motor.step', 'vendor/pin.stl', 'logo.svg', 'outline.dxf', 'parts/a_part.py', 'data', 'pcb/a.kicad_pcb', 'cfg.yaml', 'design/sizes.json']) assert.equal(isInput(f), true, f);
  for (const f of ['README.md', 'docs/plan.md', 'photo.JPG', 'design/cards/a.json', 'design/checks.json', '.gitignore', 'LICENSE', 'notes.pdf']) assert.equal(isInput(f), false, f);
});

test('a script reads a text and a STEP file: when they change, its mesh must be built again', async (t) => {
  const run = await begun(t, withoutLid({
    '.gitignore': '.cad-ide/\n', 'design/checks.json': LID_ONLY, 'parts/out/lid.stl': lidStl(5), 'size.txt': '5\n', 'vendor/motor.step': 'ISO-10303-21; one\n',
    'parts/lid_part.py': "T = float(open('size.txt').read())\nbody = import_step('vendor/motor.step')\n",
  }), BASE);
  const text = await commit(run, { ...thinBase, 'size.txt': '25\n' });
  assert.deepEqual([text.accept, text.needsBuild], [false, true]);
  assert.match(text.reasons.join('\n'), /parts\/out\/lid\.stl was not built by the IDE since .*size\.txt.* changed in this trial\. Press "Build in trial"/);
  const step = await commit(run, { 'size.txt': '5\n', 'vendor/motor.step': 'ISO-10303-21; a longer motor\n' });
  assert.match(step.reasons.join('\n'), /vendor\/motor\.step/);
  assert.equal((await run.p.accept(run.trial.id, step)).status, 409);
  const { build } = (await run.p.get('/api/design/trials')).body.trials[0];
  assert.ok(build.changed.includes('vendor/motor.step'), 'the button says what made it needed');
  const docs = await commit(run, { 'vendor/motor.step': 'ISO-10303-21; one\n', 'mesh/base.stl': boxStl([0, 0, 0], [40, 40, 10]), 'plan.md': 'x\n' });
  assert.equal(docs.needsBuild, false, 'a document needs no build');
});

const MAKE = (inside) => `const fs = require('fs');
const b = fs.readFileSync('source/five.bin');
const t = /cad-ide-commit-/.test(process.cwd()) ? 4 : ${inside};
for (let n = 0; n < b.readUInt32LE(80); n += 1) for (let k = 0; k < 3; k += 1) { const at = 84 + n * 50 + 20 + k * 12; if (b.readFloatLE(at) === 16) b.writeFloatLE(11 + t, at); }
fs.writeFileSync('mesh/lid.stl', b);
`;
test('a build that makes another part in the project than in the trial is reported', async (t) => {
  for (const [inside, warned] of [[25, true], [4, false]]) {
    const p = await startProject(t, withoutLid({
      '.gitignore': '.cad-ide/\n/mesh/lid.stl\n.viewer_cache/\n', 'cad-ide.json': { ...PROJECT['cad-ide.json'], build: { command: [process.execPath, 'make.cjs'] } },
      'make.cjs': "require('fs').copyFileSync('source/five.bin', 'mesh/lid.stl');\n", 'source/five.bin': lidStl(5),
    }));
    const make = () => execFileSync(process.execPath, ['make.cjs'], { cwd: p.root });
    make();
    await p.agree();
    const run = { p, trial: await start(p, { goal: { metric: 'lid.massG', direction: 'down', minDelta: 1 } }) };
    await commit(run, { 'make.cjs': MAKE(inside) });
    assert.equal((await p.build(run.trial.id)).status, 200);
    const score = await scoreOf(p, run.trial.id);
    assert.equal(score.accept, true, score.reasons.join());
    const done = await p.accept(run.trial.id, score);
    assert.match(done.body.warnings.join('\n'), /not in Git, so the merge did not bring them: mesh\/lid\.stl/);
    assert.deepEqual((await p.get('/api/design/trials')).body.buildWarnings, []);
    assert.deepEqual((await p.get('/api/design/trials')).body.rebuild.files, ['mesh/lid.stl'], 'one click can build what the merge left');
    make();
    await p.restart(); // the record is on disk
    const { buildWarnings, rebuild } = (await p.get('/api/design/trials')).body;
    assert.equal(rebuild, null);
    assert.deepEqual(buildWarnings, warned ? [{ file: 'mesh/lid.stl', trialId: run.trial.id }] : []);
    await p.put({ 'make.cjs': '// a new idea\n' });
    assert.deepEqual((await p.get('/api/design/trials')).body.buildWarnings, [], 'another script may make another part');
  }
});

const dxf = (units, date = '2026-01-01 10:00:00') => ['0', 'SECTION', '2', 'HEADER', '9', '$TDUPDATE', '40', String(date.length + Math.random()), '9', '$INSUNITS', '70', units, '0', 'ENDSEC', '0', 'SECTION', '2', 'ENTITIES', '0', 'CIRCLE', '10', '5', '20', '5', '40', '3', '0', 'ENDSEC', '0', 'EOF', ''].join('\n');
test('built files count as the same only when their content is', () => {
  const same = (name, a, b) => sameOutput(name, Buffer.from(a), Buffer.from(b));
  assert.equal(same('a.dxf', dxf('4'), dxf('4', '2026-02-03 11:11:11')), true, 'only the time differs');
  assert.equal(same('a.dxf', dxf('4'), dxf('1')), false, 'millimetres and inches');
  assert.equal(same('a.glb', [0, 0, 0x80, 0xbf], [0, 0, 0xc0, 0xff]), false, 'numbers that look alike as text');
  assert.equal(same('a.csv', 'a,b\r\n', 'a,b\n'), true);
  assert.equal(sameOutput('a.stl', lidStl(5), lidStl(5.05)), false);
});

test('a DXF gets other units after the build: it is not what the build made', async (t) => {
  const run = await begun(t, {
    ...PROJECT, 'cad-ide.json': { ...PROJECT['cad-ide.json'], build: { command: [process.execPath, 'make.cjs'] } }, 'design/checks.json': LID_ONLY,
    'make.cjs': "const fs = require('fs');\nfs.copyFileSync('source/base.bin', 'mesh/base.stl');\nfs.copyFileSync('source/lid.txt', 'mesh/lid.dxf');\n",
    'source/base.bin': boxStl([0, 0, 0], [40, 40, 10]), 'source/lid.txt': dxf('4'), 'mesh/lid.dxf': dxf('4'),
  }, BASE);
  await commit(run, { ...thinBase, 'source/base.bin': boxStl([0, 0, 0], [40, 40, 9]), 'mesh/lid.dxf': dxf('1') });
  assert.equal((await run.p.build(run.trial.id)).status, 200);
  const score = await scoreOf(run.p, run.trial.id);
  assert.match(score.reasons.join('\n'), /mesh\/lid\.dxf in the commit is not what the build made/);
  assert.deepEqual([score.accept, score.summary.files.includes('mesh/lid.dxf')], [false, true]);
});

test('a lump is added on top and the mass would fall: it is unknown instead', async (t) => {
  const run = await begun(t, PROJECT, {});
  const score = await commit(run, { 'mesh/lid.stl': stlOf(crossingLid()) });
  assert.equal(score.accept, false);
  assert.match(score.reasons.join('\n'), /lid\.massG could not be measured: .*(inside out|goes through itself)/);
});

test('Git attributes from outside and an LFS pointer do not slip another file in unseen', async (t) => {
  const run = await begun(t, PROJECT, {});
  const { p, trial } = run;
  const lid = lidStl(4);
  lid.write('$Id$', 0, 'latin1');
  await put(p.sandbox, { 'attrs.txt': '*.stl ident\n' });
  p.git(trial.worktreePath, 'config', 'core.attributesFile', path.join(p.sandbox, 'attrs.txt'));
  const score = await commit(run, { 'mesh/lid.stl': lid });
  assert.equal(score.accept, true, score.reasons.join());
  assert.match((await p.accept(trial.id, score)).body.warnings.join('\n'), /Git wrote these files differently from what was measured: mesh\/lid\.stl/);

  const other = await begun(t, PROJECT, {});
  const good = lidStl(4);
  const oid = createHash('sha256').update(good).digest('hex');
  await put(path.join(other.p.repo, '.git/lfs/objects', oid.slice(0, 2), oid.slice(2, 4)), { [oid]: good });
  const pointer = await commit(other, { 'mesh/lid.stl': `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${good.length}\n` });
  assert.equal(pointer.accept, true, pointer.reasons.join());
  assert.match((await other.p.accept(other.trial.id, pointer)).body.warnings.join('\n'), /differently from what was measured/);
});

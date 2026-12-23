// Ways to have one thing measured and another one merged. Each was accepted once.
import assert from 'node:assert/strict';
import { readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { LIGHTER, PROJECT, boxStl, lidStl, put, refused, score, start, startProject } from './fixtures/design-server.mjs';

const BURIED = boxStl([0, 0, 3], [40, 40, 30]); // heavy, and inside the base; as many bytes as any lid

test('a mesh swapped behind Git\'s back is not what is scored', async (t) => {
  const p = await startProject(t);
  await p.agree();
  const trial = await start(p);
  const file = path.join(trial.projectDir, 'mesh/lid.stl');
  await writeFile(file, BURIED);
  p.commit(trial.worktreePath, 'bad lid');
  // Same size and same time, so "git status" has no reason to look.
  const old = await stat(file);
  await writeFile(file, lidStl(4));
  await utimes(file, old.atime, old.mtime);
  await refused(p, trial, /Goal missed|passed before/);

  // Flags that hide an edit, and an attribute that rewrites on the way in.
  p.git(trial.worktreePath, 'update-index', '--assume-unchanged', 'mesh/lid.stl');
  await refused(p, trial, /told to ignore edits[\s\S]*git update-index/);
  p.git(trial.worktreePath, 'update-index', '--no-assume-unchanged', 'mesh/lid.stl');
  p.git(trial.worktreePath, 'checkout', '-f', '--', '.');
  await put(trial.projectDir, { '.gitattributes': '*.stl ident\n', 'mesh/lid.stl': lidStl(4) });
  p.commit(trial.worktreePath, 'attributes');
  await refused(p, trial, /changes \.gitattributes/);
});

test('the measured model is the one of the start, and other model folders are reported', async (t) => {
  const p = await startProject(t);
  await p.agree();
  const trial = await start(p);
  const decoy = { 'aa/assembly/x1.stl': boxStl([0, 0, 0], [1, 1, 1]), 'aa/assembly/x2.stl': boxStl([9, 0, 0], [10, 1, 1]), 'aa/assembly/manifest.json': { parts: [] } };
  await put(trial.projectDir, { 'mesh/lid.stl': boxStl([0, 0, 6], [40, 40, 10.5]), ...decoy });
  p.commit(trial.worktreePath, 'lid inside the base, and a model that would be opened first');
  let s = await refused(p, trial, /gap passed before and is now fail/);
  assert.deepEqual(s.summary.models, { added: ['aa/assembly'], removed: [] });
  assert.deepEqual(s.summary.parts.added.map((x) => x.part), ['x1', 'x2']);

  // The part moves out of the measured model.
  await rm(path.join(trial.projectDir, 'mesh/lid.stl'));
  await rm(path.join(trial.projectDir, 'aa'), { recursive: true });
  await put(trial.projectDir, { 'extra/lid.stl': boxStl([0, 0, 6], [40, 40, 10.5]) });
  p.commit(trial.worktreePath, 'split');
  s = await refused(p, trial, /gap passed before and is now skipped/);
  assert.match(s.summary.notes.join(' '), /lid is now in extra, not in mesh/);
});

test('the record of a trial cannot be edited after the start', async (t) => {
  const p = await startProject(t);
  await p.agree();
  const trial = await start(p);
  await put(trial.projectDir, { 'mesh/lid.stl': lidStl(4.9) });
  p.commit(trial.worktreePath, 'hardly lighter');
  const file = path.join(p.root, '.cad-ide/design/trials', `${trial.id}.json`);
  const record = JSON.parse(await readFile(file, 'utf8'));
  for (const change of [{ goal: { ...record.goal, minDelta: 0.1 } }, { design: { ...record.design, model: 'aa/assembly' } }, { design: undefined }, { title: 'Agreed already' }]) {
    await writeFile(file, JSON.stringify({ ...record, ...change }));
    const { status, body } = await p.post('/api/design/trials/score', { id: trial.id });
    assert.deepEqual([status, body.reason], [409, 'record-changed']);
    assert.match(body.error, /Reject this trial and start a new one/);
  }
  assert.equal((await p.post('/api/design/trials/reject', { id: trial.id, reason: 'edited' })).status, 200, 'the way out works');
});

test('a damaged history log: the way out that the message names works', async (t) => {
  const p = await startProject(t);
  await p.agree();
  const trial = await start(p);
  const log = path.join(p.root, '.cad-ide/design/log.jsonl');
  await writeFile(log, (await readFile(log, 'utf8')).split('\n').slice(1).join('\n'));
  const blocked = await p.post('/api/design/trials', LIGHTER);
  assert.notEqual(blocked.status, 200);
  const { projectSha256 } = (await p.get('/api/design/checks')).body.lockState;
  assert.match((await p.post('/api/design/checks/lock', { expectSha256: projectSha256 })).body.error, /move that folder aside, approve the cards and lock the limits again/);
  await rename(path.join(p.root, '.cad-ide/design'), path.join(p.sandbox, 'old-design'));
  await p.agree();
  assert.ok((await p.get('/api/design/cards')).body.cards.every((c) => c.state === 'approved'));
  const next = await p.post('/api/design/trials', { ...LIGHTER, title: 'After the repair' });
  assert.equal(next.status, 200, next.body.error);
  assert.ok(trial.id !== next.body.id);
});

test('meshes outside Git with nothing that builds them: said at the start, with a way on', async (t) => {
  const p = await startProject(t, { ...PROJECT, '.gitignore': '.cad-ide/\n.viewer_cache/\n/mesh/\n' });
  await p.agree();
  const { status, body } = await p.post('/api/design/trials', LIGHTER);
  assert.deepEqual([status, body.reason], [409, 'not-in-git']);
  assert.match(body.error, /mesh\/base\.stl, mesh\/lid\.stl\. Commit them, or set build\.command in cad-ide\.json/);
  p.git(p.repo, 'add', '-f', 'mesh');
  p.git(p.repo, 'commit', '-qm', 'keep the meshes');
  await start(p);
});

test('two names that one disk cannot hold apart are refused', async (t) => {
  const p = await startProject(t);
  await p.agree();
  const trial = await start(p);
  const id = p.git(trial.worktreePath, 'hash-object', '-w', 'mesh/lid.stl');
  p.git(trial.worktreePath, 'update-index', '--add', '--cacheinfo', `100644,${id},mesh/LID.stl`);
  p.git(trial.worktreePath, 'commit', '-qm', 'case');
  const { body } = await p.post('/api/design/trials/score', { id: trial.id });
  assert.match(body.error, /differ only in case[\s\S]*Rename one of them/);
});

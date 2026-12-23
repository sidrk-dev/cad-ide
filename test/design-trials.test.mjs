// Trials run Git on a user's own project, so every test here works on a
// throwaway repository and checks what was left behind, not only what returned.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import {
  acceptTrial as acceptWithLock,
  listTrials,
  mergeOrAbort,
  readTrial,
  rejectTrial,
  scoreTrial,
  startTrial,
} from '../lib/design/trials.mjs';

const isWindows = process.platform === 'win32';
const sandbox = await realpath(await mkdtemp(path.join(os.tmpdir(), 'cad trials ')));
const globalConfig = path.join(sandbox, 'gitconfig');
await writeFile(globalConfig, [
  '[user]', 'name = Test', 'email = test@example.invalid',
  '[init]', 'defaultBranch = main',
  '[core]', 'autocrlf = false',
  '[protocol "file"]', 'allow = always', '',
].join('\n'));
// Keep the tests away from the real user's Git settings.
process.env.GIT_CONFIG_GLOBAL = globalConfig;
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CEILING_DIRECTORIES = sandbox;

after(async () => {
  await rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'core.longpaths=true', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

let counter = 0;
async function makeRepo({ sub = '', name = 'my project', dir } = {}) {
  counter += 1;
  const repo = dir ?? path.join(sandbox, `case ${counter}`, name);
  const project = path.join(repo, sub);
  await mkdir(project, { recursive: true });
  git(repo, 'init', '-q');
  await writeFile(path.join(repo, '.gitignore'), 'out/\n*.secret\n');
  await writeFile(path.join(project, 'bracket.py'), 'thickness = 3\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'start');
  return { repo, project };
}

async function addHook(repo, name, body) {
  const file = path.join(repo, '.git', 'hooks', name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `#!/bin/sh\n${body}\n`);
  await chmod(file, 0o755);
}

const lockSha256 = 'c'.repeat(64);
const locked = { state: 'locked', sha256: lockSha256, differences: [] };
const acceptTrial = (project, id, score) => acceptWithLock(project, id, score, { lockState: locked });
const metric = (value, unit = 'g') => ({ value, unit, source: 'test' });
const check = (id, status, extra = {}) => ({ id, status, value: 1, limit: 2, reason: null, ...extra });

const spec = (extra = {}) => ({
  title: 'Lighter bracket',
  goal: { metric: 'mass', direction: 'down', minDelta: 5 },
  mayWorsen: [],
  baseline: { metrics: { mass: metric(100) }, results: [check('stress', 'pass')], lockSha256 },
  ...extra,
});
const goodRun = (extra = {}) => ({
  metrics: { mass: metric(90) },
  results: [check('stress', 'pass')],
  checks: [{ id: 'stress', metric: 'stress' }],
  blocked: [],
  lockState: locked,
  ...extra,
});

async function commitInTrial(trial, file = 'bracket.py', text = 'thickness = 2\n') {
  const target = path.join(trial.projectDir, file);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, text);
  git(trial.worktreePath, 'add', '-A', '-f');
  git(trial.worktreePath, 'commit', '-qm', `change ${file}`);
}

async function startedAndScored(project, edits = [['bracket.py', 'thickness = 2\n']], extra = {}) {
  const { id } = await startTrial(project, spec(extra));
  const started = await readTrial(project, id);
  for (const [file, text] of edits) await commitInTrial(started, file, text);
  const trial = await readTrial(project, id);
  const score = scoreTrial(trial, goodRun());
  assert.deepEqual(score.reasons, []);
  return { trial, score };
}

/** Everything about a repository that a refused operation must leave alone. */
function snapshot(repo) {
  return {
    head: git(repo, 'symbolic-ref', '-q', 'HEAD'),
    refs: git(repo, 'for-each-ref', '--format=%(refname) %(objectname)'),
    status: git(repo, 'status', '--porcelain', '-uall'),
    stash: git(repo, 'stash', 'list'),
    worktrees: git(repo, 'worktree', 'list'),
    merging: existsSync(path.join(repo, '.git', 'MERGE_HEAD')),
  };
}

const refused = (reason) => (err) => {
  assert.equal(err.code, 'TRIAL_REFUSED', err.stack);
  assert.equal(err.reason, reason, err.message);
  return true;
};

// ---------- scoring ----------

const openTrial = (extra = {}) => ({
  id: 't', status: 'open', baseCommit: 'a'.repeat(40), headCommit: 'b'.repeat(40), uncommitted: [], guardedChanges: [], problem: null, ...spec(), ...extra,
});
const reasonsFor = (trial, run) => {
  const score = scoreTrial(trial, run);
  assert.equal(score.accept, score.reasons.length === 0);
  return score.reasons.join('\n');
};

test('a run that meets the goal and breaks nothing is accepted and names its commit', () => {
  const score = scoreTrial(openTrial(), goodRun());
  assert.deepEqual(score, { accept: true, reasons: [], trialId: 't', commit: 'b'.repeat(40) });
});

test('the goal needs its full minimum improvement in the stated direction', () => {
  assert.match(reasonsFor(openTrial(), goodRun({ metrics: { mass: metric(96) } })), /mass/);
  assert.match(reasonsFor(openTrial(), goodRun({ metrics: { mass: metric(110) } })), /mass/);
  assert.equal(reasonsFor(openTrial(), goodRun({ metrics: { mass: metric(95) } })), '');
  const up = openTrial({
    goal: { metric: 'life', direction: 'up', minDelta: 0.1 },
    baseline: { ...spec().baseline, metrics: { life: metric(0.2, 'h') } },
  });
  assert.equal(reasonsFor(up, goodRun({ metrics: { life: metric(0.3, 'h') } })), '', 'rounding is not a miss');
  assert.match(reasonsFor(up, goodRun({ metrics: { life: metric(0.29, 'h') } })), /life/);
});

test('a goal metric that is missing, not finite or in another unit is refused', () => {
  for (const metrics of [{}, null, { mass: metric(null) }, { mass: metric(NaN) }, { mass: metric('1') }, { mass: metric('d'.repeat(64), 'sha256') }]) {
    assert.match(reasonsFor(openTrial(), goodRun({ metrics })), /mass/);
  }
  assert.match(reasonsFor(openTrial(), goodRun({ metrics: { mass: metric(0.09, 'kg') } })), /unit/);
});

test('a check that passed before must still pass', () => {
  assert.match(reasonsFor(openTrial(), goodRun({ results: [check('stress', 'fail')] })), /stress/);
  assert.match(reasonsFor(openTrial(), goodRun({ results: [check('stress', 'skipped')] })), /stress/);
  assert.match(reasonsFor(openTrial(), goodRun({ results: [] })), /stress/);
  assert.match(reasonsFor(openTrial(), goodRun({ results: undefined })), /results/);
  assert.match(reasonsFor(openTrial(), goodRun({ results: [check('stress', 'ok')] })), /stress/);
  const twice = [check('stress', 'pass'), check('stress', 'fail')];
  assert.match(reasonsFor(openTrial(), goodRun({ results: twice })), /stress/);
});

test('skipped always blocks; a failure blocks unless it failed before the trial too', () => {
  const baseline = { metrics: { mass: metric(100) }, results: [check('gap', 'fail'), check('heat', 'skipped')], lockSha256 };
  const trial = openTrial({ baseline });
  assert.equal(reasonsFor(trial, goodRun({ results: [check('gap', 'fail'), check('heat', 'pass')] })), '');
  assert.match(reasonsFor(trial, goodRun({ results: [check('gap', 'fail'), check('heat', 'skipped')] })), /heat/);
  assert.match(reasonsFor(trial, goodRun({ results: [check('gap', 'fail'), check('heat', 'fail')] })), /heat/);
  assert.match(reasonsFor(trial, goodRun({ results: [check('gap', 'pass'), check('heat', 'pass'), check('new', 'fail')] })), /new/);
  assert.match(reasonsFor(trial, goodRun({ results: [check('gap', 'pass'), check('heat', 'pass'), check('new', 'pass')] })), /new is not in the baseline/);
  assert.match(reasonsFor(trial, goodRun({ results: [check('heat', 'pass')] })), /gap.*not evaluated/, 'a failing check cannot be dropped');
  assert.match(reasonsFor(trial, goodRun({ results: [check('checks-lock', 'skipped')] })), /checks-lock is skipped/);
});

test('a metric that may worsen is still held to its own locked limit', () => {
  const baseline = { metrics: { mass: metric(100), cost: metric(10, 'usd') }, results: [check('cost-cap', 'fail')], lockSha256 };
  const trial = openTrial({ mayWorsen: ['cost'], baseline });
  const run = (status, checks = [{ id: 'cost-cap', metric: 'cost' }], cost = metric(12, 'usd')) => goodRun({
    metrics: { mass: metric(90), cost }, results: [check('cost-cap', status)], checks,
  });
  assert.equal(reasonsFor(trial, run('pass')), '');
  assert.match(reasonsFor(trial, run('fail')), /cost/, 'over the limit is refused even if it was over before');
  assert.match(reasonsFor(trial, run('pass', undefined, metric(null))), /cost/);
  assert.match(reasonsFor(trial, run('pass', null)), /cost.*no locked check/s, 'no known limit is not a free pass');
  assert.match(reasonsFor(trial, run('pass', [{ id: 'other', metric: 'cost' }])), /other is missing/);
});

test('blocked cards and an unlocked, pending or tampered lock are refused', () => {
  assert.match(reasonsFor(openTrial(), goodRun({ blocked: [{ part: 'arm', cardId: 'arm-hub', reason: 'draft' }] })), /arm-hub/);
  assert.match(reasonsFor(openTrial(), goodRun({ blocked: undefined })), /card/);
  for (const state of ['none', 'pending', 'tampered', undefined]) {
    assert.match(reasonsFor(openTrial(), goodRun({ lockState: { ...locked, state } })), /lock/);
  }
  for (const lockState of [undefined, null, 'locked', { state: 'locked' }, { ...locked, sha256: 'e'.repeat(64) }]) {
    assert.match(reasonsFor(openTrial(), goodRun({ lockState })), /lock/);
  }
});

test('a trial with nothing committed, loose edits or a closed state cannot score', () => {
  assert.match(reasonsFor(openTrial({ headCommit: 'a'.repeat(40) }), goodRun()), /commit/);
  assert.match(reasonsFor(openTrial({ headCommit: null }), goodRun()), /commit/);
  assert.match(reasonsFor(openTrial({ uncommitted: ['x.py'] }), goodRun()), /x\.py/);
  assert.match(reasonsFor(openTrial({ uncommitted: undefined }), goodRun()), /readTrial/);
  assert.match(reasonsFor(openTrial({ guardedChanges: ['design/checks.json'] }), goodRun()), /design\/checks\.json/);
  assert.match(reasonsFor(openTrial({ guardedChanges: undefined }), goodRun()), /readTrial/);
  assert.match(reasonsFor(openTrial({ problem: 'folder is on another branch' }), goodRun()), /another branch/);
  assert.match(reasonsFor(openTrial({ status: 'rejected' }), goodRun()), /rejected/);
  assert.equal(scoreTrial(openTrial(), undefined).accept, false);
  assert.equal(scoreTrial(null, null).accept, false);
});

// ---------- starting ----------

test('start makes a branch in a folder beside the project and leaves the project alone', async () => {
  const { repo, project } = await makeRepo();
  const before = snapshot(repo);
  const trial = await startTrial(project, spec());
  assert.equal(trial.id, 'lighter-bracket');
  assert.equal(trial.branch, 'trial/lighter-bracket');
  assert.equal(trial.baseBranch, 'main');
  assert.equal(trial.worktreePath, path.join(`${repo}-trials`, 'lighter-bracket'));
  assert.equal(git(trial.worktreePath, 'symbolic-ref', 'HEAD'), 'refs/heads/trial/lighter-bracket');
  const now = snapshot(repo);
  assert.equal(now.head, before.head);
  assert.equal(git(repo, 'rev-parse', 'main'), trial.baseCommit);
  assert.equal(now.stash, '');
});

test('a project in a subfolder of the repository maps to the same subfolder', async () => {
  const { repo, project } = await makeRepo({ sub: path.join('parts', 'left arm') });
  const { trial, score } = await startedAndScored(project);
  assert.equal(trial.projectDir, path.join(`${repo}-trials`, trial.id, 'parts', 'left arm'));
  await acceptTrial(project, trial.id, score);
  assert.equal(await readFile(path.join(project, 'bracket.py'), 'utf8'), 'thickness = 2\n');
});

test('a dirty project is refused with its file list and nothing is stashed or lost', async () => {
  const { repo, project } = await makeRepo();
  await writeFile(path.join(project, 'bracket.py'), 'thickness = 9\n');
  await writeFile(path.join(project, 'new part.py'), 'x\n');
  const before = snapshot(repo);
  await assert.rejects(startTrial(project, spec()), (err) => {
    refused('project-dirty')(err);
    assert.deepEqual(err.files.sort(), ['bracket.py', 'new part.py']);
    return true;
  });
  assert.deepEqual(snapshot(repo), before);
  assert.equal(await readFile(path.join(project, 'bracket.py'), 'utf8'), 'thickness = 9\n');
  assert.equal(existsSync(`${repo}-trials`), false);
});

test('no repository, no commits, a detached HEAD and an uncommitted project folder are refused', async () => {
  const bare = path.join(sandbox, 'no repo');
  await mkdir(bare);
  await assert.rejects(startTrial(bare, spec()), refused('no-repository'));

  const empty = path.join(sandbox, 'no commits');
  await mkdir(empty);
  git(empty, 'init', '-q');
  await assert.rejects(startTrial(empty, spec()), refused('no-commits'));

  const { repo, project } = await makeRepo();
  await mkdir(path.join(repo, 'out', 'inner'), { recursive: true });
  await assert.rejects(startTrial(path.join(repo, 'out', 'inner'), spec()), refused('project-not-committed'));
  git(repo, 'checkout', '-q', '--detach');
  await assert.rejects(startTrial(project, spec()), refused('detached-head'));
  assert.equal(existsSync(`${repo}-trials`), false);
});

test('an unfinished merge in the project is refused', async () => {
  const { repo, project } = await makeRepo();
  git(repo, 'checkout', '-qb', 'other');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'other');
  git(repo, 'checkout', '-q', 'main');
  git(repo, 'merge', '-q', '--no-ff', '--no-commit', 'other');
  await assert.rejects(startTrial(project, spec()), refused('operation-in-progress'));
  assert.equal(existsSync(path.join(repo, '.git', 'MERGE_HEAD')), true);
});

test('an existing branch or folder with the same name is left alone', async () => {
  const { repo, project } = await makeRepo();
  git(repo, 'branch', 'trial/Lighter-Bracket');
  const folder = path.join(`${repo}-trials`, 'lighter-bracket-2');
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, 'mine.txt'), 'keep');
  const trial = await startTrial(project, spec());
  assert.equal(trial.id, 'lighter-bracket-3');
  assert.equal(await readFile(path.join(folder, 'mine.txt'), 'utf8'), 'keep');

  const blocked = await makeRepo();
  git(blocked.repo, 'branch', 'trial');
  await assert.rejects(startTrial(blocked.project, spec()), refused('branch-name-taken'));
});

test('a title with shell characters is only text', async () => {
  const { repo, project } = await makeRepo();
  const title = '"; touch pwned & $(touch pwned) `x` %PATH% | --force \n -D main';
  const { trial, score } = await startedAndScored(project, undefined, { title });
  assert.match(trial.id, /^[a-z0-9][a-z0-9-]*$/);
  await acceptTrial(project, trial.id, score);
  assert.equal(existsSync(path.join(repo, 'pwned')), false);
  assert.match(git(repo, 'log', '-1', '--format=%B'), /\$\(touch pwned\)/);
  const reserved = await startTrial(project, spec({ title: 'AUX' }));
  assert.equal(reserved.id, 'trial-aux');
  assert.equal((await startTrial(project, spec({ title: '支架' }))).id, 'trial');
});

test('a bad goal or baseline is refused before Git is touched', async () => {
  const { repo, project } = await makeRepo();
  const bad = [
    { title: '  ' },
    { goal: { metric: 'mass', direction: 'sideways', minDelta: 1 } },
    { goal: { metric: 'mass', direction: 'down', minDelta: 0 } },
    { goal: { metric: 'other', direction: 'down', minDelta: 1 } },
    { mayWorsen: ['mass'] },
    { mayWorsen: 'mass' },
    { baseline: undefined },
    { baseline: { ...spec().baseline, lockSha256: undefined } },
    { baseline: { metrics: { mass: metric(null) }, results: [], lockSha256 } },
    { baseline: { metrics: { mass: metric('d'.repeat(64), 'sha256') }, results: [], lockSha256 } },
    { baseline: { metrics: { mass: metric(1) }, results: [check('a', 'pass'), check('a', 'fail')], lockSha256 } },
    { baseline: { metrics: { mass: metric(1) }, results: [check('a', 'maybe')], lockSha256 } },
  ];
  for (const extra of bad) await assert.rejects(startTrial(project, spec(extra)), { code: 'INVALID_TRIAL' });
  assert.equal(git(repo, 'branch', '--list', 'trial/*'), '');
});

test('starting a trial runs no hook, because an agent may start one without a click', async () => {
  const { repo, project } = await makeRepo();
  await addHook(repo, 'post-checkout', 'echo ran > "$(git rev-parse --git-common-dir)/hook-ran"; exit 1');
  const trial = await startTrial(project, spec());
  assert.deepEqual(trial.warnings, []);
  assert.equal(existsSync(path.join(repo, '.git', 'hook-ran')), false);
  assert.equal(git(trial.worktreePath, 'status', '--porcelain'), '');
  assert.equal(git(trial.worktreePath, 'symbolic-ref', '--short', 'HEAD'), trial.branch);
});

test('tracked files too long for Windows refuse the trial unless core.longpaths is on', { skip: !isWindows && 'Windows only' }, async () => {
  const pad = Math.max(1, 175 - sandbox.length);
  const dir = path.join(sandbox, 'l'.repeat(pad), 'p');
  const { repo, project } = await makeRepo({ dir });
  await commitFile(repo, path.join('d'.repeat(40), 'f'.repeat(30)));
  await assert.rejects(startTrial(project, spec()), refused('path-too-long'));
  assert.equal(git(repo, 'branch', '--list', 'trial/*'), '');
  assert.equal(existsSync(`${repo}-trials`), false);

  git(repo, 'config', 'core.longpaths', 'true');
  const { trial, score } = await startedAndScored(project);
  assert.ok(path.join(trial.worktreePath, 'd'.repeat(40), 'f'.repeat(30)).length > 260);
  await acceptTrial(project, trial.id, score);

  // An untracked long file must still count as work to keep.
  const second = await startTrial(project, spec({ title: 'Again' }));
  const longFile = path.join(second.worktreePath, 'd'.repeat(40), 'notes'.repeat(10));
  await writeFile(longFile, 'keep');
  const result = await rejectTrial(project, second.id, 'no');
  assert.equal(result.worktree.removed, false);
  assert.equal(await readFile(longFile, 'utf8'), 'keep');
});

async function commitFile(repo, file, text = 'x\n') {
  await mkdir(path.dirname(path.join(repo, file)), { recursive: true });
  await writeFile(path.join(repo, file), text);
  git(repo, 'add', '-A', '-f');
  git(repo, 'commit', '-qm', `add ${path.basename(file).slice(0, 20)}`);
}

// ---------- accepting ----------

test('accept merges the scored commit with a merge commit and keeps the branch', async () => {
  const { repo, project } = await makeRepo();
  const { trial, score } = await startedAndScored(project);
  const done = await acceptTrial(project, trial.id, score);
  assert.equal(done.status, 'accepted');
  assert.equal(done.mergeCommit, git(repo, 'rev-parse', 'main'));
  assert.equal(git(repo, 'log', '-1', '--format=%P'), `${trial.baseCommit} ${trial.headCommit}`);
  assert.equal(git(repo, 'rev-parse', trial.branch), trial.headCommit);
  assert.equal(await readFile(path.join(project, 'bracket.py'), 'utf8'), 'thickness = 2\n');
  assert.equal(existsSync(trial.worktreePath), true);
  await assert.rejects(acceptTrial(project, trial.id, score), refused('trial-closed'));
  await assert.rejects(rejectTrial(project, trial.id, 'late'), refused('trial-closed'));
});

test('a refused, forged, foreign or outdated score does not merge', async () => {
  const { repo, project } = await makeRepo();
  const { trial, score } = await startedAndScored(project);
  const before = snapshot(repo);
  for (const bad of [undefined, null, {}, { ...score, accept: false }, { ...score, accept: 'yes' }, { ...score, reasons: ['x'] }, { ...score, reasons: undefined }]) {
    await assert.rejects(acceptTrial(project, trial.id, bad), refused('not-accepted'));
  }
  await assert.rejects(acceptTrial(project, trial.id, { ...score, trialId: 'other' }), refused('score-mismatch'));
  await assert.rejects(acceptTrial(project, trial.id, { ...score, commit: undefined }), refused('score-mismatch'));
  for (const lockState of [undefined, { ...locked, state: 'pending' }, { ...locked, sha256: 'e'.repeat(64) }]) {
    await assert.rejects(acceptWithLock(project, trial.id, score, { lockState }), refused('lock-changed'));
  }
  await assert.rejects(acceptWithLock(project, trial.id, score), refused('lock-changed'));
  assert.deepEqual(snapshot(repo), before);

  await commitInTrial(trial, 'extra.py', 'y\n');
  const moved = snapshot(repo);
  await assert.rejects(acceptTrial(project, trial.id, score), refused('trial-moved'));
  assert.deepEqual(snapshot(repo), moved);
});

test('a base branch that moved, conflicting or not, refuses and changes neither side', async () => {
  const { repo, project } = await makeRepo();
  const { trial, score } = await startedAndScored(project);
  await commitFile(repo, 'bracket.py', 'thickness = 7\n');
  const before = snapshot(repo);
  await assert.rejects(acceptTrial(project, trial.id, score), refused('base-moved'));
  assert.deepEqual(snapshot(repo), before);
  assert.equal(await readFile(path.join(project, 'bracket.py'), 'utf8'), 'thickness = 7\n');
});

test('accept refuses when the project is dirty, on another branch or detached', async () => {
  const { repo, project } = await makeRepo();
  const { trial, score } = await startedAndScored(project);
  await writeFile(path.join(project, 'bracket.py'), 'mine\n');
  await assert.rejects(acceptTrial(project, trial.id, score), refused('project-dirty'));
  assert.equal(await readFile(path.join(project, 'bracket.py'), 'utf8'), 'mine\n');
  await writeFile(path.join(project, 'bracket.py'), 'thickness = 3\n');
  git(repo, 'checkout', '-qb', 'elsewhere');
  await assert.rejects(acceptTrial(project, trial.id, score), refused('wrong-branch'));
  git(repo, 'checkout', '-q', '--detach');
  await assert.rejects(acceptTrial(project, trial.id, score), refused('detached-head'));
});

test('accept refuses loose edits in the trial and a trial whose history was replaced', async () => {
  const { repo, project } = await makeRepo();
  await commitFile(repo, 'second.py');
  const { trial, score } = await startedAndScored(project);
  await writeFile(path.join(trial.projectDir, 'loose.py'), 'x');
  await assert.rejects(acceptTrial(project, trial.id, score), refused('trial-dirty'));
  await rm(path.join(trial.projectDir, 'loose.py'));

  git(trial.worktreePath, 'reset', '-q', '--hard', 'main~1');
  await commitInTrial(trial, 'bracket.py', 'thickness = 1\n');
  const now = await readTrial(project, trial.id);
  await assert.rejects(acceptTrial(project, trial.id, scoreTrial(now, goodRun())), refused('history-replaced'));
});

test('accept refuses when the trial folder left its branch', async () => {
  const { project } = await makeRepo();
  const { trial, score } = await startedAndScored(project);
  git(trial.worktreePath, 'checkout', '-q', '--detach');
  assert.match((await readTrial(project, trial.id)).problem, /not on its branch/);
  await assert.rejects(acceptTrial(project, trial.id, score), refused('trial-folder'));
  const result = await rejectTrial(project, trial.id, 'no');
  assert.equal(result.worktree.removed, false);
  assert.equal(existsSync(trial.worktreePath), true);
});

test('a merge conflict is aborted and both sides stay as they were', async () => {
  const { repo } = await makeRepo();
  git(repo, 'checkout', '-qb', 'side');
  await commitFile(repo, 'bracket.py', 'side\n');
  git(repo, 'checkout', '-q', 'main');
  await commitFile(repo, 'bracket.py', 'main\n');
  const before = snapshot(repo);
  const result = await mergeOrAbort(repo, git(repo, 'rev-parse', 'side'), 'try it', 'main');
  assert.equal(result.merged, false);
  assert.deepEqual(result.conflicts, ['bracket.py']);
  assert.equal(result.restored, true);
  assert.deepEqual(snapshot(repo), before);
  assert.equal(await readFile(path.join(repo, 'bracket.py'), 'utf8'), 'main\n');
});

test('a program called git in the project is never started', { skip: !isWindows && 'Windows only' }, async () => {
  const { repo, project } = await makeRepo();
  await writeFile(path.join(project, 'git.exe'), 'not a program');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'bait');
  assert.equal((await startTrial(project, spec())).status, 'open');
});

test('IDE settings are guarded like cards and checks', async () => {
  const { project } = await makeRepo();
  const { id, projectDir } = await startTrial(project, spec());
  await writeFile(path.join(projectDir, 'cad-ide.json'), '{ "materials": { "densities": { "6061-T6": 0.1 } } }');
  git(projectDir, 'add', '-A');
  git(projectDir, 'commit', '-qm', 'lighter metal');
  const trial = await readTrial(project, id);
  assert.deepEqual(trial.guardedChanges, ['cad-ide.json']);
  assert.deepEqual(trial.changedFiles, ['cad-ide.json']);
});

test('the merge runs no hook, because one could change what was scored, and says so', async () => {
  const { repo, project } = await makeRepo();
  const { trial, score } = await startedAndScored(project);
  await addHook(repo, 'pre-merge-commit', 'echo thickness = 9 > bracket.py; git add -A');
  await addHook(repo, 'post-merge', 'echo thickness = 9 > bracket.py');
  const done = await acceptTrial(project, trial.id, score);
  assert.match(done.warnings.join(' '), /hooks \(pre-merge-commit, post-merge\) were not run/);
  assert.equal(git(repo, 'rev-parse', 'main^{tree}'), git(repo, 'rev-parse', `${trial.headCommit}^{tree}`));
  assert.equal(await readFile(path.join(project, 'bracket.py'), 'utf8'), 'thickness = 2\n');
});

test('a repository that names its own filter or merge driver gets no trial until the person decides', async () => {
  const { repo, project } = await makeRepo();
  const { trial, score } = await startedAndScored(project);
  for (const key of ['filter.x.clean', 'filter.x.smudge', 'merge.x.driver']) {
    git(repo, 'config', key, 'sh -c "exit 1"');
    await assert.rejects(startTrial(project, spec()), (err) => refused('project-programs')(err) && /git config --local --unset-all/.test(err.message));
    await assert.rejects(acceptTrial(project, trial.id, score), refused('project-programs'));
    git(repo, 'config', '--unset-all', key);
  }
  assert.equal((await acceptTrial(project, trial.id, score)).status, 'accepted');
});

test('merge settings that would stash, squash or drop the change are overridden', async () => {
  const { repo, project } = await makeRepo();
  git(repo, 'config', 'merge.autoStash', 'true');
  git(repo, 'config', 'merge.ff', 'only');
  git(repo, 'config', 'branch.main.mergeOptions', '--squash --strategy=ours');
  const { trial, score } = await startedAndScored(project);
  const done = await acceptTrial(project, trial.id, score);
  assert.equal(git(repo, 'rev-parse', 'main^{tree}'), git(repo, 'rev-parse', `${trial.headCommit}^{tree}`));
  assert.deepEqual(done.warnings, []);
});

test('an ignored or hidden local file that the merge would overwrite refuses the merge', async () => {
  const { repo, project } = await makeRepo();
  const { trial, score } = await startedAndScored(project, [['bracket.py', 'thickness = 2\n'], ['wifi.secret', 'theirs\n'], ['out/part.step', 'theirs\n']]);
  await mkdir(path.join(project, 'out'));
  await writeFile(path.join(project, 'out', 'part.step'), 'mine\n');
  await assert.rejects(acceptTrial(project, trial.id, score), refused('would-overwrite'));
  assert.equal(await readFile(path.join(project, 'out', 'part.step'), 'utf8'), 'mine\n');
  await rm(path.join(project, 'out'), { recursive: true });
  await writeFile(path.join(project, 'wifi.secret'), 'mine\n');
  await assert.rejects(acceptTrial(project, trial.id, score), (err) => {
    refused('would-overwrite')(err);
    assert.deepEqual(err.files, ['wifi.secret']);
    return true;
  });
  assert.equal(await readFile(path.join(project, 'wifi.secret'), 'utf8'), 'mine\n');
  await rm(path.join(project, 'wifi.secret'));

  git(repo, 'update-index', '--assume-unchanged', 'bracket.py');
  await writeFile(path.join(project, 'bracket.py'), 'hidden edit\n');
  await assert.rejects(acceptTrial(project, trial.id, score), refused('would-overwrite'));
  assert.equal(await readFile(path.join(project, 'bracket.py'), 'utf8'), 'hidden edit\n');
});

test('a trial cannot carry checks, cards or IDE state into the project', async () => {
  for (const file of ['.cad-ide/design/checks.lock.json', 'design/checks.json']) {
    const { repo, project } = await makeRepo({ sub: 'parts' });
    const { id } = await startTrial(project, spec());
    await commitInTrial(await readTrial(project, id), file, '{}\n');
    const trial = await readTrial(project, id);
    assert.deepEqual(trial.guardedChanges, [`parts/${file}`]);
    const score = scoreTrial(trial, goodRun());
    assert.equal(score.accept, false);
    assert.match(score.reasons.join(), new RegExp(file.replaceAll('.', '\\.')));
    const before = snapshot(repo);
    await assert.rejects(acceptTrial(project, id, { ...score, accept: true, reasons: [] }), refused('changes-design'));
    assert.deepEqual(snapshot(repo), before);
  }
});

test('two trials are independent, and accepting one makes the other start again', async () => {
  const { repo, project } = await makeRepo();
  const [a, b] = await Promise.all([startTrial(project, spec()), startTrial(project, spec())]);
  assert.notEqual(a.id, b.id);
  await commitInTrial(a, 'a.py');
  await commitInTrial(b, 'b.py');
  const { trials, errors } = await listTrials(project);
  assert.deepEqual(errors, []);
  assert.equal(trials.length, 2);
  const outcomes = await Promise.allSettled(trials.map((t) => acceptTrial(project, t.id, scoreTrial(t, goodRun()))));
  assert.deepEqual(outcomes.map((o) => o.status).sort(), ['fulfilled', 'rejected']);
  refused('base-moved')(outcomes.find((o) => o.status === 'rejected').reason);
  assert.equal(git(repo, 'rev-list', '--merges', '--count', 'main'), '1');
});

// ---------- rejecting ----------

test('reject keeps the branch and removes a clean folder', async () => {
  const { repo, project } = await makeRepo();
  const { trial } = await startedAndScored(project);
  await assert.rejects(rejectTrial(project, trial.id, ' '), { code: 'INVALID_TRIAL' });
  const done = await rejectTrial(project, trial.id, 'too floppy');
  assert.equal(done.status, 'rejected');
  assert.equal(done.reason, 'too floppy');
  assert.equal(done.worktree.removed, true);
  assert.equal(existsSync(trial.worktreePath), false);
  assert.equal(git(repo, 'rev-parse', trial.branch), trial.headCommit);
  assert.equal(git(repo, 'status', '--porcelain', '--', 'bracket.py'), '');
});

test('reject never removes a folder that holds changed, untracked, ignored or hidden files', async () => {
  const { project } = await makeRepo();
  const cases = {
    changed: async (t) => writeFile(path.join(t.projectDir, 'bracket.py'), 'edit\n'),
    untracked: async (t) => writeFile(path.join(t.projectDir, 'note.txt'), 'n'),
    ignored: async (t) => {
      await mkdir(path.join(t.projectDir, 'out'));
      await writeFile(path.join(t.projectDir, 'out', 'part.step'), 's');
    },
    hidden: async (t) => {
      git(t.worktreePath, 'update-index', '--assume-unchanged', 'bracket.py');
      await writeFile(path.join(t.projectDir, 'bracket.py'), 'edit\n');
    },
  };
  for (const [title, edit] of Object.entries(cases)) {
    const trial = await startTrial(project, spec({ title }));
    await edit(trial);
    const done = await rejectTrial(project, trial.id, 'no');
    assert.equal(done.status, 'rejected', title);
    assert.equal(done.worktree.removed, false, title);
    assert.ok(done.worktree.files.length > 0, title);
    assert.equal(existsSync(trial.projectDir), true, title);
  }
});

// ---------- submodules ----------

test('submodules: missing content is warned about, pointer changes are refused, the folder is kept', async () => {
  const library = await makeRepo({ name: 'library' });
  const { repo, project } = await makeRepo();
  git(repo, 'submodule', '--quiet', 'add', library.repo, 'vendor lib');
  git(repo, 'commit', '-qm', 'add library');
  const { trial, score } = await startedAndScored(project);
  assert.match(trial.warnings.join('\n'), /vendor lib/);

  await writeFile(path.join(repo, 'vendor lib', 'loose.txt'), 'x');
  await assert.rejects(startTrial(project, spec()), refused('project-dirty'));
  await assert.rejects(acceptTrial(project, trial.id, score), refused('project-dirty'));
  await rm(path.join(repo, 'vendor lib', 'loose.txt'));

  const fakeCommit = git(repo, 'rev-parse', 'HEAD');
  git(trial.worktreePath, 'update-index', '--cacheinfo', `160000,${fakeCommit},vendor lib`);
  git(trial.worktreePath, 'commit', '-qm', 'move pointer');
  const moved = await readTrial(project, trial.id);
  await assert.rejects(acceptTrial(project, trial.id, scoreTrial(moved, goodRun())), refused('changes-submodule'));

  // Empty submodule folders hold nothing to lose, so this folder can go.
  assert.equal((await rejectTrial(project, trial.id, 'no')).worktree.removed, true);

  // A filled one looks clean to the outer repository but holds its own work.
  const second = await startTrial(project, spec({ title: 'Filled' }));
  const inside = path.join(second.worktreePath, 'vendor lib');
  git(sandbox, 'clone', '-q', library.repo, inside);
  await mkdir(path.join(inside, 'out'));
  await writeFile(path.join(inside, 'out', 'notes.txt'), 'keep');
  assert.equal(git(second.worktreePath, 'status', '--porcelain'), '');
  const done = await rejectTrial(project, second.id, 'no');
  assert.equal(done.worktree.removed, false);
  assert.deepEqual(done.worktree.files, ['vendor lib']);
  assert.equal(await readFile(path.join(inside, 'out', 'notes.txt'), 'utf8'), 'keep');
});

test('a project that is itself a submodule works, with a warning about the outer repository', async () => {
  const library = await makeRepo({ name: 'library' });
  const outer = await makeRepo();
  git(outer.repo, 'submodule', '--quiet', 'add', library.repo, 'lib');
  git(outer.repo, 'commit', '-qm', 'add library');
  const project = path.join(outer.repo, 'lib');
  const { trial, score } = await startedAndScored(project);
  assert.match(trial.warnings.join('\n'), /inside another repository/);
  await acceptTrial(project, trial.id, score);
  assert.equal(await readFile(path.join(project, 'bracket.py'), 'utf8'), 'thickness = 2\n');
});

// ---------- records ----------

test('unsafe or unknown ids are refused and a broken record is reported, not hidden', async () => {
  const { project } = await makeRepo();
  await startTrial(project, spec());
  for (const id of ['../x', 'a/b', 'a\\b', '', null, '-D', 'a..b']) {
    await assert.rejects(readTrial(project, id), { code: 'EPATH_TRAVERSAL' });
    await assert.rejects(acceptTrial(project, id, {}), { code: 'EPATH_TRAVERSAL' });
    await assert.rejects(rejectTrial(project, id, 'x'), { code: 'EPATH_TRAVERSAL' });
  }
  await assert.rejects(readTrial(project, 'nope'), { code: 'NOT_FOUND' });
  await writeFile(path.join(project, '.cad-ide', 'design', 'trials', 'broken.json'), '{');
  const { trials, errors } = await listTrials(project);
  assert.equal(trials.length, 1);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].id, 'broken');
});

test('Git variables inherited from a hook do not redirect the work', async () => {
  const other = await makeRepo();
  const { repo, project } = await makeRepo();
  process.env.GIT_DIR = path.join(other.repo, '.git');
  let trial;
  try {
    trial = await startTrial(project, spec());
  } finally {
    delete process.env.GIT_DIR;
  }
  assert.equal(git(repo, 'rev-parse', '--verify', trial.branch), trial.baseCommit);
  assert.equal(git(other.repo, 'branch', '--list', 'trial/*'), '');
});

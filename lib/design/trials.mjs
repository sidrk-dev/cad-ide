// Trials: one design change on its own Git branch, in a folder beside the
// project, merged only when its score is good. This runs Git on the user's own
// project, so it never stashes, forces, cleans or deletes a branch. The one
// command that resets anything is `git merge --abort`, and only for a merge
// started here on a clean project. When in doubt it refuses and says why.
//
// Order of use: startTrial, commit in the trial folder, readTrial, measure,
// scoreTrial(thatTrial, ...), acceptTrial. Read the trial BEFORE measuring: the
// score belongs to the commit that was read. Limits, lock and card approvals must
// come from the main project, never from the trial folder, which agents can edit.
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { replaceFile } from '../replace-file.mjs';
import { fileProgramsOf, runGit } from '../safe-git.mjs';
import { plainText } from '../plain-text.mjs';
import { canonicalJson, sha256 } from './log.mjs';

const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const LOCK_HASH_RE = /^[0-9a-f]{64}$/;
const COMMIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const WINDOWS_DEVICE_RE = /^(?:con|prn|aux|nul|com\d|lpt\d)$/;
const CHECK_STATUSES = new Set(['pass', 'fail', 'skipped']);
const SUBMODULE_MODE = '160000';
const STATE_DIR = '.cad-ide';
const DESIGN_DIR = 'design';
const MAX_SLUG = 40;
const MAX_TITLE = 200;
// Commands that write are never cut off: on Windows the timeout stops only the
// launcher, and the real Git would carry on behind us.
const NO_TIMEOUT = 0;
const WINDOWS_MAX_FILE = 259;
const WINDOWS_MAX_DIR = 247;
const isWindows = process.platform === 'win32';
const foldsCase = isWindows || process.platform === 'darwin';

// ---------- errors ----------

function codedError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code }, extra);
}
const invalid = (message) => codedError('INVALID_TRIAL', message);
/** `reason` is a stable word for callers; `files` lists what is in the way. */
const refusal = (reason, message, extra) => codedError('TRIAL_REFUSED', message, { reason, ...extra });

function assertSafeId(id) {
  if (typeof id !== 'string' || id.includes('..') || !SAFE_ID_RE.test(id)) {
    throw codedError('EPATH_TRAVERSAL', 'Invalid trial id: contains unsafe characters or path traversal');
  }
  return id;
}

function listFiles(files, max = 10) {
  const shown = files.slice(0, max).join(', ');
  return files.length > max ? `${shown} and ${files.length - max} more` : shown;
}

// ---------- git ----------

const tryGit = (cwd, args, { longPaths = true, config = {}, ...rest } = {}) => (
  runGit(cwd, args, { ...rest, config: { ...(longPaths ? { 'core.longpaths': 'true' } : {}), ...config } }));

async function git(cwd, args, options) {
  const result = await tryGit(cwd, args, options);
  if (!result.ok) throw codedError('GIT_FAILED', `git ${args[0]} failed: ${result.message}`);
  return result.stdout;
}

const splitZ = (text) => text.split('\0').filter(Boolean);

async function commitOf(cwd, rev) {
  const { ok, stdout } = await tryGit(cwd, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`]);
  return ok ? stdout.trim() : null;
}

async function branchOf(cwd) {
  const { ok, stdout } = await tryGit(cwd, ['symbolic-ref', '--quiet', 'HEAD']);
  const ref = stdout.trim();
  return ok && ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : null;
}

/** Changed and untracked files, plus ignored ones on request. Repo-relative. */
async function fileStatus(cwd, { ignored = false } = {}) {
  const out = await git(cwd, [
    'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--ignore-submodules=dirty',
    ...(ignored ? ['--ignored=matching'] : []),
  ]);
  const changed = [];
  const ignoredFiles = [];
  for (const entry of splitZ(out)) (entry.startsWith('!!') ? ignoredFiles : changed).push(entry.slice(3));
  // Git would look into submodules with their own settings, which can name programs too.
  for (const sub of await submodulePaths(cwd, 'HEAD').catch(() => [])) {
    if (changed.includes(sub) || !(await exists(path.join(cwd, sub, '.git')))) continue;
    if ((await fileStatus(path.join(cwd, sub))).changed.length) changed.push(sub);
  }
  return { changed, ignored: ignoredFiles };
}

/** Files on disk marked assume-unchanged or skip-worktree: status cannot see edits to them. */
async function hiddenFiles(top) {
  const hidden = [];
  for (const entry of splitZ(await git(top, ['ls-files', '-v', '-z']))) {
    const flag = entry[0];
    if (flag !== 'S' && flag === flag.toUpperCase()) continue;
    if (await exists(path.join(top, entry.slice(2)))) hidden.push(entry.slice(2));
  }
  return hidden;
}

async function unfinishedOperation(cwd) {
  const names = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'BISECT_LOG'];
  const out = await git(cwd, ['rev-parse', ...names.flatMap((name) => ['--git-path', name])]);
  const paths = out.split(/\r?\n/).filter(Boolean);
  for (let i = 0; i < names.length; i += 1) {
    if (await exists(path.resolve(cwd, paths[i]))) return names[i];
  }
  return null;
}

async function submodulePaths(top, commit) {
  const entries = splitZ(await git(top, ['ls-tree', '-r', '-z', '--full-tree', commit]));
  return entries.filter((e) => e.startsWith(SUBMODULE_MODE)).map((e) => e.slice(e.indexOf('\t') + 1));
}

// ---------- paths ----------

async function exists(file) {
  try {
    await lstat(file);
    return true;
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return false;
    throw err;
  }
}

const foldCase = (text) => (foldsCase ? text.toLowerCase() : text);

async function samePath(a, b) {
  const real = async (p) => realpath(p).catch(() => path.resolve(p));
  return foldCase(await real(a)) === foldCase(await real(b));
}

function isInside(baseDir, candidate) {
  const rel = path.relative(baseDir, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** Where the project sits in its repository. Throws a refusal when it is in none. */
export async function openRepo(rootDir) {
  if (typeof rootDir !== 'string' || !rootDir || rootDir.includes('\0')) throw invalid('rootDir is required');
  const rootReal = await realpath(path.resolve(rootDir));
  const found = await tryGit(rootReal, ['rev-parse', '--show-toplevel']);
  if (!found.ok) {
    if (/not a git repository|must be run in a work tree/i.test(found.message)) {
      throw refusal('no-repository', 'Trials need the project to be in a Git repository. Run "git init" and commit first.');
    }
    throw refusal('git-error', `Git cannot read this project: ${found.message}`);
  }
  const top = path.resolve(found.stdout.replace(/\r?\n$/, ''));
  const prefix = (await git(rootReal, ['rev-parse', '--show-prefix'])).replace(/\r?\n$/, '');
  const commonDir = (await git(rootReal, ['rev-parse', '--git-common-dir'])).replace(/\r?\n$/, '');
  return {
    rootReal,
    top,
    prefix, // '' or 'parts/arm/'
    lockKey: foldCase(await realpath(path.resolve(rootReal, commonDir))),
    trialsRoot: path.join(path.dirname(top), `${path.basename(top)}-trials`),
  };
}

const worktreePathOf = (repo, id) => path.join(repo.trialsRoot, id);
const branchName = (id) => `trial/${id}`;
/** The IDE writes its own state here while the project is open; it is not the user's work. */
const isIdeState = (repo, file) => foldCase(file).startsWith(foldCase(`${repo.prefix}${STATE_DIR}/`));

/**
 * Cards, checks, IDE records and settings decide whether a trial is good, so a trial may not change
 * them. cad-ide.json sets material densities and names programs that later run on a click, and
 * .gitattributes can make the files that Git writes differ from the ones that were scored.
 */
function isGuarded(repo, file) {
  const name = file.toLowerCase();
  if (['cad-ide.json', '.gitattributes'].includes(path.posix.basename(name))) return true;
  const design = `${repo.prefix}${DESIGN_DIR}`.toLowerCase();
  return name === design || name.startsWith(`${design}/`) || name.split('/').includes(STATE_DIR);
}

async function userChanges(repo, dir) {
  const { changed } = await fileStatus(dir);
  return changed.filter((file) => !isIdeState(repo, file));
}

// ---------- records ----------

async function recordsDir(rootReal, { create = false } = {}) {
  const dir = path.join(rootReal, STATE_DIR, 'design', 'trials');
  if (create) await mkdir(dir, { recursive: true });
  let real;
  try {
    real = await realpath(dir);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  if (!isInside(rootReal, real)) throw codedError('EPATH_TRAVERSAL', 'Trials directory escapes the project');
  return real;
}

async function writeRecord(rootReal, record) {
  const file = path.join(await recordsDir(rootReal, { create: true }), `${record.id}.json`);
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(tmp, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  await replaceFile(tmp, file);
}

async function readRecord(rootReal, id) {
  const dir = await recordsDir(rootReal);
  let text;
  try {
    if (dir) text = await readFile(path.join(dir, `${id}.json`), 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  if (text === undefined) throw codedError('NOT_FOUND', `Trial "${id}" not found`);
  let record;
  try {
    record = JSON.parse(text);
  } catch {
    throw codedError('BROKEN_RECORD', `The record of trial "${id}" is not valid JSON`);
  }
  if (record?.id !== id || !COMMIT_RE.test(record.baseCommit) || typeof record.baseBranch !== 'string') {
    throw codedError('BROKEN_RECORD', `The record of trial "${id}" is incomplete`);
  }
  return record;
}

// One trial operation at a time per repository, so two accepts cannot interleave.
const queues = new Map();
function exclusively(key, work) {
  const run = (queues.get(key) ?? Promise.resolve()).then(work);
  const settled = run.catch(() => {}).then(() => {
    if (queues.get(key) === settled) queues.delete(key);
  });
  queues.set(key, settled);
  return run;
}

// ---------- validation ----------

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const finiteValue = (metrics, name) => {
  const value = isObject(metrics) && Object.hasOwn(metrics, name) ? metrics[name]?.value : undefined;
  return Number.isFinite(value) ? value : null;
};

function validateSpec({ title, goal, mayWorsen = [], baseline, design = null, expectBase = null } = {}) {
  const cleanTitle = typeof title === 'string' ? plainText(title) : '';
  if (!cleanTitle || cleanTitle.length > MAX_TITLE) throw invalid(`title must be 1 to ${MAX_TITLE} characters`);
  if (!isObject(goal) || typeof goal.metric !== 'string' || !goal.metric) throw invalid('goal.metric is required');
  if (!['down', 'up', 'exists'].includes(goal.direction)) throw invalid('goal.direction must be "down", "up", or "exists" for something that has no value yet');
  const isNew = goal.direction === 'exists';
  if (!isNew && (!Number.isFinite(goal.minDelta) || goal.minDelta <= 0)) throw invalid('goal.minDelta must be a number above 0');
  if (!Array.isArray(mayWorsen) || mayWorsen.some((name) => typeof name !== 'string' || !name)) {
    throw invalid('mayWorsen must be a list of metric names');
  }
  if (mayWorsen.includes(goal.metric)) throw invalid('the goal metric cannot also be allowed to worsen');
  if (!isObject(baseline) || !isObject(baseline.metrics) || !Array.isArray(baseline.results)) {
    throw invalid('baseline needs metrics and results');
  }
  if (!isNew && finiteValue(baseline.metrics, goal.metric) === null) {
    throw invalid(`baseline has no value for the goal metric "${goal.metric}"`);
  }
  if (isNew && finiteValue(baseline.metrics, goal.metric) !== null) {
    throw invalid(`"${goal.metric}" has a value already. Use the direction "down" or "up"`);
  }
  if (isNew && !/^(?!(?:board|joint|geometry|cards?)\.).+\.massG$/.test(goal.metric)) throw invalid('A goal of the kind "exists" names the mass of a new part, such as "bracket.massG"');
  if (!LOCK_HASH_RE.test(baseline.lockSha256 ?? '')) {
    throw invalid('baseline.lockSha256 is required: lock the checks before starting a trial');
  }
  const ids = new Set();
  for (const result of baseline.results) {
    if (typeof result?.id !== 'string' || !result.id || ids.has(result.id) || !CHECK_STATUSES.has(result.status)) {
      throw invalid('each baseline result needs its own id and a status of pass, fail or skipped');
    }
    ids.add(result.id);
  }
  return {
    title: cleanTitle,
    goal: { metric: goal.metric, direction: goal.direction, ...(isNew ? {} : { minDelta: goal.minDelta }) },
    mayWorsen: [...new Set(mayWorsen)],
    baseline: { metrics: baseline.metrics, results: baseline.results, lockSha256: baseline.lockSha256 },
    ...(design ? { design } : {}),
    expectBase,
  };
}

function slugOf(title) {
  const slug = title.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '')
    .slice(0, MAX_SLUG).replace(/-+$/, '');
  if (!slug) return 'trial';
  return WINDOWS_DEVICE_RE.test(slug) ? `trial-${slug}` : slug;
}

// ---------- start ----------

async function freeId(repo, title) {
  const refs = (await git(repo.top, ['for-each-ref', '--format=%(refname)', 'refs/heads/trial', 'refs/heads/trial/']))
    .split(/\r?\n/).filter(Boolean).map((ref) => ref.slice('refs/heads/'.length).toLowerCase());
  if (refs.includes('trial')) {
    throw refusal('branch-name-taken', 'A branch named "trial" exists, so Git cannot create "trial/..." branches. Rename it first.');
  }
  const records = await recordsDir(repo.rootReal);
  const slug = slugOf(title);
  for (let n = 1; n < 1000; n += 1) {
    const id = n === 1 ? slug : `${slug}-${n}`;
    const branch = branchName(id);
    if (refs.some((ref) => ref === branch || ref.startsWith(`${branch}/`))) continue;
    if (await exists(worktreePathOf(repo, id))) continue;
    if (records && await exists(path.join(records, `${id}.json`))) continue;
    return id;
  }
  throw refusal('branch-name-taken', `Too many trials are named "${slug}". Use another title.`);
}

/** Git for Windows skips files it cannot open; a later commit would then delete them. */
async function assertPathsFit(repo, worktreePath, commit) {
  if (!isWindows) return;
  const advice = 'Move the project to a shorter path';
  if (worktreePath.length + 1 + repo.prefix.length > WINDOWS_MAX_DIR) {
    throw refusal('path-too-long', `The trial folder path would be too long for Windows. ${advice}.`);
  }
  const { stdout } = await tryGit(repo.top, ['config', '--type=bool', '--get', 'core.longpaths'], { longPaths: false });
  if (stdout.trim() === 'true') return;
  const files = splitZ(await git(repo.top, ['ls-tree', '-r', '-z', '--name-only', '--full-tree', commit]));
  const tooLong = files.filter((file) => {
    const full = worktreePath.length + 1 + file.length;
    return full > WINDOWS_MAX_FILE || full - path.posix.basename(file).length - 1 > WINDOWS_MAX_DIR;
  });
  if (tooLong.length) {
    throw refusal('path-too-long', `In the trial folder these paths would be too long for Windows: ${listFiles(tooLong, 3)}. ${advice}, or run "git config core.longpaths true".`, { files: tooLong });
  }
}

async function assertTrialsRootUsable(repo) {
  if (path.dirname(repo.top) === repo.top) throw refusal('no-room', 'The repository is a drive root, so there is no folder beside it for trials.');
  let info;
  try {
    info = await lstat(repo.trialsRoot);
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }
  if (!info.isDirectory()) throw refusal('no-room', `${repo.trialsRoot} exists and is not a plain folder.`);
}

/** The project must be on a branch, with commits, clean, and not in the middle of something. */
async function assertProjectReady(repo) {
  const baseCommit = await commitOf(repo.top, 'HEAD');
  if (!baseCommit) throw refusal('no-commits', 'The repository has no commits yet. Commit the project first.');
  const operation = await unfinishedOperation(repo.top);
  if (operation) throw refusal('operation-in-progress', `The project has an unfinished Git operation (${operation}). Finish or abort it first.`);
  const baseBranch = await branchOf(repo.top);
  if (!baseBranch) throw refusal('detached-head', 'The project is not on a branch (detached HEAD). Switch to a branch first.');
  return { baseCommit, baseBranch };
}

/** Programs in the repository's settings are not run, so files could come out different from what was scored. */
async function assertNoFilePrograms(repo) {
  const programs = await fileProgramsOf(repo.top);
  if (!programs.length) return;
  throw refusal('project-programs', `This repository's own Git settings name programs that change files (${listFiles(programs, 3)}), and the app does not run them. If you trust them, move them to your own settings with "git config --global"; otherwise remove them with "git config --local --unset-all". Then try again.`, { files: programs });
}

/** Hooks that Git would have run for a merge. They are left out: one could change what was scored. */
async function mergeHooks(repo) {
  const names = ['pre-merge-commit', 'prepare-commit-msg', 'commit-msg', 'post-merge'];
  const own = await tryGit(repo.top, ['config', '--type=path', '--get-all', 'core.hooksPath']);
  const dirs = [path.join(repo.lockKey, 'hooks'), ...own.stdout.split(/\r?\n/).filter((d) => d && !/cad-ide-no-hooks$/.test(d)).map((d) => path.resolve(repo.top, d))];
  const found = new Set();
  for (const dir of dirs) for (const name of names) if (await exists(path.join(dir, name))) found.add(name);
  return [...found];
}

async function assertProjectClean(repo) {
  const files = await userChanges(repo, repo.top);
  if (files.length) {
    throw refusal('project-dirty', `The project has uncommitted changes: ${listFiles(files)}. Commit them first; nothing was changed.`, { files });
  }
}

export async function startTrial(rootDir, spec) {
  const valid = validateSpec(spec);
  const repo = await openRepo(rootDir);
  return exclusively(repo.lockKey, () => startInRepo(repo, valid));
}

/** Everything that must hold before a trial can start. Returns { top, prefix, baseCommit, baseBranch }. */
export async function readyForTrial(rootDir) {
  const repo = await openRepo(rootDir);
  return { ...repo, ...(await assertStartable(repo)) };
}

async function assertStartable(repo) {
  const { baseCommit, baseBranch } = await assertProjectReady(repo);
  if (repo.prefix && !(await tryGit(repo.top, ['cat-file', '-e', `${baseCommit}:${repo.prefix.slice(0, -1)}`])).ok) {
    throw refusal('project-not-committed', `The project folder ${repo.prefix} is not in the last commit, so a trial would not contain it.`);
  }
  await assertProjectClean(repo);
  await assertNoFilePrograms(repo);
  await assertTrialsRootUsable(repo);
  return { baseCommit, baseBranch };
}

async function startInRepo(repo, { expectBase, ...valid }) {
  const { baseCommit, baseBranch } = await assertStartable(repo);
  if (expectBase && expectBase !== baseCommit) throw refusal('base-moved', 'The project got a new commit while it was being measured. Start the trial again.');

  const id = await freeId(repo, valid.title);
  const branch = branchName(id);
  const worktreePath = worktreePathOf(repo, id);
  await assertPathsFit(repo, worktreePath, baseCommit);

  const warnings = [];
  const missing = await submodulePaths(repo.top, baseCommit);
  if (missing.length) warnings.push(`Submodules are empty in the trial folder: ${listFiles(missing)}. A trial cannot change them.`);
  const outer = await tryGit(path.dirname(repo.top), ['rev-parse', '--show-toplevel']);
  if (outer.ok) warnings.push(`The trial folder is inside another repository (${path.resolve(outer.stdout.trim())}), which will list it as untracked.`);

  // The folder first and the branch second, so a failed checkout leaves no branch.
  const added = await tryGit(repo.top, ['worktree', 'add', '--detach', worktreePath, baseCommit], { timeout: NO_TIMEOUT });
  const folderReady = await exists(path.join(worktreePath, '.git')) && await commitOf(worktreePath, 'HEAD') === baseCommit;
  if (!folderReady) {
    const left = await exists(worktreePath) ? ` A partial folder was left at ${worktreePath}.` : '';
    throw refusal('git-error', `Git could not create the trial folder: ${added.message}.${left}`);
  }
  const branched = await tryGit(worktreePath, ['checkout', '--quiet', '-b', branch], { timeout: NO_TIMEOUT });
  if (await branchOf(worktreePath) !== branch || await commitOf(worktreePath, 'HEAD') !== baseCommit) {
    throw refusal('git-error', `Git could not create the branch ${branch}: ${branched.message}. The folder was left at ${worktreePath}.`);
  }
  const failure = [added, branched].find((result) => !result.ok);
  if (failure) warnings.push(`Git reported while making the trial folder: ${failure.message}`);

  const record = {
    schema: 1, id, status: 'open', ...valid, baseBranch, baseCommit, createdAt: new Date().toISOString(), warnings,
  };
  try {
    await writeRecord(repo.rootReal, record);
  } catch (err) {
    throw codedError('RECORD_FAILED', `Branch ${branch} and folder ${worktreePath} were created, but the trial record was not saved: ${err.message}`);
  }
  return withLiveState(repo, record);
}

// ---------- read ----------

/** What Git says about the trial now. Git is the authority, not the record. */
async function inspect(repo, { id, baseCommit }) {
  const worktreePath = worktreePathOf(repo, id);
  const branch = branchName(id);
  const headCommit = await commitOf(repo.top, `refs/heads/${branch}`);
  const changes = headCommit ? await changedFiles(repo.top, baseCommit, headCommit) : [];
  const guardedChanges = changes.map((change) => change.file).filter((file) => isGuarded(repo, file));
  const state = { headCommit, changedFiles: changes.map((change) => change.file), guardedChanges, uncommitted: [], problem: null };
  let folder = worktreePath;
  if (!(await exists(worktreePath))) {
    // The folder may have been moved with `git worktree move`.
    const blocks = (await git(repo.top, ['worktree', 'list', '--porcelain'])).split(/\r?\n\r?\n/);
    const block = blocks.find((text) => text.split(/\r?\n/).includes(`branch refs/heads/${branch}`));
    folder = block?.split(/\r?\n/)[0].replace(/^worktree /, '');
    if (!folder || !(await exists(folder))) return state;
  }
  const top = await tryGit(folder, ['rev-parse', '--show-toplevel']);
  if (!top.ok || !(await samePath(top.stdout.trim(), folder))) {
    return { ...state, problem: `${folder} is not a working trial folder. Reject this trial and start a new one` };
  }
  if (await branchOf(folder) !== branch) return { ...state, problem: `${folder} is not on its branch ${branch}. Run "git switch ${branch}" there` };
  const operation = await unfinishedOperation(folder);
  if (operation) return { ...state, problem: `${folder} has an unfinished Git operation (${operation}). Finish or abort it there` };
  const hidden = await hiddenFiles(folder);
  if (hidden.length) return { ...state, problem: `Git was told to ignore edits to ${listFiles(hidden)} in ${folder}. Run "git update-index --no-assume-unchanged --no-skip-worktree" on them` };
  return { ...state, uncommitted: await userChanges(repo, folder) };
}

async function withLiveState(repo, record) {
  const worktreePath = worktreePathOf(repo, record.id);
  const trial = { ...record, branch: branchName(record.id), worktreePath, projectDir: path.resolve(worktreePath, repo.prefix) };
  if (record.status !== 'open') return trial;
  return { ...trial, ...(await inspect(repo, record)) };
}

/** Hash of what is fixed when a trial starts: its goal, its starting values and the model it is judged by. */
export function startHash({ id, title, goal, mayWorsen, baseline, design = null, baseBranch, baseCommit }) {
  return sha256(canonicalJson({ id, title, goal, mayWorsen, baseline, design, baseBranch, baseCommit }));
}

export async function readTrial(rootDir, id) {
  assertSafeId(id);
  const repo = await openRepo(rootDir);
  return withLiveState(repo, await readRecord(repo.rootReal, id));
}

export async function listTrials(rootDir) {
  const repo = await openRepo(rootDir);
  const dir = await recordsDir(repo.rootReal);
  const trials = [];
  const errors = [];
  for (const name of dir ? (await readdir(dir)).sort() : []) {
    const id = name.slice(0, -'.json'.length);
    if (!name.endsWith('.json') || !SAFE_ID_RE.test(id)) continue;
    try {
      trials.push(await withLiveState(repo, await readRecord(repo.rootReal, id)));
    } catch (err) {
      errors.push({ id, message: err.message });
    }
  }
  return { trials, errors };
}

// ---------- score ----------

/**
 * Judge a measured trial. Pure and never throws: anything missing is a reason
 * to refuse. `trial` comes from readTrial, taken before measuring. `lockState`
 * and `checks` (the locked checks) are read from the main project.
 */
export function scoreTrial(trial, run) {
  const { metrics, results, checks, blocked, lockState, extra = [] } = run ?? {};
  const reasons = [
    ...trialReasons(trial),
    ...goalReasons(trial, metrics),
    ...checkReasons(trial, results, checks),
    ...worsenReasons(trial, metrics, results, checks),
  ];
  if (!Array.isArray(blocked)) reasons.push('Joint card approval was not checked.');
  else for (const item of blocked) reasons.push(`Joint card ${item?.cardId} blocks ${item?.part}: ${item?.reason}.`);
  reasons.push(...lockReasons(trial?.baseline, lockState), ...extra);
  return { accept: reasons.length === 0, reasons, trialId: trial?.id ?? null, commit: trial?.headCommit ?? null };
}

const LOCK_ADVICE = {
  none: 'No limits are locked. Lock them in the Checks tab.',
  pending: 'design/checks.json differs from the locked limits. Lock the edits in the Checks tab, or undo them in the file.',
  tampered: 'The locked limits were changed outside the app. Read them in the Checks tab and lock them again.',
};

function lockReasons(baseline, lockState) {
  if (lockState?.state !== 'locked') return [LOCK_ADVICE[lockState?.state] ?? 'The state of the locked limits is not known. Open the Checks tab.'];
  if (!LOCK_HASH_RE.test(lockState.sha256 ?? '') || lockState.sha256 !== baseline?.lockSha256) {
    return ['The check lock is not the one the baseline was judged by. Start a new trial.'];
  }
  return [];
}

function trialReasons(trial) {
  if (!isObject(trial)) return ['There is no trial to score.'];
  const reasons = [];
  if (trial.status !== 'open') reasons.push(`The trial is ${trial.status}, not open.`);
  if (trial.problem) reasons.push(`${trial.problem}.`);
  if (!COMMIT_RE.test(trial.headCommit ?? '')) reasons.push('The trial branch has no commit to score. Reject this trial and start a new one.');
  else if (trial.headCommit === trial.baseCommit) reasons.push('Nothing is committed on the trial branch. Commit the change in the trial folder, then score.');
  if (!Array.isArray(trial.uncommitted) || !Array.isArray(trial.guardedChanges)) {
    return [...reasons, 'The trial was not compared with Git; use readTrial.'];
  }
  for (const file of trial.guardedChanges) reasons.push(`The trial changes ${file}. Change cards, checks and IDE settings in the main project instead.`);
  if (trial.uncommitted.length) reasons.push(`The trial folder has uncommitted changes: ${listFiles(trial.uncommitted)}. Commit or undo them, then score again.`);
  return reasons;
}

function goalReasons(trial, metrics) {
  const { metric, direction, minDelta } = trial?.goal ?? {};
  const before = finiteValue(trial?.baseline?.metrics, metric);
  const now = finiteValue(metrics, metric);
  if (direction === 'exists') { // its own checks were skipped at the start and have to pass, as all others
    const part = String(metric).replace(/\.massG$/, '');
    if (now === null) return [`Goal missed: ${part} is not there, or its mass cannot be measured.`];
    return now > 0 ? [] : [`Goal missed: ${part} has no mass.`];
  }
  if (before === null || now === null) return [`Goal metric ${metric} has no value ${before === null ? 'in the baseline' : 'now'}.`];
  const oldUnit = trial.baseline.metrics[metric].unit;
  const unit = metrics[metric].unit;
  if (oldUnit !== unit) return [`Goal metric ${metric} changed unit from ${oldUnit} to ${unit}.`];
  const gain = direction === 'down' ? before - now : now - before;
  const rounding = 1e-12 * Math.max(Math.abs(before), Math.abs(now));
  if (gain + rounding >= minDelta) return [];
  return [`Goal missed: ${metric} went from ${before} to ${now} ${unit}; it must go ${direction} by at least ${minDelta}.`];
}

/** Whether a value that misses its limit misses it by more than before. */
function isWorse(op, limit, before, now) {
  if (typeof now !== 'number' || typeof before !== 'number') return now !== before; // a hash has no distance
  const miss = (v) => (op === '<=' || op === '<' ? v - limit : op === '>=' || op === '>' ? limit - v : Math.abs(v - limit));
  return miss(now) - miss(before) > 1e-9 * Math.max(1, Math.abs(before), Math.abs(now));
}

function checkReasons(trial, results, checks) {
  if (!Array.isArray(results)) return ['There are no check results.'];
  const reasons = [];
  const starting = new Map((trial?.baseline?.results ?? []).map((result) => [result.id, result]));
  const before = new Map([...starting].map(([id, result]) => [id, result.status]));
  const opOf = new Map((Array.isArray(checks) ? checks : []).map((check) => [check?.id, check?.op]));
  const seen = new Set();
  for (const result of results) {
    const { id, status } = result ?? {};
    const why = result?.reason ? ` (${result.reason})` : '';
    if (typeof id !== 'string' || seen.has(id)) reasons.push(`Check ${id} is reported more than once or has no id.`);
    seen.add(id);
    if (!before.has(id)) reasons.push(`Check ${id} is not in the baseline.`);
    if (status === 'pass') continue;
    if (status === 'fail' && before.get(id) === 'fail') { // known, and it may stay but not grow
      const was = starting.get(id).value;
      if (isWorse(opOf.get(id), result.limit, was, result.value)) reasons.push(`Check ${id} failed before and is worse now: ${was} went to ${result.value}, and the limit is ${result.limit}.`);
      continue;
    }
    if (before.get(id) === 'pass') reasons.push(`Check ${id} passed before and is now ${status}${why}.`);
    else if (status === 'fail') reasons.push(`Check ${id} fails and did not fail before${why}.`);
    else reasons.push(`Check ${id} is ${status}${why}.`);
  }
  for (const [id, status] of before) {
    if (!seen.has(id)) reasons.push(`Check ${id} was ${status} in the baseline and was not evaluated.`);
  }
  return reasons;
}

/** "May worsen" is freedom up to the locked limit, so the limit must be known and met. */
function worsenReasons(trial, metrics, results, checks) {
  const reasons = [];
  for (const name of trial?.mayWorsen ?? []) {
    if (finiteValue(metrics, name) === null) reasons.push(`Metric ${name} may worsen, but it has no value now.`);
    const own = (Array.isArray(checks) ? checks : []).filter((check) => check?.metric === name);
    if (!own.length) reasons.push(`Metric ${name} may worsen, but no locked check sets a limit for it.`);
    for (const { id } of own) {
      const status = (Array.isArray(results) ? results : []).find((result) => result?.id === id)?.status ?? 'missing';
      if (status !== 'pass') reasons.push(`Metric ${name} may worsen, but not past its locked limit (check ${id} is ${status}).`);
    }
  }
  return reasons;
}

// ---------- accept ----------

/** Files changed between two commits, with the kind of change. */
async function changedFiles(top, from, to) {
  const parts = splitZ(await git(top, ['diff-tree', '-r', '-z', '--raw', '--no-renames', '--ignore-submodules=none', from, to]));
  const files = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const [oldMode, newMode, , , status] = parts[i].slice(1).split(' ');
    files.push({ file: parts[i + 1], status, submodule: oldMode === SUBMODULE_MODE || newMode === SUBMODULE_MODE });
  }
  return files;
}

/**
 * Local files that Git would replace without asking: ignored files count as
 * disposable in a merge, and edits to assume-unchanged files are invisible.
 */
async function filesAtRisk(repo, changes) {
  const { ignored } = await fileStatus(repo.top, { ignored: true });
  const hidden = new Set((await hiddenFiles(repo.top)).map(foldCase));
  const risk = new Set();
  for (const { file } of changes) if (hidden.has(foldCase(file))) risk.add(file);
  const written = changes.filter((change) => change.status !== 'D').map((change) => change.file);
  for (const entry of ignored) {
    const local = foldCase(entry.replace(/\/$/, ''));
    for (const file of written) {
      const target = foldCase(file);
      if (local === target || local.startsWith(`${target}/`)) risk.add(entry);
      else if (target.startsWith(`${local}/`)) {
        if (!entry.endsWith('/')) risk.add(entry);
        else if (await exists(path.join(repo.top, file))) risk.add(file);
      }
    }
  }
  return [...risk];
}

/**
 * Merge `commit` into the checked-out `branch`, or leave the folder as it was.
 * The caller has checked that the folder is clean with no merge in progress.
 */
export async function mergeOrAbort(top, commit, message, branch) {
  const before = await commitOf(top, 'HEAD');
  const result = await tryGit(top, [
    'merge', '--no-ff', '--commit', '--no-squash', '--no-edit', '--no-autostash', '-m', message, commit,
  ], { timeout: NO_TIMEOUT, config: { [`branch.${branch}.mergeOptions`]: '' } });

  // Judge by what Git did, not by the exit code.
  const after = await commitOf(top, 'HEAD');
  if (after !== before) {
    const parents = (await git(top, ['log', '-1', '--format=%P', after])).trim();
    if (parents !== `${before} ${commit}`) {
      throw codedError('GIT_FAILED', `The project branch moved to ${after} during the merge. Check "git log" before going on.`);
    }
    return { merged: true, commit: after, message: result.ok ? '' : result.message };
  }

  const conflicts = splitZ(await git(top, ['diff', '--name-only', '-z', '--diff-filter=U']));
  let abortMessage = '';
  if (await commitOf(top, 'MERGE_HEAD') === commit) {
    const aborted = await tryGit(top, ['merge', '--abort'], { timeout: NO_TIMEOUT });
    if (!aborted.ok) abortMessage = aborted.message;
  }
  const leftovers = (await fileStatus(top)).changed;
  const restored = !abortMessage && !(await unfinishedOperation(top)) && await commitOf(top, 'HEAD') === before;
  return { merged: false, conflicts, message: result.message, abortMessage, restored, leftovers };
}

function assertScore(record, score) {
  if (!isObject(score) || score.accept !== true || !Array.isArray(score.reasons) || score.reasons.length) {
    const why = Array.isArray(score?.reasons) && score.reasons.length ? ` ${score.reasons.join(' ')}` : '';
    throw refusal('not-accepted', `The trial has no accepting score.${why}`);
  }
  if (score.trialId !== record.id || !COMMIT_RE.test(score.commit ?? '')) {
    throw refusal('score-mismatch', 'The score does not name this trial and the commit it measured.');
  }
}

const assertOpen = (record) => {
  if (record.status !== 'open') throw refusal('trial-closed', `Trial ${record.id} is already ${record.status}.`);
};

/** `lockState` is the main project's lock now, which may differ from when the score was made. */
export async function acceptTrial(rootDir, id, score, { lockState } = {}) {
  assertSafeId(id);
  const repo = await openRepo(rootDir);
  return exclusively(repo.lockKey, () => acceptInRepo(repo, id, score, lockState));
}

async function acceptInRepo(repo, id, score, lockState) {
  const record = await readRecord(repo.rootReal, id);
  assertOpen(record);
  assertScore(record, score);
  const [lockProblem] = lockReasons(record.baseline, lockState);
  if (lockProblem) throw refusal('lock-changed', lockProblem);

  const { baseCommit, baseBranch } = await assertProjectReady(repo);
  if (baseBranch !== record.baseBranch) {
    throw refusal('wrong-branch', `The trial started from ${record.baseBranch}, but the project is on ${baseBranch}.`);
  }
  if (baseCommit !== record.baseCommit) {
    throw refusal('base-moved', `${baseBranch} has moved since the trial started, so its score no longer describes the result. Start a new trial from the current ${baseBranch}.`);
  }
  await assertProjectClean(repo);
  await assertNoFilePrograms(repo);

  const trial = await inspect(repo, record);
  if (trial.problem) throw refusal('trial-folder', `${trial.problem}.`);
  if (trial.headCommit !== score.commit) {
    throw refusal('trial-moved', 'The trial branch changed after it was scored. Score it again.');
  }
  if (trial.uncommitted.length) {
    throw refusal('trial-dirty', `The trial folder has uncommitted changes: ${listFiles(trial.uncommitted)}. Commit or undo them, then score again.`, { files: trial.uncommitted });
  }
  if (score.commit === baseCommit) throw refusal('nothing-to-merge', 'Nothing is committed on the trial branch.');
  if (!(await tryGit(repo.top, ['merge-base', '--is-ancestor', baseCommit, score.commit])).ok) {
    throw refusal('history-replaced', 'The trial branch no longer contains the commit it started from.');
  }

  const changes = await changedFiles(repo.top, baseCommit, score.commit);
  const guarded = trial.guardedChanges;
  if (guarded.length) {
    throw refusal('changes-design', `The trial changes cards, checks, IDE settings or records: ${listFiles(guarded)}. Change those in the main project instead.`, { files: guarded });
  }
  const submodules = changes.filter((c) => c.submodule).map((c) => c.file);
  if (submodules.length) {
    throw refusal('changes-submodule', `The trial changes submodules, which must be merged by hand: ${listFiles(submodules)}.`, { files: submodules });
  }
  const atRisk = await filesAtRisk(repo, changes);
  if (atRisk.length) {
    throw refusal('would-overwrite', `The merge would overwrite local files that Git does not protect: ${listFiles(atRisk)}. Move them first.`, { files: atRisk });
  }

  const merge = await mergeOrAbort(repo.top, score.commit, `Merge ${branchName(id)}: ${record.title}`, baseBranch);
  if (!merge.merged) {
    const what = merge.conflicts.length ? `Conflicts in ${listFiles(merge.conflicts)}.` : merge.message;
    const leftovers = merge.leftovers.filter((file) => !isIdeState(repo, file));
    const state = merge.restored && !leftovers.length
      ? 'The project is as it was.'
      : `The project needs attention: ${merge.abortMessage || `left over: ${listFiles(leftovers)}`}`;
    throw refusal('merge-failed', `The merge did not complete. ${what} ${state}`, { files: merge.conflicts, restored: merge.restored, leftovers });
  }

  const warnings = [];
  const hooks = await mergeHooks(repo);
  if (hooks.length) warnings.push(`Your Git hooks (${hooks.join(', ')}) were not run for this merge. Run them yourself if you rely on them.`);
  if (merge.message) warnings.push(`The merge is complete, but Git reported: ${merge.message}`);
  const trees = await git(repo.top, ['rev-parse', `${merge.commit}^{tree}`, `${score.commit}^{tree}`]);
  const [mergedTree, scoredTree] = trees.trim().split(/\r?\n/);
  if (mergedTree !== scoredTree) warnings.push('The merged files are not exactly the ones that were scored. Look at "git show" before going on.');

  const closed = { ...record, status: 'accepted', acceptedAt: new Date().toISOString(), headCommit: score.commit, mergeCommit: merge.commit, score, warnings: [...record.warnings ?? [], ...warnings] };
  try {
    await writeRecord(repo.rootReal, closed);
  } catch (err) {
    throw codedError('RECORD_FAILED', `The trial was merged as ${merge.commit}, but its record was not saved: ${err.message}`);
  }
  return { ...(await withLiveState(repo, closed)), changed: changes.map((c) => c.file), top: repo.top };
}

// ---------- reject ----------

/** Remove the trial folder only when every file in it is also in the branch. */
async function removeCleanWorktree(repo, id, trial) {
  const folder = worktreePathOf(repo, id);
  const keep = (reason, files = []) => ({ removed: false, path: folder, reason, files });
  if (!(await exists(folder))) return keep('The trial folder is not there.');
  let files;
  try {
    const { changed, ignored } = await fileStatus(folder, { ignored: true });
    files = [...new Set([...changed, ...ignored, ...await hiddenFiles(folder)])];
    // A filled submodule may hold commits and ignored files that status does not show.
    for (const sub of await submodulePaths(folder, 'HEAD')) {
      const inside = await readdir(path.join(folder, sub)).catch((err) => {
        if (err.code === 'ENOENT') return [];
        throw err;
      });
      if (inside.length && !files.includes(sub)) files.push(sub);
    }
  } catch (err) {
    return keep(trial.problem ?? `The folder could not be checked: ${err.message}`);
  }
  if (trial.problem) return keep(trial.problem, files);
  if (files.length) return keep(`The folder holds files that are not in the branch: ${listFiles(files)}`, files);
  const removed = await tryGit(repo.top, ['worktree', 'remove', folder], { timeout: NO_TIMEOUT });
  if (!removed.ok) return keep(removed.message);
  return { removed: true, path: folder, reason: null, files: [] };
}

export async function rejectTrial(rootDir, id, reason) {
  assertSafeId(id);
  if (typeof reason !== 'string' || !reason.trim()) throw invalid('A reason is required to reject a trial');
  const repo = await openRepo(rootDir);
  return exclusively(repo.lockKey, async () => {
    const record = await readRecord(repo.rootReal, id);
    assertOpen(record);
    const trial = await inspect(repo, record);
    // Recorded first: a failed folder removal must not lose the decision.
    const closed = { ...record, status: 'rejected', rejectedAt: new Date().toISOString(), reason: reason.trim(), headCommit: trial.headCommit };
    await writeRecord(repo.rootReal, closed);
    const worktree = await removeCleanWorktree(repo, id, trial);
    return { ...(await withLiveState(repo, closed)), worktree };
  });
}

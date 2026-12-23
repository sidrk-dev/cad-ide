// The only way this app runs Git.
//
// An opened project may come from somebody else, and its .git/config can name programs: filters, hooks,
// a file system monitor, merge drivers, a signing program and more. Git starts them even for reads such
// as "git status". So each call first lists the settings, which starts nothing, and then overrides every
// program that the repository itself names. Programs in the user's own settings, such as Git LFS,
// still run, because the user put them there. Hooks never run.
import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { NEUTRAL_DIR, findProgram } from './find-program.mjs';

const READ_TIMEOUT_MS = 120_000;
const MAX_OUTPUT = 256 * 1024 * 1024;
const LIST_KEPT_MS = 1000;
const OLDEST = [2, 31]; // the first Git that takes settings from GIT_CONFIG_COUNT

// Set when a process is started from a Git hook; they would point our commands at another repository.
// Same list as `git rev-parse --local-env-vars`.
const REPO_ENV_VARS = [
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT',
  'GIT_OBJECT_DIRECTORY', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_IMPLICIT_WORK_TREE', 'GIT_GRAFT_FILE',
  'GIT_INDEX_FILE', 'GIT_NO_REPLACE_OBJECTS', 'GIT_REPLACE_REF_BASE', 'GIT_PREFIX',
  'GIT_SHALLOW_FILE', 'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_ATTR_SOURCE', 'GIT_EXTERNAL_DIFF',
];

const FIXED_ENV = {
  LC_ALL: 'C', LANGUAGE: 'C',
  GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_EDITOR: 'true', GIT_PAGER: 'cat',
  GIT_NO_REPLACE_OBJECTS: '1', // "git replace" can show another content for a commit than it has
  GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: 'none', // no network, and no "ext::" remote
};

const FIXED_CONFIG = {
  'core.hooksPath': path.join(NEUTRAL_DIR, 'cad-ide-no-hooks'),
  'core.fsmonitor': 'false',
  'log.showSignature': 'false',
  'merge.verifySignatures': 'false',
  'status.submoduleSummary': 'false',
  'submodule.recurse': 'false',
  'gc.auto': '0',
  'maintenance.auto': 'false',
};

// Settings that hold a program, and what replaces one that comes from the repository.
const PROGRAMS = [
  [/^filter\..+\.(clean|smudge|process)$/i, ''],
  [/^filter\..+\.required$/i, 'false'],
  [/^merge\..+\.driver$/i, 'false'],
  [/^diff\.external$|^diff\..+\.command$/i, ''],
  [/^diff\..+\.textconv$/i, 'cat'],
  [/^gpg\.program$/i, 'gpg'],
  [/^gpg\..+\.(program|defaultkeycommand)$/i, ''],
  [/^core\.(sshcommand|askpass|gitproxy|alternaterefscommand)$/i, ''],
  [/^credential\.(.+\.)?helper$/i, ''],
];
const CHANGES_FILES = /^(filter\..+\.(clean|smudge|process)|merge\..+\.driver)$/i;

const unavailable = (message) => Object.assign(new Error(message), { code: 'GIT_UNAVAILABLE' });

function envWith(config) {
  const env = { ...process.env };
  for (const name of REPO_ENV_VARS) delete env[name];
  Object.assign(env, FIXED_ENV);
  // By environment, because a filter or branch name in a key may contain "=".
  const entries = Object.entries(config);
  env.GIT_CONFIG_COUNT = String(entries.length);
  entries.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  return env;
}

function start(program, args, { cwd, env, timeout = 0, encoding = 'utf8', input = null, maxBuffer = MAX_OUTPUT }) {
  return new Promise((resolve, reject) => {
    const child = execFile(program, args, { cwd, env, timeout, maxBuffer, windowsHide: true, encoding }, (err, stdout, stderr) => {
      if (err?.code === 'ENOENT') {
        reject(unavailable(`${program} could not be started`));
        return;
      }
      let message = (String(stderr).trim() || (encoding === 'utf8' ? stdout.trim() : '') || err?.message || '').slice(0, 4000);
      if (err?.killed) message = `git ${args[args[0] === '-C' ? 2 : 0]} did not finish within ${timeout / 1000} s. ${message}`.trim();
      resolve({ ok: !err, code: err ? err.code : 0, stdout, message });
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(input ?? undefined); // end of file, so that nothing waits for a person
  });
}

const versions = new Map(); // program -> promise of null or a problem
function versionProblem(program) {
  if (!versions.has(program)) {
    versions.set(program, start(program, ['--version'], { cwd: NEUTRAL_DIR, env: envWith({}), timeout: READ_TIMEOUT_MS }).then(({ stdout }) => {
      const [, major, minor] = /(\d+)\.(\d+)/.exec(stdout) ?? [];
      const old = !major || Number(major) < OLDEST[0] || (Number(major) === OLDEST[0] && Number(minor) < OLDEST[1]);
      return old ? `Git ${OLDEST.join('.')} or newer is needed; found "${stdout.trim()}". Update Git, then restart the app` : null;
    }));
  }
  return versions.get(program);
}

const stampOf = async (files) => JSON.stringify(await Promise.all(files.map((f) => stat(f).then((st) => [f, st.size, st.mtimeMs, st.ctimeMs, st.ino], () => [f]))));

const listings = new Map(); // folder -> { at, promise of { settings, files, stamp } }
/**
 * All settings that hold in a folder, as [{ scope, key, value }]. They are read again when one of their
 * files changed, and after a second in any case.
 */
async function settingsOf(program, cwd, { fresh = false } = {}) {
  const kept = fresh ? null : listings.get(cwd);
  if (kept && Date.now() - kept.at < LIST_KEPT_MS) {
    const { settings, files, stamp } = await kept.promise;
    if (await stampOf(files) === stamp) return settings;
  }
  const promise = listSettings(program, cwd);
  if (listings.size > 200) listings.clear();
  listings.set(cwd, { at: Date.now(), promise });
  return (await promise).settings;
}

async function listSettings(program, cwd) {
  const { ok, stdout } = await start(program, ['-C', cwd, 'config', '--list', '--includes', '--show-scope', '--show-origin', '-z'], { cwd: NEUTRAL_DIR, env: envWith(FIXED_CONFIG), timeout: READ_TIMEOUT_MS });
  const settings = [];
  const files = new Set([path.join(cwd, '.git', 'config')]);
  const fields = ok ? stdout.split('\0') : []; // a broken configuration stops the real command as well
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const at = fields[i + 2].indexOf('\n');
    if (fields[i + 1].startsWith('file:')) files.add(path.resolve(cwd, fields[i + 1].slice(5)));
    settings.push({ scope: fields[i], key: at < 0 ? fields[i + 2] : fields[i + 2].slice(0, at), value: at < 0 ? '' : fields[i + 2].slice(at + 1) });
  }
  return { settings, files: [...files], stamp: await stampOf([...files]) };
}

const isOwn = ({ scope }) => scope === 'local' || scope === 'worktree';

/** Overrides that keep every program out which the repository, and not the user, names. */
function overridesFor(settings) {
  const out = { ...FIXED_CONFIG };
  for (const { scope, key } of settings) {
    const hook = /^hook\.(.+)\.[^.]+$/i.exec(key);
    if (hook) out[`hook.${hook[1]}.enabled`] = 'false';
    if (!isOwn({ scope })) continue;
    const rule = PROGRAMS.find(([re]) => re.test(key));
    if (rule) out[key] = settings.findLast((s) => s.key === key && !isOwn(s) && s.scope !== 'command')?.value ?? rule[1];
  }
  return out;
}

function programFor(projectDir) {
  const program = findProgram('git', { projectDir }); // never a git.exe that lies in the project
  if (!program) throw unavailable('Git was not found on PATH. Install Git, then restart the app');
  return program;
}

/**
 * Run Git in a folder of a project, without a shell. Resolves with { ok, code, stdout, message } and
 * does not throw for a Git error. `config` adds settings; `timeout: 0` is for commands that write:
 * on Windows a timeout stops only the launcher, and the real Git would carry on behind us.
 */
export async function runGit(cwd, args, { projectDir = cwd, timeout = READ_TIMEOUT_MS, config = {}, encoding = 'utf8', input = null, maxBuffer } = {}) {
  const program = programFor(projectDir);
  const problem = await versionProblem(program);
  if (problem) throw unavailable(problem);
  const settings = await settingsOf(program, cwd);
  return start(program, ['-C', cwd, ...args], { cwd: NEUTRAL_DIR, env: envWith({ ...overridesFor(settings), ...config }), timeout, encoding, input, maxBuffer });
}

/**
 * Programs of the repository's own settings that change files on their way in or out of Git, as
 * setting names. They are not run, so files could come out different from what their author expects.
 */
export async function fileProgramsOf(cwd, { projectDir = cwd } = {}) {
  const settings = await settingsOf(programFor(projectDir), cwd, { fresh: true });
  return [...new Set(settings.filter((s) => isOwn(s) && s.value && CHANGES_FILES.test(s.key)).map((s) => s.key))];
}

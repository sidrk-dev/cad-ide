// Finds a Python that has build123d, or makes one in ~/.cad-ide/envs/build123d.
// Detection never installs anything, and does not run a Python named by the
// opened project unless the caller passes allowProjectPython: true. Every process started here is limited in
// time and stopped by its own process tree, because `python` on Windows may be
// a Store stub or an installer that never returns.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const BUILD123D_PACKAGE = 'build123d==0.15.0';
export const DEFAULT_ENV_DIR = path.join(os.homedir(), '.cad-ide', 'envs', 'build123d');

const IS_WIN = process.platform === 'win32';
const MARKER = '.cad-ide-env.json';
const MIN_PYTHON = [3, 12]; // build123d 0.15.0 declares Requires-Python >= 3.12
// Windows looks for a plain "python" in the working folder before PATH, and that
// folder may be the opened project. Run from Node's own folder instead.
const NEUTRAL_DIR = path.dirname(process.execPath);
const PROBE_TIMEOUT_MS = 20_000; // a busy machine has needed 16 s
const MAX_OUTPUT = 200_000;
const KILL_GRACE_MS = 1500;
const VENV_TIMEOUT_MS = 5 * 60_000;
const INSTALL_TIMEOUT_MS = 45 * 60_000;
const CHECK_TIMEOUT_MS = 5 * 60_000;
const STALE_INSTALL_MS = INSTALL_TIMEOUT_MS + VENV_TIMEOUT_MS + CHECK_TIMEOUT_MS;
const TAG = 'CADIDE ';

// Reads installed metadata only: importing build123d can take longer than the timeout.
const PROBE = `
import importlib.metadata as m, importlib.util as u, json, struct, sys
try: v = m.version("build123d") if u.find_spec("build123d") else None
except m.PackageNotFoundError: v = None
print(${JSON.stringify(TAG)} + json.dumps({"executable": sys.executable, "python": list(sys.version_info[:3]),
  "bits": struct.calcsize("P") * 8, "venv": bool(u.find_spec("venv") and u.find_spec("ensurepip")), "build123d": v}))
`;
// Builds a solid, so a kernel that installs but cannot load is caught.
const CHECK = `
import os, sys
import build123d as b
assert abs(b.Solid.make_box(1, 2, 3).volume - 6) < 1e-6
${PROBE}
sys.stdout.flush()
os._exit(0)
`;

const running = new Set();

export function envPython(envDir) {
  return IS_WIN ? path.join(envDir, 'Scripts', 'python.exe') : path.join(envDir, 'bin', 'python');
}

function killTree(child) {
  // The process must still be ours: once it has exited its id may be reused.
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const killOne = () => { try { child.kill('SIGKILL'); } catch {} };
  if (!IS_WIN) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { killOne(); }
    return;
  }
  const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
  const killer = spawn(taskkill, ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  killer.on('error', killOne);
  killer.on('exit', killOne);
}

/** Runs [program, ...firstArgs] with args; no shell, not in the caller's folder. Always resolves. */
export function runProcess(command, args, { timeoutMs = 0, onLine = null, signal = null, env = process.env } = {}) {
  return new Promise((resolve) => {
    const result = { code: null, stdout: '', stderr: '', timedOut: false, aborted: false, error: null };
    if (signal?.aborted) return resolve({ ...result, aborted: true });
    const [program, ...first] = command;
    let child;
    try {
      child = spawn(program, [...first, ...args], {
        stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: !IS_WIN, env, cwd: NEUTRAL_DIR,
      });
    } catch (error) {
      return resolve({ ...result, error });
    }

    let timer = null;
    let grace = null;
    let settled = false;
    const flushers = [];
    const finish = (extra) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      signal?.removeEventListener('abort', onAbort);
      for (const flush of flushers) flush();
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      resolve(Object.assign(result, extra));
    };
    const stop = (flag) => {
      if (settled || result.timedOut || result.aborted) return;
      result[flag] = true;
      killTree(child);
      grace = setTimeout(() => finish({}), KILL_GRACE_MS);
    };
    const onAbort = () => stop('aborted');

    for (const name of ['stdout', 'stderr']) {
      let partial = '';
      const emit = (line) => {
        if (!onLine || !line.trim()) return;
        try { onLine(line); } catch {}
      };
      child[name].setEncoding('utf8');
      child[name].on('data', (text) => {
        result[name] = (result[name] + text).slice(-MAX_OUTPUT);
        const lines = (partial + text).split(/\r\n|\n|\r/);
        partial = lines.pop();
        lines.forEach(emit);
      });
      flushers.push(() => { emit(partial); partial = ''; });
    }
    child.on('error', (error) => finish({ error }));
    child.on('close', (code) => finish({ code }));
    signal?.addEventListener('abort', onAbort, { once: true });
    if (timeoutMs > 0) timer = setTimeout(() => stop('timedOut'), timeoutMs);
  });
}

// "path/python", "python", or ["py", "-3.13"].
function toCommand(python, baseDir = process.cwd()) {
  const list = Array.isArray(python) ? python : [python];
  if (!list.length || !list.every((s) => typeof s === 'string' && s.trim() && !s.includes('\0'))) return null;
  const [program, ...rest] = list;
  const relativePath = /[\\/]/.test(program) && !path.isAbsolute(program);
  return [relativePath ? path.resolve(baseDir, program) : program, ...rest];
}

function pythonEnv() {
  // Without this the Windows install manager may install a Python nobody asked for.
  return { ...process.env, PYTHON_MANAGER_AUTOMATIC_INSTALL: 'false', PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' };
}

function lastLine(text) {
  return String(text || '').trim().split(/\r?\n/).pop()?.trim().slice(0, 400) || '';
}

function failure(result, label, timeoutMs) {
  if (result.aborted) return 'cancelled';
  if (result.timedOut) return `${label} did not answer in time (${timeoutMs / 1000} s)`;
  if (result.error) return `${label} could not be started (${result.error.code || result.error.message})`;
  if (result.code !== 0) return `${label} failed with code ${result.code}: ${lastLine(result.stderr) || lastLine(result.stdout) || 'no output'}`;
  return null;
}

async function probe(command, { run, timeoutMs, code = PROBE, signal = null }) {
  const label = command.join(' ');
  const result = await run(command, ['-I', '-c', code], { timeoutMs, signal, env: pythonEnv() });
  const reason = failure(result, label, timeoutMs);
  if (reason) return { reason, timedOut: result.timedOut };
  const line = result.stdout.split(/\r?\n/).find((l) => l.startsWith(TAG));
  try {
    return { info: JSON.parse(line.slice(TAG.length)), reason: null };
  } catch {
    return { reason: `${label} did not answer like Python` };
  }
}

async function readMarker(envDir) {
  let text;
  try {
    text = await readFile(path.join(envDir, MARKER), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
    throw err;
  }
  try {
    const data = JSON.parse(text);
    if (data && typeof data.status === 'string') return data;
  } catch {}
  return { status: 'incomplete', reason: 'its state file cannot be read' };
}

function writeMarker(envDir, data) {
  return writeFile(path.join(envDir, MARKER), `${JSON.stringify({ schema: 1, package: BUILD123D_PACKAGE, ...data }, null, 2)}\n`);
}

async function detectEnv(envDir, options) {
  const marker = await readMarker(envDir);
  if (marker && marker.status !== 'ready') {
    return { reason: `the environment at ${envDir} is incomplete: ${marker.reason || 'setup did not finish'}` };
  }
  const python = envPython(envDir);
  if (!existsSync(python)) return { reason: `there is no build123d environment at ${envDir}` };
  return probe([python], options);
}

/**
 * Looks at config.build123d.python, then at the IDE environment. `timeoutMs`
 * applies to each. A relative path in the config is resolved against `rootDir`.
 *
 * The config belongs to the opened project, so its Python runs only with
 * allowProjectPython: true. Otherwise `needsApproval` is true, `projectPython`
 * is the command it names, and the IDE environment is still looked at.
 * `timedOut` means a Python was too slow to answer, not that none is there.
 * `reason` can be set when `ok` is true: it says what was passed over.
 */
export async function detectBuild123d({
  config = null, envDir = DEFAULT_ENV_DIR, timeoutMs = PROBE_TIMEOUT_MS, rootDir = null,
  allowProjectPython = false, run = runProcess,
} = {}) {
  const reasons = [];
  let timedOut = false;
  let needsApproval = false;
  let projectPython = null;
  const options = { run, timeoutMs };
  const accept = ({ info, reason, timedOut: slow }, label) => {
    if (slow) timedOut = true;
    if (reason) reasons.push(reason);
    else if (!info.build123d) reasons.push(`build123d is not installed for ${label}`);
    else {
      return { ok: true, python: info.executable, version: info.build123d, reason: reasons.join('; ') || null, timedOut, needsApproval, projectPython };
    }
    return null;
  };

  const configured = config?.build123d?.python;
  if (configured !== undefined && configured !== null) {
    const command = toCommand(configured, rootDir || undefined);
    projectPython = command;
    if (!command) reasons.push('build123d.python in the project config is not a path or command');
    else if (allowProjectPython !== true) {
      needsApproval = true;
      reasons.push(`the project names its own Python (${command.join(' ')}), which was not run`);
    } else {
      const found = accept(await probe(command, options), command.join(' '));
      if (found) return found;
    }
  }
  try {
    const found = accept(await detectEnv(path.resolve(envDir), options), envDir);
    if (found) return found;
  } catch (err) {
    reasons.push(`the environment at ${envDir} cannot be read (${err.code || err.message})`);
  }
  return { ok: false, python: null, version: null, reason: reasons.join('; '), timedOut, needsApproval, projectPython };
}

function baseCandidates(basePython) {
  if (basePython) return [toCommand(basePython)].filter(Boolean);
  return IS_WIN
    ? [['python'], ['python3'], ['py', '-3']]
    : [['python3'], ['python3.14'], ['python3.13'], ['python3.12'], ['python']];
}

async function findBase(basePython, options) {
  const reasons = [];
  for (const command of baseCandidates(basePython)) {
    const label = command.join(' ');
    const { info, reason } = await probe(command, options);
    if (options.signal?.aborted) return { reason: 'cancelled' };
    if (reason) { reasons.push(reason); continue; }
    const [major, minor] = info.python;
    if (major !== MIN_PYTHON[0] || minor < MIN_PYTHON[1]) reasons.push(`${label} is Python ${info.python.join('.')}`);
    else if (info.bits !== 64) reasons.push(`${label} is not a 64-bit Python`);
    else if (!info.venv) reasons.push(`${label} cannot make environments (venv or ensurepip is missing)`);
    else return { command };
  }
  return { reason: `build123d needs a 64-bit Python ${MIN_PYTHON.join('.')} or newer: ${reasons.join('; ') || 'none given'}` };
}

function processAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

/**
 * Makes the environment. Call only after the person asked for it, and never
 * take `basePython` or `envDir` from the project's config: both are run. An
 * environment that fails part-way keeps a marker that detection refuses, and
 * the next setup clears and rebuilds it.
 */
export async function setupBuild123d({
  envDir = DEFAULT_ENV_DIR, basePython = null, onLine = null, signal = null, run = runProcess,
} = {}) {
  const dir = path.resolve(envDir);
  const no = (reason) => ({ ok: false, python: null, version: null, reason });
  if (running.has(dir)) return no('setup is already running for this environment');
  running.add(dir);
  let ours = false;
  const say = (line) => { try { onLine?.(line); } catch {} };
  try {
    let entries = [];
    try {
      entries = await readdir(dir);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    const marker = await readMarker(dir);
    if (entries.length && !marker) return no(`${dir} already exists and was not made by CAD IDE`);
    if (marker?.status === 'installing' && marker.pid !== process.pid && processAlive(marker.pid)
      && Date.now() - Date.parse(marker.startedAt) < STALE_INSTALL_MS) {
      return no('setup is already running in another CAD IDE process');
    }
    if (marker?.status === 'ready') {
      const { info, reason, timedOut } = await probe([envPython(dir)], { run, timeoutMs: CHECK_TIMEOUT_MS, code: CHECK, signal });
      if (info && BUILD123D_PACKAGE.endsWith(`==${info.build123d}`)) {
        return { ok: true, python: envPython(dir), version: info.build123d, reason: null };
      }
      if (signal?.aborted) return no('cancelled');
      if (timedOut) return no(reason); // slow is not broken: keep the environment
    }

    say('Looking for Python...');
    const base = await findBase(basePython, { run, timeoutMs: PROBE_TIMEOUT_MS, signal });
    if (!base.command) return no(base.reason);

    await mkdir(dir, { recursive: true });
    ours = true;
    await writeMarker(dir, { status: 'installing', pid: process.pid, startedAt: new Date().toISOString(), reason: 'setup did not finish' });
    for (const name of entries) {
      if (name !== MARKER) await rm(path.join(dir, name), { recursive: true, force: true, maxRetries: 3 });
    }

    const python = envPython(dir);
    const steps = [
      ['Making the environment...', base.command, ['-I', '-m', 'venv', dir], VENV_TIMEOUT_MS],
      [`Installing ${BUILD123D_PACKAGE}...`, [python],
        ['-I', '-m', 'pip', 'install', '--no-input', '--disable-pip-version-check', '--progress-bar', 'off', BUILD123D_PACKAGE], INSTALL_TIMEOUT_MS],
    ];
    const fail = async (reason) => {
      await writeMarker(dir, { status: 'incomplete', reason });
      return no(reason);
    };
    for (const [title, command, args, timeoutMs] of steps) {
      say(title);
      const result = await run(command, args, { timeoutMs, onLine: say, signal, env: pythonEnv() });
      const reason = failure(result, title.replace(/\.+$/, ''), timeoutMs);
      if (reason) return await fail(reason);
    }
    say('Checking that build123d can make a solid...');
    const { info, reason } = await probe([python], { run, timeoutMs: CHECK_TIMEOUT_MS, code: CHECK, signal });
    if (reason) return await fail(reason);
    if (!info.build123d) return await fail('build123d is missing after the install');
    await writeMarker(dir, { status: 'ready', version: info.build123d, reason: null });
    say(`build123d ${info.build123d} is ready`);
    return { ok: true, python, version: info.build123d, reason: null };
  } catch (err) {
    const reason = `setup failed: ${err.message}`;
    if (ours) await writeMarker(dir, { status: 'incomplete', reason }).catch(() => {});
    return no(reason);
  } finally {
    running.delete(dir);
  }
}

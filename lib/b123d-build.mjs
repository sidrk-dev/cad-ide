// build123d in an open project: which Python to use, setting one up, and running the part scripts
// parts/<name>_part.py, which write to parts/out/.
//
// The scripts, and a Python named in cad-ide.json, are programs from the opened project. They run only
// from routes that a click calls, never from a read and never for an MCP tool.
import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectBuild123d, runProcess, setupBuild123d } from './b123d-env.mjs';

const LIB_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'b123d');
const PARTS_DIR = 'parts';
const SCRIPT_RE = /^([a-zA-Z0-9][a-zA-Z0-9._-]{0,127})_part\.py$/;
const BUILD_TIMEOUT_MS = 10 * 60_000;
const NEWER_MS = 2000; // files of one Git checkout are written moments apart, in any order
const MAX_SETUP_LINES = 200;

const coded = (code, message) => Object.assign(new Error(message), { code });

/** `env` with the folder of cad_ide_b123d first on PYTHONPATH, so part scripts can import publish. */
export function withB123dPath(env = process.env) {
  return { ...env, PYTHONPATH: [LIB_DIR, env.PYTHONPATH].filter(Boolean).join(path.delimiter) };
}

const mtime = (file) => stat(file).then((st) => st.mtimeMs, () => null);

/** Part scripts as [{ name, file, outDir, state }], state being "built", "out of date" or "not built". */
export async function listPartScripts(rootDir) {
  const root = await realpath(rootDir);
  const dir = path.join(root, PARTS_DIR);
  const names = await readdir(dir).catch(() => []);
  const scripts = [];
  let helpers = 0; // a module that several parts import
  for (const name of names.sort()) {
    if (!name.endsWith('.py')) continue;
    const st = await lstat(path.join(dir, name)).catch(() => null);
    if (!st?.isFile()) continue;
    const match = SCRIPT_RE.exec(name);
    if (match) scripts.push({ name: match[1], file: `${PARTS_DIR}/${name}`, mtimeMs: st.mtimeMs });
    else helpers = Math.max(helpers, st.mtimeMs);
  }
  return Promise.all(scripts.map(async ({ name, file, mtimeMs }) => {
    const built = await mtime(path.join(dir, 'out', `${name}.stl`));
    const state = built === null ? 'not built' : Math.max(mtimeMs, helpers) > built + NEWER_MS ? 'out of date' : 'built';
    return { name, file, outDir: `${PARTS_DIR}/out`, state };
  }));
}

/** Run one listed script. Returns { ok, output }; a failed build is an answer, not an error. */
export async function buildPart(rootDir, script, { python, signal = null, run = runProcess }) {
  const root = await realpath(rootDir);
  const file = await realpath(path.join(root, script.file));
  if (path.dirname(file) !== path.join(root, PARTS_DIR)) throw coded('BAD_REQUEST', `${script.file} leads outside the project`);
  // Without bytecode files a build leaves nothing in a trial folder but its outputs.
  const env = withB123dPath({ ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONUTF8: '1' });
  const result = await run([python], [file], { timeoutMs: BUILD_TIMEOUT_MS, env, signal });
  const why = result.timedOut ? `Stopped after ${BUILD_TIMEOUT_MS / 60_000} minutes`
    : result.aborted ? 'Cancelled' : result.error ? result.error.message : result.code === 0 ? '' : `Exit code ${result.code}`;
  return { ok: !why, output: [result.stdout, result.stderr, why].map((s) => s.trim()).filter(Boolean).join('\n').slice(-20_000) };
}

/**
 * The build123d side of one server. `config()` returns the project's config. The Python in the
 * environment variable CAD_IDE_B123D_PYTHON is the user's own choice, so it needs no consent.
 */
export function createB123dService({ root, config, run = runProcess }) {
  let detected = null; // promise
  let consented = null; // JSON of the project command the person agreed to; kept in memory only
  let setup = null; // { running, lines, result }
  let aborter = null;
  const closing = new AbortController();

  async function detect() {
    const own = process.env.CAD_IDE_B123D_PYTHON;
    let note = null;
    if (own) {
      const found = await detectBuild123d({ config: { build123d: { python: own } }, allowProjectPython: true, run });
      if (found.ok) return { ...found, needsApproval: false, projectPython: null };
      note = `CAD_IDE_B123D_PYTHON: ${found.reason}`;
    }
    const found = await detectBuild123d({ config: config(), rootDir: root, run });
    const agreed = found.projectPython && JSON.stringify(found.projectPython) === consented;
    const result = agreed ? await detectBuild123d({ config: config(), rootDir: root, allowProjectPython: true, run }) : found;
    return { ...result, reason: [note, result.reason].filter(Boolean).join('; ') || null };
  }

  const env = ({ refresh = false } = {}) => {
    if (refresh || !detected) {
      detected = detect();
      detected.catch(() => { detected = null; });
    }
    return detected;
  };

  return {
    env,
    scripts: () => listPartScripts(root),
    setupState: () => (setup ? { ...setup, lines: setup.lines.slice(-MAX_SETUP_LINES) } : null),

    async startSetup() {
      const now = await env({ refresh: true });
      if (setup?.running) throw coded('BUSY', 'The setup is already running');
      if (now.ok) throw coded('BAD_REQUEST', 'build123d is already set up');
      // Slow is not missing: installing beside it would leave two and not solve the cause.
      if (now.timedOut) throw coded('SLOW_PYTHON', `Python was found but was too slow to answer: ${now.reason}. Try again when the computer is less busy`);
      const state = { running: true, lines: [], result: null };
      setup = state;
      aborter = new AbortController();
      setupBuild123d({
        signal: aborter.signal, run,
        onLine: (line) => { state.lines.push(line); },
      }).then(({ ok, version, reason }) => { state.result = { ok, version, reason }; }).finally(() => {
        state.running = false;
        detected = null;
      });
    },
    cancelSetup() {
      if (!setup?.running) throw coded('BAD_REQUEST', 'No setup is running');
      aborter.abort();
    },

    /** `command` is what the dialog showed. It must still be what the project asks for. */
    async consent(command) {
      const shown = JSON.stringify(command);
      const now = await env({ refresh: true });
      if (!now.projectPython || JSON.stringify(now.projectPython) !== shown) {
        throw coded('COMMAND_CHANGED', 'cad-ide.json does not name that command now. Look at it again');
      }
      consented = shown;
      return env({ refresh: true });
    },

    /** Runs a script of the project or of a trial. */
    async runScript(dir, script) {
      const { ok, python, reason } = await env();
      if (!ok) throw coded('NO_BUILD123D', `build123d is not ready: ${reason}`);
      return buildPart(dir, script, { python, signal: closing.signal, run });
    },
    dispose() {
      aborter?.abort();
      closing.abort();
    },
  };
}

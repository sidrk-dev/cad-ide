// Opening a project must not run programs that lie in it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findProgram } from '../lib/find-program.mjs';
import { detectStepBackend } from '../lib/step-loader.mjs';

const SERVER = process.env.CAD_IDE_TEST_SERVER || fileURLToPath(new URL('../server.mjs', import.meta.url));
const IS_WIN = process.platform === 'win32';
const EXT = IS_WIN ? '.exe' : '';

function tempDir(t, stopFirst = async () => {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cad-ide-prog-'));
  t.after(async () => {
    await stopFirst();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return dir;
}

function fakeProgram(dir, name) {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name + EXT);
  writeFileSync(file, '', { mode: 0o755 });
  return file;
}

test('findProgram uses absolute PATH entries outside the project only', (t) => {
  const dir = tempDir(t);
  const project = path.join(dir, 'project');
  fakeProgram(project, 'tool');
  fakeProgram(path.join(project, 'bin'), 'tool');
  const good = fakeProgram(path.join(dir, 'project-tools'), 'tool'); // a name that only starts like the project
  const env = (...entries) => ({ [IS_WIN ? 'Path' : 'PATH']: entries.join(path.delimiter) });
  const all = env('', '.', 'bin', project, path.join(project, 'bin'), path.dirname(good));
  assert.equal(findProgram('tool', { projectDir: project, env: all }), good);
  assert.equal(findProgram('tool', { projectDir: project, env: env('.', project) }), null);
  assert.equal(findProgram(good, { projectDir: project, env: env() }), good);
  assert.equal(findProgram('./tool', { projectDir: project, env: all }), null);
  assert.equal(findProgram('', { env: all }), null);
  if (IS_WIN) assert.equal(findProgram('tool', { projectDir: project, env: env(`"${path.dirname(good)}"`) }), good);
});

test('a Python named by the project is not run to look for a STEP backend', (t) => {
  const project = tempDir(t);
  const before = process.env.PATH;
  t.after(() => { process.env.PATH = before; });
  process.env.PATH = project;
  for (const name of ['python', 'python3', 'DRAWEXE']) fakeProgram(project, name);
  const config = { discovery: { stepBackend: 'auto', pythonBin: process.execPath } };
  assert.equal(detectStepBackend(config, { projectDir: project, refresh: true }), 'none');
});

test('opening models and cancelling a build runs no program from the project; git still works', { timeout: 110_000 }, async (t) => {
  let child = null;
  const dir = tempDir(t, async () => { // Windows does not delete a folder that is watched
    if (child && child.exitCode === null) await new Promise((resolve) => { child.once('exit', resolve); child.kill(); });
  });
  const root = path.join(dir, 'project');
  const mesh = path.join(root, 'm', 'mesh');
  mkdirSync(mesh, { recursive: true });
  const stl = 'solid a\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid a\n';
  writeFileSync(path.join(mesh, 'Plate.stl'), stl);
  writeFileSync(path.join(root, 'part.step'), 'ISO-10303-21;\nEND-ISO-10303-21;\n');
  writeFileSync(path.join(root, 'cad-ide.json'), JSON.stringify({
    discovery: { pythonBin: path.join(root, `named${EXT}`) },
    build: { command: [process.execPath, '-e', 'setTimeout(() => {}, 60000)'] },
  }));
  const gitProgram = findProgram('git');
  if (!gitProgram) return t.skip('git is not installed');
  const git = (...args) => execFileSync(gitProgram, ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-C', root, ...args], { stdio: 'ignore' });
  git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'one');
  git('config', 'core.fsmonitor', path.join(root, `monitor${EXT}`).replaceAll('\\', '/'));
  writeFileSync(path.join(mesh, 'Plate.stl'), stl.replace('vertex 1 0 0', 'vertex 2 0 0'));

  // Every planted program notes its name. On Windows it is Node with a preloaded script.
  const log = path.join(dir, 'ran.txt');
  const preload = path.join(dir, 'mark.cjs');
  writeFileSync(preload, `const p = require('path').basename(process.execPath);
if (!/^node/i.test(p)) { require('fs').appendFileSync(${JSON.stringify(log)}, p + '\\n'); process.exit(0); }`);
  const planted = path.join(dir, `planted${EXT}`);
  if (IS_WIN) copyFileSync(process.execPath, planted);
  else writeFileSync(planted, `#!/bin/sh\nbasename "$0" >> '${log}'\n`, { mode: 0o755 });
  for (const folder of [root, mesh]) {
    for (const name of ['git', 'python', 'python3', 'DRAWEXE', 'taskkill', 'named', 'monitor']) linkSync(planted, path.join(folder, name + EXT));
  }

  const env = { ...process.env, NODE_OPTIONS: `--require "${preload.replaceAll('\\', '/')}"` };
  // This setting makes Windows skip the working folder, which would hide the fault.
  for (const key of Object.keys(env)) if (/^(NoDefaultCurrentDirectoryInExePath|CAD_IDE_PYTHON|PYTHON)$/i.test(key)) delete env[key];
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH');
  env[pathKey] = `.${path.delimiter}${env[pathKey]}`;
  child = spawn(process.execPath, [SERVER, '--root', root, '--host', '127.0.0.1', '--port', '0'], { cwd: root, env, stdio: ['ignore', 'pipe', 'ignore'] });
  const base = await new Promise((resolve, reject) => {
    let out = '';
    child.once('exit', (code) => reject(new Error(`server exited with ${code}`)));
    child.stdout.on('data', (d) => { out += d; const m = out.match(/http:\/\/127\.0\.0\.1:\d+/); if (m) resolve(m[0]); });
  });

  const snap = await (await fetch(`${base}/api/model?id=${encodeURIComponent('m/mesh')}`)).json();
  const plate = snap.parts.find((p) => p.name === 'Plate');
  const head = await fetch(`${base}/api/git-head-mesh?model=${encodeURIComponent('m/mesh')}&file=${encodeURIComponent(plate.file)}`);
  const headText = await head.text();
  await (await fetch(`${base}/api/model?id=part.step`)).text();
  const post = (p) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"mode":"fast"}' });
  assert.equal((await post('/api/build')).status, 202);
  await post('/api/build/cancel');
  for (let i = 0; i < 100; i++) {
    const { build } = await (await fetch(`${base}/api/build/status`)).json().catch(() => ({}));
    if (build && !build.running) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  assert.deepEqual([...new Set(existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [])], []);
  assert.equal(plate.gitStatus, 'modified');
  assert.equal(headText, stl);
});

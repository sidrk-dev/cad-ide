import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { detectBuild123d, envPython, runProcess, setupBuild123d } from '../lib/b123d-env.mjs';
import { createPart } from '../lib/b123d-template.mjs';
import { meshFacts } from '../lib/design/metrics.mjs';
import { parseStlTriangles } from '../lib/geometry-verify.mjs';
import { sheetMismatch } from '../lib/sheet-match.mjs';
import { evaluateSheetRules, loadShop } from '../lib/sheet-rules.mjs';

const MARKER = '.cad-ide-env.json';

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'cad-ide-b123d-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return dir;
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function waitFor(check, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

// Stands in for the Store stub or a REPL: ignores its arguments, starts a child and never returns.
async function hangingPython(dir) {
  const script = join(dir, 'hang.cjs');
  await writeFile(script, `
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
    require('node:fs').writeFileSync(${JSON.stringify(join(dir, 'pids.json'))}, JSON.stringify([process.pid, child.pid]));
    setInterval(() => {}, 1000);
  `);
  return [process.execPath, script];
}

// Records commands and answers like a working Python with pip.
function fakeRun(over = {}) {
  const calls = [];
  const run = async (command, args, options = {}) => {
    calls.push({ command, args });
    const kind = args.includes('venv') ? 'venv' : args.includes('pip') ? 'pip' : 'probe';
    if (over[kind]) {
      const answer = await over[kind](command, args, options);
      if (answer) return { code: 0, stdout: '', stderr: '', timedOut: false, aborted: false, error: null, ...answer };
    }
    let stdout = '';
    if (kind === 'venv') {
      const py = envPython(args.at(-1));
      await mkdir(dirname(py), { recursive: true });
      await writeFile(py, '');
    } else if (kind === 'pip') {
      options.onLine?.('Successfully installed build123d-0.15.0');
    } else {
      stdout = 'noise\nCADIDE {"executable":"/opt/python","python":[3,13,1],"bits":64,"venv":true,"build123d":"0.15.0"}\n';
    }
    return { code: 0, stdout, stderr: '', timedOut: false, aborted: false, error: null };
  };
  return { run, calls };
}

test('a Python that hangs is reported within the timeout and its processes are gone', async (t) => {
  const dir = await tempDir(t);
  const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => bystander.kill());
  const python = await hangingPython(dir);
  const started = Date.now();
  const result = await detectBuild123d({ config: { build123d: { python } }, envDir: join(dir, 'none'), timeoutMs: 3000, allowProjectPython: true });
  assert.ok(Date.now() - started < 7000, `took ${Date.now() - started} ms`);
  assert.equal(result.ok, false);
  assert.equal(result.python, null);
  assert.match(result.reason, /did not answer in time \(3 s\)/);
  assert.equal(result.timedOut, true);
  const pids = JSON.parse(await readFile(join(dir, 'pids.json'), 'utf8'));
  assert.ok(await waitFor(() => pids.every((pid) => !alive(pid))), 'the started processes are still running');
  assert.ok(alive(bystander.pid), 'an unrelated process was stopped');
});

test('a program that is not Python, or is missing, gives a reason', async (t) => {
  const dir = await tempDir(t);
  const none = join(dir, 'none');
  const wrong = await detectBuild123d({ config: { build123d: { python: process.execPath } }, envDir: none, allowProjectPython: true });
  assert.equal(wrong.ok, false);
  const missing = await detectBuild123d({ config: { build123d: { python: join(dir, 'nope') } }, envDir: none, allowProjectPython: true });
  assert.equal(missing.ok, false);
  assert.match(missing.reason, /could not be started/);
  const nothing = await detectBuild123d({ config: {}, envDir: none });
  assert.equal(nothing.ok, false);
  assert.match(nothing.reason, /no build123d environment/i);
});

// A program that leaves a file behind if it is ever started.
async function tracingPython(dir) {
  const script = join(dir, 'trace.cjs');
  await writeFile(script, `require('node:fs').writeFileSync(${JSON.stringify(join(dir, 'ran.txt'))}, 'ran');`);
  return script;
}

test('the project\'s Python is not started unless it is allowed', async (t) => {
  const dir = await tempDir(t);
  const ran = join(dir, 'ran.txt');
  const script = await tracingPython(dir);
  // A program inside the project, so the plain and relative forms are runnable too.
  const local = join(dir, 'bin', process.platform === 'win32' ? 'py-local.exe' : 'py-local');
  await mkdir(dirname(local));
  await link(process.execPath, local).catch(() => copyFile(process.execPath, local));
  const relative = `bin/${basename(local)}`;
  const envDir = join(dir, 'none');
  const cases = [
    [[process.execPath, script], [process.execPath, script]],
    [[relative, script], [local, script]],
    [`./${relative}`, [local]],
    [local, [local]],
    ['python', ['python']],
  ];
  for (const [python, resolved] of cases) {
    const result = await detectBuild123d({ config: { build123d: { python } }, envDir, rootDir: dir });
    assert.equal(result.ok, false);
    assert.equal(result.needsApproval, true);
    assert.deepEqual(result.projectPython, resolved);
    assert.match(result.reason, /was not run/);
    assert.equal(existsSync(ran), false, `${python} was started`);

    const spy = fakeRun();
    await detectBuild123d({ config: { build123d: { python } }, envDir, rootDir: dir, run: spy.run });
    assert.deepEqual(spy.calls, []);
    for (const allowProjectPython of ['true', 1, null]) {
      await detectBuild123d({ config: { build123d: { python } }, envDir, rootDir: dir, run: spy.run, allowProjectPython });
    }
    assert.deepEqual(spy.calls, [], 'only true allows it');
  }

  // Creating a part and setting up do not read or run it either.
  await writeFile(join(dir, 'cad-ide.json'), JSON.stringify({ build123d: { python: [process.execPath, script] } }));
  await createPart(dir, { name: 'lid', kind: 'plate', material: '5052-H32', thicknessMm: 2.286 });
  const setup = fakeRun();
  assert.equal((await setupBuild123d({ envDir: join(dir, 'env'), basePython: 'base', run: setup.run })).ok, true);
  assert.ok(setup.calls.every((c) => c.command[0] === 'base' || c.command[0] === envPython(join(dir, 'env'))));
  assert.equal(existsSync(ran), false);

  // The same script does run once allowed, so the marker file is a real test.
  const allowed = await detectBuild123d({
    config: { build123d: { python: [process.execPath, script] } }, envDir, rootDir: dir, allowProjectPython: true,
    run: (command, args, options) => runProcess(command, [], options),
  });
  assert.equal(allowed.needsApproval, false);
  assert.equal(existsSync(ran), true);
});

test('the IDE environment is still reported beside an unapproved project Python', async (t) => {
  const envDir = join(await tempDir(t), 'env');
  await mkdir(dirname(envPython(envDir)), { recursive: true });
  await writeFile(envPython(envDir), '');
  const { run, calls } = fakeRun();
  const result = await detectBuild123d({ config: { build123d: { python: 'my-python' } }, envDir, run });
  assert.deepEqual([result.ok, result.needsApproval, result.projectPython, result.version], [true, true, ['my-python'], '0.15.0']);
  assert.deepEqual(calls.map((c) => c.command), [[envPython(envDir)]]);
});

test('a program in the current folder is not picked up by a plain name', async (t) => {
  const dir = await tempDir(t);
  const name = process.platform === 'win32' ? 'cad-ide-planted.exe' : 'cad-ide-planted';
  await link(process.execPath, join(dir, name)).catch(() => copyFile(process.execPath, join(dir, name)));
  const before = process.cwd();
  // Some shells set this, which hides the Windows behaviour under test.
  const guard = process.env.NoDefaultCurrentDirectoryInExePath;
  delete process.env.NoDefaultCurrentDirectoryInExePath;
  t.after(() => {
    process.chdir(before);
    if (guard !== undefined) process.env.NoDefaultCurrentDirectoryInExePath = guard;
  });
  process.chdir(dir);
  const result = await runProcess(['cad-ide-planted'], ['-e', '0'], { timeoutMs: 20000 });
  process.chdir(before);
  assert.equal(result.error?.code, 'ENOENT');
});

test('a slow Python is reported as slow, not as missing, and is not reinstalled', async (t) => {
  const envDir = join(await tempDir(t), 'env');
  assert.equal((await setupBuild123d({ envDir, basePython: 'base', run: fakeRun().run })).ok, true);
  let limit = null;
  const slow = fakeRun({ probe: (command, args, options) => { limit = options.timeoutMs; return { code: null, timedOut: true }; } });
  const result = await detectBuild123d({ envDir, run: slow.run });
  assert.equal(limit, 20000);
  assert.deepEqual([result.ok, result.timedOut], [false, true]);
  assert.match(result.reason, /did not answer in time/);
  assert.doesNotMatch(result.reason, /not installed|no build123d environment/);

  const again = await setupBuild123d({ envDir, basePython: 'base', run: slow.run });
  assert.equal(again.ok, false);
  assert.match(again.reason, /did not answer in time/);
  assert.equal(JSON.parse(await readFile(join(envDir, MARKER), 'utf8')).status, 'ready');
  assert.ok(existsSync(envPython(envDir)));
  assert.equal((await detectBuild123d({ envDir: join(envDir, 'none') })).timedOut, false);
});

test('an allowed project Python is used before the IDE environment', async (t) => {
  const envDir = join(await tempDir(t), 'env');
  await mkdir(dirname(envPython(envDir)), { recursive: true });
  await writeFile(envPython(envDir), '');
  const both = fakeRun();
  const first = await detectBuild123d({ config: { build123d: { python: 'my-python' } }, envDir, run: both.run, allowProjectPython: true });
  assert.deepEqual([first.ok, first.python, first.version, first.reason], [true, '/opt/python', '0.15.0', null]);
  assert.deepEqual(both.calls.map((c) => c.command), [['my-python']]);

  const broken = fakeRun({ probe: (command) => (command[0] === 'my-python' ? { code: 1, stderr: 'boom' } : null) });
  const second = await detectBuild123d({ config: { build123d: { python: 'my-python' } }, envDir, run: broken.run, allowProjectPython: true });
  assert.equal(second.ok, true);
  assert.match(second.reason, /my-python/, 'falling back is said, not hidden');

  const without = fakeRun({ probe: () => ({ stdout: 'CADIDE {"executable":"/p","python":[3,13,1],"bits":64,"venv":true,"build123d":null}' }) });
  const third = await detectBuild123d({ config: null, envDir, run: without.run });
  assert.equal(third.ok, false);
  assert.match(third.reason, /build123d is not installed/);
});

test('setup installs the pinned version, checks it and marks the environment ready', async (t) => {
  const envDir = join(await tempDir(t), 'envs', 'build123d');
  const { run, calls } = fakeRun();
  const lines = [];
  const result = await setupBuild123d({ envDir, basePython: 'base', onLine: (l) => lines.push(l), run });
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.version, '0.15.0');
  assert.equal(result.python, envPython(envDir));
  assert.ok(calls.some((c) => c.args.at(-1) === 'build123d==0.15.0' && c.command[0] === envPython(envDir)));
  assert.ok(lines.some((l) => l.includes('Successfully installed')));
  assert.equal(JSON.parse(await readFile(join(envDir, MARKER), 'utf8')).status, 'ready');

  const again = fakeRun();
  assert.equal((await setupBuild123d({ envDir, basePython: 'base', run: again.run })).ok, true);
  assert.ok(!again.calls.some((c) => c.args.includes('pip')), 'a working environment is not reinstalled');
});

test('a failed install stays marked incomplete, is not detected, and can be repeated', async (t) => {
  const envDir = join(await tempDir(t), 'build123d');
  const bad = fakeRun({ pip: () => ({ code: 1, stderr: 'ERROR: No matching distribution' }) });
  const failed = await setupBuild123d({ envDir, basePython: 'base', run: bad.run });
  assert.equal(failed.ok, false);
  assert.match(failed.reason, /No matching distribution/);
  assert.equal(JSON.parse(await readFile(join(envDir, MARKER), 'utf8')).status, 'incomplete');
  const seen = await detectBuild123d({ config: {}, envDir, run: fakeRun().run });
  assert.equal(seen.ok, false);
  assert.match(seen.reason, /incomplete/);
  assert.equal((await setupBuild123d({ envDir, basePython: 'base', run: fakeRun().run })).ok, true);
});

test('an install whose import check fails is not ready', async (t) => {
  const envDir = join(await tempDir(t), 'build123d');
  const { run } = fakeRun({ probe: (command) => (command[0] === envPython(envDir) ? { code: 1, stderr: 'ImportError: DLL load failed' } : null) });
  const result = await setupBuild123d({ envDir, basePython: 'base', run });
  assert.equal(result.ok, false);
  assert.match(result.reason, /DLL load failed/);
  assert.equal(JSON.parse(await readFile(join(envDir, MARKER), 'utf8')).status, 'incomplete');
});

test('setup leaves a folder it did not make alone', async (t) => {
  const envDir = join(await tempDir(t), 'mine');
  await mkdir(envDir);
  await writeFile(join(envDir, 'notes.txt'), 'keep');
  const { run, calls } = fakeRun();
  const result = await setupBuild123d({ envDir, basePython: 'base', run });
  assert.equal(result.ok, false);
  assert.match(result.reason, /not made by CAD IDE/);
  assert.equal(calls.length, 0);
  assert.deepEqual(await readdir(envDir), ['notes.txt']);
});

test('setup needs Python 3.12, can be cancelled, and runs once at a time', async (t) => {
  const root = await tempDir(t);
  const old = fakeRun({ probe: () => ({ stdout: 'CADIDE {"executable":"/p","python":[3,10,0],"bits":64,"venv":true,"build123d":null}' }) });
  const refused = await setupBuild123d({ envDir: join(root, 'old'), basePython: 'base', run: old.run });
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /3\.12/);
  assert.equal(existsSync(join(root, 'old')), false);

  const controller = new AbortController();
  const envDir = join(root, 'env');
  const slow = fakeRun({ pip: () => { controller.abort(); return { code: null, aborted: true }; } });
  const running = setupBuild123d({ envDir, basePython: 'base', signal: controller.signal, run: slow.run });
  const second = await setupBuild123d({ envDir, basePython: 'base', run: fakeRun().run });
  assert.equal(second.ok, false);
  assert.match(second.reason, /already running/);
  const cancelled = await running;
  assert.equal(cancelled.ok, false);
  assert.match(cancelled.reason, /cancelled/i);
  assert.equal(JSON.parse(await readFile(join(envDir, MARKER), 'utf8')).status, 'incomplete');
});

test('runProcess streams lines and stops on abort', async (t) => {
  const lines = [];
  const done = await runProcess([process.execPath], ['-e', 'console.log("a\\nb"); console.error("c")'], { timeoutMs: 10000, onLine: (l) => lines.push(l) });
  assert.equal(done.code, 0);
  assert.deepEqual(lines.sort(), ['a', 'b', 'c']);
  const controller = new AbortController();
  const python = await hangingPython(await tempDir(t));
  setTimeout(() => controller.abort(), 300);
  assert.equal((await runProcess(python, [], { signal: controller.signal })).aborted, true);
});

test('createPart writes a template that imports publish and carries the shop bend data', async (t) => {
  const root = await tempDir(t);
  for (const kind of ['plate', 'bracket', 'channel']) {
    const { file } = await createPart(root, { name: `demo-${kind}`, kind, material: '5052-H32', thicknessMm: 2.29 });
    assert.equal(file, `parts/demo-${kind}_part.py`);
    const text = await readFile(join(root, file), 'utf8');
    assert.match(text, /^from cad_ide_b123d import publish$/m);
    assert.match(text, /^THICKNESS = 2\.286$/m, 'the stock thickness, not the rounded request');
    assert.match(text, /^BEND_RADIUS = 0\.8128$/m);
    assert.match(text, /^K_FACTOR = 0\.37$/m);
    assert.match(text, new RegExp(`publish\\(part, "demo-${kind}"`));
    assert.doesNotMatch(text, /\$\{|undefined|NaN|null/);
  }
});

test('createPart refuses an existing file, an unsafe name and bad input', async (t) => {
  const root = await tempDir(t);
  const spec = { name: 'lid', kind: 'plate', material: '5052-H32', thicknessMm: 2.286 };
  const { file } = await createPart(root, spec);
  await writeFile(join(root, file), 'mine');
  await assert.rejects(createPart(root, spec), /already exists/);
  assert.equal(await readFile(join(root, file), 'utf8'), 'mine');
  for (const name of ['../lid', 'a/b', 'a\\b', '', '.lid', 'x'.repeat(129), 'con', 'NUL.a', 'a"b', null]) {
    await assert.rejects(createPart(root, { ...spec, name }), /name/i, String(name));
  }
  await assert.rejects(createPart(root, { ...spec, name: 'b', kind: 'sphere' }), /kind/);
  await assert.rejects(createPart(root, { ...spec, name: 'b', thicknessMm: 0 }), /thickness/);
  await assert.rejects(createPart(root, { ...spec, name: 'b', material: 'x\n"""' }), /material/);
  assert.deepEqual(await readdir(join(root, 'parts')), ['lid_part.py']);
});

test('a bent part without shop bend data is refused; a plate is allowed', async (t) => {
  const root = await tempDir(t);
  const spec = { name: 'arm', material: '6061-T6', thicknessMm: 3 };
  await assert.rejects(createPart(root, { ...spec, kind: 'channel' }), /no bend data for "6061-T6"/);
  const { file } = await createPart(root, { ...spec, kind: 'plate' });
  const text = await readFile(join(root, file), 'utf8');
  assert.match(text, /^THICKNESS = 3$/m);
  assert.doesNotMatch(text, /K_FACTOR|BEND_RADIUS/);
});

const PYTHON = process.env.CAD_IDE_B123D_PYTHON;
const PUBLISH_DIR = fileURLToPath(new URL('../lib/b123d', import.meta.url));
const skip = !PYTHON ? 'CAD_IDE_B123D_PYTHON is not set to a Python that has build123d'
  : !existsSync(join(PUBLISH_DIR, 'cad_ide_b123d.py')) ? 'lib/b123d/cad_ide_b123d.py is not in this tree' : false;

test('every template builds and passes the shop rules, thin and thick', { skip, timeout: 300000 }, async (t) => {
  const root = await tempDir(t);
  const shop = loadShop(null, 'sendcutsend');
  for (const [material, thicknessMm] of [['5052-H32', 2.286], ['5052-H32', 6.35], ['304 Stainless Steel', 0.762]]) {
    for (const kind of ['plate', 'bracket', 'channel']) {
      const name = `${kind}-${thicknessMm}`;
      const { file } = await createPart(root, { name, kind, material, thicknessMm });
      const result = await runProcess([PYTHON], [join(root, file)], {
        timeoutMs: 60000, env: { ...process.env, PYTHONPATH: PUBLISH_DIR, PYTHONUTF8: '1' },
      });
      assert.equal(result.code, 0, `${name}: ${result.stderr}`);
      const sheet = JSON.parse(await readFile(join(root, 'parts', 'out', `${name}.sheet.json`), 'utf8'));
      assert.equal(sheet.flat?.bends.length, { plate: 0, bracket: 1, channel: 2 }[kind], `${name}: ${sheet.reason}`);
      assert.deepEqual(evaluateSheetRules(sheet, shop), { status: 'pass', findings: [], reason: null }, name);
    }
  }
});

test('a part published where it sits in the assembly, as the guide says, keeps its flat pattern', { skip, timeout: 120000 }, async (t) => {
  const root = await tempDir(t);
  const { file } = await createPart(root, { name: 'rail', kind: 'channel', material: '5052-H32', thicknessMm: 2.286 });
  const text = await readFile(join(root, file), 'utf8');
  await writeFile(join(root, file), text.replace('publish(part,', 'from build123d import Pos, Rot\npublish(Pos(300, -40, THICKNESS + 1) * Rot(0, 0, 90) * part,'));
  const result = await runProcess([PYTHON], [join(root, file)], { timeoutMs: 60000, env: { ...process.env, PYTHONPATH: PUBLISH_DIR, PYTHONUTF8: '1' } });
  assert.equal(result.code, 0, result.stderr);
  const stl = join(root, 'parts', 'out', 'rail.stl');
  const facts = await meshFacts(stl);
  assert.ok(Math.abs(facts.minMm[2] - 3.286) < 0.01, `${facts.minMm}`);
  assert.ok(facts.minMm[0] > 200);
  const sheet = JSON.parse(await readFile(stl.replace('.stl', '.sheet.json'), 'utf8'));
  assert.equal(sheet.flat.bends.length, 2, sheet.reason);
  assert.equal(sheetMismatch(sheet, facts, parseStlTriangles(await readFile(stl)).triangles), null);
});

test('createPart does not follow a parts folder that leaves the project', async (t) => {
  const root = await tempDir(t);
  const outside = await tempDir(t);
  await symlink(outside, join(root, 'parts'), 'junction');
  await assert.rejects(createPart(root, { name: 'lid', kind: 'plate', material: 'Brass', thicknessMm: 3 }), /outside the project/);
  assert.deepEqual(await readdir(outside), []);
});

import { request as httpRequest } from 'node:http';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  MAX_REBUILD_PARTS,
  createBuildRunner,
  detectExternalBuildProcess,
  isLoopbackHost,
  parseAssembleLog,
  parseBuildLine,
  parseInterfacesLog,
  validateBuildRequest,
} from '../lib/build-runner.mjs';
import {
  computeButtonStates,
  computeWaterfallBars,
  formatBuildFinishToast,
  formatBuildPill,
} from '../public/build-bar.js';

test('parseBuildLine parses headers, timed/untimed steps, done footers, assemble summary, and errors', () => {
  assert.deepEqual(
    parseBuildLine('=== Daedalus R8 build (mesh-only, jobs=16, cache=on) ==='),
    { type: 'start', mode: 'mesh-only', jobs: 16, cache: true },
  );
  assert.deepEqual(
    parseBuildLine('=== Daedalus R8 build (fast, jobs=8, cache=off) ==='),
    { type: 'start', mode: 'fast', jobs: 8, cache: false },
  );
  assert.deepEqual(
    parseBuildLine('  [ok] slim.reels               0.05s (cached)'),
    { type: 'step', name: 'slim.reels', dt: 0.05, suffix: 'cached' },
  );
  assert.deepEqual(
    parseBuildLine('  [ok] model.py                 0.42s'),
    { type: 'step', name: 'model.py', dt: 0.42, suffix: '' },
  );
  assert.deepEqual(
    parseBuildLine('  [ok] check8 (home)            1.23s'),
    { type: 'step', name: 'check8 (home)', dt: 1.23, suffix: '' },
  );
  assert.deepEqual(
    parseBuildLine('  [ok] fast home check (42 touching pairs, 0 interferences)'),
    { type: 'step', name: 'fast home check', dt: 0, suffix: '42 touching pairs, 0 interferences' },
  );
  assert.deepEqual(
    parseBuildLine('=== Done (mesh-only) in 1.23s ==='),
    { type: 'done', ok: true, mode: 'mesh-only', totalSec: 1.23 },
  );
  assert.deepEqual(
    parseBuildLine('=== Daedalus R8 build (fast) PASSED in 12.34s ==='),
    { type: 'done', ok: true, mode: 'fast', totalSec: 12.34 },
  );
  assert.deepEqual(
    parseBuildLine('[fast_assemble] 617 parts (616 cached, 1 built across 1 workers) in 0.55s'),
    { type: 'assemble_summary', parts: 617, cached: 616, built: 1, workers: 1, durationSec: 0.55 },
  );

  const stepErr = parseBuildLine("RuntimeError: Step 'interfaces.tcl' failed (exit 1): DRAWEXE -b -f R8/tests/interfaces.tcl");
  assert.equal(stepErr.type, 'error');
  assert.equal(stepErr.step, 'interfaces.tcl');
  assert.equal(stepErr.exitCode, 1);

  const invErr = parseBuildLine('RuntimeError: Invalid shape s8: BRepCheck_NotClosed');
  assert.equal(invErr.type, 'error');
  assert.equal(invErr.part, 's8');

  const homeErr = parseBuildLine('Home interference in mm3:');
  assert.equal(homeErr.type, 'error');
  assert.equal(homeErr.step, 'fast home check');

  assert.equal(parseBuildLine('   '), null);
  assert.equal(parseBuildLine('regular stdout line'), null);
});

test('parseAssembleLog extracts counts, duration, and flags any invalid shapes', () => {
  const validLog = [
    'foot1 This shape seems to be valid',
    's8 This shape seems to be valid',
    'ForkBase This shape seems to be valid',
    '[fast_assemble] 617 parts (614 cached, 3 built across 2 workers) in 1.85s',
    'R8/Daedalus_R8.step : Write  Done (cache hit in 0.20s)',
  ].join('\n');

  const ok = parseAssembleLog(validLog);
  assert.equal(ok.ok, true);
  assert.equal(ok.hasSummary, true);
  assert.equal(ok.parts, 617);
  assert.equal(ok.cached, 614);
  assert.equal(ok.built, 3);
  assert.equal(ok.workers, 2);
  assert.equal(ok.durationSec, 1.85);
  assert.equal(ok.validCount, 3);
  assert.deepEqual(ok.invalid, []);

  const invalidLog = [
    'foot1 This shape seems to be valid',
    's8 This shape is not valid',
    's9 Faulty shapes in variables faulty_1 to faulty_2',
    'Faulty shapes in variables faulty_3 to faulty_4',
    'Invalid shape s10: BRepCheck_NotClosed',
    '[fast_assemble] 617 parts (614 cached, 3 built across 2 workers) in 2.10s',
  ].join('\n');

  const bad = parseAssembleLog(invalidLog);
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.invalid, ['s8', 's9', 's10']);
  assert.equal(bad.validCount, 1);

  const empty = parseAssembleLog('');
  assert.equal(empty.ok, false);
  assert.equal(empty.hasSummary, false);
  assert.deepEqual(empty.invalid, []);
});

test('parseInterfacesLog detects pass, fail, and missing states', () => {
  const passText = [
    'DRAW is running in batch mode',
    'Brace, retainer, take-up, wrist, wire and encoder gauges passed',
    'R8_INTERFACE_CHECKS_PASSED',
  ].join('\n');
  const p = parseInterfacesLog(passText);
  assert.equal(p.status, 'pass');
  assert.equal(p.passed, true);

  const failText = 'DRAW is running in batch mode\nclearance violation at gauge 3\n';
  const f = parseInterfacesLog(failText);
  assert.equal(f.status, 'fail');
  assert.equal(f.passed, false);
  assert.equal(f.detail, 'clearance violation at gauge 3');

  assert.equal(parseInterfacesLog('').status, 'missing');
});

test('isLoopbackHost and validateBuildRequest enforce strict security allowlists', () => {
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('localhost'), true);
  assert.equal(isLoopbackHost('::1'), true);
  assert.equal(isLoopbackHost('[::1]'), true);
  assert.equal(isLoopbackHost('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackHost('127.0.1.1'), true);
  assert.equal(isLoopbackHost('0.0.0.0'), false);
  assert.equal(isLoopbackHost('::'), false);
  assert.equal(isLoopbackHost('192.168.1.42'), false);
  assert.equal(isLoopbackHost('127.300.0.1'), false);

  const validParts = new Set(['s8', 's9', 'ForkBase', 'Wheel_Bolt0']);

  assert.deepEqual(validateBuildRequest({ mode: 'mesh-only' }), {
    ok: true,
    mode: 'mesh-only',
    parts: [],
    argv: ['--mesh-only'],
  });
  assert.deepEqual(validateBuildRequest({ mode: 'fast' }), {
    ok: true,
    mode: 'fast',
    parts: [],
    argv: ['--fast'],
  });
  assert.deepEqual(validateBuildRequest({ mode: 'parts', parts: ['s8', 's9', 's8'] }, validParts), {
    ok: true,
    mode: 'parts',
    parts: ['s8', 's9'],
    argv: ['--parts', 's8,s9'],
  });

  // Disallowed modes
  assert.equal(validateBuildRequest({ mode: 'full' }).ok, false);
  assert.equal(validateBuildRequest({ mode: '--no-cache' }).ok, false);
  assert.equal(validateBuildRequest({ mode: 'legacy' }).ok, false);
  assert.equal(validateBuildRequest(null).ok, false);

  // Disallowed part lists & injection attempts
  assert.equal(validateBuildRequest({ mode: 'parts', parts: [] }, validParts).ok, false);
  assert.equal(validateBuildRequest({ mode: 'parts', parts: ['s8;touch /tmp/pwn'] }, validParts).ok, false);
  assert.equal(validateBuildRequest({ mode: 'parts', parts: ['--no-cache'] }, validParts).ok, false);
  assert.equal(validateBuildRequest({ mode: 'parts', parts: ['../s8'] }, validParts).ok, false);
  assert.equal(validateBuildRequest({ mode: 'parts', parts: ['UnknownPart'] }, validParts).ok, false);

  const tooMany = Array.from({ length: MAX_REBUILD_PARTS + 1 }, (_, i) => `p${i}`);
  assert.equal(validateBuildRequest({ mode: 'parts', parts: tooMany }).ok, false);
});

test('detectExternalBuildProcess scans Linux /proc safely and filters by workspace root and PGID', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cad-ide-proc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const wsA = join(dir, 'wsA');
  const wsB = join(dir, 'wsB');
  const fakeProc = join(dir, 'proc');
  await mkdir(wsA, { recursive: true });
  await mkdir(wsB, { recursive: true });

  // PID 1001: fast_build.py in wsB (different workspace -> must be ignored for wsA)
  await mkdir(join(fakeProc, '1001'), { recursive: true });
  await writeFile(join(fakeProc, '1001', 'cmdline'), 'python3\0R8/fast_build.py\0--mesh-only\0');
  await writeFile(join(fakeProc, '1001', 'stat'), '1001 (python3) S 1 1001 1001 0 -1\n');
  await symlink(wsB, join(fakeProc, '1001', 'cwd'));

  assert.equal(
    detectExternalBuildProcess(wsA, { platform: 'linux', procDir: fakeProc }).active,
    false,
  );

  // PID 1002: fast_build.py --fast in wsA
  await mkdir(join(fakeProc, '1002'), { recursive: true });
  await writeFile(join(fakeProc, '1002', 'cmdline'), 'python3\0R8/fast_build.py\0--fast\0');
  await writeFile(join(fakeProc, '1002', 'stat'), '1002 (python3) S 1 5555 5555 0 -1\n');
  await symlink(wsA, join(fakeProc, '1002', 'cwd'));

  const hit = detectExternalBuildProcess(wsA, { platform: 'linux', procDir: fakeProc });
  assert.deepEqual(hit, { active: true, pid: 1002, mode: 'fast' });

  // Ignored when PGID matches our own build process group
  assert.equal(
    detectExternalBuildProcess(wsA, { platform: 'linux', procDir: fakeProc, ignorePgid: 5555 }).active,
    false,
  );

  // Guarded off on non-Linux platforms
  assert.equal(
    detectExternalBuildProcess(wsA, { platform: 'darwin', procDir: fakeProc }).active,
    false,
  );
});

async function makeTempWorkspace(t, { withBuildScript = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'cad-ide-build-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'checks'), { recursive: true });
  await mkdir(join(root, 'R8', 'mesh'), { recursive: true });
  if (withBuildScript) {
    await writeFile(join(root, 'env.sh'), '# test env\n');
    await writeFile(join(root, 'R8', 'build.sh'), '#!/usr/bin/env bash\necho ok\n');
    await chmod(join(root, 'R8', 'build.sh'), 0o755);
  }
  return root;
}

async function waitForCondition(fn, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for condition');
}

test('cancel also stops the processes that the build command started', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cad-ide-cancel-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  await writeFile(join(root, 'compile.cjs'), `require('node:fs').writeFileSync('child.pid', String(process.pid)); setTimeout(() => {}, 30000);`);
  const runner = createBuildRunner({
    root,
    host: '127.0.0.1',
    projectConfig: { build: { command: 'node compile.cjs && node compile.cjs' } }, // runs in a shell
  });
  t.after(() => runner.dispose());
  await runner.ready;
  assert.equal(runner.startBuild({ mode: 'fast' }).ok, true);
  let pid = 0;
  await waitForCondition(() => { try { pid = Number(readFileSync(join(root, 'child.pid'), 'utf8')); } catch {} return pid > 0; });
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  t.after(() => { if (alive()) process.kill(pid); });
  assert.equal(alive(), true);
  runner.cancelBuild();
  await waitForCondition(() => !runner.getStatus().running && !alive());
});

test('createBuildRunner: passive logs, trigger guard, single-flight, throttling, failure, and cancel', async (t) => {
  const root = await makeTempWorkspace(t, { withBuildScript: true });
  await writeFile(
    join(root, 'checks', 'assemble8.log'),
    'PartA This shape seems to be valid\n[fast_assemble] 10 parts (9 cached, 1 built across 1 workers) in 0.44s\n',
  );
  await writeFile(join(root, 'checks', 'interfaces8.log'), 'R8_INTERFACE_CHECKS_PASSED\n');

  // 1. Non-loopback host disables trigger while passive watcher still parses logs
  const remoteRunner = createBuildRunner({ root, host: '0.0.0.0', pollIntervalMs: 5000 });
  t.after(() => remoteRunner.dispose());
  await remoteRunner.ready;
  const remoteStatus = remoteRunner.getStatus();
  assert.equal(remoteStatus.triggerEnabled, false);
  assert.equal(remoteStatus.last.parts, 10);
  assert.equal(remoteStatus.last.cached, 9);
  assert.equal(remoteStatus.last.built, 1);
  assert.equal(remoteStatus.last.interfaces, 'pass');
  assert.equal(remoteRunner.startBuild({ mode: 'mesh-only' }).status, 403);

  // 2. Missing R8/build.sh disables trigger
  const noScriptRoot = await makeTempWorkspace(t, { withBuildScript: false });
  const noScriptRunner = createBuildRunner({ root: noScriptRoot, host: '127.0.0.1', pollIntervalMs: 5000 });
  t.after(() => noScriptRunner.dispose());
  await noScriptRunner.ready;
  assert.equal(noScriptRunner.getStatus().triggerEnabled, false);

  // 3. Injectable fake build script: streaming, throttling, single-flight, and completion
  const fakeScript = join(root, 'fake-build.mjs');
  await writeFile(
    fakeScript,
    `
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const mode = args.includes('--fast') ? 'fast' : 'mesh-only';
console.log(\`=== Daedalus R8 build (\${mode}, jobs=4, cache=on) ===\`);
for (let i = 0; i < 40; i++) console.log('burst line ' + i);
console.log('  [ok] model.py                 0.12s');
setTimeout(() => {
  console.log('  [ok] fast_assemble            0.34s (cached)');
  fs.writeFileSync(
    path.join(process.cwd(), 'checks', 'assemble8.log'),
    'PartA This shape seems to be valid\\n[fast_assemble] 12 parts (10 cached, 2 built across 2 workers) in 0.34s\\n'
  );
  console.log(\`=== Done (\${mode}) in 0.50s ===\`);
}, 80);
`,
  );

  const emitTimes = [];
  const runner = createBuildRunner({
    root,
    host: '127.0.0.1',
    throttleMs: 250,
    pollIntervalMs: 5000,
    commandBuilder: (argv) => ({ command: process.execPath, args: [fakeScript, ...argv] }),
    onChange: () => { emitTimes.push(Date.now()); },
  });
  t.after(() => runner.dispose());
  await runner.ready;

  const started = runner.startBuild({ mode: 'mesh-only' });
  assert.equal(started.ok, true);
  assert.equal(started.status, 202);

  // Single-flight: second startBuild refused with 409
  const second = runner.startBuild({ mode: 'fast' });
  assert.equal(second.ok, false);
  assert.equal(second.status, 409);

  await waitForCondition(() => !runner.getStatus().running);
  const doneStatus = runner.getStatus();
  assert.equal(doneStatus.running, false);
  assert.equal(doneStatus.last.ok, true);
  assert.equal(doneStatus.last.mode, 'mesh-only');
  assert.equal(doneStatus.last.totalSec, 0.5);
  assert.equal(doneStatus.last.parts, 12);
  assert.equal(doneStatus.last.cached, 10);
  assert.equal(doneStatus.last.built, 2);
  assert.equal(doneStatus.steps.length, 2);
  assert.equal(doneStatus.steps[0].name, 'model.py');
  assert.equal(doneStatus.steps[1].suffix, 'cached');
  // 40 burst lines emitted in <100ms must be throttled to <= 4/s
  assert.ok(emitTimes.length <= 4, `expected throttled emits <= 4, got ${emitTimes.length}`);

  // 4. Non-zero exit failure captures stderr in tail and sets last.ok = false
  const failScript = join(root, 'fail-build.mjs');
  await writeFile(
    failScript,
    `
console.log('=== Daedalus R8 build (fast, jobs=2, cache=on) ===');
console.log('  [ok] model.py                 0.05s');
console.error("RuntimeError: Step 'interfaces.tcl' failed (exit 1): gauge failed");
process.exit(1);
`,
  );
  const failRunner = createBuildRunner({
    root,
    host: '127.0.0.1',
    throttleMs: 25,
    pollIntervalMs: 5000,
    commandBuilder: (argv) => ({ command: process.execPath, args: [failScript, ...argv] }),
  });
  t.after(() => failRunner.dispose());
  await failRunner.ready;
  assert.equal(failRunner.startBuild({ mode: 'fast' }).ok, true);
  await waitForCondition(() => !failRunner.getStatus().running);
  const failedStatus = failRunner.getStatus();
  assert.equal(failedStatus.last.ok, false);
  assert.equal(failedStatus.last.mode, 'fast');
  assert.ok(failedStatus.tail.some((l) => l.includes("Step 'interfaces.tcl' failed")));

  // 5. Passive watcher detects external updates to assemble8.log & interfaces8.log
  const watchRoot = await makeTempWorkspace(t, { withBuildScript: false });
  let watchUpdates = 0;
  const watchRunner = createBuildRunner({
    root: watchRoot,
    host: '127.0.0.1',
    throttleMs: 25,
    pollIntervalMs: 5000,
    onChange: () => { watchUpdates++; },
  });
  t.after(() => watchRunner.dispose());
  await watchRunner.ready;

  await writeFile(
    join(watchRoot, 'checks', 'assemble8.log'),
    'PartA This shape is not valid\n[fast_assemble] 5 parts (4 cached, 1 built across 1 workers) in 0.90s\n',
  );
  await writeFile(join(watchRoot, 'checks', 'interfaces8.log'), 'DRAW error: gauge failed\n');
  await waitForCondition(() => watchRunner.getStatus().last.parts === 5 && watchRunner.getStatus().last.interfaces === 'fail');
  const watched = watchRunner.getStatus();
  assert.equal(watched.last.ok, false);
  assert.deepEqual(watched.last.invalid, ['PartA']);
  assert.equal(watched.last.interfaces, 'fail');
  assert.ok(watchUpdates >= 1);

  // 6. Cancel sends SIGTERM to process group
  const slowScript = join(root, 'slow-build.sh');
  await writeFile(
    slowScript,
    '#!/usr/bin/env bash\necho "=== Daedalus R8 build (fast, jobs=2, cache=on) ==="\nsleep 30 &\nwait\n',
  );
  await chmod(slowScript, 0o755);

  const cancelRunner = createBuildRunner({
    root,
    host: '127.0.0.1',
    throttleMs: 50,
    pollIntervalMs: 5000,
    commandBuilder: (argv) => ({ command: 'bash', args: [slowScript, ...argv] }),
  });
  t.after(() => cancelRunner.dispose());
  await cancelRunner.ready;

  assert.equal(cancelRunner.cancelBuild().status, 409);
  assert.equal(cancelRunner.startBuild({ mode: 'fast' }).ok, true);
  await new Promise((r) => setTimeout(r, 80));

  const cancelled = cancelRunner.cancelBuild();
  assert.equal(cancelled.ok, true);
  await waitForCondition(() => !cancelRunner.getStatus().running);
  assert.equal(cancelRunner.getStatus().last.ok, false);

  // 5. External build via fake /proc blocks startBuild with 409
  const fakeProc = join(root, 'fakeproc');
  await mkdir(join(fakeProc, '4242'), { recursive: true });
  await writeFile(join(fakeProc, '4242', 'cmdline'), 'python3\0R8/fast_build.py\0--fast\0');
  await writeFile(join(fakeProc, '4242', 'stat'), '4242 (python3) S 1 4242 4242 0 -1\n');
  await symlink(root, join(fakeProc, '4242', 'cwd'));

  const extRunner = createBuildRunner({
    root,
    host: '127.0.0.1',
    platform: 'linux',
    procDir: fakeProc,
    pollIntervalMs: 5000,
    commandBuilder: (argv) => ({ command: process.execPath, args: [fakeScript, ...argv] }),
  });
  t.after(() => extRunner.dispose());
  await extRunner.ready;

  assert.equal(extRunner.getStatus().running, true);
  assert.equal(extRunner.getStatus().external, true);
  const blocked = extRunner.startBuild({ mode: 'mesh-only' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, 409);
  assert.equal(extRunner.cancelBuild().status, 409);
});

test('frontend build-bar helpers format pill states, waterfall bars, button states, and toasts', () => {
  const okPill = formatBuildPill({
    running: false,
    external: false,
    last: { ok: true, mode: 'mesh-only', totalSec: 2.1, built: 3, cached: 614, parts: 617, invalid: [] },
    triggerEnabled: true,
  });
  assert.equal(okPill.state, 'ok');
  assert.equal(okPill.text, '✓ mesh-only 2.1s · 3 built');

  const runPill = formatBuildPill(
    {
      running: true,
      external: false,
      mode: 'fast',
      startedAt: 10_000,
      steps: [{ name: 'model.py', dt: 0.4 }, { name: 'interfaces.tcl', dt: 1.1 }],
    },
    12_400,
  );
  assert.equal(runPill.state, 'running');
  assert.equal(runPill.text, 'fast 2.4s · interfaces.tcl');

  const extPill = formatBuildPill({ running: true, external: true, mode: 'external' });
  assert.equal(extPill.state, 'external');
  assert.equal(extPill.text, 'building (external)');

  const failPill = formatBuildPill({
    running: false,
    external: false,
    last: { ok: false, mode: 'fast', totalSec: 4.2, invalid: ['s8'] },
  });
  assert.equal(failPill.state, 'fail');
  assert.ok(failPill.text.includes('failed'));
  assert.ok(failPill.text.includes('1 invalid'));

  const bars = computeWaterfallBars([
    { name: 'model.py', dt: 0.5, suffix: '' },
    { name: 'fast_assemble', dt: 2.0, suffix: 'cached' },
  ]);
  assert.equal(bars[0].pct, 25);
  assert.equal(bars[1].pct, 100);

  const disabledBtns = computeButtonStates({ triggerEnabled: false, running: false }, ['s8']);
  assert.equal(disabledBtns.meshOnly.disabled, true);
  assert.equal(disabledBtns.rebuildSelected.disabled, true);

  const idleNoSel = computeButtonStates({ triggerEnabled: true, running: false }, []);
  assert.equal(idleNoSel.rebuildSelected.disabled, true);
  assert.equal(idleNoSel.meshOnly.disabled, false);
  assert.equal(idleNoSel.cancel.disabled, true);

  const idleWithSel = computeButtonStates({ triggerEnabled: true, running: false }, ['s8', 's9']);
  assert.equal(idleWithSel.rebuildSelected.disabled, false);

  const runningBtns = computeButtonStates({ triggerEnabled: true, running: true, external: false }, ['s8']);
  assert.equal(runningBtns.meshOnly.disabled, true);
  assert.equal(runningBtns.cancel.disabled, false);

  const extBtns = computeButtonStates({ triggerEnabled: true, running: true, external: true }, ['s8']);
  assert.equal(extBtns.cancel.disabled, true);

  assert.equal(
    formatBuildFinishToast({ mode: 'mesh-only', totalSec: 2.1, built: 3 }),
    'build passed: mesh-only · 2.1s · 3 built',
  );
});

async function openStream(base, model, signal) {
  const res = await fetch(base + '/api/events?model=' + model, { signal });
  assert.equal(res.status, 200);
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  return async function next(event) {
    for (;;) {
      while (!buffer.includes('\n\n')) {
        const chunk = await reader.read();
        assert.ok(!chunk.done, 'event stream ended early');
        buffer += chunk.value;
      }
      const split = buffer.indexOf('\n\n');
      const block = buffer.slice(0, split);
      buffer = buffer.slice(split + 2);
      if (block.startsWith('event: ' + event + '\n')) return JSON.parse(block.split('\ndata: ')[1]);
    }
  };
}

test('server.mjs exposes /api/build/status, /api/build, /api/build/cancel and SSE build_status', { timeout: 20000 }, async (t) => {
  const root = await makeTempWorkspace(t, { withBuildScript: true });
  const stl = Buffer.alloc(134);
  stl.writeUInt32LE(1, 80);
  await writeFile(join(root, 'R8', 'mesh', 'PartA.stl'), stl);
  await writeFile(join(root, 'R8', 'parts.txt'), '0 PartA P\n');
  await writeFile(
    join(root, 'checks', 'assemble8.log'),
    'PartA This shape seems to be valid\n[fast_assemble] 1 parts (1 cached, 0 built across 1 workers) in 0.25s\n',
  );
  await writeFile(join(root, 'checks', 'interfaces8.log'), 'R8_INTERFACE_CHECKS_PASSED\n');

  // Fake R8/build.sh in temp dir so server runs the real bash -c 'source env.sh && bash R8/build.sh "$@"' path safely
  await writeFile(
    join(root, 'R8', 'build.sh'),
    `#!/usr/bin/env bash
set -euo pipefail
echo "=== Daedalus R8 build (mesh-only, jobs=2, cache=on) ==="
echo "args: $*"
echo "  [ok] model.py                 0.10s"
sleep 0.08
cat <<'EOF' > checks/assemble8.log
PartA This shape seems to be valid
[fast_assemble] 1 parts (0 cached, 1 built across 1 workers) in 0.15s
EOF
echo "  [ok] fast_assemble            0.15s (built)"
echo "=== Done (mesh-only) in 0.30s ==="
`,
  );
  await chmod(join(root, 'R8', 'build.sh'), 0o755);

  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  const cli = fileURLToPath(new URL('../server.mjs', import.meta.url));
  const child = spawn(process.execPath, [cli, '--port', String(port), '--root', root], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const control = new AbortController();
  const timeout = setTimeout(() => control.abort(), 17000);

  try {
    await once(child.stdout, 'data', { signal: control.signal });
    const base = 'http://127.0.0.1:' + port;
    const model = encodeURIComponent('R8/mesh');

    // Initial GET /api/build/status
    const stRes = await fetch(`${base}/api/build/status`, { signal: control.signal });
    assert.equal(stRes.status, 200);
    const initial = await stRes.json();
    assert.equal(initial.triggerEnabled, true);
    assert.equal(initial.running, false);
    assert.equal(initial.last.parts, 1);
    assert.equal(initial.last.interfaces, 'pass');

    // Cross-site / rebinding guard on mutating endpoints (no build may start from these)
    const csrfPlain = await fetch(`${base}/api/build`, {
      method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{"mode":"mesh-only"}', signal: control.signal,
    });
    assert.equal(csrfPlain.status, 403);
    const csrfOrigin = await fetch(`${base}/api/build`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: '{"mode":"mesh-only"}', signal: control.signal,
    });
    assert.equal(csrfOrigin.status, 403);
    // fetch() drops a custom Host header, so send the DNS-rebinding probe with node:http directly
    const csrfHostStatus = await new Promise((resolve, reject) => {
      const rq = httpRequest({ host: '127.0.0.1', port, path: '/api/build', method: 'POST',
        headers: { 'Content-Type': 'application/json', Host: 'rebind.evil.example:' + port } }, (rs) => { rs.resume(); resolve(rs.statusCode); });
      rq.on('error', reject); rq.end('{"mode":"mesh-only"}');
    });
    assert.equal(csrfHostStatus, 403);
    assert.equal((await (await fetch(`${base}/api/build/status`, { signal: control.signal })).json()).running, false);

    // Validation rejections via HTTP
    const badMode = await fetch(`${base}/api/build`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'full' }),
      signal: control.signal,
    });
    assert.equal(badMode.status, 400);

    const badPart = await fetch(`${base}/api/build`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'parts', parts: ['DoesNotExist'], modelId: 'R8/mesh' }),
      signal: control.signal,
    });
    assert.equal(badPart.status, 400);

    const cancelIdle = await fetch(`${base}/api/build/cancel`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: control.signal });
    assert.equal(cancelIdle.status, 409);

    // Open SSE stream and trigger a valid --parts build
    const stream = await openStream(base, model, control.signal);
    await stream('connected');
    const initialEvt = await stream('build_status');
    assert.equal(initialEvt.running, false);

    const trigRes = await fetch(`${base}/api/build`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'parts', parts: ['PartA'], modelId: 'R8/mesh' }),
      signal: control.signal,
    });
    assert.equal(trigRes.status, 202);

    // Wait for SSE build_status finishing event
    let finalEvt = null;
    for (let i = 0; i < 15; i++) {
      const evt = await stream('build_status');
      if (!evt.running && evt.last?.mode === 'parts' && evt.last?.ok === true) {
        finalEvt = evt;
        break;
      }
    }
    assert.ok(finalEvt, 'expected final build_status SSE event');
    assert.equal(finalEvt.last.built, 1);
    assert.equal(finalEvt.last.totalSec, 0.3);
    assert.ok(finalEvt.tail.some((l) => l.includes('args: --parts PartA')));
    assert.equal(finalEvt.steps.length, 2);
  } finally {
    clearTimeout(timeout);
    control.abort();
    if (child.exitCode === null) {
      const done = once(child, 'exit');
      child.kill();
      await done;
    }
  }
});

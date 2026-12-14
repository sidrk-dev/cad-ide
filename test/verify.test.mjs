import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Box3, Matrix4, Vector3 } from 'three';
import {
  parseClearanceCsv,
  parseCommonTxt,
  parseContactsTxt,
  parseJointsCsv,
  parseWristFitCsv,
  readVerificationReport,
} from '../lib/verify.mjs';
import {
  buildAiFixText,
  computeSectionBoxForParts,
  filterFindings,
  formatFindingValue,
  formatPose,
} from '../public/verify.js';

test('parseCommonTxt skips banners, ignores <= 1e-5 mm³, flags overlaps, and handles invalid input', () => {
  const sample = [
    '1',
    'Draw[1]> pload ALL',
    'housing s10 0',
    'foot1 s8 9.9e-6',
    'foot2 s8 -1e-6',
    'ArmUpper Forearm 95.77',
    'Cheek0 YawDrum -0.025',
    'truncated_line_mid_write s8',
  ].join('\n');

  const res = parseCommonTxt(sample);
  assert.equal(res.ok, true);
  assert.equal(res.rowCount, 5);
  assert.equal(res.findings.length, 2);
  assert.equal(res.findings[0].severity, 'fail');
  assert.equal(res.findings[0].kind, 'interference');
  assert.deepEqual(res.findings[0].parts, ['ArmUpper', 'Forearm']);
  assert.equal(res.findings[0].value, 95.77);
  assert.equal(res.findings[0].unit, 'mm³');
  assert.equal(res.findings[1].value, 0.025);

  assert.equal(parseCommonTxt('').ok, false);
  assert.equal(parseCommonTxt('1\nDraw[1]>\n').ok, false);
});

test('parseContactsTxt ignores home touches and Cord-Cord pairs in strand_contacts.txt', () => {
  const touchSample = [
    'housing s10 0 0 0 0',
    'ArmUpper Forearm 30 60 90 0',
    'WristSheave Cuff 0 0 0 -15',
  ].join('\n');

  const touch = parseContactsTxt(touchSample, { source: 'touch.txt' });
  assert.equal(touch.ok, true);
  assert.equal(touch.findings.length, 2);
  assert.equal(touch.findings[0].kind, 'sweep_contact');
  assert.equal(touch.findings[0].severity, 'fail');
  assert.deepEqual(touch.findings[0].pose, { q: 30, f: 60, w: 90, side: 0 });
  assert.deepEqual(touch.findings[1].pose, { q: 0, f: 0, w: 0, side: -15 });

  const strandSample = [
    'CordA CordB 10 20 30 5',
    'CordA Cuff 0 0 0 0',
    'CordA Cuff 15 45 60 -10',
  ].join('\n');

  const strand = parseContactsTxt(strandSample, { source: 'strand_contacts.txt' });
  assert.equal(strand.ok, true);
  assert.equal(strand.findings.length, 1);
  assert.equal(strand.findings[0].kind, 'strand_contact');
  assert.deepEqual(strand.findings[0].parts, ['CordA', 'Cuff']);
  assert.deepEqual(strand.findings[0].pose, { q: 15, f: 45, w: 60, side: -10 });

  // Empty strand_contacts.txt is valid (0 contacts); non-empty garbage is unparsed
  assert.deepEqual(parseContactsTxt('', { source: 'strand_contacts.txt' }), { ok: true, findings: [], rowCount: 0 });
  assert.equal(parseContactsTxt('corrupted output without columns').ok, false);
});

test('parseClearanceCsv flags only undersize passages (< -0.06), the chord-error allowance', () => {
  const csv = [
    'Fastener,Thread,Print,Inscribed_dia_mm,Target_mm',
    'BoltFail,#8-32,s22,5.08,5.2',
    'BoltWarn,#8-32,s23,5.162,5.2',
    'BoltPass,#8-32,s24,5.35,5.2',
    'TruncatedBolt,#8-32',
  ].join('\n');

  const res = parseClearanceCsv(csv);
  assert.equal(res.ok, true);
  assert.equal(res.findings.length, 1);
  assert.equal(res.findings[0].severity, 'fail');
  assert.deepEqual(res.findings[0].parts, ['BoltFail', 's22']);
  assert.equal(res.findings[0].value, -0.12);

  assert.equal(parseClearanceCsv('').ok, false);
  assert.equal(parseClearanceCsv('Wrong,Header\n1,2\n').ok, false);
});

test('parseJointsCsv mirrors joints.py rules for missing receiver, engagement, and projection', () => {
  const jointsJson = JSON.stringify({
    BoltMissing: ['#8-32', '', 6.0],
    BoltShort: ['M4', '', 5.5],
    BoltTolOk: ['M4', '', 5.5],
    BoltNutLow: ['#8-32', 'BoltNutLowNut', 0],
    BoltNutOk: ['#8-32', 'BoltNutOkNut', 0],
  });
  const jointsCsv = [
    'Fastener,Thread,Receiver,Measurement,mm',
    'BoltMissing,#8-32,none,engagement,0',
    'BoltShort,M4,EmovingFace,engagement,4.5',
    'BoltTolOk,M4,EmovingFace,engagement,5.05',
    'BoltNutLow,#8-32,BoltNutLowNut,projection,0.5',
    'BoltNutOk,#8-32,BoltNutOkNut,projection,0.8',
    'DeckTie0,1/4-20,DeckTie0Nut,projection,2.1',
    'DeckTie1,1/4-20,DeckTie1Nut,projection,2.54',
  ].join('\n');

  const res = parseJointsCsv(jointsCsv, jointsJson);
  assert.equal(res.ok, true);
  assert.equal(res.findings.length, 4);
  assert.deepEqual(res.findings.map((f) => f.parts), [
    ['BoltMissing'],
    ['BoltShort', 'EmovingFace'],
    ['BoltNutLow', 'BoltNutLowNut'],
    ['DeckTie0', 'DeckTie0Nut'],
  ]);
  assert.ok(res.findings.every((f) => f.severity === 'fail' && f.kind === 'joint'));
  assert.equal(res.findings[1].value, -1);

  // Still catches Receiver 'none' and low projection even if joints.json is corrupt/missing
  const noJson = parseJointsCsv(jointsCsv, '{bad json');
  assert.equal(noJson.ok, true);
  assert.equal(noJson.findings.length, 3);
});

test('parseWristFitCsv classifies fail (< 0), warn (< 0.3), and pass (>= 0.3)', () => {
  const csv = [
    'Moving,From_deg,To_deg,Step_deg,Closest_part,Angle_deg,Minimum_mm,Required_mm',
    'ForkBase,0,-90,0.5,Cuff,-45.0,0.50,0.75',
    'Yaw transfer to cuff,-150,150,0.5,Cuff,-9.5,0.8584,0.8000',
    'ThirdTube,0,160,0.5,Wfaceplate,0.0,6.2894,1.5000',
  ].join('\n');

  const res = parseWristFitCsv(csv);
  assert.equal(res.ok, true);
  assert.equal(res.findings.length, 2);
  assert.equal(res.findings[0].severity, 'fail');
  assert.equal(res.findings[0].value, -0.25);
  assert.deepEqual(res.findings[0].pose, { angle: -45 });
  assert.equal(res.findings[1].severity, 'warn');
  assert.deepEqual(res.findings[1].parts, ['Yaw transfer to cuff', 'Cuff']);
  assert.deepEqual(res.findings[1].pose, { angle: -9.5 });
});

async function makeFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'cad-ide-verify-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, 'Test');
  const mesh = join(folder, 'mesh');
  const testsDir = join(folder, 'tests');
  await mkdir(mesh, { recursive: true });
  await mkdir(testsDir, { recursive: true });

  const stl = Buffer.alloc(134);
  stl.writeUInt32LE(1, 80);
  const stlPath = join(mesh, 'PartA.stl');
  await writeFile(stlPath, stl);
  await writeFile(join(folder, 'parts.txt'), '0 PartA P\n');

  const tOld = new Date(Date.now() - 120_000);
  const tMesh = new Date(Date.now() - 60_000);
  const tNew = new Date(Date.now() - 10_000);
  await utimes(stlPath, tMesh, tMesh);

  await writeFile(join(testsDir, 'common.txt'), '1\nPartA PartB 12.5\n');
  await utimes(join(testsDir, 'common.txt'), tOld, tOld);

  await writeFile(join(testsDir, 'touch.txt'), 'PartA PartB 0 0 0 0\n');
  await utimes(join(testsDir, 'touch.txt'), tNew, tNew);

  await writeFile(join(testsDir, 'strand_contacts.txt'), '');
  await utimes(join(testsDir, 'strand_contacts.txt'), tNew, tNew);

  await writeFile(join(testsDir, 'clearance.csv'), 'Fastener,Thread,Print,Inscribed_dia_mm,Target_mm\nBolt1,#8-32,PartA,5.16,5.2\n');
  await utimes(join(testsDir, 'clearance.csv'), tNew, tNew);

  await writeFile(join(testsDir, 'joints.csv'), 'corrupt half written');
  await utimes(join(testsDir, 'joints.csv'), tNew, tNew);

  // wrist_fit.csv intentionally missing
  return { root, folder, mesh, testsDir, stlPath };
}

test('readVerificationReport reports stale, ok, missing, unparsed, and enforces workspace containment', async (t) => {
  const { root, folder, mesh, testsDir } = await makeFixture(t);
  const entry = { kind: 'dir', path: mesh };
  const report = await readVerificationReport(entry, root);

  const byFile = new Map(report.sources.map((s) => [s.file, s]));
  assert.equal(byFile.get('common.txt').status, 'stale');
  assert.equal(byFile.get('touch.txt').status, 'ok');
  assert.equal(byFile.get('strand_contacts.txt').status, 'ok');
  assert.equal(byFile.get('clearance.csv').status, 'ok');
  assert.equal(byFile.get('joints.csv').status, 'unparsed');
  assert.equal(byFile.get('wrist_fit.csv').status, 'missing');

  assert.deepEqual(report.summary, { fail: 1, warn: 0 });
  assert.equal(report.findings[0].severity, 'fail');
  assert.equal(report.findings.length, 1);

  // Non-dir models, non-assembly folders (plates), and outside-workspace roots must not borrow tests/
  const plate = join(folder, 'plates');
  await mkdir(plate);
  assert.equal((await readVerificationReport({ kind: 'step', path: mesh }, root)).findings.length, 0);
  assert.equal((await readVerificationReport({ kind: 'dir', path: plate }, root)).findings.length, 0);
  assert.equal((await readVerificationReport(entry, mesh)).findings.length, 0);

  // Symlinked result file is rejected as unparsed
  await symlink(join(testsDir, 'clearance.csv'), join(testsDir, 'wrist_fit.csv'));
  const symReport = await readVerificationReport(entry, root);
  assert.equal(symReport.sources.find((s) => s.file === 'wrist_fit.csv').status, 'unparsed');
});

test('frontend verification helpers filter, format, build AI prompts, and compute section boxes', () => {
  const findings = [
    { id: '1', kind: 'interference', severity: 'fail', parts: ['s8', 's17'], value: 95.77, unit: 'mm³', source: 'common.txt', message: 'overlap' },
    { id: '2', kind: 'clearance', severity: 'warn', parts: ['Bolt1', 's22'], value: -0.038, unit: 'mm', source: 'clearance.csv', message: 'tight' },
    { id: '3', kind: 'sweep_contact', severity: 'fail', parts: ['Arm', 'Cuff'], value: null, unit: '', pose: { q: 10, f: 45, w: 55, side: 0 }, source: 'touch.txt', message: 'hit' },
  ];

  assert.equal(filterFindings(findings, { severity: 'fail' }).length, 2);
  assert.equal(filterFindings(findings, { severity: 'warn' }).length, 1);
  assert.equal(filterFindings(findings, { severity: 'all', search: 's22 tight' }).length, 1);

  assert.equal(formatFindingValue(findings[0]), '95.77 mm³');
  assert.equal(formatFindingValue(findings[1]), 'margin −0.038 mm');
  assert.equal(formatPose(findings[2].pose), 'q=10° f=45° w=55° side=0°');
  assert.equal(formatPose({ angle: -9.5 }), 'angle -9.5°');

  const prompt = buildAiFixText(findings[0]);
  assert.ok(prompt.includes('s8'));
  assert.ok(prompt.includes('s17'));
  assert.ok(prompt.includes('95.8 mm³'));
  assert.ok(prompt.includes('common.txt'));

  const posePrompt = buildAiFixText(findings[2]);
  assert.ok(posePrompt.includes('q=10°'));
  assert.ok(posePrompt.includes('touch.txt'));

  // Overlap box when two parts intersect; union box when disjoint
  const recA = { bbox: new Box3(new Vector3(0, 0, 0), new Vector3(10, 10, 10)), mesh: { updateMatrixWorld() {}, matrixWorld: new Matrix4() } };
  const recB = { bbox: new Box3(new Vector3(5, 5, 5), new Vector3(15, 15, 15)), mesh: { updateMatrixWorld() {}, matrixWorld: new Matrix4() } };
  const recC = { bbox: new Box3(new Vector3(50, 0, 0), new Vector3(60, 10, 10)), mesh: { updateMatrixWorld() {}, matrixWorld: new Matrix4() } };

  const overlap = computeSectionBoxForParts([recA, recB]);
  assert.deepEqual(overlap.min.toArray(), [5, 5, 5]);
  assert.deepEqual(overlap.max.toArray(), [10, 10, 10]);

  const union = computeSectionBoxForParts([recA, recC]);
  assert.deepEqual(union.min.toArray(), [0, 0, 0]);
  assert.deepEqual(union.max.toArray(), [60, 10, 10]);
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

test('GET /api/verify and SSE verify_changed stream live updates when tests/ files change', { timeout: 20000 }, async (t) => {
  const { root, testsDir } = await makeFixture(t);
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
    const model = encodeURIComponent('Test/mesh');

    const resp = await fetch(`${base}/api/verify?model=${model}`, { signal: control.signal });
    assert.equal(resp.status, 200);
    const initial = await resp.json();
    assert.deepEqual(initial.summary, { fail: 1, warn: 0 });

    const stream = await openStream(base, model, control.signal);
    await stream('connected');

    // Fix the interference in tests/common.txt -> should broadcast verify_changed with fail: 0
    await writeFile(join(testsDir, 'common.txt'), '1\nPartA PartB 0\n');
    const updated = await stream('verify_changed');
    assert.equal(updated.modelId, 'Test/mesh');
    assert.equal(updated.report.summary.fail, 0);
    assert.equal(updated.report.summary.warn, 0);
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

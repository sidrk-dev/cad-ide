import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { evaluateLocked, lockChecks, lockState } from '../lib/design/checks.mjs';
import { appendLog, verifyLog } from '../lib/design/log.mjs';
import {
  buildReviewPacket,
  listFindings,
  proposeCheck,
  resolveFinding,
  submitFindings,
} from '../lib/design/reviews.mjs';

const MASS = { id: 'mass', metric: 'cover.massG', op: '<=', limit: 120, unit: 'g', why: 'Hand-held limit' };
const GAP = { id: 'gap', metric: 'cover.gapMm', op: '>=', limit: 0.5, unit: 'mm', why: 'Clears the wall' };
const FINDING = { severity: 'fail', rule: 'tool access', partIds: ['cover'], message: 'Driver cannot reach the rear screw', measured: 8, limit: 12, unit: 'mm', at: null };
const CARD = { schema: 1, id: 'lid-joint', kind: 'mechanical', title: 'Lid to base', a: { part: 'lid' }, b: { part: 'base' } };

async function put(root, rel, text) {
  const file = path.join(root, rel);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, typeof text === 'string' ? text : JSON.stringify(text));
}

async function project(t) {
  const parent = await mkdtemp(path.join(tmpdir(), 'cad-ide-review-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = path.join(parent, 'desk-lamp');
  await put(root, 'design/checks.json', { schema: 1, checks: [MASS] });
  await put(root, 'design/brief.md', 'A lamp cover that one person can fit by hand.');
  await put(root, 'design/cards/lid-joint.json', { ...CARD, history: 'SECRET-HISTORY' });
  await put(root, 'out/cover.step', 'ISO-10303-21;');
  return root;
}

test('packet holds the brief, CAD and results, and no history', async (t) => {
  const root = await project(t);
  await lockChecks(root, { by: 'SECRET-PERSON' });
  await submitFindings(root, { role: 'physics', findings: [{ ...FINDING, message: 'SECRET-FINDING' }] });
  await appendLog(root, { type: 'note', text: 'SECRET-LOG' });
  await put(root, '.git/COMMIT_EDITMSG.step', 'SECRET-COMMIT');
  await put(root, '.cad-ide/design/trials/t1.json', { title: 'SECRET-TRIAL' });
  await put(root, 'design/trial-notes.md', 'SECRET-NOTES');
  await put(root, 'node_modules/x/part.stl', 'SECRET-DEP');
  await put(root, 'design/cards/broken.json', '{ SECRET-BROKEN');

  const packet = await buildReviewPacket(root, {
    role: 'manufacturing',
    metrics: { 'cover.massG': { value: 150, unit: 'g', source: 'mesh', note: 'SECRET-METRIC' } },
  });
  assert.deepEqual(Object.keys(packet).sort(), ['brief', 'files', 'results']);
  assert.doesNotMatch(JSON.stringify(packet), /SECRET/);
  assert.match(packet.brief, /one person can fit by hand/);
  assert.match(packet.brief, /fastener/i);
  assert.deepEqual(packet.files.map((f) => f.path), ['design/cards/broken.json', 'design/cards/lid-joint.json', 'out/cover.step']);
  assert.ok(packet.files[0].error);
  assert.equal(packet.files[1].card.id, 'lid-joint');
  assert.match(packet.files[2].sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(packet.results, [{ id: 'mass', status: 'fail', value: 150, limit: 120, reason: null }]);
});

test('packet: results are skipped, not absent, without metrics or a lock', async (t) => {
  const root = await project(t);
  assert.deepEqual((await buildReviewPacket(root, { role: 'physics' })).results.map((r) => r.status), ['skipped']);
  await lockChecks(root, { by: 'pat' });
  assert.deepEqual((await buildReviewPacket(root, { role: 'physics' })).results.map((r) => [r.id, r.status]), [['mass', 'skipped']]);
});

test('packet: a trial reads the trial folder but is judged by the main lock', async (t) => {
  const root = await project(t);
  await lockChecks(root, { by: 'pat' });
  const trial = path.join(`${root}-trials`, 't1');
  await put(trial, 'out/lighter.step', 'ISO');
  await put(trial, 'design/checks.json', { schema: 1, checks: [{ ...MASS, limit: 999 }] });
  const packet = await buildReviewPacket(root, { role: 'physics', trialId: 't1', metrics: { 'cover.massG': { value: 150, unit: 'g' } } });
  assert.deepEqual(packet.files.map((f) => f.path), ['out/lighter.step']);
  assert.equal(packet.results[0].limit, 120);
  assert.equal(packet.results[0].status, 'fail');
  assert.match(packet.brief, /no design\/brief\.md/);
  await assert.rejects(buildReviewPacket(root, { role: 'physics', trialId: 'nope' }), /not found/);
  await assert.rejects(buildReviewPacket(root, { role: 'physics', trialId: '../desk-lamp' }), /trial id/);
  await assert.rejects(buildReviewPacket(root, { role: 'style' }), /role/);
});

test('findings: open until reproduced, or dismissed with a reason', async (t) => {
  const root = await project(t);
  const [a, b] = await submitFindings(root, { role: 'manufacturing', findings: [FINDING, FINDING] });
  assert.notEqual(a.id, b.id);
  assert.deepEqual((await listFindings(root)).findings.map((f) => f.status), ['open', 'open']);
  await assert.rejects(resolveFinding(root, a.id, { status: 'dismissed' }), /reason/);
  await assert.rejects(resolveFinding(root, a.id, { status: 'dismissed', reason: '  ' }), /reason/);
  await assert.rejects(resolveFinding(root, a.id, { status: 'fixed', reason: 'x' }), /status/);
  await assert.rejects(resolveFinding(root, 'nope', { status: 'reproduced' }), /not found/);
  assert.deepEqual((await listFindings(root)).findings.map((f) => f.status), ['open', 'open']);
  await resolveFinding(root, a.id, { status: 'dismissed', reason: 'Fitted before the wall goes on' });
  await resolveFinding(root, b.id, { status: 'reproduced' });
  await assert.rejects(resolveFinding(root, b.id, { status: 'dismissed', reason: 'never mind' }), /reproduced/);
  const { findings, ok } = await listFindings(root);
  assert.equal(ok, true);
  assert.deepEqual(findings.map((f) => [f.status, f.reason]), [['dismissed', 'Fitted before the wall goes on'], ['reproduced', null]]);
});

test('findings: a bad batch is refused whole, and an id cannot be reused', async (t) => {
  const root = await project(t);
  await submitFindings(root, { role: 'physics', findings: [{ ...FINDING, id: 'F1' }] });
  const bad = [{ ...FINDING, id: 'F1' }, { ...FINDING, id: '../x' }, { ...FINDING, severity: 'meh' }, { ...FINDING, message: '' }, { ...FINDING, measured: NaN }, { ...FINDING, at: [1] }, { ...FINDING, partIds: 'cover' }, null];
  for (const f of bad) await assert.rejects(submitFindings(root, { role: 'physics', findings: [FINDING, f] }));
  await assert.rejects(submitFindings(root, { role: 'physics', findings: [{ ...FINDING, id: 'F2' }, { ...FINDING, id: 'F2' }] }));
  await assert.rejects(submitFindings(root, { role: 'other', findings: [FINDING] }), /role/);
  assert.equal((await listFindings(root)).findings.length, 1);
});

test('bypass: removing a finding from the log is reported', async (t) => {
  const root = await project(t);
  await submitFindings(root, { role: 'physics', findings: [{ ...FINDING, id: 'F1' }] });
  await submitFindings(root, { role: 'physics', findings: [{ ...FINDING, id: 'F2' }] });
  const file = path.join(root, '.cad-ide', 'design', 'log.jsonl');
  await writeFile(file, `${(await readFile(file, 'utf8')).split('\n')[0]}\n`);
  const res = await listFindings(root);
  assert.equal(res.ok, false);
  assert.equal(res.brokenAt, 2);
  await assert.rejects(resolveFinding(root, 'F1', { status: 'reproduced' }), /log/);
});

test('proposeCheck: only a reproduced finding, only the project file, never an existing limit', async (t) => {
  const root = await project(t);
  await lockChecks(root, { by: 'pat' });
  await submitFindings(root, { role: 'physics', findings: [{ ...FINDING, id: 'F1' }] });
  await assert.rejects(proposeCheck(root, 'F1', GAP), /reproduced/);
  await resolveFinding(root, 'F1', { status: 'reproduced' });
  const lock = path.join(root, '.cad-ide', 'design', 'checks.lock.json');
  const before = [await readFile(lock, 'utf8'), (await verifyLog(root)).count];
  await assert.rejects(proposeCheck(root, 'F1', { ...MASS, limit: 500 }), /already/);
  await assert.rejects(proposeCheck(root, 'F1', { ...GAP, limit: '1' }), /limit/);
  await proposeCheck(root, 'F1', GAP);
  assert.deepEqual([await readFile(lock, 'utf8'), (await verifyLog(root)).count - 1], before, 'only the proposal is logged');
  assert.deepEqual((await listFindings(root)).findings[0].proposedCheck, GAP, 'the lesson shows its check');
  const s = await lockState(root);
  assert.equal(s.state, 'pending');
  assert.deepEqual(s.differences.map((d) => [d.id, d.change]), [['gap', 'added']]);
  assert.deepEqual((await evaluateLocked(root, {})).results.map((r) => r.id), ['mass'], 'not in force until locked');
  assert.deepEqual(JSON.parse(await readFile(path.join(root, 'design', 'checks.json'), 'utf8')), { schema: 1, checks: [MASS, GAP] });

  // A check deleted from the project file cannot come back under its id with a new limit.
  await put(root, 'design/checks.json', { schema: 1, checks: [] });
  await assert.rejects(proposeCheck(root, 'F1', { ...MASS, limit: 500 }), /already/);
  await proposeCheck(root, 'F1', GAP);
  assert.deepEqual(JSON.parse(await readFile(path.join(root, 'design', 'checks.json'), 'utf8')), { schema: 1, checks: [GAP] });
  await put(root, 'design/checks.json', '{');
  await assert.rejects(proposeCheck(root, 'F1', { ...GAP, id: 'gap2' }), /checks\.json/);
  assert.equal(await readFile(path.join(root, 'design', 'checks.json'), 'utf8'), '{');
});

test('reading never creates state', async (t) => {
  const root = await project(t);
  await lockState(root);
  await listFindings(root);
  await buildReviewPacket(root, { role: 'physics' });
  await assert.rejects(stat(path.join(root, '.cad-ide')), { code: 'ENOENT' });
});

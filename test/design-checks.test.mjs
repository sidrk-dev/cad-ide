import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { boardMetrics } from '../lib/design/board-metrics.mjs';
import {
  evaluateChecks,
  evaluateLocked,
  lockChecks,
  lockState,
  readLock,
  validateCheck,
} from '../lib/design/checks.mjs';
import { appendLog, canonicalJson, readLog, verifyLog } from '../lib/design/log.mjs';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'design');

const MASS = { id: 'mass', metric: 'cover.massG', op: '<=', limit: 120, unit: 'g', why: 'Hand-held limit' };
const GAP = { id: 'gap', metric: 'cover.gapMm', op: '>=', limit: 0.5, unit: 'mm', why: 'Clears the wall' };
const METRICS = {
  'cover.massG': { value: 100, unit: 'g', source: 'mesh' },
  'cover.gapMm': { value: 0.8, unit: 'mm', source: 'mesh' },
};

async function project(t, checks = [MASS, GAP]) {
  const root = await mkdtemp(path.join(tmpdir(), 'cad-ide-design-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  if (checks) await writeChecks(root, checks);
  return root;
}

async function writeChecks(root, checks) {
  await mkdir(path.join(root, 'design'), { recursive: true });
  await writeFile(path.join(root, 'design', 'checks.json'), JSON.stringify({ schema: 1, checks }, null, 2));
}

const state = (root, name) => path.join(root, '.cad-ide', 'design', name);
const byId = (results, id) => results.find((r) => r.id === id);

async function editJson(file, edit) {
  const data = JSON.parse(await readFile(file, 'utf8'));
  edit(data);
  await writeFile(file, JSON.stringify(data, null, 2));
}

async function editLines(file, edit) {
  const lines = (await readFile(file, 'utf8')).split('\n').filter(Boolean);
  await writeFile(file, edit(lines).map((l) => `${l}\n`).join(''));
}

// ---------- log ----------

test('log: an untouched log verifies and an absent one is empty', async (t) => {
  const root = await project(t, null);
  assert.deepEqual((({ ok, brokenAt, count }) => ({ ok, brokenAt, count }))(await verifyLog(root)), { ok: true, brokenAt: null, count: 0 });
  await Promise.all([1, 2, 3, 4].map((n) => appendLog(root, { type: 'note', n })));
  const log = await readLog(root);
  assert.equal(log.ok, true);
  assert.equal(log.count, 4);
  assert.deepEqual(log.events.map((e) => e.seq), [1, 2, 3, 4]);
});

test('log: deleting, editing, reordering, truncating or adding a line is detected', async (t) => {
  const cases = {
    'delete middle': [(l) => [l[0], l[2], l[3]], 2],
    'delete first': [(l) => l.slice(1), 1],
    'truncate tail': [(l) => l.slice(0, 3), 4],
    'edit middle': [(l) => [l[0], l[1].replace('"n":2', '"n":9'), l[2], l[3]], 3],
    'edit last': [(l) => [...l.slice(0, 3), l[3].replace('"n":4', '"n":9')], 4],
    reorder: [(l) => [l[0], l[2], l[1], l[3]], 2],
    'not json': [(l) => [l[0], 'oops', l[2], l[3]], 2],
    'append copy': [(l) => [...l, l[3]], 5],
    empty: [() => [], 1],
  };
  for (const [name, [edit, brokenAt]] of Object.entries(cases)) {
    const root = await project(t, null);
    for (let n = 1; n <= 4; n++) await appendLog(root, { type: 'note', n });
    await editLines(state(root, 'log.jsonl'), edit);
    const res = await verifyLog(root);
    assert.equal(res.ok, false, name);
    assert.equal(res.brokenAt, brokenAt, name);
    assert.ok(res.reason, name);
    await assert.rejects(appendLog(root, { type: 'note' }), /log/i, `${name}: append must not paper over the break`);
  }
});

test('log: deleting the log or its head record is detected', async (t) => {
  for (const name of ['log.jsonl', 'log.head.json']) {
    const root = await project(t, null);
    await appendLog(root, { type: 'note' });
    await rm(state(root, name));
    assert.equal((await verifyLog(root)).ok, false, name);
  }
});

test('log: an event cannot set the chain fields', async (t) => {
  const root = await project(t, null);
  await assert.rejects(appendLog(root, { type: 'note', prev: 'x' }), /prev/);
  await assert.rejects(appendLog(root, { n: 1 }), /type/);
  assert.equal((await verifyLog(root)).count, 0);
});

test('state folder that links outside the project is refused', async (t) => {
  const root = await project(t);
  const outside = await project(t, null);
  await symlink(outside, path.join(root, '.cad-ide'), 'junction');
  await assert.rejects(lockChecks(root, { by: 'pat' }), /outside|escapes/i);
  assert.deepEqual(await readdir(outside), []);
});

test('canonicalJson ignores key order and keeps every own key', () => {
  assert.equal(canonicalJson({ b: 1, a: [{ d: 1, c: 2 }] }), canonicalJson({ a: [{ c: 2, d: 1 }], b: 1 }));
  assert.notEqual(canonicalJson(JSON.parse('{"a":1,"__proto__":{"limit":9}}')), canonicalJson({ a: 1 }));
});

// ---------- lock ----------

test('lock: none, then locked, and formatting or order alone is not a change', async (t) => {
  const root = await project(t);
  assert.equal((await lockState(root)).state, 'none');
  assert.equal(await readLock(root), null);
  await lockChecks(root, { by: 'pat' });
  const s = await lockState(root);
  assert.equal(s.state, 'locked');
  assert.deepEqual(s.differences, []);
  assert.equal(s.lockedBy, 'pat');
  await writeFile(path.join(root, 'design', 'checks.json'), JSON.stringify({ checks: [GAP, Object.fromEntries(Object.entries(MASS).reverse())], schema: 1 }));
  assert.equal((await lockState(root)).state, 'locked');
});

test('bypass: a loosened project limit is evaluated at the locked limit and reported', async (t) => {
  const root = await project(t);
  await lockChecks(root, { by: 'pat' });
  await writeChecks(root, [{ ...MASS, limit: 500 }, GAP]);
  const metrics = { ...METRICS, 'cover.massG': { value: 300, unit: 'g', source: 'mesh' } };
  const { state: st, results } = await evaluateLocked(root, metrics);
  assert.equal(st, 'pending');
  assert.equal(byId(results, 'mass').status, 'fail');
  assert.equal(byId(results, 'mass').limit, 120);
  const { differences } = await lockState(root);
  assert.deepEqual(differences, [{ id: 'mass', change: 'changed', fields: { limit: { locked: 120, project: 500 } } }]);
});

test('bypass: deleting a check, the project file, or breaking its JSON stays visible and still evaluated', async (t) => {
  const root = await project(t);
  await lockChecks(root, { by: 'pat' });
  const bad = { ...METRICS, 'cover.gapMm': { value: 0.1, unit: 'mm', source: 'mesh' } };
  const file = path.join(root, 'design', 'checks.json');

  await writeChecks(root, [MASS]);
  assert.deepEqual((await lockState(root)).differences.map((d) => [d.id, d.change]), [['gap', 'removed']]);
  assert.equal(byId((await evaluateLocked(root, bad)).results, 'gap').status, 'fail');

  await rm(file);
  const gone = await lockState(root);
  assert.equal(gone.state, 'pending');
  assert.deepEqual(gone.differences.map((d) => d.change), ['removed', 'removed']);

  await writeFile(file, '{"checks": [');
  const broken = await lockState(root);
  assert.equal(broken.state, 'pending');
  assert.equal(broken.differences[0].change, 'unreadable');
  assert.ok(broken.projectError);
  assert.equal(byId((await evaluateLocked(root, bad)).results, 'gap').status, 'fail');
  await assert.rejects(lockChecks(root, { by: 'pat' }), /checks\.json/);
});

test('project file: absent proposes nothing; a wrong shape is an error that blocks', async (t) => {
  const root = await project(t, null);
  assert.equal((await lockState(root)).projectError, null);
  await writeChecks(root, [MASS]);
  await lockChecks(root, { by: 'pat' });
  for (const data of [[MASS], { checks: [MASS] }, { schema: 2, checks: [MASS] }, { schema: 1 }, null, { schema: 1, checks: [MASS, MASS] }]) {
    await writeFile(path.join(root, 'design', 'checks.json'), JSON.stringify(data));
    const s = await lockState(root);
    assert.equal(s.state, 'pending', JSON.stringify(data));
    assert.ok(s.projectError, JSON.stringify(data));
    await assert.rejects(lockChecks(root, { by: 'pat' }), /checks\.json/);
  }
});

test('broken project file with no lock is an error, not "no checks"', async (t) => {
  const root = await project(t, null);
  await mkdir(path.join(root, 'design'));
  await writeFile(path.join(root, 'design', 'checks.json'), 'nope');
  const s = await lockState(root);
  assert.equal(s.state, 'none');
  assert.ok(s.projectError);
});

test('bypass: editing the lock file by hand gives tampered and nothing passes', async (t) => {
  const edits = {
    limit: (l) => { l.checks[0].limit = 500; },
    'drop check': (l) => { l.checks.pop(); },
    unit: (l) => { l.checks[0].unit = 'kg'; },
    who: (l) => { l.by = 'sam'; },
    'extra key': (l) => { l.note = 'ok'; },
  };
  for (const [name, edit] of Object.entries(edits)) {
    const root = await project(t);
    await lockChecks(root, { by: 'pat' });
    await editJson(state(root, 'checks.lock.json'), edit);
    assert.equal((await lockState(root)).state, 'tampered', name);
    await assert.rejects(readLock(root), /changed outside/i, name);
    const { results } = await evaluateLocked(root, METRICS);
    assert.ok(results.length > 0 && results.every((r) => r.status === 'skipped' && r.reason), name);
  }
});

test('bypass: deleting or replaying the lock, or breaking the log, gives tampered', async (t) => {
  const file = (root) => state(root, 'checks.lock.json');
  const attacks = {
    'delete lock': (root) => rm(file(root)),
    'unreadable lock': (root) => writeFile(file(root), '{'),
    'delete log and head': async (root) => { await rm(state(root, 'log.jsonl')); await rm(state(root, 'log.head.json')); },
    'edit log': (root) => editLines(state(root, 'log.jsonl'), (l) => l.map((x) => x.replace('"limit":120', '"limit":500'))),
    'truncate log': (root) => editLines(state(root, 'log.jsonl'), (l) => l.slice(0, -1)),
  };
  for (const [name, attack] of Object.entries(attacks)) {
    const root = await project(t);
    await lockChecks(root, { by: 'pat' });
    await appendLog(root, { type: 'note' });
    await attack(root);
    assert.equal((await lockState(root)).state, 'tampered', name);
  }

  const root = await project(t, [{ ...MASS, limit: 500 }]);
  await lockChecks(root, { by: 'pat' });
  const loose = await readFile(file(root), 'utf8');
  await writeChecks(root, [MASS]);
  await lockChecks(root, { by: 'pat' });
  assert.equal((await lockState(root)).state, 'locked');
  await writeFile(file(root), loose);
  assert.equal((await lockState(root)).state, 'tampered', 'an older, looser lock');
});

test('known limit: replacing the lock and the log together only shows in who, when and hash', async (t) => {
  const root = await project(t);
  await lockChecks(root, { by: 'pat' });
  const before = await lockState(root);
  await rm(path.join(root, '.cad-ide', 'design'), { recursive: true });
  assert.equal((await lockState(root)).state, 'none', 'deleting both is not "locked"');
  await writeChecks(root, [{ ...MASS, limit: 500 }, GAP]);
  await lockChecks(root, { by: 'pat' });
  const after = await lockState(root);
  assert.equal(after.state, 'locked');
  assert.notEqual(after.sha256, before.sha256);
});

test('lock: needs a person, at least one check, valid checks, and the file they were shown', async (t) => {
  const root = await project(t);
  await assert.rejects(lockChecks(root, {}), /by/);
  await assert.rejects(lockChecks(root), /by/);
  const { projectSha256 } = await lockState(root);
  await writeChecks(root, [{ ...MASS, limit: 500 }, GAP]);
  await assert.rejects(lockChecks(root, { by: 'pat', expectSha256: projectSha256 }), /changed since/);
  assert.equal((await lockState(root)).state, 'none');
  for (const checks of [[], [MASS, MASS], [{ ...MASS, limit: '120' }]]) {
    await writeChecks(root, checks);
    await assert.rejects(lockChecks(root, { by: 'pat' }));
  }
  await writeFile(path.join(root, 'design', 'checks.json'), JSON.stringify({ schema: 1, checks: [MASS] }).replace('120', '1e999'));
  await assert.rejects(lockChecks(root, { by: 'pat' }), /limit/);
});

// ---------- evaluation ----------

test('evaluate: every comparison', () => {
  const run = (op, limit, value) => evaluateChecks([{ ...MASS, op, limit }], { 'cover.massG': { value, unit: 'g' } })[0].status;
  const table = [['<=', 5, 5, 'pass'], ['<=', 5, 5.1, 'fail'], ['>=', 5, 5, 'pass'], ['>=', 5, 4, 'fail'],
    ['==', 5, 5, 'pass'], ['==', 5, 6, 'fail'], ['<', 5, 5, 'fail'], ['<', 5, 4, 'pass'], ['>', 5, 5, 'fail'], ['>', 5, 6, 'pass']];
  for (const [op, limit, value, want] of table) assert.equal(run(op, limit, value), want, `${value} ${op} ${limit}`);
});

test('bypass: missing, renamed, non-finite, text or re-united values are skipped with a reason', () => {
  const cases = {
    missing: {},
    renamed: { 'cover.massGrams': { value: 1, unit: 'g' } },
    null: { 'cover.massG': { value: null, unit: 'g', reason: 'mesh is open' } },
    NaN: { 'cover.massG': { value: NaN, unit: 'g' } },
    Infinity: { 'cover.massG': { value: -Infinity, unit: 'g' } },
    text: { 'cover.massG': { value: '1', unit: 'g' } },
    empty: { 'cover.massG': { value: '', unit: 'g' } },
    boolean: { 'cover.massG': { value: true, unit: 'g' } },
    array: { 'cover.massG': { value: [1], unit: 'g' } },
    'bare number': { 'cover.massG': 1 },
    'other unit': { 'cover.massG': { value: 0.1, unit: 'kg' } },
    'no unit': { 'cover.massG': { value: 1 } },
  };
  for (const [name, metrics] of Object.entries(cases)) {
    const [r] = evaluateChecks([MASS], metrics);
    assert.equal(r.status, 'skipped', name);
    assert.ok(r.reason, name);
    assert.equal(r.limit, 120, name);
    assert.equal(r.value, null, name);
  }
  assert.match(evaluateChecks([MASS], cases.null)[0].reason, /mesh is open/);
  assert.equal(evaluateChecks([MASS], null)[0].status, 'skipped');
  assert.equal(evaluateChecks([{ ...MASS, metric: 'constructor' }], {})[0].status, 'skipped');
});

test('bypass: a malformed check is skipped, never passed', () => {
  for (const patch of [{ op: '!=' }, { op: undefined }, { limit: NaN }, { limit: null }, { limit: '120' }, { unit: undefined }, { why: '' }, { metric: '' }, { id: '../x' }, { enabled: false }]) {
    assert.equal(validateCheck({ ...MASS, ...patch }).ok, false, JSON.stringify(patch));
    assert.equal(evaluateChecks([{ ...MASS, ...patch }], METRICS)[0].status, 'skipped', JSON.stringify(patch));
  }
  assert.equal(evaluateChecks([null], METRICS)[0].status, 'skipped');
});

test('evaluate: a file hash can only be compared for equality with a full hash', () => {
  const hash = 'a'.repeat(64);
  const check = { id: 'frozen', metric: 'board.tiny.sha256', op: '==', limit: hash, unit: 'sha256', why: 'Released board' };
  const run = (c, value) => evaluateChecks([c], { 'board.tiny.sha256': { value, unit: 'sha256' } })[0].status;
  assert.equal(run(check, hash), 'pass');
  assert.equal(run(check, 'b'.repeat(64)), 'fail');
  assert.equal(run(check, 'zzz'), 'skipped');
  assert.equal(run(check, 5), 'skipped');
  assert.equal(run({ ...check, op: '>=' }, hash), 'skipped');
  assert.equal(run({ ...check, limit: 'abc' }, hash), 'skipped');
});

test('a board check with nothing guarding the rule settings says so', async (t) => {
  const drc = { id: 'drc', metric: 'board.tiny.drcErrors', op: '<=', limit: 0, unit: 'count', why: 'Fab rules' };
  const guard = { id: 'rules', metric: 'board.tiny.rulesSha256', op: '==', limit: 'a'.repeat(64), unit: 'sha256', why: 'Agreed rules' };
  const metrics = { 'board.tiny.drcErrors': { value: 0, unit: 'count' }, 'board.tiny.rulesSha256': { value: 'a'.repeat(64), unit: 'sha256' } };
  const [open] = evaluateChecks([drc], metrics);
  assert.equal(open.status, 'pass');
  assert.match(open.reason, /rulesSha256/);
  assert.equal(byId(evaluateChecks([drc, guard], metrics), 'drc').reason, null);
  const root = await project(t, [drc]);
  await lockChecks(root, { by: 'pat' });
  assert.equal((await lockState(root)).warnings.length, 1);
});

// ---------- board metrics, with trimmed kicad-cli 10 reports ----------

const item = (type, severity = 'error', extra = {}) => ({ description: type, items: [], severity, type, ...extra });
const SEVERITIES = ['error', 'warning', 'exclusion'];
const drcReport = (over = {}) => ({
  $schema: 'https://schemas.kicad.org/drc.v1.json', coordinate_units: 'mm', kicad_version: '10.0.8', source: 'tiny.kicad_pcb',
  ignored_checks: [{ description: 'Footprint has no courtyard defined', key: 'missing_courtyard' }], included_severities: SEVERITIES,
  violations: [item('clearance')], unconnected_items: [item('unconnected_items')], schematic_parity: [item('net_conflict', 'warning')], ...over,
});
const ercReport = (over = {}) => ({
  $schema: 'https://schemas.kicad.org/erc.v1.json', coordinate_units: 'mm', kicad_version: '10.0.8', source: 'tiny.kicad_sch',
  ignored_checks: [{ description: 'Four way', key: 'four_way_junction' }], included_severities: SEVERITIES,
  sheets: [{ path: '/', violations: [item('pin_not_driven')] }, { path: '/sub/', violations: [item('pin_not_connected')] }], ...over,
});

async function boardDir(t, { pro, dru, files = {} } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cad-ide-board-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURES, dir, { recursive: true });
  if (pro) await writeFile(path.join(dir, 'tiny.kicad_pro'), typeof pro === 'string' ? pro : JSON.stringify(pro));
  if (dru) await writeFile(path.join(dir, 'tiny.kicad_dru'), dru);
  for (const [name, text] of Object.entries(files)) await writeFile(path.join(dir, name), text);
  return { dir, boardPath: path.join(dir, 'tiny.kicad_pcb'), schematicPath: path.join(dir, 'tiny.kicad_sch') };
}

function fakeCli({ drc = drcReport(), erc = ercReport(), stdout, code = 0, during } = {}) {
  return async (_cli, args) => {
    const report = args[0] === 'pcb' ? drc : erc;
    if (during) await during(args);
    if (report !== undefined && report !== null) {
      await writeFile(args[args.indexOf('--output') + 1], typeof report === 'string' ? report : JSON.stringify(report));
    }
    const n = report?.schematic_parity?.length ?? 0;
    return { code, output: stdout ?? `Found 1 violations\nFound ${n} schematic parity issues\n` };
  };
}

const measure = async (b, cli = {}, over = {}) => boardMetrics({ ...b, kicadCli: 'kicad-cli', run: fakeCli(cli), ...over });
const value = (m, key) => m[`board.tiny.${key}`].value;

test('board metrics: counts, across all sheets', async (t) => {
  const m = await measure(await boardDir(t));
  const got = Object.fromEntries(['drcErrors', 'unconnected', 'parity', 'ercErrors', 'warnings', 'exclusions', 'ignoredRules'].map((k) => [k, value(m, k)]));
  assert.deepEqual(got, { drcErrors: 1, unconnected: 1, parity: 1, ercErrors: 2, warnings: 0, exclusions: 0, ignoredRules: 2 });
  assert.match(value(m, 'sha256'), /^[0-9a-f]{64}$/);
  assert.match(value(m, 'rulesSha256'), /^[0-9a-f]{64}$/);
  for (const metric of Object.values(m)) assert.ok(metric.unit && metric.source);
});

test('bypass: excluding an item does not lower its count, and shows in exclusions', async (t) => {
  const gone = { excluded: true };
  const m = await measure(await boardDir(t), {
    drc: drcReport({ violations: [item('clearance', 'error', gone)], unconnected_items: [item('unconnected_items', 'error', gone)], schematic_parity: [item('net_conflict', 'warning', gone)] }),
    erc: ercReport({ sheets: [{ path: '/', violations: [item('pin_not_driven', 'error', gone)] }] }),
  });
  assert.equal(value(m, 'exclusions'), 4);
  assert.deepEqual(['drcErrors', 'unconnected', 'parity', 'ercErrors'].map((k) => value(m, k)), [1, 1, 1, 1]);
});

test('bypass: turning a rule to ignore, or down to a warning, is visible', async (t) => {
  const base = await measure(await boardDir(t));
  const sev = (clearance) => ({ board: { design_settings: { rule_severities: { clearance } } } });
  const ignored = await measure(await boardDir(t, { pro: sev('ignore') }), {
    drc: drcReport({ violations: [], ignored_checks: [{ key: 'missing_courtyard' }, { key: 'clearance' }] }),
  });
  assert.equal(value(ignored, 'ignoredRules'), value(base, 'ignoredRules') + 1);
  assert.notEqual(value(ignored, 'rulesSha256'), value(base, 'rulesSha256'));
  const lowered = await measure(await boardDir(t, { pro: sev('warning') }), { drc: drcReport({ violations: [item('clearance', 'warning')] }) });
  assert.equal(value(lowered, 'warnings'), value(base, 'warnings') + 1);
  assert.notEqual(value(lowered, 'rulesSha256'), value(base, 'rulesSha256'));
});

test('bypass: a custom rule that ignores, which kicad-cli does not list, is counted; a comment is not', async (t) => {
  const base = await measure(await boardDir(t));
  const dru = '(version 1)\n# (severity ignore)\n(rule "a (b)" (constraint clearance (min 0.2mm)) (severity ignore))\n';
  const m = await measure(await boardDir(t, { dru }));
  assert.equal(value(m, 'ignoredRules'), value(base, 'ignoredRules') + 1);
  assert.notEqual(value(m, 'rulesSha256'), value(base, 'rulesSha256'));
});

test('bypass: a custom rule file or project file that KiCad would silently drop gives null', async (t) => {
  for (const over of [{ dru: '(version 1)\n(rule hide (constraint clearance (min 9mm))\n' }, { pro: '{"board": {' }]) {
    const m = await measure(await boardDir(t, over));
    for (const key of ['drcErrors', 'unconnected', 'parity', 'ignoredRules', 'rulesSha256']) {
      assert.equal(value(m, key), null, key);
      assert.ok(m[`board.tiny.${key}`].reason, key);
    }
  }
});

test('rulesSha256 covers net classes and ERC settings, not key order or line endings', async (t) => {
  const hash = async (o) => value(await measure(await boardDir(t, o)), 'rulesSha256');
  const pro = { net_settings: { classes: [{ name: 'Default', clearance: 0.2 }] }, erc: { pin_map: [[0, 1]] }, meta: { version: 3 } };
  const base = await hash({ pro, dru: '(version 1)\n' });
  assert.equal(await hash({ pro: { meta: { version: 4 }, erc: pro.erc, net_settings: pro.net_settings }, dru: '(version 1)\r\n' }), base);
  assert.notEqual(await hash({ pro: { ...pro, net_settings: { classes: [{ name: 'Default', clearance: 0 }] } }, dru: '(version 1)\n' }), base);
  assert.notEqual(await hash({ pro: { ...pro, erc: { pin_map: [[0, 0]] } }, dru: '(version 1)\n' }), base);
});

test('board file hash is the same with either line ending', async (t) => {
  const b = await boardDir(t);
  const text = (await readFile(b.boardPath, 'utf8')).replace(/\r\n/g, '\n');
  await writeFile(b.boardPath, text);
  const lf = value(await measure(b), 'sha256');
  await writeFile(b.boardPath, text.replace(/\n/g, '\r\n'));
  assert.equal(value(await measure(b), 'sha256'), lf);
  await writeFile(b.boardPath, `${text} `);
  assert.notEqual(value(await measure(b), 'sha256'), lf);
});

test('no parity result unless kicad-cli confirms the test ran', async (t) => {
  const b = await boardDir(t);
  const quiet = await measure(b, { drc: drcReport({ schematic_parity: [] }), stdout: 'Failed to fetch schematic netlist for parity tests.\nFound 1 violations\n' });
  assert.equal(value(quiet, 'parity'), null);
  assert.equal(value(quiet, 'drcErrors'), 1);
  const other = path.join(b.dir, 'other.kicad_sch');
  await cp(b.schematicPath, other);
  assert.equal(value(await measure({ ...b, schematicPath: other }), 'parity'), null);
  const none = await measure({ boardPath: b.boardPath });
  assert.equal(value(none, 'parity'), null);
  assert.equal(value(none, 'ercErrors'), null);
  assert.equal(value(none, 'drcErrors'), 1);
});

test('bypass: a missing sub-sheet, which ERC passes over in silence, gives null', async (t) => {
  const sheet = '(kicad_sch (sheet (property "Sheetname" "sub") (property "Sheetfile" "gone.kicad_sch")))';
  const b = await boardDir(t, { files: { 'tiny.kicad_sch': sheet } });
  const m = await measure(b);
  assert.equal(value(m, 'ercErrors'), null);
  assert.equal(value(m, 'parity'), null);
  assert.match(m['board.tiny.ercErrors'].reason, /gone\.kicad_sch/);
  await writeFile(path.join(b.dir, 'gone.kicad_sch'), '(kicad_sch)');
  assert.equal(value(await measure(b), 'ercErrors'), 2);
});

test('missing or unreadable tool output gives null values with a reason, never zero', async (t) => {
  const b = await boardDir(t);
  const keys = ['drcErrors', 'unconnected', 'parity', 'ercErrors', 'warnings', 'exclusions', 'ignoredRules'];
  const nulls = (m, name) => { for (const k of keys) { assert.equal(value(m, k), null, `${name} ${k}`); assert.ok(m[`board.tiny.${k}`].reason, `${name} ${k}`); } };
  nulls(await boardMetrics({ ...b, kicadCli: path.join(b.dir, 'no-such-kicad-cli') }), 'absent tool');
  nulls(await boardMetrics({ ...b }), 'no tool given');
  nulls(await measure(b, { code: 3 }), 'exit code');
  nulls(await measure(b, { drc: null, erc: null }), 'no report');
  nulls(await measure(b, { drc: '', erc: '{' }), 'bad json');
  nulls(await measure(b, { drc: {}, erc: {} }), 'empty object');
  nulls(await measure(b, { drc: drcReport({ included_severities: ['warning'] }), erc: ercReport({ included_severities: ['warning'] }) }), 'filtered');
  nulls(await measure(b, { drc: drcReport({ source: 'other.kicad_pcb' }), erc: ercReport({ source: 'other.kicad_sch' }) }), 'another board');
  assert.match(value(await boardMetrics({ ...b }), 'sha256'), /^[0-9a-f]{64}$/);
  const gone = await measure({ ...b, boardPath: path.join(b.dir, 'gone', 'tiny.kicad_pcb') });
  assert.equal(value(gone, 'drcErrors'), null);
  assert.equal(value(gone, 'sha256'), null);
});

test('a board edited while it is being checked gives null', async (t) => {
  const b = await boardDir(t);
  const m = await measure(b, { during: async (args) => { if (args[0] === 'pcb') await writeFile(b.boardPath, '(kicad_pcb)'); } });
  assert.equal(value(m, 'drcErrors'), null);
  assert.match(m['board.tiny.drcErrors'].reason, /changed while/);
});

test('bypass: rules swapped while the board is being checked give null', async (t) => {
  const b = await boardDir(t);
  const m = await measure(b, { during: () => writeFile(path.join(b.dir, 'tiny.kicad_dru'), '(version 1)\n') });
  for (const key of ['drcErrors', 'ercErrors', 'ignoredRules']) assert.equal(value(m, key), null, key);
  assert.match(m['board.tiny.drcErrors'].reason, /changed while/);
});

test('the .kicad_prl file that kicad-cli rewrites is put back', async (t) => {
  const b = await boardDir(t);
  const prl = path.join(b.dir, 'tiny.kicad_prl');
  const during = () => writeFile(prl, 'rewritten');
  await measure(b, { during });
  assert.ok(!(await readdir(b.dir)).includes('tiny.kicad_prl'));
  await writeFile(prl, 'mine');
  await measure(b, { during });
  assert.equal(await readFile(prl, 'utf8'), 'mine');
});

// Slow (ten kicad-cli runs), so only with CAD_IDE_KICAD_CLI set to its path.
test('real kicad-cli on the invented board', async (t) => {
  const kicadCli = process.env.CAD_IDE_KICAD_CLI;
  if (!kicadCli) {
    t.skip('set CAD_IDE_KICAD_CLI to run');
    return;
  }
  const real = (b) => boardMetrics({ ...b, kicadCli });
  const plain = await boardDir(t);
  const before = (await readdir(plain.dir)).sort();
  const base = await real(plain);
  assert.deepEqual((await readdir(plain.dir)).sort(), before);
  assert.deepEqual(['drcErrors', 'unconnected', 'parity', 'ercErrors', 'exclusions'].map((k) => value(base, k)), [1, 2, 3, 3, 0]);

  const u = (n) => `00000000-0000-4000-8000-0000000000${n}`;
  const settings = (d) => ({ board: { design_settings: { rule_severities: {}, drc_exclusions: [], ...d } }, meta: { version: 3 } });
  const none = '00000000-0000-0000-0000-000000000000';
  const excluded = await real(await boardDir(t, { pro: settings({ drc_exclusions: [`lib_footprint_issues|10000000|10000000|${u('01')}|${none}`] }) }));
  assert.equal(value(excluded, 'exclusions'), 1);

  const ignored = await real(await boardDir(t, { pro: settings({ rule_severities: { clearance: 'ignore' } }) }));
  assert.equal(value(ignored, 'drcErrors'), 0);
  assert.equal(value(ignored, 'ignoredRules'), value(base, 'ignoredRules') + 1);

  const custom = await real(await boardDir(t, { dru: '(version 1)\n(rule hide (constraint clearance (min 0.2mm)) (severity ignore))\n' }));
  assert.equal(value(custom, 'drcErrors'), 0);
  assert.equal(value(custom, 'ignoredRules'), value(base, 'ignoredRules') + 1);

  const alone = await boardDir(t);
  await rm(alone.schematicPath);
  const noSch = await real(alone);
  assert.equal(value(noSch, 'parity'), null);
  assert.equal(value(noSch, 'ercErrors'), null);
  assert.equal(value(noSch, 'drcErrors'), 1);
});

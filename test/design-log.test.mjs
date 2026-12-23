import assert from 'node:assert/strict';
import { mkdir, mkdtemp, open, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { approveCard, blockedParts, cardHash, cardState, listCards, saveCard } from '../lib/design/cards.mjs';
import { lockChecks, lockState } from '../lib/design/checks.mjs';
import { appendLog, readLog, repairLog, sha256, verifyLog } from '../lib/design/log.mjs';

const statePath = (root, name) => path.join(root, '.cad-ide', 'design', name);
const readState = (root, name) => readFile(statePath(root, name), 'utf8');

async function project(t, notes = 2) {
  const root = await mkdtemp(path.join(tmpdir(), 'cad-ide-log-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (let n = 1; n <= notes; n++) await appendLog(root, { type: 'note', n });
  return root;
}

/** Run an append, then put the head record back: what a crash between the two writes leaves. */
async function interrupt(root, append) {
  const head = await readState(root, 'log.head.json');
  await append();
  await writeFile(statePath(root, 'log.head.json'), head);
}

const card = {
  schema: 1, id: 'hub-cover', kind: 'mechanical', title: 'Hub to cover', a: { part: 'hub' }, b: { part: 'cover' },
  section: { origin: [0, 0, 5], normal: [0, 1, 0] },
  locating: [{ feature: 'pilot', constrains: ['x', 'y'] }],
  loads: [{ name: 'radial', value: 200, unit: 'N', path: 'pilot wall' }],
  fits: [{ feature: 'pilot', nominalMm: 10, aTolMm: [-0.01, 0], bTolMm: [0, 0.015] }],
  assembly: ['Press the cover onto the pilot'],
};
const check = { id: 'mass', metric: 'hub.massG', op: '<=', limit: 10, unit: 'g', why: 'Budget' };

test('a first line that was cut short is replaced by the next event', async (t) => {
  const root = await project(t, 0);
  await appendLog(root, { type: 'x' });
  const dir = path.join(root, '.cad-ide', 'design');
  const file = path.join(dir, 'log.jsonl');
  const line = await readFile(file, 'utf8');
  const head = (await readdir(dir)).find((n) => /head/.test(n));
  await writeFile(file, line.slice(0, 30));
  await writeFile(path.join(dir, head), JSON.stringify({ count: 0, hash: '0'.repeat(64), next: sha256(line.trimEnd()) }));
  assert.equal((await readLog(root)).ok, true, 'half a line counts as none');
  await appendLog(root, { type: 'y' });
  const log = await readLog(root);
  assert.deepEqual([log.ok, log.events.map((e) => e.type)], [true, ['y']]);
});

test('one unrecorded line is an interrupted write: blocked, shown, and repaired only on request', async (t) => {
  const root = await project(t);
  await interrupt(root, () => appendLog(root, { type: 'note', text: 'third' }));
  for (let i = 0; i < 2; i++) { // reading does not repair
    const log = await verifyLog(root);
    assert.deepEqual([log.ok, log.brokenAt], [false, 3]);
    assert.match(log.reason, /interrupted/i);
    assert.equal(log.interrupted.seq, 3);
    assert.equal(log.interrupted.event.text, 'third');
    assert.equal(log.interrupted.sha256, sha256((await readState(root, 'log.jsonl')).trimEnd().split('\n')[2]));
  }
  await assert.rejects(appendLog(root, { type: 'note' }), (e) => e.code === 'ELOG_BROKEN' && /repair/i.test(e.message));

  const { interrupted } = await verifyLog(root);
  await assert.rejects(repairLog(root, { expectSha256: interrupted.sha256 }), /who/i);
  await assert.rejects(repairLog(root, { by: 'owner' }), /shown/);
  await assert.rejects(repairLog(root, { by: 'owner', expectSha256: 'f'.repeat(64) }), /shown/);
  assert.equal((await verifyLog(root)).ok, false, 'a refused repair changes nothing');

  await repairLog(root, { by: 'owner', expectSha256: interrupted.sha256 });
  const { ok, events, interrupted: after } = await readLog(root);
  assert.equal(ok, true);
  assert.equal(after, null);
  assert.deepEqual(events.map((e) => e.type), ['note', 'note', 'note', 'log.repaired']);
  assert.deepEqual([events[3].by, events[3].line, events[3].lineSha256], ['owner', 3, interrupted.sha256]);
  await appendLog(root, { type: 'note' });
  assert.equal((await verifyLog(root)).ok, true);
  await assert.rejects(repairLog(root, { by: 'owner', expectSha256: interrupted.sha256 }), /nothing to repair/i);
});

test('a crash during the very first append can be repaired', async (t) => {
  const root = await project(t, 0);
  await appendLog(root, { type: 'note' });
  await writeFile(statePath(root, 'log.head.json'), JSON.stringify({ count: 0, hash: '0'.repeat(64) }));
  const { interrupted } = await verifyLog(root);
  await repairLog(root, { by: 'owner', expectSha256: interrupted.sha256 });
  assert.equal((await verifyLog(root)).count, 2);
});

test('the log can be written while other programs read it, and readers never see half of it', async (t) => {
  const root = await project(t, 1);
  await saveCard(root, card);
  let stop = false;
  // Another program: it opens the files again and again and holds them for a moment.
  const other = (async () => {
    while (!stop) {
      for (const name of ['log.head.json', 'log.jsonl', 'approvals.json']) {
        const handle = await open(statePath(root, name)).catch(() => null);
        if (!handle) continue;
        await new Promise((resolve) => setTimeout(resolve, 3));
        await handle.close();
      }
    }
  })();
  try {
    for (let i = 0; i < 15; i += 1) {
      const [, ...logs] = await Promise.all([appendLog(root, { type: 'note', i }), verifyLog(root), verifyLog(root)]);
      for (const log of logs) assert.deepEqual([log.ok, log.reason], [true, null]);
      await approveCard(root, card.id, { by: 'owner' });
    }
  } finally {
    stop = true;
    await other;
  }
  assert.deepEqual([(await verifyLog(root)).ok, (await verifyLog(root)).count], [true, 31]);
  const { cards, approvals } = await listCards(root);
  assert.equal(cardState(cards[0], approvals), 'approved');
  assert.deepEqual((await readdir(path.dirname(statePath(root, 'x')))).filter((n) => n.endsWith('.tmp')), []);
});

test('a write that stops at any point leaves nothing to repair', async (t) => {
  const root = await project(t);
  const before = await readState(root, 'log.jsonl');
  const head = JSON.parse(await readState(root, 'log.head.json'));
  await appendLog(root, { type: 'note', text: 'third' });
  const after = await readState(root, 'log.jsonl');
  const announced = JSON.stringify({ ...head, next: sha256(after.trimEnd().split('\n')[2]) });
  for (const [text, count] of [[before, 2], [after.slice(0, before.length + 20), 2], [after.slice(0, -1), 2], [after, 3]]) {
    await writeFile(statePath(root, 'log.jsonl'), text);
    await writeFile(statePath(root, 'log.head.json'), announced);
    const log = await verifyLog(root);
    assert.deepEqual([log.ok, log.count, log.interrupted], [true, count, null]);
    await appendLog(root, { type: 'note', text: 'next' });
    assert.deepEqual([(await verifyLog(root)).ok, (await verifyLog(root)).count], [true, count + 1]);
  }
  // Only the announced line passes.
  await writeFile(statePath(root, 'log.jsonl'), after.replace('third', 'other'));
  await writeFile(statePath(root, 'log.head.json'), announced);
  assert.equal((await verifyLog(root)).ok, false);
});

test('every other fault stays tampering and cannot be repaired', async (t) => {
  const append = (root, lines) => writeFile(statePath(root, 'log.jsonl'), lines.map((l) => `${l}\n`).join(''));
  const chained = (prev, seq, extra = {}) => JSON.stringify({ seq, at: new Date().toISOString(), type: 'note', ...extra, prev: sha256(prev) });
  const faults = {
    'two extra lines': (l) => { const a = chained(l[2], 4); return [...l, a, chained(a, 5)]; },
    'shortened log': (l) => l.slice(0, 2),
    'shortened log with one new line': (l) => [...l.slice(0, 2), chained(l[1], 3, { forged: true })],
    'last recorded line edited': (l) => [l[0], l[1], l[2].replace('"n":3', '"n":4')],
    'edited line and one extra': (l) => { const e = l[2].replace('"n":3', '"n":4'); return [l[0], l[1], e, chained(e, 4)]; },
    'extra line not chained': (l) => [...l, chained('x', 4)],
    'extra line with the wrong number': (l) => [...l, chained(l[2], 7)],
    'extra line without a type': (l) => [...l, chained(l[2], 4, { type: undefined })],
    'extra line not JSON': (l) => [...l, 'text'],
  };
  for (const [name, change] of Object.entries(faults)) {
    const root = await project(t, 3);
    const lines = (await readState(root, 'log.jsonl')).trimEnd().split('\n');
    const changed = change(lines);
    await append(root, changed);
    const log = await verifyLog(root);
    assert.equal(log.ok, false, name);
    assert.equal(log.interrupted, null, name);
    await assert.rejects(repairLog(root, { by: 'owner', expectSha256: sha256(changed.at(-1)) }), (e) => e.code === 'ELOG_BROKEN', name);
    assert.equal((await verifyLog(root)).ok, false, name);
  }

  const partial = await project(t, 3);
  const text = await readState(partial, 'log.jsonl');
  await writeFile(statePath(partial, 'log.jsonl'), text + chained(text.trimEnd().split('\n')[2], 4)); // no line end
  assert.equal((await verifyLog(partial)).interrupted, null, 'incomplete line');

  // cutting the log to one line and deleting the head record must not look like a first write
  const cut = await project(t, 3);
  await append(cut, (await readState(cut, 'log.jsonl')).split('\n').slice(0, 1));
  await rm(statePath(cut, 'log.head.json'));
  const log = await verifyLog(cut);
  assert.deepEqual([log.ok, log.interrupted], [false, null], 'head record deleted');
});

test('a crash at any point of the repair can be repaired again and is never silent', async (t) => {
  const root = await project(t);
  await interrupt(root, () => appendLog(root, { type: 'note', text: 'third' }));
  const before = await verifyLog(root);
  await repairLog(root, { by: 'owner', expectSha256: before.interrupted.sha256 });
  const lines = (await readState(root, 'log.jsonl')).trimEnd().split('\n');

  // stopped after the head accepted the line, before the repair was logged
  await writeFile(statePath(root, 'log.jsonl'), lines.slice(0, 3).map((l) => `${l}\n`).join(''));
  await writeFile(statePath(root, 'log.head.json'), JSON.stringify({ count: 3, hash: sha256(lines[2]), repairing: true }));
  let log = await verifyLog(root);
  assert.deepEqual([log.ok, log.interrupted.sha256], [false, before.interrupted.sha256]);

  // stopped after the repair was logged, before the head recorded it
  await writeFile(statePath(root, 'log.jsonl'), lines.map((l) => `${l}\n`).join(''));
  log = await verifyLog(root);
  assert.deepEqual([log.ok, log.interrupted.event.type], [false, 'log.repaired']);
  await repairLog(root, { by: 'owner', expectSha256: log.interrupted.sha256 });
  log = await readLog(root);
  assert.deepEqual([log.ok, log.events.map((e) => e.type)], [true, ['note', 'note', 'note', 'log.repaired', 'log.repaired']]);
});

test('an interrupted approval blocks, and repair alone does not approve the card', async (t) => {
  const root = await project(t, 1);
  await saveCard(root, card);
  await interrupt(root, async () => {
    await appendLog(root, { type: 'card.approved', cardId: card.id, cardHash: cardHash(card), by: 'owner', parts: ['hub', 'cover'] });
  });
  assert.deepEqual((await blockedParts(root, ['hub', 'spacer'])).map((b) => b.part), ['hub', 'spacer']);
  await assert.rejects(approveCard(root, card.id, { by: 'owner' }), (e) => e.code === 'ELOG_BROKEN');
  const { interrupted } = await verifyLog(root);
  assert.deepEqual([interrupted.event.type, interrupted.event.cardId], ['card.approved', card.id], 'the prompt can show what it is');
  await repairLog(root, { by: 'owner', expectSha256: interrupted.sha256 });
  const { cards, approvals } = await listCards(root);
  assert.equal(cardState(cards[0], approvals), 'unverified');
  assert.deepEqual((await blockedParts(root, ['hub', 'spacer'])).map((b) => b.part), ['hub']);
  await approveCard(root, card.id, { by: 'owner' });
  assert.deepEqual(await blockedParts(root, ['hub']), []);
});

test('a self-made approval line with a matching approval file stays blocked until the person accepts that exact line', async (t) => {
  const root = await project(t, 1);
  await saveCard(root, card);
  const lines = (await readState(root, 'log.jsonl')).trimEnd().split('\n');
  const event = { seq: 2, at: new Date().toISOString(), type: 'card.approved', cardId: card.id, cardHash: cardHash(card), by: 'owner', parts: ['hub', 'cover'] };
  await writeFile(statePath(root, 'log.jsonl'), `${lines[0]}\n${JSON.stringify({ ...event, prev: sha256(lines[0]) })}\n`);
  const entry = { hash: event.cardHash, by: event.by, at: event.at, parts: event.parts, seq: event.seq };
  await writeFile(statePath(root, 'approvals.json'), JSON.stringify({ version: 1, approvals: { [card.id]: entry } }));
  assert.equal((await blockedParts(root, ['hub'])).length, 1);
  await assert.rejects(repairLog(root, { by: 'owner' }), /shown/);
  assert.equal((await blockedParts(root, ['hub'])).length, 1);
});

test('an interrupted lock change keeps results blocked, and repair alone does not change the lock', async (t) => {
  const root = await project(t, 0);
  await mkdir(path.join(root, 'design'));
  const propose = (limit) => writeFile(path.join(root, 'design', 'checks.json'), JSON.stringify({ schema: 1, checks: [{ ...check, limit }] }));
  await propose(10);
  await lockChecks(root, { by: 'owner' });
  await propose(99);
  await interrupt(root, () => appendLog(root, { type: 'checks.locked', by: 'owner', lockSha256: 'a'.repeat(64), checks: [{ ...check, limit: 99 }] }));
  assert.equal((await lockState(root)).state, 'tampered');
  const { interrupted } = await verifyLog(root);
  assert.equal(interrupted.event.checks[0].limit, 99, 'the prompt can show the new limit');
  await repairLog(root, { by: 'owner', expectSha256: interrupted.sha256 });
  assert.equal((await lockState(root)).state, 'tampered', 'the locked copy still has the old limit');
  await lockChecks(root, { by: 'owner' });
  assert.equal((await lockState(root)).state, 'locked');
});

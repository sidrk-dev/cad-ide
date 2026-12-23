import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  approveCard, blockedParts, cardHash, cardPairs, cardParts, cardState, fitRange, listCards, missingParts, saveCard, validateCard,
  withdrawApproval,
} from '../lib/design/cards.mjs';
import { evaluateLocked, lockChecks, lockState } from '../lib/design/checks.mjs';
import { appendLog, readLog, verifyLog } from '../lib/design/log.mjs';
import { planeBasis, sectionMesh } from '../lib/design/section.mjs';

// ---------- fixtures ----------

const mechanical = (over = {}) => ({
  schema: 1,
  id: 'hub-cover',
  kind: 'mechanical',
  title: 'Hub to cover',
  a: { part: 'hub' },
  b: { part: 'cover' },
  section: { origin: [0, 0, 5], normal: [0, 1, 0] },
  locating: [{ feature: 'pilot', constrains: ['x', 'y'] }],
  loads: [{ name: 'radial', value: 200, unit: 'N', path: 'pilot wall' }],
  fits: [{ feature: 'pilot', nominalMm: 10, aTolMm: [-0.01, 0], bTolMm: [0, 0.015] }],
  assembly: ['Press the cover onto the pilot'],
  ...over,
});

const electrical = (over = {}) => ({
  schema: 1,
  id: 'main-sensor',
  kind: 'electrical',
  title: 'Main board to sensor board',
  a: { part: 'main-board', ref: 'J1' },
  b: { part: 'sensor-board', ref: 'J3' },
  pins: [
    { aPin: '1', bPin: '1', net: '5V', currentA: 0.4, ratedA: 1 },
    { aPin: '2', bPin: '2', net: 'GND', currentA: 0.4, ratedA: 1 },
  ],
  voltageV: 5,
  orientation: 'Pin 1 faces the board edge on both sides',
  ...over,
});

async function project(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'cad-ide-cards-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function rawCard(root, name, text) {
  const dir = path.join(root, 'design', 'cards');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, name), text);
}

// ---------- validation ----------

test('complete cards of both kinds are valid', () => {
  assert.deepEqual(validateCard(mechanical()), { ok: true, errors: [] });
  assert.deepEqual(validateCard(electrical()), { ok: true, errors: [] });
});

test('a mechanical card must say what locates, carries, fits and assembles', () => {
  for (const key of ['section', 'locating', 'loads', 'fits', 'assembly']) {
    for (const value of key === 'section' ? [undefined] : [undefined, [], 'text']) {
      const result = validateCard(mechanical({ [key]: value }));
      assert.equal(result.ok, false, `${key} = ${JSON.stringify(value)}`);
      assert.ok(result.errors.some((e) => e.includes(key)), result.errors.join('; '));
    }
  }
  const bad = [
    { section: { origin: [0, 0, 0], normal: [0, 0, 0] } },
    { section: { origin: [0, 0, null], normal: [0, 0, 1] } },
    { locating: [{ feature: 'pilot', constrains: [] }] },
    { loads: [{ name: 'radial', value: '200', unit: 'N', path: 'pilot' }] },
    { loads: [{ name: 'radial', value: 200, unit: 'N' }] },
    { fits: [{ feature: 'pilot', nominalMm: 10, aTolMm: [0, -0.01], bTolMm: [0, 0.015] }] },
    { fits: [{ feature: 'pilot', nominalMm: 10, aTolMm: [-0.01, 0], bTolMm: [0, 0.015], hole: 'c' }] },
    { assembly: [''] },
  ];
  for (const over of bad) assert.equal(validateCard(mechanical(over)).ok, false, JSON.stringify(over));
});

test('an electrical card rejects overloaded, reused and incomplete pins', () => {
  const pin = { aPin: '1', bPin: '1', net: '5V', currentA: 0.4, ratedA: 1 };
  const bad = [
    [{ ...pin, currentA: 1.2 }],
    [{ ...pin, currentA: -3 }],
    [{ ...pin, ratedA: undefined }],
    [pin, { ...pin, bPin: '2' }],
    [pin, { ...pin, aPin: '2' }],
    [pin, { ...pin, aPin: 1, bPin: '2' }],
    [{ ...pin, net: '' }],
    [],
  ];
  for (const pins of bad) assert.equal(validateCard(electrical({ pins })).ok, false, JSON.stringify(pins));
  assert.equal(validateCard(electrical({ voltageV: undefined })).ok, false);
  assert.equal(validateCard(electrical({ orientation: '' })).ok, false);
  assert.equal(validateCard(electrical({ b: { part: 'sensor-board' } })).ok, false, 'connector reference is required');
});

test('a shared dimension has exactly one owner', () => {
  const shared = [{ name: 'hole pitch', value: 40, unit: 'mm', owner: 'a' }];
  assert.equal(validateCard(mechanical({ shared })).ok, true);
  assert.equal(validateCard(electrical({ shared })).ok, true);
  for (const bad of [[], [{ ...shared[0], owner: 'both' }], [{ ...shared[0], owner: undefined }], [{ ...shared[0], value: '40' }]]) {
    assert.equal(validateCard(mechanical({ shared: bad })).ok, false, JSON.stringify(bad));
  }
});

test('garbage input gives errors, not exceptions', () => {
  for (const value of [null, undefined, 3, 'x', [], {}, mechanical({ a: null }), mechanical({ locating: [null] }),
    mechanical({ fits: [null] }), electrical({ pins: [null] }), mechanical({ kind: 'other' }), mechanical({ schema: 2 }),
    mechanical({ id: '../up' }), mechanical({ a: { part: 'hub' }, b: { part: 'hub' } })]) {
    const result = validateCard(value);
    assert.equal(result.ok, false, JSON.stringify(value));
    assert.ok(result.errors.length > 0);
  }
});

// ---------- fits ----------

test('fitRange gives the tightest and loosest clearance', () => {
  const fit = { nominalMm: 10, aTolMm: [-0.01, 0], bTolMm: [0, 0.015] };
  assert.deepEqual(fitRange(fit), { minClearanceMm: 0, maxClearanceMm: 0.025 });
  assert.deepEqual(fitRange({ nominalMm: 10, aTolMm: [0, 0.015], bTolMm: [-0.01, 0], hole: 'a' }),
    { minClearanceMm: 0, maxClearanceMm: 0.025 });
  assert.deepEqual(fitRange({ nominalMm: 10, aTolMm: [0.02, 0.03], bTolMm: [0, 0.015] }),
    { minClearanceMm: -0.03, maxClearanceMm: -0.005 }, 'interference is negative clearance');
});

// ---------- approval ----------

test('approval survives key order and is withdrawn by any edit', async (t) => {
  const root = await project(t);
  await saveCard(root, mechanical());
  let list = await listCards(root);
  assert.equal(cardState(list.cards[0], list.approvals), 'draft');

  await approveCard(root, 'hub-cover', { by: 'owner' });
  list = await listCards(root);
  assert.equal(cardState(list.cards[0], list.approvals), 'approved');

  const reordered = Object.fromEntries(Object.entries(mechanical()).reverse());
  reordered.fits = reordered.fits.map((f) => Object.fromEntries(Object.entries(f).reverse()));
  await rawCard(root, 'hub-cover.json', JSON.stringify(reordered));
  list = await listCards(root);
  assert.equal(cardState(list.cards[0], list.approvals), 'approved');

  const edits = [
    { title: 'Hub to cover ' },
    { design: { note: 'added' } },
    { assembly: ['Press the cover onto the pilot', 'Fit screws'] },
    { fits: [{ feature: 'pilot', nominalMm: 10, aTolMm: [-0.01, 0], bTolMm: [0, 0.016] }] },
    { section: { origin: [0, 5, 0], normal: [0, 1, 0] } },
  ];
  for (const edit of edits) {
    await saveCard(root, mechanical(edit));
    list = await listCards(root);
    assert.equal(cardState(list.cards[0], list.approvals), 'changed', JSON.stringify(edit));
    assert.equal((await blockedParts(root, ['hub'])).length, 1);
  }
});

test('approval is stored in IDE state, not in the card', async (t) => {
  const root = await project(t);
  await saveCard(root, mechanical());
  const before = await readFile(path.join(root, 'design', 'cards', 'hub-cover.json'), 'utf8');
  const approval = await approveCard(root, 'hub-cover', { by: 'owner' });
  assert.equal(await readFile(path.join(root, 'design', 'cards', 'hub-cover.json'), 'utf8'), before);
  assert.equal(approval.hash, cardHash(mechanical()));
  assert.deepEqual((await readdir(path.join(root, '.cad-ide', 'design'))).sort(), ['approvals.json', 'log.head.json', 'log.jsonl']);
});

test('approval needs a name, a readable card, and the version that was shown', async (t) => {
  const root = await project(t);
  await saveCard(root, mechanical());
  await assert.rejects(approveCard(root, 'hub-cover', {}), /who/i);
  await assert.rejects(approveCard(root, 'missing', { by: 'owner' }), (e) => e.code === 'NOT_FOUND');
  await assert.rejects(approveCard(root, '../hub-cover', { by: 'owner' }), (e) => e.code === 'EPATH_TRAVERSAL');
  await assert.rejects(approveCard(root, 'hub-cover', { by: 'owner', expectedHash: cardHash(mechanical({ title: 'old' })) }),
    (e) => e.code === 'CARD_CHANGED');
  await rawCard(root, 'half.json', JSON.stringify(mechanical({ id: 'half', loads: [] })));
  await assert.rejects(approveCard(root, 'half', { by: 'owner' }), (e) => e.code === 'INVALID_CARD');
  const list = await listCards(root);
  assert.equal(cardState(list.cards[0], list.approvals), 'draft');
});

test('approvals made at the same time are all kept', async (t) => {
  const root = await project(t);
  const ids = Array.from({ length: 12 }, (_, i) => `card-${i}`);
  for (const id of ids) await saveCard(root, mechanical({ id }));
  await Promise.all(ids.map((id) => approveCard(root, id, { by: 'owner' })));
  const { cards, approvals } = await listCards(root);
  assert.ok(cards.every((card) => cardState(card, approvals) === 'approved'));
});

test('a card named after an object property is still a draft', async (t) => {
  assert.equal(cardState(mechanical({ id: 'constructor' }), { entries: {}, problem: null }), 'draft');
  const root = await project(t);
  await saveCard(root, mechanical({ id: 'constructor' }));
  const { cards, approvals } = await listCards(root);
  assert.equal(cardState(cards[0], approvals), 'draft');
});

// ---------- approvals against the log ----------

const statePath = (root, name) => path.join(root, '.cad-ide', 'design', name);
const readApprovalFile = async (root) => JSON.parse(await readFile(statePath(root, 'approvals.json'), 'utf8'));
const writeApprovalFile = (root, data) => writeFile(statePath(root, 'approvals.json'), JSON.stringify(data));

/** Two cards, arm-link and hub-cover, and one part, spacer, that has none. */
async function twoCards(t, { approve = ['hub-cover', 'arm-link'] } = {}) {
  const root = await project(t);
  await saveCard(root, mechanical());
  await saveCard(root, mechanical({ id: 'arm-link', a: { part: 'arm' }, b: { part: 'link' } }));
  for (const id of approve) await approveCard(root, id, { by: 'owner' });
  return root;
}

const states = async (root) => {
  const { cards, approvals } = await listCards(root);
  return cards.map((card) => cardState(card, approvals));
};

async function assertDistrusted(root, pattern, label, spacer = []) {
  assert.deepEqual(await states(root), ['unverified', 'unverified'], label);
  assert.match((await listCards(root)).approvals.problem, pattern, label);
  const blocked = await blockedParts(root, ['hub', 'arm', 'spacer']);
  assert.deepEqual(blocked.map((b) => b.part).sort(), ['arm', 'hub', ...spacer], label);
  for (const b of blocked) assert.match(b.reason, pattern, label);
  assert.equal((await blockedParts(root, [])).length, 1, `${label}: blocked even when no part is named`);
}

const assertTrusted = async (root) => {
  assert.deepEqual(await states(root), ['approved', 'approved']);
  assert.deepEqual(await blockedParts(root, ['hub', 'arm', 'spacer']), []);
};

test('approvals and withdrawals are logged with card, hash, name and time', async (t) => {
  const root = await twoCards(t);
  await assertTrusted(root);
  await withdrawApproval(root, 'arm-link', { by: 'second owner' });
  const { events, ok } = await readLog(root);
  assert.equal(ok, true);
  assert.deepEqual(events.map((e) => [e.type, e.cardId, e.by]), [
    ['card.approved', 'hub-cover', 'owner'], ['card.approved', 'arm-link', 'owner'], ['card.withdrawn', 'arm-link', 'second owner'],
  ]);
  assert.equal(events[0].cardHash, cardHash(mechanical()));
  assert.equal(events[2].cardHash, events[1].cardHash);
  assert.ok(events.every((e) => !Number.isNaN(Date.parse(e.at))));
  assert.deepEqual(await states(root), ['draft', 'approved']);
});

test('a hand-written approval is not trusted, and approving another card does not bless it', async (t) => {
  const root = await twoCards(t, { approve: ['hub-cover'] });
  const file = await readApprovalFile(root);
  file.approvals['arm-link'] = {
    ...file.approvals['hub-cover'],
    hash: cardHash(mechanical({ id: 'arm-link', a: { part: 'arm' }, b: { part: 'link' } })),
    parts: ['arm', 'link'],
  };
  await writeApprovalFile(root, file);
  await assertDistrusted(root, /"arm-link" is not in the design log/, 'forged entry');
  await approveCard(root, 'hub-cover', { by: 'owner' });
  await assertDistrusted(root, /arm-link/, 'after approving the other card');
  await approveCard(root, 'arm-link', { by: 'owner' });
  await assertTrusted(root);
});

test('a forged approval with no log at all is not trusted', async (t) => {
  const root = await twoCards(t, { approve: [] });
  await mkdir(statePath(root, '.'), { recursive: true });
  const entry = { hash: cardHash(mechanical()), by: 'owner', at: new Date().toISOString(), parts: ['hub', 'cover'], seq: 1 };
  await writeApprovalFile(root, { version: 1, approvals: { 'hub-cover': entry } });
  await assertDistrusted(root, /hub-cover/, 'no log');
  await withdrawApproval(root, 'hub-cover', { by: 'owner' });
  assert.deepEqual(await states(root), ['draft', 'draft'], 'withdrawing clears a forged entry');
});

test('any edited field of an approval is noticed', async (t) => {
  const edits = {
    hash: cardHash(mechanical({ title: 'Edited' })), by: 'someone else', at: '2020-01-01T00:00:00.000Z', parts: ['spare'], seq: 99,
  };
  for (const [key, value] of Object.entries(edits)) {
    const root = await twoCards(t);
    if (key === 'hash') await saveCard(root, mechanical({ title: 'Edited' })); // card and approval edited to agree
    const file = await readApprovalFile(root);
    file.approvals['hub-cover'][key] = value;
    await writeApprovalFile(root, file);
    await assertDistrusted(root, /"hub-cover" differs from the design log/, key);
  }
});

test('a damaged log means no card counts as approved', async (t) => {
  const damage = {
    'first line deleted': (lines) => lines.slice(1),
    'last line deleted': (lines) => lines.slice(0, -1),
    'line edited': (lines) => [lines[0].replace('owner', 'other'), lines[1]],
    'log emptied': () => [],
  };
  for (const [label, change] of Object.entries(damage)) {
    const root = await twoCards(t);
    const file = statePath(root, 'log.jsonl');
    const lines = (await readFile(file, 'utf8')).trimEnd().split('\n');
    await writeFile(file, change(lines).map((l) => `${l}\n`).join(''));
    // the log may have named parts that are gone now, so every named part is blocked
    await assertDistrusted(root, /log/i, label, ['spacer']);
    const before = await readFile(statePath(root, 'approvals.json'), 'utf8');
    await assert.rejects(approveCard(root, 'hub-cover', { by: 'owner' }), (e) => e.code === 'ELOG_BROKEN', label);
    await assert.rejects(withdrawApproval(root, 'hub-cover', { by: 'owner' }), (e) => e.code === 'ELOG_BROKEN', label);
    assert.equal(await readFile(statePath(root, 'approvals.json'), 'utf8'), before, 'nothing written');
  }
  const root = await twoCards(t);
  await rm(statePath(root, 'log.jsonl'));
  await rm(statePath(root, 'log.head.json'));
  await assertDistrusted(root, /not in the design log/, 'log and head deleted');
});

test('an older approval cannot be replayed', async (t) => {
  const root = await twoCards(t);
  const older = await readApprovalFile(root);
  await withdrawApproval(root, 'hub-cover', { by: 'owner' });
  await writeApprovalFile(root, older);
  await assertDistrusted(root, /"hub-cover" was withdrawn/, 'after a withdrawal');

  await saveCard(root, mechanical({ title: 'Second version' }));
  await approveCard(root, 'hub-cover', { by: 'owner' });
  await assertTrusted(root);
  await saveCard(root, mechanical());
  await writeApprovalFile(root, older);
  await assertDistrusted(root, /"hub-cover" differs/, 'card and approval put back to the first version');
});

test('deleting the approval file does not turn approved cards into drafts or free their parts', async (t) => {
  const root = await twoCards(t);
  await rm(statePath(root, 'approvals.json'));
  await assertDistrusted(root, /missing from the approval file/, 'file deleted');
  await rm(path.join(root, 'design', 'cards', 'hub-cover.json'));
  assert.deepEqual((await blockedParts(root, ['hub', 'spacer'])).map((b) => b.part), ['hub'], 'card deleted as well');
  await saveCard(root, mechanical());
  await approveCard(root, 'hub-cover', { by: 'owner' });
  await assertDistrusted(root, /arm-link/, 'one of two repaired');
  await approveCard(root, 'arm-link', { by: 'owner' });
  await assertTrusted(root);
});

test('a crash between the log and the approval file ends blocked, and approving again repairs it', async (t) => {
  // first approval: only the log line was written
  const root = await twoCards(t, { approve: ['arm-link'] });
  const event = { type: 'card.approved', cardId: 'hub-cover', cardHash: cardHash(mechanical()), by: 'owner', parts: ['hub', 'cover'] };
  await appendLog(root, event);
  await assertDistrusted(root, /"hub-cover" is missing from the approval file/, 'first approval');
  await approveCard(root, 'hub-cover', { by: 'owner' });
  await assertTrusted(root);

  // approval of a new version over an old one
  await saveCard(root, mechanical({ title: 'New' }));
  await appendLog(root, { ...event, cardHash: cardHash(mechanical({ title: 'New' })) });
  await assertDistrusted(root, /"hub-cover" differs/, 'second approval');
  await approveCard(root, 'hub-cover', { by: 'owner' });
  await assertTrusted(root);

  // withdrawal
  await appendLog(root, { type: 'card.withdrawn', cardId: 'hub-cover', cardHash: event.cardHash, by: 'owner' });
  await assertDistrusted(root, /"hub-cover" was withdrawn/, 'withdrawal');
  await withdrawApproval(root, 'hub-cover', { by: 'owner' });
  assert.deepEqual(await states(root), ['approved', 'draft']);
});

test('an approval file that cannot be replaced refuses approval and blocks', async (t) => {
  const root = await twoCards(t, { approve: ['arm-link'] });
  await rm(statePath(root, 'approvals.json'));
  await mkdir(statePath(root, 'approvals.json'));
  await assert.rejects(approveCard(root, 'hub-cover', { by: 'owner' }), (e) => e.code === 'BAD_APPROVALS');
  assert.equal((await verifyLog(root)).count, 1, 'nothing logged either');
  assert.ok((await states(root)).every((s) => s === 'unverified'));
  assert.equal((await blockedParts(root, ['hub'])).length, 1);
});

test('approvals, reads, locks and other log entries at the same time all stay consistent', async (t) => {
  const root = await twoCards(t, { approve: [] });
  const seen = [];
  await Promise.all([
    approveCard(root, 'hub-cover', { by: 'owner' }),
    approveCard(root, 'arm-link', { by: 'owner' }),
    ...Array.from({ length: 10 }, async (_, n) => {
      await appendLog(root, { type: 'note', n });
      seen.push(...(await states(root)));
    }),
  ]);
  assert.ok(!seen.includes('unverified'), 'a read never sees half an approval');
  await assertTrusted(root);
  assert.equal((await verifyLog(root)).count, 12);
});

test('card approvals leave the check lock alone, and locking leaves approvals alone', async (t) => {
  const root = await twoCards(t, { approve: ['hub-cover'] });
  assert.equal((await lockState(root)).state, 'none', 'an approval is not a lock');
  const check = { id: 'mass', metric: 'hub.massG', op: '<=', limit: 10, unit: 'g', why: 'Budget' };
  await writeFile(path.join(root, 'design', 'checks.json'), JSON.stringify({ schema: 1, checks: [check] }));
  await lockChecks(root, { by: 'owner' });
  const locked = await lockState(root);
  assert.equal(locked.state, 'locked');
  await approveCard(root, 'arm-link', { by: 'owner' });
  await assertTrusted(root);
  await withdrawApproval(root, 'hub-cover', { by: 'owner' });
  assert.deepEqual(await lockState(root), locked);
  const { results } = await evaluateLocked(root, { 'hub.massG': { value: 9, unit: 'g' } });
  assert.equal(results[0].status, 'pass');
});

// ---------- blocking ----------

test('only unapproved cards block, and a part without a card does not', async (t) => {
  const root = await project(t);
  assert.deepEqual(await listCards(root), { cards: [], errors: [], approvals: { entries: {}, problem: null } });
  assert.deepEqual(await blockedParts(root, ['hub']), []);
  await saveCard(root, mechanical());
  await saveCard(root, electrical());
  const blocked = await blockedParts(root, ['hub', 'hub', 'cover', 'spacer', 'main-board']);
  assert.deepEqual(blocked.map((b) => [b.part, b.cardId]),
    [['hub', 'hub-cover'], ['cover', 'hub-cover'], ['main-board', 'main-sensor']]);
  assert.ok(blocked.every((b) => /not approved/.test(b.reason)));
  await approveCard(root, 'hub-cover', { by: 'owner' });
  await approveCard(root, 'main-sensor', { by: 'owner' });
  assert.deepEqual(await blockedParts(root, ['hub', 'cover', 'spacer', 'main-board']), []);
});

test('an unreadable card is an error and blocks, since its parts are unknown', async (t) => {
  const root = await project(t);
  await saveCard(root, mechanical());
  await approveCard(root, 'hub-cover', { by: 'owner' });
  await rawCard(root, 'broken.json', '{ "id": "broken", ');
  const { cards, errors } = await listCards(root);
  assert.equal(cards.length, 1);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].cardId, 'broken');
  assert.equal(errors[0].file, 'design/cards/broken.json');
  assert.ok(!errors[0].message.includes(root), 'no absolute path in the message');
  assert.deepEqual((await blockedParts(root, ['spacer'])).map((b) => [b.part, b.cardId]), [['spacer', 'broken']]);
  assert.deepEqual((await blockedParts(root, [])).map((b) => [b.part, b.cardId]), [[null, 'broken']],
    'acceptance is blocked even when no part is named');
});

test('an invalid card with known parts blocks those parts only', async (t) => {
  const root = await project(t);
  await rawCard(root, 'half.json', JSON.stringify(mechanical({ id: 'half', loads: [] })));
  await rawCard(root, 'renamed.json', JSON.stringify(mechanical({ id: 'other', a: { part: 'arm' }, b: { part: 'link' } })));
  assert.deepEqual((await blockedParts(root, ['hub', 'arm', 'spacer'])).map((b) => [b.part, b.cardId]),
    [['hub', 'half'], ['arm', 'renamed']]);
});

test('deleting or re-pointing an approved card does not free its parts', async (t) => {
  const root = await project(t);
  await saveCard(root, mechanical());
  await approveCard(root, 'hub-cover', { by: 'owner' });
  await saveCard(root, mechanical({ a: { part: 'arm' }, b: { part: 'link' } }));
  assert.deepEqual((await blockedParts(root, ['hub', 'arm', 'spacer'])).map((b) => b.part), ['hub', 'arm']);
  await rm(path.join(root, 'design', 'cards', 'hub-cover.json'));
  const blocked = await blockedParts(root, ['hub', 'spacer']);
  assert.deepEqual(blocked.map((b) => b.part), ['hub']);
  assert.match(blocked[0].reason, /missing/);
  await assert.rejects(withdrawApproval(root, 'hub-cover', {}), /who/i);
  await withdrawApproval(root, 'hub-cover', { by: 'owner' });
  assert.deepEqual(await blockedParts(root, ['hub']), []);
});

test('damaged approval state blocks every named part instead of reading as empty', async (t) => {
  const root = await project(t);
  await saveCard(root, mechanical());
  await approveCard(root, 'hub-cover', { by: 'owner' });
  const file = path.join(root, '.cad-ide', 'design', 'approvals.json');
  for (const text of ['{', '[]', '{"version":1}']) {
    await writeFile(file, text);
    const blocked = await blockedParts(root, ['hub', 'spacer']);
    assert.deepEqual(blocked.map((b) => b.part), ['hub', 'spacer'], text);
    assert.match(blocked[0].reason, /approval/i);
    await assert.rejects(approveCard(root, 'hub-cover', { by: 'owner' }), /approval/i);
    assert.equal(await readFile(file, 'utf8'), text, 'the damaged file is left for the person to inspect');
  }
});

test('saveCard refuses bad cards, unsafe names and links out of the project', async (t) => {
  const root = await project(t);
  await assert.rejects(saveCard(root, mechanical({ loads: [] })), (e) => e.code === 'INVALID_CARD' && e.errors.length > 0);
  await assert.rejects(saveCard(root, mechanical({ id: '../../evil' })), (e) => e.code === 'INVALID_CARD');
  await saveCard(root, mechanical());
  await assert.rejects(saveCard(root, mechanical({ id: 'Hub-Cover' })), /only by case/);
  assert.deepEqual(await readdir(path.join(root, 'design', 'cards')), ['hub-cover.json'], 'no temporary files left');

  const outside = await project(t);
  const linked = await project(t);
  try {
    await symlink(outside, path.join(linked, 'design'), 'junction');
  } catch (err) {
    t.diagnostic(`link case not run: ${err.code}`);
    return;
  }
  await assert.rejects(saveCard(linked, mechanical()), (e) => e.code === 'EPATH_TRAVERSAL');
  await assert.rejects(listCards(linked), (e) => e.code === 'EPATH_TRAVERSAL');
  assert.deepEqual(await readdir(outside), []);
});

// ---------- trials ----------

/** A main project with two approved cards and one draft, and a copy of its design folder as a trial's worktree. */
async function trialOf(t) {
  const main = await twoCards(t);
  await saveCard(main, mechanical({ id: 'foot-pad', a: { part: 'foot' }, b: { part: 'pad' } }));
  const trial = await project(t);
  await cp(path.join(main, 'design'), path.join(trial, 'design'), { recursive: true });
  const blocked = async (...parts) => (await blockedParts(main, parts, { sourceDir: trial })).map((b) => [b.part, b.cardId]);
  return { main, trial, blocked };
}

test('a trial is judged by its own cards and the main project\'s approvals', async (t) => {
  const { main, trial, blocked } = await trialOf(t);
  assert.deepEqual(await blocked('hub', 'arm', 'spacer'), [], 'untouched cards stay approved');
  assert.deepEqual(await blocked('foot'), [['foot', 'foot-pad']], 'a draft stays a draft');

  await saveCard(trial, mechanical({ title: 'Edited in the trial' }));
  assert.deepEqual(await blocked('hub', 'arm'), [['hub', 'hub-cover']]);
  assert.match((await blockedParts(main, ['hub'], { sourceDir: trial }))[0].reason, /changed after it was approved/);
  assert.deepEqual(await blockedParts(main, ['hub']), [], 'the main project itself is unaffected');

  await saveCard(trial, mechanical({ id: 'new-joint', a: { part: 'spacer' }, b: { part: 'shim' } }));
  assert.deepEqual(await blocked('spacer'), [['spacer', 'new-joint']], 'a new card is not approved');
});

test('deleting or re-pointing a card in a trial does not free its parts', async (t) => {
  const { main, trial, blocked } = await trialOf(t);
  await rm(path.join(trial, 'design', 'cards', 'hub-cover.json'));
  await rm(path.join(trial, 'design', 'cards', 'foot-pad.json'));
  await saveCard(trial, mechanical({ id: 'arm-link', a: { part: 'x' }, b: { part: 'y' } }));
  assert.deepEqual((await blocked('hub', 'foot', 'arm', 'x', 'spacer')).sort(),
    [['arm', 'arm-link'], ['foot', 'foot-pad'], ['hub', 'hub-cover'], ['x', 'arm-link']], 'approved and draft cards alike');

  await saveCard(trial, mechanical({ id: 'foot-pad', a: { part: 'x' }, b: { part: 'y' } }));
  assert.deepEqual(await blocked('foot'), [['foot', 'foot-pad']], 're-pointed draft');

  await rm(path.join(trial, 'design'), { recursive: true });
  assert.deepEqual((await blocked('hub', 'arm', 'spacer')).map(([p]) => p).sort(), ['arm', 'hub'], 'no design folder in the trial');
  await rawCard(main, 'broken.json', '{');
  assert.ok((await blocked('spacer')).some(([p, id]) => p === 'spacer' && id === 'broken'), 'unreadable in main, gone in the trial');
  await assert.rejects(blockedParts(main, ['hub'], { sourceDir: path.join(trial, 'missing') }), 'a missing worktree is not an empty one');
});

test('approvals and logs inside the worktree are ignored, and bad cards there still block', async (t) => {
  const { main, trial, blocked } = await trialOf(t);
  await saveCard(trial, mechanical({ title: 'Edited in the trial' }));
  await approveCard(trial, 'hub-cover', { by: 'owner' });
  await approveCard(trial, 'foot-pad', { by: 'owner' });
  assert.deepEqual(await blockedParts(trial, ['hub', 'foot']), [], 'it would pass on its own');
  assert.deepEqual((await blocked('hub', 'foot')).sort(), [['foot', 'foot-pad'], ['hub', 'hub-cover']]);

  await rawCard(trial, 'broken.json', '{');
  assert.deepEqual(await blocked('spacer'), [['spacer', 'broken']]);
  await rm(path.join(trial, 'design', 'cards', 'broken.json'));

  await appendLog(main, { type: 'note' });
  await writeFile(statePath(main, 'log.jsonl'), '');
  assert.deepEqual((await blocked('hub', 'spacer')).map(([p]) => p), ['hub', 'spacer'], 'a damaged main log blocks the trial');
});

// ---------- one card for several pairs ----------

const RIGHT = { a: 'hub-right', b: 'cover-right', mirror: 'y' };
const REAR = { a: 'hub-rear', b: 'cover', mirror: null, section: { origin: [40, 0, 0], normal: [1, 0, 0] } };

test('appliesTo is checked', () => {
  assert.deepEqual(validateCard(mechanical({ appliesTo: [RIGHT, REAR] })), { ok: true, errors: [] });
  const bad = {
    'appliesTo must be a non-empty list': [],
    'appliesTo[0] must be an object': ['hub-right'],
    'appliesTo[0].a': [{ ...RIGHT, a: '' }],
    'appliesTo[0].b': [{ ...RIGHT, b: undefined }],
    'appliesTo[0].mirror': [{ a: 'hub-right', b: 'cover-right' }],
    'appliesTo[1].mirror': [REAR, { ...RIGHT, mirror: 'xy' }],
    'appliesTo[0].section.normal': [{ ...REAR, section: { origin: [0, 0, 0], normal: [0, 0, 0] } }],
    'appliesTo[1] repeats': [RIGHT, { ...RIGHT, mirror: null }],
    'appliesTo[1] repeats ': [RIGHT, { a: ' cover-right', b: 'hub-right', mirror: 'y' }],
    'appliesTo[0] repeats the main pair': [{ a: 'hub', b: 'cover', mirror: 'y' }],
    'appliesTo[0] repeats the main pair ': [{ a: 'cover', b: 'hub', mirror: null }],
    'appliesTo[0] must name two different parts': [{ a: 'hub-right', b: 'hub-right', mirror: 'y' }],
  };
  for (const [message, appliesTo] of Object.entries(bad)) {
    const { errors } = validateCard(mechanical({ appliesTo }));
    assert.ok(errors.some((e) => e.includes(message.trim())), `${message}: ${errors.join('; ')}`);
  }
});

test('one approval covers every pair, and changing the list withdraws it', async (t) => {
  const root = await project(t);
  const card = mechanical({ appliesTo: [RIGHT, REAR] });
  const parts = ['hub', 'cover', 'hub-right', 'cover-right', 'hub-rear'];
  assert.deepEqual(cardParts(card), parts);
  assert.deepEqual(cardParts(mechanical()), ['hub', 'cover']);
  await saveCard(root, card);
  assert.deepEqual((await blockedParts(root, [...parts, 'spacer'])).map((b) => b.part), parts, 'draft');
  assert.deepEqual((await approveCard(root, 'hub-cover', { by: 'owner' })).parts, parts);
  assert.deepEqual(await blockedParts(root, parts), []);

  for (const appliesTo of [[RIGHT], [REAR, RIGHT], [{ ...RIGHT, mirror: 'x' }, REAR], undefined]) {
    await saveCard(root, mechanical({ appliesTo }));
    const { cards, approvals } = await listCards(root);
    assert.equal(cardState(cards[0], approvals), 'changed');
    assert.deepEqual((await blockedParts(root, parts)).map((b) => b.part), parts, 'a pair dropped from the list stays blocked');
  }
  await rm(path.join(root, 'design', 'cards', 'hub-cover.json'));
  assert.deepEqual((await blockedParts(root, parts)).map((b) => b.part), parts, 'card deleted');
});

test('unusable cards and trials cover the extra pairs too', async (t) => {
  const root = await project(t);
  await rawCard(root, 'hub-cover.json', JSON.stringify(mechanical({ loads: [], appliesTo: [RIGHT] })));
  assert.deepEqual((await listCards(root)).errors[0].parts, ['hub', 'cover', 'hub-right', 'cover-right']);
  assert.deepEqual((await blockedParts(root, ['hub-right', 'spacer'])).map((b) => b.part), ['hub-right']);
  for (const appliesTo of ['x', [null], [{ a: 'hub-right', mirror: 'y' }]]) {
    await rawCard(root, 'hub-cover.json', JSON.stringify(mechanical({ appliesTo })));
    assert.equal((await listCards(root)).errors[0].parts, null, 'some part is unknown');
    assert.deepEqual((await blockedParts(root, ['spacer'])).map((b) => b.part), ['spacer']);
  }

  await saveCard(root, mechanical({ appliesTo: [RIGHT] }));
  const trial = await project(t);
  await saveCard(trial, mechanical());
  assert.deepEqual((await blockedParts(root, ['hub-right'], { sourceDir: trial })).map((b) => b.part), ['hub-right'], 'draft pair dropped in a trial');
});

test('each pair has its own section plane', () => {
  const section = { origin: [10, 20, 30], normal: [1, 2, 0] };
  const pairs = cardPairs(mechanical({ section, appliesTo: [
    RIGHT, { ...RIGHT, a: 'p', mirror: 'x' }, { ...RIGHT, a: 'q', mirror: 'z' }, { ...RIGHT, a: 'r', mirror: null }, REAR,
  ] }));
  assert.deepEqual(pairs, [
    { a: 'hub', b: 'cover', mirror: null, section },
    { a: 'hub-right', b: 'cover-right', mirror: 'y', section: { origin: [10, -20, 30], normal: [1, -2, 0] } },
    { a: 'p', b: 'cover-right', mirror: 'x', section: { origin: [-10, 20, 30], normal: [-1, 2, 0] } },
    { a: 'q', b: 'cover-right', mirror: 'z', section: { origin: [10, 20, -30], normal: [1, 2, 0] } },
    { a: 'r', b: 'cover-right', mirror: null, section },
    { a: 'hub-rear', b: 'cover', mirror: null, section: REAR.section },
  ]);
  assert.deepEqual(cardPairs(electrical()), [{ a: 'main-board', b: 'sensor-board', mirror: null, section: null }]);

  // the mirrored plane cuts a mirrored part to the same shape
  const plane = { origin: [4, 13, 5], normal: [1, 2, 3] };
  const left = box([0, 10, 0], [9, 17, 8]);
  const right = box([0, -17, 0], [9, -10, 8]);
  const mirrored = cardPairs(mechanical({ section: plane, appliesTo: [RIGHT] }))[1].section;
  const [one, two] = [sectionMesh(left, plane), sectionMesh(right, mirrored)];
  assert.deepEqual([one.loops.length, two.loops.length, two.open], [1, 1, 0]);
  near(area(two), area(one), 1e-6);
});

test('a card that names a part the model does not have is reported', () => {
  const cards = [mechanical({ appliesTo: [{ ...RIGHT, a: 'hub-rihgt' }] }), electrical()];
  const model = ['hub', 'hub-right', 'cover', 'cover-right', 'main-board'];
  assert.deepEqual(missingParts(cards, model), [
    { cardId: 'hub-cover', part: 'hub-rihgt', reason: 'Card "hub-cover" names the part "hub-rihgt", which is not in the model' },
    { cardId: 'main-sensor', part: 'sensor-board', reason: 'Card "main-sensor" names the part "sensor-board", which is not in the model' },
  ]);
  assert.deepEqual(missingParts(cards, new Set([...model, 'hub-rihgt', 'sensor-board'])), []);
  assert.equal(missingParts(cards, []).length, 6, 'an empty model has none of them');
  assert.throws(() => missingParts(cards, undefined), TypeError, 'no part list is not the same as no missing parts');
});

// ---------- section helpers ----------

const quad = (a, b, c, d) => [...a, ...b, ...c, ...a, ...c, ...d];

/** Outward-wound box as a flat triangle list. */
function box([x0, y0, z0], [x1, y1, z1]) {
  const p = (i) => [i & 1 ? x1 : x0, i & 2 ? y1 : y0, i & 4 ? z1 : z0];
  return [
    ...quad(p(0), p(2), p(3), p(1)), ...quad(p(4), p(5), p(7), p(6)),
    ...quad(p(0), p(1), p(5), p(4)), ...quad(p(2), p(6), p(7), p(3)),
    ...quad(p(0), p(4), p(6), p(2)), ...quad(p(1), p(3), p(7), p(5)),
  ];
}

/** Revolve a closed (r, z) polygon, counter-clockwise in r-z, about z. Points with r = 0 make a solid core. */
function revolve(profile, n = 96) {
  const at = ([r, z], i) => {
    const a = (2 * Math.PI * (i % n)) / n;
    return [r * Math.cos(a), r * Math.sin(a), z];
  };
  const out = [];
  for (let i = 0; i < n; i++) {
    profile.forEach((p, k) => {
      const q = profile[(k + 1) % profile.length];
      const [a, b, c, d] = [at(p, i), at(p, i + 1), at(q, i + 1), at(q, i)];
      if (p[0] > 0) out.push(...a, ...b, ...c);
      if (q[0] > 0) out.push(...a, ...c, ...d);
    });
  }
  return out;
}

const tube = (ri, ro, z0, z1, n) => revolve([[ri, z0], [ro, z0], [ro, z1], [ri, z1]], n);

const shoelace = (loop) => loop.reduce((s, [u, v], i) => {
  const [u2, v2] = loop[(i + 1) % loop.length];
  return s + u * v2 - u2 * v;
}, 0) / 2;

const inside = ([u, v], loop) => loop.reduce((hit, [u1, v1], i) => {
  const [u2, v2] = loop[(i + 1) % loop.length];
  return (v1 > v) !== (v2 > v) && u < u1 + ((v - v1) * (u2 - u1)) / (v2 - v1) ? !hit : hit;
}, false);

/** Even-odd filled area. */
const area = ({ loops }) => loops.reduce((sum, loop, i) => {
  const [p, q] = loop;
  const len = Math.hypot(q[0] - p[0], q[1] - p[1]);
  const side = Math.sign(shoelace(loop)) * 1e-4 / len; // step just inside the loop
  const probe = [(p[0] + q[0]) / 2 - (q[1] - p[1]) * side, (p[1] + q[1]) / 2 + (q[0] - p[0]) * side];
  const depth = loops.filter((other, j) => j !== i && inside(probe, other)).length;
  return sum + (depth % 2 ? -1 : 1) * Math.abs(shoelace(loop));
}, 0);

const near = (actual, expected, tol, label) =>
  assert.ok(Math.abs(actual - expected) <= tol, `${label ?? 'value'}: ${actual}, expected ${expected} +/- ${tol}`);

const rotation = (ax, ay, az) => {
  const [a, b, c] = [ax, ay, az].map(Math.cos);
  const [d, e, f] = [ax, ay, az].map(Math.sin);
  return ([x, y, z]) => {
    [y, z] = [a * y - d * z, d * y + a * z];
    [x, z] = [b * x + e * z, -e * x + b * z];
    return [c * x - f * y, f * x + c * y, z];
  };
};

const mapPoints = (tris, fn) => {
  const out = new Float32Array(tris.length); // STL precision
  for (let i = 0; i < tris.length; i += 3) out.set(fn([tris[i], tris[i + 1], tris[i + 2]]), i);
  return out;
};

const Z = [0, 0, 1];
const cut = (tris, z = 0, normal = Z) => sectionMesh(new Float32Array(tris), { origin: [0, 0, z], normal });

// ---------- sections ----------

test('a cube cut through its centre is one closed square', () => {
  for (const normal of [[0, 0, 1], [0, 1, 0], [1, 0, 0], [0, 0, -7]]) {
    const s = sectionMesh(new Float32Array(box([-5, -5, -5], [5, 5, 5])), { origin: [0, 0, 0], normal });
    assert.equal(s.open, 0);
    assert.equal(s.loops.length, 1);
    assert.equal(s.loops[0].length, 4, 'mesh diagonals leave no extra corners');
    assert.deepEqual(s.loops[0].map((p) => p.map((v) => Math.abs(v))), Array(4).fill([5, 5]));
  }
});

test('section axes are right-handed, keep z up, and are relative to the origin', () => {
  for (const normal of [[0, 0, 1], [0, 0, -1], [1, 0, 0], [0, 1, 0], [1, 2, 3]]) {
    const { u, v, n } = planeBasis(normal);
    const c = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    c.forEach((x, i) => near(x, n[i], 1e-12));
  }
  assert.deepEqual(planeBasis([0, 0, 1]), { u: [1, 0, 0], v: [0, 1, 0], n: [0, 0, 1] });
  assert.deepEqual(planeBasis([1, 0, 0]).v, [0, 0, 1]);
  const s = sectionMesh(new Float32Array(box([10, 20, 0], [14, 26, 8])), { origin: [10, 20, 4], normal: Z });
  assert.deepEqual([...s.loops[0]].sort((p, q) => p[0] - q[0] || p[1] - q[1]), [[0, 0], [0, 6], [4, 0], [4, 6]]);
});

test('a plane on a face gives that face, from either side', () => {
  const cube = box([0, 0, 0], [10, 10, 10]);
  for (const z of [0, 10]) {
    for (const normal of [[0, 0, 1], [0, 0, -1]]) {
      const s = cut(cube, z, normal);
      assert.deepEqual([s.loops.length, s.open], [1, 0], `z ${z}, normal ${normal}`);
      near(area(s), 100, 1e-6);
    }
  }
  assert.deepEqual(cut(cube, 10.01), { loops: [], open: 0, openChains: [] });
});

test('a step face on the plane gives the wider outline from either side', () => {
  // disc r 20 with a boss r 8 on top; the plane lies on the shoulder
  const n = 64;
  const boss = revolve([[0, 0], [20, 0], [20, 5], [8, 5], [8, 12], [0, 12]], n);
  const facet = (r) => (n / 2) * r * r * Math.sin((2 * Math.PI) / n);
  for (const normal of [[0, 0, 1], [0, 0, -1]]) {
    const s = cut(boss, 5, normal);
    assert.deepEqual([s.loops.length, s.open], [1, 0]);
    near(area(s), facet(20), 2e-3);
  }
  near(area(cut(boss, 5.001)), facet(8), 2e-3);
});

test('vertices and edges on the plane do not break the loop', () => {
  const [px, nx, py, ny, pz, nz] = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
  const octahedron = [[px, py, pz], [py, nx, pz], [nx, ny, pz], [ny, px, pz], [py, px, nz], [nx, py, nz], [ny, nx, nz], [px, ny, nz]].flat(2);
  const equator = cut(octahedron);
  assert.deepEqual([equator.loops.length, equator.open], [1, 0]);
  near(area(equator), 2, 1e-9);
  assert.deepEqual(cut(octahedron, 1), { loops: [], open: 0, openChains: [] }, 'touching a tip is not a section');

  const cube = new Float32Array(box([0, 0, 0], [10, 10, 10]));
  const diagonal = sectionMesh(cube, { origin: [0, 0, 0], normal: [1, -1, 0] });
  assert.deepEqual([diagonal.loops.length, diagonal.open], [1, 0]);
  near(area(diagonal), 100 * Math.SQRT2, 1e-4);
  const triangle = sectionMesh(cube, { origin: [10, 0, 0], normal: [1, 1, 1] });
  assert.deepEqual([triangle.loops.length, triangle.loops[0].length, triangle.open], [1, 3, 0]);
  near(area(triangle), (Math.sqrt(3) / 4) * 200, 1e-4);
  const hexagon = sectionMesh(cube, { origin: [5, 5, 5], normal: [1, 1, 1] });
  assert.deepEqual([hexagon.loops.length, hexagon.loops[0].length, hexagon.open], [1, 6, 0]);
  near(area(hexagon), ((3 * Math.sqrt(3)) / 2) * 50, 1e-4);
  const edge = sectionMesh(cube, { origin: [0, 0, 0], normal: [1, 0, 1] });
  assert.deepEqual([edge.loops.length, edge.open], [0, 0], 'touching an edge is not a section');
});

test('nested parts give nested loops', () => {
  const nested = [...tube(18, 20, 0, 10), ...tube(10, 14, 0, 10), ...tube(3, 6, 0, 10)];
  const s = cut(nested, 4);
  assert.deepEqual([s.loops.length, s.open], [6, 0]);
  const n = 96;
  const facet = (r) => (n / 2) * r * r * Math.sin((2 * Math.PI) / n);
  near(area(s), facet(20) - facet(18) + facet(14) - facet(10) + facet(6) - facet(3), 1e-2);
  const lengthwise = sectionMesh(new Float32Array(nested), { origin: [0, 0, 0], normal: [0, 1, 0] });
  assert.deepEqual([lengthwise.loops.length, lengthwise.open], [6, 0], 'both walls of each tube, vertices on the plane');
  near(area(lengthwise), 2 * 10 * (2 + 4 + 3), 1e-3);
});

test('a fine sphere matches the circle area', () => {
  const R = 25;
  const m = 180;
  const profile = Array.from({ length: m + 1 }, (_, i) => {
    const a = -Math.PI / 2 + (Math.PI * i) / m;
    return [i === 0 || i === m ? 0 : R * Math.cos(a), R * Math.sin(a)];
  });
  const sphere = new Float32Array(revolve(profile, 360));
  for (const [d, normal] of [[0, [0, 0, 1]], [7.3, [1, 2, 3]], [20, [0, 1, 0]], [12, [1, 0, 0]]]) {
    const len = Math.hypot(...normal);
    const s = sectionMesh(sphere, { origin: normal.map((x) => (x / len) * d), normal });
    const exact = Math.PI * (R * R - d * d);
    assert.deepEqual([s.loops.length, s.open], [1, 0]);
    near(area(s) / exact, 1, 5e-4, `sphere at ${d}`);
  }
});

test('slice areas of a tilted stepped tube add up to its volume', () => {
  const profile = [[6, -12], [15, -12], [15, -4], [10, -4], [10, 3], [18, 3], [18, 12], [6, 12]];
  const mesh = mapPoints(revolve(profile, 48), rotation(0.7, -0.4, 1.1));
  let volume = 0;
  let zMin = Infinity;
  let zMax = -Infinity;
  for (let i = 0; i < mesh.length; i += 9) {
    const [ax, ay, az, bx, by, bz, cx, cy, cz] = mesh.subarray(i, i + 9);
    volume += (ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx)) / 6;
    zMin = Math.min(zMin, az, bz, cz);
    zMax = Math.max(zMax, az, bz, cz);
  }
  const slices = 600;
  const dz = (zMax - zMin) / slices;
  let sum = 0;
  for (let i = 0; i < slices; i++) {
    const s = cut(mesh, zMin + (i + 0.5) * dz);
    assert.equal(s.open, 0, `slice ${i}`);
    sum += area(s) * dz;
  }
  near(sum / volume, 1, 1e-4, 'slice volume over mesh volume');
});

test('gaps are reported as open chains and never closed', () => {
  const cube = box([0, 0, 0], [10, 10, 10]);
  const holed = cut(cube.slice(0, 99), 5); // one triangle of the last wall is missing
  assert.equal(holed.loops.length, 0);
  assert.equal(holed.open, 1);
  assert.equal(holed.openChains.length, 1);
  assert.equal(cut(cube.slice(0, 54), 5).open, 1, 'one wall alone');
  assert.equal(cut([...cube.slice(0, 54), ...cube.slice(72)], 5).open, 1, 'one wall missing');

  const two = [...cube.slice(0, 99),...box([20, 0, 0], [30, 10, 10])];
  assert.deepEqual([cut(two, 5).loops.length, cut(two, 5).open], [1, 1], 'a good loop beside a broken one is kept');

  // one wall moved outward by 1 micron
  const gap = new Float32Array(cube);
  for (let i = cube.length - 18; i < cube.length; i += 3) gap[i] += 0.001;
  const s = cut(gap, 5);
  assert.equal(s.loops.length, 0);
  assert.equal(s.open, 2, 'the wall and the other three sides');
});

test('rounding noise, split edges and repeated triangles are not gaps', () => {
  const cube = box([0, 0, 0], [10, 10, 10]);
  const noisy = new Float32Array(cube);
  for (let i = 0; i < noisy.length; i += 7) noisy[i] += noisy[i] === 0 ? 1e-15 : 1e-6;
  assert.deepEqual([cut(noisy, 5).loops.length, cut(noisy, 5).open], [1, 0]);

  assert.deepEqual([cut([...cube, ...cube.slice(18 * 2, 18 * 2 + 9)], 5).loops.length, cut([...cube, ...cube.slice(36, 45)], 5).open], [1, 0]);

  // replace the +x wall by triangles with an extra vertex on one shared vertical edge
  const wall = [[10, 0, 0], [10, 10, 0], [10, 10, 10], [10, 0, 10]];
  const mid = [10, 10, 3];
  const split = [...cube.slice(0, 90), ...[[wall[0], wall[1], mid], [wall[0], mid, wall[2]], [wall[0], wall[2], wall[3]]].flat(2)];
  assert.deepEqual([cut(split, 5).loops.length, cut(split, 5).open], [1, 0]);

  const touching = cut([...cube, ...box([10, 0, 0], [16, 10, 10])], 5);
  assert.equal(touching.open, 0);
  near(area(touching), 160, 1e-6, 'two solids sharing a wall');

  const flipped = [];
  for (let i = 0; i < cube.length; i += 9) flipped.push(...cube.slice(i, i + 3), ...cube.slice(i + 6, i + 9), ...cube.slice(i + 3, i + 6));
  assert.deepEqual([cut([...cube, ...flipped], 5).loops.length, cut([...cube, ...flipped], 5).open], [1, 0],
    'a mesh written with both sides is not empty space');
  assert.deepEqual([cut(flipped, 5).loops.length, cut(flipped, 5).open], [1, 0], 'inside-out mesh');
});

test('meshes with parts touching at an edge or corner give simple loops', () => {
  // two boxes meeting at one vertical edge
  const s = cut([...box([0, 0, 0], [10, 10, 10]), ...box([10, 10, 0], [16, 16, 10])], 5);
  assert.deepEqual([s.loops.length, s.open], [2, 0]);
  near(area(s), 136, 1e-6);
});

test('tilted cubes far from the origin match the exact convex section', () => {
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let k = 0; k < 200; k++) {
    const turn = rotation(random() * 6, random() * 6, random() * 6);
    const centre = [300 * random(), -200 * random(), 500 * random()];
    const move = (p) => turn(p).map((x, i) => x + centre[i]);
    const cube = mapPoints(box([-5, -5, -5], [5, 5, 5]), move);
    const origin = centre.map((x) => x + 4 * (random() - 0.5));
    const normal = [random() - 0.5, random() - 0.5, random() - 0.5];
    const s = sectionMesh(cube, { origin, normal });
    // independent answer: edge crossings of the cube, sorted by angle about their mean
    const { u, v, n } = planeBasis(normal);
    const corner = (i) => move([i & 1 ? 5 : -5, i & 2 ? 5 : -5, i & 4 ? 5 : -5]).map((x, j) => x - origin[j]);
    const dotp = (p, q) => p[0] * q[0] + p[1] * q[1] + p[2] * q[2];
    const hits = [];
    for (let i = 0; i < 8; i++) {
      for (const bit of [1, 2, 4]) {
        if (i & bit) continue;
        const [p, q] = [corner(i), corner(i | bit)];
        const [dp, dq] = [dotp(p, n), dotp(q, n)];
        if (dp * dq < 0) hits.push(p.map((x, j) => x + (dp / (dp - dq)) * (q[j] - x)));
      }
    }
    const flat = hits.map((p) => [dotp(p, u), dotp(p, v)]);
    const [mu, mv] = [0, 1].map((i) => flat.reduce((t, p) => t + p[i], 0) / flat.length);
    flat.sort((p, q) => Math.atan2(p[1] - mv, p[0] - mu) - Math.atan2(q[1] - mv, q[0] - mu));
    assert.deepEqual([s.loops.length, s.open], [1, 0], `case ${k}`);
    near(area(s), Math.abs(shoelace(flat)), 5e-3, `case ${k}`);
  }
});

test('bad planes and bad meshes are refused', () => {
  const cube = new Float32Array(box([0, 0, 0], [1, 1, 1]));
  assert.throws(() => sectionMesh(cube, { origin: [0, 0, 0], normal: [0, 0, 0] }), TypeError);
  assert.throws(() => sectionMesh(cube, { origin: [0, NaN, 0], normal: Z }), TypeError);
  assert.throws(() => sectionMesh(cube.slice(0, 10), { origin: [0, 0, 0], normal: Z }), TypeError);
  assert.throws(() => sectionMesh(null, { origin: [0, 0, 0], normal: Z }), TypeError);
  const broken = cube.slice();
  broken[4] = NaN;
  assert.throws(() => sectionMesh(broken, { origin: [0, 0, 0.5], normal: Z }), /finite/);
  assert.deepEqual(sectionMesh(new Float32Array(0), { origin: [0, 0, 0], normal: Z }), { loops: [], open: 0, openChains: [] });
});

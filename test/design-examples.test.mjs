import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CARD_KINDS, blockedParts, cardPairs, fitRange, listCards, validateCard } from '../lib/design/cards.mjs';
import { readProjectChecks, validateCheck } from '../lib/design/checks.mjs';
import { matingRisks } from '../lib/design/mating.mjs';

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const examples = path.join(repo, 'docs', 'examples', 'design');
const read = (...parts) => readFile(path.join(repo, ...parts), 'utf8');

test('the example folder works as a project design folder', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'cad-ide-examples-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await cp(examples, path.join(root, 'design'), { recursive: true });
  assert.equal((await readProjectChecks(root)).error, null);
  const { cards, errors } = await listCards(root);
  assert.deepEqual(errors, []);
  assert.deepEqual([...new Set(cards.map((c) => c.kind))].sort(), [...CARD_KINDS].sort());
  assert.deepEqual(matingRisks(cards, errors), { status: 'pass', findings: [], skipped: [], reason: null, notes: [] });
  const cap = cards.find((c) => c.appliesTo);
  assert.deepEqual(cardPairs(cap).map((p) => p.section.origin), [[0, 120, 0], [0, -120, 0]], 'one card for left and right');
  assert.ok(cards.some((c) => c.a.cable) && cards.some((c) => c.a.connector && !c.a.cable), 'one with a lead, one without');
  for (const card of cards) {
    assert.deepEqual(validateCard(card), { ok: true, errors: [] });
    assert.ok(card.shared.length > 0, `${card.id} shows who owns a shared dimension`);
    for (const fit of card.fits ?? []) assert.ok(fitRange(fit).minClearanceMm >= 0, `${card.id} ${fit.feature} slides together`);
    assert.ok((await blockedParts(root, [card.a.part])).some((b) => b.cardId === card.id), 'examples arrive unapproved');
  }
});

test('example checks are valid and guard the board rules', async () => {
  const file = JSON.parse(await readFile(path.join(examples, 'checks.json'), 'utf8'));
  assert.ok(file.checks.length > 0);
  for (const check of file.checks) {
    assert.deepEqual(validateCheck(check), { ok: true, errors: [] }, check.id);
    if (check.unit === 'sha256') assert.match(check.why, /invented/i, 'the reader is told to replace the hash');
  }
  // a board error count means little unless the rules behind it are fixed too
  const metrics = new Set(file.checks.map((c) => c.metric));
  for (const metric of metrics) {
    const board = /^(board\..+)\.drcErrors$/.exec(metric)?.[1];
    if (board) for (const key of ['exclusions', 'ignoredRules', 'rulesSha256']) assert.ok(metrics.has(`${board}.${key}`), key);
  }
});

test('the skill is short, and its links and the guide\'s links resolve', async () => {
  const skill = await read('skills', 'interface-first', 'SKILL.md');
  assert.ok(skill.split('\n').length < 150);
  assert.match(skill, /^---\r?\nname: interface-first\r?\ndescription: .+\r?\n---\r?\n/);
  const guide = await read('docs', 'design-review-for-agents.md');
  assert.ok(guide.includes('https://grantgao.net/g1-actuator/'), 'the source of the method is credited');
  for (const [dir, text] of [[path.join(repo, 'docs'), guide], [path.join(repo, 'skills', 'interface-first'), skill]]) {
    for (const [, link] of text.matchAll(/\]\((?!https?:|#)([^)#]+)/g)) await readFile(path.resolve(dir, link));
  }
  // card snippets in the guide must be real cards
  for (const [, json] of guide.matchAll(/```json card\r?\n([\s\S]*?)```/g)) {
    assert.deepEqual(validateCard(JSON.parse(json)), { ok: true, errors: [] });
  }
});

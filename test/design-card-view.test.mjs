// A person approves the hash of a whole card, so the whole card has to be on screen.
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { cardHash, cardPairs, validateCard } from '../lib/design/cards.mjs';
import { describeAction, normaliseCard, renderCard, renderChanges } from '../public/design-panel.js';
import { card } from './fixtures/design-server.mjs';

const plain = (html) => html.replace(/<[^>]+>/g, ' ').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ');
const view = (c) => plain(renderCard(normaliseCard({ card: c, pairs: cardPairs(c), state: 'draft', hash: cardHash(c), errors: [], missing: [] }), { open: true }));

/** Every text and number of a value, with its path. */
function leaves(value, at = '') {
  if (value === null || typeof value !== 'object') return [[at, value]];
  return Object.entries(value).flatMap(([key, item]) => leaves(item, `${at}.${key}`));
}
function shownWhole(c) {
  const { errors } = validateCard(c);
  assert.deepEqual(errors, []);
  const words = view(c);
  const absent = leaves(c).filter(([at, value]) => {
    if (at === '.kind' || (at.endsWith('.switchedBy') && value === null)) return false; // these are words of the view
    if (at.endsWith('.owner') || at.endsWith('.hole') || at.endsWith('.screwInto') || at.endsWith('.side')) return false; // shown as the name of that side
    if (at.endsWith('.mirror')) return value !== null && !words.includes(`mirrored in ${value.toUpperCase()}`);
    return !words.includes(typeof value === 'number' ? value.toLocaleString(undefined, { maximumFractionDigits: 12, useGrouping: false }) : String(value).trim());
  });
  assert.deepEqual(absent, [], words);
}

const plug = (over = {}) => ({ family: 'Example 2.5', positions: 3, gender: 'plug', keying: 'rib left', ...over });
const electrical = {
  schema: 1, id: 'heater-lead', kind: 'electrical', title: 'Heater lead',
  a: { part: 'driver', ref: 'J4', connector: plug({ gender: 'socket' }), cable: plug() },
  b: { part: 'heater', ref: 'W1', terminals: [{ kind: 'ring', size: 'M4', pins: ['1'] }, { kind: 'ferrule', pins: ['2', '3'] }] },
  appliesTo: [{ a: 'driver-left', b: 'heater-left', mirror: null }],
  shared: [{ name: 'Lead length', value: 215.125, unit: 'mm', owner: 'a' }],
  pins: [
    { aPin: '1', bPin: '1', net: 'HEAT+', aNet: '/out/HEATER_P', bNet: 'PLATE_P', currentA: 3.0625, ratedA: 5, role: 'supply', voltageV: 24.5, switchedBy: 'the door switch', function: 'feeds the plate' },
    { aPin: '2', bPin: '2', net: 'HEAT-', currentA: 3, ratedA: 5, role: 'ground', domain: 'power ground' },
    { aPin: '3', bPin: '3', net: 'TEMP', currentA: 0.0001, ratedA: 1, role: 'signal', bus: 'sensor bus', switchedBy: null },
  ],
  voltageV: 24, orientation: 'Rib towards the edge', interchange: 'heater leads',
  design: { why: ['two leads were tried', { and: { nested: 'one was too stiff', times: 7 } }], done: true },
};

test('an electrical card shows every field that is approved', () => {
  shownWhole(electrical);
  const words = view(electrical);
  assert.match(words, /Connector Example 2\.5, socket, 3 positions, key: rib left/);
  assert.match(words, /End of the lead Example 2\.5, plug/);
  assert.match(words, /May be plugged into any card of group heater leads/, 'it switches a warning off');
  assert.match(words, /always live, no switch/);
  assert.match(words, /nested: one was too stiff/);
  assert.match(describeAction('approve', { entry: normaliseCard({ card: electrical, state: 'draft', hash: 'x' }) }).points.join(' '), /free notes/);
});

test('a mechanical card shows every field that is approved', () => {
  shownWhole(card({
    section: { origin: [0.5, 20.25, 3], normal: [0, 1, 0] },
    appliesTo: [{ a: 'base-left', b: 'lid-left', mirror: 'x' }, { a: 'base-top', b: 'lid-top', mirror: null, section: { origin: [7.75, 8, 9], normal: [0, 0, 1] } }],
    shared: [{ name: 'Hole pitch', value: 31.0005, unit: 'mm', owner: 'b' }, { name: 'Face', value: 9.875, unit: 'mm', owner: 'a', tolMm: 0.125, measure: { kind: 'distance', side: 'b', from: [1.5, 2.5, 3.5], toward: [0, 0, -1] } }],
    fits: [{ feature: 'spigot', nominalMm: 30, aTolMm: [0.01, 0.02], bTolMm: [-0.01, 0], hole: 'a', measure: { kind: 'diameter', at: [4.5, 5.5, 6.5] } }],
    holes: [{ name: 'M4 screws', count: 6, aDiameterMm: 3.375, bDiameterMm: 4.625, positionTolMm: 0.35, diameterTolMm: 0.0625, screwMm: 4.0625, screwInto: 'a', heads: [{ side: 'b', diameterMm: 7.25, heightMm: 4.75 }] }],
    overlap: { maxDepthMm: 0.45, why: 'Drawn without a thread' }, planned: 'The rim gets wider',
    design: 'Agreed on the bench.\nSecond line.'.replace('\n', ' '),
  }));
});

test('the values of the model stand beside those of the card', () => {
  const c = card({ holes: [] });
  const entry = normaliseCard({ card: c, state: 'draft', hash: 'x', errors: [] });
  const row = { what: 'shared', name: 'Face <b>', card: '11.45 mm', model: '9.87 mm', status: 'fail', words: ['the card says 11.45 mm and the model has 9.87 mm'], a: 'base', b: 'lid' };
  const joint = { status: 'ok', data: { rows: [row] } };
  const html = renderCard(entry, { open: true, joint });
  assert.match(plain(html), /Card and model The card says that no holes have to line up\. What Card Model Result Face &lt;b&gt; the card says 11\.45 mm and the model has 9\.87 mm 11\.45 mm 9\.87 mm Does not agree/);
  assert.match(describeAction('approve', { entry, joint }).points.join(' '), /1 value on the card does not agree with the model: Face <b>\. A trial that changes these parts has to bring them together/);
  assert.match(view(card()), /does not say which holes must line up, so that is not checked/);
});

test('a field that no card has is refused at every level, and so is an invisible character', async () => {
  const at = (path, value) => {
    const c = structuredClone(path.startsWith('m:') ? card({ appliesTo: [{ a: 'x', b: 'y', mirror: null, section: { origin: [0, 0, 0], normal: [0, 0, 1] } }], shared: [{ name: 'n', value: 1, unit: 'mm', owner: 'a' }] }) : electrical);
    const keys = path.slice(2).split('.').filter(Boolean);
    const last = keys.pop();
    keys.reduce((o, k) => o[k], c)[last] = value;
    return validateCard(c).errors.join('\n');
  };
  for (const path of ['m:reviewerNote', 'm:a.note', 'm:section.note', 'm:locating.0.note', 'm:loads.0.note', 'm:fits.0.note', 'm:shared.0.note', 'm:appliesTo.0.note', 'm:appliesTo.0.section.note', 'm:pins', 'm:a.connector',
    'e:note', 'e:b.note', 'e:a.connector.note', 'e:a.cable.note', 'e:b.terminals.0.note', 'e:pins.0.note', 'e:fits', 'e:appliesTo.0.section']) {
    assert.match(at(path, 'agreed by phone'), /is not a field of a card\. Remove it, or put it in "design"/, path);
  }
  assert.match(at('m:title', 'Lid \u202Eesab no'), /title has the invisible character U\+202E/);
  assert.match(at('e:design', { note: { deep: 'a\u200Bb' } }), /design\.note\.deep has the invisible character U\+200B/);
  assert.equal(at('e:design', { anything: [1, { goes: null }] }), '');

  const dir = new URL('../docs/examples/design/cards/', import.meta.url);
  for (const name of await readdir(dir)) shownWhole(JSON.parse(await readFile(new URL(name, dir), 'utf8')));
  const guide = await readFile(new URL('../docs/design-review-for-agents.md', import.meta.url), 'utf8');
  const skill = await readFile(new URL('../skills/interface-first/SKILL.md', import.meta.url), 'utf8');
  const named = [...guide.split('## 6.')[1].split('## 7.')[0].matchAll(/^\| `(\w+)` \|/gm), ...skill.split('## Step 3')[1].split('## Step 4')[0].matchAll(/^- \[ \] ((?:`[\w.]+`(?:, | and )?)+)/gm)]
    .flatMap((m) => m[1].replaceAll('`', '').split(/, | and /)).map((name) => name.split('.').pop()).filter(Boolean);
  assert.ok(named.length > 20, named.join());
  const known = JSON.stringify([electrical, card({ appliesTo: [], shared: [{ measure: 0 }], holes: [], overlap: 0, planned: '' })]);
  assert.deepEqual(named.filter((name) => !known.includes(`"${name}":`)), [], 'the guide and the skill name only fields that a card has');
});

test('text that turns the reading direction is shown as its code', () => {
  assert.match(view(card({ title: 'Lid \u202Edetpecca' })), /Lid \[U\+202E\]detpecca/);
});

const summary = {
  sha256: 'a'.repeat(64),
  parts: {
    deleted: [{ part: 'guard', model: 'mesh' }], added: [{ part: 'extra', model: 'mesh' }],
    changed: [{ part: 'knob', kind: 'coarser', words: ['other triangles'], holes: null }, { part: 'lid', kind: 'changed', words: ['it is 40 × 40 × 4 mm, it was 40 × 40 × 5 mm', '1 round hole, it had 5'], holes: { before: 5, after: 1 } }],
    same: [{ part: 'cap' }], material: [{ part: 'lid', before: '6061-T6', after: null }],
  },
  models: { added: ['aa/assembly'], removed: [] },
  metrics: [{ name: 'lid.volumeMm3', unit: 'mm3', before: 8000, after: 6400, reason: null }, { name: 'card.base-lid.gapMm', unit: 'mm', before: 1, after: null, reason: 'lid is gone' }],
  boards: [{ board: 'tiny', state: 'changed', words: ['connector J1 moved'], rules: ['clearance: error, now warning'] }, { board: 'spare', state: 'deleted', words: [] }], files: ['notes.txt'], notes: ['lid has a closed cavity inside'],
  acknowledge: [{ id: 'deleted:guard', kind: 'deleted', name: 'guard', words: 'guard is deleted' }, { id: 'holes:lid', kind: 'holes', name: 'lid', words: 'lid: 1 round hole, it had 5', shown: ['lid'] }, { id: 'new:<b>', kind: 'new', name: '<b>', words: '2 new parts: <b>, pin', items: ['<b>', 'pin'] }],
};

test('the question before a merge lists what changes and has one box for each open point', () => {
  const words = plain(renderChanges(summary));
  for (const part of ['1 part deleted guard guard , with everything', '2 parts changed lid, knob lid : it is 40 × 40 × 4 mm, it was 40 × 40 × 5 mm; 1 round hole, it had 5', '1 board deleted spare', '1 part exported again, proven the same shape cap', 'lid from 6061-T6 to no named material',
    'aa/assembly . Its overlaps are counted too', 'lid: volume from 8000 mm3 to 6400 mm3', 'joint base-lid: gap was 1 mm . lid is gone', 'tiny : connector J1 moved; rule clearance: error, now warning', 'notes.txt', 'closed cavity']) {
    assert.ok(words.replace(/ ([.:])/g, '$1').includes(part.replace(/ ([.:])/g, '$1')), `${part}\n${words}`);
  }
  const plan = describeAction('accept', { trial: { id: 't1', title: 'T', score: { commit: 'c', summary } } });
  assert.equal(plan.fields.match(/<input type="checkbox" name="acknowledged" required/g).length, 3);
  assert.ok(plan.fields.indexOf('guard is deleted') < plan.fields.indexOf('lid: 1 round hole'), 'in the order of the server');
  assert.match(plan.fields, /data-picture="lid" data-trial="t1"/);
  assert.match(plan.fields, /<summary>Which 2<\/summary><p>&lt;b&gt;, pin/);
  assert.doesNotMatch(plan.fields, /parts: <b>/);
  const form = new FormData();
  form.append('acknowledged', 'deleted:guard');
  assert.deepEqual(plan.read(form), { id: 't1', commit: 'c', summarySha256: summary.sha256, acknowledged: ['deleted:guard'] });
  assert.match(plain(renderChanges({ parts: {}, metrics: [] })), /No part, measurement or other file changes/);
});

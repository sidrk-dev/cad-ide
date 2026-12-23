import assert from 'node:assert/strict';
import test from 'node:test';
import { validateCard } from '../lib/design/cards.mjs';
import { evaluateChecks } from '../lib/design/checks.mjs';
import { matingMetrics, matingRisks } from '../lib/design/mating.mjs';

const half = (gender, over = {}) => ({ family: 'Oak-4', positions: 2, gender, keying: 'A', ...over });
const pin = (n, net, role, over = {}) => ({ aPin: `${n}`, bPin: `${n}`, net, currentA: 1, ratedA: 5, role, ...(role === 'ground' ? { domain: 'logic' } : {}), ...over });
const power = (net, switchedBy, over = {}) => [
  pin(1, net, 'supply', { switchedBy, ...over }), pin(2, 'GND', 'ground'),
];

/** A lead between two devices. Genders are [device a, lead end a, lead end b, device b]. */
function lead(id, genders, pins, { family = 'Oak-4', positions = pins.length, keying = 'A', voltageV = 24, ...over } = {}) {
  const [da, la, lb, db] = genders.map((g) => half(g, { family, positions, keying }));
  return {
    schema: 1, id, kind: 'electrical', title: id,
    a: { part: `${id}-source`, ref: 'J1', connector: da, cable: la },
    b: { part: `${id}-load`, ref: 'J1', connector: db, cable: lb },
    pins, voltageV, orientation: 'Keyed', ...over,
  };
}
const STRAIGHT = ['pin-header', 'socket', 'socket', 'pin-header'];
const only = (result, n = 1) => {
  assert.equal(result.findings.length, n, JSON.stringify(result, null, 1));
  return result.findings[0];
};

test('connector fields are optional but must be complete and must mate', () => {
  const card = lead('feed', STRAIGHT, power('RAW', null));
  assert.deepEqual(validateCard(card), { ok: true, errors: [] });
  assert.equal(validateCard({ ...card, a: { part: 'x', ref: 'J1' }, b: { part: 'y', ref: 'J1' } }).ok, true, 'old cards stay valid');
  const bad = {
    'a.connector.family': { a: { ...card.a, connector: half('pin-header', { family: '' }) } },
    'a.connector.positions': { a: { ...card.a, connector: half('pin-header', { positions: 0 }) } },
    'a.connector.gender': { a: { ...card.a, connector: half('male') } },
    'a.connector.keying': { a: { ...card.a, connector: half('pin-header', { keying: undefined }) } },
    'a.cable': { a: { ...card.a, cable: 'red lead' } },
    'a.connector and a.cable do not mate': { a: { ...card.a, cable: half('plug') } },
    'a.connector and b.connector do not mate': { a: { ...card.a, cable: undefined }, b: { ...card.b, cable: undefined } },
    'has 1 position': { a: { ...card.a, connector: half('pin-header', { positions: 1 }), cable: half('socket', { positions: 1 }) } },
    'pins[0].role': { pins: power('RAW', null, { role: 'power' }) },
    'pins[0].voltageV': { pins: power('RAW', null, { voltageV: '24' }) },
    'pins[0].switchedBy': { pins: power('RAW', '') },
    interchange: { interchange: '' },
  };
  for (const [text, over] of Object.entries(bad)) {
    const { errors } = validateCard({ ...card, ...over });
    assert.ok(errors.some((e) => e.includes(text)), `${text}: ${errors.join('; ')}`);
  }
});

test('a live supply lead that fits a load lead is found, though no board connector is interchangeable', () => {
  // source -> [lead, socket end] -> switch box -> [lead, plug end] -> heater
  const feed = lead('main-feed', ['pin-header', 'socket', 'socket', 'plug'], power('RAW', null));
  const load = lead('heater', ['socket', 'plug', 'plug', 'socket'], power('HEAT', 'S1'));
  const result = matingRisks([feed, load]);
  const f = result.findings.find((x) => /main-feed" side b.*heater" side a/s.test(x.message));
  assert.ok(f, JSON.stringify(result.findings, null, 1));
  assert.deepEqual([f.severity, f.rule, result.status], ['fail', 'mating.bypass-switch', 'fail']);
  assert.match(f.message, /lead end.*lead end/s);
  assert.match(f.message, /pin 1 \(RAW, 24 V, always live\).*pin 1 \(HEAT, 24 V, switched by S1\)/s);
  assert.deepEqual(f.cardIds, ['main-feed', 'heater']);
  assert.deepEqual(f.contacts[0], [{ cardId: 'main-feed', side: 'b', pin: '1', net: 'RAW' }, { cardId: 'heater', side: 'a', pin: '1', net: 'HEAT' }]);
});

test('two alike connectors on one board with different nets are found', () => {
  const one = lead('fan', STRAIGHT, power('FAN', 'S1'), { voltageV: 12 });
  const two = lead('pump', STRAIGHT, power('PUMP', 'S1'));
  two.a = { ...two.a, part: one.a.part, ref: 'J2' };
  const { findings } = matingRisks([one, two]);
  assert.equal(findings.length, 4, 'each side of one with each side of the other, once');
  assert.ok(findings.every((f) => f.rule === 'mating.supply-to-lower-voltage' && f.severity === 'fail'));
  assert.equal(new Set(findings.map((f) => f.id)).size, 4);
  assert.deepEqual(matingRisks([one, two]).findings.map((f) => f.id), findings.map((f) => f.id), 'ids are stable');
});

test('the worst contact decides the result', () => {
  const pair = (a, b) => only({ findings: matingRisks([
    { ...lead('one', STRAIGHT, a), b: { part: 'p', ref: 'J1', connector: half('plug', { family: 'Elm' }), cable: half('socket', { family: 'Elm' }) } },
    { ...lead('two', STRAIGHT, b), b: { part: 'q', ref: 'J1', connector: half('plug', { family: 'Ash' }), cable: half('socket', { family: 'Ash' }) } },
  ]).findings });
  const gnd = pin(2, 'GND', 'ground');
  const sig = (n, net, over) => pin(n, net, 'signal', over);
  const cases = [
    [[pin(1, 'GND', 'ground'), pin(2, 'V', 'supply', { switchedBy: null })], power('V', null), 'mating.supply-to-ground', 'fail'],
    [power('V', null), power('V5', null, { voltageV: 5 }), 'mating.supply-to-lower-voltage', 'fail'],
    [power('V', null), [sig(1, 'TX'), gnd], 'mating.supply-to-lower-voltage', 'fail'],
    [power('V', null), power('V', 'S1'), 'mating.bypass-switch', 'fail'],
    [[sig(1, 'TX'), sig(2, 'RX')], [sig(1, 'RX'), sig(2, 'TX')], 'mating.signal', 'warn'],
    [[sig(1, 'TX'), gnd], [gnd, sig(2, 'TX')].map((p, i) => ({ ...p, aPin: `${i + 1}`, bPin: `${i + 1}` })), 'mating.signal', 'warn'],
    [power('V', null), power('V', null, { ratedA: 3 }), 'mating.rating', 'warn'],
    [power('V', null), [pin(1, 'NC', 'nc', { currentA: 0 }), gnd], 'mating.open-pin', 'info'],
    [power('V', null), power('W', null), 'mating.undeclared-interchange', 'warn'],
    [power('V', 'S1'), power('W', 'S2'), 'mating.other-switch', 'warn'],
    [[pin(1, 'PACK-', 'ground', { domain: 'pack-negative' }), gnd], [pin(1, 'GND', 'ground', { domain: 'logic' }), gnd], 'mating.joins-grounds', 'fail'],
    [[sig(1, 'TX', { bus: 'one' }), gnd], [sig(1, 'TX', { bus: 'two' }), gnd], 'mating.other-bus', 'warn'],
  ];
  for (const [a, b, rule, severity] of cases) {
    for (const f of [pair(a, b), pair(b, a)]) assert.deepEqual([f.rule, f.severity], [rule, severity], f.message);
  }
});

test('family, positions, keying and gender decide what fits', () => {
  const feed = lead('feed', STRAIGHT, power('RAW', null));
  const other = (over) => matingRisks([feed, lead('load', STRAIGHT, power('LOAD', 'S1'), over)]).findings.length;
  assert.equal(other({ family: 'oak-4 ' }), 4, 'spelling of the family does not hide a match');
  assert.equal(other({ family: 'Elm' }), 0);
  assert.equal(other({ positions: 3 }), 0);
  assert.equal(other({ keying: 'B' }), 0);
  assert.equal(other({ keying: 'none' }), 4, 'an unkeyed half fits a keyed one');
});

test('identical branches need a shared interchange group, and the group excuses nothing else', () => {
  const branch = (id, sw, over) => lead(id, STRAIGHT, power(`${id}_V`, sw), over);
  assert.ok(matingRisks([branch('left', 'S1'), branch('right', 'S1')]).findings.every((f) => f.rule === 'mating.undeclared-interchange'));
  assert.ok(matingRisks([branch('left', 'S1'), branch('right', 'S2')]).findings.every((f) => f.rule === 'mating.other-switch'));
  const grouped = matingRisks([branch('left', 'S1', { interchange: 'lamps' }), branch('right', 'S2', { interchange: 'lamps' })]);
  assert.deepEqual([grouped.status, grouped.findings], ['pass', []]);
  assert.equal(matingRisks([branch('left', 'S1', { interchange: 'lamps' }), branch('right', 'S2', { interchange: 'pumps' })]).findings.length, 4);
  const live = matingRisks([branch('left', 'S1', { interchange: 'lamps' }), branch('right', null, { interchange: 'lamps' })]);
  assert.ok(live.findings.every((f) => f.rule === 'mating.bypass-switch'));
  assert.match(live.findings[0].message, /interchange group "lamps"/);

  const data = (id, prefix, over) => lead(id, STRAIGHT, [
    pin(1, `${prefix}_H`, 'signal', { function: 'BUS_H', bus: 'main' }), pin(2, `${prefix}_L`, 'signal', { function: 'BUS_L', bus: 'main' }),
  ], over);
  assert.deepEqual(matingRisks([data('x', 'L', { interchange: 'bus' }), data('y', 'R', { interchange: 'bus' })]).findings, [], 'function names the role of a signal');
});

// Three wires: two of a data bus and a ground.
const data = (id, ground, { domain, bus, ...over } = {}) => lead(id, STRAIGHT, [
  pin(1, 'CAN_H', 'signal', { bus }), pin(2, 'CAN_L', 'signal', { bus }), pin(3, ground, 'ground', { domain }),
], over);
const GROUP = { interchange: 'data leads' };
const advice = (result) => result.findings.filter((f) => /interchange" group/.test(f.message));

test('grounds that must stay apart are not the same ground', () => {
  for (const over of [{}, GROUP]) {
    const apart = matingRisks([data('pack', 'PACK-', { domain: 'pack-negative', bus: 'b', ...over }), data('host', 'GND', { domain: 'logic', bus: 'b', ...over })]);
    assert.equal(apart.status, 'fail');
    assert.ok(apart.findings.every((f) => f.rule === 'mating.joins-grounds' && f.severity === 'fail'));
    assert.match(apart.findings[0].message, /pin 3 \(PACK-, ground, pack-negative\) meets pin 3 \(GND, ground, logic\)/);
    assert.deepEqual(advice(apart), []);

    for (const domains of [[undefined, undefined], ['pack-negative', undefined], [undefined, 'logic']]) {
      const unknown = matingRisks([data('pack', 'PACK-', { domain: domains[0], bus: 'b', ...over }), data('host', 'GND', { domain: domains[1], bus: 'b', ...over })]);
      assert.equal(unknown.status, 'skipped', JSON.stringify(domains));
      assert.match(unknown.reason, /PACK-.*GND.*domain/);
      assert.deepEqual(unknown.findings, []);
    }
  }
  for (const over of [{}, GROUP]) {
    for (const domain of [undefined, 'logic']) {
      const named = matingRisks([data('x', 'GND', { domain, bus: 'b', ...over }), data('y', 'GND', { bus: 'b', ...over })]);
      assert.deepEqual([named.status, named.findings], ['skipped', []], 'both called GND proves nothing');
      assert.match(named.reason, /GND.*GND.*domain/);
    }
  }
  const agreed = matingRisks([data('x', 'GND_A', { domain: 'logic', bus: 'b', ...GROUP }), data('y', 'GND_B', { domain: 'Logic', bus: 'b', ...GROUP })]);
  assert.deepEqual([agreed.status, agreed.findings], ['pass', []], 'same domain under two names');
});

test('the same signal name on two cards is not the same bus unless the cards say so', () => {
  for (const over of [{}, GROUP]) {
    for (const [x, y] of [[undefined, undefined], ['left', undefined]]) {
      const unknown = matingRisks([data('x', 'GND', { domain: 'logic', bus: x, ...over }), data('y', 'GND', { domain: 'logic', bus: y, ...over })]);
      assert.equal(unknown.status, 'skipped');
      assert.match(unknown.reason, /CAN_H.*which bus/);
      assert.deepEqual(unknown.findings, []);
    }
    const other = matingRisks([data('x', 'GND', { domain: 'logic', bus: 'left', ...over }), data('y', 'GND', { domain: 'logic', bus: 'right', ...over })]);
    assert.ok(other.findings.length && other.findings.every((f) => f.rule === 'mating.other-bus' && f.severity === 'warn'));
    assert.match(other.findings[0].message, /bus left.*bus right/);
    assert.deepEqual(advice(other), []);
  }
  const one = matingRisks([data('x', 'GND', { domain: 'logic', bus: 'main' }), data('y', 'GND', { domain: 'logic', bus: 'main' })]);
  assert.ok(one.findings.every((f) => f.rule === 'mating.undeclared-interchange'));
});

test('only a full match is ever advised to join an interchange group', () => {
  const full = matingRisks([lead('one', STRAIGHT, power('V', 'S1')), lead('two', STRAIGHT, power('V', 'S1'))]);
  assert.equal(advice(full).length, full.findings.length);
  assert.match(full.findings[0].message, /role, voltage, switch, ground domain and bus/);
  const partial = [
    [power('V', 'S1'), power('V', 'S2')], [power('V', 'S1'), power('V', undefined)], [power('V', null), power('V', 'S1')],
    [power('V', 'S1'), power('V', 'S1', { ratedA: 3 })], [power('V', 'S1'), [power('V', 'S1')[0], pin(2, 'GND', 'ground', { domain: undefined })]],
    [power('V', 'S1'), [power('V', 'S1')[0], pin(2, 'NC', 'nc')]],
  ];
  for (const [a, b] of partial) {
    assert.deepEqual(advice(matingRisks([lead('one', STRAIGHT, a), lead('two', STRAIGHT, b)])), [], JSON.stringify(b));
  }
});

/** A lead with one plug end at a and separate terminals at b. */
const split = (id, pins, terminals, over) => {
  const card = lead(id, STRAIGHT, pins, over);
  return { ...card, b: { part: `${id}-studs`, ref: 'F1', terminals } };
};
const STUDS = [{ pins: ['1'], kind: 'ring', size: 'M5' }, { pins: ['2'], kind: 'ring', size: 'M8' }];

test('a lead that splits into terminals is valid, and its plug end is still compared', () => {
  const trunk = split('trunk', power('RAW', null), STUDS);
  assert.deepEqual(validateCard(trunk), { ok: true, errors: [] });
  const alone = matingRisks([trunk]);
  assert.deepEqual([alone.status, alone.findings, alone.skipped], ['pass', [], []]);
  assert.match(alone.notes[0], /"trunk" side b/, 'says what was not compared');

  const result = matingRisks([trunk, lead('heater', STRAIGHT, power('HEAT', 'S1'))]);
  assert.equal(result.status, 'fail');
  assert.equal(result.findings.length, 2);
  assert.ok(result.findings.every((f) => f.rule === 'mating.bypass-switch' && /"trunk" side a/.test(f.message)));

  const noLead = { ...trunk, a: { ...trunk.a, cable: undefined } };
  assert.match(matingRisks([noLead]).reason, /a\.cable/, 'terminals mean there is a lead, so its other end is needed');
  assert.equal(matingRisks([noLead, lead('heater', STRAIGHT, power('HEAT', 'S1'))]).status, 'fail', 'what is known is still compared');
});

test('terminals that could be swapped on one side are pointed out', () => {
  const swap = (terminals, pins = power('RAW', null)) => matingRisks([split('trunk', pins, terminals)]);
  for (const terminals of [
    STUDS.map((s) => ({ ...s, size: 'M5' })), STUDS.map(({ size, ...s }) => s), [STUDS[0], { pins: ['2'], kind: 'Ring' }],
  ]) {
    const f = only(swap(terminals));
    assert.deepEqual([f.rule, f.severity], ['mating.terminal-swap', 'warn']);
    assert.match(f.message, /RAW.*GND/s);
  }
  assert.deepEqual(swap([STUDS[0], { pins: ['2'], kind: 'spade' }]).findings, []);
  const grounds = [pin(1, 'PACK-', 'ground', { domain: undefined }), pin(2, 'GND', 'ground')];
  assert.equal(swap(STUDS.map((s) => ({ ...s, size: 'M5' })), grounds).status, 'skipped', 'unknown grounds stay unknown');
});

test('terminal lists are checked against the pins', () => {
  const card = split('trunk', power('RAW', null), STUDS);
  const bad = {
    'b.terminals must be a non-empty list': [],
    'b.terminals[0].kind': [{ pins: ['1'] }, STUDS[1]],
    'b.terminals[0].pins': [{ pins: [], kind: 'ring' }, STUDS[1]],
    'b.terminals[0] names pin 9': [{ pins: ['9'], kind: 'ring' }, STUDS[0], STUDS[1]],
    'pin 1 is in two terminals': [STUDS[0], STUDS[0], STUDS[1]],
    'pin 2 is in no terminal': [STUDS[0]],
  };
  for (const [message, terminals] of Object.entries(bad)) {
    const { errors } = validateCard({ ...card, b: { ...card.b, terminals } });
    assert.ok(errors.some((e) => e.includes(message)), `${message}: ${errors.join('; ')}`);
  }
  assert.equal(validateCard({ ...card, b: { ...card.b, connector: half('pin-header') } }).ok, false, 'terminals or a connector, not both');
  const pins = power('RAW', null);
  assert.ok(validateCard({ ...card, pins: [{ ...pins[0], domain: 'logic' }, pins[1]] }).errors.some((e) => e.includes('domain')));
  assert.ok(validateCard({ ...card, pins: [pins[0], { ...pins[1], bus: 'main' }] }).errors.some((e) => e.includes('bus')));
});

test('a lead that is not straight is found when it can go in the wrong way round', () => {
  assert.deepEqual(matingRisks([lead('straight', STRAIGHT, power('V', null))]).findings, [], 'a straight lead may be reversed');
  const crossed = lead('crossed', STRAIGHT, [
    { ...pin(1, 'V', 'supply', { switchedBy: null }), bPin: '2' }, { ...pin(2, 'GND', 'ground'), bPin: '1' },
  ]);
  const f = only(matingRisks([crossed]));
  assert.deepEqual([f.rule, f.cardIds], ['mating.supply-to-ground', ['crossed']]);
});

test('stacked boards use their own pin map', () => {
  const stack = (id, pins, over = {}) => ({
    ...lead(id, STRAIGHT, pins, over),
    a: { part: `${id}-lower`, ref: 'J1', connector: half('pin-header') },
    b: { part: `${id}-upper`, ref: 'J1', connector: half('socket') },
  });
  const mirrored = (net) => [
    { ...pin(1, net, 'supply', { switchedBy: null }), bPin: '2' }, { ...pin(2, 'GND', 'ground'), bPin: '1' },
  ];
  const same = matingRisks([stack('p', mirrored('V'), { interchange: 'g' }), stack('q', mirrored('V'), { interchange: 'g' })]);
  assert.deepEqual([same.status, same.findings], ['pass', []], 'mirrored in the same way');
  const f = only(matingRisks([stack('p', mirrored('V')), stack('q', power('V', null))]));
  assert.equal(f.rule, 'mating.supply-to-ground', 'one mirrored, one not');
});

test('missing data is skipped with a reason and never passes', () => {
  const feed = lead('feed', STRAIGHT, power('RAW', null));
  const load = (over, pins = power('LOAD', null)) => ({ ...lead('load', STRAIGHT, pins, { interchange: 'g' }), ...over });
  const cases = {
    'a.connector': [load({ a: { part: 'x', ref: 'J1' } })],
    'b.cable': [load({ b: { ...load().b, cable: undefined } })],
    role: [feed, load({}, [{ ...pin(1, 'LOAD'), role: undefined }, pin(2, 'GND', 'ground')])],
    switchedBy: [feed, load({}, power('LOAD', undefined))],
    'lists 1 of 2 pins': [feed, load({}, power('LOAD', null).slice(0, 1))],
    'not a valid card': [{ ...feed, pins: [] }],
  };
  // the short pin list still needs a two-way connector
  cases['lists 1 of 2 pins'][1].a.connector.positions = cases['lists 1 of 2 pins'][1].a.cable.positions = 2;
  cases['lists 1 of 2 pins'][1].b.connector.positions = cases['lists 1 of 2 pins'][1].b.cable.positions = 2;
  for (const [text, cards] of Object.entries(cases)) {
    const result = matingRisks(cards);
    assert.equal(result.status, 'skipped', `${text}: ${JSON.stringify(result)}`);
    assert.ok(result.skipped.length > 0 && result.skipped.every((s) => s.reason && s.cardIds.length), text);
    assert.ok(result.reason.includes(text), `${text}: ${result.reason}`);
  }
  assert.equal(matingRisks([]).status, 'skipped');
  assert.equal(matingRisks([{ kind: 'mechanical', id: 'm' }]).status, 'skipped', 'no electrical cards');
  assert.equal(matingRisks([feed], [{ cardId: 'broken', message: 'not valid JSON' }]).status, 'skipped', 'unreadable card file');
});

test('an electrical card used for several pairs is not judged as one', () => {
  const card = { ...lead('feed', STRAIGHT, power('RAW', null)), appliesTo: [{ a: 'right-source', b: 'right-load', mirror: 'y' }] };
  const result = matingRisks([card]);
  assert.equal(result.status, 'skipped');
  assert.match(result.reason, /"feed" also stands for right-source and right-load.*own card/);
  assert.equal(matingRisks([card, lead('load', STRAIGHT, power('LOAD', 'S1'))]).status, 'fail', 'its main pair is still compared');
});

test('missing data does not hide a known failure', () => {
  const feed = lead('feed', STRAIGHT, power('RAW', null));
  const load = lead('load', STRAIGHT, [{ ...pin(1, 'X'), role: undefined }, pin(2, 'V', 'supply', { switchedBy: null })]);
  const result = matingRisks([feed, load]);
  assert.equal(result.status, 'fail');
  assert.ok(result.findings.every((f) => f.rule === 'mating.supply-to-ground'));
});

test('the counts work as locked checks', () => {
  const checks = [{ id: 'mating', metric: 'cards.matingFailures', op: '==', limit: 0, unit: 'count', why: 'No plug may fit a harmful mate' }];
  const status = (cards) => evaluateChecks(checks, matingMetrics(matingRisks(cards)))[0].status;
  const feed = lead('feed', STRAIGHT, power('RAW', null));
  assert.equal(status([feed]), 'pass');
  assert.equal(status([feed, lead('load', STRAIGHT, power('LOAD', 'S1'))]), 'fail');
  assert.equal(status([{ ...feed, a: { part: 'x', ref: 'J1' } }]), 'skipped');
  assert.equal(status([feed, lead('load', STRAIGHT, power('LOAD', 'S1')), { ...feed, id: 'bare', a: { part: 'x', ref: 'J1' } }]), 'fail');
});

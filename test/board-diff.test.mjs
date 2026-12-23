// Two versions of a board, and an electrical card against the boards it names.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { checkPins, compareBoards, readBoard } from '../lib/design/board-diff.mjs';
import { validateCard } from '../lib/design/cards.mjs';

const tiny = await readFile(new URL('./fixtures/design/tiny.kicad_pcb', import.meta.url), 'utf8');
const swap = (s) => s.replaceAll('"ONE"', '"@"').replaceAll('"TWO"', '"ONE"').replaceAll('"@"', '"TWO"');
const words = (after, before = tiny) => compareBoards(before, after).words;
const footprint = (ref, at, pads, lib = 'tiny:PART') => `  (footprint "${lib}" (layer "F.Cu") (at ${at}) (property "Reference" "${ref}") ${pads})\n)`;
const withPart = (text) => tiny.trimEnd().replace(/\)$/, text);
const hole = (at, drill = 3.2) => footprint('H1', at, `(pad "" np_thru_hole circle (at 0 0) (size ${drill} ${drill}) (drill ${drill}) (layers "*.Cu"))`, 'MountingHole:MountingHole_3.2mm');

test('outline, connectors, holes and pin nets are compared one by one', () => {
  assert.deepEqual(words(tiny.replace('(end 30 30)', '(end 30 26)').replace('(at 10 10)', '(at 14 10)')).slice(0, 2),
    ['the outline is 30 × 26 mm, it was 30 × 30 mm', 'connector J1 moved from (10, 10) to (14, 10)']);
  const nets = compareBoards(tiny, swap(tiny));
  assert.deepEqual([nets.nets, nets.fits], [true, false]);
  assert.equal(nets.words[0], 'J1 pin 1 is on TWO, it was on ONE, pin 2 is on ONE, it was on TWO');
  assert.deepEqual(words(withPart(hole('5 5')))[0], 'mounting hole H1 is new');
  assert.deepEqual(words(withPart(hole('5 5.5', 2.7)), withPart(hole('5 5'))), ['mounting hole H1 moved from (5, 5) to (5, 5.5)', 'mounting hole H1 is 2.7 mm, it was 3.2 mm']);
  assert.deepEqual(words(tiny.replace('(at 10 10)', '(at 10 10 90)').replace('(footprint "tiny:PAD2" (layer "F.Cu")', '(footprint "tiny:PAD2" (layer "B.Cu")')),
    ['connector J1 is on B.Cu, it was on F.Cu', 'connector J1 is turned to 90°, it was 0°']);
});

test('every pin whose net changed is named', () => {
  const plug = (net) => withPart(footprint('J9', '20 20', Array.from({ length: 9 }, (_, i) => `(pad "${i + 1}" smd rect (at ${i} 0) (size 1 1) (layers "F.Cu") (net 1 "${net(i)}"))`).join(' ')));
  const [line] = words(plug((i) => `B${i}`), plug((i) => `A${i}`));
  for (let i = 0; i < 9; i += 1) assert.ok(line.includes(`pin ${i + 1} is on B${i}, it was on A${i}`), line);
});

test('a change that touches none of these is still said', () => {
  assert.match(words(tiny.replace('(start 8 10)', '(start 8 10.5)'))[0], /^tracks, zones, texts or settings differ; outline, holes, connectors and their nets are the same$/);
  assert.deepEqual(words(tiny.replace('(version', '\n(version')), ['only the way that the file is written differs']);
  assert.match(words(withPart(footprint('R7', '20 20', '')))[0], /other parts that are new: R7/);
  assert.match(words('(kicad_pcb')[0], /could not be compared/);
});

test('KiCad 10 writes the net without a number', () => {
  const ten = tiny.replace(/\(net \d "(\w+)"\) \(uuid/g, '(net "$1") (uuid');
  assert.notEqual(ten, tiny);
  assert.deepEqual([...readBoard(ten).parts[0].pins], [['1', 'ONE'], ['2', 'TWO']]);
});

const card = {
  schema: 1, id: 'plug', kind: 'electrical', title: 'Tiny board to sensor', a: { part: 'tiny', ref: 'J1' }, b: { part: 'sensor', ref: 'J1' },
  pins: [{ aPin: '1', bPin: '1', net: 'ONE', currentA: 1, ratedA: 2, role: 'supply', switchedBy: null }, { aPin: 2, bPin: '2', net: 'TWO', currentA: 1, ratedA: 2, role: 'ground', domain: 'logic' }],
  voltageV: 12, orientation: 'Pin 1 at the notch.',
};
test('a card is held against the real nets', () => {
  const boards = (sensor) => (name) => ({ tiny: readBoard(tiny), sensor })[name] ?? null;
  assert.deepEqual(checkPins(card, boards(readBoard(tiny))), { wrong: [], open: [] });
  assert.deepEqual(checkPins(card, boards(readBoard(swap(tiny)))).wrong, ['pin 1 of J1 on sensor is on TWO, and the card says ONE', 'pin 2 of J1 on sensor is on ONE, and the card says TWO']);
  assert.deepEqual(checkPins(card, boards(undefined)), { wrong: [], open: ['sensor is not a board of this project, so the pins of J1 on it were not compared'] });
  assert.deepEqual(checkPins({ ...card, b: { part: 'sensor', ref: 'J9' } }, boards(readBoard(tiny))).wrong, ['board sensor has no connector J9']);
  const own = { ...card, pins: [{ ...card.pins[0], bNet: 'TWO' }, { ...card.pins[1], bNet: 'ONE' }] };
  assert.deepEqual(validateCard(own).errors, [], 'a board may call a net by another name');
  assert.deepEqual(checkPins(own, boards(readBoard(swap(tiny)))).wrong, []);
  const sheet = readBoard(tiny.replaceAll('"ONE"', '"/power/ONE"').replaceAll('"TWO"', '"/TWO"'));
  assert.deepEqual(checkPins(card, boards(sheet)).wrong, [], 'nets of a sheet');
  const free = { ...card, pins: [card.pins[0], { ...card.pins[1], net: 'NC' }] };
  assert.equal(checkPins(free, boards(readBoard(tiny))).wrong.length, 2);
});

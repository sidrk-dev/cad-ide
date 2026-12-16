import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  buildBomIndex,
  describePart,
  extractPartNote,
  summarizeSelection,
  truncateHardwareName,
} from '../public/part-identity.js';
import { parsePaletteQuery } from '../public/command-palette.js';

const SAMPLE_BOM = [
  {
    item: '#8-32 x 1/2" fully threaded socket button head screw',
    qty: 14,
    group: '#8-32 screws',
    parts: ['BridgeBolt0', 'BridgeBolt1', 'RingL00'],
    optional: false,
    note: '12.7 mm under head. Example pack of 25 leaves 11 spare.',
    steps: [],
  },
  {
    item: '#8-32 x 1-1/2" fully threaded socket button head screw',
    qty: 18,
    group: '#8-32 screws',
    parts: ['DrivenBolt0', 'Foot1Bolt', 'Foot2Bolt', 'Foot3Bolt', 'Foot4Bolt', 'lead'],
    optional: false,
    note: '38.1 mm under head. Example pack of 25 leaves 7 spare. Trim to 19.05 mm under head for Foot1Bolt, Foot2Bolt, Foot3Bolt, Foot4Bolt.',
    steps: [],
  },
  {
    item: '#8-32 regular nylon-insert lock nut',
    qty: 133,
    group: 'Nuts, washers and posts',
    parts: ['J1Nut00', 'Foot1BoltNut'],
    optional: false,
    note: 'Check nylon lock engagement on Foot1BoltNut. Do not reuse worn nuts.',
    steps: [],
  },
  {
    item: 'IM6014 actuator',
    qty: 5,
    group: 'Motors and electronics',
    parts: ['Ehousing', 'EmovingFace', 'J1elbowCan', 'J1elbowFace', 'housing', 'movingFace'],
    optional: false,
    note: 'Quantity counts complete assemblies.',
    steps: [],
  },
  {
    item: 'D2 UHMWPE elbow line',
    qty: 1,
    group: 'Tubes, cord and grip',
    parts: [],
    optional: false,
    note: 'Count in lines.',
    steps: [],
  },
];

test('buildBomIndex maps part names to { line, indexInLine, countInLine } and handles edge cases', () => {
  const index = buildBomIndex(SAMPLE_BOM);
  assert.ok(index instanceof Map);

  const foot = index.get('Foot1Bolt');
  assert.equal(foot.line.item, '#8-32 x 1-1/2" fully threaded socket button head screw');
  assert.equal(foot.indexInLine, 1);
  assert.equal(foot.countInLine, 6);

  const nut = index.get('Foot1BoltNut');
  assert.equal(nut.line.item, '#8-32 regular nylon-insert lock nut');
  assert.equal(nut.indexInLine, 1);
  assert.equal(nut.countInLine, 2);

  assert.equal(index.get('NonExistent'), undefined);

  // Empty / null / duplicate part name handling
  assert.equal(buildBomIndex(null).size, 0);
  assert.equal(buildBomIndex([]).size, 0);
  const dup = buildBomIndex([
    { item: 'First', qty: 1, group: 'A', parts: ['P1'], note: '' },
    { item: 'Second', qty: 1, group: 'B', parts: ['P1', 'P2'], note: '' },
  ]);
  assert.equal(dup.get('P1').line.item, 'First');
  assert.equal(dup.get('P2').line.item, 'Second');
});

test('extractPartNote extracts only matching whole-name sentences and preserves decimals', () => {
  const screwNote =
    '38.1 mm under head. Example pack of 25 leaves 7 spare. Trim to 19.05 mm under head for Foot1Bolt, Foot2Bolt, Foot3Bolt, Foot4Bolt.';

  assert.equal(
    extractPartNote(screwNote, 'Foot1Bolt'),
    'Trim to 19.05 mm under head for Foot1Bolt, Foot2Bolt, Foot3Bolt, Foot4Bolt.',
  );
  assert.equal(
    extractPartNote(screwNote, 'Foot4Bolt'),
    'Trim to 19.05 mm under head for Foot1Bolt, Foot2Bolt, Foot3Bolt, Foot4Bolt.',
  );
  assert.equal(extractPartNote(screwNote, 'DrivenBolt0'), null);

  // Whole-name boundary: Foot1Bolt must NEVER match Foot1BoltNut or Foot1Bolt0 or MyFoot1Bolt
  const nutNote = 'Check nylon lock engagement on Foot1BoltNut, Foot1Bolt0, MyFoot1Bolt, Foot1Bolt_2, Foot1Bolt-a.';
  assert.equal(extractPartNote(nutNote, 'Foot1Bolt'), null);
  assert.equal(extractPartNote(nutNote, 'Foot1BoltNut'), nutNote);

  // Foot1BoltNut must not match the screw note naming Foot1Bolt
  assert.equal(extractPartNote(screwNote, 'Foot1BoltNut'), null);

  // Multiple matching sentences joined by a space
  const multiNote = 'File flat on YawPin before assembly. Unrelated sentence. Lubricate YawPin lightly.';
  assert.equal(
    extractPartNote(multiNote, 'YawPin'),
    'File flat on YawPin before assembly. Lubricate YawPin lightly.',
  );

  assert.equal(extractPartNote('', 'Foot1Bolt'), null);
  assert.equal(extractPartNote(screwNote, ''), null);
});

test('describePart classifies hardware, printed, unlisted-hardware, and unknown parts with measured dims', () => {
  const index = buildBomIndex(SAMPLE_BOM);

  // 1. Hardware part with partNote
  const foot = describePart(
    { name: 'Foot1Bolt', materialCode: 'M', printable: false },
    index,
    { x: 7.94, y: 7.94, z: 21.34 },
  );
  assert.equal(foot.kind, 'hardware');
  assert.equal(foot.title, '#8-32 x 1-1/2" fully threaded socket button head screw');
  assert.equal(foot.category, '#8-32 screws');
  assert.equal(foot.countInBuild, 18);
  assert.equal(foot.position, 2);
  assert.equal(foot.partNote, 'Trim to 19.05 mm under head for Foot1Bolt, Foot2Bolt, Foot3Bolt, Foot4Bolt.');
  assert.deepEqual(foot.siblings, ['DrivenBolt0', 'Foot1Bolt', 'Foot2Bolt', 'Foot3Bolt', 'Foot4Bolt', 'lead']);
  assert.equal(foot.measured.longest, 21.3);
  assert.deepEqual(foot.measured.other, [7.9, 7.9]);
  assert.equal(foot.measured.label, `modelled size ≈ ${foot.measured.dimsText}`);

  // 2. Multi-mesh hardware assembly (qty 5, 6 parts in sample -> never says "6 of 5")
  const motor = describePart(
    { meta: { name: 'movingFace', materialCode: 'M', printable: false }, size: { x: 60, y: 60, z: 14.2 } },
    index,
  );
  assert.equal(motor.kind, 'hardware');
  assert.equal(motor.countInBuild, 5);
  assert.equal(motor.position, 6);
  assert.equal(motor.countInLine, 6);
  assert.match(motor.buildCountLabel, /mesh 6 of 6.*5 in this build/);
  assert.equal(motor.measured.label, `modelled size ≈ ${motor.measured.dimsText}`);

  // 3. Printed parts (B, W, P, or printable=true — including unprinted plastic parts not in print plan yet)
  const s25 = describePart({ name: 's25', materialCode: 'B', printable: true }, index, [179.28, 161.63, 83.0]);
  assert.equal(s25.kind, 'printed');
  assert.equal(s25.printable, true);
  assert.equal(s25.measured.label, `modelled size ≈ ${s25.measured.dimsText}`);

  const wristCarrier = describePart({ name: 'WristCarrier', materialCode: 'W', printable: false }, index);
  assert.equal(wristCarrier.kind, 'printed');
  assert.equal(wristCarrier.printable, false);

  const pPart = describePart({ name: 'SomePart', materialCode: 'P', printable: false }, index);
  assert.equal(pPart.kind, 'printed');

  const printableOnly = describePart({ name: 'CustomBracket', materialCode: null, printable: true }, index);
  assert.equal(printableOnly.kind, 'printed');

  // 4. Unlisted hardware (M or C materialCode not in BOM)
  const unlistedMetal = describePart(
    { name: 'MysteryPin', materialCode: 'M', printable: false },
    index,
    { x: 8.0, y: 8.0, z: 45.24 },
  );
  assert.equal(unlistedMetal.kind, 'unlisted-hardware');
  assert.equal(unlistedMetal.title, null);
  assert.equal(unlistedMetal.measured.label, `modelled size ≈ ${unlistedMetal.measured.dimsText}`);
  assert.deepEqual(unlistedMetal.measured.other, [8, 8]);

  const unlistedCarbon = describePart({ name: 'SpareTube', materialCode: 'C', printable: false }, index);
  assert.equal(unlistedCarbon.kind, 'unlisted-hardware');
  assert.equal(unlistedCarbon.measured, null);

  // 5. Unknown part (e.g. dropped STL with no BOM and no materialCode)
  const unknown = describePart({ name: 'dropped_mesh', materialCode: null, printable: false }, new Map());
  assert.equal(unknown.kind, 'unknown');
  assert.equal(unknown.title, null);
});

test('summarizeSelection and truncateHardwareName format multi-selection and short pills cleanly', () => {
  const index = buildBomIndex(SAMPLE_BOM);
  const summary = summarizeSelection(
    [
      { name: 'BridgeBolt0', materialCode: 'M' },
      { name: 'BridgeBolt1', materialCode: 'M' },
      { name: 'J1Nut00', materialCode: 'M' },
    ],
    index,
  );
  assert.equal(summary.total, 3);
  assert.equal(summary.singleHardwareLine, null);
  assert.equal(
    summary.summaryText,
    '3 parts: 2× #8-32 x 1/2" fully threaded socket button head screw, 1× #8-32 regular nylon-insert lock nut',
  );

  const sameHw = summarizeSelection(
    [
      { name: 'BridgeBolt0', materialCode: 'M' },
      { name: 'BridgeBolt1', materialCode: 'M' },
    ],
    index,
  );
  assert.equal(sameHw.singleHardwareLine.item, '#8-32 x 1/2" fully threaded socket button head screw');

  const short = truncateHardwareName('608 bearing 8 x 22 x 7 mm', 50);
  assert.equal(short, '608 bearing 8 x 22 x 7 mm');
  const truncated = truncateHardwareName('#8-32 x 2-1/2" fully threaded socket button head screw', 50);
  assert.ok(truncated.length <= 50, `expected <= 50 chars, got ${truncated.length}: ${truncated}`);
  assert.ok(truncated.endsWith('…'));
});

test('command palette $ prefix maps to hardware-only mode', () => {
  assert.deepEqual(parsePaletteQuery('$ threaded rod'), {
    prefix: '$',
    mode: 'hardware',
    providers: ['hardware'],
    query: 'threaded rod',
  });
  assert.deepEqual(parsePaletteQuery('$608'), {
    prefix: '$',
    mode: 'hardware',
    providers: ['hardware'],
    query: '608',
  });
});

test('real R8/BOM_hardware.json maps key example parts accurately when present', () => {
  const bomPath = path.resolve(import.meta.dirname, '../../R8/BOM_hardware.json');
  if (!fs.existsSync(bomPath)) return;
  const bom = JSON.parse(fs.readFileSync(bomPath, 'utf8'));
  const index = buildBomIndex(bom.lines);

  const j1 = describePart({ name: 'J1Bolt00', materialCode: 'M' }, index);
  assert.equal(j1.kind, 'hardware');
  assert.equal(j1.title, '#8-32 x 2-1/2" fully threaded socket button head screw');
  const schedule = fs.readFileSync(path.join(path.dirname(bomPath), 'Screw_schedule.csv'), 'utf8');
  assert.equal(j1.countInBuild, schedule.split(/\r?\n/).filter(line => line.includes(',#8-32,') && line.includes(',63.5,')).length);
  assert.equal(j1.partNote, null);

  const stud = describePart({ name: 'ProximalStud0', materialCode: 'M' }, index);
  assert.equal(stud.kind, 'hardware');
  const rods = fs.readFileSync(path.join(path.dirname(bomPath), 'Stud_schedule.csv'), 'utf8')
    .trim().split(/\r?\n/).slice(1).map(row => row.split(','));
  const [, thread, , length] = rods.find(([part]) => part === 'ProximalStud0');
  assert.ok(Number(length) > 0);
  assert.equal(stud.title, `${thread} threaded rod, cut to ${length} mm`);
  assert.equal(stud.countInBuild, rods.filter(([,t,,cut]) => t === thread && length === cut).length);

  const foot = describePart({ name: 'Foot1Bolt', materialCode: 'M' }, index);
  assert.equal(foot.kind, 'hardware');
  assert.equal(foot.partNote, 'Trim to 19.05 mm under head for Foot1Bolt, Foot2Bolt, Foot3Bolt, Foot4Bolt.');

  const footNut = describePart({ name: 'Foot1BoltNut', materialCode: 'M' }, index);
  assert.equal(footNut.kind, 'hardware');
  assert.equal(footNut.title, '#8-32 regular nylon-insert lock nut');
  assert.equal(footNut.partNote, null);

  const bearing = describePart({ name: 'DistalPass0Roll0608', materialCode: 'M' }, index);
  assert.equal(bearing.kind, 'hardware');
  assert.equal(bearing.title, '608 bearing 8 x 22 x 7 mm');
  assert.equal(bearing.countInBuild, 31);
  const pulley = describePart({ name: 'DistalDrive0Roll0688', materialCode: 'M' }, index);
  const bearings = fs.readFileSync(path.join(path.dirname(bomPath), 'parts.txt'), 'utf8')
    .trim().split(/\r?\n/).filter(row => /Roll\d+688 M$/.test(row));
  assert.match(pulley.title, /^688ZZ bearing 8 x 16 x 5 mm/);
  assert.ok(bearings.some(row => row.includes('Pass')));
  assert.ok(bearings.some(row => row.includes('Drive')));
  assert.equal(pulley.countInBuild, bearings.length);
  const centre = describePart({ name: 'XBraceBolt0', materialCode: 'M' }, index);
  assert.equal(centre.title, '#8-32 x 1-1/2" fully threaded socket button head screw');
});

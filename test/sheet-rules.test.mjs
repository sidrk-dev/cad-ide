import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { evaluateSheetRules, findShopRow, loadShop } from '../lib/sheet-rules.mjs';
import { shopStatus } from '../public/flat-view.js';

const shop = loadShop(null, 'sendcutsend');
const T = 2.286;
const R = 0.8128;
const K = 0.37;
const BA = (Math.PI / 2) * (R + K * T);

// A straight channel lying flat: flange `lo`, base, flange `hi`. Lengths are
// the flat walls between tangent lines, which is what publish() writes.
function channel({ lo = 20, base = 60, hi = 20, length = 100, holes = [], cutouts = [], ...rest } = {}) {
  const y1 = lo + BA / 2;
  const y2 = lo + BA + base + BA / 2;
  const height = lo + BA + base + BA + hi;
  const bend = (id, y) => ({ id, line: [[0, y], [length, y]], angleDeg: 90, insideRadiusMm: R, up: true });
  return {
    schema: 1, name: 'channel', material: '5052-H32', thicknessMm: T, bendRadiusMm: R, kFactor: K,
    flat: {
      widthMm: length, heightMm: height,
      outline: [[0, 0], [length, 0], [length, height], [0, height]],
      cutouts, holes,
      bends: [bend('b1', y1), bend('b2', y2)],
      flanges: [{ id: 'f1', lengthMm: lo, bendId: 'b1' }, { id: 'f2', lengthMm: hi, bendId: 'b2' }],
    },
    ...rest,
  };
}
const Y1 = 20 + BA / 2;
const plate = (over = {}) => ({
  schema: 1, name: 'plate', material: '5052-H32', thicknessMm: T, bendRadiusMm: null, kFactor: null,
  flat: { widthMm: 50, heightMm: 30, outline: [[0, 0], [50, 0], [50, 30], [0, 30]], cutouts: [], holes: [{ id: 'h1', x: 10, y: 10, diaMm: 5 }], bends: [], flanges: [] },
  ...over,
});
const fails = (result) => result.findings.filter((f) => f.severity === 'fail');
const holeAt = (edgeGap, dia = 5.5) => [{ id: 'h1', x: 50, y: Y1 + edgeGap + dia / 2, diaMm: dia }];

test('built-in table holds the published 5052-H32 0.090 in row and cites its source', () => {
  const row = findShopRow(shop, '5052-H32', T).row;
  assert.deepEqual(
    [row.kFactor, row.bendRadiusIn, row.dieIn, row.minFlangeIn, row.minHoleIn],
    [0.37, 0.032, 0.472, 0.254, 0.018],
  );
  assert.equal(shop.source, 'https://app.sendcutsend.com/materials');
  assert.match(shop.readOn, /^\d{4}-\d\d-\d\d$/);
  assert.equal(shop.rows.length, 50);
  for (const r of shop.rows) {
    for (const key of ['thicknessIn', 'kFactor', 'bendRadiusIn', 'dieIn', 'minFlangeIn', 'minHoleIn']) {
      assert.ok(Number.isFinite(r[key]) && r[key] > 0, `${r.sku} ${key}`);
    }
  }
  for (const rule of Object.values(shop.rules)) assert.match(rule.source, /^https:\/\/([a-z]+\.)?sendcutsend\.com\//);
});

test('a hole edge 1.95 mm from a bend gives one fail with the half-die limit', () => {
  const result = evaluateSheetRules(channel({ holes: holeAt(1.95) }), shop);
  assert.equal(result.status, 'fail');
  assert.equal(result.findings.length, 1);
  const [f] = result.findings;
  assert.equal(f.severity, 'fail');
  assert.equal(f.rule, 'hole-to-bend');
  assert.ok(Math.abs(f.limit - 5.99) < 0.006);
  assert.ok(Math.abs(f.measured - 1.95) < 0.001);
  assert.equal(f.unit, 'mm');
  assert.deepEqual(f.partIds, ['channel']);
  assert.ok(Math.abs(f.at[0] - 50) < 1e-9);
  assert.match(f.source, /sendcutsend\.com/);
});

test('a hole edge 6.1 mm from the bend passes', () => {
  assert.deepEqual(evaluateSheetRules(channel({ holes: holeAt(6.1) }), shop), { status: 'pass', findings: [], reason: null });
});

test('a hole past the end of a short bend is measured to the end of the bend', () => {
  const sheet = channel({ holes: [{ id: 'h', x: 80, y: Y1, diaMm: 5 }] });
  sheet.flat.bends[0].line = [[0, Y1], [70, Y1]];
  assert.equal(evaluateSheetRules(sheet, shop).status, 'pass');
  sheet.flat.holes[0].x = 75;
  assert.equal(evaluateSheetRules(sheet, shop).findings[0].measured, 2.5);
});

test('a flange is measured from the bend line, as the shop measures it', () => {
  // The published minimum is 0.254 in = 6.4516 mm, bend line to free edge.
  const short = evaluateSheetRules(channel({ lo: 6.44 - BA / 2 }), shop);
  assert.equal(short.status, 'fail');
  assert.equal(fails(short).length, 1);
  assert.equal(fails(short)[0].rule, 'min-flange');
  assert.ok(Math.abs(fails(short)[0].measured - 6.44) < 1e-3);
  assert.ok(Math.abs(fails(short)[0].limit - 6.452) < 1e-3);
  assert.equal(evaluateSheetRules(channel({ lo: 6.46 - BA / 2 }), shop).status, 'pass');
});

test('a flange short over part of the bend is judged by the share that is long enough', () => {
  const part = (short, over = {}) => {
    const sheet = channel();
    const lengthsMm = Array.from({ length: 100 }, (_, i) => (i < short ? 3 : 20));
    Object.assign(sheet.flat.flanges[0], { minLengthMm: 3, lengthsMm }, over);
    return evaluateSheetRules(sheet, shop);
  };
  // SendCutSend: at least about 50-60 % of the bend must meet the minimum.
  const most = part(51);
  assert.equal(most.status, 'fail');
  assert.equal(fails(most)[0].rule, 'min-flange');
  assert.match(fails(most)[0].message, /49 %/);
  assert.match(fails(most)[0].source, /sendcutsend\.com/);
  assert.ok(Math.abs(fails(most)[0].measured - (3 + BA / 2)) < 1e-3);
  for (const short of [1, 30, 50]) {
    const some = part(short);
    assert.equal(some.status, 'check', 'a warning does not read as ready to cut');
    assert.deepEqual(some.findings.map((f) => [f.rule, f.severity]), [['flange-support', 'warn']]);
    assert.match(some.findings[0].message, /relief/);
  }
  assert.deepEqual(part(0, { minLengthMm: 20, lengthsMm: undefined }).findings, []);
  // Short somewhere, but the sheet does not say over how much: not judged.
  assert.equal(part(0, { lengthsMm: undefined }).status, 'skipped');
  for (const over of [{ minLengthMm: NaN }, { minLengthMm: -1 }, { lengthsMm: [] }, { lengthsMm: [20, null] }]) {
    assert.equal(part(10, over).status, 'skipped', JSON.stringify(over));
  }
});

test('a channel base under twice the flange fails', () => {
  const bad = evaluateSheetRules(channel({ lo: 20, base: 39, hi: 12 }), shop);
  assert.deepEqual(fails(bad).map((f) => f.rule), ['channel-base']);
  assert.equal(evaluateSheetRules(channel({ lo: 20, base: 41, hi: 12 }), shop).status, 'pass');
});

test('opposite bends are not a channel; shallow ones only warn', () => {
  const zed = channel({ lo: 20, base: 25, hi: 20 });
  zed.flat.bends[1].up = false;
  assert.equal(evaluateSheetRules(zed, shop).status, 'pass');
  const shallow = channel({ lo: 20, base: 25, hi: 20 });
  for (const b of shallow.flat.bends) b.angleDeg = 30;
  const result = evaluateSheetRules(shallow, shop);
  assert.equal(result.status, 'check');
  assert.equal(evaluateSheetRules(shallow, shop, { warningsBlock: true }).status, 'fail', 'the project decides that warnings block');
  assert.deepEqual(result.findings.map((f) => [f.rule, f.severity]), [['channel-base', 'warn']]);
});

test('unfoldable: false fails with its reason', () => {
  const result = evaluateSheetRules({ schema: 1, name: 'lump', unfoldable: false, reason: 'sharp corner at x = 3' }, shop);
  assert.equal(result.status, 'fail');
  assert.match(fails(result)[0].message, /sharp corner at x = 3/);
});

test('unknown material or thickness is skipped with a reason, never passed', () => {
  for (const over of [{ material: '6061-T6' }, { material: null }, { thicknessMm: 2.0 }, { material: '2024-T3', thicknessMm: 0.635 }]) {
    const result = evaluateSheetRules(plate(over), shop);
    assert.equal(result.status, 'skipped', JSON.stringify(over));
    assert.ok(result.reason);
  }
  assert.match(evaluateSheetRules(plate({ thicknessMm: 2.0 }), shop).reason, /2\.286/);
});

test('missing or non-finite sheet data is skipped, never passed', () => {
  assert.equal(evaluateSheetRules(null, shop).status, 'skipped');
  assert.equal(evaluateSheetRules(plate({ flat: undefined }), shop).status, 'skipped');
  assert.equal(evaluateSheetRules(channel({ holes: [{ id: 'h', x: NaN, y: 1, diaMm: 3 }] }), shop).status, 'skipped');
  const noFlanges = channel();
  noFlanges.flat.flanges = [];
  assert.equal(evaluateSheetRules(noFlanges, shop).status, 'skipped');
  const noHoles = channel();
  delete noHoles.flat.holes;
  assert.equal(evaluateSheetRules(noHoles, shop).status, 'skipped');
  const orphan = channel();
  orphan.flat.flanges[0].bendId = 'b9';
  assert.equal(evaluateSheetRules(orphan, shop).status, 'skipped');
});

test('a shop row without a value skips that rule but keeps other failures', () => {
  const partial = { ...shop, rows: [{ material: '5052-H32', thicknessIn: 0.09, kFactor: K, bendRadiusIn: 0.032, minFlangeIn: 0.254, minHoleIn: 0.018 }] };
  assert.equal(evaluateSheetRules(channel(), partial).status, 'skipped');
  assert.match(evaluateSheetRules(channel(), partial).reason, /dieIn/);
  assert.equal(evaluateSheetRules(channel({ lo: 2 }), partial).status, 'fail');
});

test('a flat plate passes, and a hole under the catalog minimum fails', () => {
  assert.equal(evaluateSheetRules(plate(), shop).status, 'pass');
  const tiny = plate();
  tiny.flat.holes[0].diaMm = 0.4;
  assert.deepEqual(fails(evaluateSheetRules(tiny, shop)).map((f) => f.rule), ['min-hole']);
  tiny.flat.holes[0].diaMm = 0.8; // over the catalog value, under half the thickness
  const warned = evaluateSheetRules(tiny, shop);
  assert.equal(warned.status, 'check');
  assert.equal(shopStatus(warned).label, 'Check with the shop');
  assert.deepEqual(warned.findings.map((f) => [f.rule, f.severity]), [['hole-to-thickness', 'warn']]);
});

test('a flat developed with the wrong radius, K factor or angle fails', () => {
  assert.ok(fails(evaluateSheetRules(channel({ kFactor: 0.5 }), shop)).some((f) => f.rule === 'k-factor'));
  const radius = channel();
  radius.flat.bends[0].insideRadiusMm = 2.286;
  assert.deepEqual(fails(evaluateSheetRules(radius, shop)).map((f) => f.rule), ['bend-radius']);
  const sharp = channel();
  sharp.flat.bends[0].angleDeg = 140;
  assert.ok(fails(evaluateSheetRules(sharp, shop)).some((f) => f.rule === 'bend-angle'));
});

test('cutouts near a bend fail; a relief at the bend end only warns; a cutout that splits a bend fails', () => {
  const square = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
  const near = evaluateSheetRules(channel({ cutouts: [square(40, Y1 + 3, 60, Y1 + 20)] }), shop);
  assert.deepEqual(fails(near).map((f) => f.rule), ['hole-to-bend']);
  assert.ok(Math.abs(fails(near)[0].measured - 3) < 1e-6);
  assert.equal(evaluateSheetRules(channel({ cutouts: [square(40, Y1 + 6.1, 60, Y1 + 20)] }), shop).status, 'pass');

  const relief = channel({ cutouts: [square(70, Y1 - 4, 74, Y1 + 4)] });
  relief.flat.bends[0].line = [[0, Y1], [70, Y1]];
  const reliefResult = evaluateSheetRules(relief, shop);
  assert.equal(reliefResult.status, 'check');
  assert.deepEqual(reliefResult.findings.map((f) => f.severity), ['warn']);

  const split = channel({ cutouts: [square(40, Y1 - 4, 60, Y1 + 4)] });
  split.flat.bends[0].line = [[0, Y1], [40, Y1]];
  split.flat.bends.push({ ...split.flat.bends[0], id: 'b3', line: [[60, Y1], [100, Y1]] });
  split.flat.flanges.push({ id: 'f3', lengthMm: 20, bendId: 'b3' });
  assert.equal(evaluateSheetRules(split, shop).status, 'fail');
});

test('a round hole listed as both hole and cutout is reported once', () => {
  const [h] = holeAt(1.95);
  const loop = Array.from({ length: 48 }, (_, i) => {
    const a = (i / 48) * 2 * Math.PI;
    return [h.x + (h.diaMm / 2) * Math.cos(a), h.y + (h.diaMm / 2) * Math.sin(a)];
  });
  assert.equal(evaluateSheetRules(channel({ holes: [h], cutouts: [loop] }), shop).findings.length, 1);
});

test('an outline notch over the die warns', () => {
  const sheet = channel();
  sheet.flat.outline.splice(1, 0, [40, 0], [40, 18], [60, 18], [60, 0]);
  const result = evaluateSheetRules(sheet, shop);
  assert.deepEqual(result.findings.map((f) => [f.rule, f.severity]), [['edge-near-bend', 'warn']]);
});

test('a project shop file overrides the built-in, and a broken one is an error', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cad-ide-shop-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.equal(loadShop(root, 'sendcutsend').rows.length, 50);
  await mkdir(join(root, 'design', 'shops'), { recursive: true });
  const file = join(root, 'design', 'shops', 'sendcutsend.json');
  const row = { material: '5052-H32', thicknessIn: 0.09, kFactor: 0.37, bendRadiusIn: 0.032, dieIn: 1, minFlangeIn: 0.254, minHoleIn: 0.018 };
  await writeFile(file, JSON.stringify({ id: 'sendcutsend', source: 'phone call', readOn: '2026-01-02', rows: [row] }));
  const mine = loadShop(root, 'sendcutsend');
  assert.equal(mine.source, 'phone call');
  // No rules of its own: the published general rules apply, with their own source.
  const [f] = fails(evaluateSheetRules(channel({ holes: holeAt(8) }), mine));
  assert.ok(Math.abs(f.limit - 12.7) < 1e-9);

  await writeFile(file, '{ "rows": [');
  assert.throws(() => loadShop(root, 'sendcutsend'), /design\/shops\/sendcutsend\.json/);
  await writeFile(file, JSON.stringify({ id: 'sendcutsend', rows: [row] }));
  assert.throws(() => loadShop(root, 'sendcutsend'), /source/);
  await writeFile(file, JSON.stringify({ source: 'x', readOn: '2026-01-02', rows: [row, row] }));
  assert.throws(() => loadShop(root, 'sendcutsend'), /twice/);
});

test('shop ids and links cannot leave the project', async (t) => {
  for (const id of ['../secret', 'a/b', '', null, '.hidden']) assert.throws(() => loadShop(null, id), /shop id/i);
  assert.throws(() => loadShop(null, 'nobody'), /nobody/);
  const root = await mkdtemp(join(tmpdir(), 'cad-ide-shop-'));
  const outside = await mkdtemp(join(tmpdir(), 'cad-ide-out-'));
  t.after(() => Promise.all([root, outside].map((d) => rm(d, { recursive: true, force: true }))));
  await writeFile(join(outside, 'acme.json'), JSON.stringify({ source: 'x', readOn: '2026-01-02', rows: [] }));
  await mkdir(join(root, 'design'));
  await symlink(outside, join(root, 'design', 'shops'), 'junction');
  assert.throws(() => loadShop(root, 'acme'), /outside the project/);
});

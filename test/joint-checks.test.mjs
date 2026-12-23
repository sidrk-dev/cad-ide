// A mechanical card against two solids: holes in line, screws, heads, dimensions, and overlaps.
import assert from 'node:assert/strict';
import test from 'node:test';
import { cardPairs, validateCard } from '../lib/design/cards.mjs';
import { checkJoint, jointSide } from '../lib/design/joint-checks.mjs';
import { buildTriangleBvh } from '../lib/geometry-verify.mjs';
import { overlapDepth, overlapWithin } from '../lib/mesh-overlap.mjs';
import { card } from './fixtures/design-server.mjs';
import { CORNERS, cornerPlate, flatList, holesAt, plateTris, rect } from './fixtures/plates.mjs';

const tree = (tris) => buildTriangleBvh(flatList(tris));
const side = (tris) => jointSide(tree(tris));
const base = (places = CORNERS, more = {}) => plateTris(rect(120, 80), [...holesAt(places, 3.3), { x: 0, y: 0, d: 30, segments: 48 }], 0, more.z1 ?? 9);
const M4 = { name: 'M4 screws', count: 4, aDiameterMm: 3.3, bDiameterMm: 4.5, positionTolMm: 0.2, screwMm: 4, screwInto: 'a', heads: [{ side: 'b', diameterMm: 7, heightMm: 4 }] };
const joint = (over = {}) => card({ id: 'base-plate', title: 'Plate on base', a: { part: 'base' }, b: { part: 'plate' }, fits: [{ feature: 'bore', nominalMm: 80, aTolMm: [0, 0.1], bTolMm: [0, 0.1] }], holes: [M4], ...over });
const rowsOf = (c, a, b) => {
  assert.deepEqual(validateCard(c).errors, []);
  return checkJoint(c, { ...cardPairs(c)[0], main: true }, a, b);
};
const holes = (a, b, over = {}, more = {}) => rowsOf(joint({ holes: [{ ...M4, ...over }], ...more }), side(a), side(b))[0];

test('a hole pattern is checked on the solids, without modelled screws', () => {
  const good = holes(base(), cornerPlate());
  assert.deepEqual([good.status, good.model, good.words], ['pass', '4 in line, up to 0 mm off', []]);

  const skirt = holes(base(), cornerPlate({ corners: CORNERS.map(([x, y]) => [x + 3, y]) }));
  assert.equal(skirt.status, 'fail');
  assert.equal(skirt.words[0], 'the hole of base at (-50, -30, 4.5) is 3 mm from the nearest one of plate');
  assert.equal(holes(base(), cornerPlate({ corners: CORNERS.map(([x, y]) => [x + 0.15, y]) })).status, 'pass', 'within the tolerance');

  assert.match(holes(base(), cornerPlate({ corners: CORNERS.slice(1) })).words[0], /plate has 3 holes of 4\.5 mm, and the card says 4/);
  assert.match(holes(base(), cornerPlate({ d: 5.5 })).words[0], /plate has 0 holes of 4\.5 mm/);
  assert.match(holes(base(), cornerPlate(), { count: 3 }).words[0], /4 pairs of holes line up, and the card says 3/);
});

test('the screw must pass and its head must have room', () => {
  const off = CORNERS.map(([x, y]) => [x + 0.4, y]);
  assert.match(holes(base(), cornerPlate({ corners: off }), { positionTolMm: 0.5 }).words[0], /a 4 mm screw does not pass at \(-50, -30, 4\.5\), \(50, -30, 4\.5\), \(50, 30, 4\.5\) and 1 more: 3\.7 mm is free/);
  assert.equal(holes(base(), cornerPlate(), { screwMm: 4.5 }).status, 'pass', 'the hole is exactly as wide');
  // Two clear holes: the screw may stand between them.
  const both = { aDiameterMm: 4.5, screwInto: undefined, positionTolMm: 0.6, heads: undefined };
  const wide = (dx) => holes(cornerPlate({ z0: 0, z1: 9 }), cornerPlate({ corners: CORNERS.map(([x, y]) => [x + dx, y]) }), { ...both });
  assert.equal(wide(0.45).status, 'pass');
  assert.match(wide(0.55).words[0], /3\.95 mm is free/);

  const wall = [...cornerPlate(), ...plateTris(rect(120, 80).map(([x, y]) => [x, y / 80 - 26.6]), [], 16, 22)]; // a 1 mm rib 3 mm beside two holes
  const rib = holes(base(), wall);
  assert.equal(rib.words.length, 1);
  assert.match(rib.words[0], /a head or nut of 7 mm has no room at \(-50, -30, 4\.5\), \(50, -30, 4\.5\) on the side of plate: 5\.8 mm is free/);
  assert.equal(holes(base(), wall, { heads: [{ side: 'b', diameterMm: 5.5, heightMm: 4 }] }).status, 'pass');
});

test('dimensions of the card stand beside those of the model', () => {
  const shaft = plateTris(Array.from({ length: 64 }, (_, i) => [14.92 * Math.cos((i * Math.PI) / 32), 14.92 * Math.sin((i * Math.PI) / 32)]), [], 9.87, 16);
  const bored = side(base());
  const shared = (item, over = {}) => rowsOf(joint({ holes: [], shared: [{ name: 'face', unit: 'mm', owner: 'a', ...item }], ...over }), bored, side(shaft)).at(-1);
  const face = { kind: 'distance', side: 'b', from: [0, 0, 0], toward: [0, 0, 1] };
  const wrong = shared({ value: 11.45, measure: face });
  assert.deepEqual([wrong.card, wrong.model, wrong.status, wrong.words], ['11.45 mm', '9.87 mm', 'fail', ['the card says 11.45 mm and the model has 9.87 mm']]);
  assert.equal(shared({ value: 11.45, measure: face }, { planned: 'The face moves up with the new cover' }).status, 'planned');
  assert.equal(shared({ value: 9.9, measure: face }).status, 'pass');
  assert.equal(shared({ value: 9, measure: { kind: 'thickness', side: 'a', from: [40, 0, -5], toward: [0, 0, 1] } }).status, 'pass');
  assert.equal(shared({ value: 30, measure: { kind: 'diameter', side: 'a', at: [0, 0, 5] } }).status, 'pass');
  assert.match(shared({ value: 30, measure: { kind: 'diameter', side: 'a', at: [40, 0, 5] } }).words[0], /no round surface/);
  assert.deepEqual([shared({ value: 3 }).status, shared({ value: 3 }).words[0]], ['open', 'The card does not say where to measure it']);

  // The bore has 30 mm and the shaft 29.84: the clearance is 0.16, not 0.30.
  const inBore = side(plateTris(Array.from({ length: 64 }, (_, i) => [14.92 * Math.cos((i * Math.PI) / 32), 14.92 * Math.sin((i * Math.PI) / 32)]), [], 2, 16));
  const fit = (over) => rowsOf(joint({ holes: [], fits: [{ feature: 'spigot', nominalMm: 30, hole: 'a', aTolMm: [0, 0], bTolMm: [-0.3, -0.3], ...over }] }), bored, inBore)[0];
  assert.deepEqual([fit().status, fit().model], ['warn', 'bore 30 mm, shaft 29.84 mm, clearance 0.16 mm']);
  assert.match(fit().words[0], /plate has 29\.84 mm, and the card allows 29\.7 mm to 29\.7 mm/);
  assert.equal(fit({ measure: { kind: 'diameter', at: [0, 0, 5] } }).status, 'fail', 'the card says where');
  assert.equal(fit({ bTolMm: [-0.2, -0.1] }).status, 'pass');
  assert.equal(fit({ measure: { kind: 'gap', from: [0, 0, 5], toward: [1, 0, 0] }, bTolMm: [-0.09, -0.07] }).status, 'pass', 'on one side, along a line');
});

test('new fields of a card are checked', () => {
  const errors = (over) => validateCard(joint(over)).errors.join('\n');
  assert.equal(errors({ holes: [] }), '');
  assert.match(errors({ holes: [{ ...M4, count: 0, screwInto: 'c' }] }), /holes\[0\]\.count.*\n.*screwInto/);
  assert.match(errors({ holes: [{ ...M4, heads: [{ side: 'b' }] }] }), /heads must be a list/);
  assert.match(errors({ overlap: { maxDepthMm: 0.4 } }), /overlap\.why/);
  assert.match(errors({ planned: true }), /planned must say/);
  assert.match(errors({ shared: [{ name: 'x', value: 1, unit: 'mm', owner: 'a', measure: { kind: 'distance', side: 'a', from: [0, 0, 0] } }] }), /toward/);
});

test('how deep two solids overlap, and whether that stays within a limit', () => {
  const block = tree(plateTris(rect(20, 20), [{ x: 0, y: 0, d: 3.3, segments: 48 }], 0, 12));
  const screw = (d, x = 0, z0 = -2) => tree(plateTris(Array.from({ length: 48 }, (_, i) => [x + (d / 2) * Math.cos((i * Math.PI) / 24), (d / 2) * Math.sin((i * Math.PI) / 24)]), [], z0, 14));
  assert.ok(Math.abs(overlapDepth(block, screw(4)).depthMm - 0.35) < 0.02);
  assert.equal(overlapWithin(block, screw(4), 0.4).ok, true);
  const tight = overlapWithin(block, screw(4), 0.3);
  assert.deepEqual([tight.ok, tight.complete], [false, true]);
  assert.ok(Math.abs(tight.depthMm - 0.35) < 0.02);
  assert.equal(overlapWithin(block, screw(4, 0.3), 0.4).ok, false, 'the screw stands beside its hole');
  const solid = tree(plateTris(rect(20, 20), [], 0, 12));
  assert.ok(overlapWithin(solid, screw(4), 0.4).depthMm > 1.9, 'there is no hole at all');
  // All of one part inside another is no shallow overlap, however near the two surfaces are.
  assert.equal(overlapWithin(solid, tree(plateTris(rect(20, 20), [], 0, 12)), 0.4).ok, false, 'the same part twice in one place');
  assert.equal(overlapWithin(solid, tree(plateTris(rect(19.6, 19.6), [], 0.2, 11.8)), 0.4).ok, false, 'a slightly smaller copy inside');
  assert.ok(overlapDepth(solid, solid).depthMm > 3);
});

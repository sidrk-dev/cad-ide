// Two meshes of one part: only a proof makes them the same, and what differs is said in shop terms.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTriangleBvh } from '../lib/geometry-verify.mjs';
import { compareSurfaces } from '../lib/mesh-compare.mjs';
import { compareMeshes, pictureOf, reachesPart } from '../lib/mesh-diff.mjs';
import { cylindersOf } from '../lib/mesh-features.mjs';
import { boxTris } from './fixtures/design-server.mjs';
import { CORNERS, cornerPlate, flatList, holesAt, moved, plateTris, rect } from './fixtures/plates.mjs';

const P3 = [...CORNERS, [20, 12]];
const p3 = (places) => flatList(plateTris(rect(120, 80), holesAt(places, 6), 10, 13));
const near = (a, b, tol = 0.011) => assert.ok(Math.abs(a - b) <= tol, `${a} is not ${b}`);

test('cylinders are found with the diameter of the design, however coarse the triangles are', () => {
  for (const segments of [12, 48, 200]) {
    const found = cylindersOf(flatList(cornerPlate({ segments })));
    assert.equal(found.length, 5, String(segments));
    assert.ok(found.every((c) => c.isHole && c.isFull));
    assert.deepEqual(found.map((c) => Number((2 * c.radiusMm).toFixed(3))).sort((a, b) => a - b), [4.5, 4.5, 4.5, 4.5, 30]);
  }
  const post = cylindersOf(flatList(plateTris(Array.from({ length: 40 }, (_, i) => [5 * Math.cos((i * Math.PI) / 20), 5 * Math.sin((i * Math.PI) / 20)]), [], 0, 20)));
  assert.deepEqual(post.map((c) => [c.isHole, c.isFull, Number(c.radiusMm.toFixed(3))]), [[false, true, 5]]);
  assert.deepEqual(cylindersOf(flatList(boxTris([0, 0, 0], [10, 10, 10]))), []);
});

test('a longer hole is no change of the holes; a narrower one is a key fact, also among many', () => {
  const thicker = compareMeshes(flatList(cornerPlate()), flatList(cornerPlate({ z1: 18 })));
  assert.deepEqual([thicker.holesChanged, thicker.depthChanged, thicker.key], [false, true, []]);
  assert.match(thicker.words.join('; '), /4 holes|5 holes/);
  const row = (shift, d) => Array.from({ length: 7 }, (_, i) => ({ x: -45 + i * 15, y: 20 + (i % 2) + shift * (i + 1) * 0.3, d: 4 + i / 2 }));
  const many = compareMeshes(flatList(plateTris(rect(120, 80), [...row(0), { x: 0, y: -20, d: 6 }], 0, 3)), flatList(plateTris(rect(120, 80), [...row(1), { x: 0, y: -20, d: 5 }], 0, 3)));
  assert.ok(many.key.includes('the 6 mm hole at (0, -20, 1.5) is now 5 mm'), many.key.join('; '));
  assert.ok(many.key.some((w) => /^3 more holes of [\d., ]+ mm moved, by up to 2\.1 mm$/.test(w)), many.key.join('; '));
});

test('a hole that moved is found although area, volume and spread are equal', () => {
  const diff = compareMeshes(p3(P3), p3([[-30, -30], ...P3.slice(1)]));
  assert.equal(diff.kind, 'changed');
  assert.deepEqual(diff.holes, { before: 5, after: 5 });
  assert.match(diff.words[0], /^the 6 mm hole at \(-50, -30, 11\.5\) is now at \(-30, -30, 11\.5\), 20 mm away$/);
  assert.match(diff.words.at(-1), /^the surface differs by up to (2\.9\d*|3) mm, most at/);
});

test('holes that changed size, went away or came are counted and placed', () => {
  const plate = flatList(cornerPlate());
  assert.match(compareMeshes(plate, flatList(cornerPlate({ d: 3.3 }))).words[0], /^4 holes of 4\.5 mm are now 3\.3 mm, at \(-50, -30, 13\)/);
  const bare = compareMeshes(plate, flatList(cornerPlate({ corners: [], z1: 15 })));
  assert.equal(bare.words[0], '1 round hole, it had 5');
  assert.match(bare.words[1], /^4 holes of 4\.5 mm are gone, at/);
  assert.match(bare.words[2], /^the 30 mm hole at \(0, 0, 13\) is 5 mm long, it was 6 mm$/);
  const small = compareMeshes(flatList(cornerPlate({ corners: [] })), flatList(plateTris(rect(120, 80), [{ x: 0, y: 0, d: 30 }, { x: 33, y: 21, d: 0.3, segments: 12 }], 10, 16)));
  assert.match(small.words.join('; '), /the 0\.3 mm hole at \(33, 21, 13\) is new/, 'however small it is');
});

test('a bore that is a hundredth wider is a change', () => {
  const diff = compareMeshes(flatList(cornerPlate({ bore: 22 })), flatList(cornerPlate({ bore: 22.012 })));
  assert.equal(diff.kind, 'changed');
  assert.equal(diff.words[0], 'the 22 mm hole at (0, 0, 13) is now 22.012 mm');
});

test('other triangles of one shape are the same, and coarse ones say by how much', () => {
  const plate = flatList(cornerPlate({ segments: 96 }));
  assert.equal(compareMeshes(plate, plate).kind, 'same');
  const cut = (tris) => tris.flatMap(([a, b, c]) => { const m = a.map((v, i) => (v + b[i]) / 2); return [[a, m, c], [m, b, c]]; });
  assert.equal(compareMeshes(plate, flatList(cut(cornerPlate({ segments: 96 })))).kind, 'same');
  const coarse = compareMeshes(plate, flatList(cornerPlate({ segments: 40, start: 0.03 })));
  assert.equal(coarse.kind, 'coarser');
  near(coarse.facetMm, 15 * (1 - Math.cos(Math.PI / 40)), 0.02);
  assert.equal(compareMeshes(plate, flatList(cornerPlate({ segments: 12 }))).kind, 'changed', 'half a millimetre is not a facet any more');
});

test('a part that only moved is proven to be the same one', () => {
  const by = [500, -20, 899];
  const diff = compareMeshes(flatList(cornerPlate()), flatList(moved(cornerPlate(), by)), { shiftMm: by });
  assert.deepEqual([diff.kind, diff.shiftMm], ['moved', by]);
  assert.equal(compareMeshes(flatList(cornerPlate()), flatList(moved(cornerPlate({ d: 4 }), by)), { shiftMm: by }).kind, 'changed');
});

test('the largest distance and its place are right', () => {
  const box = flatList(boxTris([0, 0, 0], [40, 40, 10]));
  const c = compareSurfaces(box, flatList([...boxTris([0, 0, 0], [40, 40, 10]), ...boxTris([30, 30, 10], [31, 31, 17])]));
  near(c.maxMm, 7, 0.8);
  assert.ok(c.atMm[0] >= 30 && c.atMm[0] <= 31 && c.atMm[2] > 16);
  assert.equal(compareSurfaces(box, flatList(boxTris([0, 0, 0], [40, 40, 10.015]))).same, true);
  assert.equal(compareSurfaces(box, flatList(boxTris([0, 0, 0], [40, 40, 10.021]))).same, false);
});

test('a change away from the other part does not reach it, one near it or a hole towards it does', () => {
  const base = buildTriangleBvh(flatList(boxTris([-60, -40, 0], [60, 40, 10])));
  const block = (top, extra = []) => flatList([...boxTris([-60, -40, 11], [60, 40, top]), ...extra]);
  const far = compareMeshes(block(60), block(61));
  assert.equal(reachesPart(far, base, 6), false);
  assert.equal(reachesPart(far, base, 60), true);
  const holes = compareMeshes(flatList(cornerPlate({ z0: 100, z1: 106 })), flatList(cornerPlate({ z0: 100, z1: 106, d: 4 })));
  assert.equal(reachesPart(holes, base, 6), true, 'screws go along the holes');
});

test('the picture shows both states from the side that shows the holes', () => {
  const [a, b] = [p3(P3), p3([[-30, -30], ...P3.slice(1)])];
  const picture = pictureOf(a, b, compareMeshes(a, b));
  assert.deepEqual([picture.axes, picture.box], [['x', 'y'], [-60, 60, -40, 40]]);
  assert.deepEqual([picture.before.marks, picture.after.marks], [[{ at: [-50, -30], rMm: 3 }], [{ at: [-30, -30], rMm: 3 }]]);
  assert.equal(picture.before.lines.length, 4 + 5 * 48);
  assert.ok(picture.before.areas.length && picture.after.areas.length);
});

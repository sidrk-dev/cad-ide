// A flat pattern belongs to its mesh only when holes, outline and bends are where the part has them.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { meshFacts } from '../lib/design/metrics.mjs';
import { solidVolume } from '../lib/mesh-shells.mjs';
import { foldSheet } from '../lib/sheet-fold.mjs';
import { sheetMismatch } from '../lib/sheet-match.mjs';
import { stlOf } from './fixtures/design-server.mjs';
import { CORNERS, flatList, holesAt, plateTris, rect } from './fixtures/plates.mjs';

const listOf = (flat) => Array.from({ length: flat.length / 9 }, (_, t) => [0, 3, 6].map((k) => [...flat.subarray(t * 9 + k, t * 9 + k + 3)]));
const spin = (tris) => tris.map((t) => t.map(([x, y, z]) => [z + 100, x * 0.6 - y * 0.8, x * 0.8 + y * 0.6]));
async function match(t, sheet, tris) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cad-ide-sheet-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, 'a.stl'), stlOf(tris));
  return sheetMismatch(sheet, await meshFacts(path.join(dir, 'a.stl')), flatList(tris));
}

const P3 = [...CORNERS, [20, 12]];
const flatSheet = (places, d = 6, outline = rect(120, 80)) => ({ thicknessMm: 3, kFactor: 0.4, flat: { outline, cutouts: [], holes: places.map(([x, y]) => ({ x, y, diaMm: d })), bends: [] } });

test('flat plate: a hole elsewhere, or of another size, is another part', async (t) => {
  const mesh = plateTris(rect(120, 80), holesAt(P3, 6), 0, 3);
  for (const tris of [mesh, spin(mesh)]) assert.equal(await match(t, flatSheet(P3), tris), null);
  for (const by of [0.3, 5, 20]) assert.match(await match(t, flatSheet([[-50 + by, -30], ...P3.slice(1)]), mesh), new RegExp(`the 6 mm hole at \\(-50, -30, 1\\.5\\) is ${by} mm from where the flat pattern has it`));
  assert.match(await match(t, flatSheet(P3, 5), mesh), /the hole at \(.*\) is 5 mm in the flat pattern and 6 mm in the part/);
  assert.match(await match(t, flatSheet(P3, 6.6), mesh), /is 6\.6 mm in the flat pattern and 6 mm in the part/);
  assert.match(await match(t, flatSheet(P3.slice(1)), mesh), /the flat pattern has no 6 mm hole at \(-50, -30, 1\.5\)/);
  assert.match(await match(t, flatSheet(P3, 6, [[-60, -40], [60, -40], [60, 40.6], [-60, 39.4]]), mesh), /its edges or bends are up to 0\.\d+ mm/);
  assert.match(await match(t, flatSheet(P3, 6, rect(120.6, 79.6)), mesh), /has another shape/);
});

test('a round plate is laid over by its holes', async (t) => {
  const disc = Array.from({ length: 96 }, (_, i) => [30 * Math.cos((i * Math.PI) / 48), 30 * Math.sin((i * Math.PI) / 48)]);
  const at = [[20, 0], [0, 20], [-20, 0]];
  const mesh = plateTris(disc, holesAt(at, 4), 0, 3);
  assert.equal(await match(t, flatSheet(at, 4, disc), spin(mesh)), null);
  assert.match(await match(t, flatSheet([[20, 0], [3, 20], [-20, 0]], 4, disc), mesh), /4 mm hole/);
});

/** A channel: base 60 mm with two flanges of 30 mm; the second one can go the other way. */
const channel = ({ hole = [30, 12], other = true, angle = 90 } = {}) => {
  const [t, r, k] = [2, 3, 0.4];
  const strip = ((angle * Math.PI) / 180) * (r + k * t);
  const y = [30 + strip / 2, 30 + strip + 50 + strip / 2];
  const height = 30 + strip + 50 + strip + 30;
  return {
    thicknessMm: t, kFactor: k,
    flat: {
      outline: [[0, 0], [100, 0], [100, height], [0, height]], cutouts: [[[40, 50], [60, 50], [60, 60], [40, 60]]],
      holes: [{ x: hole[0], y: hole[1], diaMm: 5 }, { x: 80, y: height - 10, diaMm: 8 }],
      bends: [{ line: [[0, y[0]], [100, y[0]]], angleDeg: angle, insideRadiusMm: r, up: true }, { line: [[0, y[1]], [100, y[1]]], angleDeg: angle, insideRadiusMm: r, up: other }],
    },
  };
};

test('a bent part: a moved hole, another angle and a flange that goes the other way are found', async (t) => {
  const { tris: solid } = foldSheet(channel());
  const { volumeMm3, problem } = solidVolume(solid);
  assert.equal(problem, null, 'the folded pattern is a closed solid');
  assert.ok(volumeMm3 > 20000);
  const mesh = listOf(solid);
  for (const tris of [mesh, spin(mesh)]) assert.equal(await match(t, channel(), tris), null);
  assert.match(await match(t, channel({ hole: [33, 12] }), mesh), /the 5 mm hole at .* is 3 mm from where the flat pattern has it/);
  assert.match(await match(t, channel({ hole: [30, 12.4] }), mesh), /is 0\.4 mm from where the flat pattern has it/);
  assert.match(await match(t, channel({ other: false }), mesh), /does not belong to this mesh/);
  assert.match(await match(t, channel(), listOf(foldSheet(channel({ angle: 88 })).tris)), /does not belong to this mesh/);
  const mirror = mesh.map(([a, b, c]) => [a, c, b].map(([x, y, z]) => [-x, y, z]));
  assert.match(await match(t, channel(), mirror), /does not belong to this mesh/, 'the left part instead of the right one');
});

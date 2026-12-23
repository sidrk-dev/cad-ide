// What a mesh says is solid, whether its flat pattern belongs to it, and file names given to Tcl.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { findProgram } from '../lib/find-program.mjs';
import { meshFacts } from '../lib/design/metrics.mjs';
import { solidVolume } from '../lib/mesh-shells.mjs';
import { sheetMismatch } from '../lib/sheet-match.mjs';
import { evaluateSheetRules, loadShop } from '../lib/sheet-rules.mjs';
import { stepScript, tclWord } from '../lib/step-tcl.mjs';
import { boxTris, stlOf } from './fixtures/design-server.mjs';
import { crossingLid, flatList, plateTris, rect, ventedLid } from './fixtures/plates.mjs';

const volume = (...boxes) => {
  const { volumeMm3, cavities, problem } = solidVolume(new Float32Array(boxes.flat(3)));
  return { volume: volumeMm3 === null ? null : Math.round(volumeMm3), cavities, problem };
};
const big = boxTris([0, 0, 0], [10, 10, 10]);

test('volume: only what is closed and faces outward, less real cavities', () => {
  assert.deepEqual(volume(big), { volume: 1000, cavities: 0, problem: null });
  assert.deepEqual(volume(big, boxTris([2, 2, 2], [4, 4, 4], true)), { volume: 992, cavities: 1, problem: null });
  assert.deepEqual(volume(big, boxTris([2, 2, 2], [8, 8, 8], true), boxTris([4, 4, 4], [6, 6, 6])), { volume: 792, cavities: 1, problem: null }, 'a loose piece in the cavity');
  assert.deepEqual(volume(big, boxTris([20, 0, 0], [21, 1, 1])), { volume: 1001, cavities: 0, problem: null });
  assert.equal(volume(big, boxTris([10, 0, 0], [20, 10, 10])).volume, 2000, 'solids that touch');
  for (const [why, ...boxes] of [
    [/inside out/, boxTris([0, 0, 0], [10, 10, 10], true)],
    [/separate shell of the mesh is inside out/, big, boxTris([20, 0, 0], [25, 5, 5], true)],
    [/lies inside another solid shell/, big, boxTris([2, 2, 2], [4, 4, 4])],
    [/overlap/, big, boxTris([5, 5, 5], [15, 15, 15])],
    [/not closed/, big.slice(1)],
    [/not closed/, [[big[0][0], big[0][2], big[0][1]], ...big.slice(1)]],
  ]) {
    const got = volume(...boxes);
    assert.equal(got.volume, null, String(why));
    assert.match(got.problem, why);
  }
});

test('a surface that goes through itself has no volume, however the neck is turned', () => {
  const reasons = new Set();
  for (const turn of [0, 1, 2, 3]) for (const mirrored of [false, true]) for (const neck of [4, 0.02]) {
    const { volumeMm3, problem } = solidVolume(flatList(crossingLid({ turn, mirrored, neck })));
    assert.equal(volumeMm3, null, JSON.stringify({ turn, mirrored, neck }));
    assert.match(problem, /goes through itself near|inside out|not closed/);
    reasons.add(problem.slice(0, 30));
  }
  assert.ok(reasons.has('The surface of the mesh goes t'), [...reasons].join());
  const bar = (z) => boxTris([-5, 18, z], [45, 22, z + 2]);
  assert.match(solidVolume(flatList([...boxTris([0, 0, 0], [40, 40, 10]), ...bar(4)])).problem, /overlap/);
});

test('a hollow with a hair-thin vent counts as one that nobody can see into; holes and pockets do not', () => {
  const vented = solidVolume(flatList(ventedLid()));
  assert.deepEqual([vented.cavities, vented.hidden, vented.problem], [1, true, null]);
  const plain = [
    plateTris(rect(40, 40), [{ x: 0, y: 0, d: 3 }], 0, 60), // a deep hole
    plateTris([[0, 0], [40, 0], [40, 40], [0, 40], [0, 5], [20, 5], [20, 4], [0, 4]], [], 0, 40), // a deep slot
  ];
  for (const tris of plain) assert.deepEqual([solidVolume(flatList(tris)).cavities, solidVolume(flatList(tris)).problem], [0, null]);
});

async function factsOf(t, tris) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cad-ide-mesh-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, 'a.stl'), stlOf(tris));
  return meshFacts(path.join(dir, 'a.stl'));
}
const square = (x, y, s) => [[x, y], [x + s, y], [x + s, y + s], [x, y + s]];
/** A 40 x 40 x 2 mm plate with a square hole of 10 mm, as triangles. */
function plateWithHole(x, y) {
  const [out, hole] = [square(0, 0, 40), square(x, y, 10)];
  const tris = [];
  for (let i = 0; i < 4; i += 1) {
    const j = (i + 1) % 4;
    const quad = (a, b, c, d) => tris.push([a, b, c], [a, c, d]);
    const at = (p, z) => [...p, z];
    quad(at(out[i], 2), at(out[j], 2), at(hole[j], 2), at(hole[i], 2));
    quad(at(out[j], 0), at(out[i], 0), at(hole[i], 0), at(hole[j], 0));
    quad(at(out[i], 0), at(out[j], 0), at(out[j], 2), at(out[i], 2));
    quad(at(hole[j], 0), at(hole[i], 0), at(hole[i], 2), at(hole[j], 2));
  }
  return tris;
}

test('a flat pattern belongs to its mesh, however the mesh is turned, and to no other', async (t) => {
  const sheet = (x, y, over = {}) => ({ thicknessMm: 2, kFactor: 0.4, flat: { outline: square(0, 0, 40), cutouts: [square(x, y, 10)], holes: [], bends: [] }, ...over });
  const match = async (s, tris) => sheetMismatch(s, await factsOf(t, tris), flatList(tris));
  const mesh = plateWithHole(5, 5);
  assert.equal(await match(sheet(5, 5), mesh), null);
  assert.equal(await match(sheet(5, 5), mesh.map((tri) => tri.map(([x, y, z]) => [z + 100, x * 0.6 - y * 0.8, x * 0.8 + y * 0.6]))), null);
  assert.match(await match(sheet(15, 15), mesh), /its edges or bends are up to [\d.]+ mm from those of the part/);
  assert.match(await match(sheet(5, 5, { thicknessMm: 1.5 }), mesh), /its volume is 2250 mm³ and the mesh has 3000 mm³/);
  assert.match(await match({ ...sheet(5, 5), flat: { ...sheet(5, 5).flat, cutouts: [] } }, mesh), /volume/);
  assert.match(await match(sheet(5, 5), mesh.slice(1)), /cannot be compared/);
});

/** A base of 70 mm with a wall of 50 mm: 20 mm of the base go on beside the bend. */
const wide = (outline) => ({
  schema: 1, name: 'wide', material: '5052-H32', thicknessMm: 2.54, bendRadiusMm: 3.175, kFactor: 0.4,
  flat: {
    widthMm: 70, heightMm: 76.583, outline, cutouts: [], holes: [],
    bends: [{ id: 'b1', line: [[20, 33.2916], [70, 33.2916]], angleDeg: 90, insideRadiusMm: 3.175, up: false }],
    flanges: [{ id: 'f1', lengthMm: 30, minLengthMm: 30, bendId: 'b1' }, { id: 'f2', lengthMm: 40, minLengthMm: 40, bendId: 'b1' }],
  },
});
test('a part that is wider than its bend, without a relief, is reported', () => {
  const rules = (outline) => evaluateSheetRules(wide(outline), loadShop(null)).findings.map((f) => f.rule);
  const top = [[70, 0], [70, 76.583], [20, 76.583]];
  assert.deepEqual(rules([...top, [20, 30], [0, 30], [0, 0]]), ['wider-than-bend']);
  assert.deepEqual(rules([[0, 0], [0, 30], [20, 30], ...[...top].reverse()]), ['wider-than-bend'], 'the other way round');
  assert.deepEqual(rules([...top, [20, 24], [17, 24], [17, 30], [0, 30], [0, 0]]), [], 'a relief cut 9 mm past the bend line');
  assert.deepEqual(rules([...top, [20, 29.5], [17, 29.5], [17, 30], [0, 30], [0, 0]]), ['wider-than-bend'], 'half a millimetre is no relief');
  assert.deepEqual(rules([...top, [20, 20], [0, 20], [0, 0]]), [], 'beyond the die');
});

test('no file name is read as Tcl', async (t) => {
  const names = ['bracket[open RAN.txt w].step', 'a"; exec x; ".step', '$env(PATH) {b}.step', 'c\\d;e\n.step', '\u00e9\u4e2d\ud83d\ude00.step'];
  for (const name of names) assert.match(tclWord(name), /^"(?:[A-Za-z0-9_./]|\\u[0-9a-f]{4})*"$/);
  const script = stepScript(`C:\\some where\\${names[0]}`, 'C:\\out[pwd]');
  assert.doesNotMatch(script, /RAN\.txt w|\[pwd\]/);
  assert.match(script, /ReadStep D "C\\u003a\/some\\u0020where\/bracket\\u005bopen/);

  const server = await readFile(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.match(server, /\['-b', '-f', 'convert\.tcl'\], \{ cwd: scriptDir/, 'DRAWEXE puts the name after -f into a command');

  // A real Tcl, where there is one. Git for Windows brings its own.
  const git = findProgram('git', { projectDir: os.tmpdir() });
  const tclsh = [findProgram('tclsh', { projectDir: os.tmpdir() }), git && path.join(path.dirname(git), '..', 'mingw64', 'bin', 'tclsh.exe')];
  let program = null;
  for (const p of tclsh.filter(Boolean)) if (!program && await access(p).then(() => true, () => false)) program = p;
  if (!program) { t.diagnostic('no tclsh here, so only the text was checked'); return; }
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cad-ide-tcl-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, 'in'));
  for (const name of names.slice(0, 4)) {
    const file = `${dir}/in/${name}`;
    await writeFile(path.join(dir, 't.tcl'), `proc pload args {}\nproc XClose args {}\nproc ReadStep {doc file} { fconfigure stdout -encoding utf-8 -translation lf; puts -nonewline $file; exit }\n${stepScript(file, dir)}`);
    assert.equal(execFileSync(program, [path.join(dir, 't.tcl')], { cwd: dir, encoding: 'utf8' }), file.replace(/\\/g, '/'));
  }
  assert.equal(await access(path.join(dir, 'RAN.txt')).then(() => true, () => false), false);
});

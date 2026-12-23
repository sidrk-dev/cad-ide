import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeMeshClosure, parseStlTriangles } from '../lib/geometry-verify.mjs';
import { meshFacts } from '../lib/design/metrics.mjs';
import { sheetMismatch } from '../lib/sheet-match.mjs';
import { evaluateSheetRules, loadShop } from '../lib/sheet-rules.mjs';

const PYTHON = process.env.CAD_IDE_B123D_PYTHON;
const skip = PYTHON ? false : 'CAD_IDE_B123D_PYTHON is not set to a Python that has build123d';
const LIB = fileURLToPath(new URL('../lib/b123d', import.meta.url));
const MAKE_PARTS = fileURLToPath(new URL('./fixtures/b123d/make_parts.py', import.meta.url));
const STEP_SHEET = path.join(LIB, 'step_sheet.py');

let dir;
let index;

// One build123d process at a time, below normal priority.
function python(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(PYTHON, args, { windowsHide: true });
    try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* already gone */ }
    const out = { stdout: '', stderr: '' };
    child.stdout.on('data', (d) => { out.stdout += d; });
    child.stderr.on('data', (d) => { out.stderr += d; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, ...out }));
  });
}

before(async () => {
  if (skip) return;
  dir = mkdtempSync(path.join(os.tmpdir(), 'cad-ide-sheet-'));
  const run = await python([MAKE_PARTS, LIB, dir]);
  assert.equal(run.code, 0, run.stderr);
  index = JSON.parse(readFileSync(path.join(dir, 'index.json'), 'utf8'));
}, { timeout: 300000 });

after(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

const near = (value, want, tol, what) => assert.ok(Math.abs(value - want) <= tol, `${what}: ${value}, want ${want} +/- ${tol}`);
const allowance = (deg, r, k, t) => (deg * Math.PI / 180) * (r + k * t);
const sizes = (sheet) => [sheet.flat.widthMm, sheet.flat.heightMm].sort((a, b) => a - b);
const loopArea = (loop) => loop.reduce((sum, [x, y], i) => {
  const [u, v] = loop[(i + 1) % loop.length];
  return sum + (x * v - u * y) / 2;
}, 0);
const turn = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
const hole = (sheet, dia) => {
  const found = sheet.flat.holes.filter((h) => Math.abs(h.diaMm - dia) < 1e-3);
  assert.equal(found.length, 1, `one ${dia} mm hole in ${JSON.stringify(sheet.flat.holes)}`);
  return [found[0].x, found[0].y];
};
// Signed distance from a point to a bend's line, and the gap between two parallel lines.
const toLine = ([x, y], [[ax, ay], [bx, by]]) =>
  ((bx - ax) * (y - ay) - (by - ay) * (x - ax)) / Math.hypot(bx - ax, by - ay);

function step(name) {
  const sheet = index.step[name];
  assert.ok(sheet, `${name} was converted`);
  assert.equal(sheet.schema, 1);
  assert.equal(sheet.name, name);
  assert.deepEqual(JSON.parse(readFileSync(path.join(dir, 'sheets', `${name}.sheet.json`), 'utf8')), sheet);
  return sheet;
}

function refused(name, pattern) {
  const sheet = step(name);
  assert.equal(sheet.unfoldable, false, `${name} should be refused`);
  assert.match(sheet.reason, pattern);
  assert.equal(sheet.flat, undefined);
  assert.equal(existsSync(path.join(dir, 'sheets', `${name}.dxf`)), false, 'no DXF for a refused part');
}

function unfolded(name) {
  const sheet = step(name);
  assert.equal(sheet.unfoldable, undefined, `${name}: ${sheet.reason}`);
  return sheet;
}

// Entities of a DXF as { type, layer, codes: { code: [values] } }.
function readDxf(file) {
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  const entities = [];
  let section = '';
  const header = {};
  let variable = '';
  for (let i = 0; i + 1 < lines.length; i += 2) {
    const code = Number(lines[i]);
    const value = lines[i + 1].trim();
    if (code === 2 && lines[i - 1]?.trim() === 'SECTION') { section = value; continue; }
    if (section === 'HEADER') {
      if (code === 9) variable = value;
      else (header[variable] ||= []).push(value);
    }
    if (section !== 'ENTITIES') continue;
    if (code === 0) { if (value !== 'ENDSEC') entities.push({ type: value, codes: {} }); else section = ''; }
    else (entities.at(-1).codes[code] ||= []).push(value);
  }
  for (const e of entities) e.layer = e.codes[8]?.[0];
  return { header, entities };
}

test('every flat pattern folds back onto its own part, and onto no other version of it', { skip, timeout: 120000 }, async () => {
  const parts = Object.entries(index.step).filter(([, sheet]) => sheet.flat).map(([name, sheet]) => [name, sheet, path.join(dir, `${name}.stl`)]);
  for (const [name, { sheet }] of Object.entries(index.published)) if (sheet?.flat) parts.push([name, sheet, path.join(dir, 'published', `${name}.stl`)]);
  assert.ok(parts.length > 15);
  for (const [name, sheet, file] of parts) {
    const facts = await meshFacts(file);
    const { triangles } = parseStlTriangles(readFileSync(file));
    assert.equal(sheetMismatch(sheet, facts, triangles), null, name);
    const [first, ...rest] = sheet.flat.holes;
    if (!first) continue;
    for (const over of [{ x: first.x + 0.5 }, { diaMm: first.diaMm + 0.3 }]) {
      const other = { ...sheet, flat: { ...sheet.flat, holes: [{ ...first, ...over }, ...rest] } };
      assert.match(sheetMismatch(other, facts, triangles) ?? 'counts as the same part', /does not belong to this mesh/, `${name} ${JSON.stringify(over)}`);
    }
  }
});

test('a channel published from build123d has the bend-allowance flat height', { skip }, () => {
  const { sheet } = index.published.rail;
  const [t, r, k] = [2.286, 0.8128, 0.37];
  const want = 12 + 59.55 + 20 - 4 * (r + t) + 2 * allowance(90, r, k, t);
  near(want, 84.3655, 0.0005, 'formula agrees with the published value');
  const [height, width] = sizes(sheet);
  near(height, 84.3655, 0.001, 'flat height');
  near(width, 429, 0.001, 'flat width');
  assert.equal(sheet.flat.bends.length, 2);
  assert.equal(sheet.material, '5052-H32');
  assert.equal(sheet.thicknessMm, t);
  assert.equal(sheet.bendRadiusMm, r);
  assert.equal(sheet.kFactor, k);
  assert.equal(sheet.source, 'parts/rail.py');
  assert.equal(sheet.dxfFile, 'rail.dxf');
  assert.equal(sheet.stepFile, 'rail.step');
  for (const bend of sheet.flat.bends) {
    near(bend.angleDeg, 90, 1e-6, 'bend angle');
    near(bend.insideRadiusMm, r, 1e-6, 'inside radius');
    near(Math.hypot(bend.line[1][0] - bend.line[0][0], bend.line[1][1] - bend.line[0][1]), 429, 0.001, 'bend line length');
  }
  assert.equal(sheet.flat.bends[0].up, sheet.flat.bends[1].up);
});

test('a flange hole lands where the bend allowance puts it', { skip }, () => {
  const { sheet } = index.published.rail;
  const [t, r, k] = [2.286, 0.8128, 0.37];
  const centre = hole(sheet, 5.5);
  // 13 mm from the outer face: 13 - (r + t) of flat beyond the tangent line, plus half the bend.
  const want = 13 - (r + t) + allowance(90, r, k, t) / 2;
  const gaps = sheet.flat.bends.map((b) => Math.abs(toLine(centre, b.line)));
  near(Math.min(...gaps), want, 0.001, 'hole centre to bend line');
  assert.equal(sheet.flat.cutouts.length, 1, 'the hole through the bend is an outline');

  // Seen from inside the channel (-X looking at +X), +Y runs right and down runs
  // up the page. The hole is at y = -150 on the bottom flange, the bend hole at y = 120.
  const other = sheet.flat.cutouts[0][0];
  const web = sheet.flat.bends.map((b) => b.line[0]).sort((a, b) => Math.abs(b[1] - centre[1]) - Math.abs(a[1] - centre[1]))[0];
  const alongY = other[0] - centre[0];
  const down = centre[1] - web[1];
  near(Math.abs(alongY), 270, 5, 'the two holes are 270 mm apart');
  assert.equal(alongY * down > 0, sheet.flat.bends[0].up, 'the flat is not a mirror image');
});

test('publish writes a labelled STEP, a closed STL and a DXF with only cut lines on the cut layer', { skip }, () => {
  const { sheet, stlFile, stepFile, dxfFile } = index.published.rail;
  assert.deepEqual([stlFile, stepFile, dxfFile], ['rail.stl', 'rail.step', 'rail.dxf']);
  const out = path.join(dir, 'published');
  assert.match(readFileSync(path.join(out, stepFile), 'utf8'), /=\s*PRODUCT\('rail'/);
  const { triangles } = parseStlTriangles(readFileSync(path.join(out, stlFile)));
  assert.equal(analyzeMeshClosure(triangles).openEdges, 0);

  const { header, entities } = readDxf(path.join(out, dxfFile));
  assert.equal(Number(header.$INSUNITS[0]), 4, 'millimetres');
  const on = (layer) => entities.filter((e) => e.layer === layer);
  assert.equal(on('bend_up').length + on('bend_down').length, 2);
  assert.equal(on(sheet.flat.bends[0].up ? 'bend_up' : 'bend_down').length, 2);
  assert.equal(on('cut').filter((e) => e.type === 'CIRCLE').length, 1);
  // The outline is a rectangle: four cut lines, none along a bend tangent.
  assert.equal(on('cut').filter((e) => e.type === 'LINE').length, 4);
  assert.deepEqual([...new Set(entities.map((e) => e.layer))].sort(), ['cut', on('bend_up').length ? 'bend_up' : 'bend_down'].sort());
});

test('the same channel read back from STEP gives the same flat', { skip }, () => {
  const sheet = unfolded('channel');
  const [height, width] = sizes(sheet);
  near(height, 84.3655, 0.01, 'flat height');
  near(width, 429, 0.01, 'flat width');
  assert.equal(sheet.flat.bends.length, 2);
  near(sheet.thicknessMm, 2.286, 1e-4, 'thickness');
  near(sheet.bendRadiusMm, 0.8128, 1e-4, 'radius');
  assert.equal(sheet.source, 'channel.step');
  const lengths = sheet.flat.flanges.map((f) => f.lengthMm).sort((a, b) => a - b);
  near(lengths[0], 12 - 3.0988, 0.001, 'short flange');
  near(lengths[1], 20 - 3.0988, 0.001, 'long flange');
  assert.deepEqual(sheet.flat.flanges.map((f) => f.bendId).sort(), sheet.flat.bends.map((b) => b.id).sort());
});

for (const name of ['l_bracket', 'l_turned']) {
  test(`${name}: every hole keeps its size, place and hand`, { skip }, () => {
    const sheet = unfolded(name);
    const [t, r, k] = [2, 2, 0.4];
    const ba = allowance(90, r, k, t);
    const [height, width] = sizes(sheet);
    near(height, 60, 0.001, 'width of the strip');
    near(width, 46 + ba + 26, 0.001, 'developed length');
    // (distance along the developed inside face, y) from the 3D positions in the fixture
    const want = new Map([[5, [10, 12]], [6, [30, 45]], [4, [46 + ba + (18 - 2), 15]], [3, [46 + ba + (10 - 2), 50]]]);
    assert.equal(sheet.flat.holes.length, 4);
    const dias = [...want.keys()];
    for (const a of dias) {
      for (const b of dias) {
        const [p, q] = [hole(sheet, a), hole(sheet, b)];
        const [u, v] = [want.get(a), want.get(b)];
        near(Math.hypot(p[0] - q[0], p[1] - q[1]), Math.hypot(u[0] - v[0], u[1] - v[1]), 0.001, `${a} to ${b}`);
      }
    }
    // Seen from the inside face the wall folds up, so an upward bend keeps the
    // hand of the 3D part and a downward one mirrors it.
    const flat = turn(hole(sheet, 5), hole(sheet, 6), hole(sheet, 4));
    const folded = turn(want.get(5), want.get(6), want.get(4));
    assert.equal(Math.sign(flat) === Math.sign(folded), sheet.flat.bends[0].up, 'the flat is not a mirror image');
    assert.equal(sheet.flat.flanges.length, 2, 'both legs of an L are flanges');
  });
}

test('bends that are not square, and bends in both directions', { skip }, () => {
  const l45 = unfolded('l_45');
  near(l45.flat.bends[0].angleDeg, 45, 1e-4, 'angle');
  near(sizes(l45)[1], 30 + allowance(45, 3, 0.4, 2) + 25, 0.001, '45 degree L');

  const z = unfolded('z_bracket');
  near(sizes(z)[1], 20 + 15 + 12 + 2 * allowance(90, 1, 0.4, 1.5), 0.001, 'Z');
  assert.notEqual(z.flat.bends[0].up, z.flat.bends[1].up);
  assert.deepEqual(z.flat.flanges.map((f) => Math.round(f.lengthMm)).sort(), [12, 20], 'the middle is not a flange');

  const hat = unfolded('hat');
  near(sizes(hat)[1], 15 + 20 + 40 + 20 + 15 + 4 * allowance(90, 1, 0.4, 1.2), 0.001, 'hat');
  const along = (b) => (sizes(hat)[1] === hat.flat.widthMm ? b.line[0][0] : b.line[0][1]);
  const ups = [...hat.flat.bends].sort((a, b) => along(a) - along(b)).map((b) => b.up);
  assert.equal(ups[0], ups[3]);
  assert.equal(ups[1], ups[2]);
  assert.notEqual(ups[0], ups[1]);
});

test('a box with relieved corners unfolds to a cross', { skip }, () => {
  const sheet = unfolded('relieved_box');
  const grow = 2 * (17 + allowance(90, 1.5, 0.4, 1.5)) - 2 * 3;
  const [height, width] = sizes(sheet);
  near(height, 60 + grow, 0.001, 'short way');
  near(width, 80 + grow, 0.001, 'long way');
  assert.equal(sheet.flat.bends.length, 4);
  assert.equal(new Set(sheet.flat.bends.map((b) => b.up)).size, 1);
  assert.equal(sheet.flat.flanges.length, 4);
});

test('a window across a bend is one cutout and leaves one bend', { skip }, () => {
  const sheet = unfolded('window_across_bend');
  assert.equal(sheet.flat.bends.length, 1);
  assert.equal(sheet.flat.cutouts.length, 1);
  assert.equal(sheet.flat.holes.length, 0);
  // from x = 35 to the tangent at 46, the bend, then z = 2 to z = 15
  const want = 15 * ((46 - 35) + allowance(90, 2, 0.4, 2) + (15 - 2));
  near(Math.abs(loopArea(sheet.flat.cutouts[0])), want, 0.01, 'window area');
});

test('two bend faces on one line between the same flats are one bend', { skip }, () => {
  const sheet = unfolded('notched_z');
  assert.equal(sheet.flat.bends.length, 2);
  assert.equal(sheet.flat.flanges.length, 2);
  for (const { line: [a, b] } of sheet.flat.bends) near(Math.hypot(b[0] - a[0], b[1] - a[1]), 90, 0.001, 'bend line spans the notch');

  // Two bends that share their only flat stay two.
  const curled = unfolded('curled');
  assert.equal(curled.flat.bends.length, 2);
  near(sizes(curled)[1], 40 + 2 * allowance(60, 3, 0.4, 2), 0.001, 'curled strip');
});

test('a flat plate is a sheet with no bends', { skip }, () => {
  const plate = unfolded('plate');
  assert.deepEqual(plate.flat.bends, []);
  assert.deepEqual(plate.flat.flanges, []);
  assert.equal(plate.bendRadiusMm, null);
  near(plate.thicknessMm, 3, 1e-6, 'thickness');
  assert.deepEqual(sizes(plate).map((v) => Math.round(v * 1000) / 1000), [60, 100]);
  assert.equal(plate.flat.holes.length, 1);
  hole(plate, 6.5);
  assert.equal(plate.flat.cutouts.length, 1, 'the slot');
  // Sampled arcs lose area, by less than 0.05 mm along their length.
  const exact = 100 * 60 - (4 - Math.PI) * 64;
  near(loopArea(plate.flat.outline), exact, 0.05 * 2 * Math.PI * 8, 'outline area, counter-clockwise');
  assert.notDeepEqual(plate.flat.outline[0], plate.flat.outline.at(-1), 'the closing point is not repeated');

  assert.deepEqual(index.published.flat_plate.sheet.flat.bends, []);
  hole(index.published.flat_plate.sheet, 6);

  const disc = unfolded('disc');
  assert.equal(disc.flat.holes.length, 0, 'a round outline is not a hole');
  const n = disc.flat.outline.length;
  assert.ok(25 * (1 - Math.cos(Math.PI / n)) <= 0.05, `${n} points on a 25 mm radius`);
});

test('a hole concentric with a round edge is not taken for a bend', { skip }, () => {
  const washer = unfolded('washer');
  near(washer.thicknessMm, 2, 1e-6, 'washer thickness');
  assert.deepEqual(washer.flat.bends, []);
  hole(washer, 10);
  const plate = unfolded('corner_holes');
  near(plate.thicknessMm, 3, 1e-6, 'plate thickness');
  assert.deepEqual(plate.flat.holes.map(({ x, y }) => [x, y]), [[8, 8], [92, 8], [8, 52], [92, 52]]);
});

test('through tapped holes are holes; a blind one is refused', { skip }, () => {
  assert.deepEqual(unfolded('tapped_plate').flat.holes.map((h) => h.diaMm), [5, 5, 5, 5]);
  refused('tapped_blind', /through|thick/i);
});

test('parts that are not one bent sheet are refused with the reason', { skip }, () => {
  refused('fused_channel', /sharp corner/i);
  refused('tee', /sheet/i);
  refused('stepped_plate', /thickness/i);
  refused('dimpled', /formed surface/i);
  refused('tapered_bend', /thickness/i);
  refused('countersunk', /square to the sheet/i);
  refused('hole_through_bend', /square to the sheet/i);
  refused('square_tube', /closed/i);
  refused('round_tube', /flat face/i);
  refused('cube', /sheet/i);
  refused('bar', /sheet/i);
  refused('overlapping', /overlap/i);
  refused('two_plates', /2 solids/i);
});

test('edges that touch when flat are refused with the place and the cure', { skip }, () => {
  refused('touching', /touch along 28\.8 mm when flat/i);
  const { reason } = step('touching');
  assert.match(reason, /relief cut at the end of the bend/i);
  const ends = [...reason.matchAll(/\((-?[\d.]+), (-?[\d.]+)\)/g)].map((m) => [Number(m[1]), Number(m[2])]);
  assert.equal(ends.length, 2);
  near(Math.hypot(ends[0][0] - ends[1][0], ends[0][1] - ends[1][1]), 28.8, 0.02, 'length between the two places');
  // The up wall's corner is 60 + bend + 9 from the lower left of a square blank
  // 60 + bend + 40 across, or as far from the far side when the blank is turned.
  const near1 = 69 + allowance(90, 1, 0.4, 1);
  const across = 100 + allowance(90, 1, 0.4, 1);
  const isCorner = (p) => p.every((v) => Math.min(Math.abs(v - near1), Math.abs(v - (across - near1))) < 0.01);
  assert.ok(ends.some(isCorner), `${JSON.stringify(ends)} has the corner at ${near1}`);
});

test('a file of several solids lists them, and one can be chosen', { skip }, () => {
  const { reason, solids } = step('two_plates');
  assert.deepEqual(solids, [{ index: 1, sizeMm: [20, 20, 2] }, { index: 2, sizeMm: [30, 20, 2] }]);
  assert.match(reason, /1: 20 x 20 x 2 mm/);
  assert.match(reason, /2: 30 x 20 x 2 mm/);
  const second = index.second_solid;
  assert.deepEqual(sizes(second), [20, 30]);
  assert.equal(second.solid, 2);
  assert.equal(step('plate').solid, undefined);
});

test('a flange reports its shortest place, and the shop rule reads it', { skip }, () => {
  const shop = loadShop(null, 'sendcutsend');
  const judge = (sheet) => evaluateSheetRules(sheet, shop).findings.filter((f) => /flange/.test(f.rule));
  // Both have a 30 mm leg; the other one is the wall.
  const wall = (sheet) => sheet.flat.flanges.find((f) => Math.abs(f.lengthMm - 30) > 1e-3);
  const half = allowance(90, 0.8128, 0.37, 2.286) / 2;
  const least = 0.254 * 25.4 - half; // the shop measures from the bend line

  const arc = unfolded('arc_flange');
  near(wall(arc).lengthMm, 20, 0.001, 'farthest edge');
  near(wall(arc).minLengthMm, 3, 0.002, 'bottom of the arc');
  const short = 2 * Math.sqrt(17 ** 2 - (20 - least) ** 2) / 60;
  const shareOf = (sheet) => wall(sheet).lengthsMm.filter((v) => v >= least).length / wall(sheet).lengthsMm.length;
  near(shareOf(arc), 1 - short, 0.011, 'share of the bend that is long enough');
  assert.deepEqual(judge(arc).map((f) => [f.rule, f.severity]), [['flange-support', 'warn']]);
  near(judge(arc)[0].measured, 3 + half, 0.002, 'measured from the bend line');

  const taper = unfolded('tapered_flange');
  near(wall(taper).lengthMm, 8, 0.001, 'tall end');
  near(wall(taper).minLengthMm, 2, 0.002, 'low end');
  near(shareOf(taper), (8 - least) / 6, 0.011, 'share');
  assert.deepEqual(judge(taper).map((f) => [f.rule, f.severity]), [['min-flange', 'fail']]);

  for (const name of ['channel', 'hat', 'relieved_box', 'curled']) {
    for (const f of unfolded(name).flat.flanges) {
      near(f.minLengthMm, f.lengthMm, 0.001, `${name} ${f.id} is square`);
      assert.equal(f.lengthsMm, undefined, 'a square flange needs no profile');
    }
  }
});

test('no cut line crosses the blank or follows a bend edge', { skip }, () => {
  const sheet = unfolded('window_channel');
  assert.equal(sheet.flat.bends.length, 2);
  assert.equal(sheet.flat.cutouts.length, 1);
  const loops = [sheet.flat.outline, ...sheet.flat.cutouts];
  const segments = loops.flatMap((loop) => loop.map((p, i) => [p, loop[(i + 1) % loop.length]]));
  const gap = ([x, y], [[ax, ay], [bx, by]]) => {
    const [dx, dy] = [bx - ax, by - ay];
    const u = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)));
    return Math.hypot(x - ax - u * dx, y - ay - u * dy);
  };
  const { entities } = readDxf(path.join(dir, 'sheets', 'window_channel.dxf'));
  const cut = entities.filter((e) => e.layer === 'cut');
  assert.ok(cut.every((e) => e.type === 'LINE'), 'only straight cuts in this part');
  const lines = cut.map(({ codes }) => [[Number(codes[10][0]), Number(codes[20][0])], [Number(codes[11][0]), Number(codes[21][0])]]);
  const half = allowance(90, 0.8128, 0.4, 2.286) / 2;
  let total = 0;
  for (const [a, b] of lines) {
    total += Math.hypot(b[0] - a[0], b[1] - a[1]);
    for (let i = 0; i <= 10; i += 1) {
      const p = [a[0] + (b[0] - a[0]) * i / 10, a[1] + (b[1] - a[1]) * i / 10];
      assert.ok(Math.min(...segments.map((s) => gap(p, s))) < 1e-3, `cut line ${JSON.stringify([a, b])} leaves the edge of the blank`);
    }
    for (const bend of sheet.flat.bends) {
      for (const at of [-half, 0, half]) {
        const onIt = [a, b].every((p) => Math.abs(toLine(p, bend.line) - at) < 0.01);
        assert.equal(onIt, false, `cut line ${JSON.stringify([a, b])} follows bend ${bend.id}`);
      }
    }
  }
  const edge = segments.reduce((sum, [a, b]) => sum + Math.hypot(b[0] - a[0], b[1] - a[1]), 0);
  near(total, edge, 0.001, 'every edge is cut once');
});

test('flat areas account for the whole volume of the part', { skip }, () => {
  // Without cutouts across a bend: volume = t * (flat area + bend length * angle * (1/2 - k) * t).
  for (const [name, k] of [['channel', 0.37], ['l_bracket', 0.4], ['z_bracket', 0.4], ['hat', 0.4], ['relieved_box', 0.4]]) {
    const sheet = unfolded(name);
    const t = sheet.thicknessMm;
    let area = loopArea(sheet.flat.outline);
    for (const h of sheet.flat.holes) area -= Math.PI * h.diaMm ** 2 / 4;
    for (const { line: [a, b], angleDeg } of sheet.flat.bends) {
      area += Math.hypot(b[0] - a[0], b[1] - a[1]) * (angleDeg * Math.PI / 180) * (0.5 - k) * t;
    }
    near(area * t / index.volume[name], 1, 1e-5, `${name} volume ratio`);
  }
});

test('publish: no sheet, a sheet that is not the part, a sharp sheet', { skip }, () => {
  const out = path.join(dir, 'published');
  const plain = index.published.no_sheet;
  assert.equal(plain.sheet, null);
  assert.equal(plain.dxfFile, null);
  assert.equal(existsSync(path.join(out, 'no_sheet.sheet.json')), false);
  assert.ok(existsSync(path.join(out, 'no_sheet.step')));

  assert.equal(index.published.late_hole.sheet.unfoldable, false);
  assert.match(index.published.late_hole.sheet.reason, /volume/i);
  assert.equal(index.published.sharp_sheet.sheet.unfoldable, false);
  assert.match(index.published.sharp_sheet.sheet.reason, /sharp corner/i);
  assert.ok(existsSync(path.join(out, 'sharp_sheet.stl')), 'the part is still published');

  for (const stale of ['was_sheet.sheet.json', 'was_sheet.dxf']) {
    assert.equal(existsSync(path.join(out, stale)), false, `${stale} of the earlier publish is gone`);
  }
});

test('step_sheet.py exits 0 for a sheet and a refusal, 2 for a crash', { skip, timeout: 120000 }, async () => {
  const out = path.join(dir, 'cli');
  const run = (file, name, k = '0.37') => python([STEP_SHEET, '--step', path.join(dir, 'step', file), '--out', out, '--name', name, '--k-factor', k]);
  const read = (name) => JSON.parse(readFileSync(path.join(out, `${name}.sheet.json`), 'utf8'));

  const good = await run('channel.step', 'part');
  assert.equal(good.code, 0, good.stderr);
  assert.equal(read('part').material, null);
  assert.ok(existsSync(path.join(out, 'part.dxf')));

  const bad = await run('fused_channel.step', 'part');
  assert.equal(bad.code, 0, bad.stderr);
  assert.equal(read('part').unfoldable, false);
  assert.equal(existsSync(path.join(out, 'part.dxf')), false, 'the DXF of the earlier shape is gone');

  const missing = await run('nothing.step', 'part');
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /nothing\.step/);
  assert.equal(existsSync(path.join(out, 'part.sheet.json')), false, 'no stale result after a crash');
  const second = await python([STEP_SHEET, '--step', path.join(dir, 'step', 'two_plates.step'), '--out', out, '--name', 'second', '--k-factor', '0.4', '--solid', '2']);
  assert.equal(second.code, 0, second.stderr);
  assert.deepEqual(sizes(read('second')), [20, 30]);
  assert.equal((await run('channel.step', 'part', '1.5')).code, 2, 'k-factor out of range');
  assert.equal((await run('channel.step', '../part')).code, 2, 'unsafe name');
});

// Invented plates with round holes, as the triangles that an exporter would write.
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { ShapeUtils, Vector2 } from 'three';
import { boxTris, card, put, score, start, startProject, stlOf } from './design-server.mjs';

const circle = ({ x, y, d, segments = 48, start = 0 }) => Array.from({ length: segments }, (_, i) => {
  const a = start + (i * 2 * Math.PI) / segments;
  return [x + (d / 2) * Math.cos(a), y + (d / 2) * Math.sin(a)];
});

/** A flat outline (counter-clockwise) with holes { x, y, d, segments, start }, between two heights. */
export function plateTris(outline, holes = [], z0 = 0, z1 = 3) {
  const rings = [outline, ...holes.map((h) => circle(h).reverse())];
  const points = rings.flat();
  const faces = ShapeUtils.triangulateShape(...[rings[0], rings.slice(1)].map((v, i) => (i ? v.map((r) => r.map((p) => new Vector2(...p))) : v.map((p) => new Vector2(...p)))));
  const tris = [];
  for (const [a, b, c] of faces) {
    tris.push([a, b, c].map((i) => [...points[i], z1]), [a, c, b].map((i) => [...points[i], z0]));
  }
  for (const ring of rings) ring.forEach((p, i) => {
    const q = ring[(i + 1) % ring.length];
    tris.push([[...p, z0], [...q, z0], [...q, z1]], [[...p, z0], [...q, z1], [...p, z1]]);
  });
  return tris;
}

export const rect = (w, h) => [[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]];
export const CORNERS = [[-50, -30], [50, -30], [50, 30], [-50, 30]];
export const holesAt = (places, d, more = {}) => places.map(([x, y]) => ({ x, y, d, ...more }));

/** 120 x 80 mm with a hole of 4.5 mm in each corner and a bore of 30 mm. */
export const cornerPlate = ({ d = 4.5, z0 = 10, z1 = 16, corners = CORNERS, bore = 30, segments = 48, start = 0 } = {}) => (
  plateTris(rect(120, 80), [...holesAt(corners, d, { segments, start }), ...(bore ? [{ x: 0, y: 0, d: bore, segments, start }] : [])], z0, z1));

// ---------- meshes that fool a volume ----------

const quad = (a, b, c, d) => [[a, b, c], [a, c, d]];
const flip = (tris) => tris.map(([a, b, c]) => [a, c, b]);
const at = ([x0, y0, x1, y1], z) => [[x0, y0, z], [x1, y0, z], [x1, y1, z], [x0, y1, z]];
const between = (low, high) => low.flatMap((_, k) => quad(low[k], low[(k + 1) % 4], high[(k + 1) % 4], high[k]));
/** A ring between two rectangles at height z, facing up or down. */
const ring = (o, i, z, up) => (up ? between(at(o, z), at(i, z)) : flip(between(at(o, z), at(i, z))));
const cap = (r, z, up) => (up ? quad(...at(r, z)) : flip(quad(...at(r, z))));
const LID = [0, 0, 40, 40];

/** The 40 x 40 x 5 mm lid with a hollow that a vent of 0.01 mm joins to the top. */
export function ventedLid() {
  const [inner, vent] = [[2, 2, 38, 38], [19.995, 19.995, 20.005, 20.005]];
  return [
    ...cap(LID, 11, false), ...between(at(LID, 11), at(LID, 16)), ...ring(LID, vent, 16, true),
    ...flip([...cap(inner, 12, false), ...between(at(inner, 12), at(inner, 15)), ...ring(inner, vent, 15, true), ...between(at(vent, 15), at(vent, 16))]),
  ];
}

/** The lid with a lump on top that is inside out, because the neck between them turns over. */
export function crossingLid({ turn = 0, mirrored = true, neck = 4 } = {}) {
  const hole = [20 - neck / 2, 20 - neck / 2, 20 + neck / 2, 20 + neck / 2];
  const low = at(hole, 16);
  const high = [...at(hole, 17)].reverse();
  const walls = between(low, low.map((_, k) => high[(k + turn) % 4]));
  return [
    ...cap(LID, 11, false), ...between(at(LID, 11), at(LID, 16)), ...ring(LID, hole, 16, true), ...(mirrored ? walls : flip(walls)),
    ...flip([...ring(LID, hole, 17, false), ...between(at(LID, 17), at(LID, 19)), ...cap(LID, 19, true)]),
  ];
}

// ---------- a project with a carded plate ----------

export const mass = (part, limit = 1e6) => ({ id: `${part}-mass`, metric: `${part}.massG`, op: '<=', limit, unit: 'g', why: 'budget' });
/**
 * A plate on a base with an approved card, and a knob beside it that gives a trial an honest goal.
 * `plate` is a triangle list, and `more` are further files.
 */
export const plateProject = (plate, more = {}) => ({
  '.gitignore': '.cad-ide/\n.viewer_cache/\n',
  'cad-ide.json': { materials: { overrides: [{ pattern: '.*', material: '6061-T6', process: 'cnc' }] } },
  'mesh/base.stl': stlOf(plateTris(rect(120, 80), [], 0, 9)), 'mesh/plate.stl': stlOf(plate), 'mesh/knob.stl': stlOf(boxTris([200, 0, 0], [220, 20, 20])),
  'design/checks.json': { schema: 1, checks: [mass('knob'), mass('plate'), { id: 'hits', metric: 'geometry.interferences', op: '<=', limit: 0, unit: 'count', why: 'must go together' }] },
  'design/cards/base-plate.json': card({ id: 'base-plate', title: 'Plate on base', a: { part: 'base' }, b: { part: 'plate' } }),
  'design/cards/base-knob.json': card({ id: 'base-knob', title: 'Knob beside base', a: { part: 'base' }, b: { part: 'knob' } }),
  ...more,
});
export const LIGHTER_KNOB = { title: 'Lighter knob', goal: { metric: 'knob.massG', direction: 'down', minDelta: 1 }, mayWorsen: [] };
export const smallKnob = () => stlOf(boxTris([200, 0, 0], [220, 20, 15]));

/** A trial of a lighter knob that also changes `files`; an entry of null deletes. Returns { p, trial, score }. */
export async function knobTrial(t, project, files, { options = {}, goal = LIGHTER_KNOB } = {}) {
  const p = await startProject(t, project, options);
  await p.agree();
  const trial = await start(p, goal);
  for (const [name, data] of Object.entries(files)) if (data === null) await rm(path.join(trial.projectDir, name));
  await put(trial.projectDir, { 'mesh/knob.stl': smallKnob(), ...Object.fromEntries(Object.entries(files).filter(([, data]) => data !== null)) });
  p.commit(trial.worktreePath, 'lighter knob');
  return { p, trial, score: await score(p, trial.id) };
}

export const moved = (tris, by) => tris.map((t) => t.map((p) => p.map((v, i) => v + by[i])));
export const flatList = (tris) => Float32Array.from(tris.flat(2));

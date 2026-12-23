// Whether a flat pattern belongs to the mesh beside it.
//
// The shop rules judge the flat pattern, and the weight, gaps and picture come from the mesh. When the
// two are different parts, a clean result for one says nothing about the other. The pattern is folded up
// and laid over the mesh, and the two surfaces are compared in both directions: outline, holes, cutouts
// and the way each bend goes.
import { compareSurfaces } from './mesh-compare.mjs';
import { cylindersOf, matchCylinders } from './mesh-features.mjs';
import { foldSheet, layOver } from './sheet-fold.mjs';

const AMOUNT = 0.01; // share by which volume and area may differ: curves are cut into facets
export const SHEET_MM = 0.15; // the pattern stores curves within 0.05 mm, and the mesh has facets of its own
const HOLES = { diameterMm: 0.05, placeMm: 0.1, endsMm: 2 * SHEET_MM };

const loopArea = (loop) => loop.reduce((sum, [x, y], i) => {
  const [u, v] = loop[(i + 1) % loop.length];
  return sum + (x * v - u * y) / 2;
}, 0);
const loopLength = (loop) => loop.reduce((sum, p, i) => sum + Math.hypot(loop[(i + 1) % loop.length][0] - p[0], loop[(i + 1) % loop.length][1] - p[1]), 0);
const circle = ({ x, y, diaMm }) => Array.from({ length: 64 }, (_, i) => {
  const r = (diaMm / 2) * Math.sqrt((Math.PI / 32) / Math.sin(Math.PI / 32)); // a polygon with the area of the circle
  return [x + r * Math.cos((i * Math.PI) / 32), y + r * Math.sin((i * Math.PI) / 32)];
});

const apart = (a, b, share) => Math.abs(a - b) > share * Math.max(Math.abs(a), Math.abs(b));
const round = (v) => Number(v.toPrecision(4));
const mm = (v) => Number(v.toFixed(2)) + 0;
const at = (p) => `(${p.map(mm).join(', ')})`;
const again = 'Build the part again, or remove the old files beside it';

/** What differs, once the folded pattern lies on the mesh; empty when it is the same part. */
function differences(fold, mesh, tolMm) {
  const { resized, moved, gone, added } = matchCylinders(cylindersOf(fold), cylindersOf(mesh), HOLES);
  const holes = (list) => list.filter((x) => (x.before ?? x.after).isHole && (x.before ?? x.after).isFull);
  const surface = compareSurfaces(fold, mesh, { tolMm });
  const sure = [
    ...holes(resized).map(({ before, after }) => `the hole at ${at(after.centreMm)} is ${mm(2 * before.radiusMm)} mm in the flat pattern and ${mm(2 * after.radiusMm)} mm in the part`),
    ...holes(moved).map(({ before, after }) => `the ${mm(2 * after.radiusMm)} mm hole at ${at(after.centreMm)} is ${mm(Math.hypot(...after.centreMm.map((v, i) => v - before.centreMm[i])))} mm from where the flat pattern has it`),
  ];
  if (!surface.complete) return ['the mesh has too many triangles to compare all of it'];
  if (surface.same) return sure; // a hole that is wider by less than the tolerance still counts
  const words = [
    ...sure,
    ...holes(gone).map(({ before }) => `the part has no ${mm(2 * before.radiusMm)} mm hole at ${at(before.centreMm)}`),
    ...holes(added).map(({ after }) => `the flat pattern has no ${mm(2 * after.radiusMm)} mm hole at ${at(after.centreMm)}`),
  ];
  if (words.length) return words;
  return [`its edges or bends are up to ${mm(surface.maxMm)} mm from those of the part, most at ${at(surface.atMm)}`];
}

/**
 * Why the sheet does not describe the mesh, or null. `mesh` is what meshFacts returns, and `tris` its
 * triangles as a list of nine numbers each.
 */
export function sheetMismatch(sheet, mesh, tris) {
  const { flat, thicknessMm: t, kFactor } = sheet;
  if (!flat || !Array.isArray(flat.outline) || !(t > 0)) return null; // the sheet rules report that
  if (mesh.volumeMm3 === null) return `The mesh cannot be compared with its flat pattern: ${mesh.volumeProblem}`;
  const turned = (loop, sign) => (Math.sign(loopArea(loop)) === sign ? loop : [...loop].reverse());
  const loops = [turned(flat.outline, 1), ...[...(flat.cutouts ?? []), ...(flat.holes ?? []).map(circle)].map((loop) => turned(loop, -1))];
  // A bend is longer in the middle of the sheet than on the line that the flat length is taken from.
  const bend = (flat.bends ?? []).reduce((s, b) => s + ((Math.abs(b.angleDeg) * Math.PI) / 180) * (0.5 - (kFactor ?? 0.5)) * t
    * Math.hypot(b.line[1][0] - b.line[0][0], b.line[1][1] - b.line[0][1]), 0);
  const face = loops.reduce((s, loop) => s + loopArea(loop), 0) + bend;
  const volume = face * t;
  const area = 2 * face + loops.reduce((s, loop) => s + loopLength(loop), 0) * t;
  if (![volume, area].every((v) => Number.isFinite(v) && v > 0)) return null;
  const differ = (what, a, b, unit) => `The flat pattern does not belong to this mesh: its ${what} is ${round(a)} ${unit} and the mesh has ${round(b)} ${unit}. ${again}`;
  if (apart(volume, mesh.volumeMm3, AMOUNT)) return differ('volume', volume, mesh.volumeMm3, 'mm³');
  if (apart(area, mesh.areaMm2, 2 * AMOUNT)) return differ('surface', area, mesh.areaMm2, 'mm²');

  const tolMm = Math.min(SHEET_MM, t / 4);
  let laid;
  try { laid = layOver(foldSheet(sheet), tris, tolMm); } catch (err) { return `The flat pattern cannot be folded up to compare it with the mesh: ${err.message}. ${again}`; }
  if (!laid || laid.apart > 0.5) return `The flat pattern does not belong to this mesh: folded up, it has another shape, or it is the mirror image. ${again}`;
  const words = differences(laid.tris, tris, tolMm);
  return words.length ? `The flat pattern does not belong to this mesh: ${words.slice(0, 3).join('; ')}${words.length > 3 ? `; and ${words.length - 3} more differences` : ''}. ${again}` : null;
}

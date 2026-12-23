// Compares the changed meshes of a trial with those it started from, and finds out which joints that
// touches. `read(which, fact)` gives the bytes of a file: which is "before" or "after".
import { buildTriangleBvh, checkMeshPairCollision, parseStlTriangles } from '../geometry-verify.mjs';
import { compareMeshes, pictureOf, reachesPart } from '../mesh-diff.mjs';

export const NEAR_JOINT_MM = 5; // a change this much farther away than the gap of a joint is still near it
const SAME_MM = 0.002; // sizes and places are the same up to here; STL corners are 32-bit numbers
const MAX_CACHED = 200;

const cache = new Map(); // hashes of both files -> what compareMeshes said
const pause = () => new Promise(setImmediate); // other requests get their turn between large meshes

/**
 * How far a part moved on each axis, whatever else changed: a side that both ends of the part followed
 * is a move; an end that stayed is a change of size.
 */
export function shiftOf(before, after) {
  return before.minMm.map((min, i) => {
    const low = after.minMm[i] - min;
    const high = low + after.sizeMm[i] - before.sizeMm[i];
    if (Math.sign(low) !== Math.sign(high)) return 0;
    const both = Math.abs(low) < Math.abs(high) ? low : high;
    return Math.abs(both) <= SAME_MM ? 0 : both;
  });
}

const trianglesOf = (data) => {
  const { triangles } = parseStlTriangles(data);
  if (!triangles?.length) throw new Error('it has no triangles');
  return triangles;
};

/**
 * Compare two versions of one file, given as { file, sha256, sizeMm, minMm }. The result is that of
 * compareMeshes; its kind is "unread" for a file that is no STL mesh, and "unknown" with a reason in
 * `words` when the two could not be laid side by side.
 */
export async function diffOf(before, after, read) {
  const none = { complete: false, allPieces: false, maxMm: null, atMm: null, facetMm: 0, holes: null, holesChanged: false, depthChanged: false, features: [], key: [], gone: [], added: [], shiftMm: null };
  if (!/\.stl$/i.test(before.file) || !/\.stl$/i.test(after.file)) return { ...none, kind: 'unread', words: ['other content; only STL meshes can be compared'] };
  const key = `${before.sha256}:${after.sha256}`;
  if (cache.has(key)) return cache.get(key);
  await pause();
  const [was, is] = [await read('before', before), await read('after', after)];
  if (!was) return { ...none, kind: 'unknown', words: ['the file it had at the start is not kept any more, so what changed cannot be shown'] };
  if (!is) return { ...none, kind: 'unknown', words: ['the file cannot be read'] };
  let diff;
  try {
    const sized = before.sizeMm && after.sizeMm && before.sizeMm.every((v, i) => Math.abs(v - after.sizeMm[i]) <= SAME_MM);
    diff = compareMeshes(trianglesOf(was), trianglesOf(is), { shiftMm: sized ? shiftOf(before, after) : null });
  } catch (err) {
    return { ...none, kind: 'unknown', words: [`the two could not be compared: ${err.message}`] };
  }
  if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value);
  cache.set(key, diff);
  return diff;
}

/** Line drawings of a part before and after; null when one of the two cannot be read. */
export async function pictureFor(before, after, read) {
  const [was, is] = [await read('before', before), await read('after', after)];
  if (!was || !is) return null;
  return pictureOf(trianglesOf(was), trianglesOf(is), await diffOf(before, after, read));
}

const isProven = (diff) => !diff || diff.kind === 'same' || diff.kind === 'coarser';

/**
 * Whether the changes of a and b can matter in the joint between them. `a` and `b` are { before, after,
 * diff }, with `diff` null for a part that did not change. True also whenever it cannot be told.
 */
export async function jointTouched(a, b, read) {
  if (isProven(a.diff) && isProven(b.diff)) return false;
  if (a.diff?.kind === 'moved' && b.diff?.kind === 'moved' && a.diff.shiftMm.every((v, i) => Math.abs(v - b.diff.shiftMm[i]) <= 0.01)) return false; // together
  const trees = {};
  try {
    for (const [name, side] of [['a', a], ['b', b]]) {
      for (const which of side.diff ? ['before', 'after'] : ['after']) trees[name + which] = buildTriangleBvh(trianglesOf(await read(which, side[which])));
      if (!side.diff) trees[`${name}before`] = trees[`${name}after`];
    }
  } catch { return true; }
  for (const which of ['before', 'after']) {
    await pause();
    const [x, y] = [trees[`a${which}`], trees[`b${which}`]];
    const gap = checkMeshPairCollision(x, y).clearanceMm;
    const near = (Number.isFinite(gap) ? Math.max(0, gap) : 0) + NEAR_JOINT_MM;
    if ((a.diff && reachesPart(a.diff, y, near)) || (b.diff && reachesPart(b.diff, x, near))) return true;
  }
  return false;
}

// Cross-section of a triangle mesh by a plane.
//
// The outline is chained through shared mesh vertices and edges, not by matching end points, so a
// closed mesh always gives closed loops. A chain that does not close is reported, never bridged.
// Zero external dependencies; pure ESM (Node and browser).

const isVec3 = (v) => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a) => {
  const len = Math.hypot(...a);
  return a.map((x) => x / len + 0); // + 0 turns -0 into 0
};

/**
 * In-plane axes for a section normal: right-handed (u x v = n), seen from the tip of the normal,
 * with v following part +Z, or +Y when the plane is horizontal. Two parts cut by one plane share it.
 */
export function planeBasis(normal) {
  if (!isVec3(normal) || !(Math.hypot(...normal) > 1e-12)) throw new TypeError('Section normal must be a non-zero [x, y, z]');
  const n = unit(normal);
  const up = Math.abs(n[2]) > 0.999 ? [0, 1, 0] : [0, 0, 1];
  const u = unit(cross(up, n));
  return { u, v: unit(cross(n, u)), n };
}

/**
 * Cut a packed triangle list (9 numbers per triangle, as from parseStlTriangles) with a plane.
 *
 * Returns { loops, open, openChains }. Points are [u, v] in mm from `origin`, on planeBasis(normal).
 * Fill the loops with the even-odd rule: holes and nested parts are separate loops. `open` counts the
 * chains that did not close because the mesh has gaps; `openChains` holds them for display.
 *
 * A face lying on the plane counts as cut material, whichever way the normal points. Touching the
 * plane at a point or along an edge is not a section.
 */
export function sectionMesh(triangles, { origin, normal } = {}) {
  if (!(Array.isArray(triangles) || ArrayBuffer.isView(triangles)) || triangles.length % 9 !== 0) {
    throw new TypeError('sectionMesh expects 9 numbers per triangle');
  }
  if (!isVec3(origin)) throw new TypeError('Section origin must be a finite [x, y, z]');
  const { u, v, n } = planeBasis(normal);

  // A few float32 steps at this part's size: enough for STL rounding, far below any real gap.
  let scale = Math.max(...origin.map(Math.abs));
  for (let i = 0; i < triangles.length; i++) {
    const x = Math.abs(triangles[i]);
    if (!Number.isFinite(x)) throw new TypeError('Mesh coordinates must be finite');
    if (x > scale) scale = x;
  }
  const tol = Math.max(1e-6, scale * 2 ** -21);

  const height = (i) => (triangles[i] - origin[0]) * n[0] + (triangles[i + 1] - origin[1]) * n[1]
    + (triangles[i + 2] - origin[2]) * n[2];
  const weld = createWelder(tol);
  const vertices = weld.points;
  const heights = [];
  const vertexAt = (i) => {
    const id = weld.add([triangles[i], triangles[i + 1], triangles[i + 2]]);
    if (heights[id] === undefined) {
      const d = dot(vertices[id].map((x, k) => x - origin[k]), n);
      heights[id] = Math.abs(d) <= tol ? 0 : d;
    }
    return id;
  };

  // Outline = where material just below the plane is cut, plus faces on the plane that have material
  // only above it. Segments met twice cancel, which removes the seams between the two.
  const nodes = new Map(); // key -> [u, v]
  const segments = new Map(); // key -> { a, b, count }
  let cutsEdges = false;
  const project = (p) => {
    const r = p.map((x, k) => x - origin[k]);
    return [dot(r, u), dot(r, v)];
  };
  const vertexNode = (id) => {
    const key = `v${id}`;
    if (!nodes.has(key)) nodes.set(key, project(vertices[id]));
    return key;
  };
  const edgeNode = (i, j) => {
    if (heights[i] === 0) return vertexNode(i);
    if (heights[j] === 0) return vertexNode(j);
    const [lo, hi] = i < j ? [i, j] : [j, i];
    const key = `e${lo},${hi}`;
    if (!nodes.has(key)) {
      const t = heights[lo] / (heights[lo] - heights[hi]);
      nodes.set(key, project(vertices[lo].map((x, k) => x + t * (vertices[hi][k] - x))));
    }
    return key;
  };
  const addSegment = (a, b) => {
    if (a === b) return;
    const key = a < b ? `${a}|${b}` : `${b}|${a}`;
    const segment = segments.get(key);
    if (segment) segment.count++;
    else segments.set(key, { a, b, count: 1 });
  };

  const seen = new Set();
  for (let t = 0; t < triangles.length; t += 9) {
    const [d0, d1, d2] = [height(t), height(t + 3), height(t + 6)];
    if (Math.min(d0, d1, d2) > 4 * tol || Math.max(d0, d1, d2) < -4 * tol) continue;
    const ids = [vertexAt(t), vertexAt(t + 3), vertexAt(t + 6)];
    const [a, b, c] = ids;
    if (a === b || b === c || c === a) continue;
    const first = ids.indexOf(Math.min(a, b, c));
    const triangleKey = `${ids[first]},${ids[(first + 1) % 3]},${ids[(first + 2) % 3]}`;
    if (seen.has(triangleKey)) continue; // the same facet written twice
    seen.add(triangleKey);

    const below = ids.filter((id) => heights[id] < 0);
    const rest = ids.filter((id) => heights[id] >= 0);
    if (below.length === 1) {
      addSegment(edgeNode(below[0], rest[0]), edgeNode(below[0], rest[1]));
    } else if (below.length === 2) {
      addSegment(edgeNode(below[0], rest[0]), edgeNode(below[1], rest[0]));
    } else if (below.length === 0 && ids.every((id) => heights[id] === 0)) {
      const [pa, pb, pc] = ids.map((id) => vertices[id]);
      const facing = dot(cross(pb.map((x, k) => x - pa[k]), pc.map((x, k) => x - pa[k])), n);
      if (facing < 0) for (let k = 0; k < 3; k++) addSegment(vertexNode(ids[k]), vertexNode(ids[(k + 1) % 3]));
    }
    if (below.length && rest.some((id) => heights[id] > 0)) cutsEdges = true;
  }

  let live = [...segments.values()].filter((s) => s.count % 2);
  // A sheet written with both sides cancels completely. Show it rather than reporting empty space.
  if (!live.length && cutsEdges) live = [...segments.values()];
  return trace(live, nodes, tol);
}

/** Give points within `tol` of each other one id. */
function createWelder(tol) {
  const points = [];
  const exact = new Map();
  const cells = new Map();
  const cellOf = (p) => p.map((x) => Math.floor(x / tol));
  return {
    points,
    add(p) {
      const exactKey = p.join();
      const known = exact.get(exactKey);
      if (known !== undefined) return known;
      const cell = cellOf(p);
      let id;
      for (let k = 0; k < 3 ** p.length && id === undefined; k++) {
        const key = cell.map((x, i) => x + (Math.floor(k / 3 ** i) % 3) - 1).join();
        id = cells.get(key)?.find((q) => Math.hypot(...points[q].map((x, i) => x - p[i])) <= tol);
      }
      if (id === undefined) {
        id = points.push(p) - 1;
        const key = cell.join();
        if (cells.has(key)) cells.get(key).push(id);
        else cells.set(key, [id]);
      }
      exact.set(exactKey, id);
      return id;
    },
  };
}

/** Chain segments into simple loops and open chains. */
function trace(segments, nodes, tol) {
  // An edge split on one side only leaves two loose ends at the same place; join those, and no others.
  const degree = new Map();
  for (const { a, b } of segments) for (const key of [a, b]) degree.set(key, (degree.get(key) || 0) + 1);
  const ends = createWelder(tol);
  const alias = new Map();
  const nodeAtEnd = [];
  for (const [key, count] of degree) {
    if (count % 2 === 0) continue;
    const id = ends.add(nodes.get(key));
    nodeAtEnd[id] ??= key;
    alias.set(key, nodeAtEnd[id]);
  }

  const links = new Map();
  const link = (from, to, segment) => {
    if (!links.has(from)) links.set(from, []);
    links.get(from).push({ to, segment });
  };
  for (const segment of segments) {
    const a = alias.get(segment.a) ?? segment.a;
    const b = alias.get(segment.b) ?? segment.b;
    if (a === b) continue;
    link(a, b, segment);
    link(b, a, segment);
  }

  const used = new Set();
  const next = (key) => {
    const list = links.get(key);
    while (list.length) {
      const step = list.pop();
      if (!used.has(step.segment)) {
        used.add(step.segment);
        return step.to;
      }
    }
    return null;
  };

  const loops = [];
  const openChains = [];
  const walk = (start) => {
    const chain = [start];
    const position = new Map([[start, 0]]);
    for (let key = next(start); key !== null; key = next(key)) {
      if (position.has(key)) { // back at a visited node: split the loop off
        const loop = chain.splice(position.get(key) + 1);
        for (const k of loop) position.delete(k);
        const points = simplify([key, ...loop].map((k) => nodes.get(k)), tol, true);
        if (points.length > 2) loops.push(points);
      } else {
        position.set(key, chain.push(key) - 1);
      }
    }
    if (chain.length > 1) openChains.push(simplify(chain.map((k) => nodes.get(k)), tol, false));
  };
  // Loose ends first, so that what is left can only be loops.
  const loose = [...links].filter(([, list]) => list.length % 2).map(([key]) => key);
  for (const key of [...loose, ...links.keys()]) walk(key);
  return { loops, open: openChains.length, openChains };
}

/** Drop points that lie on a straight run, such as where the plane crosses a face diagonal. */
function simplify(points, tol, closed) {
  let run = points;
  if (closed) {
    // Start at the point farthest from the first one: that is always a true corner.
    const far = points.reduce((best, p, i) => (distance(p, points[0]) > distance(points[best], points[0]) ? i : best), 0);
    run = [...points.slice(far), ...points.slice(0, far), points[far]];
  }
  const kept = [run[0]];
  let anchor = 0;
  for (let i = 2; i < run.length; i++) {
    for (let k = anchor + 1; k < i; k++) {
      if (distanceToSegment(run[k], run[anchor], run[i]) > tol) {
        anchor = i - 1;
        kept.push(run[anchor]);
        break;
      }
    }
  }
  if (!closed) kept.push(run[run.length - 1]);
  return kept.map((p) => p.map((x) => x + 0));
}

const distance = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]);

function distanceToSegment(p, a, b) {
  const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
  const len2 = dx * dx + dy * dy;
  const t = len2 ? Math.min(1, Math.max(0, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2)) : 0;
  return distance(p, [a[0] + t * dx, a[1] + t * dy]);
}

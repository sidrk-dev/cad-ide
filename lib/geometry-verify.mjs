// Pure Node.js ESM geometry verification, BVH collision/distance queries,
// tool-access sweep, BVH wall-thickness probing, and multi-process robotics
// DFM rule packs (FDM, CNC 3-axis, sheet metal, ISO bores).
// Zero external dependencies.

const EPS = 1e-8;
const DEG2RAD = Math.PI / 180;

const CARDINAL_AXES = Object.freeze({
  '+X': [1, 0, 0],
  '-X': [-1, 0, 0],
  '+Y': [0, 1, 0],
  '-Y': [0, -1, 0],
  '+Z': [0, 0, 1],
  '-Z': [0, 0, -1],
});

const SEVERITY_RANK = Object.freeze({ fail: 0, warn: 1, info: 2 });

function roundTo(n, decimals = 4) {
  if (!Number.isFinite(n)) return n;
  const f = 10 ** decimals;
  const r = Math.round(n * f) / f;
  return Object.is(r, -0) ? 0 : r;
}

function normalizeVec3(v) {
  if (typeof v === 'string') {
    const upper = v.trim().toUpperCase();
    if (CARDINAL_AXES[upper]) return [...CARDINAL_AXES[upper]];
    const parts = upper.split(/\s+/).map(Number);
    if (parts.length === 3 && parts.every(Number.isFinite)) v = parts;
    else throw new TypeError(`Invalid axis vector: ${v}`);
  }
  const len = Math.hypot(v[0], v[1], v[2]);
  if (!Number.isFinite(len) || len < 1e-12) {
    throw new TypeError('Axis vector must be non-zero and finite');
  }
  return [v[0] / len, v[1] / len, v[2] / len];
}

function asFloat32Tris(input) {
  if (input instanceof Float32Array) return input;
  if (input && input.triangles instanceof Float32Array) return input.triangles;
  throw new TypeError('Expected Float32Array of triangle vertex coordinates (9 floats per tri)');
}

function computeBounds(tris) {
  const triCount = (tris.length / 9) | 0;
  if (triCount === 0) {
    return { min: [0, 0, 0], max: [0, 0, 0] };
  }
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < triCount * 9; i += 3) {
    const x = tris[i], y = tris[i + 1], z = tris[i + 2];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
}

// ============================================================================
// 1. STL Parser & Transform
// ============================================================================

function toUint8View(buffer) {
  if (typeof buffer === 'string') {
    return new TextEncoder().encode(buffer);
  }
  if (buffer instanceof ArrayBuffer) {
    return new Uint8Array(buffer);
  }
  if (ArrayBuffer.isView(buffer)) {
    return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  }
  throw new TypeError('parseStlTriangles expects a Buffer, Uint8Array, ArrayBuffer, or ASCII string');
}

/**
 * Parse binary or ASCII STL into a packed Float32Array (9 floats per triangle).
 * Returns { triangles, count, bounds }.
 */
export function parseStlTriangles(buffer) {
  if (typeof buffer === 'string') {
    return parseAsciiStl(buffer);
  }
  const bytes = toUint8View(buffer);
  if (bytes.byteLength >= 84) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const triCount = dv.getUint32(80, true);
    if (84 + triCount * 50 === bytes.byteLength) {
      const triangles = new Float32Array(triCount * 9);
      let off = 84;
      let dst = 0;
      for (let i = 0; i < triCount; i++) {
        off += 12; // skip facet normal
        for (let v = 0; v < 9; v++) {
          triangles[dst++] = dv.getFloat32(off, true);
          off += 4;
        }
        off += 2; // skip attribute byte count
      }
      return { triangles, count: triCount, bounds: computeBounds(triangles) };
    }
  }
  const text = new TextDecoder('utf-8').decode(bytes);
  return parseAsciiStl(text);
}

const ASCII_VERTEX_RE = /vertex\s+([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s+([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s+([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)/gi;

function parseAsciiStl(text) {
  const coords = [];
  ASCII_VERTEX_RE.lastIndex = 0;
  let m;
  while ((m = ASCII_VERTEX_RE.exec(text)) !== null) {
    coords.push(Number(m[1]), Number(m[2]), Number(m[3]));
  }
  const count = Math.floor(coords.length / 9);
  const triangles = new Float32Array(count * 9);
  for (let i = 0; i < count * 9; i++) {
    triangles[i] = coords[i];
  }
  return { triangles, count, bounds: computeBounds(triangles) };
}

/**
 * Apply a 4x4 column-major transform matrix to a packed triangle Float32Array.
 */
export function transformTriangles(trisInput, m) {
  const tris = asFloat32Tris(trisInput);
  if (!m || m.length !== 16) {
    throw new TypeError('transformTriangles expects a 16-element column-major matrix');
  }
  const out = new Float32Array(tris.length);
  const m0 = m[0], m1 = m[1], m2 = m[2], m3 = m[3];
  const m4 = m[4], m5 = m[5], m6 = m[6], m7 = m[7];
  const m8 = m[8], m9 = m[9], m10 = m[10], m11 = m[11];
  const m12 = m[12], m13 = m[13], m14 = m[14], m15 = m[15];
  const affine = m3 === 0 && m7 === 0 && m11 === 0 && m15 === 1;

  for (let i = 0; i < tris.length; i += 3) {
    const x = tris[i], y = tris[i + 1], z = tris[i + 2];
    let nx = m0 * x + m4 * y + m8 * z + m12;
    let ny = m1 * x + m5 * y + m9 * z + m13;
    let nz = m2 * x + m6 * y + m10 * z + m14;
    if (!affine) {
      const w = m3 * x + m7 * y + m11 * z + m15;
      if (Math.abs(w) > 1e-12) {
        const inv = 1 / w;
        nx *= inv;
        ny *= inv;
        nz *= inv;
      }
    }
    out[i] = nx;
    out[i + 1] = ny;
    out[i + 2] = nz;
  }
  return out;
}

export function isIdentityMatrix(m) {
  if (!m) return true;
  return (
    m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 0 &&
    m[4] === 0 && m[5] === 1 && m[6] === 0 && m[7] === 0 &&
    m[8] === 0 && m[9] === 0 && m[10] === 1 && m[11] === 0 &&
    m[12] === 0 && m[13] === 0 && m[14] === 0 && m[15] === 1
  );
}

/**
 * Check that a mesh is a closed, consistently oriented surface: every edge must be used equally
 * often in both directions. Returns { openEdges, degenerateTriangles, volumeMm3 }.
 */
export function analyzeMeshClosure(trisInput) {
  const tris = asFloat32Tris(trisInput);
  const triCount = (tris.length / 9) | 0;
  const vertexIds = new Map();
  const idOf = (i) => {
    const key = `${Math.round(tris[i] * 1e4)},${Math.round(tris[i + 1] * 1e4)},${Math.round(tris[i + 2] * 1e4)}`;
    let id = vertexIds.get(key);
    if (id === undefined) vertexIds.set(key, id = vertexIds.size);
    return id;
  };
  const balance = new Map();
  let degenerateTriangles = 0;
  let sixVolume = 0;
  for (let t = 0; t < triCount; t++) {
    const b = t * 9;
    const ids = [idOf(b), idOf(b + 3), idOf(b + 6)];
    if (ids[0] === ids[1] || ids[1] === ids[2] || ids[2] === ids[0]) {
      degenerateTriangles++;
      continue;
    }
    for (let e = 0; e < 3; e++) {
      const p = ids[e], q = ids[(e + 1) % 3];
      const key = Math.min(p, q) * 2 ** 26 + Math.max(p, q);
      balance.set(key, (balance.get(key) || 0) + (p < q ? 1 : -1));
    }
    const [n0, n1, n2] = cross(tris[b + 3], tris[b + 4], tris[b + 5], tris[b + 6], tris[b + 7], tris[b + 8]);
    sixVolume += dot(tris[b], tris[b + 1], tris[b + 2], n0, n1, n2);
  }
  let openEdges = 0;
  for (const v of balance.values()) if (v !== 0) openEdges++;
  return { openEdges, degenerateTriangles, volumeMm3: roundTo(sixVolume / 6, 4) };
}

// ============================================================================
// 2. Pure-JS Binary AABB BVH
// ============================================================================

/**
 * Build a fast binary AABB BVH over a Float32Array of triangles (9 floats per tri).
 */
export function buildTriangleBvh(trisInput, maxLeafTris = 8) {
  const triangles = asFloat32Tris(trisInput);
  const triCount = (triangles.length / 9) | 0;
  const maxLeaf = Math.max(1, maxLeafTris | 0);
  const triIndices = new Int32Array(triCount);
  const centroids = new Float32Array(triCount * 3);
  const triBounds = new Float32Array(triCount * 6);

  for (let i = 0; i < triCount; i++) {
    triIndices[i] = i;
    const base = i * 9;
    const x0 = triangles[base], y0 = triangles[base + 1], z0 = triangles[base + 2];
    const x1 = triangles[base + 3], y1 = triangles[base + 4], z1 = triangles[base + 5];
    const x2 = triangles[base + 6], y2 = triangles[base + 7], z2 = triangles[base + 8];
    const b = i * 6;
    triBounds[b] = x0 < x1 ? (x0 < x2 ? x0 : x2) : (x1 < x2 ? x1 : x2);
    triBounds[b + 1] = y0 < y1 ? (y0 < y2 ? y0 : y2) : (y1 < y2 ? y1 : y2);
    triBounds[b + 2] = z0 < z1 ? (z0 < z2 ? z0 : z2) : (z1 < z2 ? z1 : z2);
    triBounds[b + 3] = x0 > x1 ? (x0 > x2 ? x0 : x2) : (x1 > x2 ? x1 : x2);
    triBounds[b + 4] = y0 > y1 ? (y0 > y2 ? y0 : y2) : (y1 > y2 ? y1 : y2);
    triBounds[b + 5] = z0 > z1 ? (z0 > z2 ? z0 : z2) : (z1 > z2 ? z1 : z2);
    const c = i * 3;
    centroids[c] = (x0 + x1 + x2) / 3;
    centroids[c + 1] = (y0 + y1 + y2) / 3;
    centroids[c + 2] = (z0 + z1 + z2) / 3;
  }

  function buildNode(start, count) {
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    let cMinX = Infinity, cMinY = Infinity, cMinZ = Infinity;
    let cMaxX = -Infinity, cMaxY = -Infinity, cMaxZ = -Infinity;

    for (let i = start; i < start + count; i++) {
      const idx = triIndices[i];
      const b = idx * 6;
      if (triBounds[b] < minX) minX = triBounds[b];
      if (triBounds[b + 1] < minY) minY = triBounds[b + 1];
      if (triBounds[b + 2] < minZ) minZ = triBounds[b + 2];
      if (triBounds[b + 3] > maxX) maxX = triBounds[b + 3];
      if (triBounds[b + 4] > maxY) maxY = triBounds[b + 4];
      if (triBounds[b + 5] > maxZ) maxZ = triBounds[b + 5];

      const c = idx * 3;
      const cx = centroids[c], cy = centroids[c + 1], cz = centroids[c + 2];
      if (cx < cMinX) cMinX = cx;
      if (cy < cMinY) cMinY = cy;
      if (cz < cMinZ) cMinZ = cz;
      if (cx > cMaxX) cMaxX = cx;
      if (cy > cMaxY) cMaxY = cy;
      if (cz > cMaxZ) cMaxZ = cz;
    }

    if (count <= maxLeaf) {
      return { minX, minY, minZ, maxX, maxY, maxZ, start, count, left: null, right: null };
    }

    const ex = cMaxX - cMinX;
    const ey = cMaxY - cMinY;
    const ez = cMaxZ - cMinZ;
    let axis = 0;
    let splitVal = 0.5 * (cMinX + cMaxX);
    if (ey > ex && ey >= ez) {
      axis = 1;
      splitVal = 0.5 * (cMinY + cMaxY);
    } else if (ez > ex && ez > ey) {
      axis = 2;
      splitVal = 0.5 * (cMinZ + cMaxZ);
    }

    // Partition in place around splitVal
    let left = start;
    let right = start + count - 1;
    while (left <= right) {
      const val = centroids[triIndices[left] * 3 + axis];
      if (val < splitVal) {
        left++;
      } else {
        const tmp = triIndices[left];
        triIndices[left] = triIndices[right];
        triIndices[right] = tmp;
        right--;
      }
    }

    let leftCount = left - start;
    if (leftCount === 0 || leftCount === count) {
      leftCount = count >> 1;
    }

    const leftNode = buildNode(start, leftCount);
    const rightNode = buildNode(start + leftCount, count - leftCount);
    return {
      minX, minY, minZ, maxX, maxY, maxZ,
      start: 0, count: 0,
      left: leftNode, right: rightNode,
    };
  }

  const root = triCount > 0 ? buildNode(0, triCount) : null;
  const bounds = root
    ? { min: [root.minX, root.minY, root.minZ], max: [root.maxX, root.maxY, root.maxZ] }
    : { min: [0, 0, 0], max: [0, 0, 0] };

  return { root, triangles, triIndices, triCount, maxLeafTris: maxLeaf, bounds };
}

// ============================================================================
// 3. Vector Math, Triangle-Triangle Intersection & Exact Minimum Distance
// ============================================================================

function aabbOverlap(a, b, pad = 0) {
  return (
    a.minX <= b.maxX + pad && a.maxX >= b.minX - pad &&
    a.minY <= b.maxY + pad && a.maxY >= b.minY - pad &&
    a.minZ <= b.maxZ + pad && a.maxZ >= b.minZ - pad
  );
}

function aabbDistSq(a, b) {
  let dx = 0;
  if (a.maxX < b.minX) dx = b.minX - a.maxX;
  else if (b.maxX < a.minX) dx = a.minX - b.maxX;

  let dy = 0;
  if (a.maxY < b.minY) dy = b.minY - a.maxY;
  else if (b.maxY < a.minY) dy = a.minY - b.maxY;

  let dz = 0;
  if (a.maxZ < b.minZ) dz = b.minZ - a.maxZ;
  else if (b.maxZ < a.minZ) dz = a.minZ - b.maxZ;

  return dx * dx + dy * dy + dz * dz;
}

function pointToAabbDistSq(px, py, pz, n) {
  let dx = 0;
  if (px < n.minX) dx = n.minX - px;
  else if (px > n.maxX) dx = px - n.maxX;

  let dy = 0;
  if (py < n.minY) dy = n.minY - py;
  else if (py > n.maxY) dy = py - n.maxY;

  let dz = 0;
  if (pz < n.minZ) dz = n.minZ - pz;
  else if (pz > n.maxZ) dz = pz - n.maxZ;

  return dx * dx + dy * dy + dz * dz;
}

function cross(ax, ay, az, bx, by, bz) {
  return [ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx];
}

function dot(ax, ay, az, bx, by, bz) {
  return ax * bx + ay * by + az * bz;
}

function readTri(tris, idx) {
  const b = idx * 9;
  return [
    [tris[b], tris[b + 1], tris[b + 2]],
    [tris[b + 3], tris[b + 4], tris[b + 5]],
    [tris[b + 6], tris[b + 7], tris[b + 8]],
  ];
}

// 2D helpers for coplanar Möller tri-tri overlap test
function orient2D(ax, ay, bx, by, cx, cy) {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

function pointInTri2D(px, py, ax, ay, bx, by, cx, cy) {
  const o1 = orient2D(ax, ay, bx, by, px, py);
  const o2 = orient2D(bx, by, cx, cy, px, py);
  const o3 = orient2D(cx, cy, ax, ay, px, py);
  const hasNeg = (o1 < -EPS) || (o2 < -EPS) || (o3 < -EPS);
  const hasPos = (o1 > EPS) || (o2 > EPS) || (o3 > EPS);
  return !(hasNeg && hasPos);
}

function segIntersect2D(ax, ay, bx, by, cx, cy, dx, dy) {
  const o1 = orient2D(ax, ay, bx, by, cx, cy);
  const o2 = orient2D(ax, ay, bx, by, dx, dy);
  const o3 = orient2D(cx, cy, dx, dy, ax, ay);
  const o4 = orient2D(cx, cy, dx, dy, bx, by);

  if (((o1 > EPS && o2 < -EPS) || (o1 < -EPS && o2 > EPS)) &&
      ((o3 > EPS && o4 < -EPS) || (o3 < -EPS && o4 > EPS))) {
    return true;
  }
  const onSeg = (px, py, qx, qy, rx, ry) =>
    Math.abs(orient2D(px, py, qx, qy, rx, ry)) <= EPS &&
    rx >= Math.min(px, qx) - EPS && rx <= Math.max(px, qx) + EPS &&
    ry >= Math.min(py, qy) - EPS && ry <= Math.max(py, qy) + EPS;

  if (onSeg(ax, ay, bx, by, cx, cy)) return true;
  if (onSeg(ax, ay, bx, by, dx, dy)) return true;
  if (onSeg(cx, cy, dx, dy, ax, ay)) return true;
  if (onSeg(cx, cy, dx, dy, bx, by)) return true;
  return false;
}

function coplanarTriTri(v0, v1, v2, u0, u1, u2, n) {
  // Drop largest normal component to project onto best axis-aligned 2D plane
  const ax = Math.abs(n[0]), ay = Math.abs(n[1]), az = Math.abs(n[2]);
  let i0 = 0, i1 = 1;
  if (ax >= ay && ax >= az) { i0 = 1; i1 = 2; }
  else if (ay >= ax && ay >= az) { i0 = 0; i1 = 2; }

  const p0x = v0[i0], p0y = v0[i1], p1x = v1[i0], p1y = v1[i1], p2x = v2[i0], p2y = v2[i1];
  const q0x = u0[i0], q0y = u0[i1], q1x = u1[i0], q1y = u1[i1], q2x = u2[i0], q2y = u2[i1];

  const edgesA = [[p0x, p0y, p1x, p1y], [p1x, p1y, p2x, p2y], [p2x, p2y, p0x, p0y]];
  const edgesB = [[q0x, q0y, q1x, q1y], [q1x, q1y, q2x, q2y], [q2x, q2y, q0x, q0y]];
  for (const ea of edgesA) {
    for (const eb of edgesB) {
      if (segIntersect2D(ea[0], ea[1], ea[2], ea[3], eb[0], eb[1], eb[2], eb[3])) {
        // Return approximate contact point (mean of centroids)
        return [
          (v0[0] + v1[0] + v2[0] + u0[0] + u1[0] + u2[0]) / 6,
          (v0[1] + v1[1] + v2[1] + u0[1] + u1[1] + u2[1]) / 6,
          (v0[2] + v1[2] + v2[2] + u0[2] + u1[2] + u2[2]) / 6,
        ];
      }
    }
  }
  if (pointInTri2D(p0x, p0y, q0x, q0y, q1x, q1y, q2x, q2y)) return [...v0];
  if (pointInTri2D(q0x, q0y, p0x, p0y, p1x, p1y, p2x, p2y)) return [...u0];
  return null;
}

function mollerInterval(v0, v1, v2, pv0, pv1, pv2, d0, d1, d2) {
  let a, b, c, x0, x1;
  if (d0 * d1 > 0) {
    a = pv2; b = (pv0 - pv2) * d2; c = (pv1 - pv2) * d2; x0 = d2 - d0; x1 = d2 - d1;
    const pA = [v2[0] + (v0[0] - v2[0]) * (d2 / x0), v2[1] + (v0[1] - v2[1]) * (d2 / x0), v2[2] + (v0[2] - v2[2]) * (d2 / x0)];
    const pB = [v2[0] + (v1[0] - v2[0]) * (d2 / x1), v2[1] + (v1[1] - v2[1]) * (d2 / x1), v2[2] + (v1[2] - v2[2]) * (d2 / x1)];
    return { a, b, c, x0, x1, pA, pB };
  }
  if (d0 * d2 > 0) {
    a = pv1; b = (pv0 - pv1) * d1; c = (pv2 - pv1) * d1; x0 = d1 - d0; x1 = d1 - d2;
    const pA = [v1[0] + (v0[0] - v1[0]) * (d1 / x0), v1[1] + (v0[1] - v1[1]) * (d1 / x0), v1[2] + (v0[2] - v1[2]) * (d1 / x0)];
    const pB = [v1[0] + (v2[0] - v1[0]) * (d1 / x1), v1[1] + (v2[1] - v1[1]) * (d1 / x1), v1[2] + (v2[2] - v1[2]) * (d1 / x1)];
    return { a, b, c, x0, x1, pA, pB };
  }
  if (d1 * d2 > 0 || d0 !== 0) {
    a = pv0; b = (pv1 - pv0) * d0; c = (pv2 - pv0) * d0; x0 = d0 - d1; x1 = d0 - d2;
    const pA = [v0[0] + (v1[0] - v0[0]) * (d0 / x0), v0[1] + (v1[1] - v0[1]) * (d0 / x0), v0[2] + (v1[2] - v0[2]) * (d0 / x0)];
    const pB = [v0[0] + (v2[0] - v0[0]) * (d0 / x1), v0[1] + (v2[1] - v0[1]) * (d0 / x1), v0[2] + (v2[2] - v0[2]) * (d0 / x1)];
    return { a, b, c, x0, x1, pA, pB };
  }
  if (d1 !== 0) {
    a = pv1; b = (pv0 - pv1) * d1; c = (pv2 - pv1) * d1; x0 = d1 - d0; x1 = d1 - d2;
    const pA = [v1[0] + (v0[0] - v1[0]) * (d1 / x0), v1[1] + (v0[1] - v1[1]) * (d1 / x0), v1[2] + (v0[2] - v1[2]) * (d1 / x0)];
    const pB = [v1[0] + (v2[0] - v1[0]) * (d1 / x1), v1[1] + (v2[1] - v1[1]) * (d1 / x1), v1[2] + (v2[2] - v1[2]) * (d1 / x1)];
    return { a, b, c, x0, x1, pA, pB };
  }
  if (d2 !== 0) {
    a = pv2; b = (pv0 - pv2) * d2; c = (pv1 - pv2) * d2; x0 = d2 - d0; x1 = d2 - d1;
    const pA = [v2[0] + (v0[0] - v2[0]) * (d2 / x0), v2[1] + (v0[1] - v2[1]) * (d2 / x0), v2[2] + (v0[2] - v2[2]) * (d2 / x0)];
    const pB = [v2[0] + (v1[0] - v2[0]) * (d2 / x1), v2[1] + (v1[1] - v2[1]) * (d2 / x1), v2[2] + (v1[2] - v2[2]) * (d2 / x1)];
    return { a, b, c, x0, x1, pA, pB };
  }
  return null;
}

/**
 * Exact Möller (1997) triangle-triangle intersection test (including coplanar overlap).
 * Returns contact point [x, y, z] if intersecting, or null otherwise.
 */
export function triTriIntersect(v0, v1, v2, u0, u1, u2) {
  return triTriContact(v0, v1, v2, u0, u1, u2)?.point ?? null;
}

// As triTriIntersect, plus crossDepthMm: how far the triangles cut through each other. It is 0 for
// coplanar faces, shared edges and corners, i.e. for surfaces that only touch.
function triTriContact(v0, v1, v2, u0, u1, u2) {
  const coplanar = (n) => {
    const point = coplanarTriTri(v0, v1, v2, u0, u1, u2, n);
    return point ? { point, crossDepthMm: 0 } : null;
  };
  // Plane of triangle A
  const e1 = [v1[0] - v0[0], v1[1] - v0[1], v1[2] - v0[2]];
  const e2 = [v2[0] - v0[0], v2[1] - v0[1], v2[2] - v0[2]];
  const n1 = cross(e1[0], e1[1], e1[2], e2[0], e2[1], e2[2]);
  const n1Len = Math.hypot(n1[0], n1[1], n1[2]);
  if (n1Len < 1e-12) return null;
  const d1 = -dot(n1[0], n1[1], n1[2], v0[0], v0[1], v0[2]);

  let du0 = dot(n1[0], n1[1], n1[2], u0[0], u0[1], u0[2]) + d1;
  let du1 = dot(n1[0], n1[1], n1[2], u1[0], u1[1], u1[2]) + d1;
  let du2 = dot(n1[0], n1[1], n1[2], u2[0], u2[1], u2[2]) + d1;
  const eps1 = EPS * n1Len;
  if (Math.abs(du0) < eps1) du0 = 0;
  if (Math.abs(du1) < eps1) du1 = 0;
  if (Math.abs(du2) < eps1) du2 = 0;
  if (du0 * du1 > 0 && du0 * du2 > 0) return null;

  // Plane of triangle B
  const f1 = [u1[0] - u0[0], u1[1] - u0[1], u1[2] - u0[2]];
  const f2 = [u2[0] - u0[0], u2[1] - u0[1], u2[2] - u0[2]];
  const n2 = cross(f1[0], f1[1], f1[2], f2[0], f2[1], f2[2]);
  const n2Len = Math.hypot(n2[0], n2[1], n2[2]);
  if (n2Len < 1e-12) return null;
  const d2 = -dot(n2[0], n2[1], n2[2], u0[0], u0[1], u0[2]);

  let dv0 = dot(n2[0], n2[1], n2[2], v0[0], v0[1], v0[2]) + d2;
  let dv1 = dot(n2[0], n2[1], n2[2], v1[0], v1[1], v1[2]) + d2;
  let dv2 = dot(n2[0], n2[1], n2[2], v2[0], v2[1], v2[2]) + d2;
  const eps2 = EPS * n2Len;
  if (Math.abs(dv0) < eps2) dv0 = 0;
  if (Math.abs(dv1) < eps2) dv1 = 0;
  if (Math.abs(dv2) < eps2) dv2 = 0;
  if (dv0 * dv1 > 0 && dv0 * dv2 > 0) return null;

  // Intersection line direction
  const D = cross(n1[0], n1[1], n1[2], n2[0], n2[1], n2[2]);
  const ax = Math.abs(D[0]), ay = Math.abs(D[1]), az = Math.abs(D[2]);
  if (ax + ay + az < 1e-12 * n1Len * n2Len) {
    return coplanar(n1);
  }

  let idx = 0;
  if (ay > ax && ay >= az) idx = 1;
  else if (az > ax && az > ay) idx = 2;

  const isectA = mollerInterval(v0, v1, v2, v0[idx], v1[idx], v2[idx], dv0, dv1, dv2);
  if (!isectA) return coplanar(n1);
  const isectB = mollerInterval(u0, u1, u2, u0[idx], u1[idx], u2[idx], du0, du1, du2);
  if (!isectB) return coplanar(n1);

  const xx = isectA.x0 * isectA.x1;
  const yy = isectB.x0 * isectB.x1;
  const xxyy = xx * yy;

  let tmp = isectA.a * xxyy;
  let is0 = tmp + isectA.b * isectA.x1 * yy;
  let is1 = tmp + isectA.c * isectA.x0 * yy;
  let pA0 = isectA.pA, pA1 = isectA.pB;
  if (is0 > is1) {
    const t = is0; is0 = is1; is1 = t;
    pA0 = isectA.pB; pA1 = isectA.pA;
  }

  tmp = isectB.a * xxyy;
  let jt0 = tmp + isectB.b * isectB.x1 * xx;
  let jt1 = tmp + isectB.c * isectB.x0 * xx;
  let pB0 = isectB.pA, pB1 = isectB.pB;
  if (jt0 > jt1) {
    const t = jt0; jt0 = jt1; jt1 = t;
    pB0 = isectB.pB; pB1 = isectB.pA;
  }

  if (is1 < jt0 || jt1 < is0) return null;

  // Compute midpoint of the overlapping interval on the intersection line
  const loPoint = is0 >= jt0 ? pA0 : pB0;
  const hiPoint = is1 <= jt1 ? pA1 : pB1;
  const span = Math.hypot(hiPoint[0] - loPoint[0], hiPoint[1] - loPoint[1], hiPoint[2] - loPoint[2]);
  const throughA = Math.min(Math.max(du0, du1, du2), -Math.min(du0, du1, du2)) / n1Len;
  const throughB = Math.min(Math.max(dv0, dv1, dv2), -Math.min(dv0, dv1, dv2)) / n2Len;
  return {
    point: [
      0.5 * (loPoint[0] + hiPoint[0]),
      0.5 * (loPoint[1] + hiPoint[1]),
      0.5 * (loPoint[2] + hiPoint[2]),
    ],
    crossDepthMm: Math.max(0, Math.min(span, throughA, throughB)),
    throughA, // how far the second triangle passes through the plane of the first
    throughB,
    segment: [loPoint, hiPoint],
  };
}

const MAX_FACET_ANGLE = 35 * DEG2RAD;
const MAX_FACET_ERROR_MM = 0.2;

// A mesh of a bore has flat facets that cut across the true circle, so the mesh intrudes into the hole
// by up to the chord error and a pin of the same size seems to overlap it. Estimate that error for
// each triangle from the fold angle to its neighbours. Only concave folds count: on convex surfaces
// facets lie inside the true solid. `own` is for curved facets, `near` for any triangle at their edge.
function facetErrors(bvh) {
  if (bvh.facetErrors) return bvh.facetErrors;
  if (bvh.facetSource) return (bvh.facetErrors = facetErrors(bvh.facetSource));
  const { triangles: tris, triCount } = bvh;
  const own = new Float32Array(triCount);
  const near = new Float32Array(triCount);
  const vertexIds = new Map();
  const ids = new Int32Array(triCount * 3);
  for (let i = 0; i < triCount * 3; i++) {
    const key = `${Math.round(tris[i * 3] * 1e4)},${Math.round(tris[i * 3 + 1] * 1e4)},${Math.round(tris[i * 3 + 2] * 1e4)}`;
    let id = vertexIds.get(key);
    if (id === undefined) vertexIds.set(key, id = vertexIds.size);
    ids[i] = id;
  }
  const vertexError = new Float32Array(vertexIds.size);
  const firstUse = new Map();
  const at = (v) => [tris[v * 3], tris[v * 3 + 1], tris[v * 3 + 2]];
  for (let v = 0; v < triCount * 3; v++) {
    const t = (v / 3) | 0;
    const p = ids[v], q = ids[t * 3 + ((v + 1) % 3)];
    if (p === q) continue;
    const key = Math.min(p, q) * 2 ** 26 + Math.max(p, q);
    const other = firstUse.get(key);
    if (other === undefined) { firstUse.set(key, v); continue; }
    const s = (other / 3) | 0;
    const g = triGeom(tris, t), h = triGeom(tris, s);
    const angle = Math.acos(Math.min(1, Math.max(-1, dot(...g.normal, ...h.normal))));
    if (angle < 1e-3 || angle > MAX_FACET_ANGLE) continue;
    const a = at(v), b = at(t * 3 + ((v + 1) % 3)), apex = at(s * 3 + ((other + 2) % 3));
    if (dot(...g.normal, apex[0] - a[0], apex[1] - a[1], apex[2] - a[2]) <= 0) continue; // convex
    const edge = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    for (const [tri, geom] of [[t, g], [s, h]]) {
      const width = (2 * geom.area) / edge;
      own[tri] = Math.max(own[tri], Math.min(MAX_FACET_ERROR_MM, (width / 2) * Math.tan(angle / 4)));
    }
  }
  let max = 0;
  for (let i = 0; i < triCount * 3; i++) vertexError[ids[i]] = Math.max(vertexError[ids[i]], own[(i / 3) | 0]);
  for (let i = 0; i < triCount * 3; i++) {
    const t = (i / 3) | 0;
    near[t] = Math.max(near[t], vertexError[ids[i]]);
    max = Math.max(max, near[t]);
  }
  return (bvh.facetErrors = { own, near, max });
}

// True when the crossing of triangle i of `bvh` with a triangle of another part is no deeper than the
// chord error there. throughMm: how far the other triangle passes through the plane of triangle i.
function isFacetContact(bvh, i, throughMm, segment, tolMm) {
  const { own, near } = facetErrors(bvh);
  if (own[i] > 0) return throughMm <= own[i] + tolMm;
  if (near[i] === 0) return false;
  // The flat face around a bore: the crossing has to stay at the rim.
  const onlyCurved = (t) => own[t] > 0;
  return segment.every((p) => pointToBvhDistance(bvh, p, onlyCurved).distMm <= near[i] + tolMm);
}

/**
 * Closest point on triangle (a, b, c) to point p (Ericson, Real-Time Collision Detection §5.1.5).
 */
export function closestPointOnTriangle(p, a, b, c) {
  const abx = b[0] - a[0], aby = b[1] - a[1], abz = b[2] - a[2];
  const acx = c[0] - a[0], acy = c[1] - a[1], acz = c[2] - a[2];
  const apx = p[0] - a[0], apy = p[1] - a[1], apz = p[2] - a[2];

  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) return [a[0], a[1], a[2]];

  const bpx = p[0] - b[0], bpy = p[1] - b[1], bpz = p[2] - b[2];
  const d3 = abx * bpx + aby * bpy + abz * bpz;
  const d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) return [b[0], b[1], b[2]];

  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3);
    return [a[0] + v * abx, a[1] + v * aby, a[2] + v * abz];
  }

  const cpx = p[0] - c[0], cpy = p[1] - c[1], cpz = p[2] - c[2];
  const d5 = abx * cpx + aby * cpy + abz * cpz;
  const d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) return [c[0], c[1], c[2]];

  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6);
    return [a[0] + w * acx, a[1] + w * acy, a[2] + w * acz];
  }

  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && (d4 - d3) >= 0 && (d5 - d6) >= 0) {
    const w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
    return [b[0] + w * (c[0] - b[0]), b[1] + w * (c[1] - b[1]), b[2] + w * (c[2] - b[2])];
  }

  const denom = 1 / (va + vb + vc);
  const v = vb * denom;
  const w = vc * denom;
  return [
    a[0] + abx * v + acx * w,
    a[1] + aby * v + acy * w,
    a[2] + abz * v + acz * w,
  ];
}

/**
 * Closest points between two 3D line segments [p1,q1] and [p2,q2] (Ericson §5.1.9).
 */
function closestPointsSegments(p1, q1, p2, q2) {
  const d1x = q1[0] - p1[0], d1y = q1[1] - p1[1], d1z = q1[2] - p1[2];
  const d2x = q2[0] - p2[0], d2y = q2[1] - p2[1], d2z = q2[2] - p2[2];
  const rx = p1[0] - p2[0], ry = p1[1] - p2[1], rz = p1[2] - p2[2];
  const a = d1x * d1x + d1y * d1y + d1z * d1z;
  const e = d2x * d2x + d2y * d2y + d2z * d2z;
  const f = d2x * rx + d2y * ry + d2z * rz;

  let s = 0, t = 0;
  if (a <= 1e-16 && e <= 1e-16) {
    s = 0; t = 0;
  } else if (a <= 1e-16) {
    s = 0;
    t = Math.max(0, Math.min(1, f / e));
  } else {
    const c = d1x * rx + d1y * ry + d1z * rz;
    if (e <= 1e-16) {
      t = 0;
      s = Math.max(0, Math.min(1, -c / a));
    } else {
      const b = d1x * d2x + d1y * d2y + d1z * d2z;
      const denom = a * e - b * b;
      if (denom !== 0) {
        s = Math.max(0, Math.min(1, (b * f - c * e) / denom));
      } else {
        s = 0;
      }
      t = (b * s + f) / e;
      if (t < 0) {
        t = 0;
        s = Math.max(0, Math.min(1, -c / a));
      } else if (t > 1) {
        t = 1;
        s = Math.max(0, Math.min(1, (b - c) / a));
      }
    }
  }
  const c1 = [p1[0] + d1x * s, p1[1] + d1y * s, p1[2] + d1z * s];
  const c2 = [p2[0] + d2x * t, p2[1] + d2y * t, p2[2] + d2z * t];
  const dx = c1[0] - c2[0], dy = c1[1] - c2[1], dz = c1[2] - c2[2];
  return { distSq: dx * dx + dy * dy + dz * dz, c1, c2 };
}

/**
 * Exact minimum squared distance and closest point pair [pA, pB] between two disjoint triangles.
 */
export function triTriDistanceSq(a0, a1, a2, b0, b1, b2) {
  let best = Infinity;
  let pA = a0, pB = b0;

  const vertsA = [a0, a1, a2];
  const vertsB = [b0, b1, b2];
  for (let i = 0; i < 3; i++) {
    const q = closestPointOnTriangle(vertsA[i], b0, b1, b2);
    const dx = vertsA[i][0] - q[0], dy = vertsA[i][1] - q[1], dz = vertsA[i][2] - q[2];
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 < best) { best = d2; pA = vertsA[i]; pB = q; }
  }
  for (let i = 0; i < 3; i++) {
    const q = closestPointOnTriangle(vertsB[i], a0, a1, a2);
    const dx = q[0] - vertsB[i][0], dy = q[1] - vertsB[i][1], dz = q[2] - vertsB[i][2];
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 < best) { best = d2; pA = q; pB = vertsB[i]; }
  }

  for (let i = 0; i < 3; i++) {
    const aStart = vertsA[i], aEnd = vertsA[(i + 1) % 3];
    for (let j = 0; j < 3; j++) {
      const bStart = vertsB[j], bEnd = vertsB[(j + 1) % 3];
      const res = closestPointsSegments(aStart, aEnd, bStart, bEnd);
      if (res.distSq < best) {
        best = res.distSq;
        pA = res.c1;
        pB = res.c2;
      }
    }
  }
  return { distSq: best, pA, pB };
}

// Tiny binary min-heap for branch-and-bound distance queries
class MinHeap {
  constructor() { this.data = []; }
  get size() { return this.data.length; }
  push(item) {
    const d = this.data;
    d.push(item);
    let i = d.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (d[p].distSq <= d[i].distSq) break;
      const tmp = d[p]; d[p] = d[i]; d[i] = tmp;
      i = p;
    }
  }
  pop() {
    const d = this.data;
    const top = d[0];
    const last = d.pop();
    if (d.length > 0) {
      d[0] = last;
      let i = 0;
      const n = d.length;
      while (true) {
        let s = i;
        const l = i * 2 + 1;
        const r = l + 1;
        if (l < n && d[l].distSq < d[s].distSq) s = l;
        if (r < n && d[r].distSq < d[s].distSq) s = r;
        if (s === i) break;
        const tmp = d[s]; d[s] = d[i]; d[i] = tmp;
        i = s;
      }
    }
    return top;
  }
}

function nodeVolume(n) {
  return (n.maxX - n.minX) * (n.maxY - n.minY) * (n.maxZ - n.minZ);
}

/** True when p lies inside the closed mesh (majority of three ray-parity votes). */
export function pointInsideBvh(bvh, p) {
  const r = bvh?.root;
  if (!r || p[0] < r.minX || p[0] > r.maxX || p[1] < r.minY || p[1] > r.maxY || p[2] < r.minZ || p[2] > r.maxZ) {
    return false;
  }
  // Skew directions, so that rays do not run along the edges of axis-aligned parts.
  const dirs = [[0.5773, 0.2113, 0.7887], [-0.3217, 0.8861, 0.3339], [0.6871, -0.5119, -0.5157]];
  let votes = 0;
  for (const [dx, dy, dz] of dirs) {
    let hits = 0;
    const stack = [r];
    while (stack.length > 0) {
      const node = stack.pop();
      if (rayAabbIntersect(p[0], p[1], p[2], 1 / dx, 1 / dy, 1 / dz, node, Infinity) === Infinity) continue;
      if (node.left) {
        stack.push(node.left, node.right);
        continue;
      }
      for (let i = node.start; i < node.start + node.count; i++) {
        if (rayTriIntersect(p[0], p[1], p[2], dx, dy, dz, bvh.triangles, bvh.triIndices[i])) hits++;
      }
    }
    votes += hits % 2;
  }
  return votes >= 2;
}

const MAX_INTERIOR_SAMPLES = 256;

// Look for a point that is inside both solids: triangle centroids of `a`, moved just under its skin.
// It has to be more than minDepthMm deep in `b`.
function findSharedInterior(a, b, tolMm, minDepthMm) {
  const candidates = [];
  for (let i = 0; i < a.triCount; i++) {
    const { centroid: c, normal: n, area } = triGeom(a.triangles, i);
    if (area < 1e-10) continue;
    const p = [c[0] - n[0] * 2 * tolMm, c[1] - n[1] * 2 * tolMm, c[2] - n[2] * 2 * tolMm];
    if (pointToAabbDistSq(p[0], p[1], p[2], b.root) === 0) candidates.push(p);
  }
  const step = Math.max(1, candidates.length / MAX_INTERIOR_SAMPLES);
  for (let k = 0; k < candidates.length; k += step) {
    const p = candidates[Math.floor(k)];
    if (pointInsideBvh(b, p) && pointToBvhDistance(b, p).distMm > minDepthMm) return p;
  }
  return null;
}

/**
 * Exact collision & minimum clearance check between two triangle BVHs.
 * Parts that share volume collide, also when one is wholly inside the other. Parts that only
 * touch (mating faces, edges; up to contactTolMm) report `touching` with 0 clearance instead. So do
 * curved mating surfaces that overlap by less than their facet error, which is returned as facetTolMm.
 * Returns { colliding, touching, overlapPairs, contactPointMm, clearanceMm, closestPair, facetTolMm, warn }.
 */
export function checkMeshPairCollision(bvhA, bvhB, options = {}) {
  const clearanceWarnMm = options.clearanceWarnMm ?? 1.0;
  const maxOverlapPairs = options.maxOverlapPairs ?? 4096;
  const contactTolMm = options.contactTolMm ?? 0.01;

  if (!bvhA?.root || !bvhB?.root) {
    return {
      colliding: false,
      touching: false,
      overlapPairs: 0,
      contactPointMm: null,
      clearanceMm: Infinity,
      closestPair: null,
      warn: false,
    };
  }

  // Pass 1: exact intersection check via BVH traversal
  let overlapPairs = 0;
  let crossingPairs = 0;
  let firstContact = null;
  let sumX = 0, sumY = 0, sumZ = 0;
  const trisA = bvhA.triangles;
  const trisB = bvhB.triangles;
  const idxA = bvhA.triIndices;
  const idxB = bvhB.triIndices;

  if (aabbOverlap(bvhA.root, bvhB.root, 0)) {
    const stack = [[bvhA.root, bvhB.root]];
    while (stack.length > 0 && crossingPairs < maxOverlapPairs) {
      const [a, b] = stack.pop();
      if (!aabbOverlap(a, b, 0)) continue;

      const leafA = !a.left;
      const leafB = !b.left;
      if (leafA && leafB) {
        for (let i = a.start; i < a.start + a.count; i++) {
          const [a0, a1, a2] = readTri(trisA, idxA[i]);
          for (let j = b.start; j < b.start + b.count; j++) {
            const [b0, b1, b2] = readTri(trisB, idxB[j]);
            const pairHit = triTriContact(a0, a1, a2, b0, b1, b2);
            if (pairHit) {
              const contact = pairHit.point;
              overlapPairs++;
              if (pairHit.crossDepthMm > contactTolMm
                && !isFacetContact(bvhA, idxA[i], pairHit.throughA, pairHit.segment, contactTolMm)
                && !isFacetContact(bvhB, idxB[j], pairHit.throughB, pairHit.segment, contactTolMm)) crossingPairs++;
              if (!firstContact) firstContact = contact;
              sumX += contact[0];
              sumY += contact[1];
              sumZ += contact[2];
              if (crossingPairs >= maxOverlapPairs) break;
            }
          }
          if (crossingPairs >= maxOverlapPairs) break;
        }
      } else if (leafA || (!leafB && nodeVolume(b) > nodeVolume(a))) {
        stack.push([a, b.left], [a, b.right]);
      } else {
        stack.push([a.left, b], [a.right, b]);
      }
    }
  }

  let facetTolMm = 0;
  let sharedInterior = null;
  if (crossingPairs === 0 && aabbOverlap(bvhA.root, bvhB.root, 0)) {
    facetTolMm = Math.max(facetErrors(bvhA).max, facetErrors(bvhB).max);
    const minDepthMm = contactTolMm + facetTolMm;
    sharedInterior = findSharedInterior(bvhA, bvhB, contactTolMm, minDepthMm)
      || findSharedInterior(bvhB, bvhA, contactTolMm, minDepthMm);
  }

  if (overlapPairs > 0 || sharedInterior) {
    const colliding = crossingPairs > 0 || sharedInterior !== null;
    const contactPointMm = overlapPairs > 0
      ? [
          roundTo(sumX / overlapPairs, 4),
          roundTo(sumY / overlapPairs, 4),
          roundTo(sumZ / overlapPairs, 4),
        ]
      : sharedInterior.map((v) => roundTo(v, 4));
    const pairPoint = firstContact ?? sharedInterior;
    return {
      colliding,
      touching: !colliding,
      overlapPairs,
      contactPointMm,
      clearanceMm: 0,
      closestPair: [pairPoint, pairPoint],
      facetTolMm: colliding ? 0 : roundTo(facetTolMm, 4),
      warn: !colliding,
    };
  }

  // Pass 2: bounded best-first branch-and-bound minimum surface clearance
  const heap = new MinHeap();
  let bestDistSq = Infinity;
  let bestPA = null;
  let bestPB = null;
  heap.push({ a: bvhA.root, b: bvhB.root, distSq: aabbDistSq(bvhA.root, bvhB.root) });

  while (heap.size > 0) {
    const item = heap.pop();
    if (item.distSq >= bestDistSq) break;
    const { a, b } = item;
    const leafA = !a.left;
    const leafB = !b.left;
    if (leafA && leafB) {
      for (let i = a.start; i < a.start + a.count; i++) {
        const [a0, a1, a2] = readTri(trisA, idxA[i]);
        for (let j = b.start; j < b.start + b.count; j++) {
          const [b0, b1, b2] = readTri(trisB, idxB[j]);
          const res = triTriDistanceSq(a0, a1, a2, b0, b1, b2);
          if (res.distSq < bestDistSq) {
            bestDistSq = res.distSq;
            bestPA = res.pA;
            bestPB = res.pB;
          }
        }
      }
    } else if (leafA || (!leafB && nodeVolume(b) > nodeVolume(a))) {
      const dl = aabbDistSq(a, b.left);
      if (dl < bestDistSq) heap.push({ a, b: b.left, distSq: dl });
      const dr = aabbDistSq(a, b.right);
      if (dr < bestDistSq) heap.push({ a, b: b.right, distSq: dr });
    } else {
      const dl = aabbDistSq(a.left, b);
      if (dl < bestDistSq) heap.push({ a: a.left, b, distSq: dl });
      const dr = aabbDistSq(a.right, b);
      if (dr < bestDistSq) heap.push({ a: a.right, b, distSq: dr });
    }
  }

  const clearanceMm = Number.isFinite(bestDistSq) ? Math.sqrt(bestDistSq) : Infinity;
  return {
    colliding: false,
    touching: false,
    overlapPairs: 0,
    contactPointMm: null,
    clearanceMm: roundTo(clearanceMm, 5),
    closestPair: bestPA && bestPB
      ? [
          [roundTo(bestPA[0], 5), roundTo(bestPA[1], 5), roundTo(bestPA[2], 5)],
          [roundTo(bestPB[0], 5), roundTo(bestPB[1], 5), roundTo(bestPB[2], 5)],
        ]
      : null,
    warn: clearanceMm < clearanceWarnMm,
  };
}

/**
 * Exact minimum distance from a 3D point p to a triangle BVH.
 * Returns { distMm, closestPointMm }. `filter` limits the search to triangles it accepts.
 */
export function pointToBvhDistance(bvh, p, filter = null) {
  if (!bvh?.root) return { distMm: Infinity, closestPointMm: null };
  const px = p[0], py = p[1], pz = p[2];
  const tris = bvh.triangles;
  const idx = bvh.triIndices;
  const heap = new MinHeap();
  heap.push({ node: bvh.root, distSq: pointToAabbDistSq(px, py, pz, bvh.root) });

  let bestDistSq = Infinity;
  let bestPt = null;
  while (heap.size > 0) {
    const item = heap.pop();
    if (item.distSq >= bestDistSq) break;
    const node = item.node;
    if (!node.left) {
      for (let i = node.start; i < node.start + node.count; i++) {
        if (filter && !filter(idx[i])) continue;
        const [a, b, c] = readTri(tris, idx[i]);
        const q = closestPointOnTriangle(p, a, b, c);
        const dx = px - q[0], dy = py - q[1], dz = pz - q[2];
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 < bestDistSq) {
          bestDistSq = d2;
          bestPt = q;
        }
      }
    } else {
      const dl = pointToAabbDistSq(px, py, pz, node.left);
      if (dl < bestDistSq) heap.push({ node: node.left, distSq: dl });
      const dr = pointToAabbDistSq(px, py, pz, node.right);
      if (dr < bestDistSq) heap.push({ node: node.right, distSq: dr });
    }
  }
  return {
    distMm: Number.isFinite(bestDistSq) ? Math.sqrt(bestDistSq) : Infinity,
    closestPointMm: bestPt,
  };
}

// ============================================================================
// 4. Assembly Static & Swept Kinematic Verification
// ============================================================================

function makeIgnoreSet(ignorePairs) {
  const set = new Set();
  if (!ignorePairs) return set;
  for (const item of ignorePairs) {
    if (Array.isArray(item) && item.length === 2) {
      const [a, b] = item;
      set.add(`${a}\0${b}`);
      set.add(`${b}\0${a}`);
    } else if (typeof item === 'string') {
      const parts = item.split(/[|,::]/).map((s) => s.trim()).filter(Boolean);
      if (parts.length === 2) {
        set.add(`${parts[0]}\0${parts[1]}`);
        set.add(`${parts[1]}\0${parts[0]}`);
      } else {
        set.add(item);
      }
    }
  }
  return set;
}

function isIgnored(ignoreSet, a, b) {
  return ignoreSet.has(`${a}\0${b}`) || ignoreSet.has(`${a}|${b}`) || ignoreSet.has(`${b}|${a}`);
}

function resolvePartBvh(part, mat = null) {
  const baseTris = part.triangles
    ? asFloat32Tris(part.triangles)
    : part.bvh?.triangles ?? null;
  if (mat && !isIdentityMatrix(mat)) {
    if (!baseTris) throw new Error(`Part "${part.name}" has no triangles to transform`);
    const posed = buildTriangleBvh(transformTriangles(baseTris, mat));
    if (part.bvh?.triCount === posed.triCount) posed.facetSource = part.bvh; // moving a part keeps its facets
    return posed;
  }
  if (part.bvh) return part.bvh;
  if (baseTris) return buildTriangleBvh(baseTris);
  return null;
}

function compareFindings(a, b) {
  const sr = (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9);
  if (sr !== 0) return sr;
  const ca = Number.isFinite(a.clearanceMm) ? a.clearanceMm : Infinity;
  const cb = Number.isFinite(b.clearanceMm) ? b.clearanceMm : Infinity;
  if (ca !== cb) return ca - cb;
  return String(a.id).localeCompare(String(b.id));
}

/**
 * Static pairwise collision & clearance check across assembly parts.
 */
export function verifyStaticCollisions(parts, options = {}) {
  const clearanceWarnMm = options.clearanceWarnMm ?? 1.0;
  const ignoreSet = makeIgnoreSet(options.ignorePairs);
  const prepared = parts.map((p) => ({
    name: p.name,
    bvh: resolvePartBvh(p, p.matrix ?? p.transform ?? null),
  }));

  const findings = [];
  let checkedPairs = 0;
  let ignoredPairs = 0;
  let minClearanceMm = Infinity;

  for (let i = 0; i < prepared.length; i++) {
    const a = prepared[i];
    if (!a.bvh?.root) continue;
    for (let j = i + 1; j < prepared.length; j++) {
      const b = prepared[j];
      if (!b.bvh?.root) continue;
      if (isIgnored(ignoreSet, a.name, b.name)) { ignoredPairs++; continue; }

      checkedPairs++;
      const res = checkMeshPairCollision(a.bvh, b.bvh, { clearanceWarnMm });
      if (res.clearanceMm < minClearanceMm) minClearanceMm = res.clearanceMm;

      if (res.colliding) {
        findings.push({
          id: `static:interference:${a.name}:${b.name}:${findings.length}`,
          severity: 'fail',
          kind: 'interference',
          parts: [a.name, b.name],
          pose: null,
          clearanceMm: 0,
          overlapPairs: res.overlapPairs,
          contactPointMm: res.contactPointMm,
          message: `Static interference between ${a.name} and ${b.name} (${res.overlapPairs > 0 ? `${res.overlapPairs} overlapping triangle pairs` : 'one is inside the other'})`,
        });
      } else if (res.clearanceMm < clearanceWarnMm) {
        const mid = res.closestPair
          ? [
              roundTo(0.5 * (res.closestPair[0][0] + res.closestPair[1][0]), 4),
              roundTo(0.5 * (res.closestPair[0][1] + res.closestPair[1][1]), 4),
              roundTo(0.5 * (res.closestPair[0][2] + res.closestPair[1][2]), 4),
            ]
          : null;
        findings.push({
          id: `static:clearance:${a.name}:${b.name}:${findings.length}`,
          severity: 'warn',
          kind: 'clearance',
          parts: [a.name, b.name],
          pose: null,
          clearanceMm: res.clearanceMm,
          contactPointMm: mid,
          closestPair: res.closestPair,
          message: res.touching
            ? `${a.name} and ${b.name} touch (${res.facetTolMm > 0 ? `an overlap under ${res.facetTolMm.toFixed(2)} mm would be hidden by the facets of a curved surface` : 'no overlap'})`
            : `Tight clearance between ${a.name} and ${b.name}: ${res.clearanceMm.toFixed(3)} mm (warn < ${clearanceWarnMm.toFixed(3)} mm)`,
        });
      }
    }
  }

  findings.sort(compareFindings);
  const summary = {
    fail: findings.filter((f) => f.severity === 'fail').length,
    warn: findings.filter((f) => f.severity === 'warn').length,
  };
  return {
    findings,
    checkedPairs,
    totalPairs: (prepared.length * (prepared.length - 1)) / 2,
    ignoredPairs,
    skippedParts: prepared.filter((p) => !p.bvh?.root).map((p) => p.name),
    minClearanceMm: Number.isFinite(minClearanceMm) ? roundTo(minClearanceMm, 5) : Infinity,
    summary,
  };
}

function lookupTransform(transforms, part) {
  if (!transforms) return null;
  const keys = [part.name, part.link, part.group].filter(Boolean);
  for (const k of keys) {
    if (transforms instanceof Map) {
      if (transforms.has(k)) return transforms.get(k);
    } else if (Object.prototype.hasOwnProperty.call(transforms, k)) {
      return transforms[k];
    }
  }
  return null;
}

function formatPoseLabel(pose) {
  if (!pose || typeof pose !== 'object') return String(pose ?? '');
  return Object.entries(pose)
    .map(([k, v]) => `${k}=${typeof v === 'number' ? roundTo(v, 2) : v}`)
    .join(', ');
}

/**
 * Verify assembly collisions and clearances across a sweep of poses using fkFn(robot, pose).
 */
export function verifyKinematicSweep(parts, robot, fkFn, poses, options = {}) {
  const clearanceWarnMm = options.clearanceWarnMm ?? 1.0;
  const ignoreSet = makeIgnoreSet(options.ignorePairs);
  const findings = [];
  let minClearanceMm = Infinity;
  let checkedPairs = 0;

  // Cache base BVH for identity transforms
  const baseBvhs = parts.map((p) => resolvePartBvh(p, null));
  const poseList = Array.isArray(poses) ? poses : [];

  for (let pIdx = 0; pIdx < poseList.length; pIdx++) {
    const pose = poseList[pIdx];
    const transforms = fkFn ? fkFn(robot, pose) : null;
    const posedBvhs = parts.map((p, i) => {
      const m = lookupTransform(transforms, p);
      if (!m || isIdentityMatrix(m)) return baseBvhs[i];
      return resolvePartBvh(p, m);
    });

    for (let i = 0; i < parts.length; i++) {
      const a = posedBvhs[i];
      if (!a?.root) continue;
      for (let j = i + 1; j < parts.length; j++) {
        const b = posedBvhs[j];
        if (!b?.root) continue;
        const nameA = parts[i].name;
        const nameB = parts[j].name;
        if (isIgnored(ignoreSet, nameA, nameB)) continue;

        checkedPairs++;
        const res = checkMeshPairCollision(a, b, { clearanceWarnMm });
        if (res.clearanceMm < minClearanceMm) minClearanceMm = res.clearanceMm;

        if (res.colliding) {
          findings.push({
            id: `sweep_contact:${nameA}:${nameB}:${pIdx}:${findings.length}`,
            severity: 'fail',
            kind: 'sweep_contact',
            parts: [nameA, nameB],
            pose,
            clearanceMm: 0,
            overlapPairs: res.overlapPairs,
            contactPointMm: res.contactPointMm,
            message: `Sweep contact between ${nameA} and ${nameB} at ${formatPoseLabel(pose)} (${res.overlapPairs > 0 ? `${res.overlapPairs} overlapping pairs` : 'one is inside the other'})`,
          });
        } else if (res.clearanceMm < clearanceWarnMm) {
          const mid = res.closestPair
            ? [
                roundTo(0.5 * (res.closestPair[0][0] + res.closestPair[1][0]), 4),
                roundTo(0.5 * (res.closestPair[0][1] + res.closestPair[1][1]), 4),
                roundTo(0.5 * (res.closestPair[0][2] + res.closestPair[1][2]), 4),
              ]
            : null;
          findings.push({
            id: `sweep_clearance:${nameA}:${nameB}:${pIdx}:${findings.length}`,
            severity: 'warn',
            kind: 'sweep_clearance',
            parts: [nameA, nameB],
            pose,
            clearanceMm: res.clearanceMm,
            contactPointMm: mid,
            closestPair: res.closestPair,
            message: `Tight sweep clearance between ${nameA} and ${nameB} at ${formatPoseLabel(pose)}: ${res.clearanceMm.toFixed(3)} mm`,
          });
        }
      }
    }
  }

  findings.sort(compareFindings);
  const summary = {
    fail: findings.filter((f) => f.severity === 'fail').length,
    warn: findings.filter((f) => f.severity === 'warn').length,
  };
  return {
    findings,
    checkedPairs,
    totalPairs: (poseList.length * parts.length * (parts.length - 1)) / 2,
    poseCount: poseList.length,
    minClearanceMm: Number.isFinite(minClearanceMm) ? roundTo(minClearanceMm, 5) : Infinity,
    summary,
  };
}

/** World-space BVH of every part at one pose; `transforms` maps part or link names to matrices. */
export function poseParts(parts, transforms = null) {
  return parts.map((p) => ({ name: p.name, bvh: resolvePartBvh(p, lookupTransform(transforms, p)) }));
}

/**
 * Build the obstacle check that verifyEcadMcad() calls for each board volume. Reports parts whose
 * surface enters the volume by more than tolMm, outside the columns of its screws. A part that lies
 * wholly inside is taken as the board or a component on it, and only noted. For a thermal pad it
 * reports the gap to the target part instead.
 */
export function makeKeepoutCheck(parts, tolMm = 0.05) {
  const obstacles = parts.filter((p) => p.bvh?.root && String(p.process || '').toLowerCase() !== 'pcb');
  return (worldBox, { boardName, kind, name, targetPart, volume }) => {
    const { min, max, container, toLocal, toWorld, screwColumns } = volume;
    const corner = (i) => toWorld([i & 1 ? max[0] : min[0], i & 2 ? max[1] : min[1], i & 4 ? max[2] : min[2]]);
    if (kind === 'thermal_pad') {
      if (!targetPart) return null;
      const target = obstacles.find((p) => p.name.toLowerCase() === targetPart.toLowerCase());
      if (!target) return { severity: 'warn', unchecked: true, message: `Thermal pad ${name}: its target part ${targetPart} is not in the model, so the gap was not checked` };
      const faces = [[0, 2, 3], [0, 3, 1], [4, 5, 7], [4, 7, 6], [0, 1, 5], [0, 5, 4], [2, 6, 7], [2, 7, 3], [0, 4, 6], [0, 6, 2], [1, 3, 7], [1, 7, 5]];
      const pad = buildTriangleBvh(new Float32Array(faces.flatMap((f) => f.flatMap(corner))));
      return { part: target.name, clearanceMm: checkMeshPairCollision(pad, target.bvh).clearanceMm };
    }
    const query = { minX: worldBox.min[0], minY: worldBox.min[1], minZ: worldBox.min[2], maxX: worldBox.max[0], maxY: worldBox.max[1], maxZ: worldBox.max[2] };
    const lo = min.map((v) => v + tolMm);
    const hi = max.map((v) => v - tolMm);
    if (lo.some((v, k) => v >= hi[k])) return null;
    const inColumn = (poly) => screwColumns.some((c) => poly.every((p) => Math.hypot(p[0] - c.xMm, p[1] - c.yMm) <= c.radiusMm));
    const hits = [];
    for (const part of obstacles) {
      const { root, triangles, triIndices } = part.bvh;
      if (!aabbOverlap(root, query, 0)) continue;
      let entered = pointInsideBvh(part.bvh, toWorld(min.map((v, k) => (v + max[k]) / 2)))
        && screwColumns.every((c) => Math.hypot((min[0] + max[0]) / 2 - c.xMm, (min[1] + max[1]) / 2 - c.yMm) > c.radiusMm);
      const stack = entered ? [] : [root];
      while (stack.length > 0 && !entered) {
        const node = stack.pop();
        if (!aabbOverlap(node, query, 0)) continue;
        if (node.left) { stack.push(node.left, node.right); continue; }
        for (let i = node.start; i < node.start + node.count && !entered; i++) {
          let poly = readTri(triangles, triIndices[i]).map(toLocal);
          for (let k = 0; k < 3; k++) {
            poly = clipPolyAgainstPlane(poly, (p) => p[k] - lo[k]);
            poly = clipPolyAgainstPlane(poly, (p) => hi[k] - p[k]);
          }
          entered = poly.length > 0 && !inColumn(poly);
        }
      }
      if (!entered) continue;
      let within = true;
      for (let i = 0; i < triangles.length && within; i += 3) {
        const p = toLocal([triangles[i], triangles[i + 1], triangles[i + 2]]);
        within = p.every((v, k) => v >= container.min[k] - tolMm && v <= container.max[k] + tolMm);
      }
      hits.push(within
        ? { part: part.name, severity: 'warn', message: `${part.name} lies wholly inside the ${kind === 'connector_keepout' ? name : `volume of board ${boardName}`} and was taken as part of it` }
        : { part: part.name, hit: true });
    }
    return hits;
  };
}

// ============================================================================
// 5. Tool-Access & Fastener Insertion Sweep
// ============================================================================

function makeOrthoBasis(axis) {
  const ref = Math.abs(axis[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  let u = cross(ref[0], ref[1], ref[2], axis[0], axis[1], axis[2]);
  const ul = Math.hypot(u[0], u[1], u[2]);
  u = [u[0] / ul, u[1] / ul, u[2] / ul];
  const v = cross(axis[0], axis[1], axis[2], u[0], u[1], u[2]);
  return { u, v };
}

function clipPolyAgainstPlane(poly, sideFn) {
  if (poly.length === 0) return [];
  const out = [];
  let prev = poly[poly.length - 1];
  let dPrev = sideFn(prev);
  for (let i = 0; i < poly.length; i++) {
    const curr = poly[i];
    const dCurr = sideFn(curr);
    if (dCurr >= 0) {
      if (dPrev < 0) {
        const f = dPrev / (dPrev - dCurr);
        out.push([
          prev[0] + f * (curr[0] - prev[0]),
          prev[1] + f * (curr[1] - prev[1]),
          prev[2] + f * (curr[2] - prev[2]),
        ]);
      }
      out.push(curr);
    } else if (dPrev >= 0) {
      const f = dPrev / (dPrev - dCurr);
      out.push([
        prev[0] + f * (curr[0] - prev[0]),
        prev[1] + f * (curr[1] - prev[1]),
        prev[2] + f * (curr[2] - prev[2]),
      ]);
    }
    prev = curr;
    dPrev = dCurr;
  }
  return out;
}

// Clip a triangle to the finite cylinder slab [0, length] along axis from origin,
// then compute exact 2D overlap against disk of radius r around the axis.
function triFiniteCylinderHit(a, b, c, origin, axis, u, v, length, radius) {
  const ox = origin[0], oy = origin[1], oz = origin[2];
  const ax = axis[0], ay = axis[1], az = axis[2];
  const toLocal = (p) => {
    const dx = p[0] - ox, dy = p[1] - oy, dz = p[2] - oz;
    return [
      dx * u[0] + dy * u[1] + dz * u[2],
      dx * v[0] + dy * v[1] + dz * v[2],
      dx * ax + dy * ay + dz * az,
    ];
  };

  let poly = [toLocal(a), toLocal(b), toLocal(c)];
  poly = clipPolyAgainstPlane(poly, (p) => p[2]); // t >= 0
  if (poly.length < 3) return null;
  poly = clipPolyAgainstPlane(poly, (p) => length - p[2]); // t <= length
  if (poly.length < 3) return null;

  const r2 = radius * radius;
  let minT = Infinity;
  let hitLocal = null;

  // 1) Any clipped vertex inside disk
  for (const p of poly) {
    if (p[0] * p[0] + p[1] * p[1] <= r2 + EPS && p[2] < minT) {
      minT = p[2];
      hitLocal = p;
    }
  }

  // 2) Edge intersections with circle x^2 + y^2 <= r^2
  for (let i = 0; i < poly.length; i++) {
    const p0 = poly[i];
    const p1 = poly[(i + 1) % poly.length];
    const ex = p1[0] - p0[0], ey = p1[1] - p0[1];
    const A = ex * ex + ey * ey;
    if (A > 1e-16) {
      const s = Math.max(0, Math.min(1, -(p0[0] * ex + p0[1] * ey) / A));
      const cx = p0[0] + s * ex, cy = p0[1] + s * ey;
      if (cx * cx + cy * cy <= r2 + EPS) {
        const tz = p0[2] + s * (p1[2] - p0[2]);
        if (tz < minT) {
          minT = tz;
          hitLocal = [cx, cy, tz];
        }
      }
      // Exact entry into circle when edge crosses boundary
      const B = 2 * (p0[0] * ex + p0[1] * ey);
      const C = p0[0] * p0[0] + p0[1] * p0[1] - r2;
      const disc = B * B - 4 * A * C;
      if (disc >= 0) {
        const sq = Math.sqrt(disc);
        for (const root of [(-B - sq) / (2 * A), (-B + sq) / (2 * A)]) {
          if (root >= 0 && root <= 1) {
            const tz = p0[2] + root * (p1[2] - p0[2]);
            if (tz < minT) {
              minT = tz;
              hitLocal = [p0[0] + root * ex, p0[1] + root * ey, tz];
            }
          }
        }
      }
    }
  }

  // 3) Origin (0,0) inside 2D projected polygon (polygon encloses cylinder axis)
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const pi = poly[i], pj = poly[j];
    const intersect = ((pi[1] > 0) !== (pj[1] > 0)) &&
      (0 < ((pj[0] - pi[0]) * (0 - pi[1])) / (pj[1] - pi[1] + 1e-30) + pi[0]);
    if (intersect) inside = !inside;
  }
  if (inside) {
    // Intersect axis ray with triangle plane for exact t
    const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const e2 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    const h = cross(ax, ay, az, e2[0], e2[1], e2[2]);
    const det = dot(e1[0], e1[1], e1[2], h[0], h[1], h[2]);
    if (Math.abs(det) > 1e-12) {
      const sVec = [ox - a[0], oy - a[1], oz - a[2]];
      const qVec = cross(sVec[0], sVec[1], sVec[2], e1[0], e1[1], e1[2]);
      const tHit = dot(e2[0], e2[1], e2[2], qVec[0], qVec[1], qVec[2]) / det;
      if (tHit >= -EPS && tHit <= length + EPS && tHit < minT) {
        minT = Math.max(0, tHit);
        hitLocal = [0, 0, minT];
      }
    } else if (!hitLocal) {
      const avgT = poly.reduce((acc, p) => acc + p[2], 0) / poly.length;
      if (avgT < minT) {
        minT = avgT;
        hitLocal = [0, 0, avgT];
      }
    }
  }

  if (!hitLocal) return null;
  const hitWorld = [
    ox + hitLocal[0] * u[0] + hitLocal[1] * v[0] + hitLocal[2] * ax,
    oy + hitLocal[0] * u[1] + hitLocal[1] * v[1] + hitLocal[2] * ay,
    oz + hitLocal[0] * u[2] + hitLocal[1] * v[2] + hitLocal[2] * az,
  ];
  return { distanceMm: Math.max(0, minT), hitPointMm: hitWorld };
}

function cylinderWorldAabb(origin, axis, length, radius) {
  const end = [
    origin[0] + axis[0] * length,
    origin[1] + axis[1] * length,
    origin[2] + axis[2] * length,
  ];
  // Tight radial extent along each world axis: r * sqrt(1 - axis_i^2)
  const rx = radius * Math.sqrt(Math.max(0, 1 - axis[0] * axis[0]));
  const ry = radius * Math.sqrt(Math.max(0, 1 - axis[1] * axis[1]));
  const rz = radius * Math.sqrt(Math.max(0, 1 - axis[2] * axis[2]));
  return {
    minX: Math.min(origin[0], end[0]) - rx,
    minY: Math.min(origin[1], end[1]) - ry,
    minZ: Math.min(origin[2], end[2]) - rz,
    maxX: Math.max(origin[0], end[0]) + rx,
    maxY: Math.max(origin[1], end[1]) + ry,
    maxZ: Math.max(origin[2], end[2]) + rz,
  };
}

/**
 * Sweep a tool cylinder along approachAxis from fastener head outward against obstacle BVHs.
 */
export function checkToolAccessSweep(fastener, obstacles, options = {}) {
  const origin = fastener.headPointMm ?? fastener.point ?? fastener.position;
  if (!Array.isArray(origin) || origin.length !== 3) {
    throw new TypeError('fastener must specify headPointMm (or point/position) [x, y, z]');
  }
  const toolDiameterMm = options.toolDiameterMm ?? fastener.toolDiameterMm ?? 6.0;
  const toolLengthMm = options.toolLengthMm ?? fastener.toolLengthMm ?? 50.0;
  const clearanceMm = options.clearanceMm ?? 0;
  const approachAxis = normalizeVec3(options.approachAxis ?? fastener.approachAxis ?? [0, 0, 1]);
  const radius = toolDiameterMm / 2 + clearanceMm;
  const { u, v } = makeOrthoBasis(approachAxis);
  const sweepBox = cylinderWorldAabb(origin, approachAxis, toolLengthMm, radius);
  const ignore = new Set(options.ignoreNames || []);
  if (fastener.name) ignore.add(fastener.name);

  const blockers = [];
  for (const obs of obstacles || []) {
    const name = obs.name ?? 'Obstacle';
    if (ignore.has(name)) continue;
    const bvh = obs.bvh ?? (obs.triangles ? buildTriangleBvh(obs.triangles) : obs);
    if (!bvh?.root || !aabbOverlap(sweepBox, bvh.root, EPS)) continue;

    let minDist = Infinity;
    let bestPt = null;
    const stack = [bvh.root];
    const tris = bvh.triangles;
    const idx = bvh.triIndices;

    while (stack.length > 0) {
      const node = stack.pop();
      if (!aabbOverlap(sweepBox, node, EPS)) continue;
      if (!node.left) {
        for (let i = node.start; i < node.start + node.count; i++) {
          const [a, b, c] = readTri(tris, idx[i]);
          const hit = triFiniteCylinderHit(a, b, c, origin, approachAxis, u, v, toolLengthMm, radius);
          if (hit && hit.distanceMm < minDist) {
            minDist = hit.distanceMm;
            bestPt = hit.hitPointMm;
          }
        }
      } else {
        stack.push(node.left, node.right);
      }
    }

    if (bestPt !== null) {
      blockers.push({
        name,
        minDistanceMm: roundTo(minDist, 4),
        hitPointMm: bestPt.map((c) => roundTo(c, 4)),
      });
    }
  }

  blockers.sort((a, b) => a.minDistanceMm - b.minDistanceMm);
  return {
    clear: blockers.length === 0,
    fastenerName: fastener.name ?? null,
    blockingParts: blockers.map((b) => b.name),
    blockers,
    firstObstructionMm: blockers.length > 0 ? blockers[0].minDistanceMm : null,
    firstBlocker: blockers.length > 0 ? blockers[0].name : null,
    toolDiameterMm,
    toolLengthMm,
    approachAxis: approachAxis.map((c) => roundTo(c, 6)),
  };
}

// ============================================================================
// 6. BVH Raycasting & Wall Thickness Sampling
// ============================================================================

function rayAabbIntersect(ox, oy, oz, invDx, invDy, invDz, node, maxT) {
  let tMin = -Infinity;
  let tMax = Infinity;
  const slab = (o, inv, lo, hi) => {
    if (!Number.isFinite(inv)) return o >= lo && o <= hi; // ray parallel to this slab
    const t1 = (lo - o) * inv;
    const t2 = (hi - o) * inv;
    tMin = Math.max(tMin, Math.min(t1, t2));
    tMax = Math.min(tMax, Math.max(t1, t2));
    return true;
  };
  if (!slab(ox, invDx, node.minX, node.maxX)) return Infinity;
  if (!slab(oy, invDy, node.minY, node.maxY)) return Infinity;
  if (!slab(oz, invDz, node.minZ, node.maxZ)) return Infinity;

  return tMax >= Math.max(0, tMin) && tMin <= maxT ? tMin : Infinity;
}

function rayTriIntersect(ox, oy, oz, dx, dy, dz, tris, triIdx) {
  const b = triIdx * 9;
  const ax = tris[b], ay = tris[b + 1], az = tris[b + 2];
  const e1x = tris[b + 3] - ax, e1y = tris[b + 4] - ay, e1z = tris[b + 5] - az;
  const e2x = tris[b + 6] - ax, e2y = tris[b + 7] - ay, e2z = tris[b + 8] - az;

  const hx = dy * e2z - dz * e2y;
  const hy = dz * e2x - dx * e2z;
  const hz = dx * e2y - dy * e2x;
  const det = e1x * hx + e1y * hy + e1z * hz;
  if (det > -1e-12 && det < 1e-12) return null;

  const invDet = 1 / det;
  const sx = ox - ax, sy = oy - ay, sz = oz - az;
  const u = invDet * (sx * hx + sy * hy + sz * hz);
  if (u < -1e-6 || u > 1 + 1e-6) return null;

  const qx = sy * e1z - sz * e1y;
  const qy = sz * e1x - sx * e1z;
  const qz = sx * e1y - sy * e1x;
  const v = invDet * (dx * qx + dy * qy + dz * qz);
  if (v < -1e-6 || u + v > 1 + 1e-6) return null;

  const t = invDet * (e2x * qx + e2y * qy + e2z * qz);
  if (t <= 1e-6) return null;

  // Triangle outward normal
  const nx = e1y * e2z - e1z * e2y;
  const ny = e1z * e2x - e1x * e2z;
  const nz = e1x * e2y - e1y * e2x;
  const nl = Math.hypot(nx, ny, nz) || 1;
  return { t, triIdx, normal: [nx / nl, ny / nl, nz / nl] };
}

/**
 * Cast a ray through a triangle BVH in O(log T) time.
 * Returns nearest hit { t, triIdx, normal } or null.
 */
export function raycastBvh(bvh, origin, dir, options = {}) {
  if (!bvh?.root) return null;
  const maxDist = options.maxDist ?? Infinity;
  const minDist = options.minDist ?? 1e-5;
  const excludeTriIdx = options.excludeTriIdx ?? -1;
  const requireBackface = options.requireBackface ?? false;

  const ox = origin[0], oy = origin[1], oz = origin[2];
  const dx = dir[0], dy = dir[1], dz = dir[2];
  const invDx = dx === 0 ? Infinity : 1 / dx;
  const invDy = dy === 0 ? Infinity : 1 / dy;
  const invDz = dz === 0 ? Infinity : 1 / dz;

  const tris = bvh.triangles;
  const idx = bvh.triIndices;
  let best = null;
  let bestT = maxDist;
  const stack = [bvh.root];

  while (stack.length > 0) {
    const node = stack.pop();
    const enterT = rayAabbIntersect(ox, oy, oz, invDx, invDy, invDz, node, bestT);
    if (enterT === Infinity || enterT > bestT) continue; // Infinity means that the ray misses the box

    if (!node.left) {
      for (let i = node.start; i < node.start + node.count; i++) {
        const ti = idx[i];
        if (ti === excludeTriIdx) continue;
        const hit = rayTriIntersect(ox, oy, oz, dx, dy, dz, tris, ti);
        if (!hit || hit.t < minDist || hit.t >= bestT) continue;
        if (requireBackface && dot(hit.normal[0], hit.normal[1], hit.normal[2], dx, dy, dz) <= 0) {
          continue;
        }
        bestT = hit.t;
        best = hit;
      }
    } else {
      const tl = rayAabbIntersect(ox, oy, oz, invDx, invDy, invDz, node.left, bestT);
      const tr = rayAabbIntersect(ox, oy, oz, invDx, invDy, invDz, node.right, bestT);
      if (tl < tr) {
        if (tr <= bestT) stack.push(node.right);
        if (tl <= bestT) stack.push(node.left);
      } else {
        if (tl <= bestT) stack.push(node.left);
        if (tr <= bestT) stack.push(node.right);
      }
    }
  }
  return best;
}

function triGeom(tris, i) {
  const b = i * 9;
  const ax = tris[b], ay = tris[b + 1], az = tris[b + 2];
  const bx = tris[b + 3], by = tris[b + 4], bz = tris[b + 5];
  const cx = tris[b + 6], cy = tris[b + 7], cz = tris[b + 8];
  const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
  const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
  const nx = e1y * e2z - e1z * e2y;
  const ny = e1z * e2x - e1x * e2z;
  const nz = e1x * e2y - e1y * e2x;
  const len = Math.hypot(nx, ny, nz);
  return {
    area: 0.5 * len,
    centroid: [(ax + bx + cx) / 3, (ay + by + cy) / 3, (az + bz + cz) / 3],
    normal: len > 1e-12 ? [nx / len, ny / len, nz / len] : [0, 0, 1],
  };
}

/**
 * BVH-accelerated inward-normal wall thickness field sampling.
 */
export function computeWallThicknessField(bvh, trisInput, options = {}) {
  const tris = asFloat32Tris(trisInput ?? bvh?.triangles);
  const useBvh = bvh?.root ? bvh : buildTriangleBvh(tris);
  const minWallMm = options.minWallMm ?? 1.2;
  const maxSamples = Math.max(1, options.maxSamples ?? 500);
  const triCount = (tris.length / 9) | 0;

  if (triCount === 0) {
    return { minThicknessMm: 0, medianThicknessMm: 0, thinCount: 0, sampleCount: 0, minWallMm, samples: [] };
  }

  // Build deterministic area-weighted sample list so large faces are well-represented
  const geoms = new Array(triCount);
  let totalArea = 0;
  for (let i = 0; i < triCount; i++) {
    const g = triGeom(tris, i);
    geoms[i] = g;
    totalArea += g.area;
  }

  const targetSamples = Math.min(maxSamples, triCount);
  const chosen = [];
  if (triCount <= maxSamples) {
    for (let i = 0; i < triCount; i++) {
      if (geoms[i].area > 1e-10) chosen.push(i);
    }
  } else if (totalArea > 0) {
    const step = totalArea / targetSamples;
    let cum = 0;
    let nextTarget = step * 0.5;
    for (let i = 0; i < triCount; i++) {
      cum += geoms[i].area;
      while (nextTarget <= cum && chosen.length < targetSamples) {
        chosen.push(i);
        nextTarget += step;
      }
    }
  }

  const samples = [];
  const weightedThicknesses = [];
  let totalSampleWeight = 0;
  let minThicknessMm = Infinity;
  let thinCount = 0;
  const useTriangleAreaWeight = triCount <= maxSamples;

  for (const ti of chosen) {
    const { centroid, normal, area } = geoms[ti];
    const dir = [-normal[0], -normal[1], -normal[2]];
    const origin = [
      centroid[0] - normal[0] * 1e-4,
      centroid[1] - normal[1] * 1e-4,
      centroid[2] - normal[2] * 1e-4,
    ];
    let hit = raycastBvh(useBvh, origin, dir, { excludeTriIdx: ti, minDist: 1e-4, requireBackface: true });
    if (!hit) {
      hit = raycastBvh(useBvh, origin, dir, { excludeTriIdx: ti, minDist: 1e-4, requireBackface: false });
    }
    if (!hit) continue;
    const thicknessMm = roundTo(hit.t + 1e-4, 4);
    const thin = thicknessMm < minWallMm - 1e-6;
    if (thin) thinCount++;
    if (thicknessMm < minThicknessMm) minThicknessMm = thicknessMm;
    const weight = useTriangleAreaWeight ? area : 1;
    weightedThicknesses.push({ thicknessMm, weight });
    totalSampleWeight += weight;
    samples.push({
      point: centroid.map((c) => roundTo(c, 4)),
      normal: normal.map((c) => roundTo(c, 4)),
      thicknessMm,
      thin,
    });
  }

  weightedThicknesses.sort((a, b) => a.thicknessMm - b.thicknessMm);
  let medianThicknessMm = 0;
  if (weightedThicknesses.length > 0) {
    const halfWeight = totalSampleWeight * 0.5;
    let cum = 0;
    medianThicknessMm = weightedThicknesses[weightedThicknesses.length - 1].thicknessMm;
    for (const item of weightedThicknesses) {
      cum += item.weight;
      if (cum >= halfWeight) {
        medianThicknessMm = item.thicknessMm;
        break;
      }
    }
  }

  return {
    minThicknessMm: Number.isFinite(minThicknessMm) ? roundTo(minThicknessMm, 4) : 0,
    medianThicknessMm: roundTo(medianThicknessMm, 4),
    thinCount,
    sampleCount: samples.length,
    minWallMm,
    samples,
  };
}

// ============================================================================
// 7. ISO Fits, Bearings, Dowels, Fastener Bores & Heat-Set Inserts
// ============================================================================

const BEARING_OD_TABLE = Object.freeze([
  { name: '608', odMm: 22 },
  { name: '6001', odMm: 28 },
  { name: '6202', odMm: 35 },
  { name: '6805', odMm: 37 },
  { name: '6814', odMm: 90 },
  { name: '61820', odMm: 125 },
]);

const DOWEL_H7_TABLE = Object.freeze([
  { nominalMm: 3, upperMm: 0.010 },
  { nominalMm: 4, upperMm: 0.012 },
  { nominalMm: 5, upperMm: 0.012 },
  { nominalMm: 6, upperMm: 0.012 },
  { nominalMm: 8, upperMm: 0.015 },
  { nominalMm: 10, upperMm: 0.015 },
]);

const METRIC_FASTENER_TABLE = Object.freeze([
  { name: 'M2.5', tapMm: 2.05, closeMm: 2.7, mediumMm: 2.9, insertMinMm: null, insertMaxMm: null },
  { name: 'M3', tapMm: 2.5, closeMm: 3.2, mediumMm: 3.4, insertMinMm: 4.0, insertMaxMm: 4.6 },
  { name: 'M4', tapMm: 3.3, closeMm: 4.3, mediumMm: 4.5, insertMinMm: 5.6, insertMaxMm: 6.0 },
  { name: 'M5', tapMm: 4.2, closeMm: 5.3, mediumMm: 5.5, insertMinMm: 6.4, insertMaxMm: 7.0 },
  { name: 'M6', tapMm: 5.0, closeMm: 6.4, mediumMm: 6.6, insertMinMm: null, insertMaxMm: null },
  { name: 'M8', tapMm: 6.8, closeMm: 8.4, mediumMm: 9.0, insertMinMm: null, insertMaxMm: null },
]);

/**
 * Match detected internal cylinders against robotics bearing ODs, ISO H7 dowel bores,
 * metric clearance/tap holes, and common heat-set insert bosses.
 */
export function checkIsoBores(cylinders = []) {
  const matches = [];
  const findings = [];

  for (let i = 0; i < cylinders.length; i++) {
    const cyl = cylinders[i];
    const d = Number(cyl.diameterMm);
    if (!Number.isFinite(d) || d <= 0) continue;
    if (cyl.isInternal === false) continue; // a shaft or boss, not a bore
    const label = cyl.name ?? cyl.id ?? `bore_${i}`;
    let matched = false;

    // 1. Robotics bearing OD seats
    for (const brg of BEARING_OD_TABLE) {
      const dev = d - brg.odMm;
      if (Math.abs(dev) <= 0.35) {
        let fitBand = 'out_of_range';
        let severity = 'warn';
        if (dev >= -0.035 && dev <= 0.000) {
          fitBand = 'press_fit';
          severity = 'info';
        } else if (dev > 0.000 && dev <= 0.015) {
          fitBand = 'transition_fit';
          severity = 'info';
        } else if (dev > 0.015 && dev <= 0.050) {
          fitBand = 'slip_fit';
          severity = 'info';
        } else if (dev < -0.045) {
          fitBand = 'undersize';
          severity = 'fail';
        } else if (dev > 0.050) {
          fitBand = 'oversize';
          severity = 'warn';
        } else {
          fitBand = 'tight_press_fit';
          severity = 'warn';
        }
        const m = {
          cylinder: label,
          category: 'bearing',
          designation: brg.name,
          nominalMm: brg.odMm,
          measuredMm: roundTo(d, 4),
          deviationMm: roundTo(dev, 4),
          fitBand,
          status: severity === 'info' ? 'ok' : severity,
          message: `Bearing ${brg.name} OD Ø${brg.odMm} bore (${label}): Ø${d.toFixed(3)} mm (${fitBand}, dev ${dev >= 0 ? '+' : ''}${dev.toFixed(3)} mm)`,
        };
        matches.push(m);
        findings.push({
          id: `iso:bearing:${brg.name}:${label}:${i}`,
          severity,
          kind: 'dfm_bore',
          parts: [label],
          value: roundTo(dev, 4),
          unit: 'mm',
          message: m.message,
        });
        matched = true;
        break;
      }
    }
    if (matched) continue;

    // 2. Standard dowel H7 bores
    for (const dwl of DOWEL_H7_TABLE) {
      const dev = d - dwl.nominalMm;
      if (Math.abs(dev) <= 0.12) {
        let fitBand = 'H7_ok';
        let severity = 'info';
        // e.g. an M2.5 medium clearance hole (Ø2.9) is not a bad Ø3 dowel bore
        const isFastenerHole = METRIC_FASTENER_TABLE.some((f) =>
          [f.tapMm, f.closeMm, f.mediumMm].some((n) => Math.abs(d - n) <= 0.05 && Math.abs(d - n) < Math.abs(dev)));
        if (dev < -0.002 && isFastenerHole) break;
        if (dev < -0.002) {
          fitBand = 'undersize_below_H7';
          severity = 'fail';
        } else if (dev > dwl.upperMm + 0.002) {
          fitBand = 'oversize_above_H7';
          severity = 'warn';
        }
        const m = {
          cylinder: label,
          category: 'dowel_h7',
          designation: `Ø${dwl.nominalMm} H7`,
          nominalMm: dwl.nominalMm,
          measuredMm: roundTo(d, 4),
          deviationMm: roundTo(dev, 4),
          fitBand,
          status: severity === 'info' ? 'ok' : severity,
          message: `Dowel Ø${dwl.nominalMm} H7 (${label}): Ø${d.toFixed(3)} mm (${fitBand}, band +0.000/+${dwl.upperMm.toFixed(3)} mm)`,
        };
        matches.push(m);
        findings.push({
          id: `iso:dowel:${dwl.nominalMm}:${label}:${i}`,
          severity,
          kind: 'dfm_bore',
          parts: [label],
          value: roundTo(dev, 4),
          unit: 'mm',
          message: m.message,
        });
        matched = true;
        break;
      }
    }
    if (matched) continue;

    // 3. Heat-set insert bosses
    for (const f of METRIC_FASTENER_TABLE) {
      if (f.insertMinMm !== null && d >= f.insertMinMm - 0.15 && d <= f.insertMaxMm + 0.15) {
        // Avoid misclassifying M5 close/medium clearance (5.3/5.5) or M4 close (4.3 vs M3 insert 4.0-4.6)
        if (cyl.typeHint === 'clearance' || cyl.typeHint === 'tap') continue;
        const inBand = d >= f.insertMinMm && d <= f.insertMaxMm;
        const severity = inBand ? 'info' : 'warn';
        const m = {
          cylinder: label,
          category: 'heat_set_insert',
          designation: `${f.name} insert`,
          nominalMm: roundTo(0.5 * (f.insertMinMm + f.insertMaxMm), 3),
          measuredMm: roundTo(d, 4),
          deviationMm: roundTo(d - 0.5 * (f.insertMinMm + f.insertMaxMm), 4),
          fitBand: inBand ? 'insert_ok' : 'insert_borderline',
          status: inBand ? 'ok' : 'warn',
          message: `${f.name} heat-set insert boss (${label}): Ø${d.toFixed(3)} mm (target Ø${f.insertMinMm.toFixed(1)}–${f.insertMaxMm.toFixed(1)} mm)`,
        };
        matches.push(m);
        findings.push({
          id: `iso:insert:${f.name}:${label}:${i}`,
          severity,
          kind: 'dfm_bore',
          parts: [label],
          value: roundTo(d, 4),
          unit: 'mm',
          message: m.message,
        });
        matched = true;
        break;
      }
    }
    if (matched) continue;

    // 4. Metric clearance and tap holes
    for (const f of METRIC_FASTENER_TABLE) {
      if (Math.abs(d - f.closeMm) <= 0.12) {
        const m = {
          cylinder: label,
          category: 'clearance',
          designation: `${f.name} close`,
          nominalMm: f.closeMm,
          measuredMm: roundTo(d, 4),
          deviationMm: roundTo(d - f.closeMm, 4),
          fitBand: d >= f.closeMm - 0.05 ? 'clearance_ok' : 'tight',
          status: d >= f.closeMm - 0.05 ? 'ok' : 'warn',
          message: `${f.name} close clearance (${label}): Ø${d.toFixed(3)} mm (nominal Ø${f.closeMm.toFixed(2)} mm)`,
        };
        matches.push(m);
        findings.push({
          id: `iso:clearance:${f.name}:${label}:${i}`,
          severity: m.status === 'ok' ? 'info' : 'warn',
          kind: 'dfm_bore',
          parts: [label],
          value: roundTo(d - f.closeMm, 4),
          unit: 'mm',
          message: m.message,
        });
        matched = true;
        break;
      }
      if (Math.abs(d - f.mediumMm) <= 0.15) {
        const m = {
          cylinder: label,
          category: 'clearance',
          designation: `${f.name} medium`,
          nominalMm: f.mediumMm,
          measuredMm: roundTo(d, 4),
          deviationMm: roundTo(d - f.mediumMm, 4),
          fitBand: d >= f.mediumMm - 0.05 ? 'clearance_ok' : 'tight',
          status: d >= f.mediumMm - 0.05 ? 'ok' : 'warn',
          message: `${f.name} medium clearance (${label}): Ø${d.toFixed(3)} mm (nominal Ø${f.mediumMm.toFixed(2)} mm)`,
        };
        matches.push(m);
        findings.push({
          id: `iso:clearance:${f.name}:${label}:${i}`,
          severity: m.status === 'ok' ? 'info' : 'warn',
          kind: 'dfm_bore',
          parts: [label],
          value: roundTo(d - f.mediumMm, 4),
          unit: 'mm',
          message: m.message,
        });
        matched = true;
        break;
      }
      if (Math.abs(d - f.tapMm) <= 0.10) {
        const m = {
          cylinder: label,
          category: 'tap',
          designation: `${f.name} tap`,
          nominalMm: f.tapMm,
          measuredMm: roundTo(d, 4),
          deviationMm: roundTo(d - f.tapMm, 4),
          fitBand: Math.abs(d - f.tapMm) <= 0.05 ? 'tap_ok' : 'tap_borderline',
          status: Math.abs(d - f.tapMm) <= 0.05 ? 'ok' : 'warn',
          message: `${f.name} tap drill (${label}): Ø${d.toFixed(3)} mm (nominal Ø${f.tapMm.toFixed(2)} mm)`,
        };
        matches.push(m);
        findings.push({
          id: `iso:tap:${f.name}:${label}:${i}`,
          severity: m.status === 'ok' ? 'info' : 'warn',
          kind: 'dfm_bore',
          parts: [label],
          value: roundTo(d - f.tapMm, 4),
          unit: 'mm',
          message: m.message,
        });
        matched = true;
        break;
      }
    }
  }

  return { matches, findings };
}

// ============================================================================
// 8. Multi-Process Robotics DFM Rule Packs (FDM, CNC 3-Axis, Sheet Metal)
// ============================================================================

function edgeKey(a, b) {
  const q = (p) => `${Math.round(p[0] * 1000)},${Math.round(p[1] * 1000)},${Math.round(p[2] * 1000)}`;
  const ka = q(a), kb = q(b);
  return ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
}

function vertexKey(p) {
  return `${Math.round(p[0] * 1000)},${Math.round(p[1] * 1000)},${Math.round(p[2] * 1000)}`;
}

function detectMeshConcaveEdges(tris, maxDihedralDeg = 160) {
  const triCount = (tris.length / 9) | 0;
  const edges = new Map();
  for (let i = 0; i < triCount; i++) {
    const [v0, v1, v2] = readTri(tris, i);
    const { normal, centroid } = triGeom(tris, i);
    const pairs = [[v0, v1], [v1, v2], [v2, v0]];
    for (const [a, b] of pairs) {
      const k = edgeKey(a, b);
      if (!edges.has(k)) {
        edges.set(k, [{ normal, centroid, a, b }]);
      } else {
        edges.get(k).push({ normal, centroid, a, b });
      }
    }
  }

  const cosThreshold = Math.cos((180 - maxDihedralDeg) * DEG2RAD);
  let concaveCount = 0;
  for (const list of edges.values()) {
    if (list.length !== 2) continue;
    const f0 = list[0], f1 = list[1];
    const cosAngle = dot(f0.normal[0], f0.normal[1], f0.normal[2], f1.normal[0], f1.normal[1], f1.normal[2]);
    if (cosAngle >= cosThreshold) continue; // nearly coplanar
    // Check concavity: vector from f0 centroid to f1 centroid has positive dot with f0 normal
    const dx = f1.centroid[0] - f0.centroid[0];
    const dy = f1.centroid[1] - f0.centroid[1];
    const dz = f1.centroid[2] - f0.centroid[2];
    if (dot(dx, dy, dz, f0.normal[0], f0.normal[1], f0.normal[2]) > 1e-4) {
      concaveCount++;
    }
  }
  return concaveCount;
}

function detectFloatingIslands(tris, minZ, layerHeightMm = 0.2) {
  const triCount = (tris.length / 9) | 0;
  const adj = new Map();
  const coords = new Map();
  const addEdge = (a, b) => {
    const ka = vertexKey(a), kb = vertexKey(b);
    if (!coords.has(ka)) coords.set(ka, a);
    if (!coords.has(kb)) coords.set(kb, b);
    if (!adj.has(ka)) adj.set(ka, new Set());
    if (!adj.has(kb)) adj.set(kb, new Set());
    adj.get(ka).add(kb);
    adj.get(kb).add(ka);
  };
  for (let i = 0; i < triCount; i++) {
    const [a, b, c] = readTri(tris, i);
    addEdge(a, b); addEdge(b, c); addEdge(c, a);
  }
  let islands = 0;
  for (const [k, neighbors] of adj) {
    const p = coords.get(k);
    if (p[2] <= minZ + layerHeightMm) continue;
    let isLocalMin = true;
    for (const nk of neighbors) {
      if (coords.get(nk)[2] < p[2] - 1e-4) {
        isLocalMin = false;
        break;
      }
    }
    if (isLocalMin && neighbors.size > 0) islands++;
  }
  return islands;
}

/**
 * Run process-specific robotics DFM rule packs: 'fdm', 'cnc', or 'sheet'.
 */
export function runRoboticsDfm(partMeta = {}, bvh = null, trisInput = null, options = {}) {
  const partName = partMeta.name ?? 'part';
  const rawProc = String(partMeta.process ?? options.process ?? 'fdm').toLowerCase();
  const process = rawProc === 'sheet_metal' ? 'sheet' : rawProc;
  const tris = trisInput ? asFloat32Tris(trisInput) : bvh?.triangles ?? null;
  const useBvh = bvh?.root ? bvh : (tris && tris.length >= 9 ? buildTriangleBvh(tris) : null);
  const bounds = useBvh?.bounds ?? computeBounds(tris ?? new Float32Array(0));
  const dims = [
    bounds.max[0] - bounds.min[0],
    bounds.max[1] - bounds.min[1],
    bounds.max[2] - bounds.min[2],
  ];

  const findings = [];
  const metrics = { dimsMm: dims.map((v) => roundTo(v, 3)) };
  const cylinders = options.cylinders ?? partMeta.cylinders ?? [];

  if (process === 'fdm') {
    const bed = options.printerBedMm ?? partMeta.printerBedMm ?? [220, 220, 250];
    const [dx, dy, dz] = dims;
    const fitsDirect = dx <= bed[0] + EPS && dy <= bed[1] + EPS && dz <= bed[2] + EPS;
    const fitsRotated = dy <= bed[0] + EPS && dx <= bed[1] + EPS && dz <= bed[2] + EPS;
    const bedFit = fitsDirect || fitsRotated;
    metrics.printerBedMm = bed;
    metrics.bedFit = bedFit;
    if (!bedFit) {
      findings.push({
        id: `dfm:fdm:bed_fit:${partName}`,
        severity: 'fail',
        kind: 'dfm_fdm',
        parts: [partName],
        value: roundTo(Math.max(dx - bed[0], dy - bed[1], dz - bed[2]), 2),
        unit: 'mm',
        message: `${partName} (${dx.toFixed(1)}×${dy.toFixed(1)}×${dz.toFixed(1)} mm) exceeds FDM bed (${bed[0]}×${bed[1]}×${bed[2]} mm)`,
      });
    }

    if (tris && tris.length >= 9) {
      const overhangAngleDeg = options.overhangAngleDeg ?? 45;
      const overhangCos = -Math.cos(overhangAngleDeg * DEG2RAD);
      const triCount = (tris.length / 9) | 0;
      let totalArea = 0;
      let overhangArea = 0;
      let bridgeMaxSpan = 0;
      const minZ = bounds.min[2];

      for (let i = 0; i < triCount; i++) {
        const g = triGeom(tris, i);
        totalArea += g.area;
        if (g.centroid[2] > minZ + 0.15 && g.normal[2] < overhangCos) {
          overhangArea += g.area;
          if (g.normal[2] < -0.95) {
            const [a, b, c] = readTri(tris, i);
            const span = Math.max(
              Math.hypot(b[0] - a[0], b[1] - a[1]),
              Math.hypot(c[0] - b[0], c[1] - b[1]),
              Math.hypot(a[0] - c[0], a[1] - c[1]),
            );
            if (span > bridgeMaxSpan) bridgeMaxSpan = span;
          }
        }
      }

      const overhangPct = totalArea > 0 ? roundTo((overhangArea / totalArea) * 100, 2) : 0;
      metrics.overhangPct = overhangPct;
      metrics.maxBridgeSpanMm = roundTo(bridgeMaxSpan, 2);

      if (overhangPct > (options.maxOverhangPct ?? 5)) {
        findings.push({
          id: `dfm:fdm:overhang:${partName}`,
          severity: 'warn',
          kind: 'dfm_fdm',
          parts: [partName],
          value: overhangPct,
          unit: '%',
          message: `${partName} has ${overhangPct.toFixed(1)}% overhang area (> ${overhangAngleDeg}° from vertical)`,
        });
      }

      const maxBridgeMm = options.maxBridgeMm ?? 15;
      if (bridgeMaxSpan > maxBridgeMm) {
        findings.push({
          id: `dfm:fdm:bridge:${partName}`,
          severity: 'warn',
          kind: 'dfm_fdm',
          parts: [partName],
          value: roundTo(bridgeMaxSpan, 2),
          unit: 'mm',
          message: `${partName} has unsupported horizontal bridge span of ${bridgeMaxSpan.toFixed(1)} mm (> ${maxBridgeMm} mm)`,
        });
      }

      const floatingIslands = detectFloatingIslands(tris, minZ, options.layerHeightMm ?? 0.2);
      metrics.floatingIslands = floatingIslands;
      if (floatingIslands > 0) {
        findings.push({
          id: `dfm:fdm:islands:${partName}`,
          severity: 'warn',
          kind: 'dfm_fdm',
          parts: [partName],
          value: floatingIslands,
          unit: 'count',
          message: `${partName} has ${floatingIslands} floating island local minima requiring support`,
        });
      }

      const minWallMm = options.minWallMm ?? partMeta.minWallMm ?? 1.2;
      const wall = computeWallThicknessField(useBvh, tris, {
        minWallMm,
        maxSamples: options.maxSamples ?? 300,
      });
      metrics.minWallThicknessMm = wall.minThicknessMm;
      metrics.thinWallCount = wall.thinCount;
      if (wall.thinCount > 0) {
        findings.push({
          id: `dfm:fdm:thin_wall:${partName}`,
          severity: 'warn',
          kind: 'dfm_fdm',
          parts: [partName],
          value: wall.minThicknessMm,
          unit: 'mm',
          message: `${partName} has ${wall.thinCount} thin-wall samples (min ${wall.minThicknessMm.toFixed(2)} mm < ${minWallMm.toFixed(2)} mm)`,
        });
      }
    }
  } else if (process === 'cnc') {
    const toolRadiusMm = options.cncToolRadiusMm ?? partMeta.cncToolRadiusMm ?? 3.175;
    const setupAxis = normalizeVec3(options.setupAxis ?? partMeta.setupAxis ?? '+Z');
    const minWebMm = options.minWebMm ?? 1.5;
    metrics.cncToolRadiusMm = toolRadiusMm;
    metrics.setupAxis = setupAxis.map((v) => roundTo(v, 4));

    // Check internal corners / pockets / cylinders
    const corners = options.corners ?? partMeta.corners ?? [];
    for (let i = 0; i < corners.length; i++) {
      const c = corners[i];
      const r = Number(c.radiusMm);
      if (Number.isFinite(r) && r < toolRadiusMm - 1e-4) {
        findings.push({
          id: `dfm:cnc:corner_radius:${partName}:${c.name ?? i}`,
          severity: 'fail',
          kind: 'dfm_cnc',
          parts: [partName],
          value: roundTo(r, 3),
          unit: 'mm',
          message: `Internal corner ${c.name ?? i} radius R${r.toFixed(2)} mm < CNC tool radius R${toolRadiusMm.toFixed(2)} mm`,
        });
      }
    }

    for (let i = 0; i < cylinders.length; i++) {
      const cyl = cylinders[i];
      const d = Number(cyl.diameterMm);
      const depth = Number(cyl.depthMm);
      const label = cyl.name ?? cyl.id ?? `feature_${i}`;
      if (Number.isFinite(cyl.cornerRadiusMm) && cyl.cornerRadiusMm < toolRadiusMm - 1e-4) {
        findings.push({
          id: `dfm:cnc:corner_radius:${partName}:${label}`,
          severity: 'fail',
          kind: 'dfm_cnc',
          parts: [partName],
          value: roundTo(cyl.cornerRadiusMm, 3),
          unit: 'mm',
          message: `Feature ${label} internal corner R${cyl.cornerRadiusMm.toFixed(2)} mm < CNC tool radius R${toolRadiusMm.toFixed(2)} mm`,
        });
      }
      if (Number.isFinite(d) && d > 0 && Number.isFinite(depth) && depth > 0) {
        const ratio = depth / d;
        if (ratio > 4) {
          findings.push({
            id: `dfm:cnc:depth_ratio:${partName}:${label}`,
            severity: 'warn',
            kind: 'dfm_cnc',
            parts: [partName],
            value: roundTo(ratio, 2),
            unit: ':1',
            message: `Deep pocket/bore ${label} depth:diameter ratio ${ratio.toFixed(1)}:1 (> 4:1) exceeds standard 3-axis reach`,
          });
        }
      }
    }

    const pockets = options.pockets ?? partMeta.pockets ?? [];
    for (let i = 0; i < pockets.length; i++) {
      const p = pockets[i];
      const label = p.name ?? `pocket_${i}`;
      if (Number.isFinite(p.cornerRadiusMm) && p.cornerRadiusMm < toolRadiusMm - 1e-4) {
        findings.push({
          id: `dfm:cnc:pocket_corner:${partName}:${label}`,
          severity: 'fail',
          kind: 'dfm_cnc',
          parts: [partName],
          value: roundTo(p.cornerRadiusMm, 3),
          unit: 'mm',
          message: `Pocket ${label} internal vertical corner R${p.cornerRadiusMm.toFixed(2)} mm < CNC tool radius R${toolRadiusMm.toFixed(2)} mm`,
        });
      }
      if (Number.isFinite(p.depthMm) && Number.isFinite(p.widthMm) && p.widthMm > 0) {
        const ratio = p.depthMm / p.widthMm;
        if (ratio > 4) {
          findings.push({
            id: `dfm:cnc:pocket_depth:${partName}:${label}`,
            severity: 'warn',
            kind: 'dfm_cnc',
            parts: [partName],
            value: roundTo(ratio, 2),
            unit: ':1',
            message: `Pocket ${label} depth:width ratio ${ratio.toFixed(1)}:1 (> 4:1)`,
          });
        }
      }
    }

    // Mesh undercut & thin-web checks along setupAxis
    if (useBvh && tris && tris.length >= 9) {
      const triCount = (tris.length / 9) | 0;
      let undercutTris = 0;
      for (let i = 0; i < triCount; i++) {
        const { normal, centroid, area } = triGeom(tris, i);
        if (area < 1e-8) continue;
        // Surface facing opposite the spindle approach? Check if occluded along +setupAxis
        if (dot(normal[0], normal[1], normal[2], setupAxis[0], setupAxis[1], setupAxis[2]) < -0.15) {
          const hit = raycastBvh(useBvh, centroid, setupAxis, { excludeTriIdx: i, minDist: 1e-3 });
          if (hit) undercutTris++;
        }
      }
      metrics.undercutTriangles = undercutTris;
      if (undercutTris > 0) {
        findings.push({
          id: `dfm:cnc:undercut:${partName}`,
          severity: 'warn',
          kind: 'dfm_cnc',
          parts: [partName],
          value: undercutTris,
          unit: 'tris',
          message: `${partName} has ${undercutTris} undercut faces occluded along setup axis [${setupAxis.map((v) => roundTo(v, 2)).join(', ')}]`,
        });
      }

      const wall = computeWallThicknessField(useBvh, tris, {
        minWallMm: minWebMm,
        maxSamples: options.maxSamples ?? 300,
      });
      metrics.minWebThicknessMm = wall.minThicknessMm;
      metrics.thinWebCount = wall.thinCount;
      if (wall.thinCount > 0) {
        findings.push({
          id: `dfm:cnc:thin_web:${partName}`,
          severity: 'warn',
          kind: 'dfm_cnc',
          parts: [partName],
          value: wall.minThicknessMm,
          unit: 'mm',
          message: `${partName} has ${wall.thinCount} thin webs (min ${wall.minThicknessMm.toFixed(2)} mm < ${minWebMm.toFixed(2)} mm)`,
        });
      }
    }
  } else if (process === 'sheet') {
    let nominalThickness = Number(partMeta.thicknessMm ?? options.thicknessMm);
    let wall = null;
    if (useBvh && tris && tris.length >= 9) {
      wall = computeWallThicknessField(useBvh, tris, {
        minWallMm: 0.1,
        maxSamples: options.maxSamples ?? 300,
      });
      if (!Number.isFinite(nominalThickness) || nominalThickness <= 0) {
        nominalThickness = wall.medianThicknessMm || wall.minThicknessMm;
      }
    }
    if (!Number.isFinite(nominalThickness) || nominalThickness <= 0) {
      nominalThickness = 2.0;
    }
    metrics.nominalThicknessMm = roundTo(nominalThickness, 3);

    // Thickness uniformity check
    if (wall && wall.samples.length > 0) {
      const tol = nominalThickness * 0.15;
      const nonUniform = wall.samples.filter((s) => Math.abs(s.thicknessMm - nominalThickness) > tol && s.thicknessMm < nominalThickness * 3);
      const uniformPct = roundTo(((wall.samples.length - nonUniform.length) / wall.samples.length) * 100, 1);
      metrics.thicknessUniformityPct = uniformPct;
      if (nonUniform.length > Math.max(2, wall.samples.length * 0.15)) {
        findings.push({
          id: `dfm:sheet:uniformity:${partName}`,
          severity: 'warn',
          kind: 'dfm_sheet',
          parts: [partName],
          value: uniformPct,
          unit: '%',
          message: `${partName} wall thickness uniformity is ${uniformPct}% relative to nominal ${nominalThickness.toFixed(2)} mm`,
        });
      }
    }

    // Sharp internal corners / bend radii
    const bends = options.bends ?? partMeta.bends ?? [];
    for (let i = 0; i < bends.length; i++) {
      const b = bends[i];
      if (Number.isFinite(b.innerRadiusMm) && b.innerRadiusMm < nominalThickness * 0.8) {
        findings.push({
          id: `dfm:sheet:bend_radius:${partName}:${b.name ?? i}`,
          severity: 'warn',
          kind: 'dfm_sheet',
          parts: [partName],
          value: roundTo(b.innerRadiusMm, 3),
          unit: 'mm',
          message: `Bend ${b.name ?? i} inner radius R${b.innerRadiusMm.toFixed(2)} mm < 0.8× thickness (${(nominalThickness * 0.8).toFixed(2)} mm)`,
        });
      }
    }
    if (tris && tris.length >= 9 && bends.length === 0) {
      const concaveCount = detectMeshConcaveEdges(tris, 160);
      metrics.sharpConcaveEdges = concaveCount;
      if (concaveCount > 0) {
        findings.push({
          id: `dfm:sheet:sharp_corner:${partName}`,
          severity: 'warn',
          kind: 'dfm_sheet',
          parts: [partName],
          value: concaveCount,
          unit: 'edges',
          message: `${partName} has ${concaveCount} sharp internal concave edges (verify bend radius/relief >= ${nominalThickness.toFixed(2)} mm)`,
        });
      }
    }

    // Hole-to-edge / hole-to-bend distance < 2 * thickness
    const minDist = 2 * nominalThickness;
    const holes = options.holes ?? partMeta.holes ?? cylinders;
    for (let i = 0; i < holes.length; i++) {
      const h = holes[i];
      const label = h.name ?? h.id ?? `hole_${i}`;
      const r = Number.isFinite(h.diameterMm) ? h.diameterMm / 2 : 0;
      let edgeDist = Number.isFinite(h.edgeDistanceMm) ? h.edgeDistanceMm : null;
      if (edgeDist === null && Array.isArray(h.centerMm)) {
        const [cx, cy] = h.centerMm;
        edgeDist = Math.min(
          cx - bounds.min[0] - r,
          bounds.max[0] - cx - r,
          cy - bounds.min[1] - r,
          bounds.max[1] - cy - r,
        );
      }
      if (edgeDist !== null && edgeDist < minDist - 1e-4) {
        findings.push({
          id: `dfm:sheet:hole_edge:${partName}:${label}`,
          severity: 'warn',
          kind: 'dfm_sheet',
          parts: [partName],
          value: roundTo(edgeDist, 3),
          unit: 'mm',
          message: `Hole ${label} edge distance ${edgeDist.toFixed(2)} mm < 2× thickness (${minDist.toFixed(2)} mm)`,
        });
      }
      if (Number.isFinite(h.bendDistanceMm) && h.bendDistanceMm < minDist - 1e-4) {
        findings.push({
          id: `dfm:sheet:hole_bend:${partName}:${label}`,
          severity: 'warn',
          kind: 'dfm_sheet',
          parts: [partName],
          value: roundTo(h.bendDistanceMm, 3),
          unit: 'mm',
          message: `Hole ${label} bend distance ${h.bendDistanceMm.toFixed(2)} mm < 2× thickness (${minDist.toFixed(2)} mm)`,
        });
      }
    }
  } else {
    throw new TypeError(`Unsupported DFM process "${process}". Expected 'fdm', 'cnc', or 'sheet'.`);
  }

  const isoBores = checkIsoBores(cylinders);
  for (const f of isoBores.findings) {
    if (f.severity !== 'info') findings.push(f);
  }

  findings.sort(compareFindings);
  const summary = {
    fail: findings.filter((f) => f.severity === 'fail').length,
    warn: findings.filter((f) => f.severity === 'warn').length,
    info: isoBores.findings.filter((f) => f.severity === 'info').length,
  };
  return {
    process,
    part: partName,
    passed: summary.fail === 0,
    findings,
    metrics,
    isoBores,
    summary,
  };
}

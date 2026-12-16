// Pure sketch logic for the Part Studio sketcher (no DOM, no three.js), so it
// can be unit-tested in Node. All sketch coordinates are millimetres in the
// sketch plane's own 2D frame: 3D = origin + x * u + y * v (part STL frame).

// ---------------------------------------------------------------------------
// Small vector helpers (plain arrays, [x, y, z])
// ---------------------------------------------------------------------------
const sub3 = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len3 = (a) => Math.hypot(a[0], a[1], a[2]);
const norm3 = (a) => { const l = len3(a) || 1; return [a[0] / l + 0, a[1] / l + 0, a[2] / l + 0]; };
const round = (x, d = 4) => { const k = 10 ** d; const r = Math.round(x * k) / k; return Object.is(r, -0) ? 0 : r; };

// ---------------------------------------------------------------------------
// Planar face detection on a triangle soup
// ---------------------------------------------------------------------------
// positions: Float32Array (xyz per vertex). index: optional index array.
// Returns { tris: [triIndex...], normal, point, boundary: [[a3, b3], ...] }.
export function triangleCount(positions, index) {
  return index ? index.length / 3 : positions.length / 9;
}

function triVerts(positions, index, t) {
  const out = [];
  for (let k = 0; k < 3; k++) {
    const vi = index ? index[t * 3 + k] : t * 3 + k;
    out.push([positions[vi * 3], positions[vi * 3 + 1], positions[vi * 3 + 2]]);
  }
  return out;
}

function triNormal(v) {
  const n = cross3(sub3(v[1], v[0]), sub3(v[2], v[0]));
  const l = len3(n);
  return l > 1e-12 ? [n[0] / l, n[1] / l, n[2] / l] : null;
}

const vkey = (p, q) => `${Math.round(p[0] / q)},${Math.round(p[1] / q)},${Math.round(p[2] / q)}`;

// Build (once per geometry) a vertex-key -> triangles map for flood filling.
export function buildFaceIndex(positions, index, quantum = 1e-3) {
  const n = triangleCount(positions, index);
  const byVertex = new Map();
  const keys = new Array(n);
  for (let t = 0; t < n; t++) {
    const v = triVerts(positions, index, t);
    const ks = v.map(p => vkey(p, quantum));
    keys[t] = ks;
    for (const k of ks) {
      let arr = byVertex.get(k);
      if (!arr) { arr = []; byVertex.set(k, arr); }
      arr.push(t);
    }
  }
  return { positions, index, byVertex, keys, quantum, count: n };
}

// Flood-fill all triangles coplanar with `seedTri` and connected to it.
// angleTol in degrees, distTol in mm.
export function findPlanarFace(faceIndex, seedTri, { angleTol = 0.6, distTol = 0.02, smoothAngle = 20 } = {}) {
  const { positions, index, byVertex, keys } = faceIndex;
  const seedV = triVerts(positions, index, seedTri);
  const n0 = triNormal(seedV);
  if (!n0) return null;
  const p0 = seedV[0];
  const cosTol = Math.cos((angleTol * Math.PI) / 180);
  const seen = new Set([seedTri]);
  const queue = [seedTri];
  const tris = [];
  let area = 0;
  while (queue.length) {
    const t = queue.pop();
    const v = triVerts(positions, index, t);
    const n = triNormal(v);
    if (!n || dot3(n, n0) < cosTol) continue;
    if (v.some(p => Math.abs(dot3(sub3(p, p0), n0)) > distTol)) continue;
    tris.push(t);
    area += 0.5 * len3(cross3(sub3(v[1], v[0]), sub3(v[2], v[0])));
    for (const k of keys[t]) {
      for (const nt of byVertex.get(k) || []) {
        if (!seen.has(nt)) { seen.add(nt); queue.push(nt); }
      }
    }
  }
  // Boundary = edges used by exactly one triangle of the region.
  const edgeUse = new Map();
  for (const t of tris) {
    const v = triVerts(positions, index, t);
    const ks = keys[t];
    for (let e = 0; e < 3; e++) {
      const a = e, b = (e + 1) % 3;
      const id = ks[a] < ks[b] ? `${ks[a]}|${ks[b]}` : `${ks[b]}|${ks[a]}`;
      const rec = edgeUse.get(id);
      if (rec) rec.count++;
      else edgeUse.set(id, { count: 1, a: v[a], b: v[b] });
    }
  }
  const boundary = [];
  const region = new Set(tris);
  let edgeLen = 0, smoothLen = 0;
  const cosSmooth = Math.cos((smoothAngle * Math.PI) / 180);
  for (const [id, rec] of edgeUse) {
    if (rec.count !== 1) continue;
    boundary.push([rec.a, rec.b]);
    // Dihedral to the neighbour across this edge: tessellated curved surfaces
    // meet their neighbours at shallow angles, real flat faces at sharp ones.
    const L = len3(sub3(rec.b, rec.a));
    edgeLen += L;
    const [ka, kb] = id.split('|');
    const cand = (byVertex.get(ka) || []).filter(t => !region.has(t) && (byVertex.get(kb) || []).includes(t));
    for (const t of cand) {
      const n = triNormal(triVerts(positions, index, t));
      if (n && dot3(n, n0) > cosSmooth) { smoothLen += L; break; }
    }
  }
  const smoothFraction = edgeLen > 0 ? smoothLen / edgeLen : 0;
  return { tris, normal: n0, point: p0, area, boundary, smoothFraction };
}

// A flood-filled region is a real flat face (not one facet of a curved
// surface) when most of its outline is a sharp edge.
export function isRealFace(face) {
  return !!face && face.smoothFraction < 0.5;
}

// ---------------------------------------------------------------------------
// Sketch plane frame
// ---------------------------------------------------------------------------
// Origin = projection of the part origin onto the plane, so sketch coords line
// up with part coords (for a z = const face, sketch x/y == part X/Y).
export function planeFrame(normal, pointOnPlane) {
  const n = norm3(normal);
  let u, v;
  if (Math.abs(n[2]) < 0.9) {
    // Upright face: sketch "up" (v) follows part +Z, x runs horizontally (u x v = n).
    v = norm3(sub3([0, 0, 1], n.map(c => c * n[2])));
    u = norm3(cross3(v, n));
  } else {
    // Top/bottom face: x follows part +X, so sketch x/y match part X/Y on a top face.
    u = norm3(sub3([1, 0, 0], n.map(c => c * n[0])));
    v = norm3(cross3(n, u));
  }
  const d = dot3(pointOnPlane, n);
  const origin = [n[0] * d + 0, n[1] * d + 0, n[2] * d + 0];
  return { origin, u, v, normal: n };
}

export function toPlane(frame, p3) {
  const r = sub3(p3, frame.origin);
  return [dot3(r, frame.u), dot3(r, frame.v)];
}

export function fromPlane(frame, x, y) {
  const { origin: o, u, v } = frame;
  return [o[0] + u[0] * x + v[0] * y, o[1] + u[1] * x + v[1] * y, o[2] + u[2] * x + v[2] * y];
}


// Sketch document, constraint solver and geometry ops live in sketch-model.js.
export * from './sketch-model.js';

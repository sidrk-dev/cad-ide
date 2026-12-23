// CAD-grade snapping 3D measurement controller and pure geometry helpers.
// Pure exports have zero DOM / Three.js dependencies so they can be unit-tested in Node.
// Coordinates are millimeters (mm) in world space.

const EPS = 1e-12;

// ---------------------------------------------------------------------------
// Small vector & matrix helpers (plain [x, y, z] arrays)
// ---------------------------------------------------------------------------
const add3 = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub3 = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const scale3 = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross3 = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const len3 = (a) => Math.hypot(a[0], a[1], a[2]);
const norm3 = (a, fallback = [0, 0, 1]) => {
  const l = len3(a);
  if (l < EPS) return [...fallback];
  return [cleanZero(a[0] / l), cleanZero(a[1] / l), cleanZero(a[2] / l)];
};
const cleanZero = (n) => (Object.is(n, -0) || Math.abs(n) < 1e-12 ? 0 : n);
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const roundTo = (v, decimals = 4) => {
  if (!Number.isFinite(v)) return v;
  const k = 10 ** decimals;
  return cleanZero(Math.round(v * k) / k);
};

function toPoint3(p) {
  if (Array.isArray(p)) return [Number(p[0]) || 0, Number(p[1]) || 0, Number(p[2]) || 0];
  if (p && typeof p === 'object') return [Number(p.x) || 0, Number(p.y) || 0, Number(p.z) || 0];
  return [0, 0, 0];
}

function getMatrixElements(matrixWorld) {
  if (!matrixWorld) return null;
  if (ArrayLikeOk(matrixWorld.elements)) return matrixWorld.elements;
  if (ArrayLikeOk(matrixWorld)) return matrixWorld;
  return null;
}

function ArrayLikeOk(x) {
  return x && typeof x.length === 'number' && x.length >= 16;
}

function applyMat4(p, m) {
  if (!m) return [p[0], p[1], p[2]];
  const x = p[0], y = p[1], z = p[2];
  // Column-major 4x4 (THREE.Matrix4 convention)
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ];
}

function solve3x3(A, b) {
  const M = [
    [A[0][0], A[0][1], A[0][2], b[0]],
    [A[1][0], A[1][1], A[1][2], b[1]],
    [A[2][0], A[2][1], A[2][2], b[2]],
  ];
  for (let col = 0; col < 3; col++) {
    let pivotRow = col;
    let pivotAbs = Math.abs(M[col][col]);
    for (let r = col + 1; r < 3; r++) {
      const a = Math.abs(M[r][col]);
      if (a > pivotAbs) {
        pivotAbs = a;
        pivotRow = r;
      }
    }
    if (pivotAbs < 1e-14) return null;
    if (pivotRow !== col) {
      const tmp = M[col];
      M[col] = M[pivotRow];
      M[pivotRow] = tmp;
    }
    const diag = M[col][col];
    for (let r = col + 1; r < 3; r++) {
      const f = M[r][col] / diag;
      for (let c = col; c <= 3; c++) M[r][c] -= f * M[col][c];
    }
  }
  const x = [0, 0, 0];
  for (let r = 2; r >= 0; r--) {
    let s = M[r][3];
    for (let c = r + 1; c < 3; c++) s -= M[r][c] * x[c];
    x[r] = s / M[r][r];
  }
  return x;
}

function tangentBasis(normal) {
  const n = norm3(normal);
  const ref = Math.abs(n[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  const u = norm3(cross3(ref, n));
  const v = norm3(cross3(n, u));
  return { n, u, v };
}

function estimateNormalFromPoints(pts) {
  // Newell's method first (works great for ordered loops)
  let nx = 0, ny = 0, nz = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    nx += (a[1] - b[1]) * (a[2] + b[2]);
    ny += (a[2] - b[2]) * (a[0] + b[0]);
    nz += (a[0] - b[0]) * (a[1] + b[1]);
  }
  if (Math.hypot(nx, ny, nz) > 1e-8) {
    return norm3([nx, ny, nz]);
  }
  // Fallback: largest-area triangle from centroid / first point
  const p0 = pts[0];
  let best = null;
  let bestLen = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    for (let j = i + 1; j < pts.length; j++) {
      const c = cross3(sub3(pts[i], p0), sub3(pts[j], p0));
      const l = len3(c);
      if (l > bestLen) {
        bestLen = l;
        best = c;
      }
    }
  }
  return bestLen > 1e-10 ? norm3(best) : [0, 0, 1];
}

// ---------------------------------------------------------------------------
// Pure geometry helpers (exported for Node tests)
// ---------------------------------------------------------------------------

/**
 * Fit a 3D circle from coplanar hole or shaft ring vertices.
 * Uses mean-centered algebraic (Kåsa) least squares followed by Gauss-Newton
 * geometric refinement for sub-0.01 mm accuracy even on partial arcs.
 *
 * @param {Array<[number,number,number]|{x:number,y:number,z:number}>} points3D
 * @param {[number,number,number]|{x:number,y:number,z:number}|null} [planeNormal]
 * @returns {{ center: [number,number,number], radius: number, diameter: number, normal: [number,number,number], rmsError: number } | null}
 */
export function fitCircleFromBoundaryPoints(points3D, planeNormal = null) {
  if (!Array.isArray(points3D) || points3D.length < 3) return null;

  const rawPts = points3D
    .map(toPoint3)
    .filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]) && Number.isFinite(p[2]));
  if (rawPts.length < 3) return null;

  // Deduplicate nearly identical vertices so closing vertex doesn't bias fit
  const pts = [];
  for (const p of rawPts) {
    if (!pts.some((q) => len3(sub3(p, q)) < 1e-6)) pts.push(p);
  }
  if (pts.length < 3) return null;

  // Centroid
  let cx0 = 0, cy0 = 0, cz0 = 0;
  for (const p of pts) {
    cx0 += p[0]; cy0 += p[1]; cz0 += p[2];
  }
  const c0 = [cx0 / pts.length, cy0 / pts.length, cz0 / pts.length];

  const nRaw = planeNormal ? toPoint3(planeNormal) : null;
  const n = nRaw && len3(nRaw) > EPS ? norm3(nRaw) : estimateNormalFromPoints(pts);
  const { u, v } = tangentBasis(n);

  // Project to 2D frame centered at c0
  const uv = pts.map((p) => {
    const r = sub3(p, c0);
    return [dot3(r, u), dot3(r, v), dot3(r, n)];
  });

  // Mean-centered algebraic circle fit:
  // (x^2 + y^2) = 2*a*x + 2*b*y + d  =>  R = sqrt(a^2 + b^2 + d)
  let sxx = 0, syy = 0, sxy = 0, sx = 0, sy = 0;
  let sxz = 0, syz = 0, sz = 0;
  const m = uv.length;
  for (let i = 0; i < m; i++) {
    const x = uv[i][0];
    const y = uv[i][1];
    const z = x * x + y * y;
    sxx += x * x;
    syy += y * y;
    sxy += x * y;
    sx += x;
    sy += y;
    sxz += x * z;
    syz += y * z;
    sz += z;
  }

  const sol = solve3x3(
    [
      [2 * sxx, 2 * sxy, sx],
      [2 * sxy, 2 * syy, sy],
      [2 * sx, 2 * sy, m],
    ],
    [sxz, syz, sz]
  );
  if (!sol) return null;

  let a = sol[0];
  let b = sol[1];
  const r2 = a * a + b * b + sol[2];
  if (!(r2 > 0) || !Number.isFinite(r2)) return null;
  let radius = Math.sqrt(r2);

  // Gauss-Newton geometric refinement (5 iterations max)
  for (let iter = 0; iter < 5; iter++) {
    let j00 = 0, j01 = 0, j02 = 0, j11 = 0, j12 = 0, j22 = 0;
    let g0 = 0, g1 = 0, g2 = 0;
    let valid = true;
    for (let i = 0; i < m; i++) {
      const dx = uv[i][0] - a;
      const dy = uv[i][1] - b;
      const ri = Math.hypot(dx, dy);
      if (ri < 1e-12) { valid = false; break; }
      const err = ri - radius;
      const jx = -dx / ri;
      const jy = -dy / ri;
      const jr = -1;
      j00 += jx * jx; j01 += jx * jy; j02 += jx * jr;
      j11 += jy * jy; j12 += jy * jr; j22 += jr * jr;
      g0 += jx * err; g1 += jy * err; g2 += jr * err;
    }
    if (!valid) break;
    const step = solve3x3(
      [
        [j00 + 1e-10, j01, j02],
        [j01, j11 + 1e-10, j12],
        [j02, j12, j22 + 1e-10],
      ],
      [-g0, -g1, -g2]
    );
    if (!step) break;
    const nextR = radius + step[2];
    if (!(nextR > 0) || !Number.isFinite(nextR)) break;
    a += step[0];
    b += step[1];
    radius = nextR;
    if (Math.hypot(step[0], step[1], step[2]) < 1e-9) break;
  }

  // 3D RMS residual (radial + out-of-plane)
  let sumSq = 0;
  for (let i = 0; i < m; i++) {
    const radialErr = Math.hypot(uv[i][0] - a, uv[i][1] - b) - radius;
    const planeErr = uv[i][2];
    sumSq += radialErr * radialErr + planeErr * planeErr;
  }
  const rmsError = Math.sqrt(sumSq / m);
  const center = add3(c0, add3(scale3(u, a), scale3(v, b)));

  return {
    center: [cleanZero(center[0]), cleanZero(center[1]), cleanZero(center[2])],
    radius: cleanZero(radius),
    diameter: cleanZero(radius * 2),
    normal: n,
    rmsError: cleanZero(rmsError),
  };
}

/**
 * Compute angle (degrees) at `vertex` formed by rays vertex->p1 and vertex->p2.
 */
export function computeAngleDeg(p1, vertex, p2) {
  const a = sub3(toPoint3(p1), toPoint3(vertex));
  const b = sub3(toPoint3(p2), toPoint3(vertex));
  const la = len3(a);
  const lb = len3(b);
  if (la < EPS || lb < EPS) return null;
  const cosTheta = clamp(dot3(a, b) / (la * lb), -1, 1);
  return cleanZero((Math.acos(cosTheta) * 180) / Math.PI);
}

/**
 * Check whether two plane normals are parallel (same or opposite direction).
 */
export function arePlanesParallel(nA, nB, angleTolDeg = 2.0) {
  const a = norm3(toPoint3(nA), [0, 0, 0]);
  const b = norm3(toPoint3(nB), [0, 0, 0]);
  if (len3(a) < 0.5 || len3(b) < 0.5) return false;
  return Math.abs(dot3(a, b)) >= Math.cos((angleTolDeg * Math.PI) / 180);
}

/**
 * Compute perpendicular gap distance (mm) between two parallel planes
 * defined by (pA, nA) and (pB, nB). Uses the aligned mean normal for symmetry.
 */
export function computePlaneGapMm(pA, nA, pB, nB) {
  const rawA = toPoint3(nA);
  const rawB = toPoint3(nB);
  if (len3(rawA) < EPS || len3(rawB) < EPS) return null;
  const a = norm3(rawA);
  const b = norm3(rawB);
  const alignedB = dot3(a, b) >= 0 ? b : scale3(b, -1);
  const avg = norm3(add3(a, alignedB), a);
  return cleanZero(Math.abs(dot3(sub3(toPoint3(pB), toPoint3(pA)), avg)));
}

/**
 * Format a measurement record into a concise single-line CAD summary string.
 */
export function formatMeasurementSummary(m) {
  if (!m || typeof m !== 'object') return '';
  const parts = Array.isArray(m.partNames) ? m.partNames.filter(Boolean) : [];
  const uniqueParts = [...new Set(parts)];
  const partTag = uniqueParts.length > 0 ? ` [${uniqueParts.join(' ↔ ')}]` : '';
  const fmtPt = (p) => `(${p.map((v) => (Number(v) || 0).toFixed(2)).join(', ')})`;

  if (m.mode === 'distance') {
    const d = Number(m.distanceMm ?? 0).toFixed(2);
    const dx = Number(m.delta?.[0] ?? 0).toFixed(2);
    const dy = Number(m.delta?.[1] ?? 0).toFixed(2);
    const dz = Number(m.delta?.[2] ?? 0).toFixed(2);
    return `Distance: ${d} mm (ΔX ${dx}, ΔY ${dy}, ΔZ ${dz} mm)${partTag}`;
  }
  if (m.mode === 'diameter') {
    const dia = Number(m.diameterMm ?? 0).toFixed(2);
    const rad = Number(m.radiusMm ?? (m.diameterMm || 0) / 2).toFixed(2);
    const center = Array.isArray(m.center) ? ` at ${fmtPt(m.center)}` : '';
    return `Diameter: Ø ${dia} mm (R ${rad} mm)${center}${partTag}`;
  }
  if (m.mode === 'angle') {
    const ang = Number(m.angleDeg ?? 0).toFixed(2);
    const vtx = Array.isArray(m.vertex) ? ` at ${fmtPt(m.vertex)}` : '';
    return `Angle: ${ang}°${vtx}${partTag}`;
  }
  if (m.mode === 'gap') {
    const gap = Number(m.gapMm ?? 0).toFixed(2);
    const para = m.parallel === false ? 'non-parallel projected' : 'parallel faces';
    return `Gap: ${gap} mm (${para})${partTag}`;
  }
  return String(m.label || m.summary || 'Measurement') + partTag;
}

// ---------------------------------------------------------------------------
// Snapping Engine (hole/arc centers, vertices, edge midpoints, surface)
// ---------------------------------------------------------------------------
const vKey = (p, q = 1e-3) => `${Math.round(p[0] / q)},${Math.round(p[1] / q)},${Math.round(p[2] / q)}`;

function extractWorldMesh(geometry, matrixWorld) {
  const posAttr = geometry?.attributes?.position;
  if (!posAttr || !posAttr.array || posAttr.array.length < 9) return null;
  const arr = posAttr.array;
  const stride = posAttr.itemSize || 3;
  const vertCount = posAttr.count ?? Math.floor(arr.length / stride);
  const indexArr = geometry.index?.array || null;
  const triCount = Math.floor((indexArr ? indexArr.length : vertCount) / 3);
  if (triCount === 0) return null;

  const mat = getMatrixElements(matrixWorld);
  const worldVerts = new Float64Array(vertCount * 3);
  for (let i = 0; i < vertCount; i++) {
    const bi = i * stride;
    const p = applyMat4([arr[bi], arr[bi + 1], arr[bi + 2]], mat);
    worldVerts[i * 3] = p[0];
    worldVerts[i * 3 + 1] = p[1];
    worldVerts[i * 3 + 2] = p[2];
  }

  const getTri = (t) => {
    const i0 = indexArr ? indexArr[t * 3] : t * 3;
    const i1 = indexArr ? indexArr[t * 3 + 1] : t * 3 + 1;
    const i2 = indexArr ? indexArr[t * 3 + 2] : t * 3 + 2;
    return [
      [worldVerts[i0 * 3], worldVerts[i0 * 3 + 1], worldVerts[i0 * 3 + 2]],
      [worldVerts[i1 * 3], worldVerts[i1 * 3 + 1], worldVerts[i1 * 3 + 2]],
      [worldVerts[i2 * 3], worldVerts[i2 * 3 + 1], worldVerts[i2 * 3 + 2]],
    ];
  };

  return { worldVerts, vertCount, indexArr, triCount, getTri };
}

function triNormalOf(v) {
  const n = cross3(sub3(v[1], v[0]), sub3(v[2], v[0]));
  const l = len3(n);
  return l > 1e-12 ? [n[0] / l, n[1] / l, n[2] / l] : null;
}

function distToCircle3D(p, fit) {
  const rel = sub3(p, fit.center);
  const axial = dot3(rel, fit.normal);
  const inPlane = sub3(rel, scale3(fit.normal, axial));
  const radial = len3(inPlane);
  return Math.hypot(radial - fit.radius, axial);
}

function chainEdgesIntoLoops(edges, q = 1e-3) {
  const adj = new Map();
  const edgeObjs = edges.map(([a, b], idx) => ({
    idx,
    a,
    b,
    ka: vKey(a, q),
    kb: vKey(b, q),
  }));
  for (const e of edgeObjs) {
    if (!adj.has(e.ka)) adj.set(e.ka, []);
    if (!adj.has(e.kb)) adj.set(e.kb, []);
    adj.get(e.ka).push(e);
    adj.get(e.kb).push(e);
  }

  const used = new Set();
  const loops = [];
  for (const start of edgeObjs) {
    if (used.has(start.idx)) continue;
    used.add(start.idx);
    const pts = [start.a, start.b];
    let curKey = start.kb;
    let guard = 0;
    while (guard++ < edgeObjs.length + 2) {
      const next = (adj.get(curKey) || []).find((e) => !used.has(e.idx));
      if (!next) break;
      used.add(next.idx);
      if (next.ka === curKey) {
        pts.push(next.b);
        curKey = next.kb;
      } else {
        pts.push(next.a);
        curKey = next.ka;
      }
      if (curKey === start.ka) break;
    }
    const closed = curKey === start.ka;
    loops.push({ points: closed ? pts.slice(0, -1) : pts, closed });
  }
  return loops;
}

function findHoleCenterSnap(mesh, hit, hitN, snapRadiusMm) {
  const { triCount, getTri } = mesh;
  const maxLoopSearchTris = 16000;
  const effectiveTriLimit = Math.min(triCount, maxLoopSearchTris);
  const quant = 1e-3;

  // Build vertex -> triangle map for coplanar boundary-loop discovery
  const byVert = new Map();
  const triKeys = new Array(effectiveTriLimit);
  const triNormals = new Array(effectiveTriLimit);
  const triVerts = new Array(effectiveTriLimit);

  for (let t = 0; t < effectiveTriLimit; t++) {
    const v = getTri(t);
    triVerts[t] = v;
    triNormals[t] = triNormalOf(v);
    const ks = [vKey(v[0], quant), vKey(v[1], quant), vKey(v[2], quant)];
    triKeys[t] = ks;
    for (const k of ks) {
      let arr = byVert.get(k);
      if (!arr) { arr = []; byVert.set(k, arr); }
      arr.push(t);
    }
  }

  let bestCandidate = null;
  let bestScore = Infinity;

  const considerFit = (fit, sourcePriority = 0) => {
    if (!fit || !(fit.radius > 0.15) || !Number.isFinite(fit.rmsError)) return;
    if (fit.rmsError > Math.max(0.08, fit.radius * 0.05)) return;
    const dCenter = len3(sub3(hit, fit.center));
    const dRim = distToCircle3D(hit, fit);
    const nearCenter = dCenter <= snapRadiusMm;
    const nearRim = dRim <= snapRadiusMm;
    if (!nearCenter && !nearRim) return;
    const dist = Math.min(dCenter, dRim);
    const score = dist + sourcePriority * 0.05 + fit.rmsError * 2;
    if (score < bestScore) {
      bestScore = score;
      bestCandidate = {
        kind: 'hole-center',
        point: fit.center,
        normal: fit.normal,
        diameterMm: roundTo(fit.diameter, 4),
        radiusMm: roundTo(fit.radius, 4),
        rmsError: roundTo(fit.rmsError, 5),
      };
    }
  };

  // Strategy A: Find boundary loops of coplanar faces facing near hitNormal
  const targetN = hitN && len3(hitN) > 0.5 ? norm3(hitN) : null;
  const visited = new Set();
  const cosTol = Math.cos((3.0 * Math.PI) / 180);

  // Pick seed triangles near hit (or on the same plane if hit is at a hole center!)
  const seedTris = [];
  for (let t = 0; t < effectiveTriLimit; t++) {
    const n = triNormals[t];
    if (!n) continue;
    if (targetN && dot3(n, targetN) < cosTol) continue;
    const v = triVerts[t];
    const dPlane = targetN ? Math.abs(dot3(sub3(v[0], hit), targetN)) : 0;
    if (targetN && dPlane > snapRadiusMm * 2.5) continue;
    seedTris.push(t);
  }

  for (const seed of seedTris) {
    if (visited.has(seed)) continue;
    const n0 = triNormals[seed];
    const p0 = triVerts[seed][0];
    const patch = [];
    const queue = [seed];
    visited.add(seed);

    while (queue.length > 0) {
      const t = queue.pop();
      const v = triVerts[t];
      const n = triNormals[t];
      if (!n || dot3(n, n0) < cosTol) continue;
      if (v.some((p) => Math.abs(dot3(sub3(p, p0), n0)) > 0.05)) continue;
      patch.push(t);
      for (const k of triKeys[t]) {
        const nbrs = byVert.get(k);
        if (!nbrs) continue;
        for (const nt of nbrs) {
          if (!visited.has(nt)) {
            visited.add(nt);
            queue.push(nt);
          }
        }
      }
    }

    if (patch.length === 0) continue;
    const edgeUse = new Map();
    for (const t of patch) {
      const v = triVerts[t];
      const ks = triKeys[t];
      for (let e = 0; e < 3; e++) {
        const a = e;
        const b = (e + 1) % 3;
        const id = ks[a] < ks[b] ? `${ks[a]}|${ks[b]}` : `${ks[b]}|${ks[a]}`;
        const rec = edgeUse.get(id);
        if (rec) rec.count++;
        else edgeUse.set(id, { count: 1, a: v[a], b: v[b] });
      }
    }
    const boundaryEdges = [];
    for (const rec of edgeUse.values()) {
      if (rec.count === 1) boundaryEdges.push([rec.a, rec.b]);
    }
    if (boundaryEdges.length < 6) continue;

    const loops = chainEdgesIntoLoops(boundaryEdges, quant);
    for (const loop of loops) {
      if (loop.points.length < 6) continue;
      // Reject clear polygons (e.g., rectangle with 4 corners) via aspect & fit residual
      const fit = fitCircleFromBoundaryPoints(loop.points, n0);
      if (!fit) continue;
      // Check angular coverage so a flat edge segment doesn't falsely look like an arc
      const { u, v } = tangentBasis(fit.normal);
      const angles = loop.points.map((p) => {
        const r = sub3(p, fit.center);
        return Math.atan2(dot3(r, v), dot3(r, u));
      }).sort((a, b) => a - b);
      let maxGap = 0;
      for (let i = 0; i < angles.length; i++) {
        const next = i + 1 < angles.length ? angles[i + 1] : angles[0] + Math.PI * 2;
        if (next - angles[i] > maxGap) maxGap = next - angles[i];
      }
      // Require at least ~180° arc coverage to classify as hole/arc center
      if (maxGap < Math.PI * 1.05) {
        considerFit(fit, 0);
      }
    }
  }

  // Strategy B: Detect cylindrical bore / shaft rings when hovering on curved side wall
  if (!bestCandidate) {
    const candidateEdges = new Map();
    for (let t = 0; t < effectiveTriLimit; t++) {
      const v = triVerts[t];
      const ks = triKeys[t];
      for (let e = 0; e < 3; e++) {
        const a = e;
        const b = (e + 1) % 3;
        const pA = v[a];
        const pB = v[b];
        const id = ks[a] < ks[b] ? `${ks[a]}|${ks[b]}` : `${ks[b]}|${ks[a]}`;
        if (!candidateEdges.has(id)) {
          candidateEdges.set(id, { a: pA, b: pB });
        }
      }
    }
    // Check if the hit lies near a curved strip: collect unique nearby vertices with similar
    // plane coordinate if we can deduce a cylinder axis from neighboring triangle normals.
    const axisVotes = [];
    const nearTris = [];
    for (let t = 0; t < effectiveTriLimit; t++) {
      const v = triVerts[t];
      const c = scale3(add3(add3(v[0], v[1]), v[2]), 1 / 3);
      if (len3(sub3(c, hit)) <= Math.max(snapRadiusMm * 10, 40) && triNormals[t]) {
        nearTris.push(t);
      }
    }
    for (let i = 0; i < Math.min(nearTris.length, 48); i++) {
      const n1 = triNormals[nearTris[i]];
      for (let j = i + 1; j < Math.min(nearTris.length, 48); j++) {
        const n2 = triNormals[nearTris[j]];
        const c = cross3(n1, n2);
        if (len3(c) > 0.15 && len3(c) < 0.995) {
          axisVotes.push(norm3(c));
        }
      }
    }
    if (axisVotes.length >= 3) {
      // Align votes to first vote and average
      const ref = axisVotes[0];
      let ax = 0, ay = 0, az = 0;
      for (const av of axisVotes) {
        const s = dot3(av, ref) >= 0 ? 1 : -1;
        ax += av[0] * s; ay += av[1] * s; az += av[2] * s;
      }
      const axis = norm3([ax, ay, az]);
      // Collect vertices whose projection onto axis is close to hit's axis coordinate
      const hitZ = dot3(hit, axis);
      const ringVerts = [];
      const seenRing = new Set();
      for (const t of nearTris) {
        for (const p of triVerts[t]) {
          if (Math.abs(dot3(p, axis) - hitZ) < Math.max(snapRadiusMm, 2.5)) {
            const k = vKey(p, quant);
            if (!seenRing.has(k)) {
              seenRing.add(k);
              ringVerts.push(p);
            }
          }
        }
      }
      if (ringVerts.length >= 6) {
        // Fit using the hit's axial slice so center lies on the slice plane
        const projected = ringVerts.map((p) => add3(p, scale3(axis, hitZ - dot3(p, axis))));
        const fit = fitCircleFromBoundaryPoints(projected, axis);
        if (fit && fit.rmsError < Math.max(0.05, fit.radius * 0.04)) {
          considerFit(fit, 1);
        }
      }
    }
  }

  return bestCandidate;
}

/**
 * Find the best CAD snap target near `hitPoint` on a mesh geometry.
 * Priority: hole-center > vertex > midpoint > surface.
 *
 * @param {[number,number,number]|{x:number,y:number,z:number}} hitPoint
 * @param {[number,number,number]|{x:number,y:number,z:number}|null} hitNormal
 * @param {object} geometry BufferGeometry or plain { attributes: { position }, index? }
 * @param {object|ArrayLike<number>|null} matrixWorld THREE.Matrix4 or 16-element column-major array
 * @param {{ snapRadiusMm?: number }} [opts]
 */
export function findSnapTarget(hitPoint, hitNormal, geometry, matrixWorld, opts = {}) {
  const snapRadiusMm = Number.isFinite(opts?.snapRadiusMm) ? opts.snapRadiusMm : 3.0;
  const hit = toPoint3(hitPoint);
  const hitN = hitNormal ? norm3(toPoint3(hitNormal), [0, 0, 0]) : null;
  const hasNormal = hitN && len3(hitN) > 0.5;

  const fallback = {
    kind: 'surface',
    point: [cleanZero(hit[0]), cleanZero(hit[1]), cleanZero(hit[2])],
    ...(hasNormal ? { normal: hitN } : {}),
  };

  const mesh = extractWorldMesh(geometry, matrixWorld);
  if (!mesh) return fallback;

  // 1. Hole / arc center (highest priority)
  const holeSnap = findHoleCenterSnap(mesh, hit, hasNormal ? hitN : null, snapRadiusMm);
  if (holeSnap) return holeSnap;

  // 2. Closest vertex within snapRadiusMm
  let bestVert = null;
  let bestVertDist = snapRadiusMm;
  const { worldVerts, vertCount, triCount, getTri } = mesh;
  for (let i = 0; i < vertCount; i++) {
    const p = [worldVerts[i * 3], worldVerts[i * 3 + 1], worldVerts[i * 3 + 2]];
    const d = len3(sub3(p, hit));
    if (d <= bestVertDist) {
      bestVertDist = d;
      bestVert = p;
    }
  }
  if (bestVert) {
    return {
      kind: 'vertex',
      point: [cleanZero(bestVert[0]), cleanZero(bestVert[1]), cleanZero(bestVert[2])],
      ...(hasNormal ? { normal: hitN } : {}),
    };
  }

  // 3. Closest edge midpoint within snapRadiusMm
  let bestMid = null;
  let bestMidDist = snapRadiusMm;
  const seenEdges = new Set();
  const quant = 1e-3;
  const maxMidTris = Math.min(triCount, 40000);
  for (let t = 0; t < maxMidTris; t++) {
    const v = getTri(t);
    for (let e = 0; e < 3; e++) {
      const a = v[e];
      const b = v[(e + 1) % 3];
      const ka = vKey(a, quant);
      const kb = vKey(b, quant);
      const id = ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
      if (seenEdges.has(id)) continue;
      seenEdges.add(id);
      const mid = [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5, (a[2] + b[2]) * 0.5];
      const d = len3(sub3(mid, hit));
      if (d <= bestMidDist) {
        bestMidDist = d;
        bestMid = mid;
      }
    }
  }
  if (bestMid) {
    return {
      kind: 'midpoint',
      point: [cleanZero(bestMid[0]), cleanZero(bestMid[1]), cleanZero(bestMid[2])],
      ...(hasNormal ? { normal: hitN } : {}),
    };
  }

  // 4. Surface fallback
  return fallback;
}

// ---------------------------------------------------------------------------
// 3D Measurement Controller (Browser UI + Three.js Scene Overlays)
// ---------------------------------------------------------------------------
const SNAP_COLORS = Object.freeze({
  'hole-center': 0xf59e0b,
  vertex: 0x14b8a6,
  midpoint: 0x38bdf8,
  surface: 0x94a3b8,
});

const MODE_COLORS = Object.freeze({
  distance: 0xf59e0b,
  diameter: 0x06b6d4,
  angle: 0xa855f7,
  gap: 0x22c55e,
});

const MODE_POINT_COUNTS = Object.freeze({
  distance: 2,
  diameter: 1,
  angle: 3,
  gap: 2,
});

function disposeObject3D(obj) {
  if (!obj) return;
  obj.traverse((child) => {
    if (child.geometry) child.geometry.dispose();
    if (child.material) {
      if (Array.isArray(child.material)) child.material.forEach((m) => m.dispose());
      else child.material.dispose();
    }
  });
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

export function createMeasureController({
  THREE,
  scene,
  getCamera,
  pick, // (clientX, clientY) => { mesh, point, faceNormal (in the frame of the mesh) } or null
  getPanelEl,
  requestRender = () => {},
  onPinToRequest = () => {},
  snapRadiusMm = 3.0,
} = {}) {
  const rootGroup = new THREE.Group();
  rootGroup.name = 'cad-ide-measure-overlay';
  const pinnedGroup = new THREE.Group();
  const pendingGroup = new THREE.Group();
  const hoverGroup = new THREE.Group();
  rootGroup.add(pinnedGroup, pendingGroup, hoverGroup);
  if (scene) scene.add(rootGroup);

  let activeMode = null; // 'distance' | 'diameter' | 'angle' | 'gap' | null
  let pendingPoints = [];
  let hoverSnap = null;
  let measurements = [];
  let nextId = 1;

  function renderHoverMarker() {
    while (hoverGroup.children.length) {
      const c = hoverGroup.children.pop();
      disposeObject3D(c);
    }
    if (!activeMode || !hoverSnap) return;

    const color = SNAP_COLORS[hoverSnap.kind] ?? 0x94a3b8;
    const p = new THREE.Vector3(...hoverSnap.point);
    const camDist = getCamera().position.distanceTo(p);
    const r = Math.max(0.8, camDist * 0.014);

    // Outer snap ring
    const ringRadius = hoverSnap.kind === 'hole-center' && hoverSnap.radiusMm
      ? Math.max(r * 0.9, hoverSnap.radiusMm)
      : r * 1.4;
    const ringGeo = new THREE.RingGeometry(ringRadius * 0.84, ringRadius, 36);
    const ringMat = new THREE.MeshBasicMaterial({
      color,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.92,
      depthTest: false,
    });
    const ring = new THREE.Mesh(ringGeo, ringMat);
    ring.position.copy(p);
    ring.renderOrder = 999;
    if (hoverSnap.normal) {
      const q = new THREE.Quaternion().setFromUnitVectors(
        new THREE.Vector3(0, 0, 1),
        new THREE.Vector3(...hoverSnap.normal).normalize()
      );
      ring.quaternion.copy(q);
    } else {
      ring.quaternion.copy(getCamera().quaternion);
    }
    hoverGroup.add(ring);

    // Center dot
    const dot = new THREE.Mesh(
      new THREE.SphereGeometry(r * 0.35, 12, 12),
      new THREE.MeshBasicMaterial({ color, depthTest: false })
    );
    dot.position.copy(p);
    dot.renderOrder = 1000;
    hoverGroup.add(dot);
  }

  function makeSphereMarker(pos, color, scale = 1.0) {
    const v = new THREE.Vector3(...pos);
    const camDist = getCamera().position.distanceTo(v);
    const r = Math.max(0.6, camDist * 0.0085 * scale);
    const mesh = new THREE.Mesh(
      new THREE.SphereGeometry(r, 14, 14),
      new THREE.MeshBasicMaterial({ color, depthTest: false, transparent: true, opacity: 0.95 })
    );
    mesh.position.copy(v);
    mesh.renderOrder = 995;
    return mesh;
  }

  function makeDashedLine(pts, color) {
    const geom = new THREE.BufferGeometry().setFromPoints(pts.map((p) => new THREE.Vector3(...p)));
    const mat = new THREE.LineDashedMaterial({
      color,
      dashSize: 3.0,
      gapSize: 1.8,
      depthTest: false,
      transparent: true,
      opacity: 0.95,
    });
    const line = new THREE.Line(geom, mat);
    line.computeLineDistances();
    line.renderOrder = 994;
    return line;
  }

  function makeCircleLoop(center, normal, radius, color) {
    const segs = 48;
    const { u, v } = tangentBasis(normal || [0, 0, 1]);
    const pts = [];
    for (let i = 0; i <= segs; i++) {
      const th = (i / segs) * Math.PI * 2;
      const c = Math.cos(th) * radius;
      const s = Math.sin(th) * radius;
      pts.push(new THREE.Vector3(
        center[0] + u[0] * c + v[0] * s,
        center[1] + u[1] * c + v[1] * s,
        center[2] + u[2] * c + v[2] * s
      ));
    }
    const geom = new THREE.BufferGeometry().setFromPoints(pts);
    const mat = new THREE.LineBasicMaterial({ color, depthTest: false, transparent: true, opacity: 0.95 });
    const line = new THREE.Line(geom, mat);
    line.renderOrder = 996;
    return line;
  }

  function renderPending() {
    while (pendingGroup.children.length) {
      disposeObject3D(pendingGroup.children.pop());
    }
    if (!pendingPoints.length) return;
    const color = MODE_COLORS[activeMode] ?? 0xf59e0b;
    for (const sp of pendingPoints) {
      pendingGroup.add(makeSphereMarker(sp.point, color, 1.05));
    }
    if (hoverSnap) {
      const previewPts = [...pendingPoints.map((p) => p.point), hoverSnap.point];
      pendingGroup.add(makeDashedLine(previewPts, color));
    } else if (pendingPoints.length >= 2) {
      pendingGroup.add(makeDashedLine(pendingPoints.map((p) => p.point), color));
    }
  }

  function renderPinned() {
    while (pinnedGroup.children.length) {
      disposeObject3D(pinnedGroup.children.pop());
    }
    for (const m of measurements) {
      const color = MODE_COLORS[m.mode] ?? 0xf59e0b;
      if (m.mode === 'distance' && m.p1 && m.p2) {
        pinnedGroup.add(makeSphereMarker(m.p1, color));
        pinnedGroup.add(makeSphereMarker(m.p2, color));
        pinnedGroup.add(makeDashedLine([m.p1, m.p2], color));
      } else if (m.mode === 'diameter' && m.center && m.radiusMm) {
        pinnedGroup.add(makeSphereMarker(m.center, color, 1.0));
        pinnedGroup.add(makeCircleLoop(m.center, m.normal, m.radiusMm, color));
      } else if (m.mode === 'angle' && m.p1 && m.vertex && m.p2) {
        pinnedGroup.add(makeSphereMarker(m.p1, color, 0.9));
        pinnedGroup.add(makeSphereMarker(m.vertex, color, 1.15));
        pinnedGroup.add(makeSphereMarker(m.p2, color, 0.9));
        pinnedGroup.add(makeDashedLine([m.p1, m.vertex, m.p2], color));
      } else if (m.mode === 'gap' && m.p1 && m.p2) {
        pinnedGroup.add(makeSphereMarker(m.p1, color));
        pinnedGroup.add(makeSphereMarker(m.p2, color));
        pinnedGroup.add(makeDashedLine([m.p1, m.p2], color));
      }
    }
  }

  function resolvePartName(mesh) {
    if (!mesh) return '';
    return mesh.userData?.partName || mesh.userData?.name || mesh.userData?.id || mesh.name || '';
  }

  function pickSnapAtClient(clientX, clientY) {
    const hit = pick(clientX, clientY);
    if (!hit) return null;
    const { mesh } = hit;
    const pt = hit.point.toArray();
    const n = hit.faceNormal ? hit.faceNormal.clone().transformDirection(mesh.matrixWorld).toArray() : null;
    const snap = findSnapTarget(pt, n, mesh.geometry, mesh.matrixWorld, { snapRadiusMm });
    return {
      ...snap,
      partName: resolvePartName(mesh),
      rawHit: pt,
      faceNormal: n,
    };
  }

  function finalizeMeasurement(mode, pts) {
    const partNames = [...new Set(pts.map((p) => p.partName).filter(Boolean))];
    if (mode === 'distance') {
      const p1 = pts[0].point;
      const p2 = pts[1].point;
      const delta = sub3(p2, p1);
      return {
        id: nextId++,
        mode: 'distance',
        p1,
        p2,
        distanceMm: roundTo(len3(delta), 3),
        delta: delta.map((v) => roundTo(v, 3)),
        partNames,
      };
    }
    if (mode === 'diameter') {
      const s = pts[0];
      if (s.kind !== 'hole-center' || !s.diameterMm) {
        return null; // Require snapped hole/arc center
      }
      return {
        id: nextId++,
        mode: 'diameter',
        center: s.point,
        normal: s.normal || s.faceNormal || [0, 0, 1],
        diameterMm: roundTo(s.diameterMm, 3),
        radiusMm: roundTo(s.radiusMm ?? s.diameterMm / 2, 3),
        partNames,
      };
    }
    if (mode === 'angle') {
      const p1 = pts[0].point;
      const vertex = pts[1].point;
      const p2 = pts[2].point;
      const angleDeg = computeAngleDeg(p1, vertex, p2);
      if (angleDeg === null) return null;
      return {
        id: nextId++,
        mode: 'angle',
        p1,
        vertex,
        p2,
        angleDeg: roundTo(angleDeg, 2),
        partNames,
      };
    }
    if (mode === 'gap') {
      const nA = pts[0].faceNormal || pts[0].normal || [0, 0, 1];
      const nB = pts[1].faceNormal || pts[1].normal || nA;
      const parallel = arePlanesParallel(nA, nB, 2.0);
      const gapMm = parallel
        ? computePlaneGapMm(pts[0].point, nA, pts[1].point, nB)
        : len3(sub3(pts[1].point, pts[0].point));
      return {
        id: nextId++,
        mode: 'gap',
        p1: pts[0].point,
        p2: pts[1].point,
        nA,
        nB,
        parallel,
        gapMm: roundTo(gapMm ?? 0, 3),
        partNames,
      };
    }
    return null;
  }

  function renderPanel() {
    const panel = typeof getPanelEl === 'function' ? getPanelEl() : null;
    if (!panel) return;
    panel.innerHTML = '';

    const wrap = el('div', 'measure-panel');

    // Mode toolbar
    const modeRow = el('div', 'measure-mode-row');
    const modes = [
      { id: 'distance', label: 'Distance' },
      { id: 'diameter', label: 'Diameter Ø' },
      { id: 'angle', label: 'Angle °' },
      { id: 'gap', label: 'Gap' },
      { id: null, label: 'Off' },
    ];
    for (const item of modes) {
      const btn = el('button', `mini-btn measure-mode-btn${activeMode === item.id ? ' active' : ''}`, item.label);
      btn.type = 'button';
      btn.addEventListener('click', () => setMode(item.id));
      modeRow.appendChild(btn);
    }
    wrap.appendChild(modeRow);

    // Status / snap indicator
    const status = el('div', 'measure-status');
    if (activeMode) {
      const need = MODE_POINT_COUNTS[activeMode] || 2;
      const prompt = activeMode === 'diameter'
        ? 'Hover & click a hole or shaft edge to measure Ø'
        : `Pick point ${pendingPoints.length + 1} of ${need} (${activeMode})`;
      status.appendChild(el('span', 'measure-status-text', prompt));
      if (hoverSnap) {
        const extra = hoverSnap.kind === 'hole-center' && hoverSnap.diameterMm
          ? ` Ø${hoverSnap.diameterMm.toFixed(2)}mm`
          : '';
        const badge = el('span', `measure-snap-badge snap-${hoverSnap.kind}`, `${hoverSnap.kind}${extra}`);
        status.appendChild(badge);
      }
    } else {
      status.appendChild(el('span', 'measure-status-text muted', 'Select a measurement mode above'));
    }
    wrap.appendChild(status);

    // Pinned measurements header
    const listHead = el('div', 'measure-list-head');
    listHead.appendChild(el('span', 'section-label', `Pinned Measurements (${measurements.length})`));
    if (measurements.length > 0) {
      const clearBtn = el('button', 'mini-btn', 'Clear all');
      clearBtn.type = 'button';
      clearBtn.addEventListener('click', clearMeasurements);
      listHead.appendChild(clearBtn);
    }
    wrap.appendChild(listHead);

    // Pinned list
    const list = el('div', 'measure-pinned-list');
    if (measurements.length === 0) {
      list.appendChild(el('div', 'measure-empty muted', 'No pinned measurements yet.'));
    } else {
      for (const m of measurements) {
        const card = el('div', `measure-item measure-${m.mode}`);
        const top = el('div', 'measure-item-top');
        const dot = el('span', 'measure-item-dot');
        dot.style.background = `#${(MODE_COLORS[m.mode] ?? 0xf59e0b).toString(16).padStart(6, '0')}`;
        const summaryText = formatMeasurementSummary(m);
        top.append(dot, el('span', 'measure-item-text', summaryText));
        const actions = el('div', 'measure-item-actions');
        const sendBtn = el('button', 'mini-btn measure-send-btn', 'Send to Request');
        sendBtn.type = 'button';
        sendBtn.addEventListener('click', () => onPinToRequest(summaryText, m.partNames || []));
        const delBtn = el('button', 'mini-btn measure-del-btn', '×');
        delBtn.type = 'button';
        delBtn.title = 'Delete measurement';
        delBtn.addEventListener('click', () => removeMeasurement(m.id));
        actions.append(sendBtn, delBtn);
        card.append(top, actions);
        list.appendChild(card);
      }
    }
    wrap.appendChild(list);
    panel.appendChild(wrap);
  }

  function refreshAll() {
    renderHoverMarker();
    renderPending();
    renderPinned();
    renderPanel();
    requestRender();
  }

  function setMode(mode) {
    const valid = mode && MODE_POINT_COUNTS[mode] ? mode : null;
    activeMode = valid;
    pendingPoints = [];
    hoverSnap = null;
    refreshAll();
    return activeMode;
  }

  function handlePointerMove(clientX, clientY) {
    if (!activeMode) return null;
    hoverSnap = pickSnapAtClient(clientX, clientY);
    renderHoverMarker();
    renderPending();
    renderPanel();
    requestRender();
    return hoverSnap;
  }

  function handlePointerClick(clientX, clientY) {
    if (!activeMode) return null;
    const snap = pickSnapAtClient(clientX, clientY);
    if (!snap) return null;
    pendingPoints.push(snap);
    const needed = MODE_POINT_COUNTS[activeMode] || 2;
    let added = null;
    if (pendingPoints.length >= needed) {
      added = finalizeMeasurement(activeMode, pendingPoints);
      pendingPoints = [];
      if (added) {
        measurements.push(added);
      }
    }
    refreshAll();
    return added;
  }

  function addMeasurement(m) {
    const rec = { id: m.id ?? nextId++, ...m };
    measurements.push(rec);
    refreshAll();
    return rec;
  }

  function removeMeasurement(id) {
    measurements = measurements.filter((m) => m.id !== id);
    refreshAll();
  }

  function clearPending() {
    pendingPoints = [];
    hoverSnap = null;
    refreshAll();
  }

  function clearMeasurements() {
    measurements = [];
    pendingPoints = [];
    refreshAll();
  }

  function dispose() {
    activeMode = null;
    pendingPoints = [];
    hoverSnap = null;
    measurements = [];
    while (hoverGroup.children.length) disposeObject3D(hoverGroup.children.pop());
    while (pendingGroup.children.length) disposeObject3D(pendingGroup.children.pop());
    while (pinnedGroup.children.length) disposeObject3D(pinnedGroup.children.pop());
    if (scene && rootGroup.parent === scene) scene.remove(rootGroup);
  }

  renderPanel();

  return {
    setMode,
    getMode: () => activeMode,
    isActive: () => activeMode !== null,
    enable: (mode = 'distance') => setMode(mode),
    disable: () => setMode(null),
    toggle: (mode = 'distance') => setMode(activeMode ? null : mode),
    handlePointerMove,
    handlePointerClick,
    addMeasurement,
    removeMeasurement,
    clearPending,
    clearMeasurements,
    getMeasurements: () => [...measurements],
    renderPanel,
    dispose,
  };
}

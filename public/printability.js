// Phase 6: Printability Inspector
// - Inspector "Print" card (plate, material, bed face, dims, volume, mass, plate support %, plate siblings)
// - Non-destructive print-orientation overhang overlay (PrusaSlicer build-plate slope convention)
// - Wall-thickness probe mode (raycast along -normal from just inside the surface, < 1.2 mm red flag)
// - Command-palette actions
import {
  BufferAttribute,
  BufferGeometry,
  Line,
  LineBasicMaterial,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  SphereGeometry,
  Vector3,
} from 'three';

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

export const MIN_WALL_MM = 1.2; // Two 0.6 mm-nozzle perimeters
export const DEFAULT_OVERHANG_THRESHOLDS = Object.freeze({
  warn: 42,   // PrusaSlicer --support-material-threshold 42 (slope from build plate < 42°)
  severe: 30, // > 60° past vertical (slope from build plate < 30°)
});

// Material densities in g/cm³ for printed mass estimation.
export const MATERIAL_DENSITY_G_CM3 = Object.freeze({
  PLA: 1.24,
  PLAplus: 1.24,
  'PLA+': 1.24,
  PETG: 1.27,
  PETCF: 1.30,
  'PET-CF': 1.30,
  ABS: 1.04,
  ASA: 1.07,
  TPU: 1.21,
  PA: 1.14,
  PACF: 1.20,
});

// Overhang vertex colors (sRGB linear-friendly RGB floats)
const COLOR_AMBER = [0.96, 0.62, 0.04]; // #f59e0b
const COLOR_RED = [0.94, 0.27, 0.27];   // #ef4444

// Matches R8/slim/printing.py orient(k) for BedFace === 'local'.
const LOCAL_BED_UP_VECTORS = Object.freeze({
  shoe: [0, Math.sin(-102 * DEG_TO_RAD), Math.cos(-102 * DEG_TO_RAD)],
  twinshoe: [0, Math.sin(102 * DEG_TO_RAD), Math.cos(102 * DEG_TO_RAD)],
});

const CARDINAL_BED_UP_VECTORS = Object.freeze({
  '+Z': [0, 0, -1],
  '-Z': [0, 0, 1],
  '+X': [-1, 0, 0],
  '-X': [1, 0, 0],
  '+Y': [0, -1, 0],
  '-Y': [0, 1, 0],
});

const _projVec = new Vector3();

function toXYZ(v) {
  if (!v) return [0, 0, 0];
  if (Array.isArray(v)) return [Number(v[0]) || 0, Number(v[1]) || 0, Number(v[2]) || 0];
  return [Number(v.x) || 0, Number(v.y) || 0, Number(v.z) || 0];
}

function normalize3(x, y, z) {
  const len = Math.hypot(x, y, z);
  if (!Number.isFinite(len) || len <= 1e-12) return null;
  return [x / len, y / len, z / len];
}

export function getMaterialDensity(material) {
  const raw = String(material || '').trim();
  if (!raw) return MATERIAL_DENSITY_G_CM3.PLA;
  if (Object.prototype.hasOwnProperty.call(MATERIAL_DENSITY_G_CM3, raw)) {
    return MATERIAL_DENSITY_G_CM3[raw];
  }
  const norm = raw.toUpperCase().replace(/[\s_-]+/g, '');
  if (norm === 'PLAPLUS' || norm === 'PLA+' || norm === 'PLA') return MATERIAL_DENSITY_G_CM3.PLA;
  if (norm === 'PETG') return MATERIAL_DENSITY_G_CM3.PETG;
  if (norm === 'PETCF') return MATERIAL_DENSITY_G_CM3.PETCF;
  if (norm === 'ABS') return MATERIAL_DENSITY_G_CM3.ABS;
  if (norm === 'ASA') return MATERIAL_DENSITY_G_CM3.ASA;
  if (norm === 'TPU') return MATERIAL_DENSITY_G_CM3.TPU;
  if (norm === 'PACF') return MATERIAL_DENSITY_G_CM3.PACF;
  if (norm === 'PA') return MATERIAL_DENSITY_G_CM3.PA;
  return MATERIAL_DENSITY_G_CM3.PLA;
}

export function estimatePartMassGrams(volumeMm3, material) {
  const vol = Number(volumeMm3);
  if (!Number.isFinite(vol) || vol <= 0) return 0;
  const cm3 = vol / 1000;
  return cm3 * getMaterialDensity(material);
}

/**
 * Map a print.csv BedFace token (the assembly-frame face sitting on the build plate)
 * to the unit build-up (+Z in print frame) vector [ux, uy, uz] in assembly coordinates.
 *
 * Because BedFace names the face that touches the bed (outward normal = -up_print),
 * the print build-up direction in assembly coordinates is the opposite axis:
 *   '+Z' -> [0, 0, -1], '-Z' -> [0, 0, +1],
 *   '+X' -> [-1, 0, 0], '-X' -> [+1, 0, 0],
 *   '+Y' -> [0, -1, 0], '-Y' -> [0, +1, 0].
 * For 'local' parts ('shoe' / 'twinshoe'), matches R8/slim/printing.py's ±102° X-rotation.
 */
export function bedFaceToUpVector(bedFace, partName = '') {
  const raw = String(bedFace || '').trim();
  const upper = raw.toUpperCase();
  if (CARDINAL_BED_UP_VECTORS[upper]) {
    return [...CARDINAL_BED_UP_VECTORS[upper]];
  }
  if (raw.toLowerCase() === 'local') {
    const key = String(partName || '').trim();
    if (LOCAL_BED_UP_VECTORS[key]) {
      return [...LOCAL_BED_UP_VECTORS[key]];
    }
    return [0, 0, 1];
  }
  // Optional vector format "nx ny nz" or "nx,ny,nz" denoting outward bed-face normal
  const parts = raw.split(/[\s,]+/).filter(Boolean);
  if (parts.length === 3 && parts.every((p) => Number.isFinite(Number(p)))) {
    const u = normalize3(-Number(parts[0]), -Number(parts[1]), -Number(parts[2]));
    if (u) return u;
  }
  return [0, 0, 1];
}

/**
 * Classify triangle overhangs in print orientation using PrusaSlicer's build-plate
 * slope convention (matches R8/tests/slice.sh `--support-material-threshold 42`).
 *
 * Formula:
 *   Given unit print build-up vector `u` and triangle unit outward normal `n`:
 *     dot = n · u
 *   - Upward / strictly vertical faces (`dot >= 0`): safe (class 0).
 *   - Bed-plane faces: let `minProj = min_i(v_i · u)` over all vertices; any
 *     downward-facing triangle whose 3 vertices all satisfy `v_k · u <= minProj + bedTol`
 *     rests directly on the build plate and is excluded (class 0).
 *   - Otherwise (`dot < 0`, above bed plane), the surface slope angle measured from
 *     the horizontal build plate (PrusaSlicer convention) is:
 *       slopeFromPlateDeg = acos(clamp(-dot, 0, 1)) * (180 / Math.PI)  in [0°, 90°)
 *     where:
 *       0°  = horizontal ceiling / bridge (`n = -u`, 90° past vertical)
 *       30° = shallow underside (60° past vertical)
 *       42° = PrusaSlicer `--support-material-threshold 42` (48° past vertical)
 *       45° = classic 45° self-supporting chamfer (safe)
 *       90° = vertical wall (`n ⊥ u`, 0° past vertical)
 *     (Equivalently, overhang angle from vertical = 90° - slopeFromPlateDeg = asin(-dot) * 180 / π.)
 *   - Classification (default thresholdsDeg = { warn: 42, severe: 30 }):
 *       slopeFromPlateDeg < severe (30°, i.e. > 60° from vertical) -> 2 (red)
 *       slopeFromPlateDeg < warn   (42°, PrusaSlicer threshold)    -> 1 (amber)
 *       slopeFromPlateDeg >= warn                                  -> 0 (safe)
 *
 * @param {ArrayLike<number>} positions Flat non-indexed XYZ vertex array (3 floats per vertex, 9 per triangle)
 * @param {ArrayLike<number>|null} [normals=null] Optional per-vertex (len === positions.length) or per-face (len === triCount * 3) normals
 * @param {number[]|{x:number,y:number,z:number}} [upVector=[0,0,1]] Build-up direction (+Z in print frame)
 * @param {object} [thresholdsDeg] { warn: 42, severe: 30, bedTol: 0.05 }
 */
export function classifyOverhangs(
  positions,
  normals = null,
  upVector = [0, 0, 1],
  thresholdsDeg = DEFAULT_OVERHANG_THRESHOLDS,
) {
  const posLen = positions ? positions.length : 0;
  const triCount = Math.floor(posLen / 9);
  const [rawUx, rawUy, rawUz] = toXYZ(upVector);
  const up = normalize3(rawUx, rawUy, rawUz) || [0, 0, 1];
  const [ux, uy, uz] = up;

  const warn = Number.isFinite(thresholdsDeg?.warn)
    ? thresholdsDeg.warn
    : (Number.isFinite(thresholdsDeg?.amber) ? thresholdsDeg.amber : DEFAULT_OVERHANG_THRESHOLDS.warn);
  const severe = Number.isFinite(thresholdsDeg?.severe)
    ? thresholdsDeg.severe
    : (Number.isFinite(thresholdsDeg?.red) ? thresholdsDeg.red : DEFAULT_OVERHANG_THRESHOLDS.severe);
  const bedTol = Number.isFinite(thresholdsDeg?.bedTol) ? thresholdsDeg.bedTol : 0.05;

  const classes = new Uint8Array(triCount);
  if (triCount === 0) {
    return {
      classes,
      triCount: 0,
      safeCount: 0,
      bedCount: 0,
      warnCount: 0,
      severeCount: 0,
      warnAreaMm2: 0,
      severeAreaMm2: 0,
      totalAreaMm2: 0,
      minProj: 0,
      upVector: up,
      thresholdsDeg: { warn, severe },
    };
  }

  // Pass 1: find the build plate plane height minProj = min(v · up).
  let minProj = Infinity;
  const vertCount = triCount * 3;
  for (let v = 0; v < vertCount; v++) {
    const o = v * 3;
    const p = positions[o] * ux + positions[o + 1] * uy + positions[o + 2] * uz;
    if (p < minProj) minProj = p;
  }

  const hasPerVertexNormals = Boolean(normals && normals.length >= triCount * 9);
  const hasPerFaceNormals = Boolean(!hasPerVertexNormals && normals && normals.length >= triCount * 3);

  let safeCount = 0;
  let bedCount = 0;
  let warnCount = 0;
  let severeCount = 0;
  let warnAreaMm2 = 0;
  let severeAreaMm2 = 0;
  let totalAreaMm2 = 0;

  // Pass 2: classify each triangle.
  for (let t = 0; t < triCount; t++) {
    const o = t * 9;
    const ax = positions[o], ay = positions[o + 1], az = positions[o + 2];
    const bx = positions[o + 3], by = positions[o + 4], bz = positions[o + 5];
    const cx = positions[o + 6], cy = positions[o + 7], cz = positions[o + 8];

    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
    const gnx = e1y * e2z - e1z * e2y;
    const gny = e1z * e2x - e1x * e2z;
    const gnz = e1x * e2y - e1y * e2x;
    const crossLen = Math.hypot(gnx, gny, gnz);
    const area = 0.5 * crossLen;
    totalAreaMm2 += area;

    let n = null;
    if (hasPerVertexNormals) {
      const nx = normals[o] + normals[o + 3] + normals[o + 6];
      const ny = normals[o + 1] + normals[o + 4] + normals[o + 7];
      const nz = normals[o + 2] + normals[o + 5] + normals[o + 8];
      n = normalize3(nx, ny, nz);
    } else if (hasPerFaceNormals) {
      const no = t * 3;
      n = normalize3(normals[no], normals[no + 1], normals[no + 2]);
    }
    if (!n && crossLen > 1e-12) {
      n = [gnx / crossLen, gny / crossLen, gnz / crossLen];
    }
    if (!n) {
      safeCount++;
      continue;
    }

    const dot = n[0] * ux + n[1] * uy + n[2] * uz;
    if (dot >= -1e-7) {
      safeCount++;
      continue;
    }

    // Exclude faces lying on the build plate plane.
    const pa = ax * ux + ay * uy + az * uz;
    const pb = bx * ux + by * uy + bz * uz;
    const pc = cx * ux + cy * uy + cz * uz;
    if (pa <= minProj + bedTol && pb <= minProj + bedTol && pc <= minProj + bedTol) {
      bedCount++;
      continue;
    }

    const negDot = Math.min(1, Math.max(0, -dot));
    const slopeFromPlateDeg = Math.acos(negDot) * RAD_TO_DEG;

    if (slopeFromPlateDeg < severe) {
      classes[t] = 2;
      severeCount++;
      severeAreaMm2 += area;
    } else if (slopeFromPlateDeg < warn) {
      classes[t] = 1;
      warnCount++;
      warnAreaMm2 += area;
    } else {
      safeCount++;
    }
  }

  return {
    classes,
    triCount,
    safeCount,
    bedCount,
    warnCount,
    severeCount,
    warnAreaMm2,
    severeAreaMm2,
    totalAreaMm2,
    minProj,
    upVector: up,
    thresholdsDeg: { warn, severe },
  };
}

/**
 * Probe local wall thickness by casting a ray from just inside the clicked
 * surface point along `-faceNormal` against all triangles of the same mesh
 * (two-sided Möller–Trumbore intersection so the opposite interior wall hit
 * is always detected regardless of material backface culling).
 *
 * @param {ArrayLike<number>} positions Flat XYZ vertex array (3 floats per vertex)
 * @param {ArrayLike<number>|null} index Optional triangle index array (null for non-indexed)
 * @param {number[]|{x:number,y:number,z:number}} hitPoint Clicked surface point in mesh-local coords
 * @param {number[]|{x:number,y:number,z:number}} faceNormal Outward face normal in mesh-local coords
 * @param {object} [options] { epsilon: 0.005, minWallMm: 1.2 }
 */
export function probeWallThickness(positions, index, hitPoint, faceNormal, options = {}) {
  const [px, py, pz] = toXYZ(hitPoint);
  const [rawNx, rawNy, rawNz] = toXYZ(faceNormal);
  const n = normalize3(rawNx, rawNy, rawNz);
  const eps = Number.isFinite(options?.epsilon) && options.epsilon > 0 ? options.epsilon : 0.005;
  const minWallMm = Number.isFinite(options?.minWallMm) ? options.minWallMm : MIN_WALL_MM;

  if (!positions || !n) {
    return {
      hit: false,
      thicknessMm: null,
      thin: false,
      entryPoint: [px, py, pz],
      exitPoint: null,
      direction: [0, 0, 0],
    };
  }

  // Ray points inward along -normal, starting `eps` mm inside the solid.
  const dx = -n[0], dy = -n[1], dz = -n[2];
  const ox = px + dx * eps;
  const oy = py + dy * eps;
  const oz = pz + dz * eps;

  const triCount = index ? Math.floor(index.length / 3) : Math.floor(positions.length / 9);
  const BARY_TOL = 1e-6;
  const DET_EPS = 1e-12;

  let bestT = Infinity;

  for (let t = 0; t < triCount; t++) {
    let i0, i1, i2;
    if (index) {
      const b = t * 3;
      i0 = index[b] * 3;
      i1 = index[b + 1] * 3;
      i2 = index[b + 2] * 3;
    } else {
      i0 = t * 9;
      i1 = i0 + 3;
      i2 = i0 + 6;
    }

    const ax = positions[i0], ay = positions[i0 + 1], az = positions[i0 + 2];
    const e1x = positions[i1] - ax, e1y = positions[i1 + 1] - ay, e1z = positions[i1 + 2] - az;
    const e2x = positions[i2] - ax, e2y = positions[i2 + 1] - ay, e2z = positions[i2 + 2] - az;

    // pvec = dir × e2
    const pvx = dy * e2z - dz * e2y;
    const pvy = dz * e2x - dx * e2z;
    const pvz = dx * e2y - dy * e2x;

    const det = e1x * pvx + e1y * pvy + e1z * pvz;
    if (Math.abs(det) < DET_EPS) continue;

    const invDet = 1 / det;
    const tvx = ox - ax, tvy = oy - ay, tvz = oz - az;
    const u = (tvx * pvx + tvy * pvy + tvz * pvz) * invDet;
    if (u < -BARY_TOL || u > 1 + BARY_TOL) continue;

    // qvec = tvec × e1
    const qvx = tvy * e1z - tvz * e1y;
    const qvy = tvz * e1x - tvx * e1z;
    const qvz = tvx * e1y - tvy * e1x;

    const v = (dx * qvx + dy * qvy + dz * qvz) * invDet;
    if (v < -BARY_TOL || u + v > 1 + BARY_TOL) continue;

    const hitT = (e2x * qvx + e2y * qvy + e2z * qvz) * invDet;
    if (hitT > 1e-6 && hitT < bestT) {
      bestT = hitT;
    }
  }

  if (!Number.isFinite(bestT)) {
    return {
      hit: false,
      thicknessMm: null,
      thin: false,
      entryPoint: [px, py, pz],
      exitPoint: null,
      direction: [dx, dy, dz],
    };
  }

  const thicknessMm = eps + bestT;
  return {
    hit: true,
    thicknessMm,
    thin: thicknessMm < minWallMm,
    entryPoint: [px, py, pz],
    exitPoint: [
      px + dx * thicknessMm,
      py + dy * thicknessMm,
      pz + dz * thicknessMm,
    ],
    direction: [dx, dy, dz],
  };
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function formatDims(dims) {
  if (!dims) return '—';
  return `${Number(dims.width).toFixed(1)} × ${Number(dims.depth).toFixed(1)} × ${Number(dims.height).toFixed(1)} mm`;
}

function formatSupportSummary(entry) {
  if (entry.plateSupportPct !== null && Number.isFinite(entry.plateSupportPct)) {
    const bits = [`${entry.plateSupportPct.toFixed(1)}%`];
    if (entry.plateLayers != null) bits.push(`${entry.plateLayers} layers`);
    if (entry.sliceProfile) bits.push(entry.sliceProfile);
    return bits.join(' · ');
  }
  return entry.supports ? 'Enabled · unsliced' : 'None · unsliced';
}

function buildOverhangOverlayMesh(geometry, upVector, clippingPlanes) {
  const src = geometry.index ? geometry.toNonIndexed() : geometry;
  const posAttr = src.getAttribute('position');
  const normAttr = src.getAttribute('normal');
  const analysis = classifyOverhangs(
    posAttr ? posAttr.array : null,
    normAttr ? normAttr.array : null,
    upVector,
  );

  const flaggedCount = analysis.warnCount + analysis.severeCount;
  if (flaggedCount === 0 || !posAttr) {
    if (src !== geometry) src.dispose();
    return { overlay: null, analysis };
  }

  const posArr = posAttr.array;
  const outPos = new Float32Array(flaggedCount * 9);
  const outNorm = new Float32Array(flaggedCount * 9);
  const outCol = new Float32Array(flaggedCount * 9);

  let writeIdx = 0;
  for (let t = 0; t < analysis.triCount; t++) {
    const cls = analysis.classes[t];
    if (cls === 0) continue;
    const srcOff = t * 9;
    const dstOff = writeIdx * 9;

    const ax = posArr[srcOff], ay = posArr[srcOff + 1], az = posArr[srcOff + 2];
    const bx = posArr[srcOff + 3], by = posArr[srcOff + 4], bz = posArr[srcOff + 5];
    const cx = posArr[srcOff + 6], cy = posArr[srcOff + 7], cz = posArr[srcOff + 8];

    outPos[dstOff] = ax; outPos[dstOff + 1] = ay; outPos[dstOff + 2] = az;
    outPos[dstOff + 3] = bx; outPos[dstOff + 4] = by; outPos[dstOff + 5] = bz;
    outPos[dstOff + 6] = cx; outPos[dstOff + 7] = cy; outPos[dstOff + 8] = cz;

    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
    const n = normalize3(
      e1y * e2z - e1z * e2y,
      e1z * e2x - e1x * e2z,
      e1x * e2y - e1y * e2x,
    ) || [0, 0, -1];

    const col = cls === 2 ? COLOR_RED : COLOR_AMBER;
    for (let k = 0; k < 3; k++) {
      const vo = dstOff + k * 3;
      outNorm[vo] = n[0]; outNorm[vo + 1] = n[1]; outNorm[vo + 2] = n[2];
      outCol[vo] = col[0]; outCol[vo + 1] = col[1]; outCol[vo + 2] = col[2];
    }
    writeIdx++;
  }

  if (src !== geometry) src.dispose();

  const overlayGeo = new BufferGeometry();
  overlayGeo.setAttribute('position', new BufferAttribute(outPos, 3));
  overlayGeo.setAttribute('normal', new BufferAttribute(outNorm, 3));
  overlayGeo.setAttribute('color', new BufferAttribute(outCol, 3));

  const overlayMat = new MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.52,
    metalness: 0.04,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -2,
    clippingPlanes: clippingPlanes || [],
  });

  const overlay = new Mesh(overlayGeo, overlayMat);
  overlay.name = 'printability_overhang_overlay';
  overlay.userData.isPrintabilityOverlay = true;
  overlay.renderOrder = 2;
  overlay.raycast = () => {};
  return { overlay, analysis };
}

export function createPrintabilityController(viewerApi) {
  const cardEl = document.getElementById('insp-print-card');
  const probeHudEl = document.getElementById('wall-probe-hud');
  const probeReadoutEl = document.getElementById('wall-probe-readout');
  const probePinEl = document.getElementById('wall-probe-pin');
  const btnProbeClear = document.getElementById('btn-wall-probe-clear');
  const btnProbeExit = document.getElementById('btn-wall-probe-exit');

  let currentModelId = null;
  let printData = { available: false, byPart: {}, plates: {}, plateOrder: [], revision: 'empty' };
  let fetchSeq = 0;

  // Overhang overlay state
  let overhangEnabled = false;
  let overhangPartId = null;
  let overhangOverlay = null;
  let overhangAnalysis = null;

  // Wall probe state
  let wallProbeMode = false;
  let probePartId = null;
  let probeMarkers = [];
  let activeProbe = null; // { partId, entryLocal: Vector3, result }

  function getEntryForPart(rec) {
    if (!rec?.meta?.name || !printData?.available) return null;
    return printData.byPart?.[rec.meta.name] || null;
  }

  function clearOverhangOverlay() {
    if (overhangOverlay) {
      overhangOverlay.parent?.remove(overhangOverlay);
      overhangOverlay.geometry?.dispose();
      overhangOverlay.material?.dispose();
      overhangOverlay = null;
    }
    overhangPartId = null;
    overhangAnalysis = null;
  }

  function applyOverhangForPart(rec) {
    clearOverhangOverlay();
    if (!overhangEnabled || !rec?.mesh?.geometry) return;
    const entry = getEntryForPart(rec);
    if (!entry) {
      overhangEnabled = false;
      return;
    }
    const upVec = bedFaceToUpVector(entry.bedFace, rec.meta.name);
    const clipPlanes = typeof viewerApi.getActiveClipPlanes === 'function'
      ? viewerApi.getActiveClipPlanes()
      : [];
    const { overlay, analysis } = buildOverhangOverlayMesh(rec.mesh.geometry, upVec, clipPlanes);
    overhangPartId = rec.id;
    overhangAnalysis = analysis;
    if (overlay) {
      rec.mesh.add(overlay);
      overhangOverlay = overlay;
    }
  }

  function clearWallProbeVisuals() {
    for (const obj of probeMarkers) {
      obj.parent?.remove(obj);
      obj.geometry?.dispose();
      obj.material?.dispose();
    }
    probeMarkers = [];
    activeProbe = null;
    probePartId = null;
    if (probePinEl) {
      probePinEl.classList.add('hidden');
      probePinEl.classList.remove('thin');
      probePinEl.textContent = '';
    }
    if (probeReadoutEl) {
      const rec = viewerApi.getPrimarySelectedPart?.();
      probeReadoutEl.textContent = rec
        ? `Click any surface on ${rec.meta.name}…`
        : 'Click any surface on the selected part…';
      probeReadoutEl.classList.remove('thin');
    }
  }

  function setWallProbeMode(on, { silent = false } = {}) {
    const next = Boolean(on);
    if (next) {
      const rec = viewerApi.getPrimarySelectedPart?.();
      if (!rec) {
        if (!silent) viewerApi.showToast('Select a part first to probe wall thickness');
        return false;
      }
      // Keep wall probe mutually exclusive with Measure mode.
      if (viewerApi.isMeasureMode?.()) {
        viewerApi.setMeasureMode?.(false);
      }
    }
    wallProbeMode = next;
    probeHudEl?.classList.toggle('hidden', !next);
    if (next) {
      viewerApi.setCanvasCursor?.('crosshair');
      const rec = viewerApi.getPrimarySelectedPart?.();
      if (probeReadoutEl) {
        probeReadoutEl.textContent = rec
          ? `Click any surface on ${rec.meta.name}…`
          : 'Click any surface on the selected part…';
        probeReadoutEl.classList.remove('thin');
      }
    } else {
      if (!viewerApi.isMeasureMode?.()) {
        viewerApi.setCanvasCursor?.('default');
      }
      clearWallProbeVisuals();
    }
    const primary = viewerApi.getPrimarySelectedPart?.() || null;
    renderPrintCard(primary);
    return wallProbeMode;
  }

  function toggleOverhangView({ silent = false } = {}) {
    const rec = viewerApi.getPrimarySelectedPart?.();
    const entry = getEntryForPart(rec);
    if (!rec || !entry) {
      if (overhangEnabled) {
        overhangEnabled = false;
        clearOverhangOverlay();
      } else if (!silent) {
        viewerApi.showToast('Select a printed part first');
      }
      renderPrintCard(rec || null);
      return false;
    }
    overhangEnabled = !overhangEnabled;
    if (overhangEnabled) {
      applyOverhangForPart(rec);
      if (!silent && overhangAnalysis) {
        const flagged = overhangAnalysis.warnCount + overhangAnalysis.severeCount;
        viewerApi.showToast(
          flagged > 0
            ? `overhang view on (${entry.bedFace}): ${overhangAnalysis.warnCount} amber, ${overhangAnalysis.severeCount} red faces`
            : `overhang view on (${entry.bedFace}): no overhangs < 42°`,
        );
      }
    } else {
      clearOverhangOverlay();
      if (!silent) viewerApi.showToast('overhang view off');
    }
    renderPrintCard(rec);
    return overhangEnabled;
  }

  function selectPlateSiblings({ silent = false } = {}) {
    const rec = viewerApi.getPrimarySelectedPart?.();
    const entry = getEntryForPart(rec);
    if (!rec || !entry) {
      if (!silent) viewerApi.showToast('Select a printed part first');
      return 0;
    }
    const plateInfo = printData.plates?.[entry.plate];
    const siblingNames = plateInfo?.parts?.length ? plateInfo.parts : [rec.meta.name];
    const siblingIds = [];
    for (const name of siblingNames) {
      const found = viewerApi.getPartByName(name);
      if (found && found.id !== rec.id) siblingIds.push(found.id);
    }
    // Keep the inspected part last so it remains the primary Inspector selection.
    siblingIds.push(rec.id);
    viewerApi.selectParts(siblingIds);
    if (!silent) {
      viewerApi.showToast(
        `selected ${siblingIds.length} part${siblingIds.length === 1 ? '' : 's'} on ${entry.plate}`,
      );
    }
    return siblingIds.length;
  }

  function handleCanvasClick(hit) {
    if (!wallProbeMode) return false;
    const rec = viewerApi.getPrimarySelectedPart?.();
    if (!rec?.mesh?.geometry) {
      setWallProbeMode(false, { silent: true });
      return true;
    }
    if (!hit || hit.partId !== rec.id) {
      viewerApi.showToast(`Click on ${rec.meta.name} to probe wall thickness`);
      return true;
    }

    const geom = rec.mesh.geometry;
    const posAttr = geom.getAttribute('position');
    if (!posAttr) return true;

    rec.mesh.updateMatrixWorld(true);
    const localPoint = rec.mesh.worldToLocal(hit.point.clone());
    const localNormal = hit.faceNormal ? hit.faceNormal.clone().normalize() : null;
    if (!localNormal || localNormal.lengthSq() < 1e-6) {
      viewerApi.showToast('Could not read surface normal at click point');
      return true;
    }

    const result = probeWallThickness(
      posAttr.array,
      geom.index ? geom.index.array : null,
      localPoint,
      localNormal,
      { minWallMm: MIN_WALL_MM },
    );

    clearWallProbeVisuals();
    probePartId = rec.id;

    const pal = viewerApi.getPalette?.();
    const okColor = pal?.measureColor ?? 0x0d9488;
    const colorHex = result.hit ? (result.thin ? 0xef4444 : okColor) : 0x9ca3af;
    const bounds = viewerApi.getAssemblyBounds?.();
    const dotRadius = Math.max(0.55, Math.min(2.2, (bounds?.radius || 120) * 0.004));

    const entryDot = new Mesh(
      new SphereGeometry(dotRadius, 14, 14),
      new MeshBasicMaterial({ color: colorHex, depthTest: false }),
    );
    entryDot.position.copy(localPoint);
    entryDot.renderOrder = 1002;
    entryDot.raycast = () => {};
    rec.mesh.add(entryDot);
    probeMarkers.push(entryDot);

    if (result.hit && result.exitPoint) {
      const exitLocal = new Vector3(...result.exitPoint);
      const exitDot = new Mesh(
        new SphereGeometry(dotRadius * 0.85, 14, 14),
        new MeshBasicMaterial({ color: colorHex, depthTest: false }),
      );
      exitDot.position.copy(exitLocal);
      exitDot.renderOrder = 1002;
      exitDot.raycast = () => {};
      rec.mesh.add(exitDot);
      probeMarkers.push(exitDot);

      const lineGeo = new BufferGeometry().setFromPoints([localPoint, exitLocal]);
      const lineMat = new LineBasicMaterial({ color: colorHex, depthTest: false });
      const line = new Line(lineGeo, lineMat);
      line.renderOrder = 1001;
      line.raycast = () => {};
      rec.mesh.add(line);
      probeMarkers.push(line);
    }

    activeProbe = {
      partId: rec.id,
      entryLocal: localPoint.clone(),
      result,
    };

    if (probeReadoutEl) {
      if (result.hit) {
        probeReadoutEl.textContent = result.thin
          ? `Wall: ${result.thicknessMm.toFixed(2)} mm · THIN (< ${MIN_WALL_MM.toFixed(1)} mm)`
          : `Wall: ${result.thicknessMm.toFixed(2)} mm (${rec.meta.name})`;
        probeReadoutEl.classList.toggle('thin', result.thin);
      } else {
        probeReadoutEl.textContent = `No opposite wall hit on ${rec.meta.name}`;
        probeReadoutEl.classList.remove('thin');
      }
    }

    if (probePinEl) {
      if (result.hit) {
        probePinEl.textContent = result.thin
          ? `${result.thicknessMm.toFixed(2)} mm · thin`
          : `${result.thicknessMm.toFixed(2)} mm`;
        probePinEl.classList.toggle('thin', result.thin);
      } else {
        probePinEl.textContent = 'no hit';
        probePinEl.classList.remove('thin');
      }
      probePinEl.classList.remove('hidden');
    }

    return true;
  }

  function updateHudPositions(camera, viewportEl) {
    if (!activeProbe || !probePinEl || !camera || !viewportEl) return;
    const rec = viewerApi.getParts().find((p) => p.id === activeProbe.partId);
    if (!rec?.mesh || !rec.mesh.visible) {
      probePinEl.classList.add('hidden');
      return;
    }
    rec.mesh.updateMatrixWorld(false);
    _projVec.copy(activeProbe.entryLocal).applyMatrix4(rec.mesh.matrixWorld);
    _projVec.project(camera);

    if (_projVec.z < -1 || _projVec.z > 1) {
      probePinEl.classList.add('hidden');
      return;
    }
    const w = viewportEl.clientWidth;
    const h = viewportEl.clientHeight;
    const sx = (_projVec.x * 0.5 + 0.5) * w;
    const sy = (-_projVec.y * 0.5 + 0.5) * h;

    if (sx < -40 || sx > w + 40 || sy < -40 || sy > h + 40) {
      probePinEl.classList.add('hidden');
      return;
    }

    probePinEl.classList.remove('hidden');
    probePinEl.style.left = `${sx.toFixed(1)}px`;
    probePinEl.style.top = `${sy.toFixed(1)}px`;
  }

  function syncClippingPlanes(activePlanes) {
    if (overhangOverlay?.material) {
      overhangOverlay.material.clippingPlanes = activePlanes || [];
    }
  }

  function clearOverlays() {
    overhangEnabled = false;
    clearOverhangOverlay();
    if (wallProbeMode) {
      setWallProbeMode(false, { silent: true });
    } else {
      clearWallProbeVisuals();
    }
  }

  function renderPrintCard(primaryRec) {
    // Handle deselection or part switch cleanly.
    if (!primaryRec) {
      overhangEnabled = false;
      clearOverhangOverlay();
      if (wallProbeMode) {
        wallProbeMode = false;
        probeHudEl?.classList.add('hidden');
        if (!viewerApi.isMeasureMode?.()) viewerApi.setCanvasCursor?.('default');
      }
      clearWallProbeVisuals();
      if (cardEl) {
        cardEl.classList.add('hidden');
        cardEl.replaceChildren();
      }
      return;
    }

    if (probePartId && probePartId !== primaryRec.id) {
      clearWallProbeVisuals();
    }

    const entry = getEntryForPart(primaryRec);
    if (!entry) {
      overhangEnabled = false;
      clearOverhangOverlay();
      if (cardEl) {
        cardEl.classList.add('hidden');
        cardEl.replaceChildren();
      }
      return;
    }

    // Keep overhang overlay attached to the currently inspected printed part.
    if (overhangEnabled && overhangPartId !== primaryRec.id) {
      applyOverhangForPart(primaryRec);
    }

    if (!cardEl) return;
    cardEl.classList.remove('hidden');

    const frag = document.createDocumentFragment();
    const plateInfo = printData.plates?.[entry.plate] || null;
    const siblingCount = plateInfo?.parts?.length || 1;
    const volCm3 = entry.volume / 1000;
    const density = getMaterialDensity(entry.material);
    const massG = estimatePartMassGrams(entry.volume, entry.material);

    const head = el('div', 'print-card-head');
    head.append(el('span', 'print-card-title', 'Print'));
    if (entry.material) {
      head.append(el('span', 'print-mat-badge', entry.material));
    }
    head.append(
      el(
        'span',
        `print-sup-badge ${entry.supports ? 'has-supports' : 'no-supports'}`,
        entry.supports ? 'supports' : 'support-free',
      ),
    );
    frag.append(head);

    const grid = el('div', 'print-card-grid');
    const plateLabel = entry.bedMm ? `${entry.plate} (${entry.bedMm} mm)` : entry.plate;
    grid.append(
      el('div', 'print-k', 'Plate'),
      el('div', 'print-v print-mono', plateLabel),
      el('div', 'print-k', 'Material'),
      el('div', 'print-v', `${entry.material || '—'} (${density.toFixed(2)} g/cm³)`),
      el('div', 'print-k', 'Bed face'),
      el('div', 'print-v print-mono print-bedface', entry.bedFace || '—'),
      el('div', 'print-k', 'Print dims'),
      el('div', 'print-v print-mono', formatDims(entry.dims)),
      el('div', 'print-k', 'Vol / Mass'),
      el('div', 'print-v print-mono', `${volCm3.toFixed(2)} cm³ · ~${massG.toFixed(1)} g`),
      el('div', 'print-k', 'Support %'),
      el('div', 'print-v print-mono', formatSupportSummary(entry)),
    );
    frag.append(grid);

    if (overhangEnabled && overhangAnalysis) {
      const legend = el('div', 'print-overhang-legend');
      const warnChip = el('span', 'print-oh-chip amber');
      warnChip.append(
        el('span', 'print-oh-dot amber'),
        document.createTextNode(`<42°: ${overhangAnalysis.warnCount} (${overhangAnalysis.warnAreaMm2.toFixed(0)} mm²)`),
      );
      const redChip = el('span', 'print-oh-chip red');
      redChip.append(
        el('span', 'print-oh-dot red'),
        document.createTextNode(`<30° (>60°): ${overhangAnalysis.severeCount} (${overhangAnalysis.severeAreaMm2.toFixed(0)} mm²)`),
      );
      legend.append(warnChip, redChip);
      frag.append(legend);
    }

    const actions = el('div', 'print-card-actions');

    const btnOverhang = el(
      'button',
      `mini-btn print-action-btn${overhangEnabled ? ' active' : ''}`,
      overhangEnabled ? 'Overhang: on' : 'Overhang view',
    );
    btnOverhang.type = 'button';
    btnOverhang.setAttribute('aria-pressed', String(overhangEnabled));
    btnOverhang.title = 'Highlight print-orientation overhangs (<42° amber, <30° / >60° from vertical red; excludes bed plane)';
    btnOverhang.addEventListener('click', () => toggleOverhangView());

    const btnProbe = el(
      'button',
      `mini-btn print-action-btn${wallProbeMode ? ' active' : ''}`,
      wallProbeMode ? 'Wall probe: on' : 'Wall probe',
    );
    btnProbe.type = 'button';
    btnProbe.setAttribute('aria-pressed', String(wallProbeMode));
    btnProbe.title = 'Click surface on selected part to measure local wall thickness (< 1.2 mm flagged red)';
    btnProbe.addEventListener('click', () => setWallProbeMode(!wallProbeMode));

    actions.append(btnOverhang, btnProbe);
    frag.append(actions);

    const siblingsRow = el('div', 'print-card-siblings-row');
    const btnSiblings = el(
      'button',
      'mini-btn print-siblings-btn',
      `Select plate siblings (${siblingCount})`,
    );
    btnSiblings.type = 'button';
    btnSiblings.title = `Select all ${siblingCount} part${siblingCount === 1 ? '' : 's'} on ${entry.plate}`;
    btnSiblings.addEventListener('click', () => selectPlateSiblings());
    siblingsRow.append(btnSiblings);
    frag.append(siblingsRow);

    cardEl.replaceChildren(frag);
  }

  // ---- Server Data Loading ----

  async function fetchPrintability(modelId) {
    if (!modelId) {
      printData = { available: false, byPart: {}, plates: {}, plateOrder: [], revision: 'empty' };
      clearOverlays();
      renderPrintCard(viewerApi.getPrimarySelectedPart?.() || null);
      return;
    }
    const seq = ++fetchSeq;
    try {
      const resp = await fetch(`/api/printability?model=${encodeURIComponent(modelId)}`, { cache: 'no-store' });
      if (seq !== fetchSeq || modelId !== currentModelId) return;
      if (!resp.ok) {
        printData = { available: false, byPart: {}, plates: {}, plateOrder: [], revision: 'empty' };
      } else {
        const data = await resp.json();
        if (seq !== fetchSeq || modelId !== currentModelId) return;
        printData = data && typeof data === 'object'
          ? data
          : { available: false, byPart: {}, plates: {}, plateOrder: [], revision: 'empty' };
      }
    } catch {
      if (seq !== fetchSeq || modelId !== currentModelId) return;
      printData = { available: false, byPart: {}, plates: {}, plateOrder: [], revision: 'empty' };
    }
    if (overhangEnabled) {
      const primary = viewerApi.getPrimarySelectedPart?.() || null;
      if (primary && getEntryForPart(primary)) applyOverhangForPart(primary);
      else {
        overhangEnabled = false;
        clearOverhangOverlay();
      }
    }
    renderPrintCard(viewerApi.getPrimarySelectedPart?.() || null);
    viewerApi.notifyPrintDataReady?.();
  }

  // ---- Event Wiring ----

  btnProbeClear?.addEventListener('click', () => clearWallProbeVisuals());
  btnProbeExit?.addEventListener('click', () => setWallProbeMode(false));

  viewerApi.onModelLoaded(({ modelId }) => {
    clearOverlays();
    currentModelId = modelId || null;
    printData = { available: false, byPart: {}, plates: {}, plateOrder: [], revision: 'empty' };
    renderPrintCard(viewerApi.getPrimarySelectedPart?.() || null);
    fetchPrintability(currentModelId);
  });

  viewerApi.onPartsChanged((payload) => {
    const modified = new Set(payload?.modified || []);
    const removed = new Set(payload?.removed || []);
    if (overhangPartId && (modified.has(overhangPartId) || removed.has(overhangPartId))) {
      const primary = viewerApi.getPrimarySelectedPart?.() || null;
      if (overhangEnabled && primary && primary.id === overhangPartId) {
        applyOverhangForPart(primary);
        renderPrintCard(primary);
      } else {
        clearOverhangOverlay();
      }
    }
    if (probePartId && (modified.has(probePartId) || removed.has(probePartId))) {
      clearWallProbeVisuals();
    }
  });

  if (typeof viewerApi.onPrintabilityChanged === 'function') {
    viewerApi.onPrintabilityChanged(({ modelId, printability }) => {
      if (modelId !== currentModelId) return;
      printData = printability && typeof printability === 'object'
        ? printability
        : { available: false, byPart: {}, plates: {}, plateOrder: [], revision: 'empty' };
      if (overhangEnabled) {
        const primary = viewerApi.getPrimarySelectedPart?.() || null;
        if (primary && getEntryForPart(primary)) applyOverhangForPart(primary);
        else {
          overhangEnabled = false;
          clearOverhangOverlay();
        }
      }
      renderPrintCard(viewerApi.getPrimarySelectedPart?.() || null);
    });
  }

  function getPaletteActions() {
    return [
      {
        id: 'act:print:overhang',
        title: 'Print: toggle overhang view',
        subtitle: overhangEnabled
          ? 'Hide print-orientation overhang overlay on selected part'
          : 'Color selected printed part faces by overhang (<42° amber, <30° red)',
        category: 'Action',
        run: () => toggleOverhangView(),
      },
      {
        id: 'act:print:wall-probe',
        title: 'Print: wall probe',
        subtitle: wallProbeMode
          ? 'Exit wall thickness probe mode'
          : 'Click surface on selected part to measure local wall thickness (<1.2 mm red)',
        category: 'Action',
        run: () => setWallProbeMode(!wallProbeMode),
      },
      {
        id: 'act:print:plate-siblings',
        title: 'Print: select plate siblings',
        subtitle: 'Select all loaded parts sharing the selected part’s build plate',
        category: 'Action',
        run: () => selectPlateSiblings(),
      },
    ];
  }

  return {
    renderPrintCard,
    toggleOverhangView,
    isOverhangEnabled: () => overhangEnabled,
    setWallProbeMode,
    isWallProbeMode: () => wallProbeMode,
    handleCanvasClick,
    updateHudPositions,
    syncClippingPlanes,
    clearOverlays,
    selectPlateSiblings,
    getPaletteActions,
    getData: () => printData,
  };
}

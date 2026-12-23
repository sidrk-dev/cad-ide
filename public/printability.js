// Phase 6: Printability & Multi-Process DFM Inspector
// - Inspector "Print" card (plate, material, bed face, dims, volume, mass, plate support %, SV06 layout, slice profiles)
// - Interactive printer bed-fit & BedFace orientation tester (works even without print.csv)
// - Non-destructive print-orientation overhang overlay (PrusaSlicer build-plate slope convention)
// - Uniform-grid spatial index (WeakMap-cached per BufferGeometry) for fast wall-thickness probing & whole-part heatmap
// - Configurable minWallMm with presets (0.8 / 1.2 / 1.6 / 2.0 mm)
// - Multi-process robotics DFM section fed via setDfmReport(dfmData)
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

export const MIN_WALL_MM = 1.2; // Default: two 0.6 mm-nozzle perimeters
export const WALL_PRESETS_MM = Object.freeze([0.8, 1.2, 1.6, 2.0]);
export const DEFAULT_OVERHANG_THRESHOLDS = Object.freeze({
  warn: 42,   // PrusaSlicer --support-material-threshold 42 (slope from build plate < 42°)
  severe: 30, // > 60° past vertical (slope from build plate < 30°)
});

export const PRINTER_BEDS = Object.freeze({
  '220x220x250': Object.freeze({ id: '220x220x250', label: '220×220×250', width: 220, depth: 220, height: 250 }),
  '256x256x256': Object.freeze({ id: '256x256x256', label: '256×256×256', width: 256, depth: 256, height: 256 }),
  '300x300x300': Object.freeze({ id: '300x300x300', label: '300×300×300', width: 300, depth: 300, height: 300 }),
  '350x350x350': Object.freeze({ id: '350x350x350', label: '350×350×350', width: 350, depth: 350, height: 350 }),
});
export const DEFAULT_PRINTER_BED_ID = '220x220x250';

export const ORIENTATION_OPTIONS = Object.freeze(['Auto', '+Z', '-Z', '+X', '-X', '+Y', '-Y']);
const CARDINAL_BED_FACES = Object.freeze(['+Z', '-Z', '+X', '-X', '+Y', '-Y']);

// Gap warning thresholds for SV06.csv plate layouts (mm)
const MIN_GAP_WARN_MM = 2.0;
const MIN_GAP_FAIL_MM = 0.5;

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

// Wall heatmap colors
const HEAT_CRIT = [0.94, 0.20, 0.20];   // < 0.6 * minWallMm
const HEAT_THIN = [0.96, 0.36, 0.20];   // < 1.0 * minWallMm
const HEAT_WARN = [0.96, 0.68, 0.08];   // < 1.5 * minWallMm
const HEAT_OK = [0.16, 0.78, 0.45];     // < 2.5 * minWallMm
const HEAT_SOLID = [0.08, 0.62, 0.56];  // >= 2.5 * minWallMm
const HEAT_MISS = [0.55, 0.58, 0.62];   // no opposite wall hit

// Default R8 fallback for BedFace === 'local'. Callers can override per-part
// vectors via bedFaceToUpVector(face, name, { localBedUpVectors }) or
// createPrintabilityController(viewerApi, { localBedUpVectors }).
const DEFAULT_LOCAL_BED_UP_VECTORS = Object.freeze({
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

// Per-BufferGeometry uniform-grid spatial index cache.
const geometryGridCache = new WeakMap();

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

function extractGeometryArrays(geometry) {
  if (!geometry) return { positions: null, normals: null, index: null, vertexCount: 0, posVersion: 0, idxVersion: 0 };
  const posAttr = typeof geometry.getAttribute === 'function'
    ? geometry.getAttribute('position')
    : geometry.attributes?.position;
  const normAttr = typeof geometry.getAttribute === 'function'
    ? geometry.getAttribute('normal')
    : geometry.attributes?.normal;
  const idxAttr = geometry.index || null;
  const positions = posAttr?.array || null;
  const normals = normAttr?.array || null;
  const index = idxAttr?.array || null;
  const vertexCount = posAttr?.count ?? (positions ? Math.floor(positions.length / 3) : 0);
  return {
    positions,
    normals,
    index,
    vertexCount,
    posVersion: posAttr?.version ?? 0,
    idxVersion: idxAttr?.version ?? 0,
  };
}

function getBedFromInput(bed) {
  if (typeof bed === 'string') {
    return PRINTER_BEDS[bed] || PRINTER_BEDS[DEFAULT_PRINTER_BED_ID];
  }
  if (bed && Number.isFinite(Number(bed.width)) && Number.isFinite(Number(bed.depth)) && Number.isFinite(Number(bed.height))) {
    return {
      id: bed.id || `${bed.width}x${bed.depth}x${bed.height}`,
      label: bed.label || `${bed.width}×${bed.depth}×${bed.height}`,
      width: Number(bed.width),
      depth: Number(bed.depth),
      height: Number(bed.height),
    };
  }
  return PRINTER_BEDS[DEFAULT_PRINTER_BED_ID];
}

function clampMinWall(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return MIN_WALL_MM;
  return Math.max(0.05, Math.min(100, n));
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
 * For 'local' parts, checks options.localBedUpVectors first, then falls back to
 * R8/slim/printing.py's ±102° X-rotation for 'shoe' / 'twinshoe'.
 */
export function bedFaceToUpVector(bedFace, partName = '', options = {}) {
  const raw = String(bedFace || '').trim();
  const upper = raw.toUpperCase();
  if (CARDINAL_BED_UP_VECTORS[upper]) {
    return [...CARDINAL_BED_UP_VECTORS[upper]];
  }
  if (raw.toLowerCase() === 'local') {
    const key = String(partName || '').trim();
    const customMap = options?.localBedUpVectors && typeof options.localBedUpVectors === 'object'
      ? options.localBedUpVectors
      : null;
    if (customMap && Object.prototype.hasOwnProperty.call(customMap, key)) {
      const u = normalize3(...toXYZ(customMap[key]));
      if (u) return u;
    }
    if (DEFAULT_LOCAL_BED_UP_VECTORS[key]) {
      return [...DEFAULT_LOCAL_BED_UP_VECTORS[key]];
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
 * Compute orthonormal frame (axisX, axisY, up) for projecting part vertices into
 * print-bed coordinates (width along axisX, depth along axisY, height along up).
 */
function buildPrintFrameBasis(upVector) {
  const [rx, ry, rz] = toXYZ(upVector);
  const up = normalize3(rx, ry, rz) || [0, 0, 1];
  const [ux, uy, uz] = up;

  let ax;
  let ay;
  if (Math.abs(uz) > 0.9) {
    ax = [1, 0, 0];
    ay = [0, 1, 0];
  } else if (Math.abs(ux) > 0.9) {
    ax = [0, 1, 0];
    ay = [0, 0, 1];
  } else if (Math.abs(uy) > 0.9) {
    ax = [1, 0, 0];
    ay = [0, 0, 1];
  } else {
    const ref = Math.abs(ux) < 0.8 ? [1, 0, 0] : [0, 1, 0];
    // ax = normalize(ref × up)
    ax = normalize3(
      ref[1] * uz - ref[2] * uy,
      ref[2] * ux - ref[0] * uz,
      ref[0] * uy - ref[1] * ux,
    ) || [1, 0, 0];
    // ay = up × ax
    ay = [
      uy * ax[2] - uz * ax[1],
      uz * ax[0] - ux * ax[2],
      ux * ax[1] - uy * ax[0],
    ];
  }
  return { axisX: ax, axisY: ay, up };
}

/**
 * Compute bounding-box dimensions { width, depth, height } of a vertex array
 * oriented with `upVector` pointing straight up (+Z on the build plate).
 */
export function computeOrientedDims(positions, upVector = [0, 0, 1]) {
  if (!positions || positions.length < 3) {
    return { width: 0, depth: 0, height: 0 };
  }
  const { axisX, axisY, up } = buildPrintFrameBasis(upVector);
  let minX = Infinity, maxX = -Infinity;
  let minY = Infinity, maxY = -Infinity;
  let minZ = Infinity, maxZ = -Infinity;

  const vertCount = Math.floor(positions.length / 3);
  for (let i = 0; i < vertCount; i++) {
    const o = i * 3;
    const x = positions[o], y = positions[o + 1], z = positions[o + 2];
    const px = x * axisX[0] + y * axisX[1] + z * axisX[2];
    const py = x * axisY[0] + y * axisY[1] + z * axisY[2];
    const pz = x * up[0] + y * up[1] + z * up[2];
    if (px < minX) minX = px;
    if (px > maxX) maxX = px;
    if (py < minY) minY = py;
    if (py > maxY) maxY = py;
    if (pz < minZ) minZ = pz;
    if (pz > maxZ) maxZ = pz;
  }
  if (!Number.isFinite(minX)) return { width: 0, depth: 0, height: 0 };
  return {
    width: Math.max(0, maxX - minX),
    depth: Math.max(0, maxY - minY),
    height: Math.max(0, maxZ - minZ),
  };
}

/**
 * Evaluate bed fit & SV06.csv layout warnings against a target printer bed volume.
 * Accepts either part dims `{ width, depth, height }` or an SV06 plate layout
 * `{ count, minX, minY, maxX, maxY, height, minGap }`.
 */
export function checkBedFit(dimsOrLayout, bedVolume = DEFAULT_PRINTER_BED_ID) {
  const bed = getBedFromInput(bedVolume);
  const src = dimsOrLayout || {};

  const hasBounds = Number.isFinite(src.minX) && Number.isFinite(src.maxX)
    && Number.isFinite(src.minY) && Number.isFinite(src.maxY);

  const width = Number.isFinite(src.width)
    ? Number(src.width)
    : (hasBounds ? Math.max(0, Number(src.maxX) - Number(src.minX)) : 0);
  const depth = Number.isFinite(src.depth)
    ? Number(src.depth)
    : (hasBounds ? Math.max(0, Number(src.maxY) - Number(src.minY)) : 0);
  const height = Number.isFinite(src.height) ? Number(src.height) : 0;

  const overflowX = Math.max(0, width - bed.width);
  const overflowY = Math.max(0, depth - bed.depth);
  const overflowZ = Math.max(0, height - bed.height);

  const outOfBounds = hasBounds && (
    src.minX < 0 || src.minY < 0 || src.maxX > bed.width || src.maxY > bed.depth
  );

  const fitsRotatedXY = width <= bed.depth && depth <= bed.width && height <= bed.height;
  const fits = overflowX <= 1e-6 && overflowY <= 1e-6 && overflowZ <= 1e-6 && !outOfBounds;

  const minGap = Number.isFinite(src.minGap) ? Number(src.minGap) : null;
  let gapSeverity = null;
  if (minGap !== null) {
    if (minGap < MIN_GAP_FAIL_MM) gapSeverity = 'fail';
    else if (minGap < MIN_GAP_WARN_MM) gapSeverity = 'warn';
    else gapSeverity = 'ok';
  }

  const issues = [];
  if (overflowX > 1e-6) issues.push(`X overflows by ${overflowX.toFixed(1)} mm (${width.toFixed(1)} > ${bed.width})`);
  if (overflowY > 1e-6) issues.push(`Y overflows by ${overflowY.toFixed(1)} mm (${depth.toFixed(1)} > ${bed.depth})`);
  if (overflowZ > 1e-6) issues.push(`Z overflows by ${overflowZ.toFixed(1)} mm (${height.toFixed(1)} > ${bed.height})`);
  if (outOfBounds && overflowX <= 1e-6 && overflowY <= 1e-6) {
    issues.push(`Plate footprint [${src.minX.toFixed(1)}..${src.maxX.toFixed(1)}, ${src.minY.toFixed(1)}..${src.maxY.toFixed(1)}] extends outside 0..${bed.width}×0..${bed.depth}`);
  }
  if (gapSeverity === 'fail') {
    issues.push(`Critical part spacing: minGap ${minGap.toFixed(2)} mm (< ${MIN_GAP_FAIL_MM} mm)`);
  } else if (gapSeverity === 'warn') {
    issues.push(`Tight part spacing: minGap ${minGap.toFixed(2)} mm (< ${MIN_GAP_WARN_MM} mm)`);
  }

  return {
    bed,
    width,
    depth,
    height,
    minX: hasBounds ? Number(src.minX) : null,
    minY: hasBounds ? Number(src.minY) : null,
    maxX: hasBounds ? Number(src.maxX) : null,
    maxY: hasBounds ? Number(src.maxY) : null,
    count: Number.isFinite(src.count) ? Number(src.count) : null,
    overflowX,
    overflowY,
    overflowZ,
    outOfBounds,
    fitsRotatedXY,
    fits,
    minGap,
    gapSeverity,
    issues,
  };
}

/**
 * Classify triangle overhangs in print orientation using PrusaSlicer's build-plate
 * slope convention (matches R8/tests/slice.sh `--support-material-threshold 42`).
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
 * Evaluate all 6 cardinal BedFace orientations and return the one with the lowest
 * weighted overhang area (severe weighted 2×, tie-broken by fewer severe/warn area).
 */
export function findBestBedFace(positions, normals = null, thresholdsDeg = DEFAULT_OVERHANG_THRESHOLDS) {
  let bestFace = '+Z';
  let bestScore = Infinity;
  let bestAnalysis = null;
  for (const face of CARDINAL_BED_FACES) {
    const analysis = classifyOverhangs(positions, normals, bedFaceToUpVector(face), thresholdsDeg);
    const score = analysis.severeAreaMm2 * 2 + analysis.warnAreaMm2;
    if (score < bestScore - 1e-6) {
      bestScore = score;
      bestFace = face;
      bestAnalysis = analysis;
    }
  }
  return { bedFace: bestFace, analysis: bestAnalysis, score: bestScore };
}

// ==================== Spatial Uniform-Grid Acceleration ====================

function buildTriangleGridFromArrays(positions, index = null, options = {}) {
  const triCount = positions
    ? (index ? Math.floor(index.length / 3) : Math.floor(positions.length / 9))
    : 0;

  if (!positions || triCount === 0) {
    return {
      positions: positions || new Float32Array(0),
      index: index || null,
      triCount: 0,
      minX: 0, minY: 0, minZ: 0,
      maxX: 0, maxY: 0, maxZ: 0,
      nx: 0, ny: 0, nz: 0,
      cellSizeX: 1, cellSizeY: 1, cellSizeZ: 1,
      cellOffsets: new Int32Array(1),
      triIndices: new Int32Array(0),
    };
  }

  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;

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
    const bx = positions[i1], by = positions[i1 + 1], bz = positions[i1 + 2];
    const cx = positions[i2], cy = positions[i2 + 1], cz = positions[i2 + 2];

    const tMinX = Math.min(ax, bx, cx), tMaxX = Math.max(ax, bx, cx);
    const tMinY = Math.min(ay, by, cy), tMaxY = Math.max(ay, by, cy);
    const tMinZ = Math.min(az, bz, cz);
    const tMaxZ = Math.max(az, bz, cz);

    if (tMinX < minX) minX = tMinX;
    if (tMaxX > maxX) maxX = tMaxX;
    if (tMinY < minY) minY = tMinY;
    if (tMaxY > maxY) maxY = tMaxY;
    if (tMinZ < minZ) minZ = tMinZ;
    if (tMaxZ > maxZ) maxZ = tMaxZ;
  }

  const rawSx = Math.max(0, maxX - minX);
  const rawSy = Math.max(0, maxY - minY);
  const rawSz = Math.max(0, maxZ - minZ);
  const diag = Math.hypot(rawSx, rawSy, rawSz) || 1;
  const pad = Math.max(1e-4, diag * 1e-5);

  minX -= pad; minY -= pad; minZ -= pad;
  maxX += pad; maxY += pad; maxZ += pad;

  const sx = maxX - minX;
  const sy = maxY - minY;
  const sz = maxZ - minZ;

  const maxAxisCells = Math.max(1, Math.min(64, Number(options?.maxAxisCells) || 48));
  const targetCells = Math.max(1, Math.min(maxAxisCells ** 3, Number(options?.targetCells) || Math.round(triCount * 2)));
  const vol = Math.max(1e-12, sx * sy * sz);
  const cellLen = Math.cbrt(vol / targetCells);

  let nx = rawSx > pad * 2 ? Math.max(1, Math.min(maxAxisCells, Math.round(sx / cellLen))) : 1;
  let ny = rawSy > pad * 2 ? Math.max(1, Math.min(maxAxisCells, Math.round(sy / cellLen))) : 1;
  let nz = rawSz > pad * 2 ? Math.max(1, Math.min(maxAxisCells, Math.round(sz / cellLen))) : 1;

  // Cap total cells to prevent runaway memory on very large meshes
  const maxTotalCells = Number(options?.maxTotalCells) || 32768;
  while (nx * ny * nz > maxTotalCells) {
    if (nx >= ny && nx >= nz && nx > 1) nx = Math.max(1, nx - 1);
    else if (ny >= nz && ny > 1) ny = Math.max(1, ny - 1);
    else if (nz > 1) nz = Math.max(1, nz - 1);
    else break;
  }

  const cellSizeX = sx / nx;
  const cellSizeY = sy / ny;
  const cellSizeZ = sz / nz;
  const totalCells = nx * ny * nz;
  const triPad = Math.max(1e-6, diag * 1e-6);

  const cellCounts = new Int32Array(totalCells);
  const invCX = 1 / cellSizeX;
  const invCY = 1 / cellSizeY;
  const invCZ = 1 / cellSizeZ;

  // Helper to clamp voxel range for a triangle
  const getTriCellRange = (t, out) => {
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
    const bx = positions[i1], by = positions[i1 + 1], bz = positions[i1 + 2];
    const cx = positions[i2], cy = positions[i2 + 1], cz = positions[i2 + 2];

    let x0 = Math.floor((Math.min(ax, bx, cx) - triPad - minX) * invCX);
    let x1 = Math.floor((Math.max(ax, bx, cx) + triPad - minX) * invCX);
    let y0 = Math.floor((Math.min(ay, by, cy) - triPad - minY) * invCY);
    let y1 = Math.floor((Math.max(ay, by, cy) + triPad - minY) * invCY);
    let z0 = Math.floor((Math.min(az, bz, cz) - triPad - minZ) * invCZ);
    let z1 = Math.floor((Math.max(az, bz, cz) + triPad - minZ) * invCZ);

    if (x0 < 0) x0 = 0; else if (x0 >= nx) x0 = nx - 1;
    if (x1 < 0) x1 = 0; else if (x1 >= nx) x1 = nx - 1;
    if (y0 < 0) y0 = 0; else if (y0 >= ny) y0 = ny - 1;
    if (y1 < 0) y1 = 0; else if (y1 >= ny) y1 = ny - 1;
    if (z0 < 0) z0 = 0; else if (z0 >= nz) z0 = nz - 1;
    if (z1 < 0) z1 = 0; else if (z1 >= nz) z1 = nz - 1;

    out[0] = x0; out[1] = x1;
    out[2] = y0; out[3] = y1;
    out[4] = z0; out[5] = z1;
  };

  const range = new Int32Array(6);

  // Pass 1: count refs per cell
  for (let t = 0; t < triCount; t++) {
    getTriCellRange(t, range);
    const x0 = range[0], x1 = range[1];
    const y0 = range[2], y1 = range[3];
    const z0 = range[4], z1 = range[5];
    for (let z = z0; z <= z1; z++) {
      const zOff = z * ny;
      for (let y = y0; y <= y1; y++) {
        const rowOff = (zOff + y) * nx;
        for (let x = x0; x <= x1; x++) {
          cellCounts[rowOff + x]++;
        }
      }
    }
  }

  // Build CSR offsets
  const cellOffsets = new Int32Array(totalCells + 1);
  let totalRefs = 0;
  for (let c = 0; c < totalCells; c++) {
    cellOffsets[c] = totalRefs;
    totalRefs += cellCounts[c];
  }
  cellOffsets[totalCells] = totalRefs;

  const cursor = new Int32Array(cellOffsets.subarray(0, totalCells));
  const triIndices = new Int32Array(totalRefs);

  // Pass 2: populate CSR triangle index array
  for (let t = 0; t < triCount; t++) {
    getTriCellRange(t, range);
    const x0 = range[0], x1 = range[1];
    const y0 = range[2], y1 = range[3];
    const z0 = range[4], z1 = range[5];
    for (let z = z0; z <= z1; z++) {
      const zOff = z * ny;
      for (let y = y0; y <= y1; y++) {
        const rowOff = (zOff + y) * nx;
        for (let x = x0; x <= x1; x++) {
          const c = rowOff + x;
          triIndices[cursor[c]++] = t;
        }
      }
    }
  }

  return {
    positions,
    index,
    triCount,
    minX, minY, minZ,
    maxX, maxY, maxZ,
    nx, ny, nz,
    cellSizeX, cellSizeY, cellSizeZ,
    cellOffsets,
    triIndices,
  };
}

/**
 * Build (or retrieve from WeakMap cache) a lightweight uniform-grid spatial index
 * for a Three.js BufferGeometry (or geometry-like object with position/index).
 */
export function buildTriangleGrid(geometry, options = {}) {
  const { positions, index, posVersion, idxVersion } = extractGeometryArrays(geometry);
  const useCache = Boolean(geometry && typeof geometry === 'object' && !options?.noCache);

  if (useCache) {
    const cached = geometryGridCache.get(geometry);
    if (
      cached
      && cached.posVersion === posVersion
      && cached.idxVersion === idxVersion
      && cached.positions === positions
      && cached.index === index
    ) {
      return cached.grid;
    }
  }

  const grid = buildTriangleGridFromArrays(positions, index, options);
  if (useCache) {
    geometryGridCache.set(geometry, { grid, posVersion, idxVersion, positions, index });
  }
  return grid;
}

/**
 * Fast Amanatides & Woo 3D DDA traversal against a uniform triangle grid.
 * Returns closest positive hit distance `t >= minT`, or `Infinity` if none.
 */
export function raycastTriangleGrid(grid, ox, oy, oz, dx, dy, dz, minT = 1e-6, maxT = Infinity, scratch = null) {
  if (!grid || grid.triCount === 0) return Infinity;
  const {
    positions, index,
    minX, minY, minZ,
    maxX, maxY, maxZ,
    nx, ny, nz,
    cellSizeX, cellSizeY, cellSizeZ,
    cellOffsets, triIndices,
  } = grid;

  // Slab ray-AABB intersection
  const invDx = Math.abs(dx) > 1e-12 ? 1 / dx : (dx >= 0 ? 1e30 : -1e30);
  const invDy = Math.abs(dy) > 1e-12 ? 1 / dy : (dy >= 0 ? 1e30 : -1e30);
  const invDz = Math.abs(dz) > 1e-12 ? 1 / dz : (dz >= 0 ? 1e30 : -1e30);

  let t1 = (minX - ox) * invDx;
  let t2 = (maxX - ox) * invDx;
  let tEnter = Math.min(t1, t2);
  let tExit = Math.max(t1, t2);

  t1 = (minY - oy) * invDy;
  t2 = (maxY - oy) * invDy;
  tEnter = Math.max(tEnter, Math.min(t1, t2));
  tExit = Math.min(tExit, Math.max(t1, t2));

  t1 = (minZ - oz) * invDz;
  t2 = (maxZ - oz) * invDz;
  tEnter = Math.max(tEnter, Math.min(t1, t2));
  tExit = Math.min(tExit, Math.max(t1, t2));

  const tLimit = Math.min(tExit, maxT);
  if (tExit < minT || tEnter > tLimit) return Infinity;

  const tStart = Math.max(0, tEnter);
  const sx = ox + dx * tStart;
  const sy = oy + dy * tStart;
  const sz = oz + dz * tStart;

  let ix = Math.floor((sx - minX) / cellSizeX);
  let iy = Math.floor((sy - minY) / cellSizeY);
  let iz = Math.floor((sz - minZ) / cellSizeZ);
  if (ix < 0) ix = 0; else if (ix >= nx) ix = nx - 1;
  if (iy < 0) iy = 0; else if (iy >= ny) iy = ny - 1;
  if (iz < 0) iz = 0; else if (iz >= nz) iz = nz - 1;

  const stepX = dx > 1e-12 ? 1 : (dx < -1e-12 ? -1 : 0);
  const stepY = dy > 1e-12 ? 1 : (dy < -1e-12 ? -1 : 0);
  const stepZ = dz > 1e-12 ? 1 : (dz < -1e-12 ? -1 : 0);

  let tMaxX = stepX > 0 ? (minX + (ix + 1) * cellSizeX - ox) / dx
    : stepX < 0 ? (minX + ix * cellSizeX - ox) / dx : Infinity;
  let tMaxY = stepY > 0 ? (minY + (iy + 1) * cellSizeY - oy) / dy
    : stepY < 0 ? (minY + iy * cellSizeY - oy) / dy : Infinity;
  let tMaxZ = stepZ > 0 ? (minZ + (iz + 1) * cellSizeZ - oz) / dz
    : stepZ < 0 ? (minZ + iz * cellSizeZ - oz) / dz : Infinity;

  if (tMaxX < tStart) tMaxX = tStart;
  if (tMaxY < tStart) tMaxY = tStart;
  if (tMaxZ < tStart) tMaxZ = tStart;

  const tDeltaX = stepX !== 0 ? Math.abs(cellSizeX / dx) : Infinity;
  const tDeltaY = stepY !== 0 ? Math.abs(cellSizeY / dy) : Infinity;
  const tDeltaZ = stepZ !== 0 ? Math.abs(cellSizeZ / dz) : Infinity;

  const BARY_TOL = 1e-6;
  const DET_EPS = 1e-12;
  const seen = scratch?.seen || null;
  const stamp = scratch?.stamp || 0;

  let bestT = Infinity;

  while (ix >= 0 && ix < nx && iy >= 0 && iy < ny && iz >= 0 && iz < nz) {
    const cellIdx = (iz * ny + iy) * nx + ix;
    const start = cellOffsets[cellIdx];
    const end = cellOffsets[cellIdx + 1];

    for (let k = start; k < end; k++) {
      const t = triIndices[k];
      if (seen) {
        if (seen[t] === stamp) continue;
        seen[t] = stamp;
      }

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

      const pvx = dy * e2z - dz * e2y;
      const pvy = dz * e2x - dx * e2z;
      const pvz = dx * e2y - dy * e2x;

      const det = e1x * pvx + e1y * pvy + e1z * pvz;
      if (Math.abs(det) < DET_EPS) continue;

      const invDet = 1 / det;
      const tvx = ox - ax, tvy = oy - ay, tvz = oz - az;
      const u = (tvx * pvx + tvy * pvy + tvz * pvz) * invDet;
      if (u < -BARY_TOL || u > 1 + BARY_TOL) continue;

      const qvx = tvy * e1z - tvz * e1y;
      const qvy = tvz * e1x - tvx * e1z;
      const qvz = tvx * e1y - tvy * e1x;

      const v = (dx * qvx + dy * qvy + dz * qvz) * invDet;
      if (v < -BARY_TOL || u + v > 1 + BARY_TOL) continue;

      const hitT = (e2x * qvx + e2y * qvy + e2z * qvz) * invDet;
      if (hitT > minT && hitT < bestT) {
        bestT = hitT;
      }
    }

    const nextT = Math.min(tMaxX, tMaxY, tMaxZ);
    if (bestT < nextT || nextT > tLimit) break;

    if (tMaxX <= tMaxY && tMaxX <= tMaxZ) {
      ix += stepX;
      tMaxX += tDeltaX;
    } else if (tMaxY <= tMaxZ) {
      iy += stepY;
      tMaxY += tDeltaY;
    } else {
      iz += stepZ;
      tMaxZ += tDeltaZ;
    }
  }

  return bestT;
}

/**
 * Probe local wall thickness by casting a ray from just inside the clicked
 * surface point along `-faceNormal` against the part mesh using the
 * uniform-grid spatial index (two-sided Möller–Trumbore intersection).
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

  const dx = -n[0], dy = -n[1], dz = -n[2];
  const ox = px + dx * eps;
  const oy = py + dy * eps;
  const oz = pz + dz * eps;

  const triCount = index ? Math.floor(index.length / 3) : Math.floor(positions.length / 9);
  const grid = options?.grid || (triCount >= 48 ? buildTriangleGridFromArrays(positions, index) : null);

  let bestT = Infinity;
  if (grid) {
    bestT = raycastTriangleGrid(grid, ox, oy, oz, dx, dy, dz, 1e-6, Infinity, options?.scratch || null);
  } else {
    const BARY_TOL = 1e-6;
    const DET_EPS = 1e-12;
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

      const pvx = dy * e2z - dz * e2y;
      const pvy = dz * e2x - dx * e2z;
      const pvz = dx * e2y - dy * e2x;

      const det = e1x * pvx + e1y * pvy + e1z * pvz;
      if (Math.abs(det) < DET_EPS) continue;

      const invDet = 1 / det;
      const tvx = ox - ax, tvy = oy - ay, tvz = oz - az;
      const u = (tvx * pvx + tvy * pvy + tvz * pvz) * invDet;
      if (u < -BARY_TOL || u > 1 + BARY_TOL) continue;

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

function thicknessToColor(thicknessMm, minWallMm) {
  if (!Number.isFinite(thicknessMm)) return HEAT_MISS;
  if (thicknessMm < minWallMm * 0.6) return HEAT_CRIT;
  if (thicknessMm < minWallMm) return HEAT_THIN;
  if (thicknessMm < minWallMm * 1.5) return HEAT_WARN;
  if (thicknessMm < minWallMm * 2.5) return HEAT_OK;
  return HEAT_SOLID;
}

/**
 * Compute whole-part wall-thickness heatmap colors using the WeakMap-cached
 * uniform-grid spatial index.
 *
 * @param {object} geometry Three.js BufferGeometry (or geometry-like object)
 * @param {object} [options] { minWallMm = 1.2, maxSamples = 2500, epsilon = 0.005 }
 */
export function computeWallHeatmapColors(geometry, options = {}) {
  const { positions, index, vertexCount } = extractGeometryArrays(geometry);
  const minWallMm = clampMinWall(options?.minWallMm);
  const maxSamples = Math.max(1, Math.floor(Number(options?.maxSamples) || 2500));
  const eps = Number.isFinite(options?.epsilon) && options.epsilon > 0 ? options.epsilon : 0.005;

  const grid = buildTriangleGrid(geometry);
  const triCount = grid.triCount;
  const colors = new Float32Array(vertexCount * 3);
  const triColors = new Float32Array(triCount * 3);
  const thicknesses = new Float32Array(triCount);
  thicknesses.fill(NaN);

  if (triCount === 0 || !positions) {
    return {
      colors,
      triColors,
      thicknesses,
      triCount: 0,
      sampledCount: 0,
      thinTriCount: 0,
      warnTriCount: 0,
      okTriCount: 0,
      minThicknessMm: null,
      maxThicknessMm: null,
      avgThicknessMm: null,
      minWallMm,
    };
  }

  const scratch = { seen: new Int32Array(triCount), stamp: 0 };
  const stride = triCount <= maxSamples ? 1 : triCount / maxSamples;
  const sampleCount = triCount <= maxSamples ? triCount : maxSamples;

  // Cell accumulator for filling unsampled triangles on very dense meshes
  const totalCells = grid.nx * grid.ny * grid.nz;
  const cellSum = stride > 1 ? new Float64Array(totalCells) : null;
  const cellCnt = stride > 1 ? new Int32Array(totalCells) : null;
  const invCX = 1 / grid.cellSizeX;
  const invCY = 1 / grid.cellSizeY;
  const invCZ = 1 / grid.cellSizeZ;

  const cellIndexOfPoint = (x, y, z) => {
    let ix = Math.floor((x - grid.minX) * invCX);
    let iy = Math.floor((y - grid.minY) * invCY);
    let iz = Math.floor((z - grid.minZ) * invCZ);
    if (ix < 0) ix = 0; else if (ix >= grid.nx) ix = grid.nx - 1;
    if (iy < 0) iy = 0; else if (iy >= grid.ny) iy = grid.ny - 1;
    if (iz < 0) iz = 0; else if (iz >= grid.nz) iz = grid.nz - 1;
    return (iz * grid.ny + iy) * grid.nx + ix;
  };

  let sampledCount = 0;
  let lastSampledIdx = -1;
  let sumT = 0;
  let hitCount = 0;
  let minT = Infinity;
  let maxT = -Infinity;

  for (let s = 0; s < sampleCount; s++) {
    const t = stride === 1 ? s : Math.min(triCount - 1, Math.floor(s * stride));
    if (t === lastSampledIdx) continue;
    lastSampledIdx = t;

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
    const bx = positions[i1], by = positions[i1 + 1], bz = positions[i1 + 2];
    const cx = positions[i2], cy = positions[i2 + 1], cz = positions[i2 + 2];

    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
    const n = normalize3(
      e1y * e2z - e1z * e2y,
      e1z * e2x - e1x * e2z,
      e1x * e2y - e1y * e2x,
    );
    if (!n) continue;

    const centX = (ax + bx + cx) / 3;
    const centY = (ay + by + cy) / 3;
    const centZ = (az + bz + cz) / 3;
    const dx = -n[0], dy = -n[1], dz = -n[2];

    scratch.stamp = s + 1;
    const hitT = raycastTriangleGrid(
      grid,
      centX + dx * eps,
      centY + dy * eps,
      centZ + dz * eps,
      dx, dy, dz,
      1e-6,
      Infinity,
      scratch,
    );
    sampledCount++;

    if (Number.isFinite(hitT)) {
      const thick = eps + hitT;
      thicknesses[t] = thick;
      sumT += thick;
      hitCount++;
      if (thick < minT) minT = thick;
      if (thick > maxT) maxT = thick;
      if (cellSum) {
        const ci = cellIndexOfPoint(centX, centY, centZ);
        cellSum[ci] += thick;
        cellCnt[ci]++;
      }
    }
  }

  // Fill unsampled triangles from their spatial-grid cell mean (when stride > 1)
  if (cellSum) {
    for (let t = 0; t < triCount; t++) {
      if (Number.isFinite(thicknesses[t])) continue;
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
      const cx = (positions[i0] + positions[i1] + positions[i2]) / 3;
      const cy = (positions[i0 + 1] + positions[i1 + 1] + positions[i2 + 1]) / 3;
      const cz = (positions[i0 + 2] + positions[i1 + 2] + positions[i2 + 2]) / 3;
      const ci = cellIndexOfPoint(cx, cy, cz);
      if (cellCnt[ci] > 0) {
        thicknesses[t] = cellSum[ci] / cellCnt[ci];
      }
    }
  }

  // Assign per-triangle and per-vertex colors (keeping thinnest wall color for shared vertices)
  const vertBestThick = index ? new Float32Array(vertexCount) : null;
  if (vertBestThick) vertBestThick.fill(Infinity);

  let thinTriCount = 0;
  let warnTriCount = 0;
  let okTriCount = 0;

  for (let t = 0; t < triCount; t++) {
    const thick = thicknesses[t];
    const col = thicknessToColor(thick, minWallMm);
    const to = t * 3;
    triColors[to] = col[0];
    triColors[to + 1] = col[1];
    triColors[to + 2] = col[2];

    if (Number.isFinite(thick)) {
      if (thick < minWallMm) thinTriCount++;
      else if (thick < minWallMm * 1.5) warnTriCount++;
      else okTriCount++;
    }

    if (index) {
      for (let k = 0; k < 3; k++) {
        const vi = index[to + k];
        if (Number.isFinite(thick)) {
          if (thick < vertBestThick[vi]) {
            vertBestThick[vi] = thick;
            const vo = vi * 3;
            colors[vo] = col[0];
            colors[vo + 1] = col[1];
            colors[vo + 2] = col[2];
          }
        } else if (vertBestThick[vi] === Infinity) {
          const vo = vi * 3;
          colors[vo] = col[0];
          colors[vo + 1] = col[1];
          colors[vo + 2] = col[2];
        }
      }
    } else {
      const base = t * 9;
      for (let k = 0; k < 3; k++) {
        const vo = base + k * 3;
        colors[vo] = col[0];
        colors[vo + 1] = col[1];
        colors[vo + 2] = col[2];
      }
    }
  }

  return {
    colors,
    triColors,
    thicknesses,
    triCount,
    sampledCount,
    thinTriCount,
    warnTriCount,
    okTriCount,
    minThicknessMm: hitCount > 0 ? minT : null,
    maxThicknessMm: hitCount > 0 ? maxT : null,
    avgThicknessMm: hitCount > 0 ? sumT / hitCount : null,
    minWallMm,
  };
}

// ==================== DFM Report Normalization Helpers ====================

const PROCESS_LABELS = Object.freeze({
  cnc: 'CNC',
  machined: 'CNC',
  mill: 'CNC',
  sheet: 'Sheet',
  sheetmetal: 'Sheet',
  'sheet metal': 'Sheet',
  fdm: 'FDM',
  fff: 'FDM',
  print: 'FDM',
  printed: 'FDM',
  turned: 'Turned',
  lathe: 'Turned',
  pcb: 'PCB',
  cots: 'COTS',
});

function normalizeSeverity(raw) {
  const s = String(raw || '').toLowerCase().trim();
  if (s === 'fail' || s === 'error' || s === 'red' || s === 'critical' || s === 'false') return 'fail';
  if (s === 'warn' || s === 'warning' || s === 'amber' || s === 'yellow') return 'warn';
  return 'pass';
}

function normalizeProcess(raw) {
  if (!raw) return null;
  const key = String(raw).toLowerCase().replace(/[_-]+/g, ' ').trim();
  return PROCESS_LABELS[key] || String(raw).trim();
}

function normalizeItem(item, defaultSeverity = 'warn') {
  if (typeof item === 'string') {
    return { label: item, value: '', severity: defaultSeverity };
  }
  if (!item || typeof item !== 'object') return null;
  const label = String(item.label || item.message || item.name || item.callout || item.spec || item.title || item.code || '').trim();
  const valueParts = [];
  if (item.value !== undefined && item.value !== null && item.value !== '') valueParts.push(String(item.value));
  if (item.detail && item.detail !== label) valueParts.push(String(item.detail));
  if (Number.isFinite(item.diameterMm)) valueParts.push(`Ø${Number(item.diameterMm).toFixed(2)} mm`);
  if (item.fit) valueParts.push(String(item.fit));
  if (item.tolerance && !valueParts.includes(String(item.tolerance))) valueParts.push(String(item.tolerance));
  if (item.bearing) valueParts.push(String(item.bearing));
  if (Number.isFinite(item.count) && item.count > 1) valueParts.push(`×${item.count}`);
  const sev = item.severity || item.status || (item.ok === false ? 'fail' : item.ok === true ? 'pass' : defaultSeverity);
  return {
    label: label || valueParts.shift() || 'Check',
    value: valueParts.join(' · '),
    severity: normalizeSeverity(sev),
  };
}

export function getDfmEntryForPart(dfmData, partName) {
  if (!dfmData || typeof dfmData !== 'object' || !partName) return null;
  let raw = null;
  if (dfmData.byPart && typeof dfmData.byPart === 'object') {
    raw = dfmData.byPart[partName] || null;
  } else if (Array.isArray(dfmData.parts)) {
    raw = dfmData.parts.find((p) => p && (p.part === partName || p.name === partName)) || null;
  } else if (dfmData.parts && typeof dfmData.parts === 'object') {
    raw = dfmData.parts[partName] || null;
  } else if (dfmData.part === partName || dfmData.name === partName) {
    raw = dfmData;
  }
  if (!raw || typeof raw !== 'object') return null;

  const process = normalizeProcess(raw.process || raw.manufacturingProcess || raw.kind);

  const cncWarnings = [];
  const cncSrc = raw.cncWarnings || raw.cnc?.warnings || (Array.isArray(raw.cnc) ? raw.cnc : null);
  if (Array.isArray(cncSrc)) {
    for (const w of cncSrc) {
      const n = normalizeItem(w, 'warn');
      if (n) cncWarnings.push(n);
    }
  } else if (raw.cnc && typeof raw.cnc === 'object') {
    if (Array.isArray(raw.cnc.concaveCornerRadii)) {
      for (const r of raw.cnc.concaveCornerRadii) {
        const n = normalizeItem(r, 'warn');
        if (n) cncWarnings.push(n);
      }
    }
    if (raw.cnc.pocketDepthRatio != null) {
      const ratio = Number(raw.cnc.pocketDepthRatio);
      const sev = Number.isFinite(ratio) ? (ratio > 6 ? 'fail' : ratio > 4 ? 'warn' : 'pass') : 'warn';
      cncWarnings.push({
        label: 'Pocket depth:dia',
        value: Number.isFinite(ratio) ? `${ratio.toFixed(1)}:1` : String(raw.cnc.pocketDepthRatio),
        severity: sev,
      });
    }
    if (raw.cnc.undercuts) {
      const u = raw.cnc.undercuts;
      cncWarnings.push({
        label: 'Setup undercuts',
        value: typeof u === 'number' ? `${u} detected` : String(u),
        severity: u === true || Number(u) > 0 ? 'warn' : 'pass',
      });
    }
  }

  const sheetChecks = [];
  const sheetSrc = raw.sheetChecks || raw.sheetMetal?.checks || raw.sheet?.checks
    || (Array.isArray(raw.sheetMetal) ? raw.sheetMetal : null)
    || (Array.isArray(raw.sheet) ? raw.sheet : null);
  if (Array.isArray(sheetSrc)) {
    for (const c of sheetSrc) {
      const n = normalizeItem(c, 'pass');
      if (n) sheetChecks.push(n);
    }
  }

  const bores = [];
  const boreSrc = raw.bores || raw.boreCallouts || raw.callouts || raw.holes || raw.fasteners;
  if (Array.isArray(boreSrc)) {
    for (const b of boreSrc) {
      const n = normalizeItem(b, 'pass');
      if (n) bores.push(n);
    }
  }

  const generalChecks = [];
  if (Array.isArray(raw.checks)) {
    for (const c of raw.checks) {
      const n = normalizeItem(c, 'pass');
      if (n) generalChecks.push(n);
    }
  }
  if (Array.isArray(raw.warnings) && !cncWarnings.length) {
    for (const w of raw.warnings) {
      const n = normalizeItem(w, 'warn');
      if (n) cncWarnings.push(n);
    }
  }

  // The report of /api/dfm: findings (failures and warnings) and the standard bores that were recognised
  for (const f of Array.isArray(raw.findings) ? raw.findings : []) {
    generalChecks.push({ label: f.message, value: '', severity: normalizeSeverity(f.severity) });
  }
  for (const f of raw.isoBores?.findings || []) {
    if (f.severity === 'info') bores.push({ label: f.message, value: '', severity: 'pass' });
  }

  const allItems = [...cncWarnings, ...sheetChecks, ...bores, ...generalChecks];
  let status = raw.status || raw.severity || null;
  if (!status) {
    if (allItems.some((i) => i.severity === 'fail')) status = 'fail';
    else if (allItems.some((i) => i.severity === 'warn')) status = 'warn';
    else status = 'pass';
  }

  return {
    process,
    status: normalizeSeverity(status),
    cncWarnings,
    sheetChecks,
    bores,
    generalChecks,
    summary: raw.summary && typeof raw.summary === 'object'
      ? `${raw.summary.fail || 0} failure(s), ${raw.summary.warn || 0} warning(s)`
      : raw.summary || null,
  };
}

// ==================== DOM & Overlay Helpers ====================

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function severityColors(sev) {
  if (sev === 'fail') return { fg: 'var(--error, #ef4444)', bg: 'var(--error-bg, rgba(239,68,68,0.12))' };
  if (sev === 'warn') return { fg: 'var(--warn, #f59e0b)', bg: 'var(--warn-bg, rgba(245,158,11,0.12))' };
  return { fg: 'var(--ok, #16a34a)', bg: 'var(--ok-bg, rgba(22,163,74,0.12))' };
}

function formatDims(dims) {
  if (!dims) return '—';
  return `${Number(dims.width).toFixed(1)} × ${Number(dims.depth).toFixed(1)} × ${Number(dims.height).toFixed(1)} mm`;
}

function resolveActiveSlice(plateInfo, preferredProfile) {
  if (!plateInfo) return { profile: null, supportPct: null, layers: null };
  const slices = plateInfo.slices || {};
  if (preferredProfile && slices[preferredProfile]) {
    return {
      profile: preferredProfile,
      supportPct: slices[preferredProfile].supportPct,
      layers: slices[preferredProfile].layers,
    };
  }
  const fallbackProfile = plateInfo.sliceProfile || (slices.full ? 'full' : (slices.neptune ? 'neptune' : null));
  if (fallbackProfile && slices[fallbackProfile]) {
    return {
      profile: fallbackProfile,
      supportPct: slices[fallbackProfile].supportPct,
      layers: slices[fallbackProfile].layers,
    };
  }
  return {
    profile: plateInfo.sliceProfile || null,
    supportPct: plateInfo.plateSupportPct ?? null,
    layers: plateInfo.plateLayers ?? null,
  };
}

function formatSupportSummary(entry, plateInfo, preferredProfile) {
  const active = resolveActiveSlice(plateInfo, preferredProfile);
  const supportPct = active.supportPct !== null ? active.supportPct : entry?.plateSupportPct;
  const layers = active.layers !== null ? active.layers : entry?.plateLayers;
  const profile = active.profile || entry?.sliceProfile;
  if (supportPct !== null && supportPct !== undefined && Number.isFinite(supportPct)) {
    const bits = [`${supportPct.toFixed(1)}%`];
    if (layers != null) bits.push(`${layers} layers`);
    if (profile) bits.push(profile);
    return bits.join(' · ');
  }
  return entry?.supports ? 'Enabled · unsliced' : 'None · unsliced';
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

function buildWallHeatmapOverlayMesh(geometry, minWallMm, clippingPlanes) {
  const result = computeWallHeatmapColors(geometry, { minWallMm, maxSamples: 2500 });
  if (result.triCount === 0) return { overlay: null, analysis: result };

  const src = geometry.index ? geometry.toNonIndexed() : geometry;
  const posAttr = src.getAttribute('position');
  if (!posAttr) {
    if (src !== geometry) src.dispose();
    return { overlay: null, analysis: result };
  }

  const posArr = posAttr.array;
  const outPos = new Float32Array(result.triCount * 9);
  const outNorm = new Float32Array(result.triCount * 9);
  const outCol = new Float32Array(result.triCount * 9);

  for (let t = 0; t < result.triCount; t++) {
    const off = t * 9;
    const ax = posArr[off], ay = posArr[off + 1], az = posArr[off + 2];
    const bx = posArr[off + 3], by = posArr[off + 4], bz = posArr[off + 5];
    const cx = posArr[off + 6], cy = posArr[off + 7], cz = posArr[off + 8];

    outPos[off] = ax; outPos[off + 1] = ay; outPos[off + 2] = az;
    outPos[off + 3] = bx; outPos[off + 4] = by; outPos[off + 5] = bz;
    outPos[off + 6] = cx; outPos[off + 7] = cy; outPos[off + 8] = cz;

    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
    const n = normalize3(
      e1y * e2z - e1z * e2y,
      e1z * e2x - e1x * e2z,
      e1x * e2y - e1y * e2x,
    ) || [0, 0, 1];

    const co = t * 3;
    const r = result.triColors[co], g = result.triColors[co + 1], b = result.triColors[co + 2];
    for (let k = 0; k < 3; k++) {
      const vo = off + k * 3;
      outNorm[vo] = n[0]; outNorm[vo + 1] = n[1]; outNorm[vo + 2] = n[2];
      outCol[vo] = r; outCol[vo + 1] = g; outCol[vo + 2] = b;
    }
  }

  if (src !== geometry) src.dispose();

  const overlayGeo = new BufferGeometry();
  overlayGeo.setAttribute('position', new BufferAttribute(outPos, 3));
  overlayGeo.setAttribute('normal', new BufferAttribute(outNorm, 3));
  overlayGeo.setAttribute('color', new BufferAttribute(outCol, 3));

  const overlayMat = new MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.56,
    metalness: 0.04,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -2,
    clippingPlanes: clippingPlanes || [],
  });

  const overlay = new Mesh(overlayGeo, overlayMat);
  overlay.name = 'printability_wall_heatmap_overlay';
  overlay.userData.isPrintabilityOverlay = true;
  overlay.renderOrder = 2;
  overlay.raycast = () => {};
  return { overlay, analysis: result };
}

function getGeometryNonIndexedArrays(geometry) {
  if (!geometry) return { positions: null, normals: null };
  if (!geometry.index) {
    const posAttr = geometry.getAttribute('position');
    const normAttr = geometry.getAttribute('normal');
    return {
      positions: posAttr ? posAttr.array : null,
      normals: normAttr ? normAttr.array : null,
      dispose: () => {},
    };
  }
  const nonIdx = geometry.toNonIndexed();
  const posAttr = nonIdx.getAttribute('position');
  const normAttr = nonIdx.getAttribute('normal');
  return {
    positions: posAttr ? posAttr.array : null,
    normals: normAttr ? normAttr.array : null,
    dispose: () => nonIdx.dispose(),
  };
}

// ==================== Controller ====================

export function createPrintabilityController(viewerApi, options = {}) {
  const cardEl = document.getElementById('insp-print-card');
  const probeHudEl = document.getElementById('wall-probe-hud');
  const probeReadoutEl = document.getElementById('wall-probe-readout');
  const probePinEl = document.getElementById('wall-probe-pin');
  const btnProbeClear = document.getElementById('btn-wall-probe-clear');
  const btnProbeExit = document.getElementById('btn-wall-probe-exit');

  let currentModelId = null;
  let printData = { available: false, byPart: {}, plates: {}, plateOrder: [], revision: 'empty' };
  let dfmData = null;
  let fetchSeq = 0;

  // Interactive printability settings
  let activeBedId = PRINTER_BEDS[options?.defaultBedId] ? options.defaultBedId : DEFAULT_PRINTER_BED_ID;
  let orientationOverride = 'Auto'; // 'Auto' | '+Z' | '-Z' | '+X' | '-X' | '+Y' | '-Y'
  let sliceProfileOverride = null;    // null | 'full' | 'neptune'
  let minWallMm = clampMinWall(options?.minWallMm ?? MIN_WALL_MM);

  // Overhang overlay state
  let overhangEnabled = false;
  let overhangPartId = null;
  let overhangOverlay = null;
  let overhangAnalysis = null;

  // Wall heatmap overlay state
  let heatmapEnabled = false;
  let heatmapPartId = null;
  let heatmapOverlay = null;
  let heatmapAnalysis = null;

  // Wall probe state
  let wallProbeMode = false;
  let probePartId = null;
  let probeMarkers = [];
  let activeProbe = null; // { partId, entryLocal: Vector3, result }

  function getLocalBedUpVectors() {
    return options?.localBedUpVectors || viewerApi?.localBedUpVectors || printData?.localBedUpVectors || null;
  }

  function getEntryForPart(rec) {
    if (!rec?.meta?.name || !printData?.available) return null;
    return printData.byPart?.[rec.meta.name] || null;
  }

  function getEffectiveBedFace(rec, entry) {
    if (orientationOverride && orientationOverride !== 'Auto') {
      return orientationOverride;
    }
    if (entry?.bedFace) return entry.bedFace;
    return 'Auto';
  }

  function getEffectiveUpVector(rec, entry) {
    const face = getEffectiveBedFace(rec, entry);
    if (face !== 'Auto') {
      return {
        bedFace: face,
        upVector: bedFaceToUpVector(face, rec?.meta?.name || '', {
          localBedUpVectors: getLocalBedUpVectors(),
        }),
      };
    }
    // Auto with no print.csv entry -> find best cardinal orientation
    const geom = rec?.mesh?.geometry;
    if (geom) {
      const { positions, normals, dispose } = getGeometryNonIndexedArrays(geom);
      try {
        if (positions) {
          const best = findBestBedFace(positions, normals);
          return { bedFace: best.bedFace, upVector: bedFaceToUpVector(best.bedFace) };
        }
      } finally {
        dispose();
      }
    }
    return { bedFace: '+Z', upVector: bedFaceToUpVector('+Z') };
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

  function clearHeatmapOverlay() {
    if (heatmapOverlay) {
      heatmapOverlay.parent?.remove(heatmapOverlay);
      heatmapOverlay.geometry?.dispose();
      heatmapOverlay.material?.dispose();
      heatmapOverlay = null;
    }
    heatmapPartId = null;
    heatmapAnalysis = null;
  }

  function applyOverhangForPart(rec) {
    clearOverhangOverlay();
    if (!overhangEnabled || !rec?.mesh?.geometry) return;
    const entry = getEntryForPart(rec);
    const { upVector } = getEffectiveUpVector(rec, entry);
    const clipPlanes = typeof viewerApi.getActiveClipPlanes === 'function'
      ? viewerApi.getActiveClipPlanes()
      : [];
    const { overlay, analysis } = buildOverhangOverlayMesh(rec.mesh.geometry, upVector, clipPlanes);
    overhangPartId = rec.id;
    overhangAnalysis = analysis;
    if (overlay) {
      rec.mesh.add(overlay);
      overhangOverlay = overlay;
    }
  }

  function applyHeatmapForPart(rec) {
    clearHeatmapOverlay();
    if (!heatmapEnabled || !rec?.mesh?.geometry) return;
    const clipPlanes = typeof viewerApi.getActiveClipPlanes === 'function'
      ? viewerApi.getActiveClipPlanes()
      : [];
    const { overlay, analysis } = buildWallHeatmapOverlayMesh(rec.mesh.geometry, minWallMm, clipPlanes);
    heatmapPartId = rec.id;
    heatmapAnalysis = analysis;
    if (overlay) {
      rec.mesh.add(overlay);
      heatmapOverlay = overlay;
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
    if (!rec) {
      if (overhangEnabled) {
        overhangEnabled = false;
        clearOverhangOverlay();
      } else if (!silent) {
        viewerApi.showToast('Select a part first');
      }
      renderPrintCard(null);
      return false;
    }
    overhangEnabled = !overhangEnabled;
    if (overhangEnabled) {
      if (heatmapEnabled) {
        heatmapEnabled = false;
        clearHeatmapOverlay();
      }
      applyOverhangForPart(rec);
      const entry = getEntryForPart(rec);
      const { bedFace } = getEffectiveUpVector(rec, entry);
      if (!silent && overhangAnalysis) {
        const flagged = overhangAnalysis.warnCount + overhangAnalysis.severeCount;
        viewerApi.showToast(
          flagged > 0
            ? `overhang view on (${bedFace}): ${overhangAnalysis.warnCount} amber, ${overhangAnalysis.severeCount} red faces`
            : `overhang view on (${bedFace}): no overhangs < 42°`,
        );
      }
    } else {
      clearOverhangOverlay();
      if (!silent) viewerApi.showToast('overhang view off');
    }
    renderPrintCard(rec);
    return overhangEnabled;
  }

  function toggleWallHeatmap({ silent = false } = {}) {
    const rec = viewerApi.getPrimarySelectedPart?.();
    if (!rec) {
      if (heatmapEnabled) {
        heatmapEnabled = false;
        clearHeatmapOverlay();
      } else if (!silent) {
        viewerApi.showToast('Select a part first');
      }
      renderPrintCard(null);
      return false;
    }
    heatmapEnabled = !heatmapEnabled;
    if (heatmapEnabled) {
      if (overhangEnabled) {
        overhangEnabled = false;
        clearOverhangOverlay();
      }
      applyHeatmapForPart(rec);
      if (!silent && heatmapAnalysis) {
        viewerApi.showToast(
          heatmapAnalysis.thinTriCount > 0
            ? `wall heatmap on: ${heatmapAnalysis.thinTriCount} thin faces (< ${minWallMm.toFixed(1)} mm)`
            : `wall heatmap on: no faces < ${minWallMm.toFixed(1)} mm`,
        );
      }
    } else {
      clearHeatmapOverlay();
      if (!silent) viewerApi.showToast('wall heatmap off');
    }
    renderPrintCard(rec);
    return heatmapEnabled;
  }

  function setMinWallMm(nextVal) {
    minWallMm = clampMinWall(nextVal);
    const primary = viewerApi.getPrimarySelectedPart?.() || null;
    if (heatmapEnabled && primary) {
      applyHeatmapForPart(primary);
    }
    renderPrintCard(primary);
  }

  function setActiveBed(bedId) {
    if (!PRINTER_BEDS[bedId]) return;
    activeBedId = bedId;
    renderPrintCard(viewerApi.getPrimarySelectedPart?.() || null);
  }

  function setOrientationOverride(nextFace) {
    if (!ORIENTATION_OPTIONS.includes(nextFace)) return;
    orientationOverride = nextFace;
    const primary = viewerApi.getPrimarySelectedPart?.() || null;
    if (overhangEnabled && primary) {
      applyOverhangForPart(primary);
    }
    renderPrintCard(primary);
  }

  function setDfmReport(nextDfm) {
    dfmData = nextDfm && typeof nextDfm === 'object' ? nextDfm : null;
    renderPrintCard(viewerApi.getPrimarySelectedPart?.() || null);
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

    const grid = buildTriangleGrid(geom);
    const result = probeWallThickness(
      posAttr.array,
      geom.index ? geom.index.array : null,
      localPoint,
      localNormal,
      { minWallMm, grid },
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
          ? `Wall: ${result.thicknessMm.toFixed(2)} mm · THIN (< ${minWallMm.toFixed(1)} mm)`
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
    if (heatmapOverlay?.material) {
      heatmapOverlay.material.clippingPlanes = activePlanes || [];
    }
  }

  function clearOverlays() {
    overhangEnabled = false;
    heatmapEnabled = false;
    clearOverhangOverlay();
    clearHeatmapOverlay();
    if (wallProbeMode) {
      setWallProbeMode(false, { silent: true });
    } else {
      clearWallProbeVisuals();
    }
  }

  function buildDfmSection(dfmEntry) {
    const sec = el('div', 'print-dfm-section');
    sec.style.cssText = 'margin-top:8px;padding-top:8px;border-top:1px solid var(--line, rgba(0,0,0,0.12));display:flex;flex-direction:column;gap:5px;';

    const head = el('div', 'print-card-head');
    head.append(el('span', 'print-card-title', 'DFM'));
    if (dfmEntry.process) {
      const pBadge = el('span', 'print-mat-badge', dfmEntry.process);
      pBadge.style.cssText = 'font-weight:700;letter-spacing:0.03em;';
      head.append(pBadge);
    }
    const sc = severityColors(dfmEntry.status);
    const sBadge = el('span', 'print-sup-badge', dfmEntry.status.toUpperCase());
    sBadge.style.cssText = `margin-left:auto;color:${sc.fg};background:${sc.bg};border:1px solid ${sc.fg};`;
    head.append(sBadge);
    sec.append(head);

    if (dfmEntry.summary) {
      const sum = el('div', 'print-v', dfmEntry.summary);
      sum.style.fontSize = '10.5px';
      sec.append(sum);
    }

    const renderGroup = (title, items) => {
      if (!items.length) return;
      const lbl = el('div', 'print-k', title);
      lbl.style.cssText = 'margin-top:3px;font-weight:600;text-transform:uppercase;letter-spacing:0.03em;';
      sec.append(lbl);
      const list = el('div', 'print-dfm-list');
      list.style.cssText = 'display:flex;flex-direction:column;gap:2px;';
      for (const item of items) {
        const ic = severityColors(item.severity);
        const row = el('div', 'print-dfm-row');
        row.style.cssText = `display:flex;justify-content:space-between;gap:6px;padding:2px 5px;border-radius:3px;font-size:10px;background:${ic.bg};border-left:2px solid ${ic.fg};color:var(--ink, inherit);`;
        const left = el('span', '', item.label);
        left.style.flex = '1';
        row.append(left);
        if (item.value) {
          const right = el('span', 'print-mono', item.value);
          right.style.cssText = `color:${ic.fg};font-weight:600;white-space:nowrap;`;
          row.append(right);
        }
        list.append(row);
      }
      sec.append(list);
    };

    renderGroup('CNC Warnings', dfmEntry.cncWarnings);
    renderGroup('Sheet Metal Checks', dfmEntry.sheetChecks);
    renderGroup('Bores & Fasteners', dfmEntry.bores);
    renderGroup('Checks', dfmEntry.generalChecks);

    return sec;
  }

  function renderPrintCard(primaryRec) {
    // Handle deselection cleanly.
    if (!primaryRec) {
      overhangEnabled = false;
      heatmapEnabled = false;
      clearOverhangOverlay();
      clearHeatmapOverlay();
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
    const dfmEntry = getDfmEntryForPart(dfmData, primaryRec.meta?.name);
    const plateInfo = entry ? (printData.plates?.[entry.plate] || null) : null;

    // Keep overlays attached to the currently inspected part.
    if (overhangEnabled && overhangPartId !== primaryRec.id) {
      applyOverhangForPart(primaryRec);
    }
    if (heatmapEnabled && heatmapPartId !== primaryRec.id) {
      applyHeatmapForPart(primaryRec);
    }

    if (!cardEl) return;
    cardEl.classList.remove('hidden');

    const frag = document.createDocumentFragment();
    const activeBed = PRINTER_BEDS[activeBedId] || PRINTER_BEDS[DEFAULT_PRINTER_BED_ID];
    const { bedFace: effectiveFace, upVector } = getEffectiveUpVector(primaryRec, entry);

    // Compute oriented part dims + bed fit against active printer bed
    const geom = primaryRec?.mesh?.geometry;
    let orientedDims = entry?.dims || { width: 0, depth: 0, height: 0 };
    let liveOh = overhangAnalysis;
    if (geom) {
      const { positions, normals, dispose } = getGeometryNonIndexedArrays(geom);
      try {
        if (positions) {
          orientedDims = computeOrientedDims(positions, upVector);
          if (!liveOh || overhangPartId !== primaryRec.id) {
            liveOh = classifyOverhangs(positions, normals, upVector);
          }
        }
      } finally {
        dispose();
      }
    }
    const partFit = checkBedFit(orientedDims, activeBed);

    // ---- Header ----
    const head = el('div', 'print-card-head');
    head.append(el('span', 'print-card-title', dfmEntry ? 'Print / DFM' : 'Print'));
    if (dfmEntry?.process) {
      head.append(el('span', 'print-mat-badge', dfmEntry.process));
    }
    if (entry?.material) {
      head.append(el('span', 'print-mat-badge', entry.material));
    }
    if (entry) {
      head.append(
        el(
          'span',
          `print-sup-badge ${entry.supports ? 'has-supports' : 'no-supports'}`,
          entry.supports ? 'supports' : 'support-free',
        ),
      );
    } else {
      const fitColors = severityColors(partFit.fits ? 'pass' : 'fail');
      const fitBadge = el('span', 'print-sup-badge', partFit.fits ? 'bed fit' : 'overflow');
      fitBadge.style.cssText = `margin-left:auto;color:${fitColors.fg};background:${fitColors.bg};border:1px solid ${fitColors.fg};`;
      head.append(fitBadge);
    }
    frag.append(head);

    // ---- print.csv Metadata Grid (when available) ----
    if (entry) {
      const volCm3 = entry.volume / 1000;
      const density = getMaterialDensity(entry.material);
      const massG = estimatePartMassGrams(entry.volume, entry.material);

      const grid = el('div', 'print-card-grid');
      const plateLabel = entry.bedMm ? `${entry.plate} (${entry.bedMm} mm)` : entry.plate;
      grid.append(
        el('div', 'print-k', 'Plate'),
        el('div', 'print-v print-mono', plateLabel),
        el('div', 'print-k', 'Material'),
        el('div', 'print-v', `${entry.material || '—'} (${density.toFixed(2)} g/cm³)`),
        el('div', 'print-k', 'Bed face'),
        el(
          'div',
          'print-v print-mono print-bedface',
          orientationOverride !== 'Auto' ? `${orientationOverride} (csv: ${entry.bedFace})` : (entry.bedFace || '—'),
        ),
        el('div', 'print-k', 'Print dims'),
        el('div', 'print-v print-mono', formatDims(entry.dims)),
        el('div', 'print-k', 'Vol / Mass'),
        el('div', 'print-v print-mono', `${volCm3.toFixed(2)} cm³ · ~${massG.toFixed(1)} g`),
        el('div', 'print-k', 'Support %'),
        el('div', 'print-v print-mono', formatSupportSummary(entry, plateInfo, sliceProfileOverride)),
      );
      frag.append(grid);

      // Slice profile toggle when both full & neptune exist
      const hasFull = Boolean(plateInfo?.slices?.full);
      const hasNeptune = Boolean(plateInfo?.slices?.neptune);
      if (hasFull && hasNeptune) {
        const activeProf = resolveActiveSlice(plateInfo, sliceProfileOverride).profile || 'full';
        const profRow = el('div', 'print-slice-toggle');
        profRow.style.cssText = 'display:flex;align-items:center;gap:4px;margin-top:4px;';
        profRow.append(el('span', 'print-k', 'Profile'));
        for (const prof of ['full', 'neptune']) {
          const btn = el('button', `mini-btn${activeProf === prof ? ' active' : ''}`, prof);
          btn.type = 'button';
          btn.style.cssText = 'flex:1;padding:1px 6px;font-size:10px;';
          btn.setAttribute('aria-pressed', String(activeProf === prof));
          btn.addEventListener('click', () => {
            sliceProfileOverride = prof;
            renderPrintCard(primaryRec);
          });
          profRow.append(btn);
        }
        frag.append(profRow);
      }

      // SV06.csv plate bed layout & minGap / overflow warnings
      if (plateInfo?.layout) {
        const layoutFit = checkBedFit(plateInfo.layout, activeBed);
        const layoutBox = el('div', 'print-layout-box');
        layoutBox.style.cssText = 'margin-top:6px;padding:5px 6px;border-radius:4px;background:var(--surface-alt, rgba(0,0,0,0.04));display:flex;flex-direction:column;gap:2px;';

        const lGrid = el('div', 'print-card-grid');
        lGrid.append(
          el('div', 'print-k', 'Layout'),
          el(
            'div',
            'print-v print-mono',
            `${layoutFit.count ?? plateInfo.partCount} parts · ${layoutFit.width.toFixed(1)}×${layoutFit.depth.toFixed(1)}×${layoutFit.height.toFixed(1)} mm`,
          ),
        );
        if (layoutFit.minX !== null) {
          lGrid.append(
            el('div', 'print-k', 'Bounds'),
            el(
              'div',
              'print-v print-mono',
              `X [${layoutFit.minX.toFixed(1)}..${layoutFit.maxX.toFixed(1)}] Y [${layoutFit.minY.toFixed(1)}..${layoutFit.maxY.toFixed(1)}]`,
            ),
          );
        }
        if (layoutFit.minGap !== null) {
          const gc = severityColors(layoutFit.gapSeverity || 'ok');
          const gapVal = el(
            'div',
            'print-v print-mono',
            `${layoutFit.minGap.toFixed(2)} mm${layoutFit.gapSeverity === 'fail' ? ' (critical)' : layoutFit.gapSeverity === 'warn' ? ' (tight)' : ''}`,
          );
          gapVal.style.cssText = `color:${gc.fg};font-weight:600;`;
          lGrid.append(el('div', 'print-k', 'Min gap'), gapVal);
        }
        layoutBox.append(lGrid);

        if (!layoutFit.fits) {
          const fc = severityColors('fail');
          const warnLine = el(
            'div',
            'print-mono',
            `Plate overflow on ${activeBed.label}: ${layoutFit.issues.filter((s) => !s.includes('spacing')).join('; ')}`,
          );
          warnLine.style.cssText = `font-size:9.5px;color:${fc.fg};margin-top:2px;`;
          layoutBox.append(warnLine);
        }
        frag.append(layoutBox);
      }
    }

    // ---- Interactive Printer Bed-Fit & Orientation Tester ----
    const testerBox = el('div', 'print-tester-box');
    testerBox.style.cssText = 'margin-top:6px;padding:6px;border-radius:4px;border:1px solid var(--line, rgba(0,0,0,0.12));display:flex;flex-direction:column;gap:4px;';

    const bedRow = el('div', '');
    bedRow.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:6px;';
    bedRow.append(el('span', 'print-k', 'Bed volume'));
    const bedSelect = el('select', 'mini-btn');
    bedSelect.style.cssText = 'font-family:var(--font-mono);font-size:10px;padding:1px 4px;';
    for (const bed of Object.values(PRINTER_BEDS)) {
      const opt = el('option', '', `${bed.label} mm`);
      opt.value = bed.id;
      if (bed.id === activeBedId) opt.selected = true;
      bedSelect.append(opt);
    }
    bedSelect.addEventListener('change', (ev) => setActiveBed(ev.target.value));
    bedRow.append(bedSelect);
    testerBox.append(bedRow);

    const oriRow = el('div', '');
    oriRow.style.cssText = 'display:flex;flex-wrap:wrap;gap:3px;align-items:center;';
    for (const face of ORIENTATION_OPTIONS) {
      const isAct = orientationOverride === face;
      const b = el('button', `mini-btn${isAct ? ' active' : ''}`, face);
      b.type = 'button';
      b.style.cssText = 'padding:1px 5px;font-size:9.5px;font-family:var(--font-mono);';
      b.setAttribute('aria-pressed', String(isAct));
      b.title = face === 'Auto' ? 'Use print.csv BedFace or lowest-overhang cardinal face' : `Orient ${face} face on bed`;
      b.addEventListener('click', () => setOrientationOverride(face));
      oriRow.append(b);
    }
    testerBox.append(oriRow);

    const fitColor = severityColors(partFit.fits ? 'pass' : 'fail');
    const fitLine = el(
      'div',
      'print-mono',
      `${formatDims(orientedDims)} · ${partFit.fits ? 'PASS' : 'FAIL'}${!partFit.fits && partFit.fitsRotatedXY ? ' (fits rotated 90°)' : ''}`,
    );
    fitLine.style.cssText = `font-size:9.5px;color:${fitColor.fg};font-weight:600;`;
    testerBox.append(fitLine);

    if (liveOh) {
      const ohLine = el(
        'div',
        'print-mono',
        `${effectiveFace}: <42° ${liveOh.warnAreaMm2.toFixed(0)} mm² (${liveOh.warnCount}) · <30° ${liveOh.severeAreaMm2.toFixed(0)} mm² (${liveOh.severeCount})`,
      );
      ohLine.style.cssText = 'font-size:9.5px;color:var(--muted, #5e5a52);';
      testerBox.append(ohLine);
    }
    frag.append(testerBox);

    // ---- Overhang Legend (when active) ----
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

    // ---- Wall Thickness Config & Heatmap Legend ----
    const wallRow = el('div', '');
    wallRow.style.cssText = 'display:flex;align-items:center;gap:4px;margin-top:6px;flex-wrap:wrap;';
    wallRow.append(el('span', 'print-k', 'Min wall'));
    const wallInput = el('input', 'mini-btn');
    wallInput.type = 'number';
    wallInput.step = '0.1';
    wallInput.min = '0.1';
    wallInput.max = '50';
    wallInput.value = String(minWallMm);
    wallInput.style.cssText = 'width:48px;font-family:var(--font-mono);font-size:10px;padding:1px 4px;';
    wallInput.addEventListener('change', (ev) => setMinWallMm(ev.target.value));
    wallRow.append(wallInput);
    for (const preset of WALL_PRESETS_MM) {
      const isAct = Math.abs(minWallMm - preset) < 1e-4;
      const pb = el('button', `mini-btn${isAct ? ' active' : ''}`, `${preset}`);
      pb.type = 'button';
      pb.style.cssText = 'padding:1px 4px;font-size:9.5px;font-family:var(--font-mono);';
      pb.addEventListener('click', () => setMinWallMm(preset));
      wallRow.append(pb);
    }
    frag.append(wallRow);

    if (heatmapEnabled && heatmapAnalysis) {
      const hmLegend = el('div', 'print-overhang-legend');
      const thinChip = el('span', 'print-oh-chip red');
      thinChip.append(
        el('span', 'print-oh-dot red'),
        document.createTextNode(`<${minWallMm.toFixed(1)}: ${heatmapAnalysis.thinTriCount}`),
      );
      const warnChip = el('span', 'print-oh-chip amber');
      warnChip.append(
        el('span', 'print-oh-dot amber'),
        document.createTextNode(`warn: ${heatmapAnalysis.warnTriCount}`),
      );
      const okText = heatmapAnalysis.minThicknessMm !== null
        ? `min ${heatmapAnalysis.minThicknessMm.toFixed(2)} / avg ${heatmapAnalysis.avgThicknessMm.toFixed(2)} mm`
        : 'no hits';
      hmLegend.append(thinChip, warnChip, el('span', 'print-k print-mono', okText));
      frag.append(hmLegend);
    }

    // ---- Action Buttons ----
    const actions = el('div', 'print-card-actions');
    actions.style.gridTemplateColumns = '1fr 1fr 1fr';

    const btnOverhang = el(
      'button',
      `mini-btn print-action-btn${overhangEnabled ? ' active' : ''}`,
      overhangEnabled ? 'Overhang: on' : 'Overhang',
    );
    btnOverhang.type = 'button';
    btnOverhang.setAttribute('aria-pressed', String(overhangEnabled));
    btnOverhang.title = 'Highlight print-orientation overhangs (<42° amber, <30° red; excludes bed plane)';
    btnOverhang.addEventListener('click', () => toggleOverhangView());

    const btnProbe = el(
      'button',
      `mini-btn print-action-btn${wallProbeMode ? ' active' : ''}`,
      wallProbeMode ? 'Probe: on' : 'Wall probe',
    );
    btnProbe.type = 'button';
    btnProbe.setAttribute('aria-pressed', String(wallProbeMode));
    btnProbe.title = `Click surface on selected part to measure local wall thickness (< ${minWallMm.toFixed(1)} mm flagged red)`;
    btnProbe.addEventListener('click', () => setWallProbeMode(!wallProbeMode));

    const btnHeatmap = el(
      'button',
      `mini-btn print-action-btn${heatmapEnabled ? ' active' : ''}`,
      heatmapEnabled ? 'Heatmap: on' : 'Wall heatmap',
    );
    btnHeatmap.type = 'button';
    btnHeatmap.setAttribute('aria-pressed', String(heatmapEnabled));
    btnHeatmap.title = `Color whole part by local wall thickness (< ${minWallMm.toFixed(1)} mm red)`;
    btnHeatmap.addEventListener('click', () => toggleWallHeatmap());

    actions.append(btnOverhang, btnProbe, btnHeatmap);
    frag.append(actions);

    if (entry) {
      const siblingCount = plateInfo?.parts?.length || 1;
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
    }

    // ---- Robotics Multi-Process DFM Section ----
    if (dfmEntry) {
      frag.append(buildDfmSection(dfmEntry));
    }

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
      if (primary) applyOverhangForPart(primary);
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
    dfmData = null;
    sliceProfileOverride = null;
    orientationOverride = 'Auto';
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
    if (heatmapPartId && (modified.has(heatmapPartId) || removed.has(heatmapPartId))) {
      const primary = viewerApi.getPrimarySelectedPart?.() || null;
      if (heatmapEnabled && primary && primary.id === heatmapPartId) {
        applyHeatmapForPart(primary);
        renderPrintCard(primary);
      } else {
        clearHeatmapOverlay();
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
        if (primary) applyOverhangForPart(primary);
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
          : 'Color selected part faces by overhang (<42° amber, <30° red)',
        category: 'Action',
        run: () => toggleOverhangView(),
      },
      {
        id: 'act:print:wall-probe',
        title: 'Print: wall probe',
        subtitle: wallProbeMode
          ? 'Exit wall thickness probe mode'
          : `Click surface on selected part to measure local wall thickness (<${minWallMm.toFixed(1)} mm red)`,
        category: 'Action',
        run: () => setWallProbeMode(!wallProbeMode),
      },
      {
        id: 'act:print:wall-heatmap',
        title: 'Print: toggle wall heatmap',
        subtitle: heatmapEnabled
          ? 'Hide whole-part wall thickness heatmap overlay'
          : `Color whole part by local wall thickness (<${minWallMm.toFixed(1)} mm red)`,
        category: 'Action',
        run: () => toggleWallHeatmap(),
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
    toggleWallHeatmap,
    isWallHeatmapEnabled: () => heatmapEnabled,
    setWallProbeMode,
    isWallProbeMode: () => wallProbeMode,
    setMinWallMm,
    getMinWallMm: () => minWallMm,
    setActiveBed,
    getActiveBed: () => PRINTER_BEDS[activeBedId],
    setOrientationOverride,
    getOrientationOverride: () => orientationOverride,
    setDfmReport,
    getDfmReport: () => dfmData,
    handleCanvasClick,
    updateHudPositions,
    syncClippingPlanes,
    clearOverlays,
    selectPlateSiblings,
    getPaletteActions,
    getData: () => printData,
  };
}

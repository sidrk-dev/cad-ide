// ECAD-MCAD envelope importer, lightweight KiCad .kicad_pcb S-expression scanner,
// and deterministic hole-fit, board-bow / unsupported-span, and keep-out verifier.
// Zero external dependencies; pure Node.js ESM (>=18).
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

const MAX_FILE_BYTES = 32_000_000;
const DEFAULT_MAX_POSITION_ERROR_MM = 0.15;
const DEFAULT_MAX_UNSUPPORTED_SPAN_MM = 85;
const DEFAULT_BOARD_THICKNESS_MM = 1.6;
const DEFAULT_CORNER_CENTRAL_PAD_MIN_SPAN_MM = 25;
const DEFAULT_MAX_BORE_GAP_MM = 50; // longest standoff between a board and the bore that holds its screw
const MAX_BORE_TO_HOLE_RATIO = 2; // a heat-set insert bore for M3 is about 1.4 times the board hole

const isAssemblyDir = (dir) => /^(mesh|meshes|assembly)$/i.test(path.basename(dir));

function round4(n) {
  if (!Number.isFinite(n)) return 0;
  const r = Math.round(n * 10000) / 10000;
  return Object.is(r, -0) ? 0 : r;
}

function isFiniteNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function toNum(v, fallback = NaN) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

function toVec3(v, fallback = [0, 0, 0]) {
  if (Array.isArray(v) && v.length >= 2) {
    return [toNum(v[0], fallback[0]), toNum(v[1], fallback[1]), toNum(v[2], fallback[2])];
  }
  if (v && typeof v === 'object') {
    return [
      toNum(v.x ?? v.xMm ?? v.dx, fallback[0]),
      toNum(v.y ?? v.yMm ?? v.dy, fallback[1]),
      toNum(v.z ?? v.zMm ?? v.dz, fallback[2]),
    ];
  }
  return [...fallback];
}

function toVec2(v, fallback = [0, 0]) {
  if (Array.isArray(v) && v.length >= 2) {
    return [toNum(v[0], fallback[0]), toNum(v[1], fallback[1])];
  }
  if (v && typeof v === 'object') {
    return [toNum(v.x ?? v.xMm ?? v.cx, fallback[0]), toNum(v.y ?? v.yMm ?? v.cy, fallback[1])];
  }
  return [...fallback];
}

// ZYX Euler rotation matrix: R = Rz(yaw) * Ry(pitch) * Rx(roll)
function eulerRpyToMatrix(rpyRad = [0, 0, 0]) {
  const [rx = 0, ry = 0, rz = 0] = rpyRad;
  const cx = Math.cos(rx), sx = Math.sin(rx);
  const cy = Math.cos(ry), sy = Math.sin(ry);
  const cz = Math.cos(rz), sz = Math.sin(rz);
  return [
    [cz * cy, cz * sy * sx - sz * cx, cz * sy * cx + sz * sx],
    [sz * cy, sz * sy * sx + cz * cx, sz * sy * cx - cz * sx],
    [-sy, cy * sx, cy * cx],
  ];
}

function matVec(m, v) {
  return [
    m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2],
    m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2],
    m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2],
  ];
}

function localToWorld(point, originMm, rotMat) {
  const r = matVec(rotMat, point);
  return [originMm[0] + r[0], originMm[1] + r[1], originMm[2] + r[2]];
}

function worldToLocal(point, originMm, rotMat) {
  const d = [point[0] - originMm[0], point[1] - originMm[1], point[2] - originMm[2]];
  // Transpose of orthogonal rotation matrix
  return [
    rotMat[0][0] * d[0] + rotMat[1][0] * d[1] + rotMat[2][0] * d[2],
    rotMat[0][1] * d[0] + rotMat[1][1] * d[1] + rotMat[2][1] * d[2],
    rotMat[0][2] * d[0] + rotMat[1][2] * d[1] + rotMat[2][2] * d[2],
  ];
}

function aabbFromPoints(points) {
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const [x, y, z] of points) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  return {
    min: [round4(minX), round4(minY), round4(minZ)],
    max: [round4(maxX), round4(maxY), round4(maxZ)],
  };
}

function localBoxCorners(minX, minY, minZ, maxX, maxY, maxZ) {
  return [
    [minX, minY, minZ],
    [maxX, minY, minZ],
    [minX, maxY, minZ],
    [maxX, maxY, minZ],
    [minX, minY, maxZ],
    [maxX, minY, maxZ],
    [minX, maxY, maxZ],
    [maxX, maxY, maxZ],
  ];
}

// Detect whether a 2D point loop approximates a circle; returns { cx, cy, diameterMm } or null.
function fitCircleFromPoints(points) {
  if (!Array.isArray(points) || points.length < 6) return null;
  const pts = [];
  for (const p of points) {
    const [x, y] = toVec2(p, [NaN, NaN]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    pts.push([x, y]);
  }
  // Drop duplicate closing point if present
  const first = pts[0];
  const last = pts[pts.length - 1];
  if (pts.length > 1 && Math.hypot(first[0] - last[0], first[1] - last[1]) < 1e-6) {
    pts.pop();
  }
  if (pts.length < 6) return null;

  let sx = 0, sy = 0;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const [x, y] of pts) {
    sx += x;
    sy += y;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const cx = sx / pts.length;
  const cy = sy / pts.length;

  let rSum = 0;
  let rMin = Infinity, rMax = -Infinity;
  for (const [x, y] of pts) {
    const r = Math.hypot(x - cx, y - cy);
    rSum += r;
    if (r < rMin) rMin = r;
    if (r > rMax) rMax = r;
  }
  const rMean = rSum / pts.length;
  if (!(rMean > 0.1)) return null;
  const relSpread = (rMax - rMin) / rMean;
  const boxW = maxX - minX;
  const boxH = maxY - minY;
  const aspectErr = Math.abs(boxW - boxH) / Math.max(boxW, boxH, 1e-9);
  if (relSpread <= 0.08 && aspectErr <= 0.08) {
    return {
      xMm: round4(cx),
      yMm: round4(cy),
      diameterMm: round4(2 * rMean),
      radiusMm: round4(rMean),
    };
  }
  return null;
}

function bboxOfPoints2D(points) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const p of points) {
    const [x, y] = toVec2(p, [NaN, NaN]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  if (!Number.isFinite(minX)) return null;
  return { minX, maxX, minY, maxY, widthMm: maxX - minX, heightMm: maxY - minY };
}

function extractWireCircle(wire, idx) {
  if (!wire) return null;

  // Direct circular descriptor object
  if (typeof wire === 'object' && !Array.isArray(wire)) {
    const circle = wire.circle && typeof wire.circle === 'object' ? wire.circle : null;
    const src = circle || wire;
    const type = String(wire.type || wire.kind || '').toLowerCase();
    const role = String(wire.role || wire.name || '').toLowerCase();
    const isExplicitOutline = role.includes('outline') || role.includes('edge') || wire.is_outline === true;
    if (isExplicitOutline) return null;

    const r = toNum(src.r ?? src.radius ?? src.radiusMm ?? src.radius_mm, NaN);
    const d = toNum(src.d ?? src.diameter ?? src.diameterMm ?? src.diameter_mm, NaN);
    const diameterMm = Number.isFinite(d) ? d : (Number.isFinite(r) ? r * 2 : NaN);

    if (Number.isFinite(diameterMm) && diameterMm > 0) {
      let xMm = NaN, yMm = NaN;
      if (Array.isArray(src.center)) {
        [xMm, yMm] = toVec2(src.center, [NaN, NaN]);
      } else {
        xMm = toNum(src.cx ?? src.x ?? src.xMm ?? src.x_mm, NaN);
        yMm = toNum(src.cy ?? src.y ?? src.yMm ?? src.y_mm, NaN);
      }
      if (Number.isFinite(xMm) && Number.isFinite(yMm)) {
        const keepout = toNum(src.keepoutDiameterMm ?? src.keepout_diameter_mm ?? src.keepout, NaN);
        return {
          id: String(wire.id || wire.name || `H${idx + 1}`),
          xMm: round4(xMm),
          yMm: round4(yMm),
          diameterMm: round4(diameterMm),
          ...(Number.isFinite(keepout) ? { keepoutDiameterMm: round4(keepout) } : {}),
        };
      }
    }

    // Arc/polyline container
    const pts = wire.points || wire.loop || wire.vertices || (type === 'loop' || type === 'polyline' ? wire.coords : null);
    if (Array.isArray(pts)) {
      const fitted = fitCircleFromPoints(pts);
      if (fitted) {
        return {
          id: String(wire.id || wire.name || `H${idx + 1}`),
          xMm: fitted.xMm,
          yMm: fitted.yMm,
          diameterMm: fitted.diameterMm,
        };
      }
    }
    return null;
  }

  // Raw polyline array [[x, y], ...]
  if (Array.isArray(wire)) {
    const fitted = fitCircleFromPoints(wire);
    if (fitted) {
      return {
        id: `H${idx + 1}`,
        xMm: fitted.xMm,
        yMm: fitted.yMm,
        diameterMm: fitted.diameterMm,
      };
    }
  }
  return null;
}

function normalizeHole(h, idx) {
  const xMm = toNum(h.xMm ?? h.x_mm ?? h.x ?? h.cx, NaN);
  const yMm = toNum(h.yMm ?? h.y_mm ?? h.y ?? h.cy, NaN);
  const d = toNum(h.diameterMm ?? h.diameter_mm ?? h.diameter ?? h.d ?? h.drillMm, NaN);
  const r = toNum(h.radiusMm ?? h.radius_mm ?? h.radius ?? h.r, NaN);
  const diameterMm = Number.isFinite(d) ? d : (Number.isFinite(r) ? r * 2 : NaN);
  if (!Number.isFinite(xMm) || !Number.isFinite(yMm)) {
    throw new Error(`Invalid mounting hole at index ${idx}: missing x/y coordinates`);
  }
  const keepout = toNum(h.keepoutDiameterMm ?? h.keepout_diameter_mm ?? h.keepout, NaN);
  return {
    id: String(h.id || h.name || `H${idx + 1}`),
    xMm: round4(xMm),
    yMm: round4(yMm),
    diameterMm: Number.isFinite(diameterMm) ? round4(diameterMm) : 0,
    ...(Number.isFinite(keepout) ? { keepoutDiameterMm: round4(keepout) } : {}),
  };
}

function normalizeConnector(c, idx) {
  if (!c || typeof c !== 'object') throw new Error(`Invalid connector at index ${idx}`);
  const xyzMm = toVec3(c.xyzMm ?? c.xyz ?? c.position ?? [c.xMm, c.yMm, c.zMm], [0, 0, 0]);
  const rawAxis = toVec3(c.unplugAxis ?? c.axis ?? [0, 0, 1], [0, 0, 1]);
  const len = Math.hypot(rawAxis[0], rawAxis[1], rawAxis[2]);
  const unplugAxis = len > 1e-9 ? [rawAxis[0] / len, rawAxis[1] / len, rawAxis[2] / len] : [0, 0, 1];
  const unplugClearanceMm = Math.max(0, toNum(c.unplugClearanceMm ?? c.clearanceMm ?? c.clearance, 0));
  const sizeMm = c.sizeMm ? toVec3(c.sizeMm, [0, 0, 0]) : null;
  return {
    id: String(c.id || c.name || `J${idx + 1}`),
    name: String(c.name || c.id || `Connector ${idx + 1}`),
    xyzMm: xyzMm.map(round4),
    unplugAxis: unplugAxis.map(round4),
    unplugClearanceMm: round4(unplugClearanceMm),
    ...(sizeMm ? { sizeMm: sizeMm.map(round4) } : {}),
  };
}

function normalizeThermalPad(p, idx) {
  if (!p || typeof p !== 'object') throw new Error(`Invalid thermal pad at index ${idx}`);
  const xyzMm = toVec3(p.xyzMm ?? p.xyz ?? p.position ?? [p.xMm, p.yMm, p.zMm], [0, 0, 0]);
  const rawSize = Array.isArray(p.sizeMm)
    ? [toNum(p.sizeMm[0], 0), toNum(p.sizeMm[1], 0), toNum(p.sizeMm[2], 0)]
    : [toNum(p.widthMm ?? p.dx, 0), toNum(p.heightMm ?? p.dy, 0), toNum(p.thicknessMm ?? p.dz, 0)];
  return {
    id: String(p.id || p.name || `TP${idx + 1}`),
    name: String(p.name || p.id || `Thermal pad ${idx + 1}`),
    xyzMm: xyzMm.map(round4),
    sizeMm: rawSize.map(round4),
    targetPart: p.targetPart ? String(p.targetPart) : null,
    maxGapMm: isFiniteNum(p.maxGapMm) ? round4(p.maxGapMm) : null,
  };
}

function inferPartsMaxHeight(parts, fieldNames) {
  if (!Array.isArray(parts)) return 0;
  let maxH = 0;
  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    for (const f of fieldNames) {
      const v = toNum(part[f], NaN);
      if (Number.isFinite(v) && Math.abs(v) > maxH) maxH = Math.abs(v);
    }
  }
  return maxH;
}

function inferBoardBoundsFromPcbAndWires(pcb, wires) {
  let minX = NaN, maxX = NaN, minY = NaN, maxY = NaN;
  let widthMm = NaN, heightMm = NaN, thicknessMm = NaN;
  let originMm = [0, 0, 0];
  let hasExplicitBounds = false;

  if (pcb && typeof pcb === 'object') {
    thicknessMm = toNum(pcb.thicknessMm ?? pcb.thickness_mm ?? pcb.thickness ?? pcb.dz, NaN);
    if (Array.isArray(pcb.sizeMm) && pcb.sizeMm.length >= 2) {
      widthMm = toNum(pcb.sizeMm[0], NaN);
      heightMm = toNum(pcb.sizeMm[1], NaN);
      if (!Number.isFinite(thicknessMm) && pcb.sizeMm.length >= 3) {
        thicknessMm = toNum(pcb.sizeMm[2], NaN);
      }
    }
    if (!Number.isFinite(widthMm)) widthMm = toNum(pcb.widthMm ?? pcb.width_mm ?? pcb.width ?? pcb.dx ?? pcb.w, NaN);
    if (!Number.isFinite(heightMm)) heightMm = toNum(pcb.heightMm ?? pcb.height_mm ?? pcb.height ?? pcb.dy ?? pcb.h, NaN);

    const xMin = toNum(pcb.x_min ?? pcb.xmin ?? pcb.minX ?? pcb.min_x, NaN);
    const xMax = toNum(pcb.x_max ?? pcb.xmax ?? pcb.maxX ?? pcb.max_x, NaN);
    const yMin = toNum(pcb.y_min ?? pcb.ymin ?? pcb.minY ?? pcb.min_y, NaN);
    const yMax = toNum(pcb.y_max ?? pcb.ymax ?? pcb.maxY ?? pcb.max_y, NaN);
    if (Number.isFinite(xMin) && Number.isFinite(xMax) && Number.isFinite(yMin) && Number.isFinite(yMax)) {
      minX = xMin; maxX = xMax; minY = yMin; maxY = yMax;
      widthMm = maxX - minX;
      heightMm = maxY - minY;
      hasExplicitBounds = true;
    } else if (pcb.bbox && pcb.bbox.min && pcb.bbox.max) {
      minX = toNum(pcb.bbox.min[0], NaN);
      maxX = toNum(pcb.bbox.max[0], NaN);
      minY = toNum(pcb.bbox.min[1], NaN);
      maxY = toNum(pcb.bbox.max[1], NaN);
      if (Number.isFinite(minX) && Number.isFinite(maxX) && Number.isFinite(minY) && Number.isFinite(maxY)) {
        widthMm = maxX - minX;
        heightMm = maxY - minY;
        hasExplicitBounds = true;
      }
    } else if (Array.isArray(pcb.outline) && pcb.outline.length >= 3) {
      const bb = bboxOfPoints2D(pcb.outline);
      if (bb) {
        ({ minX, maxX, minY, maxY, widthMm, heightMm } = bb);
        hasExplicitBounds = true;
      }
    }

    if (pcb.originMm || pcb.origin) {
      originMm = toVec3(pcb.originMm ?? pcb.origin, [0, 0, 0]);
    }
  }

  // Fallback: derive outline bbox from largest non-circular wire polygon
  if (!Number.isFinite(widthMm) || !Number.isFinite(heightMm)) {
    let bestArea = 0;
    let bestBb = null;
    for (const w of Array.isArray(wires) ? wires : []) {
      const pts = Array.isArray(w) ? w : (w?.points || w?.loop || w?.vertices || null);
      if (!Array.isArray(pts) || pts.length < 3) continue;
      if (fitCircleFromPoints(pts)) continue;
      const bb = bboxOfPoints2D(pts);
      if (bb && bb.widthMm * bb.heightMm > bestArea) {
        bestArea = bb.widthMm * bb.heightMm;
        bestBb = bb;
      }
    }
    if (bestBb) {
      ({ minX, maxX, minY, maxY, widthMm, heightMm } = bestBb);
      hasExplicitBounds = true;
    }
  }

  if (!Number.isFinite(widthMm)) widthMm = 0;
  if (!Number.isFinite(heightMm)) heightMm = 0;
  if (!Number.isFinite(thicknessMm)) thicknessMm = DEFAULT_BOARD_THICKNESS_MM;

  const boundsMm = hasExplicitBounds
    ? {
        minX: round4(minX),
        maxX: round4(maxX),
        minY: round4(minY),
        maxY: round4(maxY),
        centerX: round4((minX + maxX) / 2),
        centerY: round4((minY + maxY) / 2),
      }
    : null;

  return {
    sizeMm: [round4(widthMm), round4(heightMm), round4(thicknessMm)],
    originMm: originMm.map(round4),
    boundsMm,
  };
}

// Without a 3D position the height of the board is unknown, and only its hole pattern can be checked.
const hasPosition = (originMm) => Number.isFinite(toVec3(originMm, [NaN, NaN, NaN])[2]);

function normalizeGenericBoard(raw, idx) {
  if (!raw || typeof raw !== 'object') throw new Error(`Invalid board entry at index ${idx}`);
  const sizeMm = toVec3(raw.sizeMm, [0, 0, DEFAULT_BOARD_THICKNESS_MM]);
  const originMm = toVec3(raw.originMm, [0, 0, 0]);
  const rpyRad = raw.rpyRad ? toVec3(raw.rpyRad, [0, 0, 0]) : [0, 0, 0];
  const mountingHoles = Array.isArray(raw.mountingHoles)
    ? raw.mountingHoles.map((h, i) => normalizeHole(h, i))
    : [];
  const connectors = Array.isArray(raw.connectors)
    ? raw.connectors.map((c, i) => normalizeConnector(c, i))
    : [];
  const thermalPads = Array.isArray(raw.thermalPads)
    ? raw.thermalPads.map((p, i) => normalizeThermalPad(p, i))
    : [];

  let boundsMm = null;
  if (raw.boundsMm && isFiniteNum(raw.boundsMm.minX)) {
    const b = raw.boundsMm;
    boundsMm = {
      minX: round4(b.minX),
      maxX: round4(b.maxX),
      minY: round4(b.minY),
      maxY: round4(b.maxY),
      centerX: round4((b.minX + b.maxX) / 2),
      centerY: round4((b.minY + b.maxY) / 2),
    };
  }

  return {
    id: String(raw.id || raw.name || `board-${idx + 1}`),
    name: String(raw.name || raw.id || `Board ${idx + 1}`),
    sizeMm: sizeMm.map(round4),
    originMm: originMm.map(round4),
    rpyRad, // not rounded: 1e-4 rad is 0.03 mm at the end of a 300 mm board
    placed: raw.placed ?? hasPosition(raw.originMm),
    topHeightMm: Math.max(0, round4(toNum(raw.topHeightMm ?? raw.top_max_height, 0))),
    bottomHeightMm: Math.max(0, round4(toNum(raw.bottomHeightMm ?? raw.bottom_max_depth, 0))),
    mountingHoles,
    connectors,
    thermalPads,
    topParts: Array.isArray(raw.topParts ?? raw.top_parts) ? (raw.topParts ?? raw.top_parts) : [],
    bottomParts: Array.isArray(raw.bottomParts ?? raw.bottom_parts) ? (raw.bottomParts ?? raw.bottom_parts) : [],
    boundsMm,
  };
}

/**
 * Parse either a `md80_v3_mech.json`-style mechanical envelope OR a generic
 * `ecad.json` board-placement specification into a normalized envelope.
 */
export function parseMechanicalEnvelopeJson(input) {
  const obj = typeof input === 'string' ? JSON.parse(input) : input;
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('ECAD envelope JSON must be an object');
  }

  // Already normalized
  if (obj.schema === 'ecad-envelope/v1' && Array.isArray(obj.boards)) {
    return {
      schema: 'ecad-envelope/v1',
      sourceFormat: obj.sourceFormat || 'ecad-json',
      boards: obj.boards.map((b, i) => normalizeGenericBoard(b, i)),
      ...(obj.options ? { options: obj.options } : {}),
    };
  }

  // Generic ecad.json format: { boards: [...] }
  if (Array.isArray(obj.boards)) {
    return {
      schema: 'ecad-envelope/v1',
      sourceFormat: 'ecad-json',
      boards: obj.boards.map((b, i) => normalizeGenericBoard(b, i)),
      ...(obj.options ? { options: obj.options } : {}),
    };
  }

  // md80_v3_mech.json style: { pcb, wires[], top_max_height, bottom_max_depth, top_parts, bottom_parts }
  const looksLikeMechEnvelope =
    obj.pcb !== undefined ||
    Array.isArray(obj.wires) ||
    obj.top_max_height !== undefined ||
    obj.bottom_max_depth !== undefined ||
    obj.top_parts !== undefined ||
    obj.bottom_parts !== undefined;

  if (!looksLikeMechEnvelope) {
    throw new Error('Unrecognized ECAD specification: expected `boards[]` or mechanical envelope (`pcb`/`wires[]`)');
  }

  const wires = Array.isArray(obj.wires) ? obj.wires : [];
  const { sizeMm, originMm, boundsMm } = inferBoardBoundsFromPcbAndWires(obj.pcb, wires);
  const rpyRad = obj.pcb?.rpyRad ? toVec3(obj.pcb.rpyRad, [0, 0, 0]) : [0, 0, 0];

  const mountingHoles = [];
  if (Array.isArray(obj.mountingHoles)) {
    for (let i = 0; i < obj.mountingHoles.length; i++) {
      mountingHoles.push(normalizeHole(obj.mountingHoles[i], i));
    }
  } else if (Array.isArray(obj.mounting_holes)) {
    for (let i = 0; i < obj.mounting_holes.length; i++) {
      mountingHoles.push(normalizeHole(obj.mounting_holes[i], i));
    }
  } else {
    for (let i = 0; i < wires.length; i++) {
      const hole = extractWireCircle(wires[i], mountingHoles.length);
      if (hole) mountingHoles.push(hole);
    }
  }

  const topParts = Array.isArray(obj.top_parts) ? obj.top_parts : [];
  const bottomParts = Array.isArray(obj.bottom_parts) ? obj.bottom_parts : [];

  const topHeightRaw = toNum(obj.top_max_height ?? obj.topHeightMm, NaN);
  const bottomHeightRaw = toNum(obj.bottom_max_depth ?? obj.bottomHeightMm, NaN);
  const topHeightMm = Number.isFinite(topHeightRaw)
    ? Math.abs(topHeightRaw)
    : inferPartsMaxHeight(topParts, ['height', 'height_mm', 'heightMm', 'max_height', 'z_max']);
  const bottomHeightMm = Number.isFinite(bottomHeightRaw)
    ? Math.abs(bottomHeightRaw)
    : inferPartsMaxHeight(bottomParts, ['depth', 'depth_mm', 'depthMm', 'height', 'heightMm', 'max_depth', 'z_min']);

  const connectors = Array.isArray(obj.connectors)
    ? obj.connectors.map((c, i) => normalizeConnector(c, i))
    : [];
  const thermalPads = Array.isArray(obj.thermalPads ?? obj.thermal_pads)
    ? (obj.thermalPads ?? obj.thermal_pads).map((p, i) => normalizeThermalPad(p, i))
    : [];

  const boardName = String(obj.name || obj.pcb?.name || obj.id || 'PCB');
  const boardId = String(obj.id || obj.pcb?.id || boardName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'pcb-1');

  return {
    schema: 'ecad-envelope/v1',
    sourceFormat: 'mechanical-envelope',
    boards: [
      {
        id: boardId,
        name: boardName,
        sizeMm,
        originMm,
        rpyRad,
        placed: hasPosition(obj.pcb?.originMm ?? obj.pcb?.origin),
        topHeightMm: round4(topHeightMm),
        bottomHeightMm: round4(bottomHeightMm),
        mountingHoles,
        connectors,
        thermalPads,
        topParts,
        bottomParts,
        boundsMm,
      },
    ],
  };
}

// ---------- Lightweight zero-dep KiCad S-expression parser ----------

function parseSExpr(text) {
  const root = [];
  const stack = [root];
  const n = text.length;
  let i = 0;

  while (i < n) {
    const ch = text[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i++;
      continue;
    }
    if (ch === ';') {
      while (i < n && text[i] !== '\n') i++;
      continue;
    }
    if (ch === '(') {
      const node = [];
      stack[stack.length - 1].push(node);
      stack.push(node);
      i++;
      continue;
    }
    if (ch === ')') {
      if (stack.length > 1) stack.pop();
      i++;
      continue;
    }
    if (ch === '"') {
      let s = '';
      i++;
      while (i < n && text[i] !== '"') {
        if (text[i] === '\\' && i + 1 < n) {
          const next = text[i + 1];
          if (next === 'n') s += '\n';
          else if (next === 'r') s += '\r';
          else if (next === 't') s += '\t';
          else s += next;
          i += 2;
        } else {
          s += text[i];
          i++;
        }
      }
      if (i < n && text[i] === '"') i++;
      stack[stack.length - 1].push(s);
      continue;
    }
    let atom = '';
    while (i < n) {
      const c = text[i];
      if (c === ' ' || c === '\t' || c === '\r' || c === '\n' || c === '(' || c === ')' || c === '"') break;
      atom += c;
      i++;
    }
    if (atom) stack[stack.length - 1].push(atom);
  }
  return root;
}

function findChild(node, tag) {
  if (!Array.isArray(node)) return null;
  for (let i = 1; i < node.length; i++) {
    if (Array.isArray(node[i]) && node[i][0] === tag) return node[i];
  }
  return null;
}

function findChildren(node, tag) {
  const out = [];
  if (!Array.isArray(node)) return out;
  for (let i = 1; i < node.length; i++) {
    if (Array.isArray(node[i]) && node[i][0] === tag) out.push(node[i]);
  }
  return out;
}

function expandArcPoints(start, mid, end) {
  const [x1, y1] = start;
  const [x2, y2] = mid;
  const [x3, y3] = end;
  const pts = [start, mid, end];
  const d = 2 * (x1 * (y2 - y3) + x2 * (y3 - y1) + x3 * (y1 - y2));
  if (Math.abs(d) < 1e-9) return pts;
  const ux = ((x1 * x1 + y1 * y1) * (y2 - y3) + (x2 * x2 + y2 * y2) * (y3 - y1) + (x3 * x3 + y3 * y3) * (y1 - y2)) / d;
  const uy = ((x1 * x1 + y1 * y1) * (x3 - x2) + (x2 * x2 + y2 * y2) * (x1 - x3) + (x3 * x3 + y3 * y3) * (x2 - x1)) / d;
  const r = Math.hypot(x1 - ux, y1 - uy);
  const a1 = Math.atan2(y1 - uy, x1 - ux);
  const a2 = Math.atan2(y2 - uy, x2 - ux);
  const a3 = Math.atan2(y3 - uy, x3 - ux);

  const normAngle = (a) => ((a % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
  const ccwSpan = (from, to) => normAngle(to - from);
  const sweepCcw = ccwSpan(a1, a3);
  const midCcw = ccwSpan(a1, a2);
  const sweep = midCcw <= sweepCcw ? sweepCcw : sweepCcw - 2 * Math.PI;
  const steps = 16;
  for (let s = 1; s < steps; s++) {
    const a = a1 + (sweep * s) / steps;
    pts.push([ux + r * Math.cos(a), uy + r * Math.sin(a)]);
  }
  return pts;
}

// KiCad .kicad_pcb uses Y-down coordinates with CCW-positive footprint angle.
function transformKicadFootprintPoint(px, py, fx, fy, rotDeg) {
  const rad = (rotDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [fx + px * c + py * s, fy - px * s + py * c];
}

function getFootprintReference(fpNode) {
  for (const prop of findChildren(fpNode, 'property')) {
    if (prop[1] === 'Reference' && typeof prop[2] === 'string') return prop[2];
  }
  for (const txt of findChildren(fpNode, 'fp_text')) {
    if (txt[1] === 'reference' && typeof txt[2] === 'string') return txt[2];
  }
  return '';
}

/**
 * Lightweight zero-dep S-expression scanner extracting Edge.Cuts bounding box
 * and NPTH / MountingHole pad `(at x y)` + `(drill d)` coordinates from `.kicad_pcb`.
 */
export function parseKicadPcbOutlineAndHoles(kicadPcbText) {
  if (typeof kicadPcbText !== 'string' || !kicadPcbText.trim()) {
    throw new Error('KiCad PCB text must be a non-empty string');
  }

  const ast = parseSExpr(kicadPcbText);
  const board = ast.find((n) => Array.isArray(n) && n[0] === 'kicad_pcb');
  if (!board) {
    throw new Error('Invalid .kicad_pcb file: missing (kicad_pcb ...) root node');
  }

  // Board thickness
  const general = findChild(board, 'general');
  const thicknessNode = general ? findChild(general, 'thickness') : null;
  const parsedThickness = thicknessNode ? toNum(thicknessNode[1], NaN) : NaN;
  const thicknessExplicit = Number.isFinite(parsedThickness);
  const thicknessMm = thicknessExplicit ? round4(parsedThickness) : DEFAULT_BOARD_THICKNESS_MM;

  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  let primitiveCount = 0;

  const includePt = (x, y) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  };

  const scanEdgeCuts = (parentNode, prefix, transformFn) => {
    for (const child of parentNode) {
      if (!Array.isArray(child)) continue;
      const tag = child[0];
      if (tag !== `${prefix}_line` && tag !== `${prefix}_rect` && tag !== `${prefix}_arc` && tag !== `${prefix}_circle` && tag !== `${prefix}_poly`) {
        continue;
      }
      const layerNode = findChild(child, 'layer');
      const layer = layerNode ? String(layerNode[1]) : '';
      if (layer !== 'Edge.Cuts') continue;

      primitiveCount++;
      if (tag === `${prefix}_line` || tag === `${prefix}_rect`) {
        const s = findChild(child, 'start');
        const e = findChild(child, 'end');
        if (s) { const [x, y] = transformFn(toNum(s[1]), toNum(s[2])); includePt(x, y); }
        if (e) { const [x, y] = transformFn(toNum(e[1]), toNum(e[2])); includePt(x, y); }
      } else if (tag === `${prefix}_arc`) {
        const s = findChild(child, 'start');
        const m = findChild(child, 'mid');
        const e = findChild(child, 'end');
        if (s && m && e) {
          const pts = expandArcPoints(
            [toNum(s[1]), toNum(s[2])],
            [toNum(m[1]), toNum(m[2])],
            [toNum(e[1]), toNum(e[2])],
          );
          for (const [px, py] of pts) {
            const [x, y] = transformFn(px, py);
            includePt(x, y);
          }
        } else {
          if (s) { const [x, y] = transformFn(toNum(s[1]), toNum(s[2])); includePt(x, y); }
          if (e) { const [x, y] = transformFn(toNum(e[1]), toNum(e[2])); includePt(x, y); }
        }
      } else if (tag === `${prefix}_circle`) {
        const c = findChild(child, 'center');
        const e = findChild(child, 'end');
        if (c && e) {
          const cx = toNum(c[1]), cy = toNum(c[2]);
          const r = Math.hypot(toNum(e[1]) - cx, toNum(e[2]) - cy);
          for (const [px, py] of [[cx - r, cy], [cx + r, cy], [cx, cy - r], [cx, cy + r]]) {
            const [x, y] = transformFn(px, py);
            includePt(x, y);
          }
        }
      } else if (tag === `${prefix}_poly`) {
        const ptsNode = findChild(child, 'pts');
        if (ptsNode) {
          for (const xy of findChildren(ptsNode, 'xy')) {
            const [x, y] = transformFn(toNum(xy[1]), toNum(xy[2]));
            includePt(x, y);
          }
        }
      }
    }
  };

  scanEdgeCuts(board, 'gr', (x, y) => [x, y]);

  const mountingHoles = [];
  const footprints = [...findChildren(board, 'footprint'), ...findChildren(board, 'module')];
  for (const fp of footprints) {
    const libId = typeof fp[1] === 'string' ? fp[1] : '';
    const ref = getFootprintReference(fp);
    const atNode = findChild(fp, 'at');
    const fx = atNode ? toNum(atNode[1], 0) : 0;
    const fy = atNode ? toNum(atNode[2], 0) : 0;
    const fRot = atNode && atNode[3] !== undefined ? toNum(atNode[3], 0) : 0;

    // Include any Edge.Cuts graphics inside footprint
    scanEdgeCuts(fp, 'fp', (px, py) => transformKicadFootprintPoint(px, py, fx, fy, fRot));

    const pads = findChildren(fp, 'pad');
    // Unplated holes next to normal pads locate a connector or sensor; no screw goes through them.
    const isMountingFp = /mounting.?hole|npth/i.test(libId) || /^(H|MH)\d+$/i.test(ref)
      || (pads.length > 0 && pads.every((pad) => String(pad[2]).toLowerCase() === 'np_thru_hole'));

    for (const pad of pads) {
      const padNum = String(pad[1] ?? '');
      const padType = String(pad[2] ?? '').toLowerCase();
      const isNpth = padType === 'np_thru_hole';
      const isMhPad = isNpth || (isMountingFp && padType === 'thru_hole');
      if (!isMhPad) continue;

      const padAt = findChild(pad, 'at');
      const px = padAt ? toNum(padAt[1], 0) : 0;
      const py = padAt ? toNum(padAt[2], 0) : 0;
      const [wx, wy] = transformKicadFootprintPoint(px, py, fx, fy, fRot);

      const drillNode = findChild(pad, 'drill');
      let drillMm = 0;
      let drillSizeMm = null;
      if (drillNode) {
        if (drillNode[1] === 'oval') {
          const dx = toNum(drillNode[2], 0);
          const dy = toNum(drillNode[3], dx);
          drillMm = Math.min(dx, dy);
          drillSizeMm = [round4(dx), round4(dy)];
        } else {
          drillMm = toNum(drillNode[1], 0);
          drillSizeMm = [round4(drillMm), round4(drillMm)];
        }
      }

      const sizeNode = findChild(pad, 'size');
      const sizeMm = sizeNode ? [round4(toNum(sizeNode[1], 0)), round4(toNum(sizeNode[2], 0))] : null;

      const idBase = ref || libId || `H${mountingHoles.length + 1}`;
      const holeId = padNum && padNum !== '""' ? `${idBase}:${padNum}` : idBase;

      mountingHoles.push({
        id: holeId,
        reference: ref || null,
        footprint: libId || null,
        padNumber: padNum || null,
        padType,
        xMm: round4(wx),
        yMm: round4(wy),
        diameterMm: round4(drillMm),
        drillMm: round4(drillMm),
        ...(drillSizeMm ? { drillSizeMm } : {}),
        ...(sizeMm ? { sizeMm } : {}),
        isMountingHole: isMountingFp,
      });
    }
  }

  const hasOutline = Number.isFinite(minX) && Number.isFinite(maxX) && Number.isFinite(minY) && Number.isFinite(maxY);
  const outline = hasOutline
    ? {
        minX: round4(minX),
        maxX: round4(maxX),
        minY: round4(minY),
        maxY: round4(maxY),
        widthMm: round4(maxX - minX),
        heightMm: round4(maxY - minY),
        centerMm: [round4((minX + maxX) / 2), round4((minY + maxY) / 2)],
        primitiveCount,
      }
    : null;

  return {
    outline,
    thicknessMm,
    thicknessExplicit,
    sizeMm: outline ? [outline.widthMm, outline.heightMm, thicknessMm] : [0, 0, thicknessMm],
    mountingHoles,
  };
}

/**
 * Turn parsed .kicad_pcb geometry into a board that verifyEcadMcad() can place. KiCad's Y axis
 * points down; mechanical CAD, and KiCad's own STEP export, use Y up, so Y changes sign.
 * `placement` ({ originMm, rpyRad }) moves the KiCad page origin, at mid-thickness of the board,
 * into the assembly.
 */
export function kicadSpecToBoard(spec, name = 'kicad_pcb', placement = {}) {
  const o = spec?.outline;
  return {
    name,
    sizeMm: spec?.sizeMm || [0, 0, DEFAULT_BOARD_THICKNESS_MM],
    ...(placement?.originMm ? { originMm: placement.originMm } : {}),
    ...(placement?.rpyRad ? { rpyRad: placement.rpyRad } : {}),
    ...(o ? { boundsMm: { minX: o.minX, maxX: o.maxX, minY: -o.maxY, maxY: -o.minY } } : {}),
    mountingHoles: (spec?.mountingHoles || []).filter((h) => h.isMountingHole !== false).map((h) => ({ ...h, yMm: -h.yMm })),
  };
}

// ---------- Verification engine ----------

function flattenMechanicalBores(mechanicalBoresByPart) {
  const bores = [];
  if (!mechanicalBoresByPart) return bores;

  const pushBore = (partName, b, idx) => {
    if (!b || typeof b !== 'object') return;
    const xyz = b.xyzMm
      ? toVec3(b.xyzMm, [NaN, NaN, 0])
      : [toNum(b.xMm ?? b.x_mm ?? b.x, NaN), toNum(b.yMm ?? b.y_mm ?? b.y, NaN), toNum(b.zMm ?? b.z_mm ?? b.z, 0)];
    if (!Number.isFinite(xyz[0]) || !Number.isFinite(xyz[1])) return;
    const d = toNum(b.diameterMm ?? b.diameter_mm ?? b.diameter ?? b.d, NaN);
    bores.push({
      part: String(partName || b.part || 'unknown'),
      id: String(b.id || b.name || `${partName || 'bore'}-${idx + 1}`),
      xyzMm: xyz,
      xMm: xyz[0],
      yMm: xyz[1],
      zMm: Number.isFinite(xyz[2]) ? xyz[2] : 0,
      hasHeight: (b.xyzMm?.length ?? 0) >= 3 || [b.zMm, b.z_mm, b.z].some((z) => Number.isFinite(toNum(z))),
      depthMm: Math.max(0, toNum(b.depthMm, 0)),
      diameterMm: Number.isFinite(d) ? d : null,
      axis: Array.isArray(b.axis) && b.axis.length === 3 && b.axis.every(isFiniteNum) ? b.axis : null,
    });
  };

  if (mechanicalBoresByPart instanceof Map) {
    for (const [partName, list] of mechanicalBoresByPart.entries()) {
      if (Array.isArray(list)) list.forEach((b, i) => pushBore(partName, b, i));
    }
  } else if (Array.isArray(mechanicalBoresByPart)) {
    mechanicalBoresByPart.forEach((b, i) => pushBore(b?.part, b, i));
  } else if (typeof mechanicalBoresByPart === 'object') {
    for (const [partName, list] of Object.entries(mechanicalBoresByPart)) {
      if (Array.isArray(list)) list.forEach((b, i) => pushBore(partName, b, i));
    }
  }
  return bores;
}

function getBoardLocalBounds(board) {
  if (board.boundsMm) {
    return board.boundsMm;
  }
  const [dx = 0, dy = 0] = board.sizeMm || [0, 0];
  // If holes lie entirely in [0, dx] x [0, dy], treat board local frame as lower-left [0..dx, 0..dy].
  // Otherwise assume centered [-dx/2..dx/2, -dy/2..dy/2].
  const holes = board.mountingHoles || [];
  const hasNegative = holes.some((h) => h.xMm < -1e-6 || h.yMm < -1e-6);
  const allWithinPositive = holes.length > 0 && holes.every((h) => h.xMm >= -1e-6 && h.xMm <= dx + 1e-6 && h.yMm >= -1e-6 && h.yMm <= dy + 1e-6);
  if (!hasNegative && allWithinPositive && dx > 0 && dy > 0) {
    return {
      minX: 0,
      maxX: dx,
      minY: 0,
      maxY: dy,
      centerX: dx / 2,
      centerY: dy / 2,
    };
  }
  return {
    minX: -dx / 2,
    maxX: dx / 2,
    minY: -dy / 2,
    maxY: dy / 2,
    centerX: 0,
    centerY: 0,
  };
}

function areHolesCornerOnly(holes, bounds) {
  if (holes.length === 0 || holes.length > 4) return false;
  const w = bounds.maxX - bounds.minX;
  const h = bounds.maxY - bounds.minY;
  if (!(w > 0 && h > 0)) return false;
  const marginX = w * 0.25;
  const marginY = h * 0.25;
  return holes.every((hole) => {
    const nearX = Math.abs(hole.xMm - bounds.minX) <= marginX || Math.abs(hole.xMm - bounds.maxX) <= marginX;
    const nearY = Math.abs(hole.yMm - bounds.minY) <= marginY || Math.abs(hole.yMm - bounds.maxY) <= marginY;
    return nearX && nearY;
  });
}

function nearestHoleDist2D(px, py, holes) {
  let best = Infinity;
  let nearestHole = null;
  for (const h of holes) {
    const d = Math.hypot(px - h.xMm, py - h.yMm);
    if (d < best) {
      best = d;
      nearestHole = h;
    }
  }
  return { distanceMm: best, nearestHole };
}

/**
 * Verify ECAD envelope against mechanical bores and optional obstacle checker.
 */
export function verifyEcadMcad(ecadSpec, mechanicalBoresByPart = {}, obstacleCheckFn = null, options = {}) {
  let envelope;
  if (ecadSpec && Array.isArray(ecadSpec.boards) && ecadSpec.schema === 'ecad-envelope/v1') {
    envelope = ecadSpec;
  } else if (ecadSpec && ecadSpec.sizeMm && !ecadSpec.boards && !ecadSpec.pcb && !ecadSpec.wires) {
    envelope = {
      schema: 'ecad-envelope/v1',
      sourceFormat: 'single-board',
      boards: [normalizeGenericBoard(ecadSpec, 0)],
    };
  } else {
    envelope = parseMechanicalEnvelopeJson(ecadSpec);
  }

  const maxPositionErrorMm = isFiniteNum(options.maxPositionErrorMm)
    ? options.maxPositionErrorMm
    : DEFAULT_MAX_POSITION_ERROR_MM;
  const maxUnsupportedSpanMm = isFiniteNum(options.maxUnsupportedSpanMm)
    ? options.maxUnsupportedSpanMm
    : DEFAULT_MAX_UNSUPPORTED_SPAN_MM;
  const cornerCentralPadMinSpanMm = isFiniteNum(options.cornerCentralPadMinSpanMm)
    ? options.cornerCentralPadMinSpanMm
    : DEFAULT_CORNER_CENTRAL_PAD_MIN_SPAN_MM;

  const maxBoreGapMm = [options.maxBoreGapMm, envelope.options?.maxBoreGapMm].find(isFiniteNum)
    ?? DEFAULT_MAX_BORE_GAP_MM;

  const allBores = flattenMechanicalBores(mechanicalBoresByPart);
  const usedByAnyBoard = new Set();

  const holeChecks = [];
  const spanChecks = [];
  const bowWarnings = [];
  const keepoutBoxes = [];
  const keepoutChecks = [];
  const findings = [];
  const notChecked = []; // what exists and could not be looked at
  let volumesChecked = 0;

  let worstErrorMm = null;
  let maxSpanMm = 0;

  for (const board of envelope.boards) {
    const rotMat = eulerRpyToMatrix(board.rpyRad);
    const origin = board.originMm;
    const bounds = getBoardLocalBounds(board);
    const dz = board.sizeMm[2] || DEFAULT_BOARD_THICKNESS_MM;
    const halfDz = dz / 2;

    // 1. Hole alignment check (mirroring check_fit.py)
    // Bores that are square to the board (within 5 degrees), in the frame of the board
    const squareBores = [];
    allBores.forEach((bore, bi) => {
      if (bore.axis) {
        const along = bore.axis[0] * rotMat[0][2] + bore.axis[1] * rotMat[1][2] + bore.axis[2] * rotMat[2][2];
        if (Math.abs(along) < Math.cos(Math.PI / 36) * Math.hypot(...bore.axis)) return;
      }
      const local = worldToLocal(bore.xyzMm, origin, rotMat);
      const gapMm = board.placed && bore.hasHeight ? Math.max(0, Math.abs(local[2]) - halfDz - bore.depthMm / 2) : 0;
      squareBores.push({ bi, bore, local, gapMm });
    });
    // Why a bore cannot take the screw of a hole, or null.
    const misfit = (hole, { bore, gapMm }) => {
      if (gapMm > maxBoreGapMm) return `is ${gapMm.toFixed(1)} mm away from the board (limit ${maxBoreGapMm} mm)`;
      if (hole.diameterMm > 0 && bore.diameterMm > MAX_BORE_TO_HOLE_RATIO * hole.diameterMm) {
        return `is far too large (Ø${round4(bore.diameterMm)} mm for a Ø${hole.diameterMm} mm hole)`;
      }
      return null;
    };
    // Closest pairs first, so that one misplaced hole cannot take the bore of its neighbour.
    const pairs = [];
    for (const hole of board.mountingHoles) {
      for (const sb of squareBores) {
        if (misfit(hole, sb)) continue;
        pairs.push({ hole, sb, err: Math.hypot(sb.local[0] - hole.xMm, sb.local[1] - hole.yMm) });
      }
    }
    pairs.sort((a, b) => a.err - b.err);
    const matchOf = new Map();
    const usedHere = new Set(); // per board: stacked boards may share their screws
    for (const { hole, sb, err } of pairs) {
      if (matchOf.has(hole) || usedHere.has(sb.bi)) continue;
      matchOf.set(hole, { ...sb, err });
      usedHere.add(sb.bi);
      usedByAnyBoard.add(sb.bi);
    }
    if (!board.placed) notChecked.push(`board ${board.id} has no 3D position (originMm), so its height and keep-out volumes`);
    else if (typeof obstacleCheckFn !== 'function') notChecked.push(`keep-out volumes of board ${board.id}: no part meshes`);
    if (board.mountingHoles.length > 0 && !board.placed) {
      findings.push({
        id: `placement:${board.id}`,
        kind: 'board_placement',
        severity: 'warn',
        boardId: board.id,
        parts: [board.id],
        value: null,
        unit: 'mm',
        message: `Board ${board.id} has no 3D position (originMm), so only its hole pattern was checked, not its height or keep-out volumes`,
      });
    }

    const boresKnown = options.boresKnown !== false;
    if (!boresKnown && board.mountingHoles.length > 0) {
      notChecked.push(`board ${board.id}: ${board.mountingHoles.length} mounting hole(s), no part has bore data (STEP)`);
      findings.push({
        id: `holes-not-checked:${board.id}`,
        kind: 'holes_not_checked',
        severity: 'warn',
        boardId: board.id,
        parts: [board.id],
        value: null,
        unit: 'mm',
        message: `Board ${board.id}: ${board.mountingHoles.length} mounting hole(s) not checked, because no part has bore data (open the STEP file, not only STL)`,
      });
    }

    for (const hole of boresKnown ? board.mountingHoles : []) {
      const expectedWorld = localToWorld([hole.xMm, hole.yMm, 0], origin, rotMat);
      const placement = {
        placed: board.placed,
        worldMm: expectedWorld.map(round4),
        normal: [rotMat[0][2], rotMat[1][2], rotMat[2][2]],
      };
      const match = matchOf.get(hole);

      if (!match) {
        const near = squareBores.find((sb) => misfit(hole, sb)
          && Math.hypot(sb.local[0] - hole.xMm, sb.local[1] - hole.yMm) <= maxPositionErrorMm);
        const why = near ? `; ${near.bore.part}/${near.bore.id} lines up but ${misfit(hole, near)}` : '';
        const entry = {
          boardId: board.id,
          holeId: hole.id,
          ...placement,
          matchedPart: null,
          boreId: null,
          expectedXyMm: [round4(expectedWorld[0]), round4(expectedWorld[1])],
          actualXyMm: null,
          dxMm: null,
          dyMm: null,
          errorMm: null,
          holeDiameterMm: hole.diameterMm,
          boreDiameterMm: null,
          diameterClearanceMm: null,
          maxPositionErrorMm,
          pass: false,
          reason: `No mating mechanical bore found${why}`,
        };
        holeChecks.push(entry);
        findings.push({
          id: `hole-missing:${board.id}:${hole.id}`,
          kind: 'hole_missing',
          severity: 'fail',
          boardId: board.id,
          parts: [board.id],
          value: null,
          unit: 'mm',
          message: `Board ${board.id} hole ${hole.id} has no matching mechanical bore${why}`,
        });
        continue;
      }

      const { bore, err: bestErr, local: bestLocal } = match;
      const bestDx = bestLocal[0] - hole.xMm;
      const bestDy = bestLocal[1] - hole.yMm;
      const errRounded = round4(bestErr);
      if (worstErrorMm === null || errRounded > worstErrorMm) worstErrorMm = errRounded;

      const diameterClearanceMm = bore.diameterMm !== null && hole.diameterMm > 0
        ? round4(hole.diameterMm - bore.diameterMm)
        : null;
      const pass = bestErr <= maxPositionErrorMm + 1e-9;

      const entry = {
        boardId: board.id,
        holeId: hole.id,
        ...placement,
        matchedPart: bore.part,
        boreId: bore.id,
        expectedXyMm: [round4(expectedWorld[0]), round4(expectedWorld[1])],
        actualXyMm: [round4(bore.xMm), round4(bore.yMm)],
        localActualXyMm: [round4(bestLocal[0]), round4(bestLocal[1])],
        dxMm: round4(bestDx),
        dyMm: round4(bestDy),
        errorMm: errRounded,
        holeDiameterMm: hole.diameterMm,
        boreDiameterMm: bore.diameterMm,
        diameterClearanceMm,
        maxPositionErrorMm,
        pass,
      };
      holeChecks.push(entry);

      if (!pass) {
        findings.push({
          id: `hole-fit:${board.id}:${hole.id}`,
          kind: 'hole_alignment',
          severity: 'fail',
          boardId: board.id,
          parts: [board.id, bore.part],
          value: errRounded,
          unit: 'mm',
          message: `Board ${board.id} hole ${hole.id} misaligned to ${bore.part}/${bore.id} by ${errRounded.toFixed(3)} mm (limit ${maxPositionErrorMm.toFixed(3)} mm)`,
        });
      }

      if (diameterClearanceMm !== null && diameterClearanceMm < 0) {
        findings.push({
          id: `hole-dia:${board.id}:${hole.id}`,
          kind: 'hole_clearance',
          severity: 'warn',
          boardId: board.id,
          parts: [board.id, bore.part],
          value: diameterClearanceMm,
          unit: 'mm',
          message: `Board ${board.id} hole ${hole.id} (Ø${hole.diameterMm} mm) is smaller than mating bore ${bore.part}/${bore.id} (Ø${bore.diameterMm} mm)`,
        });
      }
    }

    // 2. Unsupported span / board-bow check
    const boardW = bounds.maxX - bounds.minX;
    const boardH = bounds.maxY - bounds.minY;
    const cornerOnly = areHolesCornerOnly(board.mountingHoles, bounds);

    if (board.mountingHoles.length === 0 && (boardW > 0 || boardH > 0)) {
      const msg = `Board ${board.id} (${round4(boardW)}x${round4(boardH)} mm) has no mounting holes defined`;
      bowWarnings.push({ boardId: board.id, targetId: 'board', reason: 'no_mounting_holes', spanMm: null, thresholdMm: maxUnsupportedSpanMm, message: msg });
      findings.push({ id: `bow:${board.id}:no-holes`, kind: 'board_bow', severity: 'warn', boardId: board.id, parts: [board.id], value: null, unit: 'mm', message: msg });
    } else if (board.mountingHoles.length > 0) {
      const centerDist = nearestHoleDist2D(bounds.centerX, bounds.centerY, board.mountingHoles);
      const cSpan = round4(centerDist.distanceMm);
      if (cSpan > maxSpanMm) maxSpanMm = cSpan;

      const centerSpanCheck = {
        boardId: board.id,
        targetKind: 'board_center',
        targetId: `${board.id}:center`,
        pointMm: [bounds.centerX, bounds.centerY],
        nearestHoleId: centerDist.nearestHole?.id ?? null,
        spanMm: cSpan,
        thresholdMm: maxUnsupportedSpanMm,
        cornerOnly,
        warn: cSpan > maxUnsupportedSpanMm,
      };
      spanChecks.push(centerSpanCheck);
      if (centerSpanCheck.warn) {
        const msg = `Board ${board.id} center unsupported span is ${cSpan.toFixed(1)} mm (exceeds ${maxUnsupportedSpanMm} mm limit; nearest hole ${centerDist.nearestHole?.id})`;
        bowWarnings.push({ boardId: board.id, targetId: centerSpanCheck.targetId, reason: 'unsupported_span', spanMm: cSpan, thresholdMm: maxUnsupportedSpanMm, message: msg });
        findings.push({ id: `bow:${board.id}:center`, kind: 'board_bow', severity: 'warn', boardId: board.id, parts: [board.id], value: cSpan, unit: 'mm', message: msg });
      }

      for (const pad of board.thermalPads) {
        const pd = nearestHoleDist2D(pad.xyzMm[0], pad.xyzMm[1], board.mountingHoles);
        const pSpan = round4(pd.distanceMm);
        if (pSpan > maxSpanMm) maxSpanMm = pSpan;

        const isCentral =
          boardW > 0 && boardH > 0 &&
          Math.abs(pad.xyzMm[0] - bounds.centerX) <= boardW * 0.3 &&
          Math.abs(pad.xyzMm[1] - bounds.centerY) <= boardH * 0.3;
        const cornerBowRisk = cornerOnly && isCentral && pSpan > cornerCentralPadMinSpanMm;
        const overSpan = pSpan > maxUnsupportedSpanMm;
        const warn = overSpan || cornerBowRisk;

        spanChecks.push({
          boardId: board.id,
          targetKind: 'thermal_pad',
          targetId: pad.id,
          pointMm: [pad.xyzMm[0], pad.xyzMm[1]],
          nearestHoleId: pd.nearestHole?.id ?? null,
          spanMm: pSpan,
          thresholdMm: maxUnsupportedSpanMm,
          cornerOnly,
          isCentral,
          cornerBowRisk,
          warn,
        });

        if (warn) {
          const reason = cornerBowRisk && !overSpan ? 'corner_only_central_thermal_pad' : 'thermal_pad_unsupported_span';
          const msg = cornerBowRisk && !overSpan
            ? `Board ${board.id} bow risk: ${board.mountingHoles.length}-hole corner-only PCB with central thermal pad ${pad.id} (${pSpan.toFixed(1)} mm from nearest mounting hole ${pd.nearestHole?.id})`
            : `Board ${board.id} thermal pad ${pad.id} unsupported span is ${pSpan.toFixed(1)} mm (exceeds ${maxUnsupportedSpanMm} mm limit; nearest hole ${pd.nearestHole?.id})`;
          bowWarnings.push({ boardId: board.id, targetId: pad.id, reason, spanMm: pSpan, thresholdMm: maxUnsupportedSpanMm, message: msg });
          findings.push({
            id: `bow:${board.id}:pad:${pad.id}`,
            kind: 'board_bow',
            severity: 'warn',
            boardId: board.id,
            parts: pad.targetPart ? [board.id, pad.targetPart] : [board.id],
            value: pSpan,
            unit: 'mm',
            message: msg,
          });
        }
      }
    }

    // 3. Component height & connector access keep-out boxes: `box` is the world AABB, `cornersMm` the
    // 8 world corners of the real box, and `volume` that box in the frame of the board, which is what
    // obstacles are checked against.
    const boardBoxes = [];
    const boardMin = [bounds.minX, bounds.minY, -halfDz - board.bottomHeightMm];
    const boardMax = [bounds.maxX, bounds.maxY, halfDz + board.topHeightMm];
    const placeBox = (min, max, container = { min, max }) => {
      const cornersMm = localBoxCorners(...min, ...max).map((p) => localToWorld(p, origin, rotMat));
      return { placed: board.placed, box: aabbFromPoints(cornersMm), cornersMm, volume: { min, max, container } };
    };
    if (boardW > 0 && boardH > 0) {
      const whole = { min: boardMin, max: boardMax };
      boardBoxes.push({
        boardId: board.id,
        kind: 'pcb',
        id: `${board.id}:pcb`,
        name: `${board.name} PCB`,
        ...placeBox([bounds.minX, bounds.minY, -halfDz], [bounds.maxX, bounds.maxY, halfDz], whole),
      });
      if (board.topHeightMm > 0) {
        boardBoxes.push({
          boardId: board.id,
          kind: 'top_keepout',
          id: `${board.id}:top`,
          name: `${board.name} top component envelope`,
          ...placeBox([bounds.minX, bounds.minY, halfDz], boardMax, whole),
        });
      }
      if (board.bottomHeightMm > 0) {
        boardBoxes.push({
          boardId: board.id,
          kind: 'bottom_keepout',
          id: `${board.id}:bottom`,
          name: `${board.name} bottom component envelope`,
          ...placeBox(boardMin, [bounds.maxX, bounds.maxY, -halfDz], whole),
        });
      }
    }

    for (const conn of board.connectors) {
      const start = conn.xyzMm;
      const end = [
        start[0] + conn.unplugAxis[0] * conn.unplugClearanceMm,
        start[1] + conn.unplugAxis[1] * conn.unplugClearanceMm,
        start[2] + conn.unplugAxis[2] * conn.unplugClearanceMm,
      ];
      const hx = conn.sizeMm ? conn.sizeMm[0] / 2 : 0;
      const hy = conn.sizeMm ? conn.sizeMm[1] / 2 : 0;
      const hz = conn.sizeMm ? conn.sizeMm[2] / 2 : 0;
      const minLocal = [Math.min(start[0], end[0]) - hx, Math.min(start[1], end[1]) - hy, Math.min(start[2], end[2]) - hz];
      const maxLocal = [Math.max(start[0], end[0]) + hx, Math.max(start[1], end[1]) + hy, Math.max(start[2], end[2]) + hz];
      boardBoxes.push({
        boardId: board.id,
        kind: 'connector_keepout',
        id: `${board.id}:connector:${conn.id}`,
        name: `${conn.name} unplug corridor`,
        unplugAxis: conn.unplugAxis,
        unplugClearanceMm: conn.unplugClearanceMm,
        ...placeBox(minLocal, maxLocal),
      });
    }

    for (const pad of board.thermalPads) {
      const hx = (pad.sizeMm[0] || 0) / 2;
      const hy = (pad.sizeMm[1] || 0) / 2;
      const hz = (pad.sizeMm[2] || 0) / 2;
      boardBoxes.push({
        boardId: board.id,
        kind: 'thermal_pad',
        id: `${board.id}:thermal:${pad.id}`,
        name: pad.name,
        targetPart: pad.targetPart,
        maxGapMm: pad.maxGapMm,
        ...placeBox(
          [pad.xyzMm[0] - hx, pad.xyzMm[1] - hy, pad.xyzMm[2] - hz],
          [pad.xyzMm[0] + hx, pad.xyzMm[1] + hy, pad.xyzMm[2] + hz],
        ),
      });
    }

    // Screws, washers and standoffs belong in the envelope, in a column around each mounting hole
    // (Ø8.3 mm for M3, enough for a printed boss, unless the hole states its own keep-out).
    const screwColumns = board.mountingHoles.map((h) => ({
      xMm: h.xMm,
      yMm: h.yMm,
      radiusMm: h.keepoutDiameterMm > 0 ? h.keepoutDiameterMm / 2 : 1.3 * h.diameterMm,
    }));
    for (const { volume, ...kb } of boardBoxes) {
      keepoutBoxes.push(kb);
      if (typeof obstacleCheckFn === 'function' && board.placed) {
        volumesChecked++;
        const raw = obstacleCheckFn(kb.box, {
          boardId: kb.boardId,
          boardName: board.name,
          kind: kb.kind,
          id: kb.id,
          name: kb.name,
          volume: {
            ...volume,
            toLocal: (p) => worldToLocal(p, origin, rotMat),
            toWorld: (p) => localToWorld(p, origin, rotMat),
            screwColumns: /^(pcb|top_keepout|bottom_keepout)$/.test(kb.kind) ? screwColumns : [],
          },
          ...(kb.targetPart ? { targetPart: kb.targetPart } : {}),
          ...(kb.maxGapMm !== undefined && kb.maxGapMm !== null ? { maxGapMm: kb.maxGapMm } : {}),
        });
        const hits = Array.isArray(raw) ? raw : (raw ? [raw] : []);
        for (const hit of hits) {
          if (hit === false || hit === null || hit === undefined) continue;
          const isObj = typeof hit === 'object';
          if (isObj && hit.severity === 'warn') {
            if (hit.unchecked) { volumesChecked--; notChecked.push(hit.message); }
            if (findings.some((f) => f.message === hit.message)) continue;
            findings.push({
              id: `keepout:${kb.id}:${hit.part || 'note'}`,
              kind: 'keepout_note',
              severity: 'warn',
              boardId: kb.boardId,
              parts: hit.part ? [kb.boardId, hit.part] : [kb.boardId],
              value: null,
              unit: 'mm',
              message: hit.message,
            });
            continue;
          }
          const isHit = hit === true || (isObj && (hit.hit === true || (isFiniteNum(hit.clearanceMm) && hit.clearanceMm < 0) || (isFiniteNum(hit.volumeMm3) && hit.volumeMm3 > 0)));
          const clearanceMm = isObj && isFiniteNum(hit.clearanceMm) ? round4(hit.clearanceMm) : null;
          const part = isObj && hit.part ? String(hit.part) : null;
          const gapExceeded = kb.kind === 'thermal_pad' && kb.maxGapMm !== null && clearanceMm !== null && clearanceMm > kb.maxGapMm;
          const pass = !isHit && !gapExceeded;
          const message = isObj && hit.message
            ? String(hit.message)
            : (gapExceeded
              ? `Thermal pad ${kb.name} gap ${clearanceMm.toFixed(2)} mm exceeds maxGapMm ${kb.maxGapMm.toFixed(2)} mm`
              : `${kb.name} interferes${part ? ` with ${part}` : ''}`);

          keepoutChecks.push({
            boardId: kb.boardId,
            kind: kb.kind,
            id: kb.id,
            name: kb.name,
            part,
            clearanceMm,
            volumeMm3: isObj && isFiniteNum(hit.volumeMm3) ? round4(hit.volumeMm3) : null,
            pass,
            message,
          });
          if (!pass) {
            findings.push({
              id: `keepout:${kb.id}:${part || keepoutChecks.length}`,
              kind: gapExceeded ? 'thermal_gap' : 'keepout_interference',
              severity: 'fail',
              boardId: kb.boardId,
              parts: part ? [kb.boardId, part] : [kb.boardId],
              value: clearanceMm,
              unit: 'mm',
              message,
            });
          }
        }
      }
    }
  }

  const unmatchedBores = allBores
    .filter((_, idx) => !usedByAnyBoard.has(idx))
    .map((b) => ({
      part: b.part,
      id: b.id,
      xyzMm: [round4(b.xMm), round4(b.yMm), round4(b.zMm)],
      diameterMm: b.diameterMm,
    }));

  const failCount = findings.filter((f) => f.severity === 'fail').length;
  const warningCount = findings.filter((f) => f.severity === 'warn').length;
  const holesPassed = holeChecks.filter((h) => h.pass).length;
  const holesFailed = holeChecks.length - holesPassed;
  const ok = failCount === 0;

  return {
    ok,
    pass: ok,
    notChecked,
    coverage: {
      holesChecked: holeChecks.length,
      holesTotal: envelope.boards.reduce((n, b) => n + b.mountingHoles.length, 0),
      volumesChecked,
      volumesTotal: keepoutBoxes.length,
    },
    worstErrorMm,
    maxPositionErrorMm,
    maxUnsupportedSpanMm,
    holeChecks,
    unmatchedBores,
    spanChecks,
    bowWarnings,
    keepoutBoxes,
    keepoutChecks,
    findings,
    summary: {
      boards: envelope.boards.length,
      holesChecked: holeChecks.length,
      holesPassed,
      holesFailed,
      worstErrorMm,
      maxSpanMm: round4(maxSpanMm),
      warningCount,
      failCount,
    },
  };
}

// ---------- File reader with strict workspace containment ----------

function isContained(rootReal, candidateReal) {
  const rel = path.relative(rootReal, candidateReal);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

async function readSafeText(filePath, rootReal) {
  const st = await lstat(filePath);
  if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_FILE_BYTES) {
    throw new Error(`Unsupported ECAD file: ${path.basename(filePath)}`);
  }
  const resolved = await realpath(filePath);
  if (!isContained(rootReal, resolved)) {
    throw new Error('ECAD file escapes workspace root');
  }
  return { text: await readFile(resolved, 'utf8'), resolved, mtimeMs: st.mtimeMs };
}

/**
 * Read ECAD specification from modelDir (or adjacent project/mech dir), strictly
 * contained within workspaceRoot. Returns null when no ECAD file is present.
 */
export async function readEcadSpec(modelDir, workspaceRoot, config = {}) {
  if (!modelDir || !workspaceRoot) return null;
  const rootReal = await realpath(workspaceRoot);
  const dirReal = await realpath(modelDir);
  if (!isContained(rootReal, dirReal)) {
    throw new Error('modelDir escapes workspace root');
  }

  // Explicit config override
  if (config && typeof config.ecadFile === 'string' && config.ecadFile.trim()) {
    const rawRel = config.ecadFile.trim();
    if (rawRel.includes('\0')) throw new Error('Invalid ecadFile path');
    const candidates = path.isAbsolute(rawRel)
      ? [path.resolve(rawRel)]
      : [
          path.resolve(dirReal, rawRel),
          ...(isAssemblyDir(dirReal) ? [path.resolve(path.dirname(dirReal), rawRel)] : []),
          path.resolve(rootReal, rawRel),
        ];
    let loaded = null;
    let lastErr = null;
    for (const candidate of candidates) {
      try {
        loaded = await readSafeText(candidate, rootReal);
        break;
      } catch (err) {
        lastErr = err;
        if (err.code === 'ENOENT') continue;
        throw err;
      }
    }
    if (!loaded) throw lastErr || new Error(`ECAD file not found: ${rawRel}`);
    const { text, resolved, mtimeMs } = loaded;
    const ext = path.extname(resolved).toLowerCase();
    if (ext === '.kicad_pcb') {
      return {
        path: resolved,
        fileName: path.basename(resolved),
        format: 'kicad_pcb',
        mtimeMs,
        spec: parseKicadPcbOutlineAndHoles(text),
      };
    }
    return {
      path: resolved,
      fileName: path.basename(resolved),
      format: 'json',
      mtimeMs,
      spec: parseMechanicalEnvelopeJson(JSON.parse(text)),
    };
  }

  const candidateDirs = [dirReal];
  if (isAssemblyDir(dirReal)) candidateDirs.push(path.dirname(dirReal));
  candidateDirs.push(path.join(dirReal, 'mech'));
  if (isAssemblyDir(dirReal)) candidateDirs.push(path.join(path.dirname(dirReal), 'mech'));

  const seenDirs = new Set();
  for (const dir of candidateDirs) {
    let resolvedDir;
    try {
      resolvedDir = await realpath(dir);
    } catch {
      continue;
    }
    if (seenDirs.has(resolvedDir) || !isContained(rootReal, resolvedDir)) continue;
    seenDirs.add(resolvedDir);

    let entries;
    try {
      entries = await readdir(resolvedDir);
    } catch {
      continue;
    }

    // Priority order: ecad.json -> *_mech.json -> *.kicad_pcb
    const ordered = [
      ...entries.filter((n) => n.toLowerCase() === 'ecad.json'),
      ...entries.filter((n) => /_mech\.json$/i.test(n)).sort(),
      ...entries.filter((n) => n.toLowerCase().endsWith('.kicad_pcb')).sort(),
    ];

    for (const fileName of ordered) {
      const target = path.join(resolvedDir, fileName);
      try {
        const { text, resolved, mtimeMs } = await readSafeText(target, rootReal);
        if (fileName.toLowerCase().endsWith('.kicad_pcb')) {
          return {
            path: resolved,
            fileName,
            format: 'kicad_pcb',
            mtimeMs,
            spec: parseKicadPcbOutlineAndHoles(text),
          };
        }
        return {
          path: resolved,
          fileName,
          format: 'json',
          mtimeMs,
          spec: parseMechanicalEnvelopeJson(JSON.parse(text)),
        };
      } catch (err) {
        if (err.code === 'ENOENT') continue;
        throw err;
      }
    }
  }

  return null;
}

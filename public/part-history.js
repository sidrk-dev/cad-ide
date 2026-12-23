// Per-part geometry metrics & rebuild delta tracking (metrics only; geometries are not retained).

export const PLA_DENSITY_G_CM3 = 1.24;

const MAX_WATER_TRIS = 120000;
const VERTEX_QUANT = 1e4; // 0.0001 mm
const EDGE_STRIDE = 67108864; // 2^26, keeps lo * EDGE_STRIDE + hi exact in IEEE-754
const HISTORY_STORAGE_PREFIX = 'cad-ide.partHistory.v2.';

function zeroInertia() {
  return { ixx: 0, iyy: 0, izz: 0, ixy: 0, ixz: 0, iyz: 0 };
}

function emptyMetrics() {
  return {
    volumeMm3: 0,
    areaMm2: 0,
    tris: 0,
    min: { x: 0, y: 0, z: 0 },
    max: { x: 0, y: 0, z: 0 },
    size: { x: 0, y: 0, z: 0 },
    com: [0, 0, 0],
    inertiaUnit: zeroInertia(),
    closed: false,
  };
}

export function estimateMassGrams(volumeMm3, densityGCm3 = PLA_DENSITY_G_CM3) {
  if (!Number.isFinite(volumeMm3) || volumeMm3 <= 0) return 0;
  return (volumeMm3 / 1000) * densityGCm3;
}

export function computeMeshMetrics(geometry) {
  const pos = geometry?.attributes?.position;
  if (!pos || pos.count === 0) return emptyMetrics();

  const idx = geometry.index;
  const tris = idx ? Math.floor(idx.count / 3) : Math.floor(pos.count / 3);
  if (tris <= 0) return emptyMetrics();

  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;

  // Shift coordinates by first triangle vertex to preserve floating-point precision
  // for small parts located far from the origin.
  const firstIdx = idx ? idx.getX(0) : 0;
  const ox = pos.getX(firstIdx);
  const oy = pos.getY(firstIdx);
  const oz = pos.getZ(firstIdx);

  let signedVol6 = 0;
  let area2 = 0;
  let comX4 = 0, comY4 = 0, comZ4 = 0;
  let covXX120 = 0, covYY120 = 0, covZZ120 = 0;
  let covXY120 = 0, covXZ120 = 0, covYZ120 = 0;

  const checkClosed = tris <= MAX_WATER_TRIS;
  let vertIds = null;
  let edgeBalance = null;

  if (checkClosed) {
    vertIds = new Int32Array(pos.count);
    vertIds.fill(-1);
    const vertMap = new Map();
    let nextVid = 0;
    edgeBalance = new Map();

    const getVid = (vi, x, y, z) => {
      let id = vertIds[vi];
      if (id !== -1) return id;
      const key = `${Math.round(x * VERTEX_QUANT)},${Math.round(y * VERTEX_QUANT)},${Math.round(z * VERTEX_QUANT)}`;
      id = vertMap.get(key);
      if (id === undefined) {
        id = nextVid++;
        vertMap.set(key, id);
      }
      vertIds[vi] = id;
      return id;
    };

    const addEdge = (p, q) => {
      if (p === q) return;
      const lo = p < q ? p : q;
      const hi = p < q ? q : p;
      const dir = p < q ? 1 : -1;
      const ek = lo * EDGE_STRIDE + hi;
      const next = (edgeBalance.get(ek) || 0) + dir;
      if (next === 0) edgeBalance.delete(ek);
      else edgeBalance.set(ek, next);
    };

    for (let t = 0; t < tris; t++) {
      const t3 = t * 3;
      const i0 = idx ? idx.getX(t3) : t3;
      const i1 = idx ? idx.getX(t3 + 1) : t3 + 1;
      const i2 = idx ? idx.getX(t3 + 2) : t3 + 2;

      const ax = pos.getX(i0), ay = pos.getY(i0), az = pos.getZ(i0);
      const bx = pos.getX(i1), by = pos.getY(i1), bz = pos.getZ(i1);
      const cx = pos.getX(i2), cy = pos.getY(i2), cz = pos.getZ(i2);

      if (ax < minX) minX = ax; if (ax > maxX) maxX = ax;
      if (ay < minY) minY = ay; if (ay > maxY) maxY = ay;
      if (az < minZ) minZ = az; if (az > maxZ) maxZ = az;
      if (bx < minX) minX = bx; if (bx > maxX) maxX = bx;
      if (by < minY) minY = by; if (by > maxY) maxY = by;
      if (bz < minZ) minZ = bz; if (bz > maxZ) maxZ = bz;
      if (cx < minX) minX = cx; if (cx > maxX) maxX = cx;
      if (cy < minY) minY = cy; if (cy > maxY) maxY = cy;
      if (cz < minZ) minZ = cz; if (cz > maxZ) maxZ = cz;

      const rax = ax - ox, ray = ay - oy, raz = az - oz;
      const rbx = bx - ox, rby = by - oy, rbz = bz - oz;
      const rcx = cx - ox, rcy = cy - oy, rcz = cz - oz;

      const v6 =
        rax * (rby * rcz - rbz * rcy) +
        ray * (rbz * rcx - rbx * rcz) +
        raz * (rbx * rcy - rby * rcx);
      signedVol6 += v6;

      const sx = rax + rbx + rcx;
      const sy = ray + rby + rcy;
      const sz = raz + rbz + rcz;
      comX4 += v6 * sx;
      comY4 += v6 * sy;
      comZ4 += v6 * sz;
      covXX120 += v6 * (rax * rax + rbx * rbx + rcx * rcx + sx * sx);
      covYY120 += v6 * (ray * ray + rby * rby + rcy * rcy + sy * sy);
      covZZ120 += v6 * (raz * raz + rbz * rbz + rcz * rcz + sz * sz);
      covXY120 += v6 * (rax * ray + rbx * rby + rcx * rcy + sx * sy);
      covXZ120 += v6 * (rax * raz + rbx * rbz + rcx * rcz + sx * sz);
      covYZ120 += v6 * (ray * raz + rby * rbz + rcy * rcz + sy * sz);

      const ux = bx - ax, uy = by - ay, uz = bz - az;
      const vx = cx - ax, vy = cy - ay, vz = cz - az;
      const nx = uy * vz - uz * vy;
      const ny = uz * vx - ux * vz;
      const nz = ux * vy - uy * vx;
      area2 += Math.hypot(nx, ny, nz);

      const u = getVid(i0, ax, ay, az);
      const v = getVid(i1, bx, by, bz);
      const w = getVid(i2, cx, cy, cz);
      if (u !== v && v !== w && w !== u) {
        addEdge(u, v);
        addEdge(v, w);
        addEdge(w, u);
      }
    }
  } else {
    for (let t = 0; t < tris; t++) {
      const t3 = t * 3;
      const i0 = idx ? idx.getX(t3) : t3;
      const i1 = idx ? idx.getX(t3 + 1) : t3 + 1;
      const i2 = idx ? idx.getX(t3 + 2) : t3 + 2;

      const ax = pos.getX(i0), ay = pos.getY(i0), az = pos.getZ(i0);
      const bx = pos.getX(i1), by = pos.getY(i1), bz = pos.getZ(i1);
      const cx = pos.getX(i2), cy = pos.getY(i2), cz = pos.getZ(i2);

      if (ax < minX) minX = ax; if (ax > maxX) maxX = ax;
      if (ay < minY) minY = ay; if (ay > maxY) maxY = ay;
      if (az < minZ) minZ = az; if (az > maxZ) maxZ = az;
      if (bx < minX) minX = bx; if (bx > maxX) maxX = bx;
      if (by < minY) minY = by; if (by > maxY) maxY = by;
      if (bz < minZ) minZ = bz; if (bz > maxZ) maxZ = bz;
      if (cx < minX) minX = cx; if (cx > maxX) maxX = cx;
      if (cy < minY) minY = cy; if (cy > maxY) maxY = cy;
      if (cz < minZ) minZ = cz; if (cz > maxZ) maxZ = cz;

      const rax = ax - ox, ray = ay - oy, raz = az - oz;
      const rbx = bx - ox, rby = by - oy, rbz = bz - oz;
      const rcx = cx - ox, rcy = cy - oy, rcz = cz - oz;

      const v6 =
        rax * (rby * rcz - rbz * rcy) +
        ray * (rbz * rcx - rbx * rcz) +
        raz * (rbx * rcy - rby * rcx);
      signedVol6 += v6;

      const sx = rax + rbx + rcx;
      const sy = ray + rby + rcy;
      const sz = raz + rbz + rcz;
      comX4 += v6 * sx;
      comY4 += v6 * sy;
      comZ4 += v6 * sz;
      covXX120 += v6 * (rax * rax + rbx * rbx + rcx * rcx + sx * sx);
      covYY120 += v6 * (ray * ray + rby * rby + rcy * rcy + sy * sy);
      covZZ120 += v6 * (raz * raz + rbz * rbz + rcz * rcz + sz * sz);
      covXY120 += v6 * (rax * ray + rbx * rby + rcx * rcy + sx * sy);
      covXZ120 += v6 * (rax * raz + rbx * rbz + rcx * rcz + sx * sz);
      covYZ120 += v6 * (ray * raz + rby * rbz + rcy * rcz + sy * sz);

      const ux = bx - ax, uy = by - ay, uz = bz - az;
      const vx = cx - ax, vy = cy - ay, vz = cz - az;
      const nx = uy * vz - uz * vy;
      const ny = uz * vx - ux * vz;
      const nz = ux * vy - uy * vx;
      area2 += Math.hypot(nx, ny, nz);
    }
  }

  const volumeMm3 = Math.abs(signedVol6) / 6;
  const isClosed = checkClosed ? edgeBalance.size === 0 : undefined;
  const bboxCom = [(minX + maxX) * 0.5, (minY + maxY) * 0.5, (minZ + maxZ) * 0.5];
  let com = bboxCom;
  let inertiaUnit = zeroInertia();

  if (isClosed !== false && Math.abs(signedVol6) > 1e-12) {
    const inv4V = 1 / (4 * signedVol6);
    const rx = comX4 * inv4V;
    const ry = comY4 * inv4V;
    const rz = comZ4 * inv4V;
    com = [ox + rx, oy + ry, oz + rz];

    const sign = signedVol6 < 0 ? -1 : 1;
    const inv120 = sign / 120;
    const cxx = covXX120 * inv120 - volumeMm3 * rx * rx;
    const cyy = covYY120 * inv120 - volumeMm3 * ry * ry;
    const czz = covZZ120 * inv120 - volumeMm3 * rz * rz;
    const cxy = covXY120 * inv120 - volumeMm3 * rx * ry;
    const cxz = covXZ120 * inv120 - volumeMm3 * rx * rz;
    const cyz = covYZ120 * inv120 - volumeMm3 * ry * rz;

    inertiaUnit = {
      ixx: Math.max(0, cyy + czz),
      iyy: Math.max(0, cxx + czz),
      izz: Math.max(0, cxx + cyy),
      ixy: -cxy,
      ixz: -cxz,
      iyz: -cyz,
    };
  }

  const out = {
    volumeMm3,
    areaMm2: area2 * 0.5,
    tris,
    min: { x: minX, y: minY, z: minZ },
    max: { x: maxX, y: maxY, z: maxZ },
    size: { x: maxX - minX, y: maxY - minY, z: maxZ - minZ },
    com,
    inertiaUnit,
  };
  if (checkClosed) {
    out.closed = isClosed;
  }
  return out;
}

export function diffMetrics(before, after) {
  if (!before || !after) return null;
  const dVol = after.volumeMm3 - before.volumeMm3;
  let dVolPct = 0;
  if (before.volumeMm3 > 1e-9) {
    dVolPct = (dVol / before.volumeMm3) * 100;
  } else if (Math.abs(dVol) > 1e-9) {
    dVolPct = null;
  }

  const dArea = (after.areaMm2 || 0) - (before.areaMm2 || 0);
  let dComMm = 0;
  if (Array.isArray(before.com) && Array.isArray(after.com)) {
    dComMm = Math.hypot(
      after.com[0] - before.com[0],
      after.com[1] - before.com[1],
      after.com[2] - before.com[2],
    );
  }
  const closedChanged = typeof before.closed === 'boolean' &&
    typeof after.closed === 'boolean' &&
    before.closed !== after.closed;
  const watertightRegressed = before.closed === true && after.closed === false;

  return {
    dVol,
    dVolPct,
    dArea,
    dComMm,
    dSize: {
      x: after.size.x - before.size.x,
      y: after.size.y - before.size.y,
      z: after.size.z - before.size.z,
    },
    dMin: {
      x: after.min.x - before.min.x,
      y: after.min.y - before.min.y,
      z: after.min.z - before.min.z,
    },
    dMax: {
      x: after.max.x - before.max.x,
      y: after.max.y - before.max.y,
      z: after.max.z - before.max.z,
    },
    dTris: after.tris - before.tris,
    closedChanged,
    watertightRegressed,
  };
}

export function hasMetricsChange(diff, eps = 1e-4) {
  if (!diff) return false;
  if (diff.watertightRegressed || diff.closedChanged) return true;
  if (Math.abs(diff.dVol) > 1e-3) return true;
  if (Math.abs(diff.dArea || 0) > 1e-3) return true;
  if ((diff.dComMm || 0) > eps) return true;
  if (diff.dTris !== 0) return true;
  for (const ax of ['x', 'y', 'z']) {
    if (Math.abs(diff.dSize[ax]) > eps) return true;
    if (Math.abs(diff.dMin[ax]) > eps) return true;
    if (Math.abs(diff.dMax[ax]) > eps) return true;
  }
  return false;
}

function fmtSigned(value, digits = 2) {
  const rounded = Math.abs(value) < Math.pow(10, -(digits + 1)) ? 0 : value;
  const sign = rounded > 0 ? '+' : '';
  return `${sign}${rounded.toFixed(digits)}`;
}

export function formatDeltaBadge(diff) {
  if (!diff || !hasMetricsChange(diff)) return '';
  const bits = [];

  if (diff.watertightRegressed) {
    bits.push('Non-manifold!');
  }

  if (diff.dVolPct != null && Math.abs(diff.dVolPct) >= 0.05) {
    bits.push(`ΔVol ${fmtSigned(diff.dVolPct, 1)}%`);
  } else if (Math.abs(diff.dVol) >= 0.1) {
    bits.push(`ΔVol ${fmtSigned(diff.dVol, 1)}mm³`);
  }

  for (const [ax, label] of [['x', 'X'], ['y', 'Y'], ['z', 'Z']]) {
    if (Math.abs(diff.dSize[ax]) >= 0.05) {
      bits.push(`Δ${label} ${fmtSigned(diff.dSize[ax], 1)}`);
    }
  }

  if (bits.length === 0) {
    for (const [ax, label] of [['x', 'X'], ['y', 'Y'], ['z', 'Z']]) {
      if (Math.abs(diff.dMin[ax]) >= 0.05) {
        bits.push(`Δ${label}₀ ${fmtSigned(diff.dMin[ax], 1)}`);
      }
    }
  }

  if (bits.length === 0 && (diff.dComMm || 0) >= 0.05) {
    bits.push(`ΔCoM ${diff.dComMm.toFixed(1)}mm`);
  }

  if (bits.length === 0 && Math.abs(diff.dArea || 0) >= 0.1) {
    bits.push(`ΔArea ${fmtSigned(diff.dArea, 1)}mm²`);
  }

  if (bits.length === 0 && diff.dTris !== 0) {
    bits.push(`ΔTris ${diff.dTris > 0 ? '+' : ''}${diff.dTris}`);
  }

  return bits.slice(0, 3).join(' · ');
}

function resolveStorageKey(rawKey) {
  if (!rawKey || typeof rawKey !== 'string') return null;
  const trimmed = rawKey.trim();
  if (!trimmed) return null;
  return trimmed.startsWith(HISTORY_STORAGE_PREFIX) ? trimmed : HISTORY_STORAGE_PREFIX + trimmed;
}

function getLocalStorage() {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

export function createPartHistory({ maxRevisions = 8, storageKey = null } = {}) {
  const cap = Math.max(2, Number(maxRevisions) || 8);
  const resolvedKey = resolveStorageKey(storageKey);
  const entries = new Map(); // partId -> { revisions: [{ metrics, timestamp }], count: number, hydrated?: boolean }

  function loadPersisted() {
    if (!resolvedKey) return;
    const store = getLocalStorage();
    if (!store) return;
    try {
      const raw = store.getItem(resolvedKey);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return;
      const items = parsed.entries && typeof parsed.entries === 'object' ? parsed.entries : parsed;
      for (const [partId, rec] of Object.entries(items)) {
        if (!rec || !Array.isArray(rec.revisions) || !rec.revisions.length) continue;
        const valid = rec.revisions.filter(s => s && s.metrics && typeof s.metrics === 'object');
        if (!valid.length) continue;
        const count = Number.isInteger(rec.count) && rec.count >= valid.length ? rec.count : valid.length;
        entries.set(partId, { revisions: valid.slice(-cap), count, hydrated: true });
      }
    } catch {
      // Ignore corrupt or inaccessible storage
    }
  }

  function persist() {
    if (!resolvedKey) return;
    const store = getLocalStorage();
    if (!store) return;
    try {
      const serialized = {};
      for (const [partId, entry] of entries) {
        if (!entry.revisions.length) continue;
        // Persist baseline and latest to stay compact within storage quotas
        const revs = entry.revisions.length > 2
          ? [entry.revisions[0], entry.revisions[entry.revisions.length - 1]]
          : entry.revisions;
        serialized[partId] = { revisions: revs, count: entry.count };
      }
      store.setItem(resolvedKey, JSON.stringify({ version: 1, entries: serialized }));
    } catch {
      // Ignore quota or storage errors
    }
  }

  loadPersisted();

  function record(partId, geometry, { timestamp = Date.now(), isLive = false } = {}) {
    const metrics = computeMeshMetrics(geometry);
    const snap = { metrics, timestamp };
    const existing = entries.get(partId);

    if (!existing) {
      entries.set(partId, { revisions: [snap], count: 1 });
      persist();
      return metrics;
    }

    if (!isLive) {
      if (existing.hydrated) {
        existing.hydrated = false;
        const latest = existing.revisions[existing.revisions.length - 1]?.metrics;
        if (latest && hasMetricsChange(diffMetrics(latest, metrics))) {
          existing.revisions.push(snap);
          existing.count += 1;
          if (existing.revisions.length > cap) {
            existing.revisions.splice(0, existing.revisions.length - cap);
          }
          persist();
        }
        return metrics;
      }
      entries.set(partId, { revisions: [snap], count: 1 });
      persist();
      return metrics;
    }

    existing.hydrated = false;
    existing.revisions.push(snap);
    existing.count += 1;
    if (existing.revisions.length > cap) {
      existing.revisions.splice(0, existing.revisions.length - cap);
    }
    persist();
    return metrics;
  }

  function remove(partId) {
    if (entries.delete(partId)) persist();
  }

  function clear() {
    entries.clear();
    persist();
  }

  function resetBaseline() {
    for (const entry of entries.values()) {
      const latest = entry.revisions[entry.revisions.length - 1];
      entry.revisions = latest ? [latest] : [];
      entry.count = latest ? 1 : 0;
      entry.hydrated = false;
    }
    persist();
  }

  function getLatest(partId) {
    const e = entries.get(partId);
    return e && e.revisions.length > 0 ? e.revisions[e.revisions.length - 1].metrics : null;
  }

  function getPrevious(partId) {
    const e = entries.get(partId);
    return e && e.revisions.length >= 2 ? e.revisions[e.revisions.length - 2].metrics : null;
  }

  function getDiff(partId) {
    const prev = getPrevious(partId);
    const curr = getLatest(partId);
    return prev && curr ? diffMetrics(prev, curr) : null;
  }

  function hasChange(partId) {
    return hasMetricsChange(getDiff(partId));
  }

  function getRevisionCount(partId) {
    return entries.get(partId)?.count || 0;
  }

  function formatBadgeForPart(partId) {
    return formatDeltaBadge(getDiff(partId));
  }

  return {
    record,
    remove,
    clear,
    resetBaseline,
    getLatest,
    getPrevious,
    getDiff,
    hasChange,
    getRevisionCount,
    formatDeltaBadge: formatBadgeForPart,
  };
}

function buildVertexNormals(geometry) {
  const pos = geometry?.attributes?.position;
  if (!pos || pos.count === 0) return new Float32Array(0);
  const existing = geometry.attributes.normal;
  if (existing && existing.count === pos.count) {
    const out = new Float32Array(pos.count * 3);
    for (let i = 0; i < pos.count; i++) {
      const i3 = i * 3;
      const nx = existing.getX(i), ny = existing.getY(i), nz = existing.getZ(i);
      const len = Math.hypot(nx, ny, nz);
      if (len > 1e-12) {
        out[i3] = nx / len;
        out[i3 + 1] = ny / len;
        out[i3 + 2] = nz / len;
      }
    }
    return out;
  }

  const out = new Float32Array(pos.count * 3);
  const idx = geometry.index;
  const tris = idx ? Math.floor(idx.count / 3) : Math.floor(pos.count / 3);
  for (let t = 0; t < tris; t++) {
    const t3 = t * 3;
    const i0 = idx ? idx.getX(t3) : t3;
    const i1 = idx ? idx.getX(t3 + 1) : t3 + 1;
    const i2 = idx ? idx.getX(t3 + 2) : t3 + 2;
    const ax = pos.getX(i0), ay = pos.getY(i0), az = pos.getZ(i0);
    const ux = pos.getX(i1) - ax, uy = pos.getY(i1) - ay, uz = pos.getZ(i1) - az;
    const vx = pos.getX(i2) - ax, vy = pos.getY(i2) - ay, vz = pos.getZ(i2) - az;
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    const a3 = i0 * 3, b3 = i1 * 3, c3 = i2 * 3;
    out[a3] += nx; out[a3 + 1] += ny; out[a3 + 2] += nz;
    out[b3] += nx; out[b3 + 1] += ny; out[b3 + 2] += nz;
    out[c3] += nx; out[c3 + 1] += ny; out[c3 + 2] += nz;
  }
  for (let i = 0; i < pos.count; i++) {
    const i3 = i * 3;
    const len = Math.hypot(out[i3], out[i3 + 1], out[i3 + 2]);
    if (len > 1e-12) {
      out[i3] /= len;
      out[i3 + 1] /= len;
      out[i3 + 2] /= len;
    }
  }
  return out;
}

function deviationToRgb(signedMm, maxAbsMm, out, offset) {
  const t = Math.max(-1, Math.min(1, signedMm / maxAbsMm));
  // shrinkage (-1) -> blue, ~0 -> neutral/green, growth (+1) -> red
  const gR = 0.20, gG = 0.78, gB = 0.45;
  if (t < 0) {
    const u = -t;
    out[offset] = gR + (0.15 - gR) * u;
    out[offset + 1] = gG + (0.39 - gG) * u;
    out[offset + 2] = gB + (0.92 - gB) * u;
  } else {
    const u = t;
    out[offset] = gR + (0.92 - gR) * u;
    out[offset + 1] = gG + (0.22 - gG) * u;
    out[offset + 2] = gB + (0.22 - gB) * u;
  }
}

export function computeMeshDeviationColors(currGeometry, prevGeometry, { maxAbsMm = 2.0 } = {}) {
  const safeMaxAbs = Number.isFinite(maxAbsMm) && maxAbsMm > 0 ? maxAbsMm : 2.0;
  const currPos = currGeometry?.attributes?.position;
  const prevPos = prevGeometry?.attributes?.position;
  const currCount = currPos?.count || 0;
  const prevCount = prevPos?.count || 0;
  const colors = new Float32Array(currCount * 3);

  if (currCount === 0 || prevCount === 0) {
    for (let i = 0; i < currCount; i++) {
      deviationToRgb(0, safeMaxAbs, colors, i * 3);
    }
    return { colors, minMm: 0, maxMm: 0, rmsMm: 0, maxAbsMm: safeMaxAbs };
  }

  let pMinX = Infinity, pMinY = Infinity, pMinZ = Infinity;
  let pMaxX = -Infinity, pMaxY = -Infinity, pMaxZ = -Infinity;
  const prevCoords = new Float32Array(prevCount * 3);
  for (let i = 0; i < prevCount; i++) {
    const x = prevPos.getX(i), y = prevPos.getY(i), z = prevPos.getZ(i);
    const i3 = i * 3;
    prevCoords[i3] = x; prevCoords[i3 + 1] = y; prevCoords[i3 + 2] = z;
    if (x < pMinX) pMinX = x; if (x > pMaxX) pMaxX = x;
    if (y < pMinY) pMinY = y; if (y > pMaxY) pMaxY = y;
    if (z < pMinZ) pMinZ = z; if (z > pMaxZ) pMaxZ = z;
  }
  const prevNormals = buildVertexNormals(prevGeometry);

  const maxSpan = Math.max(pMaxX - pMinX, pMaxY - pMinY, pMaxZ - pMinZ, 1);
  const cellSize = Math.max(safeMaxAbs * 1.25, maxSpan / 32, 0.25);
  const invCell = 1 / cellSize;

  // Spatial hash grid using an Int32Array linked list to avoid per-cell array allocations
  const heads = new Map();
  const next = new Int32Array(prevCount);
  next.fill(-1);
  const hashCell = (ix, iy, iz) => ((ix * 73856093) ^ (iy * 19349663) ^ (iz * 83492791)) | 0;

  for (let i = 0; i < prevCount; i++) {
    const i3 = i * 3;
    const ix = Math.floor((prevCoords[i3] - pMinX) * invCell);
    const iy = Math.floor((prevCoords[i3 + 1] - pMinY) * invCell);
    const iz = Math.floor((prevCoords[i3 + 2] - pMinZ) * invCell);
    const key = hashCell(ix, iy, iz);
    const head = heads.get(key);
    if (head !== undefined) next[i] = head;
    heads.set(key, i);
  }

  const fallbackStride = Math.max(1, Math.floor(prevCount / 256));
  const tieEps = 1e-4;
  let minMm = Infinity;
  let maxMm = -Infinity;
  let sumSq = 0;

  for (let i = 0; i < currCount; i++) {
    const vx = currPos.getX(i), vy = currPos.getY(i), vz = currPos.getZ(i);
    const cx = Math.floor((vx - pMinX) * invCell);
    const cy = Math.floor((vy - pMinY) * invCell);
    const cz = Math.floor((vz - pMinZ) * invCell);

    let bestDistSq = Infinity;
    let bestSigned = 0;
    let bestAbsDot = -1;
    let found = false;

    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          let p = heads.get(hashCell(cx + dx, cy + dy, cz + dz));
          while (p !== undefined && p !== -1) {
            const p3 = p * 3;
            const ex = vx - prevCoords[p3];
            const ey = vy - prevCoords[p3 + 1];
            const ez = vz - prevCoords[p3 + 2];
            const d2 = ex * ex + ey * ey + ez * ez;
            if (d2 < bestDistSq - tieEps) {
              bestDistSq = d2;
              const dot = ex * prevNormals[p3] + ey * prevNormals[p3 + 1] + ez * prevNormals[p3 + 2];
              bestAbsDot = Math.abs(dot);
              bestSigned = d2 < 1e-12 ? 0 : Math.sqrt(d2) * (dot >= 0 ? 1 : -1);
              found = true;
            } else if (found && Math.abs(d2 - bestDistSq) <= tieEps) {
              const dot = ex * prevNormals[p3] + ey * prevNormals[p3 + 1] + ez * prevNormals[p3 + 2];
              const absDot = Math.abs(dot);
              if (absDot > bestAbsDot) {
                bestAbsDot = absDot;
                bestSigned = d2 < 1e-12 ? 0 : Math.sqrt(d2) * (dot >= 0 ? 1 : -1);
              }
            }
            p = next[p];
          }
        }
      }
    }

    if (!found) {
      for (let p = 0; p < prevCount; p += fallbackStride) {
        const p3 = p * 3;
        const ex = vx - prevCoords[p3];
        const ey = vy - prevCoords[p3 + 1];
        const ez = vz - prevCoords[p3 + 2];
        const d2 = ex * ex + ey * ey + ez * ez;
        if (d2 < bestDistSq) {
          bestDistSq = d2;
          const dot = ex * prevNormals[p3] + ey * prevNormals[p3 + 1] + ez * prevNormals[p3 + 2];
          bestSigned = d2 < 1e-12 ? 0 : Math.sqrt(d2) * (dot >= 0 ? 1 : -1);
        }
      }
    }

    if (bestSigned < minMm) minMm = bestSigned;
    if (bestSigned > maxMm) maxMm = bestSigned;
    sumSq += bestSigned * bestSigned;
    deviationToRgb(bestSigned, safeMaxAbs, colors, i * 3);
  }

  return {
    colors,
    minMm: Number.isFinite(minMm) ? minMm : 0,
    maxMm: Number.isFinite(maxMm) ? maxMm : 0,
    rmsMm: Math.sqrt(sumSq / currCount),
    maxAbsMm: safeMaxAbs,
  };
}

export function renderDeltaCard(containerEl, history, partId, { densityGCm3, material } = {}) {
  if (!containerEl) return;
  const diff = history?.getDiff(partId);
  const latest = history?.getLatest(partId);
  if (!diff || !latest || !hasMetricsChange(diff)) {
    containerEl.classList.add('hidden');
    containerEl.replaceChildren();
    return;
  }

  const revCount = history.getRevisionCount(partId);
  const density = Number.isFinite(densityGCm3) && densityGCm3 > 0 ? densityGCm3 : PLA_DENSITY_G_CM3;
  const massG = estimateMassGrams(latest.volumeMm3, density);
  const dMassG = estimateMassGrams(Math.abs(diff.dVol), density) * (diff.dVol < 0 ? -1 : 1);

  const volPctStr = diff.dVolPct != null ? ` (${fmtSigned(diff.dVolPct, 1)}%)` : '';
  const sizeStr = `X ${fmtSigned(diff.dSize.x, 2)} · Y ${fmtSigned(diff.dSize.y, 2)} · Z ${fmtSigned(diff.dSize.z, 2)} mm`;

  const boundBits = [];
  for (const [ax, lbl] of [['x', 'X'], ['y', 'Y'], ['z', 'Z']]) {
    const lo = diff.dMin[ax];
    const hi = diff.dMax[ax];
    if (Math.abs(lo) >= 0.005 || Math.abs(hi) >= 0.005) {
      boundBits.push(`${lbl} ${fmtSigned(lo, 2)}..${fmtSigned(hi, 2)}`);
    }
  }
  const boundsStr = boundBits.length ? `${boundBits.join(' · ')} mm` : 'unchanged';

  const volStr = `${fmtSigned(diff.dVol, 1)} mm³${volPctStr}`;
  const areaStr = `${fmtSigned(diff.dArea || 0, 1)} mm²`;
  const comStr = `${(diff.dComMm || 0).toFixed(2)} mm`;
  const matLabel = typeof material === 'string' && material.trim() ? `${material.trim()} @ ` : '@ ';
  const massStr = `${massG.toFixed(2)} g (${fmtSigned(dMassG, 2)} g) ${matLabel}${density} g/cm³`;

  const head = document.createElement('div');
  head.className = 'delta-card-head';
  const title = document.createElement('span');
  title.className = 'delta-card-title';
  title.textContent = 'Δ since last rebuild';
  const rev = document.createElement('span');
  rev.className = 'badge badge-live';
  rev.textContent = `rev ${revCount}`;
  head.append(title, rev);

  if (diff.watertightRegressed) {
    const warn = document.createElement('span');
    warn.className = 'badge delta-nonmanifold';
    warn.textContent = 'Non-manifold!';
    warn.style.cssText = 'background:#dc2626;color:#fff;font-weight:700;';
    head.append(warn);
  } else if (diff.closedChanged && latest.closed === true) {
    const ok = document.createElement('span');
    ok.className = 'badge delta-watertight';
    ok.textContent = 'Watertight';
    ok.style.cssText = 'background:#16a34a;color:#fff;font-weight:600;';
    head.append(ok);
  }

  const grid = document.createElement('div');
  grid.className = 'delta-grid';
  const rows = [
    ['ΔSize', sizeStr],
    ['ΔBounds', boundsStr],
    ['ΔVol', volStr],
    ['ΔArea', areaStr],
    ['ΔCoM', comStr],
    ['Mass', massStr],
  ];
  for (const [k, v] of rows) {
    const kEl = document.createElement('div');
    kEl.className = 'meta-k';
    kEl.textContent = k;
    const vEl = document.createElement('div');
    vEl.className = 'meta-v';
    vEl.textContent = v;
    grid.append(kEl, vEl);
  }

  containerEl.replaceChildren(head, grid);
  containerEl.classList.remove('hidden');
}

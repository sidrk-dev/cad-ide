// Per-part geometry metrics & rebuild delta tracking (metrics only; geometries are not retained).

export const PLA_DENSITY_G_CM3 = 1.24;

const MAX_CLOSED_CHECK_TRIS = 40000;
const VERTEX_QUANT = 1e4; // 0.0001 mm
const EDGE_STRIDE = 67108864; // 2^26, keeps lo * EDGE_STRIDE + hi exact in IEEE-754

export function estimateMassGrams(volumeMm3, densityGCm3 = PLA_DENSITY_G_CM3) {
  if (!Number.isFinite(volumeMm3) || volumeMm3 <= 0) return 0;
  return (volumeMm3 / 1000) * densityGCm3;
}

export function computeMeshMetrics(geometry) {
  const pos = geometry?.attributes?.position;
  if (!pos || pos.count === 0) {
    return {
      volumeMm3: 0,
      areaMm2: 0,
      tris: 0,
      min: { x: 0, y: 0, z: 0 },
      max: { x: 0, y: 0, z: 0 },
      size: { x: 0, y: 0, z: 0 },
      closed: false,
    };
  }

  const idx = geometry.index;
  const tris = idx ? Math.floor(idx.count / 3) : Math.floor(pos.count / 3);
  if (tris <= 0) {
    return {
      volumeMm3: 0,
      areaMm2: 0,
      tris: 0,
      min: { x: 0, y: 0, z: 0 },
      max: { x: 0, y: 0, z: 0 },
      size: { x: 0, y: 0, z: 0 },
      closed: false,
    };
  }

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

  const checkClosed = tris <= MAX_CLOSED_CHECK_TRIS;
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

      signedVol6 +=
        rax * (rby * rcz - rbz * rcy) +
        ray * (rbz * rcx - rbx * rcz) +
        raz * (rbx * rcy - rby * rcx);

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

      signedVol6 +=
        rax * (rby * rcz - rbz * rcy) +
        ray * (rbz * rcx - rbx * rcz) +
        raz * (rbx * rcy - rby * rcx);

      const ux = bx - ax, uy = by - ay, uz = bz - az;
      const vx = cx - ax, vy = cy - ay, vz = cz - az;
      const nx = uy * vz - uz * vy;
      const ny = uz * vx - ux * vz;
      const nz = ux * vy - uy * vx;
      area2 += Math.hypot(nx, ny, nz);
    }
  }

  const out = {
    volumeMm3: Math.abs(signedVol6) / 6,
    areaMm2: area2 * 0.5,
    tris,
    min: { x: minX, y: minY, z: minZ },
    max: { x: maxX, y: maxY, z: maxZ },
    size: { x: maxX - minX, y: maxY - minY, z: maxZ - minZ },
  };
  if (checkClosed) {
    out.closed = edgeBalance.size === 0;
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

  return {
    dVol,
    dVolPct,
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
  };
}

export function hasMetricsChange(diff, eps = 1e-4) {
  if (!diff) return false;
  if (Math.abs(diff.dVol) > 1e-3) return true;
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

  if (bits.length === 0 && diff.dTris !== 0) {
    bits.push(`ΔTris ${diff.dTris > 0 ? '+' : ''}${diff.dTris}`);
  }

  return bits.slice(0, 3).join(' · ');
}

export function createPartHistory({ maxRevisions = 8 } = {}) {
  const cap = Math.max(2, Number(maxRevisions) || 8);
  const entries = new Map(); // partId -> { revisions: [{ metrics, timestamp }], count: number }

  function record(partId, geometry, { timestamp = Date.now(), isLive = false } = {}) {
    const metrics = computeMeshMetrics(geometry);
    const snap = { metrics, timestamp };
    const existing = entries.get(partId);

    if (!existing || !isLive) {
      entries.set(partId, { revisions: [snap], count: 1 });
      return metrics;
    }

    existing.revisions.push(snap);
    existing.count += 1;
    if (existing.revisions.length > cap) {
      existing.revisions.splice(0, existing.revisions.length - cap);
    }
    return metrics;
  }

  function remove(partId) {
    entries.delete(partId);
  }

  function clear() {
    entries.clear();
  }

  function resetBaseline() {
    for (const entry of entries.values()) {
      const latest = entry.revisions[entry.revisions.length - 1];
      entry.revisions = latest ? [latest] : [];
      entry.count = latest ? 1 : 0;
    }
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

export function renderDeltaCard(containerEl, history, partId) {
  if (!containerEl) return;
  const diff = history?.getDiff(partId);
  const latest = history?.getLatest(partId);
  if (!diff || !latest || !hasMetricsChange(diff)) {
    containerEl.classList.add('hidden');
    containerEl.replaceChildren();
    return;
  }

  const revCount = history.getRevisionCount(partId);
  const massG = estimateMassGrams(latest.volumeMm3);
  const dMassG = estimateMassGrams(Math.abs(diff.dVol)) * (diff.dVol < 0 ? -1 : 1);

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
  const massStr = `${massG.toFixed(2)} g (${fmtSigned(dMassG, 2)} g) @ ${PLA_DENSITY_G_CM3} g/cm³`;

  const head = document.createElement('div');
  head.className = 'delta-card-head';
  const title = document.createElement('span');
  title.className = 'delta-card-title';
  title.textContent = 'Δ since last rebuild';
  const rev = document.createElement('span');
  rev.className = 'badge badge-live';
  rev.textContent = `rev ${revCount}`;
  head.append(title, rev);

  const grid = document.createElement('div');
  grid.className = 'delta-grid';
  const rows = [
    ['ΔSize', sizeStr],
    ['ΔBounds', boundsStr],
    ['ΔVol', volStr],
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

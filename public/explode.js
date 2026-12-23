// Group-aware explode, fastener pull-out along R8 insertion.csv axes,
// pose-composed explode offsets, and Inspector Assembly card with blocker tinting.
import { Box3, Vector3 } from 'three';

export const EXPLODE_MODES = Object.freeze({
  GROUP: 'group',
  FASTENER: 'fastener',
  RADIAL: 'radial',
});

export const EXPLODE_MODE_LABELS = Object.freeze({
  group: 'By group',
  fastener: 'Fastener pull-out',
  radial: 'Radial',
});

export const FASTENER_INSERTION_KINDS = new Set([
  'screw',
  'nut',
  'rod or hex bolt',
  'washer',
  'dowel',
]);

const SUBASSEMBLY_KINDS = new Set(['tower', 'link', 'forearm']);
const TINT_BLOCKER_CLOSED = '#dc2626'; // red — blocks when assembly is closed
const TINT_BLOCKER_KEY = '#d97706';    // amber — blocks straight hex key only

const _tmpBox = new Box3();
const _tmpVec = new Vector3();

function toXYZ(v) {
  if (!v) return [0, 0, 0];
  if (Array.isArray(v)) return [Number(v[0]) || 0, Number(v[1]) || 0, Number(v[2]) || 0];
  return [Number(v.x) || 0, Number(v.y) || 0, Number(v.z) || 0];
}

function isValidAxis(axis) {
  return (
    Array.isArray(axis) &&
    axis.length === 3 &&
    axis.every((n) => typeof n === 'number' && Number.isFinite(n)) &&
    Math.hypot(axis[0], axis[1], axis[2]) > 1e-9
  );
}

function isFastenerEntry(entry) {
  if (!entry || !isValidAxis(entry.axis)) return false;
  const k = String(entry.kind || '').trim().toLowerCase();
  return !SUBASSEMBLY_KINDS.has(k);
}

function isPrimaryBoltKind(entry) {
  const k = String(entry?.kind || '').trim().toLowerCase();
  return k === 'screw' || k === 'rod or hex bolt';
}

export function getGroupKey(rec) {
  const idx = rec?.meta?.groupIndex;
  if (Number.isInteger(idx) && idx >= 0 && idx !== 999) return idx;
  return String(rec?.meta?.group || 'Parts');
}

// Transform a world-space direction vector into a group's local frame using
// the transpose of the upper-left 3x3 rotation block of a rigid SE(3) Matrix4.
export function transformDirByInverseRotation(dir, matrix4) {
  const [wx, wy, wz] = toXYZ(dir);
  const e = matrix4?.elements;
  if (!e || e.length < 16) return [wx, wy, wz];
  return [
    e[0] * wx + e[1] * wy + e[2] * wz,
    e[4] * wx + e[5] * wy + e[6] * wz,
    e[8] * wx + e[9] * wy + e[10] * wz,
  ];
}

function transformPoint(pt, matrix4) {
  const [x, y, z] = toXYZ(pt);
  const e = matrix4?.elements;
  if (!e || e.length < 16) return [x, y, z];
  return [
    e[0] * x + e[4] * y + e[8] * z + e[12],
    e[1] * x + e[5] * y + e[9] * z + e[13],
    e[2] * x + e[6] * y + e[10] * z + e[14],
  ];
}

// Resolve a fastener's pull-out unit axis:
// 1. Direct row in insertion.csv (non-subassembly kind).
// 2. Matching bolt row by name derivation / prefix (e.g. FooNut -> Foo, J1Nut00 -> J1Bolt00).
// 3. Radial direction from assembly center to part center.
export function resolveFastenerAxis(partName, partCenter, assemblyCenter, insertionByPart = null) {
  const name = String(partName || '').trim();
  const map = insertionByPart && typeof insertionByPart === 'object' ? insertionByPart : null;

  if (map && name) {
    const direct = map[name];
    if (isFastenerEntry(direct)) {
      return { axis: [...direct.axis], source: 'direct', entry: direct };
    }

    // Direct derived candidate bolt names
    const candidates = [];
    const stripped = name.replace(/(?:BackWasher|Washer|Nut\d*|_nut\d*|_washer\d*)$/i, '');
    if (stripped && stripped !== name) candidates.push(stripped);
    if (/Nut/i.test(name)) {
      candidates.push(name.replace(/Nut/i, 'Bolt'));
      candidates.push(name.replace(/Nut/i, 'Screw'));
    }
    if (/Washer/i.test(name)) {
      candidates.push(name.replace(/(?:Back)?Washer/i, ''));
    }

    for (const cand of candidates) {
      const hit = map[cand];
      if (isFastenerEntry(hit)) {
        return { axis: [...hit.axis], source: 'bolt', matchedBolt: cand, entry: hit };
      }
    }

    // Longest-prefix match against fastener entries (e.g. Foo -> FooNut, CheekTie0 -> CheekTie0Nut0)
    let bestKey = null;
    let bestEntry = null;
    for (const [key, entry] of Object.entries(map)) {
      if (key.length < 3 || key.length >= name.length) continue;
      if (!name.startsWith(key)) continue;
      if (!isFastenerEntry(entry)) continue;
      const betterKind = isPrimaryBoltKind(entry) && !isPrimaryBoltKind(bestEntry);
      const sameKind = isPrimaryBoltKind(entry) === isPrimaryBoltKind(bestEntry);
      if (!bestEntry || betterKind || (sameKind && key.length > bestKey.length)) {
        bestKey = key;
        bestEntry = entry;
      }
    }
    if (bestEntry) {
      return { axis: [...bestEntry.axis], source: 'bolt', matchedBolt: bestKey, entry: bestEntry };
    }
  }

  // Radial fallback
  const [px, py, pz] = toXYZ(partCenter);
  const [cx, cy, cz] = toXYZ(assemblyCenter);
  const dx = px - cx;
  const dy = py - cy;
  const dz = pz - cz;
  const len = Math.hypot(dx, dy, dz);
  if (len > 1e-6) {
    return { axis: [dx / len, dy / len, dz / len], source: 'radial', entry: null };
  }
  return { axis: [0, 0, 1], source: 'radial', entry: null };
}

// Compute union bounding-box centroids per group and overall assembly center/radius
// in posed world coordinates (or home coordinates when poseMatrices is null).
export function computeGroupCentroids(parts, poseMatrices = null) {
  const groupBoxes = new Map();
  const assemblyBox = new Box3();
  let count = 0;

  for (const rec of parts || []) {
    if (!rec) continue;
    const gKey = getGroupKey(rec);
    const gIdx = rec.meta?.groupIndex;
    const poseMat = poseMatrices && Number.isInteger(gIdx) ? poseMatrices[gIdx] : null;

    let partBox;
    if (rec.bbox && typeof rec.bbox.clone === 'function') {
      partBox = _tmpBox.copy(rec.bbox);
      if (poseMat) partBox.applyMatrix4(poseMat);
    } else {
      const [px, py, pz] = transformPoint(rec.center, poseMat);
      _tmpVec.set(px, py, pz);
      partBox = _tmpBox.setFromCenterAndSize(_tmpVec, new Vector3(0, 0, 0));
    }

    let gBox = groupBoxes.get(gKey);
    if (!gBox) {
      gBox = new Box3();
      groupBoxes.set(gKey, gBox);
    }
    gBox.union(partBox);
    assemblyBox.union(partBox);
    count++;
  }

  const byGroup = new Map();
  const c = new Vector3();
  for (const [gKey, gBox] of groupBoxes) {
    gBox.getCenter(c);
    byGroup.set(gKey, [c.x, c.y, c.z]);
  }

  if (count === 0 || assemblyBox.isEmpty()) {
    return { assemblyCenter: [0, 0, 0], assemblyRadius: 100, byGroup };
  }
  assemblyBox.getCenter(c);
  const size = assemblyBox.getSize(new Vector3());
  const assemblyRadius = Math.max(size.length() * 0.5, 10);
  return {
    assemblyCenter: [c.x, c.y, c.z],
    assemblyRadius,
    byGroup,
  };
}

// Compute the group-local mesh.position offset [x, y, z] for a part.
// Because meshes live inside poseGroups[groupIndex] whose matrix is T_g:
//   v_world = T_g * (v + localOffset) = T_g * v + R_g * localOffset.
// - In "group" and "radial" modes, we compute the outward vector in posed world
//   space and rotate it by R_g^T into group-local space, so world displacement
//   is radially outward from the posed assembly center while every part in a
//   group moves rigidly together.
// - In "fastener" mode, insertion axes from insertion.csv are defined in each
//   group's home frame, so applying axis * pullDist directly in group-local
//   space automatically pulls fasteners straight along their posed screw axes!
export function computeExplodeOffset(rec, ctx) {
  const factor = Number(ctx?.factor) || 0;
  if (!rec || factor <= 0.001) return [0, 0, 0];

  const mode = ctx?.mode || EXPLODE_MODES.GROUP;
  const poseMatrices = ctx?.poseMatrices || null;
  const gIdx = rec.meta?.groupIndex;
  const poseMat = poseMatrices && Number.isInteger(gIdx) ? poseMatrices[gIdx] : null;
  const ac = toXYZ(ctx?.assemblyCenter);

  if (mode === EXPLODE_MODES.GROUP) {
    const gKey = getGroupKey(rec);
    // A single group has nothing to move apart from, so its parts move on their own.
    const gCenter = (ctx?.groupCentroids?.size !== 1 && ctx?.groupCentroids?.get(gKey)) || transformPoint(rec.center, poseMat);
    const scale = factor * 0.9;
    const dWorld = [
      (gCenter[0] - ac[0]) * scale,
      (gCenter[1] - ac[1]) * scale,
      (gCenter[2] - ac[2]) * scale,
    ];
    return transformDirByInverseRotation(dWorld, poseMat);
  }

  if (mode === EXPLODE_MODES.FASTENER) {
    const partName = rec.meta?.name || '';
    const insertionByPart = ctx?.insertionByPart || null;
    const directEntry = insertionByPart?.[partName] || null;
    const isFast = Boolean(
      ctx?.isFastener?.(rec) ||
      FASTENER_INSERTION_KINDS.has(String(directEntry?.kind || '').toLowerCase())
    );
    if (!isFast) return [0, 0, 0];

    const radius = Number(ctx?.assemblyRadius) || 100;
    const pullDist = Math.max(25, Math.min(140, radius * 0.24)) * factor;
    const resolved = resolveFastenerAxis(partName, rec.center, ac, insertionByPart);

    if (resolved.source === 'radial') {
      const cWorld = transformPoint(rec.center, poseMat);
      const dx = cWorld[0] - ac[0];
      const dy = cWorld[1] - ac[1];
      const dz = cWorld[2] - ac[2];
      const len = Math.hypot(dx, dy, dz);
      const dirWorld = len > 1e-6 ? [dx / len, dy / len, dz / len] : [0, 0, 1];
      const dirLocal = transformDirByInverseRotation(dirWorld, poseMat);
      return [dirLocal[0] * pullDist, dirLocal[1] * pullDist, dirLocal[2] * pullDist];
    }

    const [ax, ay, az] = resolved.axis;
    return [ax * pullDist, ay * pullDist, az * pullDist];
  }

  // Legacy radial mode
  const cWorld = transformPoint(rec.center, poseMat);
  const scale = factor * 0.9;
  const dWorld = [
    (cWorld[0] - ac[0]) * scale,
    (cWorld[1] - ac[1]) * scale,
    (cWorld[2] - ac[2]) * scale,
  ];
  return transformDirByInverseRotation(dWorld, poseMat);
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function formatAxisLabel(entry) {
  if (!entry) return '—';
  const raw = String(entry.loadFrom || '').trim();
  if (/^[+-][XYZ]$/i.test(raw)) return raw.toUpperCase();
  if (isValidAxis(entry.axis)) {
    return `[${entry.axis.map((n) => n.toFixed(2)).join(', ')}]`;
  }
  return raw || '—';
}

export function createExplodeController(viewerApi) {
  const slider = document.getElementById('explode-slider');
  const valEl = document.getElementById('explode-val');
  const modeSel = document.getElementById('explode-mode');
  const assemblyCardEl = document.getElementById('insp-assembly-card');

  let mode = EXPLODE_MODES.GROUP;
  let factor = 0;
  let currentModelId = null;
  let insertionData = { available: false, rows: [], byPart: {}, revision: 'empty' };
  let fetchSeq = 0;
  let cachedCentroids = null;

  // Blocker tint state for the Inspector Assembly card
  let activeBlockerPartName = null;
  let blockersHighlighted = false;
  const blockerTintedIds = new Set();

  function invalidateCache() {
    cachedCentroids = null;
  }

  function ensureCentroids() {
    if (!cachedCentroids) {
      const parts = viewerApi.getParts();
      const poseMatrices = typeof viewerApi.getPoseMatrices === 'function' ? viewerApi.getPoseMatrices() : null;
      cachedCentroids = computeGroupCentroids(parts, poseMatrices);
    }
    return cachedCentroids;
  }

  function buildContext() {
    const info = ensureCentroids();
    const poseMatrices = typeof viewerApi.getPoseMatrices === 'function' ? viewerApi.getPoseMatrices() : null;
    const bounds = typeof viewerApi.getAssemblyBounds === 'function' ? viewerApi.getAssemblyBounds() : null;
    const hasPose = Boolean(poseMatrices);
    return {
      mode,
      factor,
      assemblyCenter: hasPose ? info.assemblyCenter : (bounds?.center || info.assemblyCenter),
      assemblyRadius: hasPose ? info.assemblyRadius : (bounds?.radius || info.assemblyRadius),
      groupCentroids: info.byGroup,
      insertionByPart: insertionData?.byPart || null,
      poseMatrices,
      isFastener: (rec) => (typeof viewerApi.isPartFastener === 'function' ? viewerApi.isPartFastener(rec) : false),
    };
  }

  function applyForPart(rec, ctx = null) {
    if (!rec?.mesh) return;
    if (factor <= 0.001) {
      rec.mesh.position.set(0, 0, 0);
    } else {
      const [ox, oy, oz] = computeExplodeOffset(rec, ctx || buildContext());
      rec.mesh.position.set(ox, oy, oz);
    }
    if (rec.ghostMesh) rec.ghostMesh.position.copy(rec.mesh.position);
  }

  function applyAll() {
    invalidateCache();
    const ctx = factor > 0.001 ? buildContext() : null;
    for (const rec of viewerApi.getParts()) {
      applyForPart(rec, ctx);
    }
    if (typeof viewerApi.updateSelectionBox === 'function') {
      viewerApi.updateSelectionBox();
    }
  }

  function syncControlsUI() {
    if (modeSel && modeSel.value !== mode) {
      modeSel.value = mode;
    }
    const pct = Math.round(factor * 100);
    if (slider && Number(slider.value) !== pct) {
      slider.value = String(pct);
    }
    if (valEl) {
      valEl.textContent = `${pct}%`;
    }
  }

  function setMode(nextMode, { notify = false } = {}) {
    const valid = Object.values(EXPLODE_MODES).includes(nextMode) ? nextMode : EXPLODE_MODES.GROUP;
    mode = valid;
    syncControlsUI();
    applyAll();
    if (notify) {
      viewerApi.showToast(`explode mode: ${EXPLODE_MODE_LABELS[mode] || mode}`);
    }
  }

  function setFactor(nextFactor) {
    const clamped = Math.max(0, Math.min(1, Number(nextFactor) || 0));
    factor = clamped;
    syncControlsUI();
    applyAll();
  }

  // ---- Inspector Assembly Card & Blocker Highlighting ----

  function clearBlockerTints() {
    if (blockerTintedIds.size > 0) {
      for (const id of blockerTintedIds) {
        viewerApi.setPartTint(id, null);
      }
      blockerTintedIds.clear();
    }
    blockersHighlighted = false;
  }

  function highlightBlockersFor(entry) {
    clearBlockerTints();
    if (!entry) return;
    const closedSet = new Set(entry.blockedByIfClosed || []);
    const keyOnly = (entry.straightKeyBlockers || []).filter((name) => !closedSet.has(name));

    let found = 0;
    const missing = [];

    for (const name of closedSet) {
      const rec = viewerApi.getPartByName(name);
      if (rec) {
        viewerApi.setPartTint(rec.id, TINT_BLOCKER_CLOSED);
        blockerTintedIds.add(rec.id);
        found++;
      } else {
        missing.push(name);
      }
    }
    for (const name of keyOnly) {
      const rec = viewerApi.getPartByName(name);
      if (rec) {
        viewerApi.setPartTint(rec.id, TINT_BLOCKER_KEY);
        blockerTintedIds.add(rec.id);
        found++;
      } else {
        missing.push(name);
      }
    }

    blockersHighlighted = blockerTintedIds.size > 0;
    if (found > 0) {
      viewerApi.showToast(
        missing.length > 0
          ? `highlighted ${found} blocker${found === 1 ? '' : 's'} (${missing.length} not loaded)`
          : `highlighted ${found} blocker${found === 1 ? '' : 's'}`
      );
    } else if (missing.length > 0) {
      viewerApi.showToast(`blockers not loaded: ${missing.slice(0, 4).join(', ')}`);
    }
  }

  function renderAssemblyCard(primaryRec) {
    const nextName = primaryRec?.meta?.name || null;
    if (nextName !== activeBlockerPartName) {
      clearBlockerTints();
      activeBlockerPartName = nextName;
    }

    if (!assemblyCardEl) return;
    const entry = nextName ? insertionData?.byPart?.[nextName] : null;
    if (!entry) {
      assemblyCardEl.classList.add('hidden');
      assemblyCardEl.replaceChildren();
      return;
    }

    assemblyCardEl.classList.remove('hidden');
    const frag = document.createDocumentFragment();

    const head = el('div', 'assembly-card-head');
    head.append(
      el('span', 'assembly-card-title', 'Assembly'),
      el('span', 'assembly-kind-badge', entry.kind || 'part')
    );
    if (entry.elbowDeg) {
      head.append(el('span', 'assembly-elbow-badge', `elbow ${entry.elbowDeg}°`));
    }
    frag.append(head);

    const grid = el('div', 'assembly-card-grid');
    grid.append(
      el('div', 'assembly-k', 'Load from'),
      el('div', 'assembly-v assembly-axis', formatAxisLabel(entry))
    );
    if (entry.stage) {
      grid.append(
        el('div', 'assembly-k', 'Stage'),
        el('div', 'assembly-v', entry.stage)
      );
    }
    frag.append(grid);

    const closedBlockers = entry.blockedByIfClosed || [];
    const keyBlockers = entry.straightKeyBlockers || [];
    const allUnique = Array.from(new Set([...closedBlockers, ...keyBlockers]));

    if (allUnique.length > 0) {
      const blockersBox = el('div', 'assembly-blockers');
      if (closedBlockers.length > 0) {
        const row = el('div', 'assembly-blocker-row');
        row.append(el('span', 'assembly-blocker-label closed', 'Blocked if closed:'));
        row.append(el('span', 'assembly-blocker-list', closedBlockers.join(', ')));
        blockersBox.append(row);
      }
      const keyOnly = keyBlockers.filter((n) => !closedBlockers.includes(n));
      if (keyOnly.length > 0) {
        const row = el('div', 'assembly-blocker-row');
        row.append(el('span', 'assembly-blocker-label key', 'Straight-key only:'));
        row.append(el('span', 'assembly-blocker-list', keyOnly.join(', ')));
        blockersBox.append(row);
      }
      frag.append(blockersBox);
    }

    const actions = el('div', 'assembly-card-actions');
    const btn = el(
      'button',
      `mini-btn assembly-highlight-btn${blockersHighlighted ? ' active' : ''}`,
      allUnique.length === 0
        ? 'No blockers'
        : blockersHighlighted
          ? `Clear blockers (${allUnique.length})`
          : `Highlight blockers (${allUnique.length})`
    );
    btn.disabled = allUnique.length === 0;
    btn.title = allUnique.length > 0
      ? 'Tint parts blocking insertion (red = closed assembly, amber = straight key)'
      : 'No insertion blockers recorded';
    btn.addEventListener('click', () => {
      if (blockersHighlighted) {
        clearBlockerTints();
      } else {
        highlightBlockersFor(entry);
      }
      renderAssemblyCard(primaryRec);
    });
    actions.append(btn);
    frag.append(actions);

    if (Array.isArray(entry.extraRows) && entry.extraRows.length > 0) {
      const extraText = entry.extraRows
        .map((r) => `${r.kind} (${formatAxisLabel(r)}${r.stage ? ` · ${r.stage}` : ''})`)
        .join('; ');
      frag.append(el('div', 'assembly-extra', `Also: ${extraText}`));
    }

    assemblyCardEl.replaceChildren(frag);
  }

  // ---- Server Data Loading ----

  async function fetchInsertion(modelId) {
    if (!modelId) {
      insertionData = { available: false, rows: [], byPart: {}, revision: 'empty' };
      if (mode === EXPLODE_MODES.FASTENER && factor > 0.001) applyAll();
      return;
    }
    const seq = ++fetchSeq;
    try {
      const resp = await fetch(`/api/insertion?model=${encodeURIComponent(modelId)}`, { cache: 'no-store' });
      if (seq !== fetchSeq || modelId !== currentModelId) return;
      if (!resp.ok) {
        insertionData = { available: false, rows: [], byPart: {}, revision: 'empty' };
      } else {
        const data = await resp.json();
        if (seq !== fetchSeq || modelId !== currentModelId) return;
        insertionData = data && typeof data === 'object' ? data : { available: false, rows: [], byPart: {}, revision: 'empty' };
      }
    } catch {
      if (seq !== fetchSeq || modelId !== currentModelId) return;
      insertionData = { available: false, rows: [], byPart: {}, revision: 'empty' };
    }
    if (mode === EXPLODE_MODES.FASTENER && factor > 0.001) applyAll();
    if (typeof viewerApi.refreshInspector === 'function') viewerApi.refreshInspector();
  }

  // ---- Event Wiring ----

  modeSel?.addEventListener('change', () => {
    setMode(modeSel.value);
  });

  slider?.addEventListener('input', () => {
    const v = Number(slider.value);
    factor = Math.max(0, Math.min(1, (Number.isFinite(v) ? v : 0) / 100));
    if (valEl) valEl.textContent = `${Math.round(factor * 100)}%`;
    applyAll();
  });

  viewerApi.onModelLoaded(({ modelId }) => {
    clearBlockerTints();
    activeBlockerPartName = null;
    currentModelId = modelId || null;
    insertionData = { available: false, rows: [], byPart: {}, revision: 'empty' };
    invalidateCache();
    fetchInsertion(currentModelId);
  });

  viewerApi.onPartsChanged(() => {
    invalidateCache();
    if (factor > 0.001) applyAll();
  });

  if (typeof viewerApi.onPoseChanged === 'function') {
    viewerApi.onPoseChanged(() => {
      invalidateCache();
      if (factor > 0.001) applyAll();
    });
  }

  if (typeof viewerApi.onInsertionChanged === 'function') {
    viewerApi.onInsertionChanged(({ modelId, insertion }) => {
      if (!currentModelId || modelId !== currentModelId) return;
      if (insertion && typeof insertion === 'object') {
        insertionData = insertion;
        if (mode === EXPLODE_MODES.FASTENER && factor > 0.001) applyAll();
        if (typeof viewerApi.refreshInspector === 'function') viewerApi.refreshInspector();
      }
    });
  }

  syncControlsUI();

  return {
    getMode: () => mode,
    setMode,
    getFactor: () => factor,
    setFactor,
    applyForPart,
    applyAll,
    invalidateCache,
    renderAssemblyCard,
    clearBlockerTints,
    getInsertionForPart: (partName) => insertionData?.byPart?.[partName] || null,
  };
}

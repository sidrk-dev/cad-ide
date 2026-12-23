// Inspection view bookmarks (per-model localStorage + shareable URL hash + 1–9 / Shift+1–9 shortcuts).

import { projectKey } from './project-store.js';

const STORAGE_PREFIX = 'cad-ide.views.v2.';
const HASH_PARAM = 'view';

function roundNum(n, decimals = 3) {
  const f = Math.pow(10, decimals);
  const r = Math.round(n * f) / f;
  return Object.is(r, -0) ? 0 : r;
}

function isVec3(v) {
  return Array.isArray(v) && v.length === 3 && v.every(n => typeof n === 'number' && Number.isFinite(n));
}

function toBase64Url(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(b64url) {
  if (typeof b64url !== 'string' || !b64url || !/^[A-Za-z0-9_-]+$/.test(b64url)) return null;
  let b64 = b64url.replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4) b64 += '=';
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function normalizePoseField(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const q = raw.q, f = raw.f, w = raw.w, side = raw.side;
  if (
    typeof q === 'number' && Number.isFinite(q) &&
    typeof f === 'number' && Number.isFinite(f) &&
    typeof w === 'number' && Number.isFinite(w) &&
    typeof side === 'number' && Number.isFinite(side)
  ) {
    return {
      q: Object.is(q, -0) ? 0 : q,
      f: Object.is(f, -0) ? 0 : f,
      w: Object.is(w, -0) ? 0 : w,
      side: Object.is(side, -0) ? 0 : side,
    };
  }
  return null;
}

export function normalizeViewState(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const cam = raw.camera;
  if (!cam || !isVec3(cam.position) || !isVec3(cam.target)) return null;

  const projection = cam.projection === 'ortho' ? 'ortho' : 'persp';
  const orthoZoom = typeof cam.orthoZoom === 'number' && Number.isFinite(cam.orthoZoom) && cam.orthoZoom > 0
    ? cam.orthoZoom
    : 1;
  const orthoHalfH = typeof cam.orthoHalfH === 'number' && Number.isFinite(cam.orthoHalfH) && cam.orthoHalfH > 0
    ? cam.orthoHalfH
    : null;

  const section = {
    x: { enabled: false, value: 0, flip: false },
    y: { enabled: false, value: 0, flip: false },
    z: { enabled: false, value: 0, flip: false },
    showHelpers: raw.section?.showHelpers !== false,
    tintInterior: raw.section?.tintInterior !== false,
  };
  for (const ax of ['x', 'y', 'z']) {
    const s = raw.section?.[ax];
    if (s && typeof s === 'object') {
      section[ax] = {
        enabled: Boolean(s.enabled),
        value: typeof s.value === 'number' && Number.isFinite(s.value) ? s.value : 0,
        flip: Boolean(s.flip),
      };
    }
  }

  const dedupeNames = (arr) => {
    if (!Array.isArray(arr)) return [];
    const seen = new Set();
    const out = [];
    for (const item of arr) {
      if (typeof item === 'string' && item.length > 0 && !seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
    return out;
  };

  const view = {
    camera: {
      position: [cam.position[0], cam.position[1], cam.position[2]],
      target: [cam.target[0], cam.target[1], cam.target[2]],
      projection,
      orthoZoom,
      orthoHalfH,
    },
    section,
    hidden: dedupeNames(raw.hidden),
    isolated: dedupeNames(raw.isolated),
    showFasteners: raw.showFasteners !== false,
  };
  const pose = normalizePoseField(raw.pose);
  if (pose) view.pose = pose;
  return view;
}

export function encodeViewState(view) {
  const norm = normalizeViewState(view);
  if (!norm) throw new Error('Invalid view snapshot');

  const wire = {
    v: 1,
    p: norm.camera.position.map(n => roundNum(n, 3)),
    t: norm.camera.target.map(n => roundNum(n, 3)),
    pr: norm.camera.projection === 'ortho' ? 'o' : 'p',
  };

  if (wire.pr === 'o') {
    wire.oz = roundNum(norm.camera.orthoZoom, 4);
    if (norm.camera.orthoHalfH != null) {
      wire.oh = roundNum(norm.camera.orthoHalfH, 3);
    }
  }

  const sec = {};
  for (const ax of ['x', 'y', 'z']) {
    const s = norm.section[ax];
    if (s.enabled) sec[ax] = [roundNum(s.value, 2), s.flip ? 1 : 0];
  }
  if (Object.keys(sec).length > 0) {
    wire.s = sec;
    if (!norm.section.showHelpers) wire.sh = 0;
    if (!norm.section.tintInterior) wire.si = 0;
  }

  if (norm.isolated.length > 0) {
    wire.iso = norm.isolated;
  } else if (norm.hidden.length > 0) {
    wire.hid = norm.hidden;
  }

  if (!norm.showFasteners) wire.f = 0;

  if (norm.pose) {
    wire.po = [
      roundNum(norm.pose.q, 2),
      roundNum(norm.pose.f, 2),
      roundNum(norm.pose.w, 2),
      roundNum(norm.pose.side, 2),
    ];
  }

  return toBase64Url(JSON.stringify(wire));
}

export function decodeViewState(encoded) {
  try {
    const json = fromBase64Url(encoded);
    if (!json) return null;
    const wire = JSON.parse(json);
    if (!wire || typeof wire !== 'object' || wire.v !== 1) return null;
    if (!isVec3(wire.p) || !isVec3(wire.t)) return null;

    const section = {
      x: { enabled: false, value: 0, flip: false },
      y: { enabled: false, value: 0, flip: false },
      z: { enabled: false, value: 0, flip: false },
      showHelpers: wire.sh !== 0,
      tintInterior: wire.si !== 0,
    };
    if (wire.s && typeof wire.s === 'object') {
      for (const ax of ['x', 'y', 'z']) {
        const entry = wire.s[ax];
        if (Array.isArray(entry) && typeof entry[0] === 'number' && Number.isFinite(entry[0])) {
          section[ax] = { enabled: true, value: entry[0], flip: Boolean(entry[1]) };
        }
      }
    }

    let pose = null;
    if (
      Array.isArray(wire.po) &&
      wire.po.length === 4 &&
      wire.po.every(n => typeof n === 'number' && Number.isFinite(n))
    ) {
      pose = { q: wire.po[0], f: wire.po[1], w: wire.po[2], side: wire.po[3] };
    }

    return normalizeViewState({
      camera: {
        position: wire.p,
        target: wire.t,
        projection: wire.pr === 'o' ? 'ortho' : 'persp',
        orthoZoom: typeof wire.oz === 'number' ? wire.oz : 1,
        orthoHalfH: typeof wire.oh === 'number' ? wire.oh : null,
      },
      section,
      hidden: Array.isArray(wire.hid) ? wire.hid : [],
      isolated: Array.isArray(wire.iso) ? wire.iso : [],
      showFasteners: wire.f !== 0,
      pose,
    });
  } catch {
    return null;
  }
}

export function encodeViewHash(view) {
  return `#${HASH_PARAM}=${encodeViewState(view)}`;
}

export function decodeViewHash(hash) {
  if (typeof hash !== 'string' || !hash) return null;
  const trimmed = hash.startsWith('#') ? hash.slice(1) : hash;
  if (!trimmed) return null;
  const params = new URLSearchParams(trimmed);
  const raw = params.get(HASH_PARAM);
  if (!raw) return null;
  return decodeViewState(raw);
}

async function copyLinkText(text, showToast) {
  try {
    await navigator.clipboard.writeText(text);
    showToast('view link copied');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    showToast('view link copied');
  }
}

export function createBookmarksController(api) {
  const triggerBtn = document.getElementById('btn-views');
  const countBadge = document.getElementById('views-count-badge');
  const popover = document.getElementById('views-popover');
  const saveBtn = document.getElementById('btn-view-save');
  const copyCurrentBtn = document.getElementById('btn-view-copy-link');
  const listEl = document.getElementById('views-list');

  let modelId = '';
  let bookmarks = [];
  let appliedHash = null;

  const storageKey = () => projectKey(STORAGE_PREFIX, modelId || 'local');

  function sanitizeStored(list) {
    if (!Array.isArray(list)) return [];
    const usedSlots = new Set();
    const out = [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const view = normalizeViewState(item.view);
      if (!view) continue;
      const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : `View ${out.length + 1}`;
      let slot = Number.isInteger(item.slot) && item.slot >= 1 && item.slot <= 9 && !usedSlots.has(item.slot)
        ? item.slot
        : null;
      if (slot != null) usedSlots.add(slot);
      out.push({
        id: typeof item.id === 'string' && item.id ? item.id : String(Date.now() + Math.random()),
        name,
        slot,
        view,
      });
    }
    out.sort((a, b) => (a.slot ?? 99) - (b.slot ?? 99));
    return out;
  }

  function readBookmarks() {
    bookmarks = [];
    try {
      const raw = storageKey() && localStorage.getItem(storageKey());
      if (raw) bookmarks = sanitizeStored(JSON.parse(raw));
    } catch {
      bookmarks = [];
    }
  }

  function writeBookmarks() {
    try {
      if (storageKey()) localStorage.setItem(storageKey(), JSON.stringify(bookmarks));
    } catch {
      api.showToast('could not save views to local storage');
    }
  }

  function nextFreeSlot() {
    const used = new Set(bookmarks.map(b => b.slot).filter(s => s != null));
    for (let s = 1; s <= 9; s++) {
      if (!used.has(s)) return s;
    }
    return null;
  }

  function nextDefaultName() {
    const taken = new Set(bookmarks.map(b => b.name.toLowerCase()));
    let n = bookmarks.length + 1;
    while (taken.has(`view ${n}`)) n++;
    return `View ${n}`;
  }

  function buildShareUrl(view) {
    const url = new URL(window.location.href);
    if (modelId) url.searchParams.set('model', modelId);
    url.hash = encodeViewHash(view);
    return url.toString();
  }

  function isOpen() {
    return popover && !popover.classList.contains('hidden');
  }

  function positionPopover() {
    if (!triggerBtn || !popover) return;
    const rect = triggerBtn.getBoundingClientRect();
    const popWidth = 284;
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - popWidth - 8));
    popover.style.top = `${Math.round(rect.bottom + 6)}px`;
    popover.style.left = `${Math.round(left)}px`;
  }

  function close() {
    if (!popover || !triggerBtn) return;
    popover.classList.add('hidden');
    triggerBtn.classList.remove('active');
    triggerBtn.setAttribute('aria-expanded', 'false');
  }

  function open() {
    if (!popover || !triggerBtn) return;
    render();
    popover.classList.remove('hidden');
    triggerBtn.classList.add('active');
    triggerBtn.setAttribute('aria-expanded', 'true');
    positionPopover();
  }

  function updateBadge() {
    if (!countBadge) return;
    countBadge.textContent = bookmarks.length;
    countBadge.classList.toggle('hidden', bookmarks.length === 0);
  }

  function applyBookmark(bm, { animate = true } = {}) {
    if (!bm) return;
    api.applyView(bm.view, { animate });
    const slotTag = bm.slot ? ` [${bm.slot}]` : '';
    api.showToast(`view${slotTag}: ${bm.name}`);
  }

  function saveCurrentPrompt() {
    const defName = nextDefaultName();
    const entered = window.prompt('Save current inspection view as:', defName);
    if (entered === null) return;
    const name = entered.trim() || defName;
    const view = normalizeViewState(api.captureView());
    if (!view) return;

    const slot = nextFreeSlot();
    bookmarks.push({
      id: crypto.randomUUID ? crypto.randomUUID() : String(Date.now() + Math.random()),
      name,
      slot,
      view,
    });
    bookmarks.sort((a, b) => (a.slot ?? 99) - (b.slot ?? 99));
    writeBookmarks();
    render();
    api.showToast(slot ? `saved "${name}" (slot ${slot})` : `saved "${name}"`);
  }

  function saveToSlot(slot) {
    const view = normalizeViewState(api.captureView());
    if (!view) return;
    const existing = bookmarks.find(b => b.slot === slot);
    if (existing) {
      existing.view = view;
      writeBookmarks();
      render();
      api.showToast(`updated slot ${slot}: ${existing.name}`);
      return;
    }
    const name = `View ${slot}`;
    bookmarks.push({
      id: crypto.randomUUID ? crypto.randomUUID() : String(Date.now() + Math.random()),
      name,
      slot,
      view,
    });
    bookmarks.sort((a, b) => (a.slot ?? 99) - (b.slot ?? 99));
    writeBookmarks();
    render();
    api.showToast(`saved slot ${slot}: ${name}`);
  }

  function applySlot(slot) {
    const bm = bookmarks.find(b => b.slot === slot) || bookmarks[slot - 1];
    if (!bm) {
      api.showToast(`view slot ${slot} empty (Shift+${slot} to save)`);
      return;
    }
    applyBookmark(bm, { animate: true });
  }

  function render() {
    updateBadge();
    if (!listEl) return;

    const frag = document.createDocumentFragment();
    if (bookmarks.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-small views-empty';
      empty.textContent = 'No saved views yet. Click "+ Save view" or press Shift+1–9.';
      frag.appendChild(empty);
      listEl.replaceChildren(frag);
      return;
    }

    for (const bm of bookmarks) {
      const row = document.createElement('div');
      row.className = 'view-row';

      const slotEl = document.createElement('span');
      slotEl.className = bm.slot ? 'view-slot' : 'view-slot empty';
      slotEl.textContent = bm.slot ? String(bm.slot) : '·';
      slotEl.title = bm.slot ? `Press ${bm.slot} to apply · Shift+${bm.slot} to overwrite` : 'Unassigned slot';

      const applyBtn = document.createElement('button');
      applyBtn.className = 'view-name-btn';
      applyBtn.textContent = bm.name;
      applyBtn.title = `Apply "${bm.name}"`;
      applyBtn.addEventListener('click', () => {
        applyBookmark(bm, { animate: true });
        close();
      });

      const actions = document.createElement('div');
      actions.className = 'view-row-actions';

      const linkBtn = document.createElement('button');
      linkBtn.className = 'mini-btn';
      linkBtn.textContent = 'link';
      linkBtn.title = `Copy shareable URL for "${bm.name}"`;
      linkBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        copyLinkText(buildShareUrl(bm.view), api.showToast);
      });

      const renameBtn = document.createElement('button');
      renameBtn.className = 'mini-btn';
      renameBtn.textContent = 'ren';
      renameBtn.title = `Rename "${bm.name}"`;
      renameBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const next = window.prompt('Rename view:', bm.name);
        if (next === null) return;
        const trimmed = next.trim();
        if (!trimmed) return;
        bm.name = trimmed;
        writeBookmarks();
        render();
      });

      const delBtn = document.createElement('button');
      delBtn.className = 'chrome-icon-btn small';
      delBtn.textContent = '×';
      delBtn.title = `Delete "${bm.name}"`;
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        bookmarks = bookmarks.filter(b => b.id !== bm.id);
        writeBookmarks();
        render();
        api.showToast(`deleted view "${bm.name}"`);
      });

      actions.append(linkBtn, renameBtn, delBtn);
      row.append(slotEl, applyBtn, actions);
      frag.appendChild(row);
    }

    listEl.replaceChildren(frag);
  }

  function applyHashIfPresent({ animate = false } = {}) {
    const rawHash = window.location.hash;
    if (!rawHash || rawHash === appliedHash) return false;
    const view = decodeViewHash(rawHash);
    if (!view) return false;
    appliedHash = rawHash;
    api.applyView(view, { animate });
    api.showToast('applied shared view from link');
    return true;
  }

  // Event wiring
  if (triggerBtn) {
    triggerBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (isOpen()) close();
      else open();
    });
  }
  function copyCurrentLink() {
    const view = normalizeViewState(api.captureView());
    if (!view) return;
    copyLinkText(buildShareUrl(view), api.showToast);
  }

  if (saveBtn) saveBtn.addEventListener('click', saveCurrentPrompt);
  if (copyCurrentBtn) {
    copyCurrentBtn.addEventListener('click', copyCurrentLink);
  }

  document.addEventListener('click', (e) => {
    if (!isOpen()) return;
    if (popover.contains(e.target) || triggerBtn.contains(e.target)) return;
    close();
  });

  window.addEventListener('resize', () => {
    if (isOpen()) positionPopover();
  });

  window.addEventListener('hashchange', () => {
    appliedHash = null;
    applyHashIfPresent({ animate: true });
  });

  window.addEventListener('storage', (event) => {
    if (event.key === storageKey() || event.key === null) {
      readBookmarks();
      render();
    }
  });

  window.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (api.isModalOpen?.()) return;
    const active = document.activeElement;
    const tag = active?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || active?.isContentEditable) return;

    const codeMatch = /^Digit([1-9])$/.exec(e.code || '');
    const keyMatch = !e.shiftKey && /^[1-9]$/.exec(e.key || '');
    const match = codeMatch || keyMatch;
    if (!match) return;

    const slot = Number(match[1]);
    e.preventDefault();
    if (e.shiftKey) saveToSlot(slot);
    else applySlot(slot);
  });

  api.onModelLoaded(({ modelId: loadedId }) => {
    modelId = loadedId || '';
    readBookmarks();
    render();
    applyHashIfPresent({ animate: false });
  });

  render();

  return {
    isOpen,
    close,
    open,
    saveToSlot,
    applySlot,
    getBookmarks: () => bookmarks.map(b => ({ ...b })),
    applyBookmark: (bm, opts) => applyBookmark(bm, opts),
    saveCurrent: saveCurrentPrompt,
    copyCurrentLink,
  };
}

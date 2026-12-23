// Command Palette (Ctrl+K / Cmd+K): fuzzy search, provider registry,
// prefix modes (> actions, @ groups, # views, ! verify), and recent commands.

import { projectKey } from './project-store.js';

const recentKey = () => projectKey('cad-ide.cmd.recent.v2.', 'recent'); // part names are in it
const MAX_RECENT = 12;
export const MAX_RENDERED_ROWS = 50;

export const PREFIX_MODES = Object.freeze({
  '>': { mode: 'actions', label: 'Actions', providers: ['actions', 'pose'] },
  '@': { mode: 'groups', label: 'Groups', providers: ['groups'] },
  '#': { mode: 'views', label: 'Views', providers: ['views'] },
  '!': { mode: 'verify', label: 'Verify', providers: ['verify'] },
  '$': { mode: 'hardware', label: 'Hardware', providers: ['hardware'] },
});

function computeWordStarts(raw) {
  const n = raw.length;
  const starts = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (i === 0) {
      starts[i] = 1;
      continue;
    }
    const prev = raw.charCodeAt(i - 1);
    const curr = raw.charCodeAt(i);
    const prevCh = raw[i - 1];
    // After whitespace or punctuation separator
    if (/[\s_\-/.:()[\],]/.test(prevCh)) {
      starts[i] = 1;
      continue;
    }
    const prevLower = prev >= 97 && prev <= 122;
    const prevUpper = prev >= 65 && prev <= 90;
    const prevDigit = prev >= 48 && prev <= 57;
    const currLower = curr >= 97 && curr <= 122;
    const currUpper = curr >= 65 && curr <= 90;
    const currDigit = curr >= 48 && curr <= 57;

    // camelCase boundary: lower -> Upper
    if (prevLower && currUpper) {
      starts[i] = 1;
      continue;
    }
    // Acronym-to-word boundary: UPPER -> Upper followed by lower (e.g. "STLFile")
    if (prevUpper && currUpper && i + 1 < n) {
      const next = raw.charCodeAt(i + 1);
      if (next >= 97 && next <= 122) {
        starts[i] = 1;
        continue;
      }
    }
    // Letter <-> digit boundary (e.g. "WheelBolt0", "s18Bolt")
    if ((prevLower || prevUpper) && currDigit) {
      starts[i] = 1;
      continue;
    }
    if (prevDigit && (currLower || currUpper)) {
      starts[i] = 1;
      continue;
    }
  }
  return starts;
}

function findBestWordStartChain(q, t, wordStarts) {
  const qLen = q.length;
  const tLen = t.length;
  if (qLen === 0 || qLen > 64 || tLen > 256) return null;

  const NEG_INF = -1e9;
  const dp = new Float64Array(qLen * tLen);
  const parent = new Int16Array(qLen * tLen);
  dp.fill(NEG_INF);
  parent.fill(-1);

  for (let i = 0; i < tLen; i++) {
    if (t[i] === q[0] && wordStarts[i]) {
      dp[i] = -i * 12;
    }
  }

  for (let k = 1; k < qLen; k++) {
    const ch = q[k];
    const rowOff = k * tLen;
    const prevRowOff = (k - 1) * tLen;

    // Track best previous word-start chain up to i-1 for jumping to a new word-start
    let bestPrevScore = NEG_INF;
    let bestPrevIdx = -1;

    for (let i = k; i < tLen; i++) {
      const prevVal = dp[prevRowOff + (i - 1)];
      if (prevVal > bestPrevScore) {
        bestPrevScore = prevVal;
        bestPrevIdx = i - 1;
      }

      if (t[i] !== ch) continue;

      let best = NEG_INF;
      let bestP = -1;

      // Option 1: continue immediately from i-1 (word prefix continuation)
      if (prevVal > NEG_INF / 2) {
        const cont = prevVal + 30;
        if (cont > best) {
          best = cont;
          bestP = i - 1;
        }
      }

      // Option 2: jump to a new word-start
      if (wordStarts[i] && bestPrevIdx >= 0 && bestPrevScore > NEG_INF / 2) {
        const gap = i - bestPrevIdx - 1;
        const jump = bestPrevScore + 10 - Math.min(gap * 2, 40);
        if (jump > best) {
          best = jump;
          bestP = bestPrevIdx;
        }
      }

      if (best > NEG_INF / 2) {
        dp[rowOff + i] = best;
        parent[rowOff + i] = bestP;
      }
    }
  }

  const lastOff = (qLen - 1) * tLen;
  let endIdx = -1;
  let endScore = NEG_INF;
  for (let i = qLen - 1; i < tLen; i++) {
    if (dp[lastOff + i] > endScore) {
      endScore = dp[lastOff + i];
      endIdx = i;
    }
  }
  if (endIdx < 0) return null;

  const indices = new Array(qLen);
  let cur = endIdx;
  for (let k = qLen - 1; k >= 0; k--) {
    indices[k] = cur;
    cur = parent[k * tLen + cur];
  }
  return { rawScore: endScore, indices };
}

function findBestSubsequence(q, t, wordStarts) {
  const qLen = q.length;
  const tLen = t.length;

  // Fast linear feasibility check
  let qi = 0;
  const greedyIndices = new Array(qLen);
  for (let i = 0; i < tLen && qi < qLen; i++) {
    if (t[i] === q[qi]) {
      greedyIndices[qi++] = i;
    }
  }
  if (qi < qLen) return null;

  if (qLen > 64 || tLen > 256) {
    const span = greedyIndices[qLen - 1] - greedyIndices[0] + 1;
    return { rawScore: -greedyIndices[0] * 4 - (span - qLen) * 2, indices: greedyIndices };
  }

  const NEG_INF = -1e9;
  const dp = new Float64Array(qLen * tLen);
  const parent = new Int16Array(qLen * tLen);
  dp.fill(NEG_INF);
  parent.fill(-1);

  for (let i = 0; i < tLen; i++) {
    if (t[i] === q[0]) {
      dp[i] = (wordStarts[i] ? 24 : 0) - i * 4;
    }
  }

  for (let k = 1; k < qLen; k++) {
    const ch = q[k];
    const rowOff = k * tLen;
    const prevRowOff = (k - 1) * tLen;

    for (let i = k; i < tLen; i++) {
      if (t[i] !== ch) continue;
      let best = NEG_INF;
      let bestP = -1;
      const wsBonus = wordStarts[i] ? 22 : 0;

      for (let p = k - 1; p < i; p++) {
        const pv = dp[prevRowOff + p];
        if (pv <= NEG_INF / 2) continue;
        const gap = i - p - 1;
        const step = gap === 0 ? 40 : (wsBonus - gap * 2);
        const cand = pv + step;
        if (cand > best) {
          best = cand;
          bestP = p;
        }
      }

      if (best > NEG_INF / 2) {
        dp[rowOff + i] = best;
        parent[rowOff + i] = bestP;
      }
    }
  }

  const lastOff = (qLen - 1) * tLen;
  let endIdx = -1;
  let endScore = NEG_INF;
  for (let i = qLen - 1; i < tLen; i++) {
    if (dp[lastOff + i] > endScore) {
      endScore = dp[lastOff + i];
      endIdx = i;
    }
  }
  if (endIdx < 0) return { rawScore: 0, indices: greedyIndices };

  const indices = new Array(qLen);
  let cur = endIdx;
  for (let k = qLen - 1; k >= 0; k--) {
    indices[k] = cur;
    cur = parent[k * tLen + cur];
  }
  return { rawScore: endScore, indices };
}

// Pure fuzzy matcher with strict, stable tier ranking:
//   Tier 1 (30000..36000): prefix match (exact match highest)
//   Tier 2 (16000..28000): word-start match (contiguous word-start > multi-word-start)
//   Tier 3 (    1..14000): general subsequence (contiguous mid-word > scattered)
// Returns { score, indices } or null when not matched.
export function fuzzyMatch(query, text) {
  const raw = String(text ?? '');
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return { score: 0, indices: [] };

  const t = raw.toLowerCase();
  if (q.length > t.length) return null;

  // Tier 1: Prefix match
  if (t.startsWith(q)) {
    const indices = new Array(q.length);
    for (let i = 0; i < q.length; i++) indices[i] = i;
    const exactBonus = t.length === q.length ? 1000 : 0;
    const lenBonus = Math.max(0, 5000 - (t.length - q.length) * 10);
    return { score: 30000 + exactBonus + lenBonus, indices };
  }

  const wordStarts = computeWordStarts(raw);

  // Tier 2a: Contiguous substring starting at a word boundary
  let searchFrom = 1;
  while (searchFrom <= t.length - q.length) {
    const pos = t.indexOf(q, searchFrom);
    if (pos < 0) break;
    if (wordStarts[pos]) {
      const indices = new Array(q.length);
      for (let i = 0; i < q.length; i++) indices[i] = pos + i;
      const bonus = Math.max(0, 4000 - pos * 20 - (t.length - q.length) * 5);
      return { score: 24000 + bonus, indices };
    }
    searchFrom = pos + 1;
  }

  // Tier 2b: Word-start acronym / word-prefix chain
  const wsChain = findBestWordStartChain(q, t, wordStarts);
  if (wsChain) {
    const norm = Math.max(0, Math.min(7999, Math.round(4000 + wsChain.rawScore - (t.length - q.length) * 4)));
    return { score: 16000 + norm, indices: wsChain.indices };
  }

  // Tier 3a: Contiguous mid-word substring
  const midPos = t.indexOf(q, 1);
  if (midPos > 0) {
    const indices = new Array(q.length);
    for (let i = 0; i < q.length; i++) indices[i] = midPos + i;
    const bonus = Math.max(0, 4000 - midPos * 15 - (t.length - q.length) * 5);
    return { score: 10000 + bonus, indices };
  }

  // Tier 3b: Ordered subsequence
  const sub = findBestSubsequence(q, t, wordStarts);
  if (!sub) return null;
  const clamped = Math.max(1, Math.min(9999, Math.round(5000 + sub.rawScore - (t.length - q.length) * 4)));
  return { score: clamped, indices: sub.indices };
}

export function parsePaletteQuery(rawInput) {
  const s = String(rawInput ?? '').trimStart();
  const first = s[0] || '';
  if (PREFIX_MODES[first]) {
    return {
      prefix: first,
      mode: PREFIX_MODES[first].mode,
      providers: PREFIX_MODES[first].providers,
      query: s.slice(1).trim(),
    };
  }
  return {
    prefix: '',
    mode: 'all',
    providers: null,
    query: s.trim(),
  };
}

function matchItem(item, query) {
  const title = String(item?.title || '');
  const subtitle = String(item?.subtitle || '');
  const category = String(item?.category || '');

  const tm = fuzzyMatch(query, title);
  if (tm) {
    return { score: tm.score, titleIndices: tm.indices, subtitleIndices: [] };
  }

  const sm = subtitle ? fuzzyMatch(query, subtitle) : null;
  if (sm) {
    // Keep subtitle-only matches strictly below title matches while preserving tier order
    return { score: Math.max(0.1, sm.score * 0.00002), titleIndices: [], subtitleIndices: sm.indices };
  }

  // Multi-word space-separated fallback across title + subtitle + category
  const tokens = query.split(/\s+/).filter(Boolean);
  if (tokens.length > 1) {
    const titleIdxSet = new Set();
    const subIdxSet = new Set();
    let total = 0;
    let allTitle = true;

    for (const tok of tokens) {
      const mTitle = fuzzyMatch(tok, title);
      if (mTitle) {
        total += mTitle.score;
        for (const i of mTitle.indices) titleIdxSet.add(i);
        continue;
      }
      allTitle = false;
      const mSub = subtitle ? fuzzyMatch(tok, subtitle) : null;
      if (mSub) {
        total += mSub.score * 0.4;
        for (const i of mSub.indices) subIdxSet.add(i);
        continue;
      }
      const mCat = category ? fuzzyMatch(tok, category) : null;
      if (mCat) {
        total += mCat.score * 0.25;
        continue;
      }
      return null;
    }

    const avg = total / tokens.length;
    const score = allTitle ? Math.max(0.5, Math.min(9999, avg * 0.3)) : Math.max(0.05, avg * 0.00001);
    return {
      score,
      titleIndices: Array.from(titleIdxSet).sort((a, b) => a - b),
      subtitleIndices: Array.from(subIdxSet).sort((a, b) => a - b),
    };
  }

  const cm = category ? fuzzyMatch(query, category) : null;
  if (cm) {
    return { score: Math.max(0.01, cm.score * 0.000005), titleIndices: [], subtitleIndices: [] };
  }

  return null;
}

export function searchPaletteItems(items, query, { recentIds = [], maxResults = MAX_RENDERED_ROWS } = {}) {
  const list = Array.isArray(items) ? items : [];
  const q = String(query ?? '').trim();

  if (!q) {
    const recentOrder = new Map();
    recentIds.forEach((id, idx) => {
      if (!recentOrder.has(id)) recentOrder.set(id, idx);
    });

    const recentHits = [];
    const rest = [];
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      if (!item) continue;
      if (recentOrder.has(item.id)) {
        recentHits.push({
          item,
          score: 0,
          titleIndices: [],
          subtitleIndices: [],
          isRecent: true,
          _rIdx: recentOrder.get(item.id),
        });
      } else {
        rest.push({
          item,
          score: 0,
          titleIndices: [],
          subtitleIndices: [],
          isRecent: false,
        });
      }
    }
    recentHits.sort((a, b) => a._rIdx - b._rIdx);
    const combined = [...recentHits, ...rest];
    return {
      total: combined.length,
      results: combined.slice(0, maxResults),
    };
  }

  const matched = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (!item) continue;
    const m = matchItem(item, q);
    if (!m) continue;
    matched.push({
      item,
      score: m.score,
      titleIndices: m.titleIndices,
      subtitleIndices: m.subtitleIndices,
      isRecent: false,
      _order: i,
    });
  }

  matched.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const la = (a.item.title || '').length;
    const lb = (b.item.title || '').length;
    if (la !== lb) return la - lb;
    const cmp = String(a.item.title || '').localeCompare(String(b.item.title || ''), undefined, {
      numeric: true,
      sensitivity: 'base',
    });
    if (cmp !== 0) return cmp;
    return a._order - b._order;
  });

  return {
    total: matched.length,
    results: matched.slice(0, maxResults),
  };
}

function appendHighlightedText(parent, text, indices) {
  const s = String(text ?? '');
  if (!indices || indices.length === 0) {
    parent.appendChild(document.createTextNode(s));
    return;
  }
  const idxSet = new Set(indices);
  let buf = '';
  let inMark = false;

  const flush = () => {
    if (!buf) return;
    if (inMark) {
      const m = document.createElement('mark');
      m.className = 'cmd-match';
      m.textContent = buf;
      parent.appendChild(m);
    } else {
      parent.appendChild(document.createTextNode(buf));
    }
    buf = '';
  };

  for (let i = 0; i < s.length; i++) {
    const hit = idxSet.has(i);
    if (hit !== inMark) {
      flush();
      inMark = hit;
    }
    buf += s[i];
  }
  flush();
}

export function createCommandPalette(options = {}) {
  const backdrop = document.getElementById('command-palette-backdrop');
  const input = document.getElementById('cmd-palette-input');
  const listEl = document.getElementById('cmd-palette-list');
  const modeBar = document.getElementById('cmd-palette-modes');
  const countEl = document.getElementById('cmd-palette-count');
  const triggerBtn = document.getElementById('btn-command-palette');

  const providers = new Map(); // name -> () => items[]
  let recentIds = loadRecentIds();
  let renderedResults = [];
  let activeIndex = 0;
  let lastFocused = null;
  let ignoreHoverUntilMove = false;

  function loadRecentIds() {
    try {
      const raw = recentKey() && localStorage.getItem(recentKey());
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string').slice(0, MAX_RECENT) : [];
    } catch {
      return [];
    }
  }

  function saveRecentId(id) {
    if (typeof id !== 'string' || !id) return;
    recentIds = [id, ...recentIds.filter((x) => x !== id)].slice(0, MAX_RECENT);
    try {
      if (recentKey()) localStorage.setItem(recentKey(), JSON.stringify(recentIds));
    } catch {}
  }

  function registerProvider(name, getItems) {
    if (!name || typeof getItems !== 'function') {
      throw new Error('registerProvider requires a name and a provider function');
    }
    providers.set(String(name), getItems);
    return () => {
      if (providers.get(String(name)) === getItems) {
        providers.delete(String(name));
      }
    };
  }

  function collectItems(allowedProviders) {
    const out = [];
    for (const [name, fn] of providers) {
      if (allowedProviders && !allowedProviders.includes(name)) continue;
      let items;
      try {
        items = fn();
      } catch {
        items = [];
      }
      if (Array.isArray(items)) {
        for (const item of items) {
          if (item && typeof item.id === 'string' && typeof item.title === 'string') {
            out.push(item);
          }
        }
      }
    }
    return out;
  }

  function isOpen() {
    return Boolean(backdrop && !backdrop.classList.contains('hidden'));
  }

  function syncModeChips(prefix) {
    if (!modeBar) return;
    modeBar.querySelectorAll('[data-cmd-prefix]').forEach((btn) => {
      btn.classList.toggle('active', (btn.dataset.cmdPrefix || '') === prefix);
    });
  }

  function updateActiveRowDOM({ scroll = true } = {}) {
    if (!listEl) return;
    const rows = listEl.querySelectorAll('.cmd-row');
    rows.forEach((row, idx) => {
      const active = idx === activeIndex;
      row.classList.toggle('active', active);
      row.setAttribute('aria-selected', active ? 'true' : 'false');
      if (active && scroll) {
        row.scrollIntoView({ block: 'nearest' });
      }
    });
  }

  function executeIndex(idx, { alt = false } = {}) {
    const entry = renderedResults[idx];
    if (!entry?.item) return;
    const item = entry.item;
    saveRecentId(item.id);
    close({ restoreFocus: false });
    try {
      if (alt && typeof item.altRun === 'function') {
        item.altRun();
      } else if (typeof item.run === 'function') {
        item.run();
      }
    } catch (err) {
      console.warn('[command-palette] command failed:', item.id, err);
    }
  }

  function render() {
    if (!listEl || !input) return;
    const parsed = parsePaletteQuery(input.value);
    syncModeChips(parsed.prefix);

    const items = collectItems(parsed.providers);
    const { total, results } = searchPaletteItems(items, parsed.query, {
      recentIds,
      maxResults: MAX_RENDERED_ROWS,
    });
    renderedResults = results;
    activeIndex = results.length > 0 ? Math.min(activeIndex, results.length - 1) : 0;
    if (activeIndex < 0) activeIndex = 0;

    if (countEl) {
      if (total === 0) {
        countEl.textContent = '0 matches';
      } else if (total > results.length) {
        countEl.textContent = `Showing ${results.length} of ${total}`;
      } else {
        countEl.textContent = `${total} ${total === 1 ? 'item' : 'items'}`;
      }
    }

    const frag = document.createDocumentFragment();
    if (results.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'cmd-empty';
      empty.textContent = parsed.query
        ? `No matches for "${parsed.query}"`
        : parsed.mode === 'views'
          ? 'No saved views yet. Save one with Shift+1–9 or "> Save current view".'
          : parsed.mode === 'verify'
            ? 'No verification findings for this model.'
            : parsed.mode === 'hardware'
              ? 'No hardware BOM for this model.'
              : 'No matching commands.';
      frag.appendChild(empty);
      listEl.replaceChildren(frag);
      return;
    }

    results.forEach((entry, idx) => {
      const { item, titleIndices, subtitleIndices, isRecent } = entry;
      const row = document.createElement('div');
      row.className = `cmd-row${idx === activeIndex ? ' active' : ''}`;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', idx === activeIndex ? 'true' : 'false');
      row.dataset.index = String(idx);

      const cat = document.createElement('span');
      const catSlug = String(item.category || 'Item').toLowerCase().replace(/[^a-z0-9]+/g, '-');
      cat.className = `cmd-cat cat-${catSlug}`;
      cat.textContent = item.category || 'Item';

      const main = document.createElement('div');
      main.className = 'cmd-main';

      const titleEl = document.createElement('div');
      titleEl.className = 'cmd-title';
      appendHighlightedText(titleEl, item.title, titleIndices);
      main.appendChild(titleEl);

      if (item.subtitle) {
        const subEl = document.createElement('div');
        subEl.className = 'cmd-sub';
        appendHighlightedText(subEl, item.subtitle, subtitleIndices);
        main.appendChild(subEl);
      }

      const right = document.createElement('div');
      right.className = 'cmd-right';
      if (isRecent) {
        const recentTag = document.createElement('span');
        recentTag.className = 'cmd-recent-tag';
        recentTag.textContent = 'recent';
        right.appendChild(recentTag);
      }
      if (item.altRun) {
        const altHint = document.createElement('span');
        altHint.className = 'cmd-alt-hint';
        altHint.textContent = '⇧↵ isolate';
        right.appendChild(altHint);
      }
      if (item.shortcut) {
        const kbd = document.createElement('kbd');
        kbd.textContent = item.shortcut;
        right.appendChild(kbd);
      }

      row.append(cat, main, right);

      row.addEventListener('mousemove', () => {
        if (ignoreHoverUntilMove) {
          ignoreHoverUntilMove = false;
          return;
        }
        if (activeIndex !== idx) {
          activeIndex = idx;
          updateActiveRowDOM({ scroll: false });
        }
      });

      row.addEventListener('mousedown', (e) => {
        // Prevent input blur before click finishes
        e.preventDefault();
      });

      row.addEventListener('click', (e) => {
        executeIndex(idx, { alt: e.shiftKey });
      });

      frag.appendChild(row);
    });

    listEl.replaceChildren(frag);
    listEl.scrollTop = 0;
  }

  function open(initialValue = '') {
    if (!backdrop || !input) return;
    if (!isOpen()) {
      if (recentKey()) recentIds = loadRecentIds(); // the project was not known when the page started
      lastFocused = document.activeElement;
    }
    backdrop.classList.remove('hidden');
    if (typeof initialValue === 'string') {
      input.value = initialValue;
    }
    activeIndex = 0;
    ignoreHoverUntilMove = true;
    render();
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }

  function close({ restoreFocus = true } = {}) {
    if (!backdrop || !isOpen()) return;
    backdrop.classList.add('hidden');
    if (restoreFocus && lastFocused && typeof lastFocused.focus === 'function' && document.contains(lastFocused)) {
      lastFocused.focus();
    } else {
      input?.blur();
    }
    lastFocused = null;
  }

  function toggle() {
    if (isOpen()) close();
    else open('');
  }

  // ---- Event Wiring ----

  triggerBtn?.addEventListener('click', () => toggle());

  backdrop?.addEventListener('click', (e) => {
    if (e.target === backdrop) close();
  });

  modeBar?.querySelectorAll('[data-cmd-prefix]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!input) return;
      const prefix = btn.dataset.cmdPrefix || '';
      const parsed = parsePaletteQuery(input.value);
      input.value = prefix ? `${prefix}${parsed.query ? ' ' + parsed.query : ''}` : parsed.query;
      activeIndex = 0;
      render();
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    });
  });

  input?.addEventListener('input', () => {
    activeIndex = 0;
    ignoreHoverUntilMove = true;
    render();
  });

  input?.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (renderedResults.length > 0) {
        activeIndex = (activeIndex + 1) % renderedResults.length;
        ignoreHoverUntilMove = true;
        updateActiveRowDOM({ scroll: true });
      }
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (renderedResults.length > 0) {
        activeIndex = (activeIndex - 1 + renderedResults.length) % renderedResults.length;
        ignoreHoverUntilMove = true;
        updateActiveRowDOM({ scroll: true });
      }
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      if (renderedResults.length > 0) {
        executeIndex(activeIndex, { alt: e.shiftKey });
      }
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  });

  // Global Ctrl+K / Cmd+K toggle — works even when an input is focused!
  window.addEventListener(
    'keydown',
    (e) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        e.stopPropagation();
        toggle();
        return;
      }
      if (e.key === 'Escape' && isOpen()) {
        e.preventDefault();
        e.stopPropagation();
        close();
      }
    },
    true
  );

  return {
    registerProvider,
    open,
    close,
    toggle,
    isOpen,
    render,
    getRecentIds: () => [...recentIds],
  };
}

// Part Identity ("What is this?"): reverse BOM lookup (CAD part -> purchase spec),
// Inspector identity card, viewport selection pill & throttled hover label, and
// Command Palette ($) hardware provider.

const HOVER_DELAY_MS = 300;
const SHORT_ITEM_MAX_CHARS = 50;

function round1(value) {
  return Math.round(value * 10) / 10;
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeBboxSize(bboxSize) {
  if (!bboxSize) return null;
  let x, y, z;
  if (Array.isArray(bboxSize)) {
    [x, y, z] = bboxSize.map(Number);
  } else if (typeof bboxSize === 'object') {
    x = Number(bboxSize.x);
    y = Number(bboxSize.y);
    z = Number(bboxSize.z);
  } else {
    return null;
  }
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  if (x < 0 || y < 0 || z < 0) return null;
  const sorted = [x, y, z].sort((a, b) => b - a);
  const longest = round1(sorted[0]);
  const mid = round1(sorted[1]);
  const shortest = round1(sorted[2]);
  return {
    longest,
    mid,
    shortest,
    other: [mid, shortest],
    dims: [longest, mid, shortest],
    label: `modelled size ≈ ${longest.toFixed(1)} × ${mid.toFixed(1)} × ${shortest.toFixed(1)} mm`,
    dimsText: `${longest.toFixed(1)} × ${mid.toFixed(1)} × ${shortest.toFixed(1)} mm`,
  };
}

/**
 * Pure helper: extract sentence(s) from a BOM note that mention the exact part name.
 * Matches whole part names so e.g. Foot1Bolt never matches Foot1BoltNut.
 */
export function extractPartNote(note, partName) {
  const text = typeof note === 'string' ? note.trim() : '';
  const name = typeof partName === 'string' ? partName.trim() : '';
  if (!text || !name) return null;

  // Split on sentence-ending punctuation followed by whitespace (never splits decimals like 19.05)
  // or line breaks.
  const sentences = text
    .split(/(?<=[.!?])\s+|\r?\n+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const re = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(name)}(?![A-Za-z0-9_-])`);
  const matched = sentences.filter((s) => re.test(s));
  return matched.length ? matched.join(' ') : null;
}

/**
 * Pure helper: build reverse index from CAD part name -> { line, indexInLine, countInLine, lines }.
 * Retains all matching BOM lines when a part appears in multiple entries while keeping
 * top-level `line`, `indexInLine`, and `countInLine` pointing at the primary (first) match.
 */
export function buildBomIndex(bomLines) {
  const index = new Map();
  if (!Array.isArray(bomLines)) return index;

  for (const line of bomLines) {
    if (!line || typeof line !== 'object' || !Array.isArray(line.parts)) continue;
    const countInLine = line.parts.length;
    for (let i = 0; i < countInLine; i++) {
      const partName = line.parts[i];
      if (typeof partName !== 'string' || !partName) continue;
      const match = { line, indexInLine: i, countInLine };
      const existing = index.get(partName);
      if (!existing) {
        index.set(partName, {
          line,
          indexInLine: i,
          countInLine,
          lines: [match],
        });
      } else {
        existing.lines.push(match);
      }
    }
  }
  return index;
}

function lookupBomEntry(bomIndex, name) {
  if (!name || !bomIndex) return null;
  if (bomIndex instanceof Map) return bomIndex.get(name) || null;
  if (typeof bomIndex === 'object' && Object.prototype.hasOwnProperty.call(bomIndex, name)) {
    return bomIndex[name] || null;
  }
  return null;
}

/**
 * Pure helper: describe a CAD part using the reverse BOM index and its bounding box size.
 * Accepts either part metadata ({ name, materialCode, printable, ... }) or a part record ({ meta, size }).
 */
export function describePart(part, bomIndex, bboxSize) {
  const meta = part && typeof part === 'object' && part.meta && typeof part.meta === 'object'
    ? part.meta
    : (part && typeof part === 'object' ? part : {});
  const name = typeof meta.name === 'string' ? meta.name : '';
  const code = typeof meta.materialCode === 'string' ? meta.materialCode.trim().toUpperCase() : '';
  const printable = Boolean(meta.printable);
  const measured = normalizeBboxSize(bboxSize !== undefined ? bboxSize : part?.size);
  const entry = lookupBomEntry(bomIndex, name);

  if (entry && entry.line) {
    const line = entry.line;
    const countInLine = Number.isInteger(entry.countInLine) ? entry.countInLine : (Array.isArray(line.parts) ? line.parts.length : 0);
    const indexInLine = Number.isInteger(entry.indexInLine) ? entry.indexInLine : 0;
    const position = indexInLine + 1;
    const countInBuild = Number.isFinite(Number(line.qty)) && Number(line.qty) > 0
      ? Number(line.qty)
      : countInLine;
    const sameMeshCount = countInLine === countInBuild;
    const positionLabel = sameMeshCount
      ? `${position} of ${countInBuild}`
      : `mesh ${position} of ${countInLine} (${countInBuild} in build)`;
    const buildCountLabel = sameMeshCount
      ? `${position} of ${countInBuild} in this build`
      : `mesh ${position} of ${countInLine} · ${countInBuild} in this build`;
    const note = typeof line.note === 'string' ? line.note : '';
    const allEntries = Array.isArray(entry.lines) ? entry.lines : [];
    const additionalLines = allEntries.slice(1).map((e) => e.line).filter(Boolean);

    return {
      kind: 'hardware',
      name,
      title: String(line.item || ''),
      category: String(line.group || ''),
      countInBuild,
      indexInLine,
      countInLine,
      position,
      positionLabel,
      buildCountLabel,
      note,
      partNote: extractPartNote(note, name),
      optional: Boolean(line.optional),
      measured,
      siblings: Array.isArray(line.parts) ? [...line.parts] : [],
      additionalLines,
      materialCode: code || null,
      printable,
    };
  }

  let kind = 'unknown';
  if (code === 'B' || code === 'W' || code === 'P' || printable) {
    kind = 'printed';
  } else if (code === 'M' || code === 'C') {
    kind = 'unlisted-hardware';
  }

  return {
    kind,
    name,
    title: null,
    category: null,
    countInBuild: 0,
    indexInLine: -1,
    countInLine: 0,
    position: 0,
    positionLabel: null,
    buildCountLabel: null,
    note: '',
    partNote: null,
    optional: false,
    measured,
    siblings: [],
    additionalLines: [],
    materialCode: code || null,
    printable,
  };
}

/**
 * Pure helper: shorten a hardware item string for pills/tooltips (~50 chars).
 */
export function truncateHardwareName(text, maxLen = SHORT_ITEM_MAX_CHARS) {
  const s = String(text || '').trim();
  if (!s || s.length <= maxLen) return s;
  const slice = s.slice(0, maxLen - 1);
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastSpace >= Math.floor(maxLen * 0.6) ? slice.slice(0, lastSpace) : slice;
  return cut.replace(/[,;:\s-]+$/, '') + '…';
}

/**
 * Pure helper: summarise a multi-part selection by hardware item / part kind.
 */
export function summarizeSelection(parts, bomIndex) {
  const list = Array.isArray(parts) ? parts : [];
  const groups = [];
  const byKey = new Map();

  for (const part of list) {
    const desc = describePart(part, bomIndex);
    let key, label, line = null;
    if (desc.kind === 'hardware') {
      key = `hw:${desc.title}`;
      label = desc.title;
      line = lookupBomEntry(bomIndex, desc.name)?.line || null;
    } else if (desc.kind === 'printed') {
      key = 'kind:printed';
      label = 'printed part';
    } else if (desc.kind === 'unlisted-hardware') {
      key = 'kind:unlisted-hardware';
      label = 'unlisted purchased part';
    } else {
      key = 'kind:unknown';
      label = 'other part';
    }
    let entry = byKey.get(key);
    if (!entry) {
      entry = { key, kind: desc.kind, label, count: 0, line };
      byKey.set(key, entry);
      groups.push(entry);
    }
    entry.count++;
  }

  const total = list.length;
  const partsWord = total === 1 ? 'part' : 'parts';
  const summaryText = total > 0
    ? `${total} ${partsWord}: ${groups.map((g) => `${g.count}× ${g.label}`).join(', ')}`
    : '';
  const singleHardwareLine = groups.length === 1 && groups[0].kind === 'hardware' ? groups[0].line : null;

  return { total, groups, summaryText, singleHardwareLine };
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function formatPartNotePrefix(partNote) {
  return /\b(trim|cut|shorten|saw|deburr|file|grind)\b/i.test(partNote) ? '✂ ' : '★ ';
}

export function createPartIdentityController(viewerApi) {
  const cardEl = document.getElementById('insp-identity-card');
  const selHudHwEl = document.getElementById('sel-hud-hw');
  const hoverHwEl = document.getElementById('hover-hw');
  const hoverPillEl = document.getElementById('hover-pill');

  let currentModelId = null;
  let bomRevision = null;
  let bomLines = [];
  let bomIndex = new Map();

  let hoveredPartId = null;
  let hoverTimer = null;

  function hasBom() {
    return bomLines.length > 0;
  }

  function clearHoverTooltip() {
    if (hoverTimer !== null) {
      clearTimeout(hoverTimer);
      hoverTimer = null;
    }
    hoveredPartId = null;
    if (hoverHwEl) {
      hoverHwEl.classList.add('hidden');
      hoverHwEl.textContent = '';
      hoverHwEl.title = '';
    }
  }

  function setBom(modelId, bom) {
    const modelChanged = modelId !== currentModelId;
    const nextRev = bom?.revision ?? null;
    if (!modelChanged && nextRev === bomRevision && Boolean(bom) === hasBom()) {
      return;
    }
    currentModelId = modelId || null;
    bomRevision = nextRev;
    bomLines = Array.isArray(bom?.lines) ? bom.lines : [];
    bomIndex = buildBomIndex(bomLines);
    clearHoverTooltip();
    refresh();
  }

  function renderHardwareBody(frag, desc) {
    const head = el('div', 'identity-head');
    head.append(el('span', 'identity-eyebrow', 'What is this?'));
    if (desc.category) {
      head.append(el('span', 'identity-cat-chip', desc.category));
    }
    if (desc.optional) {
      head.append(el('span', 'identity-opt-chip', 'optional'));
    }
    frag.append(head);

    const titleEl = el('div', 'identity-title', desc.title);
    frag.append(titleEl);

    const metaRow = el('div', 'identity-meta-row');
    if (desc.buildCountLabel) {
      metaRow.append(el('span', 'identity-count', desc.buildCountLabel));
    }
    if (desc.measured) {
      const measEl = el('span', 'identity-measured', desc.measured.label);
      measEl.title = `Bounding box: ${desc.measured.dimsText}`;
      metaRow.append(measEl);
    }
    if (metaRow.childNodes.length) frag.append(metaRow);

    if (desc.partNote) {
      const noteCallout = el(
        'div',
        'identity-part-note',
        `${formatPartNotePrefix(desc.partNote)}${desc.partNote}`,
      );
      frag.append(noteCallout);
    }

    if (desc.note) {
      const details = el('details', 'identity-note-details');
      details.append(el('summary', '', 'Purchase note'));
      details.append(el('p', 'identity-note-body', desc.note));
      frag.append(details);
    }

    if (Array.isArray(desc.additionalLines) && desc.additionalLines.length > 0) {
      const extraWrap = el('div', 'identity-meta-row');
      extraWrap.style.cssText = 'flex-direction:column;align-items:flex-start;gap:2px;';
      extraWrap.append(el('span', 'identity-count', `Also in ${desc.additionalLines.length} other BOM line${desc.additionalLines.length === 1 ? '' : 's'}:`));
      for (const extra of desc.additionalLines) {
        const extraBtn = el('button', 'mini-btn', truncateHardwareName(extra.item, SHORT_ITEM_MAX_CHARS));
        extraBtn.type = 'button';
        extraBtn.title = `Show "${extra.item}" in BOM`;
        extraBtn.addEventListener('click', () => viewerApi.showInBom?.(extra.item));
        extraWrap.append(extraBtn);
      }
      frag.append(extraWrap);
    }

    const actions = el('div', 'identity-actions');
    if (desc.siblings.length > 1) {
      const btnAll = el('button', 'mini-btn', `Select all ${desc.siblings.length}`);
      btnAll.type = 'button';
      btnAll.title = `Select all ${desc.siblings.length} matching CAD parts`;
      btnAll.addEventListener('click', () => {
        viewerApi.locatePartsByName?.(desc.siblings, { focus: false });
      });
      actions.append(btnAll);
    }

    const btnBom = el('button', 'mini-btn', 'Show in BOM');
    btnBom.type = 'button';
    btnBom.title = 'Switch to BOM tab and highlight this hardware item';
    btnBom.addEventListener('click', () => {
      viewerApi.showInBom?.(desc.title);
    });
    actions.append(btnBom);

    const btnCopy = el('button', 'mini-btn', 'Copy name');
    btnCopy.type = 'button';
    btnCopy.title = 'Copy exact purchase name to clipboard';
    btnCopy.addEventListener('click', () => {
      viewerApi.copyText?.(desc.title, 'copied hardware name');
    });
    actions.append(btnCopy);

    frag.append(actions);
  }

  function renderIdentityCard(selectedRecs, primaryRec) {
    if (!cardEl) return;

    const recs = Array.isArray(selectedRecs) ? selectedRecs.filter(Boolean) : [];
    const primary = primaryRec || (recs.length ? recs[recs.length - 1] : null);

    // Requirement 7: non-R8 models and dropped files with no BOM -> card does not show.
    if (!hasBom() || !primary) {
      cardEl.className = 'identity-card hidden';
      cardEl.replaceChildren();
      return;
    }

    const frag = document.createDocumentFragment();

    // Multi-selection summary
    if (recs.length > 1) {
      const summary = summarizeSelection(recs, bomIndex);
      if (summary.singleHardwareLine) {
        cardEl.className = 'identity-card kind-hardware';
        frag.append(el('div', 'identity-multi-banner', summary.summaryText));
        const desc = describePart(primary, bomIndex, primary.size);
        renderHardwareBody(frag, desc);
      } else {
        cardEl.className = 'identity-card kind-multi';
        const head = el('div', 'identity-head');
        head.append(el('span', 'identity-eyebrow', 'Selection summary'));
        frag.append(head);
        frag.append(el('div', 'identity-multi-summary', summary.summaryText));

        const list = el('div', 'identity-multi-list');
        for (const g of summary.groups) {
          const row = el('div', 'identity-multi-row');
          row.append(
            el('span', 'identity-multi-qty', `${g.count}×`),
            el('span', 'identity-multi-label', g.label),
          );
          if (g.kind === 'hardware' && g.line) {
            const btn = el('button', 'mini-btn', 'BOM');
            btn.type = 'button';
            btn.title = 'Show in BOM';
            btn.addEventListener('click', () => viewerApi.showInBom?.(g.line.item));
            row.append(btn);
          }
          list.append(row);
        }
        frag.append(list);
      }
      cardEl.replaceChildren(frag);
      return;
    }

    // Single selection
    const desc = describePart(primary, bomIndex, primary.size);

    if (desc.kind === 'hardware') {
      cardEl.className = 'identity-card kind-hardware';
      renderHardwareBody(frag, desc);
      cardEl.replaceChildren(frag);
      return;
    }

    if (desc.kind === 'printed') {
      cardEl.className = 'identity-card kind-printed';
      const printInfo = viewerApi.getPrintInfo?.(desc.name) || null;
      const hasPrintPlan = Boolean(printInfo || desc.printable);
      let lineText;
      if (hasPrintPlan) {
        const mat = printInfo?.material || null;
        lineText = mat
          ? `Printed part · ${mat} · see Print card`
          : 'Printed part · see Print card';
      } else {
        lineText = 'Printed part · not in print plan yet';
      }
      frag.append(el('div', 'identity-printed-line', lineText));
      cardEl.replaceChildren(frag);
      return;
    }

    if (desc.kind === 'unlisted-hardware') {
      cardEl.className = 'identity-card kind-unlisted';
      const head = el('div', 'identity-head');
      head.append(el('span', 'identity-warn-title', 'Purchased part not in BOM'));
      if (desc.materialCode) {
        const matLabel = desc.materialCode === 'C' ? 'Carbon' : 'Metal';
        head.append(el('span', 'identity-warn-chip', matLabel));
      }
      frag.append(head);
      if (desc.measured) {
        frag.append(el(
          'div',
          'identity-unlisted-dims',
          `${desc.measured.label} (${desc.measured.dimsText})`,
        ));
      }
      cardEl.replaceChildren(frag);
      return;
    }

    // Unknown part (no BOM entry, no materialCode/printable)
    cardEl.className = 'identity-card hidden';
    cardEl.replaceChildren();
  }

  function updateSelectionHud(selectedRecs, primaryRec) {
    if (!selHudHwEl) return;
    const recs = Array.isArray(selectedRecs) ? selectedRecs.filter(Boolean) : [];
    const primary = primaryRec || (recs.length ? recs[recs.length - 1] : null);

    if (!hasBom() || !primary) {
      selHudHwEl.classList.add('hidden');
      selHudHwEl.textContent = '';
      selHudHwEl.title = '';
      return;
    }

    let hardwareTitle = null;
    if (recs.length === 1) {
      const desc = describePart(primary, bomIndex, primary.size);
      if (desc.kind === 'hardware') hardwareTitle = desc.title;
    } else if (recs.length > 1) {
      const summary = summarizeSelection(recs, bomIndex);
      if (summary.singleHardwareLine) hardwareTitle = summary.singleHardwareLine.item;
    }

    if (hardwareTitle) {
      selHudHwEl.textContent = truncateHardwareName(hardwareTitle, SHORT_ITEM_MAX_CHARS);
      selHudHwEl.title = hardwareTitle;
      selHudHwEl.classList.remove('hidden');
    } else {
      selHudHwEl.classList.add('hidden');
      selHudHwEl.textContent = '';
      selHudHwEl.title = '';
    }
  }

  function onHoverChanged(rec) {
    const nextId = rec ? rec.id : null;
    if (nextId === hoveredPartId) return;

    clearHoverTooltip();
    if (!rec || !hasBom()) return;

    const entry = bomIndex.get(rec.meta?.name);
    if (!entry?.line?.item) return;

    hoveredPartId = nextId;
    const itemTitle = entry.line.item;
    hoverTimer = setTimeout(() => {
      hoverTimer = null;
      if (hoveredPartId !== nextId) return;
      if (!hoverHwEl || !hoverPillEl || hoverPillEl.classList.contains('hidden')) return;
      hoverHwEl.textContent = truncateHardwareName(itemTitle, SHORT_ITEM_MAX_CHARS);
      hoverHwEl.title = itemTitle;
      hoverHwEl.classList.remove('hidden');
    }, HOVER_DELAY_MS);
  }

  function getPaletteItems() {
    if (!hasBom()) return [];
    return bomLines.map((line) => {
      const partCount = Array.isArray(line.parts) ? line.parts.length : 0;
      const subBits = [
        `×${line.qty}`,
        line.group || 'Hardware',
        partCount > 0 ? `${partCount} ${partCount === 1 ? 'part' : 'parts'}` : 'not modelled in 3D',
      ];
      const item = {
        id: `hw:${line.item}`,
        title: line.item,
        subtitle: subBits.join(' · '),
        category: 'Hardware',
        run: () => {
          if (partCount > 0) {
            viewerApi.locatePartsByName?.(line.parts, { focus: true });
          } else {
            viewerApi.showInBom?.(line.item);
            viewerApi.showToast?.('Not modelled in 3D — shown in BOM');
          }
        },
      };
      if (partCount > 0) {
        item.altRun = () => {
          viewerApi.locatePartsByName?.(line.parts, { focus: true, isolate: true });
        };
      }
      return item;
    });
  }

  function refresh() {
    const selected = viewerApi.getSelectedParts?.() || [];
    const primary = viewerApi.getPrimarySelectedPart?.() || null;
    renderIdentityCard(selected, primary);
    updateSelectionHud(selected, primary);
  }

  if (typeof viewerApi.onPrintabilityChanged === 'function') {
    viewerApi.onPrintabilityChanged(() => refresh());
  }

  return {
    setBom,
    renderIdentityCard,
    updateSelectionHud,
    onHoverChanged,
    clearHoverTooltip,
    getPaletteItems,
    refresh,
    getBomIndex: () => bomIndex,
  };
}

// Part Studio: Tab between the assembly and a single-part view, pick a flat
// face, and draw an Onshape-style 2D sketch on it that can be sent to the
// coding agent (saved under .cad-ide/sketches/ and queued as a request).
//
// Tools, shortcuts, inferences, colours and dimension behaviour follow
// Onshape's sketcher (cad.onshape.com/help: shortcut_keys, sketch-tools,
// Sketch/dimension, Sketch/working_with_constraints, Sketch/automatic_inferencing,
// colors). Drawing tools are declared once as builders (TOOL_BUILD) that run
// on a scratch copy for the live preview and on the real sketch to commit.
import {
  ORIGIN_ID, addConstraint, addEntity, addPoint, analyze, applyConstraint, arcAngles, buildFaceIndex, chainOf,
  chainSignedDistance, chamferCorner, circleFrom3, circularPattern, closedLoops, closestOnSegment, constraintErrors, cornerLines,
  createSketch, curveClosest, curveDist, curveOf, curvePolyline, distToEntity, entityPointIds, entityPolyline,
  entityStatus, exportSketch, exportSketchDxf, extend, FASTENER_TAGS, fillet, findPlanarFace, fitOutline, fromPlane,
  gcPoints, getEntity, getPoint, isRealFace, linearPattern, measure, mergePoints, mirror, niceStep, offsetChain,
  orientDimension, planeFrame, pointOnSpec, pointStatus, polygon, radiusOf, removeEntities, setEntityTag,
  sketchPolylines, sketchToSvg, slotAround, solve, summarizeSketch, toPlane, trim, useEdge,
  DIMENSION_TYPES,
} from './sketch-core.js';
import { projectFetch, projectKey } from './project-store.js';

const STORE_KEY = 'cadide.sketches.v2.';
const SNAP_PX = 9;
const HIT_PX = 7;
const TAU = Math.PI * 2;
const MONO = '"JetBrains Mono", monospace';

// ---------------------------------------------------------------------------
// Tools. Keys are Onshape's default sketch shortcuts; `steps` drive the
// step-by-step hint for drawing tools; `hint` is the one-line help.
// ---------------------------------------------------------------------------
const T = {
  select: { label: 'Select', key: 'Esc', hint: 'Click or window-select (left→right inside, right→left crossing) · drag geometry · double-click a dimension to edit' },
  undo: { label: 'Undo', key: 'Ctrl+Z', icon: 'M8 8H4V4M4 8a8 8 0 1 1 2 6' },
  redo: { label: 'Redo', key: 'Ctrl+Y', icon: 'M14 8h4V4M18 8a8 8 0 1 0-2 6' },
  line: { label: 'Line', key: 'L', icon: 'M4 18L18 4', dots: [[4, 18], [18, 4]], steps: ['start point', 'end point'], hint: 'Click-click to chain or click-drag one segment · hover back over the end point (or Shift+A) for a tangent arc · type a length' },
  crect: { label: 'Center-point rectangle', key: 'R', icon: 'M4 6h14v11H4z', dots: [[11, 11.5], [18, 17]], steps: ['center', 'corner (Alt = square)'], hint: 'Then type width, Enter, height, Enter' },
  rect: { label: 'Corner rectangle', key: 'G', icon: 'M4 6h14v11H4z', dots: [[4, 6], [18, 17]], steps: ['first corner', 'opposite corner (Alt = square)'], hint: 'Then type width, Enter, height, Enter' },
  circle: { label: 'Center-point circle', key: 'C', icon: 'M11 4a7 7 0 1 0 0.01 0', dots: [[11, 11]], steps: ['center', 'edge'], hint: 'Then type a diameter' },
  circle3: { label: '3-point circle', icon: 'M11 4a7 7 0 1 0 0.01 0', dots: [[4, 11], [11, 4], [18, 11]], steps: ['first point', 'second point', 'third point'] },
  arc: { label: '3-point arc', key: 'A', icon: 'M4 15A7 7 0 0 1 18 15', dots: [[4, 15], [18, 15], [11, 8]], steps: ['start', 'end', 'a point on the arc'] },
  tarc: { label: 'Tangent arc', key: 'Shift+A', icon: 'M3 18H10M10 18A6 6 0 0 0 16 12', dots: [[10, 18], [16, 12]], steps: ['end of a line or arc', 'arc end'] },
  carc: { label: 'Center-point arc', icon: 'M4 15A7 7 0 0 1 18 15', dots: [[11, 15], [4, 15], [18, 15]], steps: ['center', 'start', 'end (sweep to pick the side)'] },
  polygon: { label: 'Inscribed polygon', icon: 'M11 3l7 4v8l-7 4-7-4V7z', dots: [[11, 11]], steps: ['center', 'a vertex'], hint: 'Type a number while drawing (or ↑/↓) to set the side count' },
  slot: { label: 'Slot', icon: 'M7 7h8a4 4 0 0 1 0 8H7a4 4 0 0 1 0-8z', dots: [[7, 11], [15, 11]], steps: ['centerline start', 'centerline end', 'width'] },
  spline: { label: 'Spline', icon: 'M3 16C7 4 12 20 19 6', dots: [[3, 16], [19, 6]], steps: ['first point', 'next point (Enter or double-click finishes)'] },
  point: { label: 'Point', key: 'Shift+S', dots: [[11, 11]], icon: 'M7 11h1.5M13.5 11H15M11 7v1.5M11 13.5V15', steps: ['location'] },
  text: { label: 'Note for the agent', icon: 'M5 5h12M11 5v13', steps: ['location, then type the note'] },
  construction: { label: 'Construction', key: 'Q', icon: 'M4 18L18 4', dash: true, hint: 'Toggles the selection, or the mode for new geometry' },
  fillet: { label: 'Sketch fillet', key: 'Shift+F', icon: 'M5 3v8a7 7 0 0 0 7 7h7', hint: 'Click a corner between two lines, enter the radius · more corners get equal fillets' },
  use: { label: 'Use (project face edges)', key: 'U', icon: 'M11 3v9M7.5 8.5L11 12l3.5-3.5M3 17h16', hint: 'Click face edges to project them · click inside the face to use its whole outline' },
  trim: { label: 'Trim', key: 'M', icon: 'M3 11h5M14 11h5M11 4v14', extra: 'M8 9l6 4M8 13l6-4', hint: 'Click a piece to trim it back to the nearest intersections · drag across pieces to trim them all' },
  extend: { label: 'Extend', key: 'X', icon: 'M3 11h8M18 4v14', extra: 'M12 11h5', extraDash: true, hint: 'Click near the end of a line or arc to extend it to the next boundary' },
  offset: { label: 'Offset', key: 'O', icon: 'M3 17C7 9 15 9 19 17', extra: 'M3 11C7 3 15 3 19 11', extraDash: true, hint: 'Click a curve or loop, move to the side, click (or type the distance)' },
  mirror: { label: 'Mirror', icon: 'M4 7l4 4-4 4zM18 7l-4 4 4 4z', extra: 'M11 3v16', extraDash: true, hint: 'Click the mirror line, then each entity to mirror' },
  dimension: { label: 'Dimension', key: 'D', icon: 'M4 7v10M18 7v10M4 12h14M7 10l-3 2 3 2M15 10l3 2-3 2', hint: 'Pick a line, circle, arc, two points, a point + line, or two lines (face edges, corners and hole centers count) · move to choose horizontal / vertical / aligned · click · type the value' },
  coincident: { label: 'Coincident', key: 'I', glyph: '◉', hint: 'Two points, a point and a curve, or two lines (collinear)' },
  concentric: { label: 'Concentric', key: 'Shift+O', glyph: '◎', hint: 'Two circles/arcs, or a circle and a point' },
  parallel: { label: 'Parallel', key: 'B', glyph: '∥', hint: 'Two or more lines' },
  tangent: { label: 'Tangent', key: 'T', icon: 'M3 17h16', extra: 'M11 17a5 5 0 1 0 0.01 0', hint: 'A line and a circle/arc, or two circles/arcs' },
  horizontal: { label: 'Horizontal', key: 'H', glyph: 'H', hint: 'Lines, or two points' },
  vertical: { label: 'Vertical', key: 'V', glyph: 'V', hint: 'Lines, or two points' },
  perpendicular: { label: 'Perpendicular', key: 'Shift+L', glyph: '⊥', hint: 'Two lines' },
  equal: { label: 'Equal', key: 'E', glyph: '=', hint: 'Two or more lines, or circles/arcs' },
  midpoint: { label: 'Midpoint', key: 'Shift+M', icon: 'M3 15L19 7', dots: [[11, 11]], hint: 'A point and a line or arc' },
  normal: { label: 'Normal', key: 'Shift+K', icon: 'M11 4a7 7 0 1 0 0.01 0', extra: 'M11 11L21 1', dots: [[11, 11]], hint: 'A line and a circle/arc: the line passes through its center' },
  symmetric: { label: 'Symmetric', key: 'Shift+Q', icon: 'M11 3v16', extra: 'M3 11h3M16 11h3', dots: [[5, 11], [17, 11]], hint: 'Two points (or two lines / circles), then the symmetry line' },
  fix: { label: 'Fix', key: 'Shift+J', icon: 'M7 10V7a4 4 0 0 1 8 0v3M5 10h12v9H5z', hint: 'Points or curves to lock in place' },
  chamfer: { label: 'Chamfer', icon: 'M5 4v13h13M5 11l6 6', extra: 'M5 4h0', hint: 'Select two meeting lines (or click a corner point), then enter distance (or d1, d2)' },
  cpattern: { label: 'Bolt circle', icon: 'M11 4a7 7 0 1 0 0.01 0', dots: [[11, 4], [18, 11], [11, 18], [4, 11]], hint: 'Select entities, then generate a circular / bolt-circle pattern' },
  lpattern: { label: 'Linear pattern', dots: [[6, 7], [11, 7], [16, 7], [6, 15], [11, 15], [16, 15]], hint: 'Select entities, then repeat them in a 1D/2D grid' },
  tag: { label: 'Tag fit', icon: 'M3 11l7-7h8v8l-7 7z', dots: [[14.5, 7.5]], hint: 'Annotate selected holes/entities with fastener or bearing fit tags' },
  dxf: { label: 'Export DXF', icon: 'M11 3v11M7 10l4 4 4-4M4 18h14', hint: 'Download non-construction geometry as DXF R12 (mm)' },
};

// Toolbar layout: arrays inside a group are dropdowns (like Onshape's).
const TOOLBAR = [
  ['line', ['crect', 'rect'], ['circle', 'circle3'], ['arc', 'tarc', 'carc'], 'polygon', 'slot', 'spline', 'point', 'text'],
  ['construction', 'fillet', 'use', 'trim', 'extend', 'offset', 'mirror'],
  ['dimension'],
  ['coincident', 'concentric', 'parallel', 'tangent', 'horizontal', 'vertical', 'perpendicular', 'equal', 'midpoint', 'normal', 'symmetric', 'fix'],
  ['chamfer', 'cpattern', 'lpattern', 'tag', 'dxf'],
];
const QUICK = ['line', 'crect', 'circle', 'arc', 'tarc', 'dimension', 'construction', 'trim', 'use', 'offset', 'fillet', 'chamfer', 'cpattern', 'coincident', 'tangent', 'horizontal', 'vertical', 'equal'];
const CONSTRAINT_TOOLS = new Set(TOOLBAR[3]);
const PICK_TOOLS = new Set([...CONSTRAINT_TOOLS, 'dimension', 'fillet', 'chamfer', 'use', 'trim', 'extend', 'offset', 'mirror']);
// 'shift+a' -> 'tarc', 'l' -> 'line', … (derived from T so the help never drifts)
const KEYMAP = Object.fromEntries(Object.entries(T)
  .filter(([id, t]) => t.key && !['select', 'undo', 'redo'].includes(id))
  .map(([id, t]) => [t.key.toLowerCase(), id]));

const unit = (v) => { const L = Math.hypot(v[0], v[1]) || 1; return [v[0] / L, v[1] / L]; };
const fmt = (v) => (Number.isFinite(v) ? String(Math.round(v * 1000) / 1000) : '');
function parseExpr(txt) {
  const s = String(txt).trim().replace(/\s*mm$/i, '').replace(/,/g, '.');
  if (!s) return NaN;
  if (/in$/i.test(s)) return parseExpr(s.replace(/\s*in$/i, '')) * 25.4;
  if (!/^[\d.+\-*/() ]+$/.test(s)) return NaN;
  try { return Number(Function(`"use strict"; return (${s});`)()); } catch { return NaN; }
}
function tangentArcGeo(S, dir, E) {
  const N = [-dir[1], dir[0]], d = [E[0] - S[0], E[1] - S[1]];
  const dn = d[0] * N[0] + d[1] * N[1];
  if (Math.abs(dn) < 1e-9 * Math.max(1, Math.hypot(...d))) return null;
  const r = (d[0] * d[0] + d[1] * d[1]) / (2 * dn);
  return { C: [S[0] + N[0] * r, S[1] + N[1] * r], r: Math.abs(r), ccw: r > 0 };
}

export function createPartStudio(ctx) {
  const { THREE, canvas, viewportWrap, controls } = ctx;

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------
  const st = {
    partId: null, snapshot: null, hoverFace: null, selFace: null, hide3d: false,
    sketch: null,
    sketchCtx: null,       // { rec, frame, refSegs, refVerts, refEdges, prevProjection, prevButtons }
    tool: 'select',
    construction: false,
    gridSnap: false,       // Onshape: grid snapping off by default
    showConstraints: false,
    shift: false, alt: false,
    draft: null,           // drawing: { snaps, chainStart?, prev?, tangent?, arcMode?, single?, sweep? }
    preview: null,         // { sk, ents, label } or { rubber: [[x, y]...] }
    polySides: 6,
    picks: [],             // picks for constraint / dimension tools
    dimPlace: null,        // dimension waiting to be placed
    offset: null,          // { chain, d }
    mirrorAxis: null,
    fillet: null,          // { r, first }
    lastCreated: null,     // for dimension-as-you-sketch
    cursor: null, rawCursor: null, snap: null,
    woken: [],             // lines "woken up" by hovering, for parallel/perpendicular inference
    selection: new Set(),  // entity ids, 'pt:<id>', 'k:<constraint id>', 'ref:<edge index>'
    hoverItem: null, drag: null,
    analysis: null, entStatus: new Map(), ptStatus: new Map(), errors: new Set(), errEnts: new Set(),
    undo: [], redo: [],
    showNeighbors: false, neighborIds: new Set(), neighborMatBackup: new Map(),
    neighborSegs: [], neighborEdges: [], neighborPts: [],
    chamferFirstLine: null,
    diskDirty: false, autoSaveTimer: 0,
  };
  const faceIndexCache = new WeakMap();
  const groupOf = new Map(); // tool id -> dropdown key

  // ---------------------------------------------------------------------------
  // DOM
  // ---------------------------------------------------------------------------
  const el = (tag, cls, html) => { const n = document.createElement(tag); if (cls) n.className = cls; if (html != null) n.innerHTML = html; return n; };
  const add = (n) => { viewportWrap.appendChild(n); return n; };
  const overlay = add(el('canvas'));
  overlay.id = 'sketch-overlay';
  const octx = overlay.getContext('2d');

  const modeBar = add(el('div', 'ps-modebar hidden', `
    <button class="ps-mode" data-mode="assembly" title="Back to the assembly (Tab)">Assembly</button>
    <button class="ps-mode active" data-mode="part" title="Single-part view (Tab)"><span class="ps-part-name"></span></button>
    <button class="ps-mode ps-neighbors-btn" type="button" title="Show mating neighbor parts as translucent ghosts">Neighbors</button>
    <span class="ps-tabhint">Tab</span>`));
  modeBar.querySelector('[data-mode="assembly"]').addEventListener('click', () => exitPartView());
  modeBar.querySelector('.ps-neighbors-btn').addEventListener('click', () => toggleNeighbors());

  const partPanel = add(el('div', 'ps-panel hidden', `
    <div class="ps-panel-head">
      <span class="ps-panel-title">Part view</span>
      <button class="mini-btn ps-new-sketch" title="Sketch on the selected flat face (Shift+S)">✏ New sketch</button>
    </div>
    <div class="ps-origin-warn hidden" style="margin:6px 0;padding:5px 7px;border-radius:5px;border:1px solid rgba(180,83,9,0.35);background:rgba(245,158,11,0.12);color:#92400e;font-size:11px;line-height:1.35;"></div>
    <div class="ps-face-info"></div>
    <div class="ps-sketch-list"></div>`));
  partPanel.querySelector('.ps-new-sketch').addEventListener('click', () => startSketch());

  const toolbar = add(el('div', 'sk-toolbar hidden'));
  TOOLBAR.forEach((grp, gi) => {
    if (gi) toolbar.appendChild(el('span', 'sk-sep'));
    grp.forEach((item, ii) => {
      if (!Array.isArray(item)) { toolbar.appendChild(toolButton(item)); return; }
      const gkey = `g${gi}-${ii}`;
      for (const id of item) groupOf.set(id, gkey);
      const main = toolButton(item[0]);
      main.dataset.group = gkey;
      const caret = el('button', 'sk-caret', '▾');
      caret.type = 'button';
      caret.setAttribute('aria-label', 'More tools');
      caret.addEventListener('click', (ev) => { ev.stopPropagation(); openMenu(caret, item); });
      const wrap = el('span', 'sk-group');
      wrap.append(main, caret);
      toolbar.appendChild(wrap);
    });
  });
  const finishWrap = el('span', 'sk-finish', `
    <button type="button" class="sk-ok" title="Finish sketch (Enter)">✓</button>
    <button type="button" class="sk-cancel" title="Discard changes">✕</button>`);
  toolbar.appendChild(finishWrap);
  finishWrap.querySelector('.sk-ok').addEventListener('click', () => finishSketch(true));
  finishWrap.querySelector('.sk-cancel').addEventListener('click', () => finishSketch(false));

  const menu = add(el('div', 'sk-menu hidden'));
  const quick = add(el('div', 'sk-quick hidden'));
  const keysPanel = add(el('div', 'sk-keys hidden'));
  const tip = add(el('div', 'sk-tip hidden'));
  const roboDialog = add(el('div', 'sk-robo-dialog hidden'));
  roboDialog.style.cssText = 'position:absolute;z-index:45;min-width:220px;max-width:280px;padding:10px 12px;border-radius:8px;border:1px solid rgba(148,163,184,0.4);background:var(--surface,rgba(28,28,26,0.96));color:var(--ink,#f5f5f4);box-shadow:0 10px 30px rgba(0,0,0,0.28);font-size:12px;';
  document.addEventListener('pointerdown', (ev) => {
    if (!menu.contains(ev.target) && !ev.target.closest?.('.sk-caret')) menu.classList.add('hidden');
    if (!quick.contains(ev.target)) quick.classList.add('hidden');
    if (!roboDialog.contains(ev.target) && !ev.target.closest?.('.sk-tool')) roboDialog.classList.add('hidden');
  }, true);

  const sideCard = add(el('div', 'sk-card hidden', `
    <div class="sk-card-head"><input class="sk-name" spellcheck="false" aria-label="Sketch name"><span class="sk-undo-wrap"></span></div>
    <div class="sk-dof"></div>
    <div class="sk-origin-warn hidden" style="margin:4px 0 6px;padding:4px 7px;border-radius:5px;border:1px solid rgba(180,83,9,0.35);background:rgba(245,158,11,0.12);color:#92400e;font-size:10.5px;line-height:1.3;"></div>
    <textarea class="sk-note" rows="3" placeholder="What should the agent do with it? e.g. Cut this pocket 3 mm deep. Add M3 holes at the circles."></textarea>
    <details class="sk-details"><summary class="sk-counts"></summary><div class="sk-summary"></div></details>
    <div class="sk-toggles">
      <label class="sk-check"><input type="checkbox" class="sk-show-constraints"> Constraints <span class="muted">(Shift)</span></label>
      <label class="sk-check"><input type="checkbox" class="sk-grid-snap"> Grid snap</label>
      <label class="sk-check"><input type="checkbox" class="sk-neighbors"> Neighbors</label>
      <button type="button" class="mini-btn sk-project-neighbors" title="Project nearby neighbor edges & hole centers onto this sketch">Project</button>
    </div>
    <div class="sk-card-actions">
      <button type="button" class="primary-btn small sk-send">Send to agent</button>
      <button type="button" class="mini-btn sk-save-disk" title="Save sketch JSON/SVG to .cad-ide/sketches/">Save to disk</button>
      <button type="button" class="mini-btn sk-copy" title="Copy the sketch summary">copy</button>
      <button type="button" class="mini-btn sk-keys-btn" title="Sketch shortcuts (Shift+/)">keys</button>
    </div>`));
  const $ = (sel) => sideCard.querySelector(sel);
  $('.sk-send').addEventListener('click', () => sendToAgent());
  $('.sk-save-disk').addEventListener('click', () => saveSketchToDisk({ quiet: false }));
  $('.sk-project-neighbors').addEventListener('click', () => projectNeighborEdges());
  $('.sk-copy').addEventListener('click', () => ctx.copyText(sketchPromptText(st.sketch, st.sketchCtx?.rec, $('.sk-note').value.trim(), null), 'sketch copied'));
  $('.sk-keys-btn').addEventListener('click', () => toggleKeys());
  $('.sk-name').addEventListener('input', (e) => { if (st.sketch) { st.sketch.name = e.target.value; st.diskDirty = true; scheduleDiskAutoSave(); } });
  $('.sk-note').addEventListener('input', (e) => { if (st.sketch) { st.sketch.note = e.target.value; st.diskDirty = true; scheduleDiskAutoSave(); } });
  $('.sk-show-constraints').addEventListener('change', (e) => { st.showConstraints = e.target.checked; markDirty(); });
  $('.sk-grid-snap').addEventListener('change', (e) => { st.gridSnap = e.target.checked; markDirty(); });
  $('.sk-neighbors').addEventListener('change', (e) => { toggleNeighbors(e.target.checked); });
  for (const id of ['undo', 'redo']) $('.sk-undo-wrap').appendChild(toolButton(id));

  const status = add(el('div', 'sk-status hidden'));
  const valueBox = add(el('div', 'sk-value hidden', '<span class="sk-value-label"></span><input type="text" inputmode="decimal" spellcheck="false"><span class="sk-value-hint">Enter</span>'));
  const valueInput = valueBox.querySelector('input');
  let valueCommit = null, valueCancel = null;
  valueInput.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') { const fn = valueCommit; closeValueBox(); fn?.(valueInput.value); }
    else if (e.key === 'Escape') { const fn = valueCancel; closeValueBox(); fn?.(); }
  });
  valueInput.addEventListener('blur', () => setTimeout(() => {
    if (document.activeElement !== valueInput && !valueBox.classList.contains('hidden')) { const fn = valueCancel; closeValueBox(); fn?.(); }
  }, 150));

  function toolIcon(id) {
    const t = T[id];
    if (t.glyph) return `<span class="sk-glyph">${t.glyph}</span>`;
    const dots = (t.dots || []).map(([x, y]) => `<circle cx="${x}" cy="${y}" r="1.7" fill="currentColor" stroke="none"/>`).join('');
    const path = (d, dash) => (d ? `<path d="${d}" ${dash ? 'stroke-dasharray="2.4 2.1"' : ''}/>` : '');
    return `<svg viewBox="0 0 22 22" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${path(t.icon, t.dash)}${path(t.extra, t.extraDash)}${dots}</svg>`;
  }
  function toolButton(id) {
    const b = el('button', 'sk-tool', toolIcon(id));
    b.type = 'button';
    b.dataset.tool = id;
    b.setAttribute('aria-label', T[id].label);
    b.addEventListener('click', () => { hideTip(); st.ghost = null; onToolButton(b.dataset.tool); });
    b.addEventListener('pointerenter', () => { showTip(b); previewAction(b.dataset.tool); });
    b.addEventListener('pointerleave', () => { hideTip(); if (st.ghost) { st.ghost = null; markDirty(); } });
    return b;
  }
  // Fast tooltips (native title tooltips take ~1 s to appear).
  let tipTimer = 0;
  function showTip(b) {
    clearTimeout(tipTimer);
    tipTimer = setTimeout(() => {
      const t = T[b.dataset.tool];
      const r = b.getBoundingClientRect(), w = viewportWrap.getBoundingClientRect();
      const preview = st.ghost ? '<div class="sk-tip-ok">Preview: dashed shows the result · click to apply</div>'
        : tip.dataset.warn && b.classList.contains('suggest') ? '<div class="sk-tip-bad">Would over-define the sketch</div>' : '';
      tip.innerHTML = `<b>${t.label}</b>${t.key ? `<kbd>${t.key}</kbd>` : ''}${t.hint ? `<div>${t.hint}</div>` : ''}${preview}`;
      tip.style.left = `${Math.min(r.left - w.left, w.width - 300)}px`;
      tip.style.top = `${r.bottom - w.top + 6}px`;
      tip.classList.remove('hidden');
    }, tip.classList.contains('hidden') ? 220 : 0);
  }
  function hideTip() { clearTimeout(tipTimer); tip.classList.add('hidden'); }

  // Apply a constraint to the selection on a scratch copy and show where the
  // geometry would go, without touching the real sketch, undo or selection.
  function previewAction(id) {
    st.ghost = null;
    if (!isSketching() || st.tool !== 'select' || !st.selection.size || !(CONSTRAINT_TOOLS.has(id))) return;
    const act = selectionAction(id, selectionPicks());
    if (!act) return;
    const real = st.sketch, sel = new Set(st.selection), nUndo = st.undo.length, redoList = st.redo, toast = ctx.showToast;
    st.sketch = JSON.parse(JSON.stringify(real));
    ctx.showToast = () => {};
    let changed = false;
    try {
      act();
      changed = st.undo.length > nUndo; // transact succeeded
      if (changed) st.ghost = st.sketch;
    } catch { st.ghost = null; } finally {
      st.sketch = real; st.selection = sel; st.undo.length = nUndo; st.redo = redoList; ctx.showToast = toast;
    }
    if (!changed) tip.dataset.warn = '1'; else delete tip.dataset.warn;
    markDirty();
  }

  function openMenu(anchor, ids) {
    menu.innerHTML = '';
    for (const id of ids) {
      const row = el('button', 'sk-menu-row', `${toolIcon(id)}<span>${T[id].label}</span>${T[id].key ? `<kbd>${T[id].key}</kbd>` : ''}`);
      row.type = 'button';
      row.addEventListener('click', () => { menu.classList.add('hidden'); onToolButton(id); });
      menu.appendChild(row);
    }
    const r = anchor.getBoundingClientRect(), w = viewportWrap.getBoundingClientRect();
    menu.style.left = `${r.left - w.left - 26}px`;
    menu.style.top = `${r.bottom - w.top + 4}px`;
    menu.classList.remove('hidden');
  }
  function openQuick() {
    quick.innerHTML = '';
    for (const id of QUICK) quick.appendChild(toolButton(id)).addEventListener('click', () => quick.classList.add('hidden'));
    quick.style.left = `${Math.min(lastPointer.x - 70, viewportWrap.clientWidth - 160)}px`;
    quick.style.top = `${Math.min(lastPointer.y - 20, viewportWrap.clientHeight - 140)}px`;
    quick.classList.remove('hidden');
    refreshToolbar();
  }
  function toggleKeys() {
    if (!keysPanel.classList.contains('hidden')) { keysPanel.classList.add('hidden'); return; }
    const rows = (pairs) => pairs.map(([k, label]) => `<div><kbd>${k}</kbd><span>${label}</span></div>`).join('');
    const tools = (ids) => rows(ids.map(id => [T[id].key, T[id].label]));
    keysPanel.innerHTML = `
      <div class="sk-keys-head"><b>Sketch shortcuts</b><span>Onshape keys</span><button class="chrome-icon-btn small" type="button">×</button></div>
      <div class="sk-keys-cols">
        <section><h4>Sketch</h4>${tools(['line', 'tarc', 'arc', 'circle', 'crect', 'rect', 'point', 'construction', 'fillet', 'use', 'trim', 'extend', 'offset'])}</section>
        <section><h4>Constraints</h4>${tools(['dimension', ...TOOLBAR[3]])}</section>
        <section><h4>General</h4>${rows([
          ['S', 'Shortcut toolbar at the cursor'], ['N', 'View normal to sketch (again: flip)'], ['F', 'Zoom to fit'],
          ['Shift', 'Hold while drawing: no inferences · hold alone: show all constraints'], ['Alt', 'Hold while drawing a rectangle: square'],
          ['0-9', 'Right after drawing: type its size'], ['Space', 'Deselect all'], ['Del', 'Delete selection'],
          ['Esc', 'Cancel / exit tool'], ['Enter', 'Finish sketch'], ['Ctrl+Z', 'Undo'], ['Ctrl+Y', 'Redo'],
          ['Middle', 'Drag to rotate · right-drag pans'],
        ])}</section>
      </div>`;
    keysPanel.querySelector('button').addEventListener('click', () => keysPanel.classList.add('hidden'));
    keysPanel.classList.remove('hidden');
  }

  const isPartView = () => st.partId != null;
  const isSketching = () => st.sketch != null;
  const partRec = () => (st.partId != null ? ctx.state.parts.get(st.partId) : null);
  const modelLabel = () => ctx.state.currentModelMeta?.label || ctx.state.currentModelId || 'model';
  const storeKey = (rec) => `${modelLabel()}::${rec.meta.name}`;

  // Sketches persist per project, model and part in localStorage.
  const storeOf = () => projectKey(STORE_KEY, 'sketches');
  function loadStore() { try { return JSON.parse((storeOf() && localStorage.getItem(storeOf())) || '{}'); } catch { return {}; } }
  function updateStore(rec, fn) {
    const s = loadStore();
    s[storeKey(rec)] = fn(s[storeKey(rec)] || []);
    try { if (storeOf()) localStorage.setItem(storeOf(), JSON.stringify(s)); } catch (err) { ctx.showToast(`could not save sketch locally: ${err.message}`); }
  }
  const partSketches = (rec) => loadStore()[storeKey(rec)] || [];
  window.addEventListener('storage', (event) => {
    if ((event.key !== storeOf() && event.key !== null) || !isPartView() || isSketching()) return;
    renderPartPanel();
    rebuildSketch3d();
  });
  const putPartSketch = (rec, doc) => updateStore(rec, (list) => [...list.filter(x => x.id !== doc.id), doc]);
  const deletePartSketch = (rec, id) => updateStore(rec, (list) => list.filter(x => x.id !== id));

  // ---------------------------------------------------------------------------
  // Part view
  // ---------------------------------------------------------------------------
  function toggle() {
    if (isSketching()) return;
    if (isPartView()) { exitPartView(); return; }
    const sel = Array.from(ctx.state.selectedIds);
    let id = sel.length === 1 ? sel[0] : null;
    if (!id) {
      const vis = Array.from(ctx.state.parts.values()).filter(r => r.visible);
      if (vis.length === 1) id = vis[0].id;
    }
    if (!id) { ctx.showToast(sel.length > 1 ? 'select a single part for part view' : 'select a part first, then press Tab'); return; }
    enterPartView(id);
  }

  function originOffsetMm(rec) {
    if (!rec?.bbox) return 0;
    const origin = new THREE.Vector3(0, 0, 0);
    const boxDist = rec.bbox.distanceToPoint(origin);
    const posDist = rec.mesh?.position ? rec.mesh.position.length() : 0;
    return Math.max(boxDist, posDist);
  }

  function updateOriginWarning(rec) {
    const off = rec ? originOffsetMm(rec) : 0;
    const warn = off > 50
      ? `⚠ Mesh origin is offset ${off.toFixed(0)} mm from (0,0,0) — verify placed-world STL vs. script local origin.`
      : '';
    for (const node of [partPanel.querySelector('.ps-origin-warn'), $('.sk-origin-warn')]) {
      if (!node) continue;
      node.textContent = warn;
      node.classList.toggle('hidden', !warn);
      if (ctx.state.theme === 'dark') {
        node.style.color = '#fbbf24';
        node.style.background = 'rgba(245,158,11,0.14)';
      } else {
        node.style.color = '#92400e';
        node.style.background = 'rgba(245,158,11,0.12)';
      }
    }
  }

  function restoreNeighborVisuals() {
    for (const [id, bak] of st.neighborMatBackup.entries()) {
      const r = ctx.state.parts.get(id);
      if (!r) continue;
      if (r.material) {
        r.material.transparent = bak.transparent;
        r.material.opacity = bak.opacity;
        r.material.depthWrite = bak.depthWrite;
        r.material.needsUpdate = true;
      }
      r.visible = bak.visible;
    }
    st.neighborMatBackup.clear();
    st.neighborIds.clear();
    st.neighborSegs = [];
    st.neighborEdges = [];
    st.neighborPts = [];
  }

  function applyNeighborVisuals() {
    const active = partRec();
    if (!active || !isPartView()) return;
    if (!st.showNeighbors) {
      restoreNeighborVisuals();
      for (const r of ctx.state.parts.values()) r.visible = r.id === active.id;
      ctx.applyAllVisuals();
      syncNeighborUi();
      return;
    }
    const activeBox = partWorldBox(active);
    const radius = Math.max(activeBox.getBoundingSphere(new THREE.Sphere()).radius, 20);
    const margin = Math.max(120, radius * 2);
    const searchBox = activeBox.clone().expandByScalar(margin);
    const nearby = [];
    const fallback = [];
    for (const r of ctx.state.parts.values()) {
      if (r.id === active.id) continue;
      const wasVis = st.snapshot?.vis.has(r.id) ? st.snapshot.vis.get(r.id) : true;
      if (!wasVis) continue;
      fallback.push(r);
      try {
        if (partWorldBox(r).intersectsBox(searchBox)) nearby.push(r);
      } catch { /* ignore uninitialized bounds */ }
    }
    const chosen = nearby.length ? nearby : fallback;
    const chosenSet = new Set(chosen.map(r => r.id));
    for (const r of ctx.state.parts.values()) {
      r.visible = r.id === active.id || chosenSet.has(r.id);
    }
    ctx.applyAllVisuals();
    for (const r of chosen) {
      if (!st.neighborMatBackup.has(r.id)) {
        st.neighborMatBackup.set(r.id, {
          transparent: r.material?.transparent ?? false,
          opacity: r.material?.opacity ?? 1,
          depthWrite: r.material?.depthWrite ?? true,
          visible: st.snapshot?.vis.has(r.id) ? st.snapshot.vis.get(r.id) : true,
        });
      }
      st.neighborIds.add(r.id);
      if (r.material) {
        r.material.transparent = true;
        r.material.opacity = 0.22;
        r.material.depthWrite = false;
        r.material.needsUpdate = true;
      }
      r.mesh.visible = true;
    }
    if (isSketching()) computeNeighborRefs();
    syncNeighborUi();
    markDirty();
  }

  function syncNeighborUi() {
    const btn = modeBar.querySelector('.ps-neighbors-btn');
    if (btn) btn.classList.toggle('active', st.showNeighbors);
    const chk = $('.sk-neighbors');
    if (chk) chk.checked = st.showNeighbors;
    const proj = $('.sk-project-neighbors');
    if (proj) proj.disabled = !isSketching() || !st.showNeighbors;
  }

  function toggleNeighbors(force) {
    if (!isPartView()) return;
    st.showNeighbors = typeof force === 'boolean' ? force : !st.showNeighbors;
    applyNeighborVisuals();
    ctx.renderNow?.();
    if (st.showNeighbors) ctx.showToast(`neighbors shown (${st.neighborIds.size} ghosted)`);
  }

  function computeNeighborRefs() {
    st.neighborSegs = [];
    st.neighborEdges = [];
    st.neighborPts = [];
    if (!isSketching() || !st.showNeighbors || !st.neighborIds.size) return;
    const { rec: active, frame } = st.sketchCtx;
    active.mesh.updateMatrixWorld(true);
    const invActive = active.mesh.matrixWorld.clone().invert();
    const planeTol = 2.5;
    const maxSegs = 2500;
    const segs = [];
    const seen = new Set();
    const qk = (p) => `${Math.round(p[0] * 100)},${Math.round(p[1] * 100)}`;
    const ek = (a, b) => {
      const ka = qk(a), kb = qk(b);
      return ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
    };
    const vA = new THREE.Vector3(), vB = new THREE.Vector3(), vC = new THREE.Vector3();
    for (const nid of st.neighborIds) {
      if (segs.length >= maxSegs) break;
      const nrec = ctx.state.parts.get(nid);
      const geom = nrec?.mesh?.geometry;
      const posAttr = geom?.attributes?.position;
      if (!posAttr) continue;
      nrec.mesh.updateMatrixWorld(true);
      const xform = invActive.clone().multiply(nrec.mesh.matrixWorld);
      const arr = posAttr.array;
      const idx = geom.index ? geom.index.array : null;
      const triCount = idx ? idx.length / 3 : arr.length / 9;
      const planeDist = (v) => (v.x - frame.origin[0]) * frame.normal[0] + (v.y - frame.origin[1]) * frame.normal[1] + (v.z - frame.origin[2]) * frame.normal[2];
      const readV = (ti, k, out) => {
        const vi = idx ? idx[ti * 3 + k] : ti * 3 + k;
        return out.set(arr[vi * 3], arr[vi * 3 + 1], arr[vi * 3 + 2]).applyMatrix4(xform);
      };
      for (let t = 0; t < triCount && segs.length < maxSegs; t++) {
        readV(t, 0, vA); readV(t, 1, vB); readV(t, 2, vC);
        const dA = Math.abs(planeDist(vA)), dB = Math.abs(planeDist(vB)), dC = Math.abs(planeDist(vC));
        const pairs = [];
        if (dA <= planeTol && dB <= planeTol) pairs.push([vA, vB]);
        if (dB <= planeTol && dC <= planeTol) pairs.push([vB, vC]);
        if (dC <= planeTol && dA <= planeTol) pairs.push([vC, vA]);
        for (const [p1, p2] of pairs) {
          const a2 = toPlane(frame, [p1.x, p1.y, p1.z]).map(r4);
          const b2 = toPlane(frame, [p2.x, p2.y, p2.z]).map(r4);
          if (Math.hypot(b2[0] - a2[0], b2[1] - a2[1]) < 0.05) continue;
          const k = ek(a2, b2);
          if (seen.has(k)) continue;
          seen.add(k);
          segs.push([a2, b2]);
          if (segs.length >= maxSegs) break;
        }
      }
    }
    st.neighborSegs = segs;
    try { st.neighborEdges = fitOutline(segs); } catch { st.neighborEdges = segs.map(([a, b]) => ({ kind: 'seg', a, b })); }
    const centers = [];
    for (const cv of st.neighborEdges) {
      if (cv.kind !== 'seg' && !centers.some(c => Math.hypot(c[0] - cv.c[0], c[1] - cv.c[1]) < 0.05)) centers.push(cv.c);
    }
    st.neighborPts = centers;
  }

  function projectNeighborEdges() {
    if (!isSketching()) return;
    if (!st.showNeighbors) toggleNeighbors(true);
    computeNeighborRefs();
    const edges = st.neighborEdges;
    if (!edges.length) {
      ctx.showToast('no neighbor edges within 2.5 mm of the sketch plane');
      return;
    }
    const sk = st.sketch;
    let added = 0;
    transact(() => {
      for (const edge of edges) {
        if (edge.kind === 'circ' && edge.a1 == null) {
          const dup = sk.entities.some(e => e.use && e.type === 'circle'
            && Math.abs(e.r - edge.r) < 0.05
            && Math.hypot(P(e.c).x - edge.c[0], P(e.c).y - edge.c[1]) < 0.05);
          if (dup) continue;
        } else if (edge.kind === 'seg') {
          const dup = sk.entities.some(e => e.use && e.type === 'line'
            && ((Math.hypot(P(e.p1).x - edge.a[0], P(e.p1).y - edge.a[1]) < 0.05 && Math.hypot(P(e.p2).x - edge.b[0], P(e.p2).y - edge.b[1]) < 0.05)
              || (Math.hypot(P(e.p1).x - edge.b[0], P(e.p1).y - edge.b[1]) < 0.05 && Math.hypot(P(e.p2).x - edge.a[0], P(e.p2).y - edge.a[1]) < 0.05)));
          if (dup) continue;
        }
        useEdge(sk, edge);
        added++;
      }
      for (const c of st.neighborPts) {
        const dupPt = sk.points.some(p => Math.hypot(p.x - c[0], p.y - c[1]) < 0.05);
        if (!dupPt) addEntity(sk, { type: 'point', p: addPoint(sk, c[0], c[1], { ref: true }).id, use: true, tag: 'neighbor center' });
      }
    });
    refreshUi();
    ctx.showToast(added ? `projected ${added} neighbor edge${added === 1 ? '' : 's'} onto sketch` : 'neighbor edges already projected');
  }

  function enterPartView(id) {
    const rec = ctx.state.parts.get(id);
    if (!rec) return;
    const cam = ctx.getCamera();
    st.snapshot = {
      vis: new Map(Array.from(ctx.state.parts.values()).map(r => [r.id, r.visible])),
      pos: cam.position.clone(), target: controls.target.clone(), projection: ctx.state.projection,
      halfH: ctx.getOrthoHalfH(), explode: ctx.getExplode?.() ?? 0,
    };
    st.partId = id;
    ctx.setExplode?.(0);
    if (st.showNeighbors) applyNeighborVisuals();
    else {
      for (const r of ctx.state.parts.values()) r.visible = r.id === id;
      ctx.applyAllVisuals();
    }
    ctx.renderPartsTree();
    ctx.selectPart(id, { additive: false });
    fitPart(rec, true);
    modeBar.querySelector('.ps-part-name').textContent = rec.meta.name;
    modeBar.classList.remove('hidden');
    partPanel.classList.remove('hidden');
    document.body.classList.add('part-view');
    ctx.onPartView?.(true);
    st.selFace = null;
    updateOriginWarning(rec);
    syncNeighborUi();
    renderPartPanel();
    rebuildSketch3d();
  }

  function exitPartView() {
    if (!isPartView()) return;
    if (isSketching()) finishSketch(true);
    clearFaceHighlights();
    disposeSketch3d();
    restoreNeighborVisuals();
    const snap = st.snapshot;
    st.partId = null;
    st.snapshot = null;
    if (snap) {
      for (const r of ctx.state.parts.values()) r.visible = snap.vis.has(r.id) ? snap.vis.get(r.id) : true;
      ctx.applyAllVisuals();
      ctx.renderPartsTree();
      if (ctx.state.projection !== snap.projection) ctx.setProjection(snap.projection);
      ctx.animateCameraTo(snap.pos, snap.target, snap.halfH, true);
      if (snap.explode) ctx.setExplode?.(snap.explode);
    }
    modeBar.classList.add('hidden');
    partPanel.classList.add('hidden');
    document.body.classList.remove('part-view');
    ctx.onPartView?.(false);
  }

  function partWorldBox(rec) {
    rec.mesh.updateMatrixWorld(true);
    return rec.bbox.clone().applyMatrix4(rec.mesh.matrixWorld);
  }

  function fitPart(rec, animate) {
    const box = partWorldBox(rec);
    const c = box.getCenter(new THREE.Vector3());
    const r = Math.max(box.getBoundingSphere(new THREE.Sphere()).radius, 4);
    let dir = ctx.getCamera().position.clone().sub(controls.target).normalize();
    if (!Number.isFinite(dir.x)) dir = new THREE.Vector3(1.15, -1.25, 0.72).normalize();
    const dist = (r / Math.sin(THREE.MathUtils.degToRad(38) / 2)) * 1.25;
    ctx.animateCameraTo(c.clone().addScaledVector(dir, dist), c, r * 1.3, animate);
  }

  function renderPartPanel() {
    const rec = partRec();
    if (!rec) return;
    partPanel.querySelector('.ps-panel-title').textContent = rec.meta.name;
    const f = st.selFace?.face;
    partPanel.querySelector('.ps-face-info').innerHTML = f
      ? `Face selected · ${f.area.toFixed(1)} mm² · normal [${f.normal.map(v => v.toFixed(2)).join(', ')}]<br>Press <kbd>Shift+S</kbd> (or double-click the face) to sketch on it.`
      : 'Hover a flat face · click to select it · <kbd>Shift+S</kbd> or double-click to sketch on it.';
    const list = partPanel.querySelector('.ps-sketch-list');
    list.innerHTML = '';
    const docs = partSketches(rec);
    if (!docs.length) return;
    list.appendChild(el('div', 'ps-list-label', `Sketches (${docs.length})${st.hide3d ? ' · hidden (Shift+H)' : ''}`));
    for (const d of docs) {
      const row = el('div', 'ps-sketch-row');
      const name = el('button', 'ps-sketch-name');
      name.textContent = d.name;
      name.title = 'Edit sketch';
      name.addEventListener('click', () => openSketch(d));
      const del = el('button', 'chrome-icon-btn small', '×');
      del.title = 'Delete sketch';
      del.addEventListener('click', () => { deletePartSketch(rec, d.id); renderPartPanel(); rebuildSketch3d(); });
      row.append(name, el('span', 'ps-sketch-sent', d.sentPath ? 'sent' : ''), del);
      list.appendChild(row);
    }
  }

  // Finished sketches drawn on the part in 3D while in part view.
  let sketch3d = null;
  function rebuildSketch3d() {
    disposeSketch3d();
    const rec = partRec();
    if (!rec || isSketching() || st.hide3d) return;
    const solid = [], dashed = [];
    for (const d of partSketches(rec)) {
      if (!d.frame) continue;
      const lift = d.frame.normal.map(c => c * 0.05);
      let pls;
      try { pls = sketchPolylines(d); } catch { continue; }
      for (const pl of pls) {
        const arr = pl.construction ? dashed : solid;
        for (let i = 0; i + 1 < pl.pts.length; i++) {
          for (const p of [pl.pts[i], pl.pts[i + 1]]) { const v = fromPlane(d.frame, p[0], p[1]); arr.push(v[0] + lift[0], v[1] + lift[1], v[2] + lift[2]); }
        }
      }
    }
    if (!solid.length && !dashed.length) return;
    sketch3d = new THREE.Group();
    for (const [arr, opacity] of [[solid, 1], [dashed, 0.45]]) {
      if (!arr.length) continue;
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3));
      const lines = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0x1d4ed8, transparent: opacity < 1, opacity }));
      lines.raycast = () => {};
      lines.renderOrder = 6;
      sketch3d.add(lines);
    }
    rec.mesh.add(sketch3d);
  }
  function disposeSketch3d() {
    if (!sketch3d) return;
    sketch3d.parent?.remove(sketch3d);
    for (const c of sketch3d.children) { c.geometry.dispose(); c.material.dispose(); }
    sketch3d = null;
  }

  // ---------------------------------------------------------------------------
  // Planar faces
  // ---------------------------------------------------------------------------
  function faceIndexFor(geometry) {
    let fi = faceIndexCache.get(geometry);
    if (!fi) {
      fi = buildFaceIndex(geometry.attributes.position.array, geometry.index ? geometry.index.array : null);
      fi.faces = new Map();
      faceIndexCache.set(geometry, fi);
    }
    return fi;
  }

  function faceAt(clientX, clientY) {
    const hit = ctx.pickAtClient(clientX, clientY);
    if (!hit || hit.partId !== st.partId || hit.faceIndex == null) return null;
    const rec = ctx.state.parts.get(hit.partId);
    const fi = faceIndexFor(rec.mesh.geometry);
    let face = fi.faces.get(hit.faceIndex);
    if (!face) {
      face = findPlanarFace(fi, hit.faceIndex);
      if (!face) return null;
      for (const t of face.tris) fi.faces.set(t, face);
    }
    return isRealFace(face) ? { rec, face } : null;
  }

  function faceMesh(rec, face, color, opacity) {
    const { positions: pos, index: idx } = faceIndexFor(rec.mesh.geometry);
    const arr = new Float32Array(face.tris.length * 9);
    const off = face.normal.map(c => c * 0.04);
    let o = 0;
    for (const t of face.tris) {
      for (let k = 0; k < 3; k++) {
        const vi = idx ? idx[t * 3 + k] : t * 3 + k;
        for (let j = 0; j < 3; j++) arr[o++] = pos[vi * 3 + j] + off[j];
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(arr, 3));
    const m = new THREE.MeshBasicMaterial({ color, transparent: true, opacity, depthWrite: false, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
    const mesh = new THREE.Mesh(g, m);
    mesh.raycast = () => {};
    mesh.renderOrder = 5;
    rec.mesh.add(mesh);
    return mesh;
  }
  function disposeObj(o) {
    if (!o) return;
    o.parent?.remove(o);
    o.geometry?.dispose();
    o.material?.dispose();
  }
  let hoverMesh = null, selMesh = null;
  function setHoverFace(hf) {
    if (st.hoverFace?.face === hf?.face) return;
    disposeObj(hoverMesh); hoverMesh = null;
    st.hoverFace = hf;
    if (hf && hf.face !== st.selFace?.face) hoverMesh = faceMesh(hf.rec, hf.face, 0xf3bf8e, 0.35);
    canvas.style.cursor = hf ? 'pointer' : '';
  }
  function setSelFace(sf) {
    disposeObj(selMesh); selMesh = null;
    st.selFace = sf;
    if (sf) selMesh = faceMesh(sf.rec, sf.face, isSketching() ? 0x2563eb : 0xffc107, isSketching() ? 0.08 : 0.38);
    renderPartPanel();
  }
  function clearFaceHighlights() {
    setHoverFace(null);
    disposeObj(selMesh); selMesh = null;
    st.selFace = null;
  }

  // ---------------------------------------------------------------------------
  // Sketch lifecycle
  // ---------------------------------------------------------------------------
  function startSketch() {
    if (!isPartView()) { ctx.showToast('open part view first (select a part, press Tab)'); return; }
    if (isSketching()) return;
    const sf = st.selFace || st.hoverFace;
    if (!sf) { ctx.showToast('click a flat face first, then press Shift+S'); return; }
    const frame = planeFrame(sf.face.normal, sf.face.point);
    const sk = createSketch({ name: `Sketch ${partSketches(sf.rec).length + 1}`, frame, face: faceRefOf(sf.face, frame) });
    sk.id = `sk-${Date.now().toString(36)}`;
    sk.note = '';
    beginEditing(sf.rec, sk, sf.face);
  }

  const r4 = (x) => Math.round(x * 1e4) / 1e4;
  function faceRefOf(face, frame) {
    const segs = face.boundary.slice(0, 6000).map(([a, b]) => [toPlane(frame, a).map(r4), toPlane(frame, b).map(r4)]);
    return { area: r4(face.area), normal: face.normal.map(x => Math.round(x * 1e6) / 1e6), point: face.point.map(r4), outline: segs };
  }

  function openSketch(doc) {
    const rec = partRec();
    if (!rec || isSketching()) return;
    const sk = JSON.parse(JSON.stringify(doc));
    if (!sk.points.some(p => p.id === ORIGIN_ID)) sk.points.unshift({ id: ORIGIN_ID, x: 0, y: 0, fixed: true, ref: true });
    beginEditing(rec, sk, null);
  }

  function beginEditing(rec, sk, face) {
    st.sketch = sk;
    const refSegs = sk.face?.outline || [];
    let refEdges;
    try { refEdges = fitOutline(refSegs); } catch { refEdges = refSegs.map(([a, b]) => ({ kind: 'seg', a, b })); }
    // Snappable / pickable face points: real corners (ends of the fitted edges,
    // not every tessellation vertex of a hole) and centers of round edges.
    const verts = new Map();
    const addV = (p) => verts.set(`${p[0].toFixed(3)},${p[1].toFixed(3)}`, p);
    for (const cv of refEdges) {
      if (cv.kind === 'seg') { addV(cv.a); addV(cv.b); }
      else if (cv.a1 != null) for (const a of [cv.a1, cv.a2]) addV([cv.c[0] + cv.r * Math.cos(a), cv.c[1] + cv.r * Math.sin(a)]);
    }
    const refPts = [...verts.values()].map(p => ({ pos: p, kind: 'ref' }));
    for (const cv of refEdges) if (cv.kind !== 'seg' && !refPts.some(r => Math.hypot(r.pos[0] - cv.c[0], r.pos[1] - cv.c[1]) < 1e-4)) refPts.push({ pos: cv.c, kind: 'center' });
    st.sketchCtx = {
      rec, frame: sk.frame, refSegs, refVerts: [...verts.values()], refEdges, refPts,
      prevProjection: ctx.state.projection, prevButtons: { ...controls.mouseButtons },
    };
    resetToolState();
    st.tool = 'select';
    st.selection.clear();
    st.undo = []; st.redo = [];
    if (face) setSelFace({ rec, face });
    else { disposeObj(selMesh); selMesh = null; }
    setHoverFace(null);
    controls.mouseButtons = { LEFT: null, MIDDLE: THREE.MOUSE.ROTATE, RIGHT: THREE.MOUSE.PAN };
    disposeSketch3d();
    ctx.setClickPinVisible?.(false);
    if (ctx.state.projection !== 'ortho') ctx.setProjection('ortho');
    viewNormal(true, false);
    for (const n of [toolbar, sideCard, status]) n.classList.remove('hidden');
    partPanel.classList.add('hidden');
    $('.sk-name').value = sk.name;
    $('.sk-note').value = sk.note || '';
    $('.sk-show-constraints').checked = st.showConstraints;
    document.body.classList.add('sketching');
    st.diskDirty = false;
    updateOriginWarning(rec);
    if (st.showNeighbors) computeNeighborRefs();
    syncNeighborUi();
    refreshUi();
  }

  // Picking face geometry for a dimension creates "used" copies of it; if the
  // dimension is never placed, put the sketch back as it was.
  function resetToolState() {
    if (st.dimBase && st.sketch) st.sketch = JSON.parse(st.dimBase);
    st.dimBase = null;
    roboDialog.classList.add('hidden');
    Object.assign(st, { draft: null, preview: null, picks: [], dimPlace: null, offset: null, mirrorAxis: null, fillet: null, chamferFirstLine: null, lastCreated: null, woken: [] });
  }

  // Look straight at the sketch; pressing N again views it from the other side.
  function viewNormal(animate = true, allowFlip = true) {
    const { rec, frame } = st.sketchCtx;
    rec.mesh.updateMatrixWorld(true);
    const nWorld = new THREE.Vector3(...frame.normal).transformDirection(rec.mesh.matrixWorld);
    const viewDir = ctx.getCamera().position.clone().sub(controls.target).normalize();
    if (allowFlip && viewDir.dot(nWorld) > 0.999) nWorld.negate();
    if (Math.abs(nWorld.z) > 0.999) nWorld.add(new THREE.Vector3(0, -0.002 * Math.sign(nWorld.z || 1), 0)).normalize();
    frameSketch(nWorld, animate);
  }
  const fitSketchView = () => frameSketch(ctx.getCamera().position.clone().sub(controls.target).normalize(), true);
  function frameSketch(dir, animate) {
    const { rec, frame } = st.sketchCtx;
    const b = sketchBoundsWithRef();
    const center = new THREE.Vector3(...fromPlane(frame, (b.minX + b.maxX) / 2, (b.minY + b.maxY) / 2)).applyMatrix4(rec.mesh.matrixWorld);
    const half = Math.max(b.maxX - b.minX, b.maxY - b.minY) * 0.75 + 4;
    ctx.animateCameraTo(center.clone().addScaledVector(dir, Math.max(half * 4, 200)), center, half, animate);
  }

  function sketchBoundsWithRef() {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    const grow = (x, y) => { minX = Math.min(minX, x); minY = Math.min(minY, y); maxX = Math.max(maxX, x); maxY = Math.max(maxY, y); };
    for (const [a, b] of st.sketchCtx.refSegs) { grow(...a); grow(...b); }
    for (const p of st.sketch.points) if (p.id !== ORIGIN_ID) grow(p.x, p.y);
    return Number.isFinite(minX) ? { minX, minY, maxX, maxY } : { minX: -20, minY: -20, maxX: 20, maxY: 20 };
  }

  /** `disk` false keeps the sketch in the browser only. Returns the name of a sketch that was kept. */
  function finishSketch(keep, { disk = true } = {}) {
    if (!isSketching()) return null;
    if (st.dimBase) { st.sketch = JSON.parse(st.dimBase); st.dimBase = null; }
    clearTimeout(st.autoSaveTimer); st.autoSaveTimer = 0;
    const { rec, prevProjection, prevButtons } = st.sketchCtx;
    const sk = st.sketch;
    if (keep) {
      sk.name = $('.sk-name').value.trim() || sk.name;
      sk.note = $('.sk-note').value;
      sk.updatedAt = new Date().toISOString();
      if (sk.entities.length) {
        putPartSketch(rec, sk);
        if (disk && st.diskDirty) saveSketchToDisk({ quiet: true, sketch: sk, rec, refSegs: st.sketchCtx.refSegs });
      }
    }
    st.sketch = null;
    st.sketchCtx = null;
    st.drag = null;
    st.diskDirty = false;
    cancelDrawRaf();
    resetToolState();
    st.selection.clear();
    closeValueBox();
    hideTip();
    for (const n of [menu, quick, keysPanel, roboDialog, toolbar, sideCard, status]) n.classList.add('hidden');
    controls.mouseButtons = prevButtons;
    if (ctx.state.projection !== prevProjection) ctx.setProjection(prevProjection);
    document.body.classList.remove('sketching');
    canvas.style.cursor = '';
    octx.clearRect(0, 0, overlay.width, overlay.height);
    if (isPartView()) {
      partPanel.classList.remove('hidden');
      if (st.selFace) setSelFace(st.selFace);
      syncNeighborUi();
      renderPartPanel();
      rebuildSketch3d();
    }
    return keep && sk.entities.length ? sk.name : null;
  }

  // ---------------------------------------------------------------------------
  // Coordinates
  // ---------------------------------------------------------------------------
  const _v = new THREE.Vector3();
  function toScreen(x, y) {
    const { rec, frame } = st.sketchCtx;
    _v.set(...fromPlane(frame, x, y)).applyMatrix4(rec.mesh.matrixWorld).project(ctx.getCamera());
    return [(_v.x + 1) * 0.5 * viewportWrap.clientWidth, (1 - _v.y) * 0.5 * viewportWrap.clientHeight];
  }
  const _ray = new THREE.Raycaster();
  function toSketch(clientX, clientY) {
    const { rec, frame } = st.sketchCtx;
    const rect = canvas.getBoundingClientRect();
    _ray.setFromCamera(new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1), ctx.getCamera());
    const m = rec.mesh.matrixWorld;
    const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(
      new THREE.Vector3(...frame.normal).transformDirection(m), new THREE.Vector3(...frame.origin).applyMatrix4(m));
    const hit = _ray.ray.intersectPlane(plane, new THREE.Vector3());
    if (!hit) return null;
    hit.applyMatrix4(m.clone().invert());
    return toPlane(frame, [hit.x, hit.y, hit.z]);
  }
  function mmPerPx() {
    const a = toScreen(0, 0), b = toScreen(10, 0), c = toScreen(0, 10);
    const px = Math.max(Math.hypot(b[0] - a[0], b[1] - a[1]), Math.hypot(c[0] - a[0], c[1] - a[1]));
    return px > 1e-6 ? 10 / px : 1;
  }
  const P = (id) => getPoint(st.sketch, id);
  const E = (id) => getEntity(st.sketch, id);
  const pos = (id) => { const p = P(id); return [p.x, p.y]; };
  const refEdges = () => st.sketchCtx?.refEdges || [];
  const refPts = () => st.sketchCtx?.refPts || [];
  // A fixed sketch point on face geometry (reused when one already exists there).
  function refPointId(sk, p) {
    const hit = sk.points.find(q => (q.ref || q.id === ORIGIN_ID) && Math.hypot(q.x - p[0], q.y - p[1]) < 1e-6);
    return hit ? hit.id : addPoint(sk, p[0], p[1], { ref: true }).id;
  }
  // "Used" (projected) copy of face edge i inside sketch sk.
  function usedEdge(sk, i) {
    const found = sk.entities.find(e => e.edgeIndex === i);
    if (found) return found.id;
    const e = useEdge(sk, refEdges()[i]);
    e.edgeIndex = i;
    return e.id;
  }

  // ---------------------------------------------------------------------------
  // Inferencing (snaps). Shift suppresses inferences, as in Onshape.
  // ---------------------------------------------------------------------------
  function computeSnap(q, { anchor = null, anchorId = null, exclude = new Set(), lineFrom = null, tangentTo = false } = {}) {
    const sk = st.sketch;
    if (st.shift) return { pos: [q[0], q[1]], kind: 'free' };
    const tol = SNAP_PX * mmPerPx();
    let best = null;
    const consider = (p, kind, extra = {}) => {
      const d = Math.hypot(p[0] - q[0], p[1] - q[1]);
      if (d > tol) return;
      const rank = { point: 0, ref: 1, center: 2, mid: 2, tangent: 3, on: 4 }[kind];
      if (!best || rank < best.rank || (rank === best.rank && d < best.d)) best = { pos: [p[0], p[1]], kind, d, rank, ...extra };
    };
    for (const p of sk.points) if (!exclude.has(p.id) && !p.note) consider([p.x, p.y], 'point', { pointId: p.id });
    for (const v of st.sketchCtx.refVerts) consider(v, 'ref');
    const curves = [
      ...sk.entities.filter(e => !entityPointIds(e).some(id => exclude.has(id))).map(e => ({ cv: curveOf(sk, e), entityId: e.id })).filter(x => x.cv),
      ...refEdges().map((cv, refIndex) => ({ cv, entityId: null, refIndex })),
    ];
    for (const { cv, entityId, refIndex } of curves) {
      const refPoint = !entityId;
      // Line tangent to a circle / arc (FreeCAD + Fusion style auto-tangent).
      if (tangentTo && anchor && cv.kind !== 'seg') {
        const dx = anchor[0] - cv.c[0], dy = anchor[1] - cv.c[1], d = Math.hypot(dx, dy);
        if (d > cv.r * 1.02) {
          const base = Math.atan2(dy, dx), al = Math.acos(cv.r / d);
          for (const a of [base + al, base - al]) {
            const T = [cv.c[0] + cv.r * Math.cos(a), cv.c[1] + cv.r * Math.sin(a)];
            if (cv.a1 == null || curveClosest(cv, T)) consider(T, 'tangent', { entityId, refIndex, curve: cv });
          }
        }
      }
      if (cv.kind === 'seg') consider([(cv.a[0] + cv.b[0]) / 2, (cv.a[1] + cv.b[1]) / 2], 'mid', { entityId, refPoint });
      else {
        if (refPoint) consider(cv.c, 'center', { refPoint });
        if (cv.a1 != null) { const m = (cv.a1 + cv.a2) / 2; consider([cv.c[0] + cv.r * Math.cos(m), cv.c[1] + cv.r * Math.sin(m)], 'mid', { entityId, refPoint }); }
      }
      const c = curveClosest(cv, q);
      if (c) consider(c, 'on', { entityId, curve: cv });
    }
    if (best && best.kind !== 'on') return best;

    let p = best ? best.pos : [q[0], q[1]];
    let hv = null, par = null, align = null;
    // Directions to infer from: woken lines, plus the tangent of an arc the line starts on.
    const dirs = [];
    if (anchor && lineFrom !== undefined) {
      for (const id of st.woken) {
        const e = E(id);
        if (e?.type === 'line' && id !== lineFrom) dirs.push({ id, d: unit([P(e.p2).x - P(e.p1).x, P(e.p2).y - P(e.p1).y]), both: true });
      }
      if (anchorId) for (const e of sk.entities) if (e.type === 'arc' && (e.p1 === anchorId || e.p2 === anchorId) && e.id !== lineFrom) dirs.push({ id: e.id, d: tangentAway(e, anchorId), tangent: true });
    }
    if (anchor) {
      // Horizontal / vertical against the previous point.
      if (Math.abs(q[1] - anchor[1]) < tol) { p = [best ? p[0] : q[0], anchor[1]]; hv = 'h'; }
      else if (Math.abs(q[0] - anchor[0]) < tol) { p = [anchor[0], best ? p[1] : q[1]]; hv = 'v'; }
      // Parallel / perpendicular to lines woken up by hovering them.
      if (!hv && !best && dirs.length) {
        const dir = unit([q[0] - anchor[0], q[1] - anchor[1]]);
        const L = Math.hypot(q[0] - anchor[0], q[1] - anchor[1]);
        for (const { id, d: ld, tangent } of dirs) {
          const cross = dir[0] * ld[1] - dir[1] * ld[0], dot = dir[0] * ld[0] + dir[1] * ld[1];
          if (tangent) { if (Math.abs(cross) < 0.05 && dot > 0) { p = [anchor[0] + ld[0] * L, anchor[1] + ld[1] * L]; par = { type: 'tangent', id }; break; } continue; }
          if (Math.abs(cross) < 0.035) { const s = Math.sign(dot) || 1; p = [anchor[0] + ld[0] * s * L, anchor[1] + ld[1] * s * L]; par = { type: 'parallel', id }; break; }
          if (Math.abs(dot) < 0.035) { const s = Math.sign(-cross) || 1; p = [anchor[0] - ld[1] * s * L, anchor[1] + ld[0] * s * L]; par = { type: 'perpendicular', id }; break; }
        }
      }
    }
    if (!best && !hv && !par) {
      // Alignment with sketch points (dotted line, no constraint) and with the
      // origin / face vertices / hole centers (these add H or V, tying the
      // sketch to the part).
      const cands = [
        ...sk.points.filter(pt => !exclude.has(pt.id) && !pt.note).map(pt => ({ pos: [pt.x, pt.y], fixed: pt.id === ORIGIN_ID || pt.ref })),
        ...refPts().map(r => ({ pos: r.pos, fixed: true })),
      ];
      let bx = null, by = null;
      for (const c of cands) {
        const ex = Math.abs(q[0] - c.pos[0]), ey = Math.abs(q[1] - c.pos[1]);
        if (ex < tol * 0.7 && (!bx || ex < bx.e || (ex === bx.e && c.fixed))) bx = { ...c, e: ex };
        if (ey < tol * 0.7 && (!by || ey < by.e || (ey === by.e && c.fixed))) by = { ...c, e: ey };
      }
      if (bx || by) {
        p = [bx ? bx.pos[0] : p[0], by ? by.pos[1] : p[1]];
        align = { from: bx?.pos, fromY: by?.pos, vFixed: bx?.fixed ? bx.pos : null, hFixed: by?.fixed ? by.pos : null };
      }
    }
    if (best) return { ...best, pos: p, hv };
    if (st.gridSnap && !hv && !par) {
      const step = niceStep(mmPerPx(), 22) / 2, r = (v) => Math.round(v / step) * step;
      p = [align?.from ? p[0] : r(q[0]), align?.fromY ? p[1] : r(q[1])];
    }
    return { pos: p, kind: 'free', hv, par, align };
  }

  // Turn a snap into a point id in `sk`; inferences become constraints.
  function pointFromSnap(sk, snap) {
    if (snap.pointId && getPoint(sk, snap.pointId)) return snap.pointId;
    if (snap.kind === 'ref' || snap.refPoint) return refPointId(sk, snap.pos);
    const p = addPoint(sk, snap.pos[0], snap.pos[1]);
    if (snap.kind === 'mid' && snap.entityId) addConstraint(sk, { type: 'midpoint', p: p.id, e: snap.entityId });
    if (snap.kind === 'on' || snap.kind === 'tangent') addConstraint(sk, pointOnSpec(p.id, snap.curve, snap.entityId));
    if (snap.align?.vFixed) addConstraint(sk, { type: 'v', a: refPointId(sk, snap.align.vFixed), b: p.id });
    if (snap.align?.hFixed) addConstraint(sk, { type: 'h', a: refPointId(sk, snap.align.hFixed), b: p.id });
    return p.id;
  }

  // ---------------------------------------------------------------------------
  // Undo
  // ---------------------------------------------------------------------------
  function pushUndo() {
    st.undo.push(JSON.stringify(st.sketch));
    if (st.undo.length > 200) st.undo.shift();
    st.redo = [];
  }
  function restore(from, to) {
    const json = from.pop();
    if (!json) return;
    st.dimBase = null;
    to.push(JSON.stringify(st.sketch));
    st.sketch = JSON.parse(json);
    st.selection.clear();
    resetToolState();
    refreshUi();
  }
  function undo() { if (st.draft) { st.draft = null; st.preview = null; return; } restore(st.undo, st.redo); }
  const redo = () => restore(st.redo, st.undo);
  // Run a change; on failure restore the sketch (no undo entry) and say why.
  function transact(fn, failMsg) {
    const before = JSON.stringify(st.sketch);
    let r;
    try { r = fn(); } catch (err) { console.error(err); r = false; }
    if (r === false || r?.ok === false) {
      st.sketch = JSON.parse(before);
      const why = r?.reason || failMsg;
      if (why) ctx.showToast(why);
      return false;
    }
    st.undo.push(before);
    if (st.undo.length > 200) st.undo.shift();
    st.redo = [];
    st.diskDirty = true;
    scheduleDiskAutoSave();
    return r ?? true;
  }

  // ---------------------------------------------------------------------------
  // Tool switching and selection-driven actions
  // ---------------------------------------------------------------------------
  function onToolButton(id) {
    if (!isSketching()) return;
    closeValueBox();
    quick.classList.add('hidden');
    if (id === 'undo') return undo();
    if (id === 'redo') return redo();
    if (id === 'dxf') { downloadDxf(); return; }
    if (id === 'cpattern') { openCircularPatternDialog(); return; }
    if (id === 'lpattern') { openLinearPatternDialog(); return; }
    if (id === 'tag') { openTagDialog(); return; }
    // Pre-selection: Onshape applies the constraint / operation right away.
    const act = st.selection.size ? selectionAction(id, selectionPicks()) : null;
    if (act) { act(); refreshUi(); return; }
    if (id === 'construction') { st.construction = !st.construction; refreshUi(); return; }
    // Pressing the active tool's key again exits it (Onshape "selects or exits").
    setTool(id === st.tool ? 'select' : id, { keepSelectionAsPicks: CONSTRAINT_TOOLS.has(id) || id === 'dimension' });
  }

  function setTool(id, { keepSelectionAsPicks = false } = {}) {
    const picks = keepSelectionAsPicks ? selectionPicks() : [];
    resetToolState();
    st.tool = id;
    if (groupOf.has(id)) {
      const main = toolbar.querySelector(`.sk-tool[data-group="${groupOf.get(id)}"]`);
      main.dataset.tool = id;
      main.innerHTML = toolIcon(id);
      main.setAttribute('aria-label', T[id].label);
    }
    if (id !== 'select') st.selection.clear();
    if (picks.length) {
      st.picks = picks;
      for (const pk of picks) st.selection.add(pickKey(pk));
      if (id === 'dimension') { st.dimBase = JSON.stringify(st.sketch); st.dimPlace = dimPlan(picks); }
    }
    refreshUi();
  }

  // Picks: { kind: 'point', id } | { kind: 'entity', id } | { kind: 'ref', index }
  function pickFromKey(key) {
    if (key.startsWith('pt:')) return P(key.slice(3)) ? { kind: 'point', id: key.slice(3) } : null;
    if (key.startsWith('rp:')) return { kind: 'refpt', pos: key.slice(3).split(',').map(Number) };
    if (key.startsWith('ref:')) return { kind: 'ref', index: Number(key.slice(4)) };
    if (key.startsWith('k:')) return null;
    return E(key) ? { kind: 'entity', id: key } : null;
  }
  const pickFromHit = (h) => (!h || h.kind === 'dim' || h.kind === 'icon' ? null
    : h.kind === 'ref' ? { kind: 'ref', index: h.index } : h.kind === 'refpt' ? { kind: 'refpt', pos: h.pos } : { kind: h.kind, id: h.id });
  const pickKey = (p) => (p.kind === 'point' ? `pt:${p.id}` : p.kind === 'ref' ? `ref:${p.index}` : p.kind === 'refpt' ? `rp:${p.pos[0]},${p.pos[1]}` : p.id);
  const selectionPicks = () => [...st.selection].map(pickFromKey).filter(Boolean);
  const selectedEntities = () => st.sketch.entities.filter(e => st.selection.has(e.id));
  function pType(p) {
    if (p.kind === 'point' || p.kind === 'refpt') return 'point';
    if (p.kind === 'ref') { const e = refEdges()[p.index]; return e?.kind === 'seg' ? 'line' : e?.a1 == null ? 'circle' : 'arc'; }
    const e = E(p.id);
    return e ? (e.type === 'point' || e.type === 'text' ? 'point' : e.type) : null;
  }
  const isPt = (p) => pType(p) === 'point';
  const isLn = (p) => pType(p) === 'line';
  const isRd = (p) => ['circle', 'arc'].includes(pType(p));
  const pointIdOf = (p) => (p.kind === 'point' ? p.id : p.kind === 'refpt' ? refPointId(st.sketch, p.pos) : E(p.id)?.p);
  // Face edges become "used" (projected, fixed) geometry when constrained to.
  const entityOf = (p) => (p.kind === 'entity' ? p.id : usedEdge(st.sketch, p.index));
  const centerOf = (p) => E(entityOf(p))?.c;

  // What pressing tool `id` does to the current selection (null = nothing).
  function selectionAction(id, picks) {
    if (!picks.length) return null;
    const applied = (r) => { if (r !== false) { st.selection.clear(); ctx.showToast(`${T[id].label.toLowerCase()} applied`); } };
    const all = (fn) => () => applied(transact(() => picks.every(fn)));
    if (CONSTRAINT_TOOLS.has(id)) {
      // Multi-select forms: Onshape applies them to everything selected.
      if ((id === 'horizontal' || id === 'vertical') && picks.length > 1 && picks.every(isLn)) return all(p => addC({ type: id[0], e: entityOf(p) }).ok);
      if ((id === 'parallel' || id === 'equal') && picks.length > 2 && (picks.every(isLn) || (id === 'equal' && picks.every(isRd)))) {
        return all((p, i) => i === 0 || addC({ type: id, e1: entityOf(picks[0]), e2: entityOf(p) }).ok);
      }
      if (id === 'fix' && picks.length > 1) return all(p => fixPick(p).ok);
      if (id === 'coincident' && picks.length > 2 && picks.every(isPt)) return all((p, i) => i === 0 || merge(pointIdOf(picks[0]), pointIdOf(p)).ok);
      const plan = planConstraint(id, picks);
      return typeof plan === 'function' ? () => applied(transact(plan)) : null;
    }
    const ents = picks.filter(p => p.kind === 'entity');
    switch (id) {
      case 'construction': {
        const list = selectedEntities().filter(e => e.type !== 'point' && e.type !== 'text');
        if (!list.length) return null;
        return () => transact(() => { const to = !list.every(e => e.construction); for (const e of list) E(e.id).construction = to; });
      }
      case 'fillet': {
        const corners = picks.filter(isPt).map(pointIdOf);
        return corners.length ? () => askFillet(corners) : null;
      }
      case 'chamfer': {
        const lines = ents.filter(isLn).map(p => p.id);
        if (lines.length === 2) return () => askChamfer(lines[0], lines[1]);
        const corner = picks.find(isPt);
        if (corner) {
          const cid = pointIdOf(corner);
          const meeting = cornerLines(st.sketch, cid);
          if (meeting.length === 2) return () => askChamfer(meeting[0].id, meeting[1].id);
        }
        return null;
      }
      case 'offset': {
        const first = ents.find(p => !isPt(p));
        return first ? () => { setTool('offset'); startOffset(first.id); } : null;
      }
      case 'mirror': {
        const axis = ents.filter(isLn).at(-1);
        const others = ents.filter(p => p !== axis).map(p => p.id);
        return axis && others.length ? () => applied(transact(() => mirror(st.sketch, axis.id, others).length > 0, 'nothing to mirror')) : null;
      }
      case 'use': {
        const refs = picks.filter(p => p.kind === 'ref');
        return refs.length ? () => applied(transact(() => { refs.forEach(entityOf); })) : null;
      }
      case 'slot': {
        const lines = ents.filter(isLn);
        if (!lines.length) return null;
        return () => showValueBox(lastPointer.x, lastPointer.y, fmt(defaultSize() / 2), 'slot width', (txt) => {
          const w = parseExpr(txt);
          if (w > 0) applied(transact(() => lines.every(l => slotAround(st.sketch, l.id, w))));
          refreshUi();
        });
      }
      default: return null;
    }
  }
  // Tools that would do something with the current selection (highlighted in the toolbar).
  function applicableTools(picks) {
    return Object.keys(T).filter(id => (id === 'dimension' ? !!dimPlan(picks, true) : !!selectionAction(id, picks)));
  }

  // ---------------------------------------------------------------------------
  // Constraints
  // ---------------------------------------------------------------------------
  function addC(spec, pinned = []) {
    const r = applyConstraint(st.sketch, spec, { pinned });
    return r.ok ? r : { ok: false, reason: `can't add ${spec.type}: ${r.reason}` };
  }
  const fixPick = (p) => (isPt(p) ? addC({ type: 'fix', p: pointIdOf(p) }) : addC({ type: 'fix', e: entityOf(p) }));
  function merge(aId, bId) {
    if (aId === bId) return { ok: false, reason: 'already coincident' };
    const strong = (id) => id === ORIGIN_ID || P(id)?.ref || P(id)?.fixed;
    const [to, from] = strong(bId) && !strong(aId) ? [bId, aId] : [aId, bId];
    if (strong(to) && strong(from)) return { ok: false, reason: 'both points are fixed' };
    mergePoints(st.sketch, to, from);
    const r = solve(st.sketch);
    return r.ok ? r : { ok: false, reason: 'coincident over-defines the sketch' };
  }

  // Returns 'need' (more picks), 'bad', or a function that applies it.
  function planConstraint(kind, picks) {
    const n = picks.length;
    const pts = picks.filter(isPt), lns = picks.filter(isLn), rds = picks.filter(isRd);
    switch (kind) {
      case 'horizontal':
      case 'vertical': {
        const t = kind[0];
        if (n === 1) return lns.length ? () => addC({ type: t, e: entityOf(lns[0]) }) : pts.length ? 'need' : 'bad';
        return n === 2 && pts.length === 2 ? () => addC({ type: t, a: pointIdOf(pts[0]), b: pointIdOf(pts[1]) }) : 'bad';
      }
      case 'coincident': {
        if (n < 2) return 'need';
        if (n > 2) return 'bad';
        const [a, b] = picks;
        if (isPt(a) && isPt(b)) return () => merge(pointIdOf(a), pointIdOf(b));
        if (isPt(a) !== isPt(b)) {
          const [p, c] = isPt(a) ? [a, b] : [b, a];
          if (p.kind === 'refpt' && c.kind === 'ref') return 'bad';
          if (p.kind === 'point' && isLn(c) && c.kind === 'entity' && entityPointIds(E(c.id)).includes(p.id)) return 'bad';
          if (c.kind === 'ref') return () => addC(pointOnSpec(pointIdOf(p), refEdges()[c.index]));
          return () => addC({ type: 'pointOn', p: pointIdOf(p), e: entityOf(c) });
        }
        if (isLn(a) && isLn(b)) return () => addC({ type: 'collinear', e1: entityOf(a), e2: entityOf(b) });
        if (isRd(a) && isRd(b)) return () => { const r = merge(centerOf(a), centerOf(b)); return r.ok ? addC({ type: 'equal', e1: entityOf(a), e2: entityOf(b) }) : r; };
        return 'bad';
      }
      case 'concentric': {
        if (n < 2) return rds.length + pts.length === n ? 'need' : 'bad';
        if (n !== 2 || !rds.length || rds.length + pts.length !== 2) return 'bad';
        const other = picks.find(p => p !== rds[0]);
        return () => merge(centerOf(rds[0]), isRd(other) ? centerOf(other) : pointIdOf(other));
      }
      case 'parallel':
      case 'perpendicular':
        if (n < 2) return lns.length === n ? 'need' : 'bad';
        return n === 2 && lns.length === 2 ? () => addC({ type: kind, e1: entityOf(lns[0]), e2: entityOf(lns[1]) }) : 'bad';
      case 'equal':
        if (n < 2) return lns.length === n || rds.length === n ? 'need' : 'bad';
        return n === 2 && (lns.length === 2 || rds.length === 2) ? () => addC({ type: 'equal', e1: entityOf(picks[0]), e2: entityOf(picks[1]) }) : 'bad';
      case 'tangent':
        if (n < 2) return pts.length ? 'bad' : 'need';
        return n === 2 && !pts.length && rds.length ? () => addC({ type: 'tangent', e1: entityOf(picks[0]), e2: entityOf(picks[1]) }) : 'bad';
      case 'midpoint': {
        if (n < 2) return 'need';
        const host = picks.find(p => isLn(p) || pType(p) === 'arc');
        return n === 2 && pts.length === 1 && host ? () => addC({ type: 'midpoint', p: pointIdOf(pts[0]), e: entityOf(host) }) : 'bad';
      }
      case 'normal':
        if (n < 2) return lns.length + rds.length === n ? 'need' : 'bad';
        return n === 2 && lns.length === 1 && rds.length === 1 ? () => addC({ type: 'pointOn', p: centerOf(rds[0]), e: entityOf(lns[0]) }) : 'bad';
      case 'symmetric': {
        if (n < 3) return 'need';
        if (n > 3 || !isLn(picks[2])) return 'bad';
        const [a, b, axisPick] = picks;
        if (!(isPt(a) && isPt(b)) && !(isRd(a) && isRd(b)) && !(isLn(a) && isLn(b))) return 'bad';
        return () => {
          const axis = entityOf(axisPick);
          const sym = (p, q) => addC({ type: 'symmetric', a: p, b: q, e: axis });
          if (isPt(a)) return sym(pointIdOf(a), pointIdOf(b));
          if (isRd(a)) { const r = sym(centerOf(a), centerOf(b)); return r.ok ? addC({ type: 'equal', e1: entityOf(a), e2: entityOf(b) }) : r; }
          // Lines: pair each end of the first with the nearer mirrored end of the second.
          const la = E(entityOf(a)), lb = E(entityOf(b)), ax = E(axis), A = P(ax.p1), B = P(ax.p2);
          const dx = B.x - A.x, dy = B.y - A.y, p = P(la.p1);
          const t = ((p.x - A.x) * dx + (p.y - A.y) * dy) / (dx * dx + dy * dy);
          const m = [2 * (A.x + t * dx) - p.x, 2 * (A.y + t * dy) - p.y];
          const near = Math.hypot(m[0] - P(lb.p1).x, m[1] - P(lb.p1).y) < Math.hypot(m[0] - P(lb.p2).x, m[1] - P(lb.p2).y);
          const r = sym(la.p1, near ? lb.p1 : lb.p2);
          return r.ok ? sym(la.p2, near ? lb.p2 : lb.p1) : r;
        };
      }
      case 'fix': return n === 1 ? () => fixPick(picks[0]) : 'bad';
      default: return 'bad';
    }
  }

  function onConstraintPick(h) {
    const pk = pickFromHit(h);
    if (!pk) { st.picks = []; st.selection.clear(); return; }
    const key = pickKey(pk);
    const i = st.picks.findIndex(p => pickKey(p) === key);
    if (i >= 0) { st.picks.splice(i, 1); st.selection.delete(key); return; }
    st.picks.push(pk);
    st.selection.add(key);
    const plan = planConstraint(st.tool, st.picks);
    if (plan === 'need') return;
    if (plan === 'bad') {
      // Start over from this pick if it can begin a valid set.
      ctx.showToast(`${T[st.tool].label}: ${T[st.tool].hint}`);
      st.picks = planConstraint(st.tool, [pk]) === 'bad' ? [] : [pk];
      st.selection = new Set(st.picks.map(pickKey));
      return;
    }
    transact(plan);
    st.picks = []; // the tool stays active for the next set (Onshape tip: pick the tool first)
    st.selection.clear();
  }

  // ---------------------------------------------------------------------------
  // Dimensions
  // ---------------------------------------------------------------------------
  function onDimensionPick(h) {
    if (st.dimPlace) { placeDimension(); return; }
    const pk = pickFromHit(h);
    if (!pk) { cancelDimension(); return; }
    if (!st.picks.length && !st.dimBase) st.dimBase = JSON.stringify(st.sketch);
    st.picks.push(pk);
    st.selection.add(pickKey(pk));
    if (dimPlan(st.picks, true) === null) {
      ctx.showToast('dimension: pick a line, circle, arc, two points, a point and a line, or two lines');
      cancelDimension();
      return;
    }
    const plan = dimPlan(st.picks);
    if (plan) st.dimPlace = plan;
  }
  function cancelDimension() {
    if (st.dimBase) st.sketch = JSON.parse(st.dimBase);
    Object.assign(st, { dimBase: null, dimPlace: null, picks: [] });
    st.selection.clear();
  }

  // What a set of picks dimensions: { fixed: spec } or { family } (placement
  // decides the type); undefined = needs another pick; null = invalid.
  // `dry` avoids creating "used" geometry for face edges.
  function dimPlan(picks, dry = false) {
    const ent = (p) => (dry && p.kind === 'ref' ? 'ref' : entityOf(p));
    if (picks.length === 1) {
      const [p] = picks;
      if (isLn(p)) return { family: 'line', e: ent(p) };
      if (pType(p) === 'circle') return { fixed: { type: 'diameter', e: ent(p) } };
      if (pType(p) === 'arc') return { fixed: { type: 'radius', e: ent(p) } };
      return undefined;
    }
    if (picks.length !== 2) return null;
    const [a, b] = picks;
    const asPoint = (p) => (isPt(p) ? (dry && p.kind === 'refpt' ? `rp${p.pos}` : pointIdOf(p)) : isRd(p) ? (dry ? 'c' : centerOf(p)) : null);
    if (isLn(a) && isLn(b)) {
      if (dry) return { family: 'angle' };
      const l1 = E(entityOf(a)), l2 = E(entityOf(b));
      const d1 = unit([P(l1.p2).x - P(l1.p1).x, P(l1.p2).y - P(l1.p1).y]), d2 = unit([P(l2.p2).x - P(l2.p1).x, P(l2.p2).y - P(l2.p1).y]);
      return Math.abs(d1[0] * d2[1] - d1[1] * d2[0]) < 1e-6 ? { fixed: { type: 'pointLine', p: l2.p1, e: l1.id } } : { family: 'angle', e1: l1.id, e2: l2.id };
    }
    if (isLn(a) || isLn(b)) {
      const [line, other] = isLn(a) ? [a, b] : [b, a];
      const pid = asPoint(other);
      return pid ? { fixed: { type: 'pointLine', p: pid, e: ent(line) } } : null;
    }
    const pa = asPoint(a), pb = asPoint(b);
    return pa && pb && (dry || pa !== pb) ? { family: 'points', a: pa, b: pb } : null;
  }

  // The dimension the cursor position implies (Onshape: drag direction picks
  // horizontal / vertical / aligned; for angles, the quadrant).
  function dimSpecAt(plan, L) {
    if (plan.fixed) return { ...plan.fixed, label: L };
    if (plan.family === 'angle') {
      const geo = angleGeometry({ e1: plan.e1, e2: plan.e2, label: L });
      return geo && { type: 'angle', e1: plan.e1, e2: plan.e2, label: L, value: (Math.abs(geo.sweep) * 180) / Math.PI };
    }
    const [a, b] = plan.family === 'line' ? [E(plan.e).p1, E(plan.e).p2] : [plan.a, plan.b];
    const A = P(a), B = P(b);
    const inX = L[0] > Math.min(A.x, B.x) && L[0] < Math.max(A.x, B.x), inY = L[1] > Math.min(A.y, B.y) && L[1] < Math.max(A.y, B.y);
    const kind = inX && !inY && Math.abs(B.y - A.y) > 1e-6 ? 'dx' : inY && !inX && Math.abs(B.x - A.x) > 1e-6 ? 'dy' : null;
    if (kind) return { type: kind, a, b, label: L };
    return plan.family === 'line' ? { type: 'length', e: plan.e, label: L } : { type: 'dist', a, b, label: L };
  }

  function placeDimension() {
    const spec = st.rawCursor && dimSpecAt(st.dimPlace, [...st.rawCursor]);
    if (!spec) return;
    if (spec.type !== 'angle') spec.value = measure(st.sketch, spec);
    let created = null;
    const base = st.dimBase;
    const ok = transact(() => { const r = addC(spec); created = r.constraint; return r; });
    if (ok && base) st.undo[st.undo.length - 1] = base; // one undo step, including any used face edges
    if (!ok && base) st.sketch = JSON.parse(base);
    st.dimBase = null; st.dimPlace = null; st.picks = []; st.selection.clear();
    refreshUi();
    if (!ok || !created) return;
    if (created.driven) ctx.showToast('driven dimension: the sketch is already defined there (shown in parentheses)');
    else editDimension(created.id);
  }

  function editDimension(id) {
    const c = st.sketch.constraints.find(k => k.id === id);
    if (!c) return;
    const lab = dimLabels.find(l => l.id === id);
    const label = { angle: '°', diameter: 'Ø', radius: 'R' }[c.type] || 'mm';
    showValueBox(lab ? lab.sx - 40 : lastPointer.x, lab ? lab.sy - 30 : lastPointer.y, fmt(c.value), label, (txt) => setDimensionValue(id, parseExpr(txt)), { center: !!lab });
  }

  function setDimensionValue(id, v) {
    const c = st.sketch.constraints.find(k => k.id === id);
    if (!c) return;
    if (!Number.isFinite(v)) { ctx.showToast('enter a number or expression, e.g. 12.5, 25.4/2 or 0.5in'); return; }
    if (c.driven) { ctx.showToast('driven dimension: remove another constraint to make it driving'); return; }
    const signed = ['dx', 'dy', 'pointLine', 'angle'].includes(c.type);
    if (v < 0 && !signed) { ctx.showToast('this dimension must be positive'); return; }
    if (v === 0 && !signed) { ctx.showToast('this dimension must be greater than zero'); return; }
    transact(() => {
      const k = st.sketch.constraints.find(q => q.id === id);
      if (v < 0) { k.sign = -(k.sign || 1); v = -v; } // negative values flip direction
      k.value = v;
      if (k.type === 'angle') { delete k.target; orientDimension(st.sketch, k); }
      const r = solve(st.sketch);
      return r.ok ? r : { ok: false, reason: `can't solve the sketch with ${fmt(v)}` };
    });
    refreshUi();
  }

  // Dimension-as-you-sketch: type right after creating geometry.
  function dimensionAsYouSketch(firstChar) {
    const lc = st.lastCreated;
    st.lastCreated = null;
    const e = lc && E(lc.id || lc.lines?.[0]);
    if (!e) return;
    const steps = lc.kind === 'rect'
      ? [{ label: 'width', spec: { type: 'length', e: lc.lines[0] }, pin: [lc.anchor] }, { label: 'height', spec: { type: 'length', e: lc.lines[1] }, pin: [lc.anchor] }]
      : e.type === 'line' ? [{ label: 'length', spec: { type: 'length', e: e.id }, pin: [e.p1] }]
        : [{ label: e.type === 'arc' ? 'R' : 'Ø', spec: { type: e.type === 'arc' ? 'radius' : 'diameter', e: e.id }, pin: [e.c] }];
    const run = (i, initial) => {
      const s = steps[i];
      showValueBox(lastPointer.x, lastPointer.y, initial ?? fmt(measure(st.sketch, s.spec)), s.label, (txt) => {
        const v = parseExpr(txt);
        if (!(v > 0)) { ctx.showToast('enter a positive number'); return; }
        transact(() => addC({ ...s.spec, value: v, label: null }, s.pin));
        refreshUi();
        if (i + 1 < steps.length) run(i + 1);
      }, { caretEnd: initial != null });
    };
    run(0, firstChar);
  }

  function defaultSize() {
    const b = sketchBoundsWithRef();
    return niceStep(Math.max(b.maxX - b.minX, b.maxY - b.minY) / 100, 10);
  }

  function showValueBox(x, y, value, label, commit, { text = false, cancel = null, caretEnd = false, center = false } = {}) {
    valueCommit = commit;
    valueCancel = cancel;
    valueBox.querySelector('.sk-value-label').textContent = label;
    valueBox.classList.toggle('text', text);
    valueInput.inputMode = text ? 'text' : 'decimal';
    valueInput.placeholder = text ? 'type a note…' : '';
    valueBox.style.left = `${Math.max(4, Math.min(center ? x : x + 14, viewportWrap.clientWidth - 230))}px`;
    valueBox.style.top = `${Math.max(4, Math.min(center ? y : y + 14, viewportWrap.clientHeight - 60))}px`;
    valueBox.classList.remove('hidden');
    valueInput.value = value;
    requestAnimationFrame(() => {
      valueInput.focus();
      if (caretEnd) valueInput.setSelectionRange(value.length, value.length); else valueInput.select();
    });
  }
  function closeValueBox() {
    valueBox.classList.add('hidden');
    valueCommit = null; valueCancel = null;
    if (document.activeElement === valueInput) valueInput.blur();
  }

  // ---------------------------------------------------------------------------
  // Drawing tools. Each builder creates its geometry in sketch `b.sk` from the
  // clicked snaps (the last may be the live cursor) and returns
  // { label, last, end, start, e } or null when degenerate.
  // ---------------------------------------------------------------------------
  function builder(sk) {
    const ids = new Map();
    return {
      sk,
      xy: (s) => (s.pointId && getPoint(sk, s.pointId) ? [getPoint(sk, s.pointId).x, getPoint(sk, s.pointId).y] : s.pos),
      pt: (s) => { if (!ids.has(s)) ids.set(s, pointFromSnap(sk, s)); return ids.get(s); },
      newPt: (x, y) => addPoint(sk, x, y).id,
      ent: (e) => addEntity(sk, { construction: st.construction, ...e }),
      con: (c) => addConstraint(sk, c),
    };
  }
  const arcBetween = (b, c, a, z, ccw) => b.ent({ type: 'arc', c, p1: ccw ? a : z, p2: ccw ? z : a });
  const ptOnIf = (b, s, eid) => { if (s.kind === 'point' || s.kind === 'on') b.con({ type: 'pointOn', p: b.pt(s), e: eid }); };

  function rectBuild(center) {
    return (b, [s0, s1]) => {
      const [fx, fy] = b.xy(s0);
      let [x1, y1] = b.xy(s1);
      if (st.alt) { const s = Math.max(Math.abs(x1 - fx), Math.abs(y1 - fy)); x1 = fx + Math.sign(x1 - fx || 1) * s; y1 = fy + Math.sign(y1 - fy || 1) * s; }
      const [x0, y0] = center ? [2 * fx - x1, 2 * fy - y1] : [fx, fy];
      if (Math.abs(x1 - x0) < 1e-6 || Math.abs(y1 - y0) < 1e-6) return null;
      const c = [center ? b.newPt(x0, y0) : b.pt(s0), b.newPt(x1, y0), st.alt ? b.newPt(x1, y1) : b.pt(s1), b.newPt(x0, y1)];
      const group = `rect${b.sk.seq}`;
      const L = c.map((id, i) => b.ent({ type: 'line', p1: id, p2: c[(i + 1) % 4], group }));
      L.forEach((l, i) => b.con({ type: i % 2 ? 'v' : 'h', e: l.id }));
      let anchor = c[0];
      if (center) {
        // Onshape's center rectangle: construction diagonals, center at their midpoint.
        const d1 = b.ent({ type: 'line', p1: c[0], p2: c[2], construction: true });
        b.ent({ type: 'line', p1: c[1], p2: c[3], construction: true });
        anchor = b.pt(s0);
        b.con({ type: 'midpoint', p: anchor, e: d1.id });
      }
      if (st.alt) b.con({ type: 'equal', e1: L[0].id, e2: L[1].id });
      return { label: `${fmt(Math.abs(x1 - x0))} × ${fmt(Math.abs(y1 - y0))}`, last: { kind: 'rect', lines: [L[0].id, L[1].id], anchor } };
    };
  }

  const TOOL_BUILD = {
    point: { n: 1, build: (b, [s]) => ({ e: b.ent({ type: 'point', p: b.pt(s) }) }) },
    // Line (and tangent arc when d.arcMode): chains continue from `end`.
    line: {
      n: 2,
      build(b, [s0, s1], d) {
        const a = b.pt(s0), z = b.pt(s1);
        if (a === z) return null;
        const A = b.xy(s0), Z = b.xy(s1);
        const geo = d.arcMode && d.tangent && d.prev ? tangentArcGeo(A, d.tangent, Z) : null;
        if (geo) {
          const e = arcBetween(b, b.newPt(...geo.C), a, z, geo.ccw);
          b.con(orientDimension(b.sk, { type: 'tangent', e1: d.prev, e2: e.id }));
          return { e, start: a, end: z, label: `R${fmt(geo.r)}`, last: { kind: 'arc', id: e.id } };
        }
        const e = b.ent({ type: 'line', p1: a, p2: z });
        if (s1.hv) b.con({ type: s1.hv, e: e.id });
        if (s1.par && getEntity(b.sk, s1.par.id)) b.con(orientDimension(b.sk, { type: s1.par.type, e1: s1.par.id, e2: e.id }));
        if (s1.kind === 'tangent') b.con(orientDimension(b.sk, { type: 'tangent', e1: e.id, e2: s1.entityId || usedEdge(b.sk, s1.refIndex) }));
        return { e, start: a, end: z, label: fmt(Math.hypot(Z[0] - A[0], Z[1] - A[1])), last: { kind: 'line', id: e.id } };
      },
    },
    rect: { n: 2, build: rectBuild(false) },
    crect: { n: 2, build: rectBuild(true) },
    circle: {
      n: 2,
      build(b, [s0, s1]) {
        const C = b.xy(s0), r = Math.hypot(b.xy(s1)[0] - C[0], b.xy(s1)[1] - C[1]);
        if (r < 1e-6) return null;
        const e = b.ent({ type: 'circle', c: b.pt(s0), r });
        ptOnIf(b, s1, e.id);
        return { e, label: `Ø${fmt(2 * r)}`, last: { kind: 'circle', id: e.id } };
      },
    },
    circle3: {
      n: 3,
      build(b, snaps) {
        const g = circleFrom3(...snaps.map(b.xy));
        if (!g) return null;
        const e = b.ent({ type: 'circle', c: b.newPt(g.cx, g.cy), r: g.r });
        for (const s of snaps) ptOnIf(b, s, e.id);
        return { e, label: `Ø${fmt(2 * g.r)}`, last: { kind: 'circle', id: e.id } };
      },
    },
    // 3-point arc: start, end, then a point on the arc.
    arc: {
      n: 3,
      build(b, [s0, s1, s2]) {
        const g = circleFrom3(b.xy(s0), b.xy(s2), b.xy(s1));
        if (!g) return null;
        const e = arcBetween(b, b.newPt(g.cx, g.cy), b.pt(s0), b.pt(s1), g.ccw);
        return { e, label: `R${fmt(g.r)}`, last: { kind: 'arc', id: e.id } };
      },
    },
    carc: {
      n: 3,
      build(b, [s0, s1, s2], d) {
        const C = b.xy(s0), S = b.xy(s1), r = Math.hypot(S[0] - C[0], S[1] - C[1]);
        if (r < 1e-6) return null;
        const u = unit([b.xy(s2)[0] - C[0], b.xy(s2)[1] - C[1]]);
        const end = s2.kind === 'point' ? s2 : { pos: [C[0] + u[0] * r, C[1] + u[1] * r], kind: 'free' };
        const e = arcBetween(b, b.pt(s0), b.pt(s1), b.pt(end), (d.sweep ?? 1) >= 0);
        return { e, label: `R${fmt(r)}`, last: { kind: 'arc', id: e.id } };
      },
    },
    polygon: {
      n: 2,
      build(b, [s0, s1]) {
        const res = polygon(b.sk, b.xy(s0), b.xy(s1), st.polySides, { construction: st.construction, centerId: b.pt(s0) });
        return res && { label: `${st.polySides} sides · Ø${fmt(2 * res.circle.r)}`, last: { kind: 'circle', id: res.circle.id } };
      },
    },
    slot: {
      n: 3,
      build(b, [s0, s1, s2]) {
        const A = b.xy(s0), B = b.xy(s1), Q = b.xy(s2);
        const c = closestOnSegment(Q, A, B), w = 2 * Math.hypot(Q[0] - c[0], Q[1] - c[1]);
        if (w < 1e-6 || Math.hypot(B[0] - A[0], B[1] - A[1]) < 1e-6) return null;
        const l = b.ent({ type: 'line', p1: b.pt(s0), p2: b.pt(s1) });
        return slotAround(b.sk, l.id, w) && { label: `w ${fmt(w)}` };
      },
    },
    spline: { n: Infinity, build: (b, snaps) => (snaps.length < 2 ? null : { e: b.ent({ type: 'spline', pts: snaps.map(b.pt) }) }) },
  };
  TOOL_BUILD.tarc = TOOL_BUILD.line;

  // Direction leaving entity e at its end point pid (for tangent arcs).
  function tangentAway(e, pid) {
    const p = P(pid);
    if (e.type === 'line') { const o = P(e.p1 === pid ? e.p2 : e.p1); return unit([p.x - o.x, p.y - o.y]); }
    const c = P(e.c), t = unit([-(p.y - c.y), p.x - c.x]); // ccw tangent
    return e.p2 === pid ? t : [-t[0], -t[1]];
  }

  // A click (or drag release) for the current drawing tool.
  function onDrawClick(snap, { fromDrag = false } = {}) {
    const t = st.tool;
    if (t === 'text') {
      const p0 = snap.pos;
      showValueBox(lastPointer.x, lastPointer.y, '', 'note', (txt) => {
        if (txt.trim()) transact(() => { addEntity(st.sketch, { type: 'text', p: addPoint(st.sketch, p0[0], p0[1], { note: true }).id, text: txt.trim() }); });
        refreshUi();
      }, { text: true });
      return;
    }
    if (!st.draft) {
      if (t === 'tarc') {
        const pid = snap.pointId;
        const host = pid && st.sketch.entities.find(e => (e.type === 'line' || e.type === 'arc') && (e.p1 === pid || e.p2 === pid));
        if (!host) { ctx.showToast('start a tangent arc on the end of a line or arc'); return; }
        st.draft = { snaps: [snap], arcMode: true, single: true, prev: host.id, tangent: tangentAway(host, pid) };
        return;
      }
      st.draft = { snaps: [], chainStart: snap.pointId || null };
    }
    const d = st.draft;
    const last = d.snaps.at(-1);
    if (t === 'spline' && last && Math.hypot(snap.pos[0] - last.pos[0], snap.pos[1] - last.pos[1]) < 1e-6) { commitDraft(); return; }
    d.snaps.push(snap);
    if (d.snaps.length >= TOOL_BUILD[t].n) commitDraft({ fromDrag });
  }

  function commitDraft({ fromDrag = false } = {}) {
    const d = st.draft;
    if (!d) return;
    let res = null;
    const ok = transact(() => { res = TOOL_BUILD[st.tool].build(builder(st.sketch), d.snaps, d); return !!res && solve(st.sketch); });
    st.preview = null;
    if (!ok) { d.snaps.pop(); if (st.tool === 'spline') st.draft = null; return; }
    st.lastCreated = res.last || null;
    const isLine = st.tool === 'line' && res.end;
    const closes = res.end === d.chainStart || d.snaps.at(-1).kind === 'point'; // ending on an existing point ends the chain
    if (!isLine || fromDrag || d.single || closes) { st.draft = null; return; }
    st.draft = {
      snaps: [{ pointId: res.end, pos: pos(res.end), kind: 'point' }],
      chainStart: d.chainStart || res.start,
      prev: res.e.id,
      tangent: tangentAway(res.e, res.end),
      arcMode: false, // after a tangent arc Onshape returns to the line
      near: { away: false, armed: false },
    };
  }

  // Live preview: the same builder on a scratch copy of the sketch.
  function updatePreview() {
    st.preview = null;
    const d = st.draft, tool = TOOL_BUILD[st.tool];
    if (!d || !tool || !st.snap) return;
    const snaps = [...d.snaps, st.snap];
    if (snaps.length < tool.n && st.tool !== 'spline') {
      const b = builder(st.sketch);
      st.preview = { rubber: snaps.map(b.xy) };
      return;
    }
    const sk = JSON.parse(JSON.stringify(st.sketch));
    const before = new Set(sk.entities.map(e => e.id));
    let res = null;
    try { res = tool.build(builder(sk), snaps, d); } catch { res = null; }
    if (res) st.preview = { sk, ents: sk.entities.filter(e => !before.has(e.id)), label: res.label };
  }

  // ---------------------------------------------------------------------------
  // Modify tools
  // ---------------------------------------------------------------------------
  function askFillet(corners) {
    showValueBox(lastPointer.x, lastPointer.y, fmt(st.fillet?.r ?? defaultSize() / 2), 'fillet R', (txt) => {
      const r = parseExpr(txt);
      if (!(r > 0)) { ctx.showToast('enter a positive radius'); return; }
      st.fillet = { r, first: null };
      corners.forEach(doFillet);
      st.selection.clear();
      refreshUi();
    });
  }
  function doFillet(pid) {
    const sk = st.sketch;
    transact(() => {
      const arc = fillet(sk, pid, st.fillet.r);
      if (!arc) return { ok: false, reason: 'fillet: pick a corner shared by two lines (and a radius that fits)' };
      if (E(st.fillet.first)) {
        // Later fillets are equal to the first (Onshape adds an equal constraint).
        sk.constraints = sk.constraints.filter(c => !(c.type === 'radius' && c.e === arc.id));
        addConstraint(sk, { type: 'equal', e1: st.fillet.first, e2: arc.id });
      } else st.fillet.first = arc.id;
      return solve(sk).ok || { ok: false, reason: 'fillet: could not solve' };
    });
  }

  function startOffset(eid) {
    const chain = chainOf(st.sketch, eid);
    if (!chain.length) { ctx.showToast('offset: pick a line, arc or circle'); return; }
    st.offset = { chain: chain.map(c => ({ id: c.e.id, rev: c.rev })) };
    for (const c of chain) st.selection.add(c.e.id);
  }
  const chainIn = (sk) => st.offset.chain.map(c => ({ e: getEntity(sk, c.id), rev: c.rev })).filter(c => c.e);
  function commitOffset(dist) {
    if (!st.offset || !dist) return;
    transact(() => offsetChain(st.sketch, chainIn(st.sketch), dist, { construction: st.construction }).length > 0, 'offset: distance too large for that curve');
    st.offset = null;
    st.selection.clear();
  }

  function askChamfer(lineIdA, lineIdB) {
    showValueBox(lastPointer.x, lastPointer.y, fmt(Math.max(1, defaultSize() / 2)), 'chamfer d (or d1,d2)', (txt) => {
      const parts = String(txt).split(/[,\s]+/).filter(Boolean).map(parseExpr);
      const dA = parts[0], dB = parts.length > 1 ? parts[1] : dA;
      if (!(dA > 0) || !(dB > 0)) { ctx.showToast('enter a positive chamfer distance (e.g. 2 or 2,3)'); return; }
      transact(() => {
        const seg = chamferCorner(st.sketch, lineIdA, lineIdB, dA, dB);
        if (!seg) return { ok: false, reason: 'chamfer: lines must meet at a corner and distance must fit' };
        return solve(st.sketch).ok || { ok: false, reason: 'chamfer: could not solve' };
      });
      st.selection.clear();
      st.chamferFirstLine = null;
      refreshUi();
    });
  }

  function positionRoboDialog() {
    const tb = toolbar.getBoundingClientRect(), w = viewportWrap.getBoundingClientRect();
    roboDialog.style.left = `${Math.max(12, Math.min(lastPointer.x || (tb.left - w.left + 80), w.width - 290))}px`;
    roboDialog.style.top = `${Math.max(tb.bottom - w.top + 8, 56)}px`;
    roboDialog.classList.remove('hidden');
  }

  function openCircularPatternDialog() {
    const selEnts = selectedEntities();
    if (!selEnts.length) { ctx.showToast('select circles, points, or lines to pattern first'); return; }
    const selPt = [...st.selection].find(s => s.startsWith('pt:'));
    const center = selPt && P(selPt.slice(3)) ? P(selPt.slice(3)) : { x: 0, y: 0 };
    const ids = selEnts.map(e => e.id);
    roboDialog.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
        <b>Bolt circle / circular pattern</b>
        <button type="button" class="chrome-icon-btn small" data-close>×</button>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-bottom:8px;">
        <label>Count <input type="number" min="2" max="120" value="6" data-f="count" style="width:100%;margin-top:2px;"></label>
        <label>Angle (°) <input type="number" min="1" max="360" value="360" data-f="angle" style="width:100%;margin-top:2px;"></label>
        <label>Center X <input type="number" step="0.5" value="${fmt(center.x)}" data-f="cx" style="width:100%;margin-top:2px;"></label>
        <label>Center Y <input type="number" step="0.5" value="${fmt(center.y)}" data-f="cy" style="width:100%;margin-top:2px;"></label>
      </div>
      <label style="display:flex;align-items:center;gap:6px;margin-bottom:8px;font-size:11px;">
        <input type="checkbox" checked data-f="bc"> Add construction bolt circle
      </label>
      <button type="button" class="primary-btn small" data-apply style="width:100%;">Create pattern (${ids.length} selected)</button>`;
    roboDialog.querySelector('[data-close]').addEventListener('click', () => roboDialog.classList.add('hidden'));
    roboDialog.querySelector('[data-apply]').addEventListener('click', () => {
      const count = Number(roboDialog.querySelector('[data-f="count"]').value);
      const totalAngleDeg = Number(roboDialog.querySelector('[data-f="angle"]').value) || 360;
      const centerX = Number(roboDialog.querySelector('[data-f="cx"]').value) || 0;
      const centerY = Number(roboDialog.querySelector('[data-f="cy"]').value) || 0;
      const addConstructionCircle = roboDialog.querySelector('[data-f="bc"]').checked;
      roboDialog.classList.add('hidden');
      let made = 0;
      transact(() => {
        const out = circularPattern(st.sketch, ids, { centerX, centerY, count, totalAngleDeg, addConstructionCircle });
        made = out.length;
        return made > 0 || { ok: false, reason: 'circular pattern created nothing' };
      });
      refreshUi();
      if (made) ctx.showToast(`bolt circle: added ${made} instance${made === 1 ? '' : 's'}`);
    });
    positionRoboDialog();
  }

  function openLinearPatternDialog() {
    const selEnts = selectedEntities();
    if (!selEnts.length) { ctx.showToast('select entities to pattern first'); return; }
    const ids = selEnts.map(e => e.id);
    roboDialog.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
        <b>Linear pattern</b>
        <button type="button" class="chrome-icon-btn small" data-close>×</button>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-bottom:8px;">
        <label>Count X <input type="number" min="1" max="50" value="3" data-f="nx" style="width:100%;margin-top:2px;"></label>
        <label>Count Y <input type="number" min="1" max="50" value="2" data-f="ny" style="width:100%;margin-top:2px;"></label>
        <label>Spacing X <input type="number" step="0.5" value="20" data-f="sx" style="width:100%;margin-top:2px;"></label>
        <label>Spacing Y <input type="number" step="0.5" value="20" data-f="sy" style="width:100%;margin-top:2px;"></label>
        <label style="grid-column:1 / span 2;">Angle (°) <input type="number" step="1" value="0" data-f="ang" style="width:100%;margin-top:2px;"></label>
      </div>
      <button type="button" class="primary-btn small" data-apply style="width:100%;">Create grid (${ids.length} selected)</button>`;
    roboDialog.querySelector('[data-close]').addEventListener('click', () => roboDialog.classList.add('hidden'));
    roboDialog.querySelector('[data-apply]').addEventListener('click', () => {
      const countX = Number(roboDialog.querySelector('[data-f="nx"]').value) || 1;
      const countY = Number(roboDialog.querySelector('[data-f="ny"]').value) || 1;
      const spacingX = Number(roboDialog.querySelector('[data-f="sx"]').value) || 0;
      const spacingY = Number(roboDialog.querySelector('[data-f="sy"]').value) || 0;
      const angleDeg = Number(roboDialog.querySelector('[data-f="ang"]').value) || 0;
      roboDialog.classList.add('hidden');
      let made = 0;
      transact(() => {
        const out = linearPattern(st.sketch, ids, { countX, countY, spacingX, spacingY, angleDeg });
        made = out.length;
        return made > 0 || { ok: false, reason: 'linear pattern created nothing' };
      });
      refreshUi();
      if (made) ctx.showToast(`linear pattern: added ${made} instance${made === 1 ? '' : 's'}`);
    });
    positionRoboDialog();
  }

  function openTagDialog() {
    const selEnts = selectedEntities();
    if (!selEnts.length) { ctx.showToast('select a circle or entity to tag first'); return; }
    const current = selEnts[0].tag || '';
    const opts = FASTENER_TAGS.map(t => `<option value="${t}"${t === current ? ' selected' : ''}>${t}</option>`).join('');
    roboDialog.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
        <b>Tag circle / fit (${selEnts.length})</b>
        <button type="button" class="chrome-icon-btn small" data-close>×</button>
      </div>
      <select data-f="preset" style="width:100%;margin-bottom:6px;">
        <option value="">(choose preset…)</option>
        ${opts}
        <option value="__custom__">Custom…</option>
        <option value="__clear__">Clear tag</option>
      </select>
      <input type="text" data-f="custom" placeholder="Custom tag (e.g. Ø10 H7 press)" value="${current.replace(/"/g, '&quot;')}" style="width:100%;margin-bottom:8px;">
      <button type="button" class="primary-btn small" data-apply style="width:100%;">Apply tag</button>`;
    const sel = roboDialog.querySelector('[data-f="preset"]');
    const inp = roboDialog.querySelector('[data-f="custom"]');
    sel.addEventListener('change', () => {
      if (sel.value === '__clear__') inp.value = '';
      else if (sel.value !== '__custom__' && sel.value) inp.value = sel.value;
      else if (sel.value === '__custom__') inp.focus();
    });
    roboDialog.querySelector('[data-close]').addEventListener('click', () => roboDialog.classList.add('hidden'));
    roboDialog.querySelector('[data-apply]').addEventListener('click', () => {
      const val = inp.value.trim();
      roboDialog.classList.add('hidden');
      transact(() => {
        for (const e of selEnts) setEntityTag(st.sketch, e.id, val || null);
      });
      refreshUi();
      ctx.showToast(val ? `tagged ${selEnts.length} entit${selEnts.length === 1 ? 'y' : 'ies'}: ${val}` : 'tag cleared');
    });
    positionRoboDialog();
  }

  function downloadDxf() {
    if (!isSketching()) return;
    const sk = st.sketch;
    const exportable = sk.entities.filter(e => !e.construction && ['line', 'circle', 'arc', 'spline'].includes(e.type)).length;
    if (!exportable) { ctx.showToast('no non-construction geometry to export'); return; }
    const dxf = exportSketchDxf(sk);
    const blob = new Blob([dxf], { type: 'application/dxf' });
    const url = URL.createObjectURL(blob);
    const slug = (sk.name || 'sketch').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'sketch';
    const a = document.createElement('a');
    a.href = url;
    a.download = `${slug}.dxf`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    ctx.showToast(`exported ${slug}.dxf (${exportable} entit${exportable === 1 ? 'y' : 'ies'})`);
  }

  function onModifyClick(h, q) {
    const sk = st.sketch;
    const ent = h?.kind === 'entity' ? E(h.id) : null;
    switch (st.tool) {
      case 'fillet': {
        let pid = h?.kind === 'point' ? h.id : null;
        if (!pid && ent?.type === 'line') pid = Math.hypot(q[0] - P(ent.p1).x, q[1] - P(ent.p1).y) < Math.hypot(q[0] - P(ent.p2).x, q[1] - P(ent.p2).y) ? ent.p1 : ent.p2;
        if (pid) { if (st.fillet) doFillet(pid); else askFillet([pid]); }
        return;
      }
      case 'chamfer': {
        if (h?.kind === 'point') {
          const meeting = cornerLines(sk, h.id);
          if (meeting.length === 2) { askChamfer(meeting[0].id, meeting[1].id); return; }
          ctx.showToast('chamfer: pick a corner shared by exactly two lines');
          return;
        }
        if (ent?.type === 'line') {
          if (!st.chamferFirstLine || st.chamferFirstLine === ent.id) {
            st.chamferFirstLine = ent.id;
            st.selection.clear();
            st.selection.add(ent.id);
            ctx.showToast('chamfer: now click the second meeting line');
          } else {
            const first = st.chamferFirstLine;
            st.chamferFirstLine = null;
            askChamfer(first, ent.id);
          }
        }
        return;
      }
      case 'trim':
        if (ent) transact(() => trim(sk, ent.id, q, refEdges()));
        return;
      case 'extend':
        if (ent) transact(() => extend(sk, ent.id, q, refEdges()), 'extend: nothing to extend to');
        return;
      case 'offset':
        if (st.offset) commitOffset(st.offset.d);
        else if (ent && ent.type !== 'point' && ent.type !== 'text') startOffset(ent.id);
        return;
      case 'mirror':
        if (st.mirrorAxis) { if (ent && ent.id !== st.mirrorAxis) transact(() => mirror(sk, st.mirrorAxis, [ent.id]).length > 0); return; }
        if (ent?.type === 'line' || (h?.kind === 'ref' && refEdges()[h.index]?.kind === 'seg')) {
          if (h.kind === 'ref') pushUndo();
          st.mirrorAxis = entityOf(pickFromHit(h));
          st.selection.add(st.mirrorAxis);
        } else ctx.showToast('mirror: pick the mirror line first');
        return;
      case 'use': {
        // A face edge, or the face itself (= its whole outline).
        const idx = h?.kind === 'ref' ? [h.index] : refEdges().map((_, i) => i).filter(i => !sk.entities.some(e => e.edgeIndex === i));
        if (idx.length) transact(() => { idx.forEach(i => entityOf({ kind: 'ref', index: i })); });
        return;
      }
      default:
    }
  }

  // ---------------------------------------------------------------------------
  // Hit testing (points > dimensions > constraint icons > curves > face edges)
  // ---------------------------------------------------------------------------
  function hitTest(q, { points = true, labels = true, entities = true, refs = true, refPoints = refs } = {}) {
    const sk = st.sketch;
    const tol = HIT_PX * mmPerPx();
    let best = null;
    if (points) {
      for (const p of sk.points) {
        if (p.note) continue;
        // Prefer under-defined points (Onshape prioritizes non-fully-constrained points).
        const d = Math.hypot(p.x - q[0], p.y - q[1]) + (st.ptStatus.get(p.id) === 'under' ? 0 : tol * 0.25);
        if (d < tol && (!best || d < best.d)) best = { kind: 'point', id: p.id, d };
      }
      if (best) return best;
      // Face vertices and hole centers can be picked for dimensions / constraints.
      if (refPoints) {
        for (const r of refPts()) {
          const d = Math.hypot(r.pos[0] - q[0], r.pos[1] - q[1]);
          if (d < tol && (!best || d < best.d)) best = { kind: 'refpt', pos: r.pos, d };
        }
        if (best) return best;
      }
    }
    if (labels) {
      for (const lab of dimLabels) if (Math.abs(lab.sx - lastPointer.x) < lab.w / 2 + 3 && Math.abs(lab.sy - lastPointer.y) < 10) return { kind: 'dim', id: lab.id };
      for (const ic of iconRects) if (Math.abs(ic.x - lastPointer.x) < 8 && Math.abs(ic.y - lastPointer.y) < 8) return { kind: 'icon', id: ic.id };
    }
    if (entities) {
      for (const e of sk.entities) {
        const d = e.type === 'text' ? textHitDist(e) : distToEntity(sk, e, q);
        if (d < tol && (!best || d < best.d)) best = { kind: 'entity', id: e.id, d };
      }
      if (best) return best;
    }
    if (refs) refEdges().forEach((cv, i) => { const d = curveDist(cv, q); if (d < tol && (!best || d < best.d)) best = { kind: 'ref', index: i, d }; });
    return best;
  }
  function textHitDist(e) {
    const s = toScreen(P(e.p).x, P(e.p).y);
    const inside = lastPointer.x >= s[0] - 4 && lastPointer.x <= s[0] + 20 + (e._w || 60) && Math.abs(lastPointer.y - s[1]) <= 11;
    return inside ? 0 : Infinity;
  }
  const selKey = (h) => (h.kind === 'dim' || h.kind === 'icon' ? `k:${h.id}` : pickKey(pickFromHit(h)));

  function deleteSelection() {
    const sk = st.sketch;
    const ents = selectedEntities().map(e => e.id);
    const cons = [...st.selection].filter(s => s.startsWith('k:')).map(s => s.slice(2));
    const pts = new Set([...st.selection].filter(s => s.startsWith('pt:')).map(s => s.slice(3)).filter(id => id !== ORIGIN_ID));
    if (!ents.length && !cons.length && !pts.size) return;
    transact(() => {
      sk.constraints = sk.constraints.filter(c => !cons.includes(c.id));
      // Deleting a point deletes the curves that use it.
      removeEntities(sk, [...ents, ...sk.entities.filter(e => entityPointIds(e).some(id => pts.has(id))).map(e => e.id)]);
      gcPoints(sk);
    });
    st.selection.clear();
    refreshUi();
  }

  // ---------------------------------------------------------------------------
  // Pointer handling (capture phase on the viewport so the 3D view and part
  // selection never see sketch clicks; middle/right drags still orbit/pan).
  // ---------------------------------------------------------------------------
  const lastPointer = { x: 0, y: 0 };
  let downInfo = null;
  const onCanvas = (e) => e.target === canvas || e.target === overlay;
  function setPointer(e) {
    const r = viewportWrap.getBoundingClientRect();
    lastPointer.x = e.clientX - r.left; lastPointer.y = e.clientY - r.top;
    st.shift = e.shiftKey; st.alt = e.altKey;
    return toSketch(e.clientX, e.clientY);
  }
  function snapOpts() {
    const d = st.draft, lineish = st.tool === 'line' && !d?.arcMode;
    return { anchor: draftAnchor(), anchorId: lineish ? d?.snaps.at(-1)?.pointId || null : null, lineFrom: lineish ? d?.prev || null : undefined, tangentTo: lineish };
  }
  function draftAnchor() {
    const s = st.draft?.snaps.at(-1);
    if (!s || !['line', 'tarc', 'slot', 'spline'].includes(st.tool) || (st.tool === 'slot' && st.draft.snaps.length > 1)) return null;
    return builder(st.sketch).xy(s);
  }

  viewportWrap.addEventListener('pointerdown', (e) => {
    if (!isSketching() || !onCanvas(e) || e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    // Clicking the sketch takes focus away from the note/name fields so shortcuts work.
    if (document.activeElement !== valueInput && /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName)) document.activeElement.blur();
    if (!valueBox.classList.contains('hidden')) { const fn = valueCancel; closeValueBox(); fn?.(); }
    const q = setPointer(e);
    if (!q) return;
    if (e.shiftKey) { st.shiftClicked = true; st.shiftPeek = false; }
    st.lastCreated = null;
    downInfo = { x: e.clientX, y: e.clientY, moved: false, started: false };
    canvas.setPointerCapture?.(e.pointerId);
    const t = st.tool;
    if (t === 'select') {
      const h = hitTest(q);
      if (h?.kind === 'point' && !P(h.id).ref && !P(h.id).fixed) st.drag = { kind: 'point', id: h.id };
      else if (h?.kind === 'dim') st.drag = { kind: 'label', id: h.id };
      else if (h?.kind === 'entity') st.drag = { kind: { circle: 'radius', text: 'note' }[E(h.id).type] || 'entity', id: h.id, last: q };
      else if (!h) st.drag = { kind: 'box', from: q, to: q, sx: lastPointer.x };
      const add = e.shiftKey || e.ctrlKey;
      if (!h) { if (!add) st.selection.clear(); return; }
      const k = selKey(h);
      if (!add && !st.selection.has(k)) st.selection.clear();
      if (add && st.selection.has(k)) st.selection.delete(k); else st.selection.add(k);
      return;
    }
    if (t === 'trim') { st.drag = { kind: 'trim', pushed: false }; return; }
    // Click-drag creation: the press places the first point, the release the next.
    if (TOOL_BUILD[t] && !st.draft) {
      onDrawClick(computeSnap(q));
      downInfo.started = true;
      updatePreview();
    }
  }, true);

  viewportWrap.addEventListener('pointermove', (e) => {
    if (!isSketching()) { if (isPartView() && e.buttons === 0 && onCanvas(e)) onPartHover(e); return; }
    if (e.buttons & 6) return; // orbit / pan drag
    if (!onCanvas(e) && !st.drag) return;
    e.stopPropagation();
    const q = setPointer(e);
    if (!q) return;
    st.rawCursor = q;
    if (downInfo && Math.hypot(e.clientX - downInfo.x, e.clientY - downInfo.y) > 4) downInfo.moved = true;
    if (st.drag && downInfo?.moved) { onDrag(q); return; }
    const t = st.tool;
    if (t === 'select' || PICK_TOOLS.has(t)) {
      st.hoverItem = hitTest(q);
      st.snap = null; st.cursor = q;
      if (st.offset) st.offset.d = chainSignedDistance(st.sketch, chainIn(st.sketch), q);
      return;
    }
    // Wake up lines for parallel / perpendicular inference by hovering them.
    const near = hitTest(q, { points: false, labels: false, refs: false });
    st.hoverItem = near;
    if (near && E(near.id)?.type === 'line' && !st.woken.includes(near.id)) { st.woken.push(near.id); if (st.woken.length > 4) st.woken.shift(); }
    st.snap = computeSnap(q, snapOpts());
    st.cursor = st.snap.pos;
    trackTangentGesture();
    trackArcSweep(q);
    updatePreview();
  }, true);

  // Onshape: while drawing a line, hover back over the end point and move
  // away again to switch to a tangent arc.
  function trackTangentGesture() {
    const d = st.draft;
    if (st.tool !== 'line' || !d?.prev || !d.tangent) return;
    const s = toScreen(...builder(st.sketch).xy(d.snaps[0]));
    const px = Math.hypot(lastPointer.x - s[0], lastPointer.y - s[1]);
    if (px > 22) {
      if (d.near.armed) { d.arcMode = !d.arcMode; d.near.armed = false; }
      d.near.away = true;
    } else if (px < 6 && d.near.away) { d.near.armed = true; d.near.away = false; }
  }
  // Center-point arc: the side is chosen by which way the cursor sweeps.
  function trackArcSweep(q) {
    const d = st.draft;
    if (st.tool !== 'carc' || d?.snaps.length !== 2) return;
    const b = builder(st.sketch), C = b.xy(d.snaps[0]);
    const ang = (p) => Math.atan2(p[1] - C[1], p[0] - C[0]);
    if (d.lastAng == null) { d.lastAng = ang(b.xy(d.snaps[1])); d.sweep = 0; }
    const a = ang(q);
    d.sweep += Math.atan2(Math.sin(a - d.lastAng), Math.cos(a - d.lastAng));
    d.lastAng = a;
  }

  function onDrag(q) {
    const sk = st.sketch;
    const d = st.drag;
    if (d.kind === 'box') { d.to = q; return; }
    if (d.kind === 'label') { const c = sk.constraints.find(k => k.id === d.id); if (c) c.label = [q[0], q[1]]; return; }
    if (d.kind === 'trim') {
      const h = hitTest(q, { points: false, labels: false, refs: false });
      if (h) { if (!d.pushed) { pushUndo(); d.pushed = true; } trim(sk, h.id, q, refEdges()); }
      return;
    }
    d.snapshot ??= JSON.stringify(sk);
    const before = JSON.stringify({ p: sk.points, e: sk.entities });
    let r = { ok: true };
    if (d.kind === 'point') {
      d.snap = computeSnap(q, { exclude: new Set([d.id]) });
      Object.assign(P(d.id), { x: d.snap.pos[0], y: d.snap.pos[1] });
      r = solve(sk, { pinned: [d.id] });
    } else if (d.kind === 'radius') {
      const e = E(d.id), c = P(e.c);
      e.r = Math.max(1e-3, Math.hypot(q[0] - c.x, q[1] - c.y));
      r = solve(sk, { fixedRadius: [e.id] });
    } else {
      const ids = entityPointIds(E(d.id));
      for (const id of ids) { const p = P(id); if (!p.ref && !p.fixed) { p.x += q[0] - d.last[0]; p.y += q[1] - d.last[1]; } }
      d.last = q;
      if (d.kind === 'entity') r = solve(sk, { pinned: ids });
    }
    // Geometry that can't move that way stays put (fully defined = black).
    if (!r.ok) { const g = JSON.parse(before); sk.points = g.p; sk.entities = g.e; }
  }

  viewportWrap.addEventListener('pointerup', (e) => {
    if (!isSketching() || e.button !== 0) return;
    if (!onCanvas(e) && !st.drag && !downInfo) return;
    e.stopPropagation();
    const info = downInfo;
    downInfo = null;
    const drag = st.drag;
    st.drag = null;
    const q = setPointer(e);
    if (drag && info?.moved) {
      if (drag.kind === 'box') boxSelect(drag.from, drag.to, lastPointer.x >= drag.sx);
      else if (drag.snapshot) {
        st.undo.push(drag.snapshot); st.redo = [];
        // Dropped onto another point: coincident.
        if (drag.kind === 'point' && drag.snap?.pointId && drag.snap.pointId !== drag.id) transact(() => merge(drag.snap.pointId, drag.id));
      }
      refreshUi();
      return;
    }
    if (!q) return;
    const t = st.tool;
    if (t === 'dimension') onDimensionPick(hitTest(q));
    else if (CONSTRAINT_TOOLS.has(t)) onConstraintPick(hitTest(q, { labels: false }));
    else if (PICK_TOOLS.has(t)) onModifyClick(hitTest(q, { labels: false, refPoints: false }), q);
    else if (t !== 'select') {
      const snap = computeSnap(q, snapOpts());
      if (!info?.started) onDrawClick(snap);
      else if (info.moved && st.draft) onDrawClick(snap, { fromDrag: true }); // click-drag-release
      updatePreview();
    }
    refreshUi();
  }, true);

  viewportWrap.addEventListener('dblclick', (e) => {
    if (!isSketching() || !onCanvas(e)) return;
    e.stopPropagation();
    if (st.tool === 'line' || st.tool === 'tarc') { st.draft = null; st.preview = null; return; }
    if (st.tool === 'spline') { commitDraft(); refreshUi(); return; }
    if (st.tool !== 'select') return;
    const q = setPointer(e);
    const h = q && hitTest(q);
    const ent = h?.kind === 'entity' && E(h.id);
    if (h?.kind === 'dim') editDimension(h.id);
    else if (ent?.type === 'text') showValueBox(lastPointer.x, lastPointer.y, ent.text, 'note', (txt) => { transact(() => { E(ent.id).text = txt; }); refreshUi(); }, { text: true });
    else if (ent?.type === 'line' || ent?.type === 'arc') { for (const c of chainOf(st.sketch, ent.id)) st.selection.add(c.e.id); refreshUi(); } // select the connected chain
  }, true);

  // Window select: left→right = entities fully inside; right→left = crossing.
  function boxSelect(a, b, inside) {
    const minX = Math.min(a[0], b[0]), maxX = Math.max(a[0], b[0]), minY = Math.min(a[1], b[1]), maxY = Math.max(a[1], b[1]);
    const inBox = (p) => p[0] >= minX && p[0] <= maxX && p[1] >= minY && p[1] <= maxY;
    const edges = [[[minX, minY], [maxX, minY]], [[maxX, minY], [maxX, maxY]], [[maxX, maxY], [minX, maxY]], [[minX, maxY], [minX, minY]]];
    const cr = (o, s, t) => (s[0] - o[0]) * (t[1] - o[1]) - (s[1] - o[1]) * (t[0] - o[0]);
    const crosses = (p, q) => inBox(p) || inBox(q) || edges.some(([u, v]) => cr(p, q, u) * cr(p, q, v) < 0 && cr(u, v, p) * cr(u, v, q) < 0);
    for (const e of st.sketch.entities) {
      const pl = entityPolyline(st.sketch, e, 48);
      const hit = inside ? pl.every(inBox) : pl.length === 1 ? inBox(pl[0]) : pl.some((p, i) => i > 0 && crosses(pl[i - 1], p));
      if (hit) st.selection.add(e.id);
    }
  }

  // ---------------------------------------------------------------------------
  // Part-view face hover / select (no sketch active)
  // ---------------------------------------------------------------------------
  let hoverRaf = 0;
  function onPartHover(e) {
    if (hoverRaf) return;
    const { clientX, clientY } = e;
    hoverRaf = requestAnimationFrame(() => {
      hoverRaf = 0;
      if (isPartView() && !isSketching()) setHoverFace(faceAt(clientX, clientY));
    });
  }
  let partDown = null;
  canvas.addEventListener('pointerdown', (e) => { if (isPartView() && !isSketching() && e.button === 0) partDown = { x: e.clientX, y: e.clientY }; });
  canvas.addEventListener('pointerup', (e) => {
    if (!isPartView() || isSketching() || e.button !== 0 || !partDown) return;
    const moved = Math.hypot(e.clientX - partDown.x, e.clientY - partDown.y) > 5;
    partDown = null;
    if (moved || ctx.state.measureMode) return;
    const f = faceAt(e.clientX, e.clientY);
    setSelFace(f);
    if (f) setHoverFace(null);
  });
  canvas.addEventListener('dblclick', (e) => {
    if (!isPartView() || isSketching()) return;
    const f = faceAt(e.clientX, e.clientY);
    if (f) { setSelFace(f); startSketch(); }
  });

  // ---------------------------------------------------------------------------
  // Keyboard (capture so sketch shortcuts win over the viewer's)
  // ---------------------------------------------------------------------------
  window.addEventListener('keyup', (e) => {
    if (e.key === 'Shift') { st.shift = false; st.shiftPeek = false; st.shiftClicked = false; clearTimeout(st.peekTimer); }
    if (e.key === 'Alt') st.alt = false;
    markDirty();
  }, true);
  window.addEventListener('blur', () => { st.shift = false; st.alt = false; });

  window.addEventListener('keydown', (e) => {
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || document.activeElement?.isContentEditable) return;
    const lower = e.key.toLowerCase();
    if (!isSketching()) {
      if (!isPartView() || e.ctrlKey || e.metaKey || e.altKey) return;
      // Onshape: Shift+S creates a sketch in the Part Studio (plain S also works here).
      if (lower === 's') startSketch();
      else if (lower === 'h' && e.shiftKey) {
        st.hide3d = !st.hide3d; rebuildSketch3d(); renderPartPanel();
        ctx.showToast(st.hide3d ? 'sketches hidden (Shift+H)' : 'sketches shown');
      } else return;
      e.preventDefault(); e.stopImmediatePropagation();
      return;
    }
    markDirty();
    if (e.key === 'Shift') {
      st.shift = true;
      // Holding Shift on its own (not Shift-clicking) peeks at all constraints.
      if (!e.repeat) { clearTimeout(st.peekTimer); st.peekTimer = setTimeout(() => { if (st.shift && !st.shiftClicked) { st.shiftPeek = true; markDirty(); } }, 350); }
      return;
    }
    if (e.key === 'Alt') { st.alt = true; e.preventDefault(); return; }
    const combo = `${e.shiftKey ? 'shift+' : ''}${lower}`;
    const mod = e.ctrlKey || e.metaKey;
    let handled = true;
    if (mod && lower === 'z') { if (e.shiftKey) redo(); else undo(); }
    else if (mod && lower === 'y') redo();
    else if (mod && e.key === 'Enter') finishSketch(true);
    else if (mod || e.altKey) handled = false;
    else if (e.key === 'Escape') onEscape();
    else if (e.key === 'Enter') {
      if (st.tool === 'spline' && st.draft) commitDraft();
      else if (st.draft) { st.draft = null; st.preview = null; }
      else finishSketch(true);
    }
    else if (e.key === ' ') st.selection.clear();
    else if (e.key === 'Delete' || e.key === 'Backspace') deleteSelection();
    else if (e.key === 'Tab') { /* stay in the sketch */ }
    else if (e.key === '?' || (e.code === 'Slash' && e.shiftKey)) toggleKeys();
    else if (/^[0-9.-]$/.test(e.key)) onNumberKey(e.key);
    else if (combo === 'shift+a' && st.tool === 'line' && st.draft) {
      if (st.draft.prev) { st.draft.arcMode = !st.draft.arcMode; updatePreview(); }
      else ctx.showToast('draw a segment first, then Shift+A for a tangent arc');
    }
    else if (KEYMAP[combo]) onToolButton(KEYMAP[combo]);
    else if (combo === 's') openQuick();
    else if (combo === 'n') viewNormal(true);
    else if (combo === 'f') fitSketchView();
    else if (st.tool === 'polygon' && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) { st.polySides = Math.max(3, Math.min(50, st.polySides + (e.key === 'ArrowUp' ? 1 : -1))); updatePreview(); }
    else handled = /^[a-z?/[\]]$/i.test(e.key); // swallow other viewer shortcuts while sketching
    if (handled) { e.preventDefault(); e.stopImmediatePropagation(); refreshUi(); }
  }, true);

  function onEscape() {
    if (!keysPanel.classList.contains('hidden')) { keysPanel.classList.add('hidden'); return; }
    if (!quick.classList.contains('hidden')) { quick.classList.add('hidden'); return; }
    if (st.tool === 'spline' && st.draft?.snaps.length >= 2) { commitDraft(); return; }
    if (st.draft) { st.draft = null; st.preview = null; return; }
    if (st.dimPlace || st.picks.length || st.offset || st.mirrorAxis) {
      cancelDimension();
      Object.assign(st, { offset: null, mirrorAxis: null });
      return;
    }
    if (st.tool !== 'select') { setTool('select'); return; }
    st.selection.clear();
  }

  function onNumberKey(ch) {
    if (st.tool === 'polygon' && /[0-9]/.test(ch)) {
      showValueBox(lastPointer.x, lastPointer.y, ch, 'sides', (txt) => {
        const n = Math.round(parseExpr(txt));
        if (n >= 3 && n <= 50) { st.polySides = n; updatePreview(); } else ctx.showToast('3 to 50 sides');
      }, { caretEnd: true });
    } else if (st.offset) {
      showValueBox(lastPointer.x, lastPointer.y, ch, 'offset', (txt) => {
        const v = parseExpr(txt);
        if (!Number.isFinite(v) || v === 0) return;
        commitOffset((Math.sign(st.offset?.d || 1) || 1) * v); // negative typed values flip the side
        refreshUi();
      }, { caretEnd: true });
    } else dimensionAsYouSketch(ch);
  }

  // ---------------------------------------------------------------------------
  // UI refresh
  // ---------------------------------------------------------------------------
  function refreshUi() {
    if (!isSketching()) return;
    markDirty();
    const sk = st.sketch;
    try {
      st.analysis = analyze(sk);
      st.entStatus = entityStatus(sk, st.analysis);
      st.ptStatus = pointStatus(sk, st.analysis);
      st.errors = constraintErrors(sk);
    } catch (err) { console.error(err); }
    st.errEnts = new Set(sk.constraints.filter(c => st.errors.has(c.id)).flatMap(c => [c.e, c.e1, c.e2]).filter(Boolean));
    refreshToolbar();
    // Card: status, compact counts, expandable details.
    const dof = $('.sk-dof'), a = st.analysis;
    const geo = sk.entities.filter(e => e.type !== 'text').length;
    dof.className = 'sk-dof';
    if (st.errors.size) { dof.classList.add('over'); dof.textContent = `Over defined · ${st.errors.size} conflicting constraint${st.errors.size === 1 ? '' : 's'}`; }
    else if (!geo) dof.textContent = 'Empty · pick a tool above, or press S at the cursor';
    else if (a?.dof === 0) { dof.classList.add('full'); dof.textContent = '✓ Fully defined'; }
    else { dof.classList.add('under'); dof.textContent = `Under defined · ${a?.dof ?? '?'} degree${a?.dof === 1 ? '' : 's'} of freedom`; }
    const count = (type) => sk.entities.filter(e => e.type === type).length;
    const nDims = sk.constraints.filter(c => DIMENSION_TYPES.has(c.type)).length;
    const parts = [['line', 'line'], ['arc', 'arc'], ['circle', 'circle'], ['spline', 'spline'], ['point', 'point'], ['text', 'note']]
      .map(([t, name]) => [count(t), name]).filter(([n]) => n).map(([n, name]) => `${n} ${name}${n === 1 ? '' : 's'}`);
    if (nDims) parts.push(`${nDims} dim${nDims === 1 ? '' : 's'}`);
    $('.sk-counts').textContent = parts.join(' · ') || 'nothing drawn yet';
    $('.sk-summary').innerHTML = summarizeSketch(sk).map(s => `<div class="sk-sum-row">${s.replace(/[<&]/g, ch => (ch === '<' ? '&lt;' : '&amp;'))}</div>`).join('');
    $('.sk-send').disabled = !sk.entities.length;
    $('.sk-grid-snap').checked = st.gridSnap;
  }

  function refreshToolbar() {
    const picks = st.tool === 'select' ? selectionPicks() : [];
    const apply = new Set(picks.length ? applicableTools(picks) : []);
    for (const b of document.querySelectorAll('.sk-toolbar .sk-tool, .sk-quick .sk-tool')) {
      const id = b.dataset.tool;
      b.classList.toggle('active', id === st.tool || (id === 'construction' && st.construction));
      // With a selection, light up what applies to it (and fade the rest).
      b.classList.toggle('suggest', apply.has(id) && (CONSTRAINT_TOOLS.has(id) || id === 'dimension'));
    }
    $('[data-tool="undo"]').disabled = !st.undo.length && !st.draft;
    $('[data-tool="redo"]').disabled = !st.redo.length;
    st.suggested = [...apply].filter(id => CONSTRAINT_TOOLS.has(id) || id === 'dimension');
  }

  function updateStatus() {
    const t = st.tool, d = st.draft;
    const c = st.cursor || st.rawCursor;
    let step = T[t].hint || '';
    const steps = T[t].steps;
    if (steps) {
      const i = Math.min(d?.snaps.length ?? 0, steps.length - 1);
      step = `Click the ${t === 'line' && d?.prev ? `next point${d.arcMode ? ' (tangent arc)' : ''} · Esc ends the chain` : steps[i]}${T[t].hint && !d ? ` · ${T[t].hint}` : ''}`;
    }
    if (t === 'mirror' && st.mirrorAxis) step = 'Click entities to mirror them · Esc when done';
    if (t === 'dimension' && st.dimPlace) step = 'Move to choose horizontal / vertical / aligned, then click to place';
    if (t === 'offset' && st.offset) step = `Offset ${fmt(st.offset.d)} mm · click, or type a distance`;
    if (CONSTRAINT_TOOLS.has(t) && st.picks.length) step = `${st.picks.length} picked · ${T[t].hint}`;
    if (st.lastCreated) step = 'Type a size now to dimension it, or keep drawing';
    if (t === 'select' && st.selection.size) {
      const picks = selectionPicks();
      const kinds = {};
      for (const p of picks) { const k = pType(p) || 'item'; kinds[k] = (kinds[k] || 0) + 1; }
      const nCons = [...st.selection].filter(s => s.startsWith('k:')).length;
      if (nCons) kinds.constraint = nCons;
      const what = Object.entries(kinds).map(([k, n]) => `${n} ${k}${n === 1 ? '' : 's'}`).join(', ');
      const sugg = (st.suggested || []).slice(0, 4).map(id => `<kbd>${T[id].key || '·'}</kbd> ${T[id].label.toLowerCase()}`).join('  ');
      step = `${what}${sugg ? ` · ${sugg}` : ''}`;
    }
    const xy = c ? `x ${c[0].toFixed(2)}  y ${c[1].toFixed(2)}` : '';
    const html = `<b>${T[t].label}${st.construction ? ' · construction' : ''}</b><span>${step}</span><code>${xy}</code>`;
    if (status._html !== html) { status.innerHTML = html; status._html = html; }
  }

  // ---------------------------------------------------------------------------
  // Rendering (2D overlay, re-projected every frame so orbiting keeps working).
  // Only redraws when something changed or the camera moved.
  // ---------------------------------------------------------------------------
  let dimLabels = [];
  let iconRects = [];
  let dirty = true, lastSig = '', rafId = 0;
  function scheduleDraw() {
    if (!rafId && isSketching()) rafId = requestAnimationFrame(draw);
  }
  function cancelDrawRaf() {
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
  }
  function markDirty() { dirty = true; scheduleDraw(); }
  for (const type of ['pointermove', 'pointerdown', 'pointerup', 'wheel']) viewportWrap.addEventListener(type, markDirty, true);
  controls.addEventListener?.('change', markDirty);
  window.addEventListener('resize', markDirty);

  function palette() {
    // Onshape: blue = under defined, black = fully defined, red = over defined.
    return ctx.state.theme === 'dark' ? {
      dark: true, under: '#7aa7ff', full: '#f5f5f4', over: '#ff6b74', hover: '#f3bf8e', sel: '#ffc107',
      dim: '#f5f5f4', driven: '#9aa3ab', fill: 'rgba(227,230,233,0.14)', ref: 'rgba(243,191,142,0.55)', refPt: '#f3bf8e',
      labelBg: 'rgba(24,24,22,0.86)', glyphBg: 'rgba(30,30,28,0.94)', iconBg: 'rgba(40,40,38,0.7)', iconInk: '#c9ced3', glyphLine: '#5b6168', grid: '226,232,240',
    } : {
      dark: false, under: '#0000ff', full: '#000000', over: '#bd3039', hover: '#f3bf8e', sel: '#ffc107',
      dim: '#000000', driven: '#8a9096', fill: 'rgba(227,230,233,0.72)', ref: 'rgba(150,95,40,0.55)', refPt: '#965f28',
      labelBg: 'rgba(255,255,255,0.88)', glyphBg: 'rgba(255,255,255,0.95)', iconBg: 'rgba(236,239,242,0.85)', iconInk: '#5f6b75', glyphLine: '#949ba0', grid: '15,23,42',
    };
  }

  function updateCursor() {
    const t = st.tool, h = st.hoverItem;
    canvas.style.cursor = st.drag && downInfo?.moved ? (st.drag.kind === 'box' ? 'crosshair' : 'grabbing')
      : t === 'select' ? (h?.kind === 'point' || h?.kind === 'entity' ? 'move' : h ? 'pointer' : 'default')
        : PICK_TOOLS.has(t) && h ? 'pointer' : 'crosshair';
  }

  function draw() {
    cancelDrawRaf();
    if (!isSketching()) return;
    const { rec } = st.sketchCtx;
    rec.mesh.updateMatrixWorld(true);
    const cam = ctx.getCamera();
    const w = viewportWrap.clientWidth, h = viewportWrap.clientHeight;
    const sig = `${cam.matrixWorld.elements}|${cam.projectionMatrix.elements}|${rec.mesh.matrixWorld.elements}|${w}x${h}|${ctx.state.theme}`;
    if (!dirty && sig === lastSig) return;
    dirty = false; lastSig = sig;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (overlay.width !== Math.round(w * dpr) || overlay.height !== Math.round(h * dpr)) {
      overlay.width = Math.round(w * dpr); overlay.height = Math.round(h * dpr);
      overlay.style.width = `${w}px`; overlay.style.height = `${h}px`;
    }
    const g = octx;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    const sk = st.sketch;
    const C = palette();
    const S = toScreen;
    drawGrid(g, C);

    // Closed regions get Onshape's light fill.
    try {
      const loops = closedLoops(sk);
      if (loops.length) {
        g.beginPath();
        for (const loop of loops) loop.forEach((p, i) => { const s = S(...p); if (i) g.lineTo(...s); else g.moveTo(...s); });
        g.fillStyle = C.fill;
        g.fill('evenodd');
      }
    } catch { /* degenerate loop */ }

    // Face outline (reference edges); hovered / selected edges highlighted.
    if (st.showNeighbors && st.neighborSegs.length) {
      g.save();
      g.lineWidth = 1;
      g.strokeStyle = C.dark ? 'rgba(45,212,191,0.42)' : 'rgba(13,105,96,0.38)';
      g.setLineDash([4, 4]);
      g.beginPath();
      for (const [a, b] of st.neighborSegs) { g.moveTo(...S(...a)); g.lineTo(...S(...b)); }
      g.stroke();
      g.setLineDash([]);
      for (const cp of st.neighborPts) {
        const sc = S(...cp);
        g.beginPath(); g.moveTo(sc[0] - 4, sc[1]); g.lineTo(sc[0] + 4, sc[1]); g.moveTo(sc[0], sc[1] - 4); g.lineTo(sc[0], sc[1] + 4); g.stroke();
      }
      g.restore();
    }
    g.lineWidth = 1.2; g.strokeStyle = C.ref;
    g.beginPath();
    for (const [a, b] of st.sketchCtx.refSegs) { g.moveTo(...S(...a)); g.lineTo(...S(...b)); }
    g.stroke();
    refEdges().forEach((cv, i) => {
      const sel = st.selection.has(`ref:${i}`);
      if (!sel && !(st.hoverItem?.kind === 'ref' && st.hoverItem.index === i)) return;
      stroke(g, S, curvePolyline(cv), sel ? C.sel : C.hover, 3);
    });

    // Hole centers of the face (small +), and hovered / selected face points.
    g.strokeStyle = C.ref; g.lineWidth = 1;
    const showCenters = st.tool === 'dimension' || CONSTRAINT_TOOLS.has(st.tool);
    const hovRef = st.hoverItem?.kind === 'ref' ? refEdges()[st.hoverItem.index] : null;
    for (const r of refPts()) {
      if (r.kind !== 'center' || !(showCenters || (hovRef && hovRef.c === r.pos))) continue;
      const c = S(...r.pos);
      g.beginPath(); g.moveTo(c[0] - 4, c[1]); g.lineTo(c[0] + 4, c[1]); g.moveTo(c[0], c[1] - 4); g.lineTo(c[0], c[1] + 4); g.stroke();
    }
    for (const r of refPts()) {
      const sel = st.selection.has(`rp:${r.pos[0]},${r.pos[1]}`), hov = st.hoverItem?.kind === 'refpt' && st.hoverItem.pos === r.pos;
      if (!sel && !hov) continue;
      const c = S(...r.pos);
      g.fillStyle = sel ? C.sel : C.hover;
      g.beginPath(); g.arc(c[0], c[1], 4.5, 0, TAU); g.fill();
    }

    const o = S(0, 0), mpp = mmPerPx();
    axisArrow(g, o, S(12 * mpp, 0), '#dc2626', 'x');
    axisArrow(g, o, S(0, 12 * mpp), '#16a34a', 'y');

    // Window select (Onshape colours: blue = inside, yellow = crossing)
    if (st.drag?.kind === 'box') {
      const a = S(...st.drag.from), b = S(...st.drag.to);
      const inside = b[0] >= a[0];
      g.fillStyle = inside ? 'rgba(208,220,239,0.45)' : 'rgba(255,243,207,0.55)';
      g.strokeStyle = inside ? '#789ad1' : '#ffdc74';
      g.lineWidth = 1;
      g.setLineDash(inside ? [] : [5, 3]);
      const r = [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1])];
      g.fillRect(...r); g.strokeRect(...r);
      g.setLineDash([]);
    }

    // Entities directly hovered, or via a hovered constraint icon / dimension.
    const hot = new Set();
    const hi = st.hoverItem;
    if (hi?.kind === 'entity') hot.add(hi.id);
    if (hi?.kind === 'icon' || hi?.kind === 'dim') { const c = sk.constraints.find(k => k.id === hi.id); for (const k of ['e', 'e1', 'e2']) if (c?.[k]) hot.add(c[k]); }
    if (st.offset) for (const c of st.offset.chain) hot.add(c.id);
    for (const e of sk.entities) {
      if (e.type === 'text') continue;
      const isHot = st.selection.has(e.id) || hot.has(e.id);
      const col = st.selection.has(e.id) ? C.sel : hot.has(e.id) ? C.hover : st.errEnts.has(e.id) ? C.over : st.entStatus.get(e.id) === 'full' ? C.full : C.under;
      drawEntity(g, sk, e, col, isHot ? 3 : 1.8);
    }

    // Live preview (same builder as the commit) and pending offset.
    const pv = st.preview;
    g.setLineDash([6, 4]);
    if (pv?.rubber) stroke(g, S, pv.rubber, C.under, 1.5);
    for (const e of pv?.ents || []) drawEntity(g, pv.sk, e, C.under, 1.6);
    if (st.offset?.d) {
      try {
        const clone = JSON.parse(JSON.stringify(sk));
        for (const e of offsetChain(clone, chainIn(clone), st.offset.d)) drawEntity(g, clone, e, C.under, 1.6);
      } catch { /* preview only */ }
    }
    g.setLineDash([]);
    // Constraint preview while hovering a toolbar button (Dune 3D style).
    if (st.ghost) {
      g.setLineDash([5, 3]);
      for (const e of st.ghost.entities) if (e.type !== 'text') drawEntity(g, st.ghost, e, C.hover, 2.2);
      g.setLineDash([]);
    }
    if (pv?.label && st.cursor) { const s = S(...st.cursor); pill(g, s[0] + 30, s[1] - 16, pv.label, { bg: 'rgba(15,23,42,0.85)', fg: '#fff' }); }

    drawConstraintIcons(g, S, C, hot);

    dimLabels = [];
    for (const c of sk.constraints) if (DIMENSION_TYPES.has(c.type)) drawDimension(g, c, C);
    if (st.dimPlace && st.rawCursor) {
      const spec = dimSpecAt(st.dimPlace, st.rawCursor);
      if (spec) { spec.id = '_preview'; if (spec.type !== 'angle') spec.value = measure(sk, spec); drawDimension(g, spec, C, true); }
    }

    for (const e of sk.entities) if (e.type === 'text') drawNote(g, e, C, hot);
    // Fastener / bearing fit tag badges
    for (const e of sk.entities) {
      if (!e.tag || e.type === 'text') continue;
      let at = null;
      if (e.type === 'circle') { const c = P(e.c); if (c) at = [c.x + e.r * Math.SQRT1_2, c.y - e.r * Math.SQRT1_2]; }
      else if (e.type === 'point') { const p = P(e.p); if (p) at = [p.x, p.y]; }
      else if (e.type === 'line') { const a = P(e.p1), b = P(e.p2); if (a && b) at = [(a.x + b.x) / 2, (a.y + b.y) / 2]; }
      else if (e.type === 'arc') { const c = P(e.c); if (c) at = [c.x, c.y]; }
      if (at) {
        const s = S(...at);
        pill(g, s[0] + 18, s[1] + 14, e.tag, {
          bg: C.dark ? 'rgba(13,105,96,0.88)' : 'rgba(13,105,96,0.9)',
          fg: '#fff',
          font: `600 9.5px ${MONO}`,
          h: 14,
          pad: 6,
        });
      }
    }

    // Points (origin last, on top)
    for (const p of sk.points) {
      if (p.note) continue;
      const s = S(p.x, p.y);
      const isSel = st.selection.has(`pt:${p.id}`), isHov = hi?.kind === 'point' && hi.id === p.id;
      const isOrigin = p.id === ORIGIN_ID;
      g.fillStyle = isSel ? C.sel : isHov ? C.hover : isOrigin ? '#c2410c' : p.ref ? C.refPt : st.ptStatus.get(p.id) === 'full' ? C.full : C.under;
      g.beginPath(); g.arc(s[0], s[1], isSel || isHov ? 4.5 : isOrigin ? 3.6 : 2.6, 0, TAU); g.fill();
    }

    drawInference(g, S, C);
    updateStatus();
    updateCursor();
    const top = toolbar.offsetTop + toolbar.offsetHeight + 10;
    if (sideCard._top !== top) { sideCard.style.top = `${top}px`; sideCard._top = top; }
  }

  function stroke(g, S, pts, color, width) {
    g.strokeStyle = color; g.lineWidth = width;
    g.beginPath();
    pts.forEach((p, i) => { const s = S(...p); if (i) g.lineTo(...s); else g.moveTo(...s); });
    g.stroke();
  }
  function drawEntity(g, sk, e, color, width) {
    g.save();
    if (e.construction) g.setLineDash([7, 5]);
    if (e.type === 'point') {
      const p = getPoint(sk, e.p), s = toScreen(p.x, p.y);
      g.fillStyle = color;
      g.beginPath(); g.arc(s[0], s[1], 3.8, 0, TAU); g.fill();
    } else stroke(g, toScreen, entityPolyline(sk, e, 128), color, width);
    g.restore();
  }
  function drawNote(g, e, C, hot) {
    const s = toScreen(P(e.p).x, P(e.p).y);
    g.font = '600 13px Inter, system-ui, sans-serif';
    e._w = g.measureText(e.text).width;
    const sel = st.selection.has(e.id) || hot.has(e.id);
    pill(g, s[0] + 13 + e._w / 2, s[1], e.text, { bg: 'rgba(253,230,138,0.95)', fg: '#1b1a17', border: sel ? C.sel : 'rgba(146,64,14,0.6)', font: '600 13px Inter, system-ui, sans-serif', h: 22, pad: 14 });
    g.fillStyle = 'rgba(146,64,14,0.9)';
    g.beginPath(); g.arc(s[0], s[1], 3, 0, TAU); g.fill();
  }

  function drawInference(g, S, C) {
    const sn = st.snap;
    if (!sn || st.tool === 'select' || PICK_TOOLS.has(st.tool)) return;
    const s = S(...sn.pos);
    g.strokeStyle = C.hover; g.lineWidth = 1.8;
    g.beginPath();
    if (sn.kind === 'point' || sn.kind === 'ref' || sn.kind === 'center') g.arc(s[0], s[1], 6.5, 0, TAU);
    else if (sn.kind === 'mid') { g.moveTo(s[0] - 6, s[1] + 5); g.lineTo(s[0], s[1] - 6); g.lineTo(s[0] + 6, s[1] + 5); g.closePath(); }
    else if (sn.kind === 'on') { g.moveTo(s[0] - 5, s[1] - 5); g.lineTo(s[0] + 5, s[1] + 5); g.moveTo(s[0] + 5, s[1] - 5); g.lineTo(s[0] - 5, s[1] + 5); }
    g.stroke();
    // Inference icons next to the cursor
    if (sn.kind === 'tangent') { g.beginPath(); g.arc(s[0], s[1], 5, 0, TAU); g.stroke(); }
    const PAR = { parallel: '∥', perpendicular: '⊥', tangent: 'T' };
    const tags = [{ point: '◉', ref: '◉', center: '◎', mid: 'M', on: '◦', tangent: 'T' }[sn.kind], sn.hv?.toUpperCase(), sn.par && PAR[sn.par.type],
      sn.align?.vFixed && 'V', sn.align?.hFixed && 'H'].filter(Boolean);
    tags.forEach((tag, i) => pill(g, s[0] + 15 + i * 14, s[1] + 15, tag, { bg: C.iconBg, fg: C.iconInk, font: `600 9.5px ${MONO}`, h: 13, pad: 4, min: 13 }));
    if (sn.align) {
      g.setLineDash([2, 4]);
      for (const from of [sn.align.from, sn.align.fromY]) if (from) stroke(g, S, [from, sn.pos], C.hover, 1);
      g.setLineDash([]);
    }
    if (sn.par && E(sn.par.id)) stroke(g, S, entityPolyline(st.sketch, E(sn.par.id), 48), C.hover, 3);
    if (sn.kind === 'tangent' && sn.curve) stroke(g, S, curvePolyline(sn.curve, 96), C.hover, 2.5);
  }

  function axisArrow(g, o, t, color, label) {
    const [ux, uy] = unit([t[0] - o[0], t[1] - o[1]]);
    const end = [o[0] + ux * 26, o[1] + uy * 26];
    g.strokeStyle = color; g.fillStyle = color; g.lineWidth = 1.4;
    g.beginPath(); g.moveTo(o[0] + ux * 6, o[1] + uy * 6); g.lineTo(...end); g.stroke();
    arrowHead(g, [end[0] + ux * 6, end[1] + uy * 6], [ux, uy]);
    g.font = `700 10px ${MONO}`; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText(label, end[0] + ux * 14, end[1] + uy * 14);
  }

  // Rounded text label (dimension values, previews, constraint glyphs, notes).
  function pill(g, x, y, text, { bg, fg, border = null, font = `600 11px ${MONO}`, h = 18, pad = 10, min = 0 } = {}) {
    g.font = font;
    const w = Math.max(min, g.measureText(text).width + pad);
    g.beginPath();
    g.roundRect(x - w / 2, y - h / 2, w, h, Math.min(4, h / 4));
    g.fillStyle = bg; g.fill();
    if (border) { g.strokeStyle = border; g.lineWidth = 1; g.stroke(); }
    g.fillStyle = fg; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText(text, x, y + 0.5);
    return w;
  }

  function drawGrid(g, C) {
    const w = viewportWrap.clientWidth, h = viewportWrap.clientHeight;
    const rect = canvas.getBoundingClientRect();
    const corners = [[0, 0], [w, 0], [0, h], [w, h]].map(([x, y]) => toSketch(rect.left + x, rect.top + y)).filter(Boolean);
    if (corners.length < 4) return;
    const xs = corners.map(c => c[0]), ys = corners.map(c => c[1]);
    const [minX, maxX, minY, maxY] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    const step = niceStep(mmPerPx(), 22);
    if ((maxX - minX) / step > 400 || (maxY - minY) / step > 400) return;
    for (const [s, alpha] of [[step, C.dark ? 0.05 : 0.06], [step * 5, C.dark ? 0.11 : 0.12]]) {
      g.beginPath();
      for (let x = Math.ceil(minX / s) * s; x <= maxX; x += s) { g.moveTo(...toScreen(x, minY)); g.lineTo(...toScreen(x, maxY)); }
      for (let y = Math.ceil(minY / s) * s; y <= maxY; y += s) { g.moveTo(...toScreen(minX, y)); g.lineTo(...toScreen(maxX, y)); }
      g.strokeStyle = `rgba(${C.grid},${alpha})`; g.lineWidth = 1;
      g.stroke();
    }
    g.font = `10px ${MONO}`; g.textAlign = 'right'; g.textBaseline = 'bottom';
    g.fillStyle = `rgba(${C.grid},0.55)`;
    g.fillText(`grid ${step} mm${st.gridSnap ? ' · snap' : ''}`, w - 12, h - 10);
  }

  const GLYPH = { h: 'H', v: 'V', parallel: '∥', perpendicular: '⊥', equal: '=', fix: '⚓', midpoint: 'M', pointOn: '◦', tangent: 'T', symmetric: '⇹', collinear: '≡' };
  function constraintAnchors(c) {
    if (c.p && ['fix', 'pointOn', 'midpoint'].includes(c.type)) return [pos(c.p)];
    if (c.a && c.b) return [pos(c.a), pos(c.b)];
    return [c.e, c.e1, c.e2].map(E).filter(Boolean).map(e => {
      if (e.type === 'circle') { const cc = P(e.c); return [cc.x + e.r * Math.SQRT1_2, cc.y + e.r * Math.SQRT1_2]; }
      const pl = entityPolyline(st.sketch, e, 32);
      return e.type === 'line' ? [(pl[0][0] + pl[1][0]) / 2, (pl[0][1] + pl[1][1]) / 2] : pl[Math.floor(pl.length / 2)];
    });
  }
  // Constraint icons on hover / selection (all with Shift or the toggle).
  // Constraint icons, Onshape style: quiet grey glyphs next to the geometry,
  // only for what you hover or select (all of them with Shift in select mode or
  // the Constraints checkbox), never while drawing. Conflicts always show, red.
  function drawConstraintIcons(g, S, C, hot) {
    iconRects = [];
    const picking = st.tool === 'select' || PICK_TOOLS.has(st.tool);
    const all = st.showConstraints || (st.tool === 'select' && st.shiftPeek);
    const focus = new Set([...(picking ? hot : []), ...[...st.selection].map(s => s.replace(/^pt:/, ''))]);
    const slots = new Map();
    for (const c of st.sketch.constraints) {
      const text = GLYPH[c.type];
      if (!text) continue;
      const selected = st.selection.has(`k:${c.id}`), hovered = st.hoverItem?.kind === 'icon' && st.hoverItem.id === c.id, bad = st.errors.has(c.id);
      const touches = [c.e, c.e1, c.e2, c.p, c.a, c.b].some(id => id && focus.has(id));
      // point-on-curve markers are noise unless asked for (Onshape hides coincidents too)
      const quiet = (c.type === 'pointOn' || c.type === 'midpoint') && !all && !selected && !bad;
      if (!(all || selected || hovered || bad || (touches && !quiet))) continue;
      let anchors;
      try { anchors = constraintAnchors(c); } catch { continue; }
      for (const an of anchors) {
        const s = S(...an);
        const key = `${Math.round(s[0] / 12)},${Math.round(s[1] / 12)}`;
        const n = slots.get(key) || 0; slots.set(key, n + 1);
        const x = s[0] + 11 + n * 14, y = s[1] - 11;
        const ring = selected ? C.sel : hovered ? C.hover : bad ? C.over : null;
        pill(g, x, y, text, { bg: ring ? C.glyphBg : C.iconBg, fg: bad ? C.over : C.iconInk, border: ring, font: `600 9.5px ${MONO}`, h: 13, pad: 4, min: 13 });
        iconRects.push({ id: c.id, x, y });
      }
    }
  }

  // ---- Dimensions -----------------------------------------------------------
  function arrowHead(g, tip, dir) {
    const [ux, uy] = unit(dir);
    g.beginPath();
    g.moveTo(...tip);
    g.lineTo(tip[0] - ux * 8 - uy * 3, tip[1] - uy * 8 + ux * 3);
    g.lineTo(tip[0] - ux * 8 + uy * 3, tip[1] - uy * 8 - ux * 3);
    g.closePath(); g.fill();
  }
  const seg = (g, a, b) => { g.beginPath(); g.moveTo(...a); g.lineTo(...b); g.stroke(); };

  function angleGeometry(c) {
    const l1 = E(c.e1), l2 = E(c.e2);
    if (!l1 || !l2) return null;
    const A = pos(l1.p1), d1 = [P(l1.p2).x - A[0], P(l1.p2).y - A[1]];
    const Cc = pos(l2.p1), d2 = [P(l2.p2).x - Cc[0], P(l2.p2).y - Cc[1]];
    const den = d1[0] * d2[1] - d1[1] * d2[0];
    if (Math.abs(den) < 1e-12) return null;
    const t = ((Cc[0] - A[0]) * d2[1] - (Cc[1] - A[1]) * d2[0]) / den;
    const X = [A[0] + t * d1[0], A[1] + t * d1[1]];
    const L = c.label || [X[0] + (d1[0] + d2[0]) * 0.3, X[1] + (d1[1] + d2[1]) * 0.3];
    const la = Math.atan2(L[1] - X[1], L[0] - X[0]);
    // For each line pick the ray on the label's side.
    const ray = (d) => { const a = Math.atan2(d[1], d[0]); return Math.abs(Math.atan2(Math.sin(a - la), Math.cos(a - la))) <= Math.PI / 2 ? a : a + Math.PI; };
    const r1 = ray(d1), r2 = ray(d2);
    return { X, L, r1, sweep: Math.atan2(Math.sin(r2 - r1), Math.cos(r2 - r1)), R: Math.max(Math.hypot(L[0] - X[0], L[1] - X[1]), 1e-6) };
  }

  // Linear dimensions as (a, b, measuring direction u).
  function linearParts(c) {
    if (c.type === 'length' || c.type === 'dist') {
      const [ia, ib] = c.type === 'length' ? [E(c.e)?.p1, E(c.e)?.p2] : [c.a, c.b];
      if (!P(ia) || !P(ib)) return null;
      const a = pos(ia), b = pos(ib);
      return { a, b, u: unit([b[0] - a[0], b[1] - a[1]]) };
    }
    if (c.type === 'dx' || c.type === 'dy') return P(c.a) && P(c.b) ? { a: pos(c.a), b: pos(c.b), u: c.type === 'dx' ? [1, 0] : [0, 1] } : null;
    if (c.type === 'pointLine') {
      const e = E(c.e);
      if (!e || !P(c.p)) return null;
      const A = pos(e.p1), dir = unit([P(e.p2).x - A[0], P(e.p2).y - A[1]]), p = pos(c.p);
      const t = (p[0] - A[0]) * dir[0] + (p[1] - A[1]) * dir[1];
      return { a: [A[0] + dir[0] * t, A[1] + dir[1] * t], b: p, u: [-dir[1], dir[0]] };
    }
    return null;
  }

  function drawDimension(g, c, C, preview = false) {
    const S = toScreen;
    const isSel = st.selection.has(`k:${c.id}`), isHov = st.hoverItem?.kind === 'dim' && st.hoverItem.id === c.id;
    const col = isSel ? '#d9a566' : isHov ? '#d9bfa0' : st.errors.has(c.id) ? C.over : c.driven ? C.driven : C.dim;
    g.strokeStyle = col; g.fillStyle = col; g.lineWidth = 1;
    const val = { angle: `${fmt(c.value)}°`, diameter: `Ø${fmt(c.value)}`, radius: `R${fmt(c.value)}` }[c.type] ?? fmt(c.value);
    const k = 20 * mmPerPx();
    let textAt;
    const lin = linearParts(c);
    if (lin) {
      // Dimension line through the label, parallel to u; extension lines from a and b.
      const { a, b, u } = lin, n = [-u[1], u[0]];
      const L = c.label || [(a[0] + b[0]) / 2 + n[0] * k, (a[1] + b[1]) / 2 + n[1] * k];
      const proj = (p) => { const s = (L[0] - p[0]) * n[0] + (L[1] - p[1]) * n[1]; return [p[0] + n[0] * s, p[1] + n[1] * s]; };
      const sa = S(...a), sb = S(...b), A2 = S(...proj(a)), B2 = S(...proj(b)), sL = S(...L);
      for (const [p, q2] of [[sa, A2], [sb, B2]]) {
        const [ux, uy] = unit([q2[0] - p[0], q2[1] - p[1]]);
        if (Math.hypot(q2[0] - p[0], q2[1] - p[1]) > 1) seg(g, [p[0] + ux * 3, p[1] + uy * 3], [q2[0] + ux * 5, q2[1] + uy * 5]);
      }
      seg(g, A2, B2);
      arrowHead(g, B2, [B2[0] - A2[0], B2[1] - A2[1]]); arrowHead(g, A2, [A2[0] - B2[0], A2[1] - B2[1]]);
      const t = (sL[0] - A2[0]) * (B2[0] - A2[0]) + (sL[1] - A2[1]) * (B2[1] - A2[1]), len2 = (B2[0] - A2[0]) ** 2 + (B2[1] - A2[1]) ** 2;
      if (t < 0 || t > len2) seg(g, t < 0 ? A2 : B2, sL); // label outside: extend the line to it
      textAt = sL;
    } else if (c.type === 'diameter' || c.type === 'radius') {
      const e = E(c.e);
      if (!e) return;
      const cc = pos(e.c), r = radiusOf(st.sketch, e);
      const L = c.label || [cc[0] + (r + k) * Math.SQRT1_2, cc[1] + (r + k) * Math.SQRT1_2];
      const u = unit([L[0] - cc[0], L[1] - cc[1]]);
      const sFar = S(cc[0] + u[0] * r, cc[1] + u[1] * r), sC = S(...cc), sL = S(...L);
      const from = c.type === 'diameter' ? S(cc[0] - u[0] * r, cc[1] - u[1] * r) : sC;
      seg(g, from, sFar);
      if (c.type === 'diameter') arrowHead(g, from, [from[0] - sFar[0], from[1] - sFar[1]]);
      arrowHead(g, sFar, [sFar[0] - sC[0], sFar[1] - sC[1]]);
      if (Math.hypot(L[0] - cc[0], L[1] - cc[1]) > r) seg(g, sFar, sL);
      textAt = sL;
    } else if (c.type === 'angle') {
      const geo = angleGeometry(c);
      if (!geo) return;
      const { X, r1, sweep, R } = geo;
      const arc = [];
      for (let i = 0; i <= 32; i++) { const a = r1 + (sweep * i) / 32; arc.push([X[0] + R * Math.cos(a), X[1] + R * Math.sin(a)]); }
      stroke(g, S, arc, col, 1);
      g.setLineDash([2, 3]); seg(g, S(...X), S(...arc[0])); seg(g, S(...X), S(...arc[32])); g.setLineDash([]);
      textAt = S(...geo.L);
    } else return;
    const w = pill(g, textAt[0], textAt[1], c.driven ? `(${val})` : val, { bg: C.labelBg, fg: col, border: isSel || isHov ? col : null, font: `600 12px ${MONO}`, pad: 8 });
    if (!preview) dimLabels.push({ id: c.id, sx: textAt[0], sy: textAt[1], w });
  }

  // ---------------------------------------------------------------------------
  // Send to agent
  // ---------------------------------------------------------------------------
  function sketchPromptText(sk, rec, note, saved) {
    if (!sk || !rec) return '';
    const f = sk.frame;
    const v3 = (a) => `[${a.map(x => Math.round(x * 1000) / 1000).join(', ')}]`;
    let a = null;
    try { a = analyze(sk); } catch { a = null; }
    const dims = sk.constraints.filter(c => DIMENSION_TYPES.has(c.type)).length;
    return [
      `Sketch "${sk.name}" on a flat face of \`${rec.meta.name}\`${rec.meta.source ? ` (src: \`${rec.meta.source}\`)` : ''}${note ? `: ${note}` : ''}`,
      saved && `  files: \`${saved.json}\` (full geometry + constraints), \`${saved.svg}\`, \`${saved.png}\` (screenshot)`,
      saved?.guide && `  how to read and build it: \`${saved.guide}\``,
      `  plane (part mesh frame, mm): point(x, y) = ${v3(f.origin)} + x·${v3(f.u)} + y·${v3(f.v)}; face normal ${v3(f.normal)}`,
      a && `  status: ${a.dof === 0 ? 'fully defined' : `under defined (${a.dof} DOF free)`}`,
      ...summarizeSketch(sk).map(s => `  - ${s}`),
      dims && `  - dimensions: ${dims} (see JSON)`,
    ].filter(Boolean).join('\n');
  }

  function compositePng() {
    ctx.renderNow();
    markDirty(); draw(); // make sure the overlay is current
    const src = ctx.renderer.domElement;
    const k = Math.min(1, 1600 / src.width);
    const out = document.createElement('canvas');
    out.width = Math.round(src.width * k); out.height = Math.round(src.height * k);
    const g = out.getContext('2d');
    g.fillStyle = ctx.state.theme === 'dark' ? '#151513' : '#f4f2ed';
    g.fillRect(0, 0, out.width, out.height);
    g.drawImage(src, 0, 0, out.width, out.height);
    g.drawImage(overlay, 0, 0, out.width, out.height);
    return out.toDataURL('image/png');
  }

  function scheduleDiskAutoSave() {
    clearTimeout(st.autoSaveTimer);
    if (!isSketching() || !st.sketch?.entities?.length) return;
    st.autoSaveTimer = setTimeout(() => {
      st.autoSaveTimer = 0;
      if (isSketching() && st.diskDirty && st.sketch?.entities?.length) {
        saveSketchToDisk({ quiet: true });
      }
    }, 15000);
  }

  async function saveSketchToDisk({ quiet = false, sketch = null, rec = null, refSegs = null } = {}) {
    const sk = sketch || st.sketch;
    const targetRec = rec || st.sketchCtx?.rec;
    if (!sk || !targetRec) return null;
    if (!sk.entities.length) {
      if (!quiet) ctx.showToast('draw something first');
      return null;
    }
    if (!sketch) {
      sk.name = $('.sk-name').value.trim() || sk.name;
      sk.note = $('.sk-note').value.trim();
    }
    const meta = {
      model: modelLabel(),
      part: targetRec.meta.name,
      partFile: targetRec.meta.file || null,
      source: targetRec.meta.source || null,
      note: sk.note || null,
      savedAt: new Date().toISOString(),
    };
    const json = exportSketch(sk, meta);
    const svg = sketchToSvg(sk, { refSegments: refSegs ?? st.sketchCtx?.refSegs ?? [] });
    let saved = null;
    try {
      const resp = await projectFetch('/api/sketches', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: sk.name, part: targetRec.meta.name, json, svg }),
      });
      if (resp.ok) {
        saved = await resp.json();
        sk.savedPath = saved?.json || null;
        if (sk === st.sketch) st.diskDirty = false;
        putPartSketch(targetRec, sk);
        if (!quiet) ctx.showToast(`saved to disk → ${saved.json}`);
      } else if (!quiet) {
        ctx.showToast(`could not save sketch to disk (${resp.status})`);
      }
    } catch (err) {
      if (!quiet) ctx.showToast(`could not save sketch to disk: ${err.message}`);
    }
    return saved;
  }

  async function sendToAgent() {
    if (!isSketching()) return;
    const sk = st.sketch;
    const rec = st.sketchCtx.rec;
    if (!sk.entities.length) { ctx.showToast('draw something first'); return; }
    sk.name = $('.sk-name').value.trim() || sk.name;
    sk.note = $('.sk-note').value.trim();
    const meta = { model: modelLabel(), part: rec.meta.name, partFile: rec.meta.file || null, source: rec.meta.source || null, note: sk.note || null, createdAt: new Date().toISOString() };
    const json = exportSketch(sk, meta);
    const svg = sketchToSvg(sk, { refSegments: st.sketchCtx.refSegs });
    let png = null;
    try { png = compositePng(); } catch { png = null; }
    let saved = null;
    try {
      const resp = await projectFetch('/api/sketches', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: sk.name, part: rec.meta.name, json, svg, png }),
      });
      if (resp.ok) saved = await resp.json();
      else ctx.showToast(`could not save sketch files (${resp.status}); queued the text only`);
    } catch (err) {
      ctx.showToast(`could not save sketch files: ${err.message}`);
    }
    sk.sentPath = saved?.json || null;
    st.diskDirty = false;
    putPartSketch(rec, sk);
    ctx.addSketchRequest({
      partId: rec.id, partName: rec.meta.name, group: rec.meta.group, source: rec.meta.source || null,
      note: sk.note || `Use sketch "${sk.name}"`, sketchName: sk.name, files: saved,
      promptText: sketchPromptText(sk, rec, sk.note, saved),
    });
    ctx.showToast(saved ? `sketch saved → ${saved.json} · added to Requests` : 'sketch added to Requests');
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------
  return {
    toggle, enterPartView, exitPartView, startSketch, finishSketch, isPartView, isSketching,
    toggleNeighbors, projectNeighborEdges, exportDxf: downloadDxf, saveSketchToDisk,
    getPartId: () => st.partId,
    partBox: () => { const r = partRec(); return r ? partWorldBox(r) : null; },
    onPartsChanged() {
      if (st.partId == null || ctx.state.parts.has(st.partId)) return;
      if (isSketching()) finishSketch(true);
      clearTimeout(st.autoSaveTimer); st.autoSaveTimer = 0;
      restoreNeighborVisuals();
      st.partId = null; st.snapshot = null;
      clearFaceHighlights();
      modeBar.classList.add('hidden'); partPanel.classList.add('hidden');
      document.body.classList.remove('part-view');
      ctx.onPartView?.(false);
    },
    // Testing hooks
    _state: st,
    _solve: () => solve(st.sketch),
    _refresh: () => refreshUi(),
    _client: (x, y) => { const s = toScreen(x, y), r = viewportWrap.getBoundingClientRect(); return [r.left + s[0], r.top + s[1]]; },
  };
}

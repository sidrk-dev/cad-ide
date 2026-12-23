// Flat pattern view for sheet-metal parts: outline, holes, bend lines and shop findings.
// The render functions are pure (string in, string out) so they can be tested in Node.
// Every value comes from project files: text goes through escapeHtml, numbers through num().

const DEFAULT_WIDTH_PX = 640;
const MAX_HEIGHT_PX = 460;
const MARGIN = { left: 66, right: 44, top: 32, bottom: 40 };

const BEND_STYLES = {
  up: { cls: 'flat-bend-up', dash: '9 4', label: 'up', arrow: '▲' },
  down: { cls: 'flat-bend-down', dash: '12 4 2 4', label: 'down', arrow: '▼' },
  unknown: { cls: 'flat-bend-unknown', dash: '2 4', label: 'direction not given', arrow: '?' },
};

const SEVERITY = {
  fail: { cls: 'is-fail', label: 'Fails' },
  warn: { cls: 'is-warn', label: 'Warning' },
  info: { cls: 'is-info', label: 'Note' },
};

// Characters that cannot be seen, or that turn the reading direction, could make a text say something else
// than it seems to. They are written as their codes.
const UNSEEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u034F\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]/g;

export function escapeHtml(value) {
  return String(value ?? '').replace(UNSEEN, (c) => `[U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}]`).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

export function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Shortest plain form of a number, or "not given". Never coerces text. */
export function formatNumber(value, digits = 3) {
  const n = num(value);
  if (n === null) return 'not given';
  return String(Number(n.toFixed(digits)) || 0);
}

export function formatQuantity(value, unit, digits = 3) {
  const text = formatNumber(value, digits);
  return num(value) === null || !unit ? text : `${text} ${unit}`;
}

/**
 * The IDE gives Tab, letters and arrows a meaning for the 3D view on window. Keep the keys that
 * move through and press controls, and everything typed in a dialog, inside this panel.
 */
export function keepKeysLocal(root) {
  const keys = new Set(['Tab', 'Enter', ' ', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']);
  const onKeydown = (event) => {
    if (keys.has(event.key) || event.target.closest?.('dialog')) event.stopPropagation();
  };
  root.addEventListener('keydown', onKeydown);
  return () => root.removeEventListener('keydown', onKeydown);
}

function point(p) {
  if (!Array.isArray(p)) return null;
  const x = num(p[0]);
  const y = num(p[1]);
  return x === null || y === null ? null : [x, y];
}

function polygon(points) {
  if (!Array.isArray(points) || points.length < 3) return null;
  const out = points.map(point);
  return out.every(Boolean) ? out : null;
}

const list = (value) => (Array.isArray(value) ? value.filter((v) => v && typeof v === 'object') : []);
const severityOf = (finding) => (Object.hasOwn(SEVERITY, finding?.severity) ? SEVERITY[finding.severity] : SEVERITY.warn);
const bendStyle = (bend) => (bend.up === true ? BEND_STYLES.up : bend.up === false ? BEND_STYLES.down : BEND_STYLES.unknown);
const findingTag = (i) => String.fromCharCode(65 + (i % 26)) + (i >= 26 ? Math.floor(i / 26) : '');

function noteHtml(title, reason) {
  return `<div class="design-note is-warn" role="status"><strong>${escapeHtml(title)}</strong><span>${escapeHtml(reason)}</span></div>`;
}

/** Flat pattern as an SVG string, or a plain message when there is nothing to draw. */
export function renderFlatSvg(sheet, findings = [], { widthPx = DEFAULT_WIDTH_PX, maxHeightPx = MAX_HEIGHT_PX } = {}) {
  if (!sheet) return noteHtml('No flat view', 'This part has no flat pattern.');
  if (sheet.unfoldable === false) {
    return noteHtml('This part cannot be unfolded', sheet.reason || 'No reason was given.');
  }
  const outline = polygon(sheet.flat?.outline);
  if (!outline) return noteHtml('No flat view', 'The flat outline could not be read.');

  const xs = outline.map((p) => p[0]);
  const ys = outline.map((p) => p[1]);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const spanX = maxX - minX;
  const spanY = maxY - minY;
  if (!(spanX > 0 && spanY > 0)) return noteHtml('No flat view', 'The flat outline has no area.');

  const width = Math.max(240, num(widthPx) ?? DEFAULT_WIDTH_PX);
  const scale = Math.min(
    (width - MARGIN.left - MARGIN.right) / spanX,
    (Math.max(200, maxHeightPx) - MARGIN.top - MARGIN.bottom) / spanY,
  );
  const drawnW = spanX * scale;
  const drawnH = spanY * scale;
  const left = MARGIN.left + (width - MARGIN.left - MARGIN.right - drawnW) / 2;
  const height = drawnH + MARGIN.top + MARGIN.bottom;
  const px = (x) => Number((left + (x - minX) * scale).toFixed(2));
  const py = (y) => Number((MARGIN.top + (maxY - y) * scale).toFixed(2));
  const path = (pts) => `M${pts.map(([x, y]) => `${px(x)} ${py(y)}`).join('L')}Z`;

  const cutouts = (Array.isArray(sheet.flat.cutouts) ? sheet.flat.cutouts : []).map(polygon).filter(Boolean);
  const parts = [
    `<path class="flat-outline" fill-rule="evenodd" fill="none" stroke="currentColor" d="${[outline, ...cutouts].map(path).join('')}"/>`,
  ];

  for (const hole of list(sheet.flat.holes)) {
    const at = point([hole.x, hole.y]);
    const dia = num(hole.diaMm);
    if (!at || !(dia > 0)) continue;
    parts.push(`<circle class="flat-hole" fill="none" stroke="currentColor" cx="${px(at[0])}" cy="${py(at[1])}" r="${Number(Math.max(1.2, dia * scale / 2).toFixed(2))}"><title>Hole, ${formatNumber(dia)} mm diameter</title></circle>`);
  }

  const labels = [];
  list(sheet.flat.bends).forEach((bend, i) => {
    const a = point(bend.line?.[0]);
    const b = point(bend.line?.[1]);
    if (!a || !b) return;
    const style = bendStyle(bend);
    const [x1, y1, x2, y2] = [px(a[0]), py(a[1]), px(b[0]), py(b[1])];
    parts.push(`<line class="flat-bend ${style.cls}" stroke="currentColor" stroke-dasharray="${style.dash}" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"><title>Bend ${i + 1}, ${style.label}</title></line>`);
    // The number sits past the right-hand (or top) end, or past the other end when only that one
    // reaches the edge of the part, so it stays clear of the drawing.
    const flat = Math.abs(x2 - x1) >= Math.abs(y2 - y1);
    const near = (v, edge) => Math.abs(v - edge) < 3;
    let flip = flat ? x1 > x2 : y1 < y2;
    const [goodEnd, otherEnd] = flat ? [near(Math.max(x1, x2), left + drawnW), near(Math.min(x1, x2), left)] : [near(Math.min(y1, y2), MARGIN.top), near(Math.max(y1, y2), MARGIN.top + drawnH)];
    if (!goodEnd && otherEnd) flip = !flip;
    const [ex, ey, sx, sy] = flip ? [x1, y1, x2, y2] : [x2, y2, x1, y1];
    const len = Math.hypot(ex - sx, ey - sy) || 1;
    const dir = [(ex - sx) / len, (ey - sy) / len];
    let reach = 14;
    let at = [ex + dir[0] * reach, ey + dir[1] * reach];
    while (reach < 80 && labels.some((l) => Math.hypot(l[0] - at[0], l[1] - at[1]) < 18)) {
      reach += 19;
      at = [ex + dir[0] * reach, ey + dir[1] * reach];
    }
    labels.push(at);
    parts.push(`<g class="flat-tag ${style.cls}" transform="translate(${at[0].toFixed(2)} ${at[1].toFixed(2)})"><circle r="8" fill="none" stroke="currentColor"/><text text-anchor="middle" dy="3.5">${i + 1}</text></g>`);
  });

  const baseY = MARGIN.top + drawnH + 18;
  const sideX = left - 34;
  parts.push(
    `<g class="flat-dim"><line stroke="currentColor" x1="${left.toFixed(2)}" y1="${baseY.toFixed(2)}" x2="${(left + drawnW).toFixed(2)}" y2="${baseY.toFixed(2)}"/>`
    + `<text x="${(left + drawnW / 2).toFixed(2)}" y="${(baseY + 13).toFixed(2)}" text-anchor="middle">${formatNumber(spanX, 2)} mm</text>`
    + `<line stroke="currentColor" x1="${sideX.toFixed(2)}" y1="${MARGIN.top}" x2="${sideX.toFixed(2)}" y2="${(MARGIN.top + drawnH).toFixed(2)}"/>`
    + `<text transform="translate(${(sideX - 6).toFixed(2)} ${(MARGIN.top + drawnH / 2).toFixed(2)}) rotate(-90)" text-anchor="middle">${formatNumber(spanY, 2)} mm</text></g>`,
  );

  const used = [];
  list(findings).forEach((finding, i) => {
    const at = point(finding.at);
    if (!at) return;
    const [x, y] = [px(at[0]), py(at[1])];
    const crowd = used.filter((u) => Math.hypot(u[0] - x, u[1] - y) < 24).length;
    used.push([x, y]);
    const quadrant = [[1, -1], [1, 1], [-1, -1], [-1, 1]][crowd % 4];
    const lx = 19 * quadrant[0] * (x > width - 34 ? -1 : 1);
    const ly = 19 * quadrant[1] * (y < 30 ? -1 : 1);
    const severity = severityOf(finding);
    parts.push(
      `<g class="flat-marker ${severity.cls}" data-finding="${i}" transform="translate(${x} ${y})">`
      + `<title>${escapeHtml(`${severity.label}: ${finding.message ?? 'No description given'}`)}</title>`
      + `<circle class="flat-marker-ring" r="9" fill="none" stroke="currentColor"/><line stroke="currentColor" x1="${lx * 0.34}" y1="${ly * 0.34}" x2="${lx}" y2="${ly}"/>`
      + `<circle class="flat-marker-flag" cx="${lx}" cy="${ly}" r="8.5"/><text x="${lx}" y="${ly + 3.5}" text-anchor="middle">${findingTag(i)}</text></g>`,
    );
  });

  const bendCount = list(sheet.flat.bends).length;
  const label = `Flat pattern of ${sheet.name ?? 'part'}, ${formatNumber(spanX, 2)} by ${formatNumber(spanY, 2)} mm, ${bendCount} bend${bendCount === 1 ? '' : 's'}`;
  const h = Number(height.toFixed(2));
  return `<svg class="flat-svg" role="img" aria-label="${escapeHtml(label)}" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${h}" width="${width}" height="${h}">${parts.join('')}</svg>`;
}

/** Solids to choose from, when a STEP file has several and none was chosen. */
const solidsOf = (payload) => (payload?.sheet?.unfoldable === false ? list(payload.sheet.solids) : []);

/** Shop-rule verdict. Anything other than an explicit pass or fail reads as not checked. */
export function shopStatus(payload) {
  const findings = list(payload?.findings);
  if (solidsOf(payload).length) return { cls: 'is-skipped', label: 'Shop rules not checked' };
  if (payload?.sheet?.unfoldable === false || payload?.status === 'fail' || findings.some((f) => f.severity === 'fail')) {
    return { cls: 'is-fail', label: 'Shop rules fail' };
  }
  if (payload?.status !== 'pass' && payload?.status !== 'check') return { cls: 'is-skipped', label: 'Shop rules not checked' };
  if (payload.status === 'check' || findings.some((f) => f.severity !== 'info')) return { cls: 'is-warn', label: 'Check with the shop' };
  return { cls: 'is-pass', label: 'Shop rules pass' };
}

function findingsHtml(findings) {
  if (!findings.length) return '';
  const rows = findings.map((finding, i) => {
    const severity = severityOf(finding);
    const numbers = num(finding.measured) === null && num(finding.limit) === null
      ? ''
      : `<span class="design-num">Measured ${escapeHtml(formatQuantity(finding.measured, finding.unit))}, limit ${escapeHtml(formatQuantity(finding.limit, finding.unit))}</span>`;
    const body = `<span class="flat-letter ${severity.cls}">${findingTag(i)}</span><span class="flat-finding-text"><strong>${severity.label}:</strong> ${escapeHtml(finding.message || 'No description given')}${numbers}</span>`;
    return point(finding.at)
      ? `<li><button type="button" class="flat-finding" data-finding="${i}" aria-pressed="false" title="Show this place on the drawing">${body}</button></li>`
      : `<li><div class="flat-finding">${body}</div></li>`;
  });
  return `<section><h4 class="section-label">Shop findings</h4><ul class="design-list">${rows.join('')}</ul></section>`;
}

function unreadableHtml(sheet) {
  const holes = list(sheet.flat?.holes).filter((h) => !point([h.x, h.y]) || !(num(h.diaMm) > 0)).length;
  const bends = list(sheet.flat?.bends).filter((b) => !point(b.line?.[0]) || !point(b.line?.[1])).length;
  if (!holes && !bends) return '';
  const said = [[holes, 'hole'], [bends, 'bend']].filter(([n]) => n).map(([n, word]) => `${n} ${word}${n === 1 ? '' : 's'}`);
  return noteHtml('Drawing incomplete', `${said.join(' and ')} could not be read and ${holes + bends === 1 ? 'is' : 'are'} not drawn.`);
}

function bendsHtml(sheet) {
  const bends = list(sheet.flat?.bends);
  if (!bends.length) return '<section><h4 class="section-label">Bends</h4><p class="design-muted">No bends. This is a flat plate.</p></section>';
  const flanges = list(sheet.flat?.flanges);
  const rows = bends.map((bend, i) => {
    const style = bendStyle(bend);
    const lengths = flanges.filter((f) => f.bendId === bend.id).map((f) => formatQuantity(f.lengthMm, 'mm', 2));
    return `<tr><th scope="row">${i + 1}</th><td class="${style.cls}">${style.arrow} ${style.label}</td><td>${escapeHtml(formatQuantity(bend.angleDeg, '°', 1).replace(' °', '°'))}</td><td>${formatQuantity(bend.insideRadiusMm, 'mm')}</td><td>${lengths.length ? lengths.join(', ') : 'not given'}</td></tr>`;
  });
  return `<section><h4 class="section-label">Bends</h4><div class="design-table-wrap"><table class="design-table"><thead><tr><th scope="col">Bend</th><th scope="col">Way</th><th scope="col">Angle</th><th scope="col">Inside radius</th><th scope="col">Free flange</th></tr></thead><tbody>${rows.join('')}</tbody></table></div></section>`;
}

function factsHtml(sheet) {
  const holes = new Map();
  for (const hole of list(sheet.flat?.holes)) {
    const key = formatQuantity(hole.diaMm, 'mm', 2);
    holes.set(key, (holes.get(key) ?? 0) + 1);
  }
  const facts = [
    ['Material', sheet.material || 'not given'],
    ['Thickness', formatQuantity(sheet.thicknessMm, 'mm')],
    ['Flat size', `${formatNumber(sheet.flat?.widthMm, 2)} × ${formatQuantity(sheet.flat?.heightMm, 'mm', 2)}`],
    // A flat plate is not bent, so any K-factor in the file was not used and would mislead.
    ...(list(sheet.flat?.bends).length ? [['K-factor', formatNumber(sheet.kFactor)]] : []),
    ['Holes', holes.size ? [...holes].map(([dia, n]) => `${n} of ${dia}`).join(', ') : 'none'],
  ];
  return `<dl class="design-facts">${facts.map(([k, v]) => `<div><dt>${k}</dt><dd>${escapeHtml(v)}</dd></div>`).join('')}</dl>`;
}

/** Whole flat view: verdict, drawing, findings, bend table and facts. */
export function renderFlatView(payload, { dxfHref = null, widthPx, maxHeightPx, canPost = false, busy = false, problem = '', solid = null } = {}) {
  const sheet = payload?.sheet;
  const failed = problem ? noteHtml('It was not unfolded', problem) : '';
  const working = busy ? '<p class="design-muted" role="status">Unfolding. This can take a few minutes for a large file…</p>' : '';
  const off = busy ? ' disabled' : '';
  if (!sheet) {
    const unfold = canPost && payload?.canUnfold ? `<div><button type="button" class="mini-btn" data-flat="unfold"${off}>Unfold the STEP file</button></div>` : '';
    return `<div class="design-ui flat-view">${noteHtml('No flat view', payload?.reason || 'This part has no flat pattern.')}${failed}${unfold}${working}</div>`;
  }
  const solids = canPost ? solidsOf(payload) : [];
  const status = shopStatus(payload);
  const findings = list(payload.findings);
  const head = `<header class="flat-head"><h3>${escapeHtml(sheet.name || 'Unnamed part')}</h3><span class="design-chip ${status.cls}">${status.label}</span>${dxfHref ? `<a class="mini-btn" href="${escapeHtml(dxfHref)}" download>Download DXF</a>` : ''}${canPost && solid ? `<button type="button" class="mini-btn" data-flat="other">Choose another solid</button>` : ''}</header>`;
  if (solids.length) {
    const size = (s) => (Array.isArray(s.sizeMm) ? `${s.sizeMm.map((v) => formatNumber(v, 1)).join(' × ')} mm` : 'size not given');
    return `<div class="design-ui flat-view">${head}${noteHtml('Which part is it?', `The STEP file has ${solids.length} solids. Choose the one to unfold.`)}${failed}<ul class="flat-solids">${solids.map((s) => `<li><button type="button" class="mini-btn" data-flat="solid" data-solid="${escapeHtml(s.index)}"${off}>Solid ${escapeHtml(s.index)}, ${size(s)}</button></li>`).join('')}</ul>${working}</div>`;
  }
  if (sheet.unfoldable === false) {
    return `<div class="design-ui flat-view">${head}${renderFlatSvg(sheet, [])}${findingsHtml(findings)}</div>`;
  }
  const why = status.cls === 'is-skipped'
    ? `<p class="design-muted">Shop rules were not checked: ${escapeHtml(payload.reason || 'no reason was given')}</p>`
    : '';
  const shop = payload.shop?.id
    ? `<p class="design-muted">Rules from ${escapeHtml(payload.shop.source || payload.shop.id)}${payload.shop.readOn ? `, read ${escapeHtml(payload.shop.readOn)}` : ''}</p>`
    : '';
  const styles = new Set(list(sheet.flat?.bends).map(bendStyle));
  const legend = styles.size
    ? `<ul class="flat-legend">${[...styles].map((s) => `<li class="${s.cls}"><svg width="34" height="8" aria-hidden="true"><line class="flat-bend ${s.cls}-key" stroke="currentColor" stroke-dasharray="${s.dash}" x1="0" y1="4" x2="34" y2="4"/></svg>Bend ${s.label}</li>`).join('')}</ul>`
    : '';
  return `<div class="design-ui flat-view">${head}${why}${unreadableHtml(sheet)}<div class="flat-canvas" tabindex="0" role="group" aria-label="Flat pattern drawing">${renderFlatSvg(sheet, findings, { widthPx, maxHeightPx })}</div>${legend}${findingsHtml(findings)}${bendsHtml(sheet)}${factsHtml(sheet)}${shop}</div>`;
}

const sheetQuery = ({ modelId, partId, solid }) => `?${new URLSearchParams({ model: modelId ?? '', part: partId ?? '', ...(solid ? { solid } : {}) })}`;

/**
 * Mount the flat view. update({ modelId, partId }) changes the part; update() reloads it. With postJson
 * a part that has only a STEP file gets a button to unfold it.
 */
export function mountFlatView(root, { fetchJson, postJson = null, modelId = null, partId = null } = {}) {
  let current = { modelId, partId, solid: null };
  let payload = null;
  let busy = false;
  let problem = '';
  let ticket = 0;
  let drawnWidth = 0;

  const paint = () => {
    drawnWidth = root.clientWidth;
    root.innerHTML = renderFlatView(payload, {
      dxfHref: payload?.sheet?.dxfFile ? `/api/sheet/dxf${sheetQuery(current)}` : null,
      canPost: Boolean(postJson), busy, problem, solid: current.solid,
      widthPx: Math.min(900, Math.max(240, drawnWidth - 4)),
    });
  };

  const message = (title, text) => {
    payload = null;
    root.innerHTML = `<div class="design-ui flat-view">${noteHtml(title, text)}</div>`;
  };

  async function unfold(solid) {
    const mine = ++ticket;
    current = { ...current, solid };
    busy = true;
    problem = '';
    paint();
    try {
      const result = await postJson('/api/sheet/unfold', { model: current.modelId ?? '', part: current.partId, solid });
      if (mine === ticket) payload = result;
    } catch (err) {
      if (mine === ticket) {
        problem = err?.message || 'The server gave no reason.';
        current = { ...current, solid: null };
      }
    }
    if (mine !== ticket) return;
    busy = false;
    paint();
  }

  const onClick = (event) => {
    const { flat, solid } = event.target.closest?.('button[data-flat]')?.dataset ?? {};
    if (flat === 'unfold') unfold(null);
    else if (flat === 'solid') unfold(Number(solid));
    else if (flat === 'other') update({ solid: null });
    if (flat) return;
    const button = event.target.closest?.('button.flat-finding');
    if (!button) return;
    const on = button.getAttribute('aria-pressed') !== 'true';
    root.querySelectorAll('button.flat-finding').forEach((b) => b.setAttribute('aria-pressed', String(on && b === button)));
    root.querySelectorAll('.flat-marker').forEach((m) => m.classList.toggle('is-active', on && m.dataset.finding === button.dataset.finding));
  };
  root.addEventListener('click', onClick);
  const releaseKeys = keepKeysLocal(root);

  // The drawing is laid out in CSS pixels so its text stays readable; redraw when the width changes.
  const observer = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => { if (payload && Math.abs(root.clientWidth - drawnWidth) > 8) paint(); })
    : null;
  observer?.observe(root);

  async function update(next) {
    // News about other parts must not drop the result of an unfold that is still running.
    if (busy && next?.partId === current.partId && next.modelId === current.modelId) return;
    if (next) current = { ...current, solid: next.partId === current.partId ? current.solid : null, ...next };
    busy = false;
    problem = '';
    const mine = ++ticket;
    if (!current.partId) {
      message('No part selected', 'Select a sheet-metal part to see its flat pattern.');
      return;
    }
    root.setAttribute('aria-busy', 'true');
    try {
      const result = await fetchJson(`/api/sheet${sheetQuery(current)}`);
      if (mine !== ticket) return;
      payload = result;
      paint();
    } catch (err) {
      if (mine === ticket) message('The flat view could not be loaded', err?.message || 'The server gave no reason.');
    } finally {
      if (mine === ticket) root.removeAttribute('aria-busy');
    }
  }

  update();
  return {
    update,
    destroy() {
      ticket += 1;
      observer?.disconnect();
      root.removeEventListener('click', onClick);
      releaseKeys();
      root.replaceChildren();
    },
  };
}

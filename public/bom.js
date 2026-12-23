import { projectKey } from './project-store.js';

// Hardware is grouped by purchase specification. A purchase can include
// several meshes (e.g. both halves of a motor) or none (e.g. cord).
const DEFAULT_PRIORITY = ['Bearings', 'Pins and sleeves', 'Machined parts', '#8-32 screws',
  'Nuts, washers and posts', 'Screws and bolts', 'Threaded rod', 'Spacers and shims',
  'Tubes, cord and grip', 'Motors and electronics', 'Optional'];

const normal = s => s.toLowerCase().replace(/[×]/g, 'x').replace(/[″”]/g, '"');
const remaining = (line, stock) => Math.max(0, line.qty - (stock.get(line.item) || 0));

const PROCESS_COLORS = {
  CNC: { bg: '#dbeafe', fg: '#1e40af' },
  Sheet: { bg: '#e0e7ff', fg: '#3730a3' },
  FDM: { bg: '#dcfce7', fg: '#166534' },
  COTS: { bg: '#f3f4f6', fg: '#374151' },
  PCB: { bg: '#fef3c7', fg: '#92400e' },
};

function fmtMass(grams) {
  if (!Number.isFinite(grams) || grams < 0) return '';
  if (grams >= 1000) return `${(grams / 1000).toFixed(2)} kg`;
  return grams >= 100 ? `${grams.toFixed(0)} g` : `${grams.toFixed(1)} g`;
}

function fmtMoney(amount) {
  if (!Number.isFinite(amount)) return '';
  return `$${amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function safeHttpUrl(url) {
  if (typeof url !== 'string') return null;
  const trimmed = url.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : null;
}

export function filterBom(lines, stock, { search = '', category = '', missing = false } = {}) {
  const tokens = normal(search.trim()).split(/\s+/);
  return lines.filter(line => {
    if (category && line.group !== category) return false;
    if (missing && (line.optional || !remaining(line, stock))) return false;
    const text = normal([
      line.item,
      line.group,
      line.note,
      line.subassembly || '',
      line.process || '',
      line.material || '',
      line.supplier || '',
      line.sku || '',
      ...line.parts,
    ].join(' '));
    return tokens.every(token => text.includes(token));
  });
}

export function purchaseTotals(lines, stock) {
  let types = 0, units = 0;
  for (const line of lines) {
    if (line.optional) continue;
    const qty = remaining(line, stock);
    if (qty) types++;
    units += qty;
  }
  return { types, units };
}

export function bomCsv(lines, stock) {
  function cell(value) {
    const str = String(value);
    // Keep names literal even if a model's description starts with a formula.
    const literal = /^[\s]*[=+@-]/.test(str) ? "'" + str : str;
    return '"' + literal.replaceAll('"', '""') + '"';
  }
  return [
    ['Category', 'Item', 'Qty', 'Have', 'To buy', 'Optional', 'Notes', 'CAD parts'],
    ...lines.map(r => [r.group, r.item, r.qty, stock.get(r.item) || 0, r.optional ? '' : remaining(r, stock),
      r.optional ? 'Yes' : 'No', r.note, r.parts.join(' ')])
  ].map(row => row.map(cell).join(',')).join('\r\n') + '\r\n';
}

function el(tag, cls, label) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (label !== undefined) node.textContent = label;
  return node;
}

function metaChip(text, { bg, fg, title } = {}) {
  const chip = el('span', 'bom-meta-chip', text);
  chip.style.cssText = `display:inline-flex;align-items:center;padding:1px 6px;border-radius:4px;font-size:10px;line-height:1.4;font-weight:500;background:${bg || 'var(--surface-alt, #eef2f6)'};color:${fg || 'var(--ink, #1f2937)'};`;
  if (title) chip.title = title;
  return chip;
}

function buildRollupHeader(rollup) {
  if (!rollup || typeof rollup !== 'object') return null;
  const box = el('div', 'bom-rollup');
  box.style.cssText = 'margin:0 0 8px;padding:8px 10px;border:1px solid var(--line, #e2e8f0);border-radius:6px;background:var(--surface, #f8fafc);font-size:11px;display:flex;flex-direction:column;gap:5px;';

  const stats = el('div', 'bom-rollup-stats');
  stats.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px 12px;font-weight:600;';

  const totalMassKg = Number.isFinite(rollup.totalMassKg)
    ? rollup.totalMassKg
    : (Number.isFinite(rollup.totalMassG) ? rollup.totalMassG / 1000 : null);
  if (totalMassKg !== null && totalMassKg > 0) {
    stats.append(el('span', '', `Mass: ${totalMassKg.toFixed(2)} kg`));
  }
  if (Number.isFinite(rollup.totalCost) && rollup.totalCost > 0) {
    const costLabel = rollup.missingPriceCount > 0
      ? `Est. cost: ${fmtMoney(rollup.totalCost)} (${rollup.missingPriceCount} unpriced)`
      : `Est. cost: ${fmtMoney(rollup.totalCost)}`;
    stats.append(el('span', '', costLabel));
  }
  if (Number.isFinite(rollup.maxLeadTimeDays) && rollup.maxLeadTimeDays > 0) {
    stats.append(el('span', '', `Max lead: ${rollup.maxLeadTimeDays}d`));
  }
  if (!stats.childNodes.length) return null;
  box.append(stats);

  if (rollup.processCounts && typeof rollup.processCounts === 'object') {
    const entries = Object.entries(rollup.processCounts).filter(([, c]) => Number(c) > 0);
    if (entries.length) {
      const procs = el('div', 'bom-rollup-processes');
      procs.style.cssText = 'display:flex;flex-wrap:wrap;gap:4px;';
      for (const [proc, count] of entries) {
        const pal = PROCESS_COLORS[proc];
        procs.append(metaChip(`${proc} ${count}`, { bg: pal?.bg, fg: pal?.fg, title: `${count} BOM line(s) via ${proc}` }));
      }
      box.append(procs);
    }
  }
  return box;
}

function buildParityBanner(parity) {
  if (!parity || typeof parity !== 'object') return null;
  const missingCad = Array.isArray(parity.missingFromCad) ? parity.missingFromCad : [];
  const drift = Array.isArray(parity.drift) ? parity.drift : [];
  const missingBom = Array.isArray(parity.missingFromBom) ? parity.missingFromBom : [];
  if (!missingCad.length && !drift.length && parity.ok !== false) return null;
  if (!missingCad.length && !drift.length && !missingBom.length) return null;

  const banner = el('details', 'bom-parity-banner');
  banner.style.cssText = 'margin:0 0 8px;padding:7px 10px;border:1px solid #f59e0b;border-radius:6px;background:#fef3c7;color:#78350f;font-size:11px;';
  const parts = [];
  if (missingCad.length) parts.push(`${missingCad.length} missing CAD part${missingCad.length === 1 ? '' : 's'}`);
  if (drift.length) parts.push(`${drift.length} spec/dim drift${drift.length === 1 ? '' : 's'}`);
  if (missingBom.length && !parts.length) parts.push(`${missingBom.length} CAD part${missingBom.length === 1 ? '' : 's'} not in BOM`);
  const summary = el('summary', '', `CAD↔BOM parity warning: ${parts.join(' · ')}`);
  summary.style.cssText = 'font-weight:600;cursor:pointer;';
  banner.append(summary);

  const body = el('div', 'bom-parity-body');
  body.style.cssText = 'margin-top:6px;display:flex;flex-direction:column;gap:3px;font-size:10.5px;';
  const MAX_ITEMS = 12;
  for (const m of missingCad.slice(0, MAX_ITEMS)) {
    body.append(el('div', '', `Missing CAD: ${m.part} (${m.item})`));
  }
  if (missingCad.length > MAX_ITEMS) {
    body.append(el('div', '', `…and ${missingCad.length - MAX_ITEMS} more missing CAD parts`));
  }
  for (const d of drift.slice(0, MAX_ITEMS)) {
    const msg = d.message || `${d.item}: ${d.bomValue} vs ${d.cadValue}`;
    body.append(el('div', '', `Drift: ${msg}`));
  }
  if (drift.length > MAX_ITEMS) {
    body.append(el('div', '', `…and ${drift.length - MAX_ITEMS} more drift issues`));
  }
  if (missingBom.length) {
    const sample = missingBom.slice(0, 6).join(', ');
    const more = missingBom.length > 6 ? ` (+${missingBom.length - 6} more)` : '';
    body.append(el('div', '', `Unlisted in BOM: ${sample}${more}`));
  }
  banner.append(body);
  return banner;
}

function buildRowMetaBadges(line) {
  const wrap = el('div', 'bom-meta-badges');
  wrap.style.cssText = 'display:flex;flex-wrap:wrap;gap:4px;margin:4px 0 2px 12px;align-items:center;';

  if (line.subassembly) {
    wrap.append(metaChip(line.subassembly, { title: 'Subassembly' }));
  }
  if (line.process) {
    const pal = PROCESS_COLORS[line.process];
    wrap.append(metaChip(line.process, { bg: pal?.bg, fg: pal?.fg, title: 'Manufacturing process' }));
  }
  if (line.material) {
    wrap.append(metaChip(line.material, { title: 'Material' }));
  }
  if (line.supplier || line.sku) {
    const label = [line.supplier, line.sku].filter(Boolean).join(' · ');
    const url = safeHttpUrl(line.url);
    if (url) {
      const link = document.createElement('a');
      link.href = url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = label;
      link.title = `Open supplier listing: ${url}`;
      link.style.cssText = 'display:inline-flex;align-items:center;padding:1px 6px;border-radius:4px;font-size:10px;line-height:1.4;font-weight:500;background:#eff6ff;color:#1d4ed8;text-decoration:underline;';
      wrap.append(link);
    } else {
      wrap.append(metaChip(label, { title: 'Supplier / SKU' }));
    }
  }
  if (Number.isFinite(line.unitPrice)) {
    const packQty = Number.isFinite(line.packQty) && line.packQty > 0 ? line.packQty : 1;
    const orderQty = Math.ceil(line.qty / packQty) * packQty;
    const extPrice = orderQty * line.unitPrice;
    const priceText = line.qty > 1 || orderQty > line.qty
      ? `${fmtMoney(line.unitPrice)} ea · ${fmtMoney(extPrice)}`
      : fmtMoney(line.unitPrice);
    const title = orderQty > line.qty
      ? `Unit price (MOQ/pack ${packQty} → order ${orderQty})`
      : 'Unit / extended price';
    wrap.append(metaChip(priceText, { title }));
  }
  if (Number.isFinite(line.massG) && line.massG > 0) {
    const extMass = line.massG * line.qty;
    const massText = line.qty > 1
      ? `${fmtMass(line.massG)} ea · ${fmtMass(extMass)}`
      : fmtMass(line.massG);
    wrap.append(metaChip(massText, { title: 'Unit / extended mass' }));
  }

  return wrap.childNodes.length ? wrap : null;
}

export function createBomPanel({ locate, download, priority: customPriority } = {}) {
  const get = id => document.getElementById('bom-' + id);
  const list = get('list'), info = get('info'), search = get('search'), missing = get('missing');
  const category = get('category'), exportButton = get('export'), footer = get('footer');
  let model, revision, lines = [], warning = '', rollup = null, parity = null, stock = new Map(), highlightTimer = null;
  let activePriority = Array.isArray(customPriority) && customPriority.length ? customPriority : DEFAULT_PRIORITY;
  const expanded = new Set(), collapsed = new Set();
  const storageKey = () => projectKey('cad-ide.bom.v2.', model);
  const visible = () => filterBom(lines, stock, {
    search: search.value, missing: missing.checked, category: category.value
  });

  function readStock() {
    stock = new Map();
    try {
      for (const [item, count] of JSON.parse((storageKey() && localStorage.getItem(storageKey())) || '[]')) {
        if (typeof item === 'string' && Number.isSafeInteger(count) && count > 0) stock.set(item, count);
      }
      footer.textContent = 'On-hand counts are saved on this device.';
    } catch { footer.textContent = 'Local storage unavailable. Export CSV to keep your counts.'; }
  }

  function updateCounts() {
    const filtered = visible();
    const badge = get('count');
    const outstanding = purchaseTotals(lines, stock).types;
    badge.textContent = outstanding;
    badge.title = outstanding + ' hardware types still needed for this model';
    badge.classList.toggle('hidden', !lines.length);
    const { types, units } = purchaseTotals(filtered, stock);
    info.textContent = lines.length
      ? `${filtered.length} shown · Buy ${units} ${units === 1 ? 'unit' : 'units'} across ${types} ${types === 1 ? 'type' : 'types'}`
      : '';
    exportButton.disabled = !filtered.length;
  }

  function row(line) {
    const card = el('div', 'bom-row');
    card.dataset.bomItem = line.item;
    const detail = el('details', 'bom-detail');
    const summary = el('summary');
    summary.append(el('span', 'bom-qty', '×' + line.qty), el('span', 'bom-item', line.item));
    summary.firstChild.title = 'Total quantity per assembly';
    detail.append(summary);
    const text = line.note || (line.optional ? 'Optional supply. Excluded from the shopping total.' : 'Quantity per assembly.');
    detail.append(el('p', 'bom-note', text));
    const metaBadges = buildRowMetaBadges(line);
    if (metaBadges) detail.append(metaBadges);
    if (line.parts.length) detail.append(el('p', 'bom-refs', line.parts.join(' · ')));
    if (Array.isArray(line.steps) && line.steps.length) {
      detail.append(el('p', 'bom-refs', `Steps: ${line.steps.join(' · ')}`));
    }
    detail.open = expanded.has(line.item);
    detail.ontoggle = () => {
      if (detail.isConnected) detail.open ? expanded.add(line.item) : expanded.delete(line.item);
    };
    const tools = el('div', 'bom-row-tools');
    const label = el('label', '', 'Have ');
    const count = el('input');
    count.type = 'number';
    count.min = '0';
    count.step = '1';
    count.placeholder = '0';
    count.setAttribute('aria-label', 'On hand for ' + line.item);
    count.value = stock.get(line.item) || '';
    const need = el('span', 'bom-need');
    function priceLine() {
      const qty = remaining(line, stock);
      need.textContent = line.optional ? 'Optional' : qty ? 'Buy ' + qty : 'Covered';
      card.classList.toggle('covered', !qty);
    }
    count.oninput = () => {
      const value = Number(count.value);
      if (!Number.isSafeInteger(value) || value < 0 || !count.validity.valid) return;
      if (value) stock.set(line.item, value);
      else stock.delete(line.item);
      try { if (storageKey()) localStorage.setItem(storageKey(), JSON.stringify([...stock])); }
      catch { footer.textContent = 'Could not save locally. Export CSV to keep your counts.'; }
      priceLine();
      updateCounts();
    };
    count.onchange = () => {
      count.value = stock.get(line.item) || '';
      if (missing.checked && !remaining(line, stock)) render();
    };
    label.append(count);
    tools.append(label, need);
    const hasSteps = Array.isArray(line.steps) && line.steps.length > 0;
    if (line.parts.length || hasSteps) {
      const btnGroup = el('div', 'bom-locate-group');
      btnGroup.style.cssText = 'display:flex;gap:4px;margin-left:auto;';
      if (hasSteps) {
        const stepBtn = el('button', 'mini-btn', 'Locate step');
        stepBtn.style.marginLeft = '0';
        stepBtn.title = 'Select and focus ' + line.steps.length + ' assembly step CAD part' + (line.steps.length === 1 ? '' : 's');
        stepBtn.onclick = () => locate(line.steps);
        btnGroup.append(stepBtn);
      }
      if (line.parts.length) {
        const button = el('button', 'mini-btn', 'Locate');
        button.style.marginLeft = '0';
        button.title = 'Select and focus ' + line.parts.length + ' matching CAD parts';
        button.onclick = () => locate(line.parts);
        btnGroup.append(button);
      }
      tools.append(btnGroup);
    }
    card.append(detail, tools);
    priceLine();
    return card;
  }

  function render(reset = false) {
    const scroll = reset ? 0 : list.scrollTop;
    const filtered = visible();
    const groups = new Map();
    for (const line of filtered) {
      if (!groups.has(line.group)) groups.set(line.group, []);
      groups.get(line.group).push(line);
    }
    const fragment = document.createDocumentFragment();
    const parityBanner = buildParityBanner(parity);
    if (parityBanner) fragment.append(parityBanner);
    const rollupHeader = buildRollupHeader(rollup);
    if (rollupHeader) fragment.append(rollupHeader);
    if (warning) fragment.append(el('p', 'bom-warning', warning));
    if (!filtered.length && (lines.length || !warning)) {
      fragment.append(el('p', 'bom-empty', !lines.length ? 'No hardware list for this model.' :
        missing.checked && !search.value && !category.value ? 'All required items are covered.' : 'No matching hardware.'));
    }
    for (const [name, members] of groups) {
      const block = el('details', 'bom-section');
      block.open = !!(search.value || category.value) || !collapsed.has(name);
      const header = el('summary', '', name);
      header.append(el('span', 'tab-badge', members.length));
      block.append(header, ...members.map(row));
      block.ontoggle = () => {
        if (block.isConnected && !search.value && !category.value) {
          block.open ? collapsed.delete(name) : collapsed.add(name);
        }
      };
      fragment.append(block);
    }
    list.replaceChildren(fragment);
    list.scrollTop = scroll;
    updateCounts();
  }

  search.oninput = missing.onchange = () => render(true);
  category.onchange = () => {
    if (category.value === 'Optional') missing.checked = false;
    render(true);
  };
  exportButton.onclick = () => {
    download(new Blob(['\uFEFF', bomCsv(visible(), stock)], { type: 'text/csv;charset=utf-8' }), 'Hardware.csv');
  };
  window.addEventListener('storage', event => {
    if (event.key === storageKey() || event.key === null) { readStock(); render(); }
  });
  return {
    setModel(id, bom) {
      const change = model !== id;
      if (change) {
        model = id;
        readStock();
        search.value = '';
        category.value = '';
        missing.checked = true;
        expanded.clear();
        collapsed.clear();
      } else if (revision === bom?.revision) return;
      revision = bom?.revision;
      warning = bom?.warning || '';
      rollup = bom?.rollup || null;
      parity = bom?.parity || null;
      activePriority = Array.isArray(bom?.priority) && bom.priority.length
        ? bom.priority
        : (Array.isArray(customPriority) && customPriority.length ? customPriority : DEFAULT_PRIORITY);
      const rank = k => activePriority.includes(k) ? activePriority.indexOf(k) : activePriority.length;
      lines = [...(bom?.lines || [])].sort((a,b) => rank(a.group)-rank(b.group) || a.group.localeCompare(b.group));
      const selected = category.value;
      const choices = new Set(lines.map(r => r.group));
      category.replaceChildren(new Option('All categories', ''), ...[...choices].map(k => new Option(k,k)));
      category.value = choices.has(selected) ? selected : '';
      render(change);
    },
    revealItem(itemName) {
      const line = lines.find(l => l.item === itemName);
      if (!line) return false;
      const inCurrent = visible().some(l => l.item === itemName);
      if (!inCurrent) {
        if (search.value) search.value = '';
        if (category.value && category.value !== line.group) category.value = '';
        if (missing.checked && (line.optional || !remaining(line, stock))) missing.checked = false;
      }
      collapsed.delete(line.group);
      expanded.add(line.item);
      render();
      let target = null;
      for (const node of list.querySelectorAll('.bom-row')) {
        if (node.dataset.bomItem === itemName) { target = node; break; }
      }
      if (!target) return false;
      for (const prev of list.querySelectorAll('.bom-row.bom-highlight')) {
        prev.classList.remove('bom-highlight');
      }
      target.classList.add('bom-highlight');
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      clearTimeout(highlightTimer);
      highlightTimer = setTimeout(() => target.classList.remove('bom-highlight'), 2400);
      return true;
    },
    focus() { search.focus(); }
  };
}

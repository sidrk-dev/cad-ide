// Hardware is grouped by purchase specification. A purchase can include
// several meshes (e.g. both halves of a motor) or none (e.g. cord).
const priority = ['Bearings', 'Pins and sleeves', 'Machined parts', '#8-32 screws',
  'Nuts, washers and posts', 'Screws and bolts', 'Threaded rod', 'Spacers and shims',
  'Tubes, cord and grip', 'Motors and electronics', 'Optional'];

const normal = s => s.toLowerCase().replace(/[×]/g, 'x').replace(/[″”]/g, '"');
const remaining = (line, stock) => Math.max(0, line.qty - (stock.get(line.item) || 0));

export function filterBom(lines, stock, { search = '', category = '', missing = false } = {}) {
  const tokens = normal(search.trim()).split(/\s+/);
  return lines.filter(line => {
    if (category && line.group !== category) return false;
    if (missing && (line.optional || !remaining(line, stock))) return false;
    const text = normal([line.item, line.group, line.note, ...line.parts].join(' '));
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

export function createBomPanel({ locate, download }) {
  const get = id => document.getElementById('bom-' + id);
  const list = get('list'), info = get('info'), search = get('search'), missing = get('missing');
  const category = get('category'), exportButton = get('export'), footer = get('footer');
  let model, revision, lines = [], warning = '', stock = new Map(), highlightTimer = null;
  const expanded = new Set(), collapsed = new Set();
  const storageKey = () => 'cad-ide.bom.v1.' + model;
  const visible = () => filterBom(lines, stock, {
    search: search.value, missing: missing.checked, category: category.value
  });

  function readStock() {
    stock = new Map();
    try {
      for (const [item, count] of JSON.parse(localStorage.getItem(storageKey()) || '[]')) {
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
    if (line.parts.length) detail.append(el('p', 'bom-refs', line.parts.join(' · ')));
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
      try { localStorage.setItem(storageKey(), JSON.stringify([...stock])); }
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
    if (line.parts.length) {
      const button = el('button', 'mini-btn', 'Locate');
      button.title = 'Select and focus ' + line.parts.length + ' matching CAD parts';
      button.onclick = () => locate(line.parts);
      tools.append(button);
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
      const rank = k => priority.includes(k) ? priority.indexOf(k) : priority.length;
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

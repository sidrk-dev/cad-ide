// BOM_hardware.csv is the source of quantities. The CAD generator optionally
// supplies mesh links and purchasing hints in a matching JSON sidecar.
// Robotics BOM v2 adds optional BOM.json / bom_*.csv support with subassemblies,
// MOQ cost/mass roll-ups, and CAD↔BOM parity checks.
import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

export const BOM_CATEGORIES = Object.freeze([
  'fastener', 'bearing', 'actuator', 'pcb', 'harness', 'structure', 'cots', 'custom',
]);
export const BOM_PROCESSES = Object.freeze([
  'fdm', 'cnc', 'sheet', 'laser', 'turned', 'pcb', 'cots',
]);

const CATEGORY_SET = new Set(BOM_CATEGORIES);
const PROCESS_SET = new Set(BOM_PROCESSES);
const CATEGORY_ALIASES = new Map([
  ['fasteners', 'fastener'], ['screw', 'fastener'], ['screws', 'fastener'], ['bolt', 'fastener'], ['bolts', 'fastener'], ['nut', 'fastener'], ['nuts', 'fastener'], ['hardware', 'fastener'],
  ['bearings', 'bearing'], ['bushing', 'bearing'], ['bushings', 'bearing'],
  ['actuators', 'actuator'], ['motor', 'actuator'], ['motors', 'actuator'], ['servo', 'actuator'], ['servos', 'actuator'],
  ['pcbs', 'pcb'], ['board', 'pcb'], ['boards', 'pcb'], ['electronics', 'pcb'],
  ['harnesses', 'harness'], ['cable', 'harness'], ['cables', 'harness'], ['wire', 'harness'], ['wiring', 'harness'],
  ['structures', 'structure'], ['structural', 'structure'], ['frame', 'structure'], ['bracket', 'structure'],
  ['off-the-shelf', 'cots'], ['ots', 'cots'],
  ['machined', 'custom'], ['printed', 'custom'],
]);

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const isAssembly = dir => /^(mesh|meshes|assembly)$/i.test(path.basename(dir));
const round4 = n => Math.round(n * 10000) / 10000;
const round6 = n => Math.round(n * 1000000) / 1000000;

function parseCsvRecords(input) {
  const records = [];
  let fields = [], value = '', quoted = false;
  const text = String(input ?? '').replace(/^\uFEFF/, '');
  for (let i = 0; i <= text.length; i++) {
    const ch = i < text.length ? text[i] : '\n';
    if (quoted) {
      if (ch !== '"') value += ch;
      else if (text[i + 1] === '"') { value += '"'; i++; }
      else quoted = false;
    } else if (!value && ch === '"') quoted = true;
    else if (ch === ',' || ch === '\n' || ch === '\r') {
      fields.push(value.trim());
      value = '';
      if (ch === ',') continue;
      if (fields.some(Boolean)) records.push(fields);
      fields = [];
    } else value += ch;
  }
  return { records, quoted };
}

export function parseHardwareCsv(input) {
  const { records, quoted } = parseCsvRecords(input);
  const header = records.shift() || [];
  const item = header.indexOf('Item'), qty = header.indexOf('Qty');
  if (quoted || item < 0 || qty < 0 || !records.length) throw new Error('Invalid hardware CSV');
  const seen = new Set();
  return records.map(row => {
    const name = row[item], count = Number(row[qty]);
    if (!name || row.length !== header.length || seen.has(name) || !Number.isSafeInteger(count) || count < 1) {
      throw new Error('Invalid or duplicate hardware line');
    }
    seen.add(name);
    return { item: name, qty: count };
  });
}

function normalizeCategory(raw) {
  if (raw == null || raw === '') return null;
  const key = String(raw).trim().toLowerCase();
  if (CATEGORY_SET.has(key)) return key;
  if (CATEGORY_ALIASES.has(key)) return CATEGORY_ALIASES.get(key);
  return key || null;
}

function normalizeProcess(raw) {
  if (raw == null || raw === '') return null;
  const key = String(raw).trim().toLowerCase();
  if (PROCESS_SET.has(key)) return key;
  if (key === '3dprint' || key === '3d-print' || key === '3d printed' || key === 'printed' || key === 'fff') return 'fdm';
  if (key === 'sheetmetal' || key === 'sheet-metal' || key === 'sheet metal') return 'sheet';
  if (key === 'lasercut' || key === 'laser-cut' || key === 'laser cut') return 'laser';
  if (key === 'lathe' || key === 'turning') return 'turned';
  if (key === 'machined' || key === 'mill' || key === 'milled') return 'cnc';
  return key || null;
}

function toFiniteNumber(raw, { allowNegative = false } = {}) {
  if (raw == null || raw === '') return null;
  const cleaned = typeof raw === 'string' ? raw.trim().replace(/^[$,\s]+/, '').replace(/,/g, '') : raw;
  if (cleaned === '') return null;
  const n = Number(cleaned);
  if (!Number.isFinite(n)) return null;
  if (!allowNegative && n < 0) return null;
  return n;
}

function toPositiveNumber(raw) {
  const n = toFiniteNumber(raw, { allowNegative: false });
  return n !== null && n > 0 ? n : null;
}

function toBool(raw) {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'number') return raw !== 0;
  if (typeof raw === 'string') {
    const s = raw.trim().toLowerCase();
    return s === 'true' || s === 'yes' || s === '1' || s === 'y';
  }
  return false;
}

function toStringList(raw) {
  if (Array.isArray(raw)) {
    return raw.map(v => String(v).trim()).filter(Boolean);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.includes(';')) return trimmed.split(';').map(s => s.trim()).filter(Boolean);
    if (trimmed.includes('|')) return trimmed.split('|').map(s => s.trim()).filter(Boolean);
    return trimmed.split(/\s+/).map(s => s.trim()).filter(Boolean);
  }
  return [];
}

function parseDimensionNumbers(raw) {
  if (raw == null) return null;
  if (Array.isArray(raw)) {
    const nums = raw.map(Number).filter(n => Number.isFinite(n) && n > 0);
    return nums.length ? nums : null;
  }
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? [raw] : null;
  }
  if (typeof raw === 'object') {
    const orderedKeys = [
      ['x', 'y', 'z'],
      ['length', 'width', 'height'],
      ['l', 'w', 'h'],
      ['dx', 'dy', 'dz'],
      ['width', 'height'],
      ['od', 'id', 'length'],
      ['od', 'id', 'width'],
      ['diameter', 'length'],
      ['len'],
    ];
    for (const keys of orderedKeys) {
      const vals = keys.map(k => toPositiveNumber(raw[k])).filter(v => v !== null);
      if (vals.length >= 2 || (keys.length === 1 && vals.length === 1)) return vals;
    }
    const anyVals = Object.values(raw).map(toPositiveNumber).filter(v => v !== null);
    return anyVals.length ? anyVals : null;
  }
  if (typeof raw === 'string') {
    const s = raw.trim().replace(/[×]/g, 'x');
    const multi = s.match(/(\d+(?:\.\d+)?)\s*(?:mm)?\s*x\s*(\d+(?:\.\d+)?)(?:\s*(?:mm)?\s*x\s*(\d+(?:\.\d+)?))?/i);
    if (multi) {
      const nums = [Number(multi[1]), Number(multi[2])];
      if (multi[3]) nums.push(Number(multi[3]));
      return nums.filter(n => Number.isFinite(n) && n > 0);
    }
    const single = s.match(/(\d+(?:\.\d+)?)\s*mm\b/i);
    if (single) return [Number(single[1])];
  }
  return null;
}

function normalizeV2Row(raw, subassemblyPath = null) {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Invalid BOM v2 line item');
  }
  const item = String(raw.item ?? raw.name ?? raw.description ?? '').trim();
  if (!item) throw new Error('BOM v2 item is missing name/item');
  const qty = raw.qty !== undefined ? Number(raw.qty) : (raw.quantity !== undefined ? Number(raw.quantity) : 1);
  if (!Number.isFinite(qty) || qty <= 0) {
    throw new Error(`Invalid quantity for BOM item "${item}"`);
  }
  const subassembly = (raw.subassembly != null && String(raw.subassembly).trim())
    ? String(raw.subassembly).trim()
    : (subassemblyPath || null);
  const category = normalizeCategory(raw.category);
  const process = normalizeProcess(raw.process);
  const optional = toBool(raw.optional) || /\boptional\b/i.test(item);
  const groupRaw = raw.group ?? subassembly ?? (category ? category : (optional ? 'Optional' : 'Hardware'));
  const group = String(groupRaw || 'Hardware').trim();
  const note = raw.notes !== undefined ? String(raw.notes ?? '') : String(raw.note ?? '');
  const parts = toStringList(raw.parts);
  const steps = toStringList(raw.steps);
  const unitPrice = toFiniteNumber(raw.unitPrice ?? raw.unit_price ?? raw.price);
  const packQtyRaw = toPositiveNumber(raw.packQty ?? raw.pack_qty ?? raw.moq);
  const packQty = packQtyRaw !== null ? Math.max(1, Math.round(packQtyRaw)) : 1;
  const leadTimeDays = toFiniteNumber(raw.leadTimeDays ?? raw.lead_time_days ?? raw.leadTime);
  const massG = toFiniteNumber(raw.massG ?? raw.mass_g ?? raw.mass);
  const dimensionsMm = raw.dimensionsMm ?? raw.dimensions_mm ?? raw.dimensions ?? null;

  return {
    item,
    qty,
    group,
    subassembly,
    category,
    supplier: raw.supplier != null && String(raw.supplier).trim() ? String(raw.supplier).trim() : null,
    sku: raw.sku != null && String(raw.sku).trim() ? String(raw.sku).trim() : null,
    url: raw.url != null && String(raw.url).trim() ? String(raw.url).trim() : null,
    unitPrice,
    packQty,
    leadTimeDays,
    massG,
    material: raw.material != null && String(raw.material).trim() ? String(raw.material).trim() : null,
    process,
    dimensionsMm: dimensionsMm === '' ? null : dimensionsMm,
    parts,
    steps,
    note,
    notes: note,
    optional,
  };
}

function collectV2Rows(node, parentPath, out, subNames) {
  if (!node || typeof node !== 'object') return;
  const items = Array.isArray(node.lines) ? node.lines : (Array.isArray(node.items) ? node.items : []);
  for (const entry of items) {
    if (entry && typeof entry === 'object' && (Array.isArray(entry.lines) || Array.isArray(entry.items) || Array.isArray(entry.subassemblies) || Array.isArray(entry.children))) {
      const childName = String(entry.name ?? entry.subassembly ?? entry.item ?? '').trim();
      const childPath = parentPath && childName ? `${parentPath}/${childName}` : (childName || parentPath);
      if (childPath) subNames.add(childPath);
      collectV2Rows(entry, childPath, out, subNames);
      if (Array.isArray(entry.children)) {
        for (const ch of entry.children) {
          if (ch && typeof ch === 'object' && (Array.isArray(ch.lines) || Array.isArray(ch.items) || Array.isArray(ch.subassemblies) || Array.isArray(ch.children))) {
            collectV2Rows(ch, childPath, out, subNames);
          } else {
            out.push(normalizeV2Row(ch, childPath));
          }
        }
      }
      continue;
    }
    const row = normalizeV2Row(entry, parentPath);
    if (row.subassembly) subNames.add(row.subassembly);
    out.push(row);
  }

  const subs = Array.isArray(node.subassemblies) ? node.subassemblies : [];
  for (const sub of subs) {
    if (!sub || typeof sub !== 'object') continue;
    const name = String(sub.name ?? sub.subassembly ?? '').trim();
    const subPath = parentPath && name ? `${parentPath}/${name}` : (name || parentPath);
    if (subPath) subNames.add(subPath);
    collectV2Rows(sub, subPath, out, subNames);
  }
}

export function parseBomV2(input) {
  const obj = typeof input === 'string' ? JSON.parse(input) : input;
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('Invalid BOM v2 JSON');
  }
  const lines = [];
  const subNames = new Set();
  collectV2Rows(obj, null, lines, subNames);
  if (!lines.length && !Array.isArray(obj.lines) && !Array.isArray(obj.items) && !Array.isArray(obj.subassemblies)) {
    throw new Error('BOM v2 JSON must contain lines, items, or subassemblies');
  }
  const rollup = computeBomRollup(lines, { unitCount: 1 });
  const revision = digest(JSON.stringify([2, lines]));
  return {
    schemaVersion: 2,
    version: 2,
    title: typeof obj.title === 'string' ? obj.title : null,
    lines,
    rows: lines,
    warning: '',
    revision,
    rollup,
    subassemblies: rollup.subassemblies,
  };
}

const RICH_HEADER_MAP = new Map([
  ['item', 'item'], ['name', 'item'], ['description', 'item'], ['partname', 'item'],
  ['qty', 'qty'], ['quantity', 'qty'], ['count', 'qty'],
  ['subassembly', 'subassembly'], ['assembly', 'subassembly'], ['group', 'group'],
  ['category', 'category'], ['cat', 'category'], ['type', 'category'],
  ['supplier', 'supplier'], ['vendor', 'supplier'],
  ['sku', 'sku'], ['mpn', 'sku'], ['partnumber', 'sku'], ['pn', 'sku'],
  ['url', 'url'], ['link', 'url'],
  ['unitprice', 'unitPrice'], ['price', 'unitPrice'], ['cost', 'unitPrice'],
  ['packqty', 'packQty'], ['moq', 'packQty'], ['packsize', 'packQty'], ['pack', 'packQty'],
  ['leadtimedays', 'leadTimeDays'], ['leadtime', 'leadTimeDays'],
  ['massg', 'massG'], ['mass', 'massG'], ['weightg', 'massG'], ['weight', 'massG'],
  ['material', 'material'], ['mat', 'material'],
  ['process', 'process'], ['mfg', 'process'], ['manufacturing', 'process'], ['method', 'process'],
  ['dimensionsmm', 'dimensionsMm'], ['dimensions', 'dimensionsMm'], ['dims', 'dimensionsMm'], ['size', 'dimensionsMm'],
  ['parts', 'parts'], ['cadparts', 'parts'],
  ['steps', 'steps'],
  ['notes', 'notes'], ['note', 'notes'],
  ['optional', 'optional'],
]);

export function parseRichBomCsv(csvText) {
  const { records, quoted } = parseCsvRecords(csvText);
  if (quoted || records.length < 2) throw new Error('Invalid rich BOM CSV');
  const rawHeader = records.shift();
  const cols = rawHeader.map(h => RICH_HEADER_MAP.get(h.trim().toLowerCase().replace(/[\s_-]+/g, '')) || null);
  const itemIdx = cols.indexOf('item');
  const qtyIdx = cols.indexOf('qty');
  if (itemIdx < 0 || qtyIdx < 0) throw new Error('Rich BOM CSV requires Item and Qty columns');

  return records.map(row => {
    if (row.length !== rawHeader.length) throw new Error('Rich BOM CSV row column mismatch');
    const obj = {};
    for (let i = 0; i < cols.length; i++) {
      const key = cols[i];
      if (!key) continue;
      if (row[i] !== '') obj[key] = row[i];
    }
    return normalizeV2Row(obj);
  });
}

export function computeBomRollup(rows, { unitCount = 1 } = {}) {
  const units = Number.isFinite(unitCount) && unitCount > 0 ? unitCount : 1;
  const list = Array.isArray(rows) ? rows : (Array.isArray(rows?.lines) ? rows.lines : []);

  let totalMassG = 0;
  let totalCost = 0;
  let maxLeadTimeDays = 0;
  let missingPriceCount = 0;
  let missingMassCount = 0;
  let requiredItems = 0;
  let optionalItems = 0;
  let totalQty = 0;

  const subassemblies = {};
  const processCounts = {};
  const processQty = {};
  const categoryCounts = {};

  for (const row of list) {
    if (!row || typeof row !== 'object') continue;
    const isOpt = !!row.optional;
    const qty = Number.isFinite(row.qty) && row.qty > 0 ? row.qty : 0;
    const neededQty = qty * units;

    if (isOpt) {
      optionalItems++;
      continue;
    }
    requiredItems++;
    totalQty += neededQty;

    const subKey = row.subassembly || row.group || 'General';
    if (!subassemblies[subKey]) {
      subassemblies[subKey] = {
        name: subKey,
        itemCount: 0,
        totalQty: 0,
        massG: 0,
        massKg: 0,
        cost: 0,
        missingPriceCount: 0,
        maxLeadTimeDays: 0,
      };
    }
    const sub = subassemblies[subKey];
    sub.itemCount++;
    sub.totalQty += neededQty;

    const packQty = Number.isFinite(row.packQty) && row.packQty > 0 ? row.packQty : 1;
    const orderQty = Math.ceil(neededQty / packQty) * packQty;
    const unitPrice = toFiniteNumber(row.unitPrice);
    if (unitPrice !== null) {
      const lineCost = orderQty * unitPrice;
      totalCost += lineCost;
      sub.cost += lineCost;
    } else {
      missingPriceCount++;
      sub.missingPriceCount++;
    }

    const massG = toFiniteNumber(row.massG);
    if (massG !== null) {
      const lineMassG = massG * neededQty;
      totalMassG += lineMassG;
      sub.massG += lineMassG;
    } else {
      missingMassCount++;
    }

    const lead = toFiniteNumber(row.leadTimeDays);
    if (lead !== null) {
      if (lead > maxLeadTimeDays) maxLeadTimeDays = lead;
      if (lead > sub.maxLeadTimeDays) sub.maxLeadTimeDays = lead;
    }

    const proc = normalizeProcess(row.process);
    if (proc) {
      processCounts[proc] = (processCounts[proc] || 0) + 1;
      processQty[proc] = (processQty[proc] || 0) + neededQty;
    }

    const cat = normalizeCategory(row.category);
    if (cat) {
      categoryCounts[cat] = (categoryCounts[cat] || 0) + 1;
    }
  }

  for (const sub of Object.values(subassemblies)) {
    sub.massG = round4(sub.massG);
    sub.massKg = round6(sub.massG / 1000);
    sub.cost = round4(sub.cost);
  }

  const totalMassGRounded = round4(totalMassG);
  return {
    unitCount: units,
    requiredItems,
    optionalItems,
    totalQty,
    totalMassG: totalMassGRounded,
    totalMassKg: round6(totalMassGRounded / 1000),
    totalCost: round4(totalCost),
    maxLeadTimeDays,
    missingPriceCount,
    missingMassCount,
    subassemblies,
    processCounts,
    processQty,
    categoryCounts,
  };
}

function flattenFacts(obj, prefix = '', out = new Map()) {
  if (!obj || typeof obj !== 'object') return out;
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    const shortKey = k;
    if (typeof v === 'number' && Number.isFinite(v)) {
      out.set(key.toLowerCase(), { key, value: v });
      if (!out.has(shortKey.toLowerCase())) out.set(shortKey.toLowerCase(), { key: shortKey, value: v });
    } else if (typeof v === 'string') {
      const dims = parseDimensionNumbers(v);
      if (dims && dims.length > 1) {
        out.set(key.toLowerCase(), { key, dims });
        if (!out.has(shortKey.toLowerCase())) out.set(shortKey.toLowerCase(), { key: shortKey, dims });
      } else {
        const m = v.trim().match(/^(-?\d+(?:\.\d+)?)\s*(?:mm)?$/i);
        if (m) {
          out.set(key.toLowerCase(), { key, value: Number(m[1]) });
          if (!out.has(shortKey.toLowerCase())) out.set(shortKey.toLowerCase(), { key: shortKey, value: Number(m[1]) });
        }
      }
    } else if (Array.isArray(v) && v.every(n => typeof n === 'number' && Number.isFinite(n))) {
      out.set(key.toLowerCase(), { key, dims: v });
      if (!out.has(shortKey.toLowerCase())) out.set(shortKey.toLowerCase(), { key: shortKey, dims: v });
    } else if (v && typeof v === 'object') {
      const dims = parseDimensionNumbers(v);
      if (dims && dims.length > 1 && !Object.values(v).some(c => c && typeof c === 'object')) {
        out.set(key.toLowerCase(), { key, dims });
        if (!out.has(shortKey.toLowerCase())) out.set(shortKey.toLowerCase(), { key: shortKey, dims });
      } else {
        flattenFacts(v, key, out);
      }
    }
  }
  return out;
}

function getPartExtents(partObj) {
  if (!partObj || typeof partObj !== 'object') return null;
  if (partObj.dimensionsMm != null) {
    const d = parseDimensionNumbers(partObj.dimensionsMm);
    if (d) return d;
  }
  if (partObj.sizeMm != null) {
    const d = parseDimensionNumbers(partObj.sizeMm);
    if (d) return d;
  }
  const bb = partObj.bbox;
  if (!bb) return null;
  if (Array.isArray(bb) && bb.length === 3 && bb.every(Number.isFinite)) return bb;
  if (Array.isArray(bb.size) && bb.size.length === 3) return bb.size.map(Number);
  if (Array.isArray(bb.min) && Array.isArray(bb.max) && bb.min.length === 3 && bb.max.length === 3) {
    return [
      Math.abs(bb.max[0] - bb.min[0]),
      Math.abs(bb.max[1] - bb.min[1]),
      Math.abs(bb.max[2] - bb.min[2]),
    ];
  }
  return null;
}

function compareDims(bomDims, refDims, tolerance) {
  const a = [...bomDims].sort((x, y) => x - y);
  const b = [...refDims].sort((x, y) => x - y);
  if (a.length === b.length) {
    for (let i = 0; i < a.length; i++) {
      if (Math.abs(a[i] - b[i]) > tolerance) return { match: false, bomDims: a, refDims: b, delta: round4(Math.abs(a[i] - b[i])) };
    }
    return { match: true };
  }
  // If BOM gives 2 dims and ref gives 3 (bbox), check whether each BOM dim matches a distinct ref dim
  if (a.length < b.length) {
    const used = new Set();
    let maxDelta = 0;
    for (const av of a) {
      let bestIdx = -1;
      let bestDiff = Infinity;
      for (let j = 0; j < b.length; j++) {
        if (used.has(j)) continue;
        const diff = Math.abs(av - b[j]);
        if (diff < bestDiff) { bestDiff = diff; bestIdx = j; }
      }
      if (bestIdx >= 0) used.add(bestIdx);
      if (bestDiff > maxDelta) maxDelta = bestDiff;
    }
    if (maxDelta > tolerance) return { match: false, bomDims: a, refDims: b, delta: round4(maxDelta) };
    return { match: true };
  }
  return { match: true };
}

export function checkBomCadParity(bomRows, cadParts, factsJson = null, { toleranceMm = 0.2, bboxToleranceMm = 0.5 } = {}) {
  const rows = Array.isArray(bomRows) ? bomRows : (Array.isArray(bomRows?.lines) ? bomRows.lines : []);
  const cadMap = new Map();
  for (const p of Array.isArray(cadParts) ? cadParts : []) {
    if (typeof p === 'string') {
      const name = p.trim();
      if (name) cadMap.set(name, { name });
    } else if (p && typeof p === 'object') {
      const name = String(p.name ?? p.id ?? '').trim();
      if (name) cadMap.set(name, p);
    }
  }

  const referencedParts = new Set();
  const missingFromCad = [];
  const drift = [];
  const factsMap = factsJson ? flattenFacts(factsJson) : new Map();

  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const parts = Array.isArray(row.parts) ? row.parts : [];
    for (const partName of parts) {
      referencedParts.add(partName);
      if (!cadMap.has(partName)) {
        missingFromCad.push({ item: row.item, part: partName, subassembly: row.subassembly || null });
      }
    }

    const rowText = [row.item, row.notes ?? row.note ?? ''].filter(Boolean).join(' ');
    const bomDims = parseDimensionNumbers(row.dimensionsMm) || parseDimensionNumbers(rowText);

    // 1. Check explicit key=value or key:value mentions against factsJson (e.g., "rail_len: 891 mm")
    if (factsMap.size > 0) {
      const kvRe = /\b([A-Za-z][A-Za-z0-9_.-]{1,40})\s*[:=]\s*(\d+(?:\.\d+)?)\s*(?:mm)?\b/g;
      let m;
      while ((m = kvRe.exec(rowText)) !== null) {
        const key = m[1];
        const val = Number(m[2]);
        const fact = factsMap.get(key.toLowerCase()) || factsMap.get(key.toLowerCase().replace(/_mm$/, ''));
        if (fact && typeof fact.value === 'number' && Math.abs(val - fact.value) > toleranceMm) {
          drift.push({
            kind: 'fact_value',
            item: row.item,
            key: fact.key,
            bomValue: val,
            cadValue: fact.value,
            delta: round4(Math.abs(val - fact.value)),
            message: `${fact.key}: BOM ${val} mm vs facts ${fact.value} mm`,
          });
        }
      }

      // 2. Check named dimension specs against factsJson (e.g., "B7 bracket 80x34" vs facts.B7 = "80.4x55")
      if (bomDims && bomDims.length >= 2) {
        const candidates = new Set([...parts]);
        for (const token of rowText.split(/[^A-Za-z0-9_.-]+/)) {
          if (token.length >= 2) candidates.add(token);
        }
        for (const cand of candidates) {
          const fact = factsMap.get(cand.toLowerCase());
          if (fact?.dims) {
            const cmp = compareDims(bomDims, fact.dims, toleranceMm);
            if (!cmp.match) {
              drift.push({
                kind: 'fact_dimensions',
                item: row.item,
                key: fact.key,
                bomValue: cmp.bomDims,
                cadValue: cmp.refDims,
                delta: cmp.delta,
                message: `${fact.key}: BOM ${bomDims.join('x')} mm vs facts ${fact.dims.join('x')} mm`,
              });
            }
          }
        }
      }
    }

    // 3. Check linked CAD part bounding box / dimensionsMm
    if (bomDims && bomDims.length >= 2 && parts.length > 0) {
      for (const partName of parts) {
        const cadPart = cadMap.get(partName);
        const extents = getPartExtents(cadPart);
        if (!extents) continue;
        const cmp = compareDims(bomDims, extents, bboxToleranceMm);
        if (!cmp.match) {
          drift.push({
            kind: 'cad_bbox',
            item: row.item,
            part: partName,
            bomValue: cmp.bomDims,
            cadValue: cmp.refDims,
            delta: cmp.delta,
            message: `${partName}: BOM ${bomDims.join('x')} mm vs CAD ${extents.map(v => round4(v)).join('x')} mm`,
          });
        }
      }
    }
  }

  const missingFromBom = [];
  for (const partName of cadMap.keys()) {
    if (!referencedParts.has(partName)) missingFromBom.push(partName);
  }

  return {
    ok: missingFromBom.length === 0 && missingFromCad.length === 0 && drift.length === 0,
    missingFromBom,
    missingFromCad,
    drift,
    summary: {
      missingFromBomCount: missingFromBom.length,
      missingFromCadCount: missingFromCad.length,
      driftCount: drift.length,
    },
  };
}

export function combineBom(csv, json) {
  const rows = parseHardwareCsv(csv);
  let info;
  try { info = json ? JSON.parse(json) : null; } catch { info = null; }
  const indexed = new Map();
  if (info?.version === 1 && info.csvHash === digest(csv) && Array.isArray(info.lines)) {
    for (const line of info.lines) {
      if (typeof line?.group !== 'string' || typeof line.note !== 'string' ||
          !Array.isArray(line.parts) || !line.parts.every(p => typeof p === 'string') ||
          !Array.isArray(line.steps) || !line.steps.every(p => line.parts.includes(p))) continue;
      indexed.set(line.item, line);
    }
  }
  const detailed = indexed.size === rows.length && rows.every(row => indexed.get(row.item)?.qty === row.qty);
  const lines = rows.map(row => {
    if (detailed) {
      const { group, parts, note, steps, optional } = indexed.get(row.item);
      return { ...row, group, parts, note, steps, optional: !!optional };
    }
    const optional = /\boptional\b/i.test(row.item);
    return { ...row, group: optional ? 'Optional' : 'Hardware', parts: [], steps: [], note: '', optional };
  });
  const warning = json && !detailed ? 'Quantities from CSV. Rebuild for matching part links.' : '';
  return { lines, warning, revision: digest(JSON.stringify([lines, warning])) };
}

async function optionalFile(dir, name) {
  const target = path.join(dir, name);
  try {
    const stat = await lstat(target);
    if (!stat.isFile() || stat.size > 2_000_000) throw new Error('Unsupported hardware file');
    return await readFile(target, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function findRichCsvName(dir) {
  let entries;
  try {
    entries = await readdir(dir);
  } catch {
    return null;
  }
  const match = entries
    .filter(name => /^bom_.+\.csv$/i.test(name) && name.toLowerCase() !== 'bom_hardware.csv')
    .sort()[0];
  return match || null;
}

// Inspect only the selected assembly or its direct project folder. Never
// attach an assembly order list to e.g. a single STEP or a print plate.
export async function readHardwareBom(entry, workspace, opts = {}) {
  if (entry.kind !== 'dir') return null;
  try {
    const root = await realpath(workspace);
    const folder = await realpath(entry.path);
    for (const dir of isAssembly(folder) ? [folder, path.dirname(folder)] : [folder]) {
      const rel = path.relative(root, dir);
      if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) continue;

      const factsRaw = opts.facts ? null : await optionalFile(dir, 'facts.json').catch(() => null);
      let facts = opts.facts || null;
      if (!facts && factsRaw) {
        try { facts = JSON.parse(factsRaw); } catch { facts = null; }
      }

      // Check Robotics BOM v2 JSON (BOM.json) first
      const bomV2Raw = await optionalFile(dir, 'BOM.json');
      if (bomV2Raw !== null) {
        const parsed = parseBomV2(bomV2Raw);
        const parity = opts.cadParts ? checkBomCadParity(parsed.lines, opts.cadParts, facts) : null;
        return {
          lines: parsed.lines,
          warning: parsed.warning,
          revision: parsed.revision,
          schemaVersion: 2,
          rollup: parsed.rollup,
          subassemblies: parsed.subassemblies,
          parity,
          sourceFile: 'BOM.json',
        };
      }

      // Standard v1 BOM_hardware.csv (+ optional BOM_hardware.json sidecar)
      const csv = await optionalFile(dir, 'BOM_hardware.csv');
      if (csv !== null) {
        const base = combineBom(csv, await optionalFile(dir, 'BOM_hardware.json'));
        const rollup = computeBomRollup(base.lines, { unitCount: opts.unitCount ?? 1 });
        const parity = opts.cadParts ? checkBomCadParity(base.lines, opts.cadParts, facts) : null;
        return {
          ...base,
          schemaVersion: 1,
          rollup,
          subassemblies: rollup.subassemblies,
          parity,
          sourceFile: 'BOM_hardware.csv',
        };
      }

      // Optional rich CSV (bom_*.csv)
      const richName = await findRichCsvName(dir);
      if (richName) {
        const richCsv = await optionalFile(dir, richName);
        if (richCsv !== null) {
          const lines = parseRichBomCsv(richCsv);
          const rollup = computeBomRollup(lines, { unitCount: opts.unitCount ?? 1 });
          const parity = opts.cadParts ? checkBomCadParity(lines, opts.cadParts, facts) : null;
          return {
            lines,
            warning: '',
            revision: digest(JSON.stringify([2, lines])),
            schemaVersion: 2,
            rollup,
            subassemblies: rollup.subassemblies,
            parity,
            sourceFile: richName,
          };
        }
      }
    }
    return null;
  } catch {
    return { lines: [], warning: 'Hardware list unavailable. Check the CSV or wait for the build.', revision: 'error' };
  }
}


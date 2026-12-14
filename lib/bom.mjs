// BOM_hardware.csv is the source of quantities. The CAD generator optionally
// supplies mesh links and purchasing hints in a matching JSON sidecar.
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const isAssembly = dir => /^(mesh|meshes|assembly)$/i.test(path.basename(dir));

export function parseHardwareCsv(input) {
  const records = [];
  let fields = [], value = '', quoted = false;
  const text = input.replace(/^\uFEFF/, '');
  for (let i = 0; i <= text.length; i++) {
    const ch = i < text.length ? text[i] : '\n';
    if (quoted) {
      if (ch !== '"') value += ch;
      else if (text[i+1] === '"') { value += '"'; i++; }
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

// Inspect only the selected assembly or its direct project folder. Never
// attach an assembly order list to e.g. a single STEP or a print plate.
export async function readHardwareBom(entry, workspace) {
  if (entry.kind !== 'dir') return null;
  try {
    const root = await realpath(workspace);
    const folder = await realpath(entry.path);
    for (const dir of isAssembly(folder) ? [folder, path.dirname(folder)] : [folder]) {
      const rel = path.relative(root, dir);
      if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) continue;
      const csv = await optionalFile(dir, 'BOM_hardware.csv');
      if (csv === null) continue;
      return combineBom(csv, await optionalFile(dir, 'BOM_hardware.json'));
    }
    return null;
  } catch {
    return { lines: [], warning: 'Hardware list unavailable. Check the CSV or wait for the build.', revision: 'error' };
  }
}


// Parses Daedalus R8 printability outputs (tests/print.csv, tests/SV06.csv,
// tests/slices.txt, tests/neptune_slices.txt) into per-part metadata and
// per-plate summaries, with strict workspace containment.
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const isAssembly = (dir) => /^(mesh|meshes|assembly)$/i.test(path.basename(dir));

const MAX_FILE_BYTES = 4_000_000;
const NUM_RE = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/;

function roundTo(n, decimals = 2) {
  const f = 10 ** decimals;
  const r = Math.round(n * f) / f;
  return Object.is(r, -0) ? 0 : r;
}

function parseNumber(raw) {
  const s = String(raw ?? '').trim();
  if (!NUM_RE.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

export function emptyPrintability() {
  return {
    available: false,
    byPart: {},
    plates: {},
    plateOrder: [],
    sliceProfilesAvailable: [],
    revision: 'empty',
  };
}

function isContainedIn(root, target) {
  const rel = path.relative(root, target);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

async function readSafeFile(target) {
  try {
    const st = await lstat(target);
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return null;
    return await readFile(target, 'utf8');
  } catch {
    return null;
  }
}

// Lenient RFC-4180 CSV parser (matches lib/verify.mjs & lib/insertion.mjs).
function parseCsvRows(input) {
  if (typeof input !== 'string') return { header: [], rows: [], unclosed: true };
  const text = input.replace(/^\uFEFF/, '');
  const records = [];
  let fields = [];
  let value = '';
  let quoted = false;

  for (let i = 0; i <= text.length; i++) {
    const ch = i < text.length ? text[i] : '\n';
    if (quoted) {
      if (ch !== '"') value += ch;
      else if (text[i + 1] === '"') { value += '"'; i++; }
      else quoted = false;
    } else if (!value && ch === '"') {
      quoted = true;
    } else if (ch === ',' || ch === '\n' || ch === '\r') {
      fields.push(value.trim());
      value = '';
      if (ch === ',') continue;
      if (fields.some((f) => f !== '')) records.push(fields);
      fields = [];
    } else {
      value += ch;
    }
  }

  if (quoted && records.length > 0) records.pop();
  const header = records.shift() || [];
  return { header, rows: records, unclosed: quoted };
}

export function parsePrintCsv(input) {
  const { header, rows: rawRows } = parseCsvRows(input);
  const idxPlate = header.indexOf('Plate');
  const idxPart = header.indexOf('Part');
  const idxWidth = header.indexOf('Width');
  const idxDepth = header.indexOf('Depth');
  const idxHeight = header.indexOf('Height');
  const idxVol = header.indexOf('Volume_mm3');
  const idxBedFace = header.indexOf('BedFace');
  const idxBedMm = header.indexOf('Bed_mm');
  const idxMaterial = header.indexOf('Material');
  const idxSupports = header.indexOf('Supports');

  if (
    idxPlate < 0 || idxPart < 0 || idxWidth < 0 || idxDepth < 0 ||
    idxHeight < 0 || idxVol < 0 || idxBedFace < 0
  ) {
    return [];
  }

  const rows = [];
  for (const row of rawRows) {
    if (row.length < 7) continue;
    const plate = String(row[idxPlate] || '').trim();
    const part = String(row[idxPart] || '').trim();
    const width = parseNumber(row[idxWidth]);
    const depth = parseNumber(row[idxDepth]);
    const height = parseNumber(row[idxHeight]);
    const volume = parseNumber(row[idxVol]);
    const bedFace = String(row[idxBedFace] || '').trim();
    if (!plate || !part || width === null || depth === null || height === null || volume === null) {
      continue;
    }

    const bedMm = idxBedMm >= 0 && idxBedMm < row.length ? parseNumber(row[idxBedMm]) : null;
    const material = idxMaterial >= 0 && idxMaterial < row.length
      ? String(row[idxMaterial] || '').trim()
      : '';
    const rawSupports = idxSupports >= 0 && idxSupports < row.length
      ? String(row[idxSupports] || '').trim()
      : '';
    const supports = rawSupports === '1' || /^(true|yes)$/i.test(rawSupports);

    rows.push({
      plate,
      part,
      dims: {
        width: roundTo(width, 3),
        depth: roundTo(depth, 3),
        height: roundTo(height, 3),
      },
      volume: roundTo(volume, 2),
      bedFace,
      bedMm: bedMm !== null ? roundTo(bedMm, 1) : null,
      material,
      supports,
    });
  }
  return rows;
}

export function parseSv06Csv(input) {
  const map = new Map();
  if (typeof input !== 'string' || !input.trim()) return map;
  const { header, rows: rawRows } = parseCsvRows(input);
  const idxPlate = header.indexOf('Plate');
  const idxCount = header.indexOf('Count');
  const idxMinX = header.indexOf('MinX');
  const idxMinY = header.indexOf('MinY');
  const idxMaxX = header.indexOf('MaxX');
  const idxMaxY = header.indexOf('MaxY');
  const idxHeight = header.indexOf('Height');
  const idxMinGap = header.indexOf('MinGap');

  if (idxPlate < 0 || idxCount < 0) return map;

  for (const row of rawRows) {
    if (row.length < 2) continue;
    const plate = String(row[idxPlate] || '').trim();
    const count = parseNumber(row[idxCount]);
    if (!plate || count === null) continue;
    map.set(plate, {
      plate,
      count: Math.round(count),
      minX: idxMinX >= 0 && idxMinX < row.length ? parseNumber(row[idxMinX]) : null,
      minY: idxMinY >= 0 && idxMinY < row.length ? parseNumber(row[idxMinY]) : null,
      maxX: idxMaxX >= 0 && idxMaxX < row.length ? parseNumber(row[idxMaxX]) : null,
      maxY: idxMaxY >= 0 && idxMaxY < row.length ? parseNumber(row[idxMaxY]) : null,
      height: idxHeight >= 0 && idxHeight < row.length ? parseNumber(row[idxHeight]) : null,
      minGap: idxMinGap >= 0 && idxMinGap < row.length ? parseNumber(row[idxMinGap]) : null,
    });
  }
  return map;
}

// Parse `<Plate> <layers> <total_E_moves> <support_E_moves>` lines from
// slices.txt / neptune_slices.txt. Support share = support / total.
export function parseSlicesTxt(input) {
  const map = new Map();
  if (typeof input !== 'string' || !input.trim()) return map;
  const text = input.replace(/^\uFEFF/, '');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const cols = line.split(/\s+/);
    if (cols.length < 4) continue;
    const plate = cols[0];
    const layers = parseNumber(cols[1]);
    const totalMoves = parseNumber(cols[2]);
    const supportMoves = parseNumber(cols[3]);
    if (!plate || layers === null || totalMoves === null || supportMoves === null) continue;
    if (layers < 0 || totalMoves < 0 || supportMoves < 0) continue;
    const supportPct = totalMoves > 0 ? roundTo((supportMoves / totalMoves) * 100, 2) : 0;
    map.set(plate, {
      plate,
      layers: Math.round(layers),
      totalMoves: Math.round(totalMoves),
      supportMoves: Math.round(supportMoves),
      supportPct,
    });
  }
  return map;
}

export function combinePrintability({
  printCsv = null,
  sv06Csv = null,
  slicesTxt = null,
  neptuneSlicesTxt = null,
} = {}) {
  if (typeof printCsv !== 'string' || !printCsv.trim()) {
    return emptyPrintability();
  }
  const printRows = parsePrintCsv(printCsv);
  if (printRows.length === 0) {
    return emptyPrintability();
  }

  const sv06Map = parseSv06Csv(sv06Csv);
  const fullSlicesMap = parseSlicesTxt(slicesTxt);
  const neptuneSlicesMap = parseSlicesTxt(neptuneSlicesTxt);

  const sliceProfilesAvailable = [];
  if (fullSlicesMap.size > 0) sliceProfilesAvailable.push('full');
  if (neptuneSlicesMap.size > 0) sliceProfilesAvailable.push('neptune');

  const plateOrder = [];
  const plateAcc = new Map();

  for (const row of printRows) {
    let acc = plateAcc.get(row.plate);
    if (!acc) {
      acc = {
        plate: row.plate,
        materials: new Set(),
        bedMm: row.bedMm,
        supports: false,
        parts: [],
        totalVolumeMm3: 0,
        maxHeightMm: 0,
      };
      plateAcc.set(row.plate, acc);
      plateOrder.push(row.plate);
    }
    if (row.material) acc.materials.add(row.material);
    if (row.bedMm !== null && (acc.bedMm === null || row.bedMm > acc.bedMm)) {
      acc.bedMm = row.bedMm;
    }
    if (row.supports) acc.supports = true;
    acc.parts.push(row.part);
    acc.totalVolumeMm3 += row.volume;
    if (row.dims.height > acc.maxHeightMm) acc.maxHeightMm = row.dims.height;
  }

  const plates = {};
  for (const plateName of plateOrder) {
    const acc = plateAcc.get(plateName);
    const fullSlice = fullSlicesMap.get(plateName) || null;
    const neptuneSlice = neptuneSlicesMap.get(plateName) || null;
    const primarySlice = fullSlice || neptuneSlice || null;
    const sliceProfile = fullSlice ? 'full' : (neptuneSlice ? 'neptune' : null);

    const slices = {};
    if (fullSlice) {
      slices.full = {
        layers: fullSlice.layers,
        totalMoves: fullSlice.totalMoves,
        supportMoves: fullSlice.supportMoves,
        supportPct: fullSlice.supportPct,
      };
    }
    if (neptuneSlice) {
      slices.neptune = {
        layers: neptuneSlice.layers,
        totalMoves: neptuneSlice.totalMoves,
        supportMoves: neptuneSlice.supportMoves,
        supportPct: neptuneSlice.supportPct,
      };
    }

    const layout = sv06Map.get(plateName) || null;
    plates[plateName] = {
      plate: plateName,
      material: Array.from(acc.materials).join(', '),
      bedMm: acc.bedMm,
      supports: acc.supports,
      partCount: acc.parts.length,
      parts: acc.parts,
      totalVolumeMm3: roundTo(acc.totalVolumeMm3, 2),
      maxHeightMm: roundTo(acc.maxHeightMm, 3),
      plateSupportPct: primarySlice ? primarySlice.supportPct : null,
      plateLayers: primarySlice ? primarySlice.layers : null,
      sliceProfile,
      slices,
      layout: layout
        ? {
            count: layout.count,
            minX: layout.minX,
            minY: layout.minY,
            maxX: layout.maxX,
            maxY: layout.maxY,
            height: layout.height,
            minGap: layout.minGap,
          }
        : null,
    };
  }

  const byPart = {};
  for (const row of printRows) {
    const plateInfo = plates[row.plate];
    byPart[row.part] = {
      plate: row.plate,
      material: row.material,
      bedFace: row.bedFace,
      bedMm: row.bedMm,
      supports: row.supports,
      dims: { ...row.dims },
      volume: row.volume,
      plateSupportPct: plateInfo ? plateInfo.plateSupportPct : null,
      plateLayers: plateInfo ? plateInfo.plateLayers : null,
      sliceProfile: plateInfo ? plateInfo.sliceProfile : null,
    };
  }

  const revision = digest(JSON.stringify([
    printCsv,
    sv06Csv ?? null,
    slicesTxt ?? null,
    neptuneSlicesTxt ?? null,
  ]));

  return {
    available: true,
    byPart,
    plates,
    plateOrder,
    sliceProfilesAvailable,
    revision,
  };
}

// Read tests/print.csv + optional SV06.csv, slices.txt, neptune_slices.txt
// for a model directory, enforcing strict workspace containment.
// Returns an empty result for non-R8 models, single files, STEP files, plates,
// symlinks, or outside paths.
export async function readPrintabilityData(entry, workspace) {
  if (!entry || entry.kind !== 'dir' || !entry.path) return emptyPrintability();

  let root;
  let folder;
  try {
    root = await realpath(workspace);
    folder = await realpath(entry.path);
  } catch {
    return emptyPrintability();
  }

  const candidates = isAssembly(folder) ? [folder, path.dirname(folder)] : [folder];
  for (const dir of candidates) {
    if (!isContainedIn(root, dir)) continue;
    const testsDir = path.join(dir, 'tests');
    try {
      const testsStat = await lstat(testsDir);
      if (!testsStat.isDirectory()) continue;
      const realTests = await realpath(testsDir);
      if (!isContainedIn(root, realTests)) continue;
    } catch {
      continue;
    }

    const printCsv = await readSafeFile(path.join(testsDir, 'print.csv'));
    if (printCsv === null) continue;

    const [sv06Csv, slicesTxt, neptuneSlicesTxt] = await Promise.all([
      readSafeFile(path.join(testsDir, 'SV06.csv')),
      readSafeFile(path.join(testsDir, 'slices.txt')),
      readSafeFile(path.join(testsDir, 'neptune_slices.txt')),
    ]);

    return combinePrintability({
      printCsv,
      sv06Csv,
      slicesTxt,
      neptuneSlicesTxt,
    });
  }

  return emptyPrintability();
}

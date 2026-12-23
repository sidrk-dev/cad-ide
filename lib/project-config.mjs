// Project configuration loader and robotics material resolver.
// Zero external npm dependencies (Node.js ESM >= 18).
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_MATERIAL_DENSITIES = Object.freeze({
  '6061-T6': 2.70,
  '7075-T6': 2.81,
  '5052-H32': 2.68,
  'MIC-6': 2.80,
  '4130': 7.85,
  '304SS': 8.00,
  'Ti-6Al-4V': 4.43,
  'CFRP': 1.55,
  'FR-4': 1.85,
  'Copper': 8.96,
  'Brass': 8.50,
  'POM': 1.41,
  'PC': 1.20,
  'PLA': 1.24,
  'PLA+': 1.24,
  'PETG': 1.27,
  'PET-CF': 1.35,
  'ABS': 1.04,
  'ASA': 1.07,
  'TPU': 1.21,
  'PA': 1.14,
  'PA-CF': 1.25,
});

const DEFAULT_SKIP_DIRS = Object.freeze([
  'node_modules', '.git', '__pycache__', '.viewer_cache', '.cad-ide', 'viewer',
  'checks', 'mesh3', 'deps', 'libs', '.venv', 'venv', '.agents', '.aws', '.codex',
  'images', 'plates', 'renders', 'tests', 'coupons', 'EncoderBus',
]);

// Case-insensitive, punctuation-normalized alias -> canonical material name.
const MATERIAL_ALIASES = new Map([
  // Aluminum
  ['6061', '6061-T6'],
  ['al6061', '6061-T6'],
  ['al6061t6', '6061-T6'],
  ['alu6061', '6061-T6'],
  ['aluminum6061', '6061-T6'],
  ['aluminium6061', '6061-T6'],
  ['aluminum6061t6', '6061-T6'],
  ['aluminium6061t6', '6061-T6'],
  ['7075', '7075-T6'],
  ['al7075', '7075-T6'],
  ['al7075t6', '7075-T6'],
  ['alu7075', '7075-T6'],
  ['aluminum7075', '7075-T6'],
  ['aluminium7075', '7075-T6'],
  ['aluminum7075t6', '7075-T6'],
  ['5052', '5052-H32'],
  ['al5052', '5052-H32'],
  ['al5052h32', '5052-H32'],
  ['alu5052', '5052-H32'],
  ['aluminum5052', '5052-H32'],
  ['aluminium5052', '5052-H32'],
  ['mic6', 'MIC-6'],
  ['castal', 'MIC-6'],
  ['atp5', 'MIC-6'],
  ['aluminum', '6061-T6'],
  ['aluminium', '6061-T6'],
  ['al', '6061-T6'],
  // Steel & Stainless
  ['steel', '4130'],
  ['chromoly', '4130'],
  ['4130steel', '4130'],
  ['mildsteel', '4130'],
  ['carbonsteel', '4130'],
  ['1018', '4130'],
  ['1045', '4130'],
  ['4140', '4130'],
  ['a36', '4130'],
  ['304', '304SS'],
  ['ss304', '304SS'],
  ['stainless', '304SS'],
  ['stainlesssteel', '304SS'],
  ['304stainless', '304SS'],
  ['316', '304SS'],
  ['316ss', '304SS'],
  ['ss316', '304SS'],
  ['188ss', '304SS'],
  // Titanium
  ['ti', 'Ti-6Al-4V'],
  ['titanium', 'Ti-6Al-4V'],
  ['ti64', 'Ti-6Al-4V'],
  ['ti6al4v', 'Ti-6Al-4V'],
  ['grade5ti', 'Ti-6Al-4V'],
  // Composites
  ['cf', 'CFRP'],
  ['carbon', 'CFRP'],
  ['carbonfiber', 'CFRP'],
  ['carbonfibre', 'CFRP'],
  ['cfrp', 'CFRP'],
  ['fr4', 'FR-4'],
  ['g10', 'FR-4'],
  ['fiberglass', 'FR-4'],
  // Copper alloys
  ['cu', 'Copper'],
  ['copper', 'Copper'],
  ['c110', 'Copper'],
  ['brass', 'Brass'],
  ['c360', 'Brass'],
  ['bronze', 'Brass'],
  // Engineering plastics
  ['delrin', 'POM'],
  ['acetal', 'POM'],
  ['polyoxymethylene', 'POM'],
  ['polycarbonate', 'PC'],
  ['lexan', 'PC'],
  ['makrolon', 'PC'],
  // 3D-printing filaments
  ['plaplus', 'PLA+'],
  ['plapro', 'PLA+'],
  ['pla2', 'PLA+'],
  ['petcf', 'PET-CF'],
  ['petgcf', 'PET-CF'],
  ['petcarbon', 'PET-CF'],
  ['petgcarbon', 'PET-CF'],
  ['nylon', 'PA'],
  ['pa6', 'PA'],
  ['pa12', 'PA'],
  ['nyloncf', 'PA-CF'],
  ['pacf', 'PA-CF'],
  ['pa6cf', 'PA-CF'],
  ['pa12cf', 'PA-CF'],
  ['pa612cf', 'PA-CF'],
  ['tpu95a', 'TPU'],
  ['tpu90a', 'TPU'],
  ['tpu85a', 'TPU'],
  ['flex', 'TPU'],
]);

// Material -> default manufacturing process.
const MATERIAL_PROCESS = Object.freeze({
  '6061-T6': 'cnc',
  '7075-T6': 'cnc',
  '5052-H32': 'sheet',
  'MIC-6': 'cnc',
  '4130': 'cnc',
  '304SS': 'cnc',
  'Ti-6Al-4V': 'cnc',
  'CFRP': 'waterjet',
  'FR-4': 'waterjet',
  'Copper': 'cnc',
  'Brass': 'cnc',
  'POM': 'cnc',
  'PC': 'cnc',
  'PLA': 'fdm',
  'PLA+': 'fdm',
  'PETG': 'fdm',
  'PET-CF': 'fdm',
  'ABS': 'fdm',
  'ASA': 'fdm',
  'TPU': 'fdm',
  'PA': 'fdm',
  'PA-CF': 'fdm',
});

// Ordered longest/most-specific first for part-name token inference.
const TOKEN_MATERIAL_RULES = Object.freeze([
  ['ti6al4v', 'Ti-6Al-4V'],
  ['ti-6al-4v', 'Ti-6Al-4V'],
  ['6061-t6', '6061-T6'],
  ['7075-t6', '7075-T6'],
  ['5052-h32', '5052-H32'],
  ['pet-cf', 'PET-CF'],
  ['petg-cf', 'PET-CF'],
  ['petcf', 'PET-CF'],
  ['pa12-cf', 'PA-CF'],
  ['pa6-cf', 'PA-CF'],
  ['pa-cf', 'PA-CF'],
  ['pacf', 'PA-CF'],
  ['nylon-cf', 'PA-CF'],
  ['pla+', 'PLA+'],
  ['pla-plus', 'PLA+'],
  ['plaplus', 'PLA+'],
  ['304ss', '304SS'],
  ['ss304', '304SS'],
  ['stainless', '304SS'],
  ['mic-6', 'MIC-6'],
  ['mic6', 'MIC-6'],
  ['ti64', 'Ti-6Al-4V'],
  ['titanium', 'Ti-6Al-4V'],
  ['chromoly', '4130'],
  ['steel', '4130'],
  ['4130', '4130'],
  ['6061', '6061-T6'],
  ['al6061', '6061-T6'],
  ['7075', '7075-T6'],
  ['al7075', '7075-T6'],
  ['5052', '5052-H32'],
  ['al5052', '5052-H32'],
  ['cfrp', 'CFRP'],
  ['carbon', 'CFRP'],
  ['fr-4', 'FR-4'],
  ['fr4', 'FR-4'],
  ['g10', 'FR-4'],
  ['copper', 'Copper'],
  ['brass', 'Brass'],
  ['delrin', 'POM'],
  ['acetal', 'POM'],
  ['pom', 'POM'],
  ['petg', 'PETG'],
  ['pla', 'PLA'],
  ['abs', 'ABS'],
  ['asa', 'ASA'],
  ['tpu', 'TPU'],
  ['nylon', 'PA'],
  ['pa12', 'PA'],
  ['pa6', 'PA'],
  ['pc', 'PC'],
]);

function normalizeKey(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '');
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isContainedIn(rootReal, targetReal) {
  const rel = path.relative(rootReal, targetReal);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function safeRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

export function getDefaultProjectConfig() {
  return {
    name: null,
    upAxis: 'z',
    build: {
      command: null,
      cwd: null,
      env: {},
      modes: ['mesh-only', 'parts', 'fast'],
      allowSegfaultAfterMarker: false,
      expectedOutputs: [],
    },
    build123d: { python: null },
    design: { notInModel: [] },
    sheet: { warningsBlock: false },
    discovery: {
      modelDirs: [],
      skipDirs: [...DEFAULT_SKIP_DIRS],
      recursiveSourceGlobs: [],
      stepBackend: 'auto',
    },
    materials: {
      densities: { ...DEFAULT_MATERIAL_DENSITIES },
      overrides: [],
      defaultMaterial: 'PLA',
    },
    bom: {
      priority: ['v2', 'hardware_csv'],
      file: 'BOM_hardware.csv',
      v2File: null,
    },
    kinematics: {
      file: null,
      urdf: null,
      studioRobot: null,
      systemToml: null,
      actuatorCatalog: null, // file name, or the catalog itself
    },
    harnesses: {
      file: null,
    },
    ecad: {
      file: null,
      originMm: null, // where a .kicad_pcb page origin sits in the assembly
      rpyRad: null,
    },
    dfm: {
      defaultProcess: 'fdm',
      cncToolRadiusMm: 1.5,
      printerBedMm: [220, 220, 250],
    },
    verify: {
      truthTable: null,
      gates: [],
    },
    configPath: null,
  };
}

function extractCustomDensities(config) {
  const mats = config?.materials;
  if (!isPlainObject(mats)) return {};
  if (isPlainObject(mats.densities)) {
    return mats.densities;
  }
  const flat = {};
  for (const [k, v] of Object.entries(mats)) {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
      flat[k] = v;
    }
  }
  return flat;
}

function lookupInMap(map, key) {
  if (!isPlainObject(map) || !key) return null;
  if (typeof map[key] === 'number' && Number.isFinite(map[key]) && map[key] > 0) {
    return { name: key, density: map[key] };
  }
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(map)) {
    if (k.toLowerCase() === lower && typeof v === 'number' && Number.isFinite(v) && v > 0) {
      return { name: k, density: v };
    }
  }
  const norm = normalizeKey(key);
  if (!norm) return null;
  for (const [k, v] of Object.entries(map)) {
    if (normalizeKey(k) === norm && typeof v === 'number' && Number.isFinite(v) && v > 0) {
      return { name: k, density: v };
    }
  }
  return null;
}

function resolveCanonicalMaterial(materialName, config = null) {
  if (typeof materialName !== 'string') return null;
  const trimmed = materialName.trim();
  if (!trimmed) return null;

  const custom = extractCustomDensities(config);
  // Check exact / case-insensitive / normalized in custom first.
  const customHit = lookupInMap(custom, trimmed);
  if (customHit) return customHit;

  // Check exact / case-insensitive / normalized in defaults.
  const defaultHit = lookupInMap(DEFAULT_MATERIAL_DENSITIES, trimmed);
  if (defaultHit) return defaultHit;

  // Resolve via alias table, checking custom overrides first for the canonical key.
  const norm = normalizeKey(trimmed);
  const canonical = MATERIAL_ALIASES.get(norm);
  if (canonical) {
    const customCanon = lookupInMap(custom, canonical);
    if (customCanon) return customCanon;
    const defaultCanon = lookupInMap(DEFAULT_MATERIAL_DENSITIES, canonical);
    if (defaultCanon) return defaultCanon;
  }

  return null;
}

export function resolveMaterialDensity(materialName, config = null) {
  const hit = resolveCanonicalMaterial(materialName, config);
  return hit ? hit.density : null;
}

function sanitizeStringArray(val, fallback) {
  if (!Array.isArray(val)) return [...fallback];
  return val.filter((x) => typeof x === 'string' && x.trim() !== '').map((x) => x.trim());
}

function mergeMaterials(base, raw) {
  if (!isPlainObject(raw)) return base;
  const out = {
    densities: { ...base.densities },
    overrides: Array.isArray(base.overrides) ? [...base.overrides] : [],
    defaultMaterial: base.defaultMaterial,
  };

  if (isPlainObject(raw.densities)) {
    for (const [k, v] of Object.entries(raw.densities)) {
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
        out.densities[k] = v;
      }
    }
  } else {
    // Allow shorthand flat density map in config.materials.
    for (const [k, v] of Object.entries(raw)) {
      if (k === 'overrides' || k === 'defaultMaterial' || k === 'densities') continue;
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
        out.densities[k] = v;
      }
    }
  }

  if (Array.isArray(raw.overrides)) {
    out.overrides = raw.overrides
      .filter((entry) => isPlainObject(entry) && typeof (entry.pattern ?? entry.regex ?? entry.match) === 'string')
      .map((entry) => ({
        pattern: entry.pattern ?? entry.regex ?? entry.match,
        flags: typeof entry.flags === 'string' ? entry.flags : 'i',
        ...(typeof entry.material === 'string' && entry.material.trim() ? { material: entry.material.trim() } : {}),
        ...(typeof entry.densityGCm3 === 'number' && Number.isFinite(entry.densityGCm3) && entry.densityGCm3 > 0
          ? { densityGCm3: entry.densityGCm3 }
          : {}),
        ...(typeof entry.process === 'string' && entry.process.trim()
          ? { process: entry.process.trim().toLowerCase() }
          : {}),
      }));
  }

  if (typeof raw.defaultMaterial === 'string' && raw.defaultMaterial.trim()) {
    out.defaultMaterial = raw.defaultMaterial.trim();
  }

  return out;
}

function mergeConfig(base, raw, configPath) {
  const out = getDefaultProjectConfig();
  if (!isPlainObject(raw)) {
    out.configPath = configPath ?? null;
    return out;
  }

  if (typeof raw.name === 'string' && raw.name.trim()) out.name = raw.name.trim();
  if (typeof raw.upAxis === 'string') {
    const ax = raw.upAxis.trim().toLowerCase();
    if (ax === 'z' || ax === 'y') out.upAxis = ax;
  }

  if (isPlainObject(raw.build)) {
    const b = raw.build;
    // A plain object gives one command per build mode
    if (typeof b.command === 'string' || Array.isArray(b.command) || isPlainObject(b.command)) out.build.command = b.command;
    if (Array.isArray(b.args)) out.build.args = sanitizeStringArray(b.args, []);
    if (typeof b.passModeArgs === 'boolean') out.build.passModeArgs = b.passModeArgs;
    if (typeof b.shell === 'boolean') out.build.shell = b.shell;
    if (typeof b.cwd === 'string' && b.cwd.trim()) out.build.cwd = b.cwd.trim();
    if (isPlainObject(b.env)) {
      const env = {};
      for (const [k, v] of Object.entries(b.env)) {
        if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
          env[k] = String(v);
        }
      }
      out.build.env = env;
    }
    if (Array.isArray(b.modes)) out.build.modes = sanitizeStringArray(b.modes, base.build.modes);
    // The build runner needs the marker text itself; true alone names no marker
    if (typeof b.allowSegfaultAfterMarker === 'boolean' || typeof b.allowSegfaultAfterMarker === 'string') {
      out.build.allowSegfaultAfterMarker = b.allowSegfaultAfterMarker;
    }
    if (Array.isArray(b.expectedOutputs)) {
      out.build.expectedOutputs = sanitizeStringArray(b.expectedOutputs, []);
    }
  }

  // Only a proposal: the server runs it after the person has seen it and agreed.
  const python = raw.build123d?.python;
  if (typeof python === 'string' || (Array.isArray(python) && python.every((s) => typeof s === 'string'))) out.build123d.python = python;

  // Names that joint cards may use although no model has them, such as a bought motor or a board of another project.
  if (Array.isArray(raw.design?.notInModel)) out.design.notInModel = sanitizeStringArray(raw.design.notInModel, []);
  if (typeof raw.sheet?.warningsBlock === 'boolean') out.sheet.warningsBlock = raw.sheet.warningsBlock;

  if (isPlainObject(raw.discovery)) {
    const d = raw.discovery;
    if (Array.isArray(d.modelDirs)) out.discovery.modelDirs = sanitizeStringArray(d.modelDirs, []);
    if (Array.isArray(d.skipDirs)) out.discovery.skipDirs = [...new Set([...DEFAULT_SKIP_DIRS, ...sanitizeStringArray(d.skipDirs, [])])]; // added to the usual ones
    if (Array.isArray(d.recursiveSourceGlobs)) {
      out.discovery.recursiveSourceGlobs = sanitizeStringArray(d.recursiveSourceGlobs, []);
    }
    if (typeof d.stepBackend === 'string') {
      const sb = d.stepBackend.trim().toLowerCase();
      if (sb === 'auto' || sb === 'ocp' || sb === 'drawexe' || sb === 'none') {
        out.discovery.stepBackend = sb;
      }
    }
  }

  if (raw.materials !== undefined) {
    out.materials = mergeMaterials(base.materials, raw.materials);
  }

  if (isPlainObject(raw.bom)) {
    const b = raw.bom;
    if (Array.isArray(b.priority)) out.bom.priority = sanitizeStringArray(b.priority, base.bom.priority);
    if (typeof b.file === 'string' && b.file.trim()) out.bom.file = b.file.trim();
    if (typeof b.v2File === 'string' && b.v2File.trim()) out.bom.v2File = b.v2File.trim();
  }

  if (isPlainObject(raw.kinematics)) {
    const k = raw.kinematics;
    for (const field of ['file', 'urdf', 'studioRobot', 'systemToml']) {
      if (typeof k[field] === 'string' && k[field].trim()) out.kinematics[field] = k[field].trim();
    }
    if (typeof k.actuatorCatalog === 'string' || Array.isArray(k.actuatorCatalog) || isPlainObject(k.actuatorCatalog)) {
      out.kinematics.actuatorCatalog = k.actuatorCatalog;
    }
  }

  if (isPlainObject(raw.harnesses) && typeof raw.harnesses.file === 'string' && raw.harnesses.file.trim()) {
    out.harnesses.file = raw.harnesses.file.trim();
  }

  if (isPlainObject(raw.ecad) && typeof raw.ecad.file === 'string' && raw.ecad.file.trim()) {
    out.ecad.file = raw.ecad.file.trim();
  }
  for (const field of ['originMm', 'rpyRad']) {
    const v = isPlainObject(raw.ecad) ? raw.ecad[field] : null;
    if (Array.isArray(v) && v.length === 3 && v.every((n) => Number.isFinite(n))) out.ecad[field] = [...v];
  }

  if (isPlainObject(raw.dfm)) {
    const d = raw.dfm;
    if (typeof d.defaultProcess === 'string' && d.defaultProcess.trim()) {
      out.dfm.defaultProcess = d.defaultProcess.trim().toLowerCase();
    }
    if (typeof d.cncToolRadiusMm === 'number' && Number.isFinite(d.cncToolRadiusMm) && d.cncToolRadiusMm > 0) {
      out.dfm.cncToolRadiusMm = d.cncToolRadiusMm;
    }
    if (Array.isArray(d.printerBedMm) && d.printerBedMm.length === 3 &&
        d.printerBedMm.every((n) => typeof n === 'number' && Number.isFinite(n) && n > 0)) {
      out.dfm.printerBedMm = [...d.printerBedMm];
    }
  }

  if (isPlainObject(raw.verify)) {
    const v = raw.verify;
    if (typeof v.truthTable === 'string' && v.truthTable.trim()) out.verify.truthTable = v.truthTable.trim();
    if (Array.isArray(v.gates)) out.verify.gates = v.gates.filter((g) => typeof g === 'string' || isPlainObject(g));
  }

  out.configPath = configPath ?? null;
  return out;
}

export function loadProjectConfig(rootDir, modelDir = null) {
  const defaults = getDefaultProjectConfig();
  if (typeof rootDir !== 'string' || !rootDir.trim()) return defaults;

  const rootReal = safeRealpath(rootDir);
  if (!rootReal) return defaults;

  const candidateDirs = [];
  const seenDirs = new Set();
  const pushDir = (dir) => {
    if (!dir || typeof dir !== 'string') return;
    const real = safeRealpath(dir);
    if (!real || seenDirs.has(real) || !isContainedIn(rootReal, real)) return;
    seenDirs.add(real);
    candidateDirs.push(real);
  };

  if (modelDir) {
    pushDir(modelDir);
    const parent = path.dirname(modelDir);
    if (parent && parent !== modelDir) pushDir(parent);
  }
  pushDir(rootReal);

  const relCandidates = ['cad-ide.json', path.join('.cad-ide', 'project.json')];

  for (const dir of candidateDirs) {
    for (const rel of relCandidates) {
      const candidate = path.join(dir, rel);
      const realFile = safeRealpath(candidate);
      if (!realFile || !isContainedIn(rootReal, realFile)) continue;
      let st;
      try {
        st = fs.statSync(realFile);
      } catch {
        continue;
      }
      if (!st.isFile() || st.size > 2_000_000) continue;
      try {
        const text = fs.readFileSync(realFile, 'utf8').replace(/^\uFEFF/, '');
        const parsed = JSON.parse(text);
        if (!isPlainObject(parsed)) continue;
        return mergeConfig(defaults, parsed, realFile);
      } catch {
        // Ignore malformed config file and keep searching.
      }
    }
  }

  return defaults;
}

function inferMaterialFromPartName(partName) {
  if (typeof partName !== 'string' || !partName.trim()) return null;
  const lower = partName.toLowerCase();
  // Match whole token boundaries separated by non-alphanumerics (preserving '+' inside tokens).
  const tokens = lower.split(/[_\s./\\,:;()[\]{}]+/).filter(Boolean);
  for (const [needle, canonical] of TOKEN_MATERIAL_RULES) {
    if (needle.includes('-') || needle.includes('+')) {
      // Check against hyphen/plus-preserving delimited segments.
      for (const tok of tokens) {
        if (tok === needle || tok.startsWith(needle + '-') || tok.endsWith('-' + needle) || tok.includes('-' + needle + '-')) {
          return canonical;
        }
      }
      continue;
    }
    const parts = lower.split(/[^a-z0-9+]+/).filter(Boolean);
    if (parts.includes(needle)) return canonical;
  }
  return null;
}

function inferProcess(material, config, manifestMeta, printMeta, overrideProcess, fromPrint = false) {
  if (overrideProcess) return overrideProcess;
  if (typeof manifestMeta?.process === 'string' && manifestMeta.process.trim()) {
    return manifestMeta.process.trim().toLowerCase();
  }
  if (typeof printMeta?.process === 'string' && printMeta.process.trim()) {
    return printMeta.process.trim().toLowerCase();
  }
  if (fromPrint && printMeta && (printMeta.plate || printMeta.bedFace || printMeta.material)) {
    return 'fdm';
  }
  const canonicalHit = resolveCanonicalMaterial(material, config);
  if (canonicalHit && MATERIAL_PROCESS[canonicalHit.name]) {
    return MATERIAL_PROCESS[canonicalHit.name];
  }
  if (typeof material === 'string' && MATERIAL_PROCESS[material]) {
    return MATERIAL_PROCESS[material];
  }
  return config?.dfm?.defaultProcess || 'fdm';
}

function defaultMaterialForProcess(process) {
  if (process === 'cnc') return '6061-T6';
  if (process === 'sheet') return '5052-H32';
  if (process === 'waterjet') return 'CFRP';
  return 'PLA';
}

export function resolvePartMaterial(partName, manifestMeta = null, printMeta = null, config = null) {
  const safeName = typeof partName === 'string' ? partName : '';
  const overrides = Array.isArray(config?.materials?.overrides) ? config.materials.overrides : [];

  // 1. Config part-name regex overrides
  for (const rule of overrides) {
    if (!rule || typeof rule.pattern !== 'string') continue;
    let re;
    try {
      re = new RegExp(rule.pattern, typeof rule.flags === 'string' ? rule.flags : 'i');
    } catch {
      continue;
    }
    if (!re.test(safeName)) continue;
    const rawMat = rule.material || manifestMeta?.material || printMeta?.material ||
      inferMaterialFromPartName(safeName) ||
      config?.materials?.defaultMaterial ||
      defaultMaterialForProcess(rule.process || config?.dfm?.defaultProcess);
    const canon = resolveCanonicalMaterial(rawMat, config);
    const material = canon ? canon.name : rawMat;
    const densityGCm3 = (typeof rule.densityGCm3 === 'number' && Number.isFinite(rule.densityGCm3) && rule.densityGCm3 > 0)
      ? rule.densityGCm3
      : (canon ? canon.density : null);
    const process = inferProcess(material, config, manifestMeta, printMeta, rule.process || null);
    return { material, densityGCm3, process };
  }

  // 2. Manifest metadata
  if (typeof manifestMeta?.material === 'string' && manifestMeta.material.trim()) {
    const rawMat = manifestMeta.material.trim();
    const canon = resolveCanonicalMaterial(rawMat, config);
    const material = canon ? canon.name : rawMat;
    const densityGCm3 = (typeof manifestMeta.densityGCm3 === 'number' && Number.isFinite(manifestMeta.densityGCm3) && manifestMeta.densityGCm3 > 0)
      ? manifestMeta.densityGCm3
      : (canon ? canon.density : null);
    const process = inferProcess(material, config, manifestMeta, printMeta, null);
    return { material, densityGCm3, process };
  }

  // 3. Print metadata (Daedalus R8 print.csv)
  if (typeof printMeta?.material === 'string' && printMeta.material.trim()) {
    const rawMat = printMeta.material.trim();
    const canon = resolveCanonicalMaterial(rawMat, config);
    const material = canon ? canon.name : rawMat;
    const densityGCm3 = (typeof printMeta.densityGCm3 === 'number' && Number.isFinite(printMeta.densityGCm3) && printMeta.densityGCm3 > 0)
      ? printMeta.densityGCm3
      : (canon ? canon.density : null);
    const process = inferProcess(material, config, manifestMeta, printMeta, null, true);
    return { material, densityGCm3, process };
  }

  // 4. Part-name token heuristic
  const inferred = inferMaterialFromPartName(safeName);
  if (inferred) {
    const canon = resolveCanonicalMaterial(inferred, config);
    const material = canon ? canon.name : inferred;
    const densityGCm3 = canon ? canon.density : null;
    const process = inferProcess(material, config, manifestMeta, printMeta, null);
    return { material, densityGCm3, process };
  }

  // 5. Project config default
  const fallbackProcess = config?.dfm?.defaultProcess || 'fdm';
  const rawDefault = (typeof config?.materials?.defaultMaterial === 'string' && config.materials.defaultMaterial.trim())
    ? config.materials.defaultMaterial.trim()
    : defaultMaterialForProcess(fallbackProcess);
  const canon = resolveCanonicalMaterial(rawDefault, config);
  const material = canon ? canon.name : rawDefault;
  const densityGCm3 = canon ? canon.density : null;
  const process = inferProcess(material, config, manifestMeta, printMeta, null);
  return { material, densityGCm3, process };
}

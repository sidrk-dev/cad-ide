// Flat patterns of parts: the <name>.sheet.json that a build123d script wrote, or a STEP file unfolded
// here on request, both judged by the shop rules.
//
// Unfolding runs only this app's own step_sheet.py, one file at a time, and keeps its results in a
// temporary folder outside the project, keyed by the content of the STEP file. A result is therefore
// never read back from a place that the project can write to.
import { createHash } from 'node:crypto';
import { lstat, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runProcess } from './b123d-env.mjs';
import { meshFacts } from './design/metrics.mjs';
import { parseStlTriangles } from './geometry-verify.mjs';
import { sheetMismatch } from './sheet-match.mjs';
import { bendDataFor, evaluateSheetRules, loadShop } from './sheet-rules.mjs';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'b123d', 'step_sheet.py');
const UNFOLD_TIMEOUT_MS = 10 * 60_000;
const MAX_SHEET_BYTES = 8 * 1024 * 1024;
const FRESH_TOLERANCE_MS = 2000; // a Git checkout writes the files of one part within moments, in any order
const FIRST_K = 0.4; // only to measure the thickness; the shop's own value is used for the result

const coded = (code, message) => Object.assign(new Error(message), { code });
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const isInside = (base, file) => {
  const rel = path.relative(base, file);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};

/** A regular file inside root, as { file, mtimeMs, size }, or null. */
async function fileInside(root, file) {
  try {
    const st = await lstat(file);
    if (!st.isFile()) return null;
    const real = await realpath(file);
    return isInside(await realpath(root), real) ? { file: real, mtimeMs: st.mtimeMs, size: st.size } : null;
  } catch {
    return null;
  }
}

const stemOf = (file) => path.join(path.dirname(file), path.basename(file, path.extname(file)));

/**
 * `part` is { name, material, meshFile, stepFile }: absolute paths, stepFile null to look beside the
 * mesh, and material null when the project does not name one. `root` is the project or trial folder.
 */
export function createSheetService({ shopRoot, getPython, run = runProcess, warningsBlock = () => false }) {
  const hashes = new Map(); // STEP file -> { stamp, hash }
  const results = new Map(); // key -> { sheet, dxf }, or { sheet: null, reason }
  const matches = new Map(); // hashes of a mesh and of its sheet -> why they do not belong together, or null
  let busy = null; // { key, promise }
  let tempDir = null;

  /** The STEP file of exactly this part. Never "the first STEP file in the folder". */
  async function stepOf(root, part) {
    if (part.stepFile) return fileInside(root, part.stepFile);
    if (!part.meshFile) return null;
    for (const ext of ['.step', '.stp']) {
      const found = await fileInside(root, stemOf(part.meshFile) + ext);
      if (found) return found;
    }
    return null;
  }

  /** The sheet file beside the part: { sheet, dxf }, { reason } when it cannot be used, or null. */
  async function sheetBeside(root, part, step) {
    const stem = stemOf(part.meshFile ?? part.stepFile);
    const file = await fileInside(root, `${stem}.sheet.json`);
    if (!file) return null;
    const label = path.basename(file.file);
    const mesh = part.meshFile ? await fileInside(root, part.meshFile) : null;
    const newest = Math.max(mesh?.mtimeMs ?? 0, step?.mtimeMs ?? 0);
    if (file.mtimeMs + FRESH_TOLERANCE_MS < newest) return { reason: `${label} is older than the part it describes. Build the part again` };
    if (file.size > MAX_SHEET_BYTES) return { reason: `${label} is too large to read` };
    let sheet;
    try { sheet = JSON.parse(await readFile(file.file, 'utf8')); } catch { return { reason: `${label} is not valid JSON` }; }
    if (sheet?.schema !== 1 || (sheet.unfoldable !== false && !sheet.flat)) return { reason: `${label} is not a sheet file of this version` };
    const dxf = sheet.dxfFile === `${path.basename(stem)}.dxf` ? await fileInside(root, `${stem}.dxf`) : null;
    return { sheet, dxf: dxf?.file ?? null };
  }

  function judge(part, found) {
    const shop = loadShop(shopRoot);
    const sheet = { ...found.sheet, name: part.name, material: found.sheet.material ?? part.material ?? null, dxfFile: found.dxf ? `${part.name}.dxf` : null };
    const several = sheet.unfoldable === false && Array.isArray(sheet.solids); // undecided, not failed
    const { status, findings, reason } = several ? { status: 'skipped', findings: [], reason: sheet.reason } : evaluateSheetRules(sheet, shop, { warningsBlock: warningsBlock() });
    return { sheet, status, findings, reason, shop: { id: shop.id, name: shop.name ?? null, source: shop.source, readOn: shop.readOn } };
  }

  async function meshProblem(part, sheet, fresh) {
    if (!part.meshFile || !sheet.flat) return null; // the STEP file is the part itself
    if (path.extname(part.meshFile).toLowerCase() !== '.stl') return 'The mesh is not an STL file, so its flat pattern cannot be compared with it';
    let mesh;
    try { mesh = await meshFacts(part.meshFile, { fresh }); } catch (err) { return `The mesh cannot be compared with its flat pattern: ${err.message}`; }
    const key = `${mesh.sha256}:${sha256(JSON.stringify([sheet.flat, sheet.thicknessMm, sheet.kFactor]))}`;
    if (!matches.has(key)) {
      if (matches.size > 2000) matches.clear();
      const { triangles } = parseStlTriangles(await readFile(part.meshFile));
      matches.set(key, sheetMismatch(sheet, mesh, triangles));
    }
    return matches.get(key);
  }

  async function hashOf({ file, mtimeMs, size }, fresh = false) {
    const stamp = `${mtimeMs}:${size}`;
    if (fresh || hashes.get(file)?.stamp !== stamp) hashes.set(file, { stamp, hash: sha256(await readFile(file)) });
    return hashes.get(file).hash;
  }
  const keyOf = (hash, part, solid) => sha256(JSON.stringify([hash, part.material, solid ?? null, sha256(JSON.stringify(loadShop(shopRoot)))]));

  /**
   * What is known now, without running anything. `solid` picks one of several solids in a STEP file;
   * `fresh` reads the STEP file again even when its time and size are those of last time.
   */
  async function find(root, part, { solid = null, fresh = false } = {}) {
    const step = await stepOf(root, part);
    const beside = await sheetBeside(root, part, step);
    const none = (reason, canUnfold = false) => ({ payload: { sheet: null, status: 'skipped', findings: [], reason, shop: null, canUnfold }, dxf: null });
    /** A flat pattern of another shape than the mesh proves nothing about the part. */
    const answer = async (found) => {
      const wrong = await meshProblem(part, found.sheet, fresh);
      return wrong ? none(wrong) : { payload: { ...judge(part, found), canUnfold: false }, dxf: found.dxf };
    };
    if (beside?.sheet) return answer(beside);
    const why = beside?.reason ? `${beside.reason}. ` : '';
    if (!step) return none(`${why}There is no STEP file of this part to unfold`);
    if (!part.material) {
      return none(`${why}The bend data depends on the material, and the project does not name one for this part. Set it in manifest.json, or in materials.overrides of cad-ide.json`);
    }
    const kept = results.get(keyOf(await hashOf(step, fresh), part, solid));
    if (!kept) return none(`${why}This part has not been unfolded yet`, true);
    if (!kept.sheet) return none(kept.reason);
    return answer(kept);
  }

  async function runScript(python, step, part, solid, kFactor) {
    tempDir ??= await mkdtemp(path.join(os.tmpdir(), 'cad-ide-sheets-'));
    const out = await mkdtemp(path.join(tempDir, 'out-'));
    const result = await run([python], ['-B', SCRIPT, '--step', step, '--out', out, '--name', 'part', '--k-factor', String(kFactor),
      '--material', part.material, ...(solid ? ['--solid', String(solid)] : [])], { timeoutMs: UNFOLD_TIMEOUT_MS });
    if (result.timedOut) throw coded('UNFOLD_FAILED', `Unfolding was stopped after ${UNFOLD_TIMEOUT_MS / 60_000} minutes`);
    if (result.code !== 0) {
      let why = result.stderr.trim().split(/\r?\n/).pop() || result.error?.message || `exit code ${result.code}`;
      try { why = JSON.parse(why).message; } catch { /* plain text */ }
      throw coded('UNFOLD_FAILED', `The STEP file could not be unfolded: ${why}`);
    }
    const sheet = JSON.parse(await readFile(path.join(out, 'part.sheet.json'), 'utf8'));
    return { sheet, dxf: sheet.dxfFile ? path.join(out, 'part.dxf') : null };
  }

  /** Two runs when the shop's K-factor differs, because the row is chosen by the measured thickness. */
  async function unfoldStep(step, part, solid) {
    const env = await getPython();
    if (!env.ok) throw coded('NO_BUILD123D', `Unfolding needs build123d: ${env.reason}`);
    const first = await runScript(env.python, step, part, solid, FIRST_K);
    if (first.sheet.unfoldable === false || !first.sheet.flat.bends?.length) return first;
    const { kFactor, reason } = bendDataFor(loadShop(shopRoot), part.material, first.sheet.thicknessMm);
    if (kFactor === null || kFactor === undefined) {
      // A flat made with a guessed K-factor has the wrong size, so there is none to show or cut.
      return { sheet: null, dxf: null, reason: `Its flat size depends on the shop's bend data: ${reason}` };
    }
    return kFactor === FIRST_K ? first : runScript(env.python, step, part, solid, kFactor);
  }

  return {
    find,
    /** Unfold the STEP file of a part, then answer as find() does. */
    async unfold(root, part, { solid = null } = {}) {
      if (solid !== null && !(Number.isInteger(solid) && solid > 0)) throw coded('BAD_REQUEST', 'solid must be a number from the list, counted from 1');
      const before = await find(root, part, { solid });
      if (!before.payload.canUnfold) {
        if (before.payload.sheet) return before;
        throw coded('CANNOT_UNFOLD', before.payload.reason);
      }
      const step = await stepOf(root, part);
      const key = keyOf(await hashOf(step), part, solid);
      if (busy && busy.key !== key) throw coded('BUSY', 'Another part is being unfolded. Try again when it is done');
      busy ??= { key, promise: unfoldStep(step.file, part, solid).then((r) => { results.set(key, r); }).finally(() => { busy = null; }) };
      await busy.promise;
      return find(root, part, { solid });
    },
    async dispose() {
      if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

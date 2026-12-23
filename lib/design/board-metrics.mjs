// Metrics of a KiCad board, from kicad-cli 10 JSON reports.
//
// Ways to make a count fall without fixing the board, and what shows it:
// - Excluding an item: it keeps its severity and gains "excluded": true, so it
//   is still counted here, and again in .exclusions.
// - Setting a rule to "ignore" in .kicad_pro: listed under ignored_checks.
// - "(severity ignore)" in .kicad_dru: kicad-cli does not report it at all, so
//   the file is read here and added to .ignoredRules.
// - Lowering a rule to a warning, smaller net-class or board minimums, or an
//   edited ERC pin table: only .warnings and .rulesSha256 move.
// - A broken .kicad_pro or .kicad_dru: kicad-cli falls back to defaults without
//   a word, so the affected values are null.
// - A missing schematic (parity) or sub-sheet (ERC): kicad-cli reports zero
//   items and exits 0, so those values are null too.
//
// What this does NOT catch: anything that is a design edit, such as a no-connect
// flag, a net tie, a pad's own clearance or an item deleted from both files. The
// Git diff shows those. A kicadCli path that points at a program which prints
// clean reports is believed, so take it from the IDE's settings and never from
// a file in the project. Paths are used as given; the caller must contain them.
import { spawn } from 'node:child_process';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { canonicalJson, serialize, sha256 } from './log.mjs';

const RULE_SETTINGS = [['board', 'design_settings'], ['erc'], ['net_settings'], ['text_variables']];
const UNITS = { sha256: 'sha256', rulesSha256: 'sha256' };
const MAX_OUTPUT = 100_000;

// ---------- s-expressions ----------

// Nested arrays of strings, or null when brackets or quotes do not match.
export function parseSexpr(text) {
  const root = [];
  const stack = [root];
  const token = /\s+|#[^\n]*|\(|\)|"((?:[^"\\]|\\.)*)"|([^\s()"]+)/gy;
  let end = 0;
  for (let m = token.exec(text); m; m = token.exec(text)) {
    end = token.lastIndex;
    if (m[0] === '(') {
      const list = [];
      stack.at(-1).push(list);
      stack.push(list);
    } else if (m[0] === ')') {
      stack.pop();
      if (!stack.length) return null;
    } else if (m[1] !== undefined) stack.at(-1).push(m[1].replace(/\\(.)/g, '$1'));
    else if (m[2] !== undefined) stack.at(-1).push(m[2]);
  }
  return end === text.length && stack.length === 1 ? root : null;
}

export const childrenNamed = (list, name) => list.filter((x) => Array.isArray(x) && x[0] === name);

// ---------- project files ----------

async function readText(file) {
  try {
    return (await readFile(file, 'utf8')).replace(/\r\n/g, '\n');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

// The settings that decide what counts as an error, for one project stem.
async function readRules(stem) {
  const name = path.basename(stem);
  const proText = await readText(`${stem}.kicad_pro`);
  const druText = await readText(`${stem}.kicad_dru`);
  let pro = null;
  if (proText !== null) {
    try { pro = JSON.parse(proText); } catch { /* reported below */ }
    if (!pro || typeof pro !== 'object') return { error: `${name}.kicad_pro is not readable, so KiCad would use default rules` };
  }
  let ignored = 0;
  if (druText !== null) {
    const tree = parseSexpr(druText);
    if (!tree || !tree.every((x) => Array.isArray(x) && ['version', 'rule'].includes(x[0]))) {
      return { error: `${name}.kicad_dru is not readable, so KiCad would drop its rules` };
    }
    ignored = childrenNamed(tree, 'rule').filter((rule) => childrenNamed(rule, 'severity').some((s) => s[1] === 'ignore')).length;
  }
  const settings = RULE_SETTINGS.map((keys) => keys.reduce((v, k) => v?.[k], pro) ?? null);
  return { error: null, ignored, content: [settings, druText] };
}

/** Rules whose severity differs between two .kicad_pro files, as text such as "clearance: error, now warning". */
export function severityChanges(before, after) {
  const read = (text) => {
    try {
      const pro = JSON.parse(text);
      return { ...pro?.board?.design_settings?.rule_severities, ...pro?.erc?.rule_severities };
    } catch { return {}; }
  };
  const [was, is] = [read(before), read(after)];
  return [...new Set([...Object.keys(was), ...Object.keys(is)])].sort()
    .filter((rule) => was[rule] !== is[rule])
    .map((rule) => `${rule}: ${was[rule] ?? 'default'}, now ${is[rule] ?? 'default'}`);
}

// Why a schematic cannot be trusted to be complete, or null.
async function schematicProblem(file) {
  const dir = path.dirname(file);
  const seen = new Set();
  const visit = async (sheet) => {
    const full = path.resolve(sheet);
    if (seen.has(full)) return null;
    seen.add(full);
    const text = await readText(full);
    if (text === null) return `Schematic file ${path.basename(full)} is missing`;
    const tree = parseSexpr(text);
    const top = tree && childrenNamed(tree, 'kicad_sch')[0];
    if (!top) return `Schematic file ${path.basename(full)} is not readable`;
    for (const child of childrenNamed(top, 'sheet')) {
      const name = childrenNamed(child, 'property').find((p) => p[1] === 'Sheetfile' || p[1] === 'Sheet file')?.[2];
      if (!name) return `A sheet in ${path.basename(full)} names no file`;
      const problem = await visit(path.resolve(path.dirname(full), name.replaceAll('${KIPRJMOD}', dir)));
      if (problem) return problem;
    }
    return null;
  };
  return visit(file);
}

// ---------- kicad-cli ----------

function runTool(kicadCli, args, { cwd, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const child = spawn(kicadCli, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    try { if (child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* best effort */ }
    let output = '';
    const collect = (chunk) => { if (output.length < MAX_OUTPUT) output += chunk; };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`kicad-cli did not finish in ${timeoutMs / 1000} s`));
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error(err.code === 'ENOENT' ? 'kicad-cli was not found' : `kicad-cli could not start: ${err.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}

const isItemList = (v) => Array.isArray(v) && v.every((x) => x && typeof x.type === 'string' && typeof x.severity === 'string');

// One report: { report, output } or { error }. The input must not change while
// it is read, and the .kicad_prl that kicad-cli rewrites is put back.
async function runReport({ input, args, kicadCli, run, timeoutMs }) {
  if (!kicadCli) return { error: 'kicad-cli is not set up' };
  const before = await readText(input);
  if (before === null) return { error: `${path.basename(input)} is missing` };
  const prl = input.replace(/\.[^.]*$/, '.kicad_prl');
  const prlBefore = await readFile(prl).catch(() => null);
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'cad-ide-kicad-'));
  try {
    const out = path.join(tmp, 'report.json');
    // Not in the board's folder: Windows also looks for DLLs there, and kicad-cli without a usable
    // profile writes its settings into the working folder, which would dirty the project.
    const { code, output } = await run(kicadCli, [...args, '--format', 'json', '--severity-all', '--output', out, input], { cwd: tmp, timeoutMs });
    if (code !== 0) return { error: `kicad-cli stopped with code ${code}: ${output.trim().slice(0, 300)}` };
    let report;
    try { report = JSON.parse(await readFile(out, 'utf8')); } catch { return { error: 'kicad-cli wrote no readable report' }; }
    if (await readText(input) !== before) return { error: `${path.basename(input)} changed while it was being checked` };
    if (path.basename(String(report?.source ?? '')) !== path.basename(input)) return { error: 'The report is for another file' };
    if (!['error', 'warning', 'exclusion'].every((s) => report.included_severities?.includes(s))) return { error: 'The report leaves out some severities' };
    if (!Array.isArray(report.ignored_checks)) return { error: 'The report does not say which rules are ignored' };
    return { report, output };
  } catch (err) {
    return { error: err.message };
  } finally {
    await rm(tmp, { recursive: true, force: true });
    if (prlBefore) await writeFile(prl, prlBefore);
    else await rm(prl, { force: true });
  }
}

// Schematic parity comes back as an empty list when it never ran, so the count
// kicad-cli prints for it is needed as proof.
function parityProblem({ report, output }) {
  const printed = /(\d+) schematic parity issues/.exec(output)?.[1];
  if (Number(printed ?? NaN) === report.schematic_parity.length) return null;
  return 'kicad-cli did not confirm that it compared the board with the schematic';
}

const countSeverity = (items, severity) => items.filter((x) => x.severity === severity).length;
const countExcluded = (items) => items.filter((x) => x.excluded === true).length;

// ---------- metrics ----------

// Metrics named board.<file name>.<key>. All counts include excluded items.
// ignoredRules, warnings and exclusions cover ERC too when a schematic is given.
// Extra keys beyond the counts: warnings, and rulesSha256, a hash of the rule
// settings and custom rules. File hashes use LF line endings, so a checkout with
// CRLF gives the same value.
export async function boardMetrics({ boardPath, schematicPath = null, kicadCli, timeoutMs = 120_000, run = runTool }) {
  const board = path.resolve(boardPath);
  const stem = board.replace(/\.kicad_pcb$/, '');
  const schematic = schematicPath ? path.resolve(schematicPath) : null;
  const schStem = schematic?.replace(/\.kicad_sch$/, '') ?? stem;
  const metrics = {};
  const set = (key, value, reason, source) => {
    metrics[`board.${path.basename(stem)}.${key}`] = { value: reason ? null : value, unit: UNITS[key] ?? 'count', source, ...(reason ? { reason } : {}) };
  };

  const boardText = await readText(board);
  set('sha256', boardText !== null && sha256(boardText), boardText === null && `${path.basename(board)} is missing`, 'board file');

  const rules = await readRules(stem);
  const schRules = schStem === stem ? rules : await readRules(schStem);
  const rulesError = rules.error ?? schRules.error;
  set('rulesSha256', !rulesError && sha256(canonicalJson([rules.content, schStem === stem ? null : schRules.content])), rulesError, 'rule settings and custom rules');

  const schError = schematic ? await schematicProblem(schematic) : 'No schematic was given';
  const call = (input, args) => serialize('kicad-cli', () => runReport({ input, args, kicadCli, run, timeoutMs }));

  let drc = rules.error ? { error: rules.error } : await call(board, ['pcb', 'drc', '--schematic-parity']);
  if (!drc.error && ![drc.report.violations, drc.report.unconnected_items, drc.report.schematic_parity].every(isItemList)) drc = { error: 'The board report is incomplete' };
  let erc = schError || schRules.error ? { error: schError ?? schRules.error } : await call(schematic, ['sch', 'erc']);
  if (!erc.error && !(Array.isArray(erc.report.sheets) && erc.report.sheets.length && erc.report.sheets.every((s) => isItemList(s?.violations)))) erc = { error: 'The schematic report is incomplete' };
  if (!rulesError && canonicalJson([await readRules(stem), await readRules(schStem)]) !== canonicalJson([rules, schRules])) {
    drc = erc = { error: 'The rule settings changed while the board was being checked' };
  }

  const { violations = [], unconnected_items: unconnected = [], schematic_parity: parity = [] } = drc.report ?? {};
  const ercItems = erc.error ? [] : erc.report.sheets.flatMap((s) => s.violations);
  // A project without a schematic still has DRC totals.
  const eitherError = drc.error ?? (schematic ? erc.error : null);
  const parityError = drc.error ?? schError ?? (schStem !== stem ? 'KiCad compares a board only with the schematic of the same name' : null) ?? parityProblem(drc);

  const drcSource = `kicad-cli ${drc.report?.kicad_version ?? ''} pcb drc`.replace('  ', ' ');
  const ercSource = `kicad-cli ${erc.report?.kicad_version ?? ''} sch erc`.replace('  ', ' ');
  const both = schematic ? `${drcSource} and sch erc` : drcSource;
  const all = [...violations, ...unconnected, ...parity, ...ercItems];
  set('drcErrors', countSeverity(violations, 'error'), drc.error, drcSource);
  set('unconnected', unconnected.length, drc.error, drcSource);
  set('parity', parity.length, parityError, drcSource);
  set('ercErrors', countSeverity(ercItems, 'error'), erc.error, ercSource);
  set('warnings', countSeverity([...violations, ...ercItems], 'warning'), eitherError, both);
  set('exclusions', countExcluded(all), eitherError, both);
  const ignored = (drc.report?.ignored_checks.length ?? 0) + (erc.report?.ignored_checks.length ?? 0) + (rules.ignored ?? 0);
  set('ignoredRules', ignored, eitherError, both);
  return metrics;
}

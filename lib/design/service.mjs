// Joins the design review modules to a project: what the routes in routes.mjs do.
//
// Limits, approvals, settings and the shop table always come from the main project. A trial is measured
// from the files of its commit, written to a folder outside the project (commit-tree.mjs), and never
// from its working folder. Scores and builds live in this process alone, so there is no file to forge
// them in, and accepting measures and scores again.
//
// What this does NOT protect against: any program on this computer can call the local server, and can
// say it is the person. `by` is the name that this user set (person.mjs), not proof of who clicked.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { findProgram } from '../find-program.mjs';
import { buildTriangleBvh, parseStlTriangles } from '../geometry-verify.mjs';
import { listPartScripts } from '../b123d-build.mjs';
import { personOf, setPerson } from '../person.mjs';
import { looseKey, sameForm } from '../plain-text.mjs';
import { runGit } from '../safe-git.mjs';
import { checkPins, compareBoards, readBoard } from './board-diff.mjs';
import { boardMetrics, severityChanges } from './board-metrics.mjs';
import { createBuiltRecord } from './built-record.mjs';
import {
  approveCard, blockedParts, cardHash, cardPairs, cardParts, cardState, disputedApprovals, listCards, missingParts, saveCard, withdrawApproval,
} from './cards.mjs';
import { evaluateLocked, lockChecks, lockState, readLock, readProjectChecks } from './checks.mjs';
import { exportCommit, readFilesOf, sha256Of, walkFiles, writeInside } from './commit-tree.mjs';
import { apartFrom, goneFrom, groupsOf, lostPairs } from './coverage.mjs';
import { checkJoint, jointSide } from './joint-checks.mjs';
import { appendLog, readLog, repairLog, serialize, verifyLog } from './log.mjs';
import { matingRisks } from './mating.mjs';
import { homeOf, homesFrom, measure, meshFacts, partFacts, partsByName, scriptOf, wantedBy } from './metrics.mjs';
import { diffOf, jointTouched, pictureFor } from './part-diffs.mjs';
import { buildReviewPacket, listFindings, proposeCheck, resolveFinding, submitFindings } from './reviews.mjs';
import { sectionMesh } from './section.mjs';
import { summarize } from './summary.mjs';
import { DATA_FILE, createTrialBuilds, isInput, isMesh } from './trial-build.mjs';
import { acceptTrial, listTrials, openRepo, readTrial, readyForTrial, rejectTrial, scoreTrial, startHash, startTrial } from './trials.mjs';

const PRINT_FOLDERS = new Set(['stl', 'printable_stl', 'printable_3mf']); // the same parts again, turned for the print bed
const BOARD_DEPTH = 4;
const coded = (code, message, extra) => Object.assign(new Error(message), { code }, extra);
const listed = (names, max = 5) => names.slice(0, max).join(', ') + (names.length > max ? ` and ${names.length - max} more` : '');
const hashOf = (value) => createHash('sha256').update(value).digest('hex');
const boardOf = (name) => /^board\.(.+)\.[^.]+$/.exec(name)?.[1] ?? null;
const isText = (v) => typeof v === 'string' && v.trim() !== '';
const MESH_OR_STEP = /\.(stl|obj|glb|gltf|ply|3mf|step|stp)$/i;
/** Names one answer of a card, to find it again at the end of a trial. */
const answerKey = (cardId, { a, b, what, name }) => JSON.stringify([cardId, a, b, what, name]);

/** kicad-cli from the user's setting, PATH or the usual Windows folders. Never from the project. */
function findKicad(root) {
  const own = process.env.CAD_IDE_KICAD_CLI;
  if (own) return findProgram(own, { projectDir: root });
  const onPath = findProgram('kicad-cli', { projectDir: root });
  if (onPath || process.platform !== 'win32') return onPath;
  const homes = [process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'KiCad'), process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'KiCad')];
  for (const home of homes.filter(Boolean)) {
    let versions = [];
    try { versions = readdirSync(home); } catch { continue; }
    for (const version of versions.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))) {
      const file = path.join(home, version, 'bin', 'kicad-cli.exe');
      if (existsSync(file)) return file;
    }
  }
  return null;
}

/**
 * `scan(dir, { steps })` lists the models of a folder as [{ label, kind, path, snap }]; `robotOf(dir, model)`
 * reads its robot file; `config()` is the main project's config; `runBuild(dir)` runs the project's own
 * build command there, or is null when it has none; `buildScript(dir, script)` runs one build123d part;
 * `modelLabels(dir)` names the models of a folder without reading them.
 */
export function createDesignService({ root, scan, modelLabels, robotOf, config, densityOf, sheets, runBuild, buildScript, ignoredDirs }) {
  const by = async () => (await personOf(root)).name;
  const jointCache = new Map(); // hashes of a card and two meshes -> rows
  const scores = new Map(); // trial id -> { score, metrics, results, facts }
  const builds = createTrialBuilds();
  const built = createBuiltRecord(root);
  const startingBoards = new Map(); // "commit:board" -> metrics
  const boardCache = new Map(); // board file -> { stamp, metrics }
  let building = false;

  // ---------- models ----------

  /** Models of a folder. STEP files are converted only when some name is not found without them. */
  async function modelsOf(dir, names = []) {
    const keep = (models) => models.filter((m) => !PRINT_FOLDERS.has(path.basename(m.label).toLowerCase()));
    const models = keep(await scan(dir, { steps: false }));
    const known = partsByName(models);
    if (models.length && names.every((n) => known.has(n))) return models;
    return [...models, ...(await scan(dir, { steps: true })).filter((m) => m.kind === 'step')];
  }

  async function boardFiles(dir) {
    const found = [];
    const walk = async (folder, depth) => {
      for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
        if (entry.name.startsWith('.') || ignoredDirs().has(entry.name)) continue;
        const full = path.join(folder, entry.name);
        if (entry.isDirectory() && depth < BOARD_DEPTH) await walk(full, depth + 1);
        else if (entry.isFile() && entry.name.endsWith('.kicad_pcb')) found.push(full);
      }
    };
    await walk(dir, 0);
    return found;
  }
  const stemOf = (board) => path.basename(board, '.kicad_pcb');

  /** Answers what a board of a folder is, by its name, for checkPins. */
  async function boardReader(dir) {
    const boards = new Map();
    for (const file of await boardFiles(dir)) {
      const key = looseKey(stemOf(file));
      boards.set(key, boards.has(key) ? { problem: `more than one board is called ${stemOf(file)}` } : readBoard(await readFile(file, 'utf8')));
    }
    return (name) => boards.get(looseKey(name)) ?? null;
  }

  /** Everything a card can name: parts of all models, and boards. */
  async function knownNames(dir, names) {
    const [models, boards] = await Promise.all([modelsOf(dir, names), boardFiles(dir)]);
    return new Set([...partsByName(models).keys(), ...boards.map(stemOf), ...notInModel()]);
  }
  const notInModel = () => config().design?.notInModel ?? [];

  // ---------- metrics ----------

  async function boardsOf(dir, wanted, fresh) {
    const out = {};
    if (!wanted.anyBoard) return out;
    const all = await boardFiles(dir);
    const kicadCli = findKicad(root);
    for (const stem of new Set(all.map(stemOf))) {
      if (!wanted.board(stem)) continue;
      const files = all.filter((f) => stemOf(f) === stem);
      const fail = (reason) => { for (const name of wanted.names.filter((n) => n.startsWith(`board.${stem}.`))) out[name] = { value: null, unit: /sha256$/i.test(name) ? 'sha256' : 'count', reason, source: null }; };
      if (files.length > 1) { fail(`${files.length} boards are called ${stem}`); continue; }
      const schematic = files[0].replace(/\.kicad_pcb$/, '.kicad_sch');
      const near = (await readdir(path.dirname(files[0]))).filter((n) => /\.kicad_\w+$/.test(n)).sort();
      const stamp = JSON.stringify(await Promise.all(near.map(async (n) => {
        const st = await stat(path.join(path.dirname(files[0]), n));
        return [n, st.size, st.mtimeMs];
      })));
      const cached = boardCache.get(files[0]);
      if (!fresh && cached?.stamp === stamp) { Object.assign(out, cached.metrics); continue; }
      if (!kicadCli) { fail('kicad-cli was not found. Install KiCad, or set CAD_IDE_KICAD_CLI for the server'); continue; }
      const metrics = await boardMetrics({ boardPath: files[0], schematicPath: existsSync(schematic) ? schematic : null, kicadCli });
      if (dir === root) boardCache.set(files[0], { stamp, metrics });
      Object.assign(out, metrics);
    }
    return out;
  }

  /** Files of the folder that Git holds, as absolute paths, or null when there is no repository. */
  const trackedFiles = async (dir) => {
    const { ok, stdout } = await runGit(dir, ['ls-files', '-z'], { projectDir: root }).catch(() => ({ ok: false }));
    return ok ? new Set(stdout.split('\0').filter(Boolean).map((f) => path.resolve(dir, f))) : null;
  };

  const sheetPart = (part) => ({ name: part.name, material: part.materialGiven, meshFile: part.modelKind === 'step' ? null : part.absPath, stepFile: part.modelKind === 'step' ? part.modelPath : null });

  const partNamesIn = (names) => [...names].map((n) => n.split('.').slice(0, -1).join('.')).filter((n) => n && !/^(board|joint|geometry|cards?)(\.|$)/.test(n));
  const modelToShow = (models) => models.find((m) => m.kind !== 'step') ?? models[0] ?? null;

  /**
   * Metrics of a folder. `names` is null for all that are quick to get. For a trial, `commit` holds
   * { models, primary, homes, modelProblem, reasonOf(part) }: what is judged was fixed when the trial started.
   */
  async function metricsOf(dir, names, { fresh = false, commit = null } = {}) {
    const wanted = wantedBy(names, { everything: commit !== null });
    const isMain = dir === root;
    const [models, cards, scripts, tracked, labels] = await Promise.all([
      commit?.models ?? modelsOf(dir, partNamesIn(names ?? [])), listCards(root), commit ? [] : listPartScripts(dir), commit ? null : trackedFiles(dir), wanted.geometry ? modelLabels(dir) : [],
    ]);
    const read = new Set(models.filter((m) => m.kind !== 'step').map((m) => m.label));
    const scriptState = new Map(scripts.map((s) => [s.file, s.state]));
    return measure({
      models, wanted, cards, fresh, missed: labels.filter((l) => !read.has(l) && !PRINT_FOLDERS.has(path.basename(l).toLowerCase())),
      ...(commit ? { primary: commit.primary, homes: commit.homes, modelProblem: commit.modelProblem } : {}),
      boards: (w) => boardsOf(dir, w, fresh),
      parts: {
        materialOf: (part) => part.materialGiven,
        densityOf,
        sheetOf: async (part) => {
          try { return (await sheets.find(dir, sheetPart(part), { fresh })).payload; } catch (err) { return { sheet: null, status: 'skipped', findings: [], reason: err.message }; }
        },
        staleReason: (part) => {
          if (commit) return commit.reasonOf(part);
          const script = scriptOf(part, dir);
          // Files that Git wrote have no useful times, and a commit of both is the person's own statement.
          if (!script || scriptState.get(script) !== 'out of date' || tracked?.has(part.absPath)) return null;
          return `${script} changed after the last build. Build the part again`;
        },
      },
      robot: async () => {
        const model = commit ? commit.primary : modelToShow(models);
        if (!model) return { robot: null };
        const here = await robotOf(dir, model);
        if (isMain || !here.robot) return here;
        // Masses and limits in a robot file are typed in, not measured, so a trial may not improve them.
        const mainModel = (await modelsOf(root)).find((m) => m.label === model.label);
        const main = mainModel ? await robotOf(root, mainModel) : null;
        return main?.robot?.revision === here.robot.revision ? here
          : { ...here, refused: 'The trial changes the robot file, whose masses and limits are typed in, not measured. Change it in the main project' };
      },
    });
  }

  async function lockedNames(extra = []) {
    let locked = [];
    try { locked = (await readLock(root))?.checks ?? []; } catch { /* reported by lockState */ }
    const project = await readProjectChecks(root);
    return new Set([...locked, ...project.checks].map((c) => c.metric).concat(extra.filter(isText)));
  }

  // ---------- cards ----------

  async function cards() {
    const [{ cards: list, errors, approvals }, disputed] = await Promise.all([listCards(root), disputedApprovals(root)]);
    const missing = list.length ? missingParts(list, await knownNames(root, list.flatMap(cardParts))) : [];
    const boardOf = list.some((c) => c.kind === 'electrical') ? await boardReader(root) : null;
    return {
      cards: list.map((card) => ({
        card, state: cardState(card, approvals), hash: cardHash(card), errors: [], pairs: cardPairs(card),
        ...(card.kind === 'electrical' ? { pinCheck: checkPins(card, boardOf, cardPairs(card)) } : {}),
        missing: missing.filter((m) => m.cardId === card.id).map(({ part, reason }) => ({ part, reason })),
      })),
      errors,
      approvals: approvals.entries,
      approvalProblem: approvals.problem,
      disputed,
      mating: matingRisks(list, errors),
    };
  }

  async function section(id, index) {
    const { cards: list, errors } = await listCards(root);
    const card = list.find((c) => c.id === id);
    if (!card) {
      const broken = errors.find((e) => e.cardId === id);
      throw broken ? coded('INVALID_CARD', broken.message) : coded('NOT_FOUND', `Card "${id}" not found`);
    }
    const pair = cardPairs(card)[index];
    if (!pair) throw coded('BAD_REQUEST', `Card "${id}" has no pair ${index}`);
    if (!pair.section) throw coded('BAD_REQUEST', 'An electrical card has no section plane');
    const models = await modelsOf(root, [pair.a, pair.b]);
    // Coordinates are shared inside one model only, so both sides should come from the same one.
    const together = homeOf(models, pair.a, pair.b).model;
    const known = partsByName(together ? [together] : models);
    const cut = async (name) => {
      const none = (reason) => ({ loops: [], open: 0, openChains: [], reason });
      const entry = known.get(name);
      if (!entry) return none(`The model has no part called ${name}`);
      if (entry.problem) return none(entry.problem);
      if (entry.part.format !== 'stl') return none(`${entry.part.where} is not an STL mesh`);
      const { triangles } = parseStlTriangles(await readFile(entry.part.absPath));
      return sectionMesh(triangles, pair.section);
    };
    return { a: await cut(pair.a), b: await cut(pair.b), ...(together ? {} : { note: 'The parts are in different models, so their positions may not agree' }) };
  }

  /**
   * A mechanical card against the solids of a folder: { rows, holesStated, planned }. `reasonOf(part)` says
   * why a part cannot be used, and `homes` where each pair is looked at. A pair whose parts are not there
   * yet gives a row that says so.
   */
  async function jointRows(card, dir, models = null, reasonOf = () => null, homes = null) {
    const pairs = cardPairs(card).map((pair, i) => ({ ...pair, main: i === 0 }));
    models ??= await modelsOf(dir, cardParts(card));
    const rows = [];
    for (const pair of pairs) {
      const open = (why) => rows.push({ what: 'pair', name: `${pair.a} and ${pair.b}`, card: null, model: null, status: 'open', words: [why], a: pair.a, b: pair.b });
      const home = homeOf(models, pair.a, pair.b, homes);
      const why = reasonOf({ name: pair.a, ...home.files?.[0] }) ?? reasonOf({ name: pair.b, ...home.files?.[1] }) ?? home.why;
      if (why) { open(why); continue; }
      const { files } = home;
      if (files.some((p) => p.format !== 'stl')) { open('Only STL meshes can be measured'); continue; }
      try {
        const key = [cardHash(card), JSON.stringify(pair), ...(await Promise.all(files.map((p) => meshFacts(p.absPath)))).map((f) => f.sha256)].join(':');
        if (!jointCache.has(key)) {
          const sides = [];
          for (const p of files) {
            sides.push(jointSide(buildTriangleBvh(parseStlTriangles(await readFile(p.absPath)).triangles)));
            await new Promise(setImmediate);
          }
          if (jointCache.size > 300) jointCache.delete(jointCache.keys().next().value);
          jointCache.set(key, checkJoint(card, pair, ...sides));
        }
        rows.push(...jointCache.get(key));
      } catch (err) { open(`It could not be measured: ${err.message}`); }
    }
    return { rows, holesStated: card.holes !== undefined, planned: card.planned ?? null };
  }

  /** The same for the main project, for a card on screen. */
  async function jointCheck(id) {
    const { cards: list, errors } = await listCards(root);
    const card = list.find((c) => c.id === id);
    if (!card) {
      const broken = errors.find((e) => e.cardId === id);
      throw broken ? coded('INVALID_CARD', broken.message) : coded('NOT_FOUND', `Card "${id}" not found`);
    }
    if (card.kind !== 'mechanical') return { rows: [], holesStated: true, planned: null };
    return jointRows(card, root);
  }

  /** What the cards could tell about a folder when a trial started: answered rows, and pins that were not compared. */
  async function cardAnswers(dir, models, reasonOf) {
    const { cards: list } = await listCards(root);
    const rows = [];
    const homes = [];
    for (const card of list.filter((c) => c.kind === 'mechanical')) {
      for (const { a, b } of cardPairs(card)) {
        const { held } = homeOf(models, a, b);
        if (held.length) homes.push({ a, b, models: held });
      }
      rows.push(...(await jointRows(card, dir, models, reasonOf)).rows.filter((r) => r.status !== 'open').map((r) => answerKey(card.id, r)));
    }
    const electrical = list.filter((c) => c.kind === 'electrical');
    const boardOf = electrical.length ? await boardReader(dir) : null;
    return { rows, homes, pinsOpen: electrical.flatMap((card) => checkPins(card, boardOf, cardPairs(card)).open.map((why) => `${card.id}: ${why}`)), pinCards: electrical.map((c) => c.id) };
  }

  // ---------- checks ----------

  async function checks() {
    const [state, project, log] = await Promise.all([lockState(root), readProjectChecks(root), verifyLog(root)]);
    let locked = [];
    try { locked = (await readLock(root))?.checks ?? []; } catch { /* state says "tampered" */ }
    const names = await lockedNames();
    const metrics = names.size ? await metricsOf(root, names) : {};
    const { results } = await evaluateLocked(root, metrics);
    // Before the first lock there are only proposals; the panel lists them as not judged.
    return { checks: state.state === 'none' ? project.checks : locked, projectChecks: project.checks, results, lockState: state, log };
  }

  // ---------- trials ----------

  const openTrial = async (id) => {
    const trial = await readTrial(root, id);
    if (trial.status !== 'open') throw coded('TRIAL_REFUSED', `Trial ${id} is already ${trial.status}.`, { reason: 'trial-closed' });
    return trial;
  };
  const withScore = (trial) => {
    const kept = trial.status === 'open' ? scores.get(trial.id) : null;
    const { score: closed, latest: ignored, design, ...rest } = trial;
    return { ...rest, score: trial.status === 'open' ? kept?.score ?? null : closed ?? null, latest: kept ? { metrics: kept.metrics, results: kept.results } : null };
  };

  /** Names that measuring needs at least: those of the locked limits, the goal and what may get worse. */
  const namesFor = (goal, mayWorsen) => lockedNames([goal?.metric, ...(Array.isArray(mayWorsen) ? mayWorsen : [])]);

  /**
   * What a trial starts from, measured on the project's last commit. Files that Git does not hold, such
   * as built meshes, are added from the project folder, because there the person has them on screen.
   */
  async function startingPoint(repo, names) {
    const tree = await exportCommit(repo.top, repo.baseCommit, { prefix: repo.prefix });
    try {
      const skip = ignoredDirs();
      const inGit = new Set([...tree.files.keys()].map((f) => sameForm(f).toLowerCase()));
      const loose = new Set((await walkFiles(root, (name) => name.startsWith('.') || skip.has(name))).files
        .filter((f) => DATA_FILE.test(f) && !inGit.has(sameForm(repo.prefix + f).toLowerCase())));
      for (const file of loose) await writeInside(tree.projectDir, file, await readFile(path.join(root, file)));

      const [models, labels, plan, scripts] = await Promise.all([modelsOf(tree.projectDir, partNamesIn(names)), modelLabels(tree.projectDir), buildPlan(tree.projectDir), listPartScripts(root)]);
      const primary = modelToShow(models);
      const facts = await partFacts(models, tree.projectDir, (part) => part.materialGiven);
      const unkept = facts.filter((f) => loose.has(f.file));
      const nobodyBuilds = unkept.filter(({ part, file }) => !plan || (plan.kind === 'scripts' && !scripts.some((s) => file === `${s.outDir}/${s.name}.stl` && s.name === part)));
      if (nobodyBuilds.length) {
        throw coded('TRIAL_REFUSED', `These meshes are not in Git, and nothing in the project builds them, so a trial could not be measured: ${listed(nobodyBuilds.map((f) => f.file))}. Commit them, or set build.command in cad-ide.json. Then start the trial again`, { reason: 'not-in-git', files: nobodyBuilds.map((f) => f.file) });
      }
      const old = new Map(scripts.filter((s) => s.state === 'out of date').map((s) => [`${s.outDir}/${s.name}.stl`, `${s.file} changed after the last build. Build the part again`]));
      const reasonOf = (part) => {
        const file = path.relative(tree.projectDir, part.absPath).replace(/\\/g, '/');
        return loose.has(file) ? old.get(file) ?? null : null;
      };
      const metrics = await metricsOf(tree.projectDir, names, { fresh: true, commit: { models, primary, modelProblem: null, reasonOf } });
      const answers = await cardAnswers(tree.projectDir, models, (part) => (part.absPath ? reasonOf(part) : null));
      return { metrics, design: { model: primary?.label ?? null, models: labels, parts: facts, notInGit: unkept.map((f) => f.file), compared: groupsOf(models), answers } };
    } finally {
      await tree.dispose();
    }
  }

  /** Whether the record of a trial is the one that was written when it started. */
  async function assertAsStarted(trial) {
    const log = await readLog(root);
    const started = log.events.findLast((e) => e.type === 'trial.started' && e.trialId === trial.id);
    if (!trial.design || started?.startSha256 !== startHash(trial)) {
      throw coded('TRIAL_REFUSED', `The record of trial ${trial.id} is not the one that was written when it started. Reject this trial and start a new one`, { reason: 'record-changed' });
    }
    if (!trial.design.compared || !trial.design.answers?.homes) throw coded('TRIAL_REFUSED', `Trial ${trial.id} was started by an earlier version, which did not record which parts it compared. Reject it and start a new one`, { reason: 'record-old' });
  }

  /** Board metrics at the start, for a board that nobody asked about until the trial changed it. */
  async function boardAtStart(repo, trial, board) {
    const key = `${trial.baseCommit}:${board}`;
    if (!startingBoards.has(key)) {
      const tree = await exportCommit(repo.top, trial.baseCommit, { prefix: repo.prefix });
      try {
        startingBoards.set(key, await boardsOf(tree.projectDir, wantedBy([`board.${board}.sha256`]), true));
      } finally {
        await tree.dispose();
      }
    }
    return startingBoards.get(key);
  }

  /** What a trial does to the rules that its boards are checked by, as [{ board, changes }]. */
  async function ruleChanges(repo, trial, tree, before, after) {
    const out = [];
    const files = trial.changedFiles.filter((f) => /\.kicad_\w+$/.test(f));
    const there = new Set([...tree.files.keys()].filter((f) => f.endsWith('.kicad_pcb')).map(stemOf));
    for (const board of new Set(files.map((f) => path.posix.basename(f).replace(/\.kicad_\w+$/, '')))) {
      if (!there.has(board)) continue; // a deleted board has no rules
      const of = (metrics, key) => metrics[`board.${board}.${key}`]?.value ?? null;
      const changes = [];
      const own = files.filter((f) => path.posix.basename(f).startsWith(`${board}.`));
      const settings = own.filter((f) => /\.kicad_(pro|dru)$/.test(f));
      for (const file of settings.filter((f) => f.endsWith('.kicad_pro'))) {
        const old = await runGit(repo.top, ['cat-file', 'blob', `${trial.baseCommit}:${file}`]);
        changes.push(...severityChanges(old.ok ? old.stdout : null, await readFile(path.join(tree.dir, file), 'utf8').catch(() => null)));
      }
      const [was, is] = [of(before, 'rulesSha256'), of(after, 'rulesSha256')];
      if (was === null || is === null) { if (settings.length) changes.push('the rule files changed, and their effect could not be measured'); }
      else if (was !== is && !changes.length) changes.push('the limits or custom rules are different');
      for (const [key, words] of [['exclusions', 'excluded reports'], ['ignoredRules', 'ignored rules']]) {
        const [a, b] = [of(before, key), of(after, key)];
        if (a !== b) changes.push(`${words} go from ${a ?? 'not known'} to ${b ?? 'not known'}`);
      }
      if (changes.length) out.push({ board, changes });
    }
    return out;
  }

  /** Reads files as they were at the start of a trial and as its commit has them, checked against their hashes. */
  function reader(repo, trial, dir = null) {
    const { prefix } = repo;
    const kept = new Map();
    const right = (data, fact) => (data && sha256Of(data) === fact.sha256 ? data : null);
    return async (which, fact) => {
      const key = `${which}:${fact.file}`;
      if (kept.has(key)) return kept.get(key);
      let data = null;
      if (which === 'after' && dir) data = await readFile(path.join(dir, fact.file)).catch(() => null);
      else {
        const file = prefix + fact.file;
        data = right((await readFilesOf(repo.top, which === 'before' ? trial.baseCommit : trial.headCommit, [file])).get(file), fact);
        // A built file that Git does not hold is still in the project folder, unless it was built again.
        if (!data && which === 'before') data = right(await readFile(path.join(root, fact.file)).catch(() => null), fact);
        if (!data && which === 'after') data = right((await builds.outputs(trial.id)).find((o) => o.file === file)?.data ?? null, fact);
      }
      if (kept.size > 12) kept.delete(kept.keys().next().value);
      kept.set(key, data);
      return data;
    };
  }

  /** Changed mesh files that are no part of a model, such as those turned for printing. */
  async function looseMeshes(repo, trial, tree, known, read) {
    const { prefix } = repo;
    const files = trial.changedFiles.filter((f) => f.startsWith(prefix) && isMesh(f) && !known.has(f.slice(prefix.length)));
    const old = await readFilesOf(repo.top, trial.baseCommit, files);
    const out = [];
    for (const file of files) {
      const rel = file.slice(prefix.length);
      const is = tree.files.get(file);
      const was = old.get(file);
      if (!is || !was) { out.push({ file: rel, state: is ? 'added' : 'deleted' }); continue; }
      const [before, after] = [{ file: rel, sha256: sha256Of(was) }, { file: rel, sha256: is.sha256, ...await meshFacts(path.join(tree.dir, file)).catch(() => ({})) }];
      out.push({ file: rel, state: 'changed', before, after, diff: await diffOf(before, after, read) });
    }
    return out;
  }

  /** What happened to each board whose files changed, as [{ board, state, words, fits, nets, rules }]. */
  async function boardChanges(repo, trial, tree, rules, named) {
    const files = trial.changedFiles.filter((f) => f.endsWith('.kicad_pcb'));
    const old = await readFilesOf(repo.top, trial.baseCommit, files);
    const out = new Map();
    for (const file of files) {
      const board = stemOf(file);
      const [was, is] = [old.get(file), tree.files.has(file)];
      if (!is && [...tree.files.keys()].some((f) => f !== file && stemOf(f) === board && f.endsWith('.kicad_pcb'))) { out.set(file, { board, state: 'changed', words: [`${file} is gone, and another board of that name is there`], fits: true, nets: true }); continue; }
      out.set(file, !is ? { board, state: 'deleted', words: [], fits: true, nets: true }
        : !was ? { board, state: 'added', words: ['it is new'], fits: true, nets: true }
          : { board, state: 'changed', ...compareBoards(was.toString('utf8'), await readFile(path.join(tree.dir, file), 'utf8'), named) });
    }
    const list = [...out.values()];
    for (const { board, changes } of rules) {
      const own = list.find((b) => b.board === board);
      if (own) own.rules = changes; else list.push({ board, state: 'changed', words: [], fits: false, nets: false, rules: changes });
    }
    return list;
  }

  /** Which joints of approved cards the changes reach, for the summary. */
  async function jointsOf(approved, trial, facts, diffs, unknownParts, boards, read) {
    const [old, now] = [new Map(trial.design.parts.map((p) => [p.part, p])), new Map(facts.map((p) => [p.part, p]))];
    const out = new Map();
    for (const card of approved) {
      const own = boards.filter((b) => b.state === 'changed' && (card.kind === 'electrical' ? b.nets || b.fits : b.fits) && cardParts(card).some((n) => looseKey(n) === looseKey(b.board))).map((b) => b.board);
      const pairs = [];
      for (const { a, b } of cardPairs(card)) {
        if (card.kind !== 'mechanical' || [a, b].some((n) => unknownParts.has(n))) continue;
        const [x, y] = [a, b].map((n) => ({ before: old.get(n), after: now.get(n), diff: diffs.get(n) ?? null }));
        if (!x.diff && !y.diff) continue;
        const whole = [x, y].every((s) => s.before && s.after);
        // A board has no mesh here, so a change beside it cannot be shown to be far away.
        pairs.push({ a, b, touched: whole ? await jointTouched(x, y, read) : [x, y].some((s) => s.diff && !['same', 'coarser'].includes(s.diff.kind)) });
      }
      out.set(card.id, { pairs, boards: [...new Set(own)] });
    }
    return out;
  }

  /** Which part each project file belongs to, from the parts before and after. */
  function ownersOf(facts, scripts) {
    const owners = new Map();
    for (const { part, file } of facts) {
      const stem = file.slice(0, -path.posix.extname(file).length);
      for (const name of [file, `${stem}.step`, `${stem}.stp`, `${stem}.dxf`, `${stem}.sheet.json`]) owners.set(name.toLowerCase(), part);
    }
    for (const script of scripts) owners.set(script.file.toLowerCase(), script.name);
    return owners;
  }

  /** Meshes of parts are named with their part, so the list of other files leaves them out. */
  const shownElsewhere = (rel, inside, ...lists) => (inside && isMesh(rel)) || lists.some((l) => l.some((p) => p.file === rel));

  /** Why a goal on overlaps or gaps is met only by comparing fewer parts, or null. */
  function lessCompared({ goal, baseline, design }, metrics, left) {
    if (!left.length || !goal.metric.startsWith('geometry.')) return null;
    const gone = [...new Set(left.map((l) => (l.model === design.model ? l.part : `${l.part} of ${l.model}`)))];
    const isGone = (model, part) => left.some((l) => l.model === (model ?? design.model) && l.part === part);
    const [was, is] = [baseline.metrics[goal.metric], metrics[goal.metric]];
    if (typeof was?.value !== 'number' || typeof is?.value !== 'number') return null;
    const said = (way) => `${goal.metric} went ${way} only because ${listed(gone)} ${gone.length > 1 ? 'are' : 'is'} not compared any more. Delete parts in a trial with another goal.`;
    // Which gap was the smallest is not known, so any gone part may have been in it.
    if (goal.metric === 'geometry.minClearanceMm') return goal.direction === 'up' ? said('up') : null;
    const theirs = (was.pairs ?? []).filter((p) => !p.allowed && (isGone(p.model, p.a) || isGone(p.model, p.b))).length;
    return goal.direction === 'down' && was.value - theirs - is.value < goal.minDelta ? said('down') : null;
  }

  /** Measure and judge the commit of a trial. */
  async function judge(id) {
    const trial = await openTrial(id); // before measuring: the score belongs to the commit read here
    const nothing = (score) => ({ trial, score: { ...score, summary: null, needsBuild: false }, metrics: {}, results: [], hashes: new Map() });
    if (trial.problem || !trial.headCommit) return nothing(scoreTrial({ ...trial }, {}));
    await assertAsStarted(trial);
    if (trial.headCommit === trial.baseCommit) {
      const why = trial.uncommitted.length ? `Nothing is committed on the trial branch. Commit ${listed(trial.uncommitted)} there, then score.` : 'Nothing is committed on the trial branch. Commit the change in the trial folder, then score.';
      return nothing({ accept: false, reasons: [why], trialId: trial.id, commit: trial.headCommit });
    }
    const repo = await openRepo(root);
    const { prefix } = repo;
    const { design } = trial;
    const skip = ignoredDirs();
    const tree = await exportCommit(repo.top, trial.headCommit, { prefix });
    try {
      const dir = tree.projectDir;
      const [state, plan, scripts] = await Promise.all([lockState(root), buildPlan(dir), listPartScripts(dir)]);
      const build = await builds.apply(trial, tree, {
        prefix, plan, expected: design.notInGit, skip: (name) => skip.has(name),
        scripts: plan?.kind === 'scripts' ? new Map(scripts.map((s) => [`${s.outDir}/${s.name}.stl`, s.file])) : new Map(),
      });
      const there = new Set([...tree.files.keys()].filter((f) => f.endsWith('.kicad_pcb')).map(stemOf));
      const boards = [...new Set(trial.changedFiles.filter((f) => /\.kicad_\w+$/.test(f)).map((f) => path.posix.basename(f).replace(/\.kicad_\w+$/, '')))].filter((b) => there.has(b));
      const names = await namesFor(trial.goal, trial.mayWorsen);
      const wanted = new Set([...names, ...boards.map((b) => `board.${b}.sha256`)]);
      const [found, labels] = await Promise.all([modelsOf(dir, partNamesIn(names)), modelLabels(dir)]);
      // In the order of the start, so that a new folder with a copy of a name does not come before the part.
      const place = (m) => { const at = design.models.indexOf(m.label); return at < 0 ? Infinity : at; };
      const models = found.map((m) => [place(m), m]).sort(([a], [b]) => (a === b ? 0 : a - b)).map(([, m]) => m);
      const primary = models.find((m) => m.label === design.model) ?? null;
      const homes = homesFrom(design.answers.homes);
      const facts = await partFacts(models, dir, (part) => part.materialGiven);

      // Parts whose files do not count, by name. They are not deleted: nobody knows what they are now.
      const unknownParts = new Map();
      for (const [file, why] of build.problems) {
        const own = [...facts, ...design.parts].find((f) => f.file === file);
        if (own) unknownParts.set(own.part, why);
        else if (isMesh(file)) unknownParts.set(sameForm(path.posix.basename(file, path.posix.extname(file))), why);
      }
      const firstProblem = build.everything ?? [...build.problems.values()][0] ?? null;
      const modelProblem = firstProblem ?? (primary ? null : `The trial has no model folder ${design.model}, which it was started with`);
      const metrics = await metricsOf(dir, wanted, {
        fresh: true, commit: { models, primary, homes, modelProblem, reasonOf: (part) => build.everything ?? unknownParts.get(part.name) ?? null },
      });
      for (const [name, reason] of unknownParts) {
        for (const [key, { unit }] of Object.entries({ ...trial.baseline.metrics, ...metrics })) if (key.startsWith(`${name}.`)) metrics[key] = { value: null, unit, reason, source: null };
      }
      const { results } = await evaluateLocked(root, metrics);
      let locked = [];
      try { locked = (await readLock(root))?.checks ?? []; } catch { /* lockState refuses */ }

      // ---- what changed
      const before = { ...trial.baseline.metrics };
      for (const board of boards) if (!Object.hasOwn(before, `board.${board}.sha256`)) Object.assign(before, await boardAtStart(repo, trial, board));
      const rules = await ruleChanges(repo, trial, tree, before, metrics);
      const { cards: list, errors, approvals } = await listCards(root);
      const owners = ownersOf([...facts, ...design.parts], scripts);
      const carded = new Set(list.flatMap(cardParts));
      const old = new Map(design.parts.map((p) => [p.part, p.sha256]));
      const now = new Map(facts.map((p) => [p.part, p.sha256]));
      const touched = new Set([...old.keys(), ...now.keys(), ...unknownParts.keys()].filter((name) => old.get(name) !== now.get(name) || unknownParts.has(name)));
      const others = [];
      let all = false; // a file that belongs to no single part counts for all of them
      for (const file of trial.changedFiles) {
        if (trial.guardedChanges.includes(file)) continue; // refused for itself
        const rel = file.startsWith(prefix) ? file.slice(prefix.length) : file;
        const board = /([^/]+)\.kicad_\w+$/.exec(rel)?.[1];
        const owner = owners.get(rel.toLowerCase());
        const state = !tree.files.has(file) ? ' (deleted)' : /\.(step|stp|dxf)$/i.test(rel) && owner && !build.built ? ' (not compared with the mesh)' : '';
        if (!shownElsewhere(rel, file.startsWith(prefix), facts, design.parts)) others.push(rel + state);
        if (owner) touched.add(owner);
        else if (board && carded.has(board)) touched.add(board);
        else if (isInput(rel) && !build.built) all = true; // after a build the meshes themselves say what changed
      }
      if (all) for (const part of carded) touched.add(part);
      const approved = list.filter((card) => cardState(card, approvals) === 'approved');
      const read = reader(repo, trial, dir);
      const diffs = new Map();
      const startOf = new Map(design.parts.map((p) => [p.part, p]));
      for (const p of facts) {
        const was = startOf.get(p.part);
        if (was && was.sha256 !== p.sha256 && !unknownParts.has(p.part)) diffs.set(p.part, await diffOf(was, p, read));
      }
      const meshes = await looseMeshes(repo, trial, tree, new Set([...facts, ...design.parts].map((p) => p.file)), read);
      const relOf = (absPath) => path.relative(dir, absPath).replace(/\\/g, '/');
      const inModels = new Map(models.flatMap((m) => m.snap.parts.map((p) => [relOf(p.absPath), p.name])));
      const boardList = await boardChanges(repo, trial, tree, rules, approved.flatMap((c) => [c.a.ref, c.b.ref]).filter(isText));
      const joints = await jointsOf(approved, trial, facts, diffs, unknownParts, boardList, read);
      const pinChecks = [];
      const electrical = approved.filter((c) => c.kind === 'electrical');
      if (electrical.length) {
        const boardOf = await boardReader(dir);
        for (const card of electrical) pinChecks.push({ card, ...checkPins(card, boardOf, cardPairs(card)) });
      }
      const changedBoards = new Set(boardList.map((b) => looseKey(b.board)));
      // What really is different; only cards of these parts are held against the solids and the model.
      const different = new Set([...diffs].filter(([, d]) => !['same', 'coarser'].includes(d.kind)).map(([name]) => looseKey(name)));
      // Another file of the same name, in another model, may be the one that a card is about.
      for (const { file, diff } of meshes) {
        if (diff && ['same', 'coarser'].includes(diff.kind)) continue;
        const name = inModels.get(file) ?? sameForm(path.posix.basename(file, path.posix.extname(file)));
        if (!old.has(name) && !now.has(name)) continue;
        different.add(looseKey(name));
        touched.add(name);
      }
      for (const name of [...old.keys()].filter((n) => !now.has(n)).concat([...now.keys()].filter((n) => !old.has(n)), [...unknownParts.keys()])) different.add(looseKey(name));
      const concerns = (card) => cardParts(card).some((n) => different.has(looseKey(n)) || changedBoards.has(looseKey(n)));
      const jointRowsOf = new Map();
      for (const card of approved.filter((c) => c.kind === 'mechanical' && concerns(c))) {
        jointRowsOf.set(card.id, (await jointRows(card, dir, models, (part) => (unknownParts.has(part.name) ? 'It has to be built first' : null), homes)).rows);
      }
      // What was compared at the start must be compared now, wherever the files went. A build that is still
      // to come has its own reason.
      const newFiles = [];
      const changedMeshes = trial.changedFiles.filter((f) => f.startsWith(prefix) && MESH_OR_STEP.test(f));
      const dropped = changedMeshes.filter((f) => !tree.files.has(f)).map((f) => f.slice(prefix.length));
      if (!firstProblem) {
        const files = changedMeshes.filter((f) => tree.files.has(f));
        const had = await readFilesOf(repo.top, trial.baseCommit, files);
        const gone = new Set(design.compared.flatMap((g) => g.parts).filter((n) => !now.has(n)));
        const stem = (f) => sameForm(path.posix.basename(f, path.posix.extname(f)));
        newFiles.push(...[...tree.files.keys()].filter((f) => f.startsWith(prefix) && MESH_OR_STEP.test(f) && ((files.includes(f) && !had.has(f)) || gone.has(stem(f)))).map((f) => f.slice(prefix.length)).filter((f) => !inModels.has(f)));
      }
      const had = design.parts.map((p) => p.part);
      const unbuilt = new Set(unknownParts.keys());
      const lost = firstProblem ? [] : lostPairs({ start: design.compared, models, had, unknown: unbuilt, newFiles, dropped });
      const apart = apartFrom({ start: design.compared, had, models, main: design.model }).map((g) => ({ ...g, parts: g.parts.map(({ name, absPath }) => ({ name, file: relOf(absPath) })) }));
      const summary = summarize({
        commit: trial.headCommit, compared: groupsOf(models),
        before: design.parts.filter((p) => !unknownParts.has(p.part)), after: facts.filter((p) => !unknownParts.has(p.part)),
        diffs, meshes, apart, joints, jointRows: jointRowsOf, boards: boardList.map(({ board, state, words, rules: own }) => ({ board, state, words, ...(own ? { rules: own } : {}) })),
        pins: pinChecks.filter(({ card, open }) => open.length && cardParts(card).some((n) => changedBoards.has(looseKey(n)))).map(({ card, open }) => ({ cardId: card.id, words: open })),
        metricsBefore: before, metricsAfter: metrics, files: others,
        models: { added: labels.filter((l) => !design.models.includes(l)), removed: design.models.filter((l) => !labels.includes(l)) },
        notes: [...tree.notes, build.unchecked, design.notInGit.length ? `The starting values of ${listed(design.notInGit)} come from files that are not in Git` : null].filter(Boolean),
      });

      // ---- what stands against it
      const blocked = await blockedParts(root, touched, { sourceDir: dir });
      if (approved.length) {
        const known = new Set([...now.keys(), ...unknownParts.keys(), ...(await boardFiles(dir)).map(stemOf)]);
        for (const name of notInModel()) known.add(name);
        // A misspelt name protects nothing, so it blocks a trial that changes the other parts of its card.
        for (const { cardId, part, reason } of missingParts(approved.filter(concerns), known)) blocked.push({ part, cardId, reason });
      }
      for (const [cardId, rows] of jointRowsOf) {
        for (const row of rows) {
          const { name, status, words, a, b, what } = row;
          const own = { part: `${a} and ${b}`, cardId };
          if (status === 'fail') blocked.push({ ...own, reason: `${name}: ${words.join('; ')}` });
          if (status !== 'open' || firstProblem) continue;
          // An answer that is not there any more is no pass.
          const had = design.answers.rows.map((key) => JSON.parse(key)).filter((k) => k[0] === cardId && k[1] === a && k[2] === b && (what === 'pair' || (k[3] === what && k[4] === name))).map((k) => k[4]);
          if (had.length) blocked.push({ ...own, reason: `${listed(had)} ${had.length > 1 ? 'were' : 'was'} checked at the start and ${had.length > 1 ? 'are' : 'is'} not now: ${words.join('; ')}` });
        }
      }
      const pinsBefore = new Set(design.answers.pinsOpen);
      for (const { card, open } of pinChecks.filter((c) => design.answers.pinCards.includes(c.card.id))) {
        for (const why of open.filter((w) => !pinsBefore.has(`${card.id}: ${w}`))) blocked.push({ part: card.a.part, cardId: card.id, reason: `Its pins were checked at the start and are not now: ${why}` });
      }
      if (!firstProblem) for (const [key, was] of Object.entries(trial.baseline.metrics)) {
        const cardId = /^card\.(.+)\.(gapMm|largestGapMm|overlaps)$/.exec(key)?.[1];
        const is = metrics[key];
        if (!cardId || was.value === null || !is || is.value !== null || blocked.some((b) => b.cardId === cardId)) continue;
        blocked.push({ part: list.find((c) => c.id === cardId)?.a.part, cardId, reason: `${key} had a value at the start and has none now: ${is.reason}` });
      }
      for (const { card, wrong } of pinChecks.filter((c) => concerns(c.card))) for (const why of wrong) blocked.push({ part: card.a.part, cardId: card.id, reason: `The pin map is wrong: ${why}` });
      if (errors.length && !blocked.length) for (const e of errors.filter((x) => !x.parts)) blocked.push({ part: null, cardId: e.cardId, reason: e.message });
      const extra = [build.everything, ...new Set(build.problems.values())].filter(Boolean).slice(0, 5).map((why) => `${why}.`);
      extra.push(...lost.slice(0, 5).map((l) => `${l.words}.`), ...(lost.length > 5 ? [`${lost.length - 5} more groups of parts are not compared any more.`] : []));
      const less = lessCompared(trial, metrics, goneFrom(design.compared, models, unbuilt));
      if (less) extra.push(less);
      // One file that cannot be compared stops the count for all parts, so its loss is no silent matter either.
      const [hits, hitsBefore] = [metrics, trial.baseline.metrics].map((m) => m['geometry.interferences']);
      if (!firstProblem && typeof hitsBefore?.value === 'number' && hits?.value === null && design.compared.some((g) => g.parts.filter((n) => now.has(n)).length > 1)
        && !results.some((r) => r.status === 'skipped' && r.reason?.includes(hits.reason))) extra.push(`Overlaps were counted at the start and cannot be counted now: ${hits.reason}.`);
      const goal = metrics[trial.goal.metric];
      if (!firstProblem && goal?.value === null && goal.reason) extra.push(`${trial.goal.metric} could not be measured: ${goal.reason}.`);
      if (rules.some(({ board }) => board === boardOf(trial.goal.metric))) {
        extra.push(`The trial changes the rules of board ${boardOf(trial.goal.metric)}, so ${trial.goal.metric} does not show that the board got better. Undo the rule change in the trial, or make it in the main project and start a new trial.`);
      }
      const score = scoreTrial(trial, { metrics, results, checks: locked, blocked, lockState: state, extra });
      return { trial, score: { ...score, summary, needsBuild: Boolean(plan && firstProblem) }, metrics, results, hashes: tree.files, facts, meshes };
    } finally {
      await tree.dispose();
    }
  }

  async function keepScore(id) {
    const { score, metrics, results, hashes, facts = [], meshes = [] } = await judge(id);
    scores.set(id, { score, metrics, results, facts, meshes });
    return { score, hashes };
  }

  /** Merged files whose bytes on disk are not the measured ones. Line ends of text files may differ. */
  async function unlikeMeasured(files, hashes, top) {
    const out = [];
    for (const file of files.filter((f) => DATA_FILE.test(f) && hashes.has(f))) {
      const data = await readFile(path.join(top, file)).catch(() => null);
      if (!data || (hashOf(data) !== hashes.get(file).sha256
        && hashOf(Buffer.from(data.toString('latin1').replace(/\r\n/g, '\n'), 'latin1')) !== hashes.get(file).sha256)) out.push(file);
    }
    return out;
  }

  /** What a build of a folder runs, or null when the project has nothing to run. */
  async function buildPlan(dir) {
    const command = config().build?.command;
    if (command) return { kind: 'command', runs: [Array.isArray(command) ? command.join(' ') : typeof command === 'string' ? command : JSON.stringify(command)] };
    const scripts = await listPartScripts(dir).catch(() => []);
    return scripts.length ? { kind: 'scripts', runs: scripts.map((s) => s.file) } : null;
  }

  /**
   * The same for the button of a trial, with the commit it builds and the changed scripts. The hash ties
   * the click to what was on screen.
   */
  async function trialPlan(trial) {
    if (!trial.headCommit || trial.problem) return null;
    const plan = await buildPlan(trial.projectDir);
    if (!plan) return null;
    const shown = { ...plan, commit: trial.headCommit, changed: trial.changedFiles.filter(isInput) };
    return { ...shown, sha256: hashOf(JSON.stringify(shown)) };
  }

  const oneBuild = async (work) => {
    if (building) throw coded('BUSY', 'Another build is running');
    building = true;
    try { return await work(); } finally { building = false; }
  };

  async function buildTrial(id, planSha256) {
    const trial = await openTrial(id);
    if (trial.problem || !existsSync(trial.projectDir)) throw coded('TRIAL_REFUSED', trial.problem ?? 'The trial folder is gone. Reject this trial and start a new one', { reason: 'trial-folder' });
    const plan = await trialPlan(trial);
    if (!plan) throw coded('BAD_REQUEST', 'There is nothing to build. Set build.command in cad-ide.json, or add a parts/<name>_part.py');
    if (plan.sha256 !== planSha256) throw coded('COMMAND_CHANGED', 'The trial changed since its build was shown. Look at it again');
    const { top, prefix } = await openRepo(root);
    return oneBuild(() => builds.build(trial, {
      top, prefix,
      run: async (dir) => {
        if (plan.kind === 'command') return runBuild(dir);
        const outputs = [];
        let ok = true;
        for (const script of await listPartScripts(dir)) {
          const one = await buildScript(dir, script);
          ok &&= one.ok;
          outputs.push(`${script.file}: ${one.ok ? 'built' : 'failed'}${one.output ? `\n${one.output}` : ''}`);
        }
        return { ok, output: outputs.join('\n') };
      },
    }));
  }
  /** What one click has to run after a merge, for built files that Git does not hold. */
  async function rebuildPlan(outdated) {
    const plan = await buildPlan(root);
    if (!plan) return null;
    const files = outdated.map((o) => o.file);
    if (plan.kind === 'command') return { kind: 'command', runs: plan.runs, files };
    const parts = (await listPartScripts(root)).filter((s) => files.some((f) => f.startsWith(`${s.outDir}/${s.name}.`)));
    return parts.length ? { kind: 'scripts', runs: parts.map((s) => s.file), parts: parts.map((s) => s.name), files } : null;
  }

  /** Scoring reads what a build writes, so the two take turns. */
  const inTurn = (id, work) => serialize(`${root}#trial:${id}`, work);

  async function trialSource(trialId) {
    if (trialId === null || trialId === undefined) return root;
    const trial = await readTrial(root, trialId);
    if (!existsSync(trial.projectDir)) throw coded('NOT_FOUND', `The folder of trial "${trialId}" is gone`);
    return trial.projectDir;
  }

  return {
    cards,
    section,
    jointCheck,
    checks,
    person: () => personOf(root),
    setPerson: async (name) => { await setPerson(name); return personOf(root); },
    saveCard: (card) => saveCard(root, card),
    approve: async (id, expectedHash) => approveCard(root, id, { by: await by(), expectedHash }),
    withdraw: async (id) => withdrawApproval(root, id, { by: await by() }),
    lock: async (expectSha256) => { const lock = await lockChecks(root, { by: await by(), expectSha256 }); return { by: lock.by, lockedAt: lock.lockedAt, sha256: (await lockState(root)).sha256 }; },
    repair: async (sha256) => repairLog(root, { by: await by(), expectSha256: sha256 }),
    readLog: () => readLog(root),
    /** Every metric that is quick to get, and the slow ones that a check already uses. */
    metrics: async () => ({ metrics: { ...await metricsOf(root, null), ...await metricsOf(root, await lockedNames()) } }),
    /** A part of a trial's folder; `model` is the main project's id of the same model. */
    findPart: async (dir, name, model) => {
      const models = await modelsOf(dir, [name]);
      const own = models.filter((m) => m.label === model);
      for (const list of [own, models]) {
        for (const m of list) {
          const part = m.snap.parts.find((p) => p.id === name || p.name === name);
          if (part) return sheetPart({ ...part, modelKind: m.kind, modelPath: m.path });
        }
      }
      return null;
    },
    trialSource,

    async trials() {
      let list;
      try {
        list = await listTrials(root);
      } catch (err) {
        if (err.reason === 'no-repository') return { trials: [], errors: [], buildWarnings: [], rebuild: null, person: await personOf(root) };
        throw err;
      }
      const { different, outdated } = await built.state();
      return {
        person: await personOf(root),
        buildWarnings: different,
        rebuild: outdated.length ? await rebuildPlan(outdated) : null,
        errors: list.errors,
        trials: await Promise.all(list.trials.map(async (trial) => ({ ...withScore(trial), ...(trial.status === 'open' ? { build: await trialPlan(trial) } : {}) }))),
      };
    },
    async startTrial({ title, goal, mayWorsen } = {}) {
      const repo = await readyForTrial(root);
      const { metrics, design } = await startingPoint(repo, await namesFor(goal, mayWorsen));
      const { results } = await evaluateLocked(root, metrics);
      const own = isText(goal?.metric) && Object.hasOwn(metrics, goal.metric) ? metrics[goal.metric] : null;
      if (own?.value === null && goal.direction !== 'exists') throw coded('INVALID_TRIAL', `${goal.metric} cannot be a goal, because it has no value now: ${own.reason}`);
      const trial = await startTrial(root, { title, goal, mayWorsen, design, expectBase: repo.baseCommit, baseline: { metrics, results, lockSha256: (await lockState(root)).sha256 } });
      await appendLog(root, { type: 'trial.started', trialId: trial.id, startSha256: startHash(trial) });
      return withScore(trial);
    },
    score: (id) => inTurn(id, async () => (await keepScore(id)).score),
    /** Drawings of a changed part before and after, for the trial as it was last scored. */
    async picture(id, name) {
      const trial = await openTrial(id);
      const kept = scores.get(trial.id);
      if (!kept || kept.score.commit !== trial.headCommit) throw coded('NOT_SCORED', 'Score the trial first');
      const mesh = kept.meshes.find((m) => m.file === name && m.state === 'changed');
      const [before, after] = mesh ? [mesh.before, mesh.after] : [trial.design.parts, kept.facts].map((l) => l.find((p) => p.part === name));
      if (!before || !after) throw coded('NOT_FOUND', `The trial has no changed part called ${name}`);
      if (![before, after].every((p) => /\.stl$/i.test(p.file))) return { picture: null, reason: 'Only STL meshes can be drawn' };
      const picture = await pictureFor(before, after, reader(await openRepo(root), trial));
      return { picture, reason: picture ? null : 'One of the two files is not kept any more' };
    },
    /** Files of the project's own build that are not what an accepted trial made. */
    builtOtherwise: async () => (await built.state()).different,
    buildTrial: (id, planSha256) => inTurn(id, () => buildTrial(id, planSha256)),
    /**
     * `commit` and `summarySha256` are those of the score and the summary on screen, and `acknowledged`
     * holds the ids that the person ticked. The trial is measured and scored again here.
     */
    accept: (id, { commit, summarySha256, acknowledged }) => inTurn(id, async () => {
      const shown = scores.get((await openTrial(id)).id);
      if (!shown) throw coded('NOT_SCORED', 'The IDE has not scored this trial since it started. Score it first');
      if (shown.score.commit !== commit) throw coded('TRIAL_REFUSED', 'The score changed since it was shown. Look at it again', { reason: 'score-mismatch' });
      const { score, hashes } = await keepScore(id);
      if (!score.accept) throw coded('TRIAL_REFUSED', `The trial does not meet its conditions now. ${score.reasons.join(' ')}`, { reason: 'not-accepted' });
      if (score.commit !== commit) throw coded('TRIAL_REFUSED', 'The trial branch changed after it was scored. Look at the new score', { reason: 'trial-moved' });
      if (score.summary.sha256 !== summarySha256) throw coded('TRIAL_REFUSED', 'The list of changes is not the one that was shown. Look at it again', { reason: 'summary-changed' });
      const missing = score.summary.acknowledge.filter((a) => !acknowledged.includes(a.id));
      if (missing.length) throw coded('NOT_ACKNOWLEDGED', `These changes need your tick first: ${listed(missing.map((a) => a.words))}`, { missing });
      const trial = await acceptTrial(root, id, { ...score, acknowledged: score.summary.acknowledge.map((a) => a.id) }, { lockState: await lockState(root) });
      const warnings = [...(trial.warnings ?? [])];
      const different = await unlikeMeasured(trial.changed ?? [], hashes, trial.top);
      if (different.length) warnings.push(`Git wrote these files differently from what was measured: ${listed(different)}. Check the attributes and filters of this repository.`);
      const loose = builds.loose(id, hashes);
      if (loose.length) warnings.push(`These built files are not in Git, so the merge did not bring them: ${listed(loose)}. Build the project again; the result is compared with what the trial made.`);
      await built.keep(await builds.outputs(id), { trialId: id, commit, prefix: (await openRepo(root)).prefix })
        .catch((err) => warnings.push(`What the trial built could not be kept, so your next build is not compared with it: ${err.message}`));
      await appendLog(root, { type: 'trial.accepted', by: await by(), trialId: id, commit, summarySha256, acknowledged: score.summary.acknowledge.map((a) => a.id) })
        .catch((err) => warnings.push(`The merge is complete, but the design log was not written: ${err.message}`));
      scores.delete(id);
      await builds.forget(id);
      const { changed, top, ...rest } = trial;
      return { ...withScore(rest), score, warnings };
    }),
    async reject(id, reason) {
      const trial = await rejectTrial(root, id, reason);
      scores.delete(id);
      await builds.forget(id);
      return withScore(trial);
    },

    async packet({ role, trialId = null }) {
      const sourceDir = await trialSource(trialId);
      const wanted = ['manufacturing', 'physics'].includes(role);
      const trial = wanted && trialId !== null && trialId !== undefined ? await readTrial(root, trialId) : null;
      // An open trial is measured as for its score, so a file that does not count there does not here.
      const metrics = !wanted ? {} : trial?.status === 'open' && trial.headCommit !== trial.baseCommit ? (await inTurn(trialId, () => judge(trialId))).metrics : await metricsOf(sourceDir, await lockedNames());
      return buildReviewPacket(root, { role, trialId, metrics, sourceDir });
    },
    findings: () => listFindings(root),
    submit: ({ role, trialId = null, findings }) => submitFindings(root, { role, trialId, findings }),
    resolve: (id, { status, reason }) => resolveFinding(root, id, { status, reason }),
    propose: (id, check) => proposeCheck(root, id, check),
    oneBuild,
    dispose: () => builds.dispose(),
  };
}

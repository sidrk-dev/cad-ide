// Review packets and findings. A reviewer gets the brief, the CAD and the
// results, and nothing about how the design got there. Findings live only in
// the design log, so removing one breaks the chain.
//
// What this does NOT protect against: a reviewer that can read the project
// folder can open the log or Git history itself, so give it the packet and the
// listed files, not the folder. Text the designer wrote in design/brief.md, in a
// card's own fields or inside a CAD file is passed on as written.
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { evaluateLocked, readLock, readProjectChecks, validateCheck } from './checks.mjs';
import { appendLog, brokenLogError, designPaths, isSafeId, readContained, readLog, serialize, writeContained } from './log.mjs';

const ROLE_BRIEFS = {
  manufacturing: `# Manufacturing review

Judge whether this can be made, put together and taken apart. Look at:
- how each part is cut, bent, printed or machined, and what holds it meanwhile;
- whether a tool, a hand and each fastener can reach where they must go;
- the assembly order, including any step that blocks a later one;
- how it comes apart for repair.`,
  physics: `# Physics review

Judge whether this will work and keep working. Look at:
- the fits, at both ends of their tolerances;
- tolerance stacks across each joint;
- the path every load takes to ground, and the weakest place on it;
- where heat is made and how it leaves.`,
};
const FINDING_BRIEF = `Measure the files yourself. Report each problem as a finding: severity
(fail, warn or info), rule, partIds, message, measured, limit, unit and at.
Say what you could not check. A skipped result means the data was missing.`;

const CARD_FIELDS = ['schema', 'id', 'kind', 'title', 'a', 'b', 'appliesTo', 'shared', 'section', 'locating', 'loads', 'fits', 'assembly', 'pins', 'voltageV', 'orientation', 'interchange'];
const CAD_EXTENSIONS = new Set(['.step', '.stp', '.stl', '.3mf', '.obj', '.iges', '.igs', '.dxf', '.kicad_pcb', '.kicad_sch', '.kicad_pro', '.kicad_dru']);
const MAX_FILES = 5000;
const SEVERITIES = ['fail', 'warn', 'info'];

const isText = (v) => typeof v === 'string' && v.trim() !== '';
const isNumberOrNull = (v) => v === null || v === undefined || Number.isFinite(v);

function assertRole(role) {
  if (typeof role !== 'string' || !Object.hasOwn(ROLE_BRIEFS, role)) throw new Error(`role must be one of ${Object.keys(ROLE_BRIEFS).join(', ')}`);
}

// ---------- packet ----------

async function hashFile(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function collectCad(root) {
  const files = [];
  const walk = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile() && (CAD_EXTENSIONS.has(path.extname(entry.name).toLowerCase()) || entry.name.endsWith('.sheet.json'))) files.push(full);
      if (files.length > MAX_FILES) throw new Error(`More than ${MAX_FILES} CAD files; a packet that left some out would mislead the reviewer`);
    }
  };
  await walk(root);
  return files;
}

async function collectCards(root, projectDir) {
  const dir = path.join(projectDir, 'cards');
  let names;
  try {
    names = (await readdir(dir)).filter((n) => n.endsWith('.json'));
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  return Promise.all(names.map(async (name) => {
    const rel = `design/cards/${name}`;
    try {
      const data = JSON.parse(await readContained(root, path.join(dir, name)));
      return { path: rel, card: Object.fromEntries(CARD_FIELDS.filter((k) => Object.hasOwn(data, k)).map((k) => [k, data[k]])) };
    } catch {
      return { path: rel, error: 'This card is not readable' };
    }
  }));
}

async function trialRoot(root, trialId) {
  if (!isSafeId(trialId)) throw new Error('Invalid trial id');
  const dir = path.join(`${root}-trials`, trialId);
  const st = await lstat(dir).catch(() => null);
  if (!st?.isDirectory()) throw new Error(`Trial "${trialId}" not found`);
  return realpath(dir);
}

// metrics are what the IDE measured for this design; without them every result
// is skipped. sourceDir overrides where the design is read from, for a project
// that is a subfolder of its repository. It must come from the server, never
// from a request. File paths are relative to that folder.
export async function buildReviewPacket(rootDir, { role, trialId, metrics, sourceDir } = {}) {
  assertRole(role);
  const { root } = await designPaths(rootDir);
  const trial = trialId === undefined || trialId === null ? null : sourceDir ?? await trialRoot(root, trialId);
  const source = await designPaths(trial ?? sourceDir ?? root);

  const brief = await readContained(source.root, path.join(source.projectDir, 'brief.md'));
  const cards = await collectCards(source.root, source.projectDir);
  const cad = [];
  for (const file of await collectCad(source.root)) {
    cad.push({ path: path.relative(source.root, file).replace(/\\/g, '/'), sizeBytes: (await lstat(file)).size, sha256: await hashFile(file) });
  }
  return {
    brief: [ROLE_BRIEFS[role], FINDING_BRIEF, '# The design', brief?.trim() || 'The project has no design/brief.md.'].join('\n\n'),
    files: [...cards, ...cad].sort((a, b) => (a.path < b.path ? -1 : 1)),
    results: (await evaluateLocked(root, metrics)).results,
  };
}

// ---------- findings ----------

function validateFinding(f) {
  if (!f || typeof f !== 'object') return 'must be an object';
  if (f.id !== undefined && !isSafeId(f.id)) return 'id has unsafe characters';
  if (!SEVERITIES.includes(f.severity)) return `severity must be one of ${SEVERITIES.join(', ')}`;
  if (!isText(f.rule)) return 'rule is required';
  if (!isText(f.message)) return 'message is required';
  if (!Array.isArray(f.partIds) || !f.partIds.every(isText)) return 'partIds must be a list of names';
  if (!isNumberOrNull(f.measured) || !isNumberOrNull(f.limit)) return 'measured and limit must be numbers or null';
  if (f.unit !== undefined && f.unit !== null && typeof f.unit !== 'string') return 'unit must be text';
  if (f.at !== undefined && f.at !== null && !(Array.isArray(f.at) && f.at.length === 2 && f.at.every(Number.isFinite))) return 'at must be [x, y] or null';
  return null;
}

function foldFindings(events) {
  const findings = new Map();
  for (const e of events) {
    if (e.type === 'finding.submitted') {
      findings.set(e.finding.id, { ...e.finding, role: e.role, trialId: e.trialId, submittedAt: e.at, status: 'open', reason: null });
    } else if (e.type === 'finding.resolved' && findings.has(e.id)) {
      Object.assign(findings.get(e.id), { status: e.status, reason: e.reason, resolvedAt: e.at });
    } else if (e.type === 'check.proposed' && findings.has(e.findingId)) {
      findings.get(e.findingId).proposedCheck = e.check;
    }
  }
  return [...findings.values()];
}

// { findings, ok, brokenAt, reason }. When the log is broken the list stops at
// the break, so show ok: false rather than a short list.
export async function listFindings(rootDir) {
  const { events, ok, brokenAt, reason } = await readLog(rootDir);
  return { findings: foldFindings(events), ok, brokenAt, reason };
}

async function currentFindings(root) {
  const log = await readLog(root);
  if (!log.ok) throw brokenLogError(log);
  return foldFindings(log.events);
}

async function findingById(root, id) {
  const finding = (await currentFindings(root)).find((f) => f.id === id);
  if (!finding) throw Object.assign(new Error(`Finding "${id}" not found`), { code: 'NOT_FOUND' });
  return finding;
}

export async function submitFindings(rootDir, { role, trialId = null, findings } = {}) {
  assertRole(role);
  if (trialId !== null && !isSafeId(trialId)) throw new Error('Invalid trial id');
  if (!Array.isArray(findings)) throw new Error('findings must be a list');
  const { root } = await designPaths(rootDir);
  return serialize(`${root}#findings`, async () => {
    const used = new Set((await currentFindings(root)).map((f) => f.id));
    const accepted = findings.map((f, i) => {
      const problem = validateFinding(f);
      if (problem) throw new Error(`Finding ${i + 1}: ${problem}`);
      const id = f.id ?? `F-${randomUUID().slice(0, 8)}`;
      if (used.has(id)) throw new Error(`Finding ${i + 1}: id "${id}" is already used`);
      used.add(id);
      return { id, severity: f.severity, rule: f.rule, partIds: f.partIds, message: f.message, measured: f.measured ?? null, limit: f.limit ?? null, unit: f.unit ?? null, at: f.at ?? null };
    });
    for (const finding of accepted) await appendLog(root, { type: 'finding.submitted', role, trialId, finding });
    return accepted.map((f) => ({ ...f, status: 'open' }));
  });
}

// A dismissed finding can still be reproduced later. A reproduced one stays: it
// is the record that the checks missed something.
export async function resolveFinding(rootDir, id, { status, reason } = {}) {
  if (status !== 'reproduced' && status !== 'dismissed') throw new Error('status must be reproduced or dismissed');
  if (status === 'dismissed' && !isText(reason)) throw new Error('Dismissing a finding needs a reason');
  const { root } = await designPaths(rootDir);
  return serialize(`${root}#findings`, async () => {
    const finding = await findingById(root, id);
    if (finding.status === 'reproduced') throw new Error(`Finding "${id}" was already reproduced`);
    const text = isText(reason) ? reason.trim() : null;
    await appendLog(root, { type: 'finding.resolved', id, status, reason: text });
    return { ...finding, status, reason: text };
  });
}

// Adds a check for a confirmed miss to design/checks.json only. It is not in
// force until the person locks it. It cannot replace a check, including one that
// is locked but was deleted from the project file.
export async function proposeCheck(rootDir, findingId, check) {
  const { root, checksPath } = await designPaths(rootDir);
  const { ok, errors } = validateCheck(check);
  if (!ok) throw new Error(`Check is not valid: ${errors.join('; ')}`);
  const finding = await findingById(root, findingId);
  if (finding.status !== 'reproduced') throw new Error(`Finding "${findingId}" must be reproduced before it becomes a check`);
  return serialize(`${root}#project-checks`, async () => {
    const project = await readProjectChecks(root);
    if (project.error) throw new Error(project.error);
    const locked = (await readLock(root))?.checks ?? [];
    if ([...project.checks, ...locked].some((c) => c.id === check.id)) throw new Error(`Check "${check.id}" already exists`);
    const checks = [...project.checks, check];
    await writeContained(root, checksPath, { schema: 1, ...project.data, checks });
    await appendLog(root, { type: 'check.proposed', findingId, check });
    return check;
  });
}

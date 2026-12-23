// Locked checks. The project proposes limits in <root>/design/checks.json; the
// person locks them, and the IDE judges only by its own copy in
// <root>/.cad-ide/design/checks.lock.json. The hash and content of every lock
// are also in the design log, so editing the copy by hand shows as tampered.
//
// What this does NOT protect against:
// - Replacing the lock and the log together (see log.mjs). It then reads as
//   locked; only lockedBy, lockedAt and sha256 differ from what the person saw.
// - Calling lockChecks from code. Any process with the user's rights can do it;
//   it is only kept off MCP. The lock names whoever the caller claims to be.
// - Feeding a false number. Metrics come from the caller, which must measure
//   them itself and never take a value from the agent.
import { appendLog, canonicalJson, designPaths, isSafeId, readContained, readLog, serialize, sha256, writeContained } from './log.mjs';

const COMPARE = {
  '<=': (a, b) => a <= b,
  '>=': (a, b) => a >= b,
  '==': (a, b) => a === b,
  '<': (a, b) => a < b,
  '>': (a, b) => a > b,
};
const CHECK_FIELDS = ['id', 'metric', 'op', 'limit', 'unit', 'why'];
const HASH_RE = /^[0-9a-f]{64}$/;
const BOARD_COUNT_RE = /^(board\..+)\.(drcErrors|unconnected|parity|ercErrors)$/;

const isText = (v) => typeof v === 'string' && v.trim() !== '';

// A number, or a full file hash when the unit is 'sha256'.
function valueProblem(value, unit) {
  if (unit === 'sha256') return typeof value === 'string' && HASH_RE.test(value) ? null : 'not a SHA-256 hash';
  if (typeof value !== 'number') return 'not a number';
  return Number.isFinite(value) ? null : 'not a finite number';
}

export function validateCheck(check) {
  if (!check || typeof check !== 'object' || Array.isArray(check)) return { ok: false, errors: ['check must be an object'] };
  const errors = [];
  if (!isSafeId(check.id)) errors.push('id is missing or has unsafe characters');
  if (!isText(check.metric)) errors.push('metric is required');
  if (typeof check.op !== 'string' || !Object.hasOwn(COMPARE, check.op)) errors.push(`op must be one of ${Object.keys(COMPARE).join(' ')}`);
  if (!isText(check.unit)) errors.push('unit is required');
  if (!isText(check.why)) errors.push('why is required');
  const problem = valueProblem(check.limit, check.unit);
  if (problem) errors.push(`limit is ${problem}`);
  if (check.unit === 'sha256' && check.op !== '==') errors.push('a sha256 metric can only use ==');
  for (const key of Object.keys(check)) {
    if (!CHECK_FIELDS.includes(key)) errors.push(`unknown field "${key}"`);
  }
  return { ok: errors.length === 0, errors };
}

// Board counts can be lowered by relaxing the rules instead of fixing the board.
// Names the checks that nothing in the same set guards.
function unguardedRules(checks) {
  const metrics = new Set(checks.map((c) => c?.metric));
  const gaps = new Map();
  for (const check of checks) {
    const board = BOARD_COUNT_RE.exec(check?.metric)?.[1];
    if (board && !metrics.has(`${board}.rulesSha256`)) {
      gaps.set(check.id, `No check fixes ${board}.rulesSha256, so this count can also drop when rules are relaxed`);
    }
  }
  return gaps;
}

/** Overlapping pairs in words, for example "base and lid, about 0.4 mm deep". */
export function overlapWords(pairs, max = 4) {
  const left = (pairs ?? []).filter((p) => !p.allowed);
  if (!left.length) return null;
  return left.slice(0, max).map((p) => `${p.a} and ${p.b}${p.model ? ` in ${p.model}` : ''}, about ${p.depthMm} mm deep${p.limitMm === undefined ? '' : p.unclear ? ` (card ${p.cardId} allows ${p.limitMm} mm, which could not be checked)` : ` (card ${p.cardId} allows ${p.limitMm} mm)`}`).join('; ')
    + (left.length > max ? `; and ${left.length - max} more` : '');
}

export function evaluateChecks(checks, metrics) {
  const gaps = unguardedRules(checks);
  return checks.map((check) => {
    const skip = (reason) => ({ id: check?.id ?? null, status: 'skipped', value: null, limit: check?.limit ?? null, reason });
    const { ok, errors } = validateCheck(check);
    if (!ok) return skip(`Check is not valid: ${errors.join('; ')}`);
    const metric = metrics && Object.hasOwn(metrics, check.metric) ? metrics[check.metric] : undefined;
    if (metric === undefined) return skip(`No metric named ${check.metric}`);
    if (metric?.value === undefined || metric.value === null) return skip(metric?.reason || `${check.metric} has no value`);
    if (metric.unit !== check.unit) return skip(`${check.metric} is in ${metric.unit ?? 'no unit'}, the check is in ${check.unit}`);
    const problem = valueProblem(metric.value, check.unit);
    if (problem) return skip(`${check.metric} is ${problem}`);
    const pass = COMPARE[check.op](metric.value, check.limit);
    return { id: check.id, status: pass ? 'pass' : 'fail', value: metric.value, limit: check.limit, reason: (pass ? gaps.get(check.id) : overlapWords(metric.pairs)) || null };
  });
}

// ---------- files ----------

// The proposed checks: { data, checks, error, sha256 }. A missing file proposes
// nothing. One that is there but unusable has an error, never treated as absent.
export async function readProjectChecks(rootDir) {
  const { root, checksPath } = await designPaths(rootDir);
  const text = await readContained(root, checksPath);
  if (text === null) return { data: null, checks: [], error: null, sha256: null };
  const failed = (message) => ({ data: null, checks: [], error: `design/checks.json: ${message}`, sha256: sha256(text) });
  let data;
  try { data = JSON.parse(text); } catch (err) { return failed(err.message); }
  if (data?.schema !== 1 || !Array.isArray(data.checks)) return failed('expected { "schema": 1, "checks": [...] }');
  const { checks } = data;
  const seen = new Set();
  for (const [i, check] of checks.entries()) {
    const { ok, errors } = validateCheck(check);
    if (!ok) return failed(`check ${check?.id ?? i + 1}: ${errors.join('; ')}`);
    if (seen.has(check.id)) return failed(`id "${check.id}" is used twice`);
    seen.add(check.id);
  }
  return { data, checks, error: null, sha256: sha256(text) };
}

async function inspectLock(rootDir) {
  const { root, lockPath } = await designPaths(rootDir);
  const text = await readContained(root, lockPath);
  const log = await readLog(root);
  const event = log.events.findLast((e) => e.type === 'checks.locked') ?? null;
  let lock = null;
  try { lock = text === null ? null : JSON.parse(text); } catch { /* reported below */ }

  let problem = null;
  if (!log.ok) problem = log.reason;
  else if (text === null && event) problem = 'The locked copy was deleted';
  else if (text !== null && !event) problem = 'The locked copy has no entry in the log';
  else if (text !== null && !lock) problem = 'The locked copy is not readable';
  else if (lock && sha256(canonicalJson(lock)) !== event.lockSha256) problem = 'The locked copy does not match the log';
  return { lock, problem, known: event?.checks ?? (Array.isArray(lock?.checks) ? lock.checks : []) };
}

// The lock, or null when nothing is locked. Throws when it was changed by hand,
// so altered limits cannot be used by mistake.
export async function readLock(rootDir) {
  const { lock, problem } = await inspectLock(rootDir);
  if (problem) throw Object.assign(new Error(`${problem}: the locked checks were changed outside the IDE`), { code: 'ELOCK_TAMPERED' });
  return lock;
}

function compareChecks(locked, project) {
  const differences = [];
  const proposed = new Map(project.map((c) => [c.id, c]));
  for (const check of locked) {
    const other = proposed.get(check.id);
    proposed.delete(check.id);
    if (!other) {
      differences.push({ id: check.id, change: 'removed', locked: check });
      continue;
    }
    const fields = {};
    for (const key of CHECK_FIELDS) {
      if (check[key] !== other[key]) fields[key] = { locked: check[key], project: other[key] };
    }
    if (Object.keys(fields).length) differences.push({ id: check.id, change: 'changed', fields });
  }
  for (const check of proposed.values()) differences.push({ id: check.id, change: 'added', project: check });
  return differences;
}

export async function lockState(rootDir) {
  const { lock, problem } = await inspectLock(rootDir);
  const project = await readProjectChecks(rootDir);
  const base = { reason: null, differences: [], projectError: project.error, projectSha256: project.sha256, warnings: [] };
  if (problem) return { ...base, state: 'tampered', reason: problem };
  if (!lock) return { ...base, state: 'none' };
  const differences = project.error
    ? [{ id: null, change: 'unreadable', message: project.error }]
    : compareChecks(lock.checks, project.checks);
  return {
    ...base,
    state: differences.length ? 'pending' : 'locked',
    differences,
    warnings: [...unguardedRules(lock.checks)].map(([id, message]) => ({ id, message })),
    lockedBy: lock.by,
    lockedAt: lock.lockedAt,
    sha256: sha256(canonicalJson(lock)),
  };
}

// expectSha256 is the projectSha256 the person was shown. Passing it refuses a
// project file that changed between showing it and the click.
export async function lockChecks(rootDir, { by, expectSha256 } = {}) {
  if (!isText(by)) throw new Error('by is required: who is locking the checks');
  const { root, lockPath } = await designPaths(rootDir);
  return serialize(`${root}#lock`, async () => {
    const project = await readProjectChecks(root);
    if (project.error) throw new Error(project.error);
    if (!project.checks.length) throw new Error('design/checks.json has no checks to lock');
    if (expectSha256 !== undefined && expectSha256 !== project.sha256) {
      throw Object.assign(new Error('design/checks.json changed since it was shown; look at it again before locking'), { code: 'CHECKS_CHANGED' });
    }
    const lock = { schema: 1, by: by.trim(), lockedAt: new Date().toISOString(), checks: project.checks };
    await appendLog(root, { type: 'checks.locked', by: lock.by, lockSha256: sha256(canonicalJson(lock)), checks: lock.checks });
    await writeContained(root, lockPath, lock);
    return lock;
  });
}

// Judge metrics by the locked checks. Never returns an empty list: with no lock,
// or a changed one, every result is skipped. rootDir is the main project, not a
// trial's worktree, which has no lock of its own.
export async function evaluateLocked(rootDir, metrics) {
  const { state, reason } = await lockState(rootDir);
  if (state === 'locked' || state === 'pending') {
    return { state, results: evaluateChecks((await readLock(rootDir)).checks, metrics) };
  }
  const why = state === 'none' ? 'No checks are locked' : `${reason}; lock the checks again`;
  const { known } = await inspectLock(rootDir);
  const skipped = (id, limit) => ({ id, status: 'skipped', value: null, limit, reason: why });
  const results = known.map((c) => skipped(c?.id ?? null, c?.limit ?? null));
  return { state, results: results.length ? results : [skipped('checks-lock', null)] };
}

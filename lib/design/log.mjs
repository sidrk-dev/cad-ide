// Append-only design log: <root>/.cad-ide/design/log.jsonl, one JSON event per
// line, each holding the SHA-256 of the line before. A chain alone cannot show
// that lines were cut from the end, so log.head.json records the line count and
// the hash of the last line.
//
// What this does NOT protect against: anyone with the user's file rights can
// recompute the whole chain and rewrite log, head and lock together, or delete
// all of them. That is not detectable from these files. Deleting them returns
// the project to "nothing locked", which blocks acceptance. To notice a full
// rewrite, compare the head hash with a copy kept outside the project.
//
// The head record announces each line, with its hash, before the line is written.
// So a crash or a failed write at any point leaves a log that is complete either
// with or without that line, and there is nothing to repair.
//
// A line that was never announced is a fault. When it is the only one and fits
// the chain, a person can accept it with repairLog: older versions could leave
// such a line after a crash. Someone who appends one self-made, chained line gets the same
// prompt, so the prompt must show the whole event and repairLog takes only the
// hash of the line that was shown. Accepting the line does not by itself approve
// a card or change a lock: those also need approvals.json or checks.lock.json to
// agree. If those were forged too, the person's look at the event is the only
// defence. Keep repairLog off MCP.
import { createHash, randomUUID } from 'node:crypto';
import { appendFile, lstat, mkdir, readFile, realpath, truncate, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { replaceFile, whileBusy } from '../replace-file.mjs';

const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const FIRST_PREV = '0'.repeat(64);
const CHAIN_FIELDS = ['seq', 'at', 'prev'];

export function isSafeId(id) {
  return typeof id === 'string' && SAFE_ID_RE.test(id) && !id.includes('..');
}

export function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

// Built as text, not as a sorted object, so that an own "__proto__" key is kept.
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v === undefined ? null : v)).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

// ---------- contained files ----------

function isContained(baseDir, candidate) {
  const rel = path.relative(baseDir, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function pathError(message) {
  return Object.assign(new Error(message), { code: 'EPATH_TRAVERSAL' });
}

export async function designPaths(rootDir) {
  if (!rootDir || typeof rootDir !== 'string' || rootDir.includes('\0')) throw new Error('rootDir is required');
  const root = await realpath(path.resolve(rootDir));
  const stateDir = path.join(root, '.cad-ide', 'design');
  const projectDir = path.join(root, 'design');
  return {
    root,
    projectDir,
    checksPath: path.join(projectDir, 'checks.json'),
    lockPath: path.join(stateDir, 'checks.lock.json'),
    logPath: path.join(stateDir, 'log.jsonl'),
    headPath: path.join(stateDir, 'log.head.json'),
  };
}

// Text of a regular file inside root, or null when it does not exist.
export async function readContained(root, file) {
  let st;
  try {
    st = await lstat(file);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  const name = path.relative(root, file).replace(/\\/g, '/');
  if (!st.isFile()) throw pathError(`${name} is not a regular file`);
  if (!isContained(root, await realpath(file))) throw pathError(`${name} is outside the project`);
  return whileBusy(() => readFile(file, 'utf8'));
}

async function prepareDir(root, file) {
  // Check the deepest existing folder first, so nothing is made through a link.
  let dir = path.dirname(file);
  for (;;) {
    try {
      if (!isContained(root, await realpath(dir))) throw pathError(`${path.basename(dir)} leads outside the project`);
      break;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      dir = path.dirname(dir);
    }
  }
  await mkdir(path.dirname(file), { recursive: true });
}

export async function writeContained(root, file, data) {
  await prepareDir(root, file);
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  await replaceFile(tmp, file);
}

// One writer at a time per key, within this process.
const tails = new Map();
export function serialize(key, fn) {
  const run = (tails.get(key) ?? Promise.resolve()).then(fn);
  const tail = run.catch(() => {});
  tails.set(key, tail);
  tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
  return run;
}

// ---------- log ----------

// { ok, brokenAt, reason, count, head, events, interrupted, bytes }. brokenAt is the
// first line (from 1) that does not follow from the one before; events stop
// there. interrupted is { seq, event, sha256 } when the only fault is a write
// that stopped halfway, which repairLog can finish; otherwise null. bytes is the
// length of the complete lines. Reads take turns with writes, so that a line
// that is being added never looks like a fault.
export async function readLog(rootDir) {
  const paths = await designPaths(rootDir);
  return serialize(`${paths.root}#log`, () => readNow(paths));
}

async function readNow({ root, logPath, headPath }) {
  const text = await readContained(root, logPath);
  const headText = await readContained(root, headPath);
  const events = [];
  let prev = FIRST_PREV;
  const result = (brokenAt, reason, interrupted = null) => ({ ok: brokenAt === null, brokenAt, reason, count: events.length, head: prev, events, interrupted, bytes });

  const lines = (text ?? '').split('\n');
  const rest = lines.pop();
  const bytes = Buffer.byteLength(text ?? '') - Buffer.byteLength(rest);
  for (const [i, line] of lines.entries()) {
    let event = null;
    try { event = JSON.parse(line); } catch { /* reported below */ }
    if (!event || typeof event !== 'object') return result(i + 1, `Log line ${i + 1} is not readable`);
    if (event.prev !== prev || event.seq !== i + 1) return result(i + 1, `Log line ${i + 1} does not follow from the line before it`);
    events.push(event);
    prev = sha256(line);
  }

  let head = { count: 0, hash: FIRST_PREV };
  if (headText !== null) {
    try { head = JSON.parse(headText); } catch { head = null; }
  }
  // The announced line is there in full, or it never was: half a line counts as none.
  const announced = Number.isInteger(head?.count) && typeof head.next === 'string';
  if (announced && events.length === head.count + 1 && prev === head.next && !rest) return result(null, null);
  if (announced && events.length === head.count && prev === head.hash && !head.repairing) return result(null, null);
  if (rest && !announced) return result(lines.length + 1, `Log line ${lines.length + 1} is incomplete`);
  if (!Number.isInteger(head?.count)) return result(Math.max(1, events.length), 'The log head record is not readable');
  if (head.count > events.length) return result(events.length + 1, `Log lines are missing after line ${events.length}`);
  const last = events.at(-1);
  const interrupted = () => result(last.seq, `Writing log line ${last.seq} was interrupted`, { seq: last.seq, event: last, sha256: prev });
  if (head.count < events.length) {
    // A head record is written before the first line, so a missing one is never a crash.
    const oneExtra = headText !== null && head.count === events.length - 1 && head.hash === last.prev;
    if (oneExtra && isSafeId(last.type) && typeof last.at === 'string') return interrupted();
    return result(head.count + 1, `Log line ${head.count + 1} is not in the head record`);
  }
  if (head.hash !== prev) return result(Math.max(1, events.length), `Log line ${events.length} does not match the head record`);
  if (head.repairing) return interrupted(); // the repair itself was interrupted
  return result(null, null);
}

export async function verifyLog(rootDir) {
  const { events, ...rest } = await readLog(rootDir);
  return rest;
}

export function brokenLogError(log) {
  const advice = log.interrupted
    ? 'Look at that line, then repair the design log.'
    : 'The design log was changed outside the IDE; look at .cad-ide/design, then move that folder aside, approve the cards and lock the limits again.';
  const err = new Error(`${log.reason}. ${advice}`);
  err.code = 'ELOG_BROKEN';
  return err;
}

// Writes one line after a log that has been checked. The head announces it first;
// `repairing` keeps the log blocked until the line about the repair is there.
async function writeEntry({ root, logPath, headPath }, { count, head, bytes }, event, more = {}) {
  const entry = { seq: count + 1, at: new Date().toISOString(), ...event, prev: head };
  const line = JSON.stringify(entry);
  const next = sha256(line);
  await writeContained(root, headPath, { count, hash: head, next, ...more });
  await prepareDir(root, logPath);
  // Half a line from a write that failed, which may have been the first one.
  await whileBusy(() => truncate(logPath, bytes)).catch((err) => { if (err.code !== 'ENOENT') throw err; });
  await whileBusy(() => appendFile(logPath, `${line}\n`, 'utf8'));
  // The line is recorded now. If this last write fails, the next event writes it.
  await writeContained(root, headPath, { count: entry.seq, hash: next }).catch(() => {});
  return entry;
}

export async function appendLog(rootDir, event) {
  if (!event || typeof event !== 'object' || !isSafeId(event.type)) throw new Error('A log event needs a type');
  for (const field of CHAIN_FIELDS) {
    if (Object.hasOwn(event, field)) throw new Error(`A log event cannot set ${field}`);
  }
  const paths = await designPaths(rootDir);
  return serialize(`${paths.root}#log`, async () => {
    const log = await readNow(paths);
    if (!log.ok) throw brokenLogError(log);
    return writeEntry(paths, log, event);
  });
}

// The person accepts the one line whose write was interrupted, after seeing it.
// expectSha256 is interrupted.sha256 of the event that was shown. The repair is
// logged as its own event. Until that is written the head record says
// "repairing", which still blocks, so a crash in here can be repaired again.
export async function repairLog(rootDir, { by, expectSha256 } = {}) {
  if (typeof by !== 'string' || !by.trim()) throw new Error('by is required: who repairs the log');
  const paths = await designPaths(rootDir);
  return serialize(`${paths.root}#log`, async () => {
    const log = await readNow(paths);
    if (log.ok) throw new Error('The design log is intact; there is nothing to repair');
    if (!log.interrupted) throw brokenLogError(log);
    const { seq, event, sha256: lineSha256 } = log.interrupted;
    if (expectSha256 !== lineSha256) throw Object.assign(new Error('That is not the log line that was shown; look at it again before repairing'), { code: 'LOG_CHANGED' });
    return writeEntry(paths, log, { type: 'log.repaired', by: by.trim(), line: seq, lineSha256, lineType: event.type }, { repairing: true });
  });
}

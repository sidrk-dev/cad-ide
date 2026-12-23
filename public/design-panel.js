// Design review panel: joint cards, locked checks, trials, review findings and lessons.
// The render functions are pure (data in, HTML string out) so they can be tested in Node.
// Every value comes from project files: text goes through esc(), numbers through num().
// Data that is missing or not understood is shown as a problem, never as a pass.

import { escapeHtml as esc, formatNumber, formatQuantity, keepKeysLocal, num } from './flat-view.js';

const TABS = [
  ['cards', 'Cards'],
  ['checks', 'Checks'],
  ['trials', 'Trials'],
  ['reviews', 'Reviews'],
  ['lessons', 'Lessons'],
];

const OPS = { '<=': 'at most', '>=': 'at least', '==': 'exactly', '<': 'less than', '>': 'more than' };

const CHECK_STATUS = {
  fail: { cls: 'is-fail', icon: '✕', label: 'Fails', order: 0 },
  skipped: { cls: 'is-skipped', icon: '–', label: 'Skipped', order: 1 },
  pass: { cls: 'is-pass', icon: '✓', label: 'Passes', order: 2 },
};

const CARD_STATE = {
  unverified: { cls: 'is-fail', label: 'Approval cannot be proved' },
  draft: { cls: 'is-warn', label: 'Needs your approval' },
  changed: { cls: 'is-warn', label: 'Changed since you approved it' },
  approved: { cls: 'is-pass', label: 'Approved' },
};

// Groups of the card list, the ones that wait for the person first.
const CARD_GROUPS = [
  ['unverified', 'Approval cannot be proved'],
  ['changed', 'Changed since you approved'],
  ['draft', 'Needs your approval'],
  ['approved', 'Approved'],
];
const FILTER_FROM = 6; // fewer cards are quicker to read than to filter

const SEVERITY = {
  fail: { cls: 'is-fail', label: 'Must fix' },
  warn: { cls: 'is-warn', label: 'Warning' },
  info: { cls: 'is-info', label: 'Note' },
};

const BOARD_METRICS = {
  drcErrors: 'layout rule errors',
  unconnected: 'unconnected items',
  parity: 'schematic mismatches',
  ercErrors: 'schematic rule errors',
  exclusions: 'excluded rule reports',
  ignoredRules: 'ignored rules',
  warnings: 'warnings',
  sha256: 'file fingerprint',
  rulesSha256: 'rule settings fingerprint',
};

const REVIEW_ROLES = { manufacturing: 'Manufacturing', physics: 'Physics' };

// ---------------------------------------------------------------------------
// Words and numbers
// ---------------------------------------------------------------------------

const list = (value) => (Array.isArray(value) ? value : []);
const records = (value) => list(value).filter((v) => v && typeof v === 'object');
const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const pick = (table, key, fallback) => (Object.hasOwn(table, key) ? table[key] : fallback);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value) => (typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '');

function joinWords(words) {
  return words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;
}

function someNames(names, max = 3) {
  const shown = names.slice(0, max).join(', ');
  return names.length > max ? `${shown} and ${names.length - max} more` : shown;
}

/** "board.main.drcErrors" -> "main board: layout rule errors"; "lid.massG" -> "lid: mass". */
export function metricLabel(metric) {
  const path = text(metric).split('.').filter(Boolean);
  if (!path.length) return 'unnamed measurement';
  const last = path.pop();
  if (path[0] === 'board' && path.length > 1) {
    const known = pick(BOARD_METRICS, last, null);
    if (known) return `${path.slice(1).join(' ')} board: ${known}`;
  }
  if (path[0] === 'card' && path.length > 1) path[0] = 'joint';
  const words = last
    .replace(/(?<=[a-z0-9XYZ])(Mm3|Mm|Nm|Deg|Pct|G|N|A|V|W|C)$/, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .toLowerCase();
  return path.length ? `${path.join(' ').replace(/_/g, ' ')}: ${words}` : words;
}

const NO_UNIT = new Set(['count', 'sha256', '1']);

function formatValue(value, unit) {
  if (num(value) !== null) return formatQuantity(value, NO_UNIT.has(unit) ? '' : text(unit));
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  return (typeof value === 'string' && value.trim()) || 'not given';
}

/** Escaped text in which each full hash is shortened; hover or focus shows all of it. */
const prose = (words) => esc(words).replace(/\b[0-9a-f]{64}\b/g, (hash) => (
  `<span class="design-hash" tabindex="0" title="${hash}"><span class="design-hash-short">${hash.slice(0, 8)}…</span><span class="design-hash-full">${hash}</span></span>`
));

/** The limit of a check in words, e.g. "at most 120 g". */
export function describeCheck(check) {
  const limit = check?.limit;
  if (limit === null || limit === undefined || limit === '') return 'limit not given';
  return `${pick(OPS, check.op, `compared by "${text(check.op) || 'nothing'}" with`)} ${formatValue(limit, check.unit)}`;
}

function formatWhen(value) {
  const s = text(value);
  if (!s) return '';
  const date = new Date(s);
  return Number.isNaN(date.getTime()) ? s : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
}

const byWhom = (who, when) => [text(who) ? `by ${text(who)}` : '', formatWhen(when) ? `on ${formatWhen(when)}` : ''].filter(Boolean).join(' ');

/** A number of a card as it stands in the file. A rounded one would not be what is approved. */
const exact = (value, unit) => esc(formatQuantity(value, unit, 12));
const vector = (v) => (list(v).length ? `(${list(v).map((x) => formatNumber(x, 12)).join(', ')})` : 'not given');

/** Smallest and largest clearance: bore minus shaft. fit.hole names the bore side and defaults to 'b'. */
export function fitClearance(fit) {
  const hole = fit?.hole ?? 'b';
  if (hole !== 'a' && hole !== 'b') return null;
  const band = (tol) => (Array.isArray(tol) && num(tol[0]) !== null && num(tol[1]) !== null ? [Math.min(...tol), Math.max(...tol)] : null);
  const shaft = band(hole === 'b' ? fit?.aTolMm : fit?.bTolMm);
  const bore = band(hole === 'b' ? fit?.bTolMm : fit?.aTolMm);
  if (!shaft || !bore) return null;
  const clean = (v) => Number(v.toFixed(6)) || 0;
  const min = clean(bore[0] - shaft[1]);
  const max = clean(bore[1] - shaft[0]);
  return { min, max, kind: min >= 0 ? 'clearance' : max <= 0 ? 'press' : 'either' };
}

// ---------------------------------------------------------------------------
// Data handling. Each source is { data, error }: error set means it was not read.
// ---------------------------------------------------------------------------

export function normaliseCard(entry) {
  const card = entry?.card && typeof entry.card === 'object' ? entry.card : entry ?? {};
  const wrapped = card !== entry;
  const pairs = records(wrapped ? entry.pairs : null).map((p) => ({ a: text(p.a), b: text(p.b), mirror: text(p.mirror) }));
  return {
    card,
    pairs: pairs.length ? pairs : [{ a: text(card.a?.part), b: text(card.b?.part), mirror: '' }],
    missing: records(wrapped ? entry.missing : null).map((m) => text(m.part)).filter(Boolean),
    id: text(card.id),
    title: text(card.title) || text(card.id) || 'Untitled joint',
    state: wrapped && Object.hasOwn(CARD_STATE, entry.state) ? entry.state : 'draft',
    hash: wrapped ? entry.hash ?? null : null,
    errors: wrapped ? list(entry.errors).map((e) => text(e) || text(e?.message) || 'Problem without a description') : [],
    pinCheck: { wrong: list(wrapped ? entry.pinCheck?.wrong : null).map(text).filter(Boolean), open: list(wrapped ? entry.pinCheck?.open : null).map(text).filter(Boolean) },
    approvedBy: wrapped ? entry.approvedBy : null,
    approvedAt: wrapped ? entry.approvedAt : null,
  };
}

const approvalsOf = (source) => (isObject(source?.data?.approvals) ? source.data.approvals : {});

function cardsOf(source) {
  const approvals = approvalsOf(source);
  return records(source?.data?.cards).map((raw) => {
    const entry = normaliseCard(raw);
    const approval = Object.hasOwn(approvals, entry.id) ? approvals[entry.id] : null;
    return { ...entry, approvedBy: entry.approvedBy ?? approval?.by, approvedAt: entry.approvedAt ?? approval?.at };
  });
}
const partsOf = (entry) => [...new Set(entry.pairs.flatMap((p) => [p.a, p.b]))].filter(Boolean);
const pairName = (pair) => `${pair.a || 'unnamed part'} to ${pair.b || 'unnamed part'}${pair.mirror ? `, mirrored in ${pair.mirror.toUpperCase()}` : ''}`;
const groupOf = (entry) => (entry.state === 'approved' && entry.errors.length ? 'draft' : entry.state);
const needsApproval = (entry) => entry.state !== 'approved' || entry.errors.length > 0;

/** Files that are there but cannot be used. Their absence from the lists must never look like "none". */
function fileErrors(source) {
  const errors = list(source?.data?.errors).map((e) => ({
    file: text(e?.file) || (text(e?.id) ? `the record of trial ${text(e.id)}` : 'a project file'),
    message: text(e?.message) || text(e?.error) || text(e) || 'no reason was given',
    parts: Array.isArray(e?.parts) ? e.parts.map(text).filter(Boolean) : null,
    isCard: text(e?.cardId) !== '',
  }));
  const project = text(source?.data?.lockState?.projectError);
  if (project && !errors.some((e) => e.file === 'design/checks.json')) {
    errors.push({ file: 'design/checks.json', message: project.replace(/^design\/checks\.json: /, ''), parts: null, isCard: false });
  }
  return errors;
}

/** Approvals whose card file is gone. They keep blocking their parts until the person withdraws them. */
function orphansOf(source) {
  const present = new Set([...cardsOf(source).map((e) => e.id), ...list(source?.data?.errors).map((e) => text(e?.cardId))]);
  return Object.entries(approvalsOf(source))
    .filter(([id]) => !present.has(id))
    .map(([id, a]) => ({ id, parts: list(a?.parts).map(text).filter(Boolean), by: a?.by, at: a?.at }));
}

/** Approvals that the approval file and the history log tell differently. Each needs a new decision. */
const disputedOf = (source) => records(source?.data?.disputed).map((d) => ({ id: text(d.id), parts: list(d.parts).map(text).filter(Boolean) }));

/** The server refused because the file on screen is no longer the file on disk. */
export const isStale = (err) => ['CARD_CHANGED', 'CHECKS_CHANGED', 'LOG_CHANGED', 'COMMAND_CHANGED'].includes(err?.code) || ['summary-changed', 'score-mismatch', 'trial-moved'].includes(err?.reason) || /changed since it was shown/i.test(err?.message ?? '');

/** One row per check, worst first. Only an explicit pass with a value counts as a pass. */
export function checkRows(data) {
  const checks = records(data?.checks);
  const unlocked = data?.lockState?.state === 'none';
  const altered = data?.lockState?.state === 'tampered';
  const results = records(data?.results).filter((r) => r.id !== 'checks-lock');
  const known = new Set(checks.map((c) => c.id));
  const extra = results.filter((r) => !known.has(r.id)).map((r) => ({ id: r.id, metric: r.id, limit: r.limit }));
  return [...checks, ...extra].map((check) => {
    const result = results.find((r) => r.id === check.id);
    let status = result?.status;
    let reason = text(result?.reason);
    if (!result) {
      status = 'skipped';
      reason = unlocked ? 'Not judged until you lock the limits' : 'No result was reported for this check';
    } else if (altered && status !== 'skipped') {
      status = 'skipped';
      reason = 'The stored limits were altered';
    } else if (status === 'pass' && (result.value === null || result.value === undefined)) {
      status = 'skipped';
      reason = reason || 'Reported as passing without a value';
    } else if (!Object.hasOwn(CHECK_STATUS, status)) {
      status = 'skipped';
      reason = reason || 'The result was not understood';
    }
    return {
      check: { ...check, limit: result?.limit ?? check.limit },
      status,
      value: result?.value ?? null,
      reason: reason || (status === 'skipped' ? 'No reason was given' : ''),
    };
  }).sort((a, b) => CHECK_STATUS[a.status].order - CHECK_STATUS[b.status].order);
}

function limitEffect(from, to) {
  if (!from) return 'New';
  if (!to) return 'Removed';
  if (from.op !== to.op || from.metric !== to.metric || from.unit !== to.unit || num(from.limit) === null || num(to.limit) === null) return 'Changed';
  if (from.limit === to.limit) return 'Reworded';
  if (from.op === '<=' || from.op === '<') return to.limit > from.limit ? 'Looser' : 'Stricter';
  if (from.op === '>=' || from.op === '>') return to.limit < from.limit ? 'Looser' : 'Stricter';
  return 'Changed';
}

/** Differences between the locked limits and the project file, in words. checks are the locked ones. */
export function limitChanges(differences, checks = []) {
  return list(differences).filter((d) => d?.change !== 'unreadable').map((d) => {
    if (!isObject(d)) return { effect: 'Changed', label: '', text: text(d) || 'Unknown edit' };
    let from = isObject(d.locked) ? d.locked : null;
    let to = isObject(d.project) ? d.project : null;
    if (isObject(d.fields)) {
      const base = records(checks).find((c) => c.id === d.id) ?? { metric: d.id };
      const side = (key) => Object.fromEntries(Object.entries(d.fields).map(([field, v]) => [field, v?.[key]]));
      from = { ...base, ...side('locked') };
      to = { ...base, ...side('project') };
    }
    if (!from && !to) return { effect: 'Changed', label: metricLabel(d.metric ?? d.id), text: text(d.message) || 'The edit was not described' };
    const words = from && to ? `${describeCheck(from)} → ${describeCheck(to)}` : describeCheck(from ?? to);
    return { effect: limitEffect(from, to), label: metricLabel((from ?? to).metric), text: words };
  });
}

const lockedBy = (data) => [data?.lockState?.lockedBy ?? data?.lock?.by, data?.lockState?.lockedAt ?? data?.lock?.at];
const weakens = (change) => ['Looser', 'Removed', 'Changed'].includes(change.effect);

/** What the goal of a trial means as a number to reach. */
export function describeGoal(trial) {
  const goal = trial?.goal ?? {};
  const metrics = trial?.baseline?.metrics;
  const start = metrics && Object.hasOwn(metrics, goal.metric) ? metrics[goal.metric] : null;
  const unit = text(start?.unit);
  const verb = pick({ down: 'Lower', up: 'Raise' }, goal.direction, null);
  if (goal.direction === 'exists') return `Make the new part ${text(goal.metric).replace(/\.massG$/, '')}, so that it can be measured and every locked check of it passes`;
  const lead = `${verb ?? 'Change'} ${metricLabel(goal.metric)} by at least ${formatQuantity(goal.minDelta, unit)}`;
  if (!verb || num(goal.minDelta) === null || num(start?.value) === null) {
    return `${lead}. ${num(start?.value) === null ? 'The starting value is missing' : 'The goal is incomplete'}, so this cannot be judged.`;
  }
  const target = Number((start.value + (goal.direction === 'down' ? -goal.minDelta : goal.minDelta)).toFixed(6));
  return `${lead}, from ${formatQuantity(start.value, unit)} to ${formatQuantity(target, unit)} or ${goal.direction === 'down' ? 'less' : 'more'}`;
}

const changesOf = (source) => limitChanges(source?.data?.lockState?.differences, source?.data?.checks);

/** Server reasons name metrics and checks by their file names; use the panel's words instead. */
function plainReason(reason, trial, checks, titles = []) {
  let words = text(reason).replace('Joint card null', 'The approval record').replace(' blocks null', ' blocks every part');
  for (const check of records(checks)) words = words.replaceAll(`Check ${text(check.id)} `, `Check "${metricLabel(check.metric)}" `);
  for (const [id, title] of titles) words = words.replace(`Joint card ${id} blocks`, `Joint "${title}" blocks`);
  const metrics = [trial?.goal?.metric, ...list(trial?.mayWorsen), ...records(checks).map((c) => c.metric)].map(text).filter((m) => m.includes('.'));
  for (const metric of new Set(metrics)) words = words.replaceAll(metric, metricLabel(metric));
  return words.replace(/\bboard\.[\w.-]+\.(\w+)/g, (metric, last) => (Object.hasOwn(BOARD_METRICS, last) ? metricLabel(metric) : metric));
}

const trialState = (trial) => pick({ accepted: 'accepted', rejected: 'rejected' }, trial?.status, 'open');

/** Reasons the Accept button must stay off; empty means it may be offered. */
export function acceptBlockers(trial, { lockState, errors = 0, checks = [], titles = [] } = {}) {
  const blockers = [];
  if (!trial?.score) {
    blockers.push('It has not been scored yet. Commit the change in the trial folder, then press Score');
  } else if (trial.score.accept !== true) {
    const reasons = list(trial.score.reasons).map((r) => plainReason(r, trial, checks, titles)).filter(Boolean);
    blockers.push(...(reasons.length ? reasons : ['The last score refused it without giving a reason. Press Score again']));
  } else if (trial.score.commit && trial.headCommit && trial.score.commit !== trial.headCommit) {
    blockers.push('The trial branch changed after it was scored. Press Score again');
  } else if (list(trial.uncommitted).length) {
    blockers.push('The trial folder has changes that are not committed. Commit or undo them, then press Score again');
  }
  if (lockState?.state !== 'locked') {
    blockers.push(pick({
      none: 'The limits are not locked yet. Lock them in the Checks tab',
      pending: 'Edits to the limits are waiting for your decision. Lock them in the Checks tab, or undo them in design/checks.json',
      tampered: 'The stored limits were changed outside this panel. Compare them in the Checks tab and lock them again',
    }, lockState?.state, 'The state of the limits is unknown. Reload this page'));
  }
  if (errors > 0) blockers.push(`${count(errors, 'card or check file')} could not be read. Correct what the message at the top names`);
  return blockers;
}

/** The five facts shown above the tabs. */
export function summarise({ cards, checks, trials }) {
  const failed = (key, tab, title, source) => ({ key, tab, title, value: 'Could not load', detail: text(source.error), tone: 'fail' });
  const tiles = [];

  if (cards?.error) {
    tiles.push(failed('joints', 'cards', 'Joints', cards));
  } else {
    const all = cardsOf(cards);
    const waiting = all.filter(needsApproval);
    const lost = orphansOf(cards).length;
    const doubted = text(cards?.data?.approvalProblem) ? 1 : 0;
    const broken = fileErrors(cards).length + lost;
    const problems = [doubted ? 'the approval record is in doubt' : '', broken - lost ? count(broken - lost, 'unreadable card') : '', lost ? count(lost, 'missing card') : ''].filter(Boolean).join(', ');
    const value = waiting.length
      ? count(waiting.length, 'needs approval', 'need approval')
      : problems || (all.length ? `All ${all.length} approved` : 'No joint cards');
    // Problems first: long titles are cut off after a few lines.
    const detail = [waiting.length ? problems.charAt(0).toUpperCase() + problems.slice(1) : '', waiting.length ? someNames(waiting.map((e) => e.title)) : ''].filter(Boolean).join('. ');
    tiles.push({ key: 'joints', tab: 'cards', title: 'Joints', value, detail, tone: broken || doubted ? 'fail' : waiting.length ? 'warn' : all.length ? 'pass' : 'none' });
  }

  if (checks?.error) {
    tiles.push(failed('failing', 'checks', 'Failing checks', checks), failed('skipped', 'checks', 'Skipped checks', checks), failed('limits', 'checks', 'Limits', checks));
  } else {
    const rows = checkRows(checks?.data);
    const failing = rows.filter((r) => r.status === 'fail');
    const skipped = rows.filter((r) => r.status === 'skipped');
    const broken = fileErrors(checks).length;
    const names = (some) => someNames(some.map((r) => metricLabel(r.check.metric)));
    const warned = rows.filter((r) => r.status === 'pass' && r.reason).length;
    tiles.push(
      broken && !failing.length
        ? { key: 'failing', tab: 'checks', title: 'Failing checks', value: count(broken, 'unreadable file'), detail: 'Trials cannot be accepted', tone: 'fail' }
        : { key: 'failing', tab: 'checks', title: 'Failing checks', value: failing.length ? count(failing.length, 'fails', 'fail') : rows.length ? 'None fail' : 'No checks', detail: [names(failing), warned ? `${count(warned, 'pass has', 'passes have')} a warning` : ''].filter(Boolean).join('. '), tone: failing.length ? 'fail' : warned ? 'warn' : rows.length && !skipped.length ? 'pass' : 'none' },
      { key: 'skipped', tab: 'checks', title: 'Skipped checks', value: skipped.length ? `${skipped.length} skipped` : rows.length ? 'None skipped' : 'No checks', detail: names(skipped), tone: skipped.length ? 'warn' : rows.length && !broken ? 'pass' : 'none' },
    );
    const log = checks?.data?.log;
    const state = log && log.ok !== true ? 'damaged' : checks?.data?.lockState?.state;
    const changes = changesOf(checks);
    const [by, at] = lockedBy(checks?.data);
    const weak = changes.filter(weakens).length;
    tiles.push({
      key: 'limits', tab: 'checks', title: 'Limits',
      ...pick({
        none: rows.length ? { value: 'Not locked', detail: 'Agents can still change them', tone: 'warn' } : { value: 'Nothing to lock', detail: '', tone: 'none' },
        locked: { value: 'Locked, unchanged', detail: byWhom(by, at), tone: 'pass' },
        pending: broken && !changes.length ? { value: 'Check file unreadable', detail: 'The locked limits still apply', tone: 'fail' } : { value: count(changes.length, 'edit proposed', 'edits proposed'), detail: `${weak ? `${count(weak, 'edit')} may weaken a check. ` : ''}The locked limits still apply`, tone: 'warn' },
        tampered: { value: 'Stored limits altered', detail: 'Trials cannot be accepted', tone: 'fail' },
        damaged: { value: 'History log damaged', detail: 'Past locks and approvals cannot be proved', tone: 'fail' },
      }, state, { value: 'State unknown', detail: 'The server did not say if they are locked', tone: 'warn' }),
    });
  }

  if (trials?.error) {
    tiles.push(failed('trials', 'trials', 'Trials', trials));
  } else {
    const open = records(trials?.data?.trials).filter((t) => trialState(t) === 'open');
    tiles.push({ key: 'trials', tab: 'trials', title: 'Trials', value: open.length ? `${open.length} open` : 'None open', detail: open.length ? describeGoal(open[0]) : '', tone: open.length ? 'info' : 'none' });
  }
  return tiles;
}

// ---------------------------------------------------------------------------
// Small pieces of markup
// ---------------------------------------------------------------------------

const chip = (cls, label) => `<span class="design-chip ${cls}">${esc(label)}</span>`;
const muted = (words) => `<p class="design-muted">${esc(words)}</p>`;
const notGiven = '<p class="design-missing">Not given</p>';
const loadError = (what, source) => `<div class="design-note is-fail" role="alert"><strong>${esc(what)} could not be loaded</strong><span>${esc(source.error)}</span></div>`;
const button = (action, label, { id = '', cls = 'mini-btn', disabled = false, extra = '' } = {}) => (
  `<button type="button" class="${cls}" data-action="${action}" data-id="${esc(id)}" data-key="${esc(`${action}:${id}`)}"${disabled ? ' disabled data-off' : ''}${extra}>${esc(label)}</button>`
);

function errorNotes(source) {
  return fileErrors(source).map((e) => `<div class="design-note is-fail" role="alert"><strong>Cannot use ${esc(e.file)}</strong><span>${esc(e.message)}.</span><span>${e.isCard ? `Until it is fixed it blocks ${e.parts?.length ? esc(joinWords(e.parts)) : 'every part'}, and trials cannot be accepted.` : 'Trials cannot be accepted until this is fixed.'}</span></div>`).join('');
}

const partName = (ref) => [text(ref?.part) || 'unnamed part', text(ref?.ref)].filter(Boolean).join(' ');

const noticeHtml = (words) => (words ? `<div class="design-note is-warn" role="alert"><span>${esc(words)}</span></div>` : '');

// ---------------------------------------------------------------------------
// Cross-section
// ---------------------------------------------------------------------------

const SECTION_W = 460;
const SECTION_H = 300;

function readLines(lines, fewest) {
  return list(lines)
    .map((line) => list(line).map((p) => [num(p?.[0]), num(p?.[1])]))
    .filter((line) => line.length >= fewest && line.every((p) => p[0] !== null && p[1] !== null));
}

function boundsOf(loops) {
  const pts = loops.flat();
  if (!pts.length) return null;
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of pts) {
    x0 = Math.min(x0, x);
    y0 = Math.min(y0, y);
    x1 = Math.max(x1, x);
    y1 = Math.max(y1, y);
  }
  return [x0, y0, x1, y1];
}

/** The area where the two parts meet, or null when it is most of the drawing anyway. */
function jointArea(a, b, whole) {
  if (!a || !b) return null;
  const box = [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];
  const size = Math.max(box[2] - box[0], box[3] - box[1]);
  if (box[2] < box[0] || box[3] < box[1] || !(size > 0)) return null;
  const pad = size * 0.35;
  const view = [box[0] - pad, box[1] - pad, box[2] + pad, box[3] + pad];
  return Math.max(whole[2] - whole[0], whole[3] - whole[1]) > 1.8 * Math.max(view[2] - view[0], view[3] - view[1]) ? view : null;
}

/** Cross-section of both parts. section is { status: 'loading'|'ok'|'error'|'none', data, error }. */
export function renderSection(section, { a, b, uid = 0, whole = false, id = '' } = {}) {
  const note = (cls, words) => `<div class="design-note ${cls}" role="status"><span>${esc(words)}</span></div>`;
  if (section?.status === 'error') return note('is-warn', `The cross-section could not be drawn: ${text(section.error) || 'no reason was given'}`);
  if (section?.status === 'none') return note('is-warn', 'This card does not say where to cut, so there is no cross-section.');
  if (section?.status !== 'ok') return '<div class="design-section-empty" role="status">Drawing the cross-section…</div>';

  const sides = [['a', a, section.data?.a], ['b', b, section.data?.b]].map(([key, name, side]) => ({ key, name, side, loops: readLines(side?.loops, 3), chains: readLines(side?.openChains, 2) }));
  const linesOf = (s) => [...s.loops, ...s.chains];
  const all = boundsOf(sides.flatMap(linesOf));
  const notes = [];
  for (const s of sides) {
    const open = num(s.side?.open) || s.chains.length;
    if (!s.loops.length && !open) notes.push(note('is-warn', text(s.side?.reason) ? `${s.name} is not shown: ${text(s.side.reason)}` : `The plane does not cut ${s.name}.`));
    else if (open) notes.push(note('is-warn', `The model of ${s.name} has ${count(open, 'open edge')} here. The outline is left open where the model has a gap, and that area is not filled.`));
  }
  if (!all || !(all[2] - all[0] > 0 && all[3] - all[1] > 0)) return notes.join('');

  const joint = jointArea(boundsOf(linesOf(sides[0])), boundsOf(linesOf(sides[1])), all);
  const view = joint && !whole ? joint : all;
  const pad = 14;
  const scale = Math.min((SECTION_W - 2 * pad) / (view[2] - view[0]), (SECTION_H - 2 * pad - 20) / (view[3] - view[1]));
  const drawnW = (view[2] - view[0]) * scale;
  const height = Number(((view[3] - view[1]) * scale + 2 * pad + 20).toFixed(1));
  const left = (SECTION_W - drawnW) / 2;
  const at = ([x, y]) => `${(left + (x - view[0]) * scale).toFixed(1)} ${(pad + (view[3] - y) * scale).toFixed(1)}`;
  const target = (view[2] - view[0]) / 4;
  const power = 10 ** Math.floor(Math.log10(target));
  const bar = [5, 2, 1].map((m) => m * power).find((v) => v <= target) ?? power;
  const [bx, by] = [pad, height - 9];

  const defs = sides.map(({ key }) => `<pattern id="section-fill-${key}-${uid}" width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(${key === 'a' ? 45 : -45})"><rect class="section-tint" width="7" height="7"/><line class="section-hatch" x1="0" y1="0" x2="0" y2="7"/></pattern>`);
  // Pattern content does not inherit from its user, so each pattern sits in a coloured group.
  const shapes = sides.filter((s) => s.loops.length).map(({ key, name, loops }) => (
    `<path class="section-shape section-${key}" fill="url(#section-fill-${key}-${uid})" fill-rule="evenodd" d="${loops.map((l) => `M${l.map(at).join('L')}Z`).join('')}"><title>${esc(name)}</title></path>`
  ));
  // Open chains are shown as they are: closing them would invent an outline.
  const gaps = sides.flatMap((s) => s.chains.map((line) => `<path class="section-open" fill="none" stroke="currentColor" stroke-dasharray="5 3" d="M${line.map(at).join('L')}"><title>${esc(`Open outline of ${s.name}`)}</title></path>`));
  const legend = sides.map(({ key, name }) => `<li><span class="section-swatch section-${key}" aria-hidden="true"></span>${esc(name)}</li>`).join('')
    + (gaps.length ? '<li class="section-open"><span class="section-gap" aria-hidden="true"></span>Open outline</li>' : '');
  const zoom = joint ? button('zoom-section', whole ? 'Show the joint only' : 'Show whole parts', { id }) : '';
  return `<figure class="design-section"><svg role="img" aria-label="${esc(`Cross-section of ${a} and ${b}`)}" viewBox="0 0 ${SECTION_W} ${height}" xmlns="http://www.w3.org/2000/svg"><defs><g class="section-a">${defs[0]}</g><g class="section-b">${defs[1]}</g></defs>${shapes.join('')}${gaps.join('')}<g class="section-scale"><rect x="${bx - 6}" y="${by - 15}" width="${(bar * scale + 12).toFixed(1)}" height="22"/><line stroke="currentColor" x1="${bx}" y1="${by}" x2="${(bx + bar * scale).toFixed(1)}" y2="${by}"/><text x="${bx}" y="${by - 4}">${formatNumber(bar, 4)} mm</text></g></svg><figcaption><ul class="section-legend">${legend}</ul>${zoom}</figcaption></figure>${notes.join('')}${muted('Crossed hatching means the two parts overlap.')}`;
}

// ---------------------------------------------------------------------------
// Cards
// ---------------------------------------------------------------------------

function describeConstraints(constrains) {
  const words = list(constrains).map(text).filter(Boolean);
  const axis = (re) => words.map((w) => w.match(re)?.[1]?.toUpperCase()).filter(Boolean);
  const move = axis(/^([xyz])$/i);
  const turn = axis(/^r([xyz])$/i);
  const other = words.filter((w) => !/^r?[xyz]$/i.test(w));
  return [move.length ? `movement in ${joinWords(move)}` : '', turn.length ? `rotation about ${joinWords(turn)}` : '', ...other].filter(Boolean).join(', ');
}

const FIT_WORDS = {
  clearance: ['is-info', 'Always clear'],
  press: ['is-info', 'Always tight'],
  either: ['is-warn', 'Can be loose or tight'],
};

/** Free data as indented lines. */
function plainLines(value, depth = 0) {
  const pad = '  '.repeat(depth);
  if (!value || typeof value !== 'object') return [`${pad}${value === null ? 'null' : String(value)}`];
  const entries = Object.entries(value);
  if (!entries.length) return [`${pad}(empty)`];
  return entries.flatMap(([key, item]) => {
    const name = Array.isArray(value) ? `${Number(key) + 1}.` : `${key}:`;
    return item && typeof item === 'object' ? [`${pad}${name}`, ...plainLines(item, depth + 1)] : [`${pad}${name} ${plainLines(item)[0]}`];
  });
}

/** What the card holds beside its own sections. It is part of what is approved, so it is all here. */
function notesHtml(card) {
  const notes = card.design === undefined ? '' : `<section><h4 class="section-label">Free notes on this card</h4><pre class="design-items" tabindex="0" aria-label="Free notes">${esc(plainLines(card.design).join('\n'))}</pre></section>`;
  return `${notes}<p class="design-muted">Card ${esc(text(card.id) || 'without an id')}, format ${esc(text(card.schema) || 'not given')}</p>`;
}

/** Where the joint is cut for its picture. */
const cutText = (section) => `Cut through ${vector(section?.origin)} mm, square to ${vector(section?.normal)}`;

function sharedHtml(card) {
  const rows = records(card.shared).map((s) => (
    `<tr><th scope="row">${esc(text(s.name) || 'Unnamed dimension')}</th><td>${exact(s.value, text(s.unit))}</td><td>${s.owner === 'a' || s.owner === 'b' ? esc(partName(card[s.owner])) : '<span class="design-missing">not given</span>'}</td></tr>`
  ));
  return rows.length ? `<section><h4 class="section-label">Shared dimensions</h4><div class="design-table-wrap"><table class="design-table"><thead><tr><th scope="col">Dimension</th><th scope="col">Value</th><th scope="col">Set by</th></tr></thead><tbody>${rows.join('')}</tbody></table></div>${muted('The other side must follow the side that sets it.')}</section>` : '';
}

const placeWords = (m) => (!isObject(m) ? '' : m.kind === 'diameter' ? `diameter at ${vector(m.at)}` : `${text(m.kind)} from ${vector(m.from)} towards ${vector(m.toward)}`);

const ROW_STATE = {
  pass: ['is-pass', 'Agrees'], fail: ['is-fail', 'Does not agree'], warn: ['is-warn', 'May not agree'], planned: ['is-info', 'Planned'], open: ['is-skipped', 'Not measured'],
};

/** The card's values beside those of the model. `check` is { status, data } of the request for them. */
export function renderJointCheck(card, check) {
  const stated = Array.isArray(card.holes);
  const facts = [
    ...records(card.holes).map((h) => [text(h.name), `${text(h.count)} holes: ${partName(card.a)} ${formatQuantity(h.aDiameterMm, 'mm', 12)}, ${partName(card.b)} ${formatQuantity(h.bDiameterMm, 'mm', 12)}${num(h.diameterTolMm) === null ? '' : ` (± ${formatQuantity(h.diameterTolMm, 'mm', 12)})`}, in line within ${formatQuantity(h.positionTolMm, 'mm', 12)}${num(h.screwMm) === null ? '' : `. Screw ${formatQuantity(h.screwMm, 'mm', 12)}${h.screwInto ? `, thread in ${partName(card[h.screwInto])}` : ''}`}${records(h.heads).map((d) => `. Head or nut on ${partName(card[d.side])}: ${formatQuantity(d.diameterMm, 'mm', 12)} wide, ${formatQuantity(d.heightMm, 'mm', 12)} high`).join('')}`]),
    ...(isObject(card.overlap) ? [['Allowed overlap', `up to ${formatQuantity(card.overlap.maxDepthMm, 'mm', 12)} deep: ${text(card.overlap.why)}`]] : []),
    ...(text(card.planned) ? [['Planned change', text(card.planned)]] : []),
    ...[...records(card.fits).map((f) => [f.feature, f.measure]), ...records(card.shared).map((s) => [`${text(s.name)}${num(s.tolMm) === null ? '' : ` (± ${formatQuantity(s.tolMm, 'mm', 12)})`}`, s.measure])].filter(([, m]) => isObject(m)).map(([name, m]) => [text(name), `measured as ${placeWords(m)}${m.side ? ` on ${partName(card[m.side])}` : ''}`]),
  ];
  const rows = records(check?.data?.rows);
  const said = facts.length ? `<ul class="design-list">${facts.map(([name, words]) => `<li><strong>${esc(name)}</strong><span>${esc(words)}</span></li>`).join('')}</ul>` : '';
  const none = stated ? (card.holes.length ? '' : muted('The card says that no holes have to line up.')) : '<p class="design-missing">The card does not say which holes must line up, so that is not checked.</p>';
  const table = check?.status === 'loading' ? muted('Measuring the model…')
    : check?.status === 'error' ? muted(`The model could not be measured: ${text(check.error)}`)
      : rows.length ? `<div class="design-table-wrap"><table class="design-table design-stack"><thead><tr><th scope="col">What</th><th scope="col">Card</th><th scope="col">Model</th><th scope="col">Result</th></tr></thead><tbody>${rows.map((r) => {
        const [cls, label] = pick(ROW_STATE, r.status, ROW_STATE.open);
        const pair = rows.some((x) => x.a !== rows[0].a || x.b !== rows[0].b) ? `<span class="design-sub">${esc(`${text(r.a)} to ${text(r.b)}`)}</span>` : '';
        return `<tr><th scope="row">${esc(text(r.name))}${pair}${list(r.words).map((w) => `<span class="design-sub">${esc(text(w))}</span>`).join('')}</th><td data-label="Card" class="design-wrap">${esc(text(r.card) || '–')}</td><td data-label="Model" class="design-wrap">${esc(text(r.model) || '–')}</td><td>${chip(cls, label)}</td></tr>`;
      }).join('')}</tbody></table></div>` : '';
  return `<section><h4 class="section-label">Card and model</h4>${none}${said}${table}</section>`;
}

function mechanicalHtml(card) {
  const locating = records(card.locating).map((l) => {
    const stops = describeConstraints(l.constrains);
    const holds = list(l.constrains).map(text).join(', ');
    return `<li><strong>${esc(text(l.feature) || 'Unnamed feature')}</strong><span>${stops ? `Stops ${esc(stops)} <span class="design-muted">(${esc(holds)})</span>` : 'Does not say what it stops'}</span></li>`;
  });
  const loads = records(card.loads).map((l) => (
    `<li><strong>${esc(text(l.name) || 'Unnamed load')}, <span class="design-num">${exact(l.value, text(l.unit))}</span></strong><span>${text(l.path) || list(l.path).length ? `Carried through ${esc(text(l.path) || list(l.path).map(text).join(' → '))}` : 'Does not say what carries it'}</span></li>`
  ));
  const fits = records(card.fits).map((f) => {
    const fit = fitClearance(f);
    const hole = f.hole ?? 'b';
    const known = hole === 'a' || hole === 'b';
    const [cls, words] = fit ? FIT_WORDS[fit.kind] : ['is-warn', known ? 'Tolerances missing' : 'Bore side unclear'];
    const band = (tol) => (list(tol).length ? list(tol).map((v) => `${num(v) > 0 ? '+' : ''}${formatNumber(v, 12)}`).join(' to ') : 'not given');
    const tolerances = `${partName(card.a)} ${band(f.aTolMm)} mm, ${partName(card.b)} ${band(f.bTolMm)} mm`;
    return `<tr><th scope="row">${esc(text(f.feature) || 'Unnamed fit')}${known ? `<span class="design-sub">Bore in ${esc(partName(card[hole]))}</span>` : ''}<span class="design-sub">${esc(tolerances)}</span></th><td data-label="Size">${exact(f.nominalMm, 'mm')}</td><td data-label="Least">${fit ? formatQuantity(fit.min, 'mm') : '?'}</td><td data-label="Most">${fit ? formatQuantity(fit.max, 'mm') : '?'}</td><td>${chip(cls, words)}</td></tr>`;
  });
  const steps = list(card.assembly).map(text).filter(Boolean).map((s) => `<li>${esc(s)}</li>`);
  return {
    side: `<section><h4 class="section-label">What locates the parts</h4>${locating.length ? `<ul class="design-list">${locating.join('')}</ul>` : notGiven}</section>`
      + `<section><h4 class="section-label">What carries each load</h4>${loads.length ? `<ul class="design-list">${loads.join('')}</ul>` : notGiven}</section>`,
    below: `<section><h4 class="section-label">Fits</h4>${fits.length ? `<div class="design-table-wrap"><table class="design-table design-stack"><thead><tr><th scope="col">Where</th><th scope="col">Size</th><th scope="col">Least clearance</th><th scope="col">Most clearance</th><th scope="col">Result</th></tr></thead><tbody>${fits.join('')}</tbody></table></div>${fits.length && records(card.fits).some((f) => (fitClearance(f)?.min ?? 0) < 0) ? muted('A clearance below zero means the parts press together.') : ''}` : notGiven}</section>`
      + sharedHtml(card)
      + `<section><h4 class="section-label">Assembly steps</h4>${steps.length ? `<ol class="design-steps">${steps.join('')}</ol>` : notGiven}</section>` + notesHtml(card),
  };
}

/** What is on each side of an electrical joint: the socket or plug, the lead that goes into it, loose ends. */
function connectorsHtml(card) {
  const rows = [];
  for (const side of ['a', 'b']) {
    const end = card[side] ?? {};
    const row = (what, details) => rows.push(`<tr><th scope="row">${esc(partName(end))}</th><td>${what}</td><td class="design-wrap">${details}</td></tr>`);
    for (const [key, what] of [['connector', 'Connector'], ['cable', 'End of the lead']]) {
      const c = end[key];
      if (isObject(c)) row(what, esc(`${text(c.family) || 'type not given'}, ${text(c.gender) || 'gender not given'}, ${formatNumber(c.positions, 0)} positions, key: ${text(c.keying) || 'not given'}`));
    }
    for (const t of records(end.terminals)) row('Loose terminal', esc(`${text(t.kind) || 'kind not given'}${text(t.size) ? `, ${text(t.size)}` : ''}, pins ${list(t.pins).map(text).join(', ') || 'not given'}`));
  }
  if (!rows.length) return `<section><h4 class="section-label">Connectors</h4>${muted('The card does not say what the connectors are, so wrong plugs cannot be found.')}</section>`;
  return `<section><h4 class="section-label">Connectors</h4><div class="design-table-wrap"><table class="design-table design-stack"><thead><tr><th scope="col">Side</th><th scope="col">Part of it</th><th scope="col">Type</th></tr></thead><tbody>${rows.join('')}</tbody></table></div></section>`;
}

/** The rest of what a card says about one pin, in one line. */
function pinWords(p) {
  return [
    text(p.role) === 'nc' ? 'not connected (nc)' : text(p.role),
    text(p.function),
    num(p.voltageV) === null ? '' : formatQuantity(p.voltageV, 'V', 12),
    p.switchedBy === null ? 'always live, no switch' : text(p.switchedBy) && `switched by ${text(p.switchedBy)}`,
    text(p.domain) && `ground domain ${text(p.domain)}`,
    text(p.bus) && `bus ${text(p.bus)}`,
    text(p.aNet) && `called ${text(p.aNet)} on the first board`,
    text(p.bNet) && `called ${text(p.bNet)} on the second board`,
  ].filter(Boolean).join(' · ');
}

function electricalHtml(card) {
  const pins = records(card.pins);
  const uses = (key, value) => pins.filter((p) => text(p[key]) && text(p[key]) === text(value)).length;
  const rows = pins.map((p) => {
    const current = num(p.currentA);
    const rated = num(p.ratedA);
    let [cls, words] = ['', ''];
    if (uses('aPin', p.aPin) > 1 || uses('bPin', p.bPin) > 1) [cls, words] = ['is-fail', 'Pin used twice'];
    else if (current !== null && rated !== null && current > rated) [cls, words] = ['is-fail', 'Over rating'];
    else if (rated === null) [cls, words] = ['is-warn', 'No rating'];
    else if (current === null) [cls, words] = ['is-warn', 'No current given'];
    const share = current !== null && rated > 0 ? Math.round((current / rated) * 100) : null;
    const meter = share === null ? '' : `<span class="design-meter" aria-hidden="true"><i style="width:${Math.min(100, Math.max(0, share))}%"></i></span>`;
    return `<tr class="${cls}"><th scope="row">${esc(text(p.aPin) || '?')}</th><td class="design-net" data-label="Net">${esc(text(p.net) || 'no net name')}${pinWords(p) ? `<span class="design-sub">${esc(pinWords(p))}</span>` : ''}</td><td data-label="To pin">${esc(text(p.bPin) || '?')}</td><td data-label="Current">${exact(current, 'A')} of ${exact(rated, 'A')}${meter}</td><td>${words ? chip(cls, words) : `${share}%`}</td></tr>`;
  });
  return `<dl class="design-facts"><div><dt>Voltage</dt><dd>${exact(card.voltageV, 'V')}</dd></div><div><dt>Way round</dt><dd>${esc(text(card.orientation) || 'not given')}</dd></div>${text(card.interchange) ? `<div><dt>May be plugged into any card of group</dt><dd>${esc(text(card.interchange))}</dd></div>` : ''}</dl>`
    + connectorsHtml(card)
    + `<section><h4 class="section-label">Pin map</h4>${rows.length ? `<div class="design-table-wrap"><table class="design-table design-stack design-pins"><thead><tr><th scope="col">${esc(partName(card.a))} pin</th><th scope="col">Net</th><th scope="col">${esc(partName(card.b))} pin</th><th scope="col">Current of rating</th><th scope="col">Load</th></tr></thead><tbody>${rows.join('')}</tbody></table></div>` : notGiven}</section>`
    + sharedHtml(card) + notesHtml(card);
}

/** Part names that the model does not have. On an approved card this leaves a real part unprotected. */
function missingHtml(entry) {
  if (!entry.missing.length) return '';
  const names = joinWords(entry.missing);
  const verb = entry.missing.length === 1 ? 'is' : 'are';
  return entry.state === 'approved'
    ? `<div class="design-note is-fail"><strong>${esc(names)} ${verb} not in the model</strong><span>Trials that change the other parts of this card cannot be accepted until this is solved. If the name is misspelt, the real part is not protected by this card. Correct it and approve the card again. For something that is never in the model, such as a bought motor, add the name to design.notInModel in cad-ide.json.</span></div>`
    : `<div class="design-note is-info"><span>${esc(names)} ${verb} not in the model yet.</span></div>`;
}

/**
 * One joint card. The body, with its cross-sections, is only written when the card is open.
 * `sections` holds one entry for each pair of parts; `wholes` says which of them show the whole parts.
 */
export function renderCard(entry, { open = false, index = 0, section = null, sections = [section], whole = false, wholes = [whole], notice = '', joint = null } = {}) {
  const { card, pairs } = entry;
  const more = pairs.length - 1;
  const [a, b] = [partName(card.a), partName(card.b)];
  const state = entry.errors.length ? { cls: 'is-fail', label: 'Incomplete' } : CARD_STATE[entry.state];
  const summary = `<summary data-key="${esc(`card:${entry.id}`)}"><span class="design-card-title"><strong>${esc(entry.title)}</strong><span>${esc(a)} to ${esc(b)}${more > 0 ? ` and ${count(more, 'more pair')}` : ''}</span></span>${entry.missing.length ? chip(entry.state === 'approved' ? 'is-fail' : 'is-info', entry.state === 'approved' ? 'Part not in model' : 'Part not drawn yet') : ''}${entry.pinCheck.wrong.length ? chip('is-fail', 'Pins do not match') : ''}${chip(state.cls, state.label)}</summary>`;
  if (!open) return `<details class="design-card" data-card="${esc(entry.id)}">${summary}</details>`;

  const problems = entry.errors.length
    ? `<div class="design-note is-fail"><strong>This card cannot be approved yet</strong><ul>${entry.errors.map((e) => `<li>${esc(e)}</li>`).join('')}</ul></div>`
    : '';
  const { wrong, open: unknown } = entry.pinCheck;
  const pinNotes = (wrong.length ? `<div class="design-note is-fail"><strong>The board does not match this pin map</strong><ul>${wrong.map((w) => `<li>${esc(w)}</li>`).join('')}</ul><span>Trials cannot be accepted until the card or the board is corrected.</span></div>` : '')
    + (unknown.length ? `<div class="design-note is-info"><strong>Not compared with a board</strong><ul>${unknown.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></div>` : '');
  let body;
  if (card.kind === 'electrical') {
    body = pinNotes + electricalHtml(card) + (more > 0 ? `<section><h4 class="section-label">The same connection elsewhere</h4><ul class="design-list">${pairs.slice(1).map((p) => `<li>${esc(pairName(p))}</li>`).join('')}</ul></section>` : '');
  } else {
    const view = (i) => renderSection(sections[i], { a: i ? pairs[i].a : a, b: i ? pairs[i].b : b, uid: `${index}-${i}`, whole: wholes[i] === true, id: `${entry.id}#${i}` });
    const { side, below } = mechanicalHtml(card);
    const cut = (section) => (isObject(section) ? muted(cutText(section)) : '');
    body = `<div class="design-split"><div>${view(0)}${cut(card.section)}</div><div>${side}</div></div>${renderJointCheck(card, joint)}${below}`
      + (more > 0 ? `<section><h4 class="section-label">The same joint elsewhere</h4>${muted('Your approval covers these too.')}<div class="design-pairs">${pairs.slice(1).map((p, i) => `<div><h5>${esc(pairName(p))}</h5>${view(i + 1)}${cut(records(card.appliesTo)[i]?.section)}</div>`).join('')}</div></section>` : '');
  }
  const approved = entry.state === 'approved' && !entry.errors.length;
  const who = byWhom(entry.approvedBy, entry.approvedAt);
  const unversioned = !approved && !entry.errors.length && !entry.hash
    ? '<div class="design-note is-warn"><span>The server did not say which version of this card is shown, so it cannot be approved.</span></div>' : '';
  const undo = entry.state === 'unverified' ? button('withdraw', 'Withdraw approval…', { id: entry.id }) : '';
  const foot = `<div class="design-actions">${button('show-parts', 'Show parts in 3D', { id: entry.id })}${undo}${approved ? `${button('withdraw', 'Withdraw approval…', { id: entry.id })}<span class="design-muted">Approved ${esc(who)}</span>` : button('approve', 'Approve this joint…', { id: entry.id, cls: 'primary-btn small', disabled: entry.errors.length > 0 || !entry.hash })}</div>`;
  return `<details class="design-card" data-card="${esc(entry.id)}" open>${summary}<div class="design-card-body">${noticeHtml(notice)}${problems}${missingHtml(entry)}${body}${unversioned}${foot}</div></details>`;
}

/** Connectors on different cards that fit each other but should not. */
function matingHtml(source, folds) {
  const { mating } = source?.data ?? {};
  if (!isObject(mating) || !cardsOf(source).some((e) => e.card.kind === 'electrical')) return '';
  const findings = records(mating.findings);
  const skipped = records(mating.skipped).map((s) => text(s.reason)).filter(Boolean);
  const notes = list(mating.notes).map(text).filter(Boolean);
  const fails = findings.filter((f) => f.severity === 'fail').length;
  const words = [fails ? count(fails, 'dangerous pair') : '', findings.length - fails ? count(findings.length - fails, 'other pair') : '', skipped.length ? `${skipped.length} not compared` : ''].filter(Boolean).join(', ');
  const [cls, label] = fails ? ['is-fail', 'Must fix'] : skipped.length ? ['is-skipped', 'Not fully checked'] : findings.length ? ['is-warn', 'Look at these'] : ['is-pass', 'None found'];
  const open = folds.get('mating') ?? fails > 0;
  const plain = (title, items) => (items.length ? `<h5 class="section-label">${title}</h5><ul class="design-list">${items.map((s) => `<li>${esc(s)}</li>`).join('')}</ul>` : '');
  return `<details class="design-fold" data-fold="mating"${open ? ' open' : ''}><summary data-key="fold:mating"><strong>Plugs that fit the wrong socket</strong><span class="design-muted">${esc(words)}</span>${chip(cls, label)}</summary><div class="design-card-body">`
    + (findings.length ? `<ul class="design-list design-changes">${findings.map((f) => { const s = pick(SEVERITY, f.severity, SEVERITY.warn); return `<li>${chip(s.cls, s.label)}<span>${esc(text(f.message) || 'No description given')}</span></li>`; }).join('')}</ul>` : '')
    + plain('Not compared', skipped) + plain('Notes', notes)
    + (findings.length || skipped.length || notes.length ? '' : muted('Every connector pair that fits was compared.')) + '</div></details>';
}

/** Choices above a long list of cards. */
function filterHtml(entries, shown, { state = '', part = '' }) {
  const states = new Map();
  const parts = new Map();
  const add = (map, key) => map.set(key, (map.get(key) ?? 0) + 1);
  for (const e of entries) {
    add(states, groupOf(e));
    for (const p of partsOf(e)) add(parts, p);
  }
  if (part && !parts.has(part)) parts.set(part, 0);
  const option = (value, label, now) => `<option value="${esc(value)}"${value === now ? ' selected' : ''}>${esc(label)}</option>`;
  const stateOptions = CARD_GROUPS.filter(([key]) => states.has(key) || key === state).map(([key, label]) => option(key, `${label} (${states.get(key) ?? 0})`, state));
  const partOptions = [...parts].sort(([x], [y]) => x.localeCompare(y, undefined, { numeric: true })).map(([name, n]) => `<option value="${esc(name)}"${name === part ? ' selected' : ''}>${esc(name)} (${n})</option>`);
  return `<div class="design-filter"><label>State <select data-filter="state" data-key="filter:state">${option('', 'Any state', state)}${stateOptions.join('')}</select></label><label>Part <select data-filter="part" data-key="filter:part">${option('', 'Any part', part)}${partOptions.join('')}</select></label><span class="design-muted" role="status">${shown === entries.length ? `${entries.length} cards` : `${shown} of ${entries.length} cards`}</span></div>`;
}

/** Cards in the order of the list: groups first, then those that can be decided now, then by title. */
function sortedCards(source) {
  const rank = new Map(CARD_GROUPS.map(([key], i) => [key, i]));
  return cardsOf(source).map((entry, index) => ({ entry, index }))
    .sort((x, y) => rank.get(groupOf(x.entry)) - rank.get(groupOf(y.entry))
      || Number(x.entry.missing.length > 0) - Number(y.entry.missing.length > 0)
      || x.entry.title.localeCompare(y.entry.title, undefined, { numeric: true }));
}

export function renderCards(source, { open = new Set(), sections = new Map(), joints = new Map(), whole = new Set(), notice = null, filter = {}, folds = new Map() } = {}) {
  if (source?.error) return loadError('Joint cards', source);
  const entries = cardsOf(source);
  const known = new Map(entries.map((e) => [e.id, e.title]));
  const disputed = disputedOf(source);
  const doubt = text(source?.data?.approvalProblem);
  const doubts = !doubt ? '' : `<div class="design-note is-fail" role="alert"><strong>Your approvals cannot be proved</strong><span>${esc(doubt)}. Nothing counts as approved until this is solved.</span>${disputed.length ? `<span>Read each of these again, then approve it or withdraw your approval:</span><ul class="design-disputed">${disputed.map((d) => `<li><span>${esc(known.get(d.id) ?? `${d.id} (its file is gone)`)}</span>${known.has(d.id) ? button('open-card', 'Open the card', { id: d.id }) : button('withdraw', 'Withdraw approval…', { id: d.id })}</li>`).join('')}</ul>` : ''}</div>`;
  const errors = errorNotes(source) + doubts + orphansOf(source).map((o) => (
    `<div class="design-note is-fail" role="alert"><strong>The approved card "${esc(o.id)}" is missing</strong><span>It was approved ${esc(byWhom(o.by, o.at))}, but its file is gone. It still blocks ${o.parts.length ? esc(joinWords(o.parts)) : 'every part'}. Restore the file, or withdraw your approval if it was removed on purpose.</span>${button('withdraw', 'Withdraw approval…', { id: o.id })}</div>`
  )).join('');
  if (!entries.length) return errors || muted('No joint cards yet. Each place where two parts meet needs one before those parts are drawn. An agent writes the card, and you approve it here.');
  const shown = sortedCards(source).filter(({ entry }) => (!filter.state || groupOf(entry) === filter.state) && (!filter.part || partsOf(entry).includes(filter.part)));
  const write = ({ entry, index }) => renderCard(entry, {
    open: open.has(entry.id), index, joint: joints.get(entry.id) ?? null,
    sections: entry.pairs.map((_, i) => sections.get(`${entry.id}#${i}`)),
    wholes: entry.pairs.map((_, i) => whole.has(`${entry.id}#${i}`)),
    notice: notice?.id === entry.id ? notice.words : '',
  });
  const groups = CARD_GROUPS.map(([key, title]) => {
    const own = shown.filter(({ entry }) => groupOf(entry) === key);
    return own.length ? `<section class="design-group"><h4 class="section-label">${title} (${own.length})</h4>${own.map(write).join('')}</section>` : '';
  });
  const filters = entries.length >= FILTER_FROM || filter.state || filter.part ? filterHtml(entries, shown.length, filter) : '';
  return errors + matingHtml(source, folds) + filters + (shown.length ? groups.join('') : muted('No card matches this choice.'));
}

// ---------------------------------------------------------------------------
// Checks and banners
// ---------------------------------------------------------------------------

const EFFECT_CLASS = { Looser: 'is-fail', Removed: 'is-fail', Changed: 'is-warn', Stricter: 'is-info', New: 'is-info', Reworded: 'is-info' };

function changesHtml(changes) {
  return `<ul class="design-list design-changes">${changes.map((c) => `<li>${chip(EFFECT_CLASS[c.effect], c.effect)}<span>${c.label ? `<strong>${esc(c.label)}:</strong> ` : ''}${prose(c.text)}</span></li>`).join('')}</ul>`;
}

export function renderBanners({ cards, checks, findings, trials } = {}) {
  const out = [];
  const data = checks?.data;
  const banner = (cls, title, words, action = '') => out.push(`<div class="design-note design-banner ${cls}" role="${cls === 'is-fail' ? 'alert' : 'status'}"><strong>${esc(title)}</strong><span>${esc(words)}</span>${action}</div>`);
  if (data?.lockState?.state === 'tampered') {
    banner('is-fail', 'The stored limits were changed outside this panel', `${text(data.lockState.reason) || 'They no longer match the history log'}. No result here can be trusted, and trials cannot be accepted, until you check the limits and lock them again.`);
  }
  const log = data?.log ?? (findings?.data?.ok === false ? findings.data : null);
  if (log?.interrupted) {
    banner('is-fail', 'The last line of the history log was not finished', 'The IDE stopped while writing it, or somebody added it by hand. Approvals, locks and trials wait until you have looked at it.', button('repair-log', 'Look at the line…'));
  } else if (log && log.ok !== true) {
    banner('is-fail', 'The history log is damaged', `Lines were edited or removed${text(log.brokenAt) ? `, starting at entry ${text(log.brokenAt)}` : ''}. Earlier approvals and locks cannot be proved from it. Look at the folder .cad-ide/design and find out who changed it. Then move that folder out of the project, approve the cards and lock the limits again.`);
  }
  const changes = changesOf(checks);
  if (data?.lockState?.state === 'pending' && changes.length) {
    const weak = changes.filter(weakens).length;
    banner(weak ? 'is-warn' : 'is-info', `${count(changes.length, 'limit edit')} proposed in the project file`, `${weak ? `${count(weak, 'edit')} may weaken a check. ` : ''}Your locked limits still apply until you decide.`, button('go-checks', 'Review edits'));
  }
  const other = records(trials?.data?.buildWarnings);
  if (other.length) {
    banner('is-fail', 'Your last build is not what the accepted trial made', `${someNames(other.map((o) => text(o.file)))}: the build gave another result here than in the trial that was measured, from the same files. It depends on something else, such as its folder or the time. Do not make the part until you know why.`);
  }
  const rebuild = trials?.data?.rebuild;
  if (isObject(rebuild) && list(rebuild.runs).length) {
    banner('is-warn', 'The merge left built files to be made again', `${someNames(list(rebuild.files).map(text))} ${list(rebuild.files).length === 1 ? 'is' : 'are'} not in Git and still from before the merge. The button runs ${list(rebuild.runs).map(text).join(', ')} in the project. The result is compared with what the trial made.`, button('rebuild', 'Build them now', { cls: 'primary-btn small' }));
  }
  const broken = [...fileErrors(cards), ...fileErrors(checks)];
  if (broken.length) banner('is-fail', `${count(broken.length, 'design file')} cannot be used`, `${someNames(broken.map((e) => e.file))}. Trials cannot be accepted until this is fixed.`);
  return out.join('');
}

function checkRowHtml(row) {
  const status = CHECK_STATUS[row.status];
  const { check } = row;
  const value = row.value === null ? '' : `<span class="design-num">Measured ${prose(formatValue(row.value, check.unit))}</span>`;
  const warned = row.status === 'pass' && row.reason;
  const lead = { skipped: 'Skipped because: ', pass: 'Warning: ' }[row.status] ?? '';
  return `<li class="design-check ${status.cls}${warned ? ' has-warning' : ''}"><span class="design-status"><span aria-hidden="true">${status.icon}</span> ${status.label}</span><div><strong title="${esc(text(check.metric))}">${esc(metricLabel(check.metric))}</strong><span class="design-num">Must be ${prose(describeCheck(check))}</span>${value}${row.reason ? `<span class="design-reason">${lead}${prose(plainReason(row.reason, null, [check]))}</span>` : ''}${text(check.why) ? `<span class="design-muted">Why: ${esc(text(check.why))}</span>` : ''}</div></li>`;
}

/** Someone who can edit every file could replace the lock and its log together. These details would then differ. */
function lockDetails(data) {
  const who = byWhom(...lockedBy(data));
  const sha = text(data.lockState?.sha256);
  if (!who && !sha) return '';
  return `<p class="design-muted">Locked ${esc(who)}${sha ? `, fingerprint <span class="design-num">${prose(sha)}</span>` : ''}. If you do not recognise this, someone else replaced your lock.</p>`;
}

export function renderChecks(source, { notice = '' } = {}) {
  if (source?.error) return loadError('Checks', source);
  const data = source?.data ?? {};
  const rows = checkRows(data);
  const state = data.lockState?.state;
  const changes = changesOf(source);
  const broken = fileErrors(source).length > 0;
  let lock = '';
  if (state === 'locked') {
    lock = `<div class="design-lock">${chip('is-pass', 'Limits locked')}<span>Results use your locked copy.</span>${lockDetails(data)}</div>`;
  } else if (rows.length || changes.length || records(data.projectChecks).length) {
    const words = pick({
      none: 'These limits are not locked. An agent can change them without you noticing.',
      pending: 'The project file no longer matches your locked limits. Results below still use the locked ones.',
      tampered: 'The stored limits do not match the history log. Compare them with what you agreed, then lock again.',
    }, state, 'The server did not say whether these limits are locked.');
    lock = `<div class="design-lock is-open"><p>${esc(words)}</p>${changes.length ? changesHtml(changes) : ''}${lockDetails(data)}<div class="design-actions">${button('lock', state === 'pending' ? 'Lock the edited limits…' : 'Lock these limits…', { cls: 'primary-btn small', disabled: broken })}</div></div>`;
  }
  const errors = noticeHtml(notice) + errorNotes(source);
  if (!rows.length) return errors + lock + (errors ? '' : muted('No checks yet. A check is one measurement, one limit and the reason for it.'));
  return `${errors}${lock}<ul class="design-checks">${rows.map(checkRowHtml).join('')}</ul>`;
}

// ---------------------------------------------------------------------------
// Trials
// ---------------------------------------------------------------------------

const TICKS = {
  deleted: 'Deleted', 'deleted-board': 'Deleted', joint: 'Approved joint', holes: 'Holes', unread: 'Cannot be compared', apart: 'Not compared', board: 'Board', pins: 'Pins not compared',
  material: 'Material', depth: 'Hole depth', shape: 'Shape', new: 'New', moved: 'Moved', coarser: 'Same shape',
};
const pictureButton = (trialId, part) => `<button type="button" class="mini-btn" data-picture="${esc(part)}" data-trial="${esc(trialId)}" aria-expanded="false">Before and after: ${esc(part)}</button>`;

/** Two line drawings of a part, side by side, with what differs in colour. */
export function renderPicture({ picture, reason } = {}, part = '') {
  if (!isObject(picture)) return muted(text(reason) || 'There is no drawing.');
  const [u0, u1, v0, v1] = list(picture.box).map(Number);
  const pad = Math.max(u1 - u0, v1 - v0, 1) * 0.05;
  const width = u1 - u0 + 2 * pad;
  const height = v1 - v0 + 2 * pad;
  const x = (u) => (u - u0 + pad).toFixed(3);
  const y = (v) => (v1 - v + pad).toFixed(3);
  const points = (flat) => { const out = []; for (let i = 0; i < flat.length; i += 2) out.push(`${x(flat[i])},${y(flat[i + 1])}`); return out.join(' '); };
  const least = Math.max(width, height) * 0.02;
  const side = (key, label) => {
    const { lines, areas, marks } = picture[key];
    return `<figure class="design-shot is-${key}"><figcaption>${label}</figcaption><svg viewBox="0 0 ${width.toFixed(3)} ${height.toFixed(3)}" role="img" aria-label="${esc(`${part} ${key}`)}">${list(areas).map((a) => `<polygon points="${points(a)}"/>`).join('')}<path d="${list(lines).map(([a, b, c, d]) => `M${x(a)} ${y(b)}L${x(c)} ${y(d)}`).join('')}"/>${list(marks).map((m) => `<circle cx="${x(m.at[0])}" cy="${y(m.at[1])}" r="${Math.max(m.rMm * 1.6, least).toFixed(3)}"/>`).join('')}</svg></figure>`;
  };
  return `<div class="design-shots">${side('before', 'Before')}${side('after', 'After')}</div>${muted(`Seen along ${['x', 'y', 'z'].find((a) => !list(picture.axes).includes(a)) ?? 'z'}. Colour marks the surface that differs, and a ring each hole or round face that changed.`)}`;
}

/**
 * Everything a trial changes, from the summary of the server: one line for each kind, with the details to
 * open. `prefix` is for the keys, because the same list is on the trial and in the question. The question
 * has a box for each change that needs one, so with `ticked` it leaves those lines out.
 */
export function renderChanges(summary, prefix = 'change', { ticked = false, trialId = '' } = {}) {
  if (!isObject(summary)) return '';
  const parts = isObject(summary.parts) ? summary.parts : {};
  const rows = [];
  const add = (key, items, title, line) => {
    if (!items.length) return;
    const names = items.map((i) => text(i.part) || text(i.board) || text(i.name) || text(i));
    rows.push(`<details class="design-change"><summary data-key="${esc(`${prefix}:${key}`)}"><strong>${esc(title(items.length))}</strong><span>${esc(someNames(names.map((n) => (key.startsWith('metric') ? metricLabel(n) : n)), 4))}</span></summary><ul>${items.map((i) => `<li>${line(i)}</li>`).join('')}</ul></details>`);
  };
  const b = (words) => `<strong>${esc(words)}</strong>`;
  const boards = records(summary.boards);
  if (!ticked) {
    add('deleted', records(parts.deleted), (n) => `${count(n, 'part')} deleted`, (p) => `${b(p.part)}, with everything that was measured on it`);
    add('board-gone', boards.filter((r) => r.state === 'deleted'), (n) => `${count(n, 'board')} deleted`, (r) => b(r.board));
    add('joints', records(summary.acknowledge).filter((t) => t.kind === 'joint'), (n) => `${count(n, 'approved joint')} changed`, (t) => esc(text(t.words)));
    // The part that lost its holes must not be the 38th of 60 lines.
    const weight = (p) => ['coarser', 'moved', 'changed', 'unread', 'unknown'].indexOf(p.kind) + (p.holes && p.holes.before !== p.holes.after ? 9 : 0);
    add('changed', [...records(parts.changed)].sort((p, q) => weight(q) - weight(p)), (n) => `${count(n, 'part')} changed`, (p) => `${b(p.part)}: ${esc(list(p.words).map(text).join('; '))}${p.kind === 'changed' && trialId ? `<div>${pictureButton(trialId, text(p.part))}</div>` : ''}`);
    add('added', records(parts.added), (n) => `${count(n, 'part')} added`, (p) => `${b(p.part)}${text(p.model) ? ` in ${esc(text(p.model))}` : ''}`);
    add('material', records(parts.material), (n) => `${count(n, 'part')} of another material`, (p) => `${b(p.part)} from ${esc(text(p.before) || 'no named material')} to ${esc(text(p.after) || 'no named material')}`);
    add('boards', boards.filter((r) => r.state !== 'deleted'), (n) => `${count(n, 'board')} changed`, (r) => `${b(r.board)}: ${esc([...list(r.words), ...list(r.rules).map((w) => `rule ${text(w)}`)].map(text).join('; '))}`);
  }
  add('same', records(parts.same), (n) => `${count(n, 'part')} exported again, proven the same shape`, (p) => b(p.part));
  add('model-new', list(summary.models?.added).map(text), (n) => `${count(n, 'model folder')} added`, (m) => `${b(m)}. Its overlaps are counted too. Gaps to parts of other models are not.`);
  add('model-gone', list(summary.models?.removed).map(text), (n) => `${count(n, 'model folder')} removed`, b);
  // What was measured on a deleted part went with it, and the first line says so.
  const gone = records(parts.deleted).map((p) => `${text(p.part)}.`);
  const metrics = records(summary.metrics).filter((m) => m.after !== null || !gone.some((start) => text(m.name).startsWith(start) && !text(m.name).slice(start.length).includes('.')));
  const lost = metrics.filter((m) => m.after === null);
  add('metric-lost', lost, (n) => `${count(n, 'measurement')} no longer possible`, (m) => `${b(metricLabel(m.name))} was ${prose(formatValue(m.before, m.unit))}. ${esc(text(m.reason))}`);
  add('metric', metrics.filter((m) => m.after !== null), (n) => `${count(n, 'measurement')} changed`, (m) => `${b(metricLabel(m.name))} from ${m.before === null ? 'not known' : prose(formatValue(m.before, m.unit))} to ${prose(formatValue(m.after, m.unit))}`);
  add('files', list(summary.files).map(text), (n) => `${count(n, 'other file')} changed`, b);
  const notes = list(summary.notes).map(text).filter(Boolean);
  if (!rows.length && !notes.length) return muted(ticked ? 'Nothing else changes.' : 'No part, measurement or other file changes.');
  return `<div class="design-changes-list">${rows.join('')}${notes.length ? `<ul class="design-warnings">${notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>` : ''}</div>`;
}

/** One box for each change that a limit cannot judge, as the server orders them: the riskiest first. */
function ticksHtml(summary, trialId) {
  const ticks = records(summary?.acknowledge);
  if (!ticks.length) return '';
  return `<p>${ticks.length === 1 ? 'No limit covers this change. Tick it if it is what you want:' : `No limit covers these ${ticks.length} changes. Tick each one that is what you want. All are needed:`}</p><div class="design-ticks" role="group" aria-label="Changes to agree to">${ticks.map((t) => (
    `<div class="design-tick"><label class="design-check-row"><input type="checkbox" name="acknowledged" required value="${esc(t.id)}"> <span><strong>${esc(pick(TICKS, t.kind, 'Other change'))}</strong> ${esc(text(t.words))}</span></label>${list(t.items).length ? `<details class="design-output"><summary>Which ${list(t.items).length}</summary><p>${esc(list(t.items).map(text).join(', '))}</p></details>` : ''}${list(t.shown).length ? `<div class="design-actions">${list(t.shown).map((p) => pictureButton(trialId, text(p))).join('')}</div>` : ''}</div>`)).join('')}</div>`;
}

export function renderTrial(trial, context = {}) {
  const id = text(trial.id);
  const state = trialState(trial);
  const passing = records(trial.baseline?.results).filter((r) => r.status === 'pass').length;
  const worse = list(trial.mayWorsen).map(metricLabel);
  const unit = trial.baseline?.metrics && Object.hasOwn(trial.baseline.metrics, trial.goal?.metric) ? text(trial.baseline.metrics[trial.goal.metric]?.unit) : '';
  const latest = trial.latest?.metrics && Object.hasOwn(trial.latest.metrics, trial.goal?.metric) ? num(trial.latest.metrics[trial.goal.metric]?.value) : null;
  const blockers = acceptBlockers(trial, context);
  // Before the build there is nothing to compare: every missing file would read as a deleted one.
  const unbuilt = state === 'open' && trial.score?.needsBuild === true;
  const warnings = [trial.problem, ...list(trial.warnings)].map(text).filter(Boolean);
  const loose = list(trial.uncommitted).map(text).filter(Boolean);
  if (loose.length) warnings.push(`Not committed yet: ${someNames(loose)}`);
  const badge = state === 'accepted' ? chip('is-pass', 'Accepted')
    : state === 'rejected' ? chip('is-skipped', 'Rejected')
      : !trial.score ? chip('is-info', 'Not scored yet')
        : blockers.length ? chip('is-warn', 'Not ready') : chip('is-pass', 'Ready to accept');
  const must = [
    describeGoal(trial) + (latest === null ? '' : ` (now ${formatQuantity(latest, unit)})`),
    `${passing ? `Keep the ${count(passing, 'check')} that passed at the start passing, cause` : 'Cause'} no new failures, and leave no check skipped.`,
    'Have your approval on every joint card of the parts it changes.',
    'Leave the locked limits alone.',
  ];
  const verdict = state !== 'open'
    ? (text(trial.reason) ? muted(`Reason: ${text(trial.reason)}`) : '')
    : unbuilt ? `<div class="design-note is-warn"><strong>The parts have to be built first</strong><span>Press Build in trial. The score follows by itself, and with it the list of what the trial changes.</span><details class="design-output"><summary data-key="${esc(`why:${id}`)}">${count(blockers.length, 'reason')}</summary><ul>${blockers.map((r) => `<li>${esc(r)}</li>`).join('')}</ul></details></div>`
    : blockers.length
      ? `<div class="design-note is-warn"><strong>It cannot be accepted yet</strong><ul>${blockers.map((r) => `<li>${esc(r)}</li>`).join('')}</ul>${trial.score ? '<span>Correct this in the trial folder, commit and score again, or reject the trial.</span>' : ''}</div>`
      : '<div class="design-note is-pass"><strong>The last score met every condition</strong></div>';
  const changes = state === 'open' && !unbuilt && isObject(trial.score?.summary) ? `<h5 class="section-label">What it changes</h5>${renderChanges(trial.score.summary, `change:${id}`, { trialId: id })}` : '';
  const told = context.notes?.get?.(id);
  const note = told ? `<div class="design-note ${told.cls}" role="status"><span>${esc(told.words)}</span>${told.output ? `<details class="design-output"><summary data-key="${esc(`output:${id}`)}">Output</summary><pre tabindex="0">${esc(told.output)}</pre></details>` : ''}</div>` : '';
  const actions = state !== 'open' ? '' : `<div class="design-actions">${list(trial.build?.runs).length ? button('build-trial', 'Build in trial…', { id, cls: trial.score?.needsBuild ? 'primary-btn small' : 'mini-btn' }) : ''}${button('score', trial.score ? 'Score again' : 'Score', { id })}${button('reject', 'Reject…', { id })}${button('accept', 'Accept…', { id, cls: 'primary-btn small', disabled: blockers.length > 0 })}</div>`;
  return `<article class="design-trial"><header><h4>${esc(text(trial.title) || 'Untitled trial')}</h4>${badge}</header><h5 class="section-label">${state === 'open' ? 'To be accepted, it must' : 'It had to'}</h5><ol class="design-steps">${must.map((m, i) => `<li${i === 0 ? ' class="design-goal"' : ''}>${esc(m)}</li>`).join('')}</ol><p class="design-muted">${worse.length ? `May get worse, but not past its locked limit: ${esc(worse.join(', '))}. ` : ''}${text(trial.branch) ? `Git branch: ${esc(text(trial.branch))}` : ''}</p>${warnings.length ? `<ul class="design-warnings">${warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}${note}${changes}${verdict}${actions}</article>`;
}

function renderTrials(source, context) {
  if (source?.error) return loadError('Trials', source);
  const trials = records(source?.data?.trials);
  const rank = (t) => (trialState(t) === 'open' ? 0 : 1);
  const locked = context.lockState?.state === 'locked';
  const start = `<div class="design-actions design-packet">${button('start-trial', 'Start a trial…', { disabled: !locked })}${locked ? '' : muted('Lock the limits first. A trial is judged by them.')}</div>`;
  return errorNotes(source) + start + (trials.length
    ? [...trials].sort((x, y) => rank(x) - rank(y)).map((t) => renderTrial(t, context)).join('')
    : muted('No trials yet. A trial is one change on its own Git branch with one goal. You or an agent start it, and you accept or reject it here.'));
}

// ---------------------------------------------------------------------------
// Reviews and lessons
// ---------------------------------------------------------------------------

const findingState = (f) => pick({ reproduced: 'reproduced', dismissed: 'dismissed' }, f?.status, 'open');
const findingsOf = (source) => records(source?.data?.findings);

function findingHtml(finding, actions) {
  const severity = pick(SEVERITY, finding.severity, SEVERITY.warn);
  const state = findingState(finding);
  const role = pick(REVIEW_ROLES, finding.role, '');
  const parts = list(finding.partIds).map(text).filter(Boolean);
  const numbers = num(finding.measured) === null && num(finding.limit) === null ? ''
    : `<span class="design-num">Measured ${esc(formatQuantity(finding.measured, text(finding.unit)))}, limit ${esc(formatQuantity(finding.limit, text(finding.unit)))}</span>`;
  return `<li class="design-finding"><header>${chip(severity.cls, severity.label)}<span class="design-muted">${esc([role && `${role} review`, parts.join(', ')].filter(Boolean).join(' · '))}</span>${state === 'open' ? '' : chip(state === 'reproduced' ? 'is-warn' : 'is-skipped', state === 'reproduced' ? 'Confirmed' : 'Dismissed')}</header><p>${esc(text(finding.message) || 'No description given')}</p>${numbers}${state !== 'open' && text(finding.reason) ? muted(`Reason: ${text(finding.reason)}`) : ''}${actions}</li>`;
}

export function renderFindings(source) {
  if (source?.error) return loadError('Review findings', source);
  const all = findingsOf(source);
  const open = all.filter((f) => findingState(f) === 'open');
  const done = all.filter((f) => findingState(f) !== 'open');
  const cut = source?.data?.ok === false ? '<div class="design-note is-fail" role="alert"><strong>This list is incomplete</strong><span>The history log is damaged, so findings after the damage are missing.</span></div>' : '';
  const again = (f) => (findingState(f) === 'dismissed' ? `<div class="design-actions">${button('confirm-finding', 'Confirm after all…', { id: text(f.id) })}</div>` : '');
  const act = (f) => `<div class="design-actions">${list(f.partIds).length ? button('show-finding', 'Show parts in 3D', { id: text(f.id) }) : ''}${button('dismiss-finding', 'Dismiss…', { id: text(f.id) })}${button('confirm-finding', 'Confirm problem…', { id: text(f.id) })}</div>`;
  return `${cut}${errorNotes(source)}<section><h4 class="section-label">Waiting for a decision</h4>${open.length ? `<ul class="design-findings">${open.map((f) => findingHtml(f, act(f))).join('')}</ul>` : muted(all.length ? 'Every finding has been decided.' : 'No findings yet.')}</section>`
    + (done.length ? `<section><h4 class="section-label">Decided</h4><ul class="design-findings">${done.map((f) => findingHtml(f, again(f))).join('')}</ul></section>` : '');
}

function renderPacket(packet, trials) {
  const open = records(trials?.data?.trials).filter((t) => trialState(t) === 'open');
  const options = [['', 'The project as it is now'], ...open.map((t) => [text(t.id), text(t.title) || 'Untitled trial'])];
  const out = packet?.error ? `<div class="design-note is-fail" role="alert"><span>${esc(packet.error)}</span></div>`
    : packet?.brief ? `<label class="section-label" for="${packet.uid}">Brief for the ${esc(packet.role)} reviewer</label><textarea id="${packet.uid}" class="design-brief" readonly rows="8">${esc(packet.brief)}</textarea>${muted(`Send these files with it: ${packet.files.length ? packet.files.join(', ') : 'none listed'}`)}` : '';
  return `<section><h4 class="section-label">Prepare a review</h4>${muted('A reviewer gets the brief, the CAD files and the results. It is not told about earlier trials or findings.')}<div class="design-actions design-packet"><label>Review <select data-key="packet-trial" data-packet-trial>${options.map(([v, l]) => `<option value="${esc(v)}"${packet?.trialId === v ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select></label>${button('packet', 'Manufacturing brief', { id: 'manufacturing' })}${button('packet', 'Physics brief', { id: 'physics' })}</div>${out}</section>`;
}

/** Confirmed findings: what was missed, and whether a check now covers it. */
export function renderLessons(source) {
  if (source?.error) return loadError('Lessons', source);
  const lessons = findingsOf(source).filter((f) => findingState(f) === 'reproduced');
  if (!lessons.length) return muted('No lessons yet. When you confirm a review finding, it is kept here with the check that should catch it next time.');
  return `<ul class="design-findings">${lessons.map((f) => {
    const check = f.proposedCheck && typeof f.proposedCheck === 'object' ? f.proposedCheck : null;
    return findingHtml(f, check
      ? `<p class="design-lesson"><strong>Proposed check:</strong> ${esc(metricLabel(check.metric))} must be ${prose(describeCheck(check))}. It counts once you lock the limits.</p>`
      : '<p class="design-lesson is-missing">No check is linked to this yet.</p>');
  }).join('')}</ul>`;
}

// ---------------------------------------------------------------------------
// Confirmations: each says what the button will do before it does it
// ---------------------------------------------------------------------------

export function describeAction(action, { entry, orphan, trial, finding, checks, section, sections = [section], joint = null } = {}) {
  const pairs = entry?.pairs.length > 1 ? { items: entry.pairs.map(pairName), itemsLabel: 'Part pairs' } : {};
  if (action === 'approve') {
    const points = [
      pairs.items ? `Records that you agree with how the parts meet in all ${pairs.items.length} pairs below, as the card reads now.`
        : `Records that you agree with how ${partName(entry.card.a)} meets ${partName(entry.card.b)}, as the card reads now.`,
      'Trials that change these parts can then be accepted.',
      'Any later edit to the card removes your approval.',
    ];
    const drawn = sections.filter((s) => s?.status === 'ok').length;
    if (entry.card.kind !== 'electrical' && drawn < entry.pairs.length) {
      points.push(pairs.items ? `Only ${drawn} of ${entry.pairs.length} cross-sections have been drawn, so you would be approving the rest without seeing them.` : 'The cross-section has not been drawn, so you would be approving without seeing it.');
    }
    const off = records(joint?.data?.rows).filter((r) => r.status === 'fail' || r.status === 'warn');
    if (off.length) points.push(`${count(off.length, 'value')} on the card ${off.length === 1 ? 'does' : 'do'} not agree with the model: ${someNames(off.map((r) => text(r.name)))}. A trial that changes these parts has to bring them together.`);
    const planned = records(joint?.data?.rows).filter((r) => r.status === 'planned');
    if (text(entry.card.planned)) points.push(`The card is ahead of the parts: ${text(entry.card.planned)}. ${planned.length ? `This lets ${count(planned.length, 'mismatch', 'mismatches')} pass: ${planned.map((r) => `${text(r.name)}, ${list(r.words).map(text).join(', ')}`).join('; ')}.` : 'Any mismatch with the model is then ticked instead of refused.'}`);
    if (entry.pinCheck?.wrong.length) points.push(`${count(entry.pinCheck.wrong.length, 'pin')} ${entry.pinCheck.wrong.length === 1 ? 'does' : 'do'} not match the board.`);
    if (entry.card.design !== undefined) points.push('The card also holds free notes, at its end. Your approval covers them too.');
    if (entry.missing.length) points.push(`${joinWords(entry.missing)} ${entry.missing.length === 1 ? 'is' : 'are'} not in the model. If a name is misspelt, the real part is not protected. While it is missing, no trial that changes the other parts can be accepted.`);
    return { title: `Approve "${entry.title}"?`, points, ...pairs, confirm: 'Approve', url: '/api/design/cards/approve', body: { id: entry.id, expectedHash: entry.hash } };
  }
  if (action === 'withdraw') {
    const parts = joinWords(entry ? partsOf(entry) : orphan.parts) || 'any part';
    return {
      title: `Withdraw approval of "${entry?.title ?? orphan.id}"?`,
      points: entry
        ? ['The joint goes back to needing your approval.', `Trials that change ${parts} cannot be accepted until you approve it again.`]
        : ['Removes your approval of a card whose file is gone.', `The missing card no longer blocks ${parts}. Nothing else will ask for this joint to be agreed.`],
      ...pairs, confirm: 'Withdraw approval', url: '/api/design/cards/withdraw', body: { id: entry?.id ?? orphan.id },
    };
  }
  if (action === 'repair-log') {
    const broken = checks?.data?.log?.interrupted;
    return {
      title: 'Keep this line of the history log?',
      points: [
        'Read all of it. Keep it only if you recognise what it says. If you do not, stop and find out who wrote it.',
        'Keeping it lets the log go on, and the repair is written to the log under your name.',
        'It does not count as an approval or a lock by itself. Approve or lock again afterwards.',
      ],
      detail: JSON.stringify(broken?.event ?? null, null, 2), confirm: 'Keep this line', url: '/api/design/log/repair', body: { sha256: broken?.sha256 ?? null },
    };
  }
  if (action === 'build-trial') {
    return {
      title: `Build "${text(trial.title) || 'this trial'}"?`,
      points: [
        `Builds the last commit (${text(trial.build?.commit).slice(0, 8)}) in a folder of its own. Changes that are not committed are left out.`,
        ...(list(trial.build?.changed).length ? [`This trial changed ${someNames(list(trial.build.changed).map(text), 5)}. Read ${list(trial.build.changed).length === 1 ? 'it' : 'them'} first if you do not trust who wrote ${list(trial.build.changed).length === 1 ? 'it' : 'them'}.`] : []),
        'Runs these programs of the project, with your rights on this computer:',
      ],
      items: list(trial.build?.runs).map(text), itemsLabel: 'Programs',
      confirm: 'Build', busy: 'Building…', url: '/api/design/trials/build', body: { id: text(trial.id), planSha256: trial.build?.sha256 ?? null },
    };
  }
  if (action === 'lock') {
    const data = checks?.data ?? {};
    const changes = changesOf(checks);
    const proposed = records(data.projectChecks ?? data.checks);
    const points = [
      changes.length ? `Replaces your locked limits with the ones in the project file, including ${count(changes.length, 'edit')} listed below.` : `Stores the IDE's own copy of ${count(proposed.length, 'limit')}, listed below.`,
      'Every result and trial is then judged by that copy, even if the project file changes.',
      'Later edits to the project file are shown to you and do nothing until you lock again.',
    ];
    if (data.lockState?.state === 'tampered') points.unshift('The stored copy was altered outside this panel. Read every limit before you go on.');
    const items = changes.length ? changes.map((c) => `${c.effect}: ${c.label ? `${c.label}, ` : ''}${c.text}`) : proposed.map((c) => `${metricLabel(c.metric)}: ${describeCheck(c)}`);
    return { title: 'Lock the limits?', points, items, confirm: 'Lock limits', url: '/api/design/checks/lock', body: { expectSha256: data.lockState?.projectSha256 ?? null } };
  }
  if (action === 'accept') {
    return {
      title: `Accept "${text(trial.title) || 'this trial'}"?`,
      points: [
        `Merges Git branch ${text(trial.branch) || `trial/${text(trial.id)}`} into ${text(trial.baseBranch) || "the project's own branch"} as a merge commit.`,
        'This panel cannot undo it. You would have to revert the merge in Git.',
      ],
      fields: `${ticksHtml(trial.score?.summary, text(trial.id))}<h4 class="section-label">What else changes</h4>${renderChanges(trial.score?.summary, 'accept', { ticked: true })}`,
      read: (form) => ({ id: text(trial.id), commit: trial.score?.commit ?? null, summarySha256: trial.score?.summary?.sha256 ?? null, acknowledged: form.getAll('acknowledged') }),
      confirm: 'Accept and merge', busy: 'Measuring and merging…', url: '/api/design/trials/accept', body: { id: text(trial.id) },
    };
  }
  if (action === 'reject') {
    return {
      title: `Reject "${text(trial.title) || 'this trial'}"?`,
      points: ['Nothing is merged. The Git branch is kept so the work is not lost.', 'The working folder is removed only if it has no uncommitted changes.'],
      reason: 'required', reasonLabel: 'Why is it rejected?', confirm: 'Reject trial', url: '/api/design/trials/reject', body: { id: text(trial.id) },
    };
  }
  const confirming = action === 'confirm-finding';
  return {
    title: confirming ? 'Confirm this problem?' : 'Dismiss this finding?',
    points: [
      `"${text(finding.message) || 'No description given'}"`,
      confirming ? 'Records that you saw the problem yourself and keeps it under Lessons, so a check can be written for it. It cannot be dismissed later.' : 'Closes the finding. It stays in the list with your reason, and you can still confirm it later.',
    ],
    reason: confirming ? 'optional' : 'required',
    reasonLabel: confirming ? 'How did you confirm it? (optional)' : 'Why is it not a problem?',
    confirm: confirming ? 'Confirm problem' : 'Dismiss finding',
    url: '/api/design/findings/resolve',
    body: { id: text(finding.id), status: confirming ? 'reproduced' : 'dismissed' },
  };
}

/** The form that starts a trial. Only a metric with a value can be a goal; only a limited one may get worse. */
export function describeStart({ metrics, checks } = {}) {
  const limited = [...new Set(records(checks).map((c) => text(c.metric)))].filter(Boolean);
  const measured = Object.entries(isObject(metrics) ? metrics : {}).filter(([, m]) => num(m?.value) !== null);
  const option = ([name, m]) => `<option value="${esc(name)}">${esc(metricLabel(name))} (now ${esc(formatValue(m.value, m.unit))})</option>`;
  const byLabel = ([x], [y]) => metricLabel(x).localeCompare(metricLabel(y), undefined, { numeric: true });
  const missing = limited.filter((name) => /\.massG$/.test(name) && !measured.some(([n]) => n === name));
  const group = (label, some) => (some.length ? `<optgroup label="${label}">${some.sort(byLabel).map(option).join('')}</optgroup>` : '');
  return {
    title: 'Start a trial',
    points: ['Makes a Git branch and a folder beside the project. The project itself stays as it is.', 'The starting values are measured now, and the trial is judged against them.'],
    fields: `<label class="design-field"><span>What will be tried?</span><input name="title" required maxlength="120" autocomplete="off"></label>`
      + `<div class="design-row"><label class="design-field"><span>Goal</span><select name="direction"><option value="down">Lower</option><option value="up">Raise</option>${missing.length ? '<option value="exists">Make a new part</option>' : ''}</select></label>`
      + `<label class="design-field design-grow"><span>Measurement</span><select name="metric" required>${group('With a locked limit', measured.filter(([n]) => limited.includes(n)))}${group('Others', measured.filter(([n]) => !limited.includes(n)))}${missing.length ? `<optgroup label="New parts with a limit on their mass" data-new>${missing.map((name) => `<option value="${esc(name)}">${esc(name.replace(/\.massG$/, ''))} (not there yet)</option>`).join('')}</optgroup>` : ''}</select></label>`
      + `<label class="design-field"><span>By at least</span><input name="minDelta" type="number" min="0" step="any" required></label></div>`
      + (limited.length ? `<fieldset class="design-field"><legend>May get worse, but not past its limit</legend>${limited.map((name) => `<label class="design-check-row"><input type="checkbox" name="mayWorsen" value="${esc(name)}"> ${esc(metricLabel(name))}</label>`).join('')}</fieldset>` : ''),
    read: (form) => ({
      title: String(form.get('title')).trim(),
      goal: { metric: form.get('metric'), direction: form.get('direction'), ...(form.get('direction') === 'exists' ? {} : { minDelta: Number(form.get('minDelta')) }) },
      mayWorsen: form.getAll('mayWorsen').filter((name) => name !== form.get('metric')),
    }),
    // A new part is a goal of its own: it has no value yet, so no amount either.
    ready: (form) => {
      const { direction, metric, minDelta } = form.elements;
      const sync = () => {
        const isNew = direction.value === 'exists';
        for (const g of metric.querySelectorAll('optgroup')) g.hidden = g.disabled = (g.dataset.new !== undefined) !== isNew;
        if (metric.selectedOptions[0]?.parentElement.disabled !== false) metric.value = [...metric.options].find((o) => !o.parentElement.disabled)?.value ?? '';
        minDelta.disabled = isNew;
        minDelta.closest('label').classList.toggle('hidden', isNew);
      };
      direction.onchange = sync;
      sync();
    },
    confirm: 'Start trial', busy: 'Measuring…', url: '/api/design/trials',
  };
}

// ---------------------------------------------------------------------------
// Controller
// ---------------------------------------------------------------------------

let mounts = 0;

/** Mount the panel. refresh() reads everything again and keeps the open tab, cards and focus. */
export function mountDesignPanel(root, { fetchJson, postJson, onSelectParts = () => {} } = {}) {
  const uid = `design-${++mounts}`;
  const waiting = { data: null, error: null };
  const state = {
    cards: waiting, checks: waiting, trials: waiting, findings: waiting,
    tab: 'cards', open: new Set(), whole: new Set(), sections: new Map(), joints: new Map(), scores: new Map(), notes: new Map(), folds: new Map(), filter: { state: '', part: '' }, notice: null, packet: null, loaded: false, busy: false,
  };
  let ticket = 0;
  let dead = false;

  root.innerHTML = `<div class="design-ui design-panel" id="${uid}"><div data-slot="banners"></div><div data-slot="tiles" class="design-tiles"></div>`
    + `<div role="tablist" aria-label="Design review" class="design-tabs">${TABS.map(([key, label]) => `<button type="button" role="tab" id="${uid}-tab-${key}" aria-controls="${uid}-panel-${key}" data-tab="${key}" class="mini-btn"><span>${label}</span><span class="tab-badge" data-badge="${key}" hidden></span></button>`).join('')}</div>`
    + `${TABS.map(([key]) => `<div role="tabpanel" id="${uid}-panel-${key}" aria-labelledby="${uid}-tab-${key}" data-panel="${key}" class="design-tabpanel" tabindex="-1"></div>`).join('')}`
    + `<div data-slot="person"></div><p class="design-live" role="status" aria-live="polite"></p></div><dialog class="modal-card design-dialog" aria-labelledby="${uid}-dialog-title"></dialog>`;
  const ui = root.firstElementChild;
  const dialog = root.lastElementChild;
  const slot = (name) => ui.querySelector(`[data-slot="${name}"]`);
  const panel = (name) => ui.querySelector(`[data-panel="${name}"]`);
  const say = (words) => { ui.querySelector('.design-live').textContent = words; };
  const releaseKeys = keepKeysLocal(root);

  const entries = () => cardsOf(state.cards);
  const entryById = (id) => entries().find((e) => e.id === id);
  // A score may come back only from the score request, so keep it beside the trial it belongs to.
  const withScores = (source) => (source.data ? { ...source, data: { ...source.data, trials: records(source.data.trials).map((t) => (t.score ? t : { ...t, score: state.scores.get(text(t.id)) ?? null })) } } : source);
  const trialById = (id) => withScores(state.trials).data?.trials.find((t) => text(t.id) === id);
  const findingById = (id) => findingsOf(state.findings).find((f) => text(f.id) === id);

  const contextNow = () => ({ lockState: state.checks.data?.lockState, errors: fileErrors(state.cards).length + fileErrors(state.checks).length, checks: state.checks.data?.checks, titles: entries().map((e) => [e.id, e.title]), notes: state.notes });

  const written = new WeakMap();
  function setHtml(node, html) {
    if (written.get(node) === html) return;
    const key = node.contains(document.activeElement) ? document.activeElement.dataset.key : null;
    node.innerHTML = html;
    written.set(node, html);
    if (key) [...node.querySelectorAll('[data-key]')].find((n) => n.dataset.key === key && !n.disabled)?.focus({ preventScroll: true });
  }

  function render() {
    if (dead) return;
    if (!state.loaded) {
      setHtml(slot('tiles'), '<p class="design-muted" role="status">Loading the design review…</p>');
    } else {
      setHtml(slot('banners'), renderBanners(state));
      setHtml(slot('tiles'), summarise(state).map((t) => (
        `<button type="button" class="design-tile tone-${t.tone}" data-action="go-${t.tab}" data-key="tile:${t.key}"><span class="section-label">${t.title}</span><strong>${esc(t.value)}</strong>${t.detail ? `<span class="design-tile-detail" title="${esc(t.detail)}">${esc(t.detail)}</span>` : ''}</button>`
      )).join(''));
      const who = state.trials.data?.person;
      setHtml(slot('person'), isObject(who) ? `<p class="design-muted">Your decisions are recorded as ${esc(text(who.name))}. <button type="button" class="link-btn" data-action="set-name" data-key="set-name:">Change…</button></p>` : '');
      setHtml(panel('cards'), renderCards(state.cards, state));
      setHtml(panel('checks'), renderChecks(state.checks, { notice: state.notice?.tab === 'checks' ? state.notice.words : '' }));
      setHtml(panel('trials'), renderTrials(withScores(state.trials), contextNow()));
      setHtml(panel('reviews'), renderFindings(state.findings) + renderPacket(state.packet, state.trials));
      setHtml(panel('lessons'), renderLessons(state.findings));
      const rows = checkRows(state.checks.data);
      badge('cards', entries().filter(needsApproval).length + fileErrors(state.cards).length + orphansOf(state.cards).length, 'warn', 'need attention');
      badge('checks', rows.filter((r) => r.status !== 'pass').length, rows.some((r) => r.status === 'fail') ? 'error' : 'warn', 'fail or were skipped');
      badge('trials', records(state.trials.data?.trials).filter((t) => trialState(t) === 'open').length, 'accent', 'open');
      badge('reviews', findingsOf(state.findings).filter((f) => findingState(f) === 'open').length, 'warn', 'wait for a decision');
      badge('lessons', 0, '', '');
    }
    for (const [key] of TABS) {
      const on = key === state.tab;
      const tab = ui.querySelector(`[data-tab="${key}"]`);
      tab.setAttribute('aria-selected', String(on));
      tab.tabIndex = on ? 0 : -1;
      tab.classList.toggle('active', on);
      panel(key).hidden = !on;
    }
    ui.classList.toggle('is-busy', state.busy);
    // data-off marks a button that is off for its own reasons, so that the end of the work does not switch it on.
    ui.querySelectorAll('[data-action]:not([data-off])').forEach((b) => { b.disabled = state.busy && /^(score|packet|build-trial|accept|start-trial|rebuild)$/.test(b.dataset.action); });
  }

  function badge(key, n, tone, words) {
    const node = ui.querySelector(`[data-badge="${key}"]`);
    node.hidden = !n;
    node.className = `tab-badge ${tone}`;
    node.textContent = n || '';
    node.setAttribute('aria-label', n ? `${n} ${words}` : '');
  }

  /** Every pair of an open card, one after the other: each cut reads two whole meshes. */
  async function loadSections(id, options) {
    const entry = entryById(id);
    if (!entry || entry.card.kind === 'electrical') return;
    await loadJoint(id, options);
    for (let i = 0; i < entry.pairs.length && state.open.has(id) && !dead; i += 1) await loadSection(entry, i, options);
  }

  /** The card's values against the model's. */
  async function loadJoint(id, { again = false } = {}) {
    const known = state.joints.get(id);
    if (known && !again) return;
    if (!known) { state.joints.set(id, { status: 'loading' }); render(); }
    let next;
    try { next = { status: 'ok', data: await fetchJson(`/api/design/joint?card=${encodeURIComponent(id)}`) }; } catch (err) { next = { status: 'error', error: err?.message }; }
    if (dead) return;
    state.joints.set(id, next);
    render();
  }

  async function loadSection(entry, i, { again = false } = {}) {
    const id = `${entry.id}#${i}`;
    const known = state.sections.get(id);
    if (!entry.card.section) {
      state.sections.set(id, { status: 'none' });
      render();
      return;
    }
    if (known && !again) return;
    const mine = { status: 'loading' };
    if (!known) { // a drawing that is only read again stays in view
      state.sections.set(id, mine);
      render();
    }
    let next;
    try {
      next = { status: 'ok', data: await fetchJson(`/api/design/section?card=${encodeURIComponent(entry.id)}&pair=${i}`) };
    } catch (err) {
      next = { status: 'error', error: err?.message };
    }
    if (dead || state.sections.get(id) !== (known ?? mine)) return;
    state.sections.set(id, next);
    render();
  }

  const read = async (url) => {
    try {
      const data = await fetchJson(url);
      return data && typeof data === 'object' ? { data, error: null } : { data: null, error: 'The server sent an empty answer' };
    } catch (err) {
      return { data: null, error: err?.message || 'The server gave no reason' };
    }
  };

  async function refresh() {
    const mine = ++ticket;
    const [cards, checks, trials, findings] = await Promise.all(['cards', 'checks', 'trials', 'findings'].map((name) => read(`/api/design/${name}`)));
    if (dead || mine !== ticket) return;
    const first = !state.loaded;
    Object.assign(state, { cards, checks, trials, findings, loaded: true });
    if (first) {
      const next = sortedCards(state.cards)[0]?.entry;
      if (next && needsApproval(next)) state.open.add(next.id);
    }
    const shown = [...state.open].filter((id) => entryById(id));
    state.open = new Set(shown);
    state.sections = new Map([...state.sections].filter(([id]) => state.open.has(id.slice(0, id.lastIndexOf('#')))));
    render();
    for (const id of shown) await loadSections(id, { again: true });
  }

  function selectTab(key, focus = false) {
    state.tab = key;
    render();
    if (focus) ui.querySelector(`[data-tab="${key}"]`).focus();
  }

  function openDialog(plan) {
    state.notice = null;
    const back = document.activeElement?.dataset?.key;
    dialog.innerHTML = `<form method="dialog"><div class="modal-head"><h3 id="${uid}-dialog-title">${esc(plan.title)}</h3></div><div class="modal-body"><ul class="design-points">${plan.points.map((p) => `<li>${esc(p)}</li>`).join('')}</ul>`
      + `${plan.items?.length ? `<ul class="design-items" tabindex="0" aria-label="${esc(plan.itemsLabel ?? 'Limits')}">${plan.items.map((i) => `<li>${prose(i)}</li>`).join('')}</ul>` : ''}`
      + `${plan.detail ? `<pre class="design-items" tabindex="0" aria-label="The line">${esc(plan.detail)}</pre>` : ''}${plan.fields ?? ''}`
      + `${plan.reason ? `<label class="design-field"><span>${esc(plan.reasonLabel)}</span><textarea name="reason" rows="3" maxlength="2000"${plan.reason === 'required' ? ' required' : ''}></textarea></label>` : ''}<div class="modal-error" role="alert" hidden></div></div>`
      + `<div class="modal-foot"><button type="button" class="chrome-btn" data-dialog="cancel"${plan.reason ? '' : ' autofocus'}>Cancel</button><button type="submit" class="primary-btn">${esc(plan.confirm)}</button></div></form>`;
    const form = dialog.querySelector('form');
    plan.ready?.(form);
    const problem = dialog.querySelector('.modal-error');
    const submit = form.querySelector('[type="submit"]');
    form.querySelector('[data-dialog="cancel"]').onclick = () => dialog.close();
    dialog.onclose = () => {
      dialog.replaceChildren();
      const target = [...ui.querySelectorAll('[data-key]')].find((n) => n.dataset.key === back && !n.disabled);
      (target ?? ui.querySelector(`[data-tab="${state.tab}"]`)).focus({ preventScroll: true });
    };
    form.onsubmit = async (event) => {
      event.preventDefault();
      const reason = form.elements.reason?.value.trim();
      if (plan.reason === 'required' && !reason) {
        problem.hidden = false;
        problem.textContent = 'Write a reason first.';
        form.elements.reason.focus();
        return;
      }
      const body = plan.read ? plan.read(new FormData(form)) : plan.reason ? { ...plan.body, reason: reason || null } : plan.body;
      submit.disabled = true;
      submit.textContent = plan.busy ?? plan.confirm;
      problem.hidden = true;
      let result;
      try {
        result = await postJson(plan.url, body);
      } catch (err) {
        submit.textContent = plan.confirm;
        if (isStale(err)) {
          // Show the new version and let the person decide again; never resend on their behalf.
          const words = 'This changed while you were looking at it, so nothing was recorded. This is the new version. Read it, then decide again.';
          state.notice = { id: plan.body?.id ?? null, tab: state.tab, words };
          if (state.tab === 'trials' && plan.body?.id) state.notes.set(plan.body.id, { cls: 'is-warn', words });
          await refresh();
          if (!dead) dialog.close();
          return;
        }
        submit.disabled = false;
        problem.hidden = false;
        problem.textContent = err?.message || 'The server refused this and gave no reason.';
        return;
      }
      if (dead) return;
      const extra = [result?.worktree?.removed === false ? `The trial folder was kept: ${text(result.worktree.reason)}` : '', ...list(result?.warnings).map(text)].filter(Boolean);
      say([`${plan.confirm}: done.`, ...extra].join(' '));
      plan.after?.(result);
      await refresh();
      if (!dead) dialog.close();
    };
    dialog.showModal();
    form.elements.reason?.focus();
  }

  async function run(words, work) {
    state.busy = true;
    say(words);
    render();
    try {
      await work();
    } catch (err) {
      say(err?.message || 'The server gave no reason.');
    } finally {
      state.busy = false;
      render();
    }
  }

  function preparePacket(role) {
    const trialId = ui.querySelector('[data-packet-trial]')?.value || '';
    return run('Preparing the brief…', async () => {
      try {
        const packet = await postJson('/api/design/reviews/packet', { role, trialId: trialId || null });
        const brief = typeof packet?.brief === 'string' ? packet.brief : JSON.stringify(packet?.brief ?? '', null, 2);
        const files = list(packet?.files).map((f) => text(f) || text(f?.path) || text(f?.name)).filter(Boolean);
        state.packet = { role, trialId, brief, files, uid: `${uid}-brief` };
        say('The brief is ready.');
      } catch (err) {
        state.packet = { error: err?.message || 'The brief could not be prepared.', trialId };
      }
    });
  }

  function scoreTrial(id) {
    return run('Scoring the trial…', async () => {
      let result;
      try {
        result = await postJson('/api/design/trials/score', { id });
      } catch (err) {
        // It stays beside the trial, because it says what to do next.
        state.notes.set(id, { cls: 'is-warn', words: `Not scored. ${err?.message || 'The server gave no reason.'}` });
        throw err;
      }
      const score = isObject(result?.score) ? result.score : result;
      if (typeof score?.accept === 'boolean') state.scores.set(id, score);
      state.notes.delete(id);
      say('The trial was scored.');
      await refresh();
    });
  }

  const noteBuild = (id) => (result) => {
    const words = result?.ok !== true ? 'The build failed. Nothing was recorded.' : text(result.note) || 'Built. Score it now.';
    state.notes.set(id, { cls: result?.ok !== true ? 'is-fail' : result.counts === false ? 'is-warn' : 'is-info', words, output: text(result?.output) });
    say(words);
    if (result?.ok === true && result.counts !== false) setTimeout(() => { if (!dead) scoreTrial(id); }, 0); // the next step in any case
  };

  function planFor(action, id) {
    const entry = entryById(id);
    const context = {
      entry, orphan: [...orphansOf(state.cards), ...disputedOf(state.cards)].find((o) => o.id === id), trial: trialById(id), finding: findingById(id), checks: state.checks,
      sections: entry?.pairs.map((_, i) => state.sections.get(`${id}#${i}`)), joint: state.joints.get(id) ?? null,
    };
    return { ...describeAction(action, context), ...(action === 'build-trial' ? { after: noteBuild(id) } : {}) };
  }

  function onChange(event) {
    const key = event.target.dataset?.filter;
    if (!key) return;
    state.filter = { ...state.filter, [key]: event.target.value };
    render();
  }

  /** The drawing goes right under its button, in the panel or in the question before a merge. */
  async function togglePicture(node) {
    const { picture: part, trial } = node.dataset;
    const row = node.parentElement;
    const shown = row.querySelector('.design-picture');
    shown?.remove();
    row.querySelectorAll('[data-picture]').forEach((n) => n.setAttribute('aria-expanded', 'false'));
    if (shown?.dataset.part === part) return;
    const place = document.createElement('div');
    place.className = 'design-picture';
    place.dataset.part = part;
    place.innerHTML = muted('Drawing both versions…');
    row.append(place);
    node.setAttribute('aria-expanded', 'true');
    try {
      place.innerHTML = renderPicture(await fetchJson(`/api/design/trials/picture?id=${encodeURIComponent(trial)}&part=${encodeURIComponent(part)}`), part);
    } catch (err) {
      place.innerHTML = muted(err?.message || 'The server gave no reason.');
    }
  }

  function onClick(event) {
    const drawing = event.target.closest?.('[data-picture]');
    if (drawing) { togglePicture(drawing); return; }
    const tab = event.target.closest?.('[role="tab"]');
    if (tab) { selectTab(tab.dataset.tab); return; }
    const node = event.target.closest?.('[data-action]');
    if (!node || node.disabled || !ui.contains(node)) return;
    const { action, id } = node.dataset;
    if (action.startsWith('go-')) { selectTab(action.slice(3), true); return; }
    if (action === 'zoom-section') {
      if (!state.whole.delete(id)) state.whole.add(id);
      render();
    } else if (action === 'show-parts') {
      onSelectParts(partsOf(entryById(id)));
    } else if (action === 'open-card') {
      state.filter = { state: '', part: '' };
      state.open.add(id);
      render();
      const node = [...ui.querySelectorAll('[data-card]')].find((n) => n.dataset.card === id);
      node?.scrollIntoView({ block: 'start' });
      node?.querySelector('summary').focus({ preventScroll: true });
      loadSections(id);
    } else if (action === 'start-trial') {
      run('Measuring the project…', async () => {
        const { metrics } = await fetchJson('/api/design/metrics');
        openDialog(describeStart({ metrics, checks: state.checks.data?.checks }));
        say('');
      });
    } else if (action === 'show-finding') {
      onSelectParts(list(findingById(id)?.partIds).map(text).filter(Boolean));
    } else if (action === 'score') {
      scoreTrial(id);
    } else if (action === 'build-trial' || action === 'accept') {
      // Work goes on in the trial folder while this page is open, so ask about what is there now.
      run('Reading the trial…', async () => {
        state.trials = await read('/api/design/trials');
        const trial = trialById(id);
        const ready = trial && (action === 'accept' ? !acceptBlockers(trial, contextNow()).length : list(trial.build?.runs).length > 0);
        say(ready ? '' : state.trials.error ?? 'The trial changed. Look at it again.');
        if (ready) openDialog(planFor(action, id));
      });
    } else if (action === 'packet') {
      preparePacket(id);
    } else if (action === 'rebuild') {
      const plan = state.trials.data?.rebuild;
      run('Building…', async () => {
        const result = plan.kind === 'command' ? await postJson('/api/build', { mode: 'fast' }) : await postJson('/api/build123d/build', { parts: plan.parts });
        say(plan.kind === 'command' ? 'The build has started.' : result?.ok ? 'Built.' : `The build failed. ${text(result?.output)}`);
        await refresh();
      });
    } else if (action === 'set-name') {
      openDialog({
        title: 'Name for your decisions', confirm: 'Use this name', url: '/api/design/person',
        points: ['Approvals, locks and merges are recorded under this name, in the design log in .cad-ide/design.', 'If that folder is committed with the project, everybody who gets the project can read it.', 'Leave it empty to use the name that Git puts on your commits.'],
        fields: `<label class="design-field"><span>Name</span><input name="name" maxlength="80" autocomplete="off" value="${esc(state.trials.data?.person?.from === 'app' ? text(state.trials.data.person.name) : '')}"></label>`,
        read: (form) => ({ name: String(form.get('name')).trim() }),
      });
    } else {
      openDialog(planFor(action, id));
    }
  }

  function onToggle(event) {
    const { fold } = event.target.dataset ?? {};
    if (fold !== undefined) { state.folds.set(fold, event.target.open); return; }
    const id = event.target.dataset?.card;
    if (id === undefined || event.target.open === state.open.has(id)) return;
    if (event.target.open) {
      state.open.add(id);
      render();
      loadSections(id);
    } else {
      state.open.delete(id);
    }
  }

  function onKeydown(event) {
    if (event.target.getAttribute?.('role') !== 'tab') return;
    const keys = TABS.map(([key]) => key);
    const at = keys.indexOf(state.tab);
    const next = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: keys.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    selectTab(keys[(next + keys.length) % keys.length], true);
  }

  ui.addEventListener('click', onClick);
  ui.addEventListener('change', onChange);
  ui.addEventListener('toggle', onToggle, true);
  ui.addEventListener('keydown', onKeydown);
  render();
  refresh();

  return {
    refresh,
    destroy() {
      dead = true;
      ticket += 1;
      releaseKeys();
      dialog.onclose = null;
      if (dialog.open) dialog.close();
      root.replaceChildren();
    },
  };
}

// Joint cards: how two parts or two boards meet, agreed before either is drawn.
//
// Cards are project files, <root>/design/cards/<id>.json. The person's approval is IDE state,
// <root>/.cad-ide/design/approvals.json, and holds a hash of the card, so any edit withdraws it.
// Every approval and withdrawal is also in the design log. An approval counts only while the file and
// an intact log agree; one disagreement and no card counts, because the state was changed by hand.
// Anything unreadable blocks; it is never treated as absent.
//
// What this does NOT protect against: rewriting the approvals and the whole log together, or calling
// approveCard from code. See log.mjs.
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { looseKey, sameForm, unseenIn } from '../plain-text.mjs';
import { appendLog, brokenLogError, canonicalJson, designPaths, isSafeId, readContained, readLog, serialize, sha256, writeContained } from './log.mjs';

export const CARD_KINDS = Object.freeze(['mechanical', 'electrical']);
export const CONNECTOR_GENDERS = Object.freeze(['plug', 'socket', 'pin-header']); // plug and pin-header have male contacts
export const PIN_ROLES = Object.freeze(['supply', 'ground', 'signal', 'nc']);

const MAX_CARD_BYTES = 1_000_000;

const codeError = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra });
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isText = (v) => typeof v === 'string' && v.trim() !== '';

function assertSafeId(id) {
  if (!isSafeId(id)) throw codeError('EPATH_TRAVERSAL', 'Invalid card id: contains unsafe characters or path traversal');
  return id;
}

// ---------- validation ----------

// Every field a card may have. One that is not listed would be part of what is approved without being
// shown, so it is refused. `design` is the place for anything else: it may hold any data and is shown
// in full.
const HALF = ['family', 'positions', 'gender', 'keying'];
const SIDE = { part: 0, ref: 0 };
const ELECTRICAL_SIDE = { ...SIDE, connector: HALF, cable: HALF, terminals: [['kind', 'size', 'pins']] };
const MEASURE = ['kind', 'side', 'at', 'from', 'toward'];
const COMMON = { schema: 0, id: 0, kind: 0, title: 0, shared: [{ name: 0, value: 0, unit: 0, owner: 0, tolMm: 0, measure: MEASURE }], design: 0 };
const FIELDS = {
  mechanical: {
    ...COMMON, a: SIDE, b: SIDE, section: ['origin', 'normal'],
    appliesTo: [{ a: 0, b: 0, mirror: 0, section: ['origin', 'normal'] }],
    locating: [['feature', 'constrains']],
    loads: [['name', 'value', 'unit', 'path']],
    fits: [{ feature: 0, nominalMm: 0, aTolMm: 0, bTolMm: 0, hole: 0, measure: MEASURE }],
    holes: [{ name: 0, count: 0, aDiameterMm: 0, bDiameterMm: 0, positionTolMm: 0, diameterTolMm: 0, screwMm: 0, screwInto: 0, heads: [['side', 'diameterMm', 'heightMm']] }],
    overlap: ['maxDepthMm', 'why'],
    planned: 0,
    assembly: 0,
  },
  electrical: {
    ...COMMON, a: ELECTRICAL_SIDE, b: ELECTRICAL_SIDE, appliesTo: [{ a: 0, b: 0, mirror: 0 }],
    pins: [['aPin', 'bPin', 'net', 'aNet', 'bNet', 'currentA', 'ratedA', 'role', 'voltageV', 'switchedBy', 'function', 'domain', 'bus']],
    voltageV: 0, orientation: 0, interchange: 0,
  },
};

/** Fields that no card has, as messages. A list in the shape stands for a list of objects, or for names. */
function unknownFields(value, shape, at) {
  if (Array.isArray(shape) && typeof shape[0] !== 'string') {
    return Array.isArray(value) ? value.flatMap((item, i) => unknownFields(item, shape[0], `${at}[${i}]`)) : [];
  }
  if (!shape || !isObject(value)) return [];
  const known = Array.isArray(shape) ? Object.fromEntries(shape.map((key) => [key, 0])) : shape;
  return Object.keys(value).flatMap((key) => {
    const name = at ? `${at}.${key}` : key;
    if (!Object.hasOwn(known, key)) return [`${name} is not a field of a card. Remove it, or put it in "design", which holds free notes`];
    return unknownFields(value[key], known[key], name);
  });
}

/** Names of fields and texts anywhere in a card that hold a character which cannot be seen. */
function unseenText(value, at) {
  if (typeof value === 'string') {
    const code = unseenIn(value);
    return code ? [`${at} has the invisible character ${code}. Remove it`] : [];
  }
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, item]) => {
    const name = Array.isArray(value) ? `${at}[${key}]` : at ? `${at}.${key}` : key;
    return unseenIn(key) ? [`A field in ${at || 'the card'} has the invisible character ${unseenIn(key)} in its name. Remove it`] : unseenText(item, name);
  });
}

const isRange = (v) => Array.isArray(v) && v.length === 2 && v.every(Number.isFinite) && v[0] <= v[1];
const isVec3 = (v) => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);

/** Whether two connector halves fit: same family, positions and keying, and opposite contacts. */
export function canMate(x, y) {
  const norm = (v) => v.trim().toLowerCase();
  const keys = [norm(x.keying), norm(y.keying)];
  return norm(x.family) === norm(y.family) && x.positions === y.positions
    && (x.gender === 'socket') !== (y.gender === 'socket')
    && (keys[0] === keys[1] || keys.includes('none')); // an unkeyed half does not stop a keyed one
}

// A side where the lead ends in separate terminals instead of one connector.
function terminalErrors(card, side) {
  const at = `${side}.terminals`;
  const { terminals, connector, cable } = card[side];
  if (connector !== undefined || cable !== undefined) return [`${side} must have terminals or a connector, not both`];
  if (!Array.isArray(terminals) || !terminals.length) return [`${at} must be a non-empty list`];
  const errors = [];
  const pins = new Map((Array.isArray(card.pins) ? card.pins : []).filter(isObject).map((p) => [String(p[`${side}Pin`]).trim(), 0]));
  for (const [i, t] of terminals.entries()) {
    if (!isText(t?.kind)) errors.push(`${at}[${i}].kind must say what it is, such as "ring"`);
    if (t?.size !== undefined && !isText(t.size)) errors.push(`${at}[${i}].size must be text`);
    if (!Array.isArray(t?.pins) || !t.pins.length) errors.push(`${at}[${i}].pins must list its pins`);
    else for (const name of t.pins.map((p) => String(p).trim())) {
      if (pins.has(name)) pins.set(name, pins.get(name) + 1);
      else errors.push(`${at}[${i}] names pin ${name}, which the card does not list`);
    }
  }
  for (const [name, count] of pins) {
    if (count !== 1) errors.push(`${at}: pin ${name} is in ${count ? 'two terminals' : 'no terminal'}`);
  }
  return errors;
}

// Optional: what each connector is, so that wrong mates between cards can be found.
function connectorErrors(card) {
  const errors = [];
  const usable = {};
  for (const side of ['a', 'b']) {
    for (const key of ['connector', 'cable']) {
      const c = card[side]?.[key];
      if (c === undefined) continue;
      const at = `${side}.${key}`;
      const before = errors.length;
      if (!isObject(c)) errors.push(`${at} must be an object`);
      else {
        if (!isText(c.family)) errors.push(`${at}.family must name the connector series`);
        if (!Number.isInteger(c.positions) || c.positions < 1) errors.push(`${at}.positions must be a whole number`);
        if (!CONNECTOR_GENDERS.includes(c.gender)) errors.push(`${at}.gender must be one of ${CONNECTOR_GENDERS.join(', ')}`);
        if (!isText(c.keying)) errors.push(`${at}.keying must name the key, or "none"`);
      }
      if (errors.length > before) continue;
      usable[at] = c;
      const count = Array.isArray(card.pins) ? card.pins.length : 0;
      if (count > c.positions) errors.push(`${at} has ${c.positions} position${c.positions === 1 ? '' : 's'}, but the card lists ${count} pins`);
    }
  }
  for (const side of ['a', 'b']) {
    if (card[side]?.terminals !== undefined) errors.push(...terminalErrors(card, side));
  }
  const fits = (x, y, hint = '') => {
    if (usable[x] && usable[y] && !canMate(usable[x], usable[y])) errors.push(`${x} and ${y} do not mate${hint}`);
  };
  fits('a.connector', 'a.cable');
  fits('b.connector', 'b.cable');
  if (!card.a?.cable && !card.b?.cable) fits('a.connector', 'b.connector', '; describe the lead between them with a.cable and b.cable');
  return errors;
}

// Optional: other part pairs that meet in the same way, such as the mirrored side of a machine.
function appliesToErrors(card) {
  if (!Array.isArray(card.appliesTo) || !card.appliesTo.length) return ['appliesTo must be a non-empty list'];
  const errors = [];
  const key = (a, b) => JSON.stringify([a, b].map((s) => s.trim()).sort());
  const seen = new Map();
  if (isText(card.a?.part) && isText(card.b?.part)) seen.set(key(card.a.part, card.b.part), 'the main pair');
  for (const [i, pair] of card.appliesTo.entries()) {
    const at = `appliesTo[${i}]`;
    if (!isObject(pair)) {
      errors.push(`${at} must be an object`);
      continue;
    }
    for (const side of ['a', 'b']) if (!isText(pair[side])) errors.push(`${at}.${side} must name a part`);
    if (![null, 'x', 'y', 'z'].includes(pair.mirror)) errors.push(`${at}.mirror must be "x", "y", "z" or null`);
    if (pair.section !== undefined) errors.push(...sectionErrors(pair.section, `${at}.section`));
    if (!isText(pair.a) || !isText(pair.b)) continue;
    if (pair.a.trim() === pair.b.trim()) errors.push(`${at} must name two different parts`);
    const k = key(pair.a, pair.b);
    if (seen.has(k)) errors.push(`${at} repeats ${seen.get(k)}`);
    else seen.set(k, at);
  }
  return errors;
}

const sectionErrors = (section, at) => [
  ...(isVec3(section?.origin) ? [] : [`${at}.origin must be [x, y, z]`]),
  ...(isVec3(section?.normal) && Math.hypot(...section.normal) > 1e-12 ? [] : [`${at}.normal must be a non-zero [x, y, z]`]),
];

const isPositive = (v) => Number.isFinite(v) && v > 0;

/** Where and how a dimension is measured on the solids. */
function measureErrors(measure, at, kinds) {
  if (!isObject(measure)) return [`${at} must be an object`];
  if (!kinds.includes(measure.kind)) return [`${at}.kind must be one of ${kinds.join(', ')}`];
  const errors = [];
  const needsSide = measure.kind !== 'gap' && !(measure.kind === 'diameter' && kinds.includes('gap') && kinds.length === 2);
  if (needsSide && measure.side !== 'a' && measure.side !== 'b') errors.push(`${at}.side must be "a" or "b"`);
  if (measure.kind === 'diameter') { if (!isVec3(measure.at)) errors.push(`${at}.at must be [x, y, z]`); }
  else {
    if (!isVec3(measure.from)) errors.push(`${at}.from must be [x, y, z]`);
    if (!isVec3(measure.toward) || Math.hypot(...measure.toward) < 1e-9) errors.push(`${at}.toward must be a direction [x, y, z]`);
  }
  return errors;
}

/** Holes of the two parts that must line up. An empty list says that there are none. */
function holesErrors(card) {
  if (!Array.isArray(card.holes)) return ['holes must be a list; leave it empty when no holes have to line up'];
  return card.holes.flatMap((spec, i) => {
    const at = `holes[${i}]`;
    if (!isObject(spec)) return [`${at} must be an object`];
    const errors = [];
    const need = (ok, message) => { if (!ok) errors.push(`${at}.${message}`); };
    need(isText(spec.name), 'name must not be empty');
    need(Number.isInteger(spec.count) && spec.count > 0, 'count must be a whole number above 0');
    for (const key of ['aDiameterMm', 'bDiameterMm', 'positionTolMm']) need(isPositive(spec[key]), `${key} must be a positive number`);
    for (const key of ['diameterTolMm', 'screwMm']) need(spec[key] === undefined || isPositive(spec[key]), `${key} must be a positive number`);
    need(spec.screwInto === undefined || spec.screwInto === 'a' || spec.screwInto === 'b', 'screwInto must be "a" or "b", the side with the thread');
    need(spec.heads === undefined || (Array.isArray(spec.heads) && spec.heads.every((h) => isObject(h) && (h.side === 'a' || h.side === 'b') && isPositive(h.diameterMm) && isPositive(h.heightMm))), 'heads must be a list of { side, diameterMm, heightMm }');
    return errors;
  });
}

/** Check a card's shape and the rules that need no geometry. Returns { ok, errors: [string] }. */
export function validateCard(card) {
  if (!isObject(card)) return { ok: false, errors: ['card must be an object'] };
  const errors = [];
  const need = (ok, message) => { if (!ok) errors.push(message); };
  const eachOf = (key, check) => {
    if (!Array.isArray(card[key]) || !card[key].length) return errors.push(`${key} must be a non-empty list`);
    card[key].forEach((item, i) => check(item, `${key}[${i}]`));
  };
  const eachObject = (key, check) => eachOf(key, (item, at) => {
    if (isObject(item)) check(item, at);
    else errors.push(`${at} must be an object`);
  });

  errors.push(...unknownFields(card, FIELDS[card.kind], ''), ...unseenText(card, ''));
  need(card.schema === 1, 'schema must be 1');
  need(isSafeId(card.id), 'id must be 1 to 128 letters, digits, ".", "_" or "-", starting with a letter or digit');
  need(CARD_KINDS.includes(card.kind), `kind must be one of ${CARD_KINDS.join(', ')}`);
  need(isText(card.title), 'title must not be empty');
  for (const side of ['a', 'b']) {
    need(isText(card[side]?.part), `${side}.part must name a part or board`);
    if (card.kind === 'electrical') need(isText(card[side]?.ref), `${side}.ref must name the connector`);
    else need(card[side]?.ref === undefined || isText(card[side].ref), `${side}.ref must be text when given`);
  }
  if (isText(card.a?.part) && card.a.part === card.b?.part && card.a.ref === card.b.ref) {
    errors.push('a and b must be two different sides; give each a ref when both use the same part');
  }

  if (card.appliesTo !== undefined) errors.push(...appliesToErrors(card));

  // Optional: dimensions both sides use, and the side that sets each one.
  if (card.shared !== undefined) {
    eachObject('shared', (item, at) => {
      need(isText(item.name), `${at}.name must not be empty`);
      need(Number.isFinite(item.value), `${at}.value must be a number`);
      need(isText(item.unit), `${at}.unit must not be empty`);
      need(item.owner === 'a' || item.owner === 'b', `${at}.owner must be "a" or "b"`);
      need(item.tolMm === undefined || isPositive(item.tolMm), `${at}.tolMm must be a positive number`);
      if (item.measure !== undefined) {
        if (card.kind !== 'mechanical') errors.push(`${at}.measure is only for mechanical cards`);
        else errors.push(...measureErrors(item.measure, `${at}.measure`, ['diameter', 'distance', 'thickness', 'gap']));
      }
    });
  }

  if (card.kind === 'mechanical') {
    errors.push(...sectionErrors(card.section, 'section'));
    eachObject('locating', (item, at) => {
      need(isText(item.feature), `${at}.feature must not be empty`);
      need(Array.isArray(item.constrains) && item.constrains.length > 0 && item.constrains.every(isText),
        `${at}.constrains must list what the feature holds`);
    });
    eachObject('loads', (item, at) => {
      need(isText(item.name), `${at}.name must not be empty`);
      need(Number.isFinite(item.value), `${at}.value must be a number`);
      need(isText(item.unit), `${at}.unit must not be empty`);
      need(isText(item.path), `${at}.path must say what carries the load`);
    });
    eachObject('fits', (item, at) => {
      need(isText(item.feature), `${at}.feature must not be empty`);
      need(Number.isFinite(item.nominalMm) && item.nominalMm > 0, `${at}.nominalMm must be a positive number`);
      need(isRange(item.aTolMm), `${at}.aTolMm must be [low, high]`);
      need(isRange(item.bTolMm), `${at}.bTolMm must be [low, high]`);
      need(item.hole === undefined || item.hole === 'a' || item.hole === 'b', `${at}.hole must be "a" or "b"`);
      if (item.measure !== undefined) errors.push(...measureErrors(item.measure, `${at}.measure`, ['diameter', 'gap']));
    });
    if (card.holes !== undefined) errors.push(...holesErrors(card));
    if (card.overlap !== undefined) {
      need(isPositive(card.overlap?.maxDepthMm), 'overlap.maxDepthMm must be a positive number');
      need(isText(card.overlap?.why), 'overlap.why must say why these parts may overlap, such as "screw in its thread"');
    }
    need(card.planned === undefined || isText(card.planned), 'planned must say what is still to be changed');
    eachOf('assembly', (item, at) => need(isText(item), `${at} must be a step`));
  }

  if (card.kind === 'electrical') {
    const used = { aPin: new Set(), bPin: new Set() };
    eachObject('pins', (item, at) => {
      for (const side of ['aPin', 'bPin']) {
        const pin = typeof item[side] === 'number' ? String(item[side]) : item[side];
        if (!isText(pin)) {
          errors.push(`${at}.${side} must name a pin`);
          continue;
        }
        need(!used[side].has(pin.trim()), `${at}.${side} ${pin.trim()} is used twice`);
        used[side].add(pin.trim());
      }
      need(isText(item.net), `${at}.net must not be empty`);
      for (const key of ['aNet', 'bNet']) need(item[key] === undefined || isText(item[key]), `${at}.${key} must be the name that the net has on that board`);
      const current = Number.isFinite(item.currentA) && item.currentA >= 0;
      const rated = Number.isFinite(item.ratedA) && item.ratedA > 0;
      need(current, `${at}.currentA must be zero or more`);
      need(rated, `${at}.ratedA must be a positive number`);
      if (current && rated) need(item.currentA <= item.ratedA, `${at} carries ${item.currentA} A on a pin rated ${item.ratedA} A`);
      need(item.role === undefined || PIN_ROLES.includes(item.role), `${at}.role must be one of ${PIN_ROLES.join(', ')}`);
      need(item.voltageV === undefined || Number.isFinite(item.voltageV), `${at}.voltageV must be a number`);
      need(item.switchedBy === undefined || item.switchedBy === null || isText(item.switchedBy),
        `${at}.switchedBy must name the switch, or be null when always live`);
      need(item.function === undefined || isText(item.function), `${at}.function must be text`);
      need(item.domain === undefined || (isText(item.domain) && item.role === 'ground'), `${at}.domain must name a ground domain, on a ground pin`);
      need(item.bus === undefined || (isText(item.bus) && item.role === 'signal'), `${at}.bus must name a bus, on a signal pin`);
    });
    need(Number.isFinite(card.voltageV), 'voltageV must be a number');
    need(isText(card.orientation), 'orientation must say which way round the connectors mate');
    need(card.interchange === undefined || isText(card.interchange), 'interchange must name a group');
    errors.push(...connectorErrors(card));
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Clearance range of a fit; negative means interference. `hole` says which side is the bore and
 * defaults to 'b', so side a is the shaft.
 */
export function fitRange(fit) {
  const [hole, shaft] = fit.hole === 'a' ? [fit.aTolMm, fit.bTolMm] : [fit.bTolMm, fit.aTolMm];
  const round = (x) => Math.round(x * 1e6) / 1e6 + 0;
  return { minClearanceMm: round(hole[0] - shaft[1]), maxClearanceMm: round(hole[1] - shaft[0]) };
}

// ---------- part pairs ----------

const mirrored = (v, axis) => v.map((x, i) => ('xyz'[i] === axis ? 0 - x : x));

/**
 * Every pair a valid card stands for, the main one first, as { a, b, mirror, section } with part names.
 * A mirrored pair gets the card's plane mirrored about x = 0, y = 0 or z = 0 of the model, unless it
 * has a section of its own. `section` is null on electrical cards.
 */
export function cardPairs(card) {
  const base = card.section ?? null;
  const main = { a: sameForm(card.a.part), b: sameForm(card.b.part), mirror: null, section: base };
  return [main, ...(card.appliesTo ?? []).map(({ a, b, mirror, section }) => ({
    a: sameForm(a), b: sameForm(b), mirror, section: section ?? (base && mirror
      ? { origin: mirrored(base.origin, mirror), normal: mirrored(base.normal, mirror) } : base),
  }))];
}

/** Names of all parts a valid card covers, each once. */
export function cardParts(card) {
  return [...new Set(cardPairs(card).flatMap(({ a, b }) => [a, b]))];
}

/**
 * Parts that cards name but the model lacks, as [{ cardId, part, reason }]. A misspelt name protects
 * nothing, so show these and do not accept while there are any. `partNames` must list the parts of the
 * model and the boards.
 */
export function missingParts(cards, partNames) {
  if (!partNames || typeof partNames === 'string' || typeof partNames[Symbol.iterator] !== 'function') {
    throw new TypeError('missingParts needs the list of parts in the model');
  }
  const known = new Set([...partNames].map(sameForm));
  const loose = new Map([...known].map((name) => [looseKey(name), name]));
  return cards.flatMap((card) => cardParts(card).filter((part) => !known.has(part)).map((part) => {
    const alike = loose.get(looseKey(part));
    return {
      cardId: card.id, part,
      reason: `Card "${card.id}" names the part "${part}", which is not in the model${alike ? `. The model has "${alike}", which differs only in capital letters or look-alike characters. Correct the name on the card` : ''}`,
    };
  }));
}

// ---------- approval state ----------

/** Hash of the card's content; key order and white space do not matter, everything else does. */
export function cardHash(card) {
  return sha256(canonicalJson(card));
}

/**
 * 'draft', 'approved', 'changed' or 'unverified', from the approvals that listCards returns.
 * 'unverified' means the approval state does not add up; approvals.problem says why.
 */
export function cardState(card, approvals) {
  if (approvals?.problem) return 'unverified';
  if (!Object.hasOwn(approvals?.entries ?? {}, card.id)) return 'draft';
  return approvals.entries[card.id].hash === cardHash(card) ? 'approved' : 'changed';
}

// ---------- files ----------

/** Real path of a directory below the root, or null when it does not exist. Links must stay inside. */
async function realDir(root, ...segments) {
  let dir = root;
  for (const segment of segments) {
    dir = path.join(dir, segment);
    try {
      await lstat(dir);
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
    dir = await realpath(dir);
    const rel = path.relative(root, dir);
    if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
      throw codeError('EPATH_TRAVERSAL', `${segments.join('/')} escapes the project`);
    }
  }
  return dir;
}

// ---------- approvals ----------

const APPROVAL_FILE = '.cad-ide/design/approvals.json';

/** The approval file as { [cardId]: { hash, by, at, parts, seq } }. Throws when it is damaged. */
async function readApprovalFile(root) {
  let approvals = null;
  try {
    const text = await readContained(root, path.join(root, APPROVAL_FILE));
    if (text === null) return {};
    approvals = JSON.parse(text).approvals;
  } catch { /* reported below */ }
  const usable = isObject(approvals)
    && Object.values(approvals).every((a) => isObject(a) && isText(a.hash) && Array.isArray(a.parts));
  if (!usable) throw codeError('BAD_APPROVALS', `The approval file ${APPROVAL_FILE} is damaged; move it aside and approve the cards again`);
  return approvals;
}

const entryOf = (event) => ({ hash: event.cardHash, by: event.by, at: event.at, parts: event.parts, seq: event.seq });

/** The last approval or withdrawal of each card in the log. */
function lastCardEvents(events) {
  const last = new Map();
  for (const event of events) {
    if (event.type === 'card.approved' || event.type === 'card.withdrawn') last.set(event.cardId, event);
  }
  return last;
}

/**
 * Compare the approval file with the log. Returns { entries, problem, claimed }: claimed maps every
 * card id that either side calls approved to its parts, or is null when that cannot be known.
 */
async function loadApprovals(root) {
  const untrusted = (problem, claimed = null, disputed = []) => ({ entries: {}, problem, claimed, disputed });
  let entries;
  let log;
  try {
    entries = await readApprovalFile(root);
    log = await readLog(root);
  } catch (err) {
    return untrusted(err.message);
  }
  if (!log.ok) return untrusted(`The design log is broken, so no approval can be trusted. ${log.reason}`);

  const last = lastCardEvents(log.events);
  const claimed = new Map(Object.entries(entries).map(([id, entry]) => [id, entry.parts]));
  const problems = [];
  const disputed = [];
  const dispute = (id, what) => {
    problems.push(`"${id}" ${what}`);
    disputed.push(id);
  };
  for (const [id, entry] of Object.entries(entries)) {
    const event = last.get(id);
    if (!event) dispute(id, 'is not in the design log');
    else if (event.type === 'card.withdrawn') dispute(id, 'was withdrawn');
    else if (canonicalJson(entryOf(event)) !== canonicalJson(entry)) dispute(id, 'differs from the design log');
  }
  for (const [id, event] of last) {
    if (event.type !== 'card.approved') continue;
    if (!Object.hasOwn(entries, id)) dispute(id, 'is missing from the approval file');
    if (Array.isArray(event.parts)) claimed.set(id, [...(claimed.get(id) ?? []), ...event.parts]);
  }
  if (!problems.length) return { entries, problem: null, claimed, disputed };
  return untrusted(`Approvals do not match the design log: ${problems.join('; ')}. Approve or withdraw each of these again`, claimed, disputed);
}

const approvalKey = (root) => `${root}#approvals`;
const readApprovals = (root) => serialize(approvalKey(root), () => loadApprovals(root));

/**
 * Log an approval or withdrawal, then store it. A crash in between leaves the two different, which
 * blocks until the person does it again. `change` gets the stored entries and the last log events, and
 * returns the event to log. Other cards' entries are kept as they are, so this cannot vouch for them.
 */
function changeApprovals(root, change) {
  return serialize(approvalKey(root), async () => {
    const entries = await readApprovalFile(root);
    const log = await readLog(root);
    if (!log.ok) throw brokenLogError(log);
    const event = await appendLog(root, await change(entries, lastCardEvents(log.events)));
    if (event.type === 'card.approved') entries[event.cardId] = entryOf(event);
    else delete entries[event.cardId];
    await writeContained(root, path.join(root, APPROVAL_FILE), { version: 1, approvals: entries });
    return event;
  });
}

// ---------- cards ----------

// Parts of a card that may be invalid, or null when any of them cannot be read.
function readableParts(card) {
  const pairs = card?.appliesTo ?? [];
  if (!Array.isArray(pairs)) return null;
  const names = [card?.a?.part, card?.b?.part, ...pairs.flatMap((pair) => [pair?.a, pair?.b])];
  return names.every(isText) ? [...new Set(names)] : null;
}

/** Read one card file. Returns { card } or { error }; never throws for bad content. */
async function readCardFile(dir, name) {
  const cardId = name.slice(0, -5);
  const fail = (messages, card) => ({
    error: {
      cardId,
      file: `design/cards/${name}`,
      message: messages.join('; '),
      parts: readableParts(card),
    },
  });
  try {
    const full = path.join(dir, name);
    const st = await lstat(full);
    if (!st.isFile()) return fail(['not a regular file']);
    if (st.size > MAX_CARD_BYTES) return fail(['file is too large for a card']);
    const card = JSON.parse((await readFile(full, 'utf8')).replace(/^\uFEFF/, ''));
    const { errors } = validateCard(card);
    if (card?.id !== cardId) errors.push(`id "${card?.id}" does not match the file name`);
    cardHash(card); // a card that cannot be hashed cannot be approved
    return errors.length ? fail(errors, card) : { card };
  } catch (err) {
    return fail([err instanceof SyntaxError ? `not valid JSON: ${err.message}` : `cannot be read (${err.code ?? err.name})`]);
  }
}

async function readCards(root) {
  const dir = await realDir(root, 'design', 'cards');
  const names = dir ? (await readdir(dir)).filter((name) => name.toLowerCase().endsWith('.json')).sort() : [];
  const results = await Promise.all(names.map((name) => readCardFile(dir, name)));
  return {
    cards: results.filter((r) => r.card).map((r) => r.card),
    errors: results.filter((r) => r.error).map((r) => r.error),
  };
}

/**
 * All cards of a project. `cards` holds the valid ones; every other card file is in `errors` as
 * { cardId, file, message, parts }, with parts null when the file does not say. `approvals` is
 * { entries, problem } for cardState.
 */
export async function listCards(rootDir) {
  const { root } = await designPaths(rootDir);
  const { entries, problem } = await readApprovals(root);
  return { ...(await readCards(root)), approvals: { entries, problem } };
}

/** The approvals that the file and the log disagree about, as [{ id, parts }]; each needs a new decision. */
export async function disputedApprovals(rootDir) {
  const { root } = await designPaths(rootDir);
  const { claimed, disputed } = await readApprovals(root);
  return disputed.map((id) => ({ id, parts: [...new Set(claimed.get(id))] }));
}

/** Write a valid card. An approval of an earlier version stops counting. Returns { id, file, state }. */
export async function saveCard(rootDir, card) {
  const { ok, errors } = validateCard(card);
  if (!ok) throw codeError('INVALID_CARD', `Invalid card: ${errors.join('; ')}`, { errors });
  const { root } = await designPaths(rootDir);
  const dir = await realDir(root, 'design', 'cards');
  const name = `${card.id}.json`;
  const names = dir ? await readdir(dir) : [];
  const clash = names.find((other) => other !== name && other.toLowerCase() === name.toLowerCase());
  if (clash) throw codeError('INVALID_CARD', `Card id differs from "${clash.slice(0, -5)}" only by case`, { errors: [] });
  await writeContained(root, path.join(dir ?? path.join(root, 'design', 'cards'), name), card);
  return { id: card.id, file: `design/cards/${name}`, state: cardState(card, await readApprovals(root)) };
}

/**
 * Record the person's approval of the card as it is on disk now. Pass the hash of the version that
 * was on screen as `expectedHash`, so a card edited in between is not approved unseen.
 */
export async function approveCard(rootDir, id, { by, expectedHash } = {}) {
  assertSafeId(id);
  if (!isText(by)) throw new Error('Say who approves the card');
  const { root } = await designPaths(rootDir);
  const event = await changeApprovals(root, async () => {
    const { cards, errors } = await readCards(root);
    const bad = errors.find((e) => e.cardId === id);
    if (bad) throw codeError('INVALID_CARD', `Card "${id}" cannot be approved: ${bad.message}`);
    const card = cards.find((c) => c.id === id);
    if (!card) throw codeError('NOT_FOUND', `Card "${id}" not found`);
    const hash = cardHash(card);
    if (expectedHash !== undefined && expectedHash !== hash) {
      throw codeError('CARD_CHANGED', `Card "${id}" changed since it was shown; look at it again`);
    }
    return { type: 'card.approved', cardId: id, cardHash: hash, by: by.trim(), parts: cardParts(card) };
  });
  return { id, ...entryOf(event) };
}

/** Take back an approval, for example of a card that was removed on purpose. A person's action only. */
export async function withdrawApproval(rootDir, id, { by } = {}) {
  assertSafeId(id);
  if (!isText(by)) throw new Error('Say who withdraws the approval');
  const { root } = await designPaths(rootDir);
  await changeApprovals(root, (entries, last) => {
    const logged = last.get(id)?.type === 'card.approved' ? last.get(id).cardHash : null;
    const cardHashNow = logged ?? (Object.hasOwn(entries, id) ? entries[id].hash : null);
    if (!cardHashNow) throw codeError('NOT_FOUND', `Card "${id}" has no approval`);
    return { type: 'card.withdrawn', cardId: id, cardHash: cardHashNow, by: by.trim() };
  });
  return { id, state: 'draft' };
}

// ---------- blocking ----------

/**
 * Which of these parts may not be accepted, as [{ part, cardId, reason }]. A part without a card is
 * free. A card whose parts cannot be read blocks every part, and gives one entry with part null when
 * no part was named, so acceptance stays blocked. Approval state that does not add up blocks every
 * part with a card, and every part at all when the log or the approval file cannot be read.
 *
 * For a trial, rootDir is the main project and sourceDir the same project in the trial's worktree:
 * cards are read there, approvals only from the main project. A card that the trial deleted, or
 * pointed at other parts, still blocks the parts it has in the main project. sourceDir must come from
 * the server, never from a request.
 */
export async function blockedParts(rootDir, partNames, { sourceDir } = {}) {
  const { root } = await designPaths(rootDir);
  const source = sourceDir === undefined ? root : (await designPaths(sourceDir)).root;
  const wanted = [...new Set(partNames)];
  const all = wanted.length ? wanted : [null];
  const blocked = [];
  const block = (parts, cardId, reason) => {
    // A name that differs only in case or accents still means this part, or a draft would not block it.
    const keys = new Set((parts ?? []).map(looseKey));
    for (const part of parts ? wanted.filter((p) => keys.has(looseKey(p))) : all) blocked.push({ part, cardId, reason });
  };

  const approvals = await readApprovals(root);
  const { problem, claimed } = approvals;
  if (problem && (!claimed || !wanted.length)) {
    block(null, null, problem);
    return blocked;
  }

  // Parts the main project's cards cover, for cards the trial changed; null when a card is unreadable.
  const inMain = new Map();
  if (source !== root) {
    const main = await readCards(root);
    for (const card of main.cards) inMain.set(card.id, cardParts(card));
    for (const { cardId, parts } of main.errors) inMain.set(cardId, parts);
  }
  const claimedParts = (id) => [...(claimed.get(id) ?? []), ...(inMain.get(id) ?? [])];

  const { cards, errors } = await readCards(source);
  for (const { cardId, message, parts } of errors) {
    block(parts && [...parts, ...claimedParts(cardId)], cardId, `Card cannot be used: ${message}`);
  }
  const reasons = {
    draft: 'the card is not approved. Read it in the Cards tab and approve it',
    changed: 'the card changed after it was approved. Read it again in the Cards tab and approve it',
    unverified: problem,
  };
  for (const card of cards) {
    const state = cardState(card, approvals);
    if (state !== 'approved') block([...cardParts(card), ...claimedParts(card.id)], card.id, reasons[state]);
  }
  const present = new Set([...cards.map((c) => c.id), ...errors.map((e) => e.cardId)]);
  for (const id of new Set([...claimed.keys(), ...inMain.keys()])) {
    if (present.has(id)) continue;
    const parts = inMain.get(id) === null ? null : claimedParts(id);
    block(parts, id, problem ?? (inMain.has(id) ? 'the trial has no file for this card. Put it back in the trial' : 'the file of this approved card is missing. Put it back, or withdraw its approval in the Cards tab'));
  }
  return blocked;
}

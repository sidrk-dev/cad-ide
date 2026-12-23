// What differs between two versions of a KiCad board, and whether an electrical card tells the truth about
// the boards it names. Read from the .kicad_pcb text; no program is run.
//
// Compared one by one: outline, mounting holes, connectors with place, side, turn and footprint, and the
// net on each of their pins. Everything else of the file is named only as "differs".
import { parseKicadPcbOutlineAndHoles } from '../ecad-mcad.mjs';
import { looseKey } from '../plain-text.mjs';
import { childrenNamed, parseSexpr } from './board-metrics.mjs';

const CONNECTOR_REF = /^(J|P|X|CN|CON|TB|XT)\d+[A-Z]?$/i;
const CONNECTOR_LIB = /conn|header|socket|terminal|jst|molex|usb|xt\d\d/i;
const NOT_CONNECTED = /^(nc|n\/c|no[ -]?connect(ion)?|not[ -]connected|unused|open)$/i;
const SAME_MM = 0.005;
const MAX_LISTED = 4;

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const mm = (v) => Number(v.toFixed(3)) + 0;
const at = (p) => `(${mm(p.xMm)}, ${mm(p.yMm)})`;
const far = (a, b) => Math.hypot(a.xMm - b.xMm, a.yMm - b.yMm);
const listed = (names) => names.slice(0, MAX_LISTED).join(', ') + (names.length > MAX_LISTED ? ` and ${names.length - MAX_LISTED} more` : '');
const child = (list, name) => childrenNamed(list, name)[0];

/** Lines of the outline as text, whichever end was drawn first. */
function edgesOf(board) {
  const out = [];
  const scan = (list, prefix, where) => {
    for (const item of list) {
      if (!Array.isArray(item) || !new RegExp(`^${prefix}_(line|rect|arc|circle|poly|curve)$`).test(item[0]) || child(item, 'layer')?.[1] !== 'Edge.Cuts') continue;
      const points = item.filter((x) => Array.isArray(x) && ['start', 'mid', 'end', 'center'].includes(x[0])).map((x) => `${x[0] === 'mid' || x[0] === 'center' ? x[0] : ''}${mm(num(x[1]))},${mm(num(x[2]))}`);
      const more = childrenNamed(child(item, 'pts') ?? [], 'xy').map((x) => `${mm(num(x[1]))},${mm(num(x[2]))}`);
      out.push([item[0], ...points.sort(), ...more, where].join(' '));
    }
  };
  scan(board, 'gr', '');
  for (const f of childrenNamed(board, 'footprint')) scan(f, 'fp', child(f, 'at')?.slice(1).join(',') ?? '');
  return out.sort();
}

/** A board as { outline, edges, holes, parts, rest }, or { problem }. */
export function readBoard(text) {
  const tree = parseSexpr(text);
  const board = tree && childrenNamed(tree, 'kicad_pcb')[0];
  if (!board) return { problem: 'the board file is not readable' };
  let outline = null;
  let holes = [];
  try { ({ outline, mountingHoles: holes } = parseKicadPcbOutlineAndHoles(text)); } catch (err) { return { problem: err.message }; }
  const parts = [...childrenNamed(board, 'footprint'), ...childrenNamed(board, 'module')].map((f, i) => {
    const property = (name) => childrenNamed(f, 'property').find((p) => p[1] === name)?.[2]
      ?? childrenNamed(f, 'fp_text').find((p) => p[1] === name.toLowerCase())?.[2];
    const [, x, y, turn] = child(f, 'at') ?? [];
    const pins = new Map();
    for (const pad of childrenNamed(f, 'pad')) {
      const name = String(pad[1] ?? '').trim();
      if (!name) continue;
      const net = child(pad, 'net');
      if (!pins.has(name)) pins.set(name, new Set());
      pins.get(name).add(net ? String(net.length > 2 ? net[2] : net[1] ?? '') : '');
    }
    const reference = property('Reference') ?? '';
    return {
      ref: reference, key: reference && !/\*$/.test(reference) ? reference : child(f, 'uuid')?.[1] ?? child(f, 'tstamp')?.[1] ?? `#${i}`,
      value: property('Value') ?? '', footprint: String(f[1] ?? ''), xMm: num(x), yMm: num(y), turnDeg: num(turn), side: child(f, 'layer')?.[1] ?? '',
      pins: new Map([...pins].map(([name, nets]) => [name, [...nets].sort().join(' and ')])),
    };
  });
  // What no other comparison names: tracks, zones, texts, values, rules in the file.
  const rest = JSON.stringify(board.filter((x) => !Array.isArray(x) || !['footprint', 'module'].includes(x[0])));
  return { problem: null, outline, edges: edgesOf(board), holes, parts, rest };
}

const isConnector = (part, named) => CONNECTOR_REF.test(part.ref) || CONNECTOR_LIB.test(part.footprint) || named.has(looseKey(part.ref));
const sizeOf = (o) => (o ? `${mm(o.widthMm)} × ${mm(o.heightMm)} mm` : 'no outline');

function pairsOf(before, after, key) {
  const left = new Map();
  for (const p of before) { const k = key(p); left.set(left.has(k) ? `${k}#${left.size}` : k, p); }
  const used = new Map();
  for (const p of after) { const k = key(p); used.set(used.has(k) ? `${k}#${used.size}` : k, p); }
  return [...new Set([...left.keys(), ...used.keys()])].map((k) => [left.get(k) ?? null, used.get(k) ?? null]);
}

/**
 * The changes from one board text to another as { words, fits, nets }. `fits` says that something changed
 * which a part it is screwed to would notice, `nets` that a connector pin has another net. `named` are
 * references that cards name, so that those are treated as connectors whatever they are called.
 */
export function compareBoards(beforeText, afterText, named = []) {
  const [was, is] = [readBoard(beforeText), readBoard(afterText)];
  const problem = was.problem ?? is.problem;
  if (problem) return { words: [`it could not be compared: ${problem}`], fits: true, nets: true };
  const refs = new Set(named.map(looseKey));
  const words = [];
  let fits = false;
  let nets = false;

  if (was.edges.join('\n') !== is.edges.join('\n')) {
    fits = true;
    const [a, b] = [sizeOf(was.outline), sizeOf(is.outline)];
    const same = was.outline && is.outline && ['minX', 'minY'].every((k) => Math.abs(was.outline[k] - is.outline[k]) <= SAME_MM);
    words.push(a !== b ? `the outline is ${b}, it was ${a}` : same ? `the outline has other edges inside the same ${b}` : `the outline is in another place on the sheet`);
  }
  const holeName = (h) => (h.reference ? `mounting hole ${h.reference}` : `the ${mm(h.diameterMm)} mm hole at ${at(h)}`);
  for (const [a, b] of pairsOf(was.holes, is.holes, (h) => h.id)) {
    if (!b) words.push(`${holeName(a)} is gone`);
    else if (!a) words.push(`${holeName(b)} is new`);
    else {
      const [d, e] = [a, b].map((h) => [...new Set(h.drillSizeMm ?? [h.diameterMm])].join(' × '));
      if (far(a, b) > SAME_MM) words.push(`${holeName(a)} moved from ${at(a)} to ${at(b)}`);
      if (d !== e) words.push(`${holeName(a)} is ${e} mm, it was ${d} mm`);
      if (far(a, b) <= SAME_MM && d === e) continue;
    }
    fits = true;
  }

  const holeRefs = new Set([...was.holes, ...is.holes].filter((h) => h.isMountingHole && h.reference).map((h) => h.reference));
  const others = { moved: [], gone: [], added: [], other: [] };
  for (const [a, b] of pairsOf(was.parts, is.parts, (p) => p.key)) {
    const part = a ?? b;
    const name = part.ref || part.footprint;
    const apart = a && b && (far(a, b) > SAME_MM || a.side !== b.side || Math.abs(a.turnDeg - b.turnDeg) > 0.01);
    const pins = a && b ? [...new Set([...a.pins.keys(), ...b.pins.keys()])].filter((p) => a.pins.get(p) !== b.pins.get(p)) : [];
    if (holeRefs.has(part.ref)) continue; // said above
    if (![a, b].some((p) => p && isConnector(p, refs))) {
      if (!b) others.gone.push(name); else if (!a) others.added.push(name); else if (apart) others.moved.push(name);
      else if (pins.length || a.footprint !== b.footprint || a.value !== b.value) others.other.push(name);
      continue;
    }
    if (!b || !a) { words.push(`connector ${name} is ${b ? 'new' : 'gone'}`); fits = true; nets = true; continue; }
    if (far(a, b) > SAME_MM) words.push(`connector ${name} moved from ${at(a)} to ${at(b)}`);
    if (a.side !== b.side) words.push(`connector ${name} is on ${b.side}, it was on ${a.side}`);
    if (Math.abs(a.turnDeg - b.turnDeg) > 0.01) words.push(`connector ${name} is turned to ${mm(b.turnDeg)}°, it was ${mm(a.turnDeg)}°`);
    if (a.footprint !== b.footprint) words.push(`connector ${name} is a ${b.footprint}, it was a ${a.footprint}`);
    if (apart || a.footprint !== b.footprint) fits = true;
    const net = (p, pin) => (p.pins.has(pin) ? p.pins.get(pin) || 'no net' : 'not there');
    if (pins.length) {
      nets = true;
      words.push(`${name} ${pins.map((pin) => `pin ${pin} is on ${net(b, pin)}, it was on ${net(a, pin)}`).join(', ')}`);
    }
  }
  for (const [key, text] of [['moved', 'moved'], ['gone', 'are gone'], ['added', 'are new'], ['other', 'have another value, footprint or net']]) {
    if (others[key].length) words.push(`other parts that ${text}: ${listed(others[key])}`);
  }
  if (was.rest !== is.rest && !words.length) words.push('tracks, zones, texts or settings differ; outline, holes, connectors and their nets are the same');
  else if (was.rest !== is.rest) words.push('tracks, zones, texts or settings differ too');
  if (!words.length) words.push('only the way that the file is written differs');
  return { words, fits, nets };
}

// ---------- cards against boards ----------

const plainNet = (name) => name.replace(/^\/+/, '').trim();

/** Whether a board's net is the one that a card names. A net of a sheet, such as /power/VIN, may be called VIN. */
function sameNet(real, wanted, all) {
  if (NOT_CONNECTED.test(wanted)) return real === '' || /^unconnected-/i.test(real);
  const [a, b] = [plainNet(real), plainNet(wanted)];
  if (a === b) return true;
  const last = (n) => n.split('/').pop();
  return last(a) === b && [...all].filter((n) => last(plainNet(n)) === b).length === 1;
}

/**
 * Compare the pin map of an electrical card with the boards it names. `boardOf(name)` returns what
 * readBoard gives, or null when that is no board of the project. Returns { wrong, open }: sentences about
 * what does not agree, and about what could not be compared.
 */
export function checkPins(card, boardOf, pairs = [{ a: card.a.part, b: card.b.part }]) {
  const wrong = new Set();
  const open = new Set();
  for (const pair of pairs) for (const side of ['a', 'b']) {
    const name = pair[side];
    const ref = card[side].ref;
    const board = boardOf(name);
    if (!board) { open.add(`${name} is not a board of this project, so the pins of ${ref} on it were not compared`); continue; }
    if (board.problem) { open.add(`the pins of ${ref} on ${name} were not compared: ${board.problem}`); continue; }
    const found = board.parts.filter((p) => looseKey(p.ref) === looseKey(ref));
    if (found.length !== 1) { wrong.add(found.length ? `board ${name} has ${found.length} parts called ${ref}` : `board ${name} has no connector ${ref}`); continue; }
    const all = new Set(board.parts.flatMap((p) => [...p.pins.values()]).filter(Boolean));
    for (const pin of card.pins) {
      const number = String(pin[`${side}Pin`]).trim();
      const net = pin[`${side}Net`] ?? pin.net;
      if (!found[0].pins.has(number)) wrong.add(`${ref} on ${name} has no pin ${number}, which the card puts on ${net}`);
      else if (!sameNet(found[0].pins.get(number), net, all)) wrong.add(`pin ${number} of ${ref} on ${name} is on ${found[0].pins.get(number) || 'no net'}, and the card says ${net}`);
    }
  }
  return { wrong: [...wrong], open: [...open] };
}

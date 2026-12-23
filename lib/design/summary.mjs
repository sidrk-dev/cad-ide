// What a trial changes, in the words a person reads before accepting it.
//
// A score answers only what somebody thought of locking. This lists every file whose bytes differ, and
// calls something unchanged only when that was proven. What matters needs the person's own tick, the
// riskiest first; what is alike and harmless shares one tick with a list. Pure: no files, no Git.
import { canonicalJson, sha256 } from './log.mjs';
import { shiftOf } from './part-diffs.mjs';

const JOINT_MM = 0.01; // a gap that differs by less is what it was
const SAME_MM = 0.002;
const UNREADABLE_CHANGE = 1e-9;
const MAX_NAMES = 6;
const MAX_WORDS = 3;

const round = (v, digits = 2) => Number(v.toFixed(digits)) + 0;
const mm = (v) => `${round(v)} mm`;
const size = (v) => `${v.map((x) => round(x)).join(' × ')} mm`;
const names = (list) => list.slice(0, MAX_NAMES).join(', ') + (list.length > MAX_NAMES ? ` and ${list.length - MAX_NAMES} more` : '');
/** The first words, and all that are in `key`: a hole, a diameter or a place is never left out. */
const short = (words, key = []) => {
  const kept = words.filter((w, i) => i < MAX_WORDS || key.includes(w));
  return kept.join('; ') + (words.length > kept.length ? `; and ${words.length - kept.length} more changes` : '');
};

// The order of the ticks, the riskiest first. "bored" is a joint in which holes or pins changed, or which is
// not as on its card.
const RISK = ['deleted', 'deleted-board', 'bored', 'holes', 'joint', 'overlap', 'apart', 'unread', 'board', 'pins', 'material', 'depth', 'shape', 'new', 'moved', 'coarser'];

/** All that is known about one changed part, as short sentences. */
function wordsOf(before, after, diff) {
  if (diff.kind === 'same') return ['the same shape with other triangles'];
  if (diff.kind === 'coarser') return [`the same shape with other triangles, up to ${mm(diff.facetMm)} off on its curves`];
  if (diff.kind === 'moved') return [`it moved by ${mm(Math.hypot(...diff.shiftMm))} (${diff.shiftMm.map((v) => round(v)).join(', ')}), and its shape is the same`];
  const words = [];
  if (before.sizeMm && after.sizeMm) {
    if (before.sizeMm.some((v, i) => Math.abs(v - after.sizeMm[i]) > SAME_MM)) words.push(`it is ${size(after.sizeMm)}, it was ${size(before.sizeMm)}`);
    const shift = shiftOf(before, after);
    if (shift.some((v) => v !== 0)) words.push(`it moved by ${mm(Math.hypot(...shift))} (${shift.map((v) => round(v)).join(', ')})`);
  }
  return [...words, ...diff.words];
}

/** The gap of a joint, when it is not what it was, and new overlaps. */
function gapWords(cardId, several, before, after) {
  const value = (metrics, key) => metrics[`card.${cardId}.${key}`]?.value ?? null;
  const said = (v) => (v === null ? 'not known' : mm(v));
  const words = [];
  // The real gap says more than a shift: a part that grows towards the other one has not moved.
  for (const [key, what] of [['gapMm', several ? 'the smallest gap' : 'the gap between the parts'], ['largestGapMm', 'the largest gap']]) {
    const [was, is] = [value(before, key), value(after, key)];
    if (was === is || (was !== null && is !== null && Math.abs(was - is) <= JOINT_MM)) continue;
    words.push(`${what} is ${said(is)}, it was ${said(was)}`);
  }
  if ((value(after, 'overlaps') ?? 0) > (value(before, 'overlaps') ?? 0)) words.push('the parts now run into each other');
  return words;
}

/**
 * `before` and `after` are parts as { part, model, file, sha256, sizeMm, minMm, material, cavities, hidden },
 * and `diffs` maps a part name to what diffOf said, for every part whose bytes differ. `meshes` are
 * changed mesh files that are no parts of a model, as { file, state, before, after, diff }. `joints` maps
 * each approved card to { pairs: [{ a, b, touched }], boards: [names of changed ones] }. `boards` are
 * { board, state, words, rules }, and `pins` are { cardId, words } for pin maps that could not be
 * compared. `jointRows` maps a card to the rows of checkJoint. `apart` are new parts that are not compared
 * with those of the main model, as { model, parts: [{ name, file }], others }. `compared` are the groups of
 * parts whose overlaps were counted. Returns the summary with its hash.
 */
export function summarize({ commit, before, after, diffs, meshes = [], apart = [], joints = new Map(), jointRows = new Map(), boards = [], pins = [], metricsBefore, metricsAfter, files = [], models = { added: [], removed: [] }, notes = [], compared = [] }) {
  const old = new Map(before.map((p) => [p.part, p]));
  const now = new Map(after.map((p) => [p.part, p]));
  const parts = { added: [], deleted: [], changed: [], same: [], material: [] };
  const ticks = [];
  // `shown` names the parts that have a drawing before and after.
  const tick = (kind, name, words, items = null, shown = []) => ticks.push({ id: `${kind}:${name}`, kind, name, words, ...(items?.length > 1 ? { items } : {}), ...(shown.length ? { shown } : {}) });

  const changed = new Map(); // name -> { before, after, diff, words }
  const add = (name, was, is, diff) => changed.set(name, { before: was, after: is, diff, words: wordsOf(was, is, diff) });
  for (const [name, p] of now) if (!old.has(name)) parts.added.push({ part: name, model: p.model, file: p.file });
  for (const [name, p] of old) {
    const next = now.get(name);
    if (!next) {
      parts.deleted.push({ part: name, model: p.model, file: p.file });
      const met = (metricsBefore['geometry.interferences']?.pairs ?? []).filter((x) => !x.allowed && (x.a === name || x.b === name)).map((x) => (x.a === name ? x.b : x.a));
      tick('deleted', name, `${name} is deleted${met.length ? `, and so ${met.length > 1 ? 'are its overlaps' : 'is its overlap'} with ${names(met)}` : ''}`);
      continue;
    }
    if (p.material !== next.material) {
      parts.material.push({ part: name, before: p.material, after: next.material });
      tick('material', name, `${name} is made of ${next.material ?? 'nothing named'} instead of ${p.material ?? 'nothing named'}`);
    }
    if (p.model !== next.model) notes.push(`${name} is now in ${next.model}, not in ${p.model}`);
    const closed = next.cavities - (next.hidden ? 1 : 0);
    if (closed > (p.cavities ?? 0) - (p.hidden ? 1 : 0)) notes.push(`${name} has ${closed === 1 ? 'a closed cavity' : `${closed} closed cavities`} inside that cannot be seen from outside`);
    if (next.hidden && !p.hidden) notes.push(`${name} has an almost closed hollow that can hardly be seen from outside`);
    if (diffs.has(name)) add(name, p, next, diffs.get(name));
  }
  for (const { file, state, before: was, after: is, diff } of meshes) {
    if (state === 'deleted') { parts.deleted.push({ part: file, model: null, file }); tick('deleted', file, `${file} is deleted`); }
    else if (state === 'added') parts.added.push({ part: file, model: null, file });
    else add(file, was, is, diff);
  }

  // ---- joints: one tick each, with everything that is known about their parts
  const covered = new Set();
  const away = new Map();
  const bored = new Set();
  const said = new Set(); // pairs whose new overlap is in the tick of their joint
  for (const [cardId, { pairs, boards: own }] of joints) {
    const words = [];
    const touched = [...new Set(pairs.filter((x) => x.touched).flatMap(({ a, b }) => [a, b]))].filter((n) => changed.has(n) && !['same', 'coarser'].includes(changed.get(n).diff.kind)).sort();
    const told = touched.filter((name, i) => i < MAX_WORDS || changed.get(name).diff.key.length);
    for (const name of told) words.push(`${name}: ${short(changed.get(name).words, changed.get(name).diff.key)}`);
    if (touched.length > told.length) words.push(`${touched.length - told.length} more of its parts changed: ${names(touched.filter((n) => !told.includes(n)))}`);
    for (const name of touched) covered.add(name);
    for (const board of own) words.push(`board ${board}: ${boards.find((b) => b.board === board).words.join('; ')}`);
    words.push(...gapWords(cardId, pairs.length > 1, metricsBefore, metricsAfter));
    // A fail is a reason to refuse. The rest of what does not agree with the card is said here.
    const off = (jointRows.get(cardId) ?? []).filter((r) => r.status === 'planned' || r.status === 'warn');
    if (off.length) words.push(`not as on the card: ${off.map((r) => `${r.name}, ${r.words.join(', ')}${r.status === 'planned' ? ' (planned)' : ''}`).join('; ')}`);
    const blind = (jointRows.get(cardId) ?? []).filter((r) => r.status === 'open' && r.what === 'pair');
    if (blind.length && words.length) words.push(`not compared: ${blind.map((r) => `${r.name}, ${r.words.join(', ')}`).join('; ')}`);
    if (/run into each other/.test(words.join())) for (const { a, b } of pairs) said.add([a, b].sort().join('/'));
    if (words.length) tick('joint', cardId, `Joint ${cardId}: ${words.join('. ')}`, null, touched.filter((n) => changed.get(n).diff.kind === 'changed'));
    if (own.length || off.length || touched.some((n) => changed.get(n).diff.holesChanged)) bored.add(cardId);
    for (const { a, b, touched: yes } of pairs) if (!yes) for (const n of [a, b]) if (changed.has(n)) away.set(n, [...away.get(n) ?? [], cardId]);
  }

  // ---- overlaps, by name
  const pairsOf = (metrics) => metrics['geometry.interferences']?.pairs ?? [];
  const overlaps = { before: pairsOf(metricsBefore), after: pairsOf(metricsAfter) };
  for (const p of overlaps.after.filter((x) => !x.allowed)) {
    const was = overlaps.before.find((x) => x.a === p.a && x.b === p.b && (x.model ?? null) === (p.model ?? null));
    // A joint speaks of the pair in the main model; copies of the names elsewhere are another matter.
    if ((was && p.depthMm <= was.depthMm + 0.02) || (!p.model && said.has([p.a, p.b].sort().join('/')))) continue;
    tick('overlap', `${p.a}/${p.b}${p.model ? ` in ${p.model}` : ''}`, `${p.a} and ${p.b}${p.model ? ` in ${p.model}` : ''} run into each other, about ${mm(p.depthMm)} deep${was ? `; it was ${mm(was.depthMm)}` : ''}`);
  }

  // ---- the other parts
  const alike = new Map(); // kind and words -> { kind, words, items, most }
  for (const [name, { before: was, after: is, diff, words }] of changed) {
    const row = { part: name, file: is.file, kind: diff.kind, words, holes: diff.holes };
    if (diff.kind === 'same') { parts.same.push(row); continue; }
    parts.changed.push(row);
    if (covered.has(name)) continue;
    const far = away.has(name) ? `. This is not near joint ${names([...new Set(away.get(name))])}` : '';
    if (diff.kind === 'unread' || diff.kind === 'unknown') tick('unread', name, `${name}: ${short(words)}`);
    else if (diff.holesChanged) tick('holes', name, `${name}: ${short(words, diff.key)}${far}`, null, [name]);
    else {
      const kind = diff.kind === 'changed' ? (diff.depthChanged ? 'depth' : 'shape') : diff.kind;
      const said = short(words, diff.key);
      const key = kind === 'coarser' ? kind : `${kind}:${said}${far}`;
      if (!alike.has(key)) alike.set(key, { kind, words: `${said}${far}`, items: [], most: 0 });
      const group = alike.get(key);
      group.items.push(name);
      group.most = Math.max(group.most, diff.facetMm);
    }
  }
  for (const { kind, words, items, most } of alike.values()) {
    const who = items.length > 1 ? `${items.length} parts` : items[0];
    tick(kind, items[0], `${who}: ${kind === 'coarser' ? `the same shape with other triangles, up to ${mm(most)} off on the curves` : words}`, items, kind === 'shape' || kind === 'depth' ? items.slice(0, MAX_NAMES) : []);
  }
  const alone = new Set();
  for (const { model, parts: own, others } of apart) {
    const list = own.map((p) => p.name);
    for (const p of own) alone.add(p.file);
    tick('apart', model, `${names(list)} ${list.length > 1 ? 'are' : 'is'} new in ${model} and not compared with ${names(others)}: overlaps are looked for inside one model only`, list);
  }
  const added = parts.added.filter((p) => !alone.has(p.file)).map((p) => p.part);
  if (added.length) {
    tick('new', added[0], added.length > 1 ? `${added.length} new parts: ${names(added)}` : `${added[0]} is new`, added);
  }

  // ---- boards
  const inJoint = new Set([...joints.values()].flatMap((j) => j.boards));
  for (const { board, state, words, rules = [] } of boards) {
    if (state === 'deleted') { tick('deleted-board', board, `Board ${board} is deleted`); continue; }
    const all = [...(inJoint.has(board) ? [] : words), ...(rules.length ? [`its rules change: ${rules.join('; ')}`] : [])];
    if (all.length) tick('board', board, `Board ${board}: ${all.join('; ')}`);
  }
  for (const { cardId, words } of pins) tick('pins', cardId, `Card ${cardId}: ${words.join('; ')}`);

  const lost = (t) => { const holes = changed.get(t.name)?.diff.holes; return holes ? holes.before - holes.after : 0; };
  const order = new Map(ticks.map((t, i) => [t, i]));
  const risk = (t) => RISK.indexOf(t.kind === 'joint' && bored.has(t.name) ? 'bored' : t.kind);
  ticks.sort((a, b) => risk(a) - risk(b) || (a.kind === 'holes' ? lost(b) - lost(a) : 0) || order.get(a) - order.get(b));

  const metrics = [];
  for (const name of [...new Set([...Object.keys(metricsBefore), ...Object.keys(metricsAfter)])].sort()) {
    const was = metricsBefore[name];
    const is = metricsAfter[name];
    const values = [was?.value ?? null, is?.value ?? null];
    const same = values.every((v) => typeof v === 'number') ? Math.abs(values[0] - values[1]) <= UNREADABLE_CHANGE : values[0] === values[1];
    if (!same) metrics.push({ name, unit: is?.unit ?? was?.unit ?? null, before: values[0], after: values[1], reason: values[1] === null ? is?.reason ?? 'It is not there any more' : null });
  }
  const body = { commit, parts, models, metrics, compared, overlaps, boards, files: [...files].sort(), notes: [...new Set(notes)], acknowledge: ticks };
  return { ...body, sha256: sha256(canonicalJson(body)) };
}

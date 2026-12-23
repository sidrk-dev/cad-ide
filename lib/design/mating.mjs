// Wrong mates between joint cards. Each card can be right on its own while a plug from one fits a
// connector or a lead end from another. This looks at every two connector halves that fit together but
// are not the intended pair, and says what would meet what, pin by pin.
//
// Halves fit when family, positions and keying agree and the contacts are opposite. A shared exchange,
// such as two leads swapped between two sockets, is covered because each lead then sits in the other's
// connector. Pins are matched by number, or by the card's own pin map when boards mate directly.
//
// Equal names on two cards do not make two grounds or two buses the same. The cards have to say so with
// `domain` and `bus`; otherwise the pair is skipped.
//
// Not covered: a plug forced in reversed or offset by a pin, halves with different pin counts, and
// families that fit each other under different names. Separate terminals are compared only with others on
// the same side of the same card; `notes` says where. The result is only as good as what the cards say.
// Zero external dependencies; pure ESM.
import { canMate, cardPairs, validateCard } from './cards.mjs';
import { sha256 } from './log.mjs';

// Worst first.
const RULES = [
  ['mating.supply-to-ground', 'fail', 'This shorts a supply to ground.'],
  ['mating.supply-to-lower-voltage', 'fail', 'This puts a supply on a pin not meant for that voltage.'],
  ['mating.bypass-switch', 'fail', 'This feeds a switched net from an always live one, so its switch no longer turns it off.'],
  ['mating.joins-grounds', 'fail', 'This joins two grounds that must stay apart.'],
  ['mating.signal', 'warn', 'This connects signals to the wrong pins.'],
  ['mating.other-bus', 'warn', 'This connects one bus to another.'],
  ['mating.rating', 'warn', 'The nets agree but the pin ratings or currents do not.'],
  ['mating.other-switch', 'warn', 'The supplies have different switches, so each switch would turn off the other load.'],
  ['mating.terminal-swap', 'warn', 'Nothing stops these terminals being swapped. Use different sizes or kinds.'],
  ['mating.undeclared-interchange', 'warn', 'Every pin matches by role, voltage, switch, ground domain and bus. If swapping the two is acceptable, give both cards the same "interchange" group.'],
  ['mating.open-pin', 'info', 'Some pins meet an unconnected pin, so something would not work.'],
].map(([rule, severity, effect]) => ({ rule, severity, effect }));
const rank = (rule) => RULES.findIndex((r) => r.rule === rule);

const same = (x, y) => String(x).trim().toLowerCase() === String(y).trim().toLowerCase();

// ---------- connector halves ----------

const hasLead = (card) => ['a', 'b'].some((side) => card[side].cable || card[side].terminals);

function pinsOf(card, side) {
  return new Map(card.pins.map((p) => {
    const pin = String(p[`${side}Pin`]).trim();
    return [pin, { ...p, cardId: card.id, side, pin, voltageV: p.voltageV ?? card.voltageV }];
  }));
}

// The places where a card's connectors mate. Each has the two halves that belong together. `map` leads
// from a half's pin to the pin it meets on its intended partner, or is null when the numbers are equal.
function jointsOf(card) {
  const pins = { a: pinsOf(card, 'a'), b: pinsOf(card, 'b') };
  const half = (side, connector, name, map = null) => connector && { card, side, connector, name, pins: pins[side], map };
  const at = (side) => `${card[side].ref} of ${card[side].part}`;
  if (!hasLead(card)) {
    const map = (from, to) => new Map(card.pins.map((p) => [String(p[from]).trim(), String(p[to]).trim()]));
    return [[
      half('a', card.a.connector, at('a'), map('aPin', 'bPin')),
      half('b', card.b.connector, at('b'), map('bPin', 'aPin')),
    ].filter(Boolean)];
  }
  return ['a', 'b'].map((side) => [
    half(side, card[side].connector, at(side)),
    half(side, card[side].cable, `the lead end for ${at(side)}`),
  ].filter(Boolean));
}

function missingConnectors(card) {
  const proper = ['a', 'b'].filter((side) => !card[side].terminals);
  return [
    ...proper.filter((side) => !card[side].connector).map((side) => `${side}.connector`),
    ...proper.filter((side) => hasLead(card) && !card[side].cable).map((side) => `${side}.cable`),
  ];
}

// ---------- comparing pins ----------

const isOpen = (p) => p.role === 'nc';
const overloads = (p, q) => p.ratedA !== q.ratedA || p.currentA > q.ratedA || q.currentA > p.ratedA;

// What happens when two pins touch: { rule }, { gap } when the cards do not say enough, or {} when the
// pins do the same job. `grouped` cards may swap branches that differ only in their switch.
function touch(p, q, grouped) {
  if (p.cardId === q.cardId && p.role && same(p.net, q.net)) return {};
  for (const x of [p, q]) if (!x.role) return { gap: `"${x.cardId}" pin ${x.pin} on side ${x.side} has no role` };
  if (isOpen(p) || isOpen(q)) return isOpen(p) && isOpen(q) ? {} : { rule: 'mating.open-pin' };
  const roles = [p.role, q.role];
  if (roles.includes('supply')) {
    if (roles.includes('ground')) return { rule: 'mating.supply-to-ground' };
    if (roles.includes('signal') || p.voltageV !== q.voltageV) return { rule: 'mating.supply-to-lower-voltage' };
    for (const x of [p, q]) if (x.switchedBy === undefined) return { gap: `"${x.cardId}" pin ${x.pin} on side ${x.side} has no switchedBy` };
    if ((p.switchedBy === null) !== (q.switchedBy === null)) return { rule: 'mating.bypass-switch' };
    if (overloads(p, q)) return { rule: 'mating.rating' };
    return grouped || p.switchedBy === null || same(p.switchedBy, q.switchedBy) ? {} : { rule: 'mating.other-switch' };
  }
  if (p.role !== q.role) return { rule: 'mating.signal' };
  const both = `"${p.cardId}" pin ${p.pin} (${p.net}) and "${q.cardId}" pin ${q.pin} (${q.net})`;
  if (p.role === 'ground') {
    if (p.domain && q.domain) {
      if (!same(p.domain, q.domain)) return { rule: 'mating.joins-grounds' };
    } else return { gap: `${both} may be different grounds; give both a domain` };
  } else {
    if (!same(p.function ?? p.net, q.function ?? q.net)) return { rule: 'mating.signal' };
    if (!p.bus || !q.bus) return { gap: `${both} do the same job, but the cards do not say on which bus` };
    if (!same(p.bus, q.bus)) return { rule: 'mating.other-bus' };
  }
  return overloads(p, q) ? { rule: 'mating.rating' } : {};
}

// The worst rule over all pins of two halves, with the pins that cause it, and what is not known.
function compare(x, y, grouped) {
  const gaps = new Set();
  for (const h of [x, y]) {
    if (h.pins.size < h.connector.positions) gaps.add(`"${h.card.id}" lists ${h.pins.size} of ${h.connector.positions} pins on side ${h.side}`);
  }
  let worst = { rule: null, contacts: [] };
  const follow = (from, to, flip) => {
    for (const [name, p] of from.pins) {
      const q = to.pins.get(from.map ? from.map.get(name) : name);
      if (!q) {
        if (!gaps.size) gaps.add(`Pin ${name} of "${from.card.id}" has no counterpart in "${to.card.id}"`);
        continue;
      }
      const { rule, gap } = touch(p, q, grouped);
      if (gap) gaps.add(gap);
      if (!rule) continue;
      const contact = flip ? [q, p] : [p, q];
      if (!worst.rule || rank(rule) < rank(worst.rule)) worst = { rule, contacts: [contact] };
      else if (rule === worst.rule && !worst.contacts.some(([a, b]) => a === contact[0] && b === contact[1])) worst.contacts.push(contact);
    }
  };
  follow(x, y, false);
  if (x.map || y.map) follow(y, x, true); // two pin maps may disagree; keep the worse one
  return { ...worst, gaps };
}

// Terminals on one side that are alike enough to swap, as pairs of the pins that would trade places.
function terminalSwaps(card, side) {
  const pins = pinsOf(card, side);
  const list = card[side].terminals;
  return list.flatMap((s, i) => list.slice(i + 1)
    .filter((t) => same(s.kind, t.kind) && (!s.size || !t.size || same(s.size, t.size)))
    .map((t) => s.pins.flatMap((p) => t.pins.map((q) => [p, q].map((name) => pins.get(String(name).trim()))))));
}

// ---------- findings ----------

function describe(p) {
  const notes = [p.net];
  if (p.role === 'supply') {
    notes.push(`${p.voltageV} V`);
    if (p.switchedBy !== undefined) notes.push(p.switchedBy === null ? 'always live' : `switched by ${p.switchedBy}`);
  } else notes.push(p.role, ...(p.domain ? [p.domain] : []), ...(p.bus ? [`bus ${p.bus}`] : []));
  return `pin ${p.pin} (${notes.join(', ')})`;
}

function toFinding(rule, contacts, ways) {
  const { severity, effect } = RULES[rank(rule)];
  const [{ card: c1, side: s1 }, { card: c2, side: s2 }] = ways[0];
  const fits = ways.map(([x, y]) => (x === y ? `${x.name} has terminals of the same kind` : `${x.name} fits ${y.name}`)).join('; ');
  const meets = contacts.map(([p, q]) => `${describe(p)} meets ${describe(q)}`).join('; ');
  const group = c1 !== c2 && c1.interchange && c2.interchange && same(c1.interchange, c2.interchange)
    ? ` Both cards are in interchange group "${c1.interchange}", but they are not identical.` : '';
  return {
    id: `mating-${sha256(JSON.stringify([c1.id, s1, c2.id, s2])).slice(0, 16)}`,
    severity,
    rule,
    partIds: [...new Set([c1[s1].part, c2[s2].part])],
    message: `"${c1.id}" side ${s1}${ways[0][0] === ways[0][1] ? '' : ` and "${c2.id}" side ${s2}`}: ${fits}.${meets ? ` There ${meets}.` : ''} ${effect}${group}`,
    measured: null,
    limit: null,
    unit: null,
    at: null,
    cardIds: [...new Set([c1.id, c2.id])],
    contacts: contacts.map((pair) => pair.map(({ cardId, side, pin, net }) => ({ cardId, side, pin, net }))),
  };
}

/**
 * Compare all electrical cards. Returns { status, findings, skipped, reason, notes }. A failure
 * outranks missing data; warnings do not change the status. `skipped` lists { cardIds, reason } for what
 * could not be judged, and `notes` names the sides that end in separate terminals. Pass listCards().errors as `errors`, so an unreadable card is not taken for absent.
 */
export function matingRisks(cards, errors = []) {
  const findings = [];
  const notes = [];
  const skipped = errors.map((e) => ({ cardIds: [e.cardId], reason: `"${e.cardId}" cannot be read: ${e.message}` }));
  const joints = [];
  const electrical = cards.filter((card) => card?.kind === 'electrical');
  if (!electrical.length && !skipped.length) skipped.push({ cardIds: [], reason: 'There are no electrical cards' });
  for (const card of electrical) {
    const { ok, errors: problems } = validateCard(card);
    if (!ok) {
      skipped.push({ cardIds: [card.id], reason: `"${card.id}" is not a valid card: ${problems.join('; ')}` });
      continue;
    }
    const missing = missingConnectors(card);
    if (missing.length) skipped.push({ cardIds: [card.id], reason: `"${card.id}" does not give ${missing.join(', ')}` });
    // The other pairs have connectors of their own, on nets and buses this card does not name.
    const others = cardPairs(card).slice(1).map(({ a, b }) => `${a} and ${b}`);
    if (others.length) skipped.push({ cardIds: [card.id], reason: `"${card.id}" also stands for ${others.join(', ')}; give each its own card so that nets, switches and buses can be compared` });
    joints.push(...jointsOf(card).filter((halves) => halves.length));
    for (const side of ['a', 'b'].filter((s) => card[s].terminals)) {
      notes.push(`"${card.id}" side ${side} ends in separate terminals, which are compared only with each other`);
      const touching = terminalSwaps(card, side).flat().map((pair) => ({ pair, ...touch(...pair, false) }));
      const place = { card, side, name: `${card[side].ref} of ${card[side].part}` };
      const bad = touching.filter((t) => t.rule).map((t) => t.pair);
      if (bad.length) findings.push(toFinding('mating.terminal-swap', bad, [[place, place]]));
      for (const { gap } of touching) if (gap) skipped.push({ cardIds: [card.id], reason: gap });
    }
  }

  for (const [i, first] of joints.entries()) {
    for (const second of joints.slice(i + 1)) {
      const ways = first.flatMap((x) => second.filter((y) => canMate(x.connector, y.connector)).map((y) => [x, y]));
      if (!ways.length) continue;
      const [c1, c2] = [first[0].card, second[0].card];
      const grouped = Boolean(c1.interchange && c2.interchange && same(c1.interchange, c2.interchange));
      let worst = { rule: null, contacts: [] };
      const gaps = new Set();
      for (const [x, y] of ways) {
        const result = compare(x, y, grouped);
        result.gaps.forEach((gap) => gaps.add(gap));
        if (result.rule && (!worst.rule || rank(result.rule) < rank(worst.rule))) worst = result;
      }
      const isFail = worst.rule && RULES[rank(worst.rule)].severity === 'fail';
      if (gaps.size && !isFail) {
        skipped.push({ cardIds: [...new Set([c1.id, c2.id])], reason: `"${c1.id}" and "${c2.id}" have connectors that fit each other, but ${[...gaps].join('; ')}` });
      }
      // Suggest a group only when every pin was compared and matched.
      const rule = worst.rule ?? (gaps.size || grouped || c1 === c2 ? null : 'mating.undeclared-interchange');
      if (rule) findings.push(toFinding(rule, worst.contacts, ways));
    }
  }
  findings.sort((x, y) => rank(x.rule) - rank(y.rule));
  const failed = findings.some((f) => f.severity === 'fail');
  return {
    status: failed ? 'fail' : skipped.length ? 'skipped' : 'pass',
    findings,
    skipped,
    reason: skipped.length ? skipped.map((s) => s.reason).join('. ') : null,
    notes,
  };
}

/** The result as metrics for locked checks. A count of zero is only given when nothing was skipped. */
export function matingMetrics({ findings, reason }) {
  const metric = (severity) => {
    const value = findings.filter((f) => f.severity === severity).length;
    return { value: value || !reason ? value : null, unit: 'count', source: 'joint cards', ...(value || !reason ? {} : { reason }) };
  };
  return { 'cards.matingFailures': metric('fail'), 'cards.matingWarnings': metric('warn') };
}

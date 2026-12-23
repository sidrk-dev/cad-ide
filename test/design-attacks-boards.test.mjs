// Boards in a trial: what changed is said part by part, and a card's pin map must be true.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { card, put, score as scoreOf } from './fixtures/design-server.mjs';
import { cornerPlate, knobTrial, plateProject } from './fixtures/plates.mjs';

const fixture = (name) => readFile(new URL(`./fixtures/design/${name}`, import.meta.url), 'utf8');
const [tiny, sch] = [await fixture('tiny.kicad_pcb'), await fixture('tiny.kicad_sch')];
const plug = (over = {}) => ({
  schema: 1, id: 'plug', kind: 'electrical', title: 'Tiny board to sensor', a: { part: 'tiny', ref: 'J1' }, b: { part: 'sensor', ref: 'P1' },
  pins: [{ aPin: '1', bPin: '1', net: 'ONE', currentA: 1, ratedA: 2, role: 'supply', switchedBy: null }, { aPin: '2', bPin: '2', net: 'TWO', currentA: 1, ratedA: 2, role: 'ground', domain: 'logic' }],
  voltageV: 12, orientation: 'Pin 1 at the notch. A key stops reversed mating.', ...over,
});
const project = (more = {}) => plateProject(cornerPlate(), {
  'pcb/tiny.kicad_pcb': tiny, 'pcb/tiny.kicad_sch': sch, 'pcb/tiny.kicad_pro': { board: { design_settings: { rule_severities: {} } } },
  'pcb/sensor.kicad_pcb': tiny.replaceAll('"J1"', '"P1"'),
  'design/cards/plug.json': plug(),
  'design/cards/board-base.json': card({ id: 'board-base', title: 'Board on base', a: { part: 'base' }, b: { part: 'tiny' } }),
  ...more,
});
const swap = (s) => s.replaceAll('"ONE"', '"@"').replaceAll('"TWO"', '"ONE"').replaceAll('"@"', '"TWO"');
const ids = (score) => score.summary.acknowledge.map((a) => a.id);

test('supply and ground change places on the connector of an approved card: refused, with the pins', async (t) => {
  const { p, trial, score } = await knobTrial(t, project(), { 'pcb/tiny.kicad_pcb': swap(tiny), 'pcb/tiny.kicad_sch': swap(sch) });
  assert.equal(score.accept, false);
  assert.match(score.reasons.join('\n'), /Joint card plug blocks tiny: The pin map is wrong: pin 1 of J1 on tiny is on TWO, and the card says ONE/);
  assert.match(score.summary.acknowledge[0].words, /^Joint plug: board tiny: J1 pin 1 is on TWO, it was on ONE, pin 2 is on ONE, it was on TWO/);
  assert.equal((await p.accept(trial.id, score)).status, 409);
});

test('outline and connector position reach the mechanical card, and nets of other connectors get a tick', async (t) => {
  const { p, trial, score } = await knobTrial(t, project(), { 'pcb/tiny.kicad_pcb': tiny.replace('(end 30 30)', '(end 30 26)').replace('(at 10 10)', '(at 14 10)') });
  assert.equal(score.accept, true, score.reasons.join());
  assert.deepEqual(ids(score).slice(0, 2).sort(), ['joint:board-base', 'joint:plug']);
  assert.match(score.summary.acknowledge.find((a) => a.id === 'joint:board-base').words, /^Joint board-base: board tiny: the outline is 30 × 26 mm, it was 30 × 30 mm; connector J1 moved from \(10, 10\) to \(14, 10\)/);
  assert.equal((await p.accept(trial.id, score, (a) => a.id !== 'joint:board-base')).body.code, 'NOT_ACKNOWLEDGED');

  await put(trial.projectDir, { 'pcb/tiny.kicad_pcb': tiny.replace('(start 8 10)', '(start 8 10.5)') });
  p.commit(trial.worktreePath, 'only a track');
  const track = await scoreOf(p, trial.id);
  const own = track.summary.acknowledge.filter((a) => a.id !== 'joint:base-knob');
  assert.deepEqual(own.map((a) => a.id), ['board:tiny'], 'the joints are as they were');
  assert.match(own[0].words, /tracks, zones, texts or settings differ; outline, holes, connectors and their nets are the same/);
});

test('a deleted board is called deleted', async (t) => {
  const { score } = await knobTrial(t, project({ 'pcb/spare.kicad_pcb': tiny }), { 'pcb/spare.kicad_pcb': null });
  assert.equal(score.accept, true, score.reasons.join());
  assert.deepEqual([score.summary.acknowledge[0].id, score.summary.acknowledge[0].words], ['deleted-board:spare', 'Board spare is deleted']);
  assert.deepEqual(score.summary.files, ['pcb/spare.kicad_pcb (deleted)']);
});

test('a side that is no board is named and ticked when the board changes; a wrong map shows on the card', async (t) => {
  const files = project({ 'design/cards/plug.json': plug({ b: { part: 'knob', ref: 'P1' } }) });
  const { p, trial, score } = await knobTrial(t, files, { 'pcb/tiny.kicad_pcb': tiny.replace('(start 8 10)', '(start 8 10.5)') });
  assert.equal(score.accept, true, score.reasons.join());
  assert.equal(score.summary.acknowledge.find((a) => a.kind === 'pins').words, 'Card plug: knob is not a board of this project, so the pins of P1 on it were not compared');
  await p.post('/api/design/trials/reject', { id: trial.id, reason: 'enough' });
  await p.put({ 'design/cards/plug.json': plug({ b: { part: 'knob', ref: 'P1' }, pins: plug().pins.map((x) => ({ ...x, net: x.net === 'ONE' ? 'TWO' : 'ONE' })) }) });
  const shown = (await p.get('/api/design/cards')).body.cards.find((c) => c.card.id === 'plug');
  assert.equal(shown.pinCheck.wrong.length, 2);
});

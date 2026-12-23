import test from 'node:test';
import assert from 'node:assert/strict';

import {
  acceptBlockers,
  checkRows,
  describeAction,
  describeCheck,
  describeGoal,
  describeStart,
  fitClearance,
  isStale,
  limitChanges,
  metricLabel,
  normaliseCard,
  renderBanners,
  renderCard,
  renderCards,
  renderChecks,
  renderFindings,
  renderLessons,
  renderSection,
  renderTrial,
  summarise,
} from '../public/design-panel.js';

const EVIL = '"><img src=x onerror=alert(1)>';
const has = (html, cls) => new RegExp(`class="[^"]*\\b${cls}(?![\\w-])[^"]*"`).test(html);
const ok = (data) => ({ data, error: null });

const mechanical = (over = {}) => ({
  schema: 1, id: 'hinge-pin', kind: 'mechanical', title: 'Lid hinge pin',
  a: { part: 'hinge_pin' }, b: { part: 'lid' },
  section: { origin: [0, 0, 0], normal: [0, 1, 0] },
  locating: [{ feature: 'Pin in reamed bore', constrains: ['x', 'z', 'ry'] }],
  loads: [{ name: 'Lid weight', value: 35, unit: 'N', path: 'pin shank to bore wall' }],
  fits: [{ feature: 'Pin in bore', nominalMm: 10, aTolMm: [-0.01, 0], bTolMm: [0, 0.015] }],
  assembly: ['Align the bores', 'Push the pin in from the left'],
  ...over,
});
const electrical = (over = {}) => ({
  schema: 1, id: 'fan-plug', kind: 'electrical', title: 'Fan plug',
  a: { part: 'main_board', ref: 'J3' }, b: { part: 'fan_board', ref: 'J1' },
  pins: [
    { aPin: '1', bPin: '1', net: 'FAN_12V', currentA: 0.8, ratedA: 2 },
    { aPin: '2', bPin: '2', net: 'GND', currentA: 2.4, ratedA: 2 },
    { aPin: '3', bPin: '3', net: 'TACH', currentA: 0.01 },
  ],
  voltageV: 12, orientation: 'Pin 1 faces the board edge', ...over,
});
const square = (s) => [[[-s, -s], [s, -s], [s, s], [-s, s]]];

const checks = [
  { id: 'mass', metric: 'lid.massG', op: '<=', limit: 120, unit: 'g', why: 'The hinge springs are sized for this' },
  { id: 'gap', metric: 'lid.gapMm', op: '>=', limit: 0.5, unit: 'mm', why: 'Paint needs room' },
  { id: 'drc', metric: 'board.main.drcErrors', op: '==', limit: 0, unit: '', why: 'The board must be buildable' },
];

test('fit clearance is the worst case of both tolerances', () => {
  const fit = fitClearance({ nominalMm: 10, aTolMm: [-0.01, 0], bTolMm: [0, 0.015] });
  assert.ok(Math.abs(fit.min - 0) < 1e-9 && Math.abs(fit.max - 0.025) < 1e-9);
  assert.equal(fit.kind, 'clearance');
  assert.equal(fitClearance({ aTolMm: [0.01, 0.02], bTolMm: [0, 0.005] }).kind, 'press');
  assert.equal(fitClearance({ aTolMm: [0, 0.01], bTolMm: [0, 0.005] }).kind, 'either');
  assert.equal(fitClearance({ aTolMm: [0], bTolMm: [0, 0.005] }), null);
  assert.equal(fitClearance({ aTolMm: ['0', 0], bTolMm: [0, 0.005] }), null);
});

test('the bore side decides which way round clearance is read', () => {
  const fit = { nominalMm: 10, aTolMm: [0, 0.015], bTolMm: [-0.01, 0], hole: 'a' };
  assert.deepEqual([fitClearance(fit).min, fitClearance(fit).max], [0, 0.025]);
  assert.equal(fitClearance({ ...fit, hole: 'c' }), null, 'an unknown bore side is not guessed');
  const html = renderCard(normaliseCard({ card: mechanical({ fits: [{ feature: 'Pin', ...fit }] }), state: 'draft', hash: 'h' }), { open: true });
  assert.match(html, /Bore in hinge_pin/);
  assert.match(renderCard(normaliseCard({ card: mechanical(), state: 'draft', hash: 'h' }), { open: true }), /Bore in lid/);
});

test('shared dimensions name the side that sets them, on both kinds of card', () => {
  const shared = [{ name: 'Bolt circle', value: 42, unit: 'mm', owner: 'b' }, { name: 'Height', value: 8, unit: 'mm', owner: 'x' }];
  for (const [card, owner] of [[mechanical({ shared }), 'lid'], [electrical({ shared }), 'fan_board J1']]) {
    const html = renderCard(normaliseCard({ card, state: 'draft', hash: 'h' }), { open: true });
    assert.match(html, new RegExp(`Bolt circle(?:(?!</tr>)[\\s\\S])*42 mm(?:(?!</tr>)[\\s\\S])*${owner}`));
    assert.match(html, /Height(?:(?!<\/tr>)[\s\S])*not given/);
  }
});

test('metric names become plain words', () => {
  assert.equal(metricLabel('lid.sizeXMm'), 'lid: size x');
  assert.equal(metricLabel('joint.lift.torqueMarginNm'), 'joint lift: torque margin');
  assert.equal(metricLabel('board.main.drcErrors'), 'main board: layout rule errors');
  assert.equal(metricLabel('lid.massG'), 'lid: mass');
  assert.equal(metricLabel('hinge_arm.minWallMm'), 'hinge arm: min wall');
  assert.equal(metricLabel(''), 'unnamed measurement');
});

test('a check reads as a sentence', () => {
  assert.equal(describeCheck(checks[0]), 'at most 120 g');
  assert.equal(describeCheck(checks[2]), 'exactly 0');
  assert.match(describeCheck({ op: '<=', limit: null }), /limit not given/);
});

test('missing results, unknown words and a pass without a value all read as skipped', () => {
  const rows = checkRows({ checks, results: [
    { id: 'mass', status: 'pass', value: null, limit: 120 },
    { id: 'gap', status: 'PASSED', value: 1, limit: 0.5 },
  ] });
  assert.deepEqual(rows.map((r) => r.status), ['skipped', 'skipped', 'skipped']);
  assert.ok(rows.every((r) => r.reason));
});

test('failures come first, then skipped, then passes', () => {
  const rows = checkRows({ checks, results: [
    { id: 'mass', status: 'pass', value: 110, limit: 120 },
    { id: 'gap', status: 'skipped', value: null, limit: 0.5, reason: 'The model was not measured' },
    { id: 'drc', status: 'fail', value: 3, limit: 0 },
  ] });
  assert.deepEqual(rows.map((r) => r.check.id), ['drc', 'gap', 'mass']);
});

test('a skipped check never uses the pass style and shows why', () => {
  const html = renderChecks(ok({
    checks: [checks[1]], results: [{ id: 'gap', status: 'skipped', value: null, limit: 0.5, reason: 'The model was not measured' }],
    lockState: { state: 'locked', differences: [] },
  }));
  assert.ok(has(html, 'is-skipped'));
  assert.ok(!/design-check[^"]*is-pass/.test(html));
  assert.match(html, /The model was not measured/);
});

test('a tampered lock shows an alert banner', () => {
  const html = renderBanners({ checks: ok({ checks, results: [], lockState: { state: 'tampered', differences: [] } }) });
  assert.match(html, /role="alert"/);
  assert.match(html, /changed outside this panel/);
  assert.ok(has(html, 'is-fail'));
});

test('a broken history log shows an alert banner', () => {
  const html = renderBanners({ checks: ok({ checks, lockState: { state: 'locked' }, log: { ok: false, brokenAt: 4 } }) });
  assert.match(html, /role="alert"/);
  assert.match(html, /entry 4/);
});

test('limit edits say whether they loosen the check', () => {
  const [loose, strict, gone, added] = limitChanges([
    { id: 'mass', locked: checks[0], project: { ...checks[0], limit: 150 } },
    { id: 'gap', locked: checks[1], project: { ...checks[1], limit: 0.8 } },
    { id: 'drc', locked: checks[2], project: null },
    { id: 'n', locked: null, project: checks[0] },
  ]);
  assert.equal(loose.effect, 'Looser');
  assert.match(loose.text, /at most 120 g.*at most 150 g/);
  assert.equal(strict.effect, 'Stricter');
  assert.equal(gone.effect, 'Removed');
  assert.equal(added.effect, 'New');
  assert.equal(limitChanges([{ id: 'w', locked: checks[0], project: { ...checks[0], op: '>=' } }])[0].effect, 'Changed');
  assert.equal(limitChanges(['Something the server wrote'])[0].text, 'Something the server wrote');
  const [byField] = limitChanges([{ id: 'mass', change: 'changed', fields: { limit: { locked: 120, project: 150 } } }], checks);
  assert.equal(byField.effect, 'Looser');
  assert.match(byField.text, /at most 120 g → at most 150 g/);
  assert.equal(limitChanges([{ id: 'gap', change: 'changed', fields: { why: { locked: 'x', project: 'y' } } }], checks)[0].effect, 'Reworded');
  assert.equal(limitChanges([{ id: 'n', change: 'added', project: checks[0] }])[0].effect, 'New');
  assert.deepEqual(limitChanges([{ id: null, change: 'unreadable', message: 'bad' }]), []);
});

test('a broken check file is an error, not an edit, and cannot be locked', () => {
  const source = ok({ checks, results: [], lockState: { state: 'pending', projectError: 'design/checks.json: Unexpected token', differences: [{ id: null, change: 'unreadable', message: 'design/checks.json: Unexpected token' }] } });
  assert.match(renderChecks(source), /Unexpected token/);
  assert.match(renderChecks(source), /data-action="lock"[^>]*disabled/);
  const tile = summarise({ checks: source }).find((t) => t.key === 'limits');
  assert.equal(tile.tone, 'fail');
});

test('unlocked checks say that locking is what starts the judging', () => {
  const html = renderChecks(ok({ checks, results: [{ id: 'checks-lock', status: 'skipped', value: null, limit: null, reason: 'No checks are locked' }], lockState: { state: 'none', differences: [] } }));
  assert.match(html, /Not judged until you lock the limits/);
  assert.doesNotMatch(html, /checks lock/);
});

test('counts and fingerprints read without a made-up unit', () => {
  assert.equal(describeCheck({ op: '==', limit: 0, unit: 'count' }), 'exactly 0');
  assert.doesNotMatch(describeCheck({ op: '==', limit: 'a'.repeat(64), unit: 'sha256' }), /sha256/);
});

test('who locked the limits, when, and the lock fingerprint stay visible', () => {
  const sha = 'ab12cd34'.repeat(8);
  for (const state of ['locked', 'pending']) {
    const html = renderChecks(ok({ checks, results: [], lockState: { state, differences: state === 'pending' ? [{ id: 'mass', change: 'changed', fields: { limit: { locked: 120, project: 150 } } }] : [], lockedBy: 'sam', lockedAt: '2026-01-12T09:40:00Z', sha256: sha } }));
    assert.match(html, /by sam on .*2026/);
    assert.match(html, /ab12cd34…/);
    assert.match(html, new RegExp(sha), 'the full value is there for hover and focus');
  }
});

test('long hashes are shortened, with the full value on focus', () => {
  const [now, then] = ['c'.repeat(64), 'd'.repeat(64)];
  const check = { id: 'rules', metric: 'board.main.rulesSha256', op: '==', limit: now, unit: 'sha256', why: 'Rules stay as agreed' };
  const html = renderChecks(ok({ checks: [check], results: [{ id: 'rules', status: 'fail', value: then, limit: now, reason: null }], lockState: { state: 'locked', differences: [] } }));
  assert.match(html, /<span class="design-hash" tabindex="0"[^>]*><span class="design-hash-short">cccccccc…<\/span><span class="design-hash-full">c{64}<\/span><\/span>/);
  assert.match(html, /dddddddd…/);
});

test('a pass that carries a warning shows it', () => {
  const html = renderChecks(ok({ checks: [checks[2]], results: [{ id: 'drc', status: 'pass', value: 0, limit: 0, reason: 'No check fixes board.main.rulesSha256, so this count can also drop when rules are relaxed' }], lockState: { state: 'locked', differences: [] } }));
  assert.ok(has(html, 'has-warning'));
  assert.match(html, /Warning: No check fixes main board: rule settings fingerprint, so/);
});

test('nothing passes while the stored limits are altered', () => {
  const rows = checkRows({ checks, lockState: { state: 'tampered' }, results: [{ id: 'mass', status: 'pass', value: 1, limit: 120 }] });
  assert.ok(rows.every((r) => r.status === 'skipped'));
});

test('confirming a finding says it cannot be dismissed later', () => {
  assert.match(describeAction('confirm-finding', { finding: { id: 'f' } }).points.join(' '), /cannot be dismissed later/);
  assert.match(describeAction('dismiss-finding', { finding: { id: 'f' } }).points.join(' '), /still confirm it later/);
});

test('an unreported lock state is not shown as locked', () => {
  const tile = summarise({ cards: ok({ cards: [] }), checks: ok({ checks, results: [] }), trials: ok({ trials: [] }) }).find((t) => t.key === 'limits');
  assert.notEqual(tile.tone, 'pass');
  assert.match(tile.value, /unknown/i);
});

test('the summary names what needs the user', () => {
  const tiles = Object.fromEntries(summarise({
    cards: ok({ cards: [{ card: mechanical(), state: 'changed' }, { card: electrical(), state: 'approved' }], errors: [] }),
    checks: ok({ checks, results: [{ id: 'drc', status: 'fail', value: 3, limit: 0 }, { id: 'mass', status: 'pass', value: 1, limit: 120 }], lockState: { state: 'locked', differences: [] } }),
    trials: ok({ trials: [{ id: 't1', title: 'Lighter lid', status: 'open', goal: { metric: 'lid.massG', direction: 'down', minDelta: 8 }, baseline: { metrics: { 'lid.massG': { value: 120, unit: 'g' } } } }] }),
  }).map((t) => [t.key, t]));
  assert.equal(tiles.joints.value, '1 needs approval');
  assert.match(tiles.joints.detail, /Lid hinge pin/);
  assert.equal(tiles.failing.value, '1 fails');
  assert.match(tiles.failing.detail, /layout rule errors/);
  assert.equal(tiles.skipped.value, '1 skipped');
  assert.match(tiles.limits.value, /Locked/);
  assert.match(tiles.trials.detail, /112 g or less/);
});

test('a failed request is never summarised as nothing to do', () => {
  const failed = { data: null, error: 'Server stopped' };
  for (const tile of summarise({ cards: failed, checks: failed, trials: failed })) {
    assert.equal(tile.tone, 'fail');
    assert.match(tile.value, /Could not load/);
  }
});

test('unreadable files are errors that stop approval work, not empty lists', () => {
  const data = { cards: [], errors: [{ file: 'design/cards/lid.json', message: 'Unexpected token' }] };
  assert.equal(summarise({ cards: ok(data), checks: ok({}), trials: ok({}) })[0].tone, 'fail');
  assert.match(renderCards(ok(data)), /design\/cards\/lid\.json/);
  assert.match(renderCards(ok(data)), /Unexpected token/);
});

test('an unreadable card says which parts it blocks', () => {
  const html = renderCards(ok({ cards: [], approvals: {}, errors: [
    { cardId: 'lid', file: 'design/cards/lid.json', message: 'fits must be a non-empty list', parts: ['lid', 'hinge_pin'] },
    { cardId: 'foot', file: 'design/cards/foot.json', message: 'not valid JSON', parts: null },
  ] }));
  assert.match(html, /blocks lid and hinge_pin/);
  assert.match(html, /blocks every part/);
  assert.doesNotMatch(html, /No joint cards yet/);
});

test('an approval whose card file is gone is shown as blocking, with a way to withdraw it', () => {
  const data = { cards: [{ card: mechanical(), state: 'approved', hash: 'h' }], errors: [], approvals: {
    'hinge-pin': { hash: 'h', by: 'user', at: '2026-01-12T09:30:00Z', parts: ['hinge_pin', 'lid'] },
    'old-latch': { hash: 'x', by: 'user', at: '2026-01-12T09:30:00Z', parts: ['latch', 'lid'] },
  } };
  const html = renderCards(ok(data), { open: new Set(['hinge-pin']) });
  assert.match(html, /old-latch[\s\S]*still blocks latch and lid/);
  assert.match(html, /data-action="withdraw" data-id="old-latch"/);
  assert.match(html, /Approved by user/);
  const tile = summarise({ cards: ok(data), checks: ok({}), trials: ok({}) })[0];
  assert.equal(tile.tone, 'fail');
  assert.match(describeAction('withdraw', { orphan: { id: 'old-latch', parts: ['latch', 'lid'] } }).points.join(' '), /no longer blocks latch and lid/);
  assert.deepEqual(describeAction('withdraw', { entry: normaliseCard(data.cards[0]) }).body, { id: 'hinge-pin' });
});

test('a card is not approved unless the server said which version is on screen', () => {
  const html = renderCard(normaliseCard({ card: mechanical(), state: 'draft' }), { open: true });
  assert.match(html, /data-action="approve"[^>]*disabled/);
});

test('only a changed card or check file asks the person to look again', () => {
  assert.ok(isStale({ code: 'CARD_CHANGED' }));
  assert.ok(isStale(new Error('design/checks.json changed since it was shown; look at it again before locking')));
  assert.ok(!isStale(new Error('Card not found')));
});

test('plain cards without a stored state count as unapproved', () => {
  assert.equal(normaliseCard(mechanical()).state, 'draft');
  assert.equal(normaliseCard({ card: mechanical(), state: 'ok' }).state, 'draft');
});

test('a mechanical card shows locating, loads, fits and assembly', () => {
  const html = renderCard(normaliseCard({ card: mechanical(), state: 'draft' }), { open: true, index: 0, section: { status: 'ok', data: { a: { loops: square(5), open: 0 }, b: { loops: square(9), open: 0 } } } });
  assert.match(html, /movement in X and Z, rotation about Y/);
  assert.match(html, /35 N/);
  assert.match(html, /pin shank to bore wall/);
  assert.match(html, /0\.025 mm/);
  assert.match(html, /<ol[\s\S]*Align the bores[\s\S]*Push the pin/);
  assert.match(html, /data-action="approve"/);
});

test('an incomplete mechanical card says what is missing', () => {
  const html = renderCard(normaliseCard({ card: mechanical({ loads: [], fits: undefined }), state: 'draft' }), { open: true, index: 0 });
  assert.equal(html.match(/Not given/g).length, 2);
});

test('an approved card has no approve button, and a rejected one cannot be approved', () => {
  assert.doesNotMatch(renderCard(normaliseCard({ card: mechanical(), state: 'approved' }), { open: true, index: 0 }), /data-action="approve"/);
  const bad = renderCard(normaliseCard({ card: mechanical(), state: 'draft', errors: ['Fits are missing'] }), { open: true, index: 0 });
  assert.match(bad, /data-action="approve"[^>]*disabled/);
  assert.match(bad, /Fits are missing/);
});

test('the electrical pin map flags a pin over its rating and a missing rating', () => {
  const html = renderCard(normaliseCard({ card: electrical(), state: 'draft' }), { open: true, index: 0 });
  assert.match(html, /main_board J3/);
  assert.match(html, /<tr class="is-fail">(?:(?!<\/tr>)[\s\S])*GND(?:(?!<\/tr>)[\s\S])*Over rating/);
  assert.match(html, /<tr class="is-warn">(?:(?!<\/tr>)[\s\S])*TACH(?:(?!<\/tr>)[\s\S])*No rating/);
  assert.match(html, /12 V/);
  assert.match(html, /Pin 1 faces the board edge/);
});

test('the cross-section draws both parts in different styles and names them', () => {
  const html = renderSection({ status: 'ok', data: { a: { loops: square(5), open: 0 }, b: { loops: square(9), open: 2 } } }, { a: 'pin', b: 'lid', uid: 3 });
  assert.ok(has(html, 'section-a') && has(html, 'section-b'));
  assert.match(html, /pin/);
  assert.match(html, /2 open edges/);
  assert.match(html, /section-a" fill="url\(#section-fill-a-3\)"/);
  assert.match(html, /section-b" fill="url\(#section-fill-b-3\)"/);
  const angle = (key) => html.match(new RegExp(`id="section-fill-${key}-3"[^>]*rotate\\(([-\\d]+)\\)`))[1];
  assert.notEqual(angle('a'), angle('b'), 'hatching differs, not only colour');
});

test('an outline that does not close is drawn as a warning line and left open', () => {
  const html = renderSection({ status: 'ok', data: { a: { loops: square(5), open: 0, openChains: [] }, b: { loops: [], open: 1, openChains: [[[0, 0], [4, 0], [4, 4]]] } } }, { a: 'pin', b: 'lid', uid: 0 });
  const [line] = html.match(/<path class="section-open"[^>]*>/);
  assert.ok(!/Z"/.test(line), 'not closed');
  assert.match(line, /fill="none"/);
  assert.match(html, /1 open edge/);
  assert.doesNotMatch(html, /does not cut lid/);
  assert.match(html, /class="section-shape section-a"[^>]*fill-rule="evenodd"/);
});

test('a cross-section that is missing or misses a part says so', () => {
  assert.match(renderSection({ status: 'error', error: 'No mesh for lid' }, { a: 'pin', b: 'lid', uid: 0 }), /No mesh for lid/);
  assert.match(renderSection({ status: 'ok', data: { a: { loops: square(5) }, b: { loops: [] } } }, { a: 'pin', b: 'lid', uid: 0 }), /does not cut lid/);
  assert.doesNotMatch(renderSection({ status: 'ok', data: { a: { loops: [[[EVIL, 1], [2, 2], [3, 3]]] }, b: { loops: square(2) } } }, { a: 'pin', b: 'lid', uid: 0 }), /<img|NaN/);
});

test('a goal states the number to reach', () => {
  const trial = { goal: { metric: 'lid.massG', direction: 'down', minDelta: 8 }, baseline: { metrics: { 'lid.massG': { value: 120, unit: 'g' } } } };
  assert.equal(describeGoal(trial), 'Lower lid: mass by at least 8 g, from 120 g to 112 g or less');
  assert.equal(describeGoal({ goal: { metric: 'arm.stiffness', direction: 'up', minDelta: 2 }, baseline: { metrics: { 'arm.stiffness': { value: 10, unit: 'N/mm' } } } }),
    'Raise arm: stiffness by at least 2 N/mm, from 10 N/mm to 12 N/mm or more');
  assert.match(describeGoal({ goal: trial.goal }), /starting value is missing/);
});

test('accept is offered only when scored, locked and readable', () => {
  const trial = { id: 't1', status: 'open', score: { accept: true, reasons: [] } };
  const locked = { state: 'locked', differences: [] };
  assert.deepEqual(acceptBlockers(trial, { lockState: locked, errors: 0 }), []);
  assert.equal(acceptBlockers({ ...trial, score: null }, { lockState: locked, errors: 0 }).length, 1);
  assert.equal(acceptBlockers(trial, { lockState: { state: 'tampered' }, errors: 0 }).length, 1);
  assert.equal(acceptBlockers(trial, { lockState: undefined, errors: 0 }).length, 1);
  assert.equal(acceptBlockers(trial, { lockState: locked, errors: 1 }).length, 1);
  assert.deepEqual(acceptBlockers({ ...trial, score: { accept: false, reasons: ['Goal missed'] } }, { lockState: locked, errors: 0 }), ['Goal missed']);
  assert.equal(acceptBlockers({ ...trial, score: { accept: false } }, { lockState: locked, errors: 0 }).length, 1);
});

test('everything that keeps a trial from being accepted names what to do', () => {
  const trial = { id: 't1', status: 'open', headCommit: 'a', score: { accept: true, reasons: [], commit: 'a' } };
  const locked = { lockState: { state: 'locked' } };
  const cases = [
    [{ ...trial, score: null }, locked], [{ ...trial, score: { accept: false } }, locked], [{ ...trial, headCommit: 'b' }, locked], [{ ...trial, uncommitted: ['mesh/lid.stl'] }, locked],
    ...['none', 'pending', 'tampered', undefined].map((state) => [trial, { lockState: { state } }]), [trial, { ...locked, errors: 2 }],
  ];
  for (const [t, context] of cases) {
    const blockers = acceptBlockers(t, context);
    assert.equal(blockers.length, 1);
    assert.match(blockers[0], /\. (Commit|Press|Lock|Compare|Reload|Correct) /, blockers[0]);
  }
  assert.match(renderTrial({ ...trial, score: { accept: false, reasons: ['Goal missed'] } }, locked), /score again, or reject the trial/);
});

test('a trial that has to be built says only that', () => {
  const html = renderTrial({ id: 't1', status: 'open', build: { runs: ['make.py'], sha256: 'p' }, score: { accept: false, needsBuild: true, reasons: ['parts/out/a.stl is not in Git'], summary: { parts: {}, metrics: [{ name: 'a.massG', before: 1, after: null }] } } }, { lockState: { state: 'locked' } });
  assert.match(html, /Press Build in trial\. The score follows by itself/);
  assert.match(html, /data-action="build-trial"[^>]*/);
  assert.match(html, /parts\/out\/a\.stl is not in Git/);
  assert.doesNotMatch(html, /no longer possible|What it changes/);
});

test('a score of an older commit does not allow accept', () => {
  const trial = { id: 't1', status: 'open', headCommit: 'b'.repeat(40), score: { accept: true, reasons: [], commit: 'a'.repeat(40) } };
  assert.match(acceptBlockers(trial, { lockState: { state: 'locked' }, errors: 0 })[0], /changed after it was scored/);
});

test('refusal reasons use the same plain names as the rest of the panel', () => {
  const trial = { id: 't1', status: 'open', goal: { metric: 'lid.massG' }, score: { accept: false, reasons: [
    'Goal missed: lid.massG went from 120 to 117 g; it must go down by at least 8.',
    'Check gap passed before and is now skipped (no value).',
    'Joint card null blocks null: The approval file is damaged.',
    'Joint card hinge-pin blocks lid: Card is not approved.',
  ] } };
  const reasons = acceptBlockers(trial, { lockState: { state: 'locked' }, errors: 0, checks, titles: [['hinge-pin', 'Lid hinge pin']] });
  assert.match(reasons[3], /^Joint "Lid hinge pin" blocks lid:/);
  assert.match(reasons[0], /Goal missed: lid: mass went/);
  assert.match(reasons[1], /Check "lid: gap" passed before/);
  assert.match(reasons[2], /^The approval record blocks every part:/);
});

test('a trial lists what it must achieve and what may get worse', () => {
  const html = renderTrial({
    id: 't1', title: 'Lighter lid', status: 'open', branch: 'trial/t1',
    goal: { metric: 'lid.massG', direction: 'down', minDelta: 8 }, mayWorsen: ['lid.gapMm'],
    baseline: { metrics: { 'lid.massG': { value: 120, unit: 'g' } }, results: [{ id: 'mass', status: 'pass' }, { id: 'drc', status: 'fail' }] },
    score: { accept: false, reasons: ['Lid mass fell by 3 g, 8 g needed'] },
  }, { lockState: { state: 'locked' }, errors: 0 });
  assert.match(html, /112 g or less/);
  assert.match(html, /1 check that passed at the start passing, cause no new failures, and leave no check skipped/);
  assert.match(html, /lid: gap/);
  assert.match(html, /8 g needed/);
  assert.match(html, /data-action="accept"[^>]*disabled/);
});

test('findings wait for a decision, and confirmed ones become lessons', () => {
  const findings = [
    { id: 'f1', severity: 'fail', message: 'No room for the driver', status: 'open', role: 'manufacturing', partIds: ['lid'] },
    { id: 'f2', severity: 'warn', message: 'Heat path crosses the gasket', status: 'reproduced', role: 'physics', reason: 'Seen in the section' },
    { id: 'f3', severity: 'warn', message: 'Too shiny', status: 'dismissed', reason: 'Not a requirement' },
  ];
  const html = renderFindings(ok({ findings }));
  assert.equal(html.match(/>Confirm problem…</g).length, 1);
  assert.equal(html.match(/>Confirm after all…</g).length, 1, 'a dismissed finding can still turn out to be real');
  assert.match(html, /Not a requirement/);
  const lessons = renderLessons(ok({ findings }));
  assert.match(lessons, /Heat path crosses the gasket/);
  assert.match(lessons, /No check is linked to this yet/);
  assert.doesNotMatch(lessons, /Too shiny|No room/);
});

test('a damaged history log never leaves the limits looking safe', () => {
  const tile = summarise({ checks: ok({ checks, results: [], lockState: { state: 'locked' }, log: { ok: false, brokenAt: 2 } }) }).find((t) => t.key === 'limits');
  assert.equal(tile.tone, 'fail');
});

test('each confirmation states what will happen and what is sent', () => {
  const entry = normaliseCard({ card: mechanical(), state: 'draft', hash: 'abc' });
  const approve = describeAction('approve', { entry, section: { status: 'error' } });
  assert.deepEqual(approve.body, { id: 'hinge-pin', expectedHash: 'abc' });
  assert.match(approve.points.join(' '), /later edit to the card removes your approval/);
  assert.match(approve.points.join(' '), /without seeing it/);
  assert.doesNotMatch(describeAction('approve', { entry, section: { status: 'ok' } }).points.join(' '), /without seeing it/);

  const ahead = normaliseCard({ card: { ...mechanical(), planned: 'The rim gets wider' }, state: 'draft', hash: 'abc' });
  const rows = Array.from({ length: 7 }, (_, i) => ({ name: `Face ${i}`, status: 'planned', words: [`the card says ${i} mm`, 'the model has 9 mm'] }));
  const said = describeAction('approve', { entry: ahead, joint: { status: 'ok', data: { rows } } }).points.join(' ');
  assert.match(said, /The rim gets wider\. This lets 7 mismatches pass/);
  for (const r of rows) assert.ok(said.includes(`${r.name}, ${r.words.join(', ')}`), said);

  const lock = describeAction('lock', { checks: ok({ checks, lockState: { state: 'pending', differences: [{ id: 'mass', locked: checks[0], project: { ...checks[0], limit: 150 } }] } }) });
  assert.match(lock.items[0], /Looser: lid: mass, at most 120 g → at most 150 g/);
  const first = describeAction('lock', { checks: ok({ checks: [], projectChecks: checks, lockState: { state: 'none', projectSha256: 'f00d' } }) });
  assert.equal(first.items.length, 3);
  assert.deepEqual(first.body, { expectSha256: 'f00d' });

  const accept = describeAction('accept', { trial: { id: 't1', title: 'Lighter lid', branch: 'trial/t1' } });
  assert.match(accept.points.join(' '), /Merges Git branch trial\/t1/);
  assert.match(accept.points.join(' '), /cannot undo/);

  assert.equal(describeAction('dismiss-finding', { finding: { id: 'f' } }).reason, 'required');
  assert.deepEqual(describeAction('confirm-finding', { finding: { id: 'f' } }).body, { id: 'f', status: 'reproduced' });
});

const hoop = (over = {}) => mechanical({ id: 'hoop', title: 'Hoop on frame', a: { part: 'hoop' }, b: { part: 'frame' }, appliesTo: [{ a: 'hoop-left', b: 'frame-left', mirror: 'y' }], ...over });
const hoopEntry = (over = {}) => ({
  card: hoop(), state: 'draft', hash: 'h1', errors: [], missing: [],
  pairs: [{ a: 'hoop', b: 'frame', mirror: null, section: {} }, { a: 'hoop-left', b: 'frame-left', mirror: 'y', section: {} }], ...over,
});

test('a card for several pairs shows a section for each and names all of them before a decision', () => {
  const entry = normaliseCard(hoopEntry());
  const drawn = { status: 'ok', data: { a: { loops: square(2) }, b: { loops: square(1) } } };
  const html = renderCard(entry, { open: true, sections: [drawn, drawn] });
  assert.equal(html.match(/<svg role="img"/g).length, 2);
  assert.match(html, /hoop-left to frame-left[\s\S]*mirrored in Y/i);
  const approve = describeAction('approve', { entry, sections: [drawn, { status: 'error' }] });
  assert.deepEqual(approve.items, ['hoop to frame', 'hoop-left to frame-left, mirrored in Y']);
  assert.match(approve.points.join(' '), /all 2 pairs/);
  assert.match(approve.points.join(' '), /1 of 2 cross-sections/);
  const withdraw = describeAction('withdraw', { entry });
  assert.equal(withdraw.items.length, 2);
  assert.match(withdraw.points.join(' '), /hoop, frame, hoop-left and frame-left/);
});

test('a part that the model does not have is a fault on an approved card and a remark on a draft', () => {
  const missing = [{ part: 'frame-left', reason: 'not in the model' }];
  const draft = renderCard(normaliseCard(hoopEntry({ missing })), { open: true });
  assert.match(draft, /frame-left[^<]*is not in the model yet/);
  assert.ok(!has(draft.match(/<div class="design-note[^>]*>(?:(?!<\/div>).)*not in the model yet/)[0], 'is-fail'));
  const approved = renderCard(normaliseCard(hoopEntry({ missing, state: 'approved' })), { open: true });
  assert.match(approved, /is-fail[^>]*>[^/]*frame-left[\s\S]*Trials that change the other parts of this card cannot be accepted/);
  assert.match(describeAction('approve', { entry: normaliseCard(hoopEntry({ missing })) }).points.join(' '), /frame-left[\s\S]*not protected/);
});

test('an approval that cannot be proved needs a new decision', () => {
  const data = { cards: [{ card: mechanical(), state: 'unverified', hash: 'h' }], approvals: {}, approvalProblem: 'The approval file and the log disagree', disputed: [{ id: 'hinge-pin', parts: ['lid'] }, { id: 'gone', parts: ['latch'] }] };
  const html = renderCards(ok(data), { open: new Set(['hinge-pin']) });
  assert.match(html, /cannot be proved/);
  assert.match(html, /data-action="withdraw" data-id="hinge-pin"/);
  assert.match(html, /data-action="withdraw" data-id="gone"/);
  assert.match(html, /data-action="approve" data-id="hinge-pin"/);
  assert.equal(summarise({ cards: ok(data), checks: ok({}), trials: ok({}) })[0].tone, 'fail');
});

test('sixty cards: approval first, grouped by state, and narrowed by state and part', () => {
  const cards = Array.from({ length: 60 }, (_, i) => ({
    card: mechanical({ id: `c${i}`, title: `Joint ${i}`, a: { part: `part-${i % 7}` }, b: { part: `base-${i}` } }),
    state: i % 3 === 0 ? 'approved' : i % 10 === 1 ? 'changed' : 'draft', hash: 'h',
  }));
  const html = renderCards(ok({ cards, approvals: {} }));
  assert.equal(html.match(/<details class="design-card"/g).length, 60);
  assert.ok(html.indexOf('Changed since you approved') < html.indexOf('Needs your approval') && html.indexOf('data-card="c2"') < html.indexOf('data-card="c0"'));
  assert.ok(!html.includes('design-card-body'), 'a closed card has no body');
  const some = renderCards(ok({ cards, approvals: {} }), { filter: { state: 'approved', part: 'part-0' } });
  assert.deepEqual([...some.matchAll(/data-card="(c\d+)"/g)].map((m) => m[1]), ['c0', 'c21', 'c42']);
  assert.match(some, /3 of 60/);
  assert.match(some, /<option value="part-0" selected>/);
  assert.match(renderCards(ok({ cards, approvals: {} }), { filter: { state: 'unverified', part: '' } }), /No card matches/);
});

test('possible wrong mates are shown with what was not compared', () => {
  const mating = { status: 'fail', findings: [{ id: 'm', severity: 'fail', rule: 'mating.supply-ground', partIds: ['p'], message: 'Plug A fits socket B' }], skipped: [{ cardIds: ['fan-plug'], reason: '"fan-plug" has no connector' }], reason: 'x', notes: ['"heater" ends in terminals'] };
  const html = renderCards(ok({ cards: [{ card: electrical(), state: 'draft', hash: 'h' }], approvals: {}, mating }));
  for (const words of [/Plug A fits socket B/, /has no connector/, /ends in terminals/, /Must fix/]) assert.match(html, words);
  const quiet = renderCards(ok({ cards: [{ card: mechanical(), state: 'draft', hash: 'h' }], approvals: {}, mating: { status: 'skipped', findings: [], skipped: [{ cardIds: [], reason: 'There are no electrical cards' }], notes: [] } }));
  assert.doesNotMatch(quiet, /electrical cards/);
});

test('an interrupted log line is shown whole before it is kept', () => {
  const event = { seq: 4, type: 'card.approved', cardId: 'lid', by: 'someone', odd: '<b>' };
  const source = ok({ checks: [], lockState: { state: 'locked' }, log: { ok: false, brokenAt: 4, interrupted: { seq: 4, event, sha256: 'ab'.repeat(32) } } });
  assert.match(renderBanners({ checks: source }), /data-action="repair-log"/);
  const plan = describeAction('repair-log', { checks: source });
  assert.deepEqual(plan.body, { sha256: 'ab'.repeat(32) });
  assert.deepEqual(JSON.parse(plan.detail), event);
  assert.doesNotMatch(renderBanners({ checks: ok({ log: { ok: false, brokenAt: 2, interrupted: null } }) }), /repair-log/);
});

test('a trial can be built after its programs were named, and the outcome stays in view', () => {
  const trial = { id: 't', title: 'T', status: 'open', goal: {}, build: { kind: 'scripts', runs: ['parts/lid_part.py'] } };
  assert.match(renderTrial(trial, {}), /data-action="build-trial"/);
  assert.doesNotMatch(renderTrial({ ...trial, build: null }, {}), /build-trial/);
  assert.deepEqual(describeAction('build-trial', { trial }).items, ['parts/lid_part.py']);
  const html = renderTrial(trial, { notes: new Map([['t', { cls: 'is-fail', words: 'The build failed', output: 'line <1>' }]]) });
  assert.match(html, /The build failed[\s\S]*line &lt;1&gt;/);
});

test('the start form offers only measured goals and limits that can bound a loss', () => {
  const plan = describeStart({ metrics: { 'lid.massG': { value: 20, unit: 'g' }, 'lid.openEdges': { value: null, unit: 'count', reason: 'x' } }, checks });
  assert.match(plan.fields, /<option value="lid.massG"[^>]*>lid: mass \(now 20 g\)/);
  assert.doesNotMatch(plan.fields, /openEdges/);
  assert.match(plan.fields, /type="checkbox"[^>]*value="lid.gapMm"/);
  assert.equal(plan.url, '/api/design/trials');
  assert.doesNotMatch(plan.fields, /value="exists"/, 'no new part has a limit');
  const more = describeStart({ metrics: { 'lid.massG': { value: 20, unit: 'g' } }, checks: [...checks, { id: 'b', metric: 'bracket.massG', op: '<=', limit: 5, unit: 'g' }] });
  assert.match(more.fields, /value="exists">Make a new part/);
  assert.match(more.fields, /<optgroup[^>]* data-new><option value="bracket.massG">bracket \(not there yet\)/);
});

test('every project string is escaped', () => {
  const card = mechanical({ id: EVIL, title: EVIL, a: { part: EVIL, ref: EVIL }, locating: [{ feature: EVIL, constrains: [EVIL] }], loads: [{ name: EVIL, value: EVIL, unit: EVIL, path: EVIL }], fits: [{ feature: EVIL, nominalMm: EVIL, aTolMm: [EVIL, 0], bTolMm: [0, 0], hole: EVIL }], shared: [{ name: EVIL, value: EVIL, unit: EVIL, owner: EVIL }], assembly: [EVIL] });
  const plug = electrical({ title: EVIL, orientation: EVIL, voltageV: EVIL, pins: [{ aPin: EVIL, bPin: EVIL, net: EVIL, currentA: EVIL, ratedA: EVIL }] });
  const evilCheck = { id: EVIL, metric: EVIL, op: EVIL, limit: EVIL, unit: EVIL, why: EVIL };
  const finding = { id: EVIL, severity: EVIL, message: EVIL, status: EVIL, role: EVIL, partIds: [EVIL], unit: EVIL, reason: EVIL, proposedCheck: evilCheck };
  const checkData = ok({ checks: [evilCheck], results: [{ id: EVIL, status: 'fail', value: EVIL, limit: EVIL, reason: EVIL }], lockState: { state: 'pending', differences: [{ id: EVIL, locked: evilCheck, project: { ...evilCheck, limit: 2 } }, EVIL] }, lock: { by: EVIL, at: EVIL }, errors: [{ file: EVIL, message: EVIL }], log: { ok: false, brokenAt: EVIL } });
  const trial = { id: EVIL, title: EVIL, status: EVIL, branch: EVIL, goal: { metric: EVIL, direction: EVIL, minDelta: EVIL }, mayWorsen: [EVIL], baseline: { metrics: { [EVIL]: { value: 1, unit: EVIL } }, results: [] }, score: { accept: false, reasons: [EVIL] }, reason: EVIL };
  const html = [
    renderCard(normaliseCard({ card, state: EVIL, errors: [EVIL], approvedBy: EVIL }), { open: true, index: 0, section: { status: 'error', error: EVIL } }),
    renderCard(normaliseCard({ card: plug, state: 'approved', approvedBy: EVIL, approvedAt: EVIL }), { open: true, index: 1 }),
    renderSection({ status: 'ok', data: { a: { loops: square(1), reason: EVIL }, b: { loops: [], reason: EVIL } } }, { a: EVIL, b: EVIL, uid: 1 }),
    renderCards(ok({ cards: [], errors: [{ file: EVIL, message: EVIL, parts: [EVIL] }], approvals: { [EVIL]: { by: EVIL, at: EVIL, parts: [EVIL] } } })),
    renderChecks(checkData), renderBanners({ checks: checkData, cards: { data: null, error: EVIL } }),
    renderTrial(trial, { lockState: { state: EVIL }, errors: 0 }),
    renderCards(ok({ cards: [hoopEntry({ card: hoop({ id: EVIL, title: EVIL }), pairs: [{ a: EVIL, b: EVIL, mirror: EVIL }, { a: EVIL, b: EVIL, mirror: EVIL }], missing: [{ part: EVIL, reason: EVIL }] })], approvals: {}, approvalProblem: EVIL, disputed: [{ id: EVIL, parts: [EVIL] }], mating: { status: 'fail', findings: [finding], skipped: [{ reason: EVIL }], notes: [EVIL] } }), { open: new Set([EVIL]), filter: { state: '', part: EVIL } }),
    describeStart({ metrics: { [EVIL]: { value: 1, unit: EVIL } }, checks: [evilCheck] }).fields,
    renderFindings(ok({ findings: [finding, { ...finding, status: 'dismissed' }] })),
    renderLessons(ok({ findings: [{ ...finding, status: 'reproduced' }] })),
    JSON.stringify(summarise({ cards: { error: 'x' }, checks: { error: 'x' }, trials: { error: 'x' } })),
  ].join('\n');
  assert.ok(!html.includes('<img'));
  assert.ok(!/undefined|\[object|NaN/.test(html), html.match(/.{40}(undefined|\[object|NaN).{20}/)?.[0]);
});

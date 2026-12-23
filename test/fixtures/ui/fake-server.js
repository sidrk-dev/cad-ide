// In-memory stand-in for the design routes, with invented data. Posts change the data the way the
// real routes are planned to, so approve, lock, accept and dismiss can be tried by hand.

const circle = (r, cx = 0, cy = 0, n = 48) => Array.from({ length: n }, (_, i) => {
  const t = (i / n) * Math.PI * 2;
  return [cx + r * Math.cos(t), cy + r * Math.sin(t)];
});
const box = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
const clone = (v) => JSON.parse(JSON.stringify(v));

const CARDS = [
  {
    schema: 1, id: 'hinge-pin', kind: 'mechanical', title: 'Lid hinge pin',
    a: { part: 'hinge_pin' }, b: { part: 'lid_bracket' },
    section: { origin: [0, 0, 20], normal: [0, 1, 0] },
    locating: [
      { feature: 'Pin shank in reamed bore', constrains: ['x', 'z', 'rx', 'rz'] },
      { feature: 'Pin head on the outer face', constrains: ['y'] },
    ],
    loads: [
      { name: 'Lid weight', value: 35, unit: 'N', path: 'bore wall to pin shank to frame ears' },
      { name: 'Slam load', value: 180, unit: 'N', path: 'pin head to outer face' },
    ],
    fits: [
      { feature: 'Pin in bracket bore', nominalMm: 10, aTolMm: [-0.01, 0], bTolMm: [0, 0.015] },
      { feature: 'Bushing on pin', nominalMm: 14, aTolMm: [0, 0.018], bTolMm: [0.018, 0.029], hole: 'a' },
      { feature: 'Clip in groove', nominalMm: 1.2, aTolMm: [-0.02, 0.08], bTolMm: [-0.06, 0], hole: 'a' },
    ],
    shared: [
      { name: 'Bore diameter', value: 10, unit: 'mm', owner: 'b' },
      { name: 'Grip length', value: 24, unit: 'mm', owner: 'a' },
    ],
    assembly: ['Press the bushings into the frame ears', 'Line up the lid bracket between the ears', 'Slide the pin in from the left until its head touches', 'Snap the clip into the groove'],
  },
  {
    schema: 1, id: 'fan-plug', kind: 'electrical', title: 'Fan power plug',
    a: { part: 'main_board', ref: 'J3' }, b: { part: 'fan_board', ref: 'J1' },
    pins: [
      { aPin: '1', bPin: '4', net: 'FAN_24V', currentA: 1.6, ratedA: 3 },
      { aPin: '2', bPin: '3', net: 'GND', currentA: 3.4, ratedA: 3 },
      { aPin: '3', bPin: '2', net: 'TACH', currentA: 0.01, ratedA: 3 },
      { aPin: '4', bPin: '1', net: 'PWM', currentA: 0.02 },
    ],
    voltageV: 24, orientation: 'Pin 1 faces the board edge on both sides',
    shared: [{ name: 'Stack height', value: 8, unit: 'mm', owner: 'a' }],
  },
  {
    schema: 1, id: 'foot-screw', kind: 'mechanical', title: 'Rubber foot screw',
    a: { part: 'foot' }, b: { part: 'base_plate' },
    section: { origin: [0, 0, 0], normal: [1, 0, 0] },
    locating: [{ feature: 'Shoulder in clearance hole', constrains: ['x', 'y'] }],
    loads: [{ name: 'Machine weight', value: 60, unit: 'N', path: 'plate to shoulder to foot' }],
    fits: [{ feature: 'Shoulder in hole', nominalMm: 6, aTolMm: [-0.1, 0], bTolMm: [0.1, 0.3] }],
    assembly: ['Push the foot through the plate', 'Drive the screw from above'],
  },
];

const SECTIONS = {
  'hinge-pin': {
    a: { loops: [circle(4.99)], open: 0, openChains: [] },
    b: { loops: [[[-90, -12], [14, -12], [14, 12], [-60, 12], [-60, 60], [-90, 60]], circle(5.01)], open: 0, openChains: [] },
  },
  'foot-screw': {
    a: { loops: [[[-9, -8], [9, -8], [9, 0], [2.97, 0], [2.97, 4], [-2.97, 4], [-2.97, 0], [-9, 0]]], open: 0, openChains: [] },
    b: { loops: [box(-14, 0, -3.1, 4)], open: 1, openChains: [[[14, 4], [3.1, 4], [3.1, 0], [14, 0]]] },
  },
};

const CHECKS = [
  { id: 'mass', metric: 'lid_bracket.massG', op: '<=', limit: 120, unit: 'g', why: 'The lid springs are sized for this mass' },
  { id: 'gap', metric: 'lid_bracket.frameGapMm', op: '>=', limit: 0.5, unit: 'mm', why: 'Paint and dust need room' },
  { id: 'stiff', metric: 'lid_bracket.stiffness', op: '>=', limit: 40, unit: 'N/mm', why: 'The lid must not rattle' },
  { id: 'drc', metric: 'board.main.drcErrors', op: '==', limit: 0, unit: 'count', why: 'The board house refuses boards with rule errors' },
  { id: 'rules', metric: 'board.main.rulesSha256', op: '==', limit: '3f9a51c2'.repeat(8), unit: 'sha256', why: 'Rules must not be relaxed to hide errors' },
  { id: 'fan-drc', metric: 'board.fan.drcErrors', op: '==', limit: 0, unit: 'count', why: 'The board house refuses boards with rule errors' },
  { id: 'temp', metric: 'fan_board.hotspotC', op: '<', limit: 85, unit: '°C', why: 'The capacitors are rated to 85 °C' },
];

const RESULTS = [
  { id: 'mass', status: 'pass', value: 117.2, limit: 120, reason: null },
  { id: 'gap', status: 'pass', value: 0.8, limit: 0.5, reason: null },
  { id: 'stiff', status: 'skipped', value: null, limit: 40, reason: 'The bending test has not been run on this version' },
  { id: 'drc', status: 'fail', value: 2, limit: 0, reason: null },
  { id: 'rules', status: 'pass', value: '3f9a51c2'.repeat(8), limit: '3f9a51c2'.repeat(8), reason: null },
  { id: 'fan-drc', status: 'pass', value: 0, limit: 0, reason: 'No check fixes board.fan.rulesSha256, so this count can also drop when rules are relaxed' },
  { id: 'temp', status: 'pass', value: 61, limit: 85, reason: null },
];

const HEAD = 'a'.repeat(40);
const TRIALS = [
  {
    id: 'thin-web', title: 'Thinner web on the lid bracket', status: 'open', branch: 'trial/thin-web', baseBranch: 'main', headCommit: HEAD,
    goal: { metric: 'lid_bracket.massG', direction: 'down', minDelta: 8 }, mayWorsen: ['lid_bracket.stiffness'],
    baseline: { metrics: { 'lid_bracket.massG': { value: 117.2, unit: 'g', source: 'model' } }, results: RESULTS },
    latest: { metrics: { 'lid_bracket.massG': { value: 111.9, unit: 'g', source: 'model' } } },
    uncommitted: ['parts/lid_bracket.py'], warnings: [],
    score: { accept: false, commit: HEAD, reasons: [
      'Goal missed: lid_bracket.massG went from 117.2 to 111.9 g; it must go down by at least 8.',
      'Joint card hinge-pin blocks lid_bracket: Card changed after it was approved and is not approved now.',
    ] },
  },
  {
    id: 'one-screw', title: 'One screw per foot instead of two', status: 'open', branch: 'trial/one-screw', baseBranch: 'main', headCommit: HEAD,
    goal: { metric: 'base_plate.screwCount', direction: 'down', minDelta: 4 }, mayWorsen: [],
    baseline: { metrics: { 'base_plate.screwCount': { value: 8, unit: '', source: 'model' } }, results: RESULTS },
    uncommitted: [], warnings: [],
  },
  {
    id: 'print-foot', title: 'Printed foot', status: 'rejected', branch: 'trial/print-foot', reason: 'The foot creeps under load',
    goal: { metric: 'foot.massG', direction: 'down', minDelta: 3 }, mayWorsen: [],
    baseline: { metrics: { 'foot.massG': { value: 12, unit: 'g', source: 'model' } }, results: [] },
  },
];

const FINDINGS = [
  { id: 'f1', severity: 'fail', role: 'manufacturing', status: 'open', rule: 'tool-access', partIds: ['lid_bracket'], message: 'A driver cannot reach the lower screw once the lid is on', measured: 9, limit: 14, unit: 'mm', at: null },
  { id: 'f2', severity: 'warn', role: 'physics', status: 'open', rule: 'heat-path', partIds: ['fan_board', 'base_plate'], message: 'The only heat path from the fan board crosses the rubber foot', measured: null, limit: null, unit: null, at: null },
  { id: 'f3', severity: 'fail', role: 'physics', status: 'reproduced', rule: 'fit', partIds: ['hinge_pin'], message: 'The clip groove can close up at the tolerance limit', measured: -0.02, limit: 0, unit: 'mm', at: null, reason: 'Worked through by hand from the card' },
  { id: 'f4', severity: 'warn', role: 'manufacturing', status: 'reproduced', rule: 'burr', partIds: ['lid_bracket'], message: 'Bracket arrives with a burr on the bore', measured: null, limit: null, unit: null, at: null, reason: 'Seen on the first part', proposedCheck: { id: 'burr', metric: 'lid_bracket.boreChamferMm', op: '>=', limit: 0.3, unit: 'mm', why: 'Removes the burr' } },
  { id: 'f5', severity: 'info', role: 'physics', status: 'dismissed', rule: 'feel', partIds: ['foot'], message: 'Foot could be softer', measured: null, limit: null, unit: null, at: null, reason: 'Not a requirement' },
];

const SHEETS = {
  cable_tray: {
    sheet: {
      schema: 1, name: 'cable_tray', material: '5052-H32', thicknessMm: 2.286, bendRadiusMm: 0.8128, kFactor: 0.37,
      flat: {
        widthMm: 220, heightMm: 92.4,
        outline: [[0, 0], [220, 0], [220, 92.4], [150, 92.4], [150, 74], [70, 74], [70, 92.4], [0, 92.4]],
        cutouts: [[[90, 36], [130, 36], [130, 52], [90, 52]]],
        holes: [
          { id: 'h1', x: 18, y: 25.5, diaMm: 4.2 }, { id: 'h2', x: 202, y: 40, diaMm: 4.2 },
          { id: 'h3', x: 18, y: 58, diaMm: 4.2 }, { id: 'h4', x: 202, y: 58, diaMm: 4.2 }, { id: 'h5', x: 110, y: 10, diaMm: 8 },
        ],
        bends: [
          { id: 'b1', line: [[0, 20], [220, 20]], angleDeg: 90, insideRadiusMm: 0.8128, up: true },
          { id: 'b2', line: [[0, 74], [70, 74]], angleDeg: 90, insideRadiusMm: 0.8128, up: true },
          { id: 'b3', line: [[150, 74], [220, 74]], angleDeg: 45, insideRadiusMm: 0.8128, up: false },
        ],
        flanges: [{ id: 'fl1', lengthMm: 18, bendId: 'b1' }, { id: 'fl2', lengthMm: 16.4, bendId: 'b2' }, { id: 'fl3', lengthMm: 16.4, bendId: 'b3' }],
      },
      dxfFile: 'cable_tray.dxf', stepFile: 'cable_tray.step', source: 'cable_tray.py',
    },
    status: 'fail',
    findings: [
      { id: 's1', severity: 'fail', rule: 'hole-near-bend', partIds: ['cable_tray'], message: 'Hole edge is too close to a bend and will stretch', measured: 3.4, limit: 5.99, unit: 'mm', at: [18, 25.5] },
      { id: 's2', severity: 'warn', rule: 'corner-relief', partIds: ['cable_tray'], message: 'Inside corner sits on a bend line and has no relief cut', measured: null, limit: null, unit: 'mm', at: [70, 74] },
      { id: 's3', severity: 'info', rule: 'grain', partIds: ['cable_tray'], message: 'Grain direction is not stated', measured: null, limit: null, unit: '', at: null },
    ],
    shop: { id: 'example-shop', source: 'Example shop bend table', readOn: '2026-01-15' },
  },
  long_channel: {
    sheet: {
      schema: 1, name: 'long_channel', material: '5052-H32', thicknessMm: 2.286, bendRadiusMm: 0.8128, kFactor: 0.37,
      flat: {
        widthMm: 84.3655, heightMm: 429, outline: box(0, 0, 84.3655, 429), cutouts: [], holes: [{ id: 'h', x: 42, y: 40, diaMm: 6 }],
        bends: [{ id: 'b1', line: [[10.8, 0], [10.8, 429]], angleDeg: 90, insideRadiusMm: 0.8128, up: true }, { id: 'b2', line: [[66, 0], [66, 429]], angleDeg: 90, insideRadiusMm: 0.8128, up: true }],
        flanges: [],
      },
    },
    status: 'skipped', reason: 'The shop table has no row for this material and thickness', findings: [],
  },
  fused_box: { sheet: { schema: 1, name: 'fused_box', unfoldable: false, reason: 'Two walls meet at a sharp inside corner, so there is no bend to open' } },
};

/** scene: normal, clean, tampered, broken, stale (a card changes under the reader), empty or down. */
export function createFakeServer(scene = 'normal') {
  const approval = (card) => ({ hash: `${card.id}-1`, by: 'user', at: '2026-01-12T09:30:00Z', parts: [card.a.part, card.b.part] });
  const db = {
    cards: clone(CARDS).map((card, i) => ({ card, state: ['changed', 'draft', 'approved'][i], hash: `${card.id}-1`, errors: i === 1 ? ['Pin 2 carries 3.4 A on a pin rated 3 A'] : [] })),
    cardErrors: [],
    approvals: { 'foot-screw': approval(CARDS[2]) },
    checks: clone(CHECKS),
    projectChecks: [{ ...CHECKS[0], limit: 150 }, { ...CHECKS[1], limit: 0.6 }, ...CHECKS.slice(2, 6)],
    results: clone(RESULTS),
    lockState: {
      state: 'pending', reason: null, projectError: null, projectSha256: 'f00d', lockedBy: 'user', lockedAt: '2026-01-12T09:40:00Z', sha256: 'b7e04d19'.repeat(8), warnings: [],
      differences: [
        { id: 'mass', change: 'changed', fields: { limit: { locked: 120, project: 150 } } },
        { id: 'gap', change: 'changed', fields: { limit: { locked: 0.5, project: 0.6 } } },
        { id: 'temp', change: 'removed', locked: CHECKS[6] },
      ],
    },
    log: { ok: true, brokenAt: null },
    trials: clone(TRIALS),
    findings: clone(FINDINGS),
  };
  if (scene === 'clean') {
    for (const entry of db.cards) {
      Object.assign(entry, { state: 'approved', errors: [] });
      db.approvals[entry.card.id] = approval(entry.card);
    }
    db.results.forEach((r) => { r.status = 'pass'; r.value ??= 44; if (r.id === 'drc') r.value = 0; });
    Object.assign(db.lockState, { state: 'locked', differences: [] });
  }
  if (scene === 'tampered') {
    Object.assign(db.lockState, { state: 'tampered', differences: [], reason: 'The locked copy does not match the log', lockedBy: undefined, lockedAt: undefined, sha256: undefined });
    db.log = { ok: false, brokenAt: 7 };
    db.results.forEach((r) => Object.assign(r, { status: 'skipped', value: null, reason: 'The locked copy does not match the log; lock the checks again' }));
  }
  if (scene === 'broken') {
    db.cardErrors = [
      { cardId: 'motor-mount', file: 'design/cards/motor-mount.json', message: 'not valid JSON: Unexpected end of input', parts: null },
      { cardId: 'lid-latch', file: 'design/cards/lid-latch.json', message: 'fits must be a non-empty list', parts: ['latch', 'lid_bracket'] },
    ];
    db.approvals['old-handle'] = { hash: 'x', by: 'user', at: '2026-01-10T12:00:00Z', parts: ['handle', 'lid_bracket'] };
    Object.assign(db.lockState, { projectError: 'design/checks.json: Unexpected token } in JSON at line 4', differences: [{ id: null, change: 'unreadable', message: 'design/checks.json: Unexpected token }' }] });
  }
  if (scene === 'empty') {
    Object.assign(db, { cards: [], approvals: {}, checks: [], projectChecks: [], results: [], trials: [], findings: [] });
    db.lockState = { state: 'none', differences: [], projectError: null, projectSha256: null };
  }

  const posts = [];
  const wait = () => new Promise((resolve) => { setTimeout(resolve, 80); });

  async function fetchJson(url) {
    await wait();
    if (scene === 'down') throw new Error('The IDE server is not answering');
    const { pathname, searchParams } = new URL(url, 'http://fixture.test');
    if (pathname === '/api/design/cards') return clone({ cards: db.cards, errors: db.cardErrors, approvals: db.approvals });
    if (pathname === '/api/design/checks') return clone({ checks: db.checks, projectChecks: db.projectChecks, results: db.results, lockState: db.lockState, log: db.log });
    if (pathname === '/api/design/trials') return clone({ trials: db.trials, errors: [] });
    if (pathname === '/api/design/findings') return clone({ findings: db.findings, ok: db.log.ok, brokenAt: db.log.brokenAt });
    if (pathname === '/api/design/section') {
      const section = SECTIONS[searchParams.get('card')];
      if (!section) throw new Error('One of the parts has no model file');
      return clone(section);
    }
    if (pathname === '/api/sheet') {
      const sheet = SHEETS[searchParams.get('part')];
      if (!sheet) throw new Error('This part has no flat pattern');
      return clone(sheet);
    }
    throw new Error(`Unknown route ${pathname}`);
  }

  async function postJson(url, body) {
    posts.push([url, clone(body)]);
    await wait();
    const entry = db.cards.find((c) => c.card.id === body.id);
    const trial = db.trials.find((t) => t.id === body.id);
    if (url === '/api/design/cards/approve') {
      if (scene === 'stale' && entry.hash.endsWith('-1')) {
        entry.hash = `${body.id}-2`;
        entry.card.title += ', longer pin';
      }
      if (body.expectedHash !== entry.hash) throw Object.assign(new Error(`Card "${body.id}" changed since it was shown; look at it again`), { code: 'CARD_CHANGED' });
      entry.state = 'approved';
      db.approvals[body.id] = { ...approval(entry.card), hash: entry.hash, at: '2026-01-15T10:00:00Z' };
      return { id: body.id, ...db.approvals[body.id] };
    }
    if (url === '/api/design/cards/withdraw') {
      delete db.approvals[body.id];
      if (entry) entry.state = 'draft';
      return { id: body.id, state: 'draft' };
    }
    if (url === '/api/design/checks/lock') {
      if (scene === 'stale' && db.lockState.projectSha256 === 'f00d') {
        db.lockState.projectSha256 = 'beef';
        db.projectChecks[0].limit = 170;
        db.lockState.differences[0].fields.limit.project = 170;
      }
      if (body.expectSha256 !== db.lockState.projectSha256) throw new Error('design/checks.json changed since it was shown; look at it again before locking');
      db.checks = clone(db.projectChecks);
      db.results = db.checks.map((c) => ({ ...(db.results.find((r) => r.id === c.id)), limit: c.limit }));
      Object.assign(db.lockState, { state: 'locked', differences: [], lockedBy: 'user', lockedAt: '2026-01-15T10:00:00Z' });
      return { ok: true };
    }
    if (url === '/api/design/trials/score') {
      const lockOk = db.lockState.state === 'locked';
      return { accept: lockOk, reasons: lockOk ? [] : [`The check lock is "${db.lockState.state}", not "locked".`], trialId: body.id, commit: HEAD };
    }
    if (url === '/api/design/trials/accept') {
      if (db.lockState.state !== 'locked') throw new Error('The limits are not locked');
      return Object.assign(trial, { status: 'accepted' });
    }
    if (url === '/api/design/trials/reject') {
      Object.assign(trial, { status: 'rejected', reason: body.reason });
      return { ...trial, worktree: { removed: false, reason: 'The folder holds files that are not in the branch: notes.txt' } };
    }
    if (url === '/api/design/findings/resolve') {
      return Object.assign(db.findings.find((f) => f.id === body.id), { status: body.status, reason: body.reason });
    }
    if (url === '/api/design/reviews/packet') {
      return { brief: `# ${body.role} review\n\nJudge the lid and its hinge. Report what would fail.`, files: [{ path: 'design/cards/hinge-pin.json' }, { path: 'parts/lid_bracket.step', sizeBytes: 48213 }], results: db.results };
    }
    throw new Error(`Unknown route ${url}`);
  }

  return { fetchJson, postJson, posts, db };
}

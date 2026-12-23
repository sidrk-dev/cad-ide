// Which bore may take which board screw, and what may stand in the volume of a board.
import test from 'node:test';
import assert from 'node:assert/strict';
import { kicadSpecToBoard, parseKicadPcbOutlineAndHoles, verifyEcadMcad } from '../lib/ecad-mcad.mjs';
import { buildTriangleBvh, makeKeepoutCheck } from '../lib/geometry-verify.mjs';

const hole = (id, xMm, yMm, diameterMm = 3.2) => ({ id, xMm, yMm, diameterMm });
const board = (extra = {}) => ({
  boards: [{ id: 'p', name: 'P', sizeMm: [60, 40, 1.6], originMm: [0, 0, 20], mountingHoles: [hole('H1', -25, -15)], ...extra }],
});
const bore = (x, y, z, diameterMm = 2.5, depthMm = 10) => ({ xyzMm: [x, y, z], axis: [0, 0, 1], diameterMm, depthMm });

test('a bore far from the board along its normal does not take its screw', () => {
  const far = verifyEcadMcad(board(), { floor: [bore(-25, -15, -900)] });
  assert.equal(far.ok, false);
  assert.match(far.findings[0].message, /floor.* lines up but is 914\.2 mm away/); // 920 - 0.8 - 5
  assert.equal(verifyEcadMcad(board(), { floor: [bore(-25, -15, 5)] }).ok, true, 'on 9 mm standoffs');
  assert.equal(verifyEcadMcad(board(), { floor: [bore(-25, -15, -400, 2.5, 800)] }).ok, true, 'a deep bore that ends near the board');
  // The same board on its side: the normal is now Y.
  const side = board({ originMm: [0, 20, 0], rpyRad: [Math.PI / 2, 0, 0] });
  const sideBore = (y) => ({ wall: [{ xyzMm: [-25, y, -15], axis: [0, 1, 0], diameterMm: 2.5, depthMm: 10 }] });
  assert.equal(verifyEcadMcad(side, sideBore(35)).ok, true);
  assert.equal(verifyEcadMcad(side, sideBore(900)).ok, false);
});

test('a board without a 3D position gets a warning instead of a height check', () => {
  const res = verifyEcadMcad(board({ originMm: undefined }), { floor: [bore(-25, -15, -900)] });
  assert.equal(res.ok, true);
  assert.match(res.findings.find((f) => f.kind === 'board_placement').message, /no 3D position/);
});

test('without bore data the holes are not checked, which is a warning and not a pass of each hole', () => {
  const res = verifyEcadMcad(board(), {}, null, { boresKnown: false });
  assert.deepEqual(res.holeChecks, []);
  assert.deepEqual(res.findings.map((f) => [f.kind, f.severity]), [['holes_not_checked', 'warn']]);
  assert.equal(verifyEcadMcad(board(), {}).ok, false, 'with bore data a missing bore fails');
});

test('a bore far larger than the hole does not hold its screw, an insert bore does', () => {
  const big = verifyEcadMcad(board(), { frame: [bore(-25, -15, 10, 40)] });
  assert.equal(big.ok, false);
  assert.match(big.findings[0].message, /far too large \(Ø40 mm for a Ø3\.2 mm hole\)/);
  assert.equal(verifyEcadMcad(board(), { frame: [bore(-25, -15, 10, 4.5)] }).ok, true);
});

test('a misplaced hole is blamed itself, and stacked boards may share screws', () => {
  const holes = [hole('BAD', 0, 0), hole('GOOD', 10, 0)];
  const res = verifyEcadMcad(board({ mountingHoles: holes }), { c: [bore(10, 0, 10), bore(-20, 0, 10)] });
  assert.deepEqual(res.holeChecks.map((h) => [h.holeId, h.pass]), [['BAD', false], ['GOOD', true]]);
  const stack = board();
  stack.boards.push({ ...stack.boards[0], id: 'q', originMm: [0, 0, 32] });
  assert.equal(verifyEcadMcad(stack, { c: [bore(-25, -15, 10)] }).ok, true);
});

test('locating pegs of connectors are not mounting holes', () => {
  const pcb = `(kicad_pcb (general (thickness 1.6))
    (gr_rect (start 0 0) (end 50 30) (layer "Edge.Cuts"))
    (footprint "Connector:USB" (at 20 10) (property "Reference" "J1")
      (pad "" np_thru_hole circle (at -3 0) (size 0.7 0.7) (drill 0.7))
      (pad "1" smd rect (at 0 0) (size 1 1)))
    (footprint "Mine:Screw" (at 5 5) (property "Reference" "X1")
      (pad "" np_thru_hole circle (at 0 0) (size 3.2 3.2) (drill 3.2))))`;
  const b = kicadSpecToBoard(parseKicadPcbOutlineAndHoles(pcb), 'usb', { originMm: [100, 0, 20], rpyRad: null });
  assert.deepEqual(b.mountingHoles.map((h) => h.reference), ['X1']);
  assert.equal(verifyEcadMcad(b, { c: [bore(105, -5, 10)] }).ok, true, 'placed by originMm');
});

function box(name, [x0, y0, z0], [x1, y1, z1], extra = {}) {
  const v = [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]];
  const f = [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [2, 3, 7], [2, 7, 6], [0, 4, 7], [0, 7, 3], [1, 2, 6], [1, 6, 5]];
  return { name, bvh: buildTriangleBvh(new Float32Array(f.flatMap((t) => t.flatMap((i) => v[i])))), ...extra };
}
const check = (parts, extra = {}) => {
  const res = verifyEcadMcad(board({ topHeightMm: 10, ...extra }), { c: [bore(-25, -15, 10)] }, makeKeepoutCheck(parts));
  return { fails: res.findings.filter((f) => f.severity === 'fail').map((f) => f.message), notes: res.findings.filter((f) => f.kind === 'keepout_note').map((f) => f.message) };
};

test('parts inside the component envelope of a board fail', () => {
  // Envelope: x ±30, y ±20, z 19.2 to 30.8
  assert.deepEqual(check([box('Lid', [-40, -30, 30], [40, 30, 35])]).fails, ['P top component envelope interferes with Lid']);
  assert.deepEqual(check([box('Lid', [-40, -30, 30.8], [40, 30, 35])]).fails, [], 'a lid that touches');
  assert.deepEqual(check([box('Block', [-100, -100, -100], [100, 100, 100])]).fails.length, 2, 'board buried in a solid');
  // Turned by 45 degrees the board leaves the corners of its world bounding box free.
  const post = box('Post', [30, 30, 0], [33, 33, 60]);
  assert.deepEqual(check([post], { rpyRad: [0, 0, Math.PI / 4], mountingHoles: [] }).fails, []);
});

test('screws, the board model and its components do not fail the envelope', () => {
  const screw = box('Screw', [-27.5, -17.5, 5], [-22.5, -12.5, 24]); // 5 mm square on H1
  assert.deepEqual(check([screw]).fails, []);
  assert.equal(check([box('Bracket', [-27.5, -17.5, 5], [-10, -12.5, 24])]).fails.length, 2, 'leaves the screw column');
  assert.deepEqual(check([box('Board CAD', [-30, -20, 19.2], [30, 20, 26], { process: 'pcb' })]), { fails: [], notes: [] });
  const cap = check([box('Capacitor', [0, 0, 20.8], [8, 8, 28])]);
  assert.deepEqual(cap.fails, []);
  assert.match(cap.notes[0], /Capacitor lies wholly inside .* taken as part of it/);
});

test('unplug corridors and thermal pad gaps are checked against the parts', () => {
  const connectors = [{ id: 'J1', name: 'Power', xyzMm: [30, 0, 4], unplugAxis: [1, 0, 0], unplugClearanceMm: 20, sizeMm: [4, 8, 6] }];
  const wall = (x) => [box('Wall', [x, -30, 0], [x + 3, 30, 60])];
  assert.deepEqual(check(wall(45), { connectors }).fails, ['Power unplug corridor interferes with Wall']);
  assert.deepEqual(check(wall(53), { connectors }).fails, []);

  const thermalPads = [{ id: 'T', name: 'Pad', xyzMm: [0, 0, -1.3], sizeMm: [10, 10, 1], targetPart: 'Sink', maxGapMm: 0.2 }]; // down to z = 18.2
  const sink = (top) => [box('Sink', [-20, -10, 5], [20, 10, top])];
  assert.deepEqual(check(sink(18.2), { thermalPads }).fails, []);
  assert.deepEqual(check(sink(17.7), { thermalPads }).fails, ['Thermal pad Pad gap 0.50 mm exceeds maxGapMm 0.20 mm']);
  assert.match(check([], { thermalPads }).notes[0], /target part Sink is not in the model/);
});

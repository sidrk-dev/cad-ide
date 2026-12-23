// Missing data is not a pass: every check says what it could not look at, and how many items it did.
import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyEcadMcad } from '../lib/ecad-mcad.mjs';
import { evaluateGates } from '../lib/gates.mjs';
import { buildTriangleBvh, verifyStaticCollisions } from '../lib/geometry-verify.mjs';
import { evaluateHarnesses } from '../lib/harness.mjs';
import {
  computeCenterOfMassAndStability, computeGravityTorques, normalizeRobotTree, parseUrdf,
} from '../lib/robot-kinematics.mjs';
import { formatTorqueBar } from '../public/robot-panel.js';

const joint = (id, parent, child, extra = {}) => ({
  id, type: 'revolute', parent, child, origin: { xyzMm: [0, 0, 100] }, axis: [0, 1, 0], ...extra,
});
const robot = (joints, extra = {}) => ({
  name: 'r',
  links: [{ id: 'a', massKg: 5 }, { id: 'b', massKg: 1, comMm: [100, 0, 0] }, { id: 'c', massKg: 1, comMm: [50, 0, 0] }],
  joints,
  ...extra,
});
const rated = { limits: { peakTorqueNm: 20 } };

test('a joint without a torque limit is unknown, not ok', () => {
  const tree = normalizeRobotTree(robot([joint('j1', 'a', 'b', rated), joint('j2', 'b', 'c')]));
  const { joints, summary } = computeGravityTorques(tree);
  assert.equal(joints.j1.status, 'ok');
  assert.equal(joints.j2.status, 'unknown');
  assert.match(joints.j2.reason, /no torque limit/);
  assert.deepEqual([summary.okCount, summary.unknownCount, summary.checkedCount, summary.totalCount], [1, 1, 1, 2]);
  assert.equal(summary.worstStatus, 'unknown');
  assert.equal(formatTorqueBar(joints.j2).status, 'unknown');
  assert.match(formatTorqueBar(joints.j2).text, /no torque limit/);
  assert.equal(formatTorqueBar(null).status, 'unknown');
});

test('a limit of zero, as URDF files use for "not given", is no limit', () => {
  const { joints } = computeGravityTorques(normalizeRobotTree(robot([joint('j1', 'a', 'b', { limits: { effort: 0 } })])));
  assert.equal(joints.j1.status, 'unknown');
});

test('fixed and coupled joints are not counted, and a failure still outranks an unknown joint', () => {
  const { joints, summary } = computeGravityTorques(normalizeRobotTree(robot([
    joint('j1', 'a', 'b', { limits: { peakTorqueNm: 0.1 } }),
    joint('j2', 'b', 'c', { mimic: { joint: 'j1', multiplier: 1 } }),
    joint('mount', 'a', 'd', { type: 'fixed' }),
  ], { links: [...robot([]).links, { id: 'd', massKg: 1 }] })));
  assert.equal(joints.mount.status, 'skipped');
  assert.equal(joints.j2.status, 'skipped');
  assert.match(joints.j2.reason, /j1/);
  assert.deepEqual([summary.totalCount, summary.failCount, summary.worstStatus], [1, 1, 'fail']);
});

test('G5 does not pass when only some joints have a torque limit', () => {
  const joints = [{ id: 'a', requiredTorqueNm: 1, peakLimitNm: 5 }, { id: 'b', requiredTorqueNm: 90 }];
  const g5 = evaluateGates({ g5: { tipMarginMm: 10, joints } }).gates[4];
  assert.equal(g5.status, 'SKIPPED');
  assert.match(g5.detail, /b/);
  assert.match(g5.detail, /1 of 2 joints/);
  assert.equal(evaluateGates({ g5: { tipMarginMm: 10, joints: joints.slice(0, 1) } }).gates[4].status, 'PASS');
  const failing = [{ id: 'a', requiredTorqueNm: 9, peakLimitNm: 5 }, joints[1]];
  assert.equal(evaluateGates({ g5: { tipMarginMm: 10, joints: failing } }).gates[4].status, 'FAIL');
});

test('fields and links that the robot file gets wrong are errors that name the joint, link or payload', () => {
  const tree = normalizeRobotTree(robot([
    { ...joint('shoulder', 'a', 'b', rated), origin: undefined, originMm: [0, 0, 100] },
    joint('elbow', 'b', 'nowhere', rated),
    joint('wrist', 'b', 'c', { ...rated, origin: { xyz: [0, 0, 1] } }),
  ], {
    payloads: { box: { link: 'gripper', massKg: 2 }, cup: { link: 'c' }, c: { massKg: 1 } },
    endEffectors: [{ name: 'tool', link: 'hand' }],
  }));
  const text = tree.inputErrors.join('\n');
  assert.match(text, /shoulder.*originMm.*origin\.xyzMm/);
  assert.match(text, /elbow.*nowhere/);
  assert.match(text, /wrist.*origin\.xyz\b/);
  assert.match(text, /box.*gripper/);
  assert.match(text, /cup.*massKg/);
  assert.match(text, /tool.*hand/);
  assert.equal(tree.inputErrors.length, 6, text);
  assert.throws(() => normalizeRobotTree(robot([joint('m', 'a', 'b', { mimic: { joint: 'gone' } })])), /m.*gone/);
  assert.match(normalizeRobotTree({ ...robot([]), links: [{ id: 'a', massKg: '5' }] }).inputErrors[0], /a.*massKg/);
});

test('a clean robot has no input errors, also after a second pass', () => {
  const tree = normalizeRobotTree(robot([joint('j1', 'a', 'b', rated)], { payloads: { b: { massKg: 1 } } }));
  assert.equal(tree.inputErrors, undefined);
  assert.equal(normalizeRobotTree(tree).inputErrors, undefined);
});

test('payloads sent with a request are not dropped in silence either', () => {
  const tree = normalizeRobotTree(robot([joint('j1', 'a', 'b', rated)]));
  const payloads = { box: { link: 'gripper', massKg: 2 } };
  assert.match(computeCenterOfMassAndStability(tree, {}, payloads).inputErrors[0], /box.*gripper/);
  assert.match(computeGravityTorques(tree, {}, { payloads }).inputErrors[0], /box.*gripper/);
});

test('all joints at the world origin give a warning', () => {
  const flat = [joint('j1', 'a', 'b', { ...rated, origin: undefined }), joint('j2', 'b', 'c', { ...rated, origin: { xyzMm: [0, 0, 0] } })];
  assert.match(normalizeRobotTree(robot(flat)).inputWarnings.join(), /world origin/);
  assert.equal(normalizeRobotTree(robot([flat[0], joint('j2', 'b', 'c', rated)])).inputWarnings, undefined);
});

test('URDF joints that cannot be read are reported', () => {
  const tree = parseUrdf(`<robot name="r"><link name="a"/><link name="b"/>
    <joint name="lost" type="revolute"><parent link="a"/></joint>
    <joint name="free" type="floating"><parent link="a"/><child link="b"/></joint></robot>`);
  assert.match(tree.inputErrors.join(), /lost/);
  assert.match(tree.inputWarnings.join(), /free.*floating/);
});

const tri = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
test('the clash check says how many pairs it compared', () => {
  const parts = ['a', 'b', 'c'].map((name, i) => ({ name, bvh: i < 2 ? buildTriangleBvh(tri.map((v, k) => v + (k % 3 === 2 ? i * 5 : 0))) : null }));
  const res = verifyStaticCollisions(parts);
  assert.deepEqual([res.checkedPairs, res.totalPairs, res.skippedParts], [1, 3, ['c']]);
  const ignored = verifyStaticCollisions(parts.slice(0, 2), { ignorePairs: [['a', 'b']] });
  assert.deepEqual([ignored.checkedPairs, ignored.totalPairs, ignored.ignoredPairs], [0, 1, 1]);
});

test('a harness with nothing to test it against has no clearance result', () => {
  const spec = { harnesses: [{ id: 'h', name: 'H', bundleOdMm: 4, minBendRadiusMm: 1, waypoints: [[0, 0, 50], [100, 0, 50], [200, 0, 50]].map((xyzMm) => ({ link: 'world', xyzMm })) }] };
  const none = evaluateHarnesses(spec, null, null, {}, []);
  assert.deepEqual([none.summary.clearanceChecked, none.summary.total, none.runs[0].clearanceChecked], [0, 1, false]);
  const some = evaluateHarnesses(spec, null, null, {}, [{ name: 'p', bvh: buildTriangleBvh(tri) }]);
  assert.deepEqual([some.summary.clearanceChecked, some.summary.total], [1, 1]);
});

test('the board check lists what it left out', () => {
  const board = { id: 'p', sizeMm: [60, 40, 1.6], originMm: [0, 0, 20], mountingHoles: [{ id: 'H1', xMm: 0, yMm: 0, diameterMm: 3.2 }] };
  const noBores = verifyEcadMcad({ boards: [board] }, {}, () => null, { boresKnown: false });
  assert.deepEqual([noBores.coverage.holesChecked, noBores.coverage.holesTotal], [0, 1]);
  assert.match(noBores.notChecked.join(), /p.*mounting hole/);
  const bores = { x: [{ xyzMm: [0, 0, 10], axis: [0, 0, 1], diameterMm: 2.5, depthMm: 10 }] };
  const full = verifyEcadMcad({ boards: [board] }, bores, () => null);
  assert.deepEqual([full.coverage.holesChecked, full.coverage.holesTotal, full.notChecked], [1, 1, []]);
  assert.match(verifyEcadMcad({ boards: [board] }, bores).notChecked.join(), /keep-out/, 'no meshes to check the volumes against');
  assert.match(verifyEcadMcad({ boards: [{ ...board, originMm: undefined }] }, bores, () => null).notChecked.join(), /p.*3D position/);
});

test('a gate with items it could not check is not a PASS, and says how many it checked', () => {
  const input = { overlaps: [], coverage: '1 of 3 pairs compared', incomplete: ['C.obj has no mesh'] };
  const [, g2] = evaluateGates({ g2: input }).gates;
  assert.equal(g2.status, 'SKIPPED');
  assert.match(g2.detail, /C\.obj.*1 of 3 pairs/);
  assert.match(evaluateGates({ g2: { ...input, incomplete: [] } }).gates[1].detail, /1 of 3 pairs/);
  const failed = evaluateGates({ g2: { overlapCount: 1 } });
  const carried = evaluateGates({ g2: input }, failed).gates[1];
  assert.equal(carried.status, 'CARRIED_FAIL', 'an incomplete run does not clear a failure');
  assert.match(carried.detail, /C\.obj/);
});

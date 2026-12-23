// Checks with known analytic answers, written independently of robot-kinematics.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeCenterOfMassAndStability,
  computeForwardKinematics,
  computeGravityTorques,
  exportMjcf,
  exportUrdf,
  normalizeRobotTree,
  parseUrdf,
  solveIK,
} from '../lib/robot-kinematics.mjs';

const near = (a, b, tol = 1e-6, msg = '') => assert.ok(Math.abs(a - b) <= tol, `${msg} got ${a}, expected ${b}`);

const oneJoint = (extra = {}, joint = {}) => normalizeRobotTree({
  name: 'r',
  links: [{ id: 'base', parts: ['base.stl'] }, { id: 'arm', parts: ['arm.stl'], massKg: 1 }],
  joints: [{ id: 'j', type: 'revolute', parent: 'base', child: 'arm', axis: [0, 1, 0], ...joint }],
  ...extra,
});

test('gravity torque equals the gradient of potential energy on a branched tree', () => {
  const robot = normalizeRobotTree({
    links: [0, 1, 2, 3].map((i) => ({ id: `l${i}`, massKg: 1 + i, comMm: [30 * i, -20, 50] })),
    joints: [
      { id: 'a', type: 'revolute', parent: 'l0', child: 'l1', axis: [1, 2, 0.5], origin: { xyzMm: [10, 20, 30], rpyRad: [0.4, -1.1, 2] } },
      { id: 'b', type: 'prismatic', parent: 'l1', child: 'l2', axis: [0, 1, 1], origin: { xyzMm: [90, 0, 15], rpyRad: [1, 0.2, 0] } },
      { id: 'c', type: 'revolute', parent: 'l1', child: 'l3', axis: [0, 1, 0], origin: { xyzMm: [-40, 60, 5], rpyRad: [0, 0.7, -0.3] } },
    ],
  });
  const pose = { a: 0.6, b: 25, c: -1.2 };
  const energy = (p) => {
    const s = computeCenterOfMassAndStability(robot, p);
    return s.totalMassKg * 9.81 * s.comWorldMm[2] / 1000;
  };
  const tau = computeGravityTorques(robot, pose).joints;
  for (const [id, h, toSi] of [['a', 1e-5, 1], ['b', 1e-2, 1000], ['c', 1e-5, 1]]) {
    const slope = (energy({ ...pose, [id]: pose[id] + h }) - energy({ ...pose, [id]: pose[id] - h })) / (2 * h) * toSi;
    near(tau[id].required, slope, 1e-7, id);
  }
});

test('a payload keyed by an end effector without comMm acts at the end effector', () => {
  const robot = oneJoint({
    links: [{ id: 'base' }, { id: 'arm' }],
    endEffectors: [{ name: 'tool', link: 'arm', offsetMm: [500, 0, 0] }],
    payloads: { tool: { massKg: 2 } },
  });
  near(computeGravityTorques(robot).joints.j.absRequired, 2 * 9.81 * 0.5);
});

test('the driver of a mimic joint carries the mimic load (cascade lift = 2 m g)', () => {
  const lift = normalizeRobotTree({
    links: [{ id: 'base' }, { id: 'stage1' }, { id: 'stage2', massKg: 10 }],
    joints: [
      { id: 'lift', type: 'prismatic', parent: 'base', child: 'stage1', axis: [0, 0, 1], limits: { effort: 150 } },
      { id: 'cascade', type: 'prismatic', parent: 'stage1', child: 'stage2', axis: [0, 0, 1], mimic: { joint: 'lift' } },
    ],
  });
  const { joints, summary } = computeGravityTorques(lift);
  near(joints.lift.required, 2 * 10 * 9.81);
  assert.equal(joints.lift.status, 'fail');
  assert.equal(summary.worstJointId, 'lift');
});

test('rack-and-pinion mimic (mm per rad) is converted for URDF, MJCF and IK', () => {
  const rack = normalizeRobotTree({
    links: [{ id: 'base' }, { id: 'pinion' }, { id: 'rack' }],
    joints: [
      { id: 'pin', type: 'revolute', parent: 'base', child: 'pinion', axis: [0, 0, 1] },
      { id: 'slide', type: 'prismatic', parent: 'base', child: 'rack', axis: [1, 0, 0], mimic: { joint: 'pin', multiplier: 10, offset: 5 } },
    ],
  });
  const urdf = exportUrdf(rack);
  assert.match(urdf, /<mimic joint="pin" multiplier="0\.01" offset="0\.005"\/>/);
  assert.match(exportMjcf(rack), /polycoef="0\.005 0\.01 0 0 0"/);
  const back = parseUrdf(urdf).joints.find((j) => j.id === 'slide').mimic;
  near(back.multiplier, 10);
  near(back.offset, 5);
  const ik = solveIK(rack, {}, { targetLink: 'rack', targetPosMm: [12, 0, 0], tolMm: 0.01 });
  assert.equal(ik.converged, true);
  near(ik.pose.pin, 0.7, 1e-3);
});

test('a robot without mass has no stability verdict', () => {
  const s = computeCenterOfMassAndStability(normalizeRobotTree({
    links: [{ id: 'base' }], supportPolygonMm: [[-1, -1], [1, -1], [0, 1]],
  }));
  assert.equal(s.stable, null);
  assert.equal(s.tipMarginMm, null);
});

test('URDF inertial rpy rotates the tensor into link axes', () => {
  const urdf = `<robot name="r"><link name="l"><inertial><origin xyz="0 0 0" rpy="0 0 ${Math.PI / 2}"/>
    <mass value="1"/><inertia ixx="1" iyy="2" izz="3" ixy="0" ixz="0" iyz="0"/></inertial></link></robot>`;
  const I = parseUrdf(urdf).links[0].inertiaKgM2;
  near(I.ixx, 2);
  near(I.iyy, 1);
  near(I.izz, 3);
});

test('inertia of a small part survives export', () => {
  const small = normalizeRobotTree({ links: [{ id: 'x', massKg: 0.001, inertiaKgM2: { ixx: 4e-9, iyy: 5e-9, izz: 6e-9 } }] });
  assert.equal(parseUrdf(exportUrdf(small)).links[0].inertiaKgM2.ixx, 4e-9);
  assert.match(exportMjcf(small), /fullinertia="4e-9 5e-9 6e-9 /);
});

test('exported meshes are scaled to metres and land where the CAD assembly has them', () => {
  // Meshes are drawn in the assembly frame at the home pose, so frame * visual origin must be identity there.
  const robot = oneJoint({}, { home: 0.8, origin: { xyzMm: [100, 20, 300], rpyRad: [0.3, -0.5, 1.2] } });
  const urdf = exportUrdf(robot, { meshFile: (p) => `stl/${p}` });
  assert.match(urdf, /<mesh filename="stl\/arm\.stl" scale="0\.001 0\.001 0\.001"\/>/);
  assert.match(exportMjcf(robot), /<mesh name="arm_stl" file="arm\.stl" scale="0\.001 0\.001 0\.001"\/>/);

  // Express the visual as a fixed child link and let FK place it.
  const visual = parseUrdf(urdf).links.find((l) => l.id === 'arm').visuals[0];
  const probe = normalizeRobotTree({
    ...robot,
    links: [...robot.links, { id: 'mesh' }],
    joints: [...robot.joints, { id: 'v', type: 'fixed', parent: 'arm', child: 'mesh', origin: { xyzMm: visual.xyzMm, rpyRad: visual.rpyRad } }],
  });
  const T = computeForwardKinematics(probe, {}).links.mesh;
  [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1].forEach((v, i) => near(T[i], v, 2e-3, `T[${i}]`));
});

test('an imported URDF keeps its own visual placement and scale', () => {
  const src = `<robot name="r"><link name="l">
    <visual><origin xyz="0 0 0.05" rpy="0 0 1"/><geometry><mesh filename="a.stl" scale="0.001 0.001 0.001"/></geometry></visual>
    <collision><origin xyz="0 0 0.06" rpy="0 0 0"/><geometry><mesh filename="hull.stl" scale="2 2 2"/></geometry></collision>
    </link></robot>`;
  const out = parseUrdf(exportUrdf(parseUrdf(src))).links[0];
  assert.deepEqual(out.visuals, [{ mesh: 'a.stl', xyzMm: [0, 0, 50], rpyRad: [0, 0, 1], scale: [0.001, 0.001, 0.001] }]);
  assert.deepEqual(out.collisions, [{ mesh: 'hull.stl', xyzMm: [0, 0, 60], rpyRad: [0, 0, 0], scale: [2, 2, 2] }]);
});

test('revolute joints without a range export as continuous, and mesh names stay unique', () => {
  assert.match(exportUrdf(oneJoint()), /<joint name="j" type="continuous">/);
  const clash = normalizeRobotTree({ links: [{ id: 'b', parts: ['a-b.stl', 'a_b.stl'] }] });
  const names = [...exportMjcf(clash).matchAll(/<mesh name="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(new Set(names).size, 2);
});

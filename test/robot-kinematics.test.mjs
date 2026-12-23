import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  ROBOT_SCHEMA_TYPE,
  ROBOT_SCHEMA_VERSION,
  STUDIO_JOINT_FIELDS,
  computeCenterOfMassAndStability,
  computeConvexHull2D,
  computeForwardKinematics,
  computeGravityTorques,
  exportMjcf,
  exportUrdf,
  exportStudioRobot,
  importStudioRobot,
  normalizeActuatorCatalog,
  parseProvenanceToml,
  parseUrdf,
  readRobotKinematics,
  rotateInertia3,
  solveIK,
  validateStudioRobot,
} from '../lib/robot-kinematics.mjs';

const G = 9.81;

function approx(actual, expected, tol = 1e-6, msg = '') {
  assert.ok(
    Math.abs(actual - expected) <= tol,
    `${msg ? msg + ': ' : ''}expected ${actual} to be within ${tol} of ${expected} (diff ${Math.abs(actual - expected)})`
  );
}

// Invented actuators; no real product has these ratings.
const DEMO_CATALOG = {
  'Demo XS': { gearRatio: 8, continuousTorqueNm: 6, peakTorqueNm: 15, maxSpeedRpm: 300, massKg: 0.3 },
  'Demo S': { board: 1, gearRatio: 12, continuousTorqueNm: 18, peakTorqueNm: 48, maxSpeedRpm: 150, massKg: 0.7 },
  'Demo M': { board: 2, gearRatio: 20, continuousTorqueNm: 40, peakTorqueNm: 105, maxSpeedRpm: 120, massKg: 1.2 },
  'Demo L': { board: 0, gearRatio: 18, continuousTorqueNm: 90, peakTorqueNm: 240, maxSpeedRpm: 80, massKg: 2.5 },
};

// Build a made-up dual-arm robot fixture:
//   - Wheeled base with 4-wheel contact polygon (±280 mm X, ±260 mm Y)
//   - Prismatic telescoping lift along +Z (0..600 mm)
//   - Torso + Head pan/tilt
//   - Dual 7-DOF serial arms (Demo L x2, Demo M x2, Demo S x2, Demo XS x1)
//   - Parallel gripper on right arm with a mimic finger joint
//   - 3 kg payload on right gripper end-effector
function makeDualArmRobot({ includePayload = true, useContactPoints = false } = {}) {
  const armJointSpecs = [
    { suffix: 'sh_pitch', actuator: 'Demo L',  axis: [0, 1, 0], xyz: [0, 0, 0],    lower: -2.6, upper: 2.6, lenZ: -200, mass: 2.5 },
    { suffix: 'sh_roll',  actuator: 'Demo L',  axis: [1, 0, 0], xyz: [0, 0, -60],  lower: -1.8, upper: 1.8, lenZ: -120, mass: 2.5 },
    { suffix: 'sh_yaw',   actuator: 'Demo M',  axis: [0, 0, 1], xyz: [0, 0, -140], lower: -2.2, upper: 2.2, lenZ: -140, mass: 1.2 },
    { suffix: 'el_pitch', actuator: 'Demo M',  axis: [0, 1, 0], xyz: [0, 0, -160], lower: -2.4, upper: 0.2, lenZ: -140, mass: 1.2 },
    { suffix: 'wr_roll',  actuator: 'Demo S',  axis: [0, 0, 1], xyz: [0, 0, -160], lower: -2.8, upper: 2.8, lenZ: -80,  mass: 0.7 },
    { suffix: 'wr_pitch', actuator: 'Demo S',  axis: [0, 1, 0], xyz: [0, 0, -80],  lower: -1.5, upper: 1.5, lenZ: -60,  mass: 0.7 },
    { suffix: 'wr_yaw',   actuator: 'Demo XS', axis: [1, 0, 0], xyz: [0, 0, -60],  lower: -1.5, upper: 1.5, lenZ: -40,  mass: 0.3 },
  ];

  const baseLink = {
    id: 'base_link',
    name: 'Wheeled Base',
    parts: ['base_chassis.stl', 'wheel_fl.stl', 'wheel_fr.stl', 'wheel_rl.stl', 'wheel_rr.stl'],
    massKg: 28.0,
    comMm: [0, 0, 140],
    inertiaKgM2: { ixx: 1.2, iyy: 1.4, izz: 2.1, ixy: 0, ixz: 0, iyz: 0 },
    material: 'aluminum_6061',
  };
  if (useContactPoints) {
    baseLink.supportContactPointsMm = [
      [280, 260, 0],
      [280, -260, 0],
      [-280, -260, 0],
      [-280, 260, 0],
      [0, 0, 0], // interior point; convex hull must exclude it
    ];
  }

  const links = [
    baseLink,
    {
      id: 'lift_carriage',
      name: 'Lift Carriage',
      parts: ['lift_carriage.stl'],
      massKg: 6.5,
      comMm: [0, 0, 120],
      inertiaKgM2: { ixx: 0.18, iyy: 0.18, izz: 0.12, ixy: 0, ixz: 0, iyz: 0 },
      material: 'aluminum_6061',
    },
    {
      id: 'torso_link',
      name: 'Torso',
      parts: ['torso_shell.stl'],
      massKg: 8.2,
      comMm: [0, 0, 180],
      inertiaKgM2: { ixx: 0.25, iyy: 0.22, izz: 0.16, ixy: 0, ixz: 0, iyz: 0 },
      material: 'carbon_fiber',
    },
    {
      id: 'head_link',
      name: 'Head',
      parts: ['head_cam.stl'],
      massKg: 0.9,
      comMm: [25, 0, 70],
      inertiaKgM2: { ixx: 0.008, iyy: 0.008, izz: 0.006, ixy: 0, ixz: 0, iyz: 0 },
      material: 'abs',
    },
  ];

  const joints = [
    {
      id: 'lift_z',
      name: 'Lift Telescoping Z',
      type: 'prismatic',
      parent: 'base_link',
      child: 'lift_carriage',
      origin: { xyzMm: [0, 0, 250], rpyRad: [0, 0, 0] },
      axis: [0, 0, 1],
      limits: { lower: 0, upper: 600, velocity: 250, effort: 1200 },
      home: 200,
      canId: 100,
      unit: 'lift_z',
    },
    {
      id: 'torso_mount',
      name: 'Torso Fixed Mount',
      type: 'fixed',
      parent: 'lift_carriage',
      child: 'torso_link',
      origin: { xyzMm: [0, 0, 200], rpyRad: [0, 0, 0] },
      axis: [0, 0, 1],
    },
    {
      id: 'head_pan',
      name: 'Head Pan',
      type: 'revolute',
      parent: 'torso_link',
      child: 'head_link',
      origin: { xyzMm: [0, 0, 380], rpyRad: [0, 0, 0] },
      axis: [0, 0, 1],
      limits: { lower: -1.5, upper: 1.5, velocity: 3.0, effort: 10 },
      home: 0,
      canId: 90,
      unit: 'head_pan',
    },
  ];

  let canCounter = 1;
  for (const side of ['r', 'l']) {
    const ySign = side === 'r' ? -1 : 1;
    let parent = 'torso_link';
    for (let i = 0; i < armJointSpecs.length; i++) {
      const s = armJointSpecs[i];
      const spec = DEMO_CATALOG[s.actuator];
      const jId = `${side}_${s.suffix}`;
      const childLink = `${side}_link_${i + 1}`;
      const originXyz = i === 0 ? [0, ySign * 220, 280] : s.xyz;

      links.push({
        id: childLink,
        name: `${side.toUpperCase()} Arm Link ${i + 1}`,
        parts: [`${childLink}.stl`],
        massKg: s.mass,
        comMm: [0, 0, s.lenZ * 0.5],
        inertiaKgM2: { ixx: 0.02, iyy: 0.02, izz: 0.01, ixy: 0, ixz: 0, iyz: 0 },
        material: 'aluminum_7075',
      });

      joints.push({
        id: jId,
        name: jId,
        type: 'revolute',
        parent,
        child: childLink,
        origin: { xyzMm: originXyz, rpyRad: [0, 0, 0] },
        axis: s.axis,
        limits: {
          lower: s.lower,
          upper: s.upper,
          velocity: spec.maxSpeedRpm * (Math.PI / 30) * 0.8,
          effort: spec.peakTorqueNm,
          continuousTorqueNm: spec.continuousTorqueNm,
          peakTorqueNm: spec.peakTorqueNm,
        },
        home: 0,
        actuator: s.actuator,
        board: spec.board ?? null,
        canId: canCounter++,
        unit: jId,
        gearRatio: spec.gearRatio,
      });

      parent = childLink;
    }
  }

  // Right gripper with driver finger + mimic opposing finger
  links.push(
    {
      id: 'r_finger_left',
      name: 'Right Gripper Finger L',
      parts: ['r_finger_l.stl'],
      massKg: 0.15,
      comMm: [0, 15, -35],
      inertiaKgM2: { ixx: 0.0005, iyy: 0.0005, izz: 0.0002, ixy: 0, ixz: 0, iyz: 0 },
      material: 'delrin',
    },
    {
      id: 'r_finger_right',
      name: 'Right Gripper Finger R',
      parts: ['r_finger_r.stl'],
      massKg: 0.15,
      comMm: [0, -15, -35],
      inertiaKgM2: { ixx: 0.0005, iyy: 0.0005, izz: 0.0002, ixy: 0, ixz: 0, iyz: 0 },
      material: 'delrin',
    }
  );
  joints.push(
    {
      id: 'r_gripper_l',
      name: 'r_gripper_l',
      type: 'prismatic',
      parent: 'r_link_7',
      child: 'r_finger_left',
      origin: { xyzMm: [0, 10, -40], rpyRad: [0, 0, 0] },
      axis: [0, 1, 0],
      limits: { lower: 0, upper: 45, velocity: 100, effort: 40 },
      home: 10,
      canId: 50,
      unit: 'r_gripper_l',
    },
    {
      id: 'r_gripper_r',
      name: 'r_gripper_r',
      type: 'prismatic',
      parent: 'r_link_7',
      child: 'r_finger_right',
      origin: { xyzMm: [0, -10, -40], rpyRad: [0, 0, 0] },
      axis: [0, 1, 0],
      limits: { lower: -45, upper: 0, velocity: 100, effort: 40 },
      mimic: { joint: 'r_gripper_l', multiplier: -1, offset: 0 },
    }
  );

  const robot = {
    type: ROBOT_SCHEMA_TYPE,
    version: ROBOT_SCHEMA_VERSION,
    name: 'dual_arm_demo',
    actuatorCatalog: DEMO_CATALOG,
    links,
    joints,
    endEffectors: [
      { name: 'right_hand', link: 'r_link_7', offsetMm: [0, 0, -80] },
      { name: 'left_hand', link: 'l_link_7', offsetMm: [0, 0, -80] },
    ],
  };

  if (!useContactPoints) {
    robot.supportPolygonMm = [
      [280, 260],
      [280, -260],
      [-280, -260],
      [-280, 260],
    ];
  }
  if (includePayload) {
    robot.payloads = {
      right_hand: { massKg: 3.0, comMm: [0, 0, -80] },
    };
  }
  return robot;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('FK handles prismatic, revolute, multi-branch, mimic joints, and partToLink', () => {
  const robot = makeDualArmRobot();
  const pose = {
    lift_z: 350,
    r_sh_pitch: -Math.PI / 2, // raises right arm forward (+X)
    l_sh_pitch: 0,
    r_gripper_l: 25,
  };
  const fk = computeForwardKinematics(robot, pose);

  // Column-major Float64Array(16) compatible with THREE.Matrix4.fromArray()
  assert.ok(fk.links.base_link instanceof Float64Array);
  assert.equal(fk.links.base_link.length, 16);
  assert.equal(fk.partToLink['base_chassis.stl'], 'base_link');
  assert.equal(fk.partToLink['r_link_7.stl'], 'r_link_7');

  // Prismatic lift_z = 350 -> origin Z = 250 + 350 = 600
  approx(fk.links.lift_carriage[14], 600, 1e-6, 'lift carriage Z');
  // Torso fixed mount +200 -> Z = 800
  approx(fk.links.torso_link[14], 800, 1e-6, 'torso Z');

  // Right shoulder origin is [0, -220, 280] above torso -> world [0, -220, 1080]
  approx(fk.joints.r_sh_pitch.originMm[0], 0, 1e-6);
  approx(fk.joints.r_sh_pitch.originMm[1], -220, 1e-6);
  approx(fk.joints.r_sh_pitch.originMm[2], 1080, 1e-6);
  approx(fk.joints.r_sh_pitch.axis[1], 1, 1e-6);

  // With r_sh_pitch = -pi/2 around +Y, local -Z maps to +X!
  // Total chain length from shoulder to r_link_7: 60+140+160+160+80+60 = 660 mm
  const rWrist = fk.links.r_link_7;
  approx(rWrist[12], 660, 1e-5, 'right wrist X when extended forward');
  approx(rWrist[13], -220, 1e-5, 'right wrist Y');
  approx(rWrist[14], 1080, 1e-5, 'right wrist Z');

  // Left arm stays straight down (independent branch)
  const lWrist = fk.links.l_link_7;
  approx(lWrist[12], 0, 1e-5, 'left wrist X unchanged');
  approx(lWrist[13], 220, 1e-5, 'left wrist Y unchanged');
  approx(lWrist[14], 1080 - 660, 1e-5, 'left wrist Z straight down');

  // Mimic gripper finger follows driver with multiplier -1
  approx(fk.jointValues.r_gripper_l, 25, 1e-6);
  approx(fk.jointValues.r_gripper_r, -25, 1e-6);
  // r_finger_right origin Y = -10, shifted by q = -25 along +Y => -35
  approx(fk.links.r_finger_right[13] - rWrist[13], -35, 1e-5, 'mimic finger Y offset');
});

test('FK detects cyclic mimic dependencies', () => {
  const robot = {
    type: 'robot-tree',
    version: 1,
    links: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
    joints: [
      { id: 'j1', type: 'revolute', parent: 'a', child: 'b', axis: [0, 0, 1], mimic: { joint: 'j2', multiplier: 1, offset: 0 } },
      { id: 'j2', type: 'revolute', parent: 'b', child: 'c', axis: [0, 0, 1], mimic: { joint: 'j1', multiplier: 1, offset: 0 } },
    ],
  };
  assert.throws(() => computeForwardKinematics(robot, {}), /Cyclic mimic/);
});

test('CoM & support polygon tip-margin shrinks when arm extends with 3 kg payload', () => {
  const robot = makeDualArmRobot({ includePayload: true, useContactPoints: true });
  const hull = computeConvexHull2D([
    [280, 260], [280, -260], [-280, -260], [-280, 260], [0, 0], [100, -50],
  ]);
  assert.equal(hull.length, 4, 'convex hull filters interior points');

  const tucked = computeCenterOfMassAndStability(robot, { lift_z: 200, r_sh_pitch: 0 });
  const extended = computeCenterOfMassAndStability(robot, { lift_z: 200, r_sh_pitch: -Math.PI / 2 });

  assert.equal(tucked.stable, true);
  assert.equal(extended.stable, true);
  assert.ok(extended.comWorldMm[0] > tucked.comWorldMm[0], 'extending arm shifts CoM forward (+X)');
  assert.ok(
    extended.tipMarginMm < tucked.tipMarginMm,
    `tipMarginMm should shrink when arm extends (${extended.tipMarginMm} < ${tucked.tipMarginMm})`
  );

  // Extreme payload outside support polygon causes tipping (negative tipMarginMm)
  const overloaded = computeCenterOfMassAndStability(
    robot,
    { lift_z: 200, r_sh_pitch: -Math.PI / 2 },
    { right_hand: { massKg: 40, comMm: [0, 0, -80] } }
  );
  assert.equal(overloaded.stable, false);
  assert.ok(overloaded.tipMarginMm < 0, 'tipMarginMm must be negative when tipping');
  assert.ok(overloaded.worstTipAxis && overloaded.worstTipAxis.normal[0] > 0.9, 'tips forward (+X)');
});

test('Gravity torques match analytical m*g*L to < 1e-6 and flag over-torque', () => {
  // Single horizontal cantilever arm along +X, revolute around +Y at origin
  const m = 4.5;
  const L = 0.75; // meters
  const arm = {
    type: 'robot-tree',
    version: 1,
    name: 'cantilever',
    links: [
      { id: 'base', massKg: 0, comMm: [0, 0, 0] },
      { id: 'link1', massKg: m, comMm: [L * 1000, 0, 0] },
    ],
    joints: [
      {
        id: 'j1',
        name: 'j1',
        type: 'revolute',
        parent: 'base',
        child: 'link1',
        origin: { xyzMm: [0, 0, 0], rpyRad: [0, 0, 0] },
        axis: [0, 1, 0],
        limits: { lower: -3, upper: 3, continuousTorqueNm: 18, peakTorqueNm: 48 },
        actuator: 'Demo S',
      },
    ],
  };

  const res = computeGravityTorques(arm, { j1: 0 }, { gravity: [0, 0, -G] });
  const expected = m * G * L;
  approx(res.joints.j1.absRequired, expected, 1e-6, 'analytical cantilever torque m*g*L');
  assert.equal(res.joints.j1.unit, 'Nm');
  // m*g*L = 33.10875 Nm: > 80% of 18 Nm cont and <= 48 Nm peak => warn
  assert.equal(res.joints.j1.status, 'warn');

  // Prismatic vertical lift along +Z holding 12 kg
  const lift = {
    type: 'robot-tree',
    version: 1,
    links: [
      { id: 'base', massKg: 0, comMm: [0, 0, 0] },
      { id: 'car', massKg: 12, comMm: [0, 0, 50] },
    ],
    joints: [
      {
        id: 'lz',
        type: 'prismatic',
        parent: 'base',
        child: 'car',
        origin: { xyzMm: [0, 0, 0], rpyRad: [0, 0, 0] },
        axis: [0, 0, 1],
        limits: { lower: 0, upper: 500, effort: 500 },
      },
    ],
  };
  const liftRes = computeGravityTorques(lift, { lz: 100 }, { gravity: [0, 0, -G] });
  approx(liftRes.joints.lz.required, 12 * G, 1e-6, 'analytical prismatic lift force m*g');
  assert.equal(liftRes.joints.lz.unit, 'N');
  assert.equal(liftRes.joints.lz.status, 'ok');

  // Right arm with a huge payload exceeds the shoulder's peak torque
  const robot = makeDualArmRobot({ includePayload: true });
  const extended = { lift_z: 200, r_sh_pitch: -Math.PI / 2 };
  const normalTorques = computeGravityTorques(robot, extended);
  assert.ok(normalTorques.joints.r_sh_pitch.absRequired > 0);
  // 3 kg * 9.81 * 0.66 m ≈ 19.4 N*m plus arm links (~50+ N*m), still < 240 N*m peak
  assert.notEqual(normalTorques.joints.r_sh_pitch.status, 'fail');

  const heavyTorques = computeGravityTorques(robot, extended, {
    payloads: { right_hand: { massKg: 50, comMm: [0, 0, -80] } },
  });
  assert.equal(heavyTorques.joints.r_sh_pitch.status, 'fail', '50 kg payload must exceed Demo L peak torque');
  assert.ok(heavyTorques.summary.failCount >= 1);
  assert.equal(heavyTorques.summary.worstStatus, 'fail');
});

test('Damped least-squares IK converges to < 1 mm and respects joint limits', () => {
  const robot = makeDualArmRobot({ includePayload: false });
  const targetPose = {
    lift_z: 200,
    r_sh_pitch: -0.7,
    r_sh_roll: 0.3,
    r_sh_yaw: 0.2,
    r_el_pitch: -1.1,
    r_wr_roll: 0.4,
    r_wr_pitch: -0.3,
    r_wr_yaw: 0.1,
  };
  const fkTarget = computeForwardKinematics(robot, targetPose);
  const targetPosMm = fkTarget.endEffectors.right_hand.posMm;

  // Position-only IK starting from neutral pose
  const ikPos = solveIK(robot, { lift_z: 100 }, {
    targetLink: 'right_hand',
    targetPosMm,
    maxIters: 120,
    tolMm: 0.5,
  });
  assert.equal(ikPos.converged, true, `IK should converge, posErrorMm=${ikPos.posErrorMm}`);
  assert.ok(ikPos.posErrorMm < 1.0, `Expected < 1 mm error, got ${ikPos.posErrorMm}`);

  // Verify all solved joint values obey joint limits
  for (const j of robot.joints) {
    if (j.type === 'fixed' || !j.limits) continue;
    const v = ikPos.pose[j.id];
    if (typeof j.limits.lower === 'number') {
      assert.ok(v >= j.limits.lower - 1e-9, `${j.id} below lower limit: ${v}`);
    }
    if (typeof j.limits.upper === 'number') {
      assert.ok(v <= j.limits.upper + 1e-9, `${j.id} above upper limit: ${v}`);
    }
  }

  // 6-DOF pose IK (position + target orientation)
  const ik6 = solveIK(robot, { lift_z: 200, r_sh_pitch: -0.3, r_el_pitch: -0.6 }, {
    targetLink: 'r_link_7',
    targetPosMm: [420, -240, 880],
    targetRpyRad: [0, -Math.PI / 2, 0],
    maxIters: 150,
    tolMm: 1.0,
    tolRad: 0.02,
  });
  assert.equal(ik6.converged, true, `6-DOF IK failed: pos=${ik6.posErrorMm}mm rot=${ik6.rotErrorRad}rad`);

  // Unreachable target gracefully returns converged: false
  const unreachable = solveIK(robot, { lift_z: 200 }, {
    targetLink: 'right_hand',
    targetPosMm: [5000, 0, 5000],
    maxIters: 40,
    tolMm: 0.5,
  });
  assert.equal(unreachable.converged, false);
});

test('rotateInertia3 preserves trace under orthogonal rotation', () => {
  const I = { ixx: 1.2, iyy: 2.3, izz: 3.4, ixy: 0.1, ixz: -0.2, iyz: 0.05 };
  const c = Math.cos(0.7), s = Math.sin(0.7);
  const m = new Float64Array([
    c, s, 0, 0,
    -s, c, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1,
  ]);
  const Ir = rotateInertia3(I, m);
  approx(Ir.ixx + Ir.iyy + Ir.izz, I.ixx + I.iyy + I.izz, 1e-12, 'trace invariant');
  approx(Ir.izz, I.izz, 1e-12, 'izz invariant under Z rotation');
});

test('URDF export -> parse round-trip preserves links, joints, limits, inertials, and mimic', () => {
  const robot = makeDualArmRobot();
  const xml = exportUrdf(robot, { meshPrefix: 'meshes/' });
  assert.ok(xml.startsWith('<?xml version="1.0"?>'));
  assert.ok(xml.includes('<robot name="dual_arm_demo">'));

  const parsed = parseUrdf(xml);
  assert.equal(parsed.type, 'robot-tree');
  assert.equal(parsed.name, 'dual_arm_demo');
  assert.equal(parsed.links.length, robot.links.length);
  assert.equal(parsed.joints.length, robot.joints.length);

  // Check prismatic joint mm <-> m round-trip
  const origLift = robot.joints.find((j) => j.id === 'lift_z');
  const parsedLift = parsed.joints.find((j) => j.id === 'lift_z');
  assert.equal(parsedLift.type, 'prismatic');
  approx(parsedLift.origin.xyzMm[2], origLift.origin.xyzMm[2], 1e-3);
  approx(parsedLift.limits.lower, origLift.limits.lower, 1e-3);
  approx(parsedLift.limits.upper, origLift.limits.upper, 1e-3);
  approx(parsedLift.limits.effort, origLift.limits.effort, 1e-3);

  // Check revolute joint & inertial round-trip
  const origLink = robot.links.find((l) => l.id === 'torso_link');
  const parsedLink = parsed.links.find((l) => l.id === 'torso_link');
  approx(parsedLink.massKg, origLink.massKg, 1e-6);
  approx(parsedLink.comMm[2], origLink.comMm[2], 1e-3);
  approx(parsedLink.inertiaKgM2.ixx, origLink.inertiaKgM2.ixx, 1e-6);
  approx(parsedLink.inertiaKgM2.izz, origLink.inertiaKgM2.izz, 1e-6);
  assert.deepEqual(parsedLink.parts, ['meshes/torso_shell.stl']);

  // Check mimic joint preserved
  const parsedMimic = parsed.joints.find((j) => j.id === 'r_gripper_r');
  assert.deepEqual(parsedMimic.mimic, { joint: 'r_gripper_l', multiplier: -1, offset: 0 });
});

test('MJCF export produces structurally valid nested body/joint/actuator XML', () => {
  const robot = makeDualArmRobot();
  const mjcf = exportMjcf(robot, { meshDir: 'assets', actuatorType: 'motor' });

  assert.ok(mjcf.includes('<mujoco model="dual_arm_demo">'));
  assert.ok(mjcf.includes('<compiler angle="radian"'));
  assert.ok(mjcf.includes('<asset>'));
  assert.ok(mjcf.includes('<mesh name="base_chassis_stl" file="base_chassis.stl" scale="0.001 0.001 0.001"/>'));
  assert.ok(mjcf.includes('<worldbody>'));
  assert.ok(mjcf.includes('<body name="base_link"'));
  assert.ok(mjcf.includes('<body name="lift_carriage"'));
  assert.ok(mjcf.includes('<joint name="lift_z" type="slide"'));
  assert.ok(mjcf.includes('<joint name="r_sh_pitch" type="hinge"'));
  assert.ok(mjcf.includes('<equality>'));
  assert.ok(mjcf.includes('joint1="r_gripper_r" joint2="r_gripper_l"'));
  assert.ok(mjcf.includes('<actuator>'));
  assert.ok(mjcf.includes('<motor name="r_sh_pitch_act" joint="r_sh_pitch"'));

  // Balanced open/close tags for key MJCF blocks
  const openBodies = (mjcf.match(/<body\b/g) || []).length;
  const closeBodies = (mjcf.match(/<\/body>/g) || []).length;
  assert.equal(openBodies, robot.links.length);
  assert.equal(closeBodies, robot.links.length);
});

test('studio robot.json catalog, 22-field round-trip, and cross-checks', () => {
  const [fromMap] = normalizeActuatorCatalog({ 'Demo S': DEMO_CATALOG['Demo S'] });
  const [fromList] = normalizeActuatorCatalog([{ name: 'Demo S', ...DEMO_CATALOG['Demo S'] }]);
  assert.deepEqual(fromMap, fromList);
  assert.equal(fromMap.peakTorqueNm, 48);
  approx(fromMap.maxSpeedRadS, 5 * Math.PI, 1e-9, '150 rpm');

  // Without limits of its own, a joint is rated by the project's catalog, and by nothing without one
  const bare = makeDualArmRobot();
  delete bare.joints.find((j) => j.id === 'r_sh_pitch').limits;
  assert.equal(computeGravityTorques(bare).joints.r_sh_pitch.peakLimit, 240);
  delete bare.actuatorCatalog;
  assert.equal(computeGravityTorques(bare).joints.r_sh_pitch.peakLimit, null);

  assert.equal(STUDIO_JOINT_FIELDS.length, 22);

  const robot = makeDualArmRobot();
  const exported = exportStudioRobot(robot);
  assert.equal(exported.schema, 1);
  assert.equal(exported.joints.length, robot.joints.length);
  for (const field of STUDIO_JOINT_FIELDS) {
    assert.ok(field in exported.joints[0], `Missing robot.json field "${field}"`);
  }

  // Round-trip back
  const reimported = importStudioRobot(exported, robot);
  assert.equal(reimported.links.length, robot.links.length);
  const rShPitch = reimported.joints.find((j) => j.id === 'r_sh_pitch');
  assert.equal(rShPitch.actuator, 'Demo L');
  assert.equal(rShPitch.gearRatio, 18);
  assert.equal(rShPitch.limits.peakTorqueNm, 240);

  // Negative cross-check tests
  const badHome = structuredClone(exported);
  badHome.joints[0].home = 9999;
  assert.throws(() => importStudioRobot(badHome, robot), (err) => {
    assert.equal(err.code, 'STUDIO_VALIDATION_ERROR');
    assert.ok(err.errors.some((e) => e.includes('home')));
    return true;
  });

  const badCanId = structuredClone(exported);
  badCanId.joints[4].can_id = badCanId.joints[3].can_id;
  assert.equal(validateStudioRobot(badCanId).valid, false);
  assert.throws(() => importStudioRobot(badCanId, robot), /Duplicate can_id/);

  const badUnit = structuredClone(exported);
  badUnit.joints[4].unit = badUnit.joints[3].unit;
  assert.throws(() => importStudioRobot(badUnit, robot), /Duplicate unit/);

  const badName = structuredClone(exported);
  badName.joints[4].name = badName.joints[3].name;
  assert.throws(() => importStudioRobot(badName, robot), /Duplicate joint name/);

  const badTorque = structuredClone(exported);
  badTorque.joints.find((j) => j.actuator === 'Demo S').peak_torque_nm = 99; // > 48 Nm rating
  assert.throws(() => importStudioRobot(badTorque, robot), /exceeds Demo S rating/);

  const badSpeed = structuredClone(exported);
  badSpeed.joints.find((j) => j.actuator === 'Demo XS').max_speed = 100; // >> 31 rad/s
  assert.throws(() => importStudioRobot(badSpeed, robot), /max_speed/);

  const badCurrent = structuredClone(exported);
  badCurrent.joints[3].max_current_a = -5;
  assert.throws(() => importStudioRobot(badCurrent, robot), /max_current_a/);
});

test('parseProvenanceToml extracts all 6 tags, sections, values, and warns on unknown tags', () => {
  const toml = `
title = "Demo Drive Spec"

[motor]
kt_nm_per_a = { v = 0.2, lo = 0.19, hi = 0.21, tag = "DATASHEET", src = "Vendor rev 3.2 p.4" }
mass_kg = { v = 2.5, lo = 2.4, hi = 2.6, tag = "MEASURED", src = "Lab scale #2" }
flux_linkage = { v = 0.02, lo = 0.01, hi = 0.03, tag = "FEMM", src = "magnet_sim_v4.fem" }

[gearbox]
ratio = { v = 18, lo = 18, hi = 18, tag = "SPEC SHEET", src = "Strainwave catalog" }
efficiency = { v = 0.86, lo = 0.80, hi = 0.90, tag = "DERIVED", src = "loss_model.py" }
backlash_arcmin = { v = 1.5, lo = 1.0, hi = 2.5, tag = "ASSUMED", src = "engineering estimate" }
bogus = { v = 42, lo = 0, hi = 100, tag = "GUESS", src = "nope" }
`;

  const parsed = parseProvenanceToml(toml);
  assert.equal(parsed.scalars.title, 'Demo Drive Spec');
  assert.equal(parsed.entries['motor.kt_nm_per_a'].v, 0.2);
  assert.equal(parsed.entries['motor.kt_nm_per_a'].tag, 'DATASHEET');
  assert.equal(parsed.entries['motor.kt_nm_per_a'].validTag, true);
  assert.equal(parsed.sections.motor.mass_kg.src, 'Lab scale #2');
  assert.equal(parsed.byTag['DATASHEET'].length, 1);
  assert.equal(parsed.byTag['MEASURED'].length, 1);
  assert.equal(parsed.byTag['FEMM'].length, 1);
  assert.equal(parsed.byTag['SPEC SHEET'].length, 1);
  assert.equal(parsed.byTag['DERIVED'].length, 1);
  assert.equal(parsed.byTag['ASSUMED'].length, 1);
  assert.equal(parsed.entries['gearbox.bogus'].validTag, false);
  assert.equal(parsed.warnings.length, 1);
  assert.match(parsed.warnings[0], /GUESS/);
});

test('readRobotKinematics loads JSON, URDF fallback, and rejects paths outside workspace', async () => {
  const ws = await mkdtemp(path.join(tmpdir(), 'cad-ide-robot-'));
  const outside = await mkdtemp(path.join(tmpdir(), 'cad-ide-outside-'));
  try {
    const robot = makeDualArmRobot();
    const modelDirJson = path.join(ws, 'model-json');
    const modelDirUrdf = path.join(ws, 'model-urdf');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(modelDirJson);
    await mkdir(modelDirUrdf);

    await writeFile(path.join(modelDirJson, 'robot.kinematics.json'), JSON.stringify(robot), 'utf8');
    const loadedJson = await readRobotKinematics(modelDirJson, ws);
    assert.ok(loadedJson);
    assert.equal(loadedJson.type, 'robot-tree');
    assert.equal(loadedJson.source, 'robot.kinematics.json');
    assert.equal(loadedJson.links.length, robot.links.length);

    // Actuator catalog from a project file, which must be readable and inside the workspace
    await writeFile(path.join(ws, 'actuators.json'), JSON.stringify([{ name: 'Mine', peakTorqueNm: 7 }]), 'utf8');
    const withCatalog = await readRobotKinematics(modelDirJson, ws, { actuatorCatalog: 'actuators.json' });
    assert.equal(withCatalog.actuatorCatalog[0].peakTorqueNm, 7);
    assert.notEqual(withCatalog.revision, loadedJson.revision);
    await writeFile(path.join(outside, 'actuators.json'), '[]', 'utf8');
    for (const file of ['missing.json', path.join(outside, 'actuators.json')]) {
      const bad = await readRobotKinematics(modelDirJson, ws, { actuatorCatalog: file });
      assert.match(bad.actuatorCatalogError, /Actuator catalog/);
    }

    await writeFile(path.join(modelDirUrdf, 'robot.urdf'), exportUrdf(robot), 'utf8');
    const loadedUrdf = await readRobotKinematics(modelDirUrdf, ws);
    assert.ok(loadedUrdf);
    assert.equal(loadedUrdf.source, 'robot.urdf');
    assert.equal(loadedUrdf.joints.length, robot.joints.length);

    // Path outside workspace must return null
    await writeFile(path.join(outside, 'robot.kinematics.json'), JSON.stringify(robot), 'utf8');
    const blocked = await readRobotKinematics(outside, ws);
    assert.equal(blocked, null);
  } finally {
    await rm(ws, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

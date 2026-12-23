// Generic multi-branch robotics kinematics, static dynamics, stability analysis,
// and simulator/ecosystem round-trip (URDF, MuJoCo MJCF, studio robot.json,
// system.toml provenance).
//
// Zero external dependencies. No Three.js import. Browser- and Node.js-compatible
// (node:* modules are loaded dynamically only inside readRobotKinematics).
//
// Unit conventions for robot-tree v1:
//   - Linear positions / offsets / prismatic joint values: millimeters (mm)
//   - Rotations / revolute / continuous joint values: radians (rad)
//   - Mass: kilograms (kg)
//   - Inertia tensor: kg*m^2 (same as URDF / MuJoCo)
//   - Torques: N*m; prismatic forces: N; gravity: m/s^2
//   - 4x4 matrices: column-major Float64Array(16) matching THREE.Matrix4.fromArray()

export const ROBOT_SCHEMA_TYPE = 'robot-tree';
export const ROBOT_SCHEMA_VERSION = 1;

export const PROVENANCE_TAGS = Object.freeze([
  'DATASHEET',
  'SPEC SHEET',
  'DERIVED',
  'FEMM',
  'ASSUMED',
  'MEASURED',
]);

const PROVENANCE_TAG_SET = new Set(PROVENANCE_TAGS);

const RPM_TO_RAD_S = (2 * Math.PI) / 60;

export const STUDIO_JOINT_FIELDS = Object.freeze([
  'id',
  'name',
  'type',
  'parent',
  'child',
  'actuator',
  'board',
  'can_id',
  'unit',
  'gear_ratio',
  'axis',
  'origin_xyz_mm',
  'origin_rpy_rad',
  'lower',
  'home',
  'upper',
  'max_speed',
  'max_current_a',
  'continuous_torque_nm',
  'peak_torque_nm',
  'direction',
  'zero_offset',
]);

const MAX_FILE_BYTES = 16_000_000;
const EPS = 1e-12;
const VALID_JOINT_TYPES = new Set(['revolute', 'continuous', 'prismatic', 'fixed']);

// ---------------------------------------------------------------------------
// Pure-JS Vector & 4x4 Column-Major Matrix Math
// ---------------------------------------------------------------------------

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function isFiniteNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function vec3Add(a, b) {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

function vec3Sub(a, b) {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function vec3Scale(a, s) {
  return [a[0] * s, a[1] * s, a[2] * s];
}

function vec3Dot(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function vec3Cross(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function vec3Len(a) {
  return Math.hypot(a[0], a[1], a[2]);
}

function vec3Normalize(a, fallback = [0, 0, 1]) {
  const len = Math.hypot(a[0], a[1], a[2]);
  if (len < EPS) return [...fallback];
  return [a[0] / len, a[1] / len, a[2] / len];
}

function mat4Identity() {
  const m = new Float64Array(16);
  m[0] = 1; m[5] = 1; m[10] = 1; m[15] = 1;
  return m;
}

function mat4Clone(a) {
  return new Float64Array(a);
}

function mat4Mul(a, b) {
  const out = new Float64Array(16);
  for (let c = 0; c < 4; c++) {
    const c4 = c * 4;
    const b0 = b[c4];
    const b1 = b[c4 + 1];
    const b2 = b[c4 + 2];
    const b3 = b[c4 + 3];
    out[c4]     = a[0] * b0 + a[4] * b1 + a[8]  * b2 + a[12] * b3;
    out[c4 + 1] = a[1] * b0 + a[5] * b1 + a[9]  * b2 + a[13] * b3;
    out[c4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
    out[c4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
  }
  return out;
}

// Standard URDF RPY: R = Rz(yaw) * Ry(pitch) * Rx(roll)
function mat4FromXyzRpy(xyz, rpy) {
  const [x = 0, y = 0, z = 0] = xyz || [];
  const [roll = 0, pitch = 0, yaw = 0] = rpy || [];
  const cr = Math.cos(roll), sr = Math.sin(roll);
  const cp = Math.cos(pitch), sp = Math.sin(pitch);
  const cy = Math.cos(yaw), sy = Math.sin(yaw);

  const m = new Float64Array(16);
  // Column 0
  m[0] = cy * cp;
  m[1] = sy * cp;
  m[2] = -sp;
  m[3] = 0;
  // Column 1
  m[4] = cy * sp * sr - sy * cr;
  m[5] = sy * sp * sr + cy * cr;
  m[6] = cp * sr;
  m[7] = 0;
  // Column 2
  m[8]  = cy * sp * cr + sy * sr;
  m[9]  = sy * sp * cr - cy * sr;
  m[10] = cp * cr;
  m[11] = 0;
  // Column 3 (translation)
  m[12] = x;
  m[13] = y;
  m[14] = z;
  m[15] = 1;
  return m;
}

// Rodrigues' rotation formula around normalized axis
function mat4FromAxisAngle(axis, angle) {
  const [ux, uy, uz] = vec3Normalize(axis);
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const t = 1 - c;

  const m = new Float64Array(16);
  // Column 0
  m[0] = t * ux * ux + c;
  m[1] = t * ux * uy + s * uz;
  m[2] = t * ux * uz - s * uy;
  m[3] = 0;
  // Column 1
  m[4] = t * ux * uy - s * uz;
  m[5] = t * uy * uy + c;
  m[6] = t * uy * uz + s * ux;
  m[7] = 0;
  // Column 2
  m[8]  = t * ux * uz + s * uy;
  m[9]  = t * uy * uz - s * ux;
  m[10] = t * uz * uz + c;
  m[11] = 0;
  // Column 3
  m[12] = 0; m[13] = 0; m[14] = 0; m[15] = 1;
  return m;
}

function mat4FromTranslation(xyz) {
  const m = mat4Identity();
  m[12] = xyz[0] || 0;
  m[13] = xyz[1] || 0;
  m[14] = xyz[2] || 0;
  return m;
}

function transformPoint(m, p) {
  return [
    m[0] * p[0] + m[4] * p[1] + m[8]  * p[2] + m[12],
    m[1] * p[0] + m[5] * p[1] + m[9]  * p[2] + m[13],
    m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14],
  ];
}

function transformDir(m, d) {
  return [
    m[0] * d[0] + m[4] * d[1] + m[8]  * d[2],
    m[1] * d[0] + m[5] * d[1] + m[9]  * d[2],
    m[2] * d[0] + m[6] * d[1] + m[10] * d[2],
  ];
}

function mat4GetTranslation(m) {
  return [m[12], m[13], m[14]];
}

// Extract quaternion [w, x, y, z] from 4x4 column-major matrix (Shepperd's method)
function mat4ToQuat(m) {
  const r00 = m[0], r01 = m[4], r02 = m[8];
  const r10 = m[1], r11 = m[5], r12 = m[9];
  const r20 = m[2], r21 = m[6], r22 = m[10];
  const trace = r00 + r11 + r22;
  let w, x, y, z;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1);
    w = 0.25 / s;
    x = (r21 - r12) * s;
    y = (r02 - r20) * s;
    z = (r10 - r01) * s;
  } else if (r00 > r11 && r00 > r22) {
    const s = 2 * Math.sqrt(1 + r00 - r11 - r22);
    w = (r21 - r12) / s;
    x = 0.25 * s;
    y = (r01 + r10) / s;
    z = (r02 + r20) / s;
  } else if (r11 > r22) {
    const s = 2 * Math.sqrt(1 + r11 - r00 - r22);
    w = (r02 - r20) / s;
    x = (r01 + r10) / s;
    y = 0.25 * s;
    z = (r12 + r21) / s;
  } else {
    const s = 2 * Math.sqrt(1 + r22 - r00 - r11);
    w = (r10 - r01) / s;
    x = (r02 + r20) / s;
    y = (r12 + r21) / s;
    z = 0.25 * s;
  }
  const n = Math.hypot(w, x, y, z) || 1;
  return [w / n, x / n, y / n, z / n];
}

// Extract world-frame rotation error vector (axis * angle, rad) such that exp([e]x) * R_cur = R_target
function rotationErrorWorld(mTarget, mCur) {
  // Compute R_err = R_target * R_cur^T (3x3 row-major)
  const a00 = mTarget[0], a01 = mTarget[4], a02 = mTarget[8];
  const a10 = mTarget[1], a11 = mTarget[5], a12 = mTarget[9];
  const a20 = mTarget[2], a21 = mTarget[6], a22 = mTarget[10];

  const b00 = mCur[0], b01 = mCur[4], b02 = mCur[8];
  const b10 = mCur[1], b11 = mCur[5], b12 = mCur[9];
  const b20 = mCur[2], b21 = mCur[6], b22 = mCur[10];

  // R_err = A * B^T
  const e00 = a00 * b00 + a01 * b01 + a02 * b02;
  const e01 = a00 * b10 + a01 * b11 + a02 * b12;
  const e02 = a00 * b20 + a01 * b21 + a02 * b22;

  const e10 = a10 * b00 + a11 * b01 + a12 * b02;
  const e11 = a10 * b10 + a11 * b11 + a12 * b12;
  const e12 = a10 * b20 + a11 * b21 + a12 * b22;

  const e20 = a20 * b00 + a21 * b01 + a22 * b02;
  const e21 = a20 * b10 + a21 * b11 + a22 * b12;
  const e22 = a20 * b20 + a21 * b21 + a22 * b22;

  const v = [e21 - e12, e02 - e20, e10 - e01];
  const sinTheta2 = vec3Len(v); // = 2 * sin(theta)
  const cosTheta = clamp((e00 + e11 + e22 - 1) * 0.5, -1, 1);

  if (sinTheta2 < 1e-8) {
    if (cosTheta >= 0) {
      // Near zero angle: log(R) ≈ 0.5 * (R - R^T)
      return [0.5 * v[0], 0.5 * v[1], 0.5 * v[2]];
    }
    // Near pi: extract dominant column of (R + I)
    const d0 = Math.max(0, (e00 + 1) * 0.5);
    const d1 = Math.max(0, (e11 + 1) * 0.5);
    const d2 = Math.max(0, (e22 + 1) * 0.5);
    let ax, ay, az;
    if (d0 >= d1 && d0 >= d2) {
      ax = Math.sqrt(d0);
      ay = ax > EPS ? (e01 + e10) / (4 * ax) : 0;
      az = ax > EPS ? (e02 + e20) / (4 * ax) : 0;
    } else if (d1 >= d2) {
      ay = Math.sqrt(d1);
      ax = ay > EPS ? (e01 + e10) / (4 * ay) : 0;
      az = ay > EPS ? (e12 + e21) / (4 * ay) : 0;
    } else {
      az = Math.sqrt(d2);
      ax = az > EPS ? (e02 + e20) / (4 * az) : 0;
      ay = az > EPS ? (e12 + e21) / (4 * az) : 0;
    }
    const axis = vec3Normalize([ax, ay, az]);
    return vec3Scale(axis, Math.PI);
  }

  const theta = Math.atan2(sinTheta2 * 0.5, cosTheta);
  const scale = theta / sinTheta2;
  return [v[0] * scale, v[1] * scale, v[2] * scale];
}

// Solve dense linear system A x = b with Gaussian elimination + partial pivoting
function solveLinearSystem(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let pivotAbs = Math.abs(M[col][col]);
    for (let r = col + 1; r < n; r++) {
      const a = Math.abs(M[r][col]);
      if (a > pivotAbs) {
        pivotAbs = a;
        pivotRow = r;
      }
    }
    if (pivotAbs < 1e-15) return null;
    if (pivotRow !== col) {
      const tmp = M[col];
      M[col] = M[pivotRow];
      M[pivotRow] = tmp;
    }
    const diag = M[col][col];
    for (let r = col + 1; r < n; r++) {
      const factor = M[r][col] / diag;
      for (let c = col; c <= n; c++) {
        M[r][c] -= factor * M[col][c];
      }
    }
  }

  const x = new Array(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let sum = M[r][n];
    for (let c = r + 1; c < n; c++) {
      sum -= M[r][c] * x[c];
    }
    x[r] = sum / M[r][r];
  }
  return x;
}

// Rotate a 3x3 symmetric inertia tensor into another frame: I' = R * I * R^T
export function rotateInertia3(inertia, m4) {
  const ixx = inertia?.ixx || 0, iyy = inertia?.iyy || 0, izz = inertia?.izz || 0;
  const ixy = inertia?.ixy || 0, ixz = inertia?.ixz || 0, iyz = inertia?.iyz || 0;
  // I (3x3 row-major)
  const I = [
    ixx, ixy, ixz,
    ixy, iyy, iyz,
    ixz, iyz, izz,
  ];
  // R (3x3 row-major from column-major m4)
  const R = [
    m4[0], m4[4], m4[8],
    m4[1], m4[5], m4[9],
    m4[2], m4[6], m4[10],
  ];
  // T = I * R^T
  const T = new Array(9).fill(0);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      T[r * 3 + c] =
        I[r * 3]     * R[c * 3] +
        I[r * 3 + 1] * R[c * 3 + 1] +
        I[r * 3 + 2] * R[c * 3 + 2];
    }
  }
  // Out = R * T
  const out = new Array(9).fill(0);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      out[r * 3 + c] =
        R[r * 3]     * T[c] +
        R[r * 3 + 1] * T[3 + c] +
        R[r * 3 + 2] * T[6 + c];
    }
  }
  return {
    ixx: out[0], ixy: out[1], ixz: out[2],
    iyy: out[4], iyz: out[5],
    izz: out[8],
  };
}

// ---------------------------------------------------------------------------
// Normalization & Actuator Catalog Helpers
// ---------------------------------------------------------------------------

function normalizeActuatorKey(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Read an actuator catalog: an array of specs, or an object keyed by actuator name. Each spec may
 * give board, gearRatio, continuousTorqueNm, peakTorqueNm, maxSpeedRpm or maxSpeedRadS, and massKg.
 * No actuator is built in: the project supplies its own (robot.actuatorCatalog, or the file named
 * by kinematics.actuatorCatalog in cad-ide.json).
 */
export function normalizeActuatorCatalog(raw) {
  const entries = Array.isArray(raw)
    ? raw.map((s) => [s?.name, s])
    : (raw && typeof raw === 'object' ? Object.entries(raw) : []);
  const out = [];
  for (const [name, spec] of entries) {
    if (!name || !spec || typeof spec !== 'object') continue;
    const clean = { name: String(name), board: spec.board ?? null };
    for (const key of ['gearRatio', 'continuousTorqueNm', 'peakTorqueNm', 'maxSpeedRpm', 'maxSpeedRadS', 'massKg']) {
      clean[key] = isFiniteNum(spec[key]) ? spec[key] : null;
    }
    clean.maxSpeedRadS ??= clean.maxSpeedRpm === null ? null : clean.maxSpeedRpm * RPM_TO_RAD_S;
    out.push(clean);
  }
  return out;
}

function lookupActuatorSpec(catalog, name) {
  if (!name) return null;
  const key = normalizeActuatorKey(name);
  return normalizeActuatorCatalog(catalog).find((spec) => normalizeActuatorKey(spec.name) === key) || null;
}

function toVec3(v, fallback = [0, 0, 0]) {
  if (!Array.isArray(v) || v.length < 3) return [...fallback];
  return [
    isFiniteNum(v[0]) ? v[0] : fallback[0],
    isFiniteNum(v[1]) ? v[1] : fallback[1],
    isFiniteNum(v[2]) ? v[2] : fallback[2],
  ];
}

function normalizeInertia(raw) {
  return {
    ixx: isFiniteNum(raw?.ixx) ? raw.ixx : 0,
    iyy: isFiniteNum(raw?.iyy) ? raw.iyy : 0,
    izz: isFiniteNum(raw?.izz) ? raw.izz : 0,
    ixy: isFiniteNum(raw?.ixy) ? raw.ixy : 0,
    ixz: isFiniteNum(raw?.ixz) ? raw.ixz : 0,
    iyz: isFiniteNum(raw?.iyz) ? raw.iyz : 0,
  };
}

const LINK_FIELDS = new Set(['id', 'name', 'parts', 'massKg', 'comMm', 'inertiaKgM2', 'material', 'supportContactPointsMm', 'visuals', 'collisions']);
const JOINT_FIELDS = new Set(['id', 'name', 'type', 'parent', 'child', 'origin', 'axis', 'limits', 'home', 'mimic', 'actuator', 'board',
  'canId', 'unit', 'gearRatio', 'maxCurrentA', 'direction', 'zeroOffset']);
const LIMIT_FIELDS = new Set(['lower', 'upper', 'velocity', 'effort', 'continuousTorqueNm', 'peakTorqueNm']);
const isVec3 = (v) => Array.isArray(v) && v.length === 3 && v.every(isFiniteNum);

// What normalizeRobotTree() cannot use. Without this a misspelt field falls back to zero, and the
// checks then pass on a robot that is not the one in the file.
function checkRobotInput(raw, robot) {
  const errors = [];
  const warnings = [];
  const list = (v) => (Array.isArray(v) ? v : []);
  const given = (v) => v !== undefined && v !== null;
  const rightField = (key) => {
    if (/rpy|rot/i.test(key)) return 'origin.rpyRad (rad)';
    if (/origin|xyz|pos|offset|transl/i.test(key)) return 'origin.xyzMm (mm)';
    if (/torque|effort|lower|upper|limit/i.test(key)) return 'limits.lower, upper, continuousTorqueNm or peakTorqueNm';
    if (/parent/i.test(key)) return 'parent';
    if (/child/i.test(key)) return 'child';
    if (/^axis/i.test(key)) return 'axis';
    if (/mass/i.test(key)) return 'massKg (kg)';
    if (/^(com(?!ment)|cog)/i.test(key)) return 'comMm (mm)';
    if (/^(part|mesh)/i.test(key)) return 'parts';
    return null;
  };
  const checkFields = (label, obj, known, prefix = '') => {
    for (const key of Object.keys(obj)) {
      if (known.has(key) || !given(obj[key])) continue;
      const use = rightField(key);
      if (use) errors.push(`${label}: field "${prefix}${key}" is not read; use ${use}`);
      else if (!/^([_$]|note|comment|description|label)/i.test(key)) warnings.push(`${label}: field "${prefix}${key}" is not read`);
    }
  };
  const checkVec = (label, name, v) => {
    if (given(v) && !isVec3(v)) errors.push(`${label}: ${name} is not a list of 3 numbers`);
  };

  const linkIds = new Set(robot.links.map((l) => l.id));
  const eeNames = new Set((robot.endEffectors || []).map((ee) => ee.name));
  const seen = new Set();
  list(raw.links).forEach((l, i) => {
    const { id } = robot.links[i];
    const label = `Link "${id}"`;
    if (seen.has(id)) errors.push(`${label} is defined twice`);
    seen.add(id);
    checkFields(label, l, LINK_FIELDS);
    if (given(l.massKg) && !(isFiniteNum(l.massKg) && l.massKg >= 0)) errors.push(`${label}: massKg is not a number of 0 or more`);
    checkVec(label, 'comMm', l.comMm);
  });

  const jointIds = new Set();
  const parentJoint = new Map();
  list(raw.joints).forEach((j, i) => {
    const joint = robot.joints[i];
    const label = `Joint "${joint.id}"`;
    if (jointIds.has(joint.id)) errors.push(`${label} is defined twice`);
    jointIds.add(joint.id);
    for (const end of ['parent', 'child']) {
      if (!linkIds.has(joint[end])) errors.push(`${label}: ${end} link "${joint[end]}" is not in links`);
    }
    if (parentJoint.has(joint.child)) errors.push(`${label}: link "${joint.child}" is already the child of joint "${parentJoint.get(joint.child)}"`);
    else parentJoint.set(joint.child, joint.id);
    checkFields(label, j, JOINT_FIELDS);
    if (given(j.origin)) {
      if (typeof j.origin !== 'object' || Array.isArray(j.origin)) errors.push(`${label}: origin must be { xyzMm, rpyRad }`);
      else {
        checkFields(label, j.origin, new Set(['xyzMm', 'rpyRad']), 'origin.');
        checkVec(label, 'origin.xyzMm', j.origin.xyzMm);
        checkVec(label, 'origin.rpyRad', j.origin.rpyRad);
      }
    }
    checkVec(label, 'axis', j.axis);
    if (isVec3(j.axis) && j.axis.every((v) => v === 0)) errors.push(`${label}: axis has no direction`);
    if (given(j.limits) && typeof j.limits === 'object') {
      checkFields(label, j.limits, LIMIT_FIELDS, 'limits.');
      for (const key of LIMIT_FIELDS) {
        if (given(j.limits[key]) && !isFiniteNum(j.limits[key])) errors.push(`${label}: limits.${key} is not a number`);
      }
    }
  });

  for (const ee of robot.endEffectors || []) {
    if (!linkIds.has(ee.link)) errors.push(`End effector "${ee.name}": link "${ee.link}" is not in links`);
  }
  if (given(raw.payloads) && typeof raw.payloads === 'object') {
    for (const [key, spec] of Object.entries(raw.payloads)) errors.push(...payloadErrors(key, spec, linkIds, eeNames));
  }
  const moving = robot.joints.filter((j) => j.type !== 'fixed');
  if (moving.length > 0 && robot.joints.every((j) => j.origin.xyzMm.every((v) => v === 0))) {
    warnings.push(`${moving.length === 1 ? 'The only moving joint sits' : `All ${moving.length} moving joints sit`} at the world origin: set origin.xyzMm (mm) of each joint`);
  }
  return { errors, warnings };
}

function payloadErrors(key, spec, linkIds, eeNames) {
  if (!spec || typeof spec !== 'object') return [`Payload "${key}" is not an object`];
  const errors = [];
  if (!isFiniteNum(spec.massKg) || spec.massKg < 0) errors.push(`Payload "${key}": massKg is missing or not a number of 0 or more`);
  const target = spec.link ? String(spec.link) : key;
  if (!linkIds.has(target) && !eeNames.has(target)) errors.push(`Payload "${key}": there is no link or end effector "${target}"`);
  return errors;
}

export function normalizeRobotTree(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Robot description must be an object');
  }
  const links = Array.isArray(raw.links) ? raw.links.map((l) => {
    const id = String(l.id ?? l.name ?? '');
    if (!id) throw new Error('Each link must have an id or name');
    const out = {
      id,
      name: String(l.name ?? id),
      parts: Array.isArray(l.parts) ? l.parts.map(String) : [],
      massKg: isFiniteNum(l.massKg) ? l.massKg : 0,
      comMm: toVec3(l.comMm, [0, 0, 0]),
      inertiaKgM2: normalizeInertia(l.inertiaKgM2),
      material: l.material ?? null,
    };
    if (Array.isArray(l.supportContactPointsMm)) {
      out.supportContactPointsMm = l.supportContactPointsMm.map((p) => toVec3(p));
    }
    if (Array.isArray(l.visuals)) out.visuals = l.visuals;
    if (Array.isArray(l.collisions)) out.collisions = l.collisions;
    return out;
  }) : [];

  const joints = Array.isArray(raw.joints) ? raw.joints.map((j) => {
    const id = String(j.id ?? j.name ?? '');
    if (!id) throw new Error('Each joint must have an id or name');
    const type = String(j.type || 'fixed').toLowerCase();
    if (!VALID_JOINT_TYPES.has(type)) {
      throw new Error(`Unsupported joint type "${j.type}" on joint "${id}"`);
    }
    const out = {
      id,
      name: String(j.name ?? id),
      type,
      parent: String(j.parent ?? ''),
      child: String(j.child ?? ''),
      origin: {
        xyzMm: toVec3(j.origin?.xyzMm, [0, 0, 0]),
        rpyRad: toVec3(j.origin?.rpyRad, [0, 0, 0]),
      },
      axis: vec3Normalize(toVec3(j.axis, [0, 0, 1]), [0, 0, 1]),
    };
    if (j.limits && typeof j.limits === 'object') {
      const lim = {};
      if (isFiniteNum(j.limits.lower)) lim.lower = j.limits.lower;
      if (isFiniteNum(j.limits.upper)) lim.upper = j.limits.upper;
      if (isFiniteNum(j.limits.velocity)) lim.velocity = j.limits.velocity;
      if (isFiniteNum(j.limits.effort)) lim.effort = j.limits.effort;
      if (isFiniteNum(j.limits.continuousTorqueNm)) lim.continuousTorqueNm = j.limits.continuousTorqueNm;
      if (isFiniteNum(j.limits.peakTorqueNm)) lim.peakTorqueNm = j.limits.peakTorqueNm;
      out.limits = lim;
    }
    if (isFiniteNum(j.home)) out.home = j.home;
    if (j.mimic && typeof j.mimic === 'object' && j.mimic.joint) {
      out.mimic = {
        joint: String(j.mimic.joint),
        multiplier: isFiniteNum(j.mimic.multiplier) ? j.mimic.multiplier : 1,
        offset: isFiniteNum(j.mimic.offset) ? j.mimic.offset : 0,
      };
    }
    if (j.actuator !== undefined) out.actuator = j.actuator;
    if (j.board !== undefined) out.board = j.board;
    if (j.canId !== undefined) out.canId = j.canId;
    if (j.unit !== undefined) out.unit = j.unit;
    if (j.gearRatio !== undefined) out.gearRatio = j.gearRatio;
    if (j.maxCurrentA !== undefined) out.maxCurrentA = j.maxCurrentA;
    if (j.direction !== undefined) out.direction = j.direction;
    if (j.zeroOffset !== undefined) out.zeroOffset = j.zeroOffset;
    return out;
  }) : [];

  const result = {
    type: ROBOT_SCHEMA_TYPE,
    version: ROBOT_SCHEMA_VERSION,
    name: String(raw.name || 'robot'),
    links,
    joints,
  };
  if (raw.actuatorCatalog) result.actuatorCatalog = normalizeActuatorCatalog(raw.actuatorCatalog);
  if (Array.isArray(raw.endEffectors)) {
    result.endEffectors = raw.endEffectors.map((ee) => ({
      name: String(ee.name),
      link: String(ee.link),
      offsetMm: toVec3(ee.offsetMm, [0, 0, 0]),
    }));
  }
  if (Array.isArray(raw.supportPolygonMm)) {
    result.supportPolygonMm = raw.supportPolygonMm
      .filter((p) => Array.isArray(p) && p.length >= 2 && isFiniteNum(p[0]) && isFiniteNum(p[1]))
      .map((p) => [p[0], p[1]]);
  }
  if (raw.payloads && typeof raw.payloads === 'object' && !Array.isArray(raw.payloads)) {
    result.payloads = {};
    for (const [k, v] of Object.entries(raw.payloads)) {
      if (v && typeof v === 'object' && isFiniteNum(v.massKg)) {
        result.payloads[k] = {
          massKg: v.massKg,
          // Left out when not given, so that a payload keyed by an end effector sits at its offset.
          ...(Array.isArray(v.comMm) ? { comMm: toVec3(v.comMm, [0, 0, 0]) } : {}),
          ...(v.link ? { link: String(v.link) } : {}),
        };
      }
    }
  }
  if (raw.fixedBase === true) result.fixedBase = true; // bolted down: it cannot tip over
  const jointKeys = new Set(joints.flatMap((j) => [j.id, j.name]));
  for (const j of joints) {
    if (j.mimic && !jointKeys.has(j.mimic.joint)) throw new Error(`Joint "${j.id}" mimics joint "${j.mimic.joint}", which does not exist`);
  }
  const { errors, warnings } = checkRobotInput(raw, result);
  if (errors.length > 0) result.inputErrors = errors;
  if (warnings.length > 0) result.inputWarnings = warnings;
  return result;
}

// ---------------------------------------------------------------------------
// Tree Indexing & Mimic Resolution
// ---------------------------------------------------------------------------

function buildTreeIndex(robot) {
  const linkMap = new Map();
  for (const link of robot.links || []) {
    linkMap.set(link.id, link);
  }
  const jointMap = new Map();
  const childToJoint = new Map();
  const parentToJoints = new Map();
  for (const link of robot.links || []) {
    parentToJoints.set(link.id, []);
  }
  for (const joint of robot.joints || []) {
    jointMap.set(joint.id, joint);
    if (!jointMap.has(joint.name)) jointMap.set(joint.name, joint);
    childToJoint.set(joint.child, joint);
    if (!parentToJoints.has(joint.parent)) parentToJoints.set(joint.parent, []);
    parentToJoints.get(joint.parent).push(joint);
  }
  const roots = [];
  for (const link of robot.links || []) {
    if (!childToJoint.has(link.id)) roots.push(link.id);
  }
  return { linkMap, jointMap, childToJoint, parentToJoints, roots };
}

// Robot-tree joint values are mm (prismatic) or rad; SI export, IK and statics need m or rad.
function siScale(joint) {
  return joint?.type === 'prismatic' ? 0.001 : 1;
}

// Follow a mimic chain to the joint that is really driven. multSi = d(joint)/d(driver) in SI units.
function resolveMimicDriver(joint, jointMap) {
  let cur = joint;
  let mult = 1;
  const seen = new Set();
  while (cur.mimic && cur.mimic.joint) {
    if (seen.has(cur.id)) throw new Error(`Cyclic mimic joint "${cur.id}"`);
    seen.add(cur.id);
    mult *= isFiniteNum(cur.mimic.multiplier) ? cur.mimic.multiplier : 1;
    const next = jointMap.get(cur.mimic.joint);
    if (!next) break;
    cur = next;
  }
  return { driver: cur, multSi: (mult * siScale(joint)) / siScale(cur) };
}

function resolveJointValues(robot, pose = {}, index = null) {
  const { jointMap } = index || buildTreeIndex(robot);
  const byId = new Map();
  for (const j of robot.joints || []) {
    byId.set(j.id, j);
  }
  const resolved = Object.create(null);
  const visiting = new Set();

  function getJointVal(j) {
    if (Object.prototype.hasOwnProperty.call(resolved, j.id)) return resolved[j.id];
    if (visiting.has(j.id)) {
      throw new Error(`Cyclic mimic joint dependency detected at "${j.id}"`);
    }
    visiting.add(j.id);
    let val;
    if (j.type === 'fixed') {
      val = 0;
    } else if (j.mimic && j.mimic.joint) {
      const driver = byId.get(j.mimic.joint) || jointMap.get(j.mimic.joint);
      if (!driver) {
        throw new Error(`Mimic joint "${j.id}" references missing joint "${j.mimic.joint}"`);
      }
      const mult = isFiniteNum(j.mimic.multiplier) ? j.mimic.multiplier : 1;
      const off = isFiniteNum(j.mimic.offset) ? j.mimic.offset : 0;
      val = mult * getJointVal(driver) + off;
    } else if (pose && isFiniteNum(pose[j.id])) {
      val = pose[j.id];
    } else if (pose && isFiniteNum(pose[j.name])) {
      val = pose[j.name];
    } else if (isFiniteNum(j.home)) {
      val = j.home;
    } else {
      val = 0;
    }
    visiting.delete(j.id);
    resolved[j.id] = val;
    return val;
  }

  for (const j of robot.joints || []) {
    getJointVal(j);
  }
  return resolved;
}

// ---------------------------------------------------------------------------
// 1. Forward Kinematics
// ---------------------------------------------------------------------------

export function computeForwardKinematics(robot, pose = {}) {
  const index = buildTreeIndex(robot);
  const jointValues = resolveJointValues(robot, pose, index);

  const links = Object.create(null);
  const joints = Object.create(null);
  const partToLink = Object.create(null);
  const endEffectors = Object.create(null);

  for (const link of robot.links || []) {
    for (const part of link.parts || []) {
      partToLink[part] = link.id;
    }
  }

  const stack = [];
  for (const rootId of index.roots) {
    links[rootId] = mat4Identity();
    stack.push(rootId);
  }

  const visited = new Set(index.roots);
  while (stack.length > 0) {
    const parentId = stack.pop();
    const tParent = links[parentId];
    const outgoing = index.parentToJoints.get(parentId) || [];
    for (const j of outgoing) {
      const tOrigin = mat4FromXyzRpy(j.origin?.xyzMm, j.origin?.rpyRad);
      const tJoint = mat4Mul(tParent, tOrigin);
      const q = jointValues[j.id] ?? 0;
      const localAxis = vec3Normalize(j.axis || [0, 0, 1]);
      let tMotion;
      if (j.type === 'revolute' || j.type === 'continuous') {
        tMotion = mat4FromAxisAngle(localAxis, q);
      } else if (j.type === 'prismatic') {
        tMotion = mat4FromTranslation(vec3Scale(localAxis, q));
      } else {
        tMotion = mat4Identity();
      }
      const tChild = mat4Mul(tJoint, tMotion);
      joints[j.id] = {
        id: j.id,
        name: j.name,
        type: j.type,
        parent: j.parent,
        child: j.child,
        value: q,
        originMm: mat4GetTranslation(tJoint),
        axis: vec3Normalize(transformDir(tJoint, localAxis)),
        matrix: tJoint,
      };
      links[j.child] = tChild;
      if (!visited.has(j.child)) {
        visited.add(j.child);
        stack.push(j.child);
      }
    }
  }

  for (const ee of robot.endEffectors || []) {
    const tLink = links[ee.link];
    if (!tLink) continue;
    const tOffset = mat4FromTranslation(ee.offsetMm || [0, 0, 0]);
    const tEe = mat4Mul(tLink, tOffset);
    endEffectors[ee.name] = {
      name: ee.name,
      link: ee.link,
      offsetMm: toVec3(ee.offsetMm, [0, 0, 0]),
      posMm: mat4GetTranslation(tEe),
      matrix: tEe,
    };
  }

  return {
    links,
    joints,
    jointValues,
    partToLink,
    roots: [...index.roots],
    endEffectors,
  };
}

// ---------------------------------------------------------------------------
// 2. Inverse Kinematics (Damped Least Squares / Levenberg-Marquardt)
// ---------------------------------------------------------------------------

function clampToLimits(j, val) {
  if (!j.limits) return val;
  if (j.type === 'continuous') return val;
  let out = val;
  if (isFiniteNum(j.limits.lower) && out < j.limits.lower) out = j.limits.lower;
  if (isFiniteNum(j.limits.upper) && out > j.limits.upper) out = j.limits.upper;
  return out;
}

export function solveIK(robot, initialPose = {}, opts = {}) {
  const {
    targetLink,
    targetPosMm,
    targetRpyRad = null,
    maxIters = 100,
    tolMm = 0.5,
    tolRad = 0.01,
    damping = 0.05,
    maxStepRad = 0.35,
    maxStepMm = 60,
  } = opts || {};

  if (!targetLink) throw new Error('solveIK requires targetLink');
  if (!Array.isArray(targetPosMm) || targetPosMm.length < 3) {
    throw new Error('solveIK requires targetPosMm [x, y, z]');
  }

  const index = buildTreeIndex(robot);
  const eeSpec = (robot.endEffectors || []).find((ee) => ee.name === targetLink);
  const resolvedLinkId = eeSpec ? eeSpec.link : targetLink;
  const localOffsetMm = eeSpec ? toVec3(eeSpec.offsetMm, [0, 0, 0]) : [0, 0, 0];

  if (!index.linkMap.has(resolvedLinkId)) {
    throw new Error(`Unknown target link or end-effector "${targetLink}"`);
  }

  // Trace chain from root -> resolvedLinkId
  const chainJoints = [];
  let curLink = resolvedLinkId;
  const guard = new Set();
  while (index.childToJoint.has(curLink)) {
    if (guard.has(curLink)) throw new Error('Cycle detected in kinematic tree');
    guard.add(curLink);
    const j = index.childToJoint.get(curLink);
    chainJoints.push(j);
    curLink = j.parent;
  }
  chainJoints.reverse();

  // Map each chain joint (including mimic joints) back to an active driver joint
  const activeJoints = [];
  const activeIdx = new Map();
  const contributions = [];
  for (const j of chainJoints) {
    if (j.type === 'fixed') continue;
    const { driver, multSi } = resolveMimicDriver(j, index.jointMap);
    if (driver.type === 'fixed') continue;
    if (!activeIdx.has(driver.id)) {
      activeIdx.set(driver.id, activeJoints.length);
      activeJoints.push(driver);
    }
    contributions.push({ joint: j, driverCol: activeIdx.get(driver.id), mult: multSi });
  }

  // Build mutable pose initialized from initialPose / home
  const initValues = resolveJointValues(robot, initialPose, index);
  const pose = {};
  for (const j of robot.joints || []) {
    if (j.type === 'fixed' || j.mimic) continue;
    pose[j.id] = clampToLimits(j, initValues[j.id] ?? 0);
  }

  const useOri = Array.isArray(targetRpyRad) && targetRpyRad.length >= 3;
  const targetMat = mat4FromXyzRpy(targetPosMm, useOri ? targetRpyRad : [0, 0, 0]);
  const targetPosM = vec3Scale(targetPosMm, 0.001);
  const dim = useOri ? 6 : 3;
  const n = activeJoints.length;

  function evalPose(p) {
    const fk = computeForwardKinematics(robot, p);
    const tLink = fk.links[resolvedLinkId];
    const tTip = eeSpec ? mat4Mul(tLink, mat4FromTranslation(localOffsetMm)) : tLink;
    const tipPosMm = mat4GetTranslation(tTip);
    const tipPosM = vec3Scale(tipPosMm, 0.001);
    const posErrVecM = vec3Sub(targetPosM, tipPosM);
    const posErrorMm = vec3Len(posErrVecM) * 1000;
    const oriErrVec = useOri ? rotationErrorWorld(targetMat, tTip) : [0, 0, 0];
    const rotErrorRad = useOri ? vec3Len(oriErrVec) : 0;
    const err = useOri
      ? [posErrVecM[0], posErrVecM[1], posErrVecM[2], oriErrVec[0], oriErrVec[1], oriErrVec[2]]
      : [posErrVecM[0], posErrVecM[1], posErrVecM[2]];
    const cost = err.reduce((s, v) => s + v * v, 0);
    return { fk, tipPosMm, tipPosM, posErrorMm, rotErrorRad, err, cost };
  }

  let cur = evalPose(pose);
  let lambda = Math.max(1e-6, damping);
  let iterations = 0;

  while (iterations < maxIters) {
    const posOk = cur.posErrorMm <= tolMm;
    const oriOk = !useOri || cur.rotErrorRad <= tolRad;
    if (posOk && oriOk) break;
    if (n === 0) break;

    iterations++;

    // Build Jacobian J (dim x n) in SI units (m / rad for revolute, m / m for prismatic)
    const J = Array.from({ length: dim }, () => new Array(n).fill(0));
    for (const c of contributions) {
      const jk = cur.fk.joints[c.joint.id];
      if (!jk) continue;
      const axis = jk.axis;
      const col = c.driverCol;
      const m = c.mult;
      if (c.joint.type === 'revolute' || c.joint.type === 'continuous') {
        const jPosM = vec3Scale(jk.originMm, 0.001);
        const r = vec3Sub(cur.tipPosM, jPosM);
        const jv = vec3Cross(axis, r);
        J[0][col] += m * jv[0];
        J[1][col] += m * jv[1];
        J[2][col] += m * jv[2];
        if (useOri) {
          J[3][col] += m * axis[0];
          J[4][col] += m * axis[1];
          J[5][col] += m * axis[2];
        }
      } else if (c.joint.type === 'prismatic') {
        J[0][col] += m * axis[0];
        J[1][col] += m * axis[1];
        J[2][col] += m * axis[2];
      }
    }

    // Solve (J * J^T + lambda^2 * I) * y = err, then dq = J^T * y
    let accepted = false;
    for (let attempt = 0; attempt < 8; attempt++) {
      const lam2 = lambda * lambda;
      const JJt = Array.from({ length: dim }, (_, r) =>
        Array.from({ length: dim }, (_, c) => {
          let sum = r === c ? lam2 : 0;
          for (let k = 0; k < n; k++) sum += J[r][k] * J[c][k];
          return sum;
        })
      );
      const y = solveLinearSystem(JJt, cur.err);
      if (!y) {
        lambda *= 4;
        continue;
      }

      const candPose = { ...pose };
      let maxAbsDelta = 0;
      for (let k = 0; k < n; k++) {
        const j = activeJoints[k];
        let dq = 0;
        for (let r = 0; r < dim; r++) dq += J[r][k] * y[r];
        if (j.type === 'prismatic') {
          // dq is in meters -> convert to mm and clamp
          let dqMm = clamp(dq * 1000, -maxStepMm, maxStepMm);
          const next = clampToLimits(j, candPose[j.id] + dqMm);
          maxAbsDelta = Math.max(maxAbsDelta, Math.abs(next - candPose[j.id]));
          candPose[j.id] = next;
        } else {
          let dqRad = clamp(dq, -maxStepRad, maxStepRad);
          const next = clampToLimits(j, candPose[j.id] + dqRad);
          maxAbsDelta = Math.max(maxAbsDelta, Math.abs(next - candPose[j.id]));
          candPose[j.id] = next;
        }
      }

      if (maxAbsDelta < 1e-12) {
        accepted = false;
        break;
      }

      const cand = evalPose(candPose);
      if (cand.cost <= cur.cost + 1e-12) {
        Object.assign(pose, candPose);
        cur = cand;
        lambda = Math.max(1e-5, lambda * 0.6);
        accepted = true;
        break;
      }
      lambda = Math.min(100, lambda * 3);
    }

    if (!accepted) break;
  }

  // Populate final mimic values in returned pose
  const finalValues = resolveJointValues(robot, pose, index);
  const fullPose = {};
  for (const j of robot.joints || []) {
    if (j.type === 'fixed') continue;
    fullPose[j.id] = finalValues[j.id];
  }

  const converged = cur.posErrorMm <= tolMm && (!useOri || cur.rotErrorRad <= tolRad);
  return {
    pose: fullPose,
    converged,
    posErrorMm: cur.posErrorMm,
    rotErrorRad: cur.rotErrorRad,
    iterations,
    finalPosMm: cur.tipPosMm,
  };
}

// ---------------------------------------------------------------------------
// 3. 2D Convex Hull, CoM & Support Polygon Stability
// ---------------------------------------------------------------------------

export function computeConvexHull2D(points) {
  if (!Array.isArray(points) || points.length === 0) return [];
  const pts = points
    .filter((p) => Array.isArray(p) && p.length >= 2 && isFiniteNum(p[0]) && isFiniteNum(p[1]))
    .map((p) => [p[0], p[1]])
    .sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]));

  // Deduplicate near-identical points
  const uniq = [];
  for (const p of pts) {
    const prev = uniq[uniq.length - 1];
    if (!prev || Math.abs(p[0] - prev[0]) > 1e-9 || Math.abs(p[1] - prev[1]) > 1e-9) {
      uniq.push(p);
    }
  }
  if (uniq.length <= 2) return uniq;

  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);

  const lower = [];
  for (const p of uniq) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
      lower.pop();
    }
    lower.push(p);
  }
  const upper = [];
  for (let i = uniq.length - 1; i >= 0; i--) {
    const p = uniq[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
      upper.pop();
    }
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper); // CCW order
}

function resolvePayloads(robot, payloadsOverride, fk) {
  const source = payloadsOverride !== undefined ? (payloadsOverride || {}) : (robot.payloads || {});
  const linkIds = new Set((robot.links || []).map((l) => l.id));
  const eeMap = new Map((robot.endEffectors || []).map((ee) => [ee.name, ee]));
  const items = [];

  for (const [key, spec] of Object.entries(source)) {
    if (!spec || typeof spec !== 'object' || !isFiniteNum(spec.massKg) || spec.massKg <= 0) continue;
    let linkId = null;
    let localComMm = toVec3(spec.comMm, [0, 0, 0]);
    const target = spec.link || key;
    if (linkIds.has(target)) {
      linkId = target;
    } else if (eeMap.has(target)) {
      const ee = eeMap.get(target);
      linkId = ee.link;
      if (!Array.isArray(spec.comMm)) localComMm = toVec3(ee.offsetMm, [0, 0, 0]);
    }
    if (!linkId || !fk.links[linkId]) continue;
    items.push({
      key,
      link: linkId,
      massKg: spec.massKg,
      localComMm,
      comWorldMm: transformPoint(fk.links[linkId], localComMm),
    });
  }
  return items;
}

// Errors of the robot file, and of the payloads when the caller sends its own.
function collectInputErrors(robot, payloadsOverride) {
  const errors = [...(robot.inputErrors || [])];
  if (payloadsOverride) {
    const linkIds = new Set((robot.links || []).map((l) => l.id));
    const eeNames = new Set((robot.endEffectors || []).map((ee) => ee.name));
    for (const [key, spec] of Object.entries(payloadsOverride)) errors.push(...payloadErrors(key, spec, linkIds, eeNames));
  }
  return errors;
}

export function computeCenterOfMassAndStability(robot, pose = {}, payloads = undefined) {
  const fk = computeForwardKinematics(robot, pose);
  const linkCoMs = Object.create(null);
  const payloadCoMs = Object.create(null);

  let totalMassKg = 0;
  let wx = 0, wy = 0, wz = 0;

  for (const link of robot.links || []) {
    const t = fk.links[link.id];
    if (!t) continue;
    const comWorldMm = transformPoint(t, link.comMm || [0, 0, 0]);
    const mass = isFiniteNum(link.massKg) ? link.massKg : 0;
    linkCoMs[link.id] = { massKg: mass, comWorldMm };
    totalMassKg += mass;
    wx += mass * comWorldMm[0];
    wy += mass * comWorldMm[1];
    wz += mass * comWorldMm[2];
  }

  const activePayloads = resolvePayloads(robot, payloads, fk);
  for (const p of activePayloads) {
    payloadCoMs[p.key] = { link: p.link, massKg: p.massKg, comWorldMm: p.comWorldMm };
    totalMassKg += p.massKg;
    wx += p.massKg * p.comWorldMm[0];
    wy += p.massKg * p.comWorldMm[1];
    wz += p.massKg * p.comWorldMm[2];
  }

  const comWorldMm = totalMassKg > 0 ? [wx / totalMassKg, wy / totalMassKg, wz / totalMassKg] : [0, 0, 0];
  const comGroundMm = [comWorldMm[0], comWorldMm[1]];

  // Collect support polygon points (explicit polygon or link contact points)
  let rawSupport2D = [];
  if (Array.isArray(robot.supportPolygonMm) && robot.supportPolygonMm.length >= 3) {
    const rootTransform = fk.roots.length > 0 ? fk.links[fk.roots[0]] : mat4Identity();
    rawSupport2D = robot.supportPolygonMm.map((pt) => {
      const w = transformPoint(rootTransform, [pt[0], pt[1], 0]);
      return [w[0], w[1]];
    });
  } else {
    for (const link of robot.links || []) {
      if (!Array.isArray(link.supportContactPointsMm) || link.supportContactPointsMm.length === 0) continue;
      const t = fk.links[link.id];
      if (!t) continue;
      for (const pt of link.supportContactPointsMm) {
        const w = transformPoint(t, pt);
        rawSupport2D.push([w[0], w[1]]);
      }
    }
  }

  const hull = computeConvexHull2D(rawSupport2D);
  let tipMarginMm = null;
  let stable = null;
  let worstTipAxis = null;

  if (hull.length >= 3 && totalMassKg > 0) {
    tipMarginMm = Infinity;
    for (let i = 0; i < hull.length; i++) {
      const a = hull[i];
      const b = hull[(i + 1) % hull.length];
      const ex = b[0] - a[0];
      const ey = b[1] - a[1];
      const len = Math.hypot(ex, ey);
      if (len < EPS) continue;
      // Inward normal for CCW polygon
      const nx = -ey / len;
      const ny = ex / len;
      const dist = (comGroundMm[0] - a[0]) * nx + (comGroundMm[1] - a[1]) * ny;
      if (dist < tipMarginMm) {
        tipMarginMm = dist;
        worstTipAxis = {
          edge: [a, b],
          normal: [-nx, -ny], // outward tipping direction
          distanceMm: dist,
        };
      }
    }
    if (!Number.isFinite(tipMarginMm)) tipMarginMm = null;
    else stable = tipMarginMm >= 0;
  }

  return {
    totalMassKg,
    comWorldMm,
    comGroundMm,
    linkCoMs,
    payloadCoMs,
    supportPolygonMm: hull,
    tipMarginMm,
    stable,
    worstTipAxis,
    linksWithoutMass: (robot.links || [])
      .filter((l) => !(l.massKg > 0) && (l.parts?.length > 0 || l.visuals?.length > 0))
      .map((l) => l.id),
    inputErrors: collectInputErrors(robot, payloads),
  };
}

// ---------------------------------------------------------------------------
// 4. Static & Gravity Torque Envelope (Exact Backward Newton-Euler / Static RNEA)
// ---------------------------------------------------------------------------

export function computeGravityTorques(robot, pose = {}, opts = {}) {
  const { gravity = [0, 0, -9.81], payloads = undefined } = opts || {};
  const index = buildTreeIndex(robot);
  const fk = computeForwardKinematics(robot, pose);
  const activePayloads = resolvePayloads(robot, payloads, fk);

  const payloadsByLink = new Map();
  for (const p of activePayloads) {
    if (!payloadsByLink.has(p.link)) payloadsByLink.set(p.link, []);
    payloadsByLink.get(p.link).push(p);
  }

  // Build topological order via BFS from roots, then sweep backwards
  const topo = [];
  const queue = [...index.roots];
  const seen = new Set(queue);
  while (queue.length > 0) {
    const id = queue.shift();
    topo.push(id);
    for (const j of index.parentToJoints.get(id) || []) {
      if (!seen.has(j.child)) {
        seen.add(j.child);
        queue.push(j.child);
      }
    }
  }

  // Net required force (N) and moment (N*m) applied ON each link AT its link origin (world frame)
  const netF = new Map();
  const netM = new Map();
  const jointResults = Object.create(null);

  function rateJoint(j, required) {
    const absRequired = Math.abs(required);
    const positive = (v) => (isFiniteNum(v) && v > 0 ? v : null); // URDF files write 0 for "not given"
    const spec = lookupActuatorSpec(robot.actuatorCatalog, j.actuator);
    const rating = j.type !== 'prismatic' && spec ? spec : {};
    const continuousLimit = positive(j.limits?.continuousTorqueNm) ?? positive(rating.continuousTorqueNm);
    const peakLimit = positive(j.limits?.peakTorqueNm) ?? positive(j.limits?.effort) ?? positive(rating.peakTorqueNm);

    let status = 'ok';
    let reason = null;
    if (j.type === 'fixed') {
      status = 'skipped';
      reason = 'fixed joint';
    } else if (continuousLimit === null && peakLimit === null) {
      status = j.mimic?.joint ? 'skipped' : 'unknown';
      reason = j.mimic?.joint
        ? `driven by ${j.mimic.joint}, whose load includes this joint`
        : `no ${j.type === 'prismatic' ? 'force' : 'torque'} limit given${j.actuator ? ` (actuator "${typeof j.actuator === 'string' ? j.actuator : j.actuator?.name ?? '?'}" has no rating)` : ''}`;
    } else if (peakLimit !== null && absRequired > peakLimit) {
      status = 'fail';
    } else if (continuousLimit !== null && absRequired > 0.8 * continuousLimit) {
      status = 'warn';
    }
    return {
      required,
      absRequired,
      continuousLimit,
      peakLimit,
      continuousUtilization: continuousLimit !== null ? absRequired / continuousLimit : null,
      peakUtilization: peakLimit !== null ? absRequired / peakLimit : null,
      status,
      reason,
    };
  }

  for (let i = topo.length - 1; i >= 0; i--) {
    const linkId = topo[i];
    const link = index.linkMap.get(linkId);
    const tLink = fk.links[linkId];
    if (!link || !tLink) continue;

    const pLinkM = vec3Scale(mat4GetTranslation(tLink), 0.001);
    let fSum = [0, 0, 0];
    let mSum = [0, 0, 0];

    // Own gravity reaction (static equilibrium: F_req = -m*g, M_req = -(r_com x m*g))
    const mass = isFiniteNum(link.massKg) ? link.massKg : 0;
    if (mass !== 0) {
      const comWorldM = vec3Scale(transformPoint(tLink, link.comMm || [0, 0, 0]), 0.001);
      const rCom = vec3Sub(comWorldM, pLinkM);
      const fReq = vec3Scale(gravity, -mass);
      fSum = vec3Add(fSum, fReq);
      mSum = vec3Add(mSum, vec3Cross(rCom, fReq));
    }

    // Attached payloads
    for (const p of payloadsByLink.get(linkId) || []) {
      const comWorldM = vec3Scale(p.comWorldMm, 0.001);
      const rCom = vec3Sub(comWorldM, pLinkM);
      const fReq = vec3Scale(gravity, -p.massKg);
      fSum = vec3Add(fSum, fReq);
      mSum = vec3Add(mSum, vec3Cross(rCom, fReq));
    }

    // Accumulate child joint wrenches into this link
    for (const j of index.parentToJoints.get(linkId) || []) {
      const childF = netF.get(j.child) || [0, 0, 0];
      const childM = netM.get(j.child) || [0, 0, 0];
      const jk = fk.joints[j.id];
      const tChild = fk.links[j.child];
      if (!jk || !tChild) continue;

      const pChildM = vec3Scale(mat4GetTranslation(tChild), 0.001);
      const pJointM = vec3Scale(jk.originMm, 0.001);

      // Shift child wrench from child link origin to joint origin
      const jF = childF;
      const jM = vec3Add(childM, vec3Cross(vec3Sub(pChildM, pJointM), childF));

      // Project onto joint world axis
      let required = 0;
      const unit = j.type === 'prismatic' ? 'N' : 'Nm';
      if (j.type === 'revolute' || j.type === 'continuous') {
        required = vec3Dot(jM, jk.axis);
      } else if (j.type === 'prismatic') {
        required = vec3Dot(jF, jk.axis);
      }

      jointResults[j.id] = {
        id: j.id,
        name: j.name,
        type: j.type,
        unit,
        ...rateJoint(j, required),
        forceWorldN: jF,
        momentWorldNm: jM,
      };

      // Shift joint wrench to parent link origin
      fSum = vec3Add(fSum, jF);
      mSum = vec3Add(mSum, vec3Add(jM, vec3Cross(vec3Sub(pJointM, pLinkM), jF)));
    }

    netF.set(linkId, fSum);
    netM.set(linkId, mSum);
  }

  // A mimic joint has no motor of its own: its driver carries the load through the coupling
  // (virtual work), e.g. the second stage of a cascade lift doubles the force on the first.
  const reflected = new Map();
  for (const j of robot.joints || []) {
    if (!j.mimic?.joint || !jointResults[j.id]) continue;
    const { driver, multSi } = resolveMimicDriver(j, index.jointMap);
    if (driver === j || !jointResults[driver.id]) continue;
    reflected.set(driver, (reflected.get(driver) || 0) + multSi * jointResults[j.id].required);
  }
  for (const [driver, extra] of reflected) {
    Object.assign(jointResults[driver.id], rateJoint(driver, jointResults[driver.id].required + extra));
  }

  let okCount = 0;
  let warnCount = 0;
  let failCount = 0;
  let unknownCount = 0;
  let worstJointId = null;
  let worstScore = -1;
  let worstStatus = 'skipped';
  const statusRank = { skipped: -1, ok: 0, unknown: 1, warn: 2, fail: 3 };

  for (const res of Object.values(jointResults)) {
    if (res.status === 'skipped') continue; // no motor to rate
    if (res.status === 'fail') failCount++;
    else if (res.status === 'warn') warnCount++;
    else if (res.status === 'ok') okCount++;
    else unknownCount++;
    const score = (res.peakUtilization ?? res.continuousUtilization ?? 0);
    if (
      statusRank[res.status] > statusRank[worstStatus] ||
      (statusRank[res.status] === statusRank[worstStatus] && score > worstScore)
    ) {
      worstStatus = res.status;
      worstScore = score;
      worstJointId = res.id;
    }
  }

  return {
    gravity: [...gravity],
    joints: jointResults,
    summary: {
      okCount,
      warnCount,
      failCount,
      unknownCount,
      checkedCount: okCount + warnCount + failCount,
      totalCount: okCount + warnCount + failCount + unknownCount,
      worstJointId,
      worstStatus,
    },
    inputErrors: collectInputErrors(robot, payloads),
  };
}

// ---------------------------------------------------------------------------
// 5. Zero-Dependency XML Helpers & URDF Import / Export
// ---------------------------------------------------------------------------

function xmlEscape(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function xmlUnescape(str) {
  return String(str)
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
}

function parseXml(xmlString) {
  if (typeof xmlString !== 'string') {
    throw new Error('XML input must be a string');
  }
  const src = xmlString
    .replace(/^\uFEFF/, '')
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '');

  const root = { tag: '#root', attrs: {}, children: [] };
  const stack = [root];
  const tagRe = /<\/?([A-Za-z_][\w:.-]*)((?:\s+[A-Za-z_][\w:.-]*\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;
  const attrRe = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

  let m;
  while ((m = tagRe.exec(src)) !== null) {
    const full = m[0];
    const tag = m[1];
    const attrStr = m[2] || '';
    const selfClose = m[3] === '/';

    if (full.startsWith('</')) {
      if (stack.length <= 1 || stack[stack.length - 1].tag !== tag) {
        throw new Error(`Malformed XML: unexpected closing tag </${tag}>`);
      }
      stack.pop();
      continue;
    }

    const attrs = {};
    attrRe.lastIndex = 0;
    let am;
    while ((am = attrRe.exec(attrStr)) !== null) {
      attrs[am[1]] = xmlUnescape(am[2] !== undefined ? am[2] : am[3]);
    }

    const node = { tag, attrs, children: [] };
    stack[stack.length - 1].children.push(node);
    if (!selfClose) {
      stack.push(node);
    }
  }

  if (stack.length !== 1) {
    throw new Error(`Malformed XML: unclosed tag <${stack[stack.length - 1].tag}>`);
  }
  return root.children;
}

function xmlChild(node, tag) {
  return node.children.find((c) => c.tag === tag) || null;
}

function xmlChildren(node, tag) {
  return node.children.filter((c) => c.tag === tag);
}

function parseNums(str, fallback = []) {
  if (typeof str !== 'string') return [...fallback];
  const parts = str.trim().split(/\s+/).filter(Boolean).map(Number);
  return parts.length > 0 && parts.every(Number.isFinite) ? parts : [...fallback];
}

function fmtNum(v, digits = 6) {
  if (!Number.isFinite(v)) return '0';
  const rounded = Math.abs(v) < 1e-12 ? 0 : Number(v.toFixed(digits));
  return String(rounded);
}

function fmtVec(v, digits = 6) {
  return v.map((x) => fmtNum(x, digits)).join(' ');
}

export function parseUrdf(xmlString) {
  const nodes = parseXml(xmlString);
  const robotNode = nodes.find((n) => n.tag === 'robot');
  if (!robotNode) {
    throw new Error('URDF missing <robot> root element');
  }

  const links = [];
  for (const ln of xmlChildren(robotNode, 'link')) {
    const name = ln.attrs.name || '';
    if (!name) continue;
    const inertial = xmlChild(ln, 'inertial');
    let massKg = 0;
    let comMm = [0, 0, 0];
    let inertiaKgM2 = { ixx: 0, iyy: 0, izz: 0, ixy: 0, ixz: 0, iyz: 0 };

    if (inertial) {
      const massNode = xmlChild(inertial, 'mass');
      if (massNode && Number.isFinite(Number(massNode.attrs.value))) {
        massKg = Number(massNode.attrs.value);
      }
      const originNode = xmlChild(inertial, 'origin');
      if (originNode?.attrs.xyz) {
        comMm = vec3Scale(parseNums(originNode.attrs.xyz, [0, 0, 0]), 1000);
      }
      const inertiaNode = xmlChild(inertial, 'inertia');
      const inertialRpy = parseNums(originNode?.attrs.rpy, [0, 0, 0]);
      if (inertiaNode) {
        inertiaKgM2 = {
          ixx: Number(inertiaNode.attrs.ixx) || 0,
          iyy: Number(inertiaNode.attrs.iyy) || 0,
          izz: Number(inertiaNode.attrs.izz) || 0,
          ixy: Number(inertiaNode.attrs.ixy) || 0,
          ixz: Number(inertiaNode.attrs.ixz) || 0,
          iyz: Number(inertiaNode.attrs.iyz) || 0,
        };
        // The tensor is given in the inertial frame; robot-tree stores it in link axes.
        if (inertialRpy.some((a) => a !== 0)) {
          inertiaKgM2 = rotateInertia3(inertiaKgM2, mat4FromXyzRpy([0, 0, 0], inertialRpy));
        }
      }
    }

    const parts = [];
    const visuals = [];
    let material = null;
    for (const vn of xmlChildren(ln, 'visual')) {
      const geom = xmlChild(vn, 'geometry');
      const mesh = geom ? xmlChild(geom, 'mesh') : null;
      const origin = xmlChild(vn, 'origin');
      const mat = xmlChild(vn, 'material');
      if (mat?.attrs.name && !material) material = mat.attrs.name;
      if (mesh?.attrs.filename) {
        parts.push(mesh.attrs.filename);
        visuals.push({
          mesh: mesh.attrs.filename,
          xyzMm: origin?.attrs.xyz ? vec3Scale(parseNums(origin.attrs.xyz, [0, 0, 0]), 1000) : [0, 0, 0],
          rpyRad: origin?.attrs.rpy ? parseNums(origin.attrs.rpy, [0, 0, 0]) : [0, 0, 0],
          ...(mesh.attrs.scale ? { scale: parseNums(mesh.attrs.scale, [1, 1, 1]) } : {}),
        });
      }
    }

    const collisions = [];
    for (const cn of xmlChildren(ln, 'collision')) {
      const geom = xmlChild(cn, 'geometry');
      const mesh = geom ? xmlChild(geom, 'mesh') : null;
      const origin = xmlChild(cn, 'origin');
      if (mesh?.attrs.filename) {
        collisions.push({
          mesh: mesh.attrs.filename,
          xyzMm: origin?.attrs.xyz ? vec3Scale(parseNums(origin.attrs.xyz, [0, 0, 0]), 1000) : [0, 0, 0],
          rpyRad: origin?.attrs.rpy ? parseNums(origin.attrs.rpy, [0, 0, 0]) : [0, 0, 0],
          ...(mesh.attrs.scale ? { scale: parseNums(mesh.attrs.scale, [1, 1, 1]) } : {}),
        });
      }
    }

    const linkObj = {
      id: name,
      name,
      parts,
      massKg,
      comMm,
      inertiaKgM2,
      material,
    };
    if (visuals.length) linkObj.visuals = visuals;
    if (collisions.length) linkObj.collisions = collisions;
    links.push(linkObj);
  }

  const joints = [];
  const inputErrors = [];
  const inputWarnings = [];
  for (const jn of xmlChildren(robotNode, 'joint')) {
    const name = jn.attrs.name || '';
    const type = (jn.attrs.type || 'fixed').toLowerCase();
    const parentNode = xmlChild(jn, 'parent');
    const childNode = xmlChild(jn, 'child');
    if (!name || !parentNode?.attrs.link || !childNode?.attrs.link) {
      inputErrors.push(`Joint "${name}" has no ${!name ? 'name' : !parentNode?.attrs.link ? 'parent link' : 'child link'} and was left out`);
      continue;
    }
    if (!VALID_JOINT_TYPES.has(type)) inputWarnings.push(`Joint "${name}": type "${type}" is not supported and was taken as fixed`);

    const originNode = xmlChild(jn, 'origin');
    const xyzM = originNode?.attrs.xyz ? parseNums(originNode.attrs.xyz, [0, 0, 0]) : [0, 0, 0];
    const rpyRad = originNode?.attrs.rpy ? parseNums(originNode.attrs.rpy, [0, 0, 0]) : [0, 0, 0];
    const axisNode = xmlChild(jn, 'axis');
    const axis = axisNode?.attrs.xyz ? parseNums(axisNode.attrs.xyz, [0, 0, 1]) : [1, 0, 0];

    const isPrismatic = type === 'prismatic';
    const jointObj = {
      id: name,
      name,
      type: VALID_JOINT_TYPES.has(type) ? type : 'fixed',
      parent: parentNode.attrs.link,
      child: childNode.attrs.link,
      origin: {
        xyzMm: vec3Scale(xyzM, 1000),
        rpyRad,
      },
      axis: vec3Normalize(axis),
    };

    const limitNode = xmlChild(jn, 'limit');
    if (limitNode) {
      const limits = {};
      const linScale = isPrismatic ? 1000 : 1;
      if (limitNode.attrs.lower !== undefined && Number.isFinite(Number(limitNode.attrs.lower))) {
        limits.lower = Number(limitNode.attrs.lower) * linScale;
      }
      if (limitNode.attrs.upper !== undefined && Number.isFinite(Number(limitNode.attrs.upper))) {
        limits.upper = Number(limitNode.attrs.upper) * linScale;
      }
      if (limitNode.attrs.velocity !== undefined && Number.isFinite(Number(limitNode.attrs.velocity))) {
        limits.velocity = Number(limitNode.attrs.velocity) * linScale;
      }
      if (limitNode.attrs.effort !== undefined && Number.isFinite(Number(limitNode.attrs.effort))) {
        limits.effort = Number(limitNode.attrs.effort);
      }
      jointObj.limits = limits;
    }

    const mimicNode = xmlChild(jn, 'mimic');
    if (mimicNode?.attrs.joint) {
      const linScale = isPrismatic ? 1000 : 1;
      // The multiplier is still in SI units here; it is converted below once the driver's type is known.
      jointObj.mimic = {
        joint: mimicNode.attrs.joint,
        multiplier: mimicNode.attrs.multiplier !== undefined ? Number(mimicNode.attrs.multiplier) : 1,
        offset: mimicNode.attrs.offset !== undefined ? Number(mimicNode.attrs.offset) * linScale : 0,
      };
    }

    joints.push(jointObj);
  }

  const parsedByName = new Map(joints.map((j) => [j.name, j]));
  for (const j of joints) {
    if (j.mimic) j.mimic.multiplier *= siScale(parsedByName.get(j.mimic.joint)) / siScale(j);
  }

  const robot = normalizeRobotTree({
    type: ROBOT_SCHEMA_TYPE,
    version: ROBOT_SCHEMA_VERSION,
    name: robotNode.attrs.name || 'robot',
    links,
    joints,
  });
  if (inputErrors.length > 0) robot.inputErrors = [...inputErrors, ...(robot.inputErrors || [])];
  if (inputWarnings.length > 0) robot.inputWarnings = [...inputWarnings, ...(robot.inputWarnings || [])];
  return robot;
}

function mat4ToRpy(m) {
  const sp = clamp(-m[2], -1, 1);
  const pitch = Math.asin(sp);
  if (Math.abs(sp) > 1 - 1e-12) {
    // Gimbal lock: put the whole rotation about the shared axis into yaw.
    return [0, pitch, Math.atan2(-m[4], m[5])];
  }
  return [Math.atan2(m[6], m[10]), pitch, Math.atan2(m[1], m[0])];
}

function mat4RigidInverse(m) {
  const out = mat4Identity();
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) out[c * 4 + r] = m[r * 4 + c];
    out[12 + r] = -(m[r * 4] * m[12] + m[r * 4 + 1] * m[13] + m[r * 4 + 2] * m[14]);
  }
  return out;
}

/**
 * Matrices that carry each link's meshes, as loaded, to `pose`. CAD meshes are drawn in the
 * assembly frame at the home pose, so they move by FK(pose) * inverse(FK(home)) and stay put at
 * home. Meshes of an imported URDF are in link axes and move by FK(pose).
 */
export function computeMeshTransforms(robot, pose = {}) {
  const posed = computeForwardKinematics(robot, pose).links;
  const home = computeForwardKinematics(robot, {}).links;
  const out = {};
  for (const link of robot.links || []) {
    out[link.id] = link.visuals?.length ? posed[link.id] : mat4Mul(posed[link.id], mat4RigidInverse(home[link.id]));
  }
  return out;
}

/**
 * Where each link's meshes sit in the link frame, for URDF and MJCF export.
 * A URDF import keeps its own <visual>/<collision> placement and scale. Otherwise `parts` are
 * CAD meshes in mm, all drawn in the shared assembly frame at the home pose, so they need the
 * inverse of the link's home transform and a mm -> m scale.
 */
function makeMeshPlacer(robot, meshFile) {
  const home = computeForwardKinematics(robot, {}).links;
  const file = typeof meshFile === 'function' ? (p) => meshFile(p) || p : (p) => p;
  return (link) => {
    if (Array.isArray(link.visuals) && link.visuals.length > 0) {
      const own = (list) => list.map((v) => ({
        mesh: file(v.mesh), xyzMm: toVec3(v.xyzMm), rpyRad: toVec3(v.rpyRad), scale: v.scale || null,
      }));
      return { visuals: own(link.visuals), collisions: own(link.collisions || []) };
    }
    const inv = home[link.id] ? mat4RigidInverse(home[link.id]) : mat4Identity();
    const placed = (link.parts || []).map((part) => ({
      mesh: file(part), xyzMm: mat4GetTranslation(inv), rpyRad: mat4ToRpy(inv), scale: [0.001, 0.001, 0.001],
    }));
    return { visuals: placed, collisions: placed };
  };
}

export function exportUrdf(robot, opts = {}) {
  const { name = robot.name || 'robot', meshPrefix = '', meshFile = null } = opts || {};
  const placeMeshes = makeMeshPlacer(robot, meshFile);
  const lines = [
    '<?xml version="1.0"?>',
    `<robot name="${xmlEscape(name)}">`,
  ];

  for (const link of robot.links || []) {
    lines.push(`  <link name="${xmlEscape(link.id)}">`);
    const mass = isFiniteNum(link.massKg) ? link.massKg : 0;
    const comM = vec3Scale(link.comMm || [0, 0, 0], 0.001);
    const I = normalizeInertia(link.inertiaKgM2);
    lines.push('    <inertial>');
    lines.push(`      <origin xyz="${fmtVec(comM)}" rpy="0 0 0"/>`);
    lines.push(`      <mass value="${fmtNum(mass)}"/>`);
    lines.push(
      `      <inertia ixx="${fmtNum(I.ixx, 12)}" ixy="${fmtNum(I.ixy, 12)}" ixz="${fmtNum(I.ixz, 12)}" ` +
      `iyy="${fmtNum(I.iyy, 12)}" iyz="${fmtNum(I.iyz, 12)}" izz="${fmtNum(I.izz, 12)}"/>`
    );
    lines.push('    </inertial>');

    const placed = placeMeshes(link);
    for (const [tag, list] of [['visual', placed.visuals], ['collision', placed.collisions]]) {
      for (const g of list) {
        const scale = g.scale ? ` scale="${fmtVec(g.scale)}"` : '';
        lines.push(`    <${tag}>`);
        lines.push(`      <origin xyz="${fmtVec(vec3Scale(g.xyzMm, 0.001))}" rpy="${fmtVec(g.rpyRad)}"/>`);
        lines.push('      <geometry>');
        lines.push(`        <mesh filename="${xmlEscape(`${meshPrefix}${g.mesh}`)}"${scale}/>`);
        lines.push('      </geometry>');
        if (tag === 'visual' && link.material) {
          lines.push(`      <material name="${xmlEscape(link.material)}"/>`);
        }
        lines.push(`    </${tag}>`);
      }
    }

    lines.push('  </link>');
  }

  const { jointMap } = buildTreeIndex(robot);
  for (const j of robot.joints || []) {
    const isPrismatic = j.type === 'prismatic';
    const linScale = isPrismatic ? 0.001 : 1;
    // URDF rejects a revolute joint without <limit>; one with no range is a continuous joint.
    const urdfType = j.type === 'revolute' && !isFiniteNum(j.limits?.lower) && !isFiniteNum(j.limits?.upper)
      ? 'continuous'
      : j.type;
    const xyzM = vec3Scale(j.origin?.xyzMm || [0, 0, 0], 0.001);
    const rpy = j.origin?.rpyRad || [0, 0, 0];
    const axis = vec3Normalize(j.axis || [0, 0, 1]);

    lines.push(`  <joint name="${xmlEscape(j.id)}" type="${xmlEscape(urdfType)}">`);
    lines.push(`    <parent link="${xmlEscape(j.parent)}"/>`);
    lines.push(`    <child link="${xmlEscape(j.child)}"/>`);
    lines.push(`    <origin xyz="${fmtVec(xyzM)}" rpy="${fmtVec(rpy)}"/>`);
    if (j.type !== 'fixed') {
      lines.push(`    <axis xyz="${fmtVec(axis)}"/>`);
    }
    if (j.limits && j.type !== 'fixed') {
      const attrs = [];
      if (isFiniteNum(j.limits.lower) && j.type !== 'continuous') {
        attrs.push(`lower="${fmtNum(j.limits.lower * linScale)}"`);
      }
      if (isFiniteNum(j.limits.upper) && j.type !== 'continuous') {
        attrs.push(`upper="${fmtNum(j.limits.upper * linScale)}"`);
      }
      const effort = isFiniteNum(j.limits.effort)
        ? j.limits.effort
        : (isFiniteNum(j.limits.peakTorqueNm) ? j.limits.peakTorqueNm : 0);
      const velocity = isFiniteNum(j.limits.velocity) ? j.limits.velocity * linScale : 0;
      attrs.push(`effort="${fmtNum(effort)}"`);
      attrs.push(`velocity="${fmtNum(velocity)}"`);
      lines.push(`    <limit ${attrs.join(' ')}/>`);
    }
    if (j.mimic?.joint) {
      const mult = (isFiniteNum(j.mimic.multiplier) ? j.mimic.multiplier : 1)
        * linScale / siScale(jointMap.get(j.mimic.joint));
      const off = (isFiniteNum(j.mimic.offset) ? j.mimic.offset : 0) * linScale;
      lines.push(`    <mimic joint="${xmlEscape(j.mimic.joint)}" multiplier="${fmtNum(mult)}" offset="${fmtNum(off)}"/>`);
    }
    lines.push('  </joint>');
  }

  lines.push('</robot>');
  return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// 6. MuJoCo MJCF Export
// ---------------------------------------------------------------------------

export function exportMjcf(robot, opts = {}) {
  const {
    name = robot.name || 'robot',
    meshDir = 'meshes',
    gravity = [0, 0, -9.81],
    actuatorType = 'position',
    meshFile = null,
  } = opts || {};

  const index = buildTreeIndex(robot);
  const placeMeshes = makeMeshPlacer(robot, meshFile);
  const lines = [
    `<mujoco model="${xmlEscape(name)}">`,
    `  <compiler angle="radian" coordinate="local" meshdir="${xmlEscape(meshDir)}"/>`,
    `  <option gravity="${fmtVec(gravity)}" integrator="implicitfast"/>`,
    '  <asset>',
  ];

  const meshNames = new Map();
  const usedMeshNames = new Set();
  const meshKey = (g) => `${g.mesh}|${g.scale ? fmtVec(g.scale) : ''}`;
  for (const link of robot.links || []) {
    for (const g of placeMeshes(link).visuals) {
      const key = meshKey(g);
      if (meshNames.has(key)) continue;
      const clean = g.mesh.replace(/[^A-Za-z0-9_]/g, '_') || 'mesh';
      let mName = clean;
      for (let n = 2; usedMeshNames.has(mName); n++) mName = `${clean}_${n}`;
      usedMeshNames.add(mName);
      meshNames.set(key, mName);
      const scale = g.scale ? ` scale="${fmtVec(g.scale)}"` : '';
      lines.push(`    <mesh name="${xmlEscape(mName)}" file="${xmlEscape(g.mesh)}"${scale}/>`);
    }
  }
  lines.push('  </asset>');
  lines.push('  <worldbody>');

  function emitBody(linkId, incomingJoint, indent) {
    const link = index.linkMap.get(linkId);
    if (!link) return;
    const pad = ' '.repeat(indent);

    if (incomingJoint) {
      const posM = vec3Scale(incomingJoint.origin?.xyzMm || [0, 0, 0], 0.001);
      const tOrigin = mat4FromXyzRpy([0, 0, 0], incomingJoint.origin?.rpyRad || [0, 0, 0]);
      const quat = mat4ToQuat(tOrigin);
      lines.push(`${pad}<body name="${xmlEscape(link.id)}" pos="${fmtVec(posM)}" quat="${fmtVec(quat)}">`);
    } else {
      lines.push(`${pad}<body name="${xmlEscape(link.id)}" pos="0 0 0">`);
    }

    const inner = pad + '  ';
    const mass = isFiniteNum(link.massKg) ? link.massKg : 0;
    const comM = vec3Scale(link.comMm || [0, 0, 0], 0.001);
    const I = normalizeInertia(link.inertiaKgM2);
    if (mass > 0) {
      const fullInertia = [I.ixx, I.iyy, I.izz, I.ixy, I.ixz, I.iyz];
      lines.push(
        `${inner}<inertial pos="${fmtVec(comM)}" mass="${fmtNum(mass)}" fullinertia="${fmtVec(fullInertia, 12)}"/>`
      );
    }

    if (incomingJoint && incomingJoint.type !== 'fixed') {
      const isPrismatic = incomingJoint.type === 'prismatic';
      const mjType = isPrismatic ? 'slide' : 'hinge';
      const linScale = isPrismatic ? 0.001 : 1;
      const axis = vec3Normalize(incomingJoint.axis || [0, 0, 1]);
      const attrs = [
        `name="${xmlEscape(incomingJoint.id)}"`,
        `type="${mjType}"`,
        `axis="${fmtVec(axis)}"`,
      ];
      if (incomingJoint.type !== 'continuous' && isFiniteNum(incomingJoint.limits?.lower) && isFiniteNum(incomingJoint.limits?.upper)) {
        attrs.push(`limited="true"`);
        attrs.push(`range="${fmtNum(incomingJoint.limits.lower * linScale)} ${fmtNum(incomingJoint.limits.upper * linScale)}"`);
      } else {
        attrs.push(`limited="false"`);
      }
      lines.push(`${inner}<joint ${attrs.join(' ')}/>`);
    }

    for (const g of placeMeshes(link).visuals) {
      const mName = meshNames.get(meshKey(g));
      const quat = mat4ToQuat(mat4FromXyzRpy([0, 0, 0], g.rpyRad));
      lines.push(
        `${inner}<geom name="${xmlEscape(link.id + '_' + mName)}" type="mesh" mesh="${xmlEscape(mName)}" ` +
        `pos="${fmtVec(vec3Scale(g.xyzMm, 0.001))}" quat="${fmtVec(quat)}"/>`
      );
    }

    for (const childJoint of index.parentToJoints.get(linkId) || []) {
      emitBody(childJoint.child, childJoint, indent + 2);
    }

    lines.push(`${pad}</body>`);
  }

  for (const rootId of index.roots) {
    emitBody(rootId, null, 4);
  }
  lines.push('  </worldbody>');

  const mimicJoints = (robot.joints || []).filter((j) => j.type !== 'fixed' && j.mimic?.joint);
  if (mimicJoints.length > 0) {
    lines.push('  <equality>');
    for (const j of mimicJoints) {
      const linScale = j.type === 'prismatic' ? 0.001 : 1;
      const mult = (isFiniteNum(j.mimic.multiplier) ? j.mimic.multiplier : 1)
        * linScale / siScale(index.jointMap.get(j.mimic.joint));
      const off = (isFiniteNum(j.mimic.offset) ? j.mimic.offset : 0) * linScale;
      lines.push(
        `    <joint joint1="${xmlEscape(j.id)}" joint2="${xmlEscape(j.mimic.joint)}" polycoef="${fmtNum(off)} ${fmtNum(mult)} 0 0 0"/>`
      );
    }
    lines.push('  </equality>');
  }

  const actuated = (robot.joints || []).filter((j) => j.type !== 'fixed' && !j.mimic);
  lines.push('  <actuator>');
  for (const j of actuated) {
    const isPrismatic = j.type === 'prismatic';
    const linScale = isPrismatic ? 0.001 : 1;
    const tag = actuatorType === 'motor' ? 'motor' : 'position';
    const attrs = [`name="${xmlEscape(j.id + '_act')}"`, `joint="${xmlEscape(j.id)}"`];
    const peak = isFiniteNum(j.limits?.peakTorqueNm)
      ? j.limits.peakTorqueNm
      : (isFiniteNum(j.limits?.effort) ? j.limits.effort : null);
    if (peak !== null) {
      attrs.push(`forcerange="${fmtNum(-peak)} ${fmtNum(peak)}"`);
    }
    if (tag === 'position' && j.type !== 'continuous' && isFiniteNum(j.limits?.lower) && isFiniteNum(j.limits?.upper)) {
      attrs.push(`ctrlrange="${fmtNum(j.limits.lower * linScale)} ${fmtNum(j.limits.upper * linScale)}"`);
    }
    lines.push(`    <${tag} ${attrs.join(' ')}/>`);
  }
  lines.push('  </actuator>');

  lines.push('</mujoco>');
  return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// 7. studio robot.json (schema = 1) Bidirectional Sync & Validation
// ---------------------------------------------------------------------------

export function validateStudioRobot(jsonObj, actuatorCatalog = null) {
  const errors = [];
  const warnings = [];

  if (!jsonObj || typeof jsonObj !== 'object') {
    return { valid: false, errors: ['studio robot.json must be an object'], warnings };
  }
  if (jsonObj.schema !== 1) {
    errors.push(`Unsupported studio robot.json schema version: expected 1, got ${jsonObj.schema}`);
  }
  if (!Array.isArray(jsonObj.joints)) {
    errors.push('studio robot.json must include a joints array');
    return { valid: false, errors, warnings };
  }

  const seenNames = new Set();
  const seenCanIds = new Set();
  const seenUnits = new Set();

  for (const j of jsonObj.joints) {
    const label = j?.name || j?.id || '<unnamed>';
    if (!j || typeof j !== 'object') {
      errors.push('Each joint entry must be an object');
      continue;
    }
    if (!j.name || typeof j.name !== 'string') {
      errors.push(`Joint "${label}" missing string name`);
    } else if (seenNames.has(j.name)) {
      errors.push(`Duplicate joint name "${j.name}"`);
    } else {
      seenNames.add(j.name);
    }

    if (j.can_id !== null && j.can_id !== undefined) {
      if (!Number.isInteger(j.can_id) || j.can_id < 0) {
        errors.push(`Joint "${label}" has invalid can_id ${j.can_id}`);
      } else if (seenCanIds.has(j.can_id)) {
        errors.push(`Duplicate can_id ${j.can_id} on joint "${label}"`);
      } else {
        seenCanIds.add(j.can_id);
      }
    }

    if (j.unit !== null && j.unit !== undefined && j.unit !== '') {
      if (seenUnits.has(j.unit)) {
        errors.push(`Duplicate unit "${j.unit}" on joint "${label}"`);
      } else {
        seenUnits.add(j.unit);
      }
    }

    const lower = j.lower;
    const upper = j.upper;
    const home = j.home;
    if (isFiniteNum(lower) && isFiniteNum(upper) && lower > upper) {
      errors.push(`Joint "${label}" has lower (${lower}) > upper (${upper})`);
    }
    if (isFiniteNum(home)) {
      if (isFiniteNum(lower) && home < lower) {
        errors.push(`Joint "${label}" has home (${home}) < lower (${lower})`);
      }
      if (isFiniteNum(upper) && home > upper) {
        errors.push(`Joint "${label}" has home (${home}) > upper (${upper})`);
      }
    }

    if (j.direction !== undefined && j.direction !== null && j.direction !== 1 && j.direction !== -1) {
      errors.push(`Joint "${label}" direction must be 1 or -1, got ${j.direction}`);
    }

    if (j.gear_ratio !== undefined && j.gear_ratio !== null && (!isFiniteNum(j.gear_ratio) || j.gear_ratio <= 0)) {
      errors.push(`Joint "${label}" gear_ratio must be > 0`);
    }

    if (j.max_current_a !== undefined && j.max_current_a !== null && (!isFiniteNum(j.max_current_a) || j.max_current_a <= 0)) {
      errors.push(`Joint "${label}" max_current_a must be > 0`);
    }

    if (j.max_speed !== undefined && j.max_speed !== null && (!isFiniteNum(j.max_speed) || j.max_speed <= 0)) {
      errors.push(`Joint "${label}" max_speed must be > 0`);
    }

    if (j.continuous_torque_nm !== undefined && j.continuous_torque_nm !== null && (!isFiniteNum(j.continuous_torque_nm) || j.continuous_torque_nm <= 0)) {
      errors.push(`Joint "${label}" continuous_torque_nm must be > 0`);
    }
    if (j.peak_torque_nm !== undefined && j.peak_torque_nm !== null && (!isFiniteNum(j.peak_torque_nm) || j.peak_torque_nm <= 0)) {
      errors.push(`Joint "${label}" peak_torque_nm must be > 0`);
    }
    if (isFiniteNum(j.continuous_torque_nm) && isFiniteNum(j.peak_torque_nm) && j.continuous_torque_nm > j.peak_torque_nm) {
      errors.push(`Joint "${label}" continuous_torque_nm (${j.continuous_torque_nm}) exceeds peak_torque_nm (${j.peak_torque_nm})`);
    }

    const spec = lookupActuatorSpec(actuatorCatalog, j.actuator);
    if (spec) {
      if (isFiniteNum(j.peak_torque_nm) && j.peak_torque_nm > (spec.peakTorqueNm ?? Infinity) + 1e-6) {
        errors.push(`Joint "${label}" peak_torque_nm (${j.peak_torque_nm}) exceeds ${spec.name} rating (${spec.peakTorqueNm} Nm)`);
      }
      if (isFiniteNum(j.continuous_torque_nm) && j.continuous_torque_nm > (spec.continuousTorqueNm ?? Infinity) + 1e-6) {
        warnings.push(`Joint "${label}" continuous_torque_nm (${j.continuous_torque_nm}) exceeds ${spec.name} continuous rating (${spec.continuousTorqueNm} Nm)`);
      }
      if (j.type !== 'prismatic' && isFiniteNum(j.max_speed) && j.max_speed > (spec.maxSpeedRadS ?? Infinity) + 1e-4) {
        errors.push(`Joint "${label}" max_speed (${j.max_speed.toFixed(3)} rad/s) exceeds ${spec.name} rating (${spec.maxSpeedRadS.toFixed(3)} rad/s)`);
      }
    }
  }

  return { valid: errors.length === 0, errors, warnings };
}

export function exportStudioRobot(robot) {
  const joints = (robot.joints || []).map((j) => {
    const spec = lookupActuatorSpec(robot.actuatorCatalog, j.actuator);
    const isPrismatic = j.type === 'prismatic';
    const record = {
      id: j.id,
      name: j.name ?? j.id,
      type: j.type,
      parent: j.parent,
      child: j.child,
      actuator: j.actuator ?? null,
      board: j.board !== undefined ? j.board : (spec ? spec.board : null),
      can_id: j.canId !== undefined ? j.canId : null,
      unit: j.unit !== undefined ? j.unit : null,
      gear_ratio: j.gearRatio !== undefined ? j.gearRatio : (spec ? spec.gearRatio : null),
      axis: vec3Normalize(j.axis || [0, 0, 1]),
      origin_xyz_mm: toVec3(j.origin?.xyzMm, [0, 0, 0]),
      origin_rpy_rad: toVec3(j.origin?.rpyRad, [0, 0, 0]),
      lower: isFiniteNum(j.limits?.lower) ? j.limits.lower : null,
      home: isFiniteNum(j.home) ? j.home : 0,
      upper: isFiniteNum(j.limits?.upper) ? j.limits.upper : null,
      max_speed: isFiniteNum(j.limits?.velocity)
        ? j.limits.velocity
        : (!isPrismatic && spec ? spec.maxSpeedRadS : null),
      max_current_a: isFiniteNum(j.maxCurrentA) ? j.maxCurrentA : null,
      continuous_torque_nm: isFiniteNum(j.limits?.continuousTorqueNm)
        ? j.limits.continuousTorqueNm
        : (!isPrismatic && spec ? spec.continuousTorqueNm : null),
      peak_torque_nm: isFiniteNum(j.limits?.peakTorqueNm)
        ? j.limits.peakTorqueNm
        : (!isPrismatic && spec ? spec.peakTorqueNm : (isFiniteNum(j.limits?.effort) ? j.limits.effort : null)),
      direction: j.direction === -1 ? -1 : 1,
      zero_offset: isFiniteNum(j.zeroOffset) ? j.zeroOffset : 0,
    };
    return record;
  });

  const payload = {
    schema: 1,
    name: robot.name || 'robot',
    joints,
  };
  const check = validateStudioRobot(payload, robot.actuatorCatalog);
  if (!check.valid) {
    const err = new Error(`Invalid studio robot.json export: ${check.errors.join('; ')}`);
    err.code = 'STUDIO_VALIDATION_ERROR';
    err.errors = check.errors;
    err.warnings = check.warnings;
    throw err;
  }
  return payload;
}

export function importStudioRobot(jsonObj, baseRobot = null) {
  const check = validateStudioRobot(jsonObj, baseRobot?.actuatorCatalog);
  if (!check.valid) {
    const err = new Error(`Invalid studio robot.json: ${check.errors.join('; ')}`);
    err.code = 'STUDIO_VALIDATION_ERROR';
    err.errors = check.errors;
    err.warnings = check.warnings;
    throw err;
  }

  const existingById = new Map();
  const existingByName = new Map();
  if (baseRobot && Array.isArray(baseRobot.joints)) {
    for (const j of baseRobot.joints) {
      existingById.set(j.id, j);
      existingByName.set(j.name, j);
    }
  }

  const importedIds = new Set();
  const mergedJoints = jsonObj.joints.map((vj) => {
    const prev = existingById.get(vj.id) || existingByName.get(vj.name) || null;
    const id = vj.id ?? prev?.id ?? vj.name;
    importedIds.add(id);

    const limits = { ...(prev?.limits || {}) };
    if (isFiniteNum(vj.lower)) limits.lower = vj.lower;
    if (isFiniteNum(vj.upper)) limits.upper = vj.upper;
    if (isFiniteNum(vj.max_speed)) limits.velocity = vj.max_speed;
    if (isFiniteNum(vj.continuous_torque_nm)) limits.continuousTorqueNm = vj.continuous_torque_nm;
    if (isFiniteNum(vj.peak_torque_nm)) {
      limits.peakTorqueNm = vj.peak_torque_nm;
      limits.effort = vj.peak_torque_nm;
    }

    const joint = {
      ...(prev || {}),
      id,
      name: vj.name ?? prev?.name ?? id,
      type: vj.type ?? prev?.type ?? 'revolute',
      parent: vj.parent ?? prev?.parent ?? '',
      child: vj.child ?? prev?.child ?? '',
      origin: {
        xyzMm: Array.isArray(vj.origin_xyz_mm) ? toVec3(vj.origin_xyz_mm) : toVec3(prev?.origin?.xyzMm),
        rpyRad: Array.isArray(vj.origin_rpy_rad) ? toVec3(vj.origin_rpy_rad) : toVec3(prev?.origin?.rpyRad),
      },
      axis: Array.isArray(vj.axis) ? vec3Normalize(toVec3(vj.axis)) : vec3Normalize(toVec3(prev?.axis, [0, 0, 1])),
      limits,
      home: isFiniteNum(vj.home) ? vj.home : (prev?.home ?? 0),
    };
    if (vj.actuator !== undefined && vj.actuator !== null) joint.actuator = vj.actuator;
    if (vj.board !== undefined) joint.board = vj.board;
    if (vj.can_id !== undefined) joint.canId = vj.can_id;
    if (vj.unit !== undefined) joint.unit = vj.unit;
    if (vj.gear_ratio !== undefined) joint.gearRatio = vj.gear_ratio;
    if (vj.max_current_a !== undefined) joint.maxCurrentA = vj.max_current_a;
    if (vj.direction !== undefined) joint.direction = vj.direction;
    if (vj.zero_offset !== undefined) joint.zeroOffset = vj.zero_offset;
    return joint;
  });

  // Preserve any baseRobot joints (e.g. fixed/mimic joints) not listed in studio robot.json
  if (baseRobot && Array.isArray(baseRobot.joints)) {
    for (const prev of baseRobot.joints) {
      if (!importedIds.has(prev.id)) {
        mergedJoints.push({ ...prev });
      }
    }
  }

  return normalizeRobotTree({
    ...(baseRobot || {}),
    type: ROBOT_SCHEMA_TYPE,
    version: ROBOT_SCHEMA_VERSION,
    name: jsonObj.name || baseRobot?.name || 'robot',
    links: baseRobot?.links || [],
    joints: mergedJoints,
  });
}

// ---------------------------------------------------------------------------
// 8. system.toml Provenance Parser
// ---------------------------------------------------------------------------

function stripTomlComment(line) {
  let inDouble = false;
  let inSingle = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inDouble) {
      if (ch === '\\') { i++; continue; }
      if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function splitTopLevelCommas(str) {
  const parts = [];
  let cur = '';
  let inDouble = false;
  let inSingle = false;
  let depth = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (inDouble) {
      cur += ch;
      if (ch === '\\' && i + 1 < str.length) { cur += str[++i]; continue; }
      if (ch === '"') inDouble = false;
    } else if (inSingle) {
      cur += ch;
      if (ch === "'") inSingle = false;
    } else {
      if (ch === '"') inDouble = true;
      else if (ch === "'") inSingle = true;
      else if (ch === '{' || ch === '[') depth++;
      else if (ch === '}' || ch === ']') depth--;
      else if (ch === ',' && depth === 0) {
        if (cur.trim()) parts.push(cur.trim());
        cur = '';
        continue;
      }
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function parseTomlValue(raw) {
  const s = raw.trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try { return JSON.parse(s); } catch { return s.slice(1, -1); }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1);
  }
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevelCommas(inner).map(parseTomlValue);
  }
  if (s.startsWith('{') && s.endsWith('}')) {
    const obj = {};
    const inner = s.slice(1, -1).trim();
    if (inner) {
      for (const pair of splitTopLevelCommas(inner)) {
        const eq = pair.indexOf('=');
        if (eq > 0) {
          const k = pair.slice(0, eq).trim().replace(/^["']|["']$/g, '');
          const v = parseTomlValue(pair.slice(eq + 1));
          obj[k] = v;
        }
      }
    }
    return obj;
  }
  const numCandidate = s.replace(/_/g, '');
  if (/^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(numCandidate)) {
    const n = Number(numCandidate);
    if (Number.isFinite(n)) return n;
  }
  return s;
}

export function parseProvenanceToml(tomlText) {
  if (typeof tomlText !== 'string') {
    throw new Error('TOML input must be a string');
  }
  const entries = Object.create(null);
  const sections = Object.create(null);
  const scalars = Object.create(null);
  const byTag = Object.create(null);
  for (const tag of PROVENANCE_TAGS) byTag[tag] = [];
  const warnings = [];

  let currentSection = '';
  const rawLines = tomlText.replace(/^\uFEFF/, '').split(/\r?\n/);

  for (let lineNo = 0; lineNo < rawLines.length; lineNo++) {
    const clean = stripTomlComment(rawLines[lineNo]).trim();
    if (!clean) continue;

    // Section header: [section] or [section.sub]
    const secMatch = clean.match(/^\[([A-Za-z0-9_.\-"'\s]+)\]$/);
    if (secMatch) {
      currentSection = secMatch[1].trim().replace(/["']/g, '');
      if (!sections[currentSection]) sections[currentSection] = Object.create(null);
      continue;
    }

    const eq = clean.indexOf('=');
    if (eq < 0) continue;
    const key = clean.slice(0, eq).trim().replace(/^["']|["']$/g, '');
    const rhsRaw = clean.slice(eq + 1).trim();
    const val = parseTomlValue(rhsRaw);
    const fullKey = currentSection ? `${currentSection}.${key}` : key;

    if (val && typeof val === 'object' && !Array.isArray(val) &&
        ('v' in val || 'tag' in val || 'src' in val || 'lo' in val || 'hi' in val)) {
      const tag = typeof val.tag === 'string' ? val.tag.trim().toUpperCase() : null;
      const validTag = tag !== null && PROVENANCE_TAG_SET.has(tag);
      if (tag !== null && !validTag) {
        warnings.push(`Line ${lineNo + 1}: unknown provenance tag "${val.tag}" on "${fullKey}"`);
      }
      const entry = {
        key,
        section: currentSection || null,
        fullKey,
        v: val.v,
        lo: val.lo ?? null,
        hi: val.hi ?? null,
        tag,
        src: typeof val.src === 'string' ? val.src : null,
        validTag,
      };
      entries[fullKey] = entry;
      if (currentSection) {
        if (!sections[currentSection]) sections[currentSection] = Object.create(null);
        sections[currentSection][key] = entry;
      }
      if (validTag) {
        byTag[tag].push(entry);
      }
    } else {
      scalars[fullKey] = val;
    }
  }

  return { entries, sections, scalars, byTag, warnings };
}

// ---------------------------------------------------------------------------
// 9. Filesystem Loader (Node.js only via dynamic imports)
// ---------------------------------------------------------------------------

function isAssemblyDir(basename) {
  return /^(mesh|meshes|assembly)$/i.test(basename);
}

export async function readRobotKinematics(modelDir, workspaceRoot, config = {}) {
  const targetPath = typeof modelDir === 'string' ? modelDir : modelDir?.path;
  if (!targetPath || !workspaceRoot) return null;

  const [{ lstat, readdir, readFile, realpath }, { default: path }, { createHash }] = await Promise.all([
    import('node:fs/promises'),
    import('node:path'),
    import('node:crypto'),
  ]);

  const digest = (s) => createHash('sha256').update(s).digest('hex');
  const isContainedIn = (root, target) => {
    const rel = path.relative(root, target);
    return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
  };

  let root;
  let folder;
  try {
    root = await realpath(workspaceRoot);
    folder = await realpath(targetPath);
  } catch {
    return null;
  }
  if (!isContainedIn(root, folder)) return null;

  const readSafe = async (file) => {
    try {
      const st = await lstat(file);
      if (!st.isFile() || st.size > MAX_FILE_BYTES) return null;
      const real = await realpath(file);
      if (!isContainedIn(root, real)) return null;
      return await readFile(real, 'utf8');
    } catch {
      return null;
    }
  };

  const candidates = isAssemblyDir(path.basename(folder))
    ? [folder, path.dirname(folder)]
    : [folder];

  // Project-supplied actuator catalog: inline, or a JSON file next to the model or under the root.
  let catalog = config?.actuatorCatalog || null;
  let catalogError = null;
  if (typeof catalog === 'string') {
    const file = catalog;
    let text = null;
    for (const dir of [...candidates, root]) text ??= await readSafe(path.resolve(dir, file));
    try {
      catalog = JSON.parse(text ?? '');
    } catch {
      catalog = null;
      catalogError = `Actuator catalog ${file} is missing, not valid JSON, or outside the workspace`;
    }
  }
  const finish = (robot, source, raw) => ({
    ...robot,
    ...(catalog ? { actuatorCatalog: normalizeActuatorCatalog(catalog) } : {}),
    ...(catalogError ? { actuatorCatalogError: catalogError } : {}),
    source,
    revision: digest(catalog ? raw + JSON.stringify(catalog) : raw),
  });

  const jsonNames = Array.isArray(config?.filenames) && config.filenames.length > 0
    ? config.filenames
    : ['robot.kinematics.json', 'kinematics.json'];

  for (const dir of candidates) {
    if (!isContainedIn(root, dir)) continue;

    for (const name of jsonNames) {
      const raw = await readSafe(path.join(dir, name));
      if (raw === null) continue;
      try {
        const parsed = JSON.parse(raw);
        if (parsed?.type === ROBOT_SCHEMA_TYPE || Array.isArray(parsed?.links)) {
          return finish(normalizeRobotTree(parsed), name, raw);
        }
      } catch (err) {
        config?.onError?.(`${name}: ${err.message}`); // try next candidate
      }
    }

    // Fallback: first *.urdf file in directory (alphabetical order)
    try {
      const dirEntries = await readdir(dir);
      const urdfFiles = dirEntries.filter((f) => /\.urdf$/i.test(f)).sort();
      for (const file of urdfFiles) {
        const raw = await readSafe(path.join(dir, file));
        if (raw === null) continue;
        try {
          return finish(parseUrdf(raw), file, raw);
        } catch (err) {
          config?.onError?.(`${file}: ${err.message}`); // try next
        }
      }
    } catch {
      // Directory not readable
    }
  }

  return null;
}

// Robotics Kinematics, CoM/Stability, Gravity Torque, Harnesses, ECAD-MCAD,
// Verification Gates (G1-G7), and Agent Queue UI controller + 3D overlays.
// Pure formatting exports (formatTorqueBar, formatGateBadge, buildHarnessTubeSegments)
// have zero DOM / Three.js dependencies so they can be unit-tested in Node.

import {
  computeForwardKinematics as defaultComputeFK,
  computeCenterOfMassAndStability as defaultComputeCoM,
  computeGravityTorques as defaultComputeGravityTorques,
  solveIK as defaultSolveIK,
  exportUrdf as defaultExportUrdf,
  exportMjcf as defaultExportMjcf,
  exportStudioRobot as defaultExportStudioRobot,
} from '../lib/robot-kinematics.mjs';
import { projectFetch } from './project-store.js';

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

const LANE_COLORS = Object.freeze({
  power: '#f97316',
  can: '#38bdf8',
  signal: '#22c55e',
  rs485: '#a855f7',
});

const VIOLATION_COLOR = '#ef4444';

const GATE_STYLES = Object.freeze({
  PASS: { label: 'PASS', cssClass: 'gate-pass', color: '#16a34a' },
  WARN: { label: 'WARN', cssClass: 'gate-warn', color: '#d97706' },
  FAIL: { label: 'FAIL', cssClass: 'gate-fail', color: '#dc2626' },
  CARRIED_FAIL: { label: 'CARRIED FAIL', cssClass: 'gate-carried-fail', color: '#b91c1c' },
  STALE: { label: 'STALE', cssClass: 'gate-stale', color: '#6b7280' },
  SKIPPED: { label: 'SKIPPED', cssClass: 'gate-skipped', color: '#64748b' },
});

const REQUEST_STATUS_COLORS = Object.freeze({
  queued: '#d97706',
  in_progress: '#0284c7',
  resolved: '#16a34a',
  dismissed: '#6b7280',
});

// ---------------------------------------------------------------------------
// Pure UI Formatting & Geometry Helpers (exported for Node tests)
// ---------------------------------------------------------------------------

/**
 * Format a gravity torque result entry (from computeGravityTorques().joints[id])
 * into normalized bar percentages, status tone, and display text.
 */
export function formatTorqueBar(jointTorque) {
  if (!jointTorque || typeof jointTorque !== 'object') {
    return {
      id: '',
      label: '',
      unit: 'Nm',
      required: 0,
      absRequired: 0,
      continuousLimit: null,
      peakLimit: null,
      pctOfPeak: 0,
      pctOfContinuous: null,
      continuousMarkerPct: null,
      overLimit: false,
      tone: 'unrated',
      status: 'unknown',
      text: '—',
    };
  }

  const id = String(jointTorque.id ?? jointTorque.name ?? '');
  const label = String(jointTorque.name ?? id);
  const unit = jointTorque.type === 'prismatic' || jointTorque.unit === 'N' ? 'N' : 'Nm';
  const required = Number.isFinite(jointTorque.required) ? jointTorque.required : 0;
  const absRequired = Number.isFinite(jointTorque.absRequired) ? jointTorque.absRequired : Math.abs(required);
  const contLimit = Number.isFinite(jointTorque.continuousLimit) && jointTorque.continuousLimit > 0
    ? jointTorque.continuousLimit
    : null;
  const peakLimit = Number.isFinite(jointTorque.peakLimit) && jointTorque.peakLimit > 0
    ? jointTorque.peakLimit
    : null;

  const scaleMax = peakLimit ?? (contLimit ? contLimit * 1.5 : Math.max(absRequired, 1));
  const rawPeakPct = (absRequired / scaleMax) * 100;
  const pctOfPeak = Math.max(0, Math.min(100, rawPeakPct));
  const pctOfContinuous = contLimit ? Math.max(0, Math.min(100, (absRequired / contLimit) * 100)) : null;
  const continuousMarkerPct = contLimit && scaleMax > 0
    ? Math.max(0, Math.min(100, (contLimit / scaleMax) * 100))
    : null;
  const overLimit = peakLimit !== null && absRequired > peakLimit;

  let tone = 'unrated';
  if (jointTorque.status === 'fail' || overLimit) {
    tone = 'fail';
  } else if (jointTorque.status === 'warn' || (contLimit !== null && absRequired > contLimit * 0.8)) {
    tone = 'warn';
  } else if (contLimit !== null || peakLimit !== null) {
    tone = 'ok';
  }

  const unitDisplay = unit === 'Nm' ? 'N·m' : 'N';
  const limitParts = [];
  if (contLimit !== null) limitParts.push(`${contLimit.toFixed(0)} cont`);
  if (peakLimit !== null) limitParts.push(`${peakLimit.toFixed(0)} peak`);
  const limitText = limitParts.length > 0 ? ` / ${limitParts.join(' / ')}` : '';
  const skipped = tone === 'unrated' && jointTorque.status === 'skipped';
  const text = `${absRequired.toFixed(2)}${limitText} ${unitDisplay}`
    + (tone !== 'unrated' ? '' : ` · not checked: ${jointTorque.reason || (unit === 'N' ? 'no force limit given' : 'no torque limit given')}`);

  return {
    id,
    label,
    unit,
    required,
    absRequired,
    continuousLimit: contLimit,
    peakLimit,
    pctOfPeak: Number(pctOfPeak.toFixed(1)),
    pctOfContinuous: pctOfContinuous !== null ? Number(pctOfContinuous.toFixed(1)) : null,
    continuousMarkerPct: continuousMarkerPct !== null ? Number(continuousMarkerPct.toFixed(1)) : null,
    overLimit,
    tone,
    status: tone === 'unrated' ? (skipped ? 'skipped' : 'unknown') : tone,
    text,
  };
}

/**
 * Format a verification gate object (G1-G7) into badge metadata.
 */
export function formatGateBadge(gate) {
  const id = String(gate?.id ?? 'G?').toUpperCase();
  const name = String(gate?.name ?? id);
  const failures = Array.isArray(gate?.failures) ? gate.failures : [];
  const warnings = Array.isArray(gate?.warnings) ? gate.warnings : [];
  let status = String(gate?.status ?? 'SKIPPED').toUpperCase();

  // Promote PASS with warnings to WARN badge for immediate visual clarity
  if (status === 'PASS' && warnings.length > 0) status = 'WARN';
  if (!GATE_STYLES[status]) status = 'SKIPPED';

  const style = GATE_STYLES[status];
  const detail = typeof gate?.detail === 'string' ? gate.detail : '';
  const summaryParts = [];
  if (failures.length > 0) summaryParts.push(`${failures.length} fail`);
  if (warnings.length > 0) summaryParts.push(`${warnings.length} warn`);
  // A gate that was not (fully) checked has its reason in the detail.
  const summary = summaryParts.length > 0 && !(status === 'SKIPPED' && detail) ? summaryParts.join(', ') : (detail || style.label);

  return {
    id,
    name,
    status,
    label: style.label,
    cssClass: style.cssClass,
    color: style.color,
    failureCount: failures.length,
    warningCount: warnings.length,
    summary,
    tooltip: `${id} ${name} — ${style.label}${detail ? `: ${detail}` : ''}`,
  };
}

function pointDist3(a, b) {
  return Math.hypot((a[0] || 0) - (b[0] || 0), (a[1] || 0) - (b[1] || 0), (a[2] || 0) - (b[2] || 0));
}

function localRadiusOfCurvature(a, b, c) {
  const abx = b[0] - a[0], aby = b[1] - a[1], abz = b[2] - a[2];
  const bcx = c[0] - b[0], bcy = c[1] - b[1], bcz = c[2] - b[2];
  const acx = c[0] - a[0], acy = c[1] - a[1], acz = c[2] - a[2];
  const ab = Math.hypot(abx, aby, abz);
  const bc = Math.hypot(bcx, bcy, bcz);
  const ac = Math.hypot(acx, acy, acz);
  const cx = aby * bcz - abz * bcy;
  const cy = abz * bcx - abx * bcz;
  const cz = abx * bcy - aby * bcx;
  const area2 = Math.hypot(cx, cy, cz);
  if (area2 < 1e-9 || ab * bc * ac < 1e-12) return Infinity;
  return (ab * bc * ac) / (2 * area2);
}

/**
 * Split an evaluated harness run curve into colored tube segments and violation markers.
 * Segments violating minBendRadiusMm or penetrating an obstacle are colored bright red.
 */
export function buildHarnessTubeSegments(run) {
  const id = String(run?.id ?? run?.name ?? 'harness');
  const name = String(run?.name ?? id);
  const lane = String(run?.lane ?? 'signal').toLowerCase();
  const baseColor = LANE_COLORS[lane] || '#22c55e';
  const radiusMm = Math.max(0.4, (Number(run?.bundleOdMm) || 4) * 0.5);
  const minBend = Number.isFinite(run?.minBendRadiusMm) ? run.minBendRadiusMm : 0;
  const curve = Array.isArray(run?.curve)
    ? run.curve.filter((p) => Array.isArray(p) && p.length >= 3 && p.every(Number.isFinite))
    : [];

  if (curve.length < 2) {
    return { id, name, lane, radiusMm, segments: [], markers: [], hasViolation: false };
  }

  const n = curve.length;
  const pointReason = new Array(n).fill(null);

  // Mark local bend-radius violations
  if (minBend > 0 && n >= 3) {
    for (let i = 1; i < n - 1; i++) {
      const r = localRadiusOfCurvature(curve[i - 1], curve[i], curve[i + 1]);
      if (r < minBend) {
        pointReason[i] = 'bend';
      }
    }
  }
  if (run?.bendViolation && Array.isArray(run?.minBendPointMm) && run.minBendPointMm.length >= 3) {
    for (let i = 0; i < n; i++) {
      if (pointDist3(curve[i], run.minBendPointMm) <= Math.max(radiusMm * 4, 8)) {
        pointReason[i] = 'bend';
      }
    }
  }

  // Mark clearance penetration violations
  const hasClearanceFail = run?.clearanceViolation ?? (Number.isFinite(run?.minClearanceMm) && run.minClearanceMm < 0);
  if (hasClearanceFail && Array.isArray(run?.clearancePointMm) && run.clearancePointMm.length >= 3) {
    for (let i = 0; i < n; i++) {
      if (pointDist3(curve[i], run.clearancePointMm) <= Math.max(radiusMm * 4, 10)) {
        pointReason[i] = 'clearance';
      }
    }
  }

  // Merge consecutive edges with identical status into contiguous polyline spans
  const segments = [];
  for (let i = 0; i < n - 1; i++) {
    const reason = pointReason[i] || pointReason[i + 1] || null;
    const violation = reason !== null;
    const color = violation ? VIOLATION_COLOR : baseColor;
    const last = segments[segments.length - 1];
    if (last && last.violation === violation && last.reason === reason && last.color === color) {
      last.points.push(curve[i + 1]);
    } else {
      segments.push({
        points: [curve[i], curve[i + 1]],
        radiusMm,
        color,
        violation,
        reason,
        lane,
      });
    }
  }

  const markers = [];
  if (run?.bendViolation && Array.isArray(run?.minBendPointMm)) {
    const actualR = Number.isFinite(run.actualMinBendRadiusMm) ? run.actualMinBendRadiusMm.toFixed(1) : '?';
    markers.push({
      kind: 'bend',
      point: [...run.minBendPointMm],
      color: VIOLATION_COLOR,
      label: `${name}: bend R${actualR} < R${minBend}`,
    });
  }
  if (hasClearanceFail && Array.isArray(run?.clearancePointMm)) {
    markers.push({
      kind: 'clearance',
      point: [...run.clearancePointMm],
      color: VIOLATION_COLOR,
      label: `${name}: clash ${run.minClearanceMm.toFixed(2)} mm (${run.closestObstacle || 'structure'})`,
    });
  }

  const hasViolation = Boolean(
    run?.bendViolation || hasClearanceFail || run?.fillViolation || run?.stretchViolation || run?.slackViolation || segments.some((s) => s.violation)
  );

  return { id, name, lane, radiusMm, segments, markers, hasViolation };
}

// ---------------------------------------------------------------------------
// API answers -> what the panel shows (GET and POST answers have different shapes)
// ---------------------------------------------------------------------------
export function normalizeHarnessData(res) {
  if (!res) return null;
  const runs = [res.evaluation?.runs, res.runs].find(Array.isArray) || [];
  return { ...res, runs };
}

export function normalizeEcadData(res) {
  if (!res) return null;
  const v = res.verification || {};
  return {
    ...res,
    holeChecks: v.holeChecks || [],
    keepoutBoxes: v.keepoutBoxes || [],
    findings: v.findings || [],
    worstErrorMm: v.worstErrorMm ?? null,
  };
}

export function normalizeGatesData(res) {
  if (!res) return null;
  const run = res.result || res.state || res;
  return { ...run, gates: Array.isArray(run.gates) ? run.gates : [] };
}

/**
 * Poses that "Run Gates" sweeps: the pose on screen, then every joint on its own at both ends of its
 * range (90 degrees either way for a joint without limits).
 */
export function gatePoses(robot, pose = {}) {
  const poses = [{ ...pose }];
  for (const j of robot?.joints || []) {
    if (j.type === 'fixed' || j.mimic) continue;
    const free = j.type === 'prismatic' ? null : Math.PI / 2;
    for (const q of [j.limits?.lower ?? (free && -free), j.limits?.upper ?? free]) {
      if (Number.isFinite(q)) poses.push({ ...pose, [j.id]: q });
    }
  }
  return poses;
}

// ---------------------------------------------------------------------------
// DOM & Three.js Helpers
// ---------------------------------------------------------------------------
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

// One decimal, and never "-0.0"
const fixed1 = (v) => (Math.abs(v) < 0.05 ? 0 : v).toFixed(1);

function disposeGroup(group) {
  if (!group) return;
  while (group.children.length > 0) {
    const child = group.children.pop();
    child.traverse((obj) => {
      if (obj.geometry) obj.geometry.dispose();
      if (obj.material) {
        if (Array.isArray(obj.material)) obj.material.forEach((m) => m.dispose());
        else obj.material.dispose();
      }
    });
  }
}

function triggerDownload(filename, content, mimeType = 'text/plain;charset=utf-8') {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function toCsvCell(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function groupJointsByBranch(robot) {
  const joints = Array.isArray(robot?.joints) ? robot.joints : [];
  const active = joints.filter((j) => j.type !== 'fixed' && !j.mimic);
  const parentOf = new Map(joints.map((j) => [j.child, j.parent]));
  const branches = new Map();

  for (const j of active) {
    // Derive readable branch name from prefix or root-side ancestor
    const lower = `${j.id} ${j.name || ''} ${j.child || ''}`.toLowerCase();
    let branch = 'Body / Other';
    if (/\bleft|l_|_l\b/.test(lower) && /arm|shoulder|elbow|wrist|hand|grip/.test(lower)) branch = 'Left Arm';
    else if (/\bright|r_|_r\b/.test(lower) && /arm|shoulder|elbow|wrist|hand|grip/.test(lower)) branch = 'Right Arm';
    else if (/\bleft|l_|_l\b/.test(lower) && /leg|hip|knee|ankle|foot/.test(lower)) branch = 'Left Leg';
    else if (/\bright|r_|_r\b/.test(lower) && /leg|hip|knee|ankle|foot/.test(lower)) branch = 'Right Leg';
    else if (/arm|shoulder|elbow|wrist|grip/.test(lower)) branch = 'Arm';
    else if (/head|neck|pan|tilt|camera/.test(lower)) branch = 'Head / Neck';
    else if (/torso|waist|spine|lift|base/.test(lower)) branch = 'Torso / Base';
    else if (parentOf.has(j.parent)) branch = j.parent;

    if (!branches.has(branch)) branches.set(branch, []);
    branches.get(branch).push(j);
  }
  return branches;
}

// ---------------------------------------------------------------------------
// Main Controller
// ---------------------------------------------------------------------------
export function createRobotPanelController({
  THREE,
  scene,
  getModelId = () => null,
  getParts = () => new Map(),
  getPanelEl = () => null,
  requestRender = () => {},
  onSelectParts = () => {},
  onToast = () => {},
  onCaptureViewport = null,
  onPose = () => {},
  onStatus = () => {},
  kinematics = null,
} = {}) {
  const kin = {
    computeForwardKinematics: kinematics?.computeForwardKinematics || defaultComputeFK,
    computeCenterOfMassAndStability: kinematics?.computeCenterOfMassAndStability || defaultComputeCoM,
    computeGravityTorques: kinematics?.computeGravityTorques || defaultComputeGravityTorques,
    solveIK: kinematics?.solveIK || defaultSolveIK,
    exportUrdf: kinematics?.exportUrdf || defaultExportUrdf,
    exportMjcf: kinematics?.exportMjcf || defaultExportMjcf,
    exportStudioRobot: kinematics?.exportStudioRobot || defaultExportStudioRobot,
  };

  // Overlay groups in scene
  const overlayRoot = new THREE.Group();
  overlayRoot.name = 'cad-ide-robot-overlays';
  const framesGroup = new THREE.Group();
  const comGroup = new THREE.Group();
  const harnessGroup = new THREE.Group();
  const ecadGroup = new THREE.Group();
  overlayRoot.add(framesGroup, comGroup, harnessGroup, ecadGroup);
  if (scene) scene.add(overlayRoot);

  // State
  let containerEl = null;
  let robot = null;
  let pose = {};
  let payloadKg = 0;
  let harnessData = null;
  let ecadData = null;
  let gatesData = null;
  let requestsList = [];
  let sketchesList = [];
  let ikTarget = { x: 0, y: 0, z: 0, link: '' };
  let lastIkResult = null;
  let activeSubTab = 'kinematics'; // 'kinematics' | 'harness' | 'gates' | 'queue'
  let queueDraft = '';
  let gatesRunning = false;
  let harnessTimer = null;
  let harnessSeq = 0;

  const overlays = {
    frames: true,
    com: true,
    harness: true,
    ecad: true,
  };

  function buildPayloadsMap() {
    if (!robot || !(payloadKg > 0)) return undefined;
    const out = {};
    const ees = Array.isArray(robot.endEffectors) ? robot.endEffectors : [];
    if (ees.length > 0) {
      for (const ee of ees) {
        out[ee.name] = { link: ee.link, massKg: payloadKg, comMm: ee.offsetMm || [0, 0, 0] };
      }
      return out;
    }
    return undefined;
  }

  function computeMinPartZ() {
    const raw = getParts();
    const list = raw instanceof Map ? Array.from(raw.values()) : Array.isArray(raw) ? raw : [];
    let minZ = Infinity;
    const box = new THREE.Box3();
    for (const rec of list) {
      const obj = rec?.mesh || (rec?.isMesh ? rec : null);
      if (!obj || rec?.visible === false) continue;
      box.setFromObject(obj);
      if (Number.isFinite(box.min.z) && box.min.z < minZ) minZ = box.min.z;
    }
    return Number.isFinite(minZ) ? minZ : 0;
  }

  // -------------------------------------------------------------------------
  // 3D Overlay Renderers
  // -------------------------------------------------------------------------
  function makeAxisTriad(matrixArray, length = 35, radius = 1.2) {
    const g = new THREE.Group();
    const m = new THREE.Matrix4().fromArray(matrixArray);
    g.applyMatrix4(m);
    const axes = [
      { dir: new THREE.Vector3(1, 0, 0), color: 0xef4444 },
      { dir: new THREE.Vector3(0, 1, 0), color: 0x22c55e },
      { dir: new THREE.Vector3(0, 0, 1), color: 0x3b82f6 },
    ];
    for (const a of axes) {
      const arrow = new THREE.ArrowHelper(a.dir, new THREE.Vector3(0, 0, 0), length, a.color, length * 0.22, length * 0.12);
      g.add(arrow);
    }
    const hub = new THREE.Mesh(
      new THREE.SphereGeometry(radius * 1.4, 10, 10),
      new THREE.MeshBasicMaterial({ color: 0xffffff })
    );
    g.add(hub);
    return g;
  }

  function renderFramesOverlay(fk) {
    disposeGroup(framesGroup);
    if (!overlays.frames || !robot || !fk) return;

    for (const j of robot.joints || []) {
      if (j.type === 'fixed') continue;
      const jk = fk.joints[j.id];
      if (!jk) continue;
      framesGroup.add(makeAxisTriad(jk.matrix, 32, 1.0));

      // Joint rotation/translation axis line
      const o = new THREE.Vector3(...jk.originMm);
      const ax = new THREE.Vector3(...jk.axis).normalize();
      const lineGeo = new THREE.BufferGeometry().setFromPoints([
        o.clone().addScaledVector(ax, -28),
        o.clone().addScaledVector(ax, 28),
      ]);
      const lineMat = new THREE.LineBasicMaterial({ color: 0xfacc15, depthTest: false, transparent: true, opacity: 0.9 });
      const line = new THREE.Line(lineGeo, lineMat);
      line.renderOrder = 950;
      framesGroup.add(line);
    }

    for (const ee of Object.values(fk.endEffectors || {})) {
      framesGroup.add(makeAxisTriad(ee.matrix, 44, 1.5));
    }
  }

  function renderComOverlay(stability) {
    disposeGroup(comGroup);
    if (!overlays.com || !stability) return;

    const minZ = computeMinPartZ();
    const com = stability.comWorldMm;
    if (!Array.isArray(com)) return;

    // Yellow/black striped CoM sphere (core yellow + equator/meridian dark bands)
    const sphere = new THREE.Mesh(
      new THREE.SphereGeometry(12, 20, 16),
      new THREE.MeshBasicMaterial({ color: 0xfacc15, depthTest: false, transparent: true, opacity: 0.95 })
    );
    sphere.position.set(com[0], com[1], com[2]);
    sphere.renderOrder = 980;
    comGroup.add(sphere);

    const bandGeo = new THREE.TorusGeometry(12.2, 1.3, 8, 24);
    const bandMat = new THREE.MeshBasicMaterial({ color: 0x111111, depthTest: false });
    const bandXY = new THREE.Mesh(bandGeo, bandMat);
    bandXY.position.copy(sphere.position);
    bandXY.renderOrder = 981;
    const bandXZ = new THREE.Mesh(bandGeo.clone(), bandMat.clone());
    bandXZ.position.copy(sphere.position);
    bandXZ.rotation.x = Math.PI / 2;
    bandXZ.renderOrder = 981;
    comGroup.add(bandXY, bandXZ);

    // Vertical plumb line down to ground plane (Z = minZ)
    const plumbGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(com[0], com[1], com[2]),
      new THREE.Vector3(com[0], com[1], minZ),
    ]);
    const isTipping = stability.tipMarginMm !== null && stability.tipMarginMm <= 0;
    const statusColor = isTipping ? 0xef4444 : 0x22c55e;
    const plumbMat = new THREE.LineDashedMaterial({ color: statusColor, dashSize: 6, gapSize: 4, depthTest: false });
    const plumb = new THREE.Line(plumbGeo, plumbMat);
    plumb.computeLineDistances();
    plumb.renderOrder = 975;
    comGroup.add(plumb);

    // Ground projection dot
    const gDot = new THREE.Mesh(
      new THREE.CircleGeometry(6, 20),
      new THREE.MeshBasicMaterial({ color: statusColor, side: THREE.DoubleSide, depthTest: false })
    );
    gDot.position.set(com[0], com[1], minZ + 0.4);
    gDot.renderOrder = 976;
    comGroup.add(gDot);

    // 2D support polygon loop (green when tipMarginMm > 0, red when tipping)
    const hull = stability.supportPolygonMm;
    if (Array.isArray(hull) && hull.length >= 3) {
      const loopPts = hull.map((p) => new THREE.Vector3(p[0], p[1], minZ + 0.25));
      loopPts.push(loopPts[0].clone());
      const outline = new THREE.Line(
        new THREE.BufferGeometry().setFromPoints(loopPts),
        new THREE.LineBasicMaterial({ color: statusColor, linewidth: 2, depthTest: false })
      );
      outline.renderOrder = 974;
      comGroup.add(outline);

      const shape = new THREE.Shape(hull.map((p) => new THREE.Vector2(p[0], p[1])));
      const fill = new THREE.Mesh(
        new THREE.ShapeGeometry(shape),
        new THREE.MeshBasicMaterial({
          color: statusColor,
          transparent: true,
          opacity: 0.16,
          side: THREE.DoubleSide,
          depthWrite: false,
        })
      );
      fill.position.z = minZ + 0.2;
      fill.renderOrder = 973;
      comGroup.add(fill);
    }
  }

  function renderHarnessOverlay() {
    disposeGroup(harnessGroup);
    if (!overlays.harness || !harnessData) return;

    for (const run of harnessData.runs) {
      const built = buildHarnessTubeSegments(run);
      for (const seg of built.segments) {
        if (seg.points.length < 2) continue;
        const vecs = seg.points.map((p) => new THREE.Vector3(p[0], p[1], p[2]));
        const curve = new THREE.CatmullRomCurve3(vecs);
        const tubularSegs = Math.max(8, Math.min(120, seg.points.length * 2));
        const geo = new THREE.TubeGeometry(curve, tubularSegs, seg.radiusMm, 10, false);
        const mat = new THREE.MeshStandardMaterial({
          color: new THREE.Color(seg.color),
          emissive: new THREE.Color(seg.violation ? 0x991b1b : 0x000000),
          emissiveIntensity: seg.violation ? 0.65 : 0,
          roughness: 0.45,
          metalness: 0.15,
        });
        const mesh = new THREE.Mesh(geo, mat);
        mesh.userData = { harnessId: built.id, partName: built.name, violation: seg.violation };
        harnessGroup.add(mesh);
      }

      for (const mk of built.markers) {
        const marker = new THREE.Mesh(
          new THREE.OctahedronGeometry(Math.max(4.5, built.radiusMm * 2.4), 0),
          new THREE.MeshBasicMaterial({ color: 0xef4444, depthTest: false, transparent: true, opacity: 0.92 })
        );
        marker.position.set(mk.point[0], mk.point[1], mk.point[2]);
        marker.renderOrder = 990;
        harnessGroup.add(marker);
      }
    }
  }

  // Box from its 8 world corners; bit 0, 1 and 2 of the index select max x, y and z of the board.
  const BOX_EDGES = [0, 1, 2, 3, 4, 5, 6, 7, 0, 2, 1, 3, 4, 6, 5, 7, 0, 4, 1, 5, 2, 6, 3, 7];
  const BOX_FACES = [0, 1, 3, 0, 3, 2, 4, 5, 7, 4, 7, 6, 0, 1, 5, 0, 5, 4, 2, 3, 7, 2, 7, 6, 0, 2, 6, 0, 6, 4, 1, 3, 7, 1, 7, 5];
  function addBox(parent, corners, fillColor, wireColor, opacity) {
    const position = new THREE.Float32BufferAttribute(corners.flat(), 3);
    const faces = new THREE.BufferGeometry().setAttribute('position', position);
    faces.setIndex(BOX_FACES);
    const wire = new THREE.BufferGeometry().setAttribute('position', position.clone());
    wire.setIndex(BOX_EDGES);
    parent.add(
      new THREE.Mesh(faces, new THREE.MeshBasicMaterial({
        color: fillColor, transparent: true, opacity, depthWrite: false, side: THREE.DoubleSide,
      })),
      new THREE.LineSegments(wire, new THREE.LineBasicMaterial({ color: wireColor, transparent: true, opacity: 0.85 }))
    );
  }

  const ECAD_BOX_STYLES = {
    pcb: [0x059669, 0x10b981, 0.26],
    top_keepout: [0x0ea5e9, 0x38bdf8, 0.06],
    bottom_keepout: [0xf59e0b, 0xfbbf24, 0.06],
    connector_keepout: [0x8b5cf6, 0xa78bfa, 0.14],
    thermal_pad: [0x64748b, 0x94a3b8, 0.3],
  };

  // Boards as the server placed and checked them. A board without a 3D position is not drawn.
  function renderEcadOverlay() {
    disposeGroup(ecadGroup);
    if (!overlays.ecad || !ecadData) return;
    for (const box of ecadData.keepoutBoxes) {
      const style = ECAD_BOX_STYLES[box.kind];
      if (style && box.placed && box.cornersMm) addBox(ecadGroup, box.cornersMm, ...style);
    }
    // Mounting holes: green when a bore takes the screw, red when not
    for (const hc of ecadData.holeChecks) {
      if (!hc.placed || !hc.worldMm) continue;
      const radius = Math.max(1.2, (hc.holeDiameterMm || 3) * 0.45);
      const pin = new THREE.Mesh(
        new THREE.CylinderGeometry(radius, radius, 10, 12),
        new THREE.MeshBasicMaterial({ color: hc.pass ? 0x22c55e : 0xef4444, transparent: true, opacity: 0.9, depthTest: false })
      );
      pin.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), new THREE.Vector3(...hc.normal));
      pin.position.set(...hc.worldMm);
      pin.renderOrder = 985;
      ecadGroup.add(pin);
    }
  }

  function update3DOverlays() {
    let fk = null;
    let stability = null;
    if (robot) {
      try {
        fk = kin.computeForwardKinematics(robot, pose);
        stability = kin.computeCenterOfMassAndStability(robot, pose, buildPayloadsMap());
      } catch {
        fk = null;
        stability = null;
      }
    }
    onPose(robot, pose); // moves the meshes first: the CoM overlay stands on the lowest of them
    renderFramesOverlay(fk);
    renderComOverlay(stability);
    renderHarnessOverlay();
    renderEcadOverlay();
    requestRender();
    return { fk, stability };
  }

  // -------------------------------------------------------------------------
  // Data Fetching Helpers
  // -------------------------------------------------------------------------
  function modelQuery() {
    const id = getModelId();
    return id ? `?model=${encodeURIComponent(id)}` : '';
  }

  async function safeJsonFetch(url, options) {
    try {
      const res = await projectFetch(url, options);
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }

  async function refreshAllData() {
    const q = modelQuery();
    const [rob, harn, ecad, gates, reqs, sketches] = await Promise.all([
      safeJsonFetch(`/api/robot-kinematics${q}`),
      safeJsonFetch(`/api/harness${q}`),
      safeJsonFetch(`/api/ecad${q}`),
      safeJsonFetch(`/api/gates${q}`),
      safeJsonFetch(`/api/requests${q}`),
      safeJsonFetch(`/api/sketches${q}`),
    ]);
    if (rob?.links && rob?.joints) adoptRobot(rob);
    if (harn) harnessData = normalizeHarnessData(harn);
    if (ecad) ecadData = normalizeEcadData(ecad);
    if (gates) gatesData = normalizeGatesData(gates);
    if (reqs) requestsList = Array.isArray(reqs) ? reqs : (reqs.requests || []);
    if (sketches) sketchesList = Array.isArray(sketches) ? sketches : (sketches.sketches || []);
    update3DOverlays();
    render();
  }

  async function refreshQueueOnly() {
    const q = modelQuery();
    const [reqs, sketches] = await Promise.all([
      safeJsonFetch(`/api/requests${q}`),
      safeJsonFetch(`/api/sketches${q}`),
    ]);
    if (reqs) requestsList = Array.isArray(reqs) ? reqs : (reqs.requests || []);
    if (sketches) sketchesList = Array.isArray(sketches) ? sketches : (sketches.sketches || []);
    // The other tabs show nothing of the queue: leave what is being typed or dragged there alone.
    if (activeSubTab === 'queue') render();
    else notifyStatus();
  }

  function notifyStatus() {
    onStatus({ gates: gatesData?.gates || [], requests: requestsList });
  }

  async function runGates() {
    if (gatesRunning) return;
    gatesRunning = true;
    render();
    const res = await safeJsonFetch(`/api/gates/run${modelQuery()}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: getModelId(), poses: robot ? gatePoses(robot, pose) : [] }),
    });
    gatesRunning = false;
    if (res) {
      gatesData = normalizeGatesData(res);
      onToast(`Gates completed: ${gatesData.summaryText || `exit ${res.exitCode}`}`);
    } else {
      onToast('The gates did not run: the server refused the request or is not reachable');
    }
    render();
  }

  // The cables hang on the links: ask the server for them again once the joints stand still.
  function scheduleHarnessUpdate() {
    if (!harnessData?.runs.length) return;
    clearTimeout(harnessTimer);
    harnessTimer = setTimeout(async () => {
      const seq = ++harnessSeq;
      const model = getModelId();
      const res = await safeJsonFetch('/api/harness/evaluate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, pose }),
      });
      if (!res || seq !== harnessSeq || model !== getModelId()) return;
      harnessData = normalizeHarnessData(res);
      renderHarnessOverlay();
      requestRender();
      if (activeSubTab === 'harness') render();
    }, 200);
  }

  async function captureG7View() {
    if (typeof onCaptureViewport === 'function') {
      const saved = await onCaptureViewport('g7');
      const res = await safeJsonFetch(`/api/gates${modelQuery()}`);
      if (res) gatesData = normalizeGatesData(res);
      onToast(saved ? 'Captured G7 viewport evidence. Run the gates again to count it' : 'The view could not be captured');
      render();
      return;
    }
    onToast('Viewport capture callback not wired');
  }

  async function downloadReportMd() {
    try {
      const res = await fetch(`/api/gates/report${modelQuery()}`);
      if (res.ok) {
        const md = await res.text();
        triggerDownload('REPORT.md', md, 'text/markdown;charset=utf-8');
        return;
      }
    } catch { /* fallback below */ }
    if (gatesData) {
      const lines = [
        '# CAD Verification Gates Report',
        '',
        `Summary: ${gatesData.summaryText || 'N/A'}`,
        '',
        ...(gatesData.gates || []).map((g) => `- **${g.id} ${g.name || ''}**: ${g.status} (${g.detail || ''})`),
      ];
      triggerDownload('REPORT.md', lines.join('\n') + '\n', 'text/markdown;charset=utf-8');
    }
  }

  function exportWireScheduleCsv() {
    const runs = Array.isArray(harnessData?.runs) ? harnessData.runs : [];
    const header = ['id', 'name', 'lane', 'bundle_od_mm', 'arc_length_mm', 'min_bend_mm', 'actual_min_bend_mm', 'bend_ok', 'min_clearance_mm'];
    const rows = runs.map((r) => [
      r.id, r.name, r.lane, r.bundleOdMm, r.arcLengthMm, r.minBendRadiusMm, r.actualMinBendRadiusMm,
      r.bendViolation ? 'FAIL' : 'PASS', r.minClearanceMm ?? '',
    ].map(toCsvCell).join(','));
    triggerDownload('wire-schedule.csv', [header.join(','), ...rows].join('\n') + '\n', 'text/csv;charset=utf-8');
    onToast('Exported wire-schedule.csv');
  }

  async function postRequest(bodyText, partNames = [], kind = 'note') {
    const res = await safeJsonFetch('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: bodyText,
        parts: partNames,
        kind,
      }),
    });
    if (res) {
      await refreshQueueOnly();
      onToast('Queued agent request');
    } else {
      onToast('The request was not saved');
    }
    return res;
  }

  async function patchRequestStatus(id, status) {
    const res = await safeJsonFetch(`/api/requests/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status }),
    });
    if (res) {
      await refreshQueueOnly();
    }
    return res;
  }

  // -------------------------------------------------------------------------
  // UI Sub-Section Renderers
  // -------------------------------------------------------------------------
  function evaluatePose() {
    try {
      const payloads = buildPayloadsMap();
      return {
        stability: kin.computeCenterOfMassAndStability(robot, pose, payloads),
        torques: kin.computeGravityTorques(robot, pose, { payloads }),
      };
    } catch {
      return { stability: null, torques: null }; // invalid pose
    }
  }

  function renderKinematicsSection(parent) {
    if (!robot) {
      parent.appendChild(el('div', 'robot-empty muted', 'No robot kinematics model loaded (add robot.kinematics.json or *.urdf).'));
      return;
    }

    // Rebuilding the panel would take the slider away from under the pointer, so while a slider
    // moves only these two boxes and its own value are redrawn.
    const comBox = el('div');
    const torqueBox = el('div');
    for (const [list, kind] of [[robot.inputErrors, 'fail'], [robot.inputWarnings, 'unknown']]) {
      if (!list?.length) continue;
      const box = el('div', `robot-com-card robot-input-problems status-${kind}`);
      box.append(el('div', 'robot-com-title', kind === 'fail' ? 'ERRORS IN THE ROBOT FILE' : 'CHECK THE ROBOT FILE'));
      for (const message of list) box.append(el('div', 'robot-com-meta', message));
      parent.appendChild(box);
    }
    const showResults = () => {
      const { stability, torques } = evaluatePose();
      comBox.replaceChildren();
      torqueBox.replaceChildren();
      renderComCard(comBox, stability);
      renderTorqueBars(torqueBox, torques);
    };

    // Payload slider
    const payCard = el('div', 'axis-card');
    const payHead = el('div', 'axis-head');
    const payVal = el('span', 'robot-val', `${payloadKg.toFixed(1)} kg`);
    payHead.append(el('span', 'robot-label', 'Payload (kg / hand)'), payVal);
    const paySlider = el('input');
    paySlider.type = 'range';
    paySlider.min = '0';
    paySlider.max = '15';
    paySlider.step = '0.5';
    paySlider.value = String(payloadKg);
    paySlider.addEventListener('input', () => {
      payloadKg = Number(paySlider.value) || 0;
      payVal.textContent = `${payloadKg.toFixed(1)} kg`;
      update3DOverlays();
      showResults();
    });
    payCard.append(payHead, paySlider);
    parent.append(payCard, comBox);

    // Joint sliders grouped by kinematic branch
    const branches = groupJointsByBranch(robot);
    for (const [branchName, joints] of branches) {
      const sec = el('div', 'robot-branch');
      sec.appendChild(el('div', 'section-label', branchName));
      for (const j of joints) {
        const isPris = j.type === 'prismatic';
        const val = pose[j.id] ?? 0;
        const displayVal = isPris ? val : val * RAD2DEG;
        const lo = Number.isFinite(j.limits?.lower) ? (isPris ? j.limits.lower : j.limits.lower * RAD2DEG) : (isPris ? -200 : -180);
        const hi = Number.isFinite(j.limits?.upper) ? (isPris ? j.limits.upper : j.limits.upper * RAD2DEG) : (isPris ? 200 : 180);
        const unit = isPris ? 'mm' : '°';

        const row = el('div', 'robot-joint-row');
        const head = el('div', 'robot-joint-head');
        const valEl = el('span', 'robot-val', `${fixed1(displayVal)}${unit}`);
        head.append(el('span', 'robot-joint-name', j.name || j.id), valEl);
        const slider = el('input');
        slider.type = 'range';
        slider.min = String(lo);
        slider.max = String(hi);
        slider.step = isPris ? '1' : '0.5';
        slider.value = String(displayVal);
        slider.addEventListener('input', () => {
          const v = Number(slider.value) || 0;
          pose[j.id] = isPris ? v : v * DEG2RAD;
          valEl.textContent = `${fixed1(v)}${unit}`;
          update3DOverlays();
          scheduleHarnessUpdate();
          showResults();
        });
        row.append(head, slider);
        sec.appendChild(row);
      }
      parent.appendChild(sec);
    }

    parent.appendChild(torqueBox);
    showResults();

    // IK Target Solver
    const ikSec = el('div', 'robot-ik-section');
    ikSec.appendChild(el('div', 'section-label', 'IK Target Solver (mm)'));
    const ikRow = el('div', 'robot-ik-row');
    const makeNum = (axis) => {
      const inp = el('input', 'robot-ik-input');
      inp.type = 'number';
      inp.step = '5';
      inp.placeholder = axis.toUpperCase();
      inp.value = String(ikTarget[axis]);
      inp.addEventListener('change', () => { ikTarget[axis] = Number(inp.value) || 0; });
      return inp;
    };
    const solveBtn = el('button', 'primary-btn small', 'Solve IK');
    solveBtn.type = 'button';
    solveBtn.addEventListener('click', () => {
      const targetLink = ikTarget.link || robot.endEffectors?.[0]?.name || robot.links[robot.links.length - 1]?.id;
      if (!targetLink) return;
      try {
        lastIkResult = kin.solveIK(robot, pose, {
          targetLink,
          targetPosMm: [ikTarget.x, ikTarget.y, ikTarget.z],
        });
        pose = { ...pose, ...lastIkResult.pose };
        onToast(lastIkResult.converged
          ? `IK converged (err ${lastIkResult.posErrorMm.toFixed(2)} mm)`
          : `IK best effort (err ${lastIkResult.posErrorMm.toFixed(2)} mm)`);
        update3DOverlays();
        scheduleHarnessUpdate();
        render();
      } catch (err) {
        onToast(`IK error: ${err.message}`);
      }
    });
    ikRow.append(makeNum('x'), makeNum('y'), makeNum('z'), solveBtn);
    ikSec.appendChild(ikRow);
    if (lastIkResult) {
      ikSec.appendChild(el('div', 'robot-ik-status',
        `${lastIkResult.converged ? 'Converged' : 'Did not converge'} · err ${lastIkResult.posErrorMm.toFixed(2)} mm (${lastIkResult.iterations} iters)`
      ));
    }
    parent.appendChild(ikSec);

    // One-click Exports. `parts` may hold part names, so point meshes at the real files.
    const fileByName = new Map();
    for (const rec of getParts()?.values?.() || []) {
      if (rec?.meta?.name && rec.meta.file) fileByName.set(rec.meta.name, rec.meta.file);
    }
    const meshOpts = { meshFile: (part) => fileByName.get(part) };
    const expSec = el('div', 'robot-export-row');
    const btnUrdf = el('button', 'chrome-btn small', 'Export URDF');
    btnUrdf.type = 'button';
    btnUrdf.addEventListener('click', () => {
      triggerDownload(`${robot.name || 'robot'}.urdf`, kin.exportUrdf(robot, meshOpts), 'application/xml;charset=utf-8');
      onToast('Exported URDF');
    });
    const btnMjcf = el('button', 'chrome-btn small', 'Export MJCF');
    btnMjcf.type = 'button';
    btnMjcf.addEventListener('click', () => {
      triggerDownload(`${robot.name || 'robot'}.xml`, kin.exportMjcf(robot, meshOpts), 'application/xml;charset=utf-8');
      onToast('Exported MuJoCo MJCF');
    });
    const btnStudio = el('button', 'chrome-btn small', 'Export studio robot.json');
    btnStudio.type = 'button';
    btnStudio.addEventListener('click', () => {
      try {
        const obj = kin.exportStudioRobot(robot);
        triggerDownload('robot.json', JSON.stringify(obj, null, 2) + '\n', 'application/json;charset=utf-8');
        onToast('Exported studio robot.json');
      } catch (err) {
        onToast(`robot.json export error: ${err.message}`);
      }
    });
    expSec.append(btnUrdf, btnMjcf, btnStudio);
    parent.appendChild(expSec);
  }

  function renderComCard(parent, stability) {
    if (!stability) return;
    const margin = stability.tipMarginMm;
    const state = margin === null ? 'unknown' : (margin > 0 ? 'ok' : 'fail');
    const title = { ok: 'STABLE', fail: 'TIPPING', unknown: robot?.fixedBase ? 'FIXED BASE' : 'NOT CHECKED (no support polygon)' }[state];
    const comCard = el('div', `robot-com-card status-${state}`);
    comCard.append(
      el('div', 'robot-com-title', `CoM & Stability — ${title}`),
      el('div', 'robot-com-meta',
        `Mass: ${stability.totalMassKg.toFixed(2)} kg · CoM: (${stability.comWorldMm.map(fixed1).join(', ')}) mm` +
        (margin !== null ? ` · Tip margin: ${margin.toFixed(1)} mm` : '')
      )
    );
    if (stability.linksWithoutMass?.length) {
      comCard.append(el('div', 'robot-com-meta', `No mass given for link(s) with parts: ${stability.linksWithoutMass.join(', ')}. The loads are too low.`));
    }
    parent.appendChild(comCard);
  }

  function renderTorqueBars(parent, torques) {
    if (!torques?.joints) return;
    const tSec = el('div', 'robot-torque-section');
    tSec.appendChild(el('div', 'section-label', 'Gravity Torques vs. Actuator Limits'));
    const { checkedCount, totalCount } = torques.summary || {};
    if (totalCount > 0) tSec.appendChild(el('div', 'robot-com-meta robot-torque-count', `${checkedCount} of ${totalCount} joints checked against a limit`));
    for (const jt of Object.values(torques.joints)) {
      if (jt.type === 'fixed') continue;
      const bar = formatTorqueBar(jt);
      const row = el('div', `robot-torque-row tone-${bar.tone}`);
      row.append(el('div', 'robot-torque-head', `${bar.label}: ${bar.text}`));
      const track = el('div', 'robot-torque-track');
      const fill = el('div', `robot-torque-fill tone-${bar.tone}`);
      fill.style.width = `${bar.pctOfPeak}%`;
      track.appendChild(fill);
      if (bar.continuousMarkerPct !== null) {
        const tick = el('div', 'robot-torque-cont-tick');
        tick.style.left = `${bar.continuousMarkerPct}%`;
        tick.title = `Continuous limit: ${bar.continuousLimit} ${bar.unit}`;
        track.appendChild(tick);
      }
      row.appendChild(track);
      tSec.appendChild(row);
    }
    parent.appendChild(tSec);
  }

  // Boards and cables are not always parts: select only the names that are.
  function selectKnownParts(names) {
    const known = new Set(Array.from(getParts()?.values?.() || [], (rec) => rec?.meta?.name));
    const found = names.filter((n) => known.has(n));
    if (found.length) onSelectParts(found);
  }

  function renderHarnessEcadSection(parent) {
    // Harnesses
    const hHead = el('div', 'robot-subhead');
    hHead.appendChild(el('span', 'section-label', 'Harnesses'));
    const csvBtn = el('button', 'mini-btn', 'Export Wire CSV');
    csvBtn.type = 'button';
    csvBtn.addEventListener('click', exportWireScheduleCsv);
    hHead.appendChild(csvBtn);
    parent.appendChild(hHead);

    const runs = Array.isArray(harnessData?.runs) ? harnessData.runs : [];
    if (runs.length === 0) {
      parent.appendChild(el('div', 'muted robot-empty', 'No harness runs evaluated yet.'));
    } else {
      for (const r of runs) {
        const built = buildHarnessTubeSegments(r);
        const row = el('div', `robot-list-row${built.hasViolation ? ' has-fail' : ''}`);
        const text = `${r.name} [${r.lane}] · ${Number(r.arcLengthMm || 0).toFixed(0)} mm · bend R${Number(r.actualMinBendRadiusMm ?? 0).toFixed(1)}/${Number(r.minBendRadiusMm ?? 0).toFixed(0)}`;
        row.appendChild(el('span', 'robot-list-text', text));
        row.addEventListener('click', () => {
          selectKnownParts([r.id, r.closestObstacle]);
        });
        parent.appendChild(row);
      }
    }

    // ECAD-MCAD Hole-Fit Error Table
    parent.appendChild(el('div', 'section-label', 'ECAD-MCAD Hole-Fit & Bow Warnings'));
    const worst = ecadData?.worstErrorMm;
    if (Number.isFinite(worst)) {
      parent.appendChild(el('div', 'robot-ecad-summary', `Worst alignment error: ${worst.toFixed(3)} mm`));
    }
    const checks = ecadData?.holeChecks || [];
    if (checks.length > 0) {
      const table = el('table', 'robot-ecad-table');
      const thead = el('thead');
      thead.innerHTML = '<tr><th>Board / Hole</th><th>Mating Part</th><th>Error (mm)</th><th>Fit</th></tr>';
      table.appendChild(thead);
      const tbody = el('tbody');
      for (const hc of checks) {
        const tr = el('tr', hc.pass ? 'fit-pass' : 'fit-fail');
        if (hc.reason) tr.title = hc.reason;
        tr.append(
          el('td', '', `${hc.boardId}/${hc.holeId}`),
          el('td', '', hc.matchedPart || '—'),
          el('td', '', Number.isFinite(hc.errorMm) ? hc.errorMm.toFixed(3) : 'missing'),
          el('td', '', hc.pass ? 'PASS' : 'FAIL')
        );
        tr.addEventListener('click', () => {
          selectKnownParts([hc.boardId, hc.matchedPart]);
        });
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
      parent.appendChild(table);
    } else {
      parent.appendChild(el('div', 'muted robot-empty', 'No ECAD-MCAD hole-fit checks available.'));
    }

    // Everything else the board check found: component envelopes, corridors, thermal gaps, bow, placement
    for (const f of ecadData?.findings || []) {
      if (/^hole_(missing|alignment)$/.test(f.kind)) continue; // in the table above
      parent.appendChild(el('div', `robot-bow-warn${f.severity === 'fail' ? ' is-fail' : ''}`, `${f.severity === 'fail' ? '✕' : '⚠'} ${f.message}`));
    }
  }

  function renderGatesSection(parent) {
    const actions = el('div', 'robot-export-row');
    const runBtn = el('button', 'primary-btn small', gatesRunning ? 'Running…' : 'Run Gates');
    runBtn.type = 'button';
    runBtn.disabled = gatesRunning;
    runBtn.addEventListener('click', runGates);
    const capBtn = el('button', 'chrome-btn small', 'Capture View (G7)');
    capBtn.type = 'button';
    capBtn.addEventListener('click', captureG7View);
    const dlBtn = el('button', 'chrome-btn small', 'Download REPORT.md');
    dlBtn.type = 'button';
    dlBtn.addEventListener('click', downloadReportMd);
    actions.append(runBtn, capBtn, dlBtn);
    parent.appendChild(actions);

    const gates = gatesData?.gates?.length
      ? gatesData.gates
      : ['G1', 'G2', 'G3', 'G4', 'G5', 'G6', 'G7'].map((id) => ({ id, name: id, status: 'STALE' }));

    const row = el('div', 'robot-gates-row');
    for (const g of gates) {
      const badge = formatGateBadge(g);
      const pill = el('span', `gate-badge ${badge.cssClass}`, `${badge.id} ${badge.label}`);
      pill.style.background = badge.color;
      pill.title = badge.tooltip;
      row.appendChild(pill);
    }
    parent.appendChild(row);

    const details = el('div', 'robot-gates-details');
    for (const g of gates) {
      const badge = formatGateBadge(g);
      details.appendChild(el('div', `robot-gate-detail ${badge.cssClass}`, `${badge.id}: ${badge.name} — ${badge.summary}`));
    }
    parent.appendChild(details);
  }

  function renderQueueSection(parent) {
    const form = el('div', 'robot-queue-form');
    const input = el('input', 'robot-queue-input');
    input.type = 'text';
    input.placeholder = 'Queue an agent task…';
    input.value = queueDraft;
    input.addEventListener('input', () => { queueDraft = input.value; });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') addBtn.click(); });
    const addBtn = el('button', 'primary-btn small', 'Queue');
    addBtn.type = 'button';
    addBtn.addEventListener('click', () => {
      const text = input.value.trim();
      if (!text) return;
      input.value = '';
      queueDraft = '';
      postRequest(text, []);
    });
    form.append(input, addBtn);
    parent.appendChild(form);

    parent.appendChild(el('div', 'section-label', `Agent Requests (${requestsList.length})`));
    if (requestsList.length === 0) {
      parent.appendChild(el('div', 'muted robot-empty', 'No queued requests.'));
    } else {
      for (const req of requestsList) {
        const card = el('div', 'robot-queue-item');
        const pill = el('span', 'robot-status-pill', req.status || 'queued');
        pill.style.background = REQUEST_STATUS_COLORS[req.status] || '#6b7280';
        const txt = el('span', 'robot-queue-text', req.prompt || req.id);
        const sel = el('select', 'robot-status-select');
        for (const st of ['queued', 'in_progress', 'resolved', 'dismissed']) {
          const opt = el('option');
          opt.value = st;
          opt.textContent = st;
          if (req.status === st) opt.selected = true;
          sel.appendChild(opt);
        }
        sel.addEventListener('change', () => patchRequestStatus(req.id, sel.value));
        card.append(pill, txt, sel);
        parent.appendChild(card);
      }
    }

    parent.appendChild(el('div', 'section-label', `Sketches (${sketchesList.length})`));
    if (sketchesList.length === 0) {
      parent.appendChild(el('div', 'muted robot-empty', 'No saved sketches.'));
    } else {
      for (const sk of sketchesList) {
        const row = el('div', 'robot-list-row');
        row.appendChild(el('span', 'robot-list-text', sk.name || sk.id || 'sketch'));
        parent.appendChild(row);
      }
    }
  }

  function render() {
    const target = containerEl || getPanelEl();
    if (!target) return;
    target.innerHTML = '';

    const wrap = el('div', 'robot-panel');

    // Overlay toggle strip
    const toggleRow = el('div', 'robot-overlay-toggles');
    for (const [key, label] of [
      ['frames', 'Frames'],
      ['com', 'CoM/Poly'],
      ['harness', 'Harness'],
      ['ecad', 'ECAD'],
    ]) {
      const lbl = el('label', 'checkbox-inline robot-toggle-chip');
      const chk = el('input');
      chk.type = 'checkbox';
      chk.checked = overlays[key];
      chk.addEventListener('change', () => {
        overlays[key] = chk.checked;
        update3DOverlays();
      });
      lbl.append(chk, el('span', '', label));
      toggleRow.appendChild(lbl);
    }
    wrap.appendChild(toggleRow);

    // Sub-section tabs
    const tabs = el('div', 'robot-subtabs');
    for (const [id, label] of [
      ['kinematics', 'Kinematics'],
      ['harness', 'Harness/ECAD'],
      ['gates', 'Gates'],
      ['queue', 'Queue'],
    ]) {
      const b = el('button', `mini-btn${activeSubTab === id ? ' active' : ''}`, label);
      b.type = 'button';
      b.addEventListener('click', () => {
        activeSubTab = id;
        render();
      });
      tabs.appendChild(b);
    }
    wrap.appendChild(tabs);

    const body = el('div', 'robot-subbody');
    if (activeSubTab === 'kinematics') renderKinematicsSection(body);
    else if (activeSubTab === 'harness') renderHarnessEcadSection(body);
    else if (activeSubTab === 'gates') renderGatesSection(body);
    else if (activeSubTab === 'queue') renderQueueSection(body);

    wrap.appendChild(body);
    target.appendChild(wrap);
    notifyStatus();
  }

  function handleSseEvent(event) {
    const type = event?.type || event?.event || '';
    if (/request|sketch/i.test(type)) {
      refreshQueueOnly();
    }
  }

  // A robot file that was edited keeps the pose of the joints it still has.
  function adoptRobot(nextRobot) {
    const previous = robot?.name === nextRobot?.name ? pose : {};
    robot = nextRobot || null;
    pose = {};
    lastIkResult = null;
    for (const j of robot?.joints || []) {
      if (j.type !== 'fixed' && !j.mimic) pose[j.id] = previous[j.id] ?? (Number.isFinite(j.home) ? j.home : 0);
    }
    const links = (robot?.endEffectors || []).map((e) => e.name);
    if (!links.includes(ikTarget.link)) ikTarget.link = links[0] || '';
  }

  function setRobot(nextRobot) {
    adoptRobot(nextRobot);
    update3DOverlays();
    render();
  }

  function setOverlayVisible(key, visible) {
    if (key in overlays) {
      overlays[key] = Boolean(visible);
      update3DOverlays();
      render();
    }
  }

  // The overlays belong to the assembly, so the single-part view hides them all.
  function setVisible(visible) {
    overlayRoot.visible = Boolean(visible);
    requestRender();
  }

  function mount(element) {
    containerEl = element || null;
    render();
  }

  function dispose() {
    clearTimeout(harnessTimer);
    disposeGroup(framesGroup);
    disposeGroup(comGroup);
    disposeGroup(harnessGroup);
    disposeGroup(ecadGroup);
    if (scene && overlayRoot.parent === scene) scene.remove(overlayRoot);
  }

  return {
    mount,
    render,
    refresh: refreshAllData,
    refreshQueue: refreshQueueOnly,
    handleSseEvent,
    setRobot,
    // These take the answers of /api/harness, /api/ecad and /api/gates as they are.
    setHarnessData: (d) => {
      harnessSeq++;
      harnessData = normalizeHarnessData(d);
      update3DOverlays();
      render();
      if (Object.values(pose).some(Boolean)) scheduleHarnessUpdate();
    },
    setEcadData: (d) => { ecadData = normalizeEcadData(d); update3DOverlays(); render(); },
    setGatesData: (d) => { gatesData = normalizeGatesData(d); render(); },
    setOverlayVisible,
    setVisible,
    getPose: () => ({ ...pose }),
    update3DOverlays,
    postRequest,
    patchRequestStatus,
    dispose,
  };
}

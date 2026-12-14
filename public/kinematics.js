// Daedalus R8 kinematic rig for the APM and legacy elbow
// plus interactive Pose panel with envelope/collision status and fold animation.
import { Matrix4 } from 'three';

const DEG2RAD = Math.PI / 180;
const _t1 = new Matrix4();
const _r = new Matrix4();
const _t2 = new Matrix4();

export const HOME_POSE = Object.freeze({ q: 0, f: 0, w: 0, side: 0 });
export const DEFAULT_RANGES = Object.freeze({
  q: [-90, 90],
  f: [0, 160],
  u: [-90, 90],
  side: [-60, 60],
});

function cleanZero(n) {
  return Object.is(n, -0) || Math.abs(n) < 1e-12 ? 0 : n;
}

function roundDeg(n, decimals = 2) {
  const f = 10 ** decimals;
  return cleanZero(Math.round(n * f) / f);
}

export function normalizePose(raw) {
  if (!raw || typeof raw !== 'object') return { ...HOME_POSE };
  const q = Number.isFinite(Number(raw.q)) ? Number(raw.q) : 0;
  const f = Number.isFinite(Number(raw.f)) ? Number(raw.f) : 0;
  const w = Number.isFinite(Number(raw.w)) ? Number(raw.w) : 0;
  const side = Number.isFinite(Number(raw.side)) ? Number(raw.side) : 0;
  return {
    q: cleanZero(q),
    f: cleanZero(f),
    w: cleanZero(w),
    side: cleanZero(side),
  };
}

export function isHomePose(pose) {
  if (!pose) return true;
  return (
    Math.abs(Number(pose.q) || 0) < 1e-6 &&
    Math.abs(Number(pose.f) || 0) < 1e-6 &&
    Math.abs(Number(pose.w) || 0) < 1e-6 &&
    Math.abs(Number(pose.side) || 0) < 1e-6
  );
}

// Wrist pitch relative to the forearm, per R8/tests/check.cpp line 26:
//   // side = desired wrist yaw angle relative to PitchFork; coupled linearly with f and u=w-q-f
export function deriveU(pose) {
  const p = normalizePose(pose);
  return cleanZero(p.w - p.q - p.f);
}

export function wFromU(q, f, u) {
  return cleanZero((Number(q) || 0) + (Number(f) || 0) + (Number(u) || 0));
}

// Yaw motor angle per R8/tests/check.cpp line 29:
//   double yaw_motor = q - w - side;
export function computeYawMotor(pose, constants) {
  const p = normalizePose(pose);
  if (constants?.crossed) return cleanZero(-(deriveU(p) + p.side) * constants.wristRatio);
  return cleanZero(p.q - p.w - p.side);
}

function postRotX(target, z, deg) {
  if (deg === 0) return target;
  const rad = deg * DEG2RAD;
  if (z === 0) return target.multiply(_r.makeRotationX(rad));
  _t1.makeTranslation(0, 0, z);
  _r.makeRotationX(rad);
  _t2.makeTranslation(0, 0, -z);
  return target.multiply(_t1).multiply(_r).multiply(_t2);
}

function postRotY(target, z, deg) {
  if (deg === 0) return target;
  const rad = deg * DEG2RAD;
  if (z === 0) return target.multiply(_r.makeRotationY(rad));
  _t1.makeTranslation(0, 0, z);
  _r.makeRotationY(rad);
  _t2.makeTranslation(0, 0, -z);
  return target.multiply(_t1).multiply(_r).multiply(_t2);
}

function postTranslate(target, x, y, z) {
  if (x === 0 && y === 0 && z === 0) return target;
  return target.multiply(_t1.makeTranslation(x, y, z));
}

export function reelTurn(f, c) {
  const t = f * 4;
  const j = Math.min(Math.floor(t), c.reel.length - 2);
  return c.reel[j] + (c.reel[j + 1] - c.reel[j]) * (t - j);
}

// Mirrors R8/slim/poses.py. The link angles differ and the distal
// axis translates. Keep the motor winding continuous across revolutions.
function crossedMatrices(pose, c) {
  const { q, f, side } = normalizePose(pose);
  if (f < 0 || f > 180) throw new RangeError('Flexion outside 0–180°');
  const pitch = deriveU(pose);
  const half = f * DEG2RAD / 2;
  const phase = half - c.bias;
  const chord = c.spacing * Math.cos(phase);
  const distance = Math.sqrt(c.length ** 2 - chord ** 2) + 2 * c.setback * Math.cos(phase);
  const translate = (x, y, z) => new Matrix4().makeTranslation(x, y, z);
  const hinge = (deg, z = 0, y = 0) => translate(0, y, z)
    .multiply(new Matrix4().makeRotationX(-deg * DEG2RAD)).multiply(translate(0, -y, -z));
  const upper = hinge(q);
  const frames = Array.from({ length: 17 }, () => upper.clone());
  for (const g of [0, 11, 12]) frames[g].identity();
  frames[1] = hinge(-c.shoulderRatio * q, -c.drop);
  const turn = reelTurn(f, c);
  frames[3].multiply(hinge(turn, c.elbowMotorZ));
  const si = Math.sin(c.bias), co = Math.cos(c.bias);
  const delta = Math.asin(chord / c.length) - Math.asin(c.spacing * co / c.length);
  for (const [group, sign] of [[4, 1], [6, -1]]) {
    const z = c.upper + c.setback * co - sign * c.spacing * si / 2;
    const y = c.setback * si + sign * c.spacing * co / 2;
    frames[group].multiply(hinge((half - sign * delta) / DEG2RAD, z, y));
  }
  const fore = upper.clone().multiply(translate(0, distance * Math.sin(half),
    c.upper + distance * Math.cos(half) - c.distal)).multiply(hinge(f, c.distal));
  frames[5] = fore;
  frames[15] = fore.clone();
  frames[10] = fore.clone().multiply(hinge(pitch, c.wristZ, c.wristY));
  const nose = translate(c.wristX, c.wristY, c.wristZ + 75);
  frames[14] = frames[10].clone().multiply(nose)
    .multiply(new Matrix4().makeRotationY(side * DEG2RAD)).multiply(nose.clone().invert());
  frames[16] = fore.clone().multiply(hinge(pitch + side, c.wristZ, c.wristY));
  frames[7].multiply(hinge(-pitch * c.wristRatio, c.pitchMotorZ));
  frames[13].multiply(hinge(computeYawMotor(pose, c), c.yawMotorZ));
  return frames;
}

// Only exact (q, f, relative pitch, yaw) samples at zero base angle.
// Sparse grids cannot certify the wrist or a path between samples.
export function crossedSample(envelope, pose) {
  if (envelope?.kind !== 'apm') return null;
  const key = [pose.q, pose.f, deriveU(pose), pose.side].map(v => Math.round(v * 1e7) / 1e7).join(',');
  const cell = envelope.cells[key];
  if (!cell) return null;
  const [gap, collisionPairs] = cell;
  return { gap, collisionPairs, excluded: gap < 0 || collisionPairs.length > 0 };
}

// Mirror R8/tests/check.cpp lines 21-45 exactly.
// Eigen Transform3d::translate / rotate POST-multiply, matching Matrix4::multiply.
// Returns an array of 17 THREE.Matrix4 indexed by part.groupIndex (0..16).
export function computeR8GroupMatrices(pose = HOME_POSE, consts = {}) {
  if (consts?.crossed) return crossedMatrices(pose, consts);
  const q = Number(pose?.q) || 0;
  const f = Number(pose?.f) || 0;
  const w = Number(pose?.w) || 0;
  const side = Number(pose?.side) || 0;

  const yawMotorZ = Number(consts?.yawMotorZ);
  const pitchMotorZ = Number(consts?.pitchMotorZ);
  const elbowTilt = Number(consts?.elbowTilt);
  const elbowC = Number(consts?.elbowC);

  if (
    !Number.isFinite(yawMotorZ) ||
    !Number.isFinite(pitchMotorZ) ||
    !Number.isFinite(elbowTilt) ||
    !Number.isFinite(elbowC)
  ) {
    throw new Error('computeR8GroupMatrices requires finite yawMotorZ, pitchMotorZ, elbowTilt, elbowC');
  }

  const yawMotor = q - w - side;
  const matrices = new Array(17);

  for (let g = 0; g < 17; g++) {
    const T = new Matrix4();
    let h = g;

    if (h === 13) { postRotX(T, 0, -q); postRotX(T, yawMotorZ, yawMotor); }
    if (h === 15) { postRotX(T, 0, -q); postRotX(T, 425, yawMotor); }
    if (h === 16) { postRotX(T, 0, -q); postRotX(T, 425, -f); postRotX(T, 835, yawMotor + f); }
    if (h === 14) h = 10;
    if (h === 1) { postRotX(T, -79.81, 6 * q); }
    if (h === 3) { postRotX(T, 0, elbowTilt); postRotX(T, -elbowC, -3 * (q + f)); postRotX(T, 0, -elbowTilt); }
    if (h === 4) { postRotX(T, 0, -q - f); }
    if (h === 7) { postRotX(T, 0, -q); postRotX(T, pitchMotorZ, q - w); }
    if (h === 8) { postRotX(T, 0, -q); }
    if (h === 2 || h === 5 || h === 6 || h === 9 || h === 10) { postRotX(T, 0, -q); }
    if (h === 5 || h === 10) { postRotX(T, 425, -f); }
    if (h === 6) {
      const a = DEG2RAD;
      const dy = 72 * (Math.sin((190 + f) * a) - Math.sin(190 * a));
      const dz = 72 * (Math.cos((190 + f) * a) - Math.cos(190 * a));
      postTranslate(T, 0, dy, dz);
    }
    if (h === 9) { postRotX(T, 425, q - w); }
    if (h === 10) { postRotX(T, 835, q + f - w); }
    if (g === 14) { postRotY(T, 910, side); }

    matrices[g] = T;
  }

  return matrices;
}

// Look up the nearest 5-degree (q, f) grid cell in the parsed envelope table.
export function lookupEnvelopeCell(envelope, q, f) {
  if (!envelope || typeof envelope !== 'object') return null;
  const step = Number(envelope.step) > 0 ? Number(envelope.step) : 5;
  const qMin = Number.isFinite(envelope.qMin) ? envelope.qMin : DEFAULT_RANGES.q[0];
  const qMax = Number.isFinite(envelope.qMax) ? envelope.qMax : DEFAULT_RANGES.q[1];
  const fMin = Number.isFinite(envelope.fMin) ? envelope.fMin : DEFAULT_RANGES.f[0];
  const fMax = Number.isFinite(envelope.fMax) ? envelope.fMax : DEFAULT_RANGES.f[1];

  const qNum = Number(q) || 0;
  const fNum = Number(f) || 0;
  const outOfRange = qNum < qMin - step * 0.5 || qNum > qMax + step * 0.5 ||
    fNum < fMin - step * 0.5 || fNum > fMax + step * 0.5;

  const snap = (v, lo, hi) => {
    const clamped = Math.min(hi, Math.max(lo, v));
    const idx = Math.round((clamped - lo) / step);
    return cleanZero(Math.min(hi, Math.max(lo, lo + idx * step)));
  };

  const qSnap = snap(qNum, qMin, qMax);
  const fSnap = snap(fNum, fMin, fMax);
  const cell = envelope.cells?.[`${qSnap},${fSnap}`] || null;

  return {
    qSnap,
    fSnap,
    outOfRange,
    excluded: Boolean(cell?.excluded),
    reasons: cell?.reasons ? [...cell.reasons] : [],
    wristTableRisk: Boolean(cell?.wristTableRisk),
    foldRisk: Boolean(cell?.foldRisk),
    collisionPairs: cell?.collisionPairs ? cell.collisionPairs.map(([a, b]) => [a, b]) : [],
  };
}

const REASON_LABELS = {
  solid: 'solid collision',
  table: 'table clearance',
  wrist_loop: 'wrist loop',
  separate_span: 'tendon span',
};

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function createPosePanel(viewerApi) {
  const tabBtn = document.querySelector('[data-right-tab="pose"]');
  const tabBadge = document.getElementById('pose-tab-badge');
  const panelBody = document.getElementById('right-tab-pose');

  const btnHome = document.getElementById('btn-pose-home');
  const btnFold = document.getElementById('btn-pose-fold');
  const btnAnim = document.getElementById('btn-pose-animate');

  const envCard = document.getElementById('pose-env-card');
  const envPill = document.getElementById('pose-env-pill');
  const envMeta = document.getElementById('pose-env-meta');
  const envPairs = document.getElementById('pose-env-pairs');
  const noticeEl = document.getElementById('pose-notice');

  const controls = {
    q: {
      slider: document.getElementById('pose-q-slider'),
      num: document.getElementById('pose-q-num'),
      card: document.querySelector('.pose-joint-card[data-joint="q"]'),
    },
    f: {
      slider: document.getElementById('pose-f-slider'),
      num: document.getElementById('pose-f-num'),
      card: document.querySelector('.pose-joint-card[data-joint="f"]'),
    },
    u: {
      slider: document.getElementById('pose-u-slider'),
      num: document.getElementById('pose-u-num'),
      card: document.querySelector('.pose-joint-card[data-joint="u"]'),
    },
    side: {
      slider: document.getElementById('pose-side-slider'),
      num: document.getElementById('pose-side-num'),
      card: document.querySelector('.pose-joint-card[data-joint="side"]'),
    },
  };

  const readoutW = document.getElementById('pose-readout-w');
  const readoutU = document.getElementById('pose-readout-u');
  const readoutYaw = document.getElementById('pose-readout-yaw');
  const constsEl = document.getElementById('pose-consts');

  if (!panelBody || !tabBtn) {
    return { stopAnimation() {}, sync() {}, getPosePresets: () => [] };
  }

  let kinematics = null;
  let animRaf = null;
  let animStartMs = 0;
  let animBaseQ = 0;
  let animBaseU = 0;
  let animBaseSide = 0;
  let animStartPhase = 0;

  function getRanges() {
    return kinematics?.ranges || DEFAULT_RANGES;
  }

  function getFoldLimit() {
    const fl = Number(kinematics?.foldLimit);
    return Number.isFinite(fl) && fl > 0 ? fl : DEFAULT_RANGES.f[1];
  }

  function stopAnimation() {
    if (animRaf !== null) {
      cancelAnimationFrame(animRaf);
      animRaf = null;
    }
    if (btnAnim) {
      btnAnim.classList.remove('active');
      btnAnim.textContent = 'animate fold';
    }
  }

  function startAnimation() {
    if (!kinematics || kinematics.type !== 'daedalus-r8') return;
    stopAnimation();
    const cur = normalizePose(viewerApi.getPose());
    const limit = getFoldLimit();
    animBaseQ = cur.q;
    animBaseU = deriveU(cur);
    animBaseSide = cur.side;
    const clampedF = Math.min(limit, Math.max(0, cur.f));
    // Start smoothly from current f along cosine ping-pong wave: f = limit * 0.5 * (1 - cos(phase))
    const cosVal = Math.min(1, Math.max(-1, 1 - (2 * clampedF) / Math.max(limit, 1)));
    animStartPhase = Math.acos(cosVal);
    animStartMs = performance.now();

    if (btnAnim) {
      btnAnim.classList.add('active');
      btnAnim.textContent = 'stop fold';
    }

    const cycleMs = 7000;
    const step = (now) => {
      if (animRaf === null) return;
      const elapsed = now - animStartMs;
      const phase = animStartPhase + (elapsed / cycleMs) * Math.PI * 2;
      const fNext = roundDeg(limit * 0.5 * (1 - Math.cos(phase)), 2);
      const wNext = roundDeg(wFromU(animBaseQ, fNext, animBaseU), 2);
      viewerApi.setPose({ q: animBaseQ, f: fNext, w: wNext, side: animBaseSide }, { fromAnim: true });
      animRaf = requestAnimationFrame(step);
    };
    animRaf = requestAnimationFrame(step);
  }

  function applyRangesToInputs() {
    const r = getRanges();
    for (const key of ['q', 'f', 'u', 'side']) {
      const [lo, hi] = r[key] || DEFAULT_RANGES[key];
      const ctrl = controls[key];
      if (!ctrl) continue;
      if (ctrl.slider) {
        ctrl.slider.min = String(lo);
        ctrl.slider.max = String(hi);
        const range = ctrl.card?.querySelector('.pose-joint-range');
        if (range) range.textContent = lo + '° .. ' + hi + '°';
        if (ctrl.num) {
          ctrl.num.min = String(lo);
          ctrl.num.max = String(hi);
        }
      }
    }
    if (btnFold) {
      btnFold.textContent = `fold ${getFoldLimit()}°`;
      btnFold.title = `Set elbow fold to ${getFoldLimit()}° (q=0, f=${getFoldLimit()}, u=0, side=0)`;
    }
  }

  function renderEnvelopeStatus(pose) {
    if (!envCard || !envPill || !envMeta || !envPairs) return;
    const u = deriveU(pose);
    if (kinematics?.constants?.crossed) {
      const sample = crossedSample(kinematics.envelope, pose);
      envPairs.replaceChildren();
      if (!sample) {
        envCard.className = 'pose-env-card status-neutral';
        envPill.textContent = 'UNTESTED';
        envMeta.textContent = kinematics.envelope
          ? 'This combination has no collision sample.'
          : 'Run a matching R8 build to load the motion checks.';
        return;
      }
      envCard.className = 'pose-env-card ' + (sample.excluded ? 'status-fail' : 'status-ok');
      envPill.textContent = sample.excluded ? 'EXCLUDED' : 'SAMPLED';
      envMeta.textContent = 'Nominal geometry · worktop gap ' + sample.gap.toFixed(2) + ' mm';
      if (sample.gap < 0) envPairs.append(el('div', 'pose-pairs-label', 'Below worktop'));
      renderPairs(sample.collisionPairs);
      return;
    }
    const nonNeutralWrist = Math.abs(u) > 1e-4 || Math.abs(pose.side) > 1e-4;

    if (!kinematics?.envelope) {
      envCard.className = 'pose-env-card status-neutral';
      envPill.textContent = 'NO GRID DATA';
      envMeta.textContent = 'Run R8 study to generate tests/envelope.csv & grid.csv';
      envPairs.replaceChildren();
      return;
    }

    const info = lookupEnvelopeCell(kinematics.envelope, pose.q, pose.f);
    if (!info) return;

    const cellText = `grid (${info.qSnap}°, ${info.fSnap}°)`;
    envPairs.replaceChildren();

    if (info.outOfRange) {
      envCard.className = 'pose-env-card status-warn';
      envPill.textContent = 'OUT OF GRID';
      envMeta.textContent = `Outside tested envelope · nearest ${cellText}`;
    } else if (info.excluded) {
      envCard.className = 'pose-env-card status-fail';
      envPill.textContent = 'EXCLUDED';
      const why = info.reasons.map((r) => REASON_LABELS[r] || r).join(', ');
      envMeta.textContent = why ? `${cellText} · ${why}` : `${cellText} · excluded`;
    } else if (info.wristTableRisk || info.foldRisk) {
      envCard.className = 'pose-env-card status-warn';
      envPill.textContent = 'CAUTION';
      const risks = [];
      if (info.foldRisk) risks.push('fold risk');
      if (info.wristTableRisk) risks.push('wrist-table risk');
      envMeta.textContent = `${cellText} · ${risks.join(', ')}`;
    } else {
      envCard.className = 'pose-env-card status-ok';
      envPill.textContent = 'CLEAR';
      envMeta.textContent = nonNeutralWrist
        ? `${cellText} · neutral-wrist grid (u=0, side=0)`
        : `${cellText} · collision-free`;
    }

    renderPairs(info.collisionPairs);
  }

  function renderPairs(collisionPairs) {
    if (collisionPairs.length > 0) {
      const label = el('div', 'pose-pairs-label', `Grid collisions (${collisionPairs.length}):`);
      envPairs.append(label);
      const wrap = el('div', 'pose-pairs-list');
      for (const [partA, partB] of collisionPairs) {
        const btn = el('button', 'pose-pair-chip', `${partA} × ${partB}`);
        btn.title = `Select and focus ${partA} and ${partB}`;
        btn.addEventListener('click', () => {
          const recs = [partA, partB]
            .map((name) => viewerApi.getPartByName(name))
            .filter(Boolean);
          if (recs.length > 0) {
            const ids = recs.map((r) => r.id);
            viewerApi.selectParts(ids);
            viewerApi.focusParts(ids);
          } else {
            viewerApi.showToast(`Parts not loaded: ${partA}, ${partB}`);
          }
        });
        wrap.append(btn);
      }
      envPairs.append(wrap);
    }
  }

  function renderConstants() {
    if (!constsEl) return;
    if (!kinematics?.constants) {
      constsEl.textContent = '';
      return;
    }
    const c = kinematics.constants;
    if (c.crossed) {
      constsEl.textContent = 'Crossed links · ' + c.length + ' mm centers · 0°–180° fold';
      return;
    }
    constsEl.textContent =
      `${kinematics.source}: yawMotorZ=${c.yawMotorZ} · pitchMotorZ=${c.pitchMotorZ} · elbowC=${c.elbowC} · elbowTilt=${c.elbowTilt}°`;
  }

  function syncUI(poseInput) {
    const hasKin = Boolean(kinematics && kinematics.type === 'daedalus-r8');
    tabBtn.classList.toggle('hidden', !hasKin);
    if (!hasKin) {
      stopAnimation();
      if (panelBody.classList.contains('active') && typeof viewerApi.switchRightTab === 'function') {
        viewerApi.switchRightTab('inspect');
      }
      return;
    }

    const pose = normalizePose(poseInput ?? viewerApi.getPose());
    const u = deriveU(pose);
    const yawMotor = computeYawMotor(pose, kinematics.constants);
    const home = isHomePose(pose);
    const r = getRanges();

    const vals = { q: pose.q, f: pose.f, u, side: pose.side };
    for (const key of ['q', 'f', 'u', 'side']) {
      const ctrl = controls[key];
      if (!ctrl) continue;
      const v = roundDeg(vals[key], 2);
      const [lo, hi] = r[key] || DEFAULT_RANGES[key];
      if (ctrl.slider) {
        ctrl.slider.value = String(Math.min(hi, Math.max(lo, v)));
      }
      if (ctrl.num && document.activeElement !== ctrl.num) {
        ctrl.num.value = String(v);
      }
      if (ctrl.card) {
        ctrl.card.classList.toggle('enabled', Math.abs(v) > 1e-4);
      }
    }

    if (readoutW) readoutW.textContent = `${roundDeg(pose.w, 2)}°`;
    if (readoutU) readoutU.textContent = `${roundDeg(u, 2)}°`;
    if (readoutYaw) readoutYaw.textContent = `${roundDeg(yawMotor, 2)}°`;

    renderEnvelopeStatus(pose);
    renderConstants();

    if (noticeEl) {
      noticeEl.classList.toggle('hidden', home);
    }

    if (tabBadge) {
      const env = kinematics.constants?.crossed ? crossedSample(kinematics.envelope, pose) : kinematics.envelope ? lookupEnvelopeCell(kinematics.envelope, pose.q, pose.f) : null;
      if (home) {
        tabBadge.className = 'tab-badge hidden';
        tabBadge.textContent = '';
      } else if (env?.excluded) {
        tabBadge.className = 'tab-badge error';
        tabBadge.textContent = '!';
      } else {
        tabBadge.className = 'tab-badge accent';
        tabBadge.textContent = '●';
      }
    }
  }

  function applySliderChange(joint, rawVal) {
    const val = Number(rawVal);
    if (!Number.isFinite(val)) return;
    stopAnimation();
    const cur = normalizePose(viewerApi.getPose());
    const curU = deriveU(cur);
    let next;
    if (joint === 'q') {
      next = { q: val, f: cur.f, w: wFromU(val, cur.f, curU), side: cur.side };
    } else if (joint === 'f') {
      next = { q: cur.q, f: val, w: wFromU(cur.q, val, curU), side: cur.side };
    } else if (joint === 'u') {
      next = { q: cur.q, f: cur.f, w: wFromU(cur.q, cur.f, val), side: cur.side };
    } else if (joint === 'side') {
      next = { q: cur.q, f: cur.f, w: cur.w, side: val };
    } else {
      return;
    }
    viewerApi.setPose(next);
  }

  for (const joint of ['q', 'f', 'u', 'side']) {
    const ctrl = controls[joint];
    if (!ctrl) continue;
    ctrl.slider?.addEventListener('input', () => applySliderChange(joint, ctrl.slider.value));
    ctrl.num?.addEventListener('change', () => applySliderChange(joint, ctrl.num.value));
  }

  panelBody.querySelectorAll('[data-pose-nudge]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const joint = btn.dataset.poseNudge;
      const delta = Number(btn.dataset.delta);
      if (!Number.isFinite(delta)) return;
      const cur = normalizePose(viewerApi.getPose());
      const curVal = joint === 'u' ? deriveU(cur) : cur[joint];
      applySliderChange(joint, roundDeg((Number(curVal) || 0) + delta, 2));
    });
  });

  function applyHome() {
    stopAnimation();
    viewerApi.setPose({ ...HOME_POSE });
  }

  function applyFold() {
    stopAnimation();
    const fl = getFoldLimit();
    viewerApi.setPose({ q: 0, f: fl, w: fl, side: 0 });
  }

  function toggleAnimateFold() {
    if (animRaf !== null) stopAnimation();
    else startAnimation();
  }

  function getPosePresets() {
    if (!kinematics || kinematics.type !== 'daedalus-r8') return [];
    const fl = getFoldLimit();
    return [
      {
        id: 'pose:home',
        title: 'Pose: Home',
        subtitle: 'Reset arm to (q=0°, f=0°, w=0°, side=0°)',
        category: 'Pose',
        run: () => { applyHome(); viewerApi.switchRightTab?.('pose'); },
      },
      {
        id: 'pose:fold',
        title: `Pose: Fold ${fl}°`,
        subtitle: `Set elbow fold to ${fl}° (q=0°, f=${fl}°, u=0°, side=0°)`,
        category: 'Pose',
        run: () => { applyFold(); viewerApi.switchRightTab?.('pose'); },
      },
      {
        id: 'pose:elbow90',
        title: 'Pose: Elbow 90°',
        subtitle: 'Set elbow fold to 90° (service / link insertion pose)',
        category: 'Pose',
        run: () => {
          stopAnimation();
          viewerApi.setPose({ q: 0, f: 90, w: 90, side: 0 }, { openPanel: true });
        },
      },
      {
        id: 'pose:animate',
        title: animRaf !== null ? 'Pose: Stop Fold Animation' : 'Pose: Animate Fold',
        subtitle: `Sweep elbow fold smoothly between 0° and ${fl}°`,
        category: 'Pose',
        run: () => { toggleAnimateFold(); viewerApi.switchRightTab?.('pose'); },
      },
    ];
  }

  btnHome?.addEventListener('click', applyHome);
  btnFold?.addEventListener('click', applyFold);
  btnAnim?.addEventListener('click', toggleAnimateFold);

  viewerApi.onModelLoaded(({ meta }) => {
    stopAnimation();
    kinematics = meta?.kinematics?.type === 'daedalus-r8' ? meta.kinematics : null;
    applyRangesToInputs();
    syncUI(viewerApi.getPose());
  });

  if (typeof viewerApi.onKinematicsChanged === 'function') {
    viewerApi.onKinematicsChanged(({ kinematics: nextKin }) => {
      kinematics = nextKin?.type === 'daedalus-r8' ? nextKin : null;
      applyRangesToInputs();
      syncUI(viewerApi.getPose());
    });
  }

  viewerApi.onPoseChanged(({ pose, fromAnim }) => {
    if (!fromAnim) stopAnimation();
    syncUI(pose);
  });

  syncUI(HOME_POSE);

  return {
    stopAnimation,
    sync: () => syncUI(viewerApi.getPose()),
    applyHome,
    applyFold,
    toggleAnimateFold,
    getFoldLimit,
    getPosePresets,
  };
}

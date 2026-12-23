// Numbered, non-bypassable CAD verification gates (G1-G7) with strict
// freshness checking, anti-masking CARRIED_FAIL preservation, exit-code
// computation, persistence, and revision-stamped Markdown reporting.
// Zero external dependencies; pure Node.js ESM (>=18).
import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { replaceFile } from './replace-file.mjs';

export const GATE_IDS = ['G1', 'G2', 'G3', 'G4', 'G5', 'G6', 'G7'];

export const GATE_DEFINITIONS = Object.freeze({
  G1: { id: 'G1', name: 'Geometry & Manifold/Watertightness', key: 'g1', aliases: ['geometry', 'manifold'] },
  G2: { id: 'G2', name: 'Static Interference & Clearances', key: 'g2', aliases: ['interference', 'clearances'] },
  G3: { id: 'G3', name: 'Kinematic Sweep & Harness/Cable Clash', key: 'g3', aliases: ['kinematics', 'sweep'] },
  G4: { id: 'G4', name: 'ECAD-MCAD & ISO Fastener/Bearing Fit', key: 'g4', aliases: ['ecad', 'fits'] },
  G5: { id: 'G5', name: 'Mass, CoM Stability & Actuator Torque', key: 'g5', aliases: ['dynamics', 'physics'] },
  G6: { id: 'G6', name: 'BOM↔CAD Parity & Multi-Process DFM', key: 'g6', aliases: ['bomDfm', 'bom', 'dfm'] },
  G7: { id: 'G7', name: 'Render-and-Look Visual Evidence', key: 'g7', aliases: ['visual', 'captures'] },
});

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function sha256(str) {
  return createHash('sha256').update(str).digest('hex');
}

function isFiniteNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function pickGateInput(inputs, gateId) {
  const def = GATE_DEFINITIONS[gateId];
  if (!inputs || typeof inputs !== 'object') return undefined;
  const fromGates = inputs.gates && typeof inputs.gates === 'object' ? inputs.gates : null;
  if (fromGates && Object.prototype.hasOwnProperty.call(fromGates, gateId)) return fromGates[gateId];
  if (Object.prototype.hasOwnProperty.call(inputs, def.key)) return inputs[def.key];
  if (Object.prototype.hasOwnProperty.call(inputs, gateId)) return inputs[gateId];
  for (const alias of def.aliases) {
    if (Object.prototype.hasOwnProperty.call(inputs, alias)) return inputs[alias];
  }
  return undefined;
}

/**
 * Compute deterministic source fingerprint from gitHead + source metadata.
 */
export function computeSourceFingerprint(inputs = {}) {
  if (typeof inputs.sourceHash === 'string' && inputs.sourceHash.trim()) {
    return inputs.sourceHash.trim();
  }
  const gitHead = typeof inputs.gitHead === 'string' ? inputs.gitHead.trim() : 'unknown';
  const normalizedSources = [];
  if (Array.isArray(inputs.sources)) {
    for (const s of inputs.sources) {
      if (typeof s === 'string') {
        normalizedSources.push(s);
      } else if (s && typeof s === 'object') {
        normalizedSources.push(`${s.path || ''}:${s.hash || ''}:${isFiniteNum(s.mtimeMs) ? s.mtimeMs : ''}`);
      }
    }
    normalizedSources.sort();
  } else if (inputs.sourceMtimes && typeof inputs.sourceMtimes === 'object') {
    for (const [k, v] of Object.entries(inputs.sourceMtimes).sort(([a], [b]) => a.localeCompare(b))) {
      normalizedSources.push(`${k}:${v}`);
    }
  }
  const payload = JSON.stringify({ gitHead, sources: normalizedSources });
  return sha256(payload).slice(0, 16);
}

function getNewestSourceMtimeMs(inputs = {}) {
  let newest = isFiniteNum(inputs.newestSourceMtimeMs) ? inputs.newestSourceMtimeMs : 0;
  if (Array.isArray(inputs.sources)) {
    for (const s of inputs.sources) {
      if (s && typeof s === 'object' && isFiniteNum(s.mtimeMs) && s.mtimeMs > newest) {
        newest = s.mtimeMs;
      }
    }
  }
  if (inputs.sourceMtimes && typeof inputs.sourceMtimes === 'object') {
    for (const v of Object.values(inputs.sourceMtimes)) {
      if (isFiniteNum(v) && v > newest) newest = v;
    }
  }
  return newest;
}

// `coverage` ("3 of 4 parts checked") and `incomplete` (reasons why items that exist were not checked)
// may be given for every gate; evaluateGates() adds them to the detail.
function finishGate(id, failures, warnings, detail, extra = {}) {
  const status = failures.length > 0 ? 'FAIL' : 'PASS';
  return {
    id,
    name: GATE_DEFINITIONS[id].name,
    status,
    failures,
    warnings,
    detail,
    ...extra,
  };
}

function evalG1(data) {
  const failures = [];
  const warnings = [];
  const parts = Array.isArray(data.parts) ? data.parts : [];
  let checkedParts = parts.length;

  for (const part of parts) {
    const name = String(part?.name || part?.id || 'unknown-part');
    if (part?.validMesh === false || part?.valid === false) {
      failures.push(`${name}: invalid mesh`);
    }
    if (part?.watertight === false || part?.closed === false || part?.manifold === false) {
      failures.push(`${name}: non-watertight / non-manifold mesh`);
    }
    if (isFiniteNum(part?.nonManifoldEdges) && part.nonManifoldEdges > 0) {
      failures.push(`${name}: ${part.nonManifoldEdges} non-manifold edge(s)`);
    }
    if (isFiniteNum(part?.openEdges) && part.openEdges > 0) {
      failures.push(`${name}: ${part.openEdges} open edge(s)`);
    }
    if (isFiniteNum(part?.degenerateTriangles) && part.degenerateTriangles > 0) {
      warnings.push(`${name}: ${part.degenerateTriangles} degenerate triangle(s)`);
    }
    if (isFiniteNum(part?.volumeMm3) && part.volumeMm3 <= 0) {
      failures.push(`${name}: non-positive volume (${part.volumeMm3} mm³)`);
    }
  }

  if (isFiniteNum(data.nonManifoldCount) && data.nonManifoldCount > 0) {
    failures.push(`${data.nonManifoldCount} non-manifold part(s)`);
  }
  if (isFiniteNum(data.openEdgeCount) && data.openEdgeCount > 0) {
    failures.push(`${data.openEdgeCount} open edge(s) reported`);
  }
  if (isFiniteNum(data.invalidMeshCount) && data.invalidMeshCount > 0) {
    failures.push(`${data.invalidMeshCount} invalid mesh(es)`);
  }
  if (isFiniteNum(data.partCount) && checkedParts === 0) checkedParts = data.partCount;
  if (data.pass === false && failures.length === 0) failures.push(data.message || 'Geometry manifold check failed');
  if (Array.isArray(data.warnings)) warnings.push(...data.warnings.map(String));

  const detail = failures.length > 0
    ? `${failures.length} geometry/manifold failure(s)`
    : `${checkedParts} part(s) watertight and valid`;
  return finishGate('G1', failures, warnings, detail);
}

function evalG2(data) {
  const failures = [];
  const warnings = [];
  const overlaps = Array.isArray(data.overlaps) ? data.overlaps : [];
  for (const ov of overlaps) {
    if (typeof ov === 'string') {
      failures.push(`Overlap: ${ov}`);
    } else {
      const pair = Array.isArray(ov?.parts) ? ov.parts.join(' ↔ ') : `${ov?.partA || '?'} ↔ ${ov?.partB || '?'}`;
      const vol = isFiniteNum(ov?.volumeMm3) ? ` (${ov.volumeMm3.toFixed(2)} mm³)` : '';
      failures.push(`Overlap: ${pair}${vol}`);
    }
  }
  if (isFiniteNum(data.overlapCount) && data.overlapCount > 0 && overlaps.length === 0) {
    failures.push(`${data.overlapCount} static overlap pair(s)`);
  }
  const minThreshold = isFiniteNum(data.minClearanceThresholdMm) ? data.minClearanceThresholdMm : 0;
  if (isFiniteNum(data.minClearanceMm) && data.minClearanceMm < minThreshold) {
    failures.push(`Minimum clearance ${data.minClearanceMm.toFixed(3)} mm below threshold ${minThreshold.toFixed(3)} mm`);
  }
  if (Array.isArray(data.clearanceViolations)) {
    for (const v of data.clearanceViolations) failures.push(typeof v === 'string' ? v : (v.message || 'Clearance violation'));
  }
  if (data.pass === false && failures.length === 0) failures.push(data.message || 'Static interference check failed');
  if (Array.isArray(data.warnings)) warnings.push(...data.warnings.map(String));

  const detail = failures.length > 0
    ? `${failures.length} interference/clearance failure(s)`
    : `0 overlaps${isFiniteNum(data.minClearanceMm) ? `, min clearance ${data.minClearanceMm.toFixed(3)} mm` : ''}`;
  return finishGate('G2', failures, warnings, detail);
}

function evalG3(data) {
  const failures = [];
  const warnings = [];
  const checks = [
    ['inputErrors', 'input error(s)'],
    ['sweepCollisions', 'sweep collision(s)'],
    ['cableClashes', 'cable/harness clash(es)'],
    ['bendRadiusViolations', 'bend-radius violation(s)'],
    ['fillViolations', 'channel fill violation(s)'],
    ['stretchViolations', 'cable stretch violation(s)'],
    ['harnessErrors', 'harness error(s)'],
  ];
  for (const [key, label] of checks) {
    const val = data[key];
    if (Array.isArray(val) && val.length > 0) {
      for (const item of val) {
        failures.push(typeof item === 'string' ? `${label}: ${item}` : (item?.message || `${label} violation`));
      }
    } else if (isFiniteNum(val) && val > 0) {
      failures.push(`${val} ${label}`);
    }
  }
  if (data.pass === false && failures.length === 0) failures.push(data.message || 'Kinematic sweep / harness check failed');
  if (Array.isArray(data.warnings)) warnings.push(...data.warnings.map(String));

  const detail = failures.length > 0
    ? `${failures.length} sweep/harness failure(s)`
    : '0 sweep collisions and 0 harness violations';
  return finishGate('G3', failures, warnings, detail);
}

function evalG4(data) {
  const failures = [];
  const warnings = [];

  // Strict honesty rule: never accept self-derived truth tables
  if (data.selfDerived === true || String(data.truthSource || '').toLowerCase() === 'self') {
    failures.push('Truth table is self-derived — independent ISO/ECAD truth table is required');
  }

  // Accept direct verifyEcadMcad result shape
  if (data.ecad && typeof data.ecad === 'object') {
    if (data.ecad.ok === false || data.ecad.pass === false) {
      if (Array.isArray(data.ecad.findings)) {
        for (const f of data.ecad.findings) {
          if (f.severity === 'fail') failures.push(f.message);
        }
      }
      if (failures.length === 0) failures.push('ECAD-MCAD verification failed');
    }
    if (Array.isArray(data.ecad.findings)) {
      for (const f of data.ecad.findings) {
        if (f.severity === 'warn') warnings.push(f.message);
      }
    }
  }

  if (Array.isArray(data.fitFailures)) {
    for (const f of data.fitFailures) failures.push(typeof f === 'string' ? f : (f?.message || 'ISO fit failure'));
  }
  if (isFiniteNum(data.isoFitFailures) && data.isoFitFailures > 0) {
    failures.push(`${data.isoFitFailures} ISO fastener/bearing fit failure(s)`);
  }
  if (Array.isArray(data.findings)) {
    for (const f of data.findings) {
      if (f?.severity === 'fail') failures.push(String(f.message || 'ECAD/fit failure'));
      else if (f?.severity === 'warn') warnings.push(String(f.message || 'ECAD/fit warning'));
    }
  }
  if (Array.isArray(data.warnings)) warnings.push(...data.warnings.map(String));
  if (data.pass === false && failures.length === 0) failures.push(data.message || 'ECAD-MCAD / ISO fit check failed');

  const truthLabel = data.truthSource ? ` (truth: ${data.truthSource})` : '';
  const detail = failures.length > 0
    ? `${failures.length} ECAD-MCAD/fit failure(s)${truthLabel}`
    : `All ECAD-MCAD & ISO fits pass${truthLabel}`;
  return finishGate('G4', failures, warnings, detail);
}

function evalG5(data) {
  const failures = (Array.isArray(data.inputErrors) ? data.inputErrors : []).map((e) => `input error(s): ${e}`);
  const warnings = [];

  if (isFiniteNum(data.tipMarginMm) && data.tipMarginMm <= 0) {
    failures.push(`Tip stability margin ${data.tipMarginMm.toFixed(2)} mm <= 0`);
  } else if (isFiniteNum(data.tipMarginDeg) && data.tipMarginDeg <= 0) {
    failures.push(`Tip stability margin ${data.tipMarginDeg.toFixed(2)}° <= 0`);
  } else if (isFiniteNum(data.tipMargin) && data.tipMargin <= 0) {
    failures.push(`Tip stability margin ${data.tipMargin} <= 0`);
  }

  const joints = Array.isArray(data.joints) ? data.joints : [];
  for (const j of joints) {
    const name = String(j?.name || j?.id || 'joint');
    const torque = isFiniteNum(j?.requiredTorqueNm) ? j.requiredTorqueNm : (isFiniteNum(j?.torqueNm) ? j.torqueNm : NaN);
    const contLimit = isLimit(j?.continuousLimitNm) ? j.continuousLimitNm : NaN;
    const peakLimit = isLimit(j?.peakLimitNm) ? j.peakLimitNm : NaN;
    if (Number.isFinite(torque)) {
      if (Number.isFinite(peakLimit) && torque > peakLimit) {
        failures.push(`Joint ${name}: torque ${torque.toFixed(2)} Nm exceeds peak limit ${peakLimit.toFixed(2)} Nm`);
      } else if (Number.isFinite(contLimit) && torque > contLimit) {
        warnings.push(`Joint ${name}: torque ${torque.toFixed(2)} Nm exceeds continuous limit ${contLimit.toFixed(2)} Nm (within peak)`);
      }
    }
  }

  if (data.pass === false && failures.length === 0) failures.push(data.message || 'Stability/torque check failed');
  if (Array.isArray(data.warnings)) warnings.push(...data.warnings.map(String));

  const hasMargin = [data.tipMarginMm, data.tipMarginDeg, data.tipMargin].some(isFiniteNum);
  const ratedCount = joints.filter(hasRating).length;
  if (!hasMargin) warnings.push(data.fixedBase ? 'Tip stability does not apply: the base is fixed' : 'Tip stability was not checked (no support polygon or no mass)');
  const detail = failures.length > 0
    ? `${failures.length} mass/stability/torque failure(s)`
    : `${hasMargin ? 'Stability margin positive' : data.fixedBase ? 'Fixed base' : 'Stability not checked'}; ${ratedCount} joint(s) within limits`;
  return finishGate('G5', failures, warnings, detail, { coverage: `${ratedCount} of ${joints.length} joints checked` });
}

function evalG6(data) {
  const failures = [];
  const warnings = [];

  if (Array.isArray(data.missingCadParts) && data.missingCadParts.length > 0) {
    for (const p of data.missingCadParts) failures.push(`Missing CAD part: ${p}`);
  } else if (isFiniteNum(data.missingCadPartCount) && data.missingCadPartCount > 0) {
    failures.push(`${data.missingCadPartCount} missing CAD part(s)`);
  }

  if (Array.isArray(data.dimensionDrifts) && data.dimensionDrifts.length > 0) {
    for (const d of data.dimensionDrifts) {
      failures.push(typeof d === 'string' ? `Dimension drift: ${d}` : (d?.message || 'Dimension drift vs facts/BOM'));
    }
  } else if (isFiniteNum(data.dimensionDriftCount) && data.dimensionDriftCount > 0) {
    failures.push(`${data.dimensionDriftCount} dimension drift item(s)`);
  }

  if (Array.isArray(data.criticalDfmFailures) && data.criticalDfmFailures.length > 0) {
    for (const d of data.criticalDfmFailures) {
      failures.push(typeof d === 'string' ? `Critical DFM: ${d}` : (d?.message || 'Critical DFM failure'));
    }
  } else if (isFiniteNum(data.criticalDfmCount) && data.criticalDfmCount > 0) {
    failures.push(`${data.criticalDfmCount} critical DFM failure(s)`);
  }

  if (Array.isArray(data.warnings)) warnings.push(...data.warnings.map(String));
  if (data.pass === false && failures.length === 0) failures.push(data.message || 'BOM/CAD parity or DFM check failed');

  const detail = failures.length > 0
    ? `${failures.length} BOM-CAD/DFM failure(s)`
    : '0 missing CAD parts, 0 dimension drift, 0 critical DFM failures';
  return finishGate('G6', failures, warnings, detail);
}

function scanCaptureDir(capturesDir) {
  if (!existsSync(capturesDir)) return [];
  const out = [];
  for (const name of readdirSync(capturesDir)) {
    if (!name.toLowerCase().endsWith('.png')) continue;
    const full = path.join(capturesDir, name);
    try {
      const st = statSync(full);
      if (!st.isFile() || st.size < 8) continue;
      const head = Buffer.alloc(8);
      const fd = openSync(full, 'r');
      let bytesRead = 0;
      try {
        bytesRead = readSync(fd, head, 0, 8, 0);
      } finally {
        closeSync(fd);
      }
      if (bytesRead < 8 || !head.equals(PNG_MAGIC)) continue;
      out.push({ name, path: full, mtimeMs: st.mtimeMs, sizeBytes: st.size });
    } catch {
      // skip unreadable
    }
  }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out;
}

function evalG7(data, inputs, newestSourceMtimeMs) {
  const failures = [];
  const warnings = [];
  const refMtimeMs = isFiniteNum(data.newestSourceMtimeMs) ? data.newestSourceMtimeMs : newestSourceMtimeMs;

  let captures = [];
  if (Array.isArray(data.captures)) {
    captures = data.captures.filter((c) => c && typeof c === 'object' && isFiniteNum(c.mtimeMs));
  } else {
    const rootDir = data.rootDir || inputs.rootDir;
    if (rootDir) {
      captures = scanCaptureDir(path.join(rootDir, '.cad-ide', 'captures'));
    }
  }

  const freshCaptures = captures.filter((c) => c.mtimeMs >= refMtimeMs);
  if (captures.length === 0) {
    failures.push('No viewport capture PNGs found in .cad-ide/captures/');
  } else if (freshCaptures.length === 0) {
    const newestCap = Math.max(...captures.map((c) => c.mtimeMs));
    failures.push(`All ${captures.length} capture PNG(s) are stale (newest ${new Date(newestCap).toISOString()} < source ${new Date(refMtimeMs).toISOString()})`);
  }

  if (data.pass === false && failures.length === 0) failures.push(data.message || 'Visual evidence check failed');
  if (Array.isArray(data.warnings)) warnings.push(...data.warnings.map(String));

  const detail = failures.length > 0
    ? failures[0]
    : `${freshCaptures.length} fresh PNG capture(s) verified`;
  return finishGate('G7', failures, warnings, detail, {
    evidence: freshCaptures.length > 0 ? freshCaptures : captures,
  });
}

const EVALUATORS = { G1: evalG1, G2: evalG2, G3: evalG3, G4: evalG4, G5: evalG5, G6: evalG6, G7: evalG7 };

const isResult = (v) => Array.isArray(v) || isFiniteNum(v);
const isLimit = (v) => isFiniteNum(v) && v > 0;
const hasRating = (j) => (isFiniteNum(j?.requiredTorqueNm) || isFiniteNum(j?.torqueNm))
  && (isLimit(j?.peakLimitNm) || isLimit(j?.continuousLimitNm));

// What each gate must have looked at before "no failures" can mean PASS.
const HAS_EVIDENCE = {
  G1: (d) => (Array.isArray(d.parts) && d.parts.length > 0) || (isFiniteNum(d.partCount) && d.partCount > 0),
  G2: (d) => [d.overlaps, d.overlapCount, d.minClearanceMm, d.clearanceViolations].some(isResult),
  G3: (d) => [d.sweepCollisions, d.cableClashes, d.bendRadiusViolations, d.fillViolations, d.stretchViolations].some(isResult),
  G4: (d) => typeof d.ecad?.ok === 'boolean' || [d.fitFailures, d.isoFitFailures, d.findings].some(isResult),
  G5: (d) => [d.tipMarginMm, d.tipMarginDeg, d.tipMargin].some(isFiniteNum) || (Array.isArray(d.joints) && d.joints.some(hasRating)),
  G6: (d) => [d.missingCadParts, d.missingCadPartCount, d.dimensionDrifts, d.dimensionDriftCount, d.criticalDfmFailures, d.criticalDfmCount].some(isResult),
  G7: () => true, // fails by itself when there is no capture
};

// Reason why a gate without failures still may not PASS, or null.
function missingEvidence(gateId, data) {
  if (typeof data.notRun === 'string' && data.notRun) return data.notRun;
  if (data.pass !== true && !HAS_EVIDENCE[gateId](data)) return 'no data to check';
  return unchecked(gateId, data).join('; ') || null;
}

// Items that exist but were not checked. One is enough to keep the gate from passing.
function unchecked(gateId, data) {
  const reasons = Array.isArray(data.incomplete) ? data.incomplete.map(String) : [];
  if (gateId === 'G5' && Array.isArray(data.joints)) {
    const unrated = data.joints.filter((j) => !hasRating(j)).map((j) => j?.name || j?.id || 'joint');
    if (unrated.length > 0) reasons.push(`no torque limit for joint(s) ${unrated.join(', ')}`);
  }
  return reasons;
}

/**
 * Compute strict overall exit code:
 * - 1 if ANY gate is FAIL or CARRIED_FAIL
 * - 2 if ANY gate is STALE or SKIPPED
 * - 0 only if all 7 gates (G1-G7) PASS
 */
export function computeGatesExitCode(gates) {
  const list = Array.isArray(gates) ? gates : Object.values(gates || {});
  if (list.length < GATE_IDS.length) return 2;
  let hasStaleOrSkipped = false;
  for (const g of list) {
    if (!g) {
      hasStaleOrSkipped = true;
      continue;
    }
    if (g.status === 'FAIL' || g.status === 'CARRIED_FAIL') return 1;
    if (g.status !== 'PASS') hasStaleOrSkipped = true;
  }
  return hasStaleOrSkipped ? 2 : 0;
}

/**
 * Evaluate G1-G7 with freshness checking and anti-masking CARRIED_FAIL preservation.
 */
export function evaluateGates(inputs = {}, priorState = null) {
  const nowIso = typeof inputs.timestamp === 'string' ? inputs.timestamp : new Date().toISOString();
  const nowMs = isFiniteNum(inputs.nowMs) ? inputs.nowMs : Date.parse(nowIso);
  const gitHead = typeof inputs.gitHead === 'string' ? inputs.gitHead.trim() : (priorState?.gitHead || 'unknown');
  const fingerprint = computeSourceFingerprint({ ...inputs, gitHead });
  const newestSourceMtimeMs = getNewestSourceMtimeMs(inputs);

  const priorMap = new Map();
  if (priorState?.gates) {
    const priorList = Array.isArray(priorState.gates) ? priorState.gates : Object.values(priorState.gates);
    for (const pg of priorList) {
      if (pg?.id) priorMap.set(pg.id, pg);
    }
  }

  const gates = [];
  let ranCount = 0;

  for (const gateId of GATE_IDS) {
    const raw = pickGateInput(inputs, gateId);
    const prior = priorMap.get(gateId);
    const priorFailed = prior?.status === 'FAIL' || prior?.status === 'CARRIED_FAIL';
    let notRunReason = null;

    // Explicit caller-provided gate input present
    if (raw !== undefined && raw !== null && raw.skip !== true) {
      // Check if provided input explicitly marks itself stale relative to source fingerprint/mtime
      const inputStale =
        (typeof raw.fingerprint === 'string' && raw.fingerprint !== fingerprint) ||
        (isFiniteNum(raw.lastRunMtimeMs) && newestSourceMtimeMs > 0 && raw.lastRunMtimeMs < newestSourceMtimeMs);

      const evaluated = inputStale ? null : EVALUATORS[gateId](raw, inputs, newestSourceMtimeMs);
      notRunReason = evaluated?.status === 'PASS' ? missingEvidence(gateId, raw) : null;
      if (evaluated) {
        const coverage = typeof raw.coverage === 'string' && raw.coverage ? raw.coverage : evaluated.coverage;
        if (coverage) {
          evaluated.coverage = coverage;
          evaluated.detail += ` (${coverage})`;
          if (notRunReason) notRunReason += ` (${coverage})`;
        }
        if (evaluated.status === 'FAIL') evaluated.warnings.push(...unchecked(gateId, raw).map((r) => `Not checked: ${r}`));
      }

      if (inputStale && !priorFailed) {
        gates.push({
          id: gateId,
          name: GATE_DEFINITIONS[gateId].name,
          status: 'STALE',
          failures: [],
          warnings: Array.isArray(raw.warnings) ? raw.warnings.map(String) : [],
          detail: 'Gate input is older than newest source fingerprint/mtime',
          lastRunAt: isFiniteNum(raw.lastRunMtimeMs) ? new Date(raw.lastRunMtimeMs).toISOString() : (prior?.lastRunAt || null),
          lastRunMtimeMs: isFiniteNum(raw.lastRunMtimeMs) ? raw.lastRunMtimeMs : (prior?.lastRunMtimeMs || null),
          fingerprint: raw.fingerprint || prior?.fingerprint || null,
        });
        continue;
      }

      if (evaluated && !notRunReason) {
        ranCount++;
        gates.push({
          ...evaluated,
          lastRunAt: nowIso,
          lastRunMtimeMs: nowMs,
          fingerprint,
        });
        continue;
      }
    }

    // Gate was NOT re-run in this (partial) evaluation.
    // Anti-masking rule: NEVER overwrite a prior FAIL / CARRIED_FAIL! The one exception is a gate that
    // was asked for and whose subject is no longer in the project: its old failure is about nothing.
    // That gives SKIPPED, which still keeps the overall result from passing.
    if (priorFailed && !(notRunReason && raw.inputRemoved === true)) {
      gates.push({
        id: gateId,
        name: GATE_DEFINITIONS[gateId].name,
        status: 'CARRIED_FAIL',
        failures: Array.isArray(prior.failures) && prior.failures.length > 0
          ? [...prior.failures]
          : ['Prior failure carried forward (not re-verified in partial run)'],
        warnings: Array.isArray(prior.warnings) ? [...prior.warnings] : [],
        detail: `CARRIED_FAIL from prior run (${prior.lastRunAt || 'unknown time'}) — re-run ${gateId} to clear${notRunReason ? `; this run could not, not checked: ${notRunReason}` : ''}`,
        lastRunAt: prior.lastRunAt || null,
        lastRunMtimeMs: prior.lastRunMtimeMs || null,
        fingerprint: prior.fingerprint || null,
      });
      continue;
    }

    // Asked for, but there was nothing to check: say so rather than PASS or repeat an older PASS.
    if (notRunReason) {
      gates.push({
        id: gateId,
        name: GATE_DEFINITIONS[gateId].name,
        status: 'SKIPPED',
        failures: [],
        warnings: Array.isArray(raw.warnings) ? raw.warnings.map(String) : [],
        detail: `Not checked: ${notRunReason}${priorFailed ? ' (it failed before, when there was)' : ''}`,
        lastRunAt: nowIso,
        lastRunMtimeMs: nowMs,
        fingerprint,
      });
      continue;
    }

    // If previously passed but inputs are newer or fingerprint changed -> STALE
    if (prior && prior.status === 'PASS') {
      const priorNewerInvalidated =
        (prior.fingerprint && prior.fingerprint !== fingerprint) ||
        (isFiniteNum(prior.lastRunMtimeMs) && newestSourceMtimeMs > 0 && prior.lastRunMtimeMs < newestSourceMtimeMs);
      if (priorNewerInvalidated) {
        gates.push({
          id: gateId,
          name: GATE_DEFINITIONS[gateId].name,
          status: 'STALE',
          failures: [],
          warnings: Array.isArray(prior.warnings) ? [...prior.warnings] : [],
          detail: 'Inputs changed since last run; gate must be re-run',
          lastRunAt: prior.lastRunAt || null,
          lastRunMtimeMs: prior.lastRunMtimeMs || null,
          fingerprint: prior.fingerprint || null,
        });
      } else {
        gates.push({
          ...prior,
          status: 'PASS',
        });
      }
      continue;
    }

    if (prior && prior.status === 'STALE') {
      gates.push({ ...prior });
      continue;
    }

    gates.push({
      id: gateId,
      name: GATE_DEFINITIONS[gateId].name,
      status: 'SKIPPED',
      failures: [],
      warnings: [],
      detail: 'Not executed in this run',
      lastRunAt: null,
      lastRunMtimeMs: null,
      fingerprint: null,
    });
  }

  const exitCode = computeGatesExitCode(gates);
  const partial = ranCount < GATE_IDS.length;
  const counts = {
    pass: gates.filter((g) => g.status === 'PASS').length,
    fail: gates.filter((g) => g.status === 'FAIL').length,
    carriedFail: gates.filter((g) => g.status === 'CARRIED_FAIL').length,
    stale: gates.filter((g) => g.status === 'STALE').length,
    skipped: gates.filter((g) => g.status === 'SKIPPED').length,
    warnings: gates.reduce((sum, g) => sum + (g.warnings?.length || 0), 0),
  };

  let summaryText;
  if (exitCode === 0) {
    summaryText = counts.warnings > 0
      ? `passes with ${counts.warnings} warning${counts.warnings === 1 ? '' : 's'}`
      : 'all 7 gates pass';
  } else if (exitCode === 1) {
    summaryText = `failed (${counts.fail} fail, ${counts.carriedFail} carried fail, ${counts.warnings} warning${counts.warnings === 1 ? '' : 's'})`;
  } else {
    summaryText = `incomplete (${counts.stale} stale, ${counts.skipped} skipped, ${counts.warnings} warning${counts.warnings === 1 ? '' : 's'})`;
  }

  return {
    schema: 'cad-ide-gates/v1',
    ...(inputs.modelId ? { modelId: inputs.modelId } : {}),
    timestamp: nowIso,
    gitHead,
    sourceHash: fingerprint,
    newestSourceMtimeMs: newestSourceMtimeMs || null,
    partial,
    exitCode,
    summaryText,
    counts,
    gates,
  };
}

/**
 * Render a revision-stamped REPORT.md from an evaluateGates() result.
 */
export function renderGatesReportMarkdown(result, meta = {}) {
  const title = meta.title || 'CAD Verification Gates Report';
  const gitSha = meta.gitHead || result.gitHead || 'unknown';
  const timestamp = meta.timestamp || result.timestamp || new Date().toISOString();
  const sourceHash = meta.sourceHash || result.sourceHash || 'unknown';
  const runMode = result.partial ? 'partial' : 'full';
  const exitLabel = result.exitCode === 0 ? 'PASS (exit 0)' : result.exitCode === 1 ? 'FAIL (exit 1)' : 'INCOMPLETE/STALE (exit 2)';

  const lines = [
    `# ${title}`,
    '',
    `**Result:** ${exitLabel} — ${result.summaryText}`,
    '',
    '| Field | Value |',
    '| --- | --- |',
    `| Git SHA | \`${gitSha}\` |`,
    `| Timestamp | ${timestamp} |`,
    `| Source Hash | \`${sourceHash}\` |`,
    `| Run Mode | ${runMode} |`,
    `| Exit Code | \`${result.exitCode}\` |`,
    '',
    '## Gate Summary',
    '',
    '| Gate | Name | Status | Warnings | Failures | Last Run | Detail |',
    '| --- | --- | --- | ---: | ---: | --- | --- |',
  ];

  for (const g of result.gates || []) {
    const detail = String(g.detail || '').replace(/\|/g, '\\|');
    lines.push(`| ${g.id} | ${g.name} | **${g.status}** | ${g.warnings?.length || 0} | ${g.failures?.length || 0} | ${g.lastRunAt || '—'} | ${detail} |`);
  }

  const failingGates = (result.gates || []).filter((g) => g.status === 'FAIL' || g.status === 'CARRIED_FAIL' || g.status === 'STALE');
  if (failingGates.length > 0) {
    lines.push('', '## Failing & Non-Fresh Items', '');
    for (const g of failingGates) {
      lines.push(`### ${g.id}: ${g.name} (${g.status})`);
      if (Array.isArray(g.failures) && g.failures.length > 0) {
        for (const f of g.failures) lines.push(`- ${f}`);
      } else {
        lines.push(`- ${g.detail}`);
      }
      lines.push('');
    }
  }

  const warnedGates = (result.gates || []).filter((g) => Array.isArray(g.warnings) && g.warnings.length > 0);
  if (warnedGates.length > 0) {
    lines.push('', '## Warnings', '');
    for (const g of warnedGates) {
      lines.push(`### ${g.id}: ${g.name}`);
      for (const w of g.warnings) lines.push(`- ${w}`);
      lines.push('');
    }
  }

  const g7 = (result.gates || []).find((g) => g.id === 'G7');
  const evidence = Array.isArray(g7?.evidence) ? g7.evidence : [];
  if (evidence.length > 0) {
    lines.push('', '## Visual Evidence (G7)', '');
    for (const ev of evidence) {
      const label = ev.name || path.basename(ev.path || 'capture.png');
      const linkTarget = ev.relativePath || (ev.path ? ev.path.replace(/\\/g, '/') : `.cad-ide/captures/${label}`);
      const mtimeIso = isFiniteNum(ev.mtimeMs) ? new Date(ev.mtimeMs).toISOString() : 'unknown';
      lines.push(`- [${label}](${linkTarget}) (${mtimeIso})`);
    }
  }

  lines.push('');
  return lines.join('\n');
}

// One file per model: a run of one model must not replace, or lend its verdicts to, another.
function getStatePath(rootDir, modelId = null) {
  if (!rootDir || typeof rootDir !== 'string') throw new Error('rootDir is required');
  const suffix = modelId ? `-${sha256(String(modelId)).slice(0, 12)}` : '';
  return path.join(path.resolve(rootDir), '.cad-ide', `gates-state${suffix}.json`);
}

export async function saveGateState(rootDir, result) {
  const target = getStatePath(rootDir, result?.modelId);
  const dir = path.dirname(target);
  await mkdir(dir, { recursive: true });
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(result, null, 2) + '\n', 'utf8');
  await replaceFile(tmp, target);
  return target;
}

export async function loadGateState(rootDir, modelId = null) {
  const target = getStatePath(rootDir, modelId);
  try {
    const raw = await readFile(target, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

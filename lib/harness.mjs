// 3D wire-harness engineering: schema loader, Catmull-Rom spline centerline,
// arc length, local curvature / bend-radius violations, igus drag-chain fill %,
// slack/stretch & spec-length drift detection, obstacle clearance, and
// worst-case cut-length wire schedule export. Zero external dependencies.

import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { pointInsideBvh, pointToBvhDistance, raycastBvh } from './geometry-verify.mjs';

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const isAssembly = (dir) => /^(mesh|meshes|assembly)$/i.test(path.basename(dir));

const MAX_FILE_BYTES = 8_000_000;
const VALID_LANES = new Set(['power', 'can', 'signal', 'rs485']);
const DEFAULT_FILL_LIMIT_PCT = 60; // igus drag-chain guideline
const SEVERITY_RANK = Object.freeze({ fail: 0, warn: 1, info: 2 });

function roundTo(n, decimals = 3) {
  if (!Number.isFinite(n)) return n;
  const f = 10 ** decimals;
  const r = Math.round(n * f) / f;
  return Object.is(r, -0) ? 0 : r;
}

function isContainedIn(root, target) {
  const rel = path.relative(root, target);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

async function readSafeFile(target) {
  try {
    const st = await lstat(target);
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return null;
    return await readFile(target, 'utf8');
  } catch {
    return null;
  }
}

export function emptyHarnessSpec() {
  return {
    available: false,
    path: null,
    harnesses: [],
    errors: [],
    revision: 'empty',
  };
}

function isVec3(v) {
  return Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number' && Number.isFinite(n));
}

/**
 * Validate and normalize a single harness run definition.
 */
export function validateHarnessRun(raw, index = 0) {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, error: `Harness[${index}] must be an object` };
  }
  const id = String(raw.id ?? raw.name ?? `harness_${index}`).trim();
  const name = String(raw.name ?? id).trim();
  const lane = String(raw.lane ?? 'signal').trim().toLowerCase();
  if (!VALID_LANES.has(lane)) {
    return { ok: false, error: `Harness "${id}" has invalid lane "${lane}" (expected power|can|signal|rs485)` };
  }
  const bundleOdMm = Number(raw.bundleOdMm);
  const minBendRadiusMm = Number(raw.minBendRadiusMm);
  if (!Number.isFinite(bundleOdMm) || bundleOdMm <= 0) {
    return { ok: false, error: `Harness "${id}" must have positive numeric bundleOdMm` };
  }
  if (!Number.isFinite(minBendRadiusMm) || minBendRadiusMm <= 0) {
    return { ok: false, error: `Harness "${id}" must have positive numeric minBendRadiusMm` };
  }
  if (!Array.isArray(raw.waypoints) || raw.waypoints.length < 2) {
    return { ok: false, error: `Harness "${id}" must have at least 2 waypoints` };
  }

  const waypoints = [];
  for (let i = 0; i < raw.waypoints.length; i++) {
    const wp = raw.waypoints[i];
    if (!wp || typeof wp !== 'object' || !isVec3(wp.xyzMm)) {
      return { ok: false, error: `Harness "${id}" waypoint[${i}] must have finite xyzMm: [x,y,z]` };
    }
    waypoints.push({
      link: typeof wp.link === 'string' ? wp.link : 'world',
      xyzMm: [wp.xyzMm[0], wp.xyzMm[1], wp.xyzMm[2]],
      fixed: Boolean(wp.fixed),
    });
  }

  const optNum = (v) => (v !== undefined && v !== null && Number.isFinite(Number(v)) ? Number(v) : null);

  return {
    ok: true,
    harness: {
      id,
      name,
      lane,
      bundleOdMm,
      minBendRadiusMm,
      channelFillLimitPct: optNum(raw.channelFillLimitPct) ?? DEFAULT_FILL_LIMIT_PCT,
      channelInnerAreaMm2: optNum(raw.channelInnerAreaMm2),
      slackAllowMm: optNum(raw.slackAllowMm),
      maxStretchMm: optNum(raw.maxStretchMm),
      specLengthMm: optNum(raw.specLengthMm),
      terminationAllowMm: optNum(raw.terminationAllowMm),
      serviceLoopMm: optNum(raw.serviceLoopMm),
      waypoints,
    },
  };
}

/**
 * Load harnesses.json or electrical/harness/harnesses.json with workspace containment.
 */
export async function readHarnessSpec(modelDir, workspaceRoot, config = {}) {
  if (!modelDir || !workspaceRoot) return emptyHarnessSpec();

  let root;
  let folder;
  try {
    root = await realpath(workspaceRoot);
    folder = await realpath(modelDir);
  } catch {
    return emptyHarnessSpec();
  }
  if (!isContainedIn(root, folder)) return emptyHarnessSpec();

  const baseDirs = isAssembly(folder) ? [folder, path.dirname(folder)] : [folder];
  const relCandidates = [];
  if (typeof config?.harnessFile === 'string' && config.harnessFile.trim()) {
    relCandidates.push(config.harnessFile.trim());
  }
  relCandidates.push('harnesses.json', path.join('electrical', 'harness', 'harnesses.json'));

  for (const dir of baseDirs) {
    if (!isContainedIn(root, dir)) continue;
    for (const rel of relCandidates) {
      const candidate = path.resolve(dir, rel);
      if (!isContainedIn(root, candidate)) continue;
      let realCandidate;
      try {
        realCandidate = await realpath(candidate);
      } catch {
        continue;
      }
      if (!isContainedIn(root, realCandidate)) continue;
      const content = await readSafeFile(realCandidate);
      if (content === null) continue;

      let parsed;
      try {
        parsed = JSON.parse(content);
      } catch (err) {
        return {
          available: false,
          path: realCandidate,
          harnesses: [],
          errors: [`Invalid JSON in ${path.basename(realCandidate)}: ${err.message}`],
          revision: digest(content),
        };
      }

      const list = Array.isArray(parsed)
        ? parsed
        : (parsed && Array.isArray(parsed.harnesses) ? parsed.harnesses : null);
      if (!list) {
        return {
          available: false,
          path: realCandidate,
          harnesses: [],
          errors: ['Expected JSON array or object with "harnesses" array'],
          revision: digest(content),
        };
      }

      const harnesses = [];
      const errors = [];
      for (let i = 0; i < list.length; i++) {
        const res = validateHarnessRun(list[i], i);
        if (res.ok) harnesses.push(res.harness);
        else errors.push(res.error);
      }

      return {
        available: harnesses.length > 0,
        path: realCandidate,
        harnesses,
        errors,
        revision: digest(content),
      };
    }
  }

  return emptyHarnessSpec();
}

// ============================================================================
// 3D Transforms & Centripetal Catmull-Rom Centerline Curve
// ============================================================================

function transformPointColMajor(p, m) {
  if (!m) return [p[0], p[1], p[2]];
  const x = p[0], y = p[1], z = p[2];
  let nx = m[0] * x + m[4] * y + m[8] * z + m[12];
  let ny = m[1] * x + m[5] * y + m[9] * z + m[13];
  let nz = m[2] * x + m[6] * y + m[10] * z + m[14];
  const w = m[3] * x + m[7] * y + m[11] * z + m[15];
  if (Math.abs(w - 1) > 1e-12 && Math.abs(w) > 1e-12) {
    nx /= w; ny /= w; nz /= w;
  }
  return [nx, ny, nz];
}

function dist3(a, b) {
  return Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
}

function lerpVec3(a, b, t) {
  return [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ];
}

function catmullRomEval(p0, p1, p2, p3, t, t0, t1, t2, t3) {
  const safeLerp = (a, b, ta, tb, tt) => {
    const dt = tb - ta;
    if (Math.abs(dt) < 1e-12) return a;
    const w0 = (tb - tt) / dt;
    const w1 = (tt - ta) / dt;
    return [
      w0 * a[0] + w1 * b[0],
      w0 * a[1] + w1 * b[1],
      w0 * a[2] + w1 * b[2],
    ];
  };
  const a1 = safeLerp(p0, p1, t0, t1, t);
  const a2 = safeLerp(p1, p2, t1, t2, t);
  const a3 = safeLerp(p2, p3, t2, t3, t);
  const b1 = safeLerp(a1, a2, t0, t2, t);
  const b2 = safeLerp(a2, a3, t1, t3, t);
  return safeLerp(b1, b2, t1, t2, t);
}

/**
 * Sample a smooth centripetal Catmull-Rom 3D curve (alpha = 0.5) through waypoints.
 */
export function sampleCatmullRom3D(points, samplesPerSegment = 32) {
  const n = points.length;
  const segSamples = Math.max(2, samplesPerSegment | 0);
  if (n === 0) return [];
  if (n === 1) return [[...points[0]]];
  if (n === 2) {
    const out = [];
    for (let i = 0; i <= segSamples; i++) {
      out.push(lerpVec3(points[0], points[1], i / segSamples));
    }
    return out;
  }

  // Reflected phantom endpoints for smooth end tangents
  const startGhost = [
    2 * points[0][0] - points[1][0],
    2 * points[0][1] - points[1][1],
    2 * points[0][2] - points[1][2],
  ];
  const endGhost = [
    2 * points[n - 1][0] - points[n - 2][0],
    2 * points[n - 1][1] - points[n - 2][1],
    2 * points[n - 1][2] - points[n - 2][2],
  ];
  const ext = [startGhost, ...points, endGhost];
  const alpha = 0.5;
  const out = [];

  for (let i = 1; i <= n - 1; i++) {
    const p0 = ext[i - 1], p1 = ext[i], p2 = ext[i + 1], p3 = ext[i + 2];
    const t0 = 0;
    const t1 = t0 + Math.pow(Math.max(dist3(p0, p1), 1e-6), alpha);
    const t2 = t1 + Math.pow(Math.max(dist3(p1, p2), 1e-6), alpha);
    const t3 = t2 + Math.pow(Math.max(dist3(p2, p3), 1e-6), alpha);
    const startJ = i === 1 ? 0 : 1;
    for (let j = startJ; j <= segSamples; j++) {
      const t = t1 + ((t2 - t1) * j) / segSamples;
      out.push(catmullRomEval(p0, p1, p2, p3, t, t0, t1, t2, t3));
    }
  }
  return out;
}

/**
 * Compute exact polyline arc length and minimum local radius of curvature (Menger curvature R = 1/κ).
 */
export function measureCurveGeometry(curve) {
  let arcLengthMm = 0;
  let minRadiusMm = Infinity;
  let minRadiusPointMm = null;

  for (let i = 1; i < curve.length; i++) {
    arcLengthMm += dist3(curve[i - 1], curve[i]);
  }

  for (let i = 1; i < curve.length - 1; i++) {
    const p0 = curve[i - 1], p1 = curve[i], p2 = curve[i + 1];
    const ux = p1[0] - p0[0], uy = p1[1] - p0[1], uz = p1[2] - p0[2];
    const vx = p2[0] - p1[0], vy = p2[1] - p1[1], vz = p2[2] - p1[2];
    const wx = p2[0] - p0[0], wy = p2[1] - p0[1], wz = p2[2] - p0[2];
    const a = Math.hypot(ux, uy, uz);
    const b = Math.hypot(vx, vy, vz);
    const c = Math.hypot(wx, wy, wz);
    if (a < 1e-8 || b < 1e-8) continue;

    const cx = uy * vz - uz * vy;
    const cy = uz * vx - ux * vz;
    const cz = ux * vy - uy * vx;
    const doubleArea = Math.hypot(cx, cy, cz); // |(p1-p0) x (p2-p1)|
    // Collinear points are straight (no curvature) or a cable folded back on itself (radius 0).
    const foldedBack = ux * vx + uy * vy + uz * vz < 0;
    if (doubleArea < 1e-12 && !foldedBack) continue;

    const radius = doubleArea < 1e-12 ? 0 : (a * b * c) / (2 * doubleArea);
    if (radius < minRadiusMm) {
      minRadiusMm = radius;
      minRadiusPointMm = [roundTo(p1[0], 3), roundTo(p1[1], 3), roundTo(p1[2], 3)];
    }
  }

  return {
    arcLengthMm: roundTo(arcLengthMm, 3),
    minRadiusMm: Number.isFinite(minRadiusMm) ? roundTo(minRadiusMm, 3) : Infinity,
    minRadiusPointMm,
  };
}

function lookupLinkMatrix(transforms, link) {
  if (!transforms || !link || link === 'world') return null;
  if (transforms instanceof Map) return transforms.get(link) ?? null;
  return Object.prototype.hasOwnProperty.call(transforms, link) ? transforms[link] : null;
}

function extractHarnesses(spec) {
  if (Array.isArray(spec)) return spec;
  if (spec && Array.isArray(spec.harnesses)) return spec.harnesses;
  return [];
}

function formatPoseLabel(pose) {
  if (!pose || typeof pose !== 'object' || Object.keys(pose).length === 0) return 'home';
  return Object.entries(pose)
    .map(([k, v]) => `${k}=${typeof v === 'number' ? roundTo(v, 2) : v}`)
    .join(', ');
}

function compareFindings(a, b) {
  const sr = (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9);
  if (sr !== 0) return sr;
  return String(a.id).localeCompare(String(b.id));
}

// ============================================================================
// Harness Evaluation & Wire Schedule
// ============================================================================

/**
 * Evaluate all harnesses at a given pose against bend-radius, igus fill %,
 * home slack/stretch, specLengthMm drift, and optional obstacle BVHs.
 */
export function evaluateHarnesses(spec, robot, fkFn, pose = {}, obstacleBvhs = [], options = {}) {
  const harnesses = extractHarnesses(spec);
  const samplesPerSegment = Math.max(32, options.samplesPerSegment ?? 32);
  const homePose = options.homePose ?? {};
  const specDriftTolMm = options.specDriftTolMm ?? 5.0;
  const minClearanceReqMm = options.minClearanceMm ?? 2.0;
  const endFreeMm = options.endFreeMm ?? 0;
  const penetrationTolMm = options.penetrationTolMm ?? 0;

  const transforms = fkFn ? fkFn(robot, pose) : null;
  const homeTransforms = fkFn ? fkFn(robot, homePose) : null;

  const runs = [];
  const findings = [];

  for (const h of harnesses) {
    const worldPts = h.waypoints.map((wp) =>
      transformPointColMajor(wp.xyzMm, lookupLinkMatrix(transforms, wp.link)),
    );
    const homePts = h.waypoints.map((wp) =>
      transformPointColMajor(wp.xyzMm, lookupLinkMatrix(homeTransforms, wp.link)),
    );

    const curve = sampleCatmullRom3D(worldPts, samplesPerSegment);
    const homeCurve = sampleCatmullRom3D(homePts, samplesPerSegment);
    const geom = measureCurveGeometry(curve);
    const homeGeom = measureCurveGeometry(homeCurve);

    const bundleAreaMm2 = Math.PI * (h.bundleOdMm / 2) ** 2;
    const fillLimitPct = h.channelFillLimitPct ?? DEFAULT_FILL_LIMIT_PCT;
    const channelFillPct = h.channelInnerAreaMm2 && h.channelInnerAreaMm2 > 0
      ? roundTo((bundleAreaMm2 / h.channelInnerAreaMm2) * 100, 2)
      : null;

    const deltaVsHomeMm = roundTo(geom.arcLengthMm - homeGeom.arcLengthMm, 3);
    const driftVsSpecMm = h.specLengthMm != null
      ? roundTo(geom.arcLengthMm - h.specLengthMm, 3)
      : null;

    const bendViolation = geom.minRadiusMm < h.minBendRadiusMm;
    const fillViolation = channelFillPct !== null && channelFillPct > fillLimitPct;
    const stretchViolation = h.maxStretchMm != null && deltaVsHomeMm > h.maxStretchMm;
    const slackViolation = h.slackAllowMm != null && Math.abs(deltaVsHomeMm) > h.slackAllowMm;
    const specDriftViolation = driftVsSpecMm !== null && Math.abs(driftVsSpecMm) > specDriftTolMm;

    // 0. A waypoint on a link the robot does not have would silently be placed in world coordinates
    const unknownLinks = transforms
      ? [...new Set(h.waypoints.map((wp) => wp.link).filter((l) => l && l !== 'world' && !lookupLinkMatrix(transforms, l)))]
      : [];
    if (unknownLinks.length > 0) {
      findings.push({
        id: `harness:link:${h.id}`,
        severity: 'fail',
        kind: 'harness_link',
        parts: [h.id],
        pose,
        message: `Harness ${h.name} has waypoints on unknown robot link(s): ${unknownLinks.join(', ')}`,
      });
    }

    // 1. Bend radius check
    if (bendViolation) {
      findings.push({
        id: `harness:bend:${h.id}`,
        severity: 'fail',
        kind: 'harness_bend',
        parts: [h.id],
        pose,
        value: geom.minRadiusMm,
        unit: 'mm',
        contactPointMm: geom.minRadiusPointMm,
        message: `Harness ${h.name} (${h.lane}) bend radius R${geom.minRadiusMm.toFixed(1)} mm < min R${h.minBendRadiusMm.toFixed(1)} mm at ${formatPoseLabel(pose)}`,
      });
    }

    // 2. Drag-chain / channel fill check (igus <= 60% guideline)
    if (fillViolation) {
      findings.push({
        id: `harness:fill:${h.id}`,
        severity: 'warn',
        kind: 'harness_fill',
        parts: [h.id],
        pose,
        value: channelFillPct,
        unit: '%',
        message: `Harness ${h.name} channel fill ${channelFillPct.toFixed(1)}% exceeds ${fillLimitPct.toFixed(0)}% guideline (${roundTo(bundleAreaMm2, 1)} / ${roundTo(h.channelInnerAreaMm2, 1)} mm²)`,
      });
    }

    // 3. Stretch / slack delta vs. home pose
    if (stretchViolation) {
      findings.push({
        id: `harness:stretch:${h.id}`,
        severity: 'fail',
        kind: 'harness_stretch',
        parts: [h.id],
        pose,
        value: deltaVsHomeMm,
        unit: 'mm',
        message: `Harness ${h.name} stretches +${deltaVsHomeMm.toFixed(1)} mm vs home (> max +${h.maxStretchMm.toFixed(1)} mm) at ${formatPoseLabel(pose)}`,
      });
    } else if (slackViolation) {
      findings.push({
        id: `harness:slack:${h.id}`,
        severity: 'warn',
        kind: 'harness_slack',
        parts: [h.id],
        pose,
        value: deltaVsHomeMm,
        unit: 'mm',
        message: `Harness ${h.name} length delta ${deltaVsHomeMm >= 0 ? '+' : ''}${deltaVsHomeMm.toFixed(1)} mm exceeds slack allowance ±${h.slackAllowMm.toFixed(1)} mm at ${formatPoseLabel(pose)}`,
      });
    }

    // 4. Cut-length / routing drift vs. specLengthMm
    if (specDriftViolation) {
      findings.push({
        id: `harness:spec_drift:${h.id}`,
        severity: Math.abs(driftVsSpecMm) > specDriftTolMm * 2 ? 'fail' : 'warn',
        kind: 'harness_drift',
        parts: [h.id],
        pose,
        value: driftVsSpecMm,
        unit: 'mm',
        message: `Harness ${h.name} CAD length ${geom.arcLengthMm.toFixed(1)} mm drifts ${driftVsSpecMm >= 0 ? '+' : ''}${driftVsSpecMm.toFixed(1)} mm vs spec ${h.specLengthMm.toFixed(1)} mm`,
      });
    }

    // 5. Optional cable-to-structure clearance against obstacle BVHs
    let minClearanceMm = Infinity;
    let closestObstacle = null;
    let clearancePointMm = null;
    if (Array.isArray(obstacleBvhs) && obstacleBvhs.length > 0) {
      const halfOd = h.bundleOdMm / 2;
      // The ends of a cable sit inside connectors: leave endFreeMm of its length out at both ends.
      let along = 0;
      const free = curve.map((p, i) => {
        if (i > 0) along += dist3(curve[i - 1], p);
        return along >= endFreeMm && geom.arcLengthMm - along >= endFreeMm;
      });
      for (const obs of obstacleBvhs) {
        const obsBvh = obs?.bvh ?? obs;
        const obsName = obs?.name ?? 'Structure';
        if (!obsBvh?.root) continue;
        const req = obs?.minClearanceMm ?? minClearanceReqMm;
        let obsClearanceMm = Infinity;
        let obsPointMm = null;
        const consider = (surfDist, pt) => {
          if (surfDist >= obsClearanceMm) return;
          obsClearanceMm = surfDist;
          obsPointMm = [roundTo(pt[0], 3), roundTo(pt[1], 3), roundTo(pt[2], 3)];
        };
        for (let i = 0; i < curve.length; i++) {
          if (!free[i]) continue;
          const pt = curve[i];
          const { distMm } = pointToBvhDistance(obsBvh, pt);
          consider((pointInsideBvh(obsBvh, pt) ? -distMm : distMm) - halfOd, pt);
          // A thin wall can lie between two samples.
          const next = free[i + 1] ? curve[i + 1] : null;
          const len = next ? dist3(pt, next) : 0;
          if (len > 1e-9) {
            const dir = [0, 1, 2].map((k) => (next[k] - pt[k]) / len);
            const hit = raycastBvh(obsBvh, pt, dir, { maxDist: len, minDist: 0 });
            if (hit) consider(-halfOd, pt.map((v, k) => v + dir[k] * hit.t));
          }
        }
        if (obsClearanceMm < minClearanceMm) {
          minClearanceMm = obsClearanceMm;
          closestObstacle = obsName;
          clearancePointMm = obsPointMm;
        }
        if (obsClearanceMm < -penetrationTolMm) {
          findings.push({
            id: `harness:clearance:${h.id}:${obsName}`,
            severity: 'fail',
            kind: 'harness_clearance',
            parts: [h.id, obsName],
            pose,
            clearanceMm: roundTo(obsClearanceMm, 3),
            contactPointMm: obsPointMm,
            message: `Harness ${h.name} penetrates ${obsName} by ${Math.abs(obsClearanceMm).toFixed(2)} mm at ${formatPoseLabel(pose)}`,
          });
        } else if (obsClearanceMm < req) {
          findings.push({
            id: `harness:clearance:${h.id}:${obsName}`,
            severity: 'warn',
            kind: 'harness_clearance',
            parts: [h.id, obsName],
            pose,
            clearanceMm: roundTo(obsClearanceMm, 3),
            contactPointMm: obsPointMm,
            message: `Harness ${h.name} clearance to ${obsName} is ${obsClearanceMm.toFixed(2)} mm (< ${req.toFixed(2)} mm) at ${formatPoseLabel(pose)}`,
          });
        }
      }
    }

    runs.push({
      id: h.id,
      name: h.name,
      lane: h.lane,
      bundleOdMm: h.bundleOdMm,
      bundleAreaMm2: roundTo(bundleAreaMm2, 2),
      arcLengthMm: geom.arcLengthMm,
      homeLengthMm: homeGeom.arcLengthMm,
      deltaVsHomeMm,
      specLengthMm: h.specLengthMm ?? null,
      driftVsSpecMm,
      minBendRadiusMm: h.minBendRadiusMm,
      actualMinBendRadiusMm: geom.minRadiusMm,
      minBendPointMm: geom.minRadiusPointMm,
      bendViolation,
      channelFillPct,
      channelFillLimitPct: fillLimitPct,
      fillViolation,
      stretchViolation,
      slackViolation,
      specDriftViolation,
      minClearanceMm: Number.isFinite(minClearanceMm) ? roundTo(minClearanceMm, 3) : null,
      clearanceChecked: Number.isFinite(minClearanceMm), // not without a mesh, or when all of it is cable end
      clearanceViolation: minClearanceMm < -penetrationTolMm,
      closestObstacle,
      clearancePointMm,
      curve,
    });
  }

  findings.sort(compareFindings);
  return {
    pose,
    runs,
    findings,
    summary: {
      total: runs.length,
      clearanceChecked: runs.filter((r) => r.clearanceChecked).length,
      fail: findings.filter((f) => f.severity === 'fail').length,
      warn: findings.filter((f) => f.severity === 'warn').length,
      info: findings.filter((f) => f.severity === 'info').length,
    },
  };
}

/**
 * Generate a worst-case cut-length wire schedule across a sweep of poses,
 * including termination and optional service-loop allowances.
 */
export function generateWireSchedule(spec, robot, fkFn, poses = [{}], options = {}) {
  const harnesses = extractHarnesses(spec);
  const sweep = Array.isArray(poses) && poses.length > 0 ? poses : [{}];
  const defaultTermMm = options.defaultTerminationAllowMm ?? 50;
  const homePose = options.homePose ?? {};
  const specDriftTolMm = options.specDriftTolMm ?? 5.0;

  const evals = sweep.map((pose) =>
    evaluateHarnesses({ harnesses }, robot, fkFn, pose, [], {
      samplesPerSegment: options.samplesPerSegment,
      homePose,
      specDriftTolMm,
    }),
  );

  const entries = [];
  const driftWarnings = [];
  let totalCutLengthMm = 0;

  for (let hi = 0; hi < harnesses.length; hi++) {
    const h = harnesses[hi];
    let minLen = Infinity;
    let maxLen = -Infinity;
    let worstPose = sweep[0];
    let worstBendR = Infinity;
    const homeLen = evals[0]?.runs[hi]?.homeLengthMm ?? 0;

    for (let pi = 0; pi < evals.length; pi++) {
      const r = evals[pi].runs[hi];
      if (r.arcLengthMm < minLen) minLen = r.arcLengthMm;
      if (r.arcLengthMm > maxLen) {
        maxLen = r.arcLengthMm;
        worstPose = sweep[pi];
      }
      if (r.actualMinBendRadiusMm < worstBendR) {
        worstBendR = r.actualMinBendRadiusMm;
      }
    }

    const terminationAllowMm = h.terminationAllowMm ?? defaultTermMm;
    const serviceLoopMm = h.serviceLoopMm ?? options.serviceLoopMm ?? 0;
    const cutLengthMm = roundTo(maxLen + serviceLoopMm + terminationAllowMm, 2);
    totalCutLengthMm += cutLengthMm;

    const specLengthMm = h.specLengthMm ?? null;
    const routingDriftMm = specLengthMm != null ? roundTo(maxLen - specLengthMm, 2) : null;
    const cutDriftMm = specLengthMm != null ? roundTo(cutLengthMm - specLengthMm, 2) : null;
    const hasSpecDrift = routingDriftMm !== null && Math.abs(routingDriftMm) > specDriftTolMm;
    if (hasSpecDrift) {
      driftWarnings.push({
        id: h.id,
        name: h.name,
        maxRoutedLengthMm: roundTo(maxLen, 2),
        specLengthMm,
        routingDriftMm,
      });
    }

    entries.push({
      id: h.id,
      name: h.name,
      lane: h.lane,
      bundleOdMm: h.bundleOdMm,
      homeLengthMm: roundTo(homeLen, 2),
      minLengthMm: roundTo(minLen, 2),
      maxLengthMm: roundTo(maxLen, 2),
      travelDeltaMm: roundTo(maxLen - minLen, 2),
      serviceLoopMm: roundTo(serviceLoopMm, 2),
      terminationAllowMm: roundTo(terminationAllowMm, 2),
      cutLengthMm,
      specLengthMm,
      routingDriftMm,
      cutDriftMm,
      hasSpecDrift,
      worstPose,
      minBendRadiusMm: h.minBendRadiusMm,
      worstBendRadiusMm: Number.isFinite(worstBendR) ? roundTo(worstBendR, 2) : Infinity,
    });
  }

  return {
    entries,
    poseCount: sweep.length,
    totalCutLengthMm: roundTo(totalCutLengthMm, 2),
    driftWarnings,
  };
}

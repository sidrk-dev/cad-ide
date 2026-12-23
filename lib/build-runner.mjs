import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { withB123dPath } from './b123d-build.mjs';
import { windowsProgram } from './find-program.mjs';

export const ALLOWED_BUILD_MODES = Object.freeze(['mesh-only', 'parts', 'fast']);
export const PART_NAME_RE = /^[A-Za-z0-9_]+$/;
export const MAX_REBUILD_PARTS = 30;
export const MAX_TAIL_LINES = 200;
export const MAX_ERRORS = 50;

const ALLOWED_MODE_SET = new Set(ALLOWED_BUILD_MODES);
const NON_PART_PREFIXES = new Set([
  'faulty', 'on', 'shape', 'file', 'traceback', 'error', 'warning', 'draw', 'r8',
]);

export function isLoopbackHost(host) {
  if (typeof host !== 'string') return false;
  let h = host.trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  if (h === 'localhost' || h === '::1' || h === '::ffff:127.0.0.1') return true;
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  return Number(m[1]) <= 255 && Number(m[2]) <= 255 && Number(m[3]) <= 255;
}

export function parseBuildLine(rawLine) {
  if (typeof rawLine !== 'string') return null;
  const line = rawLine.replace(/\r$/, '');
  const trimmed = line.trim();
  if (!trimmed) return null;

  // === Daedalus R8 build (mesh-only, jobs=16, cache=on) ===
  let m = /^===\s*Daedalus R8 build \(([^,)]+),\s*jobs=(\d+),\s*cache=(on|off)\)\s*===$/.exec(trimmed);
  if (m) {
    return {
      type: 'start',
      mode: m[1].trim(),
      jobs: Number(m[2]),
      cache: m[3] === 'on',
    };
  }

  // === Daedalus R8 build (fast) PASSED in 12.34s ===
  m = /^===\s*Daedalus R8 build \(([^)]+)\)\s+PASSED in (\d+(?:\.\d+)?)s\s*===$/.exec(trimmed);
  if (m) {
    return {
      type: 'done',
      ok: true,
      mode: m[1].trim(),
      totalSec: Number(m[2]),
    };
  }

  // === Done (mesh-only) in 1.23s ===
  m = /^===\s*Done \(([^)]+)\) in (\d+(?:\.\d+)?)s\s*===$/.exec(trimmed);
  if (m) {
    return {
      type: 'done',
      ok: true,
      mode: m[1].trim(),
      totalSec: Number(m[2]),
    };
  }

  //   [ok] model.py                 0.42s
  //   [ok] slim.reels               0.05s (cached)
  m = /^\s*\[ok\]\s+(.+?)\s+(\d+(?:\.\d+)?)s(?:\s+\(([^)]+)\))?\s*$/.exec(line);
  if (m) {
    return {
      type: 'step',
      name: m[1].trim(),
      dt: Number(m[2]),
      suffix: (m[3] || '').trim(),
    };
  }

  //   [ok] fast home check (42 touching pairs, 0 interferences)
  m = /^\s*\[ok\]\s+([^(]+?)(?:\s+\(([^)]+)\))?\s*$/.exec(line);
  if (m) {
    return {
      type: 'step',
      name: m[1].trim(),
      dt: 0,
      suffix: (m[2] || '').trim(),
    };
  }

  // [fast_assemble] 617 parts (616 cached, 1 built across 1 workers) in 0.55s
  m = /^\[fast_assemble\]\s+(\d+)\s+parts\s+\((\d+)\s+cached,\s+(\d+)\s+built(?: across (\d+) workers)?\)\s+in\s+(\d+(?:\.\d+)?)s$/.exec(trimmed);
  if (m) {
    return {
      type: 'assemble_summary',
      parts: Number(m[1]),
      cached: Number(m[2]),
      built: Number(m[3]),
      workers: m[4] ? Number(m[4]) : null,
      durationSec: Number(m[5]),
    };
  }

  // Failure lines from fast_build.py / fast_assemble.py
  m = /(?:RuntimeError:\s*)?Step '([^']+)' failed \(exit (\d+)\)/.exec(trimmed);
  if (m) {
    return { type: 'error', step: m[1], exitCode: Number(m[2]), message: trimmed };
  }
  m = /(?:RuntimeError:\s*)?Generator '([^']+)' failed \(exit (\d+)\)/.exec(trimmed);
  if (m) {
    return { type: 'error', step: m[1], exitCode: Number(m[2]), message: trimmed };
  }
  m = /(?:RuntimeError:\s*)?Compile '([^']+)' failed:/.exec(trimmed);
  if (m) {
    return { type: 'error', step: m[1], message: trimmed };
  }
  m = /(?:RuntimeError:\s*)?Step '([^']+)' missing expected (?:output|line)/.exec(trimmed);
  if (m) {
    return { type: 'error', step: m[1], message: trimmed };
  }
  m = /(?:RuntimeError:\s*)?Invalid shape ([A-Za-z0-9_]+):/.exec(trimmed);
  if (m) {
    return { type: 'error', step: 'fast_assemble', part: m[1], message: trimmed };
  }
  if (/^(?:SystemExit:\s*)?Home interference in mm3:/.test(trimmed)) {
    return { type: 'error', step: 'fast home check', message: trimmed };
  }

  return null;
}

export function parseAssembleLog(text) {
  const result = {
    ok: false,
    hasSummary: false,
    parts: null,
    cached: null,
    built: null,
    workers: null,
    durationSec: null,
    validCount: 0,
    invalid: [],
  };
  if (typeof text !== 'string' || !text.trim()) return result;

  const invalidSet = new Set();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;

    // [fast_assemble] 617 parts (616 cached, 1 built across 1 workers) in 0.55s
    const sum = /^\[fast_assemble\]\s+(\d+)\s+parts\s+\((\d+)\s+cached,\s+(\d+)\s+built(?: across (\d+) workers)?\)\s+in\s+(\d+(?:\.\d+)?)s$/.exec(line);
    if (sum) {
      result.hasSummary = true;
      result.parts = Number(sum[1]);
      result.cached = Number(sum[2]);
      result.built = Number(sum[3]);
      result.workers = sum[4] ? Number(sum[4]) : null;
      result.durationSec = Number(sum[5]);
      continue;
    }

    // Ignore STEP export lines appended by --step-only or other [fast_assemble] status lines
    if (line.startsWith('[') || /^R8\/Daedalus_R8\.step\s*:/.test(line)) continue;

    const invErr = /Invalid shape ([A-Za-z0-9_]+):/.exec(line);
    if (invErr) {
      invalidSet.add(invErr[1]);
      continue;
    }

    const shapeMatch = /^([A-Za-z0-9_]+)\s+(.+)$/.exec(line);
    if (shapeMatch) {
      const partName = shapeMatch[1];
      const msg = shapeMatch[2];
      if (msg.toLowerCase().includes('seems to be valid')) {
        result.validCount++;
      } else if (!NON_PART_PREFIXES.has(partName.toLowerCase()) && !msg.startsWith(':')) {
        invalidSet.add(partName);
      }
    }
  }

  result.invalid = Array.from(invalidSet);
  result.ok = result.hasSummary && result.invalid.length === 0;
  return result;
}

export function parseInterfacesLog(text) {
  if (typeof text !== 'string' || !text.trim()) {
    return { status: 'missing', passed: false, detail: '' };
  }
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.includes('R8_INTERFACE_CHECKS_PASSED')) {
    const note = lines.find((l) => /passed$/i.test(l) && l !== 'R8_INTERFACE_CHECKS_PASSED') || 'R8_INTERFACE_CHECKS_PASSED';
    return { status: 'pass', passed: true, detail: note };
  }
  const detail = lines[lines.length - 1] || 'Interface checks failed';
  return { status: 'fail', passed: false, detail };
}

export function validateBuildRequest(input, validPartNames = null) {
  if (!input || typeof input !== 'object') {
    return { ok: false, status: 400, error: 'Request body must be a JSON object' };
  }
  const mode = input.mode;
  if (typeof mode !== 'string' || !ALLOWED_MODE_SET.has(mode)) {
    return {
      ok: false,
      status: 400,
      error: `Invalid build mode "${String(mode ?? '')}". Allowed modes: ${ALLOWED_BUILD_MODES.join(', ')}.`,
    };
  }

  if (mode === 'parts') {
    if (!Array.isArray(input.parts) || input.parts.length === 0) {
      return { ok: false, status: 400, error: 'parts mode requires a non-empty array of part names' };
    }
    if (input.parts.length > MAX_REBUILD_PARTS) {
      return { ok: false, status: 400, error: `At most ${MAX_REBUILD_PARTS} parts may be rebuilt at once` };
    }
    const validSet = validPartNames instanceof Set
      ? validPartNames
      : (Array.isArray(validPartNames) ? new Set(validPartNames) : null);

    const unique = [];
    const seen = new Set();
    const unknown = [];
    for (const raw of input.parts) {
      if (typeof raw !== 'string' || !PART_NAME_RE.test(raw)) {
        return {
          ok: false,
          status: 400,
          error: `Invalid part name "${String(raw)}". Only [A-Za-z0-9_] characters are allowed.`,
        };
      }
      if (validSet && !validSet.has(raw)) {
        unknown.push(raw);
      }
      if (!seen.has(raw)) {
        seen.add(raw);
        unique.push(raw);
      }
    }
    if (validSet && unknown.length > 0) {
      const sample = unknown.slice(0, 5).join(', ') + (unknown.length > 5 ? ` (+${unknown.length - 5} more)` : '');
      return {
        ok: false,
        status: 400,
        error: `Unknown part(s) not in current model: ${sample}`,
      };
    }
    return {
      ok: true,
      mode: 'parts',
      parts: unique,
      argv: ['--parts', unique.join(',')],
    };
  }

  if (mode === 'mesh-only') {
    return { ok: true, mode: 'mesh-only', parts: [], argv: ['--mesh-only'] };
  }
  return { ok: true, mode: 'fast', parts: [], argv: ['--fast'] };
}

function resolveRealSafe(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function isRegularFileInside(rootDir, targetPath) {
  try {
    const resolvedRoot = resolveRealSafe(rootDir);
    const lst = fs.lstatSync(targetPath);
    if (!lst.isFile() || lst.isSymbolicLink()) return false;
    const resolvedTarget = resolveRealSafe(targetPath);
    return resolvedTarget.startsWith(resolvedRoot + path.sep);
  } catch {
    return false;
  }
}

export function detectExternalBuildProcess(rootDir, opts = {}) {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'linux') return { active: false, pid: null, mode: null };

  const procDir = opts.procDir ?? '/proc';
  const ignorePids = opts.ignorePids instanceof Set ? opts.ignorePids : new Set();
  const ignorePgid = Number.isInteger(opts.ignorePgid) ? opts.ignorePgid : null;
  const targetRoot = resolveRealSafe(rootDir);

  let entries;
  try {
    entries = fs.readdirSync(procDir);
  } catch {
    return { active: false, pid: null, mode: null };
  }

  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid || ignorePids.has(pid)) continue;

    let cmdBuf;
    try {
      cmdBuf = fs.readFileSync(path.join(procDir, name, 'cmdline'));
    } catch {
      continue;
    }
    if (!cmdBuf || cmdBuf.length === 0) continue;
    const args = cmdBuf.toString('utf8').split('\0').filter(Boolean);
    if (args.length === 0) continue;

    const joined = args.join(' ');
    const isBuildProc = args.some((a) => /(?:^|\/)(?:fast_build\.py|fast_assemble\.py|build(?:\.legacy)?\.sh)$/.test(a))
      || /(?:^|\s|\/)R8\/(?:fast_build\.py|fast_assemble\.py|build(?:\.legacy)?\.sh)(?:\s|$)/.test(joined);
    if (!isBuildProc) continue;

    // Exclude our own build's process group
    if (ignorePgid !== null) {
      try {
        const statText = fs.readFileSync(path.join(procDir, name, 'stat'), 'utf8');
        const rparen = statText.lastIndexOf(')');
        if (rparen !== -1) {
          const fields = statText.slice(rparen + 2).trim().split(/\s+/);
          const pgrp = Number(fields[2]);
          if (pgrp === ignorePgid) continue;
        }
      } catch {
        // Ignore stat read race
      }
    }

    // Confirm the process belongs to this workspace root
    let matchesRoot = joined.includes(targetRoot);
    if (!matchesRoot) {
      try {
        const cwd = resolveRealSafe(fs.readlinkSync(path.join(procDir, name, 'cwd')));
        matchesRoot = cwd === targetRoot || cwd.startsWith(targetRoot + path.sep);
      } catch {
        matchesRoot = false;
      }
    }
    if (!matchesRoot) continue;

    let mode = 'external';
    if (args.includes('--parts')) mode = 'parts';
    else if (args.includes('--mesh-only')) mode = 'mesh-only';
    else if (args.includes('--fast')) mode = 'fast';

    return { active: true, pid, mode };
  }

  return { active: false, pid: null, mode: null };
}

function loadProjectConfigSafe(rootDir) {
  const cfgPath = path.join(rootDir, 'cad-ide.json');
  try {
    if (!isRegularFileInside(rootDir, cfgPath)) return null;
    const raw = fs.readFileSync(cfgPath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function createBuildRunner(options = {}) {
  const rootDir = path.resolve(options.root || process.cwd());
  const host = options.host ?? '127.0.0.1';
  const onChange = typeof options.onChange === 'function' ? options.onChange : null;
  const throttleMs = Number.isFinite(options.throttleMs) ? Math.max(0, options.throttleMs) : 250;
  const pollIntervalMs = Number.isFinite(options.pollIntervalMs) ? Math.max(100, options.pollIntervalMs) : 1500;
  const recentWriteWindowMs = Number.isFinite(options.recentWriteWindowMs) ? Math.max(200, options.recentWriteWindowMs) : 3000;
  const ownCooldownMs = Number.isFinite(options.ownCooldownMs) ? Math.max(0, options.ownCooldownMs) : 1200;
  const killGraceMs = Number.isFinite(options.killGraceMs) ? Math.max(200, options.killGraceMs) : 5000;
  const procDir = options.procDir;
  const platform = options.platform;
  const commandBuilder = typeof options.commandBuilder === 'function' ? options.commandBuilder : null;
  const requireBuildScript = options.requireBuildScript !== false;
  const projectConfig = options.projectConfig !== undefined ? options.projectConfig : loadProjectConfigSafe(rootDir);

  const checksDir = path.join(rootDir, 'checks');
  const assembleLogPath = path.join(checksDir, 'assemble8.log');
  const interfacesLogPath = path.join(checksDir, 'interfaces8.log');
  const r8Dir = path.join(rootDir, 'R8');
  const meshDir = path.join(r8Dir, 'mesh');

  let disposed = false;

  // Own build state
  let ownProc = null;
  let ownPgid = null;
  let ownMode = null;
  let ownStartedAt = null;
  let ownCancelling = false;
  let ownSteps = [];
  let ownTail = [];
  let ownErrors = [];
  let ownSawMarker = false;
  let ownPreOutputs = null;
  let ownParsedDone = null;
  let ownAssembleSummary = null;
  let lastOwnFinishAt = 0;
  let killTimer = null;

  // External build detection state
  let externalActive = false;
  let externalMode = null;
  let externalStartedAt = null;
  let lastExternalWriteAt = 0;
  let externalClearTimer = null;

  // Last completed build summary (merged from own runner + passive logs)
  let last = {
    ok: null,
    mode: null,
    totalSec: null,
    parts: null,
    cached: null,
    built: null,
    invalid: [],
    interfaces: 'missing',
    warnings: [],
    errors: [],
    finishedAt: null,
  };
  let lastAssembleMtime = 0;
  let lastInterfacesMtime = 0;
  let baselineMeshMtime = 0;
  try {
    if (fs.existsSync(meshDir)) baselineMeshMtime = fs.statSync(meshDir).mtimeMs;
  } catch {}

  // Throttled change emission (<= 4/s by default)
  let lastEmitAt = 0;
  let trailingEmitTimer = null;
  let lastEmittedDigest = '';

  const watchers = [];
  const watchedDirs = new Set();
  let logReadTimer = null;
  let pollTimer = null;

  function hasProjectBuildConfig() {
    const b = projectConfig?.build;
    if (!b || typeof b !== 'object') return false;
    if (typeof b.command === 'string' && b.command.trim()) return true;
    if (Array.isArray(b.command) && b.command.length > 0 && typeof b.command[0] === 'string') return true;
    if (b.command && typeof b.command === 'object' && Object.values(b.command).some(v => v && (typeof v === 'string' || Array.isArray(v)))) return true;
    return false;
  }

  function resolveProjectBuildSpec(validated) {
    const b = projectConfig?.build;
    if (!b || typeof b !== 'object') return null;
    let rawCmd = b.command;
    if (rawCmd && typeof rawCmd === 'object' && !Array.isArray(rawCmd)) {
      rawCmd = rawCmd[validated.mode] ?? rawCmd.default ?? rawCmd.fast ?? rawCmd['mesh-only'] ?? null;
    }
    if (!rawCmd) return null;

    const cwd = b.cwd ? path.resolve(rootDir, b.cwd) : rootDir;
    const env = withB123dPath({ ...process.env, ...(b.env && typeof b.env === 'object' ? b.env : {}) });
    const substitute = (token) => String(token)
      .replace(/\{mode\}/g, validated.mode)
      .replace(/\{parts\}/g, validated.parts.join(','))
      .replace(/\{root\}/g, rootDir);

    if (Array.isArray(rawCmd)) {
      const [bin, ...rest] = rawCmd.map(substitute);
      const extraArgs = Array.isArray(b.args)
        ? b.args.map(substitute)
        : (b.passModeArgs ? validated.argv : []);
      return { command: bin, args: [...rest, ...extraArgs], cwd, env, shell: Boolean(b.shell) };
    }
    if (typeof rawCmd === 'string' && rawCmd.trim()) {
      const cmdStr = substitute(rawCmd.trim());
      const extraArgs = Array.isArray(b.args)
        ? b.args.map(substitute)
        : (b.passModeArgs ? validated.argv : []);
      const isWin = process.platform === 'win32';
      if (extraArgs.length === 0) {
        return {
          command: isWin ? (process.env.COMSPEC || 'cmd.exe') : '/bin/sh',
          args: isWin ? ['/d', '/s', '/c', cmdStr] : ['-c', cmdStr],
          cwd,
          env,
          shell: false,
        };
      }
      return {
        command: cmdStr,
        args: extraArgs,
        cwd,
        env,
        shell: true,
      };
    }
    return null;
  }

  function snapshotOutputs(expectedOutputs) {
    if (!Array.isArray(expectedOutputs) || expectedOutputs.length === 0) return null;
    const map = new Map();
    for (const rel of expectedOutputs) {
      if (typeof rel !== 'string' || !rel.trim()) continue;
      const abs = path.resolve(rootDir, rel);
      try {
        const st = fs.statSync(abs);
        map.set(rel, { abs, exists: st.isFile(), mtimeMs: st.mtimeMs, size: st.size });
      } catch {
        map.set(rel, { abs, exists: false, mtimeMs: 0, size: 0 });
      }
    }
    return map;
  }

  function checkOutputsRefreshed(preMap) {
    if (!preMap || preMap.size === 0) return false;
    for (const pre of preMap.values()) {
      try {
        const st = fs.statSync(pre.abs);
        if (!st.isFile()) return false;
        const changed = !pre.exists || st.mtimeMs !== pre.mtimeMs || st.size !== pre.size;
        if (!changed) return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  function checkTriggerEnabled() {
    if (!isLoopbackHost(host)) return false;
    if (!requireBuildScript) return true;
    if (hasProjectBuildConfig()) return true;
    return isRegularFileInside(rootDir, path.join(r8Dir, 'build.sh'));
  }

  function getStatus() {
    const running = Boolean(ownProc || externalActive);
    const external = Boolean(!ownProc && externalActive);
    return {
      running,
      external,
      mode: ownProc ? ownMode : (external ? (externalMode || 'external') : null),
      startedAt: ownProc ? ownStartedAt : (external ? externalStartedAt : null),
      steps: ownSteps.map((s) => ({ name: s.name, dt: s.dt, suffix: s.suffix })),
      tail: ownTail.slice(),
      errors: ownErrors.slice(),
      last: {
        ok: last.ok,
        mode: last.mode,
        totalSec: last.totalSec,
        parts: last.parts,
        cached: last.cached,
        built: last.built,
        invalid: last.invalid.slice(),
        interfaces: last.interfaces,
        warnings: last.warnings.slice(),
        errors: last.errors.slice(),
        finishedAt: last.finishedAt,
      },
      triggerEnabled: checkTriggerEnabled(),
    };
  }

  function emitNow(force = false) {
    if (disposed || !onChange) return;
    const snap = getStatus();
    const digest = JSON.stringify(snap);
    if (!force && digest === lastEmittedDigest) return;
    lastEmittedDigest = digest;
    lastEmitAt = Date.now();
    try {
      onChange(snap);
    } catch {}
  }

  function scheduleEmit(force = false) {
    if (disposed || !onChange) return;
    const now = Date.now();
    const elapsed = now - lastEmitAt;
    if (throttleMs === 0 || elapsed >= throttleMs) {
      if (trailingEmitTimer) {
        clearTimeout(trailingEmitTimer);
        trailingEmitTimer = null;
      }
      emitNow(force);
      return;
    }
    if (!trailingEmitTimer) {
      trailingEmitTimer = setTimeout(() => {
        trailingEmitTimer = null;
        emitNow(force);
      }, Math.max(1, throttleMs - elapsed));
      trailingEmitTimer.unref?.();
    }
  }

  function pushTailLine(line) {
    const clean = String(line ?? '').replace(/\r$/, '');
    ownTail.push(clean);
    if (ownTail.length > MAX_TAIL_LINES) {
      ownTail.splice(0, ownTail.length - MAX_TAIL_LINES);
    }
  }

  async function readPassiveLogs({ fromWatch = false } = {}) {
    let changed = false;
    let assembleInfo = null;
    let assembleMtime = 0;
    let interfacesInfo = { status: 'missing', passed: false, detail: '' };
    let interfacesMtime = 0;

    try {
      if (isRegularFileInside(rootDir, assembleLogPath)) {
        const st = await fsp.stat(assembleLogPath);
        assembleMtime = st.mtimeMs;
        const txt = await fsp.readFile(assembleLogPath, 'utf8');
        assembleInfo = parseAssembleLog(txt);
      }
    } catch {}

    try {
      if (isRegularFileInside(rootDir, interfacesLogPath)) {
        const st = await fsp.stat(interfacesLogPath);
        interfacesMtime = st.mtimeMs;
        const txt = await fsp.readFile(interfacesLogPath, 'utf8');
        interfacesInfo = parseInterfacesLog(txt);
      }
    } catch {}

    const inOwnCooldown = Boolean(ownProc) || (Date.now() - lastOwnFinishAt < ownCooldownMs);

    if (assembleInfo) {
      const isNewerAssemble = assembleMtime > lastAssembleMtime + 1;
      if (isNewerAssemble || last.parts === null) {
        lastAssembleMtime = assembleMtime;
        if (assembleInfo.hasSummary) {
          last.parts = assembleInfo.parts;
          last.cached = assembleInfo.cached;
          last.built = assembleInfo.built;
          last.invalid = assembleInfo.invalid;

          // If this assemble update came from an external build (not our runner), update summary timing/status
          if (!ownProc && (!last.finishedAt || assembleMtime > last.finishedAt + 1500 || last.mode === null)) {
            if (!last.mode || (fromWatch && !inOwnCooldown)) {
              // If interfaces8.log was updated alongside this assemble8.log, treat as verify/fast; else passive
              if (fromWatch && !inOwnCooldown) {
                last.mode = (interfacesMtime >= assembleMtime - 2000 && interfacesInfo.status !== 'missing')
                  ? 'fast'
                  : 'mesh-only';
              }
            }
            if (assembleInfo.durationSec !== null) {
              last.totalSec = assembleInfo.durationSec;
            }
            last.finishedAt = Math.round(assembleMtime);
            const ifaceFailed = interfacesInfo.status === 'fail' && interfacesMtime >= assembleMtime - 2000;
            last.ok = assembleInfo.invalid.length === 0 && !ifaceFailed;
          } else if (assembleInfo.invalid.length > 0) {
            last.ok = false;
          }
          changed = true;
        } else if (assembleInfo.invalid.length > 0) {
          last.invalid = assembleInfo.invalid;
          last.ok = false;
          changed = true;
        }
      }

      // Incomplete assemble8.log recently written externally -> build in progress
      if (!inOwnCooldown && !assembleInfo.hasSummary && Date.now() - assembleMtime < recentWriteWindowMs) {
        markExternalWrite(Date.now());
      }
    }

    if (interfacesMtime !== lastInterfacesMtime || last.interfaces !== interfacesInfo.status) {
      lastInterfacesMtime = interfacesMtime;
      last.interfaces = interfacesInfo.status;
      if (interfacesInfo.status === 'fail' && (!lastAssembleMtime || interfacesMtime >= lastAssembleMtime - 2000)) {
        last.ok = false;
      }
      changed = true;
    }

    if (changed) scheduleEmit();
  }

  function scheduleExternalClear() {
    if (externalClearTimer) clearTimeout(externalClearTimer);
    const remaining = Math.max(50, recentWriteWindowMs - (Date.now() - lastExternalWriteAt) + 50);
    externalClearTimer = setTimeout(() => {
      externalClearTimer = null;
      refreshExternalState();
    }, remaining);
    externalClearTimer.unref?.();
  }

  function markExternalWrite(now = Date.now()) {
    if (ownProc || now - lastOwnFinishAt < ownCooldownMs) return;
    lastExternalWriteAt = now;
    if (!externalActive) {
      externalActive = true;
      externalMode = externalMode || 'external';
      externalStartedAt = externalStartedAt || now;
      scheduleEmit();
    }
    scheduleExternalClear();
  }

  function hasRecentUnfinishedMeshWrite(now = Date.now()) {
    // Check if R8/mesh has a very recent write newer than assemble8.log (and newer than startup/own build)
    try {
      if (!fs.existsSync(meshDir)) return false;
      const st = fs.statSync(meshDir);
      if (now - st.mtimeMs >= recentWriteWindowMs) return false;
      const newerThanBaseline = st.mtimeMs > baselineMeshMtime + 1;
      const newerThanPriorLog = lastAssembleMtime > 0 && st.mtimeMs > lastAssembleMtime + 200;
      if ((newerThanBaseline || newerThanPriorLog) && st.mtimeMs > lastAssembleMtime + 200) {
        return true;
      }
    } catch {}
    return false;
  }

  function refreshExternalState() {
    if (disposed) return false;
    if (ownProc) {
      if (externalActive) {
        externalActive = false;
        externalMode = null;
        externalStartedAt = null;
      }
      return false;
    }

    const now = Date.now();
    const inOwnCooldown = now - lastOwnFinishAt < ownCooldownMs;
    const procHit = detectExternalBuildProcess(rootDir, {
      platform,
      procDir,
      ignorePgid: ownPgid,
    });

    const recentWriteActive = !inOwnCooldown && (
      (lastExternalWriteAt > 0 && now - lastExternalWriteAt < recentWriteWindowMs) ||
      hasRecentUnfinishedMeshWrite(now)
    );

    const nextActive = procHit.active || recentWriteActive;
    const nextMode = procHit.active ? (procHit.mode || 'external') : (nextActive ? (externalMode || 'external') : null);

    if (nextActive !== externalActive || (nextActive && nextMode !== externalMode)) {
      externalActive = nextActive;
      externalMode = nextActive ? nextMode : null;
      externalStartedAt = nextActive ? (externalStartedAt || now) : null;
      scheduleEmit();
      if (!nextActive) {
        // Re-read logs when an external build finishes so counts/timing refresh immediately
        readPassiveLogs({ fromWatch: true }).catch(() => {});
      }
    }

    return externalActive;
  }

  function schedulePassiveLogRead() {
    if (disposed) return;
    if (logReadTimer) clearTimeout(logReadTimer);
    logReadTimer = setTimeout(() => {
      logReadTimer = null;
      readPassiveLogs({ fromWatch: true }).catch(() => {});
    }, 120);
    logReadTimer.unref?.();
  }

  function attachDirWatcher(dir, onEvent) {
    if (disposed || watchedDirs.has(dir) || !fs.existsSync(dir)) return;
    try {
      const w = fs.watch(dir, (eventType, filename) => {
        if (disposed) return;
        onEvent(eventType, filename ? String(filename) : '');
      });
      w.on('error', () => {
        watchedDirs.delete(dir);
      });
      watchers.push(w);
      watchedDirs.add(dir);
    } catch {}
  }

  function initWatchers() {
    attachDirWatcher(checksDir, (_ev, filename) => {
      if (!filename || /^(assemble8|interfaces8)\.log$/.test(filename)) {
        if (filename === 'assemble8.log') {
          // If assemble8.log is actively written externally, refresh logs and check in-progress state
          schedulePassiveLogRead();
        } else {
          schedulePassiveLogRead();
        }
      }
    });

    attachDirWatcher(meshDir, (_ev, filename) => {
      if (!filename || filename.startsWith('.')) return;
      if (filename.toLowerCase().endsWith('.stl')) {
        markExternalWrite(Date.now());
      }
    });

    // Watch root for checks/ or R8/ creation if absent at startup
    attachDirWatcher(rootDir, (_ev, filename) => {
      if (filename === 'checks') {
        attachDirWatcher(checksDir, (_e, fn) => {
          if (!fn || /^(assemble8|interfaces8)\.log$/.test(fn)) schedulePassiveLogRead();
        });
        schedulePassiveLogRead();
      } else if (filename === 'R8') {
        attachDirWatcher(r8Dir, (_e, fn) => {
          if (fn === 'mesh') {
            attachDirWatcher(meshDir, (_e2, fn2) => {
              if (fn2 && !fn2.startsWith('.') && fn2.toLowerCase().endsWith('.stl')) {
                markExternalWrite(Date.now());
              }
            });
          }
        });
      }
    });

    attachDirWatcher(r8Dir, (_ev, filename) => {
      if (filename === 'mesh') {
        attachDirWatcher(meshDir, (_e2, fn2) => {
          if (fn2 && !fn2.startsWith('.') && fn2.toLowerCase().endsWith('.stl')) {
            markExternalWrite(Date.now());
          }
        });
      }
    });
  }

  function handleStreamLine(line) {
    pushTailLine(line);
    const marker = projectConfig?.build?.allowSegfaultAfterMarker;
    if (typeof marker === 'string' && marker.length > 0 && String(line ?? '').includes(marker)) {
      ownSawMarker = true;
    }
    const parsed = parseBuildLine(line);
    if (parsed) {
      if (parsed.type === 'step') {
        ownSteps.push({ name: parsed.name, dt: parsed.dt, suffix: parsed.suffix });
      } else if (parsed.type === 'done') {
        ownParsedDone = parsed;
      } else if (parsed.type === 'assemble_summary') {
        ownAssembleSummary = parsed;
      } else if (parsed.type === 'error') {
        ownErrors.push({
          step: parsed.step || null,
          part: parsed.part || null,
          exitCode: Number.isInteger(parsed.exitCode) ? parsed.exitCode : null,
          message: parsed.message || String(line ?? '').trim(),
        });
        if (ownErrors.length > MAX_ERRORS) {
          ownErrors.splice(0, ownErrors.length - MAX_ERRORS);
        }
      }
    }
    scheduleEmit();
  }

  function attachLineReader(stream) {
    if (!stream) return { flush: () => {} };
    let buf = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        handleStreamLine(line);
      }
    });
    return {
      flush() {
        if (buf.length > 0) {
          const rem = buf;
          buf = '';
          handleStreamLine(rem);
        }
      },
    };
  }

  function startBuild(request, { validPartNames = null } = {}) {
    if (disposed) {
      return { ok: false, status: 503, error: 'Build runner has been shut down' };
    }
    if (!checkTriggerEnabled()) {
      return {
        ok: false,
        status: 403,
        error: 'Build trigger is disabled (requires loopback host and R8/build.sh or a build.command in cad-ide.json)',
      };
    }

    const validated = validateBuildRequest(request, validPartNames);
    if (!validated.ok) return validated;

    // Single-flight: refuse if our build OR an external build is running
    if (ownProc) {
      return { ok: false, status: 409, error: 'A build is already in progress' };
    }
    if (refreshExternalState()) {
      return { ok: false, status: 409, error: 'An external build is currently in progress' };
    }

    const spec = commandBuilder
      ? commandBuilder(validated.argv, rootDir, validated.mode)
      : (resolveProjectBuildSpec(validated) || {
          command: 'bash',
          args: ['-c', 'source env.sh && bash R8/build.sh "$@"', 'cad-ide-build', ...validated.argv],
          cwd: rootDir,
        });

    const preOutputs = snapshotOutputs(projectConfig?.build?.expectedOutputs);

    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd || rootDir,
      env: spec.env || process.env,
      shell: Boolean(spec.shell),
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    ownProc = child;
    ownPgid = child.pid ?? null;
    ownMode = validated.mode;
    ownStartedAt = Date.now();
    ownCancelling = false;
    ownSteps = [];
    ownTail = [];
    ownErrors = [];
    ownSawMarker = false;
    ownPreOutputs = preOutputs;
    ownParsedDone = null;
    ownAssembleSummary = null;
    externalActive = false;
    externalMode = null;
    externalStartedAt = null;

    const outReader = attachLineReader(child.stdout);
    const errReader = attachLineReader(child.stderr);

    let finalizing = false;
    const finalize = async (code, signal, spawnErr = null) => {
      if (ownProc !== child || finalizing) return;
      finalizing = true;
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      outReader.flush();
      errReader.flush();
      if (spawnErr) {
        pushTailLine(`[cad-ide] failed to spawn build: ${spawnErr.message}`);
      }

      const mode = ownMode;
      const startedAt = ownStartedAt;
      const wasCancelled = ownCancelling;
      const parsedDone = ownParsedDone;
      const asmSum = ownAssembleSummary;

      // Re-read passive logs on disk so part counts & invalid shapes are up-to-date
      let diskAssemble = null;
      let diskInterfaces = { status: 'missing', passed: false, detail: '' };
      let diskAssembleMtime = 0;
      let diskInterfacesMtime = 0;
      try {
        if (isRegularFileInside(rootDir, assembleLogPath)) {
          const st = await fsp.stat(assembleLogPath);
          diskAssembleMtime = st.mtimeMs;
          diskAssemble = parseAssembleLog(await fsp.readFile(assembleLogPath, 'utf8'));
        }
      } catch {}
      try {
        if (isRegularFileInside(rootDir, interfacesLogPath)) {
          const st = await fsp.stat(interfacesLogPath);
          diskInterfacesMtime = st.mtimeMs;
          diskInterfaces = parseInterfacesLog(await fsp.readFile(interfacesLogPath, 'utf8'));
        }
      } catch {}

      if (diskAssembleMtime) lastAssembleMtime = Math.max(lastAssembleMtime, diskAssembleMtime);
      if (diskInterfacesMtime) lastInterfacesMtime = Math.max(lastInterfacesMtime, diskInterfacesMtime);

      const elapsedSec = Number(((Date.now() - startedAt) / 1000).toFixed(2));
      const totalSec = parsedDone?.totalSec ?? elapsedSec;
      const parts = diskAssemble?.hasSummary ? diskAssemble.parts : (asmSum?.parts ?? last.parts);
      const cached = diskAssemble?.hasSummary ? diskAssemble.cached : (asmSum?.cached ?? last.cached);
      const built = diskAssemble?.hasSummary ? diskAssemble.built : (asmSum?.built ?? last.built);
      const invalid = diskAssemble ? diskAssemble.invalid : [];
      const interfaces = diskInterfaces.status;

      const marker = projectConfig?.build?.allowSegfaultAfterMarker;
      const isSegfaultExit = signal === 'SIGSEGV' || signal === 'SIGABRT'
        || code === 139 || code === 134 || code === -11
        || code === 3221225477 || code === -1073741819;
      const toleratedSegfault = Boolean(
        !spawnErr && !wasCancelled && code !== 0 && isSegfaultExit
        && typeof marker === 'string' && marker.length > 0 && ownSawMarker
        && checkOutputsRefreshed(ownPreOutputs),
      );
      const warnings = toleratedSegfault
        ? ['Process exited with segfault after completion marker (OCCT teardown)']
        : [];
      if (toleratedSegfault) {
        pushTailLine(`[cad-ide] warning: ${warnings[0]}`);
      }

      const ok = !spawnErr && !wasCancelled && (code === 0 || toleratedSegfault) && invalid.length === 0;

      last = {
        ok,
        mode,
        totalSec,
        parts,
        cached,
        built,
        invalid,
        interfaces,
        warnings,
        errors: ownErrors.slice(),
        finishedAt: Date.now(),
      };

      ownProc = null;
      ownPgid = null;
      ownMode = null;
      ownStartedAt = null;
      ownCancelling = false;
      ownSawMarker = false;
      ownPreOutputs = null;
      lastOwnFinishAt = Date.now();
      try {
        if (fs.existsSync(meshDir)) {
          baselineMeshMtime = Math.max(baselineMeshMtime, fs.statSync(meshDir).mtimeMs);
        }
      } catch {}

      scheduleEmit(true);
    };

    child.on('error', (err) => {
      finalize(1, null, err).catch(() => {});
    });
    // 'close' waits for every process that holds the output pipe. After a cancel, a stray one must not
    // keep the build "running" for ever.
    child.on('exit', (code, signal) => {
      if (ownProc === child && ownCancelling) setTimeout(() => finalize(code, signal, null).catch(() => {}), 500).unref?.();
    });
    child.on('close', (code, signal) => {
      finalize(code, signal, null).catch(() => {});
    });

    scheduleEmit(true);
    return { ok: true, status: 202, build: getStatus() };
  }

  function sendSignalToGroup(proc, sig) {
    if (!proc || proc.exitCode !== null) return;
    if (process.platform === 'win32') {
      // taskkill /T finds children through their parent, so the parent must still be alive.
      const killParent = () => { try { proc.kill(sig); } catch {} };
      if (!proc.pid) { killParent(); return; }
      const killer = spawn(windowsProgram('taskkill'), ['/PID', String(proc.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.on('error', killParent);
      killer.on('exit', killParent);
      killer.unref?.();
      return;
    }
    try {
      if (proc.pid) {
        process.kill(-proc.pid, sig);
        return;
      }
    } catch {}
    try {
      proc.kill(sig);
    } catch {}
  }

  function cancelBuild() {
    if (!checkTriggerEnabled()) {
      return {
        ok: false,
        status: 403,
        error: 'Build trigger is disabled',
      };
    }
    if (!ownProc) {
      if (refreshExternalState()) {
        return { ok: false, status: 409, error: 'Cannot cancel an external build' };
      }
      return { ok: false, status: 409, error: 'No build is currently running' };
    }
    const target = ownProc;
    ownCancelling = true;
    pushTailLine('[cad-ide] cancelling build (SIGTERM)...');
    sendSignalToGroup(target, 'SIGTERM');

    if (!killTimer) {
      killTimer = setTimeout(() => {
        killTimer = null;
        if (ownProc === target && target.exitCode === null) {
          sendSignalToGroup(target, 'SIGKILL');
        }
      }, killGraceMs);
      killTimer.unref?.();
    }

    scheduleEmit(true);
    return { ok: true, status: 200, cancelling: true };
  }

  // Boot passive watchers and initial state
  initWatchers();
  const ready = readPassiveLogs({ fromWatch: false })
    .catch(() => {})
    .finally(() => {
      refreshExternalState();
    });

  pollTimer = setInterval(() => {
    refreshExternalState();
  }, pollIntervalMs);
  pollTimer.unref?.();

  function dispose() {
    disposed = true;
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (logReadTimer) { clearTimeout(logReadTimer); logReadTimer = null; }
    if (trailingEmitTimer) { clearTimeout(trailingEmitTimer); trailingEmitTimer = null; }
    if (externalClearTimer) { clearTimeout(externalClearTimer); externalClearTimer = null; }
    if (killTimer) { clearTimeout(killTimer); killTimer = null; }
    for (const w of watchers) {
      try { w.close(); } catch {}
    }
    watchers.length = 0;
    watchedDirs.clear();
    if (ownProc) {
      sendSignalToGroup(ownProc, 'SIGTERM');
    }
  }

  return {
    ready,
    getStatus,
    startBuild,
    cancelBuild,
    refreshExternalState,
    readPassiveLogs,
    dispose,
  };
}

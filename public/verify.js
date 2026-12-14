// Verification Inspector panel: turns R8 verification outputs on disk
// into a clickable 3D diagnostic list with tints, section slicing, and AI fix prompts.
import { Box3 } from 'three';

const KIND_LABELS = {
  interference: 'Interference',
  sweep_contact: 'Sweep contact',
  strand_contact: 'Strand contact',
  clearance: 'Clearance',
  joint: 'Joint',
  wrist_fit: 'Wrist fit',
};

const TINT_PART_A = '#dc2626'; // red
const TINT_PART_B = '#d97706'; // amber

const normal = (s) => String(s || '').toLowerCase();

function fmtSigned(n, decimals) {
  const d = decimals ?? (Math.abs(n) < 0.1 ? 3 : 2);
  const abs = Math.abs(n).toFixed(d);
  if (n < 0) return `−${abs}`;
  if (n > 0) return `+${abs}`;
  return abs;
}

export function formatFindingValue(finding) {
  if (!finding) return '';
  if (finding.kind === 'interference' && typeof finding.value === 'number') {
    const d = finding.value >= 100 ? 1 : 2;
    return `${finding.value.toFixed(d)} ${finding.unit || 'mm³'}`;
  }
  if ((finding.kind === 'clearance' || finding.kind === 'wrist_fit' || finding.kind === 'joint') &&
      typeof finding.value === 'number') {
    return `margin ${fmtSigned(finding.value)} ${finding.unit || 'mm'}`;
  }
  if (finding.kind === 'sweep_contact' || finding.kind === 'strand_contact') {
    return 'contact';
  }
  if (typeof finding.value === 'number') {
    return `${finding.value}${finding.unit ? ' ' + finding.unit : ''}`;
  }
  return '';
}

export function hasReplayablePose(pose) {
  return Boolean(
    pose &&
    typeof pose === 'object' &&
    ['q', 'f', 'w', 'side'].every((k) => typeof pose[k] === 'number' && Number.isFinite(pose[k]))
  );
}

export function formatPose(pose) {
  if (!pose || typeof pose !== 'object') return '';
  if ('angle' in pose && typeof pose.angle === 'number' && Number.isFinite(pose.angle)) {
    const a = Object.is(pose.angle, -0) ? 0 : pose.angle;
    return `angle ${a}°`;
  }
  const keys = ['q', 'f', 'w', 'side'].filter((k) => typeof pose[k] === 'number' && Number.isFinite(pose[k]));
  if (keys.length) {
    return keys.map((k) => `${k}=${pose[k]}°`).join(' ');
  }
  return '';
}

export function formatAge(mtimeMs, nowMs = Date.now()) {
  if (typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs)) return '—';
  const diffSec = Math.max(0, Math.round((nowMs - mtimeMs) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 48) return `${diffHr}h ago`;
  const diffDay = Math.round(diffHr / 24);
  return `${diffDay}d ago`;
}

export function filterFindings(findings, { severity = 'all', search = '' } = {}) {
  const list = Array.isArray(findings) ? findings : [];
  const tokens = normal(search.trim()).split(/\s+/).filter(Boolean);
  return list.filter((f) => {
    if (severity === 'fail' && f.severity !== 'fail') return false;
    if (severity === 'warn' && f.severity !== 'warn') return false;
    if (!tokens.length) return true;
    const hay = normal([
      f.kind,
      KIND_LABELS[f.kind] || '',
      f.severity,
      ...(f.parts || []),
      f.source || '',
      f.message || '',
      formatFindingValue(f),
      formatPose(f.pose),
    ].join(' '));
    return tokens.every((t) => hay.includes(t));
  });
}

export function buildAiFixText(finding) {
  const parts = Array.isArray(finding?.parts) ? finding.parts : [];
  const a = parts[0] || 'PartA';
  const b = parts[1] || '';
  const pairText = b ? `${a} and ${b}` : a;
  const source = finding?.source || 'verification report';
  const poseText = formatPose(finding?.pose);

  if (finding?.kind === 'interference' && typeof finding.value === 'number') {
    const volStr = finding.value.toFixed(1);
    return `[Verify: ${source}] Static home interference between ${pairText}: ${finding.value.toFixed(2)} mm³ overlap. Goal: eliminate the ${volStr} mm³ overlap between ${pairText}.`;
  }
  if (finding?.kind === 'sweep_contact') {
    return `[Verify: ${source}] Sweep contact between ${pairText}${poseText ? ` at pose (${poseText})` : ''}. Goal: add clearance between ${pairText} to eliminate the sweep contact${poseText ? ` at ${poseText}` : ''}.`;
  }
  if (finding?.kind === 'strand_contact') {
    return `[Verify: ${source}] Cable/strand contact between ${pairText}${poseText ? ` at pose (${poseText})` : ''}. Goal: reroute or add clearance between ${pairText} to eliminate the strand contact${poseText ? ` at ${poseText}` : ''}.`;
  }
  if (finding?.kind === 'clearance') {
    const valText = formatFindingValue(finding);
    const kindWord = finding.severity === 'fail' ? 'Undersize' : 'Tight';
    return `[Verify: ${source}] ${kindWord} fastener clearance for ${a}${b ? ` in ${b}` : ''} (${valText}). ${finding.message || ''} Goal: widen the printed clearance passage${b ? ` in ${b}` : ''} around ${a} to achieve positive clearance margin.`.trim();
  }
  if (finding?.kind === 'joint') {
    const valText = formatFindingValue(finding);
    return `[Verify: ${source}] Joint failure for ${pairText}${valText ? ` (${valText})` : ''}: ${finding.message || ''}. Goal: restore proper receiver engagement / thread projection for ${pairText} to pass joints.py.`;
  }
  if (finding?.kind === 'wrist_fit') {
    const valText = formatFindingValue(finding);
    const kindWord = finding.severity === 'fail' ? 'Wrist clearance violation' : 'Tight wrist clearance';
    return `[Verify: ${source}] ${kindWord} between ${pairText}${poseText ? ` at ${poseText}` : ''} (${valText}). Goal: increase wrist clearance between ${pairText}${poseText ? ` at ${poseText}` : ''} above the required minimum.`;
  }
  return `[Verify: ${source}] ${finding?.message || `Verification issue on ${pairText}`}${poseText ? ` (${poseText})` : ''}. Goal: resolve this verification finding on ${pairText}.`;
}

export function computeSectionBoxForParts(records) {
  const valid = (records || []).filter((r) => r && r.bbox && r.mesh);
  if (!valid.length) return null;
  const worldBoxes = valid.map((rec) => {
    rec.mesh.updateMatrixWorld(true);
    return rec.bbox.clone().applyMatrix4(rec.mesh.matrixWorld);
  });
  if (worldBoxes.length >= 2) {
    const overlap = worldBoxes[0].clone().intersect(worldBoxes[1]);
    if (!overlap.isEmpty()) return overlap;
  }
  const union = new Box3();
  for (const b of worldBoxes) union.union(b);
  return union.isEmpty() ? null : union;
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function createVerifyPanel(viewerApi) {
  const get = (id) => document.getElementById('verify-' + id);
  const badge = get('count');
  const searchInput = get('search');
  const filterRow = get('filters');
  const staleBanner = get('stale-banner');
  const listEl = get('list');
  const sourcesEl = get('sources');
  const refreshBtn = get('refresh');

  if (!listEl || !sourcesEl) {
    return { focus() {}, refresh() {}, clear() {}, getFindings: () => [], activateFinding() {} };
  }

  let currentModelId = null;
  let report = null;
  let activeFilter = 'all';
  let userPickedFilter = false;
  let activeFindingId = null;
  const tintedIds = new Set();
  let fetchSeq = 0;

  function clearTints() {
    for (const id of tintedIds) {
      viewerApi.setPartTint(id, null);
    }
    tintedIds.clear();
  }

  function clearSelectionAndTints() {
    clearTints();
    activeFindingId = null;
    viewerApi.selectParts([]);
    renderList();
  }

  function resolveParts(partNames) {
    return (partNames || []).map((name, idx) => ({
      name,
      idx,
      rec: viewerApi.getPartByName(name),
    }));
  }

  function activateFinding(finding) {
    clearTints();
    activeFindingId = finding.id;

    const resolved = resolveParts(finding.parts);
    const known = resolved.filter((p) => p.rec);
    const knownIds = known.map((p) => p.rec.id);

    if (knownIds.length > 0) {
      viewerApi.selectParts(knownIds);
      viewerApi.focusParts(knownIds);
      for (const item of known) {
        const tint = item.idx === 0 ? TINT_PART_A : TINT_PART_B;
        viewerApi.setPartTint(item.rec.id, tint);
        tintedIds.add(item.rec.id);
      }
    } else {
      viewerApi.showToast(`Parts not loaded in viewport: ${(finding.parts || []).join(', ')}`);
    }

    renderList();
  }

  function goToFindingPose(finding) {
    if (!hasReplayablePose(finding?.pose) || typeof viewerApi.setPose !== 'function') return;
    if (typeof viewerApi.hasKinematics === 'function' && !viewerApi.hasKinematics()) {
      viewerApi.showToast('Pose rig is unavailable for this model');
      return;
    }
    viewerApi.setPose(finding.pose, { openPanel: true });

    clearTints();
    activeFindingId = finding.id;
    const resolved = resolveParts(finding.parts);
    const known = resolved.filter((p) => p.rec);
    const knownIds = known.map((p) => p.rec.id);
    if (knownIds.length > 0) {
      viewerApi.selectParts(knownIds);
      viewerApi.focusParts(knownIds);
      for (const item of known) {
        const tint = item.idx === 0 ? TINT_PART_A : TINT_PART_B;
        viewerApi.setPartTint(item.rec.id, tint);
        tintedIds.add(item.rec.id);
      }
    }
    viewerApi.showToast(`pose: ${formatPose(finding.pose)}`);
    renderList();
  }

  function sliceFinding(finding) {
    const resolved = resolveParts(finding.parts).filter((p) => p.rec).map((p) => p.rec);
    const box = computeSectionBoxForParts(resolved);
    if (!box) {
      viewerApi.showToast('No loaded geometry to slice for this finding');
      return;
    }
    viewerApi.snapSectionToBox(box);
    viewerApi.showToast('Section snapped to finding region');
  }

  function queueAiFix(finding) {
    const resolved = resolveParts(finding.parts).filter((p) => p.rec);
    if (resolved.length > 0) {
      viewerApi.selectParts(resolved.map((p) => p.rec.id));
    }
    viewerApi.addChangeRequest(buildAiFixText(finding));
  }

  function updateBadge() {
    if (!badge) return;
    const sources = report?.sources || [];
    const hasAnySource = sources.some((s) => s.status !== 'missing');
    if (!report || !hasAnySource) {
      badge.className = 'tab-badge hidden';
      badge.textContent = '';
      badge.title = 'No verification files found for this model';
      return;
    }
    const fails = report.summary?.fail || 0;
    const warns = report.summary?.warn || 0;
    if (fails > 0) {
      badge.className = 'tab-badge error';
      badge.textContent = String(fails);
      badge.title = `${fails} verification failure${fails === 1 ? '' : 's'}, ${warns} warning${warns === 1 ? '' : 's'}`;
    } else {
      badge.className = 'tab-badge ok';
      badge.textContent = '✓';
      badge.title = `0 failures, ${warns} warning${warns === 1 ? '' : 's'}`;
    }
  }

  function updateFilterChips() {
    if (!filterRow) return;
    const findings = report?.findings || [];
    const failCount = report?.summary?.fail || 0;
    const warnCount = report?.summary?.warn || 0;
    const allCount = findings.length;
    const counts = { fail: failCount, warn: warnCount, all: allCount };
    const labels = { fail: 'Failures', warn: 'Warnings', all: 'All' };

    filterRow.querySelectorAll('[data-verify-filter]').forEach((btn) => {
      const key = btn.dataset.verifyFilter;
      btn.classList.toggle('active', key === activeFilter);
      btn.textContent = `${labels[key] || key} (${counts[key] ?? 0})`;
    });
  }

  function renderStaleBanner() {
    if (!staleBanner) return;
    const staleSources = (report?.sources || []).filter((s) => s.status === 'stale');
    if (!staleSources.length) {
      staleBanner.classList.add('hidden');
      return;
    }
    staleBanner.classList.remove('hidden');
    staleBanner.innerHTML =
      `<strong>STALE:</strong> ${staleSources.length} of ${report.sources.length} result files predate the latest STL. ` +
      `Run <code>bash R8/build.sh --fast</code> for home checks or <code>bash R8/build.sh</code> for sweep/strand checks.`;
  }

  function renderFindingRow(finding) {
    const isActive = finding.id === activeFindingId;
    const card = el('div', `verify-row sev-${finding.severity}${isActive ? ' active' : ''}`);
    card.dataset.findingId = finding.id;

    const head = el('div', 'verify-row-head');
    const sevLabel = finding.severity === 'fail' ? 'FAIL' : finding.severity === 'warn' ? 'WARN' : 'INFO';
    head.append(
      el('span', `verify-sev sev-${finding.severity}`, sevLabel),
      el('span', 'verify-kind', KIND_LABELS[finding.kind] || finding.kind),
      el('span', 'verify-val', formatFindingValue(finding))
    );
    card.append(head);

    const partsWrap = el('div', 'verify-parts');
    const resolved = resolveParts(finding.parts);
    resolved.forEach((item, i) => {
      if (i > 0) partsWrap.append(el('span', 'verify-part-sep', '×'));
      if (item.rec) {
        const chip = el('span', 'verify-part known', item.name);
        if (isActive) {
          chip.classList.add(item.idx === 0 ? 'tint-a' : 'tint-b');
        }
        chip.title = `Select ${item.name} in viewport`;
        partsWrap.append(chip);
      } else {
        const plain = el('span', 'verify-part unknown', item.name);
        plain.title = 'Not a mesh part in this viewport';
        partsWrap.append(plain);
      }
    });
    card.append(partsWrap);

    const poseStr = formatPose(finding.pose);
    if (poseStr) {
      card.append(el('div', 'verify-pose', poseStr));
    }

    if (finding.message) {
      card.append(el('div', 'verify-msg', finding.message));
    }

    card.addEventListener('click', (e) => {
      if (e.target.closest('.verify-actions')) return;
      activateFinding(finding);
    });

    if (isActive) {
      const actions = el('div', 'verify-actions');
      const hasKnown = resolved.some((p) => p.rec);
      const canPose = hasReplayablePose(finding.pose) &&
        typeof viewerApi.setPose === 'function' &&
        (typeof viewerApi.hasKinematics !== 'function' || viewerApi.hasKinematics());

      if (canPose) {
        const poseBtn = el('button', 'mini-btn active', 'Go to pose');
        poseBtn.title = `Move arm to ${formatPose(finding.pose)} and focus these parts`;
        poseBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          goToFindingPose(finding);
        });
        actions.append(poseBtn);
      }

      const sliceBtn = el('button', 'mini-btn', 'Slice here');
      sliceBtn.title = 'Snap section planes to the overlap/union box of these parts';
      sliceBtn.disabled = !hasKnown;
      sliceBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        sliceFinding(finding);
      });

      const fixBtn = el('button', 'primary-btn small', 'Queue AI fix');
      fixBtn.title = 'Add a detailed verification fix prompt to Change Requests';
      fixBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        queueAiFix(finding);
      });

      const clearBtn = el('button', 'mini-btn', 'Clear');
      clearBtn.title = 'Clear verification tints and selection';
      clearBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        clearSelectionAndTints();
      });

      actions.append(sliceBtn, fixBtn, clearBtn);
      card.append(actions);
    }

    return card;
  }

  function renderList() {
    updateFilterChips();
    const scroll = listEl.scrollTop;
    const sources = report?.sources || [];
    const hasAnySource = sources.some((s) => s.status !== 'missing');

    if (!report) {
      listEl.replaceChildren(el('div', 'verify-empty', 'Loading verification report…'));
      return;
    }
    if (!hasAnySource) {
      listEl.replaceChildren(
        el('div', 'verify-empty', 'No verification outputs found in tests/ for this model.')
      );
      return;
    }

    const filtered = filterFindings(report.findings, {
      severity: activeFilter,
      search: searchInput?.value || '',
    });

    if (!filtered.length) {
      let msg = 'All verification checks passed.';
      if (searchInput?.value.trim()) msg = 'No findings match your search.';
      else if (activeFilter === 'fail') msg = '0 failures — all checks passed.';
      else if (activeFilter === 'warn') msg = '0 warnings.';
      listEl.replaceChildren(el('div', 'verify-empty', msg));
      return;
    }

    const frag = document.createDocumentFragment();
    for (const f of filtered) {
      frag.append(renderFindingRow(f));
    }
    listEl.replaceChildren(frag);
    listEl.scrollTop = scroll;
  }

  function renderSources() {
    const sources = report?.sources || [];
    const now = Date.now();
    const frag = document.createDocumentFragment();

    const staleCount = sources.filter((s) => s.status === 'stale').length;
    const summaryText = staleCount > 0
      ? `Sources (${staleCount} stale)`
      : `Sources (${sources.filter((s) => s.status === 'ok').length}/${sources.length} ok)`;

    const details = el('details', 'verify-sources-box');
    details.open = true;
    const sum = el('summary', 'verify-sources-summary', summaryText);
    if (staleCount > 0) sum.classList.add('has-stale');
    details.append(sum);

    const grid = el('div', 'verify-sources-grid');
    for (const s of sources) {
      const row = el('div', `verify-source-row status-${s.status}`);
      const name = el('span', 'verify-source-file', s.file);
      const status = el('span', `verify-source-status status-${s.status}`, s.status.toUpperCase());
      const age = el('span', 'verify-source-age', formatAge(s.mtime, now));
      row.append(name, status, age);
      grid.append(row);
    }
    details.append(grid);

    const hint = el('div', 'verify-sources-hint');
    hint.innerHTML = '<code>bash R8/build.sh --fast</code> refreshes home checks · <code>bash R8/build.sh</code> refreshes sweep/strand.';
    details.append(hint);

    frag.append(details);
    sourcesEl.replaceChildren(frag);
  }

  function applyReport(newReport, isModelChange = false) {
    report = newReport;
    if (isModelChange) {
      userPickedFilter = false;
      activeFindingId = null;
      clearTints();
      if (searchInput) searchInput.value = '';
    }
    if (!userPickedFilter) {
      activeFilter = (report?.summary?.fail || 0) > 0 ? 'fail' : 'all';
    }
    // If active finding disappeared after a rebuild, clear its tint cleanly
    if (activeFindingId && !(report?.findings || []).some((f) => f.id === activeFindingId)) {
      activeFindingId = null;
      clearTints();
    }
    updateBadge();
    renderStaleBanner();
    renderList();
    renderSources();
  }

  async function fetchReport(modelId, isModelChange = false) {
    if (!modelId) {
      applyReport({ sources: [], findings: [], summary: { fail: 0, warn: 0 } }, isModelChange);
      return;
    }
    const seq = ++fetchSeq;
    try {
      const resp = await fetch(`/api/verify?model=${encodeURIComponent(modelId)}`, { cache: 'no-store' });
      if (seq !== fetchSeq || modelId !== currentModelId) return;
      if (!resp.ok) {
        applyReport({ sources: [], findings: [], summary: { fail: 0, warn: 0 } }, isModelChange);
        return;
      }
      const data = await resp.json();
      if (seq !== fetchSeq || modelId !== currentModelId) return;
      applyReport(data, isModelChange);
    } catch {
      if (seq === fetchSeq && modelId === currentModelId) {
        applyReport({ sources: [], findings: [], summary: { fail: 0, warn: 0 } }, isModelChange);
      }
    }
  }

  // Filter chips
  if (filterRow) {
    filterRow.querySelectorAll('[data-verify-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeFilter = btn.dataset.verifyFilter || 'all';
        userPickedFilter = true;
        listEl.scrollTop = 0;
        renderList();
      });
    });
  }

  // Search input
  if (searchInput) {
    searchInput.addEventListener('input', () => {
      listEl.scrollTop = 0;
      renderList();
    });
  }

  // Manual refresh button
  if (refreshBtn) {
    refreshBtn.addEventListener('click', () => {
      if (currentModelId) fetchReport(currentModelId, false);
    });
  }

  // Subscribe to viewerApi lifecycle & SSE hooks
  viewerApi.onModelLoaded(({ modelId }) => {
    const isChange = modelId !== currentModelId;
    currentModelId = modelId || null;
    if (isChange) {
      applyReport({ sources: [], findings: [], summary: { fail: 0, warn: 0 } }, true);
    }
    fetchReport(currentModelId, isChange);
  });

  viewerApi.onPartsChanged(({ modelId }) => {
    if (modelId && modelId === currentModelId && report) {
      renderList();
    }
  });

  if (typeof viewerApi.onVerifyChanged === 'function') {
    viewerApi.onVerifyChanged(({ modelId, report: pushed }) => {
      if (!currentModelId || modelId !== currentModelId) return;
      if (pushed && Array.isArray(pushed.sources)) {
        applyReport(pushed, false);
      } else {
        fetchReport(currentModelId, false);
      }
    });
  }

  if (typeof viewerApi.onKinematicsChanged === 'function') {
    viewerApi.onKinematicsChanged(() => {
      if (report) renderList();
    });
  }

  return {
    focus() { searchInput?.focus(); },
    refresh() { if (currentModelId) fetchReport(currentModelId, false); },
    clear: clearSelectionAndTints,
    getFindings: () => (Array.isArray(report?.findings) ? [...report.findings] : []),
    activateFinding,
    getKindLabel: (kind) => KIND_LABELS[kind] || kind,
  };
}

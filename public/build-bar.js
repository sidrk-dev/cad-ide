// Live Build Status Pill & Quick-Rebuild Drawer (Phase 5)
import { projectFetch } from './project-store.js';

const MAX_REBUILD_PARTS = 30;

export function formatDuration(sec) {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) return '';
  if (sec >= 60) {
    const mins = Math.floor(sec / 60);
    const rem = Math.round(sec % 60);
    return `${mins}m ${rem}s`;
  }
  return `${sec.toFixed(1)}s`;
}

export function formatBuildPill(status, nowMs = Date.now()) {
  if (!status || typeof status !== 'object') {
    return {
      state: 'idle',
      text: 'build',
      tooltip: 'Build status & quick rebuild (R)',
    };
  }

  if (status.running && status.external) {
    return {
      state: 'external',
      text: 'building (external)',
      tooltip: 'External build detected in workspace — click to view status (R)',
    };
  }

  if (status.running) {
    const elapsedSec = typeof status.startedAt === 'number'
      ? Math.max(0, (nowMs - status.startedAt) / 1000)
      : 0;
    const steps = Array.isArray(status.steps) ? status.steps : [];
    const lastStep = steps.length > 0 ? steps[steps.length - 1].name : '';
    const modeLabel = status.mode || 'build';
    const text = lastStep
      ? `${modeLabel} ${formatDuration(elapsedSec)} · ${lastStep}`
      : `${modeLabel} ${formatDuration(elapsedSec)}`;
    return {
      state: 'running',
      text,
      tooltip: `Building (${modeLabel}) — click to view live log & timings (R)`,
    };
  }

  const last = status.last;
  if (last && last.ok === false) {
    const invalidCount = Array.isArray(last.invalid) ? last.invalid.length : 0;
    const parts = [];
    const modePrefix = last.mode ? `${last.mode} ` : '';
    const timeSuffix = typeof last.totalSec === 'number' ? ` ${formatDuration(last.totalSec)}` : '';
    parts.push(`✕ ${modePrefix}failed${timeSuffix}`);
    if (invalidCount > 0) parts.push(`${invalidCount} invalid`);
    else if (last.interfaces === 'fail') parts.push('interfaces failed');
    return {
      state: 'fail',
      text: parts.join(' · '),
      tooltip: 'Last build failed — click to inspect log (R)',
    };
  }

  if (last && (last.ok === true || typeof last.parts === 'number')) {
    const bits = [];
    const modePrefix = last.mode ? `${last.mode} ` : '';
    const timePart = typeof last.totalSec === 'number' ? formatDuration(last.totalSec) : '';
    const head = (modePrefix + timePart).trim();
    if (head) bits.push(head);
    if (typeof last.built === 'number' && last.built > 0) {
      bits.push(`${last.built} built`);
    } else if (typeof last.cached === 'number' && last.cached > 0) {
      bits.push(`${last.cached} cached`);
    } else if (typeof last.parts === 'number') {
      bits.push(`${last.parts} parts`);
    }
    return {
      state: 'ok',
      text: `✓ ${bits.join(' · ') || 'ok'}`,
      tooltip: 'Last build passed — click to open build drawer (R)',
    };
  }

  return {
    state: 'idle',
    text: 'build',
    tooltip: status.triggerEnabled
      ? 'Open build status & quick rebuild drawer (R)'
      : 'Build status (trigger disabled; passive log watch active) (R)',
  };
}

export function computeWaterfallBars(steps) {
  const list = Array.isArray(steps) ? steps : [];
  if (list.length === 0) return [];
  let maxDt = 0;
  for (const s of list) {
    const dt = Number(s?.dt);
    if (Number.isFinite(dt) && dt > maxDt) maxDt = dt;
  }
  const denom = maxDt > 0 ? maxDt : 1;
  return list.map((s) => {
    const dt = Number.isFinite(Number(s?.dt)) ? Math.max(0, Number(s.dt)) : 0;
    const pct = dt > 0 ? Math.max(3, Math.min(100, (dt / denom) * 100)) : 0;
    return {
      name: String(s?.name || ''),
      dt,
      suffix: String(s?.suffix || ''),
      pct,
    };
  });
}

export function computeButtonStates(status, selectedParts = []) {
  const triggerEnabled = Boolean(status?.triggerEnabled);
  const running = Boolean(status?.running);
  const external = Boolean(status?.external);
  const count = Array.isArray(selectedParts) ? selectedParts.length : 0;

  if (!triggerEnabled) {
    const reason = 'Build trigger disabled (requires loopback host and R8/build.sh or a build.command in cad-ide.json)';
    return {
      rebuildSelected: { disabled: true, title: reason },
      meshOnly: { disabled: true, title: reason },
      fastVerify: { disabled: true, title: reason },
      cancel: { disabled: true, title: reason },
    };
  }

  if (running) {
    const busyReason = external
      ? 'External build is currently in progress'
      : 'A build is already running';
    return {
      rebuildSelected: { disabled: true, title: busyReason },
      meshOnly: { disabled: true, title: busyReason },
      fastVerify: { disabled: true, title: busyReason },
      cancel: external
        ? { disabled: true, title: 'Cannot cancel an external build' }
        : { disabled: false, title: 'Cancel running build (SIGTERM)' },
    };
  }

  let rebuildSelected;
  if (count === 0) {
    rebuildSelected = { disabled: true, title: 'Select one or more parts to rebuild' };
  } else if (count > MAX_REBUILD_PARTS) {
    rebuildSelected = { disabled: true, title: `Select at most ${MAX_REBUILD_PARTS} parts (${count} selected)` };
  } else {
    rebuildSelected = {
      disabled: false,
      title: `Rebuild ${count} selected part${count === 1 ? '' : 's'} (--parts)`,
    };
  }

  return {
    rebuildSelected,
    meshOnly: { disabled: false, title: 'Rebuild changed part meshes (--mesh-only)' },
    fastVerify: { disabled: false, title: 'Run fast verification checks (--fast)' },
    cancel: { disabled: true, title: 'No build is currently running' },
  };
}

export function formatBuildFinishToast(last) {
  if (!last) return 'build complete';
  const bits = [];
  if (last.mode) bits.push(last.mode);
  if (typeof last.totalSec === 'number') bits.push(formatDuration(last.totalSec));
  if (typeof last.built === 'number' && last.built > 0) bits.push(`${last.built} built`);
  else if (typeof last.cached === 'number' && last.cached > 0) bits.push(`${last.cached} cached`);
  return `build passed: ${bits.join(' · ')}`;
}

export function createBuildBar(api) {
  if (typeof document === 'undefined') {
    return {
      open() {},
      close() {},
      toggle() {},
      isOpen: () => false,
      startBuild: async () => {},
      cancelBuild: async () => {},
      getStatus: () => null,
      getPaletteActions: () => [],
    };
  }

  const pillBtn = document.getElementById('build-pill');
  const pillText = document.getElementById('build-pill-text');
  const drawer = document.getElementById('build-drawer');
  const drawerStatus = document.getElementById('build-drawer-status');
  const drawerMeta = document.getElementById('build-drawer-meta');
  const invalidBanner = document.getElementById('build-invalid-banner');
  const waterfallEl = document.getElementById('build-waterfall');
  const logTailEl = document.getElementById('build-log-tail');
  const btnSelected = document.getElementById('btn-build-selected');
  const btnMesh = document.getElementById('btn-build-mesh');
  const btnFast = document.getElementById('btn-build-fast');
  const btnCancel = document.getElementById('btn-build-cancel');
  const btnClose = document.getElementById('btn-build-close');

  let status = {
    running: false,
    external: false,
    mode: null,
    startedAt: null,
    steps: [],
    tail: [],
    last: {
      ok: null,
      mode: null,
      totalSec: null,
      parts: null,
      cached: null,
      built: null,
      invalid: [],
      interfaces: 'missing',
      finishedAt: null,
    },
    triggerEnabled: false,
  };

  let drawerOpen = false;
  let tickTimer = null;
  let prevRunning = false;
  let prevExternal = false;
  let lastToastedFinishedAt = null;
  let hydrated = false;

  function isOpen() {
    return drawerOpen;
  }

  function open() {
    if (!drawer) return;
    drawerOpen = true;
    drawer.classList.remove('hidden');
    pillBtn?.setAttribute('aria-expanded', 'true');
    pillBtn?.classList.add('drawer-open');
    renderDrawer();
    scrollLogToBottom(true);
  }

  function close() {
    if (!drawer) return;
    drawerOpen = false;
    drawer.classList.add('hidden');
    pillBtn?.setAttribute('aria-expanded', 'false');
    pillBtn?.classList.remove('drawer-open');
  }

  function toggle() {
    if (drawerOpen) close();
    else open();
  }

  function getSelectedParts() {
    return typeof api.getSelectedPartNames === 'function' ? api.getSelectedPartNames() : [];
  }

  function scrollLogToBottom(force = false) {
    if (!logTailEl) return;
    const dist = logTailEl.scrollHeight - logTailEl.scrollTop - logTailEl.clientHeight;
    if (force || dist < 48) {
      logTailEl.scrollTop = logTailEl.scrollHeight;
    }
  }

  function updateTickTimer() {
    if (status.running && !tickTimer) {
      tickTimer = setInterval(() => {
        renderPill();
        if (drawerOpen) renderDrawerHeader();
      }, 100);
    } else if (!status.running && tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  }

  function renderPill() {
    if (!pillBtn || !pillText) return;
    const info = formatBuildPill(status, Date.now());
    pillBtn.className = `build-pill ${info.state}${drawerOpen ? ' drawer-open' : ''}`;
    pillBtn.title = info.tooltip;
    pillText.textContent = info.text;
  }

  function renderButtons() {
    const selected = getSelectedParts();
    const states = computeButtonStates(status, selected);
    if (btnSelected) {
      btnSelected.disabled = states.rebuildSelected.disabled;
      btnSelected.title = states.rebuildSelected.title;
      btnSelected.textContent = selected.length > 0
        ? `Rebuild selected (${selected.length})`
        : 'Rebuild selected';
    }
    if (btnMesh) {
      btnMesh.disabled = states.meshOnly.disabled;
      btnMesh.title = states.meshOnly.title;
    }
    if (btnFast) {
      btnFast.disabled = states.fastVerify.disabled;
      btnFast.title = states.fastVerify.title;
    }
    if (btnCancel) {
      btnCancel.disabled = states.cancel.disabled;
      btnCancel.title = states.cancel.title;
    }
  }

  function renderDrawerHeader() {
    if (!drawerStatus || !drawerMeta) return;
    const info = formatBuildPill(status, Date.now());
    drawerStatus.className = `build-drawer-status ${info.state}`;
    drawerStatus.textContent = info.text;

    const metaBits = [];
    const last = status.last;
    if (last && typeof last.parts === 'number') {
      const detail = typeof last.cached === 'number' && typeof last.built === 'number'
        ? `${last.parts} parts (${last.cached} cached, ${last.built} built)`
        : `${last.parts} parts`;
      metaBits.push(detail);
    }
    if (last && last.interfaces && last.interfaces !== 'missing') {
      metaBits.push(`interfaces: ${last.interfaces}`);
    }
    if (!status.triggerEnabled) {
      metaBits.push('trigger disabled (passive watch)');
    }
    drawerMeta.textContent = metaBits.join(' · ');

    if (invalidBanner) {
      const inv = Array.isArray(last?.invalid) ? last.invalid : [];
      if (inv.length > 0) {
        invalidBanner.classList.remove('hidden');
        invalidBanner.textContent = `Invalid OpenCASCADE shape${inv.length === 1 ? '' : 's'}: ${inv.join(', ')}`;
      } else {
        invalidBanner.classList.add('hidden');
        invalidBanner.textContent = '';
      }
    }
  }

  function renderWaterfall() {
    if (!waterfallEl) return;
    const bars = computeWaterfallBars(status.steps);
    waterfallEl.textContent = '';
    if (bars.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'build-empty';
      empty.textContent = status.running
        ? (status.external ? 'External build in progress (no stdout stream).' : 'Waiting for first build step…')
        : 'Run a build to see per-step timing bars.';
      waterfallEl.appendChild(empty);
      return;
    }
    for (const bar of bars) {
      const row = document.createElement('div');
      row.className = 'build-step-row';

      const nameEl = document.createElement('span');
      nameEl.className = 'build-step-name';
      nameEl.textContent = bar.name;
      nameEl.title = bar.suffix ? `${bar.name} (${bar.suffix})` : bar.name;

      const track = document.createElement('span');
      track.className = 'build-step-track';
      const fill = document.createElement('span');
      fill.className = 'build-step-bar';
      fill.style.width = `${bar.pct.toFixed(1)}%`;
      track.appendChild(fill);

      const dtEl = document.createElement('span');
      dtEl.className = 'build-step-dt';
      dtEl.textContent = `${bar.dt.toFixed(2)}s`;

      row.appendChild(nameEl);
      row.appendChild(track);
      row.appendChild(dtEl);

      if (bar.suffix) {
        const suf = document.createElement('span');
        suf.className = 'build-step-suffix';
        suf.textContent = bar.suffix;
        row.appendChild(suf);
      }

      waterfallEl.appendChild(row);
    }
  }

  function renderLogTail() {
    if (!logTailEl) return;
    const wasNearBottom = logTailEl.scrollHeight - logTailEl.scrollTop - logTailEl.clientHeight < 48;
    const lines = Array.isArray(status.tail) ? status.tail : [];
    if (lines.length === 0) {
      logTailEl.textContent = status.running && status.external
        ? 'Watching external build via checks/assemble8.log and checks/interfaces8.log…'
        : 'No build log output yet.';
      logTailEl.classList.add('empty');
    } else {
      logTailEl.classList.remove('empty');
      logTailEl.textContent = lines.join('\n');
      if (wasNearBottom) {
        logTailEl.scrollTop = logTailEl.scrollHeight;
      }
    }
  }

  function renderDrawer() {
    renderDrawerHeader();
    renderButtons();
    renderWaterfall();
    renderLogTail();
  }

  function applyStatus(next) {
    if (!next || typeof next !== 'object') return;
    const wasRunning = prevRunning;
    const wasExternal = prevExternal;
    status = next;
    prevRunning = Boolean(next.running);
    prevExternal = Boolean(next.external);

    updateTickTimer();
    renderPill();
    renderButtons();
    if (drawerOpen) renderDrawer();

    // Notify on build completion transition
    if (hydrated && wasRunning && !next.running && next.last) {
      const fin = next.last.finishedAt ?? Date.now();
      if (fin !== lastToastedFinishedAt) {
        lastToastedFinishedAt = fin;
        if (next.last.ok === true) {
          api.showToast(formatBuildFinishToast(next.last));
        } else if (next.last.ok === false && !wasExternal) {
          api.showToast(
            `build failed (${next.last.mode || 'build'})`,
            { label: 'view log', onClick: () => open() }
          );
        }
      }
    }
    hydrated = true;
  }

  async function fetchStatus() {
    try {
      const resp = await fetch('/api/build/status', { cache: 'no-store' });
      if (!resp.ok) return;
      const data = await resp.json();
      applyStatus(data);
    } catch {}
  }

  async function startBuild(mode) {
    const selected = getSelectedParts();
    const states = computeButtonStates(status, selected);
    if (mode === 'parts' && states.rebuildSelected.disabled) {
      api.showToast(states.rebuildSelected.title);
      return;
    }
    if (mode === 'mesh-only' && states.meshOnly.disabled) {
      api.showToast(states.meshOnly.title);
      return;
    }
    if (mode === 'fast' && states.fastVerify.disabled) {
      api.showToast(states.fastVerify.title);
      return;
    }

    const payload = { mode };
    if (mode === 'parts') {
      payload.parts = selected;
      const modelId = typeof api.getCurrentModelId === 'function' ? api.getCurrentModelId() : '';
      if (modelId) payload.modelId = modelId;
    }

    try {
      const resp = await projectFetch('/api/build', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        api.showToast(`build error: ${data.error || resp.statusText}`);
        return;
      }
      applyStatus(data);
      open();
    } catch (err) {
      api.showToast(`build error: ${err?.message || 'network failure'}`);
    }
  }

  async function cancelBuild() {
    const states = computeButtonStates(status, getSelectedParts());
    if (states.cancel.disabled) {
      api.showToast(states.cancel.title);
      return;
    }
    try {
      const resp = await projectFetch('/api/build/cancel', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        api.showToast(`cancel error: ${data.error || resp.statusText}`);
        return;
      }
      api.showToast('cancelling build…');
    } catch (err) {
      api.showToast(`cancel error: ${err?.message || 'network failure'}`);
    }
  }

  function getPaletteActions() {
    const selected = getSelectedParts();
    const states = computeButtonStates(status, selected);
    return [
      {
        id: 'act:build:selected',
        title: 'Build: rebuild selected parts',
        subtitle: states.rebuildSelected.disabled
          ? states.rebuildSelected.title
          : `Rebuild ${selected.length} selected part${selected.length === 1 ? '' : 's'} (--parts)`,
        category: 'Build',
        run: () => startBuild('parts'),
      },
      {
        id: 'act:build:mesh',
        title: 'Build: mesh only',
        subtitle: states.meshOnly.disabled ? states.meshOnly.title : 'Rebuild changed part meshes (--mesh-only)',
        category: 'Build',
        run: () => startBuild('mesh-only'),
      },
      {
        id: 'act:build:fast',
        title: 'Build: fast verify',
        subtitle: states.fastVerify.disabled ? states.fastVerify.title : 'Run fast verification suite (--fast)',
        category: 'Build',
        run: () => startBuild('fast'),
      },
      {
        id: 'act:build:cancel',
        title: 'Build: cancel',
        subtitle: states.cancel.disabled ? states.cancel.title : 'Stop the currently running build (SIGTERM)',
        category: 'Build',
        run: () => cancelBuild(),
      },
      {
        id: 'act:build:drawer',
        title: 'Build: toggle build drawer',
        subtitle: 'Show or hide live build timings and log tail',
        category: 'Build',
        shortcut: 'R',
        run: () => toggle(),
      },
    ];
  }

  // Event bindings
  pillBtn?.addEventListener('click', toggle);
  btnClose?.addEventListener('click', close);
  btnSelected?.addEventListener('click', () => startBuild('parts'));
  btnMesh?.addEventListener('click', () => startBuild('mesh-only'));
  btnFast?.addEventListener('click', () => startBuild('fast'));
  btnCancel?.addEventListener('click', () => cancelBuild());

  if (typeof api.onBuildStatus === 'function') {
    api.onBuildStatus((next) => applyStatus(next));
  }
  if (typeof api.onSelectionChanged === 'function') {
    api.onSelectionChanged(() => renderButtons());
  }
  if (typeof api.onModelLoaded === 'function') {
    api.onModelLoaded(() => renderButtons());
  }

  renderPill();
  renderButtons();
  fetchStatus();

  return {
    open,
    close,
    toggle,
    isOpen,
    startBuild,
    cancelBuild,
    getStatus: () => status,
    getPaletteActions,
  };
}

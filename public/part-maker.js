// "New build123d part": set up build123d, write a part script, and build the scripts of the project.
// Everything that runs a program names it first and waits for a click.

import { escapeHtml as esc, keepKeysLocal } from './flat-view.js';

const POLL_MS = 1500;
const KINDS = { plate: 'Flat plate', bracket: 'L-bracket', channel: 'U-channel' };
const STATES = {
  built: ['is-pass', 'Built'],
  'out of date': ['is-warn', 'Changed since the last build'],
  'not built': ['is-info', 'Not built yet'],
};

const note = (cls, title, words, more = '') => `<div class="design-note ${cls}" role="status">${title ? `<strong>${esc(title)}</strong>` : ''}${words ? `<span>${esc(words)}</span>` : ''}${more}</div>`;
const lines = (text) => `<pre class="design-items" tabindex="0" aria-label="Output">${esc(text)}</pre>`;

/** What the panel says about build123d itself. */
export function renderEnvironment(info) {
  if (!info) return note('is-info', '', 'Looking for build123d…');
  const { env, setup } = info;
  if (setup?.running) {
    return note('is-info', 'Setting up build123d', 'This can take several minutes. You can close this window; the setup goes on.',
      `${lines((setup.lines ?? []).slice(-12).join('\n') || 'Starting…')}<div class="design-actions"><button type="button" class="mini-btn" data-make="cancel-setup">Cancel setup</button></div>`);
  }
  const failed = setup?.result && setup.result.ok !== true ? note('is-fail', 'The setup did not finish', setup.result.reason || 'No reason was given') : '';
  const project = env.needsApproval && Array.isArray(env.projectPython)
    ? note('is-warn', 'This project names its own Python', 'It was not run. A program from a project can do anything on this computer that you can, so run it only if you trust where the project comes from.',
      `${lines(env.projectPython.join(' '))}<div class="design-actions"><button type="button" class="mini-btn" data-make="consent">Run this Python</button></div>`)
    : '';
  if (env.ok) return `${note('is-pass', '', `build123d ${env.version} is ready`)}${project}`;
  const install = env.timedOut
    ? note('is-warn', 'Python was too slow to answer', `${env.reason || ''}. Nothing needs to be installed. Look again when the computer is less busy.`, '<div class="design-actions"><button type="button" class="mini-btn" data-make="look-again">Look again</button></div>')
    : note('is-warn', 'build123d is not set up', 'You can write scripts now, but not build them. The setup downloads build123d from the Python package index into its own folder in your home directory. It is a large download and leaves your other Python packages alone.',
      '<div class="design-actions"><button type="button" class="mini-btn" data-make="setup">Set up build123d</button><button type="button" class="mini-btn" data-make="look-again">Look again</button></div>');
  return failed + install + project;
}

/** Scripts of the project, each with its state and what the last build here printed. */
export function renderScripts(info, { building = null, outputs = new Map() } = {}) {
  if (!info) return '<p class="design-muted">Looking for the parts of this project…</p>';
  const parts = info?.parts ?? [];
  if (!parts.length) return '<p class="design-muted">No build123d parts in this project yet.</p>';
  return `<ul class="design-findings">${parts.map((part) => {
    const [cls, label] = STATES[part.state] ?? ['is-skipped', 'State unknown'];
    const last = outputs.get(part.name);
    const result = !last ? '' : last.ok
      ? (last.different?.length ? note('is-fail', 'This is not what the trial made', `${last.different.map((d) => d.file).join(', ')} differs from the output that was measured in the trial you accepted. The script depends on something outside the project's files, such as its folder or the time. Do not use the file until you know why.`) : '')
        + note('is-pass', '', 'Built.', `<div class="design-actions"><button type="button" class="mini-btn" data-make="show" data-part="${esc(part.name)}">Show it</button></div>`)
      : note('is-fail', 'The build failed', '', lines(last.output || 'It printed nothing.'));
    const mine = building === part.name;
    return `<li class="design-finding"><header><strong>${esc(part.name)}</strong><span class="design-num">${esc(part.file)}</span><span class="design-chip ${cls}">${label}</span></header>${result}`
      + `<div class="design-actions"><button type="button" class="mini-btn" data-make="build" data-part="${esc(part.name)}"${building || !info.env?.ok ? ' disabled' : ''} title="Runs ${esc(part.file)} with your rights on this computer">${mine ? 'Building…' : `Build: run ${esc(part.file)}`}</button></div></li>`;
  }).join('')}</ul>`;
}

/** The window. onShow(name) opens a built part in the viewer. */
export function mountPartMaker(host, { fetchJson, postJson, onShow = () => {} } = {}) {
  host.innerHTML = `<dialog class="modal-card design-dialog part-maker" aria-labelledby="part-maker-title"><div class="modal-head"><h3 id="part-maker-title">build123d parts</h3><button type="button" class="close-btn" data-make="close" aria-label="Close">×</button></div>
    <div class="modal-body design-ui"><div data-slot="env"></div>
      <form data-slot="form"><h4 class="section-label">New part</h4>
        <div class="design-row"><label class="design-field design-grow"><span>Name</span><input name="name" required maxlength="100" pattern="[A-Za-z0-9][A-Za-z0-9._\\-]*" title="Letters, digits, dot, dash and underscore" autocomplete="off"></label>
        <label class="design-field"><span>Shape</span><select name="kind">${Object.entries(KINDS).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select></label></div>
        <div class="design-row"><label class="design-field design-grow"><span>Material</span><select name="material"></select></label>
        <label class="design-field"><span>Thickness</span><select name="thickness"></select></label></div>
        <p class="design-muted">Writes parts/&lt;name&gt;_part.py with the bend radius and K-factor of the shop. Change it there, then build it.</p>
        <div class="modal-error" role="alert" hidden></div>
        <div class="design-actions"><button type="submit" class="primary-btn small">Create script</button></div></form>
      <section><h4 class="section-label">Parts of this project</h4><div data-slot="scripts"></div></section>
      <p class="design-live" role="status" aria-live="polite"></p></div></dialog>`;
  const dialog = host.querySelector('dialog');
  const form = dialog.querySelector('form');
  const slot = (name) => dialog.querySelector(`[data-slot="${name}"]`);
  const problem = form.querySelector('.modal-error');
  const say = (words) => { dialog.querySelector('.design-live').textContent = words; };
  const state = { info: null, building: null, outputs: new Map() };
  let timer = null;
  keepKeysLocal(host);

  const fillThickness = () => {
    const row = state.info?.materials.find((m) => m.material === form.elements.material.value);
    form.elements.thickness.innerHTML = (row?.thicknessesMm ?? []).map((t) => `<option value="${t}">${t} mm</option>`).join('');
  };

  function render() {
    slot('env').innerHTML = renderEnvironment(state.info);
    slot('scripts').innerHTML = renderScripts(state.info, state);
    if (state.info && !form.elements.material.options.length) {
      form.elements.material.innerHTML = state.info.materials.map((m) => `<option>${esc(m.material)}</option>`).join('');
      fillThickness();
    }
  }

  async function load(again = false) {
    clearTimeout(timer);
    try {
      state.info = await fetchJson(`/api/build123d${again ? '?refresh=1' : ''}`);
      render();
    } catch (err) {
      slot('env').innerHTML = note('is-fail', 'build123d could not be looked up', err?.message || 'The server gave no reason.');
    }
    if (dialog.open && state.info?.setup?.running) timer = setTimeout(load, POLL_MS);
  }

  /** One request, with its refusal shown in words. */
  async function act(words, work) {
    say(words);
    try {
      await work();
      say('');
    } catch (err) {
      say(err?.message || 'The server refused this and gave no reason.');
    }
    await load();
  }

  async function build(name) {
    state.building = name;
    state.outputs.delete(name);
    render();
    try {
      state.outputs.set(name, await postJson('/api/build123d/build', { part: name }));
    } catch (err) {
      state.outputs.set(name, { ok: false, output: err?.message });
    }
    state.building = null;
    say(state.outputs.get(name).ok ? `${name} was built.` : `${name} was not built.`);
    await load();
  }

  dialog.addEventListener('click', (event) => {
    const node = event.target.closest('[data-make]');
    if (!node || node.disabled) return;
    const { make, part } = node.dataset;
    if (make === 'close') dialog.close();
    else if (make === 'look-again') { state.info = null; render(); load(true); }
    else if (make === 'setup') act('Starting the setup…', () => postJson('/api/build123d/setup', {}));
    else if (make === 'cancel-setup') act('Cancelling…', () => postJson('/api/build123d/setup/cancel', {}));
    else if (make === 'consent') act('Asking the project\'s Python…', () => postJson('/api/build123d/consent', { command: state.info.env.projectPython }));
    else if (make === 'build') build(part);
    else if (make === 'show') { dialog.close(); onShow(part); }
  });
  dialog.addEventListener('close', () => clearTimeout(timer));
  form.elements.material.addEventListener('change', fillThickness);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    problem.hidden = true;
    const { name, kind, material, thickness } = form.elements;
    try {
      const { file } = await postJson('/api/build123d/parts', { name: name.value.trim(), kind: kind.value, material: material.value, thicknessMm: Number(thickness.value) });
      say(`${file} was written. Build it below.`);
      name.value = '';
      await load();
    } catch (err) {
      problem.hidden = false;
      problem.textContent = err?.message || 'The server refused this and gave no reason.';
    }
  });

  return {
    open() {
      if (!dialog.open) dialog.showModal();
      render();
      load();
    },
  };
}

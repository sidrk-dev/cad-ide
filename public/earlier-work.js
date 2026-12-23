// Sketches, saved views and on-hand counts that an earlier version kept in this browser. It named only
// the model, and many projects have a model called "mesh", so nobody but the person can tell whose they
// are. They are copied into this project when the person says so, and the old entries are never changed.
import { normalizeViewState } from './bookmarks.js';
import { projectKey } from './project-store.js';

const count = (n, one, many) => (n ? `${n} ${n === 1 ? one : many}` : '');
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const isSketch = (d) => isObject(d) && typeof d.id === 'string' && isObject(d.frame) && Array.isArray(d.points) && Array.isArray(d.entities);
const isView = (v) => isObject(v) && typeof v.id === 'string' && Boolean(normalizeViewState(v.view));
const isCount = (c) => Array.isArray(c) && typeof c[0] === 'string' && Number.isSafeInteger(c[1]) && c[1] > 0;

function read(storage, key) {
  try { return JSON.parse(storage.getItem(key)); } catch { return null; }
}
const listOf = (value, fits) => (Array.isArray(value) ? value.filter(fits) : []);
const newOnes = (old, own) => old.filter((o) => !own.some((x) => x.id === o.id));

/** Old views beside the own ones: an own view keeps its number and its name. */
function joinViews(own, added) {
  const slots = new Set(own.map((v) => v.slot));
  const names = new Set(own.map((v) => v.name));
  const placed = added.map((v) => {
    const free = Number.isInteger(v.slot) && !slots.has(v.slot);
    if (free) slots.add(v.slot);
    return { ...v, name: names.has(v.name) ? `${v.name} (earlier)` : v.name, slot: free ? v.slot : null };
  });
  for (const v of placed.filter((x) => x.slot === null)) {
    v.slot = [1, 2, 3, 4, 5, 6, 7, 8, 9].find((n) => !slots.has(n)) ?? null;
    slots.add(v.slot);
  }
  return [...own, ...placed].sort((a, b) => (a.slot ?? 99) - (b.slot ?? 99));
}

/** What the old keys hold for this model and the project does not, with the writes that would add it. */
function compare(storage, { modelId, label }) {
  const keys = {
    sketches: projectKey('cadide.sketches.v2.', 'sketches'),
    views: projectKey('cad-ide.views.v2.', modelId || 'local'),
    counts: projectKey('cad-ide.bom.v2.', modelId),
  };
  const prefix = `${label}::`;
  const own = {
    sketches: read(storage, keys.sketches), views: listOf(read(storage, keys.views), isView), counts: listOf(read(storage, keys.counts), isCount),
  };
  if (!isObject(own.sketches)) own.sketches = {};
  const old = read(storage, 'cadide.sketches.v1');

  const writes = [];
  const sketches = { ...own.sketches };
  let drawn = 0;
  for (const [key, list] of Object.entries(isObject(old) ? old : {})) {
    if (!key.startsWith(prefix)) continue;
    const mine = Array.isArray(own.sketches[key]) ? own.sketches[key] : [];
    const added = newOnes(listOf(list, isSketch), mine);
    if (added.length) sketches[key] = [...mine, ...added];
    drawn += added.length;
  }
  if (drawn) writes.push([keys.sketches, sketches]);

  const views = newOnes(listOf(read(storage, `cad-ide.views.v1.${modelId || 'local'}`), isView), own.views);
  if (views.length) writes.push([keys.views, joinViews(own.views, views)]);

  const have = new Set(own.counts.map(([item]) => item));
  const counts = modelId ? listOf(read(storage, `cad-ide.bom.v1.${modelId}`), isCount).filter(([item]) => !have.has(item)) : [];
  if (counts.length) writes.push([keys.counts, [...own.counts, ...counts]]);

  const parts = [count(drawn, 'sketch', 'sketches'), count(views.length, 'view', 'views'), count(counts.length, 'on-hand count', 'on-hand counts')].filter(Boolean);
  return {
    writes,
    what: parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0] ?? '',
    own: Object.entries(own.sketches).some(([key, list]) => key.startsWith(prefix) && list?.length > 0) || own.views.length > 0 || own.counts.length > 0,
  };
}

/**
 * Old work for the open model, or null when there is none or the question was answered in this project.
 * `what` says it in words and `own` whether the project has work of its own. `use()` copies it and
 * returns what it copied; it throws when the browser cannot keep it. `refuse()` only keeps the answer.
 */
export function findEarlier(storage, model) {
  const answer = projectKey('cad-ide.earlier.v2.', model.modelId || model.label);
  if (!answer) return null;
  try {
    if (storage.getItem(answer)) return null;
  } catch { return null; }
  const { what, own } = compare(storage, model);
  if (!what) return null;
  return {
    what,
    own,
    use() {
      const now = compare(storage, model);
      for (const [key, value] of now.writes) storage.setItem(key, JSON.stringify(value));
      storage.setItem(answer, 'used');
      return now.what;
    },
    refuse() { storage.setItem(answer, 'refused'); },
  };
}

/** The notice over the viewport. Returns show(model) for the open model, and show(null) to hide it. */
export function mountEarlierWork(box, { showToast }) {
  const words = box.querySelector('p');
  const [use, refuse] = box.querySelectorAll('button');
  let found = null;
  const show = (model) => {
    try { found = model && findEarlier(localStorage, model); } catch { found = null; } // storage is switched off
    box.classList.toggle('hidden', !found);
    if (found) words.textContent = `${found.what} for "${model.label}", saved by an earlier version that did not note the project.${found.own ? ' This project has its own already. They stay as they are, and these are added.' : ''}`;
  };
  use.onclick = () => {
    try {
      showToast(`added ${found.use()}`);
    } catch (err) {
      showToast(`could not add them: ${err.message}`);
      return;
    }
    show(null);
    window.dispatchEvent(new StorageEvent('storage', { key: null })); // the panels read again
  };
  refuse.onclick = () => {
    try { found.refuse(); } catch { /* asked again next time */ }
    show(null);
  };
  return show;
}

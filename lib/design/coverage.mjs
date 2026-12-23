// Which parts are compared with each other. Overlaps, gaps and holes are measured only between STL meshes
// of one model, so a part that leaves its model leaves those checks too, and every count gets better.
// A trial therefore records who was compared with whom when it started, and each of those pairs must still
// be comparable at the end. A pair is a model and two names: other folders can hold copies of the same
// names, for example turned for printing, and being together there says nothing. Pure: no files.
import path from 'node:path';

const listed = (names, max = 5) => names.slice(0, max).join(', ') + (names.length > max ? ` and ${names.length - max} more` : '');
const stemOf = (file) => path.posix.basename(file, path.posix.extname(file));

/** The parts that are compared with each other, as [{ model, parts }]; `twice` are names that two files of one model have. */
export function groupsOf(models) {
  return models.filter((m) => m.kind !== 'step').map((m) => {
    const names = m.snap.parts.filter((p) => p.format === 'stl').map((p) => p.name);
    const twice = names.filter((n, i) => names.indexOf(n) !== i);
    return { model: m.label, parts: [...new Set(names)], ...(twice.length ? { twice: [...new Set(twice)] } : {}) };
  });
}

/** Compared parts that their model does not hold as an STL mesh any more, as [{ model, part }], wherever else the name is. */
export function goneFrom(start, models, unknown = new Set()) {
  const end = new Map(groupsOf(models).map((g) => [g.model, new Set(g.parts)]));
  return start.flatMap((g) => (g.parts.length < 2 ? [] : g.parts.filter((n) => !unknown.has(n) && !end.get(g.model)?.has(n)).map((part) => ({ model: g.model, part }))));
}

/** Each pair once. */
function pairsOf(names, others) {
  const pairs = names.flatMap((n) => others.filter((o) => o !== n).map((o) => [n, o].sort()));
  return [...new Map(pairs.map((p) => [JSON.stringify(p), p])).values()];
}

/**
 * Pairs of `start`, the groups at the start, that the scanned `models` do not compare any more, as
 * [{ model, pairs: [[a, b]], words }]. `had` are all part names at the start, `unknown` those that have a
 * reason of their own, `newFiles` mesh and STEP files outside the models that a missing part may have
 * become, and `dropped` those that are gone from there. A part that is only deleted is no loss: the person ticks that. It is not only deleted when a
 * copy keeps its name alive and would be measured in its place.
 */
export function lostPairs({ start, models, had = start.flatMap((g) => g.parts), unknown = new Set(), newFiles = [], dropped = [] }) {
  const before = new Set(had);
  const endOf = new Map(groupsOf(models).map((g) => [g.model, g]));
  const started = new Map(start.map((g) => [g.model, new Set(g.parts)]));
  const files = models.flatMap((m) => m.snap.parts.map((p) => ({ name: p.name, model: m.label, where: `${m.label}/${p.file}`, isMesh: p.format === 'stl' && m.kind !== 'step' })));
  // A part that left only one of its folders: every way out, with the files to touch.
  const wayOut = (names, model, copies) => {
    const [who, them, one] = [listed(names), names.length > 1 ? 'them' : 'it', copies.length > 1 ? 'the same new name' : 'its new name'];
    return `Do one of these. To keep ${who}, put ${them} back into ${model}. To delete ${them}, delete ${listed(copies)} in this trial too. To rename ${them}, give ${listed(copies)} ${one} from ${model} in this trial too. To change ${model} only, reject this trial, make and commit the change in the main project, and start a new trial`;
  };
  const isNew = (f) => !started.get(f.model)?.has(f.name);
  const out = [];
  for (const { model, parts: all, twice = [] } of start) {
    const parts = all.filter((n) => !unknown.has(n));
    const now = endOf.get(model);
    const has = new Set(now?.parts ?? []);
    const staying = parts.filter((n) => has.has(n));
    const lose = (names, others, why) => {
      const [many, partners] = [names.length > 1, others.filter((o) => !names.includes(o))];
      const words = !partners.length ? `${listed(names)} ${many ? 'were compared with each other' : 'was measured'} in ${model} at the start of this trial and ${many ? 'are' : 'is'} not now`
        : !many && partners.length === 1 ? `${[names[0], partners[0]].sort().join(' and ')} were compared at the start of this trial and are not now`
          : `${listed(names)} ${many ? 'were' : 'was'} compared with ${listed(partners)} at the start of this trial and ${many ? 'are' : 'is'} not now`;
      out.push({ model, pairs: pairsOf(names, others), words: `${words}: ${why}` });
    };

    for (const name of (now?.twice ?? []).filter((n) => parts.length > 1 && parts.includes(n) && !twice.includes(n))) {
      lose([name], parts, `two files in ${model} are called ${name}: ${files.filter((f) => f.model === model && f.name === name).map((f) => f.where).join(' and ')}. Keep one of them, or give them different names`);
    }

    // What left, by where it is now.
    const gone = [];
    const left = new Map(); // where to -> { names, why }
    const put = (key, name, why) => left.set(key, { names: [...left.get(key)?.names ?? [], name], why });
    for (const name of parts.filter((n) => !has.has(n))) {
      const here = files.filter((f) => f.name === name);
      const meshes = here.filter((f) => f.isMesh);
      const fresh = meshes.filter(isNew);
      if (!here.length) gone.push(name);
      else if (!meshes.length) put(here[0].where, name, () => `${name} is ${here[0].where}, and only STL meshes can be compared. Keep its STL mesh in ${model}`);
      else if (parts.length < 2 && fresh.length === meshes.length) continue; // it was compared with nobody
      else {
        const to = [...new Set((fresh.length ? fresh : meshes).map((f) => f.model))].join(' and ');
        put(`${to}:${fresh.length > 0}`, name, (names) => {
          const [who, many] = [listed(names), names.length > 1];
          const rest = staying.length > 1 ? `they are in ${model}` : staying.length ? `${staying[0]} is in ${model}` : `not in ${model}`;
          return fresh.length ? `${who} ${many ? 'are' : 'is'} in ${to} and ${rest}. Two models do not share a position. Keep ${who} in ${model}. Folders are moved in the main project, not in a trial`
            : `${who} ${many ? 'are' : 'is'} gone from ${model}, and what ${to} holds under the same name does not stand in for ${many ? 'them' : 'it'}. ${wayOut(names, model, files.filter((f) => f.isMesh && names.includes(f.name)).map((f) => f.where))}`;
        });
      }
    }
    for (const { names, why } of left.values()) lose(names, parts.filter((n) => !gone.includes(n)), why(names));
    if (!gone.length || parts.length < 2) continue;

    // A missing part that comes back elsewhere, perhaps under another name, is compared with nobody.
    const mayBe = (name) => !before.has(name) || gone.includes(name);
    // Renamed here and in the folder of its copy as well: the copy is not the missing part.
    const renamedToo = (f) => f.isMesh && has.has(f.name) && gone.some((n) => started.get(f.model)?.has(n) && !endOf.get(f.model)?.parts.includes(n));
    const renamedOutside = (f) => has.has(stemOf(f)) && dropped.some((d) => path.posix.dirname(d) === path.posix.dirname(f) && gone.includes(stemOf(d)));
    const where = [...new Set([
      ...files.filter((f) => (f.isMesh ? f.model !== model && isNew(f) : true) && mayBe(f.name) && !renamedToo(f)).map((f) => f.where),
      ...newFiles.filter((f) => mayBe(stemOf(f)) && !renamedOutside(f)),
    ])];
    if (!where.length) continue;
    const partners = parts.filter((n) => !gone.includes(n));
    const copies = where.filter((f) => gone.includes(stemOf(f)));
    const advice = [
      copies.length ? wayOut(gone.filter((n) => copies.some((f) => stemOf(f) === n)), model, copies) : null,
      copies.length < where.length ? `If ${copies.length ? listed(where.filter((f) => !copies.includes(f))) : 'this'} is the same part, put it into ${model} as an STL mesh. If not, delete the old part in one trial and add the new one in another` : null,
    ].filter(Boolean).join('. ');
    out.push({
      model,
      pairs: pairsOf(gone, partners.length ? partners : gone),
      words: `${listed(gone)} ${gone.length > 1 ? 'were' : 'was'} compared with ${partners.length ? listed(partners) : 'each other'} in ${model} and ${gone.length > 1 ? 'are' : 'is'} gone, and ${listed(where)} ${where.length > 1 ? 'are' : 'is'} not compared with them. ${advice}`,
    });
  }
  return out;
}

/**
 * New parts that stand in another model than `main`, as [{ model, parts: [{ name, absPath }], others }]:
 * nobody looks whether they run into `others`, the parts of the main model.
 */
export function apartFrom({ start, had, models, main }) {
  const others = groupsOf(models).find((g) => g.model === main)?.parts ?? [];
  if (!others.length) return [];
  const before = new Set(had);
  const started = new Map(start.map((g) => [g.model, new Set(g.parts)]));
  return models.filter((m) => m.label !== main).map((m) => ({
    model: m.label, others,
    parts: m.snap.parts.filter((p) => (p.format === 'stl' && m.kind !== 'step' ? !started.get(m.label)?.has(p.name) : !before.has(p.name))).map(({ name, absPath }) => ({ name, absPath })),
  })).filter((g) => g.parts.length);
}

// Work that a version without project keys left in the browser. The fixture is what that version (447f984)
// wrote when two sketches, three views and two counts were made by hand in a project with a model "mesh".
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { findEarlier } from '../public/earlier-work.js';
import { projectKey, setProject } from '../public/project-store.js';

const BASE = JSON.parse(await readFile(new URL('./fixtures/browser-store-base.json', import.meta.url), 'utf8'));
const [SKETCHES, VIEWS, COUNTS] = ['cadide.sketches.v1', 'cad-ide.views.v1.mesh', 'cad-ide.bom.v1.mesh'];
const MESH = { modelId: 'mesh', label: 'mesh' };
const HERE = 'a'.repeat(20);
const OTHER = 'b'.repeat(20);

function storageOf(entries = BASE) {
  const map = new Map(Object.entries(entries));
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => { map.set(k, String(v)); }, removeItem: () => assert.fail('nothing is ever removed') };
}
const own = (s, name) => JSON.parse(s.getItem({ sketches: projectKey('cadide.sketches.v2.', 'sketches'), views: projectKey('cad-ide.views.v2.', 'mesh'), counts: projectKey('cad-ide.bom.v2.', 'mesh') }[name]));
const untouched = (s, entries = BASE) => { for (const [k, v] of Object.entries(entries)) assert.equal(s.getItem(k), v, `${k} is as it was`); };

test('what the base version stored is found, brought in only on request, and stays where it was', () => {
  assert.deepEqual(Object.keys(BASE).sort(), [COUNTS, VIEWS, SKETCHES].sort());
  setProject(HERE);
  const s = storageOf();
  const found = findEarlier(s, MESH);
  assert.equal(found.what, '2 sketches, 3 views and 2 on-hand counts');
  assert.equal(found.own, false);
  assert.equal(s.map.size, 3, 'looking writes nothing');

  assert.equal(found.use(), '2 sketches, 3 views and 2 on-hand counts');
  assert.deepEqual(own(s, 'sketches'), JSON.parse(BASE[SKETCHES]));
  assert.deepEqual(own(s, 'views'), JSON.parse(BASE[VIEWS]));
  assert.deepEqual(own(s, 'counts'), JSON.parse(BASE[COUNTS]));
  untouched(s);
  assert.equal(findEarlier(s, MESH), null, 'answered');

  setProject(OTHER);
  assert.ok(findEarlier(s, MESH), 'another project is asked on its own');
  findEarlier(s, MESH).refuse();
  assert.equal(findEarlier(s, MESH), null);
  assert.equal(own(s, 'sketches'), null, 'nothing was brought in');
  untouched(s);
});

test('own work is kept, and the old is added beside it', () => {
  setProject(HERE);
  const s = storageOf();
  const [first, second] = JSON.parse(BASE[SKETCHES])['mesh::base'];
  const view = JSON.parse(BASE[VIEWS])[0];
  s.setItem(projectKey('cadide.sketches.v2.', 'sketches'), JSON.stringify({ 'mesh::base': [{ ...first, name: 'Changed since' }], 'other::x': [second] }));
  s.setItem(projectKey('cad-ide.views.v2.', 'mesh'), JSON.stringify([{ ...view, id: 'mine', slot: 2 }]));
  s.setItem(projectKey('cad-ide.bom.v2.', 'mesh'), JSON.stringify([['M3 nut', 9]]));
  const found = findEarlier(s, MESH);
  assert.equal(found.own, true);
  assert.equal(found.what, '1 sketch, 3 views and 1 on-hand count', 'only what would be added is counted');
  found.use();
  assert.deepEqual(own(s, 'sketches')['mesh::base'].map((d) => d.name), ['Changed since', 'Sketch 2']);
  assert.deepEqual(own(s, 'sketches')['other::x'], [second]);
  assert.deepEqual(own(s, 'views').map((v) => [v.slot, v.name]), [[1, 'View 1 (earlier)'], [2, 'View 1'], [3, 'View 3'], [4, 'View 2']]);
  assert.equal(own(s, 'views')[1].id, 'mine');
  assert.deepEqual(own(s, 'counts'), [['M3 nut', 9], ['M3 x 8 screw', 2]]);
  untouched(s);
});

test('no question when there is nothing for this model, or nothing new', () => {
  setProject(HERE);
  assert.equal(findEarlier(storageOf(), { modelId: 'plates', label: 'plates' }), null);
  assert.equal(findEarlier(storageOf({}), MESH), null);
  const s = storageOf();
  findEarlier(s, MESH).use();
  s.map.delete([...s.map.keys()].find((k) => k.startsWith('cad-ide.earlier.')));
  assert.equal(findEarlier(s, MESH), null, 'all of it is here already');
  assert.equal(findEarlier(storageOf({ [SKETCHES]: JSON.stringify({ 'mesh2::base': JSON.parse(BASE[SKETCHES])['mesh::base'] }) }), MESH), null, 'a longer name is another model');
});

test('old data that cannot be read is passed over and left alone', () => {
  setProject(HERE);
  for (const bad of ['{"mesh::base":[{"ver', '', 'null', '7', '"x"', '[]', '{}', '[null,3,["a"]]', '{"mesh::base":7,"mesh::lid":[null,{"id":"x"}]}']) {
    const entries = { [SKETCHES]: bad, [VIEWS]: bad, [COUNTS]: bad };
    const s = storageOf(entries);
    assert.equal(findEarlier(s, MESH), null, bad);
    untouched(s, entries);
    assert.equal(s.map.size, 3);
  }
  const mixed = { ...BASE, [SKETCHES]: '{"mesh::ba', [COUNTS]: JSON.stringify([['M3 nut', 3], ['bad', -1], ['worse', 'x'], 5]) };
  const s = storageOf(mixed);
  const found = findEarlier(s, MESH);
  assert.equal(found.what, '3 views and 1 on-hand count');
  found.use();
  assert.deepEqual(own(s, 'counts'), [['M3 nut', 3]]);
  untouched(s, mixed);
});

test('a full or closed storage loses nothing, and the question comes again', () => {
  setProject(HERE);
  const s = storageOf();
  const write = s.setItem;
  s.setItem = () => { throw new Error('quota'); };
  assert.throws(() => findEarlier(s, MESH).use(), /quota/);
  s.setItem = write;
  assert.ok(findEarlier(s, MESH));
  untouched(s);
  assert.equal(findEarlier({ getItem() { throw new Error('closed'); } }, MESH), null);
});

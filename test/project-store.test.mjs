// What the browser keeps belongs to one project, although many projects share an address and a model name.
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import * as THREE from 'three';
import { createPartHistory } from '../public/part-history.js';
import { isOtherProject, onOtherProject, projectFetch, projectKey, setProject } from '../public/project-store.js';
import { boxStl, startProject } from './fixtures/design-server.mjs';

const store = new Map();
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };

test('two projects with the same model on one address do not see each other\'s part history', async (t) => {
  const ids = [];
  for (const size of [40, 20]) {
    const p = await startProject(t, { 'mesh/base.stl': boxStl([0, 0, 0], [size, 40, 10]) }, { git: false });
    const { body } = await p.get('/api/models');
    assert.match(body.project, /^[0-9a-f]{20}$/);
    assert.ok(!body.project.includes('box'), 'no path in clear text');
    await p.restart();
    assert.equal((await p.get('/api/models')).body.project, body.project, 'the same after a restart, on another port');
    ids.push({ project: body.project, model: body.models[0].id });
  }
  assert.equal(ids[0].model, ids[1].model);
  assert.notEqual(ids[0].project, ids[1].project);

  assert.equal(projectKey('x.', 'mesh'), null, 'nothing is kept before the project is known');
  const open = ({ project, model }, size) => {
    setProject(project);
    const history = createPartHistory({ storageKey: projectKey('', model) });
    history.record('base', new THREE.BoxGeometry(size, 40, 10));
    return history.getRevisionCount('base');
  };
  store.set('cad-ide.partHistory.v1.mesh', JSON.stringify({ version: 1, entries: { base: { count: 7, revisions: [{ metrics: { volume: 1 }, timestamp: 1 }] } } }));
  assert.equal(open(ids[0], 40), 1, 'a key of an earlier version is not read');
  assert.equal(open(ids[1], 20), 1, 'the other project starts at its own first revision');
  assert.equal(open(ids[0], 41), 2, 'and the first one finds its history again');
});

test('the list, each model, a missing model and the live connection say which project they are about', async (t) => {
  const p = await startProject(t, { 'mesh/base.stl': boxStl([0, 0, 0], [40, 40, 10]) }, { git: false });
  const { project, models } = (await p.get('/api/models')).body;
  assert.equal((await p.get(`/api/model?id=${models[0].id}`)).body.project, project);
  const missing = await p.get('/api/model?id=nothing');
  assert.deepEqual([missing.status, missing.body.project], [404, project]);
  const stop = new AbortController();
  const live = await fetch(`${p.base}/api/events?model=${models[0].id}`, { signal: stop.signal });
  const first = new TextDecoder().decode((await live.body.getReader().read()).value);
  stop.abort();
  assert.equal(JSON.parse(first.match(/^event: connected\ndata: (.*)$/m)[1]).project, project);

  setProject(project);
  assert.equal(isOtherProject(project), false);
  assert.equal(isOtherProject(undefined), false, 'an answer that says nothing');
  assert.equal(isOtherProject('0123456789abcdef0123'), true);
});

test('a page of the project before cannot write into the one that its address serves now', async (t) => {
  const [a, b] = [await startProject(t, {}, { git: false }), await startProject(t, {}, { git: false })];
  assert.notEqual(a.id, b.id);
  setProject(a.id);
  const refusals = [];
  onOtherProject((id) => refusals.push(id));
  const write = (p, body = {}, method = 'POST') => projectFetch(`${b.base}${p}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const routes = ['/api/sketches', '/api/requests', '/api/capture', '/api/models/open', '/api/build', '/api/build/cancel', '/api/gates/run', '/api/verify/run', '/api/harness/evaluate', '/api/build123d/parts', '/api/build123d/build', '/api/build123d/consent',
    ...['cards', 'cards/approve', 'checks/lock', 'trials', 'trials/build', 'trials/score', 'trials/accept', 'trials/reject', 'findings', 'findings/resolve'].map((r) => `/api/design/${r}`)];
  for (const route of routes) assert.equal((await write(route, { name: 'x', part: 'base', json: {}, prompt: 'x' })).status, 409, route);
  assert.equal((await write('/api/requests/x', { status: 'resolved' }, 'PATCH')).status, 409);
  assert.deepEqual([...new Set(refusals)], [b.id], 'the page hears which project it is');
  assert.equal(refusals.length, routes.length + 1);
  assert.ok(!(await readdir(b.root)).includes('.cad-ide') || !(await readdir(`${b.root}/.cad-ide`)).some((n) => /sketch|request|capture/.test(n)), 'no file in the new project');

  // Without the header: what an agent or a script calls is served, and the person's own decisions are not.
  const bare = async (p, body) => (await fetch(`${b.base}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).status;
  for (const route of ['cards/approve', 'checks/lock', 'trials/accept', 'trials/reject', 'findings/resolve']) assert.equal(await bare(`/api/design/${route}`, {}), 409, route);
  assert.equal(await bare('/api/requests', { prompt: 'x' }), 409);
  assert.equal(await bare('/api/sketches', { name: 's', part: 'base', json: { entities: [] } }), 200);
});

test('only what the MCP server or a document calls may leave the project out, and the page never writes without it', async () => {
  const read = (file) => readFile(new URL(`../${file}`, import.meta.url), 'utf8');
  const listed = (await read('server.mjs')).match(/WRITES_WITHOUT_PROJECT = \[([^\]]*)\]/)[1].match(/\/api\/[\w/-]+/g);
  const mcp = [...(await read('bin/cad-ide-mcp.mjs')).matchAll(/client\.post\(\s*'([^']+)'/g)].map((m) => m[1]);
  const docs = [...(await read('README.md')).matchAll(/POST (\/api\/[\w/-]+)/g), ...(await read('docs/sketches-for-agents.md')).matchAll(/POST it to `(\/api\/[\w/-]+)/g)].map((m) => m[1]);
  assert.deepEqual([...listed].sort(), [...new Set([...mcp, ...docs])].sort());
  const dir = new URL('../public/', import.meta.url);
  for (const name of (await readdir(dir)).filter((n) => n.endsWith('.js'))) {
    const text = await readFile(new URL(name, dir), 'utf8');
    for (const [call] of text.matchAll(/(?<!project)(?<![\w.])fetch\((?:[^;]*?)\{[^;]*?\}/g)) assert.doesNotMatch(call, /method:/, `${name}: ${call.slice(0, 80)}`);
  }
});

test('every value that is kept has the project in its key, except the colour scheme', async () => {
  const dir = new URL('../public/', import.meta.url);
  for (const name of (await readdir(dir)).filter((n) => /\.(js|html)$/.test(n))) {
    const text = await readFile(new URL(name, dir), 'utf8');
    for (const [, key] of text.matchAll(/(?:localStorage|sessionStorage)\.(?:get|set|remove)Item\(\s*([^,)]+\)?)/g)) {
      assert.match(key.trim(), /^('color-scheme'|storageKey\(\)|storeOf\(\)|recentKey\(\))/, `${name}: ${key}`);
    }
    if (/const (storageKey|storeOf|recentKey) =/.test(text)) assert.match(text, /const (storageKey|storeOf|recentKey) = \(\) => projectKey\(/, name);
  }
});

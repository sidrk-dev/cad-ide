import assert from 'node:assert/strict';
import { catchUp } from '../public/live-parts.js';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { combineBom, parseHardwareCsv, readHardwareBom } from '../lib/bom.mjs';
import { bomCsv, filterBom, purchaseTotals } from '../public/bom.js';

const csv = '\uFEFFItem,Qty\r\n"6001, sealed",4\r\n"#8-32 x 2-1/2"" fully threaded",69\r\nOptional clip,2\r\n';
const lines = [
  { item: '6001, sealed', qty: 4, group: 'Bearings', parts: ['Pivot00', 'Pivot01', 'Pivot10', 'Pivot11'], steps: [], note: 'Ø12 × 28' },
  { item: '#8-32 x 2-1/2" fully threaded', qty: 69, group: 'Screws', parts: ['Ebolt2'], steps: [], note: 'Trim three to 50.8 mm' },
  { item: 'Optional clip', qty: 2, group: 'Optional', parts: [], steps: [], optional: true, note: '' },
];
const detail = JSON.stringify({ version: 1, csvHash: createHash('sha256').update(csv).digest('hex'), lines });

test('parse quoted hardware and reject truncated, empty or ambiguous quantities', () => {
  assert.deepEqual(parseHardwareCsv(csv), lines.map(({ item, qty }) => ({ item, qty })));
  assert.equal(parseHardwareCsv('Qty,Item\n3,"Flat\nwasher"')[0].item, 'Flat\nwasher');
  for (const file of ['Qty\n1', 'Item,Qty\n', 'Item,Qty\nA,0', 'Item,Qty\n,2',
                      'Item,Qty\nA,1\nA,2', 'Item,Qty\nA,1.4', 'Item,Qty\n"broken,1']) {
    assert.throws(() => parseHardwareCsv(file));
  }
});

test('only show mesh links from matching metadata, quantities always come from CSV', () => {
  const full = combineBom(csv, detail);
  assert.deepEqual(full.lines[0].parts, lines[0].parts);
  assert.equal(full.warning, '');
  for (const meta of [detail.replace('"qty":4', '"qty":1'), detail.slice(0, -1), detail.replace('csvHash', 'old')]) {
    const result = combineBom(csv, meta);
    assert.notEqual(result.revision, full.revision);
    assert.ok(result.warning);
    assert.equal(result.lines[0].qty, 4);
    assert.deepEqual(result.lines[0].parts, []);
  }
  assert.equal(combineBom(csv).lines[2].optional, true);
});

test('hardware search, optional items, inventory and spreadsheet-safe CSV', () => {
  const stock = new Map([[lines[0].item, 6], [lines[1].item, 20]]);
  assert.deepEqual(filterBom(lines, stock, { search: 'pivot10 6001' }), [lines[0]]);
  assert.deepEqual(filterBom(lines, stock, { search: '12 x 28', category: 'Bearings' }), [lines[0]]);
  assert.deepEqual(filterBom(lines, stock, { missing: true }), [lines[1]]);
  assert.deepEqual(filterBom(lines, stock, { search: '50.8 2-1/2″' }), [lines[1]]);
  const exported = bomCsv([...lines, { ...lines[0], item: '=2+3' }], stock);
  assert.ok(exported.includes('"4","6","0"'));
  assert.ok(exported.includes('"69","20","49"'));
  assert.ok(exported.includes('"2","0","","Yes"'));
  assert.ok(exported.includes('"\u0027=2+3"'));
  assert.equal(parseHardwareCsv(exported)[1].item, lines[1].item);
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'cad-ide-bom-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, 'Test');
  const mesh = join(folder, 'mesh');
  await mkdir(mesh, { recursive: true });
  const file = join(folder, 'BOM_hardware.csv');
  await writeFile(file, csv);
  const stl = Buffer.alloc(134);
  stl.writeUInt32LE(1, 80);
  await writeFile(join(mesh, 'Pivot00.stl'), stl);
  await writeFile(join(folder, 'parts.txt'), '0 Pivot00 M\n');
  return { root, mesh, folder, file };
}

test('plates, single files, outside folders and symlinks do not borrow the assembly BOM', async t => {
  const { root, folder, mesh, file } = await fixture(t);
  const plate = join(folder, 'plates');
  await mkdir(plate);
  const entry = { kind: 'dir', path: mesh };
  assert.equal((await readHardwareBom(entry, root)).lines.length, 3);
  assert.equal(await readHardwareBom({ ...entry, path: plate }, root), null);
  assert.equal(await readHardwareBom({ ...entry, kind: 'step' }, root), null);
  assert.equal(await readHardwareBom(entry, mesh), null);
  await symlink(file, join(mesh, 'BOM_hardware.csv'));
  assert.equal((await readHardwareBom(entry, root)).revision, 'error');
});

async function openStream(base, model, signal) {
  const res = await fetch(base + '/api/events?model=' + model, { signal });
  assert.equal(res.status, 200);
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  return async function next(event) {
    for (;;) {
      while (!buffer.includes('\n\n')) {
        const chunk = await reader.read();
        assert.ok(!chunk.done, 'event stream ended early');
        buffer += chunk.value;
      }
      const split = buffer.indexOf('\n\n');
      const block = buffer.slice(0, split);
      buffer = buffer.slice(split + 2);
      if (block.startsWith('event: ' + event + '\n')) return JSON.parse(block.split('\ndata: ')[1]);
    }
  };
}

test('multiple open tabs see hardware and mesh changes, reconnects and removals', { timeout: 20000 }, async t => {
  const { root, folder, file } = await fixture(t);
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const cli = fileURLToPath(new URL('../server.mjs', import.meta.url));
  const child = spawn(process.execPath, [cli, '--port', String(port), '--root', root], { stdio: ['ignore', 'pipe', 'inherit'] });
  const control = new AbortController();
  const timeout = setTimeout(() => control.abort(), 17000);
  try {
    await once(child.stdout, 'data', { signal: control.signal });
    const base = 'http://127.0.0.1:' + port;
    const model = encodeURIComponent('Test/mesh');
    const get = async () => (await fetch(base + '/api/model?id=' + model, { signal: control.signal })).json();
    const initial = await get();
    assert.equal(initial.bom.lines[0].qty, 4);
    const a = await openStream(base, model, control.signal);
    const b = await openStream(base, model, control.signal);
    const first = await a('connected');
    assert.equal(first.bom.lines[0].qty, 4);
    assert.equal((await b('connected')).bom.lines[0].qty, 4);
    const scene = new Map(first.parts.map(meta => [meta.id, { meta }]));
    assert.deepEqual(catchUp(scene, first).modified, []);
    const updated = Buffer.alloc(134);
    updated.writeUInt32LE(1, 80);
    updated.writeFloatLE(19.25, 96);
    await writeFile(join(folder, 'mesh', 'Pivot00.stl'), updated);
    // A parallel tab reads the manifest before the watcher debounce fires.
    const current = await get();
    for (const stream of [a, b]) {
      assert.equal((await stream('parts_changed')).modified[0].hash, current.parts[0].hash);
    }
    const reconnected = await openStream(base, model, control.signal);
    const missed = catchUp(scene, await reconnected('connected'));
    assert.equal(missed.modified[0].hash, current.parts[0].hash);
    assert.deepEqual(missed.removed, []);
    await writeFile(join(folder, 'BOM_hardware.json'), detail);
    for (const stream of [a, b]) assert.equal((await stream('bom_changed')).bom.lines[0].parts[2], 'Pivot10');
    await writeFile(file + '.tmp', csv.replace(',4\r', ',6\r'));
    await rename(file + '.tmp', file);
    assert.equal((await get()).bom.lines[0].qty, 6);
    for (const stream of [a, b]) {
      const update = await stream('bom_changed');
      assert.equal(update.bom.lines[0].qty, 6);
      assert.ok(update.bom.warning);
    }
    await rm(file);
    assert.equal((await a('bom_changed')).bom, null);
    await writeFile(file, csv);
    assert.equal((await a('bom_changed')).bom.lines[0].parts[0], 'Pivot00');
  } finally {
    clearTimeout(timeout);
    control.abort();
    if (child.exitCode === null) {
      const done = once(child, 'exit');
      child.kill();
      await done;
    }
  }
});

test('purchase totals count units separately from types, excluding optional and covered parts', () => {
  const stock = new Map([[lines[0].item, 7], [lines[1].item, 20]]);
  assert.deepEqual(purchaseTotals(lines, new Map()), { types: 2, units: 73 });
  assert.deepEqual(purchaseTotals(lines, stock), { types: 1, units: 49 });
  assert.deepEqual(purchaseTotals(filterBom(lines, stock, { category: 'Bearings' }), stock),
    { types: 0, units: 0 });
});

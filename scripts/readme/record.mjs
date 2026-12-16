// Re-records the README GIFs in docs/media.
//
//   node scripts/readme/record.mjs --root <copy of a Daedalus R8 checkout> [--url http://127.0.0.1:4175] [scene ...]
//
// Serve a disposable, committed copy of the project: the live-reload and diff
// scenes rewrite R8/mesh/Plinth.stl under --root, then restore it.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openRecorder, sleep } from './recorder.mjs';

const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(name); return i < 0 ? fallback : args.splice(i, 2)[1]; };
const root = opt('--root'), base = opt('--url', 'http://127.0.0.1:4175');
if (!root) throw new Error('--root is required: a disposable copy of the project, not your working tree');
const OUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../docs/media');
fs.mkdirSync(OUT, { recursive: true });

const plinth = path.join(root, 'R8/mesh/Plinth.stl');
const original = fs.readFileSync(plinth);
const { atime, mtime } = fs.statSync(plinth);
// Keep the old timestamp: a newer mesh would mark the verification results stale.
function restore() {
  if (fs.readFileSync(plinth).equals(original)) return;
  fs.writeFileSync(plinth, original); fs.utimesSync(plinth, atime, mtime);
}
process.on('exit', restore);
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => process.exit(1));
// Stand in for an agent's rebuild: the same part with a wider or narrower foot.
function rebuildPlinth(scale) {
  const b = Buffer.from(original);
  for (let i = 0; i < b.readUInt32LE(80); i++) for (let v = 1; v < 4; v++) for (const a of [0, 4]) {
    const at = 84 + i * 50 + v * 12 + a;
    b.writeFloatLE(b.readFloatLE(at) * scale, at);
  }
  fs.writeFileSync(plinth, b);
}

const v = await openRecorder({ url: `${base}/?model=R8%2Fmesh` });
const ids = (...names) => `${JSON.stringify(names)}.map(n => cadIde.getPartByName(n).id)`;
const focus = async (...names) => { await v.ev(`cadIde.focusParts(${ids(...names)})`); await sleep(900); };
const select = (...names) => v.ev(`cadIde.selectParts(${ids(...names)})`);
const hidePanel = (side) => v.ev(`document.getElementById('btn-toggle-${side}').click()`);
const hoverPoint = (name) => v.ev(`(() => { const r = cadIde.getPartByName(${JSON.stringify(name)}); r.mesh.geometry.computeBoundingSphere();
  return cadIde.project([r.mesh.localToWorld(r.mesh.geometry.boundingSphere.center.clone()).toArray()])[0].slice(0, 2); })()`);
const button = (text) => v.ev(`(() => { const b = [...document.querySelectorAll('button')].find(b => b.getClientRects().length && b.textContent.trim().startsWith(${JSON.stringify(text)}));
  b.scrollIntoView({ block: 'nearest' }); const r = b.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
// Look at a point from a direction, dist mm away.
const look = async (target, dir, dist) => {
  const n = Math.hypot(...dir);
  await v.ev(`cadIde.applyView({ camera: { projection: 'persp', target: ${JSON.stringify(target)}, position: ${JSON.stringify(target.map((t, i) => t + dir[i] / n * dist))} } }, { animate: false })`);
  await sleep(300);
};

const scenes = {
  async pose() {
    await hidePanel('left');
    await v.click('[data-right-tab="pose"]');
    await v.ev(`document.getElementById('show-cords').click()`);
    await look([0, 60, 320], [1, -0.75, 0.2], 2200);
    await v.start(); await sleep(400);
    await v.slide('#pose-f-slider', 120, 2300); await sleep(250);
    await v.slide('#pose-q-slider', -40, 1500); await sleep(250);
    await v.slide('#pose-side-slider', 45, 1100); await sleep(900);
    return { fps: 12 };
  },
  async 'live-reload'() {
    await hidePanel('left');
    await look([0, 0, -215], [1, -0.9, 0.55], 620);
    await v.move([520, 600], 1);
    await v.start(); await sleep(300);
    await v.click(await hoverPoint('Plinth').then(([x, y]) => [x - 70, y + 14]), { wait: 900 });
    for (const s of [1.2, 1.42]) { rebuildPlinth(s); await sleep(2300); }
    await sleep(500);
    return { fps: 12 };
  },
  async diff() {
    rebuildPlinth(0.8); await sleep(3500);
    await hidePanel('right');
    await look([0, 0, -215], [1, -0.9, 0.55], 620);
    await v.click('[data-left-tab="changes"]');
    await v.move([640, 420], 1);
    await v.start(); await sleep(700);
    await v.key('c', { label: 'C   highlight what changed' }); await sleep(1700);
    await v.key('d', { label: 'D   ghost the version in Git' }); await sleep(2600);
    return { fps: 12 };
  },
  async request() {
    await hidePanel('left');
    await look([0, 0, -190], [1, -0.9, 0.5], 620);
    await v.move([500, 620], 1);
    await v.start(); await sleep(300);
    await v.click(await hoverPoint('BaseTop'), { wait: 900 });
    await v.click('#quick-note-input', { wait: 100 });
    await v.type('fillet the outer corners to R6', 38); await sleep(250);
    await v.click('#btn-add-request', { wait: 500 });
    await v.click('[data-right-tab="requests"]', { wait: 900 });
    await v.click('#btn-copy-prompt', { wait: 1700 });
    return { fps: 12 };
  },
  async sketch() {
    await hidePanel('left'); await hidePanel('right');
    await select('Plinth'); await sleep(300);
    await v.start(); await sleep(300);
    await v.click('#btn-hud-part-view', { wait: 700 });
    await v.ev(`document.querySelector('[data-cam="top"]').click()`); await sleep(900);
    const r = await v.ev(`(() => { const r = document.getElementById('viewport-wrap').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
    const face = await v.ev(`(() => { const s = cadIde.getPartByName('Plinth'), b = new cadIde.internals.THREE.Box3().setFromObject(s.mesh);
      return cadIde.project([[b.min.x + 26, (b.min.y + b.max.y) / 2 - 20, b.max.z]])[0].slice(0, 2); })()`);
    await v.click(face, { double: true, wait: 1100 });
    const S = (x, y) => v.ev(`cadIde.partStudio._client(${x}, ${y})`);
    await v.key('g', { label: 'G   rectangle' }); await sleep(250);
    await v.click(await S(-62, -12)); await v.click(await S(-46, 14), { wait: 250 });
    await v.type('14', 120); await v.key('Enter'); await sleep(250);
    await v.type('30', 120); await v.key('Enter'); await sleep(300);
    await v.key('Escape');
    await v.key('c', { label: 'C   circle' }); await sleep(250);
    await v.click(await S(50, 12)); await v.click(await S(54, 15), { wait: 250 });
    await v.type('8', 120); await v.key('Enter'); await sleep(300);
    await v.key('Escape');
    await v.key('d', { label: 'D   dimension' }); await sleep(250);
    const pick = await v.ev(`(() => { const st = cadIde.partStudio._state, sk = st.sketch, c = sk.entities.find(e => e.type === 'circle'), p = sk.points.find(p => p.id === (c.c ?? c.center));
      return p ? [p.x, p.y] : null; })()`);
    if (pick) {
      await v.click(await S(...pick)); await v.click(await S(0, 0));
      await v.click(await S(pick[0] / 2, pick[1] + 22), { wait: 350 });
      await v.type('48', 120); await v.key('Enter'); await sleep(300);
    }
    await v.key('Escape'); await v.key('Escape');
    await v.click('.sk-note', { wait: 100 }); await v.type('cut both 5 mm deep', 40);
    await v.move(await v.where('.sk-send'), 500); await sleep(1300);
    return { fps: 12, speed: 1.35 };
  },
  async section() {
    await hidePanel('left');
    await v.click('[data-right-tab="section"]');
    await look([0, 0, -130], [1, -0.5, 0.3], 700);
    await v.start(); await sleep(300);
    await v.slide('#sec-x-slider', 75, 250); await v.click('#sec-x-on', { wait: 350 });
    await v.slide('#sec-x-slider', 2, 2600); await sleep(250);
    await v.move([420, 330], 400); await v.drag([510, 310], 1200); await sleep(900);
    return { fps: 10 };
  },
  async explode() {
    await hidePanel('right');
    await look([0, 0, -20], [1, -0.8, 0.35], 1000);
    await v.ev(`(() => { const s = document.getElementById('explode-mode'); s.value = 'fastener'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await v.start(); await sleep(300);
    await v.slide('#explode-slider', 60, 2200); await sleep(500);
    await v.move([700, 400], 350); await v.drag([790, 385], 1100); await sleep(250);
    await v.slide('#explode-slider', 0, 1500); await sleep(500);
    return { fps: 10 };
  },
  async verify() {
    await hidePanel('right');
    await v.click('[data-left-tab="verify"]');
    await v.move([640, 420], 1);
    await v.start(); await sleep(400);
    await v.click('#verify-list .verify-parts', { wait: 900 });
    await v.click(await button('Go to pose'), { wait: 1500 });
    await v.move([560, 560], 400); await v.drag([390, 540], 1200); await sleep(1300);
    return { fps: 10 };
  },
  async palette() {
    await hidePanel('left'); await hidePanel('right');
    await v.start(); await sleep(300);
    await v.key('k', { ctrl: true, label: 'Ctrl + K' }); await sleep(600);
    await v.type('>fold', 95); await sleep(600); await v.key('Enter'); await sleep(1500);
    await v.key('k', { ctrl: true, label: 'Ctrl + K' }); await sleep(500);
    await v.type('wristcar', 85); await sleep(600); await v.key('Enter'); await sleep(1600);
    return { fps: 12 };
  },
  async print() {
    await hidePanel('left');
    await select('BaseTop'); await focus('BaseTop');
    await v.start(); await sleep(400);
    await v.click(await button('isolate (i)'), { wait: 500 });
    await v.click(await button('Overhang view'), { wait: 900 });
    await v.move([500, 300], 350); await v.drag([540, 375], 1300); await sleep(500);
    await v.click(await button('Wall probe'), { wait: 250 });
    const p = await hoverPoint('BaseTop');
    await v.click([p[0] - 60, p[1] + 75], { wait: 2000 });
    return { fps: 10 };
  },
  async bom() {
    await hidePanel('right');
    await v.click('[data-left-tab="bom"]');
    await v.start(); await sleep(400);
    await v.click('#bom-search', { wait: 100 }); await v.type('608', 160); await sleep(500);
    await v.click(await button('Locate'), { wait: 1300 });
    await v.key('i', { label: 'I   isolate' }); await sleep(900);
    await v.move([640, 380], 300); await v.drag([780, 370], 1300); await sleep(700);
    return { fps: 10 };
  },
};

for (const name of args.length ? args : Object.keys(scenes)) {
  restore(); await sleep(400);
  await v.ev('localStorage.clear()').catch(() => {});
  await v.load();
  try {
    const opts = await scenes[name]();
    await v.stop(path.join(OUT, `${name}.gif`), opts);
  } catch (e) { console.error(`${name}: ${e.message}`); process.exitCode = 1; await v.shot(path.join('/tmp', `cad-ide-${name}.png`)); }
}
v.close();
process.exit();

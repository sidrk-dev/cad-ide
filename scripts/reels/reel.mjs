// Render a vertical explainer reel from a spec module.
// usage: node reel.mjs <spec.mjs> <framesDir> <out.mp4> [--every N] [--check] [--sheet sheet.png]
//
// A spec exports { name, beats: [...] }. Each beat:
//   dur        seconds
//   head, sub  on-screen headline and supporting line (short: the voiceover carries detail)
//   mode       'shaded' | 'xray'        cords: show cables     cordRadius: display radius (mm)
//   tint       { groups: {groupIndex: color}, names: {partName: color} }
//   pose(t)    -> { q, f, u, side } in degrees (u = wrist pitch relative to the forearm)
//   cam(t)     -> { focus: partName | [x,y,z], dir: [x,y,z], dist, ortho?: halfHeight, lift?: fraction }
//   overlay(t, h, pose) -> optional async SVG string; h.centers(names), h.project(points)
//   readout(t, pose)    -> optional HTML for the live readout card
//   explode(t, pose)    -> optional { mode: 'group'|'fastener'|'radial', factor: 0..1 }
//   tintAt(t, pose)     -> optional per-frame tint (same shape as tint)
//   model              -> optional model id to switch to at this beat; cam(t, fit) gets the auto-fit camera
//   allowExcluded       -> skip the envelope check for a deliberate collision demo
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { openViewer } from './lib.mjs';
import { beautyJs, shadowsJs } from './beauty.mjs';

const [specPath, framesDir, outMp4] = process.argv.slice(2);
const flag = (k, d) => process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : d;
const every = +flag('--every', 1), CHECK = process.argv.includes('--check'), SHEET = flag('--sheet', null);
const RESUME = process.argv.includes('--resume');
const SCALE = +flag('--scale', 2), SCRIPT = flag('--script', null), ONLY = flag('--beats', null);
const FPS = 30, W = 1080, H = 1920;
const spec = (await import(path.resolve(specPath))).default;

export const ease = t => t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t);
const lerp = (a, b, t) => a + (b - a) * t;

// ---- timeline + envelope check (slim arm, exact 'apm' envelope)
const frames = [];
const beatStart = []; { let acc = 0; spec.beats.forEach(b => { beatStart.push(acc); acc += b.dur; }); }
const TOTAL = spec.beats.reduce((a, b) => a + b.dur, 0);
const onlySet = ONLY ? new Set(ONLY.split(',').map(Number)) : null;
spec.beats.forEach((b, bi) => { if (onlySet && !onlySet.has(bi)) return; for (let i = 0; i < Math.round(b.dur * FPS); i++) frames.push({ bi, t: i / FPS }); });
// voiceover script straight from the captions
if (SCRIPT) {
  const fmtT = x => `${Math.floor(x / 60)}:${(x % 60).toFixed(1).padStart(4, '0')}`;
  const strip = h => String(h || '').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ');
  let md = `| Time | On screen | Voiceover |\n|---|---|---|\n`;
  spec.beats.forEach((b, bi) => (b.say || []).forEach(([t0, text], i) => {
    const t1 = (b.say[i + 1] || [b.dur])[0];
    md += `| ${fmtT(beatStart[bi] + t0)}–${fmtT(beatStart[bi] + t1)} | ${i === 0 ? strip(b.head) : ''} | ${strip(text)} |\n`;
  }));
  fs.writeFileSync(SCRIPT, md); console.log('wrote', SCRIPT);
}
const kin = await (await fetch('http://127.0.0.1:4173/api/kinematics?model=R8%2Fmesh')).json();
let cells = (kin.kinematics || kin).envelope?.cells;
if (!cells || !Object.keys(cells).length) {
  // The live model has no verified envelope yet (e.g. a fast build). Fall back to the last full run.
  const cache = JSON.parse(fs.readFileSync(new URL('./envelope-cache.json', import.meta.url), 'utf8'));
  cells = Object.fromEntries(cache.rows.map(([q, f, u, s, floor, pairs]) => [[q, f, u, s].join(','), [floor, pairs]]));
  console.log(`WARNING: no envelope for the live model; checking against the cached ${cache.tier} run (${cache.rows.length} poses, model ${cache.model.slice(0, 8)})`);
}
if (!Object.keys(cells).length) { console.log('no collision envelope available; refusing to render'); process.exit(1); }
const badQF = new Set(Object.entries(cells).filter(([k, v]) => { const p = k.split(',').map(Number); return (v[0] < 0 || v[1].length) && p[2] === 0 && p[3] === 0; })
  .map(([k]) => k.split(',').slice(0, 2).join(',')));
let hits = 0, maxF = 0;
for (const fr of frames) {
  if (spec.beats[fr.bi].allowExcluded) continue;
  const p = spec.beats[fr.bi].pose(fr.t); maxF = Math.max(maxF, p.f);
  for (const q of [Math.floor(p.q / 5) * 5, Math.ceil(p.q / 5) * 5]) for (const f of [Math.floor(p.f / 5) * 5, Math.ceil(p.f / 5) * 5])
    if (badQF.has(`${q},${f}`)) { if (hits++ < 5) console.log('EXCLUDED pose near', fr.bi, fr.t.toFixed(2), p); }
}
if (maxF > 172) { console.log('f above 172° enters the wrist-exclusion band'); hits++; }
console.log(`${spec.name}: ${frames.length} frames, ${(frames.length / FPS).toFixed(1)} s, envelope hits ${hits}, max f ${maxF.toFixed(1)}`);
if (CHECK) process.exit(hits ? 1 : 0);
if (hits) { console.log('refusing to render poses outside the checked envelope'); process.exit(1); }

// ---- viewer
fs.mkdirSync(framesDir, { recursive: true });
// --resume: keep finished frames and restart from the beginning of the beat where the last run stopped
let startK = 0;
if (RESUME) {
  const done = new Set(fs.readdirSync(framesDir).filter(f => /\.(png|jpg)$/.test(f)).map(f => f.replace(/\.png$/, '.jpg')));
  const firstMissing = frames.findIndex((_, k) => k % every === 0 && !done.has(`f${String(k).padStart(5, '0')}.jpg`));
  if (firstMissing < 0) startK = frames.length; else { const bi = frames[firstMissing].bi; startK = frames.findIndex(f => f.bi === bi); }
  console.log(`resuming at frame ${startK}/${frames.length}`);
} else for (const f of fs.readdirSync(framesDir)) if (/\.(png|jpg)$/.test(f)) fs.unlinkSync(path.join(framesDir, f));
const v = await openViewer({ width: W, height: H, scale: SCALE });
const setupOverlay = () => v.ev(`(() => {
  const wrap = document.getElementById('viewport-wrap');
  const el = document.createElement('div'); el.id = 'reel';
  el.innerHTML = '<svg class="r-svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"></svg><div class="r-prog"><i></i></div><div class="r-top"><div class="r-brand"><b>DAEDALUS R8</b><span class="r-kick"></span></div><div class="r-head"></div><div class="r-sub"></div></div><div class="r-readout"></div><div class="r-cap"><span></span></div>';
  wrap.append(el);
  const s = document.createElement('style'); s.textContent = \`
    #reel { position: absolute; inset: 0; pointer-events: none; font-family: Montserrat, 'Noto Sans', Arial, sans-serif, 'Noto Color Emoji'; color: #15191f; }
    #reel .r-svg { position: absolute; inset: 0; }
    #reel .r-prog { position: absolute; left: 0; right: 0; top: 0; height: 10px; background: rgba(21,25,31,.08); }
    #reel .r-prog i { display: block; height: 100%; width: 0; background: #e8892f; }
    #reel .r-top { position: absolute; left: 46px; right: 46px; top: 120px; padding: 28px 34px 32px; border-radius: 32px; background: rgba(250,248,243,.9); box-shadow: 0 14px 50px rgba(21,25,31,.08); border: 1px solid rgba(21,25,31,.06); }
    #reel .r-top.empty { display: none; }
    #reel .r-brand { display: flex; justify-content: space-between; font-family: 'JetBrains Mono', monospace; font-size: 24px; letter-spacing: 4px; font-weight: 700; color: #e8892f; margin-bottom: 16px; }
    #reel .r-brand .r-kick { color: #6b7480; }
    #reel .r-head { font-size: 74px; font-weight: 800; line-height: 1.06; letter-spacing: -2px; }
    #reel .r-sub { font-size: 36px; line-height: 1.32; color: #3b444f; margin-top: 20px; font-weight: 500; }
    #reel .r-head em, #reel .r-sub em { font-style: normal; color: #e8892f; }
    #reel.hook .r-top { top: 300px; padding: 40px 40px 44px; text-align: center; }
    #reel.hook .r-head { font-size: 104px; letter-spacing: -3px; line-height: 1.02; }
    #reel.hook .r-brand { justify-content: center; }
    #reel .r-cap { position: absolute; left: 60px; right: 60px; bottom: 250px; text-align: center; }
    #reel .r-cap span { display: inline; font-size: 50px; line-height: 1.5; font-weight: 800; color: #fff; background: rgba(21,25,31,.92); padding: 8px 22px; border-radius: 16px; -webkit-box-decoration-break: clone; box-decoration-break: clone; }
    #reel .r-cap span:empty { display: none; }
    #reel .r-cap em { font-style: normal; color: #ffb066; }
    #reel .r-readout { position: absolute; left: 70px; right: 70px; bottom: 470px; display: flex; gap: 18px; justify-content: center; }
    #reel .r-readout .card { background: rgba(21,25,31,.88); color: #fff; border-radius: 22px; padding: 18px 26px; text-align: center; min-width: 250px; }
    #reel .r-readout .k { font-family: 'JetBrains Mono', monospace; font-size: 22px; opacity: .7; letter-spacing: 2px; }
    #reel .r-readout .v { font-family: 'JetBrains Mono', monospace; font-size: 54px; font-weight: 800; }\`;
  document.head.append(s);
  window.__applyTint = (tint) => {
    const g = (tint && tint.groups) || {}, n = (tint && tint.names) || {};
    for (const p of window.cadIde.getParts()) window.cadIde.setPartTint(p.id, n[p.meta.name] || g[p.meta.groupIndex] || null);
  };
  return true; })()`);
await setupOverlay();
await v.ev(beautyJs);
if (spec.setupJs) await v.ev(spec.setupJs);
let currentModel = 'R8/mesh', fit = null;
async function captureFit() {
  const c = await v.ev('window.cadIde.captureView().camera');
  fit = { target: c.target, dist: Math.hypot(...c.position.map((x, i) => x - c.target[i])) };
}
await captureFit();

const h = {
  centers: names => v.ev(`(${JSON.stringify(names)}).map(n => window.__center(n))`),
  project: pts => v.ev(`window.cadIde.project(${JSON.stringify(pts)})`),
};
function place(focus, dir, dist, lift = 0.1) {
  const n = Math.hypot(...dir); const d = dir.map(x => x / n);
  // screen-up approximation: world Z with the view direction removed
  let up = [0 - d[2] * d[0], 0 - d[2] * d[1], 1 - d[2] * d[2]]; const un = Math.hypot(...up) || 1; up = up.map(x => x / un);
  const target = focus.map((x, i) => x + up[i] * dist * lift);
  return { position: target.map((x, i) => x + d[i] * dist), target };
}
async function camAt(beat, t) {
  const c = beat.cam(t, fit);
  let focus = c.focus;
  if (!Array.isArray(focus)) focus = (await h.centers([focus]))[0];
  const cam = place(focus, c.dir, c.dist, c.lift ?? 0.1);
  return { ...cam, ortho: c.ortho };
}

let lastBeat = -1, prevEnd = null, lastTint = null, curScale = SCALE;
const t0 = Date.now();
for (let k = startK - (startK % every); k < frames.length; k += every) {
  const { bi, t } = frames[k], beat = spec.beats[bi];
  const p = beat.pose(t);
  const poseW = { q: p.q, f: p.f, w: p.q + p.f + p.u, side: p.side };
  if (bi !== lastBeat) {
    if (lastBeat >= 0) prevEnd = await camAt(spec.beats[lastBeat], spec.beats[lastBeat].dur - 1 / FPS);
    if (beat.model && beat.model !== currentModel) {
      await v.load(beat.model); await setupOverlay(); await v.ev(beautyJs); if (spec.setupJs) await v.ev(spec.setupJs); await captureFit();
      currentModel = beat.model; prevEnd = null;
    }
    await v.ev(`(() => { const r = document.getElementById('reel');
      r.querySelector('.r-head').innerHTML = ${JSON.stringify(beat.head || '')};
      r.querySelector('.r-sub').innerHTML = ${JSON.stringify(beat.sub || '')};
      r.querySelector('.r-kick').textContent = ${JSON.stringify(beat.kicker || '')};
      r.querySelector('.r-top').classList.toggle('empty', ${!beat.head});
      r.classList.toggle('hook', ${!!beat.hook});
      window.cadIde.setRenderMode(${JSON.stringify(beat.mode || 'xray')});
      window.cadIde.setCordRadius(${beat.cordRadius ?? 2.4});
      window.cadIde.setCordColors?.(${JSON.stringify(beat.cordColors || {})});
      const cb = document.getElementById('show-cords'); if (cb.checked !== ${!!beat.cords}) cb.click();
      window.__applyTint(${JSON.stringify(beat.tint || null)}); return true; })()`);
    await v.ev(shadowsJs((beat.mode || 'xray') === 'shaded' && beat.shadows !== false));
    { const bs = beat.scale ?? SCALE; if (bs !== curScale) { await v.setScale(bs); curScale = bs; await v.sleep(400); } }
    lastBeat = bi; lastTint = null;
  }
  await v.ev(`(() => { window.cadIde.setPose(${JSON.stringify(poseW)}); return true; })()`);
  if (beat.explode) {
    const e = beat.explode(t, p) || { factor: 0 };
    await v.ev(`(() => { const m = document.getElementById('explode-mode'), s = document.getElementById('explode-slider');
      if (${JSON.stringify(e.mode || '')} && m.value !== ${JSON.stringify(e.mode || '')}) { m.value = ${JSON.stringify(e.mode || 'group')}; m.dispatchEvent(new Event('change')); }
      const v = String(Math.round(${e.factor} * 100)); if (s.value !== v) { s.value = v; s.dispatchEvent(new Event('input')); } return true; })()`);
  }
  if (beat.tintAt) {
    const tt = JSON.stringify(beat.tintAt(t, p));
    if (tt !== lastTint) { await v.ev(`(() => { window.__applyTint(${tt}); return true; })()`); lastTint = tt; }
  }
  if (beat.world) await v.ev(`window.__town.update(${JSON.stringify(beat.world(t, p))})`);
  let cam = await camAt(beat, t);
  const blendDur = beat.blend ?? 1.0;
  if (prevEnd && t < blendDur && !beat.cut) {
    const b = ease(t / blendDur);
    cam = { position: prevEnd.position.map((x, i) => lerp(x, cam.position[i], b)), target: prevEnd.target.map((x, i) => lerp(x, cam.target[i], b)), ortho: cam.ortho };
  }
  const view = { position: cam.position, target: cam.target, projection: cam.ortho ? 'ortho' : 'persp', ...(cam.ortho ? { orthoHalfH: cam.ortho, orthoZoom: 1 } : {}) };
  // the headline fades in with each beat whose text changes
  const prevHead = bi > 0 ? spec.beats[bi - 1].head : null;
  const fadeIn = prevHead === beat.head ? 1 : ease(Math.min(1, t / 0.4));
  const say = beat.say || []; let cap = '', capOp = 1;
  for (let i = 0; i < say.length; i++) if (t >= say[i][0]) {
    const end = (say[i + 1] || [beat.dur])[0]; cap = say[i][1];
    capOp = Math.min(1, (t - say[i][0]) / 0.15, i + 1 < say.length || bi + 1 < spec.beats.length ? (end - t) / 0.12 : 1);
  }
  const prog = (beatStart[bi] + t) / TOTAL;
  await v.ev(`(async () => { window.cadIde.applyView({ camera: ${JSON.stringify(view)} }, { animate: false });
    const top = document.querySelector('#reel .r-top'); top.style.opacity = ${fadeIn.toFixed(3)};
    top.style.transform = 'translateY(${((1 - fadeIn) * 24).toFixed(1)}px)';
    document.querySelector('#reel .r-prog i').style.width = '${(prog * 100).toFixed(2)}%';
    const cs = document.querySelector('#reel .r-cap span'); const ch = ${JSON.stringify(cap)};
    if (cs.innerHTML !== ch) cs.innerHTML = ch; cs.parentElement.style.opacity = ${Math.max(0, capOp).toFixed(3)};
    await new Promise(r => requestAnimationFrame(() => r())); return true; })()`);
  const svg = beat.overlay ? await beat.overlay(t, h, p) : '';
  const readout = beat.readout ? beat.readout(t, p) : '';
  await v.ev(`(async () => { const r = document.getElementById('reel');
    r.querySelector('.r-svg').innerHTML = ${JSON.stringify(svg)};
    r.querySelector('.r-readout').innerHTML = ${JSON.stringify(readout)};
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))); return true; })()`);
  await v.shot(path.join(framesDir, `f${String(k).padStart(5, '0')}.jpg`), SCALE / curScale);
  if (k % 300 === 0) console.log(`  frame ${k}/${frames.length} beat ${bi} ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}
v.close();
console.log(`rendered in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
if (SHEET) execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-pattern_type', 'glob', '-i', path.join(framesDir, '*.jpg'), '-vf', 'scale=270:-1:flags=lanczos,tile=8x3', '-frames:v', '1', SHEET]);
if (outMp4 && every === 1) {
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-framerate', String(FPS), '-pattern_type', 'glob', '-i', path.join(framesDir, '*.jpg'),
    '-vf', `scale=${W}:${H}:flags=lanczos`, '-c:v', 'libopenh264', '-b:v', '14M', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', outMp4]);
  console.log('wrote', outMp4);
}
process.exit(0);

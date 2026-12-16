// Records CAD IDE in headless Chrome with real mouse and keyboard input, then
// writes README GIFs. Needs google-chrome and ffmpeg on PATH.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const sleep = ms => new Promise(r => setTimeout(r, ms));
const ease = t => (t < 0.5 ? 2 * t * t : 1 - (2 - 2 * t) ** 2 / 2);
const VK = { Tab: 9, Enter: 13, Escape: 27, Backspace: 8, ' ': 32 };

export async function openRecorder({ url, width = 1280, height = 760 }) {
  const port = 9300 + Math.floor(Math.random() * 600);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-ide-readme-'));
  const chrome = spawn('google-chrome', ['--headless=new', `--remote-debugging-port=${port}`, '--no-first-run', '--no-default-browser-check',
    '--enable-gpu', '--ignore-gpu-blocklist', '--use-angle=gl', '--hide-scrollbars', `--window-size=${width},${height}`,
    `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  const kill = () => { try { chrome.kill('SIGKILL'); } catch {} };
  process.on('exit', () => { kill(); try { fs.rmSync(profile, { recursive: true, force: true }); } catch {} });

  let ws;
  for (let i = 0; i < 60 && !ws; i++) {
    try {
      const page = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find(t => t.type === 'page');
      if (page) ws = new WebSocket(page.webSocketDebuggerUrl);
    } catch {}
    if (!ws) await sleep(200);
  }
  if (!ws) throw new Error('Chrome did not start');
  await new Promise(r => { ws.onopen = r; });

  let id = 0, rec = null;
  const pending = new Map();
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    pending.set(++id, { resolve, reject, method });
    ws.send(JSON.stringify({ id, method, params }));
  });
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    const p = m.id && pending.get(m.id);
    if (p) { pending.delete(m.id); m.error ? p.reject(new Error(`${p.method}: ${m.error.message}`)) : p.resolve(m.result); }
    if (m.method === 'Page.screencastFrame') {
      send('Page.screencastFrameAck', { sessionId: m.params.sessionId }).catch(() => {});
      if (rec) {
        const file = path.join(rec.dir, `${String(rec.frames.length).padStart(5, '0')}.jpg`);
        fs.writeFileSync(file, Buffer.from(m.params.data, 'base64'));
        rec.frames.push({ file, t: m.params.metadata.timestamp });
      }
    }
    if (m.method === 'Runtime.exceptionThrown') console.error('PAGE', m.params.exceptionDetails.exception?.description);
  };
  const ev = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  await send('Runtime.enable'); await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });

  async function load() {
    await send('Page.navigate', { url });
    await sleep(1500);
    for (let i = 0; ; i++) {
      if (i > 120) throw new Error('model did not load');
      if (await ev('!!(window.cadIde?.getParts().length && !document.getElementById("load-bar")?.offsetParent)').catch(() => false)) break;
      await sleep(500);
    }
    await sleep(2500);
    // A visible cursor with click feedback, and a chip that names pressed keys.
    await ev(`(() => {
      const root = document.createElement('div');
      root.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647';
      root.innerHTML = '<div id="rd-ring" style="position:absolute;width:34px;height:34px;margin:-17px;border-radius:50%;background:rgba(13,105,96,.35);opacity:0"></div>'
        + '<svg id="rd-cur" width="26" height="26" viewBox="0 0 24 24" style="position:absolute;left:-40px;filter:drop-shadow(0 1px 2px rgba(0,0,0,.4))"><path d="M4 2l15 11.5-6.6.9L9 21z" fill="#111" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>'
        + '<div id="rd-key" style="position:absolute;left:50%;bottom:74px;transform:translateX(-50%);padding:8px 16px;border-radius:9px;background:#15181b;color:#fff;font:600 19px Inter,sans-serif;opacity:0;transition:opacity .15s"></div>';
      document.body.append(root);
      const $ = i => document.getElementById(i);
      addEventListener('pointermove', e => { for (const i of ['rd-cur', 'rd-ring']) { $(i).style.left = e.clientX + 'px'; $(i).style.top = e.clientY + 'px'; } }, true);
      addEventListener('pointerdown', () => $('rd-ring').animate([{ opacity: 1, transform: 'scale(.4)' }, { opacity: 0, transform: 'scale(1.5)' }], 450), true);
      let t; window.__key = s => { $('rd-key').textContent = s; $('rd-key').style.opacity = 1; clearTimeout(t); t = setTimeout(() => { $('rd-key').style.opacity = 0; }, 1100); };
    })()`);
  }

  let at = [width / 2, height / 2], held = false;
  const mouse = (type, [x, y], o = {}) => send('Input.dispatchMouseEvent', {
    type, x, y, button: type === 'mouseMoved' && !held ? 'none' : 'left', buttons: held ? 1 : 0, clickCount: o.count || 1, modifiers: o.shift ? 8 : 0,
  });
  async function move(to, ms = 500, o) {
    const from = at, t0 = Date.now();
    for (let k = 0; k < 1;) {
      k = Math.min(1, (Date.now() - t0) / ms);
      const e = ease(k);
      at = [from[0] + (to[0] - from[0]) * e, from[1] + (to[1] - from[1]) * e];
      await mouse('mouseMoved', at, o);
      await sleep(12);
    }
  }
  const down = async (o) => { held = true; await mouse('mousePressed', at, o); };
  const up = async (o) => { held = false; await mouse('mouseReleased', at, o); };
  const where = (target) => (Array.isArray(target) ? target : ev(`(() => {
    const e = [...document.querySelectorAll(${JSON.stringify(target)})].find(n => n.getClientRects().length);
    if (!e) throw new Error('not visible: ' + ${JSON.stringify(target)});
    e.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const r = e.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2];
  })()`));
  async function click(target, o = {}) {
    await move(await where(target), o.ms ?? 500, o);
    await sleep(90); await down(o); await sleep(60); await up(o);
    if (o.double) { await down({ ...o, count: 2 }); await up({ ...o, count: 2 }); }
    await sleep(o.wait ?? 200);
  }
  async function drag(to, ms = 1200) { await down(); await move(to, ms); await up(); }
  // Drag a range input's thumb to a value, as a person would.
  async function slide(sel, value, ms = 1500) {
    const xy = (v) => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.scrollIntoView({ block: 'nearest' });
      const r = e.getBoundingClientRect(), min = +e.min || 0, max = +e.max || 100, v = ${v == null ? '+e.value' : v};
      return [r.left + 8 + (r.width - 16) * (v - min) / (max - min), r.top + r.height / 2]; })()`);
    await move(await xy(null), 450); await drag(await xy(value), ms);
  }
  async function key(k, { ctrl, shift, label } = {}) {
    const modifiers = (ctrl ? 2 : 0) | (shift ? 8 : 0);
    const e = { key: k, code: k.length === 1 && /[a-z]/i.test(k) ? `Key${k.toUpperCase()}` : k, windowsVirtualKeyCode: VK[k] ?? k.toUpperCase().charCodeAt(0), modifiers };
    if (label) await ev(`__key(${JSON.stringify(label)})`);
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...e });
    if (k.length === 1 && !ctrl) await send('Input.dispatchKeyEvent', { type: 'char', text: k, ...e });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...e });
  }
  async function type(text, gap = 60) { for (const c of text) { await key(c); await sleep(gap); } }

  async function start() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-ide-frames-'));
    rec = { dir, frames: [] };
    await send('Page.startScreencast', { format: 'jpeg', quality: 92, everyNthFrame: 1 });
  }
  async function stop(out, { fps = 12, outWidth = 900, speed = 1, colors = 144 } = {}) {
    await send('Page.stopScreencast');
    const { dir, frames } = rec; rec = null;
    const list = frames.map((f, i) => `file '${f.file}'\nduration ${(Math.max(0.001, (frames[i + 1]?.t ?? f.t + 0.05) - f.t) / speed).toFixed(4)}`).join('\n');
    fs.writeFileSync(path.join(dir, 'list.txt'), list);
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', path.join(dir, 'list.txt'), '-vf',
      `fps=${fps},scale=${outWidth}:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=${colors}:stats_mode=full[p];[b][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle`, out]);
    fs.rmSync(dir, { recursive: true, force: true });
    const secs = (frames.at(-1).t - frames[0].t) / speed;
    console.log(`${path.basename(out)}  ${secs.toFixed(1)} s  ${(fs.statSync(out).size / 1e6).toFixed(2)} MB  (${frames.length} frames captured)`);
  }
  const shot = async (file) => fs.writeFileSync(file, Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  return { ev, load, move, click, drag, slide, key, type, where, start, stop, shot, close: () => { ws.close(); kill(); } };
}

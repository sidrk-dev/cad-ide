// Headless-Chrome driver for scripted CAD IDE renders (reels, explainers).
// Needs the CAD IDE daemon on :4173 and the window.cadIde automation hook.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const sleep = ms => new Promise(r => setTimeout(r, ms));

export async function openViewer({ width = 1080, height = 1920, url = 'http://127.0.0.1:4173/?model=R8%2Fmesh', gpu = true, scale = 1 } = {}) {
  const port = 9333 + Math.floor(Math.random() * 500);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cadide-cdp-'));
  const glFlags = gpu ? ['--enable-gpu', '--ignore-gpu-blocklist', '--use-angle=gl'] : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'];
  const chrome = spawn('google-chrome', ['--headless=new', `--remote-debugging-port=${port}`, '--no-first-run', '--no-default-browser-check',
    ...glFlags, `--window-size=${width},${height}`, '--hide-scrollbars', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  // never leave a headless Chrome behind, whatever happens to this process
  const killChrome = () => { try { chrome.kill('SIGKILL'); } catch {} };
  process.on('exit', killChrome); for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { killChrome(); process.exit(1); });
  process.on('uncaughtException', e => { console.error(e); killChrome(); process.exit(1); });
  process.on('unhandledRejection', e => { console.error(e); killChrome(); process.exit(1); });
  let ws;
  for (let i = 0; i < 60; i++) {
    try { const t = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); const p = t.find(x => x.type === 'page'); if (p) { ws = new WebSocket(p.webSocketDebuggerUrl); break; } } catch {}
    await sleep(200);
  }
  await new Promise(r => ws.onopen = r);
  let id = 0; const pending = new Map();
  const send = (method, params = {}) => new Promise(r => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m.error ? { __cdpError: m.error } : m.result); pending.delete(m.id); }
    if (m.method === 'Runtime.exceptionThrown') console.log('EXCEPTION', m.params.exceptionDetails.exception?.description);
  };
  const ev = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (!r || r.__cdpError) throw new Error('CDP: ' + JSON.stringify(r?.__cdpError || 'no result'));
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  await send('Runtime.enable'); await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: false });
  // Navigate to a model, wait for its meshes, then strip the UI chrome for full-bleed frames.
  async function load(target, minParts = 1) {
    await send('Page.navigate', { url: target });
    await sleep(1500);
    for (let i = 0; i < 120; i++) {
      await sleep(1000);
      try { if (await ev(`!!(window.cadIde && window.cadIde.getParts().length >= ${minParts} && !document.getElementById("load-bar")?.offsetParent)`)) break; } catch {}
    }
    await sleep(3000);
    await ev(`(() => { const s = document.createElement('style'); s.textContent = \`
      #topbar, #left-panel, #right-panel { display: none !important; }
      #viewport-wrap { position: fixed !important; inset: 0 !important; width: 100vw !important; height: 100vh !important; }
      #viewport-wrap > :not(#canvas3d):not(#reel) { display: none !important; }
      .toast, #toast, #toast-wrap, #build-drawer, .build-drawer { display: none !important; }\`;
      document.head.append(s); window.dispatchEvent(new Event('resize'));
      window.__center = (name) => { const r = window.cadIde.getPartByName(name); if (!r) return null; const m = r.mesh; m.updateWorldMatrix(true, false);
        if (!m.geometry.boundingSphere) m.geometry.computeBoundingSphere(); return m.geometry.boundingSphere.center.clone().applyMatrix4(m.matrixWorld).toArray(); };
      return true; })()`);
    await sleep(1500);
  }
  const modelUrl = id => `http://127.0.0.1:4173/?model=${encodeURIComponent(id)}`;
  await load(url, /R8%2Fmesh/.test(url) ? 500 : 1);
  ws.onclose = () => { for (const r of pending.values()) r({ __cdpError: 'socket closed' }); pending.clear(); };
  const shot = async (file, clipScale = 1) => { const r = await send('Page.captureScreenshot', { format: 'jpeg', quality: 95, optimizeForSpeed: true, ...(clipScale === 1 ? {} : { clip: { x: 0, y: 0, width, height, scale: clipScale } }) }); if (!r?.data) throw new Error('screenshot failed: ' + JSON.stringify(r?.__cdpError)); fs.writeFileSync(file, Buffer.from(r.data, 'base64')); };
  const close = () => { try { ws.close(); } catch {} chrome.kill(); setTimeout(() => { try { fs.rmSync(profile, { recursive: true, force: true }); } catch {} }, 500).unref?.(); };
  const setScale = s => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: s, mobile: false });
  return { ev, send, shot, setScale, close, sleep, width, height, load: (id, minParts = 1) => load(modelUrl(id), minParts) };
}

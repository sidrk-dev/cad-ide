import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

async function freePort() {
  const s = createServer();
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  const { port } = s.address();
  s.close();
  await once(s, 'close');
  return port;
}

function countInotifyWatches(pid) {
  if (process.platform !== 'linux') return null;
  let watches = 0;
  try {
    const fds = fs.readdirSync(`/proc/${pid}/fd`);
    for (const fd of fds) {
      try {
        const link = fs.readlinkSync(`/proc/${pid}/fd/${fd}`);
        if (link.includes('inotify')) {
          const info = fs.readFileSync(`/proc/${pid}/fdinfo/${fd}`, 'utf8');
          const matches = info.match(/^inotify wd:/gm);
          if (matches) watches += matches.length;
        }
      } catch {}
    }
  } catch {
    return null;
  }
  return watches;
}

async function waitForHealth(baseUrl, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/api/health`);
      if (r.ok) return await r.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('Server did not become healthy in time');
}

async function waitUntil(fn, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error('Timed out waiting for condition');
}

test('server cleans up idle model watchers after SSE disconnect and enforces POST mutation guard', { timeout: 20000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cad-ide-review-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const stl = Buffer.alloc(134);
  stl.writeUInt32LE(1, 80);

  for (const name of ['ModelA', 'ModelB', 'ModelC']) {
    const meshDir = join(root, name, 'mesh');
    const testsDir = join(root, name, 'tests');
    const refDir = join(root, name, 'ref');
    await mkdir(meshDir, { recursive: true });
    await mkdir(testsDir, { recursive: true });
    await mkdir(refDir, { recursive: true });
    await writeFile(join(meshDir, 'Part.stl'), stl);
    await writeFile(join(testsDir, 'common.txt'), '0\n');
  }

  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const serverPath = fileURLToPath(new URL('../server.mjs', import.meta.url));
  const proc = spawn(process.execPath, [serverPath, '--port', String(port), '--root', root], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, CAD_IDE_WATCHER_IDLE_MS: '150' },
  });
  t.after(async () => {
    if (proc.exitCode === null) {
      proc.kill('SIGTERM');
      await Promise.race([once(proc, 'exit'), new Promise((r) => setTimeout(r, 2000))]);
    }
  });

  const initialHealth = await waitForHealth(baseUrl);
  assert.equal(initialHealth.watchers, 0);
  const baseWatches = countInotifyWatches(proc.pid);

  // Visit 3 models via SSE, disconnecting each before moving to the next
  for (const modelId of ['ModelA/mesh', 'ModelB/mesh', 'ModelC/mesh']) {
    const ac = new AbortController();
    const res = await fetch(`${baseUrl}/api/events?model=${encodeURIComponent(modelId)}`, {
      signal: ac.signal,
    });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    await reader.read();
    ac.abort();
    try { await reader.cancel(); } catch {}
  }

  // All abandoned model watchers must be disposed after the idle grace window
  await waitUntil(async () => {
    const h = await (await fetch(`${baseUrl}/api/health`)).json();
    return h.watchers === 0 && h.clients === 0;
  }, 4000);

  if (baseWatches !== null) {
    const afterWatches = countInotifyWatches(proc.pid);
    assert.ok(
      afterWatches <= baseWatches,
      `expected inotify watches (${afterWatches}) to return to baseline (${baseWatches})`,
    );
  }

  // Verify every POST route rejects non-JSON and cross-origin requests with 403
  for (const route of ['/api/models/open', '/api/build', '/api/build/cancel']) {
    const plainRes = await fetch(`${baseUrl}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: '{}',
    });
    assert.equal(plainRes.status, 403, `${route} must reject text/plain`);

    const crossOriginRes = await fetch(`${baseUrl}${route}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://evil.example',
      },
      body: '{}',
    });
    assert.equal(crossOriginRes.status, 403, `${route} must reject cross-origin Origin`);
  }
});

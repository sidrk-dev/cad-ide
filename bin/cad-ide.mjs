#!/usr/bin/env node
/**
 * cad-ide — Zero-dropout detached daemon CLI for CAD IDE.
 *
 * Spawns the CAD IDE server in its own detached session (survives AI agent turn
 * endings, cancellations, terminal closures, and IDE restarts) with PID & log
 * management under ~/.cad-ide/.
 *
 * Usage:
 *   cad-ide start   [--root <dir>] [--model <path>] [--port 4173] [--host 127.0.0.1] [--open]
 *   cad-ide stop    [--port 4173 | --all]
 *   cad-ide restart [--root <dir>] [--model <path>] [--port 4173] [--host 127.0.0.1]
 *   cad-ide status  [--port 4173]
 *   cad-ide logs    [--port 4173] [--lines 60]
 *   cad-ide serve   [--root <dir>] [--model <path>] [--port 4173] [--host 127.0.0.1]
 *   cad-ide install-service [--root <dir>] [--port 4173]   (Linux systemd --user)
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { NEUTRAL_DIR, findProgram, windowsProgram } from '../lib/find-program.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PKG_DIR = path.resolve(__dirname, '..');
const SERVER_PATH = path.join(PKG_DIR, 'server.mjs');
const STATE_DIR = path.join(os.homedir(), '.cad-ide');
const INSTANCES_DIR = path.join(STATE_DIR, 'instances');
const LOGS_DIR = path.join(STATE_DIR, 'logs');

function ensureDirs() {
  fs.mkdirSync(INSTANCES_DIR, { recursive: true });
  fs.mkdirSync(LOGS_DIR, { recursive: true });
}

function defaultRoot() {
  const cwd = process.cwd();
  if (path.resolve(cwd) === PKG_DIR) return path.resolve(PKG_DIR, '..');
  return cwd;
}

function parseCli(argv) {
  const args = argv.slice(2);
  let cmd = 'start';
  let startIdx = 0;
  if (args[0] && !args[0].startsWith('-')) {
    const known = new Set(['start', 'stop', 'restart', 'status', 'logs', 'serve', 'install-service', 'help']);
    if (known.has(args[0])) {
      cmd = args[0];
      startIdx = 1;
    }
  }
  const opts = {
    cmd,
    port: Number(process.env.PORT || 4173),
    host: process.env.HOST || '127.0.0.1',
    root: defaultRoot(),
    model: null,
    open: false,
    all: false,
    lines: 60,
  };
  for (let i = startIdx; i < args.length; i++) {
    const a = args[i];
    if (a === '-h' || a === '--help') opts.cmd = 'help';
    else if ((a === '--port' || a === '-p') && args[i + 1]) opts.port = Number(args[++i]);
    else if ((a === '--host' || a === '-H') && args[i + 1]) opts.host = args[++i];
    else if ((a === '--root' || a === '-r') && args[i + 1]) opts.root = path.resolve(args[++i]);
    else if ((a === '--model' || a === '-m') && args[i + 1]) opts.model = path.resolve(args[++i]);
    else if (a === '--open' || a === '-o') opts.open = true;
    else if (a === '--all') opts.all = true;
    else if ((a === '--lines' || a === '-n') && args[i + 1]) opts.lines = Number(args[++i]);
    else if (!a.startsWith('-')) {
      const p = path.resolve(a);
      if (fs.existsSync(p)) {
        const st = fs.statSync(p);
        if (st.isDirectory()) opts.root = p;
        else opts.model = p;
      }
    }
  }
  return opts;
}

function instanceFile(port) {
  return path.join(INSTANCES_DIR, `${port}.json`);
}

function logFile(port) {
  return path.join(LOGS_DIR, `cad-ide-${port}.log`);
}

function isPidAlive(pid) {
  if (!pid || !Number.isInteger(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function fetchHealth(host, port, timeoutMs = 1200) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`http://${host}:${port}/api/health`, { signal: ctrl.signal });
    if (!res.ok) return null;
    const data = await res.json();
    return data?.name === 'cad-ide' ? data : null;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

function readInstance(port) {
  try {
    return JSON.parse(fs.readFileSync(instanceFile(port), 'utf8'));
  } catch {
    return null;
  }
}

function writeInstance(port, meta) {
  ensureDirs();
  fs.writeFileSync(instanceFile(port), JSON.stringify(meta, null, 2));
}

function removeInstance(port) {
  try { fs.unlinkSync(instanceFile(port)); } catch {}
}

function openBrowser(url) {
  const plat = process.platform;
  const cmd = plat === 'win32' ? windowsProgram('cmd') : findProgram(plat === 'darwin' ? 'open' : 'xdg-open');
  if (!cmd) return;
  const args = plat === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    const c = spawn(cmd, args, { detached: true, stdio: 'ignore', cwd: NEUTRAL_DIR });
    c.unref();
  } catch {}
}

async function stopPort(port, host = '127.0.0.1', quiet = false) {
  const meta = readInstance(port);
  let pid = meta?.pid || null;

  // Also check live health endpoint in case it was started outside the PID file
  if (!pid || !isPidAlive(pid)) {
    const h = await fetchHealth(host, port, 700);
    if (h?.pid) pid = h.pid;
  }

  if (!pid || !isPidAlive(pid)) {
    removeInstance(port);
    if (!quiet) console.log(`CAD IDE is not running on port ${port}.`);
    return false;
  }

  try {
    process.kill(pid, 'SIGTERM');
  } catch {}

  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && isPidAlive(pid)) {
    await new Promise(r => setTimeout(r, 80));
  }
  if (isPidAlive(pid)) {
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }

  removeInstance(port);
  if (!quiet) console.log(`Stopped CAD IDE (PID ${pid}) on port ${port}.`);
  return true;
}

async function startDaemon(opts) {
  ensureDirs();
  const url = `http://${opts.host}:${opts.port}`;

  // Check if already running on this port
  const live = await fetchHealth(opts.host, opts.port, 800);
  if (live) {
    if (path.resolve(live.root) === path.resolve(opts.root) && !opts.model) {
      writeInstance(opts.port, {
        pid: live.pid,
        host: opts.host,
        port: opts.port,
        root: live.root,
        logPath: logFile(opts.port),
        startedAt: readInstance(opts.port)?.startedAt || new Date().toISOString(),
      });
      console.log(`CAD IDE is already running at ${url} (PID ${live.pid}, root: ${live.root})`);
      if (opts.open) openBrowser(url);
      return;
    }
    // Different root or explicit model — cleanly restart on the same port
    console.log(`Switching CAD IDE on port ${opts.port} to ${opts.root}...`);
    await stopPort(opts.port, opts.host, true);
  }

  const lf = logFile(opts.port);
  const outFd = fs.openSync(lf, 'a');
  const serverArgs = [SERVER_PATH, '--host', opts.host, '--port', String(opts.port), '--root', opts.root];
  if (opts.model) serverArgs.push('--model', opts.model);

  const child = spawn(process.execPath, serverArgs, {
    cwd: opts.root,
    detached: true,
    stdio: ['ignore', outFd, outFd],
    env: { ...process.env, CAD_IDE_DAEMON: '1' },
  });
  child.unref();
  fs.closeSync(outFd);

  // Wait until /api/health responds
  const deadline = Date.now() + 6000;
  let health = null;
  while (Date.now() < deadline) {
    health = await fetchHealth(opts.host, opts.port, 500);
    if (health) break;
    if (!isPidAlive(child.pid)) break;
    await new Promise(r => setTimeout(r, 120));
  }

  if (!health) {
    console.error(`Failed to start CAD IDE on ${url}. Check logs: ${lf}`);
    try {
      const tail = fs.readFileSync(lf, 'utf8').split('\n').slice(-20).join('\n');
      if (tail.trim()) console.error(tail);
    } catch {}
    process.exit(1);
  }

  writeInstance(opts.port, {
    pid: health.pid,
    host: opts.host,
    port: opts.port,
    root: health.root,
    model: opts.model,
    logPath: lf,
    startedAt: new Date().toISOString(),
  });

  console.log(`CAD IDE running in background (detached — survives agent/terminal exits)`);
  console.log(`  URL  : ${url}`);
  console.log(`  PID  : ${health.pid}`);
  console.log(`  Root : ${health.root}`);
  console.log(`  Logs : ${lf}`);
  if (opts.open) openBrowser(url);
}

async function showStatus(opts) {
  ensureDirs();
  const files = (await fsp.readdir(INSTANCES_DIR)).filter(f => f.endsWith('.json'));
  const checkedPorts = new Set();
  const rows = [];

  for (const f of files) {
    const meta = readInstance(Number(f.replace('.json', '')));
    if (!meta) continue;
    checkedPorts.add(meta.port);
    const h = await fetchHealth(meta.host || '127.0.0.1', meta.port, 700);
    if (h) {
      rows.push({ ...meta, alive: true, uptimeSec: h.uptimeSec, clients: h.clients, root: h.root });
    } else if (!isPidAlive(meta.pid)) {
      removeInstance(meta.port);
    }
  }

  if (!checkedPorts.has(opts.port)) {
    const h = await fetchHealth(opts.host, opts.port, 700);
    if (h) {
      rows.push({ pid: h.pid, host: opts.host, port: opts.port, root: h.root, alive: true, uptimeSec: h.uptimeSec, clients: h.clients });
    }
  }

  if (rows.length === 0) {
    console.log('No running CAD IDE daemons found.');
    return;
  }

  for (const r of rows) {
    console.log(`● http://${r.host}:${r.port}  PID=${r.pid}  uptime=${r.uptimeSec}s  clients=${r.clients}  root=${r.root}`);
  }
}

function showLogs(opts) {
  const lf = logFile(opts.port);
  if (!fs.existsSync(lf)) {
    console.log(`No log file yet at ${lf}`);
    return;
  }
  const lines = fs.readFileSync(lf, 'utf8').split('\n');
  console.log(lines.slice(-opts.lines).join('\n'));
}

function installLinuxService(opts) {
  if (process.platform !== 'linux') {
    console.log('Systemd user service install is Linux-only. On macOS/Windows, `cad-ide start` already runs a detached background daemon.');
    return;
  }
  const unitDir = path.join(os.homedir(), '.config', 'systemd', 'user');
  fs.mkdirSync(unitDir, { recursive: true });
  const unitPath = path.join(unitDir, `cad-ide-${opts.port}.service`);
  const unit = `[Unit]
Description=CAD IDE Server (port ${opts.port})
After=network.target

[Service]
Type=simple
WorkingDirectory=${opts.root}
ExecStart=${process.execPath} ${SERVER_PATH} --host ${opts.host} --port ${opts.port} --root ${opts.root}
Restart=on-failure
RestartSec=2

[Install]
WantedBy=default.target
`;
  fs.writeFileSync(unitPath, unit, 'utf8');
  try {
    const systemctl = findProgram('systemctl');
    if (!systemctl) throw new Error('systemctl not found');
    execFileSync(systemctl, ['--user', 'daemon-reload'], { stdio: 'inherit' });
    execFileSync(systemctl, ['--user', 'enable', '--now', `cad-ide-${opts.port}.service`], { stdio: 'inherit' });
    console.log(`Installed & started systemd user service: ${unitPath}`);
  } catch (err) {
    console.log(`Wrote unit file to ${unitPath}. Enable with:\n  systemctl --user daemon-reload && systemctl --user enable --now cad-ide-${opts.port}.service`);
  }
}

function printHelp() {
  console.log(`
cad-ide — IDE for AI-driven agentic CAD (detached zero-dropout daemon)

Commands:
  cad-ide start   [options]   Start (or reuse) detached background server
  cad-ide stop    [options]   Stop background server (--port N or --all)
  cad-ide restart [options]   Restart background server
  cad-ide status              List running instances
  cad-ide logs    [--port N]  Show recent daemon logs
  cad-ide serve   [options]   Run in foreground (attached)
  cad-ide install-service     Install systemd --user auto-start service (Linux)

Options:
  --root, -r <dir>     Workspace directory to scan & watch (default: cwd)
  --model, -m <path>   Initial model directory or .step/.stl/.obj/.glb file
  --port, -p <num>     HTTP port (default: 4173)
  --host, -H <addr>    Bind address (default: 127.0.0.1)
  --open, -o           Open CAD IDE URL in default browser
  --all                Stop all running cad-ide daemons
`);
}

const opts = parseCli(process.argv);

if (opts.cmd === 'help') {
  printHelp();
} else if (opts.cmd === 'serve') {
  const args = [SERVER_PATH, '--host', opts.host, '--port', String(opts.port), '--root', opts.root];
  if (opts.model) args.push('--model', opts.model);
  const child = spawn(process.execPath, args, { stdio: 'inherit', cwd: opts.root });
  child.on('exit', code => process.exit(code ?? 0));
} else if (opts.cmd === 'start') {
  await startDaemon(opts);
} else if (opts.cmd === 'stop') {
  if (opts.all) {
    ensureDirs();
    const files = fs.readdirSync(INSTANCES_DIR).filter(f => f.endsWith('.json'));
    if (files.length === 0) console.log('No running CAD IDE daemons found.');
    for (const f of files) await stopPort(Number(f.replace('.json', '')));
  } else {
    await stopPort(opts.port, opts.host);
  }
} else if (opts.cmd === 'restart') {
  await stopPort(opts.port, opts.host, true);
  await startDaemon(opts);
} else if (opts.cmd === 'status') {
  await showStatus(opts);
} else if (opts.cmd === 'logs') {
  showLogs(opts);
} else if (opts.cmd === 'install-service') {
  installLinuxService(opts);
}

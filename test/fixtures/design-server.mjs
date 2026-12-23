// A real server on an invented project in a throwaway Git repository, for the design route tests.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('../../server.mjs', import.meta.url));

export function boxStl([x0, y0, z0], [x1, y1, z1], dropTriangles = 0) {
  const v = [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]];
  const f = [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [2, 3, 7], [2, 7, 6], [0, 4, 7], [0, 7, 3], [1, 2, 6], [1, 6, 5]]
    .slice(dropTriangles);
  const buf = Buffer.alloc(84 + f.length * 50);
  buf.writeUInt32LE(f.length, 80);
  f.forEach((tri, t) => tri.forEach((i, k) => v[i].forEach((c, a) => buf.writeFloatLE(c, 84 + t * 50 + 12 + k * 12 + a * 4))));
  return buf;
}

/** The base is 40 x 40 x 10 mm in 6061-T6 (43.2 g); the lid sits 1 mm above it (21.6 g). */
export const lidStl = (thickness = 5) => boxStl([0, 0, 11], [40, 40, 11 + thickness]);

export const card = (over = {}) => ({
  schema: 1, id: 'base-lid', kind: 'mechanical', title: 'Lid on base',
  a: { part: 'base' }, b: { part: 'lid' },
  section: { origin: [0, 20, 0], normal: [0, 1, 0] },
  locating: [{ feature: 'Two dowels', constrains: ['x', 'y', 'rz'] }],
  loads: [{ name: 'Lid weight', value: 2, unit: 'N', path: 'lid rim to base' }],
  fits: [{ feature: 'Dowel in base', nominalMm: 4, aTolMm: [0.01, 0.02], bTolMm: [-0.01, 0], hole: 'a' }],
  assembly: ['Press the dowels into the base', 'Lower the lid'],
  ...over,
});

export const CHECKS = [
  { id: 'lid-mass', metric: 'lid.massG', op: '<=', limit: 30, unit: 'g', why: 'The hinge springs are sized for it' },
  { id: 'gap', metric: 'geometry.minClearanceMm', op: '>=', limit: 0.5, unit: 'mm', why: 'Paint needs room' },
];

export const PROJECT = {
  '.gitignore': '.cad-ide/\n.viewer_cache/\n/parts/out/\n',
  'cad-ide.json': { materials: { overrides: [{ pattern: '^(base|lid)$', material: '6061-T6', process: 'cnc' }] } },
  'mesh/base.stl': boxStl([0, 0, 0], [40, 40, 10]),
  'mesh/lid.stl': lidStl(),
  'design/checks.json': { schema: 1, checks: CHECKS },
  'design/cards/base-lid.json': card(),
  'design/brief.md': 'A box with a lid.\n',
};

export async function put(root, files) {
  for (const [name, data] of Object.entries(files)) {
    const target = path.join(root, name);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, Buffer.isBuffer(data) || typeof data === 'string' ? data : JSON.stringify(data, null, 2));
  }
}

/**
 * Start a server on `files`. `sub` puts the project in a subfolder of its repository. The home folder
 * is a throwaway one, so the tests neither see nor touch the build123d environment of the real user.
 */
export async function startProject(t, files = PROJECT, { sub = '', env = {}, git: useGit = true } = {}) {
  const sandbox = await realpath(await mkdtemp(path.join(os.tmpdir(), 'cad-ide-design-')));
  const home = path.join(sandbox, 'home');
  const repo = path.join(sandbox, 'box');
  const root = path.join(repo, sub);
  await mkdir(home, { recursive: true });
  await mkdir(root, { recursive: true });
  await writeFile(path.join(home, '.gitconfig'), '[user]\nname = Test\nemail = test@example.invalid\n[init]\ndefaultBranch = main\n[core]\nautocrlf = false\n');
  const childEnv = {
    ...process.env, HOME: home, USERPROFILE: home, GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1',
    GIT_CEILING_DIRECTORIES: sandbox, CAD_IDE_B123D_PYTHON: '', CAD_IDE_KICAD_CLI: '', ...env,
  };
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: childEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const commit = (cwd, message) => { git(cwd, 'add', '-A'); git(cwd, 'commit', '-qm', message); };
  await put(root, files);
  if (useGit) {
    git(repo, 'init', '-q');
    commit(repo, 'start');
  }

  let child = null;
  const stop = async () => {
    if (child && child.exitCode === null) await new Promise((resolve) => { child.once('exit', resolve); child.kill(); });
  };
  t.after(async () => { // the server first: Windows does not delete a folder that is watched
    await stop();
    await rm(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  const project = { sandbox, repo, root, home, git, commit, put: (more) => put(root, more), base: null };
  project.restart = async () => {
    await stop();
    child = spawn(process.execPath, [SERVER, '--root', root, '--host', '127.0.0.1', '--port', '0'], { env: childEnv, stdio: ['ignore', 'pipe', 'inherit'] });
    project.base = await new Promise((resolve, reject) => {
      let out = '';
      child.once('exit', (code) => reject(new Error(`server exited with ${code}`)));
      child.stdout.on('data', (d) => {
        out += d;
        const m = out.match(/http:\/\/127\.0\.0\.1:\d+/);
        if (m) resolve(m[0]);
      });
    });
    project.id = (await (await fetch(`${project.base}/api/models`)).json()).project;
  };
  await project.restart();

  const answer = async (res) => {
    const text = await res.text();
    let body = text;
    try { body = JSON.parse(text); } catch { /* a file */ }
    return { status: res.status, body };
  };
  project.get = async (p) => answer(await fetch(project.base + p));
  /** As the page does, which says what project it is about. */
  project.post = async (p, body = {}, headers = {}) => answer(await fetch(project.base + p, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Cad-Ide-Project': project.id, ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body),
  }));
  /** Accept as the app does after a person ticked everything, or only what `ticks` keeps. */
  project.accept = (id, score, ticks = () => true) => project.post('/api/design/trials/accept', {
    id, commit: score.commit, summarySha256: score.summary?.sha256 ?? 'none', acknowledged: (score.summary?.acknowledge ?? []).filter(ticks).map((a) => a.id),
  });
  /** Press "Build in trial" for what the panel shows now. */
  project.build = async (id) => {
    const { build } = (await project.get('/api/design/trials')).body.trials.find((x) => x.id === id);
    return project.post('/api/design/trials/build', { id, planSha256: build?.sha256 ?? 'none' });
  };
  /** Approve every card as shown and lock the checks, as the person would. */
  project.agree = async () => {
    for (const c of (await project.get('/api/design/cards')).body.cards) {
      const { status, body } = await project.post('/api/design/cards/approve', { id: c.card.id, expectedHash: c.hash });
      if (status !== 200) throw new Error(body.error);
    }
    const { lockState } = (await project.get('/api/design/checks')).body;
    const { status, body } = await project.post('/api/design/checks/lock', { expectSha256: lockState.projectSha256 });
    if (status !== 200) throw new Error(body.error);
  };
  return project;
}

/** Corners of a box as triangles, inside out when `flip` is set; join several with stlOf. */
export function boxTris(from, to, flip = false) {
  const b = boxStl(from, to);
  return Array.from({ length: b.readUInt32LE(80) }, (_, t) => {
    const v = [0, 1, 2].map((k) => [0, 1, 2].map((a) => b.readFloatLE(84 + t * 50 + 12 + k * 12 + a * 4)));
    return flip ? [v[0], v[2], v[1]] : v;
  });
}
export function stlOf(tris) {
  const buf = Buffer.alloc(84 + tris.length * 50);
  buf.writeUInt32LE(tris.length, 80);
  tris.forEach((tri, t) => tri.forEach((v, k) => v.forEach((c, a) => buf.writeFloatLE(c, 84 + t * 50 + 12 + k * 12 + a * 4))));
  return buf;
}

export const LIGHTER = { title: 'Thinner lid', goal: { metric: 'lid.massG', direction: 'down', minDelta: 2 }, mayWorsen: [] };

export const start = async (p, over = {}) => {
  const { status, body } = await p.post('/api/design/trials', { ...LIGHTER, ...over });
  assert.equal(status, 200, JSON.stringify(body));
  return body;
};
export const score = async (p, id) => (await p.post('/api/design/trials/score', { id })).body;
/** The trial is refused, for this reason, and pressing Accept all the same merges nothing. */
export async function refused(p, trial, pattern) {
  const head = p.git(p.repo, 'rev-parse', 'main');
  const s = await score(p, trial.id);
  assert.equal(s.accept, false, JSON.stringify(s));
  assert.match(s.reasons.join('\n'), pattern);
  assert.equal((await p.accept(trial.id, s)).status, 409);
  assert.equal(p.git(p.repo, 'rev-parse', 'main'), head, 'something was merged');
  return s;
}

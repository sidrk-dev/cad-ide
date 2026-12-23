// Git must not start a program that the opened repository names. Each case is run twice: with plain
// Git, to prove that the trap works, and through lib/safe-git.mjs, which must not set it off.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fileProgramsOf, runGit } from '../lib/safe-git.mjs';

let sandbox;
let env;
before(async () => {
  sandbox = await realpath(await mkdtemp(path.join(os.tmpdir(), 'cad-ide-git-')));
  await writeFile(path.join(sandbox, 'gitconfig'), '[user]\nname = Test\nemail = test@example.invalid\n[init]\ndefaultBranch = main\n[core]\nautocrlf = false\n');
  Object.assign(process.env, { GIT_CONFIG_GLOBAL: path.join(sandbox, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' });
  env = { ...process.env };
});
after(() => rm(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

const plain = (cwd, ...args) => {
  try { return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); } catch (err) { return String(err.stdout); }
};
const ran = async (dir) => (await readdir(path.join(dir, 'marks'))).length > 0;

let n = 0;
async function repoWith(setUp, attributes = '') {
  n += 1;
  const dir = path.join(sandbox, `case-${n}`);
  const repo = path.join(dir, 'repo');
  await mkdir(repo, { recursive: true });
  await mkdir(path.join(dir, 'marks'));
  const program = path.join(dir, 'trap.sh').replaceAll('\\', '/');
  await writeFile(program, `#!/bin/sh\necho x > "${dir.replaceAll('\\', '/')}/marks/$$"\ncat\n`);
  await chmod(program, 0o755);
  plain(repo, 'init', '-q');
  await writeFile(path.join(repo, 'part.stl'), 'solid x\nendsolid x\n');
  if (attributes) await writeFile(path.join(repo, '.gitattributes'), attributes);
  plain(repo, 'add', '-A');
  plain(repo, 'commit', '-qm', 'start');
  await setUp(repo, `sh '${program}'`, program);
  return { dir, repo };
}
/** Same content, other time: Git must read the file again, as after unpacking an archive. */
const touch = (repo) => utimes(path.join(repo, 'part.stl'), new Date(), new Date(Date.now() - 60_000));
const status = ['status', '--porcelain'];

const TRAPS = {
  'a clean filter': [(repo, cmd) => plain(repo, 'config', 'filter.x.clean', cmd), '*.stl filter=x\n', status],
  'a filter with "=" in its name': [(repo, cmd) => plain(repo, 'config', 'filter.a=b.clean', cmd), '*.stl filter=a=b\n', status],
  'a filter process': [(repo, cmd) => plain(repo, 'config', 'filter.x.process', cmd), '*.stl filter=x\n', status],
  'a filter from an included file': [async (repo, cmd) => {
    await writeFile(path.join(repo, 'more.cfg'), `[filter "x"]\nclean = "${cmd}"\n`);
    plain(repo, 'config', 'include.path', '../more.cfg');
  }, '*.stl filter=x\n', status],
  'a hook': [async (repo, cmd, program) => {
    await mkdir(path.join(repo, '.git/hooks'), { recursive: true });
    await writeFile(path.join(repo, '.git/hooks/post-index-change'), await readFile(program));
    await chmod(path.join(repo, '.git/hooks/post-index-change'), 0o755);
  }, '', ['update-index', '--refresh']],
  'a hooks folder': [async (repo, cmd, program) => {
    await mkdir(path.join(repo, 'mine'));
    await writeFile(path.join(repo, 'mine/post-index-change'), await readFile(program));
    await chmod(path.join(repo, 'mine/post-index-change'), 0o755);
    plain(repo, 'config', 'core.hooksPath', path.join(repo, 'mine').replaceAll('\\', '/'));
  }, '', ['update-index', '--refresh']],
  'a file system monitor': [(repo, cmd, program) => plain(repo, 'config', 'core.fsmonitor', program), '', status],
  'a signing program': [async (repo, cmd, program) => {
    plain(repo, 'config', 'gpg.program', program);
    plain(repo, 'config', 'log.showSignature', 'true');
    const tree = plain(repo, 'rev-parse', 'HEAD^{tree}');
    await writeFile(path.join(repo, 'signed'), `tree ${tree}\nauthor T <t@example.invalid> 1 +0000\ncommitter T <t@example.invalid> 1 +0000\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n abc\n -----END PGP SIGNATURE-----\n\nsigned\n`);
    plain(repo, 'update-ref', 'HEAD', plain(repo, 'hash-object', '-t', 'commit', '-w', 'signed'));
  }, '', ['log', '-1']],
  'a text converter': [(repo, cmd) => plain(repo, 'config', 'diff.x.textconv', cmd), '*.stl diff=x\n', ['show', 'HEAD', '--', 'part.stl']],
};

for (const [name, [setUp, attributes, args]] of Object.entries(TRAPS)) {
  test(`${name} of the repository does not run`, async () => {
    const safe = await repoWith(setUp, attributes);
    await rm(path.join(safe.dir, 'marks'), { recursive: true });
    await mkdir(path.join(safe.dir, 'marks'));
    await touch(safe.repo);
    const result = await runGit(safe.repo, args);
    assert.ok(result.ok || args[0] === 'update-index', result.message);
    assert.equal(await ran(safe.dir), false, 'it ran');

    const trap = await repoWith(setUp, attributes);
    await touch(trap.repo);
    plain(trap.repo, ...args);
    assert.equal(await ran(trap.dir), true, 'the trap itself does not work, so this test proves nothing');
  });
}

test('a filter in the user\'s own settings still works, even when the repository redefines it', async () => {
  const { dir, repo } = await repoWith(() => {}, '*.stl filter=own\n');
  const global = path.join(sandbox, 'gitconfig');
  const kept = await readFile(global, 'utf8');
  try {
    plain(repo, 'config', '--global', 'filter.own.smudge', 'sed s/x/y/');
    plain(repo, 'config', '--global', 'filter.own.clean', 'sed s/y/x/');
    plain(repo, 'config', '--local', 'filter.own.smudge', `echo x > '${dir.replaceAll('\\', '/')}/marks/1'; cat`);
    await rm(path.join(repo, 'part.stl'));
    assert.ok((await runGit(repo, ['checkout', '--', 'part.stl'])).ok);
    assert.equal(await readFile(path.join(repo, 'part.stl'), 'utf8'), 'solid y\nendsolid y\n');
    assert.equal(await ran(dir), false);
    assert.deepEqual(await fileProgramsOf(repo), ['filter.own.smudge']);
  } finally {
    await writeFile(global, kept);
  }
});

test('a program that is named between two calls does not run either', async () => {
  const { dir, repo } = await repoWith(() => {}, '*.stl filter=x\n');
  await runGit(repo, status);
  plain(repo, 'config', 'filter.x.clean', `echo x > '${dir.replaceAll('\\', '/')}/marks/1'; cat`);
  await touch(repo);
  assert.ok((await runGit(repo, status)).ok);
  assert.equal(await ran(dir), false);
});

test('replaced objects and settings from a calling hook are ignored', async () => {
  const { repo } = await repoWith(() => {});
  const real = plain(repo, 'rev-parse', 'HEAD:part.stl');
  await writeFile(path.join(repo, 'other'), 'forged\n');
  plain(repo, 'replace', real, plain(repo, 'hash-object', '-w', 'other'));
  assert.equal(plain(repo, 'cat-file', 'blob', real), 'forged');
  process.env.GIT_DIR = path.join(sandbox, 'nowhere');
  try {
    assert.match((await runGit(repo, ['cat-file', 'blob', real])).stdout, /^solid/);
  } finally {
    delete process.env.GIT_DIR;
  }
});

test('no other file of the app starts Git by itself', async () => {
  const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const files = ['server.mjs', ...(await readdir(path.join(root, 'lib'), { recursive: true })).filter((f) => f.endsWith('.mjs')).map((f) => path.join('lib', f)), ...(await readdir(path.join(root, 'bin'))).map((f) => path.join('bin', f))];
  const offenders = [];
  for (const file of files) {
    if (path.basename(file) === 'safe-git.mjs') continue;
    if (/findProgram\(\s*['"]git['"]|(execFile|execFileSync|spawn|execFileAsync)\(\s*['"]git['"]/.test(await readFile(path.join(root, file), 'utf8'))) offenders.push(file);
  }
  assert.deepEqual(offenders, []);
});

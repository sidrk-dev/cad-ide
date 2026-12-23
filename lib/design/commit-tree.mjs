// The files of one commit, written to a new folder outside the project.
//
// A trial is measured from here and not from its working folder. What a working folder holds depends
// on file times, index flags, attributes, filters, ignore rules, nested repositories and links; the
// objects of a commit do not. The bytes are read by object id, so nothing converts them on the way.
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { sameForm } from '../plain-text.mjs';
import { runGit } from '../safe-git.mjs';

const BATCH_BYTES = 64 * 1024 * 1024;
const LFS_RE = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\n(?:ext-.*\n)*oid sha256:([0-9a-f]{64})\nsize \d+\n?$/;
const DEVICE_RE = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;
// One time for all files. Tools that compare times then see one state, not the order of writing.
export const FILE_TIME = new Date('2020-01-01T00:00:00Z');

const coded = (code, message, extra) => Object.assign(new Error(message), { code }, extra);
export const sha256Of = (data) => createHash('sha256').update(data).digest('hex');

async function git(top, args, options) {
  const result = await runGit(top, args, options);
  if (!result.ok) throw coded('GIT_FAILED', `git ${args[0]} failed: ${result.message}`);
  return result.stdout;
}

/** Why a name of a commit cannot be written here as it is, or null. */
function nameProblem(file) {
  for (const part of file.split('/')) {
    if (!part || part === '.' || part === '..' || part.toLowerCase() === '.git') return 'is not a usable file name';
    if (/[\\:]/.test(part) || /[\u0000-\u001f]/.test(part)) return 'has a character that is not usable in a file name';
    if (process.platform === 'win32' && (/[<>"|?*]|[. ]$/.test(part) || DEVICE_RE.test(part))) return 'is not a usable file name on Windows';
  }
  return null;
}

/** Entries of a commit as [{ file, oid, size, mode }], submodules left out. */
export async function listCommit(top, commit) {
  const out = await git(top, ['ls-tree', '-r', '-l', '-z', '--full-tree', commit]);
  return out.split('\0').filter(Boolean).map((line) => {
    const tab = line.indexOf('\t');
    const [mode, type, oid, size] = line.slice(0, tab).split(/\s+/);
    return { file: line.slice(tab + 1), mode, type, oid, size: Number(size) };
  }).filter((e) => e.type === 'blob');
}

/** Content of blobs, a batch at a time: calls `use(entry, bytes)` for each. */
async function readBlobs(top, entries, use) {
  let batch = [];
  let bytes = 0;
  const flush = async () => {
    if (!batch.length) return;
    const out = await git(top, ['cat-file', '--batch'], { encoding: 'buffer', input: `${batch.map((e) => e.oid).join('\n')}\n`, maxBuffer: bytes + batch.length * 200 + 1024 });
    let at = 0;
    for (const entry of batch) {
      const end = out.indexOf(10, at);
      const [oid, type, size] = out.toString('latin1', at, end).split(' ');
      if (oid !== entry.oid || type !== 'blob') throw coded('GIT_FAILED', `Git could not read ${entry.file} of the commit`);
      const start = end + 1;
      await use(entry, out.subarray(start, start + Number(size)));
      at = start + Number(size) + 1;
    }
    batch = [];
    bytes = 0;
  };
  for (const entry of entries) {
    if (batch.length && bytes + entry.size > BATCH_BYTES) await flush();
    batch.push(entry);
    bytes += entry.size;
  }
  await flush();
}

/** The real content of a file that Git LFS keeps elsewhere, checked against its hash, or null. */
async function lfsContent(lfsDir, oid) {
  const data = await readFile(path.join(lfsDir, oid.slice(0, 2), oid.slice(2, 4), oid)).catch(() => null);
  return data && sha256Of(data) === oid ? data : null;
}

const lfsDirOf = async (top) => path.join(path.resolve(top, (await git(top, ['rev-parse', '--git-common-dir'])).trim()), 'lfs', 'objects');

/** Some files of a commit as Map(repository path -> bytes), read as exportCommit reads them. */
export async function readFilesOf(top, commit, wanted) {
  const names = new Set(wanted);
  const entries = (await listCommit(top, commit)).filter((e) => names.has(e.file));
  const lfsDir = await lfsDirOf(top);
  const out = new Map();
  await readBlobs(top, entries, async (entry, bytes) => {
    const oid = entry.size < 1024 ? LFS_RE.exec(bytes.toString('latin1'))?.[1] : null;
    out.set(entry.file, oid ? await lfsContent(lfsDir, oid) ?? bytes : Buffer.from(bytes));
  });
  return out;
}

/**
 * Write a commit to a new folder. `prefix` is where the project lies in the repository. Returns
 * { dir, projectDir, files: Map(repository path -> { oid, sha256 }), notes, dispose }.
 */
export async function exportCommit(top, commit, { prefix = '' } = {}) {
  const entries = await listCommit(top, commit);
  const seen = new Map();
  for (const { file } of entries) {
    const problem = nameProblem(file);
    if (problem) throw coded('TRIAL_REFUSED', `"${file}" ${problem}. Rename it in a new commit`, { reason: 'file-name' });
    // On a disk without case or accent forms, one of the two would replace the other unseen.
    const key = sameForm(file).toLowerCase();
    if (seen.has(key)) throw coded('TRIAL_REFUSED', `"${seen.get(key)}" and "${file}" differ only in case or in the form of an accent. Rename one of them in a new commit`, { reason: 'file-name' });
    seen.set(key, file);
  }
  const lfsDir = await lfsDirOf(top);
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'cad-ide-commit-')));
  const dispose = () => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  const files = new Map();
  const notes = [];
  const made = new Set();
  try {
    await readBlobs(top, entries, async (entry, bytes) => {
      let data = bytes;
      if (entry.mode === '120000') notes.push(`${entry.file} is a link and was not followed`);
      const oid = entry.size < 1024 ? LFS_RE.exec(bytes.toString('latin1'))?.[1] : null;
      if (oid) {
        data = await lfsContent(lfsDir, oid) ?? bytes;
        if (data === bytes) notes.push(`${entry.file} is kept by Git LFS and is not on this computer. Run "git lfs fetch --all"`);
      }
      const target = path.join(dir, ...entry.file.split('/'));
      const folder = path.dirname(target);
      if (!made.has(folder)) { await mkdir(folder, { recursive: true }); made.add(folder); }
      await writeFile(target, data);
      await utimes(target, FILE_TIME, FILE_TIME);
      files.set(entry.file, { oid: entry.oid, sha256: sha256Of(data) });
    });
    const projectDir = path.join(dir, ...prefix.split('/').filter(Boolean));
    await mkdir(projectDir, { recursive: true });
    return { dir, projectDir, files, notes, dispose };
  } catch (err) {
    await dispose();
    throw err;
  }
}

/**
 * Files below a folder as { files: [relative], links: [relative] }, found by looking at the disk. Git
 * is not asked, because it does not look into nested repositories and leaves out what is ignored.
 * Links are listed and not followed. `skip(name)` leaves out folders.
 */
export async function walkFiles(dir, skip = () => false) {
  const files = [];
  const links = [];
  const walk = async (folder, prefix) => {
    for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
      const rel = `${prefix}${entry.name}`;
      if (entry.isSymbolicLink()) links.push(rel);
      else if (entry.isDirectory()) { if (!skip(entry.name)) await walk(path.join(folder, entry.name), `${rel}/`); }
      else if (entry.isFile()) files.push(rel);
    }
  };
  await walk(dir, '');
  return { files, links };
}

/** Write a file below `root` without going through a link. Returns whether it was written. */
export async function writeInside(root, rel, data) {
  let dir = root;
  for (const part of rel.split('/').slice(0, -1)) {
    dir = path.join(dir, part);
    let st = await lstat(dir).catch(() => null);
    if (!st) { await mkdir(dir).catch(() => {}); st = await lstat(dir).catch(() => null); }
    if (!st?.isDirectory()) return false; // a link or a file is in the way
  }
  const target = path.join(root, ...rel.split('/'));
  const st = await lstat(target).catch(() => null);
  if (st && !st.isFile()) return false;
  await writeFile(target, data);
  return true;
}

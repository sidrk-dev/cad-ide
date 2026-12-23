// The name that approvals, locks and merges are recorded under.
//
// The design log may be committed with the project, so this is a name that the person chose: the one set
// in the app, else the one that Git puts on commits. The name of the computer account is never used.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { plainText, unseenIn } from './plain-text.mjs';
import { replaceFile } from './replace-file.mjs';
import { runGit } from './safe-git.mjs';

const FILE = path.join(os.homedir(), '.cad-ide', 'person.json');
const MAX_NAME = 80;
const FALLBACK = 'local user';

const usable = (name) => typeof name === 'string' && plainText(name).trim().slice(0, MAX_NAME);

/** { name, from }, where `from` is "app", "git" or null when nobody gave a name. */
export async function personOf(root) {
  try {
    const name = usable(JSON.parse(await readFile(FILE, 'utf8')).name);
    if (name) return { name, from: 'app' };
  } catch { /* not set, or not readable: the next source */ }
  const { ok, stdout } = await runGit(root, ['config', '--get', 'user.name'], { projectDir: root }).catch(() => ({ ok: false }));
  const name = ok && usable(stdout);
  return name ? { name, from: 'git' } : { name: FALLBACK, from: null };
}

/** Set the name for all projects of this user. An empty one goes back to that of Git. */
export async function setPerson(name) {
  if (typeof name !== 'string' || name.trim().length > MAX_NAME || unseenIn(name)) throw Object.assign(new Error(`The name must be text of at most ${MAX_NAME} characters`), { code: 'BAD_REQUEST' });
  await mkdir(path.dirname(FILE), { recursive: true });
  const tmp = `${FILE}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify({ name: name.trim() }, null, 2)}\n`, 'utf8');
  await replaceFile(tmp, FILE);
}

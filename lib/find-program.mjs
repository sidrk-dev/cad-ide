// Finds the programs that the IDE starts by name (git, python, DRAWEXE, ...).
//
// Windows looks for a plain name in the working folder before PATH, and a PATH may hold relative
// entries such as "." on any system. Both can point into the opened project, whose files must not
// run just because it was opened. So: start programs by absolute path, and from NEUTRAL_DIR.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const IS_WIN = process.platform === 'win32';

/** Folder to start programs in: Node's own, never the project. Pass absolute paths as arguments. */
export const NEUTRAL_DIR = path.dirname(process.execPath);

function realDir(dir) {
  try { return fs.realpathSync.native(dir); } catch { return path.resolve(dir); }
}

function isInside(dir, parent) {
  const rel = path.relative(parent, dir);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isProgram(file) {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (!IS_WIN) fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    // Python from the Microsoft Store is an alias that can be started but not read.
    if (!IS_WIN) return false;
    try { return fs.lstatSync(file).isSymbolicLink(); } catch { return false; }
  }
}

/**
 * Absolute path of a program, or null. `name` is an absolute path or a plain name; a plain name is
 * looked up in the absolute PATH entries outside `projectDir`. A "project" that holds the user's
 * home folder is no project: the programs of the user are in it.
 */
export function findProgram(name, { projectDir = null, env = process.env } = {}) {
  if (typeof name !== 'string' || !name || name.includes('\0')) return null;
  const names = IS_WIN && !/\.(exe|com)$/i.test(name) ? [`${name}.exe`, `${name}.com`] : [name];
  // On Windows "\tools" and "C:tools" depend on the current drive or folder.
  const isFixed = (p) => (IS_WIN ? /^([a-z]:[\\/]|\\\\)/i.test(p) : path.isAbsolute(p));
  if (/[\\/]/.test(name)) return (isFixed(name) && [name, ...names].find(isProgram)) || null;

  let project = projectDir ? realDir(projectDir) : null;
  if (project && isInside(realDir(os.homedir()), project)) project = null;
  const pathKey = Object.keys(env).find((k) => (IS_WIN ? k.toUpperCase() : k) === 'PATH');
  for (const entry of String(env[pathKey] || '').split(path.delimiter)) {
    const dir = IS_WIN ? entry.trim().replace(/^"(.*)"$/, '$1') : entry;
    if (!isFixed(dir) || (project && isInside(realDir(dir), project))) continue;
    for (const n of names) {
      const file = path.join(dir, n);
      if (isProgram(file)) return file;
    }
  }
  return null;
}

/** A program of Windows itself, such as taskkill. */
export function windowsProgram(name) {
  return path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', `${name}.exe`);
}

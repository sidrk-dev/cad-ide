// What the last accepted builds made, kept to compare with the project's own next build.
//
// A script can depend on more than its files: the folder it runs in, the time, another program. Then the
// project gets another part than the one that was scored. The outputs of an accepted trial are kept in
// <root>/.cad-ide/design/built/, and any newer file of the same name must be the same thing.
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { replaceFile } from '../replace-file.mjs';
import { runGit } from '../safe-git.mjs';
import { isInput, sameOutput } from './trial-build.mjs';

const SETTLE_MS = 50; // a file system may round times

export function createBuiltRecord(root) {
  const dir = path.join(root, '.cad-ide', 'design', 'built');
  const index = path.join(dir, 'index.json');
  const compared = new Map(); // file -> { stamp, differs }

  const read = async () => {
    try {
      const { files } = JSON.parse(await readFile(index, 'utf8'));
      return files && typeof files === 'object' ? files : {};
    } catch { return {}; }
  };

  return {
    /** Keep the outputs [{ file, sha256, data }] of an accepted trial; \`file\` is relative to the repository. */
    async keep(outputs, { trialId, commit, prefix }) {
      const mine = outputs.filter((o) => o.file.startsWith(prefix));
      if (!mine.length) return;
      await mkdir(dir, { recursive: true });
      const files = await read();
      for (const { file, sha256, data } of mine) {
        await writeFile(path.join(dir, sha256), data);
        files[file.slice(prefix.length)] = { sha256, trialId, commit, at: Date.now() };
      }
      await writeFile(`${index}.tmp`, JSON.stringify({ files }, null, 2));
      await replaceFile(`${index}.tmp`, index);
      const used = new Set(Object.values(files).map((f) => f.sha256));
      for (const name of await readdir(dir)) if (/^[0-9a-f]{64}$/.test(name) && !used.has(name)) await rm(path.join(dir, name), { force: true });
    },

    /**
     * What the project's own build has done since a merge: `different` are files that it built and that
     * are not what the trial made, `outdated` those that it still has to build; both as [{ file, trialId }].
     * A file is left out once something that it could be built from has changed since.
     */
    async state() {
      const files = await read();
      const out = { different: [], outdated: [] };
      const changedSince = new Map();
      for (const [file, { sha256, trialId, commit, at }] of Object.entries(files)) {
        const full = path.join(root, file);
        const st = await stat(full).catch(() => null);
        const isOld = !st || st.mtimeMs <= at + SETTLE_MS;
        const stamp = `${st?.size}:${st?.mtimeMs}:${sha256}`;
        if (compared.get(file)?.stamp !== stamp) {
          const [made, now] = await Promise.all([path.join(dir, sha256), full].map((f) => readFile(f).catch(() => null)));
          compared.set(file, { stamp, differs: Boolean(made) && (!now || !sameOutput(file, made, now)) });
        }
        if (!compared.get(file).differs) continue;
        if (!changedSince.has(commit)) {
          const { ok, stdout } = await runGit(root, ['diff', '--name-only', '--relative', '-z', commit, '--'], { projectDir: root }).catch(() => ({ ok: false }));
          changedSince.set(commit, !ok || stdout.split('\0').filter(Boolean).some((f) => isInput(f) && !Object.hasOwn(files, f)));
        }
        if (!changedSince.get(commit)) out[isOld ? 'outdated' : 'different'].push({ file, trialId });
      }
      return out;
    },
  };
}

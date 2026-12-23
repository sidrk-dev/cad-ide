// Builds of a trial, and which built files count.
//
// A build runs in a folder of its own that holds exactly one commit. The server keeps the outputs and
// their hashes outside the trial, so nothing in the trial's folder can add to them, hide from them or
// change them. A generated file counts only when it is one of those outputs.
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseStlTriangles } from '../geometry-verify.mjs';
import { compareMeshes } from '../mesh-diff.mjs';
import { sameForm } from '../plain-text.mjs';
import { FILE_TIME, exportCommit, sha256Of, walkFiles, writeInside } from './commit-tree.mjs';
import { canonicalJson } from './log.mjs';

const MESH = /\.(stl|obj|glb|gltf|ply|3mf)$/i;
/** Everything that a measurement reads: meshes, STEP and sheet files, materials, part lists and boards. */
export const DATA_FILE = /(\.(stl|obj|glb|gltf|ply|3mf|step|stp|dxf|json|csv|toml|tcl)|(^|\/)parts\.txt|\.kicad_(?!prl$)\w+)$/i;
// Files that no build reads. Every other file may be an input: scripts read sizes from text files, STEP
// and STL files of bought parts, DXF and SVG outlines, and even boards. A needless build costs a click.
const NOT_INPUT = /\.(md|png|jpe?g|webp|gif|bmp|ico|pdf|docx?|pptx?|kicad_prl)$|(^|\/)(\.git\w+|\.editorconfig|(readme|licen[cs]e|changelog|authors|notice)(\.\w+)?|design\/(cards\/.*|checks\.json))$/i;

const keyOf = (file) => sameForm(file).toLowerCase();
const list = (files, max = 5) => files.slice(0, max).join(', ') + (files.length > max ? ` and ${files.length - max} more` : '');
export const isMesh = (file) => MESH.test(file);
export const isInput = (file) => !NOT_INPUT.test(file);

const inputsOf = (files, outputs) => sha256Of(canonicalJson([...files].filter(([f]) => !outputs.has(f) && isInput(f)).map(([f, { oid }]) => [f, oid]).sort(([a], [b]) => (a < b ? -1 : 1))));

// What exporters write anew each time: dates, and ids that are made from them.
const DXF_STAMPS = /\n *9\n\$(TD\w+|TDU\w+|FINGERPRINTGUID|VERSIONGUID|LASTSAVEDBY|HANDSEED)\n[^\n]*\n[^\n]*/g;
const DATE_TIME = /\d{4}-\d\d-\d\d[T ]\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:?\d\d)?/g;
const TEXT = /\.(json|csv|txt|toml|tcl|step|stp|dxf|obj|gltf|kicad_\w+)$/i;

/** Whether two files are what one build makes. Some formats write the time of day, which is left out. */
export function sameOutput(file, committed, built) {
  if (committed.equals(built)) return true;
  if (/\.stl$/i.test(file)) {
    try {
      const [a, b] = [committed, built].map((buf) => parseStlTriangles(buf).triangles);
      return Boolean(a?.length && b?.length) && compareMeshes(a, b).kind === 'same';
    } catch { return false; }
  }
  if (!TEXT.test(file)) return false; // the bytes differ, and nothing shows that the content does not
  const [a, b] = [committed, built].map((buf) => buf.toString('latin1').replace(/\r\n/g, '\n'));
  if (/\.json$/i.test(file)) {
    try { return canonicalJson(JSON.parse(a)) === canonicalJson(JSON.parse(b)); } catch { return false; }
  }
  if (/\.(step|stp)$/i.test(file)) return a.replace(/FILE_NAME\s*\([\s\S]*?\);/, '') === b.replace(/FILE_NAME\s*\([\s\S]*?\);/, '');
  if (/\.dxf$/i.test(file)) {
    const plain = (text) => text.replace(DXF_STAMPS, '').replace(DATE_TIME, '');
    return plain(a) === plain(b);
  }
  return a === b;
}

export function createTrialBuilds() {
  const records = new Map(); // trial id -> { commit, inputs, outputs: Map(repository path -> sha256), dir }

  async function forget(id) {
    const record = records.get(id);
    records.delete(id);
    if (record) await rm(record.dir, { recursive: true, force: true }).catch(() => {});
  }

  /** The record, when it describes this commit: the same one, or one that differs only in the outputs. */
  function covering(id, commit, files) {
    const record = records.get(id);
    return record && (record.commit === commit || record.inputs === inputsOf(files, record.outputs)) ? record : null;
  }

  return {
    forget,
    /** Outputs of the last build that the commit `files` does not hold, so no merge can bring them. */
    loose: (id, files) => [...records.get(id)?.outputs.keys() ?? []].filter((f) => !files.has(f)),
    /** Everything the last build made, as [{ file, sha256, data }], for comparing a later build with it. */
    async outputs(id) {
      const record = records.get(id);
      const out = [];
      for (const [file, sha256] of record?.outputs ?? []) {
        const data = await readFile(path.join(record.dir, file)).catch(() => null);
        if (data && sha256Of(data) === sha256) out.push({ file, sha256, data });
      }
      return out;
    },
    async dispose() { for (const id of [...records.keys()]) await forget(id); },

    /**
     * Build a trial's commit with `run(projectDir)` and keep the outputs. They are also copied to the
     * trial's folder so that tracked ones can be committed; that copy is never read back.
     */
    async build(trial, { top, prefix, run }) {
      const tree = await exportCommit(top, trial.headCommit, { prefix });
      try {
        const result = await run(tree.projectDir);
        if (!result.ok) return { ...result, counts: false };
        const outputs = new Map();
        const dir = await mkdtemp(path.join(os.tmpdir(), 'cad-ide-built-'));
        const { files, links } = await walkFiles(tree.dir, (name) => name.startsWith('.') || name === 'node_modules' || name === '__pycache__');
        const toCommit = [];
        const kept = [];
        for (const file of files.filter((f) => DATA_FILE.test(f))) {
          const data = await readFile(path.join(tree.dir, file));
          const hash = sha256Of(data);
          const committed = tree.files.get(file);
          // Every file of the export has one time, so another one means that the build wrote it.
          if (committed?.sha256 === hash && (await stat(path.join(tree.dir, file))).mtimeMs === FILE_TIME.getTime()) continue;
          outputs.set(file, hash);
          const target = path.join(dir, file);
          await mkdir(path.dirname(target), { recursive: true });
          await writeFile(target, data);
          if (committed) {
            const old = await readFile(path.join(trial.worktreePath, file)).catch(() => null);
            if (old && sameOutput(file, old, data)) continue;
            if (trial.uncommitted.includes(file)) { kept.push(file); continue; } // the author's own edit
            toCommit.push(file);
          }
          if (!await writeInside(trial.worktreePath, file, data)) kept.push(file);
        }
        await forget(trial.id);
        records.set(trial.id, { commit: trial.headCommit, inputs: inputsOf(tree.files, outputs), outputs, dir });
        const notes = [
          trial.uncommitted.length && `Uncommitted changes were not built: ${list(trial.uncommitted)}. Commit them, then build again`,
          toCommit.length && `These built files are in Git. Commit them on the trial branch, then score: ${list(toCommit)}`,
          kept.length && `Not copied to the trial folder, because something else is there: ${list(kept)}`,
          links.length && `Links are not outputs and do not count: ${list(links)}`,
        ].filter(Boolean);
        return { ...result, counts: true, note: notes.join('. ') || null };
      } finally {
        await tree.dispose();
      }
    },

    /**
     * Put the recorded outputs into `tree`, the exported commit, and say which files do not count, as
     * Map(project path -> reason). `everything` is a reason that holds for all meshes.
     * `scripts` maps a mesh to its script, `plan` is what a build would run, `expected` lists the files
     * outside Git that the starting values came from, and `skip(name)` tells which folders are no models.
     */
    async apply(trial, tree, { prefix, plan, scripts, expected, skip }) {
      const inProject = (file) => (file.startsWith(prefix) ? file.slice(prefix.length) : null);
      const record = covering(trial.id, trial.headCommit, tree.files);
      const press = plan ? 'Press "Build in trial"' : 'Commit it on the trial branch, or remove it';
      const problems = new Map();
      const add = (file, why) => { const rel = inProject(file); if (rel !== null && !problems.has(rel)) problems.set(rel, why); };
      const known = new Set([...tree.files.keys()].map(keyOf));
      const uncommitted = new Set(trial.uncommitted); // refused by the score itself

      const { files, links } = await walkFiles(trial.projectDir, (name) => name.startsWith('.') || skip(name));
      for (const file of files.map((f) => prefix + f)) {
        if (!DATA_FILE.test(file) || known.has(keyOf(file)) || uncommitted.has(file)) continue;
        const built = record?.outputs.get(file);
        if (!built) add(file, `${inProject(file)} is not in Git and was not built by the IDE from the trial's last commit. ${record ? 'Remove it, or commit it' : press}`);
        else if (built !== sha256Of(await readFile(path.join(trial.worktreePath, file)).catch(() => Buffer.alloc(0)))) add(file, `${inProject(file)} was changed after the build. ${press}`);
      }
      for (const link of links.map((f) => prefix + f)) {
        if (!known.has(keyOf(link)) && !skip(path.posix.basename(link))) add(link, `${inProject(link)} is a link that Git does not hold. Remove it and use real files`);
      }
      if (!record) for (const file of expected) {
        if (!known.has(keyOf(prefix + file))) add(prefix + file, `${file} is not in Git, so it must be built from this trial's commit. ${press}`);
      }

      const changed = trial.changedFiles.filter((f) => !trial.guardedChanges.includes(f) && isInput(f));
      // Files that a part script writes are no inputs, but changing one by hand needs a build as well.
      const written = new Map([...scripts.keys()].flatMap((mesh) => ['.stl', '.step', '.stp', '.dxf', '.sheet.json'].map((ext) => [prefix + mesh.replace(/\.stl$/, ext), mesh])));
      const inputs = changed.filter((f) => !written.has(f));
      let everything = null;
      if (!record && plan?.kind === 'command' && changed.length) everything = `${list(changed, 3)} changed in this trial, and the meshes were not built by the IDE from ${changed.length > 1 ? 'them' : 'it'}. ${press}`;
      if (!record && plan?.kind === 'scripts') for (const mesh of scripts.keys()) {
        const own = changed.filter((f) => written.get(f) === mesh);
        const cause = [...inputs.filter((f) => f === prefix + scripts.get(mesh)), ...inputs.filter((f) => f !== prefix + scripts.get(mesh))];
        if (cause.length) add(prefix + mesh, `${mesh} was not built by the IDE since ${list(cause, 3)} changed in this trial. ${press}`);
        else if (own.length) add(prefix + mesh, `${list(own, 3)} changed in this trial, but not by a build in the IDE. ${press}`);
      }
      if (record) {
        for (const [file, hash] of record.outputs) {
          const data = await readFile(path.join(record.dir, file));
          if (sha256Of(data) !== hash) { add(file, `The kept copy of ${file} was changed. ${press}`); continue; }
          if (!tree.files.has(file)) await writeInside(tree.dir, file, data);
          else if (!sameOutput(file, await readFile(path.join(tree.dir, file)), data)) add(file, `${inProject(file) ?? file} in the commit is not what the build made. Commit the built file on the trial branch`);
        }
        for (const [mesh, script] of scripts) {
          const file = prefix + mesh;
          if (!record.outputs.has(file)) add(file, `${script} did not write ${mesh}. Correct the script, commit and build again`);
        }
      }
      const unknown = changed.filter((f) => !isMesh(f) && !/\.kicad_\w+$/i.test(f));
      const unchecked = !plan && unknown.length ? `${list(unknown)} changed. The project names no build command, so the IDE cannot tell whether the meshes match` : null;
      return { problems, everything, unchecked, built: Boolean(record) };
    },
  };
}

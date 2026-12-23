import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { convertStepWithOcp, detectStepBackend } from '../lib/step-loader.mjs';
import { analyzeMeshClosure, parseStlTriangles } from '../lib/geometry-verify.mjs';

const MAKE_STEP = fileURLToPath(new URL('./fixtures/make_step.py', import.meta.url));

test('repeated STEP instances each get a mesh at their own place in the assembly', async (t) => {
  if (detectStepBackend({ discovery: { stepBackend: 'ocp' } }) !== 'ocp') {
    t.skip('Python OCP is not installed');
    return;
  }
  const dir = await mkdtemp(path.join(tmpdir(), 'cad-ide-asm-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  execFileSync(process.env.CAD_IDE_PYTHON || 'python', [MAKE_STEP, dir]);
  const { meta } = await convertStepWithOcp({ stepPath: path.join(dir, 'assembly.step'), outDir: path.join(dir, 'out') });

  assert.equal(meta.parts.length, 2);
  assert.equal(new Set(meta.parts.map((p) => p.file.toLowerCase())).size, 2, 'one STL per occurrence');
  const centres = [];
  for (const part of meta.parts) {
    const { triangles } = parseStlTriangles(await readFile(path.join(dir, 'out', part.file)));
    assert.equal(analyzeMeshClosure(triangles).openEdges, 0);
    const centre = [0, 1, 2].map((k) => {
      let lo = Infinity, hi = -Infinity;
      for (let i = k; i < triangles.length; i += 3) { lo = Math.min(lo, triangles[i]); hi = Math.max(hi, triangles[i]); }
      return (lo + hi) / 2;
    });
    centre.forEach((v, k) => assert.ok(Math.abs(v - part.comMm[k]) < 0.1, `${part.name} mesh at ${centre}, B-rep at ${part.comMm}`));
    centres.push(centre.map(Math.round).join(','));
  }
  assert.deepEqual(centres.sort(), ['-30,0,16', '30,-6,10']);
});

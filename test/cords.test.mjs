import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { Line3, Scene, Vector3 } from 'three';
import { validCordLayout } from '../lib/kinematics.mjs';
import { computeR8GroupMatrices } from '../public/kinematics.js';
import { cablePaths, createCordOverlay } from '../public/cords.js';

const layout = new URL('../../R8/ref/apm.json', import.meta.url);
const samples = new URL('../../checks/apm-cord-probes.json', import.meta.url);
const rig = existsSync(layout) ? { ...JSON.parse(readFileSync(layout)), crossed: true } : {};
const skip = !rig.cords;

test('Invalid or missing optional cable layouts are rejected', () => {
  for (const value of [null, undefined, {}, 'demo', { routes: null }]) {
    assert.equal(validCordLayout(value), false);
  }
  assert.deepEqual(cablePaths(null, {}, null), {});
});

test('Only XYZ wheel data from the upper arm or forearm is accepted', {skip}, () => {
  assert.ok(validCordLayout(rig.cords));
  for (const [index,value] of [[0,7],[1,NaN],[2,false],[3,Infinity],[4,0]]) {
    const data = structuredClone(rig.cords);
    data.routes['Pitch+'].wheels[0][index] = value;
    assert.equal(validCordLayout(data), false);
  }
});

function deviation(points, path) {
  const tmp = new Vector3();
  const segments = path.slice(1).map((v,i) => new Line3(path[i],v));
  let worst = 0;
  for (const p of points) {
    let best = Infinity;
    for (const segment of segments) {
      const d = segment.closestPointToPoint(p, true, tmp).distanceToSquared(p);
      best = Math.min(best, d);
      if (d < 1e-12) break;
    }
    worst = Math.max(best,worst);
  }
  return Math.sqrt(worst);
}

test('The exposed runs track the CAD cable loci in both directions', {
  skip: skip || !existsSync(samples),
}, t => {
  const cases = JSON.parse(readFileSync(samples));
  let worst = 0;
  for (const [[q,f,u,side], checks] of cases) {
    const pose = {q,f,side,w:q+f+u};
    const result = cablePaths(pose,rig,computeR8GroupMatrices(pose,rig));
    assert.deepEqual(Object.keys(result).sort(),Object.keys(checks).sort());
    for (const [name,coords] of Object.entries(checks)) {
      const reference = coords.map(p => new Vector3(...p));
      const shown = result[name];
      const distance = Math.max(deviation(reference,shown),deviation(shown,reference));
      assert.ok(distance < .012, name + ' at ' + JSON.stringify(pose) + ' off by ' + distance);
      worst = Math.max(worst,distance);
    }
  }
  assert.ok(cases.length >= 10);
  t.diagnostic('Worst chord difference ' + worst.toFixed(5) + ' mm');
});

test('The optional cable overlay disappears on explode and on unrelated models', {skip}, () => {
  const scene = new Scene();
  const panel = {}, check = {checked: true};
  const overlay = createCordOverlay(scene,panel,check);
  for (const f of [0,1,90,179,180]) {
    const pose = {q:0,f,w:f,side:0};
    overlay.update(pose,rig,computeR8GroupMatrices(pose,rig));
    overlay.display(false);
    assert.equal(scene.children.length,1);
    const mesh = scene.children[0];
    assert.ok(mesh.count > 0 && mesh.visible && !panel.hidden);
    assert.ok(mesh.instanceMatrix.array.every(Number.isFinite));
    overlay.display(true);
    assert.equal(mesh.visible,false);
    assert.ok(check.disabled);
  }
  overlay.update({},null,null);
  overlay.display(false);
  assert.equal(scene.children[0].visible,false);
  assert.ok(panel.hidden);
});

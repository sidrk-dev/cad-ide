import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { Line3, Scene, Vector3 } from 'three';
import { validCordLayout, validWiring } from '../lib/kinematics.mjs';
import { computeR8GroupMatrices } from '../public/kinematics.js';
import { cablePaths, createCordOverlay, wiringPaths, worktopClearance } from '../public/cords.js';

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

const wireChecks = new URL('../../checks/apm-wire-probes.json', import.meta.url);
test('Electrical spans have valid frames, bounded data and complete interpolation tables', {skip: !rig.wiring}, () => {
  assert.ok(validWiring(rig.wiring));
  const span = rig.wiring.spans.find(s=>s.axis==='u');
  for (const row of [{group: 99},{axis:'roll'},{start:42},{paths:[[1,2,3]]},{radius:0},{reserve:-1},
                     {paths:[...span.paths.slice(1),[1,2,3,4,5,NaN]]}]) {
    assert.ok(!validWiring({...rig.wiring, spans:[{...span,...row}]}));
  }
  assert.ok(!validWiring({...rig.wiring, spans:[span,span]}));
});

test('Electrical curves and worktop distances follow the CAD sweeps', {
  skip: !rig.wiring || !existsSync(wireChecks),
}, t => {
  const scene = new Scene(), panel = {}, check = {checked:true};
  const note = {classList:{toggle(_,on){note.tight=on;}}};
  const overlay = createCordOverlay(scene,panel,check,note);
  let worst = 0;
  for (const [[q,f,u,side], ref] of JSON.parse(readFileSync(wireChecks))) {
    const pose = {q,f,side,w:q+f+u}, frames = computeR8GroupMatrices(pose, rig);
    const runs = wiringPaths(pose, rig, frames);
    const map = new Map();
    let floor = Infinity;
    for (const r of runs) {
      const key = r.reserve===1.5 ? r.lane : r.name;
      const path = map.get(key) || [];
      if (path.length) assert.ok(path.at(-1).distanceTo(r.points[0]) < .15, 'joint discontinuity at '+r.name);
      path.push(...r.points);
      map.set(key, path);
    }
    assert.deepEqual([...map.keys()].sort(), Object.keys(ref).sort());
    for (const [key, points] of map) {
      const original = ref[key].map(p => new Vector3(...p));
      const d = Math.max(deviation(points, original),deviation(original,points));
      assert.ok(d < .25, key+' at '+JSON.stringify(pose)+' deviation '+d);
      worst = Math.max(worst,d);
      const width = runs.find(r=>r.name===key || r.lane===key).radius;
      for (const v of original) floor = Math.min(floor, v.z-width-rig.wiring.worktop);
    }
    const {gap, margin} = worktopClearance(runs, rig.wiring.worktop);
    assert.ok(Math.abs(floor-gap)<.25, JSON.stringify({pose,floor,gap,margin}));
    overlay.update(pose,rig,frames);
    overlay.display(false);
    assert.equal(note.tight, margin<.25);
    assert.equal(note.hidden,false);
    assert.ok(scene.children[0].visible && scene.children[0].count>100);
    overlay.display(true);
    assert.ok(note.hidden && !scene.children[0].visible);
  }
  assert.ok(note.tight, 'last test must catch the cable below the bench');
  t.diagnostic('Worst displayed wiring difference '+worst.toFixed(4)+' mm');
});

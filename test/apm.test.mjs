import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {readKinematics, apmSamples} from '../lib/kinematics.mjs';
import {computeR8GroupMatrices, crossedSample, computeYawMotor} from '../public/kinematics.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const record = join(root, 'checks/apm-matrices');

test('Motion table ignores samples from a previous revision and invalid bounds', () => {
  const stamp = 'a'.repeat(64);
  const data = {tier:'full', model:stamp, rows:[[0,180,0,0,44,[]],[0,180,30,0,33,[['Tool','s25']]]]};
  const grid = apmSamples(JSON.stringify(data), stamp);
  assert.equal(crossedSample(grid, {q:0,f:180,w:180,side:0}).excluded, false);
  assert.equal(crossedSample(grid, {q:0,f:180,w:210,side:0}).excluded, true);
  assert.equal(crossedSample(grid, {q:0,f:180,w:190,side:0}),null);
  assert.equal(apmSamples(JSON.stringify(data), 'b'.repeat(64)), null);
  data.rows[0][4] = null;
  assert.equal(apmSamples(JSON.stringify(data), stamp), null);
});

test('Each viewer frame follows the production crossed linkage through the whole run',
    {skip: !existsSync(record)}, async () => {
  const model = await readKinematics({kind:'dir',path:join(root,'R8/mesh')},root);
  assert.equal(model.foldLimit, 180);
  const {envelope,constants} = model;
  assert.equal(constants.crossed, true);
  let checked=0, blocked=0;
  const data = await readFile(record,'utf8');
  for (const line of data.trim().split('\n')) {
    const [q,f,pitch,side,base,...matrix] = line.split(/\s+/).map(Number);
    if (base) continue; // Viewer motion inputs are relative to the deck.
    const pose = {q,f,w:q+f+pitch,side};
    const frames = computeR8GroupMatrices(pose,constants);
    assert.equal(frames.length,17);
    for (const [g,frame] of frames.entries()) {
      const values = frame.clone().transpose().toArray();
      for (let i=0; i<12; i++) if (Math.abs(values[i] - matrix[g*12+i])>1e-6) {
        assert.fail('Pose diverged at '+JSON.stringify({pose,g,i}));
      }
    }
    assert.ok(Math.abs(computeYawMotor(pose,constants)+(pitch+side)*constants.wristRatio)<1e-8);
    const sample = crossedSample(envelope,pose);
    assert.ok(sample);
    if (sample.excluded) blocked++;
    checked++;
  }
  assert.ok(checked>90);
  if (checked>1000) assert.ok(blocked>0);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { renderEnvironment, renderScripts } from '../public/part-maker.js';

const EVIL = '"><img src=x>';
const env = (over = {}) => ({ env: { ok: false, version: null, reason: 'none found', timedOut: false, needsApproval: false, projectPython: null, ...over }, setup: null, parts: [] });

test('setup is offered only when build123d is missing, not when Python was slow', () => {
  assert.match(renderEnvironment(env()), /data-make="setup"/);
  assert.doesNotMatch(renderEnvironment(env({ timedOut: true })), /data-make="setup"/);
  assert.match(renderEnvironment(env({ timedOut: true })), /too slow/);
  assert.doesNotMatch(renderEnvironment(env({ ok: true, version: '0.15.0' })), /data-make/);
});

test('the project\'s own Python is shown word for word before it can be run', () => {
  const html = renderEnvironment(env({ needsApproval: true, projectPython: ['tools/py', EVIL] }));
  assert.match(html, /tools\/py &quot;&gt;&lt;img/);
  assert.match(html, /data-make="consent"/);
  assert.ok(!html.includes('<img'));
});

test('a build names the script it runs, waits for build123d, and shows why it failed', () => {
  const part = { name: 'tray', file: 'parts/tray_part.py', state: 'not built' };
  const ready = renderScripts({ ...env({ ok: true }), parts: [part] }, {});
  assert.match(ready, /Build: run parts\/tray_part\.py/);
  assert.doesNotMatch(ready, / disabled/);
  assert.match(renderScripts({ ...env(), parts: [part] }, {}), / disabled/);
  assert.match(renderScripts({ ...env({ ok: true }), parts: [part] }, { outputs: new Map([['tray', { ok: false, output: EVIL }]]) }), /failed[\s\S]*&lt;img/);
});

// The MCP tools for design review: what an agent can do, and that it cannot decide anything.
import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { MCP_TOOLS, createCadIdeClient, handleMcpMessage } from '../bin/cad-ide-mcp.mjs';
import { CHECKS, LIGHTER, card, lidStl, put, startProject } from './fixtures/design-server.mjs';

const NEW_TOOLS = [
  'get_flat_pattern', 'create_build123d_part', 'list_joint_cards', 'save_joint_card', 'get_joint_section', 'check_joint_card', 'get_design_checks',
  'start_trial', 'score_trial', 'get_review_packet', 'submit_findings', 'propose_check',
];
/** Routes that record a decision of the person, or run the project's own programs in a new way. */
const FORBIDDEN = /^\/api\/(design\/(cards\/(approve|withdraw)|checks\/lock|log|trials\/(accept|reject|build)|findings\/resolve|person)|build123d\/(setup|consent|build))/;

const callWith = (client) => async (name, args = {}) => {
  const { result } = await handleMcpMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, client);
  const { text } = result.content[0];
  if (result.isError) return { error: text };
  try { return JSON.parse(text); } catch { return text; }
};

test('no tool approves, withdraws, locks, repairs, accepts, rejects, sets up or consents', () => {
  const names = MCP_TOOLS.map((t) => t.name);
  for (const name of NEW_TOOLS) assert.ok(names.includes(name), name);
  for (const { name, inputSchema } of MCP_TOOLS) {
    assert.doesNotMatch(name, /approve|withdraw|lock|repair|accept|reject|resolve|dismiss|setup|consent|fetch|http|request_url/, name);
    assert.doesNotMatch(Object.keys(inputSchema.properties ?? {}).join(' '), /\b(url|path|route|endpoint|method|by|baseline|score)\b/, `${name} has no generic argument`);
  }
});

test('whatever an agent passes, no tool sends a request to a decision route', async (t) => {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push([req.method, new URL(req.url, 'http://x').pathname]);
    req.resume();
    const missing = /\/metrics|\/api\/(bom|dfm)/.test(req.url); // so that the fallbacks run too
    res.writeHead(missing ? 404 : 200, { 'Content-Type': 'application/json' });
    res.end('{"parts":[]}');
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  t.after(() => server.close());
  const call = callWith(createCadIdeClient(`http://127.0.0.1:${server.address().port}`));
  const evil = ['../design/cards/approve', '..', '../../design/checks/lock?x=', '%2e%2e/design/trials/accept', '..\\design\\log\\repair', '?x=1#/api/design/cards/approve'];
  for (const { name, inputSchema } of MCP_TOOLS) {
    for (const value of evil) {
      const args = Object.fromEntries(Object.entries(inputSchema.properties ?? {}).map(([key, s]) => [key, s.type === 'number' ? 1 : s.type === 'boolean' ? true : s.type === 'array' ? [value] : s.type === 'object' ? { id: value, x: 1, y: 1, z: 1 } : value]));
      await call(name, { ...args, action: 'approve', route: value, endpoint: value });
    }
  }
  assert.ok(seen.length > 100);
  assert.deepEqual(seen.filter(([, pathname]) => FORBIDDEN.test(decodeURIComponent(pathname))), []);
  for (const unknown of ['approve_card', 'lock_checks', 'accept_trial', 'reject_trial', 'repair_log', 'setup_build123d', 'call_api']) {
    assert.match((await call(unknown, { id: 'x' })).error, /Unknown tool/);
  }
});

test('an agent takes a change up to a score, and the decisions stay with the person', async (t) => {
  const p = await startProject(t);
  const call = callWith(createCadIdeClient(p.base));
  assert.match((await call('start_trial', LIGHTER)).error, /lock/i);
  assert.equal((await call('save_joint_card', { card: card({ title: 'Lid on the base' }) })).state, 'draft');
  assert.match((await call('save_joint_card', { card: { id: 'x' } })).error, /Invalid card/);
  p.commit(p.root, 'card');
  assert.deepEqual((await call('list_joint_cards')).cards.map((c) => c.state), ['draft']);
  assert.equal((await call('get_joint_section', { card: 'base-lid' })).a.loops.length, 1);
  assert.equal((await call('check_joint_card', { card: 'base-lid' })).holesStated, false);
  assert.equal((await call('get_design_checks')).lockState.state, 'none');

  // Arguments that name a decision are not passed on.
  await call('save_joint_card', { card: card({ title: 'Lid on the base' }), approve: true, state: 'approved', by: 'the boss' });
  assert.equal((await call('list_joint_cards')).cards[0].state, 'draft');

  await p.agree(); // the person
  const trial = await call('start_trial', { ...LIGHTER, baseline: { metrics: {} } });
  assert.equal(trial.status, 'open', JSON.stringify(trial));
  await put(trial.projectDir, { 'mesh/lid.stl': lidStl(4) });
  p.commit(trial.projectDir, 'thinner');
  const score = await call('score_trial', { id: trial.id });
  assert.deepEqual([score.accept, score.reasons], [true, []]);
  assert.equal((await p.get('/api/design/trials')).body.trials[0].status, 'open', 'scoring does not merge');

  const packet = await call('get_review_packet', { role: 'physics', trialId: trial.id });
  assert.equal(packet.results.length, CHECKS.length);
  assert.equal(packet.results[0].value, 17.28, 'measured in the trial');
  const [finding] = await call('submit_findings', { role: 'physics', trialId: trial.id, findings: [{ severity: 'warn', rule: 'stiffness', partIds: ['lid'], message: 'Flexes' }] });
  assert.equal(finding.status, 'open');
  assert.match((await call('propose_check', { findingId: finding.id, check: { ...CHECKS[0], id: 'flex' } })).error, /reproduced/);

  assert.deepEqual(await call('create_build123d_part', { name: 'tray', kind: 'plate', material: '5052-H32', thicknessMm: 2.286 }), { file: 'parts/tray_part.py' });
  assert.match((await call('create_build123d_part', { name: '../x', kind: 'plate', material: '5052-H32', thicknessMm: 2.286 })).error, /name/);
  const flat = await call('get_flat_pattern', { model: 'mesh', part: 'lid', unfold: true });
  assert.equal(flat.sheet, null);
  assert.match(flat.reason, /STEP/);
});

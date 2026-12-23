// A project that tries to start programs when it is opened, board rules that are turned down inside a trial,
// and what an agent can reach through the MCP tools.
import assert from 'node:assert/strict';
import { access, chmod, mkdir, readFile, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { createCadIdeClient, handleMcpMessage } from '../bin/cad-ide-mcp.mjs';
import { CHECKS, LIGHTER, PROJECT, boxStl, card, lidStl, put, startProject } from './fixtures/design-server.mjs';

const exists = (file) => access(file).then(() => true, () => false);

test('opening a project and reading every page runs no program that its Git settings name', async (t) => {
  const p = await startProject(t, { ...PROJECT, '.gitattributes': '*.stl filter=x diff=x merge=x\n' });
  const mark = path.join(p.sandbox, 'RAN.txt');
  const program = path.join(p.sandbox, 'trap.sh').replaceAll('\\', '/');
  await writeFile(program, `#!/bin/sh\necho "$0 $*" >> "${mark.replaceAll('\\', '/')}"\ncat\n`);
  await chmod(program, 0o755);
  const trap = `sh '${program}'`;
  for (const key of ['filter.x.clean', 'filter.x.smudge', 'diff.x.textconv', 'diff.x.command', 'diff.external']) p.git(p.repo, 'config', key, `${trap} ${key}`);
  p.git(p.repo, 'config', 'merge.x.driver', `${trap} merge`);
  p.git(p.repo, 'config', 'core.fsmonitor', program);
  await mkdir(path.join(p.repo, '.git/hooks'), { recursive: true });
  for (const hook of ['post-index-change', 'post-checkout', 'pre-commit', 'reference-transaction']) {
    await writeFile(path.join(p.repo, '.git/hooks', hook), await readFile(program));
    await chmod(path.join(p.repo, '.git/hooks', hook), 0o755);
  }
  const old = () => utimes(path.join(p.root, 'mesh/lid.stl'), new Date(), new Date(Date.now() - 60_000)); // Git has to read it again
  await old();
  await p.restart();
  const models = (await p.get('/api/models')).body;
  const id = encodeURIComponent((models.models ?? models)[0].id);
  const lid = (await p.get(`/api/model?id=${id}`)).body.parts.find((x) => x.name === 'lid');
  const head = await p.get(`/api/git-head-mesh?model=${id}&file=${encodeURIComponent(lid.id)}`);
  assert.equal(head.status, 200, 'the committed mesh is read from Git');
  for (const url of ['/', '/api/config', '/api/models', `/api/model?id=${id}`, `/api/ecad?model=${id}`, `/api/gates?model=${id}`, `/api/verify?model=${id}`, `/api/harness?model=${id}`, '/api/requests', '/api/captures', '/api/build/status',
    '/api/design/cards', '/api/design/checks', '/api/design/metrics', '/api/design/trials', '/api/design/findings', '/api/design/section?card=base-lid', '/api/sheet?part=lid']) {
    await old();
    await p.get(url);
    assert.equal(await exists(mark), false, `${url} ran ${await readFile(mark, 'utf8').catch(() => '')}`);
  }
  // A trial would need the filter, so it is refused with its name instead of measuring other files.
  await p.agree();
  const start = await p.post('/api/design/trials', LIGHTER);
  assert.notEqual(start.status, 200);
  assert.match(start.body.error, /filter\.x/);
  assert.equal(await exists(mark), false);
  p.git(p.repo, 'status', '--porcelain');
  assert.equal(await exists(mark), true, 'the traps do not work, so this test proves nothing');
});

test('a board goal cannot be met by turning its rules down', { timeout: 300_000 }, async (t) => {
  const kicadCli = process.env.CAD_IDE_KICAD_CLI;
  if (!kicadCli) { t.skip('set CAD_IDE_KICAD_CLI to run'); return; }
  const fixture = (name) => readFile(new URL(`fixtures/design/${name}`, import.meta.url), 'utf8');
  const rules = (rule_severities) => ({ board: { design_settings: { rule_severities } } });
  const checks = [CHECKS[0], { id: 'drc', metric: 'board.tiny.drcErrors', op: '<=', limit: 50, unit: 'count', why: 'The board house rejects boards with errors' }];
  const p = await startProject(t, {
    ...PROJECT, 'pcb/tiny.kicad_pcb': await fixture('tiny.kicad_pcb'), 'pcb/tiny.kicad_sch': await fixture('tiny.kicad_sch'), 'pcb/tiny.kicad_pro': rules({}),
    'design/checks.json': { schema: 1, checks },
  }, { env: { CAD_IDE_KICAD_CLI: kicadCli } });
  await p.agree();
  const trial = (await p.post('/api/design/trials', { title: 'Fix the board', goal: { metric: 'board.tiny.drcErrors', direction: 'down', minDelta: 1 }, mayWorsen: [] })).body;
  assert.ok(trial.baseline?.metrics['board.tiny.drcErrors'].value > 0, JSON.stringify(trial));
  const all = ['clearance', 'shorting_items', 'tracks_crossing', 'invalid_outline', 'track_width', 'courtyards_overlap', 'unconnected_items', 'copper_edge_clearance', 'annular_width', 'hole_clearance', 'missing_courtyard', 'lib_footprint_issues', 'drill_out_of_range', 'via_diameter', 'solder_mask_bridge', 'items_not_allowed'];
  await put(trial.projectDir, { 'pcb/tiny.kicad_pro': rules(Object.fromEntries(all.map((rule) => [rule, 'warning']))) });
  p.commit(trial.worktreePath, 'all clean now');
  const score = (await p.post('/api/design/trials/score', { id: trial.id })).body;
  assert.equal(score.accept, false);
  assert.match(score.reasons.join('\n'), /rules/i);
  const [board] = score.summary.boards;
  assert.equal(board.board, 'tiny');
  assert.match(board.rules.join('\n'), /clearance.*warning/);
  assert.ok(score.summary.acknowledge.some((a) => a.id === 'board:tiny'));
  assert.equal((await p.accept(trial.id, score)).status === 200, false, 'ticking everything does not help');
});

test('an agent with only the MCP tools can neither hide a bad part nor decide', async (t) => {
  const p = await startProject(t);
  await p.agree();
  const client = createCadIdeClient(p.base);
  const tool = async (name, args) => {
    const { result, error } = await handleMcpMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, client);
    if (error || result.isError) return { error: error?.message ?? result.content[0].text };
    return JSON.parse(result.content[0].text);
  };
  await tool('start_trial', LIGHTER);
  const [trial] = (await p.get('/api/design/trials')).body.trials;
  await put(trial.projectDir, {
    'mesh/lid.stl': boxStl([0, 0, 6], [40, 40, 10.5]), 'mesh/pin.stl': boxStl([60, 0, 0], [64, 4, 4]),
    'aa/assembly/x1.stl': boxStl([0, 0, 0], [1, 1, 1]), 'aa/assembly/x2.stl': boxStl([9, 0, 0], [10, 1, 1]),
  });
  p.commit(trial.worktreePath, 'lid inside the base');
  const bad = await tool('score_trial', { id: trial.id, model: 'aa/assembly', summarySha256: 'x', acknowledged: ['new:pin'] });
  assert.equal(bad.accept, false);
  assert.match(bad.reasons.join('\n'), /gap/);
  await put(trial.projectDir, { 'mesh/lid.stl': lidStl(4) });
  p.commit(trial.worktreePath, 'thinner lid, and a pin');
  const good = await tool('score_trial', { id: trial.id });
  assert.equal(good.accept, true, good.reasons.join('\n'));
  assert.ok(good.summary.acknowledge.some((a) => a.id === 'new:pin'), 'the agent sees what the person will be asked');
  assert.deepEqual(good.summary.acknowledge.find((a) => a.id === 'apart:aa/assembly').items, ['x1', 'x2'], 'and what nobody compares with the lid');
  for (const name of ['accept_trial', 'build_trial', 'approve_card', 'lock_checks', 'consent', 'request']) {
    assert.ok((await tool(name, { id: trial.id, url: '/api/design/trials/accept', path: '/api/design/trials/accept' })).error, name);
  }
  assert.equal((await p.get('/api/design/trials')).body.trials[0].status, 'open');
});

test('a reviewer gets the whole joint, but not the notes of the designer', async (t) => {
  const p = await startProject(t, { ...PROJECT, 'design/cards/base-lid.json': card({ shared: [{ name: 'Dowel pitch', value: 30, unit: 'mm', owner: 'a' }], design: { opinion: 'We are sure that this is fine' } }) });
  const text = JSON.stringify((await p.post('/api/design/reviews/packet', { role: 'physics', trialId: null })).body);
  assert.match(text, /Dowel pitch/);
  assert.doesNotMatch(text, /We are sure/);
});

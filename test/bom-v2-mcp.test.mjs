import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  checkBomCadParity,
  computeBomRollup,
  parseBomV2,
  parseRichBomCsv,
  readHardwareBom,
} from '../lib/bom.mjs';
import {
  MAX_ERRORS,
  createBuildRunner,
  detectExternalBuildProcess,
} from '../lib/build-runner.mjs';
import {
  MCP_TOOLS,
  createCadIdeClient,
  handleMcpMessage,
} from '../bin/cad-ide-mcp.mjs';

async function waitForCondition(fn, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for condition');
}

// ============================================================================
// 1. Robotics BOM v2 Tests
// ============================================================================

test('parseBomV2 flattens nested subassemblies and preserves all v2 metadata', () => {
  const bom = parseBomV2({
    title: 'Rover Arm v2',
    subassemblies: [
      {
        name: 'Chassis',
        lines: [
          {
            item: '2020 extrusion rail_len: 891 mm',
            qty: 2,
            category: 'structure',
            supplier: 'McMaster',
            sku: '47065T101',
            url: 'https://example.com/rail',
            unitPrice: 18.5,
            packQty: 1,
            leadTimeDays: 3,
            massG: 420,
            material: '6063-T5 Aluminum',
            process: 'cnc',
            dimensionsMm: [20, 20, 891],
            parts: ['RailL', 'RailR'],
            steps: ['Step1'],
            notes: 'Cut square',
            optional: false,
          },
          {
            item: 'M4x12 SHCS',
            qty: 12,
            category: 'fastener',
            unitPrice: 0.25,
            packQty: 25,
            leadTimeDays: 2,
            massG: 2.5,
            process: 'cots',
            parts: ['BoltM4'],
          },
        ],
        subassemblies: [
          {
            name: 'Wrist',
            items: [
              {
                item: 'Demo M actuator',
                qty: 1,
                category: 'actuator',
                unitPrice: 280,
                leadTimeDays: 14,
                massG: 485,
                process: 'cots',
                parts: ['WristMotor'],
              },
              {
                item: 'Wrist fairing',
                qty: 1,
                category: 'custom',
                process: 'fdm',
                material: 'PETG-CF',
                massG: 95,
                parts: ['WristFairing'],
              },
            ],
          },
        ],
      },
      {
        name: 'Spares',
        lines: [
          {
            item: 'Optional spare clip',
            qty: 2,
            category: 'custom',
            unitPrice: 99,
            leadTimeDays: 30,
            massG: 50,
            optional: true,
          },
        ],
      },
    ],
  });

  assert.equal(bom.schemaVersion, 2);
  assert.equal(bom.title, 'Rover Arm v2');
  assert.equal(bom.lines.length, 5);
  assert.equal(bom.lines[0].subassembly, 'Chassis');
  assert.equal(bom.lines[0].sku, '47065T101');
  assert.equal(bom.lines[0].note, 'Cut square');
  assert.equal(bom.lines[2].subassembly, 'Chassis/Wrist');
  assert.equal(bom.lines[4].optional, true);

  // Unit count = 1: M4x12 needs 12 -> packQty 25 -> order 25 * $0.25 = $6.25
  const r1 = computeBomRollup(bom.lines, { unitCount: 1 });
  assert.equal(r1.requiredItems, 4);
  assert.equal(r1.optionalItems, 1);
  assert.equal(r1.totalCost, 2 * 18.5 + 25 * 0.25 + 280); // 37 + 6.25 + 280 = 323.25
  assert.equal(r1.totalMassKg, (2 * 420 + 12 * 2.5 + 485 + 95) / 1000); // 1.45 kg
  assert.equal(r1.maxLeadTimeDays, 14);
  assert.equal(r1.missingPriceCount, 1); // Wrist fairing has no unitPrice
  assert.equal(r1.processCounts.cnc, 1);
  assert.equal(r1.processCounts.cots, 2);
  assert.equal(r1.processCounts.fdm, 1);
  assert.equal(r1.subassemblies.Chassis.cost, 43.25);
  assert.equal(r1.subassemblies['Chassis/Wrist'].cost, 280);
  assert.equal(r1.subassemblies['Chassis/Wrist'].massKg, 0.58);

  // Unit count = 2: M4x12 needs 24 -> still 1 pack of 25 -> $6.25!
  const r2 = computeBomRollup(bom.lines, { unitCount: 2 });
  assert.equal(r2.totalCost, 4 * 18.5 + 25 * 0.25 + 2 * 280); // 74 + 6.25 + 560 = 640.25
  assert.equal(r2.totalMassKg, 2.9);

  // Unit count = 3: M4x12 needs 36 -> 2 packs of 25 = 50 -> $12.50
  const r3 = computeBomRollup(bom.lines, { unitCount: 3 });
  assert.equal(r3.totalCost, 6 * 18.5 + 50 * 0.25 + 3 * 280); // 111 + 12.5 + 840 = 963.5
});

test('parseRichBomCsv parses extended columns, quoted fields, and part/step lists', () => {
  const csv = [
    'Subassembly,Category,Item,Qty,Supplier,SKU,Unit Price,Pack Qty,Lead Time Days,Mass g,Material,Process,Dimensions mm,Parts,Steps,Notes,Optional',
    'Arm,bearing,"6001-2RS, sealed",4,AST,6001-2RS,2.50,10,5,21,Steel,cots,12x28x8,BearingL;BearingR,Press;Retain,"Sealed, greased",No',
    'Arm,pcb,Motor driver PCB,1,JLCPCB,MD-01,45,1,7,18,FR4,pcb,50x40,DriverPCB,,Rev 2,false',
  ].join('\n');

  const rows = parseRichBomCsv(csv);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].subassembly, 'Arm');
  assert.equal(rows[0].category, 'bearing');
  assert.equal(rows[0].item, '6001-2RS, sealed');
  assert.equal(rows[0].qty, 4);
  assert.equal(rows[0].unitPrice, 2.5);
  assert.equal(rows[0].packQty, 10);
  assert.equal(rows[0].leadTimeDays, 5);
  assert.equal(rows[0].massG, 21);
  assert.deepEqual(rows[0].parts, ['BearingL', 'BearingR']);
  assert.deepEqual(rows[0].steps, ['Press', 'Retain']);
  assert.equal(rows[0].optional, false);
  assert.equal(rows[1].process, 'pcb');
});

test('checkBomCadParity detects missing CAD parts, stale BOM refs, and 891 vs 903 / B7 drift', () => {
  const bomRows = [
    {
      item: 'Side rail rail_len: 891 mm',
      qty: 2,
      parts: ['RailL', 'GhostPart'],
      notes: 'Extrusion length',
    },
    {
      item: 'B7 bracket',
      qty: 1,
      dimensionsMm: '80x34',
      parts: ['B7'],
      notes: '',
    },
  ];
  const cadParts = [
    { name: 'RailL', bbox: { min: [0, 0, 0], max: [903, 20, 20] } },
    { name: 'B7', bbox: { min: [0, 0, 0], max: [80.4, 55, 6] } },
    { name: 'UnlistedBrace', bbox: { min: [0, 0, 0], max: [40, 20, 5] } },
  ];
  const facts = {
    rail_len: 903,
    B7: '80.4x55',
  };

  const parity = checkBomCadParity(bomRows, cadParts, facts);
  assert.equal(parity.ok, false);
  assert.deepEqual(parity.missingFromBom, ['UnlistedBrace']);
  assert.deepEqual(parity.missingFromCad, [{ item: 'Side rail rail_len: 891 mm', part: 'GhostPart', subassembly: null }]);
  assert.ok(parity.drift.some((d) => d.kind === 'fact_value' && d.key === 'rail_len' && d.bomValue === 891 && d.cadValue === 903));
  assert.ok(parity.drift.some((d) => d.kind === 'fact_dimensions' && d.key === 'B7' && d.delta > 20));
  assert.ok(parity.drift.some((d) => d.kind === 'cad_bbox' && d.part === 'B7'));

  const clean = checkBomCadParity(
    [{ item: 'Rail rail_len: 903 mm', qty: 1, parts: ['RailL'], dimensionsMm: [903, 20, 20] }],
    [{ name: 'RailL', bbox: { min: [0, 0, 0], max: [903, 20, 20] } }],
    { rail_len: 903 },
  );
  assert.equal(clean.ok, true);
  assert.deepEqual(clean.summary, { missingFromBomCount: 0, missingFromCadCount: 0, driftCount: 0 });
});

test('readHardwareBom detects BOM.json v2 and rich bom_*.csv with rollup & parity while blocking symlinks', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cad-ide-bom-v2-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const folder = join(root, 'Bot');
  const mesh = join(folder, 'mesh');
  await mkdir(mesh, { recursive: true });
  const entry = { kind: 'dir', path: mesh };

  await writeFile(join(folder, 'facts.json'), JSON.stringify({ rail_len: 903 }));
  await writeFile(
    join(folder, 'BOM.json'),
    JSON.stringify({
      version: 2,
      lines: [
        {
          item: 'Rail rail_len: 891 mm',
          qty: 2,
          subassembly: 'Frame',
          unitPrice: 12,
          packQty: 4,
          massG: 100,
          process: 'cnc',
          parts: ['RailL'],
        },
      ],
    }),
  );

  const v2 = await readHardwareBom(entry, root, { cadParts: [{ name: 'RailL' }, { name: 'Orphan' }] });
  assert.equal(v2.schemaVersion, 2);
  assert.equal(v2.sourceFile, 'BOM.json');
  assert.equal(v2.rollup.totalCost, 48); // ceil(2/4)*4*12
  assert.equal(v2.rollup.totalMassKg, 0.2);
  assert.equal(v2.parity.ok, false);
  assert.deepEqual(v2.parity.missingFromBom, ['Orphan']);
  assert.equal(v2.parity.drift[0].key, 'rail_len');

  // Remove BOM.json and verify rich CSV detection
  await rm(join(folder, 'BOM.json'));
  await writeFile(
    join(folder, 'bom_robotics.csv'),
    'Item,Qty,Category,Unit Price,Process,Parts\nBracket,2,structure,15,cnc,Brk0\n',
  );
  const rich = await readHardwareBom(entry, root, { cadParts: ['Brk0'] });
  assert.equal(rich.schemaVersion, 2);
  assert.equal(rich.sourceFile, 'bom_robotics.csv');
  assert.equal(rich.rollup.totalCost, 30);
  assert.equal(rich.parity.ok, true);

  // Invalid BOM.json returns revision: 'error'
  await writeFile(join(mesh, 'BOM.json'), '{broken json');
  const invalid = await readHardwareBom(entry, root);
  assert.equal(invalid.revision, 'error');
  await rm(join(mesh, 'BOM.json'));

  // Symlink inside mesh/ must still be rejected (skip gracefully on Windows without symlink privilege)
  try {
    await symlink(join(folder, 'bom_robotics.csv'), join(mesh, 'BOM.json'));
  } catch (err) {
    if (err.code === 'EPERM' || err.code === 'EACCES') return;
    throw err;
  }
  const blocked = await readHardwareBom(entry, root);
  assert.equal(blocked.revision, 'error');
});

// ============================================================================
// 2. Build Runner Tests
// ============================================================================

test('build-runner preserves structured error events (capped at 50) in status & onChange', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cad-ide-br-err-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const emits = [];
  const runner = createBuildRunner({
    root,
    host: '127.0.0.1',
    throttleMs: 0,
    pollIntervalMs: 5000,
    projectConfig: {
      build: {
        command: [
          process.execPath,
          '-e',
          `
for (let i = 0; i < 60; i++) {
  console.error("RuntimeError: Step 'step_" + i + "' failed (exit 1): boom " + i);
}
process.exit(1);
`,
        ],
      },
    },
    onChange: (snap) => emits.push(snap),
  });
  t.after(() => runner.dispose());
  await runner.ready;

  assert.equal(runner.getStatus().triggerEnabled, true);
  assert.equal(runner.startBuild({ mode: 'fast' }).ok, true);
  await waitForCondition(() => !runner.getStatus().running);

  const st = runner.getStatus();
  assert.equal(st.last.ok, false);
  assert.equal(st.errors.length, MAX_ERRORS);
  assert.equal(st.errors[0].step, 'step_10');
  assert.equal(st.errors[st.errors.length - 1].step, 'step_59');
  assert.equal(st.errors[st.errors.length - 1].exitCode, 1);
  assert.equal(st.last.errors.length, MAX_ERRORS);
  assert.ok(emits.some((e) => Array.isArray(e.errors) && e.errors.length > 0));
});

test('build-runner runs custom projectConfig command and tolerates OCCT segfault after marker only when outputs refreshed', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cad-ide-br-occt-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  // 1. Cross-platform custom build command + marker + refreshed output + exit 139 -> ok: true with warning
  const okRunner = createBuildRunner({
    root,
    host: '127.0.0.1',
    pollIntervalMs: 5000,
    projectConfig: {
      build: {
        command: [
          process.execPath,
          '-e',
          "require('node:fs').writeFileSync('model.stl', 'updated-' + Date.now()); console.log('DONE'); process.exit(139);",
        ],
        allowSegfaultAfterMarker: 'DONE',
        expectedOutputs: ['model.stl'],
      },
    },
  });
  t.after(() => okRunner.dispose());
  await okRunner.ready;

  assert.equal(okRunner.startBuild({ mode: 'mesh-only' }).ok, true);
  await waitForCondition(() => !okRunner.getStatus().running);
  const okSt = okRunner.getStatus();
  assert.equal(okSt.last.ok, true);
  assert.deepEqual(okSt.last.warnings, ['Process exited with segfault after completion marker (OCCT teardown)']);

  // 2. Exit 139 WITH marker but NO refreshed output -> ok: false
  const staleRunner = createBuildRunner({
    root,
    host: '127.0.0.1',
    pollIntervalMs: 5000,
    projectConfig: {
      build: {
        command: [process.execPath, '-e', "console.log('DONE'); process.exit(139);"],
        allowSegfaultAfterMarker: 'DONE',
        expectedOutputs: ['model.stl'],
      },
    },
  });
  t.after(() => staleRunner.dispose());
  await staleRunner.ready;

  assert.equal(staleRunner.startBuild({ mode: 'mesh-only' }).ok, true);
  await waitForCondition(() => !staleRunner.getStatus().running);
  assert.equal(staleRunner.getStatus().last.ok, false);

  // 3. Cross-platform external build detection never crashes on win32/darwin
  assert.deepEqual(detectExternalBuildProcess(root, { platform: 'win32' }), { active: false, pid: null, mode: null });
  assert.deepEqual(detectExternalBuildProcess(root, { platform: 'darwin' }), { active: false, pid: null, mode: null });
});

// ============================================================================
// 3. MCP Server Tests
// ============================================================================

test('cad-ide-mcp handles initialize, tools/list, and tools/call against mocked HTTP server', async (t) => {
  const received = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const body = bodyText ? JSON.parse(bodyText) : null;
    received.push({ method: req.method, path: url.pathname, search: url.search, contentType: req.headers['content-type'], body });

    const json = (status, obj) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };

    if (req.method === 'GET' && url.pathname === '/api/health') {
      return json(200, { ok: true, name: 'cad-ide', pid: 999, uptimeSec: 12 });
    }
    if (req.method === 'GET' && url.pathname === '/api/model') {
      return json(200, {
        modelId: 'R8/mesh',
        label: 'R8',
        revision: 3,
        groups: [{ name: 'Arm', count: 2 }],
        parts: [{ id: 'A.stl', name: 'A', group: 'Arm' }, { id: 'B.stl', name: 'B', group: 'Arm' }],
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/verify') {
      return json(200, { interferences: 0, clearances: [] });
    }
    if (req.method === 'GET' && url.pathname === '/api/gates') {
      return json(200, { ok: true, gates: [{ name: 'home', passed: true }] });
    }
    if (req.method === 'POST' && url.pathname === '/api/gates/run') {
      return json(200, { ok: true, ran: body?.gates || ['all'] });
    }
    if (req.method === 'GET' && url.pathname === '/api/kinematics') {
      return json(200, { dof: 6, comMm: [10, 0, 120] });
    }
    if (req.method === 'GET' && url.pathname === '/api/requests') {
      return json(200, { requests: [{ id: 'req-1', status: 'open' }, { id: 'req-2', status: 'done' }] });
    }
    if (req.method === 'PATCH' && url.pathname === '/api/requests/req-1') {
      return json(200, { ok: true, id: 'req-1', status: body.status, note: body.note });
    }
    if (req.method === 'GET' && url.pathname === '/api/sketches') {
      return json(200, { sketches: [{ id: 'sk-1' }] });
    }
    if (req.method === 'GET' && url.pathname === '/api/export/urdf') {
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end('<robot name="r8"/>');
      return;
    }
    return json(404, { error: 'Not found' });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();
  const client = createCadIdeClient(`http://127.0.0.1:${port}`);

  // initialize
  const initRes = await handleMcpMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }, client);
  assert.equal(initRes.result.serverInfo.name, 'cad-ide-mcp');
  assert.ok(initRes.result.capabilities.tools);

  // notifications/initialized returns null
  assert.equal(await handleMcpMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, client), null);

  // ping
  assert.deepEqual((await handleMcpMessage({ jsonrpc: '2.0', id: 2, method: 'ping' }, client)).result, {});

  // tools/list contains all expected robotics tools
  const listRes = await handleMcpMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, client);
  const names = new Set(listRes.result.tools.map((tool) => tool.name));
  for (const expected of [
    'cad_review_snapshot', 'list_parts', 'get_part_metrics', 'get_verify_findings',
    'run_geometry_verify', 'run_gates', 'get_kinematics', 'set_pose', 'solve_ik',
    'export_urdf', 'export_mjcf', 'sync_studio_robot', 'get_bom', 'get_dfm',
    'get_harnesses', 'get_ecad_fit', 'list_sketches', 'get_sketch', 'list_requests',
    'update_request_status', 'trigger_build', 'get_build_status', 'capture_viewport',
  ]) {
    assert.ok(names.has(expected), `missing MCP tool: ${expected}`);
  }
  assert.equal(listRes.result.tools.length, MCP_TOOLS.length);

  // tools/call: cad_review_snapshot
  const snapRes = await handleMcpMessage({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'cad_review_snapshot', arguments: { model: 'R8/mesh' } },
  }, client);
  assert.equal(snapRes.result.isError, undefined);
  const snap = JSON.parse(snapRes.result.content[0].text);
  assert.equal(snap.health.name, 'cad-ide');
  assert.equal(snap.model.partCount, 2);
  assert.equal(snap.verify.interferences, 0);
  assert.equal(snap.gates.ok, true);
  assert.equal(snap.kinematics.dof, 6);
  assert.equal(snap.openRequests.length, 1);
  assert.equal(snap.openRequests[0].id, 'req-1');
  assert.equal(snap.sketches.sketches.length, 1);

  // tools/call: run_gates
  const gatesRes = await handleMcpMessage({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'run_gates', arguments: { model: 'R8/mesh', gates: ['home', 'clearance'] } },
  }, client);
  assert.deepEqual(JSON.parse(gatesRes.result.content[0].text), { ok: true, ran: ['home', 'clearance'] });

  // tools/call: export_urdf
  const urdfRes = await handleMcpMessage({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'export_urdf', arguments: { model: 'R8/mesh' } },
  }, client);
  assert.equal(urdfRes.result.content[0].text, '<robot name="r8"/>');

  // tools/call: update_request_status
  const updRes = await handleMcpMessage({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'update_request_status', arguments: { id: 'req-1', status: 'resolved', note: 'Fixed' } },
  }, client);
  assert.deepEqual(JSON.parse(updRes.result.content[0].text), { ok: true, id: 'req-1', status: 'resolved', note: 'Fixed' });
  const patchReq = received.find((r) => r.method === 'PATCH' && r.path === '/api/requests/req-1');
  assert.equal(patchReq.contentType, 'application/json');

  // unknown method & unknown tool
  const badMethod = await handleMcpMessage({ jsonrpc: '2.0', id: 8, method: 'nope' }, client);
  assert.equal(badMethod.error.code, -32601);
  const badTool = await handleMcpMessage({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'no_such_tool' } }, client);
  assert.equal(badTool.result.isError, true);
});

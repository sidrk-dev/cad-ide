#!/usr/bin/env node
/**
 * cad-ide-mcp — Zero-dependency MCP Server (JSON-RPC 2.0 over stdio)
 * exposing CAD IDE inspection, verification, kinematics, BOM, DFM,
 * harness, ECAD-fit, sketch, request, build, and viewport tools.
 *
 * Usage:
 *   node bin/cad-ide-mcp.mjs [--url http://127.0.0.1:4173] [--port 4173] [--root <dir>] [--autostart]
 */
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CLI_PATH = path.join(__dirname, 'cad-ide.mjs');
const PROTOCOL_VERSION = '2024-11-05';

export const MCP_TOOLS = Object.freeze([
  {
    name: 'cad_review_snapshot',
    description: 'Bundled 1-call review summary: server health, model parts, verify findings, gates, kinematics/CoM, open requests, and sketches.',
    inputSchema: {
      type: 'object',
      properties: { model: { type: 'string', description: 'Optional model ID' } },
    },
  },
  {
    name: 'list_parts',
    description: 'List CAD parts and groups for the active or specified model.',
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'string' },
        group: { type: 'string' },
        search: { type: 'string' },
        limit: { type: 'number' },
      },
    },
  },
  {
    name: 'get_part_metrics',
    description: 'Return geometry metrics, bounding box, material, and verification notes for a single part.',
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'string' },
        part: { type: 'string' },
      },
      required: ['part'],
    },
  },
  {
    name: 'get_verify_findings',
    description: 'Fetch verification findings (interferences, contacts, clearances, joints, fit checks).',
    inputSchema: {
      type: 'object',
      properties: { model: { type: 'string' } },
    },
  },
  {
    name: 'run_geometry_verify',
    description: 'Trigger or refresh geometry verification checks for a model.',
    inputSchema: {
      type: 'object',
      properties: { model: { type: 'string' } },
    },
  },
  {
    name: 'run_gates',
    description: 'Run engineering design gates and return pass/fail status with details.',
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'string' },
        gates: { type: 'array', items: { type: 'string' } },
        poses: {
          type: 'array',
          items: { type: 'object' },
          description: 'Joint poses to sweep, each { jointId: rad or mm }. G3 is skipped for a robot without them.',
        },
      },
    },
  },
  {
    name: 'get_kinematics',
    description: 'Fetch kinematic tree, joints, envelope, and center-of-mass metadata.',
    inputSchema: {
      type: 'object',
      properties: { model: { type: 'string' } },
    },
  },
  {
    name: 'set_pose',
    description: 'Apply joint angles/positions to preview a kinematic pose.',
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'string' },
        joints: { type: 'object' },
      },
      required: ['joints'],
    },
  },
  {
    name: 'solve_ik',
    description: 'Solve inverse kinematics for a target end-effector pose.',
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'string' },
        target: {
          type: 'object',
          description: 'Target position in mm; add rpyRad to also solve the orientation.',
          properties: {
            x: { type: 'number' },
            y: { type: 'number' },
            z: { type: 'number' },
            rpyRad: { type: 'array', items: { type: 'number' } },
          },
          required: ['x', 'y', 'z'],
        },
        frame: { type: 'string', description: 'Link or end effector to move.' },
      },
      required: ['target', 'frame'],
    },
  },
  {
    name: 'export_urdf',
    description: 'Export robot description in URDF format.',
    inputSchema: {
      type: 'object',
      properties: { model: { type: 'string' } },
    },
  },
  {
    name: 'export_mjcf',
    description: 'Export robot description in MuJoCo MJCF format.',
    inputSchema: {
      type: 'object',
      properties: { model: { type: 'string' } },
    },
  },
  {
    name: 'sync_studio_robot',
    description: 'Export the robot model as a studio robot.json file, or import one when "data" is given.',
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'string' },
        data: { type: 'object', description: 'A studio robot.json object to import.' },
      },
    },
  },
  {
    name: 'get_bom',
    description: 'Fetch Bill of Materials (v1 or v2 with roll-up, subassemblies, and parity checks).',
    inputSchema: {
      type: 'object',
      properties: { model: { type: 'string' } },
    },
  },
  {
    name: 'get_dfm',
    description: 'Fetch DFM / printability analysis for the active model.',
    inputSchema: {
      type: 'object',
      properties: { model: { type: 'string' } },
    },
  },
  {
    name: 'get_harnesses',
    description: 'Fetch wire harness definitions, routing lengths, and clearance checks.',
    inputSchema: {
      type: 'object',
      properties: { model: { type: 'string' } },
    },
  },
  {
    name: 'get_ecad_fit',
    description: 'Fetch ECAD/PCB mechanical fit and keep-out clearance checks.',
    inputSchema: {
      type: 'object',
      properties: { model: { type: 'string' } },
    },
  },
  {
    name: 'list_sketches',
    description: 'List saved Part Studio agent hand-off sketches.',
    inputSchema: {
      type: 'object',
      properties: { model: { type: 'string' } },
    },
  },
  {
    name: 'get_sketch',
    description: 'Retrieve a saved sketch JSON/metadata by ID.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
    },
  },
  {
    name: 'list_requests',
    description: 'List design change requests associated with a model.',
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'string' },
        status: { type: 'string' },
      },
    },
  },
  {
    name: 'update_request_status',
    description: 'Update the status (and optional note) of a design change request.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        status: { type: 'string' },
        note: { type: 'string' },
      },
      required: ['id', 'status'],
    },
  },
  {
    name: 'trigger_build',
    description: 'Trigger a CAD rebuild (mesh-only, fast, or parts).',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['mesh-only', 'fast', 'parts'] },
        parts: { type: 'array', items: { type: 'string' } },
        modelId: { type: 'string' },
      },
      required: ['mode'],
    },
  },
  {
    name: 'get_build_status',
    description: 'Get live build runner status, steps, errors, warnings, and last result.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'capture_viewport',
    description: 'Capture a screenshot of the active CAD IDE viewport.',
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'string' },
        view: { type: 'string' },
        width: { type: 'number' },
        height: { type: 'number' },
        format: { type: 'string' },
      },
    },
  },
  // Design review. Approving a card, locking checks, building a trial and accepting or rejecting it are the
  // person's decisions, made in the app. There is deliberately no tool for them, nor one that calls a given URL.
  {
    name: 'get_flat_pattern',
    description: 'Flat pattern of a sheet-metal part with bend lines and shop findings. With unfold: true, unfolds the STEP file of the part when there is no flat pattern yet; this can take minutes.',
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'string' },
        part: { type: 'string', description: 'Part name or file' },
        unfold: { type: 'boolean' },
        solid: { type: 'number', description: 'Which solid of a STEP file with several, from the list in the answer, counted from 1' },
        trial: { type: 'string', description: 'Trial id, to look at the part in that trial' },
      },
      required: ['part'],
    },
  },
  {
    name: 'create_build123d_part',
    description: 'Write a new build123d script parts/<name>_part.py with bend data from the shop table. The person builds it in the app.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        kind: { type: 'string', enum: ['plate', 'bracket', 'channel'] },
        material: { type: 'string', description: 'As in the shop table, for example 5052-H32' },
        thicknessMm: { type: 'number' },
      },
      required: ['name', 'kind', 'material', 'thicknessMm'],
    },
  },
  {
    name: 'list_joint_cards',
    description: 'Joint cards with their approval state, the part pairs they cover, parts missing from the model, and connector pairs that could be mated wrongly.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'save_joint_card',
    description: 'Write design/cards/<id>.json. A saved card needs the approval of the person, also after an edit. Unknown fields are refused; free notes go in "design". Format: docs/design-review-for-agents.md.',
    inputSchema: { type: 'object', properties: { card: { type: 'object' } }, required: ['card'] },
  },
  {
    name: 'get_joint_section',
    description: 'Cross-section of both real parts of a card, as loops of [x, y] in mm.',
    inputSchema: {
      type: 'object',
      properties: { card: { type: 'string', description: 'Card id' }, pair: { type: 'number', description: 'Which pair of the card, from 0' } },
      required: ['card'],
    },
  },
  {
    name: 'check_joint_card',
    description: 'Compare a mechanical card with the solids: do the holes line up, does the screw pass, has its head room, and do fits and shared dimensions have the values on the card. Each row has the card value, the model value and pass, fail, warn, planned or open.',
    inputSchema: { type: 'object', properties: { card: { type: 'string', description: 'Card id' } }, required: ['card'] },
  },
  {
    name: 'get_design_checks',
    description: 'Locked checks with measured results, the proposals in design/checks.json, and the state of the lock. Set metrics to list every metric that can be measured.',
    inputSchema: { type: 'object', properties: { metrics: { type: 'boolean' } } },
  },
  {
    name: 'start_trial',
    description: 'Start one change with one goal on its own branch and folder. The app measures the starting values. Commit your work there, then call score_trial.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        goal: {
          type: 'object',
          properties: {
            metric: { type: 'string' },
            direction: { type: 'string', enum: ['down', 'up', 'exists'], description: '"exists" is for a new part: metric is its mass, such as "bracket.massG", and all its locked checks must pass' },
            minDelta: { type: 'number', description: 'Needed for "down" and "up"' },
          },
          required: ['metric', 'direction'],
        },
        mayWorsen: { type: 'array', items: { type: 'string' }, description: 'Metrics that may get worse within their limits' },
      },
      required: ['title', 'goal'],
    },
  },
  {
    name: 'score_trial',
    description: 'Measure the last commit of a trial, not its folder, and judge it by the locked checks. The answer has a summary of every file that differs; the person must agree to each entry of its acknowledge list, the riskiest first. needsBuild means that the person has to press Build in trial first. The person then accepts or rejects.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  },
  {
    name: 'get_review_packet',
    description: 'Everything a fresh reviewer needs: instructions, brief, files and results, without the history.',
    inputSchema: {
      type: 'object',
      properties: { role: { type: 'string', enum: ['manufacturing', 'physics'] }, trialId: { type: 'string' } },
      required: ['role'],
    },
  },
  {
    name: 'submit_findings',
    description: 'Hand in review findings. Each names the parts, the rule, what was measured and the limit. They stay open until the person decides.',
    inputSchema: {
      type: 'object',
      properties: {
        role: { type: 'string', enum: ['manufacturing', 'physics'] },
        trialId: { type: 'string' },
        findings: { type: 'array', items: { type: 'object' } },
      },
      required: ['role', 'findings'],
    },
  },
  {
    name: 'propose_check',
    description: 'Add a new check to design/checks.json for a finding that was reproduced. It counts only after the person locks it.',
    inputSchema: {
      type: 'object',
      properties: { findingId: { type: 'string' }, check: { type: 'object' } },
      required: ['findingId', 'check'],
    },
  },
]);

const SLOW_MS = 12 * 60_000; // measuring a large model, or unfolding a STEP file

function qs(params) {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) {
    if (v !== undefined && v !== null && v !== '') sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : '';
}

export function createCadIdeClient(baseUrl = 'http://127.0.0.1:4173', { timeoutMs = 15000 } = {}) {
  const base = String(baseUrl).replace(/\/+$/, '');

  async function request(method, pathname, body = undefined, ms = timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms);
    try {
      const headers = { Accept: 'application/json, text/plain, application/xml, */*' };
      const init = { method, headers, signal: ctrl.signal };
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
      const res = await fetch(`${base}${pathname}`, init);
      const text = await res.text();
      let data;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = text;
      }
      if (!res.ok) {
        const msg = (data && typeof data === 'object' && data.error) ? data.error : `HTTP ${res.status} on ${method} ${pathname}`;
        const err = new Error(msg);
        err.status = res.status;
        err.data = data;
        throw err;
      }
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    baseUrl: base,
    get: (p, ms) => request('GET', p, undefined, ms),
    post: (p, body = {}, ms) => request('POST', p, body, ms),
    patch: (p, body = {}) => request('PATCH', p, body),
  };
}

async function safeGet(client, p) {
  try {
    return await client.get(p);
  } catch (err) {
    if (err?.status === 404 || err?.status === 405) return null;
    throw err;
  }
}

async function dispatchTool(name, args, client) {
  const model = args?.model || args?.modelId || undefined;
  switch (name) {
    case 'cad_review_snapshot': {
      const [health, modelData, verify, gates, kinematics, requests, sketches] = await Promise.allSettled([
        client.get('/api/health'),
        client.get(`/api/model${qs({ id: model })}`),
        safeGet(client, `/api/verify${qs({ model })}`),
        safeGet(client, `/api/gates${qs({ model })}`),
        safeGet(client, `/api/robot-kinematics${qs({ model })}`).then((r) => r ?? safeGet(client, `/api/kinematics${qs({ model })}`)),
        safeGet(client, `/api/requests${qs({ model })}`),
        safeGet(client, `/api/sketches${qs({ model })}`),
      ]);
      const val = (r) => (r.status === 'fulfilled' ? r.value : { error: r.reason?.message || String(r.reason) });
      const m = val(modelData);
      const reqList = val(requests);
      const openRequests = Array.isArray(reqList?.requests)
        ? reqList.requests.filter((r) => !/^(done|closed|resolved)$/i.test(r?.status || ''))
        : (Array.isArray(reqList) ? reqList.filter((r) => !/^(done|closed|resolved)$/i.test(r?.status || '')) : reqList);
      return {
        health: val(health),
        model: m && typeof m === 'object' && !m.error
          ? {
              modelId: m.modelId,
              label: m.label,
              revision: m.revision,
              partCount: Array.isArray(m.parts) ? m.parts.length : (m.partCount ?? 0),
              groups: m.groups || [],
            }
          : m,
        verify: val(verify),
        gates: val(gates),
        kinematics: val(kinematics),
        openRequests,
        sketches: val(sketches),
      };
    }

    case 'list_parts': {
      const data = await client.get(`/api/model${qs({ id: model })}`);
      let parts = Array.isArray(data?.parts) ? data.parts : [];
      if (args?.group) {
        const g = String(args.group).toLowerCase();
        parts = parts.filter((p) => String(p.group || '').toLowerCase() === g);
      }
      if (args?.search) {
        const q = String(args.search).toLowerCase();
        parts = parts.filter((p) => `${p.name || ''} ${p.group || ''} ${p.source || ''}`.toLowerCase().includes(q));
      }
      const total = parts.length;
      if (Number.isFinite(args?.limit) && args.limit > 0) parts = parts.slice(0, Math.floor(args.limit));
      return { modelId: data?.modelId, totalParts: total, groups: data?.groups || [], parts };
    }

    case 'get_part_metrics': {
      if (!args?.part) throw new Error('part is required');
      const direct = await safeGet(client, `/api/parts/${encodeURIComponent(args.part)}/metrics${qs({ model })}`);
      if (direct !== null) return direct;
      const data = await client.get(`/api/model${qs({ id: model })}`);
      const part = (data?.parts || []).find((p) => p.name === args.part || p.id === args.part);
      if (!part) throw new Error(`Part not found: ${args.part}`);
      return { modelId: data?.modelId, part };
    }

    case 'get_verify_findings':
      return await client.get(`/api/verify${qs({ model })}`);

    case 'run_geometry_verify':
      try {
        return await client.post('/api/verify/run', { model });
      } catch (err) {
        if (err?.status === 404 || err?.status === 405) return await client.get(`/api/verify${qs({ model })}`);
        throw err;
      }

    case 'run_gates':
      try {
        return await client.post('/api/gates/run', { model, gates: args?.gates, poses: args?.poses });
      } catch (err) {
        if (err?.status === 404 || err?.status === 405) return await client.get(`/api/gates${qs({ model })}`);
        throw err;
      }

    case 'get_kinematics': {
      const robotKin = await safeGet(client, `/api/robot-kinematics${qs({ model })}`);
      if (robotKin !== null) return robotKin;
      return await client.get(`/api/kinematics${qs({ model })}`);
    }

    case 'set_pose':
      return await client.post('/api/robot-kinematics/evaluate', { model, pose: args?.joints || args?.pose || {} });

    case 'solve_ik': {
      const target = args?.target;
      return await client.post('/api/robot-kinematics/ik', {
        model,
        pose: args?.pose || {},
        targetLink: args?.frame || args?.targetLink,
        targetPosMm: target && !Array.isArray(target) ? [target.x, target.y, target.z] : (target || args?.targetPosMm),
        targetRpyRad: target?.rpyRad || args?.targetRpyRad,
      });
    }

    case 'export_urdf':
      try {
        return await client.get(`/api/export/urdf${qs({ model })}`);
      } catch (err) {
        if (err?.status === 404 || err?.status === 405) return await client.get(`/api/kinematics/urdf${qs({ model })}`);
        throw err;
      }

    case 'export_mjcf':
      try {
        return await client.get(`/api/export/mjcf${qs({ model })}`);
      } catch (err) {
        if (err?.status === 404 || err?.status === 405) return await client.get(`/api/kinematics/mjcf${qs({ model })}`);
        throw err;
      }

    case 'sync_studio_robot':
      if (args?.data) return await client.post('/api/import/studio-robot', { model, data: args.data });
      return await client.get(`/api/export/studio-robot${qs({ model })}`);

    case 'get_bom': {
      const direct = await safeGet(client, `/api/bom${qs({ model })}`);
      if (direct !== null) return direct;
      const data = await client.get(`/api/model${qs({ id: model })}`);
      return data?.bom ?? null;
    }

    case 'get_dfm': {
      const direct = await safeGet(client, `/api/dfm${qs({ model })}`);
      if (direct !== null) return direct;
      return await client.get(`/api/printability${qs({ model })}`);
    }

    case 'get_harnesses':
      return await client.get(`/api/harness${qs({ model })}`);

    case 'get_ecad_fit':
      return await client.get(`/api/ecad${qs({ model })}`);

    case 'list_sketches':
      return await client.get(`/api/sketches${qs({ model })}`);

    case 'get_sketch':
      if (!args?.id) throw new Error('id is required');
      return await client.get(`/api/sketches/${encodeURIComponent(args.id)}`);

    case 'list_requests':
      return await client.get(`/api/requests${qs({ model, status: args?.status })}`);

    case 'update_request_status': {
      if (!args?.id || !args?.status) throw new Error('id and status are required');
      const payload = { status: args.status, note: args.note };
      try {
        return await client.patch(`/api/requests/${encodeURIComponent(args.id)}`, payload);
      } catch (err) {
        if (err?.status === 405) return await client.post(`/api/requests/${encodeURIComponent(args.id)}`, payload);
        throw err;
      }
    }

    case 'trigger_build':
      return await client.post('/api/build', {
        mode: args?.mode,
        parts: args?.parts,
        modelId: args?.modelId || model,
      });

    case 'get_build_status':
      return await client.get('/api/build/status');

    case 'capture_viewport':
      return await client.post('/api/capture', {
        model,
        requestBrowser: !args?.pngBase64,
        name: args?.view || args?.name || 'mcp-capture',
        pngBase64: args?.pngBase64,
      });

    case 'get_flat_pattern': {
      const { part, solid, trial } = args ?? {};
      const found = await client.get(`/api/sheet${qs({ model, part, solid, trial })}`, SLOW_MS);
      if (args?.unfold !== true || !found?.canUnfold) return found;
      return await client.post('/api/sheet/unfold', { model, part, solid, trial }, SLOW_MS);
    }

    case 'create_build123d_part': {
      const { name: partName, kind, material, thicknessMm } = args ?? {};
      return await client.post('/api/build123d/parts', { name: partName, kind, material, thicknessMm });
    }

    case 'list_joint_cards':
      return await client.get('/api/design/cards', SLOW_MS);

    case 'save_joint_card':
      return await client.post('/api/design/cards', { card: args?.card });

    case 'get_joint_section':
      return await client.get(`/api/design/section${qs({ card: args?.card, pair: args?.pair })}`, SLOW_MS);

    case 'check_joint_card':
      return await client.get(`/api/design/joint${qs({ card: args?.card })}`, SLOW_MS);

    case 'get_design_checks': {
      const checks = await client.get('/api/design/checks', SLOW_MS);
      return args?.metrics === true ? { ...checks, ...(await client.get('/api/design/metrics', SLOW_MS)) } : checks;
    }

    case 'start_trial':
      return await client.post('/api/design/trials', { title: args?.title, goal: args?.goal, mayWorsen: args?.mayWorsen ?? [] }, SLOW_MS);

    case 'score_trial':
      return await client.post('/api/design/trials/score', { id: args?.id }, SLOW_MS);

    case 'get_review_packet':
      return await client.post('/api/design/reviews/packet', { role: args?.role, trialId: args?.trialId ?? null }, SLOW_MS);

    case 'submit_findings':
      return await client.post('/api/design/findings', { role: args?.role, trialId: args?.trialId ?? null, findings: args?.findings });

    case 'propose_check':
      return await client.post('/api/design/findings/propose-check', { id: args?.findingId, check: args?.check });

    default:
      return null;
  }
}

export async function handleMcpMessage(msg, client) {
  if (!msg || typeof msg !== 'object') {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  }
  const { id, method, params } = msg;

  // Notifications have no id and expect no reply
  if (method === 'notifications/initialized' || method === 'initialized' || (id === undefined && typeof method === 'string' && method.startsWith('notifications/'))) {
    return null;
  }

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'cad-ide-mcp', version: '1.0.0' },
      },
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
  }

  if (method === 'tools/call') {
    const toolName = params?.name;
    const args = params?.arguments || {};
    if (!toolName || !MCP_TOOLS.some((t) => t.name === toolName)) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: `Unknown tool: ${String(toolName ?? '')}` }],
          isError: true,
        },
      };
    }
    try {
      const result = await dispatchTool(toolName, args, client);
      const text = typeof result === 'string' ? result : JSON.stringify(result, null, 2);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text }],
        },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: err?.message || String(err) }],
          isError: true,
        },
      };
    }
  }

  return {
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code: -32601, message: `Method not found: ${String(method ?? '')}` },
  };
}

function parseCliArgs(argv) {
  const opts = {
    url: process.env.CAD_IDE_URL || 'http://127.0.0.1:4173',
    port: null,
    root: null,
    autostart: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--url' && argv[i + 1]) opts.url = argv[++i];
    else if ((a === '--port' || a === '-p') && argv[i + 1]) opts.port = Number(argv[++i]);
    else if ((a === '--root' || a === '-r') && argv[i + 1]) opts.root = path.resolve(argv[++i]);
    else if (a === '--autostart') opts.autostart = true;
  }
  if (Number.isFinite(opts.port) && opts.port > 0) {
    const u = new URL(opts.url);
    u.port = String(opts.port);
    opts.url = u.origin;
  }
  return opts;
}

async function ensureServer(opts, client) {
  try {
    await client.get('/api/health');
    return;
  } catch {
    if (!opts.autostart) return;
  }
  const u = new URL(opts.url);
  const args = [CLI_PATH, 'start', '--port', u.port || '4173'];
  if (opts.root) args.push('--root', opts.root);
  await new Promise((resolve) => {
    const child = spawn(process.execPath, args, { stdio: 'ignore' });
    child.on('exit', () => resolve());
    child.on('error', () => resolve());
  });
}

async function startStdioServer() {
  const opts = parseCliArgs(process.argv);
  const client = createCadIdeClient(opts.url);
  await ensureServer(opts, client);

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
      return;
    }
    const reply = await handleMcpMessage(msg, client);
    if (reply !== null) {
      process.stdout.write(`${JSON.stringify(reply)}\n`);
    }
  });
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  startStdioServer().catch((err) => {
    process.stderr.write(`[cad-ide-mcp] fatal: ${err?.message || err}\n`);
    process.exit(1);
  });
}

// HTTP routes for design review, flat patterns and build123d parts.
//
// The server's own checks (Host, Origin and JSON content type) run before these. Routes marked PERSON
// record a decision or run the project's programs: the app calls them from a click, and the MCP server
// has no tool that can reach them. Another program on this computer still could.
import { readFile } from 'node:fs/promises';
import { PART_KINDS, createPart } from '../b123d-template.mjs';
import { loadShop } from '../sheet-rules.mjs';

const STATUS = {
  NOT_FOUND: 404,
  CARD_CHANGED: 409, CHECKS_CHANGED: 409, LOG_CHANGED: 409, COMMAND_CHANGED: 409, TRIAL_REFUSED: 409, NOT_SCORED: 409,
  BUSY: 409, ELOG_BROKEN: 409, ELOCK_TAMPERED: 409, BAD_APPROVALS: 409, BROKEN_RECORD: 409, NO_BUILD123D: 409, NOT_ACKNOWLEDGED: 409, SLOW_PYTHON: 409,
  CANNOT_UNFOLD: 409, UNFOLD_FAILED: 409,
  GIT_FAILED: 500, GIT_UNAVAILABLE: 500, RECORD_FAILED: 500,
};

/** Modules throw plain errors for bad input; a bug or a disk fault must not look like one. */
function statusOf(err) {
  if (Object.hasOwn(STATUS, err.code ?? '')) return STATUS[err.code];
  if (err.syscall || err instanceof TypeError || err instanceof ReferenceError || err instanceof RangeError) return 500;
  return 400;
}

const bad = (message) => Object.assign(new Error(message), { code: 'BAD_REQUEST' });
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function textOf(body, key) {
  if (typeof body[key] !== 'string' || !body[key].trim()) throw bad(`${key} is required`);
  return body[key];
}

export function createDesignRoutes({ root, service, sheets, b123d, partOf, sendJson, readBodyJson, onChange }) {
  async function findSheetPart(query) {
    const { model = '', part, trial = null } = query;
    if (typeof part !== 'string' || !part) throw bad('part is required');
    if (typeof model !== 'string') throw bad('model must be a string');
    const dir = await service.trialSource(trial);
    const found = trial ? await service.findPart(dir, part, model) : await partOf(model, part);
    if (!found) throw Object.assign(new Error(`Part "${part}" not found`), { code: 'NOT_FOUND' });
    return { dir, part: found };
  }
  const solidOf = (value) => {
    if (value === undefined || value === null || value === '') return null;
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1) throw bad('solid must be a whole number, counted from 1');
    return n;
  };

  function shopMaterials() {
    const byName = new Map();
    for (const row of loadShop(root).rows) {
      if (!byName.has(row.material)) byName.set(row.material, []);
      byName.get(row.material).push(Number((row.thicknessIn * 25.4).toFixed(3)));
    }
    return [...byName].map(([material, thicknessesMm]) => ({ material, thicknessesMm: thicknessesMm.sort((a, b) => a - b) }));
  }

  // path -> { GET(query), POST(body), PERSON(body) }. `changes: false` marks a POST that writes nothing.
  const routes = {
    '/api/design/cards': {
      GET: () => service.cards(),
      POST: (body) => {
        if (!isObject(body.card)) throw bad('card is required');
        return service.saveCard(body.card);
      },
    },
    '/api/design/cards/approve': { PERSON: (body) => service.approve(textOf(body, 'id'), textOf(body, 'expectedHash')) },
    '/api/design/cards/withdraw': { PERSON: (body) => service.withdraw(textOf(body, 'id')) },
    '/api/design/section': {
      GET: ({ card, pair = '0' }) => {
        if (!card) throw bad('card is required');
        if (!/^\d{1,4}$/.test(pair)) throw bad('pair must be a whole number, counted from 0');
        return service.section(card, Number(pair));
      },
    },
    '/api/design/joint': {
      GET: ({ card }) => {
        if (!card) throw bad('card is required');
        return service.jointCheck(card);
      },
    },
    '/api/design/person': { GET: () => service.person(), PERSON: (body) => { if (typeof body.name !== 'string') throw bad('name is required'); return service.setPerson(body.name); } },
    '/api/design/checks': { GET: () => service.checks() },
    '/api/design/checks/lock': { PERSON: (body) => service.lock(textOf(body, 'expectSha256')) },
    '/api/design/log/repair': { PERSON: (body) => service.repair(textOf(body, 'sha256')) },
    '/api/design/metrics': { GET: () => service.metrics() },
    '/api/design/trials': { GET: () => service.trials(), POST: (body) => service.startTrial(body) },
    '/api/design/trials/picture': {
      GET: ({ id, part }) => {
        if (!id || !part) throw bad('id and part are required');
        return service.picture(id, part);
      },
    },
    '/api/design/trials/score': { POST: (body) => service.score(textOf(body, 'id')) },
    '/api/design/trials/build': { PERSON: (body) => service.buildTrial(textOf(body, 'id'), textOf(body, 'planSha256')) },
    '/api/design/trials/accept': {
      PERSON: (body) => {
        const { acknowledged } = body;
        if (!Array.isArray(acknowledged) || !acknowledged.every((id) => typeof id === 'string')) throw bad('acknowledged must list the changes that were ticked');
        return service.accept(textOf(body, 'id'), { commit: textOf(body, 'commit'), summarySha256: textOf(body, 'summarySha256'), acknowledged });
      },
    },
    '/api/design/trials/reject': { PERSON: (body) => service.reject(textOf(body, 'id'), textOf(body, 'reason')) },
    '/api/design/reviews/packet': { POST: (body) => service.packet(body), changes: false },
    '/api/design/findings': { GET: () => service.findings(), POST: (body) => service.submit(body) },
    '/api/design/findings/resolve': { PERSON: (body) => service.resolve(textOf(body, 'id'), body) },
    '/api/design/findings/propose-check': {
      POST: (body) => {
        if (!isObject(body.check)) throw bad('check is required');
        return service.propose(textOf(body, 'id'), body.check);
      },
    },

    '/api/sheet': {
      GET: async (query) => {
        const { dir, part } = await findSheetPart(query);
        return (await sheets.find(dir, part, { solid: solidOf(query.solid) })).payload;
      },
    },
    '/api/sheet/dxf': {
      GET: async (query) => {
        const { dir, part } = await findSheetPart(query);
        const { payload, dxf } = await sheets.find(dir, part, { solid: solidOf(query.solid) });
        if (!dxf) throw Object.assign(new Error(payload.reason ?? 'This part has no DXF file'), { code: 'NOT_FOUND' });
        return { file: await readFile(dxf), name: `${part.name}.dxf`, type: 'application/dxf' };
      },
    },
    // Runs only the app's own script, so an agent may ask for it.
    '/api/sheet/unfold': {
      POST: async (body) => {
        const { dir, part } = await findSheetPart(body);
        return (await sheets.unfold(dir, part, { solid: solidOf(body.solid) })).payload;
      },
    },

    '/api/build123d': {
      GET: async ({ refresh }) => {
        const { ok, version, python, reason, timedOut, needsApproval, projectPython } = await b123d.env({ refresh: refresh === '1' });
        return {
          env: { ok, version, python, reason, timedOut, needsApproval, projectPython },
          setup: b123d.setupState(), parts: await b123d.scripts(), kinds: PART_KINDS, materials: shopMaterials(),
        };
      },
    },
    '/api/build123d/parts': { POST: (body) => createPart(root, { name: body.name, kind: body.kind, material: body.material, thicknessMm: body.thicknessMm }) },
    '/api/build123d/setup': { PERSON: async () => { await b123d.startSetup(); return { status: 202, body: { started: true } }; } },
    '/api/build123d/setup/cancel': { PERSON: () => { b123d.cancelSetup(); return { cancelled: true }; } },
    '/api/build123d/consent': {
      PERSON: async (body) => {
        if (!Array.isArray(body.command)) throw bad('command is required');
        const { ok, version, reason } = await b123d.consent(body.command);
        return { ok, version, reason };
      },
    },
    '/api/build123d/build': {
      PERSON: async (body) => {
        // One part, or several one after the other, such as all that a merge left to build.
        const names = Array.isArray(body.parts) && body.parts.length && body.parts.every((n) => typeof n === 'string') ? body.parts : [textOf(body, 'part')];
        const all = await b123d.scripts();
        const scripts = names.map((name) => {
          const script = all.find((s) => s.name === name);
          if (!script) throw Object.assign(new Error(`There is no script for "${name}"`), { code: 'NOT_FOUND' });
          return script;
        });
        const result = await service.oneBuild(async () => {
          if (scripts.length === 1) return b123d.runScript(root, scripts[0]);
          const outputs = [];
          let ok = true;
          for (const script of scripts) {
            const one = await b123d.runScript(root, script);
            ok &&= one.ok;
            outputs.push(`${script.file}: ${one.ok ? 'built' : 'failed'}${one.output ? `\n${one.output}` : ''}`);
          }
          return { ok, output: outputs.join('\n') };
        });
        return { ...result, different: result.ok ? await service.builtOtherwise() : [] };
      },
    },
  };

  return async function handle(req, res, url) {
    const { pathname } = url;
    if (!/^\/api\/(design|sheet|build123d)(\/|$)/.test(pathname)) return false;
    const route = Object.hasOwn(routes, pathname) ? routes[pathname] : null;
    if (!route) {
      sendJson(res, 404, { error: 'Not found' });
      return true;
    }
    const isRead = req.method === 'GET';
    const work = isRead ? route.GET : req.method === 'POST' ? route.POST ?? route.PERSON : null;
    if (!work) {
      sendJson(res, 405, { error: 'Method not allowed' });
      return true;
    }
    try {
      let input = Object.fromEntries(url.searchParams);
      if (!isRead) {
        try { input = await readBodyJson(req); } catch (err) { throw bad(err.message === 'Body too large' ? err.message : 'Invalid JSON body'); }
        if (!isObject(input)) throw bad('The body must be a JSON object');
      }
      const result = await work(input);
      if (!isRead && route.changes !== false) onChange();
      if (result?.file instanceof Uint8Array) {
        res.writeHead(200, {
          'Content-Type': result.type,
          'Content-Length': result.file.length,
          'Content-Disposition': `attachment; filename="${result.name.replace(/[^\w.-]/g, '_')}"`,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(result.file);
      } else if (result?.status === 202) sendJson(res, 202, result.body);
      else sendJson(res, 200, result ?? {});
    } catch (err) {
      const status = statusOf(err);
      if (status >= 500) console.error('[viewer] design request failed:', err);
      const { code, reason, files, errors, missing } = err;
      sendJson(res, status, { error: err.message || 'Request failed', code, reason, files, errors, missing });
    }
    return true;
  };
}

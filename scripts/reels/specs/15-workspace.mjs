// Reel 15: everywhere it can reach — the wrist traces the workspace while the arm sweeps its clear envelope.
import fs from 'node:fs';
import { track, P, orbit, SIDE, C, card, fmt, dot, poly } from './common.mjs';

const kin = await (await fetch('http://127.0.0.1:4173/api/kinematics?model=R8%2Fmesh')).json();
let cells = (kin.kinematics || kin).envelope?.cells;
if (!cells) {
  const cache = JSON.parse(fs.readFileSync(new URL('../envelope-cache.json', import.meta.url), 'utf8'));
  cells = Object.fromEntries(cache.rows.map(([q, f, u, s, floor, pairs]) => [[q, f, u, s].join(','), [floor, pairs]]));
}
const bad = (q, f) => { const c = cells[[q, f, 0, 0].join(',')]; return c ? (c[0] < 0 || c[1].length > 0) : false; };
// largest clear shoulder angle for each 5° elbow row, with a 10° margin
const qmax = f => { const row = Math.round(f / 5) * 5; let m = 90; for (let q = -90; q <= 90; q += 5) if (bad(q, row)) { m = q - 10; break; } return Math.max(-60, m); };
const F_MAX = 160, SWEEPS = 7, SWEEP_T = 3.2;
// serpentine: the elbow steps up a little each pass while the shoulder swings between −80° and the clear limit
const sweep = t => {
  const k = Math.min(SWEEPS - 1e-6, t / SWEEP_T), i = Math.floor(k), u = k - i;
  const f = F_MAX * (i + u) / SWEEPS;
  const lo = -80, hi = Math.min(80, qmax(f));
  const s = 0.5 - 0.5 * Math.cos(Math.PI * u);
  const q = i % 2 === 0 ? lo + (hi - lo) * s : hi - (hi - lo) * s;
  return P(q, f, 0);
};
let trail = [];
async function trace(h, keep = true) {
  const [w] = await h.centers(['WristSheave']); if (!w) return '';
  const [p] = await h.project([w]);
  if (keep) trail.push(p);
  return poly(trail, C.orange, 7, 'opacity=".85"') + dot(p, 14, C.red);
}
const side = () => ({ focus: [0, 0, 300], dir: SIDE, dist: 3000, ortho: 1250, lift: 0.02 });
const DUR = SWEEPS * SWEEP_T;

export default {
  name: 'workspace',
  beats: [
    { dur: 3, mode: 'shaded', head: 'Where can this arm <em>actually reach?</em>',
      pose: t => P(track([[0, 0], [3, -80]])(t), 0),
      cam: t => ({ focus: [0, 0, 560], dir: orbit(-150 + 5 * t, 10), dist: 2500, lift: 0.04 }) },
    { dur: DUR, mode: 'xray', blend: 1.2,
      head: 'Let the wrist <em>draw it.</em>', sub: 'The arm sweeps every collision-free shoulder and elbow angle.',
      pose: sweep, cam: side,
      overlay: (t, h) => { if (t === 0) trail = []; return t < 1.2 ? '' : trace(h); },
      readout: (t, p) => card('SHOULDER', `${fmt(p.q)}°`) + card('ELBOW', `${fmt(p.f)}°`) },
    { dur: 4.5, mode: 'xray', cut: true,
      head: 'That’s the <em>workspace.</em>', sub: 'The missing corner is the table. The collision check keeps the arm out of it.',
      pose: t => { const end = sweep(DUR - 0.01); return P(track([[0, end.q], [4.5, 0]])(t), track([[0, end.f], [4.5, 90]])(t), 0); },
      cam: side, overlay: (t, h) => trace(h, false) },
    { dur: 4, mode: 'shaded', blend: 1.2,
      head: '90 cm of reach. <em>No motor past the shoulder.</em>', sub: 'Follow for the full build.',
      pose: t => P(-10, track([[0, 90], [4, 50]])(t), track([[0, 0], [4, -20]])(t)),
      cam: t => ({ focus: [0, 0, 580], dir: orbit(-140 + 10 * t, 14), dist: 2350, lift: 0.04 }) },
  ],
};

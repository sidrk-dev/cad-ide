// Reel 9: every pose gets a collision check — live shoulder/elbow map from the verification run.
import fs from 'node:fs';
import { track, P, orbit, C, card, fmt, dot, label, poly } from './common.mjs';

const kin = await (await fetch('http://127.0.0.1:4173/api/kinematics?model=R8%2Fmesh')).json();
let cells = (kin.kinematics || kin).envelope?.cells;
if (!cells) {
  const cache = JSON.parse(fs.readFileSync(new URL('../envelope-cache.json', import.meta.url), 'utf8'));
  cells = Object.fromEntries(cache.rows.map(([q, f, u, s, floor, pairs]) => [[q, f, u, s].join(','), [floor, pairs]]));
}
const TOTAL = Object.keys(cells).length;
const QF = [];
for (const [k, v] of Object.entries(cells)) {
  const [q, f, u, s] = k.split(',').map(Number);
  if (u === 0 && s === 0 && q % 5 === 0 && f % 5 === 0) QF.push({ q, f, bad: v[0] < 0 || v[1].length > 0, floor: v[0], pairs: v[1] });
}
const cellAt = (q, f) => cells[[Math.round(q / 5) * 5, Math.round(f / 5) * 5, 0, 0].join(',')];
const isBad = (q, f) => { const c = cellAt(q, f); return c ? (c[0] < 0 || c[1].length > 0) : false; };

const M = { x: 70, y: 470, w: 940, h: 480 };
const mx = q => M.x + 80 + (q + 90) / 180 * (M.w - 120);
const my = f => M.y + 60 + f / 180 * (M.h - 120);
const cw = (M.w - 120) / 36, ch = (M.h - 120) / 36;
let trail = [];
function map(p, { trailOn = true } = {}) {
  let s = `<rect x="${M.x}" y="${M.y}" width="${M.w}" height="${M.h}" rx="28" fill="rgba(250,248,243,.93)" stroke="rgba(21,25,31,.08)"/>`;
  for (const c of QF) s += `<rect x="${(mx(c.q) - cw / 2).toFixed(1)}" y="${(my(c.f) - ch / 2).toFixed(1)}" width="${(cw - 1.5).toFixed(1)}" height="${(ch - 1.5).toFixed(1)}" rx="2" fill="${c.bad ? '#e5484d' : '#3fb37f'}" opacity="${c.bad ? 0.85 : 0.35}"/>`;
  s += label([M.x + 30, M.y + 42], 'SHOULDER →', C.grey, 22) + label([M.x + M.w - 30, M.y + 42], 'ELBOW ↓', C.grey, 22, 'end');
  s += label([mx(-90), M.y + M.h - 18], '−90°', C.grey, 22, 'middle') + label([mx(90), M.y + M.h - 18], '+90°', C.grey, 22, 'middle');
  if (trailOn) { trail.push([mx(p.q), my(p.f)]); s += poly(trail, C.ink, 4, 'opacity=".55"'); }
  s += dot([mx(p.q), my(p.f)], 15, isBad(p.q, p.f) ? C.red : '#fff', C.ink, 5);
  return s;
}
const WRIST_RED = { groups: { 10: C.red, 14: C.red, 16: C.red } };
const cam = t => ({ focus: [0, 0, 480], dir: orbit(-150 + 3 * t, 12), dist: 3100, lift: 0.1 });
const wander = track([[0, -40], [3, -60], [5.5, -10], [8, 20], [9.5, 10]]);
const wanderF = track([[0, 60], [3, 120], [5.5, 150], [8, 90], [9.5, 70]]);

export default {
  name: 'collision-map',
  beats: [
    { dur: 3.5, mode: 'shaded', head: 'Before I build anything, I <em>crash it in software.</em>',
      pose: t => P(track([[0, 0], [3.5, -40]])(t), track([[0, 20], [3.5, 60]])(t)),
      cam: t => ({ focus: [0, 0, 560], dir: orbit(-130 + 5 * t, 12), dist: 2400, lift: 0.05 }) },
    { dur: 9.5, mode: 'xray', blend: 1.2,
      head: 'Every pose gets a <em>collision check.</em>', sub: 'Each square is one shoulder + elbow pose. Green means nothing touches.',
      pose: t => P(wander(t), wanderF(t)), cam,
      overlay: async (t, h, p) => { if (t === 0) trail = []; return map(p); } },
    { dur: 6.5, mode: 'xray', allowExcluded: true,
      head: 'Red means <em>it hits something.</em>', sub: 'Here the gripper would dig into the table.',
      pose: t => P(track([[0, 10], [3, 60], [4.6, 60], [6.5, 20]])(t), track([[0, 70], [3, 110], [4.6, 110], [6.5, 80]])(t)), cam,
      tintAt: (t, p) => isBad(p.q, p.f) ? WRIST_RED : null,
      overlay: async (t, h, p) => map(p),
      readout: (t, p) => { const c = cellAt(p.q, p.f); return c && c[0] < 0 ? card('GRIPPER vs TABLE', `${fmt(c[0])} mm`) : ''; } },
    { dur: 7, mode: 'xray', cords: true, cordRadius: 2.4,
      head: 'The wrist gets checked too.', sub: `Pitch and yaw at seven elbow angles: ${TOTAL.toLocaleString('en-US')} poses in one full run.`,
      pose: t => P(0, 90, track([[0, 0], [1.5, 60], [3.5, -60], [5, 0]])(t), track([[0, 0], [2.5, 0], [4.5, 50], [6, -50], [7, 0]])(t)),
      cam: t => ({ focus: 'WristSheave', dir: orbit(-140 + 3 * t, 18), dist: 900, lift: -0.02 }),
      readout: () => card('POSES CHECKED', TOTAL.toLocaleString('en-US')) },
    { dur: 4.5, mode: 'shaded', blend: 1.2,
      head: 'Catch it in CAD, <em>not on the bench.</em>', sub: 'Follow for the full build.',
      pose: t => P(-10, track([[0, 90], [4.5, 50]])(t), track([[0, 0], [4.5, -20]])(t)),
      cam: t => ({ focus: [0, 0, 580], dir: orbit(-140 + 10 * t, 14), dist: 2350, lift: 0.04 }) },
  ],
};

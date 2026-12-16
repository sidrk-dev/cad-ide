// Reel 18: what the motors see — four live motor dials vs the joint angles.
import { reelTurn, computeYawMotor } from '../../../public/kinematics.js';
import { track, P, orbit, C, fmt } from './common.mjs';

const kin = await (await fetch('http://127.0.0.1:4173/api/kinematics?model=R8%2Fmesh')).json();
const c = (kin.kinematics || kin).constants;
const motors = p => {
  const pose = { q: p.q, f: p.f, w: p.q + p.f + p.u, side: p.side };
  return {
    SHOULDER: c.shoulderRatio * p.q,
    ELBOW: reelTurn(p.f, c) - reelTurn(0, c),
    PITCH: -p.u * c.wristRatio,
    YAW: computeYawMotor(pose, c),
  };
};
const COLORS = { SHOULDER: C.orange, ELBOW: C.teal, PITCH: C.blue, YAW: C.red };
function dial(cx, cy, name, deg, on) {
  const r = 92, a = (deg - 90) * Math.PI / 180, col = on ? COLORS[name] : '#9aa1ab';
  const ticks = Array.from({ length: 12 }, (_, i) => { const b = i * Math.PI / 6;
    return `<line x1="${cx + 78 * Math.cos(b)}" y1="${cy + 78 * Math.sin(b)}" x2="${cx + 88 * Math.cos(b)}" y2="${cy + 88 * Math.sin(b)}" stroke="#15191f" stroke-opacity=".35" stroke-width="4"/>`; }).join('');
  const turns = deg / 360;
  return `<g opacity="${on ? 1 : 0.55}"><circle cx="${cx}" cy="${cy}" r="${r + 10}" fill="rgba(250,248,243,.92)" stroke="${col}" stroke-width="${on ? 8 : 4}"/>${ticks}
    <line x1="${cx}" y1="${cy}" x2="${cx + 74 * Math.cos(a)}" y2="${cy + 74 * Math.sin(a)}" stroke="${col}" stroke-width="12" stroke-linecap="round"/>
    <circle cx="${cx}" cy="${cy}" r="12" fill="#15191f"/>
    <text x="${cx}" y="${cy + r + 52}" font-family="Inter, Helvetica Neue, Arial" font-size="26" font-weight="800" letter-spacing="2" fill="#6b7480" text-anchor="middle">${name}</text>
    <text x="${cx}" y="${cy + r + 92}" font-family="Inter, Helvetica Neue, Arial" font-size="36" font-weight="800" fill="#15191f" text-anchor="middle">${fmt(turns, 2)}<tspan font-size="22" fill="#6b7480"> turns</tspan></text></g>`;
}
const dials = (active = Object.keys(COLORS), fade = 1) => (t, h, p) => {
  const m = motors(p), names = Object.keys(COLORS), op = Math.min(1, t / fade);
  return `<g opacity="${op}">` + names.map((n, i) => dial(150 + i * 260, 1420, n, m[n], active.includes(n))).join('') + '</g>';
};
const cam = (az, rate = 4) => t => ({ focus: [0, 250, 520], dir: orbit(az + rate * t, 14), dist: 3500, lift: -0.13 });
const wave = t => P(18 * Math.sin(t * 1.1), 85 + 45 * Math.sin(t * 0.8), 40 * Math.sin(t * 1.5), 35 * Math.sin(t * 1.25));

export default {
  name: 'motor-eye-view',
  beats: [
    { dur: 3.5, mode: 'shaded', head: 'You see the arm <em>move like this…</em>',
      pose: t => wave(t), cam: cam(-160) },
    { dur: 5, mode: 'shaded', head: '…but the motors <em>see this.</em>', sub: 'Four arm motors, each one a dial of turns.',
      pose: t => wave(t + 3.5), cam: cam(-146), overlay: dials(undefined, 0.6) },
    { dur: 7, mode: 'shaded', tint: { groups: { 1: C.orange } }, blend: 1,
      head: 'Shoulder: <em>8 turns</em> per arm turn.', sub: 'A fixed rope ratio. Simple.',
      pose: t => P(track([[0, wave(8.5).q], [1, 0], [3.5, 40], [6, -30], [7, 0]])(t), 85), cam: cam(-160, 2), overlay: dials(['SHOULDER']) },
    { dur: 7, mode: 'shaded', tint: { groups: { 3: C.teal } },
      head: 'Elbow: the ratio <em>changes</em> as it bends.', sub: 'The crossed-bar elbow is slow and strong in the middle of its range.',
      pose: t => P(0, track([[0, 85], [1, 20], [4, 150], [7, 85]])(t)), cam: cam(-160, 2), overlay: dials(['ELBOW']) },
    { dur: 7.5, mode: 'shaded', tint: { groups: { 7: C.blue, 13: C.red } },
      head: 'Tilt the wrist: <em>two motors</em> turn.', sub: 'The yaw rope rides over the pitch joint, so yaw has to keep up.',
      pose: t => P(0, 85, track([[0, 0], [1, 0], [3.5, 60], [6, -50], [7.5, 0]])(t)), cam: cam(-160, 2), overlay: dials(['PITCH', 'YAW']) },
    { dur: 5, mode: 'shaded', blend: 1,
      head: 'The controller <em>translates</em> between the two.', sub: 'Joint angles in, motor turns out. Every control cycle.',
      pose: t => wave(t + 20), cam: cam(-150, 5), overlay: dials() },
  ],
};

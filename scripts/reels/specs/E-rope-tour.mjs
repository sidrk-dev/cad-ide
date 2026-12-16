// Flagship E: a guided "rope tour" — a tracking shot along the real Pitch+ rope from motor reel to wrist.
import { cablePaths } from '../../../public/cords.js';
import { computeR8GroupMatrices } from '../../../public/kinematics.js';
import { track, P, orbit, C, card, fmt, dot, ease, lerp } from './common.mjs';

const kin = await (await fetch('http://127.0.0.1:4173/api/kinematics?model=R8%2Fmesh')).json();
const c = (kin.kinematics || kin).constants;
const HOME = P(0, 90, 0, 0);
const W = p => ({ q: p.q, f: p.f, w: p.q + p.f + p.u, side: p.side });
const ROPE = cablePaths(W(HOME), c, computeR8GroupMatrices(W(HOME), c))['Pitch+'].map(v => v.toArray());
const cum = [0]; for (let i = 1; i < ROPE.length; i++) cum.push(cum[i - 1] + Math.hypot(...ROPE[i].map((x, k) => x - ROPE[i - 1][k])));
const LEN = cum.at(-1);
const at = s => { const d = Math.min(Math.max(s, 0), 1) * LEN; let i = 1; while (i < cum.length - 1 && cum[i] < d) i++;
  const u = (d - cum[i - 1]) / ((cum[i] - cum[i - 1]) || 1); return ROPE[i - 1].map((x, k) => lerp(x, ROPE[i][k], u)); };
const GHOST = '#d5d8dd';
const ONLY = Object.fromEntries(['Elbow', 'Pitch', 'Yaw', 'Shoulder', 'Tool'].flatMap(r => [[`${r}+`, GHOST], [`${r}-`, GHOST]])); ONLY['Pitch+'] = C.orange;
const PAIR = { ...ONLY, 'Pitch-': C.blue };
const MOTOR = { groups: { 7: C.teal } };

const runner = (s0, s1, dur) => async (t, h) => { const [p] = await h.project([at(lerp(s0, s1, ease(t / dur)))]);
  return `<circle cx="${p[0]}" cy="${p[1]}" r="40" fill="${C.orange}" opacity=".22"/>` + dot(p, 16, C.orange, '#fff', 6)
    + `<text x="${p[0]}" y="${p[1] - 44}" font-size="54" text-anchor="middle">🚌</text>`; };
const leg = (n, s0, s1, dur, az, head, sub, say, extra = {}) => ({
  dur, kicker: `STOP ${n} / 5`, mode: 'xray', cords: true, cordRadius: 2, cordColors: ONLY, tint: MOTOR, head, sub, say, cut: n === 1,
  pose: () => HOME, cam: t => ({ focus: at(lerp(s0, s1, ease(t / dur))), dir: orbit(az, 16), dist: 440, lift: -0.03 }),
  overlay: runner(s0, s1, dur), readout: t => card('TRIP', `${fmt(LEN * lerp(s0, s1, ease(t / dur)) / 10)} / ${fmt(LEN / 10)} cm`), ...extra,
});

export default {
  name: 'E-rope-tour', len: LEN,
  beats: [
    { dur: 4, hook: true, mode: 'xray', cords: true, cordRadius: 4, cordColors: ONLY, tint: MOTOR,
      head: 'This rope moves <em>my robot’s wrist.</em>', pose: t => P(0, 90, track([[0, 0], [1.3, 35], [2.6, -30], [4, 0]])(t)),
      cam: t => ({ focus: [0, 280, 380], dir: orbit(-155 + 4 * t, 14), dist: 1800, lift: 0.12 }),
      say: [[0, `This orange rope is ${fmt(LEN / 10)} cm long, and it moves my robot’s wrist.`], [2.4, 'Let’s ride it. 🚌']] },
    leg(1, 0, 0.12, 6, -150, 'The <em>motor reel.</em>', 'Low on the upper arm, right above the shoulder.',
      [[0, 'Welcome aboard the rope tour. First stop: <em>the motor reel.</em>'], [3.2, 'It sits low on the arm, so its weight costs almost nothing.']]),
    leg(2, 0.12, 0.30, 6, -155, '<em>Guide pulleys.</em>', 'Every bend wraps a pulley wheel instead of a sliding edge.',
      [[0, 'Stop two: we climb over <em>guide pulleys.</em>'], [2.8, 'No sharp corners, no rubbing. Ropes hate rubbing.']]),
    leg(3, 0.30, 0.50, 7, -160, 'Across the <em>elbow.</em>', 'Between two wheels, so bending the elbow barely changes this rope’s length.',
      [[0, 'Stop three, the scary part: <em>crossing the elbow.</em> 😬'], [3, 'We cross between two wheels, so the elbow can bend and we barely stretch.']]),
    leg(4, 0.50, 0.94, 6.5, -165, 'Down the <em>forearm.</em>', 'One long, straight, clean span.',
      [[0, 'Stop four: the forearm express. One long straight span.'], [3.4, 'Fun fact: there are <em>zero motors</em> out here.']]),
    leg(5, 0.94, 1, 5, -150, 'The <em>wrist pulley.</em>', 'The rope wraps it and is anchored there.',
      [[0, 'Final stop: we wrap the <em>wrist pulley</em> and tie off.'], [2.6, 'End of the line. Please collect your belongings.']]),
    { dur: 8, kicker: 'WHAT IT DOES', mode: 'xray', cords: true, cordRadius: 2.6, cordColors: PAIR, tint: { groups: { 7: C.teal, 10: '#9fc3f0' } }, blend: 1.2,
      head: 'Pull it, and the wrist <em>tilts.</em>', sub: 'Its partner (blue) pulls the other way.',
      pose: t => P(0, 90, track([[0, 0], [1, 0], [3.2, 55], [5.6, -55], [8, 0]])(t)),
      cam: t => ({ focus: 'WristSheave', dir: orbit(-150 + 2 * t, 16), dist: 640, lift: -0.06 }),
      readout: (t, p) => card('WRIST PITCH', fmt(p.u) + '°'),
      say: [[0, 'Now pull the orange rope: <em>the wrist tilts.</em>'], [3.6, 'A rope can only pull, so its blue partner tilts it back.']] },
    { dur: 6, mode: 'xray', cords: true, cordRadius: 3.5, cordColors: PAIR, tint: MOTOR, blend: 1.3,
      head: `${fmt(LEN / 10)} cm of rope. <em>Zero motors</em> on the way.`, sub: 'The elbow and wrist yaw ride the same kind of line.',
      pose: t => P(track([[0, 0], [6, -10]])(t), track([[0, 90], [6, 70]])(t), track([[0, 0], [6, -25]])(t)),
      cam: t => ({ focus: [0, 300, 400], dir: orbit(-160 + 6 * t, 14), dist: 2200, lift: 0.05 }),
      say: [[0, 'Motor at the shoulder, rope to the wrist: a light arm that moves fast.'], [3.4, 'Follow for the next tour. 🚌']] },
  ],
};

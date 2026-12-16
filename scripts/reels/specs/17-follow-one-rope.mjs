// Reel 17: follow one rope — a tracking shot along the Pitch+ rope from motor reel to wrist.
import { cablePaths } from '../../../public/cords.js';
import { computeR8GroupMatrices } from '../../../public/kinematics.js';
import { track, P, orbit, C, card, fmt, dot, ease, lerp } from './common.mjs';

const kin = await (await fetch('http://127.0.0.1:4173/api/kinematics?model=R8%2Fmesh')).json();
const c = (kin.kinematics || kin).constants;
const HOME = P(0, 90, 0, 0);
const pathAt = p => cablePaths({ q: p.q, f: p.f, w: p.q + p.f + p.u, side: p.side }, c, computeR8GroupMatrices({ q: p.q, f: p.f, w: p.q + p.f + p.u, side: p.side }, c));
const ROPE = pathAt(HOME)['Pitch+'].map(v => v.toArray());
const cum = [0]; for (let i = 1; i < ROPE.length; i++) cum.push(cum[i - 1] + Math.hypot(...ROPE[i].map((x, k) => x - ROPE[i - 1][k])));
const LEN = cum.at(-1);
// point at fraction s of the rope's length
const at = s => {
  const d = Math.min(Math.max(s, 0), 1) * LEN; let i = 1; while (i < cum.length - 1 && cum[i] < d) i++;
  const u = (d - cum[i - 1]) / ((cum[i] - cum[i - 1]) || 1); return ROPE[i - 1].map((x, k) => lerp(x, ROPE[i][k], u));
};
const ROUTES = ['Elbow', 'Pitch', 'Yaw', 'Shoulder', 'Tool'];
const GHOST = '#d5d8dd';
const ONLY = Object.fromEntries(ROUTES.flatMap(r => [[`${r}+`, GHOST], [`${r}-`, GHOST]]));
ONLY['Pitch+'] = C.orange;
const PAIR = { ...ONLY, 'Pitch-': C.blue };
const MOTOR = { groups: { 7: C.teal } };
const WRIST = { groups: { 7: C.teal, 10: '#9fc3f0' } };

// a tracking beat: eased travel along the rope from s0 to s1
const follow = (s0, s1, dur, az, dist = 430) => ({
  s: t => lerp(s0, s1, ease(t / dur)),
  cam: t => ({ focus: at(lerp(s0, s1, ease(t / dur))), dir: orbit(az, 16), dist, lift: -0.02 }),
});
const runner = (s0, s1, dur) => async (t, h) => { const [p] = await h.project([at(lerp(s0, s1, ease(t / dur)))]);
  return `<circle cx="${p[0]}" cy="${p[1]}" r="34" fill="${C.orange}" opacity=".22"/>` + dot(p, 14, C.orange, '#fff', 5); };
const travelled = (s0, s1, dur) => t => card('ROPE TRAVELLED', `${fmt(LEN * lerp(s0, s1, ease(t / dur)) / 10)} cm`);
const leg = (s0, s1, dur, az, head, sub, extra = {}) => ({
  dur, mode: 'xray', cords: true, cordRadius: 2, cordColors: ONLY, tint: MOTOR, head, sub,
  pose: () => HOME, cam: follow(s0, s1, dur, az).cam, overlay: runner(s0, s1, dur), readout: travelled(s0, s1, dur), ...extra,
});

export default {
  name: 'follow-one-rope', len: LEN,
  beats: [
    { dur: 3.5, mode: 'xray', cords: true, cordRadius: 3.5, cordColors: ONLY, tint: MOTOR,
      head: 'Let’s follow <em>one rope.</em>', sub: 'Motor to wrist, start to finish.',
      pose: () => HOME, cam: t => ({ focus: [0, 300, 400], dir: orbit(-150 + 4 * t, 14), dist: 1900, lift: 0.02 }) },
    leg(0, 0.12, 4.5, -150, 'It starts on a <em>motor reel</em>…', 'Low on the upper arm, right above the shoulder.', { blend: 1.3 }),
    leg(0.12, 0.30, 4, -155, '…climbs over <em>guide pulleys</em>…', 'Every bend wraps a pulley wheel instead of a sliding edge.'),
    leg(0.30, 0.50, 4.5, -160, '…crosses the <em>elbow</em>…', 'Between two wheels, so the elbow bending barely changes its length.'),
    leg(0.50, 0.94, 5, -165, '…runs the length of the <em>forearm</em>…', 'One long straight span. Nothing to rub on.'),
    leg(0.94, 1, 3.5, -150, '…and wraps the <em>wrist pulley.</em>', 'Its end is anchored to the wrist.'),
    { dur: 6.5, mode: 'xray', cords: true, cordRadius: 2.6, cordColors: PAIR, tint: WRIST, blend: 1.2,
      head: 'Pull it, and the wrist <em>tilts.</em>', sub: 'Its partner (blue) pulls the other way.',
      pose: t => P(0, 90, track([[0, 0], [1, 0], [2.8, 55], [4.6, -55], [6.5, 0]])(t)),
      cam: t => ({ focus: 'WristSheave', dir: orbit(-150 + 2 * t, 16), dist: 620, lift: -0.06 }),
      readout: (t, p) => card('WRIST PITCH', fmt(p.u) + '°') },
    { dur: 4.5, mode: 'xray', cords: true, cordRadius: 3.5, cordColors: PAIR, tint: MOTOR, blend: 1.3,
      head: `${fmt(LEN / 10)} cm of rope. <em>Zero motors</em> on the way.`, sub: 'The same trick drives the elbow and the wrist yaw.',
      pose: t => P(track([[0, 0], [4.5, -10]])(t), track([[0, 90], [4.5, 70]])(t), track([[0, 0], [4.5, -25]])(t)),
      cam: t => ({ focus: [0, 300, 400], dir: orbit(-160 + 6 * t, 14), dist: 1900, lift: 0.02 }) },
  ],
};

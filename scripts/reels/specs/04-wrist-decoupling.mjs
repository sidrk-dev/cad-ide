// Reel 4: joint-crossing wrist routing (AMBIDEX style) — the wrist ignores the elbow.
import { track, P, orbit, SIDE, C, card, fmt, line, dot, label } from './common.mjs';

const kin = await (await fetch('http://127.0.0.1:4173/api/kinematics?model=R8%2Fmesh')).json();
const c = (kin.kinematics || kin).constants;
const gap = f => { const ph = f * Math.PI / 360 - c.bias, ch = c.spacing * Math.cos(ph); return Math.sqrt(c.length ** 2 - ch ** 2) + 2 * c.setback * Math.cos(ph); };
const gaps = Array.from({ length: 181 }, (_, f) => gap(f));
const SPREAD = Math.max(...gaps) - Math.min(...gaps);

const TINT = { groups: { 7: C.teal, 13: C.blue, 10: C.teal, 4: '#d5d7db', 6: '#d5d7db' } };
// virtual cable-wheel centres: one fixed on the upper arm, one carried by the forearm (q = 0)
async function wheels(h, p) {
  const half = p.f * Math.PI / 360, d = gap(p.f);
  const [a, b] = await h.project([[0, 0, c.upper], [0, d * Math.sin(half), c.upper + d * Math.cos(half)]]);
  return line(a, b, C.red, 6, 'stroke-dasharray="14 10"') + dot(a, 16, C.teal) + dot(b, 16, C.teal)
    + label([(a[0] + b[0]) / 2 + 26, (a[1] + b[1]) / 2], `${gap(p.f).toFixed(2)} mm`, C.red, 40);
}
const side = () => ({ focus: 'Cross000Pin', dir: SIDE, dist: 1500, ortho: 330, lift: 0.08 });
const motor = u => -u * c.wristRatio / 360;

export default {
  name: 'wrist-decoupling', spread: SPREAD,
  beats: [
    { dur: 3.5, mode: 'shaded', head: 'Bend the elbow… <em>the wrist doesn’t care.</em>',
      pose: t => P(0, track([[0, 20], [3.5, 150]])(t)),
      cam: t => ({ focus: 'Cross001Pin', dir: orbit(-160 + 6 * t, 10), dist: 1700, lift: 0.1 }) },
    { dur: 7, mode: 'xray', tint: TINT, cords: true, cordRadius: 2.2, blend: 1.3,
      head: 'The wrist ropes <em>cross</em> at the elbow.', sub: 'Each wraps a wheel on the upper arm, then one on the forearm, in opposite directions.',
      pose: t => P(0, track([[0, 150], [7, 100]])(t)), cam: side },
    { dur: 10, mode: 'xray', tint: TINT, cords: true, cordRadius: 2.2, cut: true,
      head: 'The rope length <em>barely changes.</em>', sub: `The wheel gap moves just ${SPREAD.toFixed(2)} mm across the whole fold.`,
      pose: t => P(0, track([[0, 100], [0.6, 100], [4.6, 10], [9.4, 170], [10, 170]])(t)), cam: side,
      overlay: (t, h, p) => wheels(h, p),
      readout: (t, p) => card('ELBOW', `${fmt(p.f)}°`) + card('WRIST MOTOR', `${fmt(motor(p.u), 2)} turns`) },
    { dur: 7, mode: 'xray', tint: TINT, cords: true, cordRadius: 2.2, cut: true,
      head: 'So the wrist motor only does <em>wrist work.</em>', sub: 'Pitch the wrist and only its own rope moves.',
      pose: t => P(0, track([[0, 170], [1.6, 95]])(t), track([[0, 0], [1.6, 0], [3.4, 70], [5.4, -60], [7, 0]])(t)), cam: side,
      readout: (t, p) => card('ELBOW', `${fmt(p.f)}°`) + card('WRIST MOTOR', `${fmt(motor(p.u), 2)} turns`) },
    { dur: 4.5, mode: 'shaded', blend: 1.2,
      head: '<em>Joint-crossing</em> rope routing, AMBIDEX style.', sub: 'Next: two motors, one wrist.',
      pose: t => P(-10, track([[0, 95], [2.2, 40], [4.5, 130]])(t), track([[0, 0], [4.5, -20]])(t)),
      cam: t => ({ focus: [0, 0, 580], dir: orbit(-140 + 10 * t, 14), dist: 2350, lift: 0.04 }) },
  ],
};

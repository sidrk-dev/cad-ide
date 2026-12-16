// Reel 2: the 8:1 crossed rope capstan at the shoulder.
import { track, P, orbit, SIDE, C, line, dot, card, fmt } from './common.mjs';

const DROP = 103.09, R_DRUM = 90.64, R_PIN = 11.33, RATIO = 8;
const TINT = { groups: { 1: C.orange }, names: { s25: C.gold } };
const rad = d => d * Math.PI / 180;

// rotating witness marks on the drum (turns -q) and the pinion (turns +8q), drawn in the side view
async function marks(h, q) {
  const td = rad(-q), tp = rad(RATIO * q);
  const drum = [[0, 0, 0], [0, -R_DRUM * Math.sin(td), R_DRUM * Math.cos(td)], [0, R_DRUM * Math.sin(td), -R_DRUM * Math.cos(td)]];
  const pin = [[0, 0, -DROP], [0, -(R_PIN + 4) * Math.sin(tp), -DROP + (R_PIN + 4) * Math.cos(tp)]];
  const [d0, d1, d2, p0, p1] = await h.project([...drum, ...pin]);
  return line(d2, d1, C.ink, 7, 'opacity=".55"') + line(d0, d1, C.orange, 10) + dot(d1, 15, C.orange)
    + line(p0, p1, C.red, 9) + dot(p1, 11, C.red) + dot(p0, 7, '#fff', C.ink, 3) + dot(d0, 9, '#fff', C.ink, 4);
}
const readout = (t, p) => card('MOTOR', `${fmt(RATIO * p.q / 360, 2)} turns`) + card('ARM', `${fmt(p.q)}°`);
const side = () => ({ focus: [0, 0, -45], dir: SIDE, dist: 1500, ortho: 230, lift: 0.035 });

export default {
  name: 'capstan',
  beats: [
    { dur: 3.5, mode: 'shaded', head: 'There are <em>zero gears</em> in this shoulder.',
      pose: t => P(track([[0, -25], [1.7, 25], [3.5, 0]])(t), 10),
      cam: t => ({ focus: [0, 0, 0], dir: orbit(-145 + 6 * t, 10), dist: 900, lift: 0.12 }) },
    { dur: 6, mode: 'xray', tint: TINT, cords: true, cordRadius: 1.6, blend: 1.2,
      head: 'Just a <em>rope</em> and two drums.', sub: 'A small pinion on the motor. A big drum on the arm.',
      pose: () => P(0, 10), cam: side, overlay: (t, h, p) => t > 1.2 ? marks(h, p.q) : '' },
    { dur: 9, mode: 'xray', tint: TINT, cords: true, cordRadius: 1.6, cut: true,
      head: '<em>8 turns</em> in. 1 turn out.', sub: 'One full motor turn moves the arm just 45°.',
      pose: t => P(track([[0, 0], [1, 0], [8, 45], [9, 45]])(t), 10), cam: side,
      overlay: (t, h, p) => marks(h, p.q), readout },
    { dur: 7.5, mode: 'xray', tint: TINT, cords: true, cordRadius: 1.6, cut: true,
      head: 'No teeth means <em>no backlash.</em>', sub: 'The rope is preloaded, so reversing has no dead zone.',
      pose: t => P(track([[0, 45], [1.6, -20], [2.8, 20], [3.8, -10], [4.7, 10], [5.5, 0], [7.5, -45]])(t), 10), cam: side,
      overlay: (t, h, p) => marks(h, p.q), readout },
    { dur: 4.5, mode: 'shaded', blend: 1.2,
      head: 'Quiet, smooth, <em>backdrivable.</em>', sub: 'Next: the elbow’s rope pulley trick.',
      pose: t => P(track([[0, -45], [2.5, 30], [4.5, 0]])(t), track([[0, 10], [4.5, 60]])(t), track([[0, 0], [4.5, -30]])(t)),
      cam: t => ({ focus: [0, 0, 580], dir: orbit(-130 + 10 * t, 14), dist: 2350, lift: 0.04 }) },
  ],
};

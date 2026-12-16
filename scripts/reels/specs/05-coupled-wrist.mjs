// Reel 5: two motors, one wrist — the yaw rope rides over the pitch axis.
import { track, P, orbit, C, card, fmt } from './common.mjs';

const kin = await (await fetch('http://127.0.0.1:4173/api/kinematics?model=R8%2Fmesh')).json();
const c = (kin.kinematics || kin).constants;
const pitchMotor = p => -p.u * c.wristRatio / 360;
const yawMotor = p => -(p.u + p.side) * c.wristRatio / 360;
const TINT = { groups: { 7: C.teal, 10: C.teal, 13: C.blue, 16: C.blue, 14: C.blue } };
const readout = (t, p) => card('PITCH MOTOR', `${fmt(pitchMotor(p), 2)}`) + card('YAW MOTOR', `${fmt(yawMotor(p), 2)}`);
const wrist = (az = -150, el = 16, dist = 560) => t => ({ focus: 'WristSheave', dir: orbit(az + 2 * t, el), dist, lift: -0.06 });

export default {
  name: 'coupled-wrist',
  beats: [
    { dur: 3.5, mode: 'shaded', head: 'This wrist has <em>two motors.</em>', sub: 'Neither of them is in the wrist.',
      pose: t => P(0, 90, track([[0, 0], [1.2, 40], [2.4, -30], [3.5, 0]])(t), track([[0, 0], [1.8, 40], [3.5, -20]])(t)),
      cam: wrist(-145, 14, 650) },
    { dur: 7.5, mode: 'xray', tint: TINT, cords: true, cordRadius: 2.2, blend: 1.2,
      head: 'Pitch pulls the <em>teal</em> rope.', sub: 'Watch the yaw motor: it turns too.',
      pose: t => P(0, 90, track([[0, 0], [1.2, 0], [3.4, 60], [5.8, -60], [7.5, 0]])(t), track([[0, -20], [1.2, 0]])(t)),
      cam: wrist(-150, 16), readout },
    { dur: 6.5, mode: 'xray', tint: TINT, cords: true, cordRadius: 2.2,
      head: 'The yaw rope wraps the <em>pitch axis.</em>', sub: 'So yaw follows pitch automatically. The controller adds the two together.',
      pose: t => P(0, 90, track([[0, 0], [3.2, 45], [6.5, 45]])(t)),
      cam: wrist(-125, 24, 520), readout },
    { dur: 7.5, mode: 'xray', tint: TINT, cords: true, cordRadius: 2.2,
      head: 'Yaw pulls the <em>blue</em> rope.', sub: 'It turns a drum at the wrist, then two short ropes turn the tool.',
      pose: t => P(0, 90, track([[0, 45], [1.2, 0]])(t), track([[0, 0], [1.2, 0], [3.4, 50], [5.6, -50], [7.5, 0]])(t)),
      cam: wrist(-110, 30, 500), readout },
    { dur: 4.5, mode: 'shaded', blend: 1.2,
      head: 'A <em>coupled</em> wrist, untangled in software.', sub: 'Next: why every motor lives at the shoulder.',
      pose: t => P(-10, track([[0, 90], [4.5, 60]])(t), track([[0, 0], [1.5, 40], [3, -30], [4.5, 0]])(t), track([[0, 0], [2.2, 35], [4.5, -20]])(t)),
      cam: t => ({ focus: [0, 0, 580], dir: orbit(-140 + 10 * t, 14), dist: 2350, lift: 0.04 }) },
  ],
};

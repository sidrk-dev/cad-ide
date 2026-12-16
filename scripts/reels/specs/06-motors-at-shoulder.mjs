// Reel 6: why every motor lives at the shoulder (low inertia).
import { track, P, orbit, C, card } from './common.mjs';

const MOTORS = { groups: { 1: C.orange, 3: C.orange, 7: C.teal, 13: C.blue }, names: { housing: C.orange, J1elbowCan: C.grey, J1elbowFace: C.grey } };
const FORE = { groups: { 5: '#9fc3f0', 10: '#9fc3f0', 14: '#9fc3f0', 16: '#9fc3f0' } };

export default {
  name: 'motors-at-shoulder',
  beats: [
    { dur: 3.5, mode: 'shaded', head: 'Where are this arm’s <em>motors?</em>',
      pose: t => P(track([[0, -30], [1.7, 20], [3.5, -10]])(t), track([[0, 40], [1.7, 110], [3.5, 60]])(t), track([[0, 0], [3.5, -30]])(t)),
      cam: t => ({ focus: [0, 0, 580], dir: orbit(-140 + 6 * t, 14), dist: 2350, lift: 0.04 }) },
    { dur: 6.5, mode: 'xray', tint: MOTORS, blend: 1.2,
      head: 'Every motor sits <em>at the shoulder</em> or below.', sub: 'Turntable and shoulder in the base. Elbow, wrist pitch and wrist yaw just above it.',
      pose: t => P(0, track([[0, 60], [6.5, 40]])(t)),
      cam: t => ({ focus: [0, 0, 200], dir: orbit(-150 + 3 * t, 12), dist: 1200, lift: 0.0 }) },
    { dur: 7.5, mode: 'xray', tint: FORE, blend: 1.4,
      head: 'Mass far out is <em>expensive.</em>', sub: 'Inertia grows with distance squared: twice as far out costs four times as much.',
      pose: t => P(track([[0, 0], [1.6, 0], [3.6, -35], [5.6, 25], [7.5, 0]])(t), 70),
      cam: t => ({ focus: [0, 0, 580], dir: orbit(-160 + 4 * t, 12), dist: 2350, lift: 0.04 }),
      readout: () => card('MOTORS ON THE FOREARM', '0') },
    { dur: 7.5, mode: 'xray', tint: MOTORS, cords: true, cordRadius: 3,
      head: 'Ropes carry the motion <em>instead.</em>', sub: 'The forearm is just tubes, pulleys and rope: light and fast.',
      pose: t => { const s = Math.min(1, t / 1.5); return P(-25 * s * Math.sin(t * 1.1), 70 + 45 * s * Math.sin(t * 0.8), 45 * s * Math.sin(t * 1.4), 35 * s * Math.sin(t * 1.2)); },
      cam: t => ({ focus: [0, 0, 580], dir: orbit(-150 + 8 * t, 14), dist: 2350, lift: 0.04 }) },
    { dur: 4.5, mode: 'shaded', blend: 1.2,
      head: 'Light arm. <em>Small motors.</em> Fast moves.', sub: 'Follow for the full build.',
      pose: t => { const tt = t + 7.5; return P(-25 * Math.sin(tt * 1.1) * (1 - t / 4.5), 70 + 45 * Math.sin(tt * 0.8) * (1 - t / 4.5), 0, 0); },
      cam: t => ({ focus: [0, 0, 580], dir: orbit(-90 + 6 * t, 14), dist: 2350, lift: 0.04 }) },
  ],
};

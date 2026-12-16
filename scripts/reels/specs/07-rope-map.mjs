// Reel 7: a fast hook — every rope in the arm, colour-coded, while it moves.
import { P, orbit, C } from './common.mjs';

const ALL = { groups: { 1: C.orange, 3: C.orange, 7: C.teal, 13: C.blue } };
const dance = t => { const s = Math.min(1, t / 1.2); return P(-28 * s * Math.sin(t * 0.9), 75 + 50 * s * Math.sin(t * 0.7 - 0.5), 50 * s * Math.sin(t * 1.3), 45 * s * Math.sin(t * 1.1 + 1)); };

export default {
  name: 'rope-map',
  beats: [
    { dur: 3, mode: 'shaded', head: 'This robot arm is <em>rope-driven.</em>',
      pose: dance, cam: t => ({ focus: [0, 0, 580], dir: orbit(-130 + 8 * t, 14), dist: 2350, lift: 0.04 }) },
    { dur: 4.5, mode: 'xray', tint: ALL, cords: true, cordRadius: 3.2, blend: 0.6,
      head: '<em style="color:#e8892f">Orange</em> moves the shoulder and elbow.',
      pose: t => dance(t + 3), cam: t => ({ focus: [0, 0, 580], dir: orbit(-106 + 8 * t, 14), dist: 2350, lift: 0.04 }) },
    { dur: 4.5, mode: 'xray', tint: ALL, cords: true, cordRadius: 3.2,
      head: '<em style="color:#12b3a0">Teal</em> pitches the wrist.',
      pose: t => dance(t + 7.5), cam: t => ({ focus: [0, 0, 580], dir: orbit(-70 + 8 * t, 14), dist: 2350, lift: 0.04 }) },
    { dur: 4.5, mode: 'xray', tint: ALL, cords: true, cordRadius: 3.2,
      head: '<em style="color:#3b82e6">Blue</em> turns the tool.',
      pose: t => dance(t + 12), cam: t => ({ focus: [0, 0, 580], dir: orbit(-34 + 8 * t, 14), dist: 2350, lift: 0.04 }) },
    { dur: 4.5, mode: 'xray', tint: ALL, cords: true, cordRadius: 3.2,
      head: '5 motors. <em>None past the shoulder.</em>', sub: 'Every rope explained in this series.',
      pose: t => dance(t + 16.5), cam: t => ({ focus: [0, 0, 580], dir: orbit(2 + 8 * t, 14), dist: 2350, lift: 0.04 }) },
  ],
};

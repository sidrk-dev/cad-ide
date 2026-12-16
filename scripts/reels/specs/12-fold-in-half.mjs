// Reel 12: short satisfying loop — the arm folds in half and back (loops cleanly: ends where it starts).
import { track, P, orbit, C, card, fmt } from './common.mjs';

const fold = track([[0, 0], [0.6, 0], [3.6, 170], [4.6, 170], [7.6, 0], [8.2, 0]]);
const wrist = track([[0, 0], [0.6, 0], [3.6, -20], [4.6, -20], [7.6, 0], [8.2, 0]]);
const cam = t => ({ focus: [0, 0, 560], dir: orbit(-160 + 9 * t, 10), dist: 2300, lift: 0.03 });

export default {
  name: 'fold-in-half',
  beats: [
    { dur: 8.2, mode: 'shaded', head: 'It folds <em>in half.</em>',
      pose: t => P(0, fold(t), wrist(t)), cam, readout: (t, p) => card('ELBOW', `${fmt(p.f)}°`) },
    { dur: 8.2, mode: 'xray', cords: true, cordRadius: 3, tint: { groups: { 1: C.orange, 3: C.orange, 7: C.teal, 13: C.blue, 4: C.orange, 6: C.orange } }, cut: true,
      head: 'Ropes and all.', sub: '170° of elbow travel, no pin in the way.',
      pose: t => P(0, fold(t), wrist(t)), cam: t => cam(t + 8.2), readout: (t, p) => card('ELBOW', `${fmt(p.f)}°`) },
  ],
};

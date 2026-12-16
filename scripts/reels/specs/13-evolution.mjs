// Reel 13: six revisions of the arm, R3 → R8, straight from each revision's CAD.
import { track, P, orbit, card } from './common.mjs';

const models = (await (await fetch('http://127.0.0.1:4173/api/models')).json());
const list = models.models || models;
const count = id => (list.find(m => m.id === id) || {}).count ?? (list.find(m => m.id === id) || {}).partCount ?? '?';

const REVS = [
  ['R3/meshes', 'R3', 'Rope capstans at the shoulder (6:1) and elbow (3:1).'],
  ['R4/mesh', 'R4', 'Motors moved down onto the base to lighten the arm.'],
  ['R5/mesh', 'R5', 'A slimmer base: 247 mm wide instead of 431.'],
  ['R6/mesh', 'R6', 'A new elbow linkage with metal cranks.'],
  ['R7/mesh', 'R7', 'Wrist pitch and yaw driven from the shoulder.'],
];
const spin = (az0) => (t, fit) => ({ focus: fit.target, dir: orbit(az0 + 9 * t, 14), dist: fit.dist * 1.4, lift: 0.07 });

export default {
  name: 'evolution',
  beats: [
    ...REVS.map(([id, rev, sub], i) => ({
      dur: 4.2, mode: 'shaded', model: id, cut: true,
      head: `${i === 0 ? 'Six versions in. ' : ''}<em>${rev}</em> · ${count(id)} parts`, sub,
      pose: () => P(), cam: spin(-140 + i * 8),
    })),
    { dur: 6, mode: 'shaded', model: 'R8/mesh', cut: true,
      head: `<em>R8</em> · ${count('R8/mesh')} parts`, sub: 'A rolling crossed-link elbow. Every joint rope-driven, no motor past the shoulder.',
      pose: t => P(track([[0, 0], [6, -15]])(t), track([[0, 20], [3, 130], [6, 60]])(t), track([[0, 0], [6, -25]])(t)),
      cam: t => ({ focus: [0, 0, 580], dir: orbit(-100 + 9 * t, 14), dist: 2350, lift: 0.04 }) },
    { dur: 4.5, mode: 'xray', cords: true, cordRadius: 3, tint: { groups: { 1: '#e8892f', 3: '#e8892f', 7: '#12b3a0', 13: '#3b82e6' } },
      head: 'Each version <em>fixed what the last one taught me.</em>', sub: 'Follow along for R9.',
      pose: t => P(-15, track([[0, 60], [4.5, 110]])(t), track([[0, -25], [4.5, 10]])(t), track([[0, 0], [4.5, 30]])(t)),
      cam: t => ({ focus: [0, 0, 580], dir: orbit(-46 + 9 * t, 14), dist: 2350, lift: 0.04 }) },
  ],
};

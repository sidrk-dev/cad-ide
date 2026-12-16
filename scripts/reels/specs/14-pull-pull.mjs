// Reel 14: a rope can only pull — every joint uses an opposed (antagonistic) pair.
import { track, P, orbit, SIDE, C } from './common.mjs';

const GHOST = '#c9ccd1';
const ROUTES = ['Shoulder', 'Elbow', 'Pitch', 'Yaw', 'Tool'];
const pair = name => Object.fromEntries(ROUTES.flatMap(r => r === name
  ? [[`${r}+`, C.red], [`${r}-`, C.blue]] : [[`${r}+`, GHOST], [`${r}-`, GHOST]]));

export default {
  name: 'pull-pull',
  beats: [
    { dur: 3.5, mode: 'shaded', head: 'A rope can <em>only pull.</em>', sub: 'You can’t push on a string.',
      pose: t => P(0, 90, track([[0, 0], [1.7, 50], [3.5, -30]])(t)),
      cam: t => ({ focus: 'WristSheave', dir: orbit(-150 + 3 * t, 16), dist: 820, lift: -0.04 }) },
    { dur: 8, mode: 'xray', cords: true, cordRadius: 2.6, cordColors: pair('Pitch'), blend: 1,
      head: 'So every joint gets <em>two.</em>', sub: 'Red pulls the wrist one way. Blue pulls it back.',
      pose: t => P(0, 90, track([[0, -30], [2, 60], [4.5, -60], [6.5, 40], [8, 0]])(t)),
      cam: t => ({ focus: 'WristSheave', dir: orbit(-160 + 3 * t, 14), dist: 640, lift: -0.06 }) },
    { dur: 7.5, mode: 'xray', cords: true, cordRadius: 2.6, cordColors: pair('Yaw'), tint: { groups: { 16: '#9fc3f0', 14: '#9fc3f0' } },
      head: 'Same for <em>yaw.</em>', sub: 'Both lines are preloaded against each other, so neither ever goes slack.',
      pose: t => P(0, 90, 0, track([[0, 0], [2.2, 50], [4.8, -50], [7.5, 0]])(t)),
      cam: t => ({ focus: 'WristSheave', dir: orbit(-120 + 3 * t, 26), dist: 600, lift: -0.06 }) },
    { dur: 7.5, mode: 'xray', cords: true, cordRadius: 2.4, cordColors: pair('Elbow'), blend: 1.3,
      head: 'And the <em>elbow.</em>', sub: 'Two block-and-tackles, pulling against each other.',
      pose: t => P(0, track([[0, 40], [3.5, 140], [7.5, 50]])(t)),
      cam: () => ({ focus: 'Cross001Pin', dir: [1, 0.05, 0.12], dist: 860, lift: -0.02 }) },
    { dur: 4.5, mode: 'shaded', blend: 1.2,
      head: 'Pull–pull: an <em>antagonistic</em> pair.', sub: 'The same trick as your biceps and triceps.',
      pose: t => P(-10, track([[0, 50], [2.2, 120], [4.5, 70]])(t), track([[0, 0], [4.5, -25]])(t)),
      cam: t => ({ focus: [0, 0, 580], dir: orbit(-140 + 10 * t, 14), dist: 2350, lift: 0.04 }) },
  ],
};

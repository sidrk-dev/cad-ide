// Reel 16: anatomy — every joint, one at a time, with the moving chain tinted.
import { track, P, orbit, C, card, fmt } from './common.mjs';

const tintOf = (groups, color) => ({ groups: Object.fromEntries(groups.map(g => [g, color])) });
const SHOULDER = tintOf([2, 3, 4, 5, 6, 7, 10, 13, 14, 16], C.orange);
const ELBOW = tintOf([4, 5, 6, 10, 14, 16], C.teal);
const PITCH = tintOf([10, 14, 16], C.blue);
const YAW = tintOf([14], C.red);
const BASE = tintOf([0, 1, 11, 12], C.gold);
const full = (az, rate = 4, dist = 2500) => t => ({ focus: [0, 0, 560], dir: orbit(az + rate * t, 14), dist, lift: 0.0 });
const wrist = (az, el = 18, dist = 620) => t => ({ focus: 'WristSheave', dir: orbit(az + 2 * t, el), dist, lift: -0.06 });
const one = (k, key) => (t, p) => card(k, fmt(p[key]) + '°');

export default {
  name: 'joint-by-joint',
  beats: [
    { dur: 3, mode: 'shaded', head: 'How does a robot arm <em>move?</em>', sub: 'One joint at a time.',
      pose: t => P(0, track([[0, 50], [3, 70]])(t), -20), cam: full(-150, 5) },
    { dur: 6, mode: 'shaded', tint: SHOULDER, blend: 1,
      head: 'Joint 1: the <em>shoulder.</em>', sub: 'Swings everything above it forward and back.',
      pose: t => P(track([[0, 0], [2, -35], [4.2, 40], [6, 0]])(t), 70, -20), cam: full(-160, 3), readout: one('SHOULDER', 'q') },
    { dur: 6, mode: 'shaded', tint: ELBOW,
      head: 'Joint 2: the <em>elbow.</em>', sub: 'Folds the forearm. Built from crossed bars instead of a hinge.',
      pose: t => P(0, track([[0, 70], [2.4, 150], [4.6, 25], [6, 70]])(t), -20), cam: full(-165, 3), readout: one('ELBOW', 'f') },
    { dur: 5.5, mode: 'shaded', tint: PITCH,
      head: 'Joint 3: wrist <em>pitch.</em>', sub: 'Tilts the tool up and down.',
      pose: t => P(0, 90, track([[0, -20], [2, 60], [4, -60], [5.5, 0]])(t)), cam: wrist(-150, 18, 700), readout: one('WRIST PITCH', 'u') },
    { dur: 5.5, mode: 'xray', tint: YAW,
      head: 'Joint 4: wrist <em>yaw.</em>', sub: 'Turns the tool side to side.',
      pose: t => P(0, 90, 0, track([[0, 0], [2, 55], [4, -55], [5.5, 0]])(t)), cam: t => ({ focus: 'YawDriven', dir: orbit(-160 + 2 * t, 62), dist: 700, lift: -0.04 }), readout: one('WRIST YAW', 'side') },
    { dur: 5, mode: 'shaded', tint: BASE, blend: 1.2,
      head: 'Joint 5: the <em>turntable.</em>', sub: 'The whole arm spins on a big bearing in the base.',
      pose: t => P(0, track([[0, 90], [2, 145], [5, 145]])(t), track([[0, 0], [5, -20]])(t)), cam: t => ({ focus: [0, 0, 330], dir: orbit(-155 + 4 * t, 26), dist: 1900, lift: 0 }) },
    { dur: 4.5, mode: 'shaded', blend: 1.2,
      head: '5 joints. <em>5 motors.</em>', sub: 'All of them at the shoulder or below. Follow for how.',
      pose: t => P(-20 * Math.sin(t * 1.3), 80 + 40 * Math.sin(t * 1.1), 35 * Math.sin(t * 1.7), 30 * Math.sin(t * 1.4)),
      cam: t => ({ focus: [0, -380, 560], dir: orbit(-175 + 5 * t, 14), dist: 3100, lift: 0 }) },
  ],
};

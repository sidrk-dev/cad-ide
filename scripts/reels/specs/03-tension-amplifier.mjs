// Reel 3: the elbow's block-and-tackle tension amplifier (LIMS / AMBIDEX style).
import { track, P, orbit, C, card, fmt } from './common.mjs';

const kin = await (await fetch('http://127.0.0.1:4173/api/kinematics?model=R8%2Fmesh')).json();
const consts = (kin.kinematics || kin).constants;
// spans that cross the joint between the upper-arm and forearm sheave blocks
const route = consts.cords.routes['Elbow+'];
const STRANDS = route.wheels.slice(1).filter((w, i) => w[0] !== route.wheels[i][0]).length;
const reelDeg = f => { const t = f * 4, j = Math.min(Math.floor(t), consts.reel.length - 2); return consts.reel[j] + (consts.reel[j + 1] - consts.reel[j]) * (t - j); };

const TINT = { groups: { 3: C.orange, 4: '#c9ccd1', 6: '#c9ccd1' } };
const PLUS_X = [1, 0.05, 0.12];

export default {
  name: 'tension-amplifier', strands: STRANDS,
  beats: [
    { dur: 3.5, mode: 'shaded', head: `How do you make a rope <em>${STRANDS}× stronger?</em>`,
      pose: t => P(0, track([[0, 30], [1.8, 140], [3.5, 60]])(t), track([[0, 0], [3.5, -20]])(t)),
      cam: t => ({ focus: 'Cross001Pin', dir: orbit(20 + 8 * t, 12), dist: 1500, lift: 0.08 }) },
    { dur: 7, mode: 'xray', tint: TINT, cords: true, cordRadius: 2.2, blend: 1.3,
      head: 'Loop it like a <em>block and tackle.</em>', sub: 'The elbow rope runs back and forth between pulleys on both sides of the joint.',
      pose: t => P(0, track([[0, 60], [7, 75]])(t), track([[0, -20], [7, 0]])(t)),
      cam: t => ({ focus: 'Cross001Pin', dir: PLUS_X, dist: 860, lift: -0.04 + 0.005 * t }) },
    { dur: 8.5, mode: 'xray', tint: TINT, cords: true, cordRadius: 2.2,
      head: `<em>${STRANDS} strands</em> share the load.`, sub: `So the joint feels about ${STRANDS}× the rope’s tension (minus friction).`,
      pose: t => P(0, track([[0, 75], [0.8, 75], [7.5, 150], [8.5, 150]])(t)),
      cam: t => ({ focus: 'Cross001Pin', dir: PLUS_X, dist: 860, lift: -0.02 }),
      readout: (t, p) => card('STRANDS', STRANDS) + card('PULL', `≈${STRANDS}×`) + card('ELBOW', `${fmt(p.f)}°`) },
    { dur: 8, mode: 'xray', tint: TINT, cords: true, cordRadius: 2.6, blend: 1.4,
      head: 'One reel. <em>Two tackles.</em>', sub: 'One side takes rope in while the other pays it out, so the elbow is held both ways with no slack.',
      pose: t => P(0, track([[0, 150], [7, 40], [8, 40]])(t)),
      cam: t => ({ focus: [0, 0, 300], dir: orbit(8 + 4 * t, 10), dist: 1300, lift: 0.0 }),
      readout: (t, p) => card('ELBOW REEL', `${fmt(reelDeg(p.f) / 360, 2)} turns`) + card('ELBOW', `${fmt(p.f)}°`) },
    { dur: 4.5, mode: 'shaded', blend: 1.2,
      head: 'Research arms like <em>LIMS</em> and <em>AMBIDEX</em> use this trick.', sub: 'Next: why the wrist ignores the elbow.',
      pose: t => P(-10, track([[0, 40], [2.2, 130], [4.5, 70]])(t), track([[0, 0], [4.5, -25]])(t)),
      cam: t => ({ focus: [0, 0, 580], dir: orbit(-130 + 10 * t, 14), dist: 2350, lift: 0.04 }) },
  ],
};

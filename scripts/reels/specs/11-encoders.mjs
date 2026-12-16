// Reel 11: joint-side magnetic encoders — measure where the joint is, not where the motor is.
import { track, P, orbit, SIDE, C, card, line, dot, label } from './common.mjs';

const ENC = [
  { magnet: 'magnet', label: 'shoulder' },
  { magnet: 'EMagnet', label: 'elbow (A)' },
  { magnet: 'EOutMagnet', label: 'elbow (B)' },
  { magnet: 'WMagn', label: 'wrist pitch' },
  { magnet: 'YawMag', label: 'wrist yaw' },
];
const MAG = Object.fromEntries(ENC.map(e => [e.magnet, C.red]));
const CHIPS = { chip: '#1f9d55', pcb: '#1f9d55', EChip: '#1f9d55', EBoard: '#1f9d55', EOutChip: '#1f9d55', EOutBoard: '#1f9d55', WChip: '#1f9d55', WBoard: '#1f9d55', YawChip: '#1f9d55', YawBoard: '#1f9d55' };
const TINT = { names: { ...CHIPS, ...MAG } };

async function callouts(h, which = ENC) {
  const w = await h.centers(which.map(e => e.magnet));
  const ok = which.map((e, i) => [e, w[i]]).filter(([, p]) => p);
  const s = await h.project(ok.map(([, p]) => p));
  let svg = '';
  ok.forEach(([e], i) => {
    const p = s[i], tx = p[0] < 540 ? p[0] + 170 : p[0] - 170, anchor = p[0] < 540 ? 'start' : 'end';
    const ty = p[1] - 30;
    svg += line(p, [tx, ty], C.ink, 3, 'opacity=".6"') + dot(p, 14, C.red) + label([tx + (anchor === 'start' ? 10 : -10), ty + 10], e.label, C.ink, 36, anchor);
  });
  return svg;
}
const full = t => ({ focus: [0, 0, 560], dir: orbit(-150 + 4 * t, 10), dist: 2300, lift: 0.02 });

export default {
  name: 'encoders',
  beats: [
    { dur: 3.5, mode: 'shaded', head: 'Ropes stretch. So I <em>measure at the joint.</em>',
      pose: t => P(track([[0, -20], [3.5, 10]])(t), track([[0, 30], [3.5, 90]])(t), track([[0, 0], [3.5, -20]])(t)), cam: full },
    { dur: 8, mode: 'xray', tint: TINT, blend: 1.2,
      head: '<em>5 magnetic encoders.</em>', sub: 'A magnet on the moving part, a sensor chip on the fixed part, right at each joint.',
      pose: t => P(10, track([[0, 90], [8, 70]])(t), track([[0, -20], [8, 0]])(t)), cam: full,
      overlay: (t, h) => t > 1 ? callouts(h) : '' },
    { dur: 8, mode: 'xray', tint: TINT, cut: true,
      head: 'The elbow gets <em>two.</em>', sub: 'It has two pivots, one at each end of a crossed link. Each gets its own encoder.',
      pose: t => P(0, track([[0, 40], [4, 150], [8, 60]])(t)),
      cam: () => ({ focus: 'Cross000Pin', dir: SIDE, dist: 1500, ortho: 330, lift: 0.09 }),
      overlay: (t, h) => callouts(h, ENC.filter(e => e.label.startsWith('elbow'))) },
    { dur: 7, mode: 'xray', tint: TINT, blend: 1.2,
      head: 'Why not just count <em>motor turns?</em>', sub: 'Under load the ropes stretch a little. The joint encoder sees the angle you actually got.',
      pose: t => P(0, 90, track([[0, 0], [2, 45], [4.5, -45], [7, 0]])(t), track([[0, 0], [3, 40], [6, -30], [7, 0]])(t)),
      cam: t => ({ focus: 'WristSheave', dir: orbit(-140 + 3 * t, 18), dist: 800, lift: -0.04 }),
      overlay: (t, h) => callouts(h, ENC.filter(e => e.label.startsWith('wrist'))) },
    { dur: 4.5, mode: 'shaded', blend: 1.2,
      head: 'The motor says where it wants to be. <em>The joint says where it is.</em>', sub: 'Follow for the full build.',
      pose: t => P(-10, track([[0, 90], [4.5, 50]])(t), track([[0, 0], [4.5, -20]])(t)),
      cam: t => ({ focus: [0, 0, 580], dir: orbit(-140 + 10 * t, 14), dist: 2350, lift: 0.04 }) },
  ],
};

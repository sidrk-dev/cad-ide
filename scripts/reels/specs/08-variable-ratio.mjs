// Reel 8: the elbow's variable gear ratio, plotted live from the reel table.
import { track, P, orbit, SIDE, C, card, fmt, line, dot, label, poly, intersect } from './common.mjs';

const kin = await (await fetch('http://127.0.0.1:4173/api/kinematics?model=R8%2Fmesh')).json();
const c = (kin.kinematics || kin).constants;
const R = c.reel; // reel angle (deg) sampled every 0.25° of elbow flexion
const reelDeg = f => { const t = f * 4, j = Math.min(Math.floor(t), R.length - 2); return R[j] + (R[j + 1] - R[j]) * (t - j); };
const ratio = f => { const a = Math.max(0, f - 2), b = Math.min(180, f + 2); return (reelDeg(b) - reelDeg(a)) / (b - a); };
const SAMPLES = Array.from({ length: 171 }, (_, i) => i + 5);
const PEAK = SAMPLES.reduce((m, f) => ratio(f) > ratio(m) ? f : m, 5);
const PEAK_R = ratio(PEAK), LOW_R = Math.min(ratio(5), ratio(175));

// graph card geometry (screen px)
const G = { x: 70, y: 500, w: 940, h: 400, f0: 0, f1: 180, r0: 5, r1: 12.5 };
const gx = f => G.x + 90 + (f - G.f0) / (G.f1 - G.f0) * (G.w - 130);
const gy = r => G.y + G.h - 60 - (r - G.r0) / (G.r1 - G.r0) * (G.h - 110);
function graph(f, { mark = false } = {}) {
  let s = `<rect x="${G.x}" y="${G.y}" width="${G.w}" height="${G.h}" rx="28" fill="rgba(250,248,243,.92)" stroke="rgba(21,25,31,.08)"/>`;
  for (const r of [6, 8, 10, 12]) s += line([gx(0), gy(r)], [gx(180), gy(r)], 'rgba(21,25,31,.08)', 2) + label([gx(0) - 16, gy(r) + 10], `${r}:1`, C.grey, 24, 'end');
  for (const a of [0, 90, 180]) s += label([gx(a), G.y + G.h - 22], `${a}°`, C.grey, 24, 'middle');
  s += label([G.x + 30, G.y + 52], 'ELBOW GEAR RATIO', C.ink, 28);
  s += poly(SAMPLES.map(a => [gx(a), gy(ratio(a))]), 'rgba(21,25,31,.18)', 6);
  const upto = SAMPLES.filter(a => a <= f).map(a => [gx(a), gy(ratio(a))]);
  s += poly(upto, C.orange, 8);
  if (mark) s += line([gx(PEAK), gy(PEAK_R)], [gx(PEAK), gy(G.r0)], C.red, 3, 'stroke-dasharray="8 8"') + label([gx(PEAK) + 14, gy(PEAK_R) - 18], `${PEAK_R.toFixed(1)}:1 at ${PEAK}°`, C.red, 30);
  const ff = Math.min(175, Math.max(5, f));
  s += dot([gx(ff), gy(ratio(ff))], 16, C.orange);
  return s;
}
const PINS = ['Cross000Pin', 'Cross001Pin', 'Cross100Pin', 'Cross101Pin'];
async function lever(h) {
  const w = await h.centers(PINS); if (w.some(x => !x)) return '';
  const [a0, a1, b0, b1] = await h.project(w);
  const p = intersect([a0, a1], [b0, b1]);
  let s = line(a0, a1, C.orange, 10) + line(b0, b1, C.orange, 10) + line(a0, b0, C.ink, 10) + line(a1, b1, C.blue, 10);
  if (p) s += dot(p, 16, C.red);
  for (const q of [a0, a1, b0, b1]) s += dot(q, 11, '#fff', C.ink, 4);
  return s;
}
const side = (lift = 0.15) => () => ({ focus: 'Cross000Pin', dir: SIDE, dist: 1500, ortho: 520, lift });
const TINT = { groups: { 3: C.orange, 4: C.orange, 6: C.orange } };

export default {
  name: 'variable-ratio', peak: PEAK, peakRatio: PEAK_R, lowRatio: LOW_R,
  beats: [
    { dur: 3.5, mode: 'shaded', head: 'This elbow’s gear ratio <em>changes as it bends.</em>',
      pose: t => P(0, track([[0, 10], [3.5, 120]])(t)),
      cam: t => ({ focus: 'Cross001Pin', dir: orbit(-155 + 6 * t, 10), dist: 1600, lift: 0.06 }) },
    { dur: 9, mode: 'xray', tint: TINT, cords: true, cordRadius: 2.2, blend: 1.2,
      head: 'Watch the <em>ratio</em> as it folds.', sub: 'Elbow reel turns per elbow turn, straight from the CAD.',
      pose: t => P(0, track([[0, 120], [1.2, 5], [8.6, 170], [9, 170]])(t)), cam: side(),
      overlay: async (t, h, p) => graph(t < 1.2 ? 0 : p.f),
      readout: (t, p) => card('ELBOW', `${fmt(p.f)}°`) + card('RATIO', `${ratio(Math.min(175, Math.max(5, p.f))).toFixed(1)}:1`) },
    { dur: 7, mode: 'xray', tint: TINT, cords: true, cordRadius: 2.2, cut: true,
      head: `Peak <em>${PEAK_R.toFixed(0)}:1</em> at ${PEAK}°.`, sub: 'Right where the forearm sticks straight out and gravity pulls hardest.',
      pose: t => P(0, track([[0, 170], [2.5, PEAK], [7, PEAK]])(t)), cam: side(),
      overlay: async (t, h, p) => graph(180, { mark: t > 2.2 }),
      readout: (t, p) => card('ELBOW', `${fmt(p.f)}°`) + card('RATIO', `${ratio(Math.min(175, Math.max(5, p.f))).toFixed(1)}:1`) },
    { dur: 7.5, mode: 'xray', tint: TINT, cut: true,
      head: 'Where does it come from?', sub: 'The pivot (red) rolls as the joint folds, so the rope’s lever arm keeps changing.',
      pose: t => P(0, track([[0, PEAK], [3.7, 20], [7.5, 160]])(t)), cam: side(0.06),
      overlay: (t, h) => lever(h) },
    { dur: 4.5, mode: 'shaded', blend: 1.2,
      head: 'A gearbox made of <em>geometry.</em>', sub: 'Next: how I check thousands of poses for collisions.',
      pose: t => P(-10, track([[0, 160], [2.2, 60], [4.5, 110]])(t), track([[0, 0], [4.5, -20]])(t)),
      cam: t => ({ focus: [0, 0, 580], dir: orbit(-140 + 10 * t, 14), dist: 2350, lift: 0.04 }) },
  ],
};

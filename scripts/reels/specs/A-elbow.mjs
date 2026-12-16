// Flagship A: the elbow with no hinge — crossed bars, rolling ellipses, 180° fold, ropes that ignore it, variable ratio.
import { track, P, orbit, SIDE, C, card, fmt, line, dot, label, poly, intersect } from './common.mjs';

const kin = await (await fetch('http://127.0.0.1:4173/api/kinematics?model=R8%2Fmesh')).json();
const c = (kin.kinematics || kin).constants;
const PINS = ['Cross000Pin', 'Cross001Pin', 'Cross100Pin', 'Cross101Pin']; // link0 prox/dist, link1 prox/dist
const BARS = { groups: { 4: C.orange, 6: C.orange } };
const ROPES = { groups: { 4: '#d5d7db', 6: '#d5d7db', 7: C.teal, 10: C.teal, 13: C.blue } };

// ---- wrist-rope virtual wheels (from the kinematics constants)
const gap = f => { const ph = f * Math.PI / 360 - c.bias, ch = c.spacing * Math.cos(ph); return Math.sqrt(c.length ** 2 - ch ** 2) + 2 * c.setback * Math.cos(ph); };
const GAPS = Array.from({ length: 181 }, (_, f) => gap(f));
const SPREAD = Math.max(...GAPS) - Math.min(...GAPS);
// ---- elbow reel ratio (reel deg per elbow deg)
const R = c.reel;
const reelDeg = f => { const t = f * 4, j = Math.min(Math.floor(t), R.length - 2); return R[j] + (R[j + 1] - R[j]) * (t - j); };
const ratio = f => { const a = Math.max(0, f - 2), b = Math.min(180, f + 2); return (reelDeg(b) - reelDeg(a)) / (b - a); };
const SAMPLES = Array.from({ length: 171 }, (_, i) => i + 5);
const PEAK = SAMPLES.reduce((m, f) => ratio(f) > ratio(m) ? f : m, 5), PEAK_R = ratio(PEAK);
const END_R = Math.min(ratio(5), ratio(175));

let trail = [];
const ellipse = (f1, f2, sum, color, extra = '') => {
  const cx = (f1[0] + f2[0]) / 2, cy = (f1[1] + f2[1]) / 2, cc = Math.hypot(f2[0] - f1[0], f2[1] - f1[1]) / 2, a = sum / 2;
  if (a <= cc) return '';
  const b = Math.sqrt(a * a - cc * cc), ang = Math.atan2(f2[1] - f1[1], f2[0] - f1[0]) * 180 / Math.PI;
  return `<ellipse cx="${cx}" cy="${cy}" rx="${a}" ry="${b}" transform="rotate(${ang} ${cx} ${cy})" fill="none" stroke="${color}" ${extra}/>`;
};
async function linkage(h, { ic = false, trailOn = false, ellipses = 0, hinge = false } = {}) {
  const w = await h.centers(PINS); if (w.some(x => !x)) return '';
  const [a0, a1, b0, b1] = await h.project(w);
  let s = '';
  const p = intersect([a0, a1], [b0, b1]);
  const L = Math.hypot(a1[0] - a0[0], a1[1] - a0[1]);
  if (ellipses > 0 && p) {
    s += ellipse(a0, b0, L, C.ink, `stroke-width="5" stroke-dasharray="3 12" stroke-linecap="round" opacity="${ellipses}"`);
    s += ellipse(a1, b1, L, C.blue, `stroke-width="7" opacity="${ellipses}"`);
  }
  s += line(a0, b0, C.ink, 12) + line(a1, b1, C.blue, 12) + line(a0, a1, C.orange, 12) + line(b0, b1, C.orange, 12);
  if (ic && p) {
    if (trailOn) trail.push(p);
    s += poly(trail, C.red, 6, 'stroke-dasharray="2 12" opacity=".9"') + dot(p, 18, C.red);
  }
  for (const q of [a0, a1, b0, b1]) s += dot(q, 13, '#fff', C.ink, 5);
  return s;
}
async function wheels(h, p) {
  const half = p.f * Math.PI / 360, d = gap(p.f);
  const [a, b] = await h.project([[0, 0, c.upper], [0, d * Math.sin(half), c.upper + d * Math.cos(half)]]);
  return line(a, b, C.red, 6, 'stroke-dasharray="14 10"') + dot(a, 16, C.teal) + dot(b, 16, C.teal)
    + label([(a[0] + b[0]) / 2 + 28, (a[1] + b[1]) / 2 + 12], `${gap(p.f).toFixed(2)} mm`, C.red, 44);
}
// gear-ratio graph card
const G = { x: 70, y: 545, w: 940, h: 360, r0: 5, r1: 12.5 };
const gx = f => G.x + 90 + f / 180 * (G.w - 130), gy = r => G.y + G.h - 60 - (r - G.r0) / (G.r1 - G.r0) * (G.h - 110);
function graph(f, mark) {
  let s = `<rect x="${G.x}" y="${G.y}" width="${G.w}" height="${G.h}" rx="28" fill="rgba(250,248,243,.94)" stroke="rgba(21,25,31,.08)"/>`;
  for (const r of [6, 8, 10, 12]) s += line([gx(0), gy(r)], [gx(180), gy(r)], 'rgba(21,25,31,.08)', 2) + label([gx(0) - 16, gy(r) + 10], `${r}:1`, C.grey, 24, 'end');
  for (const a of [0, 90, 180]) s += label([gx(a), G.y + G.h - 22], `${a}°`, C.grey, 24, 'middle');
  s += label([G.x + 30, G.y + 50], 'MOTOR TURNS PER ELBOW TURN', C.ink, 26);
  s += poly(SAMPLES.map(a => [gx(a), gy(ratio(a))]), 'rgba(21,25,31,.16)', 6);
  s += poly(SAMPLES.filter(a => a <= f).map(a => [gx(a), gy(ratio(a))]), C.orange, 8);
  if (mark) s += line([gx(PEAK), gy(PEAK_R)], [gx(PEAK), gy(G.r0)], C.red, 3, 'stroke-dasharray="8 8"') + label([gx(PEAK) + 14, gy(PEAK_R) - 18], `${PEAK_R.toFixed(1)}:1`, C.red, 32);
  const ff = Math.min(175, Math.max(5, f));
  return s + dot([gx(ff), gy(ratio(ff))], 16, C.orange);
}

const side = (halfH = 300, lift = 0.09) => () => ({ focus: 'Cross000Pin', dir: SIDE, dist: 1500, ortho: halfH, lift });
const hero = (az, rate = 6, dist = 1700, lift = 0.1) => t => ({ focus: 'Cross000Pin', dir: orbit(az + rate * t, 12), dist, lift });

export default {
  name: 'A-elbow', spread: SPREAD, peak: PEAK, peakR: PEAK_R,
  beats: [
    { dur: 4, hook: true, mode: 'shaded', head: 'This elbow has <em>no hinge.</em>',
      pose: t => P(0, track([[0, 20], [2.2, 150], [4, 90]])(t), track([[0, 0], [4, -30]])(t)), cam: hero(-145, 7, 2300, 0.2),
      say: [[0, 'This robot elbow has <em>no hinge.</em>'], [2, 'And no, it’s not broken. 🙃']] },

    { dur: 8, kicker: '01 · THE TRICK', mode: 'xray', tint: BARS, cut: true,
      head: 'Two <em>crossed bars</em> instead.', sub: 'An anti-parallelogram: a four-bar linkage, twisted into an X.',
      pose: t => P(0, track([[0, 90], [1.4, 90], [8, 40]])(t), track([[0, -30], [8, 0]])(t)), cam: side(),
      overlay: (t, h) => t > 1.2 ? linkage(h) : '',
      say: [[0, 'Instead, the forearm hangs on <em>two crossed bars.</em>'], [3, 'Engineers call it an <em>anti-parallelogram.</em>'], [5.6, 'Everyone else calls it “wait, what?”']] },

    { dur: 11, kicker: '02 · THE PIVOT MOVES', mode: 'xray', tint: BARS, cut: true,
      head: 'The pivot <em>rolls.</em>', sub: 'The red dot is where the bars cross: the forearm’s instant pivot.',
      pose: t => P(0, track([[0, 40], [1, 40], [10.2, 170], [11, 170]])(t)), cam: side(),
      overlay: (t, h) => { if (t === 0) trail = []; return linkage(h, { ic: true, trailOn: true }); },
      say: [[0, 'The forearm turns about <em>where the bars cross.</em>'], [4.4, 'But that point <em>travels</em> as the elbow bends.'], [7.6, 'So the joint doesn’t spin on a pin. <em>It rolls.</em>']] },

    { dur: 9, kicker: '02 · THE PIVOT MOVES', mode: 'xray', tint: BARS, cut: true,
      head: 'Secretly: two <em>rolling ellipses.</em>', sub: 'Each ellipse has its foci on one pair of pins. They touch at the red dot.',
      pose: t => P(0, track([[0, 170], [4.5, 30], [9, 120]])(t)), cam: side(330),
      overlay: (t, h) => linkage(h, { ic: true, ellipses: Math.min(1, t / 1.2) }),
      say: [[0, 'Nerd alert 🤓'], [1.4, 'That motion is exactly <em>two ellipses rolling</em> on each other.'], [4.8, 'Like two egg-shaped gears… with no teeth. 🥚⚙️']] },

    { dur: 6.5, kicker: '03 · WHY BOTHER', mode: 'xray', tint: BARS, cut: true,
      head: 'Folds almost <em>180°.</em>', sub: 'And the middle stays wide open.',
      pose: t => P(0, track([[0, 120], [3, 170], [6.5, 60]])(t)), cam: side(330),
      overlay: (t, h) => linkage(h, { ic: true }),
      say: [[0, 'Payoff number one: it folds <em>almost 180 degrees.</em>'], [3.4, 'And the middle stays open, so ropes can run <em>straight through it.</em>']] },

    { dur: 10, kicker: '03 · WHY BOTHER', mode: 'xray', tint: ROPES, cords: true, cordRadius: 2.2, cut: true,
      head: 'The wrist ropes <em>don’t notice.</em>', sub: `The two wheels they cross between stay ${(Math.min(...GAPS)).toFixed(1)} mm apart, ±${(SPREAD / 2).toFixed(2)} mm, over the full fold.`,
      pose: t => P(0, track([[0, 60], [0.6, 60], [4.8, 10], [9.4, 170], [10, 170]])(t)), cam: side(330, 0.0),
      overlay: (t, h, p) => wheels(h, p),
      readout: (t, p) => card('ELBOW', `${fmt(p.f)}°`) + card('WRIST ROPE', `${(gap(p.f) - GAPS[0] >= 0 ? '+' : '')}${(gap(p.f) - GAPS[0]).toFixed(2)} mm`),
      say: [[0, 'Payoff two: the wrist ropes cross the elbow <em>between two wheels.</em>'], [4.2, `Bend it all the way: the gap changes <em>${SPREAD.toFixed(2)}&nbsp;mm.</em>`], [7.6, 'So the wrist barely even notices the elbow moving.']] },

    { dur: 10.5, kicker: '03 · WHY BOTHER', mode: 'xray', tint: { groups: { 3: C.orange, 4: C.orange, 6: C.orange } }, cords: true, cordRadius: 2.2, cut: true,
      head: 'Strongest <em>where it matters.</em>', sub: 'The rolling pivot changes the motor’s leverage as the elbow bends.',
      pose: t => P(0, track([[0, 170], [1, 170], [1.4, 5], [7, 170], [8.6, PEAK], [10.5, PEAK]])(t)), cam: side(520, -0.13),
      overlay: (t, h, p) => graph(t < 1.4 ? 0 : t < 7 ? p.f : 180, t > 8.4),
      readout: (t, p) => card('ELBOW', `${fmt(p.f)}°`) + card('RATIO', `${ratio(Math.min(175, Math.max(5, p.f))).toFixed(1)}:1`),
      say: [[0, 'Payoff three: the pivot moves, so <em>the gearing changes.</em>'], [4.2, `About ${END_R.toFixed(0)} to 1 near the ends…`], [7, `…and <em>${PEAK_R.toFixed(0)} to 1</em> around ${PEAK}°…`], [8.6, '…right where a level forearm fights gravity hardest.']] },

    { dur: 6, mode: 'shaded', blend: 1.4,
      head: 'No hinge. <em>Better</em> hinge.', sub: 'Next: the ropes that pull it.',
      pose: t => P(track([[0, 0], [6, -10]])(t), track([[0, PEAK], [2.4, 30], [4.6, 150], [6, 100]])(t), track([[0, 0], [6, -25]])(t)),
      cam: t => ({ focus: [0, 150, 560], dir: orbit(-150 + 7 * t, 14), dist: 3000, lift: 0.04 }),
      say: [[0, 'A rolling pivot, a 180-degree fold, and ropes that <em>barely notice it.</em>'], [3.4, 'Follow: next I’ll show the ropes that drive it.']] },
  ],
};

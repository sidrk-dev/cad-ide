// Reel 1: the anti-parallelogram (crossed four-bar) elbow.
import { track, P, orbit, SIDE, C, intersect, line, dot, label, poly } from './common.mjs';

const PINS = ['Cross000Pin', 'Cross001Pin', 'Cross100Pin', 'Cross101Pin']; // link0 prox/dist, link1 prox/dist
const LINKS = { groups: { 4: C.orange, 6: C.orange } };
let trail = [];

async function linkage(h, { ic = false, trailOn = false } = {}) {
  const w = await h.centers(PINS);
  if (w.some(x => !x)) return '';
  const [a0, a1, b0, b1] = await h.project(w);
  let svg = '';
  svg += line(a0, b0, C.ink, 12);                 // upper arm (fixed link)
  svg += line(a1, b1, C.blue, 12);                // forearm (moving link)
  svg += line(a0, a1, C.orange, 12) + line(b0, b1, C.orange, 12);
  if (ic) {
    const p = intersect([a0, a1], [b0, b1]);
    if (p) {
      if (trailOn) trail.push(p);
      svg += poly(trail, C.red, 5, 'stroke-dasharray="2 12" opacity=".9"');
      svg += line(a0, p, C.orange, 3, 'stroke-dasharray="8 10" opacity=".7"') + line(b0, p, C.orange, 3, 'stroke-dasharray="8 10" opacity=".7"');
      svg += dot(p, 18, C.red);
    }
  }
  for (const p of [a0, a1, b0, b1]) svg += dot(p, 13, '#fff', C.ink, 5);
  return svg;
}

const side = (halfH = 300) => () => ({ focus: 'Cross000Pin', dir: SIDE, dist: 1500, ortho: halfH, lift: 0.09 });

export default {
  name: 'antiparallelogram',
  beats: [
    { dur: 3.5, mode: 'shaded', head: 'This elbow has <em>no hinge pin.</em>',
      pose: t => P(0, track([[0, 20], [3.5, 150]])(t), track([[0, 0], [3.5, -30]])(t)),
      cam: t => ({ focus: 'Cross000Pin', dir: orbit(-150 + 8 * t, 12), dist: 1700, lift: 0.1 }) },
    { dur: 6.5, mode: 'xray', tint: LINKS, blend: 1.2,
      head: 'Two <em>crossed links</em> instead.', sub: 'An anti-parallelogram: a four-bar linkage with its links crossed.',
      pose: t => P(0, track([[0, 150], [1.5, 150], [6.5, 40]])(t), track([[0, -30], [6.5, 0]])(t)),
      cam: side(300), overlay: (t, h) => t > 1.2 ? linkage(h) : '' },
    { dur: 10, mode: 'xray', tint: LINKS, cut: true,
      head: 'The pivot <em>rolls.</em>', sub: 'The red dot is the instant centre: where the two links cross.',
      pose: t => P(0, track([[0, 40], [0.8, 40], [9.2, 170], [10, 170]])(t)),
      cam: side(300), overlay: (t, h) => { if (t === 0) trail = []; return linkage(h, { ic: true, trailOn: true }); } },
    { dur: 6.5, mode: 'xray', tint: LINKS, cords: true, cut: true,
      head: 'Folds almost <em>180°.</em>', sub: 'And the middle stays open, so the wrist ropes run straight through it.',
      pose: t => P(0, track([[0, 170], [3.2, 60], [6.5, 120]])(t)),
      cam: side(300), overlay: (t, h) => linkage(h, { ic: true }) },
    { dur: 4.5, mode: 'shaded', blend: 1.2,
      head: 'Part 2: how the <em>ropes</em> drive it.', sub: 'Follow along.',
      pose: t => P(-10, track([[0, 120], [2.2, 40], [4.5, 140]])(t), track([[0, 0], [4.5, -20]])(t)),
      cam: t => ({ focus: [0, 0, 580], dir: orbit(-140 + 10 * t, 14), dist: 2350, lift: 0.04 }) },
  ],
};

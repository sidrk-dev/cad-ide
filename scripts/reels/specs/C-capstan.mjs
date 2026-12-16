// Flagship C: the 8:1 rope capstan shoulder — ratio, why it doesn't slip (capstan equation), why not gears (backlash), backdrivability.
import { track, P, orbit, SIDE, C, card, fmt, line, dot, label } from './common.mjs';

const DROP = 103.09, R_DRUM = 90.64, R_PIN = 11.33, RATIO = 8, MU = 0.12, WRAPS = 3;
const GRIP = Math.exp(MU * 2 * Math.PI * WRAPS);
const TINT = { groups: { 1: C.orange }, names: { s25: C.gold } };
const rad = d => d * Math.PI / 180;

async function marks(h, q) {
  const td = rad(-q), tp = rad(RATIO * q);
  const drum = [[0, 0, 0], [0, -R_DRUM * Math.sin(td), R_DRUM * Math.cos(td)], [0, R_DRUM * Math.sin(td), -R_DRUM * Math.cos(td)]];
  const pin = [[0, 0, -DROP], [0, -(R_PIN + 4) * Math.sin(tp), -DROP + (R_PIN + 4) * Math.cos(tp)]];
  const [d0, d1, d2, p0, p1] = await h.project([...drum, ...pin]);
  return line(d2, d1, C.ink, 7, 'opacity=".5"') + line(d0, d1, C.orange, 10) + dot(d1, 15, C.orange)
    + line(p0, p1, C.red, 9) + dot(p1, 11, C.red) + dot(p0, 7, '#fff', C.ink, 3) + dot(d0, 9, '#fff', C.ink, 4);
}
async function radii(h, op) {
  const [d0, dr, p0, pr] = await h.project([[0, 0, 0], [0, -R_DRUM, 0], [0, 0, -DROP], [0, -R_PIN, -DROP]]);
  return `<g opacity="${op}">` + line(d0, dr, C.orange, 6, 'stroke-dasharray="10 8"') + label([(d0[0] + dr[0]) / 2, d0[1] - 18], `R ${R_DRUM.toFixed(1)} mm`, C.orange, 40, 'middle')
    + line(p0, pr, C.red, 6) + label([pr[0] + 24, pr[1] + 14], `R ${R_PIN.toFixed(1)} mm`, C.red, 40) + '</g>';
}
const readout = (t, p) => card('MOTOR', `${fmt(RATIO * p.q / 360, 2)} turns`) + card('ARM', `${fmt(p.q)}°`);
const side = (ortho = 230, lift = 0.035) => () => ({ focus: [0, 0, -45], dir: SIDE, dist: 1500, ortho, lift });

// capstan-equation card
function capstanCard(t) {
  const op = Math.min(1, t / 0.5), wraps = Math.min(WRAPS, Math.max(0, (t - 1.2) / 1.1));
  const grip = Math.exp(MU * 2 * Math.PI * wraps);
  const bar = (x, y, w, col) => `<rect x="${x}" y="${y}" width="${w}" height="46" rx="12" fill="${col}"/>`;
  return `<g opacity="${op}"><rect x="70" y="1020" width="940" height="400" rx="30" fill="rgba(21,25,31,.92)"/>
    <text x="110" y="1090" font-family="JetBrains Mono" font-size="30" font-weight="700" fill="#ffb066">CAPSTAN EQUATION</text>
    <text x="110" y="1170" font-family="Montserrat" font-size="62" font-weight="800" fill="#fff">T<tspan font-size="36" dy="12">load</tspan><tspan dy="-12"> = T</tspan><tspan font-size="36" dy="12">hold</tspan><tspan dy="-12"> × e</tspan><tspan font-size="40" dy="-26">μθ</tspan></text>
    <text x="110" y="1262" font-family="Montserrat" font-size="36" font-weight="700" fill="#cfd3da">wraps: ${wraps.toFixed(1)}   μ ≈ ${MU}</text>
    ${bar(110, 1300, 40, '#6b7480')}${bar(170, 1300, Math.min(800, 40 * grip), C.orange)}
    <text x="110" y="1395" font-family="Montserrat" font-size="34" font-weight="800" fill="#fff">grip ×${grip.toFixed(1)}</text></g>`;
}
// backlash diagram: driver tooth between two driven teeth; gear (with gap) vs rope (none)
function backlash(t) {
  const op = Math.min(1, t / 0.5);
  const drive = 46 * Math.sin(t * 2.4);          // driver displacement (px)
  const GAP = 22;
  const driven = Math.sign(drive) * Math.max(0, Math.abs(drive) - GAP); // follows only after the gap closes
  const lag = Math.abs(drive) <= GAP;
  const panel = (x, title, d1, d2, dead) => `
    <rect x="${x}" y="1030" width="440" height="380" rx="28" fill="rgba(250,248,243,.95)" stroke="rgba(21,25,31,.1)"/>
    <text x="${x + 30}" y="1085" font-family="JetBrains Mono" font-size="28" font-weight="700" fill="${C.ink}">${title}</text>
    <rect x="${x + 70 + d2}" y="1150" width="300" height="60" rx="10" fill="${C.ink}" opacity=".85"/>
    <rect x="${x + 110 + d2}" y="1210" width="44" height="50" fill="${C.ink}" opacity=".85"/><rect x="${x + 286 + d2}" y="1210" width="44" height="50" fill="${C.ink}" opacity=".85"/>
    <rect x="${x + 198 + d1}" y="1220" width="44" height="60" fill="${C.orange}"/><rect x="${x + 120 + d1}" y="1280" width="200" height="56" rx="10" fill="${C.orange}"/>
    <text x="${x + 30}" y="1385" font-family="Montserrat" font-size="32" font-weight="800" fill="${dead ? C.red : '#2b8a3e'}">${dead ? 'dead zone!' : 'moves instantly'}</text>`;
  return `<g opacity="${op}" transform="translate(-27 -280) scale(1.05 1.2)">${panel(70, 'GEAR TEETH', drive, driven, lag)}${panel(570, 'PRELOADED ROPE', drive, drive, false)}</g>`;
}

export default {
  name: 'C-capstan', grip: GRIP,
  beats: [
    { dur: 4, hook: true, mode: 'shaded', head: 'Zero gears. <em>8 : 1</em> anyway.',
      pose: t => P(track([[0, -30], [2, 30], [4, -5]])(t), 10), cam: t => ({ focus: [0, 0, -40], dir: orbit(-145 + 7 * t, 10), dist: 1700, lift: 0.12 }),
      say: [[0, 'This robot shoulder has <em>zero gears</em>…'], [2, '…and still gets an 8-to-1 reduction. 🤨']] },

    { dur: 8, kicker: '01 · THE PARTS', mode: 'xray', tint: TINT, cords: true, cordRadius: 1.8, cut: true,
      head: 'A rope and <em>two drums.</em>', sub: 'Small pinion on the motor (red). Big drum on the arm (gold).',
      pose: t => P(track([[0, 0], [2, 0], [5, 20], [8, 0]])(t), 10), cam: side(),
      overlay: async (t, h, p) => (t > 0.8 ? await marks(h, p.q) : '') + await radii(h, Math.min(1, Math.max(0, (t - 3.5) / 0.6))),
      say: [[0, 'It’s a <em>capstan drive</em>: one rope, a small pinion on the motor…'], [3.6, '…and a big drum on the arm, eight times the radius.']] },

    { dur: 10, kicker: '02 · THE RATIO', mode: 'xray', tint: TINT, cords: true, cordRadius: 1.8, cut: true,
      head: '<em>8 turns</em> in. 1 turn out.', sub: 'Watch the red mark spin while the gold one creeps.',
      pose: t => P(track([[0, 0], [1, 0], [9, 45], [10, 45]])(t), 10), cam: side(),
      overlay: (t, h, p) => marks(h, p.q), readout,
      say: [[0, 'Rope winds onto the pinion and off the drum at the same speed…'], [3.8, '…so the small one spins <em>8 times faster.</em>'], [6.6, 'One full motor turn moves the arm just 45°.']] },

    { dur: 11, kicker: '03 · WHY NO SLIP', mode: 'xray', tint: { groups: { 1: C.red } }, cords: true, cordRadius: 1.8, cut: true,
      head: 'Wraps make <em>grip.</em>', sub: `The rope wraps the pinion ${WRAPS}× in a helical groove.`,
      pose: t => P(track([[0, 45], [11, 25]])(t), 10),
      cam: () => ({ focus: [0, 0, -DROP], dir: SIDE, dist: 1500, ortho: 150, lift: -0.032 }),
      overlay: async (t, h) => {
        const wraps = Math.min(WRAPS, Math.max(0, (t - 1.2) / 1.1));
        const [c0, cr] = await h.project([[0, 0, -DROP], [0, R_PIN, -DROP]]);
        const r0 = Math.hypot(cr[0] - c0[0], cr[1] - c0[1]);
        const pts = []; for (let a = 0; a <= wraps * 360; a += 4) { const r = r0 * (1.05 + 0.13 * a / 360), th = (a - 90) * Math.PI / 180; pts.push([c0[0] + r * Math.cos(th), c0[1] + r * Math.sin(th)]); }
        const spiral = pts.length > 1 ? `<polyline points="${pts.map(p => p.map(x => x.toFixed(1)).join(',')).join(' ')}" fill="none" stroke="${C.orange}" stroke-width="12" stroke-linecap="round"/>` : '';
        return spiral + capstanCard(t);
      },
      say: [[0, 'Why doesn’t the rope just slip?'], [2, 'Every wrap multiplies friction. That’s the <em>capstan equation.</em>'], [6, `${WRAPS} wraps grip about <em>${GRIP.toFixed(0)}× harder.</em> Same trick sailors use to hold a ship. ⛵`]] },

    { dur: 11, kicker: '04 · WHY NOT GEARS', mode: 'xray', tint: TINT, cords: true, cordRadius: 1.8, cut: true,
      head: 'No teeth, <em>no backlash.</em>', sub: 'Gears need a tiny gap between teeth. Rope doesn’t.',
      pose: t => P(18 * Math.sin(t * 2.4), 10), cam: side(300, -0.065),
      overlay: t => backlash(t),
      say: [[0, 'Gears need a tiny gap between their teeth.'], [2.8, 'Reverse direction, and for a moment… <em>nothing happens.</em> That’s backlash.'], [7, 'A preloaded rope has no gap. It reverses <em>instantly.</em>']] },

    { dur: 8, kicker: '05 · BONUS', mode: 'shaded', blend: 1.2,
      head: 'You can <em>push it</em> by hand.', sub: 'Low friction both ways: the motor can feel the world pushing back.',
      pose: t => P(track([[0, 0], [1.5, 0], [3, 25], [4.2, 25], [5.6, -20], [8, 0]])(t), track([[0, 10], [8, 60]])(t), track([[0, 0], [8, -20]])(t)),
      cam: t => ({ focus: [0, 0, 300], dir: orbit(-150 + 5 * t, 12), dist: 2000, lift: 0.05 }),
      say: [[0, 'Bonus: it’s <em>backdrivable.</em> Shove the arm and the motor turns with it.'], [4.4, 'Great for safety, and for a robot that can <em>feel</em> what it touches.']] },

    { dur: 6, mode: 'shaded', blend: 1.2,
      head: 'Gears: clack clack. <em>Rope: 🤫</em>', sub: 'Next: how one rope pulls the elbow 6× harder.',
      pose: t => P(track([[0, 0], [2.5, -30], [6, 15]])(t), track([[0, 60], [3, 120], [6, 70]])(t), track([[0, -20], [6, 10]])(t)),
      cam: t => ({ focus: [0, 150, 560], dir: orbit(-160 + 7 * t, 14), dist: 3000, lift: 0.04 }),
      say: [[0, '8 to 1, no teeth, no backlash, and almost silent.'], [3.2, 'Follow for the elbow’s 6-strand rope trick.']] },
  ],
};

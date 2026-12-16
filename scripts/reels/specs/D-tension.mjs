// Flagship D: the elbow's 6-strand tension amplifier (block and tackle, LIMS / AMBIDEX style), driven both ways by one reel.
import { cablePaths } from '../../../public/cords.js';
import { computeR8GroupMatrices, reelTurn } from '../../../public/kinematics.js';
import { track, P, orbit, C, card, fmt, dot, line, label } from './common.mjs';

const kin = await (await fetch('http://127.0.0.1:4173/api/kinematics?model=R8%2Fmesh')).json();
const c = (kin.kinematics || kin).constants;
const route = c.cords.routes['Elbow+'];
const STRANDS = route.wheels.slice(1).filter((w, i) => w[0] !== route.wheels[i][0]).length;
const W = p => ({ q: p.q, f: p.f, w: p.q + p.f + p.u, side: p.side });
const paths = p => cablePaths(W(p), c, computeR8GroupMatrices(W(p), c));
// midpoints of the spans that cross the joint (long straight segments after the first)
const spans = (pts) => { const out = []; for (let i = 1; i < pts.length; i++) if (pts[i].distanceTo(pts[i - 1]) > 15) out.push(pts[i].clone().add(pts[i - 1]).multiplyScalar(0.5).toArray()); return out.slice(1, 1 + STRANDS); };
const reelTurns = f => (reelTurn(f, c) - reelTurn(0, c)) / 360;

const GHOST = '#d0d4da';
const ROUTES = ['Elbow', 'Pitch', 'Yaw', 'Shoulder', 'Tool'];
const ghostAll = Object.fromEntries(ROUTES.flatMap(r => [[`${r}+`, GHOST], [`${r}-`, GHOST]]));
const ONE = { ...ghostAll, 'Elbow+': C.orange };
const TWO = { ...ghostAll, 'Elbow+': C.red, 'Elbow-': C.blue };
const TINT = { groups: { 3: C.orange, 4: '#c9ccd1', 6: '#c9ccd1' } };
const PLUS_X = [1, 0.05, 0.12];
const side = (dist = 860, lift = -0.03) => () => ({ focus: 'Cross001Pin', dir: PLUS_X, dist, lift });

async function counter(h, p, upto, color = C.orange) {
  const mids = spans(paths(p)['Elbow+']); if (!mids.length) return '';
  const scr = await h.project(mids);
  return scr.slice(0, Math.floor(upto)).map((s, i) => `<circle cx="${s[0]}" cy="${s[1]}" r="30" fill="${color}" stroke="#fff" stroke-width="5"/>`
    + `<text x="${s[0]}" y="${s[1] + 12}" font-family="Montserrat" font-size="34" font-weight="900" fill="#fff" text-anchor="middle">${i + 1}</text>`).join('');
}
// schematic: upper-arm pulleys on top, forearm pulleys below, the rope zig-zagging between them
function tackle(t, upto, { y0 = 1000, pull = 0, note = '' } = {}) {
  const op = Math.min(1, t / 0.5), top = y0 + 110, bot = y0 + 300 - pull * 40, r = 34;
  const tops = [0, 1, 2, 3].map(i => [220 + i * 220, top]), bots = [0, 1, 2].map(i => [330 + i * 220, bot]);
  const seq = [tops[0], bots[0], tops[1], bots[1], tops[2], bots[2], tops[3]];
  let s = `<g opacity="${op}"><rect x="70" y="${y0}" width="940" height="${note ? 450 : 400}" rx="30" fill="rgba(250,248,243,.96)" stroke="rgba(21,25,31,.1)"/>
    <text x="110" y="${y0 + 55}" font-family="JetBrains Mono" font-size="26" font-weight="700" fill="${C.grey}">UPPER ARM PULLEYS</text>
    <text x="110" y="${bot + 85}" font-family="JetBrains Mono" font-size="26" font-weight="700" fill="${C.grey}">FOREARM PULLEYS</text>
    <rect x="160" y="${top - 52}" width="780" height="16" rx="8" fill="${C.ink}" opacity=".7"/><rect x="270" y="${bot + 36}" width="560" height="16" rx="8" fill="${C.ink}" opacity=".7"/>
    <line x1="120" y1="${top - r}" x2="${tops[0][0]}" y2="${top - r}" stroke="${C.orange}" stroke-width="10" stroke-linecap="round"/>
    <text x="96" y="${top - r + 10}" font-family="Montserrat" font-size="26" font-weight="800" fill="${C.orange}" text-anchor="end">reel</text>`;
  for (let i = 0; i < 6; i++) {
    const a = seq[i], b = seq[i + 1], on = i < upto;
    s += `<line x1="${a[0] + (i % 2 ? r : -r) * 0}" y1="${a[1]}" x2="${b[0]}" y2="${b[1]}" stroke="${on ? C.orange : '#c9ccd1'}" stroke-width="10" stroke-linecap="round"/>`;
  }
  for (const c of [...tops, ...bots]) s += `<circle cx="${c[0]}" cy="${c[1]}" r="${r}" fill="#fff" stroke="${C.ink}" stroke-width="8"/><circle cx="${c[0]}" cy="${c[1]}" r="8" fill="${C.ink}"/>`;
  for (let i = 0; i < Math.min(6, Math.floor(upto)); i++) {
    const a = seq[i], b = seq[i + 1], m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    s += `<circle cx="${m[0]}" cy="${m[1]}" r="28" fill="${C.orange}" stroke="#fff" stroke-width="5"/><text x="${m[0]}" y="${m[1] + 11}" font-family="Montserrat" font-size="32" font-weight="900" fill="#fff" text-anchor="middle">${i + 1}</text>`;
  }
  if (note) s += `<text x="110" y="${y0 + 425}" font-family="Montserrat" font-size="28" font-weight="600" fill="${C.grey}">${note}</text>`;
  return s + '</g>';
}
function mathCard(t) {
  const op = Math.min(1, t / 0.5), op2 = Math.min(1, Math.max(0, (t - 4.4) / 0.5));
  return `<g opacity="${op}"><rect x="70" y="1000" width="940" height="420" rx="30" fill="rgba(21,25,31,.92)"/>
    <text x="110" y="1070" font-family="JetBrains Mono" font-size="30" font-weight="700" fill="#ffb066">BLOCK AND TACKLE</text>
    <text x="110" y="1155" font-family="Montserrat" font-size="54" font-weight="800" fill="#fff">rope pulls <tspan fill="#ffb066">10 N</tspan></text>
    <text x="110" y="1235" font-family="Montserrat" font-size="54" font-weight="800" fill="#fff">joint feels <tspan fill="#ffb066">≈ ${STRANDS * 10} N</tspan></text>
    <text x="110" y="1330" font-family="Montserrat" font-size="40" font-weight="700" fill="#cfd3da" opacity="${op2}">but the reel winds ${STRANDS}× more rope 🧾</text>
    <text x="110" y="1385" font-family="Montserrat" font-size="30" font-weight="600" fill="#8a929c" opacity="${op2}">(ideal, before pulley friction)</text></g>`;
}
async function gravity(h, p, op) {
  const tip = (await h.centers(['WristSheave']))[0]; if (!tip) return '';
  const [a, b] = await h.project([tip, [tip[0], tip[1], tip[2] - 260]]);
  return `<g opacity="${op}">${line(a, b, C.red, 12)}<polygon points="${b[0] - 26},${b[1] - 10} ${b[0] + 26},${b[1] - 10} ${b[0]},${b[1] + 34}" fill="${C.red}"/>${label([b[0] + 40, b[1]], 'gravity', C.red, 44)}</g>`;
}

export default {
  name: 'D-tension', strands: STRANDS,
  beats: [
    { dur: 4, hook: true, mode: 'shaded', head: `Make one rope pull <em>${STRANDS}× harder.</em>`,
      pose: t => P(0, track([[0, 30], [2, 140], [4, 80]])(t), track([[0, 0], [4, -20]])(t)),
      cam: t => ({ focus: 'Cross001Pin', dir: orbit(20 + 8 * t, 12), dist: 1900, lift: 0.16 }),
      say: [[0, `How do you make one rope pull <em>${STRANDS} times harder?</em>`], [2.2, 'No, not by yelling at it. 📢']] },

    { dur: 8, kicker: '01 · THE PROBLEM', mode: 'shaded', cut: true,
      head: 'The elbow carries the <em>whole forearm.</em>', sub: 'Small motor, thin rope. Not a lot of pull to work with.',
      pose: t => P(-10, track([[0, 80], [2, 95], [8, 95]])(t), -5), cam: t => ({ focus: [0, 250, 450], dir: orbit(-165 + 2 * t, 10), dist: 2300, lift: -0.02 }),
      overlay: (t, h, p) => gravity(h, p, Math.min(1, Math.max(0, (t - 1.5) / 0.5))),
      say: [[0, 'The elbow has to hold up the <em>entire forearm</em> against gravity.'], [3.8, 'But it’s driven by a small motor and a <em>2 mm rope.</em>']] },

    { dur: 11, kicker: '02 · THE TRICK', mode: 'xray', tint: TINT, cords: true, cordRadius: 2.4, cordColors: ONE, cut: true,
      head: 'Loop it: a <em>block and tackle.</em>', sub: 'The rope zig-zags between pulleys on the upper arm and on the forearm.',
      pose: t => P(0, track([[0, 75], [11, 80]])(t), -10), cam: side(1000, -0.17),
      overlay: t => t < 3.2 ? '' : tackle(t - 3.2, Math.max(0, (t - 7) / 0.55), { note: 'In the real arm the 6 strands sit side by side, 3 mm apart.' }),
      say: [[0, 'The trick is older than engines: <em>a block and tackle.</em>'], [3.4, 'The rope zig-zags between pulleys on both sides of the joint.'], [7.2, `Count the strands crossing it: <em>${STRANDS}.</em>`]] },

    { dur: 10, kicker: '03 · THE MATH', mode: 'xray', tint: TINT, cords: true, cordRadius: 2.4, cordColors: ONE, cut: true,
      head: `${STRANDS} strands share <em>the load.</em>`, sub: 'Each strand pulls the forearm toward the upper arm.',
      pose: t => P(0, track([[0, 80], [10, 92]])(t), -10), cam: side(1000, -0.17),
      overlay: t => mathCard(t),
      say: [[0, `Every strand pulls, so the joint feels about <em>${STRANDS}× the rope tension.</em>`], [4.4, `The catch? The reel has to wind in ${STRANDS}× more rope.`], [7.4, 'Physics always sends the bill. 🧾']] },

    { dur: 10, kicker: '04 · BOTH WAYS', mode: 'xray', tint: TINT, cords: true, cordRadius: 2.6, cordColors: TWO, cut: true,
      head: 'One reel, <em>two tackles.</em>', sub: 'Red closes the elbow. Blue opens it. Same reel, opposite directions.',
      pose: t => P(0, track([[0, 92], [1, 92], [5, 150], [9, 40], [10, 40]])(t), -10),
      cam: t => ({ focus: [0, 0, 300], dir: orbit(8 + 3 * t, 10), dist: 1500, lift: 0.0 }),
      readout: (t, p) => card('ELBOW REEL', `${fmt(reelTurns(p.f), 2)} turns`) + card('ELBOW', `${fmt(p.f)}°`),
      say: [[0, 'A rope can only pull, so there are <em>two</em> tackles: red closes, blue opens.'], [4.6, 'One reel drives both. As red reels in, blue pays out…'], [7.6, '…so the elbow is held tight <em>both ways</em>, with no slack.']] },

    { dur: 7, kicker: '05 · WHO ELSE', mode: 'xray', tint: TINT, cords: true, cordRadius: 2.2, cordColors: TWO, cut: true,
      head: 'Straight from <em>research arms.</em>', sub: 'Low-inertia arms like LIMS and AMBIDEX use tension amplifiers to stay light.',
      pose: t => P(-10, track([[0, 40], [3.5, 120], [7, 80]])(t), track([[0, -10], [7, 10]])(t)),
      cam: t => ({ focus: [0, 150, 520], dir: orbit(-150 + 6 * t, 12), dist: 3000, lift: 0.02 }),
      say: [[0, 'Research arms like <em>LIMS</em> and <em>AMBIDEX</em> use tension amplifiers like this…'], [3.8, '…so a light arm can still be strong.']] },

    { dur: 5.5, mode: 'shaded', blend: 1.2,
      head: `One small motor. <em>${STRANDS}× the pull.</em>`, sub: 'Next: follow a single rope from motor to wrist.',
      pose: t => P(track([[0, -10], [5.5, 0]])(t), track([[0, 80], [2.6, 140], [5.5, 70]])(t), track([[0, 10], [5.5, -20]])(t)),
      cam: t => ({ focus: [0, 150, 560], dir: orbit(-130 + 8 * t, 14), dist: 3000, lift: 0.04 }),
      say: [[0, `One small motor, ${STRANDS} strands, and a strong, light elbow.`], [3, 'Follow: next we trace one rope end to end.']] },
  ],
};

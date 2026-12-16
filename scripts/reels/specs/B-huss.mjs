// Flagship B: "In this town…" — the huss-huss-huss meme format in an original blocky town, explaining why R8 keeps motors at the shoulder.
import { cablePaths } from '../../../public/cords.js';
import { computeR8GroupMatrices } from '../../../public/kinematics.js';
import { townSetupJs } from '../town.mjs';
import { track, P, orbit, SIDE, C, card, fmt, dot, line, ease, lerp } from './common.mjs';

const kin = await (await fetch('http://127.0.0.1:4173/api/kinematics?model=R8%2Fmesh')).json();
const c = (kin.kinematics || kin).constants;
const GZ = -866;
const KID = { x: -800, y: -1150 };
const MOTORS = { groups: { 1: C.orange, 3: C.orange, 7: C.orange, 13: C.orange, 12: C.orange }, names: { housing: C.orange } };

// one rope (Pitch+) at a fixed pose, for the tracking shot
const ROPE_POSE = P(0, 90, 0, 0);
const rp = { q: 0, f: 90, w: 90, side: 0 };
const ROPE = cablePaths(rp, c, computeR8GroupMatrices(rp, c))['Pitch+'].map(v => v.toArray());
const cum = [0]; for (let i = 1; i < ROPE.length; i++) cum.push(cum[i - 1] + Math.hypot(...ROPE[i].map((x, k) => x - ROPE[i - 1][k])));
const at = s => { const d = Math.min(Math.max(s, 0), 1) * cum.at(-1); let i = 1; while (i < cum.length - 1 && cum[i] < d) i++;
  const u = (d - cum[i - 1]) / ((cum[i] - cum[i - 1]) || 1); return ROPE[i - 1].map((x, k) => lerp(x, ROPE[i][k], u)); };
const ONLY = Object.fromEntries(['Elbow', 'Pitch', 'Yaw', 'Shoulder', 'Tool'].flatMap(r => [[`${r}+`, '#cfd3da'], [`${r}-`, '#cfd3da']])); ONLY['Pitch+'] = C.orange;

// ---- world choreography (T = global seconds)
const BOUNCE = 2.0; // dribbles per second — retime here to match the sound
const dribble = T => Math.abs(Math.cos(Math.PI * T * BOUNCE));
const kid = (T, o = {}) => ({ x: KID.x, y: KID.y, face: -75, armR: -45 + 25 * dribble(T), bob: -25 * (1 - dribble(T)), mood: 'hmm', ...o });
const dancers = (T, mood = 'happy') => ({
  inspector: { x: 5000, y: -900, face: -100, jump: 160 * Math.abs(Math.sin(Math.PI * T * 2.2)), armL: 160, armR: 160, mood },
  fan1: { x: 4500, y: 500, face: -60, jump: 160 * Math.abs(Math.sin(Math.PI * T * 2.2 + 1)), wave: T * 2, mood },
  fan2: { x: 5600, y: 200, face: -95, jump: 160 * Math.abs(Math.sin(Math.PI * T * 2.2 + 2)), armL: 150, armR: 150, mood },
});
const sag = T => ({ sh: 14 + 3 * Math.sin(T * 2.1), el: -62 + 9 * Math.sin(T * 5.3) * Math.exp(-((T * 0.7) % 3)), wr: 25 + 6 * Math.sin(T * 7), sweat: true, sweatT: T * 1.2 });
const scene = (T, extra = {}) => ({ chars: { kid: kid(T), ...dancers(T) }, kidBall: { x: KID.x - 230, y: KID.y - 160, z: 430 * dribble(T) }, party: T, dummy: sag(T), clouds: T * 120, ...extra });
const armDribble = T => P(-5, 100, -12 + 16 * Math.cos(2 * Math.PI * T * BOUNCE), 0);

const W = { wide: (az, rate, dist, focus) => t => ({ focus, dir: orbit(az + rate * t, 11), dist, lift: 0 }) };
const ARM_CAM = (az, rate = 4, dist = 2700) => t => ({ focus: [0, 150, 150], dir: orbit(az + rate * t, 12), dist, lift: 0 });

const beats = [
  { dur: 5, mode: 'shaded', pose: (t) => armDribble(t), cam: W.wide(-176, 1.4, 8200, [2000, -300, 250]),
    world: T => scene(T),
    say: [[0, 'In this town, everybody puts motors in their robot’s <em>elbow</em>…'], [3.0, '…except me. 🏀']] },
  { dur: 3, mode: 'shaded', cut: true, pose: t => armDribble(t + 5), cam: t => ({ focus: [-450, -600, -380], dir: orbit(-150 + 2 * t, 6), dist: 4800, lift: 0 }),
    world: T => scene(T), say: [[0, '<em>huss huss huss</em>']] },
  { dur: 6, mode: 'shaded', cut: true, head: 'Their robots: a motor at <em>every joint.</em>', pose: () => P(-5, 100, 0),
    cam: W.wide(-150, 2, 7600, [4300, 2400, 1100]), world: T => scene(T),
    say: [[0, 'Their robots carry a big motor at every single joint.'], [3.2, 'Heavy. Slow. <em>Sweaty.</em> 💦']] },
  { dur: 8.5, mode: 'shaded', cut: true, head: 'Mass far out is <em>expensive.</em>', sub: 'Inertia grows with mass × distance².', pose: () => P(-5, 100, 0),
    cam: t => ({ focus: [4300, 2400, 1200], dir: orbit(-150 + 3 * t, 8), dist: 6200, lift: -0.05 }), world: T => scene(T),
    overlay: t => {
      const op = Math.min(1, Math.max(0, (t - 3.2) / 0.5)), op2 = Math.min(1, Math.max(0, (t - 5.8) / 0.4));
      const blk = (x, y, n, o) => Array.from({ length: n }, (_, i) => `<rect x="${x + i * 74}" y="${y}" width="62" height="62" rx="10" fill="${C.orange}" opacity="${o}"/>`).join('');
      return `<g opacity="${op}"><rect x="90" y="1090" width="900" height="330" rx="30" fill="rgba(21,25,31,.9)"/>
        <text x="130" y="1160" font-family="JetBrains Mono" font-size="30" font-weight="700" fill="#ffb066">EFFORT TO SWING IT ∝ mass × distance²</text>
        <text x="130" y="1250" font-family="Montserrat" font-size="40" font-weight="800" fill="#fff">1× out</text>${blk(400, 1205, 1, 1)}
        <text x="130" y="1360" font-family="Montserrat" font-size="40" font-weight="800" fill="#fff" opacity="${op2}">2× out</text>${blk(400, 1315, 4, op2)}</g>`;
    },
    say: [[0, 'Here’s the catch: a motor way out at the wrist is <em>expensive.</em>'], [3.4, 'Spinning stuff gets harder with <em>distance squared.</em>'], [6, 'Twice as far out? Four times harder to swing.']] },
  { dur: 8, mode: 'xray', tint: MOTORS, cords: true, cordRadius: 2.6, cut: true,
    head: 'Mine: every motor <em>at the shoulder</em> or below.', pose: t => P(-20 * Math.sin(t * 0.9), 90 + 30 * Math.sin(t * 0.7), 25 * Math.sin(t * 1.3), 20 * Math.sin(t * 1.1)),
    cam: ARM_CAM(-165, 4, 2900), world: T => scene(T),
    say: [[0, 'So mine keeps all five motors at the shoulder or below, in orange.'], [4.2, 'The forearm is just tubes, pulleys and <em>rope.</em>']] },
  { dur: 9, mode: 'xray', tint: { groups: { 7: C.orange } }, cords: true, cordRadius: 2, cordColors: ONLY, cut: true,
    head: 'Ropes carry the motion <em>up the arm.</em>', pose: () => ROPE_POSE,
    cam: t => ({ focus: at(ease(Math.min(1, t / 8.2))), dir: orbit(-155, 16), dist: 520, lift: -0.02 }),
    overlay: async (t, h) => { const [p] = await h.project([at(ease(Math.min(1, t / 8.2)))]); return `<circle cx="${p[0]}" cy="${p[1]}" r="34" fill="${C.orange}" opacity=".25"/>` + dot(p, 14, C.orange, '#fff', 5); },
    world: T => scene(T),
    say: [[0, 'Each joint is pulled by a rope from the motors down low…'], [4.4, '…over the elbow, all the way out to the wrist.']] },
  { dur: 8, mode: 'xray', tint: { groups: { 1: C.orange }, names: { s25: C.gold } }, cords: true, cordRadius: 1.6, cut: true,
    head: 'Even the shoulder: <em>zero gears.</em>', sub: 'A rope capstan: small pinion, big drum, 8 : 1.',
    pose: t => P(track([[0, 0], [1, 0], [4.5, 40], [7, -20], [8, 0]])(t), 10),
    cam: () => ({ focus: [0, 0, -45], dir: SIDE, dist: 1500, ortho: 260, lift: 0.03 }), world: T => scene(T, { town: false }),
    readout: (t, p) => card('MOTOR', `${fmt(8 * p.q / 360, 2)} turns`) + card('ARM', `${fmt(p.q)}°`),
    say: [[0, 'Even the shoulder has no gears: one rope, a small pinion, a big drum.'], [4.4, '8 turns in, 1 turn out. <em>No backlash.</em>']] },
  { dur: 6.5, mode: 'shaded', cut: true, head: 'Light arm. <em>Fast</em> arm.',
    pose: t => { const s = Math.min(1, t / 0.8); return P(-15 * s - 15 * s * Math.sin(t * 2.2), 95 + 40 * s * Math.sin(t * 1.7), 40 * s * Math.sin(t * 2.9), 30 * s * Math.sin(t * 2.5)); },
    cam: ARM_CAM(-178, 6, 3400), world: T => scene(T, { chars: { kid: { ...kid(T), mood: 'shock', armR: 160, bob: 0 }, ...dancers(T) }, kidBall: { x: KID.x - 230, y: KID.y - 160, z: 0 } }),
    say: [[0, 'Result: a light forearm that moves <em>fast</em> on small motors.'], [3.6, 'Meanwhile, at the party… 🎉']] },
  { dur: 5, mode: 'shaded', cut: true, pose: () => P(-5, 100, 0), cam: W.wide(-145, 2, 7000, [4300, 2300, 700]),
    world: (T, t) => scene(T, { dummy: { sh: track([[0, 15], [1.2, 15], [2.4, 75]])(t), el: track([[0, -60], [1.2, -60], [2.6, 10]])(t), wr: track([[0, 25], [2.6, 60]])(t), sweat: t < 1.6, sweatT: T },
      chars: { kid: kid(T), ...dancers(T, t > 2.4 ? 'shock' : 'happy') } }),
    say: [[0, '…their robot needs a nap. 😴']] },
  { dur: 6, mode: 'shaded', cut: true, pose: (t) => armDribble(t), cam: W.wide(-176, -1.5, 6800, [1200, -500, 0]),
    world: T => scene(T),
    say: [[0, 'In this town, everybody parties. Except me and my robot.'], [3.4, '<em>huss huss huss</em> 🏀']] },
];
// give every beat the global time T for the world
let acc = 0;
for (const b of beats) { const T0 = acc, w = b.world; b.world = (t, p) => w(T0 + t, t); acc += b.dur; }

export default { name: 'B-huss', setupJs: townSetupJs, beats };

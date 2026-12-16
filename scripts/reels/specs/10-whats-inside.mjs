// Reel 10: what's inside — exploded view with real part and hardware counts.
import fs from 'node:fs';
import { track, P, orbit, C, card } from './common.mjs';

const model = await (await fetch('http://127.0.0.1:4173/api/model?id=R8%2Fmesh')).json();
const parts = model.parts;
const printed = parts.filter(p => p.printable).length;
const bomCsv = fs.readFileSync(new URL('../../../../R8/BOM_hardware.csv', import.meta.url), 'utf8').trim().split('\n').slice(1)
  .map(l => { const m = l.match(/^"?(.*?)"?,(\d+(?:\.\d+)?)$/); return m ? { item: m[1], qty: +m[2] } : null; }).filter(Boolean);
const sum = re => bomCsv.filter(r => re.test(r.item) && !/^Optional/.test(r.item)).reduce((a, r) => a + r.qty, 0);
const SCREWS = sum(/screw/i), NUTS = sum(/\bnut\b/i), BEARINGS = sum(/bearing/i);
const BRG_RE = /(608|6004|61814|688|SKF|6080|6081|6001)/;
const hardware = Object.fromEntries(parts.filter(p => p.materialCode === 'M' && !BRG_RE.test(p.name)).map(p => [p.name, C.orange]));
const bearings = Object.fromEntries(parts.filter(p => p.materialCode === 'M' && BRG_RE.test(p.name)).map(p => [p.name, C.blue]));
const home = P(0, 40, -20, 0);
const orbitCam = (az0, rate, dist = 2700) => t => ({ focus: [0, 0, 600], dir: orbit(az0 + rate * t, 14), dist, lift: -0.01 });

export default {
  name: 'whats-inside', counts: { total: parts.length, printed, SCREWS, NUTS, BEARINGS },
  beats: [
    { dur: 3, mode: 'shaded', head: 'What’s actually <em>inside</em> a robot arm?',
      pose: () => home, cam: orbitCam(-140, 6), explode: () => ({ mode: 'group', factor: 0 }) },
    { dur: 7, mode: 'shaded', head: `<em>${parts.length}</em> parts.`, sub: `${printed} of them are 3D printed. The rest is bought hardware.`,
      pose: () => home, cam: orbitCam(-122, 6, 3300),
      explode: t => ({ mode: 'group', factor: track([[0, 0], [3.5, 0.45], [7, 0.45]])(t) }),
      readout: () => card('PARTS', parts.length) + card('PRINTED', printed) },
    { dur: 7.5, mode: 'shaded', tint: { names: hardware },
      head: `<em>${SCREWS} screws.</em> ${NUTS} nuts.`, sub: 'Every fastener is modelled at a real stock length, so the shopping list writes itself.',
      pose: () => home, cam: orbitCam(-80, 5, 2900),
      explode: t => ({ mode: 'fastener', factor: track([[0, 0], [0.8, 0], [4, 1], [7.5, 1]])(t) }),
      readout: () => card('SCREWS', SCREWS) + card('NUTS', NUTS) },
    { dur: 6.5, mode: 'xray', tint: { names: bearings }, cut: false,
      head: `<em>${BEARINGS}</em> ball bearings.`, sub: 'Every pivot and pulley rolls instead of rubbing.',
      pose: () => home, cam: orbitCam(-40, 5, 2700),
      explode: t => ({ mode: 'fastener', factor: track([[0, 1], [2, 0]])(t) }),
      readout: () => card('BEARINGS', BEARINGS) },
    { dur: 4.5, mode: 'shaded',
      head: 'And the whole thing is <em>generated from code.</em>', sub: 'Change a number, rebuild, re-check. In seconds.',
      pose: t => P(-10, track([[0, 40], [2.2, 120], [4.5, 70]])(t), track([[0, -20], [4.5, 0]])(t)), cam: orbitCam(-10, 8),
      explode: () => ({ mode: 'group', factor: 0 }) },
  ],
};

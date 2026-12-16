import { townSetupJs } from '../../town.mjs';
import { P, orbit } from '../common.mjs';
const GZ = -1000;
export default { name: 'town-test', setupJs: townSetupJs, beats: [
  { dur: 1, mode: 'shaded', head: 'test', pose: () => P(0, 90, 0), cam: () => ({ focus: [0, 800, 0], dir: orbit(-115, 16), dist: 9000, lift: 0 }),
    world: () => ({ chars: { inspector: { x: 700, y: 1500, face: 0, mood: 'hmm' }, kid: { x: -1400, y: 2200, face: 20, holdOut: 1 }, fan1: { x: 2200, y: 2600, face: -20, wave: 0.3 }, fan2: { x: -2600, y: 1200, face: 40 } } }) },
  { dur: 1, mode: 'shaded', head: 'close', pose: () => P(0, 90, 0), cam: () => ({ focus: [300, 900, 300], dir: orbit(-130, 10), dist: 4200, lift: 0 }),
    world: () => ({ chars: { inspector: { x: 700, y: 1500, face: 0, mood: 'shock' }, kid: { x: -1400, y: 2200, face: 20, holdOut: 1 }, fan1: { x: 2200, y: 2600, face: -20, wave: 0.3 }, fan2: { x: -2600, y: 1200, face: 40 } } }) },
] };

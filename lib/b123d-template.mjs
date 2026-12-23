// Starter scripts for build123d parts. The bend data is copied from the shop
// table, so a new part is developed with the numbers the shop will use.
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { bendDataFor, loadShop } from './sheet-rules.mjs';

export const PART_KINDS = Object.freeze(['plate', 'bracket', 'channel']);

const SAFE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const WINDOWS_DEVICE_RE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i;
const MATERIAL_RE = /^[\x20-\x7e]{1,100}$/;
const PARTS_DIR = 'parts';

function isContained(baseDir, candidate) {
  const rel = path.relative(baseDir, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

const py = (text) => JSON.stringify(text); // printable ASCII only, so also a Python string
const comment = (text) => String(text).replace(/[^\x20-\x7e]/g, ' ').slice(0, 200);
const up5 = (mm) => Math.ceil(mm / 5) * 5;

// Starting sizes that already meet the shop's flange, channel and hole rules.
function sizes(bend, row) {
  const t = bend.thicknessMm;
  const flange = Math.max(20, up5(row.minFlangeIn * 25.4 + 2 * t + bend.bendRadiusMm));
  const die = row.dieIn * 25.4;
  return { flange, base: Math.max(60, 2 * flange + 10, up5(die + 20)), hole: Math.max(5.5, Math.ceil(t)) };
}

function plate({ name, material, bend, shop, file }) {
  const bent = bend.kFactor !== null;
  return `"""${name}: a flat plate."""
from pathlib import Path

from build123d import BuildSheet, BuildSketch, Circle, Locations, Mode, Rectangle, SheetMetalParameters, thicken
from cad_ide_b123d import publish

OUT = Path(__file__).resolve().parent / "out"

# Lengths in mm.
MATERIAL = ${py(material)}
THICKNESS = ${bend.thicknessMm}
${bent ? bendLines(bend, shop) : ''}LENGTH = 80
WIDTH = 50
HOLE = ${Math.max(5.5, Math.ceil(bend.thicknessMm))}
HOLE_SPACING = 50

SHEET = dict(thickness=THICKNESS${bent ? ', bend_radius=BEND_RADIUS, k_factor=K_FACTOR' : ''})

with BuildSheet(**SHEET) as body:
    with BuildSketch():
        Rectangle(LENGTH, WIDTH)
        with Locations((-HOLE_SPACING / 2, 0), (HOLE_SPACING / 2, 0)):
            Circle(HOLE / 2, mode=Mode.SUBTRACT)

${ending(name, file)}`;
}

function bent({ name, material, bend, shop, row, file, kind }) {
  const { flange, base, hole } = sizes(bend, row);
  const channel = kind === 'channel';
  return `"""${name}: ${channel ? 'a channel with two flanges' : 'an L bracket with one flange'}.

BASE and FLANGE are outside sizes, measured to the sharp corner.
"""
from pathlib import Path

from build123d import (
    Axis, BendPosition, BuildSheet, BuildSketch, Circle, LengthFrom, Locations, Mode,
    Rectangle, SheetMetalParameters, SheetSurface, flange, thicken)
from cad_ide_b123d import publish

OUT = Path(__file__).resolve().parent / "out"

# Lengths in mm.
MATERIAL = ${py(material)}
THICKNESS = ${bend.thicknessMm}
${bendLines(bend, shop)}BASE = ${base}
FLANGE = ${flange}
LENGTH = 100
HOLE = ${hole}
HOLE_SPACING = 60

SHEET = dict(thickness=THICKNESS, bend_radius=BEND_RADIUS, k_factor=K_FACTOR,
             sheet_surface=SheetSurface.OUTSIDE)

with BuildSheet(**SHEET) as body:
    # The outside face of the base. Its normal, +Z, is the side the flanges fold to.
    with BuildSketch():
        Rectangle(BASE, LENGTH)
        with Locations((0, -HOLE_SPACING / 2), (0, HOLE_SPACING / 2)):
            Circle(HOLE / 2, mode=Mode.SUBTRACT)
    for end in ${channel ? '(0, -1)' : '(-1,)'}:
        edge = body.rims().filter_by(Axis.Y).sort_by(Axis.X)[end]
        flange(edge, length=FLANGE, angle=90, position=BendPosition.MATERIAL_OUTSIDE,
               length_from=LengthFrom.OUTER_SHARP)

${ending(name, file)}`;
}

function bendLines(bend, shop) {
  return `# Bend data: ${comment(shop.name || shop.id)}, ${comment(shop.source)}, read ${comment(shop.readOn)}.
BEND_RADIUS = ${bend.bendRadiusMm}
K_FACTOR = ${bend.kFactor}
`;
}

function ending(name, file) {
  return `params = SheetMetalParameters(**SHEET)
part = thicken(body.sheet, sheet_parameters=params)

# The part is at the origin. To place it in the assembly, import Pos from build123d and
# publish Pos(x, y, z) * part instead of part.
publish(part, ${py(name)}, OUT, material=MATERIAL, sheet=body.sheet, params=params, source=${py(file)})
`;
}

/**
 * Writes parts/<name>_part.py and returns { file } relative to the project.
 * The suffix keeps names such as "platform" from hiding a Python module.
 */
export async function createPart(rootDir, { name, kind, material, thicknessMm, shopId = 'sendcutsend' } = {}) {
  if (!rootDir || typeof rootDir !== 'string') throw new Error('rootDir is required');
  if (typeof name !== 'string' || !SAFE_NAME_RE.test(name) || name.endsWith('.') || WINDOWS_DEVICE_RE.test(name)) {
    throw new Error('Invalid part name: use letters, digits, dot, dash and underscore');
  }
  if (!PART_KINDS.includes(kind)) throw new Error(`Invalid kind: use ${PART_KINDS.join(', ')}`);
  if (typeof material !== 'string' || !material.trim() || !MATERIAL_RE.test(material)) throw new Error('Invalid material');
  if (!Number.isFinite(thicknessMm) || thicknessMm <= 0 || thicknessMm > 100) throw new Error('Invalid thickness: give millimetres');

  const rootReal = await realpath(path.resolve(rootDir));
  const shop = loadShop(rootReal, shopId);
  const { row, ...bend } = bendDataFor(shop, material, thicknessMm);
  if (kind !== 'plate' && bend.kFactor === null) throw new Error(`Cannot start a ${kind}: ${bend.reason}`);
  if (kind !== 'plate' && !(row.minFlangeIn > 0 && row.dieIn > 0)) {
    throw new Error(`Cannot start a ${kind}: the shop row has no minimum flange or die width`);
  }

  const dir = path.join(rootReal, PARTS_DIR);
  await mkdir(dir, { recursive: true });
  if (!isContained(rootReal, await realpath(dir))) throw new Error('The parts folder is outside the project');
  const file = `${PARTS_DIR}/${name}_part.py`;
  const spec = { name, kind, material, bend, row, shop, file };
  try {
    await writeFile(path.join(dir, `${name}_part.py`), kind === 'plate' ? plate(spec) : bent(spec), { flag: 'wx' });
  } catch (err) {
    if (err.code === 'EEXIST') throw new Error(`${file} already exists`);
    throw err;
  }
  return { file };
}

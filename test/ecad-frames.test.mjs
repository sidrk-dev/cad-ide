import test from 'node:test';
import assert from 'node:assert/strict';
import { kicadSpecToBoard, parseKicadPcbOutlineAndHoles, verifyEcadMcad } from '../lib/ecad-mcad.mjs';

// 50 x 30 board at page position (100, 100) with one hole at (105, 107). KiCad 10 exports the
// STEP model of this very board with the hole at (105, -107).
const PCB = `(kicad_pcb (version 20240108) (general (thickness 1.6))
  (footprint "MountingHole:H" (layer "F.Cu") (at 105 107)
    (property "Reference" "H1" (at 0 -3 0) (layer "F.SilkS"))
    (pad "" np_thru_hole circle (at 0 0) (size 3.2 3.2) (drill 3.2) (layers "*.Cu" "*.Mask")))
  (gr_rect (start 100 100) (end 150 130) (layer "Edge.Cuts")))`;

test('KiCad holes are compared in the Y-up frame of KiCad STEP export', () => {
  const board = kicadSpecToBoard(parseKicadPcbOutlineAndHoles(PCB), 'tiny');
  assert.deepEqual([board.boundsMm.minX, board.boundsMm.maxX, board.boundsMm.minY, board.boundsMm.maxY], [100, 150, -130, -100]);
  const chassis = (y) => ({ chassis: [{ xyzMm: [105, y, -5], axis: [0, 0, 1], diameterMm: 2.5 }] });
  const good = verifyEcadMcad(board, chassis(-107));
  assert.equal(good.ok, true);
  assert.equal(good.worstErrorMm, 0);
  assert.equal(verifyEcadMcad(board, chassis(107)).ok, false, 'a mirrored chassis must fail');
});

test('a bore must run along the board normal to take its screw', () => {
  const spec = (rpyRad) => ({ boards: [{ id: 'p', sizeMm: [50, 50, 1.6], rpyRad, mountingHoles: [{ id: 'H1', xMm: 5, yMm: 0, diameterMm: 3.2 }] }] });
  const bore = (axis) => ({ c: [{ xyzMm: [5, 0, 0], axis, diameterMm: 2.5 }] });
  assert.equal(verifyEcadMcad(spec([0, 0, 0]), bore([0, 0, -1])).ok, true);
  assert.equal(verifyEcadMcad(spec([0, 0, 0]), bore([1, 0, 0])).ok, false);
  assert.equal(verifyEcadMcad(spec([Math.PI / 2, 0, 0]), bore([0, 1, 0])).ok, true);
});

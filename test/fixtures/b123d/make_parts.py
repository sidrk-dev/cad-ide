"""Write test parts and their sheets: make_parts.py <lib_dir> <out_dir>.

The solids written to STEP are swept from a hand-made profile or fused from
boxes and cylinders, never from build123d's sheet-metal operations, so the
unfold is tested on geometry it did not make itself.

<out_dir>/step/<name>.step   the solids
<out_dir>/sheets/            step_sheet.convert() of each
<out_dir>/<name>.stl         the mesh of each solid
<out_dir>/published/         cad_ide_b123d.publish() of build123d sheets
<out_dir>/index.json         { step: {name: sheet}, published: {name: result} }
"""
import json
import math
import os
import sys
from pathlib import Path

LIB, OUT = sys.argv[1], Path(sys.argv[2])
sys.path.insert(0, LIB)

from build123d import (
    Align, Axis, BendPosition, Box, BuildSheet, BuildSketch, Circle, Compound, Cone, Cylinder,
    Edge, Face, LengthFrom, Locations, Mode, Plane, Pos, Rectangle, Rot, SheetMetalParameters,
    SheetSurface, Solid, Sphere, Unit, Vector, Wire, export_step, export_stl, extrude, fillet, flange, insert, thicken)

import cad_ide_b123d
import step_sheet

STEP = OUT / "step"
STEP.mkdir(parents=True, exist_ok=True)
MIN3 = (Align.MIN, Align.MIN, Align.MIN)


def swept(path, t, width):
    """A strip of thickness t bent along path, extruded from y = 0 to width.

    path alternates straight lengths and (angle, inside radius) turns; a
    positive angle turns left. The left face starts at the origin along +X,
    so the first flat lies between z = -t and z = 0.
    """
    def at(p, d, n):
        return Vector(p[0] + d * n[0], 0, p[1] + d * n[1])

    p, heading, left, right = (0.0, 0.0), 0.0, [], []
    for step in path:
        h = (math.cos(heading), math.sin(heading))
        n = (-h[1], h[0])
        if not isinstance(step, tuple):
            q = (p[0] + step * h[0], p[1] + step * h[1])
            left.append(Edge.make_line(at(p, 0, n), at(q, 0, n)))
            right.append(Edge.make_line(at(p, -t, n), at(q, -t, n)))
            p = q
            continue
        angle, radius = math.radians(step[0]), step[1]
        sign = 1 if angle > 0 else -1
        r_left, r_right = (radius, radius + t) if sign > 0 else (radius + t, radius)
        c = (p[0] + sign * r_left * n[0], p[1] + sign * r_left * n[1])
        spokes = []
        for part in (0, 0.5, 1):
            a = heading + part * angle
            spokes.append((sign * math.sin(a), -sign * math.cos(a)))
        left.append(Edge.make_three_point_arc(*(at(c, r_left, s) for s in spokes)))
        right.append(Edge.make_three_point_arc(*(at(c, r_right, s) for s in spokes)))
        p = (c[0] + r_left * spokes[2][0], c[1] + r_left * spokes[2][1])
        heading += angle
    caps = [Edge.make_line(left[0] @ 0, right[0] @ 0), Edge.make_line(left[-1] @ 1, right[-1] @ 1)]
    return extrude(Face(Wire(left + right + caps)), amount=width, dir=(0, 1, 0)).solids()[0]


def drill(x, y, z, dia, axis="Z", depth=20):
    turn = {"Z": Rot(0, 0, 0), "X": Rot(0, 90, 0), "Y": Rot(90, 0, 0)}[axis]
    return Pos(x, y, z) * turn * Cylinder(dia / 2, depth)


def one(shape):
    solids = shape.solids()
    assert len(solids) == 1, f"fixture has {len(solids)} solids"
    return solids[0]


def channel(top=12.0, web=59.55, bottom=20.0, t=2.286, r=0.8128, length=429.0):
    s = r + t
    return swept([bottom - s, (90, r), web - 2 * s, (90, r), top - s], t, length)


def l_bracket():
    """Outer 50 x 30, width 60, t 2, r 2, four holes."""
    part = swept([46, (90, 2), 26], 2, 60)
    part -= drill(10, 12, 0, 5) + drill(30, 45, 0, 6)
    part -= drill(49, 15, 18, 4, "X", 10)
    part -= drill(49, 50, 10, 3, "X", 10)
    return one(part)


def relieved_box():
    """80 x 60 base with a square notch at each corner and four 20 mm walls."""
    t, r, notch = 1.5, 1.5, 5.0
    part = Box(80 - 2 * (r + t), 60 - 2 * notch, t) + Box(80 - 2 * notch, 60 - 2 * (r + t), t)
    wall_x = swept([0.5, (90, r), 17], t, 60 - 2 * notch)
    wall_y = swept([0.5, (90, r), 17], t, 80 - 2 * notch)
    for turn in (0, 180):
        part += Rot(0, 0, turn) * Pos(40 - (r + t) - 0.5, -(60 - 2 * notch) / 2, t / 2) * wall_x
        part += Rot(0, 0, turn + 90) * Pos(30 - (r + t) - 0.5, -(80 - 2 * notch) / 2, t / 2) * wall_y
    return one(part)


def overlapping(reach=50.0):
    """Two walls on neighbouring edges, one up and one down, both longer than
    the base: they miss each other when folded and collide when flat. The up
    wall runs reach beyond its bend."""
    def wall(extra):
        return swept([10, (90, 1), 40], 1, 50) + Pos(11, 50, 10) * Box(1, extra, 31, align=MIN3)

    base = Box(60, 60, 1, align=(Align.MIN, Align.MIN, Align.MAX))
    base -= Pos(50, 50, -5) * Box(20, 20, 10, align=MIN3)
    up = Pos(50, 0, 0) * wall(reach)
    down = Pos(0, 50, -1) * Rot(0, 0, 90) * Rot(180, 0, 0) * wall(50)    # x and y swapped, z turned over
    return one(base + up + down)


def arc_flange():
    """A 20 mm wall, 60 wide, with a 17 mm radius arc cut 17 deep into its free edge."""
    wall = swept([30, (90, 0.8128), 20], 2.286, 60)
    return one(wall - drill(32, 30, 0.8128 + 20, 34, "X", 20))


def tapered_flange():
    """A wall that rises from 2 mm at y = 0 to 8 mm at y = 60."""
    wall = swept([30, (90, 0.8128), 8], 2.286, 60)
    z = 0.8128
    wedge = Face(Wire.make_polygon([(20, 0, z + 2), (20, 60, z + 8), (20, 60, z + 20), (20, 0, z + 20)]))
    return one(wall - extrude(wedge, amount=20, dir=(1, 0, 0)))


t2 = Box(100, 60, 2)
rounded = fillet(Box(100, 60, 3).edges().filter_by(Axis.Z), 8)
slot = Box(14, 6, 20) + Pos(7, 0, 0) * Cylinder(3, 20) + Pos(-7, 0, 0) * Cylinder(3, 20)
tapped = Box(80, 50, 6) - [Pos(x, y, 0) * Cylinder(2.5, 20) for x in (-30, 30) for y in (-15, 15)]
square_tube = (fillet(Box(30, 30, 50).edges().filter_by(Axis.Z), 4)
               - fillet(Box(26, 26, 50).edges().filter_by(Axis.Z), 2))

solids = {
    "channel": channel(),
    "l_bracket": l_bracket(),
    "l_turned": one(Pos(5, -40, 12) * Rot(20, 35, 50) * l_bracket()),
    "l_45": swept([30, (45, 3), 25], 2, 40),
    "z_bracket": swept([20, (90, 1), 15, (-90, 1), 12], 1.5, 30),
    "hat": swept([15, (90, 1), 20, (-90, 1), 40, (-90, 1), 20, (90, 1), 15], 1.2, 70),
    "relieved_box": relieved_box(),
    # one box through the corner: every wall it leaves is square to the sheet
    "window_across_bend": one(swept([46, (90, 2), 26], 2, 60) - Pos(35, 20, -5) * Box(30, 15, 20, align=MIN3)),
    # the same window open to both ends leaves one bend line in two pieces
    "notched_z": one(swept([20, (90, 1), 15, (-90, 1), 12], 1.5, 90) - Pos(15, 30, -5) * Box(10, 30, 12, align=MIN3)),
    "hole_through_bend": one(swept([46, (90, 2), 26], 2, 60) - drill(48, 30, 0, 5)),
    "plate": one(rounded - drill(-30, 10, 0, 6.5) - Pos(20, 0, 0) * slot),
    # a hole on the centre of a round edge looks like the two sides of a bend
    "washer": one(Cylinder(10, 2) - Cylinder(5, 10)),
    "corner_holes": one(rounded - [Pos(x, y, 0) * Cylinder(2.5, 20) for x in (-42, 42) for y in (-22, 22)]),
    "disc": Solid.make_cylinder(25, 3),
    "tapped_plate": one(tapped),
    "tapped_blind": one(tapped - Pos(0, 0, 2) * Cylinder(2.5, 4)),
    "countersunk": one(t2 - Cylinder(2.25, 10) - Pos(0, 0, 0) * Cone(2.25, 4.25, 2.0)),
    "stepped_plate": one(t2 + Pos(25, 0, 1.5) * Box(50, 60, 1)),
    "dimpled": one(Box(60, 60, 1) + (Pos(0, 0, -4) * Sphere(10) & Pos(0, 0, 10) * Box(60, 60, 20.9))
                   - Pos(0, 0, -4) * Sphere(9)),
    "tapered_bend": one(fillet((Box(40, 40, 2, align=MIN3) + Box(2, 40, 40, align=MIN3)).edges()
                               .filter_by(Axis.Y).filter_by_position(Axis.X, 1.9, 2.1)
                               .filter_by_position(Axis.Z, 1.9, 2.1), 5)),
    "fused_channel": one(Box(20, 100, 2, align=MIN3) + Box(2, 100, 40, align=MIN3)
                         + Pos(0, 0, 38) * Box(12, 100, 2, align=MIN3)),
    "tee": one(Box(60, 40, 2) + Box(2, 40, 30, align=(Align.CENTER, Align.CENTER, Align.MIN))),
    "square_tube": one(square_tube),
    "round_tube": one(Cylinder(12, 50) - Cylinder(10, 50)),
    "cube": Solid.make_box(20, 20, 20),
    "bar": Solid.make_cylinder(5, 100),
    "overlapping": overlapping(),
    # the down wall starts 60 + the bend (k 0.4) + 9 out, and the up wall now stops there
    "touching": overlapping(60 + math.pi / 2 * 1.4 + 9 - 50),
    # both ends of the strip stop inside the bend: two bends held by one flat
    "curled": swept([(60, 3), 40, (60, 3)], 2, 30),
    "two_plates": Compound(children=[Solid.make_box(20, 20, 2), Pos(0, 0, 10) * Solid.make_box(30, 20, 2)]),
    # one window through the lower bend, from the bottom flange up into the web
    "window_channel": one(channel(top=20, web=60, bottom=25, length=120) - Pos(12, 40, -5) * Box(30, 40, 25, align=MIN3)),
    "arc_flange": arc_flange(),
    "tapered_flange": tapered_flange(),
}
K = {"channel": 0.37, "arc_flange": 0.37, "tapered_flange": 0.37}

index = {"step": {}, "published": {}, "volume": {}}
for name, solid in solids.items():
    solid.label = "some other name"
    index["volume"][name] = solid.volume
    if name == "l_turned":                                # an inch file of the same size
        export_step(solid.scale(1 / 25.4), str(STEP / f"{name}.step"), unit=Unit.IN)
    else:
        export_step(solid, str(STEP / f"{name}.step"))
    export_stl(solid, str(OUT / f"{name}.stl"))
    index["step"][name] = step_sheet.convert(
        STEP / f"{name}.step", OUT / "sheets", name, k_factor=K.get(name, 0.4), material="5052-H32")

index["second_solid"] = step_sheet.convert(
    STEP / "two_plates.step", OUT / "sheets", "second_solid", k_factor=0.4, solid=2)
for bad in (0, 3):
    try:
        step_sheet.convert(STEP / "two_plates.step", OUT / "sheets", "bad_solid", k_factor=0.4, solid=bad)
    except ValueError as exc:
        assert "2 solids" in str(exc), exc
        continue
    raise AssertionError(f"solid {bad} was accepted")

# --- build123d sheets --------------------------------------------------------
PUB = OUT / "published"
T, R, KF = 2.286, 0.8128, 0.37
params = SheetMetalParameters(thickness=T, bend_radius=R, k_factor=KF, sheet_surface=SheetSurface.OUTSIDE)
# bottom flange, 13 mm in from the outer face of the web
flange_hole = Pos(87, -150, 20) * Cylinder(2.75, 10)
# through the bottom bend, along its bisector: an outline, not a round hole
bend_hole = Pos(100, 120, 20.225) * Rot(0, 45, 0) * Cylinder(4, 10)
web = Plane(origin=(100, 0, 50), x_dir=(0, 1, 0), z_dir=(-1, 0, 0))
with BuildSheet(thickness=T, bend_radius=R, k_factor=KF, sheet_surface=SheetSurface.OUTSIDE) as rail:
    with BuildSketch(web):
        Rectangle(429, 59.55)
    for pick, length in ((0, 20), (-1, 12)):
        rim = rail.rims().filter_by(Axis.Y).sort_by(Axis.Z)[pick]
        flange(rim, length=length, position=BendPosition.MATERIAL_OUTSIDE, length_from=LengthFrom.OUTER_SHARP)
    insert(flange_hole, mode=Mode.SUBTRACT)
    insert(bend_hole, mode=Mode.SUBTRACT)
rail_part = thicken(rail.sheet, sheet_parameters=params)


def publish(name, part, **options):
    index["published"][name] = cad_ide_b123d.publish(part, name, PUB, **options)


publish("rail", rail_part, material="5052-H32", sheet=rail.sheet, params=params, source="parts/rail.py")
publish("no_sheet", Box(10, 20, 30))
publish("late_hole", rail_part - Pos(100, 0, 50) * Rot(0, 90, 0) * Cylinder(2, 20), sheet=rail.sheet, params=params)

flat_params = SheetMetalParameters(thickness=3, k_factor=0.4)
with BuildSheet(thickness=3, k_factor=0.4) as plate:
    with BuildSketch():
        Rectangle(120, 40)
        with Locations((-40, 5)):
            Circle(3, mode=Mode.SUBTRACT)
publish("flat_plate", thicken(plate.sheet, sheet_parameters=flat_params), sheet=plate.sheet, params=flat_params)

corner = Face.make_rect(40, 40).moved(Pos(20, 0, 0)) + Face.make_rect(40, 40).moved(Rot(0, 90, 0) * Pos(-20, 0, 0))
publish("sharp_sheet", Box(40, 40, 2), sheet=corner, params=flat_params)

# a name that had a sheet, published again without one
publish("was_sheet", thicken(plate.sheet, sheet_parameters=flat_params), sheet=plate.sheet, params=flat_params)
publish("was_sheet", Box(10, 20, 30))

for bad in ("../escape", "", "a/b", "x" * 129):
    try:
        cad_ide_b123d.publish(Box(1, 1, 1), bad, PUB)
    except ValueError:
        continue
    raise AssertionError(f"name {bad!r} was accepted")

(OUT / "index.json").write_text(json.dumps(index), encoding="utf8")
sys.stdout.flush()
os._exit(0)

"""
Publish build123d parts to CAD IDE.

    from cad_ide_b123d import publish
    publish(part, "bracket", "out", material="5052-H32", sheet=rail.sheet, params=params)

writes bracket.stl and bracket.step and, when a sheet is given, bracket.dxf and
bracket.sheet.json: the flat pattern with its holes, bends and flanges, or the
reason there is none.
"""

import copy
import json
import math
import os
import re
from pathlib import Path

from build123d import (
    BuildPart,
    Edge,
    ExportDXF,
    GeomType,
    LineType,
    Location,
    Shell,
    Unit,
    Vector,
    export_step,
    export_stl,
)

CHORD_ERROR_MM = 0.05
STATIONS = 100  # places along a bend where the flange length is read
NAME = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}")

# What build123d's unfold says, in the words of the person reading the panel.
REFUSALS = (
    ("cycle that requires a cut", "the walls form a closed ring, which needs a cut or a corner gap before it can lie flat"),
    ("at least one planar face", "there is no flat face to unfold from"),
    ("only supports planes and cylinders", "it has a formed surface that is neither a flat nor a plain bend"),
    ("off its tangent", "a flat meets a bend at an angle, so the bend stops short"),
)


class NotASheet(ValueError):
    """The part has no flat pattern; the message is the reason, details go into the Sheet beside it."""

    def __init__(self, reason, **details):
        super().__init__(reason)
        self.details = details


def check_name(name):
    if not isinstance(name, str) or not NAME.fullmatch(name):
        raise ValueError(f"unsafe part name {name!r}: use letters, digits, dot, dash and underscore")
    return name


def place(point):
    return "(" + ", ".join(f"{v:.2f}" for v in point) + ")"


def _num(value):
    return round(value, 6) + 0.0  # + 0.0 turns -0.0 into 0.0


def faces_by_edge(shape):
    """{edge: [faces that share it]}"""
    shared = {}
    for face in shape.faces():
        for edge in face.edges():
            shared.setdefault(edge, []).append(face)
    return shared


def _check_corners(shell):
    for edge, faces in faces_by_edge(shell).items():
        if len(faces) != 2 or any(f.geom_type != GeomType.PLANE for f in faces):
            continue
        one, other = (f.normal_at() for f in faces)
        if one.cross(other).length > 1e-4:
            angle = math.degrees(math.acos(max(-1.0, min(1.0, one.dot(other)))))
            raise NotASheet(
                f"sharp corner at {place(edge @ 0.5)}: two flats meet at {angle:.4g} degrees "
                "with no bend between them; give the fold a bend radius"
            )


def _sampled(edge, tolerance):
    """Points along an edge, its chords within tolerance of the curve."""
    if edge.geom_type == GeomType.LINE:
        return [edge @ 0, edge @ 1]
    steps = 4
    while True:
        points = [edge @ (i / steps) for i in range(steps + 1)]
        error = max(((edge @ ((i + 0.5) / steps)) - (points[i] + points[i + 1]) / 2).length for i in range(steps))
        if error <= tolerance or steps >= 4096:
            return points
        steps *= 2


def _polyline(wire, tolerance=CHORD_ERROR_MM):
    """The wire as a closed counter-clockwise loop, closing point left out."""
    runs = [_sampled(edge, tolerance) for edge in wire.edges()]
    points = runs.pop(0)
    while runs:
        gap, i, end = min(((run[end] - points[-1]).length, i, end) for i, run in enumerate(runs) for end in (0, -1))
        if gap > 1e-3:
            raise RuntimeError("a loop of the flat pattern has a gap")
        run = runs.pop(i)
        points += run[1:] if end == 0 else run[-2::-1]
    if (points[0] - points[-1]).length > 1e-3:
        raise RuntimeError("a loop of the flat pattern does not close")
    loop = [[_num(p.X), _num(p.Y)] for p in points[:-1]]
    area = sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(loop, loop[1:] + loop[:1]))
    return loop if area > 0 else loop[::-1]


def _as_circle(wire):
    """(centre, diameter) when the wire is one full circle, else None."""
    edges = wire.edges()
    if any(e.geom_type != GeomType.CIRCLE for e in edges):
        return None
    centre, radius = edges[0].arc_center, edges[0].radius
    if any((e.arc_center - centre).length > 1e-4 or abs(e.radius - radius) > 1e-4 for e in edges):
        return None
    return centre, 2 * radius


def _flange_reach(outline, line, side, strip):
    """How far a flange runs from its tangent line: (shortest, [length at each station]).

    Measured square to the bend, from line[0] to line[1], to the first edge of
    the blank. side is a point on the flange's side of the line and strip the
    distance from the bend line to the tangent line. A window is not a free
    edge, so holes and cutouts are left to the rules about them.
    """
    (ax, ay), (bx, by) = ((p.X, p.Y) for p in line)
    span = math.hypot(bx - ax, by - ay)
    ux, uy = (bx - ax) / span, (by - ay) / span
    sign = 1 if ux * (side.Y - ay) - uy * (side.X - ax) > 0 else -1
    local = [((x - ax) * ux + (y - ay) * uy, sign * (ux * (y - ay) - uy * (x - ax))) for x, y in outline]
    sides = [(p, q) for p, q in zip(local, local[1:] + local[:1]) if max(p[1], q[1]) > 0 and p[0] != q[0]]

    def reach(s):
        hits = (
            p[1] + (s - p[0]) / (q[0] - p[0]) * (q[1] - p[1])
            for p, q in sides
            if min(p[0], q[0]) <= s <= max(p[0], q[0])
        )
        return max(0.0, min((d for d in hits if d > 0), default=0.0) - strip)

    stations = [reach(span * (i + 0.5) / STATIONS) for i in range(STATIONS)]
    # The length changes slope or jumps only at corners: look just beside each.
    beside = [s for x, _ in local for s in (x - 1e-4, x + 1e-4) if 1e-4 < s < span - 1e-4]
    return min(stations + [reach(s) for s in beside + [1e-4, span - 1e-4]]), stations


def _joins(edges, sheet_face):
    """{pair of sheet faces: the edges they share}"""
    pairs = {}
    for edge, beside in edges.items():
        if len(beside) == 2:
            pairs.setdefault(frozenset(sheet_face(f) for f in beside), []).append(edge)
    return pairs


def _check_touching(shell, shared, records, move):
    """Refuse edges that only meet when flat: they would vanish from the cut."""
    folded = _joins(faces_by_edge(shell), lambda f: f)
    for pair, edges in _joins(shared, lambda f: records[f].sheet_face).items():
        # A fold keeps the length of the line where two faces join.
        extra = sum(e.length for e in edges) - sum(e.length for e in folded.get(pair, []))
        if extra <= 1e-3:
            continue
        edge = min(edges, key=lambda e: abs(e.length - extra)).moved(move)
        a, b = (f"({_num(p.X):.2f}, {_num(p.Y):.2f})" for p in (edge @ 0, edge @ 1))
        raise NotASheet(
            f"two edges touch along {extra:.1f} mm when flat, from {a} to {b} mm in the flat (lower left corner at 0, 0, "
            "longest bend along x), so there is no gap to cut between them: add a relief cut at the end of the bend"
        )


def flat_pattern(shell, params, volume):
    """Unfold a sheet surface: (flat, entities for the DXF, bend radius or None).

    volume is that of the finished solid. A sheet's volume is its thickness
    times the area of its middle surface, whatever the k-factor, so this tells
    a surface that is not the part's own.
    """
    t = params.thickness
    _check_corners(shell)
    try:
        flat, records = shell.unfold(params)
    except ValueError as exc:
        message = str(exc)
        raise NotASheet(next((plain for key, plain in REFUSALS if key in message), message)) from exc

    faces = flat.faces()
    middle = 0.0
    for face in faces:
        record = records[face]
        area = record.sheet_face.area
        if record.is_bend:
            area *= (record.inside_radius + t / 2) / record.sheet_face.radius
        middle += area
    if abs(middle * t - volume) > max(1e-5 * volume, 0.05):
        raise NotASheet(
            f"the sheet surface accounts for {middle * t:.1f} mm3 but the part's volume is {volume:.1f} mm3, so the "
            "surface is not the whole part: cut or add to the sheet, not to the thickened solid"
        )

    blank = faces[0] if len(faces) == 1 else faces[0].fuse(*faces[1:]).clean()
    total = sum(face.area for face in faces)
    if abs(blank.area - total) > 1e-6 * total + 1e-3:
        raise NotASheet(f"the flat pattern overlaps itself by {total - blank.area:.1f} mm2, so it cannot be cut in one piece")
    if len(blank.faces()) != 1:
        raise RuntimeError(f"the flat pattern came out in {len(blank.faces())} pieces")
    blank = blank.faces()[0]
    shared = faces_by_edge(flat)

    # Bend faces on one line between the same flats are one bend, interrupted by a cutout.
    bends = []
    for face in faces:
        if not records[face].is_bend:
            continue
        sides = {}
        for edge in face.edges():
            for other in shared[edge]:
                if not records[other].is_bend:
                    sides[other] = edge
        line = records[face].bend_line
        for group in bends:
            record, flats = group[0]
            start, along = record.bend_line @ 0, record.bend_line % 0
            if flats.keys() == sides.keys() and all(along.cross((line @ end) - start).length < 1e-3 for end in (0, 1)):
                group.append((records[face], sides))
                break
        else:
            bends.append([(records[face], sides)])

    folds = []
    legs = {}
    for group in bends:
        record = group[0][0]
        start = record.bend_line @ 0
        along = record.bend_line % 0
        reach = [((r.bend_line @ end) - start).dot(along) for r, _ in group for end in (0, 1)]
        fold = {"record": record, "line": [start + along * min(reach), start + along * max(reach)]}
        folds.append(fold)
        for side, edge in group[0][1].items():
            legs.setdefault(side, []).append((fold, edge))

    # A flange is a flat held by one bend; both legs of an L are flanges.
    outline = _polyline(blank.outer_wire(), 0.001)
    flanges = []
    for face, held in legs.items():
        if len(held) != 1:
            continue
        fold, tangent = held[0]
        across = (tangent % 0).cross(Vector(0, 0, 1))
        points = [e @ (i / 8) for e in face.outer_wire().edges() for i in range(9)]
        longest = max(abs((p - tangent @ 0).dot(across)) for p in points)
        strip = math.radians(fold["record"].angle) * fold["record"].neutral_radius / 2
        flanges.append((fold, longest, *_flange_reach(outline, fold["line"], tangent @ 0.5, strip)))

    # Lay the longest bend, or the longest straight side, along X.
    straight = [f["line"] for f in folds] or [
        [e @ 0, e @ 1] for e in blank.outer_wire().edges() if e.geom_type == GeomType.LINE
    ]
    if straight:
        a, b = max(straight, key=lambda line: round((line[1] - line[0]).length, 4))
        blank_turn = Location((0, 0, 0), (0, 0, -math.degrees(math.atan2(b.Y - a.Y, b.X - a.X))))
    else:
        blank_turn = Location()
    box = blank.moved(blank_turn).bounding_box()
    move = Location((-box.min.X, -box.min.Y, 0)) * blank_turn
    blank = blank.moved(move)
    _check_touching(shell, shared, records, move)

    bend_rows, dxf_bends = [], []
    for fold in folds:
        line = Edge.make_line(*fold["line"]).moved(move)
        ends = [[_num(p.X), _num(p.Y)] for p in (line @ 0, line @ 1)]
        fold["ends"] = sorted(ends)
        fold["turned"] = fold["ends"] != ends
        dxf_bends.append((line, fold["record"].up))
    folds.sort(key=lambda f: (f["ends"][0][1], f["ends"][0][0]))
    for i, fold in enumerate(folds, 1):
        fold["id"] = f"b{i}"
        bend_rows.append({
            "id": fold["id"],
            "line": fold["ends"],
            "angleDeg": _num(fold["record"].angle),
            "insideRadiusMm": _num(fold["record"].inside_radius),
            "up": fold["record"].up,
        })

    holes, cutouts = [], []
    for wire in blank.inner_wires():
        circle = _as_circle(wire)
        if circle:
            holes.append({"x": _num(circle[0].X), "y": _num(circle[0].Y), "diaMm": _num(circle[1])})
        else:
            cutouts.append(_polyline(wire))
    holes.sort(key=lambda h: (h["y"], h["x"]))
    flanges.sort(key=lambda f: (f[0]["id"], f[1]))

    flange_rows = []
    for i, (fold, length, shortest, stations) in enumerate(flanges, 1):
        row = {"id": f"f{i}", "lengthMm": _num(length), "minLengthMm": _num(shortest), "bendId": fold["id"]}
        if shortest < length - 1e-3:
            row["lengthsMm"] = [round(s, 3) for s in (stations[::-1] if fold["turned"] else stations)]
        flange_rows.append(row)

    size = blank.bounding_box().size
    result = {
        "widthMm": _num(size.X),
        "heightMm": _num(size.Y),
        "outline": _polyline(blank.outer_wire()),
        "cutouts": cutouts,
        "holes": [{"id": f"h{i}", **hole} for i, hole in enumerate(holes, 1)],
        "bends": bend_rows,
        "flanges": flange_rows,
    }
    # Twice the area over the perimeter is the width of a strip, or the wall of a ring.
    wall = 2 * blank.area / sum(edge.length for edge in blank.edges())
    if t > min(size.X, size.Y) or t > 2 * wall:
        raise NotASheet(
            f"it is {t:.4g} mm thick with walls about {wall:.4g} mm wide: a block, bar or tube with no flat face "
            "to unfold from, not a sheet"
        )
    radius = min((b["insideRadiusMm"] for b in bend_rows), default=None)
    return result, (blank, dxf_bends), radius


def _write_dxf(drawing, file):
    blank, bends = drawing
    dxf = ExportDXF(unit=Unit.MM)
    dxf.add_layer("cut")
    dxf.add_layer("bend_up", line_type=LineType.DASHED)
    dxf.add_layer("bend_down", line_type=LineType.DASHED)
    for wire in [blank.outer_wire(), *blank.inner_wires()]:
        dxf.add_shape(wire, layer="cut")
    for line, up in bends:
        dxf.add_shape(line, layer="bend_up" if up else "bend_down")
    dxf.write(str(file))


def clear_sheet(out_dir, name):
    """Remove the sheet of an earlier run, and the DXF it names."""
    record = Path(out_dir) / f"{name}.sheet.json"
    if not record.exists():
        return
    try:
        dxf = json.loads(record.read_text(encoding="utf8")).get("dxfFile")
    except (ValueError, AttributeError):
        dxf = None
    if dxf == f"{name}.dxf":
        (Path(out_dir) / dxf).unlink(missing_ok=True)
    record.unlink()


def write_sheet(out_dir, name, unfold, *, k_factor, material, step_file, source, solid=None):
    """Run unfold() -> (flat, drawing, bend radius, thickness), then write and return the Sheet."""
    out_dir = Path(out_dir)
    try:
        flat, drawing, radius, thickness = unfold()
        _write_dxf(drawing, out_dir / f"{name}.dxf")
        sheet = {
            "schema": 1,
            "name": name,
            "material": material,
            "thicknessMm": _num(thickness),
            "bendRadiusMm": radius,
            "kFactor": k_factor,
            "flat": flat,
            "dxfFile": f"{name}.dxf",
            "stepFile": step_file,
            "source": source,
        }
        if solid is not None:
            sheet["solid"] = solid
    except NotASheet as exc:
        sheet = {"schema": 1, "name": name, "unfoldable": False, "reason": str(exc), **exc.details}
    record = out_dir / f"{name}.sheet.json"
    part = out_dir / f"{name}.sheet.json.tmp"
    part.write_text(json.dumps(sheet, indent=1), encoding="utf8")
    os.replace(part, record)
    return sheet


def publish(part, name, out_dir, *, material=None, sheet=None, params=None, source=None):
    """Write <name>.stl and <name>.step and, for a sheet, <name>.dxf and <name>.sheet.json.

    Args:
        part: the finished solid.
        name: file name and STEP part name.
        out_dir: folder to write to, created when missing.
        material: free text copied into the sheet record.
        sheet: the BuildSheet's `.sheet` the part was thickened from.
        params: the SheetMetalParameters used to thicken it; needed with sheet.
        source: where the part comes from, copied into the sheet record.

    Returns:
        { name, stlFile, stepFile, dxfFile, sheet }; dxfFile is None when there
        is no flat pattern and sheet is None when no sheet was given.
    """
    check_name(name)
    if sheet is not None and params is None:
        raise TypeError("publish needs params, the SheetMetalParameters of the sheet")
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    clear_sheet(out_dir, name)

    shape = part.part if isinstance(part, BuildPart) else part
    solids = shape.solids()
    if not solids:
        raise ValueError("publish needs a solid")
    # A Part holding one solid is a Compound, and would be named COMPOUND.
    labelled = copy.copy(solids[0] if len(solids) == 1 else shape)
    labelled.label = name
    labelled.color = shape.color
    export_step(labelled, str(out_dir / f"{name}.step"))
    export_stl(labelled, str(out_dir / f"{name}.stl"))

    record = None
    if sheet is not None:
        shell = sheet if isinstance(sheet, Shell) else Shell(sheet.faces())
        volume = sum(s.volume for s in solids)
        record = write_sheet(
            out_dir,
            name,
            lambda: (*flat_pattern(shell, params, volume), params.thickness),
            k_factor=params.k_factor,
            material=material,
            step_file=f"{name}.step",
            source=source,
        )
    return {
        "name": name,
        "stlFile": f"{name}.stl",
        "stepFile": f"{name}.step",
        "dxfFile": record.get("dxfFile") if record else None,
        "sheet": record,
    }

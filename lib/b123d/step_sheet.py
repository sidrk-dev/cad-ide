#!/usr/bin/env python3
"""
Unfold the sheet-metal solid in a STEP file, whichever CAD program wrote it.

CLI:
  python step_sheet.py --step F --out DIR --name N --k-factor K [--material M] [--solid I]

writes <N>.sheet.json and, when the part unfolds, <N>.dxf. Exit 0 whether it
unfolds or is refused with a reason; exit 2 when it could not be judged.
A file of several solids is refused with a numbered list of them; --solid
takes one of those numbers, counted from 1.

A part is unfolded only when every face is accounted for: the two sides of one
sheet, and cut edges running squarely from one side to the other. Anything
else (a pocket, a boss, a blind or countersunk hole, a hole drilled straight
through a bend) would be drawn wrongly or lost, so it is refused by name.
"""

import argparse
import json
import math
import os
import sys
from pathlib import Path

from cad_ide_b123d import NotASheet, check_name, clear_sheet, faces_by_edge, flat_pattern, place, write_sheet

from build123d import GeomType, SheetMetalParameters, SheetSurface, import_step, sheet_shells

LISTED = 12  # solids named in the text of a refusal; the Sheet lists them all
SQUARE_TOL_MM = 0.01  # how far a cut edge may lean over the thickness


def _check_cut_edges(solid, sides, t):
    """Refuse any face that is neither a side of the sheet nor a square cut through it."""
    side_of = {}
    for face in solid.faces():
        point = face.interior_point()
        for i, side in enumerate(sides):
            if side.distance_to(point) < 1e-4:
                side_of[face] = i
                break
    walls = {}
    for edge, faces in faces_by_edge(solid).items():
        for wall in faces:
            for face in faces:
                if wall not in side_of and face in side_of:
                    walls.setdefault(wall, []).append((edge, face))

    for wall in solid.faces():
        if wall in side_of:
            continue
        rims = walls.get(wall, [])
        at = place(wall.interior_point())
        if {side_of[face] for _, face in rims} != {0, 1}:
            if wall.geom_type not in (GeomType.PLANE, GeomType.CYLINDER, GeomType.CONE):
                raise NotASheet(
                    f"formed surface at {at} ({wall.geom_type.name.lower()}): only flats and plain cylindrical bends unfold"
                )
            raise NotASheet(
                f"not one constant thickness: the face at {at} is neither a side of the sheet nor a cut "
                "through it (a pocket, boss, step, blind hole or countersink)"
            )
        lean = max(
            abs(wall.normal_at(point).dot(face.normal_at(point)))
            for edge, face in rims
            for point in (edge @ (i / 10) for i in range(1, 10, 2))
        )
        if lean * t > SQUARE_TOL_MM:
            kind = "a countersink or chamfer" if wall.geom_type == GeomType.CONE else "a chamfer, or a cut made straight through a bend"
            raise NotASheet(
                f"the cut edge at {at} is not square to the sheet (up to {math.degrees(math.asin(min(1.0, lean))):.3g} "
                f"degrees off): {kind}. The two sides give different flat patterns"
            )


def _surface(solid, shell):
    """Which side of its material the shell is, going by its normals."""
    inward = set()
    for face in shell.faces():
        point = face.interior_point()
        inward.add(solid.is_inside(point + face.normal_at(point) * 1e-2))
    if len(inward) != 1:
        raise NotASheet("the faces of one side of the sheet do not all face the same way")
    return SheetSurface.OUTSIDE if inward.pop() else SheetSurface.INSIDE


def _choose(solids, number):
    """The numbered solid, or the only one; NotASheet with the list when there is a choice to make."""
    if number is not None:
        return solids[number - 1]
    if len(solids) == 1:
        return solids[0]
    if not solids:
        raise NotASheet("the file holds no solid, only surfaces or curves")
    listed = [
        {"index": i, "sizeMm": [round(v, 3) + 0.0 for v in solid.bounding_box().size]} for i, solid in enumerate(solids, 1)
    ]
    text = "; ".join(f"{s['index']}: " + " x ".join(f"{v:.4g}" for v in s["sizeMm"]) + " mm" for s in listed[:LISTED])
    more = f"; and {len(listed) - LISTED} more" if len(listed) > LISTED else ""
    raise NotASheet(f"the file holds {len(solids)} solids; choose one to unfold ({text}{more})", solids=listed)


def unfold_solid(solid, k_factor):
    """(flat, drawing, bend radius, thickness) of a solid; NotASheet when it has none."""
    solid = solid.clean().solids()[0]
    refusals = []
    for guess in _thicknesses(solid):
        found = False
        try:
            one, other, t = sheet_shells(solid, guess)
            found = True
            _check_cut_edges(solid, (one, other), t)
            params = SheetMetalParameters(thickness=t, k_factor=k_factor, sheet_surface=_surface(solid, one))
            return (*flat_pattern(one, params, solid.volume), t)
        except NotASheet as exc:
            refusals.append((not found, str(exc)))
        except ValueError as exc:
            if found:
                raise
            refusals.append((not found, f"not one sheet of constant thickness: {exc}"))
    # The reason from the guess that got furthest says the most.
    raise NotASheet(min(refusals, key=lambda r: r[0])[1])


def _thicknesses(solid):
    """Thicknesses worth trying, most likely first.

    Left to itself sheet_shells reads a hole concentric with a round edge as
    the two sides of a bend. The material behind the largest flat is a better
    first guess; None lets sheet_shells measure for itself.
    """
    flats = solid.faces().filter_by(GeomType.PLANE)
    if not flats:
        return [None]
    largest = max(flats, key=lambda f: f.area)
    normal, point = largest.normal_at(), largest.interior_point()
    behind = {
        round((point - f.interior_point()).dot(normal), 6)
        for f in flats
        if f.normal_at().dot(normal) < -1 + 1e-6
    }
    return sorted(d for d in behind if d > 1e-3)[:3] + [None]


def convert(step, out_dir, name, *, k_factor, material=None, solid=None):
    """Write the Sheet of a STEP file, and its DXF when it unfolds. Returns the Sheet.

    solid is the number, from 1, of the solid to unfold in a file of several.
    """
    check_name(name)
    step, out_dir = Path(step), Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    clear_sheet(out_dir, name)
    if not 0 <= k_factor <= 1:
        raise ValueError(f"k-factor {k_factor} is not between 0 and 1")
    if not step.is_file():
        raise FileNotFoundError(f"no STEP file at {step}")
    solids = import_step(str(step)).solids()
    if solid is not None and not 1 <= solid <= len(solids):
        raise ValueError(f"there is no solid {solid}: the file holds {len(solids)} solids, counted from 1")
    beside = step.resolve().parent == out_dir.resolve()
    return write_sheet(
        out_dir,
        name,
        lambda: unfold_solid(_choose(solids, solid), k_factor),
        k_factor=k_factor,
        material=material,
        step_file=step.name if beside else None,
        source=step.name,
        solid=solid,
    )


def main():
    parser = argparse.ArgumentParser(description="Unfold a sheet-metal STEP solid")
    parser.add_argument("--step", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--name", required=True)
    parser.add_argument("--k-factor", required=True, type=float)
    parser.add_argument("--material")
    parser.add_argument("--solid", type=int, help="number of the solid to unfold, from 1")
    args = parser.parse_args()
    try:
        sheet = convert(args.step, args.out, args.name, k_factor=args.k_factor, material=args.material, solid=args.solid)
    except Exception as exc:
        sys.stderr.write(json.dumps({"ok": False, "error": type(exc).__name__, "message": str(exc)}) + "\n")
        return 2
    print(json.dumps({"ok": True, "unfoldable": "flat" in sheet, "reason": sheet.get("reason")}))
    return 0


if __name__ == "__main__":
    code = main()
    sys.stdout.flush()
    sys.stderr.flush()
    os._exit(code)  # a kernel crash at interpreter exit must not change the result

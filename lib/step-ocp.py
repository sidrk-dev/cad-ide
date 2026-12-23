#!/usr/bin/env python3
"""
Convert a STEP file into binary STL meshes + exact B-rep engineering metadata
(volume, surface area, CoM, bbox, unit-density inertia tensor, coaxial
cylindrical bores/shafts, planar face count, watertight status) using OCP.

CLI:
  python lib/step-ocp.py --input <file.step> --outdir <cache_dir>
      [--linear-deflection 0.15] [--angular-deflection 0.5] [--manifest-only]
"""

import argparse
import hashlib
import json
import math
import os
import re
import sys
import traceback


def emit_error(code, message, detail=None):
    payload = {"ok": False, "error": code, "message": str(message)}
    if detail:
        payload["detail"] = str(detail)
    sys.stderr.write(json.dumps(payload) + "\n")
    sys.stderr.flush()
    os._exit(2)


try:
    from OCP.Bnd import Bnd_Box
    from OCP.BRep import BRep_Tool
    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.BRepBndLib import BRepBndLib
    from OCP.BRepCheck import BRepCheck_Analyzer
    from OCP.BRepGProp import BRepGProp
    from OCP.BRepLProp import BRepLProp_SLProps
    from OCP.BRepMesh import BRepMesh_IncrementalMesh
    from OCP.GeomAbs import GeomAbs_Cylinder, GeomAbs_Plane
    from OCP.gp import gp_Trsf
    from OCP.GProp import GProp_GProps
    from OCP.IFSelect import IFSelect_RetDone
    from OCP.Quantity import Quantity_Color, Quantity_TOC_RGB
    from OCP.STEPCAFControl import STEPCAFControl_Reader
    from OCP.STEPControl import STEPControl_Reader
    from OCP.StlAPI import StlAPI_Writer
    from OCP.TCollection import TCollection_AsciiString, TCollection_ExtendedString
    from OCP.TDataStd import TDataStd_Name
    from OCP.TDF import TDF_Label, TDF_LabelSequence, TDF_Tool
    from OCP.TDocStd import TDocStd_Document
    from OCP.TopAbs import (
        TopAbs_FACE,
        TopAbs_REVERSED,
        TopAbs_SHELL,
        TopAbs_SOLID,
    )
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopLoc import TopLoc_Location
    from OCP.TopoDS import TopoDS
    from OCP.XCAFDoc import XCAFDoc_ColorCurv, XCAFDoc_ColorGen, XCAFDoc_ColorSurf, XCAFDoc_DocumentTool
except Exception as exc:
    emit_error("OCP_UNAVAILABLE", "OpenCASCADE Python bindings (OCP) are not available.", exc)


IDENTITY_4X4 = [
    1.0, 0.0, 0.0, 0.0,
    0.0, 1.0, 0.0, 0.0,
    0.0, 0.0, 1.0, 0.0,
    0.0, 0.0, 0.0, 1.0,
]


def safe_name(raw, idx):
    cleaned = re.sub(r"[^A-Za-z0-9_.-]+", "_", (raw or "").strip()).strip("_.")
    if not cleaned:
        return f"Part_{idx}"
    if len(cleaned) > 100:
        h = hashlib.sha1(cleaned.encode("utf-8")).hexdigest()[:8]
        cleaned = f"{cleaned[:88]}_{h}"
    return cleaned


def round_num(val, digits=6):
    if not math.isfinite(val):
        return 0.0
    r = round(float(val), digits)
    return 0.0 if r == 0.0 else r


def is_identity_loc(loc):
    return loc is None or loc.IsIdentity()


def get_label_name(label):
    try:
        attr = TDataStd_Name()
        if label.FindAttribute(TDataStd_Name.GetID_s(), attr):
            text = attr.Get().ToExtString()
            if text:
                return str(text).strip()
    except Exception:
        pass
    return ""


def get_label_entry(label):
    try:
        s = TCollection_AsciiString()
        TDF_Tool.Entry_s(label, s)
        return s.ToCString()
    except Exception:
        return ""


def get_label_color(color_tool, label, shape=None):
    color = Quantity_Color()
    for ctype in (XCAFDoc_ColorSurf, XCAFDoc_ColorGen, XCAFDoc_ColorCurv):
        try:
            if color_tool.GetColor(label, ctype, color):
                return [
                    round_num(color.Red(), 4),
                    round_num(color.Green(), 4),
                    round_num(color.Blue(), 4),
                ]
        except Exception:
            pass
    if shape is not None:
        for ctype in (XCAFDoc_ColorSurf, XCAFDoc_ColorGen, XCAFDoc_ColorCurv):
            try:
                if color_tool.GetInstanceColor(shape, ctype, color):
                    return [
                        round_num(color.Red(), 4),
                        round_num(color.Green(), 4),
                        round_num(color.Blue(), 4),
                    ]
            except Exception:
                pass
    return None


def color_to_hex(rgb):
    if not rgb:
        return None
    r = max(0, min(255, int(round(rgb[0] * 255))))
    g = max(0, min(255, int(round(rgb[1] * 255))))
    b = max(0, min(255, int(round(rgb[2] * 255))))
    return f"#{r:02x}{g:02x}{b:02x}"


def canonicalize_axis(ax, ay, az):
    norm = math.sqrt(ax * ax + ay * ay + az * az)
    if norm < 1e-12:
        return (0.0, 0.0, 1.0)
    ax, ay, az = ax / norm, ay / norm, az / norm
    for c in (ax, ay, az):
        if abs(c) > 1e-6:
            if c < 0:
                ax, ay, az = -ax, -ay, -az
            break
    return (ax, ay, az)


def dot3(a, b):
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def cross_norm(a, b):
    cx = a[1] * b[2] - a[2] * b[1]
    cy = a[2] * b[0] - a[0] * b[2]
    cz = a[0] * b[1] - a[1] * b[0]
    return math.sqrt(cx * cx + cy * cy + cz * cz)


def extract_cylinders(shape, max_cylinders=64):
    raw_cyls = []
    planar_count = 0
    face_exp = TopExp_Explorer(shape, TopAbs_FACE)
    while face_exp.More():
        face = TopoDS.Face_s(face_exp.Current())
        face_exp.Next()
        try:
            surf = BRepAdaptor_Surface(face, True)
        except Exception:
            continue
        stype = surf.GetType()
        if stype == GeomAbs_Plane:
            planar_count += 1
            continue
        if stype != GeomAbs_Cylinder:
            continue

        try:
            cyl = surf.Cylinder()
            radius = float(cyl.Radius())
            if not math.isfinite(radius) or radius <= 1e-5:
                continue
            loc = cyl.Location()
            ax_dir = cyl.Axis().Direction()
            raw_axis = (float(ax_dir.X()), float(ax_dir.Y()), float(ax_dir.Z()))
            axis = canonicalize_axis(*raw_axis)
            sign = 1.0 if dot3(raw_axis, axis) >= 0 else -1.0

            origin = (float(loc.X()), float(loc.Y()), float(loc.Z()))
            v1 = float(surf.FirstVParameter())
            v2 = float(surf.LastVParameter())
            if not (math.isfinite(v1) and math.isfinite(v2)):
                continue
            t1, t2 = v1 * sign, v2 * sign
            t_min, t_max = (t1, t2) if t1 <= t2 else (t2, t1)
            depth = t_max - t_min
            if depth < 1e-4:
                continue

            # Anchor point on axis shifted to reference plane orthogonal to axis (dot(anchor, axis) == 0).
            orig_proj = dot3(origin, axis)
            anchor = (
                origin[0] - orig_proj * axis[0],
                origin[1] - orig_proj * axis[1],
                origin[2] - orig_proj * axis[2],
            )
            abs_t_min = orig_proj + t_min
            abs_t_max = orig_proj + t_max

            # Determine whether cylinder face is an internal bore or external shaft/boss.
            u_mid = 0.5 * (float(surf.FirstUParameter()) + float(surf.LastUParameter()))
            v_mid = 0.5 * (v1 + v2)
            slp = BRepLProp_SLProps(surf, u_mid, v_mid, 1, 1e-6)
            if slp.IsNormalDefined():
                n = slp.Normal()
                p = slp.Value()
                dx = float(p.X()) - origin[0]
                dy = float(p.Y()) - origin[1]
                dz = float(p.Z()) - origin[2]
                d_ax = dx * raw_axis[0] + dy * raw_axis[1] + dz * raw_axis[2]
                rx = dx - d_ax * raw_axis[0]
                ry = dy - d_ax * raw_axis[1]
                rz = dz - d_ax * raw_axis[2]
                outward_dot = rx * float(n.X()) + ry * float(n.Y()) + rz * float(n.Z())
                if face.Orientation() == TopAbs_REVERSED:
                    outward_dot = -outward_dot
                is_internal = outward_dot < 0.0
            else:
                is_internal = face.Orientation() == TopAbs_REVERSED

            raw_cyls.append({
                "anchor": anchor,
                "axis": axis,
                "radius": radius,
                "t_min": abs_t_min,
                "t_max": abs_t_max,
                "isInternal": is_internal,
            })
        except Exception:
            continue

    # Merge coaxial cylindrical face fragments (e.g. split seam halves of the same bore).
    groups = []
    for c in raw_cyls:
        merged = False
        for g in groups:
            if g["isInternal"] != c["isInternal"]:
                continue
            if abs(g["radius"] - c["radius"]) > 0.05:
                continue
            if abs(dot3(g["axis"], c["axis"])) < 0.999:
                continue
            diff = (
                c["anchor"][0] - g["anchor"][0],
                c["anchor"][1] - g["anchor"][1],
                c["anchor"][2] - g["anchor"][2],
            )
            perp_dist = cross_norm(diff, g["axis"])
            if perp_dist > 0.1:
                continue
            # Merge only if axial ranges overlap or nearly touch (<= 0.5 mm gap).
            if c["t_max"] < g["t_min"] - 0.5 or c["t_min"] > g["t_max"] + 0.5:
                continue
            g["t_min"] = min(g["t_min"], c["t_min"])
            g["t_max"] = max(g["t_max"], c["t_max"])
            g["radius"] = 0.5 * (g["radius"] + c["radius"])
            merged = True
            break
        if not merged:
            groups.append(dict(c))

    result = []
    for g in groups:
        t_mid = 0.5 * (g["t_min"] + g["t_max"])
        ax = g["axis"]
        anc = g["anchor"]
        cx = anc[0] + t_mid * ax[0]
        cy = anc[1] + t_mid * ax[1]
        cz = anc[2] + t_mid * ax[2]
        r = g["radius"]
        depth = g["t_max"] - g["t_min"]
        result.append({
            "center": [round_num(cx, 4), round_num(cy, 4), round_num(cz, 4)],
            "axis": [round_num(ax[0], 6), round_num(ax[1], 6), round_num(ax[2], 6)],
            "radiusMm": round_num(r, 4),
            "diameterMm": round_num(r * 2.0, 4),
            "depthMm": round_num(depth, 4),
            "isInternal": bool(g["isInternal"]),
        })

    # Prioritize internal bores first, then larger diameter and depth.
    result.sort(key=lambda item: (0 if item["isInternal"] else 1, -item["diameterMm"], -item["depthMm"]))
    return result[:max_cylinders], planar_count


def extract_brep_properties(shape):
    vp = GProp_GProps()
    BRepGProp.VolumeProperties_s(shape, vp)
    volume = float(vp.Mass())
    com = vp.CentreOfMass()
    imat = vp.MatrixOfInertia()

    sp = GProp_GProps()
    BRepGProp.SurfaceProperties_s(shape, sp)
    area = float(sp.Mass())

    box = Bnd_Box()
    try:
        BRepBndLib.AddOptimal_s(shape, box, False, False)
    except Exception:
        BRepBndLib.Add_s(shape, box, False)
    if box.IsVoid():
        bmin = [0.0, 0.0, 0.0]
        bmax = [0.0, 0.0, 0.0]
    else:
        xmin, ymin, zmin, xmax, ymax, zmax = box.Get()
        bmin = [round_num(xmin, 4), round_num(ymin, 4), round_num(zmin, 4)]
        bmax = [round_num(xmax, 4), round_num(ymax, 4), round_num(zmax, 4)]
    bsize = [
        round_num(bmax[0] - bmin[0], 4),
        round_num(bmax[1] - bmin[1], 4),
        round_num(bmax[2] - bmin[2], 4),
    ]

    # Watertight check: must have at least one closed shell and valid B-rep topology.
    shell_exp = TopExp_Explorer(shape, TopAbs_SHELL)
    shell_count = 0
    all_closed = True
    while shell_exp.More():
        shell = TopoDS.Shell_s(shell_exp.Current())
        shell_count += 1
        if not shell.Closed():
            all_closed = False
        shell_exp.Next()

    brep_valid = False
    try:
        brep_valid = bool(BRepCheck_Analyzer(shape).IsValid())
    except Exception:
        brep_valid = False

    watertight = bool(shell_count > 0 and all_closed and brep_valid)
    cylinders, planar_count = extract_cylinders(shape, max_cylinders=64)

    return {
        "volumeMm3": round_num(abs(volume), 4),
        "areaMm2": round_num(abs(area), 4),
        "comMm": [round_num(com.X(), 4), round_num(com.Y(), 4), round_num(com.Z(), 4)],
        "bboxMm": {"min": bmin, "max": bmax, "size": bsize},
        "inertiaUnitDensity": {
            "ixx": round_num(imat.Value(1, 1), 4),
            "iyy": round_num(imat.Value(2, 2), 4),
            "izz": round_num(imat.Value(3, 3), 4),
            "ixy": round_num(imat.Value(1, 2), 4),
            "ixz": round_num(imat.Value(1, 3), 4),
            "iyz": round_num(imat.Value(2, 3), 4),
        },
        "cylinders": cylinders,
        "planarFaceCount": int(planar_count),
        "watertight": watertight,
        "brepValid": brep_valid,
    }


def tessellate_to_stl(shape, out_path, linear_deflection, angular_deflection):
    # Mesh the shape (parallel enabled for large assemblies).
    BRepMesh_IncrementalMesh(shape, float(linear_deflection), False, float(angular_deflection), True)
    writer = StlAPI_Writer()
    writer.ASCIIMode = False
    ok = writer.Write(shape, out_path)
    return bool(ok and os.path.exists(out_path) and os.path.getsize(out_path) > 84)


def split_solids(shape):
    solids = []
    exp = TopExp_Explorer(shape, TopAbs_SOLID)
    while exp.More():
        solids.append(TopoDS.Solid_s(exp.Current()))
        exp.Next()
    if solids:
        return solids
    return [shape]


def collect_xcaf_occurrences(step_path):
    doc = TDocStd_Document(TCollection_ExtendedString("MDTV-XCAF"))
    reader = STEPCAFControl_Reader()
    reader.SetColorMode(True)
    reader.SetNameMode(True)
    reader.SetLayerMode(True)
    status = reader.ReadFile(step_path)
    if status != IFSelect_RetDone:
        return [], "read_error"
    if not reader.Transfer(doc):
        return [], "transfer_error"

    shape_tool = XCAFDoc_DocumentTool.ShapeTool_s(doc.Main())
    color_tool = XCAFDoc_DocumentTool.ColorTool_s(doc.Main())
    free_labels = TDF_LabelSequence()
    shape_tool.GetFreeShapes(free_labels)
    if free_labels.Length() == 0:
        return [], "empty"

    occurrences = []

    def walk(label, parent_loc, group_name, inherited_color, override_name):
        lbl_name = get_label_name(label)
        cur_name = override_name or lbl_name
        lbl_color = get_label_color(color_tool, label) or inherited_color

        if shape_tool.IsReference_s(label):
            ref_label = TDF_Label()
            if not shape_tool.GetReferredShape_s(label, ref_label):
                return
            comp_loc = shape_tool.GetLocation_s(label)
            next_loc = parent_loc.Multiplied(comp_loc)
            ref_shape = None
            try:
                ref_shape = shape_tool.GetShape_s(ref_label)
            except Exception:
                pass
            inst_color = get_label_color(color_tool, label, ref_shape) or lbl_color
            walk(ref_label, next_loc, group_name, inst_color, lbl_name or override_name)
            return

        if shape_tool.IsAssembly_s(label):
            next_group = cur_name or group_name
            comps = TDF_LabelSequence()
            shape_tool.GetComponents_s(label, comps)
            for i in range(1, comps.Length() + 1):
                walk(comps.Value(i), parent_loc, next_group, lbl_color, "")
            return

        # Leaf simple shape or compound.
        try:
            base_shape = shape_tool.GetShape_s(label)
        except Exception:
            return
        if base_shape is None or base_shape.IsNull():
            return

        # Strip any location embedded on the prototype itself so proto transforms stay exact.
        shape_own_loc = base_shape.Location()
        if not is_identity_loc(shape_own_loc):
            world_loc = parent_loc.Multiplied(shape_own_loc)
            unlocated_base = base_shape.Located(TopLoc_Location())
        else:
            world_loc = parent_loc
            unlocated_base = base_shape

        entry = get_label_entry(label)
        solids = split_solids(unlocated_base)
        leaf_color = lbl_color or get_label_color(color_tool, label, base_shape)

        for s_idx, solid in enumerate(solids):
            proto_key = f"{entry}#{s_idx}"
            base_name = cur_name or f"Part_{len(occurrences)}"
            if len(solids) > 1:
                base_name = f"{base_name}_s{s_idx}"
            occurrences.append({
                "name": base_name,
                "group": group_name or "Assembly",
                "colorRgb": leaf_color,
                "colorHex": color_to_hex(leaf_color),
                "protoKey": proto_key,
                "protoShape": solid,
                "worldLoc": world_loc,
            })

    for i in range(1, free_labels.Length() + 1):
        walk(free_labels.Value(i), TopLoc_Location(), "Assembly", None, "")

    return occurrences, "xcaf"


def collect_flat_occurrences(step_path):
    reader = STEPControl_Reader()
    status = reader.ReadFile(step_path)
    if status != IFSelect_RetDone:
        emit_error("STEP_READ_FAILED", f"Failed to read STEP file: {step_path}")
    reader.TransferRoots()
    one_shape = reader.OneShape()
    if one_shape is None or one_shape.IsNull():
        emit_error("STEP_EMPTY", f"STEP file yielded no shapes: {step_path}")
    solids = split_solids(one_shape)
    stem = os.path.splitext(os.path.basename(step_path))[0]
    occurrences = []
    for idx, solid in enumerate(solids):
        name = stem if len(solids) == 1 else f"{stem}_{idx}"
        occurrences.append({
            "name": name,
            "group": "STEP Solids",
            "colorRgb": None,
            "colorHex": None,
            "protoKey": f"flat#{idx}",
            "protoShape": solid,
            "worldLoc": TopLoc_Location(),
        })
    return occurrences, "flat"


def main():
    parser = argparse.ArgumentParser(description="Convert STEP to STL + exact B-rep metadata via OCP.")
    parser.add_argument("--input", required=True, help="Input STEP/STP file path")
    parser.add_argument("--outdir", required=True, help="Output cache directory")
    parser.add_argument("--linear-deflection", type=float, default=0.15)
    parser.add_argument("--angular-deflection", type=float, default=0.5)
    parser.add_argument("--manifest-only", action="store_true")
    args = parser.parse_args()

    step_path = os.path.abspath(args.input)
    out_dir = os.path.abspath(args.outdir)
    if not os.path.isfile(step_path):
        emit_error("INPUT_NOT_FOUND", f"Input STEP file not found: {step_path}")

    os.makedirs(out_dir, exist_ok=True)

    occurrences, reader_mode = collect_xcaf_occurrences(step_path)
    if not occurrences:
        occurrences, reader_mode = collect_flat_occurrences(step_path)

    # Count prototype reuse, reported as isInstance and stats.instancedCount.
    proto_counts = {}
    for occ in occurrences:
        k = occ["protoKey"]
        proto_counts[k] = proto_counts.get(k, 0) + 1

    seen_protos = set()
    used_names = set()
    parts = []
    unique_meshes = 0
    instanced_count = 0

    for idx, occ in enumerate(occurrences):
        base_safe = safe_name(occ["name"], idx)
        part_name = base_safe
        suffix = 1
        while part_name.lower() in used_names:  # file names may be case-insensitive
            suffix += 1
            part_name = f"{base_safe}_{suffix}"
        used_names.add(part_name.lower())

        proto_key = occ["protoKey"]
        is_instanced = proto_counts[proto_key] > 1
        proto_shape = occ["protoShape"]
        world_loc = occ["worldLoc"]
        placed_shape = proto_shape if is_identity_loc(world_loc) else proto_shape.Located(world_loc)

        # One world-placed STL per occurrence, repeated shapes included: the viewer and the checks
        # list one part per STL file and draw it where it is, without applying a transform.
        mesh_file = None
        if not args.manifest_only:
            mesh_file = f"{part_name}.stl"
            stl_path = os.path.join(out_dir, mesh_file)
            if tessellate_to_stl(placed_shape, stl_path, args.linear_deflection, args.angular_deflection):
                unique_meshes += 1
            else:
                mesh_file = None
        if is_instanced:
            if proto_key in seen_protos:
                instanced_count += 1
            seen_protos.add(proto_key)

        props = extract_brep_properties(placed_shape)

        part_entry = {
            "name": part_name,
            "displayName": occ["name"],
            "group": occ["group"],
            "file": mesh_file,
            "isInstance": is_instanced,
            "transform": list(IDENTITY_4X4),
            "colorRgb": occ["colorRgb"],
            "colorHex": occ["colorHex"],
            **props,
        }
        parts.append(part_entry)

    st = os.stat(step_path)
    meta = {
        "schemaVersion": 1,
        "backend": "ocp",
        "readerMode": reader_mode,
        "source": {
            "path": step_path,
            "filename": os.path.basename(step_path),
            "size": int(st.st_size),
            "mtimeMs": round_num(st.st_mtime * 1000.0, 3),
        },
        "tessellation": {
            "linearDeflection": float(args.linear_deflection),
            "angularDeflection": float(args.angular_deflection),
            "manifestOnly": bool(args.manifest_only),
        },
        "stats": {
            "partCount": len(parts),
            "uniqueMeshCount": unique_meshes,
            "instancedCount": instanced_count,
        },
        "parts": parts,
    }

    final_path = os.path.join(out_dir, "step_meta.json")
    tmp_path = os.path.join(out_dir, f"step_meta.json.tmp.{os.getpid()}")
    with open(tmp_path, "w", encoding="utf-8") as fp:
        json.dump(meta, fp, indent=2)
    os.replace(tmp_path, final_path)

    summary = {
        "ok": True,
        "backend": "ocp",
        "readerMode": reader_mode,
        "partCount": len(parts),
        "uniqueMeshCount": unique_meshes,
        "instancedCount": instanced_count,
        "metaPath": final_path,
    }
    sys.stdout.write(f"CAD_IDE_STEP_OK {json.dumps(summary)}\n")
    sys.stdout.flush()
    # Avoid known OCCT C++ destructor segfaults on Windows.
    os._exit(0)


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception as exc:
        emit_error("STEP_CONVERSION_FAILED", str(exc), traceback.format_exc())

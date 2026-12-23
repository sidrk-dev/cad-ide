"""Write small STEP files with known geometry: make_step.py <out_dir>.

spacer.step    ring: OD 19 mm, ID 15.2 mm, height 4 mm
assembly.step  one 3 mm dia x 12 mm pin, used twice: at (-30, 0, 10) along +Z and at (30, 0, 10) along -Y
"""
import math
import os
import sys

from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut
from OCP.BRepPrimAPI import BRepPrimAPI_MakeCylinder
from OCP.gp import gp_Ax1, gp_Dir, gp_Pnt, gp_Trsf, gp_Vec
from OCP.STEPCAFControl import STEPCAFControl_Writer
from OCP.STEPControl import STEPControl_AsIs, STEPControl_Writer
from OCP.TCollection import TCollection_ExtendedString
from OCP.TDataStd import TDataStd_Name
from OCP.TDocStd import TDocStd_Document
from OCP.TopLoc import TopLoc_Location
from OCP.XCAFDoc import XCAFDoc_DocumentTool

out = sys.argv[1]

ring = BRepAlgoAPI_Cut(
    BRepPrimAPI_MakeCylinder(9.5, 4.0).Shape(), BRepPrimAPI_MakeCylinder(7.6, 4.0).Shape()
).Shape()
writer = STEPControl_Writer()
writer.Transfer(ring, STEPControl_AsIs)
writer.Write(os.path.join(out, "spacer.step"))

doc = TDocStd_Document(TCollection_ExtendedString("MDTV-XCAF"))
tool = XCAFDoc_DocumentTool.ShapeTool_s(doc.Main())
pin = tool.AddShape(BRepPrimAPI_MakeCylinder(1.5, 12.0).Shape(), False)
root = tool.NewShape()
move_a = gp_Trsf()
move_a.SetTranslation(gp_Vec(-30, 0, 10))
move_b = gp_Trsf()
move_b.SetTranslation(gp_Vec(30, 0, 10))
turn = gp_Trsf()
turn.SetRotation(gp_Ax1(gp_Pnt(0, 0, 0), gp_Dir(1, 0, 0)), math.pi / 2)
move_b.Multiply(turn)
for name, trsf in (("pin_a", move_a), ("pin_b", move_b)):
    label = tool.AddComponent(root, pin, TopLoc_Location(trsf))
    TDataStd_Name.Set_s(label, TCollection_ExtendedString(name))
tool.UpdateAssemblies()
caf = STEPCAFControl_Writer()
caf.Transfer(doc, STEPControl_AsIs)
caf.Write(os.path.join(out, "assembly.step"))

sys.stdout.flush()
os._exit(0)  # some OCP builds crash while the interpreter shuts down

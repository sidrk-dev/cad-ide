// The Tcl script that has OpenCASCADE's DRAWEXE write the solids of a STEP file as STL files.

// Any text as one Tcl word. Every character that could mean something to Tcl is written as its code, so
// a file name such as "part[exec x].step" stays a file name.
export const tclWord = (text) => `"${text.replace(/[^A-Za-z0-9_./]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)}"`;
const pathWord = (file) => tclWord(file.replace(/\\/g, '/'));

/** `stepPath` and `outDir` are absolute. The script also writes _parts.tsv: name, group, file. */
export const stepScript = (stepPath, outDir) => `
pload ALL
catch {XClose D}
ReadStep D ${pathWord(stepPath)}
set outdir ${pathWord(outDir)}
set meta {}
set idx 0

proc safeName {s idx} {
  set clean [regsub -all {[^A-Za-z0-9_.-]} $s "_"]
  set clean [string trim $clean "_"]
  if {$clean eq ""} { set clean "Part_$idx" }
  return $clean
}

set labels [XGetFreeShapes D]
set seen {}

proc dumpLabel {doc lbl group outdir} {
  upvar 1 idx idx
  upvar 1 meta meta
  upvar 1 seen seen
  set name ""
  catch { set name [string trim [GetName $doc $lbl]] }
  set isAssy 0
  catch { set isAssy [XIsAssembly $doc $lbl] }
  set isRef 0
  catch { set isRef [XIsReference $doc $lbl] }
  if {$isAssy} {
    set grpName [safeName [expr {$name ne "" ? $name : $group}] $idx]
    set children ""
    catch { set children [XGetReferredShape $doc $lbl] }
    set comps ""
    catch { set comps [XGetComponents $doc $lbl] }
    foreach c $comps {
      dumpLabel $doc $c $grpName $outdir
    }
    return
  }
  set shName "sh_$idx"
  if {[catch { XGetShape $shName $doc $lbl }]} { return }
  set sname [safeName $name $idx]
  if {[dict exists $seen $sname]} {
    set n [expr {[dict get $seen $sname] + 1}]
    dict set seen $sname $n
    set sname "\${sname}_$n"
  } else {
    dict set seen $sname 1
  }
  set stlFile "$outdir/$sname.stl"
  if {![catch { incmesh $shName 0.15; writestl $shName $stlFile 1 }]} {
    lappend meta [list $sname $group "$sname.stl"]
    incr idx
  }
}

foreach l $labels {
  dumpLabel D $l "Assembly" $outdir
}

if {$idx == 0} {
  # Fallback: flat stepread & explode solids
  stepread ${pathWord(stepPath)} sh *
  set solids [explode sh_1 so]
  foreach s $solids {
    set sname "Solid_$idx"
    set stlFile "$outdir/$sname.stl"
    if {![catch { incmesh $s 0.15; writestl $s $stlFile 1 }]} {
      lappend meta [list $sname "STEP Solids" "$sname.stl"]
      incr idx
    }
  }
}

set fp [open "$outdir/_parts.tsv" w]
foreach row $meta {
  puts $fp "[lindex $row 0]\t[lindex $row 1]\t[lindex $row 2]"
}
close $fp
exit
`;

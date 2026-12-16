# CAD IDE sketches: a guide for AI agents

People draw 2D sketches on a flat face of a part in CAD IDE. The sketcher works like Onshape's. They then press **Send to agent**. This guide explains how to read one of those sketches and turn it into a CAD change. It also covers making or checking sketches yourself with the same solver.

## 1. What you receive

A queued request in the **Requests** panel, copied into your prompt, looks like this:

```
Sketch "Sketch 1" on a flat face of `BaseTop` (src: `R8/build_guide.py:70`): Pocket this 3 mm deep. 8 mm through hole.
  files: `.cad-ide/sketches/basetop--sketch-1--20261215-015826.json` (full geometry + constraints), `….svg`, `….png` (screenshot)
  how to read and build it: `.cad-ide/sketches/README.md`
  plane (part mesh frame, mm): point(x, y) = [0, 0, -188.78] + x·[1, 0, 0] + y·[0, 1, 0]; face normal [0, 0, 1]
  status: fully defined
  - rectangle 30 × 12 mm, corners (0, 0)–(30, 12), center (15, 6)
  - circle c17 center (38, 6), Ø3.4 mm
```

The files live in `<repo>/.cad-ide/sketches/`:

| File | Use it for |
|---|---|
| `*.json` | **The source of truth**: every point, curve, constraint and dimension, plus the plane. |
| `*.png` | A screenshot of the sketch on the part. Look at it first to understand intent. |
| `*.svg` | A clean 2D drawing in sketch coordinates. Solid lines are real geometry, dashed lines are construction, and the faint lines are the face outline. |

**The note is the instruction.** It is the text after the colon, also stored as `note` in the JSON. Sketches can also contain `text` entities, which are notes pinned to a location ("M3 heat-set insert here"). The geometry says *where*; the notes say *what to do*. If there is no note, the sketch name may say it. If neither does, ask what operation the user wants. Don't guess between a cut and a boss.

## 2. Coordinates

Each sketch lies on a plane in the **part's own mesh/STL frame**, in millimetres:

```
part_xyz = plane.origin + x * plane.u + y * plane.v
```

- `plane.normal` is the face's outward normal, so it points **out of the material**. A pocket or cut goes along `-normal`; a boss or extrusion goes along `+normal`.
- `u`, `v` and `normal` are unit vectors and form a right-handed frame (`u × v = normal`).
- Every point in the JSON also has `part: [x, y, z]`, already converted for you.
- For R8, parts are written to STL from the placed OpenCASCADE shape (`writestl` in `R8/model.py` and friends). So for most parts the mesh frame *is* the build frame, and you can use `part` coordinates directly in `ttranslate`, `pcylinder` and `bcut` calls. To check, compare a few `part` points with the part's bounding box. The JSON's `face.point` must lie on the face you expect.
- The sketch origin `(0, 0)` is the **part's own origin projected onto the face plane**. A dimension to `origin` therefore ties a feature to the part's datum.
- How the axes are chosen: on a top or bottom face, sketch x follows part +X. On an upright face, sketch y (v) follows part +Z and x runs horizontally.

## 3. JSON format (`format: "cad-ide-sketch"`, `version: 2`)

```jsonc
{
  "format": "cad-ide-sketch", "version": 2,
  "name": "Sketch 1", "model": "R8/mesh", "part": "BaseTop",
  "partFile": "R8/mesh/BaseTop.stl", "source": "R8/build_guide.py:70",
  "note": "Pocket this 3 mm deep",
  "units": "mm",
  "plane": { "origin": [..], "u": [..], "v": [..], "normal": [..] },
  "face": { "area": 9876.5, "normal": [..], "point": [..] },
  "status": { "degreesOfFreedom": 0, "fullyDefined": true },
  "summary": ["rectangle 30 × 12 mm, corners (0, 0)–(30, 12), center (15, 6)", "..."],
  "points": [ { "id": "p3", "x": 30, "y": 0, "part": [30, 0, -188.78] }, ... ],
  "entities": [ ... ],
  "constraints": [ { "id": "k12", "type": "length", "e": "l6", "value": 30, "text": "l6 length = 30 mm" }, ... ]
}
```

### Points

`{ id, x, y, part }`. Points can also carry these flags:
- `fixed`: does not move.
- `ref`: a point taken from the face's edges or vertices, i.e. existing geometry.
- `note`: the anchor of a text note.

`origin` is always present, fixed and `ref`.

### Entities

Each entity references points by id.

| type | fields | meaning |
|---|---|---|
| `line` | `p1`, `p2` | segment |
| `circle` | `c`, `r` | full circle (centre point id, radius mm) |
| `arc` | `c`, `p1`, `p2` | arc **counter-clockwise from p1 to p2** around centre `c` (viewed from outside the face, looking along `-normal`) |
| `spline` | `pts` | smooth curve through the points (centripetal Catmull-Rom) |
| `point` | `p` | a lone sketch point (a hole centre, a datum) |
| `text` | `p`, `text` | a note for you at that location |

Flags:
- `construction: true` marks helper geometry, such as centre lines, the diagonals of a centre rectangle, or a polygon's circumscribed circle. **Never cut or extrude construction geometry**; use it only to understand intent, such as symmetry or a bolt circle.
- `group: "rectN"`: lines drawn together as one rectangle.
- `edgeIndex`: geometry the user **projected from the face edges** (Onshape "Use"). It marks existing part edges, not new features.

### Constraints

`text` is a readable version of each constraint.

| type | fields | meaning |
|---|---|---|
| `h` / `v` | `e`, or `a` + `b` | line horizontal or vertical (along u / v), or two points level |
| `parallel`, `perpendicular`, `collinear`, `equal`, `tangent` | `e1`, `e2` | relation between two curves |
| `midpoint` | `p`, `e` | point at the middle of a line or arc |
| `pointOn` | `p`, `e`, *or* a face-edge spec | point lies on a curve (`e`) or on a face edge (`seg: [[x,y],[x,y]]` or `circ: [cx, cy, r]` instead of `e`) |
| `symmetric` | `a`, `b`, `e` | two points mirror about line `e` |
| `fix` | `p` or `e` | locked in place |

Coincident points are **merged** into one id, so shared ids mean connected.

**Dimensions** have a `value` in mm, or degrees for `angle`:

| type | fields | measures |
|---|---|---|
| `length` | `e` | line length |
| `dist` | `a`, `b` | point-to-point distance |
| `dx` / `dy` | `a`, `b` | horizontal / vertical (u / v) distance; `sign` says which side |
| `pointLine` | `p`, `e` | perpendicular distance from a point to a line |
| `diameter` / `radius` | `e` | circle / arc size |
| `angle` | `e1`, `e2` | angle between two lines |

A dimension with `driven: true` is a **reference dimension**: the user placed it, but the sketch was already defined there, so it only reports a value. Don't treat it as an independent requirement.

## 4. How much to trust the numbers

- **Dimensions are design intent.** If the sketch has a `diameter = 3.4` dimension, the user means 3.4 mm, even if a coordinate shows 3.3999.
- **Fully defined** (`status.fullyDefined`, black in the UI) means every point is pinned by constraints and dimensions, so you can use the coordinates as exact.
- **Under defined** (blue in the UI, `degreesOfFreedom > 0`) means some positions are freehand. Use the dimensioned values exactly and treat the rest as approximate. Round freehand positions to sensible values (0.5 mm), align them with nearby features and the part's existing grid or bolt pattern, and **say which values you assumed** in your reply. If a freehand value matters (a bearing seat, a hole that must line up with another part), ask.
- Geometry snapped to the face outline carries `pointOn` constraints or `ref` points. It is meant to touch existing edges, so make the feature meet that edge exactly.

## 5. Turning sketches into features

First decide the operation from the note: **cut/pocket**, **through-cut**, **boss/extrude**, **holes**, **slot**, **chamfer/fillet**, or **mark only**. Then:

1. **Find closed profiles.** Non-construction lines, arcs and splines whose shared point ids form a loop are profiles. Circles are closed on their own. The UI fills closed regions grey; the PNG shows them. Nested loops mean islands (a pocket with a boss left inside, or a ring).
2. **Classify each profile:**
   - Circles become **holes**. Match common sizes: Ø3.2–3.4 is M3 clearance, Ø4.0–4.2 is an M3 heat-set insert, Ø5.3–5.5 is M5 clearance, Ø6.5 is an M3 counterbore head, Ø22 is a 608 bearing. Ask before changing a size the user dimensioned.
   - Rectangles (a `group`, or 4 h/v lines) become **rectangular pockets or bosses**. Fillet arcs at corners become corner radii.
   - Slots (two parallel lines plus two tangent arcs) become **slots**.
   - Open chains (not closed) are **not** profiles. They usually mean a split line, a guide, or "cut along here". Read the note.
3. **Map to the build code.** The request says where the part comes from (`source`, e.g. `R8/build_guide.py:70`). Edit the part recipe there; never edit the STL. Typical OpenCASCADE / DRAWEXE patterns in this repo:
   - **Hole**: `pcylinder drill r depth`, then orient along `-normal` and place at the circle centre's `part` point, then `bcut part part drill`. For a hole along ±Z: `ttranslate drill cx cy z_face - depth`.
   - **Pocket from a polygon**: build a wire from the profile's `part` points (`polyline`), make a face (`mkplane`), `prism` it by `depth·(-normal)`, then `bcut`. With arcs, build edges with `circle` + `trim`, or approximate them finely.
   - **Boss**: the same profile, `prism` along `+normal`, then `bfuse`.
   - Keep feature numbers as named parameters (e.g. `POCKET_DEPTH = 3`) next to similar parameters in that file.
4. **Rebuild and check.** `source env.sh`, then `bash R8/build.sh --parts <PartName>` (seconds; CAD IDE hot-reloads the STL). Then run `bash R8/build.sh --fast` for clearances and interference. Open the part in CAD IDE: select it, press `Tab`, and check that the new feature lands where the sketch is (the sketch stays drawn on the face in part view).
5. **Reply** with what you built, which values came from dimensions, and which you assumed.

### Worked example

Note: *"Pocket the rectangle 3 mm deep, M3 clearance hole through."* The plane normal is `[0, 0, 1]`, so the face is a top face at z = -188.78.
- Rectangle 30 × 12, lower-left corner at sketch (0, 0) = part (0, 0, -188.78). Cut a 30 × 12 × 3 box from z = -191.78 up to the face.
  `box pk 0 0 -191.78 30 12 3; bcut BaseTop BaseTop pk`
- Circle Ø3.4 at sketch (38, 6) = part (38, 6, -188.78). Cut through.
  `pcylinder h 1.7 <thickness+2>; ttranslate h 38 6 <bottom-1>; bcut BaseTop BaseTop h`

When the normal is not along an axis, build the cutter in sketch coordinates with u, v, normal as its axes. Or transform it with the 4×4 matrix whose columns are `u, v, normal, origin`.

## 6. Making or checking sketches yourself

The sketcher's geometry and solver are a dependency-free ES module you can use from Node: `viewer/public/sketch-core.js`, which re-exports `sketch-model.js`. Use it to:
- check a sketch's DOF and conflicts;
- solve a sketch after changing a dimension;
- write a sketch back for the user to see. Save it to `.cad-ide/sketches/`, or POST it to `/api/sketches` with JSON `{ name, part, json, svg }`.

```js
import { createSketch, addPoint, addEntity, applyConstraint, mergePoints, analyze, solve, exportSketch, sketchToSvg }
  from './viewer/public/sketch-core.js';

const frame = { origin: [0, 0, -188.78], u: [1, 0, 0], v: [0, 1, 0], normal: [0, 0, 1] };
const sk = createSketch({ name: 'Cable slot', frame });
// rough points are fine: the solver moves them to satisfy the constraints
const [a, b, c, d] = [[0, 0], [29, 1], [31, 11], [1, 12]].map(([x, y]) => addPoint(sk, x, y).id);
const L = [[a, b], [b, c], [c, d], [d, a]].map(([p1, p2]) => addEntity(sk, { type: 'line', p1, p2 }));
L.forEach((l, i) => applyConstraint(sk, { type: i % 2 ? 'v' : 'h', e: l.id }));
mergePoints(sk, 'origin', a);                                   // coincident with the sketch origin
applyConstraint(sk, { type: 'length', e: L[0].id, value: 30 });
applyConstraint(sk, { type: 'length', e: L[1].id, value: 12 });
const hole = addEntity(sk, { type: 'circle', c: addPoint(sk, 37, 7).id, r: 1.6 });
applyConstraint(sk, { type: 'diameter', e: hole.id, value: 3.4 });
applyConstraint(sk, { type: 'dx', a: b, b: hole.c, value: 8 });
applyConstraint(sk, { type: 'dy', a: b, b: hole.c, value: 6 });
console.log(analyze(sk).dof);                                    // 0 → fully defined
const doc = exportSketch(sk, { part: 'BaseTop', note: 'Pocket 3 mm, M3 hole through' });
const svg = sketchToSvg(sk);
```

How the solver behaves:
- `applyConstraint` returns `{ ok, constraint }`.
- A dimension that doesn't remove a degree of freedom is added as **driven**.
- A constraint the solver cannot satisfy is **rejected**, and the sketch is left unchanged.

Other helpers:
- `trim`, `extend`, `fillet`, `offsetChain`, `mirror`, `polygon`, `slotAround`
- `closedLoops`: profiles as polylines
- `sketchPolylines`: everything as polylines
- `summarizeSketch`
- `constraintErrors`: conflicting constraints

Tests in `viewer/test/sketch-core.test.mjs` show each of these in use.

## 7. Driving the sketcher UI (for agents with a browser)

- **Start a sketch:** select a part, press `Tab` for part view, click a flat face, then press `Shift+S`.
- **Keys:**
  - drawing: `L` line, `C` circle, `G` corner rectangle, `R` centre rectangle, `A` 3-point arc, `Shift+A` tangent arc
  - dimensions and constraints: `D` dimension, `I` coincident, `H`/`V` horizontal/vertical, `E` equal, `B` parallel, `T` tangent
  - modify and view: `M` trim, `O` offset, `Shift+F` fillet, `U` use face edges, `Q` construction, `N` view normal
  - finishing: `Enter` finishes; `Shift+/` lists all keys
- **Typing sizes:** type a number right after drawing: a length, a diameter, or for a rectangle the width, `Enter`, then the height, `Enter`.
- **Pre-selection:** with geometry selected, a constraint key applies to it right away. The toolbar highlights the constraints that fit the selection.
- **Test hooks:** `window.cadIde.partStudio` exposes `_state` (with `sketch`, `tool`, `selection`), `_solve()`, `_refresh()`, and `_client(x, y)` (sketch mm → client pixels, for synthesising clicks).

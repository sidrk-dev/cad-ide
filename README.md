# CAD IDE

**See what your AI agent just did to your CAD, and show it what to do next.**

Coding agents can write CAD scripts, but they can't see the part, and reading a diff won't tell you whether a bracket still clears the motor. CAD IDE is a live 3D workspace that sits between you and the agent. Parts update as they're rebuilt, every change is compared with Git, and anything you click or sketch becomes a precise instruction the agent can act on.

It works with any tool that writes meshes to a folder: OpenCASCADE, CadQuery, build123d, OpenSCAD, JSCAD and others. There is no build step and one dependency (`three`).

![A part growing in place as its mesh is rebuilt, with a card listing the change in size, volume and mass](docs/media/live-reload.gif)

<sub>The demos show [Daedalus R8](https://github.com/sidrk-dev/daedalus-arm), a cable-driven robot arm with 687 parts.</sub>

**Jump to:** [Work with an agent](#work-with-an-agent) · [Inspect the design](#inspect-the-design) · [Get it built](#get-it-built) · [Quick start](#quick-start) · [Shortcuts](#keyboard-shortcuts)

---

## Work with an agent

### Watch parts change as they're rebuilt

When a mesh file changes, only that part is swapped. Your camera, selection, section cuts and pose stay where they were, and a card shows what moved: size, bounds, volume and estimated mass.

**Why it's useful:** you can stay zoomed in on one detail while the agent iterates, and catch a wrong dimension seconds after the rebuild.

### Sketch directly on a part

![Drawing a rectangle and a circle on a plate, typing their sizes, then adding a note for the agent](docs/media/sketch.gif)

Double-click a flat face and draw on it with lines, arcs, circles, slots, constraints and dimensions. The keys follow Onshape. Geometry snaps to the part's own corners, midpoints and hole centers. **Send to agent** saves the sketch as JSON, SVG and PNG, with every point in the part's coordinates.

**Why it's useful:** "put a slot about here" becomes exact geometry. The agent gets coordinates and dimensions instead of a screenshot to guess from. [How it works](#part-view--face-sketches-for-agents)

### Point at a part instead of describing it

![Clicking a part, typing a change request and copying the finished prompt](docs/media/request.gif)

Click a part, type a note and copy the prompt. It includes the part name, the source `file:line`, its size and the exact point you clicked.

**+ add** also saves the note, with the names of the selected parts, in `.cad-ide/requests.json` in the project, where an agent can read it.

**Why it's useful:** the agent doesn't have to work out which of several hundred parts you meant, or where its code lives.

### See exactly what changed

![Unchanged parts fading out, then the previous version of a plate appearing as a translucent ghost](docs/media/diff.gif)

Press `C` to fade everything that hasn't changed. Press `D` to overlay the version from Git as a ghost.

**Why it's useful:** it's a code review for geometry. If an agent asked to edit one part also touched three others, you'll see it.

---

## Inspect the design

### Cut it open

![A section plane sweeping through the base of the arm and revealing its bearings and shafts](docs/media/section.gif)

Press `X` and drag a plane along X, Y or Z, or combine all three. You can still click, measure and select the parts inside a cut.

**Why it's useful:** bearing seats, screw engagement and internal clearances are hidden from outside. Here you can check them without opening a CAD package.

### Pull the fasteners out

![Screws and nuts sliding out of the arm along their own axes, then back in](docs/media/explode.gif)

Explode the model by subassembly, radially, or by fastener only. In fastener mode the structure stays put while screws and nuts slide out along the direction they're inserted.

**Why it's useful:** it shows how the thing goes together, and whether there's room to get each screw in.

### Move the machine

![The arm folding at the elbow, then the shoulder and wrist, as sliders are dragged](docs/media/pose.gif)

Drag the joints and the whole assembly follows, including its drive cables and wiring. The panel reports whether the pose was checked for collisions and how much room is left above the worktop.

**Why it's useful:** a design that fits at rest can still hit itself halfway through a move. *This rig is specific to Daedalus R8.*

### Go straight to a collision

![Choosing a contact warning, then the arm jumping to the pose where the two parts touch](docs/media/verify.gif)

The **Verify** tab turns your check results into a list. Choose a finding to highlight both parts, jump to the pose where they touch, slice through the spot, or queue a fix for the agent.

**Why it's useful:** "ForkBase × BaseTop, q=35 f=180" in a log file becomes something you can look at.

### Find anything from the keyboard

![Opening the command palette, folding the arm, then searching for a part by name](docs/media/palette.gif)

`Ctrl+K` searches parts, groups, hardware, saved views, findings and commands in one box.

**Why it's useful:** nobody wants to scroll through a 687-row parts tree.

---

## Get it built

### Check it before you print it

![Overhanging surfaces highlighted on a printed housing, then a wall measured at 11.59 mm](docs/media/print.gif)

See overhangs in the part's real print orientation, and click any wall to measure its thickness. Walls under 1.2 mm are flagged. The card also lists the plate, material, dimensions and estimated mass.

**Why it's useful:** you find the surface that needs support before spending ten hours printing it.

### Know what to buy, and where it goes

![Searching the bill of materials for a 608 bearing, then isolating all 31 of them in the model](docs/media/bom.gif)

The **BOM** tab lists the hardware you still need and keeps track of what you have. **Locate** selects every matching part in the model.

**Why it's useful:** you can see that the arm takes thirty-one 608 bearings, and where each one sits, then export the list as a CSV.

### Design sheet metal with build123d

**New build123d Part** writes a short script with the bend radius and K-factor of the shop, builds it and shows the flat pattern. The **Flat** tab marks holes too close to a bend, flanges too short to hold and other shop findings on the drawing, and gives you the DXF. A part that has only a STEP file can be unfolded too.

**Why it's useful:** you find out that a hole will stretch before the shop does.

### Decide how parts meet, and keep the limits yours

The **Design** tab is for changes an agent makes on its own. A joint card shows both sides of a joint in one real cross-section, with its fits, loads or pin map, next to the values measured on the parts. You approve it. You lock the limits. The agent then tries one change at a time on its own Git branch, the app measures it, and you accept or reject the result.

**Why it's useful:** an agent can't pass by moving a limit, editing an approved joint or reporting its own score. The app takes the limits and approvals from your copy and does the measuring itself.

---

## Also included

- **A server that outlives the agent.** `cad-ide start` runs in the background, so it's still there when an agent's turn ends.
- **Rebuild from the viewer.** Press `R` for live build progress, step timings and quick rebuild buttons.
- **One-click export.** Press `E` to download the selected parts as `.stl`, or use the button for `.3mf`.
- **Measure** (`M`), **saved views** (`1`–`9`), shareable view links, clean PNG snapshots, and light and dark themes.

**What works with any project:** live reload, sketches, change requests, Git comparison, sections, measuring, explode, search and export. **What needs data from your project:** Verify, BOM, print details and fastener directions read result files in the [formats described below](#verification-inspector). Quick rebuild buttons expect Daedalus R8's build script.

<details>
<summary><b>Full feature reference</b></summary>

- **Zero-Dropout Background Daemon (`cad-ide start`)** — Spawns the server in its own detached session with `SIGHUP` protection, PID tracking, health checks, and log files under `~/.cad-ide/`. Never drops out when an AI coding agent finishes a turn or restarts.
- **Realtime Hot-Swap (SSE)** — Watches your CAD workspace and hot-reloads changed parts in place while preserving camera angle, visibility, selection, and section cuts.
- **Click-to-Export `.stl` & `.3mf` (`E`)** — Click any part (or `Shift+Click` multiple parts) and download an exportable `.stl` or slicer-ready `.3mf` immediately from the viewport pill or Inspector. Automatically uses print-bed-oriented STLs when available, with an in-browser binary STL exporter fallback for `.obj`/`.glb`/`.ply`/drag-and-dropped files.
- **Click-to-Identify & AI Change Request Builder** — Click any part to inspect its name, group, bounding box, clicked 3D coordinates, and source `file:line` reference. Attach quick notes and click **Copy AI Prompt** to feed exact part references straight back to your agent.
- **Interactive X / Y / Z Section Viewer (`X`)** — Independent and combinable clipping planes with interior solid tinting, plane gizmos, flip, `±1mm` / `±5mm` nudges, and **clipping-aware picking** (click internal parts exposed by a cut).
- **Changes (`C`) & Before-Ghost Diff (`D`)** — Highlights parts modified during the session or vs. Git `HEAD` and overlays the previous geometry as a translucent ghost.
- **Per-Part Geometry Deltas** — Tracks per-part volume, surface area, bounding-box dimensions, triangle count, and estimated PLA mass (`1.24 g/cm³`) across live rebuilds, surfacing a compact **Δ since last rebuild** card in the Inspector and short delta badges in the Activity panel.
- **Verification Inspector (`Verify` tab)** — Parses on-disk verification outputs (`tests/common.txt`, `touch.txt`, `strand_contacts.txt`, `clearance.csv`, `joints.csv` + `joints.json`, `wrist_fit.csv`) into a clickable 3D diagnostic list with red/amber part tinting, one-click **Go to pose** replay for sweep/strand contacts, overlap/union section slicing, AI fix prompts, staleness warnings against the newest STL, and live SSE refresh (`verify_changed`).
- **Printability Inspector (Inspector `Print` card)** — Parses `tests/print.csv`, `tests/SV06.csv`, `tests/slices.txt`, and `tests/neptune_slices.txt` to surface plate, material, bed face, print dimensions, volume & material-density mass estimate, plate support %, one-click **Select plate siblings**, a non-destructive print-orientation **Overhang view** overlay (`<42°` amber, `<30°` / `>60°` from vertical red, excluding the build plate), and interactive **Wall probe** local thickness measurement (`<1.2 mm` flagged red).
- **Live Build Status Bar & Quick-Rebuild Runner (`R`)** — Compact top-bar pill showing last build result, live elapsed timer + current step, failure state, or externally triggered agent builds. Clicking it opens a bottom drawer with a proportional step-timing waterfall, scrollable live log tail, and quick-rebuild controls (**Rebuild selected**, **Mesh only**, **Fast verify**, **Cancel**), also accessible from the Command Palette.
- **Command Palette (`Ctrl+K` / `⌘K`)** — Fuzzy-search parts (`↵` select+focus, `⇧↵` isolate), groups (`@`), built-in actions & pose presets (`>`), saved views (`#`), and Verify findings (`!`) from anywhere (even when an input is focused), with highlighted matches and `localStorage`-backed recent commands.
- **Group-Aware Explode & Fastener Pull-Out** — Choose **By group** (default, keeping subassemblies intact), **Fastener pull-out** (structural parts stay put while screws/nuts pull out along `tests/insertion.csv` load-from axes, with matching-bolt and radial fallbacks), or legacy **Radial**. Composes live with kinematic poses and hot-swapped meshes, and surfaces an **Assembly** card in the Inspector with one-click **Highlight blockers**.
- **Kinematic Pose Rig (`Pose` tab, Daedalus R8)** — Forward kinematics mirroring `R8/tests/check.cpp` across all 17 assembly groups (`part.groupIndex`), driven by `tests/motor_axes.h` constants with live `tests/envelope.csv` / `grid.csv` collision-status feedback, fold animation, sweep-contact replay, and bookmark persistence. Export always outputs unposed geometry; explode composes cleanly with posed frames.
- **Inspection View Bookmarks (`1–9` / `Shift+1–9`)** — Save, rename, delete, and share inspection views (camera, projection/ortho zoom, section planes, hidden/isolated parts by name, fastener visibility, and kinematic pose) per model in `localStorage` or via URL hash links (`#view=...`).
- **Light & Dark Editorial Modes (`T`)** — Archival paper light mode and charcoal dark mode, live-synced across UI chrome and the Three.js backdrop, lighting, floor grid, edges, and clickable 3D axis triad.
- **Hardware & Fasteners Toggle (`B`)** — One-click hide/show for screws, bolts, nuts, washers, and pins.
- **Surface-to-Surface Measure (`M`)** — Click any two surfaces (including exposed section interiors) for Euclidean distance and `ΔX / ΔY / ΔZ`.
- **Clean PNG Snapshot** — Export a studio-lit viewport snapshot over the active Light/Dark backdrop.
- **Model-Agnostic Auto-Discovery** — Reads optional `manifest.json` (or OpenCASCADE `parts.txt` + `assemble.tcl`), or works with zero config on any folder of meshes or drag-and-dropped local files.

</details>

---

## Quick Start

Requires **Node.js 18.17+**.

```bash
git clone https://github.com/sidrk-dev/cad-ide.git
cd cad-ide
npm install
```

Start it detached on any CAD project:

```bash
# Point at a CAD workspace directory (auto-discovers mesh folders & STEP files)
node bin/cad-ide.mjs start --root /path/to/your-cad-project --port 4173

# Or point directly at a specific mesh folder or .step/.stl/.glb file
node bin/cad-ide.mjs start --model /path/to/meshes-or-assembly.step --port 4173
```

Open **http://127.0.0.1:4173** in your browser.

> **Global CLI (optional):** Run `npm link` inside the `cad-ide` directory, then run `cad-ide start` from inside any CAD repo.

---

## Daemon Commands (Zero-Dropout)

Because AI coding agents often terminate child processes when a turn ends, always use the `cad-ide` CLI instead of running `node server.mjs` directly inside an agent shell:

```bash
cad-ide start   [--root <dir>] [--model <path>] [--port 4173] [--host 127.0.0.1] [--open]
cad-ide status  [--port 4173]
cad-ide restart [--root <dir>] [--model <path>] [--port 4173]
cad-ide stop    [--port 4173 | --all]
cad-ide logs    [--port 4173] [--lines 60]
cad-ide serve   [--root <dir>] [--model <path>] [--port 4173]   # foreground (for systemd / dev)
cad-ide install-service [--root <dir>] [--port 4173]            # Linux systemd --user autostart
```

- **Idempotent `start`**: Re-running `start` on the same port and root is a no-op if already healthy; pointing at a different `--root` or `--model` cleanly switches the running instance.
- **Health endpoint**: `GET /api/health` returns `{ ok, name: "cad-ide", version, pid, host, port, root, uptimeSec, clients }`.
- **State & logs**: Stored in `~/.cad-ide/instances/<port>.json` and `~/.cad-ide/logs/cad-ide-<port>.log`.

---

## Supported Formats & Optional `manifest.json`

| Input | Behavior |
|---|---|
| Folder of `.stl`, `.obj`, `.glb`, `.gltf`, `.ply`, `.3mf` | Each file becomes a clickable named part; subfolders become groups automatically. |
| Standalone `.step` / `.stp` | Auto-tessellated into named parts by a Python with `OCP`, else by OpenCASCADE `DRAWEXE`. Both are looked up on `PATH`; `CAD_IDE_PYTHON` can name another Python (an absolute path or a program on `PATH`). |
| Drag & drop in browser | Drop local `.stl` / `.obj` / `.glb` / `.gltf` / `.ply` / `.3mf` files directly onto the viewport. |

### Optional `manifest.json`

Place a `manifest.json` inside any mesh directory to give parts custom groups, colors, categories (`printed`, `hardware`, `fastener`, `cable`), or clickable source file links:

```json
{
  "name": "My Robot Arm",
  "parts": [
    {
      "name": "BasePlate",
      "file": "BasePlate.stl",
      "group": "Base",
      "kind": "printed",
      "color": "#58a6ff",
      "source": "cad/base.py:42"
    },
    {
      "name": "M3_Socket_01",
      "file": "M3_Socket_01.stl",
      "group": "Fasteners",
      "kind": "fastener",
      "color": "#c9d1d9"
    }
  ]
}
```

---

## Nonprinted parts

Open **BOM** in the left sidebar. Its badge counts required hardware types still needed. The tab opens with **To buy** checked and totals the remaining units in the current filter. Search by part name or hardware spec, expand a row for notes, or choose **Locate** to focus the matching meshes. Record inventory under **Have** and clear **To buy** to see covered and optional items. **Export CSV** saves the current filter. Counts are local to this browser, model and item description. A change of specification creates a new inventory line.

A model directory can contain `BOM_hardware.csv` with `Item,Qty` columns. For folders called `mesh`, `meshes` or `assembly`, the parent inside the workspace is also searched. The optional `BOM_hardware.json` from R8 links quantities to mesh names and notes only when its CSV hash matches. The server watches both files independently of STL changes. Other models and single files show an empty tab.

To link directly to this panel use `/?model=R8%2Fmesh&tab=bom`. Run `node --test test/*` in the viewer directory to exercise parsing, inventory, filtering and live refresh.

## Verification Inspector

Open **Verify** in the left sidebar (or link directly with `/?model=R8%2Fmesh&tab=verify`). Its badge shows the failure count in red when `fail > 0` or a green `✓` when all checks pass. Filter by **Failures**, **Warnings**, **All**, or text search. Clicking any finding selects and focuses the affected parts, tints Part A red and Part B amber, and reveals **Slice here** (snaps section planes to the overlap/union box), **Queue AI fix** (adds a detailed prompt to Change Requests), and **Clear**.

- **API endpoint**: `GET /api/verify?model=<id>` returns `{ sources: [{ file, status, mtime, count }], findings: [{ id, kind, severity, parts, value, unit, pose?, source, message }], summary: { fail, warn }, newestMeshMtime, revision }`.
- **Live updates**: The server watches `tests/` alongside the model directory and broadcasts a debounced SSE `verify_changed` event whenever verification outputs change or become stale relative to rebuilt STLs.
- **Staleness**: Any result file whose `mtime` is older than the newest `.stl` in the mesh folder is marked `STALE`. Run `bash R8/build.sh --fast` to refresh home checks, or `bash R8/build.sh` for sweep and strand checks.

### Verification gates (G1–G7)

`POST /api/gates/run`, the MCP tools and the **Gates** tab of the Robot panel give each gate a verdict and say how much it covered, e.g. `3 of 4 joints checked`.

- **Missing data is not a pass.** When something that exists could not be checked, the gate is `SKIPPED` with the reason and the overall exit code is 2, not 0. Examples: a joint without a torque limit, a link with parts and no mass, a part without a readable STL mesh, a cable with no part to measure against, a board hole when no part has bore data. A robot without a support polygon needs `"fixedBase": true` if it is bolted down.
- **Mistakes in `robot.kinematics.json` fail G3 and G5 by name**: a misspelt field (`originMm` instead of `origin.xyzMm`), a joint, payload or end effector on a link that does not exist, a pose for an unknown joint.
- **Shown as a warning only**: no BOM, bores of parts without STEP data, parts that belong to no robot link, all joints at the world origin, torques checked at the home pose only.

## Design Review and build123d

- **Files.** Cards are in `design/cards/`, proposed checks in `design/checks.json`, part scripts in `parts/<name>_part.py` with output in `parts/out/`. Approvals, locked limits and the log are in `.cad-ide/design/`. Add `.cad-ide/` and `parts/out/` to `.gitignore`. If you do commit `.cad-ide/design/`, everybody who gets the project can read the log with the name you decide under. **Change…** at the top of the Design tab sets that name; otherwise it is the one Git puts on your commits. Metric names, card fields and the order of work are in the [guide for agents](docs/design-review-for-agents.md), a complete example is in [`docs/examples/design/`](docs/examples/design/checks.json), and the [`interface-first` skill](skills/interface-first/SKILL.md) gives an agent the steps.
- **What an agent can do over MCP.** Write cards and part scripts, read sections and flat patterns, start and score trials, prepare reviews, submit findings and propose checks. It has no tool to approve, withdraw, lock, repair, accept, reject, install build123d or allow a project's Python.
- **What that does not stop.** Another program on your computer could call the local server as the page does. Every decision is in the log, so look there if you see an approval you don't remember.
- **What runs, and when.** Part scripts and builds inside a trial run only when you click, and the button names the script. build123d is installed into its own environment, also on a click. A Python named in `cad-ide.json` (`build123d.python`) is not started until you have seen the command and agreed. Set `CAD_IDE_B123D_PYTHON` or `CAD_IDE_KICAD_CLI` to use your own. One thing an agent can start by itself is the main project's `build.command`, with `trigger_build`.
  Opening a project does not run the filters, hooks or other programs that its Git settings name. If a trial needs one, it is refused and the setting is named.
- **Trials** need Git and a clean project. They are worktrees in `<project>-trials/` next to it. The IDE measures a clean copy of the last commit, at the score and again when you accept. Meshes that come from a script count only when the IDE built them after the last change to a file the script could read. After a merge, one button builds what Git does not hold, and the app warns if the result differs from what the trial made.
- **Before you accept** you see every file whose content differs, with before and after pictures of changed parts. A part counts as unchanged only when its whole surface is proven to be within 0.02 mm of the old one. You tick what matters, the riskiest first: deleted parts, holes, approved joints, overlaps, boards, materials, hole depths, then other shapes. The server refuses the merge if a tick is missing or the list has changed.
- **Cards against parts.** Hole patterns, screw room and dimensions on a card are compared with the solids, and pin maps with the nets in the KiCad files. A mismatch blocks trials that change those parts.
- **Settings in `cad-ide.json`.** `design.notInModel` lists names that cards may use although no model has them. `sheet.warningsBlock` turns the shop's warnings into failures. `discovery.skipDirs` adds folders to the ones that are always skipped.
- **What is not compared.** A STEP or DXF file next to a hand-made mesh is only named. Overlaps are measured within one mesh model at a time, so a trial is refused when a part leaves the model, or the STL format, in which it was compared with others. Copies of the same names in another folder do not stand in for it. A new part in a folder of its own gets a line that says who it was not compared with. Meshes with more than 1,000,000 triangles get no volume or mass.

## Kinematic Pose Rig (Daedalus R8)

Open **Pose** in the right sidebar (or link directly with `/?model=R8%2Fmesh&tab=pose`). The tab appears automatically for Daedalus R8 assemblies and stays hidden for non-R8 models.

- **Exact `check.cpp` kinematics**: State is `(q, f, w, side)` so sweep/strand verification poses replay verbatim, with forearm-relative wrist pitch `u = w − q − f` and coupled `yaw_motor = q − w − side` displayed live. Constants (`yawMotorZ`, `pitchMotorZ`, `elbowTilt`, `elbowC`) are parsed server-side from `tests/motor_axes.h` (falling back to `ref/capstan.json` and `ref/wrist_ropes.json` if needed).
- **Presets & animation**: Jump to **Home** `(0, 0, 0, 0)`, **Fold 160°** `(0, 160, 160, 0)`, or toggle **Animate fold** to sweep `f` smoothly across the full fold range.
- **Envelope & grid status**: Displays the nearest 5° `(q, f)` cell from `tests/envelope.csv` and `tests/grid.csv` (`CLEAR`, `CAUTION`, or `EXCLUDED`) with clickable collision-pair chips to focus the colliding parts.
- **Verify & Bookmarks integration**: Sweep-contact and strand-contact findings in **Verify** include a **Go to pose** button that moves the arm to `{q, f, w, side}` and focuses the contacting parts. Saved inspection views and `#view=` share links persist the pose while remaining backward-compatible with older pose-less views.
- **Safe CAD workflow**: Hot-swapped meshes inherit the active pose and explode state, section planes / raycasting / measure / selection boxes operate in posed world space, **Explode** composes with the active pose (moving groups outward in posed world space and pulling fasteners along their posed insertion axes), and **STL / 3MF export** always writes the unposed geometry.
- **API & live refresh**: Exposed via `kinematics` on `GET /api/model?id=<id>` and `GET /api/kinematics?model=<id>` (returns `null` for non-R8 models). Changes to `tests/motor_axes.h`, `tests/envelope.csv`, `tests/grid.csv`, or `ref/*.json` stream live over SSE (`kinematics_changed`).

## Command Palette & Group-Aware Explode

- **Command Palette (`Ctrl+K` / `⌘K` or top-bar `⌘K`)**: Type to fuzzy-search across all parts, groups, actions, saved views, Verify findings, and (when available) pose presets. Filter by prefix: `>` actions & pose presets, `@` groups, `#` saved views, `!` Verify findings. Press `↵` to run (select + focus on parts) or `⇧↵` to isolate a part/group. Recently used commands appear first on an empty query.
- **Explode Modes**: Use the mode selector next to the **explode** slider in the Parts panel:
  - **By group** (default): moves every part in each `groupIndex` by one shared offset away from the assembly center so subassemblies stay intact.
  - **Fastener pull-out**: leaves structural parts stationary and pulls fasteners out along their `Load_from` axis from `tests/insertion.csv` (falling back to the matching bolt's screw axis, e.g. `FooNut` → `Foo`, or radial direction).
  - **Radial**: legacy per-part radial explode.
- **Inspector Assembly Card & Insertion API**: Selecting a part present in `tests/insertion.csv` reveals an **Assembly** card showing its load-from axis, stage, and a **Highlight blockers** button that tints `Blocked_by_if_closed` (red) and `Straight_key_blockers` (amber) parts and clears automatically on deselect.
  - **API endpoint**: `GET /api/insertion?model=<id>` parses `tests/insertion.csv` with workspace containment and returns `{ available, rows, byPart, revision }` (or `{ available: false, rows: [], byPart: {}, revision: "empty" }` for non-R8 models). Edits to `tests/insertion.csv` stream live over SSE (`insertion_changed`).

## Live Build Status & Quick-Rebuild Runner

Click the build status pill next to the **live** indicator in the top bar (or press `R`) to open the bottom build drawer:

- **Passive watching (works with external builds)**: Watches `checks/assemble8.log` and `checks/interfaces8.log` under the workspace root to parse part counts (`total` / `cached` / `built`), build duration, invalid OpenCASCADE shapes, and interface check status. On Linux, it also detects external builds in progress (`building (external)`) via recent mesh/log writes and a guarded `/proc` scan scoped to the current workspace root.
- **Quick-rebuild drawer & Command Palette**: View a step-timing waterfall scaled by `dt`, a scrollable 200-line live log tail, and trigger **Rebuild selected** (`--parts`), **Mesh only** (`--mesh-only`), **Fast verify** (`--fast`), or **Cancel** (`SIGTERM` to the child process group). The same actions are registered in the Command Palette (`Build: rebuild selected parts`, `Build: mesh only`, `Build: fast verify`, `Build: cancel`). When a build finishes cleanly, a toast reports the timing while modified meshes hot-reload automatically over SSE.
- **API endpoints & SSE**:
  - `GET /api/build/status` — returns `{ running, external, mode, startedAt, steps, tail, last: { ok, mode, totalSec, parts, cached, built, invalid, interfaces, finishedAt }, triggerEnabled }`.
  - `POST /api/build` — JSON `{ mode, parts?, modelId? }`; single-flight (returns `409` if either a runner build or an external build is already in progress).
  - `POST /api/build/cancel` — sends `SIGTERM` to the active runner process group (returns `409` if idle or external).
  - SSE `build_status` events — streamed on `/api/events`, throttled to `≤ 4/s`.
- **Security**: The build trigger is **loopback-only** (`127.0.0.1`, `localhost`, `::1`) and only enabled when `R8/build.sh` exists inside the workspace root or the workspace's `cad-ide.json` sets `build.command`; otherwise the trigger is disabled (`403`) while passive log watching remains active.
  - **`build.command` can be any program or shell command, and it runs with your user rights.** Read `cad-ide.json` before you press a rebuild button in a workspace that you did not write, as you would with a Makefile. It only runs after an explicit local request (a rebuild button, or a same-origin JSON `POST /api/build`): opening, scanning or viewing a model never starts it, and requests cannot supply or change the command.
  - Opening a project does not run programs that lie in it: `git`, Python and `DRAWEXE` are taken from absolute `PATH` entries outside the workspace, and a Python named in `cad-ide.json` runs only after you agree to it.
  - Requests can only choose one of three modes (`mesh-only`, `parts`, `fast`) — never `full` and never arbitrary flags. Part names are strictly validated against `/^[A-Za-z0-9_]+$/` (max 30) and verified against the current model's part list, so they are safe inside a `{parts}` placeholder; `R8/build.sh` gets them as separate `argv` entries.
  - **The app sends your models nowhere.** The page does load its two fonts from Google Fonts when it opens, so Google sees your IP address and browser. Without a connection it uses the fonts of your system.
  - **The browser keeps** part history, saved views, on-hand counts, sketches and recent commands for each project, under a hash of the project's folder. Sketches, views and counts from versions before this one had no project in their key: the app shows what it finds for the open model and copies it into the project only when you press **Use here**. The old entries are never deleted. A tab that is still open when the server on its address starts with another project keeps an open sketch with its own project, loads itself again and says so. What it still tries to save is refused with `409`, because each write of the page names its project in `X-Cad-Ide-Project`. Scripts and the MCP server may leave that header out.
  - The server only answers requests addressed to an IP address, `localhost`, this computer's name or the `--host` name, so that a web page cannot read your models by DNS rebinding.

## Printability Inspector

Selecting any printed part present in `tests/print.csv` reveals a **Print** card in the Inspector (hidden for non-printed hardware and non-R8 models):

- **Print metadata & plate siblings**: Shows build plate (with bed size), material, bed face, print-oriented dimensions (`W × D × H`), volume in `cm³`, estimated mass using material densities (`PLA` / `PLAplus`: `1.24`, `PETG`: `1.27`, `PETCF`: `1.30 g/cm³`), and plate support share % + layer count from `tests/slices.txt` (falling back to `tests/neptune_slices.txt`). Click **Select plate siblings** to select all loaded parts on the same plate.
- **Overhang view**: Toggles a non-destructive vertex-colored overlay mesh on the selected printed part (leaving base materials and Verify/Blocker tints untouched) evaluated in **print orientation** via the `BedFace` mapping (`+Z` → `-Z` up, `-X` → `+X` up, etc., plus `local` ±102° orientation for `shoe`/`twinshoe`). Uses PrusaSlicer's build-plate slope convention (`slopeFromPlateDeg = acos(-n · up) * 180 / π`, matching `slice.sh --support-material-threshold 42`): faces on the build plate plane are excluded, `< 42°` from the build plate (`> 48°` past vertical) are shaded **amber**, and `< 30°` from the build plate (`> 60°` past vertical) are shaded **red**. Clears automatically on deselect or toggle off.
- **Wall probe**: Toggles interactive wall-thickness probing (mutually exclusive with Measure mode; `Esc` exits). Clicking any surface on the selected part casts an inward ray along `−normal` from just inside the surface against the same mesh and displays a 3D-anchored HUD label with local wall thickness in `mm`, flagging thin walls `< 1.2 mm` (two 0.6 mm-nozzle perimeters) in **red**.
- **Command Palette actions**: `Print: toggle overhang view`, `Print: wall probe`, and `Print: select plate siblings`.
- **API & live updates**: `GET /api/printability?model=<id>` returns `{ available, byPart, plates, plateOrder, sliceProfilesAvailable, revision }` with workspace containment (empty for non-R8 models). Edits to `tests/print.csv`, `tests/SV06.csv`, `tests/slices.txt`, or `tests/neptune_slices.txt` stream debounced SSE `printability_changed` events.

## Part View & Face Sketches for Agents

Select a part and press **`Tab`** to switch from the assembly to a single-part view (press `Tab` again, or click **Assembly** in the pill at the top, to go back with your previous visibility and camera restored).

In part view, hover a part to see its flat faces highlighted; click one to select it and press **`Shift+S`** (Onshape's "new sketch" key; plain `S` works too) or double-click the face to start a sketch on it. The camera turns to look straight at the face (orthographic), the face outline becomes reference geometry you can snap, dimension and constrain to, and an Onshape-style sketcher appears. Tools, shortcuts, colours and behaviour follow Onshape's sketcher:

- **Sketch tools:** line chains (`L`; click-click or click-drag, hover back over the end point or press `Shift+A` mid-chain for a tangent arc), tangent arc (`Shift+A`), 3-point arc (`A`), center-point arc, center circle (`C`), 3-point circle, center rectangle (`R`), corner rectangle (`G`; hold `Alt` for a square), inscribed polygon, slot, spline, point (`Shift+S`) and text notes for the agent. `Q` toggles construction geometry (selected entities, or the mode for new ones).
- **Modify:** sketch fillet (`Shift+F`), Use / project face edges (`U`), trim (`M`; drag across to trim many), extend (`X`), offset (`O`), mirror.
- **Dimension (`D`):** pick a line, circle (Ø), arc (R), two points, a point and a line, or two lines (angle). Face edges, face corners and hole centers count, so you can dimension straight to the part; move the cursor to choose horizontal / vertical / aligned (or the angle quadrant), click to place, type the value. Values accept expressions (`25.4/2`, `0.5in`); negative values flip direction; a dimension that would over-define the sketch becomes driven and is shown in parentheses. Double-click a dimension to edit it, drag it to move it. Right after drawing a line, circle, arc or rectangle you can just type its size and press Enter (rectangle: width, Enter, height, Enter).
- **Constraints:** coincident (`I`), concentric (`Shift+O`), parallel (`B`), tangent (`T`), horizontal (`H`), vertical (`V`), perpendicular (`Shift+L`), equal (`E`), midpoint (`Shift+M`), normal (`Shift+K`), symmetric (`Shift+Q`) and fix (`Shift+J`). Pre-select geometry and press the key to apply at once, or pick the tool first and keep clicking pairs. With a selection, the constraints that fit it get an amber underline and are listed in the status bar; hovering one shows a dashed preview of the result before you click. Constraint icons stay out of the way: small grey glyphs only for what you hover or select (hold `Shift` on its own for a moment, or tick *Constraints*, to see them all; conflicts always show in red). Click an icon and press `Delete` to remove it.
- **Solver and colours:** a minimum-movement Gauss-Newton solver keeps every constraint satisfied while you drag. Geometry is blue while it can still move, black once fully defined, and red if it conflicts; the card shows the remaining degrees of freedom. Closed profiles get a light fill.
- **Inferences (auto-constraints):** snaps to points (coincident), face corners, edge midpoints and hole / arc centers (all fixed to the part), curves (point-on), horizontal / vertical, parallel / perpendicular to lines you hover, tangent to circles and arcs (sketch or face holes) while drawing a line, and tangent when a line leaves an arc. Dotted alignment lines appear for nearby points; aligning with the origin, a face corner or a hole center also adds the H / V constraint, which ties the sketch to the part. Hold `Shift` to draw without inferences.
- **Selection and view:** window-select left→right (fully inside) or right→left (crossing), `Space` deselects, `Delete` deletes, `Ctrl+Z` / `Ctrl+Y`. `S` opens a shortcut toolbar at the cursor, `Shift+/` lists every sketch key, `N` views normal to the sketch (again: from the other side), `F` fits, middle-drag orbits, right-drag pans. `Enter` (or ✓) finishes the sketch. In part view, `Shift+H` hides or shows finished sketches.

Describe what you want in the sketch card, then click **Send to agent**. CAD IDE writes three files under `<root>/.cad-ide/sketches/`: a `.json` with the plane frame (origin, u, v, normal in the part's mesh/STL frame), every point in both sketch and 3D part coordinates, entities, constraints and dimensions; a clean `.svg` drawing in millimetres; and a `.png` screenshot. It also keeps a copy of the agent guide ([`docs/sketches-for-agents.md`](docs/sketches-for-agents.md)) as `.cad-ide/sketches/README.md`, and queues a request in the **Requests** tab whose copied prompt lists the file paths, the guide, the plane mapping and a readable summary (e.g. `rectangle 30 × 35 mm, corners (-35, -15)–(-5, 20)`). Finished sketches stay with the part (browser local storage) and are drawn on it in part view, where you can reopen them to edit.

## Keyboard Shortcuts

| Key | Action | Key | Action |
|---|---|---|---|
| `Ctrl+K` / `⌘K` | Toggle Command Palette | `Shift+Enter` (in palette) | Isolate part / group |
| `Click` | Select part | `Shift+Click` | Multi-select |
| `E` | Export selected `.stl` | `Dbl-Click` | Focus part |
| `F` / `Shift+F` | Focus selection / Fit all | `O` | Perspective / Orthographic |
| `Esc` | Clear selection / close modal | `?` | Open Shortcuts reference |
| `X` | Toggle Section Viewer | `M` | Toggle Measure tool |
| `B` | Toggle Fasteners visibility | `C` | Highlight Changed parts |
| `D` | Toggle Before-Ghost diff | `G` | Toggle Ghost (X-ray) |
| `I` | Isolate selection | `H` / `A` | Hide selection / Show all |
| `R` | Toggle Build status drawer | `/` | Search parts |
| `T` | Toggle Light / Dark theme | `1`–`9` / `Shift+1`–`9` | Apply / save view bookmark slot |
| `[` / `]` | Toggle Left / Right panels | `Tab` | Assembly ⇄ Part view |
| `Shift+S` (part view) | Sketch on selected face | `L` `R` `G` `C` `A` `D` (sketch) | Line · Center rect · Corner rect · Circle · Arc · Dimension (Onshape keys) |

---

## Prompt to Set Up with an AI Agent

Paste this prompt into any AI coding agent (Claude Code, Codex, Cursor, Antigravity, etc.) inside your CAD project:

```text
Set up CAD IDE (https://github.com/sidrk-dev/cad-ide) as a persistent realtime 3D CAD IDE for this project:

1. Clone https://github.com/sidrk-dev/cad-ide into a `viewer/` directory in this repo (or add `viewer/` to `.gitignore` if you prefer not to track it) and run `npm install` inside `viewer/`.
2. Detect where this project outputs its 3D meshes (.stl, .obj, .glb, .gltf, .ply, .3mf) or .step/.stp files. If the project generates parts with a script, make sure each part has a clear filename (or optionally emit a `manifest.json` with part names, groups, colors, and `source: "file:line"` references).
3. Start CAD IDE using its detached daemon CLI so it NEVER drops out when an agent turn ends:
   `node viewer/bin/cad-ide.mjs start --root . --port 4173`
   (or pass `--model <path>` to target a specific folder/file).
4. Verify it is running with `node viewer/bin/cad-ide.mjs status` and confirm `http://127.0.0.1:4173/api/health` returns `ok: true`.
5. Give me the URL (http://127.0.0.1:4173) and confirm that future CAD rebuilds will hot-reload automatically.
```

---

## Re-recording the Demos

The GIFs in `docs/media` come from real mouse and keyboard input in headless Chrome. To refresh them, serve a disposable, committed copy of a Daedalus R8 checkout on another port, then run the recorder. It needs `google-chrome` and `ffmpeg`, and it rewrites one mesh in that copy while recording.

```bash
node server.mjs --root /path/to/copy --port 4175
node scripts/readme/record.mjs --root /path/to/copy            # all of them
node scripts/readme/record.mjs --root /path/to/copy sketch bom # only some
```

---

## License

MIT — see [LICENSE](./LICENSE).

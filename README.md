# CAD IDE

**An IDE for AI-driven agentic CAD.**

Drop **CAD IDE** (`cad-ide`) into any code-first CAD project (OpenCASCADE, CadQuery, build123d, OpenSCAD, JSCAD, or any folder of `.stl`/`.obj`/`.glb`/`.gltf`/`.ply`/`.3mf`/`.step` outputs). As your AI coding agent edits geometry and rebuilds parts, CAD IDE hot-swaps modified meshes in place, diffs every change against Git `HEAD`, lets you slice open cross-sections to inspect internal clearances, and turns clicked parts + 3D coordinates into copy-ready AI change-request prompts.

Zero build steps, a single dependency (`three`), **Light** and **Dark** editorial modes synced across UI and WebGL, and a **zero-dropout detached daemon** that stays alive when agents finish, cancel, or restart.

---

## Features

- **Zero-Dropout Background Daemon (`cad-ide start`)** — Spawns the server in its own detached session with `SIGHUP` protection, PID tracking, health checks, and log files under `~/.cad-ide/`. Never drops out when an AI coding agent finishes a turn or restarts.
- **Realtime Hot-Swap (SSE)** — Watches your CAD workspace and hot-reloads changed parts in place while preserving camera angle, visibility, selection, and section cuts.
- **Click-to-Identify & AI Change Request Builder** — Click any part to inspect its name, group, bounding box, clicked 3D coordinates, and source `file:line` reference. Attach quick notes and click **Copy AI Prompt** to feed exact part references straight back to your agent.
- **Interactive X / Y / Z Section Viewer (`X`)** — Independent and combinable clipping planes with interior solid tinting, plane gizmos, flip, `±1mm` / `±5mm` nudges, and **clipping-aware picking** (click internal parts exposed by a cut).
- **Changes (`C`) & Before-Ghost Diff (`D`)** — Highlights parts modified during the session or vs. Git `HEAD` and overlays the previous geometry as a translucent ghost.
- **Light & Dark Editorial Modes (`T`)** — Archival paper light mode and charcoal dark mode, live-synced across UI chrome and the Three.js backdrop, lighting, floor grid, edges, and clickable 3D axis triad.
- **Hardware & Fasteners Toggle (`B`)** — One-click hide/show for screws, bolts, nuts, washers, and pins.
- **Surface-to-Surface Measure (`M`)** — Click any two surfaces (including exposed section interiors) for Euclidean distance and `ΔX / ΔY / ΔZ`.
- **Clean PNG Snapshot** — Export a studio-lit viewport snapshot over the active Light/Dark backdrop.
- **Model-Agnostic Auto-Discovery** — Reads optional `manifest.json` (or OpenCASCADE `parts.txt` + `assemble.tcl`), or works with zero config on any folder of meshes or drag-and-dropped local files.

---

## Quick Start

Requires **Node.js 18.17+**.

```bash
git clone <YOUR_GITHUB_REPO_URL> cad-ide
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
| Standalone `.step` / `.stp` | Auto-tessellated into named parts via OpenCASCADE `DRAWEXE` when installed on `PATH`. |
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

## Keyboard Shortcuts

| Key | Action | Key | Action |
|---|---|---|---|
| `Click` | Select part | `Shift+Click` | Multi-select |
| `Dbl-Click` | Focus part | `Esc` | Clear selection / close modal |
| `F` / `Shift+F` | Focus selection / Fit all | `O` | Perspective / Orthographic |
| `X` | Toggle Section Viewer | `M` | Toggle Measure tool |
| `B` | Toggle Fasteners visibility | `C` | Highlight Changed parts |
| `D` | Toggle Before-Ghost diff | `G` | Toggle Ghost (X-ray) |
| `I` | Isolate selection | `H` / `A` | Hide selection / Show all |
| `T` | Toggle Light / Dark theme | `/` | Search parts |
| `[` / `]` | Toggle Left / Right panels | `?` | Open Shortcuts reference |

---

## Prompt for Your AI Agent

Send your friend the GitHub repository link along with this prompt so their AI coding agent (Claude Code, Codex, Cursor, Antigravity, etc.) sets up **CAD IDE** in one shot:

```text
Set up CAD IDE (<GITHUB_REPO_URL>) as a persistent realtime 3D CAD IDE for this project:

1. Clone <GITHUB_REPO_URL> into a `viewer/` directory in this repo (or add `viewer/` to `.gitignore` if you prefer not to track it) and run `npm install` inside `viewer/`.
2. Detect where this project outputs its 3D meshes (.stl, .obj, .glb, .gltf, .ply, .3mf) or .step/.stp files. If the project generates parts with a script, make sure each part has a clear filename (or optionally emit a `manifest.json` with part names, groups, colors, and `source: "file:line"` references).
3. Start CAD IDE using its detached daemon CLI so it NEVER drops out when an agent turn ends:
   `node viewer/bin/cad-ide.mjs start --root . --port 4173`
   (or pass `--model <path>` to target a specific folder/file).
4. Verify it is running with `node viewer/bin/cad-ide.mjs status` and confirm `http://127.0.0.1:4173/api/health` returns `ok: true`.
5. Give me the URL (http://127.0.0.1:4173) and confirm that future CAD rebuilds will hot-reload automatically.
```

---

## License

MIT — see [LICENSE](./LICENSE).

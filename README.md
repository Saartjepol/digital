# Digital Graffiti Studio (`DGW_js_studio`)

A fast-iteration **Three.js (WebGL2 / GLSL 300 es) + TypeScript + Svelte 5** workbench porting the Digital Graffiti Wall drawing menu, background system, and Kubelka-Munk painting engine to the browser—extended with **3D vertex/line landscape brushes**, **instanced array brushes**, **Mouse + Wacom** (pressure, virtual spray distance, tilt, barrel twist), and optional **offline Webcam Hand Tracking** (MediaPipe Hand Landmarker: open-hand spray, fist hover, 2-step Near/Far distance calibration & distance multiplier).

Designed for rapid visual brainstorming without Unity compile loops, licensing/encryption, Spout recording, or email sharing.

---

## 1. Quick Start

**Prerequisites:** [Node.js](https://nodejs.org/) `v22+` and `npm` `v10+`.

```bash
# 1. Clone from GitHub
git clone https://github.com/studioplaynl/DGW_js_studio.git
cd DGW_js_studio

# 2. Install dependencies
npm install

# 3. Start the local dev server (HMR < 50ms)
npm run dev
```

Open **`http://localhost:5173/`** in Chrome or Edge.

### Verification Commands
```bash
npm test                 # Run all 10 Vitest suites (194 automated unit & UI tests)
npm run check            # Svelte 5 + TypeScript strict typecheck (0 errors/warnings)
npm run build            # Production Vite bundle check (dist/)
npm run setup:mediapipe  # Refresh offline MediaPipe WASM & hand_landmarker.task in public/mediapipe/
```

### Everyday Controls
| Control | Action |
| :--- | :--- |
| `1` – `5` | Switch classic 2D DGW brush presets (Spray, Speckle Mist, Rim Stamp, Continuous Marker, Paint Splat) |
| Row 2 Icons | Exploratory array & 3D wall/void brushes (**Plexus Mesh**, **Neighbor Web**, **Multi-Line Sketch**, **Fur/Bristle**, **Shape Circles**, **Pattern Stripes**, **3D Wall Ridge**) |
| `Ctrl+Z` / `Ctrl+Shift+Z` (or `Ctrl+Y`) | Undo / Redo (2D tiles, async drips, spatial plexus/web pools, 3D meshes, array instances, Clear preserve) |
| `E` | Clear canvas (press Undo once to restore preserve, press again to toggle blank) |
| `S` | Export PNG snapshot |
| `←` / `→` | Previous / Next wall background (includes 6 normal/bump-mapped stone & brick walls + Black Void) |
| `Right-click` (on canvas) | Toggle Master Drawing Menu (expand ↔ `68×68` edge lip) |
| `Wheel` or `[` / `]` | Adjust virtual spray distance (radius + density) |
| `Space + Drag` / `0` | Pan canvas / Reset Zoom & Pan (toggle Zoom & Pan controls inside **Settings (`F2`)**) |
| `F2` (or **Settings** button) | Open **Settings (`F2`)** — toggle Zoom & Pan, Wall Bump Relief & light angle, 3D Inspect Orbit, and **context-sensitive options for the currently selected brush** |
| **Hand** button (top-right HUD) | Toggle optional offline Webcam Hand Tracking (Open Hand = spray, Fist = hover, 2-step Near/Far calibration + Distance Multiplier slider) |

---

## 2. Git Workflow — Personal Branches & Clean Commits

Every contributor works on **their own branch** and keeps local + remote history clean and backed up.

### Set Up Your Personal Branch
```bash
# Always start from an up-to-date main branch
git switch main
git pull origin main

# Create your own branch: <your-name>/<short-topic>
git switch -c maarten/wet-ridge-brush

# Publish your branch to GitHub immediately so tracking is wired up
git push -u origin maarten/wet-ridge-brush
```

### Coding & Commit Discipline
1. **Start every new feature from a fresh, clean commit** (`git status` clean) so diffs stay easy to review and revert.
2. **Always commit and push to your own branch**—both locally and to `origin`—after each verified milestone:
   ```bash
   npm test
   npm run check
   git add -A
   git commit -m "Add terraced cliff profile to Ridge3DBrush"
   git push
   ```
3. **Keep `main` protected:** Never push experimental or unverified work directly to `main`. Merge into `main` via Pull Request once tests, typechecks, and visual verification pass.

---

## 3. AI-Assisted Development Workflow (Plan → Subagents → Spec-Validated Tests)

This repository is structured so **humans and AI agents** can build new brushes, shaders, and 3D landscape tools rapidly without breaking existing painting or Undo/Redo guarantees.

### Step-by-Step Workflow
1. **Start from a fresh commit** on your own branch (`git status` clean, pushed to your remote branch).
2. **Explain what you want to the agent and ask for analysis + a plan first:**
   - Have the agent read [`docs/README.md`](docs/README.md), [`docs/undo-and-painting-spec.md`](docs/undo-and-painting-spec.md), and the relevant source files on disk thoroughly before editing anything.
   - Example prompt:
     > *"I want to add a 3D terraced contour-line array brush that draws parallel elevation bands with Wacom barrel twist. First analyze `docs/` and the relevant engine/UI code thoroughly and present a clear implementation & test plan."*
3. **Review and approve the plan**—checking how the feature hooks into:
   - The painting & input pipeline ([`docs/engine-and-2d-painting.md`](docs/engine-and-2d-painting.md) / [`docs/landscape-3d-and-arrays.md`](docs/landscape-3d-and-arrays.md))
   - The **Undo/Redo & Painting Spec** ([`docs/undo-and-painting-spec.md`](docs/undo-and-painting-spec.md))
4. **Build with subagents + independent test validation:**
   - **Builder subagent** implements the approved plan cleanly in `src/`.
   - **Test-Author subagent** writes deterministic Vitest tests under `tests/` validating the new feature against our **Undo/Redo and painting specification** (0-command immunity, async drip cancellation/settling, `O(1)` `array-range` slice rollback, Kubelka-Munk / straight-alpha invariants, etc.).
   - **Test-Runner subagent** independently runs `npm test`, `npm run check`, and `npm run build` (plus live browser check when UI or shaders change).
5. **Commit and push** the verified feature + tests to your personal branch (`git commit` + `git push`).

---

## 4. Documentation Index (For Humans & Agents)

| Document | Read When You Need To… |
| :--- | :--- |
| [`docs/README.md`](docs/README.md) | See the full architecture diagram, folder map, and subsystem overview |
| [`docs/undo-and-painting-spec.md`](docs/undo-and-painting-spec.md) | **Check mandatory Undo/Redo, async drip, array-brush & painting invariants** before coding or writing tests |
| [`docs/engine-and-2d-painting.md`](docs/engine-and-2d-painting.md) | Work on GLSL shaders, Kubelka-Munk mixing, 2D wall FBOs, brushes, drips, Wacom/mouse input, camera, or backgrounds |
| [`docs/landscape-3d-and-arrays.md`](docs/landscape-3d-and-arrays.md) | Build or extend 3D Ribbon/Ridge/Tube brushes, `InstancedMesh` array brushes, `DepthPlacer` (`three-mesh-bvh`), or `.glb` export |
| [`docs/hud-and-ui.md`](docs/hud-and-ui.md) | Modify the Svelte 5 Master Drawing Menu, Color Picker, Zoom/Pan Joystick, Background Drawer, Cursor Overlay, or Tweakpane Lab |
| [`docs/testing.md`](docs/testing.md) | Inspect the 7 test suites (136 tests), mocking patterns, and pre-commit verification gates |
| [`AGENTS.md`](AGENTS.md) | Quick agent entry point with hard architectural rules and context pointers |

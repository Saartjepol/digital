# Agent Guidelines — `DGW_js_studio`

Digital Graffiti Studio: Vite + TypeScript + Vanilla Three.js (WebGL2 / GLSL 300 es) + Svelte 5 HUD + Tweakpane + Vitest.

## Core Boundaries

- **Engine isolation (`src/engine/`):** Keep Three.js, WebGL2 shaders, FBOs, input math, Undo, and 3D geometry 100% framework-free TypeScript (zero Svelte/DOM coupling).
- **Svelte 5 reactivity (`src/ui/App.svelte`):** Hold imperative engine handles (`engine`, `landscape3d`, `lab`) in `$state.raw(null)` and read reactive `$state`/`$derived` values unconditionally before optional chaining inside `$effect`, so effects always track dependencies before `onMount`.
- **Plan-first + Subagent workflow:** Before implementing a feature, read the relevant `docs/` and source files, present a concise plan, then execute with separated **builder**, **test-author**, and **test-runner** subagents.
- **Git hygiene:** Repository remote is `https://github.com/studioplaynl/DGW_js_studio.git` (`origin`, default branch `main`). Work from a fresh commit on the contributor's personal branch; commit and push verified changes to that branch (never directly to `main`).

## Documentation Pointers (Load On Demand)

- **Architecture overview & file map:** [`docs/README.md`](docs/README.md) — start here on unfamiliar tasks.
- **Painting & Undo/Redo specification:** [`docs/undo-and-painting-spec.md`](docs/undo-and-painting-spec.md) — read before any change touching painting, drips, 3D strokes, array brushes, clear/preserve, or Undo/Redo.
- **2D shaders, brushes, Wacom input & backgrounds:** [`docs/engine-and-2d-painting.md`](docs/engine-and-2d-painting.md) — read for GLSL, Kubelka-Munk math, `WallCanvas2D`, `DecalBrush2D`, `DripRunner`, `MarkerBrush2D`, `InputNormalizer`, `CameraRig`, or `BackgroundManager`.
- **3D landscape & array brushes:** [`docs/landscape-3d-and-arrays.md`](docs/landscape-3d-and-arrays.md) — read for `DepthPlacer`, `Ribbon3DBrush`, `Ridge3DBrush`, `Tube3DBrush`, `ArrayBrush3D`, `LandscapeScene3D`, or `.glb` export.
- **Svelte 5 HUD & Tweakpane Lab:** [`docs/hud-and-ui.md`](docs/hud-and-ui.md) — read for `MasterDrawingMenu`, `ColorPicker`, `ZoomPanControl`, `BackgroundDrawer`, `CursorOverlay`, `Landscape3DToolbar`, or `BrainstormLab`.
- **Test suites & verification gates:** [`docs/testing.md`](docs/testing.md) — read when authoring or running tests.

## Completion Gate (Required Before Finishing Any Change)

Run all three inside `DGW_js_studio/` with exit code `0`:
```bash
npm test        # Vitest suites (must validate new/changed behavior against docs/undo-and-painting-spec.md)
npm run check   # svelte-check + tsc --noEmit (0 errors, 0 warnings)
npm run build   # Production Vite build
```
When changing WebGL shaders, canvas interaction, or HUD layout, also verify live in a browser with zero 404s, zero WebGL shader warnings, and zero runtime console errors.

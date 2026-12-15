# Svelte 5 HUD & Brainstorm Lab

The UI layer lives in [`src/ui/`](../src/ui/) and [`src/state/`](../src/state/), layered as a lightweight HTML/CSS overlay above the full-viewport Three.js `<canvas>`.

---

## 1. Reactive State — [`src/state/studioState.svelte.ts`](../src/state/studioState.svelte.ts)

Single-device Svelte 5 Runes (`$state`) store shared directly by all HUD components and synced to `PaintStudioEngine` / `LandscapeScene3D`:
- Exports `StudioState` class, `createStudioState()` factory (used by Vitest for isolated component/state tests), and singleton `studioState`.
- Key transitions enforced by the store:
  - `commitColor(hex)` normalizes `#rrggbb` / `#rgb` and **automatically restores `'brush'`** if `'eraser'` or `'eyedropper'` was active (matching DGW muscle memory).
  - `cancelEyedropper()` restores both prior tool and prior color.
  - `activeBlendMode` derives automatically from `globalPigmentMixing` + `activePreset.pigmentMixing`.

> **Critical Svelte 5 Pattern in [`src/ui/App.svelte`](../src/ui/App.svelte):**
> Hold imperative class instances (`engine`, `landscape3d`, `lab`) in `$state.raw(null)` and read reactive `$state`/`$derived` values into local `const`s **before** optional chaining inside `$effect`. Otherwise `engine?.method(signal)` short-circuits while `engine === null` before `onMount` and Svelte never tracks `signal`.

---

## 2. HUD Component Inventory

| Component | File | Responsibilities & Specs |
| :--- | :--- | :--- |
| **Root Shell** | [`App.svelte`](../src/ui/App.svelte) | Mounts `<canvas role="img" aria-label="...">`, initializes `PaintStudioEngine` + `LandscapeScene3D` + `BrainstormLab`, restores IndexedDB backgrounds, binds global shortcuts (`Ctrl+Z`/`Shift+Z`, `E`, `S`, `←/→`, `1–5`, `[`/`]`, `0`, `F2`, `Escape`, `Space` pan, `Alt` orbit, right-click menu toggle), and renders the bottom-left status pill. |
| **HUD Math** | [`menuMath.ts`](../src/ui/menuMath.ts) | Pure DOM-free helpers: `computeNearestAllowedEdge` (**top edge strictly forbidden**; uses `55%` vertical threshold), `computeEdgeChevronDeg`, `clampCardPosition`, `computeJoystickVelocity` (`0.08` deadzone, `21px` max radius, `pow(mag, 1.35)`), `computeScaleToFitRect`, `isPixelOpaqueEnough`. |
| **Drawing Menu** | [`MasterDrawingMenu.svelte`](../src/ui/MasterDrawingMenu.svelte) | Pure **2D-view** glassmorphic `260px` floating card (`rgba(18, 20, 26, 0.95)`, `16px` radius). Dedicated `<button type="button" class="drag-handle">` (2×30 dot-matrix, `setPointerCapture`, `15px` arrow-key movement, `aria-live="polite"`), auto-rotating collapse chevron, `68×68` collapsible edge lip (`Left`/`Right`/`Bottom`) with live-color `#lip-accent-bar`, **Row 1** (5 classic DGW 2D presets), **Row 2** (7 exploratory array & 3D wall/void brushes with bespoke inline SVG icons), **Utility Row** (Eraser, Eyedropper, **Settings** button), optional `ZoomPanControl` (hidden by default, toggled via `Settings → Show Zoom & Pan`), and Clear (`150ms` debounce) / Undo / Redo (flash + empty-stack shake). |
| **Color Picker** | [`ColorPicker.svelte`](../src/ui/ColorPicker.svelte) | Folder-tabbed `Grid` (`AppleGridPalette.png`, `alpha < 0.05` gutter mask) & `Spectrum` (`AppleSpectrumPalette.png`, `alpha < 0.01`) sampled via offscreen `<canvas>` `getImageData`, with `18×18` contrast reticle fading over `300ms`. |
| **Zoom & Pan** | [`ZoomPanControl.svelte`](../src/ui/ZoomPanControl.svelte) | `68×68` circular joystick (`svelte/motion` `Spring` return + RAF velocity pan) + `CANVAS` readout/reset + `-0.25x`/`+0.25x` buttons + accessible native `<input type="range" min="1" max="4" step="0.05">` with separate WebKit/Firefox pseudo-element rules and `progress()` fallback. Shown only when `studioState.showZoomPan` is enabled in Settings. |
| **Background Drawer** | [`BackgroundDrawer.svelte`](../src/ui/BackgroundDrawer.svelte) | Right-edge sliding drawer (`68×68` lip, `0.22s` cubic-out, tap + horizontal drag-pull, `15s` auto-close, `inert={!open}` for clean focus management), 4 visible `120×88` thumbnails with wrap pagination across all 13 presets (4 flat walls, 3 solids, 6 `3D Bump` normal-mapped walls + `Void` badges on black backgrounds), `+` image upload, and drag-and-drop image drop zone. |
| **Cursor Overlay** | [`CursorOverlay.svelte`](../src/ui/CursorOverlay.svelte) | Full-viewport `pointer-events: none` live brush ring (`[18px, 220px]`, white outline for Eraser), ±45° tether (auto-flips near right edge), `24×24` satellite tool badge, 3-state fade (hides while spraying, shows 5s post-Eyedropper reveal), and Undo/Redo pulse/shake feedback. |
| **Settings Panel** | [`BrainstormLab.ts`](../src/ui/BrainstormLab.ts) | Toggleable Tweakpane v4 **`Settings (F2)`** inspector with 3 folders: **Canvas & Wall Settings** (`Show Zoom & Pan`, `KM Pigment Mixing`, `Wall Bump Relief` + light azimuth/elevation, `3D Inspect Orbit`, `Export PNG`, `Export .glb`), **Mouse & Wacom Input**, and a **context-sensitive `Brush: <Selected Brush>` folder** that dynamically rebuilds whenever you switch brushes to show only that brush's live options. |

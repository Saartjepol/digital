# 2D Engine, Shaders, Input & Background Systems

Everything under [`src/engine/`](../src/engine/) is **100% framework-free TypeScript** (zero Svelte imports), making shaders, math, brushes, and Undo independently testable and reusable.

---

## 1. Engine Orchestrator — [`PaintStudioEngine.ts`](../src/engine/PaintStudioEngine.ts)

Top-level Three.js coordinator owning:
- `THREE.WebGLRenderer` (WebGL2 context, `preserveDrawingBuffer: false`, sRGB presentation)
- `THREE.Scene`, `CameraRig`, `BackgroundManager`, `WallCanvas2D`, `UndoManager`, `InputNormalizer`, `BrushTextures`
- Active 2D tools: `DecalBrush2D`, `MarkerBrush2D`, `EraserTool`, `EyedropperTool`, `DripRunner`
- Optional 3D handler hook: `setLandscape3DHandler(handler)` (wired to `LandscapeScene3D` in `App.svelte`)

Key runtime behaviors:
- **Battery-friendly RAF loop:** Automatically pauses `requestAnimationFrame` when `document.hidden` is true.
- **Mode visibility gating:** `'wall2d'` shows only the 2D wall + background; `'landscape3d'` shows only the 3D scene; `'hybrid'` renders both the 2D painted wall and 3D strokes emerging in front of it.
- **PNG Export (`exportPng(includeBackground)`):** Composites Slot 0 background + transparent wall paint into an offscreen canvas and returns a lossless PNG `Blob`.

---

## 2. GLSL 300 es Shader Suite — [`src/engine/shaders/`](../src/engine/shaders/index.ts)

All shaders are authored in GLSL ES 3.00, imported via Vite `?raw`, and share `pigmentMix.glsl` via a lightweight `// @include pigmentMix` preprocessor in [`src/engine/shaders/index.ts`](../src/engine/shaders/index.ts).

| Shader File | Purpose |
| :--- | :--- |
| [`pigmentMix.glsl`](../src/engine/shaders/pigmentMix.glsl) | 7-primary (8 pigments) 12-band Kubelka-Munk spectral mixer (`dgwDoPigmentBlend`) + perceptual sRGB SrcOver (`dgwDoSrgbAlphaBlend`) + sRGB/Linear converters. Mirrored in pure TS in [`src/engine/colorMath.ts`](../src/engine/colorMath.ts). |
| [`wallDisplay.glsl`](../src/engine/shaders/wallDisplay.glsl) | 4-tap alpha-premultiplied bilinear sampler (`samplePremultipliedBilinear`) compositing `uWallTex`, live `uDripTex`, and live `uPreviewTex` over transparent `(0,0,0,0)`. |
| [`decalStamp.glsl`](../src/engine/shaders/decalStamp.glsl) | Aspect-corrected swept segment (`uP0 → uP1`), barrel rotation `uAngle`, `uHardness`, `uOpacityStart → uOpacityEnd`, `uUseTextureColor`, and `uBlendMode` (`0` = sRGB, `1` = KM Pigment, `2` = Alpha-only Eraser). |
| [`markerMask.glsl`](../src/engine/shaders/markerMask.glsl) | Liang-Barsky slab intersection + slab-bounded Minkowski chisel sweep (`<= 28` intervals) writing coverage to linear `R8` RT under `THREE.MaxEquation`. |
| [`strokeComposite.glsl`](../src/engine/shaders/strokeComposite.glsl) | Composites linear `R8` stroke mask over `uBaseTex` using sRGB SrcOver or Kubelka-Munk Pigment. |
| [`markerWetSplit.glsl`](../src/engine/shaders/markerWetSplit.glsl) | Exact Copic marker `DryCommit` wet-zone partition (commits dried pixels outside `uWetRadius` of `uWetCenter`, retains wet pixels inside). |
| [`layerComposite.glsl`](../src/engine/shaders/layerComposite.glsl) | Single-pass up-to-10-layer perceptual sRGB compositor (ready for future Layer Mode). |

---

## 3. 2D Wall Canvas — [`WallCanvas2D.ts`](../src/engine/wall2d/WallCanvas2D.ts)

- **Render Targets:** Default `2048×1152` (resizable up to `4096×2304`), straight-alpha RGBA `wallRT`, `swapRT`, `liveDripsRT`, `previewRT`, plus linear `R8` (`THREE.RedFormat`) `markerMaskRT` & `markerDryMaskRT`—all cleared to transparent black `(0, 0, 0, 0)`.
- **Scissored Sub-Rect Ping-Pong:** `computeSegmentUvBounds()` + `computeScissorRect()` restrict GPU copies and shading to the tight UV bounding box of each stamp.
- **Tile Snapshots (`TILE_SIZE = 256`):** `computeTouchedTileIndices()`, `captureSpecificTiles()`, `captureTiles()`, `restoreTiles()`, and `diffTileSnapshots()` back `UndoManager`.
- **Optional Wet/Dry Simulation Hook (`IWetSimulationPlugin`):** Defaults to `null` (zero VRAM/pass cost). Future wet watercolor or fluid acrylic solvers can attach via `setWetSimulationPlugin(plugin)` (`deposit`, `tick`, `dryBake`, `clear`, `dispose`) with zero changes to Undo.

---

## 4. 2D Brushes, Presets & Tools — [`src/engine/wall2d/`](../src/engine/wall2d/)

Preset catalog lives in [`src/state/brushPresets.ts`](../src/state/brushPresets.ts) (exact DGW schema v4 parity):

| Slot | Preset Name | Brush Texture | Pipeline & Sub-Brushes |
| :---: | :--- | :--- | :--- |
| `0` | **Spray Can** | `brush01.png` | `DecalBrush2D` · KM Pigment · Ramp + Hybrid Speckle (`specles.png`) + Async Gravity Drips (`brush03.png`) |
| `1` | **Speckle Mist** | `specles.png` | `DecalBrush2D` · KM Pigment · Ramp + Pressure Opacity |
| `2` | **Rim Stamp** | `circle.png` | `DecalBrush2D` · sRGB SrcOver · `useTextureColor: true` + Async Drips |
| `3` | **Marker** | `marker.png` | `MarkerBrush2D` · KM Pigment · `R8` `gl.MAX` Minkowski Sweep + `4R` Copic `DryCommit` + Barrel Twist |
| `4` | **Paint Splat** | `Paint Splat.png` | `DecalBrush2D` · KM Pigment · Slow Ramp (`2500ms`) |
| — | **Eraser** | `brush10.png` | [`EraserTool.ts`](../src/engine/wall2d/EraserTool.ts) · Alpha-only subtractive (`blendMode = 2`) |
| — | **Eyedropper** | — | [`EyedropperTool.ts`](../src/engine/wall2d/EyedropperTool.ts) · 1×1 GPU readback, 20 Hz hover throttle, restores prior brush + 5s cursor badge reveal |

Texture cache: [`BrushTextures.ts`](../src/engine/wall2d/BrushTextures.ts) (`ClampToEdgeWrapping`, mipmaps off, `LinearFilter`, `NoColorSpace`).

---

## 5. Mouse + Wacom Input — [`InputNormalizer.ts`](../src/engine/InputNormalizer.ts)

Normalizes raw browser `PointerEvent`s (expanding `event.getCoalescedEvents()` for full 200+ Hz Wacom fidelity) into `PointerSample[]`:

- **Virtual Spray Distance (`virtualDistance ∈ [0, 1]`):** Maps through `evaluateDistanceRadius()` (`linear`, `easeIn` $t^{1.8}$, or symmetric `easeInOut` S-curve) to `[minBrushRadius, maxBrushRadius]`.
- **Wacom Pen Modes (`computeEffectiveDistance`):**
  - `'wide-on-press'`: Harder pressure expands radius & flow.
  - `'close-on-press'`: Mimics a real spray can—light touch = far wide soft mist, hard press = close tight core.
  - `'independent'`: Distance stays manual while pressure drives opacity/flow via `evaluatePressureCurve()` (6 curves: `linear`, `easeIn`, `easeInCubic`, `easeInQuart`, `easeOut`, `easeInOut`).
- **Barrel Twist (`resolveBarrelTwistRadians`):** Uses native Wacom Art Pen `event.twist` (`0–359°`) when present; falls back cleanly to smooth stroke tangent + `barrelTwistOffset` on mouse.

---

## 6. Camera Rig & Background System

- **[`CameraRig.ts`](../src/engine/CameraRig.ts):** Owns both `OrthographicCamera` (2D Wall `1.0x..4.0x` center-pivoted zoom + clamped pan keeping `>= 20%` screen overlap) and `PerspectiveCamera` + `OrbitControls` (3D/Hybrid modes). `screenToWallUv()` projects onto the identity wall quad (`[-aspect/2, +aspect/2] × [-0.5, +0.5]`).
- **[`BackgroundManager.ts`](../src/engine/BackgroundManager.ts):** Renders Wall Slot 0 via [`wallBackdrop.glsl`](../src/engine/shaders/wallBackdrop.glsl) with `computeCoverFitTransform()` + `THREE.MirroredRepeatWrapping` and tangent-space normal-map lighting (`computeLightDirection(azimuthDeg, elevationDeg)`). Supports 4 built-in flat walls, 3 solid backdrops (`#22262E`, `#000000`, `#F2F4F8`), **6 paired normal/bump-mapped walls** copied from Unity `WallsWithNormals/` (`public/assets/backgrounds/normals/*_S.jpg` + `*_N.jpg`), Black Void flagging (`isVoid: true` suppresses grain & enhances 3D/Plexus depth), and IndexedDB custom image persistence (`BackgroundStorage`). When a bump-mapped wall is active, [`wallDisplay.glsl`](../src/engine/shaders/wallDisplay.glsl) samples the exact same aligned normal map so painted strokes catch brick & mortar relief!

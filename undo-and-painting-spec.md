# Undo / Redo & Painting Specification

> **Authoritative Spec for Humans & Agents:** Every new brush, shader pass, drip behavior, 3D geometry tool, or array-based brush **must** satisfy the invariants in this document and ship with Vitest tests proving compliance.

Primary implementation: [`src/engine/UndoManager.ts`](../src/engine/UndoManager.ts), [`src/engine/wall2d/TileUndoTracker.ts`](../src/engine/wall2d/TileUndoTracker.ts), [`src/engine/wall2d/DripRunner.ts`](../src/engine/wall2d/DripRunner.ts), [`src/engine/colorMath.ts`](../src/engine/colorMath.ts).

---

## 1. Polymorphic Undo / Redo Contract

`UndoManager` manages a single-device linear stack (default `maxSteps = 50`) supporting **5 atomic action types**:

| Action `kind` | Payload | Undo Behavior | Redo Behavior | Eviction / Dispose Rule |
| :--- | :--- | :--- | :--- | :--- |
| `'canvas2d-tiles'` | `strokeId`, `tiles: TileDiff[]` (`256×256` RGBA buffers) | Restores every tile's `before` buffer | Restores every tile's `after` buffer | GC'd automatically |
| `'geometry3d-node'` | `strokeId`, `node`, `attach()`, `detach()`, `dispose()` | Calls `detach()` (**never** `dispose()`) | Calls `attach()` | Calls `dispose()` **only** when evicted from redo tail (on new push) or oldest-step cap |
| `'array-range'` | `strokeId`, `collectionId`, `startIndex`, `count`, `sliceData` | Calls `adapter.truncateTo(startIndex)` in `O(1)` | Calls `adapter.restoreSlice(startIndex, count, sliceData)` bit-exact | GC'd automatically |
| `'composite'` | `strokeId`, `children: UndoAction[]` | Undoes children in **reverse** order | Redoes children in **forward** order | Disposes child `'geometry3d-node'` entries on eviction |
| `'clear-preserve'` | `previousCanvas2D`, `previousScene3D` | Restores pre-clear canvas & 3D scene/arrays | Symmetrically clears back to blank | Disposes unreachable 3D nodes when invalidated |

### Mandatory Undo Invariants
1. **0-Command Tap Immunity:** An accidental tap or off-surface click that emits zero stamps/vertices/instances returns `null` from `endStroke()` and **must never** push onto the undo stack or trim the redo tail.
2. **Single-Capture Pre-Stroke Tiles:** `TileUndoTracker` ([`src/engine/wall2d/TileUndoTracker.ts`](../src/engine/wall2d/TileUndoTracker.ts)) captures each touched `256×256` tile's `before` pixels **strictly once** before the first write to that tile, regardless of how many stamps cross it.
3. **Redo-Tail Trimming:** Pushing any new stroke trims the redo stack and calls `dispose()` on any evicted `'geometry3d-node'` actions.
4. **Clear-All + "One More Undo" Preserve Recovery:**
   - Calling `clearAllWithPreserve()` cancels active drips, captures the full 2D canvas + 3D nodes + array snapshots, and clears the canvas instantaneously.
   - Pressing **Undo** on the blank canvas restores the entire pre-clear state (`isPreserveRestored === true`).
   - Pressing **Undo** or **Redo** again immediately toggles cleanly back to blank (never gets stuck).
   - Committing any fresh stroke invalidates preserve cleanly (disposing unreachable 3D nodes if blank, keeping live 3D nodes if restored).

---

## 2. Async Drip Animation Timing Spec

Implementation: [`src/engine/wall2d/DripRunner.ts`](../src/engine/wall2d/DripRunner.ts) + [`src/engine/UndoManager.ts`](../src/engine/UndoManager.ts).

1. **Live Overlay Isolation (`liveDripsRT`):** Active post-release drips animate downward (`-v` in WebGL UV space) on a dedicated `liveDripsRT` overlay composited over `wallRT`. Stroke #1's drips keep running smoothly even if the user immediately begins Stroke #2.
2. **Undo While Drips Are Still Running:**
   - Immediately calls `job.cancel()` on Stroke #1's `ActiveDripJob`, fires `onDripCancelled(strokeId)`, and restores Stroke #1's `before` tiles.
   - Clears `liveDripsRT` and **replays only remaining active drips from other strokes** (`DripPointRecord[]`) so zero ghost pixels linger and concurrent strokes keep dripping cleanly.
3. **Natural Settle Without Clobbering Newer Strokes:**
   - When all drips for `strokeId` finish (`progress >= 1`), `DripRunner` captures `before` tiles around the drip UV bounds, stamps the recorded `DripPointRecord[]` into `wallRT`, captures `after` tiles, and calls `undoManager.settleDripJob(strokeId, diffs)`.
   - `settleDripJob` preserves the **earliest `before` tile buffer** for any tile already touched by that stroke and updates `after`—even if newer strokes have been pushed on top.
4. **Early-Settle Buffer:** If a short drip completes *before* its parent stroke calls `endStroke()`, its diffs are buffered in `consumeEarlySettledDiffs(strokeId)` and merged when the parent stroke commits.

---

## 3. Array-Based Drawing Brush Spec

Implementation: [`src/engine/landscape3d/ArrayBrush3D.ts`](../src/engine/landscape3d/ArrayBrush3D.ts) + `ArrayCollectionAdapter` in [`src/engine/UndoManager.ts`](../src/engine/UndoManager.ts).

Any brush that appends into a shared GPU array (`InstancedMesh`, `BatchedMesh`, or pooled vertex/line buffers) must:
1. Register an `ArrayCollectionAdapter` (`truncateTo(newCount)` + `restoreSlice(startIndex, count, sliceData)`) under a unique `collectionId`.
2. Record its packed typed-array slice (`packInstanceSlice` / `unpackInstanceSlice`, `STRIDE_FLOATS = 19`: 16 matrix floats + 3 linear RGB floats) and emit a single `'array-range'` action per stroke.
3. Guarantee `O(1)` Undo (`count = startIndex`) and bit-exact IEEE-754 Redo (`restoreSlice`), plus `snapshotAll()` / `restoreAll()` support for Clear-All Preserve.

---

## 4. 2D & 3D Painting Quality Spec

### Color & Compositing
- **Kubelka-Munk 12-Band Spectral Mixing** ([`src/engine/shaders/pigmentMix.glsl`](../src/engine/shaders/pigmentMix.glsl), [`src/engine/colorMath.ts`](../src/engine/colorMath.ts)):
  - Yellow (`#ffff00`) + Blue (`#0000ff`) at 50/50 must mix into vibrant **Green** (linear `G > 2.0 × B` and `G > 2.5 × R`, never linear RGB grey).
  - Exact endpoint residual compensation (`t = 0` → exact `rgbA`, `t = 1` → exact `rgbB`) and self-mix fast path (overlapping same-color stamps produce zero drift).
  - Bare-canvas fast path (`current.a <= 1e-5`) returns incoming RGB/alpha bit-exact.
- **Perceptual sRGB SrcOver (`dgwDoSrgbAlphaBlend`):** Used by Tool 2 (Rim Stamp) and whenever Global KM Mixing is OFF—prevents glowing Linear-space white halos between opposing hues.
- **Zero-Fringe Straight Alpha Display ([`src/engine/shaders/wallDisplay.glsl`](../src/engine/shaders/wallDisplay.glsl)):**
  - All paint RTs clear strictly to transparent black `(0, 0, 0, 0)`.
  - Wall display uses 4-tap alpha-premultiplied bilinear sampling (`samplePremultipliedBilinear`) so unpainted/erased `a == 0` texels contribute zero RGB on any dark, white, or photographic background.

### Brush Mechanics
- **Brush Color/Shape Split:** Brush PNGs supply alpha shape only (`useTextureColor = false`, solid white RGB × paint color) except Tool 2 (`useTextureColor = true`, black rim stays black).
- **60 Hz Stationary Dwell Throttling ([`src/engine/wall2d/DecalBrush2D.ts`](../src/engine/wall2d/DecalBrush2D.ts)):** Stationary holds accumulate `dt` and stamp at most 60 times/sec (`stampDt * 60` opacity compensation) so opacity buildup/sec is framerate-independent.
- **Graceful `hitLimit` Spacing:** When `distance / spacing > hitLimit`, `effectiveSpacing` widens to `distance / hitLimit` so fast strokes never truncate.
- **Continuous Chisel Marker ([`src/engine/wall2d/MarkerBrush2D.ts`](../src/engine/wall2d/MarkerBrush2D.ts)):**
  - Linear `R8` mask with `THREE.MaxEquation` + Liang-Barsky slab-bounded Minkowski sweep (`<= 28` intervals) preserving barrel twist / chisel width.
  - Stationary squeeze-harder rule: zero additive FPS dwell; stamps only when `opacity > lastOpacity + 0.002`.
  - Copic self-crossing: triggers `commitMarkerDryZone` (`wetRadius = 2.0 * R`) every `4.0 * R` arc length.
- **Alpha-Only Eraser ([`src/engine/wall2d/EraserTool.ts`](../src/engine/wall2d/EraserTool.ts)):** Uses `brush10.png` with `uBlendMode = 2`, subtracting alpha only while preserving `dst.rgb` (no complementary-color fringes). Across multiple paint epochs, erases all active epochs atomically via a single `CompositeUndoAction` so erasing 2D paint over a 3D ridge reveals the pristine 3D ridge underneath.
- **Chronological 2D-Over-3D Painting (Option A2 — [`WallCanvas2D.ts`](../src/engine/wall2d/WallCanvas2D.ts) + [`WallArrayOverlay.ts`](../src/engine/arraybrushes/WallArrayOverlay.ts)):**
  - Pure 2D stays on `epochRT[0]` (0 extra VRAM). Drawing a 2D stroke *after* a 3D stroke lazily opens `epochRT[E]` (capped at `6` at 2K / `4` at 4K).
  - Each 3D stroke created at `afterEpoch = k` samples only 2D paint deposited *after* it (`epochRT[k+1..E-1]`, plus guarded `liveDripsRT` & `previewRT`) via wall-UV projection (`x / uWallAspect + 0.5, y + 0.5`) using 4-tap premultiplied bilinear filtering:
    - Opaque `wall-ridge` blends over-paint via Kubelka-Munk / sRGB before PBR lighting so 2D paint wraps around 3D ridge slopes even in `3D Inspect Orbit`.
    - Transparent array strokes blend into surface RGB while keeping primitive alpha `a_s` (zero double-application).
    - Additive glowing `plexus` wires/stars scale alpha by `(1 - overPaint.a)`.
  - Every `Canvas2DTilesAction` records `epochIndex`, `DripRunner` settles strictly into its originating `epochIndex`, and `ClearPreserveAction` snapshots/restores all epochs (`allEpochsSnapshot`).
- **Preview Suppression:** Hover decal previews render WYSIWYG for Brush Presets `0..4` (wrapping onto 3D ridges via `uPreviewEpoch`), and are strictly suppressed while actively spraying, hovering over any HUD panel, or using Eraser or Eyedropper.

# Test Suites & Verification Gates

`DGW_js_studio` runs **9 Vitest suites (177 automated tests)** in ~5 seconds under `happy-dom`, paired with strict Svelte/TypeScript typechecking and production Vite bundling.

---

## 1. Commands

Run all three inside `DGW_js_studio/` before committing or pushing to your branch:

```bash
npm test          # Vitest run (9 files, 177 tests)
npm run check     # svelte-check --tsconfig ./tsconfig.json && tsc --noEmit (0 errors/warnings)
npm run build     # Vite production bundle check
```

For interactive test-driven iteration while coding:
```bash
npm run test:watch
```

---

## 2. Test Suite Inventory (`tests/`)

| Test File | Tests | Subsystems Verified | Key Spec Invariants Proven |
| :--- | :---: | :--- | :--- |
| [`tests/step1-scaffold.test.ts`](../tests/step1-scaffold.test.ts) | 19 | Assets, [`brushPresets.ts`](../src/state/brushPresets.ts), [`studioState.svelte.ts`](../src/state/studioState.svelte.ts) | All 18 brushes, 2 palettes, 12 icons, and 4 wall JPEGs exist on disk with valid PNG/JPEG magic headers; DGW v4 preset defaults & deep-clone isolation; Eraser/Eyedropper → `commitColor` auto-restore; hex normalization. |
| [`tests/colorMath.test.ts`](../tests/colorMath.test.ts) | 13 | [`colorMath.ts`](../src/engine/colorMath.ts), [`src/engine/shaders/index.ts`](../src/engine/shaders/index.ts) | Yellow + Blue 50/50 → vibrant Green in Kubelka-Munk (`G > 2.0×B`, `G > 2.5×R`); bit-exact endpoints (`t=0/1`), self-mix, and bare-canvas fast paths; perceptual sRGB SrcOver no white halo; all 7 GLSL 300 es shader exports resolve `// @include` cleanly. |
| [`tests/inputAndCamera.test.ts`](../tests/inputAndCamera.test.ts) | 14 | [`InputNormalizer.ts`](../src/engine/InputNormalizer.ts), [`CameraRig.ts`](../src/engine/CameraRig.ts), [`BackgroundManager.ts`](../src/engine/BackgroundManager.ts), [`WallCanvas2D.ts`](../src/engine/wall2d/WallCanvas2D.ts) | `linear`/`easeIn`/`easeInOut` radius curves; all 6 pressure curves; Wacom `wide-on-press`/`close-on-press`/`independent`; barrel twist precedence vs mouse tangent; `getCoalescedEvents()` expansion; `1x..4x` center-invariant Zoom & >=20% pan clamping; cover-fit UV math; `BackgroundStorage` CRUD; `256×256` tile & scissor math. |
| [`tests/undoManager.test.ts`](../tests/undoManager.test.ts) | 9 | [`UndoManager.ts`](../src/engine/UndoManager.ts) | `canvas2d-tiles` Undo/Redo/trim; **async drip cancel & settle** (idle + interleaved newer strokes); `Float32Array` **`array-range` O(1) rollback & bit-exact Redo**; `geometry3d-node` detach vs eviction-only `dispose()`; reverse/forward `composite` execution; `clear-preserve` "One More Undo" & symmetric toggle. |
| [`tests/step3-brushes2d.test.ts`](../tests/step3-brushes2d.test.ts) | 27 | [`DecalBrush2D.ts`](../src/engine/wall2d/DecalBrush2D.ts), [`DripRunner.ts`](../src/engine/wall2d/DripRunner.ts), [`MarkerBrush2D.ts`](../src/engine/wall2d/MarkerBrush2D.ts), [`EraserTool.ts`](../src/engine/wall2d/EraserTool.ts), [`EyedropperTool.ts`](../src/engine/wall2d/EyedropperTool.ts), [`TileUndoTracker.ts`](../src/engine/wall2d/TileUndoTracker.ts) | Graceful `hitLimit` widening; 60 Hz dwell throttling; Tool 0 KM + hybrid speckles; Tool 2 `useTextureColor`; 0-command immunity; single-capture `before` tiles; live `DripRunner` + `UndoManager` cancel/settle/concurrent-replay/early-settle; Marker squeeze-harder & `4R` `DryCommit` (`2R` wet radius); alpha-only Eraser; 20 Hz Eyedropper throttle. |
| [`tests/step4-hud.test.ts`](../tests/step4-hud.test.ts) | 32 | [`menuMath.ts`](../src/ui/menuMath.ts), [`MasterDrawingMenu.svelte`](../src/ui/MasterDrawingMenu.svelte), [`ColorPicker.svelte`](../src/ui/ColorPicker.svelte), [`ZoomPanControl.svelte`](../src/ui/ZoomPanControl.svelte), [`BackgroundDrawer.svelte`](../src/ui/BackgroundDrawer.svelte), [`CursorOverlay.svelte`](../src/ui/CursorOverlay.svelte) | Top-edge dock prohibition; joystick deadzone & `pow(mag, 1.35)` curve; gutter alpha rejection; real Svelte 5 DOM mounts (`@testing-library/svelte`) covering preset clicks, collapse lip, arrow-key drag + `aria-live`, `150ms` Clear debounce, native `<input type="range">` zoom clamping, background drawer tap/drag/pagination, and 5s post-Eyedropper cursor badge reveal. |
| [`tests/step5-landscape3d.test.ts`](../tests/step5-landscape3d.test.ts) | 22 | [`DepthPlacer.ts`](../src/engine/landscape3d/DepthPlacer.ts), [`Ribbon3DBrush.ts`](../src/engine/landscape3d/Ribbon3DBrush.ts), [`Ridge3DBrush.ts`](../src/engine/landscape3d/Ridge3DBrush.ts), [`Tube3DBrush.ts`](../src/engine/landscape3d/Tube3DBrush.ts), [`ArrayBrush3D.ts`](../src/engine/landscape3d/ArrayBrush3D.ts), [`LandscapeScene3D.ts`](../src/engine/landscape3d/LandscapeScene3D.ts), [`Landscape3DToolbar.svelte`](../src/ui/Landscape3DToolbar.svelte) | Ray-plane intersection; zero-flip 360° parallel-transport Bishop frames; `three-mesh-bvh` `'bvh-stack'` raycast + offset; Ribbon barrel twist rotation; Ridge ground clamping, seed determinism, terraces & KM shading; Tube caps & pressure scaling; **`ArrayBrush3D` + `UndoManager` `array-range` O(1) Undo/Redo & Clear Preserve**; mode/fog switching & toolbar callbacks. |
| [`tests/step6-bump-and-array-brushes.test.ts`](../tests/step6-bump-and-array-brushes.test.ts) | 23 | [`BackgroundManager.ts`](../src/engine/BackgroundManager.ts), [`arrayBrushMath.ts`](../src/engine/arraybrushes/arrayBrushMath.ts), [`WallArrayOverlay.ts`](../src/engine/arraybrushes/WallArrayOverlay.ts), [`MasterDrawingMenu.svelte`](../src/ui/MasterDrawingMenu.svelte), [`BrainstormLab.ts`](../src/ui/BrainstormLab.ts) | All 6 `WallsWithNormals` pairs on disk (`*_S.jpg`/`*_N.jpg`); `computeLightDirection` & GLSL bump uniforms (`wallBackdrop.glsl` + `wallDisplay.glsl`); all 7 exploratory array & 3D wall/void brush generators (Plexus constellation, Neighbor Web / All-Points, Multi-Line Sketch, Fur/Bristle, Shape Circles, Pattern Stripes, outward `+Z` Wall Ridge); reversible `plexusPoolSize`/`neighborPoolSize` Undo/Redo + Clear Preserve + 0-command immunity; 2D-only Drawing Menu, toggleable `showZoomPan`, and context-sensitive `Settings (F2)` folder switching. |
| [`tests/step7-paint-over-3d.test.ts`](../tests/step7-paint-over-3d.test.ts) | 18 | [`WallCanvas2D.ts`](../src/engine/wall2d/WallCanvas2D.ts), [`WallArrayOverlay.ts`](../src/engine/arraybrushes/WallArrayOverlay.ts), [`UndoManager.ts`](../src/engine/UndoManager.ts), [`DripRunner.ts`](../src/engine/wall2d/DripRunner.ts), [`EraserTool.ts`](../src/engine/wall2d/EraserTool.ts) | Option A2 chronological paint epochs (`getMaxPaintEpochs`, `resolveOverPaintSource`); `2D → 3D → 2D → 3D` uniform & suffix binding; epoch-aware `UndoManager` (`epochIndex`, `hasActiveCanvas2DInEpoch`, `onHistoryMutated`, `allEpochsSnapshot`); multi-epoch `EraserTool` `CompositeUndoAction`; out-of-order epoch `DripRunner` settling; `OVER_PAINT_SAMPLE_GLSL` single-return contract & `.glb` KM over-paint baking. |

---

## 3. Mocking Boundaries & Patterns

- **Never mock math or state:** Color math, input curves, tile diffs, `UndoManager`, parallel-transport frames, and 3D `BufferGeometry` builders run 100% real production code in Vitest.
- **Boundary mocks only for WebGL/GPU:**
  - `MockWallCanvas2D` in [`tests/step3-brushes2d.test.ts`](../tests/step3-brushes2d.test.ts) implements `Wall2DBrushTarget`, `DripCanvasTarget`, `MarkerCanvasTarget`, and `Canvas2DUndoTarget` with real in-memory `256×256` `Uint8Array` tile buffers.
  - Svelte 5 components mount in `happy-dom` via `@testing-library/svelte` with isolated `createStudioState()` instances (remember `vite.config.ts` sets `resolve.conditions: ['browser']` under `process.env.VITEST`).

---

## 4. Live Browser E2E Checklist (Run After Shader or HUD Changes)

When modifying GLSL shaders, pointer/camera routing, or Svelte HUD reactivity, start `npm run dev` and verify in Chrome:
1. **Zero network 404s** and **zero WebGL/ANGLE shader warnings** or JS console errors.
2. **2D Wall:** Yellow + Cyan-Blue Spray mixes into vibrant Green; Marker draws continuously; Undo/Redo and Background Drawer switching work cleanly without focus warnings.
3. **3D Landscape:** Switch to `3D` mode, draw a Ridge + Array stroke, enable **Orbit** (`Alt+Drag` or toolbar toggle), confirm the camera genuinely orbits without painting an accidental stroke, verify 3D Undo/Redo, and open **Lab** (`F2`).

# 3D Landscape & Array-Based Brushes

All 3D geometry brushes live under [`src/engine/landscape3d/`](../src/engine/landscape3d/) and plug into `PaintStudioEngine` via the `Landscape3DHandler` interface—sharing the exact same Drawing Menu, Apple Color Picker, Mouse/Wacom input stream, and `UndoManager`.

---

## 1. Scene Controller — [`LandscapeScene3D.ts`](../src/engine/landscape3d/LandscapeScene3D.ts)

- **Modes:**
  - `'wall2d'` — 3D group & fog hidden (pure 2D DGW wall).
  - `'landscape3d'` — 3D group visible, atmospheric `FogExp2` matched to active backdrop, ambient + hemisphere + key/rim lighting, ground reference grid (`DEFAULT_GROUND_Y = -0.5`), and translucent Z-Slice plane when `depthMode === 'z-slice'`.
  - `'hybrid'` — Both the 2D painted wall and 3D strokes emerging in front of it are visible together in perspective orbit space (fog disabled so the 2D wall stays crisp).
- **Clear & Preserve:** Preserves detached `geometry3d-node` meshes and `ArrayBrush3D` snapshots across Clear All so "One More Undo" restores both 2D and 3D artwork atomically.
- **3D Export (`exportGlbBlob()`):** Exports the entire 3D landscape (including active `ArrayBrush3D` instances baked into a clean vertex-colored mesh) as a standard binary `.glb` via Three.js `GLTFExporter` for Blender or Unity.

---

## 2. Single-Device 3D Placement — [`DepthPlacer.ts`](../src/engine/landscape3d/DepthPlacer.ts)

Solves 3D depth drawing with a single Mouse or Wacom pen using 4 switchable modes:

| `DepthMode` | Behavior | Best For |
| :--- | :--- | :--- |
| `'z-slice'` | Intersects vertical plane `z = zSliceDepth` | Parallax 3D dioramas & layered foreground/midground/background silhouettes |
| `'bvh-stack'` | Raycasts existing 3D strokes via **`three-mesh-bvh`** (`acceleratedRaycast`), offsetting `+0.005` along `hitNormal`; falls back to ground/z-slice on miss | Draping contour lines, trees, or paths directly on top of painted mountains |
| `'ground-xz'` | Intersects horizontal ground plane `y = -0.5` | Drawing mountain ridges, rivers, and scattered formations across terrain |
| `'view-plane'` | Intersects camera-facing plane through `OrbitControls.target` | Tilt Brush / Grease Pencil free-space sculpting while orbiting (`Alt+Drag`) |

Shared pure geometry math exported from [`DepthPlacer.ts`](../src/engine/landscape3d/DepthPlacer.ts):
- `intersectRayWithPlane()` — deterministic ray/plane hit test.
- `computeParallelTransportFrames()` — Bishop frames `(T, N, B)` preventing 180° ribbon/tube twists on vertical loops.
- `resamplePathCatmullRom()` — arc-length spline resampling.

---

## 3. Built-In 3D, Plexus & Array Brushes

### Wall / Black-Void Exploratory Brushes ([`src/engine/arraybrushes/`](../src/engine/arraybrushes/index.ts))
Selected directly from **Row 2 of `MasterDrawingMenu`** while staying in the 2D Wall view; strokes conform to the active wall (with Z-relief) or float in deep parallax space when a **Black Void** background (`isVoid: true`) is active:

| Brush | Pure Generator ([`arrayBrushMath.ts`](../src/engine/arraybrushes/arrayBrushMath.ts)) | Visual & Spatial Behavior | Undo / Pool Guarantee |
| :--- | :--- | :--- | :--- |
| **Plexus Mesh** | `buildPlexusStrokeData()` | Glowing star nodes + nearby wireframe links + selectively filled translucent crystalline triangles + live luminous comet cursor tail. Deeper Z parallax on Black Void. | Mesh + reversible `plexusPoolSize` |
| **Neighbor Web** | `buildNeighborWebData()` | Harmony spatial neighbor web (`'neighbor'`, distance-faded alpha) or All-Points chord ribbon (`'all-points'`). | Mesh + reversible `neighborPoolSize` |
| **Multi-Line Sketch** | `buildMultiSketchData()` | `2..10` parallel deterministic jittered ink strokes drawn simultaneously along the path. | Atomic `Geometry3DNodeAction` |
| **Fur / Bristle** | `buildFurBristleData()` | Radiating spiky fur/pine-needle bristles scaling with Wacom pressure & virtual distance. | Atomic `Geometry3DNodeAction` |
| **Shape Circles** | `buildShapeCirclesData()` | Variable-radius overlapping semi-transparent discs with deterministic size/tone jitter. | Atomic `Geometry3DNodeAction` |
| **Pattern Stripes** | `buildPatternStripeGeometry()` | Continuous ribbon shaded by procedural GLSL patterns (`stripes`, `diagonal`, `dots`, `hatch`). | Atomic `Geometry3DNodeAction` |
| **3D Wall Ridge** | `buildWallRidgeGeometryData()` | Extruded 3D mountain/terrace ridge oriented along the wall plane with outward `+Z` viewer-facing normals & KM crest-to-valley shading. | Atomic `Geometry3DNodeAction` |

### Free-Space 3D Landscape Brushes ([`src/engine/landscape3d/`](../src/engine/landscape3d/))

| Brush | File | Geometry & Visual Characteristics | Undo Action Kind |
| :--- | :--- | :--- | :--- |
| **Ribbon** | [`Ribbon3DBrush.ts`](../src/engine/landscape3d/Ribbon3DBrush.ts) | Parallel-transport triangle strip rotated by Wacom barrel `twist`, pressure width modulation, sunlit spine + Kubelka-Munk shaded edges. Builds `MeshBVH` on commit. | `'geometry3d-node'` |
| **Ridge** | [`Ridge3DBrush.ts`](../src/engine/landscape3d/Ridge3DBrush.ts) | 5-vertex extruded mountain/cliff cross-section grounded to `groundY`, deterministic value noise, optional stepped `terraceSteps` strata, closed end caps, and KM crest-to-valley vertex shading. Builds `MeshBVH` on commit so `'bvh-stack'` strokes drape over it. | `'geometry3d-node'` |
| **Tube** | [`Tube3DBrush.ts`](../src/engine/landscape3d/Tube3DBrush.ts) | $N$-sided swept polygonal tube (`tubeSegments`) along parallel-transport frames with tapered start/end caps and pressure-modulated radius. | `'geometry3d-node'` |
| **Array Scatter** | [`ArrayBrush3D.ts`](../src/engine/landscape3d/ArrayBrush3D.ts) | Single-draw-call `THREE.InstancedMesh` (`DEFAULT_MAX_INSTANCES = 4096`) scattering faceted landscape prisms along stroke arc length (`scatterSpacing`), oriented to surface normal + barrel twist + deterministic jitter, with per-instance KM color variation. | **`'array-range'`** (`O(1)` Undo/Redo!) |

---

## 4. How to Add a New 3D or Array-Based Brush

1. **Keep geometry generation pure:** Export a pure `buildMyBrushGeometryData(...)` (or `pack*Slice(...)`) function so `test-author` can verify finite vertices, unit normals, twist response, and bounds in Vitest without WebGL.
2. **Choose the right Undo action:**
   - **Per-stroke mesh** → return a `'geometry3d-node'` action (build `mesh.geometry.computeBoundsTree()` on `endStroke()` so `'bvh-stack'` can paint onto it!).
   - **Shared `InstancedMesh` / `BatchedMesh` / vertex pool** → register an `ArrayCollectionAdapter` with `UndoManager` and emit an `'array-range'` action (plus `snapshotAll()` / `restoreAll()` for Clear Preserve).
3. **Wire it in 3 places:**
   - Add the brush ID to `Brush3DType` in [`src/types/studio.ts`](../src/types/studio.ts).
   - Route it in [`src/engine/landscape3d/LandscapeScene3D.ts`](../src/engine/landscape3d/LandscapeScene3D.ts).
   - Add its button to [`src/ui/Landscape3DToolbar.svelte`](../src/ui/Landscape3DToolbar.svelte) and optional tuning sliders to [`src/ui/BrainstormLab.ts`](../src/ui/BrainstormLab.ts).
4. **Validate against the spec:** Add tests in `tests/` proving 0-command immunity, Undo/Redo parity, Clear Preserve restore, and geometry invariants, then run `npm test && npm run check && npm run build`.

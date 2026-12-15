# Digital Graffiti Studio — Documentation Hub

This `docs/` folder gives both **humans** and **AI agents** a fast, accurate map of every subsystem, specification invariant, test suite, and source file in `DGW_js_studio/`.

## Documentation Map

| Guide | Covers | Primary Code Directories |
| :--- | :--- | :--- |
| [**Undo & Painting Specification**](undo-and-painting-spec.md) | Authoritative invariants for 2D tile Undo, async drip timing, `array-range` Undo, 3D mesh Undo, Clear Preserve, KM mixing, straight-alpha display, and continuous markers | [`src/engine/UndoManager.ts`](../src/engine/UndoManager.ts), [`src/engine/colorMath.ts`](../src/engine/colorMath.ts) |
| [**2D Engine, Shaders & Input**](engine-and-2d-painting.md) | WebGL2 FBO pipeline, 7 GLSL shaders, 5 DGW presets, `DripRunner`, `MarkerBrush2D`, `InputNormalizer` (Mouse + Wacom), `CameraRig`, `BackgroundManager` | [`src/engine/`](../src/engine/), [`src/engine/shaders/`](../src/engine/shaders/), [`src/engine/wall2d/`](../src/engine/wall2d/) |
| [**3D Landscape & Array Brushes**](landscape-3d-and-arrays.md) | `DepthPlacer` (`three-mesh-bvh`), `Ribbon3DBrush`, `Ridge3DBrush`, `Tube3DBrush`, `ArrayBrush3D` (`InstancedMesh`), `LandscapeScene3D`, `.glb` export, adding new 3D brushes | [`src/engine/landscape3d/`](../src/engine/landscape3d/) |
| [**Svelte 5 HUD & Brainstorm Lab**](hud-and-ui.md) | Reactive state, `MasterDrawingMenu`, `ColorPicker`, `ZoomPanControl`, `BackgroundDrawer`, `CursorOverlay`, `Landscape3DToolbar`, Tweakpane `BrainstormLab` | [`src/ui/`](../src/ui/), [`src/state/`](../src/state/) |
| [**Test Suites & Verification**](testing.md) | All 7 Vitest files (136 tests), mock strategies, typecheck/build gates, and live Chrome E2E verification checklist | [`tests/`](../tests/) |

---

## System Architecture

```mermaid
flowchart LR
    subgraph Input["Input Layer"]
        PE["PointerEvents (Mouse + Wacom)\ngetCoalescedEvents · pressure · tilt · twist"]
        IN["InputNormalizer.ts\nVirtual Distance · Velocity · Roll"]
        PE --> IN
    end

    subgraph Core["Vanilla Three.js Engine (src/engine/ — Framework-Free)"]
        ENG["PaintStudioEngine.ts\nWebGLRenderer · rAF · Router"]
        CAM["CameraRig.ts\n2D Ortho <-> 3D Perspective Orbit"]
        BG["BackgroundManager.ts\nCover-Fit · Mirrored Wrap · IndexedDB"]
        W2D["wall2d/\nWallCanvas2D · Decal · Marker · DripRunner\nEraser · Eyedropper · Optional WetSim Hook"]
        L3D["landscape3d/\nLandscapeScene3D · DepthPlacer (BVH)\nRibbon · Ridge · Tube · ArrayBrush3D"]
        UNDO["UndoManager.ts\n2D Tiles · Async Drips · ArrayRange\n3D Nodes · Composite · Clear Preserve"]

        IN --> ENG
        ENG --> CAM
        ENG --> BG
        ENG --> W2D
        ENG --> L3D
        W2D --> UNDO
        L3D --> UNDO
    end

    subgraph HUD["Svelte 5 HUD Overlay (src/ui/ + src/state/)"]
        STATE["studioState.svelte.ts\nSvelte 5 Runes + brushPresets.ts"]
        MENU["MasterDrawingMenu.svelte\nColorPicker · ZoomPanControl"]
        BGD["BackgroundDrawer.svelte"]
        CUR["CursorOverlay.svelte"]
        TB3D["Landscape3DToolbar.svelte"]
        LAB["BrainstormLab.ts (Tweakpane F2)"]

        STATE <--> ENG
        STATE <--> MENU
        STATE <--> BGD
        STATE <--> CUR
        STATE <--> TB3D
        STATE <--> LAB
    end
```

---

## Repository Directory Layout

```text
DGW_js_studio/
├── README.md                         # Quickstart, Git branch workflow, AI subagent workflow
├── AGENTS.md                         # Agent entry point & context pointers
├── index.html                        # App shell + favicon
├── package.json                      # Scripts: dev, build, preview, check, test, test:watch
├── vite.config.ts                    # Vite + Svelte 5 + Vitest (happy-dom) config
├── public/assets/                    # Copied DGW brushes (18), palettes (2), icons (12), backgrounds (4), logo (1)
├── docs/                             # Human + agent system docs (this folder)
├── src/
│   ├── main.ts                       # Mounts Svelte 5 App
│   ├── app.css                       # Global dark theme & touch-action rules
│   ├── types/
│   │   ├── studio.ts                 # Shared domain types (BrushPreset2D, PointerSample, modes)
│   │   └── tweakpane.d.ts            # Ambient @tweakpane/core typing shim
│   ├── state/
│   │   ├── brushPresets.ts           # 5 DGW schema v4 presets, 7 backgrounds, 3D defaults
│   │   └── studioState.svelte.ts     # Single-device Svelte 5 Runes store + createStudioState()
│   ├── engine/                       # 100% framework-free Three.js + WebGL2 + Math core
│   │   ├── PaintStudioEngine.ts      # Top-level renderer, pointer router, RAF loop, PNG export
│   │   ├── CameraRig.ts              # 2D Ortho Zoom/Pan + 3D Perspective OrbitControls
│   │   ├── BackgroundManager.ts      # Wall Slot 0 backdrop + IndexedDB storage
│   │   ├── InputNormalizer.ts        # Mouse + Wacom pressure/distance/tilt/twist normalizer
│   │   ├── UndoManager.ts            # Polymorphic Undo/Redo + async drip lifecycle + preserve
│   │   ├── colorMath.ts              # Pure TS 12-band Kubelka-Munk & sRGB SrcOver mirror
│   │   ├── shaders/                  # 7 GLSL 300 es shaders + raw include resolver (index.ts)
│   │   ├── wall2d/                   # WallCanvas2D, Decal, Marker, DripRunner, Eraser, Eyedropper
│   │   └── landscape3d/              # LandscapeScene3D, DepthPlacer, Ribbon, Ridge, Tube, ArrayBrush3D
│   └── ui/                           # Svelte 5 HUD components + menuMath.ts + Tweakpane Lab
└── tests/                            # 7 Vitest suites (136 tests) validating every subsystem
```

## Key Design Decisions

1. **Vanilla Three.js Core + Svelte 5 HUD:** GPU FBOs, `BufferGeometry` mutations, and 200+ Hz Wacom samples run in plain TypeScript classes with zero framework re-render overhead. Svelte 5 manages only the floating glassmorphic UI overlay.
2. **WebGL2 + GLSL 300 es:** Gives 1:1 parity with DGW's Kubelka-Munk, 4-tap premultiplied display, and `gl.MAX` continuous marker shaders across all browsers (Chrome, Edge, Firefox, Safari) with zero WebGPU friction.
3. **Camera-Driven Zoom & Pan:** Moving the `OrthographicCamera` while keeping the wall quad at identity eliminates world-to-local transform-leak bugs completely.
4. **Polymorphic Tile + Range + Node Undo:** Replacing Unity's multi-can command-replay engine with `256×256` dirty-rect tile snapshots, `liveDripsRT` async drip jobs, and `O(1)` `array-range` slices keeps Undo simple, instant, and ready for future wet/dry or procedural array brushes.

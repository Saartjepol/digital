import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { doPigmentBlend, doSrgbAlphaBlend, type RgbColor } from '../src/engine/colorMath';
import {
  OVER_PAINT_SAMPLE_GLSL,
  WallArrayOverlay,
  type OverPaintBindingSource,
} from '../src/engine/arraybrushes/WallArrayOverlay';
import type { ArrayBrushSample } from '../src/engine/arraybrushes/arrayBrushMath';
import {
  UndoManager,
  type Canvas2DTilesAction,
  type Canvas2DUndoTarget,
  type CompositeUndoAction,
} from '../src/engine/UndoManager';
import {
  DecalBrush2D,
  type DecalBrushSample,
  type Wall2DBrushTarget,
} from '../src/engine/wall2d/DecalBrush2D';
import { DripRunner, type DripCanvasTarget } from '../src/engine/wall2d/DripRunner';
import { EraserTool, type EraserSample } from '../src/engine/wall2d/EraserTool';
import {
  MarkerBrush2D,
  type MarkerBrushSample,
  type MarkerCanvasTarget,
} from '../src/engine/wall2d/MarkerBrush2D';
import {
  computeSegmentUvBounds,
  computeTouchedTileIndices,
  getMaxPaintEpochs,
  MAX_PAINT_EPOCHS,
  resolveOverPaintSource,
  TILE_SIZE,
  type AllEpochsSnapshot,
  type DecalStampParams,
  type DripDotParams,
  type EpochTileSnapshot,
  type MarkerDryCommitParams,
  type MarkerMaskParams,
  type TileCoord,
  type TileDiff,
  type TileSnapshot,
  type UvBounds,
} from '../src/engine/wall2d/WallCanvas2D';
import {
  cloneExploratoryBrushSettings,
  getDefaultPreset,
} from '../src/state/brushPresets';

// ============================================================================
// Deterministic Test Helpers & Multi-Epoch Mock Canvas
// ============================================================================

function makeDataTex(name: string, rgba: [number, number, number, number] = [0, 0, 0, 0]): THREE.DataTexture {
  const tex = new THREE.DataTexture(new Uint8Array(rgba), 1, 1);
  tex.name = name;
  tex.needsUpdate = true;
  return tex;
}

function makeArrayStrokeSamples(
  count: number,
  startX = -0.35,
  endX = 0.35,
  yOffset = 0,
): ArrayBrushSample[] {
  const samples: ArrayBrushSample[] = [];
  for (let i = 0; i < count; i++) {
    const frac = count <= 1 ? 0 : i / (count - 1);
    const x = startX + (endX - startX) * frac;
    const y = yOffset + Math.sin(frac * Math.PI) * 0.06;
    samples.push({
      x,
      y,
      u: x / (16 / 9) + 0.5,
      v: y + 0.5,
      pressure: 0.8,
      virtualDistance: 0.5,
      twist: 0,
      t: i * 16,
    });
  }
  return samples;
}

function makeTileDiff(
  key: string,
  beforeByte: number,
  afterByte: number,
  tx = 0,
  ty = 0,
): TileDiff {
  const before = new Uint8Array(16).fill(beforeByte);
  const after = new Uint8Array(16).fill(afterByte);
  return {
    key,
    tx,
    ty,
    x: tx * TILE_SIZE,
    y: ty * TILE_SIZE,
    width: 2,
    height: 2,
    before,
    after,
  };
}

/**
 * Deterministic multi-epoch 2D wall mock implementing Wall2DBrushTarget, DripCanvasTarget,
 * MarkerCanvasTarget, and Canvas2DUndoTarget with real per-epoch 256x256 RGBA tile buffers.
 */
class MultiEpochWallMock
  implements Wall2DBrushTarget, DripCanvasTarget, MarkerCanvasTarget, Canvas2DUndoTarget
{
  readonly width: number;
  readonly height: number;
  readonly wallAspect: number;

  private readonly allCoords: TileCoord[];
  private readonly epochTiles = new Map<number, Map<string, Uint8Array>>();
  private _epochCount = 1;
  private _activeEpochIndex = 0;
  private mutationSeq = 0;
  private markerSessionEpoch = 0;

  readonly decalStampCalls: Array<{ params: DecalStampParams; epochIndex: number | undefined }> = [];
  readonly dripWallStampCalls: Array<{ params: DripDotParams; epochIndex: number | undefined }> = [];
  readonly captureTileCalls: Array<{ bounds: UvBounds; epochIndex: number | undefined }> = [];
  readonly restoreTileCalls: Array<{ tiles: readonly TileSnapshot[]; epochIndex: number | undefined }> = [];
  readonly markerBeginSessionCalls: Array<number | undefined> = [];

  clearCanvasCount = 0;
  clearLiveDripsCount = 0;
  captureAllEpochsCount = 0;
  restoreAllEpochsCount = 0;

  constructor(width = 512, height = 512, wallAspect = width / height) {
    this.width = width;
    this.height = height;
    this.wallAspect = wallAspect;
    this.allCoords = computeTouchedTileIndices(
      { minU: 0, minV: 0, maxU: 1, maxV: 1 },
      this.width,
      this.height,
      TILE_SIZE,
    );
    this.ensureEpochStorage(0);
  }

  get epochCount(): number {
    return this._epochCount;
  }

  get activeEpochIndex(): number {
    return this._activeEpochIndex;
  }

  set activeEpochIndex(value: number) {
    const clamped = Math.max(0, Math.floor(value));
    for (let e = 0; e <= clamped; e++) {
      this.ensureEpochStorage(e);
    }
    this._epochCount = Math.max(this._epochCount, clamped + 1);
    this._activeEpochIndex = clamped;
  }

  beginNewEpoch(): number {
    const next = this._epochCount;
    this.ensureEpochStorage(next);
    this._epochCount = next + 1;
    this._activeEpochIndex = next;
    return next;
  }

  private ensureEpochStorage(epoch: number): Map<string, Uint8Array> {
    let tiles = this.epochTiles.get(epoch);
    if (!tiles) {
      tiles = new Map<string, Uint8Array>();
      for (const coord of this.allCoords) {
        tiles.set(coord.key, new Uint8Array(coord.width * coord.height * 4));
      }
      this.epochTiles.set(epoch, tiles);
    }
    return tiles;
  }

  private resolveEpoch(epochIndex?: number): number {
    const target = epochIndex ?? this._activeEpochIndex;
    const clamped = Math.max(0, Math.min(this._epochCount - 1, Math.floor(target)));
    this.ensureEpochStorage(clamped);
    return clamped;
  }

  getTileHeadBytes(epoch: number, key: string): [number, number, number, number] {
    const buf = this.epochTiles.get(epoch)?.get(key);
    if (!buf) return [-1, -1, -1, -1];
    return [buf[0], buf[1], buf[2], buf[3]];
  }

  getTileMutationSeq(epoch: number, key: string): number {
    const buf = this.epochTiles.get(epoch)?.get(key);
    if (!buf) return -1;
    return (buf[4] | (buf[5] << 8) | (buf[6] << 16) | (buf[7] << 24)) >>> 0;
  }

  isEpochBlank(epoch: number): boolean {
    const tiles = this.epochTiles.get(epoch);
    if (!tiles) return true;
    for (const buf of tiles.values()) {
      for (let i = 0; i < 16; i++) {
        if (buf[i] !== 0) return false;
      }
    }
    return true;
  }

  paintEpochDirect(epoch: number, bounds: UvBounds, colorLinear: RgbColor, alphaByte = 255): void {
    const targetEpoch = this.resolveEpoch(epoch);
    this.mutateEpochTiles(targetEpoch, bounds, colorLinear, alphaByte, false);
  }

  private mutateEpochTiles(
    epoch: number,
    bounds: UvBounds,
    colorLinear: RgbColor,
    alphaByte: number,
    isEraser: boolean,
  ): void {
    const tiles = this.ensureEpochStorage(epoch);
    const coords = computeTouchedTileIndices(bounds, this.width, this.height, TILE_SIZE);
    const seq = ++this.mutationSeq;
    const r = Math.max(0, Math.min(255, Math.round(colorLinear.r * 255)));
    const g = Math.max(0, Math.min(255, Math.round(colorLinear.g * 255)));
    const b = Math.max(0, Math.min(255, Math.round(colorLinear.b * 255)));
    const a = Math.max(0, Math.min(255, Math.round(alphaByte)));

    for (const coord of coords) {
      const buf = tiles.get(coord.key);
      if (!buf) continue;
      if (isEraser) {
        // Alpha-only subtractive erase preserves RGB while zeroing alpha
        buf[3] = 0;
      } else {
        buf[0] = r;
        buf[1] = g;
        buf[2] = b;
        buf[3] = a;
      }
      buf[4] = seq & 0xff;
      buf[5] = (seq >>> 8) & 0xff;
      buf[6] = (seq >>> 16) & 0xff;
      buf[7] = (seq >>> 24) & 0xff;
    }
  }

  stampDecalSegment(params: DecalStampParams, epochIndex?: number): UvBounds {
    this.decalStampCalls.push({ params, epochIndex });
    const bounds = computeSegmentUvBounds(params.p0, params.p1, params.radius, this.wallAspect);
    const targetEpoch = this.resolveEpoch(epochIndex);
    const isEraser = params.blendMode === 2;
    const alpha = Math.round(Math.max(params.opacityStart, params.opacityEnd ?? params.opacityStart) * 255);
    this.mutateEpochTiles(targetEpoch, bounds, params.colorLinear, alpha, isEraser);
    return bounds;
  }

  stampDripDot(params: DripDotParams): UvBounds {
    return computeSegmentUvBounds(params.p0, params.p1 ?? params.p0, params.radius, this.wallAspect);
  }

  clearLiveDrips(): void {
    this.clearLiveDripsCount++;
  }

  bakeDripsToWall(_usePigment?: boolean, _bounds?: UvBounds, _epochIndex?: number): void {
    // No-op in unit mock (DripRunner settles per-dot via stampDripPointToWall)
  }

  stampDripPointToWall(params: DripDotParams, epochIndex?: number): UvBounds {
    this.dripWallStampCalls.push({ params, epochIndex });
    const bounds = computeSegmentUvBounds(params.p0, params.p1 ?? params.p0, params.radius, this.wallAspect);
    const targetEpoch = this.resolveEpoch(epochIndex);
    this.mutateEpochTiles(
      targetEpoch,
      bounds,
      params.colorLinear,
      Math.round(params.opacity * 255),
      false,
    );
    return bounds;
  }

  beginMarkerSession(epochIndex?: number): void {
    this.markerBeginSessionCalls.push(epochIndex);
    this.markerSessionEpoch = this.resolveEpoch(epochIndex);
  }

  stampMarkerMaskSegment(params: MarkerMaskParams): UvBounds {
    return computeSegmentUvBounds(params.p0, params.p1, params.radius, this.wallAspect);
  }

  compositeMarkerLive(
    colorLinear: RgbColor,
    opacity: number,
    _usePigment: boolean,
    bounds?: UvBounds,
  ): void {
    this.mutateEpochTiles(
      this.markerSessionEpoch,
      bounds ?? { minU: 0, minV: 0, maxU: 1, maxV: 1 },
      colorLinear,
      Math.round(opacity * 255),
      false,
    );
  }

  commitMarkerDryZone(params: MarkerDryCommitParams): UvBounds | null {
    const bounds = params.strokeBounds ?? { minU: 0, minV: 0, maxU: 1, maxV: 1 };
    this.mutateEpochTiles(
      this.markerSessionEpoch,
      bounds,
      params.colorLinear,
      Math.round(params.opacity * 255),
      false,
    );
    return bounds;
  }

  compositeMarkerStroke(
    colorLinear: RgbColor,
    opacity: number,
    _usePigment: boolean,
    bounds?: UvBounds,
  ): void {
    this.mutateEpochTiles(
      this.markerSessionEpoch,
      bounds ?? { minU: 0, minV: 0, maxU: 1, maxV: 1 },
      colorLinear,
      Math.round(opacity * 255),
      false,
    );
  }

  clearMarkerMask(): void {
    // No-op
  }

  captureTiles(uvBounds: UvBounds, epochIndex?: number): TileSnapshot[] {
    this.captureTileCalls.push({ bounds: uvBounds, epochIndex });
    const coords = computeTouchedTileIndices(uvBounds, this.width, this.height, TILE_SIZE);
    return this.captureSpecificTiles(coords, epochIndex);
  }

  captureSpecificTiles(coords: readonly TileCoord[], epochIndex?: number): TileSnapshot[] {
    const targetEpoch = this.resolveEpoch(epochIndex);
    const tiles = this.ensureEpochStorage(targetEpoch);
    return coords.map((coord) => {
      const src = tiles.get(coord.key) ?? new Uint8Array(coord.width * coord.height * 4);
      return {
        ...coord,
        pixels: new Uint8Array(src),
        epochIndex: targetEpoch,
      };
    });
  }

  restoreTiles(tiles: readonly TileSnapshot[], epochIndex?: number): void {
    this.restoreTileCalls.push({ tiles, epochIndex });
    for (const snap of tiles) {
      const targetEpoch = Math.max(0, Math.floor(epochIndex ?? snap.epochIndex ?? 0));
      if (targetEpoch >= this._epochCount) {
        for (let e = this._epochCount; e <= targetEpoch; e++) {
          this.ensureEpochStorage(e);
        }
        this._epochCount = targetEpoch + 1;
      }
      const map = this.ensureEpochStorage(targetEpoch);
      map.set(snap.key, new Uint8Array(snap.pixels));
    }
  }

  captureFullCanvas(epochIndex?: number): TileSnapshot[] {
    return this.captureTiles({ minU: 0, minV: 0, maxU: 1, maxV: 1 }, epochIndex);
  }

  captureAllEpochs(): AllEpochsSnapshot {
    this.captureAllEpochsCount++;
    const epochs: EpochTileSnapshot[] = [];
    for (let e = 0; e < this._epochCount; e++) {
      epochs.push({
        epochIndex: e,
        tiles: this.captureFullCanvas(e),
      });
    }
    return {
      epochCount: this._epochCount,
      activeEpochIndex: this._activeEpochIndex,
      epochs,
    };
  }

  restoreAllEpochs(snapshot: AllEpochsSnapshot): void {
    this.restoreAllEpochsCount++;
    this.epochTiles.clear();
    this._epochCount = Math.max(1, snapshot.epochCount);
    this._activeEpochIndex = Math.max(0, Math.min(this._epochCount - 1, snapshot.activeEpochIndex));
    for (let e = 0; e < this._epochCount; e++) {
      this.ensureEpochStorage(e);
    }
    for (const entry of snapshot.epochs) {
      if (entry.epochIndex >= 0 && entry.epochIndex < this._epochCount) {
        const map = this.ensureEpochStorage(entry.epochIndex);
        for (const tile of entry.tiles) {
          map.set(tile.key, new Uint8Array(tile.pixels));
        }
      }
    }
  }

  clearCanvas(): void {
    this.clearCanvasCount++;
    this.epochTiles.clear();
    this._epochCount = 1;
    this._activeEpochIndex = 0;
    this.ensureEpochStorage(0);
  }
}

/**
 * Extracts the body of a named GLSL function by balanced brace matching so tests can
 * deterministically assert ANGLE HLSL single-return compliance.
 */
function extractGlslFunctionBody(glsl: string, fnName: string): string {
  const sigRegex = new RegExp(`\\b${fnName}\\s*\\([^)]*\\)\\s*\\{`);
  const match = sigRegex.exec(glsl);
  if (!match) {
    throw new Error(`GLSL function ${fnName} not found`);
  }
  const openBraceIndex = match.index + match[0].length - 1;
  let depth = 0;
  for (let i = openBraceIndex; i < glsl.length; i++) {
    const ch = glsl[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return glsl.slice(openBraceIndex + 1, i);
      }
    }
  }
  throw new Error(`Unbalanced braces in GLSL function ${fnName}`);
}

// ============================================================================
// 1. Pure Epoch Cap & Over-Paint Source Routing (WallCanvas2D.ts)
// ============================================================================

describe('Step 7.1 — Pure Epoch Cap & Over-Paint Source Routing (WallCanvas2D)', () => {
  it('getMaxPaintEpochs returns 6 at 1280 / 2048 / 3839 and caps at 4 at 3840 / 4096', () => {
    expect(MAX_PAINT_EPOCHS).toBe(6);
    expect(getMaxPaintEpochs(1280)).toBe(6);
    expect(getMaxPaintEpochs(2048)).toBe(6);
    expect(getMaxPaintEpochs(3839)).toBe(6);
    expect(getMaxPaintEpochs(3840)).toBe(4);
    expect(getMaxPaintEpochs(4096)).toBe(4);
  });

  it('resolveOverPaintSource routes none / direct / suffix cleanly across epochCount = 1, 2, 3, and 6', () => {
    // epochCount = 1: no later 2D paint exists
    expect(resolveOverPaintSource(0, 1)).toEqual({ kind: 'none' });

    // epochCount = 2 (2D #1 -> 3D #1 -> 2D #2): 3D #1 samples epoch 1 directly (0 suffix RTs)
    expect(resolveOverPaintSource(0, 2)).toEqual({ kind: 'direct', epochIndex: 1 });
    expect(resolveOverPaintSource(1, 2)).toEqual({ kind: 'none' });

    // epochCount = 3 (2D #1 -> 3D #1 -> 2D #2 -> 3D #2 -> 2D #3)
    expect(resolveOverPaintSource(0, 3)).toEqual({ kind: 'suffix', suffixEpoch: 0 });
    expect(resolveOverPaintSource(1, 3)).toEqual({ kind: 'direct', epochIndex: 2 });
    expect(resolveOverPaintSource(2, 3)).toEqual({ kind: 'none' });

    // epochCount = 6 (max non-4K cap)
    expect(resolveOverPaintSource(0, 6)).toEqual({ kind: 'suffix', suffixEpoch: 0 });
    expect(resolveOverPaintSource(1, 6)).toEqual({ kind: 'suffix', suffixEpoch: 1 });
    expect(resolveOverPaintSource(2, 6)).toEqual({ kind: 'suffix', suffixEpoch: 2 });
    expect(resolveOverPaintSource(3, 6)).toEqual({ kind: 'suffix', suffixEpoch: 3 });
    expect(resolveOverPaintSource(4, 6)).toEqual({ kind: 'direct', epochIndex: 5 });
    expect(resolveOverPaintSource(5, 6)).toEqual({ kind: 'none' });
  });

  it('resolveOverPaintSource clamps negative, zero, fractional, and out-of-range inputs', () => {
    // Negative / zero epochCount clamps to 1 -> always none
    expect(resolveOverPaintSource(0, 0)).toEqual({ kind: 'none' });
    expect(resolveOverPaintSource(0, -5)).toEqual({ kind: 'none' });
    expect(resolveOverPaintSource(-2, 0)).toEqual({ kind: 'none' });

    // Negative afterEpoch clamps to 0
    expect(resolveOverPaintSource(-3, 1)).toEqual({ kind: 'none' });
    expect(resolveOverPaintSource(-3, 2)).toEqual({ kind: 'direct', epochIndex: 1 });
    expect(resolveOverPaintSource(-1, 3)).toEqual({ kind: 'suffix', suffixEpoch: 0 });

    // Out-of-range high afterEpoch returns none
    expect(resolveOverPaintSource(99, 3)).toEqual({ kind: 'none' });
    expect(resolveOverPaintSource(3, 3)).toEqual({ kind: 'none' });

    // Fractional inputs floor cleanly
    expect(resolveOverPaintSource(0.9, 2.8)).toEqual({ kind: 'direct', epochIndex: 1 });
    expect(resolveOverPaintSource(1.7, 3.9)).toEqual({ kind: 'direct', epochIndex: 2 });
    expect(resolveOverPaintSource(0.4, 3.9)).toEqual({ kind: 'suffix', suffixEpoch: 0 });
  });
});

// ============================================================================
// 2. Chronological Interleaving & Over-Paint Uniform Binding (WallArrayOverlay + UndoManager)
// ============================================================================

describe('Step 7.2 — Chronological Interleaving & Over-Paint Uniform Binding (WallArrayOverlay + UndoManager)', () => {
  function commitOverlayStroke(
    overlay: WallArrayOverlay,
    strokeId: number,
    brushId: 'wall-ridge' | 'plexus' | 'pattern-stripe',
    afterEpoch: number,
    colorHex = '#ffaa22',
  ) {
    const settings = cloneExploratoryBrushSettings();
    const samples = makeArrayStrokeSamples(10, -0.4, 0.4, afterEpoch * 0.12);
    overlay.beginStroke(strokeId, brushId, samples[0], colorHex, settings, false, afterEpoch);
    overlay.updateStroke(samples.slice(1));
    const action = overlay.endStroke();
    if (!action) {
      throw new Error(`Expected non-null Geometry3DNodeAction for ${brushId}`);
    }
    return action;
  }

  function collectNodeMaterials(root: THREE.Object3D): THREE.Material[] {
    const mats: THREE.Material[] = [];
    root.traverse((obj) => {
      if (
        obj instanceof THREE.Mesh ||
        obj instanceof THREE.LineSegments ||
        obj instanceof THREE.Line ||
        obj instanceof THREE.Points
      ) {
        if (Array.isArray(obj.material)) {
          mats.push(...obj.material);
        } else if (obj.material) {
          mats.push(obj.material);
        }
      }
    });
    return mats;
  }

  it('routes uHasOverPaint and uOverPaintTex across epochCount = 1, 2, and 3 for interleaved 3D #1 (epoch 0) and 3D #2 (epoch 1)', () => {
    const overlay = new WallArrayOverlay();
    const undo = new UndoManager();

    const action1 = commitOverlayStroke(overlay, undo.allocateStrokeId(), 'wall-ridge', 0, '#ffe033');
    undo.push(action1);
    const action2 = commitOverlayStroke(overlay, undo.allocateStrokeId(), 'plexus', 1, '#33ddff');
    undo.push(action2);

    const mats1 = collectNodeMaterials(action1.node as THREE.Object3D);
    const mats2 = collectNodeMaterials(action2.node as THREE.Object3D);
    expect(mats1.length).toBeGreaterThan(0);
    expect(mats2.length).toBeGreaterThan(0);

    const epoch1Tex = makeDataTex('epoch-1');
    const epoch2Tex = makeDataTex('epoch-2');
    const suffix0Tex = makeDataTex('suffix-0');
    const liveDripsRT = new THREE.WebGLRenderTarget(64, 64);
    const previewRT = new THREE.WebGLRenderTarget(64, 64);

    let mockEpochCount = 1;
    const bindingSource: OverPaintBindingSource = {
      width: 2048,
      height: 1152,
      wallAspect: 16 / 9,
      liveDripsRT,
      previewRT,
      hasDrips: false,
      hasPreview: false,
      getOverPaintTextureForEpoch(afterEpoch: number): THREE.Texture | null {
        const src = resolveOverPaintSource(afterEpoch, mockEpochCount);
        if (src.kind === 'none') return null;
        if (src.kind === 'direct') {
          return src.epochIndex === 1 ? epoch1Tex : epoch2Tex;
        }
        return suffix0Tex;
      },
    };

    // Case A: epochCount = 1 -> neither 3D #1 nor 3D #2 has over-paint
    mockEpochCount = 1;
    overlay.syncOverPaintBindings(bindingSource, true, 0, -1);
    for (const mat of mats1) {
      const u = overlay.getOverPaintUniformsForMaterial(mat)!;
      expect(u).toBeDefined();
      expect(u.uHasOverPaint.value).toBe(0);
      expect(u.uAfterEpoch.value).toBe(0);
      expect(u.uOverPaintTex.value).not.toBe(epoch1Tex);
    }
    for (const mat of mats2) {
      const u = overlay.getOverPaintUniformsForMaterial(mat)!;
      expect(u.uHasOverPaint.value).toBe(0);
      expect(u.uAfterEpoch.value).toBe(1);
    }

    // Case B: epochCount = 2 -> 3D #1 binds epoch1Tex directly, while 3D #2 (afterEpoch=1) stays 0!
    mockEpochCount = 2;
    overlay.syncOverPaintBindings(bindingSource, true, 1, -1);
    for (const mat of mats1) {
      const u = overlay.getOverPaintUniformsForMaterial(mat)!;
      expect(u.uHasOverPaint.value).toBe(1);
      expect(u.uOverPaintTex.value).toBe(epoch1Tex);
      expect(u.uAfterEpoch.value).toBe(0);
    }
    for (const mat of mats2) {
      const u = overlay.getOverPaintUniformsForMaterial(mat)!;
      expect(u.uHasOverPaint.value).toBe(0);
      expect(u.uAfterEpoch.value).toBe(1);
    }

    // Case C: epochCount = 3 -> 3D #1 binds suffix0Tex, 3D #2 binds epoch2Tex!
    mockEpochCount = 3;
    overlay.syncOverPaintBindings(bindingSource, true, 2, -1);
    for (const mat of mats1) {
      const u = overlay.getOverPaintUniformsForMaterial(mat)!;
      expect(u.uHasOverPaint.value).toBe(1);
      expect(u.uOverPaintTex.value).toBe(suffix0Tex);
    }
    for (const mat of mats2) {
      const u = overlay.getOverPaintUniformsForMaterial(mat)!;
      expect(u.uHasOverPaint.value).toBe(1);
      expect(u.uOverPaintTex.value).toBe(epoch2Tex);
    }

    liveDripsRT.dispose();
    previewRT.dispose();
    epoch1Tex.dispose();
    epoch2Tex.dispose();
    suffix0Tex.dispose();
    overlay.dispose();
  });

  it('updates sharedOverPaintUniforms accurately for drips, preview, pigment mix, aspect, texel size, and sRGB encode', () => {
    const overlay = new WallArrayOverlay();
    const liveDripsRT = new THREE.WebGLRenderTarget(128, 64);
    const previewRT = new THREE.WebGLRenderTarget(128, 64);

    const source: OverPaintBindingSource = {
      width: 3840,
      height: 2160,
      wallAspect: 2.0,
      liveDripsRT,
      previewRT,
      hasDrips: true,
      hasPreview: true,
      getOverPaintTextureForEpoch: () => null,
    };

    overlay.syncOverPaintBindings(source, false, 2, 1);
    const shared = overlay.sharedOverPaintUniforms;

    expect(shared.uWallAspect.value).toBeCloseTo(2.0, 6);
    expect(shared.uWallTexelSize.value.x).toBeCloseTo(1 / 3840, 8);
    expect(shared.uWallTexelSize.value.y).toBeCloseTo(1 / 2160, 8);
    expect(shared.uWallTexelSize.value.z).toBe(3840);
    expect(shared.uWallTexelSize.value.w).toBe(2160);
    expect(shared.uDripTex.value).toBe(liveDripsRT.texture);
    expect(shared.uHasDrips.value).toBe(1.0);
    expect(shared.uLiveDripsEpoch.value).toBe(1);
    expect(shared.uPreviewTex.value).toBe(previewRT.texture);
    expect(shared.uHasPreview.value).toBe(1.0);
    expect(shared.uPreviewEpoch.value).toBe(2);
    expect(shared.uUsePigmentMix.value).toBe(0.0);

    // Flip flags back and verify update + forceSrgbEncode
    const sourceOff: OverPaintBindingSource = {
      ...source,
      hasDrips: false,
      hasPreview: false,
    };
    overlay.syncOverPaintBindings(sourceOff, true, -1, -1);
    expect(shared.uHasDrips.value).toBe(0.0);
    expect(shared.uLiveDripsEpoch.value).toBe(-1);
    expect(shared.uHasPreview.value).toBe(0.0);
    expect(shared.uPreviewEpoch.value).toBe(-1);
    expect(shared.uUsePigmentMix.value).toBe(1.0);

    overlay.setForceSrgbEncode(true);
    expect(shared.uForceSrgbEncode.value).toBe(1.0);
    overlay.setForceSrgbEncode(false);
    expect(shared.uForceSrgbEncode.value).toBe(0.0);

    liveDripsRT.dispose();
    previewRT.dispose();
    overlay.dispose();
  });

  it('tracks hasCommittedStrokesInEpoch and getCommittedEpochCount accurately across Undo and Redo', () => {
    const overlay = new WallArrayOverlay();
    const undo = new UndoManager();

    expect(overlay.hasCommittedStrokesInEpoch(0)).toBe(false);
    expect(overlay.getCommittedEpochCount(0)).toBe(0);

    const a1 = commitOverlayStroke(overlay, undo.allocateStrokeId(), 'wall-ridge', 0);
    undo.push(a1);
    const a2 = commitOverlayStroke(overlay, undo.allocateStrokeId(), 'pattern-stripe', 1);
    undo.push(a2);

    expect(overlay.hasCommittedStrokesInEpoch(0)).toBe(true);
    expect(overlay.getCommittedEpochCount(0)).toBe(1);
    expect(overlay.hasCommittedStrokesInEpoch(1)).toBe(true);
    expect(overlay.getCommittedEpochCount(1)).toBe(1);

    // Undo 3D #2 -> epoch 1 drops to false / 0 while epoch 0 stays true / 1
    expect(undo.undo()).toBe(true);
    expect(overlay.hasCommittedStrokesInEpoch(1)).toBe(false);
    expect(overlay.getCommittedEpochCount(1)).toBe(0);
    expect(overlay.hasCommittedStrokesInEpoch(0)).toBe(true);
    expect(overlay.getCommittedEpochCount(0)).toBe(1);

    // Redo 3D #2 -> epoch 1 restores to true / 1
    expect(undo.redo()).toBe(true);
    expect(overlay.hasCommittedStrokesInEpoch(1)).toBe(true);
    expect(overlay.getCommittedEpochCount(1)).toBe(1);
    expect(overlay.strokeCount).toBe(2);

    // Undo both -> both epochs drop to 0
    expect(undo.undo()).toBe(true);
    expect(undo.undo()).toBe(true);
    expect(overlay.hasCommittedStrokesInEpoch(0)).toBe(false);
    expect(overlay.hasCommittedStrokesInEpoch(1)).toBe(false);
    expect(overlay.strokeCount).toBe(0);

    overlay.dispose();
  });
});

// ============================================================================
// 3. Epoch-Aware UndoManager
// ============================================================================

describe('Step 7.3 — Epoch-Aware UndoManager (epochIndex, hasActiveCanvas2DInEpoch, onHistoryMutated, allEpochsSnapshot)', () => {
  it('invokes canvasTarget.restoreTiles with exact epochIndex on sequential Undos (1 -> 0) and Redos (0 -> 1)', () => {
    const restoreCalls: Array<{ epochIndex: number | undefined; tiles: readonly TileSnapshot[] }> = [];
    const target: Canvas2DUndoTarget = {
      restoreTiles(tiles, epochIndex) {
        restoreCalls.push({ epochIndex, tiles });
      },
    };
    const undo = new UndoManager({ canvasTarget: target });

    const stroke0: Canvas2DTilesAction = {
      kind: 'canvas2d-tiles',
      strokeId: undo.allocateStrokeId(),
      epochIndex: 0,
      tiles: [makeTileDiff('0,0', 10, 110)],
    };
    const stroke1: Canvas2DTilesAction = {
      kind: 'canvas2d-tiles',
      strokeId: undo.allocateStrokeId(),
      epochIndex: 1,
      tiles: [makeTileDiff('1,0', 20, 220, 1, 0)],
    };

    undo.push(stroke0);
    undo.push(stroke1);

    // Undo epoch 1 then epoch 0 -> receives `before` buffers with exact epochIndex
    expect(undo.undo()).toBe(true);
    expect(undo.undo()).toBe(true);

    expect(restoreCalls).toHaveLength(2);
    expect(restoreCalls[0].epochIndex).toBe(1);
    expect(restoreCalls[0].tiles[0].epochIndex).toBe(1);
    expect(restoreCalls[0].tiles[0].pixels[0]).toBe(20);

    expect(restoreCalls[1].epochIndex).toBe(0);
    expect(restoreCalls[1].tiles[0].epochIndex).toBe(0);
    expect(restoreCalls[1].tiles[0].pixels[0]).toBe(10);

    // Redo epoch 0 then epoch 1 -> receives `after` buffers with exact epochIndex
    expect(undo.redo()).toBe(true);
    expect(undo.redo()).toBe(true);

    expect(restoreCalls).toHaveLength(4);
    expect(restoreCalls[2].epochIndex).toBe(0);
    expect(restoreCalls[2].tiles[0].epochIndex).toBe(0);
    expect(restoreCalls[2].tiles[0].pixels[0]).toBe(110);

    expect(restoreCalls[3].epochIndex).toBe(1);
    expect(restoreCalls[3].tiles[0].epochIndex).toBe(1);
    expect(restoreCalls[3].tiles[0].pixels[0]).toBe(220);
  });

  it('toggles hasActiveCanvas2DInEpoch accurately across push, undo, redo, and composite actions', () => {
    const undo = new UndoManager();

    expect(undo.hasActiveCanvas2DInEpoch(0)).toBe(false);
    expect(undo.hasActiveCanvas2DInEpoch(1)).toBe(false);
    expect(undo.hasActiveCanvas2DInEpoch(2)).toBe(false);

    // Push stroke on epoch 0
    undo.push({
      kind: 'canvas2d-tiles',
      strokeId: undo.allocateStrokeId(),
      epochIndex: 0,
      tiles: [makeTileDiff('0,0', 0, 50)],
    });
    expect(undo.hasActiveCanvas2DInEpoch(0)).toBe(true);
    expect(undo.hasActiveCanvas2DInEpoch(1)).toBe(false);

    // Push composite action touching epochs 1 & 2
    const composite: CompositeUndoAction = {
      kind: 'composite',
      strokeId: undo.allocateStrokeId(),
      children: [
        {
          kind: 'canvas2d-tiles',
          strokeId: 100,
          epochIndex: 1,
          tiles: [makeTileDiff('0,0', 0, 60)],
        },
        {
          kind: 'canvas2d-tiles',
          strokeId: 100,
          epochIndex: 2,
          tiles: [makeTileDiff('0,0', 0, 70)],
        },
      ],
    };
    undo.push(composite);
    expect(undo.hasActiveCanvas2DInEpoch(0)).toBe(true);
    expect(undo.hasActiveCanvas2DInEpoch(1)).toBe(true);
    expect(undo.hasActiveCanvas2DInEpoch(2)).toBe(true);

    // Undo composite -> epochs 1 & 2 become false while epoch 0 remains true
    expect(undo.undo()).toBe(true);
    expect(undo.hasActiveCanvas2DInEpoch(0)).toBe(true);
    expect(undo.hasActiveCanvas2DInEpoch(1)).toBe(false);
    expect(undo.hasActiveCanvas2DInEpoch(2)).toBe(false);

    // Undo epoch 0 -> all false
    expect(undo.undo()).toBe(true);
    expect(undo.hasActiveCanvas2DInEpoch(0)).toBe(false);

    // Redo epoch 0, then redo composite
    expect(undo.redo()).toBe(true);
    expect(undo.hasActiveCanvas2DInEpoch(0)).toBe(true);
    expect(undo.hasActiveCanvas2DInEpoch(1)).toBe(false);

    expect(undo.redo()).toBe(true);
    expect(undo.hasActiveCanvas2DInEpoch(1)).toBe(true);
    expect(undo.hasActiveCanvas2DInEpoch(2)).toBe(true);
  });

  it('setHistoryMutatedHandler fires on push, undo, redo, clearAllWithPreserve, and settleDripJob', () => {
    const target = new MultiEpochWallMock();
    const undo = new UndoManager({ canvasTarget: target });
    const onMutated = vi.fn();
    undo.setHistoryMutatedHandler(onMutated);

    // No-op undo / redo should not fire
    expect(undo.undo()).toBe(false);
    expect(undo.redo()).toBe(false);
    expect(onMutated).toHaveBeenCalledTimes(0);

    // 1. push
    const id1 = undo.allocateStrokeId();
    undo.push({
      kind: 'canvas2d-tiles',
      strokeId: id1,
      epochIndex: 0,
      tiles: [makeTileDiff('0,0', 0, 80)],
    });
    expect(onMutated).toHaveBeenCalledTimes(1);

    // 2. settleDripJob
    undo.registerDripJob(id1, {
      strokeId: id1,
      cancel: vi.fn(),
      isRunning: () => false,
      getPoints: () => [],
    });
    expect(undo.settleDripJob(id1, [makeTileDiff('0,0', 80, 95)], 0)).toBe(true);
    expect(onMutated).toHaveBeenCalledTimes(2);

    // 3. undo
    expect(undo.undo()).toBe(true);
    expect(onMutated).toHaveBeenCalledTimes(3);

    // 4. redo
    expect(undo.redo()).toBe(true);
    expect(onMutated).toHaveBeenCalledTimes(4);

    // 5. clearAllWithPreserve
    undo.clearAllWithPreserve();
    expect(onMutated).toHaveBeenCalledTimes(5);

    // 6. One More Undo + symmetric Redo
    expect(undo.undo()).toBe(true);
    expect(onMutated).toHaveBeenCalledTimes(6);
    expect(undo.redo()).toBe(true);
    expect(onMutated).toHaveBeenCalledTimes(7);
  });

  it('clearAllWithPreserve captures via captureAllEpochs, restores via restoreAllEpochs on One More Undo, and toggles blank on Redo', () => {
    const wall = new MultiEpochWallMock();
    const undo = new UndoManager({ canvasTarget: wall });

    // Paint epoch 0 (red), advance to epoch 1, paint epoch 1 (blue)
    const bounds = { minU: 0.1, minV: 0.1, maxU: 0.25, maxV: 0.25 };
    wall.paintEpochDirect(0, bounds, { r: 1, g: 0, b: 0 }, 255);
    undo.push({
      kind: 'canvas2d-tiles',
      strokeId: undo.allocateStrokeId(),
      epochIndex: 0,
      tiles: [makeTileDiff('0,0', 0, 255)],
    });

    const attached3D = { attached: true };
    undo.push({
      kind: 'geometry3d-node',
      strokeId: undo.allocateStrokeId(),
      node: attached3D,
      attach: () => {
        attached3D.attached = true;
      },
      detach: () => {
        attached3D.attached = false;
      },
      dispose: vi.fn(),
    });

    wall.beginNewEpoch();
    wall.paintEpochDirect(1, bounds, { r: 0, g: 0, b: 1 }, 200);
    undo.push({
      kind: 'canvas2d-tiles',
      strokeId: undo.allocateStrokeId(),
      epochIndex: 1,
      tiles: [makeTileDiff('0,0', 0, 200)],
    });

    expect(wall.epochCount).toBe(2);
    expect(wall.getTileHeadBytes(0, '0,0')).toEqual([255, 0, 0, 255]);
    expect(wall.getTileHeadBytes(1, '0,0')).toEqual([0, 0, 255, 200]);

    // Clear-All with Preserve
    undo.clearAllWithPreserve();
    expect(wall.captureAllEpochsCount).toBe(1);
    expect(wall.clearCanvasCount).toBe(1);
    expect(wall.epochCount).toBe(1);
    expect(wall.isEpochBlank(0)).toBe(true);
    expect(attached3D.attached).toBe(false);
    expect(undo.canUndo).toBe(true);
    expect(undo.canRedo).toBe(false);

    // "One More Undo" restores all epochs via restoreAllEpochs + reattaches 3D
    expect(undo.undo()).toBe(true);
    expect(wall.restoreAllEpochsCount).toBe(1);
    expect(wall.epochCount).toBe(2);
    expect(wall.activeEpochIndex).toBe(1);
    expect(wall.getTileHeadBytes(0, '0,0')).toEqual([255, 0, 0, 255]);
    expect(wall.getTileHeadBytes(1, '0,0')).toEqual([0, 0, 255, 200]);
    expect(attached3D.attached).toBe(true);
    expect(undo.hasActiveCanvas2DInEpoch(0)).toBe(true);
    expect(undo.hasActiveCanvas2DInEpoch(1)).toBe(true);
    expect(undo.canRedo).toBe(true);

    // Symmetrical Redo returns cleanly back to blank
    expect(undo.redo()).toBe(true);
    expect(wall.clearCanvasCount).toBe(2);
    expect(wall.epochCount).toBe(1);
    expect(wall.isEpochBlank(0)).toBe(true);
    expect(attached3D.attached).toBe(false);
    expect(undo.hasActiveCanvas2DInEpoch(0)).toBe(false);
    expect(undo.hasActiveCanvas2DInEpoch(1)).toBe(false);
  });
});

// ============================================================================
// 4. Multi-Epoch EraserTool & Epoch-Scoped 2D Brushes
// ============================================================================

describe('Step 7.4 — Multi-Epoch EraserTool & Epoch-Scoped 2D Brushes', () => {
  function makeEraserSample(u: number, v: number, t: number): EraserSample {
    return {
      u,
      v,
      t,
      pressure: 1.0,
      virtualDistance: 0.5,
      radiusUv: 0.05,
      pointerType: 'mouse',
    };
  }

  it('EraserTool at epochCount = 1 returns a single Canvas2DTilesAction with epochIndex === 0 and blendMode = 2', () => {
    const wall = new MultiEpochWallMock();
    const eraser = new EraserTool(wall);

    wall.paintEpochDirect(0, { minU: 0.1, minV: 0.1, maxU: 0.3, maxV: 0.3 }, { r: 1, g: 0.5, b: 0 }, 255);
    expect(wall.getTileHeadBytes(0, '0,0')).toEqual([255, 128, 0, 255]);

    eraser.beginStroke({
      strokeId: 1,
      eraserTex: null,
      initialSample: makeEraserSample(0.2, 0.2, 0),
    });
    eraser.updateStroke([makeEraserSample(0.24, 0.22, 16)]);
    const action = eraser.endStroke();

    expect(action).not.toBeNull();
    expect(action!.kind).toBe('canvas2d-tiles');
    const tileAction = action as Canvas2DTilesAction;
    expect(tileAction.epochIndex).toBe(0);
    expect(tileAction.tiles.length).toBeGreaterThan(0);

    // Every stamp used blendMode === 2 (subtractive alpha eraser)
    expect(wall.decalStampCalls.length).toBeGreaterThan(0);
    for (const call of wall.decalStampCalls) {
      expect(call.params.blendMode).toBe(2);
    }
    expect(wall.getTileHeadBytes(0, '0,0')).toEqual([255, 128, 0, 0]);
  });

  it('EraserTool at epochCount = 3 stamps blendMode = 2 across epochs 0, 1, 2 and returns an atomic CompositeUndoAction', () => {
    const wall = new MultiEpochWallMock();
    const undo = new UndoManager({ canvasTarget: wall });
    const eraser = new EraserTool(wall);

    const patch = { minU: 0.1, minV: 0.1, maxU: 0.3, maxV: 0.3 };
    wall.paintEpochDirect(0, patch, { r: 1, g: 0, b: 0 }, 255);
    wall.beginNewEpoch();
    wall.paintEpochDirect(1, patch, { r: 0, g: 1, b: 0 }, 220);
    wall.beginNewEpoch();
    wall.paintEpochDirect(2, patch, { r: 0, g: 0, b: 1 }, 180);
    expect(wall.epochCount).toBe(3);

    eraser.beginStroke({
      strokeId: undo.allocateStrokeId(),
      eraserTex: null,
      initialSample: makeEraserSample(0.2, 0.2, 0),
    });
    eraser.updateStroke([makeEraserSample(0.25, 0.2, 16)]);
    const action = eraser.endStroke();

    expect(action).not.toBeNull();
    expect(action!.kind).toBe('composite');
    const composite = action as CompositeUndoAction;
    expect(composite.children).toHaveLength(3);
    expect(
      composite.children.map((c) => (c as Canvas2DTilesAction).epochIndex),
    ).toEqual([0, 1, 2]);

    // Verify all 3 epochs received blendMode === 2 stamps
    const stampedEpochs = new Set(wall.decalStampCalls.map((c) => c.epochIndex));
    expect(stampedEpochs).toEqual(new Set([0, 1, 2]));
    for (const call of wall.decalStampCalls) {
      expect(call.params.blendMode).toBe(2);
    }

    // All 3 epochs are erased (alpha = 0, RGB preserved)
    expect(wall.getTileHeadBytes(0, '0,0')[3]).toBe(0);
    expect(wall.getTileHeadBytes(1, '0,0')[3]).toBe(0);
    expect(wall.getTileHeadBytes(2, '0,0')[3]).toBe(0);

    // Single Undo atomically restores all 3 epochs byte-for-byte
    undo.push(composite);
    expect(undo.undo()).toBe(true);
    expect(wall.getTileHeadBytes(0, '0,0')).toEqual([255, 0, 0, 255]);
    expect(wall.getTileHeadBytes(1, '0,0')).toEqual([0, 255, 0, 220]);
    expect(wall.getTileHeadBytes(2, '0,0')).toEqual([0, 0, 255, 180]);

    // Single Redo atomically re-erases all 3 epochs
    expect(undo.redo()).toBe(true);
    expect(wall.getTileHeadBytes(0, '0,0')[3]).toBe(0);
    expect(wall.getTileHeadBytes(1, '0,0')[3]).toBe(0);
    expect(wall.getTileHeadBytes(2, '0,0')[3]).toBe(0);
  });

  it('DecalBrush2D and MarkerBrush2D pin their activeEpochIndex strictly with zero cross-epoch bleed', () => {
    const wall = new MultiEpochWallMock();
    wall.beginNewEpoch(); // epoch 1
    wall.beginNewEpoch(); // epoch 2 (active)

    // DecalBrush2D on epoch 2
    const sprayPreset = { ...getDefaultPreset(0), spicleEnabled: false, dripEnabled: false };
    const decalBrush = new DecalBrush2D({ target: wall, rng: () => 0.5 });
    const s0: DecalBrushSample = {
      u: 0.2,
      v: 0.2,
      t: 0,
      dt: 0.016,
      pressure: 1,
      virtualDistance: 0.5,
      radiusUv: 0.04,
      angle: 0,
      velocityUv: 0.5,
      pointerType: 'mouse',
    };
    decalBrush.beginStroke({
      strokeId: 10,
      preset: sprayPreset,
      colorLinear: { r: 1, g: 0.2, b: 0.1 },
      usePigment: true,
      brushTex: null,
      initialSample: s0,
    });
    const decalAction = decalBrush.endStroke();
    expect(decalAction).not.toBeNull();
    expect(decalAction!.epochIndex).toBe(2);
    expect(wall.isEpochBlank(0)).toBe(true);
    expect(wall.isEpochBlank(1)).toBe(true);
    expect(wall.isEpochBlank(2)).toBe(false);

    // MarkerBrush2D on epoch 1
    wall.activeEpochIndex = 1;
    const markerPreset = getDefaultPreset(3);
    const markerBrush = new MarkerBrush2D(wall);
    const m0: MarkerBrushSample = {
      u: 0.2,
      v: 0.2,
      t: 0,
      pressure: 1,
      virtualDistance: 0.5,
      radiusUv: 0.04,
      angle: 0,
      pointerType: 'mouse',
    };
    const m1: MarkerBrushSample = { ...m0, u: 0.26, t: 16 };
    markerBrush.beginStroke({
      strokeId: 11,
      preset: markerPreset,
      colorLinear: { r: 0.1, g: 0.8, b: 0.3 },
      usePigment: true,
      brushTex: null,
      initialSample: m0,
    });
    markerBrush.updateStroke([m1]);
    const markerAction = markerBrush.endStroke();

    expect(markerAction).not.toBeNull();
    expect(markerAction!.epochIndex).toBe(1);
    expect(wall.markerBeginSessionCalls).toContain(1);
    expect(wall.isEpochBlank(0)).toBe(true);
    expect(wall.isEpochBlank(1)).toBe(false);
  });
});

// ============================================================================
// 5. Epoch-Aware Async DripRunner (minActiveDripEpoch + Out-of-Order Settle)
// ============================================================================

describe('Step 7.5 — Epoch-Aware Async DripRunner (minActiveDripEpoch + Out-of-Order Settle)', () => {
  function makeFastDripPreset() {
    return {
      ...getDefaultPreset(0),
      dripEnabled: true,
      dripThresholdTime: 100,
      dripVelocityThreshold: 0.5,
      dripMinSize: 0.008,
      dripMaxSize: 0.008,
      dripSpeed: 0.5,
      dripDistance: 0.04,
      dripRandomFactor: 0,
      dripMultiDripDelay: 5000,
      dripSpawnRadius: 0,
      dripDriftFactor: 0,
      dripEndPoolSizeMultiplier: 1.5,
    };
  }

  it('tracks getMinActiveDripEpoch and hasActiveDripsInEpoch across idle, single-epoch, and concurrent multi-epoch drips', () => {
    const wall = new MultiEpochWallMock();
    const undo = new UndoManager({ canvasTarget: wall });
    // Constant RNG = 0.5 avoids random micro-pauses (0.5 >= 0.9 * (1/30) = 0.03)
    const runner = new DripRunner({ target: wall, undoManager: undo, rng: () => 0.5 });
    const preset = makeFastDripPreset();

    expect(runner.getMinActiveDripEpoch()).toBe(-1);
    expect(runner.hasActiveDripsInEpoch(0)).toBe(false);

    // Spawn drip for Stroke #1 while activeEpochIndex = 0
    const s1 = undo.allocateStrokeId();
    runner.spawnDripForStroke(s1, 0.25, 0.45, 0.02, { r: 1, g: 0, b: 0 }, 1.0, true, preset);
    expect(runner.getMinActiveDripEpoch()).toBe(0);
    expect(runner.hasActiveDripsInEpoch(0)).toBe(true);
    expect(runner.hasActiveDripsInEpoch(1)).toBe(false);

    // Advance canvas to epoch 1 and spawn a second concurrent drip for Stroke #2
    wall.beginNewEpoch();
    expect(wall.activeEpochIndex).toBe(1);
    const s2 = undo.allocateStrokeId();
    runner.spawnDripForStroke(s2, 0.75, 0.45, 0.02, { r: 0, g: 0, b: 1 }, 1.0, true, {
      ...preset,
      dripDistance: 0.2, // runs longer than Stroke #1
    });

    // Min epoch must remain 0 while Stroke #1 is still active
    expect(runner.getMinActiveDripEpoch()).toBe(0);
    expect(runner.hasActiveDripsInEpoch(0)).toBe(true);
    expect(runner.hasActiveDripsInEpoch(1)).toBe(true);

    // Cancel Stroke #1 -> min epoch advances cleanly to 1
    runner.cancelStroke(s1);
    expect(runner.getMinActiveDripEpoch()).toBe(1);
    expect(runner.hasActiveDripsInEpoch(0)).toBe(false);
    expect(runner.hasActiveDripsInEpoch(1)).toBe(true);

    // Cancel all -> back to -1
    runner.cancelAll();
    expect(runner.getMinActiveDripEpoch()).toBe(-1);
    expect(runner.hasActiveDripsInEpoch(1)).toBe(false);
  });

  it('settles Stroke #1 drip strictly into epoch 0 with zero bleed into epoch 1 after canvas advances to activeEpochIndex = 1', () => {
    const wall = new MultiEpochWallMock();
    const undo = new UndoManager({ canvasTarget: wall });
    const runner = new DripRunner({ target: wall, undoManager: undo, rng: () => 0.5 });
    const preset = makeFastDripPreset();

    // Commit Stroke #1 in epoch 0 with a running drip
    const stroke1Id = undo.allocateStrokeId();
    const initialBounds = { minU: 0.2, minV: 0.35, maxU: 0.3, maxV: 0.45 };
    const beforeStroke1 = wall.captureTiles(initialBounds, 0);
    wall.paintEpochDirect(0, initialBounds, { r: 0.9, g: 0.1, b: 0.1 }, 255);
    const afterStroke1 = wall.captureTiles(initialBounds, 0);

    const stroke1Action: Canvas2DTilesAction = {
      kind: 'canvas2d-tiles',
      strokeId: stroke1Id,
      epochIndex: 0,
      tiles: beforeStroke1.map((b, i) => ({
        key: b.key,
        tx: b.tx,
        ty: b.ty,
        x: b.x,
        y: b.y,
        width: b.width,
        height: b.height,
        before: b.pixels,
        after: afterStroke1[i].pixels,
      })),
    };
    undo.push(stroke1Action);

    // Spawn Stroke #1 drip while activeEpochIndex === 0
    runner.spawnDripForStroke(
      stroke1Id,
      0.25,
      0.4,
      0.015,
      { r: 0.8, g: 0.2, b: 0.0 },
      1.0,
      true,
      preset,
    );
    expect(runner.getMinActiveDripEpoch()).toBe(0);
    expect(runner.hasActiveDripsInEpoch(0)).toBe(true);

    // Now simulate 3D #1 -> 2D #2 advancing canvas to epoch 1 while Stroke #1's drip is still trickling!
    wall.beginNewEpoch();
    expect(wall.activeEpochIndex).toBe(1);
    expect(wall.isEpochBlank(1)).toBe(true);

    // Push a newer Stroke #2 on epoch 1 on top of the undo stack
    const stroke2Id = undo.allocateStrokeId();
    const s2Bounds = { minU: 0.7, minV: 0.7, maxU: 0.8, maxV: 0.8 };
    const beforeS2 = wall.captureTiles(s2Bounds, 1);
    wall.paintEpochDirect(1, s2Bounds, { r: 0.1, g: 0.2, b: 1.0 }, 255);
    const afterS2 = wall.captureTiles(s2Bounds, 1);
    undo.push({
      kind: 'canvas2d-tiles',
      strokeId: stroke2Id,
      epochIndex: 1,
      tiles: beforeS2.map((b, i) => ({
        key: b.key,
        tx: b.tx,
        ty: b.ty,
        x: b.x,
        y: b.y,
        width: b.width,
        height: b.height,
        before: b.pixels,
        after: afterS2[i].pixels,
      })),
    });

    // Clear call logs before ticking Stroke #1's drip to completion
    wall.dripWallStampCalls.length = 0;
    wall.captureTileCalls.length = 0;

    let guard = 0;
    while (runner.hasActiveDripsForStroke(stroke1Id) && guard < 120) {
      runner.tick(1 / 30);
      guard++;
    }
    expect(runner.hasActiveDripsForStroke(stroke1Id)).toBe(false);
    expect(runner.getMinActiveDripEpoch()).toBe(-1);

    // Every settled drip stamp & capture MUST target epoch 0 strictly!
    expect(wall.dripWallStampCalls.length).toBeGreaterThan(0);
    for (const call of wall.dripWallStampCalls) {
      expect(call.epochIndex).toBe(0);
    }
    expect(wall.captureTileCalls.length).toBeGreaterThanOrEqual(2);
    for (const call of wall.captureTileCalls) {
      expect(call.epochIndex).toBe(0);
    }

    // Zero bleed into epoch 1's (0,0) tile where Stroke #1's drip settled!
    expect(wall.getTileHeadBytes(1, '0,0')).toEqual([0, 0, 0, 0]);
    // Epoch 0 received the settled drip color
    expect(wall.getTileHeadBytes(0, '0,0')).toEqual([204, 51, 0, 255]);

    // UndoManager.settleDripJob merged into Stroke #1 preserving epochIndex === 0 and original `before`
    expect(stroke1Action.epochIndex).toBe(0);
    const settledTile = stroke1Action.tiles.find((t) => t.key === '0,0');
    expect(settledTile).toBeDefined();
    expect(settledTile!.before[3]).toBe(0); // earliest pre-stroke blank preserved
    expect(settledTile!.after[0]).toBe(204); // updated to settled drip color

    // Undo Stroke #2 (epoch 1), then Undo Stroke #1 (epoch 0) -> both epochs clean to blank!
    expect(undo.undo()).toBe(true);
    expect(wall.isEpochBlank(1)).toBe(true);
    expect(undo.undo()).toBe(true);
    expect(wall.isEpochBlank(0)).toBe(true);
  });
});

// ============================================================================
// 6. Over-Paint GLSL Contract & .glb Export Baking (WallArrayOverlay.ts)
// ============================================================================

describe('Step 7.6 — Over-Paint GLSL Contract & .glb Export Baking (WallArrayOverlay)', () => {
  it('OVER_PAINT_SAMPLE_GLSL declares all required sampling helpers & uniforms with single-return paths', () => {
    const requiredTokens = [
      'dgwSampleOverPaint',
      'dgwSamplePremulBilinear',
      'dgwSamplePremulBilinearLod0',
      'uOverPaintTex',
      'uHasOverPaint',
      'uDripTex',
      'uLiveDripsEpoch',
      'uPreviewTex',
      'uPreviewEpoch',
      'uAfterEpoch',
      'uWallAspect',
      'uWallTexelSize',
      'uUsePigmentMix',
    ];
    for (const token of requiredTokens) {
      expect(OVER_PAINT_SAMPLE_GLSL, `Missing required GLSL token: ${token}`).toContain(token);
    }

    // Verify single-return path (zero early returns) inside dgwSamplePremulBilinearLod0
    const bilinearBody = extractGlslFunctionBody(OVER_PAINT_SAMPLE_GLSL, 'dgwSamplePremulBilinearLod0');
    const bilinearReturns = bilinearBody.match(/\breturn\b/g) ?? [];
    expect(bilinearReturns).toHaveLength(1);
    expect(bilinearBody.trim().endsWith('return result;')).toBe(true);

    // Also verify single-return path inside dgwSampleOverPaint
    const overPaintBody = extractGlslFunctionBody(OVER_PAINT_SAMPLE_GLSL, 'dgwSampleOverPaint');
    const overPaintReturns = overPaintBody.match(/\breturn\b/g) ?? [];
    expect(overPaintReturns).toHaveLength(1);
    expect(overPaintBody.trim().endsWith('return straightOut;')).toBe(true);
  });

  it('wall-ridge material exposes customProgramCacheKey, over-paint uniforms, and valid onBeforeCompile injection', () => {
    const overlay = new WallArrayOverlay();
    const settings = cloneExploratoryBrushSettings();
    const samples = makeArrayStrokeSamples(8, -0.3, 0.3, 0);

    overlay.beginStroke(1, 'wall-ridge', samples[0], '#ffcc00', settings, false, 0);
    overlay.updateStroke(samples.slice(1));
    const action = overlay.endStroke();
    expect(action).not.toBeNull();

    let ridgeMesh: THREE.Mesh | null = null;
    (action!.node as THREE.Object3D).traverse((obj) => {
      if (obj instanceof THREE.Mesh) ridgeMesh = obj;
    });
    expect(ridgeMesh).not.toBeNull();

    const mat = ridgeMesh!.material as THREE.MeshStandardMaterial;
    expect(mat).toBeInstanceOf(THREE.MeshStandardMaterial);
    expect(mat.customProgramCacheKey()).toBe('dgw-wall-ridge-overpaint-v1');

    const handle = overlay.getOverPaintUniformsForMaterial(mat);
    expect(handle).toBeDefined();
    expect(handle!.uHasOverPaint.value).toBe(0);
    expect(handle!.uAfterEpoch.value).toBe(0);
    expect(mat.userData.dgwOverPaintUniforms).toBe(handle);

    // Simulate Three.js onBeforeCompile hook with minimal StandardShader chunks
    const fakeShader = {
      uniforms: {} as Record<string, { value: unknown }>,
      vertexShader: '#include <common>\nvoid main() {\n#include <worldpos_vertex>\n}',
      fragmentShader: [
        '#include <common>',
        'void main() {',
        '#include <color_fragment>',
        '#include <roughnessmap_fragment>',
        '#include <metalnessmap_fragment>',
        '#include <colorspace_fragment>',
        '}',
      ].join('\n'),
    };
    mat.onBeforeCompile(fakeShader as never, {} as never);

    expect(fakeShader.uniforms.uOverPaintTex).toBe(handle!.uOverPaintTex);
    expect(fakeShader.uniforms.uHasOverPaint).toBe(handle!.uHasOverPaint);
    expect(fakeShader.uniforms.uWallAspect).toBe(overlay.sharedOverPaintUniforms.uWallAspect);
    expect(fakeShader.vertexShader).toContain('varying vec3 vDgwWorldPos;');
    expect(fakeShader.fragmentShader).toContain('dgwSampleOverPaint(vDgwWorldPos)');
    expect(fakeShader.fragmentShader).toContain('dgwDoPigmentBlend');
    expect(fakeShader.fragmentShader).toContain('uForceSrgbEncode');

    overlay.dispose();
  });

  it('appendExportMeshes bakes Kubelka-Munk over-paint vertex colors + planar UVs when over-paint exists, and exports cleanly without over-paint', () => {
    const overlay = new WallArrayOverlay();
    const settings = cloneExploratoryBrushSettings();
    const samples = makeArrayStrokeSamples(10, -0.35, 0.35, 0);

    // Yellow wall-ridge in epoch 0
    overlay.beginStroke(1, 'wall-ridge', samples[0], '#ffff00', settings, false, 0);
    overlay.updateStroke(samples.slice(1));
    const action = overlay.endStroke();
    expect(action).not.toBeNull();

    let sourceRidgeMesh: THREE.Mesh | null = null;
    (action!.node as THREE.Object3D).traverse((obj) => {
      if (obj instanceof THREE.Mesh) sourceRidgeMesh = obj;
    });
    expect(sourceRidgeMesh).not.toBeNull();
    const origColorAttr = sourceRidgeMesh!.geometry.getAttribute('color');
    expect(origColorAttr).toBeDefined();

    const liveDripsRT = new THREE.WebGLRenderTarget(16, 16);
    const previewRT = new THREE.WebGLRenderTarget(16, 16);
    const overTex = makeDataTex('over-blue', [0, 0, 255, 255]);

    // 1. Export WITHOUT over-paint (uHasOverPaint === 0)
    const readbackSpyNoOver = vi.fn(() => null);
    const sourceNoOver: OverPaintBindingSource = {
      width: 16,
      height: 16,
      wallAspect: 16 / 9,
      liveDripsRT,
      previewRT,
      hasDrips: false,
      hasPreview: false,
      getOverPaintTextureForEpoch: () => null,
      readOverPaintPixelsForEpoch: readbackSpyNoOver,
    };
    overlay.syncOverPaintBindings(sourceNoOver, true, 0, -1);

    const exportNoOver = new THREE.Scene();
    const countNoOver = overlay.appendExportMeshes(exportNoOver, sourceNoOver, true);
    expect(countNoOver).toBe(1);
    expect(readbackSpyNoOver).not.toHaveBeenCalled();

    const exportedCleanMesh = exportNoOver.children[0] as THREE.Mesh;
    expect(exportedCleanMesh.geometry).toBe(sourceRidgeMesh!.geometry);

    // 2. Export WITH semi-transparent blue over-paint (alpha = 180/255) using Kubelka-Munk pigment mixing
    const w = 16;
    const h = 16;
    const semiBluePixels = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      semiBluePixels[i * 4] = 0;
      semiBluePixels[i * 4 + 1] = 0;
      semiBluePixels[i * 4 + 2] = 255;
      semiBluePixels[i * 4 + 3] = 180;
    }

    const sourceSemiBlue: OverPaintBindingSource = {
      width: w,
      height: h,
      wallAspect: 16 / 9,
      liveDripsRT,
      previewRT,
      hasDrips: false,
      hasPreview: false,
      getOverPaintTextureForEpoch: (e) => (e === 0 ? overTex : null),
      readOverPaintPixelsForEpoch: (e) =>
        e === 0 ? { width: w, height: h, pixels: semiBluePixels } : null,
    };
    overlay.syncOverPaintBindings(sourceSemiBlue, true, 1, -1);

    const exportKmScene = new THREE.Scene();
    expect(overlay.appendExportMeshes(exportKmScene, sourceSemiBlue, true)).toBe(1);
    const kmMesh = exportKmScene.children[0] as THREE.Mesh;
    const kmUvAttr = kmMesh.geometry.getAttribute('uv');
    const kmColorAttr = kmMesh.geometry.getAttribute('color');
    expect(kmUvAttr).toBeDefined();
    expect(kmUvAttr.count).toBe(origColorAttr.count);
    expect(kmColorAttr.count).toBe(origColorAttr.count);

    // Also export with sRGB blend (usePigment = false) to confirm KM pigment green shift
    const exportSrgbScene = new THREE.Scene();
    expect(overlay.appendExportMeshes(exportSrgbScene, sourceSemiBlue, false)).toBe(1);
    const srgbMesh = exportSrgbScene.children[0] as THREE.Mesh;
    const srgbColorAttr = srgbMesh.geometry.getAttribute('color');

    const overRgba = { r: 0, g: 0, b: 1, a: 180 / 255 };
    let verifiedVertices = 0;
    for (let i = 0; i < origColorAttr.count; i++) {
      const u = kmUvAttr.getX(i);
      const v = kmUvAttr.getY(i);
      expect(u).toBeGreaterThanOrEqual(0);
      expect(u).toBeLessThanOrEqual(1);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(1);

      const baseRgba = {
        r: origColorAttr.getX(i),
        g: origColorAttr.getY(i),
        b: origColorAttr.getZ(i),
        a: 1.0,
      };
      const expectedKm = doPigmentBlend(baseRgba, overRgba, 1.0);
      const expectedSrgb = doSrgbAlphaBlend(baseRgba, overRgba, 1.0);

      expect(kmColorAttr.getX(i)).toBeCloseTo(expectedKm.r, 5);
      expect(kmColorAttr.getY(i)).toBeCloseTo(expectedKm.g, 5);
      expect(kmColorAttr.getZ(i)).toBeCloseTo(expectedKm.b, 5);

      expect(srgbColorAttr.getX(i)).toBeCloseTo(expectedSrgb.r, 5);
      expect(srgbColorAttr.getY(i)).toBeCloseTo(expectedSrgb.g, 5);
      expect(srgbColorAttr.getZ(i)).toBeCloseTo(expectedSrgb.b, 5);

      // On bright yellow ridge vertices, KM blue-over-yellow produces noticeably richer green than sRGB alpha
      if (baseRgba.r > 0.3 && baseRgba.g > 0.3) {
        expect(kmColorAttr.getY(i)).toBeGreaterThan(srgbColorAttr.getY(i));
        verifiedVertices++;
      }
    }
    expect(verifiedVertices).toBeGreaterThan(0);

    // 3. Export WITH fully opaque magenta over-paint (alpha = 255) -> vertex colors baked to magenta
    const opaqueMagenta = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      opaqueMagenta[i * 4] = 255;
      opaqueMagenta[i * 4 + 1] = 0;
      opaqueMagenta[i * 4 + 2] = 255;
      opaqueMagenta[i * 4 + 3] = 255;
    }
    const sourceOpaque: OverPaintBindingSource = {
      ...sourceSemiBlue,
      readOverPaintPixelsForEpoch: (e) =>
        e === 0 ? { width: w, height: h, pixels: opaqueMagenta } : null,
    };

    const exportOpaqueScene = new THREE.Scene();
    expect(overlay.appendExportMeshes(exportOpaqueScene, sourceOpaque, true)).toBe(1);
    const opaqueMesh = exportOpaqueScene.children[0] as THREE.Mesh;
    const opaqueColors = opaqueMesh.geometry.getAttribute('color');
    expect(opaqueColors.getX(0)).toBeCloseTo(1.0, 4);
    expect(opaqueColors.getY(0)).toBeCloseTo(0.0, 4);
    expect(opaqueColors.getZ(0)).toBeCloseTo(1.0, 4);

    // Cleanup export & mock resources
    kmMesh.geometry.dispose();
    srgbMesh.geometry.dispose();
    opaqueMesh.geometry.dispose();
    overTex.dispose();
    liveDripsRT.dispose();
    previewRT.dispose();
    overlay.dispose();
  });
});

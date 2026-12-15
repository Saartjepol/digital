import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import {
  hexToLinearRgb,
  linearRgbToHex,
  type RgbColor,
  type RgbaColor,
} from '../src/engine/colorMath';
import { UndoManager, type Canvas2DUndoTarget } from '../src/engine/UndoManager';
import {
  ERASER_BRUSH_TEXTURE_URL,
  SPECKLE_BRUSH_TEXTURE_URL,
} from '../src/engine/wall2d/BrushTextures';
import {
  computeDwellTick,
  computeStrokeSpacing,
  DecalBrush2D,
  evaluateRampValue,
  type DecalBrushSample,
  type Wall2DBrushTarget,
} from '../src/engine/wall2d/DecalBrush2D';
import {
  computeDripDotRadius,
  computeEffectiveDripThresholdMs,
  DripRunner,
  type DripCanvasTarget,
} from '../src/engine/wall2d/DripRunner';
import { EraserTool, type EraserSample } from '../src/engine/wall2d/EraserTool';
import {
  compositeSampleOverBackground,
  DEFAULT_EYEDROPPER_HOVER_INTERVAL_MS,
  EyedropperTool,
  type EyedropperSampleTarget,
} from '../src/engine/wall2d/EyedropperTool';
import {
  MarkerBrush2D,
  shouldTriggerDryCommit,
  type MarkerBrushSample,
  type MarkerCanvasTarget,
} from '../src/engine/wall2d/MarkerBrush2D';
import { TileUndoTracker, type TileCaptureTarget } from '../src/engine/wall2d/TileUndoTracker';
import {
  computeSegmentUvBounds,
  computeTouchedTileIndices,
  TILE_SIZE,
  type DecalStampParams,
  type DripDotParams,
  type MarkerDryCommitParams,
  type MarkerMaskParams,
  type TileCoord,
  type TileSnapshot,
  type UvBounds,
} from '../src/engine/wall2d/WallCanvas2D';
import { getDefaultPreset } from '../src/state/brushPresets';

// ============================================================================
// Deterministic Mock Targets (Zero WebGL / DOM dependency)
// ============================================================================

function makeNamedTexture(name: string): THREE.DataTexture {
  const tex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
  tex.name = name;
  return tex;
}

/**
 * Deterministic 2D Wall mock implementing all Step 3 brush/drip/marker/undo target contracts.
 * Maintains real per-tile `256x256` RGBA `Uint8Array` buffers across a `512x512` (2x2 tile) wall
 * so tile capture, cross-tile drip settling, and UndoManager byte-for-byte restore are 100% real.
 */
class MockWallCanvas2D
  implements Wall2DBrushTarget, DripCanvasTarget, MarkerCanvasTarget, Canvas2DUndoTarget
{
  readonly width: number;
  readonly height: number;
  readonly wallAspect: number;

  readonly tiles = new Map<string, Uint8Array>();
  readonly captureCountsByTile = new Map<string, number>();
  readonly decalStamps: DecalStampParams[] = [];
  readonly liveDripDots: DripDotParams[] = [];
  readonly currentLiveDripOverlay: DripDotParams[] = [];
  readonly wallDripPoints: DripDotParams[] = [];
  readonly markerMaskStamps: MarkerMaskParams[] = [];
  readonly markerDryCommits: MarkerDryCommitParams[] = [];
  readonly markerLiveComposites: Array<{
    colorLinear: RgbColor;
    opacity: number;
    usePigment: boolean;
    bounds?: UvBounds;
  }> = [];
  readonly markerStrokeComposites: Array<{
    colorLinear: RgbColor;
    opacity: number;
    usePigment: boolean;
    bounds?: UvBounds;
  }> = [];
  readonly markerMaskMaxByTile = new Map<string, number>();
  readonly restoreCalls: Array<readonly TileSnapshot[]> = [];

  clearLiveDripsCount = 0;
  markerSessionBeginCount = 0;
  markerMaskClearedCount = 0;
  markerSessionActive = false;
  private mutationSeq = 0;

  constructor(width = 512, height = 512, wallAspect = width / height) {
    this.width = width;
    this.height = height;
    this.wallAspect = wallAspect;

    const allCoords = computeTouchedTileIndices(
      { minU: 0, minV: 0, maxU: 1, maxV: 1 },
      this.width,
      this.height,
      TILE_SIZE,
    );
    for (const coord of allCoords) {
      this.tiles.set(coord.key, new Uint8Array(coord.width * coord.height * 4));
    }
  }

  getTileHeadBytes(key: string): [number, number, number, number] {
    const buf = this.tiles.get(key);
    if (!buf) return [-1, -1, -1, -1];
    return [buf[0], buf[1], buf[2], buf[3]];
  }

  getTileMutationSeq(key: string): number {
    const buf = this.tiles.get(key);
    if (!buf) return -1;
    return (buf[4] | (buf[5] << 8) | (buf[6] << 16) | (buf[7] << 24)) >>> 0;
  }

  isTileZero(key: string): boolean {
    const buf = this.tiles.get(key);
    if (!buf) return false;
    for (let i = 0; i < 16; i++) {
      if (buf[i] !== 0) return false;
    }
    return true;
  }

  private mutateTiles(bounds: UvBounds, colorLinear: RgbColor, alphaByte: number): void {
    const coords = computeTouchedTileIndices(bounds, this.width, this.height, TILE_SIZE);
    const seq = ++this.mutationSeq;
    const r = Math.max(0, Math.min(255, Math.round(colorLinear.r * 255)));
    const g = Math.max(0, Math.min(255, Math.round(colorLinear.g * 255)));
    const b = Math.max(0, Math.min(255, Math.round(colorLinear.b * 255)));
    const a = Math.max(0, Math.min(255, Math.round(alphaByte)));

    for (const coord of coords) {
      const buf = this.tiles.get(coord.key);
      if (!buf) continue;
      buf[0] = r;
      buf[1] = g;
      buf[2] = b;
      buf[3] = a;
      buf[4] = seq & 0xff;
      buf[5] = (seq >>> 8) & 0xff;
      buf[6] = (seq >>> 16) & 0xff;
      buf[7] = (seq >>> 24) & 0xff;
    }
  }

  // ---- Wall2DBrushTarget ----
  stampDecalSegment(params: DecalStampParams): UvBounds {
    this.decalStamps.push({
      ...params,
      p0: { ...params.p0 },
      p1: { ...params.p1 },
      colorLinear: { ...params.colorLinear },
    });
    const bounds = computeSegmentUvBounds(params.p0, params.p1, params.radius, this.wallAspect);
    const alpha =
      params.blendMode === 2
        ? 0
        : Math.max(1, Math.round(Math.max(params.opacityStart, params.opacityEnd ?? params.opacityStart) * 255));
    this.mutateTiles(bounds, params.colorLinear, alpha);
    return bounds;
  }

  captureTiles(uvBounds: UvBounds): TileSnapshot[] {
    const coords = computeTouchedTileIndices(uvBounds, this.width, this.height, TILE_SIZE);
    return this.captureSpecificTiles(coords);
  }

  captureSpecificTiles(coords: readonly TileCoord[]): TileSnapshot[] {
    const out: TileSnapshot[] = [];
    for (const coord of coords) {
      this.captureCountsByTile.set(coord.key, (this.captureCountsByTile.get(coord.key) ?? 0) + 1);
      const buf = this.tiles.get(coord.key) ?? new Uint8Array(coord.width * coord.height * 4);
      out.push({
        ...coord,
        pixels: new Uint8Array(buf),
      });
    }
    return out;
  }

  // ---- DripCanvasTarget ----
  stampDripDot(params: DripDotParams): UvBounds {
    const copy: DripDotParams = {
      ...params,
      p0: { ...params.p0 },
      p1: params.p1 ? { ...params.p1 } : undefined,
      colorLinear: { ...params.colorLinear },
    };
    this.liveDripDots.push(copy);
    this.currentLiveDripOverlay.push(copy);
    return computeSegmentUvBounds(params.p0, params.p1 ?? params.p0, params.radius, this.wallAspect);
  }

  clearLiveDrips(): void {
    this.clearLiveDripsCount++;
    this.currentLiveDripOverlay.length = 0;
  }

  bakeDripsToWall(_usePigment = true, _bounds?: UvBounds): void {
    this.clearLiveDrips();
  }

  stampDripPointToWall(params: DripDotParams): UvBounds {
    this.wallDripPoints.push({
      ...params,
      p0: { ...params.p0 },
      p1: params.p1 ? { ...params.p1 } : undefined,
      colorLinear: { ...params.colorLinear },
    });
    const bounds = computeSegmentUvBounds(
      params.p0,
      params.p1 ?? params.p0,
      params.radius,
      this.wallAspect,
    );
    this.mutateTiles(bounds, params.colorLinear, Math.max(1, Math.round(params.opacity * 255)));
    return bounds;
  }

  // ---- MarkerCanvasTarget ----
  beginMarkerSession(): void {
    this.markerSessionBeginCount++;
    this.markerSessionActive = true;
    this.markerMaskMaxByTile.clear();
  }

  stampMarkerMaskSegment(params: MarkerMaskParams): UvBounds {
    this.markerMaskStamps.push({
      ...params,
      p0: { ...params.p0 },
      p1: { ...params.p1 },
    });
    const bounds = computeSegmentUvBounds(params.p0, params.p1, params.radius, this.wallAspect);
    // Simulate linear R8 THREE.MaxEquation accumulation per touched tile
    const coords = computeTouchedTileIndices(bounds, this.width, this.height, TILE_SIZE);
    const stampMax = Math.max(params.opacityStart, params.opacityEnd ?? params.opacityStart);
    for (const c of coords) {
      const prev = this.markerMaskMaxByTile.get(c.key) ?? 0;
      this.markerMaskMaxByTile.set(c.key, Math.max(prev, stampMax));
    }
    return bounds;
  }

  compositeMarkerLive(
    colorLinear: RgbColor,
    opacity: number,
    usePigment: boolean,
    bounds?: UvBounds,
  ): void {
    this.markerLiveComposites.push({
      colorLinear: { ...colorLinear },
      opacity,
      usePigment,
      bounds: bounds ? { ...bounds } : undefined,
    });
  }

  commitMarkerDryZone(params: MarkerDryCommitParams): UvBounds | null {
    this.markerDryCommits.push({
      ...params,
      wetCenter: { ...params.wetCenter },
      colorLinear: { ...params.colorLinear },
      strokeBounds: params.strokeBounds ? { ...params.strokeBounds } : undefined,
    });
    const bounds = params.strokeBounds ?? { minU: 0, minV: 0, maxU: 1, maxV: 1 };
    this.mutateTiles(bounds, params.colorLinear, Math.max(1, Math.round(params.opacity * 255)));
    return bounds;
  }

  compositeMarkerStroke(
    colorLinear: RgbColor,
    opacity: number,
    usePigment: boolean,
    bounds?: UvBounds,
  ): void {
    this.markerStrokeComposites.push({
      colorLinear: { ...colorLinear },
      opacity,
      usePigment,
      bounds: bounds ? { ...bounds } : undefined,
    });
    const targetBounds = bounds ?? { minU: 0, minV: 0, maxU: 1, maxV: 1 };
    this.mutateTiles(targetBounds, colorLinear, Math.max(1, Math.round(opacity * 255)));
    this.markerMaskMaxByTile.clear();
    this.markerMaskClearedCount++;
    this.markerSessionActive = false;
  }

  clearMarkerMask(): void {
    this.markerMaskMaxByTile.clear();
    this.markerMaskClearedCount++;
    this.markerSessionActive = false;
  }

  // ---- Canvas2DUndoTarget ----
  restoreTiles(snapshots: readonly TileSnapshot[]): void {
    this.restoreCalls.push(snapshots);
    for (const snap of snapshots) {
      this.tiles.set(snap.key, new Uint8Array(snap.pixels));
    }
  }
}

function makeDecalSample(overrides: Partial<DecalBrushSample> = {}): DecalBrushSample {
  return {
    u: 0.25,
    v: 0.25,
    t: 0,
    dt: 1 / 60,
    pressure: 1.0,
    virtualDistance: 0.35,
    radiusUv: 0.03,
    angle: 0,
    velocityUv: 0,
    pointerType: 'mouse',
    ...overrides,
  };
}

function makeMarkerSample(overrides: Partial<MarkerBrushSample> = {}): MarkerBrushSample {
  return {
    u: 0.25,
    v: 0.5,
    t: 0,
    pressure: 0.6,
    virtualDistance: 0.35,
    radiusUv: 0.02,
    angle: 0,
    pointerType: 'pen',
    ...overrides,
  };
}

function makeEraserSample(overrides: Partial<EraserSample> = {}): EraserSample {
  return {
    u: 0.25,
    v: 0.25,
    t: 0,
    pressure: 1.0,
    virtualDistance: 0.35,
    radiusUv: 0.03,
    pointerType: 'mouse',
    ...overrides,
  };
}

// ============================================================================
// 1. DecalBrush2D Pure Helpers & Stroke Mechanics
// ============================================================================

describe('DecalBrush2D — Pure Helpers & Stroke Mechanics', () => {
  it('evaluateRampValue returns 1.0 when rampEnabled is false regardless of elapsedMs', () => {
    const preset = {
      rampEnabled: false,
      rampTime: 1500,
      rampMin: 0.01,
      rampMax: 0.8,
    };

    expect(evaluateRampValue(-100, preset)).toBe(1.0);
    expect(evaluateRampValue(0, preset)).toBe(1.0);
    expect(evaluateRampValue(750, preset)).toBe(1.0);
    expect(evaluateRampValue(5000, preset)).toBe(1.0);
  });

  it('evaluateRampValue ramps linearly from rampMin to rampMax over rampTime and clamps at both ends', () => {
    const preset = {
      rampEnabled: true,
      rampTime: 1000,
      rampMin: 0.1,
      rampMax: 0.9,
    };

    expect(evaluateRampValue(-250, preset)).toBeCloseTo(0.1, 6);
    expect(evaluateRampValue(0, preset)).toBeCloseTo(0.1, 6);
    expect(evaluateRampValue(250, preset)).toBeCloseTo(0.3, 6);
    expect(evaluateRampValue(500, preset)).toBeCloseTo(0.5, 6);
    expect(evaluateRampValue(1000, preset)).toBeCloseTo(0.9, 6);
    expect(evaluateRampValue(2500, preset)).toBeCloseTo(0.9, 6);
  });

  it('evaluateRampValue returns clamped rampMax immediately when rampTime <= 0', () => {
    expect(
      evaluateRampValue(0, { rampEnabled: true, rampTime: 0, rampMin: 0.05, rampMax: 0.75 }),
    ).toBeCloseTo(0.75, 6);
    expect(
      evaluateRampValue(100, { rampEnabled: true, rampTime: -50, rampMin: 0.05, rampMax: 1.4 }),
    ).toBe(1.0);
  });

  it('computeStrokeSpacing clamps radius * mult within [minSpacing, maxSpacing]', () => {
    // Below minSpacing: 0.001 * 0.35 = 0.00035 -> clamped to minSpacing = 0.002
    const clampedMin = computeStrokeSpacing(0.001, 0.35, 0.002, 0.08, 0.01, 48);
    expect(clampedMin.spacing).toBeCloseTo(0.002, 6);
    expect(clampedMin.steps).toBe(5);

    // Above maxSpacing: 0.5 * 0.5 = 0.25 -> clamped to maxSpacing = 0.08
    const clampedMax = computeStrokeSpacing(0.5, 0.5, 0.002, 0.08, 0.24, 48);
    expect(clampedMax.spacing).toBeCloseTo(0.08, 6);
    expect(clampedMax.steps).toBe(3);

    // Within [minSpacing, maxSpacing]: 0.04 * 0.5 = 0.02
    const inside = computeStrokeSpacing(0.04, 0.5, 0.002, 0.08, 0.1, 48);
    expect(inside.spacing).toBeCloseTo(0.02, 6);
    expect(inside.steps).toBe(5);

    // Zero distance returns 0 steps with clamped spacing
    const zeroDist = computeStrokeSpacing(0.04, 0.5, 0.002, 0.08, 0, 48);
    expect(zeroDist.spacing).toBeCloseTo(0.02, 6);
    expect(zeroDist.steps).toBe(0);
  });

  it('computeStrokeSpacing widens effectiveSpacing = distance / hitLimit gracefully when distance / spacing > hitLimit', () => {
    // Raw spacing = 0.01 * 0.35 = 0.0035; distance = 1.0 -> 285 raw steps > hitLimit 48
    const distance = 1.0;
    const hitLimit = 48;
    const res = computeStrokeSpacing(0.01, 0.35, 0.0015, 0.08, distance, hitLimit);

    expect(res.steps).toBe(hitLimit);
    expect(res.spacing).toBeCloseTo(distance / hitLimit, 10);
    // Full distance is covered without truncating fast strokes
    expect(res.steps * res.spacing).toBeCloseTo(distance, 10);
  });

  it('computeDwellTick throttles 300 Hz dt (1/300s) to <= 60 Hz while preserving exact accumulated stampDt', () => {
    const dt300 = 1 / 300;
    const interval60 = 1 / 60;

    // First 4 sub-frames accumulate without stamping (4/300 = 0.01333 < 1/60 = 0.01667)
    let acc = 0;
    for (let i = 1; i <= 4; i++) {
      acc += dt300;
      const tick = computeDwellTick(acc, interval60);
      expect(tick.shouldStamp).toBe(false);
      expect(tick.stampDt).toBe(0);
      expect(tick.remainingDt).toBeCloseTo(i * dt300, 10);
      acc = tick.remainingDt;
    }

    // 5th sub-frame reaches 5/300 === 1/60 -> stamps once with exact 1/60 stampDt
    acc += dt300;
    const fifth = computeDwellTick(acc, interval60);
    expect(fifth.shouldStamp).toBe(true);
    expect(fifth.stampDt).toBeCloseTo(interval60, 10);
    expect(fifth.remainingDt).toBeCloseTo(0, 10);

    // Full 1.0s simulation at 300 Hz (300 frames) caps stationary commands at <= 60 Hz
    let simAcc = 0;
    let stampCount = 0;
    let totalStampDt = 0;
    for (let f = 0; f < 300; f++) {
      simAcc += dt300;
      const res = computeDwellTick(simAcc, interval60);
      simAcc = res.remainingDt;
      if (res.shouldStamp) {
        stampCount++;
        totalStampDt += res.stampDt;
      }
    }

    expect(stampCount).toBeLessThanOrEqual(60);
    expect(stampCount).toBeGreaterThanOrEqual(59);
    expect(totalStampDt + simAcc).toBeCloseTo(1.0, 6);
  });

  it('full Tool 0 (Spray Can) stroke emits KM pigment (blendMode = 1) swept segments and throttles dwell at 60 Hz', () => {
    const target = new MockWallCanvas2D(512, 512, 1.0);
    const brushTex = makeNamedTexture('brush01.png');
    const preset = getDefaultPreset(0);
    preset.spicleEnabled = false;
    preset.dripEnabled = false;
    preset.rampEnabled = false;

    const brush = new DecalBrush2D({ target, rng: () => 0.5 });
    const redLinear = { r: 0.9, g: 0.05, b: 0.05 };

    brush.beginStroke({
      strokeId: 1,
      preset,
      colorLinear: redLinear,
      usePigment: true,
      brushTex,
      initialSample: makeDecalSample({ u: 0.2, v: 0.2, t: 0, radiusUv: 0.03 }),
    });

    brush.updateStroke([
      makeDecalSample({ u: 0.35, v: 0.2, t: 16, dt: 1 / 60, radiusUv: 0.03 }),
    ]);

    const stampsBeforeDwell = target.decalStamps.length;
    expect(stampsBeforeDwell).toBeGreaterThan(1);

    // 300 frames at 300 Hz stationary dwell -> strictly <= 60 additional stamps
    for (let i = 0; i < 300; i++) {
      brush.tickDwell(1 / 300);
    }
    const dwellStamps = target.decalStamps.length - stampsBeforeDwell;
    expect(dwellStamps).toBeGreaterThanOrEqual(59);
    expect(dwellStamps).toBeLessThanOrEqual(60);

    const action = brush.endStroke();
    expect(action).not.toBeNull();
    expect(action!.kind).toBe('canvas2d-tiles');
    expect(action!.strokeId).toBe(1);
    expect(action!.tiles.length).toBeGreaterThan(0);

    // Every emitted stamp uses KM Pigment (blendMode = 1) and tint color (useTextureColor = false)
    for (const stamp of target.decalStamps) {
      expect(stamp.blendMode).toBe(1);
      expect(stamp.useTextureColor).toBe(false);
      expect(stamp.brushTex).toBe(brushTex);
      expect(stamp.colorLinear).toEqual(redLinear);
    }
  });

  it('full Tool 2 (Rim Stamp) stroke emits sRGB SrcOver (blendMode = 0) with useTextureColor = true', () => {
    const target = new MockWallCanvas2D(512, 512, 1.0);
    const rimTex = makeNamedTexture('circle.png');
    const preset = getDefaultPreset(2);
    preset.dripEnabled = false;

    const brush = new DecalBrush2D({ target, rng: () => 0.5 });

    brush.beginStroke({
      strokeId: 2,
      preset,
      colorLinear: { r: 1, g: 1, b: 1 },
      usePigment: false,
      brushTex: rimTex,
      initialSample: makeDecalSample({ u: 0.3, v: 0.3, t: 0, radiusUv: 0.04 }),
    });

    brush.updateStroke([
      makeDecalSample({ u: 0.45, v: 0.35, t: 20, dt: 0.02, radiusUv: 0.04 }),
    ]);

    const action = brush.endStroke();
    expect(action).not.toBeNull();
    expect(target.decalStamps.length).toBeGreaterThan(1);

    for (const stamp of target.decalStamps) {
      expect(stamp.blendMode).toBe(0);
      expect(stamp.useTextureColor).toBe(true);
      expect(stamp.brushTex).toBe(rimTex);
    }
  });

  it('0-command immunity: endStroke returns null if no stamp occurred before endStroke', () => {
    const target = new MockWallCanvas2D(512, 512, 1.0);
    const preset = getDefaultPreset(1);
    preset.spicleEnabled = false;
    preset.rampEnabled = false;

    const brush = new DecalBrush2D({ target });

    // Case 1: beginStroke with no samples, immediate endStroke
    brush.beginStroke({
      strokeId: 10,
      preset,
      colorLinear: { r: 0.2, g: 0.4, b: 0.8 },
      usePigment: true,
      brushTex: null,
    });
    expect(brush.currentCommandCount).toBe(0);
    expect(brush.endStroke()).toBeNull();
    expect(target.decalStamps.length).toBe(0);
    expect(target.captureCountsByTile.size).toBe(0);

    // Case 2: initial sample whose pressure maps to 0 opacity (Tool 1 atLow = 0.0)
    brush.beginStroke({
      strokeId: 11,
      preset,
      colorLinear: { r: 0.2, g: 0.4, b: 0.8 },
      usePigment: true,
      brushTex: null,
      initialSample: makeDecalSample({
        u: 0.5,
        v: 0.5,
        pressure: 0.0,
        pointerType: 'pen',
      }),
    });
    expect(brush.currentCommandCount).toBe(0);
    expect(brush.endStroke()).toBeNull();
    expect(target.decalStamps.length).toBe(0);
  });

  it('Hybrid Speckle sub-brush fires on Tool 0 movement & dwell intervals and stays silent when spicleEnabled = false', () => {
    const brushTex = makeNamedTexture('brush01.png');
    const speckleTex = makeNamedTexture(SPECKLE_BRUSH_TEXTURE_URL);

    // --- Enabled ---
    const targetOn = new MockWallCanvas2D(512, 512, 1.0);
    const presetOn = getDefaultPreset(0);
    presetOn.spicleEnabled = true;
    presetOn.dripEnabled = false;
    presetOn.rampEnabled = false;
    presetOn.spicleStampIntervalMs = 25;

    const brushOn = new DecalBrush2D({ target: targetOn, rng: () => 0.5 });
    brushOn.beginStroke({
      strokeId: 20,
      preset: presetOn,
      colorLinear: { r: 0.1, g: 0.7, b: 0.3 },
      usePigment: true,
      brushTex,
      speckleTex,
      initialSample: makeDecalSample({ u: 0.2, v: 0.2, t: 0, radiusUv: 0.02 }),
    });

    const initialSpeckles = targetOn.decalStamps.filter((s) => s.brushTex === speckleTex).length;
    expect(initialSpeckles).toBe(1);

    // Spatial max-gap trigger: move 0.20 UV (spacing = max(0.02, 0.02 * 2) = 0.04 -> 5 gap steps)
    brushOn.updateStroke([
      makeDecalSample({ u: 0.4, v: 0.2, t: 10, dt: 0.01, radiusUv: 0.02 }),
    ]);
    const afterMoveSpeckles = targetOn.decalStamps.filter((s) => s.brushTex === speckleTex).length;
    expect(afterMoveSpeckles).toBeGreaterThan(initialSpeckles);

    // Time-based trigger during stationary dwell (4 ticks * 16.67ms = 66.7ms >= interval)
    for (let i = 0; i < 4; i++) {
      brushOn.tickDwell(1 / 60);
    }
    const afterDwellSpeckles = targetOn.decalStamps.filter((s) => s.brushTex === speckleTex).length;
    expect(afterDwellSpeckles).toBeGreaterThan(afterMoveSpeckles);
    brushOn.endStroke();

    // --- Disabled ---
    const targetOff = new MockWallCanvas2D(512, 512, 1.0);
    const presetOff = getDefaultPreset(0);
    presetOff.spicleEnabled = false;
    presetOff.dripEnabled = false;
    presetOff.rampEnabled = false;

    const brushOff = new DecalBrush2D({ target: targetOff, rng: () => 0.5 });
    brushOff.beginStroke({
      strokeId: 21,
      preset: presetOff,
      colorLinear: { r: 0.1, g: 0.7, b: 0.3 },
      usePigment: true,
      brushTex,
      speckleTex,
      initialSample: makeDecalSample({ u: 0.2, v: 0.2, t: 0, radiusUv: 0.02 }),
    });
    brushOff.updateStroke([
      makeDecalSample({ u: 0.4, v: 0.2, t: 10, dt: 0.01, radiusUv: 0.02 }),
    ]);
    for (let i = 0; i < 4; i++) {
      brushOff.tickDwell(1 / 60);
    }
    brushOff.endStroke();

    const disabledSpeckles = targetOff.decalStamps.filter((s) => s.brushTex === speckleTex).length;
    expect(disabledSpeckles).toBe(0);
    expect(targetOff.decalStamps.length).toBeGreaterThan(0);
  });

  it('incremental TileUndoTracker captures each touched tile before pixels strictly ONCE and emits accurate TileDiff[]', () => {
    const target = new MockWallCanvas2D(512, 512, 1.0);
    // Pre-seed tile 0,0 with a recognizable pre-stroke byte pattern
    const tile00Before = target.tiles.get('0,0')!;
    tile00Before[0] = 42;
    tile00Before[1] = 84;
    tile00Before[2] = 126;
    tile00Before[3] = 200;

    const preset = getDefaultPreset(0);
    preset.spicleEnabled = false;
    preset.dripEnabled = false;
    preset.rampEnabled = false;

    const brush = new DecalBrush2D({ target, rng: () => 0.5 });
    brush.beginStroke({
      strokeId: 30,
      preset,
      colorLinear: { r: 0.8, g: 0.2, b: 0.1 },
      usePigment: true,
      brushTex: null,
      // Starts inside tile 0,0 (u=0.2, v=0.2)
      initialSample: makeDecalSample({ u: 0.2, v: 0.2, t: 0, radiusUv: 0.02 }),
    });

    // Stamp repeatedly within tile 0,0 -> tile 0,0 must still only have been captured ONCE!
    brush.updateStroke([
      makeDecalSample({ u: 0.25, v: 0.2, t: 16, dt: 1 / 60, radiusUv: 0.02 }),
      makeDecalSample({ u: 0.3, v: 0.2, t: 32, dt: 1 / 60, radiusUv: 0.02 }),
    ]);
    expect(target.decalStamps.length).toBeGreaterThan(5);
    expect(target.captureCountsByTile.get('0,0')).toBe(1);
    expect(target.captureCountsByTile.get('1,0')).toBeUndefined();

    // Cross the u = 0.5 boundary into tile 1,0 -> tile 1,0 captured strictly ONCE, tile 0,0 still ONCE!
    brush.updateStroke([
      makeDecalSample({ u: 0.7, v: 0.2, t: 48, dt: 1 / 60, radiusUv: 0.02 }),
    ]);
    expect(target.captureCountsByTile.get('0,0')).toBe(1);
    expect(target.captureCountsByTile.get('1,0')).toBe(1);

    // endStroke calls finalizeDiffs -> reads after-state once per touched tile (count becomes 2)
    const action = brush.endStroke();
    expect(action).not.toBeNull();
    expect(target.captureCountsByTile.get('0,0')).toBe(2);
    expect(target.captureCountsByTile.get('1,0')).toBe(2);

    const diff00 = action!.tiles.find((d) => d.key === '0,0');
    const diff10 = action!.tiles.find((d) => d.key === '1,0');
    expect(diff00).toBeDefined();
    expect(diff10).toBeDefined();

    // `before` of 0,0 preserved the original pre-stroke pattern (NOT an intermediate stamp!)
    expect(Array.from(diff00!.before.slice(0, 4))).toEqual([42, 84, 126, 200]);
    // `after` of 0,0 matches final painted color
    expect(diff00!.after[0]).toBe(Math.round(0.8 * 255));
    expect(diff00!.after[3]).toBeGreaterThan(0);

    // `before` of 1,0 was blank transparent (0), `after` is painted
    expect(Array.from(diff10!.before.slice(0, 4))).toEqual([0, 0, 0, 0]);
    expect(diff10!.after[0]).toBe(Math.round(0.8 * 255));
  });

  it('TileUndoTracker falls back cleanly to captureTiles when captureSpecificTiles is absent', () => {
    const base = new MockWallCanvas2D(512, 512, 1.0);
    const captureTilesSpy = vi.fn((bounds: UvBounds) => base.captureTiles(bounds));
    const fallbackTarget: TileCaptureTarget = {
      width: base.width,
      height: base.height,
      captureTiles: captureTilesSpy,
    };

    const tracker = new TileUndoTracker();
    const boundsA = computeSegmentUvBounds({ u: 0.2, v: 0.2 }, { u: 0.25, v: 0.2 }, 0.02, 1.0);
    tracker.captureBefore(fallbackTarget, boundsA);
    expect(tracker.tileCount).toBe(1);
    expect(captureTilesSpy).toHaveBeenCalledTimes(1);

    // Mutate tile 0,0 and call captureBefore again on the same tile -> should NOT re-capture!
    base.stampDecalSegment({
      p0: { u: 0.2, v: 0.2 },
      p1: { u: 0.25, v: 0.2 },
      radius: 0.02,
      opacityStart: 1,
      colorLinear: { r: 0.5, g: 0.5, b: 0.5 },
      blendMode: 1,
    });
    tracker.captureBefore(fallbackTarget, boundsA);
    expect(captureTilesSpy).toHaveBeenCalledTimes(1);

    const diffs = tracker.finalizeDiffs(fallbackTarget);
    expect(diffs).toHaveLength(1);
    expect(diffs[0].before[0]).toBe(0);
    expect(diffs[0].after[0]).toBe(128);
  });
});

// ============================================================================
// 2. Async DripRunner + Real UndoManager Integration (CRITICAL)
// ============================================================================

describe('DripRunner + UndoManager — Async Gravity Drips & Undo Integration', () => {
  it('computeEffectiveDripThresholdMs stretches delay up to dripSmallBrushMaxDelayFactor for small brushes and uses base threshold for large brushes', () => {
    const preset = {
      dripThresholdTime: 600,
      dripSmallBrushRadiusMin: 0.005,
      dripSmallBrushRadiusMax: 0.04,
      dripSmallBrushMaxDelayFactor: 2.0,
    };

    // At or below min radius -> full 2.0x stretch (1200ms)
    expect(computeEffectiveDripThresholdMs(preset, 0.001)).toBeCloseTo(1200, 6);
    expect(computeEffectiveDripThresholdMs(preset, 0.005)).toBeCloseTo(1200, 6);

    // Midpoint (0.0225) -> 1.5x (900ms)
    expect(computeEffectiveDripThresholdMs(preset, 0.0225)).toBeCloseTo(900, 6);

    // At or above max radius -> 1.0x base threshold (600ms)
    expect(computeEffectiveDripThresholdMs(preset, 0.04)).toBeCloseTo(600, 6);
    expect(computeEffectiveDripThresholdMs(preset, 0.12)).toBeCloseTo(600, 6);

    // Degenerate delay factor <= 1.0 always returns base threshold
    expect(
      computeEffectiveDripThresholdMs({ ...preset, dripSmallBrushMaxDelayFactor: 1.0 }, 0.001),
    ).toBe(600);
  });

  it('computeDripDotRadius stays 1x for progress <= 0.8 and flares smoothly to endPoolMultiplier at progress = 1.0', () => {
    const baseSize = 0.01;
    const endPoolMult = 1.5;

    expect(computeDripDotRadius(baseSize, -0.1, endPoolMult)).toBeCloseTo(baseSize, 8);
    expect(computeDripDotRadius(baseSize, 0.0, endPoolMult)).toBeCloseTo(baseSize, 8);
    expect(computeDripDotRadius(baseSize, 0.5, endPoolMult)).toBeCloseTo(baseSize, 8);
    expect(computeDripDotRadius(baseSize, 0.8, endPoolMult)).toBeCloseTo(baseSize, 8);

    // Halfway through flare (progress 0.9) -> 1.25x
    expect(computeDripDotRadius(baseSize, 0.9, endPoolMult)).toBeCloseTo(baseSize * 1.25, 8);

    // Terminal end-pool (progress 1.0 and clamped > 1.0) -> 1.5x
    expect(computeDripDotRadius(baseSize, 1.0, endPoolMult)).toBeCloseTo(baseSize * 1.5, 8);
    expect(computeDripDotRadius(baseSize, 1.4, endPoolMult)).toBeCloseTo(baseSize * 1.5, 8);
  });

  it('Dwell -> Spawn -> Post-Release Animation -> Natural Settle stamps downward onto liveDripsRT and settles into Stroke #1 Undo entry', () => {
    const target = new MockWallCanvas2D(512, 512, 1.0);
    const undoManager = new UndoManager({ canvasTarget: target });
    // Constant 0.5 rng: avoids random micro-pause (0.5 >= 0.9*dt), gives 1.0x nominal speed & 0 drift
    const dripRunner = new DripRunner({ target, undoManager, rng: () => 0.5, wallAspect: 1.0 });
    const decalBrush = new DecalBrush2D({ target, dripRunner, rng: () => 0.5 });

    const preset = getDefaultPreset(0);
    preset.spicleEnabled = false;
    preset.rampEnabled = false;
    preset.dripEnabled = true;
    preset.dripThresholdTime = 600;
    preset.dripVelocityThreshold = 0.05;
    preset.dripMinSize = 0.004;
    preset.dripMaxSize = 0.004;
    preset.dripSpeed = 0.3;
    preset.dripDistance = 0.16;
    preset.dripRandomFactor = 0.0;
    preset.dripMultiDripDelay = 10_000;
    preset.dripDriftFactor = 0.0;
    preset.dripEndPoolSizeMultiplier = 1.5;

    const stroke1Id = undoManager.allocateStrokeId();
    const blueLinear = { r: 0.05, g: 0.2, b: 0.95 };

    // Start in upper-right tile (1,1) just above the v=0.5 boundary so drip crosses into tile (1,0)!
    decalBrush.beginStroke({
      strokeId: stroke1Id,
      preset,
      colorLinear: blueLinear,
      usePigment: true,
      brushTex: null,
      initialSample: makeDecalSample({ u: 0.7, v: 0.58, t: 0, radiusUv: 0.04 }),
    });

    // Dwell for 500ms (< 600ms threshold) -> no drip yet
    for (let i = 0; i < 30; i++) {
      decalBrush.tickDwell(1 / 60);
    }
    expect(dripRunner.activeDripCount).toBe(0);
    expect(undoManager.activeDripCount).toBe(0);

    // Dwell 10 more frames (+166.7ms -> 666.7ms >= 600ms) -> drip spawns on Stroke #1
    for (let i = 0; i < 10; i++) {
      decalBrush.tickDwell(1 / 60);
    }
    expect(dripRunner.activeDripCount).toBe(1);
    expect(dripRunner.hasActiveDripsForStroke(stroke1Id)).toBe(true);
    expect(undoManager.activeDripCount).toBe(1);

    // User lifts pen while drip is still running and pushes Stroke #1 to UndoManager
    const stroke1Action = decalBrush.endStroke();
    expect(stroke1Action).not.toBeNull();
    expect(stroke1Action!.strokeId).toBe(stroke1Id);
    expect(stroke1Action!.dripJobId).toBe(stroke1Id);
    expect(stroke1Action!.tiles.some((t) => t.key === '1,1')).toBe(true);
    expect(stroke1Action!.tiles.some((t) => t.key === '1,0')).toBe(false);
    expect(target.isTileZero('1,0')).toBe(true);

    undoManager.push(stroke1Action!);

    // Animate post-release across frames until drip naturally finishes
    const tickMinVs: number[] = [];
    let safetyFrames = 0;
    while (dripRunner.hasActiveDrips() && safetyFrames < 200) {
      const beforeLen = target.liveDripDots.length;
      dripRunner.tick(1 / 60);
      safetyFrames++;
      const frameDots = target.liveDripDots.slice(beforeLen);
      if (frameDots.length > 0) {
        tickMinVs.push(Math.min(...frameDots.map((d) => d.p0.v)));
      }
    }

    expect(safetyFrames).toBeGreaterThan(2);
    expect(safetyFrames).toBeLessThan(200);
    expect(dripRunner.activeDripCount).toBe(0);
    expect(undoManager.activeDripCount).toBe(0);

    // Verify downward gravity motion: v strictly decreases across ticks and from start to end
    expect(target.liveDripDots.length).toBeGreaterThan(5);
    for (let i = 1; i < tickMinVs.length; i++) {
      expect(tickMinVs[i]).toBeLessThan(tickMinVs[i - 1]);
    }
    // Every consecutive non-terminal dot moves downward (v strictly decreasing)
    for (let i = 1; i < target.liveDripDots.length - 1; i++) {
      expect(target.liveDripDots[i].p0.v).toBeLessThan(target.liveDripDots[i - 1].p0.v);
    }
    const firstDot = target.liveDripDots[0];
    const lastDot = target.liveDripDots[target.liveDripDots.length - 1];
    expect(lastDot.p0.v).toBeLessThan(0.5); // Crossed from tile (1,1) down into tile (1,0)
    // Terminal end-pool flared to 1.5x baseSize
    expect(lastDot.radius).toBeCloseTo(firstDot.radius * 1.5, 6);

    // Settled permanently onto wallRT via stampDripPointToWall and liveDripsRT cleared
    expect(target.wallDripPoints.length).toBe(target.liveDripDots.length);
    expect(target.clearLiveDripsCount).toBeGreaterThanOrEqual(1);
    expect(target.currentLiveDripOverlay.length).toBe(0);

    // Stroke #1's UndoAction now contains BOTH original tile (1,1) and settled lower drip tile (1,0)!
    expect(stroke1Action!.tiles.some((t) => t.key === '1,1')).toBe(true);
    expect(stroke1Action!.tiles.some((t) => t.key === '1,0')).toBe(true);
    expect(target.isTileZero('1,0')).toBe(false);

    // Single Undo restores BOTH the stroke tile AND the settled drip tile back to clean canvas
    expect(undoManager.undo()).toBe(true);
    expect(target.isTileZero('1,1')).toBe(true);
    expect(target.isTileZero('1,0')).toBe(true);

    // Single Redo restores BOTH the stroke AND the settled drip!
    expect(undoManager.redo()).toBe(true);
    expect(target.isTileZero('1,1')).toBe(false);
    expect(target.isTileZero('1,0')).toBe(false);
  });

  it('Undo WHILE drip is still running immediately cancels drip, clears liveDripsRT, skips wall bake, and restores Stroke #1 before tiles', () => {
    const target = new MockWallCanvas2D(512, 512, 1.0);
    const undoManager = new UndoManager({ canvasTarget: target });
    const dripRunner = new DripRunner({ target, undoManager, rng: () => 0.5, wallAspect: 1.0 });
    const decalBrush = new DecalBrush2D({ target, dripRunner, rng: () => 0.5 });

    const preset = getDefaultPreset(0);
    preset.spicleEnabled = false;
    preset.rampEnabled = false;
    preset.dripThresholdTime = 300;
    preset.dripSpeed = 0.08;
    preset.dripDistance = 0.3;
    preset.dripRandomFactor = 0.0;
    preset.dripMultiDripDelay = 10_000;

    const stroke1Id = undoManager.allocateStrokeId();
    decalBrush.beginStroke({
      strokeId: stroke1Id,
      preset,
      colorLinear: { r: 0.9, g: 0.1, b: 0.2 },
      usePigment: true,
      brushTex: null,
      initialSample: makeDecalSample({ u: 0.3, v: 0.8, t: 0, radiusUv: 0.04 }),
    });

    // Dwell past 300ms to spawn drip
    for (let i = 0; i < 20; i++) {
      decalBrush.tickDwell(1 / 60);
    }
    expect(dripRunner.activeDripCount).toBe(1);

    const action = decalBrush.endStroke()!;
    undoManager.push(action);

    // Advance 3 frames so drip is visibly animating on liveDripsRT
    for (let i = 0; i < 3; i++) {
      dripRunner.tick(1 / 60);
    }
    expect(dripRunner.activeDripCount).toBe(1);
    expect(undoManager.activeDripCount).toBe(1);
    expect(target.liveDripDots.length).toBeGreaterThan(0);
    expect(target.wallDripPoints.length).toBe(0);
    expect(target.isTileZero('0,1')).toBe(false);

    const clearsBeforeUndo = target.clearLiveDripsCount;

    // Trigger Undo while drip is actively running!
    expect(undoManager.undo()).toBe(true);

    expect(dripRunner.activeDripCount).toBe(0);
    expect(dripRunner.hasActiveDripsForStroke(stroke1Id)).toBe(false);
    expect(undoManager.activeDripCount).toBe(0);
    expect(target.clearLiveDripsCount).toBe(clearsBeforeUndo + 1);
    expect(target.currentLiveDripOverlay.length).toBe(0);
    expect(target.wallDripPoints.length).toBe(0);
    // Stroke #1's before tile (0,1) restored to clean canvas
    expect(target.isTileZero('0,1')).toBe(true);

    // Further ticks emit zero ghost dots
    const dotCountAfterUndo = target.liveDripDots.length;
    dripRunner.tick(1 / 60);
    dripRunner.tick(1 / 60);
    expect(target.liveDripDots.length).toBe(dotCountAfterUndo);
    expect(target.wallDripPoints.length).toBe(0);
  });

  it('Concurrent Stroke #2 while Stroke #1 drip is running: cancelStroke(stroke1Id) clears liveDripsRT and replays ONLY Stroke #2 dots', () => {
    const target = new MockWallCanvas2D(512, 512, 1.0);
    const undoManager = new UndoManager({ canvasTarget: target });
    const dripRunner = new DripRunner({ target, undoManager, rng: () => 0.5, wallAspect: 1.0 });

    const preset = getDefaultPreset(0);
    preset.dripMinSize = 0.005;
    preset.dripMaxSize = 0.005;
    preset.dripSpeed = 0.1;
    preset.dripDistance = 0.25;
    preset.dripRandomFactor = 0.0;
    preset.dripDriftFactor = 0.0;

    const stroke1Id = undoManager.allocateStrokeId();
    const stroke2Id = undoManager.allocateStrokeId();
    const color1 = { r: 1, g: 0, b: 0 };
    const color2 = { r: 0, g: 0.8, b: 1 };

    // Spawn Stroke #1 drip at u = 0.25 and animate 4 frames
    dripRunner.spawnDripForStroke(stroke1Id, 0.25, 0.85, 0.03, color1, 0.9, true, preset);
    for (let i = 0; i < 4; i++) {
      dripRunner.tick(1 / 60);
    }
    expect(dripRunner.hasActiveDripsForStroke(stroke1Id)).toBe(true);
    expect(dripRunner.getStrokePoints(stroke1Id).length).toBeGreaterThan(0);

    // Spawn Stroke #2 drip at u = 0.75 while Stroke #1 is still running, animate 4 more frames
    dripRunner.spawnDripForStroke(stroke2Id, 0.75, 0.8, 0.03, color2, 0.85, true, preset);
    for (let i = 0; i < 4; i++) {
      dripRunner.tick(1 / 60);
    }

    expect(dripRunner.activeDripCount).toBe(2);
    expect(dripRunner.hasActiveDripsForStroke(stroke1Id)).toBe(true);
    expect(dripRunner.hasActiveDripsForStroke(stroke2Id)).toBe(true);

    const stroke2RecordedPoints = dripRunner.getStrokePoints(stroke2Id);
    expect(stroke2RecordedPoints.length).toBeGreaterThan(0);

    const clearsBeforeCancel = target.clearLiveDripsCount;
    const totalDotsBeforeCancel = target.liveDripDots.length;

    // Cancel ONLY Stroke #1
    dripRunner.cancelStroke(stroke1Id);

    expect(dripRunner.hasActiveDripsForStroke(stroke1Id)).toBe(false);
    expect(dripRunner.hasActiveDripsForStroke(stroke2Id)).toBe(true);
    expect(dripRunner.activeDripCount).toBe(1);

    // liveDripsRT was cleared once and ONLY Stroke #2's recorded points were replayed
    expect(target.clearLiveDripsCount).toBe(clearsBeforeCancel + 1);

    const replayedDots = target.liveDripDots.slice(totalDotsBeforeCancel);
    expect(replayedDots).toHaveLength(stroke2RecordedPoints.length);
    expect(target.currentLiveDripOverlay).toHaveLength(stroke2RecordedPoints.length);

    for (let i = 0; i < stroke2RecordedPoints.length; i++) {
      const expected = stroke2RecordedPoints[i];
      const actual = replayedDots[i];
      expect(actual.p0.u).toBeCloseTo(expected.u, 8);
      expect(actual.p0.v).toBeCloseTo(expected.v, 8);
      expect(actual.radius).toBeCloseTo(expected.radius, 8);
      expect(actual.opacity).toBeCloseTo(expected.opacity, 8);
      expect(actual.colorLinear).toEqual(color2);
    }

    // Stroke #2 continues to completion and settles cleanly onto wallRT
    let frames = 0;
    while (dripRunner.hasActiveDrips() && frames < 300) {
      dripRunner.tick(1 / 60);
      frames++;
    }
    expect(dripRunner.activeDripCount).toBe(0);
    expect(target.wallDripPoints.length).toBeGreaterThan(0);
    for (const baked of target.wallDripPoints) {
      expect(baked.colorLinear).toEqual(color2);
    }
  });

  it('buffers drip diffs in earlySettledDiffs when a short drip finishes before its parent stroke is pushed to UndoManager', () => {
    const target = new MockWallCanvas2D(512, 512, 1.0);
    const undoManager = new UndoManager({ canvasTarget: target });
    const dripRunner = new DripRunner({ target, undoManager, rng: () => 0.5, wallAspect: 1.0 });

    const preset = getDefaultPreset(0);
    preset.dripMinSize = 0.005;
    preset.dripMaxSize = 0.005;
    preset.dripSpeed = 2.0;
    preset.dripDistance = 0.02;
    preset.dripRandomFactor = 0.0;

    const strokeId = undoManager.allocateStrokeId();
    // Spawn drip WITHOUT pushing stroke to UndoManager yet
    dripRunner.spawnDripForStroke(strokeId, 0.25, 0.25, 0.01, { r: 0.4, g: 0.6, b: 0.8 }, 0.9, true, preset);

    for (let i = 0; i < 10 && dripRunner.hasActiveDrips(); i++) {
      dripRunner.tick(1 / 60);
    }
    expect(dripRunner.activeDripCount).toBe(0);

    // Diffs were stored in earlySettledDiffs and drained once via consumeEarlySettledDiffs
    const early = dripRunner.consumeEarlySettledDiffs(strokeId);
    expect(early.length).toBeGreaterThan(0);
    expect(early.some((d) => d.key === '0,0')).toBe(true);
    expect(dripRunner.consumeEarlySettledDiffs(strokeId)).toEqual([]);
  });
});

// ============================================================================
// 3. MarkerBrush2D (Continuous Chisel Marker + Copic Self-Crossing)
// ============================================================================

describe('MarkerBrush2D — Continuous Chisel Marker & Copic Self-Crossing', () => {
  it('shouldTriggerDryCommit returns false below 4.0 * R, true at/above 4.0 * R, and false for non-positive inputs', () => {
    const R = 0.025;
    expect(shouldTriggerDryCommit(0, R)).toBe(false);
    expect(shouldTriggerDryCommit(2.0 * R, R)).toBe(false);
    expect(shouldTriggerDryCommit(3.999 * R, R)).toBe(false);
    expect(shouldTriggerDryCommit(4.0 * R, R)).toBe(true);
    expect(shouldTriggerDryCommit(5.5 * R, R)).toBe(true);

    // Custom multiple
    expect(shouldTriggerDryCommit(2.4 * R, R, 2.5)).toBe(false);
    expect(shouldTriggerDryCommit(2.5 * R, R, 2.5)).toBe(true);

    // Non-positive guards
    expect(shouldTriggerDryCommit(1.0, 0)).toBe(false);
    expect(shouldTriggerDryCommit(1.0, -0.02)).toBe(false);
    expect(shouldTriggerDryCommit(1.0, R, 0)).toBe(false);
  });

  it('stationary squeeze-harder rule suppresses stamps at same/lower/tiny opacity and stamps immediately when opacity increases by > 0.002', () => {
    const target = new MockWallCanvas2D(512, 512, 1.0);
    const marker = new MarkerBrush2D(target);
    const preset = getDefaultPreset(3); // Tool 3: Marker (pressureConfig maps pressure 0..1 -> opacity 0..1)
    const markerTex = makeNamedTexture('marker.png');

    marker.beginStroke({
      strokeId: 100,
      preset,
      colorLinear: { r: 0.1, g: 0.5, b: 0.9 },
      usePigment: true,
      brushTex: markerTex,
      initialSample: makeMarkerSample({ u: 0.25, v: 0.25, t: 0, pressure: 0.4, radiusUv: 0.02 }),
    });

    expect(target.markerSessionBeginCount).toBe(1);
    expect(target.markerMaskStamps).toHaveLength(1);
    expect(target.markerMaskMaxByTile.get('0,0')).toBeCloseTo(0.4, 6);

    // Repeated stationary samples at same opacity, lower opacity, and +0.001 (<= 0.002) -> NO new stamp
    marker.updateStroke([
      makeMarkerSample({ u: 0.25, v: 0.25, t: 16, pressure: 0.4, radiusUv: 0.02 }),
      makeMarkerSample({ u: 0.25, v: 0.25, t: 32, pressure: 0.4, radiusUv: 0.02 }),
      makeMarkerSample({ u: 0.25, v: 0.25, t: 48, pressure: 0.2, radiusUv: 0.02 }),
      makeMarkerSample({ u: 0.25, v: 0.25, t: 64, pressure: 0.4015, radiusUv: 0.02 }),
    ]);
    expect(target.markerMaskStamps).toHaveLength(1);
    expect(target.markerMaskMaxByTile.get('0,0')).toBeCloseTo(0.4, 6);

    // Squeeze harder by > 0.002 (0.4 -> 0.403, then -> 0.85) -> stamps immediately with MaxEquation mask!
    marker.updateStroke([
      makeMarkerSample({ u: 0.25, v: 0.25, t: 80, pressure: 0.403, radiusUv: 0.02 }),
    ]);
    expect(target.markerMaskStamps).toHaveLength(2);
    expect(target.markerMaskStamps[1].opacityStart).toBeCloseTo(0.403, 6);
    expect(target.markerMaskStamps[1].opacityEnd).toBeCloseTo(0.403, 6);
    expect(target.markerMaskMaxByTile.get('0,0')).toBeCloseTo(0.403, 6);

    marker.updateStroke([
      makeMarkerSample({ u: 0.25, v: 0.25, t: 96, pressure: 0.85, radiusUv: 0.02 }),
    ]);
    expect(target.markerMaskStamps).toHaveLength(3);
    expect(target.markerMaskMaxByTile.get('0,0')).toBeCloseTo(0.85, 6);

    const action = marker.endStroke();
    expect(action).not.toBeNull();
    expect(action!.kind).toBe('canvas2d-tiles');
  });

  it('moving past 4.0 * R triggers commitMarkerDryZone with wetRadius = 2.0 * radiusUv, and endStroke finalizes into wallRT, clears mask, and returns a single Canvas2DTilesAction', () => {
    const target = new MockWallCanvas2D(512, 512, 1.0);
    const marker = new MarkerBrush2D(target);
    const preset = getDefaultPreset(3);
    const markerTex = makeNamedTexture('marker.png');
    const inkColor = { r: 0.85, g: 0.15, b: 0.55 };
    const radiusUv = 0.02; // 4.0 * R = 0.08, wetRadius = 2.0 * R = 0.04

    marker.beginStroke({
      strokeId: 101,
      preset,
      colorLinear: inkColor,
      usePigment: true,
      brushTex: markerTex,
      initialSample: makeMarkerSample({ u: 0.2, v: 0.5, t: 0, pressure: 0.7, radiusUv }),
    });

    // Move 0.06 UV (< 4.0 * 0.02 = 0.08) -> no DryCommit yet
    marker.updateStroke([
      makeMarkerSample({ u: 0.26, v: 0.5, t: 16, pressure: 0.7, radiusUv }),
    ]);
    expect(target.markerDryCommits).toHaveLength(0);
    expect(marker.currentDryCommitCount).toBe(0);

    // Move another 0.04 UV (total 0.10 >= 0.08) -> triggers DryCommit #1 with exact wetRadius = 2R
    marker.updateStroke([
      makeMarkerSample({ u: 0.3, v: 0.5, t: 32, pressure: 0.7, radiusUv }),
    ]);
    expect(target.markerDryCommits).toHaveLength(1);
    expect(marker.currentDryCommitCount).toBe(1);
    expect(target.markerDryCommits[0].wetRadius).toBeCloseTo(2.0 * radiusUv, 8);
    expect(target.markerDryCommits[0].wetCenter.v).toBeCloseTo(0.5, 6);
    expect(target.markerDryCommits[0].wetCenter.u).toBeGreaterThanOrEqual(0.279);
    expect(target.markerDryCommits[0].wetCenter.u).toBeLessThanOrEqual(0.301);
    expect(target.markerDryCommits[0].colorLinear).toEqual(inkColor);
    expect(target.markerDryCommits[0].usePigment).toBe(true);

    // Move another 0.10 UV -> triggers DryCommit #2
    marker.updateStroke([
      makeMarkerSample({ u: 0.4, v: 0.5, t: 48, pressure: 0.7, radiusUv }),
    ]);
    expect(target.markerDryCommits).toHaveLength(2);
    expect(target.markerDryCommits[1].wetRadius).toBeCloseTo(2.0 * radiusUv, 8);

    // Finalize stroke -> composites into wallRT, clears marker mask, returns single atomic Canvas2DTilesAction
    const clearsBeforeEnd = target.markerMaskClearedCount;
    const action = marker.endStroke();

    expect(action).not.toBeNull();
    expect(action!.kind).toBe('canvas2d-tiles');
    expect(action!.strokeId).toBe(101);
    expect(action!.tiles.length).toBeGreaterThan(0);
    expect(target.markerStrokeComposites).toHaveLength(1);
    expect(target.markerStrokeComposites[0].colorLinear).toEqual(inkColor);
    expect(target.markerStrokeComposites[0].usePigment).toBe(true);
    expect(target.markerMaskClearedCount).toBe(clearsBeforeEnd + 1);
    expect(target.markerMaskMaxByTile.size).toBe(0);
    expect(marker.isActive).toBe(false);
  });

  it('barrel twist (radians) propagates to stampMarkerMaskSegment angle when nozzleRollEnabled is true and zeroes when false', () => {
    const target = new MockWallCanvas2D(512, 512, 1.0);
    const marker = new MarkerBrush2D(target);
    const presetRollOn = getDefaultPreset(3);
    presetRollOn.nozzleRollEnabled = true;

    const twist1 = Math.PI / 4;
    const twist2 = (2 * Math.PI) / 3;

    marker.beginStroke({
      strokeId: 102,
      preset: presetRollOn,
      colorLinear: { r: 0.2, g: 0.2, b: 0.2 },
      usePigment: true,
      brushTex: null,
      initialSample: makeMarkerSample({ u: 0.2, v: 0.5, t: 0, pressure: 0.8, angle: twist1 }),
    });
    marker.updateStroke([
      makeMarkerSample({ u: 0.25, v: 0.5, t: 16, pressure: 0.8, angle: twist2 }),
    ]);

    expect(target.markerMaskStamps[0].angle).toBeCloseTo(twist1, 8);
    expect(target.markerMaskStamps[target.markerMaskStamps.length - 1].angle).toBeCloseTo(twist2, 8);

    const action = marker.endStroke();
    expect(action?.samples?.[0].twist).toBeCloseTo(twist1, 8);
    expect(action?.samples?.[1].twist).toBeCloseTo(twist2, 8);

    // When nozzleRollEnabled = false, stamped angle is locked to 0
    const targetOff = new MockWallCanvas2D(512, 512, 1.0);
    const markerOff = new MarkerBrush2D(targetOff);
    const presetRollOff = getDefaultPreset(3);
    presetRollOff.nozzleRollEnabled = false;

    markerOff.beginStroke({
      strokeId: 103,
      preset: presetRollOff,
      colorLinear: { r: 0.2, g: 0.2, b: 0.2 },
      usePigment: true,
      brushTex: null,
      initialSample: makeMarkerSample({ u: 0.2, v: 0.5, t: 0, pressure: 0.8, angle: twist1 }),
    });
    markerOff.updateStroke([
      makeMarkerSample({ u: 0.25, v: 0.5, t: 16, pressure: 0.8, angle: twist2 }),
    ]);
    for (const stamp of targetOff.markerMaskStamps) {
      expect(stamp.angle).toBe(0);
    }
    markerOff.endStroke();
  });

  it('0-command immunity and cancelStroke clear the marker mask without producing an Undo action', () => {
    const target = new MockWallCanvas2D(512, 512, 1.0);
    const marker = new MarkerBrush2D(target);
    const preset = getDefaultPreset(3);

    // 0-command stroke
    marker.beginStroke({
      strokeId: 104,
      preset,
      colorLinear: { r: 0, g: 0, b: 0 },
      usePigment: true,
      brushTex: null,
    });
    expect(marker.endStroke()).toBeNull();
    expect(target.markerMaskClearedCount).toBe(1);
    expect(target.markerStrokeComposites).toHaveLength(0);

    // Mid-stroke cancel clears mask and resets active state
    marker.beginStroke({
      strokeId: 105,
      preset,
      colorLinear: { r: 0, g: 0, b: 0 },
      usePigment: true,
      brushTex: null,
      initialSample: makeMarkerSample({ u: 0.3, v: 0.3, pressure: 0.8 }),
    });
    expect(marker.isActive).toBe(true);
    marker.cancelStroke();
    expect(marker.isActive).toBe(false);
    expect(target.markerMaskClearedCount).toBe(2);
    expect(marker.endStroke()).toBeNull();
  });
});

// ============================================================================
// 4. EraserTool & EyedropperTool
// ============================================================================

describe('EraserTool & EyedropperTool', () => {
  it('EraserTool stamps strictly with blendMode = 2, brush10.png texture, useTextureColor = false, and returns an Undoable Canvas2DTilesAction', () => {
    const target = new MockWallCanvas2D(512, 512, 1.0);
    const undoManager = new UndoManager({ canvasTarget: target });

    // Seed tile 0,0 with existing paint so erasing creates a measurable diff
    const seed = target.tiles.get('0,0')!;
    seed[0] = 200;
    seed[1] = 100;
    seed[2] = 50;
    seed[3] = 255;

    const eraserTex = makeNamedTexture(ERASER_BRUSH_TEXTURE_URL);
    const eraser = new EraserTool(target);

    const strokeId = undoManager.allocateStrokeId();
    eraser.beginStroke({
      strokeId,
      eraserTex,
      initialSample: makeEraserSample({ u: 0.2, v: 0.2, t: 0, radiusUv: 0.03 }),
    });

    eraser.updateStroke([
      makeEraserSample({ u: 0.35, v: 0.25, t: 16, radiusUv: 0.03 }),
      // Stationary sample still erases cleanly
      makeEraserSample({ u: 0.35, v: 0.25, t: 32, radiusUv: 0.03 }),
    ]);

    const action = eraser.endStroke();
    expect(action).not.toBeNull();
    expect(action!.kind).toBe('canvas2d-tiles');
    expect(action!.strokeId).toBe(strokeId);
    if (action!.kind === 'canvas2d-tiles') {
      expect(action!.tiles.length).toBeGreaterThan(0);
    }

    expect(target.decalStamps.length).toBeGreaterThan(2);
    for (const stamp of target.decalStamps) {
      expect(stamp.blendMode).toBe(2);
      expect(stamp.useTextureColor).toBe(false);
      expect(stamp.brushTex).toBe(eraserTex);
      expect(stamp.angle).toBe(0);
    }

    // Undo restores the original painted pixels, Redo re-erases alpha to 0
    undoManager.push(action!);
    expect(target.getTileHeadBytes('0,0')[3]).toBe(0);

    expect(undoManager.undo()).toBe(true);
    expect(target.getTileHeadBytes('0,0')).toEqual([200, 100, 50, 255]);

    expect(undoManager.redo()).toBe(true);
    expect(target.getTileHeadBytes('0,0')[3]).toBe(0);
  });

  it('EraserTool clamps pen pressure opacity to >= 0.15, uses 1.0 for mouse, and preserves 0-command immunity', () => {
    const target = new MockWallCanvas2D(512, 512, 1.0);
    const eraser = new EraserTool(target);

    // 0-command immunity
    eraser.beginStroke({ strokeId: 200, eraserTex: null });
    expect(eraser.endStroke()).toBeNull();

    // Pen pressure floor = 0.15
    eraser.beginStroke({
      strokeId: 201,
      eraserTex: null,
      initialSample: makeEraserSample({ pointerType: 'pen', pressure: 0.02 }),
    });
    expect(target.decalStamps[0].opacityStart).toBeCloseTo(0.15, 6);

    eraser.updateStroke([
      makeEraserSample({ u: 0.25, v: 0.25, pointerType: 'pen', pressure: 0.72 }),
    ]);
    expect(target.decalStamps[1].opacityStart).toBeCloseTo(0.72, 6);
    eraser.endStroke();
  });

  it('compositeSampleOverBackground blends straight-alpha paint over background hex and falls back to background / #ffffff when a < 0.01', () => {
    // Transparent paint (a < 0.01) falls back to normalized background hex
    expect(compositeSampleOverBackground({ r: 1, g: 0, b: 0, a: 0.0 }, '#224466')).toBe('#224466');
    expect(compositeSampleOverBackground({ r: 1, g: 0, b: 0, a: 0.009 }, '#AbC')).toBe('#aabbcc');

    // Transparent paint with missing/invalid background falls back to #ffffff
    expect(compositeSampleOverBackground({ r: 1, g: 0, b: 0, a: 0.0 }, null)).toBe('#ffffff');
    expect(compositeSampleOverBackground({ r: 1, g: 0, b: 0, a: 0.005 }, undefined)).toBe('#ffffff');
    expect(compositeSampleOverBackground({ r: 1, g: 0, b: 0, a: 0.0 }, 'not-a-hex')).toBe('#ffffff');

    // Fully opaque paint (a >= 0.999) ignores background
    const pureRedHex = linearRgbToHex({ r: 1, g: 0, b: 0 });
    expect(compositeSampleOverBackground({ r: 1, g: 0, b: 0, a: 1.0 }, '#000000')).toBe(pureRedHex);
    expect(compositeSampleOverBackground({ r: 1, g: 0, b: 0, a: 0.9995 }, '#00ff00')).toBe(
      pureRedHex,
    );

    // Semi-transparent straight-alpha paint (a = 0.5) blends in linear space over background
    const bgHex = '#204080';
    const bgLin = hexToLinearRgb(bgHex);
    const paint: RgbaColor = { r: 0.8, g: 0.2, b: 0.1, a: 0.5 };
    const expectedHex = linearRgbToHex({
      r: paint.r * 0.5 + bgLin.r * 0.5,
      g: paint.g * 0.5 + bgLin.g * 0.5,
      b: paint.b * 0.5 + bgLin.b * 0.5,
    });
    expect(compositeSampleOverBackground(paint, bgHex)).toBe(expectedHex);
  });

  it('EyedropperTool.sampleHover throttles at 20 Hz (50ms) while sampleCommit bypasses the throttle immediately', () => {
    expect(DEFAULT_EYEDROPPER_HOVER_INTERVAL_MS).toBe(50);

    let currentPixel: RgbaColor = { r: 1, g: 0, b: 0, a: 1 };
    const samplePixelSpy = vi.fn((_u: number, _v: number) => currentPixel);
    const bgSpy = vi.fn((_u: number, _v: number) => '#112233');

    const sampleTarget: EyedropperSampleTarget = {
      samplePixel: samplePixelSpy,
      getBackgroundColorHex: bgSpy,
    };

    const eyedropper = new EyedropperTool(sampleTarget);

    // t = 1000ms -> first hover sample succeeds
    const h1 = eyedropper.sampleHover(0.5, 0.5, 1000);
    expect(h1).toBe('#ff0000');
    expect(eyedropper.lastSampledHex).toBe('#ff0000');
    expect(samplePixelSpy).toHaveBeenCalledTimes(1);

    // Within 50ms window (1010ms, 1049ms) -> throttled (returns null, zero GPU readback)
    currentPixel = { r: 0, g: 1, b: 0, a: 1 };
    expect(eyedropper.sampleHover(0.6, 0.5, 1010)).toBeNull();
    expect(eyedropper.sampleHover(0.6, 0.5, 1049)).toBeNull();
    expect(samplePixelSpy).toHaveBeenCalledTimes(1);

    // sampleCommit bypasses the 50ms throttle immediately (at t = 1020ms equivalent) and clamps UV
    const committed = eyedropper.sampleCommit(1.5, -0.2);
    expect(committed).toBe('#00ff00');
    expect(eyedropper.lastSampledHex).toBe('#00ff00');
    expect(samplePixelSpy).toHaveBeenCalledTimes(2);
    expect(samplePixelSpy).toHaveBeenLastCalledWith(1, 0);

    // t = 1050ms (exact 50ms boundary from 1000ms) -> hover sample fires again
    currentPixel = { r: 0, g: 0, b: 0, a: 0 }; // Transparent -> falls back to bg '#112233'
    const h2 = eyedropper.sampleHover(0.2, 0.3, 1050);
    expect(h2).toBe('#112233');
    expect(samplePixelSpy).toHaveBeenCalledTimes(3);

    // resetThrottle allows immediate hover sampling
    eyedropper.resetThrottle();
    currentPixel = { r: 0, g: 0, b: 1, a: 1 };
    expect(eyedropper.sampleHover(0.2, 0.3, 1055)).toBe('#0000ff');
    expect(samplePixelSpy).toHaveBeenCalledTimes(4);
  });
});

import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/svelte';
import { tick } from 'svelte';
import { OneEuroAngleFilter, OneEuroFilter, wrapAngleRad } from '../src/engine/hand/OneEuroFilter';
import {
  cloneDefaultHandCalibration,
  computeFingerOpenness,
  computeHandRollRad,
  computePalmCenter,
  computePalmScale,
  evaluateHandDistance01,
  HandGestureStateMachine,
  mapCameraPointToCanvas,
  type NormalizedLandmarkLike,
} from '../src/engine/hand/handGeometry';
import { InputNormalizer } from '../src/engine/InputNormalizer';
import { UndoManager, type Canvas2DUndoTarget } from '../src/engine/UndoManager';
import {
  DecalBrush2D,
  type DecalBrushSample,
  type Wall2DBrushTarget,
} from '../src/engine/wall2d/DecalBrush2D';
import {
  computeSegmentUvBounds,
  computeTouchedTileIndices,
  TILE_SIZE,
  type DecalStampParams,
  type TileCoord,
  type TileSnapshot,
  type UvBounds,
} from '../src/engine/wall2d/WallCanvas2D';
import { hexToLinearRgb } from '../src/engine/colorMath';
import { getDefaultPreset } from '../src/state/brushPresets';
import { createStudioState } from '../src/state/studioState.svelte';
import type { HandCalibration } from '../src/types/studio';
import type { HandTrackingFrame } from '../src/engine/hand/HandTracker';
import { PaintStudioEngine } from '../src/engine/PaintStudioEngine';
import { HandUiInteractor } from '../src/ui/handUiInteractor';
import HandTrackingPanel from '../src/ui/HandTrackingPanel.svelte';

// ============================================================================
// Deterministic Helpers
// ============================================================================

/**
 * Builds a synthetic 21-landmark MediaPipe hand with configurable palm center,
 * uniform scale, fingertip extension ratio (openness), and roll angle.
 */
function makeSyntheticHandLandmarks(opts: {
  cx?: number;
  cy?: number;
  scale?: number;
  tipRatio?: number;
  rollRad?: number;
} = {}): NormalizedLandmarkLike[] {
  const cx = opts.cx ?? 0.5;
  const cy = opts.cy ?? 0.5;
  const scale = opts.scale ?? 0.2;
  const tipRatio = opts.tipRatio ?? 2.0; // > 1.75 open, < 1.50 fist
  const roll = opts.rollRad ?? 0;

  const cos = Math.cos(roll);
  const sin = Math.sin(roll);
  const rot = (dx: number, dy: number): NormalizedLandmarkLike => ({
    x: cx + (dx * cos - dy * sin) * scale,
    y: cy + (dx * sin + dy * cos) * scale,
    z: 0,
  });

  // Start with 21 neutral points
  const lm: NormalizedLandmarkLike[] = Array.from({ length: 21 }, () => ({ x: cx, y: cy, z: 0 }));

  // Rigid palm: wrist at (0, +0.6), MCPs along y = -0.4 spanning x in [-0.3, +0.3]
  const wrist = { dx: 0, dy: 0.6 };
  const mcps: Record<number, { dx: number; dy: number }> = {
    5: { dx: -0.3, dy: -0.4 },
    9: { dx: 0.0, dy: -0.4 },
    13: { dx: 0.15, dy: -0.4 },
    17: { dx: 0.3, dy: -0.4 },
  };

  lm[0] = rot(wrist.dx, wrist.dy);
  for (const [idxStr, pos] of Object.entries(mcps)) {
    lm[Number(idxStr)] = rot(pos.dx, pos.dy);
  }

  // Place each fingertip along the ray from wrist through its corresponding MCP at distance = tipRatio * |mcp - wrist|
  const fingerPairs: Array<[number, number]> = [
    [5, 8],
    [9, 12],
    [13, 16],
    [17, 20],
  ];
  for (const [mcpIdx, tipIdx] of fingerPairs) {
    const mcp = mcps[mcpIdx];
    const vx = mcp.dx - wrist.dx;
    const vy = mcp.dy - wrist.dy;
    lm[tipIdx] = rot(wrist.dx + vx * tipRatio, wrist.dy + vy * tipRatio);
  }

  return lm;
}

/**
 * Minimal deterministic in-memory 2D wall canvas target for Undo & Painting Spec verification.
 * Uses real 256x256 RGBA tile buffers with zero WebGL dependencies.
 */
class MiniWallCanvasTarget implements Wall2DBrushTarget, Canvas2DUndoTarget {
  readonly width: number;
  readonly height: number;
  readonly wallAspect: number;
  readonly pixels: Uint8Array;
  stampCount = 0;

  constructor(width = 512, height = 512) {
    this.width = width;
    this.height = height;
    this.wallAspect = width / height;
    this.pixels = new Uint8Array(width * height * 4);
  }

  getTouchedTiles(bounds: UvBounds): TileCoord[] {
    return computeTouchedTileIndices(bounds, this.width, this.height, TILE_SIZE);
  }

  captureTile(tile: TileCoord): TileSnapshot {
    const buf = new Uint8Array(tile.width * tile.height * 4);
    for (let row = 0; row < tile.height; row++) {
      const srcOffset = ((tile.y + row) * this.width + tile.x) * 4;
      const dstOffset = row * tile.width * 4;
      buf.set(this.pixels.subarray(srcOffset, srcOffset + tile.width * 4), dstOffset);
    }
    return { ...tile, pixels: buf };
  }

  captureTiles(uvBounds: UvBounds): TileSnapshot[] {
    return this.getTouchedTiles(uvBounds).map((t) => this.captureTile(t));
  }

  captureSpecificTiles(coords: readonly TileCoord[]): TileSnapshot[] {
    return coords.map((t) => this.captureTile(t));
  }

  restoreTiles(tiles: readonly TileSnapshot[]): void {
    for (const tile of tiles) {
      for (let row = 0; row < tile.height; row++) {
        const dstOffset = ((tile.y + row) * this.width + tile.x) * 4;
        const srcOffset = row * tile.width * 4;
        this.pixels.set(tile.pixels.subarray(srcOffset, srcOffset + tile.width * 4), dstOffset);
      }
    }
  }

  stampDecalSegment(params: DecalStampParams): UvBounds {
    this.stampCount += 1;
    const u = (params.p0.u + params.p1.u) * 0.5;
    const v = (params.p0.v + params.p1.v) * 0.5;
    const px = Math.max(0, Math.min(this.width - 1, Math.round(u * (this.width - 1))));
    const py = Math.max(0, Math.min(this.height - 1, Math.round(v * (this.height - 1))));
    const idx = (py * this.width + px) * 4;
    this.pixels[idx] = Math.round(Math.min(1, params.colorLinear.r) * 255);
    this.pixels[idx + 1] = Math.round(Math.min(1, params.colorLinear.g) * 255);
    this.pixels[idx + 2] = Math.round(Math.min(1, params.colorLinear.b) * 255);
    this.pixels[idx + 3] = Math.min(255, this.pixels[idx + 3] + Math.max(1, Math.round(params.opacityStart * 255)));
    return computeSegmentUvBounds(params.p0, params.p1, params.radius, this.wallAspect);
  }

  countNonZeroAlphaPixels(): number {
    let count = 0;
    for (let i = 3; i < this.pixels.length; i += 4) {
      if (this.pixels[i] > 0) count++;
    }
    return count;
  }
}

function makeDummyTexture(): THREE.DataTexture {
  return new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
}

// ============================================================================
// 1. OneEuroFilter & OneEuroAngleFilter
// ============================================================================

describe('OneEuroFilter & OneEuroAngleFilter', () => {
  it('passes the first sample through unchanged and clears state cleanly on reset()', () => {
    const filter = new OneEuroFilter({ minCutoff: 1.0, beta: 0.02, dCutoff: 1.0 });

    expect(filter.filter(0.42, 1.0)).toBe(0.42);
    // Subsequent sample is smoothed (not identical to raw jump)
    const second = filter.filter(0.92, 1.016);
    expect(second).toBeGreaterThan(0.42);
    expect(second).toBeLessThan(0.92);

    // After reset(), the next sample passes through unchanged even with an earlier timestamp
    filter.reset();
    expect(filter.filter(0.15, 0.25)).toBe(0.15);
  });

  it('strongly attenuates stationary high-frequency jitter compared to raw noise', () => {
    const filter = new OneEuroFilter({ minCutoff: 1.0, beta: 0.01, dCutoff: 1.0 });
    const dt = 1 / 60;
    const baseline = 0.5;
    const rawValues: number[] = [];
    const filteredValues: number[] = [];

    for (let i = 0; i < 120; i++) {
      // Deterministic alternating +/-0.05 jitter around 0.5
      const noise = (i % 2 === 0 ? 1 : -1) * 0.05;
      const raw = baseline + noise;
      const filtered = filter.filter(raw, i * dt);
      if (i >= 20) {
        rawValues.push(raw - baseline);
        filteredValues.push(filtered - baseline);
      }
    }

    const rms = (arr: number[]) =>
      Math.sqrt(arr.reduce((acc, v) => acc + v * v, 0) / arr.length);

    const rawRms = rms(rawValues);
    const filteredRms = rms(filteredValues);

    expect(rawRms).toBeCloseTo(0.05, 4);
    expect(filteredRms).toBeLessThan(rawRms * 0.25);
  });

  it('converges quickly with low lag on a fast step / sweep when beta > 0', () => {
    const adaptive = new OneEuroFilter({ minCutoff: 1.0, beta: 0.5, dCutoff: 1.0 });
    const fixedLowPass = new OneEuroFilter({ minCutoff: 1.0, beta: 0.0, dCutoff: 1.0 });
    const dt = 1 / 60;

    // Warm up at 0.0
    for (let i = 0; i < 10; i++) {
      adaptive.filter(0.0, i * dt);
      fixedLowPass.filter(0.0, i * dt);
    }

    // Fast step to 1.0
    let adaptiveOut = 0;
    let fixedOut = 0;
    for (let i = 10; i < 18; i++) {
      adaptiveOut = adaptive.filter(1.0, i * dt);
      fixedOut = fixedLowPass.filter(1.0, i * dt);
    }

    // Within 8 frames (~133ms), adaptive filter converges closely and beats fixed low-pass lag
    expect(adaptiveOut).toBeGreaterThan(0.85);
    expect(adaptiveOut).toBeGreaterThan(fixedOut + 0.15);
  });

  it('OneEuroAngleFilter tracks smoothly across the -PI / +PI wrap boundary without spinning the long way', () => {
    const angleFilter = new OneEuroAngleFilter({ minCutoff: 1.5, beta: 0.05, dCutoff: 1.0 });
    const dt = 1 / 60;

    // Cross from +PI side to -PI side: 2.95 -> 3.05 -> 3.12 -> -3.10 -> -3.00 -> -2.90
    const sequence = [2.95, 3.05, 3.12, -3.1, -3.0, -2.9];
    const outputs: number[] = [];

    for (let i = 0; i < sequence.length; i++) {
      const out = angleFilter.filter(sequence[i], i * dt);
      outputs.push(out);
      // Every filtered angle must stay near +/-PI (|angle| > 2.5), never swinging through 0!
      expect(Math.abs(out)).toBeGreaterThan(2.5);
    }

    // Verify small step-to-step angular deltas across the seam
    for (let i = 1; i < outputs.length; i++) {
      const angularStep = Math.abs(wrapAngleRad(outputs[i] - outputs[i - 1]));
      expect(angularStep).toBeLessThan(0.25);
    }

    // Also verify reset() allows fresh immediate pass-through
    angleFilter.reset();
    expect(angleFilter.filter(-1.2, 0)).toBeCloseTo(-1.2, 6);
  });
});

// ============================================================================
// 2. Hand Geometry & 2-Step Perspective-Linear Calibration
// ============================================================================

describe('Hand Geometry & 2-Step Perspective-Linear Calibration (handGeometry.ts)', () => {
  it('computePalmCenter averages landmarks 0, 5, 9, 13, 17 and is completely unaffected by fingertip curl', () => {
    const openHand = makeSyntheticHandLandmarks({ cx: 0.4, cy: 0.6, scale: 0.25, tipRatio: 2.2 });
    const fistHand = makeSyntheticHandLandmarks({ cx: 0.4, cy: 0.6, scale: 0.25, tipRatio: 1.1 });

    const expectedX =
      (openHand[0].x + openHand[5].x + openHand[9].x + openHand[13].x + openHand[17].x) / 5;
    const expectedY =
      (openHand[0].y + openHand[5].y + openHand[9].y + openHand[13].y + openHand[17].y) / 5;

    const openCenter = computePalmCenter(openHand);
    const fistCenter = computePalmCenter(fistHand);

    expect(openCenter.x).toBeCloseTo(expectedX, 10);
    expect(openCenter.y).toBeCloseTo(expectedY, 10);
    expect(fistCenter.x).toBeCloseTo(openCenter.x, 10);
    expect(fistCenter.y).toBeCloseTo(openCenter.y, 10);
  });

  it('computePalmScale uses rigid palm landmarks (hypot(0->9) + 0.5 * hypot(5->17))', () => {
    const hand = makeSyntheticHandLandmarks({ cx: 0.5, cy: 0.5, scale: 0.3, tipRatio: 2.0, rollRad: 0.4 });

    const expectedLength = Math.hypot(hand[9].x - hand[0].x, hand[9].y - hand[0].y);
    const expectedWidth = Math.hypot(hand[17].x - hand[5].x, hand[17].y - hand[5].y);
    const expectedScale = expectedLength + 0.5 * expectedWidth;

    expect(computePalmScale(hand)).toBeCloseTo(expectedScale, 10);

    // Unaffected by fingertip curl
    const curledHand = makeSyntheticHandLandmarks({ cx: 0.5, cy: 0.5, scale: 0.3, tipRatio: 1.05, rollRad: 0.4 });
    expect(computePalmScale(curledHand)).toBeCloseTo(expectedScale, 10);
  });

  it('computeFingerOpenness cleanly distinguishes open hand (> 1.75) from closed fist (< 1.50) and is scale-invariant', () => {
    const openSmall = makeSyntheticHandLandmarks({ scale: 0.14, tipRatio: 2.1 });
    const openLarge = makeSyntheticHandLandmarks({ scale: 0.42, tipRatio: 2.1 });
    const fist = makeSyntheticHandLandmarks({ scale: 0.28, tipRatio: 1.15 });

    const openSmallRatio = computeFingerOpenness(openSmall);
    const openLargeRatio = computeFingerOpenness(openLarge);
    const fistRatio = computeFingerOpenness(fist);

    expect(openSmallRatio).toBeGreaterThan(1.75);
    expect(openSmallRatio).toBeCloseTo(2.1, 6);
    expect(openLargeRatio).toBeCloseTo(openSmallRatio, 6);
    expect(fistRatio).toBeLessThan(1.5);
    expect(fistRatio).toBeCloseTo(1.15, 6);
  });

  it('mapCameraPointToCanvas mirrors X when mirrorX=true, remaps [margin..1-margin] to [0..1], and clamps outside bounds', () => {
    // Center stays centered regardless of mirrorX
    expect(mapCameraPointToCanvas(0.5, 0.5, 0.1, 0.1, true)).toEqual({ x: 0.5, y: 0.5 });
    expect(mapCameraPointToCanvas(0.5, 0.5, 0.1, 0.1, false)).toEqual({ x: 0.5, y: 0.5 });

    // With margin=0.1, active range is [0.1..0.9] -> [0..1].
    // Camera x=0.1 mirrored => mx=0.9 => canvas x=1.0
    const mirroredLeft = mapCameraPointToCanvas(0.1, 0.1, 0.1, 0.1, true);
    expect(mirroredLeft.x).toBeCloseTo(1.0, 10);
    expect(mirroredLeft.y).toBeCloseTo(0.0, 10);

    // Camera x=0.9 mirrored => mx=0.1 => canvas x=0.0
    const mirroredRight = mapCameraPointToCanvas(0.9, 0.9, 0.1, 0.1, true);
    expect(mirroredRight.x).toBeCloseTo(0.0, 10);
    expect(mirroredRight.y).toBeCloseTo(1.0, 10);

    // Unmirrored x=0.3 with margin=0.1 => (0.3 - 0.1) / 0.8 = 0.25
    const unmirrored = mapCameraPointToCanvas(0.3, 0.7, 0.1, 0.1, false);
    expect(unmirrored.x).toBeCloseTo(0.25, 10);
    expect(unmirrored.y).toBeCloseTo(0.75, 10);

    // Clamping outside margins
    expect(mapCameraPointToCanvas(0.0, -0.2, 0.1, 0.1, true)).toEqual({ x: 1, y: 0 });
    expect(mapCameraPointToCanvas(1.0, 1.2, 0.1, 0.1, true)).toEqual({ x: 0, y: 1 });
  });

  it('evaluateHandDistance01 is perspective-linear in 1/palmScale, supports invertDistance, distanceMultiplier, and degenerate guards', () => {
    const cal: HandCalibration = {
      scaleNear: 0.4,
      scaleFar: 0.1,
      nearCaptured: true,
      farCaptured: true,
    };

    // Exact endpoints
    expect(evaluateHandDistance01(0.4, cal)).toBeCloseTo(0.0, 10);
    expect(evaluateHandDistance01(0.1, cal)).toBeCloseTo(1.0, 10);

    // Physical midpoint in real-world Z corresponds to the harmonic mean of scaleNear & scaleFar:
    // 1 / scaleMid = 0.5 * (1 / 0.4 + 1 / 0.1) = 0.5 * (2.5 + 10) = 6.25 => scaleMid = 0.16
    const harmonicMid = (2 * cal.scaleNear * cal.scaleFar) / (cal.scaleNear + cal.scaleFar);
    expect(evaluateHandDistance01(harmonicMid, cal)).toBeCloseTo(0.5, 10);

    // Clamping beyond calibrated near/far
    expect(evaluateHandDistance01(0.8, cal)).toBe(0.0);
    expect(evaluateHandDistance01(0.05, cal)).toBe(1.0);

    // invertDistance flips 0 <-> 1
    expect(evaluateHandDistance01(0.4, cal, { invertDistance: true })).toBeCloseTo(1.0, 10);
    expect(evaluateHandDistance01(0.1, cal, { invertDistance: true })).toBeCloseTo(0.0, 10);
    expect(evaluateHandDistance01(harmonicMid, cal, { invertDistance: true })).toBeCloseTo(0.5, 10);

    // distanceMultiplier scales cleanly and clamps to [0, 1]
    expect(evaluateHandDistance01(harmonicMid, cal, { distanceMultiplier: 0.5 })).toBeCloseTo(0.25, 10);
    expect(evaluateHandDistance01(harmonicMid, cal, { distanceMultiplier: 1.5 })).toBeCloseTo(0.75, 10);
    expect(evaluateHandDistance01(harmonicMid, cal, { distanceMultiplier: 2.0 })).toBeCloseTo(1.0, 10);
    expect(evaluateHandDistance01(harmonicMid, cal, { distanceMultiplier: 3.0 })).toBeCloseTo(1.0, 10);

    // Degenerate calibration (scaleNear <= scaleFar) and invalid palmScale (<= 0, NaN)
    const degenerateCal: HandCalibration = {
      scaleNear: 0.15,
      scaleFar: 0.25,
      nearCaptured: true,
      farCaptured: true,
    };
    const degVal = evaluateHandDistance01(0.2, degenerateCal);
    expect(Number.isFinite(degVal)).toBe(true);
    expect(degVal).toBeCloseTo(0.5, 10);

    expect(evaluateHandDistance01(0, cal)).toBeCloseTo(0.5, 10);
    expect(evaluateHandDistance01(-0.2, cal)).toBeCloseTo(0.5, 10);
    expect(evaluateHandDistance01(Number.NaN, cal)).toBeCloseTo(0.5, 10);
  });

  it('computeHandRollRad computes knuckle-line roll and mirrors X when mirrorX=true', () => {
    const flatHand = makeSyntheticHandLandmarks({ rollRad: 0 });
    // With mirrorX=false, index(5) -> pinky(17) points along +X (angle 0)
    expect(computeHandRollRad(flatHand, false)).toBeCloseTo(0, 6);
    // With mirrorX=true, dx is negated so angle points along -X (+/-PI)
    expect(Math.abs(computeHandRollRad(flatHand, true))).toBeCloseTo(Math.PI, 6);
  });
});

// ============================================================================
// 3. Gesture State Machine (HandGestureStateMachine)
// ============================================================================

describe('HandGestureStateMachine — Hysteresis & Dropout Grace Window', () => {
  it('enforces the [1.50, 1.75] hysteresis deadband with zero chattering', () => {
    const fsm = new HandGestureStateMachine({
      openThreshold: 1.75,
      closeThreshold: 1.5,
      dropoutGraceMs: 150,
    });

    // Hovering fist at 1.20 -> stays hovering
    let st = fsm.update({ handDetected: true, openness: 1.2, timestampMs: 100 });
    expect(st.isSpraying).toBe(false);
    expect(st.gesture).toBe('fist');
    expect(st.justStarted).toBe(false);

    // Moves into deadband at 1.65 -> hovering fist MUST stay hovering
    st = fsm.update({ handDetected: true, openness: 1.65, timestampMs: 116 });
    expect(st.isSpraying).toBe(false);
    expect(st.justStarted).toBe(false);

    // Opens above 1.75 -> starts spraying
    st = fsm.update({ handDetected: true, openness: 1.82, timestampMs: 132 });
    expect(st.isSpraying).toBe(true);
    expect(st.gesture).toBe('open');
    expect(st.justStarted).toBe(true);
    expect(st.justEnded).toBe(false);

    // Drops into deadband at 1.60 -> spraying open hand MUST stay spraying
    st = fsm.update({ handDetected: true, openness: 1.6, timestampMs: 148 });
    expect(st.isSpraying).toBe(true);
    expect(st.justStarted).toBe(false);
    expect(st.justEnded).toBe(false);

    // Closes below 1.50 -> cleanly ends stroke
    st = fsm.update({ handDetected: true, openness: 1.42, timestampMs: 164 });
    expect(st.isSpraying).toBe(false);
    expect(st.gesture).toBe('fist');
    expect(st.justEnded).toBe(true);
  });

  it('holds spray during brief tracking dropouts (< 150ms) and ends stroke cleanly once grace window expires', () => {
    const fsm = new HandGestureStateMachine({
      openThreshold: 1.75,
      closeThreshold: 1.5,
      dropoutGraceMs: 150,
    });

    // Start spraying at t=1000ms
    const start = fsm.update({ handDetected: true, openness: 1.95, timestampMs: 1000 });
    expect(start.isSpraying).toBe(true);
    expect(start.justStarted).toBe(true);

    // Tracking lost for 80ms (< 150ms) -> stays spraying in grace window
    const lost80 = fsm.update({ handDetected: false, openness: 0, timestampMs: 1080 });
    expect(lost80.isSpraying).toBe(true);
    expect(lost80.inDropoutGrace).toBe(true);
    expect(lost80.gesture).toBe('lost');
    expect(lost80.justEnded).toBe(false);

    // Tracking returns at t=1120ms -> continues same stroke (no new justStarted)
    const recovered = fsm.update({ handDetected: true, openness: 1.9, timestampMs: 1120 });
    expect(recovered.isSpraying).toBe(true);
    expect(recovered.inDropoutGrace).toBe(false);
    expect(recovered.justStarted).toBe(false);
    expect(recovered.justEnded).toBe(false);

    // Now lose tracking for > 150ms (from 1120ms to 1280ms = 160ms) -> ends stroke cleanly
    const lost140 = fsm.update({ handDetected: false, openness: 0, timestampMs: 1260 });
    expect(lost140.isSpraying).toBe(true);
    expect(lost140.inDropoutGrace).toBe(true);

    const lost160 = fsm.update({ handDetected: false, openness: 0, timestampMs: 1280 });
    expect(lost160.isSpraying).toBe(false);
    expect(lost160.inDropoutGrace).toBe(false);
    expect(lost160.justEnded).toBe(true);
    expect(lost160.gesture).toBe('lost');
  });
});

// ============================================================================
// 4. InputNormalizer 'hand' & Synthetic Distance Integration
// ============================================================================

describe("InputNormalizer — 'hand' PointerType & Synthetic Distance/Twist", () => {
  it("preserves pointerType: 'hand', honors explicit event.virtualDistance override, and applies hand twist + offset", () => {
    const normalizer = new InputNormalizer({
      baseVirtualDistance: 0.35,
      wacomDistanceMode: 'close-on-press',
      twistOffsetRad: Math.PI / 6, // +30 deg offset
      viewportRect: { left: 0, top: 0, width: 1000, height: 500 },
    });

    const [sample1] = normalizer.normalizeEvent({
      clientX: 400,
      clientY: 250,
      timeStamp: 1000,
      pointerType: 'hand',
      pressure: 0.85,
      virtualDistance: 0.72,
      twist: 45,
      buttons: 1,
    });

    expect(sample1.pointerType).toBe('hand');
    // Explicit virtualDistance overrides baseVirtualDistance (0.35) and is NOT distorted by Wacom pen pressure mode
    expect(sample1.virtualDistance).toBeCloseTo(0.72, 10);
    // Twist in degrees (45 deg = PI/4) + twistOffsetRad (PI/6)
    expect(sample1.twist).toBeCloseTo(Math.PI / 4 + Math.PI / 6, 10);
    expect(sample1.pressure).toBeCloseTo(0.85, 10);

    // Clamps out-of-range synthetic virtualDistance to [0, 1]
    const [sample2] = normalizer.normalizeEvent({
      clientX: 450,
      clientY: 250,
      timeStamp: 1016,
      pointerType: 'hand',
      pressure: 0.0,
      virtualDistance: 1.4,
      twist: -90,
      buttons: 0,
    });

    expect(sample2.pointerType).toBe('hand');
    expect(sample2.virtualDistance).toBe(1.0);
    expect(sample2.pressure).toBe(0);
    expect(sample2.twist).toBeCloseTo(-Math.PI / 2 + Math.PI / 6, 10);
  });
});

// ============================================================================
// 5. Undo & Painting Spec Compliance (Synthetic Hand Sequence)
// ============================================================================

describe('Undo & Painting Spec Compliance — Synthetic Hand Gesture + UndoManager Integration', () => {
  /**
   * Simulates the exact hand-frame -> gesture FSM -> InputNormalizer -> DecalBrush2D -> UndoManager pipeline.
   */
  function createHandPaintHarness() {
    const canvasTarget = new MiniWallCanvasTarget(512, 512);
    const undoManager = new UndoManager({ canvasTarget });
    const normalizer = new InputNormalizer({
      viewportRect: { left: 0, top: 0, width: 512, height: 512 },
    });
    const fsm = new HandGestureStateMachine({
      openThreshold: 1.75,
      closeThreshold: 1.5,
      dropoutGraceMs: 150,
    });
    const brush = new DecalBrush2D({ target: canvasTarget });
    const preset = getDefaultPreset(0);
    const brushTex = makeDummyTexture();
    const colorLinear = hexToLinearRgb('#ff3b30');

    let strokeActive = false;

    function pushHandStep(step: {
      handDetected: boolean;
      openness: number;
      xNorm: number;
      yNorm: number;
      distance01: number;
      timestampMs: number;
    }): void {
      const gesture = fsm.update({
        handDetected: step.handDetected,
        openness: step.openness,
        timestampMs: step.timestampMs,
      });

      const [sample] = normalizer.normalizeEvent({
        clientX: step.xNorm * 512,
        clientY: step.yNorm * 512,
        timeStamp: step.timestampMs,
        pointerType: 'hand',
        pressure: gesture.isSpraying ? 0.85 : 0,
        virtualDistance: step.distance01,
        buttons: gesture.isSpraying ? 1 : 0,
      });

      const decalSample: DecalBrushSample = {
        u: sample.x / 512,
        v: 1 - sample.y / 512,
        t: sample.t,
        dt: sample.dt,
        pressure: sample.pressure,
        virtualDistance: sample.virtualDistance,
        radiusUv: 0.04,
        angle: sample.twist,
        velocityUv: sample.velocityUv ?? 0,
        pointerType: sample.pointerType,
        tiltX: 0,
        tiltY: 0,
        x: sample.x,
        y: sample.y,
      };

      if (gesture.justStarted) {
        strokeActive = true;
        const strokeId = undoManager.allocateStrokeId();
        brush.beginStroke({
          strokeId,
          preset,
          colorLinear,
          usePigment: true,
          brushTex,
          initialSample: decalSample,
        });
      } else if (gesture.isSpraying && strokeActive && step.handDetected) {
        brush.updateStroke([decalSample]);
      } else if (gesture.justEnded && strokeActive) {
        strokeActive = false;
        const action = brush.endStroke();
        if (action) {
          undoManager.push(action);
        }
      }
    }

    return { canvasTarget, undoManager, pushHandStep };
  }

  it('fist-only hover sequence (openness < 1.50) never starts a stroke and pushes 0 undo actions', () => {
    const { canvasTarget, undoManager, pushHandStep } = createHandPaintHarness();

    for (let i = 0; i < 15; i++) {
      pushHandStep({
        handDetected: true,
        openness: 1.15 + (i % 3) * 0.1, // always < 1.50
        xNorm: 0.2 + i * 0.04,
        yNorm: 0.5,
        distance01: 0.4,
        timestampMs: 1000 + i * 16,
      });
    }

    expect(canvasTarget.stampCount).toBe(0);
    expect(canvasTarget.countNonZeroAlphaPixels()).toBe(0);
    expect(undoManager.undoCount).toBe(0);
    expect(undoManager.canUndo).toBe(false);
  });

  it('open -> move -> brief 80ms dropout -> move -> close commits strictly 1 continuous Undo entry and undoes/redoes cleanly', () => {
    const { canvasTarget, undoManager, pushHandStep } = createHandPaintHarness();

    // Hover first
    pushHandStep({ handDetected: true, openness: 1.2, xNorm: 0.2, yNorm: 0.5, distance01: 0.3, timestampMs: 1000 });
    // Open hand -> starts stroke
    pushHandStep({ handDetected: true, openness: 2.0, xNorm: 0.25, yNorm: 0.5, distance01: 0.3, timestampMs: 1020 });
    // Move while open
    pushHandStep({ handDetected: true, openness: 1.95, xNorm: 0.35, yNorm: 0.5, distance01: 0.35, timestampMs: 1040 });
    // Brief 80ms tracking dropout (1040ms -> 1120ms < 150ms grace window)
    pushHandStep({ handDetected: false, openness: 0, xNorm: 0.35, yNorm: 0.5, distance01: 0.35, timestampMs: 1080 });
    pushHandStep({ handDetected: false, openness: 0, xNorm: 0.35, yNorm: 0.5, distance01: 0.35, timestampMs: 1120 });
    // Hand re-detected open and continues moving
    pushHandStep({ handDetected: true, openness: 1.9, xNorm: 0.55, yNorm: 0.5, distance01: 0.4, timestampMs: 1140 });
    pushHandStep({ handDetected: true, openness: 1.85, xNorm: 0.65, yNorm: 0.5, distance01: 0.4, timestampMs: 1160 });
    // Close fist -> ends stroke
    pushHandStep({ handDetected: true, openness: 1.25, xNorm: 0.65, yNorm: 0.5, distance01: 0.4, timestampMs: 1180 });

    // Must be exactly 1 Undo entry (dropout did NOT split the stroke)
    expect(undoManager.undoCount).toBe(1);
    expect(undoManager.canUndo).toBe(true);
    const paintedPixels = canvasTarget.countNonZeroAlphaPixels();
    expect(paintedPixels).toBeGreaterThan(0);

    // Single Undo restores blank canvas completely
    expect(undoManager.undo()).toBe(true);
    expect(canvasTarget.countNonZeroAlphaPixels()).toBe(0);
    expect(undoManager.undoCount).toBe(0);
    expect(undoManager.redoCount).toBe(1);

    // Single Redo restores the full continuous stroke
    expect(undoManager.redo()).toBe(true);
    expect(canvasTarget.countNonZeroAlphaPixels()).toBe(paintedPixels);
  });
});

// ============================================================================
// 6. UI Component (HandTrackingPanel.svelte)
// ============================================================================

describe('HandTrackingPanel.svelte — Calibration, Sliders, Toggle & Callbacks', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  function makeFrame(overrides: Partial<HandTrackingFrame> = {}): HandTrackingFrame {
    return {
      timestampMs: 1000,
      handDetected: true,
      x: 0.5,
      y: 0.5,
      distance01: 0.45,
      rollRad: 0,
      palmScale: 0.28,
      openness: 1.3,
      isSpraying: false,
      inDropoutGrace: false,
      gesture: 'fist',
      justStartedSpraying: false,
      justEndedSpraying: false,
      landmarks: null,
      ...overrides,
    };
  }

  function mountPanel(opts: {
    status?: 'idle' | 'loading' | 'running' | 'error';
    latestFrame?: HandTrackingFrame | null;
  } = {}) {
    const state = createStudioState();
    state.handCalibration = cloneDefaultHandCalibration();
    const callbacks = {
      onVideoReady: vi.fn(),
      onCalibrateNear: vi.fn(),
      onCalibrateFar: vi.fn(),
      onResetCalibration: vi.fn(),
      onStop: vi.fn(),
      onPointerOverUi: vi.fn(),
    };
    const result = render(HandTrackingPanel, {
      props: {
        state,
        status: opts.status ?? 'running',
        latestFrame: opts.latestFrame ?? makeFrame(),
        ...callbacks,
      },
    });
    return { state, callbacks, ...result };
  }

  it('renders 2-step calibration buttons (Set Near, Set Far, Reset), disables Near/Far when no hand detected, and fires callbacks when detected', async () => {
    const { callbacks, getByRole, rerender } = mountPanel({
      latestFrame: makeFrame({ handDetected: false, palmScale: 0, gesture: 'lost' }),
    });

    const nearBtn = getByRole('button', { name: /Set Near/i }) as HTMLButtonElement;
    const farBtn = getByRole('button', { name: /Set Far/i }) as HTMLButtonElement;
    const resetBtn = getByRole('button', { name: /^Reset$/i }) as HTMLButtonElement;

    expect(nearBtn.disabled).toBe(true);
    expect(farBtn.disabled).toBe(true);
    expect(resetBtn.disabled).toBe(false);

    // Once hand is detected, Near and Far buttons become enabled
    await rerender({ latestFrame: makeFrame({ handDetected: true, palmScale: 0.34 }) });
    await tick();

    expect(nearBtn.disabled).toBe(false);
    expect(farBtn.disabled).toBe(false);

    await fireEvent.click(nearBtn);
    await fireEvent.click(farBtn);
    await fireEvent.click(resetBtn);

    expect(callbacks.onCalibrateNear).toHaveBeenCalledTimes(1);
    expect(callbacks.onCalibrateFar).toHaveBeenCalledTimes(1);
    expect(callbacks.onResetCalibration).toHaveBeenCalledTimes(1);
  });

  it('updates Distance Multiplier (0.25-3.0), Smoothing (0-1), Invert Distance toggle, and fires Stop Camera & pointer hover callbacks', async () => {
    const { state, callbacks, container, getByRole } = mountPanel();

    const rangeInputs = Array.from(
      container.querySelectorAll<HTMLInputElement>('input[type="range"]'),
    );
    expect(rangeInputs).toHaveLength(2);

    const multiplierSlider = rangeInputs[0];
    const smoothingSlider = rangeInputs[1];

    expect(multiplierSlider.getAttribute('min')).toBe('0.25');
    expect(multiplierSlider.getAttribute('max')).toBe('3.0');
    expect(smoothingSlider.getAttribute('min')).toBe('0');
    expect(smoothingSlider.getAttribute('max')).toBe('1');

    // Distance Multiplier slider
    await fireEvent.input(multiplierSlider, { target: { value: '1.75' } });
    expect(state.handDistanceMultiplier).toBeCloseTo(1.75, 6);

    // Smoothing slider
    await fireEvent.input(smoothingSlider, { target: { value: '0.8' } });
    expect(state.handSmoothing).toBeCloseTo(0.8, 6);

    // Invert Distance checkbox
    const invertCheckbox = getByRole('checkbox', { name: /Invert Distance/i }) as HTMLInputElement;
    expect(invertCheckbox.checked).toBe(false);
    await fireEvent.click(invertCheckbox);
    expect(state.handInvertDistance).toBe(true);

    // Stop Camera button
    const stopBtn = getByRole('button', { name: /Stop Camera/i });
    await fireEvent.click(stopBtn);
    expect(callbacks.onStop).toHaveBeenCalledTimes(1);

    // Pointer enter/leave notifies parent to suppress canvas preview over HUD
    const panelEl = container.querySelector<HTMLElement>('aside.hand-panel')!;
    await fireEvent.pointerEnter(panelEl);
    expect(callbacks.onPointerOverUi).toHaveBeenCalledWith(true);
    await fireEvent.pointerLeave(panelEl);
    expect(callbacks.onPointerOverUi).toHaveBeenCalledWith(false);
  });

  it('toggles triangle fold button (▾/▸, aria-expanded), keeps <video> mounted without onVideoReady(null), shows compact Stop, and expands cleanly', async () => {
    const { callbacks, container, getByRole, queryByRole } = mountPanel({
      status: 'running',
      latestFrame: makeFrame({ handDetected: true, isSpraying: false, distance01: 0.45 }),
    });

    const panelEl = container.querySelector<HTMLElement>('aside.hand-panel')!;
    const foldBtn = container.querySelector<HTMLButtonElement>('button.fold-btn')!;
    const initialVideo = container.querySelector<HTMLVideoElement>('video.pip-video')!;
    const pipStage = container.querySelector<HTMLElement>('.pip-stage')!;

    expect(foldBtn).toBeTruthy();
    expect(foldBtn.getAttribute('aria-expanded')).toBe('true');
    expect(foldBtn.textContent?.trim()).toBe('▾');
    expect(panelEl.classList.contains('folded')).toBe(false);
    expect(initialVideo).toBeInstanceOf(HTMLVideoElement);
    expect(callbacks.onVideoReady).toHaveBeenCalledWith(initialVideo);
    expect(callbacks.onVideoReady).not.toHaveBeenCalledWith(null);
    expect(container.querySelectorAll('input[type="range"]')).toHaveLength(2);
    expect(getByRole('button', { name: /Stop Camera/i })).toBeTruthy();
    expect(container.querySelector('button.stop-btn.compact')).toBeNull();

    // Fold the panel
    await fireEvent.click(foldBtn);
    await tick();

    expect(foldBtn.getAttribute('aria-expanded')).toBe('false');
    expect(foldBtn.textContent?.trim()).toBe('▸');
    expect(panelEl.classList.contains('folded')).toBe(true);

    // Compact header status & Stop button are visible; expanded controls body is hidden
    const badge = container.querySelector<HTMLElement>('.gesture-badge')!;
    expect(badge.textContent?.trim()).toBe('Fist · 45%');
    const compactStopBtn = container.querySelector<HTMLButtonElement>('button.stop-btn.compact')!;
    expect(compactStopBtn).toBeTruthy();
    expect(container.querySelectorAll('input[type="range"]')).toHaveLength(0);
    expect(queryByRole('button', { name: /Set Near/i })).toBeNull();
    expect(queryByRole('button', { name: /Stop Camera/i })).toBeNull();

    // <video> MUST remain mounted in the DOM (same node) without calling onVideoReady(null)
    const videoWhileFolded = container.querySelector<HTMLVideoElement>('video.pip-video');
    expect(videoWhileFolded).toBe(initialVideo);
    expect(pipStage.classList.contains('folded-hidden')).toBe(true);
    expect(pipStage.getAttribute('aria-hidden')).toBe('true');
    expect(callbacks.onVideoReady).not.toHaveBeenCalledWith(null);

    // Compact Stop button works while folded
    await fireEvent.click(compactStopBtn);
    expect(callbacks.onStop).toHaveBeenCalledTimes(1);

    // Click fold button again to expand back cleanly
    await fireEvent.click(foldBtn);
    await tick();

    expect(foldBtn.getAttribute('aria-expanded')).toBe('true');
    expect(foldBtn.textContent?.trim()).toBe('▾');
    expect(panelEl.classList.contains('folded')).toBe(false);
    expect(pipStage.classList.contains('folded-hidden')).toBe(false);
    expect(container.querySelector('button.stop-btn.compact')).toBeNull();
    expect(container.querySelectorAll('input[type="range"]')).toHaveLength(2);
    expect(getByRole('button', { name: /Set Near/i })).toBeTruthy();
    expect(getByRole('button', { name: /Stop Camera/i })).toBeTruthy();
    expect(container.querySelector<HTMLVideoElement>('video.pip-video')).toBe(initialVideo);
    expect(callbacks.onVideoReady).not.toHaveBeenCalledWith(null);
  });
});

// ============================================================================
// 7. HandUiInteractor — Fist Hover, Single-Click, Sliders, Drag & Bleed Guard
// ============================================================================

describe('HandUiInteractor — Fist Hover, Selection, Scrubbing, Drag & Bleed-Through Guard', () => {
  const mountedNodes: HTMLElement[] = [];

  afterEach(() => {
    for (const node of mountedNodes.splice(0)) {
      node.remove();
    }
    vi.restoreAllMocks();
  });

  function mountEl<T extends HTMLElement>(el: T): T {
    document.body.appendChild(el);
    mountedNodes.push(el);
    return el;
  }

  it('fist = hover: sets data-hand-hover="true" over UI button without clicking, and clears it when moving back to canvas', () => {
    const canvasEl = mountEl(document.createElement('canvas'));
    const button = mountEl(document.createElement('button'));
    const onClick = vi.fn();
    button.addEventListener('click', onClick);

    let hitTarget: Element | null = button;
    const interactor = new HandUiInteractor({
      canvasEl,
      hitTest: () => hitTarget,
    });

    // Move over button with closed fist (isOpen: false)
    const hoverRes = interactor.update({
      clientX: 40,
      clientY: 20,
      isOpen: false,
      handDetected: true,
    });

    expect(hoverRes.overUi).toBe(true);
    expect(hoverRes.consumedByUi).toBe(true);
    expect(hoverRes.hoveredTarget).toBe(button);
    expect(hoverRes.capturedTarget).toBeNull();
    expect(button.getAttribute('data-hand-hover')).toBe('true');
    expect(onClick).not.toHaveBeenCalled();

    // Move back onto main canvas with closed fist
    hitTarget = canvasEl;
    const canvasRes = interactor.update({
      clientX: 300,
      clientY: 300,
      isOpen: false,
      handDetected: true,
    });

    expect(canvasRes.overUi).toBe(false);
    expect(canvasRes.consumedByUi).toBe(false);
    expect(canvasRes.hoveredTarget).toBeNull();
    expect(button.hasAttribute('data-hand-hover')).toBe(false);
    expect(onClick).not.toHaveBeenCalled();
  });

  it('fist -> open selects a button strictly once, does not repeat while held open, and clicks again after close -> open', () => {
    const canvasEl = mountEl(document.createElement('canvas'));
    const button = mountEl(document.createElement('button'));
    const onClick = vi.fn();
    button.addEventListener('click', onClick);

    const interactor = new HandUiInteractor({
      canvasEl,
      hitTest: () => button,
    });

    // Hover first with fist
    interactor.update({ clientX: 50, clientY: 30, isOpen: false, handDetected: true });
    expect(onClick).toHaveBeenCalledTimes(0);

    // Fist -> Open rising edge clicks once
    const click1 = interactor.update({ clientX: 50, clientY: 30, isOpen: true, handDetected: true });
    expect(click1.overUi).toBe(true);
    expect(click1.consumedByUi).toBe(true);
    expect(click1.capturedTarget).toBe(button);
    expect(onClick).toHaveBeenCalledTimes(1);

    // Staying open on subsequent frames MUST NOT repeat-click
    for (let i = 0; i < 4; i++) {
      const held = interactor.update({ clientX: 50 + i, clientY: 30, isOpen: true, handDetected: true });
      expect(held.consumedByUi).toBe(true);
    }
    expect(onClick).toHaveBeenCalledTimes(1);

    // Close fist (open -> fist)
    const closed = interactor.update({ clientX: 50, clientY: 30, isOpen: false, handDetected: true });
    expect(closed.capturedTarget).toBeNull();
    expect(onClick).toHaveBeenCalledTimes(1);

    // Open again (fist -> open) clicks a second time
    interactor.update({ clientX: 50, clientY: 30, isOpen: true, handDetected: true });
    expect(onClick).toHaveBeenCalledTimes(2);
  });

  it('scrubs <input type="range"> from clientX, dispatches input/change, continues scrubbing on vertical drift, and releases on open -> fist', () => {
    const canvasEl = mountEl(document.createElement('canvas'));
    const slider = mountEl(document.createElement('input'));
    slider.type = 'range';
    slider.min = '0';
    slider.max = '100';
    slider.step = '5';
    slider.value = '0';
    vi.spyOn(slider, 'getBoundingClientRect').mockReturnValue({
      left: 100,
      top: 40,
      width: 200,
      height: 20,
      right: 300,
      bottom: 60,
      x: 100,
      y: 40,
      toJSON: () => ({}),
    });

    const inputSpy = vi.fn();
    const changeSpy = vi.fn();
    slider.addEventListener('input', inputSpy);
    slider.addEventListener('change', changeSpy);

    let hitTarget: Element | null = slider;
    const interactor = new HandUiInteractor({
      canvasEl,
      hitTest: () => hitTarget,
    });

    // Hover over slider with fist
    interactor.update({ clientX: 150, clientY: 50, isOpen: false, handDetected: true });
    expect(inputSpy).not.toHaveBeenCalled();

    // Fist -> Open at x=150 (25% of [100..300] => value 25)
    const scrub1 = interactor.update({ clientX: 150, clientY: 50, isOpen: true, handDetected: true });
    expect(scrub1.overUi).toBe(true);
    expect(scrub1.consumedByUi).toBe(true);
    expect(scrub1.capturedTarget).toBe(slider);
    expect(slider.value).toBe('25');
    expect(inputSpy).toHaveBeenCalledTimes(1);
    expect(changeSpy).toHaveBeenCalledTimes(1);

    // Vertical drift off the slider while still open (hitTest now returns canvasEl) still scrubs!
    hitTarget = canvasEl;
    const scrub2 = interactor.update({ clientX: 250, clientY: 110, isOpen: true, handDetected: true });
    expect(scrub2.overUi).toBe(true);
    expect(scrub2.consumedByUi).toBe(true);
    expect(scrub2.capturedTarget).toBe(slider);
    expect(slider.value).toBe('75');
    expect(inputSpy).toHaveBeenCalledTimes(2);
    expect(changeSpy).toHaveBeenCalledTimes(2);

    // Open -> Fist releases capture
    const released = interactor.update({ clientX: 250, clientY: 110, isOpen: false, handDetected: true });
    expect(released.capturedTarget).toBeNull();
    expect(interactor.isCapturing).toBe(false);

    // Further closed-fist movement does not scrub
    interactor.update({ clientX: 110, clientY: 50, isOpen: false, handDetected: true });
    expect(slider.value).toBe('75');
    expect(inputSpy).toHaveBeenCalledTimes(2);
  });

  it('dispatches pointerdown, pointermove, and pointerup on data-hand-drag and UI <canvas> surfaces on open -> fist and reset()', () => {
    const canvasEl = mountEl(document.createElement('canvas'));
    const dragSurface = mountEl(document.createElement('div'));
    dragSurface.setAttribute('data-hand-drag', '');
    const wheelCanvas = mountEl(document.createElement('canvas'));

    const dragEvents: Array<{ type: string; clientX: number; clientY: number }> = [];
    for (const type of ['pointerdown', 'pointermove', 'pointerup'] as const) {
      dragSurface.addEventListener(type, (e) => {
        const pe = e as PointerEvent;
        dragEvents.push({ type, clientX: pe.clientX, clientY: pe.clientY });
      });
    }

    const wheelEvents: string[] = [];
    for (const type of ['pointerdown', 'pointermove', 'pointerup'] as const) {
      wheelCanvas.addEventListener(type, () => wheelEvents.push(type));
    }

    let hitTarget: Element | null = dragSurface;
    const interactor = new HandUiInteractor({
      canvasEl,
      hitTest: () => hitTarget,
    });

    // 1) data-hand-drag lifecycle released via open -> fist
    interactor.update({ clientX: 10, clientY: 20, isOpen: false, handDetected: true });
    interactor.update({ clientX: 10, clientY: 20, isOpen: true, handDetected: true });
    hitTarget = canvasEl; // drift off target while dragging
    interactor.update({ clientX: 45, clientY: 60, isOpen: true, handDetected: true });
    interactor.update({ clientX: 50, clientY: 65, isOpen: false, handDetected: true });

    expect(dragEvents).toEqual([
      { type: 'pointerdown', clientX: 10, clientY: 20 },
      { type: 'pointermove', clientX: 45, clientY: 60 },
      { type: 'pointerup', clientX: 50, clientY: 65 },
    ]);

    // 2) UI <canvas> drag lifecycle released via reset()
    hitTarget = wheelCanvas;
    interactor.update({ clientX: 80, clientY: 90, isOpen: false, handDetected: true });
    interactor.update({ clientX: 80, clientY: 90, isOpen: true, handDetected: true });
    interactor.update({ clientX: 95, clientY: 105, isOpen: true, handDetected: true });
    interactor.reset();

    expect(wheelEvents).toEqual(['pointerdown', 'pointermove', 'pointerup']);
    expect(interactor.isCapturing).toBe(false);
    expect(interactor.currentCapturedTarget).toBeNull();
  });

  it('prevents canvas bleed-through when sliding from a clicked UI button onto canvas while still open', () => {
    const canvasEl = mountEl(document.createElement('canvas'));
    const button = mountEl(document.createElement('button'));
    const onClick = vi.fn();
    button.addEventListener('click', onClick);

    let hitTarget: Element | null = button;
    const interactor = new HandUiInteractor({
      canvasEl,
      hitTest: () => hitTarget,
    });

    // Hover button then open to click
    interactor.update({ clientX: 25, clientY: 25, isOpen: false, handDetected: true });
    const clicked = interactor.update({ clientX: 25, clientY: 25, isOpen: true, handDetected: true });
    expect(clicked.consumedByUi).toBe(true);
    expect(onClick).toHaveBeenCalledTimes(1);

    // Slide onto canvas while STILL open -> MUST remain consumedByUi: true (no accidental paint)
    hitTarget = canvasEl;
    const slidToCanvas = interactor.update({
      clientX: 280,
      clientY: 260,
      isOpen: true,
      handDetected: true,
    });
    expect(slidToCanvas.overUi).toBe(false);
    expect(slidToCanvas.consumedByUi).toBe(true);
    expect(interactor.isCapturing).toBe(true);
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});

// ============================================================================
// 8. Close -> Open Recovery & Non-Blocking Hand Drawing
// ============================================================================

describe('Close -> Open Recovery & Non-Blocking Hand Drawing', () => {
  const mountedNodes: HTMLElement[] = [];

  afterEach(() => {
    for (const node of mountedNodes.splice(0)) {
      node.remove();
    }
    vi.restoreAllMocks();
  });

  function mountEl<T extends HTMLElement>(el: T): T {
    document.body.appendChild(el);
    mountedNodes.push(el);
    return el;
  }

  it('closing and reopening the hand over canvas clears prior UI engagement and allows drawing immediately', () => {
    const canvasEl = mountEl(document.createElement('canvas'));
    const button = mountEl(document.createElement('button'));

    let hitTarget: Element | null = button;
    const interactor = new HandUiInteractor({
      canvasEl,
      hitTest: () => hitTarget,
    });

    // Engage UI button, then drift over canvas while still open (blocked by bleed guard)
    interactor.update({ clientX: 20, clientY: 20, isOpen: false, handDetected: true });
    interactor.update({ clientX: 20, clientY: 20, isOpen: true, handDetected: true });
    hitTarget = canvasEl;
    const blocked = interactor.update({ clientX: 200, clientY: 200, isOpen: true, handDetected: true });
    expect(blocked.consumedByUi).toBe(true);

    // Close hand over canvas -> clears UI engagement
    const closed = interactor.update({ clientX: 200, clientY: 200, isOpen: false, handDetected: true });
    expect(closed.overUi).toBe(false);
    expect(closed.consumedByUi).toBe(false);
    expect(closed.capturedTarget).toBeNull();
    expect(interactor.isCapturing).toBe(false);

    // Reopen hand over canvas -> immediately free to draw
    const reopened = interactor.update({ clientX: 210, clientY: 205, isOpen: true, handDetected: true });
    expect(reopened.overUi).toBe(false);
    expect(reopened.consumedByUi).toBe(false);
    expect(reopened.capturedTarget).toBeNull();
    expect(interactor.isCapturing).toBe(false);
  });

  it('PaintStudioEngine allows synthetic hand strokes even when pointerOverUi is stale or another pointer left an active stroke', () => {
    const engine = new PaintStudioEngine({ wallWidth: 512, wallHeight: 512 });
    const canvasEl = mountEl(document.createElement('canvas'));
    vi.spyOn(canvasEl, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 512,
      height: 512,
      right: 512,
      bottom: 512,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const miniTarget = new MiniWallCanvasTarget(512, 512);
    const decalBrush = new DecalBrush2D({ target: miniTarget });

    const dummyTex = makeDummyTexture();
    // Wire headless internal collaborators so processPointerDown / isStrokeActive run without WebGL
    const internal = engine as unknown as {
      canvas: HTMLCanvasElement;
      cameraRig: {
        orbitLeftDragEnabled: boolean;
        screenToWallUv: (nx: number, ny: number) => { inside: boolean; u: number; v: number };
      };
      wallCanvas: {
        width: number;
        height: number;
        wallAspect: number;
        activeEpochIndex: number;
        maxEpochs: number;
        liveDripsRT: { texture: THREE.Texture };
        previewRT: { texture: THREE.Texture };
        hasDrips: boolean;
        hasPreview: boolean;
        getOverPaintTextureForEpoch: () => THREE.Texture | null;
        reclaimEmptyTrailingEpochs: () => void;
        clearPreview: () => void;
      };
      decalBrush: DecalBrush2D;
    };
    internal.canvas = canvasEl;
    internal.cameraRig = {
      orbitLeftDragEnabled: false,
      screenToWallUv: (nx: number, ny: number) => ({ inside: true, u: nx, v: 1 - ny }),
    };
    internal.wallCanvas = {
      width: 512,
      height: 512,
      wallAspect: 1,
      activeEpochIndex: 0,
      maxEpochs: 4,
      liveDripsRT: { texture: dummyTex },
      previewRT: { texture: dummyTex },
      hasDrips: false,
      hasPreview: false,
      getOverPaintTextureForEpoch: () => null,
      reclaimEmptyTrailingEpochs: vi.fn(),
      clearPreview: vi.fn(),
    };
    internal.decalBrush = decalBrush;

    // 1) Stale pointerOverUi=true blocks mouse, but MUST NOT block pointerType: 'hand'
    engine.setPointerOverUi(true);
    engine.handleSyntheticPointerDown({
      clientX: 120,
      clientY: 120,
      timeStamp: 1000,
      pointerType: 'mouse',
      pointerId: 1,
      button: 0,
      buttons: 1,
      pressure: 0.8,
    });
    expect(engine.isStrokeActive).toBe(false);

    engine.handleSyntheticPointerDown({
      clientX: 120,
      clientY: 120,
      timeStamp: 1016,
      pointerType: 'hand',
      pointerId: -100,
      button: 0,
      buttons: 1,
      pressure: 0.85,
      virtualDistance: 0.4,
    });
    expect(engine.isStrokeActive).toBe(true);

    engine.handleSyntheticPointerMove({
      clientX: 220,
      clientY: 160,
      timeStamp: 1032,
      pointerType: 'hand',
      pointerId: -100,
      buttons: 1,
      pressure: 0.85,
      virtualDistance: 0.4,
    });
    engine.handleSyntheticPointerUp({
      clientX: 220,
      clientY: 160,
      timeStamp: 1048,
      pointerType: 'hand',
      pointerId: -100,
      buttons: 0,
      pressure: 0,
      virtualDistance: 0.4,
    });
    expect(engine.isStrokeActive).toBe(false);
    expect(miniTarget.stampCount).toBeGreaterThan(0);
    expect(engine.undoManager.undoCount).toBe(1);

    // 2) Stale active mouse stroke is cleanly preempted by a new hand stroke
    engine.setPointerOverUi(false);
    engine.handleSyntheticPointerDown({
      clientX: 200,
      clientY: 200,
      timeStamp: 2000,
      pointerType: 'mouse',
      pointerId: 7,
      button: 0,
      buttons: 1,
      pressure: 0.7,
    });
    expect(engine.isStrokeActive).toBe(true);

    // Hand opens without mouse ever sending pointerup -> clears stale mouse stroke and starts hand stroke
    engine.handleSyntheticPointerDown({
      clientX: 300,
      clientY: 260,
      timeStamp: 2050,
      pointerType: 'hand',
      pointerId: -100,
      button: 0,
      buttons: 1,
      pressure: 0.85,
      virtualDistance: 0.35,
    });
    expect(engine.isStrokeActive).toBe(true);

    engine.handleSyntheticPointerUp({
      clientX: 300,
      clientY: 260,
      timeStamp: 2080,
      pointerType: 'hand',
      pointerId: -100,
      buttons: 0,
      pressure: 0,
      virtualDistance: 0.35,
    });
    expect(engine.isStrokeActive).toBe(false);
    expect(engine.undoManager.undoCount).toBe(2);
  });
});

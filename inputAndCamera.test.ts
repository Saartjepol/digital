import { describe, expect, it, vi } from 'vitest';
import {
  computeEffectiveDistance,
  evaluateDistanceRadius,
  evaluatePressureCurve,
  InputNormalizer,
  resolveBarrelTwistRadians,
  type PointerEventLike,
} from '../src/engine/InputNormalizer';
import {
  CameraRig,
  clampPanOffset,
  computeBaseViewportSize,
  computeZoomCenteredPan,
  MAX_CANVAS_ZOOM,
  MIN_CANVAS_ZOOM,
  MIN_SCREEN_OVERLAP_FRACTION,
} from '../src/engine/CameraRig';
import {
  BackgroundStorage,
  computeCoverFitTransform,
  type StoredBackgroundRecord,
} from '../src/engine/BackgroundManager';
import {
  computeScissorRect,
  computeSegmentUvBounds,
  computeTouchedTileIndices,
  diffTileSnapshots,
  TILE_SIZE,
  type TileSnapshot,
} from '../src/engine/wall2d/WallCanvas2D';
import type { PressureCurve } from '../src/types/studio';

describe('InputNormalizer — Pure Curve & Mapping Helpers', () => {
  it('evaluateDistanceRadius computes linear, easeIn (t^1.8), symmetric easeInOut S-curve, and clamps out-of-range inputs', () => {
    const minR = 0.01;
    const maxR = 0.11;
    const midR = (minR + maxR) * 0.5;

    // Linear mode
    expect(evaluateDistanceRadius(0, minR, maxR, 'linear', 1.8)).toBeCloseTo(minR, 10);
    expect(evaluateDistanceRadius(0.5, minR, maxR, 'linear', 1.8)).toBeCloseTo(midR, 10);
    expect(evaluateDistanceRadius(1, minR, maxR, 'linear', 1.8)).toBeCloseTo(maxR, 10);
    // Custom linearFactor = 2.0 reaches maxR at distance01 = 0.5
    expect(evaluateDistanceRadius(0.25, minR, maxR, 'linear', 1.8, 2.0)).toBeCloseTo(midR, 10);
    expect(evaluateDistanceRadius(0.5, minR, maxR, 'linear', 1.8, 2.0)).toBeCloseTo(maxR, 10);

    // easeIn (t^1.8)
    for (const d of [0, 0.25, 0.5, 0.75, 1]) {
      const expected = minR + (maxR - minR) * Math.pow(d, 1.8);
      expect(evaluateDistanceRadius(d, minR, maxR, 'easeIn', 1.8)).toBeCloseTo(expected, 10);
    }

    // Symmetric easeInOut S-curve: 0.5 maps to exact midpoint and f(0.5 - delta) + f(0.5 + delta) === min + max
    expect(evaluateDistanceRadius(0.5, minR, maxR, 'easeInOut', 1.8)).toBeCloseTo(midR, 10);
    for (const delta of [0.1, 0.25, 0.4]) {
      const lo = evaluateDistanceRadius(0.5 - delta, minR, maxR, 'easeInOut', 1.8);
      const hi = evaluateDistanceRadius(0.5 + delta, minR, maxR, 'easeInOut', 1.8);
      expect(lo + hi).toBeCloseTo(minR + maxR, 10);
      expect(lo).toBeLessThan(midR);
      expect(hi).toBeGreaterThan(midR);
    }

    // Clamping outside [0, 1]
    for (const mode of ['linear', 'easeIn', 'easeInOut'] as const) {
      expect(evaluateDistanceRadius(-0.75, minR, maxR, mode, 1.8)).toBeCloseTo(minR, 10);
      expect(evaluateDistanceRadius(2.5, minR, maxR, mode, 1.8)).toBeCloseTo(maxR, 10);
    }
  });

  it('evaluatePressureCurve matches all 6 easing curves at 0, 0.5, and 1 (plus clamping and S-curve symmetry)', () => {
    const expectedAtHalf: Record<PressureCurve, number> = {
      linear: 0.5,
      easeIn: 0.25,
      easeInCubic: 0.125,
      easeInQuart: 0.0625,
      easeOut: 0.75,
      easeInOut: 0.5,
    };

    for (const [curve, midVal] of Object.entries(expectedAtHalf) as [PressureCurve, number][]) {
      expect(evaluatePressureCurve(0, curve)).toBeCloseTo(0, 10);
      expect(evaluatePressureCurve(0.5, curve)).toBeCloseTo(midVal, 10);
      expect(evaluatePressureCurve(1, curve)).toBeCloseTo(1, 10);

      // Out-of-range pressure clamping
      expect(evaluatePressureCurve(-0.5, curve)).toBe(0);
      expect(evaluatePressureCurve(1.5, curve)).toBe(1);
    }

    // Distinguish easeInOut from linear at 0.25 and 0.75
    expect(evaluatePressureCurve(0.25, 'easeInOut')).toBeCloseTo(0.125, 10);
    expect(evaluatePressureCurve(0.75, 'easeInOut')).toBeCloseTo(0.875, 10);
  });

  it('computeEffectiveDistance respects mouse vs pen and wide-on-press / close-on-press / independent modes', () => {
    const base = 0.4;

    // Mouse always ignores pressure across all modes
    for (const mode of ['wide-on-press', 'close-on-press', 'independent'] as const) {
      for (const p of [0, 0.25, 0.5, 0.85, 1.0]) {
        expect(computeEffectiveDistance(base, p, 'mouse', mode)).toBeCloseTo(base, 10);
      }
    }

    // Pen + independent holds base distance constant regardless of pressure
    for (const p of [0, 0.25, 0.5, 0.75, 1.0]) {
      expect(computeEffectiveDistance(base, p, 'pen', 'independent')).toBeCloseTo(base, 10);
    }

    // Pen + wide-on-press: increases distance monotonically with pressure (neutral at p = 0.5)
    const wideLow = computeEffectiveDistance(base, 0.0, 'pen', 'wide-on-press');
    const wideMid = computeEffectiveDistance(base, 0.5, 'pen', 'wide-on-press');
    const wideHigh = computeEffectiveDistance(base, 1.0, 'pen', 'wide-on-press');
    expect(wideLow).toBeCloseTo(base * 0.25, 10);
    expect(wideMid).toBeCloseTo(base, 10);
    expect(wideHigh).toBeCloseTo(1.0, 10);
    expect(wideLow).toBeLessThan(wideMid);
    expect(wideMid).toBeLessThan(wideHigh);

    // Pen + close-on-press: decreases distance monotonically with pressure (light = far/wide 1.0, hard = close/tight 0.0)
    const closeLight = computeEffectiveDistance(base, 0.0, 'pen', 'close-on-press');
    const closeMid = computeEffectiveDistance(base, 0.5, 'pen', 'close-on-press');
    const closeHard = computeEffectiveDistance(base, 1.0, 'pen', 'close-on-press');
    expect(closeLight).toBeCloseTo(1.0, 10);
    expect(closeMid).toBeCloseTo(base, 10);
    expect(closeHard).toBeCloseTo(0.0, 10);
    expect(closeLight).toBeGreaterThan(closeMid);
    expect(closeMid).toBeGreaterThan(closeHard);
  });

  it('resolveBarrelTwistRadians prioritizes native Wacom pen twist and falls back to stroke tangent + offset for mouse', () => {
    const tangent = Math.PI / 3;
    const offset = Math.PI / 6;

    // Pen with non-zero hardware twist uses native twist + offset
    const penTwist = resolveBarrelTwistRadians(90, 'pen', tangent, offset, false);
    expect(penTwist).toBeCloseTo(Math.PI / 2 + offset, 10);

    // Pen with explicit hardware twist at 0 deg still honors hardware 0 + offset (not tangent)
    const penZeroExplicit = resolveBarrelTwistRadians(0, 'pen', tangent, offset, true);
    expect(penZeroExplicit).toBeCloseTo(offset, 10);

    // Pen without hardware twist falls back to tangent + offset
    const penFallback = resolveBarrelTwistRadians(0, 'pen', tangent, offset, false);
    expect(penFallback).toBeCloseTo(tangent + offset, 10);

    // Mouse always ignores eventTwistDeg / hasExplicitTwist and follows tangent + offset
    expect(resolveBarrelTwistRadians(135, 'mouse', tangent, offset, true)).toBeCloseTo(
      tangent + offset,
      10,
    );
  });
});

describe('InputNormalizer — Coalesced Events, dt Clamping, Pressure Fallback & Velocity', () => {
  it('expands getCoalescedEvents() in order, applies viewport offset, clamps huge/zero dt, and smooths velocity', () => {
    const normalizer = new InputNormalizer({
      baseVirtualDistance: 0.4,
      mouseDefaultPressure: 0.85,
      velocitySmoothing: 0.5,
      viewportRect: { left: 100, top: 50, width: 1000, height: 500 },
    });

    const coalescedBatch: PointerEventLike[] = [
      { clientX: 100, clientY: 50, timeStamp: 1000, pointerType: 'mouse', pressure: 0.2, buttons: 1 },
      // Normal 10ms step: dx = 10px, dt = 0.01s -> instVelPx = 1000 px/s
      { clientX: 110, clientY: 50, timeStamp: 1010, pointerType: 'mouse', pressure: 0.2, buttons: 1 },
      // Zero dt duplicate timestamp -> clamped to MIN_DT_SEC = 0.0005s
      { clientX: 115, clientY: 50, timeStamp: 1010, pointerType: 'mouse', pressure: 0.2, buttons: 1 },
      // Huge 5000ms gap -> clamped to MAX_DT_SEC = 0.1s
      { clientX: 125, clientY: 50, timeStamp: 6010, pointerType: 'mouse', pressure: 0.2, buttons: 1 },
    ];

    const wrapperEvent: PointerEventLike = {
      clientX: 125,
      clientY: 50,
      timeStamp: 6010,
      pointerType: 'mouse',
      buttons: 1,
      getCoalescedEvents: () => coalescedBatch,
    };

    const samples = normalizer.normalizeEvent(wrapperEvent);
    expect(samples).toHaveLength(4);

    // Ordered positions with viewportRect.left / top subtracted
    expect(samples.map((s) => s.x)).toEqual([0, 10, 15, 25]);
    expect(samples.map((s) => s.y)).toEqual([0, 0, 0, 0]);
    expect(samples.map((s) => s.t)).toEqual([1000, 1010, 1010, 6010]);

    // dt clamping verification
    expect(samples[0].dt).toBe(0);
    expect(samples[1].dt).toBeCloseTo(0.01, 6);
    expect(samples[2].dt).toBeCloseTo(0.0005, 6);
    expect(samples[3].dt).toBeCloseTo(0.1, 6);

    // Mouse ignores raw event.pressure (0.2) and applies 0.85 fallback when pressed
    for (const s of samples) {
      expect(s.pointerType).toBe('mouse');
      expect(s.pressure).toBe(0.85);
      expect(s.virtualDistance).toBeCloseTo(0.4, 10);
    }

    // Exponentially smoothed velocity check:
    // s0: 0
    // s1: lerp(0, 10 / 0.01 = 1000, 0.5) = 500
    // s2: lerp(500, 5 / 0.0005 = 10000, 0.5) = 5250
    // s3: lerp(5250, 10 / 0.1 = 100, 0.5) = 2675
    expect(samples[0].velocity).toBe(0);
    expect(samples[1].velocity).toBeCloseTo(500, 4);
    expect(samples[2].velocity).toBeCloseTo(5250, 4);
    expect(samples[3].velocity).toBeCloseTo(2675, 4);
    expect(samples[1].velocityUv).toBeCloseTo(500 / 500, 6);
  });

  it('tracks pen pressure, tilt radians, hardware twist detection, and mouse hover (buttons = 0)', () => {
    const normalizer = new InputNormalizer({
      baseVirtualDistance: 0.4,
      wacomDistanceMode: 'close-on-press',
      viewportRect: { left: 0, top: 0, width: 1000, height: 500 },
    });

    // Unpressed mouse hover reports 0 pressure
    const [hover] = normalizer.normalizeEvent({
      clientX: 50,
      clientY: 50,
      timeStamp: 100,
      pointerType: 'mouse',
      buttons: 0,
    });
    expect(hover.pressure).toBe(0);

    normalizer.reset();

    // Pen event with hardware twist (90 deg) and tilt (30 deg, -45 deg)
    const [pen1] = normalizer.normalizeEvent({
      clientX: 100,
      clientY: 100,
      timeStamp: 200,
      pointerType: 'pen',
      pressure: 1.0,
      tiltX: 30,
      tiltY: -45,
      twist: 90,
      buttons: 1,
    });
    expect(normalizer.hardwareTwistDetected).toBe(true);
    expect(pen1.pressure).toBe(1.0);
    expect(pen1.virtualDistance).toBeCloseTo(0.0, 10); // close-on-press at p = 1.0
    expect(pen1.tiltX).toBeCloseTo((30 * Math.PI) / 180, 10);
    expect(pen1.tiltY).toBeCloseTo((-45 * Math.PI) / 180, 10);
    expect(pen1.twist).toBeCloseTo(Math.PI / 2, 10);

    // Subsequent pen event rotated back to 0 deg still uses hardware twist (0 rad), not stroke tangent
    const [pen2] = normalizer.normalizeEvent({
      clientX: 100,
      clientY: 200, // vertical tangent (+PI/2)
      timeStamp: 216,
      pointerType: 'pen',
      pressure: 0.0,
      twist: 0,
      buttons: 1,
    });
    expect(pen2.twist).toBeCloseTo(0, 10);
    expect(pen2.virtualDistance).toBeCloseTo(1.0, 10); // close-on-press at p = 0.0

    normalizer.reset();
    expect(normalizer.hardwareTwistDetected).toBe(false);
    expect(normalizer.lastSample).toBeNull();
  });
});

describe('CameraRig — Pan Clamping, Zoom-Centered Pivot & Screen-to-Wall UV Mapping', () => {
  it('clampPanOffset guarantees at least MIN_SCREEN_OVERLAP_FRACTION (20%) overlap at 1x, 2x, 4x across wide & narrow viewports', () => {
    const wallAspect = 16 / 9;
    const viewAspects = [21 / 9, 16 / 9, 4 / 3, 4 / 5]; // wide, matching, standard, narrow portrait
    const zooms = [1.0, 2.0, 4.0];

    for (const viewAspect of viewAspects) {
      const baseView = computeBaseViewportSize(viewAspect, wallAspect);
      for (const zoom of zooms) {
        const clampedPos = clampPanOffset(999, 999, zoom, viewAspect, wallAspect);
        const clampedNeg = clampPanOffset(-999, -999, zoom, viewAspect, wallAspect);

        // Symmetric clamp bounds
        expect(clampedPos.panX).toBeCloseTo(-clampedNeg.panX, 10);
        expect(clampedPos.panY).toBeCloseTo(-clampedNeg.panY, 10);

        // Scaled-canvas geometry verification:
        // Scaled canvas spans [-canvasW/2, +canvasW/2] while viewport spans [-panX - screenW/2, -panX + screenW/2]
        const canvasW = wallAspect * zoom;
        const canvasH = 1.0 * zoom;
        const overlapX =
          Math.min(canvasW * 0.5, -clampedPos.panX + baseView.width * 0.5) -
          Math.max(-canvasW * 0.5, -clampedPos.panX - baseView.width * 0.5);
        const overlapY =
          Math.min(canvasH * 0.5, -clampedPos.panY + baseView.height * 0.5) -
          Math.max(-canvasH * 0.5, -clampedPos.panY - baseView.height * 0.5);

        const expectedMinOverlapX = MIN_SCREEN_OVERLAP_FRACTION * Math.min(baseView.width, canvasW);
        const expectedMinOverlapY = MIN_SCREEN_OVERLAP_FRACTION * Math.min(baseView.height, canvasH);

        expect(overlapX).toBeGreaterThanOrEqual(expectedMinOverlapX - 1e-6);
        expect(overlapY).toBeGreaterThanOrEqual(expectedMinOverlapY - 1e-6);
      }
    }
  });

  it('computeZoomCenteredPan scales pan by newZoom/oldZoom so screen-center canvas point stays stationary', () => {
    const startPanX = 0.32;
    const startPanY = -0.18;

    const at2x = computeZoomCenteredPan(startPanX, startPanY, 1.0, 2.0);
    expect(at2x.panX).toBeCloseTo(startPanX * 2.0, 10);
    expect(at2x.panY).toBeCloseTo(startPanY * 2.0, 10);
    expect(at2x.panX / 2.0).toBeCloseTo(startPanX / 1.0, 10);
    expect(at2x.panY / 2.0).toBeCloseTo(startPanY / 1.0, 10);

    const at4x = computeZoomCenteredPan(at2x.panX, at2x.panY, 2.0, 4.0);
    expect(at4x.panX / 4.0).toBeCloseTo(startPanX / 1.0, 10);
    expect(at4x.panY / 4.0).toBeCloseTo(startPanY / 1.0, 10);

    // Clamps newZoom to [MIN_CANVAS_ZOOM, MAX_CANVAS_ZOOM]
    const overMax = computeZoomCenteredPan(startPanX, startPanY, 1.0, 10.0);
    expect(overMax.panX).toBeCloseTo(startPanX * MAX_CANVAS_ZOOM, 10);
    const underMin = computeZoomCenteredPan(at2x.panX, at2x.panY, 2.0, 0.25);
    expect(underMin.panX).toBeCloseTo((at2x.panX * MIN_CANVAS_ZOOM) / 2.0, 10);
  });

  it('CameraRig.screenToWallUv keeps center invariant across 1x/2x/4x zoom (both centered and panned) and shifts naturally on pan', () => {
    const rig = new CameraRig({ wallAspect: 16 / 9, viewWidth: 1600, viewHeight: 900 });

    // Center maps to (0.5, 0.5) at 1x, 2x, 4x
    for (const z of [1.0, 2.0, 4.0]) {
      rig.setZoom(z);
      const center = rig.screenToWallUv(0.5, 0.5);
      expect(center.u).toBeCloseTo(0.5, 10);
      expect(center.v).toBeCloseTo(0.5, 10);
      expect(center.inside).toBe(true);
    }

    // Reset to 1x and verify corners (top-left -> u=0,v=1; bottom-right -> u=1,v=0)
    rig.reset2DView();
    const topLeft = rig.screenToWallUv(0, 0);
    expect(topLeft.u).toBeCloseTo(0, 10);
    expect(topLeft.v).toBeCloseTo(1, 10);
    expect(topLeft.inside).toBe(true);

    const bottomRight = rig.screenToWallUv(1, 1);
    expect(bottomRight.u).toBeCloseTo(1, 10);
    expect(bottomRight.v).toBeCloseTo(0, 10);
    expect(bottomRight.inside).toBe(true);

    // Panning canvas right (+deltaNormX) moves left side of wall toward screen center (smaller u)
    // Panning canvas down (+deltaNormY) moves top side of wall toward screen center (larger v)
    rig.panByScreenDelta(0.15, 0.1);
    const afterPan = rig.screenToWallUv(0.5, 0.5);
    expect(afterPan.u).toBeCloseTo(0.5 - 0.15, 6);
    expect(afterPan.v).toBeCloseTo(0.5 + 0.1, 6);

    // Zooming in and out while panned keeps the screen-center wall UV stationary!
    rig.setZoom(2.0, true);
    const centerAt2x = rig.screenToWallUv(0.5, 0.5);
    expect(centerAt2x.u).toBeCloseTo(afterPan.u, 6);
    expect(centerAt2x.v).toBeCloseTo(afterPan.v, 6);

    rig.setZoom(4.0, true);
    const centerAt4x = rig.screenToWallUv(0.5, 0.5);
    expect(centerAt4x.u).toBeCloseTo(afterPan.u, 6);
    expect(centerAt4x.v).toBeCloseTo(afterPan.v, 6);

    rig.setZoom(1.5, true);
    const centerAt1_5x = rig.screenToWallUv(0.5, 0.5);
    expect(centerAt1_5x.u).toBeCloseTo(afterPan.u, 6);
    expect(centerAt1_5x.v).toBeCloseTo(afterPan.v, 6);

    // Coordinates outside the wall report inside: false
    rig.reset2DView();
    expect(rig.screenToWallUv(-0.2, 0.5).inside).toBe(false);
    expect(rig.screenToWallUv(1.2, 0.5).inside).toBe(false);

    rig.dispose();
  });
});

describe('BackgroundManager & WallCanvas2D — Pure Helpers', () => {
  it('computeCoverFitTransform produces centered, distortion-free cover-fit transforms for wider, taller, and identical aspect ratios', () => {
    // Wider image (32:9) on 16:9 surface -> crops sides symmetrically
    const wider = computeCoverFitTransform(3200, 900, 1600, 900);
    expect(wider.repeatX).toBeCloseTo(0.5, 10);
    expect(wider.repeatY).toBeCloseTo(1.0, 10);
    expect(wider.offsetX).toBeCloseTo(0.25, 10);
    expect(wider.offsetY).toBeCloseTo(0.0, 10);
    // Zero stretching check: sampled region aspect equals surface aspect
    expect((wider.repeatX * 3200) / (wider.repeatY * 900)).toBeCloseTo(1600 / 900, 10);

    // Taller image (1:2) on 16:9 surface -> crops top/bottom symmetrically
    const taller = computeCoverFitTransform(800, 1600, 1600, 900);
    const expectedRepeatY = 0.5 / (16 / 9);
    expect(taller.repeatX).toBeCloseTo(1.0, 10);
    expect(taller.repeatY).toBeCloseTo(expectedRepeatY, 10);
    expect(taller.offsetX).toBeCloseTo(0.0, 10);
    expect(taller.offsetY).toBeCloseTo((1.0 - expectedRepeatY) * 0.5, 10);
    expect((taller.repeatX * 800) / (taller.repeatY * 1600)).toBeCloseTo(1600 / 900, 10);

    // Identical aspect ratio -> identity UV transform
    const same = computeCoverFitTransform(1920, 1080, 1600, 900);
    expect(same).toEqual({ repeatX: 1.0, repeatY: 1.0, offsetX: 0.0, offsetY: 0.0 });

    // Degenerate zero dimensions fall back cleanly without NaN
    const safe = computeCoverFitTransform(0, 0, 1600, 900);
    expect(Number.isFinite(safe.repeatX)).toBe(true);
    expect(Number.isFinite(safe.repeatY)).toBe(true);
  });

  it('BackgroundStorage saves, lists in chronological order, gets, removes, and clears using in-memory fallback', async () => {
    vi.stubGlobal('indexedDB', undefined);
    try {
      const storage = new BackgroundStorage('test-db', 'test-store');

      expect(await storage.list()).toEqual([]);

      const recB: StoredBackgroundRecord = {
        id: 'bg-b',
        name: 'Brick Custom',
        dataUrl: 'data:image/png;base64,BBBB',
        width: 1920,
        height: 1080,
        createdAt: 2000,
      };
      const recA: StoredBackgroundRecord = {
        id: 'bg-a',
        name: 'Concrete Custom',
        dataUrl: 'data:image/png;base64,AAAA',
        width: 1024,
        height: 768,
        createdAt: 1000,
      };

      await storage.save(recB);
      await storage.save(recA);

      // List returns records sorted ascending by createdAt
      const listed = await storage.list();
      expect(listed.map((r) => r.id)).toEqual(['bg-a', 'bg-b']);

      // Get retrieves individual record and returns undefined for missing id
      expect(await storage.get('bg-a')).toEqual(recA);
      expect(await storage.get('non-existent')).toBeUndefined();

      // Overwriting existing id updates record without duplicating
      const recAUpdated: StoredBackgroundRecord = { ...recA, name: 'Concrete v2' };
      await storage.save(recAUpdated);
      expect((await storage.get('bg-a'))?.name).toBe('Concrete v2');
      expect(await storage.list()).toHaveLength(2);

      // Remove deletes only the targeted record
      await storage.remove('bg-a');
      expect(await storage.get('bg-a')).toBeUndefined();
      expect((await storage.list()).map((r) => r.id)).toEqual(['bg-b']);

      // Clear empties all records
      await storage.clear();
      expect(await storage.list()).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('computeTouchedTileIndices covers exact tiles, handles edge tile truncation, and clamps/rejects invalid bounds', () => {
    const W = 2048;
    const H = 1152; // 4 full 256px rows (1024) + 1 partial 128px row

    // Single tile strictly inside tile (0, 0)
    const single = computeTouchedTileIndices(
      { minU: 0.01, minV: 0.01, maxU: 0.05, maxV: 0.05 },
      W,
      H,
      TILE_SIZE,
    );
    expect(single).toEqual([
      { key: '0,0', tx: 0, ty: 0, x: 0, y: 0, width: 256, height: 256 },
    ]);

    // Straddling tile seam x=256 and y=256 -> exactly 4 tiles
    const seam = computeTouchedTileIndices(
      { minU: 250 / W, minV: 250 / H, maxU: 260 / W, maxV: 260 / H },
      W,
      H,
      TILE_SIZE,
    );
    expect(seam.map((t) => t.key)).toEqual(['0,0', '1,0', '0,1', '1,1']);

    // Full canvas (including out-of-range UV clamping) covers 8 x 5 = 40 tiles with exact total area = W * H
    const full = computeTouchedTileIndices(
      { minU: -0.5, minV: -0.5, maxU: 1.5, maxV: 1.5 },
      W,
      H,
      TILE_SIZE,
    );
    expect(full).toHaveLength(8 * 5);
    const topEdgeTiles = full.filter((t) => t.ty === 4);
    expect(topEdgeTiles).toHaveLength(8);
    for (const tile of topEdgeTiles) {
      expect(tile.y).toBe(1024);
      expect(tile.height).toBe(128); // 1152 - 1024
    }
    const totalArea = full.reduce((sum, t) => sum + t.width * t.height, 0);
    expect(totalArea).toBe(W * H);

    // Degenerate / empty bounds or zero dimensions return empty array
    expect(computeTouchedTileIndices({ minU: 0.5, minV: 0.5, maxU: 0.5, maxV: 0.8 }, W, H)).toEqual(
      [],
    );
    expect(computeTouchedTileIndices({ minU: 0.6, minV: 0.2, maxU: 0.4, maxV: 0.8 }, W, H)).toEqual(
      [],
    );
    expect(computeTouchedTileIndices({ minU: 0, minV: 0, maxU: 1, maxV: 1 }, 0, H)).toEqual([]);
  });

  it('computeSegmentUvBounds & computeScissorRect compute conservative aspect-scaled bounds and clamped pixel rects', () => {
    const aspect = 2.0;
    const radius = 0.1; // padV = 0.145, padU = 0.0725
    const seg = computeSegmentUvBounds({ u: 0.2, v: 0.3 }, { u: 0.5, v: 0.4 }, radius, aspect);
    expect(seg.minU).toBeCloseTo(0.2 - 0.145 / 2, 10);
    expect(seg.maxU).toBeCloseTo(0.5 + 0.145 / 2, 10);
    expect(seg.minV).toBeCloseTo(0.3 - 0.145, 10);
    expect(seg.maxV).toBeCloseTo(0.4 + 0.145, 10);

    // Clamps to [0, 1] near canvas corners
    const corner = computeSegmentUvBounds({ u: 0.01, v: 0.99 }, { u: 0.02, v: 0.98 }, 0.2, aspect);
    expect(corner.minU).toBe(0);
    expect(corner.maxV).toBe(1);

    // Scissor rect with padding clamped to canvas bounds
    const rect = computeScissorRect(
      { minU: 0.25, minV: 0.5, maxU: 0.5, maxV: 0.75 },
      1000,
      500,
      4,
    );
    expect(rect).toEqual({
      x: 246,
      y: 246,
      width: 258,
      height: 133,
    });

    // Edge clamping prevents negative coords or exceeding width/height
    const edgeRect = computeScissorRect({ minU: 0, minV: 0, maxU: 1, maxV: 1 }, 1000, 500, 10);
    expect(edgeRect).toEqual({ x: 0, y: 0, width: 1000, height: 500 });

    // Empty / degenerate UV bounds return null
    expect(computeScissorRect({ minU: 0.5, minV: 0.2, maxU: 0.5, maxV: 0.8 }, 1000, 500)).toBeNull();
    expect(computeScissorRect({ minU: 0, minV: 0, maxU: 1, maxV: 1 }, 0, 500)).toBeNull();
  });

  it('diffTileSnapshots pairs matching tiles regardless of order, skips unmatched keys, and preserves before/after pixel diffs', () => {
    const makeSnap = (tx: number, ty: number, fillByte: number): TileSnapshot => ({
      key: `${tx},${ty}`,
      tx,
      ty,
      x: tx * 4,
      y: ty * 4,
      width: 4,
      height: 4,
      pixels: new Uint8Array(4 * 4 * 4).fill(fillByte),
    });

    const before = [makeSnap(0, 0, 0), makeSnap(1, 0, 10), makeSnap(2, 0, 20)];
    // Intentionally reversed order, missing (2,0), extra unmatched (3,0)
    const after = [makeSnap(3, 0, 99), makeSnap(1, 0, 150), makeSnap(0, 0, 255)];

    const diffs = diffTileSnapshots(before, after);
    expect(diffs).toHaveLength(2);
    expect(diffs.map((d) => d.key)).toEqual(['0,0', '1,0']);

    expect(diffs[0].before[0]).toBe(0);
    expect(diffs[0].after[0]).toBe(255);
    expect(diffs[1].before[0]).toBe(10);
    expect(diffs[1].after[0]).toBe(150);
  });
});

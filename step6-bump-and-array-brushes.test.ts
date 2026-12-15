import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/svelte';
import { tick } from 'svelte';
import {
  BackgroundManager,
  computeCoverFitTransform,
  computeLightDirection,
} from '../src/engine/BackgroundManager';
import { WALL_BACKDROP_FRAG_GLSL, WALL_DISPLAY_FRAG_GLSL } from '../src/engine/shaders';
import {
  buildFurBristleData,
  buildMultiSketchData,
  buildNeighborWebData,
  buildPatternStripeGeometry,
  buildPlexusStrokeData,
  buildShapeCirclesData,
  buildWallRidgeGeometryData,
  type ArrayBrushSample,
  type PlexusPoolVertex,
} from '../src/engine/arraybrushes/arrayBrushMath';
import { WallArrayOverlay } from '../src/engine/arraybrushes/WallArrayOverlay';
import { UndoManager } from '../src/engine/UndoManager';
import {
  cloneExploratoryBrushSettings,
  DEFAULT_BACKGROUNDS,
  DEFAULT_EXPLORATORY_BRUSH_SETTINGS,
  EXPLORATORY_BRUSH_LIST,
} from '../src/state/brushPresets';
import { createStudioState } from '../src/state/studioState.svelte';
import type { ExploratoryBrushId } from '../src/types/studio';
import MasterDrawingMenu from '../src/ui/MasterDrawingMenu.svelte';
import { BrainstormLab } from '../src/ui/BrainstormLab';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(THIS_DIR, '..', 'public');

function resolvePublicFile(assetUrl: string): string {
  return path.resolve(PUBLIC_DIR, assetUrl.replace(/^\/+/, ''));
}

function makeSample(
  x: number,
  y: number,
  t: number,
  pressure = 0.75,
  virtualDistance = 0.5,
  twist = 0,
): ArrayBrushSample {
  return {
    x,
    y,
    u: x + 0.5,
    v: y + 0.5,
    pressure,
    virtualDistance,
    twist,
    t,
  };
}

function makeCurvedStroke(
  count: number,
  startX = -0.35,
  endX = 0.35,
  ampY = 0.08,
  pressure = 0.75,
  virtualDistance = 0.5,
): ArrayBrushSample[] {
  const out: ArrayBrushSample[] = [];
  for (let i = 0; i < count; i++) {
    const frac = count <= 1 ? 0 : i / (count - 1);
    const x = startX + (endX - startX) * frac;
    const y = Math.sin(frac * Math.PI * 2) * ampY;
    out.push(makeSample(x, y, i * 16, pressure, virtualDistance));
  }
  return out;
}

function assertAllFinite(arr: ArrayLike<number>, label: string): void {
  for (let i = 0; i < arr.length; i++) {
    expect(Number.isFinite(arr[i]), `${label}[${i}] must be finite`).toBe(true);
  }
}

describe('Step 6 — Normal-Mapped Wall Assets, BackgroundManager & Lighting Math', () => {
  it('verifies all 6 WallsWithNormals pairs (*_S.jpg and *_N.jpg) exist under public/assets/backgrounds/normals/, are non-empty, and pass JPEG magic-header checks (FF D8 FF)', () => {
    const expectedPairs: ReadonlyArray<{ albedo: string; normal: string }> = [
      { albedo: 'CastleBricks_S.jpg', normal: 'CastleBricks_N.jpg' },
      { albedo: 'RedBricks_S_0.jpg', normal: 'RedBricks_N_0.jpg' },
      { albedo: 'GreyRough_S.jpg', normal: 'GreyRough_N.jpg' },
      { albedo: 'White_S.jpg', normal: 'White_N.jpg' },
      { albedo: 'TanWithOldPaint_S.jpg', normal: 'TanWithOldPaint_N.jpg' },
      { albedo: 'Chunky_S.jpg', normal: 'Chunky_N.jpg' },
    ];

    const normalsDir = path.resolve(PUBLIC_DIR, 'assets', 'backgrounds', 'normals');
    expect(fs.existsSync(normalsDir)).toBe(true);

    for (const pair of expectedPairs) {
      for (const fileName of [pair.albedo, pair.normal]) {
        const fullPath = path.resolve(normalsDir, fileName);
        expect(fs.existsSync(fullPath), `Missing normal-wall asset: ${fileName}`).toBe(true);

        const stat = fs.statSync(fullPath);
        expect(stat.size, `Empty normal-wall asset: ${fileName}`).toBeGreaterThan(1024);

        const fd = fs.openSync(fullPath, 'r');
        try {
          const header = Buffer.alloc(3);
          const bytesRead = fs.readSync(fd, header, 0, 3, 0);
          expect(bytesRead).toBe(3);
          expect([header[0], header[1], header[2]], `${fileName} must start with JPEG FF D8 FF`).toEqual([
            0xff, 0xd8, 0xff,
          ]);
        } finally {
          fs.closeSync(fd);
        }
      }
    }
  });

  it('marks black-wall and solid-black with isVoid === true in DEFAULT_BACKGROUNDS and wires valid normalUrls on all 6 bump walls', () => {
    expect(DEFAULT_BACKGROUNDS).toHaveLength(13);

    const blackWall = DEFAULT_BACKGROUNDS.find((bg) => bg.id === 'black-wall');
    const solidBlack = DEFAULT_BACKGROUNDS.find((bg) => bg.id === 'solid-black');
    expect(blackWall?.isVoid).toBe(true);
    expect(solidBlack?.isVoid).toBe(true);

    const voidIds = DEFAULT_BACKGROUNDS.filter((bg) => bg.isVoid === true).map((bg) => bg.id);
    expect(voidIds).toEqual(['black-wall', 'solid-black']);

    const bumpWalls = DEFAULT_BACKGROUNDS.filter((bg) => Boolean(bg.normalUrl));
    expect(bumpWalls).toHaveLength(6);

    for (const bg of bumpWalls) {
      expect(bg.url.startsWith('/assets/backgrounds/normals/')).toBe(true);
      expect(bg.normalUrl!.startsWith('/assets/backgrounds/normals/')).toBe(true);
      expect(bg.normalUrl).not.toBe(bg.url);
      expect(bg.isVoid).not.toBe(true);
      expect(fs.existsSync(resolvePublicFile(bg.url))).toBe(true);
      expect(fs.existsSync(resolvePublicFile(bg.normalUrl!))).toBe(true);
    }
  });

  it('computeLightDirection returns unit vectors with positive Z and matches trig expectations at (0, 45), (90, 45), and (0, 90)', () => {
    const SQRT1_2 = Math.SQRT1_2;

    // (azimuth = 0° => +Y top, elevation = 45°)
    const l0_45 = computeLightDirection(0, 45);
    expect(Math.hypot(l0_45.x, l0_45.y, l0_45.z)).toBeCloseTo(1, 6);
    expect(l0_45.x).toBeCloseTo(0, 6);
    expect(l0_45.y).toBeCloseTo(SQRT1_2, 6);
    expect(l0_45.z).toBeCloseTo(SQRT1_2, 6);
    expect(l0_45.z).toBeGreaterThan(0);

    // (azimuth = +90° => +X right, elevation = 45°)
    const l90_45 = computeLightDirection(90, 45);
    expect(Math.hypot(l90_45.x, l90_45.y, l90_45.z)).toBeCloseTo(1, 6);
    expect(l90_45.x).toBeCloseTo(SQRT1_2, 6);
    expect(l90_45.y).toBeCloseTo(0, 6);
    expect(l90_45.z).toBeCloseTo(SQRT1_2, 6);

    // (azimuth = 0°, elevation = 90° => clamped to 89.9°, almost straight frontal +Z)
    const l0_90 = computeLightDirection(0, 90);
    const el899Rad = (89.9 * Math.PI) / 180;
    expect(Math.hypot(l0_90.x, l0_90.y, l0_90.z)).toBeCloseTo(1, 6);
    expect(l0_90.x).toBeCloseTo(0, 6);
    expect(l0_90.y).toBeCloseTo(Math.cos(el899Rad), 6);
    expect(l0_90.z).toBeCloseTo(Math.sin(el899Rad), 6);
    expect(l0_90.z).toBeGreaterThan(0.999);

    // Sweep arbitrary/edge angles and NaN fallbacks: always normalized with positive Z
    const testCases: ReadonlyArray<[number, number]> = [
      [-180, 10],
      [-90, 30],
      [135, 65],
      [35, 0],
      [35, -40],
      [Number.NaN, Number.NaN],
    ];
    for (const [az, el] of testCases) {
      const dir = computeLightDirection(az, el);
      expect(Number.isFinite(dir.x) && Number.isFinite(dir.y) && Number.isFinite(dir.z)).toBe(true);
      expect(Math.hypot(dir.x, dir.y, dir.z)).toBeCloseTo(1, 6);
      expect(dir.z).toBeGreaterThan(0);
    }
  });

  it('WALL_BACKDROP_FRAG_GLSL and WALL_DISPLAY_FRAG_GLSL contain zero unresolved // @include directives and declare normal-map & bump-lighting uniforms', () => {
    expect(WALL_BACKDROP_FRAG_GLSL).not.toContain('// @include');
    expect(WALL_DISPLAY_FRAG_GLSL).not.toContain('// @include');

    // Included helper from pigmentMix.glsl must be present in both
    expect(WALL_BACKDROP_FRAG_GLSL).toContain('dgwLinearToSrgb');
    expect(WALL_DISPLAY_FRAG_GLSL).toContain('dgwLinearToSrgb');

    // Wall backdrop shader uniforms
    expect(WALL_BACKDROP_FRAG_GLSL).toMatch(/uniform\s+sampler2D\s+uNormalTex\s*;/);
    expect(WALL_BACKDROP_FRAG_GLSL).toMatch(/uniform\s+float\s+uHasNormal\s*;/);
    expect(WALL_BACKDROP_FRAG_GLSL).toMatch(/uniform\s+vec4\s+uUvTransform\s*;/);
    expect(WALL_BACKDROP_FRAG_GLSL).toMatch(/uniform\s+float\s+uBumpStrength\s*;/);
    expect(WALL_BACKDROP_FRAG_GLSL).toMatch(/uniform\s+vec3\s+uLightDir\s*;/);

    // Wall display shader uniforms (exact names requested for paint relief compositing)
    expect(WALL_DISPLAY_FRAG_GLSL).toMatch(/uniform\s+sampler2D\s+uNormalTex\s*;/);
    expect(WALL_DISPLAY_FRAG_GLSL).toMatch(/uniform\s+vec4\s+uNormalUvTransform\s*;/);
    expect(WALL_DISPLAY_FRAG_GLSL).toMatch(/uniform\s+float\s+uHasNormalMap\s*;/);
    expect(WALL_DISPLAY_FRAG_GLSL).toMatch(/uniform\s+float\s+uBumpStrength\s*;/);
    expect(WALL_DISPLAY_FRAG_GLSL).toMatch(/uniform\s+vec3\s+uLightDir\s*;/);
  });

  it('BackgroundManager synchronizes cover-fit transforms across albedo & normal textures, clamps bump lighting, and toggles void grain suppression', () => {
    const manager = new BackgroundManager(16 / 9);
    try {
      const albedo = new THREE.DataTexture(new Uint8Array([200, 120, 80, 255]), 1, 1);
      const normal = new THREE.DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1);

      manager.setTexture(albedo, 1024, 1024, true, normal, true, false);
      const expectedFit = computeCoverFitTransform(1024, 1024, 16 / 9, 1.0);
      const info = manager.getCurrentNormalInfo();

      expect(info.hasNormal).toBe(true);
      expect(info.texture).toBe(normal);
      expect(normal.colorSpace).toBe(THREE.NoColorSpace);
      expect(info.repeatX).toBeCloseTo(expectedFit.repeatX, 6);
      expect(info.repeatY).toBeCloseTo(expectedFit.repeatY, 6);
      expect(info.offsetX).toBeCloseTo(expectedFit.offsetX, 6);
      expect(info.offsetY).toBeCloseTo(expectedFit.offsetY, 6);
      expect(manager.material.uniforms.uHasNormal.value).toBe(1.0);

      // Bump strength clamping & light vector uniform sync
      manager.setBumpLighting(3.5, 90, 45);
      expect(manager.bumpStrength).toBe(2.0);
      expect(manager.material.uniforms.uBumpStrength.value).toBe(2.0);
      const uLight = manager.material.uniforms.uLightDir.value as THREE.Vector3;
      expect(uLight.length()).toBeCloseTo(1, 6);
      expect(uLight.x).toBeCloseTo(Math.SQRT1_2, 6);

      // Void background grain suppression
      const darkTex = new THREE.DataTexture(new Uint8Array([12, 12, 12, 255]), 1, 1);
      manager.setTexture(darkTex, 1920, 1080, true, null, false, true);
      expect(manager.isVoid).toBe(true);
      expect(manager.material.uniforms.uHasAlbedo.value).toBe(1.0);

      manager.setVoidGrainSuppressed(true);
      expect(manager.material.uniforms.uHasAlbedo.value).toBe(0.0);

      manager.setVoidGrainSuppressed(false);
      expect(manager.material.uniforms.uHasAlbedo.value).toBe(1.0);
    } finally {
      manager.dispose();
    }
  });
});

describe('Step 6 — All 7 Exploratory Array & 3D Wall/Void Brush Generators (arrayBrushMath.ts)', () => {
  it('buildPlexusStrokeData emits vertices, distance-bounded wireframe links, deduplicated translucent triangles, star nodes, deeper Z spread in Black Void mode, and pool-based cross-stroke connections', () => {
    const opts = {
      ...DEFAULT_EXPLORATORY_BRUSH_SETTINGS.plexus,
      connectRadius: 0.2,
      maxConnections: 6,
      maxTrianglesPerVertex: 4,
      triangleOpacity: 0.28,
      zRelief: 0.08,
    };

    // 10 clustered points spanning enough area to exercise noise relief & triangles
    const points: ArrayBrushSample[] = [
      makeSample(-0.18, -0.06, 0, 0.8),
      makeSample(-0.12, 0.04, 16, 0.7),
      makeSample(-0.06, -0.04, 32, 0.9),
      makeSample(0.0, 0.05, 48, 0.6),
      makeSample(0.06, -0.05, 64, 0.85),
      makeSample(0.12, 0.04, 80, 0.75),
      makeSample(0.18, -0.03, 96, 0.8),
      makeSample(0.04, 0.01, 112, 0.95),
      makeSample(-0.04, 0.02, 128, 0.65),
      makeSample(0.1, -0.01, 144, 0.8),
    ];

    const wallData = buildPlexusStrokeData(points, [], opts, '#38bdf8', false, 1337);
    const voidData = buildPlexusStrokeData(points, [], opts, '#38bdf8', true, 1337);

    expect(wallData.nodeCount).toBe(points.length);
    expect(wallData.addedVertices).toHaveLength(points.length);
    expect(wallData.nodePositions).toHaveLength(points.length * 3);
    expect(wallData.nodeColors).toHaveLength(points.length * 4);
    expect(wallData.nodeSizes).toHaveLength(points.length);
    expect(wallData.segmentCount).toBeGreaterThan(0);
    expect(wallData.triangleCount).toBeGreaterThan(0);

    assertAllFinite(wallData.nodePositions, 'plexus.nodePositions');
    assertAllFinite(wallData.nodeColors, 'plexus.nodeColors');
    assertAllFinite(wallData.nodeSizes, 'plexus.nodeSizes');
    assertAllFinite(wallData.linePositions, 'plexus.linePositions');
    assertAllFinite(wallData.lineColors, 'plexus.lineColors');
    assertAllFinite(wallData.trianglePositions, 'plexus.trianglePositions');
    assertAllFinite(wallData.triangleColors, 'plexus.triangleColors');

    // Every emitted wireframe edge must satisfy weighted distance < connectRadius
    for (let s = 0; s < wallData.segmentCount; s++) {
      const o = s * 6;
      const dx = wallData.linePositions[o] - wallData.linePositions[o + 3];
      const dy = wallData.linePositions[o + 1] - wallData.linePositions[o + 4];
      const dz = (wallData.linePositions[o + 2] - wallData.linePositions[o + 5]) * 0.35;
      const weightedDist = Math.hypot(dx, dy, dz);
      expect(weightedDist).toBeLessThan(opts.connectRadius + 1e-6);
    }

    // Deduplicated translucent triangles: no repeated unordered vertex triples, alpha in (0, 1)
    const seenTris = new Set<string>();
    for (let t = 0; t < wallData.triangleCount; t++) {
      const po = t * 9;
      const verts = [
        `${wallData.trianglePositions[po].toFixed(5)},${wallData.trianglePositions[po + 1].toFixed(5)},${wallData.trianglePositions[po + 2].toFixed(5)}`,
        `${wallData.trianglePositions[po + 3].toFixed(5)},${wallData.trianglePositions[po + 4].toFixed(5)},${wallData.trianglePositions[po + 5].toFixed(5)}`,
        `${wallData.trianglePositions[po + 6].toFixed(5)},${wallData.trianglePositions[po + 7].toFixed(5)},${wallData.trianglePositions[po + 8].toFixed(5)}`,
      ].sort();
      const key = verts.join('|');
      expect(seenTris.has(key), `Duplicate plexus triangle detected: ${key}`).toBe(false);
      seenTris.add(key);

      const alpha = wallData.triangleColors[t * 12 + 3];
      expect(alpha).toBeGreaterThan(0);
      expect(alpha).toBeLessThanOrEqual(opts.triangleOpacity + 1e-5);
    }

    // Black Void mode gives strictly deeper Z relief & wider Z spread than Wall mode
    const wallZs = wallData.addedVertices.map((v) => v.z);
    const voidZs = voidData.addedVertices.map((v) => v.z);
    const wallSpread = Math.max(...wallZs) - Math.min(...wallZs);
    const voidSpread = Math.max(...voidZs) - Math.min(...voidZs);
    expect(voidSpread).toBeGreaterThan(wallSpread * 1.9);
    for (let i = 0; i < points.length; i++) {
      expect(voidZs[i]).toBeGreaterThan(wallZs[i]);
    }

    // Cross-stroke connection: passing existingPool connects to prior vertices, while [] isolates
    const secondStroke = [makeSample(-0.15, 0.0, 200), makeSample(0.05, 0.0, 216)];
    const isolated = buildPlexusStrokeData(secondStroke, [], opts, '#f43f5e', false, 2025);
    const connected = buildPlexusStrokeData(
      secondStroke,
      wallData.addedVertices as PlexusPoolVertex[],
      opts,
      '#f43f5e',
      false,
      2025,
    );
    expect(isolated.segmentCount).toBe(0); // two points are 0.20 apart >= connectRadius (0.20)
    expect(connected.segmentCount).toBeGreaterThan(isolated.segmentCount);
    expect(connected.triangleCount).toBeGreaterThan(0);

    // Single isolated point forms 0 links and 0 triangles
    const single = buildPlexusStrokeData([makeSample(0, 0, 0)], [], opts, '#38bdf8', false, 1337);
    expect(single.segmentCount).toBe(0);
    expect(single.triangleCount).toBe(0);
  });

  it('buildNeighborWebData connects nearby points with distance-faded alpha in "neighbor" mode and connects across historyWindow in "all-points" mode', () => {
    const stroke = makeCurvedStroke(10, -0.25, 0.25, 0.03);

    // 1. Harmony "neighbor" mode
    const neighborOpts = {
      ...DEFAULT_EXPLORATORY_BRUSH_SETTINGS['neighbor-web'],
      mode: 'neighbor' as const,
      connectRadius: 0.16,
      maxConnections: 12,
      lineOpacity: 0.8,
    };
    const neighborData = buildNeighborWebData(stroke, [], neighborOpts, '#ffffff');
    expect(neighborData.addedPoints).toHaveLength(stroke.length);
    expect(neighborData.segmentCount).toBeGreaterThan(0);
    assertAllFinite(neighborData.linePositions, 'neighborWeb.linePositions');
    assertAllFinite(neighborData.lineColors, 'neighborWeb.lineColors');

    let minDist = Infinity;
    let alphaAtMinDist = 0;
    let maxDist = 0;
    let alphaAtMaxDist = 1;
    for (let s = 0; s < neighborData.segmentCount; s++) {
      const po = s * 6;
      const dx = neighborData.linePositions[po] - neighborData.linePositions[po + 3];
      const dy = neighborData.linePositions[po + 1] - neighborData.linePositions[po + 4];
      const dist = Math.hypot(dx, dy);
      const alpha = neighborData.lineColors[s * 8 + 3];

      expect(dist).toBeLessThan(neighborOpts.connectRadius + 1e-6);
      expect(alpha).toBeCloseTo((1 - dist / neighborOpts.connectRadius) * neighborOpts.lineOpacity, 4);

      if (dist < minDist) {
        minDist = dist;
        alphaAtMinDist = alpha;
      }
      if (dist > maxDist) {
        maxDist = dist;
        alphaAtMaxDist = alpha;
      }
    }
    expect(alphaAtMinDist).toBeGreaterThan(alphaAtMaxDist);

    // 2. "all-points" chord mode across historyWindow
    const historyWindow = 4;
    const chordOpts = {
      ...neighborOpts,
      mode: 'all-points' as const,
      historyWindow,
    };
    const chordData = buildNeighborWebData(stroke, [], chordOpts, '#38bdf8');
    // Exact chord count: sum_{i=1}^{N-1} min(i, historyWindow)
    let expectedSegments = 0;
    for (let i = 1; i < stroke.length; i++) {
      expectedSegments += Math.min(i, historyWindow);
    }
    expect(chordData.segmentCount).toBe(expectedSegments);
    assertAllFinite(chordData.linePositions, 'chordWeb.linePositions');
    assertAllFinite(chordData.lineColors, 'chordWeb.lineColors');
  });

  it('buildMultiSketchData generates exact lineCount parallel jittered line strips deterministically with seed', () => {
    const stroke = makeCurvedStroke(8);
    const opts = {
      ...DEFAULT_EXPLORATORY_BRUSH_SETTINGS['multi-sketch'],
      lineCount: 6,
      spread: 0.04,
      jitter: 0.008,
      lineOpacity: 0.8,
    };

    const runA = buildMultiSketchData(stroke, opts, '#f59e0b', 4242);
    const runB = buildMultiSketchData(stroke, opts, '#f59e0b', 4242);
    const runOtherSeed = buildMultiSketchData(stroke, opts, '#f59e0b', 9999);

    expect(runA.stripCount).toBe(6);
    expect(runA.segmentCount).toBe(6 * (stroke.length - 1));
    assertAllFinite(runA.linePositions, 'multiSketch.linePositions');
    assertAllFinite(runA.lineColors, 'multiSketch.lineColors');

    // Bit-identical determinism for the same seed
    expect(Array.from(runA.linePositions)).toEqual(Array.from(runB.linePositions));
    expect(Array.from(runA.lineColors)).toEqual(Array.from(runB.lineColors));

    // Different seed changes jittered coordinates
    let maxDiff = 0;
    for (let i = 0; i < runA.linePositions.length; i++) {
      maxDiff = Math.max(maxDiff, Math.abs(runA.linePositions[i] - runOtherSeed.linePositions[i]));
    }
    expect(maxDiff).toBeGreaterThan(1e-4);

    // Outer strip alpha is strictly softer than inner strip alpha
    const segsPerStrip = stroke.length - 1;
    const outerAlpha = runA.lineColors[3];
    const centerStripAlpha = runA.lineColors[3 * segsPerStrip * 8 + 3];
    expect(centerStripAlpha).toBeGreaterThan(outerAlpha);
  });

  it('buildFurBristleData radiates tapered spiky bristles scaling with pressure and bristleLength', () => {
    const lowPressureStroke = makeCurvedStroke(6, -0.2, 0.2, 0.02, 0.15, 0.5);
    const highPressureStroke = makeCurvedStroke(6, -0.2, 0.2, 0.02, 1.0, 0.5);
    const baseOpts = {
      ...DEFAULT_EXPLORATORY_BRUSH_SETTINGS['fur-bristle'],
      bristleDensity: 6,
      bristleLength: 0.04,
      spreadAngleDeg: 45,
      lineOpacity: 0.8,
    };
    const longOpts = { ...baseOpts, bristleLength: 0.12 };

    const lowP = buildFurBristleData(lowPressureStroke, baseOpts, '#ffffff', 777);
    const highP = buildFurBristleData(highPressureStroke, baseOpts, '#ffffff', 777);
    const longB = buildFurBristleData(lowPressureStroke, longOpts, '#ffffff', 777);

    expect(lowP.segmentCount).toBe(lowPressureStroke.length * baseOpts.bristleDensity);
    assertAllFinite(lowP.linePositions, 'fur.linePositions');
    assertAllFinite(lowP.lineColors, 'fur.lineColors');

    const avgLength = (pos: Float32Array, count: number): number => {
      let total = 0;
      for (let i = 0; i < count; i++) {
        const o = i * 6;
        total += Math.hypot(pos[o + 3] - pos[o], pos[o + 4] - pos[o + 1]);
      }
      return total / count;
    };

    const avgLowP = avgLength(lowP.linePositions, lowP.segmentCount);
    const avgHighP = avgLength(highP.linePositions, highP.segmentCount);
    const avgLongB = avgLength(longB.linePositions, longB.segmentCount);

    expect(avgHighP).toBeGreaterThan(avgLowP * 1.8);
    expect(avgLongB).toBeCloseTo(avgLowP * 3.0, 4);

    // Root vertex is opaque (lineOpacity) while tip tapers to 0.25 * lineOpacity
    expect(lowP.lineColors[3]).toBeCloseTo(baseOpts.lineOpacity, 5);
    expect(lowP.lineColors[7]).toBeCloseTo(baseOpts.lineOpacity * 0.25, 5);
  });

  it('buildShapeCirclesData builds finite variable-radius overlapping translucent discs with valid indices', () => {
    const stroke = makeCurvedStroke(12, -0.3, 0.3, 0.05, 0.8, 0.6);
    const opts = {
      ...DEFAULT_EXPLORATORY_BRUSH_SETTINGS['shape-circles'],
      minRadiusScale: 0.3,
      maxRadiusScale: 1.8,
      alpha: 0.45,
      spacing: 0.025,
      jitter: 0.012,
    };

    const radialSegments = 16;
    const data = buildShapeCirclesData(stroke, opts, '#a855f7', 555, radialSegments);

    expect(data.circleCount).toBeGreaterThanOrEqual(4);
    expect(data.vertexCount).toBe(data.circleCount * (radialSegments + 1));
    expect(data.indexCount).toBe(data.circleCount * radialSegments * 3);
    assertAllFinite(data.positions, 'shapeCircles.positions');
    assertAllFinite(data.colors, 'shapeCircles.colors');

    // Indices stay strictly in-bounds
    for (let i = 0; i < data.indices.length; i++) {
      expect(data.indices[i]).toBeLessThan(data.vertexCount);
    }

    // Radii are positive and variable across discs, and Z increases monotonically per disc
    const radii = data.circles.map((c) => c.radius);
    expect(Math.min(...radii)).toBeGreaterThan(0);
    expect(Math.max(...radii)).toBeGreaterThan(Math.min(...radii) * 1.15);

    for (let c = 0; c < data.circleCount; c++) {
      expect(data.circles[c].alpha).toBeCloseTo(opts.alpha, 5);
      if (c > 0) {
        expect(data.circles[c].z).toBeGreaterThan(data.circles[c - 1].z);
      }
    }
  });

  it('buildPatternStripeGeometry builds a finite ribbon mesh with monotonically increasing arc-length UVs', () => {
    const stroke = makeCurvedStroke(10, -0.35, 0.35, 0.07);
    const opts = DEFAULT_EXPLORATORY_BRUSH_SETTINGS['pattern-stripe'];

    const data = buildPatternStripeGeometry(stroke, opts);
    expect(data.vertexCount).toBe(stroke.length * 2);
    expect(data.indexCount).toBe((stroke.length - 1) * 6);
    assertAllFinite(data.positions, 'patternStripe.positions');
    assertAllFinite(data.uvs, 'patternStripe.uvs');

    for (let i = 0; i < data.indices.length; i++) {
      expect(data.indices[i]).toBeLessThan(data.vertexCount);
    }

    let expectedArc = 0;
    let prevU = -1;
    for (let i = 0; i < stroke.length; i++) {
      if (i > 0) {
        expectedArc += Math.hypot(stroke[i].x - stroke[i - 1].x, stroke[i].y - stroke[i - 1].y);
      }
      const leftU = data.uvs[i * 4];
      const leftV = data.uvs[i * 4 + 1];
      const rightU = data.uvs[i * 4 + 2];
      const rightV = data.uvs[i * 4 + 3];

      expect(leftU).toBeCloseTo(expectedArc, 5);
      expect(rightU).toBeCloseTo(expectedArc, 5);
      expect(leftU).toBeGreaterThan(prevU);
      expect(leftV).toBe(0);
      expect(rightV).toBe(1);
      prevU = leftU;
    }
  });

  it('buildWallRidgeGeometryData extrudes along +Z relief with outward unit normals, KM crest-to-valley shading, and deeper Black Void relief', () => {
    const stroke = makeCurvedStroke(10, -0.35, 0.35, 0.06, 0.85, 0.65);
    const opts = {
      ...DEFAULT_EXPLORATORY_BRUSH_SETTINGS['wall-ridge'],
      ridgeHeight: 0.09,
      baseWidth: 0.12,
      noiseAmp: 0.25,
      terraceSteps: 0,
    };

    const zBase = 0.0025;
    const wallRidge = buildWallRidgeGeometryData(stroke, opts, '#e07a5f', false, 1337, zBase);
    const voidRidge = buildWallRidgeGeometryData(stroke, opts, '#e07a5f', true, 1337, zBase);

    expect(wallRidge.vertexCount).toBe(stroke.length * 5);
    expect(wallRidge.indexCount).toBeGreaterThan(0);
    assertAllFinite(wallRidge.positions, 'wallRidge.positions');
    assertAllFinite(wallRidge.normals, 'wallRidge.normals');
    assertAllFinite(wallRidge.colors, 'wallRidge.colors');

    let wallMinZ = Infinity;
    let wallMaxZ = -Infinity;
    let nzSum = 0;
    for (let v = 0; v < wallRidge.vertexCount; v++) {
      const o = v * 3;
      const z = wallRidge.positions[o + 2];
      wallMinZ = Math.min(wallMinZ, z);
      wallMaxZ = Math.max(wallMaxZ, z);

      const nLen = Math.hypot(
        wallRidge.normals[o],
        wallRidge.normals[o + 1],
        wallRidge.normals[o + 2],
      );
      expect(nLen).toBeCloseTo(1, 4);
      nzSum += wallRidge.normals[o + 2];

      // Vertex colors in valid [0, 1] range
      expect(wallRidge.colors[o]).toBeGreaterThanOrEqual(0);
      expect(wallRidge.colors[o]).toBeLessThanOrEqual(1);
      expect(wallRidge.colors[o + 1]).toBeGreaterThanOrEqual(0);
      expect(wallRidge.colors[o + 1]).toBeLessThanOrEqual(1);
      expect(wallRidge.colors[o + 2]).toBeGreaterThanOrEqual(0);
      expect(wallRidge.colors[o + 2]).toBeLessThanOrEqual(1);
    }

    // Extrudes outward along +Z from the wall plane and normals face outward (+Z)
    expect(wallMinZ).toBeCloseTo(zBase, 4);
    expect(wallMaxZ).toBeGreaterThan(zBase + 0.03);
    expect(nzSum / wallRidge.vertexCount).toBeGreaterThan(0.2);

    // KM crest-to-valley vertex color shading: crest (col 2 in each 5-vert row) is strictly brighter than valley base (col 0)
    const rowMid = Math.floor(stroke.length / 2) * 5;
    const valleyO = rowMid * 3;
    const crestO = (rowMid + 2) * 3;
    const lum = (o: number) =>
      0.2126 * wallRidge.colors[o] +
      0.7152 * wallRidge.colors[o + 1] +
      0.0722 * wallRidge.colors[o + 2];
    expect(lum(crestO)).toBeGreaterThan(lum(valleyO));

    // Black Void mode gives strictly deeper +Z relief (~1.55x)
    let voidMaxZ = -Infinity;
    for (let v = 0; v < voidRidge.vertexCount; v++) {
      voidMaxZ = Math.max(voidMaxZ, voidRidge.positions[v * 3 + 2]);
    }
    expect(voidMaxZ - zBase).toBeGreaterThan((wallMaxZ - zBase) * 1.4);
  });

  it('enforces empty-input guards across all 7 brush generators', () => {
    const onePt = [makeSample(0, 0, 0)];
    const settings = DEFAULT_EXPLORATORY_BRUSH_SETTINGS;

    expect(buildPlexusStrokeData([], [], settings.plexus).nodeCount).toBe(0);
    expect(buildNeighborWebData([], [], settings['neighbor-web']).segmentCount).toBe(0);
    expect(buildMultiSketchData(onePt, settings['multi-sketch']).segmentCount).toBe(0);
    expect(buildFurBristleData(onePt, settings['fur-bristle']).segmentCount).toBe(0);
    expect(buildShapeCirclesData(onePt, settings['shape-circles']).circleCount).toBe(0);
    expect(buildPatternStripeGeometry(onePt, settings['pattern-stripe']).vertexCount).toBe(0);
    expect(buildWallRidgeGeometryData(onePt, settings['wall-ridge'], '#ff0000').vertexCount).toBe(0);
  });
});

describe('Step 6 — WallArrayOverlay + Real UndoManager Integration (Mandatory Undo Spec)', () => {
  function drawOverlayStroke(
    overlay: WallArrayOverlay,
    undoManager: UndoManager,
    brushId: ExploratoryBrushId,
    samples: readonly ArrayBrushSample[],
    colorHex = '#38bdf8',
    isVoid = false,
    settings = cloneExploratoryBrushSettings(),
  ) {
    const strokeId = undoManager.allocateStrokeId();
    overlay.beginStroke(strokeId, brushId, samples[0], colorHex, settings, isVoid);
    if (samples.length > 1) {
      overlay.updateStroke(samples.slice(1));
    }
    const action = overlay.endStroke();
    if (action) {
      undoManager.push(action);
    }
    return action;
  }

  it('Plexus stroke commits to UndoManager, grows plexusPoolSize, reverts mesh & pool to 0 on Undo (preventing ghost connections), and restores both on Redo', () => {
    const overlay = new WallArrayOverlay();
    const undoManager = new UndoManager();

    try {
      const stroke1 = makeCurvedStroke(8, -0.25, 0.25, 0.04);
      const action1 = drawOverlayStroke(overlay, undoManager, 'plexus', stroke1, '#38bdf8', true);

      expect(action1).not.toBeNull();
      expect(overlay.strokeCount).toBe(1);
      expect(undoManager.undoCount).toBe(1);
      const poolAfterStroke1 = overlay.plexusPoolSize;
      expect(poolAfterStroke1).toBeGreaterThanOrEqual(4);

      // Undo must detach mesh AND revert plexusPoolSize back to 0
      expect(undoManager.undo()).toBe(true);
      expect(overlay.strokeCount).toBe(0);
      expect(overlay.plexusPoolSize).toBe(0);

      // Redo must reattach mesh AND restore exact plexusPoolSize
      expect(undoManager.redo()).toBe(true);
      expect(overlay.strokeCount).toBe(1);
      expect(overlay.plexusPoolSize).toBe(poolAfterStroke1);

      // Verify zero ghost connections after Undo:
      // Undo stroke1 so pool is empty, then draw a 2-point stroke spaced wider than connectRadius
      // right across stroke1's old coordinates -> must produce 0 wireframe segments!
      expect(undoManager.undo()).toBe(true);
      expect(overlay.plexusPoolSize).toBe(0);

      const settings = cloneExploratoryBrushSettings();
      settings.plexus.connectRadius = 0.14;
      settings.plexus.sampleSpacing = 0.25;
      const sparseStroke = [makeSample(-0.2, 0.0, 100), makeSample(0.2, 0.0, 116)];
      const action2 = drawOverlayStroke(
        overlay,
        undoManager,
        'plexus',
        sparseStroke,
        '#f43f5e',
        false,
        settings,
      );
      expect(action2).not.toBeNull();
      const group2 = action2!.node as THREE.Group;
      const lineChildren = group2.children.filter((c) => c instanceof THREE.LineSegments);
      // If ghost anchor vertices from undone stroke1 remained, sparseStroke would have linked to them!
      expect(lineChildren).toHaveLength(0);
    } finally {
      undoManager.dispose();
      overlay.dispose();
    }
  });

  it('Neighbor Web stroke commits to UndoManager and reverts & restores neighborPoolSize on Undo and Redo', () => {
    const overlay = new WallArrayOverlay();
    const undoManager = new UndoManager();

    try {
      const stroke = makeCurvedStroke(8, -0.2, 0.2, 0.03);
      const action = drawOverlayStroke(overlay, undoManager, 'neighbor-web', stroke, '#ffffff');

      expect(action).not.toBeNull();
      expect(overlay.strokeCount).toBe(1);
      const poolSize = overlay.neighborPoolSize;
      expect(poolSize).toBeGreaterThanOrEqual(4);

      expect(undoManager.undo()).toBe(true);
      expect(overlay.strokeCount).toBe(0);
      expect(overlay.neighborPoolSize).toBe(0);

      expect(undoManager.redo()).toBe(true);
      expect(overlay.strokeCount).toBe(1);
      expect(overlay.neighborPoolSize).toBe(poolSize);
    } finally {
      undoManager.dispose();
      overlay.dispose();
    }
  });

  it('enforces 0-command tap immunity: 0-sample, 1-sample, or sub-spacing micro-tap returns null without mutating UndoManager or pools', () => {
    const overlay = new WallArrayOverlay();
    const undoManager = new UndoManager();

    try {
      // 0-sample endStroke without beginStroke
      expect(overlay.endStroke()).toBeNull();

      // 1-sample click without drag
      overlay.beginStroke(
        undoManager.allocateStrokeId(),
        'plexus',
        makeSample(0, 0, 0),
        '#38bdf8',
        cloneExploratoryBrushSettings(),
        false,
      );
      expect(overlay.endStroke()).toBeNull();

      // Sub-spacing micro-movement below plexus sampleSpacing (0.028)
      overlay.beginStroke(
        undoManager.allocateStrokeId(),
        'plexus',
        makeSample(0, 0, 0),
        '#38bdf8',
        cloneExploratoryBrushSettings(),
        false,
      );
      overlay.updateStroke([makeSample(0.002, 0.001, 16), makeSample(0.004, 0.002, 32)]);
      expect(overlay.endStroke()).toBeNull();

      // Same check for neighbor-web
      overlay.beginStroke(
        undoManager.allocateStrokeId(),
        'neighbor-web',
        makeSample(0.1, 0.1, 0),
        '#ffffff',
        cloneExploratoryBrushSettings(),
        false,
      );
      overlay.updateStroke([makeSample(0.101, 0.101, 16)]);
      expect(overlay.endStroke()).toBeNull();

      expect(overlay.strokeCount).toBe(0);
      expect(overlay.plexusPoolSize).toBe(0);
      expect(overlay.neighborPoolSize).toBe(0);
      expect(undoManager.undoCount).toBe(0);
      expect(undoManager.canUndo).toBe(false);
    } finally {
      undoManager.dispose();
      overlay.dispose();
    }
  });

  it('subdivides long fast-swipe segments so Plexus builds dense glowing vertices & facets on a single swipe', () => {
    const overlay = new WallArrayOverlay();
    const undoManager = new UndoManager();

    try {
      const settings = cloneExploratoryBrushSettings();
      const strokeId = undoManager.allocateStrokeId();
      overlay.beginStroke(strokeId, 'plexus', makeSample(-0.5, 0, 0), '#38bdf8', settings, true);
      // Single huge jump across the wall (distance = 1.0 >> sampleSpacing = 0.028)
      overlay.updateStroke([makeSample(0.5, 0.12, 16)]);
      const action = overlay.endStroke();

      expect(action).not.toBeNull();
      // Should subdivide into many intermediate vertices (not just 2 endpoints!)
      expect(overlay.plexusPoolSize).toBeGreaterThanOrEqual(20);
      // Should also emit wireframe + crystalline triangle children inside the committed group
      expect((action!.node as THREE.Group).children.length).toBeGreaterThanOrEqual(2);
    } finally {
      undoManager.dispose();
      overlay.dispose();
    }
  });

  it('Clear-All + Preserve ("One More Undo") and symmetrical Redo cleanly detach and restore all overlay meshes and spatial pools', () => {
    const overlay = new WallArrayOverlay();
    const undoManager = new UndoManager();

    try {
      drawOverlayStroke(
        overlay,
        undoManager,
        'plexus',
        makeCurvedStroke(8, -0.3, 0.1, 0.05),
        '#38bdf8',
        true,
      );
      drawOverlayStroke(
        overlay,
        undoManager,
        'neighbor-web',
        makeCurvedStroke(8, -0.1, 0.3, -0.04),
        '#f8fafc',
        false,
      );
      drawOverlayStroke(
        overlay,
        undoManager,
        'wall-ridge',
        makeCurvedStroke(8, -0.25, 0.25, 0.02),
        '#e07a5f',
        false,
      );

      expect(overlay.strokeCount).toBe(3);
      const expectedPlexusPool = overlay.plexusPoolSize;
      const expectedNeighborPool = overlay.neighborPoolSize;
      expect(expectedPlexusPool).toBeGreaterThan(0);
      expect(expectedNeighborPool).toBeGreaterThan(0);

      // Mirror PaintStudioEngine.clearAll(): preserve snapshot then clear overlay without disposing
      undoManager.clearAllWithPreserve();
      overlay.clear();

      expect(overlay.strokeCount).toBe(0);
      expect(overlay.plexusPoolSize).toBe(0);
      expect(overlay.neighborPoolSize).toBe(0);
      expect(undoManager.canClearPreserve).toBe(true);
      expect(undoManager.canUndo).toBe(true);

      // "One More Undo" restores all 3 meshes AND both spatial pools bit-exact
      expect(undoManager.undo()).toBe(true);
      expect(overlay.strokeCount).toBe(3);
      expect(overlay.plexusPoolSize).toBe(expectedPlexusPool);
      expect(overlay.neighborPoolSize).toBe(expectedNeighborPool);
      expect(undoManager.canRedo).toBe(true);

      // Symmetrical Redo clears back to blank
      expect(undoManager.redo()).toBe(true);
      expect(overlay.strokeCount).toBe(0);
      expect(overlay.plexusPoolSize).toBe(0);
      expect(overlay.neighborPoolSize).toBe(0);

      // Undo again re-restores cleanly
      expect(undoManager.undo()).toBe(true);
      expect(overlay.strokeCount).toBe(3);
      expect(overlay.plexusPoolSize).toBe(expectedPlexusPool);
      expect(overlay.neighborPoolSize).toBe(expectedNeighborPool);
    } finally {
      undoManager.dispose();
      overlay.dispose();
    }
  });

  it('commits all 7 exploratory brush types cleanly and exports 3D mesh geometry via appendExportMeshes', () => {
    const overlay = new WallArrayOverlay();
    const undoManager = new UndoManager();

    try {
      const stroke = makeCurvedStroke(9, -0.3, 0.3, 0.05);
      for (const meta of EXPLORATORY_BRUSH_LIST) {
        const action = drawOverlayStroke(overlay, undoManager, meta.id, stroke, '#22d3ee', false);
        expect(action, `Brush ${meta.id} should commit a Geometry3DNodeAction`).not.toBeNull();
      }
      expect(overlay.strokeCount).toBe(7);

      const exportScene = new THREE.Scene();
      const exportedCount = overlay.appendExportMeshes(exportScene);
      // At least wall-ridge, shape-circles, pattern-stripe (plus plexus triangles) export as THREE.Mesh
      expect(exportedCount).toBeGreaterThanOrEqual(3);
      expect(exportScene.children).toHaveLength(exportedCount);
    } finally {
      undoManager.dispose();
      overlay.dispose();
    }
  });
});

describe('Step 6 — 2D-Only MasterDrawingMenu, Toggleable Zoom & Pan, and Context-Sensitive BrainstormLab Settings', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  function mountDrawingMenu() {
    const store = createStudioState();
    store.menuExpanded = true;
    const onToggleLab = vi.fn();
    const result = render(MasterDrawingMenu, {
      props: {
        state: store,
        onUndo: vi.fn(() => true),
        onRedo: vi.fn(() => true),
        onClearAll: vi.fn(),
        onZoomChange: vi.fn(),
        onPanVelocity: vi.fn(),
        onResetView: vi.fn(),
        onToggleLab,
      },
    });
    return { store, onToggleLab, ...result };
  }

  it('MasterDrawingMenu renders ZERO 2D | 3D | Mix mode buttons, renders all 7 exploratory brushes with SVG icons, and labels the settings toggle "Settings"', async () => {
    const { container, onToggleLab, getByLabelText } = mountDrawingMenu();

    // Pure 2D menu: zero 2D | 3D | Mix mode buttons anywhere in DOM
    const allButtons = Array.from(container.querySelectorAll<HTMLButtonElement>('button'));
    const modeButtons = allButtons.filter((btn) => {
      const txt = btn.textContent?.trim();
      return txt === '2D' || txt === '3D' || txt === 'Mix';
    });
    expect(modeButtons).toHaveLength(0);
    expect(container.querySelector('.mode-bar')).toBeNull();
    expect(container.querySelector('[aria-label="Studio mode"]')).toBeNull();

    // All 7 exploratory brush buttons present with inline SVG icons
    const expButtons = Array.from(container.querySelectorAll<HTMLButtonElement>('.exploratory-btn'));
    expect(expButtons).toHaveLength(7);
    for (let i = 0; i < EXPLORATORY_BRUSH_LIST.length; i++) {
      const meta = EXPLORATORY_BRUSH_LIST[i];
      const btn = getByLabelText(`${meta.name} brush`);
      expect(btn).toBeTruthy();
      expect(btn.querySelector('svg.exp-svg')).not.toBeNull();
    }

    // Settings toggle labeled "Settings"
    const settingsBtn = getByLabelText('Toggle Settings (F2)');
    expect(settingsBtn.textContent?.trim()).toBe('Settings');
    await fireEvent.click(settingsBtn);
    expect(onToggleLab).toHaveBeenCalledTimes(1);
  });

  it('clicking an exploratory brush sets store.activeExploratoryBrush & activeTool="brush", while clicking a Row 1 preset clears activeExploratoryBrush back to null', async () => {
    const { store, container, getByLabelText } = mountDrawingMenu();

    // Start on Eraser to verify exploratory brush also restores activeTool === 'brush'
    store.selectEraser();
    expect(store.activeTool).toBe('eraser');

    for (const meta of EXPLORATORY_BRUSH_LIST) {
      store.selectEraser();
      const expBtn = getByLabelText(`${meta.name} brush`);
      await fireEvent.click(expBtn);

      expect(store.activeExploratoryBrush).toBe(meta.id);
      expect(store.activeTool).toBe('brush');
      expect(expBtn.getAttribute('aria-pressed')).toBe('true');
    }

    // Clicking a Row 1 classic preset clears activeExploratoryBrush to null
    const presetButtons = Array.from(container.querySelectorAll<HTMLButtonElement>('.preset-btn'));
    expect(presetButtons).toHaveLength(5);

    await fireEvent.click(presetButtons[3]); // Marker
    expect(store.activeExploratoryBrush).toBeNull();
    expect(store.activePresetIndex).toBe(3);
    expect(store.activeTool).toBe('brush');
    expect(presetButtons[3].getAttribute('aria-pressed')).toBe('true');
  });

  it('ZoomPanControl is hidden when store.showZoomPan === false and appears immediately when store.showZoomPan becomes true', async () => {
    const { store, container } = mountDrawingMenu();

    expect(store.showZoomPan).toBe(false);
    expect(container.querySelector('input[type="range"].zoom-slider')).toBeNull();

    store.showZoomPan = true;
    await tick();
    expect(container.querySelector('input[type="range"].zoom-slider')).not.toBeNull();

    store.showZoomPan = false;
    await tick();
    expect(container.querySelector('input[type="range"].zoom-slider')).toBeNull();
  });

  it('BrainstormLab mounts into a happy-dom container titled "Settings (F2)" and dynamically updates activeBrushFolderTitle across Spray Can, Marker, and all 7 exploratory brushes', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const store = createStudioState();
    store.labOpen = true;

    const lab = new BrainstormLab(host, store);
    try {
      expect(lab.pane.title).toBe('Settings (F2)');
      expect(host.hidden).toBe(false);
      expect(host.textContent).toContain('Settings (F2)');

      // Default preset 0 -> Spray Can
      expect(lab.activeBrushFolderTitle).toBe('Brush: Spray Can');

      // Switch to Marker (preset 3)
      store.selectPreset(3);
      lab.syncFromState();
      expect(lab.activeBrushFolderTitle).toBe('Brush: Marker');

      // Switch across all 7 exploratory brushes
      const expectedTitles: ReadonlyArray<[ExploratoryBrushId, string]> = [
        ['plexus', 'Brush: 3D Plexus'],
        ['neighbor-web', 'Brush: Neighbor Web'],
        ['multi-sketch', 'Brush: Multi Sketch'],
        ['fur-bristle', 'Brush: Fur Bristle'],
        ['shape-circles', 'Brush: Shape Circles'],
        ['pattern-stripe', 'Brush: Pattern Stripe'],
        ['wall-ridge', 'Brush: 3D Ridge'],
      ];

      for (const [brushId, expectedTitle] of expectedTitles) {
        store.selectExploratoryBrush(brushId);
        lab.syncFromState();
        expect(lab.activeBrushFolderTitle).toBe(expectedTitle);
      }

      // Switch back to Spray Can (preset 0)
      store.selectPreset(0);
      lab.syncFromState();
      expect(lab.activeBrushFolderTitle).toBe('Brush: Spray Can');

      // Visibility toggle works cleanly
      lab.setVisible(false);
      expect(host.hidden).toBe(true);
      lab.setVisible(true);
      expect(host.hidden).toBe(false);
    } finally {
      lab.dispose();
      host.remove();
    }
  });
});

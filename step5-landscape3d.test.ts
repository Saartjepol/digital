import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/svelte';
import {
  DepthPlacer,
  STACK_SURFACE_OFFSET,
  computeParallelTransportFrames,
  ensureMeshBvhPatched,
  intersectRayWithPlane,
  resamplePathCatmullRom,
  type Stroke3DPoint,
} from '../src/engine/landscape3d/DepthPlacer';
import {
  Ribbon3DBrush,
  buildRibbonGeometryData,
} from '../src/engine/landscape3d/Ribbon3DBrush';
import {
  Ridge3DBrush,
  buildRidgeGeometryData,
} from '../src/engine/landscape3d/Ridge3DBrush';
import {
  Tube3DBrush,
  buildTubeGeometryData,
} from '../src/engine/landscape3d/Tube3DBrush';
import {
  ARRAY_COLLECTION_ID,
  ArrayBrush3D,
  STRIDE_FLOATS,
  packInstanceSlice,
  unpackInstanceSlice,
} from '../src/engine/landscape3d/ArrayBrush3D';
import {
  DEFAULT_GROUND_Y,
  LandscapeScene3D,
} from '../src/engine/landscape3d/LandscapeScene3D';
import { UndoManager } from '../src/engine/UndoManager';
import type { Landscape3DStrokeContext } from '../src/engine/PaintStudioEngine';
import type { Brush3DType, DepthMode, PointerSample } from '../src/types/studio';
import Landscape3DToolbar from '../src/ui/Landscape3DToolbar.svelte';

function makePoint(
  x: number,
  y: number,
  z: number,
  overrides: Partial<Omit<Stroke3DPoint, 'position'>> = {},
): Stroke3DPoint {
  return {
    position: new THREE.Vector3(x, y, z),
    normal: overrides.normal ? overrides.normal.clone() : new THREE.Vector3(0, 1, 0),
    pressure: overrides.pressure ?? 0.75,
    virtualDistance: overrides.virtualDistance ?? 0.5,
    twist: overrides.twist ?? 0,
    t: overrides.t ?? 0,
  };
}

function makeStraightSamples(
  count: number,
  options: {
    length?: number;
    y?: number;
    z?: number;
    pressure?: number | ((i: number, n: number) => number);
    twist?: number;
    normal?: THREE.Vector3;
  } = {},
): Stroke3DPoint[] {
  const length = options.length ?? 2.0;
  const y = options.y ?? 0;
  const z = options.z ?? 0;
  const out: Stroke3DPoint[] = [];
  for (let i = 0; i < count; i++) {
    const frac = count > 1 ? i / (count - 1) : 0;
    const pressure =
      typeof options.pressure === 'function'
        ? options.pressure(i, count)
        : (options.pressure ?? 0.75);
    out.push(
      makePoint(-length * 0.5 + frac * length, y, z, {
        pressure,
        twist: options.twist ?? 0,
        normal: options.normal ?? new THREE.Vector3(0, 1, 0),
        t: i * 16,
      }),
    );
  }
  return out;
}

function linearLuminance(r: number, g: number, b: number): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function assertValidGeometryBuffers(
  positions: Float32Array,
  normals: Float32Array,
  colors: Float32Array,
  indices: Uint32Array,
  vertexCount: number,
  indexCount: number,
): void {
  expect(vertexCount).toBeGreaterThan(0);
  expect(indexCount).toBeGreaterThan(0);
  expect(positions.length).toBe(vertexCount * 3);
  expect(normals.length).toBe(vertexCount * 3);
  expect(colors.length).toBe(vertexCount * 3);
  expect(indices.length).toBeGreaterThanOrEqual(indexCount);

  for (let i = 0; i < positions.length; i++) {
    expect(Number.isFinite(positions[i])).toBe(true);
  }

  for (let v = 0; v < vertexCount; v++) {
    const o = v * 3;
    const nx = normals[o];
    const ny = normals[o + 1];
    const nz = normals[o + 2];
    expect(Number.isFinite(nx)).toBe(true);
    expect(Number.isFinite(ny)).toBe(true);
    expect(Number.isFinite(nz)).toBe(true);
    expect(Math.hypot(nx, ny, nz)).toBeCloseTo(1, 4);
  }

  for (let i = 0; i < colors.length; i++) {
    expect(Number.isFinite(colors[i])).toBe(true);
    expect(colors[i]).toBeGreaterThanOrEqual(0);
    expect(colors[i]).toBeLessThanOrEqual(1);
  }

  for (let i = 0; i < indexCount; i++) {
    expect(indices[i]).toBeLessThan(vertexCount);
  }
}

function createCamera(
  pos: [number, number, number],
  lookAt: [number, number, number],
): THREE.PerspectiveCamera {
  const camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.05, 100);
  camera.position.set(pos[0], pos[1], pos[2]);
  camera.lookAt(lookAt[0], lookAt[1], lookAt[2]);
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld(true);
  return camera;
}

function makePointerSample(overrides: Partial<PointerSample> = {}): PointerSample {
  return {
    x: 0.5,
    y: 0.5,
    t: 16,
    pressure: 0.8,
    virtualDistance: 0.5,
    tiltX: 0,
    tiltY: 0,
    twist: 0,
    pointerType: 'pen',
    velocity: 100,
    dt: 16,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. DepthPlacer.ts — Pure Geometry & Raycast Placement
// ---------------------------------------------------------------------------

describe('Step 5.1 — DepthPlacer Pure Geometry & Raycast Placement', () => {
  describe('intersectRayWithPlane', () => {
    it('computes exact intersection on z = zSliceDepth, y = groundY, and oblique planes', () => {
      // z = zSliceDepth plane
      const zHit = intersectRayWithPlane(
        new THREE.Vector3(1.25, -0.75, 5),
        new THREE.Vector3(0, 0, -1),
        new THREE.Vector3(0, 0, -2.5),
        new THREE.Vector3(0, 0, 1),
      );
      expect(zHit).not.toBeNull();
      expect(zHit!.x).toBeCloseTo(1.25, 6);
      expect(zHit!.y).toBeCloseTo(-0.75, 6);
      expect(zHit!.z).toBeCloseTo(-2.5, 6);

      // y = groundY plane (45-degree downward ray)
      const groundDir = new THREE.Vector3(0, -1, -1).normalize();
      const groundHit = intersectRayWithPlane(
        new THREE.Vector3(0.5, 3.0, 2.0),
        groundDir,
        new THREE.Vector3(0, -0.5, 0),
        new THREE.Vector3(0, 1, 0),
      );
      expect(groundHit).not.toBeNull();
      expect(groundHit!.x).toBeCloseTo(0.5, 6);
      expect(groundHit!.y).toBeCloseTo(-0.5, 6);
      expect(groundHit!.z).toBeCloseTo(-1.5, 6);

      // Oblique plane: passes through (1, 2, -1) with unit normal (1, 2, 2)/3
      const planePoint = new THREE.Vector3(1, 2, -1);
      const planeNormal = new THREE.Vector3(1, 2, 2).normalize();
      const rayOrigin = new THREE.Vector3(0, 0, 5);
      const rayDir = new THREE.Vector3(0.2, 0.3, -1).normalize();
      const obliqueHit = intersectRayWithPlane(rayOrigin, rayDir, planePoint, planeNormal);
      expect(obliqueHit).not.toBeNull();
      // Lies exactly on the plane
      expect(obliqueHit!.clone().sub(planePoint).dot(planeNormal)).toBeCloseTo(0, 6);
      // Lies forward along ray
      const delta = obliqueHit!.clone().sub(rayOrigin);
      const t = delta.dot(rayDir);
      expect(t).toBeGreaterThan(0);
      expect(rayOrigin.clone().addScaledVector(rayDir, t).distanceTo(obliqueHit!)).toBeLessThan(1e-6);
    });

    it('returns null for parallel rays and behind-origin intersections, and handles origin-on-plane', () => {
      // Strictly parallel to ground plane
      expect(
        intersectRayWithPlane(
          new THREE.Vector3(0, 2, 0),
          new THREE.Vector3(1, 0, 0),
          new THREE.Vector3(0, 0, 0),
          new THREE.Vector3(0, 1, 0),
        ),
      ).toBeNull();

      // Nearly parallel (below 1e-6 denominator guard)
      expect(
        intersectRayWithPlane(
          new THREE.Vector3(0, 2, 0),
          new THREE.Vector3(1, 1e-8, 0).normalize(),
          new THREE.Vector3(0, 0, 0),
          new THREE.Vector3(0, 1, 0),
        ),
      ).toBeNull();

      // Intersection behind origin (t < 0)
      expect(
        intersectRayWithPlane(
          new THREE.Vector3(0, 0, -3),
          new THREE.Vector3(0, 0, -1),
          new THREE.Vector3(0, 0, 0),
          new THREE.Vector3(0, 0, 1),
        ),
      ).toBeNull();

      // Ray origin directly on the plane (t = 0)
      const onPlane = intersectRayWithPlane(
        new THREE.Vector3(2, -0.5, 4),
        new THREE.Vector3(0, -1, 0),
        new THREE.Vector3(0, -0.5, 0),
        new THREE.Vector3(0, 1, 0),
      );
      expect(onPlane).not.toBeNull();
      expect(onPlane!.distanceTo(new THREE.Vector3(2, -0.5, 4))).toBeLessThan(1e-6);
    });
  });

  describe('computeParallelTransportFrames', () => {
    it('produces right-handed orthonormal (T, N, B) frames at every vertex without 180-degree flip around a 360-degree vertical loop', () => {
      const n = 65;
      const radius = 1.5;
      const loopPoints: THREE.Vector3[] = [];
      for (let i = 0; i < n; i++) {
        const theta = (i / (n - 1)) * Math.PI * 2;
        // Full 360-degree vertical loop in XY plane (goes straight up, inverted across top, straight down)
        loopPoints.push(
          new THREE.Vector3(Math.cos(theta) * radius, Math.sin(theta) * radius, 0),
        );
      }

      const frames = computeParallelTransportFrames(loopPoints, new THREE.Vector3(0, 1, 0));
      expect(frames.tangents).toHaveLength(n);
      expect(frames.normals).toHaveLength(n);
      expect(frames.binormals).toHaveLength(n);

      for (let i = 0; i < n; i++) {
        const T = frames.tangents[i];
        const N = frames.normals[i];
        const B = frames.binormals[i];

        expect(T.length()).toBeCloseTo(1, 5);
        expect(N.length()).toBeCloseTo(1, 5);
        expect(B.length()).toBeCloseTo(1, 5);

        expect(Math.abs(T.dot(N))).toBeLessThan(1e-5);
        expect(Math.abs(T.dot(B))).toBeLessThan(1e-5);
        expect(Math.abs(N.dot(B))).toBeLessThan(1e-5);

        // Right-handed frame: (T x N) . B === 1
        const crossDot = new THREE.Vector3().crossVectors(T, N).dot(B);
        expect(crossDot).toBeCloseTo(1, 5);

        if (i > 0) {
          // Strict continuity: no sudden 180° Frenet flip or pinch anywhere on the vertical loop
          expect(frames.normals[i - 1].dot(N)).toBeGreaterThan(0.9);
          expect(frames.binormals[i - 1].dot(B)).toBeGreaterThan(0.9);
        }
      }
    });

    it('handles empty, 1-point, 2-point, duplicate-point, and vertical-tangent paths gracefully', () => {
      const empty = computeParallelTransportFrames([]);
      expect(empty.tangents).toHaveLength(0);
      expect(empty.normals).toHaveLength(0);
      expect(empty.binormals).toHaveLength(0);

      const single = computeParallelTransportFrames([new THREE.Vector3(1, 2, 3)]);
      expect(single.tangents).toHaveLength(1);
      expect(single.tangents[0].length()).toBeCloseTo(1, 5);
      expect(single.normals[0].length()).toBeCloseTo(1, 5);
      expect(single.binormals[0].length()).toBeCloseTo(1, 5);
      expect(Math.abs(single.tangents[0].dot(single.normals[0]))).toBeLessThan(1e-5);
      expect(Math.abs(single.tangents[0].dot(single.binormals[0]))).toBeLessThan(1e-5);

      // Vertical path parallel to default initialUp (0, 1, 0) plus a duplicate point
      const verticalWithDup = [
        new THREE.Vector3(0, 0, 0),
        new THREE.Vector3(0, 0, 0),
        new THREE.Vector3(0, 1, 0),
        new THREE.Vector3(0, 2, 0),
      ];
      const vFrames = computeParallelTransportFrames(verticalWithDup, new THREE.Vector3(0, 1, 0));
      expect(vFrames.tangents).toHaveLength(4);
      for (let i = 0; i < 4; i++) {
        expect(vFrames.tangents[i].length()).toBeCloseTo(1, 5);
        expect(vFrames.normals[i].length()).toBeCloseTo(1, 5);
        expect(vFrames.binormals[i].length()).toBeCloseTo(1, 5);
        expect(Math.abs(vFrames.tangents[i].dot(vFrames.normals[i]))).toBeLessThan(1e-5);
        expect(Math.abs(vFrames.normals[i].dot(vFrames.binormals[i]))).toBeLessThan(1e-5);
      }
    });
  });

  describe('resamplePathCatmullRom', () => {
    it('preserves start and end points, respects stepDistance, and enforces maxPoints ceiling', () => {
      const controlPoints = [
        new THREE.Vector3(-2, 0, 0),
        new THREE.Vector3(-1, 0.8, 0.4),
        new THREE.Vector3(0, -0.4, -0.3),
        new THREE.Vector3(1, 0.6, 0.2),
        new THREE.Vector3(2, 0, 0),
      ];

      const stepDistance = 0.2;
      const resampled = resamplePathCatmullRom(controlPoints, stepDistance, 512);
      expect(resampled.length).toBeGreaterThan(controlPoints.length);
      expect(resampled[0].distanceTo(controlPoints[0])).toBeLessThan(1e-5);
      expect(resampled[resampled.length - 1].distanceTo(controlPoints[controlPoints.length - 1])).toBeLessThan(1e-5);

      for (let i = 1; i < resampled.length; i++) {
        const segLen = resampled[i].distanceTo(resampled[i - 1]);
        expect(segLen).toBeGreaterThan(0);
        expect(segLen).toBeLessThanOrEqual(stepDistance * 1.15);
      }

      // Enforce maxPoints ceiling even when stepDistance is tiny
      const capped = resamplePathCatmullRom(controlPoints, 0.005, 16);
      expect(capped.length).toBeLessThanOrEqual(16);
      expect(capped.length).toBe(16);
      expect(capped[0].distanceTo(controlPoints[0])).toBeLessThan(1e-5);
      expect(capped[capped.length - 1].distanceTo(controlPoints[controlPoints.length - 1])).toBeLessThan(1e-5);
    });

    it('handles 0, 1, and 2-point paths gracefully', () => {
      expect(resamplePathCatmullRom([], 0.1)).toEqual([]);

      const p0 = new THREE.Vector3(1, 2, 3);
      const one = resamplePathCatmullRom([p0], 0.1);
      expect(one).toHaveLength(1);
      expect(one[0]).not.toBe(p0);
      expect(one[0].distanceTo(p0)).toBeLessThan(1e-6);

      const p1 = new THREE.Vector3(3, 2, 3);
      const two = resamplePathCatmullRom([p0, p1], 0.5, 64);
      expect(two).toHaveLength(5); // length 2.0 / 0.5 = 4 segments -> 5 points
      expect(two[0].distanceTo(p0)).toBeLessThan(1e-6);
      expect(two[two.length - 1].distanceTo(p1)).toBeLessThan(1e-6);
      expect(two[2].distanceTo(new THREE.Vector3(2, 2, 3))).toBeLessThan(1e-6);

      const twoCapped = resamplePathCatmullRom([p0, p1], 0.01, 4);
      expect(twoCapped).toHaveLength(4);
      expect(twoCapped[0].distanceTo(p0)).toBeLessThan(1e-6);
      expect(twoCapped[3].distanceTo(p1)).toBeLessThan(1e-6);
    });
  });

  describe('DepthPlacer.place', () => {
    it('places on exact z = zSliceDepth in z-slice mode', () => {
      const placer = new DepthPlacer();
      const camera = createCamera([0, 0, 5], [0, 0, 0]);
      const target = new THREE.Vector3(0, 0, 0);

      const centerHit = placer.place(0, 0, camera, target, 'z-slice', -1.25, -0.5, []);
      expect(centerHit).not.toBeNull();
      expect(centerHit!.hitMesh).toBe(false);
      expect(centerHit!.point.z).toBeCloseTo(-1.25, 6);
      expect(centerHit!.point.x).toBeCloseTo(0, 6);
      expect(centerHit!.point.y).toBeCloseTo(0, 6);
      expect(centerHit!.normal.x).toBeCloseTo(0, 6);
      expect(centerHit!.normal.y).toBeCloseTo(0, 6);
      expect(centerHit!.normal.z).toBeCloseTo(1, 6);

      const offCenterHit = placer.place(0.45, -0.35, camera, target, 'z-slice', 1.75, -0.5, []);
      expect(offCenterHit).not.toBeNull();
      expect(offCenterHit!.point.z).toBeCloseTo(1.75, 6);
      expect(offCenterHit!.point.x).toBeGreaterThan(0);
      expect(offCenterHit!.point.y).toBeLessThan(0);
    });

    it('places on exact y = groundY with normal (0, 1, 0) in ground-xz mode', () => {
      const placer = new DepthPlacer();
      const camera = createCamera([0, 3.5, 5], [0, -0.5, 0]);
      const target = new THREE.Vector3(0, -0.5, 0);

      const hit = placer.place(0.15, -0.1, camera, target, 'ground-xz', 0, -0.5, []);
      expect(hit).not.toBeNull();
      expect(hit!.hitMesh).toBe(false);
      expect(hit!.point.y).toBeCloseTo(-0.5, 6);
      expect(hit!.normal.x).toBeCloseTo(0, 6);
      expect(hit!.normal.y).toBeCloseTo(1, 6);
      expect(hit!.normal.z).toBeCloseTo(0, 6);
    });

    it('places on the plane through orbitTarget perpendicular to camera forward vector in view-plane mode', () => {
      const placer = new DepthPlacer();
      const orbitTarget = new THREE.Vector3(1.2, -0.4, -1.8);
      const camera = createCamera([4.5, 3.2, 5.1], [orbitTarget.x, orbitTarget.y, orbitTarget.z]);
      const camForward = new THREE.Vector3();
      camera.getWorldDirection(camForward);

      const hit = placer.place(0.35, -0.25, camera, orbitTarget, 'view-plane', 0, -0.5, []);
      expect(hit).not.toBeNull();
      expect(hit!.hitMesh).toBe(false);

      // Hit lies on plane passing through orbitTarget perpendicular to camForward
      const offsetFromTarget = hit!.point.clone().sub(orbitTarget);
      expect(offsetFromTarget.dot(camForward)).toBeCloseTo(0, 5);

      // Normal faces camera (-camForward)
      expect(hit!.normal.distanceTo(camForward.clone().negate().normalize())).toBeLessThan(1e-5);
    });

    it('raycasts a real BVH-indexed THREE.Mesh in bvh-stack mode, offsets by +STACK_SURFACE_OFFSET * hitNormal, and falls back cleanly on miss', () => {
      ensureMeshBvhPatched();
      const placer = new DepthPlacer();

      const boxGeo = new THREE.BoxGeometry(2, 2, 2);
      boxGeo.computeBoundsTree();
      expect(boxGeo.boundsTree).toBeDefined();

      const boxMat = new THREE.MeshStandardMaterial();
      const boxMesh = new THREE.Mesh(boxGeo, boxMat);
      boxMesh.updateMatrixWorld(true);

      const camera = createCamera([0, 0, 5], [0, 0, 0]);
      const target = new THREE.Vector3(0, 0, 0);

      // Direct hit on front face (z = +1, normal = (0, 0, 1))
      const stackHit = placer.place(0, 0, camera, target, 'bvh-stack', -2, -0.5, [boxMesh]);
      expect(stackHit).not.toBeNull();
      expect(stackHit!.hitMesh).toBe(true);
      expect(stackHit!.normal.x).toBeCloseTo(0, 5);
      expect(stackHit!.normal.y).toBeCloseTo(0, 5);
      expect(stackHit!.normal.z).toBeCloseTo(1, 5);
      expect(stackHit!.point.x).toBeCloseTo(0, 5);
      expect(stackHit!.point.y).toBeCloseTo(0, 5);
      expect(stackHit!.point.z).toBeCloseTo(1 + STACK_SURFACE_OFFSET, 5);

      // Rotated mesh hit verifies world-space normal transform + offset
      boxMesh.rotation.set(0, Math.PI / 4, 0);
      boxMesh.updateMatrixWorld(true);
      const angledHit = placer.place(0.05, 0, camera, target, 'bvh-stack', -2, -0.5, [boxMesh]);
      expect(angledHit).not.toBeNull();
      expect(angledHit!.hitMesh).toBe(true);
      expect(angledHit!.normal.length()).toBeCloseTo(1, 5);
      // Normal must point back toward camera (+z component)
      expect(angledHit!.normal.z).toBeGreaterThan(0.5);

      // Miss falls back cleanly: move mesh out of ray path and aim downward -> lands on groundY
      boxMesh.position.set(25, 0, 0);
      boxMesh.updateMatrixWorld(true);
      const elevatedCam = createCamera([0, 3, 5], [0, -0.5, 0]);
      const groundFallback = placer.place(0, 0, elevatedCam, target, 'bvh-stack', -2, -0.5, [boxMesh]);
      expect(groundFallback).not.toBeNull();
      expect(groundFallback!.hitMesh).toBe(false);
      expect(groundFallback!.point.y).toBeCloseTo(-0.5, 5);

      // Miss with horizontal ray (parallel to ground) falls back to z-slice
      const zFallback = placer.place(0, 0, camera, target, 'bvh-stack', -2, -0.5, [boxMesh]);
      expect(zFallback).not.toBeNull();
      expect(zFallback!.hitMesh).toBe(false);
      expect(zFallback!.point.z).toBeCloseTo(-2, 5);

      boxGeo.disposeBoundsTree?.();
      boxGeo.dispose();
      boxMat.dispose();
    });
  });
});

// ---------------------------------------------------------------------------
// 2. Ribbon3DBrush.ts — Geometry Math & Lifecycle
// ---------------------------------------------------------------------------

describe('Step 5.2 — Ribbon3DBrush Geometry Math & Lifecycle', () => {
  it('buildRibbonGeometryData outputs valid finite buffers, modulates width with pressure, and rotates cross-section normal with barrel twist', () => {
    // < 2 samples returns empty geometry
    const empty = buildRibbonGeometryData([makePoint(0, 0, 0)], 0.2, '#ff3b30');
    expect(empty.vertexCount).toBe(0);
    expect(empty.indexCount).toBe(0);

    const lowPressureSamples = makeStraightSamples(10, { pressure: 0.15, twist: 0 });
    const highPressureSamples = makeStraightSamples(10, { pressure: 1.0, twist: 0 });
    const twistedSamples = makeStraightSamples(10, { pressure: 1.0, twist: Math.PI / 2 });

    const lowData = buildRibbonGeometryData(lowPressureSamples, 0.24, '#3888d8');
    const highData = buildRibbonGeometryData(highPressureSamples, 0.24, '#3888d8');
    const twistData = buildRibbonGeometryData(twistedSamples, 0.24, '#3888d8');

    expect(highData.vertexCount).toBe(10 * 3);
    expect(highData.indexCount).toBe(9 * 12);
    assertValidGeometryBuffers(
      highData.positions,
      highData.normals,
      highData.colors,
      highData.indices,
      highData.vertexCount,
      highData.indexCount,
    );
    assertValidGeometryBuffers(
      twistData.positions,
      twistData.normals,
      twistData.colors,
      twistData.indices,
      twistData.vertexCount,
      twistData.indexCount,
    );

    // Compare ribbon cross-section width (left edge k=0 to right edge k=2) at middle row
    const midRow = 5;
    const rowWidth = (data: ReturnType<typeof buildRibbonGeometryData>, row: number): number => {
      const l = row * 3 * 3;
      const r = (row * 3 + 2) * 3;
      return Math.hypot(
        data.positions[r] - data.positions[l],
        data.positions[r + 1] - data.positions[l + 1],
        data.positions[r + 2] - data.positions[l + 2],
      );
    };

    const wLow = rowWidth(lowData, midRow);
    const wHigh = rowWidth(highData, midRow);
    expect(wHigh).toBeGreaterThan(wLow * 2.0);

    // Barrel twist (0 vs Math.PI / 2) genuinely rotates center surface normal and width axis by 90 degrees
    const centerNorm = (data: ReturnType<typeof buildRibbonGeometryData>, row: number): THREE.Vector3 => {
      const c = (row * 3 + 1) * 3;
      return new THREE.Vector3(data.normals[c], data.normals[c + 1], data.normals[c + 2]);
    };
    const crossAxis = (data: ReturnType<typeof buildRibbonGeometryData>, row: number): THREE.Vector3 => {
      const l = row * 3 * 3;
      const r = (row * 3 + 2) * 3;
      return new THREE.Vector3(
        data.positions[r] - data.positions[l],
        data.positions[r + 1] - data.positions[l + 1],
        data.positions[r + 2] - data.positions[l + 2],
      ).normalize();
    };

    const n0 = centerNorm(highData, midRow);
    const n90 = centerNorm(twistData, midRow);
    expect(Math.abs(n0.dot(n90))).toBeLessThan(1e-5);

    const axis0 = crossAxis(highData, midRow);
    const axis90 = crossAxis(twistData, midRow);
    expect(Math.abs(axis0.dot(axis90))).toBeLessThan(1e-5);

    // Center sunlit spine is brighter than KM-shaded outer edge
    const edgeOff = midRow * 3 * 3;
    const centerOff = (midRow * 3 + 1) * 3;
    const edgeLum = linearLuminance(
      highData.colors[edgeOff],
      highData.colors[edgeOff + 1],
      highData.colors[edgeOff + 2],
    );
    const centerLum = linearLuminance(
      highData.colors[centerOff],
      highData.colors[centerOff + 1],
      highData.colors[centerOff + 2],
    );
    expect(centerLum).toBeGreaterThan(edgeLum);
  });

  it('commits a BVH-indexed mesh and cleanly detaches/reattaches via UndoManager', () => {
    const parent = new THREE.Group();
    const undoManager = new UndoManager();
    const brush = new Ribbon3DBrush();
    const onAttach = vi.fn();
    const onDetach = vi.fn();

    const samples = makeStraightSamples(8, { length: 1.6, pressure: 0.85 });
    brush.beginStroke({
      strokeId: undoManager.allocateStrokeId(),
      parent,
      baseWidth: 0.2,
      colorHex: '#ff5533',
      initialPoint: samples[0],
      onAttach,
      onDetach,
    });
    expect(brush.isActive).toBe(true);
    expect(parent.children).toHaveLength(1); // live preview mesh

    for (let i = 1; i < samples.length; i++) {
      brush.addPoint(samples[i]);
    }

    const commit = brush.endStroke();
    expect(brush.isActive).toBe(false);
    expect(commit).not.toBeNull();
    expect(commit!.action.kind).toBe('geometry3d-node');
    expect(commit!.mesh.geometry.boundsTree).toBeDefined();
    expect(parent.children).toEqual([commit!.mesh]);
    expect(onAttach).toHaveBeenCalledTimes(1);

    undoManager.push(commit!.action);

    // Undo detaches mesh cleanly
    expect(undoManager.undo()).toBe(true);
    expect(parent.children).toHaveLength(0);
    expect(commit!.mesh.parent).toBeNull();
    expect(onDetach).toHaveBeenCalledTimes(1);

    // Redo reattaches the exact same mesh cleanly
    expect(undoManager.redo()).toBe(true);
    expect(parent.children).toEqual([commit!.mesh]);
    expect(commit!.mesh.parent).toBe(parent);
    expect(onAttach).toHaveBeenCalledTimes(2);

    undoManager.dispose();
  });
});

// ---------------------------------------------------------------------------
// 3. Ridge3DBrush.ts — Extruded Mountain Geometry
// ---------------------------------------------------------------------------

describe('Step 5.3 — Ridge3DBrush Extruded Mountain Geometry', () => {
  it('grounds skirts to exact groundY, modulates crest height with pressure, obeys deterministic seed, quantizes terraces, and applies Kubelka-Munk shading', () => {
    const groundY = -0.5;
    const samplesLowP = makeStraightSamples(18, {
      length: 3.0,
      y: groundY,
      pressure: 0.2,
    });
    const samplesHighP = makeStraightSamples(18, {
      length: 3.0,
      y: groundY,
      pressure: 1.0,
    });

    const opts = {
      ridgeHeight: 0.6,
      baseWidth: 0.5,
      groundY,
      noiseAmp: 0.35,
      terraceSteps: 0,
      colorHex: '#4f7d58',
      seed: 4242,
    };

    const ridgeA = buildRidgeGeometryData(samplesHighP, opts);
    const ridgeB = buildRidgeGeometryData(samplesHighP, opts);
    const ridgeDiffSeed = buildRidgeGeometryData(samplesHighP, { ...opts, seed: 9876 });
    const ridgeLowP = buildRidgeGeometryData(samplesLowP, opts);

    expect(ridgeA.vertexCount).toBe(18 * 5);
    assertValidGeometryBuffers(
      ridgeA.positions,
      ridgeA.normals,
      ridgeA.colors,
      ridgeA.indices,
      ridgeA.vertexCount,
      ridgeA.indexCount,
    );

    // Deterministic seed yields bit-identical geometry
    expect(ridgeA.positions).toEqual(ridgeB.positions);
    expect(ridgeA.normals).toEqual(ridgeB.normals);
    expect(ridgeA.colors).toEqual(ridgeB.colors);

    // Different seed changes noisy ridge profile
    let diffCount = 0;
    for (let i = 0; i < ridgeA.positions.length; i++) {
      if (Math.abs(ridgeA.positions[i] - ridgeDiffSeed.positions[i]) > 1e-4) {
        diffCount++;
      }
    }
    expect(diffCount).toBeGreaterThan(0);

    // Every skirt vertex (k = 0 leftBase and k = 4 rightBase) touches exact groundY
    for (let row = 0; row < 18; row++) {
      const leftBaseY = ridgeA.positions[(row * 5 + 0) * 3 + 1];
      const rightBaseY = ridgeA.positions[(row * 5 + 4) * 3 + 1];
      const crestY = ridgeA.positions[(row * 5 + 2) * 3 + 1];

      expect(leftBaseY).toBe(groundY);
      expect(rightBaseY).toBe(groundY);
      expect(crestY).toBeGreaterThan(groundY);
    }

    // Crest height rises strictly higher under higher pressure
    const midRow = 9;
    const midCrestHigh = ridgeA.positions[(midRow * 5 + 2) * 3 + 1];
    const midCrestLow = ridgeLowP.positions[(midRow * 5 + 2) * 3 + 1];
    expect(midCrestHigh - groundY).toBeGreaterThan((midCrestLow - groundY) * 1.6);

    // Kubelka-Munk shading: crest brighter than shoulder, shoulder brighter than shaded valley base
    const baseOff = (midRow * 5 + 0) * 3;
    const shoulderOff = (midRow * 5 + 1) * 3;
    const crestOff = (midRow * 5 + 2) * 3;
    const baseLum = linearLuminance(
      ridgeA.colors[baseOff],
      ridgeA.colors[baseOff + 1],
      ridgeA.colors[baseOff + 2],
    );
    const shoulderLum = linearLuminance(
      ridgeA.colors[shoulderOff],
      ridgeA.colors[shoulderOff + 1],
      ridgeA.colors[shoulderOff + 2],
    );
    const crestLum = linearLuminance(
      ridgeA.colors[crestOff],
      ridgeA.colors[crestOff + 1],
      ridgeA.colors[crestOff + 2],
    );
    expect(crestLum).toBeGreaterThan(shoulderLum);
    expect(shoulderLum).toBeGreaterThan(baseLum);

    // Terrace quantization: terraceSteps = 4 quantizes intermediate heights into discrete steps
    const slopedSamples = makeStraightSamples(24, {
      length: 3.6,
      y: groundY,
      pressure: (i, n) => i / (n - 1),
    });
    const smoothRidge = buildRidgeGeometryData(slopedSamples, {
      ...opts,
      noiseAmp: 0,
      terraceSteps: 0,
    });
    const terracedRidge = buildRidgeGeometryData(slopedSamples, {
      ...opts,
      noiseAmp: 0,
      terraceSteps: 4,
    });

    const distinctHeights = (data: ReturnType<typeof buildRidgeGeometryData>, rows: number): Set<string> => {
      const levels = new Set<string>();
      for (let r = 0; r < rows; r++) {
        levels.add((data.positions[(r * 5 + 2) * 3 + 1] - groundY).toFixed(4));
      }
      return levels;
    };

    const smoothLevels = distinctHeights(smoothRidge, 24);
    const terracedLevels = distinctHeights(terracedRidge, 24);
    expect(terracedLevels.size).toBeLessThan(smoothLevels.size);
    expect(terracedLevels.size).toBeLessThanOrEqual(6);

    // Each terraced crest height aligns with stepSize multiples (or the 0.4 * stepSize floor)
    const stepSize = (opts.ridgeHeight * 1.25) / 4;
    for (let r = 0; r < 24; r++) {
      const h = terracedRidge.positions[(r * 5 + 2) * 3 + 1] - groundY;
      const isFloor = Math.abs(h - stepSize * 0.4) < 1e-4;
      const nearestMultiple = Math.round(h / stepSize) * stepSize;
      const isMultiple = Math.abs(h - nearestMultiple) < 1e-4;
      expect(isFloor || isMultiple).toBe(true);
    }
  });

  it('Ridge3DBrush commits a BVH-indexed mesh and Geometry3DNodeAction with clean Undo/Redo', () => {
    const parent = new THREE.Group();
    const undoManager = new UndoManager();
    const brush = new Ridge3DBrush();
    const samples = makeStraightSamples(6, { length: 2.0, y: -0.5, pressure: 0.9 });

    brush.beginStroke({
      strokeId: undoManager.allocateStrokeId(),
      parent,
      ridgeHeight: 0.45,
      baseWidth: 0.5,
      groundY: -0.5,
      noiseAmp: 0.25,
      terraceSteps: 3,
      colorHex: '#6b8e6b',
      seed: 101,
      initialPoint: samples[0],
    });
    for (let i = 1; i < samples.length; i++) {
      brush.addPoint(samples[i]);
    }

    const commit = brush.endStroke();
    expect(commit).not.toBeNull();
    expect(commit!.action.kind).toBe('geometry3d-node');
    expect(commit!.mesh.geometry.boundsTree).toBeDefined();
    expect(parent.children).toEqual([commit!.mesh]);

    undoManager.push(commit!.action);
    expect(undoManager.undo()).toBe(true);
    expect(parent.children).toHaveLength(0);
    expect(undoManager.redo()).toBe(true);
    expect(parent.children).toEqual([commit!.mesh]);

    undoManager.dispose();
  });
});

// ---------------------------------------------------------------------------
// 4. Tube3DBrush.ts — Swept 3D Tube Geometry
// ---------------------------------------------------------------------------

describe('Step 5.4 — Tube3DBrush Swept 3D Tube Geometry', () => {
  it('buildTubeGeometryData produces valid closed tube geometry for radialSegments = 8 with tapered caps and baseRadius * pressure scaling', () => {
    const empty = buildTubeGeometryData([makePoint(0, 0, 0)], 0.05, 8, '#ff3b30');
    expect(empty.vertexCount).toBe(0);
    expect(empty.indexCount).toBe(0);

    const radialSegments = 8;
    const n = 10;
    const samplesLowP = makeStraightSamples(n, { length: 2.4, pressure: 0.2 });
    const samplesHighP = makeStraightSamples(n, { length: 2.4, pressure: 1.0 });

    const tubeSmall = buildTubeGeometryData(samplesHighP, 0.05, radialSegments, '#2ec4b6');
    const tubeLarge = buildTubeGeometryData(samplesHighP, 0.1, radialSegments, '#2ec4b6');
    const tubeLowP = buildTubeGeometryData(samplesLowP, 0.1, radialSegments, '#2ec4b6');

    // Exact vertex & index counts for closed capped tube: n*seg + 2 caps; (n-1)*seg*6 + 2*seg*3
    expect(tubeLarge.vertexCount).toBe(n * radialSegments + 2);
    expect(tubeLarge.indexCount).toBe((n - 1) * radialSegments * 6 + radialSegments * 3 * 2);

    assertValidGeometryBuffers(
      tubeLarge.positions,
      tubeLarge.normals,
      tubeLarge.colors,
      tubeLarge.indices,
      tubeLarge.vertexCount,
      tubeLarge.indexCount,
    );

    // Measure average ring radius around spine at a given row
    const measureRingRadius = (
      data: ReturnType<typeof buildTubeGeometryData>,
      samples: readonly Stroke3DPoint[],
      row: number,
    ): number => {
      const center = samples[row].position;
      let sum = 0;
      for (let j = 0; j < radialSegments; j++) {
        const o = (row * radialSegments + j) * 3;
        sum += Math.hypot(
          data.positions[o] - center.x,
          data.positions[o + 1] - center.y,
          data.positions[o + 2] - center.z,
        );
      }
      return sum / radialSegments;
    };

    const midRow = 5;
    const rStart = measureRingRadius(tubeLarge, samplesHighP, 0);
    const rMid = measureRingRadius(tubeLarge, samplesHighP, midRow);
    const rEnd = measureRingRadius(tubeLarge, samplesHighP, n - 1);

    // Tapered caps: start and end rings are strictly narrower than mid-stroke ring
    expect(rStart).toBeLessThan(rMid * 0.5);
    expect(rEnd).toBeLessThan(rMid * 0.5);

    // Cap tip vertices extend outward along -T[0] and +T[n-1] (straight path along +X)
    const startCapIdx = n * radialSegments;
    const endCapIdx = n * radialSegments + 1;
    expect(tubeLarge.positions[startCapIdx * 3]).toBeLessThan(samplesHighP[0].position.x);
    expect(tubeLarge.normals[startCapIdx * 3]).toBeCloseTo(-1, 5);
    expect(tubeLarge.positions[endCapIdx * 3]).toBeGreaterThan(samplesHighP[n - 1].position.x);
    expect(tubeLarge.normals[endCapIdx * 3]).toBeCloseTo(1, 5);

    // Radius scales linearly with baseRadius and monotonically with pressure
    const rSmallBase = measureRingRadius(tubeSmall, samplesHighP, midRow);
    const rLowP = measureRingRadius(tubeLowP, samplesLowP, midRow);
    expect(rMid / rSmallBase).toBeCloseTo(2.0, 5);
    expect(rMid).toBeGreaterThan(rLowP * 2.0);
  });

  it('Tube3DBrush commits a BVH-indexed mesh and integrates cleanly with UndoManager', () => {
    const parent = new THREE.Group();
    const undoManager = new UndoManager();
    const brush = new Tube3DBrush();
    const samples = makeStraightSamples(7, { length: 1.8, pressure: 0.7 });

    brush.beginStroke({
      strokeId: undoManager.allocateStrokeId(),
      parent,
      baseRadius: 0.06,
      radialSegments: 8,
      colorHex: '#f59e0b',
      initialPoint: samples[0],
    });
    for (let i = 1; i < samples.length; i++) {
      brush.addPoint(samples[i]);
    }

    const commit = brush.endStroke();
    expect(commit).not.toBeNull();
    expect(commit!.action.kind).toBe('geometry3d-node');
    expect(commit!.mesh.geometry.boundsTree).toBeDefined();
    expect(parent.children).toEqual([commit!.mesh]);

    undoManager.push(commit!.action);
    expect(undoManager.undo()).toBe(true);
    expect(parent.children).toHaveLength(0);
    expect(undoManager.redo()).toBe(true);
    expect(parent.children).toEqual([commit!.mesh]);

    undoManager.dispose();
  });
});

// ---------------------------------------------------------------------------
// 5. ArrayBrush3D.ts + Real UndoManager (O(1) array-range Undo/Redo)
// ---------------------------------------------------------------------------

describe('Step 5.5 — ArrayBrush3D & O(1) ArrayRangeAction Undo/Redo', () => {
  it('packInstanceSlice and unpackInstanceSlice perform bit-exact IEEE-754 round-trips for matrices and RGB colors', () => {
    const matrices: Float32Array[] = [];
    const colors: [number, number, number][] = [];

    for (let i = 0; i < 5; i++) {
      const m = new THREE.Matrix4().compose(
        new THREE.Vector3(-1.375 + i * 0.8125, 0.25 * i - 0.5, 2.125 - i * 0.33),
        new THREE.Quaternion().setFromEuler(new THREE.Euler(0.15 * i, -0.4 * i, 0.25 * i)),
        new THREE.Vector3(0.4 + i * 0.17, 1.1 - i * 0.09, 0.65 + i * 0.05),
      );
      matrices.push(new Float32Array(m.elements));
      colors.push([
        Math.fround(0.11 + i * 0.17),
        Math.fround(0.89 - i * 0.13),
        Math.fround(0.05 + i * 0.21),
      ]);
    }

    const packed = packInstanceSlice(matrices, colors);
    expect(packed.byteLength).toBe(5 * STRIDE_FLOATS * Float32Array.BYTES_PER_ELEMENT);

    const unpacked = unpackInstanceSlice(packed, 5);
    expect(unpacked.matrices).toHaveLength(5);
    expect(unpacked.colors).toHaveLength(5);

    for (let i = 0; i < 5; i++) {
      for (let k = 0; k < 16; k++) {
        // Bit-exact IEEE-754 f32 equality
        expect(unpacked.matrices[i][k]).toBe(matrices[i][k]);
      }
      expect(unpacked.colors[i][0]).toBe(colors[i][0]);
      expect(unpacked.colors[i][1]).toBe(colors[i][1]);
      expect(unpacked.colors[i][2]).toBe(colors[i][2]);
    }

    // Requesting more than available safely clamps to buffer capacity
    const clamped = unpackInstanceSlice(packed, 99);
    expect(clamped.matrices).toHaveLength(5);
    expect(clamped.colors).toHaveLength(5);

    const emptyPacked = packInstanceSlice([], []);
    expect(emptyPacked.byteLength).toBe(0);
    expect(unpackInstanceSlice(emptyPacked, 0)).toEqual({ matrices: [], colors: [] });
  });

  it('executes O(1) Undo/Redo across two strokes with bit-exact matrix & color restoration and preserves state across snapshotAll/restoreAll and Clear-Preserve', () => {
    const undoManager = new UndoManager();
    const arrayBrush = new ArrayBrush3D({ maxInstances: 256 });
    arrayBrush.attachUndoManager(undoManager);

    const readInstanceState = (count: number) => {
      const matArr = arrayBrush.mesh.instanceMatrix.array as Float32Array;
      const colArr = arrayBrush.mesh.instanceColor!.array as Float32Array;
      return {
        matrices: new Float32Array(matArr.subarray(0, count * 16)),
        colors: new Float32Array(colArr.subarray(0, count * 3)),
      };
    };

    // Stroke #1
    arrayBrush.beginStroke({
      strokeId: undoManager.allocateStrokeId(),
      arraySpacing: 0.2,
      jitter: 0.1,
      baseScale: 0.15,
      colorHex: '#e63946',
      initialPoint: makePoint(-1.0, -0.5, 0, { pressure: 0.8 }),
    });
    arrayBrush.addPoint(makePoint(0.0, -0.5, 0, { pressure: 0.9 }));
    const action1 = arrayBrush.endStroke();

    expect(action1).not.toBeNull();
    expect(action1!.kind).toBe('array-range');
    expect(action1!.collectionId).toBe(ARRAY_COLLECTION_ID);
    expect(action1!.startIndex).toBe(0);
    expect(action1!.count).toBeGreaterThan(0);

    const n1 = action1!.count;
    expect(arrayBrush.mesh.count).toBe(n1);
    expect(arrayBrush.count).toBe(n1);
    undoManager.push(action1!);
    const afterStroke1 = readInstanceState(n1);

    // Stroke #2
    arrayBrush.beginStroke({
      strokeId: undoManager.allocateStrokeId(),
      arraySpacing: 0.2,
      jitter: 0.12,
      baseScale: 0.18,
      colorHex: '#457b9d',
      initialPoint: makePoint(0.2, -0.5, 0.4, { pressure: 0.65 }),
    });
    arrayBrush.addPoint(makePoint(1.4, -0.5, 0.4, { pressure: 1.0 }));
    const action2 = arrayBrush.endStroke();

    expect(action2).not.toBeNull();
    expect(action2!.startIndex).toBe(n1);
    expect(action2!.count).toBeGreaterThan(0);

    const n2 = action2!.count;
    const total = n1 + n2;
    expect(arrayBrush.mesh.count).toBe(total);
    expect(arrayBrush.count).toBe(total);
    undoManager.push(action2!);
    const afterStroke2 = readInstanceState(total);

    // Undo Stroke #2 -> exact N1
    expect(undoManager.undo()).toBe(true);
    expect(arrayBrush.mesh.count).toBe(n1);
    expect(arrayBrush.count).toBe(n1);

    // Undo Stroke #1 -> exact 0
    expect(undoManager.undo()).toBe(true);
    expect(arrayBrush.mesh.count).toBe(0);
    expect(arrayBrush.count).toBe(0);

    // Redo Stroke #1 -> exact N1 + bit-exact matrices & colors
    expect(undoManager.redo()).toBe(true);
    expect(arrayBrush.mesh.count).toBe(n1);
    const redone1 = readInstanceState(n1);
    expect(redone1.matrices).toEqual(afterStroke1.matrices);
    expect(redone1.colors).toEqual(afterStroke1.colors);

    // Redo Stroke #2 -> exact N1 + N2 + bit-exact matrices & colors
    expect(undoManager.redo()).toBe(true);
    expect(arrayBrush.mesh.count).toBe(total);
    const redone2 = readInstanceState(total);
    expect(redone2.matrices).toEqual(afterStroke2.matrices);
    expect(redone2.colors).toEqual(afterStroke2.colors);

    // Snapshot/Restore (snapshotAll / restoreAll) across clear
    const snapshot = arrayBrush.snapshotAll();
    expect(snapshot.count).toBe(total);
    arrayBrush.clear();
    expect(arrayBrush.count).toBe(0);
    expect(arrayBrush.mesh.count).toBe(0);

    arrayBrush.restoreAll(snapshot);
    expect(arrayBrush.count).toBe(total);
    expect(arrayBrush.mesh.count).toBe(total);
    const restoredFromSnapshot = readInstanceState(total);
    expect(restoredFromSnapshot.matrices).toEqual(afterStroke2.matrices);
    expect(restoredFromSnapshot.colors).toEqual(afterStroke2.colors);

    // Clear All + Preserve Restore ("One More Undo") via UndoManager
    undoManager.clearAllWithPreserve();
    expect(arrayBrush.count).toBe(0);
    expect(arrayBrush.mesh.count).toBe(0);
    expect(undoManager.canClearPreserve).toBe(true);

    expect(undoManager.undo()).toBe(true);
    expect(arrayBrush.count).toBe(total);
    expect(arrayBrush.mesh.count).toBe(total);
    const restoredFromPreserve = readInstanceState(total);
    expect(restoredFromPreserve.matrices).toEqual(afterStroke2.matrices);
    expect(restoredFromPreserve.colors).toEqual(afterStroke2.colors);

    // Baked export mesh succeeds when instances exist
    const exportMesh = arrayBrush.buildExportMesh();
    expect(exportMesh).not.toBeNull();
    expect((exportMesh!.geometry.getAttribute('position') as THREE.BufferAttribute).count).toBeGreaterThan(0);
    exportMesh!.geometry.dispose();
    (exportMesh!.material as THREE.Material).dispose();

    arrayBrush.dispose();
    undoManager.dispose();
  });
});

// ---------------------------------------------------------------------------
// 6. LandscapeScene3D & Landscape3DToolbar.svelte
// ---------------------------------------------------------------------------

describe('Step 5.6 — LandscapeScene3D & Landscape3DToolbar.svelte', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  describe('LandscapeScene3D', () => {
    it('switches visibility and fog cleanly across wall2d, landscape3d, and hybrid modes', () => {
      const scene = new THREE.Scene();
      const landscape = new LandscapeScene3D({ depthMode: 'z-slice', zSliceDepth: 0 });
      landscape.attachScene(scene);

      // Default 'wall2d': hidden, no fog
      expect(landscape.currentMode).toBe('wall2d');
      expect(landscape.rootGroup.visible).toBe(false);
      expect(landscape.groundGrid.visible).toBe(false);
      expect(landscape.zSliceGuide.visible).toBe(false);
      expect(scene.fog).toBeNull();

      // Switch to 'landscape3d': visible + FogExp2 synced to backdrop
      landscape.onBackdropChange('#202430');
      landscape.onModeChange('landscape3d');
      expect(landscape.rootGroup.visible).toBe(true);
      expect(landscape.groundGrid.visible).toBe(true);
      expect(landscape.zSliceGuide.visible).toBe(true);
      expect(scene.fog).toBeInstanceOf(THREE.FogExp2);
      expect((scene.fog as THREE.FogExp2).color.getHexString()).toBe('202430');

      // Changing depthMode away from z-slice hides the Z-Slice guide plane
      landscape.updateConfig({ depthMode: 'ground-xz' });
      expect(landscape.zSliceGuide.visible).toBe(false);
      expect(landscape.groundGrid.visible).toBe(true);

      // Switch to 'hybrid': visible + NO fog
      landscape.onModeChange('hybrid');
      expect(landscape.rootGroup.visible).toBe(true);
      expect(landscape.groundGrid.visible).toBe(true);
      expect(scene.fog).toBeNull();

      // Back to 'wall2d': hidden + no fog
      landscape.onModeChange('wall2d');
      expect(landscape.rootGroup.visible).toBe(false);
      expect(scene.fog).toBeNull();

      landscape.dispose();
    });

    it('routes strokes across all 4 brush types and restores both 3D meshes and array instances across clear() + Preserve Restore', () => {
      const scene = new THREE.Scene();
      const undoManager = new UndoManager();
      const landscape = new LandscapeScene3D({
        groundY: DEFAULT_GROUND_Y,
        depthMode: 'z-slice',
        zSliceDepth: 0,
        undoManager,
      });
      landscape.attachScene(scene);
      landscape.onModeChange('landscape3d');

      const strokeSpecs: Array<{ brush: Brush3DType; z: number; color: string }> = [
        { brush: 'ribbon', z: 0.0, color: '#ef4444' },
        { brush: 'ridge', z: -0.6, color: '#22c55e' },
        { brush: 'tube', z: 0.6, color: '#3b82f6' },
        { brush: 'array-scatter', z: -1.2, color: '#eab308' },
      ];

      for (const spec of strokeSpecs) {
        landscape.updateConfig({ active3DBrush: spec.brush });
        const pts = makeStraightSamples(6, { length: 1.5, y: DEFAULT_GROUND_Y, z: spec.z });
        landscape.beginStroke(undoManager.allocateStrokeId(), pts[0], spec.color);
        for (let i = 1; i < pts.length; i++) {
          landscape.updateStroke(pts[i]);
        }
        expect(landscape.endStroke(undoManager)).toBe(true);
      }

      // 3 committed geometry meshes (ribbon, ridge, tube) + instanced array scatter
      expect(landscape.strokesGroup.children).toHaveLength(3);
      expect(landscape.committedMeshCount).toBe(3);
      expect(landscape.arrayBrush.count).toBeGreaterThan(0);
      expect(landscape.getStackMeshes()).toHaveLength(4);
      expect(undoManager.undoCount).toBe(4);

      const savedMeshes = [...landscape.strokesGroup.children];
      const savedArrayCount = landscape.arrayBrush.count;
      const savedArrayMatrices = new Float32Array(
        (landscape.arrayBrush.mesh.instanceMatrix.array as Float32Array).subarray(0, savedArrayCount * 16),
      );
      const savedArrayColors = new Float32Array(
        (landscape.arrayBrush.mesh.instanceColor!.array as Float32Array).subarray(0, savedArrayCount * 3),
      );

      // Clear-All + Preserve sequence (matching PaintStudioEngine.clearAll)
      undoManager.clearAllWithPreserve();
      landscape.clear();

      expect(landscape.strokesGroup.children).toHaveLength(0);
      expect(landscape.committedMeshCount).toBe(0);
      expect(landscape.arrayBrush.count).toBe(0);
      expect(landscape.arrayBrush.mesh.count).toBe(0);
      expect(undoManager.canClearPreserve).toBe(true);

      // "One More Undo" restores all 3D meshes AND all array instances bit-exact
      expect(undoManager.undo()).toBe(true);
      expect(landscape.strokesGroup.children).toHaveLength(3);
      expect(landscape.committedMeshCount).toBe(3);
      for (const mesh of savedMeshes) {
        expect(landscape.strokesGroup.children).toContain(mesh);
      }
      expect(landscape.arrayBrush.count).toBe(savedArrayCount);
      expect(landscape.arrayBrush.mesh.count).toBe(savedArrayCount);
      expect(
        new Float32Array(
          (landscape.arrayBrush.mesh.instanceMatrix.array as Float32Array).subarray(0, savedArrayCount * 16),
        ),
      ).toEqual(savedArrayMatrices);
      expect(
        new Float32Array(
          (landscape.arrayBrush.mesh.instanceColor!.array as Float32Array).subarray(0, savedArrayCount * 3),
        ),
      ).toEqual(savedArrayColors);

      // Symmetrical Redo clears both back to blank
      expect(undoManager.redo()).toBe(true);
      expect(landscape.strokesGroup.children).toHaveLength(0);
      expect(landscape.arrayBrush.count).toBe(0);

      landscape.dispose();
      undoManager.dispose();
    });

    it('gates pointer strokes by mode and hybrid activeTool via onPointerDown/Move/Up', () => {
      const undoManager = new UndoManager();
      const landscape = new LandscapeScene3D({
        active3DBrush: 'ribbon',
        depthMode: 'z-slice',
        zSliceDepth: 0,
        undoManager,
      });
      const camera = createCamera([0, 0, 5], [0, 0, 0]);

      const makeCtx = (
        overrides: Partial<Landscape3DStrokeContext>,
      ): Landscape3DStrokeContext => ({
        sample: makePointerSample(),
        normX: 0.5,
        normY: 0.5,
        camera,
        orbitTarget: new THREE.Vector3(0, 0, 0),
        activeTool: 'brush',
        colorHex: '#38bdf8',
        colorLinear: { r: 0.04, g: 0.51, b: 0.94 },
        undoManager,
        mode: 'landscape3d',
        ...overrides,
      });

      // Rejected in wall2d mode
      expect(landscape.onPointerDown(makeCtx({ mode: 'wall2d' }))).toBe(false);
      // Rejected in hybrid mode when eraser/eyedropper is active (falls through to 2D wall)
      expect(landscape.onPointerDown(makeCtx({ mode: 'hybrid', activeTool: 'eraser' }))).toBe(false);
      expect(landscape.onPointerDown(makeCtx({ mode: 'hybrid', activeTool: 'eyedropper' }))).toBe(false);

      // Accepted in landscape3d mode and commits a mesh on pointerUp
      expect(landscape.onPointerDown(makeCtx({ normX: 0.3, normY: 0.5 }))).toBe(true);
      landscape.onPointerMove(makeCtx({ normX: 0.5, normY: 0.45 }));
      landscape.onPointerUp(makeCtx({ normX: 0.7, normY: 0.5 }));

      expect(landscape.strokesGroup.children).toHaveLength(1);
      expect(undoManager.undoCount).toBe(1);

      landscape.dispose();
      undoManager.dispose();
    });
  });

  describe('Landscape3DToolbar.svelte', () => {
    it('mounts in happy-dom and invokes callbacks for all brush, depth mode, Orbit, Export .glb, and pointer-hover interactions', async () => {
      const onSelectBrush = vi.fn();
      const onSelectDepthMode = vi.fn();
      const onToggleOrbit = vi.fn();
      const onExportGlb = vi.fn();
      const onPointerOverUi = vi.fn();

      const { container, getByRole, rerender } = render(Landscape3DToolbar, {
        props: {
          active3DBrush: 'ribbon' as Brush3DType,
          depthMode: 'z-slice' as DepthMode,
          orbitActive: false,
          exporting: false,
          onSelectBrush,
          onSelectDepthMode,
          onToggleOrbit,
          onExportGlb,
          onPointerOverUi,
        },
      });

      // Brush buttons: Ribbon, Ridge, Tube, Array
      const brushButtons: Array<[string, Brush3DType]> = [
        ['Ribbon', 'ribbon'],
        ['Ridge', 'ridge'],
        ['Tube', 'tube'],
        ['Array', 'array-scatter'],
      ];
      expect(getByRole('button', { name: 'Ribbon' }).getAttribute('aria-pressed')).toBe('true');
      expect(getByRole('button', { name: 'Ridge' }).getAttribute('aria-pressed')).toBe('false');

      for (const [label, expectedId] of brushButtons) {
        await fireEvent.click(getByRole('button', { name: label }));
        expect(onSelectBrush).toHaveBeenLastCalledWith(expectedId);
      }
      expect(onSelectBrush).toHaveBeenCalledTimes(4);

      // Depth mode buttons: Z-Slice, Stack, Ground, View
      const depthButtons: Array<[string, DepthMode]> = [
        ['Z-Slice', 'z-slice'],
        ['Stack', 'bvh-stack'],
        ['Ground', 'ground-xz'],
        ['View', 'view-plane'],
      ];
      expect(getByRole('button', { name: 'Z-Slice' }).getAttribute('aria-pressed')).toBe('true');

      for (const [label, expectedMode] of depthButtons) {
        await fireEvent.click(getByRole('button', { name: label }));
        expect(onSelectDepthMode).toHaveBeenLastCalledWith(expectedMode);
      }
      expect(onSelectDepthMode).toHaveBeenCalledTimes(4);

      // Orbit toggle button
      const orbitBtn = container.querySelector<HTMLButtonElement>('.orbit-btn')!;
      expect(orbitBtn).not.toBeNull();
      expect(orbitBtn.getAttribute('aria-pressed')).toBe('false');
      await fireEvent.click(orbitBtn);
      expect(onToggleOrbit).toHaveBeenCalledTimes(1);

      await rerender({ orbitActive: true });
      expect(orbitBtn.getAttribute('aria-pressed')).toBe('true');
      expect(orbitBtn.classList.contains('active')).toBe(true);

      // Export .glb button
      const exportBtn = container.querySelector<HTMLButtonElement>('.export-btn')!;
      expect(exportBtn).not.toBeNull();
      expect(exportBtn.textContent?.trim()).toBe('Export .glb');
      expect(exportBtn.disabled).toBe(false);
      await fireEvent.click(exportBtn);
      expect(onExportGlb).toHaveBeenCalledTimes(1);

      // Exporting state disables button and updates label
      await rerender({ exporting: true });
      expect(exportBtn.disabled).toBe(true);
      expect(exportBtn.textContent?.trim()).toBe('Exporting…');

      // Pointer hover callbacks on toolbar container
      const toolbar = getByRole('toolbar', { name: '3D Landscape tools' });
      await fireEvent.pointerEnter(toolbar);
      expect(onPointerOverUi).toHaveBeenLastCalledWith(true);
      await fireEvent.pointerLeave(toolbar);
      expect(onPointerOverUi).toHaveBeenLastCalledWith(false);
    });
  });
});

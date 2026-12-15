import { describe, expect, it, vi } from 'vitest';
import {
  UndoManager,
  type ActiveDripJob,
  type ArrayCollectionAdapter,
  type Canvas2DUndoTarget,
  type ClearPreserveAction,
  type Geometry3DNodeAction,
  type TileDiff,
  type TileSnapshot,
  type UndoStateSnapshot,
} from '../src/engine/UndoManager';

const MOCK_TILE_W = 2;
const MOCK_TILE_H = 2;
const MOCK_TILE_BYTES = MOCK_TILE_W * MOCK_TILE_H * 4;

function makePixels(fillByte: number): Uint8Array {
  return new Uint8Array(MOCK_TILE_BYTES).fill(fillByte);
}

function makeTileDiff(tx: number, ty: number, beforeByte: number, afterByte: number): TileDiff {
  return {
    key: `${tx},${ty}`,
    tx,
    ty,
    x: tx * MOCK_TILE_W,
    y: ty * MOCK_TILE_H,
    width: MOCK_TILE_W,
    height: MOCK_TILE_H,
    before: makePixels(beforeByte),
    after: makePixels(afterByte),
  };
}

class MockCanvas2DTarget implements Canvas2DUndoTarget {
  readonly tiles = new Map<string, Uint8Array>();
  clearCount = 0;
  readonly eventLog: string[];

  constructor(initialKeys: readonly string[] = ['0,0', '0,1', '1,0'], eventLog: string[] = []) {
    this.eventLog = eventLog;
    for (const key of initialKeys) {
      this.tiles.set(key, makePixels(0));
    }
  }

  paintTile(key: string, fillByte: number): void {
    this.tiles.set(key, makePixels(fillByte));
  }

  readTileByte(key: string): number {
    return this.tiles.get(key)?.[0] ?? -1;
  }

  restoreTiles(snapshots: readonly TileSnapshot[]): void {
    this.eventLog.push(`canvas:restore(${snapshots.map((s) => `${s.key}=${s.pixels[0]}`).join(',')})`);
    for (const snap of snapshots) {
      this.tiles.set(snap.key, new Uint8Array(snap.pixels));
    }
  }

  captureFullCanvas(): TileSnapshot[] {
    const out: TileSnapshot[] = [];
    for (const [key, pixels] of this.tiles.entries()) {
      const [txStr, tyStr] = key.split(',');
      const tx = Number(txStr);
      const ty = Number(tyStr);
      out.push({
        key,
        tx,
        ty,
        x: tx * MOCK_TILE_W,
        y: ty * MOCK_TILE_H,
        width: MOCK_TILE_W,
        height: MOCK_TILE_H,
        pixels: new Uint8Array(pixels),
      });
    }
    return out;
  }

  clearCanvas(): void {
    this.clearCount++;
    this.eventLog.push('canvas:clear');
    for (const key of this.tiles.keys()) {
      this.tiles.set(key, makePixels(0));
    }
  }
}

class MockFloat32ArrayAdapter implements ArrayCollectionAdapter {
  readonly backing: Float32Array;
  count = 0;
  readonly truncateCalls: number[] = [];
  readonly restoreCalls: Array<{ startIndex: number; count: number }> = [];
  readonly eventLog: string[];

  constructor(capacity = 64, eventLog: string[] = []) {
    this.backing = new Float32Array(capacity);
    this.eventLog = eventLog;
  }

  append(values: readonly number[]): { startIndex: number; count: number; sliceData: ArrayBuffer } {
    const startIndex = this.count;
    const slice = new Float32Array(values);
    this.backing.set(slice, startIndex);
    this.count += slice.length;
    return {
      startIndex,
      count: slice.length,
      sliceData: slice.buffer.slice(0),
    };
  }

  activeValues(): Float32Array {
    return this.backing.slice(0, this.count);
  }

  truncateTo(newCount: number): void {
    this.truncateCalls.push(newCount);
    this.eventLog.push(`array:truncateTo(${newCount})`);
    // Zero out truncated tail to prove Redo truly restores from sliceData rather than stale backing memory
    this.backing.fill(0, newCount, this.count);
    this.count = newCount;
  }

  restoreSlice(startIndex: number, count: number, sliceData: ArrayBuffer): void {
    this.restoreCalls.push({ startIndex, count });
    this.eventLog.push(`array:restoreSlice(${startIndex},${count})`);
    const src = new Float32Array(sliceData, 0, count);
    this.backing.set(src, startIndex);
    this.count = Math.max(this.count, startIndex + count);
  }
}

function createMock3DNodeAction(
  strokeId: number,
  label: string,
  eventLog: string[] = [],
): Geometry3DNodeAction & {
  attached: boolean;
  disposed: boolean;
  attachSpy: ReturnType<typeof vi.fn>;
  detachSpy: ReturnType<typeof vi.fn>;
  disposeSpy: ReturnType<typeof vi.fn>;
} {
  let attached = true;
  let disposed = false;

  const attachSpy = vi.fn(() => {
    attached = true;
    eventLog.push(`3d:attach(${label})`);
  });
  const detachSpy = vi.fn(() => {
    attached = false;
    eventLog.push(`3d:detach(${label})`);
  });
  const disposeSpy = vi.fn(() => {
    disposed = true;
    eventLog.push(`3d:dispose(${label})`);
  });

  return {
    kind: 'geometry3d-node',
    strokeId,
    node: { label },
    get attached() {
      return attached;
    },
    get disposed() {
      return disposed;
    },
    attachSpy,
    detachSpy,
    disposeSpy,
    attach: attachSpy,
    detach: detachSpy,
    dispose: disposeSpy,
  };
}

function createMockDripJob(strokeId: number): ActiveDripJob & {
  cancelSpy: ReturnType<typeof vi.fn>;
} {
  let running = true;
  const cancelSpy = vi.fn(() => {
    running = false;
  });

  return {
    strokeId,
    cancelSpy,
    cancel: cancelSpy,
    isRunning: () => running,
    getPoints: () => [{ u: 0.5, v: 0.5, radius: 0.01, opacity: 0.8, t: 0 }],
  };
}

describe('UndoManager — canvas2d-tiles Core Lifecycle', () => {
  it('pushes strokes, restores before/after tiles on undo/redo, trims redo tail on new push, and emits accurate state snapshots', () => {
    const canvas = new MockCanvas2DTarget(['0,0', '1,0']);
    const snapshots: UndoStateSnapshot[] = [];
    const manager = new UndoManager({
      canvasTarget: canvas,
      onChange: (snap) => snapshots.push(snap),
    });

    expect(manager.getStateSnapshot()).toEqual({
      canUndo: false,
      canRedo: false,
      canClearPreserve: false,
      undoCount: 0,
      redoCount: 0,
      activeDripCount: 0,
    });

    // Stroke #1 paints tile 0,0: 0 -> 100
    const s1 = manager.allocateStrokeId();
    canvas.paintTile('0,0', 100);
    manager.push({
      kind: 'canvas2d-tiles',
      strokeId: s1,
      tiles: [makeTileDiff(0, 0, 0, 100)],
    });

    // Stroke #2 paints tile 0,0: 100 -> 200
    const s2 = manager.allocateStrokeId();
    canvas.paintTile('0,0', 200);
    manager.push({
      kind: 'canvas2d-tiles',
      strokeId: s2,
      tiles: [makeTileDiff(0, 0, 100, 200)],
    });

    expect(manager.canUndo).toBe(true);
    expect(manager.canRedo).toBe(false);
    expect(manager.undoCount).toBe(2);
    expect(manager.redoCount).toBe(0);

    // Undo Stroke #2 -> restores 100
    expect(manager.undo()).toBe(true);
    expect(canvas.readTileByte('0,0')).toBe(100);
    expect(manager.undoCount).toBe(1);
    expect(manager.redoCount).toBe(1);
    expect(manager.canRedo).toBe(true);

    // Undo Stroke #1 -> restores 0
    expect(manager.undo()).toBe(true);
    expect(canvas.readTileByte('0,0')).toBe(0);
    expect(manager.canUndo).toBe(false);
    expect(manager.canRedo).toBe(true);
    expect(manager.undo()).toBe(false);

    // Redo Stroke #1 -> restores 100
    expect(manager.redo()).toBe(true);
    expect(canvas.readTileByte('0,0')).toBe(100);
    expect(manager.undoCount).toBe(1);
    expect(manager.redoCount).toBe(1);

    // New Stroke #3 trims redo tail (Stroke #2 becomes unreachable)
    const s3 = manager.allocateStrokeId();
    canvas.paintTile('1,0', 77);
    manager.push({
      kind: 'canvas2d-tiles',
      strokeId: s3,
      tiles: [makeTileDiff(1, 0, 0, 77)],
    });

    expect(manager.canRedo).toBe(false);
    expect(manager.redoCount).toBe(0);
    expect(manager.undoCount).toBe(2);
    expect(manager.redo()).toBe(false);
    expect(snapshots[snapshots.length - 1]).toEqual(manager.getStateSnapshot());
  });
});

describe('UndoManager — Async Drip Animation Lifecycle', () => {
  it('cancels active drip job on Undo while still running, fires onDripCancelled, decrements activeDripCount, and restores before tiles', () => {
    const canvas = new MockCanvas2DTarget(['0,0']);
    const cancelledIds: number[] = [];
    const manager = new UndoManager({
      canvasTarget: canvas,
      onDripCancelled: (id) => cancelledIds.push(id),
    });

    const s1 = manager.allocateStrokeId();
    canvas.paintTile('0,0', 120);
    manager.push({
      kind: 'canvas2d-tiles',
      strokeId: s1,
      tiles: [makeTileDiff(0, 0, 0, 120)],
    });

    const job = createMockDripJob(s1);
    manager.registerDripJob(s1, job);
    expect(manager.activeDripCount).toBe(1);
    expect(job.isRunning()).toBe(true);

    // Undo while drip is still running
    expect(manager.undo()).toBe(true);

    expect(job.cancelSpy).toHaveBeenCalledTimes(1);
    expect(job.isRunning()).toBe(false);
    expect(cancelledIds).toEqual([s1]);
    expect(manager.activeDripCount).toBe(0);
    expect(canvas.readTileByte('0,0')).toBe(0);

    // Settling an already-undone drip returns false cleanly
    expect(manager.settleDripJob(s1, [makeTileDiff(0, 0, 120, 150)])).toBe(false);
  });

  it('merges settled drip tile diffs into Stroke #1 when idle so Undo removes BOTH spray + drip and Redo restores BOTH', () => {
    const canvas = new MockCanvas2DTarget(['0,0', '0,1']);
    const manager = new UndoManager({ canvasTarget: canvas });

    // Stroke #1 sprays tile 0,0: 0 -> 100
    const s1 = manager.allocateStrokeId();
    canvas.paintTile('0,0', 100);
    manager.push({
      kind: 'canvas2d-tiles',
      strokeId: s1,
      tiles: [makeTileDiff(0, 0, 0, 100)],
    });

    const job = createMockDripJob(s1);
    manager.registerDripJob(s1, job);
    expect(manager.activeDripCount).toBe(1);

    // Drip settles on existing tile 0,0 (100 -> 140) AND runs down into new tile 0,1 (0 -> 90)
    canvas.paintTile('0,0', 140);
    canvas.paintTile('0,1', 90);
    const settledDiffs = [
      makeTileDiff(0, 0, 100, 140),
      makeTileDiff(0, 1, 0, 90),
    ];

    expect(manager.settleDripJob(s1, settledDiffs)).toBe(true);
    expect(manager.activeDripCount).toBe(0);

    // Mutate caller's buffers afterward to verify UndoManager defensively copied settled buffers
    settledDiffs[0].after.fill(99);
    settledDiffs[1].before.fill(88);

    // Single Undo removes BOTH spray and settled drip (preserving earliest before = 0 on 0,0 and 0 on 0,1)
    expect(manager.undo()).toBe(true);
    expect(canvas.readTileByte('0,0')).toBe(0);
    expect(canvas.readTileByte('0,1')).toBe(0);

    // Single Redo brings BOTH spray and settled drip back (140 on 0,0 and 90 on 0,1)
    expect(manager.redo()).toBe(true);
    expect(canvas.readTileByte('0,0')).toBe(140);
    expect(canvas.readTileByte('0,1')).toBe(90);
  });

  it('handles interleaved strokes cleanly: Stroke #1 drip settles after Stroke #2 commits without clobbering earliest before buffers', () => {
    const canvas = new MockCanvas2DTarget(['0,0', '0,1', '1,0']);
    const manager = new UndoManager({ canvasTarget: canvas });

    // Stroke #1 sprays tile 0,0 (0 -> 50) and spawns async drip
    const s1 = manager.allocateStrokeId();
    canvas.paintTile('0,0', 50);
    manager.push({
      kind: 'canvas2d-tiles',
      strokeId: s1,
      tiles: [makeTileDiff(0, 0, 0, 50)],
    });
    const drip1 = createMockDripJob(s1);
    manager.registerDripJob(s1, drip1);

    // Stroke #2 starts & commits on tile 1,0 (0 -> 210) while Stroke #1 drip is STILL running
    const s2 = manager.allocateStrokeId();
    canvas.paintTile('1,0', 210);
    manager.push({
      kind: 'canvas2d-tiles',
      strokeId: s2,
      tiles: [makeTileDiff(1, 0, 0, 210)],
    });
    expect(manager.activeDripCount).toBe(1);

    // Stroke #1 drip now settles into tile 0,0 (50 -> 85) and tile 0,1 (0 -> 65)
    canvas.paintTile('0,0', 85);
    canvas.paintTile('0,1', 65);
    const settled = manager.settleDripJob(s1, [
      makeTileDiff(0, 0, 50, 85),
      makeTileDiff(0, 1, 0, 65),
    ]);
    expect(settled).toBe(true);
    expect(manager.activeDripCount).toBe(0);

    // Undo Stroke #2: only tile 1,0 reverts to 0; Stroke #1 spray+drip stay intact
    expect(manager.undo()).toBe(true);
    expect(canvas.readTileByte('1,0')).toBe(0);
    expect(canvas.readTileByte('0,0')).toBe(85);
    expect(canvas.readTileByte('0,1')).toBe(65);

    // Undo Stroke #1: tile 0,0 reverts all the way to earliest before (0, NOT 50!) and tile 0,1 reverts to 0
    expect(manager.undo()).toBe(true);
    expect(canvas.readTileByte('0,0')).toBe(0);
    expect(canvas.readTileByte('0,1')).toBe(0);
    expect(canvas.readTileByte('1,0')).toBe(0);

    // Redo Stroke #1 then Stroke #2 restores exact post-drip and post-stroke-2 state
    expect(manager.redo()).toBe(true);
    expect(canvas.readTileByte('0,0')).toBe(85);
    expect(canvas.readTileByte('0,1')).toBe(65);
    expect(canvas.readTileByte('1,0')).toBe(0);

    expect(manager.redo()).toBe(true);
    expect(canvas.readTileByte('1,0')).toBe(210);
  });
});

describe('UndoManager — array-range (Typed Array Brushes)', () => {
  it('truncates on Undo and restores bit-exact Float32Array slices on Redo across multiple strokes', () => {
    const adapter = new MockFloat32ArrayAdapter(32);
    const manager = new UndoManager();
    manager.registerArrayAdapter('scatter-instances', adapter);

    const stroke1Floats = [1.25, -2.5, 3.75, 4.125];
    const stroke2Floats = [10.5, 20.25, 30.75, -40.5, 50.125, 60.0];

    // Stroke #1 appends [0..4)
    const slice1 = adapter.append(stroke1Floats);
    expect(slice1.startIndex).toBe(0);
    expect(slice1.count).toBe(4);
    manager.push({
      kind: 'array-range',
      strokeId: manager.allocateStrokeId(),
      collectionId: 'scatter-instances',
      startIndex: slice1.startIndex,
      count: slice1.count,
      sliceData: slice1.sliceData,
    });

    // Stroke #2 appends [4..10)
    const slice2 = adapter.append(stroke2Floats);
    expect(slice2.startIndex).toBe(4);
    expect(slice2.count).toBe(6);
    manager.push({
      kind: 'array-range',
      strokeId: manager.allocateStrokeId(),
      collectionId: 'scatter-instances',
      startIndex: slice2.startIndex,
      count: slice2.count,
      sliceData: slice2.sliceData,
    });

    expect(adapter.count).toBe(10);

    // Undo Stroke #2 -> truncateTo(4)
    expect(manager.undo()).toBe(true);
    expect(adapter.truncateCalls).toEqual([4]);
    expect(adapter.count).toBe(4);
    expect(Array.from(adapter.activeValues())).toEqual(stroke1Floats);

    // Undo Stroke #1 -> truncateTo(0)
    expect(manager.undo()).toBe(true);
    expect(adapter.truncateCalls).toEqual([4, 0]);
    expect(adapter.count).toBe(0);

    // Redo Stroke #1 -> restoreSlice(0, 4, data) with bit-exact IEEE-754 float values
    expect(manager.redo()).toBe(true);
    expect(adapter.restoreCalls).toEqual([{ startIndex: 0, count: 4 }]);
    expect(adapter.count).toBe(4);
    const expectedBits1 = new Uint32Array(new Float32Array(stroke1Floats).buffer);
    const actualBits1 = new Uint32Array(adapter.activeValues().buffer);
    expect(Array.from(actualBits1)).toEqual(Array.from(expectedBits1));

    // Redo Stroke #2 -> restoreSlice(4, 6, data) with bit-exact values
    expect(manager.redo()).toBe(true);
    expect(adapter.restoreCalls).toEqual([
      { startIndex: 0, count: 4 },
      { startIndex: 4, count: 6 },
    ]);
    expect(adapter.count).toBe(10);
    const expectedBitsAll = new Uint32Array(
      new Float32Array([...stroke1Floats, ...stroke2Floats]).buffer,
    );
    const actualBitsAll = new Uint32Array(adapter.activeValues().buffer);
    expect(Array.from(actualBitsAll)).toEqual(Array.from(expectedBitsAll));
  });
});

describe('UndoManager — geometry3d-node Resource Lifecycle', () => {
  it('calls detach (not dispose) on Undo, attach on Redo, and disposes evicted nodes on redo-trim and maxSteps overflow', () => {
    const manager = new UndoManager({ maxSteps: 2 });

    const node1 = createMock3DNodeAction(manager.allocateStrokeId(), 'ribbon-1');
    const node2 = createMock3DNodeAction(manager.allocateStrokeId(), 'ribbon-2');
    const node3 = createMock3DNodeAction(manager.allocateStrokeId(), 'ribbon-3');
    const node4 = createMock3DNodeAction(manager.allocateStrokeId(), 'ribbon-4');

    manager.push(node1);
    manager.push(node2);

    // Undo node2 -> detach() only, NOT dispose()
    expect(manager.undo()).toBe(true);
    expect(node2.detachSpy).toHaveBeenCalledTimes(1);
    expect(node2.disposeSpy).not.toHaveBeenCalled();
    expect(node2.attached).toBe(false);

    // Redo node2 -> attach()
    expect(manager.redo()).toBe(true);
    expect(node2.attachSpy).toHaveBeenCalledTimes(1);
    expect(node2.attached).toBe(true);

    // Undo node2 again, then push node3 -> node2 is evicted from redo stack and disposed!
    expect(manager.undo()).toBe(true);
    expect(node2.disposeSpy).not.toHaveBeenCalled();

    manager.push(node3);
    expect(node2.disposeSpy).toHaveBeenCalledTimes(1);
    expect(node2.disposed).toBe(true);
    expect(node1.disposeSpy).not.toHaveBeenCalled();

    // Stack currently holds [node1, node3] at maxSteps = 2; pushing node4 evicts & disposes oldest (node1)
    manager.push(node4);
    expect(node1.disposeSpy).toHaveBeenCalledTimes(1);
    expect(node1.disposed).toBe(true);
    expect(node3.disposeSpy).not.toHaveBeenCalled();
    expect(node4.disposeSpy).not.toHaveBeenCalled();
    expect(manager.undoCount).toBe(2);
  });
});

describe('UndoManager — composite Atomic Hybrid Steps', () => {
  it('runs Undo in strict reverse child order and Redo in strict forward child order across 2D + Array + 3D children', () => {
    const log: string[] = [];
    const canvas = new MockCanvas2DTarget(['0,0'], log);
    const arrayAdapter = new MockFloat32ArrayAdapter(16, log);
    const manager = new UndoManager({ canvasTarget: canvas });
    manager.registerArrayAdapter('hybrid-dots', arrayAdapter);

    const strokeId = manager.allocateStrokeId();
    canvas.paintTile('0,0', 180);
    const slice = arrayAdapter.append([5.5, 6.25]);
    const node3d = createMock3DNodeAction(strokeId, 'ridge-1', log);

    manager.push({
      kind: 'composite',
      strokeId,
      children: [
        {
          kind: 'canvas2d-tiles',
          strokeId,
          tiles: [makeTileDiff(0, 0, 0, 180)],
        },
        {
          kind: 'array-range',
          strokeId,
          collectionId: 'hybrid-dots',
          startIndex: slice.startIndex,
          count: slice.count,
          sliceData: slice.sliceData,
        },
        node3d,
      ],
    });

    log.length = 0;

    // Undo executes children in reverse order: 3D -> Array -> 2D
    expect(manager.undo()).toBe(true);
    expect(log).toEqual([
      '3d:detach(ridge-1)',
      'array:truncateTo(0)',
      'canvas:restore(0,0=0)',
    ]);
    expect(canvas.readTileByte('0,0')).toBe(0);
    expect(arrayAdapter.count).toBe(0);
    expect(node3d.attached).toBe(false);
    expect(node3d.disposeSpy).not.toHaveBeenCalled();

    log.length = 0;

    // Redo executes children in forward order: 2D -> Array -> 3D
    expect(manager.redo()).toBe(true);
    expect(log).toEqual([
      'canvas:restore(0,0=180)',
      'array:restoreSlice(0,2)',
      '3d:attach(ridge-1)',
    ]);
    expect(canvas.readTileByte('0,0')).toBe(180);
    expect(Array.from(arrayAdapter.activeValues())).toEqual([5.5, 6.25]);
    expect(node3d.attached).toBe(true);

    // Undoing and pushing a fresh stroke disposes child 3D node inside evicted composite
    expect(manager.undo()).toBe(true);
    manager.push({
      kind: 'canvas2d-tiles',
      strokeId: manager.allocateStrokeId(),
      tiles: [makeTileDiff(0, 0, 0, 42)],
    });
    expect(node3d.disposeSpy).toHaveBeenCalledTimes(1);
  });
});

describe('UndoManager — clear-preserve (DGW Clear All + Preserve Restore)', () => {
  it('supports Clear All -> One-More-Undo restore -> symmetric Redo back to blank -> clean invalidation on new stroke', () => {
    const canvas = new MockCanvas2DTarget(['0,0']);
    const arrayAdapter = new MockFloat32ArrayAdapter(16);
    const cancelledDrips: number[] = [];
    const manager = new UndoManager({
      canvasTarget: canvas,
      onDripCancelled: (id) => cancelledDrips.push(id),
    });
    manager.registerArrayAdapter('particles', arrayAdapter);

    // Paint 2D stroke + register running drip + append array range + add 3D node
    const s1 = manager.allocateStrokeId();
    canvas.paintTile('0,0', 222);
    manager.push({
      kind: 'canvas2d-tiles',
      strokeId: s1,
      tiles: [makeTileDiff(0, 0, 0, 222)],
    });
    const drip = createMockDripJob(s1);
    manager.registerDripJob(s1, drip);

    const slice = arrayAdapter.append([7.0, 8.0]);
    manager.push({
      kind: 'array-range',
      strokeId: manager.allocateStrokeId(),
      collectionId: 'particles',
      startIndex: slice.startIndex,
      count: slice.count,
      sliceData: slice.sliceData,
    });

    const node3d = createMock3DNodeAction(manager.allocateStrokeId(), 'tube-1');
    manager.push(node3d);

    // Clear All with Preserve
    manager.clearAllWithPreserve();

    expect(cancelledDrips).toEqual([s1]);
    expect(manager.activeDripCount).toBe(0);
    expect(canvas.readTileByte('0,0')).toBe(0);
    expect(arrayAdapter.count).toBe(0);
    expect(node3d.attached).toBe(false);
    expect(node3d.disposeSpy).not.toHaveBeenCalled();

    expect(manager.hasPreserve).toBe(true);
    expect(manager.isPreserveRestored).toBe(false);
    expect(manager.canClearPreserve).toBe(true);
    expect(manager.canUndo).toBe(true);
    expect(manager.canRedo).toBe(false);
    expect(manager.undoCount).toBe(0);

    // Undo on blank canvas ("One More Undo") restores preserved artwork
    expect(manager.undo()).toBe(true);
    expect(manager.isPreserveRestored).toBe(true);
    expect(manager.canClearPreserve).toBe(false);
    expect(manager.canUndo).toBe(false);
    expect(manager.canRedo).toBe(true);
    expect(canvas.readTileByte('0,0')).toBe(222);
    expect(Array.from(arrayAdapter.activeValues())).toEqual([7.0, 8.0]);
    expect(node3d.attached).toBe(true);

    // Repeated Undo while already restored returns false (never stuck or double-restored)
    expect(manager.undo()).toBe(false);

    // Redo toggles cleanly back to blank
    expect(manager.redo()).toBe(true);
    expect(manager.isPreserveRestored).toBe(false);
    expect(manager.canClearPreserve).toBe(true);
    expect(manager.canUndo).toBe(true);
    expect(manager.canRedo).toBe(false);
    expect(canvas.readTileByte('0,0')).toBe(0);
    expect(arrayAdapter.count).toBe(0);
    expect(node3d.attached).toBe(false);

    // Repeatable toggle: Undo restores again, Redo clears again
    expect(manager.undo()).toBe(true);
    expect(manager.isPreserveRestored).toBe(true);
    expect(canvas.readTileByte('0,0')).toBe(222);

    expect(manager.redo()).toBe(true);
    expect(manager.isPreserveRestored).toBe(false);
    expect(canvas.readTileByte('0,0')).toBe(0);

    // Pushing a fresh stroke while blank invalidates preserve cleanly and disposes unreachable 3D node
    canvas.paintTile('0,0', 55);
    manager.push({
      kind: 'canvas2d-tiles',
      strokeId: manager.allocateStrokeId(),
      tiles: [makeTileDiff(0, 0, 0, 55)],
    });

    expect(manager.hasPreserve).toBe(false);
    expect(manager.isPreserveRestored).toBe(false);
    expect(manager.canClearPreserve).toBe(false);
    expect(manager.canUndo).toBe(true);
    expect(manager.canRedo).toBe(false);
    expect(node3d.disposeSpy).toHaveBeenCalledTimes(1);
  });

  it('keeps restored 3D nodes alive (not disposed) when pushing a fresh stroke after preserve restore, and supports direct ClearPreserveAction', () => {
    const canvas = new MockCanvas2DTarget(['0,0']);
    const manager = new UndoManager({ canvasTarget: canvas });

    const node = createMock3DNodeAction(manager.allocateStrokeId(), 'alive-after-restore');
    canvas.paintTile('0,0', 144);
    manager.push(node);

    manager.clearAllWithPreserve();
    expect(manager.undo()).toBe(true);
    expect(manager.isPreserveRestored).toBe(true);
    expect(node.attached).toBe(true);

    // Pushing a new stroke while preserve IS restored invalidates preserve without disposing the live restored node
    canvas.paintTile('0,0', 199);
    manager.push({
      kind: 'canvas2d-tiles',
      strokeId: manager.allocateStrokeId(),
      tiles: [makeTileDiff(0, 0, 144, 199)],
    });
    expect(manager.hasPreserve).toBe(false);
    expect(node.disposeSpy).not.toHaveBeenCalled();

    // Direct ClearPreserveAction on undo stack restores on Undo and clears on Redo
    const directSnapshot = canvas.captureFullCanvas();
    canvas.clearCanvas();
    const clearAction: ClearPreserveAction = {
      kind: 'clear-preserve',
      strokeId: manager.allocateStrokeId(),
      canvasSnapshot: directSnapshot,
    };
    manager.push(clearAction);

    expect(manager.undo()).toBe(true);
    expect(canvas.readTileByte('0,0')).toBe(199);

    expect(manager.redo()).toBe(true);
    expect(canvas.readTileByte('0,0')).toBe(0);
  });
});

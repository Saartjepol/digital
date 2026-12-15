import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/svelte';
import { tick } from 'svelte';
import {
  clampCardPosition,
  computeEdgeChevronDeg,
  computeJoystickVelocity,
  computeNearestAllowedEdge,
  computeScaleToFitRect,
  isPixelOpaqueEnough,
} from '../src/ui/menuMath';
import { DEFAULT_BACKGROUNDS } from '../src/state/brushPresets';
import { createStudioState } from '../src/state/studioState.svelte';
import MasterDrawingMenu from '../src/ui/MasterDrawingMenu.svelte';
import ColorPicker from '../src/ui/ColorPicker.svelte';
import ZoomPanControl from '../src/ui/ZoomPanControl.svelte';
import BackgroundDrawer from '../src/ui/BackgroundDrawer.svelte';
import CursorOverlay from '../src/ui/CursorOverlay.svelte';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const SRC_UI_DIR = path.resolve(THIS_DIR, '..', 'src', 'ui');

function readUiSource(filename: string): string {
  return fs.readFileSync(path.resolve(SRC_UI_DIR, filename), 'utf8');
}

/**
 * Normalizes `#rgb`, `#rrggbb`, or `rgb(r, g, b)` CSS color strings to lowercase `#rrggbb`
 * so color style assertions remain deterministic across DOM engines.
 */
function normalizeCssColor(value: string): string {
  const trimmed = value.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(trimmed)) {
    return trimmed;
  }
  if (/^#[0-9a-f]{3}$/.test(trimmed)) {
    return `#${trimmed[1]}${trimmed[1]}${trimmed[2]}${trimmed[2]}${trimmed[3]}${trimmed[3]}`;
  }
  const rgbMatch = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(trimmed);
  if (rgbMatch) {
    const hex = rgbMatch
      .slice(1, 4)
      .map((channel) => Number(channel).toString(16).padStart(2, '0'))
      .join('');
    return `#${hex}`;
  }
  return trimmed;
}

function setViewportSize(width: number, height: number): void {
  Object.defineProperty(window, 'innerWidth', {
    value: width,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(window, 'innerHeight', {
    value: height,
    configurable: true,
    writable: true,
  });
}

async function flushMicrotasksAndTick(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await tick();
}

describe('Step 4 — Pure HUD Math (src/ui/menuMath.ts)', () => {
  describe('computeNearestAllowedEdge', () => {
    const CARD_W = 260;
    const CARD_H = 572;
    const VIEW_W = 1920;
    const VIEW_H = 1080;

    it('strictly forbids the top edge even when the card is pinned near y = 10', () => {
      const topPositions = [12, 300, 830, 1200, 1648];
      for (const cardX of topPositions) {
        const edge = computeNearestAllowedEdge(cardX, 10, CARD_W, CARD_H, VIEW_W, VIEW_H);
        expect(['left', 'right']).toContain(edge);
        expect(edge).not.toBe('top');
      }

      // Specifically left of center -> 'left', right of center -> 'right'
      expect(computeNearestAllowedEdge(400, 10, CARD_W, CARD_H, VIEW_W, VIEW_H)).toBe('left');
      expect(computeNearestAllowedEdge(1200, 10, CARD_W, CARD_H, VIEW_W, VIEW_H)).toBe('right');
    });

    it('picks the nearer of left or right whenever card center Y < 55% of viewH', () => {
      // 55% of 1080 is 594. With cardH = 200, cy = cardY + 100.
      // At cardY = 493 (cy = 593 < 594), even centered horizontally it must NOT choose bottom.
      expect(computeNearestAllowedEdge(700, 493, CARD_W, 200, VIEW_W, VIEW_H)).toBe('left');
      expect(computeNearestAllowedEdge(1000, 493, CARD_W, 200, VIEW_W, VIEW_H)).toBe('right');

      // Exact horizontal center tie breaks toward 'left' (distLeft <= distRight)
      const centeredX = (VIEW_W - CARD_W) * 0.5;
      expect(computeNearestAllowedEdge(centeredX, 493, CARD_W, 200, VIEW_W, VIEW_H)).toBe('left');
    });

    it('picks bottom when card center Y >= 55% of viewH and bottom is closest', () => {
      // cardH = 200, cardY = 494 => cy = 594 (exact 55% boundary), distBottom = 486.
      // Centered horizontally: distLeft = distRight = 960 > 486 => 'bottom'.
      const centeredX = (VIEW_W - CARD_W) * 0.5;
      expect(computeNearestAllowedEdge(centeredX, 494, CARD_W, 200, VIEW_W, VIEW_H)).toBe('bottom');

      // Near the bottom center
      expect(computeNearestAllowedEdge(820, 820, CARD_W, 200, VIEW_W, VIEW_H)).toBe('bottom');
    });

    it('still prefers left or right over bottom when cy >= 55% but closer to a side edge', () => {
      // cy = 700 (>= 594) -> distBottom = 380.
      // Near left wall: cx = 142 -> distLeft = 142 < 380 => 'left'.
      expect(computeNearestAllowedEdge(12, 600, CARD_W, 200, VIEW_W, VIEW_H)).toBe('left');
      // Near right wall: cx = 1778 -> distRight = 142 < 380 => 'right'.
      expect(computeNearestAllowedEdge(1648, 600, CARD_W, 200, VIEW_W, VIEW_H)).toBe('right');
    });

    it('stays valid for degenerate zero or negative viewport dimensions', () => {
      const edge = computeNearestAllowedEdge(0, 0, CARD_W, CARD_H, 0, 0);
      expect(['left', 'right', 'bottom']).toContain(edge);
    });
  });

  describe('computeEdgeChevronDeg', () => {
    it('maps right -> 0, left -> 180, and bottom -> 90 degrees', () => {
      expect(computeEdgeChevronDeg('right')).toBe(0);
      expect(computeEdgeChevronDeg('left')).toBe(180);
      expect(computeEdgeChevronDeg('bottom')).toBe(90);
    });
  });

  describe('clampCardPosition', () => {
    it('enforces the 12px safe margin on all four edges of a standard viewport', () => {
      const cardW = 260;
      const cardH = 572;
      const viewW = 1920;
      const viewH = 1080;

      // Far top-left clamps to (12, 12)
      expect(clampCardPosition(-500, -300, cardW, cardH, viewW, viewH)).toEqual({ x: 12, y: 12 });

      // Far bottom-right clamps to (viewW - cardW - 12, viewH - cardH - 12)
      expect(clampCardPosition(5000, 4000, cardW, cardH, viewW, viewH)).toEqual({
        x: viewW - cardW - 12,
        y: viewH - cardH - 12,
      });

      // In-bounds position is preserved exactly
      expect(clampCardPosition(500, 200, cardW, cardH, viewW, viewH)).toEqual({ x: 500, y: 200 });
    });

    it('never returns negative or offscreen positions even on tiny viewports smaller than the card', () => {
      // Viewport smaller than card on both axes
      const tiny = clampCardPosition(-100, -100, 260, 572, 200, 300);
      expect(tiny.x).toBe(0);
      expect(tiny.y).toBe(0);

      const tinyOverflow = clampCardPosition(999, 999, 260, 572, 200, 300);
      expect(tinyOverflow.x).toBe(0);
      expect(tinyOverflow.y).toBe(0);

      // Viewport slightly larger than card but smaller than card + 2 * 12px margin:
      // gracefully collapses margin to avail * 0.5 without going negative.
      const tight = clampCardPosition(-50, 999, 260, 572, 270, 580);
      expect(tight.x).toBe(5);
      expect(tight.y).toBe(4);
      expect(tight.x).toBeGreaterThanOrEqual(0);
      expect(tight.y).toBeGreaterThanOrEqual(0);
    });
  });

  describe('computeJoystickVelocity', () => {
    it('returns (0, 0) velocity at origin and anywhere inside the 8% circular deadzone', () => {
      expect(computeJoystickVelocity(0, 0)).toEqual({
        vx: 0,
        vy: 0,
        clampedDx: 0,
        clampedDy: 0,
      });

      // 0.08 * 21 = 1.68px exact deadzone radius
      const exactEdge = computeJoystickVelocity(1.68, 0, 21, 0.08);
      expect(exactEdge.vx).toBe(0);
      expect(exactEdge.vy).toBe(0);
      expect(exactEdge.clampedDx).toBeCloseTo(1.68, 6);
      expect(exactEdge.clampedDy).toBe(0);

      // Diagonal inside deadzone: hypot(1.1, -1.1) ≈ 1.5556 <= 1.68
      const diagInside = computeJoystickVelocity(1.1, -1.1, 21, 0.08);
      expect(diagInside.vx).toBe(0);
      expect(diagInside.vy).toBe(0);
    });

    it('clamps deflection magnitude to maxDeflectionPx = 21 and reaches unit velocity at full deflection', () => {
      const rightClamp = computeJoystickVelocity(100, 0, 21, 0.08);
      expect(rightClamp.clampedDx).toBeCloseTo(21, 6);
      expect(rightClamp.clampedDy).toBeCloseTo(0, 6);
      expect(rightClamp.vx).toBeCloseTo(1, 6);
      expect(rightClamp.vy).toBeCloseTo(0, 6);

      // 3-4-5 diagonal far outside radius: (60, 80) -> unit dir (0.6, 0.8)
      const diagClamp = computeJoystickVelocity(60, 80, 21, 0.08);
      expect(Math.hypot(diagClamp.clampedDx, diagClamp.clampedDy)).toBeCloseTo(21, 6);
      expect(diagClamp.clampedDx).toBeCloseTo(21 * 0.6, 6);
      expect(diagClamp.clampedDy).toBeCloseTo(21 * 0.8, 6);
      expect(diagClamp.vx).toBeCloseTo(0.6, 6);
      expect(diagClamp.vy).toBeCloseTo(0.8, 6);
    });

    it('applies the smooth non-linear pow(effectiveMag, 1.35) curve and preserves drag direction across all quadrants', () => {
      // Midpoint outside deadzone: normMag = 0.54 => effectiveMag = (0.54 - 0.08) / (1 - 0.08) = 0.5
      const midDx = 0.54 * 21;
      const mid = computeJoystickVelocity(midDx, 0, 21, 0.08);
      const expectedSpeed = Math.pow(0.5, 1.35);
      expect(mid.vx).toBeCloseTo(expectedSpeed, 6);
      expect(mid.vy).toBeCloseTo(0, 6);
      // Non-linear curve must yield finer precision (slower than linear 0.5) in the mid-range
      expect(mid.vx).toBeLessThan(0.5);

      // Monotonicity from just outside deadzone to full deflection
      const samples = [2.0, 5.0, 10.0, 15.0, 21.0].map((d) => computeJoystickVelocity(d, 0).vx);
      expect(samples[0]).toBeGreaterThan(0);
      for (let i = 1; i < samples.length; i++) {
        expect(samples[i]).toBeGreaterThan(samples[i - 1]);
      }

      // Direction preservation in all 4 quadrants
      const q1 = computeJoystickVelocity(10, 10);
      expect(q1.vx).toBeGreaterThan(0);
      expect(q1.vy).toBeGreaterThan(0);

      const q2 = computeJoystickVelocity(-10, 10);
      expect(q2.vx).toBeLessThan(0);
      expect(q2.vy).toBeGreaterThan(0);

      const q3 = computeJoystickVelocity(-10, -10);
      expect(q3.vx).toBeLessThan(0);
      expect(q3.vy).toBeLessThan(0);

      const q4 = computeJoystickVelocity(10, -10);
      expect(q4.vx).toBeGreaterThan(0);
      expect(q4.vy).toBeLessThan(0);
    });
  });

  describe('computeScaleToFitRect', () => {
    it('centers and preserves aspect ratio for landscape-in-portrait, portrait-in-landscape, and equal-aspect boxes', () => {
      // Landscape (200x100) inside portrait (100x200) -> 100x50 centered vertically at y = 75
      const landInPort = computeScaleToFitRect(200, 100, 100, 200);
      expect(landInPort).toEqual({ x: 0, y: 75, width: 100, height: 50 });
      expect(landInPort.width / landInPort.height).toBeCloseTo(2, 6);

      // Portrait (100x200) inside landscape (200x100) -> 50x100 centered horizontally at x = 75
      const portInLand = computeScaleToFitRect(100, 200, 200, 100);
      expect(portInLand).toEqual({ x: 75, y: 0, width: 50, height: 100 });
      expect(portInLand.width / portInLand.height).toBeCloseTo(0.5, 6);

      // Equal aspect ratio (160x90) inside (320x180) -> fills box cleanly at (0, 0)
      const equalAspect = computeScaleToFitRect(160, 90, 320, 180);
      expect(equalAspect).toEqual({ x: 0, y: 0, width: 320, height: 180 });
    });

    it('returns a zero rectangle for zero or negative image/box dimensions', () => {
      expect(computeScaleToFitRect(0, 100, 200, 200)).toEqual({ x: 0, y: 0, width: 0, height: 0 });
      expect(computeScaleToFitRect(100, -5, 200, 200)).toEqual({ x: 0, y: 0, width: 0, height: 0 });
      expect(computeScaleToFitRect(100, 100, 0, 200)).toEqual({ x: 0, y: 0, width: 0, height: 0 });
    });
  });

  describe('isPixelOpaqueEnough', () => {
    it('rejects transparent gutter pixels and accepts opaque pixels at default threshold = 0.05', () => {
      expect(isPixelOpaqueEnough(0)).toBe(false);
      expect(isPixelOpaqueEnough(10)).toBe(false); // 10 / 255 ≈ 0.0392 < 0.05
      expect(isPixelOpaqueEnough(12)).toBe(false); // 12 / 255 ≈ 0.0471 < 0.05
      expect(isPixelOpaqueEnough(-5)).toBe(false);

      expect(isPixelOpaqueEnough(13)).toBe(true); // 13 / 255 ≈ 0.0510 >= 0.05
      expect(isPixelOpaqueEnough(128)).toBe(true);
      expect(isPixelOpaqueEnough(255)).toBe(true);
      expect(isPixelOpaqueEnough(300)).toBe(true);
    });

    it('respects custom alpha thresholds (e.g., 0.01 for spectrum palette)', () => {
      expect(isPixelOpaqueEnough(2, 0.01)).toBe(false); // 2 / 255 ≈ 0.0078
      expect(isPixelOpaqueEnough(3, 0.01)).toBe(true); // 3 / 255 ≈ 0.0118
    });
  });
});

describe('Step 4 — Svelte 5 HUD Components', () => {
  beforeEach(() => {
    setViewportSize(1920, 1080);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('MasterDrawingMenu.svelte', () => {
    function mountMenu(expanded = true) {
      const state = createStudioState();
      state.menuExpanded = expanded;
      const callbacks = {
        onUndo: vi.fn(() => true),
        onRedo: vi.fn(() => true),
        onClearAll: vi.fn(),
        onZoomChange: vi.fn(),
        onPanVelocity: vi.fn(),
        onResetView: vi.fn(),
        onModeChange: vi.fn(),
        onToggleLab: vi.fn(),
        onPointerOverUi: vi.fn(),
      };
      const result = render(MasterDrawingMenu, {
        props: {
          state,
          ...callbacks,
        },
      });
      return { state, callbacks, ...result };
    }

    it('mounts with isolated createStudioState and renders all 5 presets, 7 exploratory brushes, Eraser, Eyedropper, Settings, Clear, Undo, Redo, and dedicated drag-handle button', () => {
      const { state, container, getByLabelText } = mountMenu(true);

      const presetButtons = container.querySelectorAll<HTMLButtonElement>('.preset-btn');
      expect(presetButtons).toHaveLength(5);

      const exploratoryButtons = container.querySelectorAll<HTMLButtonElement>('.exploratory-btn');
      expect(exploratoryButtons).toHaveLength(7);

      expect(getByLabelText('Eraser (E)')).toBeTruthy();
      expect(getByLabelText('Eyedropper (S)')).toBeTruthy();
      const settingsBtn = getByLabelText('Toggle Settings (F2)');
      expect(settingsBtn).toBeTruthy();
      expect(settingsBtn.textContent?.trim()).toBe('Settings');
      expect(getByLabelText('Clear canvas')).toBeTruthy();
      expect(getByLabelText('Undo (Ctrl+Z)')).toBeTruthy();
      expect(getByLabelText('Redo (Ctrl+Shift+Z)')).toBeTruthy();

      // Zoom & Pan panel is hidden by default (showZoomPan === false)
      expect(state.showZoomPan).toBe(false);
      expect(container.querySelector('input[type="range"].zoom-slider')).toBeNull();

      const dragHandle = container.querySelector<HTMLButtonElement>('button.drag-handle');
      expect(dragHandle).not.toBeNull();
      expect(dragHandle?.tagName).toBe('BUTTON');
      expect(dragHandle?.getAttribute('type')).toBe('button');
    });

    it('updates state.activePresetIndex and restores state.activeTool === "brush" when clicking preset buttons', async () => {
      const { state, container } = mountMenu(true);
      state.selectEraser();
      expect(state.activeTool).toBe('eraser');

      const presetButtons = Array.from(
        container.querySelectorAll<HTMLButtonElement>('.preset-btn'),
      );
      expect(presetButtons).toHaveLength(5);

      for (let i = 0; i < presetButtons.length; i++) {
        if (i % 2 === 1) {
          state.selectEraser();
        }
        await fireEvent.click(presetButtons[i]);
        expect(state.activePresetIndex).toBe(i);
        expect(state.activeTool).toBe('brush');
        expect(presetButtons[i].getAttribute('aria-pressed')).toBe('true');
      }
    });

    it('switches state.activeTool when clicking Eraser and Eyedropper buttons', async () => {
      const { state, getByLabelText } = mountMenu(true);

      const eraserBtn = getByLabelText('Eraser (E)');
      const eyedropperBtn = getByLabelText('Eyedropper (S)');

      await fireEvent.click(eraserBtn);
      expect(state.activeTool).toBe('eraser');
      expect(eraserBtn.getAttribute('aria-pressed')).toBe('true');
      expect(eyedropperBtn.getAttribute('aria-pressed')).toBe('false');

      await fireEvent.click(eyedropperBtn);
      expect(state.activeTool).toBe('eyedropper');
      expect(eyedropperBtn.getAttribute('aria-pressed')).toBe('true');
      expect(eraserBtn.getAttribute('aria-pressed')).toBe('false');
    });

    it('collapses into the 68x68 edge lip with #lip-accent-bar tinted to state.colorHex and expands back when clicked', async () => {
      const { state, container } = mountMenu(true);
      state.commitColor('#38bdf8');
      await tick();

      const collapseBtn = container.querySelector<HTMLButtonElement>('.collapse-btn');
      expect(collapseBtn).not.toBeNull();

      await fireEvent.click(collapseBtn!);
      expect(state.menuExpanded).toBe(false);
      expect(container.querySelector('.drawing-menu-card')).toBeNull();

      const lipBtn = container.querySelector<HTMLButtonElement>('.menu-lip');
      expect(lipBtn).not.toBeNull();
      expect(lipBtn?.getAttribute('aria-expanded')).toBe('false');

      const accentBar = container.querySelector<HTMLElement>('#lip-accent-bar');
      expect(accentBar).not.toBeNull();
      expect(normalizeCssColor(accentBar!.style.backgroundColor)).toBe('#38bdf8');

      // Verify 68x68 lip dimensions in component CSS
      const menuSource = readUiSource('MasterDrawingMenu.svelte');
      expect(menuSource).toMatch(/\.menu-lip\s*\{[^}]*width:\s*68px;[^}]*height:\s*68px;/s);

      // Clicking the collapsed lip expands the card back
      await fireEvent.click(lipBtn!);
      expect(state.menuExpanded).toBe(true);
      expect(container.querySelector('.drawing-menu-card')).not.toBeNull();
      expect(container.querySelector('.menu-lip')).toBeNull();
    });

    it('moves the floating card with arrow keys on the focused drag handle and announces movement via aria-live="polite"', async () => {
      const { container } = mountMenu(true);

      const card = container.querySelector<HTMLElement>('.drawing-menu-card')!;
      const dragHandle = container.querySelector<HTMLButtonElement>('button.drag-handle')!;
      const liveRegion = container.querySelector<HTMLElement>('[aria-live="polite"]')!;
      expect(card).not.toBeNull();
      expect(dragHandle).not.toBeNull();
      expect(liveRegion).not.toBeNull();

      dragHandle.focus();
      const startLeft = Number.parseInt(card.style.left, 10);
      const startTop = Number.parseInt(card.style.top, 10);

      await fireEvent.keyDown(dragHandle, { key: 'ArrowLeft' });
      await flushMicrotasksAndTick();
      expect(Number.parseInt(card.style.left, 10)).toBe(startLeft - 15);
      expect(liveRegion.textContent).toBe('Drawing menu moved left');

      await fireEvent.keyDown(dragHandle, { key: 'ArrowDown' });
      await flushMicrotasksAndTick();
      expect(Number.parseInt(card.style.top, 10)).toBe(startTop + 15);
      expect(liveRegion.textContent).toBe('Drawing menu moved down');

      await fireEvent.keyDown(dragHandle, { key: 'ArrowRight' });
      await flushMicrotasksAndTick();
      expect(Number.parseInt(card.style.left, 10)).toBe(startLeft);
      expect(liveRegion.textContent).toBe('Drawing menu moved right');

      await fireEvent.keyDown(dragHandle, { key: 'ArrowUp' });
      await flushMicrotasksAndTick();
      expect(Number.parseInt(card.style.top, 10)).toBe(startTop);
      expect(liveRegion.textContent).toBe('Drawing menu moved up');
    });

    it('fires onClearAll when Clear is clicked and enforces the 150ms debounce on rapid double-clicks', async () => {
      let nowMs = 1000;
      vi.spyOn(performance, 'now').mockImplementation(() => nowMs);

      const { callbacks, getByLabelText } = mountMenu(true);
      const clearBtn = getByLabelText('Clear canvas');

      await fireEvent.click(clearBtn);
      expect(callbacks.onClearAll).toHaveBeenCalledTimes(1);

      // Rapid double-click 50ms later is suppressed
      nowMs = 1050;
      await fireEvent.click(clearBtn);
      expect(callbacks.onClearAll).toHaveBeenCalledTimes(1);

      // Still inside 150ms window at +149ms
      nowMs = 1149;
      await fireEvent.click(clearBtn);
      expect(callbacks.onClearAll).toHaveBeenCalledTimes(1);

      // At +150ms debounce window has elapsed
      nowMs = 1150;
      await fireEvent.click(clearBtn);
      expect(callbacks.onClearAll).toHaveBeenCalledTimes(2);
    });

    it('calls onUndo and onRedo and applies flash/shake visual feedback classes', async () => {
      const { callbacks, getByLabelText } = mountMenu(true);
      const undoBtn = getByLabelText('Undo (Ctrl+Z)');
      const redoBtn = getByLabelText('Redo (Ctrl+Shift+Z)');

      callbacks.onUndo.mockReturnValueOnce(true);
      await fireEvent.click(undoBtn);
      await flushMicrotasksAndTick();
      expect(callbacks.onUndo).toHaveBeenCalledTimes(1);
      expect(undoBtn.classList.contains('flash')).toBe(true);

      callbacks.onRedo.mockReturnValueOnce(false);
      await fireEvent.click(redoBtn);
      await flushMicrotasksAndTick();
      expect(callbacks.onRedo).toHaveBeenCalledTimes(1);
      expect(redoBtn.classList.contains('shake')).toBe(true);
    });
  });

  describe('ZoomPanControl.svelte', () => {
    function mountZoomPan(zoom = 1.0, panX = 0, panY = 0) {
      const onZoomChange = vi.fn();
      const onPanVelocity = vi.fn();
      const onResetView = vi.fn();
      const result = render(ZoomPanControl, {
        props: {
          zoom,
          panX,
          panY,
          onZoomChange,
          onPanVelocity,
          onResetView,
        },
      });
      return { onZoomChange, onPanVelocity, onResetView, ...result };
    }

    it('renders a native range slider with min="1", max="4", and accessible aria-valuetext', async () => {
      const { container, onZoomChange } = mountZoomPan(1.5, 0, 0);

      const slider = container.querySelector<HTMLInputElement>('input[type="range"].zoom-slider');
      expect(slider).not.toBeNull();
      expect(slider?.getAttribute('min')).toBe('1');
      expect(slider?.getAttribute('max')).toBe('4');
      expect(slider?.getAttribute('aria-valuetext')).toBe('1.5x');

      await fireEvent.input(slider!, { target: { value: '2.75' } });
      expect(onZoomChange).toHaveBeenCalledWith(2.75);
      expect(slider?.style.getPropertyValue('--control-value')).toBe('2.75');
    });

    it('steps zoom by +0.25x on zoom-in (clamped at 4.0x) and -0.25x on zoom-out (clamped at 1.0x)', async () => {
      const { getByLabelText, onZoomChange, rerender } = mountZoomPan(1.0);
      const zoomInBtn = getByLabelText('Zoom in');
      const zoomOutBtn = getByLabelText('Zoom out');

      // +0.25x from 1.0x -> 1.25x
      await fireEvent.click(zoomInBtn);
      expect(onZoomChange).toHaveBeenLastCalledWith(1.25);

      // -0.25x from 1.0x clamps at 1.0x
      await fireEvent.click(zoomOutBtn);
      expect(onZoomChange).toHaveBeenLastCalledWith(1.0);

      // -0.25x from 2.0x -> 1.75x
      await rerender({ zoom: 2.0 });
      await fireEvent.click(zoomOutBtn);
      expect(onZoomChange).toHaveBeenLastCalledWith(1.75);

      // +0.25x near top (3.9x) clamps at 4.0x
      await rerender({ zoom: 3.9 });
      await fireEvent.click(zoomInBtn);
      expect(onZoomChange).toHaveBeenLastCalledWith(4.0);

      // +0.25x at 4.0x stays clamped at 4.0x
      await rerender({ zoom: 4.0 });
      await fireEvent.click(zoomInBtn);
      expect(onZoomChange).toHaveBeenLastCalledWith(4.0);

      // -0.25x near bottom (1.1x) clamps at 1.0x
      await rerender({ zoom: 1.1 });
      await fireEvent.click(zoomOutBtn);
      expect(onZoomChange).toHaveBeenLastCalledWith(1.0);
    });

    it('calls onResetView when clicking the zoom readout or reset button and toggles .transformed', async () => {
      const { container, onResetView, rerender } = mountZoomPan(1.0, 0, 0);

      const readoutBtn = container.querySelector<HTMLButtonElement>('.zoom-readout')!;
      const resetBtn = container.querySelector<HTMLButtonElement>('.reset-view-btn')!;
      expect(readoutBtn.textContent?.trim()).toBe('1.0x');
      expect(resetBtn.classList.contains('transformed')).toBe(false);

      await rerender({ zoom: 2.25, panX: 0.1, panY: 0 });
      expect(readoutBtn.textContent?.trim()).toBe('2.3x');
      expect(resetBtn.classList.contains('transformed')).toBe(true);

      await fireEvent.click(readoutBtn);
      expect(onResetView).toHaveBeenCalledTimes(1);

      await fireEvent.click(resetBtn);
      expect(onResetView).toHaveBeenCalledTimes(2);
    });
  });

  describe('BackgroundDrawer.svelte', () => {
    function mountDrawer(open = false) {
      const onOpenChange = vi.fn();
      const onSelectBackground = vi.fn();
      const onUploadFile = vi.fn();
      const result = render(BackgroundDrawer, {
        props: {
          open,
          backgrounds: DEFAULT_BACKGROUNDS,
          activeBackgroundId: DEFAULT_BACKGROUNDS[0].id,
          onOpenChange,
          onSelectBackground,
          onUploadFile,
        },
      });
      return { onOpenChange, onSelectBackground, onUploadFile, ...result };
    }

    it('renders the trigger lip and calls onOpenChange(true) on tap, keyboard Enter/Space, and inward drag-pull', async () => {
      const { container, onOpenChange } = mountDrawer(false);
      const lip = container.querySelector<HTMLButtonElement>('.bg-drawer-lip');
      expect(lip).not.toBeNull();
      expect(lip?.getAttribute('aria-expanded')).toBe('false');

      // Standard pointer tap (mouse/touch click sequence)
      await fireEvent.pointerDown(lip!, { button: 0, pointerId: 1, clientX: 600 });
      await fireEvent.pointerUp(lip!, { button: 0, pointerId: 1, clientX: 600 });
      expect(onOpenChange).toHaveBeenCalledTimes(1);
      expect(onOpenChange).toHaveBeenLastCalledWith(true);

      // Keyboard activation
      await fireEvent.keyDown(lip!, { key: 'Enter' });
      expect(onOpenChange).toHaveBeenCalledTimes(2);
      expect(onOpenChange).toHaveBeenLastCalledWith(true);

      // Drag-pull inward (dx <= -10px) triggers open once without double-firing on pointerUp
      await fireEvent.pointerDown(lip!, { button: 0, pointerId: 2, clientX: 600 });
      await fireEvent.pointerMove(lip!, { button: 0, pointerId: 2, clientX: 585 });
      await fireEvent.pointerUp(lip!, { button: 0, pointerId: 2, clientX: 585 });
      expect(onOpenChange).toHaveBeenCalledTimes(3);
      expect(onOpenChange).toHaveBeenLastCalledWith(true);
    });

    it('renders 4 visible 120x88 thumbnail cards when open and calls onSelectBackground on thumbnail click', async () => {
      const { container, onSelectBackground } = mountDrawer(true);

      const cards = Array.from(container.querySelectorAll<HTMLButtonElement>('.thumb-card'));
      expect(cards).toHaveLength(4);
      expect(cards.map((c) => c.querySelector('.thumb-name')?.textContent)).toEqual([
        'Brick Wall',
        'Concrete Wall',
        'Graffiti Wall',
        'Dark Texture',
      ]);

      // Verify 120x88 thumbnail dimensions in component CSS
      const drawerSource = readUiSource('BackgroundDrawer.svelte');
      expect(drawerSource).toMatch(/\.thumb-card\s*\{[^}]*width:\s*120px;[^}]*height:\s*88px;/s);

      await fireEvent.click(cards[1]);
      expect(onSelectBackground).toHaveBeenCalledTimes(1);
      expect(onSelectBackground).toHaveBeenCalledWith(DEFAULT_BACKGROUNDS[1]);
    });

    it('paginates cleanly forward and backward across all 13 default backgrounds (4 walls + 3 solids + 6 bump walls) with wrap-around and 3D Bump / Void badges', async () => {
      expect(DEFAULT_BACKGROUNDS).toHaveLength(13);

      const { container, getByLabelText } = mountDrawer(true);
      const prevBtn = getByLabelText('Previous backgrounds');
      const nextBtn = getByLabelText('Next backgrounds');

      const visibleNames = () =>
        Array.from(container.querySelectorAll<HTMLElement>('.thumb-card .thumb-name')).map(
          (el) => el.textContent,
        );
      const visibleBumpTags = () =>
        Array.from(container.querySelectorAll<HTMLElement>('.thumb-bump-tag')).map((el) =>
          el.textContent?.trim(),
        );
      const visibleVoidTags = () =>
        Array.from(container.querySelectorAll<HTMLElement>('.thumb-void-tag')).map((el) =>
          el.textContent?.trim(),
        );

      // Initial window [0..3]: 4 original walls, with Dark Texture tagged as Void
      expect(visibleNames()).toEqual([
        'Brick Wall',
        'Concrete Wall',
        'Graffiti Wall',
        'Dark Texture',
      ]);
      expect(visibleVoidTags()).toEqual(['Void']);
      expect(visibleBumpTags()).toEqual([]);

      // Step forward 1 -> [1..4]
      await fireEvent.click(nextBtn);
      expect(visibleNames()).toEqual([
        'Concrete Wall',
        'Graffiti Wall',
        'Dark Texture',
        'Studio Slate',
      ]);

      // Step forward 2 more -> [3..6]: Dark Texture + all 3 solid color swatches (2 Void tags)
      await fireEvent.click(nextBtn);
      await fireEvent.click(nextBtn);
      expect(visibleNames()).toEqual([
        'Dark Texture',
        'Studio Slate',
        'Pure Black',
        'Light Studio',
      ]);
      expect(container.querySelectorAll('.thumb-solid')).toHaveLength(3);
      expect(visibleVoidTags()).toEqual(['Void', 'Void']);
      expect(visibleBumpTags()).toEqual([]);

      // Step forward 4 more -> [7..10]: first 4 normal-mapped 3D Bump walls
      for (let i = 0; i < 4; i++) {
        await fireEvent.click(nextBtn);
      }
      expect(visibleNames()).toEqual([
        'Castle Bricks (Bump)',
        'Red Bricks (Bump)',
        'Grey Rough Stone (Bump)',
        'White Brick (Bump)',
      ]);
      expect(visibleBumpTags()).toEqual(['3D Bump', '3D Bump', '3D Bump', '3D Bump']);
      expect(visibleVoidTags()).toEqual([]);

      // Step forward 3 more -> [10, 11, 12, 0]: last 3 bump walls wrap cleanly to Brick Wall
      for (let i = 0; i < 3; i++) {
        await fireEvent.click(nextBtn);
      }
      expect(visibleNames()).toEqual([
        'White Brick (Bump)',
        'Aged Paint Brick (Bump)',
        'Chunky Stone (Bump)',
        'Brick Wall',
      ]);
      expect(visibleBumpTags()).toEqual(['3D Bump', '3D Bump', '3D Bump']);

      // Step forward 3 more (13 total steps) -> wraps cleanly back to initial window [0..3]
      for (let i = 0; i < 3; i++) {
        await fireEvent.click(nextBtn);
      }
      expect(visibleNames()).toEqual([
        'Brick Wall',
        'Concrete Wall',
        'Graffiti Wall',
        'Dark Texture',
      ]);

      // Step backward 1 from index 0 -> wraps to index 12 (Chunky Stone (Bump)) first
      await fireEvent.click(prevBtn);
      expect(visibleNames()).toEqual([
        'Chunky Stone (Bump)',
        'Brick Wall',
        'Concrete Wall',
        'Graffiti Wall',
      ]);
      expect(visibleBumpTags()).toEqual(['3D Bump']);

      // Step forward 1 -> returns to index 0
      await fireEvent.click(nextBtn);
      expect(visibleNames()).toEqual([
        'Brick Wall',
        'Concrete Wall',
        'Graffiti Wall',
        'Dark Texture',
      ]);
    });
  });

  describe('CursorOverlay.svelte', () => {
    it('renders with pointer-events: none, aria-hidden="true", crisp white ring when Eraser is active, and hides (opacity: 0) while spraying', async () => {
      const overlaySource = readUiSource('CursorOverlay.svelte');
      expect(overlaySource).toMatch(/\.cursor-overlay\s*\{[^}]*pointer-events:\s*none;/s);

      const { container, rerender } = render(CursorOverlay, {
        props: {
          x: 240,
          y: 180,
          visible: true,
          overUi: false,
          spraying: false,
          radiusPx: 24,
          colorHex: '#ff3b30',
          activeTool: 'eraser',
          activePresetIconUrl: '/assets/brushes/brush01.png',
          showToolIconInPreview: true,
        },
      });

      const overlay = container.querySelector<HTMLElement>('.cursor-overlay')!;
      const ring = container.querySelector<HTMLElement>('.cursor-ring')!;
      const badgeImg = container.querySelector<HTMLImageElement>('.cursor-badge .badge-icon')!;

      expect(overlay.getAttribute('aria-hidden')).toBe('true');
      expect(overlay.style.opacity).toBe('1');
      // Eraser forces crisp white ring regardless of current paint colorHex
      expect(normalizeCssColor(ring.style.borderColor)).toBe('#ffffff');
      expect(ring.style.width).toBe('48px');
      expect(ring.style.height).toBe('48px');
      expect(badgeImg.getAttribute('src')).toBe('/assets/icons/eraser.png');

      // Actively spraying hides the overlay (opacity: 0)
      await rerender({ spraying: true });
      expect(overlay.style.opacity).toBe('0');

      // Stopping spray restores visibility
      await rerender({ spraying: false });
      expect(overlay.style.opacity).toBe('1');

      // Non-visible cursor also hides overlay
      await rerender({ visible: false });
      expect(overlay.style.opacity).toBe('0');
    });

    it('reveals the satellite badge during the 5s post-Eyedropper window even when showToolIconInPreview is false, then hides it after 5s', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-01-01T12:00:00.000Z'));

      const { container, rerender } = render(CursorOverlay, {
        props: {
          x: 400,
          y: 300,
          visible: true,
          overUi: false,
          spraying: false,
          radiusPx: 20,
          colorHex: '#38bdf8',
          activeTool: 'brush',
          activePresetIconUrl: '/assets/brushes/brush01.png',
          showToolIconInPreview: false,
          eyedropperRevealUntilMs: 0,
        },
      });

      // With showToolIconInPreview=false and brush active, satellite badge is hidden
      expect(container.querySelector('.cursor-badge')).toBeNull();
      expect(container.querySelector('.cursor-tether')).toBeNull();

      // Trigger 5-second post-Eyedropper reveal window
      await rerender({ eyedropperRevealUntilMs: Date.now() + 5000 });
      expect(container.querySelector('.cursor-badge')).not.toBeNull();
      expect(container.querySelector('.cursor-tether')).not.toBeNull();

      // Still visible just before the 5s timer expires
      vi.advanceTimersByTime(4999);
      await tick();
      expect(container.querySelector('.cursor-badge')).not.toBeNull();

      // Hides once the 5s window elapses
      vi.advanceTimersByTime(2);
      await tick();
      expect(container.querySelector('.cursor-badge')).toBeNull();
      expect(container.querySelector('.cursor-tether')).toBeNull();
    });

    it('flips the satellite tether from bottom-right (-45deg) to bottom-left (+45deg) near the right viewport edge', async () => {
      setViewportSize(1000, 800);

      const { container, rerender } = render(CursorOverlay, {
        props: {
          x: 200,
          y: 200,
          visible: true,
          overUi: false,
          spraying: false,
          radiusPx: 20,
          colorHex: '#38bdf8',
          activeTool: 'brush',
          activePresetIconUrl: '/assets/brushes/brush01.png',
          showToolIconInPreview: true,
        },
      });

      const tetherNormal = container.querySelector<HTMLElement>('.cursor-tether')!;
      expect(tetherNormal.style.transform).toContain('rotate(-45deg)');

      await rerender({ x: 980 });
      const tetherFlipped = container.querySelector<HTMLElement>('.cursor-tether')!;
      expect(tetherFlipped.style.transform).toContain('rotate(45deg)');
    });
  });

  describe('ColorPicker.svelte', () => {
    it('switches between Grid and Spectrum tabs and samples opaque pixels while rejecting transparent gutter pixels', async () => {
      const onTabChange = vi.fn();
      const onPickColor = vi.fn();

      // Mock offscreen 2D canvas pixel reads: left half opaque #12ab34, right half transparent alpha=10
      const mockCtx = {
        clearRect: vi.fn(),
        drawImage: vi.fn(),
        getImageData: vi.fn((px: number) => ({
          data:
            px < 50
              ? new Uint8ClampedArray([0x12, 0xab, 0x34, 255])
              : new Uint8ClampedArray([0xff, 0x00, 0x00, 10]),
        })),
      };
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
        mockCtx as unknown as CanvasRenderingContext2D,
      );

      const { container, getByRole } = render(ColorPicker, {
        props: {
          activeTab: 'grid',
          selectedColor: '#ff3b30',
          onTabChange,
          onPickColor,
        },
      });

      const spectrumTab = getByRole('tab', { name: 'Spectrum' });
      await fireEvent.click(spectrumTab);
      expect(onTabChange).toHaveBeenCalledWith('spectrum');

      const paletteBox = container.querySelector<HTMLDivElement>('#palette-container')!;
      const paletteImg = container.querySelector<HTMLImageElement>('.palette-image')!;

      Object.defineProperty(paletteImg, 'complete', { value: true, configurable: true });
      Object.defineProperty(paletteImg, 'naturalWidth', { value: 100, configurable: true });
      Object.defineProperty(paletteImg, 'naturalHeight', { value: 100, configurable: true });
      vi.spyOn(paletteImg, 'getBoundingClientRect').mockReturnValue({
        left: 0,
        top: 0,
        width: 100,
        height: 100,
        right: 100,
        bottom: 100,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });
      vi.spyOn(paletteBox, 'getBoundingClientRect').mockReturnValue({
        left: 0,
        top: 0,
        width: 100,
        height: 100,
        right: 100,
        bottom: 100,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });

      // Click on opaque region (px = 25) -> picks #12ab34
      await fireEvent.pointerDown(paletteBox, {
        button: 0,
        pointerId: 1,
        clientX: 25,
        clientY: 50,
      });
      expect(onPickColor).toHaveBeenCalledTimes(1);
      expect(onPickColor).toHaveBeenLastCalledWith('#12ab34');

      // Drag onto transparent gutter (px = 75, alpha = 10 < 0.05 * 255) -> ignored
      await fireEvent.pointerMove(paletteBox, {
        button: 0,
        pointerId: 1,
        clientX: 75,
        clientY: 50,
      });
      expect(onPickColor).toHaveBeenCalledTimes(1);
    });
  });
});

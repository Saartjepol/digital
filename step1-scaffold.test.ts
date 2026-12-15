import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  cloneBrushPreset,
  DEFAULT_2D_PRESETS,
  DEFAULT_BACKGROUNDS,
  getDefaultPreset,
  resolvePresetBlendMode,
} from '../src/state/brushPresets';
import { createStudioState } from '../src/state/studioState.svelte';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(THIS_DIR, '..', 'public');

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_MAGIC = [0xff, 0xd8, 0xff];

function resolvePublicAsset(assetUrl: string): string {
  const relativePath = assetUrl.replace(/^\/+/, '');
  return path.resolve(PUBLIC_DIR, relativePath);
}

function readHeaderBytes(filePath: string, count: number): number[] {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = new Uint8Array(count);
    const bytesRead = fs.readSync(fd, buf, 0, count, 0);
    return Array.from(buf.subarray(0, bytesRead));
  } finally {
    fs.closeSync(fd);
  }
}

function assertNonEmptyFile(filePath: string, label: string): void {
  expect(fs.existsSync(filePath), `Expected asset to exist on disk: ${label} (${filePath})`).toBe(
    true,
  );
  const stat = fs.statSync(filePath);
  expect(stat.isFile(), `Expected asset path to be a file: ${label}`).toBe(true);
  expect(stat.size, `Expected asset to be non-empty: ${label}`).toBeGreaterThan(0);

  const lower = filePath.toLowerCase();
  if (lower.endsWith('.png')) {
    expect(readHeaderBytes(filePath, PNG_MAGIC.length), `Invalid PNG signature: ${label}`).toEqual(
      PNG_MAGIC,
    );
  } else if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) {
    expect(
      readHeaderBytes(filePath, JPEG_MAGIC.length),
      `Invalid JPEG signature: ${label}`,
    ).toEqual(JPEG_MAGIC);
  }
}

describe('Step 1 — Asset Integrity', () => {
  it('verifies every textureUrl and iconUrl referenced by DEFAULT_2D_PRESETS exists under public/ and is a valid non-empty PNG', () => {
    expect(DEFAULT_2D_PRESETS.length).toBeGreaterThan(0);

    for (const preset of DEFAULT_2D_PRESETS) {
      expect(preset.textureUrl.startsWith('/'), `Preset ${preset.id} textureUrl must start with /`).toBe(
        true,
      );
      expect(preset.iconUrl.startsWith('/'), `Preset ${preset.id} iconUrl must start with /`).toBe(
        true,
      );

      assertNonEmptyFile(resolvePublicAsset(preset.textureUrl), `${preset.id}.textureUrl`);
      assertNonEmptyFile(resolvePublicAsset(preset.iconUrl), `${preset.id}.iconUrl`);
    }
  });

  it('verifies every non-solid background url in DEFAULT_BACKGROUNDS exists under public/ and solid presets are well-formed', () => {
    const imageBackgrounds = DEFAULT_BACKGROUNDS.filter((bg) => !bg.solidColor);
    const solidBackgrounds = DEFAULT_BACKGROUNDS.filter((bg) => Boolean(bg.solidColor));

    expect(imageBackgrounds.length).toBeGreaterThanOrEqual(4);
    expect(solidBackgrounds.length).toBeGreaterThanOrEqual(3);

    for (const bg of imageBackgrounds) {
      expect(bg.url.startsWith('/'), `Background ${bg.id} url must start with /`).toBe(true);
      assertNonEmptyFile(resolvePublicAsset(bg.url), `background:${bg.id}`);
    }

    for (const bg of solidBackgrounds) {
      expect(bg.url).toBe('');
      expect(bg.solidColor).toMatch(/^#[0-9a-fA-F]{6}$/);
    }
  });

  it('verifies all required palette PNGs, auxiliary brush PNGs, and UI icon PNGs exist on disk and are non-empty', () => {
    const requiredAssets = [
      // Palettes
      '/assets/palettes/AppleGridPalette.png',
      '/assets/palettes/AppleSpectrumPalette.png',
      // Core & auxiliary brush textures
      '/assets/brushes/brush10.png', // Eraser
      '/assets/brushes/brush03.png', // Drip
      '/assets/brushes/specles.png',
      '/assets/brushes/marker.png',
      // Required UI icons
      '/assets/icons/eraser.png',
      '/assets/icons/pipette.png',
      '/assets/icons/trash.png',
      '/assets/icons/undo.png',
      '/assets/icons/redo.png',
      '/assets/icons/palette.png',
      '/assets/icons/move_arrows.png',
      '/assets/icons/zoom-in.png',
      '/assets/icons/zoom-out.png',
      '/assets/icons/rotate-left.png',
      '/assets/icons/picture-roundedRectBG115-60transp.png',
    ];

    for (const assetUrl of requiredAssets) {
      assertNonEmptyFile(resolvePublicAsset(assetUrl), assetUrl);
    }
  });
});

describe('Step 1 — Brush Preset Schema v4 Parity (brushPresets.ts)', () => {
  it('defines exactly 5 presets indexed 0..4 with unique ids and valid numeric bounds', () => {
    expect(DEFAULT_2D_PRESETS).toHaveLength(5);
    expect(DEFAULT_2D_PRESETS.map((p) => p.index)).toEqual([0, 1, 2, 3, 4]);
    expect(new Set(DEFAULT_2D_PRESETS.map((p) => p.id)).size).toBe(5);

    for (const preset of DEFAULT_2D_PRESETS) {
      expect(preset.rampMin).toBeLessThanOrEqual(preset.rampMax);
      expect(preset.spicleRadiusMin).toBeLessThanOrEqual(preset.spicleRadiusMax);
      expect(preset.spicleMinSpacing).toBeLessThanOrEqual(preset.spicleMaxSpacing);
      expect(preset.dripMinSize).toBeLessThanOrEqual(preset.dripMaxSize);
      expect(preset.dripSmallBrushRadiusMin).toBeLessThanOrEqual(preset.dripSmallBrushRadiusMax);
    }
  });

  it('matches Unity schema v4 parity for Tool 0 (Spray Can — brush01.png)', () => {
    const tool0 = DEFAULT_2D_PRESETS[0];
    expect(tool0.index).toBe(0);
    expect(tool0.textureUrl).toBe('/assets/brushes/brush01.png');
    expect(tool0.pigmentMixing).toBe(true);
    expect(tool0.spicleEnabled).toBe(true);
    expect(tool0.dripEnabled).toBe(true);
    expect(tool0.continuousStroke).toBe(false);
    expect(tool0.useTextureColor).toBe(false);
    expect(tool0.rampEnabled).toBe(true);
    expect(tool0.pressureConfig.enabled).toBe(true);
    expect(tool0.pressureConfig.mainBrush?.pressureMin).toBe(0.55);
    expect(tool0.pressureConfig.spicle?.enabled).toBe(true);
    expect(tool0.pressureConfig.spicle?.stampIntervalMs?.atLow).toBe(60.0);
    expect(tool0.pressureConfig.spicle?.stampIntervalMs?.atHigh).toBe(15.0);
  });

  it('matches Unity schema v4 parity for Tool 2 (Rim Stamp — circle.png)', () => {
    const tool2 = DEFAULT_2D_PRESETS[2];
    expect(tool2.index).toBe(2);
    expect(tool2.textureUrl).toBe('/assets/brushes/circle.png');
    expect(tool2.useTextureColor).toBe(true);
    expect(tool2.pigmentMixing).toBe(false);
    expect(tool2.dripEnabled).toBe(true);
    expect(tool2.continuousStroke).toBe(false);
    expect(tool2.spicleEnabled).toBe(false);
    expect(tool2.rampEnabled).toBe(false);
    expect(tool2.pressureConfig.enabled).toBe(false);
  });

  it('matches Unity schema v4 parity for Tool 3 (Marker — marker.png)', () => {
    const tool3 = DEFAULT_2D_PRESETS[3];
    expect(tool3.index).toBe(3);
    expect(tool3.textureUrl).toBe('/assets/brushes/marker.png');
    expect(tool3.continuousStroke).toBe(true);
    expect(tool3.continuousSelfCrossRadiusMultiple).toBe(4.0);
    expect(tool3.pigmentMixing).toBe(true);
    expect(tool3.nozzleRollEnabled).toBe(true);
    expect(tool3.useTextureColor).toBe(false);
    expect(tool3.spicleEnabled).toBe(false);
    expect(tool3.dripEnabled).toBe(false);
    expect(tool3.rampEnabled).toBe(false);
  });

  it('matches Unity schema v4 parity for Tool 1 (Speckle Mist) and Tool 4 (Paint Splat)', () => {
    const tool1 = DEFAULT_2D_PRESETS[1];
    expect(tool1.textureUrl).toBe('/assets/brushes/specles.png');
    expect(tool1.pigmentMixing).toBe(true);
    expect(tool1.continuousStroke).toBe(false);
    expect(tool1.useTextureColor).toBe(false);
    expect(tool1.spicleEnabled).toBe(false);
    expect(tool1.dripEnabled).toBe(false);
    expect(tool1.rampEnabled).toBe(true);

    const tool4 = DEFAULT_2D_PRESETS[4];
    expect(tool4.textureUrl).toBe('/assets/brushes/Paint Splat.png');
    expect(tool4.pigmentMixing).toBe(true);
    expect(tool4.continuousStroke).toBe(false);
    expect(tool4.useTextureColor).toBe(false);
    expect(tool4.spicleEnabled).toBe(false);
    expect(tool4.dripEnabled).toBe(false);
    expect(tool4.rampEnabled).toBe(true);
  });

  it('resolvePresetBlendMode resolves pigment vs srgb accurately for all 5 presets under global KM ON and OFF', () => {
    const kmPresets = [0, 1, 3, 4];
    for (const idx of kmPresets) {
      expect(resolvePresetBlendMode(DEFAULT_2D_PRESETS[idx], true)).toBe('pigment');
      expect(resolvePresetBlendMode(DEFAULT_2D_PRESETS[idx], false)).toBe('srgb');
    }

    // Tool 2 (Rim Stamp) disables pigment mixing even when global KM is ON
    expect(resolvePresetBlendMode(DEFAULT_2D_PRESETS[2], true)).toBe('srgb');
    expect(resolvePresetBlendMode(DEFAULT_2D_PRESETS[2], false)).toBe('srgb');
  });

  it('getDefaultPreset and cloneBrushPreset return deep-cloned objects isolated from DEFAULT_2D_PRESETS', () => {
    const cloned0 = getDefaultPreset(0);
    expect(cloned0).not.toBe(DEFAULT_2D_PRESETS[0]);
    expect(cloned0.pressureConfig).not.toBe(DEFAULT_2D_PRESETS[0].pressureConfig);
    expect(cloned0.pressureConfig.mainBrush).not.toBe(DEFAULT_2D_PRESETS[0].pressureConfig.mainBrush);
    expect(cloned0.pressureConfig.mainBrush?.opacity).not.toBe(
      DEFAULT_2D_PRESETS[0].pressureConfig.mainBrush?.opacity,
    );
    expect(cloned0.pressureConfig.spicle).not.toBe(DEFAULT_2D_PRESETS[0].pressureConfig.spicle);
    expect(cloned0.pressureConfig.spicle?.stampIntervalMs).not.toBe(
      DEFAULT_2D_PRESETS[0].pressureConfig.spicle?.stampIntervalMs,
    );

    // Mutate both top-level and deeply nested properties on the clone
    cloned0.name = 'Mutated Brush';
    cloned0.pigmentMixing = false;
    cloned0.dripSpeed = 999;
    cloned0.pressureConfig.enabled = false;
    if (cloned0.pressureConfig.mainBrush) {
      cloned0.pressureConfig.mainBrush.pressureMin = 0.01;
      if (cloned0.pressureConfig.mainBrush.opacity) {
        cloned0.pressureConfig.mainBrush.opacity.atHigh = 0.123;
      }
    }
    if (cloned0.pressureConfig.spicle) {
      cloned0.pressureConfig.spicle.enabled = false;
      if (cloned0.pressureConfig.spicle.stampIntervalMs) {
        cloned0.pressureConfig.spicle.stampIntervalMs.atLow = 9999;
      }
    }

    // Verify source DEFAULT_2D_PRESETS[0] and subsequent clones are completely untouched
    expect(DEFAULT_2D_PRESETS[0].name).toBe('Spray Can');
    expect(DEFAULT_2D_PRESETS[0].pigmentMixing).toBe(true);
    expect(DEFAULT_2D_PRESETS[0].dripSpeed).toBe(0.1);
    expect(DEFAULT_2D_PRESETS[0].pressureConfig.enabled).toBe(true);
    expect(DEFAULT_2D_PRESETS[0].pressureConfig.mainBrush?.pressureMin).toBe(0.55);
    expect(DEFAULT_2D_PRESETS[0].pressureConfig.mainBrush?.opacity?.atHigh).toBe(1.0);
    expect(DEFAULT_2D_PRESETS[0].pressureConfig.spicle?.enabled).toBe(true);
    expect(DEFAULT_2D_PRESETS[0].pressureConfig.spicle?.stampIntervalMs?.atLow).toBe(60.0);

    const fresh0 = getDefaultPreset(0);
    expect(fresh0).toEqual(DEFAULT_2D_PRESETS[0]);

    // Also verify cloneBrushPreset on presets without spicle config (Tool 3)
    const cloned3 = cloneBrushPreset(DEFAULT_2D_PRESETS[3]);
    expect(cloned3).toEqual(DEFAULT_2D_PRESETS[3]);
    expect(cloned3.pressureConfig.spicle).toBeUndefined();
    expect(cloned3.pressureConfig.mainBrush).not.toBe(DEFAULT_2D_PRESETS[3].pressureConfig.mainBrush);
  });

  it('getDefaultPreset handles out-of-range and non-integer indices safely by falling back to preset 0', () => {
    const invalidIndices = [
      -1,
      -999,
      5,
      42,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ];

    for (const badIndex of invalidIndices) {
      const fallback = getDefaultPreset(badIndex);
      expect(fallback.index).toBe(0);
      expect(fallback.id).toBe('spray-can');
      expect(fallback).toEqual(DEFAULT_2D_PRESETS[0]);
      expect(fallback).not.toBe(DEFAULT_2D_PRESETS[0]);
    }
  });
});

describe('Step 1 — Svelte 5 Reactive Store (createStudioState)', () => {
  it('creates isolated instances with expected initial defaults and deep-cloned collections', () => {
    const stateA = createStudioState();
    const stateB = createStudioState();

    expect(stateA.mode).toBe('wall2d');
    expect(stateA.activeTool).toBe('brush');
    expect(stateA.activePresetIndex).toBe(0);
    expect(stateA.activePreset.id).toBe('spray-can');
    expect(stateA.globalPigmentMixing).toBe(true);
    expect(stateA.activeBlendMode).toBe('pigment');
    expect(stateA.canUndo).toBe(false);
    expect(stateA.canRedo).toBe(false);
    expect(stateA.canClearPreserve).toBe(false);
    expect(stateA.canvasZoom).toBe(1.0);
    expect(stateA.activeBackground?.id).toBe(DEFAULT_BACKGROUNDS[0].id);

    // Mutate stateA and ensure stateB and DEFAULT_2D_PRESETS remain unaffected
    stateA.selectPreset(3);
    stateA.commitColor('#112233');
    stateA.presets[0].name = 'Changed Only In A';
    stateA.brush3DConfig.baseWidth = 0.99;

    expect(stateB.activePresetIndex).toBe(0);
    expect(stateB.colorHex).toBe('#ff3b30');
    expect(stateB.presets[0].name).toBe('Spray Can');
    expect(stateB.brush3DConfig.baseWidth).toBe(0.18);
    expect(DEFAULT_2D_PRESETS[0].name).toBe('Spray Can');
  });

  it('tool transitions: selectPreset(3) -> selectEraser() -> commitColor("#00ff88") auto-restores brush on preset 3', () => {
    const state = createStudioState();

    state.selectPreset(3);
    expect(state.activeTool).toBe('brush');
    expect(state.activePresetIndex).toBe(3);
    expect(state.activePreset.id).toBe('marker');

    state.selectEraser();
    expect(state.activeTool).toBe('eraser');
    expect(state.activePresetIndex).toBe(3);

    state.commitColor('#00ff88');
    expect(state.colorHex).toBe('#00ff88');
    expect(state.activeTool).toBe('brush');
    expect(state.activePresetIndex).toBe(3);
    expect(state.activePreset.id).toBe('marker');
  });

  it('eyedropper transitions: cancelEyedropper restores brush + prior color, while commitColor commits color and restores brush on preset 2', () => {
    const state = createStudioState();
    const initialColor = state.colorHex;

    state.selectPreset(2);
    expect(state.activeTool).toBe('brush');
    expect(state.activePresetIndex).toBe(2);

    state.selectEyedropper();
    expect(state.activeTool).toBe('eyedropper');
    expect(state.activePresetIndex).toBe(2);

    state.cancelEyedropper();
    expect(state.activeTool).toBe('brush');
    expect(state.activePresetIndex).toBe(2);
    expect(state.colorHex).toBe(initialColor);

    state.selectEyedropper();
    expect(state.activeTool).toBe('eyedropper');

    state.commitColor('#38bdf8');
    expect(state.colorHex).toBe('#38bdf8');
    expect(state.activeTool).toBe('brush');
    expect(state.activePresetIndex).toBe(2);
    expect(state.activePreset.id).toBe('rim-stamp');
  });

  it('eyedropper edge cases: remembers eraser on cancel, handles repeated selectEyedropper calls, and ignores cancel when inactive', () => {
    const state = createStudioState();

    state.selectPreset(3);
    state.selectEraser();
    expect(state.activeTool).toBe('eraser');

    // Calling selectEyedropper twice must not overwrite remembered prior tool ('eraser')
    state.selectEyedropper();
    state.selectEyedropper();
    expect(state.activeTool).toBe('eyedropper');

    state.cancelEyedropper();
    expect(state.activeTool).toBe('eraser');
    expect(state.activePresetIndex).toBe(3);

    // Calling cancelEyedropper when already on eraser or brush is a no-op
    state.cancelEyedropper();
    expect(state.activeTool).toBe('eraser');

    state.selectPreset(1);
    expect(state.activeTool).toBe('brush');
    state.cancelEyedropper();
    expect(state.activeTool).toBe('brush');
  });

  it('selectPreset clamps out-of-range indices, floors floats, and switches activeTool back to brush', () => {
    const state = createStudioState();

    state.selectEraser();
    state.selectPreset(-10);
    expect(state.activePresetIndex).toBe(0);
    expect(state.activeTool).toBe('brush');

    state.selectEyedropper();
    state.selectPreset(99);
    expect(state.activePresetIndex).toBe(4);
    expect(state.activeTool).toBe('brush');

    state.selectPreset(2.9);
    expect(state.activePresetIndex).toBe(2);
    expect(state.activePreset.id).toBe('rim-stamp');

    // Guard in activePreset getter if activePresetIndex is set out of bounds directly
    state.activePresetIndex = -1;
    expect(state.activePreset.id).toBe('spray-can');
    state.activePresetIndex = 999;
    expect(state.activePreset.id).toBe('spray-can');
  });

  it('commitColor normalizes 3-digit and 6-digit hex inputs and trims non-hex fallback strings', () => {
    const state = createStudioState();

    state.commitColor('  #38BDF8  ');
    expect(state.colorHex).toBe('#38bdf8');

    state.commitColor('00FF88');
    expect(state.colorHex).toBe('#00ff88');

    state.commitColor('#F0A');
    expect(state.colorHex).toBe('#ff00aa');

    state.commitColor('  0f8  ');
    expect(state.colorHex).toBe('#00ff88');

    // Exact current fallback behavior of normalizeHexColor for non-3/6-digit hex:
    // returns trimmed input as-is while still restoring activeTool from eraser/eyedropper to brush.
    state.selectEraser();
    state.commitColor('  #12345  ');
    expect(state.colorHex).toBe('#12345');
    expect(state.activeTool).toBe('brush');

    state.selectEyedropper();
    state.commitColor('  not-a-hex  ');
    expect(state.colorHex).toBe('not-a-hex');
    expect(state.activeTool).toBe('brush');
  });

  it('activeBlendMode reacts to globalPigmentMixing, activePresetIndex, and per-preset pigmentMixing changes', () => {
    const state = createStudioState();

    // Global KM ON: tools 0, 1, 3, 4 -> 'pigment', tool 2 -> 'srgb'
    state.globalPigmentMixing = true;
    const modesWhenKmOn = [0, 1, 2, 3, 4].map((idx) => {
      state.selectPreset(idx);
      return state.activeBlendMode;
    });
    expect(modesWhenKmOn).toEqual(['pigment', 'pigment', 'srgb', 'pigment', 'pigment']);

    // Global KM OFF: all 5 tools -> 'srgb'
    state.globalPigmentMixing = false;
    const modesWhenKmOff = [0, 1, 2, 3, 4].map((idx) => {
      state.selectPreset(idx);
      return state.activeBlendMode;
    });
    expect(modesWhenKmOff).toEqual(['srgb', 'srgb', 'srgb', 'srgb', 'srgb']);

    // Deep reactive update on active preset's pigmentMixing flag
    state.globalPigmentMixing = true;
    state.selectPreset(2);
    expect(state.activeBlendMode).toBe('srgb');

    state.presets[2].pigmentMixing = true;
    expect(state.activeBlendMode).toBe('pigment');

    state.globalPigmentMixing = false;
    expect(state.activeBlendMode).toBe('srgb');
  });

  it('activeBackground reacts to activeBackgroundId and falls back to the first background on unknown id', () => {
    const state = createStudioState();

    state.activeBackgroundId = 'solid-dark';
    expect(state.activeBackground?.id).toBe('solid-dark');
    expect(state.activeBackground?.solidColor).toBe('#22262E');

    state.activeBackgroundId = 'unknown-bg-id';
    expect(state.activeBackground?.id).toBe(DEFAULT_BACKGROUNDS[0].id);
  });
});

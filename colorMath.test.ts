import { describe, expect, it } from 'vitest';
import {
  clamp01,
  doPigmentBlend,
  doSrgbAlphaBlend,
  hexToLinearRgb,
  hexToSrgb,
  kmToSpectrum,
  linearChannelToSrgb,
  linearRgbToHex,
  linearToSrgb,
  mixKubelkaMunkSpectral,
  mixPigmentLinear,
  rgbToSpectrum12,
  spectrumToKM,
  srgbChannelToLinear,
  srgbToHex,
  srgbToLinear,
  type RgbColor,
  type RgbaColor,
} from '../src/engine/colorMath';
import {
  BAKE_OVERLAY_FRAG_GLSL,
  BLIT_COPY_FRAG_GLSL,
  DECAL_STAMP_FRAG_GLSL,
  FULLSCREEN_VERT_GLSL,
  LAYER_COMPOSITE_FRAG_GLSL,
  MARKER_MASK_FRAG_GLSL,
  MARKER_WET_SPLIT_FRAG_GLSL,
  PIGMENT_MIX_GLSL,
  STROKE_COMPOSITE_FRAG_GLSL,
  WALL_DISPLAY_FRAG_GLSL,
  WALL_MESH_VERT_GLSL,
} from '../src/engine/shaders';

describe('colorMath — Hex, sRGB, and Linear RGB Conversions', () => {
  it('round-trips srgbChannelToLinear and linearChannelToSrgb accurately across toe and gamma segments', () => {
    const samples = [0, 0.001, 0.01, 0.04045, 0.05, 0.18, 0.5, 0.735, 0.95, 1.0];

    for (const srgb of samples) {
      const lin = srgbChannelToLinear(srgb);
      const back = linearChannelToSrgb(lin);
      expect(back).toBeCloseTo(srgb, 6);
    }

    // Exact linear toe check: below 0.04045 sRGB, linear = sRGB / 12.92
    expect(srgbChannelToLinear(0.02584)).toBeCloseTo(0.02584 / 12.92, 10);
    expect(linearChannelToSrgb(0.002)).toBeCloseTo(0.002 * 12.92, 10);

    // Negative channel values clamp safely to 0 without producing NaN
    expect(srgbChannelToLinear(-0.5)).toBe(0);
    expect(linearChannelToSrgb(-0.25)).toBe(0);
    expect(clamp01(-1)).toBe(0);
    expect(clamp01(2)).toBe(1);
    expect(clamp01(0.42)).toBe(0.42);
  });

  it('round-trips srgbToLinear and linearToSrgb on full RGB triplets', () => {
    const colors: RgbColor[] = [
      { r: 0, g: 0, b: 0 },
      { r: 1, g: 1, b: 1 },
      { r: 0.5, g: 0.5, b: 0.5 },
      { r: 0.02, g: 0.45, b: 0.91 },
      { r: 1.0, g: 0.23, b: 0.19 },
    ];

    for (const c of colors) {
      const lin = srgbToLinear(c);
      const back = linearToSrgb(lin);
      expect(back.r).toBeCloseTo(c.r, 6);
      expect(back.g).toBeCloseTo(c.g, 6);
      expect(back.b).toBeCloseTo(c.b, 6);
    }

    // Mid-gray sRGB 0.5 is ~0.214 linear (not 0.5)
    const midLin = srgbToLinear({ r: 0.5, g: 0.5, b: 0.5 });
    expect(midLin.r).toBeCloseTo(0.214041, 5);
    expect(midLin.g).toBeCloseTo(0.214041, 5);
    expect(midLin.b).toBeCloseTo(0.214041, 5);
  });

  it('round-trips hexToLinearRgb and linearRgbToHex across 6-digit, 3-digit, and trimmed hex strings', () => {
    const hexColors = [
      '#000000',
      '#ffffff',
      '#ff0000',
      '#00ff00',
      '#0000ff',
      '#ffff00',
      '#00ffff',
      '#ff3b30',
      '#38bdf8',
      '#1e293b',
      '#7f8081',
    ];

    for (const hex of hexColors) {
      const lin = hexToLinearRgb(hex);
      expect(linearRgbToHex(lin)).toBe(hex);
    }

    // 3-digit shorthand, uppercase, whitespace, and missing '#'
    expect(linearRgbToHex(hexToLinearRgb('#F0A'))).toBe('#ff00aa');
    expect(linearRgbToHex(hexToLinearRgb('  38BDF8  '))).toBe('#38bdf8');
    expect(srgbToHex(hexToSrgb('  0f8  '))).toBe('#00ff88');

    // Invalid hex falls back safely to black
    expect(hexToSrgb('not-a-hex')).toEqual({ r: 0, g: 0, b: 0 });
    expect(hexToLinearRgb('#12345')).toEqual({ r: 0, g: 0, b: 0 });
  });
});

describe('colorMath — Kubelka-Munk Physical Pigment Mixing', () => {
  it('inverts spectrumToKM and kmToSpectrum accurately across all 12 spectral bands', () => {
    const testColors: RgbColor[] = [
      { r: 1, g: 1, b: 0 },
      { r: 0, g: 0, b: 1 },
      { r: 1, g: 0, b: 0 },
      { r: 0.25, g: 0.6, b: 0.4 },
    ];

    for (const c of testColors) {
      const { spectrum } = rgbToSpectrum12(c);
      const km = spectrumToKM(spectrum);
      const back = kmToSpectrum(km);

      for (let i = 0; i < 4; i++) {
        expect(back.s0[i]).toBeCloseTo(spectrum.s0[i], 10);
        expect(back.s1[i]).toBeCloseTo(spectrum.s1[i], 10);
        expect(back.s2[i]).toBeCloseTo(spectrum.s2[i], 10);
      }
    }
  });

  it('mixes Yellow (#ffff00) + Blue (#0000ff) at 50/50 into a vibrant Green (not linear RGB grey)', () => {
    const yellow = hexToLinearRgb('#ffff00');
    const blue = hexToLinearRgb('#0000ff');

    const kmMix = mixKubelkaMunkSpectral(yellow, blue, 0.5);
    const kmSrgb = linearToSrgb(kmMix);

    // Green channel must strongly dominate both red and blue in linear & sRGB space
    // (12-band Kubelka-Munk Yellow + Cobalt Blue gives linear G/B ≈ 2.27x and G/R > 10x)
    expect(kmMix.g).toBeGreaterThan(0.2);
    expect(kmMix.g).toBeGreaterThan(kmMix.r * 2.5);
    expect(kmMix.g).toBeGreaterThan(kmMix.b * 2.0);

    expect(kmSrgb.g).toBeGreaterThan(0.5);
    expect(kmSrgb.g - kmSrgb.r).toBeGreaterThan(0.2);
    expect(kmSrgb.g - kmSrgb.b).toBeGreaterThan(0.15);

    // Verify doPigmentBlend produces the same green physical mix when painting 50% blue over opaque yellow
    const blended = doPigmentBlend(
      { ...yellow, a: 1.0 },
      { ...blue, a: 0.5 },
      1.0,
    );
    expect(blended.a).toBeCloseTo(1.0, 6);
    expect(blended.g).toBeGreaterThan(blended.r * 2.5);
    expect(blended.g).toBeGreaterThan(blended.b * 2.0);
    expect(blended.r).toBeCloseTo(kmMix.r, 6);
    expect(blended.g).toBeCloseTo(kmMix.g, 6);
    expect(blended.b).toBeCloseTo(kmMix.b, 6);
  });

  it('preserves exact endpoint invariance (t=0, t=1) and self-mix identity with zero round-trip drift', () => {
    const palette = [
      hexToLinearRgb('#ff3b30'),
      hexToLinearRgb('#ffff00'),
      hexToLinearRgb('#0000ff'),
      hexToLinearRgb('#00ffcc'),
      hexToLinearRgb('#334155'),
      hexToLinearRgb('#ffffff'),
      hexToLinearRgb('#000000'),
    ];

    for (let i = 0; i < palette.length; i++) {
      const a = palette[i];
      const b = palette[(i + 1) % palette.length];

      // mixKubelkaMunkSpectral endpoint residual compensation
      const at0 = mixKubelkaMunkSpectral(a, b, 0);
      expect(at0.r).toBeCloseTo(a.r, 10);
      expect(at0.g).toBeCloseTo(a.g, 10);
      expect(at0.b).toBeCloseTo(a.b, 10);

      const at1 = mixKubelkaMunkSpectral(a, b, 1);
      expect(at1.r).toBeCloseTo(b.r, 10);
      expect(at1.g).toBeCloseTo(b.g, 10);
      expect(at1.b).toBeCloseTo(b.b, 10);

      // Self-mix identity in mixKubelkaMunkSpectral
      for (const t of [0.1, 0.37, 0.5, 0.85]) {
        const selfKm = mixKubelkaMunkSpectral(a, a, t);
        expect(selfKm.r).toBeCloseTo(a.r, 10);
        expect(selfKm.g).toBeCloseTo(a.g, 10);
        expect(selfKm.b).toBeCloseTo(a.b, 10);
      }

      // mixPigmentLinear fast paths have exact zero drift
      expect(mixPigmentLinear(a, b, 0)).toEqual(a);
      expect(mixPigmentLinear(a, b, 0.0004)).toEqual(a);
      expect(mixPigmentLinear(a, b, 1)).toEqual(b);
      expect(mixPigmentLinear(a, b, 0.9996)).toEqual(b);
      expect(mixPigmentLinear(a, a, 0.5)).toEqual(a);
    }
  });

  it('doPigmentBlend bare-canvas fast path returns exact incoming color & alpha and handles zero strength', () => {
    const incoming: RgbaColor = { ...hexToLinearRgb('#38bdf8'), a: 0.72 };
    const bare: RgbaColor = { r: 0, g: 0, b: 0, a: 0 };

    const result = doPigmentBlend(bare, incoming, 0.5);
    expect(result.r).toBe(incoming.r);
    expect(result.g).toBe(incoming.g);
    expect(result.b).toBe(incoming.b);
    expect(result.a).toBeCloseTo(0.36, 12);

    // Zero strength / zero alpha leaves existing canvas untouched
    const existing: RgbaColor = { r: 0.4, g: 0.2, b: 0.8, a: 0.9 };
    expect(doPigmentBlend(existing, incoming, 0)).toEqual(existing);
    expect(doPigmentBlend(existing, { ...incoming, a: 0 }, 1)).toEqual(existing);
  });

  it('doPigmentBlend transitions smoothly via canvasPresence over current.a in [0, 0.05]', () => {
    const yellow = hexToLinearRgb('#ffff00');
    const blue = hexToLinearRgb('#0000ff');
    const strength = 1.0;

    // Pick incoming alpha = 0.025 so mixFactor is ~0.5 when current.a = 0.025
    const evaluateAt = (currentA: number): RgbaColor =>
      doPigmentBlend({ ...yellow, a: currentA }, { ...blue, a: 0.05 }, strength);

    // At current.a = 0.025, canvasPresence = clamp01(0.025 * 20) = 0.5
    const curA = 0.025;
    const srcA = 0.05;
    const str = 1 - srcA;
    const div = srcA + curA * str;
    const mixFactor = srcA / div;
    const expectedStd: RgbColor = {
      r: (blue.r * srcA + yellow.r * curA * str) / div,
      g: (blue.g * srcA + yellow.g * curA * str) / div,
      b: (blue.b * srcA + yellow.b * curA * str) / div,
    };
    const expectedPigment = mixPigmentLinear(yellow, blue, mixFactor);
    const halfBlend = evaluateAt(curA);

    expect(halfBlend.r).toBeCloseTo(0.5 * (expectedStd.r + expectedPigment.r), 10);
    expect(halfBlend.g).toBeCloseTo(0.5 * (expectedStd.g + expectedPigment.g), 10);
    expect(halfBlend.b).toBeCloseTo(0.5 * (expectedStd.b + expectedPigment.b), 10);
    expect(halfBlend.a).toBeCloseTo(div, 10);

    // At current.a >= 0.05, canvasPresence clamps to 1.0 -> pure KM pigment result
    for (const fullPresenceA of [0.05, 0.2, 1.0]) {
      const divFull = srcA + fullPresenceA * (1 - srcA);
      const mfFull = srcA / divFull;
      const pureKm = mixPigmentLinear(yellow, blue, mfFull);
      const res = evaluateAt(fullPresenceA);
      expect(res.r).toBeCloseTo(pureKm.r, 10);
      expect(res.g).toBeCloseTo(pureKm.g, 10);
      expect(res.b).toBeCloseTo(pureKm.b, 10);
    }

    // Monotonic increase in green dominance as canvasPresence ramps from 0 -> 0.05
    const alphas = [0.0, 0.005, 0.015, 0.025, 0.04, 0.05];
    const greenValues = alphas.map((a) => evaluateAt(a).g);
    for (let i = 1; i < greenValues.length; i++) {
      expect(greenValues[i]).toBeGreaterThan(greenValues[i - 1]);
    }
  });
});

describe('colorMath — Perceptual sRGB SrcOver (doSrgbAlphaBlend)', () => {
  it('preserves bare-canvas fast path and self-mix exact identity with zero pow() drift', () => {
    const color: RgbaColor = { r: 0.1234567, g: 0.6543211, b: 0.3333333, a: 0.6 };

    // Bare canvas fast path
    const bareResult = doSrgbAlphaBlend({ r: 0, g: 0, b: 0, a: 0 }, color, 0.5);
    expect(bareResult.r).toBe(color.r);
    expect(bareResult.g).toBe(color.g);
    expect(bareResult.b).toBe(color.b);
    expect(bareResult.a).toBeCloseTo(0.3, 12);

    // Self-mix identity fast path
    const selfDst: RgbaColor = { r: color.r, g: color.g, b: color.b, a: 0.5 };
    const selfResult = doSrgbAlphaBlend(selfDst, color, 1.0);
    expect(selfResult.r).toBeCloseTo(color.r, 12);
    expect(selfResult.g).toBeCloseTo(color.g, 12);
    expect(selfResult.b).toBeCloseTo(color.b, 12);
    expect(selfResult.a).toBeCloseTo(0.6 + 0.5 * (1 - 0.6), 12);

    // Zero-strength no-op
    expect(doSrgbAlphaBlend(selfDst, color, 0)).toEqual(selfDst);
  });

  it('blends opposing colors (Red over Cyan) perceptually without linear-space white glow', () => {
    const cyan: RgbaColor = { ...hexToLinearRgb('#00ffff'), a: 1.0 };
    const red: RgbaColor = { ...hexToLinearRgb('#ff0000'), a: 0.5 };

    const result = doSrgbAlphaBlend(cyan, red, 1.0);
    const resultSrgb = linearToSrgb(result);

    // In sRGB perceptual space, 50% Red (1,0,0) + 50% Cyan (0,1,1) = exact sRGB (0.5, 0.5, 0.5)
    expect(resultSrgb.r).toBeCloseTo(0.5, 6);
    expect(resultSrgb.g).toBeCloseTo(0.5, 6);
    expect(resultSrgb.b).toBeCloseTo(0.5, 6);
    expect(result.a).toBeCloseTo(1.0, 6);

    // Linear value must stay near ~0.214 (NOT naive linear 0.5 which looks glowing bright white-grey)
    const expectedMidLinear = srgbChannelToLinear(0.5);
    expect(result.r).toBeCloseTo(expectedMidLinear, 6);
    expect(result.g).toBeCloseTo(expectedMidLinear, 6);
    expect(result.b).toBeCloseTo(expectedMidLinear, 6);
    expect(result.r).toBeLessThan(0.25);
  });
});

describe('shaders/index.ts — GLSL 300 es Shader Export Verification', () => {
  const allExports: Record<string, string> = {
    FULLSCREEN_VERT_GLSL,
    WALL_MESH_VERT_GLSL,
    BLIT_COPY_FRAG_GLSL,
    BAKE_OVERLAY_FRAG_GLSL,
    PIGMENT_MIX_GLSL,
    WALL_DISPLAY_FRAG_GLSL,
    DECAL_STAMP_FRAG_GLSL,
    MARKER_MASK_FRAG_GLSL,
    STROKE_COMPOSITE_FRAG_GLSL,
    MARKER_WET_SPLIT_FRAG_GLSL,
    LAYER_COMPOSITE_FRAG_GLSL,
  };

  const vertexShaders: Record<string, string> = {
    FULLSCREEN_VERT_GLSL,
    WALL_MESH_VERT_GLSL,
  };

  const fragmentShaders: Record<string, string> = {
    BLIT_COPY_FRAG_GLSL,
    BAKE_OVERLAY_FRAG_GLSL,
    WALL_DISPLAY_FRAG_GLSL,
    DECAL_STAMP_FRAG_GLSL,
    MARKER_MASK_FRAG_GLSL,
    STROKE_COMPOSITE_FRAG_GLSL,
    MARKER_WET_SPLIT_FRAG_GLSL,
    LAYER_COMPOSITE_FRAG_GLSL,
  };

  const pigmentIncludedShaders: Record<string, string> = {
    PIGMENT_MIX_GLSL,
    BAKE_OVERLAY_FRAG_GLSL,
    WALL_DISPLAY_FRAG_GLSL,
    DECAL_STAMP_FRAG_GLSL,
    STROKE_COMPOSITE_FRAG_GLSL,
    LAYER_COMPOSITE_FRAG_GLSL,
  };

  it('exports non-empty strings with zero unresolved // @include directives', () => {
    for (const [name, src] of Object.entries(allExports)) {
      expect(typeof src, `${name} must be a string`).toBe('string');
      expect(src.trim().length, `${name} must be non-empty`).toBeGreaterThan(0);
      expect(src, `${name} must not contain unresolved // @include`).not.toMatch(/\/\/\s*@include/);
    }
  });

  it('declares required pigment, display, and main entry points', () => {
    for (const [name, src] of Object.entries(pigmentIncludedShaders)) {
      expect(src, `${name} must define dgwDoPigmentBlend`).toContain('dgwDoPigmentBlend(');
      expect(src, `${name} must define dgwDoSrgbAlphaBlend`).toContain('dgwDoSrgbAlphaBlend(');
      expect(src, `${name} must define dgwMixKubelkaMunkSpectral`).toContain(
        'dgwMixKubelkaMunkSpectral(',
      );
    }

    expect(WALL_DISPLAY_FRAG_GLSL).toContain('samplePremultipliedBilinear(');

    for (const [name, src] of Object.entries({ ...vertexShaders, ...fragmentShaders })) {
      expect(src, `${name} must declare void main()`).toMatch(/void\s+main\s*\(\s*\)/);
    }
  });

  it('adheres strictly to GLSL 300 es conventions (out vec4 fragColor, texture/textureLod, no WebGL1 gl_FragColor/texture2D)', () => {
    for (const [name, src] of Object.entries(vertexShaders)) {
      expect(src, `${name} must declare out vec2 vUv`).toMatch(/\bout\s+vec2\s+vUv\s*;/);
      expect(src, `${name} must assign gl_Position`).toContain('gl_Position');
      expect(src, `${name} must not use WebGL1 varying`).not.toMatch(/\bvarying\b/);
    }

    for (const [name, src] of Object.entries(fragmentShaders)) {
      expect(src, `${name} must declare out vec4 fragColor`).toMatch(/\bout\s+vec4\s+fragColor\s*;/);
      expect(src, `${name} must declare in vec2 vUv`).toMatch(/\bin\s+vec2\s+vUv\s*;/);
      expect(src, `${name} must sample via GLSL 300 es texture() or textureLod()`).toMatch(
        /\btexture(?:Lod)?\s*\(/,
      );
      expect(src, `${name} must not use legacy gl_FragColor`).not.toMatch(/\bgl_FragColor\b/);
      expect(src, `${name} must not use legacy texture2D()`).not.toMatch(/\btexture2D\s*\(/);
      expect(src, `${name} must not use legacy varying`).not.toMatch(/\bvarying\b/);
    }
  });
});

import { NATIVE_CODE, PALETTE_COLORS, type PaletteColor } from '@inkhub/protocol';

export type Rgb = readonly [number, number, number];

/** Pure sRGB for the UI and color pickers. */
export const IDEAL_RGB: Record<PaletteColor, Rgb> = {
  black: [0x00, 0x00, 0x00],
  white: [0xff, 0xff, 0xff],
  yellow: [0xff, 0xff, 0x00],
  red: [0xff, 0x00, 0x00],
  blue: [0x00, 0x00, 0xff],
  green: [0x00, 0xff, 0x00],
};

/**
 * How the colors really look on the panel (community starting values for Spectra 6).
 * Tuned from a photo of the calibration page (docs/HARDWARE.md). Used for dithering
 * photos and for simulating the panel in the preview.
 */
export const PERCEIVED_RGB: Record<PaletteColor, Rgb> = {
  black: [0x19, 0x1e, 0x21],
  white: [0xe8, 0xe8, 0xe8],
  yellow: [0xef, 0xde, 0x44],
  red: [0xb2, 0x13, 0x18],
  blue: [0x21, 0x57, 0xba],
  green: [0x12, 0x5f, 0x20],
};

/** Native code -> color name (codes 0x4 and 0x7–0xF are unused). */
export const CODE_TO_COLOR: ReadonlyMap<number, PaletteColor> = new Map(
  PALETTE_COLORS.map((c) => [NATIVE_CODE[c], c] as const),
);

export function codeOf(color: PaletteColor): number {
  return NATIVE_CODE[color];
}

export type PaletteKind = 'ideal' | 'perceived';

/** 16-entry table code -> RGB (invalid codes = magenta, so they show up in the preview). */
export function codeTable(kind: PaletteKind): Uint8Array {
  const src = kind === 'ideal' ? IDEAL_RGB : PERCEIVED_RGB;
  const t = new Uint8Array(16 * 3);
  for (let i = 0; i < 16; i++) t.set([0xff, 0x00, 0xff], i * 3);
  for (const c of PALETTE_COLORS) t.set(src[c], NATIVE_CODE[c] * 3);
  return t;
}

/** Nearest palette color (Euclidean in sRGB) – for mapping, not dithering. */
export function nearestColor(rgb: Rgb, kind: PaletteKind = 'perceived'): PaletteColor {
  const src = kind === 'ideal' ? IDEAL_RGB : PERCEIVED_RGB;
  let best: PaletteColor = 'black';
  let bestD = Infinity;
  for (const c of PALETTE_COLORS) {
    const p = src[c];
    const d = (p[0] - rgb[0]) ** 2 + (p[1] - rgb[1]) ** 2 + (p[2] - rgb[2]) ** 2;
    if (d < bestD) {
      bestD = d;
      best = c;
    }
  }
  return best;
}

import { z } from 'zod';

/**
 * The six colors of the Spectra 6 panel. The scene model refers to colors by name, not RGB:
 * the editor offers only these, in-between shades only via patterns.
 */
export const PALETTE_COLORS = ['black', 'white', 'yellow', 'red', 'blue', 'green'] as const;
export const PaletteColor = z.enum(PALETTE_COLORS);
export type PaletteColor = z.infer<typeof PaletteColor>;

/**
 * Native 4-bit codes of the ED2208 controller (Seeed_GFX ED2208_Defines.h, GxEPD2
 * GxEPD2_730c_GDEP073E01). Verified on the panel in F0, see docs/HARDWARE.md.
 */
export const NATIVE_CODE: Record<PaletteColor, number> = {
  black: 0x0,
  white: 0x1,
  yellow: 0x2,
  red: 0x3,
  blue: 0x5,
  green: 0x6,
};

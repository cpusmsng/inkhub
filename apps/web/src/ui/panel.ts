import type { PaletteColor } from '@inkhub/protocol';
import { IDEAL_RGB, PERCEIVED_RGB } from '@inkhub/render-core';

/** Spectra 6 panel colors – the only hex values in the UI, always from @inkhub/render-core. */
export function panelHex(c: PaletteColor, kind: 'ideal' | 'perceived' = 'perceived'): string {
  const [r, g, b] = kind === 'ideal' ? IDEAL_RGB[c] : PERCEIVED_RGB[c];
  return `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

export const PANEL_COLORS: { value: PaletteColor; label: string }[] = [
  { value: 'black', label: 'black' },
  { value: 'white', label: 'white' },
  { value: 'yellow', label: 'yellow' },
  { value: 'red', label: 'red' },
  { value: 'blue', label: 'blue' },
  { value: 'green', label: 'green' },
];

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadImage } from '@napi-rs/canvas';
import { WEATHER_ICON_NAMES } from '@inkhub/render-core';
import { WEATHER_ICON_DIR } from '@inkhub/render-core/fonts';

/**
 * Weather icons (Meteocons recolored for Spectra 6, packages/render-core/assets/weather).
 * Loaded once at startup; the renderer then draws them synchronously (`RenderData.icons`).
 */
export const ICON_SETS = ['color', 'mono', 'inverse'] as const;

export async function loadIcons(dir = WEATHER_ICON_DIR): Promise<Map<string, unknown>> {
  const out = new Map<string, unknown>();
  for (const set of ICON_SETS) {
    for (const name of WEATHER_ICON_NAMES) {
      const file = join(dir, set, `${name}.svg`);
      if (!existsSync(file)) continue;
      try {
        out.set(`${set}/${name}`, await loadImage(readFileSync(file)));
      } catch {
        // broken icon: the widget draws not-available
      }
    }
  }
  return out;
}

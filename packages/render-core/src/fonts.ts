/**
 * Fonts bundled in `assets/fonts` (Node only). The server registers them with Skia,
 * the web serves them as static files for @font-face. No system fonts:
 * the preview and the display must draw with the same files.
 */
import { fileURLToPath } from 'node:url';
import type { FontFamily } from '@inkhub/protocol';

export const FONT_DIR = fileURLToPath(new URL('../assets/fonts/', import.meta.url));
/** recolored weather icons: <set>/<name>.svg */
export const WEATHER_ICON_DIR = fileURLToPath(new URL('../assets/weather/', import.meta.url));
/** page template gallery (F6): `<order>-<id>.json` with `{ id, name, description, needs, page }` */
export const PAGE_TEMPLATE_DIR = fileURLToPath(new URL('../assets/page-templates/', import.meta.url));

export interface FontFile {
  family: FontFamily;
  file: string;
  bold: boolean;
  italic: boolean;
}

export const FONT_FILES: FontFile[] = [
  { family: 'DejaVu Sans', file: 'DejaVuSans.ttf', bold: false, italic: false },
  { family: 'DejaVu Sans', file: 'DejaVuSans-Bold.ttf', bold: true, italic: false },
  { family: 'DejaVu Sans', file: 'DejaVuSans-Oblique.ttf', bold: false, italic: true },
  { family: 'DejaVu Sans', file: 'DejaVuSans-BoldOblique.ttf', bold: true, italic: true },
  { family: 'DejaVu Serif', file: 'DejaVuSerif.ttf', bold: false, italic: false },
  { family: 'DejaVu Serif', file: 'DejaVuSerif-Bold.ttf', bold: true, italic: false },
  { family: 'DejaVu Serif', file: 'DejaVuSerif-Italic.ttf', bold: false, italic: true },
  { family: 'DejaVu Serif', file: 'DejaVuSerif-BoldItalic.ttf', bold: true, italic: true },
  { family: 'DejaVu Sans Mono', file: 'DejaVuSansMono.ttf', bold: false, italic: false },
  { family: 'DejaVu Sans Mono', file: 'DejaVuSansMono-Bold.ttf', bold: true, italic: false },
  { family: 'DejaVu Sans Condensed', file: 'DejaVuSansCondensed.ttf', bold: false, italic: false },
  { family: 'DejaVu Sans Condensed', file: 'DejaVuSansCondensed-Bold.ttf', bold: true, italic: false },
];

/** Registers all fonts, e.g. `registerFonts((p, f) => GlobalFonts.registerFromPath(p, f))`. */
export function registerFonts(register: (path: string, family: string) => unknown): void {
  for (const f of FONT_FILES) register(FONT_DIR + f.file, f.family);
}

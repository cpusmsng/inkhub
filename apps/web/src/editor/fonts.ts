/**
 * Same fonts as on the server (render-core/assets/fonts), so the editor typesets text the same way
 * (no system fonts). Vite bundles them as files.
 */
import sans from '../../../../packages/render-core/assets/fonts/DejaVuSans.ttf?url';
import sansBold from '../../../../packages/render-core/assets/fonts/DejaVuSans-Bold.ttf?url';
import sansIt from '../../../../packages/render-core/assets/fonts/DejaVuSans-Oblique.ttf?url';
import sansBoldIt from '../../../../packages/render-core/assets/fonts/DejaVuSans-BoldOblique.ttf?url';
import serif from '../../../../packages/render-core/assets/fonts/DejaVuSerif.ttf?url';
import serifBold from '../../../../packages/render-core/assets/fonts/DejaVuSerif-Bold.ttf?url';
import serifIt from '../../../../packages/render-core/assets/fonts/DejaVuSerif-Italic.ttf?url';
import serifBoldIt from '../../../../packages/render-core/assets/fonts/DejaVuSerif-BoldItalic.ttf?url';
import mono from '../../../../packages/render-core/assets/fonts/DejaVuSansMono.ttf?url';
import monoBold from '../../../../packages/render-core/assets/fonts/DejaVuSansMono-Bold.ttf?url';
import cond from '../../../../packages/render-core/assets/fonts/DejaVuSansCondensed.ttf?url';
import condBold from '../../../../packages/render-core/assets/fonts/DejaVuSansCondensed-Bold.ttf?url';

const FACES: [string, string, 'normal' | 'bold', 'normal' | 'italic'][] = [
  ['DejaVu Sans', sans, 'normal', 'normal'],
  ['DejaVu Sans', sansBold, 'bold', 'normal'],
  ['DejaVu Sans', sansIt, 'normal', 'italic'],
  ['DejaVu Sans', sansBoldIt, 'bold', 'italic'],
  ['DejaVu Serif', serif, 'normal', 'normal'],
  ['DejaVu Serif', serifBold, 'bold', 'normal'],
  ['DejaVu Serif', serifIt, 'normal', 'italic'],
  ['DejaVu Serif', serifBoldIt, 'bold', 'italic'],
  ['DejaVu Sans Mono', mono, 'normal', 'normal'],
  ['DejaVu Sans Mono', monoBold, 'bold', 'normal'],
  ['DejaVu Sans Condensed', cond, 'normal', 'normal'],
  ['DejaVu Sans Condensed', condBold, 'bold', 'normal'],
];

let loading: Promise<void> | null = null;

/** Loads all fonts; the canvas redraws only afterwards (otherwise it would measure with a fallback font). */
export function loadEditorFonts(): Promise<void> {
  loading ??= Promise.all(
    FACES.map(async ([family, url, weight, style]) => {
      const face = new FontFace(family, `url(${url})`, { weight, style });
      document.fonts.add(await face.load());
    }),
  ).then(() => undefined);
  return loading;
}

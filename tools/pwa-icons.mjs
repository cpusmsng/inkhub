// PWA icons (apps/web/public/icons): a green square with a "display frame" and the letter e.
// Run: node tools/pwa-icons.mjs  (uses @napi-rs/canvas from the server)
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(new URL('../apps/server/package.json', import.meta.url));
const { createCanvas, GlobalFonts } = require('@napi-rs/canvas');
GlobalFonts.registerFromPath(new URL('../packages/render-core/assets/fonts/DejaVuSans-Bold.ttf', import.meta.url).pathname.replace(/^\/(\w:)/, '$1'), 'DejaVu Sans Bold');

const OUT = new URL('../apps/web/public/icons/', import.meta.url);
mkdirSync(OUT, { recursive: true });

function icon(size, maskable) {
  const c = createCanvas(size, size);
  const x = c.getContext('2d');
  const s = size / 512;
  // maskable: content in the safe zone (80 %), background over the whole area
  x.fillStyle = '#0e7a52';
  if (maskable) x.fillRect(0, 0, size, size);
  else {
    x.beginPath();
    x.roundRect(0, 0, size, size, 112 * s);
    x.fill();
  }
  const k = maskable ? 0.78 : 1;
  const o = (size * (1 - k)) / 2;
  // display: white area with a dark frame
  x.fillStyle = '#f4f3ee';
  x.beginPath();
  x.roundRect(o + 76 * s * k, o + 128 * s * k, 360 * s * k, 256 * s * k, 22 * s * k);
  x.fill();
  // Spectra 6 color bars
  const cols = ['#191e21', '#efde44', '#b21318', '#2157ba', '#125f20'];
  cols.forEach((col, i) => {
    x.fillStyle = col;
    x.fillRect(o + (112 + i * 58) * s * k, o + 320 * s * k, 46 * s * k, 26 * s * k);
  });
  x.fillStyle = '#191e21';
  x.font = `${Math.round(170 * s * k)}px "DejaVu Sans Bold"`;
  x.textAlign = 'center';
  x.textBaseline = 'alphabetic';
  x.fillText('e', o + 256 * s * k, o + 292 * s * k);
  return c.encodeSync('png');
}

for (const [name, size, mask] of [
  ['icon-192.png', 192, false],
  ['icon-512.png', 512, false],
  ['maskable-512.png', 512, true],
  ['apple-touch-icon.png', 180, true],
  ['favicon-32.png', 32, false],
]) {
  writeFileSync(new URL(name, OUT), icon(size, mask));
}
console.log('icons done');

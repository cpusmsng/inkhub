/**
 * Weather icons for Spectra 6. Takes Meteocons from `@meteocons/svg-static`
 * and recolors them directly in the SVG (fill/stroke attributes, no CSS) so they contain only
 * the panel palette colors. Output: `packages/render-core/assets/weather/<set>/<name>.svg`,
 * `manifest.json`, `LICENSE-Meteocons.txt` and preview sheets in `tools/weather-icons/out/`.
 *
 *   corepack pnpm --filter @inkhub/weather-icons run build
 *
 * Sets:
 *   color   – `flat` style, recolored by the semantic group ids (Clouds, Sun, Moon, …)
 *   mono    – `monochrome` style, currentColor → black
 *   inverse – the color set with black and white swapped, blue → white (for a dark background)
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas, GlobalFonts, loadImage, type Image } from '@napi-rs/canvas';
import { parseSvg, prune, serializeSvg, walk, type SvgNode } from './svg.js';

const require = createRequire(import.meta.url);
const SRC = dirname(require.resolve('@meteocons/svg-static/package.json'));
const SRC_PKG = JSON.parse(readFileSync(join(SRC, 'package.json'), 'utf8')) as { name: string; version: string; license: string; author: { name: string } };
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const OUT = join(ROOT, 'packages/render-core/assets/weather');
const SHEETS = fileURLToPath(new URL('../out/', import.meta.url));

/** Icons from the WMO code mapping (render-core/src/weather.ts) + extras. */
const ICONS = [
  'clear-day', 'clear-night', 'mostly-clear-day', 'mostly-clear-night',
  'partly-cloudy-day', 'partly-cloudy-night', 'overcast-day', 'overcast-night',
  'fog-day', 'fog-night', 'drizzle', 'sleet', 'rain', 'extreme-rain', 'snow', 'extreme-snow',
  'partly-cloudy-day-rain', 'partly-cloudy-night-rain', 'partly-cloudy-day-snow', 'partly-cloudy-night-snow',
  'thunderstorms-day-rain', 'thunderstorms-night-rain', 'thunderstorms-hail',
  'wind', 'humidity', 'thermometer', 'raindrops', 'sunrise', 'sunset', 'uv-index', 'umbrella',
  'cloudy', 'not-available',
] as const;

/** Substitutes in case an icon is missing from the package (target → source). Version 0.1.0 needs none. */
const SUBSTITUTES: Partial<Record<(typeof ICONS)[number], string>> = {};

const K = '#000000', W = '#FFFFFF', Y = '#FFFF00', R = '#FF0000', B = '#0000FF', G = '#00FF00';
const PALETTE: Record<string, [number, number, number]> = {
  [K]: [0, 0, 0], [W]: [255, 255, 255], [Y]: [255, 255, 0], [R]: [255, 0, 0], [B]: [0, 0, 255], [G]: [0, 255, 0],
};
const ALLOWED = new Set([...Object.keys(PALETTE), 'none']);
const SHAPES = new Set(['path', 'circle', 'rect', 'ellipse', 'line', 'polyline', 'polygon']);
/** Elements that do not belong in the output (gradients, CSS, animations). None occur in 0.1.0. */
const DROP = new Set(['style', 'linearGradient', 'radialGradient', 'pattern', 'filter', 'animate', 'animateTransform', 'animateMotion', 'set', 'script']);

/**
 * Line widths in viewBox units (128). At 32 px one unit = 0.25 px and a pixel is drawn
 * only at ≥ 50 % coverage, so thin parts are thicker than in the original.
 */
const SW = {
  cloud: 5, // original has no outline; prototype 3.5 broke up at 32 px
  sun: 2,
  moon: 3,
  lightning: 2.5,
  iceBall: 4, // hail: a blue outline makes the balls larger (r 3 → 5), otherwise they vanish at 32 px
  snowflake: 2,
  rain: 6, // original 4
  drizzle: 8, // short drops of drizzle/sleet (length 3), otherwise they vanish at 32 px
  fog: 4, // original 3; thicker lines merge into one bar at 32 px (spacing 8)
  wind: 6, // original 4
  glass: 4, // thermometer, original 1
  stick: 5, // umbrella, original 3
  umbrellaTop: 3,
  horizon: 6, // sunrise/sunset, original 4
  text: 2, // UV: the letters fell apart at 32 px
  monoMin: 4.5, // mono: minimum outline width (sun, thermometer, …)
  monoGlass: 3, // mono: thermometer glass (original 2), thicker merges with the mercury
  monoFill: 1.5, // mono: solid shapes (clouds are rings) get an outline in the same color
  halo: 6, // inverse: black edge around precipitation (+3 on each side)
};

interface Style {
  fill?: string;
  stroke?: string;
  strokeWidth?: number;
  join?: 'round';
  cap?: 'round';
}

const norm = (id: string): string => id.replace(/_\d+$/, '');
const has = (chain: string[], id: string): boolean => chain.some((c) => norm(c) === id);
const self = (chain: string[]): string => norm(chain[chain.length - 1] ?? '');

/** Length of a short vertical line `Mx yVy2` (drops), otherwise Infinity. */
function dropLength(d: string | undefined): number {
  const m = d?.match(/^M\s*[\d.]+\s+([\d.]+)\s*V\s*([\d.]+)$/);
  return m ? Math.abs(Number(m[2]) - Number(m[1])) : Infinity;
}

/** Color set rules by group ids (prototype from the spec, order = priority). */
function colorRule(chain: string[], attrs: Record<string, string>): Style | null {
  if (has(chain, 'Lightning')) return { fill: R, stroke: K, strokeWidth: SW.lightning, join: 'round' };
  if (has(chain, 'Ice balls')) return { fill: B, stroke: B, strokeWidth: SW.iceBall };
  if (has(chain, 'Snowflakes')) return { fill: B, stroke: B, strokeWidth: SW.snowflake, join: 'round' };
  if (has(chain, 'Raindrops'))
    return { stroke: B, strokeWidth: dropLength(attrs.d) <= 4 ? SW.drizzle : SW.rain, cap: 'round' };
  if (has(chain, 'Precipitation') && self(chain).startsWith('Line')) return { stroke: K, strokeWidth: SW.fog, cap: 'round' };
  if (has(chain, 'Wind')) return { stroke: K, strokeWidth: SW.wind, cap: 'round' };
  if (has(chain, 'Clouds')) return { fill: W, stroke: K, strokeWidth: SW.cloud, join: 'round' };
  if (has(chain, 'Moon')) return { fill: Y, stroke: K, strokeWidth: SW.moon, join: 'round' };
  if (has(chain, 'Sun')) return { fill: Y, stroke: K, strokeWidth: SW.sun, join: 'round' };
  if (has(chain, 'Thermometer Mercury')) return { fill: R };
  if (has(chain, 'Thermometer Glass')) return { fill: W, stroke: K, strokeWidth: SW.glass, join: 'round', cap: 'round' };
  if (has(chain, 'Horizon')) return { stroke: K, strokeWidth: SW.horizon, join: 'round', cap: 'round' };
  if (self(chain) === 'UV') return { fill: K, stroke: K, strokeWidth: SW.text, join: 'round' };
  if (has(chain, 'Umbrella Stick')) return { stroke: K, strokeWidth: SW.stick, join: 'round', cap: 'round' };
  // the umbrella top has the id exactly "Vector"; the red stripes are in the group "Vector_2" (no own id)
  if (has(chain, 'Umbrella Top') && chain[chain.length - 1] === 'Vector')
    return { fill: W, stroke: K, strokeWidth: SW.umbrellaTop, join: 'round' };
  return null;
}

/** The rest (humidity drops, N/A text, umbrella stripes) by the original color; an unknown color = error. */
const COLOR_FALLBACK: Record<string, string> = {
  '#2563EB': B, // drops (humidity, raindrops)
  '#202939': K, // text, UV, horizon
  '#71717A': K,
  '#EF4444': R, // umbrella stripes
  '#DC2626': R,
  white: W,
  black: K,
  none: 'none',
};

function mapFallback(v: string, icon: string, chain: string[]): string {
  const m = COLOR_FALLBACK[v] ?? COLOR_FALLBACK[v.toUpperCase()];
  if (!m) throw new Error(`${icon}: unknown color ${v} in ${chain.join(' > ')} – add a rule`);
  return m;
}

function applyStyle(a: Record<string, string>, s: Style): void {
  for (const k of ['fill', 'stroke', 'stroke-width', 'stroke-linejoin', 'stroke-linecap', 'fill-opacity', 'stroke-opacity', 'opacity', 'stroke-miterlimit'])
    delete a[k];
  a.fill = s.fill ?? 'none';
  if (s.stroke) {
    a.stroke = s.stroke;
    if (s.strokeWidth !== undefined) a['stroke-width'] = String(s.strokeWidth);
    if (s.join) a['stroke-linejoin'] = s.join;
    if (s.cap) a['stroke-linecap'] = s.cap;
  }
}

/** Common cleanup: CSS, gradients, animations removed; masks and clip paths white only. */
function sanitize(svg: SvgNode): void {
  prune(svg, (n) => DROP.has(n.name));
  walk(svg, (n, _chain, inside) => {
    delete n.attrs.style; // mask-type:alpha – a white mask works in both alpha and luminance mode
    delete n.attrs.class;
    if (!SHAPES.has(n.name)) return;
    if (inside.has('mask') || inside.has('clipPath')) {
      n.attrs.fill = W;
      delete n.attrs.stroke;
    }
  });
}

function recolorColor(icon: string, svg: SvgNode): void {
  walk(svg, (n, chain, inside) => {
    if (!SHAPES.has(n.name) || inside.size > 0) return;
    const rule = colorRule(chain, n.attrs);
    if (rule) return applyStyle(n.attrs, rule);
    const fill = mapFallback(n.attrs.fill ?? 'none', icon, chain);
    const stroke = n.attrs.stroke ? mapFallback(n.attrs.stroke, icon, chain) : undefined;
    n.attrs.fill = fill;
    if (stroke) n.attrs.stroke = stroke;
    delete n.attrs['fill-opacity'];
    delete n.attrs.opacity;
  });
}

/** Mono set: monochrome style, currentColor → black, thin parts thickened as in color. */
function recolorMono(icon: string, svg: SvgNode): void {
  const map = (v: string | undefined, chain: string[]): string | undefined => {
    if (v === undefined) return undefined;
    if (v === 'currentColor') return K;
    return mapFallback(v, icon, chain);
  };
  walk(svg, (n, chain, inside) => {
    if (!SHAPES.has(n.name) || inside.size > 0) return;
    const a = n.attrs;
    a.fill = map(a.fill, chain) ?? 'none';
    if (a.stroke) a.stroke = map(a.stroke, chain)!;
    delete a['fill-opacity'];
    delete a.opacity;
    const thicken = (w: number): void => {
      a['stroke-width'] = String(w);
      a['stroke-linecap'] = 'round';
    };
    if (has(chain, 'Raindrops') && a.stroke) thicken(dropLength(a.d) <= 4 ? SW.drizzle : SW.rain);
    else if (has(chain, 'Precipitation') && self(chain).startsWith('Line') && a.stroke) thicken(SW.fog);
    else if (has(chain, 'Wind') && a.stroke) thicken(SW.wind);
    else if (has(chain, 'Snowflakes') || has(chain, 'Ice balls')) {
      a.stroke = a.fill === 'none' ? K : a.fill;
      a['stroke-width'] = String(SW.snowflake);
      a['stroke-linejoin'] = 'round';
    } else if (has(chain, 'Umbrella Stick') && a.stroke) thicken(SW.stick);
    else if (has(chain, 'Horizon') && a.stroke) thicken(SW.horizon);
    else if (has(chain, 'Thermometer Glass') && a.stroke) a['stroke-width'] = String(SW.monoGlass);
    else if (a.stroke) a['stroke-width'] = String(Math.max(Number(a['stroke-width'] ?? 1), SW.monoMin));
    // the thermometer mercury and the N/A text would merge through an outline
    else if (a.fill === K && !has(chain, 'Thermometer Mercury') && !has(chain, 'Text')) {
      a.stroke = K;
      a['stroke-width'] = String(SW.monoFill);
      a['stroke-linejoin'] = 'round';
    }
  });
}

/**
 * Inverse set: swaps black and white of the color set (clouds black = background, outlines white).
 * Blue is dark on the panel and would vanish on black → drops, snow and hail are white.
 * Yellow (sun, moon) and red (lightning, umbrella) stay.
 */
function invert(svg: SvgNode): void {
  const INV: Record<string, string> = { [K]: W, [W]: K, [B]: W };
  const swap = (v: string | undefined): string | undefined => (v === undefined ? v : (INV[v] ?? v));
  walk(svg, (n, _chain, inside) => {
    if (!SHAPES.has(n.name) || inside.size > 0) return;
    if (n.attrs.fill) n.attrs.fill = swap(n.attrs.fill)!;
    if (n.attrs.stroke) n.attrs.stroke = swap(n.attrs.stroke)!;
  });
  addHalos(svg, []);
}

const PRECIP_GROUPS = ['Raindrops', 'Snowflakes', 'Ice balls'];

/**
 * White precipitation would merge with the white cloud outline in the inverse set, so each one
 * gets a black copy with a thicker outline underneath ("halo") that breaks the cloud outline around it.
 */
function addHalos(node: SvgNode, chain: string[]): void {
  const own = node.attrs.id !== undefined ? [...chain, node.attrs.id] : chain;
  if (node.name === 'mask' || node.name === 'clipPath' || node.name === 'defs') return;
  const out: SvgNode[] = [];
  for (const c of node.children) {
    const cChain = c.attrs.id !== undefined ? [...own, c.attrs.id] : own;
    if (SHAPES.has(c.name) && PRECIP_GROUPS.some((g) => has(cChain, g))) {
      const halo = clone(c);
      delete halo.attrs.id;
      halo.attrs.fill = halo.attrs.fill === 'none' ? 'none' : K;
      halo.attrs.stroke = K;
      halo.attrs['stroke-width'] = String(Number(c.attrs['stroke-width'] ?? 0) + SW.halo);
      halo.attrs['stroke-linecap'] = 'round';
      halo.attrs['stroke-linejoin'] = 'round';
      out.push(halo);
    }
    out.push(c);
    addHalos(c, own);
  }
  node.children = out;
}

/** Output check: palette colors only, no CSS or gradients. */
function verify(icon: string, set: string, svg: SvgNode): void {
  walk(svg, (n) => {
    if (DROP.has(n.name)) throw new Error(`${set}/${icon}: <${n.name}> left over`);
    if (n.attrs.style !== undefined) throw new Error(`${set}/${icon}: style attribute left over`);
    for (const k of ['fill', 'stroke', 'stop-color', 'color']) {
      const v = n.attrs[k];
      if (v !== undefined && !ALLOWED.has(v)) throw new Error(`${set}/${icon}: ${k}="${v}" outside the palette`);
    }
  });
}

const clone = (n: SvgNode): SvgNode => structuredClone(n);
const read = (style: string, name: string): SvgNode => parseSvg(readFileSync(join(SRC, style, `${name}.svg`), 'utf8'));

type SetName = 'color' | 'mono' | 'inverse';
const SETS: SetName[] = ['color', 'mono', 'inverse'];
const SOURCE_STYLE: Record<SetName, string> = { color: 'flat', mono: 'monochrome', inverse: 'flat' };

const results: Record<SetName, Map<string, string>> = { color: new Map(), mono: new Map(), inverse: new Map() };
for (const icon of ICONS) {
  const src = SUBSTITUTES[icon] ?? icon;
  const color = read('flat', src);
  sanitize(color);
  recolorColor(icon, color);
  const inverse = clone(color);
  invert(inverse);
  const mono = read('monochrome', src);
  sanitize(mono);
  recolorMono(icon, mono);
  for (const [set, svg] of [['color', color], ['mono', mono], ['inverse', inverse]] as const) {
    verify(icon, set, svg);
    results[set].set(icon, serializeSvg(svg) + '\n');
  }
}

// --- writing -------------------------------------------------------------------------
const sha256 = (s: string | Buffer): string => createHash('sha256').update(s).digest('hex');
for (const set of SETS) {
  rmSync(join(OUT, set), { recursive: true, force: true });
  mkdirSync(join(OUT, set), { recursive: true });
  for (const [icon, text] of results[set]) writeFileSync(join(OUT, set, `${icon}.svg`), text);
}
const license = readFileSync(join(SRC, 'LICENSE'), 'utf8');
writeFileSync(join(OUT, 'LICENSE-Meteocons.txt'), license);
const manifest = {
  description: 'Meteocons weather icons recolored to the Spectra 6 palette. Generated by tools/weather-icons (do not edit by hand).',
  source: {
    package: SRC_PKG.name,
    version: SRC_PKG.version,
    license: SRC_PKG.license,
    author: SRC_PKG.author.name,
    homepage: 'https://github.com/basmilius/meteocons',
    styles: SOURCE_STYLE,
  },
  palette: Object.keys(PALETTE),
  sets: SETS,
  viewBox: '0 0 128 128',
  icons: ICONS.map((name) => ({
    name,
    source: SUBSTITUTES[name] ?? name,
    files: Object.fromEntries(
      SETS.map((set) => {
        const text = results[set].get(name)!;
        return [set, { path: `${set}/${name}.svg`, bytes: Buffer.byteLength(text), sha256: sha256(text) }];
      }),
    ),
  })),
};
writeFileSync(join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

// --- preview sheets (same approach as drawIcon in render-core, crisp mode) ------------
GlobalFonts.registerFromPath(join(ROOT, 'packages/render-core/assets/fonts/DejaVuSans.ttf'), 'SheetSans');
const SIZES = [32, 64, 120];
const THRESHOLD = 128;
const PAL = Object.values(PALETTE);

function nearest(r: number, g: number, b: number): [number, number, number] {
  let best = PAL[0]!, bestD = Infinity;
  for (const p of PAL) {
    const d = (p[0] - r) ** 2 + (p[1] - g) ** 2 + (p[2] - b) ** 2;
    if (d < bestD) (bestD = d), (best = p);
  }
  return best;
}

/** An icon in crisp mode: RGBA block with palette colors, otherwise background. Also counts foreground pixels. */
function crisp(img: Image, size: number, bg: [number, number, number]): { data: Uint8ClampedArray; fg: number } {
  const c = createCanvas(size, size);
  const ctx = c.getContext('2d');
  ctx.drawImage(img, 0, 0, size, size);
  const d = ctx.getImageData(0, 0, size, size).data; // napi-rs returns non-premultiplied RGBA
  const out = new Uint8ClampedArray(size * size * 4);
  let fg = 0;
  for (let i = 0; i < d.length; i += 4) {
    const p = d[i + 3]! >= THRESHOLD ? nearest(d[i]!, d[i + 1]!, d[i + 2]!) : bg;
    if (p !== bg) fg++;
    out[i] = p[0], out[i + 1] = p[1], out[i + 2] = p[2], out[i + 3] = 255;
  }
  return { data: out, fg };
}

mkdirSync(SHEETS, { recursive: true });
const warnings: string[] = [];
for (const set of SETS) {
  const bg: [number, number, number] = set === 'inverse' ? [0, 0, 0] : [255, 255, 255];
  const ink = set === 'inverse' ? '#FFFFFF' : '#000000';
  const cols = 4, cellW = 250, cellH = 150, pad = 8;
  const rows = Math.ceil(ICONS.length / cols);
  const sheet = createCanvas(cols * cellW, rows * cellH);
  const sctx = sheet.getContext('2d');
  sctx.fillStyle = `rgb(${bg.join(',')})`;
  sctx.fillRect(0, 0, sheet.width, sheet.height);
  // enlarged 32 px sheet (×4, nearest neighbor) for checking details
  const zoom = 4, zCols = 8, zCell = 32 * zoom + 2 * pad, zLabel = 16;
  const zRows = Math.ceil(ICONS.length / zCols);
  const zsheet = createCanvas(zCols * zCell, zRows * (zCell + zLabel));
  const zctx = zsheet.getContext('2d');
  zctx.fillStyle = sctx.fillStyle;
  zctx.fillRect(0, 0, zsheet.width, zsheet.height);

  for (const [idx, icon] of ICONS.entries()) {
    const img = await loadImage(Buffer.from(results[set].get(icon)!));
    const cx = (idx % cols) * cellW, cy = Math.floor(idx / cols) * cellH;
    let x = cx + pad;
    for (const size of SIZES) {
      const { data, fg } = crisp(img, size, bg);
      if (fg < size * size * 0.02) warnings.push(`${set}/${icon} @${size}px: only ${fg} foreground pixels`);
      const id = sctx.createImageData(size, size);
      id.data.set(data);
      sctx.putImageData(id, x, cy + pad + (120 - size));
      x += size + pad;
      if (size === 32) {
        const zx = (idx % zCols) * zCell + pad, zy = Math.floor(idx / zCols) * (zCell + zLabel) + pad;
        const zid = zctx.createImageData(32 * zoom, 32 * zoom);
        for (let py = 0; py < 32 * zoom; py++)
          for (let px = 0; px < 32 * zoom; px++) {
            const si = (Math.floor(py / zoom) * 32 + Math.floor(px / zoom)) * 4, di = (py * 32 * zoom + px) * 4;
            zid.data[di] = data[si]!, zid.data[di + 1] = data[si + 1]!, zid.data[di + 2] = data[si + 2]!, zid.data[di + 3] = 255;
          }
        zctx.putImageData(zid, zx, zy);
        zctx.fillStyle = ink;
        zctx.font = '11px SheetSans';
        zctx.fillText(icon, zx, zy + 32 * zoom + 12);
      }
    }
    sctx.fillStyle = ink;
    sctx.font = '12px SheetSans';
    sctx.fillText(icon, cx + pad, cy + pad + 120 + 15);
  }
  writeFileSync(join(SHEETS, `sheet-${set}.png`), sheet.toBuffer('image/png'));
  writeFileSync(join(SHEETS, `sheet-${set}-32x4.png`), zsheet.toBuffer('image/png'));
}

console.log(`Meteocons ${SRC_PKG.version}: ${ICONS.length} icons × ${SETS.length} sets → ${OUT}`);
console.log(`sheets: ${SHEETS}`);
for (const w of warnings) console.warn(`warning: ${w}`);

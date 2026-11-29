import { PALETTE_COLORS, type DitherAlgorithm, type PaletteColor } from '@inkhub/protocol';
import type { RasterImage } from './data.js';
import type { IndexedFrame } from './frame.js';
import { codeOf, PERCEIVED_RGB } from './palette.js';

/**
 * Images on Spectra 6 (dither mode): scaling into the box, adjusting
 * gamma/contrast/saturation and dithering to the **perceived** palette (how the colors really look
 * on the panel). The result is native codes directly in the frame.
 */

export interface DitherOptions {
  algorithm: DitherAlgorithm;
  gamma: number;
  contrast: number;
  saturation: number;
}

export const DEFAULT_DITHER: DitherOptions = { algorithm: 'floyd-steinberg', gamma: 1, contrast: 1.1, saturation: 1.4 };

type Fit = 'cover' | 'contain';

/** Scales RGBA (no alpha, transparent = white): downscaling by area average, upscaling bilinear. */
export function resample(src: RasterImage, outW: number, outH: number, crop: { x: number; y: number; w: number; h: number }): Float32Array {
  const out = new Float32Array(outW * outH * 3);
  const sx = crop.w / outW;
  const sy = crop.h / outH;
  const px = (x: number, y: number, c: number) => {
    const i = (y * src.width + x) * 4;
    const a = src.rgba[i + 3]! / 255;
    return src.rgba[i + c]! * a + 255 * (1 - a);
  };
  for (let y = 0; y < outH; y++) {
    for (let x = 0; x < outW; x++) {
      const o = (y * outW + x) * 3;
      if (sx > 1 || sy > 1) {
        // average of all source pixels the target pixel covers
        const x0 = Math.floor(crop.x + x * sx);
        const x1 = Math.max(x0 + 1, Math.min(src.width, Math.floor(crop.x + (x + 1) * sx)));
        const y0 = Math.floor(crop.y + y * sy);
        const y1 = Math.max(y0 + 1, Math.min(src.height, Math.floor(crop.y + (y + 1) * sy)));
        let r = 0, g = 0, b = 0, n = 0;
        for (let yy = y0; yy < y1; yy++) {
          for (let xx = x0; xx < x1; xx++) {
            r += px(xx, yy, 0);
            g += px(xx, yy, 1);
            b += px(xx, yy, 2);
            n++;
          }
        }
        out[o] = r / n;
        out[o + 1] = g / n;
        out[o + 2] = b / n;
      } else {
        const fx = Math.min(src.width - 1, Math.max(0, crop.x + (x + 0.5) * sx - 0.5));
        const fy = Math.min(src.height - 1, Math.max(0, crop.y + (y + 0.5) * sy - 0.5));
        const x0 = Math.floor(fx), y0 = Math.floor(fy);
        const x1 = Math.min(src.width - 1, x0 + 1), y1 = Math.min(src.height - 1, y0 + 1);
        const tx = fx - x0, ty = fy - y0;
        for (let c = 0; c < 3; c++) {
          const top = px(x0, y0, c) * (1 - tx) + px(x1, y0, c) * tx;
          const bot = px(x0, y1, c) * (1 - tx) + px(x1, y1, c) * tx;
          out[o + c] = top * (1 - ty) + bot * ty;
        }
      }
    }
  }
  return out;
}

/** Gamma, contrast, saturation (Spectra 6 needs more saturation). In place. */
export function adjust(buf: Float32Array, o: Pick<DitherOptions, 'gamma' | 'contrast' | 'saturation'>): void {
  const inv = 1 / o.gamma;
  for (let i = 0; i < buf.length; i += 3) {
    let r = buf[i]!, g = buf[i + 1]!, b = buf[i + 2]!;
    if (o.gamma !== 1) {
      r = 255 * Math.pow(Math.max(0, r) / 255, inv);
      g = 255 * Math.pow(Math.max(0, g) / 255, inv);
      b = 255 * Math.pow(Math.max(0, b) / 255, inv);
    }
    r = (r - 128) * o.contrast + 128;
    g = (g - 128) * o.contrast + 128;
    b = (b - 128) * o.contrast + 128;
    const l = 0.299 * r + 0.587 * g + 0.114 * b;
    buf[i] = l + (r - l) * o.saturation;
    buf[i + 1] = l + (g - l) * o.saturation;
    buf[i + 2] = l + (b - l) * o.saturation;
  }
}

const clamp255 = (v: number) => (v < 0 ? 0 : v > 255 ? 255 : v);

const PAL = PALETTE_COLORS.map((c) => ({ color: c, rgb: PERCEIVED_RGB[c], code: codeOf(c) }));

/** Nearest color of the perceived palette ("redmean" distance, closer to perception than plain RGB). */
function nearest(r: number, g: number, b: number): (typeof PAL)[number] {
  let best = PAL[0]!;
  let bestD = Infinity;
  for (const p of PAL) {
    const rm = (r + p.rgb[0]) / 2;
    const dr = r - p.rgb[0], dg = g - p.rgb[1], db = b - p.rgb[2];
    const d = (2 + rm / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rm) / 256) * db * db;
    if (d < bestD) {
      bestD = d;
      best = p;
    }
  }
  return best;
}

type Kernel = [dx: number, dy: number, w: number][];
const KERNELS: Record<'floyd-steinberg' | 'atkinson' | 'jarvis', { k: Kernel; div: number }> = {
  'floyd-steinberg': { k: [[1, 0, 7], [-1, 1, 3], [0, 1, 5], [1, 1, 1]], div: 16 },
  // Atkinson diffuses only 6/8 of the error: a lighter, more contrasty result
  atkinson: { k: [[1, 0, 1], [2, 0, 1], [-1, 1, 1], [0, 1, 1], [1, 1, 1], [0, 2, 1]], div: 8 },
  jarvis: {
    k: [[1, 0, 7], [2, 0, 5], [-2, 1, 3], [-1, 1, 5], [0, 1, 7], [1, 1, 5], [2, 1, 3], [-2, 2, 1], [-1, 2, 3], [0, 2, 5], [1, 2, 3], [2, 2, 1]],
    div: 48,
  },
};

const BAYER8 = (() => {
  const m = [[0]];
  let cur = m;
  for (let n = 1; n < 8; n *= 2) {
    const next: number[][] = Array.from({ length: n * 2 }, () => new Array<number>(n * 2).fill(0));
    for (let y = 0; y < n; y++)
      for (let x = 0; x < n; x++) {
        const v = 4 * cur[y]![x]!;
        next[y]![x] = v;
        next[y]![x + n] = v + 2;
        next[y + n]![x] = v + 3;
        next[y + n]![x + n] = v + 1;
      }
    cur = next;
  }
  return cur;
})();

/** Dithers an RGB buffer (w×h) into native codes, writes into the frame from (ox, oy). */
export function ditherInto(frame: IndexedFrame, buf: Float32Array, w: number, h: number, ox: number, oy: number, algorithm: DitherAlgorithm): void {
  if (algorithm === 'none' || algorithm === 'bayer8') {
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 3;
        const t = algorithm === 'bayer8' ? (BAYER8[y & 7]![x & 7]! / 64 - 0.5) * 96 : 0;
        frame.set(ox + x, oy + y, nearest(clamp255(buf[i]! + t), clamp255(buf[i + 1]! + t), clamp255(buf[i + 2]! + t)).code);
      }
    return;
  }
  const { k, div } = KERNELS[algorithm];
  for (let y = 0; y < h; y++) {
    // serpentine: even rows left to right, odd rows right to left (fewer "worms")
    const ltr = (y & 1) === 0;
    for (let n = 0; n < w; n++) {
      const x = ltr ? n : w - 1 - n;
      const i = (y * w + x) * 3;
      // clamp to 0–255: colors outside the panel gamut (bright green, blue) would otherwise
      // accumulate error and produce large single-color blotches
      const r = clamp255(buf[i]!), g = clamp255(buf[i + 1]!), b = clamp255(buf[i + 2]!);
      const p = nearest(r, g, b);
      frame.set(ox + x, oy + y, p.code);
      const er = r - p.rgb[0], eg = g - p.rgb[1], eb = b - p.rgb[2];
      for (const [dx0, dy, wt] of k) {
        const dx = ltr ? dx0 : -dx0;
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || xx >= w || yy >= h) continue;
        const j = (yy * w + xx) * 3;
        buf[j] = buf[j]! + (er * wt) / div;
        buf[j + 1] = buf[j + 1]! + (eg * wt) / div;
        buf[j + 2] = buf[j + 2]! + (eb * wt) / div;
      }
    }
  }
}

/**
 * Draws an image into a frame box: `cover` fills and crops the center, `contain` fits it whole
 * and fills the rest with the `background` color.
 */
export function drawImage(
  frame: IndexedFrame,
  img: RasterImage,
  box: { x: number; y: number; w: number; h: number },
  fit: Fit,
  background: PaletteColor,
  opts: DitherOptions,
): void {
  const bx = Math.max(0, Math.round(box.x));
  const by = Math.max(0, Math.round(box.y));
  const bw = Math.min(frame.width, Math.round(box.x + box.w)) - bx;
  const bh = Math.min(frame.height, Math.round(box.y + box.h)) - by;
  if (bw <= 0 || bh <= 0 || img.width <= 0 || img.height <= 0) return;

  const bg = codeOf(background);
  for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) frame.set(bx + x, by + y, bg);

  const ia = img.width / img.height;
  const ba = bw / bh;
  let crop = { x: 0, y: 0, w: img.width, h: img.height };
  let tw = bw, th = bh, tx = bx, ty = by;
  if (fit === 'cover') {
    if (ia > ba) {
      const w = img.height * ba;
      crop = { x: (img.width - w) / 2, y: 0, w, h: img.height };
    } else {
      const h = img.width / ba;
      crop = { x: 0, y: (img.height - h) / 2, w: img.width, h };
    }
  } else if (ia > ba) {
    th = Math.max(1, Math.round(bw / ia));
    ty = by + Math.floor((bh - th) / 2);
  } else {
    tw = Math.max(1, Math.round(bh * ia));
    tx = bx + Math.floor((bw - tw) / 2);
  }
  const buf = resample(img, tw, th, crop);
  adjust(buf, opts);
  ditherInto(frame, buf, tw, th, tx, ty, opts.algorithm);
}

import type { PaletteColor } from '@inkhub/protocol';
import { codeOf, codeTable, type PaletteKind } from './palette.js';

/**
 * Indexed image: 1 byte per pixel = native color code. The working format of the render;
 * only `packNative()` goes to the panel (4 bpp, left pixel in the high nibble).
 */
export class IndexedFrame {
  readonly data: Uint8Array;

  constructor(
    readonly width: number,
    readonly height: number,
    fill: PaletteColor = 'white',
  ) {
    this.data = new Uint8Array(width * height).fill(codeOf(fill));
  }

  get(x: number, y: number): number {
    return this.data[y * this.width + x]!;
  }

  set(x: number, y: number, code: number): void {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return;
    this.data[y * this.width + x] = code;
  }

  /**
   * Rotates 90° clockwise (portrait page 480x800 -> panel 800x480).
   * The direction is to be verified on the device; if it is the other way, change it only here.
   */
  rotateCw(): IndexedFrame {
    const out = new IndexedFrame(this.height, this.width);
    for (let y = 0; y < this.height; y++) {
      for (let x = 0; x < this.width; x++) {
        out.data[x * out.width + (this.height - 1 - y)] = this.data[y * this.width + x]!;
      }
    }
    return out;
  }

  /** Native buffer for the panel: 2 px per byte, left (even x) in the high nibble, row by row. */
  packNative(): Uint8Array {
    if (this.width % 2 !== 0) throw new Error('packNative: width must be even');
    const out = new Uint8Array((this.width * this.height) / 2);
    const d = this.data;
    for (let i = 0, j = 0; i < d.length; i += 2, j++) out[j] = ((d[i]! & 0x0f) << 4) | (d[i + 1]! & 0x0f);
    return out;
  }

  static unpackNative(raw: Uint8Array, width: number, height: number): IndexedFrame {
    const f = new IndexedFrame(width, height);
    for (let j = 0, i = 0; j < raw.length; j++, i += 2) {
      f.data[i] = raw[j]! >> 4;
      f.data[i + 1] = raw[j]! & 0x0f;
    }
    return f;
  }

  /** RGBA for the preview (ideal colors or panel simulation). */
  toRgba(kind: PaletteKind = 'ideal'): Uint8ClampedArray {
    const t = codeTable(kind);
    const out = new Uint8ClampedArray(this.width * this.height * 4);
    for (let i = 0; i < this.data.length; i++) {
      const c = (this.data[i]! & 0x0f) * 3;
      out[i * 4] = t[c]!;
      out[i * 4 + 1] = t[c + 1]!;
      out[i * 4 + 2] = t[c + 2]!;
      out[i * 4 + 3] = 255;
    }
    return out;
  }
}

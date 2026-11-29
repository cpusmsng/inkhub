// Test-only helpers (not in the build): Skia canvas with the bundled fonts, PNG I/O.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createCanvas, GlobalFonts } from '@napi-rs/canvas';
import { PNG } from 'pngjs';
import type { CanvasFactory } from './canvas.js';
import { registerFonts } from './fonts.js';
import type { IndexedFrame } from './frame.js';
import type { PaletteKind } from './palette.js';

let fontsReady = false;
export const skiaCanvas: CanvasFactory = (w, h) => {
  if (!fontsReady) {
    registerFonts((p, f) => GlobalFonts.registerFromPath(p, f));
    fontsReady = true;
  }
  return createCanvas(w, h) as unknown as ReturnType<CanvasFactory>;
};

export function writePng(path: string, frame: IndexedFrame, kind: PaletteKind = 'ideal'): void {
  const png = new PNG({ width: frame.width, height: frame.height });
  png.data = Buffer.from(frame.toRgba(kind));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, PNG.sync.write(png));
}

export function readPngRgba(path: string): { width: number; height: number; data: Buffer } | null {
  if (!existsSync(path)) return null;
  const png = PNG.sync.read(readFileSync(path));
  return { width: png.width, height: png.height, data: png.data };
}

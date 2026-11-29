import { createCanvas, GlobalFonts } from '@napi-rs/canvas';
import type { Page } from '@inkhub/protocol';
import { encodeEif, IndexedFrame, renderPage, type CanvasFactory, type PaletteKind, type RenderData } from '@inkhub/render-core';
import { registerFonts } from '@inkhub/render-core/fonts';

let fontsRegistered = false;
function ensureFonts(): void {
  if (fontsRegistered) return;
  registerFonts((path, family) => GlobalFonts.registerFromPath(path, family));
  fontsRegistered = true;
}

export const skiaCanvas: CanvasFactory = (w, h) => {
  ensureFonts();
  return createCanvas(w, h) as unknown as ReturnType<CanvasFactory>;
};

export interface RenderedFrame {
  etag: string;
  eif: Uint8Array;
  frame: IndexedFrame;
  truncated: string[];
}

/** Source of truth for pixels: the device receives exactly this buffer. */
export function renderToEif(page: Page, data?: RenderData): RenderedFrame {
  const { frame, truncated } = renderPage(page, { createCanvas: skiaCanvas, data });
  const { bytes, header } = encodeEif(frame.packNative(), frame.width, frame.height);
  return { etag: header.etag, eif: bytes, frame, truncated };
}

export async function frameToPng(frame: IndexedFrame, kind: PaletteKind): Promise<Buffer> {
  const canvas = createCanvas(frame.width, frame.height);
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(frame.width, frame.height);
  img.data.set(frame.toRgba(kind));
  ctx.putImageData(img, 0, 0);
  return canvas.encode('png');
}


import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { eq } from 'drizzle-orm';
import { PNG } from 'pngjs';
import type { RasterImage } from '@inkhub/render-core';
import { schema, type Db } from '../db/index.js';
import type { FetchFn } from '../fetch-fn.js';
import type { Clock } from './display.js';
import { NetGuardError, safeFetch, type LookupFn } from './net-guard.js';

/**
 * Image store (upload, URL, base64). On ingest the image is decoded (JPEG, PNG,
 * WebP, GIF; the Skia decoder already applies the EXIF orientation), scaled down to max. 1600 px
 * and saved as PNG to `DATA_DIR/images/<id>.png`. Dithering happens only at render time.
 */

export const IMAGE_MAX_BYTES = 20 * 1024 * 1024;
const MAX_SIDE = 1600;
/** decompression bomb: at most 40 Mpx and 12,000 px per side (otherwise Skia uses hundreds of MB) */
const MAX_PIXELS = 40_000_000;
const MAX_DECODE_SIDE = 12_000;
const FETCH_TIMEOUT_MS = 15_000;

export class ImageError extends Error {
  constructor(
    message: string,
    readonly statusCode = 400,
  ) {
    super(message);
  }
}

export interface StoredImage {
  id: string;
  width: number;
  height: number;
}

export class ImageStore {
  private readonly dir: string;
  private cache = new Map<string, RasterImage>();

  constructor(
    private readonly db: Db,
    dataDir: string,
    private readonly now: Clock,
    private readonly fetchFn: FetchFn = fetch,
    private readonly lookup?: LookupFn,
  ) {
    this.dir = join(dataDir, 'images');
    mkdirSync(this.dir, { recursive: true });
  }

  async ingest(data: Buffer, meta: { author: string; source: string; originalName?: string | null }): Promise<StoredImage> {
    if (data.length === 0) throw new ImageError('Empty file');
    if (data.length > IMAGE_MAX_BYTES) throw new ImageError('The image is larger than 20 MB', 413);
    const dims = imageDimensions(data);
    if (dims && (dims.width * dims.height > MAX_PIXELS || Math.max(dims.width, dims.height) > MAX_DECODE_SIDE)) {
      throw new ImageError(`The image has too many pixels (${dims.width} × ${dims.height}, at most 40 Mpx)`, 413);
    }
    if (!dims) throw new ImageError('Unsupported image format (JPEG, PNG, WebP, GIF)', 415);
    let img: Awaited<ReturnType<typeof loadImage>>;
    try {
      img = await loadImage(data);
    } catch {
      throw new ImageError('Unsupported image format (JPEG, PNG, WebP, GIF)', 415);
    }
    if (!img.width || !img.height) throw new ImageError('The image cannot be decoded', 415);
    const scale = Math.min(1, MAX_SIDE / Math.max(img.width, img.height));
    const w = Math.max(1, Math.round(img.width * scale));
    const h = Math.max(1, Math.round(img.height * scale));
    const canvas = createCanvas(w, h);
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, w, h);
    const png = await canvas.encode('png');

    const id = `img_${randomBytes(9).toString('base64url')}`;
    writeFileSync(join(this.dir, `${id}.png`), png);
    this.db
      .insert(schema.images)
      .values({ id, createdAt: this.now().toISOString(), author: meta.author, source: meta.source, width: w, height: h, bytes: png.length, originalName: meta.originalName ?? null })
      .run();
    return { id, width: w, height: h };
  }

  /** Downloads an image from a public https URL (ext API `{url}`): no LAN, checked after DNS and on redirects. */
  async fromUrl(url: string, meta: { author: string; source: string }): Promise<StoredImage> {
    const u = new URL(url);
    if (u.protocol !== 'https:') throw new ImageError('The image URL must be https');
    let res;
    try {
      res = await safeFetch(u, { fetchFn: this.fetchFn as typeof fetch, lookup: this.lookup, policy: 'public', protocols: ['https:'], maxBytes: IMAGE_MAX_BYTES, timeoutMs: FETCH_TIMEOUT_MS, headers: { 'User-Agent': 'inkhub-server' } });
    } catch (err) {
      if (err instanceof NetGuardError) {
        if (err.code === 'blocked') throw new ImageError(err.message.startsWith('Scheme not allowed') ? 'Redirect away from https' : 'The image URL points to a private network');
        if (err.code === 'too_big') throw new ImageError('The image is larger than 20 MB', 413);
      }
      throw new ImageError('Could not download the image (timeout or network)', 502);
    }
    if (!res.ok) throw new ImageError(`Could not download the image (HTTP ${res.status})`, 502);
    return this.ingest(res.body, { ...meta, originalName: u.pathname.split('/').pop() ?? null });
  }

  /** Path to the stored PNG (valid id only, otherwise null). */
  pngPath(id: string): string | null {
    return /^img_[\w-]+$/.test(id) ? join(this.dir, `${id}.png`) : null;
  }

  exists(id: string): boolean {
    return !!this.db.select({ id: schema.images.id }).from(schema.images).where(eq(schema.images.id, id)).get();
  }

  /**
   * Decoded RGBA for rendering. Synchronous (pngjs) because rendering in DisplayService is
   * synchronous; small cache, images do not change.
   */
  load(id: string): RasterImage | null {
    const hit = this.cache.get(id);
    if (hit) return hit;
    if (!/^img_[\w-]+$/.test(id) || !this.exists(id)) return null;
    let buf: Buffer;
    try {
      buf = readFileSync(join(this.dir, `${id}.png`));
    } catch {
      return null;
    }
    const png = PNG.sync.read(buf);
    const raster: RasterImage = { width: png.width, height: png.height, rgba: png.data };
    this.cache.set(id, raster);
    if (this.cache.size > 6) this.cache.delete(this.cache.keys().next().value!);
    return raster;
  }
}

/**
 * Dimensions from the file header without decoding (PNG, JPEG, GIF, WebP); null = unknown format.
 * Used to refuse decompression bombs before Skia.
 */
export function imageDimensions(b: Buffer): { width: number; height: number } | null {
  if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47) return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (b.length >= 10 && b.toString('latin1', 0, 3) === 'GIF') return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  if (b.length >= 30 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') {
    const kind = b.toString('latin1', 12, 16);
    if (kind === 'VP8X') return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
    if (kind === 'VP8 ') return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
    if (kind === 'VP8L') {
      const v = b.readUInt32LE(21);
      return { width: 1 + (v & 0x3fff), height: 1 + ((v >> 14) & 0x3fff) };
    }
    return null;
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) {
        i++;
        continue;
      }
      const marker = b[i + 1]!;
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xff) {
        i += marker === 0xff ? 1 : 2;
        continue;
      }
      const len = b.readUInt16BE(i + 2);
      // SOF0–SOF15 except DHT (C4), JPG (C8), DAC (CC)
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
      i += 2 + len;
    }
    return null;
  }
  return null;
}

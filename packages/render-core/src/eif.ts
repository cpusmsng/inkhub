import { EIF_HEADER_SIZE, EIF_MAGIC, EifCompression, EifFormat, type EifHeader } from '@inkhub/protocol';
import { sha256 } from '@noble/hashes/sha2.js';
import { unzlibSync, zlibSync } from 'fflate';
import { crc32 } from './crc32.js';

function toHex(b: Uint8Array): string {
  let s = '';
  for (const x of b) s += x.toString(16).padStart(2, '0');
  return s;
}

/** Deterministic etag: first 8 B of the SHA-256 of the uncompressed data. Same content = same etag. */
export function frameEtag(raw: Uint8Array): string {
  return toHex(sha256(raw).subarray(0, 8));
}

export interface EncodedFrame {
  bytes: Uint8Array;
  header: EifHeader;
}

/**
 * Wraps a native 4bpp buffer into `.eif`. zlib (with header) can be inflated by `tinfl`
 * in the ESP32 ROM with the TINFL_FLAG_PARSE_ZLIB_HEADER flag.
 */
export function encodeEif(raw: Uint8Array, width: number, height: number, compress = true): EncodedFrame {
  if (raw.length !== (width * height) / 2) {
    throw new Error(`encodeEif: expected ${(width * height) / 2} B, got ${raw.length}`);
  }
  // level 9 + mem 8: a frame is encoded once and downloaded many times (battery)
  const payload = compress ? zlibSync(raw, { level: 9, mem: 8 }) : raw;
  const header: EifHeader = {
    width,
    height,
    format: EifFormat.NATIVE_4BPP,
    compression: compress ? EifCompression.ZLIB : EifCompression.NONE,
    rawSize: raw.length,
    payloadSize: payload.length,
    crc32: crc32(raw),
    etag: frameEtag(raw),
  };
  const out = new Uint8Array(EIF_HEADER_SIZE + payload.length);
  const v = new DataView(out.buffer);
  for (let i = 0; i < 4; i++) out[i] = EIF_MAGIC.charCodeAt(i);
  v.setUint16(4, width, true);
  v.setUint16(6, height, true);
  v.setUint8(8, header.format);
  v.setUint8(9, header.compression);
  v.setUint16(10, 0, true);
  v.setUint32(12, header.rawSize, true);
  v.setUint32(16, header.payloadSize, true);
  v.setUint32(20, header.crc32, true);
  for (let i = 0; i < 8; i++) out[24 + i] = parseInt(header.etag.slice(i * 2, i * 2 + 2), 16);
  out.set(payload, EIF_HEADER_SIZE);
  return { bytes: out, header };
}

export function parseEifHeader(bytes: Uint8Array): EifHeader {
  if (bytes.length < EIF_HEADER_SIZE) throw new Error('eif: header too short');
  for (let i = 0; i < 4; i++) {
    if (bytes[i] !== EIF_MAGIC.charCodeAt(i)) throw new Error('eif: bad magic');
  }
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    width: v.getUint16(4, true),
    height: v.getUint16(6, true),
    format: v.getUint8(8),
    compression: v.getUint8(9),
    rawSize: v.getUint32(12, true),
    payloadSize: v.getUint32(16, true),
    crc32: v.getUint32(20, true),
    etag: toHex(bytes.subarray(24, 32)),
  };
}

/** Inflates and verifies `.eif` the same way the firmware does (sizes, CRC, etag). */
export function decodeEif(bytes: Uint8Array): { header: EifHeader; raw: Uint8Array } {
  const header = parseEifHeader(bytes);
  if (header.format !== EifFormat.NATIVE_4BPP) throw new Error(`eif: unknown format ${header.format}`);
  if (bytes.length !== EIF_HEADER_SIZE + header.payloadSize) throw new Error('eif: bad payload size');
  const payload = bytes.subarray(EIF_HEADER_SIZE);
  let raw: Uint8Array;
  if (header.compression === EifCompression.ZLIB) raw = unzlibSync(payload);
  else if (header.compression === EifCompression.NONE) raw = payload;
  else throw new Error(`eif: unknown compression ${header.compression}`);
  if (raw.length !== header.rawSize || raw.length !== (header.width * header.height) / 2) {
    throw new Error('eif: bad uncompressed size');
  }
  if (crc32(raw) !== header.crc32) throw new Error('eif: CRC mismatch');
  if (frameEtag(raw) !== header.etag) throw new Error('eif: etag mismatch');
  return { header, raw };
}

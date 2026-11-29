import { describe, expect, it } from 'vitest';
import { crc32 } from './crc32.js';
import { decodeEif, encodeEif, frameEtag, parseEifHeader } from './eif.js';
import { IndexedFrame } from './frame.js';
import { codeOf } from './palette.js';

describe('crc32', () => {
  it('matches the known zlib value', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
  });
});

describe('packNative', () => {
  it('the left pixel goes to the high nibble', () => {
    const f = new IndexedFrame(4, 1, 'white');
    f.set(0, 0, codeOf('red'));
    f.set(1, 0, codeOf('blue'));
    f.set(3, 0, codeOf('black'));
    expect([...f.packNative()]).toEqual([0x35, 0x10]);
  });

  it('unpack returns the original image', () => {
    const f = new IndexedFrame(800, 480, 'white');
    for (let i = 0; i < 5000; i++) f.set((i * 37) % 800, (i * 11) % 480, codeOf('green'));
    const back = IndexedFrame.unpackNative(f.packNative(), 800, 480);
    expect(back.data).toEqual(f.data);
  });
});

describe('eif', () => {
  const frame = new IndexedFrame(800, 480, 'white');
  for (let y = 0; y < 100; y++) for (let x = 0; x < 800; x++) frame.set(x, y, codeOf('yellow'));
  const raw = frame.packNative();

  it('the header has 32 B and correct fields', () => {
    const { bytes, header } = encodeEif(raw, 800, 480);
    expect(new TextDecoder().decode(bytes.subarray(0, 4))).toBe('EIF1');
    const parsed = parseEifHeader(bytes);
    expect(parsed).toEqual(header);
    expect(parsed.rawSize).toBe(192000);
    expect(parsed.payloadSize).toBe(bytes.length - 32);
    expect(parsed.crc32).toBe(crc32(raw));
    expect(parsed.etag).toMatch(/^[0-9a-f]{16}$/);
  });

  it('roundtrip with zlib and without compression', () => {
    for (const compress of [true, false]) {
      const { bytes } = encodeEif(raw, 800, 480, compress);
      expect(decodeEif(bytes).raw).toEqual(raw);
    }
  });

  it('the etag is deterministic and depends only on the content', () => {
    expect(encodeEif(raw, 800, 480, true).header.etag).toBe(encodeEif(raw, 800, 480, false).header.etag);
    const other = raw.slice();
    other[1000] = 0x00;
    expect(frameEtag(other)).not.toBe(frameEtag(raw));
  });

  it('corrupted data is caught by CRC/etag', () => {
    const { bytes } = encodeEif(raw, 800, 480, false);
    bytes[32 + 500] ^= 0xff;
    expect(() => decodeEif(bytes)).toThrow(/CRC/);
  });

  it('a single-color frame compresses to a fraction', () => {
    const { header } = encodeEif(raw, 800, 480);
    expect(header.payloadSize).toBeLessThan(2000);
  });
});

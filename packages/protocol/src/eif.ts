/**
 * The `.eif` frame format (docs/PROTOCOL.md). Little-endian, 32 B header + payload.
 *
 *   0  char[4]  "EIF1"
 *   4  u16      width
 *   6  u16      height
 *   8  u8       format (1 = 4 bpp native codes, 2 px/byte, left pixel in the high nibble)
 *   9  u8       compression (0 = none, 1 = zlib)
 *  10  u16      reserved (0)
 *  12  u32      size of the uncompressed data
 *  16  u32      size of the payload
 *  20  u32      CRC32 of the uncompressed data
 *  24  u8[8]    etag = first 8 B of the SHA-256 of the uncompressed data
 *  32  …        payload
 */
export const EIF_MAGIC = 'EIF1';
export const EIF_HEADER_SIZE = 32;

export const EifFormat = {
  NATIVE_4BPP: 1,
} as const;

export const EifCompression = {
  NONE: 0,
  ZLIB: 1,
} as const;

export interface EifHeader {
  width: number;
  height: number;
  format: number;
  compression: number;
  rawSize: number;
  payloadSize: number;
  crc32: number;
  /** 16 hex characters */
  etag: string;
}

/** The etag is 8 B of SHA-256 as 16 lowercase hex characters. */
export const ETAG_PATTERN = /^[0-9a-f]{16}$/;

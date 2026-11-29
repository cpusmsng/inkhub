#include "eif.h"

#include <string.h>

namespace eif {

namespace {
uint16_t rd16(const uint8_t* p) { return (uint16_t)(p[0] | (p[1] << 8)); }
uint32_t rd32(const uint8_t* p) { return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24); }

uint32_t table[256];
bool tableReady = false;
void buildTable() {
  for (uint32_t n = 0; n < 256; n++) {
    uint32_t c = n;
    for (int k = 0; k < 8; k++) c = (c & 1) ? 0xEDB88320u ^ (c >> 1) : c >> 1;
    table[n] = c;
  }
  tableReady = true;
}
}  // namespace

const char* errorName(Error e) {
  switch (e) {
    case Error::None: return "ok";
    case Error::TooShort: return "too short";
    case Error::BadMagic: return "bad magic";
    case Error::BadFormat: return "unknown format";
    case Error::BadCompression: return "unknown compression";
    case Error::BadSize: return "bad size";
    case Error::BadCrc: return "CRC mismatch";
  }
  return "?";
}

Error parseHeader(const uint8_t* d, size_t len, uint16_t expectW, uint16_t expectH, Header* out) {
  if (len < HEADER_SIZE) return Error::TooShort;
  if (memcmp(d, "EIF1", 4) != 0) return Error::BadMagic;
  Header h;
  h.width = rd16(d + 4);
  h.height = rd16(d + 6);
  h.format = d[8];
  h.compression = d[9];
  h.rawSize = rd32(d + 12);
  h.payloadSize = rd32(d + 16);
  h.crc32 = rd32(d + 20);
  static const char* hex = "0123456789abcdef";
  for (int i = 0; i < 8; i++) {
    h.etag[i * 2] = hex[d[24 + i] >> 4];
    h.etag[i * 2 + 1] = hex[d[24 + i] & 0x0F];
  }
  h.etag[16] = '\0';
  if (h.format != FORMAT_NATIVE_4BPP) return Error::BadFormat;
  if (h.compression != COMPRESSION_NONE && h.compression != COMPRESSION_ZLIB) return Error::BadCompression;
  if (h.width != expectW || h.height != expectH) return Error::BadSize;
  if (h.rawSize != (uint32_t)expectW * expectH / 2) return Error::BadSize;
  if (len != HEADER_SIZE + h.payloadSize) return Error::BadSize;
  if (h.compression == COMPRESSION_NONE && h.payloadSize != h.rawSize) return Error::BadSize;
  if (out) *out = h;
  return Error::None;
}

uint32_t crc32(uint32_t crc, const uint8_t* data, size_t len) {
  if (!tableReady) buildTable();
  crc = ~crc;
  for (size_t i = 0; i < len; i++) crc = table[(crc ^ data[i]) & 0xFF] ^ (crc >> 8);
  return ~crc;
}

}  // namespace eif

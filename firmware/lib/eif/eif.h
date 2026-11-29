// .eif frame format (docs/PROTOCOL.md). Header and CRC parsing without Arduino.
#pragma once

#include <stddef.h>
#include <stdint.h>

namespace eif {

constexpr size_t HEADER_SIZE = 32;
constexpr uint8_t FORMAT_NATIVE_4BPP = 1;
constexpr uint8_t COMPRESSION_NONE = 0;
constexpr uint8_t COMPRESSION_ZLIB = 1;

struct Header {
  uint16_t width;
  uint16_t height;
  uint8_t format;
  uint8_t compression;
  uint32_t rawSize;
  uint32_t payloadSize;
  uint32_t crc32;
  char etag[17];  // 16 hex + '\0'
};

enum class Error { None, TooShort, BadMagic, BadFormat, BadCompression, BadSize, BadCrc };

const char* errorName(Error e);

/** Checks magic, format and sizes against the expected panel. */
Error parseHeader(const uint8_t* data, size_t len, uint16_t expectW, uint16_t expectH, Header* out);

/** CRC-32 (IEEE, same as zlib and the server). Incremental: crc = crc32(crc, ...), start with 0. */
uint32_t crc32(uint32_t crc, const uint8_t* data, size_t len);

}  // namespace eif

// Ogg Opus (RFC 7845, mono) into memory – pure logic without Arduino (tests: test/test_voice).
// Based on ogg_writer from the Pala Note project: packets never span pages, a page is ~1 s.
#pragma once

#include <stddef.h>
#include <stdint.h>

namespace oggopus {

/** Ogg CRC: polynomial 0x04C11DB7, not reflected, init 0, no final XOR. */
uint32_t crc(uint32_t crc, const uint8_t* data, size_t len);

/** Write target: a contiguous fixed-size buffer (in PSRAM on the device). */
class MemSink {
 public:
  MemSink(uint8_t* buf, size_t cap) : buf_(buf), cap_(cap) {}
  bool write(const uint8_t* data, size_t len);
  size_t size() const { return len_; }
  size_t capacity() const { return cap_; }
  bool overflow() const { return overflow_; }
  const uint8_t* data() const { return buf_; }

 private:
  uint8_t* buf_;
  size_t cap_;
  size_t len_ = 0;
  bool overflow_ = false;
};

class Writer {
 public:
  static constexpr uint16_t PRE_SKIP = 312;  // libopus at 48 kHz (opus_encoder_ctl LOOKAHEAD)
  static constexpr size_t MAX_PACKET = 1275;
  static constexpr uint32_t PACKETS_PER_PAGE = 50;  // 50 × 20 ms = 1 s

  /** Writes OpusHead and OpusTags. `inputRate` = original sample rate (informational). */
  bool begin(MemSink* sink, uint32_t serial, uint32_t inputRate, const char* vendor);
  /** `samples48k` = packet length at 48 kHz (20 ms = 960). */
  bool writePacket(const uint8_t* pkt, size_t len, uint32_t samples48k);
  /** Last page with the EOS flag. */
  bool finish();
  uint64_t granule() const { return granule_; }
  /** Audio length in ms (granule minus pre-skip). */
  uint32_t durationMs() const;
  bool failed() const { return failed_; }

 private:
  bool flush(uint8_t flags);
  MemSink* sink_ = nullptr;
  uint32_t serial_ = 0, seq_ = 0, packets_ = 0;
  uint64_t granule_ = 0;
  uint8_t lacing_[255];
  size_t nseg_ = 0;
  uint8_t body_[8192];
  size_t bodyLen_ = 0;
  bool failed_ = false;
};

/** Check result (tests, debugging): number of valid pages with CRC, last granule, EOS. */
struct Scan {
  uint32_t pages = 0;
  uint64_t granule = 0;
  bool eos = false;
  bool ok = false;  // the whole buffer is complete pages with a valid CRC
};
Scan scan(const uint8_t* data, size_t len);

}  // namespace oggopus

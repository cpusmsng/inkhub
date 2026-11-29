#include "ogg_opus.h"

#include <string.h>

namespace oggopus {

namespace {
uint32_t table[256];
bool tableReady = false;

void put32(uint8_t* p, uint32_t v) {
  p[0] = (uint8_t)v;
  p[1] = (uint8_t)(v >> 8);
  p[2] = (uint8_t)(v >> 16);
  p[3] = (uint8_t)(v >> 24);
}

uint32_t get32(const uint8_t* p) {
  return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

bool writePage(MemSink* sink, uint8_t flags, uint64_t granule, uint32_t serial, uint32_t seq, const uint8_t* lacing, size_t nseg,
               const uint8_t* body, size_t bodyLen) {
  uint8_t h[27];
  memcpy(h, "OggS", 4);
  h[4] = 0;  // version
  h[5] = flags;
  put32(h + 6, (uint32_t)granule);
  put32(h + 10, (uint32_t)(granule >> 32));
  put32(h + 14, serial);
  put32(h + 18, seq);
  put32(h + 22, 0);
  h[26] = (uint8_t)nseg;
  uint32_t c = crc(0, h, 27);
  c = crc(c, lacing, nseg);
  c = crc(c, body, bodyLen);
  put32(h + 22, c);
  return sink->write(h, 27) && sink->write(lacing, nseg) && sink->write(body, bodyLen);
}
}  // namespace

uint32_t crc(uint32_t c, const uint8_t* d, size_t n) {
  if (!tableReady) {
    for (uint32_t i = 0; i < 256; i++) {
      uint32_t r = i << 24;
      for (int k = 0; k < 8; k++) r = (r & 0x80000000u) ? (r << 1) ^ 0x04C11DB7u : (r << 1);
      table[i] = r;
    }
    tableReady = true;
  }
  while (n--) c = (c << 8) ^ table[((c >> 24) ^ *d++) & 0xFF];
  return c;
}

bool MemSink::write(const uint8_t* data, size_t len) {
  if (overflow_ || len > cap_ - len_) {
    overflow_ = true;
    return false;
  }
  if (len) memcpy(buf_ + len_, data, len);
  len_ += len;
  return true;
}

bool Writer::begin(MemSink* sink, uint32_t serial, uint32_t inputRate, const char* vendor) {
  sink_ = sink;
  serial_ = serial;
  seq_ = packets_ = 0;
  granule_ = 0;
  nseg_ = bodyLen_ = 0;
  failed_ = false;

  uint8_t head[19];
  memcpy(head, "OpusHead", 8);
  head[8] = 1;  // version
  head[9] = 1;  // channels
  head[10] = PRE_SKIP & 0xFF;
  head[11] = PRE_SKIP >> 8;
  put32(head + 12, inputRate);
  head[16] = head[17] = 0;  // output gain
  head[18] = 0;             // mapping family
  uint8_t lac = sizeof(head);
  if (!writePage(sink_, 0x02, 0, serial_, seq_++, &lac, 1, head, sizeof(head))) return !(failed_ = true);

  size_t vlen = vendor ? strlen(vendor) : 0;
  if (vlen > 64) vlen = 64;
  uint8_t tags[8 + 4 + 64 + 4];
  memcpy(tags, "OpusTags", 8);
  put32(tags + 8, (uint32_t)vlen);
  if (vlen) memcpy(tags + 12, vendor, vlen);
  put32(tags + 12 + vlen, 0);  // no comments
  uint8_t lac2 = (uint8_t)(16 + vlen);
  if (!writePage(sink_, 0x00, 0, serial_, seq_++, &lac2, 1, tags, 16 + vlen)) return !(failed_ = true);
  return true;
}

bool Writer::writePacket(const uint8_t* pkt, size_t len, uint32_t samples48k) {
  if (failed_ || !sink_ || len == 0 || len > MAX_PACKET) return false;
  size_t segs = len / 255 + 1;
  if (nseg_ + segs > sizeof(lacing_) || bodyLen_ + len > sizeof(body_)) {
    if (!flush(0x00)) return false;
  }
  size_t rem = len;
  while (rem >= 255) {
    lacing_[nseg_++] = 255;
    rem -= 255;
  }
  lacing_[nseg_++] = (uint8_t)rem;
  memcpy(body_ + bodyLen_, pkt, len);
  bodyLen_ += len;
  granule_ += samples48k;
  if (++packets_ >= PACKETS_PER_PAGE) return flush(0x00);
  return true;
}

bool Writer::flush(uint8_t flags) {
  if (failed_) return false;
  if (nseg_ == 0 && !(flags & 0x04)) return true;
  bool ok = writePage(sink_, flags, granule_, serial_, seq_++, lacing_, nseg_, body_, bodyLen_);
  nseg_ = bodyLen_ = 0;
  packets_ = 0;
  if (!ok) failed_ = true;
  return ok;
}

bool Writer::finish() { return flush(0x04); }

uint32_t Writer::durationMs() const {
  if (granule_ <= PRE_SKIP) return 0;
  return (uint32_t)((granule_ - PRE_SKIP) / 48);
}

Scan scan(const uint8_t* d, size_t len) {
  Scan r;
  size_t off = 0;
  while (off < len) {
    if (len - off < 27 || memcmp(d + off, "OggS", 4) != 0 || d[off + 4] != 0) return r;
    uint8_t nseg = d[off + 26];
    if (len - off < 27u + nseg) return r;
    size_t body = 0;
    for (int i = 0; i < nseg; i++) body += d[off + 27 + i];
    size_t total = 27 + nseg + body;
    if (len - off < total) return r;
    uint8_t h[27];
    memcpy(h, d + off, 27);
    uint32_t want = get32(h + 22);
    put32(h + 22, 0);
    uint32_t c = crc(0, h, 27);
    c = crc(c, d + off + 27, total - 27);
    if (c != want) return r;
    r.pages++;
    r.granule = (uint64_t)get32(h + 6) | ((uint64_t)get32(h + 10) << 32);
    r.eos = (h[5] & 0x04) != 0;
    off += total;
  }
  r.ok = r.pages > 0;
  return r;
}

}  // namespace oggopus

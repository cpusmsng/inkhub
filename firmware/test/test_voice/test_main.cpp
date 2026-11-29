// Native voice note tests (Ogg Opus writing, signal conditioning, recording rules):
// python -m platformio test -e native -f test_voice  (needs gcc/g++ in PATH)
#include <math.h>
#include <string.h>
#include <unity.h>

#include "ogg_opus.h"
#include "voice_logic.h"

using namespace voicelogic;

static uint8_t out[64 * 1024];

void test_ogg_crc_known_value() {
  // Ogg CRC of an empty page (value from libogg for these bytes)
  const uint8_t zero[4] = {0, 0, 0, 0};
  TEST_ASSERT_EQUAL_HEX32(0, oggopus::crc(0, zero, 4));
  const uint8_t one[1] = {1};
  TEST_ASSERT_EQUAL_HEX32(0x04C11DB7u, oggopus::crc(0, one, 1));
}

void test_ogg_headers_and_pages() {
  oggopus::MemSink sink(out, sizeof(out));
  oggopus::Writer w;
  TEST_ASSERT_TRUE(w.begin(&sink, 0xABCD, 16000, "eink"));
  // OpusHead at the start of the first page, BOS flag
  TEST_ASSERT_EQUAL_MEMORY("OggS", out, 4);
  TEST_ASSERT_EQUAL_UINT8(0x02, out[5]);
  TEST_ASSERT_EQUAL_MEMORY("OpusHead", out + 28, 8);
  TEST_ASSERT_EQUAL_UINT8(1, out[28 + 9]);                       // mono
  TEST_ASSERT_EQUAL_UINT16(312, out[28 + 10] | (out[28 + 11] << 8));  // pre-skip
  TEST_ASSERT_EQUAL_MEMORY("OpusTags", out + 47 + 28, 8);

  uint8_t pkt[260];
  for (int i = 0; i < 260; i++) pkt[i] = (uint8_t)i;
  // 2.5 s: 125 packets of 20 ms; a 260 B packet needs 2 segments (255 + 5)
  for (int i = 0; i < 125; i++) TEST_ASSERT_TRUE(w.writePacket(pkt, i % 2 ? 260 : 40, 960));
  TEST_ASSERT_TRUE(w.finish());
  TEST_ASSERT_EQUAL_UINT32(2493, w.durationMs());  // (120000 - 312 pre-skip) / 48
  oggopus::Scan s = oggopus::scan(out, sink.size());
  TEST_ASSERT_TRUE(s.ok);
  TEST_ASSERT_TRUE(s.eos);
  TEST_ASSERT_EQUAL_UINT32(2 + 3, s.pages);  // headers + 50 + 50 + 25 packets
  TEST_ASSERT_EQUAL_UINT64(125ull * 960, s.granule);

  // a corrupted byte = invalid CRC
  out[sink.size() - 3] ^= 0xFF;
  TEST_ASSERT_FALSE(oggopus::scan(out, sink.size()).ok);
}

void test_ogg_big_packets_split_pages() {
  oggopus::MemSink sink(out, sizeof(out));
  oggopus::Writer w;
  TEST_ASSERT_TRUE(w.begin(&sink, 1, 16000, "eink"));
  static uint8_t big[1275];
  memset(big, 0x5A, sizeof(big));
  // 1275 B × 10 > 8 kB of page body: the page must be closed earlier
  for (int i = 0; i < 10; i++) TEST_ASSERT_TRUE(w.writePacket(big, sizeof(big), 960));
  TEST_ASSERT_FALSE(w.writePacket(big, 1276, 960));  // above the Opus packet limit
  TEST_ASSERT_TRUE(w.finish());
  oggopus::Scan s = oggopus::scan(out, sink.size());
  TEST_ASSERT_TRUE(s.ok);
  TEST_ASSERT_EQUAL_UINT32(4, s.pages);
  TEST_ASSERT_EQUAL_UINT64(10ull * 960, s.granule);
}

void test_ogg_sink_overflow_fails_cleanly() {
  static uint8_t small[200];
  oggopus::MemSink sink(small, sizeof(small));
  oggopus::Writer w;
  TEST_ASSERT_TRUE(w.begin(&sink, 1, 16000, "eink"));
  uint8_t pkt[100] = {0};
  w.writePacket(pkt, sizeof(pkt), 960);
  TEST_ASSERT_FALSE(w.finish());
  TEST_ASSERT_TRUE(sink.overflow());
  TEST_ASSERT_TRUE(w.failed());
  TEST_ASSERT_FALSE(w.writePacket(pkt, sizeof(pkt), 960));
}

void test_conditioner_removes_dc_and_boosts_quiet_voice() {
  Conditioner c;
  c.reset();
  int16_t frame[FRAME_SAMPLES];
  // DC 2000 + a quiet 1 kHz tone with amplitude 1000
  float lastPeak = 0;
  double lastMean = 0;
  for (int f = 0; f < 100; f++) {
    for (uint32_t i = 0; i < FRAME_SAMPLES; i++) {
      uint32_t n = f * FRAME_SAMPLES + i;
      frame[i] = (int16_t)(2000 + 1000 * sinf(2 * 3.14159265f * 1000 * n / SAMPLE_RATE));
    }
    c.process(frame, FRAME_SAMPLES);
    float peak = 0;
    double mean = 0;
    for (uint32_t i = 0; i < FRAME_SAMPLES; i++) {
      float a = fabsf((float)frame[i]);
      if (a > peak) peak = a;
      mean += frame[i];
    }
    lastPeak = peak;
    lastMean = mean / FRAME_SAMPLES;
  }
  TEST_ASSERT_TRUE(fabs(lastMean) < 200);                    // DC gone
  TEST_ASSERT_TRUE(lastPeak > 12000 && lastPeak <= 17000);   // amplified towards the target
  TEST_ASSERT_TRUE(c.gain() > 10 && c.gain() <= Conditioner::MAX_GAIN);
}

void test_conditioner_never_clips_loud_input() {
  Conditioner c;
  c.reset();
  int16_t frame[FRAME_SAMPLES];
  for (uint32_t i = 0; i < FRAME_SAMPLES; i++) frame[i] = (int16_t)(20000 * sinf(2 * 3.14159265f * 440 * i / SAMPLE_RATE));
  c.process(frame, FRAME_SAMPLES);
  int clipped = 0;
  for (uint32_t i = 0; i < FRAME_SAMPLES; i++)
    if (frame[i] >= 32767 || frame[i] <= -32768) clipped++;
  TEST_ASSERT_EQUAL_INT(0, clipped);
  TEST_ASSERT_TRUE(c.gain() < 1.1f);
}

void test_conditioner_does_not_pump_silence() {
  Conditioner c;
  c.reset();
  int16_t frame[FRAME_SAMPLES];
  for (int f = 0; f < 200; f++) {
    for (uint32_t i = 0; i < FRAME_SAMPLES; i++) frame[i] = (int16_t)((i * 7919 + f) % 61) - 30;  // noise ±30
    c.process(frame, FRAME_SAMPLES);
  }
  TEST_ASSERT_TRUE(c.gain() <= Conditioner::START_GAIN + 0.01f);
}

void test_release_detector_ignores_bounce() {
  ReleaseDetector r;
  uint32_t t = 0;
  TEST_ASSERT_FALSE(r.update(true, t));
  TEST_ASSERT_FALSE(r.update(false, t += 10));  // bounce
  TEST_ASSERT_FALSE(r.update(true, t += 10));
  TEST_ASSERT_FALSE(r.update(false, t += 10));
  TEST_ASSERT_FALSE(r.update(false, t += 40));
  TEST_ASSERT_TRUE(r.update(false, t += 10));
}

void test_stop_rules() {
  TEST_ASSERT(shouldStop(false, 1000, 100000, 4096) == Stop::None);
  TEST_ASSERT(shouldStop(true, 1000, 100000, 4096) == Stop::Released);
  TEST_ASSERT(shouldStop(false, MAX_MS, 100000, 4096) == Stop::MaxLength);
  TEST_ASSERT(shouldStop(false, 1000, 4096, 4096) == Stop::BufferFull);
  TEST_ASSERT_FALSE(longEnough(499));
  TEST_ASSERT_TRUE(longEnough(500));
  TEST_ASSERT_EQUAL_UINT32(60000, samplesToMs(960000));
  TEST_ASSERT_EQUAL_UINT32(20, samplesToMs(FRAME_SAMPLES));
}

void setUp() {}
void tearDown() {}

int main() {
  UNITY_BEGIN();
  RUN_TEST(test_ogg_crc_known_value);
  RUN_TEST(test_ogg_headers_and_pages);
  RUN_TEST(test_ogg_big_packets_split_pages);
  RUN_TEST(test_ogg_sink_overflow_fails_cleanly);
  RUN_TEST(test_conditioner_removes_dc_and_boosts_quiet_voice);
  RUN_TEST(test_conditioner_never_clips_loud_input);
  RUN_TEST(test_conditioner_does_not_pump_silence);
  RUN_TEST(test_release_detector_ignores_bounce);
  RUN_TEST(test_stop_rules);
  return UNITY_END();
}

// Voice note: PDM microphone signal conditioning and recording rules – pure logic
// without Arduino (tests: test/test_voice).
#pragma once

#include <stddef.h>
#include <stdint.h>

namespace voicelogic {

constexpr uint32_t SAMPLE_RATE = 16000;
constexpr uint32_t FRAME_SAMPLES = 320;  // 20 ms, Opus frame
constexpr uint32_t MIN_MS = 500;         // shorter = by mistake, discard
constexpr uint32_t MAX_MS = 60000;       // then beep and stop
constexpr uint32_t RELEASE_MS = 50;      // a release must last at least this long (contact bounce)

/**
 * DC removal (the PDM filter has an offset) and automatic gain (AGC): a frame is amplified
 * so that its peak is around TARGET_PEAK. When the volume rises the gain drops right away
 * (no clipping), when it gets quieter it rises slowly and, above noise, only up to MAX_GAIN.
 */
class Conditioner {
 public:
  static constexpr float MIN_GAIN = 1.0f;
  static constexpr float MAX_GAIN = 16.0f;  // +24 dB
  static constexpr float START_GAIN = 4.0f;
  static constexpr float TARGET_PEAK = 16000.0f;  // ~ -6 dBFS
  static constexpr float NOISE_PEAK = 300.0f;     // below this is silence: the gain does not rise
  static constexpr float RISE = 0.05f;            // share of the difference per frame (~0.4 s)

  void reset();
  /** Processes the frame in place. */
  void process(int16_t* s, size_t n);
  float gain() const { return gain_; }

 private:
  float x1_ = 0.0f, y1_ = 0.0f;
  float gain_ = START_GAIN;
};

/** Button release: valid only once the button has been up for at least RELEASE_MS. */
class ReleaseDetector {
 public:
  /** Returns true when the button is surely released. */
  bool update(bool pressed, uint32_t nowMs);

 private:
  bool up_ = false;
  uint32_t upSince_ = 0;
};

enum class Stop : uint8_t { None, Released, MaxLength, BufferFull };

/**
 * When to stop recording: button released, 60 s of audio or a full buffer (PCM or Ogg,
 * `freeBytes` = free space in the target buffer, `reserve` = reserve for the last pages).
 */
Stop shouldStop(bool released, uint32_t recordedMs, size_t freeBytes, size_t reserve);

/** Recording length (ms) from the number of samples at 16 kHz. */
inline uint32_t samplesToMs(uint32_t samples) { return (uint32_t)((uint64_t)samples * 1000 / SAMPLE_RATE); }

inline bool longEnough(uint32_t ms) { return ms >= MIN_MS; }

}  // namespace voicelogic

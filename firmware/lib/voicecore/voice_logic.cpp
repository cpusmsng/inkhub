#include "voice_logic.h"

namespace voicelogic {

void Conditioner::reset() {
  x1_ = y1_ = 0.0f;
  gain_ = START_GAIN;
}

void Conditioner::process(int16_t* s, size_t n) {
  // 1. DC blocker: y[n] = x[n] - x[n-1] + a·y[n-1] (pole 0.995 ≈ 13 Hz at 16 kHz)
  constexpr float A = 0.995f;
  float peak = 0.0f;
  float buf[FRAME_SAMPLES];
  size_t done = 0;
  while (done < n) {
    size_t m = n - done < FRAME_SAMPLES ? n - done : FRAME_SAMPLES;
    for (size_t i = 0; i < m; i++) {
      float x = (float)s[done + i];
      float y = x - x1_ + A * y1_;
      x1_ = x;
      y1_ = y;
      buf[i] = y;
      float a = y < 0 ? -y : y;
      if (a > peak) peak = a;
    }
    // 2. AGC: target gain for this frame
    if (peak > 1.0f) {
      float want = TARGET_PEAK / peak;
      if (want > MAX_GAIN) want = MAX_GAIN;
      if (want < MIN_GAIN) want = MIN_GAIN;
      if (want < gain_) {
        gain_ = want;  // louder: right away, so it does not clip
      } else if (peak > NOISE_PEAK) {
        gain_ += (want - gain_) * RISE;  // quieter: slowly, and not because of noise
      }
    }
    for (size_t i = 0; i < m; i++) {
      float v = buf[i] * gain_;
      if (v > 32767.0f) v = 32767.0f;
      if (v < -32768.0f) v = -32768.0f;
      s[done + i] = (int16_t)(v < 0 ? v - 0.5f : v + 0.5f);
    }
    done += m;
    peak = 0.0f;
  }
}

bool ReleaseDetector::update(bool pressed, uint32_t now) {
  if (pressed) {
    up_ = false;
    return false;
  }
  if (!up_) {
    up_ = true;
    upSince_ = now;
  }
  return now - upSince_ >= RELEASE_MS;
}

Stop shouldStop(bool released, uint32_t recordedMs, size_t freeBytes, size_t reserve) {
  if (released) return Stop::Released;
  if (recordedMs >= MAX_MS) return Stop::MaxLength;
  if (freeBytes <= reserve) return Stop::BufferFull;
  return Stop::None;
}

}  // namespace voicelogic

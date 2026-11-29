// Voice note (push-to-talk): PDM microphone → 16 kHz mono → Opus → Ogg in PSRAM.
// Hardware-free logic (Ogg, AGC, rules) is in lib/voicecore, tests in test/test_voice.
#pragma once

#include <Arduino.h>

namespace voice {

/** Finished recording (Ogg Opus) in PSRAM; release with freeClip. */
struct Clip {
  uint8_t* data = nullptr;
  size_t len = 0;
  uint32_t durationMs = 0;
};

enum class Result : uint8_t { Ok, TooShort, Error };

/**
 * Records while button `pin` is held (at most 60 s). Beeps at the start, the LED is on
 * while recording, beeps twice at the end (a long beep at 60 s). The microphone is powered
 * only while recording; I2S is released at the end. The panel is not redrawn.
 */
Result recordWhileHeld(int pin, Clip& out);

void freeClip(Clip& c);

/** Just in case before deep sleep: microphone off, I2S released (idempotent). */
void shutdown();

/** Error beeps (the recording could not be saved or sent). */
void errorBeep();

}  // namespace voice

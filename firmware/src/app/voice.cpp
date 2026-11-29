#include "voice.h"

#include <ESP_I2S.h>
#include <esp_heap_caps.h>
#include <opus.h>

#include "board_pins.h"
#include "hw.h"
#include "log.h"
#include "ogg_opus.h"
#include "version.h"
#include "voice_logic.h"

// Two tasks: capture (I2S → PCM in PSRAM, high priority, short batches) and encoding
// (PCM → AGC → Opus → Ogg). Between them a PCM buffer for the whole 62 s, so a slower encoding
// frame loses nothing – the encoder just catches up after the button is released.

namespace voice {

namespace {
using namespace voicelogic;

constexpr uint32_t SETTLE_FRAMES = 5;                           // drop 100 ms after the microphone powers on
constexpr size_t PCM_CAP = SAMPLE_RATE * (MAX_MS / 1000 + 2);  // samples (~2 MB)
constexpr size_t OGG_CAP = 512 * 1024;                          // 60 s at 24 kb/s ≈ 180 kB
constexpr size_t RESERVE = 16 * 1024;
constexpr int OPUS_BITRATE = 24000;
constexpr int OPUS_COMPLEXITY = 5;  // as in Pala Note (benchmark on ESP32-S3)
constexpr size_t MAX_PACKET = 400;
constexpr uint32_t ENCODE_WAIT_MS = 90000;

I2SClass i2s;
bool i2sOn = false;
int16_t* pcm = nullptr;
oggopus::Writer writer;  // 8 kB page, off the stack

volatile uint32_t captured = 0;  // samples in pcm
volatile uint32_t encoded = 0;
volatile bool capturing = false;
volatile bool capDone = true;
volatile bool encDone = true;
volatile bool encOk = true;
volatile bool encAbort = false;
volatile uint32_t i2sErrors = 0;

void captureTask(void*) {
  int16_t buf[FRAME_SAMPLES];
  uint32_t skip = SETTLE_FRAMES;
  while (capturing) {
    size_t got = i2s.readBytes((char*)buf, sizeof(buf));
    if (got != sizeof(buf)) {
      i2sErrors = i2sErrors + 1;
      continue;
    }
    if (skip) {
      skip--;
      continue;
    }
    uint32_t c = captured;
    if (c + FRAME_SAMPLES > PCM_CAP) continue;  // full, the main loop stops
    memcpy(pcm + c, buf, sizeof(buf));
    captured = c + FRAME_SAMPLES;
  }
  capDone = true;
  vTaskDelete(nullptr);
}

void encodeTask(void*) {
  int err = 0;
  OpusEncoder* enc = opus_encoder_create(SAMPLE_RATE, 1, OPUS_APPLICATION_VOIP, &err);
  if (!enc || err != OPUS_OK) {
    encOk = false;
    encDone = true;
    vTaskDelete(nullptr);
    return;
  }
  opus_encoder_ctl(enc, OPUS_SET_BITRATE(OPUS_BITRATE));
  opus_encoder_ctl(enc, OPUS_SET_VBR(1));
  opus_encoder_ctl(enc, OPUS_SET_COMPLEXITY(OPUS_COMPLEXITY));
  opus_encoder_ctl(enc, OPUS_SET_SIGNAL(OPUS_SIGNAL_VOICE));
  opus_encoder_ctl(enc, OPUS_SET_BANDWIDTH(OPUS_BANDWIDTH_WIDEBAND));
  Conditioner cond;
  cond.reset();
  int16_t frame[FRAME_SAMPLES];
  uint8_t pkt[MAX_PACKET];
  uint32_t n = 0;
  while (!encAbort) {
    bool fin = capDone;  // flag first, then the count: after capture ends the count is final
    uint32_t avail = captured;
    if (encoded + FRAME_SAMPLES <= avail) {
      memcpy(frame, pcm + encoded, sizeof(frame));
      cond.process(frame, FRAME_SAMPLES);
      int len = opus_encode(enc, frame, FRAME_SAMPLES, pkt, sizeof(pkt));
      if (len <= 0 || !writer.writePacket(pkt, (size_t)len, 960)) {
        encOk = false;
        break;
      }
      encoded = encoded + FRAME_SAMPLES;
      if (++n % 10 == 0) vTaskDelay(1);  // let IDLE run too (watchdog) while catching up
    } else if (fin) {
      break;
    } else {
      vTaskDelay(pdMS_TO_TICKS(5));
    }
  }
  opus_encoder_destroy(enc);
  encDone = true;
  vTaskDelete(nullptr);
}

void endBeep(Stop why) {
  if (why == Stop::MaxLength || why == Stop::BufferFull) {
    hw::beep(400, 1500);  // 60 s limit
    delay(100);
  }
  hw::beep(70, 2600);
  delay(70);
  hw::beep(70, 2600);
}
}  // namespace

void shutdown() {
  if (i2sOn) {
    i2s.end();
    i2sOn = false;
  }
  digitalWrite(pins::MIC_PWR, LOW);
}

void freeClip(Clip& c) {
  if (c.data) heap_caps_free(c.data);
  c = Clip{};
}

void errorBeep() {
  for (int i = 0; i < 3; i++) {
    hw::beep(150, 700);
    delay(100);
  }
}

Result recordWhileHeld(int pin, Clip& out) {
  out = Clip{};
  pcm = (int16_t*)heap_caps_malloc(PCM_CAP * sizeof(int16_t), MALLOC_CAP_SPIRAM);
  uint8_t* ogg = (uint8_t*)heap_caps_malloc(OGG_CAP, MALLOC_CAP_SPIRAM);
  auto cleanup = [&]() {
    if (pcm) heap_caps_free(pcm);
    pcm = nullptr;
    if (ogg) heap_caps_free(ogg);
    ogg = nullptr;
  };
  if (!pcm || !ogg) {
    LOGE("voice", "not enough PSRAM for the recording");
    cleanup();
    errorBeep();
    return Result::Error;
  }
  oggopus::MemSink sink(ogg, OGG_CAP);
  if (!writer.begin(&sink, esp_random(), SAMPLE_RATE, FW_USER_AGENT)) {
    cleanup();
    return Result::Error;
  }

  // microphone: powered only now (otherwise keep LOW, docs/HARDWARE.md)
  digitalWrite(pins::MIC_PWR, HIGH);
  i2s.setPinsPdmRx(pins::MIC_CLK, pins::MIC_DATA);
  if (!i2s.begin(I2S_MODE_PDM_RX, SAMPLE_RATE, I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_MONO)) {
    LOGE("voice", "I2S PDM did not start");
    shutdown();
    cleanup();
    errorBeep();
    return Result::Error;
  }
  i2sOn = true;
  i2s.setTimeout(200);

  hw::beep(120, 2000);  // start; before capture so the beep is not in the recording
  hw::led(true);
  captured = encoded = 0;
  i2sErrors = 0;
  capturing = true;
  capDone = encDone = false;
  encOk = true;
  encAbort = false;
  TaskHandle_t capT = nullptr, encT = nullptr;
  xTaskCreatePinnedToCore(captureTask, "mic", 4096, nullptr, 12, &capT, 0);
  // libopus needs a large stack (Pala Note: 32 kB)
  xTaskCreatePinnedToCore(encodeTask, "opus", 32768, nullptr, 3, &encT, 1);
  if (!capT || !encT) {
    LOGE("voice", "recording tasks did not start");
    encOk = false;
    capturing = false;
    encAbort = true;
    if (!capT) capDone = true;
    if (!encT) encDone = true;
  }

  ReleaseDetector rel;
  Stop why = Stop::None;
  uint32_t t0 = millis();
  while (capT && encT) {
    bool released = rel.update(hw::keyDown(pin), millis());
    uint32_t c = captured;
    size_t freePcm = (PCM_CAP - c) * sizeof(int16_t);
    size_t freeOgg = OGG_CAP - sink.size();
    why = shouldStop(released, samplesToMs(c), freePcm < freeOgg ? freePcm : freeOgg, RESERVE);
    if (why != Stop::None || !encOk) break;
    // the microphone gives no data (wrong pins, no power): do not block forever
    if (millis() - t0 > 2000 && c == 0) {
      LOGE("voice", "microphone gives no data (I2S errors %lu)", (unsigned long)i2sErrors);
      encOk = false;
      break;
    }
    delay(10);
  }
  capturing = false;
  while (!capDone) delay(2);
  shutdown();
  hw::led(false);

  uint32_t recMs = samplesToMs(captured);
  bool tooShort = encOk && !longEnough(recMs);
  if (encOk && !tooShort) endBeep(why);
  else if (tooShort) hw::beep(200, 600);  // cancelled: low tone

  uint32_t w0 = millis();
  while (!encDone && millis() - w0 < ENCODE_WAIT_MS) delay(10);
  if (!encDone) {
    LOGE("voice", "encoding too slow, aborting");
    encAbort = true;
    while (!encDone) delay(10);
    encOk = false;
  }
  LOGI("voice", "recorded %lu ms, encoding finished %lu ms after release, I2S errors %lu", (unsigned long)recMs,
       (unsigned long)(millis() - w0), (unsigned long)i2sErrors);
  heap_caps_free(pcm);
  pcm = nullptr;

  if (!encOk || !writer.finish()) {
    LOGE("voice", "encoding failed (ogg %u B)", (unsigned)sink.size());
    heap_caps_free(ogg);
    errorBeep();
    return Result::Error;
  }
  if (tooShort) {
    heap_caps_free(ogg);
    LOGI("voice", "too short (%lu ms), discarding", (unsigned long)recMs);
    return Result::TooShort;
  }
  out.data = ogg;
  out.len = sink.size();
  out.durationMs = writer.durationMs();
  LOGI("voice", "recording %lu ms, %u B Ogg Opus", (unsigned long)out.durationMs, (unsigned)out.len);
  return Result::Ok;
}

}  // namespace voice

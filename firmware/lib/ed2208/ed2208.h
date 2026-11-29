// Minimal driver for the GDEP073E01 panel (ED2208 controller, Spectra 6, 800x480).
//
// The panel gets a finished buffer in the native format: 4 bits per pixel, 2 px per byte,
// left pixel in the high nibble, row by row, 400 B per row. The driver recomputes
// nothing (no colors, rotation, dithering) — the server does that.
// Sequences are from Seeed_GFX (TFT_Drivers/ED2208_*.h), see docs/HARDWARE.md.
#pragma once

#include <Arduino.h>
#include <SPI.h>

namespace epd {

constexpr int WIDTH = 800;
constexpr int HEIGHT = 480;
constexpr size_t FRAME_BYTES = WIDTH * HEIGHT / 2;  // 192000

// native controller color codes
enum Color : uint8_t {
  BLACK = 0x0,
  WHITE = 0x1,
  YELLOW = 0x2,
  RED = 0x3,
  BLUE = 0x5,
  GREEN = 0x6,
};

enum class InitVariant : uint8_t {
  SeeedFull,  // ED2208_Init.h (Seeed_GFX tft.init)
  Short,      // EPD_INIT() macro from Seeed_GFX, ~ GxEPD2
};

struct Timing {
  uint32_t powerOnMs = 0;
  uint32_t transferMs = 0;
  uint32_t refreshMs = 0;
  uint32_t powerOffMs = 0;
};

class Panel {
 public:
  void begin(uint32_t spiHz = 10000000);
  // HW reset + init + power on. false = BUSY timeout.
  bool init(InitVariant variant);
  // 0x10 + the whole buffer (FRAME_BYTES)
  void writeFrame(const uint8_t* buf);
  // 0x10 + the whole panel in one color (no buffer), e.g. whitening against ghosting
  void writeFill(Color c);
  // 0x12: full refresh, waits for BUSY. false = timeout.
  bool refresh();
  void powerOff();
  // 0x07 0xA5; only a HW reset (init) wakes the panel from deep sleep
  void deepSleep();

  const Timing& timing() const { return timing_; }

 private:
  void command(uint8_t c);
  void data(uint8_t d);
  void data(const uint8_t* d, size_t n);
  bool waitIdle(uint32_t timeoutMs, uint32_t* elapsedMs);

  SPIClass spi_{FSPI};
  SPISettings settings_;
  Timing timing_;
};

}  // namespace epd

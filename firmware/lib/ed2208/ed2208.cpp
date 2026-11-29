#include "ed2208.h"

#include "board_pins.h"

namespace epd {

namespace {
// BUSY timeouts: refresh takes 15–22 s, longer at low temperature
constexpr uint32_t BUSY_SHORT_MS = 5000;
constexpr uint32_t BUSY_REFRESH_MS = 60000;
}  // namespace

void Panel::begin(uint32_t spiHz) {
  settings_ = SPISettings(spiHz, MSBFIRST, SPI_MODE0);
  pinMode(pins::EPD_CS, OUTPUT);
  pinMode(pins::EPD_DC, OUTPUT);
  pinMode(pins::EPD_RST, OUTPUT);
  pinMode(pins::EPD_BUSY, INPUT);
  digitalWrite(pins::EPD_CS, HIGH);
  digitalWrite(pins::EPD_RST, HIGH);
  spi_.begin(pins::EPD_SCK, -1, pins::EPD_MOSI, -1);
}

void Panel::command(uint8_t c) {
  spi_.beginTransaction(settings_);
  digitalWrite(pins::EPD_DC, LOW);
  digitalWrite(pins::EPD_CS, LOW);
  spi_.transfer(c);
  digitalWrite(pins::EPD_CS, HIGH);
  spi_.endTransaction();
}

void Panel::data(uint8_t d) {
  spi_.beginTransaction(settings_);
  digitalWrite(pins::EPD_DC, HIGH);
  digitalWrite(pins::EPD_CS, LOW);
  spi_.transfer(d);
  digitalWrite(pins::EPD_CS, HIGH);
  spi_.endTransaction();
}

void Panel::data(const uint8_t* d, size_t n) {
  spi_.beginTransaction(settings_);
  digitalWrite(pins::EPD_DC, HIGH);
  digitalWrite(pins::EPD_CS, LOW);
  // writeBytes does not modify the source buffer (unlike transfer(buf, n))
  constexpr size_t CHUNK = 4096;
  for (size_t off = 0; off < n; off += CHUNK) {
    size_t len = (n - off) < CHUNK ? (n - off) : CHUNK;
    spi_.writeBytes(d + off, len);
  }
  digitalWrite(pins::EPD_CS, HIGH);
  spi_.endTransaction();
}

bool Panel::waitIdle(uint32_t timeoutMs, uint32_t* elapsedMs) {
  uint32_t start = millis();
  // BUSY is active LOW
  while (digitalRead(pins::EPD_BUSY) == LOW) {
    if (millis() - start > timeoutMs) {
      if (elapsedMs) *elapsedMs = millis() - start;
      return false;
    }
    delay(5);
  }
  if (elapsedMs) *elapsedMs = millis() - start;
  return true;
}

bool Panel::init(InitVariant variant) {
  digitalWrite(pins::EPD_RST, LOW);
  delay(20);
  digitalWrite(pins::EPD_RST, HIGH);
  delay(10);

  auto seq = [this](uint8_t c, std::initializer_list<uint8_t> d) {
    command(c);
    for (uint8_t b : d) data(b);
  };

  seq(0xAA, {0x49, 0x55, 0x20, 0x08, 0x09, 0x18});  // CMDH
  if (variant == InitVariant::SeeedFull) {
    seq(0x01, {0x3F, 0x00, 0x32, 0x2A, 0x0E, 0x2A});  // PWRR
  } else {
    seq(0x01, {0x3F});
  }
  seq(0x00, {0x5F, 0x69});              // PSR
  seq(0x03, {0x00, 0x54, 0x00, 0x44});  // POFS
  seq(0x05, {0x40, 0x1F, 0x1F, 0x2C});  // BTST1
  if (variant == InitVariant::SeeedFull) {
    seq(0x06, {0x6F, 0x1F, 0x16, 0x25});  // BTST2
  } else {
    seq(0x06, {0x6F, 0x1F, 0x17, 0x49});
  }
  seq(0x08, {0x6F, 0x1F, 0x1F, 0x22});  // BTST3
  if (variant == InitVariant::SeeedFull) {
    seq(0x13, {0x00, 0x04});  // IPC
    seq(0x30, {0x02});        // PLL
    seq(0x41, {0x00});        // TSE
  } else {
    seq(0x30, {0x08});
  }
  seq(0x50, {0x3F});                    // CDI
  seq(0x60, {0x02, 0x00});              // TCON
  seq(0x61, {0x03, 0x20, 0x01, 0xE0});  // TRES 800x480
  if (variant == InitVariant::SeeedFull) {
    seq(0x82, {0x1E});  // VDCS
  }
  seq(0x84, {0x01});  // T_VDCS
  if (variant == InitVariant::SeeedFull) {
    seq(0x86, {0x00});  // AGID
  }
  seq(0xE3, {0x2F});  // PWS
  if (variant == InitVariant::SeeedFull) {
    seq(0xE0, {0x00});  // CCSET
    seq(0xE6, {0x00});  // TSSET
  }

  command(0x04);  // power on
  return waitIdle(BUSY_SHORT_MS, &timing_.powerOnMs);
}

void Panel::writeFrame(const uint8_t* buf) {
  uint32_t start = millis();
  command(0x10);
  data(buf, FRAME_BYTES);
  timing_.transferMs = millis() - start;
}

void Panel::writeFill(Color c) {
  static uint8_t chunk[512];
  memset(chunk, (c << 4) | c, sizeof(chunk));
  command(0x10);
  for (size_t off = 0; off < FRAME_BYTES; off += sizeof(chunk)) {
    size_t len = (FRAME_BYTES - off) < sizeof(chunk) ? (FRAME_BYTES - off) : sizeof(chunk);
    data(chunk, len);
  }
}

bool Panel::refresh() {
  command(0x12);
  data(0x00);
  delay(1);
  return waitIdle(BUSY_REFRESH_MS, &timing_.refreshMs);
}

void Panel::powerOff() {
  command(0x02);
  data(0x00);
  delay(1);
  waitIdle(BUSY_SHORT_MS, &timing_.powerOffMs);
}

void Panel::deepSleep() {
  command(0x07);
  data(0xA5);
}

}  // namespace epd

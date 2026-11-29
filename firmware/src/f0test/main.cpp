// F0 test firmware for reTerminal E1002.
//
// Serial menu at 115200 (USB-C -> CH340 -> UART0, GPIO43/44). Each test prints
// lines prefixed with "[module]" so the results can be copied into docs/HARDWARE.md.
// Guide: docs/F0-TEST.md.

#include <Arduino.h>
#include <Wire.h>
#include <driver/gpio.h>
#include <driver/rtc_io.h>
#include <esp_mac.h>
#include <esp_sleep.h>

#include "board_pins.h"
#include "ed2208.h"

namespace {

epd::Panel panel;
epd::InitVariant initVariant = epd::InitVariant::SeeedFull;
uint8_t* fb = nullptr;
TwoWire i2c1(1);

RTC_DATA_ATTR uint32_t bootCount = 0;
RTC_DATA_ATTR uint32_t autoSleepSecs = 0;  // > 0 = sleep again after wake-up (current measurement)

// ── framebuffer ──────────────────────────────────────────────────────────────
inline void px(int x, int y, uint8_t c) {
  if (x < 0 || y < 0 || x >= epd::WIDTH || y >= epd::HEIGHT) return;
  uint8_t& b = fb[y * (epd::WIDTH / 2) + (x >> 1)];
  if ((x & 1) == 0) {
    b = (b & 0x0F) | (c << 4);  // left pixel = high nibble
  } else {
    b = (b & 0xF0) | (c & 0x0F);
  }
}

void fill(uint8_t c) { memset(fb, (c << 4) | c, epd::FRAME_BYTES); }

void rect(int x, int y, int w, int h, uint8_t c) {
  for (int yy = y; yy < y + h; yy++)
    for (int xx = x; xx < x + w; xx++) px(xx, yy, c);
}

const uint8_t BAR_ORDER[6] = {epd::BLACK, epd::WHITE, epd::YELLOW, epd::RED, epd::BLUE, epd::GREEN};
const char* colorName(uint8_t c) {
  switch (c) {
    case epd::BLACK: return "black";
    case epd::WHITE: return "white";
    case epd::YELLOW: return "yellow";
    case epd::RED: return "red";
    case epd::BLUE: return "blue";
    case epd::GREEN: return "green";
  }
  return "?";
}

// Test pattern (described in docs/F0-TEST.md):
//  y   0–299  six vertical bars: black, white, yellow, red, blue, green
//             + a red 24x24 square top left, a blue one bottom right (orientation)
//  y 300–389  pixel order: reference 2 px lines on top, 1 px lines below,
//             1 px diagonals on the right
//  y 390–479  50 % patterns: black/white, red/yellow, blue/white, green/white, black/yellow
void drawTestPattern() {
  fill(epd::WHITE);
  for (int i = 0; i < 6; i++) {
    int x0 = i * epd::WIDTH / 6;
    int x1 = (i + 1) * epd::WIDTH / 6;
    rect(x0, 0, x1 - x0, 300, BAR_ORDER[i]);
  }
  rect(0, 0, 24, 24, epd::RED);
  rect(epd::WIDTH - 24, epd::HEIGHT - 24, 24, 24, epd::BLUE);

  // pixel order: 2 px reference (even x, whole byte) above 1 px (left nibble only)
  for (int x = 40; x < 440; x += 40) {
    rect(x, 304, 2, 36, epd::BLACK);  // even x -> byte (B,B), order does not matter
    rect(x, 344, 1, 42, epd::BLACK);  // left nibble -> must line up with the left edge above it
  }
  // 1 px diagonals: with swapped nibble order they would be jagged
  for (int k = 0; k < 340; k += 12)
    for (int t = 0; t < 86; t++) px(460 + k + t, 302 + t, epd::BLACK);

  const uint8_t pairs[5][2] = {
      {epd::BLACK, epd::WHITE}, {epd::RED, epd::YELLOW}, {epd::BLUE, epd::WHITE},
      {epd::GREEN, epd::WHITE}, {epd::BLACK, epd::YELLOW}};
  for (int i = 0; i < 5; i++) {
    int x0 = i * 160;
    for (int y = 392; y < 476; y++)
      for (int x = x0 + 4; x < x0 + 156; x++) px(x, y, ((x + y) & 1) ? pairs[i][0] : pairs[i][1]);
  }
}

// Calibration page for the perceived palette: 3x2 large areas, same order as the bars.
void drawCalibration() {
  for (int i = 0; i < 6; i++) {
    int col = i % 3, row = i / 3;
    int x0 = col * epd::WIDTH / 3, x1 = (col + 1) * epd::WIDTH / 3;
    rect(x0, row * 240, x1 - x0, 240, BAR_ORDER[i]);
  }
}

bool showFrame(const char* what) {
  Serial.printf("[epd] %s, init %s\n", what,
                initVariant == epd::InitVariant::SeeedFull ? "SeeedFull" : "Short");
  uint32_t t0 = millis();
  if (!panel.init(initVariant)) {
    Serial.println("[epd] ERROR: BUSY timeout at power on");
    return false;
  }
  panel.writeFrame(fb);
  bool ok = panel.refresh();
  panel.powerOff();
  panel.deepSleep();
  const auto& t = panel.timing();
  Serial.printf("[epd] power_on=%lu ms transfer=%lu ms refresh=%lu ms power_off=%lu ms total=%lu ms%s\n",
                (unsigned long)t.powerOnMs, (unsigned long)t.transferMs, (unsigned long)t.refreshMs,
                (unsigned long)t.powerOffMs, (unsigned long)(millis() - t0), ok ? "" : " (REFRESH TIMEOUT)");
  return ok;
}

// ── sound, LED ───────────────────────────────────────────────────────────────
void beep(uint32_t ms = 60, uint32_t hz = 2700) {
  ledcAttach(pins::BUZZER, hz, 8);
  ledcWriteTone(pins::BUZZER, hz);
  delay(ms);
  ledcWriteTone(pins::BUZZER, 0);
  ledcDetach(pins::BUZZER);
  pinMode(pins::BUZZER, OUTPUT);
  digitalWrite(pins::BUZZER, LOW);
}

void led(bool on) { digitalWrite(pins::LED, on ? LOW : HIGH); }

void blink(int n = 2) {
  for (int i = 0; i < n; i++) {
    led(true);
    delay(80);
    led(false);
    delay(80);
  }
}

// ── battery ──────────────────────────────────────────────────────────────────
uint32_t batteryMv() {
  digitalWrite(pins::VBAT_EN, HIGH);
  delay(10);
  uint32_t sum = 0;
  for (int i = 0; i < 16; i++) sum += analogReadMilliVolts(pins::VBAT_ADC);
  digitalWrite(pins::VBAT_EN, LOW);
  return sum / 16 * 2;
}

int batteryPercent(uint32_t mv) {
  // rough linear estimate 3300–4200 mV; F1 gets a LiPo curve
  if (mv >= 4200) return 100;
  if (mv <= 3300) return 0;
  return (int)((mv - 3300) * 100 / 900);
}

void testBattery() {
  uint32_t mv = batteryMv();
  Serial.printf("[bat] %lu mV, estimate %d %%\n", (unsigned long)mv, batteryPercent(mv));
}

// ── I2C ──────────────────────────────────────────────────────────────────────
void scan(TwoWire& w, const char* name) {
  Serial.printf("[i2c] %s:", name);
  int n = 0;
  for (uint8_t a = 1; a < 127; a++) {
    w.beginTransmission(a);
    if (w.endTransmission() == 0) {
      Serial.printf(" 0x%02X", a);
      n++;
    }
  }
  Serial.printf("%s\n", n ? "" : " none");
}

bool readRegs(TwoWire& w, uint8_t addr, uint8_t reg, uint8_t* out, size_t n) {
  w.beginTransmission(addr);
  w.write(reg);
  if (w.endTransmission(false) != 0) return false;
  if (w.requestFrom(addr, (uint8_t)n) != n) return false;
  for (size_t i = 0; i < n; i++) out[i] = w.read();
  return true;
}

uint8_t crc8(const uint8_t* d, size_t n) {
  uint8_t crc = 0xFF;
  for (size_t i = 0; i < n; i++) {
    crc ^= d[i];
    for (int b = 0; b < 8; b++) crc = (crc & 0x80) ? (crc << 1) ^ 0x31 : (crc << 1);
  }
  return crc;
}

void testSht() {
  Wire.beginTransmission(i2caddr::SHT4X);
  Wire.write(0xFD);  // measurement, high precision
  if (Wire.endTransmission() != 0) {
    Serial.println("[sht] ERROR: SHT4x at 0x44 does not respond");
    return;
  }
  delay(10);
  uint8_t d[6];
  if (Wire.requestFrom(i2caddr::SHT4X, (uint8_t)6) != 6) {
    Serial.println("[sht] ERROR: short response");
    return;
  }
  for (auto& b : d) b = Wire.read();
  if (crc8(d, 2) != d[2] || crc8(d + 3, 2) != d[5]) {
    Serial.println("[sht] ERROR: CRC");
    return;
  }
  float t = -45.0f + 175.0f * ((d[0] << 8) | d[1]) / 65535.0f;
  float rh = -6.0f + 125.0f * ((d[3] << 8) | d[4]) / 65535.0f;
  if (rh < 0) rh = 0;
  if (rh > 100) rh = 100;
  Serial.printf("[sht] %.2f C, %.1f %% RH\n", t, rh);
}

uint8_t bcd2bin(uint8_t v) { return (v >> 4) * 10 + (v & 0x0F); }
uint8_t bin2bcd(uint8_t v) { return ((v / 10) << 4) | (v % 10); }

void testRtc() {
  uint8_t r[7];
  if (!readRegs(Wire, i2caddr::PCF8563, 0x02, r, 7)) {
    Serial.println("[rtc] ERROR: PCF8563 at 0x51 does not respond");
    return;
  }
  bool vl = r[0] & 0x80;  // voltage low: the time is not guaranteed
  Serial.printf("[rtc] 20%02u-%02u-%02u %02u:%02u:%02u VL=%d%s\n", bcd2bin(r[6]), bcd2bin(r[5] & 0x1F),
                bcd2bin(r[3] & 0x3F), bcd2bin(r[2] & 0x3F), bcd2bin(r[1] & 0x7F), bcd2bin(r[0] & 0x7F), vl,
                vl ? " (time invalid - no CR1220 or after a power loss)" : "");
  uint8_t clk;
  if (readRegs(Wire, i2caddr::PCF8563, 0x0D, &clk, 1)) Serial.printf("[rtc] CLKOUT reg 0x0D = 0x%02X\n", clk);
}

// "T2026-11-08 09:30:00"
void setRtc(const String& s) {
  int Y, M, D, h, m, sec;
  if (sscanf(s.c_str() + 1, "%d-%d-%d %d:%d:%d", &Y, &M, &D, &h, &m, &sec) != 6) {
    Serial.println("[rtc] format: T2026-11-08 09:30:00");
    return;
  }
  Wire.beginTransmission(i2caddr::PCF8563);
  Wire.write(0x02);
  Wire.write(bin2bcd(sec));  // writing the seconds clears VL
  Wire.write(bin2bcd(m));
  Wire.write(bin2bcd(h));
  Wire.write(bin2bcd(D));
  Wire.write(0);  // weekday is not used
  Wire.write(bin2bcd(M));
  Wire.write(bin2bcd(Y % 100));
  Serial.printf("[rtc] set: %s\n", Wire.endTransmission() == 0 ? "ok" : "ERROR");
}

void rtcClkoutOff() {
  Wire.beginTransmission(i2caddr::PCF8563);
  Wire.write(0x0D);
  Wire.write(0x00);  // FE=0: CLKOUT off
  Wire.endTransmission();
}

void testPmic() {
  scan(i2c1, "I2C1 (39/40)");
  uint8_t r08, r0b;
  if (!readRegs(i2c1, i2caddr::SY6974, 0x08, &r08, 1)) {
    Serial.println("[pmic] SY6974B at 0x6B does not respond -> probably board v1.0/v1.1 (ETA6003), USB cannot be detected");
    return;
  }
  readRegs(i2c1, i2caddr::SY6974, 0x0B, &r0b, 1);
  static const char* vbus[] = {"no input", "USB host SDP", "adapter", "?3", "?4", "?5", "?6", "OTG"};
  static const char* chrg[] = {"not charging", "pre-charge", "fast charge", "charged"};
  Serial.printf("[pmic] REG08=0x%02X vbus=%s chrg=%s power_good=%d | REG0B=0x%02X\n", r08, vbus[(r08 >> 5) & 7],
                chrg[(r08 >> 3) & 3], (r08 >> 2) & 1, r0b);
  Serial.printf("[pmic] USB power: %s\n", ((r08 >> 5) & 7) == 0 ? "NO" : "YES");
}

// Fallback USB detection for boards without PMIC: the CH340 is powered from USB VBUS and keeps
// its TXD (= ESP32 RX, GPIO44) HIGH when idle. Without USB the CH340 is unpowered and the pin with
// pull-down reads LOW. UART0 must be off during the measurement.
bool usbByUartRx() {
  Serial.flush();
  Serial.end();
  pinMode(44, INPUT_PULLDOWN);
  delay(3);
  int high = 0;
  for (int i = 0; i < 20; i++) {
    high += digitalRead(44);
    delayMicroseconds(200);
  }
  Serial.begin(115200);
  delay(10);
  return high >= 18;
}

void testUsbRx() {
  bool usb = usbByUartRx();
  Serial.printf("[usb] GPIO44 (RX from CH340) with pull-down: %s -> USB %s\n", usb ? "HIGH" : "LOW", usb ? "YES" : "NO");
}

// Without USB there is no console, so the result is also shown on the LED: 1 long = USB, 3 short = battery.
// PMIC first (board v1.2), otherwise the CH340 RX line.
void usbBlink() {
  uint8_t r08;
  bool usb;
  if (readRegs(i2c1, i2caddr::SY6974, 0x08, &r08, 1)) {
    usb = ((r08 >> 5) & 7) != 0;
  } else {
    usb = usbByUartRx();
  }
  if (usb) {
    led(true); delay(600); led(false);
  } else {
    blink(3);
  }
}

// ── buttons ──────────────────────────────────────────────────────────────────
void testButtons(uint32_t seconds) {
  Serial.printf("[key] %lu s: press the buttons (short, long >= 1 s, double)\n", (unsigned long)seconds);
  const int keys[3] = {pins::KEY0, pins::KEY1, pins::KEY2};
  const char* names[3] = {"KEY0 right green", "KEY1 middle", "KEY2 left"};
  bool down[3] = {};
  uint32_t since[3] = {}, lastUp[3] = {};
  uint32_t end = millis() + seconds * 1000;
  while (millis() < end) {
    for (int i = 0; i < 3; i++) {
      bool pressed = digitalRead(keys[i]) == LOW;
      uint32_t now = millis();
      if (pressed != down[i] && now - since[i] > 30) {  // 30 ms debounce
        if (pressed) {
          Serial.printf("[key] %s DOWN (since last release %lu ms)\n", names[i],
                        (unsigned long)(lastUp[i] ? now - lastUp[i] : 0));
          blink(1);
        } else {
          Serial.printf("[key] %s UP after %lu ms\n", names[i], (unsigned long)(now - since[i]));
          lastUp[i] = now;
        }
        down[i] = pressed;
        since[i] = now;
      }
    }
    delay(2);
  }
  Serial.println("[key] end");
}

// ── sleep ────────────────────────────────────────────────────────────────────
void prepareSleepPins() {
  digitalWrite(pins::VBAT_EN, LOW);
  digitalWrite(pins::SD_EN, LOW);
  digitalWrite(pins::MIC_PWR, LOW);
  led(false);
  const gpio_num_t held[] = {(gpio_num_t)pins::VBAT_EN, (gpio_num_t)pins::SD_EN, (gpio_num_t)pins::MIC_PWR,
                             (gpio_num_t)pins::LED};
  for (auto p : held) gpio_hold_en(p);
  gpio_deep_sleep_hold_en();
}

void deepSleep(uint32_t seconds) {
  Serial.printf("[sleep] deep sleep %lu s, wake-up also by KEY0/1/2%s\n", (unsigned long)seconds,
                autoSleepSecs ? " (auto: sleep again after wake-up, cancel with a key)" : "");
  Serial.flush();
  rtcClkoutOff();
  uint64_t mask = (1ULL << pins::KEY0) | (1ULL << pins::KEY1) | (1ULL << pins::KEY2);
  for (int k : {pins::KEY0, pins::KEY1, pins::KEY2}) {
    rtc_gpio_pullup_en((gpio_num_t)k);
    rtc_gpio_pulldown_dis((gpio_num_t)k);
  }
  esp_sleep_enable_ext1_wakeup(mask, ESP_EXT1_WAKEUP_ANY_LOW);
  if (seconds) esp_sleep_enable_timer_wakeup((uint64_t)seconds * 1000000ULL);
  prepareSleepPins();
  esp_deep_sleep_start();
}

void reportWake() {
  esp_sleep_wakeup_cause_t cause = esp_sleep_get_wakeup_cause();
  switch (cause) {
    case ESP_SLEEP_WAKEUP_TIMER:
      Serial.println("[wake] timer");
      break;
    case ESP_SLEEP_WAKEUP_EXT1: {
      uint64_t st = esp_sleep_get_ext1_wakeup_status();
      Serial.printf("[wake] button:%s%s%s (status 0x%llX)\n", (st >> pins::KEY0) & 1 ? " KEY0" : "",
                    (st >> pins::KEY1) & 1 ? " KEY1" : "", (st >> pins::KEY2) & 1 ? " KEY2" : "", st);
      beep();
      blink(2);
      break;
    }
    default:
      Serial.printf("[wake] not from sleep (cause %d, reset reason %d)\n", (int)cause, (int)esp_reset_reason());
  }
}

// ── info ─────────────────────────────────────────────────────────────────────
void info() {
  uint8_t mac[6];
  esp_read_mac(mac, ESP_MAC_WIFI_STA);
  Serial.printf("[info] %s rev %d, %d cores, %lu MHz\n", ESP.getChipModel(), ESP.getChipRevision(),
                ESP.getChipCores(), (unsigned long)ESP.getCpuFreqMHz());
  Serial.printf("[info] flash %lu MB, PSRAM %lu kB (free %lu kB), heap free %lu kB\n",
                (unsigned long)(ESP.getFlashChipSize() >> 20), (unsigned long)(ESP.getPsramSize() >> 10),
                (unsigned long)(ESP.getFreePsram() >> 10), (unsigned long)(ESP.getFreeHeap() >> 10));
  Serial.printf("[info] MAC %02x:%02x:%02x:%02x:%02x:%02x, boot #%lu, SDK %s\n", mac[0], mac[1], mac[2], mac[3],
                mac[4], mac[5], (unsigned long)bootCount, ESP.getSdkVersion());
}

void menu() {
  Serial.println();
  Serial.println("== eink F0 test ==");
  Serial.println(" 1  test pattern (colors, pixel order, patterns) + refresh times");
  Serial.println(" 2  calibration page (6 areas for a photo)");
  Serial.println(" 3  all white");
  Serial.println(" v  switch panel init (SeeedFull / Short)");
  Serial.println(" b  battery    t  SHT4x    r  RTC    T<date time>  set RTC");
  Serial.println(" p  PMIC / USB detection    u  USB via CH340 RX line    s  I2C scan");
  Serial.println(" k  buttons 20 s    z  buzzer    l  LED");
  Serial.println(" d<s>  deep sleep for s seconds (d0 = buttons only)   a<s>  auto sleep in a loop");
  Serial.println(" i  info    h  this menu");
}

void handle(String line) {
  line.trim();
  if (line.isEmpty()) return;
  char c = line[0];
  switch (c) {
    case '1': drawTestPattern(); showFrame("test pattern"); break;
    case '2': drawCalibration(); showFrame("calibration"); break;
    case '3': fill(epd::WHITE); showFrame("white"); break;
    case 'v':
      initVariant = initVariant == epd::InitVariant::SeeedFull ? epd::InitVariant::Short : epd::InitVariant::SeeedFull;
      Serial.printf("[epd] init = %s\n", initVariant == epd::InitVariant::SeeedFull ? "SeeedFull" : "Short");
      break;
    case 'b': testBattery(); break;
    case 't': testSht(); break;
    case 'r': testRtc(); break;
    case 'T': setRtc(line); break;
    case 'p': testPmic(); break;
    case 'u': testUsbRx(); break;
    case 's': scan(Wire, "I2C0 (19/20)"); scan(i2c1, "I2C1 (39/40)"); break;
    case 'k': testButtons(20); break;
    case 'z': beep(150); Serial.println("[buzz] ok"); break;
    case 'l': blink(5); Serial.println("[led] ok"); break;
    case 'd': autoSleepSecs = 0; deepSleep(line.substring(1).toInt()); break;
    case 'a': {
      uint32_t s = line.substring(1).toInt();
      autoSleepSecs = s ? s : 30;
      deepSleep(autoSleepSecs);
      break;
    }
    case 'i': info(); break;
    default: menu();
  }
}

}  // namespace

void setup() {
  uint32_t t0 = millis();
  for (auto p : {pins::VBAT_EN, pins::SD_EN, pins::MIC_PWR, pins::LED}) gpio_hold_dis((gpio_num_t)p);
  gpio_deep_sleep_hold_dis();

  Serial.begin(115200);
  pinMode(pins::LED, OUTPUT);
  led(false);
  pinMode(pins::VBAT_EN, OUTPUT);
  digitalWrite(pins::VBAT_EN, LOW);
  pinMode(pins::SD_EN, OUTPUT);
  digitalWrite(pins::SD_EN, LOW);
  pinMode(pins::MIC_PWR, OUTPUT);
  digitalWrite(pins::MIC_PWR, LOW);
  for (int k : {pins::KEY0, pins::KEY1, pins::KEY2}) pinMode(k, INPUT_PULLUP);
  analogSetPinAttenuation(pins::VBAT_ADC, ADC_11db);

  Wire.begin(pins::I2C0_SDA, pins::I2C0_SCL, 100000);
  i2c1.begin(pins::I2C1_SDA, pins::I2C1_SCL, 100000);
  panel.begin();

  bootCount++;
  delay(50);
  Serial.printf("\n[boot] #%lu, setup in %lu ms\n", (unsigned long)bootCount, (unsigned long)(millis() - t0));
  reportWake();

  fb = (uint8_t*)ps_malloc(epd::FRAME_BYTES);
  if (!fb) Serial.println("[boot] ERROR: framebuffer ps_malloc failed (PSRAM?)");

  if (autoSleepSecs) {
    testBattery();
    testPmic();
    testUsbRx();
    usbBlink();
    Serial.println("[auto] 3 s to cancel (send any character)...");
    uint32_t until = millis() + 3000;
    while (millis() < until) {
      if (Serial.available()) {
        while (Serial.available()) Serial.read();
        autoSleepSecs = 0;
        Serial.println("[auto] cancelled");
        break;
      }
      delay(10);
    }
    if (autoSleepSecs) deepSleep(autoSleepSecs);
  }
  info();
  menu();
}

void loop() {
  static String line;
  while (Serial.available()) {
    char ch = (char)Serial.read();
    if (ch == '\n' || ch == '\r') {
      if (line.length()) handle(line);
      line = "";
    } else {
      line += ch;
    }
  }
  delay(5);
}

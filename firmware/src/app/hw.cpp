#include "hw.h"

#include <Wire.h>
#include <driver/gpio.h>
#include <driver/rtc_io.h>
#include <esp_sleep.h>

#include "board_pins.h"
#include "log.h"

namespace hw {

namespace {
TwoWire i2c1(1);
bool pmicChecked = false;
bool pmicPresent = false;
const int HELD[] = {pins::VBAT_EN, pins::SD_EN, pins::MIC_PWR, pins::LED};
void (*beforeSleepHook)() = nullptr;

bool readReg(TwoWire& w, uint8_t addr, uint8_t reg, uint8_t* out, size_t n) {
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

void rtcClkoutOff() {
  Wire.beginTransmission(i2caddr::PCF8563);
  Wire.write(0x0D);
  Wire.write(0x00);
  Wire.endTransmission();
}
}  // namespace

void begin() {
  for (int p : HELD) gpio_hold_dis((gpio_num_t)p);
  gpio_deep_sleep_hold_dis();
  pinMode(pins::LED, OUTPUT);
  led(false);
  pinMode(pins::VBAT_EN, OUTPUT);
  digitalWrite(pins::VBAT_EN, LOW);
  pinMode(pins::SD_EN, OUTPUT);
  digitalWrite(pins::SD_EN, LOW);
  pinMode(pins::MIC_PWR, OUTPUT);
  digitalWrite(pins::MIC_PWR, LOW);
  // ADC: analogReadMilliVolts sets up the channel itself (11 dB is the default in Arduino 3.x)
  for (int k : {pins::KEY0, pins::KEY1, pins::KEY2}) pinMode(k, INPUT_PULLUP);
  Wire.begin(pins::I2C0_SDA, pins::I2C0_SCL, 100000);
  i2c1.begin(pins::I2C1_SDA, pins::I2C1_SCL, 100000);
}

bool keyDown(int pin) { return digitalRead(pin) == LOW; }

void led(bool on) { digitalWrite(pins::LED, on ? LOW : HIGH); }

void blink(int n, int ms) {
  for (int i = 0; i < n; i++) {
    led(true);
    delay(ms);
    led(false);
    if (i + 1 < n) delay(ms);
  }
}

void beep(int ms, int hz) {
  ledcAttach(pins::BUZZER, hz, 8);
  ledcWriteTone(pins::BUZZER, hz);
  delay(ms);
  ledcWriteTone(pins::BUZZER, 0);
  ledcDetach(pins::BUZZER);
  pinMode(pins::BUZZER, OUTPUT);
  digitalWrite(pins::BUZZER, LOW);
}

void playTune(const uint16_t* hz, const uint16_t* ms, int n) {
  if (n <= 0) return;
  ledcAttach(pins::BUZZER, 2700, 8);
  for (int i = 0; i < n; i++) {
    ledcWriteTone(pins::BUZZER, hz[i]);
    delay(ms[i]);
  }
  ledcWriteTone(pins::BUZZER, 0);
  ledcDetach(pins::BUZZER);
  pinMode(pins::BUZZER, OUTPUT);
  digitalWrite(pins::BUZZER, LOW);
}

uint32_t batteryMv() {
  digitalWrite(pins::VBAT_EN, HIGH);
  delay(10);
  uint32_t sum = 0;
  for (int i = 0; i < 16; i++) sum += analogReadMilliVolts(pins::VBAT_ADC);
  digitalWrite(pins::VBAT_EN, LOW);
  return sum / 16 * 2;
}

bool readSht(float& t, float& rh) {
  Wire.beginTransmission(i2caddr::SHT4X);
  Wire.write(0xFD);
  if (Wire.endTransmission() != 0) return false;
  delay(10);
  uint8_t d[6];
  if (Wire.requestFrom(i2caddr::SHT4X, (uint8_t)6) != 6) return false;
  for (auto& b : d) b = Wire.read();
  if (crc8(d, 2) != d[2] || crc8(d + 3, 2) != d[5]) return false;
  t = -45.0f + 175.0f * ((d[0] << 8) | d[1]) / 65535.0f;
  rh = -6.0f + 125.0f * ((d[3] << 8) | d[4]) / 65535.0f;
  rh = rh < 0 ? 0 : rh > 100 ? 100 : rh;
  return true;
}

bool hasPmic() {
  if (!pmicChecked) {
    uint8_t r;
    pmicPresent = readReg(i2c1, i2caddr::SY6974, 0x08, &r, 1);
    pmicChecked = true;
  }
  return pmicPresent;
}

bool usbPresent() {
  if (hasPmic()) {
    uint8_t r08;
    if (readReg(i2c1, i2caddr::SY6974, 0x08, &r08, 1)) return ((r08 >> 5) & 7) != 0;
  }
  // a CH340 powered from USB keeps its TXD (= GPIO44) HIGH when idle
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
  return high >= 18;
}

const char* wakeReason() {
  switch (esp_sleep_get_wakeup_cause()) {
    case ESP_SLEEP_WAKEUP_TIMER: return "timer";
    case ESP_SLEEP_WAKEUP_EXT1: return "button";
    case ESP_SLEEP_WAKEUP_UNDEFINED: return "power_on";
    default: return "other";
  }
}

int wakeKey() {
  if (esp_sleep_get_wakeup_cause() != ESP_SLEEP_WAKEUP_EXT1) return -1;
  uint64_t st = esp_sleep_get_ext1_wakeup_status();
  for (int k : {pins::KEY0, pins::KEY1, pins::KEY2})
    if (st & (1ULL << k)) return k;
  return -1;
}

void setBeforeSleep(void (*fn)()) { beforeSleepHook = fn; }

void deepSleep(uint32_t seconds) {
  if (beforeSleepHook) beforeSleepHook();
  LOGI("sleep", "deep sleep %lu s", (unsigned long)seconds);
  Serial.flush();
  rtcClkoutOff();
  uint64_t mask = (1ULL << pins::KEY0) | (1ULL << pins::KEY1) | (1ULL << pins::KEY2);
  for (int k : {pins::KEY0, pins::KEY1, pins::KEY2}) {
    rtc_gpio_pullup_en((gpio_num_t)k);
    rtc_gpio_pulldown_dis((gpio_num_t)k);
  }
  esp_sleep_enable_ext1_wakeup(mask, ESP_EXT1_WAKEUP_ANY_LOW);
  if (seconds) esp_sleep_enable_timer_wakeup((uint64_t)seconds * 1000000ULL);
  digitalWrite(pins::VBAT_EN, LOW);
  digitalWrite(pins::SD_EN, LOW);
  digitalWrite(pins::MIC_PWR, LOW);
  led(false);
  for (int p : HELD) gpio_hold_en((gpio_num_t)p);
  gpio_deep_sleep_hold_en();
  esp_deep_sleep_start();
}

}  // namespace hw

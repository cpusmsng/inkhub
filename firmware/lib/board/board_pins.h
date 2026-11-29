// reTerminal E1002 pins (schematic V1.2). Verified on a unit: docs/HARDWARE.md.
#pragma once

#include <stdint.h>

namespace pins {

// ePaper (ED2208 / GDEP073E01), SPI shared with the SD card
constexpr int EPD_SCK = 7;
constexpr int EPD_MOSI = 9;
constexpr int EPD_CS = 10;
constexpr int EPD_DC = 11;
constexpr int EPD_RST = 12;
constexpr int EPD_BUSY = 13;  // active LOW: LOW = the controller is busy

// SD card
constexpr int SD_MISO = 8;
constexpr int SD_CS = 14;
constexpr int SD_DET = 15;  // LOW = card inserted
constexpr int SD_EN = 16;

// buttons, active-low, HW pull-up; all can wake from deep sleep (ext1)
constexpr int KEY0 = 3;  // right green
constexpr int KEY1 = 4;  // middle
constexpr int KEY2 = 5;  // left

constexpr int LED = 6;      // inverted logic: LOW = on
constexpr int BUZZER = 45;  // strapping pin, do not use during boot

// battery: TPS22916 (EN) -> 10k/10k divider -> ADC
constexpr int VBAT_ADC = 1;
constexpr int VBAT_EN = 21;

// I2C0: SHT40 0x44, PCF8563T 0x51
constexpr int I2C0_SDA = 19;
constexpr int I2C0_SCL = 20;
// I2C1: PMIC SY6974B 0x6B (board v1.2 only)
constexpr int I2C1_SDA = 39;
constexpr int I2C1_SCL = 40;

// PDM microphone: power HIGH only while recording a voice note, otherwise LOW
constexpr int MIC_PWR = 38;
constexpr int MIC_CLK = 42;
constexpr int MIC_DATA = 41;

}  // namespace pins

namespace i2caddr {
constexpr uint8_t SHT4X = 0x44;
constexpr uint8_t PCF8563 = 0x51;
constexpr uint8_t SY6974 = 0x6B;
}  // namespace i2caddr

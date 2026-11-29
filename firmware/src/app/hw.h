// Hardware other than the panel: buttons, LED, buzzer, battery, SHT4x, USB, sleep.
#pragma once

#include <Arduino.h>

namespace hw {

void begin();

bool keyDown(int pin);
void led(bool on);
void blink(int n = 1, int ms = 60);
void beep(int ms = 50, int hz = 2700);
/** Tune from the server: hz[i] (0 = rest) for ms[i] milliseconds. */
void playTune(const uint16_t* hz, const uint16_t* ms, int n);

uint32_t batteryMv();
bool readSht(float& tempC, float& humidity);

/** USB power: PMIC SY6974B (board v1.2), otherwise the CH340 RX line (docs/HARDWARE.md). */
bool usbPresent();
bool hasPmic();

/** "power_on" | "timer" | "button" | "other" */
const char* wakeReason();
/** GPIO of the button that woke the device, or -1. */
int wakeKey();

/** Called at the start of deepSleep (saves the session, power::beforeSleep). */
void setBeforeSleep(void (*fn)());

[[noreturn]] void deepSleep(uint32_t seconds);

}  // namespace hw

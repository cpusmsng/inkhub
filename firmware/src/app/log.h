// Logging to UART0 (USB-C via CH340) with a module prefix. Recent errors go into telemetry.
#pragma once

#include <Arduino.h>

namespace applog {
void error(const char* msg);
/** Recent errors (max 5) for telemetry; cleared after sending. */
int recentErrors(String* out, int max);
void clearErrors();
}  // namespace applog

#define LOGI(mod, fmt, ...) Serial.printf("[%7lu][%s] " fmt "\n", (unsigned long)millis(), mod, ##__VA_ARGS__)
#define LOGE(mod, fmt, ...)                                                   \
  do {                                                                        \
    char _b[160];                                                             \
    snprintf(_b, sizeof(_b), "%s: " fmt, mod, ##__VA_ARGS__);                 \
    Serial.printf("[%7lu][%s] ERROR %s\n", (unsigned long)millis(), mod, _b); \
    applog::error(_b);                                                        \
  } while (0)

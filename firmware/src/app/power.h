// Battery and restarts (0.3.1): reset cause, voltage at rest and under load, session record
// in RTC/NVS and reporting to the server. Arduino-free logic is in lib/diag (tests test_diag).
#pragma once

#include <Arduino.h>
#include <ArduinoJson.h>

#include "diag.h"

namespace power {

/**
 * At start, before Wi-Fi: finds the reset cause, loads the previous session (RTC, else NVS),
 * bumps the counters, measures the resting voltage and starts background sampling (every 20 ms).
 */
void begin(bool usb);

/** What the device is doing right now (after a sudden power-off we learn it at the next start). */
void phase(diag::Phase p);
/** The panel was just redrawn. */
void markRefresh();

diag::Reset resetReason();
uint32_t bootCount();
/** Resting voltage at start (mV). */
uint32_t restMv();
/** Current voltage (average of the latest samples, mV). */
uint32_t nowMv();

/**
 * Diagnostic fields for telemetry: battery_mv (resting in the first report, then current),
 * battery_min_mv, reset_reason, boot_count, brownouts, prev_* and the `reset` object (until the
 * server accepts it).
 */
void fillTelemetry(JsonObject t);
/** The server accepted the telemetry (HTTP 200): clear the reset report, restart the minimum. */
void ack();

/** Before deep sleep (called by hw::deepSleep): stops sampling, saves the session as "asleep". */
void beforeSleep();

}  // namespace power

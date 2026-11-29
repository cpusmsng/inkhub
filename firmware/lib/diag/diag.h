// Battery and restart diagnostics (firmware 0.3.1), pure logic without Arduino.
// Tests: test/test_diag (env native). Protocol: docs/PROTOCOL.md, section Diagnostics.
#pragma once

#include <stddef.h>
#include <stdint.h>

namespace diag {

// ── reset cause ──────────────────────────────────────────────────────────────
/** Values match `esp_reset_reason_t` from ESP-IDF 5.x (checked by static_assert in the firmware). */
enum class Reset : uint8_t {
  Unknown = 0,
  PowerOn = 1,
  External = 2,
  Software = 3,
  Panic = 4,
  IntWdt = 5,
  TaskWdt = 6,
  Wdt = 7,
  DeepSleep = 8,
  Brownout = 9,
  Sdio = 10,
  Usb = 11,
  Jtag = 12,
  Efuse = 13,
  PowerGlitch = 14,
  CpuLockup = 15,
};

Reset resetFromIdf(int code);
/** Name for the server: "power_on", "brownout", "deep_sleep", "panic", … */
const char* resetName(Reset r);
/** A reset that may be caused by a weak battery (undervoltage, power loss). */
bool isPowerFault(Reset r);
/** Firmware crash (panic, watchdog, CPU lockup) – unrelated to the battery. */
bool isCrash(Reset r);
/** Report to the server as a `reset` event (everything except a wake-up from deep sleep). */
bool shouldReport(Reset r);

// ── session (one awake period from start to sleep) ──────────────────────────
enum class State : uint8_t { Unknown = 0, Awake = 1, Asleep = 2 };
const char* stateName(State s);

/** What the device is doing right now; after a sudden power-off it tells what was going on. */
enum class Phase : uint8_t { Boot = 0, Wifi = 1, Net = 2, Refresh = 3, Voice = 4, Idle = 5, Sleep = 6 };
const char* phaseName(Phase p);

/**
 * Session record in RTC memory (survives deep sleep and a software reset, not a power
 * loss) and its summary in NVS. `magic` + `crc` reveal invalid content after power-on.
 */
struct Session {
  uint32_t magic;
  uint32_t bootCount;
  uint16_t restMv;  // resting voltage at start (before Wi-Fi)
  uint16_t minMv;   // minimum under load during the whole session
  uint16_t lastMv;  // last measured voltage
  uint8_t state;    // State
  uint8_t phase;    // Phase
  uint8_t usb;      // 1 = on USB at start
  uint8_t reserved[3];
  uint32_t uptimeMs;      // session length (updated continuously)
  uint32_t lastEpoch;     // last known time in the session (unix s, 0 = unknown)
  uint32_t refreshEpoch;  // last panel refresh (unix s, 0 = none)
  uint32_t crc;
};

constexpr uint32_t SESSION_MAGIC = 0x45444731;  // "EDG1"

uint32_t checksum(const void* data, size_t len);
/** Recomputes `magic` and `crc` after a change. */
void seal(Session& s);
bool valid(const Session& s);

// ── voltage under load ──────────────────────────────────────────────────────
/**
 * Minimum of a moving average of WINDOW samples (suppresses ADC noise, still catches a short
 * dip during Wi-Fi transmission or a panel refresh). Until the window is full it averages
 * what it has. 0 = invalid sample (ignored).
 */
class VoltageTracker {
 public:
  static constexpr int WINDOW = 3;

  void reset();
  void add(uint32_t mv);
  /** Minimum since reset() (0 = no sample). */
  uint32_t min() const { return min_; }
  /** Current window average (0 = no sample). */
  uint32_t last() const;
  uint32_t count() const { return count_; }

 private:
  uint32_t buf_[WINDOW] = {};
  uint32_t count_ = 0;
  uint32_t min_ = 0;
};

}  // namespace diag

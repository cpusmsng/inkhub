// Pure firmware logic without Arduino (tests: test/test_logic, env native).
#pragma once

#include <stdint.h>

namespace logic {

// ── buttons ──────────────────────────────────────────────────────────────────
enum class Press : uint8_t { None, Short, Long, Double };

const char* pressName(Press p);

/**
 * Tells apart a short, long (>= LONG_MS) and double press (second press within
 * DOUBLE_GAP_MS of releasing the first). A long press is reported as soon as it crosses
 * the threshold, so feedback comes before the release. A short press is reported only
 * after the double-press window has passed.
 */
class ButtonClassifier {
 public:
  static constexpr uint32_t DEBOUNCE_MS = 30;
  static constexpr uint32_t LONG_MS = 1000;
  static constexpr uint32_t DOUBLE_GAP_MS = 400;

  /** Call often (every few ms) with the raw state (true = pressed). */
  Press update(bool pressed, uint32_t nowMs);
  /** On a button wake-up: the button has been down since `sinceMs`. */
  void startPressed(uint32_t sinceMs);
  bool idle() const { return state_ == State::Idle; }

 private:
  enum class State : uint8_t { Idle, Down, LongFired, WaitSecond, SecondDown };
  State state_ = State::Idle;
  bool raw_ = false;
  bool stable_ = false;
  uint32_t rawChangedAt_ = 0;
  uint32_t stateAt_ = 0;
};

// ── sleep ────────────────────────────────────────────────────────────────────
/** Sleep while the server is unreachable: 60 s, 120 s, 240 s … max 3600 s. */
uint32_t backoffSeconds(uint32_t failures);

/** Estimated % from the LiPo cell voltage (resting voltage, rough curve). */
int batteryPercent(uint32_t mv);

// ── OTA ──────────────────────────────────────────────────────────────────────
/**
 * Compares versions "1.2.3" (optionally "-rc1"; a version with a suffix is lower than without).
 * Returns <0, 0, >0. Missing parts = 0, invalid characters end the number.
 */
int compareVersions(const char* a, const char* b);

/** What to do at start with an OTA in progress (NVS `ota_ver`, boot counter). */
enum class OtaBoot : uint8_t {
  None,          // no update pending
  Verify,        // a new version is running: verify (sync + display), then mark valid
  Rollback,      // the new version was not confirmed even after maxBoots boots: restore the previous one
  RolledBack,    // the old version is running, the new one did not start (the bootloader restored it): report
};

/**
 * Decision at start. `pending` = the version updated to ("" = none),
 * `running` = FW_VERSION, `boots` = how many times the new version has started without confirmation
 * (including this start). A bootloader with rollback (IDF PENDING_VERIFY) restores the previous
 * version itself after the first unconfirmed start; the counter is a safety net in case it cannot.
 */
OtaBoot otaBootAction(const char* pending, const char* running, uint32_t boots, uint32_t maxBoots);

}  // namespace logic

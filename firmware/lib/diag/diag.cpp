#include "diag.h"

#include <string.h>

namespace diag {

Reset resetFromIdf(int code) {
  if (code < 0 || code > (int)Reset::CpuLockup) return Reset::Unknown;
  return static_cast<Reset>(code);
}

const char* resetName(Reset r) {
  switch (r) {
    case Reset::PowerOn: return "power_on";
    case Reset::External: return "external";
    case Reset::Software: return "software";
    case Reset::Panic: return "panic";
    case Reset::IntWdt: return "int_wdt";
    case Reset::TaskWdt: return "task_wdt";
    case Reset::Wdt: return "wdt";
    case Reset::DeepSleep: return "deep_sleep";
    case Reset::Brownout: return "brownout";
    case Reset::Sdio: return "sdio";
    case Reset::Usb: return "usb";
    case Reset::Jtag: return "jtag";
    case Reset::Efuse: return "efuse";
    case Reset::PowerGlitch: return "power_glitch";
    case Reset::CpuLockup: return "cpu_lockup";
    default: return "unknown";
  }
}

bool isPowerFault(Reset r) { return r == Reset::Brownout || r == Reset::PowerGlitch; }

bool isCrash(Reset r) {
  return r == Reset::Panic || r == Reset::IntWdt || r == Reset::TaskWdt || r == Reset::Wdt || r == Reset::CpuLockup;
}

bool shouldReport(Reset r) { return r != Reset::DeepSleep; }

const char* stateName(State s) {
  switch (s) {
    case State::Awake: return "awake";
    case State::Asleep: return "asleep";
    default: return "unknown";
  }
}

const char* phaseName(Phase p) {
  switch (p) {
    case Phase::Boot: return "boot";
    case Phase::Wifi: return "wifi";
    case Phase::Net: return "net";
    case Phase::Refresh: return "refresh";
    case Phase::Voice: return "voice";
    case Phase::Idle: return "idle";
    case Phase::Sleep: return "sleep";
    default: return "boot";
  }
}

uint32_t checksum(const void* data, size_t len) {
  // FNV-1a, enough to catch random RTC memory content after power-on
  const uint8_t* p = static_cast<const uint8_t*>(data);
  uint32_t h = 2166136261u;
  for (size_t i = 0; i < len; i++) {
    h ^= p[i];
    h *= 16777619u;
  }
  return h;
}

void seal(Session& s) {
  s.magic = SESSION_MAGIC;
  s.crc = checksum(&s, offsetof(Session, crc));
}

bool valid(const Session& s) { return s.magic == SESSION_MAGIC && s.crc == checksum(&s, offsetof(Session, crc)); }

void VoltageTracker::reset() {
  memset(buf_, 0, sizeof(buf_));
  count_ = 0;
  min_ = 0;
}

void VoltageTracker::add(uint32_t mv) {
  if (mv == 0) return;
  buf_[count_ % WINDOW] = mv;
  count_++;
  uint32_t avg = last();
  if (min_ == 0 || avg < min_) min_ = avg;
}

uint32_t VoltageTracker::last() const {
  if (count_ == 0) return 0;
  uint32_t n = count_ < (uint32_t)WINDOW ? count_ : (uint32_t)WINDOW;
  uint32_t sum = 0;
  for (uint32_t i = 0; i < n; i++) sum += buf_[i];
  return sum / n;
}

}  // namespace diag

#include "logic.h"

#include <string.h>

namespace logic {

const char* pressName(Press p) {
  switch (p) {
    case Press::Short: return "short";
    case Press::Long: return "long";
    case Press::Double: return "double";
    default: return "none";
  }
}

void ButtonClassifier::startPressed(uint32_t sinceMs) {
  raw_ = stable_ = true;
  rawChangedAt_ = sinceMs;
  state_ = State::Down;
  stateAt_ = sinceMs;
}

Press ButtonClassifier::update(bool pressed, uint32_t now) {
  if (pressed != raw_) {
    raw_ = pressed;
    rawChangedAt_ = now;
  }
  bool edge = false;
  if (raw_ != stable_ && now - rawChangedAt_ >= DEBOUNCE_MS) {
    stable_ = raw_;
    edge = true;
  }

  switch (state_) {
    case State::Idle:
      if (edge && stable_) {
        state_ = State::Down;
        stateAt_ = now;
      }
      break;
    case State::Down:
      if (now - stateAt_ >= LONG_MS) {
        state_ = State::LongFired;
        return Press::Long;
      }
      if (edge && !stable_) {
        state_ = State::WaitSecond;
        stateAt_ = now;
      }
      break;
    case State::LongFired:
      if (edge && !stable_) state_ = State::Idle;
      break;
    case State::WaitSecond:
      if (edge && stable_) {
        state_ = State::SecondDown;
        stateAt_ = now;
      } else if (now - stateAt_ >= DOUBLE_GAP_MS) {
        state_ = State::Idle;
        return Press::Short;
      }
      break;
    case State::SecondDown:
      if (edge && !stable_) {
        state_ = State::Idle;
        return Press::Double;
      }
      break;
  }
  return Press::None;
}

uint32_t backoffSeconds(uint32_t failures) {
  if (failures == 0) return 60;
  uint32_t s = 60;
  for (uint32_t i = 0; i < failures && s < 3600; i++) s *= 2;
  return s > 3600 ? 3600 : s;
}

int batteryPercent(uint32_t mv) {
  // points (mV, %) for LiPo without load; linear in between
  static const uint16_t MV[] = {3300, 3500, 3600, 3700, 3750, 3800, 3900, 4000, 4100, 4200};
  static const uint8_t PCT[] = {0, 5, 10, 22, 35, 48, 65, 80, 92, 100};
  if (mv <= MV[0]) return 0;
  for (int i = 1; i < 10; i++) {
    if (mv <= MV[i]) return PCT[i - 1] + (int)((mv - MV[i - 1]) * (PCT[i] - PCT[i - 1]) / (MV[i] - MV[i - 1]));
  }
  return 100;
}

namespace {
/** Next number from the version; moves the pointer past the dot. */
uint32_t nextNum(const char*& p) {
  uint32_t n = 0;
  while (*p >= '0' && *p <= '9') n = n * 10 + (uint32_t)(*p++ - '0');
  if (*p == '.') p++;
  return n;
}
const char* suffix(const char* v) {
  while (*v && *v != '-' && *v != '+') v++;
  return *v ? v + 1 : v;
}
}  // namespace

int compareVersions(const char* a, const char* b) {
  if (!a) a = "";
  if (!b) b = "";
  const char* pa = a;
  const char* pb = b;
  for (int i = 0; i < 3; i++) {
    uint32_t x = nextNum(pa), y = nextNum(pb);
    if (x != y) return x < y ? -1 : 1;
  }
  const char* sa = suffix(a);
  const char* sb = suffix(b);
  if (!*sa && !*sb) return 0;
  if (!*sa) return 1;  // 1.0.0 > 1.0.0-rc1
  if (!*sb) return -1;
  int c = strcmp(sa, sb);
  return c < 0 ? -1 : c > 0 ? 1 : 0;
}

OtaBoot otaBootAction(const char* pending, const char* running, uint32_t boots, uint32_t maxBoots) {
  if (!pending || !*pending) return OtaBoot::None;
  if (compareVersions(pending, running) != 0) return OtaBoot::RolledBack;
  if (boots > maxBoots) return OtaBoot::Rollback;
  return OtaBoot::Verify;
}

}  // namespace logic

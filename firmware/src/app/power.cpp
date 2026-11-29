#include "power.h"

#include <Preferences.h>
#include <esp_attr.h>
#include <esp_system.h>
#include <freertos/semphr.h>
#include <time.h>

#include "board_pins.h"
#include "log.h"
#include "logic.h"

// diag::Reset must match esp_reset_reason_t (ESP-IDF 5.5)
static_assert((int)ESP_RST_POWERON == (int)diag::Reset::PowerOn, "esp_reset_reason_t");
static_assert((int)ESP_RST_SW == (int)diag::Reset::Software, "esp_reset_reason_t");
static_assert((int)ESP_RST_PANIC == (int)diag::Reset::Panic, "esp_reset_reason_t");
static_assert((int)ESP_RST_TASK_WDT == (int)diag::Reset::TaskWdt, "esp_reset_reason_t");
static_assert((int)ESP_RST_DEEPSLEEP == (int)diag::Reset::DeepSleep, "esp_reset_reason_t");
static_assert((int)ESP_RST_BROWNOUT == (int)diag::Reset::Brownout, "esp_reset_reason_t");
static_assert((int)ESP_RST_PWR_GLITCH == (int)diag::Reset::PowerGlitch, "esp_reset_reason_t");
static_assert((int)ESP_RST_CPU_LOCKUP == (int)diag::Reset::CpuLockup, "esp_reset_reason_t");

namespace power {

namespace {

constexpr const char* NS = "diag";
// background sampling: a burst of 8 ADC reads (~0.4 ms) every 20 ms; average of 3 bursts (diag::VoltageTracker)
constexpr uint32_t SAMPLE_MS = 20;
constexpr int BURST = 8;
// session record into RTC memory at most this often (and right away on a new minimum)
constexpr uint32_t RTC_SAVE_MS = 500;

/** Persistent state in NVS: session (written at start and before sleep) and the brownout counter. */
struct Persist {
  diag::Session sess;
  uint32_t brownouts;
};

/** Reset report (NVS "rep") until the server accepts it. */
struct Report {
  uint8_t version;  // 1
  uint8_t reason;   // diag::Reset
  uint8_t prevState;
  uint8_t prevPhase;
  uint8_t source;  // 0 none, 1 RTC, 2 NVS
  uint8_t usb;
  uint16_t restMv;
  uint16_t prevRestMv;
  uint16_t prevMinMv;
  uint16_t prevLastMv;
  uint16_t reserved;
  uint32_t bootCount;
  uint32_t prevUptimeMs;
  uint32_t prevAt;
  uint32_t prevRefreshAt;
};

// survives deep sleep and a software reset; random content after power-on (caught by diag::valid)
RTC_NOINIT_ATTR diag::Session rtcSession;

SemaphoreHandle_t mtx = nullptr;
diag::Reset reason = diag::Reset::Unknown;
diag::Session cur{};
diag::Session prev{};
bool prevValid = false;
uint32_t brownouts = 0;
Report report{};
bool reportPending = false;
bool acked = false;  // the server has already accepted telemetry of this session once
diag::VoltageTracker session;   // the whole awake period (goes to RTC/NVS)
diag::VoltageTracker interval;  // since the last report (battery_min_mv)
TaskHandle_t sampler = nullptr;
volatile bool stopSampler = false;
uint32_t lastSaveMs = 0;

const char* SOURCE_NAMES[3] = {"none", "rtc", "nvs"};

void lock() { xSemaphoreTake(mtx, portMAX_DELAY); }
void unlock() { xSemaphoreGive(mtx); }

uint32_t readBurst() {
  uint32_t sum = 0;
  for (int i = 0; i < BURST; i++) sum += analogReadMilliVolts(pins::VBAT_ADC);
  return sum / BURST * 2;  // 10k/10k divider
}

uint32_t epochNow() {
  time_t t = time(nullptr);
  return t > 1700000000 ? (uint32_t)t : 0;
}

uint16_t mv16(uint32_t mv) { return mv > 65535 ? 65535 : (uint16_t)mv; }

/** Current session into RTC memory. Call under the lock. */
void saveRtcLocked() {
  cur.uptimeMs = millis();
  uint32_t e = epochNow();
  if (e) cur.lastEpoch = e;
  if (session.min()) cur.minMv = mv16(session.min());
  if (session.last()) cur.lastMv = mv16(session.last());
  diag::Session s = cur;
  diag::seal(s);
  rtcSession = s;
  lastSaveMs = millis();
}

void samplerTask(void*) {
  while (!stopSampler) {
    uint32_t mv = readBurst();
    lock();
    uint32_t before = session.min();
    session.add(mv);
    interval.add(mv);
    if (session.min() < before || millis() - lastSaveMs >= RTC_SAVE_MS) saveRtcLocked();
    unlock();
    vTaskDelay(pdMS_TO_TICKS(SAMPLE_MS));
  }
  sampler = nullptr;
  vTaskDelete(nullptr);
}

void savePersist() {
  Persist p{};
  p.sess = cur;
  diag::seal(p.sess);
  p.brownouts = brownouts;
  Preferences nv;
  nv.begin(NS, false);
  nv.putBytes("st", &p, sizeof(p));
  nv.end();
}

}  // namespace

void begin(bool usb) {
  if (!mtx) mtx = xSemaphoreCreateMutex();
  reason = diag::resetFromIdf((int)esp_reset_reason());

  Preferences nv;
  nv.begin(NS, false);
  Persist stored{};
  // isKey: a missing key would be logged as an error by getBytes at every wake-up
  bool nvOk = nv.isKey("st") && nv.getBytes("st", &stored, sizeof(stored)) == sizeof(stored) && diag::valid(stored.sess);
  uint8_t source = 0;
  if (diag::valid(rtcSession)) {
    prev = rtcSession;
    source = 1;
  } else if (nvOk) {
    prev = stored.sess;
    source = 2;
  }
  prevValid = source != 0;
  uint32_t boots = nvOk ? stored.sess.bootCount : 0;
  if (prevValid && prev.bootCount > boots) boots = prev.bootCount;
  brownouts = nvOk ? stored.brownouts : 0;
  if (reason == diag::Reset::Brownout) brownouts++;

  // resting voltage: before Wi-Fi, the divider stays on for background sampling
  pinMode(pins::VBAT_EN, OUTPUT);
  digitalWrite(pins::VBAT_EN, HIGH);
  delay(10);
  uint32_t rest = (readBurst() + readBurst()) / 2;
  session.reset();
  interval.reset();
  session.add(rest);
  interval.add(rest);

  memset(&cur, 0, sizeof(cur));
  cur.bootCount = boots + 1;
  cur.restMv = mv16(rest);
  cur.minMv = cur.restMv;
  cur.lastMv = cur.restMv;
  cur.state = (uint8_t)diag::State::Awake;
  cur.phase = (uint8_t)diag::Phase::Boot;
  cur.usb = usb ? 1 : 0;
  cur.lastEpoch = epochNow();
  lock();
  saveRtcLocked();
  unlock();

  Persist p{};
  p.sess = cur;
  diag::seal(p.sess);
  p.brownouts = brownouts;
  nv.putBytes("st", &p, sizeof(p));

  if (diag::shouldReport(reason)) {
    memset(&report, 0, sizeof(report));
    report.version = 1;
    report.reason = (uint8_t)reason;
    report.source = source;
    report.usb = cur.usb;
    report.restMv = cur.restMv;
    report.bootCount = cur.bootCount;
    if (prevValid) {
      report.prevState = prev.state;
      report.prevPhase = prev.phase;
      report.prevRestMv = prev.restMv;
      report.prevMinMv = prev.minMv;
      report.prevLastMv = prev.lastMv;
      report.prevUptimeMs = prev.uptimeMs;
      report.prevAt = prev.lastEpoch;
      report.prevRefreshAt = prev.refreshEpoch;
    }
    nv.putBytes("rep", &report, sizeof(report));
    reportPending = true;
  } else if (nv.isKey("rep") && nv.getBytes("rep", &report, sizeof(report)) == sizeof(report) && report.version == 1) {
    reportPending = true;  // the previous report has not reached the server yet
  }
  nv.end();

  LOGI("power", "reset %s, boot #%lu, brownouts %lu, battery %lu mV, previous session (%s): %s, min %u mV, last %u mV",
       diag::resetName(reason), (unsigned long)cur.bootCount, (unsigned long)brownouts, (unsigned long)rest,
       SOURCE_NAMES[source], prevValid ? diag::stateName((diag::State)prev.state) : "?", prevValid ? prev.minMv : 0,
       prevValid ? prev.lastMv : 0);
  if (diag::isPowerFault(reason)) LOGE("power", "reset %s (power supply), previous minimum %u mV", diag::resetName(reason), prevValid ? prev.minMv : 0);
  if (diag::isCrash(reason)) LOGE("power", "reset %s (firmware crash)", diag::resetName(reason));

  stopSampler = false;
  xTaskCreatePinnedToCore(samplerTask, "vbat", 3072, nullptr, 2, &sampler, 1);
}

void phase(diag::Phase p) {
  if (!mtx) return;
  lock();
  cur.phase = (uint8_t)p;
  saveRtcLocked();
  unlock();
}

void markRefresh() {
  if (!mtx) return;
  lock();
  uint32_t e = epochNow();
  cur.refreshEpoch = e ? e : 1;  // 1 = refresh happened, time unknown
  saveRtcLocked();
  unlock();
}

diag::Reset resetReason() { return reason; }
uint32_t bootCount() { return cur.bootCount; }
uint32_t restMv() { return cur.restMv; }

uint32_t nowMv() {
  if (!mtx) return 0;
  lock();
  uint32_t mv = session.last();
  unlock();
  return mv;
}

void fillTelemetry(JsonObject t) {
  if (!mtx) return;
  lock();
  uint32_t mv = acked ? session.last() : cur.restMv;
  uint32_t minMv = interval.min();
  bool sendPrev = !acked && prevValid;
  bool rep = reportPending;
  Report r = report;
  diag::Session p = prev;
  unlock();

  t["battery_mv"] = mv;
  t["battery_pct"] = logic::batteryPercent(mv);
  if (minMv) t["battery_min_mv"] = minMv;
  t["reset_reason"] = diag::resetName(reason);
  t["boot_count"] = cur.bootCount;
  t["brownouts"] = brownouts;
  if (sendPrev) {
    if (p.minMv) t["prev_min_mv"] = p.minMv;
    if (p.lastMv) t["prev_last_mv"] = p.lastMv;
  }
  if (rep) {
    JsonObject o = t["reset"].to<JsonObject>();
    o["reason"] = diag::resetName((diag::Reset)r.reason);
    o["boot_count"] = r.bootCount;
    o["source"] = SOURCE_NAMES[r.source < 3 ? r.source : 0];
    o["usb"] = r.usb != 0;
    o["rest_mv"] = r.restMv;
    if (r.source) {
      o["prev_state"] = diag::stateName((diag::State)r.prevState);
      o["prev_phase"] = diag::phaseName((diag::Phase)r.prevPhase);
      if (r.prevRestMv) o["prev_rest_mv"] = r.prevRestMv;
      if (r.prevMinMv) o["prev_min_mv"] = r.prevMinMv;
      if (r.prevLastMv) o["prev_last_mv"] = r.prevLastMv;
      o["prev_uptime_ms"] = r.prevUptimeMs;
      if (r.prevAt) o["prev_at"] = r.prevAt;
      if (r.prevRefreshAt > 1) o["prev_refresh_at"] = r.prevRefreshAt;
    } else {
      o["prev_state"] = "unknown";
    }
  }
}

void ack() {
  if (!mtx) return;
  lock();
  acked = true;
  bool clearRep = reportPending;
  reportPending = false;
  uint32_t last = session.last();
  interval.reset();
  interval.add(last);
  unlock();
  if (clearRep) {
    Preferences nv;
    nv.begin(NS, false);
    nv.remove("rep");
    nv.end();
  }
}

void beforeSleep() {
  if (!mtx) return;
  stopSampler = true;
  for (int i = 0; i < 20 && sampler; i++) delay(10);
  lock();
  cur.state = (uint8_t)diag::State::Asleep;
  cur.phase = (uint8_t)diag::Phase::Sleep;
  saveRtcLocked();
  unlock();
  savePersist();
  digitalWrite(pins::VBAT_EN, LOW);
  LOGI("power", "session: rest %u mV, minimum %u mV, last %u mV, %lu ms", cur.restMv, cur.minMv, cur.lastMv,
       (unsigned long)cur.uptimeMs);
}

}  // namespace power

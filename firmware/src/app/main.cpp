// eink firmware for reTerminal E1002 (F1).
//
//   wake-up ─▶ Wi-Fi ─▶ (pairing) ─▶ sync / event ─▶ [new frame? download, show]
//        ▲                                                │
//        └──── deep sleep next_wake_s ◀── mode=sleep ◀────┤
//                                                         └─ mode=stay (USB): long-poll /wait
//                                                            + task for the buttons
//
// Voice note (0.3.0): a long press of a button with the `voice` action (green by default)
// records while the button is held and sends Ogg Opus to POST /api/device/v1/voice. The server
// adds the transcript to the board, the display shows it at the next sync.
//
// The firmware renders nothing: the server prepares the frame (.eif). It only draws setup,
// the pairing code and the "offline" badge itself. Protocol: docs/PROTOCOL.md.

#include <Arduino.h>
#include <ArduinoJson.h>
#include <WiFi.h>
#include <sys/time.h>

#include <string>

#include "board_pins.h"
#include "display.h"
#include "hw.h"
#include "log.h"
#include "logic.h"
#include "net.h"
#include "ota.h"
#include "portal.h"
#include "power.h"
#include "screens.h"
#include "settings.h"
#include "version.h"
#include "voice.h"

namespace {

constexpr uint32_t WIFI_TIMEOUT_MS = 12000;
constexpr uint32_t HTTP_TIMEOUT_MS = 20000;
constexpr uint32_t PAIR_TIMEOUT_MS = 15 * 60 * 1000;
constexpr uint32_t OFFLINE_BADGE_AFTER = 3;  // failed attempts
constexpr uint32_t STAY_FULL_SYNC_MS = 10 * 60 * 1000;
constexpr uint32_t STAY_USB_CHECK_MS = 30 * 1000;
constexpr const char* TZ_CET = "CET-1CEST,M3.5.0,M10.5.0/3";
// verifying a new version after OTA: this many extra sync attempts within the same boot
constexpr int OTA_VERIFY_RETRIES = 3;
constexpr uint32_t OTA_VERIFY_DELAY_MS = 20000;
// voice note: the server waits at most 20 s for the transcript, then responds
constexpr uint32_t VOICE_UPLOAD_TIMEOUT_MS = 60000;

Settings cfg;
bool usbNow = false;
uint32_t bootMs = 0;

RTC_DATA_ATTR uint32_t failures = 0;
RTC_DATA_ATTR uint32_t lastAwakeMs = 0;
RTC_DATA_ATTR bool offlineShown = false;
RTC_DATA_ATTR time_t offlineSince = 0;

struct SyncResult {
  bool ok = false;
  int status = 0;
  String etag;
  bool changed = false;
  String url;
  bool stay = false;
  bool force = false;  // redraw even the same frame (the "refresh" button)
  bool clean = false;  // whiten the panel before drawing (ghosting)
  int initVariant = -1;  // panel setting from the server, -1 = not received
  int beep = 0;  // feedback.beep: 0 none, 1 short, 2 double (e.g. a message with a beep)
  // feedback.tune: tune for new information (max 32 notes)
  uint16_t tuneHz[32];
  uint16_t tuneMs[32];
  int tuneLen = 0;
  uint32_t nextWakeS = 1200;
  ota::Offer ota;  // OTA offer (F5), empty = none
  int voiceKeys = -1;  // voice_keys as a mask (bit i = KEYi), -1 = not received
};

const char* KEY_NAMES[3] = {"KEY0", "KEY1", "KEY2"};
const int KEY_PINS[3] = {pins::KEY0, pins::KEY1, pins::KEY2};

float round1(float v) { return roundf(v * 10.0f) / 10.0f; }

void fillTelemetry(JsonObject t, const char* wake, bool full) {
  // battery (resting voltage and minimum under load) and restart diagnostics (0.3.1)
  power::fillTelemetry(t);
  t["usb"] = usbNow;
  if (full) {
    float tc, rh;
    if (hw::readSht(tc, rh)) {
      t["temp_c"] = round1(tc);
      t["humidity"] = round1(rh);
    }
  }
  int r = net::rssi();
  if (r < 0) t["rssi"] = r;
  t["fw"] = FW_VERSION;
  t["wake_reason"] = wake;
  if (lastAwakeMs) t["prev_awake_ms"] = lastAwakeMs;
  t["failed_attempts"] = failures;
  t["free_heap"] = ESP.getFreeHeap();
  t["free_psram"] = ESP.getFreePsram();
  String errs[5];
  int n = applog::recentErrors(errs, 5);
  JsonArray a = t["errors"].to<JsonArray>();
  for (int i = 0; i < n; i++) a.add(errs[i]);
}

bool parseSync(const std::string& body, SyncResult& r) {
  JsonDocument doc;
  if (deserializeJson(doc, body)) return false;
  JsonObject f = doc["frame"];
  if (f.isNull()) return false;
  r.etag = f["etag"].as<String>();
  r.changed = f["changed"] | false;
  r.url = f["url"].as<String>();
  r.stay = strcmp(doc["mode"] | "sleep", "stay") == 0;
  r.force = doc["force_refresh"] | false;
  const char* fb = doc["feedback"]["beep"] | "none";
  r.beep = strcmp(fb, "double") == 0 ? 2 : strcmp(fb, "short") == 0 ? 1 : 0;
  JsonArray tune = doc["feedback"]["tune"];
  uint32_t total = 0;
  for (JsonArray note : tune) {
    if (r.tuneLen >= 32) break;
    uint16_t hz = note[0] | 0, ms = note[1] | 0;
    if (ms == 0 || ms > 2000 || hz > 8000 || total + ms > 5000) break;
    r.tuneHz[r.tuneLen] = hz;
    r.tuneMs[r.tuneLen] = ms;
    r.tuneLen++;
    total += ms;
  }
  JsonObject panel = doc["panel"];
  if (!panel.isNull()) {
    r.clean = panel["clean"] | false;
    const char* init = panel["init"] | "";
    if (strcmp(init, "short") == 0) r.initVariant = 1;
    else if (strcmp(init, "seeed") == 0) r.initVariant = 0;
  }
  r.nextWakeS = doc["next_wake_s"] | 1200;
  JsonArray vk = doc["voice_keys"];
  if (!vk.isNull()) {
    int mask = 0;
    for (const char* k : vk)
      for (int i = 0; i < 3; i++)
        if (k && strcmp(k, KEY_NAMES[i]) == 0) mask |= 1 << i;
    r.voiceKeys = mask;
  }
  JsonObject o = doc["ota"];
  if (!o.isNull()) {
    r.ota.version = o["version"] | "";
    r.ota.url = o["url"] | "";
    r.ota.size = o["size"] | 0;
    r.ota.sha256 = o["sha256"] | "";
  }
  int64_t epoch = doc["server_epoch"] | 0;
  if (epoch > 1700000000) {
    timeval tv = {(time_t)epoch, 0};
    settimeofday(&tv, nullptr);
  }
  return r.etag.length() == 16;
}

SyncResult call(net::Client& c, const char* method, const String& path, const std::string* body, uint32_t timeoutMs) {
  SyncResult r;
  std::string out;
  r.status = c.request(method, path, body, &out, timeoutMs);
  if (r.status == 200) r.ok = parseSync(out, r);
  if (r.status != 200) LOGE("api", "%s %s -> %d", method, path.c_str(), r.status);
  else if (!r.ok) LOGE("api", "%s: invalid response", path.c_str());
  return r;
}

String shownEtagSnapshot() {
  display::lock();
  String e = cfg.shownEtag;
  display::unlock();
  return e;
}

SyncResult doSync(net::Client& c, const char* wake) {
  JsonDocument doc;
  String shown = shownEtagSnapshot();
  if (shown.length()) doc["frame_etag"] = shown;
  else doc["frame_etag"] = nullptr;
  fillTelemetry(doc["telemetry"].to<JsonObject>(), wake, true);
  std::string body;
  serializeJson(doc, body);
  SyncResult r = call(c, "POST", "/api/device/v1/sync", &body, HTTP_TIMEOUT_MS);
  if (r.ok) {
    applog::clearErrors();
    power::ack();
  }
  return r;
}

SyncResult doEvent(net::Client& c, const char* key, logic::Press press, bool fullTelemetry) {
  JsonDocument doc;
  doc["type"] = "button";
  doc["key"] = key;
  doc["press"] = logic::pressName(press);
  String shown = shownEtagSnapshot();
  if (shown.length()) doc["frame_etag"] = shown;
  else doc["frame_etag"] = nullptr;
  fillTelemetry(doc["telemetry"].to<JsonObject>(), "button", fullTelemetry);
  std::string body;
  serializeJson(doc, body);
  LOGI("key", "%s %s", key, logic::pressName(press));
  SyncResult r = call(c, "POST", "/api/device/v1/event", &body, HTTP_TIMEOUT_MS);
  if (r.ok) power::ack();
  return r;
}

/** OTA result for the server (`event` of type `ota`); the report stays in NVS until it goes through. */
void sendOtaReport(net::Client& c) {
  ota::Report rep;
  if (!ota::takeReport(rep)) return;
  JsonDocument doc;
  doc["type"] = "ota";
  doc["status"] = rep.status;
  doc["version"] = rep.version;
  if (rep.error.length()) doc["error"] = rep.error;
  else doc["error"] = nullptr;
  String shown = shownEtagSnapshot();
  if (shown.length()) doc["frame_etag"] = shown;
  else doc["frame_etag"] = nullptr;
  fillTelemetry(doc["telemetry"].to<JsonObject>(), "other", false);
  std::string body;
  serializeJson(doc, body);
  SyncResult r = call(c, "POST", "/api/device/v1/event", &body, HTTP_TIMEOUT_MS);
  LOGI("ota", "report %s %s -> %d", rep.status, rep.version.c_str(), r.status);
  if (r.ok) {
    ota::clearReport();
    power::ack();
  }
}

/** OTA offer from the server: download and restart into the new version (report on error). */
void maybeOta(net::Client& c, const SyncResult& r) {
  // after a failure do not retry the same version right away in this run (USB) until the server gets the report
  static String failedVersion;
  static uint32_t failedAt = 0;
  if (!r.ota.valid() || r.ota.version == FW_VERSION || ota::pendingVerify()) return;
  if (r.ota.version == failedVersion && millis() - failedAt < 3600UL * 1000) return;
  String err;
  ota::install(cfg.server, cfg.token, FW_USER_AGENT, r.ota, err);  // restarts on success
  failedVersion = r.ota.version;
  failedAt = millis();
  ota::reportFailure(r.ota.version, err);
  sendOtaReport(c);
}

/** Downloads and shows the frame if it differs from the one on the display. Safe from both tasks. */
bool applyFrame(net::Client& c, const SyncResult& r, bool honorBeep = true) {
  display::lock();
  bool ok = true;
  // button mapping for the voice note (on a button wake-up it must be known without the network)
  if (r.voiceKeys >= 0 && r.voiceKeys != cfg.voiceKeys) {
    cfg.voiceKeys = (uint8_t)r.voiceKeys;
    settings::saveVoiceKeys(cfg.voiceKeys);
    LOGI("voice", "buttons with voice note: mask %d", r.voiceKeys);
  }
  if (r.initVariant >= 0 && r.initVariant != cfg.initVariant) {
    LOGI("epd", "panel init %s", r.initVariant == 1 ? "short" : "seeed");
    cfg.initVariant = r.initVariant;
    settings::saveInitVariant(cfg.initVariant);
    display::setInitVariant(cfg.initVariant == 1 ? epd::InitVariant::Short : epd::InitVariant::SeeedFull);
  }
  if (r.etag != cfg.shownEtag || r.force) {
    size_t len = 0;
    int st = c.download(r.url, display::downloadBuffer(), display::DOWNLOAD_CAP, &len, HTTP_TIMEOUT_MS);
    if (st != 200) {
      LOGE("frame", "download %s -> %d", r.etag.c_str(), st);
      ok = false;
    } else {
      LOGI("frame", "%s, %u B", r.etag.c_str(), (unsigned)len);
      String shown = display::showEif(display::downloadBuffer(), len, r.etag.c_str(), r.clean);
      if (shown.length()) {
        cfg.shownEtag = shown;
        settings::saveShownEtag(shown);
        // sound from the server (new information on the display); for a button the press already beeped
        if (honorBeep && r.tuneLen > 0) {
          hw::playTune(r.tuneHz, r.tuneMs, r.tuneLen);
        } else if (honorBeep && r.beep >= 1) {
          hw::beep(120);
          if (r.beep >= 2) {
            delay(120);
            hw::beep(120);
          }
        }
      } else {
        ok = false;
      }
    }
  }
  display::unlock();
  return ok;
}

// ── voice note ───────────────────────────────────────────────────────────────
bool isVoiceKey(int index) { return index >= 0 && index < 3 && (cfg.voiceKeys & (1 << index)); }

/** Sends the recording to the server (one retry). true = the server accepted it (201). */
bool uploadVoice(net::Client& c, const voice::Clip& clip) {
  for (int attempt = 0; attempt < 2; attempt++) {
    if (attempt) {
      delay(2000);
      if (WiFi.status() != WL_CONNECTED) net::connect(cfg.ssid, cfg.pass, WIFI_TIMEOUT_MS);
    }
    std::string out;
    int st = c.upload("/api/device/v1/voice", "audio/ogg", clip.data, clip.len, &out, VOICE_UPLOAD_TIMEOUT_MS);
    LOGI("voice", "upload %u B -> %d %s", (unsigned)clip.len, st, out.substr(0, 160).c_str());
    if (st == 201) return true;
    if (st >= 400 && st < 500) break;  // bad token, invalid recording, limit: a retry will not help
  }
  LOGE("voice", "could not send the recording");
  return false;
}

/** USB mode: record while the button is held and send right away. The display is not redrawn. */
void voiceNote(net::Client& c, int pin) {
  voice::Clip clip;
  power::phase(diag::Phase::Voice);
  // TooShort beeps a low tone, Error the error beeps (both in recordWhileHeld)
  voice::Result vr = voice::recordWhileHeld(pin, clip);
  power::phase(diag::Phase::Net);
  if (vr != voice::Result::Ok) return;
  bool ok = uploadVoice(c, clip);
  voice::freeClip(clip);
  if (!ok) voice::errorBeep();
}

/** 0 = sleep until someone presses a button. */
[[noreturn]] void sleepFor(uint32_t seconds) {
  if (seconds != 0 && seconds < 30) seconds = 30;
  if (seconds > 86400) seconds = 86400;
  lastAwakeMs = millis() - bootMs;
  LOGI("main", "awake %lu ms", (unsigned long)lastAwakeMs);
  voice::shutdown();  // microphone unpowered, I2S released
  net::disconnect();
  hw::deepSleep(seconds);
}

String hhmm(time_t t) {
  if (t < 1700000000) return "?";
  struct tm lt;
  localtime_r(&t, &lt);
  char b[8];
  snprintf(b, sizeof(b), "%02d:%02d", lt.tm_hour, lt.tm_min);
  return String(b);
}

/** Server unreachable: sleep backoff, after a few attempts a badge on the display. */
[[noreturn]] void offline() {
  if (failures == 0) offlineSince = time(nullptr);
  failures++;
  LOGI("main", "offline, attempt %lu", (unsigned long)failures);
  if (failures >= OFFLINE_BADGE_AFTER && !offlineShown) {
    screens::offlineBadge(hhmm(offlineSince).c_str());
    offlineShown = true;
    // the image is no longer what the server knows -> ask for the frame again after recovery
    cfg.shownEtag = "";
    settings::saveShownEtag("");
  }
  sleepFor(logic::backoffSeconds(failures - 1));
}

void onlineAgain() {
  if (failures) LOGI("main", "server reachable again after %lu attempts", (unsigned long)failures);
  failures = 0;
  offlineShown = false;
}

bool portalComboHeld();

// ── pairing ──────────────────────────────────────────────────────────────────
void pairFlow() {
  net::Client c;
  c.begin(cfg.server, "", FW_USER_AGENT);
  char code[7];
  snprintf(code, sizeof(code), "%06lu", (unsigned long)(esp_random() % 1000000));
  LOGI("pair", "code %s, server %s", code, cfg.server.c_str());
  screens::pairCode(code, cfg.server);

  JsonDocument doc;
  doc["mac"] = WiFi.macAddress();
  doc["model"] = "e1002";
  doc["fw"] = FW_VERSION;
  doc["code"] = code;
  std::string body;
  serializeJson(doc, body);

  uint32_t start = millis();
  int notEink = 0;
  while (millis() - start < PAIR_TIMEOUT_MS) {
    // KEY1 + KEY2 opens setup even during pairing (e.g. a wrong server address)
    if (hw::keyDown(pins::KEY1) && hw::keyDown(pins::KEY2) && portalComboHeld()) {
      hw::beep(150);
      portal::run(cfg, "Setup started with the buttons.");
    }
    std::string out;
    int st = c.request("POST", "/api/device/v1/pair", &body, &out, HTTP_TIMEOUT_MS);
    JsonDocument res;
    bool json = !deserializeJson(res, out);
    LOGI("pair", "-> %d %s", st, res["status"] | "");
    // the server responds, but not as eink (404, HTML, …): wrong address in setup
    if (st > 0 && st != 200 && st != 202 && st != 429 && (st == 404 || !json)) {
      if (++notEink >= 3) {
        String why = "Server " + cfg.server + " does not support pairing (HTTP " + String(st) + "). Check the server address.";
        portal::run(cfg, why.c_str());
      }
    } else if (st < 0 && WiFi.status() == WL_CONNECTED) {
      // Wi-Fi works, the server does not: wrong address, port or http/https
      if (++notEink >= 6) {
        String why = "Server " + cfg.server + " is unreachable (network or TLS error). Check the address, port and http/https.";
        portal::run(cfg, why.c_str());
      }
    } else {
      notEink = 0;
    }
    if (st == 200 && res["token"].is<const char*>()) {
      cfg.token = res["token"].as<String>();
      cfg.deviceId = res["device_id"].as<String>();
      cfg.shownEtag = "";
      settings::save(cfg);
      LOGI("pair", "paired, device %s", cfg.deviceId.c_str());
      hw::beep(80);
      hw::beep(80);
      return;
    }
    uint32_t waitMs = st == 202 ? (uint32_t)(res["retry_s"] | 3) * 1000 : st == 429 ? 15000 : 5000;
    if (st < 0 && WiFi.status() != WL_CONNECTED) net::connect(cfg.ssid, cfg.pass, WIFI_TIMEOUT_MS);
    delay(waitMs < 2000 ? 2000 : waitMs);
  }
  screens::message("Pairing expired", "Nobody confirmed the code within 15 minutes. Press any button and try again.", gfx::RED);
  sleepFor(0);
}

// ── USB mode ─────────────────────────────────────────────────────────────────
void buttonTask(void*) {
  net::Client c;
  c.begin(cfg.server, cfg.token, FW_USER_AGENT);
  logic::ButtonClassifier cls[3];
  bool prev[3] = {};
  for (;;) {
    uint32_t now = millis();
    for (int i = 0; i < 3; i++) {
      bool down = hw::keyDown(KEY_PINS[i]);
      if (down && !prev[i]) hw::blink(1, 40);  // instant feedback, a refresh takes ~20 s
      prev[i] = down;
      logic::Press p = cls[i].update(down, now);
      if (p == logic::Press::None) continue;
      if (p == logic::Press::Long && isVoiceKey(i)) {
        // push-to-talk: the classifier stays in the "long" state and consumes the release itself
        voiceNote(c, KEY_PINS[i]);
        continue;
      }
      hw::beep(40);
      SyncResult r = doEvent(c, KEY_NAMES[i], p, false);
      if (r.ok) applyFrame(c, r, false);
      else if (r.status == 401) ESP.restart();
    }
    vTaskDelay(pdMS_TO_TICKS(5));
  }
}

/** Stays online; returns when the server switches to sleep (e.g. USB unplugged). */
uint32_t stayLoop(net::Client& c) {
  LOGI("stay", "USB mode: long-poll");
  TaskHandle_t keys = nullptr;
  // the TLS handshake needs a large stack
  xTaskCreatePinnedToCore(buttonTask, "keys", 16384, nullptr, 2, &keys, 1);
  uint32_t lastFull = millis(), lastUsb = millis();
  uint32_t netFails = 0;
  for (;;) {
    if (millis() - lastUsb > STAY_USB_CHECK_MS) {
      lastUsb = millis();
      bool u = hw::usbPresent();
      if (u != usbNow) {
        LOGI("stay", "USB %s", u ? "connected" : "disconnected");
        usbNow = u;
        lastFull = 0;  // tell the server right away
      }
    }
    SyncResult r;
    if (millis() - lastFull > STAY_FULL_SYNC_MS || lastFull == 0) {
      r = doSync(c, "wait");
      lastFull = millis();
    } else {
      String shown = shownEtagSnapshot();
      String path = "/api/device/v1/wait?etag=" + (shown.length() ? shown : String("0000000000000000")) + "&max_s=50";
      r = call(c, "GET", path, nullptr, 65000);
    }
    if (!r.ok) {
      if (r.status == 401) ESP.restart();
      netFails++;
      if (WiFi.status() != WL_CONNECTED) net::connect(cfg.ssid, cfg.pass, WIFI_TIMEOUT_MS);
      delay(logic::backoffSeconds(netFails - 1) * 1000 / 4);  // faster on USB: 15 s … 15 min
      continue;
    }
    netFails = 0;
    applyFrame(c, r);
    maybeOta(c, r);
    if (!r.stay) {
      if (keys) vTaskDelete(keys);
      return r.nextWakeS;
    }
  }
}

// ── the button that woke the device ─────────────────────────────────────────
logic::Press classifyWakePress(int pin) {
  logic::ButtonClassifier b;
  b.startPressed(millis());
  uint32_t until = millis() + 2500;
  while (millis() < until) {
    logic::Press p = b.update(hw::keyDown(pin), millis());
    if (p != logic::Press::None) return p;
    delay(5);
  }
  return logic::Press::Short;
}

bool portalComboHeld() {
  // KEY1 + KEY2 (middle + left) held for 3 s at start = Wi-Fi setup
  uint32_t until = millis() + 3000;
  while (millis() < until) {
    if (!hw::keyDown(pins::KEY1) || !hw::keyDown(pins::KEY2)) return false;
    delay(20);
  }
  return true;
}

}  // namespace

void setup() {
  bootMs = millis();
  hw::begin();
  Serial.begin(115200);
  setenv("TZ", TZ_CET, 1);
  tzset();
  // battery and reset cause right at the start: resting voltage still without Wi-Fi and panel
  usbNow = hw::usbPresent();
  power::begin(usbNow);
  hw::setBeforeSleep(power::beforeSleep);
  settings::load(cfg);
  // OTA in progress: unverified new version or return to the previous one (may restart)
  ota::bootCheck();
  const char* wake = hw::wakeReason();
  LOGI("main", "eink %s, boot #%lu, reset %s, wake-up %s, server %s, paired %d", FW_VERSION,
       (unsigned long)power::bootCount(), diag::resetName(power::resetReason()), wake, cfg.server.c_str(), cfg.paired());
  display::begin(cfg.initVariant == 1 ? epd::InitVariant::Short : epd::InitVariant::SeeedFull);

  int wakeKey = hw::wakeKey();
  if (hw::keyDown(pins::KEY1) && hw::keyDown(pins::KEY2) && portalComboHeld()) {
    hw::beep(150);
    portal::run(cfg, "Setup started with the buttons.");
  }
  logic::Press press = logic::Press::None;
  const char* pressKey = nullptr;
  voice::Clip clip;  // voice note recorded right after the wake-up (still without Wi-Fi)
  if (wakeKey >= 0) {
    hw::blink(1, 40);
    press = classifyWakePress(wakeKey);
    int index = -1;
    for (int i = 0; i < 3; i++)
      if (KEY_PINS[i] == wakeKey) index = i;
    if (index >= 0) pressKey = KEY_NAMES[index];
    if (press == logic::Press::Long && isVoiceKey(index)) {
      // record separately, then a normal sync: shows the note with the transcript and plays the new-information sound
      power::phase(diag::Phase::Voice);
      voice::recordWhileHeld(wakeKey, clip);
      power::phase(diag::Phase::Boot);
      press = logic::Press::None;
      pressKey = nullptr;
    } else {
      hw::beep(40);
    }
  }

  if (!cfg.hasWifi()) portal::run(cfg, "The display has no Wi-Fi set up yet.");
  usbNow = hw::usbPresent();
  power::phase(diag::Phase::Wifi);
  if (!net::connect(cfg.ssid, cfg.pass, WIFI_TIMEOUT_MS)) {
    if (clip.data) voice::errorBeep();  // the recording is lost
    if (!cfg.paired() && strcmp(wake, "power_on") == 0) portal::run(cfg, "Could not connect to Wi-Fi. Check the network name and password.");
    offline();
  }
  power::phase(diag::Phase::Net);
  if (!cfg.paired()) pairFlow();

  net::Client c;
  c.begin(cfg.server, cfg.token, FW_USER_AGENT);
  if (clip.data) {
    bool sent = uploadVoice(c, clip);
    voice::freeClip(clip);
    if (!sent) voice::errorBeep();
  }
  SyncResult r = (press != logic::Press::None && pressKey) ? doEvent(c, pressKey, press, true) : doSync(c, wake);
  // an unverified new version must not fall asleep right away (the bootloader would roll it back on wake-up):
  // a few attempts within the same boot, then offline -> sleep -> rollback
  for (int attempt = 1; !r.ok && r.status != 401 && ota::pendingVerify() && attempt <= OTA_VERIFY_RETRIES; attempt++) {
    LOGI("ota", "verification: sync failed, attempt %d/%d in %lu s", attempt, OTA_VERIFY_RETRIES, (unsigned long)(OTA_VERIFY_DELAY_MS / 1000));
    delay(OTA_VERIFY_DELAY_MS);
    if (WiFi.status() != WL_CONNECTED) net::connect(cfg.ssid, cfg.pass, WIFI_TIMEOUT_MS);
    r = doSync(c, wake);
  }
  if (!r.ok) {
    if (r.status == 401) {
      LOGI("main", "invalid token (device revoked) -> new pairing");
      settings::clearToken();
      ESP.restart();
    }
    offline();
  }
  onlineAgain();
  bool shownOk = applyFrame(c, r, press == logic::Press::None);
  if (ota::pendingVerify() && !shownOk) {
    // could not download/show the frame: once more, otherwise rollback at the next boot
    r = doSync(c, wake);
    shownOk = r.ok && applyFrame(c, r);
  }
  if (ota::pendingVerify() && shownOk) ota::markValid();
  sendOtaReport(c);
  maybeOta(c, r);

  uint32_t next = r.nextWakeS;
  if (r.stay) next = stayLoop(c);
  sleepFor(next);
}

void loop() {}

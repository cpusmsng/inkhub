#include "settings.h"

#include <Preferences.h>

#include "log.h"

namespace {
constexpr const char* NS = "eink";
String errors[5];
int errorCount = 0;
}  // namespace

namespace settings {

void load(Settings& s) {
  Preferences p;
  p.begin(NS, true);
  s.ssid = p.getString("ssid", "");
  s.pass = p.getString("pass", "");
  s.server = p.getString("server", "https://inkhub.example.com");
  s.token = p.getString("token", "");
  s.deviceId = p.getString("device", "");
  s.shownEtag = p.getString("shown", "");
  s.initVariant = p.getUChar("init", 0);
  s.voiceKeys = p.getUChar("vkeys", 1);  // default: green (KEY0) long press
  p.end();
}

void save(const Settings& s) {
  Preferences p;
  p.begin(NS, false);
  p.putString("ssid", s.ssid);
  p.putString("pass", s.pass);
  p.putString("server", s.server);
  p.putString("token", s.token);
  p.putString("device", s.deviceId);
  p.putString("shown", s.shownEtag);
  p.putUChar("init", s.initVariant);
  p.end();
}

void saveInitVariant(uint8_t v) {
  Preferences p;
  p.begin(NS, false);
  p.putUChar("init", v);
  p.end();
}

void saveVoiceKeys(uint8_t mask) {
  Preferences p;
  p.begin(NS, false);
  p.putUChar("vkeys", mask);
  p.end();
}

void saveShownEtag(const String& etag) {
  Preferences p;
  p.begin(NS, false);
  p.putString("shown", etag);
  p.end();
}

void clearToken() {
  Preferences p;
  p.begin(NS, false);
  p.remove("token");
  p.remove("device");
  p.remove("shown");
  p.end();
}

void clearAll() {
  Preferences p;
  p.begin(NS, false);
  p.clear();
  p.end();
}

}  // namespace settings

namespace applog {
void error(const char* msg) {
  if (errorCount == 5) {
    for (int i = 1; i < 5; i++) errors[i - 1] = errors[i];
    errorCount = 4;
  }
  errors[errorCount++] = String(msg).substring(0, 190);
}
int recentErrors(String* out, int max) {
  int n = errorCount < max ? errorCount : max;
  for (int i = 0; i < n; i++) out[i] = errors[i];
  return n;
}
void clearErrors() { errorCount = 0; }
}  // namespace applog

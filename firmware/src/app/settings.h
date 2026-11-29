// Persistent settings in NVS (survive power loss and OTA).
#pragma once

#include <Arduino.h>

struct Settings {
  String ssid;
  String pass;
  String server = "https://inkhub.example.com";
  String token;
  String deviceId;
  /** etag of the frame actually on the display ("" = unknown) */
  String shownEtag;
  uint8_t initVariant = 0;  // 0 = SeeedFull, 1 = Short
  /** buttons with a voice note on long press (bit i = KEYi), from sync `voice_keys` */
  uint8_t voiceKeys = 1;

  bool hasWifi() const { return ssid.length() > 0; }
  bool paired() const { return token.length() > 0; }
};

namespace settings {
void load(Settings& s);
void save(const Settings& s);
void saveShownEtag(const String& etag);
void saveInitVariant(uint8_t v);
void saveVoiceKeys(uint8_t mask);
void clearToken();
void clearAll();
}  // namespace settings

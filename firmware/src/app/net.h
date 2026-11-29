// Wi-Fi and HTTP(S) client. TLS verifies certificates via esp_crt_bundle (never setInsecure).
#pragma once

#include <Arduino.h>
#include <esp_http_client.h>

#include <string>

namespace net {

/** Connect with channel and BSSID cached in RTC memory (fast wake-up). */
bool connect(const String& ssid, const String& pass, uint32_t timeoutMs);
void disconnect();
int rssi();

/**
 * One HTTP client per server, with keep-alive: sync and the frame download share one
 * TLS connection. Not thread-safe – each task has its own client.
 */
class Client {
 public:
  ~Client() { end(); }
  bool begin(const String& base, const String& token, const char* userAgent);
  void end();
  /** Returns the HTTP status or -1 on a network error. Response body into `out`. */
  int request(const char* method, const String& path, const std::string* body, std::string* out, int timeoutMs);
  /** POST of a binary body (e.g. voice note audio/ogg). Returns the HTTP status or -1. */
  int upload(const String& path, const char* contentType, const uint8_t* data, size_t len, std::string* out, int timeoutMs);
  /** Downloads the body into `buf` (max `cap`). Returns the HTTP status or -1. */
  int download(const String& path, uint8_t* buf, size_t cap, size_t* len, int timeoutMs);

  struct Sink {
    uint8_t* buf = nullptr;
    size_t cap = 0;
    size_t len = 0;
    bool overflow = false;
    std::string* str = nullptr;
  };

 private:
  int perform(const char* method, const String& path, const char* body, size_t len, const char* contentType, int timeoutMs);
  esp_http_client_handle_t h_ = nullptr;
  String base_;
  String auth_;
  Sink sink_;
};

}  // namespace net

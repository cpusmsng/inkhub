#include "net.h"

#include <WiFi.h>
#include <esp_crt_bundle.h>

#include "log.h"

namespace net {

namespace {
RTC_DATA_ATTR uint8_t cachedBssid[6];
RTC_DATA_ATTR int32_t cachedChannel = 0;

esp_err_t onEvent(esp_http_client_event_t* e) {
  if (e->event_id != HTTP_EVENT_ON_DATA || !e->user_data) return ESP_OK;
  auto* s = static_cast<Client::Sink*>(e->user_data);
  if (s->str) {
    s->str->append(static_cast<const char*>(e->data), e->data_len);
  } else if (s->buf) {
    if (s->len + e->data_len > s->cap) {
      s->overflow = true;
    } else {
      memcpy(s->buf + s->len, e->data, e->data_len);
      s->len += e->data_len;
    }
  }
  return ESP_OK;
}
}  // namespace

bool connect(const String& ssid, const String& pass, uint32_t timeoutMs) {
  WiFi.persistent(false);
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);
  uint32_t t0 = millis();

  auto waitFor = [](uint32_t ms) {
    uint32_t end = millis() + ms;
    while (millis() < end) {
      if (WiFi.status() == WL_CONNECTED) return true;
      delay(20);
    }
    return false;
  };

  if (cachedChannel > 0) {
    WiFi.begin(ssid.c_str(), pass.c_str(), cachedChannel, cachedBssid, true);
    if (waitFor(timeoutMs / 2)) {
      LOGI("wifi", "connected (cached channel %ld) in %lu ms, RSSI %d", (long)cachedChannel, (unsigned long)(millis() - t0), WiFi.RSSI());
      return true;
    }
    LOGI("wifi", "cache missed, full scan");
    WiFi.disconnect();
    cachedChannel = 0;
  }
  WiFi.begin(ssid.c_str(), pass.c_str());
  if (!waitFor(timeoutMs)) {
    LOGE("wifi", "not connected to '%s' (status %d)", ssid.c_str(), (int)WiFi.status());
    return false;
  }
  cachedChannel = WiFi.channel();
  memcpy(cachedBssid, WiFi.BSSID(), 6);
  LOGI("wifi", "connected in %lu ms, channel %ld, RSSI %d, IP %s", (unsigned long)(millis() - t0), (long)cachedChannel,
       WiFi.RSSI(), WiFi.localIP().toString().c_str());
  return true;
}

void disconnect() {
  WiFi.disconnect(true);
  WiFi.mode(WIFI_OFF);
}

int rssi() { return WiFi.status() == WL_CONNECTED ? WiFi.RSSI() : 0; }

bool Client::begin(const String& base, const String& token, const char* userAgent) {
  end();
  base_ = base;
  while (base_.endsWith("/")) base_.remove(base_.length() - 1);
  auth_ = token.length() ? "Bearer " + token : "";
  String url = base_ + "/api/health";
  esp_http_client_config_t cfg = {};
  cfg.url = url.c_str();
  cfg.event_handler = onEvent;
  cfg.user_data = &sink_;
  cfg.crt_bundle_attach = esp_crt_bundle_attach;
  cfg.keep_alive_enable = true;
  cfg.timeout_ms = 15000;
  cfg.buffer_size = 4096;
  cfg.buffer_size_tx = 2048;
  cfg.user_agent = userAgent;
  h_ = esp_http_client_init(&cfg);
  return h_ != nullptr;
}

void Client::end() {
  if (h_) {
    esp_http_client_cleanup(h_);
    h_ = nullptr;
  }
}

int Client::perform(const char* method, const String& path, const char* body, size_t len, const char* contentType, int timeoutMs) {
  if (!h_) return -1;
  String url = base_ + path;
  esp_http_client_set_url(h_, url.c_str());
  esp_http_client_set_timeout_ms(h_, timeoutMs);
  if (auth_.length()) esp_http_client_set_header(h_, "Authorization", auth_.c_str());
  if (strcmp(method, "POST") == 0) {
    esp_http_client_set_method(h_, HTTP_METHOD_POST);
    esp_http_client_set_header(h_, "Content-Type", contentType ? contentType : "application/json");
    esp_http_client_set_post_field(h_, body ? body : "", body ? (int)len : 0);
  } else {
    esp_http_client_set_method(h_, HTTP_METHOD_GET);
    esp_http_client_delete_header(h_, "Content-Type");
    esp_http_client_set_post_field(h_, nullptr, 0);
  }
  esp_err_t err = esp_http_client_perform(h_);
  if (err != ESP_OK) {
    LOGE("http", "%s %s: %s", method, path.c_str(), esp_err_to_name(err));
    // after an error drop the connection, the next attempt starts clean
    esp_http_client_close(h_);
    return -1;
  }
  return esp_http_client_get_status_code(h_);
}

int Client::request(const char* method, const String& path, const std::string* body, std::string* out, int timeoutMs) {
  sink_ = Sink{};
  std::string local;
  sink_.str = out ? out : &local;
  sink_.str->clear();
  int status = perform(method, path, body ? body->data() : nullptr, body ? body->size() : 0, nullptr, timeoutMs);
  sink_ = Sink{};
  return status;
}

int Client::upload(const String& path, const char* contentType, const uint8_t* data, size_t len, std::string* out, int timeoutMs) {
  sink_ = Sink{};
  std::string local;
  sink_.str = out ? out : &local;
  sink_.str->clear();
  int status = perform("POST", path, reinterpret_cast<const char*>(data), len, contentType, timeoutMs);
  sink_ = Sink{};
  return status;
}

int Client::download(const String& path, uint8_t* buf, size_t cap, size_t* len, int timeoutMs) {
  sink_ = Sink{};
  sink_.buf = buf;
  sink_.cap = cap;
  int status = perform("GET", path, nullptr, 0, nullptr, timeoutMs);
  *len = sink_.len;
  bool overflow = sink_.overflow;
  sink_ = Sink{};
  if (overflow) {
    LOGE("http", "frame larger than %u B", (unsigned)cap);
    return -1;
  }
  return status;
}

}  // namespace net

#include "screens.h"

#include <WiFi.h>
#include <qrcode.h>  // esp_qrcode (ESP-IDF component in the Arduino core)

#include "display.h"
#include "font_data.h"
#include "version.h"

namespace screens {

namespace {
// esp_qrcode_generate calls the callback without user_data -> parameters via statics
gfx::Canvas* qrCanvas = nullptr;
int qrX = 0, qrY = 0, qrSize = 0;

void drawQr(esp_qrcode_handle_t q) {
  int n = esp_qrcode_get_size(q);
  int scale = qrSize / (n + 4);
  if (scale < 1) scale = 1;
  int total = (n + 4) * scale;
  qrCanvas->rect(qrX, qrY, total, total, gfx::WHITE);
  for (int y = 0; y < n; y++)
    for (int x = 0; x < n; x++)
      if (esp_qrcode_get_module(q, x, y)) qrCanvas->rect(qrX + (x + 2) * scale, qrY + (y + 2) * scale, scale, scale, gfx::BLACK);
}

void qr(gfx::Canvas& c, int x, int y, int size, const char* text) {
  qrCanvas = &c;
  qrX = x;
  qrY = y;
  qrSize = size;
  esp_qrcode_config_t cfg = ESP_QRCODE_CONFIG_DEFAULT();
  cfg.display_func = drawQr;
  cfg.max_qrcode_version = 6;
  esp_qrcode_generate(&cfg, text);
}

void header(gfx::Canvas& c, const char* title) {
  c.rect(0, 0, c.width(), 72, gfx::BLACK);
  c.text(FONT_TITLE, 32, 14, title, gfx::WHITE);
}

void footer(gfx::Canvas& c) {
  char buf[64];
  snprintf(buf, sizeof(buf), "eink %s · %s", FW_VERSION, WiFi.macAddress().c_str());
  c.rect(32, c.height() - 52, c.width() - 64, 2, gfx::BLACK);
  c.text(FONT_TEXT, 32, c.height() - 44, buf, gfx::BLACK);
}
}  // namespace

void portal(const String& apName) {
  display::lock();
  gfx::Canvas c = display::canvas();
  c.fill(gfx::WHITE);
  header(c, "Display setup");
  c.text(FONT_TEXT, 32, 104, "1. Connect your phone to Wi-Fi", gfx::BLACK);
  c.text(FONT_TITLE, 56, 140, apName.c_str(), gfx::BLUE);
  c.text(FONT_TEXT, 32, 206, "   (or scan the QR code on the right)", gfx::BLACK);
  c.text(FONT_TEXT, 32, 252, "2. The setup page opens; if not,", gfx::BLACK);
  c.text(FONT_TEXT, 32, 286, "   open http://192.168.4.1", gfx::BLACK);
  c.text(FONT_TEXT, 32, 332, "3. Choose your home Wi-Fi and save", gfx::BLACK);
  String wifiQr = "WIFI:S:" + apName + ";T:nopass;;";
  qr(c, 540, 96, 232, wifiQr.c_str());
  footer(c);
  display::showBuffer();
  display::unlock();
}

void pairCode(const char* code, const String& server) {
  display::lock();
  gfx::Canvas c = display::canvas();
  c.fill(gfx::WHITE);
  header(c, "Pairing");
  char spaced[8];
  snprintf(spaced, sizeof(spaced), "%.3s %.3s", code, code + 3);
  c.text(FONT_BIG, c.width() / 2, 104, spaced, gfx::BLACK, gfx::CENTER);
  String host = server;
  host.replace("https://", "");
  host.replace("http://", "");
  String line = "On " + host + " open Devices";
  c.text(FONT_TEXT, c.width() / 2, 290, line.c_str(), gfx::BLACK, gfx::CENTER);
  c.text(FONT_TEXT, c.width() / 2, 326, "and enter this code under \"Add device\".", gfx::BLACK, gfx::CENTER);
  c.text(FONT_TEXT, c.width() / 2, 372, "The code is valid for 15 minutes.", gfx::RED, gfx::CENTER);
  footer(c);
  display::showBuffer();
  display::unlock();
}

void message(const char* title, const char* text, uint8_t accent) {
  display::lock();
  gfx::Canvas c = display::canvas();
  c.fill(gfx::WHITE);
  header(c, title);
  c.rect(32, 104, 12, 200, accent);
  c.textBox(FONT_TEXT, 64, 104, c.width() - 96, 8, text, gfx::BLACK);
  footer(c);
  display::showBuffer();
  display::unlock();
}

void offlineBadge(const char* since) {
  display::lock();
  if (!display::loadLast()) {
    display::unlock();
    message("Offline", "The server is unreachable. I will try again.", gfx::RED);
    return;
  }
  gfx::Canvas c = display::canvas();
  char buf[40];
  snprintf(buf, sizeof(buf), "offline since %s", since);
  int w = gfx::Canvas::textWidth(FONT_TEXT, buf) + 28;
  int h = FONT_TEXT.lineHeight + 14;
  int x = c.width() - w - 8, y = c.height() - h - 8;
  c.rect(x, y, w, h, gfx::RED);
  c.text(FONT_TEXT, x + 14, y + 7, buf, gfx::WHITE);
  display::showBuffer();
  display::unlock();
}

}  // namespace screens

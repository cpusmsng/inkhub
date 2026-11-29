#include "portal.h"

#include <DNSServer.h>
#include <WebServer.h>
#include <WiFi.h>

#include "hw.h"
#include "log.h"
#include "screens.h"

namespace portal {

namespace {
// after 15 min without saving the device goes to sleep (the AP must not run forever on battery)
constexpr uint32_t PORTAL_TIMEOUT_MS = 15 * 60 * 1000;

String esc(const String& s) {
  String o;
  for (char ch : s) {
    if (ch == '<') o += "&lt;";
    else if (ch == '>') o += "&gt;";
    else if (ch == '&') o += "&amp;";
    else if (ch == '"') o += "&quot;";
    else o += ch;
  }
  return o;
}

String page(const Settings& s, const String& networks, const char* note) {
  String h;
  h.reserve(4096);
  h += F("<!doctype html><html lang=en><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'>"
         "<title>eink – setup</title><style>body{font:16px system-ui,sans-serif;margin:0;padding:20px;background:#f6f5f1;color:#1c1b18}"
         "main{max-width:420px;margin:auto}h1{font-size:20px}label{display:block;margin:14px 0 4px;font-size:14px;color:#5b584f}"
         "input,select{width:100%;box-sizing:border-box;height:44px;padding:0 10px;border:1px solid #d4d1c7;border-radius:10px;font:inherit;background:#fff}"
         "button{margin-top:20px;width:100%;height:48px;border:0;border-radius:10px;background:#0e7a52;color:#fff;font:600 16px system-ui}"
         ".n{background:#fdf4e3;border:1px solid #ecc98a;padding:10px;border-radius:10px;margin-bottom:10px}small{color:#8d897f}</style><main>"
         "<h1>Display setup</h1>");
  if (note && *note) h += "<p class=n>" + esc(note) + "</p>";
  h += F("<form method=post action=/save><label>Wi-Fi network</label><input name=ssid list=nets required value='");
  h += esc(s.ssid);
  h += F("'><datalist id=nets>");
  h += networks;
  h += F("</datalist><label>Wi-Fi password</label><input name=pass type=password autocomplete=off placeholder='");
  h += s.pass.length() ? F("(unchanged)") : F("");
  h += F("'><label>Server</label><input name=server type=url required value='");
  h += esc(s.server);
  h += F("'><small>The address of your inkhub server, e.g. https://inkhub.example.com. A local dev server is http:// (no s) with a port.</small>"
         "<button>Save and restart</button></form><p><small>After saving, the display connects to the network and shows a pairing code.</small></p></main></html>");
  return h;
}
}  // namespace

String apName() {
  uint8_t mac[6];
  WiFi.macAddress(mac);
  char b[16];
  snprintf(b, sizeof(b), "eink-%02X%02X", mac[4], mac[5]);
  return String(b);
}

void run(Settings& s, const char* reason) {
  LOGI("portal", "start (%s)", reason);
  WiFi.mode(WIFI_AP_STA);
  int n = WiFi.scanNetworks();
  String networks;
  for (int i = 0; i < n; i++) networks += "<option value='" + esc(WiFi.SSID(i)) + "'>";
  WiFi.scanDelete();

  String ap = apName();
  WiFi.softAP(ap.c_str());
  delay(100);
  IPAddress ip = WiFi.softAPIP();
  DNSServer dns;
  dns.start(53, "*", ip);
  WebServer web(80);

  bool saved = false;
  web.on("/", HTTP_GET, [&]() { web.send(200, "text/html; charset=utf-8", page(s, networks, reason)); });
  web.on("/save", HTTP_POST, [&]() {
    String ssid = web.arg("ssid");
    String server = web.arg("server");
    ssid.trim();
    server.trim();
    while (server.endsWith("/")) server.remove(server.length() - 1);
    if (!ssid.length() || !(server.startsWith("https://") || server.startsWith("http://"))) {
      web.send(400, "text/html; charset=utf-8", page(s, networks, "Fill in the Wi-Fi network and the server (https://…)."));
      return;
    }
    if (web.arg("pass").length() || ssid != s.ssid) s.pass = web.arg("pass");
    if (server != s.server) {
      // a different server = a different device in its DB, the token is not valid there
      s.token = "";
      s.deviceId = "";
      s.shownEtag = "";
    }
    s.ssid = ssid;
    s.server = server;
    settings::save(s);
    web.send(200, "text/html; charset=utf-8",
             "<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width'>"
             "<p style='font:18px system-ui;padding:24px'>Saved. The display restarts and connects to the network.</p>");
    saved = true;
  });
  // captive portal: redirect everything else (generate_204, hotspot-detect, …) to the form
  web.onNotFound([&]() {
    web.sendHeader("Location", "http://" + ip.toString() + "/", true);
    web.send(302, "text/plain", "");
  });
  web.begin();

  screens::portal(ap);
  LOGI("portal", "AP %s, http://%s", ap.c_str(), ip.toString().c_str());

  uint32_t start = millis();
  while (!saved && millis() - start < PORTAL_TIMEOUT_MS) {
    dns.processNextRequest();
    web.handleClient();
    delay(2);
  }
  if (saved) {
    delay(800);
    ESP.restart();
  }
  LOGI("portal", "timeout without saving, sleeping (wake with a button)");
  hw::deepSleep(0);
}

}  // namespace portal

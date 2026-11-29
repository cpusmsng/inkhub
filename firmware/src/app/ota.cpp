#include "ota.h"

#include <Preferences.h>
#include <esp_crt_bundle.h>
#include <esp_http_client.h>
#include <esp_ota_ops.h>
#include <mbedtls/sha256.h>

#include "log.h"
#include "logic.h"
#include "version.h"

// Otherwise Arduino would mark a new version valid right at start (initArduino). We do the
// verification ourselves only after a successful sync and frame display.
extern "C" bool verifyRollbackLater() { return true; }

namespace ota {

namespace {
constexpr const char* NS = "ota";
/** Safety net without IDF rollback: after this many unconfirmed boots back to the previous version. */
constexpr uint32_t MAX_BOOTS = 3;
constexpr size_t CHUNK = 4096;

bool idfPending = false;  // the bootloader waits for confirmation (ESP_OTA_IMG_PENDING_VERIFY)
bool pending = false;     // an unverified new version is running

void saveReport(const char* status, const String& version, const String& error) {
  Preferences p;
  p.begin(NS, false);
  p.putString("rep", status);
  p.putString("repv", version);
  p.putString("repe", error.substring(0, 190));
  p.end();
}
}  // namespace

void bootCheck() {
  const esp_partition_t* running = esp_ota_get_running_partition();
  esp_ota_img_states_t st;
  idfPending = esp_ota_get_state_partition(running, &st) == ESP_OK && st == ESP_OTA_IMG_PENDING_VERIFY;

  Preferences p;
  p.begin(NS, false);
  String ver = p.getString("ver", "");
  uint32_t boots = p.getUInt("boots", 0);
  if (ver.length() && ver == FW_VERSION) p.putUInt("boots", ++boots);
  p.end();

  switch (logic::otaBootAction(ver.c_str(), FW_VERSION, boots, MAX_BOOTS)) {
    case logic::OtaBoot::None:
      // e.g. flashed another way with rollback: confirmed after sync just like after OTA
      pending = idfPending;
      break;
    case logic::OtaBoot::Verify:
      pending = true;
      LOGI("ota", "new version %s, verifying (boot %lu/%lu, bootloader rollback %d)", FW_VERSION, (unsigned long)boots,
           (unsigned long)MAX_BOOTS, idfPending);
      break;
    case logic::OtaBoot::Rollback: {
      LOGE("ota", "%s not confirmed after %lu boots, back to the previous slot", FW_VERSION, (unsigned long)boots - 1);
      if (idfPending) esp_ota_mark_app_invalid_rollback_and_reboot();
      const esp_partition_t* prev = esp_ota_get_next_update_partition(nullptr);
      if (prev && esp_ota_set_boot_partition(prev) == ESP_OK) esp_restart();
      // the previous slot is not valid: we stay on the new version
      LOGE("ota", "previous slot is not valid, staying on %s", FW_VERSION);
      pending = false;
      break;
    }
    case logic::OtaBoot::RolledBack: {
      LOGE("ota", "update to %s failed, running %s", ver.c_str(), FW_VERSION);
      saveReport("rolled_back", ver, "the new version did not start or did not confirm a sync");
      Preferences q;
      q.begin(NS, false);
      q.remove("ver");
      q.remove("boots");
      q.end();
      break;
    }
  }
}

bool pendingVerify() { return pending; }

void markValid() {
  if (!pending) return;
  if (idfPending) {
    esp_err_t err = esp_ota_mark_app_valid_cancel_rollback();
    if (err != ESP_OK) LOGE("ota", "mark valid: %s", esp_err_to_name(err));
    idfPending = false;
  }
  pending = false;
  Preferences p;
  p.begin(NS, false);
  bool wasOta = p.getString("ver", "") == FW_VERSION;
  p.remove("ver");
  p.remove("boots");
  p.end();
  if (wasOta) saveReport("ok", FW_VERSION, "");
  LOGI("ota", "version %s confirmed", FW_VERSION);
}

bool takeReport(Report& out) {
  Preferences p;
  p.begin(NS, true);
  String st = p.getString("rep", "");
  out.version = p.getString("repv", "");
  out.error = p.getString("repe", "");
  p.end();
  if (st == "ok") out.status = "ok";
  else if (st == "failed") out.status = "failed";
  else if (st == "rolled_back") out.status = "rolled_back";
  else return false;
  return true;
}

void clearReport() {
  Preferences p;
  p.begin(NS, false);
  p.remove("rep");
  p.remove("repv");
  p.remove("repe");
  p.end();
}

void reportFailure(const String& version, const String& error) { saveReport("failed", version, error); }

bool install(const String& base, const String& token, const char* userAgent, const Offer& offer, String& error) {
  if (!offer.valid()) {
    error = "invalid offer";
    return false;
  }
  // only from our own server (relative path), never from a foreign address
  if (!offer.url.startsWith("/")) {
    error = "url outside the server";
    return false;
  }
  const esp_partition_t* target = esp_ota_get_next_update_partition(nullptr);
  if (!target || offer.size > target->size) {
    error = "firmware does not fit into the slot";
    return false;
  }
  String b = base;
  while (b.endsWith("/")) b.remove(b.length() - 1);
  String url = b + offer.url;
  String auth = "Bearer " + token;
  LOGI("ota", "%s -> %s: %s (%lu B) into %s", FW_VERSION, offer.version.c_str(), url.c_str(), (unsigned long)offer.size, target->label);

  esp_http_client_config_t cfg = {};
  cfg.url = url.c_str();
  cfg.crt_bundle_attach = esp_crt_bundle_attach;
  cfg.timeout_ms = 30000;
  cfg.buffer_size = CHUNK;
  cfg.buffer_size_tx = 2048;
  cfg.user_agent = userAgent;
  esp_http_client_handle_t h = esp_http_client_init(&cfg);
  if (!h) {
    error = "http init";
    return false;
  }
  esp_http_client_set_header(h, "Authorization", auth.c_str());

  uint8_t* buf = static_cast<uint8_t*>(malloc(CHUNK));
  esp_ota_handle_t oh = 0;
  bool begun = false;
  bool ok = false;
  mbedtls_sha256_context sha;
  mbedtls_sha256_init(&sha);
  uint32_t total = 0;
  uint32_t t0 = millis();
  do {
    if (!buf) {
      error = "out of memory";
      break;
    }
    esp_err_t err = esp_http_client_open(h, 0);
    if (err != ESP_OK) {
      error = String("connection: ") + esp_err_to_name(err);
      break;
    }
    int64_t len = esp_http_client_fetch_headers(h);
    int status = esp_http_client_get_status_code(h);
    if (status != 200) {
      error = "HTTP " + String(status);
      break;
    }
    if (len > 0 && (uint32_t)len != offer.size) {
      error = "size " + String((long)len) + " != " + String((unsigned long)offer.size);
      break;
    }
    err = esp_ota_begin(target, offer.size, &oh);
    if (err != ESP_OK) {
      error = String("ota_begin: ") + esp_err_to_name(err);
      break;
    }
    begun = true;
    mbedtls_sha256_starts(&sha, 0);
    for (;;) {
      int n = esp_http_client_read(h, reinterpret_cast<char*>(buf), CHUNK);
      if (n < 0) {
        error = "read failed";
        break;
      }
      if (n == 0) break;
      if (total + (uint32_t)n > offer.size) {
        error = "more data than the size";
        break;
      }
      mbedtls_sha256_update(&sha, buf, n);
      err = esp_ota_write(oh, buf, n);
      if (err != ESP_OK) {
        error = String("ota_write: ") + esp_err_to_name(err);
        break;
      }
      total += n;
    }
    if (error.length()) break;
    if (total != offer.size) {
      error = "downloaded " + String((unsigned long)total) + " of " + String((unsigned long)offer.size) + " B";
      break;
    }
    uint8_t digest[32];
    mbedtls_sha256_finish(&sha, digest);
    char hex[65];
    for (int i = 0; i < 32; i++) snprintf(hex + i * 2, 3, "%02x", digest[i]);
    if (!offer.sha256.equalsIgnoreCase(hex)) {
      error = "SHA-256 mismatch";
      break;
    }
    // esp_ota_end also verifies the image itself (header, segments, embedded hash)
    err = esp_ota_end(oh);
    begun = false;
    if (err != ESP_OK) {
      error = String("ota_end: ") + esp_err_to_name(err);
      break;
    }
    err = esp_ota_set_boot_partition(target);
    if (err != ESP_OK) {
      error = String("boot partition: ") + esp_err_to_name(err);
      break;
    }
    ok = true;
  } while (false);

  if (begun) esp_ota_abort(oh);
  mbedtls_sha256_free(&sha);
  free(buf);
  esp_http_client_close(h);
  esp_http_client_cleanup(h);

  if (!ok) {
    LOGE("ota", "%s: %s", offer.version.c_str(), error.c_str());
    return false;
  }
  Preferences p;
  p.begin(NS, false);
  p.putString("ver", offer.version);
  p.putUInt("boots", 0);
  p.end();
  LOGI("ota", "written in %lu ms, restarting into %s", (unsigned long)(millis() - t0), offer.version.c_str());
  delay(200);
  esp_restart();
  return true;
}

}  // namespace ota

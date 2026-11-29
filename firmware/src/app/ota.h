// OTA with rollback (F5). Protocol: docs/PROTOCOL.md, section OTA.
//
//   sync -> ota {version, url, size, sha256} -> download into the other slot (HTTPS, cert bundle),
//   verify size and SHA-256 -> esp_ota_end (verifies the image) -> boot partition -> restart
//   new version: verification = successful sync + frame shown -> esp_ota_mark_app_valid
//   otherwise the bootloader (IDF rollback) or the boot counter restores the previous version, which reports it.
#pragma once

#include <Arduino.h>

namespace ota {

struct Offer {
  String version;
  String url;
  uint32_t size = 0;
  String sha256;
  bool valid() const { return version.length() && url.length() && size > 0 && sha256.length() == 64; }
};

/** Event for the server (`event` of type `ota`), if one is pending. */
struct Report {
  const char* status = nullptr;  // "ok" | "failed" | "rolled_back"
  String version;
  String error;
};

/**
 * Call right after start (before the network). Detects an unverified new version and, when
 * the number of unconfirmed boots is exceeded, switches back to the previous one (restart).
 */
void bootCheck();

/** A new version is running that is not confirmed yet (must not sleep before verification). */
bool pendingVerify();

/** Verification passed (sync + frame): mark as valid; prepares the "ok" report. */
void markValid();

/** Pending report (after a rollback or success); after sending call `clearReport()`. */
bool takeReport(Report& out);
void clearReport();
/** Install failed: saves a "failed" report (sent right away, otherwise at the next contact). */
void reportFailure(const String& version, const String& error);

/**
 * Downloads and installs the offered version; on success restarts (does not return).
 * On error returns false and `error` (the caller sends the "failed" report).
 */
bool install(const String& base, const String& token, const char* userAgent, const Offer& offer, String& error);

}  // namespace ota

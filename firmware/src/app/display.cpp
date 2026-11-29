#include "display.h"

#include <LittleFS.h>
#include <freertos/semphr.h>
#include <miniz.h>  // ROM tinfl (esp_rom)

#include "eif.h"
#include "log.h"
#include "power.h"

namespace display {

namespace {
epd::Panel panel;
epd::InitVariant initVariant = epd::InitVariant::SeeedFull;
uint8_t* raw = nullptr;
uint8_t* dl = nullptr;
bool fsOk = false;
SemaphoreHandle_t mutex = nullptr;
constexpr const char* LAST = "/last.eif";

bool inflateZlib(const uint8_t* in, size_t inLen, uint8_t* out, size_t outLen) {
  auto* d = static_cast<tinfl_decompressor*>(malloc(sizeof(tinfl_decompressor)));
  if (!d) return false;
  tinfl_init(d);
  size_t inSize = inLen, outSize = outLen;
  tinfl_status st = tinfl_decompress(d, in, &inSize, out, out, &outSize,
                                     TINFL_FLAG_PARSE_ZLIB_HEADER | TINFL_FLAG_USING_NON_WRAPPING_OUTPUT_BUF);
  free(d);
  if (st != TINFL_STATUS_DONE || outSize != outLen) {
    LOGE("eif", "inflate status %d, %u/%u B", (int)st, (unsigned)outSize, (unsigned)outLen);
    return false;
  }
  return true;
}

bool refreshPanel(bool clean = false) {
  uint32_t t0 = millis();
  // refresh (~23 s) together with Wi-Fi is the largest draw: battery sampling runs in the background (power)
  power::phase(diag::Phase::Refresh);
  if (!panel.init(initVariant)) {
    LOGE("epd", "BUSY timeout at power on");
    return false;
  }
  bool ok = true;
  if (clean) {
    // whitening: another full refresh (~23 s), wipes remnants of the previous image
    panel.writeFill(epd::WHITE);
    ok = panel.refresh();
    LOGI("epd", "whitening %lu ms", (unsigned long)panel.timing().refreshMs);
  }
  panel.writeFrame(raw);
  ok = panel.refresh() && ok;
  panel.powerOff();
  panel.deepSleep();
  const auto& t = panel.timing();
  LOGI("epd", "refresh %lu ms (total %lu ms)%s", (unsigned long)t.refreshMs, (unsigned long)(millis() - t0), ok ? "" : " TIMEOUT");
  if (!ok) LOGE("epd", "refresh timeout");
  power::markRefresh();
  power::phase(diag::Phase::Idle);
  return ok;
}
}  // namespace

bool begin(epd::InitVariant variant) {
  initVariant = variant;
  if (!mutex) mutex = xSemaphoreCreateMutex();
  if (!raw) raw = static_cast<uint8_t*>(ps_malloc(epd::FRAME_BYTES));
  if (!dl) dl = static_cast<uint8_t*>(ps_malloc(DOWNLOAD_CAP));
  if (!raw || !dl) {
    LOGE("disp", "PSRAM allocation failed");
    return false;
  }
  panel.begin();
  fsOk = LittleFS.begin(true, "/frames", 4, "frames");
  if (!fsOk) LOGE("disp", "could not mount LittleFS 'frames'");
  return true;
}

void setInitVariant(epd::InitVariant variant) { initVariant = variant; }

uint8_t* downloadBuffer() { return dl; }
uint8_t* frameBuffer() { return raw; }
gfx::Canvas canvas() { return gfx::Canvas(raw, epd::WIDTH, epd::HEIGHT); }

void lock() { xSemaphoreTake(mutex, portMAX_DELAY); }
void unlock() { xSemaphoreGive(mutex); }

String showEif(const uint8_t* data, size_t len, const char* expectEtag, bool clean) {
  eif::Header h;
  eif::Error e = eif::parseHeader(data, len, epd::WIDTH, epd::HEIGHT, &h);
  if (e != eif::Error::None) {
    LOGE("eif", "header: %s", eif::errorName(e));
    return "";
  }
  if (expectEtag && strcmp(expectEtag, h.etag) != 0) {
    LOGE("eif", "etag %s, expected %s", h.etag, expectEtag);
    return "";
  }
  const uint8_t* payload = data + eif::HEADER_SIZE;
  if (h.compression == eif::COMPRESSION_ZLIB) {
    if (!inflateZlib(payload, h.payloadSize, raw, h.rawSize)) return "";
  } else {
    memcpy(raw, payload, h.rawSize);
  }
  if (eif::crc32(0, raw, h.rawSize) != h.crc32) {
    LOGE("eif", "CRC mismatch");
    return "";
  }
  if (!refreshPanel(clean)) return "";
  if (fsOk) {
    File f = LittleFS.open(LAST, "w");
    if (f) {
      f.write(data, len);
      f.close();
    }
  }
  return String(h.etag);
}

bool showBuffer() { return refreshPanel(); }

bool loadLast() {
  if (!fsOk || !LittleFS.exists(LAST)) return false;
  File f = LittleFS.open(LAST, "r");
  if (!f) return false;
  size_t len = f.size();
  if (len > DOWNLOAD_CAP) return false;
  f.read(dl, len);
  f.close();
  eif::Header h;
  if (eif::parseHeader(dl, len, epd::WIDTH, epd::HEIGHT, &h) != eif::Error::None) return false;
  const uint8_t* payload = dl + eif::HEADER_SIZE;
  if (h.compression == eif::COMPRESSION_ZLIB) return inflateZlib(payload, h.payloadSize, raw, h.rawSize);
  memcpy(raw, payload, h.rawSize);
  return true;
}

}  // namespace display

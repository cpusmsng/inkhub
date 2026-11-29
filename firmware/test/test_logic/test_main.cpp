// Native tests of the pure logic: python -m platformio test -e native
// (needs gcc/g++ in PATH, e.g. WinLibs on Windows).
#include <string.h>
#include <unity.h>

#include "eif.h"
#include "gfx.h"
#include "font_data.h"
#include "logic.h"

using logic::ButtonClassifier;
using logic::Press;

static Press run(ButtonClassifier& b, bool pressed, uint32_t& t, uint32_t ms) {
  Press got = Press::None;
  for (uint32_t i = 0; i < ms; i += 5) {
    Press p = b.update(pressed, t);
    if (p != Press::None) got = p;
    t += 5;
  }
  return got;
}

void test_short_press() {
  ButtonClassifier b;
  uint32_t t = 0;
  TEST_ASSERT(run(b, true, t, 200) == Press::None);
  TEST_ASSERT(run(b, false, t, 300) == Press::None);  // still within the double-press window
  TEST_ASSERT(run(b, false, t, 200) == Press::Short);
  TEST_ASSERT_TRUE(b.idle());
}

void test_long_press_fires_before_release() {
  ButtonClassifier b;
  uint32_t t = 0;
  TEST_ASSERT(run(b, true, t, 1100) == Press::Long);
  TEST_ASSERT(run(b, false, t, 600) == Press::None);
  TEST_ASSERT_TRUE(b.idle());
}

void test_double_press() {
  ButtonClassifier b;
  uint32_t t = 0;
  run(b, true, t, 120);
  run(b, false, t, 150);
  run(b, true, t, 120);
  TEST_ASSERT(run(b, false, t, 100) == Press::Double);
}

void test_bounce_ignored() {
  ButtonClassifier b;
  uint32_t t = 0;
  // 10 ms bounces are not taken as a press
  for (int i = 0; i < 5; i++) {
    b.update(true, t);
    t += 10;
    b.update(false, t);
    t += 10;
  }
  TEST_ASSERT(run(b, false, t, 600) == Press::None);
}

void test_wake_press() {
  ButtonClassifier b;
  b.startPressed(0);
  uint32_t t = 50;
  TEST_ASSERT(run(b, false, t, 600) == Press::Short);
}

void test_backoff() {
  TEST_ASSERT_EQUAL_UINT32(60, logic::backoffSeconds(0));
  TEST_ASSERT_EQUAL_UINT32(120, logic::backoffSeconds(1));
  TEST_ASSERT_EQUAL_UINT32(240, logic::backoffSeconds(2));
  TEST_ASSERT_EQUAL_UINT32(3600, logic::backoffSeconds(10));
  TEST_ASSERT_EQUAL_UINT32(3600, logic::backoffSeconds(1000));
}

void test_battery() {
  TEST_ASSERT_EQUAL_INT(0, logic::batteryPercent(3200));
  TEST_ASSERT_EQUAL_INT(100, logic::batteryPercent(4250));
  int a = logic::batteryPercent(3800), b = logic::batteryPercent(4128);
  TEST_ASSERT_TRUE(a < b);
  TEST_ASSERT_INT_WITHIN(3, 94, b);
}

void test_crc32() {
  const char* s = "123456789";
  TEST_ASSERT_EQUAL_HEX32(0xCBF43926, eif::crc32(0, (const uint8_t*)s, 9));
  uint32_t c = eif::crc32(0, (const uint8_t*)s, 4);
  TEST_ASSERT_EQUAL_HEX32(0xCBF43926, eif::crc32(c, (const uint8_t*)s + 4, 5));
}

void test_eif_header() {
  uint8_t h[32 + 4] = {'E', 'I', 'F', '1', 0x20, 0x03, 0xE0, 0x01, 1, 1, 0, 0, 0x00, 0xEE, 0x02, 0x00, 4, 0, 0, 0,
                       0x78, 0x56, 0x34, 0x12, 0xa1, 0xb2, 0xc3, 0xd4, 0xe5, 0xf6, 0x07, 0x18};
  eif::Header out;
  TEST_ASSERT(eif::parseHeader(h, sizeof(h), 800, 480, &out) == eif::Error::None);
  TEST_ASSERT_EQUAL_UINT32(192000, out.rawSize);
  TEST_ASSERT_EQUAL_HEX32(0x12345678, out.crc32);
  TEST_ASSERT_EQUAL_STRING("a1b2c3d4e5f60718", out.etag);
  TEST_ASSERT(eif::parseHeader(h, sizeof(h), 400, 480, &out) == eif::Error::BadSize);
  h[0] = 'X';
  TEST_ASSERT(eif::parseHeader(h, sizeof(h), 800, 480, &out) == eif::Error::BadMagic);
}

void test_gfx_nibbles_and_text() {
  static uint8_t buf[16 * 4 / 2];
  gfx::Canvas c(buf, 16, 4);
  c.fill(gfx::WHITE);
  c.pixel(0, 0, gfx::RED);
  c.pixel(1, 0, gfx::BLUE);
  TEST_ASSERT_EQUAL_HEX8(0x35, buf[0]);
  const char* s = "\xC4\xBE";  // U+013E, a 2-byte UTF-8 sequence
  TEST_ASSERT_EQUAL_HEX32(0x13E, gfx::nextCodepoint(s));
  TEST_ASSERT_TRUE(gfx::Canvas::textWidth(FONT_TEXT, "Code") > 0);
}

void test_compare_versions() {
  TEST_ASSERT_EQUAL(0, logic::compareVersions("0.2.0", "0.2.0"));
  TEST_ASSERT_TRUE(logic::compareVersions("0.2.0", "0.1.3") > 0);
  TEST_ASSERT_TRUE(logic::compareVersions("0.1.3", "0.2.0") < 0);
  TEST_ASSERT_TRUE(logic::compareVersions("0.10.0", "0.9.9") > 0);
  TEST_ASSERT_TRUE(logic::compareVersions("1.0", "0.9.9") > 0);
  TEST_ASSERT_TRUE(logic::compareVersions("0.2.0-rc1", "0.2.0") < 0);
  TEST_ASSERT_TRUE(logic::compareVersions("0.2.0-rc2", "0.2.0-rc1") > 0);
  TEST_ASSERT_EQUAL(0, logic::compareVersions(nullptr, ""));
}

void test_ota_boot_action() {
  using logic::OtaBoot;
  // nothing pending
  TEST_ASSERT(logic::otaBootAction("", "0.2.0", 0, 3) == OtaBoot::None);
  // a new version is running: verify; after 3 unconfirmed boots roll back
  TEST_ASSERT(logic::otaBootAction("0.2.1", "0.2.1", 1, 3) == OtaBoot::Verify);
  TEST_ASSERT(logic::otaBootAction("0.2.1", "0.2.1", 3, 3) == OtaBoot::Verify);
  TEST_ASSERT(logic::otaBootAction("0.2.1", "0.2.1", 4, 3) == OtaBoot::Rollback);
  // the old version is running: the bootloader restored it instead of the new one -> report
  TEST_ASSERT(logic::otaBootAction("0.2.1", "0.2.0", 1, 3) == OtaBoot::RolledBack);
}

int main(int, char**) {
  UNITY_BEGIN();
  RUN_TEST(test_short_press);
  RUN_TEST(test_long_press_fires_before_release);
  RUN_TEST(test_double_press);
  RUN_TEST(test_bounce_ignored);
  RUN_TEST(test_wake_press);
  RUN_TEST(test_backoff);
  RUN_TEST(test_battery);
  RUN_TEST(test_crc32);
  RUN_TEST(test_eif_header);
  RUN_TEST(test_gfx_nibbles_and_text);
  RUN_TEST(test_compare_versions);
  RUN_TEST(test_ota_boot_action);
  return UNITY_END();
}

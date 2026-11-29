// Native tests of battery and restart diagnostics: python -m platformio test -e native -f test_diag
// (or directly with a compiler, see CLAUDE.md "Native firmware tests").
#include <string.h>
#include <unity.h>

#include "diag.h"

using diag::Reset;

void test_reset_codes_match_idf() {
  // esp_reset_reason_t: 1 POWERON, 3 SW, 4 PANIC, 8 DEEPSLEEP, 9 BROWNOUT, 14 PWR_GLITCH
  TEST_ASSERT(diag::resetFromIdf(1) == Reset::PowerOn);
  TEST_ASSERT(diag::resetFromIdf(3) == Reset::Software);
  TEST_ASSERT(diag::resetFromIdf(8) == Reset::DeepSleep);
  TEST_ASSERT(diag::resetFromIdf(9) == Reset::Brownout);
  TEST_ASSERT(diag::resetFromIdf(14) == Reset::PowerGlitch);
  TEST_ASSERT(diag::resetFromIdf(15) == Reset::CpuLockup);
  TEST_ASSERT(diag::resetFromIdf(16) == Reset::Unknown);
  TEST_ASSERT(diag::resetFromIdf(-1) == Reset::Unknown);
}

void test_reset_names() {
  TEST_ASSERT_EQUAL_STRING("power_on", diag::resetName(Reset::PowerOn));
  TEST_ASSERT_EQUAL_STRING("brownout", diag::resetName(Reset::Brownout));
  TEST_ASSERT_EQUAL_STRING("deep_sleep", diag::resetName(Reset::DeepSleep));
  TEST_ASSERT_EQUAL_STRING("task_wdt", diag::resetName(Reset::TaskWdt));
  TEST_ASSERT_EQUAL_STRING("power_glitch", diag::resetName(Reset::PowerGlitch));
  TEST_ASSERT_EQUAL_STRING("unknown", diag::resetName(Reset::Unknown));
}

void test_reset_classification() {
  TEST_ASSERT_TRUE(diag::isPowerFault(Reset::Brownout));
  TEST_ASSERT_TRUE(diag::isPowerFault(Reset::PowerGlitch));
  TEST_ASSERT_FALSE(diag::isPowerFault(Reset::PowerOn));
  TEST_ASSERT_FALSE(diag::isPowerFault(Reset::Panic));
  TEST_ASSERT_TRUE(diag::isCrash(Reset::Panic));
  TEST_ASSERT_TRUE(diag::isCrash(Reset::TaskWdt));
  TEST_ASSERT_TRUE(diag::isCrash(Reset::IntWdt));
  TEST_ASSERT_FALSE(diag::isCrash(Reset::Brownout));
  TEST_ASSERT_FALSE(diag::isCrash(Reset::Software));
  // a wake-up from deep sleep is not a reset that needs reporting
  TEST_ASSERT_FALSE(diag::shouldReport(Reset::DeepSleep));
  TEST_ASSERT_TRUE(diag::shouldReport(Reset::PowerOn));
  TEST_ASSERT_TRUE(diag::shouldReport(Reset::Brownout));
  TEST_ASSERT_TRUE(diag::shouldReport(Reset::Unknown));
}

void test_state_and_phase_names() {
  TEST_ASSERT_EQUAL_STRING("awake", diag::stateName(diag::State::Awake));
  TEST_ASSERT_EQUAL_STRING("asleep", diag::stateName(diag::State::Asleep));
  TEST_ASSERT_EQUAL_STRING("unknown", diag::stateName(diag::State::Unknown));
  TEST_ASSERT_EQUAL_STRING("refresh", diag::phaseName(diag::Phase::Refresh));
  TEST_ASSERT_EQUAL_STRING("wifi", diag::phaseName(diag::Phase::Wifi));
}

void test_session_seal_and_valid() {
  diag::Session s;
  memset(&s, 0, sizeof(s));
  TEST_ASSERT_FALSE(diag::valid(s));  // zeros after power-on
  s.bootCount = 42;
  s.restMv = 3950;
  s.minMv = 3610;
  s.state = (uint8_t)diag::State::Awake;
  diag::seal(s);
  TEST_ASSERT_TRUE(diag::valid(s));
  s.minMv = 3600;  // change without seal (e.g. a reset in the middle of a write)
  TEST_ASSERT_FALSE(diag::valid(s));
  diag::seal(s);
  TEST_ASSERT_TRUE(diag::valid(s));
  // random RTC memory content after power-on
  memset(&s, 0xA5, sizeof(s));
  TEST_ASSERT_FALSE(diag::valid(s));
}

void test_session_layout_has_no_padding() {
  // the checksum covers the whole body, padding between fields would have random content
  TEST_ASSERT_EQUAL(36, sizeof(diag::Session));
}

void test_tracker_min_of_moving_average() {
  diag::VoltageTracker t;
  TEST_ASSERT_EQUAL_UINT32(0, t.min());
  TEST_ASSERT_EQUAL_UINT32(0, t.last());
  t.add(4000);
  TEST_ASSERT_EQUAL_UINT32(4000, t.min());
  t.add(3980);
  t.add(4020);
  TEST_ASSERT_EQUAL_UINT32(4000, t.last());
  // a single low noise sample is softened by the average
  t.add(3700);
  TEST_ASSERT_EQUAL_UINT32((3980 + 4020 + 3700) / 3, t.last());
  TEST_ASSERT_EQUAL_UINT32((3980 + 4020 + 3700) / 3, t.min());
  // a longer dip (Wi-Fi transmission, refresh) is caught in full
  t.add(3600);
  t.add(3600);
  t.add(3600);
  TEST_ASSERT_EQUAL_UINT32(3600, t.min());
  t.add(3950);
  t.add(3950);
  t.add(3950);
  TEST_ASSERT_EQUAL_UINT32(3950, t.last());
  TEST_ASSERT_EQUAL_UINT32(3600, t.min());
  TEST_ASSERT_EQUAL_UINT32(10, t.count());
}

void test_tracker_ignores_zero_and_resets() {
  diag::VoltageTracker t;
  t.add(0);
  TEST_ASSERT_EQUAL_UINT32(0, t.count());
  t.add(3800);
  t.reset();
  TEST_ASSERT_EQUAL_UINT32(0, t.min());
  TEST_ASSERT_EQUAL_UINT32(0, t.count());
  t.add(4100);
  TEST_ASSERT_EQUAL_UINT32(4100, t.min());
}

void setUp() {}
void tearDown() {}

int main(int, char**) {
  UNITY_BEGIN();
  RUN_TEST(test_reset_codes_match_idf);
  RUN_TEST(test_reset_names);
  RUN_TEST(test_reset_classification);
  RUN_TEST(test_state_and_phase_names);
  RUN_TEST(test_session_seal_and_valid);
  RUN_TEST(test_session_layout_has_no_padding);
  RUN_TEST(test_tracker_min_of_moving_average);
  RUN_TEST(test_tracker_ignores_zero_and_resets);
  return UNITY_END();
}

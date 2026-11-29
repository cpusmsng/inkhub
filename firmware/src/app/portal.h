// Captive portal for setting up Wi-Fi and the server (open-network AP, 192.168.4.1).
#pragma once

#include <Arduino.h>

#include "settings.h"

namespace portal {

/** AP name: eink-XXXX (last 2 bytes of the MAC). */
String apName();

/** Starts AP + DNS + web, shows the screen and waits for save; then restarts. */
[[noreturn]] void run(Settings& s, const char* reason);

}  // namespace portal

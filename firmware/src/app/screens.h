// Screens the firmware draws itself (without the server). Everything else is rendered by the server.
#pragma once

#include <Arduino.h>

namespace screens {

void portal(const String& apName);
void pairCode(const char* code, const String& server);
void message(const char* title, const char* text, uint8_t accent);
/** "offline since HH:MM" badge in the bottom-right corner of the last frame. */
void offlineBadge(const char* since);

}  // namespace screens

// Display: .eif -> verify -> panel. Recomputes nothing, only unpacks and sends.
#pragma once

#include <Arduino.h>

#include "ed2208.h"
#include "gfx.h"

namespace display {

constexpr size_t DOWNLOAD_CAP = 400 * 1024;  // photo .eif files after zlib are usually under 200 kB

bool begin(epd::InitVariant variant);
/** Change of panel init (server setting), applies from the next refresh. */
void setInitVariant(epd::InitVariant variant);
/** Buffer for downloading .eif (PSRAM). */
uint8_t* downloadBuffer();
/** Unpacked native buffer of 192 000 B (PSRAM), also for drawing the firmware's own screens. */
uint8_t* frameBuffer();
gfx::Canvas canvas();

/**
 * Verifies and shows an .eif. `expectEtag` (may be nullptr) must match the header.
 * On success saves the .eif to LittleFS as the last frame. Returns the etag or "" on error.
 */
String showEif(const uint8_t* data, size_t len, const char* expectEtag, bool clean = false);

/** Shows what is in frameBuffer() (the firmware's own screens). */
bool showBuffer();

/** Loads the last frame from LittleFS into frameBuffer(). */
bool loadLast();

/** Serializes access to the panel (USB mode: network and buttons run in different tasks). */
void lock();
void unlock();

}  // namespace display

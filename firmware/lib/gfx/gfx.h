// Drawing into the panel's native 4bpp buffer (left pixel in the high nibble).
// Only for the few screens the firmware draws itself; Arduino-free (natively testable).
#pragma once

#include <stddef.h>
#include <stdint.h>

#include "gfx_font.h"

namespace gfx {

enum Color : uint8_t { BLACK = 0x0, WHITE = 0x1, YELLOW = 0x2, RED = 0x3, BLUE = 0x5, GREEN = 0x6 };
enum Align : uint8_t { LEFT, CENTER, RIGHT };

class Canvas {
 public:
  Canvas(uint8_t* buf, int width, int height) : buf_(buf), w_(width), h_(height) {}

  int width() const { return w_; }
  int height() const { return h_; }

  void pixel(int x, int y, uint8_t c);
  uint8_t get(int x, int y) const;
  void fill(uint8_t c);
  void rect(int x, int y, int w, int h, uint8_t c);
  void frame(int x, int y, int w, int h, int thickness, uint8_t c);

  /** Text width in pixels (UTF-8, unknown characters as '?'). */
  static int textWidth(const GfxFont& f, const char* utf8, int scale = 1);
  /** One line; y = top edge of the line. Returns the width. */
  int text(const GfxFont& f, int x, int y, const char* utf8, uint8_t c, Align a = LEFT, int scale = 1);
  /** Text wrapped to the box width; returns the number of lines. */
  int textBox(const GfxFont& f, int x, int y, int w, int maxLines, const char* utf8, uint8_t c, Align a = LEFT);

 private:
  uint8_t* buf_;
  int w_, h_;
};

/** UTF-8 -> codepoint, advances the pointer. Invalid sequence = '?'. */
uint32_t nextCodepoint(const char*& s);
const GfxGlyph* findGlyph(const GfxFont& f, uint32_t cp);

}  // namespace gfx

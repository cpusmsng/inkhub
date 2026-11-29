#include "gfx.h"

#include <string.h>

namespace gfx {

void Canvas::pixel(int x, int y, uint8_t c) {
  if (x < 0 || y < 0 || x >= w_ || y >= h_) return;
  uint8_t& b = buf_[y * (w_ / 2) + (x >> 1)];
  if ((x & 1) == 0)
    b = (uint8_t)((b & 0x0F) | (c << 4));
  else
    b = (uint8_t)((b & 0xF0) | (c & 0x0F));
}

uint8_t Canvas::get(int x, int y) const {
  uint8_t b = buf_[y * (w_ / 2) + (x >> 1)];
  return (x & 1) == 0 ? (b >> 4) : (b & 0x0F);
}

void Canvas::fill(uint8_t c) { memset(buf_, (c << 4) | c, (size_t)w_ * h_ / 2); }

void Canvas::rect(int x, int y, int w, int h, uint8_t c) {
  for (int yy = y; yy < y + h; yy++)
    for (int xx = x; xx < x + w; xx++) pixel(xx, yy, c);
}

void Canvas::frame(int x, int y, int w, int h, int t, uint8_t c) {
  rect(x, y, w, t, c);
  rect(x, y + h - t, w, t, c);
  rect(x, y, t, h, c);
  rect(x + w - t, y, t, h, c);
}

uint32_t nextCodepoint(const char*& s) {
  const uint8_t* p = (const uint8_t*)s;
  uint32_t cp;
  int extra;
  if (p[0] < 0x80) {
    cp = p[0];
    extra = 0;
  } else if ((p[0] & 0xE0) == 0xC0) {
    cp = p[0] & 0x1F;
    extra = 1;
  } else if ((p[0] & 0xF0) == 0xE0) {
    cp = p[0] & 0x0F;
    extra = 2;
  } else if ((p[0] & 0xF8) == 0xF0) {
    cp = p[0] & 0x07;
    extra = 3;
  } else {
    s++;
    return '?';
  }
  for (int i = 1; i <= extra; i++) {
    if ((p[i] & 0xC0) != 0x80) {
      s += i;
      return '?';
    }
    cp = (cp << 6) | (p[i] & 0x3F);
  }
  s += extra + 1;
  return cp;
}

const GfxGlyph* findGlyph(const GfxFont& f, uint32_t cp) {
  int lo = 0, hi = f.count - 1;
  while (lo <= hi) {
    int mid = (lo + hi) / 2;
    uint32_t v = f.glyphs[mid].cp;
    if (v == cp) return &f.glyphs[mid];
    if (v < cp)
      lo = mid + 1;
    else
      hi = mid - 1;
  }
  return cp == '?' ? nullptr : findGlyph(f, '?');
}

int Canvas::textWidth(const GfxFont& f, const char* s, int scale) {
  int w = 0;
  while (*s) {
    const GfxGlyph* g = findGlyph(f, nextCodepoint(s));
    if (g) w += g->adv * scale;
  }
  return w;
}

int Canvas::text(const GfxFont& f, int x, int y, const char* s, uint8_t c, Align a, int scale) {
  int w = textWidth(f, s, scale);
  if (a == CENTER) x -= w / 2;
  if (a == RIGHT) x -= w;
  int baseline = y + f.ascent * scale;
  while (*s) {
    const GfxGlyph* g = findGlyph(f, nextCodepoint(s));
    if (!g) continue;
    int rowBytes = (g->w + 7) / 8;
    const uint8_t* bits = f.bitmap + g->offset;
    for (int gy = 0; gy < g->h; gy++) {
      for (int gx = 0; gx < g->w; gx++) {
        if (!(bits[gy * rowBytes + gx / 8] & (0x80 >> (gx & 7)))) continue;
        int px = x + (g->xoff + gx) * scale;
        int py = baseline + (g->yoff + gy) * scale;
        if (scale == 1)
          pixel(px, py, c);
        else
          rect(px, py, scale, scale, c);
      }
    }
    x += g->adv * scale;
  }
  return w;
}

int Canvas::textBox(const GfxFont& f, int x, int y, int w, int maxLines, const char* s, uint8_t c, Align a) {
  char line[160];
  int lines = 0;
  while (*s && lines < maxLines) {
    // the longest word-wise prefix that fits
    size_t best = 0, i = 0, len = strlen(s);
    while (i <= len && i < sizeof(line) - 1) {
      if (s[i] == ' ' || s[i] == '\n' || s[i] == '\0') {
        memcpy(line, s, i);
        line[i] = '\0';
        if (textWidth(f, line) > w && best > 0) break;
        best = i;
        if (s[i] != ' ') break;
      }
      i++;
    }
    if (best == 0) best = (i < len ? i : len);  // one long word: truncate
    memcpy(line, s, best);
    line[best] = '\0';
    int lx = a == CENTER ? x + w / 2 : a == RIGHT ? x + w : x;
    text(f, lx, y + lines * f.lineHeight, line, c, a);
    lines++;
    s += best;
    while (*s == ' ' || *s == '\n') s++;
  }
  return lines;
}

}  // namespace gfx

import type { TextProps } from '@inkhub/protocol';
import type { Ctx2D } from './canvas.js';

export const ELLIPSIS = '…';

export function fontString(p: Pick<TextProps, 'font' | 'bold' | 'italic'>, size: number): string {
  return `${p.italic ? 'italic ' : ''}${p.bold ? 'bold ' : ''}${size}px "${p.font}"`;
}

/**
 * Word wrapping; words longer than a line (URLs, codes) break by characters.
 * The same rules as the original Python prototype. An empty paragraph = an empty line.
 */
export function wrapText(ctx: Ctx2D, text: string, maxWidth: number): string[] {
  const lines: string[] = [];
  const fits = (s: string) => ctx.measureText(s).width <= maxWidth;
  for (const paragraph of text.split('\n')) {
    if (!paragraph.trim()) {
      lines.push('');
      continue;
    }
    let current = '';
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      const candidate = current ? `${current} ${word}` : word;
      if (fits(candidate)) {
        current = candidate;
        continue;
      }
      if (current) lines.push(current);
      if (!fits(word)) {
        let chunk = '';
        for (const ch of Array.from(word)) {
          if (fits(chunk + ch) || !chunk) chunk += ch;
          else {
            lines.push(chunk);
            chunk = ch;
          }
        }
        current = chunk;
      } else {
        current = word;
      }
    }
    if (current) lines.push(current);
  }
  return lines;
}

/** Truncates a line so that it fits the width together with "…". */
export function ellipsize(ctx: Ctx2D, line: string, maxWidth: number): string {
  const chars = Array.from(line.trimEnd());
  while (chars.length && ctx.measureText(chars.join('') + ELLIPSIS).width > maxWidth) chars.pop();
  return chars.join('').trimEnd() + ELLIPSIS;
}

export interface TextLayout {
  size: number;
  lineHeight: number;
  lines: string[];
  /** true when the text did not fit even at the smallest size and was truncated */
  truncated: boolean;
}

/**
 * Lays out text in a box. With autoscale it looks for the largest size in [minSize, size]
 * (1 px steps) at which the whole text fits, like the original prototype (88→18 px).
 */
export function layoutText(ctx: Ctx2D, p: TextProps, innerW: number, innerH: number): TextLayout {
  const linesFor = (size: number) => {
    ctx.font = fontString(p, size);
    return p.wrap ? wrapText(ctx, p.text, innerW) : p.text.split('\n');
  };
  const fitsAt = (size: number, lines: string[]) => {
    if (lines.length * Math.round(size * p.lineHeight) > innerH) return false;
    if (!p.wrap) return lines.every((l) => ctx.measureText(l).width <= innerW);
    return true;
  };

  let size = Math.round(p.size);
  let lines = linesFor(size);
  if (p.autoscale) {
    const min = Math.min(Math.round(p.minSize), size);
    while (size > min && !fitsAt(size, lines)) {
      size -= 1;
      lines = linesFor(size);
    }
  }
  const lineHeight = Math.round(size * p.lineHeight);
  ctx.font = fontString(p, size);

  let truncated = false;
  const maxLines = Math.max(1, Math.floor(innerH / lineHeight));
  if (lines.length > maxLines) {
    truncated = true;
    lines = lines.slice(0, maxLines);
    if (p.ellipsis) lines[maxLines - 1] = ellipsize(ctx, lines[maxLines - 1] ?? '', innerW);
  }
  if (!p.wrap && p.ellipsis) {
    lines = lines.map((l) => {
      if (ctx.measureText(l).width <= innerW) return l;
      truncated = true;
      return ellipsize(ctx, l, innerW);
    });
  }
  return { size, lineHeight, lines, truncated };
}

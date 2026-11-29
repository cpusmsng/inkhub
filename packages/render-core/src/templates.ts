import {
  TextMessageSpec,
  type DitherAlgorithm,
  type ElementInput,
  type PageInput,
  type PaletteColor,
  type TextMessageSpecInput,
} from '@inkhub/protocol';
import { formatDayMonth, formatTime } from './data.js';

/**
 * Generated pages: a full-screen message, an image with a caption
 * and the Board and Steps system pages. The server renders them like pages from the editor.
 */

export const BOARD_PAGE_ID = 'board';
export const STEPS_PAGE_ID = 'steps';

export function boardPage(): PageInput {
  return { id: BOARD_PAGE_ID, name: 'Board', elements: [{ id: 'board', type: 'board', x: 0, y: 0, w: 800, h: 480 }] };
}

export function stepsPage(): PageInput {
  return { id: STEPS_PAGE_ID, name: 'Steps', elements: [{ id: 'steps', type: 'steps', x: 0, y: 0, w: 800, h: 480 }] };
}

const BANDS: Record<'important' | 'notice' | 'reminder', { fill: PaletteColor; fg: PaletteColor; label: string }> = {
  important: { fill: 'red', fg: 'white', label: 'Important' },
  notice: { fill: 'yellow', fg: 'black', label: 'Notice' },
  reminder: { fill: 'blue', fg: 'white', label: 'Reminder' },
};

/** Alarm clock icon from simple shapes (DejaVu has neither a bell nor an alarm clock). */
function clockIcon(x: number, y: number, size: number, color: PaletteColor): ElementInput[] {
  const r = size / 2;
  const cx = x + r;
  const cy = y + r;
  return [
    { id: 'ic-face', type: 'ellipse', x, y, w: size, h: size, style: { stroke: color, strokeWidth: 3 } },
    { id: 'ic-h', type: 'line', x: cx, y: cy, w: 0, h: 0, props: { x1: 0, y1: 0, x2: 0, y2: -r * 0.55 }, style: { stroke: color, strokeWidth: 3 } },
    { id: 'ic-m', type: 'line', x: cx, y: cy, w: 0, h: 0, props: { x1: 0, y1: 0, x2: r * 0.45, y2: r * 0.2 }, style: { stroke: color, strokeWidth: 3 } },
  ];
}

/**
 * Full-screen text message. Templates: Plain, Important (red band), Notice (yellow),
 * Reminder (blue with an icon). Font size automatic (the largest that fits) or fixed.
 */
export function messagePage(input: TextMessageSpecInput, createdAt: Date, timeZone: string, id = 'message'): PageInput {
  const spec = TextMessageSpec.parse(input);
  const elements: ElementInput[] = [];
  let top = 24;
  if (spec.template !== 'plain') {
    const band = BANDS[spec.template];
    elements.push({ id: 'band', type: 'rect', x: 0, y: 0, w: 800, h: 64, style: { fill: band.fill } });
    const iconW = spec.template === 'reminder' ? 44 : 0;
    if (iconW) elements.push(...clockIcon(24, 10, 44, band.fg));
    elements.push({
      id: 'label',
      type: 'text',
      x: 24 + (iconW ? iconW + 16 : 0),
      y: 0,
      w: 500,
      h: 64,
      props: { text: band.label.toUpperCase(), size: 32, bold: true, color: band.fg, valign: 'middle', wrap: false },
    });
    top = 88;
  }
  const footerH = 44;
  const auto = spec.size === 'auto';
  elements.push({
    id: 'text',
    type: 'text',
    x: 40,
    y: top,
    w: 720,
    h: 480 - top - footerH - 12,
    props: {
      text: spec.text,
      size: spec.size === 'auto' ? 120 : spec.size,
      minSize: 18,
      autoscale: auto,
      wrap: true,
      lineHeight: 1.25,
      color: spec.color,
      align: spec.align,
      valign: 'middle',
      bold: spec.template !== 'plain',
    },
  });
  const stamp = `${formatDayMonth(createdAt, timeZone)} ${formatTime(createdAt, timeZone)}`;
  elements.push({
    id: 'footer',
    type: 'text',
    x: 40,
    y: 480 - footerH,
    w: 720,
    h: footerH - 8,
    props: { text: spec.author ? `${spec.author} · ${stamp}` : stamp, size: 22, color: spec.color, align: 'right', valign: 'middle', wrap: false },
  });
  return { id, name: 'Message', background: spec.background, elements };
}

/** Full-screen image, optionally with a caption in a white band at the bottom. */
export function imagePage(
  imageId: string,
  o: { fit: 'cover' | 'contain'; dither: DitherAlgorithm; caption?: string | null },
  id = 'image',
): PageInput {
  const elements: ElementInput[] = [
    {
      id: 'img',
      type: 'image',
      x: 0,
      y: 0,
      w: 800,
      h: 480,
      props: { imageId, fit: o.fit, background: 'white' },
      render: { mode: 'dither', dither: { algorithm: o.dither } },
    },
  ];
  if (o.caption) {
    elements.push({
      id: 'caption',
      type: 'text',
      x: 0,
      y: 428,
      w: 800,
      h: 52,
      style: { fill: 'white' },
      props: { text: o.caption, size: 28, align: 'center', valign: 'middle', wrap: false, padding: 8 },
    });
  }
  return { id, name: 'Image', elements };
}

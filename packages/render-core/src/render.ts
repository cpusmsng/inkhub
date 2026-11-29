import { canvasSize, type Element, type Page, type PaletteColor, type Pattern } from '@inkhub/protocol';
import type { CanvasFactory, Ctx2D } from './canvas.js';
import { IndexedFrame } from './frame.js';
import { defaultRenderData, type RenderData } from './data.js';
import { DEFAULT_DITHER, drawImage } from './dither.js';
import { codeOf, IDEAL_RGB } from './palette.js';
import { layoutText } from './text.js';
import { expandWidgets } from './widgets.js';

/**
 * Renders a page into an indexed frame. Each element is drawn in passes (fill,
 * stroke, text). A pass is drawn with antialiasing in an opaque color into a helper
 * canvas and a pixel gets the palette color when coverage (alpha) >= the threshold. The result is sharp
 * edges in the exact panel colors without color fringes (crisp mode).
 */

type Paint = { color: PaletteColor; pattern: null } | { color: null; pattern: Pattern };

interface Pass {
  paint: Paint;
  draw: (ctx: Ctx2D) => void;
}

export interface RenderOptions {
  createCanvas: CanvasFactory;
  /** data for the board, steps and images (without it they are drawn empty) */
  data?: RenderData;
}

export interface RenderResult {
  /** frame in the panel orientation (always 800x480 for the e1002) */
  frame: IndexedFrame;
  /** elements whose text did not fit (for a warning in the editor) */
  truncated: string[];
  /** images missing from the data (drawn as a placeholder pattern) */
  missingImages: string[];
}

function patternCode(p: Pattern, x: number, y: number): number {
  let fg: boolean;
  switch (p.kind) {
    case 'checker50':
      fg = ((x + y) & 1) === 0;
      break;
    case 'checker25':
      fg = (x & 1) === 0 && (y & 1) === 0;
      break;
    case 'checker75':
      fg = !((x & 1) === 1 && (y & 1) === 1);
      break;
    case 'hatch':
      fg = (x + y) % 4 === 0;
      break;
    case 'hatchBack':
      fg = (((x - y) % 4) + 4) % 4 === 0;
      break;
    case 'dots':
      fg = x % 4 === 0 && y % 4 === 0;
      break;
  }
  return codeOf(fg ? p.fg : p.bg);
}

function fillPaint(el: Element): Paint | null {
  if (el.style.pattern) return { color: null, pattern: el.style.pattern };
  if (el.style.fill) return { color: el.style.fill, pattern: null };
  return null;
}

function shapePath(ctx: Ctx2D, el: Element): void {
  ctx.beginPath();
  if (el.type === 'ellipse') {
    ctx.ellipse(el.x + el.w / 2, el.y + el.h / 2, el.w / 2, el.h / 2, 0, 0, Math.PI * 2);
  } else if (el.type === 'polygon') {
    // points are 0–1 in the element box; the polygon is always closed
    for (const [i, [px, py]] of el.props.points.entries()) {
      const x = el.x + px * el.w;
      const y = el.y + py * el.h;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
  } else if (el.style.radius > 0) {
    ctx.roundRect(el.x, el.y, el.w, el.h, Math.min(el.style.radius, el.w / 2, el.h / 2));
  } else {
    ctx.rect(el.x, el.y, el.w, el.h);
  }
}

function strokePass(el: Element, draw: (ctx: Ctx2D) => void): Pass | null {
  if (!el.style.stroke || el.style.strokeWidth <= 0) return null;
  return {
    paint: { color: el.style.stroke, pattern: null },
    draw: (ctx) => {
      ctx.lineWidth = el.style.strokeWidth;
      ctx.setLineDash(el.style.dash ?? []);
      draw(ctx);
      ctx.stroke();
    },
  };
}

function passesFor(el: Element, truncated: string[]): Pass[] {
  const passes: Pass[] = [];
  const fill = fillPaint(el);

  switch (el.type) {
    case 'rect':
    case 'ellipse':
    case 'polygon': {
      if (fill) passes.push({ paint: fill, draw: (ctx) => (shapePath(ctx, el), ctx.fill()) });
      const s = strokePass(el, (ctx) => shapePath(ctx, el));
      if (s) passes.push(s);
      break;
    }
    case 'line': {
      const p = el.props;
      passes.push({
        paint: { color: el.style.stroke ?? 'black', pattern: null },
        draw: (ctx) => {
          ctx.lineWidth = el.style.strokeWidth > 0 ? el.style.strokeWidth : 1;
          ctx.lineCap = 'butt';
          ctx.setLineDash(el.style.dash ?? []);
          ctx.beginPath();
          ctx.moveTo(el.x + p.x1, el.y + p.y1);
          ctx.lineTo(el.x + p.x2, el.y + p.y2);
          ctx.stroke();
        },
      });
      break;
    }
    case 'text': {
      const p = el.props;
      if (fill) passes.push({ paint: fill, draw: (ctx) => (shapePath(ctx, el), ctx.fill()) });
      passes.push({
        paint: { color: p.color, pattern: null },
        draw: (ctx) => {
          const pad = p.padding;
          const innerW = Math.max(1, el.w - 2 * pad);
          const innerH = Math.max(1, el.h - 2 * pad);
          const layout = layoutText(ctx, p, innerW, innerH);
          if (layout.truncated) truncated.push(el.id);

          ctx.beginPath();
          ctx.rect(el.x, el.y, el.w, el.h);
          ctx.clip();
          ctx.textBaseline = 'alphabetic';
          ctx.textAlign = 'left';

          const m = ctx.measureText('Hgl');
          const asc = m.fontBoundingBoxAscent ?? layout.size * 0.93;
          const desc = m.fontBoundingBoxDescent ?? layout.size * 0.24;
          const blockH = layout.lines.length * layout.lineHeight;
          let top = el.y + pad;
          if (p.valign === 'middle') top += Math.floor((innerH - blockH) / 2);
          else if (p.valign === 'bottom') top += innerH - blockH;

          for (const [i, line] of layout.lines.entries()) {
            const lw = ctx.measureText(line).width;
            let x = el.x + pad;
            if (p.align === 'center') x += (innerW - lw) / 2;
            else if (p.align === 'right') x += innerW - lw;
            const baseline = top + i * layout.lineHeight + (layout.lineHeight - (asc + desc)) / 2 + asc;
            ctx.fillText(line, Math.round(x), Math.round(baseline));
          }
        },
      });
      const s = strokePass(el, (ctx) => shapePath(ctx, el));
      if (s) passes.push(s);
      break;
    }
    case 'image':
      if (fill) passes.push({ paint: fill, draw: (ctx) => (shapePath(ctx, el), ctx.fill()) });
      break;
    case 'board':
    case 'steps':
    case 'savings':
    case 'datetime':
    case 'countdown':
    case 'weather':
    case 'icon':
    case 'warnings':
    case 'calendar':
    case 'clock':
    case 'qr':
    case 'barcode':
    case 'chart':
    case 'table':
    case 'list':
    case 'gauge':
    case 'album':
    case 'buttons':
      // widgets and time elements are expanded beforehand (expandWidgets), drawImage draws images
      break;
    default: {
      // a new element type without a render = a compile error
      const unhandled: never = el;
      throw new Error(`passesFor: unknown element type ${(unhandled as Element).type}`);
    }
  }
  return passes;
}

/** Element bounds after rotation, with a margin for the stroke and antialiasing, clipped to the canvas. */
function bounds(el: Element, width: number, height: number) {
  // sharp polygon corners: a "miter" join can extend up to miterLimit/2 (10/2) × the stroke width
  const reach = el.type === 'polygon' ? el.style.strokeWidth * 5 : el.style.strokeWidth / 2;
  const margin = Math.ceil(reach) + 2;
  let xs: number[];
  let ys: number[];
  if (el.type === 'line') {
    xs = [el.x + el.props.x1, el.x + el.props.x2];
    ys = [el.y + el.props.y1, el.y + el.props.y2];
  } else {
    xs = [el.x, el.x + el.w];
    ys = [el.y, el.y + el.h];
  }
  if (el.rotation) {
    const cx = el.x + el.w / 2;
    const cy = el.y + el.h / 2;
    const a = (el.rotation * Math.PI) / 180;
    const pts: [number, number][] = [];
    for (const x of xs) for (const y of ys) pts.push([x, y]);
    xs = pts.map(([x, y]) => cx + (x - cx) * Math.cos(a) - (y - cy) * Math.sin(a));
    ys = pts.map(([x, y]) => cy + (x - cx) * Math.sin(a) + (y - cy) * Math.cos(a));
  }
  const x0 = Math.max(0, Math.floor(Math.min(...xs)) - margin);
  const y0 = Math.max(0, Math.floor(Math.min(...ys)) - margin);
  const x1 = Math.min(width, Math.ceil(Math.max(...xs)) + margin);
  const y1 = Math.min(height, Math.ceil(Math.max(...ys)) + margin);
  return { x0, y0, w: x1 - x0, h: y1 - y0 };
}

const ICON_PALETTE: [number, number, number, number][] = (['black', 'white', 'yellow', 'red', 'blue', 'green'] as const).map((c) => [...IDEAL_RGB[c], codeOf(c)] as [number, number, number, number]);

/**
 * Icon (SVG in exact palette colors): drawn with antialiasing and every pixel with alpha
 * above the threshold gets the nearest palette color – sharp edges without fringes, as with crisp.
 */
function drawIcon(ctx: Ctx2D, frame: IndexedFrame, el: Extract<Element, { type: 'icon' }>, data: RenderData, width: number, height: number): void {
  const img = data.icons?.get(`${el.props.set}/${el.props.name}`) ?? data.icons?.get(`${el.props.set}/not-available`);
  if (!img || !ctx.drawImage) return;
  const x0 = Math.max(0, Math.floor(el.x)), y0 = Math.max(0, Math.floor(el.y));
  const x1 = Math.min(width, Math.ceil(el.x + el.w)), y1 = Math.min(height, Math.ceil(el.y + el.h));
  if (x1 <= x0 || y1 <= y0) return;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(x0, y0, x1 - x0, y1 - y0);
  ctx.drawImage(img, el.x, el.y, el.w, el.h);
  const d = ctx.getImageData(x0, y0, x1 - x0, y1 - y0).data;
  const threshold = el.render.threshold;
  for (let y = 0; y < y1 - y0; y++)
    for (let x = 0; x < x1 - x0; x++) {
      const i = (y * (x1 - x0) + x) * 4;
      if (d[i + 3]! < threshold) continue;
      // ImageData is not premultiplied by alpha, RGB is the border color directly
      const r = d[i]!, g = d[i + 1]!, b = d[i + 2]!;
      let best = 0, bestD = Infinity;
      for (const [pr, pg, pb, code] of ICON_PALETTE) {
        const dist = (pr - r) ** 2 + (pg - g) ** 2 + (pb - b) ** 2;
        if (dist < bestD) (bestD = dist), (best = code);
      }
      frame.set(x0 + x, y0 + y, best);
    }
  ctx.clearRect(x0, y0, x1 - x0, y1 - y0);
}

export function renderPage(page: Page, opts: RenderOptions): RenderResult {
  const { width, height } = canvasSize(page);
  const frame = new IndexedFrame(width, height, page.background);
  const canvas = opts.createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('renderPage: canvas without a 2d context');
  const truncated: string[] = [];
  const missingImages: string[] = [];
  const data = opts.data ?? defaultRenderData();

  const origin = new Map<string, string>();
  for (const source of expandWidgets(ctx, page.elements, data, origin)) {
    if (source.hidden) continue;
    let el: Element = source;
    if (source.type === 'image') {
      const img = data.images?.get(source.props.imageId);
      if (img) {
        drawImage(frame, img, source, source.props.fit, source.props.background, { ...DEFAULT_DITHER, ...(source.render.dither ?? {}) });
        continue;
      }
      // missing image: a gray pattern, so it is obvious on the display (we do not change the input page)
      missingImages.push(source.props.imageId);
      el = { ...source, style: { ...source.style, pattern: { kind: 'checker50', fg: 'black', bg: 'white' } } };
    }
    if (el.type === 'icon') {
      drawIcon(ctx, frame, el, data, width, height);
      continue;
    }
    const b = bounds(el, width, height);
    if (b.w <= 0 || b.h <= 0) continue;
    const threshold = el.render.threshold;

    for (const pass of passesFor(el, truncated)) {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(b.x0, b.y0, b.w, b.h);
      ctx.save();
      if (el.rotation) {
        const cx = el.x + el.w / 2;
        const cy = el.y + el.h / 2;
        ctx.translate(cx, cy);
        ctx.rotate((el.rotation * Math.PI) / 180);
        ctx.translate(-cx, -cy);
      }
      ctx.fillStyle = '#000';
      ctx.strokeStyle = '#000';
      pass.draw(ctx);
      ctx.restore();

      const img = ctx.getImageData(b.x0, b.y0, b.w, b.h);
      const color = pass.paint.color ? codeOf(pass.paint.color) : -1;
      const pattern = pass.paint.pattern;
      for (let y = 0; y < b.h; y++) {
        for (let x = 0; x < b.w; x++) {
          if (img.data[(y * b.w + x) * 4 + 3]! < threshold) continue;
          const fx = b.x0 + x;
          const fy = b.y0 + y;
          frame.set(fx, fy, pattern ? patternCode(pattern, fx, fy) : color);
        }
      }
    }
  }

  // widget text is reported under the widget id (otherwise the editor would show an internal id "t~736")
  const reported = [...new Set(truncated.map((id) => origin.get(id) ?? id))];
  return { frame: page.orientation === 'portrait' ? frame.rotateCw() : frame, truncated: reported, missingImages };
}

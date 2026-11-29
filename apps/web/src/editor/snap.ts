import type { Box } from './model';

/**
 * Snapping: to edges and centers of other elements and the canvas (smart guides),
 * otherwise to the grid. Alt while dragging turns snapping off (handled by the caller).
 */

export interface Guide {
  /** v = vertical line at x = pos, h = horizontal at y = pos */
  orientation: 'v' | 'h';
  pos: number;
  from: number;
  to: number;
}

export interface SnapResult {
  dx: number;
  dy: number;
  guides: Guide[];
}

interface Opts {
  canvas: { w: number; h: number };
  grid: { size: number; snap: boolean };
  /** snap distance in page px */
  threshold: number;
}

const lines = (b: Box) => ({ v: [b.x, b.x + b.w / 2, b.x + b.w], h: [b.y, b.y + b.h / 2, b.y + b.h] });

function best(moving: number[], targets: { pos: number; box: Box | null }[], threshold: number) {
  let found: { diff: number; pos: number; box: Box | null } | null = null;
  for (const m of moving)
    for (const t of targets) {
      const diff = t.pos - m;
      if (Math.abs(diff) <= threshold && (!found || Math.abs(diff) < Math.abs(found.diff))) found = { diff, pos: t.pos, box: t.box };
    }
  return found;
}

/** Offset (dx, dy) that snaps `box` (when moving), and the guide lines to show. */
export function snapMove(box: Box, others: Box[], o: Opts): SnapResult {
  const canvasBox: Box = { x: 0, y: 0, w: o.canvas.w, h: o.canvas.h };
  const tv = [...others, canvasBox].flatMap((b) => lines(b).v.map((pos) => ({ pos, box: b === canvasBox ? null : b })));
  const th = [...others, canvasBox].flatMap((b) => lines(b).h.map((pos) => ({ pos, box: b === canvasBox ? null : b })));
  const m = lines(box);
  const bx = best(m.v, tv, o.threshold);
  const by = best(m.h, th, o.threshold);

  let dx = bx?.diff ?? 0;
  let dy = by?.diff ?? 0;
  if (!bx && o.grid.snap && o.grid.size > 1) dx = Math.round(box.x / o.grid.size) * o.grid.size - box.x;
  if (!by && o.grid.snap && o.grid.size > 1) dy = Math.round(box.y / o.grid.size) * o.grid.size - box.y;

  const guides: Guide[] = [];
  const moved: Box = { ...box, x: box.x + dx, y: box.y + dy };
  if (bx) {
    const ref = bx.box ?? canvasBox;
    guides.push({ orientation: 'v', pos: bx.pos, from: Math.min(moved.y, ref.y), to: Math.max(moved.y + moved.h, ref.y + ref.h) });
  }
  if (by) {
    const ref = by.box ?? canvasBox;
    guides.push({ orientation: 'h', pos: by.pos, from: Math.min(moved.x, ref.x), to: Math.max(moved.x + moved.w, ref.x + ref.w) });
  }
  return { dx, dy, guides };
}

/**
 * Edge snapping on resize: which edges move is determined by comparing with the old box.
 * Returns the new box (fixed edges stay in place).
 */
export function snapResize(oldBox: Box, next: Box, others: Box[], o: Opts): { box: Box; guides: Guide[] } {
  const canvasBox: Box = { x: 0, y: 0, w: o.canvas.w, h: o.canvas.h };
  const all = [...others, canvasBox];
  const tv = all.flatMap((b) => lines(b).v.map((pos) => ({ pos, box: b === canvasBox ? null : b })));
  const th = all.flatMap((b) => lines(b).h.map((pos) => ({ pos, box: b === canvasBox ? null : b })));
  let { x, y } = next;
  let r = next.x + next.w;
  let b = next.y + next.h;
  const guides: Guide[] = [];
  const snapEdge = (val: number, targets: typeof tv, orient: 'v' | 'h') => {
    const f = best([val], targets, o.threshold);
    if (f) {
      guides.push({ orientation: orient, pos: f.pos, from: 0, to: orient === 'v' ? o.canvas.h : o.canvas.w });
      return f.pos;
    }
    return o.grid.snap && o.grid.size > 1 ? Math.round(val / o.grid.size) * o.grid.size : val;
  };
  const eps = 0.5;
  if (Math.abs(next.x - oldBox.x) > eps) x = snapEdge(x, tv, 'v');
  if (Math.abs(next.x + next.w - (oldBox.x + oldBox.w)) > eps) r = snapEdge(r, tv, 'v');
  if (Math.abs(next.y - oldBox.y) > eps) y = snapEdge(y, th, 'h');
  if (Math.abs(next.y + next.h - (oldBox.y + oldBox.h)) > eps) b = snapEdge(b, th, 'h');
  return { box: { x, y, w: Math.max(1, r - x), h: Math.max(1, b - y) }, guides };
}

/** Align and distribute. Returns offsets dx, dy for each box. */
export type AlignKind = 'left' | 'hcenter' | 'right' | 'top' | 'vcenter' | 'bottom' | 'hdistribute' | 'vdistribute';

/**
 * `to`: what to align to – `selection` = selection bounds (default), `canvas` = the canvas.
 * A single element always aligns to the canvas.
 */
export function alignOffsets(boxes: Box[], kind: AlignKind, canvas: { w: number; h: number }, to: 'selection' | 'canvas' = 'selection'): { dx: number; dy: number }[] {
  const ref: Box =
    boxes.length === 1 || to === 'canvas'
      ? { x: 0, y: 0, w: canvas.w, h: canvas.h }
      : (() => {
          const x = Math.min(...boxes.map((b) => b.x)), y = Math.min(...boxes.map((b) => b.y));
          return { x, y, w: Math.max(...boxes.map((b) => b.x + b.w)) - x, h: Math.max(...boxes.map((b) => b.y + b.h)) - y };
        })();
  if (kind === 'hdistribute' || kind === 'vdistribute') {
    const horiz = kind === 'hdistribute';
    const order = boxes.map((b, i) => ({ b, i })).sort((p, q) => (horiz ? p.b.x - q.b.x : p.b.y - q.b.y));
    const total = order.reduce((s, { b }) => s + (horiz ? b.w : b.h), 0);
    const span = horiz ? ref.w : ref.h;
    const gap = order.length > 1 ? (span - total) / (order.length - 1) : 0;
    const out = boxes.map(() => ({ dx: 0, dy: 0 }));
    let pos = horiz ? ref.x : ref.y;
    for (const { b, i } of order) {
      if (horiz) out[i] = { dx: Math.round(pos - b.x), dy: 0 };
      else out[i] = { dx: 0, dy: Math.round(pos - b.y) };
      pos += (horiz ? b.w : b.h) + gap;
    }
    return out;
  }
  return boxes.map((b) => {
    switch (kind) {
      case 'left':
        return { dx: ref.x - b.x, dy: 0 };
      case 'hcenter':
        return { dx: Math.round(ref.x + ref.w / 2 - (b.x + b.w / 2)), dy: 0 };
      case 'right':
        return { dx: ref.x + ref.w - (b.x + b.w), dy: 0 };
      case 'top':
        return { dx: 0, dy: ref.y - b.y };
      case 'vcenter':
        return { dx: 0, dy: Math.round(ref.y + ref.h / 2 - (b.y + b.h / 2)) };
      case 'bottom':
        return { dx: 0, dy: ref.y + ref.h - (b.y + b.h) };
    }
  });
}

/**
 * Exact gap: elements in reading order (horizontally from the left, vertically from the top) one after
 * another with a `gap` px gap. The first stays in place, the other axis does not change.
 */
export function gapOffsets(boxes: Box[], axis: 'h' | 'v', gap: number): { dx: number; dy: number }[] {
  const horiz = axis === 'h';
  const order = boxes
    .map((b, i) => ({ b, i }))
    .sort((p, q) => (horiz ? p.b.x - q.b.x || p.b.y - q.b.y : p.b.y - q.b.y || p.b.x - q.b.x));
  const out = boxes.map(() => ({ dx: 0, dy: 0 }));
  let pos: number | null = null;
  for (const { b, i } of order) {
    const start = horiz ? b.x : b.y;
    const target: number = pos ?? start;
    out[i] = horiz ? { dx: Math.round(target - start), dy: 0 } : { dx: 0, dy: Math.round(target - start) };
    pos = target + (horiz ? b.w : b.h) + gap;
  }
  return out;
}

/** Same width/height as the reference (first selected) element: new size for each box. */
export function sameSize(boxes: Box[], primary: number, dim: 'w' | 'h'): Box[] {
  const ref = boxes[primary];
  if (!ref) return boxes;
  return boxes.map((b) => ({ ...b, [dim]: ref[dim] }));
}

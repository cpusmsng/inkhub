import { describe, expect, it } from 'vitest';
import { alignOffsets, gapOffsets, sameSize, snapMove, snapResize } from './snap';

const opts = { canvas: { w: 800, h: 480 }, grid: { size: 8, snap: true }, threshold: 6 };

describe('snapping', () => {
  it('to the grid when no guide line is near', () => {
    const r = snapMove({ x: 101, y: 203, w: 50, h: 30 }, [], { ...opts, threshold: 0 });
    expect([r.dx, r.dy]).toEqual([3, -3]); // 101 → 104, 203 → 200
    expect(r.guides).toEqual([]);
  });

  it('to another element edge takes precedence over the grid and shows a guide line', () => {
    const r = snapMove({ x: 203, y: 50, w: 40, h: 40 }, [{ x: 100, y: 300, w: 100, h: 50 }], opts);
    expect(r.dx).toBe(-3); // left edge to the right edge (x = 200)
    expect(r.guides[0]).toMatchObject({ orientation: 'v', pos: 200 });
  });

  it('center to the canvas center', () => {
    const r = snapMove({ x: 352, y: 10, w: 100, h: 20 }, [], opts);
    expect(r.dx).toBe(-2); // center 402 → 400
    expect(r.guides.some((g) => g.orientation === 'v' && g.pos === 400)).toBe(true);
  });

  it('without grid and far from everything nothing moves', () => {
    const r = snapMove({ x: 123, y: 77, w: 10, h: 10 }, [], { ...opts, grid: { size: 8, snap: false }, threshold: 1 });
    expect([r.dx, r.dy]).toEqual([0, 0]);
  });

  it('resize snaps only the moving edges', () => {
    const r = snapResize({ x: 16, y: 16, w: 100, h: 100 }, { x: 16, y: 16, w: 107, h: 100 }, [], { ...opts, threshold: 0 });
    expect(r.box).toEqual({ x: 16, y: 16, w: 104, h: 100 });
  });
});

describe('alignment', () => {
  const boxes = [
    { x: 10, y: 10, w: 20, h: 20 },
    { x: 100, y: 50, w: 40, h: 10 },
    { x: 300, y: 30, w: 20, h: 20 },
  ];
  it('left to the leftmost', () => {
    expect(alignOffsets(boxes, 'left', opts.canvas).map((o) => o.dx)).toEqual([0, -90, -290]);
  });
  it('distribute horizontally: equal gaps', () => {
    const o = alignOffsets(boxes, 'hdistribute', opts.canvas);
    const xs = boxes.map((b, i) => b.x + o[i]!.dx);
    expect(xs[1]! - (xs[0]! + 20)).toBe(xs[2]! - (xs[1]! + 40));
  });
  it('a single element centers on the canvas', () => {
    expect(alignOffsets([{ x: 0, y: 0, w: 100, h: 100 }], 'hcenter', opts.canvas)[0]).toEqual({ dx: 350, dy: 0 });
  });
});

describe('multi-select', () => {
  const boxes = [
    { x: 300, y: 30, w: 20, h: 20 },
    { x: 10, y: 10, w: 20, h: 20 },
    { x: 100, y: 50, w: 40, h: 10 },
  ];
  const place = (o: { dx: number; dy: number }[]) => boxes.map((b, i) => ({ ...b, x: b.x + o[i]!.dx, y: b.y + o[i]!.dy }));

  it('exact gap horizontally: in order from the left, the first stays, the other axis does not change', () => {
    const r = place(gapOffsets(boxes, 'h', 12));
    expect(r.map((b) => b.x)).toEqual([10 + 20 + 12 + 40 + 12, 10, 10 + 20 + 12]);
    expect(r.map((b) => b.y)).toEqual([30, 10, 50]);
  });

  it('exact gap vertically (also zero and negative)', () => {
    const r = place(gapOffsets(boxes, 'v', 0));
    // order from the top: [1] y=10, [0] y=30, [2] y=50
    expect(r.map((b) => b.y)).toEqual([30, 10, 50]);
    const n = place(gapOffsets(boxes, 'v', -5));
    expect(n.map((b) => b.y)).toEqual([25, 10, 40]);
  });

  it('same size as the first selected', () => {
    expect(sameSize(boxes, 2, 'w').map((b) => b.w)).toEqual([40, 40, 40]);
    expect(sameSize(boxes, 0, 'h').map((b) => b.h)).toEqual([20, 20, 20]);
    expect(sameSize(boxes, 0, 'h').map((b) => b.x)).toEqual([300, 10, 100]);
  });

  it('align to the canvas with multiple elements too', () => {
    expect(alignOffsets(boxes, 'right', { w: 800, h: 480 }, 'canvas').map((o) => o.dx)).toEqual([480, 770, 660]);
    expect(alignOffsets(boxes, 'right', { w: 800, h: 480 }).map((o) => o.dx)).toEqual([0, 290, 180]);
  });
});

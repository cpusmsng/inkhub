import { describe, expect, it } from 'vitest';
import type { TelemetryHistory } from '../api-f5';
import { nearestIndex, PC_W, powerChart } from './PowerChart';

const h = (points: TelemetryHistory['points']): TelemetryHistory => ({
  since: '2026-11-01T00:00:00.000Z',
  until: '2026-11-02T00:00:00.000Z',
  bucket_s: 3600,
  points,
  samples: points.length,
  avg_awake_ms: null,
  saver: 'off',
});

describe('battery chart in the tile', () => {
  it('points only with percent, time on the x axis, a gap breaks the line, USB spans', () => {
    const c = powerChart(
      h([
        { t: '2026-11-01T00:00:00.000Z', pct: 100, mv: 4150, usb: false, n: 2 },
        { t: '2026-11-01T01:00:00.000Z', pct: null, mv: null, usb: false, n: 0 },
        { t: '2026-11-01T02:00:00.000Z', pct: 98, mv: 4120, usb: true, n: 1 },
        { t: '2026-11-01T12:00:00.000Z', pct: 50, mv: 3800, usb: false, n: 1 },
      ]),
    );
    expect(c.points.map((p) => p.pct)).toEqual([100, 98, 50]);
    expect(c.points[0]!.x).toBe(0);
    expect(c.points[2]!.x).toBeCloseTo(PC_W / 2);
    // 100 % at the top, 50 % in the middle of the axis
    expect(c.points[0]!.y).toBeLessThan(c.points[2]!.y);
    expect(c.d.match(/M/g)).toHaveLength(2);
    expect(c.usb).toHaveLength(1);
  });

  it('nearest point to the pointer', () => {
    const pts = [{ x: 0 }, { x: 100 }, { x: 200 }];
    expect(nearestIndex(pts, 40)).toBe(0);
    expect(nearestIndex(pts, 160)).toBe(2);
    expect(nearestIndex([], 10)).toBe(-1);
  });
});

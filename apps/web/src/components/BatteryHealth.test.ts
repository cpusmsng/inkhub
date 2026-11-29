import { describe, expect, it } from 'vitest';
import type { BatteryHistory } from '../api-battery';
import { olderThan, voltageChart, volts } from './BatteryHealth';

const base = (over: Partial<BatteryHistory> = {}): BatteryHistory => ({
  since: '2026-11-01T00:00:00.000Z',
  until: '2026-11-02T00:00:00.000Z',
  bucket_s: 3600,
  points: [],
  resets: [],
  health: {
    level: 'ok',
    verdict: 'The battery looks fine.',
    reasons: [],
    stats: { samples: 0, rest_mv: null, sag_median_mv: null, sag_max_mv: null, load_min_mv: null, drop_24h_mv: null, pct_jumps: 0, brownouts: 0, died_awake: 0, power_ons: 0, crashes: 0 },
    updated_at: '2026-11-02T00:00:00.000Z',
  },
  thresholds: { windowDays: 7, sagWatchMv: 250, sagBadMv: 400, chargedRestMv: 3700, loadWatchMv: 3450, loadBadMv: 3300, dropWatchMv: 200, dropBadMv: 350, pctJump: 15, pctJumpCount: 2, emptyMv: 3450, powerOnWatch: 3, minSamples: 3 },
  fw: '0.3.1',
  ...over,
});

describe('voltage chart', () => {
  it('rest and load lines, a gap breaks the line, restarts outside the window are not drawn', () => {
    const c = voltageChart(
      base({
        points: [
          { t: '2026-11-01T00:00:00.000Z', rest_mv: 4000, load_mv: 3800, usb: false },
          { t: '2026-11-01T01:00:00.000Z', rest_mv: 3990, load_mv: null, usb: true },
          { t: '2026-11-01T12:00:00.000Z', rest_mv: 3900, load_mv: 3700, usb: false },
        ],
        resets: [
          { at: '2026-11-01T06:00:00.000Z', reason: 'brownout', legacy: false, label: 'Brownout', class: 'power', usb: false, rest_mv: 3900, prev_state: 'awake', prev_phase: null, prev_min_mv: 3200, prev_last_mv: 3700, prev_uptime_ms: 1000, prev_at: null, boot_count: 3, fw: '0.3.1' },
          { at: '2026-10-01T06:00:00.000Z', reason: 'power_on', legacy: true, label: 'x', class: 'legacy', usb: null, rest_mv: null, prev_state: null, prev_phase: null, prev_min_mv: null, prev_last_mv: null, prev_uptime_ms: null, prev_at: null, boot_count: null, fw: null },
        ],
      }),
    );
    expect(c.rest.split('M')).toHaveLength(3); // two segments
    expect(c.load.split('M')).toHaveLength(3); // not joined across USB and the gap
    expect(c.usb).toHaveLength(1);
    expect(c.resets).toHaveLength(1);
    expect(c.resets[0]!.cls).toBe('power');
    // axis: 4.3 V at the top, 3.0 V at the bottom, clamped outside the range
    expect(c.y(4300)).toBeLessThan(c.y(3000));
    expect(c.y(5000)).toBe(c.y(4300));
    expect(c.y(2000)).toBe(c.y(3000));
  });

  it('voltage format and version comparison', () => {
    expect(volts(3456)).toBe('3.46 V');
    expect(volts(3300, 1)).toBe('3.3 V');
    expect(volts(null)).toBe('–');
    expect(olderThan('0.3.0', '0.3.1')).toBe(true);
    expect(olderThan('0.10.0', '0.3.1')).toBe(false);
    expect(olderThan('0.3.1', '0.3.1')).toBe(false);
  });
});

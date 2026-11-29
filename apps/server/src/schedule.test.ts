/** Scheduling: rules (also over midnight and on time changes), quiet hours, battery, rotation. */
import type { ScheduleRule } from '@inkhub/protocol';
import { describe, expect, it } from 'vitest';
import {
  activeRule,
  advanceByTime,
  batterySaver,
  localParts,
  nextRuleBoundary,
  parsePlaylist,
  quietEndsAt,
  ruleActive,
  ruleWindowEnd,
  zonedTime,
} from './services/schedule.js';

const TZ = 'Europe/Berlin';
const rule = (r: Partial<ScheduleRule>): ScheduleRule => ({ id: 'r', days: [1, 2, 3, 4, 5], from: '06:00', to: '09:00', pageId: 'morning', enabled: true, ...r });
/** local time in Berlin → Date */
const bA = (iso: string) => {
  const [d, t] = iso.split('T') as [string, string];
  const [y, m, day] = d.split('-').map(Number) as [number, number, number];
  return zonedTime(y, m, day, t, TZ);
};

describe('time zone', () => {
  it('zonedTime in winter (+1) and in summer (+2)', () => {
    expect(bA('2026-11-09T06:00').toISOString()).toBe('2026-11-09T05:00:00.000Z');
    expect(bA('2026-07-01T06:00').toISOString()).toBe('2026-07-01T04:00:00.000Z');
  });

  it('a nonexistent time when DST starts (29 Mar 2026 02:30) moves forward', () => {
    expect(bA('2026-03-29T02:30').toISOString()).toBe('2026-03-29T01:30:00.000Z');
    expect(localParts(bA('2026-03-29T02:30'), TZ).hhmm).toBe('03:30');
  });

  it('an ambiguous time when DST ends (25 Oct 2026 02:30) takes the first occurrence', () => {
    expect(bA('2026-10-25T02:30').toISOString()).toBe('2026-10-25T00:30:00.000Z');
  });

  it('weekday by local time, not UTC', () => {
    // Monday 00:30 local = Sunday 23:30 UTC
    expect(localParts(new Date('2026-11-08T23:30:00Z'), TZ)).toMatchObject({ weekday: 1, hhmm: '00:30' });
  });
});

describe('rules', () => {
  it('Mon–Fri 6:00–9:00: Monday morning yes, Saturday no, 9:00 no longer', () => {
    const r = rule({});
    expect(ruleActive(r, bA('2026-11-09T06:00'), TZ)).toBe(true);
    expect(ruleActive(r, bA('2026-11-09T08:59'), TZ)).toBe(true);
    expect(ruleActive(r, bA('2026-11-09T09:00'), TZ)).toBe(false);
    expect(ruleActive(r, bA('2026-11-14T07:00'), TZ)).toBe(false);
    expect(ruleActive({ ...r, enabled: false }, bA('2026-11-09T07:00'), TZ)).toBe(false);
  });

  it('a window over midnight belongs to its start day: Fri 22:00–02:00 applies on Saturday at 1:00, not on Friday at 1:00', () => {
    const r = rule({ days: [5], from: '22:00', to: '02:00' });
    expect(ruleActive(r, bA('2026-11-13T23:00'), TZ)).toBe(true); // piatok
    expect(ruleActive(r, bA('2026-11-14T01:00'), TZ)).toBe(true); // Saturday morning
    expect(ruleActive(r, bA('2026-11-13T01:00'), TZ)).toBe(false); // Friday morning (belongs to Thursday)
    expect(ruleActive(r, bA('2026-11-14T02:00'), TZ)).toBe(false);
  });

  it('from == to is the whole day', () => {
    const r = rule({ days: [7], from: '00:00', to: '00:00' });
    expect(ruleActive(r, bA('2026-11-15T00:00'), TZ)).toBe(true);
    expect(ruleActive(r, bA('2026-11-15T23:59'), TZ)).toBe(true);
    expect(ruleActive(r, bA('2026-11-16T00:00'), TZ)).toBe(false);
  });

  it('priority = order, a rule with a missing page is skipped', () => {
    const a = rule({ id: 'a', pageId: 'deleted' });
    const b = rule({ id: 'b', pageId: 'morning' });
    const c = rule({ id: 'c', pageId: 'other' });
    expect(activeRule([a, b, c], bA('2026-11-09T07:00'), TZ, (id) => id !== 'deleted')?.id).toBe('b');
  });

  it('next boundary: start and end, over the weekend to Monday', () => {
    const r = rule({});
    expect(nextRuleBoundary([r], bA('2026-11-09T05:00'), TZ)?.toISOString()).toBe(bA('2026-11-09T06:00').toISOString());
    expect(nextRuleBoundary([r], bA('2026-11-09T07:00'), TZ)?.toISOString()).toBe(bA('2026-11-09T09:00').toISOString());
    expect(nextRuleBoundary([r], bA('2026-11-13T10:00'), TZ)?.toISOString()).toBe(bA('2026-11-16T06:00').toISOString());
    expect(nextRuleBoundary([{ ...r, enabled: false }], bA('2026-11-13T10:00'), TZ)).toBeNull();
  });

  it('boundary over midnight and the end of the window', () => {
    const r = rule({ days: [5], from: '22:00', to: '02:00' });
    expect(nextRuleBoundary([r], bA('2026-11-13T23:00'), TZ)?.toISOString()).toBe(bA('2026-11-14T02:00').toISOString());
    expect(ruleWindowEnd(r, bA('2026-11-14T01:00'), TZ)?.toISOString()).toBe(bA('2026-11-14T02:00').toISOString());
    expect(ruleWindowEnd(r, bA('2026-11-14T03:00'), TZ)).toBeNull();
  });

  it('DST: a 6:00 rule on Sunday after DST ends starts at 6:00 local time', () => {
    const r = rule({ days: [7], from: '06:00', to: '09:00' });
    // on 25 Oct 2026 at 3:00 summer time the clock goes to 2:00 winter time; the day has 25 h
    const b = nextRuleBoundary([r], bA('2026-10-25T00:30'), TZ)!;
    expect(b.toISOString()).toBe('2026-10-25T05:00:00.000Z');
    expect(localParts(b, TZ).hhmm).toBe('06:00');
    // in spring (29 Mar) the day has 23 h, still 6:00 local
    const s = nextRuleBoundary([r], bA('2026-03-29T00:30'), TZ)!;
    expect(s.toISOString()).toBe('2026-03-29T04:00:00.000Z');
  });
});

describe('quiet hours', () => {
  it('22:00–07:00: ends this morning or tomorrow morning, outside quiet hours null', () => {
    expect(quietEndsAt(bA('2026-11-09T23:10'), '22:00', '07:00', TZ)?.toISOString()).toBe(bA('2026-11-10T07:00').toISOString());
    expect(quietEndsAt(bA('2026-11-10T03:00'), '22:00', '07:00', TZ)?.toISOString()).toBe(bA('2026-11-10T07:00').toISOString());
    expect(quietEndsAt(bA('2026-11-10T07:00'), '22:00', '07:00', TZ)).toBeNull();
    expect(quietEndsAt(bA('2026-11-10T12:00'), '22:00', '22:00', TZ)).toBeNull();
  });

  it('quiet hours over a night with a time change last an hour longer', () => {
    const end = quietEndsAt(bA('2026-10-24T23:00'), '22:00', '07:00', TZ)!;
    expect(end.toISOString()).toBe('2026-10-25T06:00:00.000Z');
    expect((end.getTime() - bA('2026-10-24T23:00').getTime()) / 3600_000).toBe(9);
  });
});

describe('battery', () => {
  it('below 20 % double, below 10 % 2 h, on USB no change', () => {
    expect(batterySaver(1200, 50, false)).toEqual({ intervalS: 1200, level: 'off' });
    expect(batterySaver(1200, 19, false)).toEqual({ intervalS: 2400, level: 'low' });
    expect(batterySaver(1200, 9, false)).toEqual({ intervalS: 7200, level: 'critical' });
    expect(batterySaver(1200, 9, true)).toEqual({ intervalS: 1200, level: 'off' });
    expect(batterySaver(1200, null, false).level).toBe('off');
  });
});

describe('playlist', () => {
  it('the old format (array of ids) is converted', () => {
    expect(parsePlaylist('["a","b"]')).toEqual([
      { pageId: 'a', durationS: null },
      { pageId: 'b', durationS: null },
    ]);
    expect(parsePlaylist('[{"pageId":"a","durationS":600}]')).toEqual([{ pageId: 'a', durationS: 600 }]);
    expect(parsePlaylist('zle')).toEqual([]);
  });

  it('time rotation', () => {
    const t0 = new Date('2026-11-09T10:00:00Z');
    const at = (s: number) => new Date(t0.getTime() + s * 1000);
    expect(advanceByTime(0, t0, at(100), [300, 600])).toMatchObject({ index: 0, remainingS: 200 });
    expect(advanceByTime(0, t0, at(300), [300, 600])).toMatchObject({ index: 1, remainingS: 600 });
    expect(advanceByTime(0, t0, at(950), [300, 600])).toMatchObject({ index: 0, remainingS: 250 });
    // after a long outage: whole rounds are skipped
    expect(advanceByTime(0, t0, at(9000 * 3 + 100), [300, 600])).toMatchObject({ index: 0, remainingS: 200 });
  });
});

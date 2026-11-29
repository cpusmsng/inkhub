import { describe, expect, it } from 'vitest';
import { dragRule, quietSegments, ruleColor, ruleName, ruleSegments, snap, toHhmm, toMin, weekdayNow } from './program-model';

describe('Schedule timeline', () => {
  it('rule segments including across midnight and all day', () => {
    expect(ruleSegments({ days: [1], from: '06:00', to: '08:30' })).toEqual([{ day: 1, from: 360, to: 510, cont: false }]);
    // Sunday 22:00 → Monday 02:00
    expect(ruleSegments({ days: [7], from: '22:00', to: '02:00' })).toEqual([
      { day: 7, from: 1320, to: 1440, cont: false },
      { day: 1, from: 0, to: 120, cont: true },
    ]);
    expect(ruleSegments({ days: [3], from: '00:00', to: '00:00' })).toEqual([{ day: 3, from: 0, to: 1440, cont: false }]);
    expect(quietSegments('22:00', '07:00')).toHaveLength(14);
    expect(quietSegments('22:00', '22:00')).toEqual([]);
  });

  it('name, color, time', () => {
    expect(ruleName({ days: [1, 2, 3, 4, 5], from: '06:00', to: '08:30' })).toBe('Mon–Fri 06:00–08:30');
    expect(ruleName({ days: [6, 7], from: '00:00', to: '00:00' })).toBe('Sat, Sun all day');
    expect(ruleName({ days: [1, 3, 4, 5, 7], from: '18:00', to: '20:00' })).toBe('Mon, Wed–Fri, Sun 18:00–20:00');
    expect(ruleColor('weather')).toBe(ruleColor('weather'));
    expect(ruleColor('x')).toBeGreaterThanOrEqual(1);
    expect(toHhmm(toMin('07:45') + 30)).toBe('08:15');
    expect(toHhmm(1440)).toBe('00:00');
    expect(snap(367)).toBe(360);
    expect(weekdayNow(new Date('2026-11-09T10:00:00Z'), 'Europe/Berlin')).toBe(1);
  });

  it('dragging: move, edges, 15 min snap', () => {
    expect(dragRule({ from: '06:00', to: '08:30' }, 'move', 62)).toEqual({ from: '07:00', to: '09:30' });
    expect(dragRule({ from: '06:00', to: '08:30' }, 'from', 200)).toEqual({ from: '08:15', to: '08:30' });
    expect(dragRule({ from: '06:00', to: '08:30' }, 'to', -400)).toEqual({ from: '06:00', to: '06:15' });
    // across midnight: the end can be extended into the morning
    expect(dragRule({ from: '22:00', to: '01:00' }, 'to', 60)).toEqual({ from: '22:00', to: '02:00' });
  });
});

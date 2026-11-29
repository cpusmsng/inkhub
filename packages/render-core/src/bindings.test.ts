import { describe, expect, it } from 'vitest';
import { checkExpression, evalCondition, getPath, resolveTemplate } from './bindings.js';

const vars = {
  weather: { temp: -2.46, desc: 'Partly cloudy', days: [{ max: 8.2 }, { max: 9.6 }], time: '2026-11-08T12:30:00Z' },
  event: { active: false, title: 'Pancakes' },
  board: { count: 3 },
};

describe('bindings', () => {
  it('path and index', () => {
    expect(getPath(vars, 'weather.days.1.max')).toBe(9.6);
    expect(getPath(vars, 'weather.days[0].max')).toBe(8.2);
    expect(getPath(vars, 'weather.__proto__')).toBeUndefined();
    expect(getPath(vars, 'nothing.else')).toBeUndefined();
  });

  it('text with filters', () => {
    expect(resolveTemplate('{{ weather.temp | round }} °C', vars)).toBe('-2 °C');
    expect(resolveTemplate('{{ weather.temp | fixed(1) }}', vars)).toBe('-2.5');
    expect(resolveTemplate('{{ weather.desc | upper }}', vars)).toBe('PARTLY CLOUDY');
    expect(resolveTemplate('{{ event.title | truncate(4) }}', vars)).toBe('Pan…');
    expect(resolveTemplate('{{ nothing | default("–") }}', vars)).toBe('–');
    expect(resolveTemplate('{{ board.count | pad(3) }}', vars)).toBe('003');
    expect(resolveTemplate('{{ weather.time | date("HH:mm") }}', vars)).toBe('13:30');
    expect(resolveTemplate('no binding', vars)).toBe('no binding');
  });

  it('broken expression = ⚠, not an exception', () => {
    expect(resolveTemplate('{{ weather.temp | }}', vars)).toBe('⚠');
    expect(checkExpression('a <')).not.toBeNull();
    expect(checkExpression('weather.temp < 0 && !event.active')).toBeNull();
  });

  it('visibleIf', () => {
    expect(evalCondition('weather.temp < 0', vars)).toBe(true);
    expect(evalCondition('event.active', vars)).toBe(false);
    expect(evalCondition('!event.active && board.count >= 3', vars)).toBe(true);
    expect(evalCondition('weather.desc == "Partly cloudy" || false', vars)).toBe(true);
    expect(evalCondition('', vars)).toBe(true);
    expect(evalCondition('broken ((', vars)).toBe(true);
  });
});

/**
 * Golden tests of the calendar widget: five views with fixed data and `now`.
 * Look at the results: golden/calendar-*.png (and perceived/).
 */
import { fileURLToPath } from 'node:url';
import { Page, type ElementInput, type PageInput } from '@inkhub/protocol';
import { describe, expect, it } from 'vitest';
import { calendarTimeKey, expandCalendar, moreText } from './calendar.js';
import type { CalendarData, CalendarEvent, RenderData } from './data.js';
import { codeTable } from './palette.js';
import { renderPage } from './render.js';
import { readPngRgba, skiaCanvas, writePng } from './test-utils.js';

const GOLDEN_DIR = fileURLToPath(new URL('../golden/', import.meta.url));
const UPDATE = import.meta.env.MODE === 'golden';
const TZ = 'Europe/Berlin';
/** Saturday 7 Nov 2026, 10:30 in Berlin */
const NOW = new Date('2026-11-07T09:30:00Z');

/** local time in Berlin (November = UTC+1) → ISO */
const at = (day: number, hhmm: string, month = 11) => {
  const [h, m] = hhmm.split(':').map(Number) as [number, number];
  return new Date(Date.UTC(2026, month - 1, day, h - 1, m)).toISOString();
};
/** midnight of the local day */
const mid = (day: number, month = 11) => new Date(Date.UTC(2026, month - 1, day) - 3600_000).toISOString();

let n = 0;
const ev = (calendarId: string, title: string, start: string, end: string, o: Partial<CalendarEvent> = {}): CalendarEvent => ({
  id: `e${++n}`,
  calendarId,
  title,
  start,
  end,
  allDay: false,
  location: null,
  private: false,
  ...o,
});
const allDay = (calendarId: string, title: string, from: number, toExcl: number, month = 11) => ev(calendarId, title, mid(from, month), mid(toExcl, month), { allDay: true });

const R = 'ics_aaaaaaaaaaaa/main';
const J = 'g_bbbbbbbbbbbb/alex@example.com';
const S = 'g_bbbbbbbbbbbb/en#holiday';
const K = 'g_bbbbbbbbbbbb/clubs';

const CAL: CalendarData = {
  calendars: [
    { id: R, name: 'Family', color: 'red' },
    { id: J, name: 'Alex', color: 'blue' },
    { id: S, name: 'Holidays', color: 'green' },
    { id: K, name: 'Clubs', color: 'yellow' },
  ],
  events: [
    allDay(R, "Dora's birthday", 7, 8),
    ev(J, 'Morning run', at(7, '07:30'), at(7, '08:15')),
    ev(R, 'Market shopping', at(7, '11:00'), at(7, '12:00'), { location: 'Farmers market' }),
    ev(K, 'Football – Cyril, promotion match', at(7, '14:30'), at(7, '16:00'), { location: 'City Sports Hall' }),
    ev(J, 'Doctor', at(7, '16:30'), at(7, '17:00'), { private: true }),
    ev(R, 'Cinema: family film', at(7, '17:30'), at(7, '19:30')),
    ev(R, "Dinner at grandma and grandpa's", at(7, '19:45'), at(7, '22:00')),
    ev(J, 'Call with Peter', at(7, '21:00'), at(7, '21:30')),
    ev(K, 'Prepare for Monday', at(7, '22:00'), at(7, '22:30')),
    ev(R, 'Church', at(8, '09:30'), at(8, '10:30')),
    ev(R, 'Lunch with the neighbors', at(8, '12:00'), at(8, '14:00')),
    ev(J, 'Team meeting', at(9, '09:00'), at(9, '10:00')),
    ev(K, 'Piano', at(9, '16:30'), at(9, '17:15')),
    ev(K, 'Training', at(10, '18:00'), at(10, '19:30')),
    ev(J, 'Business trip to Leeds', at(11, '06:00'), at(12, '20:00')),
    ev(R, 'Parent-teacher meeting', at(11, '17:00'), at(11, '18:00')),
    allDay(R, 'Mountain holiday', 13, 16),
    ev(K, 'Training', at(17, '18:00'), at(17, '19:30')),
    allDay(S, 'Public holiday', 17, 18),
    ev(J, 'Dentist', at(19, '08:00'), at(19, '08:30')),
    ev(K, 'Training', at(24, '18:00'), at(24, '19:30')),
    ev(R, 'Nursery party', at(4, '10:00', 12), at(4, '11:00', 12)),
  ],
  syncedAt: '2026-11-07T09:25:00.000Z',
  stale: false,
};
const data = (cal: CalendarData = CAL, now = NOW): RenderData => ({ now, timeZone: TZ, calendar: cal });

type CalProps = Partial<Extract<ElementInput, { type: 'calendar' }>['props']>;
const widget = (id: string, props: CalProps, box = { x: 0, y: 0, w: 800, h: 480 }): ElementInput => ({ id, type: 'calendar', ...box, props });
const page = (id: string, elements: ElementInput[]): PageInput => ({ id, name: id, elements });

const scenes: Record<string, { page: PageInput; data: RenderData }> = {
  'calendar-today': { page: page('ct', [widget('c', { view: 'today_tomorrow', accent: 'black' })]), data: data() },
  'calendar-agenda': { page: page('ca', [widget('c', { view: 'agenda', days: 14, accent: 'blue', hidePrivate: true })]), data: data() },
  // narrow agenda in one column: days stacked, empty ones left out, long titles wrapped, no emoji
  'calendar-agenda-narrow': {
    page: page('can', [widget('c', { view: 'agenda', days: 7, columns: 1 }, { x: 0, y: 0, w: 412, h: 480 })]),
    data: data({
      ...CAL,
      events: [
        ev(R, '💸 Reminder: pay the football club and the membership fee for the whole year', at(7, '09:00'), at(7, '09:30')),
        ev(J, 'Morning run', at(7, '07:30'), at(7, '08:15')),
        ev(K, 'Football – Cyril, promotion match to the regional youth league', at(9, '14:30'), at(9, '16:00')),
        allDay(S, 'Public holiday', 10, 11),
      ],
    }),
  },
  'calendar-days3': { page: page('cd3', [widget('c', { view: 'days', dayCount: 3, accent: 'blue' })]), data: data() },
  'calendar-days1': { page: page('cd1', [widget('c', { view: 'days', dayCount: 1 }, { x: 0, y: 0, w: 412, h: 480 })]), data: data() },
  'calendar-two-weeks': { page: page('c2w', [widget('c', { view: 'two_weeks', accent: 'red' })]), data: data() },
  'calendar-week': { page: page('cw', [widget('c', { view: 'week', accent: 'red' })]), data: data() },
  'calendar-month': { page: page('cm', [widget('c', { view: 'month', accent: 'red' })]), data: data() },
  'calendar-next': {
    page: page('cn', [
      widget('n', { view: 'next', accent: 'blue' }, { x: 0, y: 0, w: 800, h: 300 }),
      // empty state (only the holiday calendar selected, nothing today and tomorrow)
      widget('e', { view: 'today_tomorrow', calendars: [S] }, { x: 0, y: 312, w: 392, h: 168 }),
      // small month with dots
      widget('m', { view: 'month', accent: 'blue' }, { x: 408, y: 312, w: 392, h: 168 }),
    ]),
    data: data({ ...CAL, stale: false }),
  },
  'calendar-stale': {
    page: page('cs', [widget('c', { view: 'today_tomorrow', accent: 'red' }, { x: 0, y: 0, w: 480, h: 800 })]),
    data: data({ ...CAL, stale: true, syncedAt: '2026-11-06T17:05:00.000Z' }),
  },
};
scenes['calendar-stale']!.page.orientation = 'portrait';

function texts(els: ElementInput[]): string[] {
  return els.flatMap((e) => (e.type === 'text' && e.props ? [String((e.props as { text?: string }).text)] : []));
}
const expand = (props: CalProps, d = data(), box = { x: 0, y: 0, w: 800, h: 480 }) => {
  const el = Page.parse(page('x', [widget('c', props, box)])).elements[0] as Extract<ReturnType<typeof Page.parse>['elements'][number], { type: 'calendar' }>;
  const canvas = skiaCanvas(10, 10);
  return expandCalendar(canvas.getContext('2d'), el, d);
};

describe('calendar', () => {
  it('Today and tomorrow: English headings, time HH:mm, "all day", "+N more"', () => {
    const t = texts(expand({ view: 'today_tomorrow' }, data(), { x: 0, y: 0, w: 800, h: 320 }));
    expect(t).toContain('Today, Saturday 7 November');
    expect(t).toContain('Tomorrow, Sunday 8 November');
    expect(t).toContain('all day');
    expect(t).toContain('07:30');
    expect(t).toContain('09:30');
    expect(t.some((x) => /^\+\d more/.test(x))).toBe(true);
  });

  it('formats in the data zone: 23:30 UTC is already Sunday in Berlin', () => {
    const t = texts(expand({ view: 'today_tomorrow' }, data(CAL, new Date('2026-11-07T23:30:00Z'))));
    expect(t).toContain('Today, Sunday 8 November');
    expect(t).toContain('Tomorrow, Monday 9 November');
  });

  it('a multi-day event is on every day it covers', () => {
    const t = texts(expand({ view: 'agenda', days: 10 }, data(), { x: 0, y: 0, w: 800, h: 2000 }));
    expect(t.filter((x) => x === 'Mountain holiday')).toHaveLength(3);
    expect(t.filter((x) => x === 'Business trip to Leeds')).toHaveLength(2);
    expect(t).toContain('until 20:00');
  });

  it('hidden private titles and the calendar filter', () => {
    expect(texts(expand({ view: 'agenda', hidePrivate: true }))).not.toContain('Doctor');
    expect(texts(expand({ view: 'agenda', hidePrivate: false }))).toContain('Doctor');
    const only = texts(expand({ view: 'agenda', calendars: [K], days: 3 }));
    expect(only).toContain('Piano');
    expect(only).not.toContain('Church');
  });

  it('empty state, no data and no calendars', () => {
    expect(texts(expand({ view: 'agenda', emptyText: 'Nothing' }, data({ ...CAL, events: [] })))).toEqual(['Nothing']);
    expect(texts(expand({ view: 'next' }, { now: NOW, timeZone: TZ }))).toEqual(['Calendar: loading…']);
    expect(texts(expand({ view: 'week' }, data({ calendars: [], events: [], syncedAt: null, stale: false })))).toEqual(['No calendar connected']);
    // a connected account, but nothing enabled: a different message (feedback 2026-11-08)
    expect(texts(expand({ view: 'week' }, data({ calendars: [], events: [], syncedAt: null, stale: false, sources: 1 })))).toEqual(['No calendar enabled – turn one on in Settings → Calendars']);
  });

  it('Next event: the ongoing one or the nearest one with a time', () => {
    const t = texts(expand({ view: 'next' }, data(CAL, new Date('2026-11-07T10:15:00Z'))));
    expect(t).toContain('Happening now');
    expect(t).toContain('Market shopping');
    expect(t).toContain('today 11:00–12:00');
    expect(t).toContain('Farmers market · Family');
  });

  it('calendarTimeKey: changes with the day and with the shown next event', () => {
    const els = Page.parse(page('k', [widget('n', { view: 'next' }), widget('t', { view: 'today_tomorrow' })])).elements;
    const k = (iso: string) => calendarTimeKey(els, new Date(iso), CAL, TZ);
    // 10:30 and 10:45: still waiting for Market shopping at 11:00
    expect(k('2026-11-07T09:30:00Z')).toBe(k('2026-11-07T09:45:00Z'));
    // 11:05: Market shopping is ongoing
    expect(k('2026-11-07T10:05:00Z')).not.toBe(k('2026-11-07T09:45:00Z'));
    // midnight in Berlin
    expect(k('2026-11-07T23:00:00Z')).toContain('|2026-11-08');
  });

  it('"more" text', () => {
    expect([1, 3, 5].map(moreText)).toEqual(['+1 more', '+3 more', '+5 more']);
  });

  for (const [name, { page: input, data: d }] of Object.entries(scenes)) {
    it(`golden ${name}`, () => {
      const { frame } = renderPage(Page.parse(input), { createCanvas: skiaCanvas, data: d });
      for (const c of new Set(frame.data)) expect([0, 1, 2, 3, 5, 6]).toContain(c);
      const path = `${GOLDEN_DIR}${name}.png`;
      const golden = readPngRgba(path);
      if (UPDATE || !golden) {
        writePng(path, frame);
        writePng(`${GOLDEN_DIR}perceived/${name}.png`, frame, 'perceived');
        if (!UPDATE) throw new Error(`golden ${name}.png did not exist, created – look at it`);
        return;
      }
      const t = codeTable('ideal');
      const ideal: Record<number, number> = {};
      for (const code of [0, 1, 2, 3, 5, 6]) ideal[(t[code * 3]! << 16) | (t[code * 3 + 1]! << 8) | t[code * 3 + 2]!] = code;
      let diff = 0;
      for (let i = 0; i < frame.data.length; i++) {
        const key = (golden.data[i * 4]! << 16) | (golden.data[i * 4 + 1]! << 8) | golden.data[i * 4 + 2]!;
        if (frame.data[i] !== ideal[key]) diff++;
      }
      expect(diff, `${name}: ${diff} differing pixels`).toBe(0);
    });
  }
});

import { WEATHER_DAY_ROWS, type Element, type ElementInput, type FontFamily, type PaletteColor, type WeatherDayRow, type WeatherLocation } from '@inkhub/protocol';
import type { Ctx2D } from './canvas.js';
import { formatPattern } from './datetime.js';
import type { RenderData } from './data.js';
import { fontString } from './text.js';

/**
 * Weather: normalized data (independent of the provider), mapping of WMO
 * codes to English text and Meteocons icons, and expansion of the widget into basic elements.
 */

export interface WeatherCurrent {
  time: string;
  temp: number;
  apparent: number | null;
  humidity: number | null;
  precip: number | null;
  code: number;
  isDay: boolean;
  wind: number | null;
  gust: number | null;
  windDir: number | null;
  pressure: number | null;
}
export interface WeatherHour {
  time: string;
  temp: number;
  precipProb: number | null;
  precip: number | null;
  code: number;
  isDay: boolean;
}
export interface WeatherDay {
  /** YYYY-MM-DD (local date) */
  date: string;
  code: number;
  tmax: number;
  tmin: number;
  /** average from the hourly data (SenseCraft has it, the API does not return it) */
  tavg: number | null;
  precipSum: number | null;
  precipProbMax: number | null;
  sunrise: string | null;
  sunset: string | null;
  uvMax: number | null;
  windMax: number | null;
}
export interface WeatherData {
  current: WeatherCurrent;
  hourly: WeatherHour[];
  daily: WeatherDay[];
  /** ISO download time */
  fetchedAt: string;
  source: string;
}

/** Location cache key (~100 m precision). */
export function locationKey(loc: Pick<WeatherLocation, 'lat' | 'lon'>): string {
  return `${loc.lat.toFixed(3)},${loc.lon.toFixed(3)}`;
}

// ── WMO → text and icon (table from ZADANIE 10.6) ────────────────────────────
const WMO: Record<number, { text: string; day: string; night?: string }> = {
  0: { text: 'Clear', day: 'clear-day', night: 'clear-night' },
  1: { text: 'Mostly clear', day: 'mostly-clear-day', night: 'mostly-clear-night' },
  2: { text: 'Partly cloudy', day: 'partly-cloudy-day', night: 'partly-cloudy-night' },
  3: { text: 'Overcast', day: 'overcast-day', night: 'overcast-night' },
  45: { text: 'Fog', day: 'fog-day', night: 'fog-night' },
  48: { text: 'Freezing fog', day: 'fog-day', night: 'fog-night' },
  51: { text: 'Light drizzle', day: 'drizzle' },
  53: { text: 'Drizzle', day: 'drizzle' },
  55: { text: 'Heavy drizzle', day: 'drizzle' },
  56: { text: 'Freezing drizzle', day: 'sleet' },
  57: { text: 'Freezing drizzle', day: 'sleet' },
  61: { text: 'Light rain', day: 'rain' },
  63: { text: 'Rain', day: 'rain' },
  65: { text: 'Heavy rain', day: 'extreme-rain' },
  66: { text: 'Freezing rain', day: 'sleet' },
  67: { text: 'Freezing rain', day: 'sleet' },
  71: { text: 'Light snow', day: 'snow' },
  73: { text: 'Snow', day: 'snow' },
  75: { text: 'Heavy snow', day: 'extreme-snow' },
  77: { text: 'Snow grains', day: 'snow' },
  80: { text: 'Showers', day: 'partly-cloudy-day-rain', night: 'partly-cloudy-night-rain' },
  81: { text: 'Rain showers', day: 'partly-cloudy-day-rain', night: 'partly-cloudy-night-rain' },
  82: { text: 'Heavy showers', day: 'extreme-rain' },
  85: { text: 'Snow showers', day: 'partly-cloudy-day-snow', night: 'partly-cloudy-night-snow' },
  86: { text: 'Snow showers', day: 'partly-cloudy-day-snow', night: 'partly-cloudy-night-snow' },
  95: { text: 'Thunderstorm', day: 'thunderstorms-day-rain', night: 'thunderstorms-night-rain' },
  96: { text: 'Thunderstorm with hail', day: 'thunderstorms-hail' },
  99: { text: 'Thunderstorm with hail', day: 'thunderstorms-hail' },
};

export function weatherText(code: number): string {
  return WMO[code]?.text ?? 'Unknown';
}

export function weatherIcon(code: number, isDay = true): string {
  const w = WMO[code];
  if (!w) return 'not-available';
  return !isDay && w.night ? w.night : w.day;
}

/** All icons the widget may need (the server loads them in advance). */
export const WEATHER_ICON_NAMES = [
  ...new Set(Object.values(WMO).flatMap((w) => [w.day, w.night].filter((x): x is string => !!x))),
  'not-available',
  'humidity',
  'wind',
  'thermometer',
  'raindrops',
  'umbrella',
  'sunrise',
  'sunset',
];

const WIND_DIRS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
export function windDirText(deg: number | null): string {
  if (deg === null) return '';
  return WIND_DIRS[Math.round(((deg % 360) + 360) % 360 / 45) % 8]!;
}

const r0 = (n: number | null | undefined) => (n === null || n === undefined ? '–' : String(Math.round(n)));
const deg = (n: number | null | undefined) => `${r0(n)}°`;

// ── layout ───────────────────────────────────────────────────────────────────
type Box = { x: number; y: number; w: number; h: number };
type WeatherEl = Extract<Element, { type: 'weather' }>;

let seq = 0;
const nid = (p: string) => `${p}~w${(seq = (seq + 1) % 1e6)}`;

function txt(
  b: Box,
  text: string,
  o: { size: number; bold?: boolean; color: PaletteColor; font: FontFamily; align?: 'left' | 'center' | 'right'; valign?: 'top' | 'middle' | 'bottom'; wrap?: boolean; name?: string },
): ElementInput {
  return {
    id: nid('t'),
    type: 'text',
    ...(o.name ? { name: o.name } : {}),
    ...b,
    props: {
      text,
      font: o.font,
      size: Math.max(8, Math.round(o.size)),
      bold: o.bold ?? false,
      color: o.color,
      align: o.align ?? 'left',
      valign: o.valign ?? 'middle',
      wrap: o.wrap ?? false,
      ellipsis: true,
      lineHeight: 1.15,
    },
  };
}

function icon(b: Box, name: string, set: WeatherEl['props']['iconSet'], label?: string): ElementInput {
  const s = Math.min(b.w, b.h);
  return { id: nid('i'), type: 'icon', ...(label ? { name: label } : {}), x: b.x + (b.w - s) / 2, y: b.y + (b.h - s) / 2, w: s, h: s, props: { name, set } };
}

/** The text shrinks to fit the width (on a single line). */
function fitSize(ctx: Ctx2D, text: string, font: FontFamily, bold: boolean, size: number, maxW: number): number {
  let s = Math.round(size);
  while (s > 8) {
    ctx.font = fontString({ font, bold, italic: false }, s);
    if (ctx.measureText(text).width <= maxW) break;
    s -= 1;
  }
  return s;
}

const WEEKDAYS_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function dayLabel(date: string, todayKey: string, i: number): string {
  if (date === todayKey) return 'Today';
  if (i === 1) return 'Tomorrow';
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return WEEKDAYS_SHORT[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]!;
}

/** r1 as in the bindings (`weather.days.N.*` have 1 decimal place) */
const r1 = (n: number | null | undefined) => (n === null || n === undefined ? null : Math.round(n * 10) / 10);
const mm = (n: number | null) => (n === null ? '–' : n.toLocaleString('en-GB', { minimumFractionDigits: 1, maximumFractionDigits: 1 }));

/** Weights of the daily column rows (the height is split between the enabled rows). */
const DAY_ROW_WEIGHT: Record<WeatherDayRow, number> = {
  label: 0.15,
  icon: 0.38,
  max: 0.17,
  min: 0.14,
  avg: 0.14,
  precipProb: 0.12,
  precipSum: 0.12,
  wind: 0.12,
  sunrise: 0.12,
  sunset: 0.12,
  uv: 0.12,
  desc: 0.12,
};

export const WEATHER_DAY_ROW_LABEL: Record<WeatherDayRow, string> = {
  label: 'day (Today, Tue…)',
  icon: 'icon',
  max: 'max',
  min: 'min',
  avg: 'average',
  precipProb: 'chance of precipitation',
  precipSum: 'precipitation (mm)',
  wind: 'wind (max)',
  sunrise: 'sunrise',
  sunset: 'sunset',
  uv: 'UV index',
  desc: 'description (Partly cloudy…)',
};

/** Day rows "like the other days" per the checked fields of the widget (`big` = Today and tomorrow). */
export function weatherSharedDayRows(f: WeatherEl['props']['fields'], big: boolean): WeatherDayRow[] {
  const on: Record<WeatherDayRow, boolean> = {
    label: f.dayLabel,
    icon: f.icon,
    max: f.temp,
    min: f.minmax,
    avg: f.avg,
    precipProb: f.precipProb,
    precipSum: f.precipSum,
    wind: f.windMax,
    sunrise: f.sunrise,
    sunset: f.sunset,
    uv: f.uv,
    // the description does not fit into narrow columns, so only for Today and tomorrow
    desc: f.description && big,
  };
  return WEATHER_DAY_ROWS.filter((k) => on[k]);
}

/** Rows of a specific day (index from today); null = the day is hidden. */
export function weatherDayRows(p: WeatherEl['props'], i: number, big: boolean): WeatherDayRow[] | null {
  const cfg = p.dayConfig[i];
  if (cfg?.mode === 'hidden') return null;
  if (cfg?.mode === 'custom') return WEATHER_DAY_ROWS.filter((k) => cfg.rows.includes(k));
  return weatherSharedDayRows(p.fields, big);
}

/**
 * Bindings instead of values: `src` is the name of the page's weather source (`weather`). The text gets
 * the expression `{{ weather.days.1.max | round }}°`, the icon `{{ weather.days.1.code | weather_icon }}`.
 * Font sizes are computed from the current values, so the result looks the same as the widget.
 */
export interface WeatherBind {
  src: string;
}

type Day = WeatherDay;

export function expandWeather(ctx: Ctx2D, el: WeatherEl, data: RenderData, bind?: WeatherBind): ElementInput[] {
  const p = el.props;
  const b: Box = { x: el.x, y: el.y, w: el.w, h: el.h };
  const w = data.weather?.get(locationKey(p.location)) ?? null;
  const c = p.color;
  const font = p.font;
  const out: ElementInput[] = [];
  const pad = Math.max(4, Math.round(Math.min(b.w, b.h) * 0.04));
  const inner: Box = { x: b.x + pad, y: b.y + pad, w: b.w - 2 * pad, h: b.h - 2 * pad };
  const S = bind?.src;
  /** a literal for the widget, an expression when expanded into elements */
  const B = (literal: string, tpl: () => string) => (S ? tpl() : literal);
  /** layer name only when expanded (the widget does not need it) */
  const label = (s: string) => (S ? s : undefined);
  // widget background and outline from the element style
  if (el.style.fill || el.style.pattern || (el.style.stroke && el.style.strokeWidth > 0)) {
    out.push({ id: nid('bg'), type: 'rect', ...(S ? { name: 'Weather · background' } : {}), ...b, style: el.style });
  }

  if (!w) {
    out.push(txt(inner, `Weather${p.location.name ? ` · ${p.location.name}` : ''}: loading…`, { size: Math.min(28, inner.h / 3), color: c, font, align: 'center', wrap: true }));
    return out;
  }

  // footer: location and source
  const footH = p.showLocation || p.showSource ? Math.max(14, Math.min(22, b.h * 0.08)) : 0;
  const area: Box = { ...inner, h: inner.h - footH };
  if (footH) {
    const parts = [p.showLocation ? p.location.name : '', p.showSource ? 'Weather: Open-Meteo.com' : ''].filter(Boolean).join(' · ');
    const tpl = () => [p.showLocation ? `{{ ${S}.place }}` : '', p.showSource ? 'Weather: Open-Meteo.com' : ''].filter(Boolean).join(' · ');
    out.push(txt({ x: inner.x, y: inner.y + inner.h - footH, w: inner.w, h: footH }, B(parts, tpl), { size: footH * 0.8, color: c, font, align: 'right', name: label('Weather · location') }));
  }

  const todayKey = formatPattern(data.now, 'yyyy-MM-dd', data.timeZone);
  const cur = w.current;

  const f = p.fields;

  /** Splits the height between the enabled rows by weight (disabled rows take no room). */
  const layoutRows = <K extends string>(box: Box, rows: [K, number, boolean][]): Partial<Record<K, Box>> => {
    const on = rows.filter(([, , show]) => show);
    const total = on.reduce((s, [, wgt]) => s + wgt, 0) || 1;
    const out2: Partial<Record<K, Box>> = {};
    let y = box.y;
    for (const [k, wgt] of on) {
      const h = (box.h * wgt) / total;
      out2[k] = { x: box.x, y, w: box.w, h };
      y += h;
    }
    return out2;
  };

  switch (p.preset) {
    case 'compact': {
      // icon | temperature | max/min
      const s = f.icon ? Math.min(area.h, area.w * 0.35) : 0;
      if (f.icon) out.push(icon({ x: area.x, y: area.y, w: s, h: area.h }, B(weatherIcon(cur.code, cur.isDay), () => `{{ ${S}.code | weather_icon(${S}.is_day) }}`), p.iconSet, label('Weather · icon')));
      const rest: Box = { x: area.x + (s ? s + pad : 0), y: area.y, w: area.w - (s ? s + pad : 0), h: area.h };
      const today = w.daily.find((d) => d.date === todayKey) ?? w.daily[0];
      const r = layoutRows(rest, [
        ['temp', 0.62, f.temp],
        ['desc', 0.3, f.description],
        ['minmax', 0.38, f.minmax && !!today],
      ]);
      if (r.temp) {
        const t = deg(cur.temp);
        out.push(txt(r.temp, B(t, () => `{{ ${S}.temperature | round }}°`), { size: fitSize(ctx, t, font, true, r.temp.h * 0.9, rest.w), bold: true, color: p.accent, font, name: label('Weather · temperature') }));
      }
      if (r.desc) {
        const d = weatherText(cur.code);
        out.push(txt(r.desc, B(d, () => `{{ ${S}.code | weather_text }}`), { size: fitSize(ctx, d, font, false, r.desc.h * 0.75, rest.w), color: c, font, name: label('Weather · description') }));
      }
      if (r.minmax && today) {
        const mmx = `${deg(today.tmax)} / ${deg(today.tmin)}`;
        out.push(
          txt(r.minmax, B(mmx, () => `{{ ${S}.today.max | round }}° / {{ ${S}.today.min | round }}°`), {
            size: fitSize(ctx, mmx, font, false, r.minmax.h * 0.65, rest.w),
            color: c,
            font,
            name: label('Weather · max / min'),
          }),
        );
      }
      break;
    }
    case 'today_tomorrow':
    case 'days5':
    case 'days7': {
      const n = p.preset === 'today_tomorrow' ? 2 : p.days;
      const start = Math.max(0, w.daily.findIndex((d) => d.date === todayKey));
      const days = w.daily.slice(start, start + n);
      const big = n <= 2;
      // columns without hidden days; each day may have its own rows
      const cols = days.flatMap((d, i) => {
        const rows = weatherDayRows(p, i, big);
        return rows ? [{ d, i, rows: new Set(rows) }] : [];
      });
      const colW = area.w / Math.max(1, cols.length);
      const weight = (k: WeatherDayRow) => (k === 'icon' ? (big ? 0.33 : 0.38) : DAY_ROW_WEIGHT[k]);
      // a shared grid of rows (the union of the rows of all days), so that the rows are in one
      // line; a day with fewer rows leaves empty space
      const union = new Set(WEATHER_DAY_ROWS.filter((k) => cols.some((col) => col.rows.has(k))));
      const boxes = cols.map((col, ci) => {
        const all = layoutRows<WeatherDayRow>(
          { x: area.x + ci * colW, y: area.y, w: colW, h: area.h },
          WEATHER_DAY_ROWS.map((k): [WeatherDayRow, number, boolean] => [k, weight(k), union.has(k)]),
        );
        return Object.fromEntries(Object.entries(all).filter(([k]) => col.rows.has(k as WeatherDayRow))) as Partial<Record<WeatherDayRow, Box>>;
      });
      const blue: PaletteColor = p.color === 'white' ? 'white' : 'blue';
      const dl = (d: Day, i: number) => (big ? (i === 0 ? 'Today' : 'Tomorrow') : dayLabel(d.date, todayKey, i));
      /** cell text: value (also "–", for the font size), whether it is drawn, expression and style */
      type Cell = { text: string; show: boolean; tpl: () => string; bold?: boolean; color: PaletteColor; k: number };
      const cell = (key: Exclude<WeatherDayRow, 'icon'>, d: Day, i: number): Cell => {
        const v = (path: string, filters = '| round') => `{{ ${S}.days.${i}.${path} ${filters} }}`;
        const time = (iso: string | null) => (iso ? formatPattern(new Date(iso), 'H:mm', data.timeZone) : '–');
        switch (key) {
          case 'label': {
            const t = dl(d, i);
            return { text: t, show: true, tpl: () => (t === 'Today' || t === 'Tomorrow' ? t : v('date', '| date("EEE")')), bold: true, color: c, k: 0.8 };
          }
          case 'max':
            return { text: deg(d.tmax), show: true, tpl: () => `${v('max')}°`, bold: true, color: p.accent, k: 0.85 };
          case 'min':
            return { text: deg(d.tmin), show: true, tpl: () => `${v('min')}°`, color: c, k: 0.8 };
          case 'avg':
            return { text: `Ø ${deg(r1(d.tavg))}`, show: d.tavg !== null, tpl: () => `Ø ${v('avg')}°`, color: c, k: 0.8 };
          case 'precipProb':
            return { text: `${r0(d.precipProbMax)} %`, show: d.precipProbMax !== null, tpl: () => `${v('precip_prob')} %`, color: blue, k: 0.8 };
          case 'precipSum':
            return { text: `${mm(r1(d.precipSum))} mm`, show: d.precipSum !== null, tpl: () => `${v('precip_mm', '| fixed(1)')} mm`, color: blue, k: 0.8 };
          case 'wind':
            return { text: `${r0(r1(d.windMax))} km/h`, show: d.windMax !== null, tpl: () => `${v('wind_max')} km/h`, color: c, k: 0.8 };
          case 'sunrise':
            return { text: `↑ ${time(d.sunrise)}`, show: !!d.sunrise, tpl: () => `↑ ${v('sunrise', '| date("H:mm")')}`, color: c, k: 0.8 };
          case 'sunset':
            return { text: `↓ ${time(d.sunset)}`, show: !!d.sunset, tpl: () => `↓ ${v('sunset', '| date("H:mm")')}`, color: c, k: 0.8 };
          case 'uv':
            return { text: `UV ${r0(r1(d.uvMax))}`, show: d.uvMax !== null, tpl: () => `UV ${v('uv')}`, color: c, k: 0.8 };
          case 'desc':
            return { text: weatherText(d.code), show: true, tpl: () => v('code', '| weather_text'), color: c, k: 0.8 };
        }
      };
      // one font size per row for all columns (even when the days have different rows)
      const sizes = new Map<WeatherDayRow, number>();
      for (const key of WEATHER_DAY_ROWS) {
        if (key === 'icon') continue;
        let s = Infinity;
        cols.forEach((col, ci) => {
          const box = boxes[ci]![key];
          if (!box) return;
          const x = cell(key, col.d, col.i);
          s = Math.min(s, fitSize(ctx, x.text, font, !!x.bold, box.h * x.k, colW * 0.92));
        });
        if (s !== Infinity) sizes.set(key, s);
      }
      cols.forEach((col, ci) => {
        const r = boxes[ci]!;
        const dayName = dl(col.d, col.i);
        for (const key of WEATHER_DAY_ROWS) {
          const box = r[key];
          if (!box) continue;
          if (key === 'icon') {
            const name = B(weatherIcon(col.d.code, true), () => `{{ ${S}.days.${col.i}.code | weather_icon }}`);
            out.push(icon({ x: box.x + colW * 0.1, y: box.y, w: colW * 0.8, h: box.h }, name, p.iconSet, label(`${dayName} · icon`)));
            continue;
          }
          const x = cell(key, col.d, col.i);
          if (!x.show) continue;
          out.push(txt(box, B(x.text, x.tpl), { size: sizes.get(key)!, bold: x.bold, color: x.color, font, align: 'center', name: label(`${dayName} · ${key === 'label' ? 'day' : key === 'desc' ? 'description' : WEATHER_DAY_ROW_LABEL[key]}`) }));
        }
      });
      break;
    }
    case 'hourly': {
      // the next N hours from now
      const nowMs = data.now.getTime();
      const startIdx = Math.max(0, w.hourly.findIndex((h) => Date.parse(h.time) + 3600_000 > nowMs));
      const hours = w.hourly.slice(startIdx, startIdx + p.hours);
      const colW = area.w / Math.max(1, hours.length);
      const rowsDef: ['time' | 'icon' | 'temp' | 'prob', number, boolean][] = [
        ['time', 0.17, f.dayLabel],
        ['icon', 0.42, f.icon],
        ['temp', 0.2, f.temp],
        ['prob', 0.2, f.precipProb],
      ];
      const r0box = layoutRows({ x: area.x, y: area.y, w: colW, h: area.h }, rowsDef);
      const times = hours.map((hr) => formatPattern(new Date(hr.time), 'H:mm', data.timeZone));
      const temps = hours.map((hr) => deg(hr.temp));
      const probs = hours.map((hr) => (hr.precipProb === null ? '' : `${r0(hr.precipProb)} %`));
      // one size per row (by the widest value)
      const common = (texts: string[], bold: boolean, h: number | undefined, k: number) =>
        h && texts.some(Boolean) ? Math.min(...texts.filter(Boolean).map((t) => fitSize(ctx, t, font, bold, h * k, colW * 0.92))) : 0;
      const sTime = common(times, false, r0box.time?.h, 0.7);
      const sTemp = common(temps, true, r0box.temp?.h, 0.75);
      const sProb = common(probs, false, r0box.prob?.h, 0.5);
      hours.forEach((hr, i) => {
        const r = layoutRows({ x: area.x + i * colW, y: area.y, w: colW, h: area.h }, rowsDef);
        const v = (path: string, filters = '| round') => `{{ ${S}.hours.${i}.${path} ${filters} }}`;
        const nm = (what: string) => label(`${times[i]} · ${what}`);
        if (r.time) out.push(txt(r.time, B(times[i]!, () => v('time', '| date("H:mm")')), { size: sTime, color: c, font, align: 'center', name: nm('time') }));
        if (r.icon) {
          const name = B(weatherIcon(hr.code, hr.isDay), () => `{{ ${S}.hours.${i}.code | weather_icon(${S}.hours.${i}.is_day) }}`);
          out.push(icon({ x: r.icon.x + colW * 0.04, y: r.icon.y, w: colW * 0.92, h: r.icon.h }, name, p.iconSet, nm('icon')));
        }
        if (r.temp) out.push(txt(r.temp, B(temps[i]!, () => `${v('temperature')}°`), { size: sTemp, bold: true, color: p.accent, font, align: 'center', name: nm('temperature') }));
        if (r.prob && probs[i]) {
          out.push(txt(r.prob, B(probs[i]!, () => `${v('precip_prob')} %`), { size: sProb, color: p.color === 'white' ? 'white' : 'blue', font, align: 'center', name: nm('precipitation') }));
        }
      });
      break;
    }
    case 'current':
    default: {
      // large icon on the left, temperature and description on the right, details at the bottom
      const today = w.daily.find((d) => d.date === todayKey) ?? w.daily[0];
      // without icons a word is needed, otherwise "54 %" says nothing
      const word = (s: string) => (f.icon ? '' : `${s} `);
      const det = [
        { on: f.apparent, ic: 'thermometer', nm: 'feels like', t: `feels like ${deg(cur.apparent)}`, tpl: () => `feels like {{ ${S}.feels_like | round }}°` },
        {
          on: f.wind,
          ic: 'wind',
          nm: 'wind',
          t: `${word('wind')}${r0(cur.wind)} km/h ${windDirText(cur.windDir)}`.trim(),
          tpl: () => `${word('wind')}{{ ${S}.wind | round }} km/h {{ ${S}.wind_dir | wind_dir }}`,
        },
        { on: f.humidity, ic: 'humidity', nm: 'humidity', t: `${word('humidity')}${r0(cur.humidity)} %`, tpl: () => `${word('humidity')}{{ ${S}.humidity | round }} %` },
        {
          on: f.precipProb,
          ic: 'umbrella',
          nm: 'precipitation',
          t: `${word('rain')}${r0(today?.precipProbMax ?? null)} %`,
          tpl: () => `${word('rain')}{{ ${S}.today.precip_prob | round }} %`,
        },
      ].filter((d) => d.on);
      const detailsH = det.length ? area.h * 0.24 : 0;
      const top: Box = { ...area, h: area.h - detailsH };
      const iconW = f.icon ? Math.min(top.h, top.w * 0.42) : 0;
      if (f.icon) out.push(icon({ x: top.x, y: top.y, w: iconW, h: top.h }, B(weatherIcon(cur.code, cur.isDay), () => `{{ ${S}.code | weather_icon(${S}.is_day) }}`), p.iconSet, label('Weather · icon')));
      const right: Box = { x: top.x + (iconW ? iconW + pad : 0), y: top.y, w: top.w - (iconW ? iconW + pad : 0), h: top.h };
      const r = layoutRows(right, [
        ['temp', 0.58, f.temp],
        ['desc', 0.22, f.description],
        ['minmax', 0.22, f.minmax && !!today],
      ]);
      if (r.temp) {
        const t = deg(cur.temp);
        out.push(txt(r.temp, B(t, () => `{{ ${S}.temperature | round }}°`), { size: fitSize(ctx, t, font, true, r.temp.h * 0.86, right.w), bold: true, color: p.accent, font, name: label('Weather · temperature') }));
      }
      if (r.desc) {
        const desc = weatherText(cur.code);
        out.push(txt(r.desc, B(desc, () => `{{ ${S}.code | weather_text }}`), { size: fitSize(ctx, desc, font, false, r.desc.h * 0.72, right.w), color: c, font, name: label('Weather · description') }));
      }
      if (r.minmax && today) {
        const mmx = `${deg(today.tmax)} / ${deg(today.tmin)}`;
        out.push(
          txt(r.minmax, B(mmx, () => `{{ ${S}.today.max | round }}° / {{ ${S}.today.min | round }}°`), {
            size: fitSize(ctx, mmx, font, false, r.minmax.h * 0.64, right.w),
            color: c,
            font,
            name: label('Weather · max / min'),
          }),
        );
      }
      if (det.length) {
        const dW = area.w / det.length;
        const dy = area.y + area.h - detailsH;
        const ic = f.icon ? Math.min(detailsH, dW * 0.3) : 0;
        // one font size for the whole row (by the longest value)
        const dSize = Math.min(...det.map((d) => fitSize(ctx, d.t, font, false, detailsH * 0.42, dW - ic - 6)));
        det.forEach((d, i) => {
          const x = area.x + i * dW;
          if (ic) out.push(icon({ x, y: dy, w: ic, h: detailsH }, d.ic, p.iconSet, label(`Weather · ${d.nm} (icon)`)));
          out.push(txt({ x: x + ic + 2, y: dy, w: dW - ic - 4, h: detailsH }, B(d.t, d.tpl), { size: dSize, color: c, font, name: label(`Weather · ${d.nm}`) }));
        });
      }
    }
  }
  return out;
}

/**
 * Expands the widget into separate editable elements with bindings to the source `src` (editor:
 * "Expand into elements"). null = no weather data yet (the fonts cannot be measured without it).
 * Rotation is not carried over (each element would rotate around its own center).
 */
export function explodeWeather(ctx: Ctx2D, el: WeatherEl, data: RenderData, src: string): ElementInput[] | null {
  if (!data.weather?.get(locationKey(el.props.location))) return null;
  return expandWeather(ctx, el, data, { src }).map((e) => ({ ...e, render: el.render }));
}

/**
 * Weather source values for bindings (`{{ weather.temperature }}`, `weather.days.1.max`…).
 * The days start with today and the hours with the current hour, the same as in the widget.
 */
export function weatherVars(w: WeatherData | null, name: string, now: Date, timeZone: string): Record<string, unknown> {
  if (!w) return { place: name, loaded: false };
  const todayKey = formatPattern(now, 'yyyy-MM-dd', timeZone);
  const start = Math.max(0, w.daily.findIndex((x) => x.date === todayKey));
  const days = w.daily.slice(start).map((x) => ({
    date: x.date,
    max: r1(x.tmax),
    min: r1(x.tmin),
    avg: r1(x.tavg),
    code: x.code,
    precip_mm: r1(x.precipSum),
    precip_prob: x.precipProbMax,
    sunrise: x.sunrise,
    sunset: x.sunset,
    uv: r1(x.uvMax),
    wind_max: r1(x.windMax),
  }));
  const nowMs = now.getTime();
  const hours = w.hourly
    .filter((h) => Date.parse(h.time) + 3600_000 > nowMs)
    .slice(0, 24)
    .map((h) => ({ time: h.time, temperature: r1(h.temp), precip_prob: h.precipProb, code: h.code, is_day: h.isDay }));
  return {
    place: name,
    loaded: true,
    temperature: r1(w.current.temp),
    feels_like: r1(w.current.apparent),
    humidity: w.current.humidity,
    wind: r1(w.current.wind),
    gusts: r1(w.current.gust),
    wind_dir: w.current.windDir,
    pressure: r1(w.current.pressure),
    precip: r1(w.current.precip),
    code: w.current.code,
    is_day: w.current.isDay,
    today: days[0] ?? null,
    tomorrow: days[1] ?? null,
    days,
    hours,
    updated: w.fetchedAt,
  };
}

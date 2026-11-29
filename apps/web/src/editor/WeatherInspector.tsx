import { Element, WEATHER_DAY_ROWS, type WeatherDayConfig, type WeatherDayRow } from '@inkhub/protocol';
import { locationKey, WEATHER_DAY_ROW_LABEL, WEATHER_ICON_NAMES, weatherSharedDayRows } from '@inkhub/render-core';
import { useState } from 'react';
import { api } from '../api';
import { ColorPick, Num, Row, type SetProps } from './Inspector';
import { LocationPicker } from './LocationPicker';
import { newId } from './model';
import { useEditor } from './store';

/**
 * Weather inspector (feedback: "choose separately for each day what to show"):
 * rows shared by all days, per-day settings and "Split into elements".
 */

type WeatherEl = Extract<Element, { type: 'weather' }>;
type Fields = WeatherEl['props']['fields'];

/** day row ↔ widget checkbox (shared rows) */
const ROW_FIELD: Record<WeatherDayRow, keyof Fields> = {
  label: 'dayLabel',
  icon: 'icon',
  max: 'temp',
  min: 'minmax',
  avg: 'avg',
  precipProb: 'precipProb',
  precipSum: 'precipSum',
  wind: 'windMax',
  sunrise: 'sunrise',
  sunset: 'sunset',
  uv: 'uv',
  desc: 'description',
};

/** fields for current weather, compact and hourly forecast (as before) */
const CURRENT_FIELDS: [keyof Fields, string][] = [
  ['icon', 'icon'],
  ['temp', 'temperature'],
  ['description', 'description (Partly cloudy…)'],
  ['minmax', 'max / min'],
  ['apparent', 'feels like'],
  ['wind', 'wind'],
  ['humidity', 'humidity'],
  ['precipProb', 'chance of rain'],
  ['dayLabel', 'day / hour'],
];

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
/** "Today", "Tomorrow", then the weekday (by the browser date) */
function dayName(i: number): string {
  if (i === 0) return 'Today';
  if (i === 1) return 'Tomorrow';
  const d = new Date();
  d.setDate(d.getDate() + i);
  return WEEKDAYS[d.getDay()]!;
}

export function WeatherSection({ el, setProps, multi }: { el: WeatherEl; setProps: SetProps; multi: boolean }) {
  const [picker, setPicker] = useState(false);
  const p = el.props;
  const daily = p.preset === 'today_tomorrow' || p.preset === 'days5' || p.preset === 'days7';
  const n = p.preset === 'today_tomorrow' ? 2 : p.days;
  const big = n <= 2;
  const shared = weatherSharedDayRows(p.fields, big);
  const setField = (k: keyof Fields, on: boolean) => setProps({ fields: { ...p.fields, [k]: on } }, `wf-${k}`);

  const setDay = (i: number, cfg: WeatherDayConfig) => {
    const next: WeatherDayConfig[] = Array.from({ length: Math.max(p.dayConfig.length, i + 1) }, (_, j) => p.dayConfig[j] ?? { mode: 'same', rows: [] });
    next[i] = cfg;
    // trailing "same as other days" entries need not be saved
    while (next.length && next[next.length - 1]!.mode === 'same') next.pop();
    setProps({ dayConfig: next }, `wday-${i}`);
  };

  return (
    <>
      <Row label="Location">
        <div className="row">
          <span className="grow ellipsis">
            <strong>{p.location.name || 'untitled'}</strong>{' '}
            <span className="muted mono small">
              {p.location.lat.toFixed(3)}, {p.location.lon.toFixed(3)}
            </span>
          </span>
          <button type="button" className="btn small" onClick={() => setPicker(true)}>
            Pick on map
          </button>
        </div>
      </Row>
      {picker && <LocationPicker value={p.location} onChange={(l) => setProps({ location: l }, 'loc')} onClose={() => setPicker(false)} />}
      <Row label="Layout">
        <select
          className="input"
          value={p.preset === 'days7' ? 'days5' : p.preset}
          onChange={(e) => setProps({ preset: e.target.value, ...(e.target.value === 'days5' ? { days: Math.max(3, p.days) } : {}) }, 'preset')}
        >
          <option value="current">Current (big icon and details)</option>
          <option value="compact">Compact card</option>
          <option value="today_tomorrow">Today and tomorrow</option>
          <option value="days5">Daily forecast (number of days below)</option>
          <option value="hourly">Hourly</option>
        </select>
      </Row>
      {(p.preset === 'days5' || p.preset === 'days7') && (
        <Row label="Number of days">
          <Num value={p.days} min={1} max={7} onChange={(v) => setProps({ days: Math.max(1, Math.min(7, Math.round(v))) }, 'wdays')} />
        </Row>
      )}
      {p.preset === 'hourly' && (
        <Row label="Number of hours">
          <Num value={p.hours} min={2} max={12} onChange={(v) => setProps({ hours: Math.max(2, Math.min(12, Math.round(v))) }, 'whours')} />
        </Row>
      )}

      {daily ? (
        <>
          <Row label="Day rows (for all days)">
            <div className="field-checks">
              {WEATHER_DAY_ROWS.map((k) => (
                <label key={k} className="check small">
                  <input type="checkbox" checked={p.fields[ROW_FIELD[k]]} onChange={(e) => setField(ROW_FIELD[k], e.target.checked)} /> {WEATHER_DAY_ROW_LABEL[k]}
                </label>
              ))}
            </div>
          </Row>
          {!big && p.fields.description && <p className="small muted">As a shared row, the description shows only in "Today and tomorrow"; turn it on for a specific day below.</p>}
          <div className="insp-row">
            <span>Each day separately</span>
            <div className="day-list">
              {Array.from({ length: n }, (_, i) => {
                const cfg = p.dayConfig[i] ?? { mode: 'same' as const, rows: [] };
                return (
                  <div key={i} className={`day-cfg${cfg.mode === 'hidden' ? ' off' : ''}`}>
                    <div className="row">
                      <strong className="grow small">{dayName(i)}</strong>
                      <select
                        className="input small"
                        value={cfg.mode}
                        aria-label={`Day ${dayName(i)}`}
                        onChange={(e) => {
                          const mode = e.target.value as WeatherDayConfig['mode'];
                          // a custom selection starts from the shared rows (description included)
                          setDay(i, { mode, rows: mode === 'custom' ? (cfg.rows.length ? cfg.rows : weatherSharedDayRows(p.fields, true)) : cfg.rows });
                        }}
                      >
                        <option value="same">same as other days</option>
                        <option value="custom">custom selection</option>
                        <option value="hidden">hide day</option>
                      </select>
                    </div>
                    {cfg.mode === 'custom' && (
                      <div className="field-checks">
                        {WEATHER_DAY_ROWS.map((k) => (
                          <label key={k} className="check small">
                            <input
                              type="checkbox"
                              checked={cfg.rows.includes(k)}
                              onChange={(e) => setDay(i, { mode: 'custom', rows: WEATHER_DAY_ROWS.filter((r) => (r === k ? e.target.checked : cfg.rows.includes(r))) })}
                            />{' '}
                            {WEATHER_DAY_ROW_LABEL[k]}
                          </label>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            <span className="small muted">Rows of all days are lined up; a day with fewer items leaves a gap. Shared: {shared.map((k) => WEATHER_DAY_ROW_LABEL[k]).join(', ') || 'none'}.</span>
          </div>
        </>
      ) : (
        <Row label="Show data">
          <div className="field-checks">
            {CURRENT_FIELDS.map(([k, label]) => (
              <label key={k} className="check small">
                <input type="checkbox" checked={p.fields[k]} onChange={(e) => setField(k, e.target.checked)} /> {label}
              </label>
            ))}
          </div>
        </Row>
      )}
      <Row label="Icons">
        <select className="input" value={p.iconSet} onChange={(e) => setProps({ iconSet: e.target.value }, 'iset')}>
          <option value="color">Color</option>
          <option value="mono">Black and white</option>
          <option value="inverse">Inverse (for dark backgrounds)</option>
        </select>
      </Row>
      <Row label="Text color">
        <ColorPick value={p.color} onChange={(c) => c && setProps({ color: c }, 'wcol')} />
      </Row>
      <Row label="Temperature color">
        <ColorPick value={p.accent} onChange={(c) => c && setProps({ accent: c }, 'wacc')} />
      </Row>
      <label className="check">
        <input type="checkbox" checked={p.showLocation} onChange={(e) => setProps({ showLocation: e.target.checked }, 'wloc')} /> place name
      </label>
      <label className="check">
        <input type="checkbox" checked={p.showSource} onChange={(e) => setProps({ showSource: e.target.checked }, 'wsrc')} /> "Weather: Open-Meteo.com" on the display
      </label>
      {!multi && <ExplodeWeather el={el} />}
      <p className="small muted">Data: Open-Meteo.com (CC BY 4.0), refresh every 15 min. Widget background = fill in Style.</p>
    </>
  );
}

/**
 * "Split into elements": the widget is replaced by a group of plain elements (bound texts, icons
 * by weather code) in the same place; a page weather source is added, or an existing one
 * with the same location is reused. One change = one undo step.
 */
function ExplodeWeather({ el }: { el: WeatherEl }) {
  const ed = useEditor();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const run = async () => {
    setBusy(true);
    setErr(null);
    try {
      const page = ed.state.page;
      const loc = el.props.location;
      let src = Object.entries(page.sources).find(([, s]) => s.type === 'weather' && locationKey(s.location) === locationKey(loc))?.[0];
      const isNew = !src;
      if (!src) {
        src = 'weather';
        for (let i = 2; page.sources[src]; i++) src = `weather${i}`;
      }
      const r = await api.explodeWeather(el, src);
      const groupId = el.groupId ?? newId('g');
      const els = r.elements.map((e) => Element.parse({ ...(e as object), id: newId((e as { type: string }).type), groupId, locked: el.locked }));
      const srcId = src;
      ed.change(
        (latest) => {
          const idx = latest.elements.findIndex((x) => x.id === el.id);
          if (idx < 0) return latest;
          const elements = [...latest.elements];
          elements.splice(idx, 1, ...els);
          const sources = isNew ? { ...latest.sources, [srcId]: { type: 'weather' as const, location: loc } } : latest.sources;
          return { ...latest, elements, sources };
        },
        { select: els.map((e) => e.id) },
      );
      // enter the group: a click then selects a single text or icon
      ed.dispatch({ type: 'enterGroup', groupId });
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="explode-box">
      <button type="button" className="btn small" onClick={() => void run()} disabled={busy}>
        {busy ? 'Splitting…' : 'Split into elements'}
      </button>
      <span className="small muted">Each item (day, icon, max, min…) becomes a separate text or icon bound to the data - move, delete and edit them separately. {navigator.platform.includes('Mac') ? '⌘' : 'Ctrl+'}Z brings the widget back.</span>
      {err && <p className="err small">{err}</p>}
    </div>
  );
}

/** Icon: a name from the library or a binding (e.g. weather icon by the day code). */
export function IconSection({ el, setProps }: { el: Extract<Element, { type: 'icon' }>; setProps: SetProps }) {
  const ed = useEditor();
  const weatherSrc = Object.entries(ed.state.page.sources).find(([, s]) => s.type === 'weather')?.[0] ?? 'weather';
  const bound = el.props.name.includes('{{');
  return (
    <>
      <Row label={bound ? 'Icon (binding)' : 'Icon'}>
        <input className="input mono" list="icon-names" value={el.props.name} onChange={(e) => e.target.value.trim() && setProps({ name: e.target.value }, 'iname')} />
      </Row>
      <datalist id="icon-names">
        {WEATHER_ICON_NAMES.map((n) => (
          <option key={n} value={n} />
        ))}
      </datalist>
      <div className="chips">
        {[0, 1, 2].map((i) => (
          <button key={i} type="button" className="chip" onClick={() => setProps({ name: `{{ ${weatherSrc}.days.${i}.code | weather_icon }}` }, 'iname')}>
            weather: {dayName(i)}
          </button>
        ))}
        <button type="button" className="chip" onClick={() => setProps({ name: `{{ ${weatherSrc}.code | weather_icon(${weatherSrc}.is_day) }}` }, 'iname')}>
          weather: now
        </button>
      </div>
      <p className="small muted">
        Binding: <code>{`{{ ${weatherSrc}.days.2.code | weather_icon }}`}</code> = icon by weather code (day 2 = the day after tomorrow).
      </p>
      <Row label="Set">
        <select className="input" value={el.props.set} onChange={(e) => setProps({ set: e.target.value }, 'iset')}>
          <option value="color">Color</option>
          <option value="mono">Black and white</option>
          <option value="inverse">Inverse (for dark backgrounds)</option>
        </select>
      </Row>
    </>
  );
}

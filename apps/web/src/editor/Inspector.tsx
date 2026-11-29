import { Element, FontFamily, type Page, type PaletteColor, type PatternKind } from '@inkhub/protocol';
import { changesEveryMinute, DATETIME_PRESETS } from '@inkhub/render-core';
import { useQuery } from '@tanstack/react-query';
import { Fragment, useState, type ReactNode } from 'react';
import { api } from '../api';
import { savingsApi } from '../api-savings';
import { FieldTree } from './DataPanel';
import { SelectionPanel } from './Selection';
import { IconSection, WeatherSection } from './WeatherInspector';
import { checkExpression } from '@inkhub/render-core';
import { COLOR_LABEL, colorHex, ELEMENT_LABEL, PALETTE, POLYGON_PRESETS } from './model';
import { ops, useEditor } from './store';
import { F6_TYPES, F6Section } from './F6Inspector';

/** Inspector: exact X/Y/W/H/rotation, style, type properties, render mode. */

const FONTS = FontFamily.options;
const isMacKey = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl+';
const PATTERNS: { id: PatternKind; label: string }[] = [
  { id: 'checker50', label: 'Checkerboard 50 %' },
  { id: 'checker25', label: 'Dots 25 %' },
  { id: 'checker75', label: 'Checkerboard 75 %' },
  { id: 'hatch', label: 'Hatching /' },
  { id: 'hatchBack', label: 'Hatching \\' },
  { id: 'dots', label: 'Sparse dots' },
];

export function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="insp-row">
      <span>{label}</span>
      {children}
    </label>
  );
}

export function Num({ value, onChange, min, max, step = 1 }: { value: number; onChange: (v: number) => void; min?: number; max?: number; step?: number }) {
  return (
    <input
      className="input insp-num"
      type="number"
      value={Number.isFinite(value) ? Math.round(value * 100) / 100 : ''}
      min={min}
      max={max}
      step={step}
      onChange={(e) => e.target.value !== '' && onChange(Number(e.target.value))}
    />
  );
}

export function ColorPick({ value, onChange, allowNone }: { value: PaletteColor | null; onChange: (c: PaletteColor | null) => void; allowNone?: boolean }) {
  return (
    <div className="swatches small">
      {allowNone && (
        <button type="button" className={`swatch none${value === null ? ' on' : ''}`} title="none" aria-label="none" onClick={() => onChange(null)}>
          ⌀
        </button>
      )}
      {PALETTE.map((c) => (
        <button key={c} type="button" className={`swatch${value === c ? ' on' : ''}`} style={{ background: colorHex(c, 'ideal') }} title={COLOR_LABEL[c]} aria-label={COLOR_LABEL[c]} onClick={() => onChange(c)} />
      ))}
    </div>
  );
}

export type SetProps = (patch: Record<string, unknown>, key: string) => void;

/** SHMU weather warnings: district (or all of Slovakia), lowest level, description. */
function WarningsSection({ el, setProps }: { el: Extract<Element, { type: 'warnings' }>; setProps: SetProps }) {
  const regions = useQuery({ queryKey: ['warnings-regions'], queryFn: api.warningsRegions, staleTime: 3600_000 });
  const p = el.props;
  return (
    <>
      <Row label="District">
        <select
          className="input"
          value={p.region.code}
          onChange={(e) => {
            const code = e.target.value;
            const name = code ? (regions.data?.regions.find((r) => r.code === code)?.name ?? code) : 'Slovakia';
            setProps({ region: { code, name } }, 'wreg');
          }}
        >
          <option value="">All of Slovakia</option>
          {!regions.data && p.region.code && <option value={p.region.code}>{p.region.name}</option>}
          {regions.data?.regions.map((r) => (
            <option key={r.code} value={r.code}>
              {r.name}
            </option>
          ))}
        </select>
      </Row>
      <Row label="From level">
        <select className="input" value={p.minLevel} onChange={(e) => setProps({ minLevel: e.target.value }, 'wmin')}>
          <option value="yellow">level 1 (yellow) and higher</option>
          <option value="orange">level 2 (orange) and higher</option>
          <option value="red">level 3 (red) only</option>
        </select>
      </Row>
      <label className="check">
        <input type="checkbox" checked={p.showDescription} onChange={(e) => setProps({ showDescription: e.target.checked }, 'wdesc')} /> warning description
      </label>
      <Row label="Text when no warnings">
        <input className="input" value={p.emptyText} maxLength={120} onChange={(e) => setProps({ emptyText: e.target.value }, 'wempty')} />
      </Row>
      <Row label="Text color">
        <ColorPick value={p.color} onChange={(c) => c && setProps({ color: c }, 'wcolor')} />
      </Row>
      <p className="small muted">Data: SHMU via MeteoAlarm (CC BY 4.0), refresh every 10 min.</p>
    </>
  );
}

/** Hint for the physical buttons: what their short press shows (filled in by the server). */
function ButtonsSection({ el, setProps }: { el: Extract<Element, { type: 'buttons' }>; setProps: SetProps }) {
  const p = el.props;
  return (
    <>
      <Row label="Buttons">
        <select className="input" value={p.keys} onChange={(e) => setProps({ keys: e.target.value }, 'bkeys')}>
          <option value="left_right">left white on the left, right white on the right</option>
          <option value="left">left white only</option>
          <option value="right">right white only</option>
          <option value="green">green only</option>
        </select>
      </Row>
      <Row label="Font size">
        <Num value={p.size} min={10} max={72} onChange={(v) => setProps({ size: Math.max(10, Math.min(72, Math.round(v))) }, 'bsize')} />
      </Row>
      <Row label="Color">
        <ColorPick value={p.color} onChange={(c) => c && setProps({ color: c }, 'bcolor')} />
      </Row>
      <label className="check">
        <input type="checkbox" checked={p.arrows} onChange={(e) => setProps({ arrows: e.target.checked }, 'barrows')} /> arrows ◀ ▶
      </label>
      <label className="check">
        <input type="checkbox" checked={p.bold} onChange={(e) => setProps({ bold: e.target.checked }, 'bbold')} /> bold
      </label>
      <p className="small muted">
        Names of the pages a short press of the button shows, based on the playlist and the device button settings (Devices → Buttons). After a press they update to the next ones. An action other
        than paging shows as "Refresh", "Done" or a page name; a button without an action is skipped.
      </p>
    </>
  );
}

/** Calendar: which calendars (empty = all enabled) and the view. Sources are added in Settings. */
function CalendarSection({ el, setProps }: { el: Extract<Element, { type: 'calendar' }>; setProps: SetProps }) {
  const cals = useQuery({ queryKey: ['calendars'], queryFn: api.calendars, staleTime: 60_000 });
  const p = el.props;
  const list = cals.data?.calendars ?? [];
  const toggle = (id: string, on: boolean) => {
    const base = p.calendars.length ? p.calendars : list.map((c) => c.id);
    const next = on ? [...new Set([...base, id])] : base.filter((x) => x !== id);
    // all ticked = empty list (new calendars are added automatically)
    setProps({ calendars: next.length === list.length ? [] : next }, 'ccals');
  };
  return (
    <>
      <Row label="Calendars">
        <div className="field-checks">
          {list.length === 0 && <span className="small muted">{cals.isLoading ? '…' : 'No calendar - add one in Settings.'}</span>}
          {list.map((c) => (
            <label key={c.id} className="check small">
              <input type="checkbox" checked={!p.calendars.length || p.calendars.includes(c.id)} onChange={(e) => toggle(c.id, e.target.checked)} />
              <span className="cal-dot" style={{ background: colorHex(c.color as PaletteColor, 'ideal') }} /> {c.name}
            </label>
          ))}
        </div>
      </Row>
      <Row label="View">
        <select className="input" value={p.view} onChange={(e) => setProps({ view: e.target.value }, 'cview')}>
          <option value="today_tomorrow">Today and tomorrow</option>
          <option value="agenda">Agenda - days stacked, skips empty ones</option>
          <option value="days">Days side by side (1-7 days)</option>
          <option value="week">Week (Mon-Sun)</option>
          <option value="two_weeks">2 weeks (grid)</option>
          <option value="month">Month (grid)</option>
          <option value="next">Next event</option>
        </select>
      </Row>
      {p.view === 'agenda' && (
        <>
          <Row label="Number of days">
            <Num value={p.days} min={1} max={35} onChange={(v) => setProps({ days: Math.max(1, Math.min(35, Math.round(v))) }, 'cdays')} />
          </Row>
          <Row label="Columns">
            <select className="input" value={p.columns} onChange={(e) => setProps({ columns: Number(e.target.value) }, 'ccols')}>
              <option value={0}>by width</option>
              <option value={1}>one - days stacked</option>
              <option value={2}>two</option>
            </select>
          </Row>
        </>
      )}
      {p.view === 'days' && (
        <Row label="Number of days">
          <select className="input" value={p.dayCount} onChange={(e) => setProps({ dayCount: Number(e.target.value) }, 'cdc')}>
            {[1, 2, 3, 4, 5, 6, 7].map((n) => (
              <option key={n} value={n}>
                {n === 1 ? '1 day (today)' : `${n} days from today`}
              </option>
            ))}
          </select>
        </Row>
      )}
      {(p.view === 'days' || p.view === 'two_weeks' || p.view === 'month') && (
        <p className="small muted">The grid fills the whole frame; the font shrinks so that as many events as possible fit.</p>
      )}
      {p.view !== 'week' && p.view !== 'next' && (
        <label className="check">
          <input type="checkbox" checked={p.wrapTitles} onChange={(e) => setProps({ wrapTitles: e.target.checked }, 'cwrap')} /> full event title (wrap lines)
        </label>
      )}
      <label className="check">
        <input type="checkbox" checked={p.showCalendarBar} onChange={(e) => setProps({ showCalendarBar: e.target.checked }, 'cbar')} /> calendar color bar
      </label>
      <label className="check">
        <input type="checkbox" checked={p.hidePrivate} onChange={(e) => setProps({ hidePrivate: e.target.checked }, 'cpriv')} /> private events without title
      </label>
      <Row label="Text when no events">
        <input className="input" value={p.emptyText} maxLength={120} onChange={(e) => setProps({ emptyText: e.target.value }, 'cempty')} />
      </Row>
      <Row label="Text color">
        <ColorPick value={p.color} onChange={(c) => c && setProps({ color: c }, 'ccolor')} />
      </Row>
      <Row label="Heading color">
        <ColorPick value={p.accent} onChange={(c) => c && setProps({ accent: c }, 'cacc')} />
      </Row>
    </>
  );
}

function PageSettings({ page }: { page: Page }) {
  const ed = useEditor();
  const set = (patch: Partial<Page>, key: string) => ed.change({ ...page, ...patch }, { coalesce: key });
  return (
    <div className="insp">
      <h3>Page</h3>
      <Row label="Name">
        <input className="input" value={page.name} maxLength={120} onChange={(e) => set({ name: e.target.value || 'Untitled' }, 'name')} />
      </Row>
      <Row label="Background">
        <ColorPick value={page.background} onChange={(c) => c && set({ background: c }, 'bg')} />
      </Row>
      <Row label="Orientation">
        <select className="input" value={page.orientation} onChange={(e) => set({ orientation: e.target.value as Page['orientation'] }, 'orient')}>
          <option value="landscape">Landscape (800 × 480)</option>
          <option value="portrait">Portrait (480 × 800)</option>
        </select>
      </Row>
      <h3>Grid</h3>
      <Row label="Size">
        <select className="input" value={page.grid.size} onChange={(e) => set({ grid: { ...page.grid, size: Number(e.target.value) } }, 'grid')}>
          {[4, 8, 10, 16, 20, 40].map((s) => (
            <option key={s} value={s}>
              {s} px
            </option>
          ))}
        </select>
      </Row>
      <label className="check">
        <input type="checkbox" checked={page.grid.show} onChange={(e) => set({ grid: { ...page.grid, show: e.target.checked } }, 'grid')} /> show (')
      </label>
      <label className="check">
        <input type="checkbox" checked={page.grid.snap} onChange={(e) => set({ grid: { ...page.grid, snap: e.target.checked } }, 'grid')} /> snap (Alt turns it off temporarily)
      </label>
      <h3>Data</h3>
      <p className="small muted">
        Weather, calendar, custom JSON or webhook: {Object.keys(page.sources).length ? `${Object.keys(page.sources).length} ${Object.keys(page.sources).length === 1 ? 'source' : 'sources'} on the page` : 'the page has no sources yet'}.
      </p>
      <button type="button" className="btn small" onClick={() => ed.side.set('data')}>
        Data sources and fields →
      </button>
      <p className="small muted">
        Click an element, or add a new one from the Elements panel. Several elements: Shift+click, drag over an empty area, {isMacKey}A = all, on touch "Multi-select".
      </p>
    </div>
  );
}

export function Inspector() {
  const ed = useEditor();
  const { page } = ed.state;
  const sel = ed.selectedEls;
  const [uploading, setUploading] = useState(false);
  const [uploadErr, setUploadErr] = useState<string | null>(null);
  const [fieldsOpen, setFieldsOpen] = useState(false);
  const [condOpen, setCondOpen] = useState(false);
  if (sel.length === 0) return <PageSettings page={page} />;

  const el = sel[0]!;
  const multi = sel.length > 1;
  const ids = sel.map((e) => e.id);
  /** change all selected; parse fills in defaults and rejects invalid values */
  const upd = (fn: (e: Element) => unknown, key: string) =>
    ed.change(
      ops.update(page, ids, (e) => {
        const r = Element.safeParse(fn(e));
        return r.success ? r.data : e;
      }),
      { coalesce: `${key}:${ids.join()}` },
    );
  const setStyle = (patch: Partial<Element['style']>, key: string) => upd((e) => ({ ...e, style: { ...e.style, ...patch } }), key);
  const setProps = (patch: Record<string, unknown>, key: string) => upd((e) => ({ ...e, props: { ...e.props, ...patch } }), key);
  const sameType = sel.every((e) => e.type === el.type);
  const p = el.props as Record<string, unknown>;
  const hasTypo = sameType && ['text', 'datetime', 'countdown'].includes(el.type);
  const hasFill = sameType && ['rect', 'ellipse', 'polygon', 'text', 'datetime', 'countdown', 'weather', 'clock', 'chart', 'table', 'list', 'gauge'].includes(el.type);

  const upload = async (file: File) => {
    setUploading(true);
    setUploadErr(null);
    try {
      const r = await api.uploadImage(file);
      setProps({ imageId: r.id }, 'img');
    } catch (e) {
      setUploadErr((e as Error).message);
    } finally {
      setUploading(false);
    }
  };

  return (
    <Fragment>
    {multi && <SelectionPanel />}
    <div className="insp">
      <h3>{multi ? `Shared properties (${sel.length})` : `${ELEMENT_LABEL[el.type]}${el.name ? ` · ${el.name}` : ''}`}</h3>
      {!multi && (
        <p className="small muted sel-hint">
          {ed.multi.active ? 'Multi-select: tap more elements.' : 'Shift+click or drag to select several elements - then align and distribute them.'}
        </p>
      )}
      {!multi && (
        <>
          <div className="insp-grid">
            <Row label="X">
              <Num value={el.x} onChange={(v) => upd((e) => ({ ...e, x: v }), 'x')} />
            </Row>
            <Row label="Y">
              <Num value={el.y} onChange={(v) => upd((e) => ({ ...e, y: v }), 'y')} />
            </Row>
            {el.type !== 'line' && (
              <>
                <Row label="W">
                  <Num value={el.w} min={1} onChange={(v) => upd((e) => ({ ...e, w: Math.max(1, v) }), 'w')} />
                </Row>
                <Row label="H">
                  <Num value={el.h} min={1} onChange={(v) => upd((e) => ({ ...e, h: Math.max(1, v) }), 'h')} />
                </Row>
                <Row label="Rotation °">
                  <Num value={el.rotation} min={-360} max={360} onChange={(v) => upd((e) => ({ ...e, rotation: v }), 'rot')} />
                </Row>
              </>
            )}
          </div>
          <Row label="Layer name">
            <input className="input" value={el.name} maxLength={120} onChange={(e) => upd((x) => ({ ...x, name: e.target.value }), 'name')} />
          </Row>
        </>
      )}

      {/* ── type-specific properties ── */}
      {sameType && el.type === 'text' && !multi && (
        <>
          <Row label="Text">
            <textarea id="insp-text" className="input area" rows={3} value={String(p.text)} onChange={(e) => setProps({ text: e.target.value }, 'text')} />
          </Row>
          <button type="button" className="btn small" onClick={() => setFieldsOpen((v) => !v)}>
            {fieldsOpen ? 'Hide fields' : 'Insert data field ▾'}
          </button>
          {fieldsOpen &&
            (Object.keys(ed.vars).length > 1 || Object.keys(page.sources).length ? (
              <div className="tree-box">
                <FieldTree
                  vars={ed.vars}
                  onPick={(path) => {
                    // inserts at the cursor in the text field (otherwise at the end)
                    const ta = document.getElementById('insp-text') as HTMLTextAreaElement | null;
                    const cur = String(p.text);
                    const ins = `{{ ${path} }}`;
                    const at = ta && document.activeElement === ta ? ta.selectionStart : cur.length;
                    setProps({ text: cur.slice(0, at) + ins + cur.slice(at) }, 'text');
                  }}
                />
                <p className="small muted">Filters: <code>| round</code>, <code>| fixed(1)</code>, <code>| upper</code>, <code>| date("HH:mm")</code>, <code>| default("–")</code>, <code>| truncate(20)</code></p>
              </div>
            ) : (
              <p className="small muted">
                First add a data source in the{' '}
                <button type="button" className="link" onClick={() => ed.side.set('data')}>
                  Data
                </button>{' '}
                tab.
              </p>
            ))}
        </>
      )}
      {sameType && el.type === 'datetime' && (
        <>
          <Row label="Format">
            <select className="input" value={String(p.format)} onChange={(e) => setProps({ format: e.target.value }, 'fmt')}>
              <option value="time">Time ({DATETIME_PRESETS.time})</option>
              <option value="date">Date ({DATETIME_PRESETS.date})</option>
              <option value="weekday_date">Weekday and date ({DATETIME_PRESETS.weekday_date})</option>
              <option value="long">Full date ({DATETIME_PRESETS.long})</option>
              <option value="custom">Custom pattern</option>
            </select>
          </Row>
          {p.format === 'custom' && (
            <Row label="Pattern">
              <input className="input mono" value={String(p.pattern)} onChange={(e) => setProps({ pattern: e.target.value }, 'pat')} />
            </Row>
          )}
          {p.format === 'custom' && <p className="small muted">d dd M MM yyyy · EEEE (weekday) EEE · MMMM (month) MMM · H HH mm · text in 'single quotes'</p>}
          {el.type === 'datetime' && changesEveryMinute(el.props) && (
            <p className="small warn-box">Time with minutes: the display will refresh on every wake-up (on battery every 20 min, not every minute).</p>
          )}
        </>
      )}
      {sameType && el.type === 'countdown' && (
        <>
          <Row label="Date">
            <input className="input" type="date" value={String(p.date)} onChange={(e) => e.target.value && setProps({ date: e.target.value }, 'date')} />
          </Row>
          <Row label="Text ({n} = days)">
            <input className="input" value={String(p.template)} onChange={(e) => setProps({ template: e.target.value }, 'tpl')} />
          </Row>
          <Row label="On the day">
            <input className="input" value={String(p.doneText)} onChange={(e) => setProps({ doneText: e.target.value }, 'done')} />
          </Row>
        </>
      )}
      {sameType && el.type === 'polygon' && (
        <Row label="Shape">
          <div className="chips">
            {Object.entries(POLYGON_PRESETS).map(([k, v]) => (
              <button key={k} type="button" className="chip" onClick={() => setProps({ points: v.points }, 'shape')}>
                {v.label}
              </button>
            ))}
          </div>
        </Row>
      )}
      {sameType && el.type === 'image' && !multi && (
        <>
          <Row label="File">
            <input className="input file" type="file" accept="image/*" onChange={(e) => e.target.files?.[0] && void upload(e.target.files[0])} />
          </Row>
          {uploading && <p className="small muted">Uploading…</p>}
          {uploadErr && <p className="err small">{uploadErr}</p>}
          <Row label="Fit">
            <select className="input" value={String(p.fit)} onChange={(e) => setProps({ fit: e.target.value }, 'fit')}>
              <option value="cover">Fill (crops)</option>
              <option value="contain">Whole image</option>
            </select>
          </Row>
          <Row label="Margins">
            <ColorPick value={p.background as PaletteColor} onChange={(c) => c && setProps({ background: c }, 'ibg')} />
          </Row>
          <Row label="Dithering">
            <select
              className="input"
              value={el.render.dither?.algorithm ?? 'floyd-steinberg'}
              onChange={(e) => upd((x) => ({ ...x, render: { ...x.render, mode: 'dither', dither: { ...(x.render.dither ?? {}), algorithm: e.target.value } } }), 'dith')}
            >
              <option value="floyd-steinberg">Floyd–Steinberg</option>
              <option value="atkinson">Atkinson</option>
              <option value="jarvis">Jarvis</option>
              <option value="bayer8">Bayer 8×8</option>
              <option value="none">None</option>
            </select>
          </Row>
          <div className="insp-grid">
            {(['saturation', 'contrast', 'gamma'] as const).map((k) => (
              <Row key={k} label={{ saturation: 'Saturation', contrast: 'Contrast', gamma: 'Gamma' }[k]}>
                <Num
                  value={(el.render.dither as Record<string, number> | null)?.[k] ?? { saturation: 1.4, contrast: 1.1, gamma: 1 }[k]}
                  step={0.1}
                  min={0.2}
                  max={3}
                  onChange={(v) => upd((x) => ({ ...x, render: { ...x.render, mode: 'dither', dither: { ...(x.render.dither ?? {}), [k]: v } } }), k)}
                />
              </Row>
            ))}
          </div>
        </>
      )}
      {sameType && el.type === 'weather' && <WeatherSection el={el} setProps={setProps} multi={multi} />}
      {sameType && el.type === 'icon' && <IconSection el={el} setProps={setProps} />}
      {sameType && el.type === 'warnings' && <WarningsSection el={el} setProps={setProps} />}
      {sameType && el.type === 'calendar' && <CalendarSection el={el} setProps={setProps} />}
      {sameType && el.type === 'buttons' && <ButtonsSection el={el} setProps={setProps} />}
      {sameType && !multi && F6_TYPES.has(el.type) && <F6Section el={el} setProps={setProps} upd={upd} />}
      {sameType && (el.type === 'board' || el.type === 'steps') && (
        <>
          <Row label="Title">
            <input className="input" value={String(p.title)} onChange={(e) => setProps({ title: e.target.value }, 'title')} />
          </Row>
          <Row label="Header color">
            <ColorPick value={p.accent as PaletteColor} onChange={(c) => c && setProps({ accent: c }, 'acc')} />
          </Row>
          {el.type === 'board' && (
            <>
              <label className="check">
                <input type="checkbox" checked={p.showHeader !== false} onChange={(e) => setProps({ showHeader: e.target.checked }, 'bh')} /> Header with title and date
              </label>
              <label className="check">
                <input type="checkbox" checked={p.showFooter !== false} onChange={(e) => setProps({ showFooter: e.target.checked }, 'bf')} /> Footer (previous and next page)
              </label>
            </>
          )}
          {el.type === 'steps' && (
            <>
              <label className="check">
                <input type="checkbox" checked={p.showHeader !== false} onChange={(e) => setProps({ showHeader: e.target.checked }, 'sh')} /> Header with title and date
              </label>
              <label className="check">
                <input type="checkbox" checked={p.showTotal !== false} onChange={(e) => setProps({ showTotal: e.target.checked }, 'st')} /> "Total" row
              </label>
              {p.showHeader === false && (
                <Row label="Update time">
                  <select className="input" value={String(p.updatedPos ?? 'inline')} onChange={(e) => setProps({ updatedPos: e.target.value }, 'upos')}>
                    <option value="inline">small, in the rows (adds no height)</option>
                    <option value="top">prominent row at the top</option>
                  </select>
                </Row>
              )}
              <Row label="Stale after (min)">
                <Num value={Number(p.staleAfterMin ?? 120)} min={10} max={1440} onChange={(v) => setProps({ staleAfterMin: v }, 'stale')} />
              </Row>
              <p className="small muted">A stale update time turns red. Anyone missing from the last update keeps today's value and time.</p>
            </>
          )}
          <p className="small muted">The server fills in the content (notes from the board, steps from Garmin).</p>
        </>
      )}
      {sameType && el.type === 'savings' && (
        <>
          <SavingsKidsPick
            value={(p.kids as string[] | undefined) ?? []}
            onChange={(kids, onlyName) => {
              // one kid and the default title → title = the kid's name (the name above the picture is then not repeated)
              const title = String(p.title ?? '');
              setProps(onlyName && (title === 'Savings' || title === '') ? { kids, title: onlyName } : { kids }, 'svk');
            }}
          />
          <Row label="Look">
            <select className="input" value={String(p.look ?? 'piggy')} onChange={(e) => setProps({ look: e.target.value }, 'look')}>
              <option value="piggy">Piggy bank</option>
              <option value="coins">Coin tower</option>
              <option value="thermo">Thermometer</option>
              <option value="mountain">Mountain climb</option>
              <option value="jar">Jar</option>
              <option value="bars">Rows with bars</option>
            </select>
          </Row>
          <Row label="Title">
            <input className="input" value={String(p.title)} onChange={(e) => setProps({ title: e.target.value }, 'title')} />
          </Row>
          <Row label="Header color">
            <ColorPick value={p.accent as PaletteColor} onChange={(c) => c && setProps({ accent: c }, 'acc')} />
          </Row>
          <label className="check">
            <input type="checkbox" checked={p.showHeader !== false} onChange={(e) => setProps({ showHeader: e.target.checked }, 'svh')} /> Header with title and total amount
          </label>
          <label className="check">
            <input type="checkbox" checked={p.showGame !== false} onChange={(e) => setProps({ showGame: e.target.checked }, 'svg')} /> Level, streak and badges
          </label>
          <p className="small muted">Kids, goals and deposits are in Data sources → Savings. A small widget shows rows with bars instead of pictures.</p>
        </>
      )}

      {/* ── typography ── */}
      {hasTypo && (
        <>
          <h3>Font</h3>
          <Row label="Font">
            <select className="input" value={String(p.font)} onChange={(e) => setProps({ font: e.target.value }, 'font')}>
              {FONTS.map((f) => (
                <option key={f} value={f}>
                  {f}
                </option>
              ))}
            </select>
          </Row>
          <div className="insp-grid">
            <Row label="Size">
              <Num value={Number(p.size)} min={4} max={400} onChange={(v) => setProps({ size: v }, 'size')} />
            </Row>
            <Row label="Line height">
              <Num value={Number(p.lineHeight)} min={0.5} max={4} step={0.05} onChange={(v) => setProps({ lineHeight: v }, 'lh')} />
            </Row>
            <Row label="Padding">
              <Num value={Number(p.padding)} min={0} max={200} onChange={(v) => setProps({ padding: v }, 'pad')} />
            </Row>
          </div>
          <div className="row">
            <button type="button" className={`btn small${p.bold ? ' on' : ''}`} onClick={() => setProps({ bold: !p.bold }, 'b')} title="Bold (Ctrl+B)">
              <b>B</b>
            </button>
            <button type="button" className={`btn small${p.italic ? ' on' : ''}`} onClick={() => setProps({ italic: !p.italic }, 'i')} title="Italic (Ctrl+I)">
              <i>I</i>
            </button>
            <select className="input" value={String(p.align)} onChange={(e) => setProps({ align: e.target.value }, 'al')} aria-label="Alignment">
              <option value="left">left</option>
              <option value="center">center</option>
              <option value="right">right</option>
            </select>
            <select className="input" value={String(p.valign)} onChange={(e) => setProps({ valign: e.target.value }, 'va')} aria-label="Vertical alignment">
              <option value="top">top</option>
              <option value="middle">middle</option>
              <option value="bottom">bottom</option>
            </select>
          </div>
          <Row label="Text color">
            <ColorPick value={p.color as PaletteColor} onChange={(c) => c && setProps({ color: c }, 'col')} />
          </Row>
          {el.type === 'text' && (
            <>
              <label className="check">
                <input type="checkbox" checked={!!p.wrap} onChange={(e) => setProps({ wrap: e.target.checked }, 'wrap')} /> wrap lines
              </label>
              <label className="check">
                <input type="checkbox" checked={!!p.autoscale} onChange={(e) => setProps({ autoscale: e.target.checked }, 'auto')} /> auto size (shrinks the font so the text fits)
              </label>
              {!!p.autoscale && (
                <Row label="Smallest font">
                  <Num value={Number(p.minSize)} min={4} max={400} onChange={(v) => setProps({ minSize: v }, 'min')} />
                </Row>
              )}
            </>
          )}
        </>
      )}

      {/* ── style ── */}
      {(hasFill || el.type === 'line') && (
        <>
          <h3>Style</h3>
          {hasFill && (
            <>
              <Row label="Fill">
                <ColorPick value={el.style.pattern ? null : el.style.fill} allowNone onChange={(c) => setStyle({ fill: c, pattern: null }, 'fill')} />
              </Row>
              <Row label="Pattern (in-between colors)">
                <select
                  className="input"
                  value={el.style.pattern?.kind ?? ''}
                  onChange={(e) =>
                    setStyle(
                      e.target.value ? { pattern: { kind: e.target.value as PatternKind, fg: el.style.pattern?.fg ?? 'black', bg: el.style.pattern?.bg ?? 'white' }, fill: null } : { pattern: null },
                      'pat',
                    )
                  }
                >
                  <option value="">no pattern</option>
                  {PATTERNS.map((x) => (
                    <option key={x.id} value={x.id}>
                      {x.label}
                    </option>
                  ))}
                </select>
              </Row>
              {el.style.pattern && (
                <div className="row">
                  <ColorPick value={el.style.pattern.fg} onChange={(c) => c && setStyle({ pattern: { ...el.style.pattern!, fg: c } }, 'pfg')} />
                  <ColorPick value={el.style.pattern.bg} onChange={(c) => c && setStyle({ pattern: { ...el.style.pattern!, bg: c } }, 'pbg')} />
                </div>
              )}
            </>
          )}
          <Row label={el.type === 'line' ? 'Line color' : 'Outline'}>
            <ColorPick value={el.style.stroke} allowNone={el.type !== 'line'} onChange={(c) => setStyle({ stroke: c, strokeWidth: c && !el.style.strokeWidth ? 2 : el.style.strokeWidth }, 'stroke')} />
          </Row>
          <div className="insp-grid">
            <Row label="Width">
              <Num value={el.style.strokeWidth} min={0} max={100} onChange={(v) => setStyle({ strokeWidth: v }, 'sw')} />
            </Row>
            {el.type === 'rect' || el.type === 'text' ? (
              <Row label="Radius">
                <Num value={el.style.radius} min={0} max={400} onChange={(v) => setStyle({ radius: v }, 'rad')} />
              </Row>
            ) : null}
          </div>
          <label className="check">
            <input type="checkbox" checked={!!el.style.dash} onChange={(e) => setStyle({ dash: e.target.checked ? [12, 8] : null }, 'dash')} /> dashed
          </label>
        </>
      )}

      {/* ── rendering ── */}
      {sameType && el.type !== 'image' && el.type !== 'album' && el.type !== 'board' && el.type !== 'steps' && el.type !== 'savings' && (
        <>
          <h3>Rendering</h3>
          <Row label="Sharpness threshold (crisp)">
            <Num value={el.render.threshold} min={1} max={255} onChange={(v) => upd((x) => ({ ...x, render: { ...x.render, threshold: v } }), 'thr')} />
          </Row>
          <p className="small muted">Lower threshold = thicker text and shapes on the display.</p>
        </>
      )}

      {!multi && (
        <>
          <h3>Condition</h3>
          <Row label="Show only if (e.g. weather.temperature < 0)">
            <input
              className="input mono"
              value={el.visibleIf ?? ''}
              placeholder="always"
              onChange={(e) => upd((x) => ({ ...x, visibleIf: e.target.value.trim() ? e.target.value : null }), 'cond')}
            />
          </Row>
          {el.visibleIf && checkExpression(el.visibleIf) && <p className="err small">{checkExpression(el.visibleIf)}</p>}
          <button type="button" className="btn small" onClick={() => setCondOpen((v) => !v)}>
            {condOpen ? 'Hide fields' : 'Field for the condition ▾'}
          </button>
          {condOpen && (
            <div className="tree-box">
              <FieldTree vars={ed.vars} onPick={(path) => upd((x) => ({ ...x, visibleIf: `${x.visibleIf ? `${x.visibleIf} ` : ''}${path}` }), 'cond')} />
            </div>
          )}
        </>
      )}

      <div className="row" style={{ marginTop: 8 }}>
        <label className="check">
          <input type="checkbox" checked={sel.every((e) => e.locked)} onChange={(e) => upd((x) => ({ ...x, locked: e.target.checked }), 'lock')} /> lock
        </label>
        <label className="check">
          <input type="checkbox" checked={sel.every((e) => e.hidden)} onChange={(e) => upd((x) => ({ ...x, hidden: e.target.checked }), 'hide')} /> hide
        </label>
      </div>
    </div>
    </Fragment>
  );
}

/**
 * Which savers the widget shows: ticked = shown. All ticked = an empty selection is saved
 * (the widget also shows kids added later). One kid = a separate widget for that kid.
 */
function SavingsKidsPick({ value, onChange }: { value: string[]; onChange: (ids: string[], onlyName: string | null) => void }) {
  const q = useQuery({ queryKey: ['savings'], queryFn: savingsApi.overview, staleTime: 60_000 });
  const kids = q.data?.kids ?? [];
  // deleted kids in the selection are ignored (the render ignores them too)
  const picked = value.filter((id) => kids.some((k) => k.id === id));
  const shown = picked.length ? picked : kids.map((k) => k.id);
  const toggle = (id: string, on: boolean) => {
    const next = kids.map((k) => k.id).filter((x) => (x === id ? on : shown.includes(x)));
    if (!next.length) return;
    const only = next.length === 1 ? (kids.find((k) => k.id === next[0])?.name ?? null) : null;
    onChange(next.length === kids.length ? [] : next, only);
  };
  return (
    <>
      <h3>Savers in the widget</h3>
      {q.isLoading ? (
        <p className="small muted">Loading…</p>
      ) : kids.length === 0 ? (
        <p className="small muted">There are no kids in savings yet (Data sources → Savings).</p>
      ) : (
        <>
          {kids.map((k) => (
            <label key={k.id} className="check">
              <input type="checkbox" checked={shown.includes(k.id)} disabled={shown.length === 1 && shown[0] === k.id} onChange={(e) => toggle(k.id, e.target.checked)} /> {k.name}
            </label>
          ))}
          <p className="small muted">
            {picked.length ? `The widget shows only the selected kids (${picked.length}).` : 'The widget shows all kids, including ones added later.'} For a separate widget, leave one kid ticked and copy the widget for the others.
          </p>
        </>
      )}
    </>
  );
}

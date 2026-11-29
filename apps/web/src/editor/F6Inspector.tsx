import { FontFamily, type Element, type PaletteColor } from '@inkhub/protocol';
import { evalExpression } from '@inkhub/render-core';
import { useState, type ReactNode } from 'react';
import { api } from '../api';
import { FieldTree } from './DataPanel';
import { ColorPick, Num, Row, type SetProps } from './Inspector';
import { useEditor } from './store';

/**
 * Inspector for F6 components: clock, QR, barcode, chart, table, list,
 * gauge and photo album. Data for the chart, table and list is an array from the page
 * data sources (picked from the list of arrays the server just returned).
 */

export const F6_TYPES: ReadonlySet<string> = new Set(['clock', 'qr', 'barcode', 'chart', 'table', 'list', 'gauge', 'album']);

type Upd = (fn: (e: Element) => unknown, key: string) => void;
type El<T extends Element['type']> = Extract<Element, { type: T }>;

const FONTS = FontFamily.options;

/** All arrays in the source values, e.g. `weather.hours`, `calendar.events`. */
function arrayPaths(v: unknown, prefix = '', depth = 0, out: { path: string; len: number }[] = []) {
  if (depth > 4 || v === null || typeof v !== 'object') return out;
  if (Array.isArray(v)) {
    if (prefix) out.push({ path: prefix, len: v.length });
    return out;
  }
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) arrayPaths(x, prefix ? `${prefix}.${k}` : k, depth + 1, out);
  return out;
}

/** Keys of the first array item (to click into the expression). */
function itemKeys(vars: Record<string, unknown>, path: string): string[] {
  const arr = evalExpression(path, vars);
  if (!Array.isArray(arr) || !arr.length) return [];
  const first = arr[0];
  return first && typeof first === 'object' && !Array.isArray(first) ? Object.keys(first) : ['item'];
}

function FontPick({ value, onChange }: { value: string; onChange: (f: string) => void }) {
  return (
    <select className="input" value={value} onChange={(e) => onChange(e.target.value)}>
      {FONTS.map((f) => (
        <option key={f} value={f}>
          {f}
        </option>
      ))}
    </select>
  );
}

function Check({ checked, onChange, children }: { checked: boolean; onChange: (v: boolean) => void; children: ReactNode }) {
  return (
    <label className="check">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} /> {children}
    </label>
  );
}

/** Pick an array from the page data + a manually entered path. */
function DataPick({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const ed = useEditor();
  const arrays = arrayPaths(ed.vars);
  const known = arrays.some((a) => a.path === value);
  const sources = Object.keys(ed.state.page.sources);
  return (
    <>
      <Row label="Data (array from a source)">
        <select className="input" value={known ? value : ''} onChange={(e) => e.target.value && onChange(e.target.value)}>
          <option value="">{known ? '' : value ? `${value} (custom path)` : 'pick…'}</option>
          {arrays.map((a) => (
            <option key={a.path} value={a.path}>
              {a.path} ({a.len})
            </option>
          ))}
        </select>
      </Row>
      <Row label="Path">
        <input className="input mono" value={value} onChange={(e) => onChange(e.target.value)} />
      </Row>
      {!sources.length && <p className="small warn-box">The page has no data sources. Add them in the Data tab (e.g. Weather, Calendar, Board, Push, custom JSON).</p>}
      {sources.length > 0 && !known && <p className="small muted">The array "{value}" is not in the page data - pick one from the list.</p>}
    </>
  );
}

function KeyChips({ keys, onPick }: { keys: string[]; onPick: (k: string) => void }) {
  if (!keys.length) return null;
  return (
    <div className="chips">
      {keys.map((k) => (
        <button key={k} type="button" className="chip" onClick={() => onPick(k)} title="Insert item field">
          {k}
        </button>
      ))}
    </div>
  );
}

/** Text with bindings and a field tree (QR, barcode, gauge value). */
function BoundText({ label, value, onChange, rows = 2, id }: { label: string; value: string; onChange: (v: string) => void; rows?: number; id: string }) {
  const ed = useEditor();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Row label={label}>
        <textarea id={id} className="input area mono" rows={rows} value={value} onChange={(e) => onChange(e.target.value)} />
      </Row>
      <button type="button" className="btn small" onClick={() => setOpen((v) => !v)}>
        {open ? 'Hide fields' : 'Insert data field ▾'}
      </button>
      {open && (
        <div className="tree-box">
          <FieldTree
            vars={ed.vars}
            onPick={(path) => {
              const ta = document.getElementById(id) as HTMLTextAreaElement | null;
              const at = ta && document.activeElement === ta ? ta.selectionStart : value.length;
              onChange(value.slice(0, at) + `{{ ${path} }}` + value.slice(at));
            }}
          />
        </div>
      )}
    </>
  );
}

// ── individual components ────────────────────────────────────────────────────
function ClockSection({ el, setProps }: { el: El<'clock'>; setProps: SetProps }) {
  const p = el.props;
  return (
    <>
      <Row label="Dial">
        <select className="input" value={p.face} onChange={(e) => setProps({ face: e.target.value }, 'face')}>
          <option value="classic">Classic (rim and marks)</option>
          <option value="minimal">Minimal (hour marks only)</option>
          <option value="bold">Bold (thick rim)</option>
        </select>
      </Row>
      <Row label="Numerals">
        <select className="input" value={p.numerals} onChange={(e) => setProps({ numerals: e.target.value }, 'num')}>
          <option value="all">1 - 12</option>
          <option value="quarters">12, 3, 6, 9</option>
          <option value="none">no numerals</option>
        </select>
      </Row>
      <Check checked={p.ticks} onChange={(v) => setProps({ ticks: v }, 'ticks')}>minute marks</Check>
      <Check checked={p.showSeconds} onChange={(v) => setProps({ showSeconds: v }, 'sec')}>second hand</Check>
      <Row label="Dial (rim, marks, numerals)">
        <ColorPick value={p.dialColor} onChange={(c) => c && setProps({ dialColor: c }, 'dial')} />
      </Row>
      <Row label="Hour hand">
        <ColorPick value={p.hourHand} onChange={(c) => c && setProps({ hourHand: c }, 'hh')} />
      </Row>
      <Row label="Minute hand">
        <ColorPick value={p.minuteHand} onChange={(c) => c && setProps({ minuteHand: c }, 'mh')} />
      </Row>
      {p.showSeconds && (
        <Row label="Second hand">
          <ColorPick value={p.secondHand} onChange={(c) => c && setProps({ secondHand: c }, 'sh')} />
        </Row>
      )}
      <Row label="Numeral font">
        <FontPick value={p.font} onChange={(f) => setProps({ font: f }, 'font')} />
      </Row>
      <Row label="Time zone">
        <input className="input mono" value={p.timeZone} onChange={(e) => setProps({ timeZone: e.target.value }, 'tz')} />
      </Row>
      <p className="small warn-box">
        The clock shows the render time. On battery the display refreshes only on wake-up (every ~20 min), on USB once a minute - the E1002 has no partial refresh, so a live clock is not possible.
        {p.showSeconds && ' The second hand only shows the render second and refreshes the display on every wake-up.'}
      </p>
      <p className="small muted">Dial background = fill in Style below.</p>
    </>
  );
}

function QrSection({ el, setProps }: { el: El<'qr'>; setProps: SetProps }) {
  const p = el.props;
  return (
    <>
      <BoundText id="qr-content" label="Content (text, link, WIFI:T:WPA;S:network;P:password;;)" value={p.content} onChange={(v) => setProps({ content: v }, 'content')} />
      <Row label="Error correction">
        <select className="input" value={p.ecLevel} onChange={(e) => setProps({ ecLevel: e.target.value }, 'ec')}>
          <option value="L">L - 7 % (smallest code)</option>
          <option value="M">M - 15 %</option>
          <option value="Q">Q - 25 %</option>
          <option value="H">H - 30 %</option>
        </select>
      </Row>
      <Row label="Code color">
        <ColorPick value={p.color} onChange={(c) => c && setProps({ color: c }, 'col')} />
      </Row>
      <Row label="Background">
        <ColorPick value={p.background} allowNone onChange={(c) => setProps({ background: c }, 'bg')} />
      </Row>
      <Row label="Quiet zone (modules)">
        <Num value={p.quietZone} min={0} max={8} onChange={(v) => setProps({ quietZone: Math.round(v) }, 'qz')} />
      </Row>
      <p className="small muted">Modules are whole pixels (sharp edges), so the code is centered and can be a few px smaller than the box. Black on white scans best.</p>
    </>
  );
}

function BarcodeSection({ el, setProps }: { el: El<'barcode'>; setProps: SetProps }) {
  const p = el.props;
  return (
    <>
      <Row label="Format">
        <select className="input" value={p.format} onChange={(e) => setProps({ format: e.target.value }, 'fmt')}>
          <option value="code128">Code 128 (text and numbers)</option>
          <option value="ean13">EAN-13 (12-13 digits)</option>
        </select>
      </Row>
      <BoundText id="bc-content" label="Content" value={p.content} rows={1} onChange={(v) => setProps({ content: v }, 'content')} />
      {p.format === 'ean13' && <p className="small muted">12 digits: the check digit is computed. 13 digits: the check digit must match, otherwise a warning shows.</p>}
      <Check checked={p.showText} onChange={(v) => setProps({ showText: v }, 'txt')}>text under the code</Check>
      <Row label="Color">
        <ColorPick value={p.color} onChange={(c) => c && setProps({ color: c }, 'col')} />
      </Row>
      <Row label="Background">
        <ColorPick value={p.background} allowNone onChange={(c) => setProps({ background: c }, 'bg')} />
      </Row>
      <Row label="Text font">
        <FontPick value={p.font} onChange={(f) => setProps({ font: f }, 'font')} />
      </Row>
    </>
  );
}

function ChartSection({ el, setProps }: { el: El<'chart'>; setProps: SetProps }) {
  const ed = useEditor();
  const p = el.props;
  const keys = itemKeys(ed.vars, p.data);
  return (
    <>
      <Row label="Type">
        <select className="input" value={p.kind} onChange={(e) => setProps({ kind: e.target.value }, 'kind')}>
          <option value="line">Line</option>
          <option value="bar">Bar</option>
          <option value="sparkline">Sparkline (no axes)</option>
        </select>
      </Row>
      <DataPick value={p.data} onChange={(v) => setProps({ data: v }, 'data')} />
      <Row label="Value (expression over the item)">
        <input className="input mono" value={p.value} onChange={(e) => setProps({ value: e.target.value }, 'val')} />
      </Row>
      <KeyChips keys={keys} onPick={(k) => setProps({ value: k }, 'val')} />
      {p.kind !== 'sparkline' && (
        <>
          <Row label="X axis label (e.g. time | date(&quot;H&quot;))">
            <input className="input mono" value={p.label} onChange={(e) => setProps({ label: e.target.value }, 'lbl')} />
          </Row>
          <KeyChips keys={keys} onPick={(k) => setProps({ label: k }, 'lbl')} />
        </>
      )}
      <div className="insp-grid">
        <Row label="Max points">
          <Num value={p.limit} min={2} max={200} onChange={(v) => setProps({ limit: Math.round(v) }, 'lim')} />
        </Row>
        <Row label="Min Y">
          <input className="input insp-num" type="number" value={p.min ?? ''} placeholder="auto" onChange={(e) => setProps({ min: e.target.value === '' ? null : Number(e.target.value) }, 'min')} />
        </Row>
        <Row label="Max Y">
          <input className="input insp-num" type="number" value={p.max ?? ''} placeholder="auto" onChange={(e) => setProps({ max: e.target.value === '' ? null : Number(e.target.value) }, 'max')} />
        </Row>
        <Row label="Decimals">
          <Num value={p.decimals} min={0} max={3} onChange={(v) => setProps({ decimals: Math.round(v) }, 'dec')} />
        </Row>
        {p.kind !== 'bar' && (
          <Row label="Line width">
            <Num value={p.lineWidth} min={1} max={16} onChange={(v) => setProps({ lineWidth: v }, 'lw')} />
          </Row>
        )}
        <Row label="Font px">
          <Num value={p.fontSize} min={8} max={64} onChange={(v) => setProps({ fontSize: v }, 'fs')} />
        </Row>
      </div>
      {p.kind !== 'sparkline' && <Check checked={p.showAxis} onChange={(v) => setProps({ showAxis: v }, 'axis')}>axes and labels</Check>}
      <Check checked={p.showValues} onChange={(v) => setProps({ showValues: v }, 'vals')}>values at points</Check>
      <Row label="Chart color">
        <ColorPick value={p.color} onChange={(c) => c && setProps({ color: c }, 'col')} />
      </Row>
      <Row label="Axis and label color">
        <ColorPick value={p.axisColor} onChange={(c) => c && setProps({ axisColor: c }, 'acol')} />
      </Row>
      <Row label="Font">
        <FontPick value={p.font} onChange={(f) => setProps({ font: f }, 'font')} />
      </Row>
      <Row label="Text when no data">
        <input className="input" value={p.emptyText} maxLength={120} onChange={(e) => setProps({ emptyText: e.target.value }, 'empty')} />
      </Row>
    </>
  );
}

/** Shared row settings of the table and the list. */
function RowsCommon({ p, setProps }: { p: El<'table'>['props'] | El<'list'>['props']; setProps: SetProps }) {
  return (
    <>
      <div className="insp-grid">
        <Row label="Max rows">
          <Num value={p.rowLimit} min={1} max={60} onChange={(v) => setProps({ rowLimit: Math.round(v) }, 'rows')} />
        </Row>
        <Row label="Font px">
          <Num value={p.fontSize} min={8} max={96} onChange={(v) => setProps({ fontSize: v }, 'fs')} />
        </Row>
      </div>
      <Row label="Zebra (every other row)">
        <select className="input" value={p.zebra} onChange={(e) => setProps({ zebra: e.target.value }, 'zebra')}>
          <option value="none">no zebra</option>
          <option value="color">solid color</option>
          <option value="dots">light tone (dots)</option>
        </select>
      </Row>
      {p.zebra !== 'none' && (
        <Row label="Zebra color">
          <ColorPick value={p.zebraColor} onChange={(c) => c && setProps({ zebraColor: c }, 'zcol')} />
        </Row>
      )}
      <Row label="Lines between rows">
        <ColorPick value={p.lineColor} allowNone onChange={(c) => setProps({ lineColor: c }, 'lcol')} />
      </Row>
      <Row label="Text color">
        <ColorPick value={p.color} onChange={(c) => c && setProps({ color: c }, 'col')} />
      </Row>
      <Row label="Font">
        <FontPick value={p.font} onChange={(f) => setProps({ font: f }, 'font')} />
      </Row>
      <Row label="Text when no items">
        <input className="input" value={p.emptyText} maxLength={120} onChange={(e) => setProps({ emptyText: e.target.value }, 'empty')} />
      </Row>
      <p className="small muted">Long text is cut with "…". There are at most as many rows as fit in the box height.</p>
    </>
  );
}

function TableSection({ el, setProps }: { el: El<'table'>; setProps: SetProps }) {
  const ed = useEditor();
  const p = el.props;
  const keys = itemKeys(ed.vars, p.data);
  const setCol = (i: number, patch: Record<string, unknown>) => setProps({ columns: p.columns.map((c, j) => (j === i ? { ...c, ...patch } : c)) }, `col${i}`);
  const move = (i: number, d: number) => {
    const cols = [...p.columns];
    const j = i + d;
    if (j < 0 || j >= cols.length) return;
    [cols[i], cols[j]] = [cols[j]!, cols[i]!];
    setProps({ columns: cols }, 'cols');
  };
  return (
    <>
      <DataPick value={p.data} onChange={(v) => setProps({ data: v }, 'data')} />
      <h3>Columns</h3>
      {p.columns.map((c, i) => (
        <div key={i} className="col-edit">
          <div className="row">
            <input className="input grow" value={c.header} placeholder="Header" onChange={(e) => setCol(i, { header: e.target.value })} aria-label="Column header" />
            <button type="button" className="icon-btn" onClick={() => move(i, -1)} title="Move left" disabled={i === 0}>
              ↑
            </button>
            <button type="button" className="icon-btn" onClick={() => move(i, 1)} title="Move right" disabled={i === p.columns.length - 1}>
              ↓
            </button>
            <button type="button" className="icon-btn" onClick={() => p.columns.length > 1 && setProps({ columns: p.columns.filter((_, j) => j !== i) }, 'cols')} title="Remove column" disabled={p.columns.length <= 1}>
              ✕
            </button>
          </div>
          <input className="input mono" value={c.field} placeholder="field, e.g. name" onChange={(e) => setCol(i, { field: e.target.value })} aria-label="Field" />
          <KeyChips keys={keys} onPick={(k) => setCol(i, { field: k })} />
          <div className="row">
            <Num value={c.width} min={0} max={2000} onChange={(v) => setCol(i, { width: Math.max(0, v) })} />
            <select className="input" value={c.align} onChange={(e) => setCol(i, { align: e.target.value })} aria-label="Alignment">
              <option value="left">left</option>
              <option value="center">center</option>
              <option value="right">right</option>
            </select>
          </div>
        </div>
      ))}
      <button type="button" className="btn small" onClick={() => p.columns.length < 12 && setProps({ columns: [...p.columns, { field: keys[0] ?? 'item', header: keys[0] ?? '', width: 0, align: 'left' }] }, 'cols')}>
        + column
      </button>
      <p className="small muted">Width 0 = an equal share of the rest. A field can have a filter, e.g. <code>start | date("HH:mm")</code>.</p>
      <Check checked={p.showHeader} onChange={(v) => setProps({ showHeader: v }, 'hdr')}>header</Check>
      {p.showHeader && (
        <Row label="Header color">
          <ColorPick value={p.headerFill} onChange={(c) => c && setProps({ headerFill: c }, 'hfill')} />
        </Row>
      )}
      <RowsCommon p={p} setProps={setProps} />
    </>
  );
}

function ListSection({ el, setProps }: { el: El<'list'>; setProps: SetProps }) {
  const ed = useEditor();
  const p = el.props;
  const keys = itemKeys(ed.vars, p.data);
  return (
    <>
      <DataPick value={p.data} onChange={(v) => setProps({ data: v }, 'data')} />
      <Row label="Row (template with item fields)">
        <input className="input mono" value={p.template} onChange={(e) => setProps({ template: e.target.value }, 'tpl')} />
      </Row>
      <KeyChips keys={keys} onPick={(k) => setProps({ template: `${p.template}{{ ${k} }}` }, 'tpl')} />
      <Row label="Bullet">
        <select className="input" value={p.bullet} onChange={(e) => setProps({ bullet: e.target.value }, 'bul')}>
          <option value="dot">• dot</option>
          <option value="dash">– dash</option>
          <option value="number">1. number</option>
          <option value="check">✓ check mark</option>
          <option value="none">no bullet</option>
        </select>
      </Row>
      {p.bullet !== 'none' && (
        <Row label="Bullet color">
          <ColorPick value={p.bulletColor} onChange={(c) => c && setProps({ bulletColor: c }, 'bcol')} />
        </Row>
      )}
      <RowsCommon p={p} setProps={setProps} />
    </>
  );
}

function GaugeSection({ el, setProps }: { el: El<'gauge'>; setProps: SetProps }) {
  const p = el.props;
  const setT = (i: number, patch: Record<string, unknown>) => setProps({ thresholds: p.thresholds.map((t, j) => (j === i ? { ...t, ...patch } : t)) }, `th${i}`);
  return (
    <>
      <BoundText id="gauge-value" label="Value (number or binding)" value={p.value} rows={1} onChange={(v) => setProps({ value: v }, 'val')} />
      <Row label="Shape">
        <select className="input" value={p.shape} onChange={(e) => setProps({ shape: e.target.value }, 'shape')}>
          <option value="arc">Arc</option>
          <option value="bar">Horizontal bar</option>
        </select>
      </Row>
      <div className="insp-grid">
        <Row label="Min">
          <Num value={p.min} onChange={(v) => setProps({ min: v }, 'min')} />
        </Row>
        <Row label="Max">
          <Num value={p.max} onChange={(v) => setProps({ max: v }, 'max')} />
        </Row>
        <Row label="Thickness (0 = auto)">
          <Num value={p.thickness} min={0} max={200} onChange={(v) => setProps({ thickness: v }, 'thick')} />
        </Row>
        <Row label="Decimals">
          <Num value={p.decimals} min={0} max={3} onChange={(v) => setProps({ decimals: Math.round(v) }, 'dec')} />
        </Row>
      </div>
      <h3>Color thresholds</h3>
      {p.thresholds.map((t, i) => (
        <div key={i} className="row">
          <span className="small muted">from</span>
          <Num value={t.from} onChange={(v) => setT(i, { from: v })} />
          <ColorPick value={t.color} onChange={(c) => c && setT(i, { color: c })} />
          <button type="button" className="icon-btn" onClick={() => setProps({ thresholds: p.thresholds.filter((_, j) => j !== i) }, 'ths')} title="Remove threshold">
            ✕
          </button>
        </div>
      ))}
      {p.thresholds.length < 8 && (
        <button type="button" className="btn small" onClick={() => setProps({ thresholds: [...p.thresholds, { from: p.max, color: 'red' as PaletteColor }] }, 'ths')}>
          + threshold
        </button>
      )}
      <Row label="Track">
        <ColorPick value={p.trackColor} onChange={(c) => c && setProps({ trackColor: c }, 'track')} />
      </Row>
      <Check checked={p.showValue} onChange={(v) => setProps({ showValue: v }, 'sv')}>value</Check>
      <div className="insp-grid">
        <Row label="Unit">
          <input className="input" value={p.unit} maxLength={12} onChange={(e) => setProps({ unit: e.target.value }, 'unit')} />
        </Row>
        <Row label="Label">
          <input className="input" value={p.label} maxLength={60} onChange={(e) => setProps({ label: e.target.value }, 'label')} />
        </Row>
      </div>
      <Check checked={p.showMinMax} onChange={(v) => setProps({ showMinMax: v }, 'mm')}>min and max at the ends</Check>
      <Row label="Text color">
        <ColorPick value={p.color} onChange={(c) => c && setProps({ color: c }, 'col')} />
      </Row>
      <Row label="Font">
        <FontPick value={p.font} onChange={(f) => setProps({ font: f }, 'font')} />
      </Row>
    </>
  );
}

function AlbumSection({ el, setProps, upd }: { el: El<'album'>; setProps: SetProps; upd: Upd }) {
  const p = el.props;
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const add = async (files: FileList) => {
    setBusy(true);
    setErr(null);
    const ids: string[] = [];
    try {
      for (const f of Array.from(files)) ids.push((await api.uploadImage(f)).id);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      // even if one file fails, the others stay uploaded
      if (ids.length) setProps({ images: [...p.images, ...ids].slice(0, 100) }, 'imgs');
      setBusy(false);
    }
  };
  const move = (i: number, d: number) => {
    const imgs = [...p.images];
    const j = i + d;
    if (j < 0 || j >= imgs.length) return;
    [imgs[i], imgs[j]] = [imgs[j]!, imgs[i]!];
    setProps({ images: imgs }, 'imgs');
  };
  return (
    <>
      <Row label={`Photos (${p.images.length})`}>
        <div className="album-list">
          {p.images.map((id, i) => (
            <div key={`${id}-${i}`} className="album-item">
              <img src={`/api/images/${id}.png`} alt="" loading="lazy" />
              <div className="album-btns">
                <button type="button" className="icon-btn" onClick={() => move(i, -1)} disabled={i === 0} title="Earlier">
                  ↑
                </button>
                <button type="button" className="icon-btn" onClick={() => move(i, 1)} disabled={i === p.images.length - 1} title="Later">
                  ↓
                </button>
                <button type="button" className="icon-btn" onClick={() => setProps({ images: p.images.filter((_, j) => j !== i) }, 'imgs')} title="Remove from album">
                  ✕
                </button>
              </div>
            </div>
          ))}
        </div>
      </Row>
      <Row label="Add photos">
        <input className="input file" type="file" accept="image/*" multiple disabled={busy} onChange={(e) => (e.target.files?.length && void add(e.target.files), (e.target.value = ''))} />
      </Row>
      {busy && <p className="small muted">Uploading…</p>}
      {err && <p className="err small">{err}</p>}
      <div className="insp-grid">
        <Row label="Change every (min)">
          <Num value={p.intervalMin} min={1} max={10080} onChange={(v) => setProps({ intervalMin: Math.max(1, Math.round(v)) }, 'int')} />
        </Row>
      </div>
      <Row label="Order">
        <select className="input" value={p.order} onChange={(e) => setProps({ order: e.target.value }, 'ord')}>
          <option value="sequence">in sequence</option>
          <option value="shuffle">shuffle (different each round)</option>
        </select>
      </Row>
      <Row label="Fit">
        <select className="input" value={p.fit} onChange={(e) => setProps({ fit: e.target.value }, 'fit')}>
          <option value="cover">Fill (crops)</option>
          <option value="contain">Whole photo</option>
        </select>
      </Row>
      <Row label="Margins">
        <ColorPick value={p.background} onChange={(c) => c && setProps({ background: c }, 'abg')} />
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
      <p className="small muted">
        The photo changes every {p.intervalMin} min (windows from midnight). On battery the change shows on the first wake-up after the window ends; for "on every wake-up", set the same interval as the
        device (e.g. 20 min).
      </p>
    </>
  );
}

export function F6Section({ el, setProps, upd }: { el: Element; setProps: SetProps; upd: Upd }) {
  switch (el.type) {
    case 'clock':
      return <ClockSection el={el} setProps={setProps} />;
    case 'qr':
      return <QrSection el={el} setProps={setProps} />;
    case 'barcode':
      return <BarcodeSection el={el} setProps={setProps} />;
    case 'chart':
      return <ChartSection el={el} setProps={setProps} />;
    case 'table':
      return <TableSection el={el} setProps={setProps} />;
    case 'list':
      return <ListSection el={el} setProps={setProps} />;
    case 'gauge':
      return <GaugeSection el={el} setProps={setProps} />;
    case 'album':
      return <AlbumSection el={el} setProps={setProps} upd={upd} />;
    default:
      return null;
  }
}

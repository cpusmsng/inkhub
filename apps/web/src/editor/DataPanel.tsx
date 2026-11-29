import type { DataSource, WeatherLocation } from '@inkhub/protocol';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { api, type ScriptRun } from '../api';
import { FieldTree } from '../components/FieldTree';
import { PATHS } from '../router';
import { LocationPicker } from './LocationPicker';
import { ops, useEditor } from './store';

export { FieldTree };

/**
 * Page data sources and the field tree ("pick a field by clicking in the tree
 * of the source's last response"). The server computes the values (`/api/data/preview`).
 */

export const SOURCE_LABEL: Record<DataSource['type'], string> = {
  weather: 'Weather',
  device: 'Device (sensors, battery)',
  board: 'Board',
  steps: 'Steps',
  push: 'Push (JSON from the ext API)',
  calendar: 'Calendar',
  warnings: 'Weather warnings',
  custom: 'Custom JSON / XML / webhook',
  garmin: 'Garmin (steps, activities)',
  savings: 'Kids savings',
};

const DEFAULT_NAME: Record<DataSource['type'], string> = {
  weather: 'weather',
  device: 'device',
  board: 'board',
  steps: 'steps',
  push: 'push',
  calendar: 'calendar',
  warnings: 'warnings',
  custom: 'source',
  garmin: 'garmin',
  savings: 'savings',
};

/** page source name from any text (`BTC rate` → `btc_rate`) */
const toSourceId = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9_]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[^a-z]+/, '')
    .replace(/_$/, '')
    .slice(0, 32);

/**
 * Source values and page script output from the server (when sources/script change and every
 * minute). The `prepare(data, ctx)` script runs on the server in QuickJS just like at render time.
 */
export function useVarsPreview(sources: Record<string, DataSource>, script?: string | null): { vars: Record<string, unknown>; script: ScriptRun | null } {
  const [state, setState] = useState<{ vars: Record<string, unknown>; script: ScriptRun | null }>({ vars: {}, script: null });
  const key = JSON.stringify({ sources, script: script?.trim() ? script : null });
  useEffect(() => {
    let alive = true;
    const load = () =>
      fetch('/api/data/preview', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: key })
        .then((r) => (r.ok ? r.json() : null))
        .then((d: { vars: Record<string, unknown>; script?: ScriptRun | null } | null) => alive && d && setState({ vars: d.vars, script: d.script ?? null }))
        .catch(() => {});
    const t = setTimeout(load, 300);
    const i = setInterval(load, 60_000);
    return () => {
      alive = false;
      clearTimeout(t);
      clearInterval(i);
    };
  }, [key]);
  return state;
}

/** Values for bindings (field tree, canvas). */
export function useVars(sources: Record<string, DataSource>, script?: string | null): Record<string, unknown> {
  return useVarsPreview(sources, script).vars;
}

/** Page sources (in the page settings when nothing is selected). */
export function SourcesEditor() {
  const ed = useEditor();
  const { page } = ed.state;
  const [type, setType] = useState<DataSource['type']>('weather');
  const [name, setName] = useState('');
  const [pushKey, setPushKey] = useState('');
  const [customId, setCustomId] = useState('');
  const [picker, setPicker] = useState<null | { id: string; loc: WeatherLocation }>(null);
  const [err, setErr] = useState<string | null>(null);
  const hasWarnings = Object.values(page.sources).some((s) => s.type === 'warnings');
  const regions = useQuery({ queryKey: ['warnings-regions'], queryFn: api.warningsRegions, staleTime: 3600_000, enabled: hasWarnings });
  // even without a custom source on the page: "Add JSON source" prompt when the registry is empty
  const options = useQuery({ queryKey: ['source-options'], queryFn: api.sourceOptions, staleTime: 60_000 });
  const customName = (id: string) => options.data?.sources.find((o) => o.id === id);

  const setSources = (sources: Record<string, DataSource>) => ed.change({ ...ed.state.page, sources });
  const add = () => {
    const fallback = type === 'custom' ? toSourceId(customName(customId)?.name ?? '') || DEFAULT_NAME.custom : DEFAULT_NAME[type];
    const id = toSourceId(name.trim() || fallback);
    if (!id) return setErr('Enter a source name (lowercase, e.g. weather)');
    if (page.sources[id]) return setErr(`Source "${id}" already exists`);
    setErr(null);
    let src: DataSource;
    if (type === 'weather') src = { type, location: { lat: 22.5431, lon: 114.0579, name: 'Shenzhen' } };
    else if (type === 'push') {
      if (!/^[\w.-]{1,64}$/.test(pushKey)) return setErr('Push key: letters, digits, . _ -');
      src = { type, key: pushKey };
    } else if (type === 'custom') {
      if (!customId) return setErr('Pick a custom source (the admin adds it in Settings → Data sources)');
      src = { type, source: customId };
    } else if (type === 'calendar') src = { type, calendars: [] };
    else if (type === 'warnings') src = { type, region: '' };
    else src = { type };
    setSources({ ...page.sources, [id]: src });
    setName('');
    if (src.type === 'weather') setPicker({ id, loc: src.location });
  };

  return (
    <>
      <h3>Page data sources</h3>
      <p className="small muted">
        Add a source below; its fields then show up in the "Fields" tree. In text, write <code>{'{{ weather.temperature | round }}'}</code>.
      </p>
      <ul className="list">
        {Object.entries(page.sources).map(([id, src]) => (
          <li key={id} className="list-row small">
            <code className="strong">{id}</code>
            <span className="grow muted ellipsis">
              {SOURCE_LABEL[src.type]}
              {src.type === 'weather' ? ` · ${src.location.name}` : src.type === 'push' ? ` · ${src.key}` : ''}
              {src.type === 'custom' && ` · ${customName(src.source)?.name ?? (options.isLoading ? '…' : 'deleted source')}`}
            </span>
            {src.type === 'custom' && customName(src.source)?.status === 'error' && <span className="pill warn">error</span>}
            {src.type === 'weather' && (
              <button type="button" className="btn small" onClick={() => setPicker({ id, loc: src.location })}>
                Location
              </button>
            )}
            {src.type === 'warnings' && (
              <select
                className="input small"
                value={src.region ?? ''}
                aria-label="District"
                onChange={(e) => setSources({ ...ed.state.page.sources, [id]: { ...src, region: e.target.value } })}
              >
                <option value="">All of Slovakia</option>
                {regions.data?.regions.map((r) => (
                  <option key={r.code} value={r.code}>
                    {r.name}
                  </option>
                ))}
              </select>
            )}
            <button
              type="button"
              className="icon-btn"
              title="Remove source"
              onClick={() => {
                const { [id]: _removed, ...rest } = page.sources;
                setSources(rest);
              }}
            >
              ✕
            </button>
          </li>
        ))}
      </ul>
      <div className="row">
        <select className="input" value={type} onChange={(e) => setType(e.target.value as DataSource['type'])} aria-label="Source type">
          {Object.entries(SOURCE_LABEL).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
        <input
          className="input grow"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={type === 'custom' ? toSourceId(customName(customId)?.name ?? '') || DEFAULT_NAME.custom : DEFAULT_NAME[type]}
          aria-label="Source name"
        />
      </div>
      {type === 'push' && (
        <>
          <input className="input" value={pushKey} onChange={(e) => setPushKey(e.target.value)} placeholder="key, e.g. outdoor_temp" aria-label="Push key" />
          <p className="small muted">
            A machine with an API token sends the data: <code>POST {window.location.origin}/api/ext/v1/push/{pushKey || '<key>'}</code> with the header{' '}
            <code>Authorization: Bearer …</code> and a JSON body. Without an API token, use "Custom JSON / XML / webhook" → webhook instead.
          </p>
        </>
      )}
      {type === 'custom' && (
        <>
          <select className="input" value={customId} onChange={(e) => setCustomId(e.target.value)} aria-label="Custom source">
            <option value="">Pick a source…</option>
            {options.data?.sources.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name} ({o.kind === 'http' ? 'HTTP' : 'webhook'})
              </option>
            ))}
          </select>
          {options.data && !options.data.sources.length && <CustomSourceCta />}
        </>
      )}
      <button type="button" className="btn small" onClick={add}>
        Add source
      </button>
      {err && <p className="err small">{err}</p>}
      {type !== 'custom' && options.data && !options.data.sources.length && <CustomSourceCta />}
      <PageScriptEditor />
      {picker && (
        <LocationPicker
          value={picker.loc}
          onChange={(loc) => {
            const cur = ed.state.page.sources[picker.id];
            if (cur?.type === 'weather') setSources({ ...ed.state.page.sources, [picker.id]: { ...cur, location: loc } });
          }}
          onClose={() => setPicker(null)}
        />
      )}
    </>
  );
}

/** Prompt when the registry has no custom source: admin → Settings, others → a note. */
function CustomSourceCta() {
  const ed = useEditor();
  return (
    <div className="cta-box small">
      <strong>Custom JSON fields</strong>
      <span>There is no custom source yet (JSON/XML from a URL, or a webhook another system sends data to).</span>
      {ed.isAdmin ? (
        <a className="btn small primary" href={`/#${PATHS.sources}/vlastne`} target="_blank" rel="noopener">
          Add JSON source
        </a>
      ) : (
        <span className="muted">An admin has to add it in Settings → Data sources. Then you can pick it here as "Custom JSON / XML / webhook".</span>
      )}
    </div>
  );
}

/**
 * "Data" tab in the right panel (always available, also with a selected element): page sources and
 * the field tree. Clicking a field: with a text selected it inserts it into the text, otherwise creates a new bound text.
 */
export function DataTab() {
  const ed = useEditor();
  const { page } = ed.state;
  const sel = ed.selectedEls;
  const text = sel.length === 1 && sel[0]!.type === 'text' ? sel[0]! : null;
  const [last, setLast] = useState<string | null>(null);
  const pick = (path: string) => {
    const ins = `{{ ${path} }}`;
    if (text && text.type === 'text') {
      ed.change(ops.update(page, [text.id], (x) => (x.type === 'text' ? { ...x, props: { ...x.props, text: x.props.text + (x.props.text && !x.props.text.endsWith(' ') ? ' ' : '') + ins } } : x)));
      setLast(`Inserted into the selected text: ${ins}`);
    } else {
      ed.actions.addText(ins, path);
      setLast(`New text on the canvas: ${ins}`);
    }
  };
  const hasFields = Object.keys(page.sources).length > 0 || Object.keys(ed.vars).length > 1;
  return (
    <div className="insp">
      <SourcesEditor />
      <h3>Fields</h3>
      <p className="small muted">
        {text ? 'Click a field to insert it into the selected text.' : 'Click a field to add a new text with this value (binding) to the canvas.'}
      </p>
      {hasFields ? (
        <div className="tree-box tree-tall">
          <FieldTree vars={ed.vars} onPick={pick} />
        </div>
      ) : (
        <p className="small muted">Add a source above first (e.g. Weather or Custom JSON).</p>
      )}
      {last && <p className="small ok">{last}</p>}
      <p className="small muted">
        Filters: <code>| round</code>, <code>| fixed(1)</code>, <code>| upper</code>, <code>| date("HH:mm")</code>, <code>| default("–")</code>, <code>| weather_icon</code>
      </p>
    </div>
  );
}

const PREPARE_PLACEHOLDER = `function prepare(data, ctx) {
  // data = page source values (same as the field tree)
  // the result is added to the data: return { total: … } → {{ total }}
  return { total: data.steps ? data.steps.total : 0 };
}`;

/** Page script `prepare(data, ctx)`: combines sources and derives values. */
function PageScriptEditor() {
  const ed = useEditor();
  const { page } = ed.state;
  const [open, setOpen] = useState(!!page.script?.trim());
  const preview = useVarsPreview(page.sources, open ? page.script : null);
  const run = preview.script;
  return (
    <details className="stack-sm" open={open} onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
      <summary className="small strong">Page script{page.script?.trim() ? ' ✓' : ''}</summary>
      <textarea
        className="input script"
        value={page.script ?? ''}
        onChange={(e) => ed.change({ ...ed.state.page, script: e.target.value.trim() ? e.target.value : null }, { coalesce: 'script' })}
        placeholder={PREPARE_PLACEHOLDER}
        spellCheck={false}
        aria-label="Page script"
      />
      {run && (
        <>
          <p className={`small ${run.ok ? 'ok' : 'err'}`}>{run.ok ? `OK · ${run.ms} ms` : `Error: ${run.error ?? ''}`}</p>
          {run.logs.length > 0 && <pre className="logs">{run.logs.join('\n')}</pre>}
          {run.ok && run.result !== null && typeof run.result === 'object' && (
            <div className="tree-box">
              <FieldTree vars={run.result} onPick={() => {}} />
            </div>
          )}
        </>
      )}
      <p className="small muted">Runs on the server in QuickJS (max. 500 ms, no network). The result keys are available in bindings as extra fields.</p>
    </details>
  );
}

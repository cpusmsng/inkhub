import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api, type CustomSourceView, type HttpSourceConfig, type SourceTemplate, type SourceTestResult } from '../api';
import { ValueTree } from '../components/FieldTree';
import { fmtDateTime } from '../format';
import { askConfirm } from '../ui/imperative';

/**
 * Custom data sources, admin only: an HTTP/JSON source the server
 * fetches on an interval, and a webhook an external system posts data to. The transform script
 * runs on the server in QuickJS. The auth secret is never sent back to the browser ("set").
 * A source is added to a page in the editor: Data tab → "Custom JSON / XML / webhook".
 */

const TRANSFORM_PLACEHOLDER = `function transform(response, ctx) {
  // response.status, response.headers, response.body (parsed JSON/XML/text)
  // ctx.now, ctx.tz, ctx.previous (the source's previous data)
  // console.log(...) shows up in the test
  return { value: response.body.value };
}
// empty = the source data is response.body as is`;

const WEBHOOK_PLACEHOLDER = `function transform(response, ctx) {
  // response.body = the received JSON body
  return { temperature: response.body.temperature };
}
// empty = the source data is the received body as is`;

const EMPTY_HTTP: HttpSourceConfig = {
  method: 'GET',
  url: '',
  query: [],
  headers: [],
  body: '',
  auth: { type: 'none', username: '', name: '' },
  format: 'json',
  intervalS: 15 * 60,
  timeoutS: 15,
};

interface FormState {
  id: string | null;
  kind: 'http' | 'webhook';
  name: string;
  http: HttpSourceConfig;
  transform: string;
  /** new secret; empty = keep */
  secret: string;
  clearSecret: boolean;
  secretSet: boolean;
  hint: string | null;
  /** webhook: sample body for the test */
  sample: string;
}

const formFrom = (s: CustomSourceView): FormState => ({
  id: s.id,
  kind: s.kind,
  name: s.name,
  http: s.http ?? EMPTY_HTTP,
  transform: s.transform ?? '',
  secret: '',
  clearSecret: false,
  secretSet: s.secretSet,
  hint: null,
  sample: '',
});

const newForm = (kind: 'http' | 'webhook', t?: SourceTemplate): FormState => ({
  id: null,
  kind,
  name: t?.name ?? '',
  http: t ? structuredClone(t.http) : structuredClone(EMPTY_HTTP),
  transform: t?.transform ?? '',
  secret: '',
  clearSecret: false,
  secretSet: false,
  hint: t ? `${t.description} ${t.hint}` : null,
  sample: '',
});

const hookUrl = (path: string, token?: string) => `${window.location.origin}${path}${token ? `?token=${token}` : ''}`;

async function copy(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function urlHost(url: string): string {
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname.length > 1 ? u.pathname : ''}`;
  } catch {
    return url;
  }
}

// ── test result: tree of the response and the transform output ──────────────────────

export function TestResultView({ r, name }: { r: SourceTestResult; name?: string }) {
  const [picked, setPicked] = useState<string | null>(null);
  const slug = name ? name.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9_]/g, '_') : 'source';
  return (
    <div className="stack-sm">
      <p className={`small ${r.ok ? 'ok' : 'err'}`}>
        {r.ok ? 'OK' : `Error: ${r.error ?? ''}`}
        {r.httpStatus !== null && ` · HTTP ${r.httpStatus}`} · {r.ms} ms
      </p>
      {r.logs.length > 0 && (
        <div>
          <p className="small muted">console.log</p>
          <pre className="logs">{r.logs.join('\n')}</pre>
        </div>
      )}
      <div className="src-test">
        <div className="min0">
          <h3>Response (response.body)</h3>
          {r.rawTruncated ? (
            <p className="small muted">The response is larger than 1 MB – the tree is not shown.</p>
          ) : (
            <div className="tree-box">
              <ValueTree value={r.raw} onPick={(p) => setPicked(`response.body.${p}`)} />
            </div>
          )}
        </div>
        <div className="min0">
          <h3>Source data (transform output)</h3>
          <div className="tree-box">{r.ok ? <ValueTree value={r.data} onPick={(p) => setPicked(`{{ ${slug}.${p} }}`)} /> : <p className="small muted">–</p>}</div>
        </div>
      </div>
      {picked && (
        <p className="small">
          Field: <code>{picked}</code>
        </p>
      )}
    </div>
  );
}

// ── form ─────────────────────────────────────────────────────────────────

function KvRows({ label, rows, onChange, keyPh, valuePh }: { label: string; rows: { key: string; value: string }[]; onChange: (rows: { key: string; value: string }[]) => void; keyPh: string; valuePh: string }) {
  return (
    <div className="field">
      <span>{label}</span>
      {rows.map((r, i) => (
        <div key={i} className="kv-row">
          <input className="input" value={r.key} placeholder={keyPh} aria-label={`${label}: name`} onChange={(e) => onChange(rows.map((x, j) => (j === i ? { ...x, key: e.target.value } : x)))} />
          <input className="input" value={r.value} placeholder={valuePh} aria-label={`${label}: value`} onChange={(e) => onChange(rows.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))} />
          <button type="button" className="icon-btn-sm" title="Remove" onClick={() => onChange(rows.filter((_, j) => j !== i))}>
            ✕
          </button>
        </div>
      ))}
      <div>
        <button type="button" className="btn small" onClick={() => onChange([...rows, { key: '', value: '' }])}>
          + add
        </button>
      </div>
    </div>
  );
}

function SourceForm({ initial, onDone, secretsReady }: { initial: FormState; onDone: (created?: { token: string | null; id: string }) => void; secretsReady: boolean }) {
  const qc = useQueryClient();
  const [f, setF] = useState<FormState>(initial);
  const [err, setErr] = useState<string | null>(null);
  const set = (p: Partial<FormState>) => setF((x) => ({ ...x, ...p }));
  const setHttp = (p: Partial<HttpSourceConfig>) => setF((x) => ({ ...x, http: { ...x.http, ...p } }));
  const http = f.http;
  const cleanHttp = (): HttpSourceConfig => ({
    ...http,
    url: http.url.trim(),
    query: http.query.filter((q) => q.key.trim()),
    headers: http.headers.filter((h) => h.key.trim()),
    body: http.method === 'POST' ? http.body : '',
  });
  const secretField = (): { secret?: string | null } => (f.clearSecret ? { secret: null } : f.secret ? { secret: f.secret } : {});

  const test = useMutation({
    mutationFn: () => {
      if (f.kind === 'webhook') {
        let sample: unknown;
        if (f.sample.trim()) {
          try {
            sample = JSON.parse(f.sample);
          } catch {
            throw new Error('The sample body is not valid JSON');
          }
        }
        return api.testSource({ id: f.id ?? undefined, kind: 'webhook', transform: f.transform || null, ...(sample !== undefined ? { sample } : {}) });
      }
      return api.testSource({ id: f.id ?? undefined, kind: 'http', http: cleanHttp(), transform: f.transform || null, ...secretField() });
    },
  });

  const save = useMutation({
    mutationFn: async () => {
      const transform = f.transform.trim() ? f.transform : null;
      if (f.id) {
        await api.updateSource(f.id, f.kind === 'http' ? { name: f.name.trim(), http: cleanHttp(), transform, ...secretField() } : { name: f.name.trim(), transform });
        return { token: null, id: f.id };
      }
      const r = await api.createSource(f.kind === 'http' ? { kind: 'http', name: f.name.trim(), http: cleanHttp(), transform, ...(f.secret ? { secret: f.secret } : {}) } : { kind: 'webhook', name: f.name.trim(), transform });
      return { token: r.token, id: r.source.id };
    },
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: ['custom-sources'] });
      void qc.invalidateQueries({ queryKey: ['source-options'] });
      onDone(r);
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!f.name.trim()) return setErr('Enter a source name');
    if (f.kind === 'http' && !/^https?:\/\//i.test(http.url.trim())) return setErr('The address must start with http:// or https://');
    setErr(null);
    save.mutate();
  };

  const needsSecret = http.auth.type !== 'none';
  const secretLabel = http.auth.type === 'basic' ? 'Password' : http.auth.type === 'bearer' ? 'Token' : 'API key';

  return (
    <form className="src-form" onSubmit={submit}>
      <strong>{f.id ? `Edit: ${initial.name}` : f.kind === 'http' ? 'New HTTP source' : 'New webhook'}</strong>
      {f.hint && <p className="small muted">{f.hint}</p>}
      <label className="field">
        <span>Name</span>
        <input className="input" value={f.name} maxLength={80} onChange={(e) => set({ name: e.target.value })} placeholder="e.g. Bitcoin price" />
      </label>

      {f.kind === 'http' && (
        <>
          <div className="row">
            <select className="input" value={http.method} onChange={(e) => setHttp({ method: e.target.value as 'GET' | 'POST' })} aria-label="Method">
              <option>GET</option>
              <option>POST</option>
            </select>
            <input className="input grow" value={http.url} onChange={(e) => setHttp({ url: e.target.value })} placeholder="https://api.example.com/data" aria-label="URL" />
          </div>
          <KvRows label="Query parameters" rows={http.query} onChange={(query) => setHttp({ query })} keyPh="name" valuePh="value" />
          <KvRows label="Headers" rows={http.headers} onChange={(headers) => setHttp({ headers })} keyPh="Accept" valuePh="application/json" />
          {http.method === 'POST' && (
            <label className="field">
              <span>Body (JSON or text)</span>
              <textarea className="input script" style={{ minHeight: 80 }} value={http.body} onChange={(e) => setHttp({ body: e.target.value })} spellCheck={false} />
            </label>
          )}
          <div className="row">
            <label className="field">
              <span>Authentication</span>
              <select className="input" value={http.auth.type} onChange={(e) => setHttp({ auth: { ...http.auth, type: e.target.value as HttpSourceConfig['auth']['type'] } })}>
                <option value="none">None</option>
                <option value="bearer">Bearer token</option>
                <option value="basic">Basic (username and password)</option>
                <option value="header">API key in a header</option>
                <option value="query">API key in the query</option>
              </select>
            </label>
            {http.auth.type === 'basic' && (
              <label className="field">
                <span>Username</span>
                <input className="input" value={http.auth.username} onChange={(e) => setHttp({ auth: { ...http.auth, username: e.target.value } })} autoComplete="off" />
              </label>
            )}
            {(http.auth.type === 'header' || http.auth.type === 'query') && (
              <label className="field">
                <span>{http.auth.type === 'header' ? 'Header name' : 'Parameter name'}</span>
                <input className="input" value={http.auth.name} placeholder={http.auth.type === 'header' ? 'X-API-Key' : 'apikey'} onChange={(e) => setHttp({ auth: { ...http.auth, name: e.target.value } })} />
              </label>
            )}
            {needsSecret && (
              <label className="field grow">
                <span>
                  {secretLabel} {f.secretSet && !f.clearSecret && <span className="pill ok">set</span>}
                </span>
                <input
                  className="input"
                  type="password"
                  autoComplete="new-password"
                  value={f.secret}
                  disabled={f.clearSecret || !secretsReady}
                  placeholder={f.secretSet ? 'leave empty = keep' : secretsReady ? '' : 'SECRETS_KEY missing'}
                  onChange={(e) => set({ secret: e.target.value })}
                />
              </label>
            )}
            {needsSecret && f.secretSet && (
              <label className="check small">
                <input type="checkbox" checked={f.clearSecret} onChange={(e) => set({ clearSecret: e.target.checked, secret: '' })} /> delete
              </label>
            )}
          </div>
          <div className="row">
            <label className="field">
              <span>Format</span>
              <select className="input" value={http.format} onChange={(e) => setHttp({ format: e.target.value as HttpSourceConfig['format'] })}>
                <option value="json">JSON</option>
                <option value="xml">XML</option>
                <option value="text">Text</option>
              </select>
            </label>
            <label className="field">
              <span>Interval (min)</span>
              <input className="input" type="number" min={1} max={10080} value={Math.round(http.intervalS / 60)} onChange={(e) => setHttp({ intervalS: Math.max(60, Math.round(Number(e.target.value) || 1) * 60) })} style={{ width: 100 }} />
            </label>
            <label className="field">
              <span>Timeout (s)</span>
              <input className="input" type="number" min={1} max={60} value={http.timeoutS} onChange={(e) => setHttp({ timeoutS: Math.min(60, Math.max(1, Math.round(Number(e.target.value) || 15))) })} style={{ width: 90 }} />
            </label>
          </div>
        </>
      )}

      <label className="field">
        <span>Transform script (optional, QuickJS: max. 500 ms and 32 MB, no network)</span>
        <textarea
          className="input script"
          value={f.transform}
          onChange={(e) => set({ transform: e.target.value })}
          placeholder={f.kind === 'http' ? TRANSFORM_PLACEHOLDER : WEBHOOK_PLACEHOLDER}
          spellCheck={false}
          aria-label="Transform script"
        />
      </label>
      {f.kind === 'webhook' && (
        <label className="field">
          <span>Sample body for the test (empty = the last one received)</span>
          <textarea className="input script" style={{ minHeight: 70 }} value={f.sample} onChange={(e) => set({ sample: e.target.value })} placeholder='{"temperature": 21.5}' spellCheck={false} />
        </label>
      )}

      <div className="row">
        <button type="button" className="btn small" onClick={() => test.mutate()} disabled={test.isPending || (f.kind === 'http' && !http.url.trim())}>
          {test.isPending ? 'Testing…' : 'Test'}
        </button>
        <span className="grow" />
        <button type="button" className="btn small" onClick={() => onDone()}>
          Cancel
        </button>
        <button className="btn small primary" disabled={save.isPending || (f.kind === 'webhook' && !secretsReady)}>
          {save.isPending ? 'Saving…' : 'Save'}
        </button>
      </div>
      {(err || test.error || save.error) && <p className="err small">{err ?? (test.error ?? save.error)?.message}</p>}
      {test.data && <TestResultView r={test.data.result} name={f.name} />}
    </form>
  );
}

// ── webhook: address, token, curl ─────────────────────────────────────────────

function WebhookInfo({ s, freshToken }: { s: CustomSourceView; freshToken: string | null }) {
  const [token, setToken] = useState<string | null>(freshToken);
  const [copied, setCopied] = useState<string | null>(null);
  const reveal = useMutation({ mutationFn: () => api.sourceToken(s.id), onSuccess: (r) => setToken(r.token) });
  const regen = useMutation({ mutationFn: () => api.regenerateSourceToken(s.id), onSuccess: (r) => setToken(r.token) });
  const path = s.hookPath ?? `/api/hook/${s.id}`;
  const doCopy = async (what: string, text: string) => setCopied((await copy(text)) ? what : null);
  const curl = token ? `curl -X POST '${hookUrl(path)}' \\\n  -H 'Authorization: Bearer ${token}' \\\n  -H 'Content-Type: application/json' \\\n  -d '{"temperature": 21.5}'` : '';
  return (
    <div className="stack-sm">
      {!token ? (
        <div className="row">
          <span className="hook-url grow">{hookUrl(path)}</span>
          <button type="button" className="btn small" onClick={() => reveal.mutate()} disabled={reveal.isPending}>
            Show token
          </button>
        </div>
      ) : (
        <>
          <p className="small muted">Address with the token (for senders that can't set a header):</p>
          <div className="row">
            <span className="hook-url grow">{hookUrl(path, token)}</span>
            <button type="button" className="btn small" onClick={() => void doCopy('url', hookUrl(path, token))}>
              {copied === 'url' ? 'Copied' : 'Copy'}
            </button>
          </div>
          <p className="small muted">Or with a header (safer, the token is not in the logs):</p>
          <pre className="logs">{curl}</pre>
          <div className="row">
            <button type="button" className="btn small" onClick={() => void doCopy('curl', curl)}>
              {copied === 'curl' ? 'Copied' : 'Copy curl'}
            </button>
            <button type="button" className="btn small" onClick={() => setToken(null)}>
              Hide
            </button>
          </div>
        </>
      )}
      <div className="row">
        <span className="small muted grow">Body: JSON (or a form) up to 256 kB, at most 60 requests per minute.</span>
        <button
          type="button"
          className="btn small danger"
          disabled={regen.isPending}
          onClick={() => void askConfirm({ title: 'Generate a new token?', body: 'The old one stops working right away and senders need to be updated.', confirmLabel: 'Generate' }).then((ok) => ok && regen.mutate())}
        >
          Generate new token
        </button>
      </div>
      {(reveal.error || regen.error) && <p className="err small">{(reveal.error ?? regen.error)?.message}</p>}
    </div>
  );
}

// ── source card ─────────────────────────────────────────────────────────────

function SourceCard({ s, onEdit, freshToken }: { s: CustomSourceView; onEdit: () => void; freshToken: string | null }) {
  const qc = useQueryClient();
  const done = () => {
    void qc.invalidateQueries({ queryKey: ['custom-sources'] });
    void qc.invalidateQueries({ queryKey: ['source-options'] });
  };
  const sync = useMutation({ mutationFn: () => api.syncSource(s.id), onSuccess: done });
  const payload = useMutation({ mutationFn: () => api.sourcePayload(s.id) });
  const del = useMutation({ mutationFn: () => api.deleteSource(s.id), onSuccess: done });
  const [showHook, setShowHook] = useState(!!freshToken);
  const pill = s.status === 'ok' ? 'ok' : s.status === 'pending' ? 'muted' : 'warn';
  return (
    <li className="cal-source stack-sm">
      <div className="row">
        <span className="grow min0">
          <strong>{s.name}</strong>{' '}
          <span className="small muted">
            {s.kind === 'http' && s.http ? `${s.http.method} ${urlHost(s.http.url)} · every ${Math.round(s.http.intervalS / 60)} min` : 'Webhook'}
            {s.transform ? ' · transform' : ''}
          </span>
        </span>
        <span className={`pill ${pill}`}>{s.statusText}</span>
      </div>
      {s.lastError && s.status === 'error' && (
        <p className="err small">
          {s.lastError}
          {s.lastErrorAt && <span className="muted"> ({fmtDateTime(s.lastErrorAt)})</span>}
        </p>
      )}
      <p className="small muted">
        {s.kind === 'http' ? 'Last fetched' : 'Last received'}: {s.lastSuccessAt ? fmtDateTime(s.lastSuccessAt) : '–'}
      </p>
      <div className="row">
        {s.kind === 'http' ? (
          <button type="button" className="btn small" onClick={() => sync.mutate()} disabled={sync.isPending}>
            {sync.isPending ? 'Fetching…' : 'Test'}
          </button>
        ) : (
          <>
            <button type="button" className="btn small" onClick={() => setShowHook((v) => !v)}>
              {showHook ? 'Hide address' : 'Address and token'}
            </button>
            <button type="button" className="btn small" onClick={() => payload.mutate()} disabled={payload.isPending}>
              Latest data
            </button>
          </>
        )}
        <button type="button" className="btn small" onClick={onEdit}>
          Edit
        </button>
        <span className="grow" />
        <button type="button" className="btn small danger" onClick={() => void askConfirm({ title: `Remove source "${s.name}"?`, body: 'Pages that use it will have no data. This cannot be undone.', confirmLabel: 'Remove' }).then((ok) => ok && del.mutate())} disabled={del.isPending}>
          Remove
        </button>
      </div>
      {s.kind === 'webhook' && showHook && <WebhookInfo s={s} freshToken={freshToken} />}
      {sync.data && <TestResultView r={sync.data.result} name={s.name} />}
      {payload.data && (
        <TestResultView
          r={{ ok: payload.data.data !== null, stage: null, httpStatus: null, headers: {}, raw: payload.data.raw, rawTruncated: false, data: payload.data.data, logs: [], error: payload.data.at ? null : 'Nothing received yet', ms: 0 }}
          name={s.name}
        />
      )}
      {(sync.error || del.error || payload.error) && <p className="err small">{(sync.error ?? del.error ?? payload.error)?.message}</p>}
    </li>
  );
}

// ── settings section ────────────────────────────────────────────────────

export function SourcesSettings() {
  const q = useQuery({ queryKey: ['custom-sources'], queryFn: api.customSources, refetchInterval: 30_000 });
  const [form, setForm] = useState<FormState | null>(null);
  const [fresh, setFresh] = useState<{ id: string; token: string } | null>(null);
  const d = q.data;
  const open = (f: FormState) => setForm(f);
  return (
    <div className="card pad stack-sm span-all" id="sources">
      <h2>Data sources (JSON, XML, webhook)</h2>
      <p className="small muted">
        Your own data for pages: the server fetches an <strong>HTTP</strong> source on an interval (JSON, XML or text, also from the LAN); an external system posts JSON
        to a <strong>webhook</strong>. Add it to a page in the editor (Data tab → "Custom JSON / XML / webhook") and insert fields as <code>{'{{ source.field }}'}</code>.
      </p>
      {d && !d.secretsReady && <p className="err small">SECRETS_KEY is not in the server's .env – webhooks and sources with a token/password cannot be saved (they are stored encrypted).</p>}
      {(d?.sources.length ?? 0) > 0 && (
        <ul className="list stack-sm">
          {d!.sources.map((s) =>
            form?.id === s.id ? (
              <li key={s.id} className="cal-source">
                <SourceForm initial={form} secretsReady={d!.secretsReady} onDone={() => setForm(null)} />
              </li>
            ) : (
              <SourceCard key={s.id} s={s} onEdit={() => open(formFrom(s))} freshToken={fresh?.id === s.id ? fresh.token : null} />
            ),
          )}
        </ul>
      )}
      {form && !form.id && (
        <SourceForm
          key={`${form.kind}-${form.name}`}
          initial={form}
          secretsReady={d?.secretsReady ?? false}
          onDone={(created) => {
            setForm(null);
            if (created?.token) setFresh({ id: created.id, token: created.token });
          }}
        />
      )}
      {!form && (
        <div className="row">
          <button type="button" className="btn small" onClick={() => open(newForm('http'))}>
            + HTTP source
          </button>
          <button type="button" className="btn small" onClick={() => open(newForm('webhook'))} disabled={!d?.secretsReady}>
            + Webhook
          </button>
          <select
            className="input"
            value=""
            aria-label="From a template"
            onChange={(e) => {
              const t = d?.templates.find((x) => x.id === e.target.value);
              if (t) open(newForm('http', t));
            }}
          >
            <option value="">From a template…</option>
            {d?.templates.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
        </div>
      )}
    </div>
  );
}

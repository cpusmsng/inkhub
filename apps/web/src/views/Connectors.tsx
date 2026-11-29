import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Activity, CalendarDays, CloudSun, Database, RefreshCw, Webhook } from 'lucide-react';
import { useState, type FormEvent, type ReactNode } from 'react';
import { connectorsApi, type CatalogEntry, type ConnectorStatus, type GarminView } from '../api-connectors';
import { fmtDateTime } from '../format';
import { href } from '../router';
import { Button } from '../ui/Button';
import { Skeleton } from '../ui/Card';
import { askConfirm } from '../ui/imperative';
import { Dialog } from '../ui/Dialog';
import { Field } from '../ui/Field';
import { StatusPill, type Tone } from '../ui/Status';
import { useToast } from '../ui/Toast';

/**
 * Connectors (Data sources): catalog of services that supply data to the display, and the
 * Garmin Connect detail with sign-in (password + MFA, or pasted tokens).
 */

export const connectorTone = (s: ConnectorStatus): Tone => (s === 'ok' || s === 'info' ? 'live' : s === 'error' || s === 'reauth' ? 'danger' : s === 'pending' ? 'warn' : 'neutral');

const ICON: Record<string, ReactNode> = {
  garmin: <Activity size={20} strokeWidth={1.8} />,
  'google-calendar': <CalendarDays size={20} strokeWidth={1.8} />,
  weather: <CloudSun size={20} strokeWidth={1.8} />,
  hermes: <Webhook size={20} strokeWidth={1.8} />,
  custom: <Database size={20} strokeWidth={1.8} />,
};

const thousands = (n: number) => n.toLocaleString('en-GB');

// ── catalog ─────────────────────────────────────────────────────────────
export function ConnectorCatalog() {
  const q = useQuery({ queryKey: ['connectors'], queryFn: connectorsApi.catalog, refetchInterval: 30_000 });
  const [connect, setConnect] = useState(false);
  const list = q.data?.connectors ?? [];
  const cats = q.data?.categories ?? {};
  return (
    <div className="src-detail">
      <header>
        <h2>Connectors</h2>
        <p className="meta">Services the display takes data from. Connected connectors supply widgets and sources for {'{{ … }}'} bindings in the editor.</p>
      </header>
      {q.isLoading ? (
        <Skeleton h={120} />
      ) : (
        <div className="cn-grid">
          {list.map((c) => (
            <ConnectorCard key={c.id} c={c} category={cats[c.category] ?? c.category} onConnect={() => setConnect(true)} />
          ))}
        </div>
      )}
      {connect && <GarminConnectDialog onClose={() => setConnect(false)} />}
    </div>
  );
}

function ConnectorCard({ c, category, onConnect }: { c: CatalogEntry; category: string; onConnect: () => void }) {
  const tone = connectorTone(c.status);
  return (
    <article className="cn-card">
      <div className="cn-top">
        <span className="cn-ico" aria-hidden>
          {ICON[c.id] ?? <Database size={20} strokeWidth={1.8} />}
        </span>
        <div className="cn-title">
          <h4>{c.name}</h4>
          <span className="cn-cat">{category}</span>
        </div>
      </div>
      <p className="cn-desc">{c.description}</p>
      <ul className="cn-provides" aria-label="Provides">
        {c.provides.map((p) => (
          <li key={p}>{p}</li>
        ))}
      </ul>
      <div className="cn-foot">
        <StatusPill tone={tone}>{c.statusText}</StatusPill>
        {c.connectable && !c.installed ? (
          <Button size="sm" variant="primary" onClick={onConnect}>
            Connect
          </Button>
        ) : (
          <a className="ui-btn sm secondary" href={href('sources', c.section)}>
            {c.connectable ? 'Manage' : 'Open'}
          </a>
        )}
      </div>
    </article>
  );
}

// ── Garmin: connect ──────────────────────────────────────────────────
const TOKEN_SNIPPET = `pip install --upgrade garminconnect curl_cffi
python -c "from garminconnect import Garmin; import getpass; g = Garmin(input('E-mail: '), getpass.getpass('Password: '), prompt_mfa=lambda: input('Code: ')); g.login(); print(g.client.dumps())"`;

export function GarminConnectDialog({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [mode, setMode] = useState<'password' | 'tokens'>('password');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [mfa, setMfa] = useState<{ loginId: string; method: string } | null>(null);
  const [code, setCode] = useState('');
  const [json, setJson] = useState('');
  const [error, setError] = useState<string | null>(null);

  const done = (v: GarminView) => {
    void qc.invalidateQueries({ queryKey: ['connectors'] });
    qc.setQueryData(['garmin'], v);
    toast({ text: v.status === 'ok' ? `Garmin connected${v.account ? `: ${v.account}` : ''}` : 'Garmin connected, the sync reports an error', tone: v.status === 'ok' ? 'ok' : 'error' });
    onClose();
  };
  const fail = (e: Error) => setError(e.message);
  const login = useMutation({
    mutationFn: () => connectorsApi.garminLogin(email.trim(), password),
    onMutate: () => setError(null),
    onSuccess: (r) => {
      setPassword('');
      if (r.status === 'mfa') setMfa({ loginId: r.loginId, method: r.method });
      else done(r.connector);
    },
    onError: fail,
  });
  const verify = useMutation({ mutationFn: () => connectorsApi.garminMfa(mfa!.loginId, code.trim()), onMutate: () => setError(null), onSuccess: (r) => done(r.connector), onError: fail });
  const tokens = useMutation({ mutationFn: () => connectorsApi.garminTokens(json.trim()), onMutate: () => setError(null), onSuccess: (r) => done(r.connector), onError: fail });
  const busy = login.isPending || verify.isPending || tokens.isPending;

  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (busy) return;
    if (mode === 'tokens') return json.trim() && tokens.mutate();
    if (mfa) return code.trim() && verify.mutate();
    if (email.trim() && password) login.mutate();
  };

  const footer = (
    <>
      <Button variant="ghost" onClick={onClose}>
        Cancel
      </Button>
      <Button variant="primary" type="submit" form="garmin-connect" disabled={busy}>
        {busy ? (mode === 'password' && !mfa ? 'Signing in…' : 'Verifying…') : mode === 'tokens' ? 'Connect' : mfa ? 'Verify code' : 'Sign in'}
      </Button>
    </>
  );

  return (
    <Dialog title="Connect Garmin Connect" onClose={onClose} onSubmit={submit} footer={footer} size="md">
      <form id="garmin-connect" className="cn-form" onSubmit={submit}>
        {!mfa && (
          <div className="ui-seg" role="radiogroup" aria-label="Connection method">
            <button type="button" role="radio" aria-checked={mode === 'password'} onClick={() => (setMode('password'), setError(null))}>
              E-mail and password
            </button>
            <button type="button" role="radio" aria-checked={mode === 'tokens'} onClick={() => (setMode('tokens'), setError(null))}>
              Paste tokens
            </button>
          </div>
        )}
        {mode === 'password' && !mfa && (
          <>
            <p className="meta">The password is used only to sign in and is not stored. The server stores encrypted sign-in tokens that refresh on their own.</p>
            <Field label="Garmin account e-mail">{(id) => <input id={id} className="ui-input" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus />}</Field>
            <Field label="Password">{(id) => <input id={id} className="ui-input" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />}</Field>
            {login.isPending && <p className="meta">Garmin wants a few seconds of pause during sign-in, it can take up to half a minute.</p>}
          </>
        )}
        {mfa && (
          <>
            <p className="meta">Garmin sent a verification code {mfa.method === 'email' ? 'to your e-mail' : 'to the app'}. It is valid for a few minutes.</p>
            <Field label="Code (6 digits)">
              {(id) => <input id={id} className="ui-input mono" inputMode="numeric" autoComplete="one-time-code" maxLength={10} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} required autoFocus />}
            </Field>
          </>
        )}
        {mode === 'tokens' && (
          <>
            <p className="meta">If Garmin blocks sign-in from the server: sign in once on your computer (Python 3.10+) and paste the resulting JSON here.</p>
            <pre className="cn-snippet">{TOKEN_SNIPPET}</pre>
            <Field label="JSON with tokens" hint="Contains di_token and di_refresh_token. Treat it like a password.">
              {(id) => <textarea id={id} className="ui-input mono" rows={5} value={json} onChange={(e) => setJson(e.target.value)} placeholder='{"di_token": "…", "di_refresh_token": "…", "di_client_id": "…"}' />}
            </Field>
          </>
        )}
        {error && (
          <div className="src-err" role="alert">
            {error}
          </div>
        )}
      </form>
    </Dialog>
  );
}

// ── Garmin: detail ──────────────────────────────────────────────────────
const TYPE: Record<string, string> = {
  running: 'running',
  trail_running: 'trail running',
  treadmill_running: 'treadmill',
  cycling: 'cycling',
  road_biking: 'road cycling',
  mountain_biking: 'mountain biking',
  indoor_cycling: 'indoor cycling',
  walking: 'walking',
  hiking: 'hiking',
  lap_swimming: 'swimming',
  open_water_swimming: 'swimming',
  strength_training: 'strength training',
  yoga: 'yoga',
};

const minutes = (s: number | null) => {
  if (s === null) return null;
  const m = Math.round(s / 60);
  return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`;
};

export function GarminDetail() {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ['garmin'], queryFn: connectorsApi.garmin, refetchInterval: 60_000 });
  const [connect, setConnect] = useState(false);
  const [name, setName] = useState<string | null>(null);
  const refresh = (v?: GarminView) => {
    if (v) qc.setQueryData(['garmin'], v);
    void qc.invalidateQueries({ queryKey: ['connectors'] });
  };
  const sync = useMutation({ mutationFn: connectorsApi.garminSync, onSuccess: (v) => (refresh(v), toast({ text: v.status === 'ok' ? 'Synced' : v.lastError ?? 'Error', tone: v.status === 'ok' ? 'ok' : 'error' })) });
  const save = useMutation({
    mutationFn: (patch: Partial<GarminView['config']>) => connectorsApi.garminConfig(patch),
    onSuccess: (v) => (refresh(v), setName(null), toast({ text: 'Saved – takes effect at the next sync' })),
    onError: (e: Error) => toast({ text: e.message, tone: 'error' }),
  });
  const disconnect = async () => {
    const ok = await askConfirm({ title: 'Disconnect Garmin?', body: 'The server deletes the sign-in tokens and recent activities. Steps already in the Steps widget stay until midnight.', confirmLabel: 'Disconnect' });
    if (!ok) return;
    await connectorsApi.garminDisconnect();
    void qc.invalidateQueries({ queryKey: ['garmin'] });
    refresh();
    toast({ text: 'Garmin disconnected' });
  };

  const v = q.data;
  const header = (
    <header>
      <h2>Garmin Connect</h2>
      <p className="meta">Today's steps (yours and your kids' from Garmin Jr.) for the Steps widget, and recent activities for bindings. Syncs every 15 minutes.</p>
    </header>
  );
  if (q.isLoading || !v) return <div className="src-detail">{header}<Skeleton h={80} /></div>;
  if (v.status === 'disconnected') {
    return (
      <div className="src-detail">
        {header}
        <ul className="src-info">
          <li>Sign in with your Garmin account e-mail and password (plus a verification code). The password is not stored.</li>
          <li>The same account also supplies your kids' steps from Garmin Jr. (the family in the Garmin Jr. app).</li>
        </ul>
        <div>
          <Button variant="primary" onClick={() => setConnect(true)}>
            Connect Garmin
          </Button>
        </div>
        {connect && <GarminConnectDialog onClose={() => setConnect(false)} />}
      </div>
    );
  }
  const today = v.data && v.data.date === new Date().toLocaleDateString('en-CA');
  const acts = v.data?.activities ?? [];
  return (
    <div className="src-detail">
      {header}
      {v.status === 'reauth' && (
        <div className="src-err cn-errbar">
          <span>{v.lastError ?? 'Garmin rejected the sign-in.'} Steps and activities will not refresh until you sign in.</span>
          <Button size="sm" variant="primary" onClick={() => setConnect(true)}>
            Sign in again
          </Button>
        </div>
      )}
      {v.status === 'error' && v.lastError && (
        <div className="src-err cn-errbar">
          <span>{v.lastError}</span>
          <Button size="sm" onClick={() => sync.mutate()} disabled={sync.isPending}>
            Try now
          </Button>
        </div>
      )}
      <dl className="src-dl">
        <dt>Status</dt>
        <dd>
          <StatusPill tone={connectorTone(v.status)}>{v.statusText}</StatusPill>
        </dd>
        <dt>Account</dt>
        <dd>{v.account ?? '–'}</dd>
        <dt>Steps today</dt>
        <dd className="tnum">{today && v.data?.steps != null ? `${thousands(v.data.steps)}${v.data.goal ? ` of ${thousands(v.data.goal)}` : ''}` : '–'}</dd>
        <dt>Synced</dt>
        <dd>{v.lastSuccessAt ? fmtDateTime(v.lastSuccessAt) : '–'}</dd>
      </dl>
      <div className="src-inline">
        <Button icon={<RefreshCw size={16} strokeWidth={1.8} />} onClick={() => sync.mutate()} disabled={sync.isPending || v.status === 'reauth'}>
          {sync.isPending ? 'Syncing…' : 'Sync now'}
        </Button>
        <Button variant="ghost" onClick={() => void disconnect()}>
          Disconnect
        </Button>
      </div>

      <h3 className="src-h3">Steps widget</h3>
      <form className="src-inline" onSubmit={(e) => (e.preventDefault(), save.mutate({ personName: (name ?? v.config.personName).trim() }))}>
        <Field label="Name in the widget" className="grow">
          {(id) => <input id={id} className="ui-input" maxLength={20} value={name ?? v.config.personName} placeholder={v.personName ?? ''} onChange={(e) => setName(e.target.value)} />}
        </Field>
        <Button type="submit" disabled={save.isPending || name === null}>
          Save
        </Button>
      </form>
      <p className="meta cn-hint">Empty = first name from Garmin ({v.account?.split(' ')[0] ?? '–'}). The server ignores steps with the same name from Hermes (also without diacritics).</p>
      <label className="check">
        <input type="checkbox" checked={v.config.steps} onChange={(e) => save.mutate({ steps: e.target.checked })} /> Send my steps to the Steps widget
      </label>

      <KidsSection v={v} onSave={(patch) => save.mutate(patch)} saving={save.isPending} />

      <h3 className="src-h3">Recent activities</h3>
      {acts.length === 0 ? (
        <p className="meta">None yet.</p>
      ) : (
        <ul className="src-log cn-acts">
          {acts.slice(0, 6).map((a) => (
            <li key={a.id}>
              <span className="grow">
                <strong>{a.name}</strong>
                <span className="meta"> · {TYPE[a.type] ?? a.type.replace(/_/g, ' ')}</span>
              </span>
              <span className="meta tnum">
                {[a.distanceM ? `${(a.distanceM / 1000).toFixed(1)} km` : null, minutes(a.durationS), a.start ? fmtDateTime(a.start) : null].filter(Boolean).join(' · ')}
              </span>
            </li>
          ))}
        </ul>
      )}
      <p className="meta">
        In the editor (Data tab), add a <strong>Garmin</strong> source to the page, for example named <code>garmin</code>. Then write bindings like <code>{'{{ garmin.last.name }}'}</code>, <code>{'{{ garmin.last.distance_km }} km'}</code> or <code>{'{{ garmin.steps }}'}</code>.
      </p>
      {connect && <GarminConnectDialog onClose={() => setConnect(false)} />}
    </div>
  );
}

/** Kids from Garmin Jr.: steps today, custom names in the widget, on/off. */
function KidsSection({ v, onSave, saving }: { v: GarminView; onSave: (patch: Partial<GarminView['config']>) => void; saving: boolean }) {
  const [names, setNames] = useState<Record<string, string> | null>(null);
  const diag = useMutation({ mutationFn: connectorsApi.garminDiagnose });
  const kids = v.data?.kids ?? [];
  const current = names ?? v.config.kidNames;
  const today = v.data?.date === new Date().toLocaleDateString('en-CA');
  return (
    <>
      <h3 className="src-h3">Kids (Garmin Jr.)</h3>
      <label className="check">
        <input type="checkbox" checked={v.config.kids} onChange={(e) => onSave({ kids: e.target.checked })} /> Kids' steps to the Steps widget
      </label>
      {v.config.kids && v.data?.kidsError && <div className="src-err">{v.data.kidsError}</div>}
      {v.config.kids && v.data?.jr?.blockedUntil && Date.parse(v.data.jr.blockedUntil) > Date.now() && (
        <p className="meta">
          Garmin Jr. is temporarily blocking the server (Cloudflare protection). The server will not call it until {fmtDateTime(v.data.jr.blockedUntil)} so the block does not get longer. Steps of kids with a saved account still come through Garmin Connect.
        </p>
      )}
      {v.config.kids && (
        <div className="cn-diag">
          <Button size="sm" onClick={() => diag.mutate()} disabled={diag.isPending}>
            {diag.isPending ? 'Testing Garmin Jr.…' : 'Kids diagnostics'}
          </Button>
          {diag.error && <span className="src-err">{(diag.error as Error).message}</span>}
          {diag.data && (
            <ol className="cn-diag-list" aria-label="Garmin Jr. diagnostics result">
              {diag.data.steps.map((x, i) => (
                <li key={i} className={x.ok ? 'ok' : 'bad'}>
                  <strong>{x.ok ? '✓' : '✗'} {x.step}</strong>
                  <span className="meta">{x.detail}</span>
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
      {v.config.kids &&
        (kids.length === 0 ? (
          <p className="meta">{v.data ? 'No family with kids found in Garmin Jr.' : 'They load during the sync.'}</p>
        ) : (
          <form
            className="cn-kids"
            onSubmit={(e) => {
              e.preventDefault();
              onSave({ kidNames: Object.fromEntries(Object.entries(current).filter(([, n]) => n.trim())) });
              setNames(null);
            }}
          >
            <ul className="src-log">
              {kids.map((k) => (
                <li key={k.id}>
                  <label className="grow cn-kid">
                    <span className="sr-only">Name in the widget for {k.name}</span>
                    <input className="ui-input" maxLength={20} value={current[k.id] ?? ''} placeholder={k.name} onChange={(e) => setNames({ ...current, [k.id]: e.target.value })} />
                  </label>
                  <span className="meta tnum">{today && k.steps !== null ? `${thousands(k.steps)}${k.goal ? ` of ${thousands(k.goal)}` : ''}` : 'steps unavailable'}</span>
                </li>
              ))}
            </ul>
            <div>
              <Button type="submit" size="sm" disabled={saving || names === null}>
                Save names
              </Button>
            </div>
          </form>
        ))}
    </>
  );
}

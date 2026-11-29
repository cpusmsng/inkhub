import type { PaletteColor } from '@inkhub/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api, type CalendarSourceView } from '../api';
import { ColorPick } from '../editor/Inspector';
import { fmtDateTime } from '../format';
import { askConfirm } from '../ui/imperative';

/**
 * Calendars: ICS sources (secret address) and Google accounts, color and on/off for
 * each calendar. After returning from Google the hash is `#calendar/google-ok/<id>` or
 * `#calendar/google-error/<message>` – App redirects it here.
 */

/**
 * The hash must be read when the module loads: App rewrites it right after the first render
 * and the settings show only after the user loads – the message would be lost.
 */
let pendingGoogleResult: { ok: boolean; text: string } | null = (() => {
  const m = /^#calendar\/(google-ok|google-error)\/?(.*)$/.exec(window.location.hash);
  if (!m) return null;
  let detail = m[2] ?? '';
  try {
    detail = decodeURIComponent(detail);
  } catch {
    /* keep the raw text */
  }
  return m[1] === 'google-ok' ? { ok: true, text: 'Google account connected.' } : { ok: false, text: `Google: ${detail || 'connection failed'}` };
})();

/** Show the Google return result only once (not every time the settings open). */
function readGoogleResult(): { ok: boolean; text: string } | null {
  const r = pendingGoogleResult;
  pendingGoogleResult = null;
  return r;
}

function SourceCard({ s }: { s: CalendarSourceView }) {
  const qc = useQueryClient();
  const done = () => {
    void qc.invalidateQueries({ queryKey: ['calendar-sources'] });
    void qc.invalidateQueries({ queryKey: ['calendars'] });
  };
  const patch = useMutation({ mutationFn: (p: Parameters<typeof api.updateCalendarSource>[1]) => api.updateCalendarSource(s.id, p), onSuccess: done });
  const sync = useMutation({ mutationFn: () => api.syncCalendarSource(s.id), onSuccess: done });
  const del = useMutation({ mutationFn: () => api.deleteCalendarSource(s.id), onSuccess: done });
  const pill = s.status === 'ok' ? 'ok' : s.status === 'pending' ? 'muted' : 'warn';
  return (
    <li className="cal-source stack-sm">
      <div className="row">
        <span className="grow">
          <strong>{s.name}</strong>{' '}
          <span className="small muted">
            {s.kind === 'google' ? `Google${s.account ? ` · ${s.account}` : ''}` : `ICS · ${s.urlHint ?? ''}`}
          </span>
        </span>
        <span className={`pill ${pill}`}>{s.statusText}</span>
      </div>
      {s.lastError && s.status !== 'ok' && <p className="err small">{s.lastError}</p>}
      <p className="small muted">Last synced: {s.lastSuccessAt ? fmtDateTime(s.lastSuccessAt) : '–'}</p>
      {s.calendars.length > 0 && (
        <ul className="list">
          {s.calendars.map((c) => (
            <li key={c.calendarId} className="list-row small cal-row">
              <label className="check">
                <input type="checkbox" checked={c.enabled} onChange={(e) => patch.mutate({ calendars: [{ calendarId: c.calendarId, enabled: e.target.checked }] })} />
              </label>
              <input
                className="input grow"
                defaultValue={c.name}
                maxLength={40}
                aria-label="Name on the display"
                onBlur={(e) => {
                  const v = e.target.value.trim();
                  if (v && v !== c.name) patch.mutate({ calendars: [{ calendarId: c.calendarId, name: v }] });
                }}
              />
              <ColorPick value={c.color as PaletteColor} onChange={(col) => col && patch.mutate({ calendars: [{ calendarId: c.calendarId, color: col }] })} />
            </li>
          ))}
        </ul>
      )}
      <div className="row">
        <button type="button" className="btn small" onClick={() => sync.mutate()} disabled={sync.isPending}>
          {sync.isPending ? 'Syncing…' : 'Test'}
        </button>
        {s.kind === 'google' && s.status === 'reauth' && (
          <a className="btn small primary" href={`/api/connectors/google/start?source=${encodeURIComponent(s.id)}`}>
            Reconnect
          </a>
        )}
        <span className="grow" />
        <button type="button" className="btn small danger" onClick={() => void askConfirm({ title: `Remove calendar "${s.name}"?`, body: 'Pages stop showing its events. You can connect it again.', confirmLabel: 'Remove' }).then((ok) => ok && del.mutate())} disabled={del.isPending}>
          Remove
        </button>
      </div>
      {sync.data && (
        <p className={`small ${sync.data.result.ok ? 'ok' : 'err'}`}>{sync.data.result.ok ? `OK, events: ${sync.data.result.events ?? 0}` : `Error: ${sync.data.result.error ?? ''}`}</p>
      )}
      {(patch.error || sync.error || del.error) && <p className="err small">{String((patch.error ?? sync.error ?? del.error)?.message)}</p>}
    </li>
  );
}

export function CalendarSettings() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['calendar-sources'], queryFn: api.calendarSources, refetchInterval: 30_000 });
  const [google] = useState(readGoogleResult);
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const add = useMutation({
    mutationFn: () => api.addIcs({ name: name.trim(), url: url.trim() }),
    onSuccess: () => {
      setName('');
      setUrl('');
      void qc.invalidateQueries({ queryKey: ['calendar-sources'] });
      void qc.invalidateQueries({ queryKey: ['calendars'] });
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (name.trim() && url.trim()) add.mutate();
  };
  const d = q.data;
  return (
    <div className="card pad stack-sm" id="calendar">
      <h2>Calendars</h2>
      {google && <p className={google.ok ? 'ok' : 'err'}>{google.text}</p>}
      {d && !d.secretsReady && <p className="err small">SECRETS_KEY is not in the server's .env – calendars cannot be added (secret addresses and tokens are stored encrypted).</p>}
      {(d?.sources.length ?? 0) > 0 && (
        <ul className="list stack-sm">
          {d!.sources.map((s) => (
            <SourceCard key={s.id} s={s} />
          ))}
        </ul>
      )}
      <form className="stack-sm" onSubmit={submit}>
        <p className="small muted">
          ICS: the secret address in iCal format (Google Calendar → Calendar settings → "Secret address in iCal format", iCloud, Outlook). Google refreshes it with a delay
          of a few hours.
        </p>
        <div className="row">
          <input className="input" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} placeholder="Name (e.g. Family)" aria-label="Calendar name" />
          <input className="input grow" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://… or webcal://…" aria-label="ICS address" />
          <button className="btn" disabled={add.isPending || !d?.secretsReady}>
            {add.isPending ? 'Adding…' : 'Add ICS'}
          </button>
        </div>
        {add.error && <p className="err small">{add.error.message}</p>}
        {add.data && !add.data.sync.ok && <p className="err small">Added, but the sync failed: {add.data.sync.error}</p>}
      </form>
      <div className="row">
        {d?.googleReady ? (
          <a className="btn primary" href="/api/connectors/google/start">
            Connect a Google account
          </a>
        ) : (
          <p className="small muted">Google account: GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET are missing in the server's .env (see docs/GOOGLE-CALENDAR.md).</p>
        )}
      </div>
    </div>
  );
}

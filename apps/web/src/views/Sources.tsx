import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Activity, ArrowLeft, CalendarDays, CloudSun, Database, LayoutGrid, MessageSquareText, PiggyBank, Plus, Webhook } from 'lucide-react';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { api } from '../api';
import { useAppState } from '../app-state';
import { fmtDateTime } from '../format';
import { href, navigate, useRoute } from '../router';
import { Button } from '../ui/Button';
import { EmptyState, Skeleton } from '../ui/Card';
import { MenuButton } from '../ui/Menu';
import { StatusPill, type Tone } from '../ui/Status';
import { useToast } from '../ui/Toast';
import { useIsMobile } from '../ui/useMedia';
import { connectorsApi } from '../api-connectors';
import { CalendarSettings } from './CalendarSettings';
import { ConnectorCatalog, connectorTone, GarminConnectDialog, GarminDetail } from './Connectors';
import { Savings } from './Savings';
import { euro, savingsApi } from '../api-savings';
import { SourcesSettings } from './SourcesSettings';
import { WarningsCountrySetting } from './GeneralSettings';

/**
 * Data sources (REDESIGN 4.9): grouped list on the left, detail on the right (`#/sources/<section>`).
 * Sections: connectors (catalog), garmin, savings (also for non-admins), calendars, weather, custom, hermes, quick.
 */
type Section = 'connectors' | 'garmin' | 'savings' | 'calendars' | 'weather' | 'custom' | 'hermes' | 'quick';
const SECTIONS: Section[] = ['connectors', 'garmin', 'savings', 'calendars', 'weather', 'custom', 'hermes', 'quick'];

const toneOf = (s: string): Tone => (s === 'ok' ? 'live' : s === 'error' || s === 'reauth' ? 'danger' : s === 'pending' ? 'warn' : 'neutral');

function Row(props: { id: Section; icon: ReactNode; name: string; text: string; tone: Tone; current: boolean }) {
  return (
    <a href={href('sources', props.id)} className="src-row" aria-current={props.current ? 'page' : undefined}>
      <span className="ico" aria-hidden>
        {props.icon}
      </span>
      <span className="txt">
        <span className="nm">{props.name}</span>
        <span className="meta">{props.text}</span>
      </span>
      <span className={`ui-dot ${props.tone === 'neutral' ? '' : props.tone}`} aria-hidden />
      <span className="sr-only">{props.tone === 'danger' ? 'error' : props.tone === 'live' ? 'OK' : ''}</span>
    </a>
  );
}

// ── Hermes (webhooks) ──────────────────────────────────────────────────
function Hermes() {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ['settings'], queryFn: api.settings, refetchInterval: 15_000 });
  const [url, setUrl] = useState('');
  useEffect(() => {
    if (q.data) setUrl(q.data.webhookUrl ?? '');
  }, [q.data?.webhookUrl]);
  const save = useMutation({
    mutationFn: () => api.saveSettings(url.trim()),
    onSuccess: () => (void qc.invalidateQueries({ queryKey: ['settings'] }), toast({ text: 'Webhook address saved' })),
    onError: (e: Error) => toast({ text: e.message, tone: 'error' }),
  });
  const test = useMutation({
    mutationFn: api.testWebhook,
    onSuccess: (r) => toast({ text: r.ok ? `Delivered (HTTP ${r.status})` : `Failed: ${r.error}`, tone: r.ok ? 'ok' : 'error' }),
  });
  const submit = (e: FormEvent) => (e.preventDefault(), save.mutate());
  return (
    <div className="src-detail">
      <header>
        <h2>Hermes (webhooks)</h2>
        <p className="meta">Events eink.ack (board marked as done), device.battery_low, device.battery_warning, device.offline, device.online and eink.button (custom button).</p>
      </header>
      {q.data && !q.data.webhookSigned && <div className="src-err">WEBHOOK_SECRET is not in the server's .env – webhooks will not be signed and Hermes will reject them.</div>}
      <form className="src-inline" onSubmit={submit}>
        <label className="ui-field grow">
          <span className="ui-label">Webhook address</span>
          <input className="ui-input" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…/webhooks/eink" />
        </label>
        <Button type="submit" disabled={save.isPending}>
          Save
        </Button>
        <Button onClick={() => test.mutate()} disabled={test.isPending || !q.data?.webhookUrl}>
          Test
        </Button>
      </form>
      <h3 className="src-h3">Recent deliveries</h3>
      {(q.data?.webhooks.length ?? 0) === 0 ? (
        <p className="meta">Nothing sent yet.</p>
      ) : (
        <ul className="src-log">
          {q.data!.webhooks.map((w) => (
            <li key={w.id}>
              <span className="mono">{w.event}</span>
              <span className="meta grow">{fmtDateTime(w.createdAt)}</span>
              <StatusPill tone={w.deliveredAt ? 'live' : w.failedAt ? 'danger' : 'warn'}>{w.deliveredAt ? 'delivered' : w.failedAt ? `failed${w.lastError ? `: ${w.lastError}` : ''}` : `retrying (${w.attempts}×)`}</StatusPill>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ── quick messages ──────────────────────────────────────────────────────
function QuickMessages() {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ['quick'], queryFn: api.quickMessages });
  const [text, setText] = useState('');
  const [hidden, setHidden] = useState<Set<number>>(new Set());
  const done = () => void qc.invalidateQueries({ queryKey: ['quick'] });
  const add = useMutation({ mutationFn: api.addQuickMessage, onSuccess: () => (setText(''), done()), onError: (e: Error) => toast({ text: e.message, tone: 'error' }) });
  const remove = (id: number, t: string) => {
    setHidden((s) => new Set([...s, id]));
    toast({
      text: `"${t}" deleted`,
      action: { label: 'Undo', run: () => setHidden((s) => new Set([...s].filter((x) => x !== id))) },
      onTimeout: () => void api.deleteQuickMessage(id).finally(() => (done(), setHidden((s) => new Set([...s].filter((x) => x !== id))))),
    });
  };
  const list = (q.data ?? []).filter((m) => !hidden.has(m.id));
  return (
    <div className="src-detail">
      <header>
        <h2>Quick messages</h2>
        <p className="meta">Chips in the Send dialog and on Home – one click puts them on the board.</p>
      </header>
      <form className="src-inline" onSubmit={(e) => (e.preventDefault(), text.trim() && add.mutate(text.trim()))}>
        <label className="ui-field grow">
          <span className="ui-label">New phrase</span>
          <input className="ui-input" value={text} maxLength={200} onChange={(e) => setText(e.target.value)} placeholder="Dinner is ready" />
        </label>
        <Button type="submit" icon={<Plus size={16} strokeWidth={1.8} />} disabled={!text.trim() || add.isPending}>
          Add
        </Button>
      </form>
      {list.length === 0 ? (
        <p className="meta">None yet.</p>
      ) : (
        <ul className="src-log">
          {list.map((m) => (
            <li key={m.id}>
              <span className="grow">{m.text}</span>
              <Button size="sm" variant="ghost" onClick={() => remove(m.id, m.text)}>
                Delete
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Weather() {
  return (
    <div className="src-detail">
      <header>
        <h2>Weather and warnings</h2>
        <p className="meta">Nothing to connect.</p>
      </header>
      <ul className="src-info">
        <li>Weather comes from Open-Meteo without a key. You pick the location right in the Weather widget in the editor.</li>
        <li>Weather warnings (MeteoAlarm, Europe only) are picked by region in the Warnings widget once a country is set below.</li>
        <li>Add your own data (a sensor temperature, JSON from another system) as a custom source.</li>
      </ul>
      <WarningsCountrySetting />
    </div>
  );
}

export function Sources() {
  const { isAdmin } = useAppState();
  const route = useRoute();
  const mobile = useIsMobile();
  const cal = useQuery({ queryKey: ['calendar-sources'], queryFn: api.calendarSources, enabled: isAdmin });
  const custom = useQuery({ queryKey: ['custom-sources'], queryFn: api.customSources, enabled: isAdmin });
  const settings = useQuery({ queryKey: ['settings'], queryFn: api.settings, enabled: isAdmin });
  const quick = useQuery({ queryKey: ['quick'], queryFn: api.quickMessages });
  const garmin = useQuery({ queryKey: ['garmin'], queryFn: connectorsApi.garmin, enabled: isAdmin, refetchInterval: 60_000 });
  const [garminConnect, setGarminConnect] = useState(false);
  const savings = useQuery({ queryKey: ['savings'], queryFn: savingsApi.overview });
  // both parents record savings – a non-admin sees only this section
  if (!isAdmin && route.id === 'savings') {
    return (
      <>
        <header className="page-head">
          <h1>Savings</h1>
        </header>
        <div className="ui-card src-pane">
          <Savings />
        </div>
      </>
    );
  }
  if (!isAdmin) return <EmptyState title="Data sources are managed by an admin" />;
  const routeId = route.id ?? '';
  const id = (SECTIONS as string[]).includes(routeId) ? (routeId as Section) : null;
  const sel: Section = id ?? 'connectors';

  const calSources = cal.data?.sources ?? [];
  const calErr = calSources.find((s) => s.status === 'error' || s.status === 'reauth');
  const customs = custom.data?.sources ?? [];
  const customErr = customs.filter((s) => s.status === 'error');
  const lastHook = settings.data?.webhooks[0];
  const calCount = calSources.reduce((n, s) => n + s.calendars.filter((c) => c.enabled).length, 0);

  const list = (
    <nav className="src-list" aria-label="Data sources">
      <div className="src-group">Connectors</div>
      <Row id="connectors" icon={<LayoutGrid size={18} strokeWidth={1.8} />} name="Connector catalog" text="Garmin, calendar, weather…" tone="neutral" current={sel === 'connectors'} />
      <Row
        id="garmin"
        icon={<Activity size={18} strokeWidth={1.8} />}
        name="Garmin Connect"
        text={!garmin.data || garmin.data.status === 'disconnected' ? 'not connected' : garmin.data.status === 'error' && garmin.data.lastError ? garmin.data.lastError : garmin.data.statusText}
        tone={garmin.data ? connectorTone(garmin.data.status) : 'neutral'}
        current={sel === 'garmin'}
      />
      <Row
        id="savings"
        icon={<PiggyBank size={18} strokeWidth={1.8} />}
        name="Kids' savings"
        text={savings.data?.kids.length ? savings.data.kids.map((k) => `${k.name} ${euro(k.balanceCents)}`).join(' · ') : 'no kids yet'}
        tone={savings.data?.kids.length ? 'live' : 'neutral'}
        current={sel === 'savings'}
      />
      <div className="src-group">Calendars</div>
      <Row
        id="calendars"
        icon={<CalendarDays size={18} strokeWidth={1.8} />}
        name={calSources.length ? `${calSources.length === 1 ? '1 account' : `${calSources.length} accounts`} · ${calCount === 1 ? '1 calendar' : `${calCount} calendars`}` : 'Google or ICS'}
        text={calErr ? calErr.statusText : calSources.length ? 'syncing' : 'nothing connected yet'}
        tone={calErr ? 'danger' : calSources.length ? 'live' : 'neutral'}
        current={sel === 'calendars'}
      />
      <div className="src-group">Weather and warnings</div>
      <Row id="weather" icon={<CloudSun size={18} strokeWidth={1.8} />} name="Open-Meteo and warnings" text="no setup needed" tone="live" current={sel === 'weather'} />
      <div className="src-group">Custom sources</div>
      <Row
        id="custom"
        icon={<Database size={18} strokeWidth={1.8} />}
        name={customs.length ? `${customs.length} ${customs.length === 1 ? 'source' : 'sources'}` : 'HTTP / JSON / XML, webhook'}
        text={customErr.length ? `${customErr[0]!.name}: ${customErr[0]!.statusText}` : customs.length ? 'all OK' : 'none'}
        tone={customErr.length ? 'danger' : customs.length ? 'live' : 'neutral'}
        current={sel === 'custom'}
      />
      <div className="src-group">Integrations</div>
      <Row
        id="hermes"
        icon={<Webhook size={18} strokeWidth={1.8} />}
        name="Hermes"
        text={!settings.data?.webhookUrl ? 'address not set' : lastHook ? (lastHook.deliveredAt ? `last delivered ${fmtDateTime(lastHook.deliveredAt)}` : lastHook.failedAt ? 'last one failed' : 'delivering') : 'set'}
        tone={!settings.data?.webhookUrl ? 'neutral' : lastHook?.failedAt && !lastHook.deliveredAt ? 'danger' : 'live'}
        current={sel === 'hermes'}
      />
      <Row id="quick" icon={<MessageSquareText size={18} strokeWidth={1.8} />} name="Quick messages" text={`${quick.data?.length ?? 0} ${quick.data?.length === 1 ? 'phrase' : 'phrases'}`} tone="neutral" current={sel === 'quick'} />
    </nav>
  );

  const detail =
    sel === 'connectors' ? (
      <ConnectorCatalog />
    ) : sel === 'garmin' ? (
      <GarminDetail />
    ) : sel === 'savings' ? (
      <Savings />
    ) : sel === 'calendars' ? (
      <div className="src-detail legacy">
        <CalendarSettings />
      </div>
    ) : sel === 'custom' ? (
      <div className="src-detail legacy">
        <SourcesSettings />
      </div>
    ) : sel === 'hermes' ? (
      <Hermes />
    ) : sel === 'quick' ? (
      <QuickMessages />
    ) : (
      <Weather />
    );

  return (
    <>
      <header className="page-head">
        <h1>Data sources</h1>
        <div className="actions">
          <MenuButton
            label="Add source"
            icon={<Plus size={16} strokeWidth={1.8} />}
            variant="secondary"
            align="right"
            items={[
              { label: 'Garmin Connect', icon: <Activity size={16} strokeWidth={1.8} />, onSelect: () => setGarminConnect(true) },
              { label: 'Google Calendar', icon: <CalendarDays size={16} strokeWidth={1.8} />, onSelect: () => (window.location.href = '/api/connectors/google/start') },
              { label: 'ICS calendar (link)', icon: <CalendarDays size={16} strokeWidth={1.8} />, onSelect: () => navigate(href('sources', 'calendars')) },
              { label: 'HTTP / JSON / XML', icon: <Database size={16} strokeWidth={1.8} />, onSelect: () => navigate(href('sources', 'custom')) },
              { label: 'Webhook', icon: <Webhook size={16} strokeWidth={1.8} />, onSelect: () => navigate(href('sources', 'custom')) },
              { label: 'From a template', icon: <Database size={16} strokeWidth={1.8} />, onSelect: () => navigate(href('sources', 'custom')) },
            ]}
          />
        </div>
      </header>
      {garminConnect && <GarminConnectDialog onClose={() => setGarminConnect(false)} />}
      {mobile ? (
        id ? (
          <>
            <a href={href('sources')} className="src-back">
              <ArrowLeft size={16} strokeWidth={1.8} />
              Data sources
            </a>
            <div className="ui-card src-pane">{detail}</div>
          </>
        ) : (
          <div className="ui-card src-pane">{list}</div>
        )
      ) : (
        <div className="src-cols">
          <div className="ui-card src-pane list">{list}</div>
          <div className="ui-card src-pane">{detail}</div>
        </div>
      )}
    </>
  );
}

import { ACTION_LABELS, BUTTON_KEYS, BUTTON_LABELS, DEFAULT_BUTTON_MAP, JINGLE_IDS, JINGLES, PRESS_LABELS, PRESS_TYPES, type ButtonAction, type ButtonBinding, type ButtonMap, type ButtonOverrides, type JingleId } from '@inkhub/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { BellRing, Check, ChevronDown, Mic, MonitorUp, Pencil, Play, Plus } from 'lucide-react';
import { useEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent } from 'react';
import { api, type DeviceInfo } from '../api';
import { apiF5, type DeviceF5, type DevicePatchF5 } from '../api-f5';
import { useAppState } from '../app-state';
import { BatteryHealth } from '../components/BatteryHealth';
import { playJingle } from '../components/SoundPicker';
import { href } from '../router';
import { Button, IconButton } from '../ui/Button';
import { EmptyState, Skeleton } from '../ui/Card';
import { Segmented, Switch } from '../ui/Choice';
import { useCommands } from '../ui/commands';
import { Dialog } from '../ui/Dialog';
import { DeviceFrame } from '../ui/DeviceFrame';
import { Menu, type MenuItem } from '../ui/Menu';
import { StatusPill } from '../ui/Status';
import { useToast } from '../ui/Toast';
import { DeviceStatusText, deviceStatus } from './Home';
import { Firmware } from './Firmware';

type Key = (typeof BUTTON_KEYS)[number];
type Press = (typeof PRESS_TYPES)[number];
const KEYS: Key[] = ['KEY2', 'KEY1', 'KEY0']; // left to right on the top edge
const KEY_NAME: Record<Key, string> = { KEY2: 'Left', KEY1: 'Middle', KEY0: 'Green' };
const ACTIONS = (Object.keys(ACTION_LABELS) as ButtonAction[]).filter((a) => a !== 'page');

/** Only the differences from the defaults (that is what the server stores). */
export function overridesOf(map: ButtonMap): ButtonOverrides {
  const out: ButtonOverrides = {};
  for (const k of BUTTON_KEYS)
    for (const p of PRESS_TYPES) {
      const b = map[k][p];
      if (JSON.stringify(b) !== JSON.stringify(DEFAULT_BUTTON_MAP[k][p])) out[`${k}.${p}`] = b;
    }
  return out;
}

function usePatch(d: DeviceInfo) {
  const qc = useQueryClient();
  const toast = useToast();
  return (patch: DevicePatchF5 & Parameters<typeof api.updateDevice>[1], ok?: string) =>
    apiF5
      .updateDevice(d.id, patch)
      .then(() => {
        void qc.invalidateQueries({ queryKey: ['devices'] });
        void qc.invalidateQueries({ queryKey: ['upcoming'] });
        if (ok) toast({ text: ok });
      })
      .catch((e: Error) => toast({ text: `Not saved: ${e.message}`, tone: 'error' }));
}

// ── pairing (States item 2) ────────────────────────────────────────────
export function PairDialog({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [digits, setDigits] = useState(['', '', '', '', '', '']);
  const [name, setName] = useState('Kitchen');
  const refs = useRef<(HTMLInputElement | null)[]>([]);
  const pair = useMutation({
    mutationFn: (code: string) => api.approvePairing(code, name.trim() || 'inkhub'),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['devices'] });
      toast({ text: 'Confirmed – the display picks up its login within a few seconds' });
      onClose();
    },
  });
  const set = (i: number, v: string) => {
    const chars = v.replace(/\D/g, '').split('');
    if (!chars.length) return setDigits(digits.map((x, j) => (j === i ? '' : x)));
    const next = [...digits];
    chars.forEach((c, j) => i + j < 6 && (next[i + j] = c));
    setDigits(next);
    refs.current[Math.min(5, i + chars.length)]?.focus();
    if (next.every(Boolean)) pair.mutate(next.join(''));
  };
  const onKey = (i: number, e: KeyboardEvent) => e.key === 'Backspace' && !digits[i] && i > 0 && refs.current[i - 1]?.focus();
  const onPaste = (e: ClipboardEvent) => {
    e.preventDefault();
    set(0, e.clipboardData.getData('text'));
  };
  return (
    <Dialog
      title="Add your display"
      size="narrow"
      onClose={onClose}
      onSubmit={() => digits.every(Boolean) && pair.mutate(digits.join(''))}
      footer={
        <>
          <span className="say">It pairs on its own after the 6th digit.</span>
          <Button variant="primary" disabled={!digits.every(Boolean) || pair.isPending} onClick={() => pair.mutate(digits.join(''))}>
            Pair
          </Button>
        </>
      }
    >
      <div className="dv-pair">
        <p className="meta" style={{ fontSize: 14 }}>
          Turn it on with Wi-Fi. Until it's paired, it shows a 6-digit code – enter it here.
        </p>
        <div className="dv-code" role="group" aria-label="Code from the display" onPaste={onPaste}>
          {digits.map((x, i) => (
            <input
              key={i}
              ref={(el) => {
                refs.current[i] = el;
              }}
              data-autofocus={i === 0 ? true : undefined}
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              value={x}
              aria-label={`Digit ${i + 1}`}
              onChange={(e) => set(i, e.target.value)}
              onKeyDown={(e) => onKey(i, e)}
            />
          ))}
        </div>
        <label className="ui-field">
          <span className="ui-label">Where it hangs</span>
          <input className="ui-input" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
        </label>
        {pair.isPending && <p className="meta">Checking the code…</p>}
        {pair.isError && <p className="cmp-err" role="alert">{(pair.error as Error).message}</p>}
      </div>
    </Dialog>
  );
}

// ── buttons ───────────────────────────────────────────────────────────
function ButtonCell(props: { k: Key; p: Press; b: ButtonBinding; changed: boolean; pages: { id: string; name: string }[]; onChange: (b: ButtonBinding) => void }) {
  const [open, setOpen] = useState(false);
  const { b } = props;
  const pageName = b.action === 'page' ? props.pages.find((x) => x.id === b.pageId)?.name ?? b.pageId : null;
  const items: MenuItem[] = [
    ...ACTIONS.filter((a) => a !== 'voice' || props.p === 'long').map((a) => ({ label: ACTION_LABELS[a], checked: b.action === a, onSelect: () => props.onChange(a === 'webhook' ? { action: a, tag: b.tag ?? '' } : { action: a }) })),
    { kind: 'sep' as const },
    { kind: 'caption' as const, label: 'Show page' },
    ...props.pages.map((pg) => ({ label: pg.name, checked: b.action === 'page' && b.pageId === pg.id, onSelect: () => props.onChange({ action: 'page', pageId: pg.id }) })),
  ];
  const label = b.action === 'none' ? 'Nothing' : b.action === 'page' ? pageName : ACTION_LABELS[b.action];
  return (
    <div className="ui-pop-anchor dv-cell-wrap">
      <button type="button" className={`dv-cell${b.action === 'none' ? ' none' : ''}`} aria-haspopup="menu" aria-expanded={open} aria-label={`${KEY_NAME[props.k]} ${PRESS_LABELS[props.p]}: ${label}`} onClick={() => setOpen((o) => !o)}>
        {b.action === 'page' && props.pages.some((x) => x.id === b.pageId) && <DeviceFrame size="thumb" alt="" src={`/api/pages/${b.pageId}/preview.png?palette=perceived`} style={{ width: 34, flex: 'none' }} />}
        {b.action === 'voice' && <Mic size={14} strokeWidth={1.8} aria-hidden />}
        {b.action === 'ack' && <Check size={14} strokeWidth={2} aria-hidden />}
        <span className="lbl">{label}</span>
        {props.changed && <span className="ui-dot info" title="Changed from the default" />}
        <ChevronDown size={14} strokeWidth={1.8} aria-hidden className="chev" />
      </button>
      {open && <Menu items={items} onClose={() => setOpen(false)} label="Button action" />}
      {b.action === 'webhook' && (
        <input className="ui-input dv-tag" value={b.tag ?? ''} maxLength={40} placeholder="tag, e.g. light" aria-label="Webhook tag" onChange={(e) => props.onChange({ action: 'webhook', tag: e.target.value.replace(/[^\w.-]/g, '') })} />
      )}
    </div>
  );
}

function ButtonsSection({ d, editable }: { d: DeviceF5; editable: boolean }) {
  const toast = useToast();
  const patch = usePatch(d);
  const pagesQ = useQuery({ queryKey: ['pages'], queryFn: api.pages });
  const pages = (pagesQ.data ?? []).filter((p) => p.published);
  const [map, setMap] = useState<ButtonMap>(d.buttons);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!timer.current) setMap(d.buttons);
  }, [JSON.stringify(d.buttons)]);
  const commit = (next: ButtonMap) => {
    setMap(next);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      void patch({ buttons: overridesOf(next) });
    }, 600);
  };
  const isDefault = JSON.stringify(map) === JSON.stringify(DEFAULT_BUTTON_MAP);
  return (
    <section id="buttons" className="ui-card dv-sec" aria-label="Buttons">
      <div className="dv-sec-head">
        <div>
          <h2>Buttons</h2>
          <div className="meta">what a press on the display does · saves automatically</div>
        </div>
        {editable && (
          <Button
            size="sm"
            variant="ghost"
            disabled={isDefault}
            onClick={() => {
              const before = map;
              commit(DEFAULT_BUTTON_MAP);
              toast({ text: 'Buttons reset to defaults', action: { label: 'Undo', run: () => commit(before) } });
            }}
          >
            Reset to defaults
          </Button>
        )}
      </div>
      <div className="dv-edge" aria-hidden>
        {KEYS.map((k) => (
          <span key={k} className={`btn ${k === 'KEY0' ? 'green' : ''}`}>
            <span className="cap" />
            {KEY_NAME[k]}
          </span>
        ))}
      </div>
      <div role="table" aria-label="Button mapping" className="dv-grid">
        <span role="columnheader" />
        {PRESS_TYPES.map((p) => (
          <span key={p} role="columnheader" className="head">
            {PRESS_LABELS[p]}
          </span>
        ))}
        {KEYS.map((k) => (
          <div key={k} role="row" style={{ display: 'contents' }}>
            <span role="rowheader" className="key">
              {KEY_NAME[k]}
              <span className="meta">{BUTTON_LABELS[k]}</span>
            </span>
            {PRESS_TYPES.map((p) =>
              editable ? (
                <ButtonCell key={p} k={k} p={p} b={map[k][p]} changed={JSON.stringify(map[k][p]) !== JSON.stringify(DEFAULT_BUTTON_MAP[k][p])} pages={pages} onChange={(b) => commit({ ...map, [k]: { ...map[k], [p]: b } })} />
              ) : (
                <span key={p} role="cell" className="dv-cell none">
                  {map[k][p].action === 'page' ? pages.find((x) => x.id === map[k][p].pageId)?.name : ACTION_LABELS[map[k][p].action]}
                </span>
              ),
            )}
          </div>
        ))}
      </div>
      <p className="meta">
        "Show page" outside the playlist shows it for an hour. A custom webhook sends the <code>eink.button</code> event with the tag (Data sources → Hermes). Voice note: after the beep, speak while you hold the button.
      </p>
    </section>
  );
}

// ── power, sound, firmware ───────────────────────────────────────────
const POWER: { value: DeviceInfo['powerMode']; label: string; hint: string; tag?: string }[] = [
  { value: 'auto', label: 'Automatic', hint: 'Instant on USB; on battery it wakes up on the interval.', tag: 'recommended' },
  { value: 'always_online', label: 'Always online', hint: 'Fastest changes; the battery lasts days.' },
  { value: 'battery', label: 'Save battery', hint: 'Sleeps on USB too; changes only on wake-up.' },
];
const INTERVALS = [600, 1200, 1800, 3600, 7200];

function PowerSection({ d, editable }: { d: DeviceF5; editable: boolean }) {
  const patch = usePatch(d);
  const [mode, setMode] = useState(d.powerMode);
  const [interval, setIntervalS] = useState(d.syncIntervalS);
  useEffect(() => setMode(d.powerMode), [d.powerMode]);
  useEffect(() => setIntervalS(d.syncIntervalS), [d.syncIntervalS]);
  return (
    <section id="power" className="ui-card dv-sec" aria-label="Power">
      <h2>Power</h2>
      <div role="radiogroup" aria-label="Power mode" className="dv-radios">
        {POWER.map((p) => (
          <button key={p.value} type="button" role="radio" aria-checked={mode === p.value} disabled={!editable} className="dv-radio" onClick={() => (setMode(p.value), void patch({ powerMode: p.value }))}>
            <span className="dot" aria-hidden />
            <span className="txt">
              <span className="nm">
                {p.label} {p.tag && <span className="home-chip">{p.tag}</span>}
              </span>
              <span className="meta">{p.hint}</span>
            </span>
          </button>
        ))}
      </div>
      <div className="ui-field">
        <span className="ui-label">On battery, wake up every</span>
        <Segmented
          label="Interval on battery"
          value={String(INTERVALS.includes(interval) ? interval : 1200)}
          onChange={(v) => editable && (setIntervalS(Number(v)), void patch({ syncIntervalS: Number(v) }))}
          options={INTERVALS.map((s) => ({ value: String(s), label: s < 3600 ? `${s / 60} min` : `${s / 3600} h` }))}
        />
      </div>
      <div className="ui-switch-row">
        <span className="txt">
          <span style={{ fontWeight: 550 }}>Battery saver</span>
          <span className="meta">below 20 % battery half as often, below 10 % every 2 h{d.saver !== 'off' ? ` · on now (${d.saver === 'critical' ? 'every 2 h' : '2× interval'})` : ''}</span>
        </span>
        <Switch checked={d.batterySaver} onChange={(v) => void patch({ batterySaver: v })} label="Battery saver" disabled={!editable} />
      </div>
      <div className="ui-switch-row">
        <span className="txt">
          <span style={{ fontWeight: 550 }}>Low battery warning</span>
          <span className="meta">below 20 % a small red label in the top right corner of the display, on every screen (in 5 % steps, e.g. "battery ≤ 15 %"); not shown on USB</span>
        </span>
        <Switch checked={d.lowBatteryBadge} onChange={(v) => void patch({ lowBatteryBadge: v })} label="Low battery warning" disabled={!editable} />
      </div>
      <details className="dv-adv">
        <summary>Advanced: panel init, ghosting</summary>
        <div className="dv-adv-body">
          <label className="ui-field">
            <span className="ui-label">Panel init</span>
            <select className="ui-input" value={d.panelInit} disabled={!editable} onChange={(e) => void patch({ panelInit: e.target.value as DeviceInfo['panelInit'] })}>
              <option value="seeed">Seeed (default)</option>
              <option value="short">Short</option>
            </select>
          </label>
          <div className="ui-switch-row">
            <span className="txt">
              <span style={{ fontWeight: 550 }}>Clear to white on refresh</span>
              <span className="meta">"Refresh display" first clears the panel to white (against ghosting)</span>
            </span>
            <Switch checked={d.cleanOnRefresh} onChange={(v) => void patch({ cleanOnRefresh: v })} label="Clear to white on refresh" disabled={!editable} />
          </div>
          <label className="ui-field">
            <span className="ui-label">Minimum time between redraws</span>
            <select className="ui-input" value={d.minRefreshS} disabled={!editable} onChange={(e) => void patch({ minRefreshS: Number(e.target.value) })}>
              {[0, 60, 120, 180, 300, 600].map((s) => (
                <option key={s} value={s}>
                  {s === 0 ? 'no limit' : `${s / 60} min`}
                </option>
              ))}
            </select>
            <span className="meta">A manual pick (Show now, a button) always goes right away.</span>
          </label>
        </div>
      </details>
    </section>
  );
}

function SoundSection({ d, editable }: { d: DeviceF5; editable: boolean }) {
  const patch = usePatch(d);
  const toast = useToast();
  const [sound, setSound] = useState(d.soundNew);
  useEffect(() => setSound(d.soundNew), [d.soundNew]);
  const jingle = sound !== 'none' && sound !== 'default' ? (sound as JingleId) : undefined;
  const test = useMutation({
    mutationFn: () => apiF5.testSound(d.id, jingle),
    onSuccess: (r) => toast({ text: `Plays after the display redraws · ${r.display_eta.immediate ? 'on USB within a few seconds' : r.display_eta.text}` }),
    onError: (e: Error) => toast({ text: e.message, tone: 'error' }),
  });
  return (
    <section id="sound" className="ui-card dv-sec" aria-label="Sound">
      <h2>Sound for a new note</h2>
      <div className="dv-sound">
        <select className="ui-input" aria-label="Sound" value={sound} disabled={!editable} onChange={(e) => (setSound(e.target.value), void patch({ soundNew: e.target.value }))}>
          <option value="none">No sound</option>
          {JINGLE_IDS.map((j) => (
            <option key={j} value={j}>
              {JINGLES[j].label}
            </option>
          ))}
        </select>
        <IconButton outline aria-label="Play in the browser" disabled={!jingle} onClick={() => jingle && playJingle(jingle)}>
          <Play size={16} strokeWidth={1.8} />
        </IconButton>
        <Button icon={<BellRing size={16} strokeWidth={1.8} />} onClick={() => test.mutate()} disabled={test.isPending}>
          On the display
        </Button>
      </div>
      <p className="meta">During quiet hours (Schedule) it is silent; the sound test bypasses them. Melodies need firmware 0.1.3 or later.</p>
    </section>
  );
}

function FirmwareSection({ d }: { d: DeviceF5 }) {
  const qc = useQueryClient();
  const toast = useToast();
  const patch = usePatch(d);
  const fw = useQuery({ queryKey: ['firmware'], queryFn: apiF5.firmware });
  const status = fw.data?.devices.find((x) => x.id === d.id)?.ota;
  const latest = fw.data?.versions[0]?.version ?? null;
  const auto = d.otaTarget !== 'none';
  const setAuto = async (on: boolean) => {
    if (!on) return void patch({ otaTarget: 'none' }, 'Automatic updates off');
    try {
      if (latest && fw.data?.target !== latest) await apiF5.setFirmwareTarget(latest);
      await patch({ otaTarget: null }, latest ? `Updates to ${latest} on the next wake-up` : 'On');
      void qc.invalidateQueries({ queryKey: ['firmware'] });
    } catch (e) {
      toast({ text: (e as Error).message, tone: 'error' });
    }
  };
  return (
    <section id="firmware" className="ui-card dv-sec" aria-label="Firmware">
      <div className="dv-sec-head">
        <h2>Firmware</h2>
        <span className="dv-fw">
          <span className="mono">{d.fw ?? '–'}</span>
          {status && <StatusPill tone={status.state === 'current' ? 'live' : status.state === 'failed' || status.state === 'missing' ? 'danger' : status.state === 'none' ? 'neutral' : 'warn'}>{status.state === 'current' ? 'up to date' : status.text}</StatusPill>}
        </span>
      </div>
      <div className="ui-switch-row">
        <span className="txt">
          <span style={{ fontWeight: 550 }}>Update automatically (OTA)</span>
          <span className="meta">on the next wake-up to the latest uploaded version{latest ? ` (${latest})` : ''}, with rollback on failure</span>
        </span>
        <Switch checked={auto} onChange={(v) => void setAuto(v)} label="Update automatically" />
      </div>
      <details className="dv-adv">
        <summary>Versions, .bin upload and web flasher</summary>
        <div className="dv-adv-body">
          <label className="ui-field">
            <span className="ui-label">Specific version for this display</span>
            <select className="ui-input" value={d.otaTarget ?? ''} onChange={(e) => void patch({ otaTarget: e.target.value === '' ? null : e.target.value })}>
              <option value="">Follow the shared target{fw.data?.target ? ` (${fw.data.target})` : ' (none)'}</option>
              <option value="none">Do not update</option>
              {(fw.data?.versions ?? []).map((v) => (
                <option key={v.version} value={v.version}>
                  {v.version}
                </option>
              ))}
            </select>
          </label>
          <label className="ui-field">
            <span className="ui-label">On battery, update from</span>
            <select className="ui-input" value={d.otaMinBattery} onChange={(e) => void patch({ otaMinBattery: Number(e.target.value) })}>
              {[0, 20, 30, 40, 50, 60, 80].map((p) => (
                <option key={p} value={p}>
                  {p} %
                </option>
              ))}
            </select>
          </label>
          <Firmware />
        </div>
      </details>
    </section>
  );
}

// ── Device ─────────────────────────────────────────────────────────
export function Device() {
  const { device, devices, isAdmin, loading } = useAppState();
  const [pairing, setPairing] = useState(false);
  useCommands('device', () => (isAdmin ? [{ id: 'pair', group: 'Actions', label: 'Add display', keywords: 'pair code', icon: <Plus size={18} strokeWidth={1.8} />, run: () => setPairing(true) }] : []), [isAdmin]);
  if (loading) return <Skeleton h={420} style={{ borderRadius: 20 }} />;
  return (
    <>
      {!device ? (
        <EmptyState
          icon={<MonitorUp size={20} strokeWidth={1.8} />}
          title="No display yet"
          action={
            isAdmin ? (
              <Button variant="primary" onClick={() => setPairing(true)}>
                Add display
              </Button>
            ) : undefined
          }
        >
          Turn on the reTerminal; it shows a 6-digit code on the display. {isAdmin ? 'Enter it here.' : 'An admin pairs it.'}
        </EmptyState>
      ) : (
        <DeviceView key={device.id} d={device as DeviceF5} editable={isAdmin} onPair={() => setPairing(true)} count={devices.length} />
      )}
      {pairing && <PairDialog onClose={() => setPairing(false)} />}
    </>
  );
}

function DeviceView({ d, editable, onPair }: { d: DeviceF5; editable: boolean; onPair: () => void; count: number }) {
  const toast = useToast();
  const patch = usePatch(d);
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(d.name);
  const st = deviceStatus(d);
  const beep = useMutation({
    mutationFn: () => apiF5.testSound(d.id),
    onSuccess: (r) => toast({ text: `Beeps after the redraw · ${r.display_eta.text}` }),
    onError: (e: Error) => toast({ text: e.message, tone: 'error' }),
  });
  const rename = () => {
    setRenaming(false);
    const n = name.trim();
    if (n && n !== d.name) void patch({ name: n }, 'Display renamed');
    else setName(d.name);
  };
  const ago = d.lastSeenAt ? Math.round((Date.now() - Date.parse(d.lastSeenAt)) / 1000) : null;
  return (
    <>
      <header className="page-head">
        <div className="dv-head">
          <DeviceFrame size="thumb" alt="" src={`/api/devices/${d.id}/frame.png?which=shown&palette=perceived&v=${d.shownEtag ?? 'none'}`} style={{ width: 72, flex: 'none' }} />
          <div style={{ minWidth: 0 }}>
            <div className="title-row">
              {renaming ? (
                <input className="ui-input dv-rename" value={name} autoFocus maxLength={60} aria-label="Display name" onChange={(e) => setName(e.target.value)} onBlur={rename} onKeyDown={(e) => (e.key === 'Enter' ? rename() : e.key === 'Escape' && (setName(d.name), setRenaming(false)))} />
              ) : (
                <h1 onDoubleClick={() => editable && setRenaming(true)}>{d.name}</h1>
              )}
              {editable && !renaming && (
                <IconButton size="sm" aria-label="Rename display" onClick={() => setRenaming(true)}>
                  <Pencil size={14} strokeWidth={1.8} />
                </IconButton>
              )}
              <StatusPill tone={st.tone} size="lg">
                <DeviceStatusText st={st} />
              </StatusPill>
            </div>
            <div className="over">
              reTerminal E1002 · ESP32-S3 · 7.3" Spectra 6
              {ago != null ? ` · last contact ${ago < 60 ? `${ago} s ago` : ago < 3600 ? `${Math.round(ago / 60)} min ago` : new Date(d.lastSeenAt!).toLocaleString('en-GB')}` : ''}
            </div>
          </div>
        </div>
        <div className="actions">
          <Button icon={<BellRing size={16} strokeWidth={1.8} />} onClick={() => beep.mutate()} disabled={beep.isPending}>
            Beep
          </Button>
          {editable && (
            <Button icon={<Plus size={16} strokeWidth={1.8} />} onClick={onPair}>
              Add display
            </Button>
          )}
        </div>
      </header>
      <nav aria-label="Sections" className="dv-anchors">
        <a href="#buttons" onClick={(e) => (e.preventDefault(), document.getElementById('buttons')?.scrollIntoView({ behavior: 'smooth' }))}>Buttons</a>
        <a href="#battery" onClick={(e) => (e.preventDefault(), document.getElementById('battery')?.scrollIntoView({ behavior: 'smooth' }))}>Battery</a>
        <a href="#power" onClick={(e) => (e.preventDefault(), document.getElementById('power')?.scrollIntoView({ behavior: 'smooth' }))}>Power</a>
        <a href="#sound" onClick={(e) => (e.preventDefault(), document.getElementById('sound')?.scrollIntoView({ behavior: 'smooth' }))}>Sound</a>
        {editable && <a href="#firmware" onClick={(e) => (e.preventDefault(), document.getElementById('firmware')?.scrollIntoView({ behavior: 'smooth' }))}>Firmware</a>}
        {editable && <a href={href('sources')}>Data sources</a>}
      </nav>
      <div className="dv-cols">
        <div className="dv-col">
          <ButtonsSection d={d} editable={editable} />
          <section id="battery" className="ui-card dv-sec" aria-label="Battery and restarts">
            <h2>Battery and restarts</h2>
            <BatteryHealth deviceId={d.id} />
          </section>
        </div>
        <div className="dv-col narrow">
          <PowerSection d={d} editable={editable} />
          <SoundSection d={d} editable={editable} />
          {editable && <FirmwareSection d={d} />}
        </div>
      </div>
    </>
  );
}

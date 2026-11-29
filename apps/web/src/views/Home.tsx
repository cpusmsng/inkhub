import { BOARD_PAGE_ID } from '@inkhub/render-core';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Check, Cpu, History, Image as ImageIcon, Mic, Monitor, PiggyBank, Pin, Plug, RotateCw, Send, StickyNote, Thermometer, Wifi } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { api, type BoardMessage, type DeviceInfo, type Message, type UpcomingItem } from '../api';
import { apiF5 } from '../api-f5';
import { euro, savingsApi } from '../api-savings';
import { PowerChart } from '../components/PowerChart';
import { fmtDuration, voiceApi, type VoiceNote } from '../api-voice';
import { deviceSummary, useAppState } from '../app-state';
import { fmtDateTime, fmtTime } from '../format';
import { href, navigate, setQuery } from '../router';
import { Button, IconButton, Kbd } from '../ui/Button';
import { EmptyState, Skeleton } from '../ui/Card';
import { Segmented } from '../ui/Choice';
import { useCommands } from '../ui/commands';
import { DeviceFrame, readPalette, savePalette, type PreviewPalette } from '../ui/DeviceFrame';
import { Dialog } from '../ui/Dialog';
import { useHotkeys } from '../ui/keyboard';
import { MenuButton } from '../ui/Menu';
import { DeliverySteps, StatusPill, type Tone } from '../ui/Status';
import { SwipeRow } from '../ui/Swipe';
import { useToast } from '../ui/Toast';
import { useIsMobile } from '../ui/useMedia';

const IC = { size: 18, strokeWidth: 1.8 } as const;


const REASON: Record<UpcomingItem['reason'], string> = {
  playlist: 'from the playlist',
  rule: 'by rule',
  quiet: 'quiet hours',
  board: 'board',
  message: 'message',
  manual: 'manual',
};

const fmtMin = (m: number) => (m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`);
const fmtSpan = (a: string, b: string) => fmtMin(Math.max(1, Math.round((Date.parse(b) - Date.parse(a)) / 60_000)));
const minutesUntil = (iso: string) => Math.max(1, Math.round((Date.parse(iso) - Date.now()) / 60_000));
const fmtLeft = (iso: string) => fmtMin(minutesUntil(iso));

/**
 * Display status in words for the Home header. `until` = when the display wakes up and redraws
 * (a live countdown is appended to the text, `<DeviceStatusText>`).
 */
export function deviceStatus(d: DeviceInfo): { tone: Tone; text: string; until: string | null } {
  const s = deviceSummary(d);
  const future = (iso: string | null | undefined) => (iso && Date.parse(iso) > Date.now() ? iso : null);
  if (s.tone === 'live') {
    return d.shownEtag !== d.targetEtag && !d.displayEta.immediate
      ? { tone: 'warn', text: `Online · ${d.displayEta.text}`, until: future(d.displayEta.at) }
      : { tone: 'live', text: 'Online · changes show right away', until: null };
  }
  if (s.tone === 'warn') {
    const wake = future(d.nextWakeAt);
    return { tone: 'warn', text: wake ? `Asleep · wakes up around ${fmtTime(wake)}` : 'Asleep · wakes up soon', until: wake };
  }
  return { tone: 'danger', text: d.lastSeenAt ? `Offline since ${fmtDateTime(d.lastSeenAt)}` : 'Offline', until: null };
}

/** "in 12:34" (min:s) or "in 1 h 05 min", updated every second; after the time "any moment". */
export function Countdown({ until }: { until: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const left = Math.round((Date.parse(until) - now) / 1000);
  if (left <= 0) return <span className="tnum countdown">· any moment</span>;
  const h = Math.floor(left / 3600);
  const m = Math.floor((left % 3600) / 60);
  const sec = left % 60;
  const text = h ? `in ${h} h ${String(m).padStart(2, '0')} min` : `in ${m}:${String(sec).padStart(2, '0')}`;
  // a minute is enough for screen readers (otherwise they would announce every second)
  return (
    <span className="tnum countdown" aria-label={`in ${h ? `${h} h ` : ''}${m} min`}>
      · {text}
    </span>
  );
}

/** Status text with a countdown to the wake-up. */
export function DeviceStatusText({ st }: { st: ReturnType<typeof deviceStatus> }) {
  return (
    <>
      {st.text}
      {st.until && (
        <>
          {' '}
          <Countdown until={st.until} />
        </>
      )}
    </>
  );
}

/** Wi-Fi in words by RSSI. */
export function wifiWord(rssi: number): string {
  if (rssi >= -60) return 'Excellent';
  if (rssi >= -70) return 'Good';
  if (rssi >= -80) return 'Weak';
  return 'Very weak';
}

const agoText = (iso: string | null) => {
  if (!iso) return 'no contact yet';
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (s < 60) return `last contact ${s} s ago`;
  if (s < 3600) return `last contact ${Math.round(s / 60)} min ago`;
  return `last contact ${fmtDateTime(iso)}`;
};

// ── header ───────────────────────────────────────────────────────────
function HomeHeader({ d }: { d: DeviceInfo }) {
  const qc = useQueryClient();
  const toast = useToast();
  const pages = useQuery({ queryKey: ['pages'], queryFn: api.pages });
  const st = deviceStatus(d);
  const refresh = async () => {
    try {
      const r = await api.refresh();
      void qc.invalidateQueries({ queryKey: ['devices'] });
      toast({ text: `Refresh sent · ${r.display_eta.text}` });
    } catch (e) {
      toast({ text: (e as Error).message, tone: 'error', action: { label: 'Try again', run: () => void refresh() } });
    }
  };
  const show = async (pageId: string, name: string) => {
    try {
      await api.showPage(d.id, pageId);
      void qc.invalidateQueries({ queryKey: ['devices'] });
      void qc.invalidateQueries({ queryKey: ['upcoming'] });
      toast({ text: `Showing "${name}" · ${d.displayEta.text}` });
    } catch (e) {
      toast({ text: (e as Error).message, tone: 'error' });
    }
  };
  const published = (pages.data ?? []).filter((p) => p.published && p.id !== BOARD_PAGE_ID);
  return (
    <header className="page-head">
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div className="over">reTerminal E1002 · 7.3" Spectra 6</div>
        <div className="title-row">
          <h1>{d.name}</h1>
          <StatusPill tone={st.tone} size="lg">
            <DeviceStatusText st={st} />
          </StatusPill>
        </div>
      </div>
      <div className="actions">
        <Button icon={<RotateCw {...IC} />} onClick={() => void refresh()}>
          Refresh display
        </Button>
        <MenuButton
          label="Show page"
          icon={<Monitor {...IC} />}
          align="right"
          items={published.length ? published.map((p) => ({ label: p.name, onSelect: () => void show(p.id, p.name) })) : [{ kind: 'caption', label: 'No published page' }]}
        />
        <Button variant="primary" icon={<Send {...IC} />} kbd="N" onClick={() => setQuery({ send: '1' })}>
          Send a message
        </Button>
      </div>
    </header>
  );
}

// ── on the display + up next ───────────────────────────────────────
function OnDisplay({ d }: { d: DeviceInfo }) {
  const [palette, setPalette] = useState<PreviewPalette>(readPalette);
  const up = useQuery({ queryKey: ['upcoming', d.id], queryFn: () => api.upcoming(d.id), refetchInterval: 60_000 });
  const items = up.data?.items ?? [];
  const now = items[0];
  const next = items.slice(1, 3);
  return (
    <section aria-label="What is on the display now" className="ui-card home-display">
      <div className="ui-section-head">
        <div className="home-now">
          <span style={{ fontWeight: 600 }}>On the display</span>
          <span className="meta">·</span>
          <span className="nm">{d.targetPage?.name ?? '–'}</span>
          {now && <span className="home-chip">{REASON[now.reason]}</span>}
        </div>
        <Segmented<PreviewPalette>
          size="sm"
          label="Preview colors"
          value={palette}
          onChange={(p) => (setPalette(p), savePalette(p))}
          options={[
            { value: 'perceived', label: 'As on the panel' },
            { value: 'ideal', label: 'Ideal colors' },
          ]}
        />
      </div>
      <div className="ui-desk">
        <DeviceFrame size="hero" alt={`On the display: ${d.targetPage?.name ?? ''}`} src={`/api/devices/${d.id}/frame.png?which=shown&palette=${palette}&v=${d.shownEtag ?? 'none'}`} style={{ maxWidth: 660 }} />
      </div>
      {items.length > 0 && (
        <ol aria-label="Up next on the display" className="home-next">
          {now && (
            <li className="now">
              <span className="when">
                <span className="pulse" aria-hidden />
                Now
              </span>
              <span className="what">{now.pageName}</span>
              <span className="meta">{now.until ? `${fmtLeft(now.until)} left` : REASON[now.reason]}</span>
            </li>
          )}
          {next.map((it) => (
            <li key={it.at}>
              <span className="when">{fmtTime(it.at)}</span>
              <span className="what">{it.pageName}</span>
              <span className="meta">
                {it.reason === 'quiet' ? (it.until ? `no refresh until ${fmtTime(it.until)}` : 'no refresh') : `${REASON[it.reason]}${it.until ? ` · ${fmtSpan(it.at, it.until)}` : ''}`}
              </span>
            </li>
          ))}
          <li className="link">
            <a href={href('schedule')}>
              Edit schedule
              <ArrowRight size={16} strokeWidth={1.8} aria-hidden />
            </a>
          </li>
        </ol>
      )}
    </section>
  );
}

// ── board ───────────────────────────────────────────────────────────
function senderIcon(m: BoardMessage, voice: boolean) {
  if (voice) return <span className="home-avatar"><Mic size={14} strokeWidth={1.8} /></span>;
  const s = m.sender.trim();
  const tone = /hermes/i.test(s) ? 'danger' : /web|\bme\b|\byou\b/i.test(s) ? 'neutral' : 'info';
  return <span className={`home-avatar ${tone}`}>{(s[0] ?? '?').toUpperCase()}</span>;
}

function play(url: string) {
  void new Audio(url).play().catch(() => {});
}

function BoardPanel() {
  const { device } = useAppState();
  const qc = useQueryClient();
  const toast = useToast();
  const board = useQuery({ queryKey: ['board'], queryFn: api.board, refetchInterval: 10_000 });
  const quick = useQuery({ queryKey: ['quick'], queryFn: api.quickMessages });
  const voice = useQuery({ queryKey: ['voice'], queryFn: voiceApi.list, refetchInterval: 15_000 });
  const [hidden, setHidden] = useState<Set<number>>(new Set());
  const [hiddenVoice, setHiddenVoice] = useState<Set<number>>(new Set());
  const [text, setText] = useState('');
  const [hover, setHover] = useState<number | null>(null);
  const [history, setHistory] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const refreshAll = () => {
    void qc.invalidateQueries({ queryKey: ['board'] });
    void qc.invalidateQueries({ queryKey: ['board-history'] });
    void qc.invalidateQueries({ queryKey: ['devices'] });
    void qc.invalidateQueries({ queryKey: ['upcoming'] });
  };
  const add = useMutation({
    mutationFn: (t: string) => api.boardAdd(t),
    onSuccess: (r) => {
      setText('');
      refreshAll();
      toast({ text: `Note added · ${r.display_eta.text}` });
    },
    onError: (e: Error) => toast({ text: e.message, tone: 'error' }),
  });
  const only = useMutation({ mutationFn: api.boardOnly, onSuccess: refreshAll });

  const all = board.data?.messages ?? [];
  const items = all.filter((m) => !hidden.has(m.id));
  const notes = voice.data?.notes ?? [];
  const noteByBoard = useMemo(() => new Map(notes.filter((n) => n.board_message_id).map((n) => [n.board_message_id!, n])), [notes]);
  // recordings without a note (transcript pending or failed) from the last 7 days
  const looseNotes = notes.filter((n) => !n.board_message_id && !hiddenVoice.has(n.id) && Date.now() - Date.parse(n.created_at) < 7 * 86_400_000);

  /** Mark as done right away in the UI, on the server only after 6 s (unless Undo was pressed). */
  const archive = (ids: number[], label: string) => {
    if (!ids.length) return;
    setHidden((s) => new Set([...s, ...ids]));
    toast({
      text: label,
      action: { label: 'Undo', run: () => setHidden((s) => new Set([...s].filter((x) => !ids.includes(x)))) },
      onTimeout: () => {
        void (ids.length === all.length && ids.length > 1 ? api.boardClear() : Promise.all(ids.map((id) => api.boardArchive(id))))
          .catch((e: Error) => toast({ text: e.message, tone: 'error' }))
          .finally(() => {
            refreshAll();
            setHidden((s) => new Set([...s].filter((x) => !ids.includes(x))));
          });
      },
    });
  };
  const archiveOne = (m: BoardMessage) => archive([m.id], `Note "${m.text.length > 40 ? `${m.text.slice(0, 40)}…` : m.text}" done`);
  const removeVoice = (n: VoiceNote) => {
    setHiddenVoice((s) => new Set([...s, n.id]));
    toast({
      text: 'Recording deleted',
      action: { label: 'Undo', run: () => setHiddenVoice((s) => new Set([...s].filter((x) => x !== n.id))) },
      onTimeout: () => void voiceApi.remove(n.id).finally(() => void qc.invalidateQueries({ queryKey: ['voice'] })),
    });
  };

  useHotkeys({
    e: () => {
      const m = items.find((x) => x.id === hover) ?? items[0];
      if (m) archiveOne(m);
    },
  });
  useCommands(
    'home-board',
    () => [
      { id: 'board-add', group: 'Actions', label: 'Add a note', keywords: 'board write', icon: <StickyNote {...IC} />, run: () => inputRef.current?.focus() },
      ...(items.length ? [{ id: 'board-clear', group: 'Actions' as const, label: 'Mark all notes as done', keywords: 'board clear', icon: <Check {...IC} />, run: () => archive(items.map((m) => m.id), `All notes done (${items.length})`) }] : []),
      { id: 'board-history', group: 'Actions', label: 'Board history', icon: <History {...IC} />, run: () => setHistory(true) },
    ],
    [items.length],
  );

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (text.trim()) add.mutate(text.trim());
  };

  return (
    <div className="ui-card home-board">
      <div className="home-board-head">
        <h2>
          Board {items.length > 0 && <span className="home-count tnum">{items.length}</span>}
        </h2>
        {items.length > 1 && (
          <Button variant="ghost" size="sm" onClick={() => archive(items.map((m) => m.id), `All notes done (${items.length})`)}>
            Mark all as done
          </Button>
        )}
      </div>
      <form className="home-quick-note" onSubmit={submit}>
        <label htmlFor="quick-note" className="ico">
          <StickyNote size={18} strokeWidth={1.8} aria-hidden />
          <span className="sr-only">New note</span>
        </label>
        <input ref={inputRef} id="quick-note" value={text} maxLength={600} onChange={(e) => setText(e.target.value)} placeholder="Write a note and press Enter" autoComplete="off" />
        <Kbd>↵</Kbd>
      </form>
      {(quick.data?.length ?? 0) > 0 && (
        <div className="ui-chips home-chips" aria-label="Quick messages">
          {quick.data!.map((q) => (
            <button key={q.id} type="button" className="ui-chip soft" onClick={() => add.mutate(q.text)} disabled={add.isPending}>
              {q.text}
            </button>
          ))}
        </div>
      )}
      {board.isLoading ? (
        <div style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 10 }}>
          <Skeleton h={18} />
          <Skeleton h={18} w="70%" />
        </div>
      ) : items.length === 0 && looseNotes.length === 0 ? (
        <EmptyState icon={<StickyNote size={20} strokeWidth={1.8} />} title="No notes">
          The display shows the schedule.{(device as { boardFirst?: boolean } | null)?.boardFirst ? ' The first note switches it to the board.' : ' It shows notes when the board comes up.'} Record a voice note by holding the green button.
        </EmptyState>
      ) : (
        <ul className="home-notes">
          {items.map((m) => {
            const note = noteByBoard.get(m.id);
            return (
              <SwipeRow key={m.id} label="Done" onSwipe={() => archiveOne(m)} onMouseEnter={() => setHover(m.id)} onMouseLeave={() => setHover(null)} onFocus={() => setHover(m.id)}>
               <div className={`home-note${hover === m.id ? ' on' : ''}`}>
                {senderIcon(m, !!note)}
                <div className="grow">
                  <div className="txt">{m.text}</div>
                  <div className="meta home-note-meta">
                    {m.sender} · {fmtTime(m.created_at)} · {m.shown_at ? 'on the display' : 'waiting'}
                    {note && (
                      <>
                        {' · '}
                        <button type="button" className="home-play" onClick={() => play(note.audio_url)}>
                          play {fmtDuration(note.duration_ms)}
                        </button>
                      </>
                    )}
                  </div>
                </div>
                <div className="acts">
                  {items.length > 1 && (
                    <IconButton size="sm" aria-label="Keep only this one" onClick={() => only.mutate(m.id)}>
                      <Pin size={16} strokeWidth={1.8} />
                    </IconButton>
                  )}
                  <button type="button" className="home-done" aria-label="Mark as done" title="Mark as done (E)" onClick={() => archiveOne(m)}>
                    <Check size={16} strokeWidth={2} />
                    <span>Done</span>
                  </button>
                </div>
               </div>
              </SwipeRow>
            );
          })}
          {looseNotes.map((n) => (
            <li key={`v${n.id}`} className="home-note">
              {senderIcon({ sender: 'Voice' } as BoardMessage, true)}
              <div className="grow">
                <div className="txt">{n.text ?? (n.status === 'pending' ? 'Transcribing…' : 'Voice note without a transcript')}</div>
                <div className="meta home-note-meta">
                  {n.device_name} · {fmtTime(n.created_at)} · {n.status === 'error' ? (n.error ?? 'transcription failed') : n.status === 'no_key' ? 'transcription is off' : 'waiting for transcription'}
                  {' · '}
                  <button type="button" className="home-play" onClick={() => play(n.audio_url)}>
                    play {fmtDuration(n.duration_ms)}
                  </button>
                </div>
              </div>
              <div className="acts">
                {n.status !== 'pending' && voice.data?.configured && (
                  <Button size="sm" onClick={() => void voiceApi.transcribe(n.id).finally(() => void qc.invalidateQueries({ queryKey: ['voice'] }))}>
                    Transcribe again
                  </Button>
                )}
                <Button size="sm" variant="ghost" onClick={() => removeVoice(n)}>
                  Delete
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      <div className="home-board-foot">
        <span>A double press of the green button marks everything as done</span>
        <button type="button" className="home-link" onClick={() => setHistory(true)}>
          History
        </button>
      </div>
      {history && <BoardHistory onClose={() => setHistory(false)} />}
    </div>
  );
}

function BoardHistory({ onClose }: { onClose: () => void }) {
  const q = useQuery({ queryKey: ['board-history'], queryFn: api.boardHistory });
  const list = q.data?.messages ?? [];
  return (
    <Dialog title="Board history" onClose={onClose}>
      {q.isLoading && <Skeleton h={18} />}
      {!q.isLoading && list.length === 0 && <EmptyState title="Nothing yet">Notes marked as done show up here.</EmptyState>}
      <ul className="home-history">
        {list.map((m) => (
          <li key={m.id}>
            <div className={m.archived_at ? 'done' : ''}>{m.text}</div>
            <div className="meta">
              {m.sender} · {fmtDateTime(m.created_at)}
              {m.archived_at ? ` · done ${fmtDateTime(m.archived_at)}${m.archived_by === 'button' ? ' with a button' : ''}` : ' · on the board'}
            </div>
          </li>
        ))}
      </ul>
    </Dialog>
  );
}

// ── sent messages ─────────────────────────────────────────────────────
function messageMeta(m: Message): string {
  const kind = m.kind === 'image' ? 'Photo' : m.kind === 'page' ? 'Page' : 'Full screen';
  const until = m.until_ack ? 'until confirmed' : m.ends_at ? `until ${fmtDateTime(m.ends_at)}` : 'until canceled';
  const when = m.status === 'sent' ? `scheduled ${fmtDateTime(m.starts_at)}` : fmtDateTime(m.created_at);
  return `${kind} · ${when} · ${until}`;
}

function MessageRow({ m }: { m: Message }) {
  const qc = useQueryClient();
  const toast = useToast();
  const live = m.status === 'sent' || m.status === 'waiting' || m.status === 'shown';
  const act = useMutation({
    mutationFn: () => (live ? api.cancelMessage(m.id) : api.resendMessage(m.id)),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['messages'] });
      void qc.invalidateQueries({ queryKey: ['devices'] });
      void qc.invalidateQueries({ queryKey: ['upcoming'] });
      toast({ text: live ? (m.status === 'shown' ? 'Message taken off the display' : 'Message canceled') : 'Sent again' });
    },
    onError: (e: Error) => toast({ text: e.message, tone: 'error' }),
  });
  return (
    <div className="home-msg">
      <DeviceFrame size="thumb" src={`/api/messages/${m.id}/preview.png`} alt="" style={{ width: 54, flex: 'none' }} />
      <div className="grow" style={{ display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 }}>
        <div>
          <div className="home-msg-title">{m.title}</div>
          <div className="meta">{messageMeta(m)}</div>
        </div>
        <DeliverySteps status={m.status} shownAt={m.shown_at} untilAck={m.until_ack} />
      </div>
      <Button size="sm" onClick={() => act.mutate()} disabled={act.isPending}>
        {live ? (m.status === 'shown' ? 'Take down' : 'Cancel') : 'Resend'}
      </Button>
    </div>
  );
}

function SentMessages() {
  const q = useQuery({ queryKey: ['messages'], queryFn: api.messages, refetchInterval: 5000 });
  const [all, setAll] = useState(false);
  const list = q.data?.messages ?? [];
  if (!q.isLoading && list.length === 0) return null;
  return (
    <div className="ui-card home-sent">
      <div className="home-board-head" style={{ padding: 0 }}>
        <h2>Sent messages</h2>
        {list.length > 3 && (
          <button type="button" className="home-link" onClick={() => setAll(true)}>
            All
          </button>
        )}
      </div>
      {q.isLoading ? <Skeleton h={40} /> : list.slice(0, 3).map((m) => <MessageRow key={m.id} m={m} />)}
      {all && (
        <Dialog title="Sent messages" onClose={() => setAll(false)} size="wide">
          <div className="home-sent-all">
            {list.map((m) => (
              <MessageRow key={m.id} m={m} />
            ))}
          </div>
        </Dialog>
      )}
    </div>
  );
}

// ── status tiles ─────────────────────────────────────────────────────
function Tiles({ d }: { d: DeviceInfo }) {
  const { isAdmin } = useAppState();
  const t = d.telemetry;
  const [days, setDays] = useState<'1' | '7'>('7');
  const tel = useQuery({ queryKey: ['telemetry', d.id, Number(days)], queryFn: () => apiF5.telemetry(d.id, Number(days)), staleTime: 5 * 60_000, placeholderData: (prev) => prev });
  const fw = useQuery({ queryKey: ['firmware'], queryFn: apiF5.firmware, enabled: isAdmin, staleTime: 60_000 });
  const ota = fw.data?.devices.find((x) => x.id === d.id)?.ota;
  const go = href('device');
  return (
    <section aria-label="Device status" className="home-tiles">
      <div className="home-tile power">
        <a href={go} className="home-tile-link">
          <span className="lbl"><Plug size={16} strokeWidth={1.8} aria-hidden />Power</span>
          <span className="val">
            <span className="big tnum">{t?.battery_pct != null ? `${t.battery_pct} %` : '–'}</span>
            <span className="sub">
              {d.usb == null ? '' : d.usb ? 'USB' : 'battery'}
              {t?.battery_mv ? ` · ${(t.battery_mv / 1000).toFixed(2)} V` : ''}
            </span>
          </span>
        </a>
        <PowerChart
          h={tel.data ?? null}
          days={Number(days)}
          range={<Segmented size="sm" label="Battery chart period" value={days} onChange={setDays} options={[{ value: '1', label: '24 h' }, { value: '7', label: '7 days' }]} />}
        />
      </div>
      <a href={go} className="home-tile">
        <span className="lbl"><Thermometer size={16} strokeWidth={1.8} aria-hidden />In the room</span>
        <span className="val">
          <span className="big tnum">{t?.temp_c != null ? `${t.temp_c.toFixed(1)} °C` : '–'}</span>
          {t?.humidity != null && <span className="sub">humidity {Math.round(t.humidity)} %</span>}
        </span>
        <span className="meta">sensor on the device</span>
      </a>
      <a href={go} className="home-tile">
        <span className="lbl"><Wifi size={16} strokeWidth={1.8} aria-hidden />Wi-Fi</span>
        <span className="val">
          <span className="big">{t?.rssi != null ? wifiWord(t.rssi) : '–'}</span>
          {t?.rssi != null && <span className="sub tnum">{String(t.rssi).replace('-', '−')} dBm</span>}
        </span>
        <span className="meta">{agoText(d.lastSeenAt)}</span>
      </a>
      <a href={go} className="home-tile">
        <span className="lbl"><Cpu size={16} strokeWidth={1.8} aria-hidden />Firmware</span>
        <span className="val">
          <span className="big mono">{d.fw ?? '–'}</span>
          {ota && <span className={`sub${ota.state === 'current' ? ' ok' : ''}`}>{ota.state === 'current' ? 'up to date' : ota.state === 'offer' || ota.state === 'waiting_battery' ? 'update pending' : ''}</span>}
        </span>
        <span className="meta">{ota && ota.state !== 'current' && ota.state !== 'none' ? ota.text : 'OTA with rollback'}</span>
      </a>
    </section>
  );
}

// ── display states (States.dc.html 3 and 4) ──────────────────────────────
function DeviceStateCard({ d }: { d: DeviceInfo }) {
  const s = deviceSummary(d);
  const t = d.telemetry;
  if (s.tone === 'live') return null;
  if (s.tone === 'warn') {
    const wake = d.nextWakeAt && Date.parse(d.nextWakeAt) > Date.now() ? d.nextWakeAt : null;
    return (
      <section className="home-state warn" aria-label="Display is asleep">
        <h2>
          {wake ? (
            <>
              Wakes up around {fmtTime(wake)} <Countdown until={wake} />
            </>
          ) : (
            'Wakes up soon'
          )}
        </h2>
        <p>Anything you send shows up then. If it's urgent, plug the display into USB.</p>
        <a href={href('device')}>Change the wake-up interval</a>
      </section>
    );
  }
  const weak = t?.rssi != null && t.rssi < -75;
  const low = t?.battery_pct != null && t.battery_pct < 15;
  const last = [t?.battery_pct != null ? `battery ${t.battery_pct} %` : null, t?.rssi != null ? `${weak ? 'weak' : ''} Wi-Fi (${String(t.rssi).replace('-', '−')} dBm)`.trim() : null].filter(Boolean).join(' and ');
  return (
    <section className="home-state danger" aria-label="Display is offline">
      <h2>{d.lastSeenAt ? `Offline since ${fmtDateTime(d.lastSeenAt)}` : 'The display has not checked in yet'}</h2>
      <p>{last ? `Last reported ${last}. ` : ''}The display keeps showing the last image.</p>
      <ul>
        {(low || t?.battery_pct == null) && <li>Plug it into a USB charger.</li>}
        <li>If it is lit, briefly press the middle button.</li>
        {weak && <li>Moving it closer to the router helps too.</li>}
      </ul>
      <a href={href('device')}>Battery chart</a>
    </section>
  );
}

// ── mobile (Mobile-Home.dc.html) ────────────────────────────────────────
function MobileHomeTop({ d }: { d: DeviceInfo }) {
  const { devices, select } = useAppState();
  const st = deviceStatus(d);
  return (
    <header className="home-mtop">
      <MenuButton
        variant="ghost"
        label={
          <span className="home-mtop-name">
            <span className="nm">{d.name}</span>
            <span className={`meta st ${st.tone}`}>
              <span className={`ui-dot ${st.tone === 'neutral' ? '' : st.tone}`} aria-hidden />
              <DeviceStatusText st={st} />
            </span>
          </span>
        }
        items={[{ kind: 'caption', label: 'Displays' }, ...devices.map((x) => ({ label: x.name, checked: x.id === d.id, onSelect: () => select(x.id) }))]}
      />
    </header>
  );
}

function MobileActions({ d }: { d: DeviceInfo }) {
  const qc = useQueryClient();
  const toast = useToast();
  const pages = useQuery({ queryKey: ['pages'], queryFn: api.pages });
  const published = (pages.data ?? []).filter((p) => p.published && p.id !== BOARD_PAGE_ID);
  const sendPhoto = () => {
    try {
      localStorage.setItem('inkhub-send-mode', JSON.stringify('photo'));
    } catch {
      /* private window */
    }
    setQuery({ send: '1' });
  };
  const refresh = () =>
    api
      .refresh()
      .then((r) => (void qc.invalidateQueries({ queryKey: ['devices'] }), toast({ text: `Refresh sent · ${r.display_eta.text}` })))
      .catch((e: Error) => toast({ text: e.message, tone: 'error' }));
  const show = (id: string, name: string) =>
    api
      .showPage(d.id, id)
      .then(() => (void qc.invalidateQueries({ queryKey: ['devices'] }), void qc.invalidateQueries({ queryKey: ['upcoming'] }), toast({ text: `Showing "${name}"` })))
      .catch((e: Error) => toast({ text: e.message, tone: 'error' }));
  return (
    <div className="home-mactions">
      <Button variant="primary" size="lg" icon={<Send size={20} strokeWidth={1.8} />} onClick={() => setQuery({ send: '1' })}>
        Send a message
      </Button>
      <div className="row3">
        <Button icon={<ImageIcon size={18} strokeWidth={1.8} />} onClick={sendPhoto}>
          Photo
        </Button>
        <MenuButton label="Page" icon={<Monitor size={18} strokeWidth={1.8} />} chevron={false} items={published.length ? published.map((p) => ({ label: p.name, onSelect: () => void show(p.id, p.name) })) : [{ kind: 'caption', label: 'No published page' }]} />
        <Button icon={<RotateCw size={18} strokeWidth={1.8} />} onClick={() => void refresh()}>
          Refresh
        </Button>
      </div>
    </div>
  );
}

// ── Home ──────────────────────────────────────────────────────────────
export function Home() {
  const { device, loading, error } = useAppState();
  const mobile = useIsMobile();
  // refresh "N s ago" and countdowns every 30 s
  const [, tick] = useState(0);
  useEffect(() => {
    const h = setInterval(() => tick((x) => x + 1), 30_000);
    return () => clearInterval(h);
  }, []);
  if (loading)
    return (
      <div className="home-skel" aria-busy="true" aria-label="Loading">
        <Skeleton h={34} w={260} />
        <Skeleton h={360} style={{ borderRadius: 20 }} />
      </div>
    );
  if (error) return <EmptyState title="The server is not responding">{error.message}</EmptyState>;
  if (!device)
    return (
      <EmptyState
        icon={<Monitor size={20} strokeWidth={1.8} />}
        title="No display yet"
        action={
          <Button variant="primary" onClick={() => navigate(href('device'))}>
            Add display
          </Button>
        }
      >
        Turn on the reTerminal; it shows a 6-digit code on the display. Enter it under Device.
      </EmptyState>
    );
  if (mobile)
    return (
      <>
        <MobileHomeTop d={device} />
        <DeviceStateCard d={device} />
        <OnDisplay d={device} />
        <MobileActions d={device} />
        <BoardPanel />
        <SentMessages />
        <SavingsCard />
        <Tiles d={device} />
      </>
    );
  return (
    <>
      <HomeHeader d={device} />
      <DeviceStateCard d={device} />
      <div className="home-hero">
        <OnDisplay d={device} />
        <section aria-label="Board" className="home-side">
          <BoardPanel />
          <SentMessages />
        </section>
      </div>
      <SavingsCard />
      <Tiles d={device} />
    </>
  );
}

/** Kids' piggy banks at a glance; click = record a deposit (Data sources → Savings). */
function SavingsCard() {
  const q = useQuery({ queryKey: ['savings'], queryFn: savingsApi.overview, staleTime: 60_000 });
  const kids = q.data?.kids ?? [];
  if (!kids.length) return null;
  return (
    <a href={href('sources', 'savings')} className="ui-card home-savings" aria-label="Kids' savings – record a deposit">
      <span className="lbl">
        <PiggyBank size={16} strokeWidth={1.8} aria-hidden />
        Savings
      </span>
      <span className="kids">
        {kids.map((k) => (
          <span key={k.id} className="kid">
            <span className="nm">{k.name}</span>
            <span className="big tnum">{euro(k.balanceCents)}</span>
            {k.goal && <span className="meta">{k.balanceCents >= k.goal.targetCents ? `${k.goal.name}: saved up!` : `${k.goal.name}: ${euro(k.goal.targetCents - k.balanceCents)} to go`}</span>}
          </span>
        ))}
      </span>
      <span className="go">Record a deposit →</span>
    </a>
  );
}

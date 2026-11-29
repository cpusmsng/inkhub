import type { PlaylistItem, Rotation, ScheduleRule } from '@inkhub/protocol';
import { MAX_RULES } from '@inkhub/protocol';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { BatteryMedium, CalendarPlus, ChevronDown, ChevronUp, GripVertical, Moon, Plus, StickyNote, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type PointerEvent as RPointerEvent } from 'react';
import { api, type PageSummary } from '../api';
import { apiF5, type DeviceF5, type DevicePatchF5 } from '../api-f5';
import { useAppState } from '../app-state';
import { fmtTime } from '../format';
import { href, setQuery, useRoute } from '../router';
import { Button, IconButton } from '../ui/Button';
import { EmptyState, Skeleton } from '../ui/Card';
import { Segmented, Switch } from '../ui/Choice';
import { useCommands } from '../ui/commands';
import { Sheet } from '../ui/Dialog';
import { Menu, MenuButton } from '../ui/Menu';
import { useToast } from '../ui/Toast';
import { useIsMobile } from '../ui/useMedia';
import { DAY_LONG, DAY_MIN, DAY_SHORT, dragRule, minutesNow, quietSegments, ruleColor, ruleName, ruleSegments, snap, toHhmm, weekdayNow, type Segment } from './program-model';

const DURATIONS = [null, 60, 300, 600, 900, 1200, 1800, 3600, 7200, 14400];
const durLabel = (s: number | null) => (s == null ? 'interval' : s < 3600 ? `${s / 60} min` : `${s / 3600} h`);
const newRuleId = () => `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;

/** Saves on its own: changes are merged and sent after 600 ms. */
function useAutosave(d: DeviceF5) {
  const qc = useQueryClient();
  const toast = useToast();
  const pending = useRef<DevicePatchF5>({});
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [state, setState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const flush = async () => {
    const patch = pending.current;
    pending.current = {};
    if (!Object.keys(patch).length) return;
    setState('saving');
    try {
      await apiF5.updateDevice(d.id, patch);
      setState('saved');
      void qc.invalidateQueries({ queryKey: ['devices'] });
      void qc.invalidateQueries({ queryKey: ['upcoming'] });
    } catch (e) {
      setState('error');
      pending.current = { ...patch, ...pending.current };
      toast({ text: `Not saved: ${(e as Error).message}`, tone: 'error', action: { label: 'Try again', run: () => void flush() } });
    }
  };
  const save = (patch: DevicePatchF5) => {
    pending.current = { ...pending.current, ...patch };
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => void flush(), 600);
  };
  useEffect(
    () => () => {
      if (timer.current) {
        clearTimeout(timer.current);
        void flush();
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  return { save, state, busy: () => !!timer.current && Object.keys(pending.current).length > 0 };
}

function SaveState({ state }: { state: 'idle' | 'saving' | 'saved' | 'error' }) {
  if (state === 'idle') return null;
  return <span className="meta" role="status">{state === 'saving' ? 'Saving…' : state === 'saved' ? 'Saved' : 'Not saved'}</span>;
}

// ── rule edit popover / sheet ────────────────────────────────────
function RuleEditor(props: { rule: ScheduleRule; pages: PageSummary[]; onChange: (r: ScheduleRule) => void; onDelete: () => void; onDone: () => void }) {
  const r = props.rule;
  const toggleDay = (day: number) => props.onChange({ ...r, days: r.days.includes(day) ? r.days.filter((x) => x !== day) : [...r.days, day].sort((a, b) => a - b) });
  return (
    <div className="pr-edit">
      <div className="pr-edit-head">
        <span className="sw" style={{ background: `var(--rule-${ruleColor(r.pageId)})` }} aria-hidden />
        <span className="nm">{ruleName(r)}</span>
        <Switch checked={r.enabled} onChange={(v) => props.onChange({ ...r, enabled: v })} label="Rule enabled" />
      </div>
      <div role="group" aria-label="Days" className="pr-days">
        {DAY_SHORT.map((label, i) => (
          <button key={label} type="button" aria-pressed={r.days.includes(i + 1)} aria-label={DAY_LONG[i]} onClick={() => toggleDay(i + 1)}>
            {label}
          </button>
        ))}
      </div>
      <div className="pr-times">
        <input className="ui-input" type="time" step={900} value={r.from} aria-label="From" onChange={(e) => e.target.value && props.onChange({ ...r, from: e.target.value })} />
        <span>–</span>
        <input className="ui-input" type="time" step={900} value={r.to} aria-label="To" onChange={(e) => e.target.value && props.onChange({ ...r, to: e.target.value })} />
      </div>
      <label className="ui-field">
        <span className="ui-label">Show page</span>
        <select className="ui-input" value={r.pageId} onChange={(e) => props.onChange({ ...r, pageId: e.target.value })}>
          {!props.pages.some((p) => p.id === r.pageId) && <option value={r.pageId}>{r.pageId} (unpublished)</option>}
          {props.pages.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
      {r.from === r.to && <p className="meta">Same start and end = all day.</p>}
      <div className="pr-edit-foot">
        <Button variant="danger" size="sm" onClick={props.onDelete}>
          Delete
        </Button>
        <span className="meta grow" style={{ textAlign: 'right' }}>
          Saves automatically
        </span>
        <Button variant="primary" size="sm" onClick={props.onDone}>
          Done
        </Button>
      </div>
    </div>
  );
}

// ── weekly timeline ─────────────────────────────────────────────────
type Drag = { id: string; mode: 'move' | 'from' | 'to'; x0: number; width: number; orig: ScheduleRule; moved: boolean } | { id: null; day: number; x0: number; width: number; left: number; from: number; to: number };

function Week(props: {
  rules: ScheduleRule[];
  quiet: Segment[];
  quietOn: boolean;
  pages: PageSummary[];
  editable: boolean;
  selected: string | null;
  onSelect: (id: string | null) => void;
  onChange: (r: ScheduleRule) => void;
  onCreate: (r: Omit<ScheduleRule, 'id' | 'pageId' | 'enabled'>) => void;
  editor: React.ReactNode;
}) {
  const [drag, setDrag] = useState<Drag | null>(null);
  const [preview, setPreview] = useState<{ day: number; from: number; to: number } | null>(null);
  const today = weekdayNow();
  const [now, setNow] = useState(minutesNow());
  useEffect(() => {
    const h = setInterval(() => setNow(minutesNow()), 60_000);
    return () => clearInterval(h);
  }, []);
  const name = (id: string) => props.pages.find((p) => p.id === id)?.name ?? id;
  const pct = (m: number) => `${(m / DAY_MIN) * 100}%`;

  const onTrackDown = (e: RPointerEvent<HTMLDivElement>, day: number) => {
    if (!props.editable || e.button !== 0 || (e.target as HTMLElement).closest('.pr-blk')) return;
    const box = e.currentTarget.getBoundingClientRect();
    const m = snap(((e.clientX - box.left) / box.width) * DAY_MIN);
    e.currentTarget.setPointerCapture(e.pointerId);
    setDrag({ id: null, day, x0: e.clientX, width: box.width, left: box.left, from: m, to: m });
    setPreview({ day, from: m, to: m });
  };
  const onBlkDown = (e: RPointerEvent<HTMLElement>, rule: ScheduleRule, seg: Segment) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    if (!props.editable) return props.onSelect(rule.id);
    const el = e.currentTarget as HTMLElement;
    const r = el.getBoundingClientRect();
    const track = el.parentElement!.getBoundingClientRect();
    const edge = 8;
    const mode = e.clientX - r.left < edge && !seg.cont ? 'from' : r.right - e.clientX < edge ? 'to' : 'move';
    el.setPointerCapture(e.pointerId);
    setDrag({ id: rule.id, mode, x0: e.clientX, width: track.width, orig: rule, moved: false });
  };
  const onMove = (e: RPointerEvent) => {
    if (!drag) return;
    const deltaMin = ((e.clientX - drag.x0) / drag.width) * DAY_MIN;
    if (drag.id === null) {
      const at = snap(((e.clientX - drag.left) / drag.width) * DAY_MIN);
      setPreview({ day: drag.day, from: Math.min(drag.from, at), to: Math.max(drag.from, at) });
      return;
    }
    if (Math.abs(e.clientX - drag.x0) < 3 && !drag.moved) return;
    const next = dragRule(drag.orig, drag.mode, deltaMin);
    if (!drag.moved) setDrag({ ...drag, moved: true });
    props.onChange({ ...drag.orig, ...next });
  };
  const onUp = () => {
    if (!drag) return;
    if (drag.id === null) {
      const p = preview;
      setPreview(null);
      // click without dragging = a one-hour block from the click position
      if (p) {
        const from = p.to - p.from < 15 ? Math.min(p.from, DAY_MIN - 60) : p.from;
        const to = p.to - p.from < 15 ? from + 60 : p.to;
        props.onCreate({ days: [p.day], from: toHhmm(from), to: toHhmm(to) });
      }
    } else if (!drag.moved) props.onSelect(drag.id === props.selected ? null : drag.id);
    setDrag(null);
  };

  return (
    <div className="pr-week" onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={() => (setDrag(null), setPreview(null))}>
      <div className="pr-axis" aria-hidden>
        {[0, 3, 6, 9, 12, 15, 18, 21, 24].map((h) => (
          <span key={h} style={{ left: pct(h * 60) }}>
            {h}
          </span>
        ))}
      </div>
      {DAY_SHORT.map((label, i) => {
        const day = i + 1;
        return (
          <div key={label} className="pr-row">
            <span className={`pr-day${day === today ? ' today' : ''}`}>
              {label}
              {day === today && <span className="tag">today</span>}
            </span>
            <div className="pr-track" onPointerDown={(e) => onTrackDown(e, day)} role="presentation">
              {props.quiet
                .filter((s) => s.day === day)
                .map((s, k) => (
                  <span key={`q${k}`} className={`pr-quiet${props.quietOn ? '' : ' soft'}`} style={{ left: pct(s.from), width: pct(s.to - s.from) }}>
                    {!s.cont && s.to - s.from >= 180 && day === today ? 'Quiet hours' : ''}
                  </span>
                ))}
              {[...props.rules]
                .reverse()
                .flatMap((r) => ruleSegments(r).filter((s) => s.day === day).map((s) => ({ r, s })))
                .map(({ r, s }) => {
                  const c = ruleColor(r.pageId);
                  return (
                    <button
                      key={`${r.id}-${s.cont}`}
                      type="button"
                      className={`pr-blk${r.enabled ? '' : ' off'}${props.selected === r.id ? ' sel' : ''}`}
                      style={{ left: pct(s.from), width: pct(Math.max(15, s.to - s.from)), background: `var(--rule-${c})`, color: c === 2 ? 'var(--on-rule-light)' : 'var(--on-rule)' }}
                      onPointerDown={(e) => onBlkDown(e, r, s)}
                      onKeyDown={(e) => e.key === 'Enter' && props.onSelect(r.id)}
                      aria-label={`${name(r.pageId)}, ${ruleName(r)}${r.enabled ? '' : ', off'}`}
                      title={`${name(r.pageId)} · ${r.from}–${r.to}`}
                    >
                      {props.selected === r.id && !s.cont ? `${r.from} – ${r.to}` : name(r.pageId)}
                    </button>
                  );
                })}
              {preview && preview.day === day && preview.to > preview.from && <span className="pr-ghost" style={{ left: pct(preview.from), width: pct(preview.to - preview.from) }}>{`${toHhmm(preview.from)} – ${toHhmm(preview.to)}`}</span>}
            </div>
          </div>
        );
      })}
      <div className="pr-now" aria-hidden style={{ left: `calc(56px + (100% - 56px) * ${now / DAY_MIN})` }}>
        <span>{toHhmm(now)}</span>
      </div>
      {props.editor}
    </div>
  );
}

// ── playlist ───────────────────────────────────────────────────────────
function Playlist(props: { d: DeviceF5; items: PlaylistItem[]; rotation: Rotation; pages: PageSummary[]; editable: boolean; onItems: (x: PlaylistItem[]) => void; onRotation: (r: Rotation) => void }) {
  const up = useQuery({ queryKey: ['upcoming', props.d.id], queryFn: () => api.upcoming(props.d.id, 24) });
  const [dragI, setDragI] = useState<number | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const name = (id: string) => props.pages.find((p) => p.id === id)?.name ?? `${id} (unpublished)`;
  const round = props.items.reduce((s, it) => s + (it.durationS ?? props.d.syncIntervalS), 0);
  const upItems = up.data?.items ?? [];
  const isNow = (i: number) => props.d.playlistIndex === i && props.d.targetPage?.reason === 'playlist';
  const sub = (it: PlaylistItem, i: number) => {
    if (isNow(i)) return upItems[0]?.until ? `Now · ${Math.max(1, Math.round((Date.parse(upItems[0].until) - Date.now()) / 60_000))} min left` : 'Now';
    const next = props.rotation === 'time' ? upItems.slice(1).find((u) => u.reason === 'playlist' && u.pageId === it.pageId) : null;
    return next ? `at ${fmtTime(next.at)}` : '';
  };
  const move = (from: number, to: number) => {
    if (to < 0 || to >= props.items.length || from === to) return;
    const out = [...props.items];
    const [x] = out.splice(from, 1);
    out.splice(to, 0, x!);
    props.onItems(out);
  };
  const available = props.pages.filter((p) => !props.items.some((i) => i.pageId === p.id));
  return (
    <section aria-label="Playlist" className="ui-card pr-card">
      <div className="pr-card-head">
        <div>
          <h2>Playlist</h2>
          <div className="meta">
            when no rule applies
            {props.items.length > 1 && props.rotation !== 'manual' ? ` · full round ${Math.round(round / 60)} min` : ''}
          </div>
        </div>
        <Segmented<Rotation>
          size="sm"
          label="Rotation"
          value={props.rotation}
          onChange={(r) => props.editable && props.onRotation(r)}
          options={[
            { value: 'manual', label: 'Manual' },
            { value: 'wake', label: 'On wake-up' },
            { value: 'time', label: 'By time' },
          ]}
        />
      </div>
      <p className="meta pr-hint">
        {props.rotation === 'manual' && 'Pages are switched by the display buttons and the web.'}
        {props.rotation === 'wake' && 'Each wake-up shows the next page; duration = how long the display then sleeps. On USB they rotate by duration.'}
        {props.rotation === 'time' && 'A page switches after its duration; the display wakes up for it.'}
      </p>
      {props.items.length === 0 ? (
        <p className="meta pr-hint">Empty playlist = all published pages in the order of the Pages list.</p>
      ) : (
        <ol className="pr-pl">
          {props.items.map((it, i) => (
            <li
              key={it.pageId}
              className={`pr-pl-item${isNow(i) ? ' now' : ''}${dragI === i ? ' dragging' : ''}`}
              draggable={props.editable}
              onDragStart={() => setDragI(i)}
              onDragOver={(e) => (e.preventDefault(), dragI !== null && dragI !== i && (move(dragI, i), setDragI(i)))}
              onDragEnd={() => setDragI(null)}
            >
              <GripVertical size={16} strokeWidth={1.8} className="grip" aria-hidden />
              <span className="txt">
                <span className="nm">{name(it.pageId)}</span>
                {sub(it, i) && <span className={`meta${isNow(i) ? ' live' : ''}`}>{sub(it, i)}</span>}
              </span>
              {props.editable && (
                <>
                  <MenuButton
                    size="sm"
                    label={durLabel(it.durationS)}
                    align="right"
                    items={DURATIONS.map((s) => ({ label: s == null ? 'Device interval' : durLabel(s), checked: it.durationS === s, onSelect: () => props.onItems(props.items.map((x, j) => (j === i ? { ...x, durationS: s } : x))) }))}
                  />
                  <span className="pr-pl-acts">
                    <IconButton size="sm" aria-label={`Move up: ${name(it.pageId)}`} onClick={() => move(i, i - 1)} disabled={i === 0}>
                      <ChevronUp size={16} strokeWidth={1.8} />
                    </IconButton>
                    <IconButton size="sm" aria-label={`Move down: ${name(it.pageId)}`} onClick={() => move(i, i + 1)} disabled={i === props.items.length - 1}>
                      <ChevronDown size={16} strokeWidth={1.8} />
                    </IconButton>
                    <IconButton size="sm" aria-label={`Remove from playlist: ${name(it.pageId)}`} onClick={() => props.onItems(props.items.filter((_, j) => j !== i))}>
                      <X size={16} strokeWidth={1.8} />
                    </IconButton>
                  </span>
                </>
              )}
            </li>
          ))}
        </ol>
      )}
      {props.editable && available.length > 0 && (
        <div className="ui-pop-anchor pr-add">
          <Button variant="ghost" icon={<Plus size={16} strokeWidth={1.8} />} onClick={() => setAddOpen((o) => !o)} aria-haspopup="menu" aria-expanded={addOpen}>
            Add a page to the playlist
          </Button>
          {addOpen && <Menu items={available.map((p) => ({ label: p.name, onSelect: () => props.onItems([...props.items, { pageId: p.id, durationS: null }]) }))} onClose={() => setAddOpen(false)} />}
        </div>
      )}
    </section>
  );
}

// ── Schedule ────────────────────────────────────────────────────────────
export function Program() {
  const { device, isAdmin, loading } = useAppState();
  if (loading) return <Skeleton h={420} style={{ borderRadius: 20 }} />;
  if (!device) return <EmptyState title="No display yet">The schedule is set per display. Add one under Device.</EmptyState>;
  return <ProgramFor key={device.id} d={device as DeviceF5} editable={isAdmin} />;
}

function ProgramFor({ d, editable }: { d: DeviceF5; editable: boolean }) {
  const toast = useToast();
  const route = useRoute();
  const mobile = useIsMobile();
  const auto = useAutosave(d);
  const pagesQ = useQuery({ queryKey: ['pages'], queryFn: api.pages });
  const pages = (pagesQ.data ?? []).filter((p) => p.published);
  const [rules, setRules] = useState<ScheduleRule[]>(d.rules);
  const [items, setItems] = useState<PlaylistItem[]>(d.playlist);
  const [rotation, setRotation] = useState<Rotation>(d.rotation);
  const [selected, setSelected] = useState<string | null>(null);
  const [view, setView] = useState<'week' | 'list'>('week');
  const [mDay, setMDay] = useState(weekdayNow());
  // switches and times: right away in the UI, the server after 600 ms
  const [opt, setOpt] = useState<DevicePatchF5>({});
  useEffect(() => setOpt({}), [d.quietSleep, d.quietStart, d.quietEnd, d.boardFirst]);
  const quietSleep = opt.quietSleep ?? d.quietSleep;
  const quietStart = opt.quietStart ?? d.quietStart;
  const quietEnd = opt.quietEnd ?? d.quietEnd;
  const boardFirst = opt.boardFirst ?? d.boardFirst;
  const setOption = (patch: DevicePatchF5) => {
    setOpt((o) => ({ ...o, ...patch }));
    auto.save(patch);
  };
  // take over from the server only while the user has nothing in progress
  useEffect(() => {
    if (!auto.busy()) {
      setRules(d.rules);
      setItems(d.playlist);
      setRotation(d.rotation);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [JSON.stringify(d.rules), JSON.stringify(d.playlist), d.rotation]);

  const commitRules = (next: ScheduleRule[]) => {
    setRules(next);
    auto.save({ rules: next });
  };
  const changeRule = (r: ScheduleRule) => commitRules(rules.map((x) => (x.id === r.id ? r : x)));
  const defaultPage = (pages.find((p) => !p.system) ?? pages[0])?.id;
  const createRule = (base: Omit<ScheduleRule, 'id' | 'pageId' | 'enabled'>, pageId = defaultPage) => {
    if (!pageId) return toast({ text: 'Publish at least one page first.', tone: 'error' });
    if (rules.length >= MAX_RULES) return toast({ text: `At most ${MAX_RULES} rules.`, tone: 'error' });
    const r: ScheduleRule = { id: newRuleId(), pageId, enabled: true, ...base };
    commitRules([...rules, r]);
    setSelected(r.id);
  };
  const deleteRule = (r: ScheduleRule) => {
    const before = rules;
    commitRules(rules.filter((x) => x.id !== r.id));
    setSelected(null);
    toast({ text: `Rule "${ruleName(r)}" deleted`, action: { label: 'Undo', run: () => commitRules(before) } });
  };

  // link from a page card: "Set a time in the schedule…" → a new rule with that page
  const prefill = route.query.get('rule');
  useEffect(() => {
    if (!prefill || !editable || !pagesQ.data) return;
    setQuery({ rule: null }, { replace: true });
    if (!pages.some((p) => p.id === prefill)) return void toast({ text: 'The page is not published – publish it first.', tone: 'error' });
    createRule({ days: [1, 2, 3, 4, 5], from: '07:00', to: '08:00' }, prefill);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefill, pagesQ.data]);

  useCommands(
    'schedule',
    () => (editable ? [{ id: 'rule-add', group: 'Actions', label: 'Add rule', keywords: 'schedule time', icon: <CalendarPlus size={18} strokeWidth={1.8} />, run: () => createRule({ days: [1, 2, 3, 4, 5], from: '07:00', to: '08:00' }) }] : []),
    [editable, rules.length, quietSleep, defaultPage],
  );

  const sel = rules.find((r) => r.id === selected) ?? null;
  const quiet = useMemo(() => quietSegments(quietStart, quietEnd), [quietStart, quietEnd]);
  const editor = sel && editable ? <RuleEditor rule={sel} pages={pages} onChange={changeRule} onDelete={() => deleteRule(sel)} onDone={() => setSelected(null)} /> : null;
  const selSeg = sel ? ruleSegments(sel)[0] : null;
  const dayRules = rules.filter((r) => ruleSegments(r).some((s) => s.day === mDay)).sort((a, b) => a.from.localeCompare(b.from));

  return (
    <>
      <header className="page-head">
        <div>
          <h1>Schedule</h1>
          <p className="meta" style={{ fontSize: 14, marginTop: 4 }}>
            What display {d.name} shows at which time. Messages and the board always come first.
          </p>
        </div>
        <div className="actions">
          <SaveState state={auto.state} />
          {editable && (
            <Button variant="primary" icon={<CalendarPlus size={16} strokeWidth={1.8} />} onClick={() => createRule(mobile ? { days: [mDay], from: '07:00', to: '08:00' } : { days: [1, 2, 3, 4, 5], from: '07:00', to: '08:00' })}>
              Add rule
            </Button>
          )}
        </div>
      </header>
      {!editable && <p className="meta">An admin edits the schedule – here it is read-only.</p>}

      {mobile ? (
        <section className="ui-card pr-card" aria-label="Rules of the day">
          <Segmented label="Day" value={String(mDay)} onChange={(v) => setMDay(Number(v))} options={DAY_SHORT.map((l, i) => ({ value: String(i + 1), label: l }))} size="sm" />
          {dayRules.length === 0 ? (
            <p className="meta pr-hint">{DAY_LONG[mDay - 1]}: the playlist runs all day{quietSleep ? ` (quiet hours ${quietStart}–${quietEnd})` : ''}.</p>
          ) : (
            <ul className="pr-list">
              {dayRules.map((r) => (
                <li key={r.id}>
                  <button type="button" className="pr-list-row" onClick={() => editable && setSelected(r.id)}>
                    <span className="sw" style={{ background: `var(--rule-${ruleColor(r.pageId)})` }} aria-hidden />
                    <span className="txt">
                      <span className="nm">{pages.find((p) => p.id === r.pageId)?.name ?? r.pageId}</span>
                      <span className="meta">
                        {ruleName(r)}
                        {r.enabled ? '' : ' · off'}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {sel && editable && (
            <Sheet title="Rule" onClose={() => setSelected(null)}>
              {editor}
            </Sheet>
          )}
        </section>
      ) : (
        <section aria-label="Weekly schedule" className="ui-card pr-card">
          <div className="pr-legend">
            <span className="item">
              <span className="sw play" aria-hidden />
              Playlist
            </span>
            {[...new Set(rules.map((r) => r.pageId))].slice(0, 5).map((id) => (
              <span key={id} className="item">
                <span className="sw" style={{ background: `var(--rule-${ruleColor(id)})` }} aria-hidden />
                {pages.find((p) => p.id === id)?.name ?? id}
              </span>
            ))}
            <span className="item">
              <span className="sw hatch" aria-hidden />
              Quiet hours{quietSleep ? ' · sleep' : ' · silence only'}
            </span>
            <span className="grow" />
            <Segmented
              size="sm"
              label="View"
              value={view}
              onChange={setView}
              options={[
                { value: 'week', label: 'Week' },
                { value: 'list', label: 'List' },
              ]}
            />
          </div>
          {view === 'week' ? (
            <>
              <Week
                rules={rules}
                quiet={quiet}
                quietOn={quietSleep}
                pages={pages}
                editable={editable}
                selected={selected}
                onSelect={setSelected}
                onChange={changeRule}
                onCreate={(b) => createRule(b)}
                editor={
                  editor && selSeg ? (
                    <div className="pr-pop" role="dialog" aria-label={`Rule ${ruleName(sel!)}`} style={{ top: 30 + selSeg.day * 46, left: `clamp(0px, calc(56px + (100% - 56px) * ${selSeg.from / DAY_MIN} - 20px), calc(100% - 340px))` }} onKeyDown={(e) => e.key === 'Escape' && setSelected(null)}>
                      {editor}
                    </div>
                  ) : null
                }
              />
              {editable && <p className="meta pr-hint">Drag in the grid to create a rule, drag an edge to stretch it, click to open it. When rules overlap, the one higher in the list wins.</p>}
            </>
          ) : (
            <RuleList rules={rules} pages={pages} editable={editable} onChange={commitRules} onOpen={(id) => (setView('week'), setSelected(id))} />
          )}
        </section>
      )}

      <div className="pr-cols">
        <Playlist
          d={d}
          items={items}
          rotation={rotation}
          pages={pages}
          editable={editable}
          onItems={(x) => (setItems(x), auto.save({ playlist: x }))}
          onRotation={(r) => (setRotation(r), auto.save({ rotation: r }))}
        />
        <section aria-label="Quiet hours and battery saver" className="pr-side">
          <div className="ui-card pr-card">
            <div className="pr-opt">
              <span className="ico" aria-hidden>
                <Moon size={18} strokeWidth={1.8} />
              </span>
              <div className="grow">
                <h2>Quiet hours</h2>
                <div className="meta">{quietSleep ? 'the display sleeps, no sounds or switching' : 'only no sounds; the display keeps refreshing'}</div>
              </div>
              <Switch checked={quietSleep} onChange={(v) => setOption({ quietSleep: v })} label="Quiet hours: display sleeps" disabled={!editable} />
            </div>
            <div className="pr-times">
              <input className="ui-input" type="time" value={quietStart} aria-label="Quiet hours from" disabled={!editable} onChange={(e) => e.target.value && setOption({ quietStart: e.target.value })} />
              <span>–</span>
              <input className="ui-input" type="time" value={quietEnd} aria-label="Quiet hours to" disabled={!editable} onChange={(e) => e.target.value && setOption({ quietEnd: e.target.value })} />
            </div>
          </div>
          <div className="ui-card pr-card">
            <div className="pr-opt">
              <span className="ico" aria-hidden>
                <BatteryMedium size={18} strokeWidth={1.8} />
              </span>
              <div className="grow">
                <h2>On battery</h2>
                <div className="meta">
                  refreshes every {Math.round(d.syncIntervalS / 60)} min{d.batterySaver ? ' · below 20 % battery half as often, below 10 % every 2 h' : ''}
                </div>
              </div>
              <a href={`${href('device')}`} className="pr-link">
                Edit
              </a>
            </div>
          </div>
          <div className="ui-card pr-card">
            <div className="pr-opt">
              <span className="ico" aria-hidden>
                <StickyNote size={18} strokeWidth={1.8} />
              </span>
              <div className="grow">
                <h2>Board comes first</h2>
                <div className="meta">While the board has notes, it is shown before the schedule. The buttons and "Show now" push it back for an hour; a new note brings it back right away.</div>
              </div>
              <Switch checked={boardFirst} onChange={(v) => setOption({ boardFirst: v })} label="Board comes first" disabled={!editable} />
            </div>
          </div>
        </section>
      </div>
    </>
  );
}

/** List of rules in order (when they overlap, the higher one wins). */
function RuleList(props: { rules: ScheduleRule[]; pages: PageSummary[]; editable: boolean; onChange: (r: ScheduleRule[]) => void; onOpen: (id: string) => void }) {
  const [dragI, setDragI] = useState<number | null>(null);
  const move = (from: number, to: number) => {
    if (to < 0 || to >= props.rules.length || from === to) return;
    const out = [...props.rules];
    const [x] = out.splice(from, 1);
    out.splice(to, 0, x!);
    props.onChange(out);
  };
  if (!props.rules.length) return <p className="meta pr-hint">No rules yet – the playlist runs all week.</p>;
  return (
    <ol className="pr-pl">
      {props.rules.map((r, i) => (
        <li key={r.id} className={`pr-pl-item${dragI === i ? ' dragging' : ''}`} draggable={props.editable} onDragStart={() => setDragI(i)} onDragOver={(e) => (e.preventDefault(), dragI !== null && dragI !== i && (move(dragI, i), setDragI(i)))} onDragEnd={() => setDragI(null)}>
          <GripVertical size={16} strokeWidth={1.8} className="grip" aria-hidden />
          <span className="sw" style={{ background: `var(--rule-${ruleColor(r.pageId)})` }} aria-hidden />
          <button type="button" className="txt pr-open" onClick={() => props.onOpen(r.id)}>
            <span className="nm">{props.pages.find((p) => p.id === r.pageId)?.name ?? r.pageId}</span>
            <span className="meta">
              {ruleName(r)}
              {r.enabled ? '' : ' · off'}
            </span>
          </button>
          {props.editable && (
            <span className="pr-pl-acts" style={{ opacity: 1 }}>
              <IconButton size="sm" aria-label="Move up" onClick={() => move(i, i - 1)} disabled={i === 0}>
                <ChevronUp size={16} strokeWidth={1.8} />
              </IconButton>
              <IconButton size="sm" aria-label="Move down" onClick={() => move(i, i + 1)} disabled={i === props.rules.length - 1}>
                <ChevronDown size={16} strokeWidth={1.8} />
              </IconButton>
            </span>
          )}
        </li>
      ))}
    </ol>
  );
}

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Image as ImageIcon, Info, Monitor, StickyNote } from 'lucide-react';
import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent } from 'react';
import { api, type Color, type Dither, type Duration, type ImageSpec, type Template, type TextSpec } from '../api';
import { useAppState } from '../app-state';
import { playJingle, SoundPicker, type SoundValue } from '../components/SoundPicker';
import { JINGLE_IDS, JINGLES, type JingleId } from '@inkhub/protocol';
import { MenuButton } from '../ui/Menu';
import { fmtDateTime } from '../format';
import { Button } from '../ui/Button';
import { ChoiceChips, PaletteSwatches, Segmented } from '../ui/Choice';
import { Dialog, Sheet } from '../ui/Dialog';
import { DeviceFrame } from '../ui/DeviceFrame';
import { modKey } from '../ui/keyboard';
import { PANEL_COLORS, panelHex } from '../ui/panel';
import { useToast } from '../ui/Toast';
import { useIsMobile } from '../ui/useMedia';

/**
 * "Send to display" dialog (REDESIGN 4.3): a note on the board, a full-screen message
 * or a photo; live preview from the server, one sentence on what will happen, ⌘↵ sends.
 */

const TEXT_MAX = 600;
type Mode = 'board' | 'screen' | 'photo';
type DurationChoice = '15' | '60' | 'evening' | 'ack' | 'manual';

const DURATIONS: { value: DurationChoice; label: string }[] = [
  { value: '15', label: '15 min' },
  { value: '60', label: '1 hour' },
  { value: 'evening', label: 'Until evening' },
  { value: 'ack', label: 'Until confirmed' },
  { value: 'manual', label: 'Until I cancel' },
];

const TEMPLATES: { value: Template; label: string; band: Color | null }[] = [
  { value: 'plain', label: 'Plain', band: null },
  { value: 'important', label: 'Important', band: 'red' },
  { value: 'notice', label: 'Notice', band: 'yellow' },
  { value: 'reminder', label: 'Reminder', band: 'blue' },
];

const DITHERS: { value: Dither; label: string }[] = [
  { value: 'floyd-steinberg', label: 'Floyd–Steinberg' },
  { value: 'atkinson', label: 'Atkinson (lighter)' },
  { value: 'jarvis', label: 'Jarvis' },
  { value: 'bayer8', label: 'Bayer (grid)' },
  { value: 'none', label: 'No dithering' },
];

export function toDuration(d: DurationChoice, schedule: string, sound: SoundValue): Duration {
  const out: Duration = sound === 'default' ? {} : { sound };
  if (d === '15' || d === '60') out.duration_min = Number(d);
  else out.until = d;
  if (schedule) out.starts_at = new Date(schedule).toISOString();
  return out;
}

/** One sentence for the footer: what happens after sending. */
export function summarize(mode: Mode, d: DurationChoice, schedule: string): string {
  if (mode === 'board') return 'The note is added to the board and stays until someone marks it as done.';
  const when = schedule ? `At ${fmtDateTime(new Date(schedule).toISOString())} it takes over the display` : 'It takes over the display right away';
  switch (d) {
    case '15':
      return `${when} for 15 minutes, then the playlist returns.`;
    case '60':
      return `${when} for an hour, then the playlist returns.`;
    case 'evening':
      return `${when} until evening, then the playlist returns.`;
    case 'ack':
      return `${when} until someone confirms it with the green button, then the playlist returns.`;
    case 'manual':
      return `${when} until you cancel it on Home.`;
  }
}

/** Server preview with a ~400 ms delay. */
function useServerPreview(key: string, enabled: boolean, load: () => Promise<string>) {
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    const t = setTimeout(() => {
      loadRef
        .current()
        .then((u) => {
          if (!alive) return URL.revokeObjectURL(u);
          setError(null);
          setUrl((old) => {
            if (old) URL.revokeObjectURL(old);
            return u;
          });
        })
        .catch((e: Error) => alive && setError(e.message));
    }, 400);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [key, enabled]);
  return { url, error };
}

// the draft and the last mode are remembered (in case the dialog is closed by mistake)
const store = {
  get<T>(k: string, fallback: T): T {
    try {
      const v = localStorage.getItem(k);
      return v === null ? fallback : (JSON.parse(v) as T);
    } catch {
      return fallback;
    }
  },
  set(k: string, v: unknown) {
    try {
      if (v === null || v === '') localStorage.removeItem(k);
      else localStorage.setItem(k, JSON.stringify(v));
    } catch {
      /* private window */
    }
  },
};

function TemplateCards(props: { value: Template; onChange: (t: Template) => void }) {
  return (
    <div className="ui-field">
      <span className="ui-label" id="tpl-label">
        Style
      </span>
      <div role="radiogroup" aria-labelledby="tpl-label" className="cmp-tpls">
        {TEMPLATES.map((t) => (
          <button key={t.value} type="button" role="radio" aria-checked={props.value === t.value} className="cmp-tpl" onClick={() => props.onChange(t.value)}>
            <span className="mini" style={{ background: panelHex('white') }}>
              {t.band && <span className="band" style={{ background: panelHex(t.band) }} />}
              <span className="l1" style={{ background: panelHex('black') }} />
              <span className="l2" style={{ background: panelHex('black') }} />
            </span>
            <span className="lbl">{t.label}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

export function Composer(props: { onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const mobile = useIsMobile();
  const { device } = useAppState();
  const [mode, setModeState] = useState<Mode>(() => store.get<Mode>('inkhub-send-mode', 'board'));
  const setMode = (m: Mode) => {
    setModeState(m);
    store.set('inkhub-send-mode', m);
  };
  const [text, setTextState] = useState(() => store.get('inkhub-send-draft', ''));
  const setText = (t: string) => {
    setTextState(t);
    store.set('inkhub-send-draft', t);
  };
  const [template, setTemplate] = useState<Template>('plain');
  const [color, setColor] = useState<Color>('black');
  const [background, setBackground] = useState<Color>('white');
  const [duration, setDuration] = useState<DurationChoice>('60');
  const [later, setLater] = useState(false);
  const [schedule, setSchedule] = useState('');
  const [sound, setSound] = useState<SoundValue>('default');
  const [image, setImage] = useState<{ id: string; name: string; size: number } | null>(null);
  const [fit, setFit] = useState<'cover' | 'contain'>('cover');
  const [dither, setDither] = useState<Dither>('floyd-steinberg');
  const [caption, setCaption] = useState('');
  const [palette, setPalette] = useState<'perceived' | 'ideal'>('perceived');
  const [dragging, setDragging] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const quick = useQuery({ queryKey: ['quick'], queryFn: api.quickMessages });
  const board = useQuery({ queryKey: ['board'], queryFn: api.board });
  const boardKey = (board.data?.messages ?? []).map((m) => m.id).join('-') || 'empty';

  const textSpec: TextSpec = { text: text.trim() || 'Message text', template, color, background, align: 'center', size: 'auto' };
  const imageSpec: ImageSpec | null = image ? { imageId: image.id, fit, dither, caption: caption.trim() || undefined } : null;
  const preview = useServerPreview(
    JSON.stringify([mode, mode === 'photo' ? imageSpec : textSpec]),
    mode === 'screen' || (mode === 'photo' && !!imageSpec),
    () => (mode === 'photo' ? api.messagePreview({ kind: 'image', ...imageSpec! }) : api.messagePreview({ kind: 'text', ...textSpec })),
  );

  const upload = useMutation({
    mutationFn: (f: File) => api.uploadImage(f),
    onSuccess: (r, f) => setImage({ id: r.id, name: f.name, size: f.size }),
  });
  const pickFile = (f: File | undefined | null) => {
    if (f && f.type.startsWith('image/')) {
      setMode('photo');
      upload.mutate(f);
    }
  };

  // PWA share target: a photo or text shared from another app (the service worker stored it in the cache)
  useEffect(() => {
    if (!window.location.hash.includes('shared=1') || !('caches' in window)) return;
    void (async () => {
      const cache = await caches.open('inkhub-share');
      const metaRes = await cache.match('/__share/meta');
      if (metaRes) {
        const meta = (await metaRes.json()) as { title: string; text: string; url: string; file: { name: string; type: string } | null };
        if (meta.file) {
          const blob = await (await cache.match('/__share/file'))?.blob();
          if (blob) pickFile(new File([blob], meta.file.name, { type: meta.file.type }));
        } else {
          setText([meta.title, meta.text, meta.url].filter(Boolean).join(' ').trim().slice(0, TEXT_MAX));
        }
        await cache.delete('/__share/meta');
        await cache.delete('/__share/file');
      }
      window.history.replaceState(null, '', '#/?send=1');
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const scheduleIso = later ? schedule : '';
  const send = useMutation({
    mutationFn: async () => {
      const dur = toDuration(duration, scheduleIso, sound);
      if (mode === 'photo') return (await api.sendMessage({ kind: 'image', ...imageSpec!, ...dur })).display_eta.text;
      if (mode === 'board') return (await api.boardAdd(text.trim(), sound === 'default' ? undefined : sound)).display_eta.text;
      return (await api.sendMessage({ kind: 'text', ...textSpec, text: text.trim(), ...dur })).display_eta.text;
    },
    onSuccess: (eta) => {
      void qc.invalidateQueries({ queryKey: ['messages'] });
      void qc.invalidateQueries({ queryKey: ['board'] });
      void qc.invalidateQueries({ queryKey: ['devices'] });
      void qc.invalidateQueries({ queryKey: ['upcoming'] });
      if (mode !== 'photo') setText('');
      toast({ text: `${mode === 'board' ? 'Note added' : later ? 'Scheduled' : 'Sent'} · ${eta}` });
      props.onClose();
    },
  });

  const canSend =
    !send.isPending && (mode === 'photo' ? !!imageSpec && !upload.isPending : text.trim().length > 0 && text.length <= TEXT_MAX) && (!later || !!schedule);
  const submit = () => canSend && send.mutate();
  const sendLabel = mode === 'board' ? 'Add to board' : later ? 'Schedule' : 'Send to display';

  const header = (
    <Segmented<Mode>
      label="What to send"
      value={mode}
      onChange={setMode}
      options={[
        { value: 'board', label: <><StickyNote size={16} strokeWidth={1.8} />Note on the board</> },
        { value: 'screen', label: <><Monitor size={16} strokeWidth={1.8} />Full screen</> },
        { value: 'photo', label: <><ImageIcon size={16} strokeWidth={1.8} />Photo</> },
      ]}
    />
  );

  const form = (
    <div className="cmp-form">
      {mode !== 'photo' && (
        <div className="ui-field">
          <span className="cmp-row-label">
            <label className="ui-label" htmlFor="cmp-text">
              Text
            </label>
            <span className={`mono meta${text.length > TEXT_MAX ? ' cmp-over' : ''}`}>
              {text.length} / {TEXT_MAX}
            </span>
          </span>
          <textarea
            id="cmp-text"
            data-autofocus
            className="ui-input cmp-text"
            rows={3}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="What should the display show…"
            aria-invalid={text.length > TEXT_MAX}
          />
          {(quick.data?.length ?? 0) > 0 && (
            <div className="ui-chips" aria-label="Quick messages">
              {quick.data!.map((q) => (
                <button key={q.id} type="button" className="ui-chip soft" onClick={() => setText(q.text)}>
                  {q.text}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {mode === 'board' && (
        <div className="cmp-note">
          <Info size={18} strokeWidth={1.8} aria-hidden />
          <p>The note stays on the board until someone marks it as done – here, on a phone or with a double press of the green button. Up to 6 fit; after that the oldest one is marked as done on its own. The font adapts to the number of notes.</p>
        </div>
      )}

      {mode === 'screen' && (
        <>
          {!mobile && <TemplateCards value={template} onChange={setTemplate} />}
          <div className="cmp-inline">
            <div className="ui-field">
              <span className="ui-label">Text color</span>
              <PaletteSwatches label="Text color" value={color} onChange={setColor} colors={PANEL_COLORS.map((c) => ({ ...c, hex: panelHex(c.value) }))} />
            </div>
            <div className="ui-field">
              <span className="ui-label">Background</span>
              <PaletteSwatches label="Background" value={background} onChange={setBackground} colors={PANEL_COLORS.map((c) => ({ ...c, hex: panelHex(c.value) }))} />
            </div>
          </div>
        </>
      )}

      {mode === 'photo' && (
        <>
          <input ref={fileRef} type="file" accept="image/*" hidden onChange={(e) => pickFile(e.target.files?.[0])} />
          {image ? (
            <div className="cmp-file">
              {preview.url && <img src={preview.url} alt="" className="th" />}
              <div className="grow">
                <div style={{ fontWeight: 550 }}>{image.name}</div>
                <div className="meta">{(image.size / 1024 / 1024).toFixed(1)} MB</div>
              </div>
              <Button size="sm" onClick={() => fileRef.current?.click()}>
                Another photo
              </Button>
            </div>
          ) : (
            <button
              type="button"
              className={`cmp-drop${dragging ? ' on' : ''}`}
              onClick={() => fileRef.current?.click()}
              onDragOver={(e: DragEvent) => (e.preventDefault(), setDragging(true))}
              onDragLeave={() => setDragging(false)}
              onDrop={(e: DragEvent) => {
                e.preventDefault();
                setDragging(false);
                pickFile(e.dataTransfer.files[0]);
              }}
            >
              <ImageIcon size={22} strokeWidth={1.8} aria-hidden />
              <span style={{ fontWeight: 550 }}>{upload.isPending ? 'Uploading…' : 'Choose a photo'}</span>
              <span className="meta">or drag it here or paste it ({modKey('V')}) · JPEG, PNG, WebP, max. 20 MB</span>
            </button>
          )}
          {upload.isError && <p className="cmp-err">{(upload.error as Error).message}</p>}
          {image && (
            <>
              <div className="ui-field">
                <span className="ui-label">Fit</span>
                <Segmented label="Fit" value={fit} onChange={setFit} options={[{ value: 'cover', label: 'Fill (crops)' }, { value: 'contain', label: 'Whole photo' }]} />
              </div>
              <div className="ui-field">
                <span className="ui-label">Dithering</span>
                <ChoiceChips label="Dithering" value={dither} onChange={setDither} options={DITHERS} />
              </div>
              <div className="ui-field">
                <label className="ui-label" htmlFor="cmp-caption">
                  Caption <span className="meta">(optional)</span>
                </label>
                <input id="cmp-caption" className="ui-input" value={caption} maxLength={120} onChange={(e) => setCaption(e.target.value)} />
              </div>
            </>
          )}
        </>
      )}

      {mobile && (
        <div className="cmp-mchips" aria-label="Options">
          {mode === 'screen' && (
            <MenuButton size="sm" label={TEMPLATES.find((t) => t.value === template)!.label} items={TEMPLATES.map((t) => ({ label: t.label, checked: t.value === template, onSelect: () => setTemplate(t.value) }))} />
          )}
          {mode !== 'board' && (
            <MenuButton size="sm" label={DURATIONS.find((x) => x.value === duration)!.label} items={DURATIONS.map((x) => ({ label: x.label, checked: x.value === duration, onSelect: () => setDuration(x.value) }))} />
          )}
          {mode !== 'board' && (
            <MenuButton size="sm" label={later ? 'Schedule' : 'Now'} items={[{ label: 'Now', checked: !later, onSelect: () => setLater(false) }, { label: 'Schedule…', checked: later, onSelect: () => setLater(true) }]} />
          )}
          <MenuButton
            size="sm"
            label={sound === 'default' ? 'Sound' : sound === 'none' ? 'No sound' : JINGLES[sound as JingleId]?.label ?? 'Sound'}
            items={[{ label: 'Display default', checked: sound === 'default', onSelect: () => setSound('default') }, { label: 'No sound', checked: sound === 'none', onSelect: () => setSound('none') }, ...JINGLE_IDS.map((j) => ({ label: JINGLES[j].label, checked: sound === j, onSelect: () => (setSound(j), playJingle(j)) }))]}
          />
          {later && <input className="ui-input" style={{ height: 36 }} type="datetime-local" aria-label="Date and time" value={schedule} onChange={(e) => setSchedule(e.target.value)} />}
        </div>
      )}

      {mode !== 'board' && !mobile && (
        <div className="ui-field">
          <span className="ui-label">How long</span>
          <ChoiceChips label="How long" value={duration} onChange={setDuration} options={DURATIONS} />
        </div>
      )}

      {!mobile && <div className="cmp-inline cmp-last">
        {mode !== 'board' && (
          <div className="ui-field">
            <span className="ui-label">When</span>
            <span style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <Segmented label="When" value={later ? 'later' : 'now'} onChange={(v) => setLater(v === 'later')} options={[{ value: 'now', label: 'Now' }, { value: 'later', label: 'Schedule' }]} />
              {later && <input className="ui-input" style={{ height: 36, width: 'auto' }} type="datetime-local" aria-label="Date and time" value={schedule} onChange={(e) => setSchedule(e.target.value)} />}
            </span>
          </div>
        )}
        <SoundPicker value={sound} onChange={setSound} label="Sound" />
      </div>}
      {send.isError && <p className="cmp-err" role="alert">{(send.error as Error).message}</p>}
    </div>
  );

  const pv = (
    <div className="cmp-preview">
      <div className="cmp-pv-head">
        <span className="t">
          <span className={`ui-dot ${preview.error ? 'danger' : 'warn'}`} aria-hidden />
          {mode === 'board' ? 'Board now' : 'Live preview from the server'}
        </span>
        <span>exactly as on the Spectra 6 panel</span>
      </div>
      <DeviceFrame
        size="hero"
        alt="Preview as on the display"
        src={mode === 'board' ? `/api/board/preview.png?v=${boardKey}&palette=${palette}` : mode === 'photo' && !imageSpec ? null : preview.url}
      />
      <div className="cmp-pv-foot">
        <span>{preview.error ?? (mode === 'board' ? 'The new note joins these.' : 'The preview refreshes shortly after a change.')}</span>
        {mode === 'board' && (
          <button type="button" className="ui-btn ghost sm" onClick={() => setPalette((p) => (p === 'ideal' ? 'perceived' : 'ideal'))}>
            {palette === 'ideal' ? 'As on the panel' : 'Ideal colors'}
          </button>
        )}
      </div>
    </div>
  );

  const footer = (
    <>
      <span className="say">{summarize(mode, duration, scheduleIso)}</span>
      <Button variant="ghost" onClick={props.onClose}>
        Cancel
      </Button>
      <Button variant="primary" kbd={mobile ? undefined : modKey('↵')} onClick={submit} disabled={!canSend}>
        {send.isPending ? 'Sending…' : sendLabel}
      </Button>
    </>
  );

  const onPaste = (e: ClipboardEvent) => {
    const f = [...e.clipboardData.files].find((x) => x.type.startsWith('image/'));
    if (f) {
      e.preventDefault();
      pickFile(f);
    }
  };

  const title = device ? (
    <span className="cmp-title">
      Send to display
      <span className="meta cmp-sub">
        <span className={`ui-dot ${device.online ? 'live' : 'warn'}`} aria-hidden />
        {device.name} · {device.displayEta.text}
      </span>
    </span>
  ) : (
    'Send to display'
  );

  if (mobile)
    return (
      <Sheet title={title} onClose={props.onClose} onSubmit={submit} full footer={footer}>
        <div onPaste={onPaste} className="cmp-mobile">
          {header}
          {form}
          {pv}
        </div>
      </Sheet>
    );
  return (
    <Dialog title={title} headerExtra={header} onClose={props.onClose} onSubmit={submit} size="wide" flush footer={footer}>
      <div className="cmp-body" onPaste={onPaste}>
        {form}
        {pv}
      </div>
    </Dialog>
  );
}

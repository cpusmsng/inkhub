import { useMutation, useQuery } from '@tanstack/react-query';
import { CircleAlert, CircleCheck, Info } from 'lucide-react';
import { useRef, useState } from 'react';
import { api, type PageTemplateInfo } from '../api';
import { href } from '../router';
import { Button } from '../ui/Button';
import { Segmented } from '../ui/Choice';
import { Dialog, Sheet } from '../ui/Dialog';
import { DeviceFrame, readPalette } from '../ui/DeviceFrame';
import { useIsMobile } from '../ui/useMedia';

/** Blank page template (`prazdna` = id from before the English templates). */
const isBlank = (id: string | undefined) => !id || id === 'blank' || id === 'prazdna';

/** A template's "what it needs" with a status (calendar connected …). */
function useNeedStatus() {
  const cals = useQuery({ queryKey: ['calendars'], queryFn: api.calendars, staleTime: 60_000 });
  return (need: string): { tone: 'ok' | 'warn' | 'info'; text: string; link?: { label: string; href: string } } => {
    if (/^(calendar|kalend)/i.test(need)) {
      const n = cals.data?.calendars.length ?? 0;
      return n ? { tone: 'ok', text: `Calendar: ${n === 1 ? '1 calendar' : `${n} calendars`} connected` } : { tone: 'warn', text: 'No calendar connected yet', link: { label: 'Connect a calendar', href: href('sources') } };
    }
    return { tone: 'info', text: need };
  };
}

export function NewPageDialog(props: { onClose: () => void; onCreated: (id: string) => void; initialTemplate?: string }) {
  const mobile = useIsMobile();
  const q = useQuery({ queryKey: ['page-templates'], queryFn: api.pageTemplates, staleTime: 60_000 });
  const [name, setName] = useState('');
  const [portrait, setPortrait] = useState(false);
  const [pick, setPick] = useState<string>(props.initialTemplate ?? 'blank');
  const importRef = useRef<HTMLInputElement>(null);
  const needStatus = useNeedStatus();
  const palette = readPalette();
  const list = q.data ?? [];
  const t: PageTemplateInfo | undefined = list.find((x) => x.id === pick) ?? list[0];

  const create = useMutation({
    mutationFn: async () => {
      if (!t || isBlank(t.id)) return api.createPage({ name: name.trim() || 'New page', orientation: portrait ? 'portrait' : 'landscape' });
      const full = await api.pageTemplate(t.id);
      return api.createPage({ ...full.page, name: name.trim() || t.name });
    },
    onSuccess: (r) => props.onCreated(r.id),
  });
  const importPage = useMutation({
    mutationFn: async (file: File) => api.createPage(JSON.parse(await file.text()) as Record<string, unknown>),
    onSuccess: (r) => props.onCreated(r.id),
  });
  const submit = () => !create.isPending && create.mutate();
  const err = (create.error ?? importPage.error ?? q.error) as Error | null;

  const body = (
    <div className="np-body">
      <div className="np-left">
        <div className="np-name">
          <div className="ui-field grow">
            <label className="ui-label" htmlFor="np-name">
              Name
            </label>
            <input
              id="np-name"
              data-autofocus
              className="ui-input"
              value={name}
              maxLength={120}
              placeholder={t && !isBlank(t.id) ? t.name : 'New page'}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), submit())}
            />
          </div>
          {(!t || isBlank(t.id)) && (
            <Segmented
              label="Orientation"
              value={portrait ? 'p' : 'l'}
              onChange={(v) => setPortrait(v === 'p')}
              options={[
                { value: 'l', label: <><span className="np-orient l" aria-hidden />Landscape</> },
                { value: 'p', label: <><span className="np-orient p" aria-hidden />Portrait</> },
              ]}
            />
          )}
        </div>
        <div className="ui-field">
          <span className="ui-label" id="np-tpl">
            Start from
          </span>
          <div role="radiogroup" aria-labelledby="np-tpl" className="np-tpls">
            {list.map((x) => (
              <button key={x.id} type="button" role="radio" aria-checked={x.id === t?.id} className="np-tpl" onClick={() => setPick(x.id)}>
                <DeviceFrame size="thumb" alt="" src={`/api/page-templates/${x.id}/preview.png?palette=${palette}`} portrait={x.orientation === 'portrait'} style={{ width: 64, flex: 'none' }} />
                <span className="txt">
                  <span className="nm">{x.name}</span>
                  <span className="meta">{x.description}</span>
                </span>
              </button>
            ))}
          </div>
          <div className="np-more">
            More:
            <button type="button" className="home-link" onClick={() => importRef.current?.click()}>
              Import JSON
            </button>
            <span className="meta">· Insert My widgets in the editor (Elements tab)</span>
            <input ref={importRef} type="file" accept="application/json,.json" hidden onChange={(e) => (e.target.files?.[0] && importPage.mutate(e.target.files[0]), (e.target.value = ''))} />
          </div>
        </div>
      </div>
      {t && (
        <aside className="np-right">
          <div className="ui-desk np-desk">
            <DeviceFrame size="hero" alt={`Preview of template ${t.name}`} src={`/api/page-templates/${t.id}/preview.png?palette=${palette}`} portrait={t.orientation === 'portrait' || (isBlank(t.id) && portrait)} />
          </div>
          <div>
            <h2 className="np-title">{t.name}</h2>
            <p className="np-desc">{t.description} The preview uses your data.</p>
          </div>
          {t.needs.length > 0 && (
            <ul className="np-needs">
              {t.needs.map((n) => {
                const s = needStatus(n);
                return (
                  <li key={n} className={s.tone}>
                    {s.tone === 'ok' ? <CircleCheck size={16} strokeWidth={1.8} /> : s.tone === 'warn' ? <CircleAlert size={16} strokeWidth={1.8} /> : <Info size={16} strokeWidth={1.8} />}
                    <span>
                      {s.text}
                      {s.link && (
                        <>
                          {' · '}
                          <a href={s.link.href} onClick={props.onClose}>
                            {s.link.label}
                          </a>
                        </>
                      )}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </aside>
      )}
      {err && <p className="cmp-err" role="alert">{err.message}</p>}
    </div>
  );

  const footer = (
    <>
      <span className="say">The page is created as a draft – it goes to the display only after you publish it.</span>
      <Button variant="ghost" onClick={props.onClose}>
        Cancel
      </Button>
      <Button variant="primary" kbd={mobile ? undefined : '↵'} onClick={submit} disabled={create.isPending || !q.data}>
        {create.isPending ? 'Creating…' : 'Create and edit'}
      </Button>
    </>
  );
  return mobile ? (
    <Sheet title="New page" onClose={props.onClose} onSubmit={submit} footer={footer} full>
      {body}
    </Sheet>
  ) : (
    <Dialog title="New page" size="wide" onClose={props.onClose} onSubmit={submit} footer={footer}>
      {body}
    </Dialog>
  );
}

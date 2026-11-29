import { DataSource, Element, type Page } from '@inkhub/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { api, type MyWidget } from '../api';
import { moved, newId, pageSize, rotatedBox, unionBox, ELEMENT_LABEL } from './model';
import { ops, useEditor } from './store';
import { askConfirm, askText, notify } from '../ui/imperative';

/**
 * "My widgets": a selection or group is saved on the server as a
 * reusable widget together with the sources its bindings refer to. It is inserted
 * with new ids in the center of the visible canvas area; missing sources are added to the page.
 */

/** Page sources whose name appears in the elements as the start of a path (`weather.` …). */
function referencedSources(els: Element[], sources: Page['sources']): Page['sources'] {
  const json = JSON.stringify(els);
  return Object.fromEntries(Object.entries(sources).filter(([id]) => new RegExp(`(^|[^\\w.])${id}[.[]`).test(json)));
}

/** Saves the selected elements; used by the button and the context menu (also called outside EditorCtx). */
export function useSaveWidget() {
  const qc = useQueryClient();
  return async (els: Element[], pageSources: Page['sources']) => {
    if (!els.length) return;
    const box = unionBox(els.map(rotatedBox))!;
    const def = els.length === 1 ? els[0]!.name || ELEMENT_LABEL[els[0]!.type] : `Widget (${els.length} elements)`;
    const name = await askText({ title: 'Save as my widget', label: 'Widget name', value: def });
    if (!name) return;
    const elements = els.map((e) => moved(e, -Math.floor(box.x), -Math.floor(box.y)));
    try {
      await api.saveWidget({ name: name.slice(0, 80), elements, sources: referencedSources(els, pageSources), w: Math.ceil(box.w), h: Math.ceil(box.h) });
      void qc.invalidateQueries({ queryKey: ['widgets'] });
    } catch (e) {
      notify(`Could not save the widget: ${(e as Error).message}`);
    }
  };
}

export function MyWidgetsButton() {
  const ed = useEditor();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const save = useSaveWidget();
  const q = useQuery({ queryKey: ['widgets'], queryFn: api.widgets, enabled: open });
  const done = () => void qc.invalidateQueries({ queryKey: ['widgets'] });
  const rename = useMutation({ mutationFn: (w: { id: string; name: string }) => api.renameWidget(w.id, w.name), onSuccess: done, onError: (e) => notify((e as Error).message) });
  const remove = useMutation({ mutationFn: (id: string) => api.deleteWidget(id), onSuccess: done, onError: (e) => notify((e as Error).message) });

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !(e.target as HTMLElement).closest?.('.mw-anchor') && setOpen(false);
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [open]);

  const insert = (w: MyWidget) => {
    const page = ed.state.page;
    const parsed = w.elements.map((e) => Element.safeParse(e)).filter((r) => r.success).map((r) => r.data);
    if (!parsed.length) return void notify('The widget is damaged or from a newer editor version.');
    // new element and group ids; several ungrouped elements = one new group (moves together)
    let els = ops.clone(parsed, 0);
    if (els.length > 1 && els.every((e) => !e.groupId)) {
      const g = newId('g');
      els = els.map((e) => ({ ...e, groupId: g }));
    }
    const { width: W, height: H } = pageSize(page);
    const c = ed.viewCenter();
    const dx = Math.round(Math.max(0, Math.min(W - w.w, c.x - w.w / 2)));
    const dy = Math.round(Math.max(0, Math.min(H - w.h, c.y - w.h / 2)));
    els = els.map((e) => moved(e, dx, dy));
    // add missing sources; a page source with the same name takes precedence
    const sources = { ...page.sources };
    for (const [id, src] of Object.entries(w.sources)) {
      const r = DataSource.safeParse(src);
      if (!sources[id] && r.success) sources[id] = r.data;
    }
    ed.change(ops.add({ ...page, sources }, els), { select: els.map((e) => e.id) });
    setOpen(false);
  };

  return (
    <div className="pop-anchor mw-anchor">
      <button type="button" className="btn small" onClick={() => setOpen((v) => !v)} title="My widgets: saved groups of elements">
        My widgets
      </button>
      {open && (
        <div className="pop pop-right mw-pop">
          <button type="button" className="pop-item" onClick={() => void save(ed.selectedEls, ed.state.page.sources)} disabled={!ed.selectedEls.length}>
            <span className="grow">{ed.selectedEls.length ? `Save selection (${ed.selectedEls.length}) as widget` : 'Select the elements you want to save'}</span>
          </button>
          <div className="pop-sep" />
          {q.isLoading && <p className="small muted pad">Loading…</p>}
          {q.isError && <p className="err small pad">{(q.error as Error).message}</p>}
          {q.data?.length === 0 && <p className="small muted pad">No widgets yet. Select elements (data bindings included) and save them.</p>}
          {q.data?.map((w) => (
            <div key={w.id} className="mw-item">
              <button type="button" className="mw-thumb" onClick={() => insert(w)} title="Insert into the page">
                <img src={`/api/widgets/${w.id}/preview.png?palette=ideal&v=${encodeURIComponent(w.updatedAt)}`} alt={w.name} loading="lazy" />
              </button>
              <div className="stack-xs">
                <strong className="ellipsis small">{w.name}</strong>
                <span className="small muted">
                  {w.elements.length} {w.elements.length === 1 ? 'element' : 'elements'}
                  {Object.keys(w.sources).length ? ` · sources: ${Object.keys(w.sources).join(', ')}` : ''}
                </span>
                <div className="mw-actions">
                  <button type="button" className="btn small primary" onClick={() => insert(w)}>
                    Insert
                  </button>
                  <button type="button" className="btn small" onClick={() => void askText({ title: 'Rename widget', label: 'New name', value: w.name }).then((name) => name && name !== w.name && rename.mutate({ id: w.id, name }))}>
                    Rename
                  </button>
                  <button type="button" className="btn small danger" onClick={() => void askConfirm({ title: `Delete widget "${w.name}"?`, body: 'Pages where you inserted it stay unchanged.' }).then((ok) => ok && remove.mutate(w.id))}>
                    Delete
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

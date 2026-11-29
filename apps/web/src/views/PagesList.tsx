import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarClock, Copy, Download, EllipsisVertical, FileDown, FilePlus2, Monitor, Pencil, Plus, Trash2, Upload } from 'lucide-react';
import { BOARD_PAGE_ID } from '@inkhub/render-core';
import { useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { api, type PageSummary } from '../api';
import type { DeviceF5 } from '../api-f5';
import { useAppState } from '../app-state';
import { fmtDateTime } from '../format';
import { href, navigate, setQuery, useRoute } from '../router';
import { Button, IconButton } from '../ui/Button';
import { EmptyState, Skeleton } from '../ui/Card';
import { Segmented } from '../ui/Choice';
import { useCommands, fold } from '../ui/commands';
import { ConfirmDialog } from '../ui/Confirm';
import { DeviceFrame, readPalette, savePalette, type PreviewPalette } from '../ui/DeviceFrame';
import { Dialog } from '../ui/Dialog';
import { SearchField } from '../ui/Field';
import { isMac, useHotkeys } from '../ui/keyboard';
import { Menu, type MenuItem } from '../ui/Menu';
import { useToast } from '../ui/Toast';
import { useIsMobile } from '../ui/useMedia';
import { NewPageDialog } from './NewPage';

const IC = { size: 16, strokeWidth: 1.8 } as const;
type Filter = 'all' | 'program' | 'changed' | 'draft';

const SYSTEM_HINT: Record<string, string> = {
  [BOARD_PAGE_ID]: 'Shows up on its own when a note is added',
};

type PageState = { tone: 'live' | 'warn' | 'info' | 'neutral'; text: string };

/** Page status in words (Pages.dc.html). */
export function pageState(p: PageSummary, onDisplay: boolean, inProgram: boolean): PageState {
  if (!p.published) return { tone: 'neutral', text: 'Draft · not on the display yet' };
  if (onDisplay) return { tone: 'live', text: `On the display now · version ${p.publishedVersion}` };
  if (p.draftChanged) return { tone: 'warn', text: `Unpublished changes · display has v${p.publishedVersion}` };
  if (inProgram) return { tone: 'info', text: `In the schedule · version ${p.publishedVersion}` };
  return { tone: 'neutral', text: `Published · version ${p.publishedVersion}` };
}

function StateLine({ s }: { s: PageState }) {
  return (
    <span className={`pg-state ${s.tone}`}>
      <span className="dot" aria-hidden />
      {s.text}
    </span>
  );
}

function downloadJson(name: string, data: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `${name.replace(/[^\p{L}\p{N}_-]+/gu, '-').slice(0, 60) || 'page'}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function PagesList() {
  const qc = useQueryClient();
  const toast = useToast();
  const route = useRoute();
  const mobile = useIsMobile();
  const { device, isAdmin } = useAppState();
  const q = useQuery({ queryKey: ['pages'], queryFn: api.pages });
  const tpls = useQuery({ queryKey: ['page-templates'], queryFn: api.pageTemplates, staleTime: 60_000 });
  const widgets = useQuery({ queryKey: ['widgets'], queryFn: api.widgets });
  const [palette, setPalette] = useState<PreviewPalette>(readPalette);
  const [filter, setFilter] = useState<Filter>('all');
  const [search, setSearch] = useState('');
  const [menu, setMenu] = useState<string | null>(null);
  const [confirmDel, setConfirmDel] = useState<PageSummary | null>(null);
  const [showWidgets, setShowWidgets] = useState(false);
  const [newTpl, setNewTpl] = useState<string | undefined>(undefined);
  const searchRef = useRef<HTMLInputElement>(null);
  const importRef = useRef<HTMLInputElement>(null);
  const newOpen = route.query.get('new') === '1';
  const openNew = (tpl?: string) => {
    setNewTpl(tpl);
    setQuery({ new: '1' });
  };
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['pages'] });
    void qc.invalidateQueries({ queryKey: ['devices'] });
    void qc.invalidateQueries({ queryKey: ['upcoming'] });
  };

  // pages in the selected display's schedule (playlist or rule)
  const d = device as DeviceF5 | null;
  const inProgram = useMemo(() => new Set([...(d?.playlist ?? []).map((x) => x.pageId), ...(d?.rules ?? []).map((r) => r.pageId)]), [d?.playlist, d?.rules]);
  const onDisplayId = d?.targetPage?.id ?? null;
  const pages = q.data ?? [];
  const counts = {
    all: pages.length,
    program: pages.filter((p) => inProgram.has(p.id)).length,
    changed: pages.filter((p) => p.published && p.draftChanged).length,
    draft: pages.filter((p) => !p.published).length,
  };
  const shown = pages
    .filter((p) => (filter === 'program' ? inProgram.has(p.id) : filter === 'changed' ? p.published && p.draftChanged : filter === 'draft' ? !p.published : true))
    .filter((p) => !search.trim() || fold(p.name).includes(fold(search.trim())));

  const showNow = useMutation({
    mutationFn: (p: PageSummary) => api.showPageNow(p.id),
    onSuccess: (r, p) => {
      refresh();
      toast({ text: r.shown_on ? `${r.published_now ? `Published (v${r.version}) and shown` : `Showing "${p.name}"`} · ${r.display_eta.text}` : 'No paired display' });
    },
    onError: (e: Error) => toast({ text: e.message, tone: 'error' }),
  });
  const publish = useMutation({
    mutationFn: (p: PageSummary) => api.publishPage(p.id, false),
    onSuccess: (r, p) => {
      refresh();
      toast({ text: `"${p.name}" published · version ${r.version}` });
    },
    onError: (e: Error) => toast({ text: e.message, tone: 'error' }),
  });
  const duplicate = useMutation({
    mutationFn: (p: PageSummary) => api.duplicatePage(p.id),
    onSuccess: (r) => {
      refresh();
      toast({ text: `Created copy "${r.name}"`, action: { label: 'Edit', run: () => navigate(href('editor', r.id)) } });
    },
    onError: (e: Error) => toast({ text: e.message, tone: 'error' }),
  });
  const unpublish = (p: PageSummary) =>
    api
      .patchPage(p.id, { unpublish: true })
      .then(() => {
        refresh();
        toast({ text: `"${p.name}" removed from the schedule`, action: { label: 'Undo', run: () => publish.mutate(p) } });
      })
      .catch((e: Error) => toast({ text: e.message, tone: 'error' }));
  const exportJson = async (p: PageSummary) => {
    try {
      const full = await api.page(p.id);
      downloadJson(p.name, full.draft);
    } catch (e) {
      toast({ text: (e as Error).message, tone: 'error' });
    }
  };
  const importPage = useMutation({
    mutationFn: async (file: File) => api.createPage(JSON.parse(await file.text()) as Record<string, unknown>),
    onSuccess: (r) => (refresh(), navigate(href('editor', r.id))),
    onError: (e: Error) => toast({ text: `Import failed: ${e.message}`, tone: 'error' }),
  });

  const menuItems = (p: PageSummary): MenuItem[] => [
    { label: 'Edit', icon: <Pencil {...IC} />, shortcut: '↵', onSelect: () => navigate(href('editor', p.id)) },
    { label: 'Set a time in the schedule…', icon: <CalendarClock {...IC} />, onSelect: () => navigate(href('schedule', null, { rule: p.id })) },
    { label: 'Duplicate', icon: <Copy {...IC} />, shortcut: isMac ? '⌘D' : 'Ctrl+D', onSelect: () => duplicate.mutate(p) },
    { label: 'Export JSON', icon: <FileDown {...IC} />, onSelect: () => void exportJson(p) },
    ...(p.published && !p.system ? [{ label: 'Remove from schedule', icon: <Download {...IC} />, onSelect: () => void unpublish(p) }] : []),
    ...(isAdmin && !p.system ? [{ kind: 'sep' as const }, { label: 'Delete', icon: <Trash2 {...IC} />, shortcut: '⌫', danger: true, onSelect: () => setConfirmDel(p) }] : []),
  ];

  const onCardKey = (e: KeyboardEvent, p: PageSummary) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === 'Enter') navigate(href('editor', p.id));
    else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'd') (e.preventDefault(), duplicate.mutate(p));
    else if ((e.key === 'Backspace' || e.key === 'Delete') && isAdmin && !p.system) (e.preventDefault(), setConfirmDel(p));
  };

  useHotkeys({ '/': () => searchRef.current?.focus() });
  useCommands(
    'pages-list',
    () => [
      { id: 'pages-import', group: 'Actions', label: 'Import a page (JSON)', icon: <Upload size={18} strokeWidth={1.8} />, run: () => importRef.current?.click() },
      ...pages.filter((p) => p.published).map((p) => ({ id: `pg-show-${p.id}`, group: 'Pages' as const, label: `${p.name}: show now`, icon: <Monitor size={18} strokeWidth={1.8} />, run: () => showNow.mutate(p) })),
    ],
    [pages.map((p) => p.id + p.published).join()],
  );

  const preview = (p: PageSummary) => `/api/pages/${p.id}/preview.png?source=draft&palette=${palette}&v=${encodeURIComponent(p.updatedAt)}`;

  return (
    <>
      <header className="page-head">
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 10 }}>
          <h1>Pages</h1>
          <span className="meta" style={{ fontSize: 15 }}>
            {pages.length || ''}
          </span>
        </div>
        <div className="actions">
          <Button icon={<Upload {...IC} />} onClick={() => importRef.current?.click()}>
            Import
          </Button>
          <Button variant="primary" icon={<FilePlus2 {...IC} />} kbd="C" onClick={() => openNew()}>
            New page
          </Button>
          <input ref={importRef} type="file" accept="application/json,.json" hidden onChange={(e) => (e.target.files?.[0] && importPage.mutate(e.target.files[0]), (e.target.value = ''))} />
        </div>
      </header>

      <div className="pg-filters">
        <SearchField ref={searchRef} label="Search pages" kbd="/" value={search} onChange={(e) => setSearch(e.target.value)} className="pg-search" />
        <Segmented<Filter>
          label="Filter"
          value={filter}
          onChange={setFilter}
          options={[
            { value: 'all', label: <>All <span className="meta">{counts.all}</span></> },
            { value: 'program', label: <>In the schedule <span className="meta">{counts.program}</span></> },
            { value: 'changed', label: <><span className="ui-dot warn" aria-hidden />Unpublished changes <span className="meta">{counts.changed}</span></> },
            { value: 'draft', label: <>Drafts <span className="meta">{counts.draft}</span></> },
          ]}
        />
        <span className="grow" />
        {!mobile && (
          <Segmented<PreviewPalette>
            size="sm"
            label="Preview colors"
            value={palette}
            onChange={(v) => (setPalette(v), savePalette(v))}
            options={[
              { value: 'perceived', label: 'As on the panel' },
              { value: 'ideal', label: 'Ideal' },
            ]}
          />
        )}
      </div>

      {q.isLoading ? (
        <div className="pg-grid">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} h={220} style={{ borderRadius: 18 }} />
          ))}
        </div>
      ) : shown.length === 0 ? (
        <EmptyState icon={<Copy size={20} strokeWidth={1.8} />} title={search ? 'Nothing found' : 'No pages in this filter'}>
          {search ? 'Try another name.' : 'Change the filter or create a new page.'}
        </EmptyState>
      ) : mobile ? (
        <ul className="pg-list">
          {shown.map((p) => {
            const st = pageState(p, onDisplayId === p.id, inProgram.has(p.id));
            return (
              <li key={p.id} className="pg-row">
                <a href={href('editor', p.id)} className="pg-row-main">
                  <DeviceFrame size="thumb" alt="" src={preview(p)} style={{ width: 72, flex: 'none' }} />
                  <span className="txt">
                    <span className="nm">{p.name}</span>
                    {p.system ? <span className="meta">{SYSTEM_HINT[p.id] ?? 'system'}</span> : <StateLine s={st} />}
                  </span>
                </a>
                {p.published && (
                  <Button size="sm" onClick={() => showNow.mutate(p)}>
                    Show
                  </Button>
                )}
                <div className="ui-pop-anchor">
                  <IconButton aria-label={`More actions: ${p.name}`} onClick={() => setMenu(menu === p.id ? null : p.id)}>
                    <EllipsisVertical size={18} strokeWidth={1.8} />
                  </IconButton>
                  {menu === p.id && <Menu items={menuItems(p)} onClose={() => setMenu(null)} align="right" />}
                </div>
              </li>
            );
          })}
        </ul>
      ) : (
        <div className="pg-grid">
          {shown.map((p) => {
            const st = pageState(p, onDisplayId === p.id, inProgram.has(p.id));
            return (
              <article
                key={p.id}
                className={`pg-card${menu === p.id ? ' on' : ''}`}
                tabIndex={0}
                aria-label={p.name}
                onKeyDown={(e) => onCardKey(e, p)}
                onClick={(e) => !(e.target as HTMLElement).closest('button, a, [role="menu"]') && navigate(href('editor', p.id))}
              >
                <div className="pg-thumb">
                  <DeviceFrame size="card" alt="" src={preview(p)} />
                  <div className="pg-over">
                    {p.published && (
                      <button type="button" className="pg-show" onClick={() => showNow.mutate(p)} disabled={showNow.isPending && showNow.variables?.id === p.id}>
                        <Monitor size={14} strokeWidth={1.8} />
                        Show now
                      </button>
                    )}
                    <div className="ui-pop-anchor">
                      <button type="button" className="pg-more" aria-label={`More actions: ${p.name}`} aria-haspopup="menu" aria-expanded={menu === p.id} onClick={() => setMenu(menu === p.id ? null : p.id)}>
                        <EllipsisVertical size={16} strokeWidth={1.8} />
                      </button>
                      {menu === p.id && <Menu items={menuItems(p)} onClose={() => setMenu(null)} align="right" />}
                    </div>
                  </div>
                </div>
                <div className="pg-meta">
                  <span className="pg-name-row">
                    <a href={href('editor', p.id)} className="pg-name">
                      {p.name}
                    </a>
                    {p.system && <span className="home-chip pg-sys">system</span>}
                  </span>
                  {p.system ? <span className="meta" style={{ color: 'var(--ink-2)' }}>{SYSTEM_HINT[p.id] ?? 'System page'}</span> : <StateLine s={st} />}
                  <span className="pg-foot">
                    <span className="meta">edited {fmtDateTime(p.updatedAt)}</span>
                    {p.published && p.draftChanged && (
                      <Button size="sm" className="pg-pub" onClick={() => publish.mutate(p)} disabled={publish.isPending && publish.variables?.id === p.id}>
                        Publish
                      </Button>
                    )}
                  </span>
                </div>
              </article>
            );
          })}
          <button type="button" className="pg-new" onClick={() => openNew()}>
            <span className="ico">
              <Plus size={20} strokeWidth={1.8} />
            </span>
            <span style={{ fontWeight: 600, color: 'var(--ink)' }}>New page</span>
            <span className="meta">from a template or blank · landscape or portrait</span>
          </button>
        </div>
      )}

      {(tpls.data?.length ?? 0) > 0 && (
        <section aria-label="Start from a template" className="pg-tpls">
          <div className="pg-tpls-head">
            <h2>Start from a template</h2>
            <button type="button" className="home-link" onClick={() => setShowWidgets(true)}>
              My widgets ({widgets.data?.length ?? 0})
            </button>
          </div>
          <div className="pg-tpl-row">
            {tpls.data!.map((t) => (
              <button key={t.id} type="button" className="pg-tpl" onClick={() => openNew(t.id)}>
                <DeviceFrame size="thumb" alt="" src={`/api/page-templates/${t.id}/preview.png?palette=${palette}`} portrait={t.orientation === 'portrait'} style={{ width: 56, flex: 'none' }} />
                <span className="txt">
                  <span className="nm">{t.name}</span>
                  <span className="meta">{t.description}</span>
                </span>
              </button>
            ))}
          </div>
        </section>
      )}

      {newOpen && (
        <NewPageDialog
          initialTemplate={newTpl}
          onClose={() => setQuery({ new: null })}
          onCreated={(id) => {
            refresh();
            navigate(href('editor', id), { replace: true });
          }}
        />
      )}
      {confirmDel && (
        <ConfirmDialog
          title={`Delete "${confirmDel.name}"?`}
          confirmLabel="Delete permanently"
          onClose={() => setConfirmDel(null)}
          onConfirm={async () => {
            await api.deletePage(confirmDel.id);
            refresh();
            toast({ text: `Page "${confirmDel.name}" deleted` });
          }}
        >
          <p>The page is deleted with all its versions and disappears from the schedule. This cannot be undone.</p>
        </ConfirmDialog>
      )}
      {showWidgets && <WidgetsDialog onClose={() => setShowWidgets(false)} />}
    </>
  );
}

function WidgetsDialog({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ['widgets'], queryFn: api.widgets });
  const [del, setDel] = useState<{ id: string; name: string } | null>(null);
  return (
    <Dialog title="My widgets" onClose={onClose}>
      <p className="meta" style={{ marginBottom: 12 }}>
        Save a widget in the editor (select elements → Save as my widget) and insert it from the Elements tab.
      </p>
      {(q.data ?? []).length === 0 && !q.isLoading && <EmptyState title="No widgets yet" />}
      <ul className="home-history">
        {(q.data ?? []).map((w) => (
          <li key={w.id} style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span className="grow">
              <span style={{ fontWeight: 550 }}>{w.name}</span>
              <span className="meta" style={{ display: 'block' }}>
                {w.w} × {w.h} px · {fmtDateTime(w.createdAt)}
              </span>
            </span>
            <Button size="sm" variant="ghost" onClick={() => setDel({ id: w.id, name: w.name })}>
              Delete
            </Button>
          </li>
        ))}
      </ul>
      {del && (
        <ConfirmDialog
          title={`Delete widget "${del.name}"?`}
          confirmLabel="Delete"
          onClose={() => setDel(null)}
          onConfirm={async () => {
            await api.deleteWidget(del.id);
            void qc.invalidateQueries({ queryKey: ['widgets'] });
            toast({ text: 'Widget deleted' });
          }}
        >
          <p>Pages you already inserted it into stay unchanged.</p>
        </ConfirmDialog>
      )}
    </Dialog>
  );
}

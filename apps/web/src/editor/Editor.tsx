import { Element, Page } from '@inkhub/protocol';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Braces, CircleAlert, CircleCheck, Ellipsis, Eye, EyeOff, FileDown, Grid3x3, History, Lock, LockOpen, Magnet, Maximize, MousePointer2, Paintbrush, Redo2, Undo2, ZoomIn, ZoomOut } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type DragEvent } from 'react';
import { api } from '../api';
import { fmtDateTime } from '../format';
import { Button, IconButton, SplitButton } from '../ui/Button';
import { useIsMobile } from '../ui/useMedia';
import { useCommands } from '../ui/commands';
import { Menu, type MenuItem } from '../ui/Menu';
import { useToast } from '../ui/Toast';
import { isMac as macKeys } from '../ui/keyboard';
import { DRAG_TYPE, ELEMENT_ICON, ElementsPanel } from './ElementsPanel';
import { EditorCanvas } from './Canvas';
import { CanvasBoundary } from './CanvasBoundary';
import { Inspector } from './Inspector';
import { Layers } from './Layers';
import { boxOf, createElement, ELEMENT_LABEL, pageSize, rotatedBox, unionBox, type ElementType } from './model';
import { Preview } from './Preview';
import { useVars } from './DataPanel';
import { useSaveWidget } from './MyWidgets';
import { alignOffsets, gapOffsets, sameSize, type AlignKind } from './snap';
import { AlignMenu } from './Selection';
import { DataTab } from './DataPanel';
import { EditorCtx, initState, ops, reducer, type EditorApi } from './store';
import './editor.css';
import { notify } from '../ui/imperative';

/**
 * Page editor (F2). The draft saves automatically; the display shows only the
 * published version. Shortcuts: Ctrl/⌘ + Z, Shift+Z, Y, C, X, V, D, A, G, Shift+G, ], [, B, I;
 * Delete, Esc, arrows (Shift = grid), ' grid, 0 fit, +/− zoom, space = pan.
 */

let clipboard: Element[] = [];

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

export function Editor({ pageId, onClose }: { pageId: string; onClose: () => void }) {
  const q = useQuery({ queryKey: ['page', pageId], queryFn: () => api.page(pageId), staleTime: Infinity, gcTime: 0 });
  if (q.isLoading) return <p className="muted pad">Loading page…</p>;
  if (q.isError || !q.data) return <p className="err pad">Could not load the page: {(q.error as Error)?.message}</p>;
  const parsed = Page.safeParse(q.data.draft);
  if (!parsed.success) return <p className="err pad">The page draft is damaged.</p>;
  return <EditorInner initial={parsed.data} publishedVersion={q.data.publishedVersion} onClose={onClose} />;
}

function EditorInner({ initial, publishedVersion, onClose }: { initial: Page; publishedVersion: number; onClose: () => void }) {
  const qc = useQueryClient();
  const [state, dispatch] = useReducer(reducer, initial, initState);
  const stateRef = useRef(state);
  stateRef.current = state;
  const { page, selected } = state;
  const { width: W, height: H } = pageSize(page);

  // ── view ───────────────────────────────────────────────────────────────
  const wrapRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 800, h: 520 });
  const [zoom, setZoomState] = useState(1);
  const [pan, setPan] = useState({ x: 20, y: 20 });
  const fit = useCallback(() => {
    const z = Math.max(0.25, Math.min(4, Math.min((size.w - 48) / W, (size.h - 48) / H)));
    setZoomState(z);
    setPan({ x: Math.round((size.w - W * z) / 2), y: Math.round((size.h - H * z) / 2) });
  }, [size.w, size.h, W, H]);
  useLayoutEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setSize({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);
  const fitted = useRef('');
  useEffect(() => {
    const key = `${size.w}x${size.h}:${page.orientation}`;
    if (size.w > 100 && fitted.current !== key && (fitted.current === '' || fitted.current.split(':')[1] !== page.orientation)) {
      fitted.current = key;
      fit();
    }
  }, [size, page.orientation, fit]);
  const setZoom = (z: number) => {
    const nz = Math.max(0.25, Math.min(4, z));
    const cx = size.w / 2, cy = size.h / 2;
    setPan({ x: cx - ((cx - pan.x) / zoom) * nz, y: cy - ((cy - pan.y) / zoom) * nz });
    setZoomState(nz);
  };

  // ── editor API ──────────────────────────────────────────────────────────────
  const [painter, setPainter] = useState(false);
  const [multiOn, setMultiOn] = useState(false);
  const [alignTo, setAlignTo] = useState<'selection' | 'canvas'>('selection');
  const [leftTab, setLeftTab] = useState<'elements' | 'layers' | 'data'>('elements');
  const sideTab: 'props' | 'data' = leftTab === 'data' ? 'data' : 'props';
  const toast = useToast();
  const [issues, setIssues] = useState<{ truncated: string[]; error: string | null }>({ truncated: [], error: null });
  const me = useQuery({ queryKey: ['me'], queryFn: api.me, staleTime: 300_000 });
  const change: EditorApi['change'] = useCallback((p, opts) => {
    const next = typeof p === 'function' ? p(stateRef.current.page) : p;
    dispatch({ type: 'change', page: next, coalesce: opts?.coalesce, select: opts?.select });
  }, []);
  const vars = useVars(page.sources, page.script);
  const selectedEls = useMemo(() => page.elements.filter((e) => selected.includes(e.id)), [page.elements, selected]);
  const viewCenter = () => ({ x: (size.w / 2 - pan.x) / zoom, y: (size.h / 2 - pan.y) / zoom });
  const sideRef = useRef<HTMLElement>(null);
  const showSide = (t: 'props' | 'data') => {
    if (t === 'data') setLeftTab('data');
    else if (leftTab === 'data') setLeftTab('elements');
  };

  // ── saving (autosave) ─────────────────────────────────────────────────────
  const [saveState, setSaveState] = useState<{ status: 'saved' | 'saving' | 'error'; at?: string; error?: string }>({ status: 'saved' });
  // offline (States item 7): the draft stays in the browser and saves once back online
  const draftKey = `inkhub-draft:${initial.id}`;
  const [offlineChanges, setOfflineChanges] = useState(0);
  const save = useCallback(async (p: Page) => {
    setSaveState({ status: 'saving' });
    try {
      const r = await api.savePage(p.id, p);
      if (stateRef.current.page === p) dispatch({ type: 'saved' });
      setSaveState({ status: 'saved', at: r.updatedAt });
      setOfflineChanges(0);
      try {
        localStorage.removeItem(draftKey);
      } catch {
        /* private window */
      }
      void qc.invalidateQueries({ queryKey: ['pages'] });
    } catch (e) {
      try {
        localStorage.setItem(draftKey, JSON.stringify(p));
      } catch {
        /* full or private */
      }
      setOfflineChanges((n) => n + 1);
      setSaveState({ status: 'error', error: navigator.onLine ? (e as Error).message : 'offline' });
    }
  }, [qc, draftKey]);
  useEffect(() => {
    const retry = () => stateRef.current.dirty && void save(stateRef.current.page);
    window.addEventListener('online', retry);
    return () => window.removeEventListener('online', retry);
  }, [save]);
  // a draft left in the browser earlier (closed while offline) - offer to restore it
  useEffect(() => {
    try {
      const raw = localStorage.getItem(draftKey);
      if (!raw || raw === JSON.stringify(initial)) return;
      const parsed = Page.safeParse(JSON.parse(raw));
      if (parsed.success) toast({ text: 'This browser has unsaved changes to this page', duration: 15000, action: { label: 'Restore', run: () => change(parsed.data, { select: [] }) } });
    } catch {
      /* damaged - ignore */
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (!state.dirty) return;
    const t = setTimeout(() => void save(state.page), 800);
    return () => clearTimeout(t);
  }, [state.page, state.dirty, save]);
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if (stateRef.current.dirty) e.preventDefault();
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, []);

  // ── publishing and versions ────────────────────────────────────────────────────
  const [pub, setPub] = useState<{ busy: boolean; version: number }>({ busy: false, version: publishedVersion });
  const publish = async (show: boolean) => {
    if (pub.busy) return;
    setPub((s) => ({ ...s, busy: true }));
    try {
      await save(stateRef.current.page);
      const r = await api.publishPage(page.id, show);
      setPub({ busy: false, version: r.version });
      toast({ text: `Published · version ${r.version}${show ? (r.shown_on ? ` · showing · ${r.display_eta.text}` : ' · no display') : ''}` });
      void qc.invalidateQueries({ queryKey: ['pages'] });
      void qc.invalidateQueries({ queryKey: ['versions', page.id] });
      void qc.invalidateQueries({ queryKey: ['devices'] });
    } catch (e) {
      setPub((s) => ({ ...s, busy: false }));
      toast({ text: `Not published: ${(e as Error).message}`, tone: 'error', action: { label: 'Try again', run: () => void publish(show) } });
    }
  };
  const [showVersions, setShowVersions] = useState(false);
  const versions = useQuery({ queryKey: ['versions', page.id], queryFn: () => api.pageVersions(page.id), enabled: showVersions });
  const restore = async (v: number) => {
    const r = await api.restorePage(page.id, v);
    change(Page.parse(r.draft), { select: [] });
    setShowVersions(false);
  };

  const exportJson = () => {
    const blob = new Blob([JSON.stringify(page, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${page.id}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };

  // ── actions ────────────────────────────────────────────────────────────────────
  const fileRef = useRef<HTMLInputElement>(null);
  const [busyImg, setBusyImg] = useState(false);
  const addElement = (type: ElementType, at?: { x: number; y: number }) => {
    if (type === 'image') return fileRef.current?.click();
    const c = at ?? viewCenter();
    let el = createElement(type, { x: 0, y: 0 });
    if (type !== 'board' && type !== 'steps' && type !== 'savings') el = { ...el, x: Math.round(Math.max(0, Math.min(W - el.w, c.x - el.w / 2))), y: Math.round(Math.max(0, Math.min(H - el.h, c.y - el.h / 2))) };
    change(ops.add(page, [el]), { select: [el.id] });
  };
  const addImageFile = async (file: File) => {
    setBusyImg(true);
    try {
      const r = await api.uploadImage(file);
      const scale = Math.min(1, 400 / r.width, 300 / r.height);
      const w = Math.round(r.width * scale), h = Math.round(r.height * scale);
      const c = viewCenter();
      const el = createElement('image', { x: Math.round(c.x - w / 2), y: Math.round(c.y - h / 2) }, { w, h, props: { imageId: r.id, fit: 'cover' } } as never);
      change(ops.add(stateRef.current.page, [el]), { select: [el.id] });
    } catch (e) {
      notify(`Could not upload the image: ${(e as Error).message}`);
    } finally {
      setBusyImg(false);
    }
  };

  const saveWidget = useSaveWidget();
  const del = () => selected.length && change(ops.remove(page, selected), { select: [] });
  const duplicate = () => {
    const copies = ops.clone(selectedEls, 16);
    if (copies.length) change(ops.add(page, copies), { select: copies.map((c) => c.id) });
  };
  const copy = () => (clipboard = selectedEls.map((e) => structuredClone(e)));
  const paste = () => {
    if (!clipboard.length) return;
    const copies = ops.clone(clipboard, 16);
    clipboard = copies.map((e) => structuredClone(e));
    change(ops.add(page, copies), { select: copies.map((c) => c.id) });
  };
  /** offsets for unlocked selected elements in one history step */
  const moveBy = (els: Element[], off: { dx: number; dy: number }[]) => {
    const m = new Map(els.map((e, i) => [e.id, off[i]!]));
    change(ops.update(page, [...m.keys()], (e) => ({ ...e, x: e.x + m.get(e.id)!.dx, y: e.y + m.get(e.id)!.dy })));
  };
  const align = (kind: AlignKind) => {
    const els = selectedEls.filter((e) => !e.locked);
    moveBy(els, alignOffsets(els.map(rotatedBox), kind, { w: W, h: H }, alignTo));
  };
  const gap = (axis: 'h' | 'v', px: number) => {
    const els = selectedEls.filter((e) => !e.locked);
    if (els.length >= 2) moveBy(els, gapOffsets(els.map(rotatedBox), axis, px));
  };
  /** reference = first selected (selection order) */
  const sameDim = (dim: 'w' | 'h') => {
    const els = state.selected.map((id) => page.elements.find((e) => e.id === id)).filter((e): e is Element => !!e);
    if (els.length < 2) return;
    const boxes = sameSize(els.map(boxOf), 0, dim);
    const m = new Map(els.map((e, i) => [e.id, boxes[i]!]));
    change(ops.update(page, els.filter((e) => !e.locked).map((e) => e.id), (e) => ops.setBox(e, m.get(e.id)!)));
  };
  const addText = (text: string, name = '') => {
    const c = viewCenter();
    let el = createElement('text', { x: 0, y: 0 }, { name, props: { text, size: 32 } } as never);
    el = { ...el, h: 56, x: Math.round(Math.max(0, Math.min(W - el.w, c.x - el.w / 2))), y: Math.round(Math.max(0, Math.min(H - 56, c.y - 28))) };
    change(ops.add(stateRef.current.page, [el]), { select: [el.id] });
  };
  const group = () => {
    if (selected.length < 2) return;
    const r = ops.group(page, selected);
    change(r.page);
  };
  const ungroup = () => selected.length && change(ops.ungroup(page, selected));

  const edApi: EditorApi = {
    state,
    dispatch,
    change,
    selectedEls,
    view: { zoom, setZoom, fit },
    viewCenter,
    formatPainter: { active: painter, toggle: () => setPainter((v) => !v) },
    imagesVersion: 0,
    vars,
    multi: { active: multiOn, toggle: () => setMultiOn((v) => !v) },
    alignTo,
    setAlignTo,
    actions: { align, gap, sameSize: sameDim, group, ungroup: () => void ungroup(), addText },
    side: { tab: sideTab, set: showSide },
    isAdmin: me.data?.user.isAdmin ?? false,
  };
  const nudge = (dx: number, dy: number) => {
    const ids = selectedEls.filter((e) => !e.locked).map((e) => e.id);
    if (ids.length) change(ops.update(page, ids, (e) => ({ ...e, x: e.x + dx, y: e.y + dy })), { coalesce: `nudge:${ids.join()}` });
  };
  const toggleTypo = (key: 'bold' | 'italic') => {
    const ids = selectedEls.filter((e) => e.type === 'text' || e.type === 'datetime' || e.type === 'countdown').map((e) => e.id);
    if (ids.length) change(ops.update(page, ids, (e) => Element.parse({ ...e, props: { ...e.props, [key]: !(e.props as Record<string, unknown>)[key] } })));
  };

  // ── keyboard shortcuts ────────────────────────────────────────────────────────
  const actions = useRef({ del, duplicate, copy, paste, group, ungroup, nudge, toggleTypo, align, fit, setZoom, zoom, publish });
  actions.current = { del, duplicate, copy, paste, group, ungroup, nudge, toggleTypo, align, fit, setZoom, zoom, publish };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !document.querySelector('[aria-modal="true"]')) return e.preventDefault(), void actions.current.publish(e.shiftKey);
      if (t.closest('input, textarea, select, [contenteditable], [aria-modal="true"]')) return;
      const a = actions.current;
      const mod = isMac ? e.metaKey : e.ctrlKey;
      const k = e.key.toLowerCase();
      const st = stateRef.current;
      if (mod && e.key === 'Enter') return e.preventDefault(), void a.publish(e.shiftKey);
      if (mod && k === 'z' && !e.shiftKey) return e.preventDefault(), dispatch({ type: 'undo' });
      if (mod && ((k === 'z' && e.shiftKey) || k === 'y')) return e.preventDefault(), dispatch({ type: 'redo' });
      if (mod && k === 'c') return e.preventDefault(), a.copy();
      if (mod && k === 'x') return e.preventDefault(), a.copy(), a.del();
      if (mod && k === 'v') return e.preventDefault(), a.paste();
      if (mod && k === 'd') return e.preventDefault(), a.duplicate();
      if (mod && k === 'a') return e.preventDefault(), dispatch({ type: 'select', ids: st.page.elements.filter((x) => !x.hidden && !x.locked).map((x) => x.id) });
      if (mod && k === 'g') return e.preventDefault(), e.shiftKey ? a.ungroup() : a.group();
      if (mod && k === 'b') return e.preventDefault(), a.toggleTypo('bold');
      if (mod && k === 'i') return e.preventDefault(), a.toggleTypo('italic');
      if (mod && (e.key === ']' || e.key === '}')) return e.preventDefault(), change(ops.reorder(st.page, st.selected, e.shiftKey ? 'front' : 'forward'));
      if (mod && (e.key === '[' || e.key === '{')) return e.preventDefault(), change(ops.reorder(st.page, st.selected, e.shiftKey ? 'back' : 'backward'));
      if (mod && (e.key === '+' || e.key === '=')) return e.preventDefault(), a.setZoom(a.zoom * 1.25);
      if (mod && e.key === '-') return e.preventDefault(), a.setZoom(a.zoom / 1.25);
      if (mod && e.key === '0') return e.preventDefault(), a.fit();
      if (mod) return;
      if (e.key === 'Delete' || e.key === 'Backspace') return e.preventDefault(), a.del();
      if (e.key === 'Escape') {
        if (st.enteredGroup) dispatch({ type: 'enterGroup', groupId: null });
        dispatch({ type: 'select', ids: [] });
        setPainter(false);
        return;
      }
      if (e.key === "'") return change({ ...st.page, grid: { ...st.page.grid, show: !st.page.grid.show } });
      if (e.key === '0') return a.fit();
      if (e.key === '+') return a.setZoom(a.zoom * 1.25);
      if (e.key === '-') return a.setZoom(a.zoom / 1.25);
      const step = e.shiftKey ? st.page.grid.size : 1;
      const arrows: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
      if (arrows[e.key] && st.selected.length) {
        e.preventDefault();
        a.nudge(...arrows[e.key]!);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [change]);

  // ── context menu ──────────────────────────────────────────────────────────
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const mod = isMac ? '⌘' : 'Ctrl+';
  const menuItems: { label: string; key?: string; run: () => void; show?: boolean }[] = [
    { label: 'Copy', key: `${mod}C`, run: copy, show: selected.length > 0 },
    { label: 'Cut', key: `${mod}X`, run: () => (copy(), del()), show: selected.length > 0 },
    { label: 'Paste', key: `${mod}V`, run: paste, show: clipboard.length > 0 },
    { label: 'Duplicate', key: `${mod}D`, run: duplicate, show: selected.length > 0 },
    { label: 'Copy format', run: () => setPainter(true), show: selected.length === 1 },
    { label: 'Group', key: `${mod}G`, run: group, show: selected.length > 1 },
    { label: 'Save as my widget…', run: () => void saveWidget(selectedEls, page.sources), show: selected.length > 0 },
    { label: 'Ungroup', key: `${mod}⇧G`, run: ungroup, show: selectedEls.some((e) => e.groupId) },
    { label: 'Bring forward', key: `${mod}]`, run: () => change(ops.reorder(page, selected, 'forward')), show: selected.length > 0 },
    { label: 'Send backward', key: `${mod}[`, run: () => change(ops.reorder(page, selected, 'backward')), show: selected.length > 0 },
    { label: 'Bring to front', key: `${mod}⇧]`, run: () => change(ops.reorder(page, selected, 'front')), show: selected.length > 0 },
    { label: 'Send to back', key: `${mod}⇧[`, run: () => change(ops.reorder(page, selected, 'back')), show: selected.length > 0 },
    { label: 'Lock / unlock', run: () => change(ops.update(page, selected, (e) => ({ ...e, locked: !e.locked }))), show: selected.length > 0 },
    { label: 'Delete', key: 'Delete', run: del, show: selected.length > 0 },
  ];

  const saveLabel =
    saveState.status === 'saving'
      ? 'Saving…'
      : saveState.status === 'error'
        ? saveState.error === 'offline'
          ? `Offline · ${offlineChanges === 1 ? '1 change saved' : `${offlineChanges} changes saved`} in the browser`
          : `Not saved: ${saveState.error}`
        : state.dirty
          ? 'Unsaved changes'
          : `Saved${saveState.at ? ` ${fmtDateTime(saveState.at)}` : ''}`;

  // rename by double-clicking the name
  const [renaming, setRenaming] = useState(false);
  const [nameDraft, setNameDraft] = useState(page.name);
  const rename = () => {
    setRenaming(false);
    const n = nameDraft.trim();
    if (n && n !== page.name) {
      change({ ...page, name: n });
      void api.patchPage(page.id, { name: n }).then(() => qc.invalidateQueries({ queryKey: ['pages'] }));
    } else setNameDraft(page.name);
  };

  // dragging an element from the left panel onto the canvas
  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    const t = e.dataTransfer.getData(DRAG_TYPE) as ElementType;
    if (!t) return;
    e.preventDefault();
    const r = e.currentTarget.getBoundingClientRect();
    addElement(t, { x: (e.clientX - r.left - pan.x) / zoom, y: (e.clientY - r.top - pan.y) / zoom });
  };

  // context bar above the selection (in canvas coordinates)
  const selBox = selectedEls.length ? unionBox(selectedEls.map(rotatedBox)) : null;
  const ctxPos = selBox ? { left: Math.max(8, Math.min(size.w - 360, pan.x + selBox.x * zoom)), top: Math.max(8, pan.y + selBox.y * zoom - 48) } : null;
  const [ctxMenu, setCtxMenu] = useState(false);
  const [checkOpen, setCheckOpen] = useState(false);
  const [verOpen, setVerOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const issueEls = issues.truncated.map((id) => page.elements.find((e) => e.id === id)).filter((e): e is Element => !!e);
  const issueCount = issueEls.length + (issues.error ? 1 : 0);
  const modK = macKeys ? '⌘' : 'Ctrl+';
  const toMenu = (items: typeof menuItems): MenuItem[] => items.filter((m) => m.show !== false).map((m) => ({ label: m.label, shortcut: m.key, onSelect: m.run, danger: m.label === 'Delete' }));
  const single = selectedEls.length === 1 ? selectedEls[0]! : null;
  const SelIcon = single ? ELEMENT_ICON[single.type as ElementType] : null;
  const changedVsDisplay = pub.version > 0 && !state.dirty && saveState.status === 'saved';

  useCommands(
    'editor',
    () => [
      { id: 'ed-publish', group: 'Actions', label: `Publish page ${page.name}`, keywords: 'publish', shortcut: `${modK}↵`, run: () => void publish(false) },
      { id: 'ed-publish-show', group: 'Actions', label: `Publish and show now: ${page.name}`, keywords: 'publish display', shortcut: `${modK}⇧↵`, run: () => void publish(true) },
    ],
    [page.name, pub.busy],
  );
  const mobile = useIsMobile();
  if (mobile) {
    // the full editor starts at tablet width; on a phone: preview, text editing and publishing
    const texts = page.elements.filter((e): e is Extract<Element, { type: 'text' }> => e.type === 'text' && !e.hidden);
    return (
      <EditorCtx.Provider value={edApi}>
        <div className="ed-mobile">
          <div className="ed-mobile-top">
            <IconButton aria-label="Back to pages" onClick={onClose}>
              <ArrowLeft size={20} strokeWidth={1.8} />
            </IconButton>
            <span className="nm">{page.name}</span>
            <Button variant="primary" size="sm" onClick={() => void publish(false)} disabled={pub.busy}>
              {pub.busy ? 'Publishing…' : 'Publish'}
            </Button>
          </div>
          <p className="meta">The full editor needs a tablet-sized screen. Here you can edit texts and publish the page. · {saveLabel}</p>
          <Preview page={page} onIssues={(truncated, error) => setIssues({ truncated, error })} />
          {issueCount > 0 && (
            <p className="ed-check-chip warn" style={{ alignSelf: 'flex-start' }}>
              <CircleAlert size={16} strokeWidth={1.8} />
              {issueEls.map((e) => e.name || ELEMENT_LABEL[e.type as ElementType]).join(', ') || issues.error}: does not fit
            </p>
          )}
          <section className="ed-mobile-texts" aria-label="Texts on the page">
            <h2 className="overline">Texts</h2>
            {texts.length === 0 && <p className="meta">There is no text on the page.</p>}
            {texts.map((t) => (
              <label key={t.id} className="ui-field">
                <span className="ui-label">{t.name || t.props.text.slice(0, 30) || 'Text'}</span>
                <textarea
                  className="ui-input"
                  rows={Math.min(6, Math.max(2, t.props.text.split(String.fromCharCode(10)).length))}
                  value={t.props.text}
                  onChange={(e) => change(ops.update(page, [t.id], (x) => Element.parse({ ...x, props: { ...x.props, text: e.target.value } })), { coalesce: `txt:${t.id}` })}
                />
              </label>
            ))}
          </section>
        </div>
      </EditorCtx.Provider>
    );
  }

  return (
    <EditorCtx.Provider value={edApi}>
      <div className="ed">
        <header className="ed-top">
          <IconButton aria-label="Back to pages" onClick={onClose}>
            <ArrowLeft size={18} strokeWidth={1.8} />
          </IconButton>
          <span className="ed-crumb">Pages /</span>
          {renaming ? (
            <input
              className="ui-input ed-rename"
              value={nameDraft}
              autoFocus
              maxLength={120}
              aria-label="Page name"
              onChange={(e) => setNameDraft(e.target.value)}
              onBlur={rename}
              onKeyDown={(e) => (e.key === 'Enter' ? rename() : e.key === 'Escape' && (setNameDraft(page.name), setRenaming(false)))}
            />
          ) : (
            <button type="button" className="ed-name" onDoubleClick={() => setRenaming(true)} title="Double-click to rename">
              {page.name}
            </button>
          )}
          <span className={`ed-save meta${saveState.status === 'error' ? ' err' : ''}`} role="status">
            {saveLabel}
            {changedVsDisplay ? ` · version ${pub.version} is on the display` : ''}
          </span>
          <span className="grow" />
          <IconButton aria-label={`Undo (${modK}Z)`} onClick={() => dispatch({ type: 'undo' })} disabled={!state.past.length}>
            <Undo2 size={18} strokeWidth={1.8} />
          </IconButton>
          <IconButton aria-label={`Redo (${modK}⇧Z)`} onClick={() => dispatch({ type: 'redo' })} disabled={!state.future.length}>
            <Redo2 size={18} strokeWidth={1.8} />
          </IconButton>
          <div className="ui-pop-anchor">
            <button type="button" className="ui-btn ghost sm" aria-haspopup="menu" aria-expanded={verOpen} onClick={() => (setShowVersions(true), setVerOpen((o) => !o))}>
              <History size={16} strokeWidth={1.8} />
              Versions
            </button>
            {verOpen && (
              <Menu
                align="right"
                label="Versions"
                onClose={() => setVerOpen(false)}
                items={[
                  { kind: 'caption', label: versions.isLoading ? 'Loading…' : versions.data?.length ? 'Published versions (restores into the draft)' : 'Not published yet' },
                  ...(versions.data ?? []).map((v) => ({ label: `version ${v.version}${v.version === pub.version ? ' · on the display' : ''}`, shortcut: fmtDateTime(v.createdAt), onSelect: () => void restore(v.version) })),
                ]}
              />
            )}
          </div>
          <div className="ui-pop-anchor">
            <IconButton aria-label="More" aria-haspopup="menu" aria-expanded={moreOpen} onClick={() => setMoreOpen((o) => !o)}>
              <Ellipsis size={18} strokeWidth={1.8} />
            </IconButton>
            {moreOpen && (
              <Menu
                align="right"
                onClose={() => setMoreOpen(false)}
                items={[
                  { label: 'Export JSON', icon: <FileDown size={16} strokeWidth={1.8} />, onSelect: exportJson },
                  { label: 'Save selection as my widget…', onSelect: () => void saveWidget(selectedEls, page.sources), disabled: !selectedEls.length },
                ]}
              />
            )}
          </div>
          <SplitButton
            label={pub.busy ? 'Publishing…' : 'Publish'}
            kbd={`${modK}↵`}
            onClick={() => void publish(false)}
            disabled={pub.busy}
            menuLabel="More publish options"
            items={[{ label: 'Publish and show now', shortcut: `${modK}⇧↵`, onSelect: () => void publish(true) }]}
          />
        </header>

        <div className="ed-main">
          <aside className="ed-left" aria-label="Elements, layers and data">
            <div className="ed-left-tabs" role="tablist">
              {(
                [
                  ['elements', 'Elements'],
                  ['layers', 'Layers'],
                  ['data', `Data${Object.keys(page.sources).length ? ` (${Object.keys(page.sources).length})` : ''}`],
                ] as const
              ).map(([id, label]) => (
                <button key={id} type="button" role="tab" aria-selected={leftTab === id} onClick={() => setLeftTab(id)}>
                  {label}
                </button>
              ))}
            </div>
            <div className="ed-left-body">
              {leftTab === 'elements' && <ElementsPanel onAdd={(t) => addElement(t)} busyImage={busyImg} />}
              {leftTab === 'layers' && <Layers />}
              {leftTab === 'data' && <DataTab />}
            </div>
            <input ref={fileRef} type="file" accept="image/*" hidden onChange={(e) => (e.target.files?.[0] && void addImageFile(e.target.files[0]), (e.target.value = ''))} />
          </aside>

          <div
            className="ed-stage"
            ref={wrapRef}
            onDragOver={(e) => {
              if (e.dataTransfer.types.includes(DRAG_TYPE)) {
                e.preventDefault();
                e.dataTransfer.dropEffect = 'copy';
              }
            }}
            onDrop={onDrop}
          >
            <CanvasBoundary resetKey={state.page.elements}>
              <EditorCanvas width={size.w} height={size.h} zoom={zoom} pan={pan} setView={(z, p) => (setZoomState(z), setPan(p))} onContextMenu={(x, y) => setMenu({ x, y })} />
            </CanvasBoundary>
            <div className="ed-info meta">
              {W} × {H} · {page.orientation === 'portrait' ? 'portrait' : 'landscape'} · ideal colors
            </div>

            {ctxPos && !painter && (
              <div className="ed-ctx" style={{ left: ctxPos.left, top: ctxPos.top }} onMouseDown={(e) => e.stopPropagation()}>
                <span className="ed-ctx-type">
                  {SelIcon && <SelIcon size={16} strokeWidth={1.8} aria-hidden />}
                  {single ? single.name || ELEMENT_LABEL[single.type as ElementType] : `${selectedEls.length} elements`}
                </span>
                {selectedEls.length > 1 && <AlignMenu />}
                {single && (
                  <IconButton size="sm" aria-label="Copy format" onClick={() => setPainter(true)}>
                    <Paintbrush size={16} strokeWidth={1.8} />
                  </IconButton>
                )}
                <IconButton size="sm" aria-label="Element data" onClick={() => setLeftTab('data')}>
                  <Braces size={16} strokeWidth={1.8} />
                </IconButton>
                <IconButton size="sm" aria-label="Lock / unlock" onClick={() => change(ops.update(page, selected, (e) => ({ ...e, locked: !e.locked })))}>
                  <Lock size={16} strokeWidth={1.8} />
                </IconButton>
                <div className="ui-pop-anchor">
                  <IconButton size="sm" aria-label="More selection actions" onClick={() => setCtxMenu((o) => !o)}>
                    <Ellipsis size={16} strokeWidth={1.8} />
                  </IconButton>
                  {ctxMenu && <Menu items={toMenu(menuItems)} onClose={() => setCtxMenu(false)} align="right" />}
                </div>
              </div>
            )}

            <div className="ed-float" role="toolbar" aria-label="View">
              <IconButton size="sm" aria-label="Zoom out (−)" onClick={() => setZoom(zoom / 1.25)}>
                <ZoomOut size={16} strokeWidth={1.8} />
              </IconButton>
              <button type="button" className="ed-zoom mono" onClick={fit} title="Fit (0)">
                {Math.round(zoom * 100)} %
              </button>
              <IconButton size="sm" aria-label="Zoom in (+)" onClick={() => setZoom(zoom * 1.25)}>
                <ZoomIn size={16} strokeWidth={1.8} />
              </IconButton>
              <span className="sep" />
              <IconButton size="sm" aria-label="Fit" onClick={fit}>
                <Maximize size={16} strokeWidth={1.8} />
              </IconButton>
              <IconButton size="sm" aria-label="Grid (')" aria-pressed={page.grid.show} className={page.grid.show ? 'on' : ''} onClick={() => change({ ...page, grid: { ...page.grid, show: !page.grid.show } })}>
                <Grid3x3 size={16} strokeWidth={1.8} />
              </IconButton>
              <IconButton size="sm" aria-label="Snapping" aria-pressed={page.grid.snap} className={page.grid.snap ? 'on' : ''} onClick={() => change({ ...page, grid: { ...page.grid, snap: !page.grid.snap } })}>
                <Magnet size={16} strokeWidth={1.8} />
              </IconButton>
              <IconButton size="sm" aria-label="Multi-select (by tapping)" aria-pressed={multiOn} className={multiOn ? 'on' : ''} onClick={() => setMultiOn((v) => !v)}>
                <MousePointer2 size={16} strokeWidth={1.8} />
              </IconButton>
            </div>

            <div className="ui-pop-anchor ed-check">
              <button type="button" className={`ed-check-chip${issueCount ? ' warn' : ''}`} aria-haspopup="menu" aria-expanded={checkOpen} onClick={() => setCheckOpen((o) => !o)}>
                {issueCount ? <CircleAlert size={16} strokeWidth={1.8} /> : <CircleCheck size={16} strokeWidth={1.8} />}
                {issueCount ? `${issueCount} ${issueCount === 1 ? 'warning' : 'warnings'}` : 'Ready to publish'}
              </button>
              {checkOpen && (
                <Menu
                  up
                  label="Pre-publish check"
                  onClose={() => setCheckOpen(false)}
                  items={[
                    { kind: 'caption', label: issueCount ? 'Pre-publish check' : 'The render reports no problems.' },
                    ...(issues.error ? [{ label: `Preview failed: ${issues.error}`, onSelect: () => {} }] : []),
                    ...issueEls.map((el) => ({ label: `Text does not fit: ${el.name || ELEMENT_LABEL[el.type as ElementType]}`, onSelect: () => dispatch({ type: 'select', ids: [el.id] }) })),
                  ]}
                />
              )}
            </div>

            {state.enteredGroup && (
              <div className="ed-badge">
                In a group ·{' '}
                <button type="button" className="home-link" onClick={() => dispatch({ type: 'enterGroup', groupId: null })}>
                  leave (Esc)
                </button>
              </div>
            )}
            {painter && <div className="ed-badge">Copy format: click an element (Esc cancels)</div>}
            {multiOn && !painter && (
              <div className="ed-badge">
                Multi-select: tap to add elements ({selected.length}) ·{' '}
                <button type="button" className="home-link" onClick={() => setMultiOn(false)}>
                  done
                </button>
              </div>
            )}
          </div>

          <aside className="ed-side ed-right" ref={sideRef} aria-label="Inspector">
            <Preview page={page} onIssues={(truncated, error) => setIssues({ truncated, error })} />
            {single && SelIcon && (
              <div className="ed-insp-head">
                <span className="ico" aria-hidden>
                  <SelIcon size={16} strokeWidth={1.8} />
                </span>
                <span className="nm">
                  <b>{single.name || ELEMENT_LABEL[single.type as ElementType]}</b>
                  <span className="meta">{ELEMENT_LABEL[single.type as ElementType]}</span>
                </span>
                <IconButton size="sm" aria-label={single.locked ? 'Unlock' : 'Lock'} aria-pressed={single.locked} className={single.locked ? 'on' : ''} onClick={() => change(ops.update(page, [single.id], (e) => ({ ...e, locked: !e.locked })))}>
                  {single.locked ? <Lock size={16} strokeWidth={1.8} /> : <LockOpen size={16} strokeWidth={1.8} />}
                </IconButton>
                <IconButton size="sm" aria-label={single.hidden ? 'Show' : 'Hide'} aria-pressed={single.hidden} className={single.hidden ? 'on' : ''} onClick={() => change(ops.update(page, [single.id], (e) => ({ ...e, hidden: !e.hidden })))}>
                  {single.hidden ? <EyeOff size={16} strokeWidth={1.8} /> : <Eye size={16} strokeWidth={1.8} />}
                </IconButton>
              </div>
            )}
            <Inspector />
          </aside>
        </div>

        {menu && (
          <div className="ed-ctxmenu" style={{ left: menu.x, top: menu.y }}>
            <div className="ui-pop-anchor">
              <Menu items={toMenu(menuItems)} onClose={() => setMenu(null)} />
            </div>
          </div>
        )}
      </div>
    </EditorCtx.Provider>
  );
}

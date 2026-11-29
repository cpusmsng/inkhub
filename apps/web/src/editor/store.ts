import { Element, Page } from '@inkhub/protocol';
import { createContext, useContext } from 'react';
import { expandGroups, moved, newId, type Box } from './model';
import type { AlignKind } from './snap';

/**
 * Editor state: page, selection, entered group and history (undo/redo, at least 200 steps).
 * Changes from one drag or typing in one field are merged (`coalesce`).
 */

export const HISTORY_LIMIT = 250;

export interface EditorState {
  page: Page;
  selected: string[];
  enteredGroup: string | null;
  past: Page[];
  future: Page[];
  /** key and time of the last change for merging (typing in a field) */
  lastCoalesce: { key: string; at: number } | null;
  /** changed since the last save */
  dirty: boolean;
}

export type Action =
  | { type: 'load'; page: Page }
  | { type: 'change'; page: Page; coalesce?: string; select?: string[] }
  | { type: 'select'; ids: string[]; additive?: boolean }
  | { type: 'enterGroup'; groupId: string | null }
  | { type: 'undo' }
  | { type: 'redo' }
  | { type: 'saved' };

export function initState(page: Page): EditorState {
  return { page, selected: [], enteredGroup: null, past: [], future: [], lastCoalesce: null, dirty: false };
}

export function reducer(s: EditorState, a: Action): EditorState {
  switch (a.type) {
    case 'load':
      return initState(a.page);
    case 'change': {
      if (a.page === s.page) return s;
      const now = Date.now();
      const merge = !!a.coalesce && s.lastCoalesce?.key === a.coalesce && now - s.lastCoalesce.at < 1500;
      const past = merge ? s.past : [...s.past, s.page].slice(-HISTORY_LIMIT);
      const ids = new Set(a.page.elements.map((e) => e.id));
      const selected = (a.select ?? s.selected).filter((id) => ids.has(id));
      return { ...s, page: a.page, past, future: [], selected, lastCoalesce: a.coalesce ? { key: a.coalesce, at: now } : null, dirty: true };
    }
    case 'select': {
      const ids = expandGroups(s.page, a.ids, s.enteredGroup);
      if (a.additive) {
        const set = new Set(s.selected);
        const allIn = ids.every((id) => set.has(id));
        for (const id of ids) allIn ? set.delete(id) : set.add(id);
        return { ...s, selected: [...set] };
      }
      return { ...s, selected: ids };
    }
    case 'enterGroup':
      return { ...s, enteredGroup: a.groupId };
    case 'undo': {
      const prev = s.past[s.past.length - 1];
      if (!prev) return s;
      return { ...s, page: prev, past: s.past.slice(0, -1), future: [s.page, ...s.future], lastCoalesce: null, dirty: true, selected: s.selected.filter((id) => prev.elements.some((e) => e.id === id)) };
    }
    case 'redo': {
      const next = s.future[0];
      if (!next) return s;
      return { ...s, page: next, past: [...s.past, s.page], future: s.future.slice(1), lastCoalesce: null, dirty: true, selected: s.selected.filter((id) => next.elements.some((e) => e.id === id)) };
    }
    case 'saved':
      return { ...s, dirty: false };
  }
}

// ── page operations (pure functions: page → new page) ────────────
export const ops = {
  update(page: Page, ids: string[], fn: (el: Element) => Element): Page {
    const set = new Set(ids);
    return { ...page, elements: page.elements.map((e) => (set.has(e.id) ? fn(e) : e)) };
  },
  add(page: Page, els: Element[]): Page {
    return { ...page, elements: [...page.elements, ...els] };
  },
  remove(page: Page, ids: string[]): Page {
    const set = new Set(ids);
    return { ...page, elements: page.elements.filter((e) => !set.has(e.id)) };
  },
  /** Copies with new ids (and new group ids), shifted by offset. */
  clone(els: Element[], offset: number): Element[] {
    const groups = new Map<string, string>();
    return els.map((e) => {
      let groupId = e.groupId;
      if (groupId) {
        if (!groups.has(groupId)) groups.set(groupId, newId('g'));
        groupId = groups.get(groupId)!;
      }
      return Element.parse({ ...moved(e, offset, offset), id: newId(e.type), groupId });
    });
  },
  /** Layer order: forward/backward by one, front/back all the way. */
  reorder(page: Page, ids: string[], how: 'forward' | 'backward' | 'front' | 'back'): Page {
    const set = new Set(ids);
    const els = [...page.elements];
    if (how === 'front') return { ...page, elements: [...els.filter((e) => !set.has(e.id)), ...els.filter((e) => set.has(e.id))] };
    if (how === 'back') return { ...page, elements: [...els.filter((e) => set.has(e.id)), ...els.filter((e) => !set.has(e.id))] };
    if (how === 'forward') {
      for (let i = els.length - 2; i >= 0; i--) if (set.has(els[i]!.id) && !set.has(els[i + 1]!.id)) [els[i], els[i + 1]] = [els[i + 1]!, els[i]!];
    } else {
      for (let i = 1; i < els.length; i++) if (set.has(els[i]!.id) && !set.has(els[i - 1]!.id)) [els[i], els[i - 1]] = [els[i - 1]!, els[i]!];
    }
    return { ...page, elements: els };
  },
  /** Move an element to an index (layers panel, dragging). */
  moveTo(page: Page, id: string, index: number): Page {
    const els = page.elements.filter((e) => e.id !== id);
    const el = page.elements.find((e) => e.id === id);
    if (!el) return page;
    els.splice(Math.max(0, Math.min(index, els.length)), 0, el);
    return { ...page, elements: els };
  },
  group(page: Page, ids: string[]): { page: Page; groupId: string } {
    const groupId = newId('g');
    return { page: ops.update(page, ids, (e) => ({ ...e, groupId })), groupId };
  },
  ungroup(page: Page, ids: string[]): Page {
    return ops.update(page, ids, (e) => ({ ...e, groupId: null }));
  },
  /** Applies a box (x, y, w, h) to an element; a line scales its end points. */
  setBox(el: Element, b: Box): Element {
    if (el.type === 'line') {
      const p = el.props;
      const ow = Math.abs(p.x2 - p.x1) || 1, oh = Math.abs(p.y2 - p.y1) || 1;
      const sx = b.w / ow, sy = b.h / oh;
      const minX = Math.min(p.x1, p.x2), minY = Math.min(p.y1, p.y2);
      return {
        ...el,
        x: Math.round(b.x - minX * sx),
        y: Math.round(b.y - minY * sy),
        props: { x1: p.x1 * (p.x2 === p.x1 ? 1 : sx), y1: p.y1 * (p.y2 === p.y1 ? 1 : sy), x2: p.x2 * (p.x2 === p.x1 ? 1 : sx), y2: p.y2 * (p.y2 === p.y1 ? 1 : sy) },
      };
    }
    return { ...el, x: Math.round(b.x), y: Math.round(b.y), w: Math.max(1, Math.round(b.w)), h: Math.max(1, Math.round(b.h)) };
  },
};

export interface EditorApi {
  state: EditorState;
  dispatch: (a: Action) => void;
  /** new page, or a function over the latest state (after async steps, e.g. dragging) */
  change: (page: Page | ((latest: Page) => Page), opts?: { coalesce?: string; select?: string[] }) => void;
  selectedEls: Element[];
  /** canvas zoom and pan (in screen px) */
  view: { zoom: number; setZoom: (z: number) => void; fit: () => void };
  /** center of the visible area in page coordinates (where to add a new element) */
  viewCenter: () => { x: number; y: number };
  formatPainter: { active: boolean; toggle: () => void };
  imagesVersion: number;
  /** page data source values (`{{ }}` bindings on the canvas and the field tree) */
  vars: Record<string, unknown>;
  /** "Multi-select" for touch: a tap adds/removes an element from the selection (like Shift+click) */
  multi: { active: boolean; toggle: () => void };
  /** align multiple elements to their bounds or to the canvas */
  alignTo: 'selection' | 'canvas';
  setAlignTo: (v: 'selection' | 'canvas') => void;
  /** actions on the selection (one change = one undo step) */
  actions: {
    align: (kind: AlignKind) => void;
    gap: (axis: 'h' | 'v', px: number) => void;
    sameSize: (dim: 'w' | 'h') => void;
    group: () => void;
    ungroup: () => void;
    /** new text (e.g. with a `{{ field }}` binding) in the center of the visible area */
    addText: (text: string, name?: string) => void;
  };
  /** right panel: element/page properties or data (sources and the field tree) */
  side: { tab: 'props' | 'data'; set: (t: 'props' | 'data') => void };
  isAdmin: boolean;
}

export const EditorCtx = createContext<EditorApi | null>(null);
export function useEditor(): EditorApi {
  const v = useContext(EditorCtx);
  if (!v) throw new Error('useEditor outside EditorCtx');
  return v;
}

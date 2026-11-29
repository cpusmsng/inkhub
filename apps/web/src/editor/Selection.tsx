import { useEffect, useRef, useState } from 'react';
import type { AlignKind } from './snap';
import { useEditor } from './store';

/**
 * Multi-select (feedback: "select several items at once, align them together
 * and distribute them evenly"): a panel in the inspector and an "Align ▾" dropdown
 * at the start of the toolbar. Each action is one undo step.
 */

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
const MOD = isMac ? '⌘' : 'Ctrl+';

export const ALIGN: { kind: AlignKind; icon: string; label: string }[] = [
  { kind: 'left', icon: '⇤', label: 'Left' },
  { kind: 'hcenter', icon: '↔', label: 'Center' },
  { kind: 'right', icon: '⇥', label: 'Right' },
  { kind: 'top', icon: '⤒', label: 'Top' },
  { kind: 'vcenter', icon: '↕', label: 'Middle' },
  { kind: 'bottom', icon: '⤓', label: 'Bottom' },
];
const DISTRIBUTE: { kind: AlignKind; icon: string; label: string }[] = [
  { kind: 'hdistribute', icon: '⋯', label: 'Horizontally' },
  { kind: 'vdistribute', icon: '⋮', label: 'Vertically' },
];

/** Align, distribute, exact gap, same size, group. `compact` = for the menu. */
export function SelectionTools({ compact = false }: { compact?: boolean }) {
  const ed = useEditor();
  const { selected, page } = ed.state;
  const n = selected.length;
  const [gap, setGap] = useState(8);
  const [gapAxis, setGapAxis] = useState<'h' | 'v'>('h');
  const a = ed.actions;
  const grouped = ed.selectedEls.some((e) => e.groupId);
  const locked = ed.selectedEls.filter((e) => e.locked).length;
  const toCanvas = n === 1 || ed.alignTo === 'canvas';
  return (
    <div className="sel-tools">
      {n > 1 && (
        <div className="seg" role="radiogroup" aria-label="Align to">
          <button type="button" role="radio" aria-checked={ed.alignTo === 'selection'} className={`seg-btn${ed.alignTo === 'selection' ? ' on' : ''}`} onClick={() => ed.setAlignTo('selection')}>
            to selection
          </button>
          <button type="button" role="radio" aria-checked={ed.alignTo === 'canvas'} className={`seg-btn${ed.alignTo === 'canvas' ? ' on' : ''}`} onClick={() => ed.setAlignTo('canvas')}>
            to canvas
          </button>
        </div>
      )}
      <div className="sel-caption">Align {toCanvas ? 'on the canvas' : 'to each other'}</div>
      <div className="sel-grid">
        {ALIGN.map((x) => (
          <button key={x.kind} type="button" className="sel-btn" onClick={() => a.align(x.kind)} title={`Align: ${x.label.toLowerCase()}${toCanvas ? ' (on the canvas)' : ''}`}>
            <span className="sel-ico">{x.icon}</span> {x.label}
          </button>
        ))}
      </div>
      {n > 1 && (
        <>
          <div className="sel-caption">Distribute evenly {n < 3 && <span className="muted">(3+ elements)</span>}</div>
          <div className="sel-grid two">
            {DISTRIBUTE.map((x) => (
              <button key={x.kind} type="button" className="sel-btn" disabled={n < 3} onClick={() => a.align(x.kind)} title={`${x.label}: equal gaps ${ed.alignTo === 'canvas' ? 'across the whole canvas' : 'between the outermost elements'}`}>
                <span className="sel-ico">{x.icon}</span> {x.label}
              </button>
            ))}
          </div>
          <div className="sel-caption">Exact gap</div>
          <div className="row sel-gap">
            <input className="input insp-num" type="number" value={gap} min={-200} max={800} onChange={(e) => e.target.value !== '' && setGap(Number(e.target.value))} aria-label="Gap in px" />
            <span className="small muted">px</span>
            <select className="input" value={gapAxis} onChange={(e) => setGapAxis(e.target.value as 'h' | 'v')} aria-label="Direction">
              <option value="h">horizontal (from left)</option>
              <option value="v">vertical (from top)</option>
            </select>
            <button type="button" className="btn small" onClick={() => a.gap(gapAxis, gap)}>
              Apply
            </button>
          </div>
          {!compact && (
            <>
              <div className="sel-caption">Size of the first selected</div>
              <div className="sel-grid two">
                <button type="button" className="sel-btn" onClick={() => a.sameSize('w')}>
                  ⟷ Same width
                </button>
                <button type="button" className="sel-btn" onClick={() => a.sameSize('h')}>
                  ↕ Same height
                </button>
              </div>
            </>
          )}
          <div className="sel-grid two">
            <button type="button" className="sel-btn" onClick={a.group} title={`Group (${MOD}G)`}>
              ⧉ Group
            </button>
            <button type="button" className="sel-btn" disabled={!grouped} onClick={a.ungroup} title={`Ungroup (${MOD}⇧G)`}>
              ⧈ Ungroup
            </button>
          </div>
          {locked > 0 && <p className="small muted">Locked elements ({locked}) do not move.</p>}
        </>
      )}
      {page.elements.length > n && (
        <p className="small muted">
          Add to selection: {ed.multi.active ? 'tap another element' : 'Shift+click, drag over an empty area'} · all {MOD}A
        </p>
      )}
    </div>
  );
}

/** Panel at the top of the inspector when 2 or more elements are selected. */
export function SelectionPanel() {
  const ed = useEditor();
  const n = ed.state.selected.length;
  const ref = useRef<HTMLDivElement>(null);
  // when the selection appears, scroll the side panel to this panel (it may be scrolled down otherwise)
  useEffect(() => {
    const el = ref.current;
    const side = el?.closest('.ed-side');
    if (!el || !side) return;
    const top = el.getBoundingClientRect().top - side.getBoundingClientRect().top;
    if (top < 0 || top > side.clientHeight - 80) side.scrollTop += top - 44;
  }, []);
  return (
    <div className="insp sel-panel" ref={ref}>
      <div className="row">
        <h3 className="grow">Selection ({n} elements)</h3>
        <button type="button" className="btn small" onClick={() => ed.dispatch({ type: 'select', ids: [] })}>
          Deselect
        </button>
      </div>
      <SelectionTools />
    </div>
  );
}

/** "Align ▾" at the start of the toolbar (visible right away, not only after scrolling the bar). */
export function AlignMenu() {
  // the toolbar scrolls (overflow), so the menu is `position: fixed` under the button
  const [open, setOpen] = useState<{ left: number; top: number } | null>(null);
  const n = useEditor().state.selected.length;
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (!(e.target as HTMLElement).closest('[data-align-menu]')) setOpen(null);
    };
    // the menu is `fixed`: on page scroll it would stay hanging away from the button
    const hide = () => setOpen(null);
    document.addEventListener('mousedown', close);
    window.addEventListener('scroll', hide);
    return () => {
      document.removeEventListener('mousedown', close);
      window.removeEventListener('scroll', hide);
    };
  }, [open]);
  return (
    <div className="pop-anchor" data-align-menu>
      <button
        type="button"
        className={`tool${open ? ' on' : ''}`}
        disabled={n === 0}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          setOpen((v) => (v ? null : { left: Math.max(8, Math.min(r.left, window.innerWidth - 328)), top: r.bottom + 4 }));
        }}
        aria-expanded={!!open}
        title={n ? 'Align and distribute the selected elements' : 'Align: select elements first (Shift+click, drag, Ctrl+A)'}
      >
        <span className="tool-ico">⇤⇥</span>
        <span className="tool-lbl">Align ▾</span>
      </button>
      {open && n > 0 && (
        <div className="pop align-pop" style={{ left: open.left, top: open.top }}>
          <div className="pop-caption">{n === 1 ? '1 element - aligns on the canvas' : `${n} elements`}</div>
          <SelectionTools compact />
        </div>
      )}
    </div>
  );
}

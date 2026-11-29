import { X } from 'lucide-react';
import { useEffect, useId, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { IconButton } from './Button';

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Open dialogs (stack) – global shortcuts do not fire while a dialog is open. */
export const openLayers: number[] = [];
let layerSeq = 0;

/**
 * Focus trap, Esc closes, ⌘↵ / Ctrl+↵ runs the primary action, focus returns after closing.
 */
function useModal(ref: React.RefObject<HTMLElement | null>, onClose: () => void, onSubmit?: () => void) {
  const cb = useRef({ onClose, onSubmit });
  cb.current = { onClose, onSubmit };
  useEffect(() => {
    const layer = ++layerSeq;
    openLayers.push(layer);
    const prev = document.activeElement as HTMLElement | null;
    const el = ref.current;
    const first = el?.querySelector<HTMLElement>('[data-autofocus]') ?? el?.querySelector<HTMLElement>(FOCUSABLE);
    (first ?? el)?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (openLayers[openLayers.length - 1] !== layer) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        cb.current.onClose();
      } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && cb.current.onSubmit) {
        e.preventDefault();
        cb.current.onSubmit();
      } else if (e.key === 'Tab' && el) {
        const items = [...el.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((x) => x.offsetParent !== null);
        if (!items.length) return;
        const a = items[0]!;
        const z = items[items.length - 1]!;
        if (e.shiftKey && document.activeElement === a) {
          e.preventDefault();
          z.focus();
        } else if (!e.shiftKey && document.activeElement === z) {
          e.preventDefault();
          a.focus();
        }
      }
    };
    document.addEventListener('keydown', onKey);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      const i = openLayers.indexOf(layer);
      if (i >= 0) openLayers.splice(i, 1);
      document.body.style.overflow = overflow;
      if (prev && document.contains(prev)) prev.focus();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

export function Dialog(props: {
  title: ReactNode;
  onClose: () => void;
  /** ⌘↵ */
  onSubmit?: () => void;
  children: ReactNode;
  footer?: ReactNode;
  headerExtra?: ReactNode;
  size?: 'narrow' | 'md' | 'wide';
  role?: 'dialog' | 'alertdialog';
  /** body without padding (custom layout, e.g. form + preview) */
  flush?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useModal(ref, props.onClose, props.onSubmit);
  return createPortal(
    <div className="ui-scrim" onMouseDown={(e) => e.target === e.currentTarget && props.onClose()}>
      <div ref={ref} role={props.role ?? 'dialog'} aria-modal="true" aria-labelledby={titleId} tabIndex={-1} className={`ui-dialog${props.size && props.size !== 'md' ? ` ${props.size}` : ''}`}>
        <div className="ui-dialog-head">
          <h2 id={titleId}>{props.title}</h2>
          {props.headerExtra}
          <IconButton aria-label="Close" onClick={props.onClose}>
            <X size={18} strokeWidth={1.8} />
          </IconButton>
        </div>
        <div className={`ui-dialog-body${props.flush ? ' flush' : ''}`}>{props.children}</div>
        {props.footer && <div className="ui-dialog-foot">{props.footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

/** Bottom sheet (mobile): grip, dragging down > 90 px closes it, safe area. */
export function Sheet(props: { title: ReactNode; onClose: () => void; onSubmit?: () => void; children: ReactNode; footer?: ReactNode; full?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const drag = useRef<{ y: number; dy: number } | null>(null);
  useModal(ref, props.onClose, props.onSubmit);
  const move = (dy: number) => {
    if (ref.current) ref.current.style.transform = dy > 0 ? `translateY(${dy}px)` : '';
  };
  return createPortal(
    <div className="ui-scrim ui-sheet-scrim" onMouseDown={(e) => e.target === e.currentTarget && props.onClose()}>
      <div ref={ref} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} className={`ui-sheet${props.full ? ' full' : ''}`}>
        <div
          className="ui-sheet-grip"
          onPointerDown={(e) => {
            drag.current = { y: e.clientY, dy: 0 };
            (e.target as HTMLElement).setPointerCapture(e.pointerId);
          }}
          onPointerMove={(e) => {
            if (!drag.current) return;
            drag.current.dy = e.clientY - drag.current.y;
            move(drag.current.dy);
          }}
          onPointerUp={() => {
            const d = drag.current;
            drag.current = null;
            if (d && d.dy > 90) props.onClose();
            else move(0);
          }}
        >
          <span />
        </div>
        <div className="ui-dialog-head" style={{ borderBottom: 'none', paddingTop: 4 }}>
          <h2 id={titleId}>{props.title}</h2>
          <IconButton aria-label="Close" onClick={props.onClose}>
            <X size={18} strokeWidth={1.8} />
          </IconButton>
        </div>
        <div className="ui-dialog-body" style={{ paddingTop: 4 }}>{props.children}</div>
        {props.footer && <div className="ui-dialog-foot">{props.footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

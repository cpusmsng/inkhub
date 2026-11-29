import { Check, X } from 'lucide-react';
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { registerToast } from './imperative';

export interface ToastInput {
  text: string;
  /** "Undo" or "Try again" */
  action?: { label: string; run: () => void };
  tone?: 'ok' | 'error' | 'info';
  /** ms, default 6 s */
  duration?: number;
  /** called on timeout (not after the action) – e.g. a delayed "mark note as done" */
  onTimeout?: () => void;
}

interface ToastItem extends ToastInput {
  id: number;
}

const Ctx = createContext<(t: ToastInput) => number>(() => 0);

/** `toast({ text, action })` – queue at the bottom center, 6 s, role="status". */
export const useToast = () => useContext(Ctx);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  // current list outside setState (side effects must not be in the updater – StrictMode calls it twice)
  const list = useRef<ToastItem[]>([]);
  const seq = useRef(0);
  const commit = (next: ToastItem[]) => {
    list.current = next;
    setItems(next);
  };
  const push = useCallback((t: ToastInput) => {
    const id = ++seq.current;
    // at most 3 at once; the oldest closes (and its onTimeout runs)
    const next = [...list.current, { ...t, id }];
    while (next.length > 3) next.shift()!.onTimeout?.();
    commit(next);
    return id;
  }, []);
  useEffect(() => void registerToast(push), [push]);
  const remove = useCallback((id: number, timedOut: boolean) => {
    const t = list.current.find((x) => x.id === id);
    if (!t) return;
    commit(list.current.filter((x) => x.id !== id));
    if (timedOut) t.onTimeout?.();
  }, []);
  return (
    <Ctx.Provider value={push}>
      {children}
      <div className="ui-toasts" aria-live="polite">
        {items.map((t) => (
          <ToastView key={t.id} t={t} onDone={(timedOut) => remove(t.id, timedOut)} />
        ))}
      </div>
    </Ctx.Provider>
  );
}

function ToastView({ t, onDone }: { t: ToastItem; onDone: (timedOut: boolean) => void }) {
  const done = useRef(onDone);
  done.current = onDone;
  const [hover, setHover] = useState(false);
  useEffect(() => {
    if (hover) return;
    const h = setTimeout(() => done.current(true), t.duration ?? 6000);
    return () => clearTimeout(h);
  }, [hover, t.duration]);
  return (
    <div className="ui-toast" role="status" onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>
      {t.tone === 'error' ? <span className="ui-dot danger" aria-hidden /> : t.tone === 'info' ? null : <Check size={16} strokeWidth={2} aria-hidden />}
      <span className="msg">{t.text}</span>
      {t.action && (
        <button
          type="button"
          onClick={() => {
            t.action!.run();
            onDone(false);
          }}
        >
          {t.action.label}
        </button>
      )}
      {!t.action && (
        <button type="button" className="x" aria-label="Close" onClick={() => onDone(true)}>
          <X size={14} strokeWidth={2} />
        </button>
      )}
    </div>
  );
}

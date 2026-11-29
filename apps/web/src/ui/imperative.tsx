import { useEffect, useState, useSyncExternalStore } from 'react';
import { Button } from './Button';
import { ConfirmDialog } from './Confirm';
import { Dialog } from './Dialog';
import type { ToastInput } from './Toast';

/**
 * Replacement for `confirm()`, `prompt()` and `alert()` (REDESIGN 1.3): callable outside components
 * too (`await askConfirm(...)`), rendered by `<DialogHost />` at the app root.
 */
type Req =
  | { kind: 'confirm'; title: string; body: string; confirmLabel: string; resolve: (v: boolean) => void }
  | { kind: 'prompt'; title: string; label: string; value: string; confirmLabel: string; resolve: (v: string | null) => void };

let current: Req | null = null;
const listeners = new Set<() => void>();
const set = (r: Req | null) => {
  current = r;
  for (const l of listeners) l();
};

/** Confirm an irreversible action. */
export function askConfirm(opts: { title: string; body: string; confirmLabel?: string }): Promise<boolean> {
  return new Promise((resolve) => set({ kind: 'confirm', confirmLabel: 'Delete', ...opts, resolve }));
}

/** Short text (widget name, rename). */
export function askText(opts: { title: string; label: string; value?: string; confirmLabel?: string }): Promise<string | null> {
  return new Promise((resolve) => set({ kind: 'prompt', value: '', confirmLabel: 'Save', ...opts, resolve }));
}

// toast outside React (ToastProvider registers itself)
let toastFn: ((t: ToastInput) => number) | null = null;
export const registerToast = (fn: (t: ToastInput) => number) => (toastFn = fn);
/** Notice instead of `alert()`. */
export const notify = (text: string, tone: ToastInput['tone'] = 'error') => toastFn?.({ text, tone });

function PromptDialog({ r }: { r: Extract<Req, { kind: 'prompt' }> }) {
  const [v, setV] = useState(r.value);
  const done = (x: string | null) => (set(null), r.resolve(x));
  return (
    <Dialog
      title={r.title}
      size="narrow"
      onClose={() => done(null)}
      onSubmit={() => v.trim() && done(v.trim())}
      footer={
        <>
          <span className="say" />
          <Button variant="ghost" onClick={() => done(null)}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!v.trim()} onClick={() => done(v.trim())}>
            {r.confirmLabel}
          </Button>
        </>
      }
    >
      <label className="ui-field">
        <span className="ui-label">{r.label}</span>
        <input data-autofocus className="ui-input" value={v} maxLength={80} onChange={(e) => setV(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && v.trim() && done(v.trim())} />
      </label>
    </Dialog>
  );
}

export function DialogHost() {
  const r = useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => current,
  );
  // reject unfinished questions when leaving the app
  useEffect(
    () => () => {
      if (current?.kind === 'confirm') current.resolve(false);
    },
    [],
  );
  if (!r) return null;
  if (r.kind === 'prompt') return <PromptDialog r={r} />;
  return (
    <ConfirmDialog title={r.title} confirmLabel={r.confirmLabel} onClose={() => (set(null), r.resolve(false))} onConfirm={() => r.resolve(true)}>
      <p>{r.body}</p>
    </ConfirmDialog>
  );
}

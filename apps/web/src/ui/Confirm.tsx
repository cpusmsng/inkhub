import { TriangleAlert } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Button } from './Button';
import { Dialog } from './Dialog';

/**
 * Confirmation of an irreversible action (States item 9) – the only kind of confirmation in the app.
 * Ordinary actions run right away and a toast offers "Undo".
 */
export function ConfirmDialog(props: {
  title: string;
  children: ReactNode;
  confirmLabel: string;
  onConfirm: () => Promise<unknown> | void;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      await props.onConfirm();
      props.onClose();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <Dialog
      role="alertdialog"
      size="narrow"
      title={props.title}
      onClose={props.onClose}
      onSubmit={() => void run()}
      footer={
        <>
          <span className="say" />
          <Button variant="ghost" onClick={props.onClose} data-autofocus>
            Keep it
          </Button>
          <Button variant="primary" className="ui-btn-danger-fill" onClick={() => void run()} disabled={busy}>
            {busy ? 'Working…' : props.confirmLabel}
          </Button>
        </>
      }
    >
      <div className="ui-confirm">
        <span className="ico" aria-hidden>
          <TriangleAlert size={20} strokeWidth={1.8} />
        </span>
        <div className="txt">
          {props.children}
          {error && <p className="cmp-err" role="alert">{error}</p>}
        </div>
      </div>
    </Dialog>
  );
}

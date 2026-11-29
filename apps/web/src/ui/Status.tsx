import { Check } from 'lucide-react';
import type { ReactNode } from 'react';
import type { MessageStatus } from '../api';
import { fmtTime } from '../format';

export type Tone = 'live' | 'warn' | 'info' | 'danger' | 'neutral';

/** Status always as a dot and a word. */
export function StatusPill(props: { tone: Tone; children: ReactNode; size?: 'md' | 'lg'; title?: string }) {
  return (
    <span className={`ui-pill ${props.tone}${props.size === 'lg' ? ' lg' : ''}`} title={props.title}>
      <span className="dot" aria-hidden />
      {props.children}
    </span>
  );
}

/**
 * Message delivery progress: Sent → (Waiting for device) → Shown HH:MM → Done.
 * Ended/canceled messages show only their final state.
 */
export function DeliverySteps(props: { status: MessageStatus; shownAt: string | null; untilAck: boolean }) {
  const { status } = props;
  if (status === 'canceled' || status === 'expired') {
    return <StatusPill tone="neutral">{status === 'canceled' ? 'Canceled' : props.shownAt ? `Ended · shown ${fmtTime(props.shownAt)}` : 'Ended'}</StatusPill>;
  }
  type Step = { label: string; state: 'done' | 'wait' | 'todo' };
  const shown = status === 'shown' || status === 'acked';
  const steps: Step[] = [{ label: status === 'sent' ? 'Scheduled' : 'Sent', state: 'done' }];
  if (status === 'waiting') steps.push({ label: 'Waiting for device', state: 'wait' });
  steps.push({ label: shown && props.shownAt ? `Shown ${fmtTime(props.shownAt)}` : 'Shown', state: shown ? 'done' : 'todo' });
  if (props.untilAck || status === 'acked') steps.push({ label: 'Done', state: status === 'acked' ? 'done' : 'todo' });
  return (
    <ol className="ui-steps" aria-label="Delivery status">
      {steps.map((s, i) => (
        <StepItem key={s.label} step={s} bar={i > 0} />
      ))}
    </ol>
  );
}

function StepItem({ step, bar }: { step: { label: string; state: 'done' | 'wait' | 'todo' }; bar: boolean }) {
  return (
    <>
      {bar && <li aria-hidden className={`bar${step.state === 'done' ? ' done' : ''}`} />}
      <li className={`step ${step.state}`}>
        <span className="mark" aria-hidden>
          {step.state === 'done' && <Check size={9} strokeWidth={3} />}
        </span>
        {step.label}
      </li>
    </>
  );
}

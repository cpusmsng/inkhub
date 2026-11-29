import { Check } from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';

/**
 * Row that can be swiped left on touch (80 px threshold) – e.g. mark a note as done.
 * Mouse and keyboard do not use it (they have a button in the row).
 */
export function SwipeRow(props: { children: ReactNode; onSwipe: () => void; label: string; className?: string; onMouseEnter?: () => void; onMouseLeave?: () => void; onFocus?: () => void }) {
  const [dx, setDx] = useState(0);
  const start = useRef<{ x: number; y: number; id: number; locked: boolean | null } | null>(null);
  return (
    <li
      className={`ui-swipe ${props.className ?? ''}`}
      onMouseEnter={props.onMouseEnter}
      onMouseLeave={props.onMouseLeave}
      onFocus={props.onFocus}
      onPointerDown={(e) => {
        if (e.pointerType !== 'touch') return;
        start.current = { x: e.clientX, y: e.clientY, id: e.pointerId, locked: null };
      }}
      onPointerMove={(e) => {
        const s = start.current;
        if (!s || s.id !== e.pointerId) return;
        const mx = e.clientX - s.x;
        const my = e.clientY - s.y;
        // decide the direction only after a few pixels (vertical move = page scroll)
        if (s.locked === null && Math.abs(mx) + Math.abs(my) > 8) s.locked = Math.abs(mx) > Math.abs(my);
        if (s.locked) setDx(Math.min(0, mx));
      }}
      onPointerUp={() => {
        const done = dx < -80;
        start.current = null;
        setDx(0);
        if (done) props.onSwipe();
      }}
      onPointerCancel={() => {
        start.current = null;
        setDx(0);
      }}
    >
      <div className="ui-swipe-bg" aria-hidden style={{ opacity: Math.min(1, -dx / 80) }}>
        <Check size={16} strokeWidth={2} />
        {props.label}
      </div>
      <div className="ui-swipe-fg" style={{ transform: dx ? `translateX(${dx}px)` : undefined, transition: dx ? 'none' : undefined }}>
        {props.children}
      </div>
    </li>
  );
}

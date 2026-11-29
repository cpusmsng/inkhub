import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';

export type MenuItem =
  | { kind?: 'item'; label: string; icon?: ReactNode; shortcut?: string; onSelect: () => void; danger?: boolean; disabled?: boolean; checked?: boolean }
  | { kind: 'sep' }
  | { kind: 'caption'; label: string };

/**
 * Dropdown menu: up/down arrows, Enter, Esc, a click outside closes it. The parent draws it
 * inside `.ui-pop-anchor` (positioned absolutely against it).
 */
export function Menu(props: { items: MenuItem[]; onClose: () => void; align?: 'left' | 'right'; up?: boolean; label?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(-1);
  const actionable = props.items.map((it, i) => ((it.kind ?? 'item') === 'item' && !(it as { disabled?: boolean }).disabled ? i : -1)).filter((i) => i >= 0);

  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    ref.current?.focus();
    const onDown = (e: MouseEvent | TouchEvent) => {
      const anchor = ref.current?.closest('.ui-pop-anchor');
      if (anchor && !anchor.contains(e.target as Node)) props.onClose();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('touchstart', onDown);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('touchstart', onDown);
      if (prev && document.contains(prev)) prev.focus();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const select = (i: number) => {
    const it = props.items[i];
    if (!it || (it.kind ?? 'item') !== 'item') return;
    const item = it as Extract<MenuItem, { onSelect: () => void }>;
    if (item.disabled) return;
    props.onClose();
    item.onSelect();
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      props.onClose();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!actionable.length) return;
      const pos = actionable.indexOf(active);
      const next = e.key === 'ArrowDown' ? (pos + 1) % actionable.length : (pos <= 0 ? actionable.length : pos) - 1;
      setActive(actionable[next]!);
    } else if (e.key === 'Enter' && active >= 0) {
      e.preventDefault();
      select(active);
    } else if (e.key === 'Tab') {
      props.onClose();
    }
  };

  return (
    <div
      ref={ref}
      role="menu"
      aria-label={props.label}
      tabIndex={-1}
      className={`ui-menu ${props.align ?? 'left'} ${props.up ? 'up' : 'down'}`}
      onKeyDown={onKey}
    >
      {props.items.map((it, i) => {
        if (it.kind === 'sep') return <div key={i} className="ui-menu-sep" role="separator" />;
        if (it.kind === 'caption') return <div key={i} className="ui-menu-caption">{it.label}</div>;
        return (
          <button
            key={i}
            type="button"
            role={it.checked !== undefined ? 'menuitemradio' : 'menuitem'}
            aria-checked={it.checked}
            className={`ui-menu-item${it.danger ? ' danger' : ''}`}
            data-active={active === i}
            disabled={it.disabled}
            onMouseEnter={() => setActive(i)}
            onClick={() => select(i)}
          >
            {it.icon}
            <span className="lbl">{it.label}</span>
            {it.shortcut && <span className="sc">{it.shortcut}</span>}
          </button>
        );
      })}
    </div>
  );
}

/** Button that opens a menu (e.g. "Show page ▾", "⋯"). */
export function MenuButton(props: {
  label?: ReactNode;
  ariaLabel?: string;
  icon?: ReactNode;
  items: MenuItem[];
  align?: 'left' | 'right';
  up?: boolean;
  variant?: 'secondary' | 'ghost' | 'icon';
  size?: 'sm' | 'md';
  chevron?: boolean;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const variant = props.variant ?? 'secondary';
  const cls = variant === 'icon' ? `ui-icon-btn${props.size === 'sm' ? ' sm' : ''}` : `ui-btn ${variant}${props.size === 'sm' ? ' sm' : ''}`;
  return (
    <div className="ui-pop-anchor">
      <button
        type="button"
        className={cls}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={props.ariaLabel}
        title={props.ariaLabel}
        disabled={props.disabled}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((o) => !o);
        }}
      >
        {props.icon}
        {props.label}
        {props.chevron !== false && variant !== 'icon' && <ChevronDown size={16} strokeWidth={1.8} />}
      </button>
      {open && <Menu items={props.items} onClose={() => setOpen(false)} align={props.align} up={props.up} label={props.ariaLabel} />}
    </div>
  );
}

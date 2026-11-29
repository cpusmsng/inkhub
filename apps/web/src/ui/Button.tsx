import { ChevronDown } from 'lucide-react';
import { forwardRef, useState, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { Menu, type MenuItem } from './Menu';

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger';
type Size = 'sm' | 'md' | 'lg';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
  /** icon on the left (lucide) */
  icon?: ReactNode;
  /** keyboard shortcut on the right, e.g. "N" or "⌘↵" */
  kbd?: string;
}

/** Button: at most one `primary` per screen. */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'secondary', size = 'md', icon, kbd, className, children, type = 'button', ...rest },
  ref,
) {
  const cls = ['ui-btn', variant, size === 'md' ? '' : size, kbd ? 'has-kbd' : '', className ?? ''].filter(Boolean).join(' ');
  return (
    <button ref={ref} type={type} className={cls} {...rest}>
      {icon}
      {children}
      {kbd && <Kbd>{kbd}</Kbd>}
    </button>
  );
});

export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  'aria-label': string;
  size?: 'sm' | 'md';
  outline?: boolean;
}

/** Icon-only button – `aria-label` is required. */
export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { size = 'md', outline, className, children, type = 'button', title, ...rest },
  ref,
) {
  const cls = ['ui-icon-btn', size === 'sm' ? 'sm' : '', outline ? 'outline' : '', className ?? ''].filter(Boolean).join(' ');
  return (
    <button ref={ref} type={type} className={cls} title={title ?? rest['aria-label']} {...rest}>
      {children}
    </button>
  );
});

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="ui-kbd">{children}</kbd>;
}

/** Main action + an arrow with more options (e.g. Publish / Publish and show now). */
export function SplitButton(props: { label: ReactNode; kbd?: string; onClick: () => void; disabled?: boolean; items: MenuItem[]; menuLabel: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="ui-split ui-pop-anchor">
      <Button variant="primary" kbd={props.kbd} onClick={props.onClick} disabled={props.disabled}>
        {props.label}
      </Button>
      <Button variant="primary" aria-label={props.menuLabel} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)} disabled={props.disabled}>
        <ChevronDown size={16} strokeWidth={1.8} />
      </Button>
      {open && <Menu items={props.items} onClose={() => setOpen(false)} align="right" />}
    </div>
  );
}

import { Search } from 'lucide-react';
import { forwardRef, useId, type InputHTMLAttributes, type ReactNode } from 'react';
import { Kbd } from './Button';

/** Label above the field, hint or error below it. The child gets `id` via a render function. */
export function Field(props: { label: ReactNode; hint?: ReactNode; error?: string | null; children: (id: string) => ReactNode; className?: string }) {
  const id = useId();
  return (
    <div className={`ui-field${props.className ? ` ${props.className}` : ''}`}>
      <label className="ui-label" htmlFor={id}>
        {props.label}
      </label>
      {props.children(id)}
      {props.error ? <span className="ui-error" role="alert">{props.error}</span> : props.hint ? <span className="ui-hint">{props.hint}</span> : null}
    </div>
  );
}

/** Field with a magnifier icon and a shortcut on the right (e.g. "/"). */
export const SearchField = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement> & { kbd?: string; label: string }>(function SearchField(
  { kbd, label, className, ...rest },
  ref,
) {
  return (
    <label className={`ui-input-wrap${className ? ` ${className}` : ''}`}>
      <Search size={16} strokeWidth={1.8} aria-hidden />
      <span className="sr-only">{label}</span>
      <input ref={ref} type="search" placeholder={label} {...rest} />
      {kbd && <Kbd>{kbd}</Kbd>}
    </label>
  );
});

import { useRef, type KeyboardEvent, type ReactNode } from 'react';

export interface Option<T extends string> {
  value: T;
  label: ReactNode;
  disabled?: boolean;
}

/** Left/right (up/down) arrows move the selection in a radio group. */
function useRadioKeys<T extends string>(options: Option<T>[], value: T, onChange: (v: T) => void) {
  const ref = useRef<HTMLDivElement>(null);
  const onKeyDown = (e: KeyboardEvent) => {
    const keys = ['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp'];
    if (!keys.includes(e.key)) return;
    e.preventDefault();
    const enabled = options.filter((o) => !o.disabled);
    const i = enabled.findIndex((o) => o.value === value);
    const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1;
    const next = enabled[(i + step + enabled.length) % enabled.length];
    if (!next) return;
    onChange(next.value);
    requestAnimationFrame(() => ref.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus());
  };
  return { ref, onKeyDown };
}

export function Segmented<T extends string>(props: { options: Option<T>[]; value: T; onChange: (v: T) => void; label: string; size?: 'sm' | 'md' }) {
  const k = useRadioKeys(props.options, props.value, props.onChange);
  return (
    <div ref={k.ref} role="radiogroup" aria-label={props.label} className={`ui-seg${props.size === 'sm' ? ' sm' : ''}`} onKeyDown={k.onKeyDown}>
      {props.options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={o.value === props.value}
          tabIndex={o.value === props.value ? 0 : -1}
          disabled={o.disabled}
          onClick={() => props.onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function ChoiceChips<T extends string>(props: { options: Option<T>[]; value: T; onChange: (v: T) => void; label: string }) {
  const k = useRadioKeys(props.options, props.value, props.onChange);
  return (
    <div ref={k.ref} role="radiogroup" aria-label={props.label} className="ui-chips" onKeyDown={k.onKeyDown}>
      {props.options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          className="ui-chip"
          aria-checked={o.value === props.value}
          tabIndex={o.value === props.value ? 0 : -1}
          disabled={o.disabled}
          onClick={() => props.onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Switch(props: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean; id?: string }) {
  return (
    <button
      id={props.id}
      type="button"
      role="switch"
      className="ui-switch"
      aria-checked={props.checked}
      aria-label={props.label}
      disabled={props.disabled}
      onClick={() => props.onChange(!props.checked)}
    />
  );
}

/** Row with text on the left and a switch on the right. */
export function SwitchRow(props: { checked: boolean; onChange: (v: boolean) => void; label: string; hint?: ReactNode; disabled?: boolean }) {
  return (
    <div className="ui-switch-row">
      <span className="txt">
        <span style={{ fontWeight: 550 }}>{props.label}</span>
        {props.hint && <span className="meta">{props.hint}</span>}
      </span>
      <Switch checked={props.checked} onChange={props.onChange} label={props.label} disabled={props.disabled} />
    </div>
  );
}

/** Panel colors – the caller supplies the values (hex) from @inkhub/render-core. */
export function PaletteSwatches<T extends string>(props: { colors: { value: T; label: string; hex: string }[]; value: T; onChange: (v: T) => void; label: string }) {
  const options = props.colors.map((c) => ({ value: c.value, label: c.label }));
  const k = useRadioKeys(options, props.value, props.onChange);
  return (
    <div ref={k.ref} role="radiogroup" aria-label={props.label} className="ui-swatches" onKeyDown={k.onKeyDown}>
      {props.colors.map((c) => (
        <button
          key={c.value}
          type="button"
          role="radio"
          className="ui-swatch"
          aria-checked={c.value === props.value}
          aria-label={c.label}
          title={c.label}
          tabIndex={c.value === props.value ? 0 : -1}
          style={{ background: c.hex }}
          onClick={() => props.onChange(c.value)}
        />
      ))}
    </div>
  );
}

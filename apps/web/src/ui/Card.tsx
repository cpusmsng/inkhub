import type { CSSProperties, HTMLAttributes, ReactNode } from 'react';

export function Card({ pad, clickable, className, ...rest }: HTMLAttributes<HTMLDivElement> & { pad?: boolean; clickable?: boolean }) {
  return <div className={['ui-card', pad ? 'pad' : '', clickable ? 'clickable' : '', className ?? ''].filter(Boolean).join(' ')} {...rest} />;
}

/** Card with a header (title + actions on the right) and a body. */
export function Section(props: { title: ReactNode; actions?: ReactNode; children: ReactNode; label?: string; className?: string; bodyClassName?: string; id?: string }) {
  return (
    <section id={props.id} className={`ui-card${props.className ? ` ${props.className}` : ''}`} aria-label={props.label}>
      <div className="ui-section-head">
        <h2>{props.title}</h2>
        {props.actions && <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>{props.actions}</div>}
      </div>
      <div className={props.bodyClassName ?? 'ui-section-body'}>{props.children}</div>
    </section>
  );
}

export function Skeleton(props: { w?: number | string; h?: number | string; style?: CSSProperties; className?: string }) {
  return <span aria-hidden className={`ui-skel${props.className ? ` ${props.className}` : ''}`} style={{ width: props.w ?? '100%', height: props.h ?? 14, ...props.style }} />;
}

export function EmptyState(props: { icon?: ReactNode; title: ReactNode; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="ui-empty">
      {props.icon && <span className="ico">{props.icon}</span>}
      <h3>{props.title}</h3>
      {props.children && <p>{props.children}</p>}
      {props.action}
    </div>
  );
}

import { stringify } from '@inkhub/render-core';
import { useState } from 'react';

/**
 * Value tree ("pick a field by clicking in the tree of the source's last response");
 * a click on a leaf returns the path (e.g. `weather.today.max`). Used by the editor and
 * the custom source settings (response and transform output).
 */
export function FieldTree({ vars, onPick, prefix = '', depth = 0 }: { vars: unknown; onPick: (path: string) => void; prefix?: string; depth?: number }) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  if (vars === null || typeof vars !== 'object') return null;
  const entries = Array.isArray(vars) ? vars.slice(0, 8).map((v, i) => [String(i), v] as const) : Object.entries(vars as Record<string, unknown>);
  return (
    <ul className="tree" style={{ paddingLeft: depth ? 12 : 0 }}>
      {entries.map(([k, v]) => {
        const path = prefix ? `${prefix}.${k}` : k;
        const branch = v !== null && typeof v === 'object';
        return (
          <li key={path}>
            {branch ? (
              <>
                <button type="button" className="tree-branch" onClick={() => setOpen((o) => ({ ...o, [path]: !o[path] }))}>
                  {open[path] ? '▾' : '▸'} {k}
                  {Array.isArray(v) && <span className="muted"> [{v.length}]</span>}
                </button>
                {open[path] && <FieldTree vars={v} onPick={onPick} prefix={path} depth={depth + 1} />}
              </>
            ) : (
              <button type="button" className="tree-leaf" onClick={() => onPick(path)} title={`Insert {{ ${path} }}`}>
                <span>{k}</span>
                <span className="muted ellipsis">{stringify(v) || '–'}</span>
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** Tree of a value that is not an object (text, number): shows it directly. */
export function ValueTree({ value, onPick }: { value: unknown; onPick: (path: string) => void }) {
  if (value !== null && typeof value === 'object') return <FieldTree vars={value} onPick={onPick} />;
  return <pre className="logs">{value === null || value === undefined ? '(empty)' : String(value).slice(0, 4000)}</pre>;
}

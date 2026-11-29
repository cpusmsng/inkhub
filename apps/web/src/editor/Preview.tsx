import type { Page } from '@inkhub/protocol';
import { useEffect, useRef, useState } from 'react';
import { Segmented } from '../ui/Choice';
import { DeviceFrame } from '../ui/DeviceFrame';

/**
 * "As on the display": the server renders the current draft with the same code
 * that goes to the device (debounce ~400 ms). Text that does not fit (X-Truncated header, page
 * element ids) goes to the pre-publish check via `onIssues`.
 */
export function Preview({ page, onIssues }: { page: Page; onIssues?: (truncated: string[], error: string | null) => void }) {
  const [sim, setSim] = useState<'perceived' | 'ideal'>('perceived');
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const urlRef = useRef<string | null>(null);
  const issues = useRef(onIssues);
  issues.current = onIssues;
  const key = JSON.stringify(page) + sim;

  useEffect(() => {
    let alive = true;
    const t = setTimeout(async () => {
      setBusy(true);
      try {
        const res = await fetch(`/api/render/preview.png?palette=${sim}`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(page),
        });
        if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${res.status}`);
        const u = URL.createObjectURL(await res.blob());
        if (!alive) return URL.revokeObjectURL(u);
        if (urlRef.current) URL.revokeObjectURL(urlRef.current);
        urlRef.current = u;
        setUrl(u);
        setError(null);
        issues.current?.((res.headers.get('X-Truncated') ?? '').split(',').filter(Boolean), null);
      } catch (e) {
        if (!alive) return;
        setError((e as Error).message);
        issues.current?.([], (e as Error).message);
      } finally {
        if (alive) setBusy(false);
      }
    }, 400);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [key]);

  return (
    <div className="ed-preview">
      <div className="ed-preview-head">
        <span className="overline">
          As on the display{busy && <span className="meta"> · rendering…</span>}
        </span>
        <Segmented
          size="sm"
          label="Preview colors"
          value={sim}
          onChange={setSim}
          options={[
            { value: 'perceived', label: 'As on the panel' },
            { value: 'ideal', label: 'Ideal' },
          ]}
        />
      </div>
      <DeviceFrame size="card" alt="Server preview" src={url} portrait={page.orientation === 'portrait'} />
      {error && <p className="cmp-err">{error}</p>}
    </div>
  );
}

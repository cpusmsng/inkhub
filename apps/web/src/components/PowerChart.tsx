import { useId, useMemo, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import type { TelemetryHistory } from '../api-f5';

/**
 * Battery chart in the Power tile (Home): percent over the chosen period on a fixed
 * 0–100 % axis, USB spans below it. Hovering (or touch, arrow keys) shows the nearest
 * reading: percent, voltage, USB and time.
 */

export const PC_W = 300;
export const PC_H = 64;
/** USB strip below the chart */
const USB_H = 3;
const PLOT_B = PC_H - USB_H - 3;
const PLOT_T = 3;

export interface PowerPoint {
  t: number;
  x: number;
  y: number;
  pct: number;
  mv: number | null;
  usb: boolean;
}

/** Geometry (tests in PowerChart.test.ts): points with percent, a line with gaps, USB spans. */
export function powerChart(h: TelemetryHistory) {
  const t0 = Date.parse(h.since);
  const t1 = Date.parse(h.until);
  const span = Math.max(1, t1 - t0);
  const x = (t: number) => ((t - t0) / span) * PC_W;
  const y = (pct: number) => PLOT_T + (1 - Math.min(100, Math.max(0, pct)) / 100) * (PLOT_B - PLOT_T);
  const points: PowerPoint[] = [];
  for (const p of h.points) {
    if (p.pct == null) continue;
    const t = Date.parse(p.t);
    points.push({ t, x: x(t), y: y(p.pct), pct: p.pct, mv: p.mv, usb: p.usb });
  }
  // a gap longer than 3 buckets (offline) = broken line
  const gap = h.bucket_s * 3000;
  let d = '';
  let prev = -Infinity;
  for (const p of points) {
    d += `${d && p.t - prev <= gap ? 'L' : 'M'}${p.x.toFixed(1)},${p.y.toFixed(1)}`;
    prev = p.t;
  }
  const bucketW = Math.max(1, ((h.bucket_s * 1000) / span) * PC_W);
  const usb = h.points.filter((p) => p.usb).map((p) => ({ x: x(Date.parse(p.t)), w: bucketW }));
  return { points, d, usb, grid: [y(100), y(50), y(0)] };
}

/** Index of the point nearest to x (points are sorted by time). */
export function nearestIndex(points: readonly { x: number }[], px: number): number {
  let best = -1;
  let dist = Infinity;
  for (const [i, p] of points.entries()) {
    const dx = Math.abs(p.x - px);
    if (dx < dist) {
      dist = dx;
      best = i;
    }
  }
  return best;
}

const fmtDay = (ms: number) =>
  new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
  }).format(ms);
const fmtHour = (ms: number) =>
  new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
  }).format(ms);
const fmtWhen = (ms: number) =>
  new Intl.DateTimeFormat('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  }).format(ms);
const volts = (mv: number) => `${(mv / 1000).toFixed(2)} V`;

/** `range` = period switch (above the chart); the axis below the chart shows the period too. */
export function PowerChart({ h, days, range }: { h: TelemetryHistory | null; days: number; range?: ReactNode }) {
  const head = (usb: boolean) => (
    <div className="pc-head">
      {range}
      {usb && (
        <span className="pc-key">
          <i aria-hidden /> USB
        </span>
      )}
    </div>
  );
  if (!h)
    return (
      <div className="pc">
        {head(false)}
        <span className="meta">loading chart…</span>
      </div>
    );
  return <PowerPlot h={h} days={days} head={head} />;
}

function PowerPlot({ h, days, head }: { h: TelemetryHistory; days: number; head: (usb: boolean) => ReactNode }) {
  const c = useMemo(() => powerChart(h), [h]);
  const [active, setActive] = useState<number | null>(null);
  const tipId = useId();
  const t0 = Date.parse(h.since);
  const t1 = Date.parse(h.until);
  const startLabel = days <= 1 ? `yesterday ${fmtHour(t0)}` : fmtDay(t0);
  const period = days <= 1 ? 'the last 24 hours' : `the last ${days} days`;

  if (c.points.length < 2) {
    return (
      <div className="pc">
        {head(false)}
        <span className="meta">chart after the first readings</span>
      </div>
    );
  }

  const pick = (e: PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const px = ((e.clientX - r.left) / Math.max(1, r.width)) * PC_W;
    setActive(nearestIndex(c.points, px));
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const last = c.points.length - 1;
    const cur = active ?? last;
    const next = e.key === 'ArrowLeft' ? cur - 1 : e.key === 'ArrowRight' ? cur + 1 : e.key === 'Home' ? 0 : e.key === 'End' ? last : null;
    if (next == null) {
      if (e.key === 'Escape') setActive(null);
      return;
    }
    e.preventDefault();
    setActive(Math.max(0, Math.min(last, next)));
  };

  const p = active != null ? c.points[active] : null;
  const pcts = c.points.map((q) => q.pct);
  const summary = `Battery over ${period}: from ${Math.min(...pcts)} to ${Math.max(...pcts)} %, now ${pcts[pcts.length - 1]} %. Use the left and right arrows to step through readings.`;
  // keep the tooltip inside the tile near the edges
  const left = p ? Math.min(82, Math.max(18, (p.x / PC_W) * 100)) : 0;

  return (
    <figure className="pc">
      {head(c.usb.length > 0)}
      <div className="pc-body">
        <span className="pc-axis-y" aria-hidden>
          <span>100</span>
          <span>50</span>
          <span>0 %</span>
        </span>
        <div
          className="pc-plot"
          tabIndex={0}
          role="img"
          aria-label={summary}
          aria-describedby={p ? tipId : undefined}
          onPointerMove={pick}
          onPointerDown={pick}
          onPointerLeave={(e) => e.pointerType === 'mouse' && setActive(null)}
          onBlur={() => setActive(null)}
          onKeyDown={onKey}
        >
          <svg viewBox={`0 0 ${PC_W} ${PC_H}`} preserveAspectRatio="none" aria-hidden>
            {c.grid.map((gy, i) => (
              <line key={i} x1={0} x2={PC_W} y1={gy} y2={gy} className="pc-grid" vectorEffect="non-scaling-stroke" />
            ))}
            {c.usb.map((u, i) => (
              <rect key={i} x={u.x} y={PC_H - USB_H} width={u.w} height={USB_H} className="pc-usb" />
            ))}
            <path d={c.d} className="pc-line" vectorEffect="non-scaling-stroke" />
            {p && <line x1={p.x} x2={p.x} y1={0} y2={PC_H} className="pc-cross" vectorEffect="non-scaling-stroke" />}
          </svg>
          {p && (
            <span
              className="pc-dot"
              style={{
                left: `${(p.x / PC_W) * 100}%`,
                top: `${(p.y / PC_H) * 100}%`,
              }}
              aria-hidden
            />
          )}
          {p && (
            <span id={tipId} className="pc-tip" role="status" style={{ left: `${left}%` }}>
              <strong className="tnum">{p.pct} %</strong>
              {p.mv != null && <span className="tnum">{volts(p.mv)}</span>}
              {p.usb && <span>USB</span>}
              <span className="pc-when">{fmtWhen(p.t)}</span>
            </span>
          )}
        </div>
      </div>
      <figcaption className="pc-axis">
        <span>{startLabel}</span>
        <span>{t1 - Date.now() < 3_600_000 ? 'now' : fmtDay(t1)}</span>
      </figcaption>
    </figure>
  );
}

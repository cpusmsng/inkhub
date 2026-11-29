import { useQuery } from '@tanstack/react-query';
import { apiBattery, type BatteryHistory, type BatteryReset, type HealthLevel } from '../api-battery';
import { fmtDateTime } from '../format';
import './battery.css';

/**
 * Battery and restarts (firmware 0.3.1): resting voltage and minimum under load over 30 days with
 * restart markers, a plain-language verdict, the restart log and a CSV export of telemetry.
 * Inline SVG without a library (like the battery chart).
 */

const W = 320;
const H = 140;
const PAD_L = 34;
const PAD_R = 4;
const PAD_T = 6;
const PAD_B = 16;
const Y_MIN = 3000;
const Y_MAX = 4300;

export const volts = (mv: number | null | undefined, digits = 2) => (mv == null ? '–' : `${(mv / 1000).toFixed(digits)} V`);

/** "0.3.0" < "0.3.1" by numbers (not as text). */
export function olderThan(v: string, than: string): boolean {
  const a = v.split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  const b = than.split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0);
  return false;
}

const fmtDay = (iso: string) => new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' }).format(new Date(iso));

const LEVEL: Record<HealthLevel, { pill: string; tone: string }> = {
  unknown: { pill: 'not enough data', tone: 'muted' },
  ok: { pill: 'fine', tone: 'ok' },
  watch: { pill: 'watch', tone: 'warn' },
  bad: { pill: 'probably worn out', tone: 'bad' },
};

/** Chart geometry (tests in BatteryHealth.test.ts). */
export function voltageChart(h: BatteryHistory) {
  const t0 = Date.parse(h.since);
  const t1 = Date.parse(h.until);
  const x = (iso: string) => PAD_L + ((Date.parse(iso) - t0) / Math.max(1, t1 - t0)) * (W - PAD_L - PAD_R);
  const y = (mv: number) => {
    const c = Math.min(Y_MAX, Math.max(Y_MIN, mv));
    return PAD_T + (1 - (c - Y_MIN) / (Y_MAX - Y_MIN)) * (H - PAD_B - PAD_T);
  };
  const line = (pick: (p: BatteryHistory['points'][number]) => number | null) => {
    const segs: string[] = [];
    let cur = '';
    let prevT = 0;
    for (const p of h.points) {
      const v = pick(p);
      if (v == null) continue;
      const t = Date.parse(p.t);
      // gap (offline, USB without load measurement) = broken line
      if (cur && t - prevT > h.bucket_s * 3000) {
        segs.push(cur);
        cur = '';
      }
      cur += `${cur ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(v).toFixed(1)}`;
      prevT = t;
    }
    if (cur) segs.push(cur);
    return segs.join(' ');
  };
  const bucketW = ((h.bucket_s * 1000) / Math.max(1, t1 - t0)) * (W - PAD_L - PAD_R);
  return {
    rest: line((p) => p.rest_mv),
    load: line((p) => p.load_mv),
    usb: h.points.filter((p) => p.usb).map((p) => ({ x: x(p.t), w: Math.max(1, bucketW) })),
    resets: h.resets
      .filter((r) => Date.parse(r.at) >= t0 && Date.parse(r.at) <= t1)
      .map((r) => ({ x: x(r.at), cls: r.class, label: `${fmtDateTime(r.at)}: ${r.label}` })),
    y,
  };
}

function VoltageChart({ h }: { h: BatteryHistory }) {
  const c = voltageChart(h);
  const loadBad = h.thresholds.loadBadMv;
  const label = `Battery voltage over 30 days: resting ${volts(h.health.stats.rest_mv)}, minimum under load ${volts(h.health.stats.load_min_mv)}, restarts ${c.resets.length}`;
  return (
    <figure className="bat-chart">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label} preserveAspectRatio="none">
        {[4200, 3700, loadBad, 3000].map((v) => (
          <g key={v}>
            <line x1={PAD_L} x2={W - PAD_R} y1={c.y(v)} y2={c.y(v)} className={v === loadBad ? 'f5-grid low' : 'f5-grid'} />
            <text x={PAD_L - 4} y={c.y(v) + 3} className="f5-axis" textAnchor="end">
              {volts(v, 1)}
            </text>
          </g>
        ))}
        {c.usb.map((u, i) => (
          <rect key={i} x={u.x} y={H - PAD_B + 2} width={u.w} height={4} className="f5-usb" />
        ))}
        {c.resets.map((r, i) => (
          <line key={i} x1={r.x} x2={r.x} y1={PAD_T} y2={H - PAD_B} className={`bat-reset ${r.cls}`} vectorEffect="non-scaling-stroke">
            <title>{r.label}</title>
          </line>
        ))}
        <path d={c.rest} className="f5-line" vectorEffect="non-scaling-stroke" />
        <path d={c.load} className="bat-load" vectorEffect="non-scaling-stroke" />
        <text x={PAD_L} y={H - 1} className="f5-axis">
          {fmtDay(h.since)}
        </text>
        <text x={W - PAD_R} y={H - 1} className="f5-axis" textAnchor="end">
          today
        </text>
      </svg>
      <figcaption className="small muted bat-legend">
        <span><i className="bat-key rest" /> resting</span>
        <span><i className="bat-key load" /> minimum under load</span>
        <span><i className="bat-key power" /> restart from brownout / power loss</span>
        <span><i className="bat-key other" /> other restart</span>
        {c.usb.length > 0 && <span><i className="f5-usb-dot" /> on USB</span>}
      </figcaption>
    </figure>
  );
}

const CLASS_TONE: Record<BatteryReset['class'], string> = { power: 'bad', empty: 'warn', crash: 'warn', normal: '', legacy: 'muted' };

function ResetLog({ resets }: { resets: BatteryReset[] }) {
  if (!resets.length) return <p className="small muted">No restarts yet (only normal wake-ups).</p>;
  return (
    <table className="bat-log">
      <thead>
        <tr>
          <th>Time</th>
          <th>Cause</th>
          <th>Voltage before</th>
          <th>USB</th>
        </tr>
      </thead>
      <tbody>
        {resets.map((r, i) => (
          <tr key={`${r.at}-${i}`} className={CLASS_TONE[r.class]}>
            <td data-label="Time">{fmtDateTime(r.at)}</td>
            <td data-label="Cause">
              {r.label}
              {r.prev_state === 'awake' && (r.class === 'power' || r.class === 'empty') && (
                <span className="small muted"> · lost power while awake{r.prev_phase ? `, ${r.prev_phase}` : ''}</span>
              )}
            </td>
            <td data-label="Voltage before">
              {r.prev_last_mv != null || r.prev_min_mv != null ? (
                <>
                  {volts(r.prev_last_mv)}
                  {r.prev_min_mv != null && <span className="small muted"> · min {volts(r.prev_min_mv)}</span>}
                </>
              ) : r.rest_mv != null ? (
                <span className="muted">after start {volts(r.rest_mv)}</span>
              ) : (
                '–'
              )}
            </td>
            <td data-label="USB">{r.usb == null ? '–' : r.usb ? 'yes' : 'no'}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Thresholds({ h }: { h: BatteryHistory }) {
  const t = h.thresholds;
  return (
    <details className="bat-help small">
      <summary>How this is judged</summary>
      <ul>
        <li>
          Firmware 0.3.1 measures the <b>resting</b> voltage (on wake-up, before Wi-Fi) and the <b>minimum under load</b> (connecting Wi-Fi,
          talking to the server, redrawing the display – the highest draw). The difference is proportional to the cell's internal resistance, which grows with age.
        </li>
        <li>
          Drop under load (median over {t.windowDays} days on battery): up to {volts(t.sagWatchMv)} fine, from {volts(t.sagWatchMv)}{' '}
          watch, from {volts(t.sagBadMv)} worn out.
        </li>
        <li>
          Minimum under load with a charged battery (at least {volts(t.chargedRestMv)} resting): below {volts(t.loadWatchMv)} watch, below{' '}
          {volts(t.loadBadMv)} at least twice worn out – at that voltage the regulator can no longer hold 3.3 V and the chip restarts (brownout).
        </li>
        <li>
          A restart from <b>brownout</b> or <b>power loss while awake</b> with the battery above {volts(t.emptyMv)} = worn out.
          Below {volts(t.emptyMv)} the battery is just empty (charge it).
        </li>
        <li>
          Drop of the resting voltage over 24 h on battery: from {volts(t.dropWatchMv)} watch, from {volts(t.dropBadMv)} worn out. The first 2 h
          after unplugging USB do not count.
        </li>
        <li>
          The % estimate jumps by {t.pctJump} or more points between neighboring readings at least {t.pctJumpCount}× = watch.
        </li>
        <li>When "worn out", the device.battery_warning webhook fires, at most once a day.</li>
      </ul>
    </details>
  );
}

export function BatteryHealth({ deviceId }: { deviceId: string }) {
  const q = useQuery({ queryKey: ['battery', deviceId], queryFn: () => apiBattery.history(deviceId, 30), refetchInterval: 5 * 60_000 });
  const h = q.data;
  const lv = h ? LEVEL[h.health.level] : null;
  const others = h ? h.health.reasons.filter((r) => r.text !== h.health.verdict) : [];
  return (
    <details className="f5-section bat">
      <summary>
        Battery and restarts {lv && <span className={`pill bat-pill ${lv.tone}`}>{lv.pill}</span>}
      </summary>
      {q.isLoading && <p className="small muted">Loading…</p>}
      {q.isError && <p className="err">{(q.error as Error).message}</p>}
      {h && (
        <div className="stack-sm bat-body">
          <p className={`bat-verdict ${lv!.tone}`}>{h.health.verdict}</p>
          {others.length > 0 && (
            <ul className="bat-reasons small">
              {others.map((r) => (
                <li key={r.code} className={r.severity}>
                  {r.text}
                </li>
              ))}
            </ul>
          )}
          <dl className="stats bat-stats">
            <div><dt>Resting</dt><dd>{volts(h.health.stats.rest_mv)}</dd></div>
            <div><dt>Drop under load</dt><dd>{volts(h.health.stats.sag_median_mv)}{h.health.stats.sag_max_mv != null && <span className="muted"> · max {volts(h.health.stats.sag_max_mv)}</span>}</dd></div>
            <div><dt>Minimum (7 days)</dt><dd>{volts(h.health.stats.load_min_mv)}</dd></div>
            <div><dt>Brownouts (7 days)</dt><dd>{h.health.stats.brownouts}</dd></div>
          </dl>
          {h.points.some((p) => p.rest_mv != null) ? <VoltageChart h={h} /> : <p className="small muted">Voltage chart: no data yet.</p>}
          <h3 className="bat-h">Recent restarts</h3>
          <div className="bat-log-wrap">
            <ResetLog resets={h.resets} />
          </div>
          <Thresholds h={h} />
          <div className="f5-actions">
            <a className="btn" href={apiBattery.csvUrl(deviceId)} download>
              Download telemetry (CSV, 90 days)
            </a>
            {h.fw && olderThan(h.fw, '0.3.1') && <span className="small muted">Voltage under load and restart causes are measured from firmware 0.3.1 on (now {h.fw}).</span>}
          </div>
        </div>
      )}
    </details>
  );
}

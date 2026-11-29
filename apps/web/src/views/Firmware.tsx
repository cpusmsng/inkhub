import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createElement, useEffect, useState, type FormEvent } from 'react';
import { apiF5 } from '../api-f5';
import './f5.css';
import { askConfirm } from '../ui/imperative';

/**
 * Firmware (admin): upload versions, a shared OTA target, device status and the web flasher
 * (ESP Web Tools from the app bundle, pinned version). Build steps: docs/DEPLOYMENT.md.
 */

const kb = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(2)} MB` : `${Math.round(n / 1024)} kB`);
const fmtDate = (iso: string) => new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(iso));

/**
 * ESP Web Tools (the `esp-web-install-button` web component) is in the app bundle (npm, pinned
 * version, lazy chunk), not from a CDN: a third-party script in an admin session could flash firmware.
 */
function useEspWebTools(enabled: boolean): 'idle' | 'loading' | 'ready' | 'error' {
  const [state, setState] = useState<'idle' | 'loading' | 'ready' | 'error'>(() => (customElements.get('esp-web-install-button') ? 'ready' : 'idle'));
  useEffect(() => {
    if (!enabled || state !== 'idle') return;
    setState('loading');
    import('esp-web-tools/dist/install-button.js').then(
      () => setState('ready'),
      () => setState('error'),
    );
  }, [enabled, state]);
  return state;
}

function WebFlasher({ hasMerged }: { hasMerged: boolean }) {
  const [open, setOpen] = useState(false);
  const tools = useEspWebTools(open);
  const serial = typeof navigator !== 'undefined' && 'serial' in navigator;
  return (
    <div className="stack-sm">
      <h3>Web flasher (by cable)</h3>
      <p className="small muted">
        Flashes the full image (bootloader, partition table, app) over USB-C straight from the browser. <strong>Erases Wi-Fi and pairing</strong> – the device then
        runs setup and pairing again (settings on the server stay). Use OTA for regular updates. Works in Chrome/Edge on a computer (Web Serial); a
        CH340 may need a driver.
      </p>
      {!serial && <p className="err">This browser does not support Web Serial. Use Chrome or Edge on a computer.</p>}
      {!hasMerged && <p className="small">First upload a merged image (<code>eink-merged.bin</code>) for one of the versions.</p>}
      {hasMerged && serial && !open && (
        <button type="button" className="btn" onClick={() => setOpen(true)}>
          Prepare flasher
        </button>
      )}
      {open && tools === 'loading' && <p className="small muted">Loading ESP Web Tools…</p>}
      {open && tools === 'error' && <p className="err">ESP Web Tools failed to load.</p>}
      {open && tools === 'ready' && createElement('esp-web-install-button', { manifest: '/api/flasher/manifest.json' })}
    </div>
  );
}

export function Firmware() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['firmware'], queryFn: apiF5.firmware, refetchInterval: 30_000 });
  const done = () => {
    void qc.invalidateQueries({ queryKey: ['firmware'] });
    void qc.invalidateQueries({ queryKey: ['devices'] });
  };
  const [file, setFile] = useState<File | null>(null);
  const [kind, setKind] = useState<'app' | 'merged'>('app');
  const [version, setVersion] = useState('');
  const upload = useMutation({ mutationFn: () => apiF5.uploadFirmware(file!, kind, version), onSuccess: () => (setFile(null), setVersion(''), done()) });
  const target = useMutation({ mutationFn: apiF5.setFirmwareTarget, onSuccess: done });
  const del = useMutation({ mutationFn: apiF5.deleteFirmware, onSuccess: done });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (file) upload.mutate();
  };
  const data = q.data;
  return (
    <section className="card pad stack-sm">
      <h2>Firmware and OTA</h2>
      <p className="small muted">
        A device gets the offer on its next contact if its version differs from the target (on battery only above the set percentage). The new version is marked valid
        only after a successful sync; otherwise the device rolls back to the previous one and reports it. Build and merged image: <code>firmware/tools/build-release.ps1</code>.
      </p>
      <form className="row" onSubmit={submit}>
        <input className="input grow" type="file" accept=".bin,application/octet-stream" onChange={(e) => setFile(e.target.files?.[0] ?? null)} aria-label="Firmware file" />
        <select className="input" value={kind} onChange={(e) => setKind(e.target.value as 'app' | 'merged')} aria-label="Kind">
          <option value="app">firmware.bin (OTA)</option>
          <option value="merged">eink-merged.bin (flasher)</option>
        </select>
        <input className="input" style={{ width: 110 }} value={version} onChange={(e) => setVersion(e.target.value)} placeholder="version (auto)" aria-label="Version" />
        <button className="btn primary" disabled={!file || upload.isPending}>
          Upload
        </button>
      </form>
      {upload.isError && <p className="err">{(upload.error as Error).message}</p>}
      {upload.isSuccess && <p className="ok">Uploaded: {upload.data.version}</p>}

      {data && data.versions.length > 0 && (
        <table className="f5-fw-table">
          <thead>
            <tr>
              <th>Target</th>
              <th>Version</th>
              <th className="hide-sm">Size</th>
              <th className="hide-sm">SHA-256</th>
              <th>Flasher</th>
              <th />
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>
                <input type="radio" name="fw-target" checked={!data.target} onChange={() => target.mutate(null)} aria-label="No update" />
              </td>
              <td colSpan={5} className="muted">
                no update
              </td>
            </tr>
            {data.versions.map((v) => (
              <tr key={v.version}>
                <td>
                  <input type="radio" name="fw-target" checked={data.target === v.version} onChange={() => target.mutate(v.version)} aria-label={`Target ${v.version}`} />
                </td>
                <td className="mono">
                  {v.version}
                  <div className="small muted">{fmtDate(v.createdAt)}</div>
                </td>
                <td className="hide-sm">{kb(v.size)}</td>
                <td className="hide-sm mono small" title={v.sha256}>
                  {v.sha256.slice(0, 12)}…
                </td>
                <td>{v.merged ? kb(v.merged.size) : '–'}</td>
                <td>
                  <button
                    type="button"
                    className="btn small danger"
                    onClick={() => void askConfirm({ title: `Delete firmware ${v.version}?`, body: 'The file is deleted from the server; displays running this version keep running.' }).then((ok) => ok && del.mutate(v.version))}
                    disabled={del.isPending}
                  >
                    Delete
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {target.isError && <p className="err">{(target.error as Error).message}</p>}

      {data && data.devices.length > 0 && (
        <ul className="list">
          {data.devices.map((d) => (
            <li key={d.id} className="list-row small">
              <span className="strong">{d.name}</span>
              <span className="mono">{d.fw ?? '?'}</span>
              <span className={`pill ${d.ota.state === 'current' ? 'ok' : d.ota.state === 'failed' || d.ota.state === 'backoff' ? 'warn' : 'muted'}`}>{d.ota.text}</span>
            </li>
          ))}
        </ul>
      )}
      <WebFlasher hasMerged={!!data?.versions.some((v) => v.merged)} />
    </section>
  );
}

/**
 * Device simulator. Behaves like the firmware: pairing, sync, frame download and verification
 * (CRC, etag), buttons, long-poll. Saves every new frame as a PNG (perceived colors).
 *
 *   pnpm sim pair  --server http://localhost:3000
 *   pnpm sim sync
 *   pnpm sim press KEY0 short
 *   pnpm sim loop          (USB mode: sync + wait in a loop)
 *
 * State (token, etag "on the display") is in tools/device-sim/out/state.json.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { ButtonKey, PressType, SyncResponse } from '@inkhub/protocol';
import { decodeEif, IndexedFrame } from '@inkhub/render-core';
import { PNG } from 'pngjs';

const OUT = fileURLToPath(new URL('../out/', import.meta.url));
const STATE = `${OUT}state.json`;
const FW = 'sim-0.1.0';

interface State {
  server: string;
  mac: string;
  token?: string;
  deviceId?: string;
  etag: string | null;
  usb: boolean;
  /** ms of the last awake period (telemetry) */
  awakeMs?: number;
}

function load(): State {
  if (!existsSync(STATE)) return { server: 'http://localhost:3000', mac: '02:00:00:5e:1d:01', etag: null, usb: false };
  return JSON.parse(readFileSync(STATE, 'utf8')) as State;
}
function save(s: State) {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(STATE, JSON.stringify(s, null, 2));
}

const log = (...a: unknown[]) => console.log(`[sim ${new Date().toLocaleTimeString('en-GB')}]`, ...a);

async function api<T>(s: State, method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = { 'User-Agent': `eink-fw/${FW}` };
  if (s.token) headers.Authorization = `Bearer ${s.token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(s.server + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let data: unknown = text;
  try {
    data = JSON.parse(text);
  } catch {
    /* text */
  }
  return { status: res.status, data: data as T };
}

function telemetry(s: State, wake: string) {
  return {
    battery_mv: s.usb ? 4150 : 3920,
    battery_pct: s.usb ? 95 : 69,
    usb: s.usb,
    temp_c: 22.5,
    humidity: 41,
    rssi: -58,
    fw: FW,
    wake_reason: wake,
    prev_awake_ms: s.awakeMs ?? null,
  };
}

/** Downloads and "shows" a frame: verifies it like the firmware and saves a PNG. */
async function display(s: State, r: SyncResponse) {
  log(`server: mode=${r.mode} next_wake=${r.next_wake_s}s frame=${r.frame.etag} changed=${r.frame.changed}`);
  if (!r.frame.changed) {
    log('frame unchanged -> no refresh');
    return;
  }
  const res = await fetch(s.server + r.frame.url, { headers: { Authorization: `Bearer ${s.token}` } });
  if (!res.ok) throw new Error(`frame ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  const { header, raw } = decodeEif(bytes); // CRC + etag like the firmware
  if (header.etag !== r.frame.etag) throw new Error('frame etag does not match the sync');
  const frame = IndexedFrame.unpackNative(raw, header.width, header.height);
  const png = new PNG({ width: frame.width, height: frame.height });
  png.data = Buffer.from(frame.toRgba('perceived'));
  mkdirSync(OUT, { recursive: true });
  const file = `${OUT}frame-${header.etag}.png`;
  writeFileSync(file, PNG.sync.write(png));
  writeFileSync(`${OUT}current.png`, PNG.sync.write(png));
  s.etag = header.etag;
  save(s);
  log(`panel refresh (${bytes.length} B, unpacked ${header.rawSize} B) -> ${file}`);
}

async function sync(s: State, wake = 'timer') {
  const t0 = Date.now();
  const r = await api<SyncResponse>(s, 'POST', '/api/device/v1/sync', { frame_etag: s.etag, telemetry: telemetry(s, wake) });
  if (r.status !== 200) throw new Error(`sync ${r.status} ${JSON.stringify(r.data)}`);
  await display(s, r.data);
  s.awakeMs = Date.now() - t0;
  save(s);
  return r.data;
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      server: { type: 'string' },
      mac: { type: 'string' },
      code: { type: 'string' },
      usb: { type: 'boolean' },
      battery: { type: 'boolean' },
    },
  });
  const s = load();
  if (values.server) s.server = values.server.replace(/\/+$/, '');
  if (values.mac) s.mac = values.mac;
  if (values.usb) s.usb = true;
  if (values.battery) s.usb = false;
  save(s);
  const [cmd = 'help', ...rest] = positionals;

  switch (cmd) {
    case 'pair': {
      delete s.token;
      s.etag = null;
      const code = values.code ?? String(Math.floor(100000 + Math.random() * 900000));
      log(`PAIRING: enter the code ${code} in the app (server ${s.server}, MAC ${s.mac})`);
      for (;;) {
        const r = await api<{ status: string; token?: string; device_id?: string; retry_s?: number }>(s, 'POST', '/api/device/v1/pair', {
          mac: s.mac,
          model: 'e1002',
          fw: FW,
          code,
        });
        if (r.status === 200 && r.data.token) {
          s.token = r.data.token;
          s.deviceId = r.data.device_id;
          save(s);
          log(`paired, device_id=${s.deviceId}`);
          await sync(s, 'power_on');
          return;
        }
        if (r.status !== 202) throw new Error(`pair ${r.status} ${JSON.stringify(r.data)}`);
        await new Promise((res) => setTimeout(res, (r.data.retry_s ?? 3) * 1000));
      }
    }
    case 'sync':
      await sync(s);
      return;
    case 'press': {
      const key = (rest[0] ?? 'KEY0') as ButtonKey;
      const press = (rest[1] ?? 'short') as PressType;
      log(`button ${key} ${press}`);
      const r = await api<SyncResponse>(s, 'POST', '/api/device/v1/event', { type: 'button', key, press, frame_etag: s.etag, telemetry: telemetry(s, 'button') });
      if (r.status !== 200) throw new Error(`event ${r.status} ${JSON.stringify(r.data)}`);
      log(`feedback: ${JSON.stringify(r.data.feedback)}`);
      await display(s, r.data);
      return;
    }
    case 'loop': {
      log('USB mode: sync and long-poll in a loop (Ctrl+C to stop)');
      let r = await sync(s, 'power_on');
      for (;;) {
        if (r.mode !== 'stay') {
          log(`server wants sleep for ${r.next_wake_s} s (simulating 5 s)`);
          await new Promise((res) => setTimeout(res, 5000));
          r = await sync(s);
          continue;
        }
        const w = await api<SyncResponse>(s, 'GET', `/api/device/v1/wait?etag=${s.etag}`);
        if (w.status !== 200) throw new Error(`wait ${w.status}`);
        r = w.data;
        await display(s, r);
      }
    }
    default:
      console.log('commands: pair [--server URL] [--code 123456] | sync | press KEY0|KEY1|KEY2 short|long|double | loop [--usb]');
  }
}

main().catch((e: unknown) => {
  console.error('[sim] error:', e instanceof Error ? e.message : e);
  process.exit(1);
});

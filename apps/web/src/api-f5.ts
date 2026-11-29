/** F5 API client: playlist, rules, buttons, power, battery chart, OTA, web flasher. */
import type { ButtonMap, ButtonOverrides, PlaylistItem, Rotation, ScheduleRule, SoundChoice } from '@inkhub/protocol';
import { ApiError, request, type DeviceInfo, type DisplayEta } from './api';

/** Device fields added in F5 (the server sends them in `GET /api/devices`). */
export interface DeviceF5 extends DeviceInfo {
  playlist: PlaylistItem[];
  playlistIndex: number;
  rotation: Rotation;
  rules: ScheduleRule[];
  overridePage: string | null;
  overrideUntil: string | null;
  buttons: ButtonMap;
  quietSleep: boolean;
  batterySaver: boolean;
  /** below 20 % battery, a label in the top right corner of the display */
  lowBatteryBadge: boolean;
  saver: 'off' | 'low' | 'critical';
  otaTarget: string | null;
  otaMinBattery: number;
  targetPage: { kind: 'message' | 'board' | 'page' | 'placeholder'; id?: string | null; name: string; reason?: 'playlist' | 'rule' | 'override' | 'board-focus' | null } | null;
}

export interface DevicePatchF5 {
  playlist?: { pageId: string; durationS: number | null }[];
  rotation?: Rotation;
  rules?: ScheduleRule[];
  buttons?: ButtonOverrides;
  quietSleep?: boolean;
  batterySaver?: boolean;
  lowBatteryBadge?: boolean;
  boardFirst?: boolean;
  quietStart?: string;
  quietEnd?: string;
  syncIntervalS?: number;
  otaTarget?: string | null;
  otaMinBattery?: number;
}

export interface TelemetryHistory {
  since: string;
  until: string;
  bucket_s: number;
  points: { t: string; pct: number | null; mv: number | null; usb: boolean; n: number }[];
  samples: number;
  avg_awake_ms: number | null;
  saver: 'off' | 'low' | 'critical';
}

export interface FirmwareVersionView {
  version: string;
  size: number;
  sha256: string;
  merged: { size: number; sha256: string } | null;
  note: string | null;
  createdAt: string;
  createdBy: string | null;
}

export interface OtaStatus {
  target: string | null;
  state: 'none' | 'current' | 'offer' | 'waiting_battery' | 'failed' | 'backoff' | 'missing';
  text: string;
}

export interface FirmwareOverview {
  target: string | null;
  versions: FirmwareVersionView[];
  devices: { id: string; name: string; fw: string | null; otaTarget: string | null; otaMinBattery: number; ota: OtaStatus }[];
}

async function uploadFirmware(file: File, kind: 'app' | 'merged', version: string): Promise<FirmwareVersionView> {
  const fd = new FormData();
  fd.append('file', file);
  const q = new URLSearchParams({ kind });
  if (version.trim()) q.set('version', version.trim());
  const res = await fetch(`/api/firmware?${q}`, { method: 'POST', credentials: 'same-origin', body: fd });
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new ApiError(res.status, data.error ?? `Error ${res.status}`);
  return data as FirmwareVersionView;
}

export const apiF5 = {
  updateDevice: (id: string, patch: DevicePatchF5) => request<DeviceF5>('PATCH', `/api/devices/${id}`, patch),
  telemetry: (id: string, days = 30) => request<TelemetryHistory>('GET', `/api/devices/${id}/telemetry?days=${days}`),
  testSound: (id: string, jingle?: SoundChoice) => request<{ jingle: string; display_eta: DisplayEta }>('POST', `/api/devices/${id}/test-sound`, jingle ? { jingle } : {}),
  firmware: () => request<FirmwareOverview>('GET', '/api/firmware'),
  uploadFirmware,
  deleteFirmware: (version: string) => request<{ ok: true }>('DELETE', `/api/firmware/${encodeURIComponent(version)}`),
  setFirmwareTarget: (version: string | null) => request<{ target: string | null }>('PUT', '/api/firmware/target', { version }),
};

/** API client: battery and restarts (firmware 0.3.1), `GET /api/devices/:id/battery`. */
import { request } from './api';

export type HealthLevel = 'unknown' | 'ok' | 'watch' | 'bad';
export type ResetClass = 'power' | 'empty' | 'crash' | 'normal' | 'legacy';

export interface BatteryReset {
  at: string;
  reason: string;
  legacy: boolean;
  label: string;
  class: ResetClass;
  usb: boolean | null;
  rest_mv: number | null;
  prev_state: string | null;
  /** human-readable phase ("while redrawing the display") */
  prev_phase: string | null;
  prev_min_mv: number | null;
  prev_last_mv: number | null;
  prev_uptime_ms: number | null;
  prev_at: string | null;
  boot_count: number | null;
  fw: string | null;
}

export interface BatteryHistory {
  since: string;
  until: string;
  bucket_s: number;
  points: { t: string; rest_mv: number | null; load_mv: number | null; usb: boolean }[];
  resets: BatteryReset[];
  health: {
    level: HealthLevel;
    verdict: string;
    reasons: { code: string; severity: 'info' | 'watch' | 'bad'; text: string }[];
    stats: {
      samples: number;
      rest_mv: number | null;
      sag_median_mv: number | null;
      sag_max_mv: number | null;
      load_min_mv: number | null;
      drop_24h_mv: number | null;
      pct_jumps: number;
      brownouts: number;
      died_awake: number;
      power_ons: number;
      crashes: number;
    };
    updated_at: string;
  };
  thresholds: {
    windowDays: number;
    sagWatchMv: number;
    sagBadMv: number;
    chargedRestMv: number;
    loadWatchMv: number;
    loadBadMv: number;
    dropWatchMv: number;
    dropBadMv: number;
    pctJump: number;
    pctJumpCount: number;
    emptyMv: number;
    powerOnWatch: number;
    minSamples: number;
  };
  fw: string | null;
}

export const apiBattery = {
  history: (id: string, days = 30) => request<BatteryHistory>('GET', `/api/devices/${id}/battery?days=${days}`),
  csvUrl: (id: string, days = 90) => `/api/devices/${encodeURIComponent(id)}/telemetry.csv?days=${days}`,
};

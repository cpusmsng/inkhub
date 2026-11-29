import type { WeatherLocation } from '@inkhub/protocol';
import { locationKey, type WeatherData, type WeatherDay } from '@inkhub/render-core';
import type { FetchFn } from '../fetch-fn.js';

/**
 * Weather. The server fetches Open-Meteo (no key, CC BY 4.0), one shared cache per
 * location (15 min), so all pages together use a fraction of the daily limit. Rendering is
 * synchronous: it reads the cache (`peek`) and fetches missing/stale data in the background
 * (`ensure`); after a download it calls `onUpdate` (re-render and waking the long-poll).
 *
 * The provider is behind the `WeatherProvider` interface; MET Norway as a fallback comes later.
 */

export const WEATHER_TTL_MS = 15 * 60_000;
const TIMEOUT_MS = 10_000;
const USER_AGENT = 'inkhub-server (https://github.com/cpusmsng/inkhub)';

export interface WeatherProvider {
  name: string;
  fetch(loc: WeatherLocation, timeZone: string): Promise<WeatherData>;
}

export interface GeoPlace {
  name: string;
  admin: string | null;
  country: string | null;
  lat: number;
  lon: number;
}

/** GET JSON with one retry (the first connection after start sometimes times out). */
async function getJson(fetchFn: FetchFn, url: string, headers: Record<string, string> = {}): Promise<unknown> {
  try {
    return await getJsonOnce(fetchFn, url, headers);
  } catch {
    await new Promise((r) => setTimeout(r, 500));
    return getJsonOnce(fetchFn, url, headers);
  }
}

async function getJsonOnce(fetchFn: FetchFn, url: string, headers: Record<string, string> = {}): Promise<unknown> {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetchFn(url, { signal: controller.signal, headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', ...headers } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

type OmArrays = Record<string, (number | string | null)[]>;
interface OmResponse {
  current?: Record<string, number | string>;
  hourly?: OmArrays & { time: string[] };
  daily?: OmArrays & { time: string[] };
  utc_offset_seconds?: number;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Open-Meteo returns local times without a zone; with `utc_offset_seconds` we convert them to ISO UTC. */
function toIso(local: string, offsetS: number): string {
  return new Date(Date.parse(`${local}:00Z`) - offsetS * 1000).toISOString();
}

export function parseOpenMeteo(r: OmResponse, fetchedAt: Date): WeatherData {
  const off = r.utc_offset_seconds ?? 0;
  const c = r.current ?? {};
  const h = r.hourly;
  const d = r.daily;
  const hourly = (h?.time ?? []).map((t, i) => ({
    time: toIso(t, off),
    temp: num(h!.temperature_2m?.[i]) ?? 0,
    precipProb: num(h!.precipitation_probability?.[i]),
    precip: num(h!.precipitation?.[i]),
    code: num(h!.weather_code?.[i]) ?? 0,
    isDay: num(h!.is_day?.[i]) !== 0,
  }));
  const daily: WeatherDay[] = (d?.time ?? []).map((date, i) => {
    // average daily temperature from that day's hourly data (the API does not return it)
    const temps = (h?.time ?? []).map((t, j) => (t.startsWith(date) ? num(h!.temperature_2m?.[j]) : null)).filter((x): x is number => x !== null);
    return {
      date,
      code: num(d!.weather_code?.[i]) ?? 0,
      tmax: num(d!.temperature_2m_max?.[i]) ?? 0,
      tmin: num(d!.temperature_2m_min?.[i]) ?? 0,
      tavg: temps.length ? Math.round((temps.reduce((s, x) => s + x, 0) / temps.length) * 10) / 10 : null,
      precipSum: num(d!.precipitation_sum?.[i]),
      precipProbMax: num(d!.precipitation_probability_max?.[i]),
      sunrise: typeof d!.sunrise?.[i] === 'string' ? toIso(d!.sunrise[i] as string, off) : null,
      sunset: typeof d!.sunset?.[i] === 'string' ? toIso(d!.sunset[i] as string, off) : null,
      uvMax: num(d!.uv_index_max?.[i]),
      windMax: num(d!.wind_speed_10m_max?.[i]),
    };
  });
  return {
    current: {
      time: typeof c.time === 'string' ? toIso(c.time, off) : fetchedAt.toISOString(),
      temp: num(c.temperature_2m) ?? 0,
      apparent: num(c.apparent_temperature),
      humidity: num(c.relative_humidity_2m),
      precip: num(c.precipitation),
      code: num(c.weather_code) ?? 0,
      isDay: num(c.is_day) !== 0,
      wind: num(c.wind_speed_10m),
      gust: num(c.wind_gusts_10m),
      windDir: num(c.wind_direction_10m),
      pressure: num(c.pressure_msl),
    },
    hourly,
    daily,
    fetchedAt: fetchedAt.toISOString(),
    source: 'Open-Meteo',
  };
}

export class OpenMeteoProvider implements WeatherProvider {
  name = 'Open-Meteo';
  constructor(private readonly fetchFn: FetchFn) {}

  async fetch(loc: WeatherLocation, timeZone: string): Promise<WeatherData> {
    const q = new URLSearchParams({
      latitude: loc.lat.toFixed(4),
      longitude: loc.lon.toFixed(4),
      current: 'temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,weather_code,is_day,cloud_cover,wind_speed_10m,wind_gusts_10m,wind_direction_10m,pressure_msl',
      hourly: 'temperature_2m,precipitation_probability,precipitation,weather_code,is_day',
      daily: 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max,sunrise,sunset,uv_index_max,wind_speed_10m_max',
      timezone: timeZone,
      forecast_days: '8',
      wind_speed_unit: 'kmh',
    });
    const r = (await getJson(this.fetchFn, `https://api.open-meteo.com/v1/forecast?${q}`)) as OmResponse;
    return parseOpenMeteo(r, new Date());
  }
}

export class WeatherService {
  private cache = new Map<string, WeatherData>();
  private inflight = new Map<string, Promise<void>>();
  private failedAt = new Map<string, number>();
  private placeCache = new Map<string, { at: number; value: unknown }>();
  onUpdate: () => void = () => {};

  constructor(
    private readonly provider: WeatherProvider,
    private readonly fetchFn: FetchFn,
    private readonly timeZone: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Synchronously from the cache (may be stale). */
  peek(loc: WeatherLocation): WeatherData | null {
    return this.cache.get(locationKey(loc)) ?? null;
  }

  /** Fetches in the background if missing or older than the TTL. Errors do not block rendering. */
  ensure(loc: WeatherLocation): void {
    const key = locationKey(loc);
    const hit = this.cache.get(key);
    const nowMs = this.now().getTime();
    if (hit && nowMs - Date.parse(hit.fetchedAt) < WEATHER_TTL_MS) return;
    // after an error retry in 2 min at the earliest (do not flood the API)
    if ((this.failedAt.get(key) ?? 0) > nowMs - 120_000) return;
    if (this.inflight.has(key)) return;
    const job = this.refresh(loc).finally(() => this.inflight.delete(key));
    this.inflight.set(key, job);
  }

  async refresh(loc: WeatherLocation): Promise<void> {
    const key = locationKey(loc);
    try {
      const data = await this.provider.fetch(loc, this.timeZone);
      this.cache.set(key, data);
      this.failedAt.delete(key);
      this.onUpdate();
    } catch {
      this.failedAt.set(key, this.now().getTime());
    }
  }

  /** Place search (Open-Meteo Geocoding, in English). */
  async search(q: string): Promise<GeoPlace[]> {
    const key = `s:${q.toLowerCase()}`;
    const hit = this.placeCache.get(key);
    if (hit && Date.now() - hit.at < 86_400_000) return hit.value as GeoPlace[];
    const r = (await getJson(this.fetchFn, `https://geocoding-api.open-meteo.com/v1/search?${new URLSearchParams({ name: q, count: '8', language: 'en', format: 'json' })}`)) as {
      results?: { name: string; admin1?: string; country?: string; latitude: number; longitude: number }[];
    };
    const out = (r.results ?? []).map((x) => ({ name: x.name, admin: x.admin1 ?? null, country: x.country ?? null, lat: x.latitude, lon: x.longitude }));
    this.placeCache.set(key, { at: Date.now(), value: out });
    return out;
  }

  /**
   * Place name for a point on the map (OSM Nominatim; Open-Meteo has no reverse search).
   * The server calls it rarely (only on a click in the map), with an identifying User-Agent and a cache.
   */
  async reverse(lat: number, lon: number): Promise<string | null> {
    const key = `r:${lat.toFixed(3)},${lon.toFixed(3)}`;
    const hit = this.placeCache.get(key);
    if (hit) return hit.value as string | null;
    try {
      const r = (await getJson(
        this.fetchFn,
        `https://nominatim.openstreetmap.org/reverse?${new URLSearchParams({ lat: String(lat), lon: String(lon), format: 'jsonv2', zoom: '12', 'accept-language': 'en' })}`,
      )) as { address?: Record<string, string>; name?: string };
      const a = r.address ?? {};
      const name = a.city ?? a.town ?? a.village ?? a.municipality ?? a.suburb ?? r.name ?? null;
      this.placeCache.set(key, { at: Date.now(), value: name });
      return name;
    } catch {
      return null;
    }
  }
}

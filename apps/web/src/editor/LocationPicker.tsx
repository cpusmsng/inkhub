import type { WeatherLocation } from '@inkhub/protocol';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { useEffect, useRef, useState } from 'react';

/**
 * Weather location picker: search for a place (Open-Meteo Geocoding) or
 * click on the map (OpenStreetMap). Coordinates and name are saved.
 */

interface Place {
  name: string;
  admin: string | null;
  country: string | null;
  lat: number;
  lon: number;
}

async function getJson<T>(url: string): Promise<T> {
  const r = await fetch(url, { credentials: 'same-origin' });
  if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${r.status}`);
  return (await r.json()) as T;
}

export function LocationPicker({ value, onChange, onClose }: { value: WeatherLocation; onChange: (l: WeatherLocation) => void; onClose: () => void }) {
  const mapEl = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const marker = useRef<L.CircleMarker | null>(null);
  const [loc, setLoc] = useState<WeatherLocation>(value);
  const [q, setQ] = useState('');
  const [places, setPlaces] = useState<Place[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const place = (l: WeatherLocation, zoom?: number) => {
    setLoc(l);
    const m = map.current;
    if (!m) return;
    marker.current?.setLatLng([l.lat, l.lon]);
    if (zoom) m.setView([l.lat, l.lon], zoom);
  };

  useEffect(() => {
    if (!mapEl.current) return;
    const m = L.map(mapEl.current, { zoomControl: true }).setView([value.lat, value.lon], 9);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 18,
      attribution: '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">OpenStreetMap</a>',
    }).addTo(m);
    marker.current = L.circleMarker([value.lat, value.lon], { radius: 9, color: '#0e7a52', weight: 3, fillColor: '#3ccb92', fillOpacity: 0.7 }).addTo(m);
    m.on('click', async (e: L.LeafletMouseEvent) => {
      const lat = Math.round(e.latlng.lat * 10000) / 10000;
      const lon = Math.round(e.latlng.lng * 10000) / 10000;
      setLoc({ lat, lon, name: `${lat.toFixed(3)}, ${lon.toFixed(3)}` });
      marker.current?.setLatLng([lat, lon]);
      try {
        const r = await getJson<{ name: string | null }>(`/api/weather/reverse?lat=${lat}&lon=${lon}`);
        if (r.name) setLoc({ lat, lon, name: r.name });
      } catch {
        /* the name is optional */
      }
    });
    map.current = m;
    // the modal opens with an animation; Leaflet needs to recompute its size
    setTimeout(() => m.invalidateSize(), 50);
    return () => {
      m.remove();
      map.current = null;
    };
  }, []);

  const search = async () => {
    if (q.trim().length < 2) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await getJson<{ places: Place[] }>(`/api/weather/search?q=${encodeURIComponent(q.trim())}`);
      setPlaces(r.places);
      if (!r.places.length) setErr('Nothing found');
      else if (r.places.length === 1) place({ lat: r.places[0]!.lat, lon: r.places[0]!.lon, name: r.places[0]!.name }, 11);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal card" role="dialog" aria-label="Weather location">
        <div className="pad stack-sm">
          <div className="device-head">
            <h2>Weather location</h2>
            <button type="button" className="btn small" onClick={onClose} aria-label="Close">
              ✕
            </button>
          </div>
          <form
            className="row"
            onSubmit={(e) => {
              e.preventDefault();
              void search();
            }}
          >
            <input className="input grow" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search for a town or city…" autoFocus />
            <button className="btn" disabled={busy}>
              Search
            </button>
          </form>
          {err && <p className="err small">{err}</p>}
          {places.length > 1 && (
            <div className="chips">
              {places.map((p) => (
                <button key={`${p.lat},${p.lon}`} type="button" className="chip" onClick={() => place({ lat: p.lat, lon: p.lon, name: p.name }, 11)}>
                  {p.name}
                  {p.admin ? `, ${p.admin}` : ''}
                  {p.country ? ` (${p.country})` : ''}
                </button>
              ))}
            </div>
          )}
        </div>
        <div ref={mapEl} className="map" />
        <div className="pad row">
          <span className="grow small">
            <strong>{loc.name || 'Untitled'}</strong> <span className="muted mono">{loc.lat.toFixed(4)}, {loc.lon.toFixed(4)}</span>
          </span>
          <input className="input" value={loc.name} maxLength={80} onChange={(e) => setLoc({ ...loc, name: e.target.value })} aria-label="Name on the display" placeholder="Name on the display" />
          <button
            type="button"
            className="btn primary"
            onClick={() => {
              onChange(loc);
              onClose();
            }}
          >
            Use
          </button>
        </div>
        <p className="small muted pad" style={{ paddingTop: 0 }}>
          Click on the map or search for a place. Weather: Open-Meteo.com (CC BY 4.0).
        </p>
      </div>
    </div>
  );
}

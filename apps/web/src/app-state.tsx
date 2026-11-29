import { useQuery } from '@tanstack/react-query';
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { api, type DeviceInfo, type Me } from './api';

// ── theme: Light / Dark / System (without the attribute it follows prefers-color-scheme) ──
export type ThemeChoice = 'light' | 'dark' | 'system';

function readTheme(): ThemeChoice {
  try {
    const t = (JSON.parse(localStorage.getItem('inkhub-ui') || '{}') as { theme?: string }).theme;
    return t === 'light' || t === 'dark' ? t : 'system';
  } catch {
    return 'system';
  }
}

export function applyTheme(t: ThemeChoice) {
  if (t === 'system') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', t);
}

export function useTheme(): [ThemeChoice, (t: ThemeChoice) => void] {
  const [theme, setTheme] = useState<ThemeChoice>(readTheme);
  const set = useCallback((t: ThemeChoice) => {
    setTheme(t);
    applyTheme(t);
    try {
      localStorage.setItem('inkhub-ui', JSON.stringify({ theme: t }));
    } catch {
      /* private window */
    }
  }, []);
  return [theme, set];
}

/** Whether the dark theme is in use right now (also with System). */
export function isDarkNow(): boolean {
  const attr = document.documentElement.getAttribute('data-theme');
  return attr ? attr === 'dark' : window.matchMedia('(prefers-color-scheme: dark)').matches;
}

// ── selected display (remembered in localStorage) ──
interface DeviceCtx {
  devices: DeviceInfo[];
  loading: boolean;
  error: Error | null;
  device: DeviceInfo | null;
  select: (id: string) => void;
  me: Me | null;
  isAdmin: boolean;
}

const Ctx = createContext<DeviceCtx>({ devices: [], loading: true, error: null, device: null, select: () => {}, me: null, isAdmin: false });

export function AppStateProvider({ me, children }: { me: Me | null; children: ReactNode }) {
  const q = useQuery({ queryKey: ['devices'], queryFn: api.devices, refetchInterval: 10_000 });
  const [selected, setSelected] = useState<string | null>(() => {
    try {
      return localStorage.getItem('inkhub-device');
    } catch {
      return null;
    }
  });
  const devices = q.data ?? [];
  const device = devices.find((d) => d.id === selected) ?? devices[0] ?? null;
  useEffect(() => {
    if (device && device.id !== selected) setSelected(device.id);
  }, [device, selected]);
  const select = useCallback((id: string) => {
    setSelected(id);
    try {
      localStorage.setItem('inkhub-device', id);
    } catch {
      /* private window */
    }
  }, []);
  return (
    <Ctx.Provider value={{ devices, loading: q.isLoading, error: (q.error as Error) ?? null, device, select, me, isAdmin: me?.user.isAdmin ?? false }}>
      {children}
    </Ctx.Provider>
  );
}

export const useAppState = () => useContext(Ctx);

// ── display status in words (sidebar, Home header) ──
export function deviceSummary(d: DeviceInfo): { tone: 'live' | 'warn' | 'danger'; short: string } {
  const pct = d.telemetry?.battery_pct;
  if (d.online) return { tone: 'live', short: d.usb ? 'online · USB' : pct != null ? `online · battery ${pct} %` : 'online' };
  if (d.nextWakeAt && Date.parse(d.nextWakeAt) > Date.now() - 5 * 60_000) return { tone: 'warn', short: pct != null ? `asleep · battery ${pct} %` : 'asleep' };
  return { tone: 'danger', short: 'offline' };
}

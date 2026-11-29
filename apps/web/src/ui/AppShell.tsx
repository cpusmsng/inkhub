import { useQuery } from '@tanstack/react-query';
import { CalendarDays, ChevronsUpDown, Copy, Database, Download, House, LogOut, Monitor, Moon, Search, Sun, SunMoon } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { api } from '../api';
import { deviceSummary, useAppState, type ThemeChoice } from '../app-state';
import { href, type RouteName } from '../router';
import { Kbd } from './Button';
import { startInstall, useInstallable } from './install';
import { Menu, type MenuItem } from './Menu';
import { modKey } from './keyboard';
import { panelHex } from './panel';

const ICON = { size: 18, strokeWidth: 1.8 } as const;

interface NavItem {
  route: Exclude<RouteName, 'editor'>;
  label: string;
  icon: ReactNode;
  mobile: boolean;
  admin?: boolean;
}

export const NAV: NavItem[] = [
  { route: 'home', label: 'Home', icon: <House {...ICON} />, mobile: true },
  { route: 'pages', label: 'Pages', icon: <Copy {...ICON} />, mobile: true },
  { route: 'schedule', label: 'Schedule', icon: <CalendarDays {...ICON} />, mobile: true },
  { route: 'device', label: 'Device', icon: <Monitor {...ICON} />, mobile: true },
  { route: 'sources', label: 'Data sources', icon: <Database {...ICON} />, mobile: false, admin: true },
];

export const initials = (u: { name?: string; email?: string } | null | undefined) => {
  const src = (u?.name || u?.email || '?').trim();
  const parts = src.split(/[\s@._-]+/).filter(Boolean);
  return (parts.length > 1 ? parts[0]![0]! + parts[1]![0]! : src.slice(0, 2)).toUpperCase();
};

/** Brand mark: a display thumbnail with a strip of panel colors. */
export function BrandMark() {
  return (
    <span className="brand-mark" aria-hidden>
      <span className="scr" style={{ background: panelHex('white') }} />
      <span className="strip">
        <span style={{ background: panelHex('yellow') }} />
        <span style={{ background: panelHex('red') }} />
        <span style={{ background: panelHex('blue', 'ideal') }} />
        <span style={{ background: panelHex('green') }} />
      </span>
    </span>
  );
}

/** Brand in the sidebar and the mobile top bar. */
function Brand() {
  return (
    <div className="shell-brand-anchor">
      <span className="shell-brand">
        <BrandMark />
        <span className="name">inkhub</span>
      </span>
    </div>
  );
}

export function AccountMenu(props: { theme: ThemeChoice; onTheme: (t: ThemeChoice) => void; compact?: boolean; up?: boolean }) {
  const { me } = useAppState();
  const [open, setOpen] = useState(false);
  const installable = useInstallable();
  const user = me?.user;
  const items: MenuItem[] = [
    { kind: 'caption', label: user?.email ?? '' },
    { kind: 'sep' },
    ...(installable ? [{ label: 'Install app', icon: <Download size={16} strokeWidth={1.8} />, onSelect: () => void startInstall() }, { kind: 'sep' as const }] : []),
    { kind: 'caption', label: 'Theme' },
    { label: 'Light', icon: <Sun size={16} strokeWidth={1.8} />, checked: props.theme === 'light', onSelect: () => props.onTheme('light') },
    { label: 'Dark', icon: <Moon size={16} strokeWidth={1.8} />, checked: props.theme === 'dark', onSelect: () => props.onTheme('dark') },
    { label: 'System', icon: <SunMoon size={16} strokeWidth={1.8} />, checked: props.theme === 'system', onSelect: () => props.onTheme('system') },
    // logout only with the built-in login (a reverse proxy or DEV_AUTH_USER log in again at once)
    ...(me?.authMode === 'password' || me?.authMode === undefined
      ? [{ kind: 'sep' as const }, { label: 'Sign out', icon: <LogOut size={16} strokeWidth={1.8} />, danger: true, onSelect: () => void api.logout().finally(() => window.location.reload()) }]
      : []),
  ];
  return (
    <div className="ui-pop-anchor shell-account-anchor">
      <button type="button" className={`shell-account${props.compact ? ' compact' : ''}`} aria-haspopup="menu" aria-expanded={open} aria-label="Account and theme" onClick={() => setOpen((o) => !o)}>
        <span className="avatar">{initials(user)}</span>
        {!props.compact && <span className="name">{user?.name || user?.email || '…'}</span>}
        {!props.compact && <ChevronsUpDown size={16} strokeWidth={1.8} aria-hidden />}
      </button>
      {open && <Menu items={items} onClose={() => setOpen(false)} up={props.up} align={props.compact ? 'right' : 'left'} label="Account" />}
    </div>
  );
}

/** Display thumbnail with a status dot. */
function DeviceDot({ tone }: { tone: 'live' | 'warn' | 'danger' }) {
  return (
    <span className="dev-mini" aria-hidden>
      <span className="scr" style={{ background: panelHex('white') }} />
      <span className={`st ui-dot ${tone}`} />
    </span>
  );
}

function useSourcesError(isAdmin: boolean): boolean {
  const cal = useQuery({ queryKey: ['calendar-sources'], queryFn: api.calendarSources, enabled: isAdmin, staleTime: 60_000 });
  const custom = useQuery({ queryKey: ['custom-sources'], queryFn: api.customSources, enabled: isAdmin, staleTime: 60_000 });
  return (cal.data?.sources ?? []).some((s) => s.status === 'error' || s.status === 'reauth') || (custom.data?.sources ?? []).some((s) => s.status === 'error');
}

export function Sidebar(props: { current: RouteName; onPalette: () => void; theme: ThemeChoice; onTheme: (t: ThemeChoice) => void }) {
  const { devices, device, select, isAdmin } = useAppState();
  const pages = useQuery({ queryKey: ['pages'], queryFn: api.pages });
  const sourcesError = useSourcesError(isAdmin);
  const active = props.current === 'editor' ? 'pages' : props.current;
  return (
    <nav className="shell-side" aria-label="Main navigation">
      <Brand />
      <button type="button" className="shell-search" onClick={props.onPalette}>
        <Search size={16} strokeWidth={1.8} aria-hidden />
        <span className="grow">Search or command</span>
        <Kbd>{modKey('K')}</Kbd>
      </button>
      {NAV.filter((n) => !n.admin || isAdmin).map((n) => (
        <a key={n.route} href={href(n.route)} className="shell-nav" aria-current={active === n.route ? 'page' : undefined}>
          {n.icon}
          <span className="grow">{n.label}</span>
          {n.route === 'pages' && pages.data && <span className="count tnum">{pages.data.length}</span>}
          {n.route === 'sources' && sourcesError && <span className="ui-dot warn" title="A source reports an error" />}
          {n.route === 'sources' && sourcesError && <span className="sr-only">(a source reports an error)</span>}
        </a>
      ))}
      <div className="grow" style={{ minHeight: 24 }} />
      {devices.length > 0 && <div className="shell-caption">Displays</div>}
      {devices.map((d) => {
        const s = deviceSummary(d);
        return (
          <button key={d.id} type="button" className="shell-device" aria-pressed={device?.id === d.id} onClick={() => select(d.id)}>
            <DeviceDot tone={s.tone} />
            <span className="txt">
              <span className="nm">{d.name}</span>
              <span className="meta">{s.short}</span>
            </span>
          </button>
        );
      })}
      <div className="shell-sep" />
      <AccountMenu theme={props.theme} onTheme={props.onTheme} up />
    </nav>
  );
}

/** Bottom bar on mobile (< 640 px): Home, Pages, Schedule, Device. */
export function TabBar(props: { current: RouteName }) {
  const active = props.current === 'editor' ? 'pages' : props.current === 'sources' ? 'device' : props.current;
  return (
    <nav className="shell-tabbar" aria-label="Main navigation">
      {NAV.filter((n) => n.mobile).map((n) => (
        <a key={n.route} href={href(n.route)} aria-current={active === n.route ? 'page' : undefined}>
          {n.icon}
          <span>{n.label}</span>
        </a>
      ))}
    </nav>
  );
}

/** Top bar on mobile: brand, display picker, search, account. */
export function MobileTop(props: { onPalette: () => void; theme: ThemeChoice; onTheme: (t: ThemeChoice) => void }) {
  return (
    <header className="shell-mtop">
      <Brand />
      <button type="button" className="ui-icon-btn" aria-label="Search or command" onClick={props.onPalette}>
        <Search size={20} strokeWidth={1.8} />
      </button>
      <AccountMenu theme={props.theme} onTheme={props.onTheme} compact />
    </header>
  );
}

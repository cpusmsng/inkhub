import { useEffect, useState } from 'react';

/**
 * Hash routing (REDESIGN 2): `#/` Home · `#/pages` · `#/pages/<id>` editor ·
 * `#/schedule` · `#/device` · `#/sources` · `#/sources/<id>`. Send dialog: `#/?send=1`.
 */
export type RouteName = 'home' | 'pages' | 'editor' | 'schedule' | 'device' | 'sources';

export interface Route {
  name: RouteName;
  id: string | null;
  query: URLSearchParams;
}

const SEGMENTS: Record<string, RouteName> = { '': 'home', pages: 'pages', schedule: 'schedule', device: 'device', sources: 'sources' };
export const PATHS: Record<Exclude<RouteName, 'editor'>, string> = { home: '/', pages: '/pages', schedule: '/schedule', device: '/device', sources: '/sources' };

/**
 * Old hashes → new: `#send` (share target `#send?shared=1`), `#board`, `#devices`,
 * `#pages/<id>`, `#settings/<section>`, `#calendar/…` (return from Google).
 */
export function legacyRedirect(hash: string): string | null {
  const h = hash.replace(/^#/, '');
  if (h.startsWith('/')) return null;
  const [path = '', qs = ''] = h.split('?');
  const [head = '', id] = path.split('/');
  const q = new URLSearchParams(qs);
  switch (head) {
    case '':
      return '#/';
    case 'send': {
      const out = new URLSearchParams({ send: '1' });
      if (q.get('shared')) out.set('shared', q.get('shared')!);
      return `#/?${out.toString()}`;
    }
    case 'board':
      return '#/';
    case 'devices':
      return '#/device';
    case 'pages':
      return id ? `#/pages/${id}` : '#/pages';
    case 'settings':
      return id === 'sources' ? '#/sources/custom' : id === 'calendar' ? '#/sources/calendars' : id === 'webhooks' ? '#/sources/hermes' : '#/sources';
    case 'calendar':
      // return from Google OAuth: CalendarSettings reads the hash when its module loads
      return '#/sources/calendars';
    default:
      return '#/';
  }
}

export function parseRoute(hash: string): Route {
  const h = hash.replace(/^#/, '') || '/';
  const [path = '/', qs = ''] = h.split('?');
  const parts = path.split('/').filter(Boolean);
  const head = parts[0] ?? '';
  const id = parts[1] ? decodeURIComponent(parts[1]) : null;
  const name = SEGMENTS[head] ?? 'home';
  return { name: name === 'pages' && id ? 'editor' : name, id, query: new URLSearchParams(qs) };
}

export function href(name: RouteName, id?: string | null, query?: Record<string, string>): string {
  const base = name === 'editor' ? `/pages/${encodeURIComponent(id ?? '')}` : `${PATHS[name]}${id ? `/${encodeURIComponent(id)}` : ''}`;
  const qs = query && Object.keys(query).length ? `?${new URLSearchParams(query).toString()}` : '';
  return `#${base}${qs}`;
}

export function navigate(to: string, opts: { replace?: boolean } = {}) {
  if (opts.replace) {
    window.history.replaceState(null, '', to);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  } else if (window.location.hash !== to) {
    window.location.hash = to;
  }
}

/** Changes only the query (e.g. opens/closes the Send dialog) on the current path. */
export function setQuery(patch: Record<string, string | null>, opts: { replace?: boolean } = {}) {
  const r = parseRoute(window.location.hash);
  const q = new URLSearchParams(r.query);
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) q.delete(k);
    else q.set(k, v);
  }
  const path = (window.location.hash.replace(/^#/, '') || '/').split('?')[0] || '/';
  const qs = q.toString();
  navigate(`#${path}${qs ? `?${qs}` : ''}`, opts);
}

export function useRoute(): Route {
  const [route, setRoute] = useState(() => {
    const redirect = legacyRedirect(window.location.hash);
    if (redirect) window.history.replaceState(null, '', redirect);
    return parseRoute(window.location.hash);
  });
  useEffect(() => {
    const on = () => {
      const redirect = legacyRedirect(window.location.hash);
      if (redirect) {
        window.history.replaceState(null, '', redirect);
      }
      setRoute(parseRoute(window.location.hash));
    };
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return route;
}

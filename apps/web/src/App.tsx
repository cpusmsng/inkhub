import { BOARD_PAGE_ID } from '@inkhub/render-core';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiF5, type DeviceF5 } from './api-f5';
import { CalendarDays, Copy, Database, Download, FilePlus2, House, Monitor, Moon, RotateCw, Send as SendIcon, StickyNote, Sun, SunMoon } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { api, ApiError } from './api';
import { AppStateProvider, useAppState, useTheme } from './app-state';
import { href, navigate, setQuery, useRoute, type RouteName } from './router';
import { BrandMark, MobileTop, Sidebar, TabBar } from './ui/AppShell';
import { Button } from './ui/Button';
import { Card } from './ui/Card';
import { Field } from './ui/Field';
import { CommandPalette } from './ui/CommandPalette';
import { DialogHost } from './ui/imperative';
import { InstallHost, isStandalone, startInstall } from './ui/install';
import { useCommands } from './ui/commands';
import { useHotkeys } from './ui/keyboard';
import { useOnline } from './ui/useMedia';
import { useToast } from './ui/Toast';
import { Device } from './views/Device';
import { Pages } from './views/Pages';
import { Program } from './views/Program';
import { Composer } from './views/Composer';
import { Home } from './views/Home';
import { Sources } from './views/Sources';

declare const __GIT_COMMIT__: string;

const IC = { size: 18, strokeWidth: 1.8 } as const;

/** Login screen (AUTH_MODE=password), shown when `/api/me` answers 401. */
function Login() {
  const qc = useQueryClient();
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!password || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.login(password);
      await qc.invalidateQueries({ queryKey: ['me'] });
    } catch (err) {
      setError(err instanceof ApiError && err.status === 401 ? 'Wrong password' : (err as Error).message);
      setBusy(false);
    }
  };
  return (
    <div className="login-screen">
      <Card pad className="login-card">
        <form onSubmit={(e) => void submit(e)} style={{ display: 'contents' }}>
          <span className="shell-brand" style={{ padding: 0, height: 'auto' }}>
            <BrandMark />
            <span className="name">inkhub</span>
          </span>
          <h1>Sign in</h1>
          <Field label="Password" error={error} className="login-field">
            {(id) => (
              <input
                id={id}
                className="ui-input"
                type="password"
                autoComplete="current-password"
                autoFocus
                value={password}
                aria-invalid={error ? true : undefined}
                onChange={(e) => setPassword(e.target.value)}
              />
            )}
          </Field>
          <Button type="submit" variant="primary" size="lg" disabled={!password || busy}>
            {busy ? 'Signing in…' : 'Sign in'}
          </Button>
        </form>
      </Card>
    </div>
  );
}

function Screen({ route }: { route: ReturnType<typeof useRoute> }) {
  const { isAdmin } = useAppState();
  switch (route.name) {
    case 'home':
      return <Home />;
    case 'pages':
    case 'editor':
      return <Pages openId={route.name === 'editor' ? route.id : null} onOpen={(id) => navigate(id ? href('editor', id) : href('pages'))} />;
    case 'schedule':
      return <Program />;
    case 'device':
      return <Device />;
    case 'sources':
      return <Sources />;
  }
}

/** Global palette commands and shortcuts. */
function useGlobalCommands(openPalette: () => void, theme: ReturnType<typeof useTheme>, inEditor: boolean) {
  const toast = useToast();
  const { devices, select, isAdmin, device } = useAppState();
  const qc = useQueryClient();
  const pages = useQuery({ queryKey: ['pages'], queryFn: api.pages });
  const go = (r: RouteName) => () => navigate(href(r));
  const refresh = async () => {
    try {
      const r = await api.refresh();
      toast({ text: `Refresh sent · ${r.display_eta.text}` });
    } catch (e) {
      toast({ text: (e as Error).message, tone: 'error', action: { label: 'Try again', run: () => void refresh() } });
    }
  };
  // in the editor, single-key shortcuts belong to the editor (C, N would leave the page being edited)
  useHotkeys({ 'mod+k': openPalette });
  useHotkeys(
    {
    n: () => setQuery({ send: '1' }),
    c: () => navigate(`${href('pages')}?new=1`),
    'g h': go('home'),
    'g p': go('pages'),
    'g s': go('schedule'),
    'g d': go('device'),
    },
    !inEditor,
  );
  useCommands(
    'global',
    () => [
      { id: 'send', group: 'Actions', label: 'Send a message', keywords: 'note photo full screen', icon: <SendIcon {...IC} />, shortcut: 'N', run: () => setQuery({ send: '1' }) },
      { id: 'refresh', group: 'Actions', label: 'Refresh display', icon: <RotateCw {...IC} />, run: () => void refresh() },
      {
        id: 'add-note',
        group: 'Actions',
        label: 'Add a note to the board',
        keywords: 'board write',
        icon: <StickyNote {...IC} />,
        run: () => {
          try {
            localStorage.setItem('inkhub-send-mode', JSON.stringify('board'));
          } catch {
            /* private window */
          }
          setQuery({ send: '1' });
        },
      },
      ...(device
        ? (pages.data ?? [])
            .filter((p) => p.published && p.id !== BOARD_PAGE_ID)
            .map((p) => ({
              id: `show-${p.id}`,
              group: 'Actions' as const,
              label: `Show page ${p.name}`,
              keywords: 'now switch display',
              icon: <Monitor {...IC} />,
              run: () =>
                void api
                  .showPage(device.id, p.id)
                  .then(() => (void qc.invalidateQueries({ queryKey: ['devices'] }), toast({ text: `Showing "${p.name}" · ${device.displayEta.text}` })))
                  .catch((e: Error) => toast({ text: e.message, tone: 'error' })),
            }))
        : []),
      ...(isStandalone() ? [] : [{ id: 'install', group: 'Actions' as const, label: 'Install app', keywords: 'pwa desktop home screen', icon: <Download {...IC} />, run: () => void startInstall() }]),
      ...(device && isAdmin
        ? [
            {
              id: 'quiet',
              group: 'Settings' as const,
              label: (device as DeviceF5).quietSleep ? 'Quiet hours: turn off' : 'Quiet hours: turn on',
              keywords: 'night sleep silence',
              icon: <Moon {...IC} />,
              run: () => {
                const on = !(device as DeviceF5).quietSleep;
                void apiF5
                  .updateDevice(device.id, { quietSleep: on })
                  .then(() => (void qc.invalidateQueries({ queryKey: ['devices'] }), toast({ text: on ? 'Quiet hours on' : 'Quiet hours off' })))
                  .catch((e: Error) => toast({ text: e.message, tone: 'error' }));
              },
            },
          ]
        : []),
      { id: 'new-page', group: 'Actions', label: 'New page', icon: <FilePlus2 {...IC} />, shortcut: 'C', run: () => navigate(`${href('pages')}?new=1`) },
      { id: 'go-home', group: 'Settings', label: 'Go to Home', icon: <House {...IC} />, shortcut: 'G H', run: go('home') },
      { id: 'go-pages', group: 'Settings', label: 'Go to Pages', icon: <Copy {...IC} />, shortcut: 'G P', run: go('pages') },
      { id: 'go-schedule', group: 'Settings', label: 'Go to Schedule', keywords: 'playlist rules quiet hours', icon: <CalendarDays {...IC} />, shortcut: 'G S', run: go('schedule') },
      { id: 'go-device', group: 'Settings', label: 'Go to Device', keywords: 'buttons battery power sound firmware', icon: <Monitor {...IC} />, shortcut: 'G D', run: go('device') },
      ...(isAdmin ? [{ id: 'go-sources', group: 'Settings' as const, label: 'Go to Data sources', keywords: 'calendar hermes webhook', icon: <Database {...IC} />, run: go('sources') }] : []),
      { id: 'theme-light', group: 'Settings', label: 'Theme: light', keywords: 'switch theme', icon: <Sun {...IC} />, run: () => theme[1]('light') },
      { id: 'theme-dark', group: 'Settings', label: 'Theme: dark', keywords: 'switch theme', icon: <Moon {...IC} />, run: () => theme[1]('dark') },
      { id: 'theme-system', group: 'Settings', label: 'Theme: system', keywords: 'switch theme', icon: <SunMoon {...IC} />, run: () => theme[1]('system') },
      ...devices.map((d) => ({ id: `dev-${d.id}`, group: 'Settings' as const, label: `Select display ${d.name}`, icon: <Monitor {...IC} />, run: () => select(d.id) })),
      ...(pages.data ?? []).map((p) => ({ id: `page-${p.id}`, group: 'Pages' as const, label: p.name, keywords: 'edit page', icon: <Copy {...IC} />, hint: 'Edit', run: () => navigate(href('editor', p.id)) })),
    ],
    [devices, pages.data, isAdmin, device?.id, (device as DeviceF5 | null)?.quietSleep],
  );
}

function Shell() {
  const route = useRoute();
  const theme = useTheme();
  const [palette, setPalette] = useState(false);
  useGlobalCommands(() => setPalette(true), theme, route.name === 'editor');
  const sendOpen = route.query.get('send') === '1';
  const full = route.name === 'editor';
  const online = useOnline();
  return (
    <div className={`shell${full ? ' editing' : ''}`}>
      <a href="#content" className="ui-skip" onClick={(e) => (e.preventDefault(), document.getElementById('content')?.focus())}>
        Skip to content
      </a>
      <Sidebar current={route.name} onPalette={() => setPalette(true)} theme={theme[0]} onTheme={theme[1]} />
      <MobileTop onPalette={() => setPalette(true)} theme={theme[0]} onTheme={theme[1]} />
      <main id="content" tabIndex={-1} className={`shell-main${full ? ' full' : ''}`}>
        <div className="page">
          <Screen route={route} />
        </div>
        {!full && (
          <footer className="shell-footer">
            inkhub · <code>{__GIT_COMMIT__}</code>
          </footer>
        )}
      </main>
      <TabBar current={route.name} />
      {!online && (
        <div className="ui-offline" role="status">
          <span className="ui-dot warn" aria-hidden />
          You're offline · changes will be saved when you reconnect
        </div>
      )}
      {sendOpen && (
        <Composer onClose={() => setQuery({ send: null, shared: null })} />
      )}
      {palette && <CommandPalette onClose={() => setPalette(false)} />}
      <DialogHost />
      <InstallHost />
    </div>
  );
}

export function App() {
  const me = useQuery({ queryKey: ['me'], queryFn: api.me, retry: false });
  if (me.error instanceof ApiError && me.error.status === 401) return <Login />;
  return (
    <AppStateProvider me={me.data ?? null}>
      <Shell />
    </AppStateProvider>
  );
}

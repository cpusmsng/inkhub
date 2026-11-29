import { useSyncExternalStore } from 'react';
import { Button } from './Button';
import { Dialog } from './Dialog';

/**
 * PWA install from the account menu. Chrome/Edge/Android fire `beforeinstallprompt` – it is caught
 * right at startup (`initInstall` in main.tsx) and the menu item triggers it later. Safari (iPhone,
 * Mac) and Firefox have no such event → a dialog with steps for the browser.
 */
interface InstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

let deferred: InstallPromptEvent | null = null;
let helpOpen = false;
let installed = false;
const listeners = new Set<() => void>();
const emit = () => {
  for (const l of listeners) l();
};
const subscribe = (cb: () => void) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};

export function initInstall(): void {
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault(); // our own menu item instead of the browser bar
    deferred = e as InstallPromptEvent;
    emit();
  });
  window.addEventListener('appinstalled', () => {
    deferred = null;
    installed = true;
    emit();
  });
}

/** Running as an installed app (or just installed). */
export const isStandalone = () =>
  installed || window.matchMedia('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;

/** Show the "Install app" item until the app is installed. */
export function useInstallable(): boolean {
  return useSyncExternalStore(subscribe, () => !isStandalone());
}

export async function startInstall(): Promise<void> {
  if (deferred) {
    const e = deferred;
    deferred = null; // the event can be used only once
    await e.prompt();
    await e.userChoice.catch(() => undefined);
    emit();
    return;
  }
  helpOpen = true;
  emit();
}

type Platform = 'ios' | 'mac-safari' | 'android' | 'firefox' | 'desktop';

function platform(): Platform {
  const ua = navigator.userAgent;
  const ios = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (ios) return 'ios';
  if (/Firefox\//.test(ua)) return 'firefox';
  if (/Android/.test(ua)) return 'android';
  if (/Macintosh/.test(ua) && /Safari\//.test(ua) && !/Chrome|Chromium|Edg\//.test(ua)) return 'mac-safari';
  return 'desktop';
}

const STEPS: Record<Platform, string[]> = {
  ios: ['Open this page in Safari.', 'Tap Share (the square with an arrow) at the bottom or top.', 'Choose "Add to Home Screen" and confirm "Add".'],
  'mac-safari': ['In the File menu, choose "Add to Dock…".', 'Confirm "Add".'],
  android: ['Open the ⋮ menu in Chrome at the top right.', 'Choose "Install app" or "Add to Home screen".', 'Confirm "Install".'],
  firefox: ['Firefox on desktop does not install apps.', 'Open this page in Chrome or Edge and use this item again.'],
  desktop: ['Click the install icon (a monitor with an arrow) on the right of the address bar.', 'If it is not there: menu ⋮ → "Cast, save, and share" → "Install page as app".', 'Confirm "Install".'],
};

export function InstallHost() {
  const open = useSyncExternalStore(subscribe, () => helpOpen);
  if (!open) return null;
  const close = () => ((helpOpen = false), emit());
  return (
    <Dialog
      title="Install app"
      size="narrow"
      onClose={close}
      footer={
        <>
          <span className="say" />
          <Button variant="primary" onClick={close}>
            Got it
          </Button>
        </>
      }
    >
      <p>The app opens from your home screen without the browser bar, and you can send photos to it with Share.</p>
      <ol className="install-steps">
        {STEPS[platform()].map((s) => (
          <li key={s}>{s}</li>
        ))}
      </ol>
    </Dialog>
  );
}

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles/tokens.css';
import './styles/ui.css';
import './styles/screens.css';
import './styles.css';
import { ToastProvider } from './ui/Toast';
import { initInstall } from './ui/install';

// before React: Chrome fires beforeinstallprompt right after load
initInstall();

const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: 5_000, refetchOnWindowFocus: true } } });

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <App />
      </ToastProvider>
    </QueryClientProvider>
  </StrictMode>,
);

// PWA: service worker only in the production build (in dev, Vite HMR would fight the cache)
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {
      /* without the SW the app still works, just without sharing and offline */
    });
  });
}

import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

/** server API; EINK_API_URL and EINK_WEB_PORT for parallel development (another worktree, another port) */
const api = process.env.EINK_API_URL ?? 'http://localhost:3000';
const port = Number(process.env.EINK_WEB_PORT ?? 5173);

export default defineConfig({
  plugins: [react()],
  define: {
    __GIT_COMMIT__: JSON.stringify(process.env.GIT_COMMIT ?? 'dev'),
    __BUILD_DATE__: JSON.stringify(process.env.BUILD_DATE ?? ''),
  },
  server: {
    port,
    proxy: { '/api': api },
  },
  // `vite preview` = production build with the service worker (test the PWA locally)
  preview: {
    port: 4173,
    proxy: { '/api': api },
  },
});

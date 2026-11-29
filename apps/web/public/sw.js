/* Service worker for the inkhub PWA.
 * - The API is NEVER cached (always network).
 * - Sharing from the gallery/another app (share target): POST /share-target is stored in the
 *   "inkhub-share" cache and the Send dialog opens (#/?send=1&shared=1).
 * - Static files with a hash in the name: cache-first; page: network, offline fallback.
 */
const VERSION = 'inkhub-v2';
const SHELL = `${VERSION}-shell`;
const ASSETS = `${VERSION}-assets`;
const SHARE = 'inkhub-share';

self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) if (key !== SHELL && key !== ASSETS && key !== SHARE) await caches.delete(key);
      await self.clients.claim();
    })(),
  );
});

async function handleShare(request) {
  const form = await request.formData();
  const cache = await caches.open(SHARE);
  // drop the previous share
  for (const req of await cache.keys()) await cache.delete(req);
  const file = form.get('file');
  const meta = {
    title: String(form.get('title') || ''),
    text: String(form.get('text') || ''),
    url: String(form.get('url') || ''),
    file: file && typeof file === 'object' && file.size ? { name: file.name || 'shared.jpg', type: file.type || 'image/jpeg' } : null,
    at: Date.now(),
  };
  if (meta.file) await cache.put('/__share/file', new Response(file, { headers: { 'Content-Type': meta.file.type } }));
  await cache.put('/__share/meta', new Response(JSON.stringify(meta), { headers: { 'Content-Type': 'application/json' } }));
  return Response.redirect('/#/?send=1&shared=1', 303);
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (req.method === 'POST' && url.pathname === '/share-target') {
    event.respondWith(handleShare(req));
    return;
  }
  if (req.method !== 'GET') return;
  // API and authentication: always network, cache nothing
  if (url.pathname.startsWith('/api/')) return;

  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(ASSETS);
        const hit = await cache.match(req);
        if (hit) return hit;
        const res = await fetch(req);
        if (res.ok && res.type === 'basic') cache.put(req, res.clone());
        return res;
      })(),
    );
    return;
  }

  if (req.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const res = await fetch(req);
          // do not cache redirects (e.g. login through a reverse proxy)
          if (res.ok && !res.redirected) (await caches.open(SHELL)).put('/', res.clone());
          return res;
        } catch {
          const hit = await (await caches.open(SHELL)).match('/');
          return hit || new Response('<!doctype html><meta charset="utf-8"><title>inkhub</title><p style="font:16px system-ui;padding:24px">No connection. Try again in a moment.</p>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
        }
      })(),
    );
  }
});

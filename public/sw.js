const CACHE_PREFIX = 'docxcraft-shell-';
const CACHE = `${CACHE_PREFIX}v2`;
const OFFLINE_PAGE = '/offline.html';

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.add(OFFLINE_PAGE)));
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter((name) => name.startsWith(CACHE_PREFIX) && name !== CACHE)
      .map((name) => caches.delete(name)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;
  const page = request.mode === 'navigate';
  const editorShell = page && url.pathname === '/app' &&
    (!url.search || url.searchParams.get('source') === 'sample');
  const cacheKey = editorShell ? '/app' : request;
  if (!page && !url.pathname.startsWith('/assets/')) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE).catch(() => null);
    try {
      const response = await fetch(request);
      if (response.ok && cache && (!page || editorShell)) {
        await cache.put(cacheKey, response.clone()).catch(() => undefined);
      }
      return response;
    } catch {
      if (cache && (!page || editorShell)) {
        const cached = await cache.match(cacheKey);
        if (cached) return cached;
      }
      return (page && await cache?.match(OFFLINE_PAGE)) || Response.error();
    }
  })());
});

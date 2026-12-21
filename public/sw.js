/**
 * Service worker: makes the app open with NO internet.
 * The app files are saved in the browser cache at install time and served from there;
 * when online they are refreshed in the background. API calls always go to the network
 * (the app itself handles being offline by saving changes locally).
 */
const CACHE = 'ecosync-v4';
const SHELL = ['/', '/index.html', '/app.js', '/localdb.js', '/merge.js', '/style.css', '/icon.svg', '/manifest.webmanifest'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  const key = e.request.mode === 'navigate' && (url.pathname === '/' || url.pathname === '/index.html') ? '/' : url.pathname;
  if (!SHELL.includes(key)) return; // e.g. /admin is online-only
  // stale-while-revalidate: answer from cache instantly, update the cache if the network works
  e.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const cached = await cache.match(key);
      const network = fetch(e.request)
        .then((res) => {
          if (res.ok) cache.put(key, res.clone());
          return res;
        })
        .catch(() => null);
      return cached || (await network) || new Response('Offline and not cached yet', { status: 503 });
    }),
  );
});

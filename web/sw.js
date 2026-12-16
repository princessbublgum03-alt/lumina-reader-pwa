const CACHE_NAME = 'lumina-reader-v6.5.0';
const CORE_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './fonts.css',
  './app.js',
  './worker.js',
  './storage.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './pkg/lumina_reader.js',
  './pkg/lumina_reader_bg.wasm',
  './vendor/pdf.min.mjs',
  './vendor/pdf.worker.min.mjs'
];

// Precache only the default UI & reading fonts (Inter + Literata) for fast PWA install;
// the other 6 book fonts are cached on demand via Cache-First on first selection.
const ESSENTIAL_FONT_ASSETS = [
  './fonts/inter-cyrillic-400-normal.woff2',
  './fonts/inter-cyrillic-700-normal.woff2',
  './fonts/inter-latin-400-normal.woff2',
  './fonts/inter-latin-700-normal.woff2',
  './fonts/literata-cyrillic-400-normal.woff2',
  './fonts/literata-cyrillic-700-normal.woff2',
  './fonts/literata-latin-400-normal.woff2',
  './fonts/literata-latin-700-normal.woff2',
  './fonts/ibm-plex-sans-cyrillic-400-normal.woff2',
  './fonts/ibm-plex-sans-cyrillic-700-normal.woff2',
  './fonts/ibm-plex-sans-latin-400-normal.woff2',
  './fonts/ibm-plex-sans-latin-700-normal.woff2'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      await Promise.allSettled(
        [...CORE_ASSETS, ...ESSENTIAL_FONT_ASSETS].map((url) =>
          cache.add(new Request(url, { cache: 'reload' })).catch(() => {})
        )
      );
      await self.skipWaiting();
    })
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const reqUrl = new URL(event.request.url);
  if (reqUrl.origin !== self.location.origin) return;

  // Network-First for document navigations so new deployments apply immediately when online
  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request)
        .then(async (response) => {
          if (response && response.ok && response.type === 'basic') {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put('./index.html', copy));
            return response;
          }
          const cached = await caches.match('./index.html');
          return cached || response;
        })
        .catch(async () => {
          const cached = await caches.match('./index.html');
          return cached || new Response('Offline', { status: 503, statusText: 'Offline' });
        })
    );
    return;
  }

  // Cache-First for static assets (WASM, JS, CSS, fonts); never return HTML on asset error
  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) return cached;
      return fetch(event.request)
        .then((response) => {
          if (response && response.status === 200 && response.type === 'basic') {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
          }
          return response;
        })
        .catch(() => new Response('', { status: 503, statusText: 'Offline' }));
    })
  );
});

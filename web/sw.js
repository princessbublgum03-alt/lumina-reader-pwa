const CACHE_NAME = 'lumina-reader-v7.6.1';
const NAVIGATE_TIMEOUT_MS = 2500;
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

// Precache only the default UI & reading fonts (Inter + Literata + IBM Plex Sans) for fast PWA install;
// the other book fonts are cached on demand via Cache-First on first selection.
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
          cache.add(new Request(url, { cache: 'reload' })).catch((err) => {
            console.warn('SW precache failed:', url, err);
          })
        )
      );
      await self.skipWaiting();
    })
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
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

function fetchWithTimeout(request, timeoutMs) {
  if (typeof AbortController === 'undefined') return fetch(request);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  return fetch(request, { signal: ctrl.signal }).finally(() => clearTimeout(timer));
}

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const reqUrl = new URL(event.request.url);
  if (reqUrl.origin !== self.location.origin) return;
  if (reqUrl.pathname.startsWith('/__incoming__/')) return;

  // Network-First with fast lie-fi timeout (2.5s) for document navigations so offline/flaky Wi-Fi opens instantly
  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetchWithTimeout(event.request, NAVIGATE_TIMEOUT_MS)
        .then(async (response) => {
          if (response && response.ok && response.type === 'basic') {
            const copy = response.clone();
            event.waitUntil(
              caches.open(CACHE_NAME).then((cache) => cache.put('./index.html', copy)).catch(() => {})
            );
            return response;
          }
          const cached = await caches.match('./index.html', { ignoreSearch: true });
          return cached || response;
        })
        .catch(async () => {
          const cached = await caches.match('./index.html', { ignoreSearch: true });
          return cached || new Response('Offline', { status: 503, statusText: 'Offline' });
        })
    );
    return;
  }

  // Cache-First for static assets (WASM, JS, CSS, fonts); ignoreSearch fallback prevents query-string misses offline
  event.respondWith(
    caches.match(event.request, { ignoreSearch: true }).then((cached) => {
      if (cached) return cached;
      return fetch(event.request)
        .then((response) => {
          if (response && response.status === 200 && response.type === 'basic') {
            const copy = response.clone();
            event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy)).catch(() => {}));
          }
          return response;
        })
        .catch(() => new Response('', { status: 503, statusText: 'Offline' }));
    })
  );
});

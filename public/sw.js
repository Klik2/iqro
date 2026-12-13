const SW_BUILD_ID = '__IQRO_SW_BUILD_ID__';
const CACHE_NAME =
  'iqro-quran-' + (SW_BUILD_ID.includes('__') ? 'dev' : SW_BUILD_ID);
const MUROTAL_AUDIO_CACHE = 'iqro-murotal-audio-v1';
const ASSETS_TO_CACHE = [
  '/',
  '/index.html',
  '/manifest.json',
  '/favicon.gif',
  '/assets/aistudio/IQRO_Quran_logo_1848fd23.jpg',
  '/assets/iqro-quran-icon.svg',
];

function fetchWithTimeout(request, timeoutMs) {
  const controller = new AbortController();
  const timerId = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(request, { signal: controller.signal }).finally(() => {
    clearTimeout(timerId);
  });
}

function isHashedViteAsset(pathname) {
  return (
    pathname.startsWith('/assets/') &&
    /-[a-zA-Z0-9_-]{6,}\.(js|css|mjs)$/i.test(pathname)
  );
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return Promise.allSettled(
        ASSETS_TO_CACHE.map((asset) =>
          fetch(new Request(asset, { cache: 'no-store' }))
            .then((res) => (res && res.ok ? cache.put(asset, res) : undefined))
            .catch(() => undefined)
        )
      );
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((cacheNames) => {
      return Promise.all(
        cacheNames.map((cacheName) => {
          if (cacheName !== CACHE_NAME && cacheName !== MUROTAL_AUDIO_CACHE) {
            return caches.delete(cacheName);
          }
        })
      );
    })
  );
  self.clients.claim();
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || !data.type) return;

  if (data.type === 'SKIP_WAITING') {
    self.skipWaiting();
    return;
  }

  if (data.type === 'CACHE_MUROTAL_AUDIO' && typeof data.url === 'string') {
    event.waitUntil(
      caches.open(MUROTAL_AUDIO_CACHE).then(async (cache) => {
        const existing = await cache.match(data.url);
        if (!existing) {
          const response = await fetch(data.url, { mode: 'cors' });
          if (response.ok) {
            await cache.put(data.url, response);
          }
        }
      }).catch(() => undefined)
    );
  } else if (data.type === 'REMOVE_MUROTAL_AUDIO' && typeof data.url === 'string') {
    event.waitUntil(
      caches.open(MUROTAL_AUDIO_CACHE).then((cache) => cache.delete(data.url)).catch(() => undefined)
    );
  }
});

async function buildRangeAudioResponse(cachedResponse, rangeHeader) {
  const buffer = await cachedResponse.arrayBuffer();
  const total = buffer.byteLength;
  const match = /bytes=(\d+)-(\d*)/.exec(rangeHeader || '');
  if (!match) return cachedResponse;

  const start = Number(match[1]);
  const end = match[2] ? Math.min(Number(match[2]), total - 1) : total - 1;
  if (Number.isNaN(start) || start >= total || end < start) {
    return new Response(null, {
      status: 416,
      headers: { 'Content-Range': `bytes */${total}` },
    });
  }

  const sliced = buffer.slice(start, end + 1);
  return new Response(sliced, {
    status: 206,
    statusText: 'Partial Content',
    headers: {
      'Content-Type': cachedResponse.headers.get('Content-Type') || 'audio/mpeg',
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Content-Length': String(sliced.byteLength),
      'Accept-Ranges': 'bytes',
    },
  });
}

async function cacheFirst(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);
  if (cached) return cached;

  const networkResponse = await fetch(request);
  if (networkResponse && networkResponse.ok) {
    cache.put(request, networkResponse.clone());
  }
  return networkResponse;
}

async function networkFirst(request, timeoutMs = 4500) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const freshRequest = new Request(request, { cache: 'no-store' });
    const networkResponse = await fetchWithTimeout(freshRequest, timeoutMs);
    if (networkResponse && networkResponse.ok) {
      cache.put(request, networkResponse.clone());
    }
    return networkResponse;
  } catch {
    const cached = await cache.match(request);
    return cached || Response.error();
  }
}

async function staleWhileRevalidate(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);

  const networkPromise = fetch(request)
    .then((networkResponse) => {
      if (networkResponse && (networkResponse.ok || networkResponse.type === 'opaque')) {
        cache.put(request, networkResponse.clone());
      }
      return networkResponse;
    })
    .catch(() => undefined);

  if (cached) {
    return cached;
  }

  const fresh = await networkPromise;
  return fresh || Response.error();
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);

  // Never intercept non-GET requests or local backend API / Firebase Auth handler calls
  if (
    request.method !== 'GET' ||
    (url.origin === self.location.origin &&
      (url.pathname.startsWith('/api/') ||
        url.pathname.startsWith('/__/auth/') ||
        url.pathname.startsWith('/__/firebase/')))
  ) {
    return;
  }

  // Never intercept Google OAuth, Firebase CDN/Auth/Firestore, Pi SDK, or Google Workspace APIs
  if (
    url.hostname === 'accounts.google.com' ||
    url.hostname === 'apis.google.com' ||
    url.hostname === 'www.google.com' ||
    url.hostname === 'www.gstatic.com' ||
    url.hostname === 'sdk.minepi.com' ||
    url.hostname.endsWith('.firebaseapp.com') ||
    url.hostname.endsWith('.firebaseio.com') ||
    url.hostname.endsWith('.firebase.com') ||
    (url.hostname.endsWith('.googleapis.com') && url.hostname !== 'fonts.googleapis.com')
  ) {
    return;
  }

  // Never cache Vite dev module files, timestamped chunks, version manifest, or SW script itself
  if (
    url.origin === self.location.origin &&
    (url.pathname.startsWith('/@') ||
      url.pathname.startsWith('/node_modules/') ||
      url.pathname.endsWith('.tsx') ||
      url.pathname.endsWith('.ts') ||
      url.pathname === '/_aistudio-iframe.js' ||
      url.pathname === '/version.json' ||
      url.searchParams.has('t') ||
      url.searchParams.has('v') ||
      url.pathname === '/sw.js')
  ) {
    return;
  }

  // Serve cached Murotal MP3 audio offline (with HTTP Range support for seeking)
  if (url.pathname.endsWith('.mp3')) {
    if (
      url.origin !== self.location.origin &&
      !url.hostname.endsWith('mp3quran.net') &&
      !url.hostname.endsWith('holol.com')
    ) {
      return;
    }
    event.respondWith(
      caches.open(MUROTAL_AUDIO_CACHE).then(async (audioCache) => {
        const cached = await audioCache.match(url.href);
        if (cached) {
          const rangeHeader = request.headers.get('range');
          return rangeHeader ? buildRangeAudioResponse(cached, rangeHeader) : cached;
        }
        return fetch(request);
      })
    );
    return;
  }

  // Google Fonts & Tailwind CDN: Stale-While-Revalidate for fast reloads on unstable networks
  if (
    url.hostname === 'fonts.googleapis.com' ||
    url.hostname === 'fonts.gstatic.com' ||
    url.hostname === 'cdn.tailwindcss.com'
  ) {
    event.respondWith(staleWhileRevalidate(request));
    return;
  }

  // Strategy for Quran & Reciter metadata APIs: fast-timeout Network-First with cache fallback
  if (url.origin === 'https://api.alquran.cloud' || url.hostname.endsWith('mp3quran.net')) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        try {
          const networkResponse = await fetchWithTimeout(request, 10000);
          if (networkResponse && networkResponse.ok) {
            cache.put(request, networkResponse.clone());
          }
          return networkResponse;
        } catch {
          const cached = await cache.match(request);
          return cached || Response.error();
        }
      })
    );
    return;
  }

  // HTML navigations: Network-First with cache: 'no-store' so new deployments load immediately
  if (request.mode === 'navigate') {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        try {
          const freshNavRequest = new Request(request, { cache: 'no-store' });
          const networkResponse = await fetchWithTimeout(freshNavRequest, 6000);
          if (networkResponse && networkResponse.status === 200) {
            cache.put('/', networkResponse.clone());
            cache.put('/index.html', networkResponse.clone());
          }
          return networkResponse;
        } catch {
          const cached =
            (await cache.match(request)) ||
            (await cache.match('/index.html')) ||
            (await cache.match('/'));
          return cached || Response.error();
        }
      })
    );
    return;
  }

  // Content-hashed Vite JS/CSS bundles in /assets/ are immutable -> Cache-First
  if (url.origin === self.location.origin && isHashedViteAsset(url.pathname)) {
    event.respondWith(cacheFirst(request));
    return;
  }

  // Manifest and unhashed local static files: Network-First (no-store) -> offline cache fallback
  if (
    url.origin === self.location.origin &&
    (url.pathname === '/manifest.json' ||
      url.pathname.startsWith('/assets/') ||
      /\.(js|css|png|jpg|jpeg|gif|svg|webp|woff2?|json)$/i.test(url.pathname))
  ) {
    event.respondWith(networkFirst(request, 4500));
    return;
  }

  // Default fallback: Network-First with timeout
  event.respondWith(networkFirst(request, 3500));
});

const CACHE = 'fleetdesk-v112';
// Release-A (RA-1): relative to this file's own address, so the same list is /fleet-tracker/… on
// pholacoaches.github.io and /… on app.fleetrix.co.za. Was: every entry began '/fleet-tracker/'.
const PRECACHE = [
  './',
  'index.html',
  'driver.html',
  'accept.html',
  'esc.js',
  'storage-keys.js',
  'monitor.js',
  'sentry.bundle.min.js',
  'xlsx.full.min.js',
  'pdf-lib.min.js',
  'manifest.json',
  'savika-hero.jpg',
  'demo-hero.jpg',
  'fonts/plus-jakarta-sans-latin-500-normal.woff2',
  'fonts/plus-jakarta-sans-latin-600-normal.woff2',
  'fonts/plus-jakarta-sans-latin-700-normal.woff2',
  'fonts/plus-jakarta-sans-latin-800-normal.woff2',
  'fleetrix-icon-32.png',
  'fleetrix-icon-180.png',
  'fleetrix-icon-192.png',
  'fleetrix-icon-512.png',
  'fleetrix-icon-maskable-192.png',
  'fleetrix-icon-maskable-512.png',
  'fleetrix-cube-white.png',
  'fleetrix-cube-navy.png'
];

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE).then(c => c.addAll(PRECACHE)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  // Only handle GET requests for same-origin or precached assets
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);

  // Let Supabase API and storage calls go straight to network
  if (url.hostname.includes('supabase.co') || url.hostname.includes('workers.dev')) return;

  e.respondWith(
    caches.match(e.request).then(cached => {
      const network = fetch(e.request).then(res => {
        if (res.ok) {
          const clone = res.clone();
          caches.open(CACHE).then(c => c.put(e.request, clone));
        }
        return res;
      });
      // Serve cache first, fall back to network; if both fail, serve cached
      return cached || network;
    })
  );
});

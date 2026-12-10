const CACHE = 'fleetdesk-v113';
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

// Release-A (RA-5): true when a page request (a navigation) was answered with a forward — this address has moved. Any
// forward counts (a page request's forward hides where it points), and so does an answer forwarded to another origin.
function movedAway(req, res) {
  return req.mode === 'navigate' && (res.type === 'opaqueredirect' || (res.redirected && !res.url.startsWith(self.location.origin + '/')));
}

// Release-A (RA-5): this worker steps aside — its caches deleted and itself unregistered, so the next page request goes
// to the network and the browser follows the forward. Only when this visit was answered from the cache: each open window
// of this worker (and the one this request is opening) is reloaded at its own address, so that happens now.
function stepAside(fromCache, openingId) {
  return caches.keys()
    .then(keys => Promise.all(keys.filter(k => k.startsWith('fleetdesk-')).map(k => caches.delete(k))))
    .then(() => self.registration.unregister())
    .then(() => fromCache && Promise.all([self.clients.matchAll({ type: 'window' }), openingId ? self.clients.get(openingId) : null]))
    .then(found => {
      if (!found) return;
      const [open, opening] = found;
      const list = [...open]; // Release-A (RA-7): a copy, because the list matchAll gives may be frozen (push on it would throw)
      if (opening && !list.some(c => c.id === opening.id)) list.push(opening);
      return Promise.all(list.map(c => c.navigate(c.url).catch(() => {})));
    });
}

self.addEventListener('fetch', e => {
  // Only handle GET requests for same-origin or precached assets
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);

  // Let Supabase API and storage calls go straight to network
  if (url.hostname.includes('supabase.co') || url.hostname.includes('workers.dev')) return;

  e.respondWith(
    caches.match(e.request).then(cached => {
      const network = fetch(e.request).then(res => {
        if (res.ok && !movedAway(e.request, res)) { // RA-5: a page that moved away is not kept
          const clone = res.clone();
          caches.open(CACHE).then(c => c.put(e.request, clone));
        }
        return res;
      });
      // Release-A (RA-5): a page request answered with a forward → this worker steps aside, kept alive until done (a
      // browser that refuses the wait still steps aside). A normal answer or no answer (offline) → nothing more here.
      if (e.request.mode === 'navigate') {
        const aside = network.then(res => movedAway(e.request, res) && stepAside(!!cached, e.resultingClientId)).catch(() => {});
        try { e.waitUntil(aside); } catch (_) {}
      }
      // Serve cache first, fall back to network; if both fail, serve cached
      return cached || network;
    })
  );
});

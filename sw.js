// Update procedure: bump CACHE on each release. The new worker installs, precaches the new
// index.html and its hashed assets, and on activate deletes every older "lamp-" cache (and only those).
const CACHE = 'lamp-v3-dfe99afc';
const CACHE_PREFIX = 'lamp-';
const NAV_TIMEOUT_MS = 3000; // network-first navigation falls back to the cache after this long
const STATIC = [
  './',
  './index.html',
  './manifest.webmanifest',
  './icons/icon-180.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
];

// Same-origin script / stylesheet / modulepreload URLs referenced by index.html.
function assetUrls(html, base) {
  const out = new Set();
  const tags = html.match(/<(?:script|link)\b[^>]*>/gi) || [];
  for (const tag of tags) {
    const isLink = /^<link/i.test(tag);
    if (isLink && !/rel=["']?(?:stylesheet|modulepreload)/i.test(tag)) continue;
    const m = tag.match(isLink ? /\bhref=["']([^"']+)["']/i : /\bsrc=["']([^"']+)["']/i);
    if (!m) continue;
    const u = new URL(m[1], base);
    if (u.origin === self.location.origin) out.add(u.href);
  }
  return [...out];
}

// Hashed chunks (e.g. the room worker) referenced by name from a built script.
// WebKit rejects a redirected response for a navigation (hosts that 308 /index.html to /), so re-wrap it as a plain 200.
function unredirect(res) {
  if (res && res.redirected) return new Response(res.body, { headers: res.headers, status: 200 });
  return res;
}

// Each page is cached under its own path (query and hash dropped), so a multi-page build (the Lab)
// keeps every page it has shown. "/" and "/index.html" share the "./" key the game has always used.
function pageKey(request) {
  const path = new URL(request.url).pathname;
  const root = new URL('./', self.location.href).pathname;
  return path === root || path === root + 'index.html' ? './' : new URL(path, self.location.href).href;
}

// Offline navigation fallback: this page's own copy, then the game ("./", then "./index.html").
async function cachedPage(request) {
  return unredirect((await caches.match(pageKey(request))) || (await caches.match('./')) || (await caches.match('./index.html')));
}

async function navigate(event) {
  const network = fetch(event.request);
  // Keep the cache fresh whenever the network answers, even after the timeout below has already fallen back.
  event.waitUntil(
    network.then(async (res) => {
      if (res.status !== 200) return;
      const copy = res.clone();
      const c = await caches.open(CACHE);
      await c.put(pageKey(event.request), copy);
    }).catch(() => {}),
  );
  const timer = new Promise((resolve) => setTimeout(() => resolve(null), NAV_TIMEOUT_MS));
  const first = await Promise.race([network.then(unredirect, () => null), timer]);
  if (first) return first;
  const hit = await cachedPage(event.request);
  if (hit) return hit;
  return unredirect(await network); // nothing cached: wait for the network, or fail as before
}

function chunkUrls(js, scriptUrl) {
  const out = new Set();
  for (const m of js.matchAll(/["'`](?:\.\/)?((?:[\w-]+\/)*[\w-]+-[\w-]{6,}\.js)["'`]/g)) {
    out.add(new URL(m[1], scriptUrl).href);
  }
  return [...out];
}

async function precache() {
  const cache = await caches.open(CACHE);
  await cache.addAll(STATIC);
  try {
    const base = new URL('./index.html', self.location.href).href;
    const res = await fetch(base, { cache: 'reload' });
    if (!res.ok) return;
    const html = await res.clone().text();
    await cache.put(base, res);
    const assets = assetUrls(html, base);
    await Promise.all(assets.map((u) => cache.add(new Request(u, { cache: 'reload' }))));
    // Worker chunk: found by scanning the built scripts; if that fails it is cached on first use.
    for (const u of assets.filter((a) => a.endsWith('.js'))) {
      try {
        const js = await (await cache.match(u)).text();
        await Promise.all(chunkUrls(js, u).filter((c) => c !== u).map((c) => cache.add(new Request(c, { cache: 'reload' })).catch(() => {})));
      } catch { /* best effort */ }
    }
  } catch { /* offline install of extras is best effort; static list is already cached */ }
}

self.addEventListener('install', (event) => {
  event.waitUntil(precache().then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (req.mode === 'navigate') {
    event.respondWith(navigate(event));
    return;
  }

  event.respondWith(
    caches.match(req).then((hit) => {
      if (hit) return hit;
      return fetch(req).then((res) => {
        if (res.status === 200) {
          const copy = res.clone();
          event.waitUntil(caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {}));
        }
        return res;
      });
    }),
  );
});

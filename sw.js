/* Service Worker — ReadLigero (strict offline-first, cache-first)
 * CORE = app shell + code (fetched with retries; html/js/css/json failures abort the install, images/fonts never do).
 * OPTIONAL = pdf.js CMaps / standard fonts / xz decoder (best effort, retried via message FILL).
 * Navigations are always answered with the cached shell (no network, query strings ignored); redirected responses are never stored/served.
 */
importScripts('precache-manifest.js');

const CACHE_PREFIX = 'readligero-';
const CACHE_NAME = CACHE_PREFIX + self.PRECACHE_VERSION;
const ABS = (u) => new URL(u, self.location).href;
const SHELL_URLS = [ABS('./'), ABS('./index.html')];
const CRITICAL = /(?:\/|\.html|\.js|\.css|\.json)$/i;
const OFFLINE_PAGE = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ReadLigero</title><body style="font-family:sans-serif;padding:2em"><h3>Offline</h3><p>The app is not cached yet. Open it once while online (HTTPS), then it works offline.</p>';

async function clean(res) {
  if (!res.redirected && res.type !== 'opaqueredirect') return res;
  const body = await res.blob();
  return new Response(body, { status: res.status === 0 ? 200 : res.status, statusText: res.statusText, headers: res.headers });
}

async function store(cache, url) {
  let last;
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(new Request(url, { cache: 'reload', credentials: 'same-origin' }));
      if (!res.ok || res.status === 206) throw new Error(url + ' → HTTP ' + res.status);
      await cache.put(ABS(url), await clean(res));
      return;
    } catch (e) { last = e; await new Promise((r) => setTimeout(r, 300 * (i + 1))); }
  }
  throw last;
}

async function pool(items, limit, fn) {
  const failed = []; let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const it = items[i++]; try { await fn(it); } catch (e) { failed.push(it); } }
  }));
  return failed;
}

async function missing(cache, urls) {
  const out = [];
  for (const u of urls) { let hit = null; try { hit = await cache.match(ABS(u)); } catch (e) {} if (!hit) out.push(u); }
  return out;
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    const failed = await pool(await missing(cache, self.PRECACHE_CORE), 6, (u) => store(cache, u));
    const fatal = failed.filter((u) => CRITICAL.test(u));
    if (fatal.length) throw new Error('Precache failed for: ' + fatal.slice(0, 5).join(', ') + (fatal.length > 5 ? ' …' : ''));
    await pool(await missing(cache, failed.concat(self.PRECACHE_OPTIONAL)), 4, (u) => store(cache, u)).catch(() => {});
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    try { for (const k of await caches.keys()) if (k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME) await caches.delete(k); } catch (e) {}
    await self.clients.claim();
  })());
});

const safeMatch = (req, opts) => caches.match(req, opts).catch(() => undefined);

async function shell() {
  for (const u of SHELL_URLS) { const hit = await safeMatch(u, { cacheName: CACHE_NAME }) || await safeMatch(u); if (hit) return hit; }
  return null;
}

async function navigate(req) {
  const hit = await shell();
  if (hit) return hit;
  try {
    const res = await fetch(req);
    if (res && res.ok) { try { (await caches.open(CACHE_NAME)).put(ABS('./index.html'), await clean(res.clone())); } catch (e) {} }
    return res;
  } catch (e) {
    return new Response(OFFLINE_PAGE, { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  }
}

async function asset(req, event) {
  const hit = await safeMatch(req, { cacheName: CACHE_NAME, ignoreSearch: true }) || await safeMatch(req, { ignoreSearch: true });
  if (hit) return hit;
  try {
    const res = await fetch(req);
    if (res && res.ok && res.type === 'basic' && res.status === 200) {
      event.waitUntil((async () => { try { (await caches.open(CACHE_NAME)).put(req, await clean(res.clone())); } catch (e) {} })());
    }
    return res;
  } catch (e) { return new Response('', { status: 504, statusText: 'Offline' }); }
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  let url; try { url = new URL(req.url); } catch (e) { return; }
  if (url.origin !== self.location.origin) return;
  event.respondWith((req.mode === 'navigate' ? navigate(req) : asset(req, event)).catch(() => new Response('', { status: 504, statusText: 'Offline' })));
});

async function status() {
  const cache = await caches.open(CACHE_NAME);
  const all = self.PRECACHE_CORE.concat(self.PRECACHE_OPTIONAL);
  const miss = await missing(cache, all);
  const missCore = miss.filter((u) => self.PRECACHE_CORE.indexOf(u) > -1 && CRITICAL.test(u));
  return { type: 'STATUS', version: self.PRECACHE_VERSION, total: all.length, cached: all.length - miss.length, coreMissing: missCore.length, ready: missCore.length === 0 };
}

self.addEventListener('message', (event) => {
  const d = event.data || {}, port = event.ports && event.ports[0];
  const reply = (m) => { if (port) port.postMessage(m); else if (event.source) event.source.postMessage(m); };
  if (d.type === 'SKIP_WAITING') self.skipWaiting();
  else if (d.type === 'STATUS') event.waitUntil(status().then(reply).catch(() => {}));
  else if (d.type === 'FILL') {
    event.waitUntil((async () => {
      const cache = await caches.open(CACHE_NAME);
      await pool(await missing(cache, self.PRECACHE_CORE.concat(self.PRECACHE_OPTIONAL)), 4, (u) => store(cache, u));
      reply(await status());
    })().catch(() => {}));
  }
});

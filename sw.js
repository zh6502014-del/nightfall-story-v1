/* Nightfall Duel service worker (PWA).
   - /assets/ media: cache-first; a file is re-checked (conditional request) at most once per service-worker lifetime and not at all within 30 min of its last fetch, so replaced art still arrives.
   - Pages (HTML): network-first; the cached copy is used when offline or when the network has not answered within 2.5 s.
   - src/ JS/CSS and the manifest: cached by full URL (their ?v= changes when content changes), so the app opens offline. */
const CACHE = 'nd-v1-assets-art-regen-20261219';
const SHELL = 'nd-v1-shell-20261118b';
const SHELL_PRECACHE = ['./', 'index.html', 'manifest.webmanifest'];
const revalidated = new Set();
const SLOW_NAV_MS = 2500;            // cached HTML is used if the network has not answered by then
const FRESH_MS = 30 * 60 * 1000;     // an /assets/ file fetched in the last 30 min is not re-checked (this worker restarts often and forgets `revalidated`)
const ageOf = res => { const d = Date.parse(res.headers.get('date') || ''); return isFinite(d) ? Date.now() - d : Infinity; };

self.addEventListener('install', event => {
  self.skipWaiting();
  event.waitUntil(caches.open(SHELL).then(c => c.addAll(SHELL_PRECACHE)).catch(() => {}));
});
self.addEventListener('activate', event => event.waitUntil((async () => {
  for (const key of await caches.keys()) {
    if (key.startsWith('nd-v1-assets-') && key !== CACHE) await caches.delete(key);
    if (key.startsWith('nd-v1-shell-') && key !== SHELL) await caches.delete(key);
  }
  await self.clients.claim();
})()));

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  if (req.mode === 'navigate') { event.respondWith(page(req)); return; }
  if (url.pathname.includes('/src/') || url.pathname.endsWith('.webmanifest')) { event.respondWith(shell(req)); return; }
  if (!url.pathname.includes('/assets/') || url.pathname.endsWith('.json')) return;
  event.respondWith(handle(req, url, event));
});

async function page(req) {
  const cache = await caches.open(SHELL);
  const cached = await cache.match(req, { ignoreSearch: true });
  const net = fetch(req).then(res => {
    if (res.ok && res.status === 200) cache.put(req, res.clone()).catch(() => { /* quota */ });
    return res;
  });
  net.catch(() => {});   // the network copy may lose the race below; never leave a rejected promise unhandled
  try {
    // Fresh page when the link answers; on a slow link open the cached page after SLOW_NAV_MS (the network copy still refreshes the cache for next time).
    if (!cached) return await net;
    return await Promise.race([net, new Promise(r => setTimeout(() => r(cached), SLOW_NAV_MS))]);
  } catch (e) {
    return cached || (await cache.match('index.html')) || Response.error();
  }
}

async function shell(req) {
  const cache = await caches.open(SHELL);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok && res.status === 200) { try { await cache.put(req, res.clone()); } catch (e) { /* quota */ } }
  return res;
}

// Images and fonts: a mobile connection can hang without failing. No data for HEDGE_MS -> request a second copy (no-store: Chrome queues
// same-URL requests behind the stuck one otherwise); the first complete copy wins. A failed request is retried once. Slow-but-moving ones are left alone.
const HEDGE_MS = 4000;
function pull(key) {
  return new Promise((ok, no) => {
    const live = new Set();
    let timer, tries = 0, over = false;
    const settle = (fn, v) => { if (over) return; over = true; clearTimeout(timer); live.forEach(c => c.abort()); fn(v); };
    const alive = () => { clearTimeout(timer); if (!over && tries < 2) timer = setTimeout(start, HEDGE_MS); };
    async function start() {
      const ac = new AbortController(); live.add(ac); tries++; alive();
      try {
        const res = await fetch(key, { cache: tries > 1 ? 'no-store' : 'no-cache', signal: ac.signal }), parts = [];
        if (res.body) for (const rd = res.body.getReader(); ;) { alive(); const { done, value } = await rd.read(); if (done) break; parts.push(value); }
        live.delete(ac);
        const headers = new Headers(res.headers); headers.delete('content-encoding'); headers.delete('content-length');
        settle(ok, new Response(parts.length ? new Blob(parts) : null, { status: res.status, statusText: res.statusText, headers }));
      } catch (e) { live.delete(ac); if (over) return; if (tries < 2) start(); else if (!live.size) settle(no, e); }
    }
    start();
  });
}

async function fromNetwork(key, cache) {
  // 'no-cache' = conditional request (ETag/If-None-Match): an unchanged file costs a tiny 304 instead of a full re-download,
  // which matters on GitHub Pages because this worker restarts often and forgets `revalidated`.
  const res = /\.(webp|png|jpe?g|svg|woff2)$/i.test(key) ? await pull(key) : await fetch(key, { cache: 'no-cache' });
  if (res.ok && res.status === 200) { try { await cache.put(key, res.clone()); } catch (e) { /* quota */ } }
  return res;
}

async function ranged(res, range) {
  const m = /bytes=(\d*)-(\d*)/.exec(range || '');
  if (!m || res.status !== 200) return res;
  const buf = await res.arrayBuffer();
  const len = buf.byteLength;
  let start = m[1] === '' ? Math.max(0, len - Number(m[2])) : Number(m[1]);
  let end = m[1] === '' || m[2] === '' ? len - 1 : Math.min(Number(m[2]), len - 1);
  if (start > end || start >= len) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${len}` } });
  return new Response(buf.slice(start, end + 1), { status: 206, headers: {
    'Content-Type': res.headers.get('Content-Type') || 'application/octet-stream',
    'Content-Range': `bytes ${start}-${end}/${len}`, 'Content-Length': String(end - start + 1), 'Accept-Ranges': 'bytes' } });
}

async function handle(req, url, event) {
  const cache = await caches.open(CACHE);
  const key = url.origin + url.pathname;
  const range = req.headers.get('range');
  try {
    const hit = await cache.match(key);
    if (hit) {
      if (!revalidated.has(key) && ageOf(hit) > FRESH_MS) {
        revalidated.add(key);
        event.waitUntil(fromNetwork(key, cache).catch(() => {}));
      }
      return range ? ranged(hit, range) : hit;
    }
    const res = await fromNetwork(key, cache);
    return range ? ranged(res, range) : res;
  } catch (e) {
    return fetch(req);
  }
}

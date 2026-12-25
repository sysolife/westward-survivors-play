// A single origin can host several games. Only handle the generated files in this scope.
const scope = self.registration.scope;
const store = 'journey-v1:' + scope;
const latest = scope + '?release';
const binding = (id) => scope + '?client=' + encodeURIComponent(id);
const key = (path, hash) => scope + path + '?content=' + encodeURIComponent(hash);
const allowed =
  /^(?:index\.html|(?:index|application)\.js|style\.css|(?:assets|src|cocos-js)\/[\w@./-]+\.(?:js|json|bin|wasm|jpg|png|mp3))$/;
const pinned = new Map();

async function read(cache, url) {
  const response = await cache.match(url);
  return response && response.json();
}

// Serialize publishers. A partially written release is invisible until the final manifest put.
let queue = Promise.resolve();
function publish(cache, firstVisit) {
  const job = queue.then(async () => {
    const response = await fetch(scope + 'journey-assets.json', {
      cache: 'no-cache',
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error('Manifest unavailable');
    const files = await response.json();
    const entries = Object.entries(files);
    if (
      !files['index.html'] ||
      !files['cocos-js/cc.js'] ||
      !files['assets/main/index.js'] ||
      entries.some(
        ([path, hash]) =>
          !allowed.test(path) || path.includes('..') || !/^sha256-[A-Za-z0-9+/]{43}=$/.test(hash),
      )
    ) {
      throw new Error('Invalid game manifest');
    }
    const existing = new Set((await cache.keys()).map((request) => request.url));
    const previous = await read(cache, latest);
    if (previous) await collect(cache, previous, files, existing);
    const missing = entries.filter(([path, hash]) => !existing.has(key(path, hash)));
    // Limit concurrency on mobile. Reuse fresh HTTP responses already downloaded by Cocos on first visit.
    async function copy() {
      while (missing.length) {
        const [path, hash] = missing.shift();
        const url = key(path, hash);
        const options = { integrity: hash, signal: AbortSignal.timeout(30000) };
        let file;
        if (firstVisit) {
          try {
            file = await fetch(scope + path, { ...options, cache: 'force-cache' });
          } catch {}
        }
        if (!file?.ok) file = await fetch(url, { ...options, cache: 'reload' });
        if (file.status !== 200 || file.redirected) throw new Error('Unavailable asset: ' + path);
        await cache.put(url, file);
      }
    }
    const results = await Promise.allSettled(Array.from({ length: Math.min(4, missing.length) }, copy));
    const error = results.find((result) => result.status === 'rejected');
    if (error) throw error.reason;
    if (JSON.stringify(previous) !== JSON.stringify(files)) await cache.put(latest, Response.json(files));
    return files;
  });
  queue = job.catch(() => {});
  return job;
}

// Retain releases still in use by another tab, including after the worker is restarted.
async function collect(cache, previous, files, keys) {
  const tabs = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const keep = new Set([latest]);
  const retain = (manifest) => Object.entries(manifest).forEach(([path, hash]) => keep.add(key(path, hash)));
  retain(previous);
  // Keep already verified files when retrying an interrupted update.
  retain(files);
  for (const client of tabs) {
    if (!client.url.startsWith(scope)) continue;
    keep.add(binding(client.id));
    const manifest = pinned.get(client.id) || (await read(cache, binding(client.id)));
    if (manifest) retain(manifest);
  }
  for (const id of pinned.keys()) if (!keep.has(binding(id))) pinned.delete(id);
  for (const url of keys) if (!keep.has(url)) await cache.delete(url);
}

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(store).then((cache) => publish(cache, true)));
});

async function navigate(event, cache, update) {
  const prior = await read(cache, latest);
  // A slow update can complete in the background without blocking a usable previous release.
  const files = prior
    ? await Promise.race([
        update.catch(() => prior),
        new Promise((resolve) => setTimeout(() => resolve(prior), 1500)),
      ])
    : await update;
  const page = await cache.match(key('index.html', files['index.html']));
  if (!page) throw new Error('Cached page missing');
  const id = event.resultingClientId;
  if (id) {
    pinned.set(id, files);
    await cache.put(binding(id), Response.json(files)).catch(() => {});
  }
  return page;
}

async function asset(event, path) {
  const cache = await caches.open(store).catch(() => null);
  if (!cache) return fetch(event.request);
  const id = event.clientId;
  const files = pinned.get(id) || (id && (await read(cache, binding(id)))) || (await read(cache, latest));
  const hash = files?.[path];
  if (!hash) return fetch(event.request);
  if (id) pinned.set(id, files);
  const url = key(path, hash);
  const hit = await cache.match(url);
  if (hit) return hit;
  const file = await fetch(url, { integrity: hash });
  if (file.status === 200) await cache.put(url, file.clone()).catch(() => {});
  return file;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET' || !request.url.startsWith(scope) || request.headers.has('range')) return;
  const url = new URL(request.url);
  const path = url.pathname.slice(new URL(scope).pathname.length);
  if (request.mode === 'navigate' && (!path || path === 'index.html')) {
    const cache = caches.open(store);
    const update = cache.then((c) => publish(c, false));
    const page = cache.then((c) => navigate(event, c, update));
    event.respondWith(page.catch(() => fetch(request)));
    event.waitUntil(update.catch(() => {}));
  } else if (allowed.test(path) && (!url.search ||
    ((path === 'cocos-js/cc.js' || path === 'src/import-map.json') && /^\?v=[a-f0-9]{16}$/.test(url.search)))) {
    event.respondWith(asset(event, path));
  }
});

const VERSION = "__APP_VERSION__";
const SHELL_CACHE_PREFIX = "tuner-shell-";
const SHELL_CACHE = `${SHELL_CACHE_PREFIX}${VERSION}`;
const SHELL_ASSETS = __SHELL_ASSETS__;

self.addEventListener("install", (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL_ASSETS)),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith(SHELL_CACHE_PREFIX) && key !== SHELL_CACHE)
          .map((key) => caches.delete(key)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("message", (event) => {
  const data = event.data;
  if (data && data.type === "GET_VERSION" && event.ports && event.ports[0]) {
    event.ports[0].postMessage({ version: VERSION });
  }
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);

  if (request.method !== "GET") {
    return;
  }

  if (url.origin !== self.location.origin) {
    return;
  }

  if (request.mode === "navigate") {
    event.respondWith(networkFirstNavigation(request, url.pathname, SHELL_CACHE));
    return;
  }

  if (url.pathname === "/version.json" || url.pathname === "/release-manifest.json") {
    event.respondWith(networkFirstMetadata(request, SHELL_CACHE));
    return;
  }

  if (url.pathname.startsWith("/assets/") || url.pathname.startsWith("/icons/")) {
    event.respondWith(cacheFirst(request, SHELL_CACHE));
  }
});

async function networkFirstNavigation(request, pathname, cacheName) {
  const cache = await caches.open(cacheName);
  try {
    const response = await fetch(request);
    if (response && response.ok && response.type === "basic") {
      if (pathname === "/app/" || pathname === "/app/index.html") {
        await cache.put("/app/", response.clone());
      } else if (pathname === "/" || pathname === "/index.html") {
        await cache.put("/", response.clone());
      }
    }
    return response;
  } catch {
    const preferred = pathname.startsWith("/app") ? "/app/" : "/";
    const fallback =
      (await cache.match(preferred)) ||
      (await cache.match("/app/")) ||
      (await cache.match("/"));
    return fallback || Response.error();
  }
}

async function networkFirstMetadata(request, cacheName) {
  const cache = await caches.open(cacheName);
  try {
    const response = await fetch(request, { cache: "no-store" });
    if (response && response.ok && response.type === "basic") {
      await cache.put(request, response.clone());
    }
    return response;
  } catch {
    const cached = await cache.match(request);
    return cached || Response.error();
  }
}

async function cacheFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (response && response.ok && response.type === "basic") {
    await cache.put(request, response.clone());
  }
  return response;
}

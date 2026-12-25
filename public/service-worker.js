const CACHE_PREFIX = "nihongo-studio-shell-";
const CACHE_NAME = `${CACHE_PREFIX}v4`;
const APP_SHELL = "/";

function isPrivateOrDynamic(request, url) {
  return (
    request.method !== "GET" ||
    url.origin !== self.location.origin ||
    url.pathname.startsWith("/api/") ||
    url.pathname.startsWith("/ws/") ||
    url.pathname.startsWith("/media/") ||
    request.headers.has("authorization")
  );
}

function isStaticAppAsset(request, url) {
  if (isPrivateOrDynamic(request, url)) return false;
  return (
    url.pathname === "/" ||
    url.pathname === "/index.html" ||
    url.pathname.startsWith("/assets/") ||
    url.pathname.startsWith("/src/assets/") ||
    url.pathname.startsWith("/kuromoji-dict/") ||
    url.pathname === "/vendor/kuromoji.js" ||
    url.pathname === "/favicon.ico"
  );
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      const response = await fetch(APP_SHELL, { cache: "reload" });
      if (!response.ok)
        throw new Error("Unable to fetch app shell for offline cache.");
      await cache.put(APP_SHELL, response.clone());
      const html = await response.text();
      const assetUrls = [...html.matchAll(/(?:src|href)=["']([^"']+)["']/g)]
        .map((match) => new URL(match[1], self.location.origin).href)
        .filter((assetUrl) => {
          const url = new URL(assetUrl);
          return (
            isStaticAppAsset(new Request(url.href), url) &&
            (url.pathname.startsWith("/assets/") ||
              url.pathname.startsWith("/src/assets/"))
          );
        });
      const bundledAssetUrls = new Set();
      await Promise.all(
        assetUrls.map(async (assetUrl) => {
          try {
            const asset = await fetch(assetUrl, { cache: "reload" });
            if (!asset.ok || asset.type !== "basic") return;
            await cache.put(assetUrl, asset.clone());
            if (new URL(assetUrl).pathname.endsWith(".js")) {
              const scriptText = await asset.text();
              for (const match of scriptText.matchAll(
                /\/src\/assets\/[A-Za-z0-9._/-]+/g,
              )) {
                const bundledUrl = new URL(match[0], self.location.origin);
                if (
                  isStaticAppAsset(new Request(bundledUrl.href), bundledUrl)
                ) {
                  bundledAssetUrls.add(bundledUrl.href);
                }
              }
            }
          } catch {
            // Installation may proceed with a partial asset cache; network can fill it later.
          }
        }),
      );
      await Promise.all(
        [...bundledAssetUrls].map(async (assetUrl) => {
          try {
            const asset = await fetch(assetUrl, { cache: "reload" });
            if (asset.ok && asset.type === "basic")
              await cache.put(assetUrl, asset);
          } catch {
            // Keep offline installation resilient when an optional image is unavailable.
          }
        }),
      );
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(
        names
          .filter(
            (name) => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME,
          )
          .map((name) => caches.delete(name)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (isPrivateOrDynamic(request, url)) return;

  if (request.mode === "navigate") {
    event.respondWith(
      (async () => {
        try {
          const fresh = await fetch(request);
          if (fresh.ok && url.origin === self.location.origin) {
            const cache = await caches.open(CACHE_NAME);
            await cache.put(APP_SHELL, fresh.clone());
          }
          return fresh;
        } catch {
          return (await caches.match(APP_SHELL)) || Response.error();
        }
      })(),
    );
    return;
  }

  if (!isStaticAppAsset(request, url)) return;
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      // Static build responses commonly vary on transport headers such as
      // Accept-Encoding, which browsers may not expose on the SW Request. The
      // URL allowlist above is limited to public app assets, so ignoreVary keeps
      // those cached assets usable offline without broadening private caching.
      const cached = await cache.match(request, { ignoreVary: true });
      if (cached) return cached;
      const response = await fetch(request);
      if (response.ok && response.type === "basic")
        await cache.put(request, response.clone());
      return response;
    })(),
  );
});

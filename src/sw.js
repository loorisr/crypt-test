// Keeps the application (never the user's files) available offline.
// FILES and VERSION are filled in by the build.
const FILES = self.__FILES__;
const CACHE = `coffre-${self.__VERSION__}`;

self.addEventListener('install', (event) => {
  // Straight from the site: the browser may still hold the files of the previous version.
  const files = FILES.map((file) => new Request(file, { cache: 'reload' }));
  // Takes over at once. Otherwise the previous version stays for as long as one tab is open, even when it is reloaded.
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(files)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  // The two versions before are kept: a page that is still open has parts left to load from its own.
  event.waitUntil(
    caches.keys().then((keys) => {
      const previous = keys.filter((k) => k.startsWith('coffre-') && k !== CACHE);
      return Promise.all(previous.slice(0, -2).map((k) => caches.delete(k)));
    }),
  );
});

self.addEventListener('fetch', (event) => {
  // Also covers the workers, which the policy of the page does not reach.
  if (new URL(event.request.url).origin !== self.location.origin) {
    event.respondWith(Response.error());
    return;
  }
  const search = { ignoreSearch: true };
  event.respondWith(
    caches.open(CACHE).then(
      async (cache) => (await cache.match(event.request, search)) ?? (await caches.match(event.request, search)) ?? fetch(event.request),
    ),
  );
});

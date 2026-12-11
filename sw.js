// Service worker: gör att appen startar direkt från hemskärmen, även med dåligt wifi.
// Bara appens egna filer cachas. Sökning, favoriter och YouTube går alltid mot nätet.
// Ändra VERSION när appen ändras, så att iPaden hämtar den nya versionen.
const VERSION = "sjung-4";
const FILES = ["./", "index.html", "manifest.webmanifest", "icon-180.png", "icon-512.png", "qrcode.js"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
// Nätet först (så att nya versioner syns direkt), cachen som reserv när nätet saknas.
self.addEventListener("fetch", e => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  e.respondWith(
    fetch(e.request).then(r => {
      const copy = r.clone(); caches.open(VERSION).then(c => c.put(e.request, copy));
      return r;
    }).catch(() => caches.match(e.request, { ignoreSearch: true }))
  );
});

/**
 * The service worker: the app opens and reloads without signal. Install stores every app file in
 * one cache per build; a page is always the cached index.html (the route lives in the hash), and
 * every other file of this site comes from that cache first. Requests to other origins, GitHub's
 * API among them, are never touched. A new build waits until the page sends SKIP_WAITING (Boyd
 * taps the update banner), then removes the older builds' caches and takes over the open page.
 * Relative URLs resolve against this script, so the app runs under any path, /fitness/ included.
 */

const BUILD = "6a4e6ff";
const PREFIX = "fitness-";
const CACHE = `${PREFIX}${BUILD}`;

// Every file under src/ except this one and dotfiles; a static test holds the list to the tree.
const PRECACHE = [
  "index.html",
  "manifest.webmanifest",
  "css/base.css",
  "css/workout.css",
  "css/add-exercise.css",
  "css/today.css",
  "css/history.css",
  "css/volume.css",
  "css/settings.css",
  "js/app.js",
  "js/db.js",
  "js/version.js",
  "js/time.js",
  "js/volume.js",
  "js/records.js",
  "js/library.js",
  "js/b64.js",
  "js/github.js",
  "js/sync.js",
  "js/timer.js",
  "js/ui/common.js",
  "js/ui/workout.js",
  "js/ui/add-exercise.js",
  "js/ui/today.js",
  "js/ui/history.js",
  "js/ui/history-detail.js",
  "js/ui/progress.js",
  "js/ui/volume-view.js",
  "js/ui/settings.js",
  "data/exercises.min.json",
  "data/extra-exercises.json",
  "data/keyword-muscles.json",
  "data/muscles.json",
  "data/nl-aliases.json",
  "data/volume-rules.json",
  "icons/icon-180.png",
  "icons/icon-192.png",
  "icons/icon-512.png",
  "icons/icon-maskable-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(precache());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(takeOver());
});

self.addEventListener("message", (event) => {
  if (event.data?.type === "SKIP_WAITING") self.skipWaiting();
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET" || new URL(request.url).origin !== self.location.origin) return;
  event.respondWith(request.mode === "navigate" ? appShell(request) : cacheFirst(request));
});

// "reload" skips the HTTP cache, so a new build never stores a file a previous visit left there.
async function precache() {
  const cache = await caches.open(CACHE);
  await cache.addAll(PRECACHE.map((path) => new Request(path, { cache: "reload" })));
}

// Only this app's caches go: other sites on the same origin keep theirs.
async function takeOver() {
  const older = (await caches.keys()).filter((name) => name.startsWith(PREFIX) && name !== CACHE);
  await Promise.all(older.map((name) => caches.delete(name)));
  await self.clients.claim();
}

async function appShell(request) {
  const cache = await caches.open(CACHE);
  return (await cache.match("index.html", { ignoreSearch: true })) ?? fetch(request);
}

async function cacheFirst(request) {
  const cache = await caches.open(CACHE);
  return (await cache.match(request)) ?? fetch(request);
}

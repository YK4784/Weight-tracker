// Baseline's service worker. It keeps a copy of Baseline's own files, so the
// app opens without a connection, and it shows weigh-in reminders (see
// server/reminders.mjs), which open today's weigh-in when tapped.
//
// The copy is one whole set of files from a single deploy, never a mix. Each
// page also runs on files from a single source for its whole life:
//
// - A page that opens from the network gets every file from the network. A
//   file that fails or takes longer than FILE_TIMEOUT fails, rather than come
//   from an older copy that may not match the page's other modules. If that
//   stops the app from starting, start.js reloads the page once from the copy.
// - A page that opens from the copy, because the network failed, answered
//   with an error or took longer than NETWORK_TIMEOUT, gets every file from
//   the set it opened from, even ones it loads later, such as importers.mjs,
//   and even after the browser has stopped and restarted this worker.
//
// After the network answers with a page, the worker refreshes the whole copy
// in the background into a new set, revalidating each file (unchanged ones
// cost a 304). The new set takes over only once every file is in it, so a
// refresh that fails part-way leaves the previous set as it was. Sets no page
// uses any more are then deleted.
//
// Requests to /api/, to other sites (Clerk) and anything but GET never go near
// the cache: the worker leaves them to the browser. The copy of the log shown
// offline is the one in localStorage (see account.mjs), not this cache.
//
// A page that loaded from deploy A while the network already serves deploy B
// can still fetch a module from B (a request that lands mid-deploy). Closing
// that needs versioned file names, so it stays a known limit.

// Bump the version when SHELL gains, loses or renames a file, or when the way
// files are stored changes. The new worker then deletes this version's caches
// as it takes over. Edits to a listed file need no bump, since each load with
// a connection refreshes the copy.
const CACHE = "baseline-shell-v17";

// Every file the app needs to open, relative to this worker. npm test checks
// that each file in baseline/dist/ is listed here or deliberately left out.
const SHELL = [
  "./",
  "index.html",
  "health-data-privacy.html",
  "styles.css",
  "theme.js",
  "start.js",
  "app.mjs",
  "model.mjs",
  "chart.mjs",
  "account.mjs",
  "export.mjs",
  "words.mjs",
  "toast.mjs",
  "request.mjs",
  "sync.mjs",
  "goal.mjs",
  "log-views.mjs",
  "print.mjs",
  "importers.mjs",
  "import-worker.mjs",
  "auth.mjs",
  "config.mjs",
  "icons.svg",
  "mark.svg",
  "fonts/geist-latin.woff2",
  "fonts/fraunces-latin.woff2",
  "manifest.webmanifest",
  "icons/icon-192.png",
  "icons/icon-512.png",
  "icons/icon-maskable-512.png",
  "icons/apple-touch-icon.png"
];

// How long the network has to answer with a page before the copy is used, in
// ms. A weak signal often answers slowly rather than not at all.
const NETWORK_TIMEOUT = 3000;
// How long the network has to answer with a file for a page that opened from
// it. There's no copy to fall back to, so it gets longer than the page itself.
const FILE_TIMEOUT = 10000;
// How long a refresh of the whole copy may take before it's given up.
const REFRESH_TIMEOUT = 60000;
// How long a page's record is kept even if the browser doesn't list the page
// yet, as while it's still loading.
const RECORD_GRACE = 60000;

// The query flag start.js reloads with when the app failed to start: the page
// then comes from the copy, without trying the network.
const RECOVER = "recover";

const FALLBACK = { title: "Weigh-in reminder", body: "You haven’t logged a weigh-in today." };

const shellUrls = new Set(SHELL.map(path => new URL(path, self.location).href));
const pageUrls = ["./", "index.html"].map(path => new URL(path, self.location).href);

// Each set of files is a cache of its own, named SETS followed by an id. The
// CACHE cache itself holds only the worker's records, under URLs no file has:
// CURRENT, the name of the set new pages open from, and one under PAGE per
// page (or worker it started), saying where its files come from: NETWORK or
// the name of a set. They're kept in the cache, not only in memory, so they
// outlive the worker, which the browser stops when it's idle.
const SETS = CACHE + "/";
const CURRENT = new URL("__baseline/current", self.location).href;
const PAGE = new URL("__baseline/page/", self.location).href;
const NETWORK = "network";

// The records already read or written, by client id, so most files needn't
// wait on the cache.
const sources = new Map();

// Fills the first set. A file that fails leaves no set, and the next load with
// a connection tries again. A new version takes over at once.
self.addEventListener("install", event => {
  self.skipWaiting();
  event.waitUntil(refresh());
});

// Deletes the caches of earlier versions, and starts handling open pages.
self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) if (name !== CACHE && !name.startsWith(SETS)) await caches.delete(name);
    await self.clients.claim();
    await prune();
  })());
});

// The cache keys to try for a request, first the one an answer is stored
// under, or null to leave the request to the browser. A navigation to the page
// counts whatever its query string, and falls back to either copy of it.
function keysFor(request) {
  if (request.method !== "GET") return null;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return null;
  url.hash = "";
  if (request.mode === "navigate") {
    url.search = "";
    if (pageUrls.includes(url.href)) return [url.href, ...pageUrls.filter(page => page !== url.href)];
  }
  return shellUrls.has(url.href) ? [url.href] : null;
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
// Settles as `promise` does, or fails once `ms` have passed.
const within = (ms, promise) => Promise.race([promise, delay(ms).then(() => { throw new Error("Timed out"); })]);

// The set new pages open from, or null before one is whole.
async function currentSet() {
  const saved = await (await caches.open(CACHE)).match(CURRENT);
  const name = saved && await saved.text();
  return name && await caches.has(name) ? name : null;
}

// A set's copy of a file, or null.
async function fromSet(name, keys) {
  if (!name || !await caches.has(name)) return null;
  const set = await caches.open(name);
  for (const key of keys) {
    const copy = await set.match(key, { ignoreVary: true });
    if (copy) return copy;
  }
  return null;
}

const recordKey = clientId => PAGE + encodeURIComponent(clientId);

// Records where a page's files come from: NETWORK or a set's name.
async function record(clientId, source) {
  if (!clientId) return;
  sources.set(clientId, source);
  await (await caches.open(CACHE)).put(recordKey(clientId), new Response(JSON.stringify({ source, at: Date.now() })));
}

// Where a page's files come from, or null for a page without a record.
async function sourceOf(clientId) {
  if (!clientId) return null;
  if (sources.has(clientId)) return sources.get(clientId);
  const saved = await (await caches.open(CACHE)).match(recordKey(clientId));
  let source = null;
  try { source = saved ? (await saved.json()).source : null; } catch { /* Unreadable: no record. */ }
  if (source) sources.set(clientId, source);
  return source;
}

// Fetches every file in SHELL into a new set, and makes it the current one
// once they're all in. One refresh runs at a time.
let refreshing = null;
const filling = new Set(); // Sets still being filled, which prune leaves alone.
function refresh() {
  return refreshing ??= fillSet().catch(() => null).finally(() => { refreshing = null; });
}

async function fillSet() {
  const name = SETS + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
  filling.add(name);
  try {
    const set = await caches.open(name);
    // Revalidated, so the browser's HTTP cache can't hand back an older file.
    await within(REFRESH_TIMEOUT, Promise.all(SHELL.map(async path => {
      const request = new Request(path, { cache: "no-cache" });
      const response = await fetch(request);
      // Only a whole, direct answer: not an error page or a redirect.
      if (response.status !== 200 || response.redirected || response.type !== "basic") throw new Error("Not stored: " + path);
      await set.put(new URL(path, self.location).href, response);
    })));
  } catch (error) {
    await caches.delete(name);
    throw error;
  } finally {
    filling.delete(name);
  }
  await (await caches.open(CACHE)).put(CURRENT, new Response(name));
  await prune();
  return name;
}

// Forgets the records of pages that have closed, and deletes every set that
// isn't the current one or in use by an open page.
async function prune() {
  const open = new Set((await self.clients.matchAll({ type: "all", includeUncontrolled: true })).map(client => client.id));
  const records = await caches.open(CACHE);
  const current = await records.match(CURRENT);
  const keep = new Set([...filling, current && await current.text()]);
  for (const request of await records.keys()) {
    const key = typeof request === "string" ? request : request.url;
    if (!key.startsWith(PAGE)) continue;
    const clientId = decodeURIComponent(key.slice(PAGE.length));
    let entry = null;
    try { entry = await (await records.match(key)).json(); } catch { /* Unreadable: forgotten below. */ }
    if (entry && (open.has(clientId) || Date.now() - entry.at < RECORD_GRACE)) {
      keep.add(entry.source);
      continue;
    }
    sources.delete(clientId);
    await records.delete(key);
  }
  for (const name of await caches.keys()) if (name.startsWith(SETS) && !keep.has(name)) await caches.delete(name);
}

self.addEventListener("fetch", event => {
  const keys = keysFor(event.request);
  if (!keys) return;
  event.respondWith(event.request.mode === "navigate" ? openPage(event, keys) : openFile(event, keys));
});

// A page: from the network, or from the current set when the network fails,
// answers with an error page, such as a Wi-Fi sign-in page's redirect, or is
// slow. Either way, the page keeps that source for every file it loads.
async function openPage(event, keys) {
  const request = event.request;
  const page = event.resultingClientId;
  // start.js asks for the copy straight away when the app didn't start.
  if (new URL(request.url).searchParams.has(RECOVER)) {
    const name = await currentSet();
    const copy = await fromSet(name, keys);
    if (copy) {
      await record(page, name);
      return copy;
    }
  }
  const network = fetch(request);
  // Once the network has answered with the page, even after the copy was
  // used, the whole copy is refreshed for the next load.
  event.waitUntil(network.then(response => response.ok ? refresh() : prune(), () => prune()).catch(() => {}));
  let answer;
  try { answer = await Promise.race([network, delay(NETWORK_TIMEOUT)]); } catch { /* Offline: use the copy. */ }
  if (answer?.ok) {
    await record(page, NETWORK);
    return answer;
  }
  const name = await currentSet();
  const copy = await fromSet(name, keys);
  if (copy) {
    await record(page, name);
    return copy;
  }
  await record(page, NETWORK);
  if (answer) return answer;
  try { return await network; } catch { return Response.error(); }
}

// A file a page asked for, from where the page came from.
async function openFile(event, keys) {
  const request = event.request;
  const source = await sourceOf(event.clientId);
  // A worker the page starts, such as import-worker.mjs, gets its files from
  // the same place.
  if (event.resultingClientId && source) await record(event.resultingClientId, source);
  if (source && source !== NETWORK) {
    const copy = await fromSet(source, keys);
    if (copy) return copy;
  }
  const network = fetch(request);
  if (source) {
    // A page from the network, or one whose set is gone: the network or nothing.
    try { return await within(FILE_TIMEOUT, network); } catch { return Response.error(); }
  }
  // A page with no record, as one opened before this worker took over: the
  // network, or the current set when there's no answer at all.
  try { return await within(FILE_TIMEOUT, network); } catch { /* Offline or slow: use the copy. */ }
  return await fromSet(await currentSet(), keys) ?? Response.error();
}

// Browsers expect every push to show a notification. One tag, so a reminder
// replaces an earlier one instead of stacking up. A reminder is sent only on a
// day without a weigh-in, so it also marks the app's icon with a badge, where
// the platform has them: installed on an iPhone or iPad (iOS 16.4 and later)
// and on desktop Chrome and Edge, but not Chrome on Android. The app clears it
// once the server has a weigh-in for today (see clearBadge in app.mjs).
self.addEventListener("push", event => {
  let message = {};
  try { message = event.data?.json() ?? {}; } catch { /* Not JSON: show the usual text. */ }
  event.waitUntil(self.registration.showNotification(message.title || FALLBACK.title, {
    body: message.body || FALLBACK.body,
    tag: "weigh-in",
    icon: "icons/icon-192.png"
  }).then(setBadge));
});

// A platform without badges, or one that turns this one down, leaves the
// reminder as it is.
async function setBadge() {
  try { await self.navigator?.setAppBadge?.(1); } catch { /* No badge, and nothing else changes. */ }
}

// The page a window shows, without its query string or hash.
function pageOf(href) {
  const url = new URL(href);
  url.search = url.hash = "";
  return url.href;
}

// A tapped reminder opens today's weigh-in: the log sheet on a phone, or the
// log form on a wider screen. A window already showing Baseline is asked to
// open it (see the "open-log" message in app.mjs) and brought forward.
// Otherwise a new window opens at ./#log, which app.mjs follows once the log
// is on the page. A window on the privacy policy has no app to ask, so it's
// left as it is.
self.addEventListener("notificationclick", event => {
  event.notification.close();
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const open = windows.find(client => pageUrls.includes(pageOf(client.url)));
    if (open) {
      open.postMessage({ type: "open-log" });
      return open.focus();
    }
    return self.clients.openWindow(new URL("./#log", self.registration.scope).href);
  })());
});

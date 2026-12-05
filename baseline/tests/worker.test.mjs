import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const dist = new URL("../dist/", import.meta.url);
const source = await readFile(new URL("sw.js", dist), "utf8");
const shell = JSON.parse(/^const SHELL = (\[[^\]]*\]);$/m.exec(source)[1]);

// Files in baseline/dist/ that the worker leaves out on purpose.
const LEFT_OUT = {
  "sw.js": "the worker itself, which the browser fetches and updates on its own",
  "fonts/OFL.txt": "the fonts' license, which the app never loads",
  "screenshots/overview-narrow.webp": "a screenshot for the install dialog, which needs a connection anyway",
  "screenshots/overview-wide.webp": "a screenshot for the install dialog, which needs a connection anyway"
};

test("the worker keeps every file in baseline/dist/, except the ones left out on purpose", async () => {
  const root = fileURLToPath(dist);
  const files = (await readdir(root, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile())
    .map(entry => relative(root, join(entry.parentPath, entry.name)).split(sep).join("/"));
  assert.ok(files.includes("app.mjs") && files.includes("fonts/geist-latin.woff2") && files.includes("fonts/fraunces-latin.woff2"));
  const missing = files.filter(file => !shell.includes(file) && !(file in LEFT_OUT));
  assert.deepEqual(missing, [], "add each to SHELL in sw.js, or to LEFT_OUT here with the reason");
  // Every listed file exists, once, and the page is listed by both its names.
  assert.deepEqual(shell.filter(file => file !== "./" && !files.includes(file)), []);
  assert.equal(new Set(shell).size, shell.length);
  assert.ok(shell.includes("./") && shell.includes("index.html"));
  assert.deepEqual(Object.keys(LEFT_OUT).filter(file => shell.includes(file) || !files.includes(file)), []);
});

test("the cache is named with a version", () => {
  assert.match(source, /^const CACHE = "baseline-shell-v\d+";$/m);
});

// Runs sw.js with a fake network and caches. Time runs a thousand times
// faster, so the timeouts pass in a few ms, and `now` is the clock the worker
// reads. `stores` are the caches: a second worker over the same ones is the
// browser starting the worker again after stopping it while idle. `clients`
// are the pages and workers the browser lists as open.
const ORIGIN = "https://baseline.test";
const at = path => new URL(path, ORIGIN + "/").href;
const CACHE = /^const CACHE = "([^"]+)";$/m.exec(source)[1];
const offline = () => Promise.reject(new TypeError("Failed to fetch"));

function startWorker({ network = offline, windows = [], clients = () => [], navigator = undefined, showNotification = null, stores = new Map(), now = () => Date.now(), active = null, failWrites = false } = {}) {
  const listeners = {};
  const claimed = [];
  const opened = [];
  const shown = [];
  // Writes fail in every cache over these stores, as when storage is full.
  if (failWrites) stores.failWrites = true;
  const keyOf = key => new URL(typeof key === "string" ? key : key.url).href;
  class FakeCache {
    constructor() { this.entries = new Map(); }
    async put(key, response) {
      if (stores.failWrites) throw new DOMException("Quota exceeded", "QuotaExceededError");
      this.entries.set(keyOf(key), response);
    }
    async match(key) { return this.entries.get(keyOf(key))?.clone(); }
    async keys() { return [...this.entries.keys()].map(url => new Request(url)); }
    async delete(key) { return this.entries.delete(keyOf(key)); }
  }
  const worker = {
    fetch: (request, ...rest) => network(request, ...rest),
    stores,
    claimed,
    opened,
    shown,
    listeners,
    caches: {
      async open(name) {
        if (!stores.has(name)) stores.set(name, new FakeCache());
        return stores.get(name);
      },
      async has(name) { return stores.has(name); },
      async keys() { return [...stores.keys()]; },
      async delete(name) { return stores.delete(name); }
    }
  };
  const context = {
    self: {
      location: new URL(ORIGIN + "/sw.js"),
      registration: {
        scope: ORIGIN + "/",
        active,
        async showNotification(title, options) {
          if (showNotification) await showNotification(title, options);
          shown.push({ title, ...options });
        }
      },
      navigator,
      clients: {
        claim: async () => { claimed.push(true); },
        matchAll: async options => options?.type === "window" ? windows : [...windows, ...clients()],
        openWindow: async url => { opened.push(url); }
      },
      skipWaiting() {},
      addEventListener(type, listener) { listeners[type] = listener; }
    },
    caches: worker.caches,
    fetch: request => worker.fetch(request),
    Request: class extends Request {
      constructor(input, init) { super(typeof input === "string" ? new URL(input, ORIGIN + "/sw.js") : input, init); }
    },
    Response,
    URL,
    Promise,
    Date: { now },
    setTimeout: (callback, ms) => setTimeout(callback, ms / 1000),
    console
  };
  vm.runInNewContext(source, context);
  return worker;
}

// Dispatches an event the way the browser does, and waits for its work.
async function dispatch(worker, type, fields = {}) {
  const waits = [];
  let response = null;
  const event = { ...fields, waitUntil: promise => waits.push(promise), respondWith: promise => { response = promise; } };
  worker.listeners[type](event);
  const answer = response && await response;
  await Promise.all(waits);
  return { answered: response !== null, response: answer };
}

const fetchEvent = (path, { method = "GET", mode = "cors", clientId = "page-1", resultingClientId = "" } = {}) => ({
  request: { method, mode, url: path.startsWith("http") ? path : at(path) }, clientId, resultingClientId
});
// Opening a page, which makes the client `page`, and a file that page (or a worker) asks for.
const open = (worker, path, page) => dispatch(worker, "fetch", fetchEvent(path, { mode: "navigate", clientId: "", resultingClientId: page }));
const file = (worker, path, clientId, resultingClientId = "") => dispatch(worker, "fetch", fetchEvent(path, { clientId, resultingClientId }));

const ok = text => new Response(text, { status: 200, headers: { "Content-Type": "text/plain" } });
// Node's Response can't say it was redirected or what type it is, so these stand in.
const asServed = response => Object.defineProperties(response, { type: { value: "basic" }, redirected: { value: false } });
const pathOf = request => new URL(request.url).pathname.slice(1) || "./";
const serve = files => request => {
  const path = pathOf(request);
  return path in files ? Promise.resolve(asServed(ok(files[path]))) : Promise.resolve(asServed(new Response("Not found", { status: 404 })));
};
// Every file of one deploy, each saying which deploy and file it is.
const deploy = name => Object.fromEntries(shell.map(path => [path, name + " " + path]));
const body = async response => response && await response.text();
const text = async (worker, path, ...rest) => body((await file(worker, path, ...rest)).response);
const page = async (worker, path, client) => body((await open(worker, path, client)).response);

// The sets of files, by cache name, the current one, and what a set holds.
const setsOf = worker => [...worker.stores.keys()].filter(name => name.startsWith(CACHE + "/"));
const currentName = async worker => (await body(await worker.stores.get(CACHE)?.match(at("__baseline/current")))) ?? null;
const contents = async cache => Object.fromEntries(await Promise.all([...cache.entries].map(async ([key, response]) => [key, Buffer.from(await response.clone().arrayBuffer()).toString("base64")])));
const deployOf = async cache => new Set(await Promise.all([...cache.entries.values()].map(async response => (await response.clone().text()).split(" ")[0])));

test("installing fills one whole set from the network, revalidated, and makes it the copy", async () => {
  const modes = new Set();
  const worker = startWorker({ network: request => { modes.add(request.cache); return serve(deploy("A"))(request); } });
  await dispatch(worker, "install");
  assert.equal(setsOf(worker).length, 1);
  assert.equal(await currentName(worker), setsOf(worker)[0]);
  const copy = worker.stores.get(setsOf(worker)[0]);
  assert.deepEqual([...copy.entries.keys()].sort(), shell.map(at).sort());
  assert.deepEqual(await deployOf(copy), new Set(["A"]));
  assert.deepEqual(modes, new Set(["no-cache"]));
});

test("installing with a file that fails or hangs leaves no copy at all, rather than part of one", async () => {
  const partial = deploy("A");
  delete partial["mark.svg"];
  const failing = startWorker({ network: serve(partial) });
  await dispatch(failing, "install");
  assert.deepEqual(setsOf(failing), []);
  assert.equal(await currentName(failing), null);
  const hanging = startWorker({ network: request => pathOf(request) === "chart.mjs" ? new Promise(() => {}) : serve(deploy("A"))(request) });
  await dispatch(hanging, "install");
  assert.deepEqual(setsOf(hanging), []);
});

test("a worker replacing an earlier one doesn't install without a whole copy, so the earlier one keeps its own", async () => {
  const partial = deploy("B");
  delete partial["model.mjs"];
  const replacing = startWorker({ network: serve(partial), active: {} });
  await assert.rejects(dispatch(replacing, "install"), /No whole copy/);
  assert.deepEqual(setsOf(replacing), []);
  const whole = startWorker({ network: serve(deploy("B")), active: {} });
  await dispatch(whole, "install");
  assert.equal(setsOf(whole).length, 1);
});

test("a refresh that has made its set the copy succeeds, even if tidying up after it fails", async () => {
  const worker = startWorker({ network: serve(deploy("A")), active: {}, clients: () => { throw new Error("matchAll failed"); } });
  await dispatch(worker, "install");
  assert.equal(await currentName(worker), setsOf(worker)[0]);
});

test("a deploy that lands while the copy is refreshed leaves no set mixing the two", async () => {
  // Deploy B goes live after the first ten files of the refresh.
  let served = 0;
  const worker = startWorker({ network: request => serve(++served > 10 ? deploy("B") : deploy("A"))(request) });
  await dispatch(worker, "install");
  assert.deepEqual(setsOf(worker), []);
  // The next refresh, all of it after the deploy, is kept.
  assert.equal(await page(worker, "./", "page-1"), "B ./");
  assert.deepEqual(await deployOf(worker.stores.get(await currentName(worker))), new Set(["B"]));
});

test("where the cache can't be written, pages still get their answers, and keep their source and its set while the worker runs", async () => {
  let online = true;
  let now = 0;
  let served = deploy("A");
  const stores = new Map();
  const network = request => online ? serve(served)(request) : offline();
  await dispatch(startWorker({ network, stores, now: () => now }), "install");
  const [a] = setsOf({ stores });
  const worker = startWorker({ network, stores, failWrites: true, now: () => now, clients: () => [{ id: "page-old" }] });
  served = deploy("B");
  assert.equal(await page(worker, "./", "page-new"), "B ./");
  online = false;
  assert.equal(await page(worker, "./", "page-old"), "A ./");
  // Neither record reached the cache.
  assert.deepEqual((await stores.get(CACHE).keys()).map(request => request.url), [at("__baseline/current")]);
  assert.equal(await text(worker, "app.mjs", "page-old"), "A app.mjs");
  assert.equal((await file(worker, "app.mjs", "page-new")).response.type, "error");
  // Storage works again and deploy B becomes the copy, long after: set A stays for the open page.
  stores.failWrites = false;
  online = true;
  now += 5 * 60_000;
  assert.equal(await page(worker, "./", "page-b"), "B ./");
  assert.deepEqual(setsOf(worker).sort(), [a, await currentName(worker)].sort());
  online = false;
  assert.equal(await text(worker, "importers.mjs", "page-old"), "A importers.mjs");
});

test("a refresh with one failing file leaves the copy exactly as it was, and the next whole one replaces it as a whole", async () => {
  let served = deploy("A");
  const worker = startWorker({ network: request => serve(served)(request) });
  await dispatch(worker, "install");
  const [first] = setsOf(worker);
  const before = await contents(worker.stores.get(first));
  // Deploy B, with one file that's an error page.
  served = deploy("B");
  delete served["model.mjs"];
  assert.equal(await page(worker, "./", "page-1"), "B ./");
  assert.deepEqual(setsOf(worker), [first]);
  assert.equal(await currentName(worker), first);
  assert.deepEqual(await contents(worker.stores.get(first)), before);
  // Deploy B whole: the next load makes it the copy, all of it, and the
  // earlier set, which no page uses, goes.
  served = deploy("B");
  assert.equal(await page(worker, "./", "page-2"), "B ./");
  const [second] = setsOf(worker);
  assert.notEqual(second, first);
  assert.deepEqual(setsOf(worker), [second]);
  assert.equal(await currentName(worker), second);
  assert.equal(worker.stores.get(second).entries.size, shell.length);
  assert.deepEqual(await deployOf(worker.stores.get(second)), new Set(["B"]));
});

test("activating deletes the caches of earlier versions, keeps this version's copy, and takes over open pages", async () => {
  const worker = startWorker({ network: serve(deploy("A")) });
  await worker.caches.open("baseline-shell-v0");
  await worker.caches.open("baseline-shell-v1/0-abc");
  await worker.caches.open("something-old");
  await dispatch(worker, "install");
  await dispatch(worker, "activate");
  assert.deepEqual((await worker.caches.keys()).sort(), [CACHE, ...setsOf(worker)].sort());
  assert.equal(setsOf(worker).length, 1);
  assert.equal(worker.claimed.length, 1);
});

test("the API, other sites, other methods and files that aren't the app's never pass through the worker", async () => {
  const worker = startWorker({ network: () => assert.fail("The worker fetched a request it should leave alone.") });
  for (const event of [
    fetchEvent("api/log"),
    fetchEvent("api/log", { method: "POST" }),
    fetchEvent("api/remind"),
    fetchEvent("api/log", { mode: "navigate" }),
    fetchEvent("https://enabling-duck-7464.clerk.accounts.dev/npm/@clerk/clerk-js@6/dist/clerk.browser.js"),
    fetchEvent("https://enabling-duck-7464.clerk.accounts.dev/v1/client?_clerk_js_version=6"),
    fetchEvent("./", { method: "POST", mode: "navigate" }),
    fetchEvent("app.mjs", { method: "HEAD" }),
    fetchEvent("app.mjs?v=2"),
    fetchEvent("fonts/OFL.txt"),
    fetchEvent("sw.js"),
    fetchEvent("settings", { mode: "navigate" }),
    fetchEvent("__baseline/current")
  ]) {
    const { answered } = await dispatch(worker, "fetch", event);
    assert.equal(answered, false, event.request.method + " " + event.request.url + " " + event.request.mode);
  }
});

test("a page from the network gets every file from the network: one that fails, hangs or errors fails, and never comes from the copy", async () => {
  let served = deploy("A");
  let broken = {}; // Path → what the network does with it instead.
  const worker = startWorker({
    network: request => {
      const instead = broken[pathOf(request)];
      if (instead === "error page") return Promise.resolve(asServed(new Response("error page", { status: 503 })));
      if (instead === "hang") return new Promise(() => {});
      if (instead === "offline") return offline();
      return serve(served)(request);
    }
  });
  await dispatch(worker, "install");
  served = deploy("B");
  assert.equal(await page(worker, "./", "page-b"), "B ./");
  assert.equal(await text(worker, "app.mjs", "page-b"), "B app.mjs");
  broken = { "model.mjs": "error page", "chart.mjs": "hang", "words.mjs": "offline" };
  const errorPage = (await file(worker, "model.mjs", "page-b")).response;
  assert.equal(errorPage.status, 503);
  assert.equal(await body(errorPage), "error page");
  assert.equal((await file(worker, "chart.mjs", "page-b")).response.type, "error");
  assert.equal((await file(worker, "words.mjs", "page-b")).response.type, "error");
  // A worker the page starts is held to the network too.
  broken = { "importers.mjs": "offline" };
  assert.equal(await text(worker, "import-worker.mjs", "page-b", "worker-b"), "B import-worker.mjs");
  assert.equal((await file(worker, "importers.mjs", "worker-b")).response.type, "error");
});

test("offline, the page and its files come from the copy, whatever the page's query string", async () => {
  let online = true;
  const worker = startWorker({ network: request => online ? serve(deploy("A"))(request) : offline() });
  await dispatch(worker, "install");
  online = false;
  assert.equal(await page(worker, "./?__clerk_handshake=1", "page-1"), "A ./");
  assert.equal(await text(worker, "styles.css", "page-1"), "A styles.css");
  assert.equal(await page(worker, "index.html", "page-2"), "A index.html");
  // With only one copy of the page, either name gets it.
  worker.stores.get(await currentName(worker)).entries.delete(at("index.html"));
  assert.equal(await page(worker, "index.html", "page-3"), "A ./");
});

test("offline with no copy, the page and its files fail as they would without the worker", async () => {
  const worker = startWorker();
  assert.equal((await open(worker, "./", "page-1")).response.type, "error");
  assert.equal((await file(worker, "app.mjs", "page-1")).response.type, "error");
});

test("an error page for the page falls back to the copy, whose files the page then gets; without a copy, the error page is what there is", async () => {
  let status = 503;
  const worker = startWorker({ network: request => status === 200 ? serve(deploy("A"))(request) : Promise.resolve(asServed(new Response("error page", { status }))) });
  assert.equal(await page(worker, "./", "page-0"), "error page");
  status = 200;
  await dispatch(worker, "install");
  status = 503;
  assert.equal(await page(worker, "./", "page-1"), "A ./");
  assert.equal(await text(worker, "model.mjs", "page-1"), "A model.mjs");
});

test("a slow network gives way to the copy, and its late answer refreshes the whole copy for the next load", async () => {
  let served = deploy("A");
  let hold = false;
  const held = [];
  const worker = startWorker({ network: request => hold && request.mode === "navigate" ? new Promise(resolve => held.push(() => resolve(serve(served)(request)))) : serve(served)(request) });
  await dispatch(worker, "install");
  hold = true;
  served = deploy("B");
  const waits = [];
  let response;
  worker.listeners.fetch({ ...fetchEvent("./", { mode: "navigate", clientId: "", resultingClientId: "page-slow" }), waitUntil: promise => waits.push(promise), respondWith: promise => { response = promise; } });
  assert.equal(await body(await response), "A ./");
  // The page runs on the copy, although the network now has deploy B.
  assert.equal(await text(worker, "app.mjs", "page-slow"), "A app.mjs");
  held.forEach(release => release());
  await Promise.all(waits);
  assert.deepEqual(await deployOf(worker.stores.get(await currentName(worker))), new Set(["B"]));
  // The slow page keeps its own set.
  assert.equal(await text(worker, "model.mjs", "page-slow"), "A model.mjs");
});

test("a page from the copy gets every file from that same set, even after a newer one takes over and the worker starts again", async () => {
  const stores = new Map();
  let online = true;
  let served = deploy("A");
  const network = request => online ? serve(served)(request) : offline();
  const first = startWorker({ network, stores });
  await dispatch(first, "install");
  online = false;
  assert.equal(await page(first, "./", "page-old"), "A ./");
  // Deploy B arrives, and a page from the network makes it the copy.
  online = true;
  served = deploy("B");
  assert.equal(await page(first, "./", "page-new"), "B ./");
  assert.deepEqual(await deployOf(stores.get(await currentName(first))), new Set(["B"]));
  // The browser stops the idle worker, and starts it again over the same caches.
  const second = startWorker({ network, stores, clients: () => [{ id: "page-old" }, { id: "page-new" }] });
  for (const path of shell) assert.equal(await text(second, path, "page-old"), "A " + path);
  // The importer's worker, started later by the old page, and its own imports.
  assert.equal(await text(second, "import-worker.mjs", "page-old", "worker-old"), "A import-worker.mjs");
  assert.equal(await text(second, "importers.mjs", "worker-old"), "A importers.mjs");
  assert.equal(await text(second, "model.mjs", "worker-old"), "A model.mjs");
  // The new page stays on the network.
  assert.equal(await text(second, "app.mjs", "page-new"), "B app.mjs");
});

test("the reload start.js makes comes from the copy without waiting on the network, and keeps to it", async () => {
  let served = deploy("A");
  const pages = [];
  const worker = startWorker({ network: request => { if (request.mode === "navigate") pages.push(request.url); return serve(served)(request); } });
  await dispatch(worker, "install");
  served = deploy("B");
  assert.equal(await page(worker, "./?recover=1", "page-r"), "A ./");
  assert.deepEqual(pages, []);
  assert.equal(await text(worker, "app.mjs", "page-r"), "A app.mjs");
  // With no copy yet, it's an ordinary load.
  const fresh = startWorker({ network: serve(deploy("B")) });
  assert.equal(await page(fresh, "./?recover=1", "page-r"), "B ./");
});

test("once a newer set is in place, a set no open page uses is deleted, and records of closed pages are forgotten", async () => {
  let now = 0;
  let open = [{ id: "page-old" }];
  let online = true;
  let served = deploy("A");
  const worker = startWorker({ network: request => online ? serve(served)(request) : offline(), clients: () => open, now: () => now });
  await dispatch(worker, "install");
  const [a] = setsOf(worker);
  online = false;
  await page(worker, "./", "page-old");
  online = true;
  served = deploy("B");
  await page(worker, "./", "page-b");
  const b = await currentName(worker);
  assert.deepEqual(setsOf(worker).sort(), [a, b].sort());
  // Later, with page-old still open: set A stays for it, and set B, which
  // no page opened from, goes once a newer one is in place.
  now += 5 * 60_000;
  await page(worker, "./", "page-c");
  const c = await currentName(worker);
  assert.deepEqual(setsOf(worker).sort(), [a, c].sort());
  assert.equal(await text(worker, "app.mjs", "page-old"), "A app.mjs");
  // page-old closes: its record and set go.
  open = [];
  now += 5 * 60_000;
  await page(worker, "./", "page-d");
  assert.deepEqual(setsOf(worker), [await currentName(worker)]);
  const records = (await worker.stores.get(CACHE).keys()).map(request => request.url);
  assert.deepEqual(records, [at("__baseline/current"), at("__baseline/page/page-d")]);
});

test("a page the worker has no record of, as one opened before it took over, gets the network, or the copy when there's none", async () => {
  let online = true;
  let served = deploy("A");
  const worker = startWorker({ network: request => online ? serve(served)(request) : offline() });
  await dispatch(worker, "install");
  served = deploy("B");
  assert.equal(await text(worker, "app.mjs", "page-before"), "B app.mjs");
  online = false;
  assert.equal(await text(worker, "app.mjs", "page-before"), "A app.mjs");
});


// A window the worker can find, which records what it's asked to do.
function openWindow(path) {
  const window = { url: at(path), messages: [], focused: false };
  // A copy, as the browser delivers it, made outside the worker's realm.
  window.postMessage = message => window.messages.push(structuredClone(message));
  window.focus = async () => { window.focused = true; return window; };
  return window;
}

const tap = worker => dispatch(worker, "notificationclick", { notification: { close() {} } });

test("a tapped reminder opens a new window at today's weigh-in when Baseline isn't open", async () => {
  const policy = openWindow("health-data-privacy.html");
  const worker = startWorker({ windows: [policy] });
  await tap(worker);
  assert.deepEqual(worker.opened, [at("./#log")]);
  // The policy page has no app to open the sheet, so it's left alone.
  assert.deepEqual(policy.messages, []);
  assert.equal(policy.focused, false);
});

test("a tapped reminder asks an open Baseline window for today's weigh-in, and brings it forward", async () => {
  const page = openWindow("index.html?from=home#settings");
  const worker = startWorker({ windows: [openWindow("health-data-privacy.html"), page] });
  await tap(worker);
  assert.deepEqual(page.messages, [{ type: "open-log" }]);
  assert.equal(page.focused, true);
  assert.deepEqual(worker.opened, []);
  const root = openWindow("#weight-log");
  const again = startWorker({ windows: [root] });
  await tap(again);
  assert.deepEqual(root.messages, [{ type: "open-log" }]);
});

test("the home-screen shortcut opens today's weigh-in, like a reminder", async () => {
  const manifest = JSON.parse(await readFile(new URL("manifest.webmanifest", dist), "utf8"));
  assert.deepEqual(manifest.shortcuts.map(shortcut => shortcut.url), ["./#log"]);
  for (const shortcut of manifest.shortcuts) {
    assert.ok(shortcut.name && shortcut.short_name.length <= 12);
    for (const icon of shortcut.icons) assert.ok(shell.includes(icon.src), icon.src);
  }
});

// A push as the browser delivers it, with the reminder's text as JSON.
const push = (worker, data = { title: "Weigh-in reminder", body: "You haven’t logged a weigh-in today." }) =>
  dispatch(worker, "push", { data: { json: () => data } });

test("a reminder shows its notification, then marks the app's icon with a badge", async () => {
  const calls = [];
  const navigator = { setAppBadge: async count => { calls.push(["badge", count]); } };
  const worker = startWorker({ navigator, showNotification: async () => { calls.push(["notification"]); } });
  await push(worker);
  assert.deepEqual(calls, [["notification"], ["badge", 1]]);
  assert.deepEqual(worker.shown, [{ title: "Weigh-in reminder", body: "You haven’t logged a weigh-in today.", tag: "weigh-in", icon: "icons/icon-192.png" }]);
});

test("a reminder still shows where there are no badges, or where setting one fails", async () => {
  // Chrome on Android has no setAppBadge, and older workers no navigator to ask.
  for (const navigator of [undefined, {}, { setAppBadge: async () => { throw new DOMException("Not allowed", "NotAllowedError"); } }, { setAppBadge() { throw new TypeError("Illegal invocation"); } }]) {
    const worker = startWorker({ navigator });
    await push(worker);
    assert.equal(worker.shown.length, 1);
  }
  // A notification that fails isn't hidden by the badge, and no badge is set without one.
  const calls = [];
  const failing = startWorker({ navigator: { setAppBadge: async () => { calls.push("badge"); } }, showNotification: async () => { throw new TypeError("No permission"); } });
  await assert.rejects(push(failing), /No permission/);
  assert.deepEqual(calls, []);
});

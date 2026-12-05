import { readFile } from "node:fs/promises";
import { calculateTrend, normalizeState } from "../../dist/model.mjs";
import { TODAY, USER_ID, expect, numberIn, outbox, seededLog, test, violations } from "./fixtures.mjs";

// The service worker, sw.js, in a real browser: it keeps the app's files under
// the enforced CSP, the app opens from them with no connection, a weigh-in
// saved offline is sent once back online, older caches go when it activates,
// and after a deploy whose modules don't fit together, the page recovers once
// from the copy (with start.js). Only the offline-shell project runs this file, with the worker
// allowed (see playwright.config.mjs). Elements are found by id and number.

// CACHE and SHELL as sw.js has them, read as worker.test.mjs reads them.
const source = await readFile(new URL("../../dist/sw.js", import.meta.url), "utf8");
const CACHE = /^const CACHE = "(baseline-shell-v\d+)";$/m.exec(source)[1];
const SHELL = JSON.parse(/^const SHELL = (\[[^\]]*\]);$/m.exec(source)[1]);

const log = seededLog(30);
const seeded = normalizeState(log).entries;
const latest = seeded.at(-1);
const average = calculateTrend(seeded, TODAY).readings.at(-1).average;

test.beforeEach(async ({ store }) => store.seed(USER_ID, log));

const stored = async store => (await store.run(USER_ID)).log;

// Waits until the worker is active and controls the page.
async function workerInControl(page) {
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
}

// The caches this origin has, with the set of files new pages open from
// (named in CACHE's record, see sw.js) as "current set", and the SHELL
// entries that set is missing.
const cacheState = page => page.evaluate(async ([name, shell]) => {
  const names = await caches.keys();
  const record = names.includes(name) ? await (await caches.open(name)).match(new URL("__baseline/current", location.href).href) : null;
  const current = record ? await record.text() : null;
  const missing = [];
  const set = current && names.includes(current) ? await caches.open(current) : null;
  for (const path of shell) if (!set || !await set.match(new URL(path, location.href).href)) missing.push(path);
  return { names: names.map(cache => cache === current ? "current set" : cache).sort(), missing };
}, [CACHE, SHELL]);
// One whole set, and nothing from earlier versions.
const WHOLE = { names: [CACHE, "current set"], missing: [] };

// The current set's copy of a file.
const copyOf = (page, path) => page.evaluate(async ([name, path]) => {
  const record = await (await caches.open(name)).match(new URL("__baseline/current", location.href).href);
  const copy = record && await (await caches.open(await record.text())).match(new URL(path, location.href).href);
  return copy ? copy.text() : null;
}, [CACHE, path]);

// No connection at all: context.setOffline reaches the worker's own fetches,
// and /api/log, which the test answers from the store, fails as with no
// connection. The probe below checks that the worker really has no network.
async function connection(page) {
  const context = page.context();
  let offline = false;
  // Added after the page's route to the API, so it runs first.
  await context.route("**/api/log", route => offline ? route.abort("internetdisconnected") : route.fallback());
  return {
    async offline() {
      offline = true;
      await context.setOffline(true);
    },
    async online() {
      offline = false;
      await context.setOffline(false);
    }
  };
}

// A request for one of the app's files that the worker leaves to the network,
// since the query string keeps it out of the cache. It fails only if the
// network is really gone. The browser logs the failed request as a console
// error, which is the probe's own, so it's taken out of `problems`.
const PROBE_FAILURE = "Failed to load resource: net::ERR_INTERNET_DISCONNECTED";
async function networkReachable(page, problems) {
  const reachable = await page.evaluate(() => fetch("styles.css?probe=" + Math.random(), { cache: "no-store" }).then(() => true, () => false));
  if (!reachable) {
    await expect.poll(() => problems.consoleErrors.includes(PROBE_FAILURE)).toBe(true);
    problems.consoleErrors.splice(problems.consoleErrors.indexOf(PROBE_FAILURE), 1);
  }
  return reachable;
}

// Opens the page online, signed in with the seeded log, and waits until the
// worker controls it.
async function openOnline(page) {
  await page.goto("/");
  await expect(page.locator("#hero")).toBeVisible();
  await workerInControl(page);
  await expect.poll(() => numberIn(page.locator("#weight-value"))).toBeCloseTo(latest.weight, 1);
}

// The reload with no connection: the page comes from the cache, with the log
// this device kept and the offline status.
async function reloadOffline(page, net, problems) {
  await net.offline();
  expect(await networkReachable(page, problems)).toBe(false);
  await page.reload();
  await expect(page.locator("#hero")).toBeVisible();
  expect(await page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
  await expect.poll(() => numberIn(page.locator("#weight-value"))).toBeCloseTo(latest.weight, 1);
  await expect.poll(() => numberIn(page.locator("#hero"))).toBeCloseTo(average, 1);
  await expect(page.locator("#log-status")).toBeVisible();
}

// No CSP violations, CSP reports or page errors. Offline, the app logs each
// change it couldn't send yet (see sendOutbox in app.mjs), and those are the
// only console errors allowed.
async function expectClean(page, problems) {
  expect(await violations(page)).toEqual([]);
  expect(problems.reports).toEqual([]);
  expect(problems.errors).toEqual([]);
  expect(problems.consoleErrors.filter(text => !/^Unreachable:/.test(text))).toEqual([]);
}

test("the first load online caches every file the app needs, under the current name", async ({ page, problems }) => {
  await openOnline(page);
  await expect.poll(() => cacheState(page)).toEqual(WHOLE);
  await expectClean(page, problems);
});

test("offline, a reload opens the app from the cache with the log kept on this device", async ({ page, problems }) => {
  const net = await connection(page);
  await openOnline(page);
  await expect.poll(() => cacheState(page)).toEqual(WHOLE);
  await reloadOffline(page, net, problems);
  await expectClean(page, problems);
});

test("a weigh-in saved offline, with the worker in control, is sent once back online", async ({ page, store, sent, problems }) => {
  const net = await connection(page);
  await openOnline(page);
  await expect.poll(() => cacheState(page)).toEqual(WHOLE);
  await reloadOffline(page, net, problems);

  await page.locator("#entry-weight").fill("80.1");
  await page.locator("#entry-save").click();
  await expect.poll(() => outbox(page)).toEqual([expect.objectContaining({ change: { op: "save-weight", date: TODAY, weight: 80.1 } })]);
  expect(sent.filter(op => op === "save-weight")).toEqual([]);
  expect((await stored(store)).entries).toEqual(seeded);

  await net.online();
  await expect.poll(() => outbox(page)).toEqual([]);
  await expect.poll(async () => (await stored(store)).entries.at(-1)).toEqual({ date: TODAY, weight: 80.1, note: null });
  await expect(page.locator("#log-status")).toBeHidden();

  // A reload online, still through the worker, sends nothing again.
  await page.reload();
  await expect(page.locator("#hero")).toBeVisible();
  await workerInControl(page);
  await expect.poll(() => numberIn(page.locator("#weight-value"))).toBe(80.1);
  expect(sent.filter(op => op === "save-weight")).toEqual(["save-weight"]);
  await expectClean(page, problems);
});

test("a cache from an earlier version is deleted when the worker activates", async ({ page, problems }) => {
  const older = "baseline-shell-v" + (Number(CACHE.match(/\d+$/)[0]) - 1);
  // The privacy policy registers no worker, so the older cache is made first.
  await page.goto("/health-data-privacy.html");
  expect(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length)).toBe(0);
  await page.evaluate(async name => {
    const cache = await caches.open(name);
    await cache.put(new URL("index.html", location.href).href, new Response("an older copy"));
  }, older);
  expect(await page.evaluate(() => caches.keys())).toEqual([older]);

  await openOnline(page);
  await expect.poll(() => cacheState(page)).toEqual(WHOLE);
  await expectClean(page, problems);
});

// Deploy B, served through the context's routes, which reach the worker's own
// requests: its app.mjs imports an export only B's model.mjs has, and marks
// the page with data-deploy="B". `model` says what B's model.mjs does:
// "fails" (a 503), "hangs" (never answers) or "whole" (B's own file).
async function deployB(page) {
  const dist = new URL("../../dist/", import.meta.url);
  const app = 'import { DEPLOY } from "./model.mjs";\n' + await readFile(new URL("app.mjs", dist), "utf8") + 'document.documentElement.dataset.deploy = DEPLOY;\n';
  const model = await readFile(new URL("model.mjs", dist), "utf8") + 'export const DEPLOY = "B";\n';
  const served = { model: "fails" };
  const context = page.context();
  await context.route(url => url.pathname === "/app.mjs", route => route.fulfill({ status: 200, contentType: "text/javascript", body: app }));
  await context.route(url => url.pathname === "/model.mjs", route => {
    if (served.model === "fails") return route.fulfill({ status: 503, contentType: "text/plain", body: "Service unavailable" });
    if (served.model === "hangs") return; // Never answered.
    return route.fulfill({ status: 200, contentType: "text/javascript", body: model });
  });
  return served;
}

for (const broken of ["fails", "hangs"]) {
  test(`after a deploy whose model.mjs ${broken}, the page reloads once and runs all of the copy, and once the deploy is whole it runs all of it`, async ({ page, problems }) => {
    test.setTimeout(60_000);
    await openOnline(page);
    await expect.poll(() => cacheState(page)).toEqual(WHOLE);
    const before = await copyOf(page, "app.mjs");

    const served = await deployB(page);
    served.model = broken;
    // The page's loads, by query string. The page that failed leaves its
    // console errors behind, so only what the recovered page logs counts.
    const loads = [];
    page.on("request", request => {
      if (!request.isNavigationRequest() || request.frame() !== page.mainFrame()) return;
      const search = new URL(request.url()).search;
      loads.push(search);
      if (search.includes("recover")) problems.consoleErrors.length = problems.errors.length = 0;
    });
    await page.reload();
    await expect(page.locator("#hero")).toBeVisible({ timeout: 30_000 });
    expect(loads).toEqual(["", "?recover=1"]);
    expect(new URL(page.url()).search).toBe("");
    // All of deploy A: started, without B's mark, and the log on the page.
    expect(await page.evaluate(() => [document.documentElement.hasAttribute("data-started"), document.documentElement.dataset.deploy ?? null])).toEqual([true, null]);
    await expect.poll(() => numberIn(page.locator("#weight-value"))).toBeCloseTo(latest.weight, 1);
    // The refresh that failed left the copy as it was.
    expect(await copyOf(page, "app.mjs")).toBe(before);
    await expectClean(page, problems);

    // Deploy B whole: the next load runs all of it, from the network.
    served.model = "whole";
    loads.length = 0;
    await page.reload();
    await expect(page.locator("#hero")).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.deploy)).toBe("B");
    expect(loads).toEqual([""]);
    await expect.poll(() => numberIn(page.locator("#weight-value"))).toBeCloseTo(latest.weight, 1);
    // A refresh that hangs holds the next one back (see REFRESH_TIMEOUT in
    // sw.js), so only after a failure does B become the copy at once.
    if (broken === "fails") await expect.poll(() => copyOf(page, "model.mjs")).toMatch(/export const DEPLOY = "B";/);
    await expectClean(page, problems);
  });
}

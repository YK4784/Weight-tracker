import { readFile } from "node:fs/promises";
import { calculateTrend, normalizeState } from "../../dist/model.mjs";
import { TODAY, USER_ID, expect, numberIn, outbox, seededLog, test, violations } from "./fixtures.mjs";

// The service worker, sw.js, in a real browser: it keeps the app's files under
// the enforced CSP, the app opens from them with no connection, a weigh-in
// saved offline is sent once back online, and older caches go when it
// activates. Only the offline-shell project runs this file, with the worker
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

// The cache names this origin has, and the SHELL entries missing from CACHE.
const cacheState = page => page.evaluate(async ([name, shell]) => {
  const names = await caches.keys();
  if (!names.includes(name)) return { names, missing: shell };
  const cache = await caches.open(name);
  const missing = [];
  for (const path of shell) if (!await cache.match(new URL(path, location.href).href)) missing.push(path);
  return { names, missing };
}, [CACHE, SHELL]);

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
  await expect.poll(() => cacheState(page)).toEqual({ names: [CACHE], missing: [] });
  await expectClean(page, problems);
});

test("offline, a reload opens the app from the cache with the log kept on this device", async ({ page, problems }) => {
  const net = await connection(page);
  await openOnline(page);
  await expect.poll(() => cacheState(page)).toEqual({ names: [CACHE], missing: [] });
  await reloadOffline(page, net, problems);
  await expectClean(page, problems);
});

test("a weigh-in saved offline, with the worker in control, is sent once back online", async ({ page, store, sent, problems }) => {
  const net = await connection(page);
  await openOnline(page);
  await expect.poll(() => cacheState(page)).toEqual({ names: [CACHE], missing: [] });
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
  await expect.poll(() => cacheState(page)).toEqual({ names: [CACHE], missing: [] });
  await expectClean(page, problems);
});

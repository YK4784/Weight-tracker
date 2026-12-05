import { normalizeState } from "../../dist/model.mjs";
import { keptNotice, outboxKeyFor, signOutWarning } from "../../dist/account.mjs";
import { TODAY, USER_ID, expect, numberIn, outbox, seededLog, test, violations } from "./fixtures.mjs";

// Two tabs of one browser, signed in as the same user, share one outbox in
// localStorage. Only one at a time sends it (see sendOutbox in app.mjs), so
// each change reaches the server once, in the order it was made.

const log = seededLog(30);
const seeded = normalizeState(log).entries; // As the store keeps them.

test.beforeEach(async ({ store }) => store.seed(USER_ID, log));

// The log as the store has it now.
const stored = async store => (await store.run(USER_ID)).log;

// Changes waiting on this device, as a time offline leaves them, each its own.
const waiting = changes => changes.map((change, index) => ({ id: "waiting-" + index, change }));
const THREE = waiting(["2026-12-11", "2026-12-12", "2026-12-13"].map((date, index) => ({ op: "save-weight", date, weight: [79.1, 79.2, 79.3][index] })));

const leaveWaiting = (page, items) => page.evaluate(([key, userId, changes]) => localStorage.setItem(key, JSON.stringify({ userId, changes })), [outboxKeyFor(USER_ID), USER_ID, items]);

// Holds the first change sent to /api/log until release() is called, as a
// slow reply would. `held` resolves once that change has been sent, and
// `readers` lists the tab of each read of the log after release(). Added
// after the fixtures' routes, so it runs first.
async function holdFirstChange(context) {
  let open;
  let arrived;
  let released = false;
  const gate = new Promise(resolve => { open = resolve; });
  const held = new Promise(resolve => { arrived = resolve; });
  const readers = [];
  let first = true;
  await context.route("**/api/log", async route => {
    const request = route.request();
    if (request.method() === "POST" && first) {
      first = false;
      arrived();
      await gate;
    }
    if (request.method() === "GET" && released) readers.push(request.frame().page());
    return route.fallback();
  });
  const release = () => {
    released = true;
    open();
  };
  return { held, release, readers };
}

// A second tab in the same browser, watched for problems like the first.
async function secondTab(page, problems) {
  const other = await page.context().newPage();
  other.on("pageerror", error => problems.errors.push(error.message));
  other.on("console", message => { if (message.type() === "error") problems.consoleErrors.push(message.text()); });
  return other;
}

// Saves a weigh-in for today in `tab`, from the entry form, or on a phone,
// the sheet its log bar opens.
async function saveToday(tab, weight, testInfo) {
  const name = testInfo.project.name === "phone" ? "sheet" : "entry";
  if (name === "sheet" && !await tab.locator("#log-sheet").isVisible()) await tab.locator("#log-bar-button").click();
  await tab.locator("#" + name + "-weight").fill(String(weight));
  await tab.locator("#" + name + "-save").click();
}

const WAIT_MESSAGE = "Saved on this device. It’ll sync once another Baseline tab has finished syncing.";

// Offline, the app logs each change it couldn't send yet (see sendItems in
// app.mjs), and those are the only console errors allowed.
async function expectClean(pages, problems) {
  for (const page of pages) expect(await violations(page)).toEqual([]);
  expect(problems.reports).toEqual([]);
  expect(problems.errors).toEqual([]);
  expect(problems.consoleErrors.filter(text => !/^Unreachable:/.test(text))).toEqual([]);
}

// Opens both tabs on the log, then takes them offline with `items` waiting
// and reloads them, so each has the outbox in hand when the device comes back.
async function bothOfflineWith(page, other, network, items) {
  for (const tab of [page, other]) {
    await tab.goto("/");
    await expect(tab.locator("#hero")).toBeVisible();
  }
  await network.offline();
  await leaveWaiting(page, items);
  for (const tab of [page, other]) {
    await tab.reload();
    await expect(tab.locator("#hero")).toBeVisible();
    await expect(tab.locator("#log-status")).toContainText("Saved on this device");
  }
}

test("changes waiting when two tabs come back online reach the server once each, in order", async ({ page, store, changes, problems, network }) => {
  const other = await secondTab(page, problems);
  await bothOfflineWith(page, other, network, THREE);
  const { held, release } = await holdFirstChange(page.context());

  await network.online();
  await held;
  // The tab without the lock would have sent by now, without it.
  await page.waitForTimeout(500);
  release();

  for (const tab of [page, other]) await expect(tab.locator("#log-status")).toBeHidden();
  expect(await outbox(page)).toEqual([]);
  expect(changes).toEqual(THREE.map(item => item.change));
  expect((await stored(store)).entries.slice(-3)).toEqual(THREE.map(({ change }) => ({ date: change.date, weight: change.weight, note: null })));
  await expectClean([page, other], problems);
});

test("a weigh-in saved and then deleted while offline stays deleted when two tabs sync it", async ({ page, store, changes, problems, network }) => {
  // A date the log has no weigh-in on, so deleting it leaves the log as it was.
  const date = TODAY;
  const items = waiting([{ op: "save-weight", date, weight: 70 }, { op: "delete-weight", date }]);
  const other = await secondTab(page, problems);
  await bothOfflineWith(page, other, network, items);
  const { held, release } = await holdFirstChange(page.context());

  await network.online();
  await held;
  await page.waitForTimeout(500);
  release();

  for (const tab of [page, other]) await expect(tab.locator("#log-status")).toBeHidden();
  expect(await outbox(page)).toEqual([]);
  expect(changes).toEqual(items.map(item => item.change));
  expect((await stored(store)).entries).toEqual(seeded);
  for (const tab of [page, other]) await expect(tab.locator('#entry-table tr[data-edit="' + date + '"]')).toHaveCount(0);
  await expectClean([page, other], problems);
});

test("a change made in one tab while another is sending is saved on this device, sent once, and then shown synced", async ({ page, store, changes, problems }, testInfo) => {
  // This tab opens first, with nothing waiting.
  const other = await secondTab(page, problems);
  await other.goto("/");
  await expect(other.locator("#hero")).toBeVisible();
  await expect(other.locator("#log-status")).toBeHidden();

  // The first tab opens with changes waiting and starts sending them, slowly.
  const { held, release, readers } = await holdFirstChange(page.context());
  await leaveWaiting(other, THREE);
  await page.goto("/");
  await held;

  // Meanwhile, a weigh-in for today in the second tab.
  await saveToday(other, 80.4, testInfo);
  await expect(other.locator("#toast-message")).toHaveText(WAIT_MESSAGE);
  await expect(other.locator("#log-status")).toContainText("Saved on this device");
  // And another while it waits its turn, which it's told of at once too.
  await other.evaluate(() => { document.getElementById("toast-message").textContent = ""; });
  await saveToday(other, 80.5, testInfo);
  await expect(other.locator("#toast-message")).toHaveText(WAIT_MESSAGE);
  expect(changes).toEqual([]);

  release();
  for (const tab of [page, other]) await expect(tab.locator("#log-status")).toBeHidden();
  expect(await outbox(page)).toEqual([]);
  const mine = [80.4, 80.5].map(weight => ({ op: "save-weight", date: TODAY, weight }));
  expect(changes).toEqual([...THREE.map(item => item.change), ...mine]);
  expect((await stored(store)).entries.at(-1)).toEqual({ date: TODAY, weight: 80.5, note: null });
  // The second tab reads the log again for what the first sent, and shows the
  // server's copy, without a reload.
  await expect.poll(() => readers.includes(other)).toBe(true);
  for (const { change } of [...THREE, { change: mine[1] }]) {
    await expect.poll(() => numberIn(other.locator('#entry-table tr[data-edit="' + change.date + '"] .entry-weight'))).toBe(change.weight);
  }
  await expectClean([page, other], problems);
});

test("without Web Locks, one tab still sends what's waiting, once each, in order", async ({ page, store, changes, problems }) => {
  await page.addInitScript(() => { delete Navigator.prototype.locks; });
  await page.goto("/health-data-privacy.html");
  await leaveWaiting(page, THREE);
  await page.goto("/");
  expect(await page.evaluate(() => "locks" in navigator)).toBe(false);
  await expect(page.locator("#hero")).toBeVisible();
  await expect.poll(() => outbox(page)).toEqual([]);
  await expect(page.locator("#log-status")).toBeHidden();
  expect(changes).toEqual(THREE.map(item => item.change));
  expect((await stored(store)).entries.slice(-3)).toEqual(THREE.map(({ change }) => ({ date: change.date, weight: change.weight, note: null })));
  await expectClean([page], problems);
});

// The second tab has a change of its own waiting its turn behind the first
// tab's slow send of THREE. Resolves to `release` for that send.
async function waitingItsTurn(page, other, testInfo) {
  await other.goto("/");
  await expect(other.locator("#hero")).toBeVisible();
  const { held, release } = await holdFirstChange(page.context());
  await leaveWaiting(other, THREE);
  await page.goto("/");
  await held;
  await saveToday(other, 80.4, testInfo);
  await expect(other.locator("#toast-message")).toHaveText(WAIT_MESSAGE);
  return release;
}

test("a tab whose session expires while it waits its turn lets go, and the changes are kept and sync in order once signed in again", async ({ page, store, changes, problems, network }, testInfo) => {
  const other = await secondTab(page, problems);
  const release = await waitingItsTurn(page, other, testInfo);
  const mine = { op: "save-weight", date: TODAY, weight: 80.4 };

  // The session expires in the second tab, which keeps what's waiting.
  await other.evaluate(() => window.__fakeClerkEndSession());
  await expect(other.locator("#sign-in")).toBeVisible();
  await expect(other.locator("#kept-notice-text")).toHaveText(keptNotice(4));
  expect((await outbox(page)).map(item => item.change)).toEqual([...THREE.map(item => item.change), mine]);

  // The first tab's send fails, for want of a connection, and it stops, and
  // then its session ends too, as Clerk ends it in every tab.
  await network.offline();
  release();
  await expect(page.locator("#log-status")).toContainText("syncing when you’re back online");
  await page.evaluate(() => window.__fakeClerkEndSession());
  await expect(page.locator("#kept-notice-text")).toHaveText(keptNotice(4));
  expect(changes).toEqual([]);

  // Signed in again, the second tab sends them all, once each, in order.
  await network.online();
  await other.evaluate(() => window.__fakeClerkSignIn());
  await expect(other.locator("#hero")).toBeVisible();
  await expect.poll(() => outbox(other)).toEqual([]);
  expect(changes).toEqual([...THREE.map(item => item.change), mine]);
  expect((await stored(store)).entries.slice(-4)).toEqual([...THREE, { change: mine }].map(({ change }) => ({ date: change.date, weight: change.weight, note: null })));
  await expect(other.locator("#log-status")).toBeHidden();
  // The first tab, still signed out, sees nothing waiting any more.
  await expect(page.locator("#kept-notice")).toBeHidden();
  // The send cut off by going offline is logged by the browser, once.
  const cutOff = "Failed to load resource: net::ERR_INTERNET_DISCONNECTED";
  expect(problems.consoleErrors.filter(text => text === cutOff)).toHaveLength(1);
  problems.consoleErrors = problems.consoleErrors.filter(text => text !== cutOff);
  await expectClean([page, other], problems);
});

test("a tab that signs out with Sign out while it waits its turn lets go, keeps nothing, and syncs on its own once signed in again", async ({ page, store, changes, problems }, testInfo) => {
  const other = await secondTab(page, problems);
  const release = await waitingItsTurn(page, other, testInfo);

  // Sign out in the second tab, which warns and then removes what was waiting.
  await other.goto("/#settings");
  await other.locator("#sign-out").click();
  await expect(other.locator("#sign-out-warning")).toHaveText(signOutWarning(4));
  await other.locator("#confirm-sign-out").click();
  await expect(other.locator("#sign-in")).toBeVisible();
  await expect(other.locator("#kept-notice")).toBeHidden();
  expect(await outbox(page)).toEqual([]);

  // The first tab finishes what it was sending and lets go of the outbox.
  release();
  await expect(page.locator("#log-status")).toBeHidden();
  expect(changes).toEqual([THREE[0].change]);

  // Signed in again, the second tab sends a change itself, straight away.
  await other.evaluate(() => window.__fakeClerkSignIn());
  await expect(other.locator("#hero")).toBeVisible();
  await saveToday(other, 80.6, testInfo);
  await expect.poll(async () => (await stored(store)).entries.at(-1)).toEqual({ date: TODAY, weight: 80.6, note: null });
  await expect(other.locator("#toast-message")).not.toHaveText(WAIT_MESSAGE);
  await expect(other.locator("#log-status")).toBeHidden();
  expect(changes).toEqual([THREE[0].change, { op: "save-weight", date: TODAY, weight: 80.6 }]);
  await expectClean([page, other], problems);
});

test("Sign out in one tab ends the session in another as a sign-out too: nothing is kept there, even a change made after, and no notice shows", async ({ page, changes, problems, network }, testInfo) => {
  const other = await secondTab(page, problems);
  for (const tab of [page, other]) {
    await tab.goto("/#settings");
    await expect(tab.locator("#settings-view")).toBeVisible();
  }
  await page.locator("#sign-out").click();
  await expect(page.locator("#sign-in")).toBeVisible();

  // Before the second tab hears of it, a change is made there, offline, so it waits on the device.
  await network.offline();
  await other.goto("/#overview");
  await saveToday(other, 80.4, testInfo);
  await expect.poll(() => outbox(other)).toHaveLength(1);

  // Clerk tells the second tab nobody is signed in, without the first tab's callback.
  await other.evaluate(() => window.__fakeClerkEndSession());
  await expect(other.locator("#sign-in")).toBeVisible();
  expect(await outbox(other)).toEqual([]);
  for (const tab of [page, other]) {
    await expect(tab.locator("#kept-notice")).toBeHidden();
    await expect(tab.locator("#auth-notice")).toBeHidden();
  }
  expect(changes).toEqual([]);
  await expectClean([page, other], problems);
});

test("a tab that hears the session has ended before the signing-out tab's Sign out has run its course keeps nothing either", async ({ page, changes, problems, network }, testInfo) => {
  const other = await secondTab(page, problems);
  await page.goto("/#settings");
  await expect(page.locator("#settings-view")).toBeVisible();
  await other.goto("/#overview");
  await expect(other.locator("#hero")).toBeVisible();

  // Clerk tells other tabs before it runs Sign out's callback, so the first
  // tab's Sign out waits there while the second tab hears of it.
  await page.evaluate(() => { window.__fakeClerkHoldSignOut = new Promise(resolve => { window.__fakeClerkReleaseSignOut = resolve; }); });
  await page.locator("#sign-out").click();
  await expect.poll(() => page.evaluate(() => window.Clerk.user)).toBeUndefined();

  // A change made meanwhile in the second tab, offline, waits on the device.
  await network.offline();
  await saveToday(other, 80.4, testInfo);
  await expect.poll(() => outbox(other)).toHaveLength(1);
  await other.evaluate(() => window.__fakeClerkEndSession());
  await expect(other.locator("#sign-in")).toBeVisible();
  expect(await outbox(other)).toEqual([]);
  await expect(other.locator("#kept-notice")).toBeHidden();

  await page.evaluate(() => window.__fakeClerkReleaseSignOut());
  await expect(page.locator("#sign-in")).toBeVisible();
  for (const tab of [page, other]) {
    await expect(tab.locator("#kept-notice")).toBeHidden();
    await expect(tab.locator("#auth-notice")).toBeHidden();
  }
  expect(changes).toEqual([]);
  await expectClean([page, other], problems);
});

test("where the browser refuses Web Locks, as it does with storage blocked, one tab still sends what's waiting", async ({ page, store, changes, problems }) => {
  await page.addInitScript(() => {
    LockManager.prototype.request = () => Promise.reject(new DOMException("The request was denied.", "SecurityError"));
  });
  await page.goto("/health-data-privacy.html");
  await leaveWaiting(page, THREE);
  await page.goto("/");
  await expect(page.locator("#hero")).toBeVisible();
  await expect.poll(() => outbox(page)).toEqual([]);
  await expect(page.locator("#log-status")).toBeHidden();
  expect(changes).toEqual(THREE.map(item => item.change));
  expect((await stored(store)).entries.slice(-3)).toEqual(THREE.map(({ change }) => ({ date: change.date, weight: change.weight, note: null })));
  await expectClean([page], problems);
});

// Makes reading localStorage throw, as it does where the browser blocks site
// data, so the outbox lives only in the page (see Outbox in sync.mjs).
const blockStorage = page => page.addInitScript(() => {
  Object.defineProperty(window, "localStorage", { configurable: true, get() { throw new DOMException("The operation is insecure.", "SecurityError"); } });
});

// Whether leaving the page now would make the browser ask first: a
// beforeunload event the page cancels.
const asksBeforeLeaving = page => page.evaluate(() => {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
});

const KEPT_IN_TAB = "Kept in this tab only, because this browser won’t let Baseline save on this device. Keep the tab open. It’ll sync when you’re back online.";

test("with storage blocked, a change saved offline is kept in this tab only, and the tab asks before it closes until the change syncs", async ({ page, store, changes, problems, network }, testInfo) => {
  await blockStorage(page);
  await page.goto("/");
  await expect(page.locator("#hero")).toBeVisible();
  expect(await asksBeforeLeaving(page)).toBe(false);

  await network.offline();
  await saveToday(page, 80.4, testInfo);
  await expect(page.locator("#toast-message")).toHaveText(KEPT_IN_TAB);
  await expect(page.locator("#log-status")).toHaveText("Kept in this tab only · syncing when you’re back online");
  await expect(page.locator("body")).not.toContainText("Saved on this device");
  expect(await asksBeforeLeaving(page)).toBe(true);
  // And the browser's own prompt, as closing the tab shows it.
  const dialog = page.waitForEvent("dialog");
  await page.close({ runBeforeUnload: true });
  expect((await dialog).type()).toBe("beforeunload");
  await (await dialog).dismiss();
  expect(page.isClosed()).toBe(false);
  expect(changes).toEqual([]);

  await network.online();
  await expect(page.locator("#log-status")).toBeHidden();
  expect(changes).toEqual([{ op: "save-weight", date: TODAY, weight: 80.4 }]);
  expect((await stored(store)).entries.at(-1)).toEqual({ date: TODAY, weight: 80.4, note: null });
  expect(await asksBeforeLeaving(page)).toBe(false);
  await expectClean([page], problems);
});

test("with storage working, a change waiting offline is saved on this device, and the tab doesn't ask before it closes", async ({ page, changes, problems, network }, testInfo) => {
  await page.goto("/");
  await expect(page.locator("#hero")).toBeVisible();
  await network.offline();
  await saveToday(page, 80.4, testInfo);
  await expect(page.locator("#toast-message")).toHaveText("Saved on this device. It’ll sync when you’re back online.");
  await expect(page.locator("#log-status")).toHaveText("Saved on this device · syncing when you’re back online");
  expect(await outbox(page)).toEqual([expect.objectContaining({ change: { op: "save-weight", date: TODAY, weight: 80.4 } })]);
  expect(await asksBeforeLeaving(page)).toBe(false);
  expect(changes).toEqual([]);
  await expectClean([page], problems);
});

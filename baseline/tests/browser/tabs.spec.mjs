import { normalizeState } from "../../dist/model.mjs";
import { outboxKeyFor } from "../../dist/account.mjs";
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
// slow reply would. `held` resolves once that change has been sent. Added
// after the fixtures' routes, so it runs first.
async function holdFirstChange(context) {
  let release;
  let arrived;
  const gate = new Promise(resolve => { release = resolve; });
  const held = new Promise(resolve => { arrived = resolve; });
  let first = true;
  await context.route("**/api/log", async route => {
    if (route.request().method() === "POST" && first) {
      first = false;
      arrived();
      await gate;
    }
    return route.fallback();
  });
  return { held, release };
}

// A second tab in the same browser, watched for problems like the first.
async function secondTab(page, problems) {
  const other = await page.context().newPage();
  other.on("pageerror", error => problems.errors.push(error.message));
  other.on("console", message => { if (message.type() === "error") problems.consoleErrors.push(message.text()); });
  return other;
}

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
  const { held, release } = await holdFirstChange(page.context());
  await leaveWaiting(other, THREE);
  await page.goto("/");
  await held;

  // Meanwhile, a weigh-in for today in the second tab.
  const name = testInfo.project.name === "phone" ? "sheet" : "entry";
  if (name === "sheet") await other.locator("#log-bar-button").click();
  await other.locator("#" + name + "-weight").fill("80.4");
  await other.locator("#" + name + "-save").click();
  await expect(other.locator("#toast-message")).toHaveText("Saved on this device. It’ll sync once another Baseline tab has finished syncing.");
  await expect(other.locator("#log-status")).toContainText("Saved on this device");
  expect(changes).toEqual([]);

  release();
  for (const tab of [page, other]) await expect(tab.locator("#log-status")).toBeHidden();
  expect(await outbox(page)).toEqual([]);
  const mine = { op: "save-weight", date: TODAY, weight: 80.4 };
  expect(changes).toEqual([...THREE.map(item => item.change), mine]);
  expect((await stored(store)).entries.at(-1)).toEqual({ date: TODAY, weight: 80.4, note: null });
  // The second tab shows the server's copy, without a reload.
  await expect.poll(() => numberIn(other.locator('#entry-table tr[data-edit="' + TODAY + '"] .entry-weight'))).toBe(80.4);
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

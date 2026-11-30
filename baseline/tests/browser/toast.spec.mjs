import { normalizeState } from "../../dist/model.mjs";
import { NOW, TODAY, USER_ID, expect, seededLog, test, violations } from "./fixtures.mjs";

// How long the toast at the bottom of the page stays (see notify in
// toast.mjs). A confirmation fades after TOAST_DURATION, but not while the
// mouse is over it or focus is in it, and the timer starts again once they
// leave. Undo after a deletion stays UNDO_DURATION. An error stays until it's
// dismissed, Dismiss puts focus back where it was before it went into the
// toast, and a confirmation doesn't push an error out of view.
//
// The page's clock is Playwright's: it's paused just before the change that
// shows the toast, and moved on by hand, so nothing really waits and each
// duration is checked to the millisecond. Elements are found by id, role and
// the `is-open` class, not by copy.

const TOAST_DURATION = 4000;
const UNDO_DURATION = 8000;

const log = seededLog(30);
const entries = normalizeState(log).entries; // As the store keeps them, oldest first.

test.beforeEach(async ({ page, store }) => {
  store.seed(USER_ID, log);
  // Fake timers, running in step with real time until pause() stops them.
  await page.clock.install({ time: NOW });
});

// Stops the page's clock, a second on from now, so the toast's timer starts
// at a known time and runs only as runFor moves it on.
async function pause(page) {
  await page.clock.pauseAt(await page.evaluate(() => Date.now()) + 1000);
}

const toast = page => page.locator("#toast");
const buttons = page => page.locator("#toast-actions").getByRole("button");
const pencil = (page, date) => page.locator('#entry-table button[data-edit="' + date + '"]');

const expectOpen = page => expect(toast(page)).toHaveClass(/\bis-open\b/);
const expectClosed = page => expect(toast(page)).not.toHaveClass(/\bis-open\b/);

// The form that logs today's weight at this width: the entry form, or on a
// phone, the sheet its log bar opens.
async function openLogForm(page, testInfo) {
  const name = testInfo.project.name === "phone" ? "sheet" : "entry";
  if (name === "sheet") {
    await page.locator("#log-bar-button").click();
    await expect(page.locator("#log-sheet")).toBeVisible();
  }
  return { weight: page.locator("#" + name + "-weight"), save: page.locator("#" + name + "-save") };
}

// Saves today's weigh-in from the log form, with the clock paused as Save is
// pressed, and waits for the toast.
async function saveWeighIn(page, testInfo, weight = "80.1") {
  const form = await openLogForm(page, testInfo);
  await form.weight.fill(weight);
  await pause(page);
  await form.save.click();
  await expectOpen(page);
}

// Deletes the weigh-in on `date` from its row's edit dialog, with the clock
// paused as the deletion is confirmed.
async function deleteWeighIn(page, date) {
  await pencil(page, date).click();
  await expect(page.locator("#edit-dialog")).toBeVisible();
  await page.locator("#delete-entry").click();
  await pause(page);
  await page.locator("#confirm-delete").click();
  await expect(page.locator("#edit-dialog")).toBeHidden();
}

// The server fails every request to save a weigh-in, as an outage would.
const failSaves = page => page.route("**/api/log", route => {
  const request = route.request();
  if (request.method() === "POST" && JSON.parse(request.postData()).op === "save-weight") return route.fulfill({ status: 500, body: "" });
  return route.fallback();
});

// No CSP violations, CSP reports or page errors. A failed save logs why, so
// console errors are checked only where nothing fails.
async function expectClean(page, problems, { failed = false } = {}) {
  expect(await violations(page)).toEqual([]);
  expect(problems.reports).toEqual([]);
  expect(problems.errors).toEqual([]);
  if (!failed) expect(problems.consoleErrors).toEqual([]);
}

test("a confirmation closes after TOAST_DURATION, and not before", async ({ page, problems }, testInfo) => {
  await page.goto("/");
  await expect(page.locator("#hero")).toBeVisible();
  await saveWeighIn(page, testInfo);
  await expect(buttons(page)).toHaveCount(0);

  await page.clock.runFor(TOAST_DURATION - 1);
  await expectOpen(page);
  await page.clock.runFor(1);
  await expectClosed(page);
  await expectClean(page, problems);
});

test("a confirmation stays while the mouse is over it, and closes TOAST_DURATION after it leaves", async ({ page, problems }, testInfo) => {
  await page.goto("/");
  await expect(page.locator("#hero")).toBeVisible();
  await saveWeighIn(page, testInfo);

  await toast(page).hover();
  await page.clock.runFor(TOAST_DURATION * 5);
  await expectOpen(page);

  await page.mouse.move(0, 0);
  await page.clock.runFor(TOAST_DURATION - 1);
  await expectOpen(page);
  await page.clock.runFor(1);
  await expectClosed(page);
  await expectClean(page, problems);
});

test("a message stays while focus is in it, and its timer starts again once focus leaves", async ({ page, problems }) => {
  const deleted = entries.at(-2);
  await page.goto("/#weight-log");
  await expect(page.locator("#entries")).toBeVisible();
  await deleteWeighIn(page, deleted.date);
  await expectOpen(page);
  await expect(buttons(page)).toHaveCount(1);

  await buttons(page).focus();
  await page.clock.runFor(UNDO_DURATION * 3);
  await expectOpen(page);

  // Focus leaves for the next older row's pencil.
  const elsewhere = pencil(page, entries.at(-3).date);
  await elsewhere.focus();
  await page.clock.runFor(UNDO_DURATION - 1);
  await expectOpen(page);
  await page.clock.runFor(1);
  await expectClosed(page);
  await expect(elsewhere).toBeFocused();
  await expectClean(page, problems);
});

test("Undo after deleting a weigh-in stays UNDO_DURATION", async ({ page, problems }) => {
  const deleted = entries.at(-2);
  await page.goto("/#weight-log");
  await expect(page.locator("#entries")).toBeVisible();
  await deleteWeighIn(page, deleted.date);
  await expectOpen(page);
  await expect(buttons(page)).toHaveCount(1);

  await page.clock.runFor(UNDO_DURATION - 1);
  await expectOpen(page);
  await expect(buttons(page)).toHaveCount(1);
  await page.clock.runFor(1);
  await expectClosed(page);
  await expect(buttons(page)).toHaveCount(0);
  await expectClean(page, problems);
});

test("an error stays until Dismiss, which puts focus back where it was", async ({ page, problems }, testInfo) => {
  await failSaves(page);
  await page.goto("/");
  await expect(page.locator("#hero")).toBeVisible();
  await saveWeighIn(page, testInfo);
  // Try again, then Dismiss.
  await expect(buttons(page)).toHaveCount(2);

  await page.clock.runFor(TOAST_DURATION * 30);
  await expectOpen(page);
  await expect(buttons(page)).toHaveCount(2);

  // Focus goes from a row's pencil into the toast, and Dismiss sends it back.
  const before = pencil(page, entries.at(-3).date);
  await before.focus();
  await buttons(page).last().focus();
  await page.keyboard.press("Enter");
  await expectClosed(page);
  await expect(buttons(page)).toHaveCount(0);
  await expect(before).toBeFocused();
  await expectClean(page, problems, { failed: true });
});

test("a confirmation doesn't replace an error that's still showing", async ({ page, store, problems }, testInfo) => {
  await failSaves(page);
  await page.goto("/");
  await expect(page.locator("#hero")).toBeVisible();
  await saveWeighIn(page, testInfo);
  await expect(buttons(page)).toHaveCount(2);
  const message = await page.locator("#toast-message").textContent();

  // The server is back, and another weigh-in is deleted, which would say so.
  await page.unroute("**/api/log");
  const deleted = entries.at(-2);
  await deleteWeighIn(page, deleted.date);
  await expect.poll(async () => (await store.run(USER_ID)).log.entries.some(entry => entry.date === deleted.date)).toBe(false);
  await expect(pencil(page, deleted.date)).toHaveCount(0);

  await page.clock.runFor(UNDO_DURATION * 3);
  await expectOpen(page);
  await expect(buttons(page)).toHaveCount(2);
  await expect(page.locator("#toast-message")).toHaveText(message);
  expect((await store.run(USER_ID)).log.entries.some(entry => entry.date === TODAY)).toBe(false);
  await expectClean(page, problems, { failed: true });
});

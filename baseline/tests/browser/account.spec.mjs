import { DELETE_WORD } from "../../../server/ops.mjs";
import { normalizeState } from "../../dist/model.mjs";
import { LAST_USER_KEY, LEGACY_STORAGE_KEY, OUTBOX_PREFIX, SIGN_OUT_KEY, discardWarning, keptNotice, logCacheKeyFor, lostInPageNotice, outboxKeyFor, storageKeyFor } from "../../dist/account.mjs";
import { TODAY, USER_ID, expect, outbox, seededLog, test, violations } from "./fixtures.mjs";

// Deleting the account: the button shows only with Clerk's setting that lets
// users delete themselves, the rows go first with delete-account, then the
// Clerk user, and if Clerk fails after the rows have gone, Try again deletes
// only the Clerk user (see deleteAccount in app.mjs). Elements are found by
// id, role and op, not by copy. The fake Clerk's flags are in fake-clerk.js.

// What the fake Clerk's user.delete() throws when told to fail, and so what
// the app logs with console.error when it does.
const CLERK_FAILURE = "Error: Fake Clerk couldn't delete the user.";

const log = seededLog(30);
// The same log before it has agreed to the health data policy.
const { consent: _agreed, ...unagreed } = log;
// The log as the store keeps it.
const normalizedEntries = normalizeState(log).entries;

const ops = (changes, op) => changes.filter(change => change.op === op);

// The device's keys that can hold a log or changes to it.
const deviceKeys = [logCacheKeyFor(USER_ID), outboxKeyFor(USER_ID), LEGACY_STORAGE_KEY, storageKeyFor(USER_ID)];
const deviceValues = page => page.evaluate(keys => keys.map(key => localStorage.getItem(key)), deviceKeys);

// Gives this device what it can hold of a log, besides the copy the page
// keeps: a change waiting in the outbox, as another tab leaves it, and logs
// from before accounts. As in data.spec.mjs.
async function fillDevice(page) {
  await expect.poll(() => page.evaluate(key => JSON.parse(localStorage.getItem(key))?.log.entries.length ?? 0, logCacheKeyFor(USER_ID))).toBe(log.entries.length);
  await page.evaluate(([outboxKey, userId, legacy, own]) => {
    localStorage.setItem(outboxKey, JSON.stringify({ userId, changes: [{ id: "waiting", change: { op: "save-weight", date: "2026-12-13", weight: 79.9 } }] }));
    localStorage.setItem(legacy, JSON.stringify({ entries: [{ date: "2026-01-01", weight: 90 }] }));
    localStorage.setItem(own, JSON.stringify({ entries: [{ date: "2026-01-02", weight: 90 }] }));
  }, [outboxKeyFor(USER_ID), USER_ID, LEGACY_STORAGE_KEY, storageKeyFor(USER_ID)]);
  expect(await outbox(page)).toHaveLength(1);
}

// The delete dialog sends nothing until the word is typed, then deletes.
async function confirmDeletion(page, changes) {
  await expect(page.locator("#erase-dialog")).toBeVisible();
  await expect(page.locator("#erase-submit")).toBeDisabled();
  await page.locator("#erase-word").fill(DELETE_WORD.slice(0, -1));
  await expect(page.locator("#erase-submit")).toBeDisabled();
  await page.locator("#erase-word").fill("x" + DELETE_WORD);
  await expect(page.locator("#erase-submit")).toBeDisabled();
  expect(ops(changes, "delete-account")).toEqual([]);
  await page.locator("#erase-word").fill(DELETE_WORD);
  await expect(page.locator("#erase-submit")).toBeEnabled();
  await page.locator("#erase-submit").click();
}

const clerkDeletes = page => page.evaluate(() => window.__fakeClerkDeleted ?? 0);

// The rows went once, then the Clerk user: the page is signed out, with the
// deletion notice over sign-in, and this device holds nothing of the log, also
// after a reload.
async function expectDeleted(page, store, changes, clerkCalls) {
  await expect(page.locator("#sign-in")).toBeVisible();
  await expect(page.locator("#auth-notice")).toBeVisible();
  await expect(page.locator("#auth-notice")).not.toBeEmpty();
  await expect(page.locator("#main")).toBeHidden();
  await expect(page.locator("#erase-dialog")).toBeHidden();
  expect(ops(changes, "delete-account")).toEqual([{ op: "delete-account", confirm: DELETE_WORD }]);
  expect(store.holds(USER_ID)).toBe(false);
  expect(await clerkDeletes(page)).toBe(clerkCalls);
  expect(await deviceValues(page)).toEqual([null, null, null, null]);

  await page.reload();
  await expect(page.locator("#sign-in")).toBeVisible();
  await expect(page.locator("#main")).toBeHidden();
  expect(await deviceValues(page)).toEqual([null, null, null, null]);
  expect(ops(changes, "delete-account")).toHaveLength(1);
  expect(store.holds(USER_ID)).toBe(false);
}

// No CSP violations, CSP reports or page errors, and no console errors but
// the ones `expected` lists, by their first line.
async function expectClean(page, problems, expected = []) {
  expect(await violations(page)).toEqual([]);
  expect(problems.reports).toEqual([]);
  expect(problems.errors).toEqual([]);
  expect(problems.consoleErrors.map(text => text.split("\n")[0])).toEqual(expected);
}

test("without Clerk's setting, neither Delete my account shows", async ({ page, store, problems }) => {
  // The consent step's, for an account that hasn't agreed.
  store.seed(USER_ID, unagreed);
  await page.goto("/");
  await expect(page.locator("#consent")).toBeVisible();
  await expect(page.locator("#consent-delete-data")).toBeVisible();
  await expect(page.locator("#consent-delete-account")).toBeHidden();

  // Your data's, once it has.
  await page.locator("#consent-agree").check();
  await page.locator("#consent-continue").click();
  await expect(page.locator("#hero")).toBeVisible();
  await page.goto("/#your-data");
  await expect(page.locator("#data-view")).toBeVisible();
  await expect(page.locator("#delete-data")).toBeVisible();
  await expect(page.locator("#delete-account")).toBeHidden();
  await expectClean(page, problems);
});

test.describe("with Clerk's setting", () => {
  test.beforeEach(async ({ page }) => page.addInitScript(() => { window.__fakeClerkDeleteSelf = true; }));

  test("Delete my account needs the word typed, deletes the rows, then the Clerk user, and forgets the device", async ({ page, store, changes, problems }) => {
    store.seed(USER_ID, log);
    await page.goto("/#your-data");
    await expect(page.locator("#data-view")).toBeVisible();
    await fillDevice(page);

    await page.locator("#delete-account").click();
    await confirmDeletion(page, changes);
    await expectDeleted(page, store, changes, 1);
    await expectClean(page, problems);
  });

  test("when Clerk fails once, the rows are gone, and Try again deletes only the Clerk user", async ({ page, store, changes, problems }) => {
    await page.addInitScript(() => { window.__fakeClerkDeleteFailures = 1; });
    store.seed(USER_ID, log);
    await page.goto("/#your-data");
    await expect(page.locator("#data-view")).toBeVisible();
    await fillDevice(page);

    await page.locator("#delete-account").click();
    await confirmDeletion(page, changes);

    // The rows went, and the dialog stays open with an error, ready to try again.
    await expect(page.locator("#erase-status")).toBeVisible();
    await expect(page.locator("#erase-status")).not.toBeEmpty();
    await expect(page.locator("#erase-dialog")).toBeVisible();
    await expect(page.locator("#erase-submit")).toBeEnabled();
    expect(ops(changes, "delete-account")).toEqual([{ op: "delete-account", confirm: DELETE_WORD }]);
    expect(store.holds(USER_ID)).toBe(false);
    expect(await clerkDeletes(page)).toBe(1);
    expect(problems.consoleErrors.map(text => text.split("\n")[0])).toEqual([CLERK_FAILURE]);

    // Try again calls Clerk again, and sends no second delete-account.
    await page.locator("#erase-submit").click();
    await expectDeleted(page, store, changes, 2);
    await expectClean(page, problems, [CLERK_FAILURE]);
  });

  test("the consent step's Delete my account deletes the account the same way", async ({ page, store, changes, problems }) => {
    store.seed(USER_ID, unagreed);
    await page.goto("/");
    await expect(page.locator("#consent")).toBeVisible();
    await expect(page.locator("#consent-delete-account")).toBeVisible();

    await page.locator("#consent-delete-account").click();
    await confirmDeletion(page, changes);
    await expectDeleted(page, store, changes, 1);
    await expectClean(page, problems);
  });
});

// The avatar's menu at the top right: Clerk's own Sign out is hidden, and the
// menu's Sign out is the app's, which asks first as Settings' does (see
// userButtonOptions in app.mjs). The fake Clerk builds the menu from the
// options the app mounts it with, and its own Sign out ends the session
// without asking, as Clerk's does.
test.describe("the avatar menu", () => {
  const trigger = page => page.locator("#user-button .cl-userButtonTrigger");
  const menu = page => page.locator("#user-button .cl-userButtonPopoverCard");
  // The items the menu shows, in order: Manage account, then Sign out.
  const items = page => menu(page).getByRole("button");
  const clerkSignOut = page => page.locator("#user-button .cl-userButtonPopoverActionButton__signOut");
  const profileOpens = page => page.evaluate(() => window.__fakeClerkProfileOpened ?? 0);
  const signedInAs = page => page.evaluate(() => window.Clerk.user?.id ?? null);

  // Three changes waiting to sync, as another tab or a time offline leaves them.
  const WAITING = ["2026-12-11", "2026-12-12", "2026-12-13"].map((date, index) => ({ id: "waiting-" + index, change: { op: "save-weight", date, weight: 79.9 } }));

  async function openOverview(page) {
    await page.goto("/#overview");
    await expect(page.locator("#overview-view")).toBeVisible();
    await expect.poll(() => page.evaluate(key => JSON.parse(localStorage.getItem(key))?.log.entries.length ?? 0, logCacheKeyFor(USER_ID))).toBe(log.entries.length);
  }

  async function leaveWaiting(page) {
    await page.evaluate(([key, userId, changes]) => localStorage.setItem(key, JSON.stringify({ userId, changes })), [outboxKeyFor(USER_ID), USER_ID, WAITING]);
  }

  async function openMenu(page) {
    await trigger(page).click();
    await expect(menu(page)).toBeVisible();
    await expect(trigger(page)).toHaveAttribute("aria-expanded", "true");
  }

  test.beforeEach(async ({ store }) => store.seed(USER_ID, log));

  test("has one Sign out, the app's, and Manage account still opens Clerk's profile", async ({ page, problems }) => {
    await openOverview(page);
    await openMenu(page);
    await expect(items(page)).toHaveCount(2);
    await expect(clerkSignOut(page)).toBeHidden();
    await items(page).first().click();
    await expect(menu(page)).toBeHidden();
    expect(await profileOpens(page)).toBe(1);
    await expectClean(page, problems);
  });

  test("in Clerk's multi-session mode, Sign out of all accounts is hidden too", async ({ page, problems }) => {
    await page.addInitScript(() => { window.__fakeClerkMultiSession = true; });
    await openOverview(page);
    await openMenu(page);
    await expect(page.locator("#user-button .cl-userButtonPopoverActionButton__signOutAll")).toHaveCount(1);
    await expect(page.locator("#user-button .cl-userButtonPopoverActionButton__signOutAll")).toBeHidden();
    await expect(clerkSignOut(page)).toBeHidden();
    await expect(items(page)).toHaveCount(2);
    await expectClean(page, problems);
  });

  test("with changes waiting, asks first with the same warning as Settings' Sign out, and Cancel keeps everything", async ({ page, problems }) => {
    await openOverview(page);
    await leaveWaiting(page);
    // Settings' Sign out, for its warning.
    await page.goto("/#settings");
    await page.locator("#sign-out").click();
    await expect(page.locator("#sign-out-dialog")).toBeVisible();
    const warning = await page.locator("#sign-out-warning").textContent();
    expect(warning).toMatch(/\b3\b/);
    await page.locator("#sign-out-dialog .button.secondary").click();
    await expect(page.locator("#sign-out-dialog")).toBeHidden();

    await page.goto("/#overview");
    await openMenu(page);
    await items(page).last().click();
    await expect(menu(page)).toBeHidden();
    await expect(page.locator("#sign-out-dialog")).toBeVisible();
    await expect(page.locator("#sign-out-warning")).toHaveText(warning);
    await expect(page.locator("#sign-out-dialog .button.secondary")).toBeFocused();
    await page.locator("#sign-out-dialog .button.secondary").click();
    await expect(page.locator("#sign-out-dialog")).toBeHidden();
    // The menu closed behind the dialog, so focus goes back to the avatar.
    await expect(trigger(page)).toBeFocused();
    await expect(page.locator("#main")).toBeVisible();
    expect(await signedInAs(page)).toBe(USER_ID);
    expect(await outbox(page)).toEqual(WAITING);
    expect(await page.evaluate(key => localStorage.getItem(key), logCacheKeyFor(USER_ID))).not.toBeNull();

    // Confirming signs out, and the device keeps nothing.
    await openMenu(page);
    await items(page).last().click();
    await page.locator("#confirm-sign-out").click();
    await expect(page.locator("#sign-in")).toBeVisible();
    await expect(page.locator("#kept-notice")).toBeHidden();
    expect(await signedInAs(page)).toBeNull();
    expect(await deviceValues(page)).toEqual([null, null, null, null]);
    await expectClean(page, problems);
  });

  test("offline, says it needs a connection, as Settings' Sign out does, and signs nothing out", async ({ page, network, problems }) => {
    await openOverview(page);
    await leaveWaiting(page);
    await network.offline();
    await page.goto("/#settings");
    await page.locator("#sign-out").click();
    await expect(page.locator("#toast-message")).not.toBeEmpty();
    const notice = await page.locator("#toast-message").textContent();
    await page.evaluate(() => document.getElementById("toast-message").replaceChildren());

    await page.goto("/#overview");
    await openMenu(page);
    await items(page).last().click();
    await expect(page.locator("#toast-message")).toHaveText(notice);
    await expect(page.locator("#sign-out-dialog")).toBeHidden();
    await expect(page.locator("#main")).toBeVisible();
    expect(await signedInAs(page)).toBe(USER_ID);
    expect(await outbox(page)).toEqual(WAITING);
    await expectClean(page, problems);
  });

  test("with nothing waiting, signs out at once and removes the device's copy", async ({ page, problems }) => {
    await openOverview(page);
    expect(await outbox(page)).toEqual([]);
    await openMenu(page);
    await items(page).last().click();
    await expect(page.locator("#sign-in")).toBeVisible();
    await expect(page.locator("#sign-out-dialog")).toBeHidden();
    expect(await signedInAs(page)).toBeNull();
    expect(await deviceValues(page)).toEqual([null, null, null, null]);
    await expectClean(page, problems);
  });

  test("works from the keyboard: Enter opens it, Tab reaches Sign out, and Escape gives focus back to the avatar", async ({ page }) => {
    await openOverview(page);
    await leaveWaiting(page);
    await trigger(page).focus();
    await page.keyboard.press("Enter");
    await expect(menu(page)).toBeVisible();
    await expect(items(page).first()).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(items(page).last()).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator("#sign-out-dialog")).toBeVisible();
    await expect(page.locator("#sign-out-dialog .button.secondary")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.locator("#sign-out-dialog")).toBeHidden();
    await expect(trigger(page)).toBeFocused();
    expect(await outbox(page)).toEqual(WAITING);

    // Escape closes the menu itself, and focus goes back to the avatar too.
    await page.keyboard.press("Enter");
    await expect(menu(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu(page)).toBeHidden();
    await expect(trigger(page)).toBeFocused();
  });
});

// A session that ends without Baseline's own Sign out, as one that expires
// does, or one ended from Clerk's account page: the copy of the log goes, and
// the account's changes waiting to sync stay for its next sign-in, with only
// their count on the sign-in page (see showSignedOut in app.mjs).
test.describe("a session that ends without Baseline's Sign out", () => {
  // Changes waiting to sync, with weights, dates and a note that appear
  // nowhere in the seeded log, so the page can be searched for them.
  const KEPT = [
    { id: "kept-0", change: { op: "save-weight", date: "2026-12-11", weight: 77.71 } },
    { id: "kept-1", change: { op: "save-weight", date: "2026-12-12", weight: 77.72, note: "Zanzibar layover" } },
    { id: "kept-2", change: { op: "save-weight", date: TODAY, weight: 77.73 } }
  ];
  const keptRaw = items => JSON.stringify({ userId: USER_ID, changes: items });
  const rawOutbox = (page, userId = USER_ID) => page.evaluate(key => localStorage.getItem(key), outboxKeyFor(userId));
  const leaveKept = (page, items = KEPT, userId = USER_ID) => page.evaluate(([key, value]) => localStorage.setItem(key, value), [outboxKeyFor(userId), JSON.stringify({ userId, changes: items })]);
  const endSession = page => page.evaluate(() => window.__fakeClerkEndSession());
  const signIn = page => page.evaluate(() => window.__fakeClerkSignIn());
  const startSignedOut = page => page.addInitScript(() => { window.__fakeClerkSignedOut = true; });

  // Nothing from the log or the kept changes shows on the page: no weight,
  // date or note, and not whose they are. (The hidden views still hold what
  // they last showed until the page reloads, as after any sign-out.)
  async function expectNoLogInPage(page) {
    const shown = await page.evaluate(() => document.body.innerText);
    for (const text of ["77.7", "Zanzibar", "2026", "Dec 1", "80.", "81.", "kg", USER_ID, "smoke@"]) expect(shown, text).not.toContain(text);
  }

  async function openOverview(page) {
    await page.goto("/#overview");
    await expect(page.locator("#overview-view")).toBeVisible();
    await expect.poll(() => page.evaluate(key => localStorage.getItem(key) !== null, logCacheKeyFor(USER_ID))).toBe(true);
  }

  test.beforeEach(async ({ store }) => store.seed(USER_ID, log));

  test("keeps the changes waiting, shows only their count, and the same account's sign-in sends them in order", async ({ page, store, changes, problems }) => {
    await openOverview(page);
    await leaveKept(page);
    await endSession(page);

    await expect(page.locator("#sign-in")).toBeVisible();
    await expect(page.locator("#kept-notice")).toBeVisible();
    await expect(page.locator("#kept-notice-text")).toHaveText(keptNotice(3));
    await expect(page.locator("#auth-notice")).toBeHidden();
    expect(await page.evaluate(keys => keys.map(key => localStorage.getItem(key)), [logCacheKeyFor(USER_ID), LAST_USER_KEY])).toEqual([null, null]);
    expect(await rawOutbox(page)).toBe(keptRaw(KEPT));
    await expectNoLogInPage(page);
    expect(changes).toEqual([]);

    await signIn(page);
    await expect(page.locator("#hero")).toBeVisible();
    await expect.poll(() => outbox(page)).toEqual([]);
    expect(changes).toEqual(KEPT.map(item => item.change));
    const entries = (await store.run(USER_ID)).log.entries;
    for (const { change } of KEPT) expect(entries.find(entry => entry.date === change.date)).toEqual({ date: change.date, weight: change.weight, note: change.note ?? null });
    await expect(page.locator("#kept-notice")).toBeHidden();
    await expect(page.locator("#log-status")).toBeHidden();
    await expectClean(page, problems);
  });

  test("offline, a page that starts with its cached log and changes waiting, when nobody is signed in any more, keeps the changes and says so", async ({ page, store, changes, problems, network }) => {
    await openOverview(page);
    await network.offline();
    await leaveKept(page);
    // The session expired meanwhile: Clerk reports nobody signed in.
    await startSignedOut(page);
    await page.reload();

    await expect(page.locator("#sign-in")).toBeVisible();
    await expect(page.locator("#kept-notice-text")).toHaveText(keptNotice(3));
    expect(await page.evaluate(keys => keys.map(key => localStorage.getItem(key)), [logCacheKeyFor(USER_ID), LAST_USER_KEY])).toEqual([null, null]);
    expect(await rawOutbox(page)).toBe(keptRaw(KEPT));
    await expectNoLogInPage(page);

    // Back online and signed in again, with no copy of the log on the device,
    // the log loads and then the changes go, in order.
    await network.online();
    await signIn(page);
    await expect(page.locator("#hero")).toBeVisible();
    await expect.poll(() => outbox(page)).toEqual([]);
    expect(changes).toEqual(KEPT.map(item => item.change));
    expect((await store.run(USER_ID)).log.entries.at(-1)).toEqual({ date: TODAY, weight: 77.73, note: null });
    await expect(page.locator("#kept-notice")).toBeHidden();
    await expectClean(page, problems);
  });

  test("a different account's sign-in removes the earlier account's changes before its log loads, and none of them is sent", async ({ page, store, changes, problems }) => {
    const EARLIER = "user_earlier";
    await startSignedOut(page);
    await page.goto("/health-data-privacy.html");
    await leaveKept(page, KEPT, EARLIER);
    await page.goto("/");
    await expect(page.locator("#kept-notice-text")).toHaveText(keptNotice(3));

    // The log's read waits until the earlier changes are checked for.
    let open;
    const gate = new Promise(resolve => { open = resolve; });
    let atRead = "unread";
    await page.route("**/api/log", async route => {
      if (route.request().method() === "GET" && atRead === "unread") {
        atRead = await page.evaluate(key => localStorage.getItem(key), outboxKeyFor(EARLIER));
        await gate;
      }
      return route.fallback();
    });
    await signIn(page);
    await expect.poll(() => atRead).not.toBe("unread");
    expect(atRead).toBeNull();
    open();
    await expect(page.locator("#hero")).toBeVisible();
    expect(await rawOutbox(page, EARLIER)).toBeNull();
    expect(await outbox(page)).toEqual([]);
    expect(changes).toEqual([]);
    expect(store.holds(EARLIER)).toBe(false);
    expect((await store.run(USER_ID)).log.entries).toEqual(normalizedEntries);
    await expect(page.locator("#kept-notice")).toBeHidden();
    await expectClean(page, problems);
  });

  test("Discard them asks first with Cancel focused, Cancel keeps the changes, and confirming removes them for good", async ({ page, changes, problems }) => {
    await startSignedOut(page);
    await page.goto("/health-data-privacy.html");
    await leaveKept(page);
    await leaveKept(page, KEPT.slice(0, 1), "user_other");
    await page.goto("/");
    await expect(page.locator("#kept-notice-text")).toHaveText(keptNotice(4));

    await page.locator("#kept-discard").click();
    await expect(page.locator("#discard-dialog")).toBeVisible();
    await expect(page.locator("#discard-warning")).toHaveText(discardWarning(4));
    await expect(page.locator("#discard-dialog .button.secondary")).toBeFocused();
    await page.locator("#discard-dialog .button.secondary").click();
    await expect(page.locator("#discard-dialog")).toBeHidden();
    await expect(page.locator("#kept-discard")).toBeFocused();
    expect(await rawOutbox(page)).toBe(keptRaw(KEPT));
    await expect(page.locator("#kept-notice")).toBeVisible();

    // Escape cancels too.
    await page.locator("#kept-discard").click();
    await expect(page.locator("#discard-dialog")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator("#discard-dialog")).toBeHidden();
    expect(await rawOutbox(page)).toBe(keptRaw(KEPT));

    await page.locator("#kept-discard").click();
    await page.locator("#confirm-discard").click();
    await expect(page.locator("#discard-dialog")).toBeHidden();
    await expect(page.locator("#kept-notice")).toBeHidden();
    expect(await rawOutbox(page)).toBeNull();
    expect(await rawOutbox(page, "user_other")).toBeNull();
    await page.reload();
    await expect(page.locator("#sign-in")).toBeVisible();
    await expect(page.locator("#kept-notice")).toBeHidden();
    expect(changes).toEqual([]);
    await expectClean(page, problems);
  });

  test("the notice follows another tab that sends or discards the changes", async ({ page, problems }) => {
    await startSignedOut(page);
    await page.goto("/health-data-privacy.html");
    await leaveKept(page);
    await page.goto("/");
    await expect(page.locator("#kept-notice-text")).toHaveText(keptNotice(3));
    const other = await page.context().newPage();
    await other.goto("/health-data-privacy.html");
    await leaveKept(other, KEPT.slice(1));
    await expect(page.locator("#kept-notice-text")).toHaveText(keptNotice(2));
    await other.evaluate(key => localStorage.removeItem(key), outboxKeyFor(USER_ID));
    await expect(page.locator("#kept-notice")).toBeHidden();
    await other.close();
    await expectClean(page, problems);
  });

  test("Settings' Sign out, with changes waiting, still removes everything and shows no notice", async ({ page, problems }) => {
    await openOverview(page);
    await leaveKept(page);
    await page.goto("/#settings");
    await page.locator("#sign-out").click();
    await expect(page.locator("#sign-out-dialog")).toBeVisible();
    await page.locator("#confirm-sign-out").click();
    await expect(page.locator("#sign-in")).toBeVisible();
    await expect(page.locator("#kept-notice")).toBeHidden();
    await expect(page.locator("#auth-notice")).toBeHidden();
    expect(await deviceValues(page)).toEqual([null, null, null, null]);
    expect(await page.evaluate(key => localStorage.getItem(key), LAST_USER_KEY)).toBeNull();
    // Other tabs learn it was a Sign out from a mark with the user and the time only.
    expect(Object.keys(JSON.parse(await page.evaluate(key => localStorage.getItem(key), SIGN_OUT_KEY))).sort()).toEqual(["at", "userId"]);
    await expectClean(page, problems);
  });

  // Saves today's weigh-in from the entry form, or on a phone, the log sheet.
  async function saveToday(page, weight, testInfo) {
    const name = testInfo.project.name === "phone" ? "sheet" : "entry";
    if (name === "sheet" && !await page.locator("#log-sheet").isVisible()) await page.locator("#log-bar-button").click();
    await page.locator("#" + name + "-weight").fill(String(weight));
    await page.locator("#" + name + "-save").click();
  }

  // Offline, a weigh-in is saved on this device, then writes to the outbox
  // fail, as when storage is full, so the next one is kept only in the page,
  // while storage still lists the first. `full(page, false)` lets writes
  // through again.
  const full = (page, on) => page.evaluate(([prefix, on]) => {
    if (!window.__setItem) {
      window.__setItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (window.__outboxFull && String(key).startsWith(prefix)) throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
        return window.__setItem.call(this, key, value);
      };
    }
    window.__outboxFull = on;
  }, [OUTBOX_PREFIX, on]);

  async function oneStoredOneInPage(page, network, testInfo) {
    await openOverview(page);
    await network.offline();
    await saveToday(page, 77.7, testInfo);
    await expect.poll(() => outbox(page)).toHaveLength(1);
    await full(page, true);
    await saveToday(page, 77.6, testInfo);
    await expect(page.locator("#toast-message")).toContainText("Kept in this tab only");
    const stored = await outbox(page);
    expect(stored.map(item => item.change.weight)).toEqual([77.7]);
    return stored;
  }

  // Offline, the app logs each change it couldn't send yet, and nothing else.
  const offlineClean = (page, problems) => {
    problems.consoleErrors = problems.consoleErrors.filter(text => !/^Unreachable:/.test(text));
    return expectClean(page, problems);
  };

  test("once writes to the outbox fail, a session that ends keeps what storage holds and says how many changes only the tab held", async ({ page, network, changes, problems }, testInfo) => {
    const stored = await oneStoredOneInPage(page, network, testInfo);
    await endSession(page);
    await expect(page.locator("#sign-in")).toBeVisible();
    await expect(page.locator("#auth-notice")).toHaveText(lostInPageNotice(1));
    await expect(page.locator("#kept-notice-text")).toHaveText(keptNotice(1));
    expect(await outbox(page)).toEqual(stored);
    expect(changes).toEqual([]);
    await offlineClean(page, problems);
  });

  test("once writes to the outbox fail, a session that ends drops from storage what the tab has synced since, and keeps what another tab added", async ({ page, network, changes, problems }, testInfo) => {
    await oneStoredOneInPage(page, network, testInfo);
    // Back online, the tab sends both from the page, and storage's copy of
    // the first is out of date.
    await network.online();
    await expect.poll(() => changes.length).toBe(2);
    await expect(page.locator("#log-status")).toBeHidden();
    expect(changes.map(change => change.weight)).toEqual([77.7, 77.6]);
    // Storage works again, and another tab adds a change of its own.
    await full(page, false);
    const other = await page.context().newPage();
    await other.goto("/health-data-privacy.html");
    const added = { id: "added", change: { op: "save-weight", date: "2026-12-12", weight: 77.5 } };
    await other.evaluate(([key, item]) => {
      const record = JSON.parse(localStorage.getItem(key));
      record.changes.push(item);
      localStorage.setItem(key, JSON.stringify(record));
    }, [outboxKeyFor(USER_ID), added]);

    await endSession(page);
    await expect(page.locator("#sign-in")).toBeVisible();
    await expect(page.locator("#kept-notice-text")).toHaveText(keptNotice(1));
    await expect(page.locator("#auth-notice")).toBeHidden();
    expect(await outbox(page)).toEqual([added]);
    await other.close();
    await offlineClean(page, problems);
  });

  // Where the browser blocks storage, changes wait only in the page (see
  // Outbox in sync.mjs). Each POST here waits until the test ends, so the
  // change stays waiting.
  test.describe("with storage blocked", () => {
    test.beforeEach(async ({ page }) => {
      await page.addInitScript(() => {
        Object.defineProperty(window, "localStorage", { configurable: true, get() { throw new DOMException("The operation is insecure.", "SecurityError"); } });
      });
    });

    async function waitingInPage(page, testInfo) {
      let posted;
      const post = new Promise(resolve => { posted = resolve; });
      await page.route("**/api/log", route => {
        if (route.request().method() !== "POST") return route.fallback();
        posted();
        return new Promise(() => {});
      });
      await page.goto("/#overview");
      await expect(page.locator("#hero")).toBeVisible();
      const name = testInfo.project.name === "phone" ? "sheet" : "entry";
      if (name === "sheet") await page.locator("#log-bar-button").click();
      await page.locator("#" + name + "-weight").fill("77.7");
      await page.locator("#" + name + "-save").click();
      await post;
    }

    test("a session that ends says once how many changes kept only in the tab couldn't be kept", async ({ page, problems }, testInfo) => {
      await waitingInPage(page, testInfo);
      await endSession(page);
      await expect(page.locator("#sign-in")).toBeVisible();
      await expect(page.locator("#auth-notice")).toHaveText(lostInPageNotice(1));
      await expect(page.locator("#kept-notice")).toBeHidden();
      await expectNoLogInPage(page);
      // Once: signing in and out again doesn't repeat it.
      await signIn(page);
      await expect(page.locator("#hero")).toBeVisible();
      await endSession(page);
      await expect(page.locator("#sign-in")).toBeVisible();
      await expect(page.locator("#auth-notice")).toBeHidden();
      await expectClean(page, problems);
    });

    test("Settings' Sign out, which warned about them, says nothing more", async ({ page, problems }, testInfo) => {
      await waitingInPage(page, testInfo);
      await page.goto("/#settings");
      await page.locator("#sign-out").click();
      await expect(page.locator("#sign-out-dialog")).toBeVisible();
      await page.locator("#confirm-sign-out").click();
      await expect(page.locator("#sign-in")).toBeVisible();
      await expect(page.locator("#auth-notice")).toBeHidden();
      await expect(page.locator("#kept-notice")).toBeHidden();
      await expectClean(page, problems);
    });
  });
});

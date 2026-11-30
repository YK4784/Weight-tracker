import { DELETE_WORD } from "../../../server/ops.mjs";
import { LEGACY_STORAGE_KEY, logCacheKeyFor, outboxKeyFor, storageKeyFor } from "../../dist/account.mjs";
import { USER_ID, expect, outbox, seededLog, test, violations } from "./fixtures.mjs";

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

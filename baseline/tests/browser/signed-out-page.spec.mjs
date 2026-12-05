import { keptNotice, outboxKeyFor } from "../../dist/account.mjs";
import { CONSENT_VERSION, prettyDate } from "../../dist/model.mjs";
import { TODAY, USER_ID, expect, seededLog, test, violations } from "./fixtures.mjs";

// When a log closes, nothing of it or of the account stays in the page, not
// even in the views and dialogs it hides (see closeLog and keepBlankPage in
// app.mjs): on Baseline's Sign out, on a session that ends some other way, and
// when a different account signs in. The page is searched as markup, with
// every field's value, so hidden text counts as much as shown text.

const EMAIL = "smoke@example.test"; // The fake Clerk's user (see fake-clerk.js).
const NOTE = "Quokkafest";
const AGREED = "2026-11-26";
// A log with something distinctive in each part: a weigh-in and its note, a
// waist, a height, a goal, a reminder, an agreement date and a past import.
const log = {
  ...seededLog(30),
  consent: { version: CONSENT_VERSION, at: AGREED + "T15:00:00Z" },
  height: 181.3,
  sex: "male",
  goal: { weight: 72.4, startDate: "2026-11-20", startWeight: 82.9, rate: 0.5, milestones: 4 },
  reminder: { hour: 21, timeZone: "America/New_York", devices: ["https://push.example/device"] },
  waists: [{ date: "2026-12-10", waist: 93.7 }]
};
log.entries = log.entries.map(entry => entry.date === "2026-12-13" ? { ...entry, weight: 87.6, note: NOTE } : entry);
const IMPORTED = { op: "merge-import", batch: "batch-libra", source: "libra", entries: [{ date: "2026-10-02", weight: 83.3 }] };

// What the log puts on the page, each of which must be there while it's open:
// the weigh-in, its note, the waist, the height, the goal, the reminder, the
// recent import, the agreement date, the email and the seeded weights.
const SHOWN = ["87.6", NOTE, "93.7", "181.3", "72.4", "9:00", "Libra", prettyDate(AGREED, "full"), EMAIL, "80.", "81."];
// And what never shows, but mustn't be in the page either.
const NEVER = [USER_ID];

// The ones of `tokens` found in the page's markup or in any field's value.
const found = (page, tokens) => page.evaluate(tokens => {
  const values = [...document.querySelectorAll("input, select, textarea")].map(field => field.value);
  const text = document.body.innerHTML + "\n" + values.join("\n");
  return tokens.filter(token => text.includes(token));
}, tokens);

// The views of the log, by hash, as the main nav and the log's tabs open them.
const VIEWS = ["#overview", "#weight-log", "#monthly-summary", "#weekly-summary", "#yearly-summary", "#settings", "#your-data"];

// Opens every view, with the note shown in the entries, and opens and closes
// the goal, waist and edit dialogs, so each has been filled from the log.
async function visitEverything(page) {
  await page.goto("/#overview");
  await expect(page.locator("#hero")).toBeVisible();
  await expect(page.locator("#fat-value")).not.toHaveText("—");
  for (const [opener, dialog] of [["#goal-label", "#goal-dialog"], ["#fat-label", "#waist-dialog"]]) {
    await page.locator(opener).click();
    await expect(page.locator(dialog)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(dialog)).toBeHidden();
  }
  for (const hash of VIEWS.slice(1)) {
    await page.goto("/" + hash);
    await expect(page.locator("#page-title")).toBeVisible();
    if (hash === "#weight-log") {
      await expect(page.locator("#entry-table")).toContainText(NOTE);
      await page.locator('#entry-table button[data-edit="2026-12-13"]').click();
      await expect(page.locator("#edit-dialog")).toBeVisible();
      await expect(page.locator("#edit-note")).toHaveValue(NOTE);
      await page.keyboard.press("Escape");
      await expect(page.locator("#edit-dialog")).toBeHidden();
    }
  }
  await expect(page.locator("#import-list")).toContainText("Libra");
  await expect(page.locator("#consent-value")).not.toBeEmpty();
  expect(await found(page, SHOWN)).toEqual(SHOWN);
}

// What each view shows, as text, and the charts' drawings, to compare a log
// before a sign-out with the same log after signing in again.
async function everyView(page) {
  const views = {};
  for (const hash of VIEWS) {
    await page.goto("/" + hash);
    await expect(page.locator("#page-title")).toBeVisible();
    await expect(page.locator("#log-status")).toBeHidden();
    views[hash] = await page.locator("#main").innerText();
    if (hash === "#overview") views.charts = await page.evaluate(() => ["trend-chart", "fat-chart"].map(id => document.getElementById(id).innerHTML));
  }
  return views;
}

async function expectClean(page, problems) {
  expect(await violations(page)).toEqual([]);
  expect(problems.reports).toEqual([]);
  expect(problems.errors).toEqual([]);
  expect(problems.consoleErrors).toEqual([]);
}

test.beforeEach(async ({ store }) => {
  store.seed(USER_ID, log);
  await store.run(USER_ID, IMPORTED);
});

test("Baseline's Sign out leaves nothing of the log or the account in the page, and signing in again shows it all as before", async ({ page, problems }) => {
  await visitEverything(page);
  const before = await everyView(page);
  expect(before.charts.every(markup => markup.length > 0)).toBe(true);

  await page.goto("/#settings");
  await page.locator("#sign-out").click();
  await expect(page.locator("#sign-in")).toBeVisible();
  await expect.poll(() => found(page, [...SHOWN, ...NEVER])).toEqual([]);
  // The charts keep nothing to draw from either, so a resize draws nothing.
  await page.setViewportSize({ width: 1000, height: 700 });
  expect(await found(page, SHOWN)).toEqual([]);
  await page.setViewportSize(test.info().project.use.viewport);

  await page.evaluate(() => window.__fakeClerkSignIn());
  await expect(page.locator("#hero")).toBeVisible();
  expect(await everyView(page)).toEqual(before);
  await expectClean(page, problems);
});

test("a session that ends without Baseline's Sign out leaves nothing either, and the notice gives only the count of changes kept", async ({ page, problems }) => {
  await visitEverything(page);
  // A change waiting to sync, with a weight of its own.
  const kept = { userId: USER_ID, changes: [{ id: "kept", change: { op: "save-weight", date: TODAY, weight: 77.71 } }] };
  await page.evaluate(([key, value]) => localStorage.setItem(key, value), [outboxKeyFor(USER_ID), JSON.stringify(kept)]);
  await page.evaluate(() => window.__fakeClerkEndSession());

  await expect(page.locator("#sign-in")).toBeVisible();
  await expect(page.locator("#kept-notice-text")).toHaveText(keptNotice(1));
  await expect.poll(() => found(page, [...SHOWN, ...NEVER, "77.7"])).toEqual([]);
  await expectClean(page, problems);
});

test("a different account's sign-in has nothing of the first account's in the page, while its log loads and after", async ({ page, store, problems }) => {
  const OTHER = { id: "user_other", email: "other@example.test" };
  // A log of its own, with nothing in common with the first account's.
  store.seed(OTHER.id, {
    started: true,
    consent: { version: CONSENT_VERSION, at: "2026-12-01T15:00:00Z" },
    units: { weight: "kg", height: "cm" },
    entries: [9, 8, 7, 6, 5].map((day, index) => ({ date: "2026-12-0" + day, weight: 60.2 + index * 0.1 }))
  });
  await visitEverything(page);

  // The other account's log waits until the page has been searched.
  let open;
  const gate = new Promise(resolve => { open = resolve; });
  let held = false;
  await page.route("**/api/log", async route => {
    const request = route.request();
    if (request.method() === "GET" && (await request.allHeaders()).authorization?.endsWith(OTHER.id)) {
      held = true;
      await gate;
    }
    return route.fallback();
  });
  await page.evaluate(other => window.__fakeClerkSwitchTo(other), OTHER);
  await expect.poll(() => held).toBe(true);
  await expect(page.locator("#log-loading")).toBeVisible();
  await expect.poll(() => found(page, [...SHOWN, ...NEVER])).toEqual([]);

  open();
  // It opens on the view the first account's log was on.
  await expect(page.locator("#data-view")).toBeVisible();
  await expect(page.locator("#account-email")).toHaveText(OTHER.email);
  for (const hash of VIEWS) {
    await page.goto("/" + hash);
    await expect(page.locator("#page-title")).toBeVisible();
    expect(await found(page, [...SHOWN, ...NEVER]), hash).toEqual([]);
  }
  await expectClean(page, problems);
});

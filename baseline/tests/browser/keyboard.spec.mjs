import { fileURLToPath } from "node:url";
import { outboxKeyFor } from "../../dist/account.mjs";
import { normalizeState } from "../../dist/model.mjs";
import { TODAY, USER_ID, expect, numberIn, seededLog, test } from "./fixtures.mjs";

// The page from the keyboard alone: every dialog opens with Enter on its
// button, puts focus where the app chooses, keeps Tab and Shift+Tab inside,
// and closes on Escape and on its close button with focus back on that
// button. A dialog waiting on the server stays open on Escape. The charts
// answer the arrow keys, Home, End and Escape; and the skip link moves focus
// into the page. After a save or a delete from a row's dialog, focus stays on
// the table, and Undo on the toast, reached by Tab, puts it on the row it
// restores. Moving focus elsewhere first keeps it there.
//
// Once a page has loaded, nothing is clicked: elements are focused, as Tab
// would reach them, and keys are pressed. The one exception is choosing a
// file to import, which only setInputFiles can do. Elements are found by id
// and role, and the charts' announcements are checked through the dates and
// numbers in them, not their wording.

const IMPORT_FILE = fileURLToPath(new URL("../fixtures/libra-weights.csv", import.meta.url));

// Whether the focused element matches `selector`.
const isFocused = (page, selector) => page.evaluate(selector => document.activeElement?.matches(selector) ?? false, selector);

// Presses Tab (or Shift+Tab, with `back`) until `selector` has focus, at most `max` times.
async function tabTo(page, selector, { back = false, max = 80 } = {}) {
  for (let i = 0; i < max && !await isFocused(page, selector); i++) await page.keyboard.press(back ? "Shift+Tab" : "Tab");
  await expect(page.locator(selector)).toBeFocused();
}

// The elements in `dialog` that Tab can stop on.
const tabStops = (page, dialog) => page.evaluate(dialog => [...document.querySelector(dialog).querySelectorAll("a[href], button, input, select, textarea, [tabindex]")]
  .filter(element => element.tabIndex >= 0 && !element.disabled && element.checkVisibility()).length, dialog);

// Tab, then Shift+Tab, each pressed two more times than there are stops in
// the dialog, never takes focus out of it. The only other place focus may be
// is the body: the browser's own stop for a modal dialog.
async function expectTrapped(page, dialog) {
  const stops = await tabStops(page, dialog);
  expect(stops, "the dialog has something to focus").toBeGreaterThan(0);
  for (const key of ["Tab", "Shift+Tab"]) {
    for (let i = 0; i < stops + 2; i++) {
      await page.keyboard.press(key);
      const where = await page.evaluate(dialog => {
        const element = document.activeElement;
        return { inside: document.querySelector(dialog).contains(element) || element === document.body, what: element?.id || element?.outerHTML.slice(0, 80) };
      }, dialog);
      expect(where.inside, key + " moved focus out of the dialog, to " + where.what).toBe(true);
    }
  }
}

// Focuses `opener` and presses Enter on it, which opens `dialog`.
async function openWithEnter(page, opener, dialog) {
  await opener.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator(dialog)).toHaveAttribute("open", "");
}

// The views, by hash, with an element that shows once each has loaded.
const VIEW_READY = { "#overview": "#overview-view", "#weight-log": "#entries", "#settings": "#settings-view", "#your-data": "#data-view" };

async function openView(page, hash) {
  await page.goto("/" + hash);
  await expect(page.locator(VIEW_READY[hash])).toBeVisible();
}

// The nine dialogs a11y.spec.mjs scans, each with the view it opens from,
// what gets it ready and returns the button that opens it, and the element
// the app focuses as it opens.
const DIALOGS = [
  { name: "the log sheet", dialog: "#log-sheet", hash: "#overview", focus: "#sheet-weight", phoneOnly: true,
    opener: async page => page.locator("#log-bar-button") },
  { name: "the height dialog", dialog: "#profile-dialog", hash: "#settings", focus: "#profile-height",
    opener: async page => page.locator("#height-label") },
  { name: "the goal dialog", dialog: "#goal-dialog", hash: "#overview", focus: "#goal-weight",
    opener: async page => page.locator("#goal-label") },
  { name: "the waist dialog", dialog: "#waist-dialog", hash: "#overview", focus: "#waist-size",
    opener: async page => page.locator("#fat-label") },
  { name: "the reminder dialog", dialog: "#reminder-dialog", hash: "#settings", focus: "#reminder-hour",
    opener: async page => page.locator("#reminder-label") },
  { name: "the edit dialog", dialog: "#edit-dialog", hash: "#weight-log", focus: "#edit-weight",
    opener: async page => page.locator("#entry-table button[data-edit]").first() },
  { name: "the delete dialog", dialog: "#erase-dialog", hash: "#your-data", focus: "#erase-cancel",
    opener: async page => page.locator("#delete-data") },
  { name: "the sign-out dialog", dialog: "#sign-out-dialog", hash: "#settings", focus: "#sign-out-dialog .button.secondary",
    opener: async page => {
      // Signing out asks first only when changes are waiting to sync, as
      // another tab can leave them. The outbox is read as the button is pressed.
      await page.evaluate(([key, userId]) => {
        localStorage.setItem(key, JSON.stringify({ userId, changes: [{ id: "waiting", change: { op: "save-weight", date: "2026-12-13", weight: 79.9 } }] }));
      }, [outboxKeyFor(USER_ID), USER_ID]);
      return page.locator("#sign-out");
    } },
  { name: "the undo-import dialog", dialog: "#undo-import-dialog", hash: "#your-data", focus: "#undo-import-cancel",
    opener: async page => {
      // An import, as data.spec.mjs makes one, lists its Undo import. The
      // file is chosen with setInputFiles, the one step the keyboard can't do.
      await page.locator("#import-file").setInputFiles(IMPORT_FILE);
      await expect(page.locator("#import-submit")).toBeEnabled();
      await page.locator("#import-submit").focus();
      await page.keyboard.press("Enter");
      const undo = page.locator("#import-list [data-undo-import]").first();
      await expect(undo).toBeVisible();
      return undo;
    } }
];

// The dialogs whose close button is also pressed, and that button.
const CLOSE_BUTTONS = {
  "#profile-dialog": "#profile-dialog .dialog-heading [data-close]",
  "#edit-dialog": "#edit-dialog .dialog-heading [data-close]",
  "#erase-dialog": "#erase-close"
};

test.describe("every dialog, from the keyboard", () => {
  for (const { name, dialog, hash, focus, phoneOnly, opener } of DIALOGS) {
    test.describe(name, () => {
      test.beforeEach(async ({ store }, testInfo) => {
        // The log bar that opens the sheet shows only on narrow screens.
        test.skip(Boolean(phoneOnly) && testInfo.project.name !== "phone", "The log sheet opens from the phone's log bar.");
        store.seed(USER_ID, seededLog(30));
      });

      test("Enter opens it with focus placed, Tab stays inside, and Escape closes it and returns focus", async ({ page }) => {
        await openView(page, hash);
        const button = await opener(page);
        await openWithEnter(page, button, dialog);
        await expect(page.locator(focus)).toBeFocused();

        await expectTrapped(page, dialog);

        await page.keyboard.press("Escape");
        await expect(page.locator(dialog)).not.toHaveAttribute("open");
        await expect(page.locator(dialog)).toBeHidden();
        await expect(button).toBeFocused();
      });

      if (CLOSE_BUTTONS[dialog]) {
        test("its close button, reached by Tab, closes it with Enter and returns focus", async ({ page }) => {
          await openView(page, hash);
          const button = await opener(page);
          await openWithEnter(page, button, dialog);
          await tabTo(page, CLOSE_BUTTONS[dialog]);
          await page.keyboard.press("Enter");
          await expect(page.locator(dialog)).toBeHidden();
          await expect(button).toBeFocused();
        });
      }
    });
  }
});

test("a delete dialog waiting on the server stays open on Escape", async ({ page, store }) => {
  store.seed(USER_ID, seededLog(30));
  await openView(page, "#your-data");

  // The deletion is held until the test lets it through.
  let arrive;
  const arrived = new Promise(resolve => { arrive = resolve; });
  let release;
  const released = new Promise(resolve => { release = resolve; });
  await page.route("**/api/log", async route => {
    const request = route.request();
    if (request.method() === "POST" && JSON.parse(request.postData()).op === "delete-data") {
      arrive();
      await released;
    }
    await route.fallback();
  });

  await openWithEnter(page, page.locator("#delete-data"), "#erase-dialog");
  await tabTo(page, "#erase-word");
  await page.keyboard.type("delete");
  await tabTo(page, "#erase-submit");
  await page.keyboard.press("Enter");
  await arrived;
  await expect(page.locator("#erase-dialog")).toHaveAttribute("data-busy", "");

  await page.keyboard.press("Escape");
  // Give a close that shouldn't happen a frame to show.
  await page.evaluate(() => new Promise(requestAnimationFrame));
  await expect(page.locator("#erase-dialog")).toHaveAttribute("open", "");
  await expect(page.locator("#erase-dialog")).toBeVisible();

  // Once the server answers, the dialog closes and the log is gone.
  release();
  await expect(page.locator("#erase-dialog")).toBeHidden();
  await expect.poll(async () => (await store.run(USER_ID)).log.entries).toEqual([]);
});

test.describe("the charts from the keyboard", () => {
  // The day an announcement starts with, such as "Dec 13, 2026", as YYYY-MM-DD.
  async function announcedDay(announce) {
    const text = await announce.textContent();
    const day = new Date(Date.parse(text.split(". ")[0]));
    expect(Number.isNaN(day.getTime()), "the announcement starts with a date: " + text).toBe(false);
    return [day.getFullYear(), day.getMonth() + 1, day.getDate()].map(part => String(part).padStart(2, "0")).join("-");
  }
  // The day `days` days after `date` (before, when negative).
  const dayFrom = (date, days) => new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);

  // Presses `key`, and returns the day then announced, which must differ from
  // the one before unless `stays`.
  async function press(page, announce, key, { stays = false } = {}) {
    const before = await announce.textContent();
    await page.keyboard.press(key);
    if (stays) await page.evaluate(() => new Promise(requestAnimationFrame));
    else await expect(announce).not.toHaveText(before);
    if (stays) await expect(announce).toHaveText(before);
    return announcedDay(announce);
  }

  test("the trend chart: arrows move a day, Home and End go to the ends, and Escape hides the tooltip", async ({ page, store }) => {
    const log = seededLog(30);
    store.seed(USER_ID, log);
    const entries = normalizeState(log).entries;
    await openView(page, "#overview");
    const tooltip = page.locator("#chart-tooltip");
    const announce = page.locator("#chart-announce");

    // The chart shows the range that's pressed, such as 30 days, through today.
    const range = Number(await page.locator('#ranges [aria-pressed="true"]').getAttribute("data-range"));
    const first = dayFrom(TODAY, 1 - range);
    expect(first >= entries[0].date, "the range starts within the log").toBe(true);

    await tabTo(page, "#chart-wrap");
    await expect(tooltip).toBeHidden();

    // The first arrow starts on the latest day: today, which has the average
    // as of yesterday's weigh-in.
    await page.keyboard.press("ArrowLeft");
    await expect(tooltip).toBeVisible();
    await expect(announce).not.toHaveText("");
    const last = await announcedDay(announce);
    expect(last).toBe(TODAY);

    const earlier = await press(page, announce, "ArrowLeft");
    expect(earlier).toBe(dayFrom(last, -1));
    // A day with a weigh-in announces its weight among the numbers.
    const weighIn = entries.find(entry => entry.date === earlier);
    if (weighIn) expect((await announce.textContent()).match(/\d+(\.\d+)?/g).map(Number)).toContain(Math.round(weighIn.weight * 10) / 10);
    expect(await press(page, announce, "ArrowRight")).toBe(last);
    // At the end, ArrowRight stays put.
    expect(await press(page, announce, "ArrowRight", { stays: true })).toBe(last);

    expect(await press(page, announce, "Home")).toBe(first);
    expect(await press(page, announce, "ArrowLeft", { stays: true })).toBe(first);
    expect(await press(page, announce, "ArrowRight")).toBe(dayFrom(first, 1));
    expect(await press(page, announce, "End")).toBe(last);

    await page.keyboard.press("Escape");
    await expect(tooltip).toBeHidden();
    await expect(page.locator("#chart-wrap")).toBeFocused();
  });

  test("the body fat chart: arrows, Home and End move between measurements, and Escape hides the tooltip", async ({ page, store }) => {
    const waists = [{ date: "2026-11-20", waist: 92 }, { date: "2026-12-10", waist: 90 }];
    store.seed(USER_ID, { ...seededLog(30), height: 180, sex: "male", waists });
    await openView(page, "#overview");
    await expect(page.locator("#fat-chart-wrap")).toBeVisible();
    const tooltip = page.locator("#fat-tooltip");
    const announce = page.locator("#fat-announce");

    await tabTo(page, "#fat-chart-wrap");
    await expect(tooltip).toBeHidden();

    await page.keyboard.press("ArrowLeft");
    await expect(tooltip).toBeVisible();
    await expect(announce).not.toHaveText("");
    expect(await announcedDay(announce)).toBe(waists[1].date);
    // The waist is among the numbers announced.
    expect((await announce.textContent()).match(/\d+(\.\d+)?/g).map(Number)).toContain(waists[1].waist);

    expect(await press(page, announce, "ArrowLeft")).toBe(waists[0].date);
    expect(await press(page, announce, "ArrowLeft", { stays: true })).toBe(waists[0].date);
    expect(await press(page, announce, "ArrowRight")).toBe(waists[1].date);
    expect(await press(page, announce, "ArrowRight", { stays: true })).toBe(waists[1].date);
    expect(await press(page, announce, "Home")).toBe(waists[0].date);
    expect(await press(page, announce, "End")).toBe(waists[1].date);

    await page.keyboard.press("Escape");
    await expect(tooltip).toBeHidden();
  });
});

for (const hash of ["#overview", "#settings"]) {
  test("the first Tab on " + hash + " reaches the skip link, and Enter on it moves focus into the page", async ({ page, store }) => {
    store.seed(USER_ID, seededLog(30));
    await openView(page, hash);
    await page.keyboard.press("Tab");
    await expect(page.locator(".skip-link")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect.poll(() => page.evaluate(() => document.getElementById("main").contains(document.activeElement)), { message: "focus is in #main" }).toBe(true);
  });
}

// Saving or deleting from a row's dialog rebuilds the table, which removes
// the pencil that focus went back to. Focus stays on the table instead:
// on the same row's pencil after a save, and after a delete on the row that
// took its place, the next older one, or else the one before it. Undo puts
// it on the restored row's pencil. It's never left on the body.
test.describe("focus after a change from a row's dialog", () => {
  const pencil = date => '#entry-table button[data-edit="' + date + '"]';
  const waistPencil = date => '#waist-rows button[data-waist-edit="' + date + '"]';
  const undo = page => page.locator("#toast-actions").getByRole("button", { name: "Undo" });

  // Focus is on a connected, showing element other than the body.
  const focusOnPage = page => expect.poll(() => page.evaluate(() => {
    const element = document.activeElement;
    return element !== document.body && element.isConnected && element.checkVisibility();
  }), { message: "focus is on an element showing on the page" }).toBe(true);

  // Opens the edit dialog from a weigh-in's pencil and confirms Delete.
  async function deleteWeighIn(page, date) {
    await openWithEnter(page, page.locator(pencil(date)), "#edit-dialog");
    await tabTo(page, "#delete-entry");
    await page.keyboard.press("Enter");
    await expect(page.locator("#keep-entry")).toBeFocused();
    await tabTo(page, "#confirm-delete");
    await page.keyboard.press("Enter");
    await expect(page.locator("#edit-dialog")).toBeHidden();
  }

  // Opens the waist dialog from a measurement's pencil and confirms Delete.
  async function deleteWaist(page, date) {
    await openWithEnter(page, page.locator(waistPencil(date)), "#waist-dialog");
    await tabTo(page, "#delete-waist");
    await page.keyboard.press("Enter");
    await expect(page.locator("#keep-waist")).toBeFocused();
    await tabTo(page, "#confirm-waist-delete");
    await page.keyboard.press("Enter");
    await expect(page.locator("#waist-dialog")).toBeHidden();
  }

  // Undo is after the page's last stop, so Tab from the table reaches it.
  async function pressUndo(page) {
    await expect(undo(page)).toHaveCount(1);
    await tabTo(page, "#toast-actions button");
    await page.keyboard.press("Enter");
  }

  test("Save in the edit dialog leaves focus on that weigh-in's pencil", async ({ page, store }) => {
    const log = seededLog(30);
    store.seed(USER_ID, log);
    const date = normalizeState(log).entries.at(-3).date;
    await openView(page, "#weight-log");
    await openWithEnter(page, page.locator(pencil(date)), "#edit-dialog");
    await tabTo(page, "#edit-note");
    await page.keyboard.type("after the gym");
    await page.keyboard.press("Enter");
    await expect(page.locator("#edit-dialog")).toBeHidden();
    await expect(page.locator(pencil(date))).toBeFocused();
    // The server's reply rebuilds the table again, and focus stays.
    await expect.poll(async () => (await store.run(USER_ID)).log.entries.find(entry => entry.date === date)?.note).toBe("after the gym");
    await expect(page.locator('#entry-table tr.note-row[data-edit="' + date + '"]')).toHaveText(/after the gym/);
    await expect(page.locator(pencil(date))).toBeFocused();
  });

  test("deleting a weigh-in moves focus to the next older row's pencil, and Undo to the restored row's", async ({ page, store }) => {
    const log = seededLog(30);
    store.seed(USER_ID, log);
    const entries = normalizeState(log).entries;
    // The latest weigh-in with one decimal place, as the entry table shows weights.
    const index = entries.findLastIndex(entry => Math.round(entry.weight * 10) === entry.weight * 10);
    const deleted = entries[index];
    const row = page.locator('#entry-table tr[data-edit="' + deleted.date + '"]');
    await openView(page, "#weight-log");
    await expect.poll(() => numberIn(row.locator(".entry-weight"))).toBe(deleted.weight);

    await deleteWeighIn(page, deleted.date);
    await expect(row).toHaveCount(0);
    await expect(page.locator(pencil(entries[index - 1].date))).toBeFocused();
    await expect.poll(async () => (await store.run(USER_ID)).log.entries.some(entry => entry.date === deleted.date)).toBe(false);
    await expect(page.locator(pencil(entries[index - 1].date))).toBeFocused();

    await pressUndo(page);
    await expect.poll(() => numberIn(row.locator(".entry-weight"))).toBe(deleted.weight);
    await expect.poll(async () => (await store.run(USER_ID)).log.entries.find(entry => entry.date === deleted.date)).toEqual(deleted);
    await expect(page.locator(pencil(deleted.date))).toBeFocused();
  });

  test("deleting the oldest weigh-in shown moves focus to the row before it", async ({ page, store }) => {
    const log = seededLog(2);
    store.seed(USER_ID, log);
    const [oldest, newest] = normalizeState(log).entries;
    await openView(page, "#weight-log");
    await deleteWeighIn(page, oldest.date);
    await expect(page.locator(pencil(oldest.date))).toHaveCount(0);
    await expect(page.locator(pencil(newest.date))).toBeFocused();
  });

  test("deleting the only weigh-in moves focus to the line that says the log is empty", async ({ page, store }) => {
    const log = seededLog(1);
    store.seed(USER_ID, log);
    const [only] = normalizeState(log).entries;
    await openView(page, "#weight-log");
    await deleteWeighIn(page, only.date);
    await expect(page.locator("#table-empty")).toBeVisible();
    await expect(page.locator("#table-empty")).toBeFocused();
    await expect.poll(async () => (await store.run(USER_ID)).log.entries).toEqual([]);
    await expect(page.locator("#table-empty")).toBeFocused();
  });

  test("a change the server is still saving doesn't take focus back from the log form", async ({ page, store }) => {
    const log = seededLog(30);
    store.seed(USER_ID, log);
    const entries = normalizeState(log).entries;
    const deleted = entries.at(-2);
    await openView(page, "#overview");

    // The deletion is held until the test lets it through.
    let arrive;
    const arrived = new Promise(resolve => { arrive = resolve; });
    let release;
    const released = new Promise(resolve => { release = resolve; });
    await page.route("**/api/log", async route => {
      const request = route.request();
      if (request.method() === "POST" && JSON.parse(request.postData()).op === "delete-weight") {
        arrive();
        await released;
      }
      await route.fallback();
    });

    await deleteWeighIn(page, deleted.date);
    await arrived;
    await expect(page.locator(pencil(entries.at(-3).date))).toBeFocused();

    // The user moves on to the log form before the server answers.
    await page.locator("#entry-weight").focus();
    await page.keyboard.type("79.5");
    release();
    await expect.poll(async () => (await store.run(USER_ID)).log.entries.some(entry => entry.date === deleted.date)).toBe(false);
    // Give the reply's rebuild of the table a frame to show.
    await page.evaluate(() => new Promise(requestAnimationFrame));
    await expect(page.locator("#entry-weight")).toBeFocused();
    await expect(page.locator("#entry-weight")).toHaveValue("79.5");
  });

  test.describe("waist measurements", () => {
    const waists = [{ date: "2026-11-20", waist: 92 }, { date: "2026-12-01", waist: 91 }, { date: "2026-12-10", waist: 90 }];
    const seed = (store, list = waists) => store.seed(USER_ID, { ...seededLog(30), height: 180, sex: "male", waists: list });

    test("Save waist leaves focus on that measurement's pencil", async ({ page, store }) => {
      seed(store);
      const date = waists[1].date;
      await openView(page, "#overview");
      await openWithEnter(page, page.locator(waistPencil(date)), "#waist-dialog");
      await expect(page.locator("#waist-size")).toBeFocused();
      await page.keyboard.press("Control+A");
      await page.keyboard.type("89.5");
      await page.keyboard.press("Enter");
      await expect(page.locator("#waist-dialog")).toBeHidden();
      await expect(page.locator(waistPencil(date))).toBeFocused();
      await expect.poll(async () => (await store.run(USER_ID)).log.waists.find(item => item.date === date)?.waist).toBe(89.5);
      await expect(page.locator(waistPencil(date))).toBeFocused();
    });

    test("deleting one moves focus to the next older measurement's pencil, and Undo to the restored one's", async ({ page, store }) => {
      seed(store);
      const [older, deleted] = waists;
      await openView(page, "#overview");
      await deleteWaist(page, deleted.date);
      await expect(page.locator(waistPencil(deleted.date))).toHaveCount(0);
      await expect(page.locator(waistPencil(older.date))).toBeFocused();
      await expect.poll(async () => (await store.run(USER_ID)).log.waists.some(item => item.date === deleted.date)).toBe(false);
      await expect(page.locator(waistPencil(older.date))).toBeFocused();

      await pressUndo(page);
      await expect.poll(async () => (await store.run(USER_ID)).log.waists.find(item => item.date === deleted.date)?.waist).toBe(deleted.waist);
      await expect(page.locator(waistPencil(deleted.date))).toBeFocused();
    });

    test("deleting the oldest moves focus to the one before it", async ({ page, store }) => {
      seed(store);
      await openView(page, "#overview");
      await deleteWaist(page, waists[0].date);
      await expect(page.locator(waistPencil(waists[0].date))).toHaveCount(0);
      await expect(page.locator(waistPencil(waists[1].date))).toBeFocused();
    });

    test("deleting the only one moves focus to Log waist", async ({ page, store }) => {
      seed(store, [waists[0]]);
      await openView(page, "#overview");
      await deleteWaist(page, waists[0].date);
      await expect(page.locator("#waist-table-wrap")).toBeHidden();
      await expect(page.locator("#fat-head [data-waist]")).toBeFocused();
    });
  });

  test("removing the goal from Edit goal, which goes with the forecast, moves focus to the goal's Set, and Undo to a goal control", async ({ page, store }) => {
    store.seed(USER_ID, { ...seededLog(30), goal: { weight: 75, startDate: "2026-11-14", startWeight: 81.5, rate: 0.5 } });
    await openView(page, "#overview");
    const editGoal = page.locator("#forecast [data-goal]");
    await expect(editGoal).toBeVisible();
    await openWithEnter(page, editGoal, "#goal-dialog");
    await tabTo(page, "#clear-goal");
    await page.keyboard.press("Enter");
    await expect(page.locator("#keep-goal")).toBeFocused();
    await tabTo(page, "#confirm-clear-goal");
    await page.keyboard.press("Enter");
    await expect(page.locator("#goal-dialog")).toBeHidden();
    await expect(page.locator("#forecast")).toBeHidden();
    await expect(page.locator("#goal-label")).toBeFocused();
    await expect(page.locator("#goal-label")).toHaveText("Set");
    await expect.poll(async () => (await store.run(USER_ID)).log.goal).toBe(null);
    await expect(page.locator("#goal-label")).toBeFocused();

    await pressUndo(page);
    await expect.poll(async () => (await store.run(USER_ID)).log.goal?.weight).toBe(75);
    await expect(page.locator("#goal-label")).toBeFocused();
    await focusOnPage(page);
  });
});

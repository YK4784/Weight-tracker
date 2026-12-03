import { calculateRate, calculateTrend, dateOf, dayOf, formatAmount, groupByMonth, normalizeState, prettyDate, weightParts } from "../../dist/model.mjs";
import { TODAY, USER_ID, expect, seededLog, test, violations } from "./fixtures.mjs";

// Finding notes on the Log's Entries tab (#weight-log): "Find in notes" and
// "Notes only" above the table, the status line under them, and Clear when
// nothing matches. The rows a filter lists are worked out here in Node with
// model.mjs, from the whole log, as app.mjs works them out (see showTable),
// so a filtered row's average and weekly trend are checked against those of
// the unfiltered log on the same date.

const PAGE_SIZE = 15;
const RECENT = 5;
const dateBefore = days => dateOf(dayOf(TODAY) - days);

// 70 daily weigh-ins through today, drifting down with day-to-day swings.
// Every third day has a note, 24 in all, so Notes only lists two pages.
// Two notes mention travel in different cases, and one has an accent.
const NOTE_ON = {
  3: "After TRAVEL",
  30: "Café dinner",
  45: "travel home",
  60: "New scale"
};
const entries = [];
for (let i = 69; i >= 0; i--) {
  const entry = { date: dateBefore(i), weight: Math.round((82 - (69 - i) * 0.04 + (i % 2 ? 0.35 : -0.2) + (i % 5 === 0 ? 0.4 : 0)) * 100) / 100 };
  if (i % 3 === 0) entry.note = NOTE_ON[i] ?? "Gym day " + i;
  entries.push(entry);
}
const NOTES_LOG = { ...seededLog(0), entries };
const NOTED = entries.filter(entry => entry.note).map(entry => entry.date);
const TRAVEL = [dateBefore(3), dateBefore(45)];
const CAFE = [dateBefore(30)];

const NUMBERS = /[−+]?\d+(?:\.\d+)?/g;
const figures = (kg, unit) => weightParts(kg, unit).map(([number]) => number);
const signed = (kg, unit) => (kg < 0 ? "−" : kg > 0 ? "+" : "") + formatAmount(kg, unit).split(" ")[0];

// What the table lists for `log` on page `page` (from 0) when it shows only
// the weigh-ins on `dates`, or all of them without: each month's heading and
// its rows, newest first, with averages and trends from the whole log.
function tableRows(log, page, dates = null, unit = log.units.weight) {
  const { entries: all } = normalizeState(log);
  const readings = calculateTrend(all, TODAY).readings.filter(point => !dates || dates.includes(point.date));
  const total = readings.length;
  const rows = readings.slice(Math.max(0, total - (page + 1) * PAGE_SIZE), total - page * PAGE_SIZE).reverse().map(point => {
    const rate = calculateRate(all, point.date, unit);
    return {
      date: point.date,
      weight: figures(point.weight, unit),
      average: figures(point.average, unit),
      rate: !rate || rate.state === "steady" ? [] : [signed(rate.perWeek, unit)],
      note: point.note ?? null
    };
  });
  return groupByMonth(rows).map(group => ({ heading: prettyDate(group.month + "-01", "month"), rows: group.rows }));
}

const pages = count => Math.max(1, Math.ceil(count / PAGE_SIZE));

// The table as the page shows it, in the same shape as tableRows.
function readTable(page) {
  return page.locator("#entry-table").evaluate((table, source) => {
    const numbersIn = text => text.match(new RegExp(source, "g")) ?? [];
    const ownText = cell => [...cell.childNodes].filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent).join("");
    return [...table.tBodies].map(body => {
      const group = { heading: body.querySelector("tr.month-row")?.textContent ?? null, rows: [] };
      for (const row of body.rows) {
        if (row.classList.contains("month-row")) continue;
        if (row.classList.contains("note-row")) {
          group.rows.at(-1).note = ownText(row.cells[0]);
          continue;
        }
        const [date, weight, average, rate] = row.cells;
        group.rows.push({
          date: date.querySelector("time").getAttribute("datetime"),
          weight: numbersIn(weight.textContent),
          average: numbersIn(average.textContent),
          rate: numbersIn(rate.textContent),
          note: null
        });
      }
      return group;
    });
  }, NUMBERS.source);
}

async function expectTable(page, expected) {
  await expect.poll(() => readTable(page).then(groups => groups.flatMap(group => group.rows.map(row => row.date)))).toEqual(expected.flatMap(group => group.rows.map(row => row.date)));
  expect(await readTable(page)).toEqual(expected);
}

const expectPage = (page, at, of) => expect(page.locator("#page-count")).toHaveText(new RegExp("^\\D*" + at + "\\D+" + of + "\\D*$"));
const status = page => page.locator("#note-filter-status");

async function openLog(page) {
  await page.goto("/#weight-log");
  await expect(page.locator("#entries")).toBeVisible();
  await expect(page.locator("#entry-table tbody tr").first()).toBeVisible();
}

async function chooseUnit(page, unit) {
  await page.goto("/#settings");
  await expect(page.locator("#settings-view")).toBeVisible();
  const button = page.locator(`#settings-weight-units [data-unit="${unit}"]`);
  await button.click();
  await expect(button).toHaveAttribute("aria-pressed", "true");
}

test.afterEach(async ({ page, problems }) => {
  expect(await violations(page)).toEqual([]);
  expect(problems.reports).toEqual([]);
  expect(problems.errors).toEqual([]);
  expect(problems.consoleErrors).toEqual([]);
});

test("a log without notes has no controls, and its table pages as before", async ({ page, store }) => {
  const log = seededLog(30);
  store.seed(USER_ID, log);
  await openLog(page);
  await expect(page.locator("#note-filter")).toBeHidden();
  await expectTable(page, tableRows(log, 0));
  await expectPage(page, 1, 2);
});

test("Notes only lists the weigh-ins with notes, by month and 15 a page, and off again the whole log from page 1", async ({ page, store }) => {
  expect(NOTED).toHaveLength(24);
  store.seed(USER_ID, NOTES_LOG);
  await openLog(page);
  await expect(page.locator("#note-filter")).toBeVisible();
  await expect(page.getByRole("searchbox", { name: "Find in notes" })).toBeVisible();
  await expect(status(page)).toHaveText("");
  // From another page of the log, a filter starts again on page 1.
  await page.locator("#next-page").click();
  await expectPage(page, 2, pages(70));
  await page.getByRole("checkbox", { name: "Notes only" }).check();
  await expect(status(page)).toHaveText("24 weigh-ins with notes");
  await expectPage(page, 1, 2);
  await expectTable(page, tableRows(NOTES_LOG, 0, NOTED));
  await page.locator("#next-page").click();
  await expectPage(page, 2, 2);
  await expectTable(page, tableRows(NOTES_LOG, 1, NOTED));
  await expect(page.locator("#next-page")).toBeDisabled();
  // Every row listed has its note, and the ~ note follows the rows shown.
  await expect(page.locator("#entry-table tr.has-note")).toHaveCount(9);
  await expect(page.locator("#entry-table tbody tr:not(.month-row):not(.note-row):not(.has-note)")).toHaveCount(0);
  await page.getByRole("checkbox", { name: "Notes only" }).uncheck();
  await expect(status(page)).toHaveText("");
  await expectPage(page, 1, pages(70));
  await expectTable(page, tableRows(NOTES_LOG, 0));
});

test("a search finds notes without case, accents or the spaces around it, and implies Notes only", async ({ page, store }) => {
  store.seed(USER_ID, NOTES_LOG);
  await openLog(page);
  const search = page.getByRole("searchbox", { name: "Find in notes" });
  await search.fill("cafe");
  await expect(status(page)).toHaveText("1 note matches “cafe”");
  await expectTable(page, tableRows(NOTES_LOG, 0, CAFE));
  await expect(page.locator("#entry-table tr.note-row")).toHaveText(["Note: Café dinner"]);
  await search.fill("  TRAVEL ");
  await expect(status(page)).toHaveText("2 notes match “TRAVEL”");
  await expectTable(page, tableRows(NOTES_LOG, 0, TRAVEL));
  // Notes only stays as it was: the search alone filters.
  await expect(page.locator("#notes-only")).not.toBeChecked();
  await expect(page.locator("#pagination")).toBeHidden();
  // Spaces alone are no search.
  await search.fill("   ");
  await expect(status(page)).toHaveText("");
  await expectTable(page, tableRows(NOTES_LOG, 0));
});

test("no match says so, and Clear empties the search, turns Notes only off and shows the whole log", async ({ page, store }) => {
  store.seed(USER_ID, NOTES_LOG);
  await openLog(page);
  await page.locator("#notes-only").check();
  await page.locator("#note-search").fill("xyz");
  await expect(status(page)).toHaveText("No notes match “xyz”.");
  await expect(page.locator("#entry-table tbody tr")).toHaveCount(0);
  await expect(page.locator("#pagination")).toBeHidden();
  // The line for an empty log isn't the one that shows.
  await expect(page.locator("#table-empty")).toBeHidden();
  const clear = page.getByRole("button", { name: "Clear" });
  await expect(clear).toBeVisible();
  await clear.click();
  await expect(page.locator("#note-search")).toHaveValue("");
  await expect(page.locator("#note-search")).toBeFocused();
  await expect(page.locator("#notes-only")).not.toBeChecked();
  await expect(clear).toBeHidden();
  await expect(status(page)).toHaveText("");
  await expectPage(page, 1, pages(70));
  await expectTable(page, tableRows(NOTES_LOG, 0));
});

test.describe("a weigh-in found by its note", () => {
  const pencil = date => '#entry-table button[data-edit="' + date + '"]';

  test("opens from its row or pencil, and saving it keeps the filter with focus on its pencil", async ({ page, store }) => {
    store.seed(USER_ID, NOTES_LOG);
    await openLog(page);
    await page.locator("#note-search").fill("travel");
    await expectTable(page, tableRows(NOTES_LOG, 0, TRAVEL));
    const [newer, older] = TRAVEL;
    // A tap on the note's row opens its weigh-in.
    await page.locator('#entry-table tr.note-row[data-edit="' + older + '"]').click();
    await expect(page.locator("#edit-dialog")).toBeVisible();
    await expect(page.locator("#edit-note")).toHaveValue("travel home");
    await page.keyboard.press("Escape");
    await expect(page.locator("#edit-dialog")).toBeHidden();
    // From its pencil, as from the keyboard, focus comes back to the pencil after the save.
    await page.locator(pencil(older)).focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("#edit-dialog")).toBeVisible();
    await page.locator("#edit-note").fill("travel home, long drive");
    await page.locator("#edit-weight").press("Enter");
    await expect(page.locator("#edit-dialog")).toBeHidden();
    await expect.poll(async () => (await store.run(USER_ID)).log.entries.find(entry => entry.date === older)?.note).toBe("travel home, long drive");
    await expect(page.locator("#note-search")).toHaveValue("travel");
    await expect(status(page)).toHaveText("2 notes match “travel”");
    await expect(page.locator('#entry-table tr.note-row[data-edit="' + older + '"]')).toHaveText(/long drive/);
    await expect(page.locator(pencil(older))).toBeFocused();
    expect((await readTable(page)).flatMap(group => group.rows.map(row => row.date))).toEqual([newer, older]);
  });

  test("deleting it from its pencil keeps the filter, moves focus along the filtered rows, and Undo brings it back", async ({ page, store }) => {
    store.seed(USER_ID, NOTES_LOG);
    await openLog(page);
    await page.locator("#note-search").fill("travel");
    const [newer, older] = TRAVEL;
    await page.locator(pencil(newer)).focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("#edit-dialog")).toBeVisible();
    await page.locator("#delete-entry").click();
    await page.locator("#confirm-delete").click();
    await expect(page.locator("#edit-dialog")).toBeHidden();
    await expect(page.locator(pencil(newer))).toHaveCount(0);
    await expect(status(page)).toHaveText("1 note matches “travel”");
    // The next older row of the filtered table, not of the whole log.
    await expect(page.locator(pencil(older))).toBeFocused();
    await expect.poll(async () => (await store.run(USER_ID)).log.entries.some(entry => entry.date === newer)).toBe(false);
    await page.locator("#toast-actions").getByRole("button", { name: "Undo" }).click();
    await expect(status(page)).toHaveText("2 notes match “travel”");
    await expect(page.locator(pencil(newer))).toBeFocused();
    await expect(page.locator("#note-search")).toHaveValue("travel");
  });

  test("a note changed so it no longer matches leaves the table, and focus goes to Clear", async ({ page, store }) => {
    store.seed(USER_ID, NOTES_LOG);
    await openLog(page);
    await page.locator("#note-search").fill("cafe");
    await page.locator(pencil(CAFE[0])).focus();
    await page.keyboard.press("Enter");
    await page.locator("#edit-note").fill("Dinner out");
    await page.locator("#edit-note").press("Enter");
    await expect(page.locator("#edit-dialog")).toBeHidden();
    await expect(status(page)).toHaveText("No notes match “cafe”.");
    await expect(page.locator("#note-filter-clear")).toBeFocused();
  });
});

test("the overview's recent entries are never filtered, and signing out clears the filter", async ({ page, store }) => {
  store.seed(USER_ID, NOTES_LOG);
  await openLog(page);
  await page.locator("#notes-only").check();
  await page.locator("#note-search").fill("travel");
  await expectTable(page, tableRows(NOTES_LOG, 0, TRAVEL));
  await page.goto("/#overview");
  await expect(page.locator("#overview-view")).toBeVisible();
  await expect(page.locator("#note-filter")).toBeHidden();
  const recent = tableRows(NOTES_LOG, 0).flatMap(group => group.rows).slice(0, RECENT);
  await expect.poll(() => readTable(page).then(groups => groups.flatMap(group => group.rows))).toEqual(recent);
  // Back on the log, in the same page, the filter is still on.
  await page.goto("/#weight-log");
  await expectTable(page, tableRows(NOTES_LOG, 0, TRAVEL));
  await page.goto("/#settings");
  await page.locator("#sign-out").click();
  await expect(page.locator("#sign-in")).toBeVisible();
  await expect(page.locator("#note-search")).toHaveValue("");
  await expect(page.locator("#notes-only")).not.toBeChecked();
  // The status line, which quoted the search, goes too.
  await expect(status(page)).toHaveText("");
  await expect(page.locator("#note-filter")).toBeHidden();
  await page.evaluate(() => window.__fakeClerkSignIn());
  await openLog(page);
  await expect(page.locator("#note-filter")).toBeVisible();
  await expect(status(page)).toHaveText("");
  await expectTable(page, tableRows(NOTES_LOG, 0));
});

test("changing the weight unit redraws the filtered rows in it", async ({ page, store }) => {
  store.seed(USER_ID, NOTES_LOG);
  await openLog(page);
  await page.locator("#notes-only").check();
  await expectTable(page, tableRows(NOTES_LOG, 0, NOTED, "kg"));
  for (const unit of ["lb", "st"]) {
    await chooseUnit(page, unit);
    await page.goto("/#weight-log");
    await expect(page.locator("#notes-only")).toBeChecked();
    await expectTable(page, tableRows(NOTES_LOG, 0, NOTED, unit));
    await page.locator("#next-page").click();
    await expectTable(page, tableRows(NOTES_LOG, 1, NOTED, unit));
  }
});

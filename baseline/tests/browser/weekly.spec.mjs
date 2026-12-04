import { calculateTrend, dateOf, dayOf, formatAmount, goalProgress, normalizeState, prettyDate, weeklyReports, weightParts } from "../../dist/model.mjs";
import { WEEK_ROWS, weekEntries, weekName } from "../../dist/log-views.mjs";
import { TODAY, USER_ID, expect, seededLog, test, violations } from "./fixtures.mjs";

// The milestones a report lists. These logs have one goal, so they're all its.
const indicesOf = report => report.milestones.flatMap(group => group.indices);

// The Log's weekly summary (#weekly-summary): Monday-to-Sunday weeks, newest
// first, each with its figures, the runs of weeks without weigh-ins, the
// milestones reached, and Show all past the newest WEEK_ROWS entries. Every
// expected figure is worked out here in Node with model.mjs, as app.mjs works
// it out (see showWeeks), and is checked as numbers. TODAY is a Monday.

// Weigh-ins of `weightOn(n)` kg on each day from `first` through `last`, with
// n counting from 0 on `first`.
function between(first, last, weightOn) {
  const entries = [];
  for (let day = dayOf(first); day <= dayOf(last); day++) entries.push({ date: dateOf(day), weight: Math.round(weightOn(day - dayOf(first)) * 100) / 100 });
  return entries;
}

const logOf = (entries, extra = {}) => ({ ...seededLog(0), entries, ...extra });

// Daily weigh-ins from Monday 10 Aug through today, losing about 0.45 kg a
// week, with none in the three weeks from Monday 26 Oct to Sunday 15 Nov.
// With a goal of 80 kg from 86 kg in 6 milestones, the average reaches them
// over the weeks. 19 weeks, of which 3 share a line, make 17 entries.
const DRIFT = n => 86 - n * 0.065 + (n % 3 === 0 ? 0.4 : n % 3 === 1 ? -0.2 : 0);
const WEEKS_LOG = logOf([...between("2026-08-10", "2026-10-25", DRIFT), ...between("2026-11-16", TODAY, n => DRIFT(n + 98))], {
  goal: { weight: 80, startDate: "2026-08-10", startWeight: 86, rate: null, milestones: 6 }
});

// Two weeks across the new year, then nothing until today.
const NEW_YEAR_LOG = logOf([...between("2025-12-24", "2026-01-03", n => 84 - n * 0.1), { date: TODAY, weight: 82 }]);

// The numbers in a text, with their signs: ["−0.4"] from "−0.4kg/wk".
const NUMBERS = /[−+]?\d+(?:\.\d+)?/g;
const figures = (kg, unit) => weightParts(kg, unit).map(([number]) => number);
const signed = (kg, unit) => (kg < 0 ? "−" : kg > 0 ? "+" : "") + formatAmount(kg, unit).split(" ")[0];

// What the weekly summary lists for `log`, newest first: each week with
// weigh-ins (or milestones) as its figures, and each run of weeks without as
// its line (see weekEntries).
function weekItems(log, unit = log.units.weight) {
  const { entries, goal } = normalizeState(log);
  const reports = weeklyReports(entries, TODAY, unit, goal);
  const progress = goalProgress(goal, calculateTrend(entries, TODAY).current?.average, unit);
  return weekEntries(reports, TODAY).map(entry => entry.kind === "gap" ? { gapText: entry.text } : weekShown(entry.report, unit, progress));
}

function weekShown(report, unit, progress) {
  const shown = {
    heading: weekName(report, TODAY),
    count: [String(report.count)],
    partial: report.partial,
    figures: null,
    milestones: report.milestones.length ? milestonesShown(indicesOf(report), progress.milestones.length) : null
  };
  if (report.count) {
    const { start, end, change, rate, low } = report;
    const trend = !rate ? { numbers: [], missing: "Not enough weigh-ins", unclear: false }
      : rate.state === "steady" ? { numbers: [], missing: null, unclear: false }
      : { numbers: [signed(rate.perWeek, unit)], missing: null, unclear: rate.state === "unclear" };
    shown.figures = [
      { label: "Start average", numbers: figures(start.average, unit), note: start.date === dateOf(dayOf(report.first) - 1) ? null : prettyDate(start.date), missing: null, unclear: false },
      { label: "End average", numbers: figures(end.average, unit), note: end.date === report.through ? null : prettyDate(end.date), missing: null, unclear: false },
      { label: "Change", ...change === null ? { numbers: [], missing: "Not enough weigh-ins" } : { numbers: [signed(change, unit)], missing: null }, note: null, unclear: false },
      { label: "Weekly trend (last 3 weeks)", ...trend, note: null },
      { label: "Lowest weigh-in", numbers: figures(low.weight, unit), note: prettyDate(low.date), missing: null, unclear: false }
    ];
  }
  return shown;
}

// A milestone note's numbers: the first and last milestone and how many there
// are, and whether the goal itself was reached (see milestoneNote).
function milestonesShown(indices, count) {
  const goal = indices.at(-1) === count;
  const steps = goal ? indices.slice(0, -1) : indices;
  return { numbers: steps.length ? [String(steps[0]), ...steps.length > 1 ? [String(steps.at(-1))] : [], String(count)] : [], goal };
}

// The weekly summary as the page shows it, in the same shape as weekItems.
function readWeeks(page) {
  return page.locator("#week-list").evaluate((list, source) => {
    const numbersIn = text => text.match(new RegExp(source, "g")) ?? [];
    return [...list.children].map(item => {
      if (item.classList.contains("month-gap")) return { gapText: item.textContent };
      const detail = item.querySelector(".month-detail").textContent;
      const note = item.querySelector(".month-note");
      const figures = item.querySelector(".month-figures");
      return {
        heading: item.querySelector("h3").textContent,
        count: numbersIn(detail),
        partial: detail.startsWith("Partial week · "),
        figures: figures && [...figures.querySelectorAll(".fact")].map(fact => {
          const value = fact.querySelector(".fact-value");
          const empty = value.querySelector('[aria-hidden="true"]')?.textContent === "—";
          return {
            label: fact.querySelector("dt").textContent,
            numbers: numbersIn(value.textContent),
            note: fact.querySelector(".fact-note")?.textContent ?? null,
            missing: empty ? value.querySelector(".sr-only").textContent : null,
            unclear: Boolean(value.querySelector(".unclear-mark"))
          };
        }),
        milestones: note && { numbers: numbersIn(note.textContent.replace(/your goal of .*/, "")), goal: note.textContent.includes("your goal of ") }
      };
    });
  }, NUMBERS.source);
}

async function expectWeeks(page, expected) {
  await expect(page.locator("#week-list")).toBeVisible();
  await expect.poll(() => readWeeks(page).then(items => items.length)).toBe(expected.length);
  expect(await readWeeks(page)).toEqual(expected);
}

async function chooseUnit(page, unit) {
  await page.goto("/#settings");
  await expect(page.locator("#settings-view")).toBeVisible();
  const button = page.locator(`#settings-weight-units [data-unit="${unit}"]`);
  await button.click();
  await expect(button).toHaveAttribute("aria-pressed", "true");
}

const expectNoSideScroll = async page => {
  const { scrollWidth, clientWidth } = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth }));
  expect(scrollWidth, "the page scrolls sideways").toBeLessThanOrEqual(clientWidth);
};

test.afterEach(async ({ page, problems }) => {
  expect(await violations(page)).toEqual([]);
  expect(problems.reports).toEqual([]);
  expect(problems.errors).toEqual([]);
  expect(problems.consoleErrors).toEqual([]);
});

test("#weekly-summary opens the Log on Weekly summary, newest week first, the newest 12 until Show all", async ({ page, store }) => {
  const items = weekItems(WEEKS_LOG);
  expect(items.length).toBe(17);
  expect(items[0]).toMatchObject({ heading: "Dec 14–20", partial: true, count: ["1"] });
  expect(items.filter(item => item.gapText)).toEqual([{ gapText: "No weigh-ins for 3 weeks, Oct 26 – Nov 15." }]);
  expect(items.slice(1).every(item => item.gapText || !item.partial)).toBe(true);
  // The goal's milestones, and the goal, land in the weeks the average first reached them.
  const { entries, goal } = normalizeState(WEEKS_LOG);
  expect(weeklyReports(entries, TODAY, "kg", goal).flatMap(indicesOf).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6]);
  expect(items.filter(item => item.milestones?.goal)).toHaveLength(1);
  store.seed(USER_ID, WEEKS_LOG);
  await page.goto("/#weekly-summary");
  await expect(page.locator("#weeks")).toBeVisible();
  await expect(page).toHaveTitle("Weekly summary · Baseline");
  await expect(page.locator("#weeks-link")).toHaveAttribute("aria-current", "page");
  await expect(page.locator("#months-link")).not.toHaveAttribute("aria-current", /.*/);
  await expect(page.locator("#entries-link")).not.toHaveAttribute("aria-current", /.*/);
  await expect(page.locator("#log-link")).toHaveAttribute("aria-current", "page");
  await expect(page.locator("#months")).toBeHidden();
  await expect(page.locator("#entries")).toBeHidden();
  await expect(page.locator("#weeks-empty")).toBeHidden();
  // The note says the trend isn't the week's own change.
  await expect(page.locator("#weeks-note")).toBeVisible();
  await expect(page.locator("#weeks-note")).toContainText("21 days");
  await expect(page.locator("#weeks-note")).toContainText("not the week alone");

  await expectWeeks(page, items.slice(0, WEEK_ROWS));
  const more = page.locator("#weeks-more");
  await expect(more).toHaveText("Show all 17");
  await expect(more).toHaveAttribute("aria-expanded", "false");
  await expect(more).toHaveAttribute("aria-controls", "week-list");
  await more.click();
  await expectWeeks(page, items);
  await expect(more).toHaveText("Show fewer");
  await expect(more).toHaveAttribute("aria-expanded", "true");
  await expectNoSideScroll(page);
  await more.click();
  await expectWeeks(page, items.slice(0, WEEK_ROWS));
});

test("the Log's tabs reach the weekly summary by keyboard, and Show all works from the keyboard", async ({ page, store }) => {
  store.seed(USER_ID, WEEKS_LOG);
  await page.goto("/#weight-log");
  await expect(page.locator("#entries")).toBeVisible();
  await page.locator("#entries-link").focus();
  await page.keyboard.press("Tab");
  await expect(page.locator("#months-link")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.locator("#weeks-link")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/#weekly-summary$/);
  await expect(page.locator("#weeks")).toBeVisible();
  await expect(page.locator("#weeks-link")).toHaveAttribute("aria-current", "page");
  await page.locator("#weeks-more").focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#weeks-more")).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator("#week-list > li")).toHaveCount(17);
  // Back to the monthly summary and again: the list starts short again.
  await page.goto("/#monthly-summary");
  await expect(page.locator("#months")).toBeVisible();
  await expect(page.locator("#months-link")).toHaveAttribute("aria-current", "page");
  await page.goto("/#weekly-summary");
  await expect(page.locator("#week-list > li")).toHaveCount(WEEK_ROWS);
});

test("a week across the new year names both years, and a run of weeks without weigh-ins shares a line", async ({ page, store }) => {
  const items = weekItems(NEW_YEAR_LOG);
  expect(items.map(item => item.heading ?? item.gapText)).toEqual([
    "Dec 14–20", "No weigh-ins for 49 weeks, Jan 5 – Dec 13.", "Dec 29, 2025 – Jan 4, 2026", "Dec 22–28, 2025"
  ]);
  // The week of the new year starts on the Sunday before, at the end of the one before it.
  expect(items[2].figures[0].note).toBe(null);
  expect(items[2].figures[0].numbers).toEqual(items[3].figures[1].numbers);
  // Today's weigh-in comes long after the last, so its week starts and ends with it.
  expect(items[0].figures[2]).toMatchObject({ numbers: [], missing: "Not enough weigh-ins" });
  store.seed(USER_ID, NEW_YEAR_LOG);
  await page.goto("/#weekly-summary");
  await expect(page.locator("#weeks")).toBeVisible();
  await expectWeeks(page, items);
  await expect(page.locator("#weeks-more")).toBeHidden();
});

test("an empty log shows its empty line, and no weeks, note or Show all", async ({ page, store }) => {
  store.seed(USER_ID, logOf([]));
  await page.goto("/#weekly-summary");
  await expect(page.locator("#weeks")).toBeVisible();
  await expect(page.locator("#weeks-empty")).toBeVisible();
  await expect(page.locator("#week-list")).toBeHidden();
  await expect(page.locator("#weeks-note")).toBeHidden();
  await expect(page.locator("#weeks-more")).toBeHidden();
});

test("changing the weight unit redraws the weekly summary in it", async ({ page, store }) => {
  store.seed(USER_ID, WEEKS_LOG);
  for (const unit of ["lb", "st", "kg"]) {
    await chooseUnit(page, unit);
    await page.goto("/#weekly-summary");
    await expect(page.locator("#weeks")).toBeVisible();
    await expectWeeks(page, weekItems(WEEKS_LOG, unit).slice(0, WEEK_ROWS));
  }
});

test("signing out empties the weekly and monthly summaries, so no figures stay on the page", async ({ page, store }) => {
  store.seed(USER_ID, WEEKS_LOG);
  await page.goto("/#monthly-summary");
  await expect(page.locator("#month-list > li").first()).toBeVisible();
  await page.goto("/#weekly-summary");
  await expect(page.locator("#week-list > li")).toHaveCount(WEEK_ROWS);
  await page.goto("/#settings");
  await expect(page.locator("#settings-view")).toBeVisible();
  await page.locator("#sign-out").click();
  await expect(page.locator("#sign-in")).toBeVisible();
  await expect(page.locator("#week-list > li")).toHaveCount(0);
  await expect(page.locator("#month-list > li")).toHaveCount(0);
});

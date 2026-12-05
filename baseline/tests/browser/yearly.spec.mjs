import { FORECAST_CHART_MAX_DAYS, calculateTrend, dateOf, dayOf, forecastReach, forecastTrend, formatAmount, goalProgress, goalsOf, normalizeState, prettyDate, weightParts, yearlyReports } from "../../dist/model.mjs";
import { yearEntries } from "../../dist/log-views.mjs";
import { rangeStart, sparklineView } from "../../dist/chart.mjs";
import { logCacheKeyFor } from "../../dist/account.mjs";
import { TODAY, USER_ID, expect, seededLog, test, violations } from "./fixtures.mjs";

// The milestones a report lists. These logs have one goal, so they're all its.
const indicesOf = report => report.milestones.flatMap(group => group.indices);

// The Log's yearly summary (#yearly-summary): calendar years, newest first,
// each with its start, end, change, low, milestones and small chart of its
// 10-day average, and the runs of years without weigh-ins on one line. Then the chart's 1Y range. Every expected
// figure is worked out here in Node with model.mjs, as app.mjs works it out
// (see showYears and drawChart), and is checked as numbers.

// Weigh-ins of `weightOn(n)` kg every `every` days from `first` through
// `last`, with n counting days from 0 on `first`.
function between(first, last, weightOn, every = 1) {
  const entries = [];
  for (let day = dayOf(first); day <= dayOf(last); day += every) entries.push({ date: dateOf(day), weight: Math.round(weightOn(day - dayOf(first)) * 100) / 100 });
  return entries;
}

const logOf = (entries, extra = {}) => ({ ...seededLog(0), entries, ...extra });

// Every other day from 1 Mar to 31 Dec 2023, none in 2024, then daily from 10
// Jan 2025 through today, losing about 4 kg a year. With a goal of 80 kg from
// 92 kg in 6 milestones, the average reaches some of them in each year.
const DRIFT = n => 92 - n * 0.011 + (n % 3 === 0 ? 0.3 : n % 3 === 1 ? -0.2 : 0);
const YEARS_LOG = logOf([
  ...between("2023-03-01", "2023-12-31", DRIFT, 2),
  ...between("2025-01-10", TODAY, n => DRIFT(n + dayOf("2025-01-10") - dayOf("2023-03-01")))
], { goal: { weight: 80, startDate: "2023-03-01", startWeight: 92, rate: null, milestones: 6 } });

// The numbers in a text, with their signs: ["−3.7"] from "−3.7kg".
const NUMBERS = /[−+]?\d+(?:\.\d+)?/g;
const figures = (kg, unit) => weightParts(kg, unit).map(([number]) => number);
const signed = (kg, unit) => (kg < 0 ? "−" : kg > 0 ? "+" : "") + formatAmount(kg, unit).split(" ")[0];

// What the yearly summary lists for `log`, newest first: each year with
// weigh-ins (or milestones) as its figures, and each run of years without as
// its line (see yearEntries).
function yearItems(log, unit = log.units.weight) {
  const state = normalizeState(log);
  const { entries, goal } = state;
  const reports = yearlyReports(entries, TODAY, unit, goalsOf(state));
  const trend = calculateTrend(entries, TODAY);
  const progress = goalProgress(goal, trend.current?.average, unit);
  return yearEntries(reports).map(entry => entry.kind === "gap" ? { gapText: entry.text } : {
    ...yearShown(entry.report, unit, progress),
    spark: sparkShown(entry.report.count ? sparklineView(trend.days, { first: entry.report.first, through: entry.report.through, goals: goalsOf(state) }) : null)
  });
}

// A year's small chart as the page draws it from `view` (see sparklineView
// in chart.mjs, and sparkline in app.mjs), or null for none.
function sparkShown(view) {
  if (!view) return null;
  return {
    hidden: "true",
    focusable: "false",
    viewBox: view.viewBox,
    pieces: view.pieces.map(piece => [piece.thin, piece.d]),
    points: view.points.map(point => [point.thin, point.cx, point.cy]),
    end: [view.end.cx, view.end.cy],
    goals: view.goals.map(goal => [goal.x1, goal.x2, goal.y, goal.y]),
    ranges: view.ranges.map(range => [range.x, range.y, range.width, range.height])
  };
}

function yearShown(report, unit, progress) {
  // A date beside a figure has its year only when it's not the card's.
  const note = date => date.slice(0, 4) === report.year ? prettyDate(date) : prettyDate(date, "full");
  const shown = {
    heading: report.year,
    count: [String(report.count)],
    partial: report.partial,
    figures: null,
    milestones: report.milestones.length ? milestonesShown(indicesOf(report), progress.milestones.length) : null
  };
  if (report.count) {
    const { start, end, change, low } = report;
    shown.figures = [
      { label: "Start average", numbers: figures(start.average, unit), note: start.date === dateOf(dayOf(report.first) - 1) ? null : note(start.date), missing: null },
      { label: "End average", numbers: figures(end.average, unit), note: end.date === report.through ? null : note(end.date), missing: null },
      { label: "Change", ...change === null ? { numbers: [], missing: "Not enough weigh-ins" } : { numbers: [signed(change, unit)], missing: null }, note: null },
      { label: "Lowest weigh-in", numbers: figures(low.weight, unit), note: note(low.date), missing: null }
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

// The yearly summary as the page shows it, in the same shape as yearItems.
function readYears(page) {
  return page.locator("#year-list").evaluate((list, source) => {
    const numbersIn = text => text.match(new RegExp(source, "g")) ?? [];
    const numbers = (node, names) => names.map(name => Number(node.getAttribute(name)));
    const spark = chart => chart && {
      hidden: chart.getAttribute("aria-hidden"),
      focusable: chart.getAttribute("focusable"),
      viewBox: chart.getAttribute("viewBox"),
      pieces: [...chart.querySelectorAll("path.spark-avg")].map(path => [path.classList.contains("is-thin"), path.getAttribute("d")]),
      points: [...chart.querySelectorAll("circle.spark-single")].map(dot => [dot.classList.contains("is-thin"), ...numbers(dot, ["cx", "cy"])]),
      end: numbers(chart.querySelector("circle.spark-end"), ["cx", "cy"]),
      goals: [...chart.querySelectorAll("line.spark-goal")].map(line => numbers(line, ["x1", "x2", "y1", "y2"])),
      ranges: [...chart.querySelectorAll("rect.spark-goal-range")].map(rect => numbers(rect, ["x", "y", "width", "height"]))
    };
    return [...list.children].map(item => {
      // A gap line has no chart.
      if (item.classList.contains("month-gap")) return item.querySelector("svg") ? { gapText: item.textContent, charts: item.querySelectorAll("svg").length } : { gapText: item.textContent };
      const detail = item.querySelector(".month-detail").textContent;
      const note = item.querySelector(".month-note");
      const figures = item.querySelector(".month-figures");
      return {
        heading: item.querySelector("h3").textContent,
        count: numbersIn(detail),
        partial: detail.startsWith("Year so far · "),
        figures: figures && [...figures.querySelectorAll(".fact")].map(fact => {
          const value = fact.querySelector(".fact-value");
          const empty = value.querySelector('[aria-hidden="true"]')?.textContent === "—";
          return {
            label: fact.querySelector("dt").textContent,
            numbers: numbersIn(value.textContent),
            note: fact.querySelector(".fact-note")?.textContent ?? null,
            missing: empty ? value.querySelector(".sr-only").textContent : null
          };
        }),
        milestones: note && { numbers: numbersIn(note.textContent.replace(/your goal of .*/, "")), goal: note.textContent.includes("your goal of ") },
        // The small chart sits in the head, under the dates, and is the card's only one.
        spark: item.querySelectorAll("svg").length > 1 ? "more than one chart" : spark(item.querySelector(".month-head > svg.month-spark"))
      };
    });
  }, NUMBERS.source);
}

async function expectYears(page, expected) {
  await expect(page.locator("#year-list")).toBeVisible();
  await expect.poll(() => readYears(page).then(items => items.length)).toBe(expected.length);
  expect(await readYears(page)).toEqual(expected);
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

// The day the chart announces, from its sentence that starts with a date.
async function announcedDay(page) {
  const text = await page.locator("#chart-announce").textContent();
  const day = new Date(Date.parse(text.split(". ")[0]));
  expect(Number.isNaN(day.getTime()), "the announcement starts with a date: " + text).toBe(false);
  return [day.getFullYear(), day.getMonth() + 1, day.getDate()].map(part => String(part).padStart(2, "0")).join("-");
}

async function pressOnChart(page, key) {
  const announce = page.locator("#chart-announce");
  const before = await announce.textContent();
  await page.keyboard.press(key);
  await expect(announce).not.toHaveText(before);
  return announcedDay(page);
}

test.afterEach(async ({ page, problems }) => {
  expect(await violations(page)).toEqual([]);
  expect(problems.reports).toEqual([]);
  expect(problems.errors).toEqual([]);
  expect(problems.consoleErrors).toEqual([]);
});

test("#yearly-summary opens the Log on Yearly summary, newest year first, with a gap line for a year without weigh-ins", async ({ page, store }) => {
  const items = yearItems(YEARS_LOG);
  expect(items.map(item => item.heading ?? item.gapText)).toEqual(["2026", "2025", "No weigh-ins in 2024.", "2023"]);
  expect(items[0]).toMatchObject({ partial: true });
  expect(items.slice(1).every(item => item.gapText || !item.partial)).toBe(true);
  // 2025 starts at its first weigh-in, since 2023's last average doesn't reach 31 Dec 2024, and 2026 on 31 Dec 2025.
  expect(items[1].figures[0].note).toBe("Jan 10");
  expect(items[0].figures[0].note).toBe(null);
  expect(items[0].figures[0].numbers).toEqual(items[1].figures[1].numbers);
  // The goal's milestones land in more than one year, and the 2023 log starts at its first weigh-in.
  expect(items.filter(item => item.milestones).length).toBeGreaterThanOrEqual(2);
  expect(items[3].figures[0].note).toBe("Mar 1");
  // No year shows a weekly trend.
  expect(items.every(item => !item.figures || item.figures.length === 4)).toBe(true);
  store.seed(USER_ID, YEARS_LOG);
  await page.goto("/#yearly-summary");
  await expect(page.locator("#years")).toBeVisible();
  await expect(page).toHaveTitle("Yearly summary · Baseline");
  await expect(page.locator("#years-link")).toHaveAttribute("aria-current", "page");
  for (const other of ["#entries-link", "#months-link", "#weeks-link"]) await expect(page.locator(other)).not.toHaveAttribute("aria-current", /.*/);
  await expect(page.locator("#log-link")).toHaveAttribute("aria-current", "page");
  for (const other of ["#entries", "#months", "#weeks", "#years-empty"]) await expect(page.locator(other)).toBeHidden();
  await expect(page.locator("#years-note")).toBeVisible();
  await expectYears(page, items);
  await expect(page.locator("#year-list .month-figures dt", { hasText: /trend/i })).toHaveCount(0);
  await expectNoSideScroll(page);
});

test("the Log's tabs reach the yearly summary by keyboard", async ({ page, store }) => {
  store.seed(USER_ID, YEARS_LOG);
  await page.goto("/#weight-log");
  await expect(page.locator("#entries")).toBeVisible();
  await page.locator("#weeks-link").focus();
  await page.keyboard.press("Tab");
  await expect(page.locator("#years-link")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/#yearly-summary$/);
  await expect(page.locator("#years")).toBeVisible();
  await expect(page.locator("#years-link")).toHaveAttribute("aria-current", "page");
  await expect(page.locator("#year-list > li")).toHaveCount(4);
  await expectNoSideScroll(page);
});

test("an empty log shows its empty line, and no years or note", async ({ page, store }) => {
  store.seed(USER_ID, logOf([]));
  await page.goto("/#yearly-summary");
  await expect(page.locator("#years")).toBeVisible();
  await expect(page.locator("#years-empty")).toBeVisible();
  await expect(page.locator("#year-list")).toBeHidden();
  await expect(page.locator("#years-note")).toBeHidden();
});

test("changing the weight unit redraws the yearly summary in it", async ({ page, store }) => {
  store.seed(USER_ID, YEARS_LOG);
  for (const unit of ["lb", "st", "kg"]) {
    await chooseUnit(page, unit);
    await page.goto("/#yearly-summary");
    await expect(page.locator("#years")).toBeVisible();
    await expectYears(page, yearItems(YEARS_LOG, unit));
    // The small charts keep their shape, the same paths, in every unit.
    expect(yearItems(YEARS_LOG, unit).map(item => item.spark)).toEqual(yearItems(YEARS_LOG, "kg").map(item => item.spark));
  }
});

test("signing out empties the yearly summary, so no figures stay on the page", async ({ page, store }) => {
  store.seed(USER_ID, YEARS_LOG);
  await page.goto("/#yearly-summary");
  await expect(page.locator("#year-list > li")).toHaveCount(4);
  await expect(page.locator("#year-list svg.month-spark")).toHaveCount(3);
  await page.goto("/#settings");
  await expect(page.locator("#settings-view")).toBeVisible();
  await page.locator("#sign-out").click();
  await expect(page.locator("#sign-in")).toBeVisible();
  await expect(page.locator("#year-list > li")).toHaveCount(0);
  await expect(page.locator("#year-list svg")).toHaveCount(0);
});

test("signing out still clears this device's copy of the log when the page is an older one without the yearly list", async ({ page, store }) => {
  store.seed(USER_ID, YEARS_LOG);
  await page.goto("/#weight-log");
  await expect(page.locator("#entries")).toBeVisible();
  const cached = () => page.evaluate(key => localStorage.getItem(key), logCacheKeyFor(USER_ID));
  await expect.poll(cached).not.toBe(null);
  // As when the service worker serves an index.html cached before this list existed.
  await page.evaluate(() => document.getElementById("year-list").remove());
  await page.goto("/#settings");
  await expect(page.locator("#settings-view")).toBeVisible();
  await page.locator("#sign-out").click();
  await expect(page.locator("#sign-in")).toBeVisible();
  expect(await cached()).toBe(null);
});

// YEARS_LOG with a goal to stay around 84 kg from 1 June 2026, and one
// weigh-in in 2022, a year with one day to draw.
const AROUND_LOG = logOf([{ date: "2022-06-01", weight: 93 }, ...YEARS_LOG.entries], { goal: { weight: 84, startDate: "2026-06-01", startWeight: 88, rate: null, milestones: 4, stay: "around", stayRange: 1 } });

test("each year with two days to draw has a small chart of its average, with the goal's line once it has started and when it's near", async ({ page, store }) => {
  const items = yearItems(YEARS_LOG);
  // 2026, 2025 and 2023 have a chart, and the line for 2024 has none. The
  // goal (80 kg from March 2023) is near enough to draw in 2026 and 2025, as
  // the average nears it, and too far below 2023's averages.
  expect(items.map(item => item.gapText ? "gap" : [Boolean(item.spark), item.spark?.goals.length, item.spark?.ranges.length])).toEqual([[true, 1, 0], [true, 1, 0], "gap", [true, 0, 0]]);
  // A whole past year runs to its right edge on December 31, and the year so
  // far runs through today, so its weigh-in today is at the right edge too.
  expect(items[1].spark.end[0]).toBe(175);
  expect(items[0].spark.end[0]).toBe(175);
  // 2025 starts at its first weigh-in, 10 January, so its line starts there and not at the left edge.
  expect(Number(items[1].spark.pieces[0][1].match(/^M([\d.]+)/)[1])).toBeGreaterThan(3 + 4);
  // 2023's every-other-day line is dashed until its average rests on 4 weigh-ins.
  expect(items[3].spark.pieces.map(([thin]) => thin)).toEqual([true, false]);
  store.seed(USER_ID, YEARS_LOG);
  await page.goto("/#yearly-summary");
  await expect(page.locator("#years")).toBeVisible();
  await expectYears(page, items);
  await expect(page.locator("#year-list svg.month-spark")).toHaveCount(3);
  await expect(page.locator('#year-list svg.month-spark:not([aria-hidden="true"])')).toHaveCount(0);
  await expect(page.locator("#year-list li.month-gap svg")).toHaveCount(0);
  await expect(page.locator("#year-list .spark-goal")).toHaveCount(2);
  await expect(page.locator("#years-note")).toContainText("small chart");
  await expectNoSideScroll(page);
  // At the narrowest phone width, nothing scrolls sideways either.
  await page.setViewportSize({ width: 360, height: 780 });
  await expect(page.locator("#year-list svg.month-spark")).toHaveCount(3);
  await expectNoSideScroll(page);
});

test("a goal set partway through a year draws from that day with its band, not in the years before, and a year with one day to draw has no chart", async ({ page, store }) => {
  const items = yearItems(AROUND_LOG);
  expect(items.map(item => item.heading ?? "gap")).toEqual(["2026", "2025", "gap", "2023", "2022"]);
  // 2026 has the goal's line and band from June 1; 2025 ended before it.
  expect(items.map(item => item.gapText ? "gap" : [Boolean(item.spark), item.spark?.goals.length ?? 0, item.spark?.ranges.length ?? 0])).toEqual([[true, 1, 1], [true, 0, 0], "gap", [true, 0, 0], [false, 0, 0]]);
  expect(items[0].spark.goals[0][0]).toBeGreaterThan(3 + (175 - 3) * 0.4);
  expect(items[0].spark.ranges[0][0]).toBe(items[0].spark.goals[0][0]);
  expect(items[4].count).toEqual(["1"]);
  store.seed(USER_ID, AROUND_LOG);
  await page.goto("/#yearly-summary");
  await expect(page.locator("#years")).toBeVisible();
  await expectYears(page, items);
  await expect(page.locator("#year-list svg.month-spark")).toHaveCount(3);
  await expect(page.locator("#year-list .spark-goal")).toHaveCount(1);
  await expect(page.locator("#year-list .spark-goal-range")).toHaveCount(1);
  // A goal to stay at it has its line and no band.
  const at = { ...AROUND_LOG, goal: { ...AROUND_LOG.goal, stay: "at" } };
  store.seed(USER_ID, at);
  await page.reload();
  await expect(page.locator("#years")).toBeVisible();
  await expectYears(page, yearItems(at));
  await expect(page.locator("#year-list .spark-goal")).toHaveCount(1);
  await expect(page.locator("#year-list .spark-goal-range")).toHaveCount(0);
  // Without a goal, no year has a goal line.
  const none = { ...AROUND_LOG, goal: null };
  store.seed(USER_ID, none);
  await page.reload();
  await expect(page.locator("#years")).toBeVisible();
  await expectYears(page, yearItems(none));
  await expect(page.locator("#year-list .spark-goal")).toHaveCount(0);
  await expect(page.locator("#year-list svg.month-spark")).toHaveCount(3);
});

test("past goals draw over their own dates: one line in a year inside a past goal, and two in the year it handed over", async ({ page, store }) => {
  // 83 kg to stay around from March 2023 through 1 June 2026, then 80 kg from
  // 1 June 2026. 2023 is too far above both.
  const log = {
    ...YEARS_LOG,
    goal: { weight: 80, startDate: "2026-06-01", startWeight: 84, rate: null, milestones: 4 },
    pastGoals: [{ id: "goal-first", weight: 83, startDate: "2023-03-01", startWeight: 92, rate: null, milestones: 6, stay: "around", stayRange: 1, endDate: "2026-06-01" }]
  };
  const items = yearItems(log);
  // 2026, 2025, the line for 2024, and 2023.
  expect(items.map(item => item.gapText ? "gap" : [item.spark.goals.length, item.spark.ranges.length])).toEqual([[2, 1], [1, 1], "gap", [0, 0]]);
  // 2026's two lines meet on June 1, and the past goal's band ends there.
  const [past, now] = items[0].spark.goals;
  expect(past[0]).toBe(3);
  expect(past[1]).toBe(now[0]);
  expect(now[1]).toBe(175);
  expect(past[2]).not.toBe(now[2]);
  expect(items[0].spark.ranges[0][0] + items[0].spark.ranges[0][2]).toBeCloseTo(past[1], 2);
  // 2025 is the past goal's alone, across the whole year.
  expect(items[1].spark.goals[0].slice(0, 2)).toEqual([3, 175]);
  store.seed(USER_ID, log);
  await page.goto("/#yearly-summary");
  await expect(page.locator("#years")).toBeVisible();
  await expect(page.locator("#year-list svg.month-spark")).toHaveCount(3);
  // The charts, as numbers.
  expect((await readYears(page)).map(item => item.spark ?? null)).toEqual(items.map(item => item.spark ?? null));
  const cards = page.locator("#year-list li.month");
  await expect(cards.nth(0).locator(".spark-goal")).toHaveCount(2);
  await expect(cards.nth(1).locator(".spark-goal")).toHaveCount(1);
  await expect(cards.nth(2).locator(".spark-goal")).toHaveCount(0);
  await expect(page.locator("#year-list .spark-goal-range")).toHaveCount(2);
});

test("the chart's 1Y range shows the last 365 days through today, with dates that don't overlap and the forecast capped", async ({ page, store }) => {
  store.seed(USER_ID, YEARS_LOG);
  const { entries } = normalizeState(YEARS_LOG);
  const trend = calculateTrend(entries, TODAY);
  const first = dateOf(rangeStart(trend, "365", TODAY));
  expect(first).toBe(dateOf(dayOf(TODAY) - 364));
  await page.goto("/");
  await expect(page.locator("#hero")).toBeVisible();
  const year = page.locator('#ranges [data-range="365"]');
  await expect(year).toHaveText("1Y (last 12 months)");
  await year.click();
  await expect(year).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator('#ranges [aria-pressed="true"]')).toHaveCount(1);
  await expectNoSideScroll(page);

  // Home goes to the range's first day, End to today.
  await page.locator("#chart-wrap").focus();
  expect(await pressOnChart(page, "ArrowLeft")).toBe(TODAY);
  expect(await pressOnChart(page, "Home")).toBe(first);
  expect(await pressOnChart(page, "End")).toBe(TODAY);
  await page.keyboard.press("Escape");

  // The dates along the bottom are few enough not to overlap.
  const labels = await page.locator("#trend-chart").evaluate(chart => {
    const texts = [...chart.querySelectorAll("text")];
    const bottom = Math.max(...texts.map(text => Number(text.getAttribute("y"))));
    return texts.filter(text => Number(text.getAttribute("y")) === bottom).map(text => {
      const box = text.getBoundingClientRect();
      return { label: text.textContent, left: box.left, right: box.right };
    });
  });
  expect(labels.length).toBeGreaterThanOrEqual(2);
  expect(labels.length).toBeLessThanOrEqual(8);
  for (let i = 1; i < labels.length; i++) expect(labels[i].left, labels[i - 1].label + " and " + labels[i].label).toBeGreaterThan(labels[i - 1].right);

  // The forecast looks ahead no further than on any other range.
  const forecast = forecastTrend(entries, TODAY, forecastReach(365), YEARS_LOG.units.weight);
  expect(forecast.points.length).toBe(FORECAST_CHART_MAX_DAYS);
  await page.locator("#forecast-toggle").click();
  await expect(page.locator("#forecast-toggle")).toHaveText("Hide forecast");
  await page.locator("#chart-wrap").focus();
  await page.keyboard.press("End");
  await expect(page.locator("#chart-announce")).toContainText("Forecast");
  expect(await announcedDay(page)).toBe(forecast.points.at(-1).date);
});

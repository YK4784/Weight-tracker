import { RATE_MIN_ENTRIES, RATE_MIN_SPAN, WINDOW_DAYS, averageChanges, bmi, bodyFatChange, bodyFatHistory, calculateTrend, dateOf, dayOf, formatAmount, logStatus, normalizeState, oneDecimal, prettyDate, rateAsOf, recentRange, waistParts, waistTenths, weeklyTrendWords, weightParts } from "../../dist/model.mjs";
import { daysAgo } from "../../dist/words.mjs";
import { TODAY, USER_ID, expect, seededLog, test, violations } from "./fixtures.mjs";

// The top of the overview and its body fat section: the 10-day average with
// its count and its highest and lowest weigh-ins (#hero, #avg-detail), as of
// an earlier weigh-in and after a break; the weekly trend line with the 30-day
// change (#rate-detail); the change figures and the 10-day high and low above
// the chart; the latest weigh-in and BMI; the body fat fact, the section's
// lead and figures and its waist table, and logging a waist; and all of it
// again in pounds, and in stones with feet and inches. Every expected figure
// is worked out here in Node with model.mjs, as app.mjs works it out (see
// render, showMetrics, showRate, showFigures, showFatFact, showBodyFat and
// showWaistRows), and is checked as numbers, so changing the words around them
// doesn't break these tests.

// The 30-day change on the trend line (HERO_CHANGE_DAYS in app.mjs), and the
// waist measurements listed before "Show all" (WAIST_ROWS).
const HERO_CHANGE_DAYS = 30;
const WAIST_ROWS = 5;

const dateBefore = days => dateOf(dayOf(TODAY) - days);

// Weigh-ins of `weightOn(i)` kg on each day from `from` days before today
// through `to` days before it, oldest first.
function daily(from, to, weightOn) {
  const entries = [];
  for (let i = from; i >= to; i--) entries.push({ date: dateBefore(i), weight: Math.round(weightOn(i) * 100) / 100 });
  return entries;
}

// A log that has agreed to the policy, in kg and cm, with `entries`.
const logOf = (entries, extra = {}) => ({ ...seededLog(0), entries, ...extra });
// The same log shown in other units.
const inUnits = (log, weight, height) => ({ ...log, units: { weight, height } });

// Weights that move down about 0.7 kg a week, and that hold still.
const MOVING = i => 80 + i * 0.1 + (i % 3 === 0 ? 0.3 : 0);
const STEADY = i => 80 + (i % 2 ? 0.05 : -0.05);

// 40 days of weigh-ins through today, and the same log with the last three
// days left out, so the overview is as of an earlier weigh-in.
const ACTIVE = logOf(daily(40, 0, MOVING));
const AS_OF = logOf(daily(40, 3, MOVING));

// 60 days of weigh-ins through today with a height, the male formula and
// eight waist measurements, the oldest from before the first weigh-in, so it
// has no weight or body fat.
const WAISTS = [[66, 99.2], [56, 98.4], [49, 97.9], [42, 97.1], [35, 96.6], [21, 95.8], [14, 95.13], [2, 94.4]];
const WAIST_LOG = logOf(daily(60, 0, MOVING), { height: 180, sex: "male", waists: WAISTS.map(([days, waist]) => ({ date: dateBefore(days), waist })) });

// The numbers in a text, with their signs: ["−0.4"] from "−0.4 kg".
const NUMBERS = /[−+]?\d+(?:\.\d+)?/g;
const numbersIn = text => text?.match(NUMBERS) ?? [];

// The figures a weight shows: ["79.1"], or ["12", "6.4"] in stones.
const figures = (kg, unit) => weightParts(kg, unit).map(([number]) => number);
// A change in weight with its sign: "−0.4", in kg, or pounds for stones too.
const signed = (kg, unit) => (kg < 0 ? "−" : kg > 0 ? "+" : "") + formatAmount(kg, unit).split(" ")[0];
// A change in tenths of a percent or of the waist's unit, with its sign.
const signedTenths = tenths => (tenths < 0 ? "−" : tenths > 0 ? "+" : "") + oneDecimal(Math.abs(tenths) / 10);
// A date as the overview writes it, without the year in this year, and its numbers.
const shortDate = date => date.slice(0, 4) === TODAY.slice(0, 4) ? prettyDate(date) : prettyDate(date, "full");
const dateNumbers = date => numbersIn(shortDate(date));
const escape = text => String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const waistFigures = (cm, height) => waistParts(cm, height).map(([number]) => number);

// What the overview works out for `log` today, in its units (see render).
function seen(log) {
  const state = normalizeState(log);
  const unit = state.units.weight;
  const trend = calculateTrend(state.entries, TODAY);
  const status = logStatus(state.entries, TODAY);
  return {
    state, unit, trend, status,
    // The last weigh-in's date when it isn't today (asOf in app.mjs).
    since: status.kind !== "empty" && status.lastDate !== TODAY ? status.lastDate : null,
    highLow: trend.current ? recentRange(state.entries, status.lastDate) : null,
    weeklyRate: rateAsOf(state.entries, TODAY, unit),
    changes: averageChanges(trend, unit),
    fat: bodyFatHistory(state.entries, state.waists, state.sex, TODAY)
  };
}

// The numbers in the line under the average: the date it's as of, the count
// and the window, then the highest and lowest; or after a break, the last
// weigh-in's date, the days since and the average then.
function averageNumbers({ status, trend, since, highLow, unit }) {
  if (status.kind === "lapsed") return [...dateNumbers(status.lastDate), String(status.daysAgo), ...figures(status.lastAverage, unit)];
  return [
    ...since ? dateNumbers(since) : [],
    String(trend.current.count), String(WINDOW_DAYS),
    ...highLow ? [...figures(highLow.high.weight, unit), ...figures(highLow.low.weight, unit)] : []
  ];
}

// The numbers in the trend line: the weekly trend in words, then the 30-day
// change, with the date it runs to when that isn't today.
function rateNumbers({ weeklyRate, changes, since, unit }) {
  const { lead, rest } = weeklyTrendWords(weeklyRate, unit);
  const month = changes.find(change => change.days === HERO_CHANGE_DAYS);
  return [
    ...numbersIn((lead ?? "") + rest),
    ...month ? [signed(month.change, unit), String(HERO_CHANGE_DAYS), ...since ? dateNumbers(since) : []] : []
  ];
}

// The figures in a row of facts (see figure in app.mjs): the numbers in each
// one's label, value and note, and whether the value is a quiet dash.
async function readFacts(list) {
  const facts = await list.evaluate(element => [...element.querySelectorAll(".fact")].map(fact => ({
    label: fact.querySelector("dt").textContent,
    value: fact.querySelector(".fact-value").textContent,
    note: fact.querySelector(".fact-note")?.textContent ?? null
  })));
  return facts.map(({ label, value, note }) => ({ label: numbersIn(label), value: numbersIn(value), note }));
}

async function expectNumbers(locator, numbers) {
  await expect.poll(async () => numbersIn(await locator.textContent())).toEqual(numbers);
}

// The top of the overview and the figures above the chart show what `log` works out to.
async function expectOverview(page, log) {
  const view = seen(log);
  const { state, unit, trend, status, since, highLow, changes, weeklyRate } = view;
  const main = page.locator("#main");
  await expect(main).toHaveAttribute("data-status", status.kind);
  if (status.kind === "empty") {
    await expect(page.locator("#hero")).toBeHidden();
    await expect(page.locator("#rate-detail")).toBeHidden();
    await expect(page.locator("#facts")).toBeHidden();
    await expect(page.locator("#trend")).toBeHidden();
    return;
  }
  // The hero is the last average, today's or from before a break.
  await expect(page.locator("#hero")).toBeVisible();
  await expectNumbers(page.locator("#hero"), figures(status.lastAverage, unit));
  await expectNumbers(page.locator("#avg-detail"), averageNumbers(view));

  const rate = page.locator("#rate-detail");
  await expect(rate).toBeVisible();
  if (weeklyRate) {
    await expectNumbers(rate, rateNumbers(view));
    await expect(rate).not.toHaveClass(/\bis-pending\b/);
  } else {
    await expectNumbers(rate, [String(RATE_MIN_ENTRIES), String(RATE_MIN_SPAN / 7)]);
    await expect(rate).toHaveClass(/\bis-pending\b/);
  }

  await expect(page.locator("#trend")).toBeVisible();
  if (!trend.current) await expect(page.locator("#trend-figures")).toBeHidden();
  else {
    await expect(page.locator("#trend-figures")).toBeVisible();
    await expect.poll(() => readFacts(page.locator("#change-figures"))).toEqual(changes.map(({ days, change }) => ({
      label: days === null ? [] : [String(days)], value: [signed(change, unit)], note: null
    })));
    if (changes.length) {
      await expect(page.locator("#change-figures")).toBeVisible();
      await expect(page.locator("#change-pending")).toBeHidden();
    } else {
      await expect(page.locator("#change-figures")).toBeHidden();
      await expect(page.locator("#change-pending")).toBeVisible();
    }
    // With an earlier last weigh-in, the high and low say when rather than how long ago.
    await expect.poll(() => readFacts(page.locator("#range-figures"))).toEqual(!highLow ? [] : [highLow.high, highLow.low].map(entry => ({
      label: [String(WINDOW_DAYS)], value: figures(entry.weight, unit), note: since ? shortDate(entry.date) : daysAgo(entry.daysAgo)
    })));
    if (highLow) await expect(page.locator("#range-figures")).toBeVisible();
    else await expect(page.locator("#range-figures")).toBeHidden();
    if (since) {
      await expect(page.locator("#figures-as-of")).toBeVisible();
      await expect(page.locator("#figures-as-of")).toContainText(shortDate(since));
    } else await expect(page.locator("#figures-as-of")).toBeHidden();
  }

  // The latest weigh-in, and BMI from it and the height.
  const latest = trend.readings.at(-1);
  await expect(page.locator("#facts")).toBeVisible();
  await expectNumbers(page.locator("#weight-value"), figures(latest.weight, unit));
  await expect(page.locator("#weight-detail")).toHaveText(shortDate(latest.date));
  if (!state.preferences.showBmi) {
    await expect(page.locator("#bmi-fact")).toBeHidden();
    return;
  }
  await expect(page.locator("#bmi-fact")).toBeVisible();
  const value = bmi(latest.weight, state.height);
  if (value) {
    await expectNumbers(page.locator("#bmi-value"), [oneDecimal(value)]);
    await expect(page.locator("#bmi-value")).not.toHaveClass(/\bis-empty\b/);
    await expect(page.locator("#bmi-detail")).toHaveText(shortDate(latest.date));
    await expect(page.locator("#bmi-add")).toBeHidden();
  } else {
    await expect(page.locator("#bmi-value")).toHaveClass(/\bis-empty\b/);
    await expect(page.locator("#bmi-detail")).toHaveText("");
    await expect(page.locator("#bmi-add")).toBeVisible();
  }
}

// The waist table's rows as the page shows them: each one's date, and the
// numbers in its waist, weight and body fat, or null for a dash.
function readWaistRows(page) {
  return page.locator("#waist-rows tr").evaluateAll(rows => rows.map(row => {
    const cell = index => row.cells[index].querySelector(".dash") ? null : row.cells[index].textContent;
    return { date: row.dataset.waistEdit, waist: cell(1), weight: cell(2), fat: cell(3) };
  })).then(rows => rows.map(row => ({ ...row, waist: numbersIn(row.waist), weight: row.weight && numbersIn(row.weight), fat: row.fat && numbersIn(row.fat) })));
}

// The body fat fact, and the body fat section with its waist table, every row
// of it when `all`, show what `log` works out to.
async function expectBodyFat(page, log, { all = false } = {}) {
  const { state, unit, status, fat } = seen(log);
  const length = state.units.height;
  const estimates = fat.filter(point => point.bodyFat !== null);
  const estimate = estimates.at(-1);
  const lastWaist = fat.at(-1);

  // The fact: the latest estimate, even when a later waist has none.
  await expect(page.locator("#fat-label")).toHaveText(fat.length ? "Update" : "Add");
  if (estimate) {
    await expectNumbers(page.locator("#fat-value"), [oneDecimal(estimate.bodyFat)]);
    await expect(page.locator("#fat-detail")).toHaveText(shortDate(estimate.date));
  } else {
    await expect(page.locator("#fat-value")).toHaveClass(/\bis-empty\b/);
    // Without an estimate, what one needs rather than a date.
    if (fat.length) await expect(page.locator("#fat-detail")).toHaveText(/^\D+$/);
    else await expect(page.locator("#fat-detail")).toHaveText("");
  }

  const invite = status.kind === "empty" && !fat.length;
  if (invite) await expect(page.locator("#fat-invite")).toBeVisible();
  else await expect(page.locator("#fat-invite")).toBeHidden();
  if (!invite && !estimate) await expect(page.locator("#fat-lead")).toBeVisible();
  else await expect(page.locator("#fat-lead")).toBeHidden();

  // The latest estimate, the latest waist with its date when it's a later
  // one, and the change since the first estimate with the waist's change.
  const change = bodyFatChange(fat);
  await expect.poll(() => readFacts(page.locator("#fat-figures"))).toEqual(!estimate ? [] : [
    { label: [], value: [oneDecimal(estimate.bodyFat)], note: shortDate(estimate.date) },
    { label: [], value: waistFigures(lastWaist.waist, length), note: lastWaist === estimate ? null : shortDate(lastWaist.date) },
    ...change ? [{
      label: dateNumbers(change.from.date),
      value: [signedTenths(Math.round(change.change * 10))],
      note: expect.stringMatching(new RegExp("^" + escape(signedTenths(waistTenths(change.to.waist, length) - waistTenths(change.from.waist, length))) + "\\D"))
    }] : []
  ]);
  if (estimate) await expect(page.locator("#fat-figures")).toBeVisible();
  else await expect(page.locator("#fat-figures")).toBeHidden();

  // The measurements, newest first.
  const rows = [...fat].reverse();
  await expect.poll(() => readWaistRows(page)).toEqual((all ? rows : rows.slice(0, WAIST_ROWS)).map(point => ({
    date: point.date,
    waist: waistFigures(point.waist, length),
    weight: point.weight === null ? null : figures(point.weight, unit),
    fat: point.bodyFat === null ? null : [oneDecimal(point.bodyFat)]
  })));
  if (rows.length) await expect(page.locator("#waist-table-wrap")).toBeVisible();
  else await expect(page.locator("#waist-table-wrap")).toBeHidden();
  const more = page.locator("#waist-more");
  if (rows.length <= WAIST_ROWS) await expect(more).toBeHidden();
  else {
    await expect(more).toBeVisible();
    await expect(more).toHaveAttribute("aria-expanded", String(all));
    await expectNumbers(more, all ? [] : [String(rows.length)]);
  }
}

async function openOverview(page, store, log) {
  store.seed(USER_ID, log);
  await page.goto("/");
  await expect(page.locator("#main")).toBeVisible();
}

// Every test ends with no CSP violations, console errors or page errors.
test.afterEach(async ({ page, problems }) => {
  expect(await violations(page)).toEqual([]);
  expect(problems.reports).toEqual([]);
  expect(problems.errors).toEqual([]);
  expect(problems.consoleErrors).toEqual([]);
});

test.describe("the average", () => {
  test("with a weigh-in today: the average, its count, and the highest and lowest", async ({ page, store }) => {
    const { since, highLow, trend } = seen(ACTIVE);
    expect(since).toBe(null);
    expect(trend.current.count).toBe(WINDOW_DAYS);
    expect(highLow.high.weight).toBeGreaterThan(highLow.low.weight);
    await openOverview(page, store, ACTIVE);
    await expectOverview(page, ACTIVE);
  });

  test("as of a last weigh-in a few days back: its date on the average, the trend line and the figures", async ({ page, store }) => {
    const { since, status } = seen(AS_OF);
    expect(since).toBe(dateBefore(3));
    expect(status.kind).toBe("active");
    await openOverview(page, store, AS_OF);
    await expectOverview(page, AS_OF);
    await expect(page.locator("#avg-detail")).toContainText(shortDate(since));
  });

  test("with exactly one weigh-in in the 10 days: no highest or lowest", async ({ page, store }) => {
    const log = logOf([...daily(30, 11, STEADY), { date: TODAY, weight: 79.4 }]);
    const { highLow, trend } = seen(log);
    expect(trend.current.count).toBe(1);
    expect(highLow).toBe(null);
    await openOverview(page, store, log);
    await expectOverview(page, log);
    await expect(page.locator("#range-figures .fact")).toHaveCount(0);
  });

  test("after a break of 10 days or more: the last average, its date and the days since", async ({ page, store }) => {
    const log = logOf(daily(40, 12, MOVING), { height: 180 });
    const { status, trend, weeklyRate } = seen(log);
    expect(status).toEqual(expect.objectContaining({ kind: "lapsed", lastDate: dateBefore(12), daysAgo: 12 }));
    expect(trend.current).toBe(null);
    expect(weeklyRate).toBe(null);
    await openOverview(page, store, log);
    await expectOverview(page, log);
  });

  test("an empty log: no average, trend line, facts or Trend section", async ({ page, store }) => {
    const log = logOf([]);
    await openOverview(page, store, log);
    await expectOverview(page, log);
  });
});

test.describe("the trend line", () => {
  test("is pending with fewer than 8 weigh-ins over 2 weeks, and so are the changes", async ({ page, store }) => {
    const log = logOf(daily(5, 0, MOVING));
    const { weeklyRate, changes, highLow } = seen(log);
    expect(weeklyRate).toBe(null);
    expect(changes).toEqual([]);
    expect(highLow).not.toBe(null);
    await openOverview(page, store, log);
    await expectOverview(page, log);
  });

  for (const [name, log] of [["today", ACTIVE], ["an earlier weigh-in", AS_OF]]) {
    test(`moving, as of ${name}: the weekly trend and the 30-day change`, async ({ page, store }) => {
      const { weeklyRate, changes } = seen(log);
      expect(weeklyRate.state).toBe("moving");
      expect(changes.map(change => change.days)).toContain(HERO_CHANGE_DAYS);
      await openOverview(page, store, log);
      await expectOverview(page, log);
      await expect(page.locator("#rate-detail strong")).toHaveText(weeklyTrendWords(weeklyRate, "kg").lead);
    });
  }
});

test.describe("the change figures and the high and low", () => {
  test("every change, from 7 days to all-time, and the highest and lowest with how long ago", async ({ page, store }) => {
    const log = logOf(daily(100, 0, MOVING));
    const { changes, highLow } = seen(log);
    expect(changes.map(change => change.days)).toEqual([7, 30, 90, null]);
    expect([highLow.high.daysAgo, highLow.low.daysAgo]).toEqual([9, 1]);
    await openOverview(page, store, log);
    await expectOverview(page, log);
  });

  test("as of an earlier weigh-in: dates on the highest and lowest, and the line that says so", async ({ page, store }) => {
    const { highLow } = seen(AS_OF);
    expect(highLow.high.date).not.toBe(highLow.low.date);
    await openOverview(page, store, AS_OF);
    await expectOverview(page, AS_OF);
  });
});

test.describe("the latest weigh-in and BMI", () => {
  for (const [name, extra] of [
    ["with a height", { height: 180 }],
    ["without a height, BMI offers to add one", {}],
    ["with BMI turned off in Settings", { height: 180, preferences: { showBmi: false } }]
  ]) {
    test(name, async ({ page, store }) => {
      const log = logOf(daily(20, 0, MOVING), extra);
      await openOverview(page, store, log);
      await expectOverview(page, log);
    });
  }
});

test.describe("body fat", () => {
  test("the latest estimate, the latest waist, and the change since the first estimate", async ({ page, store }) => {
    const { fat } = seen(WAIST_LOG);
    // Every measurement but the oldest has an estimate.
    expect(fat.map(point => point.bodyFat === null)).toEqual([true, false, false, false, false, false, false, false]);
    expect(bodyFatChange(fat).change).toBeLessThan(0);
    await openOverview(page, store, WAIST_LOG);
    await expectOverview(page, WAIST_LOG);
    await expectBodyFat(page, WAIST_LOG);
  });

  test("the fact keeps the latest estimate when a later waist has none", async ({ page, store }) => {
    const log = logOf(daily(40, 12, MOVING), { sex: "male", waists: [{ date: dateBefore(30), waist: 97 }, { date: dateBefore(20), waist: 96 }, { date: TODAY, waist: 94.5 }] });
    const { fat } = seen(log);
    expect(fat.map(point => point.bodyFat === null)).toEqual([false, false, true]);
    await openOverview(page, store, log);
    await expectBodyFat(page, log);
    await expect(page.locator("#fat-detail")).toHaveText(shortDate(dateBefore(20)));
  });

  // Without an estimate, the fact says what one needs and the section's lead
  // what to do, differently for each reason.
  test("without an estimate: no waists, no formula, or no weigh-in near the waist", async ({ page, store }) => {
    const logs = [
      logOf(daily(20, 0, MOVING)),
      logOf(daily(20, 0, MOVING), { waists: [{ date: dateBefore(2), waist: 95 }] }),
      logOf(daily(40, 12, MOVING), { sex: "male", waists: [{ date: TODAY, waist: 95 }] })
    ];
    expect(logs.map(log => seen(log).fat.map(point => [point.weight === null, point.bodyFat === null]))).toEqual([[], [[false, true]], [[true, true]]]);
    const leads = [];
    const details = [];
    for (const [index, log] of logs.entries()) {
      store.seed(USER_ID, log);
      // A fresh page each time, so no copy of the last log is on screen.
      if (index) await page.evaluate(() => localStorage.clear());
      await page.goto("/");
      await expect(page.locator("#main")).toBeVisible();
      await expect(page.locator("#main")).toHaveAttribute("data-status", seen(log).status.kind);
      await expectBodyFat(page, log);
      leads.push(await page.locator("#fat-lead").textContent());
      details.push(await page.locator("#fat-detail").textContent());
    }
    expect(new Set(leads).size).toBe(3);
    expect(details[0]).toBe("");
    expect(details[1]).not.toBe(details[2]);
  });

  test("an empty log offers to log a waist instead of the section", async ({ page, store }) => {
    const log = logOf([]);
    await openOverview(page, store, log);
    await expect(page.locator("#main")).toHaveAttribute("data-status", "empty");
    await expectBodyFat(page, log);
    await expect(page.locator("#fat-head")).toBeHidden();
  });

  test("the waist table lists the newest five, and Show all and Show fewer the rest", async ({ page, store }) => {
    await openOverview(page, store, WAIST_LOG);
    await expectBodyFat(page, WAIST_LOG);
    const more = page.locator("#waist-more");
    await more.click();
    await expectBodyFat(page, WAIST_LOG, { all: true });
    await more.click();
    await expectBodyFat(page, WAIST_LOG);
  });

  test("logging waists through the fact updates the fact, the figures and the table", async ({ page, store, changes }) => {
    let log = logOf(daily(40, 0, MOVING), { height: 180 });
    await openOverview(page, store, log);
    await expectBodyFat(page, log);

    // The first, today, with the formula.
    await page.locator("#fat-label").click();
    await expect(page.locator("#waist-dialog")).toBeVisible();
    await expect(page.locator("#waist-date")).toHaveValue(TODAY);
    await page.locator("#waist-size").fill("93.6");
    await page.locator('#waist-form input[name="sex"][value="male"]').check();
    await page.locator("#save-waist").click();
    await expect(page.locator("#waist-dialog")).toBeHidden();
    log = { ...log, sex: "male", waists: [{ date: TODAY, waist: 93.6 }] };
    await expectBodyFat(page, log);

    // An earlier one, so there's a change since it.
    await page.locator("#fat-label").click();
    await page.locator("#waist-date").fill(dateBefore(25));
    await page.locator("#waist-size").fill("96.2");
    await page.locator("#save-waist").click();
    await expect(page.locator("#waist-dialog")).toBeHidden();
    log = { ...log, waists: [{ date: dateBefore(25), waist: 96.2 }, ...log.waists] };
    expect(bodyFatChange(seen(log).fat)).not.toBe(null);
    await expectBodyFat(page, log);
    expect(changes.filter(change => change.op === "save-waist").map(({ date, waist, sex }) => ({ date, waist, sex }))).toEqual([
      { date: TODAY, waist: 93.6, sex: "male" },
      { date: dateBefore(25), waist: 96.2, sex: "male" }
    ]);
  });
});

test("in pounds, and in stones with feet and inches, every figure redraws in them", async ({ page, store }) => {
  await openOverview(page, store, WAIST_LOG);
  await expectOverview(page, WAIST_LOG);
  for (const [weight, height] of [["lb", "cm"], ["st", "ft"]]) {
    await page.goto("/#settings");
    await expect(page.locator("#settings-view")).toBeVisible();
    for (const [group, unit] of [["#settings-weight-units", weight], ["#settings-length-units", height]]) {
      const button = page.locator(`${group} [data-unit="${unit}"]`);
      await button.click();
      await expect(button).toHaveAttribute("aria-pressed", "true");
    }
    await page.goto("/#overview");
    await expect(page.locator("#overview-view")).toBeVisible();
    const log = inUnits(WAIST_LOG, weight, height);
    await expectOverview(page, log);
    await expectBodyFat(page, log);
  }
});

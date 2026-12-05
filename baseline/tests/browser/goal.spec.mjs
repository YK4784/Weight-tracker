import { yDomain } from "../../dist/chart.mjs";
import { GOAL_STAY_DEFAULT_RANGE, KG_PER_LB, OVERALL_MIN_DAYS, calculateTrend, dateOf, dayOf, fastGoalRate, fastLossCaution, forecastGoal, formatAmount, formatWeight, fromTenths, goalProgress, goalReachedOn, goalRateLimit, logStatus, normalizeGoal, normalizeState, overallRate, prettyDate, rateAsOf, roundRate, roundWeight, spokenWeight, toTenths, weightParts } from "../../dist/model.mjs";
import { TODAY, USER_ID, expect, outbox, seededLog, test, violations } from "./fixtures.mjs";

// The goal: setting it in the goal dialog, its progress under the average, the
// cap on its target rate, the forecast of when it's reached, the note about
// fast loss, and how they all follow the weight unit. Every expected figure is
// worked out here in Node with model.mjs, as app.mjs works it out, and checked
// as numbers, so changing the words around them doesn't break these tests.

const DAY = 86_400_000;
const dateBefore = days => new Date(Date.parse(TODAY) - days * DAY).toISOString().slice(0, 10);

// A log that has agreed to the policy, in `unit`, with a weigh-in of
// `weightOn(i)` kg on each day `i` days before today, from `days` days before
// through today, or through yesterday when `today` is false.
function logOf(weightOn, { days = 30, today = true, unit = "kg", ...extra } = {}) {
  const entries = [];
  for (let i = days; i >= (today ? 0 : 1); i--) entries.push({ date: dateBefore(i), weight: Math.round(weightOn(i) * 100) / 100 });
  return { ...seededLog(0), units: { weight: unit, height: "cm" }, entries, ...extra };
}

// Weekly trends that are moving down and not clear yet (see forecast.spec.mjs).
const MOVING = i => 80 + i * 0.1 + (i % 3 === 0 ? 0.3 : 0);
const UNCLEAR = i => 80 + (i % 2 ? 1.2 : -1.2) + (i % 4 === 0 ? 0.8 : 0);

// What the overview works out for `log` today (see render in app.mjs).
function seen(log, unit = log.units.weight) {
  const { entries, goal } = normalizeState(log);
  const average = calculateTrend(entries, TODAY).current.average;
  const { lastDate } = logStatus(entries, TODAY);
  return {
    entries, goal, average, lastDate,
    progress: goalProgress(goal, average, unit),
    weeklyRate: rateAsOf(entries, TODAY, unit),
    overall: overallRate(goal, average, lastDate, unit)
  };
}

// The figures a weight shows: ["79.1"], or ["12", "6.4"] in stones.
const figures = (kg, unit = "kg") => weightParts(kg, unit).map(([number]) => number);
// The figure of an amount, such as 0.4 from "0.4 kg".
const amountOf = (kg, unit = "kg") => formatAmount(kg, unit).split(" ")[0];
// A date as the overview writes it: without the year in this year.
const shortDate = date => date.slice(0, 4) === TODAY.slice(0, 4) ? prettyDate(date) : prettyDate(date, "full");
// The target rate as typed, to at most two decimals.
const rateFormat = new Intl.NumberFormat("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 2 });

const escape = text => String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Text whose numbers are exactly `numbers`, in order, whatever the words
// around them. With `rest`, more may follow the last of them.
const numbersOnly = (numbers, { rest = false } = {}) =>
  new RegExp("^\\D*" + numbers.map(escape).join("\\D+") + (rest ? "(\\D.*)?$" : "\\D*$"), "s");

// The numbers in the progress line under the average (see showProgress).
function progressNumbers(progress, unit = "kg") {
  const { direction, reached, behindStart, next, milestones, overall, toGo, difference, goal } = progress;
  if (direction === "maintain") return difference === 0 ? figures(goal, unit) : [amountOf(difference, unit), ...figures(goal, unit)];
  if (reached) return difference ? [amountOf(difference, unit), ...figures(goal, unit)] : [];
  if (behindStart) return [amountOf(toGo, unit), amountOf(behindStart, unit)];
  const count = milestones.length;
  const milestone = next.index < count ? [amountOf(next.toGo, unit), String(next.index), String(count), ...figures(next.weight, unit)] : [];
  return [amountOf(toGo, unit), ...milestone, String(Math.floor(overall * 100))];
}

// The forecast's table lists `rows`, each with its milestone, weight and date.
async function expectRows(page, rows, progress, unit = "kg") {
  const count = progress.milestones.length;
  const table = page.locator("#forecast-rows");
  await expect(page.locator("#forecast-table")).toBeVisible();
  await expect(table.locator("td:nth-child(1)")).toHaveText(rows.map(row => numbersOnly(row.index === count ? [] : [row.index, count])));
  await expect(table.locator("td:nth-child(2)")).toHaveText(rows.map(row => numbersOnly(figures(row.weight, unit))));
  await expect(table.locator("td:nth-child(3)")).toHaveText(rows.map(row => new RegExp("^" + escape(shortDate(row.date)) + "(\\D|$)")));
}

// The forecast's lead names the goal's date for `rows` at `perWeek`.
async function expectLead(page, rows, perWeek, unit = "kg") {
  const lead = page.locator("#forecast-lead");
  await expect(lead.locator("strong")).toHaveText(shortDate(rows.at(-1).date));
  await expect(lead).toContainText(rateFormat.format(Math.abs(unit === "kg" ? perWeek : perWeek / KG_PER_LB)));
}

// No forecast: no table, and no date in the lead.
async function expectNoForecastDate(page) {
  await expect(page.locator("#forecast")).toBeVisible();
  await expect(page.locator("#forecast-table")).toBeHidden();
  await expect(page.locator("#forecast-lead strong")).toHaveCount(0);
}

const setGoals = changes => changes.filter(change => change.op === "set-goal");

async function openOverview(page) {
  await page.goto("/");
  await expect(page.locator("#hero")).toBeVisible();
}

// Every test ends with no CSP violations, console errors or page errors.
test.afterEach(async ({ page, problems }) => {
  expect(await violations(page)).toEqual([]);
  expect(problems.reports).toEqual([]);
  expect(problems.errors).toEqual([]);
  expect(problems.consoleErrors).toEqual([]);
});

test.describe("setting a goal", () => {
  // A new log, 12 days old, so the overview still offers a goal.
  const log = logOf(i => 80 + i * 0.1, { days: 12 });
  const { entries } = normalizeState(log);
  const averageOn = date => calculateTrend(entries, date).current?.average;

  test("fills the start weight from the 10-day average, previews the plan and saves exactly what was typed", async ({ page, store, changes }) => {
    store.seed(USER_ID, log);
    await openOverview(page);
    await expect(page.locator("#goal-value")).toHaveClass(/is-empty/);
    await page.locator("#goal-invite [data-goal]").click();
    const dialog = page.locator("#goal-dialog");
    await expect(dialog).toBeVisible();
    const startDate = page.locator("#goal-start-date");
    const startWeight = page.locator("#goal-start-weight");
    const hint = page.locator("#goal-start-hint");

    // Today, with today's average.
    await expect(startDate).toHaveValue(TODAY);
    await expect(startWeight).toHaveValue(figures(averageOn(TODAY))[0]);
    await expect(hint).toBeVisible();
    await expect(hint).toContainText(shortDate(TODAY));
    const filledHint = await hint.textContent();

    // An earlier day brings that day's average.
    const earlier = dateBefore(5);
    expect(averageOn(earlier)).not.toBeCloseTo(averageOn(TODAY), 1);
    await startDate.fill(earlier);
    await expect(startWeight).toHaveValue(figures(averageOn(earlier))[0]);
    await expect(hint).toContainText(shortDate(earlier));

    // A day with no weigh-in in the 10 days up to it leaves the field empty, and says so.
    const before = dateBefore(25);
    expect(averageOn(before)).toBeUndefined();
    await startDate.fill(before);
    await expect(startWeight).toHaveValue("");
    await expect(hint).toBeVisible();
    await expect(hint).toContainText(shortDate(before));
    await expect(hint).not.toHaveText(filledHint.replace(shortDate(TODAY), shortDate(before)));
    await expect(page.locator("#goal-preview")).toBeHidden();

    // Back to a day with weigh-ins, then the goal itself.
    const start = dateBefore(3);
    await startDate.fill(start);
    const startShown = figures(averageOn(start))[0];
    await expect(startWeight).toHaveValue(startShown);
    await page.locator("#goal-weight").fill("75");
    await page.locator("#goal-rate").fill("0.5");
    await page.locator("#goal-milestones").fill("4");

    // A new goal opens on staying around it, within the default range.
    const goal = normalizeGoal({ weight: 75, startDate: start, startWeight: Number(startShown), rate: 0.5, milestones: 4, stay: "around", stayRange: GOAL_STAY_DEFAULT_RANGE.kg });
    const plan = goalProgress(goal, goal.startWeight);
    const tenths = Math.abs(toTenths(plan.goal) - toTenths(plan.start));
    const count = plan.milestones.length;
    expect(count).toBe(4);
    await expect(page.locator("#goal-preview")).toHaveText(numbersOnly([amountOf(fromTenths(tenths)), count, amountOf(fromTenths(tenths / count)), "0.5"], { rest: true }));

    await page.locator("#goal-form [type=submit]").click();
    await expect(dialog).toBeHidden();
    await expect.poll(() => setGoals(changes).length).toBe(1);
    expect(setGoals(changes)[0].goal).toEqual(goal);

    await expect(page.locator("#goal-progress")).toBeVisible();
    await expect(page.locator("#goal-value")).toHaveText(numbersOnly(figures(goal.weight)));
    await expect(page.locator("#legend-goal")).toBeVisible();
    await expect(page.locator("#goal-invite")).toBeHidden();

    await page.reload();
    await expect(page.locator("#goal-value")).toHaveText(numbersOnly(figures(goal.weight)));
    expect((await store.run(USER_ID)).log.goal).toEqual(goal);
    expect(setGoals(changes)).toHaveLength(1);
  });
});

test.describe("progress toward the goal", () => {
  async function expectProgress(page, log) {
    const { progress } = seen(log);
    await openOverview(page);
    await expect(page.locator("#goal-progress")).toBeVisible();
    await expect(page.locator("#progress-note")).toHaveText(numbersOnly(progressNumbers(progress)));
    return progress;
  }

  test("part-way: what's left, the next milestone and the share done, on a bar with a tick between milestones", async ({ page, store }) => {
    const log = logOf(MOVING, { goal: { weight: 74, startDate: dateBefore(28), startWeight: 84, rate: 0.5, milestones: 8 } });
    const { progress } = seen(log);
    expect(progress).toMatchObject({ direction: "lose", reached: false, behindStart: 0 });
    expect(progress.next.index).toBeGreaterThan(1);
    expect(progress.next.index).toBeLessThan(progress.milestones.length);
    store.seed(USER_ID, log);
    await expectProgress(page, log);
    await expect(page.locator("#progress-track")).toBeVisible();
    await expect(page.locator("#progress-track .progress-tick")).toHaveCount(progress.milestones.length - 1);
    const width = await page.locator("#progress-fill").evaluate(fill => parseFloat(fill.style.width));
    expect(width).toBeCloseTo(progress.overall * 100, 6);
  });

  test("a reached goal fills the bar and hides the forecast", async ({ page, store }) => {
    const log = logOf(MOVING, { goal: { weight: 81, startDate: dateBefore(28), startWeight: 84, rate: 0.5, milestones: 4 } });
    const { progress } = seen(log);
    expect(progress.reached).toBe(true);
    expect(progress.difference).not.toBe(0);
    store.seed(USER_ID, log);
    await expectProgress(page, log);
    expect(await page.locator("#progress-fill").evaluate(fill => parseFloat(fill.style.width))).toBe(100);
    await expect(page.locator("#forecast")).toBeHidden();
  });

  test("behind its start: what's left and how far behind, on an empty bar", async ({ page, store }) => {
    const log = logOf(MOVING, { goal: { weight: 72, startDate: dateBefore(28), startWeight: 79, rate: null, milestones: 4 } });
    const { progress } = seen(log);
    expect(progress.behindStart).toBeGreaterThan(0);
    store.seed(USER_ID, log);
    await expectProgress(page, log);
    expect(await page.locator("#progress-fill").evaluate(fill => parseFloat(fill.style.width))).toBe(0);
  });

  test("a goal to maintain has no bar and no forecast", async ({ page, store }) => {
    const log = logOf(MOVING, { goal: { weight: 80, startDate: dateBefore(28), startWeight: 80, rate: null, milestones: 4 } });
    const { progress } = seen(log);
    expect(progress.direction).toBe("maintain");
    expect(progress.difference).not.toBe(0);
    store.seed(USER_ID, log);
    await expectProgress(page, log);
    await expect(page.locator("#progress-track")).toBeHidden();
    await expect(page.locator("#forecast")).toBeHidden();
  });

  test("on a day after the last weigh-in, the line says which day it's as of", async ({ page, store }) => {
    const log = logOf(MOVING, { today: false, goal: { weight: 74, startDate: dateBefore(28), startWeight: 84, rate: 0.5, milestones: 8 } });
    const { progress, lastDate } = seen(log);
    expect(lastDate).toBe(dateBefore(1));
    store.seed(USER_ID, log);
    await openOverview(page);
    const note = page.locator("#progress-note");
    await expect(note).toHaveText(new RegExp("^As of " + escape(shortDate(lastDate)) + "\\D"));
    // After the date, the same numbers as on a day with a weigh-in.
    const text = await note.textContent();
    expect(text.slice(text.indexOf(shortDate(lastDate)) + shortDate(lastDate).length)).toMatch(numbersOnly(progressNumbers(progress)));
  });
});

test.describe("once the goal is reached", () => {
  // 41 days down from 76 kg to 70 kg, below the goal of 72 kg from 24 days
  // ago, then back up at `drift` kg for the last 12 days, so today's 10-day
  // average is `drift`.
  const heldLog = (drift, goal, unit = "kg") => logOf(i => i >= 25 ? 76 - (40 - i) * 0.3 : i >= 12 ? 70 : drift, {
    days: 40, unit, goal: { weight: 72, startDate: dateBefore(40), startWeight: 76, rate: 0.5, milestones: 4, stayRange: null, ...goal }
  });

  async function expectHeld(page, store, log, text) {
    const { entries, goal, average, progress } = seen(log);
    expect(goalReachedOn(goal, calculateTrend(entries, TODAY).readings, log.units.weight)).not.toBe(null);
    expect(progress.reached).toBe(false);
    expect(average).toBeGreaterThan(goal.weight);
    store.seed(USER_ID, log);
    await openOverview(page);
    await expect(page.locator("#goal-progress")).toBeVisible();
    await expect(page.locator("#progress-note")).toHaveText(text(progress));
    await expect(page.locator("#progress-note strong")).toHaveCount(1);
    await expect(page.locator("#progress-track")).toBeHidden();
    await expect(page.locator("#forecast")).toBeHidden();
  }

  test("staying at it: holding within 0.5 kg, and how far off past that, without the bar or the forecast", async ({ page, store }) => {
    await expectHeld(page, store, heldLog(72.3, { stay: "at" }), ({ goal }) => "Holding at your goal of " + formatWeight(goal));
  });

  test("staying at it, further off than 0.5 kg: how far above the goal", async ({ page, store }) => {
    await expectHeld(page, store, heldLog(73.1, { stay: "at" }), ({ goal, difference }) => formatAmount(difference) + " above your goal of " + formatWeight(goal));
  });

  test("staying around it: within the range, and how far past its edge outside it", async ({ page, store }) => {
    await expectHeld(page, store, heldLog(73.1, { stay: "around", stayRange: 1.5 }), ({ goal }) => "Within " + formatAmount(1.5) + " of your goal of " + formatWeight(goal));
    const outside = heldLog(73.1, { stay: "around", stayRange: 0.8 });
    const { progress } = seen(outside);
    const edge = fromTenths(toTenths(progress.difference) - toTenths(0.8));
    await expectHeld(page, store, outside, ({ goal }) => formatAmount(edge) + " above your range around " + formatWeight(goal));
  });

  test("staying below it: how far back above the goal", async ({ page, store }) => {
    await expectHeld(page, store, heldLog(73.1, { stay: "beyond" }), ({ goal, difference }) => formatAmount(difference) + " above your goal of " + formatWeight(goal));
  });

  test("in pounds, the hold and its tolerance of 1 lb are in pounds", async ({ page, store }) => {
    // 72.3 kg is 0.7 lb over the goal's 158.7 lb: within 1 lb.
    await expectHeld(page, store, heldLog(72.3, { stay: "at" }, "lb"), ({ goal }) => "Holding at your goal of " + formatWeight(goal, "lb"));
  });

  test("a goal without a choice still says how far there is to go, with the forecast", async ({ page, store }) => {
    const log = heldLog(73.1, { stay: null });
    const { entries, goal, progress } = seen(log);
    expect(goalReachedOn(goal, calculateTrend(entries, TODAY).readings, "kg")).not.toBe(null);
    store.seed(USER_ID, log);
    await openOverview(page);
    await expect(page.locator("#progress-note")).toHaveText(new RegExp("^" + escape(formatAmount(progress.toGo)) + " to go"));
    await expect(page.locator("#progress-note")).toHaveText(numbersOnly(progressNumbers(progress)));
    await expect(page.locator("#progress-track")).toBeVisible();
    await expect(page.locator("#forecast")).toBeVisible();
  });
});

test.describe("the target rate's cap", () => {
  const log = logOf(MOVING);

  test("a rate past the cap for the start weight can't be saved, and one at the cap can", async ({ page, store, sent, changes }) => {
    store.seed(USER_ID, log);
    await openOverview(page);
    await page.locator("#goal-label").click();
    await expect(page.locator("#goal-dialog")).toBeVisible();
    const startWeight = Number(await page.locator("#goal-start-weight").inputValue());
    const limit = goalRateLimit(roundWeight(startWeight), "kg");
    expect(limit).toBeGreaterThan(0);
    await page.locator("#goal-weight").fill("72");
    const rate = page.locator("#goal-rate");
    const validity = () => rate.evaluate(input => ({ valid: input.validity.valid, custom: input.validity.customError, message: input.validationMessage }));

    await rate.fill((limit + 0.01).toFixed(2));
    await expect.poll(async () => (await validity()).valid).toBe(false);
    // The page's own message, not the browser's for the field's max: it names
    // the limit and the start weight it's for.
    const { custom, message } = await validity();
    expect(custom).toBe(true);
    expect(message.match(/\d+(\.\d+)?/g)).toEqual(expect.arrayContaining([rateFormat.format(limit), ...figures(roundWeight(startWeight))]));
    await page.locator("#goal-form [type=submit]").click();
    await expect(page.locator("#goal-dialog")).toBeVisible();
    expect(sent).not.toContain("set-goal");

    await rate.fill(String(limit));
    await expect.poll(async () => (await validity()).valid).toBe(true);
    await page.locator("#goal-form [type=submit]").click();
    await expect(page.locator("#goal-dialog")).toBeHidden();
    await expect.poll(() => setGoals(changes).length).toBe(1);
    expect(setGoals(changes)[0].goal.rate).toBe(roundRate(limit));
  });

  test("a loss faster than 1% of the start weight a week brings a note, and a gain never does", async ({ page, store }) => {
    store.seed(USER_ID, log);
    await openOverview(page);
    await page.locator("#goal-label").click();
    const startWeight = roundWeight(Number(await page.locator("#goal-start-weight").inputValue()));
    // Rates either side of 1% of the start weight a week, both within the cap.
    const slow = Math.floor(startWeight * 0.95) / 100;
    const fast = Math.ceil(startWeight * 1.05) / 100;
    expect(fastGoalRate(slow, startWeight)).toBe(false);
    expect(fastGoalRate(fast, startWeight)).toBe(true);
    expect(fast).toBeLessThanOrEqual(goalRateLimit(startWeight, "kg"));
    const note = page.locator("#goal-rate-note");

    await page.locator("#goal-weight").fill(String(Math.round(startWeight - 8)));
    await page.locator("#goal-rate").fill(String(slow));
    await expect(note).toHaveText("");
    await page.locator("#goal-rate").fill(String(fast));
    await expect(note).not.toHaveText("");

    // The same rate on a gain goal.
    await page.locator("#goal-weight").fill(String(Math.round(startWeight + 8)));
    await expect(note).toHaveText("");
    expect(await page.locator("#goal-rate").evaluate(input => input.validity.valid)).toBe(true);
  });

  test("in pounds, a goal and a rate save as the matching kilograms and read back as typed", async ({ page, store, changes }) => {
    store.seed(USER_ID, logOf(MOVING, { unit: "lb" }));
    await openOverview(page);
    await page.locator("#goal-label").click();
    await expect(page.locator("#goal-weight-unit")).toHaveText("lb");
    const startTyped = await page.locator("#goal-start-weight").inputValue();
    const startPounds = Number(startTyped);
    await page.locator("#goal-weight").fill("160.5");
    await page.locator("#goal-rate").fill("1.25");
    await page.locator("#goal-form [type=submit]").click();
    await expect(page.locator("#goal-dialog")).toBeHidden();
    await expect.poll(() => setGoals(changes).length).toBe(1);
    const { goal } = setGoals(changes)[0];
    expect(goal.weight).toBe(roundWeight(160.5 * KG_PER_LB));
    expect(goal.startWeight).toBe(roundWeight(startPounds * KG_PER_LB));
    expect(goal.rate).toBe(roundRate(1.25 * KG_PER_LB));

    await page.locator("#goal-label").click();
    await expect(page.locator("#goal-dialog")).toBeVisible();
    await expect(page.locator("#goal-weight")).toHaveValue("160.5");
    await expect(page.locator("#goal-rate")).toHaveValue("1.25");
    await expect(page.locator("#goal-start-weight")).toHaveValue(startTyped);
  });
});

test.describe("what happens once the goal is reached", () => {
  // Fills a weight field, and its pounds field for stones, with `kg` as shown in `unit`.
  async function fillWeight(page, id, kg, unit) {
    const [main, pounds] = figures(kg, unit);
    await page.locator("#" + id).fill(main);
    if (unit === "st") await page.locator("#" + id + "-lb").fill(pounds);
  }
  const stayInput = (page, stay) => page.locator(`#goal-form [name="stay"][value="${stay}"]`);
  const range = page => page.locator("#goal-stay-range");
  const preview = page => page.locator("#goal-preview");
  // The preview ends with `sentence`.
  const endsWith = sentence => new RegExp(" " + escape(sentence) + "$");

  async function openGoal(page) {
    await page.locator("#goal-label").click();
    await expect(page.locator("#goal-dialog")).toBeVisible();
  }

  async function save(page) {
    await page.locator("#goal-form [type=submit]").click();
    await expect(page.locator("#goal-dialog")).toBeHidden();
  }

  // The dialog shows `stay` chosen, with the range field only for "around".
  async function expectChosen(page, stay, rangeShown) {
    for (const choice of ["at", "around", "beyond"]) {
      if (choice === stay) await expect(stayInput(page, choice)).toBeChecked();
      else await expect(stayInput(page, choice)).not.toBeChecked();
    }
    if (stay === "around") {
      await expect(page.locator("#goal-stay-range-field")).toBeVisible();
      await expect(range(page)).toHaveValue(rangeShown);
    } else {
      await expect(page.locator("#goal-stay-range-field")).toBeHidden();
    }
  }

  for (const unit of ["kg", "lb", "st"]) {
    test(`in ${unit}, each choice saves, reopens as saved, and ends the preview`, async ({ page, store, changes }) => {
      store.seed(USER_ID, logOf(MOVING, { unit }));
      await openOverview(page);
      await openGoal(page);
      const target = 75;
      const shownTarget = formatWeight(target, unit);
      const rangeUnit = unit === "kg" ? "kg" : "lb";
      const defaultRange = GOAL_STAY_DEFAULT_RANGE[unit];
      // A new goal opens on staying around it, within 1.0 kg or 2.0 lb.
      await expectChosen(page, "around", unit === "kg" ? "1.0" : "2.0");
      await expect(page.locator("#goal-stay-range-unit")).toHaveText(rangeUnit);
      await expect(page.locator("#goal-stay legend")).toHaveText("Once you reach it");
      await expect(page.locator("#goal-stay label")).toHaveText(["Stay at it", "Stay around it", "Stay below it"]);
      await fillWeight(page, "goal-weight", target, unit);
      await expect(preview(page)).toHaveText(endsWith("Then stay within " + formatAmount(defaultRange, unit) + " of " + shownTarget + "."));

      // Around, with a range of its own.
      const typed = unit === "kg" ? "1.5" : "3.0";
      const rangeKg = roundWeight(Number(typed) * (unit === "kg" ? 1 : KG_PER_LB));
      await range(page).fill(typed);
      await expect(preview(page)).toHaveText(endsWith("Then stay within " + formatAmount(rangeKg, unit) + " of " + shownTarget + "."));
      await save(page);
      await expect.poll(() => setGoals(changes).length).toBe(1);
      expect(setGoals(changes)[0].goal).toMatchObject({ stay: "around", stayRange: rangeKg });
      expect((await store.run(USER_ID)).log.goal).toMatchObject({ stay: "around", stayRange: rangeKg });
      await openGoal(page);
      await expectChosen(page, "around", typed);

      // Below it, which needs no range.
      await stayInput(page, "beyond").check();
      await expectChosen(page, "beyond");
      await expect(preview(page)).toHaveText(endsWith("Then stay below " + shownTarget + "."));
      await save(page);
      await expect.poll(() => setGoals(changes).length).toBe(2);
      expect(setGoals(changes)[1].goal).toMatchObject({ stay: "beyond", stayRange: null });
      await openGoal(page);
      await expectChosen(page, "beyond");
      await expect(page.locator("#goal-stay-beyond")).toHaveText("Stay below it");

      // At it, which also survives a reload.
      await stayInput(page, "at").check();
      await expect(preview(page)).toHaveText(endsWith("Then stay at " + shownTarget + "."));
      await save(page);
      await expect.poll(() => setGoals(changes).length).toBe(3);
      expect(setGoals(changes)[2].goal).toMatchObject({ stay: "at", stayRange: null });
      expect((await store.run(USER_ID)).log.goal).toMatchObject({ stay: "at", stayRange: null });
      await page.reload();
      await expect(page.locator("#hero")).toBeVisible();
      await openGoal(page);
      await expectChosen(page, "at");
      // The range field keeps the default ready for "Stay around it".
      await stayInput(page, "around").check();
      await expectChosen(page, "around", unit === "kg" ? "1.0" : "2.0");
    });
  }

  test("the third choice follows the direction typed, and a goal to stay at its start weight has none", async ({ page, store }) => {
    store.seed(USER_ID, logOf(MOVING));
    await openOverview(page);
    await openGoal(page);
    const start = Number(await page.locator("#goal-start-weight").inputValue());
    const beyond = page.locator("#goal-stay-beyond");
    await page.locator("#goal-weight").fill(String(start + 5));
    await expect(beyond).toHaveText("Stay above it");
    await stayInput(page, "beyond").check();
    await expect(preview(page)).toHaveText(endsWith("Then stay above " + formatWeight(start + 5) + "."));
    await page.locator("#goal-weight").fill(String(start - 5));
    await expect(beyond).toHaveText("Stay below it");
    await expect(stayInput(page, "beyond")).toBeChecked();
    // The same weight as the start: no third choice, and "Stay at it" in its place.
    await page.locator("#goal-weight").fill(String(start));
    await expect(beyond).toBeHidden();
    await expectChosen(page, "at");
    await expect(preview(page)).toHaveText("Stay at " + formatWeight(start) + ".");
    await stayInput(page, "around").check();
    await expect(preview(page)).toHaveText("Stay within 1.0 kg of " + formatWeight(start) + ".");
    // Back to a loss, the third choice returns, not chosen.
    await page.locator("#goal-weight").fill(String(start - 5));
    await expect(beyond).toBeVisible();
    await expectChosen(page, "around", "1.0");
  });

  test("the range must be 0.2 to 5 kg, or 0.5 to 11 lb, and only while staying around the goal", async ({ page, store, sent }) => {
    store.seed(USER_ID, logOf(MOVING, { unit: "lb" }));
    await openOverview(page);
    await openGoal(page);
    await page.locator("#goal-weight").fill("165");
    for (const [typed, valid] of [["0.4", false], ["0.5", true], ["11", true], ["11.1", false], ["", false]]) {
      await range(page).fill(typed);
      expect(await range(page).evaluate(input => input.validity.valid), typed).toBe(valid);
    }
    // An empty range keeps the goal from saving while it's needed, and doesn't matter otherwise.
    await page.locator("#goal-form [type=submit]").click();
    await expect(page.locator("#goal-dialog")).toBeVisible();
    expect(sent).not.toContain("set-goal");
    await stayInput(page, "at").check();
    await save(page);
    await expect.poll(() => sent.filter(op => op === "set-goal").length).toBe(1);
  });

  test("weights that show the same in kg but differ as stored keep a saved \"Stay below it\"", async ({ page, store, changes }) => {
    // 165.4 lb and 165.3 lb, saved in pounds: 75.02 and 74.98 kg, both 75.0 kg on screen.
    const goal = { weight: 74.98, startDate: dateBefore(28), startWeight: 75.02, rate: null, milestones: 1, stay: "beyond", stayRange: null };
    store.seed(USER_ID, logOf(MOVING, { goal }));
    await openOverview(page);
    await openGoal(page);
    await expectChosen(page, "beyond");
    await expect(page.locator("#goal-stay-beyond")).toHaveText("Stay below it");
    // Both weights show the same, so the preview gives only the choice.
    await expect(preview(page)).toHaveText("Stay below " + formatWeight(74.98) + ".");
    await save(page);
    await expect.poll(() => setGoals(changes).length).toBe(1);
    expect(setGoals(changes)[0].goal).toMatchObject({ weight: 74.98, startWeight: 75.02, stay: "beyond" });
  });

  test("a unit changed in another tab while the dialog is open converts the range and its limit", async ({ page, store, changes }) => {
    // 0.23 kg shows as 0.5 lb, and as 0.2 kg once the unit is kg.
    const goal = { weight: 74, startDate: dateBefore(28), startWeight: 83, rate: 0.5, milestones: 6, stay: "around", stayRange: 0.23 };
    store.seed(USER_ID, logOf(MOVING, { unit: "lb", goal }));
    await openOverview(page);
    await openGoal(page);
    await expectChosen(page, "around", "0.5");
    await store.run(USER_ID, { op: "set-units", units: { weight: "kg", height: "cm" } });
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await expect(page.locator("#goal-stay-range-unit")).toHaveText("kg");
    await expect(range(page)).toHaveValue("0.2");
    expect(await range(page).evaluate(input => input.validity.valid)).toBe(true);
    await save(page);
    await expect.poll(() => setGoals(changes).length).toBe(1);
    expect(setGoals(changes)[0].goal).toMatchObject({ stay: "around", stayRange: 0.23 });
  });

  test("a range of 0.2 kg, saved in kg, shows as 0.4 lb in pounds and saves unchanged", async ({ page, store, changes }) => {
    const goal = { weight: 74, startDate: dateBefore(28), startWeight: 83, rate: 0.5, milestones: 6, stay: "around", stayRange: 0.2 };
    store.seed(USER_ID, logOf(MOVING, { unit: "lb", goal }));
    await openOverview(page);
    await openGoal(page);
    await expectChosen(page, "around", "0.4");
    expect(await range(page).evaluate(input => input.validity.valid)).toBe(true);
    await save(page);
    await expect.poll(() => setGoals(changes).length).toBe(1);
    expect(setGoals(changes)[0].goal).toMatchObject({ stay: "around", stayRange: 0.2 });
    // A range typed below 0.5 lb that isn't the saved one is still turned down.
    await openGoal(page);
    await range(page).fill("0.3");
    expect(await range(page).evaluate(input => input.validity.valid)).toBe(false);
  });

  test("a goal saved before the choice shows as before, and opens on staying around it", async ({ page, store, changes }) => {
    const log = logOf(MOVING, { goal: { weight: 74, startDate: dateBefore(28), startWeight: 83, rate: 0.5, milestones: 6 } });
    store.seed(USER_ID, log);
    expect((await store.run(USER_ID)).log.goal.stay).toBe(null);
    await openOverview(page);
    const { goal, progress } = seen(log);
    await expect(page.locator("#goal-value")).toHaveText(numbersOnly(figures(goal.weight)));
    await expect(page.locator("#progress-note")).toHaveText(numbersOnly(progressNumbers(progress)));
    await openGoal(page);
    await expectChosen(page, "around", "1.0");
    await save(page);
    await expect.poll(() => setGoals(changes).length).toBe(1);
    expect(setGoals(changes)[0].goal).toEqual({ ...goal, stay: "around", stayRange: 1 });
  });
});

test.describe("the goal forecast", () => {
  test("forecasts from the target rate, then the last 3 weeks, then the rate since the start", async ({ page, store }) => {
    const log = logOf(MOVING, { goal: { weight: 74, startDate: dateBefore(28), startWeight: 83, rate: 0.5, milestones: 6 } });
    const { goal, progress, weeklyRate, overall, lastDate } = seen(log);
    expect(weeklyRate.state).toBe("moving");
    const rates = { committed: -goal.rate, current: weeklyRate.perWeek, overall };
    const forecasts = Object.fromEntries(Object.entries(rates).map(([source, perWeek]) => [source, forecastGoal(progress, perWeek, lastDate, TODAY)]));
    // Each rate lands on its own date, so the test can tell which one is used.
    expect(new Set(Object.values(forecasts).map(rows => rows.at(-1).date)).size).toBe(3);
    for (const rows of Object.values(forecasts)) expect(rows.every(row => row.days > 0 && row.date)).toBe(true);
    store.seed(USER_ID, log);
    await openOverview(page);
    await expect(page.locator("#forecast")).toBeVisible();
    await expect(page.locator('#rate-choice input[value="committed"]')).toBeChecked();

    for (const source of ["committed", "current", "overall"]) {
      if (source !== "committed") await page.locator(`#rate-choice input[value="${source}"]`).check();
      await expect(page.locator(`#rate-choice input[value="${source}"]`)).toBeChecked();
      await expectLead(page, forecasts[source], rates[source]);
      await expectRows(page, forecasts[source], progress);
    }
    await expect(page.locator("#rate-overall-name")).toContainText(shortDate(goal.startDate));
  });

  test("without a clear trend, a rate since the start or a target rate, there's no date, and Add a target rate opens the goal", async ({ page, store }) => {
    const start = dateBefore(7);
    const log = logOf(UNCLEAR, { goal: { weight: 74, startDate: start, startWeight: 83, rate: null, milestones: 6 } });
    const { progress, weeklyRate, overall } = seen(log);
    expect(progress.next).not.toBe(null);
    expect(weeklyRate.state).toBe("unclear");
    expect(overall).toBe(null);
    store.seed(USER_ID, log);
    await openOverview(page);
    const lead = page.locator("#forecast-lead");

    // With no target rate, the last 3 weeks are chosen first.
    await expect(page.locator('#rate-choice input[value="current"]')).toBeChecked();
    await expectNoForecastDate(page);
    await expect(lead).not.toHaveText(/\d/);

    // Since the start, which is too recent: the day that rate shows from.
    await page.locator('#rate-choice input[value="overall"]').check();
    await expectNoForecastDate(page);
    await expect(lead).toContainText(shortDate(dateOf(dayOf(start) + OVERALL_MIN_DAYS)));

    // The target rate, which the goal hasn't got.
    await page.locator('#rate-choice input[value="committed"]').check();
    await expectNoForecastDate(page);
    await expect(lead).not.toHaveText(/\d/);
    await lead.locator("[data-goal-rate]").click();
    await expect(page.locator("#goal-dialog")).toBeVisible();
    await expect(page.locator("#goal-rate")).toBeFocused();
  });
});

test.describe("the note about fast loss", () => {
  // Down about 1.4 kg a week, past the cap for a start weight of 71 kg.
  const FAST = i => 60 + i * 0.2 + (i % 2 ? 0.1 : -0.1);
  const goalFrom = start => ({ weight: 55, startDate: dateBefore(start), startWeight: 71, rate: null, milestones: 10 });

  test("shows after three weeks too fast, stays hidden after Hide through a reload, and shows again for a new goal", async ({ page, store, changes }) => {
    const log = logOf(FAST, { days: 60, goal: goalFrom(34) });
    const { entries, goal } = seen(log);
    expect(fastLossCaution(entries, goal, TODAY, "kg")).toBe(true);
    store.seed(USER_ID, log);
    await openOverview(page);
    const note = page.locator("#fast-loss");
    await expect(note).toBeVisible();

    await page.locator("#hide-fast-loss").click();
    await expect(note).toBeHidden();
    await page.reload();
    await expect(page.locator("#goal-progress")).toBeVisible();
    await expect(note).toBeHidden();

    // A new start date makes a new goal, whose note shows.
    await page.locator("#goal-label").click();
    await page.locator("#goal-start-date").fill(dateBefore(35));
    await page.locator("#goal-form [type=submit]").click();
    await expect(page.locator("#goal-dialog")).toBeHidden();
    await expect.poll(() => setGoals(changes).length).toBe(1);
    const saved = setGoals(changes)[0].goal;
    expect(saved.startDate).toBe(dateBefore(35));
    expect(fastLossCaution(entries, saved, TODAY, "kg")).toBe(true);
    await expect(note).toBeVisible();
  });

  test("doesn't show a day short of three weeks after the goal's first two", async ({ page, store }) => {
    const log = logOf(FAST, { days: 60, goal: goalFrom(33) });
    const { entries, goal } = seen(log);
    expect(fastLossCaution(entries, goal, TODAY, "kg")).toBe(false);
    store.seed(USER_ID, log);
    await openOverview(page);
    await expect(page.locator("#goal-progress")).toBeVisible();
    await expect(page.locator("#fast-loss")).toBeHidden();
  });
});

test("changing the weight unit redraws the goal, its progress and its forecast, and saves no goal", async ({ page, store, sent }) => {
  const log = logOf(MOVING, { goal: { weight: 74, startDate: dateBefore(28), startWeight: 83, rate: 0.5, milestones: 6 } });
  store.seed(USER_ID, log);
  await page.goto("/#settings");
  await expect(page.locator("#settings-view")).toBeVisible();
  for (const unit of ["kg", "lb", "st"]) {
    if (unit !== "kg") {
      await page.locator(`#settings-weight-units [data-unit="${unit}"]`).click();
      await expect(page.locator(`#settings-weight-units [data-unit="${unit}"]`)).toHaveAttribute("aria-pressed", "true");
    }
    const { goal, progress, lastDate } = seen(log, unit);
    const rows = forecastGoal(progress, -goal.rate, lastDate, TODAY);
    await expect(page.locator("#goal-value")).toHaveText(numbersOnly(figures(goal.weight, unit)));
    await expect(page.locator("#progress-note")).toHaveText(numbersOnly(progressNumbers(progress, unit)));
    await expect(page.locator("#forecast-rows td:nth-child(2)")).toHaveText(rows.map(row => numbersOnly(figures(row.weight, unit))));
    await expect(page.locator("#forecast-rows td:nth-child(3)")).toHaveText(rows.map(row => new RegExp("^" + escape(shortDate(row.date)) + "(\\D|$)")));
  }
  await page.goto("/#overview");
  await expect(page.locator("#forecast")).toBeVisible();
  const { goal, progress, lastDate } = seen(log, "st");
  await expectRows(page, forecastGoal(progress, -goal.rate, lastDate, TODAY), progress, "st");
  expect(sent.filter(op => op === "set-units")).toHaveLength(2);
  expect(sent).not.toContain("set-goal");
});

test.describe("the goal's range on the chart", () => {
  // A goal of 70 kg to stay within 1 kg of, under a log of 30 days between
  // 74 and 75.5 kg: the goal's line alone would leave 69 kg off the chart.
  const GOAL = { weight: 70, startDate: dateBefore(30), startWeight: 76, rate: 0.5, milestones: 4, stay: "around", stayRange: 1 };
  const rangeLog = (unit = "kg", goal = {}) => logOf(i => 74 + i * 0.05, { unit, goal: { ...GOAL, ...goal } });
  const band = page => page.locator("#trend-chart .goal-range");
  const key = page => page.locator("#legend-goal-range");

  // Where the chart puts weights: a weight in kg to its y in px, read back from
  // the gridlines and their labels, which are in the unit shown, with stones
  // labelled in stones and pounds on a scale of pounds. Also the plot's top
  // and bottom, from a date's gridline.
  async function chartAxes(page, unit) {
    const { grid, plot } = await page.locator("#trend-chart").evaluate(svg => ({
      grid: [...svg.querySelectorAll("line.grid")].map(line => [Number(line.getAttribute("y1")), line.nextElementSibling.textContent]),
      plot: (line => ({ top: Number(line.getAttribute("y1")), floor: Number(line.getAttribute("y2")) }))(svg.querySelector("line.grid-v"))
    }));
    const valueOf = label => {
      if (unit !== "st") return Number(label);
      const [, stones, pounds = "0"] = label.match(/^(\d+) st(?: ([\d.]+))?$/);
      return Number(stones) * 14 + Number(pounds);
    };
    const [[y1, label1], [y2, label2]] = [grid[0], grid.at(-1)];
    const [v1, v2] = [valueOf(label1), valueOf(label2)];
    const scale = unit === "kg" ? 1 : 1 / KG_PER_LB;
    // Gridlines sit half a pixel down, on the pixel grid.
    const y = kg => y1 - .5 + (kg * scale - v1) * (y2 - y1) / (v2 - v1);
    return { y, ...plot };
  }

  // The band's top and bottom, in px.
  const bandEdges = async page => {
    const [top, height] = await Promise.all(["y", "height"].map(name => band(page).getAttribute(name).then(Number)));
    return { top, bottom: top + height };
  };

  for (const unit of ["kg", "lb", "st"]) {
    test(`in ${unit}, a goal to stay around has a band from 69 to 71 kg under its line, which the y axis takes in, and the chart's name says it`, async ({ page, store }) => {
      // The data and the goal alone put the bottom of the axis above 69 kg.
      const { entries } = normalizeState(rangeLog(unit));
      const scale = unit === "kg" ? 1 : 1 / KG_PER_LB;
      const days = calculateTrend(entries, TODAY).days;
      expect(yDomain(days.map(p => ({ average: p.average * scale, weight: p.weight === null ? null : p.weight * scale })), 70 * scale).bottom).toBeGreaterThan(69 * scale);
      store.seed(USER_ID, rangeLog(unit));
      await openOverview(page);
      await expect(band(page)).toHaveCount(1);
      await expect(key(page)).toBeVisible();
      await expect(key(page)).toHaveText("Goal range");
      const { y, top, floor } = await chartAxes(page, unit);
      const edges = await bandEdges(page);
      expect(Math.abs(edges.top - y(71))).toBeLessThan(.1);
      expect(Math.abs(edges.bottom - y(69))).toBeLessThan(.1);
      // The whole band is inside the plot.
      expect(edges.top).toBeGreaterThanOrEqual(top);
      expect(edges.bottom).toBeLessThanOrEqual(floor);
      // Across the plot, as the goal's line is.
      const goalLine = page.locator("#trend-chart line.goal");
      expect(Number(await band(page).getAttribute("x"))).toBeCloseTo(Number(await goalLine.getAttribute("x1")), 1);
      expect(Number(await band(page).getAttribute("x")) + Number(await band(page).getAttribute("width"))).toBeCloseTo(Number(await goalLine.getAttribute("x2")), 1);
      // Under the goal's line, the weigh-ins and the average.
      const order = await page.locator("#trend-chart").evaluate(svg => {
        const at = selector => [...svg.children].indexOf(svg.querySelector(selector));
        return { band: at(".goal-range"), goal: at(".goal"), dot: at(".dot"), average: at(".avg, .avg-thin") };
      });
      expect(order.band).toBeGreaterThanOrEqual(0);
      expect(order.band).toBeLessThan(order.goal);
      expect(order.goal).toBeLessThan(order.dot);
      expect(order.dot).toBeLessThan(order.average);
      await expect(page.locator("#trend-chart")).toHaveAttribute("aria-label", new RegExp(escape(" Goal " + spokenWeight(70, unit) + ", staying within " + formatAmount(1, unit) + " of it.")));
    });
  }

  test("only a goal to stay around has a band and its key: not staying at it, below it, without a choice or without a goal", async ({ page, store }) => {
    for (const stay of ["at", "beyond", null]) {
      store.seed(USER_ID, rangeLog("kg", { stay, stayRange: null }));
      await openOverview(page);
      await expect(page.locator("#trend-chart line.goal")).toHaveCount(1);
      await expect(band(page)).toHaveCount(0);
      await expect(key(page)).toBeHidden();
      await expect(page.locator("#legend-goal")).toBeVisible();
      const name = await page.locator("#trend-chart").getAttribute("aria-label");
      expect(name).toContain(" Goal " + spokenWeight(70) + ".");
      expect(name).not.toContain("staying within");
    }
    store.seed(USER_ID, { ...rangeLog(), goal: null });
    await openOverview(page);
    await expect(band(page)).toHaveCount(0);
    await expect(key(page)).toBeHidden();
  });

  test("the band and its key go when the goal changes to staying at it, come back with staying around it, and go with the goal", async ({ page, store }) => {
    store.seed(USER_ID, rangeLog());
    await openOverview(page);
    await expect(band(page)).toHaveCount(1);
    await page.locator("#goal-label").click();
    await page.locator('#goal-form [name="stay"][value="at"]').check();
    await page.locator("#goal-form [type=submit]").click();
    await expect(page.locator("#goal-dialog")).toBeHidden();
    await expect(band(page)).toHaveCount(0);
    await expect(key(page)).toBeHidden();
    await page.locator("#goal-label").click();
    await page.locator('#goal-form [name="stay"][value="around"]').check();
    await page.locator("#goal-stay-range").fill("2.0");
    await page.locator("#goal-form [type=submit]").click();
    await expect(page.locator("#goal-dialog")).toBeHidden();
    await expect(band(page)).toHaveCount(1);
    await expect(key(page)).toBeVisible();
    const { y } = await chartAxes(page, "kg");
    const edges = await bandEdges(page);
    expect(Math.abs(edges.top - y(72))).toBeLessThan(.1);
    expect(Math.abs(edges.bottom - y(68))).toBeLessThan(.1);
    await page.locator("#goal-label").click();
    await page.locator("#clear-goal").click();
    await page.locator("#confirm-clear-goal").click();
    await expect(page.locator("#goal-dialog")).toBeHidden();
    await expect(page.locator("#legend-goal")).toBeHidden();
    await expect(band(page)).toHaveCount(0);
    await expect(key(page)).toBeHidden();
  });

  test("changing the weight unit keeps the band on the same weights", async ({ page, store }) => {
    store.seed(USER_ID, rangeLog());
    await openOverview(page);
    for (const unit of ["lb", "st", "kg"]) {
      await page.goto("/#settings");
      await expect(page.locator("#settings-view")).toBeVisible();
      await page.locator(`#settings-weight-units [data-unit="${unit}"]`).click();
      await expect(page.locator(`#settings-weight-units [data-unit="${unit}"]`)).toHaveAttribute("aria-pressed", "true");
      await page.goto("/#overview");
      await expect(band(page)).toHaveCount(1);
      await expect(page.locator("#trend-chart")).toHaveAttribute("aria-label", new RegExp(escape(", staying within " + formatAmount(1, unit) + " of it.")));
      const { y } = await chartAxes(page, unit);
      const edges = await bandEdges(page);
      expect(Math.abs(edges.top - y(71))).toBeLessThan(.1);
      expect(Math.abs(edges.bottom - y(69))).toBeLessThan(.1);
    }
  });

  for (const theme of ["light", "dark"]) {
    test(`with the forecast on, in the ${theme} theme, the forecast's band and the goal's range both show, in different fills`, async ({ page, store }) => {
      await page.addInitScript(value => {
        try { localStorage.setItem("baseline.theme.v1", value); } catch { /* The theme check then fails. */ }
      }, theme);
      // Weigh-ins through yesterday, coming down, so there's a forecast.
      store.seed(USER_ID, logOf(i => 72 + i * 0.1 + (i % 3 === 0 ? 0.3 : 0), { today: false, goal: { ...GOAL, weight: 71 } }));
      await openOverview(page);
      expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe(theme);
      await page.locator("#forecast-toggle").click();
      await expect(page.locator("#trend-chart .band")).toHaveCount(1);
      await expect(band(page)).toHaveCount(1);
      await expect(page.locator("#legend-forecast")).toBeVisible();
      await expect(key(page)).toBeVisible();
      const fills = await page.locator("#trend-chart").evaluate(svg => {
        const fill = selector => getComputedStyle(svg.querySelector(selector)).fill;
        const at = selector => [...svg.children].indexOf(svg.querySelector(selector));
        return { band: fill(".goal-range"), forecast: fill(".band"), bandAt: at(".goal-range"), forecastAt: at(".band") };
      });
      expect(fills.band).not.toBe(fills.forecast);
      expect(fills.band).not.toBe("none");
      // Under the forecast's band.
      expect(fills.bandAt).toBeLessThan(fills.forecastAt);
      const keys = await page.evaluate(() => [".key-goal-range", ".key-forecast"].map(selector => getComputedStyle(document.querySelector(selector)).backgroundColor));
      expect(keys[0]).not.toBe(keys[1]);
    });
  }
});

test.describe("starting a new goal", () => {
  // 150 days down from 95 to 80 kg. The goal, from the first day, to 88 kg,
  // was reached in the summer, so earlier summaries say so.
  const log = logOf(MOVING, { days: 150 });
  const old = { weight: 88, startDate: dateBefore(150), startWeight: 95, rate: 2.5, milestones: 2, stay: "at", stayRange: null };
  const { entries } = normalizeState(log);
  const reachedOn = goalReachedOn(old, calculateTrend(entries, TODAY).readings);
  // A month or year that also reached the first milestone says "… and your goal of 88.0 kg."
  const reachedNote = "your goal of " + formatWeight(88, "kg") + ".";
  const card = (page, list, title) => page.locator(list + " > li.month").filter({ has: page.locator("h3", { hasText: title }) });
  const monthTitle = new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(reachedOn + "T00:00:00Z"));
  const replaces = changes => changes.filter(change => change.op === "replace-goal");

  // Opens the goal dialog from the overview and switches it to a new goal.
  async function startNew(page) {
    await page.locator("#goal-label").click();
    await expect(page.locator("#goal-dialog")).toBeVisible();
    await expect(page.locator("#goal-title")).toHaveText("Edit your goal");
    await expect(page.locator("#goal-mode-note")).toBeHidden();
    await page.locator("#goal-mode-switch").click();
    await expect(page.locator("#goal-title")).toHaveText("Start a new goal");
  }

  test("keeps the reached goal in the history, so the summaries and the printout still say it was reached", async ({ page, store, changes }) => {
    expect(reachedOn > dateBefore(150) && reachedOn < dateBefore(30)).toBe(true);
    store.seed(USER_ID, { ...log, goal: old });
    await openOverview(page);
    await startNew(page);
    // A new goal from today, at today's average, with no target yet.
    const average = calculateTrend(entries, TODAY).current.average;
    await expect(page.locator("#goal-mode-note")).toBeVisible();
    await expect(page.locator("#goal-start-date")).toHaveValue(TODAY);
    await expect(page.locator("#goal-start-date")).toHaveAttribute("min", old.startDate);
    await expect(page.locator("#goal-start-weight")).toHaveValue(figures(average)[0]);
    await expect(page.locator("#goal-weight")).toHaveValue("");
    await expect(page.locator("#goal-weight")).toBeFocused();
    await expect(page.locator("#clear-goal")).toBeHidden();
    await page.locator("#goal-weight").fill("76");
    await page.locator("#goal-form [type=submit]").click();
    await expect(page.locator("#goal-dialog")).toBeHidden();
    await expect(page.locator("#toast")).toContainText("New goal started.");

    await expect.poll(() => replaces(changes).length).toBe(1);
    const [change] = replaces(changes);
    expect(change.endedOn).toBe(TODAY);
    expect(change.goal).toMatchObject({ weight: 76, startDate: TODAY, startWeight: Number(figures(average)[0]) });
    expect(setGoals(changes)).toEqual([]);
    const stored = (await store.run(USER_ID)).log;
    expect(stored.pastGoals).toEqual([{ id: change.archiveId, ...old, endDate: TODAY }]);
    expect(stored.goal).toEqual(normalizeGoal(change.goal));
    await expect(page.locator("#goal-value")).toHaveText(numbersOnly(figures(76)));

    // The month, week and year the old goal was reached still say so.
    await page.goto("/#monthly-summary");
    await expect(card(page, "#month-list", monthTitle).locator(".month-note")).toContainText(reachedNote);
    await page.goto("/#yearly-summary");
    await expect(card(page, "#year-list", TODAY.slice(0, 4)).locator(".month-note")).toContainText(reachedNote);
    await page.goto("/#weekly-summary");
    await expect(page.locator("#week-list .month-note").filter({ hasText: reachedNote })).toHaveCount(1);

    // So does the printout's month.
    await page.addInitScript(() => { window.print = () => {}; });
    await page.goto("/#monthly-summary");
    await page.locator("#print-months").click();
    await expect(page.locator("#print-summary")).toContainText(reachedNote);
  });

  test("editing a goal saves it in place and keeps no history", async ({ page, store, changes }) => {
    store.seed(USER_ID, { ...log, goal: { ...old, rate: 0.5 } });
    await openOverview(page);
    await page.locator("#goal-label").click();
    await page.locator("#goal-mode-switch").click();
    // Going back to editing restores the goal's own fields, and focus stays on the switch.
    await page.locator("#goal-mode-switch").click();
    await expect(page.locator("#goal-mode-switch")).toBeFocused();
    await expect(page.locator("#goal-title")).toHaveText("Edit your goal");
    await expect(page.locator("#goal-weight")).toHaveValue("88.0");
    await expect(page.locator("#goal-start-date")).toHaveValue(old.startDate);
    await expect(page.locator("#goal-start-date")).not.toHaveAttribute("min");
    await expect(page.locator("#clear-goal")).toBeVisible();
    await page.locator("#goal-weight").fill("87");
    await page.locator("#goal-form [type=submit]").click();
    await expect.poll(() => setGoals(changes).length).toBe(1);
    expect(replaces(changes)).toEqual([]);
    expect((await store.run(USER_ID)).log.pastGoals).toEqual([]);
    expect((await store.run(USER_ID)).log.goal.weight).toBe(87);
  });

  test("Undo brings back the old goal exactly, its old rate included, and empties the history", async ({ page, store, changes }) => {
    store.seed(USER_ID, { ...log, goal: old });
    await openOverview(page);
    await startNew(page);
    await page.locator("#goal-weight").fill("76");
    await page.locator("#goal-form [type=submit]").click();
    await expect.poll(async () => (await store.run(USER_ID)).log.pastGoals.length).toBe(1);
    await page.locator("#toast-actions").getByRole("button", { name: "Undo" }).click();
    await expect(page.locator("#toast")).toContainText("Previous goal restored.");
    await expect.poll(() => changes.filter(change => change.op === "restore-goal").length).toBe(1);
    const stored = (await store.run(USER_ID)).log;
    expect(stored.goal).toEqual(old);
    expect(stored.pastGoals).toEqual([]);
    await expect(page.locator("#goal-value")).toHaveText(numbersOnly(figures(88)));
    await page.reload();
    await expect(page.locator("#goal-value")).toHaveText(numbersOnly(figures(88)));
  });

  test("offline, starting a new goal and Undo wait on the device, survive a reload, and sync in order", async ({ page, store, sent, problems, network }) => {
    store.seed(USER_ID, { ...log, goal: old });
    await openOverview(page);
    await network.offline();
    await startNew(page);
    await page.locator("#goal-weight").fill("76");
    await page.locator("#goal-form [type=submit]").click();
    await expect(page.locator("#goal-value")).toHaveText(numbersOnly(figures(76)));
    await expect.poll(async () => (await outbox(page)).map(item => item.change.op)).toEqual(["replace-goal"]);
    await page.locator("#toast-actions").getByRole("button", { name: "Undo" }).click();
    await expect(page.locator("#goal-value")).toHaveText(numbersOnly(figures(88)));
    await expect.poll(async () => (await outbox(page)).map(item => item.change.op)).toEqual(["replace-goal", "restore-goal"]);
    await page.reload();
    await expect(page.locator("#goal-value")).toHaveText(numbersOnly(figures(88)));
    expect(sent.filter(op => op !== "consent")).toEqual([]);
    await network.online();
    await expect.poll(() => outbox(page)).toEqual([]);
    expect(sent.filter(op => op !== "consent")).toEqual(["replace-goal", "restore-goal"]);
    const stored = (await store.run(USER_ID)).log;
    expect(stored.goal).toEqual(old);
    expect(stored.pastGoals).toEqual([]);
    // Failing to reach the server offline is logged, and expected here.
    problems.consoleErrors.splice(0, Infinity, ...problems.consoleErrors.filter(text => !/^Unreachable:/.test(text)));
  });

  test("a goal removed on another device meanwhile stays removed, and the message says no new goal was started", async ({ page, store, changes }) => {
    store.seed(USER_ID, { ...log, goal: old });
    await openOverview(page);
    await startNew(page);
    // Another device removes the goal while this one still shows it.
    store.seed(USER_ID, { ...log, goal: null });
    await page.locator("#goal-weight").fill("76");
    await page.locator("#goal-form [type=submit]").click();
    await expect.poll(() => replaces(changes).length).toBe(1);
    await expect(page.locator("#toast")).toContainText("Your goal changed on another device");
    await expect(page.locator("#toast-actions").getByRole("button", { name: "Undo" })).toHaveCount(0);
    const stored = (await store.run(USER_ID)).log;
    expect([stored.goal, stored.pastGoals]).toEqual([null, []]);
    await expect(page.locator("#goal-label")).toHaveText("Set");
  });

  test("Undo after the past goal went elsewhere says so and changes nothing", async ({ page, store, changes }) => {
    store.seed(USER_ID, { ...log, goal: old });
    await openOverview(page);
    await startNew(page);
    await page.locator("#goal-weight").fill("76");
    await page.locator("#goal-form [type=submit]").click();
    await expect.poll(async () => (await store.run(USER_ID)).log.pastGoals.length).toBe(1);
    // Another device deletes the history, as Delete my data would, and keeps the new goal.
    const { goal } = (await store.run(USER_ID)).log;
    store.seed(USER_ID, { ...log, goal, pastGoals: [] });
    await page.locator("#toast-actions").getByRole("button", { name: "Undo" }).click();
    await expect(page.locator("#toast")).toContainText("no longer in your history");
    await expect.poll(() => changes.filter(change => change.op === "restore-goal").length).toBe(1);
    expect((await store.run(USER_ID)).log.goal).toEqual(goal);
    await expect(page.locator("#goal-value")).toHaveText(numbersOnly(figures(76)));
  });

  test("editing a goal that followed another keeps its start no earlier than the other ended", async ({ page, store, changes }) => {
    const past = { id: "goal-a", ...old, endDate: dateBefore(20) };
    store.seed(USER_ID, { ...log, goal: { weight: 78, startDate: dateBefore(20), startWeight: 82, rate: null, milestones: 4 }, pastGoals: [past] });
    await openOverview(page);
    await page.locator("#goal-label").click();
    await expect(page.locator("#goal-start-date")).toHaveAttribute("min", dateBefore(20));
    await page.locator("#goal-start-date").fill(dateBefore(21));
    await page.locator("#save-goal").click();
    await expect(page.locator("#goal-dialog")).toBeVisible();
    await page.locator("#goal-start-date").fill(dateBefore(20));
    await page.locator("#save-goal").click();
    await expect(page.locator("#goal-dialog")).toBeHidden();
    await expect.poll(() => setGoals(changes).map(change => change.goal.startDate)).toEqual([dateBefore(20)]);
  });

  test("the switch and the form are reachable by keyboard, and a new goal can't start before the old one", async ({ page, store, changes }) => {
    store.seed(USER_ID, { ...log, goal: { ...old, startDate: dateBefore(10), startWeight: 81 } });
    await openOverview(page);
    await page.locator("#goal-label").focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("#goal-weight")).toBeFocused();
    // The switch comes before the form, so Shift+Tab from the first field reaches it.
    await page.keyboard.press("Shift+Tab");
    await expect(page.locator("#goal-mode-switch")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator("#goal-title")).toHaveText("Start a new goal");
    await expect(page.locator("#goal-weight")).toBeFocused();
    await page.keyboard.type("76");
    await page.locator("#goal-start-date").fill(dateBefore(11));
    await page.locator("#save-goal").click();
    await expect(page.locator("#goal-dialog")).toBeVisible();
    expect(replaces(changes)).toEqual([]);
    await page.locator("#goal-start-date").fill(dateBefore(10));
    await page.locator("#save-goal").focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("#goal-dialog")).toBeHidden();
    await expect.poll(() => replaces(changes).map(change => change.endedOn)).toEqual([dateBefore(10)]);
  });
});

test.describe("past goals on the chart", () => {
  // 150 days down from 95 to 80 kg. A past goal of 86 kg ran from the first
  // day to 30 days ago, when a goal of 78 kg took over.
  const log = logOf(MOVING, { days: 150 });
  const PAST = { id: "goal-earlier", weight: 86, startDate: dateBefore(150), startWeight: 95, rate: null, milestones: 4, stay: null, stayRange: null, endDate: dateBefore(30) };
  const CURRENT = { weight: 78, startDate: dateBefore(30), startWeight: 83, rate: null, milestones: 4 };
  const pastLines = page => page.locator("#trend-chart line.goal-past");
  const key = page => page.locator("#legend-past-goal");
  const numbers = (locator, names) => locator.evaluate((node, names) => names.map(name => Number(node.getAttribute(name))), names);
  // The plot's left edge: where the gridlines start.
  const leftEdge = page => page.locator("#trend-chart line.grid").first().getAttribute("x1").then(Number);
  async function showRange(page, range) {
    await page.locator(`[data-range="${range}"]`).click();
    await expect(page.locator(`[data-range="${range}"]`)).toHaveAttribute("aria-pressed", "true");
  }

  test("on All, the past goal runs up to the handover, where the current goal's line starts, and its key shows", async ({ page, store }) => {
    store.seed(USER_ID, { ...log, goal: CURRENT, pastGoals: [PAST] });
    await openOverview(page);
    await showRange(page, "all");
    await expect(pastLines(page)).toHaveCount(1);
    await expect(key(page)).toBeVisible();
    await expect(page.locator("#legend-goal")).toBeVisible();
    const [x1, x2, y1, y2] = await numbers(pastLines(page), ["x1", "x2", "y1", "y2"]);
    const [goalX1, goalX2, goalY] = await numbers(page.locator("#trend-chart line.goal"), ["x1", "x2", "y1"]);
    expect(x1).toBe(await leftEdge(page));
    expect(x2).toBe(goalX1);
    expect(goalX1).toBeGreaterThan(x1);
    expect(goalX2).toBeGreaterThan(goalX1);
    // Flat, and higher than the lighter current goal.
    expect(y1).toBe(y2);
    expect(y1).toBeLessThan(goalY);
    // Under the current goal's line, and only the current goal has a label.
    const order = await page.locator("#trend-chart").evaluate(svg => [...svg.children].indexOf(svg.querySelector(".goal-past")) < [...svg.children].indexOf(svg.querySelector(".goal")));
    expect(order).toBe(true);
    await expect(page.locator("#trend-chart .goal-label")).toHaveCount(1);
    await expect(page.locator("#trend-chart")).toHaveAttribute("aria-label", new RegExp(escape(" Goal " + spokenWeight(78) + ". Earlier goal " + spokenWeight(86) + ", ")));
  });

  test("on 14D, after the handover, there's no past goal, its key is hidden, and the goal runs across the plot", async ({ page, store }) => {
    store.seed(USER_ID, { ...log, goal: CURRENT, pastGoals: [PAST] });
    await openOverview(page);
    await showRange(page, "all");
    await expect(key(page)).toBeVisible();
    await showRange(page, "14");
    await expect(pastLines(page)).toHaveCount(0);
    await expect(key(page)).toBeHidden();
    const [goalX1] = await numbers(page.locator("#trend-chart line.goal"), ["x1"]);
    expect(goalX1).toBe(await leftEdge(page));
    await expect(page.locator("#trend-chart")).not.toHaveAttribute("aria-label", /Earlier goal/);
  });

  test("a past goal outside the axis the rest of the chart needs is left out, and the axis doesn't change", async ({ page, store }) => {
    const gridOf = page => page.locator("#trend-chart").evaluate(svg => [...svg.querySelectorAll("line.grid")].map(line => [line.getAttribute("y1"), line.nextElementSibling.textContent]));
    store.seed(USER_ID, { ...log, goal: CURRENT, pastGoals: [] });
    await openOverview(page);
    await showRange(page, "all");
    const without = await gridOf(page);
    store.seed(USER_ID, { ...log, goal: CURRENT, pastGoals: [{ ...PAST, weight: 120 }] });
    await openOverview(page);
    await showRange(page, "all");
    await expect(page.locator("#trend-chart line.goal")).toHaveCount(1);
    await expect(pastLines(page)).toHaveCount(0);
    await expect(key(page)).toBeHidden();
    expect(await gridOf(page)).toEqual(without);
    // The current goal still starts at the handover.
    const [goalX1] = await numbers(page.locator("#trend-chart line.goal"), ["x1"]);
    expect(goalX1).toBeGreaterThan(await leftEdge(page));
  });

  test("a goal started today, without the forecast, keeps a short line and its label", async ({ page, store }) => {
    store.seed(USER_ID, { ...log, goal: { ...CURRENT, startDate: TODAY }, pastGoals: [{ ...PAST, endDate: TODAY }] });
    await openOverview(page);
    // On 30D the past goal of 86 kg is outside the axis, so only the goal shows.
    await expect(pastLines(page)).toHaveCount(0);
    await showRange(page, "all");
    await expect(page.locator("#trend-chart .forecast")).toHaveCount(0);
    const [goalX1, goalX2] = await numbers(page.locator("#trend-chart line.goal"), ["x1", "x2"]);
    expect(goalX2 - goalX1).toBeGreaterThanOrEqual(24 - .01);
    await expect(page.locator("#trend-chart .goal-label")).toBeVisible();
    await expect(pastLines(page)).toHaveCount(1);
  });

  test("a goal to stay around has its band from the handover on, and the past goal none", async ({ page, store }) => {
    store.seed(USER_ID, { ...log, goal: { ...CURRENT, stay: "around", stayRange: 1 }, pastGoals: [{ ...PAST, stay: "around", stayRange: 1 }] });
    await openOverview(page);
    await showRange(page, "all");
    await expect(page.locator("#trend-chart .goal-range")).toHaveCount(1);
    const [bandX, bandWidth] = await numbers(page.locator("#trend-chart .goal-range"), ["x", "width"]);
    const [goalX1, goalX2] = await numbers(page.locator("#trend-chart line.goal"), ["x1", "x2"]);
    expect(bandX).toBe(goalX1);
    expect(bandX + bandWidth).toBeCloseTo(goalX2, 1);
    expect(bandX).toBeGreaterThan(await leftEdge(page));
    await expect(pastLines(page)).toHaveCount(1);
  });
});

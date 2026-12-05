import assert from "node:assert/strict";
import test from "node:test";
import { GOAL_MIN_PX, SPARK_MIN_SPAN, SPARK_SIZE, calendarTicks, forecastWording, goalDates, goalLineStart, goalRange, goalSegments, goalRangeWords, lineParts, nearestIndex, rangeStart, roomForStems, separateLabel, sparklineView, stoneTick, weekdayOf, weekends, yDomain } from "../dist/chart.mjs";
import { KG_PER_LB, THIN_COUNT, calculateTrend, dateOf, dayOf, forecastTrend, formatAmount, formatRange, goalsOf, monthlyReports, normalizeGoal, normalizeState, spokenRange, spokenWeight, weightParts, yearlyReports } from "../dist/model.mjs";

const points = [{ average: 70, weight: 70.5 }, { average: 69.8, weight: null }, { average: 69.6, weight: 69.2 }];

test("the y-axis range takes in the goal so its line stays on screen", () => {
  const plain = yDomain(points);
  assert.ok(plain.bottom > 65 && plain.top < 75);
  const below = yDomain(points, 65);
  assert.ok(below.bottom < 65 && below.top > 70.5);
  const above = yDomain(points, 75);
  assert.ok(above.bottom < 69.2 && above.top > 75);
  assert.deepEqual(yDomain(points, 70), plain, "a goal inside the data's range changes nothing");
  assert.deepEqual(yDomain(points, null), plain);
});

test("a goal to stay around has a band from its range below it to as far above, and no other goal has one", () => {
  const around = { weight: 70, startDate: "2026-11-01", startWeight: 80, rate: null, milestones: 4, stay: "around", stayRange: 1 };
  assert.deepEqual(goalRange(around), { low: 69, high: 71 });
  assert.deepEqual(goalRange({ ...around, weight: 72.4, stayRange: 0.45 }), { low: 72.4 - 0.45, high: 72.4 + 0.45 });
  // A goal as normalizeGoal keeps it, for each choice.
  assert.deepEqual(goalRange(normalizeGoal(around, "kg")), { low: 69, high: 71 });
  for (const stay of ["at", "beyond", null]) {
    assert.equal(goalRange(normalizeGoal({ ...around, stay }, "kg")), null, String(stay));
    assert.equal(goalRange({ ...around, stay }), null, String(stay) + ", even with a range left over");
  }
  assert.equal(goalRange(null), null);
  assert.equal(goalRange(undefined), null);
  assert.equal(goalRange({ ...around, stayRange: null }), null);
  assert.equal(goalRange({ ...around, stayRange: 0 }), null);
  assert.equal(goalRange({ ...around, weight: NaN }), null);
});

test("a chart's name says a goal's range in the unit shown, as the overview says it", () => {
  // 1 kg is 2.2 lb, and stones give their ranges in pounds, as formatAmount does.
  const goal = { weight: 70, stay: "around", stayRange: 1 };
  assert.equal(goalRangeWords(goal, "kg"), ", staying within 1.0 kg of it");
  assert.equal(goalRangeWords(goal, "lb"), ", staying within 2.2 lb of it");
  assert.equal(goalRangeWords(goal, "st"), ", staying within 2.2 lb of it");
  // A range entered as 2 lb reads back as 2 lb.
  const pounds = { ...goal, stayRange: 2 * KG_PER_LB };
  for (const unit of ["lb", "st"]) assert.equal(goalRangeWords(pounds, unit), ", staying within " + formatAmount(2 * KG_PER_LB, unit) + " of it");
  assert.equal(goalRangeWords(pounds, "lb"), ", staying within 2.0 lb of it");
  assert.equal(goalRangeWords({ ...goal, stay: "at" }, "kg"), "");
  assert.equal(goalRangeWords(null, "kg"), "");
});

test("the y-axis range takes in a goal's band, as the chart passes it", () => {
  // The band as one more point, low and high, as TrendChart and printChartView pass it.
  const withBand = (goal, band) => yDomain([...points, { average: band.low, weight: band.high }], goal);
  const far = withBand(65, goalRange({ weight: 65, stay: "around", stayRange: 2 }));
  assert.ok(far.bottom < 63 && far.top > 70.5);
  const wide = withBand(70, goalRange({ weight: 70, stay: "around", stayRange: 3 }));
  assert.ok(wide.bottom < 67 && wide.top > 73, "a band wider than the data widens the axis both ways");
});

test("the goal label keeps clear of the average's label", () => {
  assert.equal(separateLabel(100, 140, 17, 0, 300), 100, "already clear");
  assert.equal(separateLabel(130, 140, 17, 0, 300), 123, "stays above");
  assert.equal(separateLabel(145, 140, 17, 0, 300), 157, "stays below");
  assert.equal(separateLabel(140, 140, 17, 0, 300), 157, "level goes below");
  assert.equal(separateLabel(292, 290, 17, 0, 300), 273, "no room below");
  assert.equal(separateLabel(8, 10, 17, 0, 300), 27, "no room above");
});

test("stones use grid steps of whole pounds or stones, labelled in stones and pounds", () => {
  const pounds = [{ average: 136, weight: 137.3 }, { average: 135.2, weight: 134.1 }];
  assert.equal(yDomain(pounds, null, [0.5, 1, 2, 7, 14]).step, 1);
  assert.equal(yDomain(pounds, 120, [0.5, 1, 2, 7, 14]).step, 7, "a goal two stones away widens the range");
  assert.equal(stoneTick(136), "9 st 10");
  assert.equal(stoneTick(140), "10 st");
  assert.equal(stoneTick(139.5), "9 st 13.5");
  assert.equal(stoneTick(140 - 1e-12), "10 st", "float error at a whole stone");
});

test("a minimum pad keeps a nearly flat series from filling the chart", () => {
  const flat = [{ average: 24.3, weight: null }, { average: 24.1, weight: null }];
  const padded = yDomain(flat, null, null, 1);
  assert.ok(padded.bottom <= 23.1 && padded.top >= 25.3);
  assert.equal(padded.step, 0.5);
  assert.deepEqual(yDomain(points, null, null, 0.25), yDomain(points), "the default pad is unchanged");
});

test("a pointer picks the point on its day, or the nearest one across a gap", () => {
  // Days 10 to 12, then a gap until day 20.
  const days = [10, 11, 12, 20, 21].map(day => ({ day }));
  assert.equal(nearestIndex(days, 11), 1, "an exact day");
  assert.equal(nearestIndex(days, 20), 3);
  assert.equal(nearestIndex(days, 11.4), 1, "part way through a day");
  assert.equal(nearestIndex(days, 11.6), 2);
  assert.equal(nearestIndex(days, 14), 2, "in a gap, the closer side: before it");
  assert.equal(nearestIndex(days, 18), 3, "in a gap, the closer side: after it");
  assert.equal(nearestIndex(days, 16), 2, "halfway goes to the earlier point");
  assert.equal(nearestIndex(days, 3), 0, "before the first point");
  assert.equal(nearestIndex(days, 10), 0, "the first point");
  assert.equal(nearestIndex(days, 21), 4, "the last point");
  assert.equal(nearestIndex(days, 40), 4, "after the last point");
  assert.equal(nearestIndex([{ day: 5 }], 0), 0, "a single point");
  assert.equal(nearestIndex([{ day: 5 }], 9), 0);
  assert.equal(nearestIndex([], 5), -1, "no points");
});

test("the nearest point matches a search through every point", () => {
  const days = [1, 2, 3, 7, 8, 30, 31, 32, 33, 60].map(day => ({ day }));
  for (let day = -5; day <= 65; day += .25) {
    let best = 0;
    days.forEach((point, i) => { if (Math.abs(point.day - day) < Math.abs(days[best].day - day)) best = i; });
    assert.equal(nearestIndex(days, day), best, "day " + day);
  }
});

test("a range starts as far back as it goes, but not before the first average", () => {
  const today = "2026-11-24";
  const end = dayOf(today);
  const trend = { days: [{ day: end - 50 }, { day: end }] };
  assert.equal(rangeStart(trend, "14", today), end - 13);
  assert.equal(rangeStart(trend, "30", today), end - 29);
  assert.equal(rangeStart(trend, "90", today), end - 50, "the log is shorter than the range");
  assert.equal(rangeStart({ days: [{ day: end - 800 }, { day: end }] }, "365", today), end - 364, "1Y shows the last 365 days, today among them");
  assert.equal(dateOf(rangeStart({ days: [{ day: end - 800 }] }, "365", today)), "2025-11-25");
  assert.equal(rangeStart(trend, "365", today), end - 50, "but not before the first average");
  assert.equal(rangeStart(trend, "all", today), end - 50);
  assert.equal(rangeStart({ days: [] }, "30", today), end, "an empty log");
  assert.equal(dateOf(rangeStart(trend, "14", today)), "2026-11-11");
});

// The line's pieces for weigh-ins on `days` (counted from 1 Mar 2026), through `through`.
const partsFor = (days, through) => {
  const start = dayOf("2026-03-01");
  const entries = days.map(day => ({ date: dateOf(start + day), weight: 80, note: null }));
  return lineParts(calculateTrend(entries, dateOf(start + through)).days)
    .map(part => [part.thin, part.points[0].day - start, part.points.at(-1).day - start]);
};

test("the line is thin until its average rests on 4 weigh-ins", () => {
  assert.equal(THIN_COUNT, 4);
  // Daily weigh-ins: days 0–2 have 1–3 of them, so the line into day 3 is the last thin piece.
  assert.deepEqual(partsFor([0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 9), [[true, 0, 3], [false, 3, 9]]);
  // Weekly weigh-ins never have more than 2 in 10 days.
  assert.deepEqual(partsFor([0, 7, 14, 21, 28], 28), [[true, 0, 28]]);
  // As older weigh-ins leave the window, a sparse log can thin out again: day
  // 16's average has days 9 and 16. Days 10–15 hold day 9's, from 5.
  assert.deepEqual(partsFor([0, 1, 2, 3, 9, 16], 16), [[true, 0, 3], [false, 3, 15], [true, 15, 16]]);
});

test("after a run's last weigh-in, the line is thin and holds, and a gap of 10 days breaks it", () => {
  // Daily to day 9, then three days without one: thin from day 9.
  assert.deepEqual(partsFor([0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 12), [[true, 0, 3], [false, 3, 9], [true, 9, 12]]);
  // Days 10–18 hold day 9's average, day 19 has none, and a new run starts on day 30.
  assert.deepEqual(partsFor([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 30, 31, 32, 33, 34], 34), [[true, 0, 3], [false, 3, 9], [true, 9, 18], [true, 30, 33], [false, 33, 34]]);
  // Days without a weigh-in inside a run aren't after its last one.
  assert.deepEqual(partsFor([0, 1, 2, 3, 4, 5, 9, 10], 10), [[true, 0, 3], [false, 3, 10]]);
});

test("a range that shows only the days after a weigh-in draws them thin, and one day is a piece of its own", () => {
  const start = dayOf("2026-03-01");
  const entries = [0, 1, 2, 3, 4].map(day => ({ date: dateOf(start + day), weight: 80, note: null }));
  const held = calculateTrend(entries, dateOf(start + 10)).days.filter(point => point.day >= start + 6);
  assert.deepEqual(lineParts(held).map(part => [part.thin, part.points.length]), [[true, 5]]);
  assert.deepEqual(lineParts(held.slice(-1)).map(part => [part.thin, part.points.length]), [[true, 1]]);
  assert.deepEqual(partsFor([0], 0), [[true, 0, 0]], "a first weigh-in");
  assert.deepEqual(lineParts([]), []);
  // Neighbouring pieces share a point, so the line stays joined.
  const parts = lineParts(calculateTrend(entries, dateOf(start + 8)).days);
  for (let i = 1; i < parts.length; i++) assert.equal(parts[i].points[0], parts[i - 1].points.at(-1));
});

// Dates as days, and back, for the calendar tests.
const days = (...dates) => dates.map(dayOf);
const datesOf = ticks => ticks.map(tick => dateOf(tick.day));
const labelsOf = ticks => ticks.map(tick => tick.label);

test("days of the week count from 1970-01-01, a Thursday", () => {
  assert.equal(weekdayOf(0), 4);
  assert.equal(weekdayOf(dayOf("2026-11-22")), 0, "a Sunday");
  assert.equal(weekdayOf(dayOf("2026-11-24")), 2, "a Tuesday");
  assert.equal(weekdayOf(dayOf("2026-11-28")), 6, "a Saturday");
  assert.equal(weekdayOf(-1), 3, "before 1970 too");
});

test("weekends are each Saturday and Sunday, cut short at either end", () => {
  const pairs = (start, end) => weekends(dayOf(start), dayOf(end)).map(pair => pair.map(dateOf));
  // Wednesday to the Tuesday two weeks on.
  assert.deepEqual(pairs("2026-11-18", "2026-12-01"), [["2026-11-21", "2026-11-22"], ["2026-11-28", "2026-11-29"]]);
  assert.deepEqual(pairs("2026-11-22", "2026-11-28"), [["2026-11-22", "2026-11-22"], ["2026-11-28", "2026-11-28"]], "starts on a Sunday, ends on a Saturday");
  assert.deepEqual(pairs("2026-11-23", "2026-11-27"), [], "Monday to Friday");
  assert.deepEqual(pairs("2026-11-21", "2026-11-21"), [["2026-11-21", "2026-11-21"]], "one Saturday");
});

test("up to two months, the dates are Mondays", () => {
  const [start, end] = days("2026-10-26", "2026-11-24");
  const { by, ticks } = calendarTicks(start, end, 5);
  assert.equal(by, "weeks");
  assert.deepEqual(datesOf(ticks), ["2026-10-26", "2026-11-02", "2026-11-09", "2026-11-16", "2026-11-23"]);
  assert.deepEqual(labelsOf(ticks), ["Oct 26", "Nov 2", "Nov 9", "Nov 16", "Nov 23"]);
  assert.ok(ticks.every(tick => weekdayOf(tick.day) === 1));
});

test("thinned Mondays keep to the calendar, so they stay put as the range moves", () => {
  for (let shift = 0; shift < 14; shift++) {
    const start = dayOf("2026-10-26") + shift;
    const { by, ticks } = calendarTicks(start, start + 43, 4);
    assert.equal(by, "weeks");
    assert.ok(ticks.length >= 2 && ticks.length <= 4, "shift " + shift);
    for (const tick of ticks) {
      assert.equal(weekdayOf(tick.day), 1);
      // Every other Monday, counted from 1970-01-05.
      assert.equal((tick.day - 4) / 7 % 2, 0, dateOf(tick.day));
    }
  }
  // Too many for every other Monday: every fourth.
  const [start, end] = days("2026-09-24", "2026-11-24");
  const thin = calendarTicks(start, end, 3).ticks;
  assert.ok(thin.length <= 3);
  assert.ok(thin.slice(1).every((tick, i) => tick.day - thin[i].day === 28));
});

test("a short span without a Monday is labelled at its ends", () => {
  const [tuesday, saturday] = days("2026-11-24", "2026-11-28");
  assert.deepEqual(calendarTicks(tuesday, saturday, 5), { by: "days", ticks: [{ day: tuesday, label: "Nov 24" }, { day: saturday, label: "Nov 28" }] });
  assert.deepEqual(calendarTicks(tuesday, tuesday, 5), { by: "days", ticks: [{ day: tuesday, label: "Nov 24" }] }, "one day");
});

test("longer spans are dated by month, with the year on each January", () => {
  const [start, end] = days("2026-08-27", "2026-11-24");
  const months = calendarTicks(start, end, 4);
  assert.equal(months.by, "months");
  assert.deepEqual(datesOf(months.ticks), ["2026-09-01", "2026-10-01", "2026-11-01"]);
  assert.deepEqual(labelsOf(months.ticks), ["Sep", "Oct", "Nov"]);
  const turn = calendarTicks(...days("2026-11-01", "2027-02-15"), 8);
  assert.deepEqual(labelsOf(turn.ticks), ["Nov", "Dec", "Jan 2027", "Feb"], "a year boundary");
  assert.equal(turn.ticks[0].day, dayOf("2026-11-01"), "a span that starts on the 1st includes it");
});

test("over years, months thin to every 2, 3 or 6, and then to years", () => {
  const [start, end] = days("2024-03-10", "2027-03-09");
  const every6 = calendarTicks(start, end, 8);
  assert.equal(every6.by, "months");
  assert.deepEqual(labelsOf(every6.ticks), ["Jul", "Jan 2025", "Jul", "Jan 2026", "Jul", "Jan 2027"]);
  const every3 = calendarTicks(...days("2025-11-25", "2026-11-24"), 4);
  assert.deepEqual(labelsOf(every3.ticks), ["Jan 2026", "Apr", "Jul", "Oct"]);
  const yearly = calendarTicks(start, end, 4);
  assert.equal(yearly.by, "years");
  assert.deepEqual(labelsOf(yearly.ticks), ["2025", "2026", "2027"]);
  assert.deepEqual(datesOf(yearly.ticks), ["2025-01-01", "2026-01-01", "2027-01-01"]);
  const decade = calendarTicks(...days("2005-06-01", "2026-11-24"), 6);
  assert.equal(decade.by, "years");
  assert.deepEqual(labelsOf(decade.ticks), ["2010", "2015", "2020", "2025"]);
});

test("lines from weigh-ins to the average need their weigh-ins 5 px apart, at the median", () => {
  const daily = Array.from({ length: 30 }, (_, i) => i);
  assert.equal(roomForStems(daily, 8.6), true, "30 days on a phone");
  assert.equal(roomForStems(daily, 5), true);
  assert.equal(roomForStems(daily, 4.9), false, "too close");
  assert.equal(roomForStems(daily.map(day => day * 7), 1), true, "weekly weigh-ins on a long range");
  assert.equal(roomForStems([3], 0.5), true, "one weigh-in");
  assert.equal(roomForStems([], 0.5), true);
  // Mostly daily with a few long breaks: the breaks don't make room.
  assert.equal(roomForStems([0, 1, 2, 3, 4, 30, 31, 32, 60], 3), false);
});

// A month of daily weigh-ins through the day before 2026-12-14, the weight on
// the day `i` days before that date being `weightOn(i)`, in kg.
function monthOf(weightOn) {
  const entries = [];
  for (let i = 30; i >= 1; i--) entries.push({ date: dateOf(dayOf("2026-12-14") - i), weight: Math.round(weightOn(i) * 100) / 100 });
  return normalizeState({ entries }).entries;
}

// Logs whose weekly trend is in each of its three states.
const TREND_LOGS = {
  moving: monthOf(i => 80 + i * 0.1 + (i % 3 === 0 ? 0.3 : 0)),
  steady: monthOf(i => 80 + (i % 2 ? 0.05 : -0.05)),
  unclear: monthOf(i => 80 + (i % 2 ? 1.2 : -1.2) + (i % 4 === 0 ? 0.8 : 0))
};

// The numbers in `text`, as written: "12 st 8.0 – 12 st 8.7" has 12, 8.0, 12 and 8.7.
const numbersIn = text => text.match(/\d+(\.\d+)?/g) ?? [];
// A weight's numbers as the chart prints them: ["79.1"], or ["12", "6.4"] in stones.
const figuresOf = (kg, unit) => weightParts(kg, unit).map(([number]) => number);

for (const unit of ["kg", "st"]) {
  test("the chart's forecast gives a moving trend's average and its likely range, in " + unit, () => {
    const forecast = forecastTrend(TREND_LOGS.moving, "2026-12-14", 14, unit);
    assert.equal(forecast.state, "moving");
    const last = forecast.points.at(-1);
    const words = forecastWording(forecast, last, unit);
    assert.deepEqual(numbersIn(words.label), figuresOf(last.average, unit), "the label is the average");
    assert.deepEqual(numbersIn(words.figure), figuresOf(last.average, unit));
    assert.deepEqual(numbersIn(words.detail), numbersIn(formatRange(last.low, last.high, unit)));
    assert.ok(words.spoken.includes(spokenWeight(last.average, unit) + ", likely " + spokenRange(last.low, last.high, unit)));
    assert.ok(words.summary.includes("about " + spokenWeight(last.average, unit) + ", likely " + spokenRange(last.low, last.high, unit)));
  });

  for (const state of ["steady", "unclear"]) {
    test("the chart's forecast gives only the likely range for " + (state === "unclear" ? "an " : "a ") + state + " trend, in " + unit, () => {
      const forecast = forecastTrend(TREND_LOGS[state], "2026-12-14", 14, unit);
      assert.equal(forecast.state, state);
      const last = forecast.points.at(-1);
      const words = forecastWording(forecast, last, unit);
      const range = [...figuresOf(last.low, unit), ...figuresOf(last.high, unit)];
      // The centre's last figure, such as 80.0 or the 8.4 of 12 st 8.4, is
      // neither end's, so finding it would mean the centre is given.
      const center = figuresOf(last.average, unit).at(-1);
      assert.ok(center !== figuresOf(last.low, unit).at(-1) && center !== figuresOf(last.high, unit).at(-1));
      // The same pair of figures as the words under the chart, from formatRange.
      assert.deepEqual(numbersIn(formatRange(last.low, last.high, unit)), range);
      assert.deepEqual(numbersIn(words.label), range);
      assert.deepEqual(numbersIn(words.figure), range);
      assert.equal(words.detail, "Likely forecast average");
      assert.deepEqual(numbersIn(words.spoken).slice(1), range, "after the 10 of 10-day, only the range");
      assert.deepEqual(numbersIn(words.summary).slice(-range.length), range);
      for (const text of [words.label, words.figure, words.spoken, words.summary]) {
        assert.ok(!numbersIn(text).includes(center), "no centre figure in " + text);
      }
      assert.doesNotMatch(words.summary, /about/);
      assert.match(words.summary, state === "steady" ? /your weight is steady/ : /your weekly trend isn’t clear yet/);
    });
  }
}

test("a forecast range that prints as one weight is that weight, as in formatRange", () => {
  const forecast = forecastTrend(TREND_LOGS.steady, "2026-12-14", 14, "kg");
  const first = forecast.points[0];
  assert.equal(formatRange(first.low, first.high, "kg"), "80.0 kg", "the band is narrow the day after the last weigh-in");
  const words = forecastWording(forecast, first, "kg");
  assert.equal(words.label, "80.0");
  assert.equal(words.figure, "80.0 kg");
});

// The monthly summary's small charts (sparklineView). Each is checked against
// the month's report from monthlyReports, as showMonths in app.mjs pairs them,
// and read back into days and kg through the plot's edges.
const SPARK_TODAY = "2026-11-20";
const SPARK_PLOT = { left: 3, right: SPARK_SIZE.width - 5, ceiling: 5, floor: SPARK_SIZE.height - 5 };
const datesFrom = (first, last) => Array.from({ length: dayOf(last) - dayOf(first) + 1 }, (_, i) => dateOf(dayOf(first) + i));
const weighIns = (dates, weightOn = () => 80) => dates.map((date, i) => ({ date, weight: Math.round(weightOn(i) * 100) / 100, note: null }));

// The month `month` ("2026-11") of `entries` on `today`: its report and chart.
// `goal` is one goal, or null, or a list of goals oldest first, as goalsOf returns them.
function sparkFor(entries, month, goal = null, { today = SPARK_TODAY, unit = "kg" } = {}) {
  const report = monthlyReports(entries, today, unit, goal).find(item => item.month === month);
  const view = report && sparklineView(calculateTrend(entries, today).days, { first: report.first, through: report.through, ...Array.isArray(goal) ? { goals: goal } : { goal } });
  return { report, view };
}
// Where `date` sits across a month's chart: its days run from the day before
// `first` through `through`.
const sparkX = (report, date) => SPARK_PLOT.left + (dayOf(date) - dayOf(report.first) + 1) / (dayOf(report.through) - dayOf(report.first) + 1) * (SPARK_PLOT.right - SPARK_PLOT.left);
const sparkKg = (view, y) => view.low + (SPARK_PLOT.floor - y) / (SPARK_PLOT.floor - SPARK_PLOT.ceiling) * (view.high - view.low);
const coordOf = value => Math.round(value * 100) / 100;
const pathPoints = d => [...d.matchAll(/[ML](-?[\d.]+) (-?[\d.]+)/g)].map(match => [Number(match[1]), Number(match[2])]);
const near = (actual, expected, tolerance, message) => assert.ok(Math.abs(actual - expected) <= tolerance, (message ?? "") + ": " + actual + " is not within " + tolerance + " of " + expected);
// The line's pieces and one-day runs, left to right, as [thin, points, first x, last x].
const sparkParts = view => [...view.pieces.map(piece => {
  const points = pathPoints(piece.d);
  return [piece.thin, points.length, points[0][0], points.at(-1)[0]];
}), ...view.points.map(point => [point.thin, 1, point.cx, point.cx])].sort((a, b) => a[2] - b[2]);

test("a month without a weigh-in, or with one day to draw, has no small chart", () => {
  // September 1–10, then one weigh-in on November 5: October has none, and
  // November has no average carried in from October 31.
  const entries = weighIns([...datesFrom("2026-09-01", "2026-09-10"), "2026-11-05"]);
  assert.equal(sparkFor(entries, "2026-10").report.count, 0);
  assert.equal(sparkFor(entries, "2026-10").view, null);
  assert.equal(sparkFor(entries, "2026-11").view, null, "one weigh-in and nothing carried in");
  assert.notEqual(sparkFor(entries, "2026-09").view, null);
  // A first weigh-in on October 31 is one day in October. November carries
  // its average in but has no weigh-in of its own.
  const late = weighIns(["2026-10-31"]);
  assert.equal(sparkFor(late, "2026-10").view, null);
  assert.equal(sparkFor(late, "2026-11").view, null);
  // With a weigh-in on November 1 too, November draws from October 31 to it.
  const two = sparkFor(weighIns(["2026-10-31", "2026-11-01"]), "2026-11");
  assert.deepEqual(sparkParts(two.view).map(([thin, points]) => [thin, points]), [[true, 2]]);
  assert.equal(sparklineView([], { first: "2026-11-01", through: SPARK_TODAY }), null);
});

test("a month's line starts from the average carried in, and ends with a dot on its last weigh-in", () => {
  // Daily from October 1 through November 12, losing 0.2 kg a day, so the
  // scale is November's own averages.
  const entries = weighIns(datesFrom("2026-10-01", "2026-11-12"), i => 84 - i * 0.2);
  const { report, view } = sparkFor(entries, "2026-11");
  assert.equal(report.start.date, "2026-10-31");
  assert.equal(report.end.date, "2026-11-12");
  assert.equal(view.viewBox, "0 0 " + SPARK_SIZE.width + " " + SPARK_SIZE.height);
  const line = view.pieces.flatMap(piece => pathPoints(piece.d));
  const [x0, y0] = line[0];
  near(x0, SPARK_PLOT.left, 0.01, "it starts at the left edge, the day before the 1st");
  near(sparkKg(view, y0), report.start.average, 0.001, "at the card's start");
  // The days after the last weigh-in, which hold its average, aren't drawn.
  near(line.at(-1)[0], sparkX(report, "2026-11-12"), 0.01, "it ends on the last weigh-in");
  assert.deepEqual([view.end.cx, view.end.cy], line.at(-1));
  near(sparkKg(view, view.end.cy), report.end.average, 0.001, "at the card's end");
  assert.ok(Math.max(...line.map(([x]) => x)) < SPARK_PLOT.right - 10, "the month runs on to today");
  // A falling month falls: each day lower (larger y) than the one before.
  for (let i = 1; i < line.length; i++) assert.ok(line[i][1] > line[i - 1][1]);
  assert.equal(view.low, Math.min(...calculateTrend(entries, SPARK_TODAY).days.filter(p => p.day >= dayOf("2026-10-31") && p.day <= dayOf("2026-11-12")).map(p => p.average)));

  // A log that starts partway through a month starts at its first weigh-in.
  const late = sparkFor(weighIns(datesFrom("2026-10-10", "2026-10-31"), i => 84 - i * 0.1), "2026-10");
  assert.equal(late.report.start.date, "2026-10-10");
  const first = pathPoints(late.view.pieces[0].d)[0];
  near(first[0], sparkX(late.report, "2026-10-10"), 0.01);
  near(sparkKg(late.view, first[1]), late.report.start.average, 0.001);
  // A whole past month runs to its last day, where its last weigh-in is.
  near(late.view.end.cx, SPARK_PLOT.right, 0.01);
});

test("a month's line is dashed and broken as lineParts says", () => {
  // September 1–4 and 8, then September 25–30: thin while the average rests on
  // fewer than 4 weigh-ins, thin while it holds September 8's, broken once
  // that is 10 days old, then thin again until a new run has 4.
  const entries = weighIns([...datesFrom("2026-09-01", "2026-09-04"), "2026-09-08", ...datesFrom("2026-09-25", "2026-09-30")]);
  const { report, view } = sparkFor(entries, "2026-09", null, { today: "2026-10-20" });
  const shown = calculateTrend(entries, "2026-10-20").days.filter(point => point.day >= dayOf("2026-08-31") && point.day <= dayOf("2026-09-30"));
  const expected = lineParts(shown).map(part => [part.thin, part.points.length, coordOf(sparkX(report, part.points[0].date)), coordOf(sparkX(report, part.points.at(-1).date))]);
  const actual = sparkParts(view);
  assert.deepEqual(actual.map(([thin, points]) => [thin, points]), expected.map(([thin, points]) => [thin, points]));
  for (let i = 0; i < expected.length; i++) {
    near(actual[i][2], expected[i][2], 0.01);
    near(actual[i][3], expected[i][3], 0.01);
  }
  // Each piece's first day, read back from where it starts.
  const firstDate = ([, , x]) => dateOf(Math.round(dayOf("2026-08-31") + (x - SPARK_PLOT.left) / (SPARK_PLOT.right - SPARK_PLOT.left) * 30));
  assert.deepEqual(actual.map(part => [part[0], firstDate(part)]), [[true, "2026-09-01"], [false, "2026-09-04"], [true, "2026-09-08"], [true, "2026-09-25"], [false, "2026-09-28"]]);
  // The break: the held line ends on the 17th, and the next run starts on the 25th.
  near(actual[2][3], sparkX(report, "2026-09-17"), 0.01);
});
test("a month that barely moves is drawn on a scale at least 1.5 kg tall, around its averages", () => {
  assert.equal(SPARK_MIN_SPAN, 1.5);
  const flat = sparkFor(weighIns(datesFrom("2026-10-01", "2026-11-15")), "2026-11").view;
  assert.equal(flat.high - flat.low, SPARK_MIN_SPAN);
  assert.equal(flat.low, 80 - SPARK_MIN_SPAN / 2);
  const middle = (SPARK_PLOT.ceiling + SPARK_PLOT.floor) / 2;
  for (const [, y] of flat.pieces.flatMap(piece => pathPoints(piece.d))) near(y, middle, 0.01);
  // Half a kilo of movement is a third of the height, not all of it.
  const small = sparkFor(weighIns(datesFrom("2026-10-01", "2026-11-15"), i => 80 - (i > 30 ? 0.5 : 0)), "2026-11").view;
  assert.equal(small.high - small.low, SPARK_MIN_SPAN);
  const ys = small.pieces.flatMap(piece => pathPoints(piece.d)).map(([, y]) => y);
  assert.ok(Math.max(...ys) - Math.min(...ys) < (SPARK_PLOT.floor - SPARK_PLOT.ceiling) / 2);
  // A month that moves more fills its height.
  const big = sparkFor(weighIns(datesFrom("2026-10-01", "2026-11-15"), i => 84 - i * 0.2), "2026-11").view;
  assert.ok(big.high - big.low > SPARK_MIN_SPAN);
  const bigYs = big.pieces.flatMap(piece => pathPoints(piece.d)).map(([, y]) => y);
  near(Math.min(...bigYs), SPARK_PLOT.ceiling, 0.01);
  near(Math.max(...bigYs), SPARK_PLOT.floor, 0.01);
});

test("a month's goal line starts with the goal, and is left out before it and when it's far off", () => {
  const entries = weighIns(datesFrom("2026-09-01", "2026-11-15"));
  const goal = (weight, startDate, extra = {}) => normalizeGoal({ weight, startDate, startWeight: 82, rate: null, milestones: 4, ...extra }, "kg");
  // A goal set on November 10 is drawn from the 10th in November, and not in October.
  const mid = sparkFor(entries, "2026-11", goal(79, "2026-11-10"));
  near(mid.view.goals[0].x1, sparkX(mid.report, "2026-11-10"), 0.01);
  near(mid.view.goals[0].x2, SPARK_PLOT.right, 0.01);
  near(sparkKg(mid.view, mid.view.goals[0].y), 79, 0.001);
  assert.ok(mid.view.low <= 79 && mid.view.high >= 80, "the scale takes the goal in");
  assert.equal(mid.view.high - mid.view.low, SPARK_MIN_SPAN);
  assert.deepEqual(sparkFor(entries, "2026-10", goal(79, "2026-11-10")).view.goals, [], "a month before the goal's start");
  assert.equal(sparkFor(entries, "2026-10", goal(79, "2026-11-10")).view.low, 80 - SPARK_MIN_SPAN / 2, "and its scale leaves it out");
  // A goal set on the month's last day has no width in it, so it's left out
  // like one set later (see the test of a goal starting on `through`).
  assert.deepEqual(sparkFor(entries, "2026-10", goal(79, "2026-10-31")).view.goals, []);
  assert.deepEqual(sparkFor(entries, "2026-10", goal(79, "2026-11-01")).view.goals, []);
  // A goal set before the month runs across it from the left edge.
  near(sparkFor(entries, "2026-10", goal(79, "2026-09-05")).view.goals[0].x1, SPARK_PLOT.left, 0.01);
  // A flat month's goal shows within 1.5 kg of it, and not beyond.
  assert.equal(sparkFor(entries, "2026-10", goal(78.5, "2026-09-05")).view.goals.length, 1);
  assert.equal(sparkFor(entries, "2026-10", goal(81.5, "2026-09-05")).view.goals.length, 1);
  for (const far of [78.4, 81.6, 70]) {
    const { view } = sparkFor(entries, "2026-10", goal(far, "2026-09-05"));
    assert.deepEqual(view.goals, [], String(far));
    assert.deepEqual(view.ranges, []);
    assert.equal(view.low, 80 - SPARK_MIN_SPAN / 2, "a far goal leaves the scale alone");
  }
  // A month that moves 3 kg shows a goal up to 3 kg past its lowest average.
  const falling = weighIns(datesFrom("2026-09-01", "2026-10-31"), i => 86 - i * 0.1);
  const { view: moving } = sparkFor(falling, "2026-10", null, { today: "2026-10-31" });
  const spread = moving.high - moving.low;
  assert.ok(spread > 2.5 && spread < 3.5, String(spread));
  const lowest = moving.low;
  assert.equal(sparkFor(falling, "2026-10", goal(Math.round((lowest - spread + 0.05) * 100) / 100, "2026-09-01"), { today: "2026-10-31" }).view.goals.length, 1);
  assert.deepEqual(sparkFor(falling, "2026-10", goal(Math.round((lowest - spread - 0.05) * 100) / 100, "2026-09-01"), { today: "2026-10-31" }).view.goals, []);
  assert.deepEqual(sparkFor(entries, "2026-10", null).view.goals, []);
});

test("a goal to stay around adds its band, cut to the plot, and other goals add none", () => {
  const entries = weighIns(datesFrom("2026-09-01", "2026-11-15"));
  const goal = extra => normalizeGoal({ weight: 79.5, startDate: "2026-11-10", startWeight: 82, rate: null, milestones: 4, ...extra }, "kg");
  // 79.5 kg ± 0.3 kg sits inside a scale from 79 to 80.5.
  const narrow = sparkFor(entries, "2026-11", goal({ stay: "around", stayRange: 0.3 }));
  assert.equal(narrow.view.ranges[0].x, narrow.view.goals[0].x1);
  near(narrow.view.ranges[0].x + narrow.view.ranges[0].width, SPARK_PLOT.right, 0.01);
  near(sparkKg(narrow.view, narrow.view.ranges[0].y), 79.8, 0.001);
  near(sparkKg(narrow.view, narrow.view.ranges[0].y + narrow.view.ranges[0].height), 79.2, 0.001);
  // ± 3 kg is taller than the plot, so it's cut to it.
  const wide = sparkFor(entries, "2026-11", goal({ stay: "around", stayRange: 3 })).view;
  assert.equal(wide.ranges[0].y, SPARK_PLOT.ceiling);
  near(wide.ranges[0].y + wide.ranges[0].height, SPARK_PLOT.floor, 0.01);
  assert.equal(wide.high - wide.low, SPARK_MIN_SPAN, "the band doesn't stretch the scale");
  for (const stay of ["at", "beyond", null]) {
    const { view } = sparkFor(entries, "2026-11", goal({ stay }));
    assert.equal(view.goals.length, 1, String(stay));
    assert.deepEqual(view.ranges, [], String(stay));
  }
  // Before the goal's start, no band either.
  assert.deepEqual(sparkFor(entries, "2026-10", goal({ stay: "around", stayRange: 0.3 })).view.ranges, []);
});

test("a month's small chart is the same in kg, pounds and stones", () => {
  const entries = weighIns(datesFrom("2026-08-20", "2026-11-12"), i => 86 - i * 0.06 + (i % 3) * 0.2);
  const goal = normalizeGoal({ weight: 81, startDate: "2026-10-12", startWeight: 85, rate: null, milestones: 4, stay: "around", stayRange: 0.5 }, "kg");
  for (const month of ["2026-08", "2026-09", "2026-10", "2026-11"]) {
    const kg = sparkFor(entries, month, goal).view;
    assert.notEqual(kg, null);
    for (const unit of ["lb", "st"]) assert.deepEqual(sparkFor(entries, month, goal, { unit }).view, kg, month + " in " + unit);
  }
});

// Past goals (see normalizePastGoals in model.mjs): each is drawn over its own
// dates, from its start date through its inclusive `endDate`.
const pastGoal = (weight, startDate, endDate, extra = {}) => ({ id: "goal-" + startDate, ...normalizeGoal({ weight, startDate, startWeight: 82, rate: null, milestones: 4, ...extra }, "kg"), endDate });
const nowGoal = (weight, startDate, extra = {}) => normalizeGoal({ weight, startDate, startWeight: 82, rate: null, milestones: 4, ...extra }, "kg");

test("a month inside a past goal's dates draws that goal across it, and nothing when it's far", () => {
  const entries = weighIns(datesFrom("2026-09-01", "2026-11-15"));
  // 79 kg from August 1 through November 10, then 79.5 kg from November 10.
  const goals = [pastGoal(79, "2026-08-01", "2026-11-10"), nowGoal(79.5, "2026-11-10")];
  const { view } = sparkFor(entries, "2026-10", goals);
  assert.equal(view.goals.length, 1, "only the past goal: the current one starts after October");
  near(view.goals[0].x1, SPARK_PLOT.left, 0.01);
  near(view.goals[0].x2, SPARK_PLOT.right, 0.01);
  near(sparkKg(view, view.goals[0].y), 79, 0.001);
  assert.deepEqual(view.ranges, []);
  // The same goal as the goal now draws the same line.
  assert.deepEqual(sparkFor(entries, "2026-10", [nowGoal(79, "2026-08-01")]).view, view);
  // A past goal far from the month's averages draws nothing, and leaves the scale alone.
  const far = sparkFor(entries, "2026-10", [pastGoal(70, "2026-08-01", "2026-11-10"), nowGoal(79.5, "2026-11-10")]).view;
  assert.deepEqual(far, sparkFor(entries, "2026-10").view);
});

test("a month where one goal handed over to the next draws both, meeting on the new goal's start", () => {
  const entries = weighIns(datesFrom("2026-09-01", "2026-11-15"));
  const goals = [pastGoal(79, "2026-08-01", "2026-11-10"), nowGoal(79.5, "2026-11-10")];
  const { report, view } = sparkFor(entries, "2026-11", goals);
  assert.equal(view.goals.length, 2);
  const [past, now] = view.goals;
  near(past.x1, SPARK_PLOT.left, 0.01);
  near(past.x2, sparkX(report, "2026-11-10"), 0.01);
  assert.equal(now.x1, past.x2, "they meet on November 10");
  near(now.x2, SPARK_PLOT.right, 0.01);
  near(sparkKg(view, past.y), 79, 0.001);
  near(sparkKg(view, now.y), 79.5, 0.001);
  assert.ok(view.low <= 79, "the scale takes both in");
  // Three goals in one month: each segment ends where the next starts.
  const three = sparkFor(entries, "2026-11", [pastGoal(79, "2026-08-01", "2026-11-05"), pastGoal(80.5, "2026-11-05", "2026-11-12"), nowGoal(79.5, "2026-11-12")]);
  assert.equal(three.view.goals.length, 3);
  assert.equal(three.view.goals[0].x2, three.view.goals[1].x1);
  assert.equal(three.view.goals[1].x2, three.view.goals[2].x1);
  near(three.view.goals[1].x1, sparkX(three.report, "2026-11-05"), 0.01);
  near(three.view.goals[1].x2, sparkX(three.report, "2026-11-12"), 0.01);
});

test("a past goal that ended before the month, or a goal that starts after it, draws nothing there", () => {
  const entries = weighIns(datesFrom("2026-09-01", "2026-11-15"));
  const plain = sparkFor(entries, "2026-11").view;
  // Ended in September, or on October 31, where November's chart starts.
  for (const end of ["2026-09-20", "2026-10-31"]) {
    const { view } = sparkFor(entries, "2026-11", [pastGoal(79, "2026-08-01", end, { stay: "around", stayRange: 0.3 })]);
    assert.deepEqual(view, plain, end);
  }
  // Ended on November 1: one day of it, from the left edge.
  const { report, view } = sparkFor(entries, "2026-11", [pastGoal(79, "2026-08-01", "2026-11-01")]);
  assert.equal(view.goals.length, 1);
  near(view.goals[0].x1, SPARK_PLOT.left, 0.01);
  near(view.goals[0].x2, sparkX(report, "2026-11-01"), 0.01);
  // September's chart has no line for a past goal that starts in October, nor for the goal now.
  assert.deepEqual(sparkFor(entries, "2026-09", [pastGoal(79, "2026-10-05", "2026-11-10"), nowGoal(79.5, "2026-11-10")]).view, sparkFor(entries, "2026-09").view);
});

test("a goal that lasted one day draws one day's width, and one replaced the day it started draws nothing", () => {
  const entries = weighIns(datesFrom("2026-09-01", "2026-11-15"));
  const { report, view } = sparkFor(entries, "2026-11", [pastGoal(79, "2026-11-05", "2026-11-06"), nowGoal(79.5, "2026-11-06")]);
  assert.equal(view.goals.length, 2);
  near(view.goals[0].x1, sparkX(report, "2026-11-05"), 0.01);
  near(view.goals[0].x2, sparkX(report, "2026-11-06"), 0.01);
  near(view.goals[0].x2 - view.goals[0].x1, (SPARK_PLOT.right - SPARK_PLOT.left) / 20, 0.02, "one of the 20 days across");
  // Started and replaced on November 5: none of its line, and the scale is the goal now's alone.
  const same = sparkFor(entries, "2026-11", [pastGoal(78.6, "2026-11-05", "2026-11-05"), nowGoal(79.5, "2026-11-05")]).view;
  assert.deepEqual(same, sparkFor(entries, "2026-11", nowGoal(79.5, "2026-11-05")).view);
});

test("a past goal to stay around draws its band over its own dates only", () => {
  const entries = weighIns(datesFrom("2026-09-01", "2026-11-15"));
  const goals = [pastGoal(79.5, "2026-10-20", "2026-11-10", { stay: "around", stayRange: 0.3 }), nowGoal(79.2, "2026-11-10")];
  // In November, from the left edge to November 10, where the goal now has no band.
  const nov = sparkFor(entries, "2026-11", goals);
  assert.equal(nov.view.ranges.length, 1);
  const [band] = nov.view.ranges;
  near(band.x, SPARK_PLOT.left, 0.01);
  assert.equal(band.x + band.width, nov.view.goals[0].x2);
  near(band.x + band.width, sparkX(nov.report, "2026-11-10"), 0.01);
  near(sparkKg(nov.view, band.y), 79.8, 0.001);
  near(sparkKg(nov.view, band.y + band.height), 79.2, 0.001);
  // In October, from October 20 to the right edge.
  const oct = sparkFor(entries, "2026-10", goals);
  assert.equal(oct.view.ranges.length, 1);
  near(oct.view.ranges[0].x, sparkX(oct.report, "2026-10-20"), 0.01);
  near(oct.view.ranges[0].x + oct.view.ranges[0].width, SPARK_PLOT.right, 0.01);
  // Both goals to stay around: a band each, meeting where the goals meet.
  const both = sparkFor(entries, "2026-11", [goals[0], nowGoal(79.2, "2026-11-10", { stay: "around", stayRange: 0.2 })]).view;
  assert.equal(both.ranges.length, 2);
  assert.equal(both.ranges[0].x + both.ranges[0].width, both.ranges[1].x);
  near(both.ranges[1].x + both.ranges[1].width, SPARK_PLOT.right, 0.01);
});

test("each goal is measured on its own: a far one is left out without changing the scale, and a near one still shows", () => {
  const entries = weighIns(datesFrom("2026-09-01", "2026-11-15"));
  const near79 = nowGoal(79.5, "2026-11-10");
  const alone = sparkFor(entries, "2026-11", near79).view;
  // A far past goal before a near goal now.
  const pastFar = sparkFor(entries, "2026-11", [pastGoal(70, "2026-08-01", "2026-11-10", { stay: "around", stayRange: 1 }), near79]).view;
  assert.deepEqual(pastFar, alone);
  // A near past goal before a far goal now: the past one shows, on the scale it would have alone.
  const pastNear = sparkFor(entries, "2026-11", [pastGoal(79, "2026-08-01", "2026-11-10"), nowGoal(90, "2026-11-10")]).view;
  assert.equal(pastNear.goals.length, 1);
  near(sparkKg(pastNear, pastNear.goals[0].y), 79, 0.001);
  assert.deepEqual(pastNear, sparkFor(entries, "2026-11", [pastGoal(79, "2026-08-01", "2026-11-10")]).view);
  // Two near goals on either side of the averages each pass on their own,
  // though together they span more than either alone.
  const sides = sparkFor(entries, "2026-11", [pastGoal(78.6, "2026-08-01", "2026-11-10"), nowGoal(81.4, "2026-11-10")]).view;
  assert.equal(sides.goals.length, 2);
  near(sides.low, 78.6, 0.001);
  near(sides.high, 81.4, 0.001);
  // A near goal that widens the scale doesn't pull in a far one: the far goal
  // is measured against the month's own averages, not the widened scale.
  const rising = weighIns(datesFrom("2026-09-01", "2026-11-15"), i => i < 61 ? 80 : 80 + (i - 61) * 0.3);
  const plain = sparkFor(rising, "2026-11").view;
  const spread = plain.high - plain.low;
  assert.ok(spread > SPARK_MIN_SPAN, String(spread));
  const lowGoal = Math.round((plain.low - spread + 0.2) * 10) / 10;
  const highGoal = Math.round((plain.high + spread + 0.3) * 10) / 10;
  const pulled = sparkFor(rising, "2026-11", [pastGoal(lowGoal, "2026-08-01", "2026-11-08"), nowGoal(highGoal, "2026-11-08")]).view;
  assert.equal(pulled.goals.length, 1, "only the near past goal");
  near(sparkKg(pulled, pulled.goals[0].y), lowGoal, 0.001);
  near(pulled.high, plain.high, 0.001, "the far goal leaves the top of the scale alone");
});

test("with no past goals, the goals of a log draw exactly what its one goal draws", () => {
  const entries = weighIns(datesFrom("2026-08-20", "2026-11-12"), i => 86 - i * 0.06 + (i % 3) * 0.2);
  for (const goal of [null, nowGoal(81, "2026-10-12", { stay: "around", stayRange: 0.5 }), nowGoal(83, "2026-08-01"), nowGoal(70, "2026-09-01")]) {
    for (const month of ["2026-08", "2026-09", "2026-10", "2026-11"]) {
      const one = sparkFor(entries, month, goal).view;
      assert.deepEqual(sparkFor(entries, month, goalsOf({ goal, pastGoals: [] })).view, one, month);
      assert.ok(one.goals.length <= 1 && one.ranges.length <= 1);
    }
  }
});

// The yearly summary's small charts: the same sparklineView over a year's
// `first` and `through` from yearlyReports, as showYears in app.mjs pairs them.
function yearSparkFor(entries, year, goal = null, { today = SPARK_TODAY, unit = "kg" } = {}) {
  const report = yearlyReports(entries, today, unit, goal).find(item => item.year === year);
  const view = report && sparklineView(calculateTrend(entries, today).days, { first: report.first, through: report.through, ...Array.isArray(goal) ? { goals: goal } : { goal } });
  return { report, view };
}
const yearGoal = (weight, startDate, extra = {}) => normalizeGoal({ weight, startDate, startWeight: 90, rate: null, milestones: 4, ...extra }, "kg");

test("a whole past year runs from December 31 before it through December 31, from the average carried over to a dot on its last weigh-in", () => {
  // Daily from 1 December 2024 through 31 December 2025, losing 0.01 kg a day.
  const entries = weighIns(datesFrom("2024-12-01", "2025-12-31"), i => 88 - i * 0.01);
  const { report, view } = yearSparkFor(entries, "2025");
  assert.equal(report.first, "2025-01-01");
  assert.equal(report.through, "2025-12-31");
  assert.equal(report.start.date, "2024-12-31", "carried over from the year before");
  const line = view.pieces.flatMap(piece => pathPoints(piece.d));
  near(line[0][0], SPARK_PLOT.left, 0.01, "it starts at the left edge, December 31 before the year");
  near(sparkKg(view, line[0][1]), report.start.average, 0.001, "at the card's start");
  near(view.end.cx, SPARK_PLOT.right, 0.01, "it ends at the right edge, on December 31");
  assert.deepEqual([view.end.cx, view.end.cy], line.at(-1));
  near(sparkKg(view, view.end.cy), report.end.average, 0.001, "at the card's end");
  // Every day of the year and the day before it is a point: 366 in 2025.
  assert.equal(line.length, 366);
  assert.equal(view.points.length, 0);
  assert.ok(view.pieces.every(piece => !piece.thin), "a daily log carried over is never thin");
  for (let i = 1; i < line.length; i++) assert.ok(line[i][0] > line[i - 1][0] && line[i][1] > line[i - 1][1], "falling left to right at " + i);
  // Its scale is the year's own: 3.65 kg of loss fills the height.
  near(view.high - view.low, 3.65, 0.02);
  near(Math.min(...line.map(([, y]) => y)), SPARK_PLOT.ceiling, 0.01);
  near(Math.max(...line.map(([, y]) => y)), SPARK_PLOT.floor, 0.01);
});

test("the year so far runs through today, and ends on its last weigh-in", () => {
  // Every other day from 1 March 2026 through 12 November, then nothing up to today, November 20.
  const entries = weighIns(datesFrom("2026-03-01", "2026-11-12").filter((_, i) => i % 2 === 0), i => 84 - i * 0.02);
  const { report, view } = yearSparkFor(entries, "2026");
  assert.equal(report.partial, true);
  assert.equal(report.through, SPARK_TODAY);
  assert.equal(report.start.date, "2026-03-01", "a log that starts partway through the year starts at its first weigh-in");
  const last = entries.at(-1).date;
  const line = view.pieces.flatMap(piece => pathPoints(piece.d));
  near(line[0][0], sparkX(report, "2026-03-01"), 0.01, "a late start sits where it fell");
  near(sparkKg(view, line[0][1]), report.start.average, 0.001);
  near(view.end.cx, sparkX(report, last), 0.01, "it ends on the last weigh-in, short of today");
  assert.ok(view.end.cx < SPARK_PLOT.right - 1);
  near(sparkKg(view, view.end.cy), report.end.average, 0.001);
  assert.equal(report.end.date, last);
});

test("a year without a weigh-in, or with one day to draw, has no small chart", () => {
  // 2024 has none, and 2025's one weigh-in on 20 March has nothing carried in.
  const entries = weighIns([...datesFrom("2023-06-01", "2023-06-30"), "2025-03-20"]);
  assert.equal(yearSparkFor(entries, "2024").report.count, 0);
  assert.equal(yearSparkFor(entries, "2024").view, null);
  assert.equal(yearSparkFor(entries, "2025").view, null);
  assert.notEqual(yearSparkFor(entries, "2023").view, null);
  // A first weigh-in on December 31 is one day in its year.
  assert.equal(yearSparkFor(weighIns(["2025-12-31"]), "2025").view, null);
  // With a weigh-in on January 1 too, the next year draws from December 31 to it.
  const two = yearSparkFor(weighIns(["2025-12-31", "2026-01-01"]), "2026").view;
  assert.deepEqual(sparkParts(two).map(([thin, points]) => [thin, points]), [[true, 2]]);
});

test("a year's line is dashed and broken as lineParts says, as on the monthly charts", () => {
  // Daily from 1 January to 31 March 2025, three in May, then daily from
  // 1 August to 15 October: thin while it holds 31 March's average, broken
  // after 10 days, a short thin run in May, then thin until 4 weigh-ins.
  const entries = weighIns([...datesFrom("2025-01-01", "2025-03-31"), "2025-05-05", "2025-05-07", "2025-05-09", ...datesFrom("2025-08-01", "2025-10-15")], i => 85 - i * 0.02);
  const { report, view } = yearSparkFor(entries, "2025");
  const shown = calculateTrend(entries, SPARK_TODAY).days.filter(point => point.day >= dayOf("2024-12-31") && point.day <= dayOf("2025-10-15"));
  const expected = lineParts(shown).map(part => [part.thin, part.points.length, coordOf(sparkX(report, part.points[0].date)), coordOf(sparkX(report, part.points.at(-1).date))]);
  const actual = sparkParts(view);
  assert.ok(expected.length >= 5, "the year has several pieces: " + expected.length);
  assert.deepEqual(actual.map(([thin, points]) => [thin, points]), expected.map(([thin, points]) => [thin, points]));
  for (let i = 0; i < expected.length; i++) {
    near(actual[i][2], expected[i][2], 0.01);
    near(actual[i][3], expected[i][3], 0.01);
  }
  // The held line after March 31 ends on April 9, as the monthly one after
  // September 8 ends on the 17th, and the May run starts on the 5th.
  const held = actual.find(part => part[0] && part[2] >= coordOf(sparkX(report, "2025-03-31")) - 0.01 && part[2] < coordOf(sparkX(report, "2025-04-02")));
  near(held[3], sparkX(report, "2025-04-09"), 0.01);
  assert.ok(actual.some(part => Math.abs(part[2] - sparkX(report, "2025-05-05")) <= 0.01));
  // It ends with the dot on October 15, and draws nothing after.
  near(view.end.cx, sparkX(report, "2025-10-15"), 0.01);
});

test("a year that barely moves is drawn on a scale at least 1.5 kg tall", () => {
  const flat = yearSparkFor(weighIns(datesFrom("2025-01-01", "2025-12-31")), "2025").view;
  assert.equal(flat.high - flat.low, SPARK_MIN_SPAN);
  assert.equal(flat.low, 80 - SPARK_MIN_SPAN / 2);
});

test("a year's goal line starts with the goal, and is left out for a year that ended before it, and when it's far off", () => {
  // Daily through 2025 and 2026 so far, losing 0.005 kg a day: about 1.8 kg in 2025.
  const entries = weighIns(datesFrom("2025-01-01", "2026-11-15"), i => 82 - i * 0.005);
  // A goal set on 1 July 2026 is drawn from July 1 in 2026, and not in 2025.
  const mid = yearSparkFor(entries, "2026", yearGoal(78, "2026-07-01"));
  near(mid.view.goals[0].x1, sparkX(mid.report, "2026-07-01"), 0.01);
  near(mid.view.goals[0].x2, SPARK_PLOT.right, 0.01);
  near(sparkKg(mid.view, mid.view.goals[0].y), 78, 0.001);
  assert.ok(mid.view.low <= 78, "the scale takes the goal in");
  const before = yearSparkFor(entries, "2025", yearGoal(78, "2026-07-01")).view;
  assert.deepEqual(before.goals, [], "a year that ended before the goal's start");
  assert.deepEqual(before.ranges, []);
  assert.deepEqual(before, yearSparkFor(entries, "2025").view, "and its scale leaves it out");
  // A goal set on the year's last day has no width in it, so it's left out
  // with the scale as it was, and one set before the year runs from its left edge.
  assert.deepEqual(yearSparkFor(entries, "2025", yearGoal(79, "2025-12-31")).view, yearSparkFor(entries, "2025").view);
  near(yearSparkFor(entries, "2025", yearGoal(79, "2024-06-01")).view.goals[0].x1, SPARK_PLOT.left, 0.01);
  // 2025's averages run from about 82 down to about 80.2, so a goal within
  // that spread below its lowest shows, and one further doesn't.
  const { view: plain } = yearSparkFor(entries, "2025");
  const spread = plain.high - plain.low;
  assert.ok(spread > SPARK_MIN_SPAN, String(spread));
  assert.equal(yearSparkFor(entries, "2025", yearGoal(Math.round((plain.low - spread + 0.05) * 100) / 100, "2025-01-01")).view.goals.length, 1);
  for (const far of [Math.round((plain.low - spread - 0.05) * 100) / 100, 70, 90]) {
    const { view } = yearSparkFor(entries, "2025", yearGoal(far, "2025-01-01", { stay: "around", stayRange: 0.5 }));
    assert.deepEqual(view.goals, [], String(far));
    assert.deepEqual(view.ranges, [], String(far));
    assert.deepEqual([view.low, view.high], [plain.low, plain.high], "a far goal leaves the scale alone");
  }
});

test("a year's goal to stay around adds its band from the goal's start, cut to the plot", () => {
  const entries = weighIns(datesFrom("2025-01-01", "2026-11-15"));
  const goal = extra => yearGoal(79.5, "2026-03-01", { stay: "around", stayRange: 0.3, ...extra });
  const { report, view } = yearSparkFor(entries, "2026", goal());
  assert.equal(view.ranges[0].x, view.goals[0].x1);
  near(view.ranges[0].x, sparkX(report, "2026-03-01"), 0.01);
  near(view.ranges[0].x + view.ranges[0].width, SPARK_PLOT.right, 0.01);
  near(sparkKg(view, view.ranges[0].y), 79.8, 0.001);
  near(sparkKg(view, view.ranges[0].y + view.ranges[0].height), 79.2, 0.001);
  const wide = yearSparkFor(entries, "2026", goal({ stayRange: 3 })).view;
  assert.equal(wide.ranges[0].y, SPARK_PLOT.ceiling);
  near(wide.ranges[0].y + wide.ranges[0].height, SPARK_PLOT.floor, 0.01);
  assert.deepEqual(yearSparkFor(entries, "2026", goal({ stay: "at" })).view.ranges, []);
  assert.deepEqual(yearSparkFor(entries, "2025", goal()).view.ranges, [], "none in the year before the goal");
});

test("a year's small chart is the same in kg, pounds and stones", () => {
  const entries = weighIns(datesFrom("2024-05-10", "2026-11-12"), i => 90 - i * 0.008 + (i % 3) * 0.2);
  const goal = normalizeGoal({ weight: 84, startDate: "2025-08-12", startWeight: 88, rate: null, milestones: 4, stay: "around", stayRange: 0.5 }, "kg");
  for (const year of ["2024", "2025", "2026"]) {
    const kg = yearSparkFor(entries, year, goal).view;
    assert.notEqual(kg, null);
    for (const unit of ["lb", "st"]) assert.deepEqual(yearSparkFor(entries, year, goal, { unit }).view, kg, year + " in " + unit);
  }
});

test("a year draws each goal over its own dates, past goals included", () => {
  const entries = weighIns(datesFrom("2025-01-01", "2026-11-15"), i => 82 - i * 0.005);
  const goals = [
    { id: "goal-a", ...yearGoal(80.5, "2024-06-01", { stay: "around", stayRange: 0.4 }), endDate: "2026-03-01" },
    { id: "goal-b", ...yearGoal(70, "2026-03-01"), endDate: "2026-07-01" },
    yearGoal(79.5, "2026-07-01")
  ];
  // 2025 is inside the first goal's dates: its line and band across the year.
  const y2025 = yearSparkFor(entries, "2025", goals);
  assert.equal(y2025.view.goals.length, 1);
  near(y2025.view.goals[0].x1, SPARK_PLOT.left, 0.01);
  near(y2025.view.goals[0].x2, SPARK_PLOT.right, 0.01);
  near(sparkKg(y2025.view, y2025.view.goals[0].y), 80.5, 0.001);
  assert.equal(y2025.view.ranges.length, 1);
  near(y2025.view.ranges[0].x + y2025.view.ranges[0].width, SPARK_PLOT.right, 0.01);
  // 2026: the first goal until March 1, its band with it, nothing for the far
  // second goal, and the goal now from July 1.
  const y2026 = yearSparkFor(entries, "2026", goals);
  assert.equal(y2026.view.goals.length, 2);
  near(y2026.view.goals[0].x2, sparkX(y2026.report, "2026-03-01"), 0.01);
  near(sparkKg(y2026.view, y2026.view.goals[0].y), 80.5, 0.001);
  near(y2026.view.goals[1].x1, sparkX(y2026.report, "2026-07-01"), 0.01);
  near(y2026.view.goals[1].x2, SPARK_PLOT.right, 0.01);
  near(sparkKg(y2026.view, y2026.view.goals[1].y), 79.5, 0.001);
  assert.equal(y2026.view.ranges.length, 1);
  assert.equal(y2026.view.ranges[0].x + y2026.view.ranges[0].width, y2026.view.goals[0].x2);
  assert.ok(y2026.view.low > 75, "the far goal leaves the scale alone");
});

// The weight chart's and the printed chart's goals (goalSegments), over a
// plot from START to END, days counted as dayOf counts them.
const SEG_START = dayOf("2026-06-01");
const SEG_END = dayOf("2026-12-04");
const segGoal = (weight, startDate, extra = {}) => ({ weight, startDate, startWeight: 90, rate: null, milestones: 4, stay: null, stayRange: null, ...extra });
const pastSeg = (weight, startDate, endDate, extra = {}) => ({ id: "goal-" + startDate, ...segGoal(weight, startDate, extra), endDate });
const segments = (goals, domain = {}) => goalSegments(goals, { start: SEG_START, end: SEG_END, ...domain });
// A plot 600 px wide from 40 px, as the caller maps days.
const segX = day => 40 + (day - SEG_START) / (SEG_END - SEG_START) * 600;

test("with no past goals, the current goal runs across the whole plot, as it always has", () => {
  const goal = segGoal(70, "2026-11-01");
  const view = segments([goal]);
  assert.deepEqual(view.past, []);
  assert.deepEqual(view.current, { goal, weight: 70, band: null, from: SEG_START, to: SEG_END });
  // From the plot's left edge, wherever the goal started.
  assert.equal(goalLineStart(view.current.from, SEG_START, segX, 40, 640), 40);
  assert.deepEqual(segments([segGoal(70, "2020-01-01")]).current.from, SEG_START);
  assert.deepEqual(goalSegments([], { start: SEG_START, end: SEG_END }), { current: null, past: [] });
  assert.deepEqual(goalSegments(null, { start: SEG_START, end: SEG_END }), { current: null, past: [] });
});

test("a handover inside the plot draws the past goal up to it and the current goal on from it, meeting on one day", () => {
  const past = pastSeg(82, "2026-03-01", "2026-09-15");
  const goal = segGoal(75, "2026-09-15");
  const view = segments([past, goal]);
  const handover = dayOf("2026-09-15");
  assert.deepEqual(view.past, [{ goal: past, weight: 82, from: SEG_START, to: handover }]);
  assert.equal(view.current.from, handover);
  assert.equal(view.current.to, SEG_END);
  assert.equal(goalLineStart(view.current.from, SEG_START, segX, 40, 640), segX(handover));
  assert.equal(segX(view.past[0].to), goalLineStart(view.current.from, SEG_START, segX, 40, 640));
  // A past goal that started inside the plot starts there.
  const later = pastSeg(82, "2026-07-01", "2026-09-15");
  assert.equal(segments([later, goal]).past[0].from, dayOf("2026-07-01"));
  // Two past goals in a row meet too, and the current goal starts at the newest's end.
  const older = pastSeg(85, "2026-01-01", "2026-07-01");
  const two = segments([older, later, goal]);
  assert.deepEqual(two.past.map(segment => [segment.weight, segment.from, segment.to]), [[85, SEG_START, dayOf("2026-07-01")], [82, dayOf("2026-07-01"), handover]]);
  assert.equal(two.current.from, handover);
});

test("a past goal that ended before the plot starts draws nothing, and the current goal runs from the left edge", () => {
  const goal = segGoal(75, "2026-05-01");
  for (const endDate of ["2026-05-01", "2026-06-01"]) {
    const view = segments([pastSeg(82, "2026-01-01", endDate), goal]);
    assert.deepEqual(view.past, [], endDate);
    assert.equal(view.current.from, SEG_START, endDate);
    assert.equal(goalLineStart(view.current.from, SEG_START, segX, 40, 640), 40);
  }
  // A goal that ended on the plot's second day has a day's width.
  assert.equal(segments([pastSeg(82, "2026-01-01", "2026-06-02"), goal]).past[0].to, SEG_START + 1);
});

test("a past goal outside the axis the rest of the chart needs is left out, so the axis never widens for it", () => {
  const goal = segGoal(75, "2026-09-15");
  const points = [{ average: 76, weight: 76.4 }, { average: 74.5, weight: 74 }];
  for (const unit of ["kg", "lb"]) {
    const scale = unit === "kg" ? 1 : 1 / KG_PER_LB;
    const scaled = points.map(point => ({ average: point.average * scale, weight: point.weight * scale }));
    const domain = yDomain(scaled, goal.weight * scale);
    const far = pastSeg(95, "2026-03-01", "2026-09-15");
    const near = pastSeg(76, "2026-03-01", "2026-09-15");
    const view = segments([far, goal], { bottom: domain.bottom, top: domain.top, scale });
    assert.deepEqual(view.past, [], unit);
    // The current goal still hands over on the past goal's end day.
    assert.equal(view.current.from, dayOf("2026-09-15"), unit);
    assert.deepEqual(segments([near, goal], { bottom: domain.bottom, top: domain.top, scale }).past.map(segment => segment.weight), [76], unit);
    // Just inside the padding still draws; just past it doesn't.
    assert.equal(segments([pastSeg(domain.top / scale - .01, "2026-03-01", "2026-09-15"), goal], { ...domain, scale }).past.length, 1, unit);
    assert.equal(segments([pastSeg(domain.top / scale + .01, "2026-03-01", "2026-09-15"), goal], { ...domain, scale }).past.length, 0, unit);
    assert.equal(segments([pastSeg(domain.bottom / scale - .01, "2026-03-01", "2026-09-15"), goal], { ...domain, scale }).past.length, 0, unit);
  }
});

test("a current goal started on the plot's last day keeps a stub of GOAL_MIN_PX before its label", () => {
  assert.equal(GOAL_MIN_PX, 24);
  const view = segments([pastSeg(82, "2026-03-01", "2026-12-04"), segGoal(75, "2026-12-04")]);
  assert.equal(view.current.from, SEG_END);
  assert.equal(goalLineStart(view.current.from, SEG_START, segX, 40, 640), 640 - GOAL_MIN_PX);
  // So does one whose handover falls a day before, closer than the stub.
  const dayBefore = segments([pastSeg(82, "2026-03-01", "2026-12-03"), segGoal(75, "2026-12-03")]);
  assert.ok(segX(dayBefore.current.from) > 640 - GOAL_MIN_PX);
  assert.equal(goalLineStart(dayBefore.current.from, SEG_START, segX, 40, 640), 640 - GOAL_MIN_PX);
  // A handover further back than the stub starts the line at the handover.
  const earlier = segments([pastSeg(82, "2026-03-01", "2026-11-01"), segGoal(75, "2026-11-01")]);
  assert.equal(goalLineStart(earlier.current.from, SEG_START, segX, 40, 640), segX(dayOf("2026-11-01")));
  // A handover after the plot's last day (as on the printed chart, after the last weigh-in) is the last day.
  assert.equal(goalSegments([pastSeg(82, "2026-03-01", "2026-12-06"), segGoal(75, "2026-12-06")], { start: SEG_START, end: SEG_END }).current.from, SEG_END);
});

test("the current goal's band covers its own days, from the handover, and past goals have no band", () => {
  const around = { stay: "around", stayRange: 1 };
  const goal = segGoal(75, "2026-09-15", around);
  const view = segments([pastSeg(82, "2026-03-01", "2026-09-15", around), goal]);
  assert.deepEqual(view.current.band, { low: 74, high: 76 });
  assert.equal(view.current.from, dayOf("2026-09-15"));
  assert.equal(view.past.length, 1);
  assert.ok(!("band" in view.past[0]));
  assert.equal(segments([goal]).current.from, SEG_START);
  assert.equal(segments([segGoal(75, "2026-09-15")]).current.band, null);
});

test("a past goal that lasted one day draws a day's width, and one replaced the day it started draws nothing", () => {
  const goal = segGoal(75, "2026-09-16");
  const oneDay = segments([pastSeg(82, "2026-09-15", "2026-09-16"), goal]);
  assert.deepEqual(oneDay.past.map(segment => [segment.from, segment.to]), [[dayOf("2026-09-15"), dayOf("2026-09-16")]]);
  const sameDay = segments([pastSeg(82, "2026-09-16", "2026-09-16"), goal]);
  assert.deepEqual(sameDay.past, []);
  assert.equal(sameDay.current.from, dayOf("2026-09-16"));
  // A past goal without a current one is still drawn, and a goal without a weight is left out.
  assert.deepEqual(segments([pastSeg(82, "2026-03-01", "2026-09-15")]), { current: null, past: [{ goal: pastSeg(82, "2026-03-01", "2026-09-15"), weight: 82, from: SEG_START, to: dayOf("2026-09-15") }] });
  assert.equal(segments([{ ...goal, weight: null }]).current, null);
});

test("a past goal's dates read from its start through its end, with the year once within a year", () => {
  assert.equal(goalDates(pastSeg(82, "2026-06-01", "2026-11-20")), "Jun 1 through Nov 20, 2026");
  assert.equal(goalDates(pastSeg(82, "2025-12-01", "2026-01-20")), "Dec 1, 2025 through Jan 20, 2026");
});

test("a current goal that starts on a small chart's last day draws nothing and leaves the scale alone", () => {
  // Daily through November 15, losing 0.05 kg a day, so the month's own
  // spread (0.75 kg) is under SPARK_MIN_SPAN and a goal near it would widen the scale.
  const entries = weighIns(datesFrom("2026-09-01", "2026-11-15"), i => 84 - i * 0.05);
  const goal = (weight, startDate, extra = {}) => normalizeGoal({ weight, startDate, startWeight: 82, rate: null, milestones: 4, ...extra }, "kg");
  for (const [month, through] of [["2026-10", "2026-10-31"], ["2026-11", SPARK_TODAY]]) {
    const plain = sparkFor(entries, month).view;
    for (const extra of [{}, { stay: "around", stayRange: 1 }]) {
      // Below the line, so it would pull the scale down if it counted.
      const { view } = sparkFor(entries, month, goal(plain.low - 1, through, extra));
      assert.deepEqual(view.goals, [], month + ": no goal line");
      assert.deepEqual(view.ranges, [], month + ": no band");
      assert.deepEqual(view, plain, month + ": the same scale and line as with no goal");
    }
    // A day earlier it has width, so it draws and widens the scale.
    const before = sparkFor(entries, month, goal(plain.low - 1, dateOf(dayOf(through) - 1))).view;
    assert.equal(before.goals.length, 1);
    assert.ok(before.low < plain.low);
  }
  // As the last of several goals, too: a past goal ending on `through` keeps its line.
  const past = pastGoal(80.5, "2026-09-01", "2026-10-31");
  assert.equal(past.endDate, "2026-10-31");
  const handover = sparkFor(entries, "2026-10", [past, goal(70, "2026-10-31")]).view;
  assert.equal(handover.goals.length, 1);
  assert.deepEqual(handover, sparkFor(entries, "2026-10", [past]).view);
});

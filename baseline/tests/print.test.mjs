import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { CONSENT_VERSION, averageChanges, bmi, bodyFatHistory, calculateTrend, dateOf, dayOf, formatWeight, goalProgress, goalReachedOn, logStatus, monthlyReports, normalizeState, oneDecimal, overallRate, prettyDate, rateAsOf, recentRange, weeklyTrendWords } from "../dist/model.mjs";
import { forecastView, progressView } from "../dist/goal.mjs";
import { monthView, signedAmount } from "../dist/log-views.mjs";
import { percent } from "../dist/words.mjs";
import { STONE_STEPS, coord as coordOf, goalRange, goalRangeWords, lineLabel, lineParts, stoneTick, yDomain } from "../dist/chart.mjs";
import { KG_PER_LB, THIN_COUNT } from "../dist/model.mjs";
import { PRINT_CHART_DAYS, PRINT_CHART_SIZE, PRINT_MONTHS, printChartView, printView } from "../dist/print.mjs";

// The printed summary: what printView in print.mjs says for an active log, one
// as of an earlier weigh-in, a lapsed one and an empty one, with and without
// a goal (in progress, reached, kept), BMI and body fat shown or hidden, and
// its months, in each weight unit. Every figure it should match is worked out
// here with model.mjs, goal.mjs and log-views.mjs, as app.mjs works out the
// overview and the monthly summary.

const UNITS = ["kg", "lb", "st"];
const TODAY = "2026-12-14";
const before = days => dateOf(dayOf(TODAY) - days);
const short = date => date.slice(0, 4) === TODAY.slice(0, 4) ? prettyDate(date) : prettyDate(date, "full");
const full = date => prettyDate(date, "full");

// Weigh-ins of `weightOn(i)` kg on each day from `from` days before today
// through `to` days before it, oldest first, skipping days `skip` says to.
function daily(from, to, weightOn, skip = () => false) {
  const entries = [];
  for (let i = from; i >= to; i--) if (!skip(i)) entries.push({ date: before(i), weight: Math.round(weightOn(i) * 100) / 100 });
  return entries;
}
// Down about 0.7 kg a week, with day-to-day swings.
const MOVING = i => 80 + i * 0.1 + (i % 3 === 0 ? 0.3 : 0);

const logOf = (entries, extra = {}) => normalizeState({
  started: true, consent: { version: CONSENT_VERSION, at: "2026-06-01T09:00:00Z" }, units: { weight: "kg", height: "cm" }, entries, ...extra
});
const inUnit = (log, weight) => normalizeState({ ...log, units: { ...log.units, weight } });

// 200 days through today, with a gap of no weigh-ins through October, a
// height, the male formula, waists and a note on a weigh-in.
const SKIP_OCTOBER = i => before(i).slice(0, 7) === "2026-10";
const LONG = logOf(daily(200, 0, MOVING, SKIP_OCTOBER).map((entry, index) => index === 5 ? { ...entry, note: "after the trip" } : entry), {
  height: 180, sex: "male", waists: [{ date: before(30), waist: 96 }, { date: before(2), waist: 94 }]
});
// 40 days through 3 days ago, so the summary is as of an earlier weigh-in.
const AS_OF = logOf(daily(40, 3, MOVING), { height: 180 });
// 40 days that ended 20 days ago: a lapsed log.
const LAPSED = logOf(daily(60, 20, MOVING), { height: 180 });

// What the overview and the monthly summary work out for `log` today (see render).
function seen(log) {
  const unit = log.units.weight;
  const trend = calculateTrend(log.entries, TODAY);
  const status = logStatus(log.entries, TODAY);
  const since = status.lastDate !== TODAY ? status.lastDate : null;
  return { unit, trend, status, since, weeklyRate: rateAsOf(log.entries, TODAY, unit), highLow: trend.current ? recentRange(log.entries, status.lastDate) : null };
}

test("print.mjs reads only its arguments and model.mjs, chart.mjs, goal.mjs, log-views.mjs and words.mjs, never the page", async () => {
  const source = await readFile(new URL("../dist/print.mjs", import.meta.url), "utf8");
  const code = source.replace(/^\s*\/\/.*$/gm, "");
  assert.deepEqual([...code.matchAll(/^import\b[^;]*?\bfrom\s+"([^"]+)"/gm)].map(match => match[1]), ["./model.mjs", "./chart.mjs", "./goal.mjs", "./log-views.mjs", "./words.mjs"]);
  assert.doesNotMatch(code.replace(/"(?:[^"\\]|\\.)*"/g, '""'), /(?<![.\w])(document|window|navigator|localStorage|sessionStorage|location|state|account|clerk)\b|\$\(/);
});

test("an empty log has nothing to print, and neither has one whose only weigh-ins are after today", () => {
  assert.equal(printView(logOf([]), TODAY), null);
  assert.equal(printView(logOf([{ date: dateOf(dayOf(TODAY) + 1), weight: 80 }]), TODAY), null);
});

test("the header gives the log's dates, the last weigh-in it's as of and the day it's printed, and nothing about the account", () => {
  const log = normalizeState({ ...LONG, reminder: { hour: 8, timeZone: "Europe/London", devices: ["https://push.example/device"] } });
  const view = printView(log, TODAY);
  assert.equal(view.heading, "Baseline summary");
  assert.equal(view.range, full(log.entries[0].date) + " to " + full(TODAY) + " · " + log.entries.length + " weigh-ins");
  assert.equal(view.asOf, "As of " + full(TODAY) + ", your last weigh-in");
  assert.equal(view.printed, "Printed " + full(TODAY));
  // No notes, and nothing of the agreement, the reminder or the devices.
  const text = JSON.stringify(view);
  for (const leak of ["after the trip", "push.example", "London", CONSENT_VERSION, "2026-06-01"]) assert.ok(!text.includes(leak), leak);

  // As of an earlier weigh-in, and printed later.
  const later = printView(AS_OF, TODAY);
  assert.equal(later.asOf, "As of " + full(before(3)) + ", your last weigh-in");
  assert.equal(later.printed, "Printed " + full(TODAY));
  // One weigh-in.
  assert.equal(printView(logOf([{ date: before(1), weight: 80 }]), TODAY).range, full(before(1)) + " · 1 weigh-in");
});

test("an active log's average, trend, changes and high and low match the overview, in kg, lb and st", () => {
  for (const base of [LONG, AS_OF]) {
    for (const unit of UNITS) {
      const log = inUnit(base, unit);
      const { trend, status, since, weeklyRate, highLow } = seen(log);
      const view = printView(log, TODAY);
      const weight = kg => formatWeight(kg, unit);
      assert.equal(view.average.title, "10-day average");
      assert.equal(view.average.value, weight(trend.current.average));
      assert.equal(view.average.stale, false);
      const spread = " · highest " + weight(highLow.high.weight) + ", lowest " + weight(highLow.low.weight);
      assert.equal(view.average.detail, (since ? "As of " + short(since) + " · from " : "From ") + trend.current.count + " weigh-ins" + (since ? " in " : " in the last ") + "10 days" + spread);
      assert.deepEqual(view.trend, weeklyTrendWords(weeklyRate, unit));
      assert.deepEqual(view.changes, averageChanges(trend, unit).map(({ days, change }) => ({ label: days === null ? "All-time change" : days + "-day change", value: signedAmount(change, unit), note: "" })));
      assert.ok(view.changes.length >= 3);
      assert.equal(view.changesPending, "");
      assert.deepEqual(view.highLow, [
        { label: "Highest in 10 days", value: weight(highLow.high.weight), note: short(highLow.high.date) },
        { label: "Lowest in 10 days", value: weight(highLow.low.weight), note: short(highLow.low.date) }
      ]);
      assert.equal(view.figuresNote, since ? "As of " + short(since) + ", your last weigh-in." : "");
      assert.equal(status.kind, "active");
    }
  }
  assert.match(printView(AS_OF, TODAY).average.detail, /^As of Dec 11 · from \d+ weigh-ins in 10 days · highest /);
  assert.match(printView(LONG, TODAY).average.detail, /^From \d+ weigh-ins in the last 10 days · highest /);
});

test("a lapsed log is dated to its last weigh-in, with the overview's wording for its average", () => {
  for (const unit of UNITS) {
    const log = inUnit(LAPSED, unit);
    const { status } = seen(log);
    const view = printView(log, TODAY);
    const weight = kg => formatWeight(kg, unit);
    const last = before(20);
    assert.equal(status.kind, "lapsed");
    assert.equal(view.asOf, "As of " + full(last) + ", your last weigh-in");
    assert.equal(view.average.title, "Last 10-day average");
    assert.equal(view.average.value, weight(status.lastAverage));
    assert.equal(view.average.stale, true);
    assert.equal(view.average.detail, "Your last weigh-in was " + short(last) + ", 20 days ago. Your average then was " + weight(status.lastAverage) + ".");
    // The figures are those as of the last weigh-in, and say so.
    const trend = calculateTrend(log.entries, last);
    assert.equal(view.figuresNote, "As of " + short(last) + ", your last weigh-in.");
    assert.deepEqual(view.trend, weeklyTrendWords(rateAsOf(log.entries, last, unit), unit));
    assert.deepEqual(view.changes.map(item => item.value), averageChanges(trend, unit).map(({ change }) => signedAmount(change, unit)));
    const highLow = recentRange(log.entries, last);
    assert.deepEqual(view.highLow.map(item => item.note), [short(highLow.high.date), short(highLow.low.date)]);
  }
});

test("a short log says when its weekly trend and changes show", () => {
  const view = printView(logOf(daily(3, 0, MOVING)), TODAY);
  assert.deepEqual(view.trend, { lead: null, rest: "Your weekly trend shows after 8 weigh-ins over 2 weeks." });
  assert.deepEqual(view.changes, []);
  assert.equal(view.changesPending, "Your 7-day change shows once your log is a week old.");
  // One weigh-in has no high and low.
  assert.deepEqual(printView(logOf([{ date: TODAY, weight: 80 }]), TODAY).highLow, []);
  // After a break, the trend returns.
  const back = printView(logOf([...daily(60, 30, MOVING), ...daily(2, 0, MOVING)]), TODAY);
  assert.deepEqual(back.trend, { lead: null, rest: "Your weekly trend returns after 8 weigh-ins over 2 weeks." });
});

test("BMI and body fat show only when the overview shows them and they have a value", () => {
  for (const unit of UNITS) {
    const log = inUnit(LONG, unit);
    const latest = log.entries.at(-1);
    const estimate = bodyFatHistory(log.entries, log.waists, log.sex, TODAY).findLast(point => point.bodyFat !== null);
    const both = [
      { label: "BMI", value: oneDecimal(bmi(latest.weight, 180)), note: short(latest.date) },
      { label: "Body fat", value: percent(estimate.bodyFat), note: short(estimate.date) }
    ];
    assert.deepEqual(printView(log, TODAY).body, both);
    const prefer = preferences => printView(normalizeState({ ...log, preferences }), TODAY).body;
    assert.deepEqual(prefer({ showBmi: false, showBodyFat: true }), [both[1]]);
    assert.deepEqual(prefer({ showBmi: true, showBodyFat: false }), [both[0]]);
    assert.deepEqual(prefer({ showBmi: false, showBodyFat: false }), []);
  }
  // Without a height there's no BMI, and without a formula or a waist no body fat.
  assert.deepEqual(printView(normalizeState({ ...LONG, height: null }), TODAY).body.map(item => item.label), ["Body fat"]);
  assert.deepEqual(printView(normalizeState({ ...LONG, sex: null }), TODAY).body.map(item => item.label), ["BMI"]);
  assert.deepEqual(printView(normalizeState({ ...LONG, waists: [] }), TODAY).body.map(item => item.label), ["BMI"]);
  assert.equal(printView(LONG, TODAY).body[0].value, oneDecimal(bmi(LONG.entries.at(-1).weight, 180)));
});

// Goals on LONG, whose average is about 80 kg today.
const goalOf = goal => normalizeState({ ...LONG, goal: { startDate: before(120), milestones: 5, ...goal } });

test("a goal in progress shows its weight, start, milestones, progress and forecast in goal.mjs's words", () => {
  for (const unit of UNITS) {
    for (const rate of [0.5, null]) {
      const log = inUnit(goalOf({ weight: 75, startWeight: 92, rate }), unit);
      const { trend, status, weeklyRate } = seen(log);
      const view = printView(log, TODAY).goal;
      const progress = goalProgress(log.goal, trend.current.average, unit);
      const weight = kg => formatWeight(kg, unit);
      assert.ok(!progress.reached && progress.completed > 0);
      assert.deepEqual(view.figures, [
        { label: "Goal", value: weight(75), note: "" },
        { label: "Start", value: weight(92), note: short(before(120)) },
        { label: "Milestones reached", value: progress.completed + " of 5", note: "" }
      ]);
      const shown = progressView(progress, { unit, since: null, today: TODAY });
      assert.deepEqual(view.progress, { lead: shown.note.lead, rest: shown.note.rest, prefix: "" });
      assert.match(view.progress.lead, / to go$/);
      const forecast = forecastView({ goal: log.goal, progress, source: null, weeklyRate, overall: overallRate(log.goal, trend.current.average, status.lastDate, unit), lastDate: status.lastDate, today: TODAY, unit, pending: "" });
      assert.equal(view.forecast.strong, forecast.lead.strong);
      assert.equal(view.forecast.before, forecast.lead.before);
      assert.equal(view.forecast.after, forecast.lead.after);
      assert.equal(view.forecast.basis, (rate ? "From your target rate: " : "From the last 3 weeks: ") + forecast.rates[forecast.checked].text);
    }
  }
  // As of an earlier weigh-in, the progress says so.
  const earlier = printView(normalizeState({ ...AS_OF, goal: { weight: 70, startWeight: 85, startDate: before(40), milestones: 5 } }), TODAY).goal;
  assert.equal(earlier.progress.prefix, "As of " + short(before(3)) + " · ");
});

test("a reached goal and a kept weight have no forecast, and a kept weight no milestones", () => {
  for (const unit of UNITS) {
    const reached = printView(inUnit(goalOf({ weight: 82, startWeight: 92 }), unit), TODAY).goal;
    assert.equal(reached.progress.lead, "Goal reached");
    assert.equal(reached.forecast, null);
    assert.deepEqual(reached.figures.at(-1), { label: "Milestones reached", value: "5 of 5", note: "" });

    const log = inUnit(goalOf({ weight: 78, startWeight: 78 }), unit);
    const kept = printView(log, TODAY).goal;
    const progress = goalProgress(log.goal, seen(log).trend.current.average, unit);
    const shown = progressView(progress, { unit, since: null, today: TODAY });
    assert.deepEqual(kept.progress, { lead: shown.note.lead, rest: shown.note.rest, prefix: "" });
    assert.match(kept.progress.lead, / above$/);
    assert.deepEqual(kept.figures.map(item => item.label), ["Goal", "Start"]);
    assert.equal(kept.forecast, null);
  }
  assert.equal(printView(LONG, TODAY).goal, null);
});

// 61 days through today: down from 76 kg, below 72 kg for two weeks, then
// back up at 73.5 kg for the last two.
const DRIFTED = logOf(daily(60, 0, i => i >= 30 ? 76 - (60 - i) * 0.15 : i >= 15 ? 71 : 73.5));
const heldOf = goal => normalizeState({ ...DRIFTED, goal: { weight: 72, startWeight: 76, startDate: before(60), milestones: 5, rate: 0.5, ...goal } });

test("a goal held since it was reached says where the average is against its choice, without a forecast", () => {
  for (const unit of UNITS) {
    for (const [stay, stayRange] of [["at", null], ["around", 1], ["beyond", null]]) {
      const log = inUnit(heldOf({ stay, stayRange }), unit);
      const { trend } = seen(log);
      assert.ok(goalReachedOn(log.goal, trend.readings, unit), "reached");
      const progress = goalProgress(log.goal, trend.current.average, unit);
      assert.ok(!progress.reached, "and back above it");
      const view = printView(log, TODAY).goal;
      const shown = progressView(progress, { unit, since: null, today: TODAY, holding: { stay, stayRange } });
      assert.deepEqual(view.progress, { lead: shown.note.lead, rest: shown.note.rest, prefix: "" });
      assert.doesNotMatch(view.progress.lead, /to go/);
      assert.equal(view.forecast, null);
      // Milestones reached stays as it was, from the average now.
      assert.deepEqual(view.figures.at(-1), { label: "Milestones reached", value: progress.completed + " of 5", note: "" });
    }
  }
  const lead = stay => printView(heldOf({ stay, stayRange: stay === "around" ? 1 : null }), TODAY).goal.progress;
  assert.deepEqual(lead("at"), { lead: "1.5 kg above your goal", rest: " of 72.0 kg", prefix: "" });
  assert.deepEqual(lead("around"), { lead: "0.5 kg above your range", rest: " around 72.0 kg", prefix: "" });
  assert.deepEqual(lead("beyond"), { lead: "1.5 kg above your goal", rest: " of 72.0 kg", prefix: "" });
  // Without a choice, as before: how far to go, and the forecast.
  const plain = printView(heldOf({ stay: null }), TODAY).goal;
  assert.match(plain.progress.lead, / to go$/);
  assert.notEqual(plain.forecast, null);
  // As of an earlier weigh-in, the held note says so too.
  const earlier = normalizeState({ ...heldOf({ stay: "at" }), entries: DRIFTED.entries.filter(entry => entry.date <= before(2)) });
  assert.equal(printView(earlier, TODAY).goal.progress.prefix, "As of " + short(before(2)) + " · ");
  assert.equal(printView(earlier, TODAY).goal.forecast, null);
});

test("after a break, the goal's progress is as of the last weigh-in and there's no forecast", () => {
  const log = normalizeState({ ...LAPSED, goal: { weight: 70, startWeight: 90, startDate: before(60), milestones: 5, rate: 0.5 } });
  const view = printView(log, TODAY).goal;
  const progress = goalProgress(log.goal, logStatus(log.entries, TODAY).lastAverage, "kg");
  const shown = progressView(progress, { unit: "kg", since: before(20), today: TODAY });
  assert.deepEqual(view.progress, { lead: shown.note.lead, rest: shown.note.rest, prefix: "As of " + short(before(20)) + " · " });
  assert.equal(view.forecast, null);
});

test("the months are the last six with weigh-ins, newest first, as the monthly summary shows them, in kg, lb and st", () => {
  for (const unit of UNITS) {
    const log = inUnit(goalOf({ weight: 75, startWeight: 92 }), unit);
    const progress = goalProgress(log.goal, seen(log).trend.current.average, unit);
    const reports = monthlyReports(log.entries, TODAY, unit, log.goal).filter(report => report.count);
    const view = printView(log, TODAY);
    assert.equal(PRINT_MONTHS, 6);
    assert.equal(view.months.length, 6);
    assert.deepEqual(view.months, reports.slice(0, 6).map(report => monthView(report, { unit })));
    // October had no weigh-ins, so it's skipped, and the sixth month back is June.
    assert.deepEqual(view.months.map(month => month.title), ["December 2026", "November 2026", "September 2026", "August 2026", "July 2026", "June 2026"]);
    assert.equal(view.months[0].detail.startsWith("Partial month · "), true);
    // The averages carry the dates they're as of, as in the monthly summary.
    assert.ok(view.months.some(month => month.figures.some(item => item.note)));
  }
  // Fewer than six months lists them all.
  const short = printView(AS_OF, TODAY);
  assert.deepEqual(short.months.map(month => month.title), ["December 2026", "November 2026"]);
  // A month that reached a milestone has its note.
  assert.ok(printView(goalOf({ weight: 75, startWeight: 92 }), TODAY).months.some(month => month.note.startsWith("Reached milestone")));
});

test("months whose trend isn't clear yet are flagged, so the summary explains the ~", () => {
  const noisy = logOf(daily(20, 0, i => 80 + (i % 2 ? 1.5 : -1.5) - i * 0.01));
  const view = printView(noisy, TODAY);
  assert.equal(view.unclear, view.months.some(month => month.figures.some(item => item.value?.unclear)));
  assert.equal(view.unclear, true);
  assert.equal(printView(LONG, TODAY).unclear, false);
});

// The printed chart (printChartView): the 10-day average over the last 90
// days through the last weigh-in. Each case is checked against calculateTrend,
// lineParts and yDomain, as the screen chart draws from them.

// The days the chart should show for `log`, and how lineParts splits them.
function chartDays(log) {
  const { lastDate } = logStatus(log.entries, TODAY);
  const days = calculateTrend(log.entries.filter(entry => entry.date <= TODAY), lastDate).days;
  const shown = days.filter(point => point.day > dayOf(lastDate) - PRINT_CHART_DAYS);
  return { lastDate, shown, parts: lineParts(shown) };
}
// The points of a path's d, as [x, y] pairs.
const pathPoints = d => [...d.matchAll(/[ML](-?[\d.]+) (-?[\d.]+)/g)].map(match => [Number(match[1]), Number(match[2])]);
// Every coordinate the chart draws at.
function coordinates(view) {
  const all = [];
  for (const line of view.grid) all.push([line.x1, line.y], [line.x2, line.y], [line.label.x, line.label.y]);
  for (const date of view.dates) all.push([date.x, date.y], ...date.grid ? [[date.grid.x, date.grid.y1], [date.grid.x, date.grid.y2]] : []);
  for (const piece of view.pieces) all.push(...pathPoints(piece.d));
  for (const point of view.points) all.push([point.cx, point.cy]);
  all.push([view.end.cx, view.end.cy], [view.end.label.x, view.end.label.y]);
  if (view.goal) all.push([view.goal.x1, view.goal.y], [view.goal.x2, view.goal.y], [view.goal.label.x, view.goal.label.y]);
  if (view.range) all.push([view.range.x, view.range.y], [view.range.x + view.range.width, view.range.y + view.range.height]);
  return all;
}

test("the printed chart has a fixed viewBox, and everything it draws is inside it", () => {
  assert.deepEqual(PRINT_CHART_SIZE, { width: 680, height: 110 });
  for (const base of [LONG, AS_OF, LAPSED, goalOf({ weight: 60, startWeight: 92 }), goalOf({ weight: 60, startWeight: 92, stay: "around", stayRange: 5 })]) {
    for (const unit of UNITS) {
      const view = printChartView(inUnit(base, unit), TODAY);
      assert.equal(view.viewBox, "0 0 680 110");
      for (const [x, y] of coordinates(view)) {
        assert.ok(x >= 0 && x <= 680 && y >= 0 && y <= 110, JSON.stringify([x, y]));
      }
    }
  }
});

test("the printed chart shows the last 90 days through the last weigh-in, broken at a gap and dashed where lineParts says it's thin", () => {
  // LONG runs 200 days through today, with no weigh-ins in October.
  const view = printChartView(LONG, TODAY);
  const { shown, parts } = chartDays(LONG);
  assert.equal(shown[0].date, before(89));
  assert.equal(shown.at(-1).date, TODAY);
  assert.equal(view.title, "Last 90 days");
  assert.equal(view.caption, "10-day average in kg, " + prettyDate(before(89)) + " through " + full(TODAY));
  // Lines of two days or more are paths, and a run of one day a point.
  const lines = parts.filter(part => part.points.length > 1);
  assert.deepEqual(view.pieces.map(piece => piece.thin), lines.map(part => part.thin));
  assert.deepEqual(view.pieces.map(piece => pathPoints(piece.d).length), lines.map(part => part.points.length));
  assert.equal(view.points.length, parts.length - lines.length);
  // October's gap breaks the line: the days held after September's last
  // weigh-in are thin, so are the first days of November, on few weigh-ins.
  assert.ok(view.pieces.length >= 3);
  assert.ok(view.pieces.some(piece => piece.thin) && view.pieces.some(piece => !piece.thin));
  const ends = view.pieces.map(piece => pathPoints(piece.d));
  const gap = ends.findIndex((points, i) => i && points[0][0] !== ends[i - 1].at(-1)[0]);
  assert.ok(gap > 0, "a piece starts after a gap");
  const held = parts.find(part => part.thin && part.points.at(-1).weight === null && part.points.at(-1).count >= THIN_COUNT);
  assert.ok(held, "the days after a weigh-in before the gap are thin");
  // The line runs from the plot's left edge to its last weigh-in at the right,
  // where the end dot and its value are.
  const all = ends.flat();
  assert.equal(Math.min(...all.map(([x]) => x)), view.grid[0].x1);
  assert.deepEqual(all.at(-1), [view.end.cx, view.end.cy]);
  assert.equal(view.end.label.text, lineLabel(shown.at(-1).average, "kg"));
  assert.equal(view.note, "Dashed where it rests on fewer than " + THIN_COUNT + " weigh-ins or runs into a break.");
  assert.equal(view.label, "10-day average, " + prettyDate(before(89)) + " through " + full(TODAY) + ", from " + formatWeight(shown[0].average, "kg") + " to " + formatWeight(shown.at(-1).average, "kg") + "." +
    " The line is dashed where it rests on fewer than " + THIN_COUNT + " weigh-ins, or holds a weigh-in’s average on the days after it.");
  // Without a thin piece, there's nothing to explain.
  const steady = printChartView(logOf(daily(120, 0, MOVING)), TODAY);
  assert.deepEqual(steady.pieces.map(piece => piece.thin), [false]);
  assert.equal(steady.note, "");
  assert.doesNotMatch(steady.label, /dashed/);
});

test("a log shorter than 90 days is charted from its first average, through its last weigh-in", () => {
  // AS_OF runs 40 days through 3 days ago, every day.
  const view = printChartView(AS_OF, TODAY);
  const { shown, parts } = chartDays(AS_OF);
  assert.equal(shown[0].date, before(40));
  assert.equal(shown.at(-1).date, before(3));
  assert.equal(view.title, "Since " + short(before(40)));
  assert.equal(view.caption, "10-day average in kg, " + prettyDate(before(40)) + " through " + full(before(3)));
  // Thin only for the first days, on fewer than THIN_COUNT weigh-ins.
  assert.deepEqual(view.pieces.map(piece => piece.thin), [true, false]);
  assert.deepEqual(view.pieces.map(piece => pathPoints(piece.d).length), parts.map(part => part.points.length));
  assert.equal(parts[0].points.length, THIN_COUNT);
  // A lapsed log ends at its last weigh-in too, not today.
  const lapsed = printChartView(LAPSED, TODAY);
  assert.match(lapsed.caption, new RegExp(" through " + full(before(20)) + "$"));
  // Two weigh-ins a day apart are a line.
  const two = printChartView(logOf([{ date: before(1), weight: 80 }, { date: TODAY, weight: 79 }]), TODAY);
  assert.equal(two.pieces.length, 1);
  assert.equal(two.pieces[0].thin, true);
  // A span without a Monday has its first and last days along the bottom,
  // with no gridline (TODAY is a Monday).
  const weekend = printChartView(logOf([{ date: before(3), weight: 80 }, { date: before(2), weight: 79 }]), TODAY);
  assert.deepEqual(weekend.dates.map(date => [date.text, date.grid]), [[prettyDate(before(3)), null], [prettyDate(before(2)), null]]);
  assert.ok(printChartView(LONG, TODAY).dates.every(date => date.grid !== null));
});

test("the y axis takes the averages and the goal, never the weigh-ins, and a goal outside them draws its line and label", () => {
  for (const unit of UNITS) {
    const scale = unit === "kg" ? 1 : 1 / KG_PER_LB;
    const labels = (points, goal) => {
      const { bottom, top, step } = yDomain(points.map(point => ({ average: point.average * scale, weight: null })), goal === null ? null : goal * scale, unit === "st" ? STONE_STEPS : null);
      const ticks = [];
      for (let tick = Math.ceil((bottom - 1e-8) / step) * step; tick <= top + 1e-8; tick += step) ticks.push(unit === "st" ? stoneTick(tick) : String(Number(tick.toFixed(2))));
      return ticks;
    };
    const plain = inUnit(LONG, unit);
    const { shown } = chartDays(plain);
    const view = printChartView(plain, TODAY);
    assert.deepEqual(view.grid.map(line => line.label.text), labels(shown, null));
    assert.equal(view.goal, null);

    // A goal 20 kg below every average still gets its line, inside the plot.
    const goal = 60;
    const withGoal = printChartView(inUnit(goalOf({ weight: goal, startWeight: 92 }), unit), TODAY);
    assert.deepEqual(withGoal.grid.map(line => line.label.text), labels(shown, goal));
    const floor = 110 - 24;
    assert.ok(withGoal.goal.y > 12 && withGoal.goal.y <= floor + 1, String(withGoal.goal.y));
    assert.equal(withGoal.goal.label.text, "Goal " + lineLabel(goal, unit));
    assert.equal(withGoal.goal.x2, withGoal.end.cx);
    assert.ok(withGoal.label.includes(" Goal " + formatWeight(goal, unit) + "."));
    // The goal's label keeps clear of the last weigh-in's value beside it.
    const near = printChartView(inUnit(goalOf({ weight: shown.at(-1).average, startWeight: 92 }), unit), TODAY);
    assert.ok(Math.abs(near.goal.label.y - near.end.label.y) >= 16, JSON.stringify([near.goal.label, near.end.label]));
  }
});

test("a goal to stay around prints its range as a band across the plot, which the y axis takes in, and no other goal does", () => {
  for (const unit of UNITS) {
    const scale = unit === "kg" ? 1 : 1 / KG_PER_LB;
    const { shown } = chartDays(LONG);
    const goal = { weight: 60, startWeight: 92, stay: "around", stayRange: 2 };
    const log = inUnit(goalOf(goal), unit);
    const view = printChartView(log, TODAY);
    // The axis is the one yDomain gives for the averages, the goal and its band.
    const { bottom, top, step } = yDomain([...shown.map(point => ({ average: point.average * scale, weight: null })), { average: 58 * scale, weight: 62 * scale }], 60 * scale, unit === "st" ? STONE_STEPS : null);
    const first = Math.ceil((bottom - 1e-8) / step) * step;
    assert.equal(view.grid[0].label.text, unit === "st" ? stoneTick(first) : String(Number(first.toFixed(2))));
    // Where a weight in kg sits, from the plot's ceiling and floor, as print.mjs places it.
    const floor = 110 - 24;
    const y = kg => floor - (kg * scale - bottom) / (top - bottom) * (floor - 12);
    assert.deepEqual(goalRange(log.goal), { low: 58, high: 62 });
    assert.ok(Math.abs(view.range.y - y(62)) <= .01, JSON.stringify([view.range, y(62)]));
    assert.ok(Math.abs(view.range.y + view.range.height - y(58)) <= .02, JSON.stringify([view.range, y(58)]));
    assert.ok(view.range.y > 12 - 1 && view.range.y + view.range.height < floor + 1, "the band is inside the plot");
    // Across the plot, from its left edge to the goal line's end.
    assert.equal(view.range.x, view.grid[0].x1);
    assert.ok(Math.abs(view.range.x + view.range.width - view.goal.x2) <= .01);
    assert.ok(view.range.y < view.goal.y && view.goal.y < view.range.y + view.range.height + .5, "the goal's line is inside its band");
    assert.ok(view.label.includes(" Goal " + formatWeight(60, unit) + goalRangeWords(log.goal, unit) + "."), view.label);
    assert.ok(view.label.includes(", staying within " + (unit === "kg" ? "2.0 kg" : "4.4 lb") + " of it."), view.label);

    // Staying at it, past it, or without a choice: no band, and the label and axis are as before.
    for (const stay of ["at", "beyond", null]) {
      const other = printChartView(inUnit(goalOf({ ...goal, stay }), unit), TODAY);
      const plain = printChartView(inUnit(goalOf({ weight: 60, startWeight: 92 }), unit), TODAY);
      assert.equal(other.range, null, String(stay));
      assert.deepEqual(other.grid, plain.grid);
      assert.equal(other.label, plain.label);
      assert.doesNotMatch(other.label, /staying within/);
    }
    assert.equal(printChartView(inUnit(LONG, unit), TODAY).range, null);
  }
});

test("the printed chart's labels are in the log's unit, with stones on a scale of pounds", () => {
  const last = chartDays(LONG).shown.at(-1).average;
  const kg = printChartView(inUnit(LONG, "kg"), TODAY);
  assert.match(kg.caption, /^10-day average in kg, /);
  assert.ok(kg.grid.every(line => /^\d+(\.\d+)?$/.test(line.label.text)));
  assert.equal(kg.end.label.text, oneDecimal(last));
  const lb = printChartView(inUnit(LONG, "lb"), TODAY);
  assert.match(lb.caption, /^10-day average in lb, /);
  assert.ok(lb.grid.every(line => /^\d+(\.\d+)?$/.test(line.label.text)));
  assert.equal(lb.end.label.text, oneDecimal(last / KG_PER_LB));
  assert.ok(Number(lb.grid[0].label.text) > 150);
  const st = printChartView(inUnit(LONG, "st"), TODAY);
  assert.match(st.caption, /^10-day average, /);
  assert.ok(st.grid.every(line => /^\d+ st( \d+(\.\d+)?)?$/.test(line.label.text)), st.grid.map(line => line.label.text).join());
  assert.match(st.end.label.text, /^\d+ st \d+\.\d$/);
  assert.match(st.label, / to \d+ st \d+\.\d lb\.( |$)/);
  assert.ok(st.grid.length >= 2);
});

test("there's nothing to chart without weigh-ins through today, or with only one day", () => {
  assert.equal(printChartView(logOf([]), TODAY), null);
  assert.equal(printChartView(logOf([{ date: dateOf(dayOf(TODAY) + 1), weight: 80 }]), TODAY), null);
  assert.equal(printChartView(logOf([{ date: TODAY, weight: 80 }]), TODAY), null);
  // One weigh-in long ago is still one day: its line ends at that weigh-in.
  assert.equal(printChartView(logOf([{ date: before(30), weight: 80 }]), TODAY), null);
  // Two weigh-ins 20 days apart are two points, with nothing between them.
  const apart = printChartView(logOf([{ date: before(20), weight: 80 }, { date: TODAY, weight: 79 }]), TODAY);
  assert.ok(apart);
  assert.equal(apart.points.length, 1);
  assert.deepEqual(apart.pieces.map(piece => piece.thin), [true]);
});

test("the months keep the milestones of a goal that came before the one there is now", () => {
  const past = { id: "goal-a", weight: 95, startDate: before(200), startWeight: 100, rate: null, milestones: 2, stay: null, stayRange: null, endDate: before(140) };
  const log = normalizeState({ ...LONG, goal: { weight: 85, startDate: before(140), startWeight: 94, rate: null, milestones: 3 }, pastGoals: [past] });
  const view = printView(log, TODAY);
  assert.deepEqual(view.months, monthlyReports(log.entries, TODAY, "kg", [...log.pastGoals, log.goal]).filter(report => report.count).slice(0, PRINT_MONTHS).map(report => monthView(report, { unit: "kg" })));
  assert.ok(view.months.some(month => month.note.includes("your goal of " + formatWeight(95, "kg"))), "the past goal was reached in a month printed");
  // Without the past goal, as before it was kept, that note is gone.
  assert.ok(!printView({ ...log, pastGoals: [] }, TODAY).months.some(month => month.note.includes(formatWeight(95, "kg"))));
});

// A log with a past goal that handed over to the goal there is now `handover`
// days before today.
const handedOver = (handover, past = {}, goal = {}) => normalizeState({
  ...LONG,
  goal: { weight: 75, startDate: before(handover), startWeight: 85, rate: null, milestones: 5, ...goal },
  pastGoals: [{ id: "goal-a", weight: 86, startDate: before(150), startWeight: 92, rate: null, milestones: 3, stay: null, stayRange: null, endDate: before(handover), ...past }]
});

test("a past goal within the 90 days prints as a line up to the handover, where the goal's line starts", () => {
  for (const unit of UNITS) {
    const log = inUnit(handedOver(40), unit);
    const view = printChartView(log, TODAY);
    const left = view.grid[0].x1;
    assert.equal(view.pastGoals.length, 1, unit);
    const [line] = view.pastGoals;
    // From the plot's left edge, since the past goal started before the 90 days.
    assert.equal(line.x1, left);
    assert.equal(line.x2, view.goal.x1, "the two goals meet at the handover");
    assert.ok(view.goal.x1 > left && view.goal.x1 < view.goal.x2);
    // At the handover day's x: 40 days before the last weigh-in, today, of 89 days across.
    const right = view.goal.x2;
    assert.ok(Math.abs(view.goal.x1 - (left + (PRINT_CHART_DAYS - 1 - 40) / (PRINT_CHART_DAYS - 1) * (right - left))) <= .01, JSON.stringify(view.goal));
    // Higher on the plot than the current goal, which is lighter.
    assert.ok(line.y < view.goal.y);
    assert.ok(view.label.includes(" Goal " + formatWeight(75, unit) + ". Earlier goal " + formatWeight(86, unit) + ", " + prettyDate(before(150)) + " through " + full(before(40)) + "."), view.label);
    for (const [x, y] of [[line.x1, line.y], [line.x2, line.y]]) assert.ok(x >= 0 && x <= 680 && y >= 0 && y <= 110, JSON.stringify([x, y]));
    // The chart's size, axis and line don't move for it.
    const without = printChartView(inUnit(normalizeState({ ...log, pastGoals: [] }), unit), TODAY);
    assert.equal(view.viewBox, without.viewBox);
    assert.deepEqual(view.grid, without.grid);
    assert.deepEqual(view.pieces, without.pieces);
    assert.equal(without.goal.x1, left);
  }
});

test("a past goal that started inside the 90 days prints from its own start", () => {
  const view = printChartView(handedOver(20, { startDate: before(60) }), TODAY);
  const left = view.grid[0].x1;
  const right = view.goal.x2;
  const at = days => left + (PRINT_CHART_DAYS - 1 - days) / (PRINT_CHART_DAYS - 1) * (right - left);
  assert.ok(Math.abs(view.pastGoals[0].x1 - at(60)) <= .01);
  assert.ok(Math.abs(view.pastGoals[0].x2 - at(20)) <= .01);
  assert.equal(view.pastGoals[0].x2, view.goal.x1);
});

test("a past goal that ended before the 90 days, or outside the axis, prints nothing, and the chart is as without it", () => {
  for (const log of [handedOver(120), handedOver(40, { weight: 120 })]) {
    const view = printChartView(log, TODAY);
    const without = printChartView(normalizeState({ ...log, pastGoals: [] }), TODAY);
    assert.deepEqual(view.pastGoals, []);
    if (log.pastGoals[0].weight === 120) {
      // The goal still starts at the handover; only the past goal is left out.
      assert.deepEqual(view.grid, without.grid);
      assert.ok(view.goal.x1 > without.goal.x1);
      assert.equal(view.label, without.label);
    } else assert.deepEqual(view, without);
  }
  // Without past goals there are none to print.
  assert.deepEqual(printChartView(goalOf({ weight: 60, startWeight: 92 }), TODAY).pastGoals, []);
  assert.deepEqual(printChartView(LONG, TODAY).pastGoals, []);
});

test("a goal started on the last weigh-in's day keeps a short line before its label, and a goal to stay around its band from the handover", () => {
  const today = printChartView(handedOver(0), TODAY);
  assert.equal(today.goal.x1, coordOf(today.goal.x2 - 24));
  assert.equal(today.pastGoals[0].x2, today.goal.x2);
  const around = printChartView(handedOver(40, {}, { stay: "around", stayRange: 1 }), TODAY);
  assert.equal(around.range.x, around.goal.x1);
  assert.ok(Math.abs(around.range.x + around.range.width - around.goal.x2) <= .01);
  assert.ok(around.range.x > around.grid[0].x1);
});

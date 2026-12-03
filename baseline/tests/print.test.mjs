import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { CONSENT_VERSION, averageChanges, bmi, bodyFatHistory, calculateTrend, dateOf, dayOf, formatWeight, goalProgress, logStatus, monthlyReports, normalizeState, oneDecimal, overallRate, prettyDate, rateAsOf, recentRange, weeklyTrendWords } from "../dist/model.mjs";
import { forecastView, progressView } from "../dist/goal.mjs";
import { monthView, signedAmount } from "../dist/log-views.mjs";
import { percent } from "../dist/words.mjs";
import { PRINT_MONTHS, printView } from "../dist/print.mjs";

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

test("print.mjs reads only its arguments and model.mjs, goal.mjs, log-views.mjs and words.mjs, never the page", async () => {
  const source = await readFile(new URL("../dist/print.mjs", import.meta.url), "utf8");
  const code = source.replace(/^\s*\/\/.*$/gm, "");
  assert.deepEqual([...code.matchAll(/^import\b[^;]*?\bfrom\s+"([^"]+)"/gm)].map(match => match[1]), ["./model.mjs", "./goal.mjs", "./log-views.mjs", "./words.mjs"]);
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
    assert.deepEqual(view.months, reports.slice(0, 6).map(report => monthView(report, { unit, milestoneCount: progress.milestones.length, goal: progress.goal })));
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

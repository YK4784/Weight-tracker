// What the printed summary says: a dated, one-page record of the 10-day
// average, the weekly trend, the changes, the 10-day high and low, BMI and
// body fat, goal progress and the last months with weigh-ins, to print or
// save as a PDF. app.mjs fills #print-summary from it as printing starts
// (fillPrintSummary), and every decision and string comes from here. Nothing
// here reads the page, storage or the app's state: printView is handed a log
// as normalizeState returns it and today's date, so each branch is tested in
// Node. The report leaves out individual weigh-ins, notes, waist
// measurements, the chart and anything about the account or the device.
import { RATE_MIN_ENTRIES, RATE_MIN_SPAN, WINDOW_DAYS, averageChanges, bmi, bodyFatHistory, calculateTrend, formatWeight, goalProgress, logStatus, monthlyReports, oneDecimal, overallRate, prettyDate, rateAsOf, recentRange, weeklyTrendShown, weeklyTrendWords } from "./model.mjs";
import { forecastView, progressView } from "./goal.mjs";
import { monthView, signedAmount } from "./log-views.mjs";
import { count, percent } from "./words.mjs";

// The months with weigh-ins the report lists, newest first.
export const PRINT_MONTHS = 6;

// The forecast's rates, named as the overview's choices are: "Your target
// rate", "Last 3 weeks" and "Since Nov 1".
const RATE_NAMES = { committed: () => "your target rate", current: () => "the last 3 weeks", overall: since => "your rate s" + since.slice(1) };

// A date as the overview writes it: without the year in this year.
const shortDate = (date, today) => date.slice(0, 4) === today.slice(0, 4) ? prettyDate(date) : prettyDate(date, "full");
const fullDate = date => prettyDate(date, "full");

// The summary of `log` as printed on `today`, or null for a log without
// weigh-ins through today, which has nothing to print. Like the overview, its
// figures are as of the last weigh-in, which the header names. After a break
// of 10 days or more, the average keeps the overview's wording for a lapsed
// log, and the trend, changes and high and low are still those as of the last
// weigh-in, under a line that says so. A figure is { label, value, note }.
// A month's figures are monthView's, whose `value` is null when it's missing,
// shown as a dash, or { unclear: true, text } for a trend that isn't clear yet.
export function printView(log, today) {
  const status = logStatus(log.entries, today);
  if (status.kind === "empty") return null;
  const unit = log.units.weight;
  const weight = kg => formatWeight(kg, unit);
  const when = date => shortDate(date, today);
  const entries = log.entries.filter(entry => entry.date <= today);
  const { lastDate } = status;
  const lapsed = status.kind === "lapsed";
  // The last weigh-in's date when it isn't today, as `asOf` in app.mjs.
  const since = lastDate !== today ? lastDate : null;
  // Every figure runs to the last weigh-in, as the overview's do.
  const trend = calculateTrend(entries, lastDate);
  const current = trend.current;
  const weeklyRate = rateAsOf(entries, lastDate, unit);
  const pending = "Your weekly trend " + (weeklyTrendShown(entries, lastDate) ? "returns" : "shows") +
    " after " + RATE_MIN_ENTRIES + " weigh-ins over " + RATE_MIN_SPAN / 7 + " weeks.";
  const figure = (label, value, note = "") => ({ label, value, note });

  const first = entries[0].date;
  const view = {
    heading: "Baseline summary",
    range: (first === lastDate ? fullDate(first) : fullDate(first) + " to " + fullDate(lastDate)) + " · " + count(entries.length, "weigh-in"),
    asOf: "As of " + fullDate(lastDate) + ", your last weigh-in",
    printed: "Printed " + fullDate(today)
  };

  // The average, as at the top of the overview.
  // The highest and lowest weigh-ins in the 10 days behind the average.
  const highLow = recentRange(entries, lastDate);
  const spread = highLow ? " · highest " + weight(highLow.high.weight) + ", lowest " + weight(highLow.low.weight) : "";
  view.average = {
    title: lapsed ? "Last 10-day average" : "10-day average",
    value: weight(status.lastAverage),
    stale: lapsed,
    detail: lapsed ? "Your last weigh-in was " + when(lastDate) + ", " + status.daysAgo + " days ago. Your average then was " + weight(status.lastAverage) + "."
      : (since ? "As of " + when(since) + " · from " : "From ") + count(current.count, "weigh-in") + (since ? " in " : " in the last ") + WINDOW_DAYS + " days" + spread
  };
  // The weekly trend in the words of the line under the average, with a bold
  // `lead` (null while it isn't clear yet) and quieter `rest`.
  view.trend = weeklyRate ? weeklyTrendWords(weeklyRate, unit) : { lead: null, rest: pending };

  // The changes and the 10-day high and low, as above the chart. On paper the
  // high and low carry their dates rather than "2 days ago".
  const changes = averageChanges(trend, unit);
  view.figuresNote = since ? "As of " + when(since) + ", your last weigh-in." : "";
  view.changes = changes.map(({ days, change }) => figure(days === null ? "All-time change" : days + "-day change", signedAmount(change, unit)));
  view.changesPending = changes.length ? "" : "Your 7-day change shows once your log is a week old.";
  view.highLow = !highLow ? [] : [
    figure("Highest in " + WINDOW_DAYS + " days", weight(highLow.high.weight), when(highLow.high.date)),
    figure("Lowest in " + WINDOW_DAYS + " days", weight(highLow.low.weight), when(highLow.low.date))
  ];

  // BMI and body fat, only where the overview shows them and they have a value.
  view.body = [];
  const latest = entries.at(-1);
  const bmiValue = log.preferences.showBmi ? bmi(latest.weight, log.height) : null;
  if (Number.isFinite(bmiValue)) view.body.push(figure("BMI", oneDecimal(bmiValue), when(latest.date)));
  const estimate = log.preferences.showBodyFat ? bodyFatHistory(log.entries, log.waists, log.sex, today).findLast(point => point.bodyFat !== null) : null;
  if (estimate) view.body.push(figure("Body fat", percent(estimate.bodyFat), when(estimate.date)));

  // The goal, its progress and, while the log is active, its forecast.
  const progress = goalProgress(log.goal, status.lastAverage, unit);
  view.goal = log.goal ? goalPart(log.goal, progress, { unit, today, since, lapsed, weeklyRate, current, lastDate, pending }) : null;

  // The last months with weigh-ins, as the monthly summary shows them.
  view.months = monthlyReports(log.entries, today, unit, log.goal).filter(report => report.count).slice(0, PRINT_MONTHS)
    .map(report => monthView(report, { unit, milestoneCount: progress?.milestones.length, goal: progress?.goal }));
  view.unclear = view.months.some(month => month.figures.some(item => item.value?.unclear));
  return view;
}

// The goal's part of the summary: its figures, the progress note from
// progressView and the forecast's lead from forecastView, in goal.mjs's words.
// The forecast is left out after a break, as on the overview, and when there's
// no date to forecast from the rate the overview would pick.
function goalPart(goal, progress, { unit, today, since, lapsed, weeklyRate, current, lastDate, pending }) {
  const weight = kg => formatWeight(kg, unit);
  const figures = [
    { label: "Goal", value: weight(goal.weight), note: "" },
    { label: "Start", value: weight(goal.startWeight), note: shortDate(goal.startDate, today) }
  ];
  const milestones = progress.milestones.length;
  if (milestones) {
    figures.push({ label: "Milestones reached", value: progress.completed + " of " + milestones, note: "" });
  }
  const shown = progressView(progress, { unit, since, today });
  const note = shown.note.text !== undefined ? { lead: null, rest: shown.note.text } : { lead: shown.note.lead, rest: shown.note.rest, prefix: shown.note.prefix };
  let forecast = null;
  if (!lapsed) {
    const view = forecastView({ goal, progress, source: null, weeklyRate, overall: overallRate(goal, current.average, lastDate, unit), lastDate, today, unit, pending });
    if (view.open && !view.lead.button) {
      const rate = view.rates[view.checked];
      forecast = {
        basis: "From " + RATE_NAMES[view.checked](view.overallName) + ": " + rate.text,
        text: view.lead.text ?? null,
        before: view.lead.before ?? null,
        strong: view.lead.strong ?? null,
        after: view.lead.after ?? null
      };
    }
  }
  return { figures, progress: note, forecast };
}

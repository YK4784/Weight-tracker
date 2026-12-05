// What the printed summary says: a dated, one-page record of the 10-day
// average, the weekly trend, the changes, the 10-day high and low, BMI and
// body fat, goal progress and the last months with weigh-ins, to print or
// save as a PDF. app.mjs fills #print-summary from it as printing starts
// (fillPrintSummary), and every decision and string comes from here. Nothing
// here reads the page, storage or the app's state: printView is handed a log
// as normalizeState returns it and today's date, so each branch is tested in
// Node. printChartView does the same for its chart of the 10-day average. The
// report leaves out individual weigh-ins, notes, waist measurements, the
// overview's forecast and anything about the account or the device.
import { KG_PER_LB, RATE_MIN_ENTRIES, RATE_MIN_SPAN, THIN_COUNT, WINDOW_DAYS, averageChanges, bmi, bodyFatHistory, calculateTrend, dayOf, formatWeight, goalProgress, goalsOf, logStatus, monthlyReports, oneDecimal, overallRate, prettyDate, rateAsOf, recentRange, weeklyTrendShown, weeklyTrendWords } from "./model.mjs";
import { STONE_STEPS, calendarTicks, coord, goalDates, goalLineStart, goalRange, goalRangeWords, goalSegments, lineLabel, lineParts, maxTicksFor, separateLabel, stoneTick, textWidth, yDomain } from "./chart.mjs";
import { forecastView, holdingOf, progressView } from "./goal.mjs";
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
  const holding = holdingOf(log.goal, trend.readings, unit);
  view.goal = log.goal ? goalPart(log.goal, progress, { unit, today, since, lapsed, weeklyRate, current, lastDate, pending, holding }) : null;

  // The last months with weigh-ins, as the monthly summary shows them.
  view.months = monthlyReports(log.entries, today, unit, goalsOf(log)).filter(report => report.count).slice(0, PRINT_MONTHS)
    .map(report => monthView(report, { unit }));
  view.unclear = view.months.some(month => month.figures.some(item => item.value?.unclear));
  return view;
}

// The goal's part of the summary: its figures, the progress note from
// progressView and the forecast's lead from forecastView, in goal.mjs's words.
// The forecast is left out after a break, as on the overview, when there's
// no date to forecast from the rate the overview would pick, and once a goal
// with a choice of what happens then has been reached (`holding`).
function goalPart(goal, progress, { unit, today, since, lapsed, weeklyRate, current, lastDate, pending, holding }) {
  const weight = kg => formatWeight(kg, unit);
  const figures = [
    { label: "Goal", value: weight(goal.weight), note: "" },
    { label: "Start", value: weight(goal.startWeight), note: shortDate(goal.startDate, today) }
  ];
  const milestones = progress.milestones.length;
  if (milestones) {
    figures.push({ label: "Milestones reached", value: progress.completed + " of " + milestones, note: "" });
  }
  const shown = progressView(progress, { unit, since, today, holding });
  const note = shown.note.text !== undefined ? { lead: null, rest: shown.note.text } : { lead: shown.note.lead, rest: shown.note.rest, prefix: shown.note.prefix };
  let forecast = null;
  if (!lapsed) {
    const view = forecastView({ goal, progress, source: null, weeklyRate, overall: overallRate(goal, current.average, lastDate, unit), lastDate, today, unit, pending, holding });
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

// The printed chart: the 10-day average over the last PRINT_CHART_DAYS days
// through the last weigh-in, or from the first average when the log is
// shorter. It's drawn in the user units of a fixed viewBox, which the print
// styles scale to the page's width, so it's the same from a phone or a desktop.
export const PRINT_CHART_DAYS = 90;
export const PRINT_CHART_SIZE = { width: 680, height: 110 };
// Where the plot sits: a little tighter than on the screen chart, whose unit
// goes over the axis, so the summary keeps to one page.
const CEILING = 12;
const BELOW_PLOT = 24;
// The units the caption names: stone labels name their own.
const UNIT_NAMES = { kg: " in kg", lb: " in lb", st: "" };

// What the printed chart draws for `log` on `today`, all in viewBox units, or
// null when there's no line to draw: no weigh-ins through today, or one day.
// Like the screen chart, it plots in the log's unit, with stones on a scale of
// pounds, breaks the line where a day has no average, and dashes the pieces
// lineParts calls thin. It leaves out each weigh-in, notes, weekends and the
// forecast, and only the averages, the goal and its band set the y axis.
// - `title`, the block's heading, and `caption`, the unit and dates beside it.
// - `grid`: a line and a label for each step of the y axis.
// - `dates`: the dates along the bottom, each with its gridline (`grid` null for none).
// - `pieces`: the average's line, as { thin, d }, and `points`, a run of one
//   day, as { thin, cx, cy }.
// - `end`: the dot and value on the last weigh-in.
// - `goal`: its line and label, or null without a goal. Like the screen
//   chart's, it starts at the handover from the last past goal when that's
//   within the plot (see goalSegments in chart.mjs).
// - `range`: the band of a goal to stay around (see goalRange in chart.mjs),
//   over the same days as the goal's line, as { x, y, width, height }, or null
//   for any other goal or none.
// - `pastGoals`: a line for each past goal drawn, over its own days, as
//   { x1, x2, y }, without a label. One with no days in the plot, or outside
//   the axis the rest of the chart needs, is left out.
// - `label`: the chart's accessible name, which says why the line is dashed,
//   and `note`: the same in a few words for beside the heading, or "".
export function printChartView(log, today) {
  const status = logStatus(log.entries, today);
  if (status.kind === "empty") return null;
  const { lastDate } = status;
  const trend = calculateTrend(log.entries.filter(entry => entry.date <= today), lastDate);
  const end = dayOf(lastDate);
  const start = Math.max(trend.days[0]?.day ?? end, end - PRINT_CHART_DAYS + 1);
  const shown = trend.days.filter(point => point.day >= start);
  if (shown.length < 2) return null;

  const { width, height } = PRINT_CHART_SIZE;
  const unit = log.units.weight;
  const stones = unit === "st";
  // The scale is in kg or pounds; `y` takes kg.
  const scale = unit === "kg" ? 1 : 1 / KG_PER_LB;
  const goal = Number.isFinite(log.goal?.weight) ? log.goal.weight : null;
  const band = goalRange(log.goal);
  const { bottom, top, step } = yDomain([
    ...shown.map(point => ({ average: point.average * scale, weight: null })),
    ...band ? [{ average: band.low * scale, weight: band.high * scale }] : []
  ], goal === null ? null : goal * scale, stones ? STONE_STEPS : null);
  const ticks = [];
  for (let tick = Math.ceil((bottom - 1e-8) / step) * step; tick <= top + 1e-8; tick += step) {
    ticks.push({ value: tick, text: stones ? stoneTick(tick) : String(Number(tick.toFixed(2))) });
  }
  const last = shown.at(-1);
  const endText = lineLabel(last.average, unit);
  const goalText = goal === null ? "" : "Goal " + lineLabel(goal, unit);
  // "Goal " is wider than textWidth's 4.5 a letter.
  const goalWidth = goal === null ? 0 : textWidth(goalText.slice(5), 8.5) + 32;
  const left = Math.max(38, Math.max(...ticks.map(tick => textWidth(tick.text, 8, 3.5))) + 14);
  const right = width - (Math.max(textWidth(endText, 8.5), goalWidth) + 18);
  const floor = height - BELOW_PLOT;
  const x = day => left + (day - start) / (end - start) * (right - left);
  const y = kg => floor - (kg * scale - bottom) / (top - bottom) * (floor - CEILING);
  const segments = goalSegments(goalsOf(log), { start, end, bottom, top, scale });
  const goalX1 = segments.current ? coord(goalLineStart(segments.current.from, start, x, left, right)) : left;
  const pastGoals = segments.past.map(segment => ({ x1: coord(x(segment.from)), x2: coord(x(segment.to)), y: coord(y(segment.weight)) + .5 }));

  const grid = ticks.map(tick => {
    const yy = coord(y(tick.value / scale)) + .5;
    return { x1: left, x2: width, y: yy, label: { x: left - 12, y: coord(yy + 4), text: tick.text } };
  });
  const dateTicks = calendarTicks(start, end, maxTicksFor(right - left));
  const dates = dateTicks.ticks.map(({ day, label }) => {
    const xx = x(day);
    // About 7 units a character at the labels' size, kept inside the chart.
    const half = label.length * 3.6;
    return { grid: dateTicks.by === "days" ? null : { x: coord(xx) + .5, y1: CEILING - 8, y2: floor }, x: coord(Math.max(half, Math.min(width - half, xx))), y: height - 6, text: label };
  });

  const parts = lineParts(shown);
  const pieces = [];
  const points = [];
  for (const part of parts) {
    if (part.points.length === 1) points.push({ thin: part.thin, cx: coord(x(part.points[0].day)), cy: coord(y(part.points[0].average)) });
    else pieces.push({ thin: part.thin, d: part.points.map((point, i) => (i ? "L" : "M") + coord(x(point.day)) + " " + coord(y(point.average))).join(" ") });
  }

  // The last day shown is the last weigh-in, at the right edge, so its value
  // and the goal's label share it: keep them apart.
  const endY = y(last.average);
  const endDot = { cx: coord(x(last.day)), cy: coord(endY), label: { x: coord(x(last.day) + 11), y: coord(endY + 5), text: endText } };
  let goalLine = null;
  let range = null;
  if (band) {
    const bandTop = coord(y(band.high));
    range = { x: goalX1, y: bandTop, width: coord(right - goalX1), height: coord(coord(y(band.low)) - bandTop) };
  }
  if (goal !== null) {
    const goalY = coord(y(goal)) + .5;
    const labelY = separateLabel(y(goal), endY, 17, CEILING - 6, floor + 6);
    goalLine = { x1: goalX1, x2: coord(right), y: goalY, label: { x: coord(right + 11), y: coord(labelY + 4), text: goalText } };
  }

  const first = shown[0];
  const span = (first.date.slice(0, 4) === lastDate.slice(0, 4) ? prettyDate(first.date) : fullDate(first.date)) + " through " + fullDate(lastDate);
  const thin = parts.some(part => part.thin);
  const note = thin ? "Dashed where it rests on fewer than " + THIN_COUNT + " weigh-ins or runs into a break." : "";
  return {
    viewBox: "0 0 " + width + " " + height,
    title: end - start + 1 >= PRINT_CHART_DAYS ? "Last " + PRINT_CHART_DAYS + " days" : "Since " + shortDate(first.date, today),
    caption: "10-day average" + UNIT_NAMES[unit] + ", " + span,
    grid,
    dates,
    pieces,
    points,
    end: endDot,
    goal: goalLine,
    range,
    pastGoals,
    label: "10-day average, " + span + ", from " + formatWeight(first.average, unit) + " to " + formatWeight(last.average, unit) + "." +
      (goal === null ? "" : " Goal " + formatWeight(goal, unit) + goalRangeWords(log.goal, unit) + ".") +
      segments.past.map(segment => " Earlier goal " + formatWeight(segment.weight, unit) + ", " + goalDates(segment.goal) + ".").join("") +
      (thin ? " The line is dashed where it rests on fewer than " + THIN_COUNT + " weigh-ins, or holds a weigh-in’s average on the days after it." : ""),
    note
  };
}

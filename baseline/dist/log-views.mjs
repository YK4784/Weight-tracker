// What the Log's two views show: the weight log table's rows, pages and month
// headings, and the monthly summary's months and the gaps between them.
// app.mjs works out the log's figures and writes the page (showTable,
// showMonths); every decision and string comes from here. Nothing here reads
// the page, storage or the app's state: each function is handed the unit,
// today's date and the figures, so each branch is tested in Node.
import { dateOf, dayOf, formatAmount, formatWeight, groupByMonth, prettyDate, weightParts } from "./model.mjs";
import { UNCLEAR_MARK, escapeHtml, gapText, icon, monthName, rateSign } from "./words.mjs";

// Weigh-ins on each page of the Log, and in Recent entries on the overview.
export const PAGE_SIZE = 15;
export const OVERVIEW_ROWS = 5;

// A date as the overview writes it: without the year in this year.
const shortDate = (date, today) => date.slice(0, 4) === today.slice(0, 4) ? prettyDate(date) : prettyDate(date, "full");

// A weight in a table: numbers with small units. Phones leave out the "lb"
// after stones to fit ("9 st 9.8").
export function weightCell(kg, unit) {
  return weightParts(kg, unit).map(([number, name], index) => number + '<span class="table-unit' + (index ? " after-stones" : "") + '">' + name + "</span>").join(" ");
}

// A change in weight with its sign: "−1.2 kg", "+0.4 lb", or "0.0 kg" without one.
export function signedAmount(kg, unit) {
  return (kg < 0 ? "−" : kg > 0 ? "+" : "") + formatAmount(kg, unit);
}

// The weekly trend as it stood on a row's date (see showRate). Phones head the
// column "Per week" and drop the "/wk". A trend that isn't clear yet is a
// quiet "~−0.2", which #trend-note explains, and screen readers hear as "Not
// clear yet, about −0.2".
export function rateCell(rate, unit) {
  if (!rate) return '<span class="dash" aria-hidden="true">—</span><span class="sr-only">Not enough weigh-ins</span>';
  if (rate.state === "steady") return '<span class="rate-cell">Steady</span>';
  const [number, name] = formatAmount(rate.perWeek, unit).split(" ");
  const shown = rateSign(rate.perWeek) + number;
  return (rate.state === "moving" ? '<span class="rate-cell">' + shown : '<span class="rate-cell unclear">' + UNCLEAR_MARK + shown) +
    '</span><span class="table-unit">' + name + '<span class="long-label">/wk</span></span>';
}

// A table's date: the weekday this year, and shorter on phones.
export function dateCell(date, today) {
  return '<td><time datetime="' + date + '"><span class="long-label">' + (date.slice(0, 4) === today.slice(0, 4) ? prettyDate(date, "weekday") : prettyDate(date, "full")) +
    '</span><span class="short-label">' + shortDate(date, today) + "</span></time></td>";
}

// A weigh-in's row, and its note on a row of its own underneath. `point` is a
// reading from calculateTrend with its `rate` (calculateRate) as of its date.
export function entryRows(point, { unit, today }) {
  const date = prettyDate(point.date, "full");
  const row = '<tr data-edit="' + point.date + '"' + (point.note ? ' class="has-note"' : "") + ">" + dateCell(point.date, today) +
    '<td class="num entry-weight">' + weightCell(point.weight, unit) + "</td>" +
    '<td class="num">' + weightCell(point.average, unit) + "</td>" +
    '<td class="num">' + rateCell(point.rate, unit) + "</td>" +
    '<td class="row-action"><button type="button" class="icon-button" data-edit="' + point.date + '" aria-label="Edit weigh-in for ' + date + '">' + icon("pencil") + "</button></td></tr>";
  return point.note ? row + '<tr class="note-row" data-edit="' + point.date + '"><td colspan="5"><span class="sr-only">Note: </span>' + escapeHtml(point.note) + "</td></tr>" : row;
}

// Which of `total` readings, oldest first, a page of the table shows: those
// from `start` up to `end`, which it lists newest first. The Log pages back
// from the newest, `pageSize` at a time, with `page` (0 for the newest)
// clamped to the `pages` there are. The overview shows the newest
// OVERVIEW_ROWS and has no pages, though `page` is clamped there too.
export function tablePage({ total, page, isLog, pageSize = PAGE_SIZE }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const shown = Math.max(0, Math.min(page, pages - 1));
  const offset = isLog ? shown * pageSize : 0;
  return { page: shown, pages, start: Math.max(0, total - offset - (isLog ? pageSize : OVERVIEW_ROWS)), end: total - offset };
}

// The table's <tbody> elements for a page's rows, newest first. The Log
// groups them by month, each under its heading; a month that carries over
// from the previous page gets its heading again. The overview's rows share
// one <tbody> without headings.
export function tableBodies(rows, { isLog, unit, today }) {
  const groups = isLog ? groupByMonth(rows) : [{ month: null, rows }];
  return groups.map(group => "<tbody>" +
    (group.month ? '<tr class="month-row"><th scope="rowgroup" colspan="5">' + prettyDate(group.month + "-01", "month") + "</th></tr>" : "") +
    group.rows.map(point => entryRows(point, { unit, today })).join("") + "</tbody>").join("");
}

// A weekly trend as a signed figure: "−0.4 kg/wk".
export function signedRateAmount(perWeek, unit) {
  return rateSign(perWeek) + formatAmount(perWeek, unit) + "/wk";
}

// A month's weekly trend among its figures: a moving one as a figure, a steady
// one in words, and one that isn't clear yet as { unclear: true, text }, which
// app.mjs shows as a quiet "~−0.2 kg/wk", as in the log (see rateCell).
export function monthRate(rate, unit) {
  if (rate.state === "moving") return signedRateAmount(rate.perWeek, unit);
  if (rate.state === "steady") return "Steady";
  return { unclear: true, text: signedRateAmount(rate.perWeek, unit) };
}

// The milestones a month's average first reached, out of `count`: "Reached
// milestones 3 to 5 of 10." They are always consecutive, and the last one is
// the goal itself, of `goal` kg.
export function milestoneNote(indices, count, goal, unit) {
  const reached = indices.at(-1) === count;
  const steps = reached ? indices.slice(0, -1) : indices;
  const parts = [];
  if (steps.length) {
    parts.push((steps.length === 1 ? "milestone " + steps[0] : "milestones " + steps[0] + (steps.length === 2 ? " and " : " to ") + steps.at(-1)) + " of " + count);
  }
  if (reached) parts.push("your goal of " + formatWeight(goal, unit));
  return "Reached " + parts.join(steps.length > 1 ? ", and " : " and ") + ".";
}

// A month of the monthly summary (see monthlyReports in model.mjs): its
// `title` and `detail` beside it, its `figures` for app.mjs's figure() and
// the milestone `note`, or "" without milestones. `milestoneCount` and `goal`
// (in kg) come from the goal's progress, and are only read for a month that
// reached a milestone. A figure's `value` is null when it's missing, a string,
// or { unclear: true, text } for a trend that isn't clear yet. Months without
// weigh-ins have no figures.
export function monthView(report, { unit, milestoneCount, goal }) {
  const count = !report.count ? "No weigh-ins" : report.count + (report.count === 1 ? " weigh-in" : " weigh-ins");
  const view = {
    title: monthName(report),
    detail: (report.partial ? "Partial month · " : "") + count,
    figures: [],
    note: report.milestones.length ? milestoneNote(report.milestones, milestoneCount, goal, unit) : ""
  };
  if (report.count) {
    const { start, end, change, rate, low } = report;
    const item = (label, value, note = "", missing = "", quiet = false) => ({ label, value, note, missing, quiet });
    const weight = kg => formatWeight(kg, unit);
    view.figures = [
      // Each average shows the date of the weigh-in it's as of, unless that's the day it stands for.
      item("Start average", weight(start.average), start.date === dateOf(dayOf(report.first) - 1) ? "" : prettyDate(start.date)),
      item("End average", weight(end.average), end.date === report.through ? "" : prettyDate(end.date)),
      item("Change", change === null ? null : signedAmount(change, unit), "", "Not enough weigh-ins"),
      item("Weekly trend", rate && monthRate(rate, unit), "", "Not enough weigh-ins", Boolean(rate) && rate.state !== "moving"),
      item("Lowest weigh-in", weight(low.weight), prettyDate(low.date))
    ];
  }
  return view;
}

// The monthly summary's list, newest month first, from monthlyReports: each
// month with weigh-ins or milestones as { kind: "month", report }, and each
// run of months without either as one { kind: "gap", text } line.
export function monthEntries(reports) {
  const entries = [];
  for (let index = 0; index < reports.length;) {
    const report = reports[index];
    if (report.count || report.milestones.length) {
      entries.push({ kind: "month", report });
      index++;
      continue;
    }
    const run = [];
    while (index < reports.length && !reports[index].count && !reports[index].milestones.length) run.push(reports[index++]);
    entries.push({ kind: "gap", text: gapText(run, reports[index]) });
  }
  return entries;
}

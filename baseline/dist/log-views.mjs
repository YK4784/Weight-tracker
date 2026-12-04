// What the Log's four views show: the weight log table's rows, pages and
// month headings, and the monthly, weekly and yearly summaries' periods and
// the gaps between them. app.mjs works out the log's figures and writes the
// page (showTable, showMonths, showWeeks, showYears); every decision and
// string comes from here. Nothing here reads the page, storage or the app's
// state: each function is handed the unit, today's date and the figures, so
// each branch is tested in Node.
import { dateOf, dayOf, formatAmount, formatWeight, groupByMonth, prettyDate, weightParts } from "./model.mjs";
import { UNCLEAR_MARK, count, escapeHtml, gapText, icon, monthName, rateSign } from "./words.mjs";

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

// Finding notes in the Log's Entries tab: "Find in notes" and "Notes only".
// Text is compared without case or accents, so "cafe" finds "Café" and
// "TRAVEL" finds "after travel".
export const foldText = text => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

// Whether a weigh-in's `note` is one a search for `query` lists: any note for
// an empty query, or one that contains it. Spaces around the query don't count.
export function noteMatches(note, query = "") {
  if (!note) return false;
  const text = foldText(query.trim());
  return !text || foldText(note).includes(text);
}

// The readings the table lists: all of them, or with Notes only on or a search
// typed, which implies Notes only, those whose note matches. The readings keep
// their averages, worked out over the whole log.
export function filterReadings(readings, { notesOnly = false, query = "" } = {}) {
  return notesOnly || query.trim() ? readings.filter(point => noteMatches(point.note, query)) : readings;
}

// What the Entries tab shows for its note filter: whether the `controls` show
// (only while a weigh-in has a note), the `readings` the table pages through,
// whether a filter is `active`, the polite `message` for its status line and, when nothing
// matches, `empty`, which offers Clear. Without notes the filter does nothing,
// so a log whose last note goes shows in full.
export function noteFilterView(readings, { notesOnly = false, query = "" } = {}) {
  const text = query.trim();
  const view = { controls: readings.some(point => point.note), active: false, readings, message: "", empty: false };
  if (!view.controls || !notesOnly && !text) return view;
  const shown = filterReadings(readings, { notesOnly, query });
  return { ...view, active: true, readings: shown, message: noteFilterStatus(shown.length, text), empty: !shown.length };
}

// The status line: "4 weigh-ins with notes", "2 notes match “travel”", or
// with none, "No notes match “xyz”."
export function noteFilterStatus(shown, query = "") {
  if (!query) return count(shown, "weigh-in") + (shown === 1 ? " with a note" : " with notes");
  if (!shown) return "No notes match “" + query + "”.";
  return count(shown, "note") + (shown === 1 ? " matches" : " match") + " “" + query + "”";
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

// A month, week or year of a summary, as monthView, weekView and yearView
// give it. `trendLabel` names the weekly trend's figure, which is left out
// without one. `partial` begins the detail of the period in progress, and
// `dateNote` writes the date beside a figure.
function periodView(report, { unit }, { title, period, trendLabel, partial = "Partial " + period, dateNote = date => prettyDate(date) }) {
  const count = !report.count ? "No weigh-ins" : report.count + (report.count === 1 ? " weigh-in" : " weigh-ins");
  const view = {
    title,
    detail: (report.partial ? partial + " · " : "") + count,
    figures: [],
    // One note for each goal that had milestones in the period, oldest goal first.
    note: report.milestones.map(group => milestoneNote(group.indices, group.count, group.goal, unit)).join(" ")
  };
  if (report.count) {
    const { start, end, change, rate, low } = report;
    const item = (label, value, note = "", missing = "", quiet = false) => ({ label, value, note, missing, quiet });
    const weight = kg => formatWeight(kg, unit);
    view.figures = [
      // Each average shows the date of the weigh-in it's as of, unless that's the day it stands for.
      item("Start average", weight(start.average), start.date === dateOf(dayOf(report.first) - 1) ? "" : dateNote(start.date)),
      item("End average", weight(end.average), end.date === report.through ? "" : dateNote(end.date)),
      item("Change", change === null ? null : signedAmount(change, unit), "", "Not enough weigh-ins"),
      ...trendLabel ? [item(trendLabel, rate && monthRate(rate, unit), "", "Not enough weigh-ins", Boolean(rate) && rate.state !== "moving")] : [],
      item("Lowest weigh-in", weight(low.weight), dateNote(low.date))
    ];
  }
  return view;
}

// A month of the monthly summary (see monthlyReports in model.mjs): its
// `title` and `detail` beside it, its `figures` for app.mjs's figure() and
// the milestone `note`, or "" without milestones. The note names each goal
// that was the goal when its milestones were reached, so a month before a new
// goal still says it reached the old one. A figure's `value` is null when it's missing, a string,
// or { unclear: true, text } for a trend that isn't clear yet. Months without
// weigh-ins have no figures.
export function monthView(report, options) {
  return periodView(report, options, { title: monthName(report), period: "month", trendLabel: "Weekly trend" });
}

// The days from `from` to `to`, a week or a run of weeks, as short as reads
// clearly: "Dec 1–7", "Nov 30 – Dec 6", and with the year when it isn't this
// year, "Dec 1–7, 2025", or when the days span two, "Dec 29, 2025 – Jan 4, 2026".
export function dateSpan(from, to, today) {
  const [fromYear, toYear] = [from.slice(0, 4), to.slice(0, 4)];
  if (fromYear !== toYear) return prettyDate(from, "full") + " – " + prettyDate(to, "full");
  const year = fromYear === today.slice(0, 4) ? "" : ", " + fromYear;
  const end = from.slice(0, 7) === to.slice(0, 7) ? "–" + Number(to.slice(8)) : " – " + prettyDate(to);
  return prettyDate(from) + end + year;
}

// A week of the weekly summary (see weeklyReports in model.mjs), named by its
// Monday to Sunday even while it's in progress.
export const weekName = (report, today) => dateSpan(report.first, dateOf(dayOf(report.first) + 6), today);

// Its weekly trend is fitted over the 21 days up to the week's last weigh-in,
// so its label says so, to keep it apart from the week's own change.
export const WEEK_TREND_LABEL = "Weekly trend (last 3 weeks)";

// A week of the weekly summary, as monthView gives a month, with `today` to
// tell whether its title needs the year.
export function weekView(report, { today, ...options }) {
  return periodView(report, options, { title: weekName(report, today), period: "week", trendLabel: WEEK_TREND_LABEL });
}

// A summary's list, newest first: each period with weigh-ins or milestones as
// { kind, report }, and each run of periods without either as one
// { kind: "gap", text } line, with `text` from `gap(run, before)`.
function periodEntries(reports, kind, gap) {
  const entries = [];
  for (let index = 0; index < reports.length;) {
    const report = reports[index];
    if (report.count || report.milestones.length) {
      entries.push({ kind, report });
      index++;
      continue;
    }
    const run = [];
    while (index < reports.length && !reports[index].count && !reports[index].milestones.length) run.push(reports[index++]);
    entries.push({ kind: "gap", text: gap(run, reports[index]) });
  }
  return entries;
}

// The monthly summary's list, newest month first, from monthlyReports: each
// month with weigh-ins or milestones as { kind: "month", report }, and each
// run of months without either as one { kind: "gap", text } line.
export function monthEntries(reports) {
  return periodEntries(reports, "month", gapText);
}

// A run of weeks without weigh-ins, newest first, as one line. `before` is
// the week with weigh-ins (or milestones) that came before them.
export function weekGapText(run, before, today) {
  if (run[0].partial) return run.length === 1 ? "No weigh-ins yet this week." : "No weigh-ins since the week of " + weekName(before, today) + ".";
  if (run.length === 1) return "No weigh-ins in the week of " + weekName(run[0], today) + ".";
  return "No weigh-ins for " + run.length + " weeks, " + dateSpan(run.at(-1).first, run[0].through, today) + ".";
}

// The weekly summary's list, newest week first, from weeklyReports, as
// monthEntries lists months: { kind: "week", report } or { kind: "gap", text }.
export function weekEntries(reports, today) {
  return periodEntries(reports, "week", (run, before) => weekGapText(run, before, today));
}

// The weekly summary shows this many of its newest entries (weeks or gap
// lines) until Show all is pressed.
export const WEEK_ROWS = 12;

// A year of the yearly summary (see yearlyReports in model.mjs), as monthView
// gives a month, titled by its number, "2026". It has no weekly trend: one
// fitted over the 21 days up to the year's last weigh-in says nothing about
// the year. Its dates leave out the year, which the title gives, except for a
// start average carried over from a weigh-in in the year before ("Dec 28, 2025").
export function yearView(report, options) {
  const dateNote = date => date.slice(0, 4) === report.year ? prettyDate(date) : prettyDate(date, "full");
  return periodView(report, options, { title: report.year, period: "year", trendLabel: null, partial: "Year so far", dateNote });
}

// A run of years without weigh-ins, newest first, as one line: "No weigh-ins
// in 2024.", "No weigh-ins in 2022–2024.", or for this year, "No weigh-ins
// yet this year." or "No weigh-ins since 2023.". `before` is the year with
// weigh-ins (or milestones) that came before them.
export function yearGapText(run, before) {
  if (run[0].partial) return run.length === 1 ? "No weigh-ins yet this year." : "No weigh-ins since " + before.year + ".";
  return "No weigh-ins in " + (run.length === 1 ? run[0].year : run.at(-1).year + "–" + run[0].year) + ".";
}

// The yearly summary's list, newest year first, from yearlyReports, as
// monthEntries lists months: { kind: "year", report } or { kind: "gap", text }.
export function yearEntries(reports) {
  return periodEntries(reports, "year", yearGapText);
}

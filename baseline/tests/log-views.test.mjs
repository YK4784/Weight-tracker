import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { calculateRate, calculateTrend, dateOf, dayOf, formatAmount, formatWeight, monthlyReports, normalizeGoal, prettyDate } from "../dist/model.mjs";
import { UNCLEAR_MARK, gapText, icon } from "../dist/words.mjs";
import { WEEK_ROWS, WEEK_TREND_LABEL, dateSpan, weekEntries, weekGapText, weekName, weekView } from "../dist/log-views.mjs";
import { weeklyReports, yearlyReports } from "../dist/model.mjs";
import { yearEntries, yearGapText, yearView } from "../dist/log-views.mjs";
import { foldText, filterReadings, noteFilterStatus, noteFilterView, noteMatches } from "../dist/log-views.mjs";
import { OVERVIEW_ROWS, PAGE_SIZE, dateCell, entryRows, milestoneNote, monthEntries, monthRate, monthView, rateCell, signedAmount, signedRateAmount, tableBodies, tablePage, weightCell } from "../dist/log-views.mjs";

// The Log's two views: what the weight log table's rows, pages and month
// headings and the monthly summary's months and gaps in log-views.mjs say,
// in each weight unit. Figures are worked out here with model.mjs, as app.mjs
// works them out.

const UNITS = ["kg", "lb", "st"];
const TODAY = "2026-12-01";
const MINUS = "−";
const rateName = unit => unit === "kg" ? "kg" : "lb";
const shiftDays = (date, days) => dateOf(dayOf(date) + days);
const short = date => date.slice(0, 4) === TODAY.slice(0, 4) ? prettyDate(date) : prettyDate(date, "full");

test("log-views.mjs reads only its arguments and model.mjs and words.mjs, never the page", async () => {
  const source = await readFile(new URL("../dist/log-views.mjs", import.meta.url), "utf8");
  const code = source.replace(/^\s*\/\/.*$/gm, "");
  assert.deepEqual([...code.matchAll(/^import\b[^;]*?\bfrom\s+"([^"]+)"/gm)].map(match => match[1]), ["./model.mjs", "./words.mjs"]);
  // Names of app.mjs's state, outside the words and not as properties such as rate.state. (tablePage is handed `page`.)
  assert.doesNotMatch(code.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""'), /(?<![.\w])(document|window|navigator|localStorage|sessionStorage|location|state|status|trend|progress|account)\b|\$\(/);
});

test("app.mjs no longer builds the table's rows, pages or the months itself", async () => {
  const app = await readFile(new URL("../dist/app.mjs", import.meta.url), "utf8");
  for (const name of ["rateCell", "entryRows", "monthRate", "milestoneNote", "signedRateAmount", "weightCell", "signedAmount", "dateCell"]) {
    assert.doesNotMatch(app, new RegExp("(function " + name + "\\b|const " + name + " =)"), name);
  }
  assert.doesNotMatch(app, /PAGE_SIZE|groupByMonth|gapText/);
});

test("weightCell gives a table's weight with small units, and signedAmount a change with its sign", () => {
  assert.equal(weightCell(70, "kg"), '70.0<span class="table-unit">kg</span>');
  assert.equal(weightCell(70, "lb"), '154.3<span class="table-unit">lb</span>');
  assert.equal(weightCell(70, "st"), '11<span class="table-unit">st</span> 0.3<span class="table-unit after-stones">lb</span>');
  for (const unit of UNITS) {
    assert.equal(signedAmount(-1.2, unit), MINUS + formatAmount(1.2, unit));
    assert.equal(signedAmount(0.4, unit), "+" + formatAmount(0.4, unit));
    assert.equal(signedAmount(0, unit), formatAmount(0, unit));
  }
  assert.equal(signedAmount(-1.2, "kg"), MINUS + "1.2 kg");
  assert.equal(signedAmount(-1.2, "st"), MINUS + "2.6 lb");
});

test("rateCell shows each state of the weekly trend, in kg or in pounds for lb and st", () => {
  assert.equal(rateCell(null, "kg"), '<span class="dash" aria-hidden="true">—</span><span class="sr-only">Not enough weigh-ins</span>');
  for (const unit of UNITS) {
    assert.equal(rateCell({ state: "steady", perWeek: 0 }, unit), '<span class="rate-cell">Steady</span>');
    const tail = '</span><span class="table-unit">' + rateName(unit) + '<span class="long-label">/wk</span></span>';
    const figure = formatAmount(0.5, unit).split(" ")[0];
    assert.equal(rateCell({ state: "moving", perWeek: -0.5 }, unit), '<span class="rate-cell">' + MINUS + figure + tail);
    assert.equal(rateCell({ state: "moving", perWeek: 0.5 }, unit), '<span class="rate-cell">+' + figure + tail);
    assert.equal(rateCell({ state: "unclear", perWeek: -0.5 }, unit), '<span class="rate-cell unclear">' + UNCLEAR_MARK + MINUS + figure + tail);
    // A rate of 0 that isn't clear yet has no sign.
    assert.equal(rateCell({ state: "unclear", perWeek: 0 }, unit), '<span class="rate-cell unclear">' + UNCLEAR_MARK + formatAmount(0, unit).split(" ")[0] + tail);
  }
  assert.match(rateCell({ state: "moving", perWeek: -0.5 }, "kg"), /^<span class="rate-cell">−0\.5<\/span>/);
  assert.match(rateCell({ state: "moving", perWeek: -0.5 }, "lb"), /^<span class="rate-cell">−1\.1<\/span>/);
});

test("dateCell gives the weekday this year, and the year otherwise", () => {
  assert.equal(dateCell("2026-11-05", TODAY), '<td><time datetime="2026-11-05"><span class="long-label">Thu, Nov 5</span><span class="short-label">Nov 5</span></time></td>');
  assert.equal(dateCell("2025-11-05", TODAY), '<td><time datetime="2025-11-05"><span class="long-label">Nov 5, 2025</span><span class="short-label">Nov 5, 2025</span></time></td>');
  // On a new year's day, last year's dates carry their year.
  assert.match(dateCell("2026-12-31", "2027-01-01"), /long-label">Dec 31, 2026<.*short-label">Dec 31, 2026</);
});

const point = (date, extra = {}) => ({ date, weight: 70, average: 70.4, rate: { state: "moving", perWeek: -0.5 }, note: "", ...extra });

test("entryRows gives a weigh-in's row with its edit button, and a note on a row of its own, escaped", () => {
  for (const unit of UNITS) {
    const row = entryRows(point("2026-11-05"), { unit, today: TODAY });
    assert.equal(row, '<tr data-edit="2026-11-05">' + dateCell("2026-11-05", TODAY) +
      '<td class="num entry-weight">' + weightCell(70, unit) + '</td><td class="num">' + weightCell(70.4, unit) + '</td><td class="num">' + rateCell({ state: "moving", perWeek: -0.5 }, unit) + "</td>" +
      '<td class="row-action"><button type="button" class="icon-button" data-edit="2026-11-05" aria-label="Edit weigh-in for Nov 5, 2026">' + icon("pencil") + "</button></td></tr>");
  }
  const noted = entryRows(point("2025-03-02", { note: `<b>"Tom" & 'Jo'</b>`, rate: null }), { unit: "kg", today: TODAY });
  const [row, note] = noted.split("</tr>");
  assert.match(row, /^<tr data-edit="2025-03-02" class="has-note">/);
  assert.match(row, /Not enough weigh-ins/);
  assert.match(row, /long-label">Mar 2, 2025</);
  assert.equal(note + "</tr>", '<tr class="note-row" data-edit="2025-03-02"><td colspan="5"><span class="sr-only">Note: </span>&#60;b&#62;&#34;Tom&#34; &#38; &#39;Jo&#39;&#60;/b&#62;</td></tr>');
  assert.doesNotMatch(noted, /<b>/);
});

test("tablePage pages the Log back from the newest, and the overview shows the newest five", () => {
  assert.equal(PAGE_SIZE, 15);
  assert.equal(OVERVIEW_ROWS, 5);
  // An empty log has one empty page.
  assert.deepEqual(tablePage({ total: 0, page: 0, isLog: true }), { page: 0, pages: 1, start: 0, end: 0 });
  assert.deepEqual(tablePage({ total: 0, page: 3, isLog: false }), { page: 0, pages: 1, start: 0, end: 0 });
  // The overview: the last five, or all of fewer.
  assert.deepEqual(tablePage({ total: 40, page: 0, isLog: false }), { page: 0, pages: 3, start: 35, end: 40 });
  assert.deepEqual(tablePage({ total: 3, page: 0, isLog: false }), { page: 0, pages: 1, start: 0, end: 3 });
  assert.deepEqual(tablePage({ total: 5, page: 0, isLog: false }), { page: 0, pages: 1, start: 0, end: 5 });
  // The Log's page is kept on the overview, clamped to the pages there are, but the overview stays on the newest.
  assert.deepEqual(tablePage({ total: 40, page: 2, isLog: false }), { page: 2, pages: 3, start: 35, end: 40 });
  assert.deepEqual(tablePage({ total: 20, page: 5, isLog: false }), { page: 1, pages: 2, start: 15, end: 20 });
  // The Log: first, middle and last pages of 40.
  assert.deepEqual(tablePage({ total: 40, page: 0, isLog: true }), { page: 0, pages: 3, start: 25, end: 40 });
  assert.deepEqual(tablePage({ total: 40, page: 1, isLog: true }), { page: 1, pages: 3, start: 10, end: 25 });
  assert.deepEqual(tablePage({ total: 40, page: 2, isLog: true }), { page: 2, pages: 3, start: 0, end: 10 });
  // A page past the last, as after deleting weigh-ins, is the last; one before the first is the first.
  assert.deepEqual(tablePage({ total: 40, page: 9, isLog: true }), { page: 2, pages: 3, start: 0, end: 10 });
  assert.deepEqual(tablePage({ total: 40, page: -1, isLog: true }), { page: 0, pages: 3, start: 25, end: 40 });
  // Exactly full pages, and one weigh-in more.
  assert.deepEqual(tablePage({ total: 15, page: 1, isLog: true }), { page: 0, pages: 1, start: 0, end: 15 });
  assert.deepEqual(tablePage({ total: 30, page: 1, isLog: true }), { page: 1, pages: 2, start: 0, end: 15 });
  assert.deepEqual(tablePage({ total: 16, page: 1, isLog: true }), { page: 1, pages: 2, start: 0, end: 1 });
  assert.deepEqual(tablePage({ total: 16, page: 0, isLog: true }), { page: 0, pages: 2, start: 1, end: 16 });
  // Another page size.
  assert.deepEqual(tablePage({ total: 7, page: 1, isLog: true, pageSize: 3 }), { page: 1, pages: 3, start: 1, end: 4 });
});

// The rows a page shows, newest first, as showTable picks them.
const pageRows = (readings, page, isLog) => {
  const { start, end } = tablePage({ total: readings.length, page, isLog });
  return readings.slice(start, end).reverse();
};
const headings = html => [...html.matchAll(/<th scope="rowgroup" colspan="5">([^<]*)<\/th>/g)].map(match => match[1]);
const dates = html => [...html.matchAll(/<tr data-edit="([^"]+)"/g)].map(match => match[1]);

test("tableBodies groups the Log's rows by month, and repeats a month's heading on the next page", () => {
  // 20 daily weigh-ins from Oct 20 to Nov 8: the newest page has Nov 8 to Oct 25, the next Oct 24 to Oct 20.
  const readings = Array.from({ length: 20 }, (_, index) => point(shiftDays("2026-10-20", index)));
  for (const unit of UNITS) {
    const first = tableBodies(pageRows(readings, 0, true), { isLog: true, unit, today: TODAY });
    assert.deepEqual(headings(first), ["November 2026", "October 2026"]);
    assert.equal(first.split("<tbody>").length - 1, 2);
    assert.match(first, /^<tbody><tr class="month-row"><th scope="rowgroup" colspan="5">November 2026<\/th><\/tr><tr data-edit="2026-11-08"/);
    assert.deepEqual(dates(first), Array.from({ length: 15 }, (_, index) => shiftDays("2026-11-08", -index)));
    assert.ok(first.includes(entryRows(readings.at(-1), { unit, today: TODAY })));
    const second = tableBodies(pageRows(readings, 1, true), { isLog: true, unit, today: TODAY });
    // October carries over, so it's headed again.
    assert.deepEqual(headings(second), ["October 2026"]);
    assert.deepEqual(dates(second), ["2026-10-24", "2026-10-23", "2026-10-22", "2026-10-21", "2026-10-20"]);
  }
  // Last year's months carry their year too.
  assert.deepEqual(headings(tableBodies([point("2026-01-02"), point("2025-12-30")], { isLog: true, unit: "kg", today: TODAY })), ["January 2026", "December 2025"]);
});

test("tableBodies puts the overview's rows in one <tbody> without headings, and an empty page has none", () => {
  const readings = Array.from({ length: 8 }, (_, index) => point(shiftDays("2026-10-28", index)));
  const html = tableBodies(pageRows(readings, 0, false), { isLog: false, unit: "lb", today: TODAY });
  assert.deepEqual(headings(html), []);
  assert.equal(html.split("<tbody>").length - 1, 1);
  assert.deepEqual(dates(html), ["2026-11-04", "2026-11-03", "2026-11-02", "2026-11-01", "2026-10-31"]);
  assert.match(html, /^<tbody><tr data-edit="2026-11-04">.*<\/tbody>$/s);
  assert.equal(tableBodies([], { isLog: true, unit: "kg", today: TODAY }), "");
  assert.equal(tableBodies([], { isLog: false, unit: "kg", today: TODAY }), "<tbody></tbody>");
});

test("tableBodies shows the rates calculateRate gives a real log", () => {
  const entries = Array.from({ length: 20 }, (_, index) => ({ date: shiftDays("2026-10-20", index), weight: 80 - index * 0.1 }));
  const readings = calculateTrend(entries, "2026-11-08").readings;
  const rows = pageRows(readings, 0, false).map(row => ({ ...row, rate: calculateRate(entries, row.date, "kg") }));
  const html = tableBodies(rows, { isLog: false, unit: "kg", today: TODAY });
  for (const row of rows) assert.ok(html.includes(rateCell(row.rate, "kg")), row.date);
  assert.match(html, /rate-cell">−0\.7<\/span>/);
});

test("signedRateAmount and monthRate give a month's weekly trend: a figure, Steady, or marked as not clear yet", () => {
  for (const unit of UNITS) {
    const amount = formatAmount(0.5, unit);
    assert.equal(signedRateAmount(-0.5, unit), MINUS + amount + "/wk");
    assert.equal(signedRateAmount(0.5, unit), "+" + amount + "/wk");
    assert.equal(signedRateAmount(0, unit), formatAmount(0, unit) + "/wk");
    assert.equal(monthRate({ state: "moving", perWeek: -0.5 }, unit), MINUS + amount + "/wk");
    assert.equal(monthRate({ state: "steady", perWeek: 0 }, unit), "Steady");
    assert.deepEqual(monthRate({ state: "unclear", perWeek: 0.5 }, unit), { unclear: true, text: "+" + amount + "/wk" });
  }
  assert.equal(signedRateAmount(-0.5, "kg"), MINUS + "0.5 kg/wk");
  assert.equal(signedRateAmount(-0.5, "st"), MINUS + "1.1 lb/wk");
});

test("milestoneNote names the milestones a month reached, and the goal when it's among them", () => {
  for (const unit of UNITS) {
    const goal = formatWeight(70, unit);
    assert.equal(milestoneNote([3], 10, 70, unit), "Reached milestone 3 of 10.");
    assert.equal(milestoneNote([3, 4], 10, 70, unit), "Reached milestones 3 and 4 of 10.");
    assert.equal(milestoneNote([3, 4, 5], 10, 70, unit), "Reached milestones 3 to 5 of 10.");
    assert.equal(milestoneNote([10], 10, 70, unit), "Reached your goal of " + goal + ".");
    assert.equal(milestoneNote([9, 10], 10, 70, unit), "Reached milestone 9 of 10 and your goal of " + goal + ".");
    assert.equal(milestoneNote([8, 9, 10], 10, 70, unit), "Reached milestones 8 and 9 of 10, and your goal of " + goal + ".");
    assert.equal(milestoneNote([1, 2, 3, 4], 4, 70, unit), "Reached milestones 1 to 3 of 4, and your goal of " + goal + ".");
  }
  assert.equal(milestoneNote([1, 2], 2, 70, "st"), "Reached milestone 1 of 2 and your goal of 11 st 0.3 lb.");
});

// Milestones as a report lists them: those of a goal of 70 kg in 4 milestones.
const of70 = (...indices) => [{ goal: 70, count: 4, indices }];

// A month as monthlyReports gives it, for November 2026 through `through`.
const report = (extra = {}) => ({
  month: "2026-11", first: "2026-11-01", through: "2026-11-30", partial: false, count: 12,
  start: { date: "2026-10-31", average: 80 }, end: { date: "2026-11-30", average: 78.6 },
  change: -1.4, rate: { state: "moving", perWeek: -0.3 }, low: { date: "2026-11-27", weight: 78.1 },
  milestones: [], ...extra
});

test("monthView gives a month's title, weigh-ins and figures, with each average's as-of date only when it's another day", () => {
  for (const unit of UNITS) {
    const weight = kg => formatWeight(kg, unit);
    assert.deepEqual(monthView(report(), { unit }), {
      title: "November 2026", detail: "12 weigh-ins", note: "",
      figures: [
        { label: "Start average", value: weight(80), note: "", missing: "", quiet: false },
        { label: "End average", value: weight(78.6), note: "", missing: "", quiet: false },
        { label: "Change", value: signedAmount(-1.4, unit), note: "", missing: "Not enough weigh-ins", quiet: false },
        { label: "Weekly trend", value: signedRateAmount(-0.3, unit), note: "", missing: "Not enough weigh-ins", quiet: false },
        { label: "Lowest weigh-in", value: weight(78.1), note: "Nov 27", missing: "", quiet: false }
      ]
    });
    // Averages as of an earlier weigh-in say so.
    const asOf = monthView(report({ start: { date: "2026-10-28", average: 80 }, end: { date: "2026-11-26", average: 78.6 } }), { unit });
    assert.equal(asOf.figures[0].note, "Oct 28");
    assert.equal(asOf.figures[1].note, "Nov 26");
    // This month so far: its end is through today.
    const partial = monthView(report({ partial: true, through: "2026-12-01", first: "2026-12-01", month: "2026-12", count: 1, start: { date: "2026-11-30", average: 78.6 }, end: { date: "2026-12-01", average: 78.5 }, low: { date: "2026-12-01", weight: 78.4 } }), { unit });
    assert.equal(partial.title, "December 2026");
    assert.equal(partial.detail, "Partial month · 1 weigh-in");
    assert.equal(partial.figures[0].note, "");
    assert.equal(partial.figures[1].note, "");
    assert.equal(partial.figures[4].note, "Dec 1");
  }
  // Last year's months carry their year.
  assert.equal(monthView(report({ month: "2025-11", first: "2025-11-01", through: "2025-11-30", start: { date: "2025-10-31", average: 80 }, end: { date: "2025-11-30", average: 78.6 }, low: { date: "2025-11-27", weight: 78.1 } }), { unit: "kg" }).title, "November 2025");
});

test("monthView marks a missing change and trend, and a trend that's steady or not clear yet as quiet", () => {
  for (const unit of UNITS) {
    const missing = monthView(report({ change: null, rate: null }), { unit });
    assert.deepEqual(missing.figures[2], { label: "Change", value: null, note: "", missing: "Not enough weigh-ins", quiet: false });
    assert.deepEqual(missing.figures[3], { label: "Weekly trend", value: null, note: "", missing: "Not enough weigh-ins", quiet: false });
    const steady = monthView(report({ rate: { state: "steady", perWeek: 0 } }), { unit });
    assert.deepEqual(steady.figures[3], { label: "Weekly trend", value: "Steady", note: "", missing: "Not enough weigh-ins", quiet: true });
    const unclear = monthView(report({ rate: { state: "unclear", perWeek: -0.2 } }), { unit });
    assert.deepEqual(unclear.figures[3].value, { unclear: true, text: signedRateAmount(-0.2, unit) });
    assert.equal(unclear.figures[3].quiet, true);
    // A change of 0 has no sign.
    assert.equal(monthView(report({ change: 0 }), { unit }).figures[2].value, formatAmount(0, unit));
  }
});

test("monthView adds the milestone note, and a month without weigh-ins has only that", () => {
  for (const unit of UNITS) {
    const reached = monthView(report({ milestones: of70(2, 3) }), { unit });
    assert.equal(reached.note, "Reached milestones 2 and 3 of 4.");
    assert.equal(reached.figures.length, 5);
    const quiet = monthView(report({ count: 0, start: null, end: null, change: null, rate: null, low: null, milestones: of70(4) }), { unit });
    assert.deepEqual(quiet, { title: "November 2026", detail: "No weigh-ins", figures: [], note: "Reached your goal of " + formatWeight(70, unit) + "." });
    // A month with milestones of a past goal and of the next one names each, oldest first.
    const both = monthView(report({ milestones: [{ goal: 80, count: 5, indices: [4, 5] }, { goal: 70, count: 10, indices: [1] }] }), { unit });
    assert.equal(both.note, "Reached milestone 4 of 5 and your goal of " + formatWeight(80, unit) + ". Reached milestone 1 of 10.");
  }
  assert.equal(monthView(report(), { unit: "kg" }).note, "");
});

const empty = (month, extra = {}) => report({ month, first: month + "-01", count: 0, start: null, end: null, change: null, rate: null, low: null, ...extra });

test("monthEntries lists months with weigh-ins or milestones, and each run of months without either as one gap", () => {
  const dec = report({ month: "2026-12", first: "2026-12-01", partial: true });
  const nov = empty("2026-11");
  const oct = empty("2026-10");
  const sep = report({ month: "2026-09", first: "2026-09-01" });
  const aug = empty("2026-08");
  const jul = empty("2026-07", { milestones: of70(1) });
  const jun = report({ month: "2026-06", first: "2026-06-01" });
  const reports = [dec, nov, oct, sep, aug, jul, jun];
  assert.deepEqual(monthEntries(reports), [
    { kind: "month", report: dec },
    { kind: "gap", text: gapText([nov, oct], sep) },
    { kind: "month", report: sep },
    { kind: "gap", text: gapText([aug], jul) },
    { kind: "month", report: jul },
    { kind: "month", report: jun }
  ]);
  assert.equal(monthEntries(reports)[1].text, "No weigh-ins in October and November 2026.");
  assert.equal(monthEntries(reports)[3].text, "No weigh-ins in August 2026.");
  // This month without weigh-ins yet, alone or with the months before it.
  const now = empty("2026-12", { partial: true });
  assert.deepEqual(monthEntries([now, sep]), [{ kind: "gap", text: "No weigh-ins yet in December 2026." }, { kind: "month", report: sep }]);
  assert.deepEqual(monthEntries([now, nov, oct, sep]), [{ kind: "gap", text: "No weigh-ins since September 2026." }, { kind: "month", report: sep }]);
  // Three months or more are a range.
  assert.equal(monthEntries([dec, nov, oct, empty("2026-09"), jun])[1].text, "No weigh-ins from September to November 2026.");
  assert.deepEqual(monthEntries([]), []);
});

test("monthEntries and monthView describe what monthlyReports finds in a real log", () => {
  // Weigh-ins in August and November, losing toward a goal, with September and October empty.
  const entries = [
    ...Array.from({ length: 10 }, (_, index) => ({ date: shiftDays("2026-08-10", index), weight: 80 - index * 0.2 })),
    ...Array.from({ length: 10 }, (_, index) => ({ date: shiftDays("2026-11-10", index), weight: 76 - index * 0.2 }))
  ];
  const goal = normalizeGoal({ weight: 74, startWeight: 80, startDate: "2026-08-10", rate: 0.5 });
  const reports = monthlyReports(entries, TODAY, "kg", goal);
  const listed = monthEntries(reports);
  assert.deepEqual(listed.map(entry => entry.kind === "month" ? monthView(entry.report, { unit: "kg" }).title : entry.text), [
    "No weigh-ins yet in December 2026.", "November 2026", "No weigh-ins in September and October 2026.", "August 2026"
  ]);
  const november = monthView(listed[1].report, { unit: "kg" });
  assert.equal(november.detail, "10 weigh-ins");
  assert.deepEqual(november.figures.map(figure => figure.label), ["Start average", "End average", "Change", "Weekly trend", "Lowest weigh-in"]);
  assert.equal(november.figures[4].value, formatWeight(74.2, "kg"));
  assert.equal(november.figures[4].note, short("2026-11-19"));
});

// The weekly summary. TODAY is Tuesday 1 Dec 2026.
const week = (first, extra = {}) => ({
  week: first, first, through: shiftDays(first, 6), partial: false, count: 7,
  start: { date: shiftDays(first, -1), average: 80 }, end: { date: shiftDays(first, 6), average: 79.6 },
  change: -0.4, rate: { state: "moving", perWeek: -0.4 }, low: { date: shiftDays(first, 5), weight: 79.2 },
  milestones: [], ...extra
});
const emptyWeek = (first, extra = {}) => week(first, { count: 0, start: null, end: null, change: null, rate: null, low: null, ...extra });

test("dateSpan names a week's days, with the year only when it isn't this year or they span two", () => {
  assert.equal(dateSpan("2026-11-16", "2026-11-22", TODAY), "Nov 16–22");
  assert.equal(dateSpan("2026-11-30", "2026-12-06", TODAY), "Nov 30 – Dec 6");
  assert.equal(dateSpan("2025-12-01", "2025-12-07", TODAY), "Dec 1–7, 2025");
  assert.equal(dateSpan("2025-11-24", "2025-12-14", TODAY), "Nov 24 – Dec 14, 2025");
  assert.equal(dateSpan("2025-12-29", "2026-01-04", TODAY), "Dec 29, 2025 – Jan 4, 2026");
  assert.equal(dateSpan("2025-12-29", "2026-01-04", "2026-01-02"), "Dec 29, 2025 – Jan 4, 2026", "even in one of those years");
  assert.equal(weekName(week("2026-11-30", { partial: true, through: TODAY }), TODAY), "Nov 30 – Dec 6", "the week in progress is named Monday to Sunday");
});

test("weekView gives a week's dates, weigh-ins and figures, with the trend labelled as the last 3 weeks", () => {
  for (const unit of UNITS) {
    const weight = kg => formatWeight(kg, unit);
    assert.deepEqual(weekView(week("2026-11-16"), { today: TODAY, unit }), {
      title: "Nov 16–22", detail: "7 weigh-ins", note: "",
      figures: [
        { label: "Start average", value: weight(80), note: "", missing: "", quiet: false },
        { label: "End average", value: weight(79.6), note: "", missing: "", quiet: false },
        { label: "Change", value: signedAmount(-0.4, unit), note: "", missing: "Not enough weigh-ins", quiet: false },
        { label: "Weekly trend (last 3 weeks)", value: signedRateAmount(-0.4, unit), note: "", missing: "Not enough weigh-ins", quiet: false },
        { label: "Lowest weigh-in", value: weight(79.2), note: "Nov 21", missing: "", quiet: false }
      ]
    });
    // Averages from other days say which.
    const asOf = weekView(week("2026-11-16", { start: { date: "2026-11-12", average: 80 }, end: { date: "2026-11-20", average: 79.6 } }), { today: TODAY, unit });
    assert.deepEqual(asOf.figures.slice(0, 2).map(figure => figure.note), ["Nov 12", "Nov 20"]);
    const partial = weekView(week("2026-11-30", { partial: true, through: TODAY, count: 1, end: { date: TODAY, average: 79.5 }, low: { date: TODAY, weight: 79.4 } }), { today: TODAY, unit });
    assert.deepEqual([partial.title, partial.detail, partial.figures[1].note], ["Nov 30 – Dec 6", "Partial week · 1 weigh-in", ""]);
    // A missing, steady or unclear trend, as months show them.
    const missing = weekView(week("2026-11-16", { change: null, rate: null }), { today: TODAY, unit });
    assert.deepEqual(missing.figures.slice(2, 4).map(figure => [figure.value, figure.missing]), [[null, "Not enough weigh-ins"], [null, "Not enough weigh-ins"]]);
    assert.deepEqual(weekView(week("2026-11-16", { rate: { state: "steady", perWeek: 0 } }), { today: TODAY, unit }).figures[3], { label: WEEK_TREND_LABEL, value: "Steady", note: "", missing: "Not enough weigh-ins", quiet: true });
    assert.deepEqual(weekView(week("2026-11-16", { rate: { state: "unclear", perWeek: -0.2 } }), { today: TODAY, unit }).figures[3].value, { unclear: true, text: signedRateAmount(-0.2, unit) });
    // Milestones, with or without weigh-ins.
    assert.equal(weekView(week("2026-11-16", { milestones: of70(2) }), { today: TODAY, unit }).note, "Reached milestone 2 of 4.");
    assert.deepEqual(weekView(emptyWeek("2026-11-16", { milestones: of70(4) }), { today: TODAY, unit }), { title: "Nov 16–22", detail: "No weigh-ins", figures: [], note: "Reached your goal of " + formatWeight(70, unit) + "." });
  }
  assert.equal(weekView(week("2025-12-29"), { today: TODAY, unit: "kg" }).title, "Dec 29, 2025 – Jan 4, 2026");
});

test("weekEntries lists weeks with weigh-ins or milestones, and each run of weeks without either as one gap", () => {
  const now = week("2026-11-30", { partial: true, through: TODAY });
  const w23 = emptyWeek("2026-11-23");
  const w16 = week("2026-11-16");
  const w9 = emptyWeek("2026-11-09");
  const w2 = emptyWeek("2026-11-02");
  const oct26 = emptyWeek("2026-10-26");
  const oct19 = emptyWeek("2026-10-19", { milestones: of70(1) });
  const oct12 = week("2026-10-12");
  assert.deepEqual(weekEntries([now, w23, w16, w9, w2, oct26, oct19, oct12], TODAY), [
    { kind: "week", report: now },
    { kind: "gap", text: "No weigh-ins in the week of Nov 23–29." },
    { kind: "week", report: w16 },
    { kind: "gap", text: "No weigh-ins for 3 weeks, Oct 26 – Nov 15." },
    { kind: "week", report: oct19 },
    { kind: "week", report: oct12 }
  ]);
  // This week without weigh-ins yet, alone or with the weeks before it.
  const empty = emptyWeek("2026-11-30", { partial: true, through: TODAY });
  assert.deepEqual(weekEntries([empty, w16], TODAY), [{ kind: "gap", text: "No weigh-ins yet this week." }, { kind: "week", report: w16 }]);
  assert.deepEqual(weekEntries([empty, w23, w16], TODAY)[0], { kind: "gap", text: "No weigh-ins since the week of Nov 16–22." });
  assert.equal(weekGapText([emptyWeek("2026-01-05"), emptyWeek("2025-12-29")], week("2025-12-22"), TODAY), "No weigh-ins for 2 weeks, Dec 29, 2025 – Jan 11, 2026.");
  assert.deepEqual(weekEntries([], TODAY), []);
  assert.equal(WEEK_ROWS, 12);
});

test("weekEntries and weekView describe what weeklyReports finds in a real log, in each unit", () => {
  // Daily for two weeks to Sunday 15 Nov, then nothing until Tuesday 1 Dec.
  const entries = [
    ...Array.from({ length: 14 }, (_, index) => ({ date: shiftDays("2026-11-02", index), weight: 80 - index * 0.2 })),
    { date: TODAY, weight: 77 }
  ];
  const goal = normalizeGoal({ weight: 76, startWeight: 80, startDate: "2026-11-02", rate: 0.5 });
  for (const unit of UNITS) {
    const listed = weekEntries(weeklyReports(entries, TODAY, unit, goal), TODAY);
    const views = listed.map(entry => entry.kind === "week" ? weekView(entry.report, { today: TODAY, unit }) : entry.text);
    assert.deepEqual(views.map(view => view.title ?? view), ["Nov 30 – Dec 6", "No weigh-ins for 2 weeks, Nov 16–29.", "Nov 9–15", "Nov 2–8"]);
    const [current, , second, first] = views;
    assert.equal(current.detail, "Partial week · 1 weigh-in");
    assert.equal(current.figures[0].value, formatWeight(77, unit), "no average reaches Sunday 29 Nov, so this week starts at its first weigh-in");
    assert.equal(current.figures[0].note, "Dec 1");
    assert.equal(first.figures[0].note, "Nov 2", "the first week starts at its first weigh-in, not on the Sunday before");
    assert.equal(second.figures[0].note, "", "the second starts on the Sunday before");
    assert.equal(second.figures[1].note, "");
    assert.equal(second.figures[3].label, WEEK_TREND_LABEL);
    assert.equal(second.figures[4].value, formatWeight(77.4, unit));
    assert.equal(second.figures[4].note, short("2026-11-15"));
  }
});

// The yearly summary.

const year = (number, extra = {}) => ({
  year: number, first: number + "-01-01", through: number + "-12-31", partial: false, count: 120,
  start: { date: (Number(number) - 1) + "-12-31", average: 80 }, end: { date: number + "-12-31", average: 76.3 },
  change: -3.7, rate: null, low: { date: number + "-11-02", weight: 75.8 },
  milestones: [], ...extra
});
const emptyYear = (number, extra = {}) => year(number, { count: 0, start: null, end: null, change: null, low: null, ...extra });

test("yearView gives a year's start, end, change and low in each unit, with no weekly trend", () => {
  for (const unit of UNITS) {
    const weight = kg => formatWeight(kg, unit);
    assert.deepEqual(yearView(year("2025"), { unit }), {
      title: "2025", detail: "120 weigh-ins", note: "",
      figures: [
        { label: "Start average", value: weight(80), note: "", missing: "", quiet: false },
        { label: "End average", value: weight(76.3), note: "", missing: "", quiet: false },
        { label: "Change", value: signedAmount(-3.7, unit), note: "", missing: "Not enough weigh-ins", quiet: false },
        { label: "Lowest weigh-in", value: weight(75.8), note: "Nov 2", missing: "", quiet: false }
      ]
    });
    // A trend in the report never shows.
    const withRate = yearView(year("2025", { rate: { state: "moving", perWeek: -0.4 } }), { unit });
    assert.deepEqual(withRate.figures.map(figure => figure.label), ["Start average", "End average", "Change", "Lowest weigh-in"]);
    // A start carried over from the year before shows its year; dates in the year don't need it.
    const asOf = yearView(year("2025", { start: { date: "2024-12-28", average: 80 }, end: { date: "2025-12-20", average: 76.3 } }), { unit });
    assert.deepEqual(asOf.figures.slice(0, 2).map(figure => figure.note), ["Dec 28, 2024", "Dec 20"]);
    // A log that starts partway through a year starts at its first weigh-in, in that year.
    assert.equal(yearView(year("2024", { start: { date: "2024-06-15", average: 90 } }), { unit }).figures[0].note, "Jun 15");
    const partial = yearView(year("2026", { partial: true, through: TODAY, count: 1, change: null, end: { date: "2026-11-20", average: 79.5 }, low: { date: "2026-11-20", weight: 79.4 } }), { unit });
    assert.deepEqual([partial.title, partial.detail, partial.figures[1].note, partial.figures[2].value], ["2026", "Year so far · 1 weigh-in", "Nov 20", null]);
    // Milestones, with or without weigh-ins.
    assert.equal(yearView(year("2025", { milestones: of70(1, 2, 3) }), { unit }).note, "Reached milestones 1 to 3 of 4.");
    assert.deepEqual(yearView(emptyYear("2025", { milestones: of70(4) }), { unit }), { title: "2025", detail: "No weigh-ins", figures: [], note: "Reached your goal of " + formatWeight(70, unit) + "." });
  }
});

test("yearEntries lists years with weigh-ins or milestones, and each run of years without either as one gap", () => {
  const now = year("2026", { partial: true, through: TODAY });
  const y2025 = emptyYear("2025");
  const y2024 = year("2024");
  const y2023 = emptyYear("2023");
  const y2022 = emptyYear("2022");
  const y2021 = emptyYear("2021");
  const y2020 = emptyYear("2020", { milestones: of70(1) });
  const y2019 = year("2019");
  assert.deepEqual(yearEntries([now, y2025, y2024, y2023, y2022, y2021, y2020, y2019]), [
    { kind: "year", report: now },
    { kind: "gap", text: "No weigh-ins in 2025." },
    { kind: "year", report: y2024 },
    { kind: "gap", text: "No weigh-ins in 2021–2023." },
    { kind: "year", report: y2020 },
    { kind: "year", report: y2019 }
  ]);
  assert.equal(yearGapText([y2023, y2022], y2021), "No weigh-ins in 2022–2023.");
  // This year without weigh-ins yet, alone or with the years before it.
  const empty = emptyYear("2026", { partial: true, through: TODAY });
  assert.deepEqual(yearEntries([empty, y2024]), [{ kind: "gap", text: "No weigh-ins yet this year." }, { kind: "year", report: y2024 }]);
  assert.deepEqual(yearEntries([empty, y2025, y2024])[0], { kind: "gap", text: "No weigh-ins since 2024." });
  assert.deepEqual(yearEntries([]), []);
});

test("yearEntries and yearView describe what yearlyReports finds in a real log, in each unit", () => {
  // Daily from 1 Sep to 31 Dec 2023, then from 24 Dec 2024 to 10 Jan 2025, and one weigh-in today.
  const entries = [
    ...Array.from({ length: 122 }, (_, index) => ({ date: shiftDays("2023-09-01", index), weight: 90 - index * 0.05 })),
    ...Array.from({ length: 18 }, (_, index) => ({ date: shiftDays("2024-12-24", index), weight: 84 - index * 0.1 })),
    { date: TODAY, weight: 80 }
  ];
  const goal = normalizeGoal({ weight: 80, startWeight: 90, startDate: "2023-09-01", milestones: 4 });
  for (const unit of UNITS) {
    const reports = yearlyReports(entries, TODAY, unit, goal);
    const listed = yearEntries(reports);
    const views = listed.map(entry => entry.kind === "year" ? yearView(entry.report, { unit }) : entry.text);
    assert.deepEqual(views.map(view => view.title ?? view), ["2026", "2025", "2024", "2023"], "2024's last week has weigh-ins");
    const [now, y2025, y2024, y2023] = views;
    assert.equal(now.detail, "Year so far · 1 weigh-in");
    assert.equal(now.figures[0].note, "Dec 1", "no average reaches 31 Dec 2025, so this year starts at its weigh-in");
    assert.equal(y2025.figures[0].note, "", "2025 starts with the average on 31 Dec 2024");
    assert.equal(y2025.figures[1].note, "Jan 10");
    assert.equal(y2024.figures[0].note, "", "2023's weigh-ins run to 31 Dec, so 2024 starts with that day's average, across the months without weigh-ins");
    assert.equal(y2024.figures[1].note, "", "and ends on its last day");
    assert.equal(y2023.figures[0].note, "Sep 1");
    assert.ok(views.every(view => typeof view === "string" || view.figures.every(figure => !/trend/i.test(figure.label))));
    assert.equal(y2023.figures.at(-1).value, formatWeight(entries[121].weight, unit));
    assert.equal(y2023.figures[2].value, signedAmount(reports[3].change, unit));
    // 2023 ends with the average past 85, and today's weigh-in takes it to the goal.
    assert.deepEqual(reports.map(report => report.milestones.flatMap(group => group.indices)), [[3, 4], [], [], [1, 2]]);
    assert.equal(now.note, "Reached milestone 3 of 4 and your goal of " + formatWeight(80, unit) + ".");
    assert.equal(y2023.note, "Reached milestones 1 and 2 of 4.");
  }
  // With 2024 left out, the years between collapse into a gap line.
  const listed = yearEntries(yearlyReports(entries.filter(entry => !entry.date.startsWith("2024")), TODAY));
  assert.deepEqual(listed.map(entry => entry.text ?? entry.report.year), ["2026", "2025", "No weigh-ins in 2024.", "2023"]);
});

// Finding notes on the Log's Entries tab.

test("foldText drops case and accents, so a search reads Café as cafe", () => {
  assert.equal(foldText("Café"), "cafe");
  assert.equal(foldText("ÉLAN Über naïve Ñ"), "elan uber naive n");
  // Composed and decomposed forms fold alike.
  assert.equal(foldText("Cafe\u0301"), foldText("Caf\u00e9"));
  assert.equal(foldText("İstanbul"), "istanbul");
});

test("noteMatches finds the query in a note without case, accents or the spaces around it", () => {
  assert.equal(noteMatches("Café with friends", "cafe"), true);
  assert.equal(noteMatches("cafe with friends", "CAFÉ"), true);
  assert.equal(noteMatches("after travel", "TRAVEL"), true);
  assert.equal(noteMatches("after travel", "  travel  "), true);
  assert.equal(noteMatches("after travel", "ill"), false);
  // Spaces inside the query count.
  assert.equal(noteMatches("after travel", "r t"), true);
  assert.equal(noteMatches("after travel", "aftertravel"), false);
  // An empty or blank query matches every note, and nothing matches no note.
  assert.equal(noteMatches("new scale", ""), true);
  assert.equal(noteMatches("new scale", "   "), true);
  assert.equal(noteMatches("new scale"), true);
  for (const note of [undefined, null, ""]) {
    assert.equal(noteMatches(note, ""), false);
    assert.equal(noteMatches(note, "scale"), false);
  }
});

const NOTED = [
  { date: "2026-11-01", weight: 80, average: 80, note: "New scale" },
  { date: "2026-11-02", weight: 79.8, average: 79.9 },
  { date: "2026-11-03", weight: 79.6, average: 79.8, note: "Café dinner" },
  { date: "2026-11-04", weight: 79.9, average: 79.83, note: "" },
  { date: "2026-11-05", weight: 79.4, average: 79.74, note: "after travel" }
];

test("filterReadings lists every reading without a filter, and with one only those whose note matches, as they are", () => {
  assert.equal(filterReadings(NOTED, { notesOnly: false, query: "" }), NOTED);
  assert.equal(filterReadings(NOTED, { notesOnly: false, query: "  " }), NOTED);
  assert.equal(filterReadings(NOTED), NOTED);
  const dates = filter => filterReadings(NOTED, filter).map(point => point.date);
  assert.deepEqual(dates({ notesOnly: true, query: "" }), ["2026-11-01", "2026-11-03", "2026-11-05"]);
  // A search implies Notes only.
  assert.deepEqual(dates({ notesOnly: false, query: "cafe" }), ["2026-11-03"]);
  assert.deepEqual(dates({ notesOnly: true, query: " CAFÉ " }), ["2026-11-03"]);
  assert.deepEqual(dates({ notesOnly: false, query: "e" }), ["2026-11-01", "2026-11-03", "2026-11-05"]);
  assert.deepEqual(dates({ notesOnly: false, query: "xyz" }), []);
  // The readings themselves, averages and all, are the ones handed in.
  assert.equal(filterReadings(NOTED, { notesOnly: true })[1], NOTED[2]);
});

test("noteFilterStatus counts the weigh-ins with notes or the notes that match, and says when none do", () => {
  assert.equal(noteFilterStatus(4), "4 weigh-ins with notes");
  assert.equal(noteFilterStatus(1), "1 weigh-in with a note");
  assert.equal(noteFilterStatus(1234), "1,234 weigh-ins with notes");
  assert.equal(noteFilterStatus(2, "travel"), "2 notes match “travel”");
  assert.equal(noteFilterStatus(1, "travel"), "1 note matches “travel”");
  assert.equal(noteFilterStatus(0, "xyz"), "No notes match “xyz”.");
});

test("noteFilterView shows the controls only while a weigh-in has a note, and filters only with one", () => {
  const plain = NOTED.map(({ note, ...point }) => point);
  // No notes: no controls, and a filter left on does nothing.
  for (const filter of [{ notesOnly: false, query: "" }, { notesOnly: true, query: "" }, { notesOnly: true, query: "scale" }]) {
    assert.deepEqual(noteFilterView(plain, filter), { controls: false, active: false, readings: plain, message: "", empty: false });
  }
  assert.deepEqual(noteFilterView([], { notesOnly: true, query: "x" }), { controls: false, active: false, readings: [], message: "", empty: false });
  // Notes but no filter: the whole log, no status.
  const off = noteFilterView(NOTED, { notesOnly: false, query: " " });
  assert.deepEqual(off, { controls: true, active: false, readings: NOTED, message: "", empty: false });
  assert.equal(off.readings, NOTED);
  const only = noteFilterView(NOTED, { notesOnly: true, query: "" });
  assert.deepEqual(only, { controls: true, active: true, readings: [NOTED[0], NOTED[2], NOTED[4]], message: "3 weigh-ins with notes", empty: false });
  // The status quotes the query as typed, less the spaces around it.
  const found = noteFilterView(NOTED, { notesOnly: false, query: "  TRAVEL " });
  assert.deepEqual(found, { controls: true, active: true, readings: [NOTED[4]], message: "1 note matches “TRAVEL”", empty: false });
  const none = noteFilterView(NOTED, { notesOnly: true, query: "xyz" });
  assert.deepEqual(none, { controls: true, active: true, readings: [], message: "No notes match “xyz”.", empty: true });
});

test("filtered rows keep the trend of the whole log, and page from the newest", () => {
  // 40 daily weigh-ins, every third with a note: the filtered rows' averages
  // are those of the whole log on the same dates.
  const entries = Array.from({ length: 40 }, (_, index) => ({ date: shiftDays(TODAY, index - 39), weight: 80 - index * 0.1 + (index % 2 ? 0.3 : 0), ...index % 3 === 0 ? { note: "Day " + index } : {} }));
  const { readings } = calculateTrend(entries, TODAY);
  const { readings: shown } = noteFilterView(readings, { notesOnly: true, query: "" });
  assert.equal(shown.length, 14);
  for (const point of shown) assert.equal(point, readings.find(item => item.date === point.date));
  const first = tablePage({ total: shown.length, page: 0, isLog: true });
  assert.deepEqual(first, { page: 0, pages: 1, start: 0, end: 14 });
  const day = noteFilterView(readings, { notesOnly: false, query: "day 3" }).readings.map(point => point.note);
  assert.deepEqual(day, ["Day 3", "Day 30", "Day 33", "Day 36", "Day 39"]);
});

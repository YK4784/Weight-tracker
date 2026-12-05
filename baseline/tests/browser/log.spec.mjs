import { calculateRate, calculateTrend, dateOf, dayOf, formatAmount, goalProgress, goalsOf, groupByMonth, monthlyReports, normalizeState, prettyDate, weightParts } from "../../dist/model.mjs";
import { sparklineView } from "../../dist/chart.mjs";
import { TODAY, USER_ID, expect, seededLog, test, violations } from "./fixtures.mjs";

// The milestones a report lists. These logs have one goal, so they're all its.
const indicesOf = report => report.milestones.flatMap(group => group.indices);

// The Log page's two views: the weight log table (#weight-log), with its pages,
// month headings, weekly trends and notes, and the "Recent entries" on the
// overview that share its code; and the monthly summary (#monthly-summary),
// with each month's figures, the runs of months without weigh-ins and the
// milestones reached. Every expected figure is worked out here in Node with
// model.mjs, as app.mjs works it out (see showTable and showMonths), and is
// checked as numbers, so changing the words around them doesn't break these
// tests.

// The weight log shows this many weigh-ins a page (PAGE_SIZE in app.mjs), and
// the overview the newest few.
const PAGE_SIZE = 15;
const RECENT = 5;

const dateBefore = days => dateOf(dayOf(TODAY) - days);

// Weigh-ins of `weightOn(i)` kg on each day from `from` days before today
// through `to` days before it, oldest first.
function daily(from, to, weightOn) {
  const entries = [];
  for (let i = from; i >= to; i--) entries.push({ date: dateBefore(i), weight: Math.round(weightOn(i) * 100) / 100 });
  return entries;
}

// Weigh-ins of `weightOn(n)` kg on each day from `first` through `last`, with
// n counting from 0 on `first`.
function between(first, last, weightOn) {
  const entries = [];
  for (let day = dayOf(first); day <= dayOf(last); day++) entries.push({ date: dateOf(day), weight: Math.round(weightOn(day - dayOf(first)) * 100) / 100 });
  return entries;
}

// A log that has agreed to the policy, in kg, with `entries`.
const logOf = (entries, extra = {}) => ({ ...seededLog(0), entries, ...extra });

// Weekly trends that are steady, not clear yet and moving down.
const STEADY = i => 80 + (i % 2 ? 0.05 : -0.05);
const UNCLEAR = i => 80 + (i % 2 ? 1.2 : -1.2) + (i % 4 === 0 ? 0.8 : 0);
const MOVING = i => 77 + i * 0.12 + (i % 3 === 0 ? 0.3 : 0);

// 56 daily weigh-ins through today, so 4 pages of the log: steady for 26 days,
// then 15 days that aren't clear, then a fortnight moving down. The oldest have
// no trend yet. Three carry notes, one of them with HTML in it.
const HTML_NOTE = '<b>Heavy</b> dinner & "salty" <img src="x.png">';
const TABLE_LOG = logOf([...daily(55, 30, STEADY), ...daily(29, 15, UNCLEAR), ...daily(14, 0, MOVING)].map(entry =>
  entry.date === dateBefore(1) ? { ...entry, note: HTML_NOTE }
  : entry.date === dateBefore(3) ? { ...entry, note: "After a long run" }
  : entry.date === dateBefore(20) ? { ...entry, note: "Travelling" }
  : entry));

// Daily weigh-ins from August 10 through today, losing about 0.45 kg a week,
// with none from October 26 through 31. With a goal of 80 kg from 86 kg in 6
// milestones, the average reaches one milestone in a month, two in another,
// and the goal itself in November.
const DRIFT = n => 86 - n * 0.065 + (n % 3 === 0 ? 0.4 : n % 3 === 1 ? -0.2 : 0);
const MONTHS_LOG = logOf([...between("2026-08-10", "2026-10-25", DRIFT), ...between("2026-11-01", TODAY, n => DRIFT(n + 83))], {
  goal: { weight: 80, startDate: "2026-08-10", startWeight: 86, rate: null, milestones: 6 }
});

// One weigh-in in each of a few months, so between them runs of one, two,
// three and five months without weigh-ins, one of them into a new year.
const GAPS_LOG = logOf(["2025-03-10", "2025-05-10", "2025-08-10", "2026-02-10", "2026-06-10", TODAY].map((date, index) => ({ date, weight: 84 - index })));

// The numbers in a text, with their signs: ["−0.4"] from "−0.4kg/wk".
const NUMBERS = /[−+]?\d+(?:\.\d+)?/g;
const numbersIn = text => text.match(NUMBERS) ?? [];

// The figures a weight shows: ["79.1"], or ["12", "6.4"] in stones.
const figures = (kg, unit) => weightParts(kg, unit).map(([number]) => number);
// A change or a weekly trend with its sign: "−0.4", in kg, or pounds for stones too.
const signed = (kg, unit) => (kg < 0 ? "−" : kg > 0 ? "+" : "") + formatAmount(kg, unit).split(" ")[0];

// What a weekly trend shows, in the table and the summary alike.
function rateShown(rate, unit) {
  if (!rate) return { kind: "none", numbers: [] };
  if (rate.state === "steady") return { kind: "steady", numbers: [] };
  return { kind: rate.state, numbers: [signed(rate.perWeek, unit)] };
}

// What the table lists for `log` on page `page` of the log (from 0), or on
// the overview when `page` is null: its row groups, each with its month
// heading and its rows, newest first (see showTable).
function tableRows(log, page, unit = log.units.weight) {
  const { entries } = normalizeState(log);
  const readings = calculateTrend(entries, TODAY).readings;
  const total = readings.length;
  const offset = page === null ? 0 : page * PAGE_SIZE;
  const rows = readings.slice(Math.max(0, total - offset - (page === null ? RECENT : PAGE_SIZE)), total - offset).reverse().map(point => ({
    date: point.date,
    weight: figures(point.weight, unit),
    average: figures(point.average, unit),
    rate: rateShown(calculateRate(entries, point.date, unit), unit),
    note: point.note
  }));
  const groups = page === null ? [{ month: null, rows }] : groupByMonth(rows);
  return groups.map(group => ({ heading: group.month && prettyDate(group.month + "-01", "month"), rows: group.rows }));
}

const pagesOf = log => Math.ceil(normalizeState(log).entries.length / PAGE_SIZE);

// The table as the page shows it, in the same shape as tableRows, with what
// each row's cells show and how its note reads.
function readTable(page) {
  return page.locator("#entry-table").evaluate((table, source) => {
    const numbersIn = text => text.match(new RegExp(source, "g")) ?? [];
    // A note's own text, without the words only screen readers hear.
    const ownText = cell => [...cell.childNodes].filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent).join("");
    return [...table.tBodies].map(body => {
      const headings = body.querySelectorAll("tr.month-row");
      const group = {
        heading: headings.length ? headings[0].textContent : null,
        headings: headings.length,
        headingFirst: body.rows[0]?.classList.contains("month-row") ?? false,
        rows: []
      };
      for (const row of body.rows) {
        if (row.classList.contains("month-row")) continue;
        if (row.classList.contains("note-row")) {
          const last = group.rows.at(-1);
          const cell = row.cells[0];
          last.noteRow = { date: row.dataset.edit, text: ownText(cell), elements: cell.querySelectorAll("*").length, colSpan: cell.colSpan };
          continue;
        }
        const [date, weight, average, rate] = row.cells;
        const time = date.querySelector("time");
        group.rows.push({
          date: time?.getAttribute("datetime") ?? null,
          edit: row.dataset.edit,
          hasNote: row.classList.contains("has-note"),
          weight: numbersIn(weight.textContent),
          average: numbersIn(average.textContent),
          rate: {
            numbers: numbersIn(rate.textContent),
            dash: Boolean(rate.querySelector(".dash")),
            unclear: Boolean(rate.querySelector(".unclear-mark")),
            missing: rate.querySelector(".dash") ? rate.querySelector(".sr-only")?.textContent ?? null : null
          },
          noteRow: null
        });
      }
      return group;
    });
  }, NUMBERS.source);
}

// The page's table lists exactly `expected` (from tableRows).
async function expectTable(page, expected) {
  await expect.poll(() => readTable(page).then(groups => groups.map(group => group.rows.map(row => row.date)))).toEqual(expected.map(group => group.rows.map(row => row.date)));
  const groups = await readTable(page);
  expect(groups.map(group => group.heading)).toEqual(expected.map(group => group.heading));
  for (const [index, group] of groups.entries()) {
    const want = expected[index];
    // A heading starts each group on the log, and the overview has none.
    expect(group.headings).toBe(want.heading ? 1 : 0);
    if (want.heading) expect(group.headingFirst).toBe(true);
    group.rows.forEach((row, at) => {
      const point = want.rows[at];
      const where = row.date;
      expect(row.edit, where).toBe(point.date);
      expect(row.weight, where).toEqual(point.weight);
      expect(row.average, where).toEqual(point.average);
      expect(row.rate.numbers, where).toEqual(point.rate.numbers);
      expect(row.rate.unclear, where).toBe(point.rate.kind === "unclear");
      expect(row.rate.dash, where).toBe(point.rate.kind === "none");
      if (point.rate.kind === "none") expect(row.rate.missing, where).toBe("Not enough weigh-ins");
      expect(row.hasNote, where).toBe(Boolean(point.note));
      if (point.note) expect(row.noteRow, where).toEqual({ date: point.date, text: point.note, elements: 1, colSpan: 5 });
      else expect(row.noteRow, where).toBe(null);
    });
  }
}

// What the monthly summary lists for `log`, newest first: each month with
// weigh-ins (or milestones) as its figures, and each run of months without as
// the names of its first and last months (see showMonths and gapText).
function monthItems(log, unit = log.units.weight) {
  const state = normalizeState(log);
  const { entries, goal } = state;
  const reports = monthlyReports(entries, TODAY, unit, goalsOf(state));
  const { days } = calculateTrend(entries, TODAY);
  const progress = goalProgress(goal, calculateTrend(entries, TODAY).current?.average, unit);
  const items = [];
  for (let index = 0; index < reports.length;) {
    const report = reports[index];
    if (report.count || report.milestones.length) {
      items.push({ month: { ...monthShown(report, unit, progress), spark: sparkShown(report.count ? sparklineView(days, { first: report.first, through: report.through, goals: goalsOf(state) }) : null) } });
      index++;
      continue;
    }
    const run = [];
    while (index < reports.length && !reports[index].count && !reports[index].milestones.length) run.push(reports[index++]);
    items.push({ gap: run.map(item => item.month) });
  }
  return items;
}

// A month's figures, as numbers, with the dates that show beside the averages.
function monthShown(report, unit, progress) {
  const shown = {
    heading: prettyDate(report.first, "month"),
    count: [String(report.count)],
    partial: report.partial,
    figures: null,
    note: report.milestones.length ? milestoneNumbers(indicesOf(report), progress, unit) : null
  };
  if (report.count) {
    const { start, end, change, rate, low } = report;
    const trend = rateShown(rate, unit);
    shown.figures = [
      { numbers: figures(start.average, unit), note: start.date === dateOf(dayOf(report.first) - 1) ? null : prettyDate(start.date), missing: null, unclear: false },
      { numbers: figures(end.average, unit), note: end.date === report.through ? null : prettyDate(end.date), missing: null, unclear: false },
      change === null ? { numbers: [], note: null, missing: "Not enough weigh-ins", unclear: false } : { numbers: [signed(change, unit)], note: null, missing: null, unclear: false },
      { numbers: trend.numbers, note: null, missing: trend.kind === "none" ? "Not enough weigh-ins" : null, unclear: trend.kind === "unclear" },
      { numbers: figures(low.weight, unit), note: prettyDate(low.date), missing: null, unclear: false }
    ];
  }
  return shown;
}

// A month's small chart as the page draws it from `view` (see sparklineView
// in chart.mjs), or null for none.
function sparkShown(view) {
  if (!view) return null;
  return {
    hidden: "true",
    focusable: "false",
    viewBox: view.viewBox,
    pieces: view.pieces.map(piece => [piece.thin, piece.d]),
    points: view.points.map(point => [point.thin, point.cx, point.cy]),
    end: [view.end.cx, view.end.cy],
    goals: view.goals.map(goal => [goal.x1, goal.x2, goal.y, goal.y]),
    ranges: view.ranges.map(range => [range.x, range.y, range.width, range.height])
  };
}

// The numbers in a month's note on the milestones its average first reached:
// the first and last of them and how many there are, then the goal's weight
// if it was reached that month (see milestoneNote).
function milestoneNumbers(indices, progress, unit) {
  const count = progress.milestones.length;
  const goal = indices.at(-1) === count;
  const steps = goal ? indices.slice(0, -1) : indices;
  return [
    ...steps.length ? [String(steps[0]), ...steps.length > 1 ? [String(steps.at(-1))] : [], String(count)] : [],
    ...goal ? figures(progress.goal, unit) : []
  ];
}

// The monthly summary as the page shows it, in the same shape as monthItems.
function readMonths(page) {
  return page.locator("#month-list").evaluate((list, source) => {
    const numbersIn = text => text.match(new RegExp(source, "g")) ?? [];
    const numbers = (node, names) => names.map(name => Number(node.getAttribute(name)));
    const spark = chart => chart && {
      hidden: chart.getAttribute("aria-hidden"),
      focusable: chart.getAttribute("focusable"),
      viewBox: chart.getAttribute("viewBox"),
      pieces: [...chart.querySelectorAll("path.spark-avg")].map(path => [path.classList.contains("is-thin"), path.getAttribute("d")]),
      points: [...chart.querySelectorAll("circle.spark-single")].map(dot => [dot.classList.contains("is-thin"), ...numbers(dot, ["cx", "cy"])]),
      end: numbers(chart.querySelector("circle.spark-end"), ["cx", "cy"]),
      goals: [...chart.querySelectorAll("line.spark-goal")].map(line => numbers(line, ["x1", "x2", "y1", "y2"])),
      ranges: [...chart.querySelectorAll("rect.spark-goal-range")].map(rect => numbers(rect, ["x", "y", "width", "height"]))
    };
    return [...list.children].map(item => {
      if (item.classList.contains("month-gap")) return { gapText: item.textContent };
      const detail = item.querySelector(".month-detail").textContent;
      const note = item.querySelector(".month-note");
      const figures = item.querySelector(".month-figures");
      return {
        className: item.className,
        heading: item.querySelector("h3").textContent,
        count: numbersIn(detail),
        // A partial month says so before its count.
        partial: !/^\d/.test(detail),
        figures: figures && [...figures.querySelectorAll(".fact")].map(fact => {
          const value = fact.querySelector(".fact-value");
          const empty = value.querySelector('[aria-hidden="true"]')?.textContent === "—";
          return {
            numbers: numbersIn(value.textContent),
            note: fact.querySelector(".fact-note")?.textContent ?? null,
            missing: empty ? value.querySelector(".sr-only").textContent : null,
            unclear: Boolean(value.querySelector(".unclear-mark"))
          };
        }),
        note: note && numbersIn(note.textContent),
        notes: item.querySelectorAll(".month-note").length,
        // The small chart sits in the head, under the dates, and is the card's only one.
        charts: item.querySelectorAll("svg").length,
        spark: spark(item.querySelector(".month-head > svg.month-spark"))
      };
    });
  }, NUMBERS.source);
}

// The page's monthly summary lists exactly `expected` (from monthItems).
async function expectMonths(page, expected) {
  await expect(page.locator("#month-list")).toBeVisible();
  const shape = items => items.map(item => item.gap || item.gapText ? "gap" : "month");
  await expect.poll(() => readMonths(page).then(shape)).toEqual(shape(expected));
  const items = await readMonths(page);
  for (const [index, item] of items.entries()) {
    const want = expected[index];
    if (want.gap) {
      // The run's newest month and its oldest, which names its year only when the run crosses into a new one.
      const [newest, oldest] = [want.gap[0], want.gap.at(-1)];
      expect(item.gapText).toContain(prettyDate(newest + "-01", "month"));
      expect(item.gapText).toContain(prettyDate(oldest + "-01", newest.slice(0, 4) === oldest.slice(0, 4) ? "monthName" : "month"));
      continue;
    }
    const month = want.month;
    expect(item.className).toBe("month");
    expect(item.heading).toBe(month.heading);
    expect(item.count, month.heading).toEqual(month.count);
    expect(item.partial, month.heading).toBe(month.partial);
    expect(item.figures, month.heading).toEqual(month.figures);
    expect(item.note, month.heading).toEqual(month.note);
    expect(item.notes, month.heading).toBe(month.note ? 1 : 0);
    expect(item.spark, month.heading).toEqual(month.spark);
    expect(item.charts, month.heading).toBe(month.spark ? 1 : 0);
  }
}

async function chooseUnit(page, unit) {
  await page.goto("/#settings");
  await expect(page.locator("#settings-view")).toBeVisible();
  const button = page.locator(`#settings-weight-units [data-unit="${unit}"]`);
  await button.click();
  await expect(button).toHaveAttribute("aria-pressed", "true");
}

// Every test ends with no CSP violations, console errors or page errors.
test.afterEach(async ({ page, problems }) => {
  expect(await violations(page)).toEqual([]);
  expect(problems.reports).toEqual([]);
  expect(problems.errors).toEqual([]);
  expect(problems.consoleErrors).toEqual([]);
});

test.describe("the weight log table", () => {
  test("pages through every weigh-in newest first, with each month's heading again on the page it carries over to", async ({ page, store }) => {
    const pages = pagesOf(TABLE_LOG);
    expect(pages).toBe(4);
    // The pages split November, then October, so their headings carry over.
    const all = Array.from({ length: pages }, (_, index) => tableRows(TABLE_LOG, index));
    expect(all[1][0].heading).toBe(all[0].at(-1).heading);
    expect(all[3][0].heading).toBe(all[2].at(-1).heading);
    store.seed(USER_ID, TABLE_LOG);
    await page.goto("/#weight-log");
    await expect(page.locator("#entries")).toBeVisible();
    await expect(page.locator("#pagination")).toBeVisible();
    await expect(page.locator("#view-log")).toBeHidden();
    const prev = page.locator("#prev-page");
    const next = page.locator("#next-page");

    for (let index = 0; index < pages; index++) {
      if (index) await next.click();
      await expect(page.locator("#page-count")).toHaveText(new RegExp("^\\D*" + (index + 1) + "\\D+" + pages + "\\D*$"));
      await expectTable(page, all[index]);
      if (index === 0) await expect(prev).toBeDisabled();
      else await expect(prev).toBeEnabled();
      if (index === pages - 1) await expect(next).toBeDisabled();
      else await expect(next).toBeEnabled();
    }
    // Newer goes back a page.
    await prev.click();
    await expect(page.locator("#page-count")).toHaveText(new RegExp("^\\D*" + (pages - 1) + "\\D+" + pages + "\\D*$"));
    await expectTable(page, all[pages - 2]);
  });

  test("shows the note on ~ only while a trend on the page isn't clear yet", async ({ page, store }) => {
    const unclearOn = Array.from({ length: pagesOf(TABLE_LOG) }, (_, index) =>
      tableRows(TABLE_LOG, index).some(group => group.rows.some(row => row.rate.kind === "unclear")));
    // Every kind of trend shows somewhere, and the pages differ.
    const kinds = new Set(unclearOn.flatMap((_, index) => tableRows(TABLE_LOG, index).flatMap(group => group.rows.map(row => row.rate.kind))));
    expect([...kinds].sort()).toEqual(["moving", "none", "steady", "unclear"]);
    expect(unclearOn).toEqual([true, true, false, false]);
    store.seed(USER_ID, TABLE_LOG);
    await page.goto("/#weight-log");
    await expect(page.locator("#entries")).toBeVisible();
    for (const [index, unclear] of unclearOn.entries()) {
      if (index) await page.locator("#next-page").click();
      await expectTable(page, tableRows(TABLE_LOG, index));
      if (unclear) await expect(page.locator("#trend-note")).toBeVisible();
      else await expect(page.locator("#trend-note")).toBeHidden();
    }
  });

  test("puts a note on its own row under its weigh-in, as text", async ({ page, store }) => {
    store.seed(USER_ID, TABLE_LOG);
    await page.goto("/#weight-log");
    await expect(page.locator("#entries")).toBeVisible();
    const notes = page.locator("#entry-table tr.note-row");
    await expect(notes).toHaveCount(2);
    await expect(page.locator(`#entry-table tr.has-note[data-edit="${dateBefore(1)}"] + tr.note-row[data-edit="${dateBefore(1)}"]`)).toHaveCount(1);
    await expect(page.locator(`#entry-table tr.has-note[data-edit="${dateBefore(3)}"] + tr.note-row[data-edit="${dateBefore(3)}"]`)).toHaveCount(1);
    // The HTML in the note shows as typed and makes no elements.
    const html = page.locator(`#entry-table tr.note-row[data-edit="${dateBefore(1)}"] td`);
    await expect(html).toContainText(HTML_NOTE);
    await expect(html.locator("b, img")).toHaveCount(0);
    await expect(html.locator("*")).toHaveCount(1);
    // The note on the next page shows there.
    await page.locator("#next-page").click();
    await expect(notes).toHaveCount(1);
    await expect(page.locator(`#entry-table tr.has-note[data-edit="${dateBefore(20)}"] + tr.note-row`)).toHaveCount(1);
  });

  test("the overview's recent entries are the newest five, with no month headings or pages", async ({ page, store }) => {
    store.seed(USER_ID, TABLE_LOG);
    await page.goto("/");
    await expect(page.locator("#hero")).toBeVisible();
    await expect(page.locator("#entries")).toBeVisible();
    await expect(page.locator("#view-log")).toBeVisible();
    await expectTable(page, tableRows(TABLE_LOG, null));
    expect(tableRows(TABLE_LOG, null)[0].rows).toHaveLength(RECENT);
    await expect(page.locator("#entry-table tr.month-row")).toHaveCount(0);
    await expect(page.locator("#pagination")).toBeHidden();
    await expect(page.locator("#table-empty")).toBeHidden();
  });

  test("an empty log shows its empty line and no rows, pages or link to the log", async ({ page, store }) => {
    store.seed(USER_ID, logOf([]));
    await page.goto("/#weight-log");
    await expect(page.locator("#entries")).toBeVisible();
    await expect(page.locator("#table-empty")).toBeVisible();
    await expect(page.locator("#entry-table tbody tr")).toHaveCount(0);
    await expect(page.locator("#view-log")).toBeHidden();
    await expect(page.locator("#pagination")).toBeHidden();
    await expect(page.locator("#trend-note")).toBeHidden();
    // The overview leaves its recent entries out altogether, and the link to
    // the log is hidden of itself too, so it stays hidden if they ever show.
    await page.goto("/#overview");
    await expect(page.locator("#overview-view")).toBeVisible();
    await expect(page.locator("#entries")).toBeHidden();
    await expect(page.locator("#view-log")).toHaveJSProperty("hidden", true);
    await expect(page.locator("#entry-table tbody tr")).toHaveCount(0);
  });
});

test.describe("the monthly summary", () => {
  test("lists the months newest first, with their figures and the dates their averages are as of", async ({ page, store }) => {
    const items = monthItems(MONTHS_LOG);
    const months = items.map(item => item.month);
    expect(months.every(Boolean)).toBe(true);
    expect(months.map(month => month.partial)).toEqual([true, false, false, false, false]);
    // August starts partway through, so its start is from its first weigh-in;
    // October's last weigh-in is on the 25th, so its end is from then, and
    // November starts from it. September's are the days they stand for.
    const notes = months.map(month => [month.figures[0].note, month.figures[1].note]);
    expect(notes.map(([start, end]) => [Boolean(start), Boolean(end)])).toEqual([[false, false], [true, false], [false, true], [false, false], [true, false]]);
    store.seed(USER_ID, MONTHS_LOG);
    await page.goto("/#monthly-summary");
    await expect(page.locator("#months")).toBeVisible();
    await expect(page.locator("#months-note")).toBeVisible();
    await expect(page.locator("#months-empty")).toBeHidden();
    await expectMonths(page, items);
  });

  test("notes the milestones each month's average first reached, and the goal", async ({ page, store }) => {
    const { goal } = normalizeState(MONTHS_LOG);
    const count = String(goal.milestones);
    const notes = monthItems(MONTHS_LOG).map(item => item.month.note);
    // One milestone in August, one in September, two in October, and the last
    // one before the goal and the goal itself in November.
    expect(notes).toEqual([null, ["5", count, ...figures(goal.weight, "kg")], ["3", "4", count], ["2", count], ["1", count]]);
    store.seed(USER_ID, MONTHS_LOG);
    await page.goto("/#monthly-summary");
    await expect(page.locator("#months")).toBeVisible();
    await expectMonths(page, monthItems(MONTHS_LOG));
    await expect(page.locator("#month-list .month-note")).toHaveCount(4);
  });

  test("shows trends that aren't clear yet, and months too short for a trend", async ({ page, store }) => {
    const months = monthItems(TABLE_LOG).map(item => item.month);
    // October has 12 weigh-ins over 12 days: too few days for a trend.
    expect(months.map(month => month.figures[3])).toEqual([
      expect.objectContaining({ unclear: false, missing: null }),
      expect.objectContaining({ unclear: true }),
      expect.objectContaining({ numbers: [], missing: "Not enough weigh-ins" })
    ]);
    store.seed(USER_ID, TABLE_LOG);
    await page.goto("/#monthly-summary");
    await expect(page.locator("#months")).toBeVisible();
    await expectMonths(page, monthItems(TABLE_LOG));
  });

  test("a month with one weigh-in has no change or trend, and runs of months without weigh-ins share a line", async ({ page, store }) => {
    const items = monthItems(GAPS_LOG);
    // Gaps of one month, two, five across a new year, three, and five.
    expect(items.filter(item => item.gap).map(item => item.gap.length)).toEqual([5, 3, 5, 2, 1]);
    expect(items.find(item => item.gap?.length === 5 && item.gap[0].slice(0, 4) !== item.gap.at(-1).slice(0, 4))).toBeTruthy();
    for (const { month } of items.filter(item => item.month)) {
      expect(month.count).toEqual(["1"]);
      expect(month.figures[2].missing).toBe("Not enough weigh-ins");
      expect(month.figures[3].missing).toBe("Not enough weigh-ins");
    }
    store.seed(USER_ID, GAPS_LOG);
    await page.goto("/#monthly-summary");
    await expect(page.locator("#months")).toBeVisible();
    await expectMonths(page, items);
    await expect(page.locator("#month-list li.month-gap")).toHaveCount(5);
    await expect(page.locator("#month-list li.month")).toHaveCount(6);
  });

  test("each month with two days to draw has a small chart of its average, and the goal's line from its start when it's near", async ({ page, store }) => {
    const months = monthItems(MONTHS_LOG).map(item => item.month);
    // Every month has a line, ending in a dot. The goal (80 kg from August
    // 10) is near enough to draw only in the last months, as the average nears it.
    expect(months.map(month => Boolean(month.spark))).toEqual([true, true, true, true, true]);
    expect(months.map(month => month.spark.goals.length)).toEqual([1, 1, 1, 0, 0]);
    // August's line is dashed until its average rests on 4 weigh-ins.
    expect(months[4].spark.pieces.map(([thin]) => thin)).toEqual([true, false]);
    // October's ends on its last weigh-in, the 25th, short of its last day,
    // so the days after it aren't drawn. September's runs to its last day.
    expect(months[2].spark.end[0]).toBeLessThan(months[3].spark.end[0]);
    expect(months[2].spark.pieces.some(([thin]) => thin)).toBe(false);
    store.seed(USER_ID, MONTHS_LOG);
    await page.goto("/#monthly-summary");
    await expect(page.locator("#months")).toBeVisible();
    await expectMonths(page, monthItems(MONTHS_LOG));
    await expect(page.locator("#month-list svg.month-spark")).toHaveCount(5);
    await expect(page.locator('#month-list svg.month-spark:not([aria-hidden="true"])')).toHaveCount(0);
    await expect(page.locator("#months-note")).toContainText("small chart");
  });

  test("a goal set partway through a month draws from that day, with its band, and not in the months before", async ({ page, store }) => {
    const log = { ...MONTHS_LOG, goal: { weight: 80.5, startDate: "2026-11-18", startWeight: 82, rate: null, milestones: 4, stay: "around", stayRange: 0.5 } };
    const months = monthItems(log).map(item => item.month);
    // December and November have the line and band, and November's starts on the 18th.
    expect(months.map(month => [month.spark.goals.length, month.spark.ranges.length])).toEqual([[1, 1], [1, 1], [0, 0], [0, 0], [0, 0]]);
    expect(months[1].spark.goals[0][0]).toBeGreaterThan(months[0].spark.goals[0][0]);
    store.seed(USER_ID, log);
    await page.goto("/#monthly-summary");
    await expect(page.locator("#months")).toBeVisible();
    await expectMonths(page, monthItems(log));
    await expect(page.locator("#month-list .spark-goal-range")).toHaveCount(2);
    // A goal to stay at it has its line and no band.
    const at = { ...log, goal: { ...log.goal, stay: "at" } };
    store.seed(USER_ID, at);
    await page.reload();
    await expect(page.locator("#months")).toBeVisible();
    await expectMonths(page, monthItems(at));
    await expect(page.locator("#month-list .spark-goal")).toHaveCount(2);
    await expect(page.locator("#month-list .spark-goal-range")).toHaveCount(0);
  });

  test("past goals draw over their own dates: one line in a month inside a past goal, and two in the month it handed over", async ({ page, store }) => {
    // 81.5 kg to stay around from August 10 through November 15, then 80 kg
    // to stay around from November 15. August is too far above both.
    const log = {
      ...MONTHS_LOG,
      goal: { weight: 80, startDate: "2026-11-15", startWeight: 82, rate: null, milestones: 4, stay: "around", stayRange: 0.5 },
      pastGoals: [{ id: "goal-first", weight: 81.5, startDate: "2026-08-10", startWeight: 86, rate: null, milestones: 6, stay: "around", stayRange: 0.5, endDate: "2026-11-15" }]
    };
    const sparks = monthItems(log).map(item => item.month.spark);
    // December, November, October, September and August.
    expect(sparks.map(spark => [spark.goals.length, spark.ranges.length])).toEqual([[1, 1], [2, 2], [1, 1], [1, 1], [0, 0]]);
    // November's two lines meet on the 15th, each at its own height.
    const [past, now] = sparks[1].goals;
    expect(past[0]).toBe(3);
    expect(past[1]).toBe(now[0]);
    expect(now[1]).toBe(175);
    expect(past[2]).not.toBe(now[2]);
    // October is the past goal's alone, across the whole month.
    expect(sparks[2].goals[0].slice(0, 2)).toEqual([3, 175]);
    store.seed(USER_ID, log);
    await page.goto("/#monthly-summary");
    await expect(page.locator("#months")).toBeVisible();
    await expect(page.locator("#month-list svg.month-spark")).toHaveCount(5);
    expect((await readMonths(page)).map(item => item.spark)).toEqual(sparks);
    const cards = page.locator("#month-list li.month");
    await expect(cards.nth(1).locator(".spark-goal")).toHaveCount(2);
    await expect(cards.nth(2).locator(".spark-goal")).toHaveCount(1);
    await expect(cards.nth(4).locator(".spark-goal")).toHaveCount(0);
    await expect(page.locator("#month-list .spark-goal")).toHaveCount(5);
    await expect(page.locator("#month-list .spark-goal-range")).toHaveCount(5);
    // Bands sit under the lines, and the lines under the average.
    const order = await cards.nth(1).locator("svg.month-spark").evaluate(chart => [...chart.children].map(child => child.getAttribute("class")));
    expect(order.slice(0, 4)).toEqual(["spark-goal-range", "spark-goal-range", "spark-goal", "spark-goal"]);
    expect(order.slice(4).every(name => /^spark-(avg|single|end)/.test(name))).toBe(true);
  });

  // The yearly summary has its own small charts (see yearly.spec.mjs).
  test("the weekly summary has no small charts", async ({ page, store }) => {
    store.seed(USER_ID, MONTHS_LOG);
    await page.goto("/#weekly-summary");
    await expect(page.locator("#week-list li.month").first()).toBeVisible();
    await expect(page.locator("#week-list svg")).toHaveCount(0);
  });

  test("an empty log shows its empty line, and no months or note", async ({ page, store }) => {
    store.seed(USER_ID, logOf([]));
    await page.goto("/#monthly-summary");
    await expect(page.locator("#months")).toBeVisible();
    await expect(page.locator("#months-empty")).toBeVisible();
    await expect(page.locator("#month-list")).toBeHidden();
    await expect(page.locator("#months-note")).toBeHidden();
  });
});

test("changing the weight unit redraws the table and the monthly summary in it", async ({ page, store }) => {
  // In pounds, the milestones fall in different months than in kg.
  expect(monthItems(MONTHS_LOG, "lb").map(item => item.month.note)).not.toEqual(monthItems(MONTHS_LOG, "kg").map(item => item.month.note));
  store.seed(USER_ID, MONTHS_LOG);
  await page.goto("/#weight-log");
  await expectTable(page, tableRows(MONTHS_LOG, 0, "kg"));
  for (const unit of ["lb", "st"]) {
    await chooseUnit(page, unit);
    await page.goto("/#weight-log");
    await expect(page.locator("#entries")).toBeVisible();
    await expectTable(page, tableRows(MONTHS_LOG, 0, unit));
    await page.locator("#next-page").click();
    await expectTable(page, tableRows(MONTHS_LOG, 1, unit));
    await page.goto("/#monthly-summary");
    await expect(page.locator("#months")).toBeVisible();
    await expectMonths(page, monthItems(MONTHS_LOG, unit));
    // The small charts keep their shape in every unit.
    expect(monthItems(MONTHS_LOG, unit).map(item => item.month.spark)).toEqual(monthItems(MONTHS_LOG, "kg").map(item => item.month.spark));
  }
});

import AxeBuilder from "@axe-core/playwright";
import { writeFile } from "node:fs/promises";
import { dateOf, dayOf, normalizeState } from "../../dist/model.mjs";
import { printChartView, printView } from "../../dist/print.mjs";
import { syntheticLog } from "./synthetic-log.mjs";
import { TODAY, USER_ID, expect, seededLog, test, violations } from "./fixtures.mjs";

// The printed summary (#print-summary): Print summary on Your data and on the
// monthly summary, and the browser's own Print through beforeprint, fill it
// and print it, with window.print stubbed. Print media shows it alone, dark
// on white in both themes, within an A4 and a US Letter page, and the screen
// never shows it. Every expected line is worked out here in Node with
// print.mjs's printView, which print.test.mjs checks against the overview's
// and the monthly summary's own figures, and the chart with printChartView.

const THEME_KEY = "baseline.theme.v1"; // As theme.js keeps the choice.
// The width a page leaves for the summary between the margins of @page in
// styles.css (16 mm each side), at 96 px an inch.
const MM = 96 / 25.4;
const PAGES = { A4: 210, Letter: 215.9 };
const printWidth = format => Math.floor((PAGES[format] - 32) * MM);

// Counts the calls to window.print, which would otherwise open a dialog.
async function stubPrint(page, theme = "light") {
  await page.addInitScript(([key, value]) => {
    window.__printCalls = 0;
    window.print = () => { window.__printCalls++; };
    try { localStorage.setItem(key, value); } catch { /* The theme check then fails. */ }
  }, [THEME_KEY, theme]);
}
const printCalls = page => page.evaluate(() => window.__printCalls);

// The lines the summary should say for `log` today.
function expectedLines(log) {
  const view = printView(normalizeState(log), TODAY);
  const figures = items => items.flatMap(({ label, value, note }) => [label, value === null ? "—" : value?.unclear ? "~" + value.text : value, note].filter(Boolean));
  return [
    view.heading, view.range, view.asOf + " · " + view.printed,
    view.average.title, view.average.value, view.average.detail, (view.trend.lead ?? "") + view.trend.rest,
    ...figures(view.changes), ...figures(view.highLow), ...figures(view.body),
    ...view.goal ? [...figures(view.goal.figures), view.goal.progress.prefix + view.goal.progress.lead + view.goal.progress.rest] : [],
    ...view.goal?.forecast ? [view.goal.forecast.basis, view.goal.forecast.text ?? view.goal.forecast.before + view.goal.forecast.strong + view.goal.forecast.after] : [],
    ...view.months.flatMap(month => [month.title, month.detail, ...figures(month.figures), month.note].filter(Boolean))
  ];
}

async function expectSummary(page, log) {
  const text = (await page.locator("#print-summary").textContent()).replace(/\s+/g, " ");
  for (const line of expectedLines(log)) expect(text, "the summary says " + JSON.stringify(line)).toContain(line.replace(/\s+/g, " "));
  // No email, user id or note, and no weigh-in's row.
  expect(text).not.toContain("smoke@example.test");
  expect(text).not.toContain(USER_ID);
  expect(await page.locator("#print-summary table, #print-summary input, #print-summary button").count()).toBe(0);
}

// The chart of the 10-day average, as printChartView in print.mjs draws it
// for `log` today: its fixed viewBox, an accessible name, a path for each
// piece of the line, dashed where it's thin, and no weigh-in dots.
async function expectChart(page, log) {
  const view = printChartView(normalizeState(log), TODAY);
  const chart = page.locator("#print-summary svg.print-chart");
  await expect(chart).toBeVisible();
  await expect(chart).toHaveAttribute("viewBox", "0 0 680 110");
  await expect(chart).toHaveAttribute("role", "img");
  await expect(chart).toHaveAccessibleName(view.label);
  await expect(page.locator("#print-summary .print-block h2").nth(1)).toHaveText(view.title);
  await expect(chart.locator("path.print-avg")).toHaveCount(view.pieces.length);
  await expect(chart.locator("path.print-avg.is-thin")).toHaveCount(view.pieces.filter(piece => piece.thin).length);
  await expect(chart.locator("circle.dot, .stem, .note-mark, .weekend, .band, .forecast")).toHaveCount(0);
  await expect(chart.locator(".print-goal")).toHaveCount(view.goal ? 1 : 0);
  // A goal to stay around has its band, first, under everything else.
  await expect(chart.locator("rect.print-goal-range")).toHaveCount(view.range ? 1 : 0);
  if (view.range) {
    for (const name of ["x", "y", "width", "height"]) await expect(chart.locator("rect.print-goal-range")).toHaveAttribute(name, String(view.range[name]));
    expect(await chart.evaluate(svg => svg.firstElementChild.getAttribute("class"))).toBe("print-goal-range");
  }
  if (view.goal) await expect(chart.locator(".print-goal-label")).toHaveText(view.goal.label.text);
  // Past goals are lines over their own days, under the goal's line.
  await expect(chart.locator("line.print-goal-past")).toHaveCount(view.pastGoals.length);
  for (const [i, line] of view.pastGoals.entries()) {
    for (const [name, value] of [["x1", line.x1], ["x2", line.x2], ["y1", line.y], ["y2", line.y]]) await expect(chart.locator("line.print-goal-past").nth(i)).toHaveAttribute(name, String(value));
  }
  if (view.goal) {
    for (const [name, value] of [["x1", view.goal.x1], ["x2", view.goal.x2]]) await expect(chart.locator("line.print-goal")).toHaveAttribute(name, String(value));
  }
  await expect(chart.locator(".print-end-label")).toHaveText(view.end.label.text);
  const dashes = await chart.evaluate(svg => [...svg.querySelectorAll("path.print-avg")].map(path => getComputedStyle(path).strokeDasharray));
  expect(dashes).toEqual(view.pieces.map(piece => piece.thin ? "3px, 3px" : "none"));
  await expect(page.locator("#print-summary .print-chart-block > .print-note").first()).toHaveText(view.caption);
  if (view.note) await expect(page.locator("#print-summary .print-chart-key")).toHaveText(view.note);
  else await expect(page.locator("#print-summary .print-chart-key")).toHaveCount(0);
}

// No CSP violation, error or console error since the page loaded.
async function expectClean(page, problems) {
  expect(await violations(page)).toEqual([]);
  expect(problems.reports).toEqual([]);
  expect(problems.errors).toEqual([]);
  expect(problems.consoleErrors).toEqual([]);
}

const LOG = syntheticLog();
// The same log with a goal to stay within 1 kg of, so its chart has a band.
const AROUND = { ...LOG, goal: { ...LOG.goal, stay: "around", stayRange: 1 } };
// The fullest summary: the made-up log with seven more months before it, so
// six months show, most of them with a milestone, in stones, the widest unit.
// A break of two weeks in October dashes part of the chart's line, so the
// chart says why.
function fullLog() {
  const log = syntheticLog();
  const first = log.entries[0];
  const earlier = [];
  for (let i = 300; i > 90; i--) earlier.push({ date: dateOf(dayOf(TODAY) - i), weight: Math.round((first.weight + (i - 90) * 0.05 + (i % 4) * 0.2) * 10) / 10 });
  const breakFrom = dateOf(dayOf(TODAY) - 60);
  const breakTo = dateOf(dayOf(TODAY) - 46);
  const entries = [...earlier, ...log.entries.filter(entry => entry.date < breakFrom || entry.date > breakTo)];
  return { ...log, units: { weight: "st", height: "ft" }, entries, goal: { ...log.goal, startDate: entries[0].date, startWeight: entries[0].weight, milestones: 10, stay: "around", stayRange: 2 } };
}

for (const [name, hash, view, button] of [["Your data", "#your-data", "#data-view", "#print-data"], ["the monthly summary", "#monthly-summary", "#months", "#print-months"]]) {
  test(`Print summary on ${name} fills the summary and prints once, in kg, lb and st`, async ({ page, store, problems }) => {
    await stubPrint(page);
    for (const unit of ["kg", "lb", "st"]) {
      const log = { ...LOG, units: { weight: unit, height: "cm" } };
      store.seed(USER_ID, log);
      await page.goto("/" + hash);
      await page.reload();
      await expect(page.locator(view)).toBeVisible();
      await expect(page.locator(button)).toBeEnabled();
      await expect(page.locator(button + "-reason")).toBeHidden();
      await expect(page.locator("#print-summary")).toBeEmpty();
      await page.locator(button).click();
      expect(await printCalls(page)).toBe(1);
      expect(await page.evaluate(() => document.documentElement.dataset.print)).toBe("summary");
      await expectSummary(page, log);
      await page.emulateMedia({ media: "print" });
      await expectChart(page, log);
      await expect(page.locator("#print-summary .print-chart text").first()).toHaveText(unit === "st" ? /^\d+ st/ : /^\d+(\.\d+)?$/);
      await expect(page.locator("#print-summary .print-chart-block > .print-note").first()).toContainText(unit === "st" ? "10-day average, " : "10-day average in " + unit + ", ");
      await page.emulateMedia({ media: "screen" });
      // On screen, it never shows.
      await expect(page.locator("#print-summary")).toBeHidden();
      await expect(page.locator(view)).toBeVisible();
    }
    await expectClean(page, problems);
  });
}

for (const theme of ["light", "dark"]) {
  test(`the browser's own Print fills the summary, which print media shows alone, dark on white in the ${theme} theme`, async ({ page, store, problems }) => {
    await stubPrint(page, theme);
    store.seed(USER_ID, AROUND);
    await page.goto("/#overview");
    await expect(page.locator("#overview-view")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe(theme);
    await page.evaluate(() => window.dispatchEvent(new Event("beforeprint")));
    expect(await printCalls(page)).toBe(0);
    await expectSummary(page, AROUND);

    await page.emulateMedia({ media: "print" });
    await expect(page.locator("#print-summary")).toBeVisible();
    for (const hidden of [".masthead", "#main", "#log-bar", "#toast", ".skip-link"]) await expect(page.locator(hidden).first()).toBeHidden();
    const colors = await page.evaluate(() => {
      const style = element => getComputedStyle(element);
      return {
        text: style(document.getElementById("print-summary")).color,
        body: style(document.body).backgroundColor,
        html: style(document.documentElement).backgroundColor,
        hero: style(document.querySelector("#print-summary .print-hero")).color
      };
    });
    expect(colors).toEqual({ text: "rgb(27, 27, 24)", body: "rgb(255, 255, 255)", html: "rgb(255, 255, 255)", hero: "rgb(27, 27, 24)" });
    await expectChart(page, AROUND);
    await expect(page.locator("#print-summary rect.print-goal-range")).toHaveCount(1);
    // The chart is ink on white too, not the screen chart's theme colors.
    const ink = await page.evaluate(() => {
      const style = selector => getComputedStyle(document.querySelector("#print-summary " + selector));
      return { line: style(".print-avg").stroke, end: style(".print-end").fill, value: style(".print-end-label").fill, goal: style(".print-goal").stroke, range: style(".print-goal-range").fill, label: style(".print-chart text").fill };
    });
    expect(ink).toEqual({ line: "rgb(27, 27, 24)", end: "rgb(27, 27, 24)", value: "rgb(27, 27, 24)", goal: "rgb(88, 88, 84)", range: "rgb(240, 240, 234)", label: "rgb(88, 88, 84)" });
    // axe finds nothing in the summary as it prints.
    const scan = await new AxeBuilder({ page }).include("#print-summary").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
    expect(scan.violations.map(violation => violation.id + ": " + violation.nodes.map(node => node.target.join(" ")).join(", "))).toEqual([]);
    await page.emulateMedia({ media: "screen" });
    await expect(page.locator("#print-summary")).toBeHidden();
    await expect(page.locator("#overview-view")).toBeVisible();
    await expectClean(page, problems);
  });
}

for (const theme of ["light", "dark"]) test(`the summary, with its chart, fits an A4 and a US Letter page without overflowing sideways, on one page, in the ${theme} theme`, async ({ page, store, problems }, testInfo) => {
  await stubPrint(page, theme);
  const log = fullLog();
  const view = printView(normalizeState(log), TODAY);
  expect(view.months).toHaveLength(6);
  expect(view.months.filter(month => month.note).length).toBeGreaterThan(3);
  expect(view.goal.forecast).not.toBeNull();
  expect(printChartView(normalizeState(log), TODAY).note).not.toBe("");
  expect(printChartView(normalizeState(log), TODAY).range).not.toBeNull();
  store.seed(USER_ID, log);
  await page.goto("/#your-data");
  await page.locator("#print-data").click();
  await page.emulateMedia({ media: "print" });
  await expectChart(page, log);
  for (const format of Object.keys(PAGES)) {
    await page.setViewportSize({ width: printWidth(format), height: 1000 });
    const overflow = await page.evaluate(() => {
      const section = document.getElementById("print-summary");
      const right = section.getBoundingClientRect().right;
      return {
        page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        section: section.scrollWidth - section.clientWidth,
        wider: [...section.querySelectorAll("*")].filter(element => element.getBoundingClientRect().right > right + 0.5).map(element => element.className || element.tagName)
      };
    });
    expect(overflow, format).toEqual({ page: 0, section: 0, wider: [] });
    const pdf = await page.pdf({ format });
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    expect(pdf.toString("latin1").match(/\/Type\s*\/Page\b/g), format + " is one page").toHaveLength(1);
    await testInfo.attach("summary-" + format + "-" + theme + ".pdf", { body: pdf, contentType: "application/pdf" });
    // To look at the layout: PRINT_SUMMARY_DIR=<folder> npm run test:browser -- print.spec.mjs
    if (process.env.PRINT_SUMMARY_DIR) {
      const file = process.env.PRINT_SUMMARY_DIR + "/summary-" + format + "-" + theme + "-" + testInfo.project.name;
      await writeFile(file + ".pdf", pdf);
      await page.screenshot({ path: file + ".png", fullPage: true });
    }
  }
  await expectClean(page, problems);
});

test("the chart is drawn the same from a phone-width and a desktop-width page", async ({ page, store, problems }) => {
  await stubPrint(page);
  store.seed(USER_ID, LOG);
  const drawings = [];
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/#your-data");
    await page.locator("#print-data").click();
    drawings.push(await page.locator("#print-summary svg.print-chart").evaluate(svg => svg.outerHTML));
  }
  expect(drawings[0]).toContain('viewBox="0 0 680 110"');
  expect(drawings[1]).toBe(drawings[0]);
  // Printed, it spans the page's width at the viewBox's shape.
  await page.emulateMedia({ media: "print" });
  const box = await page.locator("#print-summary svg.print-chart").boundingBox();
  expect(Math.abs(box.height - box.width * 110 / 680)).toBeLessThan(1.5);
  await expectClean(page, problems);
});

test("a log with one weigh-in prints without a chart", async ({ page, store, problems }) => {
  await stubPrint(page);
  const log = seededLog(1);
  store.seed(USER_ID, log);
  await page.goto("/#your-data");
  await page.locator("#print-data").click();
  expect(await printCalls(page)).toBe(1);
  await expectSummary(page, log);
  await expect(page.locator("#print-summary svg")).toHaveCount(0);
  await expectClean(page, problems);
});

test("a lapsed log's summary is dated to its last weigh-in, with the overview's wording", async ({ page, store, problems }) => {
  await stubPrint(page);
  const log = seededLog(30);
  const last = dateOf(dayOf(TODAY) - 20);
  log.entries = log.entries.filter(entry => entry.date <= last);
  store.seed(USER_ID, log);
  await page.goto("/#monthly-summary");
  await page.locator("#print-months").click();
  expect(await printCalls(page)).toBe(1);
  await expectSummary(page, log);
  await expect(page.locator("#print-summary h2").first()).toHaveText("Last 10-day average");
  await expect(page.locator("#print-summary .print-dates")).toContainText("As of Nov 24, 2026, your last weigh-in");
  await expect(page.locator("#print-summary .print-hero")).toHaveClass(/is-stale/);
  await page.emulateMedia({ media: "print" });
  await expectChart(page, log);
  await expect(page.locator("#print-summary .print-chart-block > .print-note").first()).toContainText("through Nov 24, 2026");
  await expectClean(page, problems);
});

test("a goal held since it was reached prints where the average is against its choice, without a forecast", async ({ page, store, problems }) => {
  await stubPrint(page);
  // 41 days down from 76 kg to 70 kg, below the goal of 72 kg, then back up
  // at 73.1 kg for the last 12 days.
  const entries = [];
  for (let i = 40; i >= 0; i--) entries.push({ date: dateOf(dayOf(TODAY) - i), weight: Math.round((i >= 25 ? 76 - (40 - i) * 0.3 : i >= 12 ? 70 : 73.1) * 100) / 100 });
  const goal = { weight: 72, startDate: entries[0].date, startWeight: 76, rate: 0.5, milestones: 4, stay: "around", stayRange: 0.8 };
  const log = { ...seededLog(0), entries, goal };
  const view = printView(normalizeState(log), TODAY).goal;
  expect(view.progress).toEqual({ lead: "0.3 kg above your range", rest: " around 72.0 kg", prefix: "" });
  expect(view.forecast).toBeNull();
  // Without a choice, the same log prints how far there is to go, and the forecast.
  const plain = printView(normalizeState({ ...log, goal: { ...goal, stay: null, stayRange: null } }), TODAY).goal;
  expect(plain.progress.lead).toMatch(/ to go$/);
  expect(plain.forecast).not.toBeNull();
  store.seed(USER_ID, log);
  await page.goto("/#your-data");
  await page.locator("#print-data").click();
  expect(await printCalls(page)).toBe(1);
  await expectSummary(page, log);
  await expect(page.locator("#print-summary .print-progress")).toHaveText("0.3 kg above your range around 72.0 kg");
  await expect(page.locator("#print-summary .print-progress strong")).toHaveText("0.3 kg above your range");
  const block = page.locator("#print-summary .print-block").filter({ has: page.locator("h2", { hasText: /^Goal$/ }) });
  await expect(block).toHaveCount(1);
  await expect(block.locator(".print-detail")).toHaveCount(0);
  await expect(block).not.toContainText("From your target rate");
  await expectClean(page, problems);
});

test("an empty log's buttons are off and say why, and the browser's Print leaves the page as it is", async ({ page, store, problems }) => {
  await stubPrint(page);
  store.seed(USER_ID, { ...seededLog(0), entries: [] });
  for (const [hash, button] of [["#your-data", "#print-data"], ["#monthly-summary", "#print-months"]]) {
    await page.goto("/" + hash);
    await expect(page.locator(button)).toBeVisible();
    await expect(page.locator(button)).toBeDisabled();
    await expect(page.locator(button + "-reason")).toBeVisible();
    await expect(page.locator(button + "-reason")).toHaveText("Your summary prints once you’ve logged a weigh-in.");
    await expect(page.locator(button)).toHaveAccessibleDescription("Your summary prints once you’ve logged a weigh-in.");
  }
  await page.evaluate(() => window.dispatchEvent(new Event("beforeprint")));
  expect(await printCalls(page)).toBe(0);
  await expect(page.locator("#print-summary")).toBeEmpty();
  expect(await page.evaluate(() => document.documentElement.dataset.print)).toBeUndefined();
  await page.emulateMedia({ media: "print" });
  await expect(page.locator("#print-summary")).toBeHidden();
  await expect(page.locator("#months")).toBeVisible();
  await expectClean(page, problems);
});

test("deleting the last weigh-in turns the buttons off, and the next Print prints the page as it is", async ({ page, store, problems }) => {
  await stubPrint(page);
  const log = seededLog(1);
  store.seed(USER_ID, log);
  await page.goto("/#weight-log");
  // The log has loaded once its weigh-in's row shows.
  await expect(page.locator('#entry-table button[data-edit="' + log.entries[0].date + '"]')).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("beforeprint")));
  await expect(page.locator("#print-summary h1")).toHaveText("Baseline summary");
  expect(await page.evaluate(() => document.documentElement.dataset.print)).toBe("summary");
  await page.locator('#entry-table button[data-edit="' + log.entries[0].date + '"]').click();
  await page.locator("#delete-entry").click();
  await page.locator("#confirm-delete").click();
  await expect(page.locator("#edit-dialog")).toBeHidden();
  await page.goto("/#your-data");
  await expect(page.locator("#print-data")).toBeDisabled();
  await page.evaluate(() => window.dispatchEvent(new Event("beforeprint")));
  await expect(page.locator("#print-summary")).toBeEmpty();
  expect(await page.evaluate(() => document.documentElement.dataset.print)).toBeUndefined();
  await expectClean(page, problems);
});

test("signing out empties the summary, so no copy of the log stays on the page", async ({ page, store, problems }) => {
  await stubPrint(page);
  store.seed(USER_ID, LOG);
  await page.goto("/#settings");
  await expect(page.locator("#settings-view")).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("beforeprint")));
  await expect(page.locator("#print-summary h1")).toHaveText("Baseline summary");
  await page.locator("#sign-out").click();
  await expect(page.locator("#sign-in")).toBeVisible();
  await expect(page.locator("#print-summary")).toBeEmpty();
  expect(await page.evaluate(() => document.documentElement.dataset.print)).toBeUndefined();
  await expectClean(page, problems);
});

// The made-up log with a past goal that handed over to its goal 30 days
// before today, inside the chart's 90 days.
function handedOverLog() {
  const log = syntheticLog();
  const handover = dateOf(dayOf(TODAY) - 30);
  return {
    ...log,
    goal: { ...log.goal, startDate: handover },
    pastGoals: [{ id: "goal-earlier", weight: log.goal.weight + 1, startDate: log.goal.startDate, startWeight: log.goal.startWeight, rate: null, milestones: 4, stay: null, stayRange: null, endDate: handover }]
  };
}

for (const theme of ["light", "dark"]) {
  test(`a past goal within the 90 days prints as a gray line up to the handover, in the ${theme} theme`, async ({ page, store, problems }) => {
    await stubPrint(page, theme);
    const log = handedOverLog();
    const view = printChartView(normalizeState(log), TODAY);
    expect(view.pastGoals).toHaveLength(1);
    expect(view.pastGoals[0].x2).toBe(view.goal.x1);
    store.seed(USER_ID, log);
    await page.goto("/#your-data");
    await page.locator("#print-data").click();
    await page.emulateMedia({ media: "print" });
    await expectChart(page, log);
    const chart = page.locator("#print-summary svg.print-chart");
    await expect(chart.locator("line.print-goal-past")).toHaveCount(1);
    // Under the goal's line, in a gray lighter than it.
    expect(await chart.evaluate(svg => [...svg.children].indexOf(svg.querySelector(".print-goal-past")) < [...svg.children].indexOf(svg.querySelector(".print-goal")))).toBe(true);
    const stroke = await chart.locator("line.print-goal-past").evaluate(line => getComputedStyle(line).stroke);
    expect(stroke).toBe("rgb(163, 163, 156)");
    const scan = await new AxeBuilder({ page }).include("#print-summary").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
    expect(scan.violations.map(violation => violation.id)).toEqual([]);
    await expectClean(page, problems);
  });
}

test("a past goal that ended before the 90 days prints nothing", async ({ page, store, problems }) => {
  await stubPrint(page);
  const log = handedOverLog();
  const ended = dateOf(dayOf(TODAY) - 120);
  const early = { ...log, goal: { ...log.goal, startDate: ended }, pastGoals: [{ ...log.pastGoals[0], startDate: dateOf(dayOf(TODAY) - 200), endDate: ended }] };
  store.seed(USER_ID, early);
  await page.goto("/#your-data");
  await page.locator("#print-data").click();
  await page.emulateMedia({ media: "print" });
  await expectChart(page, early);
  await expect(page.locator("#print-summary line.print-goal-past")).toHaveCount(0);
  await expectClean(page, problems);
});

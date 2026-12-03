import { writeFile } from "node:fs/promises";
import { dateOf, dayOf, normalizeState } from "../../dist/model.mjs";
import { printView } from "../../dist/print.mjs";
import { syntheticLog } from "./synthetic-log.mjs";
import { TODAY, USER_ID, expect, seededLog, test, violations } from "./fixtures.mjs";

// The printed summary (#print-summary): Print summary on Your data and on the
// monthly summary, and the browser's own Print through beforeprint, fill it
// and print it, with window.print stubbed. Print media shows it alone, dark
// on white in both themes, within an A4 and a US Letter page, and the screen
// never shows it. Every expected line is worked out here in Node with
// print.mjs's printView, which print.test.mjs checks against the overview's
// and the monthly summary's own figures.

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

// No CSP violation, error or console error since the page loaded.
async function expectClean(page, problems) {
  expect(await violations(page)).toEqual([]);
  expect(problems.reports).toEqual([]);
  expect(problems.errors).toEqual([]);
  expect(problems.consoleErrors).toEqual([]);
}

const LOG = syntheticLog();
// The fullest summary: the made-up log with seven more months before it, so
// six months show, most of them with a milestone, in stones, the widest unit.
function fullLog() {
  const log = syntheticLog();
  const first = log.entries[0];
  const earlier = [];
  for (let i = 300; i > 90; i--) earlier.push({ date: dateOf(dayOf(TODAY) - i), weight: Math.round((first.weight + (i - 90) * 0.05 + (i % 4) * 0.2) * 10) / 10 });
  const entries = [...earlier, ...log.entries];
  return { ...log, units: { weight: "st", height: "ft" }, entries, goal: { ...log.goal, startDate: entries[0].date, startWeight: entries[0].weight, milestones: 10 } };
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
    store.seed(USER_ID, LOG);
    await page.goto("/#overview");
    await expect(page.locator("#overview-view")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe(theme);
    await page.evaluate(() => window.dispatchEvent(new Event("beforeprint")));
    expect(await printCalls(page)).toBe(0);
    await expectSummary(page, LOG);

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
    await page.emulateMedia({ media: "screen" });
    await expect(page.locator("#print-summary")).toBeHidden();
    await expect(page.locator("#overview-view")).toBeVisible();
    await expectClean(page, problems);
  });
}

test("the summary fits an A4 and a US Letter page without overflowing sideways, on one page", async ({ page, store, problems }, testInfo) => {
  await stubPrint(page);
  const log = fullLog();
  const view = printView(normalizeState(log), TODAY);
  expect(view.months).toHaveLength(6);
  expect(view.months.filter(month => month.note).length).toBeGreaterThan(3);
  expect(view.goal.forecast).not.toBeNull();
  store.seed(USER_ID, log);
  await page.goto("/#your-data");
  await page.locator("#print-data").click();
  await page.emulateMedia({ media: "print" });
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
    await testInfo.attach("summary-" + format + ".pdf", { body: pdf, contentType: "application/pdf" });
    // To look at the layout: PRINT_SUMMARY_DIR=<folder> npm run test:browser -- print.spec.mjs
    if (process.env.PRINT_SUMMARY_DIR) {
      const file = process.env.PRINT_SUMMARY_DIR + "/summary-" + format + "-" + testInfo.project.name;
      await writeFile(file + ".pdf", pdf);
      await page.screenshot({ path: file + ".png", fullPage: true });
    }
  }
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

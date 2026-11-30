import { calculateTrend, dayOf, forecastReach, forecastTrend, formatRange, normalizeState, spokenRange, spokenWeight, weightParts } from "../../dist/model.mjs";
import { rangeStart } from "../../dist/chart.mjs";
import { TODAY, USER_ID, expect, seededLog, test } from "./fixtures.mjs";

// The trend forecast on the chart follows the weekly trend's state, as the
// words under the chart do (see forecastWording in chart.mjs). A moving trend
// gives the forecast average beside the open dot, in the chart's name, and in a
// forecast day's tooltip and announcement. A trend that is steady or isn't
// clear yet gives only the likely range in each, the same pair of figures as
// the words under the chart.

const DAY = 86_400_000;

// A log like seededLog's, in `unit`, with a weigh-in on each of the 30 days
// before today, the one `i` days before being `weightOn(i)` kg.
function logOf(weightOn, unit = "kg", extra = {}) {
  const entries = [];
  for (let i = 30; i >= 1; i--) {
    entries.push({ date: new Date(Date.parse(TODAY) - i * DAY).toISOString().slice(0, 10), weight: Math.round(weightOn(i) * 100) / 100 });
  }
  return { ...seededLog(0), units: { weight: unit, height: "cm" }, entries, ...extra };
}

// A weekly trend in each of its three states.
const WEIGHTS = {
  moving: i => 80 + i * 0.1 + (i % 3 === 0 ? 0.3 : 0),
  steady: i => 80 + (i % 2 ? 0.05 : -0.05),
  unclear: i => 80 + (i % 2 ? 1.2 : -1.2) + (i % 4 === 0 ? 0.8 : 0)
};

// The numbers in `text`, as written: "12 st 8.0 – 12 st 8.7" has 12, 8.0, 12 and 8.7.
const numbersIn = text => text.match(/\d+(\.\d+)?/g) ?? [];
// A weight's numbers as the chart prints them: ["79.1"], or ["12", "6.4"] in stones.
const figuresOf = (kg, unit) => weightParts(kg, unit).map(([number]) => number);

// The forecast the page draws for `log`, worked out here in Node as drawChart
// in app.mjs does, for the range that's pressed.
function forecastFor(log, range) {
  const { entries } = normalizeState(log);
  const trend = calculateTrend(entries, TODAY);
  const span = dayOf(TODAY) - rangeStart(trend, range, TODAY) + 1;
  return forecastTrend(entries, TODAY, forecastReach(span), log.units.weight);
}

// Opens the overview and presses Show forecast. Returns the forecast the page
// draws.
async function openForecast(page, log) {
  await page.goto("/");
  await expect(page.locator("#hero")).toBeVisible();
  const range = await page.locator('#ranges [aria-pressed="true"]').getAttribute("data-range");
  await page.locator("#forecast-toggle").click();
  await expect(page.locator("#forecast-toggle")).toHaveText("Hide forecast");
  await expect(page.locator("#trend-chart .forecast-label")).toHaveCount(1);
  return forecastFor(log, range);
}

// Shows the forecast, and returns what the chart says about its last day: the
// label beside the open dot, the chart's name, the tooltip and announcement
// after End on the focused chart, and the `<strong>` in the words under the
// chart.
async function showForecast(page, log) {
  const forecast = await openForecast(page, log);
  await page.locator("#chart-wrap").focus();
  await page.keyboard.press("End");
  const tooltip = page.locator("#chart-tooltip");
  await expect(tooltip).toBeVisible();
  const announce = page.locator("#chart-announce");
  await expect(announce).toContainText("Forecast 10-day average");
  // Only the chart's sentence about the forecast, which ends at a full stop
  // that isn't a decimal point.
  const name = (await page.locator("#trend-chart").getAttribute("aria-label")).match(/Forecast through .*?\.(?!\d)/)[0];
  return {
    forecast,
    last: forecast.points.at(-1),
    label: await page.locator("#trend-chart .forecast-label").textContent(),
    name,
    tip: await tooltip.locator(".tip-row").textContent(),
    tipDetail: await tooltip.locator(".tip-detail").textContent(),
    announcement: await announce.textContent(),
    words: await page.locator("#forecast-words strong").textContent()
  };
}

test("a moving trend's forecast gives its average on the chart, as before", async ({ page, store }) => {
  const log = logOf(WEIGHTS.moving);
  // In Node first, so a log that lands in another state fails here, not below.
  expect(forecastFor(log, "30").state).toBe("moving");
  store.seed(USER_ID, log);
  const seen = await showForecast(page, log);
  expect(seen.forecast.state).toBe("moving");
  const { last } = seen;
  const center = figuresOf(last.average, "kg");
  expect(numbersIn(seen.label)).toEqual(center);
  expect(seen.words).toContain(center[0]);
  expect(seen.name).toContain("if your weekly trend holds: about " + spokenWeight(last.average) + ", likely " + spokenRange(last.low, last.high) + ".");
  expect(numbersIn(seen.tip)).toEqual(center);
  expect(seen.tip).toContain("forecast average");
  expect(seen.tipDetail).toBe("Likely " + formatRange(last.low, last.high));
  expect(seen.announcement).toContain(". Forecast 10-day average " + spokenWeight(last.average) + ", likely " + spokenRange(last.low, last.high) + ".");
});

for (const [state, unit] of [["steady", "kg"], ["unclear", "kg"], ["unclear", "lb"], ["unclear", "st"]]) {
  test(`a${state === "unclear" ? "n" : ""} ${state} trend's forecast gives only its likely range on the chart, in ${unit}`, async ({ page, store }) => {
    const log = logOf(WEIGHTS[state], unit);
    expect(forecastFor(log, "30").state).toBe(state);
    store.seed(USER_ID, log);
    const seen = await showForecast(page, log);
    expect(seen.forecast.state).toBe(state);
    const { last } = seen;
    const range = [...figuresOf(last.low, unit), ...figuresOf(last.high, unit)];
    // The centre's last figure is neither end's, so finding it means the centre is given.
    const center = figuresOf(last.average, unit).at(-1);
    expect(range).not.toContain(center);

    // The words under the chart give the range, and the chart the same pair.
    expect(numbersIn(seen.words)).toEqual(range);
    expect(numbersIn(seen.label)).toEqual(range);
    expect(numbersIn(seen.tip)).toEqual(range);
    expect(seen.tipDetail).toBe("Likely forecast average");
    expect(numbersIn(seen.name).slice(-range.length)).toEqual(range);
    expect(seen.name).toContain(": " + (state === "steady" ? "your weight is steady" : "your weekly trend isn’t clear yet") + ", so your average would likely be " + spokenRange(last.low, last.high, unit) + ".");
    expect(seen.name).not.toContain("about");
    expect(seen.announcement).toMatch(/\. Forecast 10-day average likely [^,]+\.$/);
    expect(numbersIn(seen.announcement).slice(-range.length)).toEqual(range);
    for (const text of [seen.label, seen.name, seen.tip, seen.announcement]) expect(numbersIn(text), text).not.toContain(center);
  });
}

// Where a chart label's digits are inked, in px on the page: from its
// baseline up by their height, about 0.72 of the font size. Its box goes on
// down past the baseline and up past the digits, so neighbouring labels' boxes
// can touch where nothing shows.
const inkOf = label => label.evaluate(text => {
  const box = text.getBoundingClientRect();
  const baseline = text.ownerSVGElement.getBoundingClientRect().top + Number(text.getAttribute("y"));
  return { left: box.left, right: box.right, top: baseline - .72 * parseFloat(getComputedStyle(text).fontSize), bottom: baseline };
});

test("on a narrow phone, the forecast's range and the goal's label keep apart, and nothing scrolls sideways", async ({ page, store }) => {
  // In stones, the widest label, with the goal at the forecast's centre, where it would cover the range.
  const plain = logOf(WEIGHTS.unclear, "st");
  const goal = Math.round(forecastFor(plain, "30").points.at(-1).average * 100) / 100;
  const log = logOf(WEIGHTS.unclear, "st", { goal: { weight: goal, startDate: "2026-11-14", startWeight: 82, rate: null } });
  expect(forecastFor(log, "30").state).toBe("unclear");
  store.seed(USER_ID, log);
  await page.setViewportSize({ width: 360, height: 780 });
  await openForecast(page, log);
  const label = await inkOf(page.locator("#trend-chart .forecast-label"));
  const goalLabel = await inkOf(page.locator("#trend-chart .goal-label"));
  const apart = label.bottom <= goalLabel.top || goalLabel.bottom <= label.top || label.right <= goalLabel.left || goalLabel.right <= label.left;
  expect(apart, "the labels overlap").toBe(true);
  const chart = await page.locator("#trend-chart").boundingBox();
  for (const box of [label, goalLabel]) expect(box.right).toBeLessThanOrEqual(chart.x + chart.width + .5);
  const { scrollWidth, clientWidth } = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth }));
  expect(scrollWidth, "the page scrolls sideways").toBeLessThanOrEqual(clientWidth);
});

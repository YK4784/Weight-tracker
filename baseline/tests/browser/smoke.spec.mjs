import { calculateTrend } from "../../dist/model.mjs";
import { TODAY, USER_ID, expect, numberIn, seededLog, test, violations } from "./fixtures.mjs";

test("a new account agrees, starts in kg and saves a weigh-in", async ({ page, sent }) => {
  await page.goto("/");
  await expect(page.locator("#consent")).toBeVisible();
  await expect(page.locator("#consent-agree")).not.toBeChecked();
  await expect(page.locator("#consent-continue")).toBeDisabled();

  await page.locator("#consent-agree").check();
  await expect(page.locator("#consent-continue")).toBeEnabled();
  await page.locator("#consent-continue").click();

  await expect(page.locator("#first-run")).toBeVisible();
  await page.locator("#first-run-form").getByRole("radio", { name: /kg/ }).check({ force: true });
  await page.locator("#first-run-weight").fill("82.4");
  await page.locator("#first-run-form").getByRole("button", { name: "Save", exact: true }).click();

  await expect(page.locator("#first-run")).toBeHidden();
  await expect(page.locator("#hero")).toBeVisible();
  await expect.poll(() => numberIn(page.locator("#hero"))).toBe(82.4);
  await expect.poll(() => sent.includes("save-weight")).toBe(true);
  expect(sent.indexOf("consent")).toBeGreaterThanOrEqual(0);
  expect(sent.indexOf("consent")).toBeLessThan(sent.indexOf("save-weight"));
});

test.describe("a seeded log", () => {
  const log = seededLog(30);
  const average = calculateTrend(log.entries, TODAY).readings.at(-1).average;

  test.beforeEach(async ({ store }) => store.seed(USER_ID, log));

  test("shows the average, the weekly trend and the chart, and keeps them on reload", async ({ page, context }) => {
    await page.goto("/");
    await expect(page.locator("#hero")).toBeVisible();
    await expect.poll(() => numberIn(page.locator("#hero"))).toBeCloseTo(average, 1);
    // The log drifts down, so the weekly trend is a loss of some tenths of a kg.
    await expect(page.locator("#rate-detail")).toHaveText(/\d/);
    await expect.poll(() => page.locator("#trend-chart circle.dot").count()).toBeGreaterThan(0);
    await expect(page.locator("#trend-chart path.avg")).toHaveCount(1);

    // With the API unreachable, the reload shows the copy kept on this device.
    await context.route("**/api/log", route => route.abort());
    await page.reload();
    await expect.poll(() => numberIn(page.locator("#hero"))).toBeCloseTo(average, 1);
    await expect.poll(() => page.locator("#trend-chart circle.dot").count()).toBeGreaterThan(0);
  });

  test("the phone's log bar opens the sheet and saves today's weight", async ({ page, store, sent }, testInfo) => {
    test.skip(testInfo.project.name !== "phone", "The log bar shows on narrow screens.");
    await page.goto("/");
    await expect(page.locator("#hero")).toBeVisible();
    await page.locator("#log-bar-button").click();
    await expect(page.locator("#log-sheet")).toBeVisible();
    await page.locator("#sheet-weight").fill("80.1");
    await page.locator("#sheet-save").click();
    await expect(page.locator("#log-sheet")).toBeHidden();
    await expect.poll(() => sent.includes("save-weight")).toBe(true);
    const saved = (await store.run(USER_ID)).log.entries.at(-1);
    expect(saved).toMatchObject({ date: TODAY, weight: 80.1 });
  });

  for (const [name, hash, view] of [
    ["Overview", "#overview", "#overview-view"],
    ["Log", "#weight-log", "#entries"],
    ["Settings", "#settings", "#settings-view"],
    ["Your data", "#your-data", "#data-view"]
  ]) {
    test(name + " loads cleanly", async ({ page, problems }) => {
      await page.goto("/" + hash);
      await expect(page.locator(view)).toBeVisible();
      // Give late scripts and requests a moment to fail.
      await page.waitForLoadState("networkidle");
      expect(await violations(page)).toEqual([]);
      expect(problems.reports).toEqual([]);
      expect(problems.errors).toEqual([]);
      expect(problems.consoleErrors).toEqual([]);
    });
  }
});

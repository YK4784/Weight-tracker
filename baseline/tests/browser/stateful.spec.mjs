import { calculateTrend, normalizeState } from "../../dist/model.mjs";
import { TODAY, USER_ID, expect, numberIn, outbox, seededLog, test, violations } from "./fixtures.mjs";

// The paths where a change can be lost or saved wrong: a weigh-in saved
// offline, the question before saving a weight that looks mistyped, and Undo
// after a delete. Elements are found by id, role and number, not by copy.

const log = seededLog(30);
const seeded = normalizeState(log).entries; // As the store keeps them.
// The latest weigh-in with one decimal place, as the entry table shows weights.
const deleted = seeded.findLast(entry => Math.round(entry.weight * 10) === entry.weight * 10);

test.beforeEach(async ({ store }) => store.seed(USER_ID, log));

// The log as the store has it now.
const stored = async store => (await store.run(USER_ID)).log;

// The weight a row of the entry table shows for `date`.
const row = (page, date) => page.locator('#entry-table tr[data-edit="' + date + '"]');
const rowWeight = (page, date) => numberIn(row(page, date).locator(".entry-weight"));

// The form that logs today's weight at this width: the entry form, or on a
// phone, the sheet its log bar opens.
async function openLogForm(page, testInfo) {
  const name = testInfo.project.name === "phone" ? "sheet" : "entry";
  if (name === "sheet") {
    await page.locator("#log-bar-button").click();
    await expect(page.locator("#log-sheet")).toBeVisible();
  }
  return {
    weight: page.locator("#" + name + "-weight"),
    save: page.locator("#" + name + "-save"),
    check: page.locator("#" + name + "-check"),
    choices: page.locator("#" + name + "-check-actions").getByRole("button")
  };
}

// No CSP violations, CSP reports, page errors or console errors. Offline, the
// app logs each change it couldn't send yet (see sendOutbox in app.mjs), and
// those are the only console errors allowed.
async function expectClean(page, problems, { offline = false } = {}) {
  expect(await violations(page)).toEqual([]);
  expect(problems.reports).toEqual([]);
  expect(problems.errors).toEqual([]);
  expect(problems.consoleErrors.filter(text => !(offline && /^Unreachable:/.test(text)))).toEqual([]);
}

const count = (sent, op) => sent.filter(item => item === op).length;

test("a weigh-in saved offline survives a reload and is sent once back online", async ({ page, store, sent, problems, network }, testInfo) => {
  await page.goto("/");
  await expect(page.locator("#hero")).toBeVisible();
  await expect(page.locator("#log-status")).toBeHidden();

  await network.offline();
  const form = await openLogForm(page, testInfo);
  await form.weight.fill("80.1");
  await form.save.click();

  // It shows at once, and is kept on this device only.
  await expect.poll(() => rowWeight(page, TODAY)).toBe(80.1);
  await expect(page.locator("#log-status")).toBeVisible();
  await expect.poll(() => outbox(page)).toEqual([expect.objectContaining({ change: { op: "save-weight", date: TODAY, weight: 80.1 } })]);
  expect(count(sent, "save-weight")).toBe(0);
  expect((await stored(store)).entries).toEqual(seeded);
  await expectClean(page, problems, { offline: true });

  // Still offline, a reload shows it from the device's copy and the outbox.
  await page.reload();
  await expect(page.locator("#hero")).toBeVisible();
  await expect.poll(() => rowWeight(page, TODAY)).toBe(80.1);
  await expect(page.locator("#log-status")).toBeVisible();
  expect(await outbox(page)).toHaveLength(1);
  expect(count(sent, "save-weight")).toBe(0);
  expect((await stored(store)).entries).toEqual(seeded);
  await expectClean(page, problems, { offline: true });

  // Back online, the outbox is sent once, and the store has the weigh-in.
  await network.online();
  await expect.poll(() => outbox(page)).toEqual([]);
  await expect.poll(async () => (await stored(store)).entries.at(-1)).toEqual({ date: TODAY, weight: 80.1, note: null });
  await expect(page.locator("#log-status")).toBeHidden();

  // After another reload, the page agrees with the store, and nothing was sent twice.
  await page.reload();
  const entries = (await stored(store)).entries;
  await expect.poll(() => rowWeight(page, TODAY)).toBe(80.1);
  await expect.poll(() => numberIn(page.locator("#hero"))).toBeCloseTo(calculateTrend(entries, TODAY).readings.at(-1).average, 1);
  await expect(page.locator("#log-status")).toBeHidden();
  expect(count(sent, "save-weight")).toBe(1);
  expect(entries).toHaveLength(seeded.length + 1);
  await expectClean(page, problems, { offline: true });
});

test.describe("a weight that looks mistyped", () => {
  test("asks first, and the corrected weight is what's saved", async ({ page, store, sent, problems }, testInfo) => {
    await page.goto("/");
    await expect(page.locator("#hero")).toBeVisible();
    const form = await openLogForm(page, testInfo);
    // The log is near 80 kg, so 803 looks like 80.3 with the decimal point slipped.
    await form.weight.fill("803");
    await form.save.click();

    await expect(form.check).toHaveClass(/is-open/);
    await expect(form.choices).toHaveCount(2);
    await expect(form.choices.first()).toBeFocused();
    expect(count(sent, "save-weight")).toBe(0);
    expect((await stored(store)).entries).toEqual(seeded);

    await form.choices.filter({ hasText: /\b80\.3\b/ }).click();
    await expect(form.check).not.toHaveClass(/is-open/);
    await expect.poll(async () => (await stored(store)).entries.at(-1)).toEqual({ date: TODAY, weight: 80.3, note: null });
    expect(count(sent, "save-weight")).toBe(1);
    await expect.poll(() => rowWeight(page, TODAY)).toBe(80.3);
    await expectClean(page, problems);
  });

  test("asks first, and changing it saves nothing and returns to the field", async ({ page, store, sent, problems }, testInfo) => {
    await page.goto("/");
    await expect(page.locator("#hero")).toBeVisible();
    const form = await openLogForm(page, testInfo);
    // 95 kg is far from the log's 80 kg, and isn't another unit or a slipped
    // decimal point either, so the question offers to save it or change it.
    await form.weight.fill("95");
    await form.save.click();

    await expect(form.check).toHaveClass(/is-open/);
    await expect(form.choices).toHaveCount(2);
    expect(count(sent, "save-weight")).toBe(0);

    // "Change it" is the choice without a weight.
    await form.choices.filter({ hasNotText: /\d/ }).click();
    await expect(form.check).not.toHaveClass(/is-open/);
    await expect(form.weight).toBeFocused();
    await expect(row(page, TODAY)).toHaveCount(0);
    // Give a save that shouldn't happen a moment to arrive.
    await page.waitForLoadState("networkidle");
    expect(count(sent, "save-weight")).toBe(0);
    expect((await stored(store)).entries).toEqual(seeded);
    await expectClean(page, problems);
  });
});

test.describe("Undo after deleting a weigh-in", () => {
  async function deleteFromLog(page, date) {
    await page.locator('#entry-table button[data-edit="' + date + '"]').click();
    await expect(page.locator("#edit-dialog")).toBeVisible();
    await page.locator("#delete-entry").click();
    await page.locator("#confirm-delete").click();
    await expect(page.locator("#edit-dialog")).toBeHidden();
  }

  // The toast's one action, Undo.
  const undo = page => page.locator("#toast-actions").getByRole("button");

  test("puts the weigh-in back", async ({ page, store, sent, problems }) => {
    await page.goto("/#weight-log");
    await expect(page.locator("#entries")).toBeVisible();
    await expect.poll(() => rowWeight(page, deleted.date)).toBe(deleted.weight);

    await deleteFromLog(page, deleted.date);
    await expect(row(page, deleted.date)).toHaveCount(0);
    await expect.poll(async () => (await stored(store)).entries.some(entry => entry.date === deleted.date)).toBe(false);
    await expect(undo(page)).toHaveCount(1);

    await undo(page).click();
    await expect.poll(async () => (await stored(store)).entries.find(entry => entry.date === deleted.date)).toEqual(deleted);
    await expect.poll(() => rowWeight(page, deleted.date)).toBe(deleted.weight);
    expect(sent.filter(op => op !== "consent")).toEqual(["delete-weight", "save-weight"]);
    expect((await stored(store)).entries).toEqual(seeded);
    await expectClean(page, problems);
  });

  test("puts the weigh-in back offline, and the store has it once back online", async ({ page, store, sent, problems, network }) => {
    await page.goto("/#weight-log");
    await expect(page.locator("#entries")).toBeVisible();
    await expect.poll(() => rowWeight(page, deleted.date)).toBe(deleted.weight);

    await network.offline();
    await deleteFromLog(page, deleted.date);
    await expect(row(page, deleted.date)).toHaveCount(0);
    await expect.poll(async () => (await outbox(page)).map(item => item.change.op)).toEqual(["delete-weight"]);
    await expect(undo(page)).toHaveCount(1);

    await undo(page).click();
    await expect.poll(() => rowWeight(page, deleted.date)).toBe(deleted.weight);
    await expect.poll(async () => (await outbox(page)).map(item => item.change.op)).toEqual(["delete-weight", "save-weight"]);
    // Nothing reached the store while offline.
    expect(sent).toEqual([]);
    expect((await stored(store)).entries).toEqual(seeded);

    await network.online();
    await expect.poll(() => outbox(page)).toEqual([]);
    await expect.poll(() => sent.filter(op => op !== "consent")).toEqual(["delete-weight", "save-weight"]);
    expect((await stored(store)).entries).toEqual(seeded);
    await expect.poll(() => rowWeight(page, deleted.date)).toBe(deleted.weight);
    await expect(page.locator("#log-status")).toBeHidden();
    await expectClean(page, problems, { offline: true });
  });
});

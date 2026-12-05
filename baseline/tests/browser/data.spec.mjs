import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { DELETE_WORD } from "../../../server/ops.mjs";
import { LEGACY_STORAGE_KEY, LOG_LINK_KEY, logCacheKeyFor, outboxKeyFor, storageKeyFor } from "../../dist/account.mjs";
import { exportJson } from "../../dist/export.mjs";
import { importParts, previewImport, readImportFiles, resolveImport } from "../../dist/importers.mjs";
import { CONSENT_VERSION, calculateTrend, formatWeight, goalReachedOn, normalizeState, prettyDate } from "../../dist/model.mjs";
import { TODAY, USER_ID, expect, numberIn, outbox, seededLog, test, violations } from "./fixtures.mjs";

// The flows that bring in or remove many weigh-ins at once: an import, with
// its preview and undo; a #log link, signed in and signed out; and deleting
// the log. Elements are found by id, role and number, not by copy.

// The log as the store has it now.
const stored = async store => (await store.run(USER_ID)).log;

const day = offset => new Date(Date.parse(TODAY) + offset * 86_400_000).toISOString().slice(0, 10);

// The weight a row of the entry table shows for `date`.
const row = (page, date) => page.locator('#entry-table tr[data-edit="' + date + '"]');
const rowWeight = (page, date) => numberIn(row(page, date).locator(".entry-weight"));

// No CSP violations, CSP reports, page errors or console errors.
async function expectClean(page, problems) {
  expect(await violations(page)).toEqual([]);
  expect(problems.reports).toEqual([]);
  expect(problems.errors).toEqual([]);
  expect(problems.consoleErrors).toEqual([]);
}

const ops = (changes, op) => changes.filter(change => change.op === op);

test.describe("importing a file", () => {
  const FILE = "libra-weights.csv";
  // A short log that ends before the file's first date, so every weigh-in in
  // the file is new and the last of them becomes the latest weigh-in.
  const log = {
    started: true,
    consent: { version: CONSENT_VERSION, at: "2026-11-24T09:00:00Z" },
    units: { weight: "kg", height: "cm" },
    entries: [
      { date: "2026-01-01", weight: 86.2 },
      { date: "2026-01-02", weight: 86 },
      { date: "2026-01-03", weight: 85.9 },
      { date: "2026-01-04", weight: 85.7 }
    ]
  };
  const seeded = normalizeState(log).entries;

  // What the importer makes of the file, read as the page reads it: in the
  // browser's time zone (see playwright.config.mjs), against the log.
  let preview;
  let sentEntries;
  test.beforeAll(async () => {
    const bytes = await readFile(fileURLToPath(new URL("../fixtures/" + FILE, import.meta.url)));
    const file = await readImportFiles([new File([bytes], FILE)]);
    const resolved = resolveImport(file, { today: TODAY, timeZone: "America/New_York", log: seeded.map(entry => entry.weight), accountUnit: "kg" });
    preview = previewImport(resolved.rows, seeded);
    [sentEntries] = importParts(preview.fresh, 5000);
  });

  test.beforeEach(async ({ store }) => store.seed(USER_ID, log));

  test("shows a preview, merges the new dates, and undo removes only what wasn't edited since", async ({ page, store, changes, problems }) => {
    expect(preview.fresh.length).toBeGreaterThan(1);
    expect(preview.same).toEqual([]);
    expect(preview.different).toEqual([]);
    const importedDates = preview.fresh.map(item => item.date);
    const last = preview.fresh.at(-1);

    // Import is on the Settings page, and not on Your data.
    await page.goto("/#settings");
    await expect(page.locator("#settings-view")).toBeVisible();
    await expect(page.locator("#settings-view #import")).toHaveCount(1);
    await expect(page.locator("#data-view #import")).toHaveCount(0);
    await expect(page.locator("#import-choose")).toBeVisible();
    await expect(page.locator("#import .import-hint")).toBeVisible();
    await expect(page.locator("#import-panel")).toBeHidden();
    await expect(page.locator("#import-recent")).toBeHidden();

    // The file is read in the import worker, which the CSP's worker-src allows,
    // and not on the page, where the app reads it if the worker can't start.
    const worker = page.waitForEvent("worker");
    await page.locator("#import-file").setInputFiles(fileURLToPath(new URL("../fixtures/" + FILE, import.meta.url)));
    expect(new URL((await worker).url()).pathname).toBe("/import-worker.mjs");
    await expect(page.locator("#import-panel")).toBeVisible();
    await expect(page.locator("#import-summary")).toBeVisible();
    await expect(page.locator("#import-submit")).toBeEnabled();
    // The new dates, counted on the button and in the preview's first group, and the range they span.
    expect(await numberIn(page.locator("#import-submit"))).toBe(preview.fresh.length);
    expect(await numberIn(page.locator("#import-groups .import-group-head").first())).toBe(preview.fresh.length);
    await expect(page.locator("#import-range")).toContainText(prettyDate(preview.from, "full"));
    await expect(page.locator("#import-range")).toContainText(prettyDate(preview.to, "full"));
    // Nothing is sent before the import is confirmed.
    expect(ops(changes, "merge-import")).toEqual([]);

    await page.locator("#import-submit").click();
    await expect(page.locator("#import-panel")).toBeHidden();
    await expect.poll(() => ops(changes, "merge-import").length).toBe(1);
    const [merge] = ops(changes, "merge-import");
    expect(merge).toEqual({ op: "merge-import", batch: expect.any(String), source: "libra", entries: sentEntries });

    // The store has the new dates, from Libra, and the log's own are unchanged.
    const afterMerge = (await stored(store)).entries;
    expect(afterMerge.filter(entry => importedDates.includes(entry.date)))
      .toEqual(preview.fresh.map(item => ({ date: item.date, weight: item.weightKg, note: item.note, source: "libra" })));
    expect(afterMerge.filter(entry => !importedDates.includes(entry.date))).toEqual(seeded);
    expect((await stored(store)).imports).toEqual([expect.objectContaining({ id: merge.batch, source: "libra", count: importedDates.length })]);

    // The recent imports list it, with its undo.
    await expect(page.locator("#import-recent")).toBeVisible();
    await expect(page.locator("#import-list [data-undo-import]")).toHaveCount(1);
    await expect(page.locator("#import-list [data-undo-import]")).toHaveAttribute("data-undo-import", merge.batch);

    // The overview's latest weigh-in and average are the file's.
    await page.goto("/#overview");
    await expect(page.locator("#hero")).toBeVisible();
    await expect.poll(() => numberIn(page.locator("#weight-value"))).toBeCloseTo(last.weightKg, 1);
    await expect.poll(() => numberIn(page.locator("#hero"))).toBeCloseTo(calculateTrend(afterMerge, TODAY).readings.at(-1).average, 1);

    // The log has a row for each, and one of them is edited.
    await page.goto("/#weight-log");
    await expect(page.locator("#entries")).toBeVisible();
    for (const item of preview.fresh) await expect.poll(() => rowWeight(page, item.date)).toBeCloseTo(item.weightKg, 1);
    const edited = { date: last.date, weight: Math.round((last.weightKg - 0.4) * 10) / 10 };
    await page.locator('#entry-table button[data-edit="' + edited.date + '"]').click();
    await expect(page.locator("#edit-dialog")).toBeVisible();
    await page.locator("#edit-weight").fill(String(edited.weight));
    await page.locator("#edit-form [type=submit]").click();
    await expect(page.locator("#edit-dialog")).toBeHidden();
    await expect.poll(async () => (await stored(store)).entries.find(entry => entry.date === edited.date)?.weight).toBe(edited.weight);

    // Undo goes through its dialog, and takes out only the weigh-ins still in the import.
    await page.goto("/#settings");
    await expect(page.locator("#settings-view")).toBeVisible();
    await page.locator('#import-list [data-undo-import="' + merge.batch + '"]').click();
    await expect(page.locator("#undo-import-dialog")).toBeVisible();
    await page.locator("#confirm-undo-import").click();
    await expect(page.locator("#undo-import-dialog")).toBeHidden();
    await expect.poll(() => ops(changes, "undo-import")).toEqual([{ op: "undo-import", batch: merge.batch }]);
    await expect.poll(async () => (await stored(store)).entries).toEqual([...seeded, { date: edited.date, weight: edited.weight, note: last.note }]);
    expect((await stored(store)).imports).toEqual([]);
    await expect(page.locator("#import-recent")).toBeHidden();

    // And the log on screen agrees.
    await page.goto("/#weight-log");
    await expect(page.locator("#entries")).toBeVisible();
    await expect.poll(() => rowWeight(page, edited.date)).toBe(edited.weight);
    for (const item of preview.fresh.slice(0, -1)) await expect(row(page, item.date)).toHaveCount(0);
    for (const entry of seeded) await expect.poll(() => rowWeight(page, entry.date)).toBe(entry.weight);
    await expectClean(page, problems);
  });

  test("reads Apple Health's export.zip from Settings, and imports its weigh-ins", async ({ page, store, changes, problems }) => {
    // The zip holds this export.xml, so its weigh-ins are the ones the page should find.
    const xml = await readFile(fileURLToPath(new URL("../fixtures/apple-health-export.xml", import.meta.url)));
    const health = resolveImport(await readImportFiles([new File([xml], "export.xml")]), { today: TODAY, timeZone: "America/New_York", log: seeded.map(entry => entry.weight), accountUnit: "kg" });
    expect(health.ready).toBe(true);
    const fresh = previewImport(health.rows, seeded).fresh;
    expect(fresh.length).toBeGreaterThan(1);

    await page.goto("/#settings");
    await expect(page.locator("#settings-view")).toBeVisible();
    await page.locator("#import-file").setInputFiles(fileURLToPath(new URL("../fixtures/apple-health-export.zip", import.meta.url)));
    await expect(page.locator("#import-panel")).toBeVisible();
    await expect(page.locator("#import-file-name")).toHaveText("apple-health-export.zip");
    await expect(page.locator("#import-kind")).toBeVisible();
    await expect(page.locator("#import-submit")).toBeEnabled();
    expect(await numberIn(page.locator("#import-submit"))).toBe(fresh.length);

    await page.locator("#import-submit").click();
    await expect(page.locator("#import-panel")).toBeHidden();
    await expect.poll(() => ops(changes, "merge-import").length).toBe(1);
    const [merge] = ops(changes, "merge-import");
    expect(merge).toEqual({ op: "merge-import", batch: expect.any(String), source: "apple-health", entries: importParts(fresh, 5000)[0] });
    await expect(page.locator("#import-result")).toBeVisible();
    await expect(page.locator("#import-list [data-undo-import]")).toHaveAttribute("data-undo-import", merge.batch);
    expect((await stored(store)).imports).toEqual([expect.objectContaining({ id: merge.batch, source: "apple-health", count: fresh.length })]);
    await expectClean(page, problems);
  });

  test("an import still reading when you leave Settings is there when you come back", async ({ page, problems }) => {
    await page.goto("/#settings");
    await expect(page.locator("#settings-view")).toBeVisible();
    // The importer loads with the first file chosen. Holding it back keeps the
    // file reading until the test lets it through.
    let release;
    const released = new Promise(resolve => { release = resolve; });
    await page.route("**/importers.mjs", async route => {
      await released;
      await route.fallback();
    });
    await page.locator("#import-file").setInputFiles(fileURLToPath(new URL("../fixtures/" + FILE, import.meta.url)));
    await expect(page.locator("#import-panel")).toBeVisible();
    await expect(page.locator("#import-reading")).toBeVisible();
    await expect(page.locator("#import-file-name")).toHaveText(FILE);

    // Off to the overview, as a link there would go, and back.
    await page.evaluate(() => { location.hash = "#overview"; });
    await expect(page.locator("#overview-view")).toBeVisible();
    await expect(page.locator("#settings-view")).toBeHidden();
    await page.evaluate(() => { location.hash = "#settings"; });
    await expect(page.locator("#settings-view")).toBeVisible();
    await expect(page.locator("#import-panel")).toBeVisible();
    await expect(page.locator("#import-reading")).toBeVisible();
    await expect(page.locator("#import-progress")).toContainText("Reading");
    await expect(page.locator("#import-file-name")).toHaveText(FILE);

    // Once read, the preview shows, with focus on its heading.
    release();
    await expect(page.locator("#import-summary")).toBeVisible();
    await expect(page.locator("#import-reading")).toBeHidden();
    await expect(page.locator("#import-submit")).toBeEnabled();
    expect(await numberIn(page.locator("#import-submit"))).toBe(preview.fresh.length);
    await expect(page.locator("#import-file-name")).toBeFocused();

    // Leaving again keeps the preview.
    await page.evaluate(() => { location.hash = "#weight-log"; });
    await expect(page.locator("#entries")).toBeVisible();
    await page.evaluate(() => { location.hash = "#settings"; });
    await expect(page.locator("#import-summary")).toBeVisible();
    await expect(page.locator("#import-submit")).toBeEnabled();
    await expectClean(page, problems);
  });
});

test.describe("importing a file Excel saved in another encoding", () => {
  // The browser's language picks the code page for a file that isn't UTF-8.
  test.use({ locale: "tr-TR" });
  test.beforeEach(async ({ store }) => store.seed(USER_ID, { started: true, consent: { version: CONSENT_VERSION, at: "2026-11-24T09:00:00Z" }, units: { weight: "kg", height: "cm" }, entries: [] }));
  const text = "Date\tWeight (kg)\tNote\n2026-01-05\t84,5\tşeker\n2026-01-06\t84,2\t\n";
  // Excel's Unicode Text: UTF-16 little endian with a BOM, tab separated.
  const unicodeText = { name: "weights.txt", mimeType: "text/plain", buffer: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]) };
  // CSV (Comma delimited) on a Turkish Windows: Windows-1254, where ş is 0xFE.
  const turkishCsv = { name: "weights.csv", mimeType: "text/csv", buffer: Buffer.concat([Buffer.from("Date,Weight (kg),Note\n2026-01-05,84.5,"), Buffer.from([0xfe, 0x65, 0x6b, 0x65, 0x72, 0x0a]), Buffer.from("2026-01-06,84.2,\n")]) };

  for (const [file, warnings] of [
    [unicodeText, []],
    [turkishCsv, ["This file isn’t saved as UTF-8, so its notes were read as Windows-1254 (Turkish). Check them in the preview before importing."]]
  ]) {
    test(file.name + " is read in the import worker, with its note as written", async ({ page, changes, problems }) => {
      await page.goto("/#settings");
      await expect(page.locator("#settings-view")).toBeVisible();
      const worker = page.waitForEvent("worker");
      await page.locator("#import-file").setInputFiles(file);
      expect(new URL((await worker).url()).pathname).toBe("/import-worker.mjs");
      await expect(page.locator("#import-summary")).toBeVisible();
      await expect(page.locator("#import-submit")).toBeEnabled();
      expect(await numberIn(page.locator("#import-submit"))).toBe(2);
      await expect(page.locator("#import-groups")).toContainText("şeker");
      await expect(page.locator("#import-warnings li")).toHaveText(warnings);

      await page.locator("#import-submit").click();
      await expect.poll(() => ops(changes, "merge-import").length).toBe(1);
      expect(ops(changes, "merge-import")[0].entries).toEqual([
        { date: "2026-01-05", weight: 84.5, note: "şeker" },
        { date: "2026-01-06", weight: 84.2 }
      ]);
      await expectClean(page, problems);
    });
  }
});

test.describe("a #log link", () => {
  const WEIGHT = 80.4;
  const NOTE = "after run";
  const date = day(-3);
  // A month of weigh-ins near 80 kg, with none on the link's date.
  const base = seededLog(30);
  const log = { ...base, entries: base.entries.filter(entry => entry.date !== date) };
  const link = (on, note = NOTE) => "/#log?weight=" + WEIGHT + "&unit=kg&date=" + on + "&note=" + encodeURIComponent(note);

  test.beforeEach(async ({ store }) => store.seed(USER_ID, log));

  // The form a link to another day opens, on desktop and phone alike, filled
  // in with its date and weight. Its Save is focused, and nothing is saved yet.
  async function expectFilledForm(page, changes) {
    await expect(page.locator("#entry-date")).toHaveValue(date);
    await expect(page.locator("#entry-weight")).toHaveValue(String(WEIGHT));
    await expect(page.locator("#entry-save")).toBeFocused();
    await expect(page.locator("#log-sheet")).toBeHidden();
    expect(ops(changes, "save-weight")).toEqual([]);
  }

  test("signed in, fills in the form, and Save sends what it holds", async ({ page, store, changes, problems }) => {
    await page.goto(link(date));
    await expect(page.locator("#hero")).toBeVisible();
    await expectFilledForm(page, changes);
    // The address goes back to the overview, so a reload doesn't fill it in again.
    await expect.poll(() => page.evaluate(() => location.hash)).toBe("#overview");

    await page.locator("#entry-save").click();
    await expect.poll(() => ops(changes, "save-weight")).toEqual([{ op: "save-weight", date, weight: WEIGHT }]);
    await expect.poll(async () => (await stored(store)).entries.find(entry => entry.date === date)).toEqual({ date, weight: WEIGHT, note: null });
    await expectClean(page, problems);
  });

  // The log form has no note field, so only the sheet, which is for today on
  // phones, takes a link's note (see openLogEntry in app.mjs).
  test("signed in, for today, fills in the sheet with the note on a phone, and the form elsewhere", async ({ page, store, changes, problems }, testInfo) => {
    await page.goto(link(TODAY));
    await expect(page.locator("#hero")).toBeVisible();
    if (testInfo.project.name === "phone") {
      await expect(page.locator("#log-sheet")).toBeVisible();
      await expect(page.locator("#sheet-weight")).toHaveValue(String(WEIGHT));
      await expect(page.locator("#sheet-note")).toHaveValue(NOTE);
      await expect(page.locator("#sheet-save")).toBeFocused();
      await page.locator("#sheet-save").click();
      await expect(page.locator("#log-sheet")).toBeHidden();
      await expect.poll(() => ops(changes, "save-weight")).toEqual([{ op: "save-weight", date: TODAY, weight: WEIGHT, note: NOTE }]);
      await expect.poll(async () => (await stored(store)).entries.at(-1)).toEqual({ date: TODAY, weight: WEIGHT, note: NOTE });
    } else {
      await expect(page.locator("#entry-date")).toHaveValue(TODAY);
      await expect(page.locator("#entry-weight")).toHaveValue(String(WEIGHT));
      await expect(page.locator("#entry-save")).toBeFocused();
      await page.locator("#entry-save").click();
      await expect.poll(() => ops(changes, "save-weight")).toEqual([{ op: "save-weight", date: TODAY, weight: WEIGHT }]);
      await expect.poll(async () => (await stored(store)).entries.at(-1)).toEqual({ date: TODAY, weight: WEIGHT, note: null });
    }
    await expectClean(page, problems);
  });

  test("opened signed out, waits for sign-in, then fills in the form once", async ({ page, changes, problems }) => {
    await page.addInitScript(() => { window.__fakeClerkSignedOut = true; });
    await page.goto(link(date));
    await expect(page.locator("#sign-in")).toBeVisible();
    await expect(page.locator("#main")).toBeHidden();
    // The sign-in page takes over the address, and the link waits in this tab.
    await expect.poll(() => page.evaluate(key => sessionStorage.getItem(key), LOG_LINK_KEY)).toMatch(/^#log\?/);
    expect(changes).toEqual([]);

    await page.evaluate(() => window.__fakeClerkSignIn());
    await expect(page.locator("#hero")).toBeVisible();
    await expectFilledForm(page, changes);
    expect(await page.evaluate(key => sessionStorage.getItem(key), LOG_LINK_KEY)).toBeNull();

    // Still signed in after a reload, which opens the overview and fills nothing in.
    await page.reload();
    await expect(page.locator("#hero")).toBeVisible();
    await expect(page.locator("#entry-date")).toHaveValue(TODAY);
    await expect(page.locator("#entry-weight")).toHaveValue("");
    await expect(page.locator("#log-sheet")).toBeHidden();
    expect(ops(changes, "save-weight")).toEqual([]);
    await expectClean(page, problems);
  });
});

test.describe("deleting my data", () => {
  const log = seededLog(30);

  test.beforeEach(async ({ store }) => store.seed(USER_ID, log));

  test("needs the word typed, empties the log on the server and this device, and starts afresh", async ({ page, store, changes, problems }) => {
    await page.goto("/#your-data");
    await expect(page.locator("#data-view")).toBeVisible();
    // This device has a copy of the log. Give it the rest of what it can hold
    // of one: a change waiting in the outbox, as another tab leaves it, and
    // logs from before accounts.
    const cached = () => page.evaluate(key => JSON.parse(localStorage.getItem(key))?.log.entries.length ?? 0, logCacheKeyFor(USER_ID));
    await expect.poll(cached).toBe(log.entries.length);
    await page.evaluate(([outboxKey, userId, legacy, own]) => {
      localStorage.setItem(outboxKey, JSON.stringify({ userId, changes: [{ id: "waiting", change: { op: "save-weight", date: "2026-12-13", weight: 79.9 } }] }));
      localStorage.setItem(legacy, JSON.stringify({ entries: [{ date: "2026-01-01", weight: 90 }] }));
      localStorage.setItem(own, JSON.stringify({ entries: [{ date: "2026-01-02", weight: 90 }] }));
    }, [outboxKeyFor(USER_ID), USER_ID, LEGACY_STORAGE_KEY, storageKeyFor(USER_ID)]);
    expect(await outbox(page)).toHaveLength(1);

    await page.locator("#delete-data").click();
    await expect(page.locator("#erase-dialog")).toBeVisible();
    await expect(page.locator("#erase-submit")).toBeDisabled();
    await page.locator("#erase-word").fill(DELETE_WORD.slice(0, -1));
    await expect(page.locator("#erase-submit")).toBeDisabled();
    await page.locator("#erase-word").fill("x" + DELETE_WORD);
    await expect(page.locator("#erase-submit")).toBeDisabled();
    // Nothing is sent before the word is typed.
    expect(ops(changes, "delete-data")).toEqual([]);
    await page.locator("#erase-word").fill(DELETE_WORD);
    await expect(page.locator("#erase-submit")).toBeEnabled();
    await page.locator("#erase-submit").click();

    await expect(page.locator("#erase-dialog")).toBeHidden();
    expect(ops(changes, "delete-data")).toEqual([{ op: "delete-data", confirm: DELETE_WORD }]);
    const after = await stored(store);
    expect(after.entries).toEqual([]);
    expect(after.consent).toBeNull();
    expect(after.imports).toEqual([]);

    // The page asks for agreement again, as for a new account, and none of the old figures show.
    await expect(page.locator("#consent")).toBeVisible();
    await expect(page.locator("#hero")).toBeHidden();
    await expect(page.locator("#consent-agree")).not.toBeChecked();

    // This device holds nothing of the old log: no copy with weigh-ins, no outbox, no older log.
    expect(await cached()).toBe(0);
    expect(await outbox(page)).toEqual([]);
    expect(await page.evaluate(keys => keys.map(key => localStorage.getItem(key)), [outboxKeyFor(USER_ID), LEGACY_STORAGE_KEY, storageKeyFor(USER_ID)])).toEqual([null, null, null]);

    // A reload shows the same, from the server.
    await page.reload();
    await expect(page.locator("#consent")).toBeVisible();
    await expect(page.locator("#hero")).toBeHidden();
    expect(await cached()).toBe(0);
    await expectClean(page, problems);
  });

  test("afterwards, a change made offline is kept on this device again, through a reload", async ({ page, store, network }) => {
    await page.goto("/#your-data");
    await expect(page.locator("#data-view")).toBeVisible();
    await page.locator("#delete-data").click();
    await page.locator("#erase-word").fill(DELETE_WORD);
    await page.locator("#erase-submit").click();
    await expect(page.locator("#consent")).toBeVisible();

    // Offline, agreeing again waits in this device's outbox.
    await network.offline();
    await page.locator("#consent-agree").check();
    await page.locator("#consent-continue").click();
    await expect(page.locator("#consent")).toBeHidden();
    const waiting = [expect.objectContaining({ change: { op: "consent", version: CONSENT_VERSION } })];
    await expect.poll(() => outbox(page)).toEqual(waiting);

    // A reload still has it, and back online it's sent.
    await page.reload();
    await expect(page.locator("#consent")).toBeHidden();
    expect(await outbox(page)).toEqual(waiting);
    expect((await stored(store)).consent).toBeNull();
    await network.online();
    await expect.poll(() => outbox(page)).toEqual([]);
    await expect.poll(async () => (await stored(store)).consent?.version).toBe(CONSENT_VERSION);
  });
});

test.describe("restoring the height and goal from Baseline's own export", () => {
  const consent = { version: CONSENT_VERSION, at: "2026-11-24T09:00:00Z" };
  const units = { weight: "kg", height: "cm" };
  // The backup: three weigh-ins, a height and a goal, as Download everything (JSON) saves them.
  const backup = normalizeState({
    started: true, consent, units, height: 178.5,
    goal: { weight: 75, startDate: day(-40), startWeight: 85, rate: .5, milestones: 10 },
    entries: [{ date: day(-3), weight: 82.4 }, { date: day(-2), weight: 82.1, note: "after a run" }, { date: day(-1), weight: 81.9 }]
  });
  const exportFile = { name: "baseline-export-" + TODAY + ".json", mimeType: "application/json", buffer: Buffer.from(exportJson(backup, new Date(TODAY + "T12:00:00Z"))) };
  // The log's own height and goal, with what happens once it's reached, which an import never replaces.
  const own = { height: 165, goal: { weight: 70, startDate: day(-20), startWeight: 80, rate: null, milestones: 5, stay: "at", stayRange: null } };

  const choose = async page => {
    await page.goto("/#settings");
    await expect(page.locator("#settings-view")).toBeVisible();
    await page.locator("#import-file").setInputFiles(exportFile);
    await expect(page.locator("#import-panel")).toBeVisible();
    await expect(page.locator("#import-summary")).toBeVisible();
  };
  const restoreLines = page => page.locator("#import-restores li");

  test("into an empty log, restores the height and the goal, which the overview then shows", async ({ page, store, changes, problems }) => {
    store.seed(USER_ID, { started: true, consent, units });
    await choose(page);
    await expect(restoreLines(page)).toHaveCount(2);
    await expect(restoreLines(page).nth(0)).toHaveText("Restores your height, 178.5 cm.");
    await expect(restoreLines(page).nth(1)).toHaveText("Restores your goal: 75.0 kg, started " + prettyDate(backup.goal.startDate) + ".");
    // Only waists and the reminder would go unmentioned, and this file has neither.
    await expect(page.locator("#import-warnings li")).toHaveCount(0);
    expect(await numberIn(page.locator("#import-submit"))).toBe(3);
    expect(ops(changes, "set-height")).toEqual([]);

    await page.locator("#import-submit").click();
    await expect(page.locator("#import-panel")).toBeHidden();
    await expect(page.locator("#import-result")).toHaveText("Imported 3 weigh-ins from a Baseline export, and restored your height and goal.");
    await expect.poll(() => ops(changes, "set-goal").length).toBe(1);
    // The weigh-ins go first, then the height and the goal, each as it was exported.
    expect(changes.map(change => change.op).filter(op => ["merge-import", "set-height", "set-goal"].includes(op))).toEqual(["merge-import", "set-height", "set-goal"]);
    expect(ops(changes, "set-height")).toEqual([{ op: "set-height", height: 178.5 }]);
    expect(ops(changes, "set-goal")).toEqual([{ op: "set-goal", goal: backup.goal }]);
    await expect.poll(async () => (await stored(store)).goal).toEqual(backup.goal);
    const log = await stored(store);
    expect(log.height).toBe(178.5);
    // Typed in Baseline, they come back without a source, as they were.
    expect(log.entries).toEqual(backup.entries);
    await expect.poll(() => outbox(page)).toEqual([]);

    // The overview shows the goal's progress, and Settings the height.
    await expect(page.locator("#height-value")).toHaveText("178.5 cm");
    await page.goto("/#overview");
    await expect(page.locator("#goal-progress")).toBeVisible();
    expect(await numberIn(page.locator("#goal-value"))).toBe(75);
    await expectClean(page, problems);
  });

  test("into a log with its own height and goal, keeps them and says so", async ({ page, store, changes, problems }) => {
    store.seed(USER_ID, { started: true, consent, units, ...own });
    await choose(page);
    await expect(restoreLines(page)).toHaveText(["Keeps your height. The file’s isn’t imported.", "Keeps your goal. The file’s isn’t imported."]);
    await page.locator("#import-submit").click();
    await expect(page.locator("#import-panel")).toBeHidden();
    await expect(page.locator("#import-result")).toHaveText("Imported 3 weigh-ins from a Baseline export.");
    expect(ops(changes, "merge-import")).toHaveLength(1);
    expect(ops(changes, "set-height")).toEqual([]);
    expect(ops(changes, "set-goal")).toEqual([]);
    const log = await stored(store);
    expect(log.height).toBe(own.height);
    expect(log.goal).toEqual(own.goal);
    await expectClean(page, problems);
  });

  test("undo removes the import's weigh-ins and leaves the height and goal it restored", async ({ page, store, changes, problems }) => {
    store.seed(USER_ID, { started: true, consent, units });
    await choose(page);
    await page.locator("#import-submit").click();
    await expect(page.locator("#import-panel")).toBeHidden();
    await expect.poll(async () => (await stored(store)).goal).toEqual(backup.goal);
    const [merge] = ops(changes, "merge-import");

    await page.locator('#import-list [data-undo-import="' + merge.batch + '"]').click();
    await expect(page.locator("#undo-import-dialog")).toBeVisible();
    await expect(page.locator("#undo-import-text")).toHaveText("Remove the 3 weigh-ins this import added? Weigh-ins you’ve edited since will stay. Your height and goal stay.");
    await page.locator("#confirm-undo-import").click();
    await expect(page.locator("#undo-import-dialog")).toBeHidden();
    await expect.poll(() => ops(changes, "undo-import")).toEqual([{ op: "undo-import", batch: merge.batch }]);
    await expect.poll(async () => (await stored(store)).entries).toEqual([]);
    const log = await stored(store);
    expect(log.height).toBe(178.5);
    expect(log.goal).toEqual(backup.goal);
    // The page agrees.
    await expect(page.locator("#height-value")).toHaveText("178.5 cm");
    await expect(page.locator("#import-recent")).toBeHidden();
    await expectClean(page, problems);
  });

  test("a file whose weigh-ins are all in the log still restores what the log lacks, and only that", async ({ page, store, changes, problems }) => {
    store.seed(USER_ID, { started: true, consent, units, height: own.height, entries: backup.entries });
    await choose(page);
    await expect(restoreLines(page)).toHaveText(["Keeps your height. The file’s isn’t imported.", "Restores your goal: 75.0 kg, started " + prettyDate(backup.goal.startDate) + "."]);
    await expect(page.locator("#import-status")).toHaveText("Every date in this file is already in your log.");
    await expect(page.locator("#import-submit")).toHaveText("Restore your goal");
    await expect(page.locator("#import-submit")).toBeEnabled();
    await page.locator("#import-submit").click();
    await expect(page.locator("#import-panel")).toBeHidden();
    await expect(page.locator("#import-result")).toHaveText("Restored your goal from a Baseline export.");
    await expect.poll(async () => (await stored(store)).goal).toEqual(backup.goal);
    expect(ops(changes, "merge-import")).toEqual([]);
    expect(ops(changes, "set-height")).toEqual([]);
    expect(ops(changes, "set-goal")).toEqual([{ op: "set-goal", goal: backup.goal }]);
    expect((await stored(store)).height).toBe(own.height);
    await expect(page.locator("#import-recent")).toBeHidden();
    await expectClean(page, problems);
  });

  test("a restore with no weigh-ins to send reads the log first, so a height saved on another device stays", async ({ page, store, changes, problems }) => {
    const log = { started: true, consent, units, entries: backup.entries };
    store.seed(USER_ID, log);
    await choose(page);
    await expect(page.locator("#import-submit")).toHaveText("Restore your height and goal");
    // Another device saves a height after this page read the log.
    store.seed(USER_ID, { ...log, height: 160 });
    await page.locator("#import-submit").click();
    await expect(page.locator("#import-panel")).toBeHidden();
    await expect(page.locator("#import-result")).toHaveText("Restored your goal from a Baseline export.");
    await expect.poll(async () => (await stored(store)).goal).toEqual(backup.goal);
    expect(ops(changes, "set-height")).toEqual([]);
    expect((await stored(store)).height).toBe(160);
    await expect(page.locator("#height-value")).toHaveText("160 cm");
    await expectClean(page, problems);
  });

  test("a part the server turns down isn't reported as restored", async ({ page, store, problems }) => {
    store.seed(USER_ID, { started: true, consent, units });
    await choose(page);
    await page.route("**/api/log", route => {
      if (route.request().method() === "POST" && JSON.parse(route.request().postData()).op === "set-goal") return route.fulfill({ status: 500, body: "{}" });
      return route.fallback();
    });
    await page.locator("#import-submit").click();
    await expect(page.locator("#import-panel")).toBeHidden();
    await expect(page.locator("#import-result")).toHaveText("Imported 3 weigh-ins from a Baseline export, and restored your height. Your goal couldn’t be restored.");
    // The goal's own message offers to try again, and the log has no goal.
    await expect(page.locator("#toast")).toContainText("Couldn’t save that change.");
    await expect(page.locator("#toast button", { hasText: "Try again" })).toBeVisible();
    expect((await stored(store)).height).toBe(178.5);
    expect((await stored(store)).goal).toBeNull();
    await page.goto("/#overview");
    await expect(page.locator("#goal-progress")).toBeHidden();
    expect(await violations(page)).toEqual([]);
    expect(problems.errors).toEqual([]);
  });

  test("a height set while the import is on its way is not overwritten", async ({ page, store, changes, problems }) => {
    store.seed(USER_ID, { started: true, consent, units });
    await choose(page);
    await expect(restoreLines(page).first()).toHaveText("Restores your height, 178.5 cm.");
    // The weigh-ins are held back until the height has been typed.
    let release;
    const released = new Promise(resolve => { release = resolve; });
    await page.route("**/api/log", async route => {
      if (route.request().method() === "POST" && JSON.parse(route.request().postData()).op === "merge-import") await released;
      await route.fallback();
    });
    await page.locator("#import-submit").click();
    await expect(page.locator("#import-submit")).toHaveText("Importing…");
    await page.locator("#height-label").click();
    await expect(page.locator("#profile-dialog")).toBeVisible();
    await page.locator("#profile-height").fill("170");
    await page.locator("#profile-form [type=submit]").click();
    await expect(page.locator("#profile-dialog")).toBeHidden();
    release();
    await expect(page.locator("#import-panel")).toBeHidden();
    await expect(page.locator("#import-result")).toHaveText("Imported 3 weigh-ins from a Baseline export, and restored your goal.");
    await expect.poll(async () => (await stored(store)).goal).toEqual(backup.goal);
    await expect.poll(async () => (await stored(store)).height).toBe(170);
    expect(ops(changes, "set-height")).toEqual([{ op: "set-height", height: 170 }]);
    await expect(page.locator("#height-value")).toHaveText("170 cm");
    await expectClean(page, problems);
  });

  test("a goal whose target rate is over today's cap is restored without it, and the preview says so", async ({ page, store, changes, problems }) => {
    store.seed(USER_ID, { started: true, consent, units: { weight: "lb", height: "ft" } });
    // 1.5 kg a week, saved before the cap, which for a start of 85 kg is 1.275.
    const fast = { ...backup.goal, rate: 1.5 };
    const file = { ...exportFile, buffer: Buffer.from(exportJson(normalizeState({ ...backup, goal: fast }), new Date(TODAY + "T12:00:00Z"))) };
    await page.goto("/#settings");
    await expect(page.locator("#settings-view")).toBeVisible();
    await page.locator("#import-file").setInputFiles(file);
    await expect(page.locator("#import-summary")).toBeVisible();
    // In the account's units: feet and inches, and pounds.
    await expect(restoreLines(page)).toHaveText(["Restores your height, 5 ft 10.3 in.",
      "Restores your goal: 165.3 lb, started " + prettyDate(fast.startDate) + ". Its target rate of 3.31 lb a week is faster than Baseline now saves, so the goal is restored without one."]);
    await page.locator("#import-submit").click();
    await expect(page.locator("#import-panel")).toBeHidden();
    await expect.poll(async () => (await stored(store)).goal).toEqual({ ...fast, rate: null });
    expect(ops(changes, "set-goal")).toEqual([{ op: "set-goal", goal: { ...fast, rate: null } }]);
    await expectClean(page, problems);
  });

  test("two exports chosen together restore neither, and say to import one on its own", async ({ page, store, changes, problems }) => {
    store.seed(USER_ID, { started: true, consent, units });
    const second = { ...exportFile, name: "older.json", buffer: Buffer.from(exportJson(normalizeState({ ...backup, entries: [{ date: day(-5), weight: 83 }] }), new Date(TODAY + "T12:00:00Z"))) };
    await page.goto("/#settings");
    await expect(page.locator("#settings-view")).toBeVisible();
    await page.locator("#import-file").setInputFiles([exportFile, second]);
    await expect(page.locator("#import-summary")).toBeVisible();
    await expect(restoreLines(page)).toHaveCount(0);
    await expect(page.locator("#import-warnings li")).toHaveText(["A height, a goal, waist measurements and past goals are restored only from one export at a time. To restore them, import one file on its own."]);
    await page.locator("#import-submit").click();
    await expect(page.locator("#import-panel")).toBeHidden();
    await expect(page.locator("#import-result")).toHaveText("Imported 4 weigh-ins from a Baseline export.");
    expect(ops(changes, "set-height")).toEqual([]);
    expect(ops(changes, "set-goal")).toEqual([]);
    const log = await stored(store);
    expect(log.height).toBeNull();
    expect(log.goal).toBeNull();
    await expectClean(page, problems);
  });
});

test.describe("restoring waist measurements and the body fat formula from Baseline's own export", () => {
  const consent = { version: CONSENT_VERSION, at: "2026-11-24T09:00:00Z" };
  const units = { weight: "kg", height: "cm" };
  // A log with weigh-ins on each of the last 20 days, four waists among them
  // and the formula, so the body fat card has figures and a history.
  const entries = Array.from({ length: 20 }, (_, index) => ({ date: day(index - 20), weight: Math.round((84 - index * .1) * 100) / 100 }));
  const waists = [{ date: day(-18), waist: 92.4 }, { date: day(-12), waist: 91.8 }, { date: day(-6), waist: 91.13 }, { date: day(-1), waist: 90.5 }];
  const backup = normalizeState({ started: true, consent, units, height: 178.5, sex: "male", goal: { weight: 75, startDate: day(-20), startWeight: 84, rate: .5, milestones: 10 }, entries, waists });
  const exportFile = (log = backup) => ({ name: "baseline-export-" + TODAY + ".json", mimeType: "application/json", buffer: Buffer.from(exportJson(log, new Date(TODAY + "T12:00:00Z"))) });
  const waistRows = page => page.locator("#waist-rows tr");
  const restoreLines = page => page.locator("#import-restores li");
  const choose = async (page, file = exportFile()) => {
    await page.goto("/#settings");
    await expect(page.locator("#settings-view")).toBeVisible();
    await page.locator("#import-file").setInputFiles(file);
    await expect(page.locator("#import-summary")).toBeVisible();
  };
  // What the body fat card shows: the overview's figure, the section's
  // figures, and the dates and waists in its table.
  const bodyFatCard = async page => {
    await page.goto("/#overview");
    await expect(page.locator("#body-fat")).toBeVisible();
    await expect(page.locator("#fat-figures")).toBeVisible();
    return {
      value: await page.locator("#fat-value").textContent(),
      figures: await page.locator("#fat-figures").innerText(),
      rows: await waistRows(page).evaluateAll(rows => rows.map(row => row.dataset.waistEdit + " " + row.innerText.replace(/\s+/g, " ").trim()))
    };
  };

  test("export, delete the data, import the file: every weigh-in, the height, the goal, every waist and the formula come back, and undo takes the waists", async ({ page, store, changes, problems }) => {
    store.seed(USER_ID, backup);
    const before = await bodyFatCard(page);
    expect(before.rows).toHaveLength(4);
    expect(before.value).toMatch(/%$/);

    // Download everything (JSON), as the user would.
    await page.goto("/#your-data");
    await expect(page.locator("#data-view")).toBeVisible();
    const downloading = page.waitForEvent("download");
    await page.locator("#download-json").click();
    const file = await readFile(await (await downloading).path());

    // Delete my data.
    await page.locator("#delete-data").click();
    await page.locator("#erase-word").fill(DELETE_WORD);
    await page.locator("#erase-submit").click();
    await expect(page.locator("#erase-dialog")).toBeHidden();
    await expect.poll(async () => (await stored(store)).entries).toEqual([]);
    // Deleting withdraws the agreement, so agree again first.
    await expect(page.locator("#consent")).toBeVisible();
    await page.locator("#consent-agree").check();
    await page.locator("#consent-continue").click();
    await expect.poll(async () => (await stored(store)).consent).not.toBeNull();
    const emptied = await stored(store);
    expect([emptied.waists, emptied.sex, emptied.height, emptied.goal]).toEqual([[], null, null, null]);

    // Import the file.
    await choose(page, { name: "baseline-export-" + TODAY + ".json", mimeType: "application/json", buffer: file });
    await expect(restoreLines(page)).toHaveText([
      "Restores your height, 178.5 cm.",
      "Restores your goal: 75.0 kg, started " + prettyDate(backup.goal.startDate) + ".",
      "Restores 4 waist measurements, the latest 90.5 cm on " + prettyDate(day(-1)) + ", and the male body fat formula."
    ]);
    await expect(page.locator("#import-warnings li")).toHaveCount(0);
    await expect(page.locator("#import-submit")).toHaveText("Import 20 weigh-ins and 4 waist measurements");
    await page.locator("#import-submit").click();
    await expect(page.locator("#import-panel")).toBeHidden();
    await expect(page.locator("#import-result")).toHaveText("Imported 20 weigh-ins and 4 waist measurements from a Baseline export, and restored your height and goal.");
    // The weigh-ins go first, then the waists under the same batch.
    const [merge] = ops(changes, "merge-import");
    expect(ops(changes, "merge-waists")).toEqual([{ op: "merge-waists", batch: merge.batch, source: "baseline", waists, sex: "male" }]);
    expect(changes.map(change => change.op).filter(op => op.startsWith("merge-"))).toEqual(["merge-import", "merge-waists"]);
    await expect.poll(async () => (await stored(store)).goal).toEqual(backup.goal);
    const restored = await stored(store);
    expect(restored.entries).toEqual(backup.entries);
    expect(restored.waists).toEqual(backup.waists);
    expect(restored.sex).toBe("male");
    expect(restored.height).toBe(178.5);

    // The body fat card shows the same figures and history as before.
    expect(await bodyFatCard(page)).toEqual(before);

    // Recent imports counts both, and undo removes both, keeping the formula, height and goal.
    await page.goto("/#settings");
    const undo = page.locator('#import-list [data-undo-import="' + merge.batch + '"]');
    await expect(page.locator("#import-list li")).toContainText("20 weigh-ins and 4 waist measurements");
    await undo.click();
    await expect(page.locator("#undo-import-text")).toHaveText("Remove the 20 weigh-ins and 4 waist measurements this import added? Weigh-ins and waist measurements you’ve edited since will stay. Your height and goal stay.");
    await page.locator("#confirm-undo-import").click();
    await expect(page.locator("#undo-import-dialog")).toBeHidden();
    await expect(page.locator("#toast")).toContainText("Import undone. 20 weigh-ins and 4 waist measurements removed.");
    const undone = await stored(store);
    expect([undone.entries, undone.waists]).toEqual([[], []]);
    expect([undone.sex, undone.height, undone.goal]).toEqual(["male", 178.5, backup.goal]);
    await expect(page.locator("#import-recent")).toBeHidden();
    await expectClean(page, problems);
  });

  test("a waist or formula the log has is never changed, a waist saved since stays after undo, and the preview says what it keeps", async ({ page, store, changes, problems }) => {
    // The log has the weigh-ins, one of the waists with its own value, and its own formula.
    store.seed(USER_ID, { started: true, consent, units, sex: "female", entries, waists: [{ date: day(-12), waist: 80 }] });
    await choose(page);
    await expect(restoreLines(page)).toHaveText([
      "Restores your height, 178.5 cm.",
      "Restores your goal: 75.0 kg, started " + prettyDate(backup.goal.startDate) + ".",
      "Restores 3 waist measurements, the latest 90.5 cm on " + prettyDate(day(-1)) + ".",
      "Keeps your waist measurement on 1 date. The file’s isn’t imported."
    ]);
    await expect(page.locator("#import-status")).toHaveText("Every date in this file is already in your log.");
    // Every weigh-in is in the log, and the waists still come back.
    await expect(page.locator("#import-submit")).toHaveText("Restore your height, goal and waist measurements");
    await page.locator("#import-submit").click();
    await expect(page.locator("#import-panel")).toBeHidden();
    await expect(page.locator("#import-result")).toHaveText("Imported 3 waist measurements from a Baseline export, and restored your height and goal.");
    expect(ops(changes, "merge-import")).toEqual([]);
    const [merge] = ops(changes, "merge-waists");
    expect(merge.waists.map(item => item.date)).toEqual([day(-18), day(-6), day(-1)]);
    expect(merge.sex).toBeUndefined();
    let log = await stored(store);
    expect(log.sex).toBe("female");
    expect(log.waists.find(item => item.date === day(-12)).waist).toBe(80);
    expect(log.waists).toHaveLength(4);

    // Edit one imported waist: saving it again takes it out of the import.
    await page.goto("/#overview");
    await expect(page.locator("#body-fat")).toBeVisible();
    await page.locator('#waist-rows button[data-waist-edit="' + day(-6) + '"]').click();
    await expect(page.locator("#waist-dialog")).toBeVisible();
    await page.locator("#waist-size").fill("91");
    await page.locator("#save-waist").click();
    await expect(page.locator("#waist-dialog")).toBeHidden();
    await expect.poll(async () => (await stored(store)).waists.find(item => item.date === day(-6)).waist).toBe(91);

    // The import is listed with what's left, and undo removes only that.
    await page.goto("/#settings");
    await expect(page.locator("#import-list li")).toContainText("2 waist measurements");
    await page.locator('#import-list [data-undo-import="' + merge.batch + '"]').click();
    await expect(page.locator("#undo-import-text")).toHaveText("Remove the 2 waist measurements this import added? Waist measurements you’ve edited since will stay. Your height and goal stay.");
    await page.locator("#confirm-undo-import").click();
    await expect(page.locator("#toast")).toContainText("Import undone. 2 waist measurements removed.");
    log = await stored(store);
    expect(log.waists).toEqual([{ date: day(-12), waist: 80 }, { date: day(-6), waist: 91 }]);
    expect(log.sex).toBe("female");
    expect(log.entries).toEqual(backup.entries);
    await expectClean(page, problems);
  });

  test("waists dated after today, or that Baseline can't save, are left out with a warning", async ({ page, store, changes, problems }) => {
    store.seed(USER_ID, { started: true, consent, units, entries });
    const raw = JSON.parse(exportJson(backup, new Date(TODAY + "T12:00:00Z")));
    raw.waists = [...raw.waists, { date: day(2), waistCm: 90 }, { date: day(-3), waistCm: 5 }];
    await choose(page, { name: "edited.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(raw)) });
    await expect(page.locator("#import-warnings li")).toHaveText([
      "1 waist measurement in the file isn’t one Baseline can save, so it isn’t restored.",
      "1 waist measurement is dated after today, so it isn’t restored."
    ]);
    await expect(restoreLines(page).nth(2)).toHaveText("Restores 4 waist measurements, the latest 90.5 cm on " + prettyDate(day(-1)) + ", and the male body fat formula.");
    await page.locator("#import-submit").click();
    await expect(page.locator("#import-panel")).toBeHidden();
    expect(ops(changes, "merge-waists").flatMap(change => change.waists)).toEqual(waists);
    await expect.poll(async () => (await stored(store)).waists).toEqual(waists);
    await expectClean(page, problems);
  });
});

test.describe("restoring past goals from Baseline's own export", () => {
  const consent = { version: CONSENT_VERSION, at: "2026-11-24T09:00:00Z" };
  const units = { weight: "kg", height: "cm" };
  // 150 days down from 95 to 80 kg, through today.
  const entries = Array.from({ length: 151 }, (_, index) => {
    const back = 150 - index;
    return { date: day(-back), weight: Math.round((80 + back * .1 + (back % 3 === 0 ? .3 : 0)) * 100) / 100 };
  });
  // Two goals moved on from with "Start a new goal", each reached before it
  // ended, and the goal after them. The first has a target rate from before
  // the cap, which for a start of 95 kg is well under 2.5 kg a week.
  const first = { id: "goal-first", weight: 88, startDate: day(-150), startWeight: 95, rate: 2.5, milestones: 2, stay: "at", stayRange: null, endDate: day(-60) };
  const second = { id: "goal-second", weight: 84, startDate: day(-60), startWeight: 86, rate: .5, milestones: 4, stay: "around", stayRange: 1, endDate: day(-20) };
  const backup = normalizeState({ started: true, consent, units, goal: { weight: 78, startDate: day(-20), startWeight: 82, rate: null, milestones: 4 }, pastGoals: [first, second], entries });
  const exportOf = log => ({ name: "baseline-export-" + TODAY + ".json", mimeType: "application/json", buffer: Buffer.from(exportJson(log, new Date(TODAY + "T12:00:00Z"))) });
  // The file as an edit of the export: `edit` changes its parsed JSON.
  const editedExport = edit => {
    const raw = JSON.parse(exportJson(backup, new Date(TODAY + "T12:00:00Z")));
    edit(raw);
    return { name: "edited.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(raw)) };
  };
  // A past goal as the export writes it.
  const exported = item => ({
    id: item.id, weightKg: item.weight, startDate: item.startDate, startWeightKg: item.startWeight, rateKgPerWeek: item.rate, milestones: item.milestones,
    stay: item.stay ?? null, stayRangeKg: item.stayRange ?? null, endDate: item.endDate
  });
  // "… and your goal of 88.0 kg.", the end of the note on the month, week and
  // year each past goal was reached. The goal now is 78 kg, so only a past
  // goal can make either.
  const reachedNotes = [first, second].map(item => "your goal of " + formatWeight(item.weight, "kg") + ".");
  const restoreLines = page => page.locator("#import-restores li");
  const merges = changes => changes.filter(change => change.op.startsWith("merge-") || change.op === "set-goal").map(change => change.op);
  const choose = async (page, file = exportOf(backup)) => {
    await page.goto("/#settings");
    await expect(page.locator("#settings-view")).toBeVisible();
    await page.locator("#import-file").setInputFiles(file);
    await expect(page.locator("#import-panel")).toBeVisible();
    await expect(page.locator("#import-summary")).toBeVisible();
  };
  // Every note on the monthly, weekly and yearly summaries, once each past
  // goal's "Reached …" note shows on each.
  const summaryNotes = async page => {
    const notes = [];
    for (const [hash, list] of [["#monthly-summary", "#month-list"], ["#weekly-summary", "#week-list"], ["#yearly-summary", "#year-list"]]) {
      await page.goto("/" + hash);
      const shown = page.locator(list + " .month-note");
      for (const note of reachedNotes) await expect(shown.filter({ hasText: note })).toHaveCount(1);
      notes.push(await shown.allInnerTexts());
    }
    return notes;
  };
  // The printout of the monthly summary, with window.print stubbed (see print.spec.mjs).
  const printout = async page => {
    await page.goto("/#monthly-summary");
    await expect(page.locator("#months")).toBeVisible();
    await page.locator("#print-months").click();
    for (const note of reachedNotes) await expect(page.locator("#print-summary")).toContainText(note);
    return (await page.locator("#print-summary").textContent()).replace(/\s+/g, " ");
  };

  test("export, delete the data, import the file: the past goals come back as they were, and the summaries and printout say again they were reached", async ({ page, store, changes, problems }) => {
    // Each past goal was reached before it ended.
    const readings = calculateTrend(entries, TODAY).readings;
    for (const item of [first, second]) expect(goalReachedOn(item, readings) < item.endDate).toBe(true);
    await page.addInitScript(() => { window.print = () => {}; });
    store.seed(USER_ID, backup);
    const notes = await summaryNotes(page);
    const printed = await printout(page);

    // Download everything (JSON), as the user would.
    await page.goto("/#your-data");
    await expect(page.locator("#data-view")).toBeVisible();
    const downloading = page.waitForEvent("download");
    await page.locator("#download-json").click();
    const file = await readFile(await (await downloading).path());
    expect(JSON.parse(file.toString()).pastGoals).toEqual([first, second].map(exported));

    // Delete my data, and agree again.
    await page.locator("#delete-data").click();
    await page.locator("#erase-word").fill(DELETE_WORD);
    await page.locator("#erase-submit").click();
    await expect(page.locator("#erase-dialog")).toBeHidden();
    await expect(page.locator("#consent")).toBeVisible();
    await page.locator("#consent-agree").check();
    await page.locator("#consent-continue").click();
    await expect.poll(async () => (await stored(store)).consent).not.toBeNull();
    const emptied = await stored(store);
    expect([emptied.entries, emptied.goal, emptied.pastGoals]).toEqual([[], null, []]);

    // Import the file.
    await choose(page, { name: "baseline-export-" + TODAY + ".json", mimeType: "application/json", buffer: file });
    await expect(restoreLines(page)).toHaveText([
      "Restores your goal: 78.0 kg, started " + prettyDate(day(-20)) + ".",
      "Restores 2 past goals, the latest 84.0 kg, ended " + prettyDate(second.endDate) + "."
    ]);
    await expect(page.locator("#import-warnings li")).toHaveCount(0);
    await expect(page.locator("#import-submit")).toHaveText("Import 151 weigh-ins and 2 past goals");
    expect(ops(changes, "merge-past-goals")).toEqual([]);
    await page.locator("#import-submit").click();
    await expect(page.locator("#import-panel")).toBeHidden();
    await expect(page.locator("#import-result")).toHaveText("Imported 151 weigh-ins from a Baseline export, and restored your goal and 2 past goals.");

    // The weigh-ins go first, then the goal, then the past goals under the
    // weigh-ins' batch, each as it was exported, the old rate included.
    await expect.poll(() => ops(changes, "merge-past-goals").length).toBe(1);
    expect(merges(changes)).toEqual(["merge-import", "set-goal", "merge-past-goals"]);
    const [merge] = ops(changes, "merge-import");
    expect(ops(changes, "set-goal")).toEqual([{ op: "set-goal", goal: backup.goal }]);
    expect(ops(changes, "merge-past-goals")).toEqual([{ op: "merge-past-goals", batch: merge.batch, source: "baseline", pastGoals: [first, second] }]);
    const restored = await stored(store);
    expect(restored.pastGoals).toEqual([first, second]);
    expect(restored.goal).toEqual(backup.goal);
    expect(restored.entries).toEqual(backup.entries);
    expect(restored.imports).toEqual([expect.objectContaining({ id: merge.batch, source: "baseline", count: 151, waists: 0, pastGoals: 2 })]);
    await expect(page.locator("#import-list li")).toContainText("151 weigh-ins and 2 past goals");
    await expect.poll(() => outbox(page)).toEqual([]);

    // The summaries and the printout say what they said before.
    expect(await summaryNotes(page)).toEqual(notes);
    expect(await printout(page)).toBe(printed);
    await expectClean(page, problems);
  });

  test("importing the same file again restores no past goal a second time", async ({ page, store, changes, problems }) => {
    store.seed(USER_ID, { started: true, consent, units });
    await choose(page);
    await page.locator("#import-submit").click();
    await expect(page.locator("#import-panel")).toBeHidden();
    await expect.poll(async () => (await stored(store)).pastGoals).toEqual([first, second]);
    expect(ops(changes, "merge-past-goals")).toHaveLength(1);

    await choose(page);
    await expect(restoreLines(page)).toHaveText(["Keeps your goal. The file’s isn’t imported.", "Keeps 2 past goals your log already has."]);
    await expect(page.locator("#import-warnings li")).toHaveCount(0);
    await expect(page.locator("#import-status")).toHaveText("Every date in this file is already in your log.");
    await expect(page.locator("#import-submit")).toHaveText("Nothing to import");
    await expect(page.locator("#import-submit")).toBeDisabled();
    expect(ops(changes, "merge-past-goals")).toHaveLength(1);
    expect((await stored(store)).pastGoals).toEqual([first, second]);
    await expectClean(page, problems);
  });

  test("a log that has the file's past goals takes only its new weigh-ins", async ({ page, store, changes, problems }) => {
    store.seed(USER_ID, { ...backup, entries: entries.slice(0, -3) });
    await choose(page);
    await expect(restoreLines(page)).toHaveText(["Keeps your goal. The file’s isn’t imported.", "Keeps 2 past goals your log already has."]);
    await expect(page.locator("#import-submit")).toHaveText("Import 3 weigh-ins");
    await page.locator("#import-submit").click();
    await expect(page.locator("#import-panel")).toBeHidden();
    await expect(page.locator("#import-result")).toHaveText("Imported 3 weigh-ins from a Baseline export.");
    expect(merges(changes)).toEqual(["merge-import"]);
    const log = await stored(store);
    expect(log.pastGoals).toEqual([first, second]);
    expect(log.entries).toEqual(backup.entries);
    expect(log.imports).toEqual([expect.objectContaining({ count: 3, pastGoals: 0 })]);
    await expectClean(page, problems);
  });

  // A past goal the log had before the import, which ended as the file's first started.
  const own = { id: "goal-own", weight: 97, startDate: day(-200), startWeight: 100, rate: .5, milestones: 3, stay: null, stayRange: null, endDate: day(-150) };

  test("undo from Recent imports removes the past goals it restored, and leaves the log's own", async ({ page, store, changes, problems }) => {
    store.seed(USER_ID, { ...backup, pastGoals: [own] });
    await choose(page);
    await expect(restoreLines(page)).toHaveText([
      "Keeps your goal. The file’s isn’t imported.",
      "Restores 2 past goals, the latest 84.0 kg, ended " + prettyDate(second.endDate) + "."
    ]);
    await expect(page.locator("#import-status")).toHaveText("Every date in this file is already in your log.");
    await expect(page.locator("#import-submit")).toHaveText("Restore your past goals");
    await page.locator("#import-submit").click();
    await expect(page.locator("#import-panel")).toBeHidden();
    await expect(page.locator("#import-result")).toHaveText("Restored your 2 past goals from a Baseline export.");
    // Nothing but the past goals was sent, under a batch of their own.
    expect(merges(changes)).toEqual(["merge-past-goals"]);
    const [merge] = ops(changes, "merge-past-goals");
    expect(merge).toEqual({ op: "merge-past-goals", batch: expect.any(String), source: "baseline", pastGoals: [first, second] });
    await expect.poll(async () => (await stored(store)).pastGoals).toEqual([own, first, second]);
    expect((await stored(store)).imports).toEqual([expect.objectContaining({ id: merge.batch, count: 0, waists: 0, pastGoals: 2 })]);

    // Recent imports lists it by its past goals, and undo removes them.
    await expect(page.locator("#import-list li")).toHaveCount(1);
    await expect(page.locator("#import-list li")).toContainText("2 past goals · imported");
    await page.locator('#import-list [data-undo-import="' + merge.batch + '"]').click();
    await expect(page.locator("#undo-import-dialog")).toBeVisible();
    await expect(page.locator("#undo-import-text")).toHaveText("Remove the 2 past goals this import added?");
    await page.locator("#confirm-undo-import").click();
    await expect(page.locator("#undo-import-dialog")).toBeHidden();
    await expect(page.locator("#toast")).toContainText("Import undone. 2 past goals removed.");
    expect(ops(changes, "undo-import")).toEqual([{ op: "undo-import", batch: merge.batch }]);
    const log = await stored(store);
    expect(log.pastGoals).toEqual([own]);
    expect(log.goal).toEqual(backup.goal);
    expect(log.entries).toEqual(backup.entries);
    expect(log.imports).toEqual([]);
    await expect(page.locator("#import-recent")).toBeHidden();

    // The summaries no longer say the file's past goals were reached.
    await page.goto("/#monthly-summary");
    await expect(page.locator("#month-list > li").first()).toBeVisible();
    for (const note of reachedNotes) await expect(page.locator("#month-list .month-note").filter({ hasText: note })).toHaveCount(0);
    await expectClean(page, problems);
  });

  test("Undo in the import's message removes its weigh-ins and past goals, and the goal it restored stays", async ({ page, store, changes, problems }) => {
    store.seed(USER_ID, { started: true, consent, units, pastGoals: [own] });
    await choose(page);
    await expect(restoreLines(page)).toHaveText([
      "Restores your goal: 78.0 kg, started " + prettyDate(day(-20)) + ".",
      "Restores 2 past goals, the latest 84.0 kg, ended " + prettyDate(second.endDate) + "."
    ]);
    await page.locator("#import-submit").click();
    await expect(page.locator("#import-panel")).toBeHidden();
    await expect(page.locator("#toast")).toContainText("Imported 151 weigh-ins from a Baseline export, and restored your goal and 2 past goals.");
    await expect.poll(async () => (await stored(store)).pastGoals).toEqual([own, first, second]);
    expect(merges(changes)).toEqual(["merge-import", "set-goal", "merge-past-goals"]);
    const [merge] = ops(changes, "merge-import");

    await page.locator("#toast-actions").getByRole("button", { name: "Undo" }).click();
    await expect(page.locator("#toast")).toContainText("Import undone. 151 weigh-ins and 2 past goals removed. Your goal stays.");
    expect(ops(changes, "undo-import")).toEqual([{ op: "undo-import", batch: merge.batch }]);
    const log = await stored(store);
    expect([log.entries, log.pastGoals, log.goal]).toEqual([[], [own], backup.goal]);
    await expect(page.locator("#import-recent")).toBeHidden();
    await expectClean(page, problems);
  });

  // An export from before Baseline kept past goals, and one with none.
  for (const [name, edit] of [["without pastGoals", raw => { delete raw.pastGoals; }], ["with no past goals", raw => { raw.pastGoals = []; }]]) {
    test("an export " + name + " imports as it did before", async ({ page, store, changes, problems }) => {
      store.seed(USER_ID, { started: true, consent, units });
      await choose(page, editedExport(edit));
      await expect(restoreLines(page)).toHaveText(["Restores your goal: 78.0 kg, started " + prettyDate(day(-20)) + "."]);
      await expect(page.locator("#import-warnings li")).toHaveCount(0);
      await expect(page.locator("#import-submit")).toHaveText("Import 151 weigh-ins");
      await page.locator("#import-submit").click();
      await expect(page.locator("#import-panel")).toBeHidden();
      await expect(page.locator("#import-result")).toHaveText("Imported 151 weigh-ins from a Baseline export, and restored your goal.");
      await expect.poll(async () => (await stored(store)).goal).toEqual(backup.goal);
      expect(merges(changes)).toEqual(["merge-import", "set-goal"]);
      const log = await stored(store);
      expect(log.pastGoals).toEqual([]);
      expect(log.imports).toEqual([expect.objectContaining({ count: 151, pastGoals: 0 })]);
      await expect(page.locator("#import-list li")).toContainText("151 weigh-ins · imported");
      await expectClean(page, problems);
    });
  }

  test("past goals that would overlap the log's goals, or end after today, are left out with a warning, and one with a rate over today's cap keeps it", async ({ page, store, changes, problems }) => {
    // The log has the goal, a past goal of its own, and every weigh-in.
    const mine = { id: "goal-mine", weight: 85, startDate: day(-70), startWeight: 87, rate: .5, milestones: 2, stay: null, stayRange: null, endDate: day(-40) };
    store.seed(USER_ID, { ...backup, pastGoals: [mine] });
    // 2.5 kg a week, saved before the cap, which for a start of 84 kg is about half that.
    const fast = { id: "goal-fast", weight: 80, startDate: day(-150), startWeight: 84, rate: 2.5, milestones: 2, stay: null, stayRange: null, endDate: day(-70) };
    // One overlaps the log's past goal, one the log's goal, and one ends after today.
    const overlapsMine = { id: "goal-clash", weight: 83, startDate: day(-50), startWeight: 85, rate: .5, milestones: 2, stay: null, stayRange: null, endDate: day(-30) };
    const overlapsGoal = { id: "goal-late", weight: 81, startDate: day(-30), startWeight: 83, rate: .5, milestones: 2, stay: null, stayRange: null, endDate: day(-10) };
    const later = { id: "goal-later", weight: 81, startDate: day(-5), startWeight: 82, rate: .5, milestones: 2, stay: null, stayRange: null, endDate: day(2) };
    await choose(page, editedExport(raw => { raw.pastGoals = [fast, overlapsMine, mine, overlapsGoal, later].map(exported); }));
    await expect(page.locator("#import-warnings li")).toHaveText([
      "1 past goal ends after today, so it isn’t restored.",
      "2 past goals in the file would overlap other goals, so they aren’t restored."
    ]);
    await expect(restoreLines(page)).toHaveText([
      "Keeps your goal. The file’s isn’t imported.",
      "Restores 1 past goal, 80.0 kg, ended " + prettyDate(fast.endDate) + ".",
      "Keeps 1 past goal your log already has."
    ]);
    await expect(page.locator("#import-submit")).toHaveText("Restore your past goal");
    await page.locator("#import-submit").click();
    await expect(page.locator("#import-panel")).toBeHidden();
    await expect(page.locator("#import-result")).toHaveText("Restored your 1 past goal from a Baseline export.");
    await expect.poll(() => ops(changes, "merge-past-goals").length).toBe(1);
    expect(ops(changes, "merge-past-goals")[0].pastGoals).toEqual([fast]);
    const log = await stored(store);
    expect(log.pastGoals).toEqual([fast, mine]);
    expect(log.pastGoals[0].rate).toBe(2.5);
    expect(log.goal).toEqual(backup.goal);
    await expectClean(page, problems);
  });

  test("into a log without a goal, a past goal that would overlap the goal the file restores is left out", async ({ page, store, changes, problems }) => {
    store.seed(USER_ID, { started: true, consent, units });
    const overlapsGoal = { id: "goal-late", weight: 81, startDate: day(-30), startWeight: 83, rate: .5, milestones: 2, stay: null, stayRange: null, endDate: day(-10) };
    await choose(page, editedExport(raw => { raw.pastGoals.push(exported(overlapsGoal)); }));
    await expect(page.locator("#import-warnings li")).toHaveText(["1 past goal in the file would overlap another goal, so it isn’t restored."]);
    await expect(restoreLines(page)).toHaveText([
      "Restores your goal: 78.0 kg, started " + prettyDate(day(-20)) + ".",
      "Restores 2 past goals, the latest 84.0 kg, ended " + prettyDate(second.endDate) + "."
    ]);
    await page.locator("#import-submit").click();
    await expect(page.locator("#import-panel")).toBeHidden();
    await expect.poll(() => ops(changes, "merge-past-goals").length).toBe(1);
    expect(ops(changes, "merge-past-goals")[0].pastGoals).toEqual([first, second]);
    const log = await stored(store);
    expect(log.pastGoals).toEqual([first, second]);
    expect(log.goal).toEqual(backup.goal);
    await expectClean(page, problems);
  });

  test("a past goals part that fails can be tried again, and the goal the import restored isn't made twice", async ({ page, store, changes, problems }) => {
    store.seed(USER_ID, { started: true, consent, units });
    await choose(page);
    let refuse = true;
    await page.route("**/api/log", route => {
      if (refuse && route.request().method() === "POST" && JSON.parse(route.request().postData()).op === "merge-past-goals") {
        refuse = false;
        return route.fulfill({ status: 500, body: "{}" });
      }
      return route.fallback();
    });
    await page.locator("#import-submit").click();
    await expect(page.locator("#import-submit")).toHaveText("Try again");
    // The panel says what's in already: the weigh-ins, and the goal.
    await expect(page.locator("#import-status")).toContainText("151 of 151 weigh-ins are in your log, and Recent imports can undo them. Your goal is restored.");
    await expect.poll(async () => (await stored(store)).goal).toEqual(backup.goal);
    expect((await stored(store)).pastGoals).toEqual([]);
    await page.locator("#import-submit").click();
    await expect(page.locator("#import-panel")).toBeHidden();
    await expect(page.locator("#import-result")).toHaveText("Imported 151 weigh-ins from a Baseline export, and restored your goal and 2 past goals.");
    expect((await stored(store)).pastGoals).toEqual([first, second]);
    expect(merges(changes)).toEqual(["merge-import", "set-goal", "merge-past-goals"]);
    expect(problems.errors).toEqual([]);
  });

  test("undoing an import whose past goals failed closes its panel, so Try again can't start the batch again", async ({ page, store, problems }) => {
    store.seed(USER_ID, { started: true, consent, units });
    await choose(page);
    await page.route("**/api/log", route => {
      if (route.request().method() === "POST" && JSON.parse(route.request().postData()).op === "merge-past-goals") return route.fulfill({ status: 500, body: "{}" });
      return route.fallback();
    });
    await page.locator("#import-submit").click();
    await expect(page.locator("#import-submit")).toHaveText("Try again");
    await page.locator("#import-list [data-undo-import]").click();
    await expect(page.locator("#undo-import-text")).toHaveText("Remove the 151 weigh-ins this import added? Weigh-ins you’ve edited since will stay. Your goal stays.");
    await page.locator("#confirm-undo-import").click();
    await expect(page.locator("#toast")).toContainText("Import undone. 151 weigh-ins removed. Your goal stays.");
    await expect(page.locator("#import-panel")).toBeHidden();
    await expect(page.locator("#import-recent")).toBeHidden();
    const log = await stored(store);
    expect([log.entries, log.pastGoals, log.goal]).toEqual([[], [], backup.goal]);
    expect(problems.errors).toEqual([]);
  });

  test("past goals the server leaves out are counted in the result line", async ({ page, store, problems }) => {
    store.seed(USER_ID, { started: true, consent, units });
    await choose(page);
    // As if the second past goal's ID were another account's: only the first reaches the store.
    await page.route("**/api/log", route => {
      const body = route.request().method() === "POST" && JSON.parse(route.request().postData());
      if (body?.op === "merge-past-goals") return route.fallback({ postData: JSON.stringify({ ...body, pastGoals: body.pastGoals.slice(0, 1) }) });
      return route.fallback();
    });
    await page.locator("#import-submit").click();
    await expect(page.locator("#import-panel")).toBeHidden();
    await expect(page.locator("#import-result")).toHaveText("Imported 151 weigh-ins from a Baseline export, and restored your goal and 1 past goal. " +
      "1 past goal couldn’t be restored, as it overlaps a goal saved since or belongs to another account.");
    expect((await stored(store)).pastGoals).toEqual([first]);
    await expectClean(page, problems);
  });


  test("counts of a thousand or more keep their \"and\"", async ({ page, store, problems }) => {
    store.seed(USER_ID, { started: true, consent, units });
    const many = Array.from({ length: 1000 }, (_, index) => day(index - 999));
    const log = normalizeState({ ...backup, entries: many.map(date => ({ date, weight: 85 })), waists: many.map(date => ({ date, waist: 90 })) });
    await choose(page, exportOf(log));
    await expect(page.locator("#import-submit")).toHaveText("Import 1,000 weigh-ins, 1,000 waist measurements and 2 past goals");
    // The last count has a comma of its own.
    await choose(page, exportOf({ ...log, pastGoals: [] }));
    await expect(page.locator("#import-submit")).toHaveText("Import 1,000 weigh-ins and 1,000 waist measurements");
    await expectClean(page, problems);
  });
});

import AxeBuilder from "@axe-core/playwright";
import { fileURLToPath } from "node:url";
import { outboxKeyFor } from "../../dist/account.mjs";
import { exportJson } from "../../dist/export.mjs";
import { CONSENT_VERSION, normalizeState } from "../../dist/model.mjs";
import { USER_ID, expect, seededLog, test } from "./fixtures.mjs";

// An automated accessibility scan with axe, of every screen and dialog in the
// light and the dark theme, at phone and desktop widths, and a check that no
// view scrolls sideways. axe's WCAG 2.0, 2.1 and 2.2 A and AA rules all run:
// none is turned off and no element is left out.
//
// It sets each width itself, so only the desktop project runs it (see
// playwright.config.mjs).

const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const THEMES = ["light", "dark"];
const WIDTHS = [360, 390, 1280];
// The widths the dialogs are scanned at: the narrowest phone, and a desktop.
const DIALOG_WIDTHS = [360, 1280];
const HEIGHT = { 360: 780, 390: 844, 1280: 800 };
const THEME_KEY = "baseline.theme.v1"; // As theme.js keeps the choice.
const IMPORT_FILE = fileURLToPath(new URL("../fixtures/libra-weights.csv", import.meta.url));
// Baseline's own export with a height, a goal, two waist measurements, the
// body fat formula, a reminder and three past goals, whose preview has a line
// for each part it restores or keeps, and warnings. Of the past goals, the log
// has one (PAST_KEPT), one is new, and one overlaps the log's.
const PAST_KEPT = { id: "goal-kept", weight: 86, startDate: "2026-03-01", startWeight: 90, rate: 0.5, milestones: 4, endDate: "2026-06-01" };
const BASELINE_EXPORT = {
  name: "baseline-export.json",
  mimeType: "application/json",
  buffer: Buffer.from(exportJson(normalizeState({
    height: 178, sex: "female",
    goal: { weight: 75, startDate: "2026-11-01", startWeight: 85, rate: 1.5, milestones: 10 },
    reminder: { hour: 8, timeZone: "UTC", devices: ["https://push.example/device"] },
    entries: [{ date: "2026-12-01", weight: 82 }],
    waists: [{ date: "2026-12-01", waist: 86 }, { date: "2026-12-05", waist: 87 }],
    pastGoals: [
      PAST_KEPT,
      { id: "goal-new", weight: 82, startDate: "2026-06-01", startWeight: 86, rate: 2.5, milestones: 4, stay: "around", stayRange: 1, endDate: "2026-11-01" },
      { id: "goal-overlap", weight: 87, startDate: "2026-04-01", startWeight: 89, rate: 0.5, milestones: 2, endDate: "2026-05-01" }
    ]
  })))
};

const VIEWS = [
  ["Overview", "#overview", "#overview-view"],
  ["Log", "#weight-log", "#entries"],
  ["Monthly summary", "#monthly-summary", "#months"],
  ["Weekly summary", "#weekly-summary", "#weeks"],
  ["Yearly summary", "#yearly-summary", "#years"],
  ["Settings", "#settings", "#settings-view"],
  ["Your data", "#your-data", "#data-view"]
];

// A log that has agreed to the policy and hasn't started, so the first-run
// screen shows.
const agreedOnly = { consent: { version: CONSENT_VERSION, at: "2026-11-24T09:00:00Z" } };

// Signed out, with changes kept on this device from a session that ended
// without Baseline's Sign out, so the sign-in page shows their count and
// Discard them (see showKeptChanges in app.mjs).
const keepChanges = page => page.addInitScript(([key, value]) => {
  window.__fakeClerkSignedOut = true;
  try { localStorage.setItem(key, value); } catch { /* The test then fails on the notice. */ }
}, [outboxKeyFor(USER_ID), JSON.stringify({ userId: USER_ID, changes: [1, 2].map(day => ({ id: "kept-" + day, change: { op: "save-weight", date: "2026-12-1" + day, weight: 79.9 } })) })]);

// Opens the page in `theme` at `width` px: the theme is chosen in
// localStorage before theme.js runs, as the theme button leaves it.
async function open(page, { theme, width, hash = "" }) {
  await page.setViewportSize({ width, height: HEIGHT[width] });
  await page.addInitScript(([key, value]) => {
    try { localStorage.setItem(key, value); } catch { /* The test then fails on the theme check. */ }
  }, [THEME_KEY, theme]);
  await page.goto("/" + hash);
}

// The theme showing is the one asked for, so a dark run can't scan the light theme.
async function expectTheme(page, theme) {
  expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe(theme);
  expect(await page.evaluate(() => document.querySelector('meta[name="color-scheme"]').content)).toBe(theme);
}

// Waits for running animations, such as the sheet sliding in, to end, so
// colors and positions are final when axe reads them. One that never ends,
// like a spinner, isn't waited for.
const settle = page => page.evaluate(() => Promise.all(document.getAnimations()
  .filter(animation => animation.effect?.getComputedTiming().endTime !== Infinity)
  .map(animation => animation.finished.catch(() => {}))));

// axe's violations, each with the elements it found, so a failure says where.
async function scan(page) {
  await settle(page);
  const { violations } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  return violations.map(violation => ({
    rule: violation.id,
    impact: violation.impact,
    help: violation.help,
    nodes: violation.nodes.map(node => node.target.join(" "))
  }));
}

// Nothing is wider than the window.
const expectNoSideScroll = async page => {
  const { scrollWidth, clientWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth
  }));
  expect(scrollWidth, "the page scrolls sideways").toBeLessThanOrEqual(clientWidth);
};

// app.mjs fails to load every time, so start.js reloads once, from the
// worker's copy (blocked here, so from the server again), and then shows
// "Baseline couldn’t open" with Reload.
async function openBroken(page, options) {
  await page.route("**/app.mjs", route => route.fulfill({ status: 503, contentType: "text/plain", body: "Service unavailable" }));
  await open(page, options);
  await expect(page.locator("#start-error")).toBeVisible();
}

test("when Baseline couldn't open even after its one reload, Reload is reached and used from the keyboard, and nothing reloads by itself", async ({ page }) => {
  const loads = [];
  page.on("request", request => { if (request.isNavigationRequest() && request.frame() === page.mainFrame()) loads.push(new URL(request.url()).search); });
  await openBroken(page, { theme: "light", width: 1280 });
  expect(loads).toEqual(["", "?recover=1"]);
  expect(new URL(page.url()).search).toBe("");
  await expect(page.locator("#auth-loading")).toBeHidden();
  await expect(page.locator("#auth")).toHaveAttribute("aria-busy", "false");
  for (let i = 0; i < 10 && !await page.locator("#start-retry").evaluate(button => button === document.activeElement); i++) await page.keyboard.press("Tab");
  await expect(page.locator("#start-retry")).toBeFocused();
  const reloaded = page.waitForEvent("domcontentloaded");
  await page.keyboard.press("Enter");
  await reloaded;
  await expect(page.locator("#start-error")).toBeVisible();
  // The page settles on the line: one load for the button, none by itself.
  await page.waitForLoadState("load");
  await page.waitForTimeout(500);
  expect(loads).toEqual(["", "?recover=1", ""]);
});

// The scan itself works: a button with no name, added to the page, is found.
// Without this, a scan that ran no rules would pass every test below.
test("the scan finds a planted violation", async ({ page }) => {
  await open(page, { theme: "light", width: 1280 });
  await expect(page.locator("#consent")).toBeVisible();
  await page.evaluate(() => {
    const button = document.createElement("button");
    button.id = "planted";
    document.getElementById("consent").append(button);
  });
  expect(await scan(page)).toContainEqual(expect.objectContaining({ rule: "button-name", nodes: ["#planted"] }));
});

for (const theme of THEMES) {
  test.describe(theme + " theme", () => {
    for (const width of WIDTHS) {
      test.describe(width + " px", () => {
        test("the line when Baseline couldn't open", async ({ page }) => {
          await openBroken(page, { theme, width });
          await expectTheme(page, theme);
          expect(await scan(page)).toEqual([]);
          await expectNoSideScroll(page);
        });

        test("the consent step", async ({ page }) => {
          await open(page, { theme, width });
          await expect(page.locator("#consent")).toBeVisible();
          await expectTheme(page, theme);
          expect(await scan(page)).toEqual([]);
          await expectNoSideScroll(page);
        });

        test("the sign-in page with changes kept from the last session", async ({ page }) => {
          await keepChanges(page);
          await open(page, { theme, width });
          await expect(page.locator("#kept-notice")).toBeVisible();
          await expect(page.locator("#sign-in")).toBeVisible();
          await expectTheme(page, theme);
          expect(await scan(page)).toEqual([]);
          await expectNoSideScroll(page);
        });

        test("the first-run screen", async ({ page, store }) => {
          store.seed(USER_ID, agreedOnly);
          await open(page, { theme, width });
          await expect(page.locator("#first-run")).toBeVisible();
          await expectTheme(page, theme);
          expect(await scan(page)).toEqual([]);
          await expectNoSideScroll(page);
        });

        test("the import preview of Baseline's own export", async ({ page, store }) => {
          // The log has a waist on one of the file's dates, no formula, and one of the file's past goals.
          store.seed(USER_ID, { ...seededLog(30), height: null, goal: null, waists: [{ date: "2026-12-05", waist: 90 }], pastGoals: [PAST_KEPT] });
          await open(page, { theme, width, hash: "#settings" });
          await expect(page.locator("#settings-view")).toBeVisible();
          await page.locator("#import-file").setInputFiles(BASELINE_EXPORT);
          // The height, the goal, the waists it restores and the one it
          // keeps, and the past goal it restores and the one it keeps.
          await expect(page.locator("#import-restores li")).toHaveCount(6);
          await expect(page.locator("#import-restores li").nth(4)).toHaveText(/^Restores 1 past goal, /);
          await expect(page.locator("#import-restores li").nth(5)).toHaveText("Keeps 1 past goal your log already has.");
          // The reminder, and the past goal that would overlap the log's.
          await expect(page.locator("#import-warnings li")).toHaveCount(2);
          await expect(page.locator("#import-warnings li").nth(1)).toHaveText(/would overlap another goal/);
          await expectTheme(page, theme);
          expect(await scan(page)).toEqual([]);
          await expectNoSideScroll(page);
        });

        // An empty log's Print summary buttons are off, with the reason beside them.
        for (const [name, hash, view] of [["Your data of an empty log", "#your-data", "#data-view"], ["the monthly summary of an empty log", "#monthly-summary", "#months"]]) {
          test(name, async ({ page, store }) => {
            store.seed(USER_ID, { ...seededLog(0), entries: [] });
            await open(page, { theme, width, hash });
            await expect(page.locator(view)).toBeVisible();
            await expect(page.locator(view + " .print-reason")).toBeVisible();
            await expectTheme(page, theme);
            expect(await scan(page)).toEqual([]);
            await expectNoSideScroll(page);
          });
        }

        // The overview with a goal to stay around, whose band and its key show,
        // and the forecast on, whose band shows over it.
        test("the overview with a goal's range and the forecast", async ({ page, store }) => {
          store.seed(USER_ID, { ...seededLog(30), goal: { weight: 78, startDate: "2026-11-01", startWeight: 82, rate: 0.5, milestones: 4, stay: "around", stayRange: 1 } });
          await open(page, { theme, width, hash: "#overview" });
          await expect(page.locator("#overview-view")).toBeVisible();
          await page.locator("#forecast-toggle").click();
          await expect(page.locator("#trend-chart .band")).toHaveCount(1);
          await expect(page.locator("#trend-chart .goal-range")).toHaveCount(1);
          await expect(page.locator("#legend-goal-range")).toBeVisible();
          await expectTheme(page, theme);
          expect(await scan(page)).toEqual([]);
          await expectNoSideScroll(page);
        });

        // The overview on All with a past goal before the goal there is now, so
        // the past goal's line and its key show, and the printed summary of the
        // same log, as it prints, with the past goal's line on its chart.
        const handedOver = () => ({
          ...seededLog(60),
          goal: { weight: 79, startDate: "2026-11-20", startWeight: 81, rate: null, milestones: 4, stay: "around", stayRange: 0.5 },
          pastGoals: [{ id: "goal-earlier", weight: 81.5, startDate: "2026-10-01", startWeight: 84, rate: null, milestones: 4, stay: null, stayRange: null, endDate: "2026-11-20" }]
        });
        test("the overview with a past goal on the chart", async ({ page, store }) => {
          store.seed(USER_ID, handedOver());
          await open(page, { theme, width, hash: "#overview" });
          await expect(page.locator("#overview-view")).toBeVisible();
          await page.locator('[data-range="all"]').click();
          await expect(page.locator("#trend-chart .goal-past")).toHaveCount(1);
          await expect(page.locator("#legend-past-goal")).toBeVisible();
          await expectTheme(page, theme);
          expect(await scan(page)).toEqual([]);
          await expectNoSideScroll(page);
        });

        test("the printed summary with a past goal on its chart", async ({ page, store }) => {
          await page.addInitScript(() => { window.print = () => {}; });
          store.seed(USER_ID, handedOver());
          await open(page, { theme, width, hash: "#your-data" });
          await page.locator("#print-data").click();
          await page.emulateMedia({ media: "print" });
          await expect(page.locator("#print-summary line.print-goal-past")).toHaveCount(1);
          await expectTheme(page, theme);
          expect(await scan(page)).toEqual([]);
          await page.emulateMedia({ media: "screen" });
        });

        // The monthly summary's small charts, with a goal to stay around set
        // partway through November, so December's and November's show the
        // goal's line and band, and a past goal to stay around before it, so
        // November also shows the past goal's line and band up to the 20th.
        test("the monthly summary's small charts with a goal's range", async ({ page, store }) => {
          store.seed(USER_ID, {
            ...seededLog(30),
            goal: { weight: 80, startDate: "2026-11-20", startWeight: 82, rate: 0.5, milestones: 4, stay: "around", stayRange: 1 },
            pastGoals: [{ id: "goal-earlier", weight: 81.5, startDate: "2026-10-01", startWeight: 84, rate: null, milestones: 4, stay: "around", stayRange: 0.5, endDate: "2026-11-20" }]
          });
          await open(page, { theme, width, hash: "#monthly-summary" });
          await expect(page.locator("#months")).toBeVisible();
          await expect(page.locator('#month-list svg.month-spark[aria-hidden="true"]')).toHaveCount(2);
          await expect(page.locator("#month-list .spark-goal")).toHaveCount(3);
          await expect(page.locator("#month-list .spark-goal-range")).toHaveCount(3);
          await expectTheme(page, theme);
          expect(await scan(page)).toEqual([]);
          await expectNoSideScroll(page);
        });

        // The yearly summary's small charts: 400 days of weigh-ins cover 2025
        // and 2026, and a goal to stay around set in November 2026 shows its
        // line and band on 2026's chart only, after a past goal to stay around
        // whose line and band show on 2026's chart up to November 20.
        test("the yearly summary's small charts with a goal's range", async ({ page, store }) => {
          store.seed(USER_ID, {
            ...seededLog(400),
            goal: { weight: 80, startDate: "2026-11-20", startWeight: 82, rate: 0.5, milestones: 4, stay: "around", stayRange: 1 },
            pastGoals: [{ id: "goal-earlier", weight: 82, startDate: "2025-06-01", startWeight: 90, rate: null, milestones: 4, stay: "around", stayRange: 1, endDate: "2026-11-20" }]
          });
          await open(page, { theme, width, hash: "#yearly-summary" });
          await expect(page.locator("#years")).toBeVisible();
          await expect(page.locator('#year-list svg.month-spark[aria-hidden="true"]')).toHaveCount(2);
          await expect(page.locator("#year-list .spark-goal")).toHaveCount(2);
          await expect(page.locator("#year-list .spark-goal-range")).toHaveCount(2);
          await expectTheme(page, theme);
          expect(await scan(page)).toEqual([]);
          await expectNoSideScroll(page);
        });

        // The log's Entries tab with notes, so the controls to find them show:
        // with a search that finds some, and with one that finds none and offers Clear.
        test("the log with its notes filtered", async ({ page, store }) => {
          const log = seededLog(30);
          store.seed(USER_ID, { ...log, entries: log.entries.map((entry, index) => index % 4 ? entry : { ...entry, note: index % 8 ? "Café after travel" : "New scale" }) });
          await open(page, { theme, width, hash: "#weight-log" });
          await expect(page.locator("#note-filter")).toBeVisible();
          await page.locator("#notes-only").check();
          await page.locator("#note-search").fill("cafe");
          await expect(page.locator("#note-filter-status")).toHaveText(/match/);
          await expectTheme(page, theme);
          expect(await scan(page)).toEqual([]);
          await expectNoSideScroll(page);
          await page.locator("#note-search").fill("a search that finds nothing at all in these notes");
          await expect(page.locator("#note-filter-clear")).toBeVisible();
          expect(await scan(page)).toEqual([]);
          await expectNoSideScroll(page);
        });

        for (const [name, hash, view] of VIEWS) {
          test(name, async ({ page, store }) => {
            store.seed(USER_ID, seededLog(30));
            await open(page, { theme, width, hash });
            await expect(page.locator(view)).toBeVisible();
            await expectTheme(page, theme);
            expect(await scan(page)).toEqual([]);
            await expectNoSideScroll(page);
          });
        }
      });
    }

    // Each dialog, opened through its own button.
    const DIALOGS = [
      ["the log sheet", "#log-sheet", "#overview", async page => page.locator("#log-bar-button").click()],
      ["the height dialog", "#profile-dialog", "#settings", async page => page.locator("#height-label").click()],
      ["the goal dialog", "#goal-dialog", "#overview", async page => page.locator("#goal-label").click()],
      ["the waist dialog", "#waist-dialog", "#overview", async page => page.locator("#fat-label").click()],
      ["the reminder dialog", "#reminder-dialog", "#settings", async page => page.locator("#reminder-label").click()],
      ["the edit dialog", "#edit-dialog", "#weight-log", async page => page.locator("#entry-table button[data-edit]").first().click()],
      ["the delete dialog", "#erase-dialog", "#your-data", async page => page.locator("#delete-data").click()],
      ["the sign-out dialog", "#sign-out-dialog", "#settings", async page => {
        // Signing out asks first only when changes are waiting to sync, as
        // another tab can leave them. The outbox is read on the click.
        await page.evaluate(([key, userId]) => {
          localStorage.setItem(key, JSON.stringify({ userId, changes: [{ id: "waiting", change: { op: "save-weight", date: "2026-12-13", weight: 79.9 } }] }));
        }, [outboxKeyFor(USER_ID), USER_ID]);
        await page.locator("#sign-out").click();
      }],
      ["the undo-import dialog", "#undo-import-dialog", "#settings", async page => {
        // An import, as data.spec.mjs makes one, lists its Undo import.
        await page.locator("#import-file").setInputFiles(IMPORT_FILE);
        await expect(page.locator("#import-submit")).toBeEnabled();
        await page.locator("#import-submit").click();
        await page.locator("#import-list [data-undo-import]").first().click();
      }]
    ];

    // The goal dialog with a goal, editing it and starting a new one, at
    // every width: the switch between them fits beside the detail.
    for (const width of WIDTHS) {
      test(width + " px: the goal dialog editing a goal and starting a new one", async ({ page, store }) => {
        store.seed(USER_ID, { ...seededLog(30), goal: { weight: 75, startDate: "2026-11-14", startWeight: 81.5, rate: 0.5, milestones: 4, stay: "around", stayRange: 1 } });
        await open(page, { theme, width, hash: "#overview" });
        await page.locator("#goal-label").click();
        await expect(page.locator("#goal-dialog")).toHaveAttribute("open", "");
        await expect(page.locator("#goal-mode-switch")).toBeVisible();
        await expectTheme(page, theme);
        // Nor does the dialog itself scroll sideways.
        const dialogFits = () => page.locator("#goal-dialog").evaluate(dialog => dialog.scrollWidth <= dialog.clientWidth);
        expect(await scan(page)).toEqual([]);
        await expectNoSideScroll(page);
        expect(await dialogFits()).toBe(true);
        await page.locator("#goal-mode-switch").click();
        await expect(page.locator("#goal-mode-note")).toBeVisible();
        expect(await scan(page)).toEqual([]);
        await expectNoSideScroll(page);
        expect(await dialogFits()).toBe(true);
      });
    }

    for (const width of DIALOG_WIDTHS) {
      test.describe(width + " px", () => {
        for (const [name, dialog, hash, openDialog] of DIALOGS) {
          test(name, async ({ page, store }) => {
            // The log bar that opens the sheet shows only on narrow screens.
            test.skip(dialog === "#log-sheet" && width > 860, "The log sheet opens from the phone's log bar.");
            store.seed(USER_ID, seededLog(30));
            await open(page, { theme, width, hash });
            await expect(page.locator(VIEWS.find(([, viewHash]) => viewHash === hash)[2])).toBeVisible();
            await openDialog(page);
            await expect(page.locator(dialog)).toBeVisible();
            await expect(page.locator(dialog)).toHaveAttribute("open", "");
            await expectTheme(page, theme);
            expect(await scan(page)).toEqual([]);
          });
        }

        test("the dialog that discards changes kept from the last session", async ({ page }) => {
          await keepChanges(page);
          await open(page, { theme, width });
          await page.locator("#kept-discard").click();
          await expect(page.locator("#discard-dialog")).toBeVisible();
          await expect(page.locator("#discard-dialog")).toHaveAttribute("open", "");
          await expectTheme(page, theme);
          expect(await scan(page)).toEqual([]);
          await expectNoSideScroll(page);
        });

        // The avatar's menu, as the app mounts it (see fake-clerk.js), over
        // the overview.
        test("the avatar menu", async ({ page, store }) => {
          store.seed(USER_ID, seededLog(30));
          await open(page, { theme, width, hash: "#overview" });
          await expect(page.locator("#overview-view")).toBeVisible();
          await page.locator("#user-button .cl-userButtonTrigger").click();
          await expect(page.locator("#user-button .cl-userButtonPopoverCard")).toBeVisible();
          await expectTheme(page, theme);
          expect(await scan(page)).toEqual([]);
          await expectNoSideScroll(page);
        });
      });
    }
  });
}

import { writeFile } from "node:fs/promises";
import { USER_ID, expect, test, violations } from "./fixtures.mjs";
import { syntheticLog } from "./synthetic-log.mjs";

// Makes the install dialog's screenshots, baseline/dist/screenshots/*.webp,
// from the made-up log in synthetic-log.mjs: npm run screenshots. It isn't one
// of the smoke tests (npm run test:browser runs only *.spec.mjs); it runs under
// playwright.screenshots.config.mjs, whose projects give each shot its size.
// The page is the one the smoke tests open (see fixtures.mjs): the CSP
// enforced, the fake Clerk, the real API handler over an in-memory store, and
// the clock fixed at NOW.

// The largest file Chrome's install dialog should load, as page.test.mjs checks.
const MAX_BYTES = 150 * 1024;
// WebP qualities to try, best first, until the file fits.
const QUALITIES = [0.9, 0.85, 0.8, 0.75, 0.7, 0.65, 0.6, 0.55, 0.5];

// Encodes a PNG as WebP in Chromium, which Playwright can't capture directly:
// draws it on a canvas and reads it back with toDataURL. Returns the WebP's
// bytes and its size as Chromium decodes it, at the best quality that fits.
async function webpOf(browser, png) {
  const page = await browser.newPage();
  try {
    for (const quality of QUALITIES) {
      const { data, width, height } = await page.evaluate(async ({ base64, quality }) => {
        const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0));
        const image = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
        const canvas = document.createElement("canvas");
        canvas.width = image.width;
        canvas.height = image.height;
        canvas.getContext("2d").drawImage(image, 0, 0);
        const url = canvas.toDataURL("image/webp", quality);
        // Chromium falls back to PNG for a type it can't encode.
        if (!url.startsWith("data:image/webp;base64,")) throw new Error("This browser can't encode WebP.");
        const data = url.slice(url.indexOf(",") + 1);
        const decoded = await createImageBitmap(await (await fetch(url)).blob());
        return { data, width: decoded.width, height: decoded.height };
      }, { base64: png.toString("base64"), quality });
      const webp = Buffer.from(data, "base64");
      if (webp.length <= MAX_BYTES) return { webp, width, height, quality };
    }
    throw new Error("No quality down to " + QUALITIES.at(-1) + " makes the WebP " + MAX_BYTES / 1024 + " KB or less.");
  } finally {
    await page.close();
  }
}

test("the install screenshot of the overview", async ({ page, store, problems, browser }, testInfo) => {
  const name = testInfo.project.name;
  const { width, height } = testInfo.project.use.viewport;
  const scale = testInfo.project.use.deviceScaleFactor;
  store.seed(USER_ID, syntheticLog());

  await page.goto("/");
  await expect(page.locator("#hero")).toBeVisible();
  await expect(page.locator("#goal-progress")).toBeVisible();
  // The chart has drawn its line and the fonts have loaded before the shot.
  await expect(page.locator("#trend-chart path").first()).toBeAttached();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await expect(page.locator("#install-hint")).toBeHidden();

  // What the shot must show, checked before anything is written.
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(page.locator("#avg-title")).toHaveText("10-day average");
  expect(await violations(page), "CSP violations").toEqual([]);
  expect(problems.reports, "CSP reports").toEqual([]);
  expect(problems.consoleErrors, "console errors").toEqual([]);
  expect(problems.errors, "page errors").toEqual([]);

  // The top of the overview, as the viewport shows it.
  const png = await page.screenshot({ type: "png", animations: "disabled", caret: "hide" });
  const { webp, quality, ...size } = await webpOf(browser, png);
  expect(size).toEqual({ width: width * scale, height: height * scale });
  expect(webp.subarray(0, 4).toString("latin1")).toBe("RIFF");
  expect(webp.subarray(8, 12).toString("latin1")).toBe("WEBP");

  const file = new URL("../../dist/screenshots/" + name + ".webp", import.meta.url);
  await writeFile(file, webp);
  testInfo.annotations.push({ type: "written", description: `${name}.webp, ${size.width} × ${size.height}, ${(webp.length / 1024).toFixed(1)} KB at quality ${quality}` });
  console.log(`Wrote baseline/dist/screenshots/${name}.webp: ${size.width} × ${size.height}, ${(webp.length / 1024).toFixed(1)} KB at quality ${quality}`);
});

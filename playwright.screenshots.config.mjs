import { defineConfig, devices } from "@playwright/test";

// The install screenshots (npm run screenshots), kept apart from the browser
// smoke tests: playwright.config.mjs runs only *.spec.mjs, and this config only
// screenshots.mjs, which writes baseline/dist/screenshots/ from a made-up log.
// It serves the page as the smoke tests do, with the CSP enforced, the fake
// Clerk and the real /api/log handler over an in-memory store.
const PORT = Number(process.env.SCREENSHOTS_PORT || 4392);

export default defineConfig({
  testDir: "baseline/tests/browser",
  testMatch: "screenshots.mjs",
  retries: 0,
  // The two shots are written one after the other.
  workers: 1,
  reporter: "list",
  outputDir: "test-results/screenshots",
  use: {
    baseURL: "http://127.0.0.1:" + PORT,
    headless: true,
    locale: "en-US",
    timezoneId: "America/New_York",
    colorScheme: "light",
    serviceWorkers: "block"
  },
  // Each project is one screenshot, named after the file it writes, at the
  // size the manifest gives it.
  projects: [
    { name: "overview-narrow", use: { ...devices["Desktop Chrome"], viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true } },
    { name: "overview-wide", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 } }
  ],
  webServer: {
    command: "node baseline/serve.mjs --enforce-csp --port " + PORT,
    url: "http://127.0.0.1:" + PORT + "/",
    reuseExistingServer: false,
    stdout: "ignore"
  }
});
